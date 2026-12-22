"""Service registration and explicit, metadata-only refresh."""

from __future__ import annotations

from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
from fastapi import HTTPException
from pydantic import Field, SecretStr

from .workspace_catalog import credentials, registry_lock
from .workspace_preferences import Document, Name, Strict, read, update

BASES = {
    "openai": "https://api.openai.com/v1",
    "anthropic": "https://api.anthropic.com/v1",
    "gemini": "https://generativelanguage.googleapis.com/v1beta",
}


class Connection(Strict):
    name: Name
    source: Literal["openai", "anthropic", "gemini", "compatible", "vllm"]
    url: str = Field(default="", max_length=500)
    key: SecretStr | None = Field(default=None, max_length=2000)
    clearKey: bool = False
    enabled: bool = True
    models: dict[str, Literal["speech", "llm"]] = Field(default_factory=dict, max_length=500)
    aliases: dict[str, Name] = Field(default_factory=dict, max_length=500)
    generation: str = ""


def clean(pid: str, item: Document) -> Document:
    return {k: v for k, v in item.items() if k != "credential"} | {
        "id": pid,
        "hasKey": bool(item.get("credential")),
    }


def save_connection(data: Connection | None, pid: str = "") -> Document:
    with registry_lock:
        providers = read("providers")
        if pid and pid not in providers:
            raise HTTPException(404, "unknown_provider")
        current = providers.get(pid, {})
        previous = current.get("credential")
        ref = previous
        new = ""
        if data:
            if current.get("generation", "") != data.generation:
                raise HTTPException(409, "provider_changed")
            url = BASES.get(data.source, data.url.rstrip("/"))
            try:
                u = urlsplit(url)
                if (
                    not u.hostname
                    or u.username is not None
                    or u.query
                    or u.fragment
                    or u.port == 0
                    or "\\" in url
                    or (
                        u.scheme != "https"
                        and not (
                            u.scheme == "http" and u.hostname in {"localhost", "127.0.0.1", "::1"}
                        )
                    )
                ):
                    raise ValueError
            except ValueError:
                raise HTTPException(422, "invalid_endpoint") from None
            if any(not k.strip() or k.startswith("-") or len(k) > 111 for k in data.models):
                raise HTTPException(422, "invalid_model")
            if data.source == "anthropic" and "speech" in data.models.values():
                raise HTTPException(422, "invalid_model")
            if any(p["name"] == data.name for k, p in providers.items() if k != pid):
                raise HTTPException(409, "duplicate_name")
            same = (current.get("url"), current.get("source")) == (url, data.source)
            if not same or data.clearKey:
                ref = None
            if data.key and data.key.get_secret_value():
                ref = new = uuid4().hex
                credentials.save(new, data.key.get_secret_value())
            pid = pid or uuid4().hex[:16]
            providers[pid] = data.model_dump(exclude={"key", "clearKey"}) | {
                "credential": ref,
                "url": url,
                "generation": uuid4().hex,
                "discovered": current.get("discovered", {}) if same else {},
            }
        else:
            ref = None
            del providers[pid]
        try:
            update("providers", lambda _: providers)
        except Exception:
            if new:
                credentials.delete(new)
            raise
        if previous and previous != ref:
            credentials.delete(previous)
        return clean(pid, providers[pid]) if data else {}


def get_catalog(p: Document) -> dict[str, str]:
    src = p["source"]
    key = credentials.get(p["credential"]) if p.get("credential") else ""
    if not p["enabled"] or (not key and src in BASES):
        raise HTTPException(409, "connection_inactive")
    headers = {}
    if src == "gemini":
        headers = {"x-goog-api-key": key}
    elif src == "anthropic":
        headers = {"x-api-key": key, "anthropic-version": "2023-06-01"}
    elif key:
        headers = {"Authorization": "Bearer " + key}
    result = {}
    params: dict[str, str] = {}
    try:
        with httpx.Client(timeout=12, follow_redirects=False, trust_env=False) as client:
            for _ in range(20):
                resp = client.get(p["url"] + "/models", headers=headers, params=params)
                if resp.status_code in (401, 403, 429):
                    raise HTTPException(resp.status_code, "provider_denied")
                parsed = resp.raise_for_status().json()
                records = parsed["models" if src == "gemini" else "data"]
                for item in records:
                    mid = item["name"].removeprefix("models/") if src == "gemini" else item["id"]
                    if not mid or len(mid) > 111:
                        continue
                    value = mid.lower()
                    if any(
                        x in value
                        for x in (
                            "embedding",
                            "-tts",
                            "dall-e",
                            "image-",
                            "-live",
                            "moderation",
                            "-realtime",
                            "-diarize",
                            "audio-preview",
                            "-search-",
                            "-preview-tts",
                        )
                    ):
                        continue
                    if src == "openai" and "transcribe" in value and mid != "gpt-transcribe":
                        continue
                    if src == "gemini" and "transcribe" in value and mid != "gemini-transcribe-1":
                        continue
                    if (
                        src == "gemini"
                        and "transcribe" not in value
                        and "generateContent"
                        not in item.get("supportedGenerationMethods", ["generateContent"])
                    ):
                        continue
                    speech = any(x in value for x in ("whisper", "transcribe", "asr"))
                    if src == "vllm":
                        tasks = item.get("supported_tasks") or item.get("tasks")
                        if tasks:
                            speech = any(
                                t in tasks
                                for t in (
                                    "transcription",
                                    "transcribe",
                                    "automatic-speech-recognition",
                                )
                            )
                        elif "root" in item:
                            speech |= any(
                                x in str(item["root"]).lower() for x in ("whisper", "asr")
                            )
                    result[mid] = "speech" if speech else "llm"
                if src == "gemini" and parsed.get("nextPageToken"):
                    params = {"pageToken": parsed["nextPageToken"]}
                elif src == "anthropic" and parsed.get("has_more"):
                    params = {"after_id": parsed["last_id"]}
                else:
                    break
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError, UnicodeError):
        raise HTTPException(502, "invalid_catalog") from None
    return result


def refresh(pid: str) -> Document:
    p = read("providers").get(pid)
    if not p:
        raise HTTPException(404, "unknown_provider")
    discovered = get_catalog(p)
    with registry_lock:
        providers = read("providers")
        if providers.get(pid, {}).get("generation") != p["generation"]:
            raise HTTPException(409, "provider_changed")
        p["discovered"] = discovered
        providers[pid] = p
        update("providers", lambda _: providers)
    return clean(pid, p)
