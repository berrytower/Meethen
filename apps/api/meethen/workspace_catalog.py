"""One catalog for interactive model selection and server-side destination checks."""

from __future__ import annotations

import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from fastapi import HTTPException

from . import meeting_clients
from .ai import profile as profiles
from .model_files import WHISPER, ModelFiles, inspect_weights, local_generation
from .provider_credentials import CredentialStore
from .workspace_preferences import Document, read
from .workspace_preferences import preferences as preferences
from .workspace_preferences import record_use as record_use
from .workspace_resources import Policy, ResourceManager, runtime_available

credentials = CredentialStore()
registry_lock = threading.RLock()


# Only list restrictions explicitly declared by a provider. Omission means unknown,
# including for aliases on user-configured endpoints. Never infer from display names.
LANGUAGE_LIMITS: dict[tuple[str, str], tuple[str, ...]] = {}


def _language_limits(source: str, model: str, kind: str) -> Document:
    supported = LANGUAGE_LIMITS.get((source, model))
    if supported is None:
        return {}
    field = "speech_languages" if kind == "speech" else "output_languages"
    return {field: list(supported)}


def _capabilities(source: str, model: str, caps: list[str], limit: int | None = None) -> Document:
    try:
        profile = profiles.resolve(source, model)
        fields = profile.public()
        if profile.audio:
            caps.append("audio_review")
    except ValueError:
        raise HTTPException(503, "invalid_model_profile") from None
    if limit is not None:
        fields["context"] = min(fields["context"], limit)
    if fields["thinking"]:
        caps.append("reasoning")
    if fields["tools"]:
        caps.append("tools")
    return fields


class Catalog:
    def __init__(self, root: Path, cache: Path, *, models_dir: Path | None = None):
        self.root = root
        self.cache = cache
        self.files = ModelFiles(models_dir or root / "models")
        self.resources = ResourceManager(root, file_access=self._hold_model)
        # No CLI credentials, account names or connection settings enter the database.
        self.minutes_clients: dict[str, meeting_clients.Connection] = {}
        self.client_attempts: dict[str, object] = {}

    @contextmanager
    def _hold_model(self, model: Document) -> Iterator[None]:
        if model.get("owned"):
            access = self.files.access(model["repo"], model["revision"])
        elif model.get("registered"):
            access = ModelFiles.registered_access(Path(model["url"]), model["revision"])
        else:
            yield
            return
        with access:
            # The request may have waited while another workspace replaced this revision.
            row = next((item for item in self.local() if item["id"] == model["id"]), None)
            if not row or not row["available"] or row["generation"] != model["generation"]:
                raise HTTPException(409, "model_unavailable")
            yield

    def close(self) -> None:
        with registry_lock:
            self.minutes_clients.clear()
            self.client_attempts.clear()
        self.resources.close()
        self.files.close()

    def local(self) -> list[Document]:
        found: dict[str, Path] = {}
        for folder in self.cache.glob("models--*"):
            repo = folder.name[8:].replace("--", "/")
            for snapshot in sorted((folder / "snapshots").glob("*/config.json"), reverse=True):
                if inspect_weights(snapshot.parent):
                    found[repo] = snapshot.parent
                    break
        extras = read("local")
        installed = self.files.installed(
            {
                repo: options["revision"]
                for repo, options in extras.items()
                if not options.get("path") and options.get("revision")
            }
        )
        found.update({repo: entry.path for repo, entry in installed.items()})
        for repo, params in extras.items():
            if params.get("path"):
                found[repo] = Path(params["path"])
        repos = list(
            dict.fromkeys(
                [
                    *("openai/whisper-" + v for v in WHISPER),
                    "Qwen/Qwen3-ASR-0.6B",
                    "Qwen/Qwen3-ASR-1.7B",
                    "Qwen/Qwen3-0.6B",
                    "Qwen/Qwen3.5-4B",
                    "Qwen/Qwen3.5-9B",
                    *found,
                    *extras,
                ]
            )
        )
        rows = []
        limit = Policy.model_validate(read("policy")).context
        ready = bool(self.resources.live) or (bool(found) and runtime_available())
        for repo in repos:
            path = found.get(repo)
            options = extras.get(repo, {})
            entry = None if options.get("path") else installed.get(repo)
            revision = entry.revision if entry else options.get("revision", "main")
            protected = bool(entry and entry.protected)
            if not entry and not options.get("path"):
                # A broken or missing marker cannot grant ownership. Keep the
                # conflicting folder visible for manual recovery, never load it.
                try:
                    expected = self.files.destination(repo, revision)
                    if expected.exists(follow_symlinks=False):
                        path = expected
                        protected = True
                except (HTTPException, OSError):
                    pass
            info = entry.info if entry else inspect_weights(path) if path and not protected else {}
            whisper = info.get("family") == "whisper" or repo.startswith("openai/whisper-")
            kind = (
                "speech"
                if whisper or "asr" in repo.lower() or "asr" in str(info.get("family", ""))
                else "llm"
            )
            mid = "managed:" + repo
            try:
                generation = local_generation(
                    mid, path, revision, info, entry.commit if entry else None
                )
            except OSError:
                # A download was removed while the list was being read.
                info = {}
                generation = ""
            status = (
                "not_installed"
                if not info
                else "runtime_missing"
                if not ready
                else "loaded"
                if mid in self.resources.live
                else "ready"
            )
            caps = (
                ["timestamps", "glossary"]
                if whisper
                else ["estimated", "glossary"]
                if kind == "speech"
                else ["structured", "stream"]
            )
            rows.append(
                {
                    "id": mid,
                    "name": repo,
                    "model": repo,
                    "provider": "vLLM",
                    "host": "localhost",
                    "source": "managed",
                    "kind": kind,
                    "remote": False,
                    "status": status,
                    "generation": generation,
                    "capabilities": caps,
                    "available": bool(info) and ready,
                    "url": str(path or ""),
                    "key": "",
                    "repo": repo,
                    "revision": revision,
                    "owned": entry is not None,
                    "protected": protected,
                    "registered": bool(options.get("path")),
                    "alsoManaged": bool(options.get("path") and repo in installed),
                    **info,
                    **_language_limits("managed", repo, kind),
                    **(_capabilities("managed", repo, caps, limit) if kind == "llm" else {}),
                }
            )
        return rows


_instance: Catalog | None = None


def configure(root: Path, cache: Path, *, models_dir: Path | None = None) -> Catalog:
    global _instance
    _instance = Catalog(root, cache, models_dir=models_dir)
    return _instance


def configured() -> bool:
    return _instance is not None


def catalog() -> Catalog:
    if not _instance:
        raise HTTPException(503, "catalog_unavailable")
    return _instance


def models_for(pid: str, profile: Document) -> Iterator[Document]:
    src = profile["source"]
    url = profile["url"]
    host = urlsplit(url)
    remote = host.hostname not in ("localhost", "127.0.0.1", "::1")
    status = (
        "disabled"
        if not profile["enabled"]
        else "unconfigured"
        if src in ("openai", "anthropic", "gemini") and not profile.get("credential")
        else "ready"
    )
    names = {**profile.get("discovered", {}), **profile.get("models", {})}
    if src == "openai":
        names.setdefault("gpt-transcribe", "speech")
    if src == "gemini":
        names.setdefault("gemini-transcribe-1", "speech")
    for model, kind in names.items():
        mid = pid + ":" + model
        if len(mid) > 128:
            continue
        state = status
        if (
            kind == "speech"
            and src == "vllm"
            and status == "ready"
            and profile.get("discovered", {}).get(model) != "speech"
        ):
            state = "verify_speech"
        caps = ["stream", "structured"]
        if kind == "speech":
            caps = (
                ["words", "speakers", "glossary"]
                if src == "gemini"
                else ["estimated", "glossary"]
                if "whisper" not in model.lower()
                else ["timestamps", "glossary"]
            )
            if "diarize" in model:
                caps = ["timestamps", "speakers"]
        yield {
            "id": mid,
            "provider": profile["name"],
            "host": host.netloc,
            "name": profile.get("aliases", {}).get(model) or model,
            "model": model,
            "source": src,
            "kind": kind,
            "available": state == "ready",
            "status": state,
            "generation": profile["generation"],
            "url": url,
            "remote": remote,
            "capabilities": caps,
            **_language_limits(src, model, kind),
            **(_capabilities(src, model, caps) if kind == "llm" else {}),
        }


def public(model: Document) -> Document:
    return {k: v for k, v in model.items() if k not in {"url", "key"}}


def _client_option(client: meeting_clients.Connection, model: str) -> Document:
    source = client.client
    provider, host = meeting_clients.PROVIDERS[source]
    return {
        "id": source + ":" + model,
        "name": client.models[model],
        "email": client.account.email,
        "provider": provider,
        "host": host,
        "model": model,
        "source": source,
        "kind": "llm",
        "remote": True,
        "available": True,
        "status": "ready",
        "generation": client.generation,
        "capabilities": ["manual_meeting", "structured"],
    }


def minutes_client(model_id: str) -> tuple[meeting_clients.Connection, Document]:
    source, _, model = model_id.partition(":")
    with registry_lock:
        client = catalog().minutes_clients.get(source)
        if not client or model not in client.models:
            raise HTTPException(409, "model_unavailable")
        return client, _client_option(client, model)


def minutes_clients() -> list[Document]:
    with registry_lock:
        return [
            _client_option(client, model)
            for client in catalog().minutes_clients.values()
            for model in client.models
        ]


def models() -> list[Document]:
    rows = catalog().local()
    for pid, p in read("providers").items():
        rows.extend(models_for(pid, p))
    return [public(m) for m in rows]


def resolve_model(id: str, kind: str, secret: bool = True) -> Document:
    pid = id.partition(":")[0]
    profile = None
    if pid == "managed":
        rows = iter(catalog().local())
    else:
        profile = read("providers").get(pid)
        rows = models_for(pid, profile) if profile else iter(())
    row = next((m for m in rows if m["id"] == id and m["kind"] == kind), None)
    if not row or not row["available"]:
        raise HTTPException(409, "model_unavailable")
    ref = profile.get("credential") if profile else None
    row["key"] = credentials.get(ref) if secret and ref else ""
    return row


@contextmanager
def model_lease(
    id: str,
    kind: str,
    *,
    explicit: bool = False,
    generation: str | None = None,
    interrupt: threading.Event | None = None,
) -> Iterator[dict[str, Any]]:
    model = resolve_model(id, kind)
    if generation is not None and generation != model["generation"]:
        raise HTTPException(409, "speech_model_changed")
    if model["source"] == "managed":
        with catalog().resources.acquire(
            model, Policy.model_validate(read("policy")), explicit=explicit, interrupt=interrupt
        ) as active:
            yield active
    else:
        yield model
