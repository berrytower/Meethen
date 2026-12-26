"""Local-only settings and explicit service controls, independent of loaded models."""

from __future__ import annotations

import time
from collections.abc import Callable, Coroutine
from pathlib import Path
from typing import Any, Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from pydantic import Field, ValidationError

from . import meeting_clients, workspace_shutdown, workspace_wsl
from .client_process import Client, ClientError
from .config import get_settings
from .draft_subscription import connected
from .model_files import inspect_weights
from .provider_checks import CheckResult, ModelCheck, check_model, sample
from .schemas import TranscriptScript
from .workspace_access import require_workspace_origin
from .workspace_catalog import catalog, minutes_clients, model_lease, models, registry_lock
from .workspace_preferences import (
    Document,
    Preferences,
    Strict,
    SubscriptionChoice,
    Template,
    Term,
    initialize_script,
    preferences,
    read,
    save_preferences,
    update,
)
from .workspace_providers import Connection, clean, refresh, save_connection
from .workspace_resources import Policy, hardware


def local(request: Request, response: Response) -> None:
    require_workspace_origin(request, f"127.0.0.1:{get_settings().port}")
    response.headers["Cache-Control"] = "no-store"


class SettingsRoute(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        original = super().get_route_handler()

        async def handle(request: Request) -> Response:
            try:
                return await original(request)
            except (RequestValidationError, ValidationError):
                # The default detail.input can echo a key or private glossary.
                raise HTTPException(
                    422, "invalid_settings", headers={"Cache-Control": "no-store"}
                ) from None

        return handle


router = APIRouter(
    prefix="/api/v1/workspace",
    tags=["Personalization"],
    dependencies=[Depends(local)],
    route_class=SettingsRoute,
)


@router.get("/preferences")
def read_settings(response: Response) -> Document:
    if read("initial-script").get("pending"):
        response.headers["X-Meethen-Initialize-Script"] = "1"
    return preferences()


@router.post("/preferences/initial-script")
def first_script(script: TranscriptScript) -> Document:
    return initialize_script(script)


router.get("/models")(models)
router.get("/minutes-clients")(minutes_clients)


class ClientSelection(Strict):
    enabled: bool
    generation: str = Field(default="", max_length=32)


@router.post("/minutes-clients/{client}")
async def set_minutes_client(client: Client, data: ClientSelection, request: Request) -> Document:
    """Only an explicit action starts a status probe. Reconnecting invalidates old previews."""
    store = catalog()
    with registry_lock:
        old = store.minutes_clients.get(client)
        if (old.generation if old else "") != data.generation:
            raise HTTPException(409, "provider_changed")
        store.minutes_clients.pop(client, None)
        attempt = store.client_attempts[client] = object()
    if data.enabled:
        try:
            result = await connected(request, lambda: meeting_clients.Connection.connect(client))
        except ClientError as error:
            raise HTTPException(409, error.code) from None
        with registry_lock:
            if store is not catalog() or store.client_attempts.get(client) is not attempt:
                raise HTTPException(409, "provider_changed")
            store.minutes_clients[client] = result
    return {"enabled": data.enabled}


class PreferencesEdit(Preferences):
    subscription_choice: SubscriptionChoice | None = None


@router.put("/preferences")
def save_settings(data: PreferencesEdit, request: Request) -> Document:
    choice = data.subscription_choice
    if choice:
        account = getattr(request.app.state, "chatgpt_account", None)
        if account is None:
            raise HTTPException(409, "subscription_changed")
        auth = account.authorization()
        if data.llm or ":" in choice.model or not auth or auth.account_id != choice.account:
            raise HTTPException(409, "subscription_changed")
        key, models = account.catalog()
        if (
            key != choice.account
            or not any(m.id == choice.model for m in models)
            or account.authorization() != auth
        ):
            raise HTTPException(409, "subscription_changed")
    return save_preferences(
        Preferences.model_validate(data.model_dump(exclude={"subscription_choice"})), choice
    )


@router.get("/glossary")
def terms() -> list[Term]:
    return Preferences.model_validate(preferences()).glossary


@router.get("/templates")
def templates() -> list[Template]:
    return Preferences.model_validate(preferences()).templates


class GlossaryEdit(Strict):
    revision: int
    glossary: list[Term] = Field(max_length=500)


class TemplateEdit(Strict):
    revision: int
    templates: list[Template] = Field(max_length=50)


@router.put("/glossary")
def update_terms(data: GlossaryEdit) -> Document:
    return save_preferences(Preferences.model_validate(preferences() | data.model_dump()))


@router.put("/templates")
def update_templates(data: TemplateEdit) -> Document:
    prefs = preferences()
    if prefs["ai"]["template"] not in {t.name for t in data.templates}:
        prefs["ai"]["template"] = ""
    return save_preferences(Preferences.model_validate(prefs | data.model_dump()))


@router.get("/providers")
def connections() -> list[Document]:
    return [clean(pid, item) for pid, item in read("providers").items()]


@router.post("/providers")
def create_connection(data: Connection) -> Document:
    return save_connection(data)


@router.put("/providers/{pid}")
def edit_connection(pid: str, data: Connection) -> Document:
    return save_connection(data, pid)


@router.delete("/providers/{pid}")
def remove_connection(pid: str) -> Document:
    return save_connection(None, pid)


@router.post("/providers/{pid}/refresh")
def test_connection(pid: str) -> Document:
    return refresh(pid)


@router.get("/provider-test")
def model_test_sample() -> Document:
    return sample()


@router.post("/providers/{pid}/test")
async def test_model(pid: str, data: ModelCheck, request: Request) -> CheckResult:
    return await connected(request, lambda: check_model(pid, data))


@router.get("/hardware")
def usage() -> Document:
    store = catalog()
    return (
        hardware(store.root)
        | store.resources.status()
        | {"policy": Policy.model_validate(read("policy")).model_dump()}
    )


@router.put("/hardware")
def configure_resources(policy: Policy) -> Document:
    return update("policy", lambda _: policy.model_dump())


@router.get("/hardware/wsl")
def wsl_status() -> Document:
    return workspace_wsl.status()


@router.post("/hardware/wsl/preview")
def review_wsl() -> Document:
    return workspace_shutdown.review(catalog().resources)


@router.post("/hardware/wsl/shutdown")
def close_wsl(action: workspace_shutdown.Shutdown) -> Document:
    return workspace_shutdown.shutdown(catalog().resources, action)


@router.get("/models/local")
def local_status(locations: bool = False) -> Document:
    store = catalog()
    with store.files.lock:
        state = store.resources.status() | {
            "downloads": {k: v.copy() for k, v in store.files.tasks.items()}
        }
    if locations:
        state["modelsDir"] = str(store.files.base)
        state["paths"] = {row["repo"]: row["url"] for row in store.local() if row["url"]}
    return state


class Command(Strict):
    action: Literal[
        "download", "register", "unregister", "remove", "cancel", "load", "unload", "benchmark"
    ]
    repo: str = Field(default="", max_length=110)
    revision: str = Field(default="main", max_length=100)
    path: str = Field(default="", max_length=1024)
    id: str = Field(default="", max_length=128)
    generation: str = Field(default="", max_length=128)


def drive(command: Command) -> Document:
    store = catalog()
    mid = command.id
    if not mid.startswith("managed:"):
        raise HTTPException(422, "external_service")
    if command.action == "unload":
        store.resources.unload(mid, load_id=command.generation)
        return local_status()
    selected = next((row for row in store.local() if row["id"] == mid), None)
    if not selected:
        raise HTTPException(404, "model_unavailable")
    kind = selected["kind"]
    start = time.monotonic()
    with model_lease(mid, kind, explicit=True) as target:
        if command.action == "benchmark":
            headers = {"Authorization": "Bearer " + target["key"]}
            try:
                if kind == "llm":
                    reply = httpx.post(
                        target["url"] + "/chat/completions",
                        headers=headers,
                        json={
                            "model": target["model"],
                            "messages": [
                                {
                                    "role": "user",
                                    "content": "Summarize in one sentence: the two pilot stores will report on Friday.",
                                }
                            ],
                            "max_tokens": 64,
                        },
                        timeout=90,
                        trust_env=False,
                    )
                else:
                    import io
                    import wave

                    data = io.BytesIO()
                    with wave.open(data, "wb") as wav:
                        wav.setparams((1, 2, 16000, 0, "NONE", ""))
                        wav.writeframes(bytes(32000))
                    reply = httpx.post(
                        target["url"] + "/audio/transcriptions",
                        headers=headers,
                        data={"model": target["model"]},
                        files={"file": ("test.wav", data.getvalue(), "audio/wav")},
                        timeout=90,
                        trust_env=False,
                    )
                result = reply.raise_for_status().json()
                if not (result.get("choices") if kind == "llm" else "text" in result):
                    raise ValueError
            except (httpx.HTTPError, ValueError, AttributeError):
                raise HTTPException(502, "benchmark_failed") from None
            elapsed = int((time.monotonic() - start) * 1000)
            store.resources.usage.append(
                {"model": mid, "event": "benchmark", "ms": elapsed, "at": int(time.time())}
            )
            return {"ms": elapsed}
    return local_status()


@router.post("/models/local")
def manage(command: Command) -> Document:
    store = catalog()
    repo = command.repo
    if command.action in ("load", "unload", "benchmark"):
        return drive(command)
    with registry_lock:
        cfg = read("local")
        current = cfg.get(repo, {})
        dest = store.files.destination(repo, command.revision)
        if command.action == "cancel":
            store.files.cancel_download(repo, command.revision, command.id)
            return local_status()
        selected = next((row for row in store.local() if row["repo"] == repo), None)
        mid = "managed:" + repo
        if (
            mid in store.resources.live
            or store.resources.loading == mid
            or repo in store.files.cancel
        ):
            raise HTTPException(409, "model_busy")
        if command.action == "register":
            path = Path(command.path)
            if (
                not path.is_absolute()
                or str(path).startswith(("//", chr(92) * 2))
                or not inspect_weights(path)
            ):
                raise HTTPException(422, "invalid_model_path")
            if path.resolve().is_relative_to(store.files.base) or (
                selected and (selected["owned"] or selected["protected"])
            ):
                raise HTTPException(409, "already_managed")
            cfg[repo] = {"revision": command.revision, "path": str(path.resolve())}
        elif command.action == "download":
            if current.get("path") or (selected and (selected["owned"] or selected["protected"])):
                raise HTTPException(409, "already_managed")
            store.files.start(repo, command.revision)
            cfg[repo] = {"revision": command.revision}
        elif command.action == "remove":
            if (
                not selected
                or not selected["owned"]
                or selected["revision"] != command.revision
                or not dest.exists()
            ):
                raise HTTPException(409, "not_owned")
            store.files.remove(repo, command.revision, generation=command.generation)
            cfg.pop(repo, None)
        elif command.action == "unregister":
            if not current.get("path"):
                raise HTTPException(409, "not_registered")
            if (
                not selected
                or not command.generation
                or command.generation != selected["generation"]
            ):
                raise HTTPException(409, "model_changed")
            cfg.pop(repo)
        update("local", lambda _: cfg)
    return local_status()
