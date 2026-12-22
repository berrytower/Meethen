"""Opt-in, ephemeral text previews. Only the original endpoint can produce a result."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import Any

from fastapi import HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from sqlalchemy.orm import Session
from starlette.types import Receive, Scope, Send

from .ai.live_text import sink

MEDIA = "application/x-ndjson"


async def activity(request: Request, name: str, data: dict[str, Any]) -> None:
    notify = getattr(request.state, "activity", None)
    if notify:
        await notify(name, data)


async def checking(request: Request) -> None:
    """Only signal the boundary actually reached by the generation handler."""
    notify = getattr(request.state, "checking", None)
    if notify is not None:
        await notify()


def protect(
    request: Request,
    session: Session,
    check_access: Callable[[], None],
    revalidate: Callable[[Session], Awaitable[Any]],
) -> None:
    """Recheck credentials and notice edits made while the provider is streaming."""
    if sink.get() is None:
        return
    version: int | None = None

    def current() -> int | None:
        check_access()
        connection = session.connection()
        if connection.dialect.name == "sqlite":
            return int(connection.exec_driver_sql("PRAGMA data_version").scalar_one())
        return None

    async def verify() -> None:
        nonlocal version
        observed = await run_in_threadpool(current)
        if version is None or observed != version:
            # Each regular verifier releases its own session. Keep the watch on
            # the same connection across reads and reject changes during the check.
            with Session(session.get_bind()) as reader:
                await revalidate(reader)
            if observed != await run_in_threadpool(current):
                raise HTTPException(409, "preview_changed")
            version = observed

    request.state.check_partial = verify


class LiveResponse(Response):
    """Write validated JSON as usual unless the model actually yields early text.

    Sending directly provides backpressure. The original endpoint still owns the
    disconnect watcher, single-use approval and final citation checks.
    """

    def __init__(self, request: Request, handler: Callable[[Request], Awaitable[Response]]):
        super().__init__(
            media_type=MEDIA, headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"}
        )
        del self.headers["content-length"]
        self.request = request
        self.handler = handler

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        started = False

        async def line(event: dict[str, Any], *, more: bool) -> None:
            data = json.dumps(event, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
            await send({"type": "http.response.body", "body": data, "more_body": more})

        async def emit(field: str, index: int, text: str) -> None:
            nonlocal started
            await self.request.state.check_partial()
            if not started:
                await send(
                    {"type": "http.response.start", "status": 200, "headers": self.raw_headers}
                )
                started = True
            await line({"type": "text", "field": field, "index": index, "text": text}, more=True)

        async def check_started() -> None:
            if started and self.request.headers.get("x-meethen-phases") == "1":
                await line({"type": "checking"}, more=True)

        async def report(name: str, data: dict[str, Any]) -> None:
            nonlocal started
            if self.request.headers.get("x-meethen-phases") != "1":
                return
            if not started:
                await send(
                    {"type": "http.response.start", "status": 200, "headers": self.raw_headers}
                )
                started = True
            await line({"type": "activity", "name": name, "data": data}, more=True)

        self.request.state.activity = report
        self.request.state.checking = check_started
        token = sink.set(emit)
        try:
            result = await self.handler(self.request)
        except Exception as error:
            if not started:
                raise
            status = error.status_code if isinstance(error, HTTPException) else 502
            detail = error.detail if isinstance(error, HTTPException) else "draft_unavailable"
            await line({"type": "error", "status": status, "detail": detail}, more=False)
            return
        finally:
            sink.reset(token)
        if not started:
            result.headers["Cache-Control"] = "no-store"
            await result(scope, receive, send)
            return
        await line({"type": "result", "value": json.loads(bytes(result.body))}, more=False)
