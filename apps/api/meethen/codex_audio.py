"""Discover and bind an audio-only Codex destination without sharing credentials."""

import asyncio
import hashlib
import json
from collections.abc import Awaitable, Callable
from contextlib import AsyncExitStack, suppress
from pathlib import Path
from typing import Any

from pydantic import BaseModel

from . import codex_transport as transport
from .ai.agents import audio_review as audio
from .ai.prompts.audio_review import BATCH_INSTRUCTIONS, BatchReview
from .codex_transport import Unavailable as Unavailable
from .schemas import CodexAudio


class CodexCatalog(BaseModel):
    status: str
    models: list[CodexAudio] = []
    email: str = ""


async def _account(server: transport.Server) -> dict[str, Any]:
    account = (await server.rpc("account/read", refreshToken=False)).get("account") or {}
    if account.get("type") != "chatgpt" or not account.get("email"):
        raise Unavailable("codex_login")
    return dict(account)


def _choice(path: Path, account: dict[str, Any], model: str) -> CodexAudio:
    stamp = path.stat()
    key = json.dumps([str(path), stamp.st_size, stamp.st_mtime_ns, account, model], sort_keys=True)
    return CodexAudio(model=model, generation=hashlib.sha256(key.encode()).hexdigest())


async def _models(server: transport.Server) -> dict[str, str | None]:
    result: dict[str, str | None] = {}
    cursor = None
    for _ in range(10):
        page = await server.rpc("model/list", limit=100, cursor=cursor)
        for item in page["data"]:
            if item.get("hidden") or "audio" not in item.get("inputModalities", []):
                continue
            levels = [e["reasoningEffort"] for e in item.get("supportedReasoningEfforts", [])]
            result[item["id"]] = "low" if "low" in levels else None
        cursor = page.get("nextCursor")
        if not cursor:
            break
    if not result:
        raise Unavailable("codex_unsupported")
    return result


# Isolate errors from the optional binary and never propagate its diagnostics.
_PROTOCOL_ERRORS = (
    OSError,
    ValueError,
    TypeError,
    KeyError,
    AttributeError,
    NotImplementedError,
    RecursionError,
)


async def discover() -> CodexCatalog:
    reason = "codex_missing"
    for path in transport.executables():
        try:
            async with asyncio.timeout(15), transport.connect(path) as server:
                account = await _account(server)
                models = await _models(server)
                return CodexCatalog(
                    status="ready",
                    email=account["email"],
                    models=[_choice(path, account, m) for m in models],
                )
        except Unavailable as exc:
            if reason != "codex_login":
                reason = exc.reason
        except _PROTOCOL_ERRORS:
            if reason == "codex_missing":
                reason = "codex_unavailable"
    return CodexCatalog(status=reason)


async def _release(stack: AsyncExitStack) -> None:
    # Cleanup failures must not replace a review outcome or a cancellation.
    with suppress(OSError):
        await stack.aclose()


class Listener:
    """One process per review and an independent ephemeral thread for each batch."""

    def __init__(self, choice: CodexAudio, stack: AsyncExitStack):
        self.choice = choice
        self.stack = stack
        self.server: transport.Server | None = None
        self.effort: str | None = None
        self.path: Path | None = None

    async def _open(self) -> None:
        paths = transport.executables()
        if not paths:
            raise Unavailable("codex_missing")
        reason = "codex_changed"
        for path in paths:
            try:
                async with AsyncExitStack() as trial:
                    server = await trial.enter_async_context(transport.connect(path))
                    account = await _account(server)
                    if _choice(path, account, self.choice.model) != self.choice:
                        continue
                    models = await _models(server)
                    if self.choice.model not in models:
                        raise Unavailable("codex_changed")
                    self.effort = models[self.choice.model]
                    self.server, self.path = server, path
                    self.stack.push_async_callback(_release, trial.pop_all())
                    return
            except Unavailable as exc:
                reason = exc.reason
            except _PROTOCOL_ERRORS:
                reason = "codex_unavailable"
        raise Unavailable(reason)

    async def _verify(self) -> None:
        if (
            not self.server
            or not self.path
            or _choice(self.path, await _account(self.server), self.choice.model) != self.choice
        ):
            raise Unavailable("codex_changed")

    async def compare(
        self, clips: list[tuple[audio.Passage, bytes]], check: Callable[[], Awaitable[None]]
    ) -> list[str]:
        try:
            async with asyncio.timeout(40):
                if self.server is None:
                    await self._open()
                if self.server is None:
                    raise Unavailable()
                thread = await self.server.thread(self.choice.model, BATCH_INSTRUCTIONS)
                parts = audio.batch_input(self.choice.model, clips)
        except TimeoutError:
            raise Unavailable("timeout") from None
        except _PROTOCOL_ERRORS:
            raise Unavailable() from None
        await check()
        try:
            async with asyncio.timeout(180):
                await self._verify()
                raw = await self.server.turn(
                    thread, parts, BatchReview.model_json_schema(), self.effort
                )
                await self._verify()
        except TimeoutError:
            raise Unavailable("timeout") from None
        except _PROTOCOL_ERRORS:
            raise Unavailable() from None
        try:
            return audio.batch_output(raw, len(clips))
        except ValueError:
            raise Unavailable("invalid_reply") from None
