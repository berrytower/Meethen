"""Bind preview and execution to one ChatGPT login and one plan model."""

from __future__ import annotations

import asyncio
import math
import time
from collections.abc import Callable, Coroutine
from dataclasses import dataclass
from typing import Any, Protocol

import httpx
from fastapi import HTTPException, Request
from openai import APIError, APIStatusError, APITimeoutError
from pydantic import BaseModel

from .ai import responses
from .ai.agents import draft
from .ai.assignments import MeetingTask
from .ai.prompts.draft import Previous, PromptSpec
from .schemas import TranscriptSearchHit
from .subscription import ChatGPTAccount, SubscriptionError


class Destination(BaseModel):
    account_id: str
    email: str | None
    model: str
    model_name: str


@dataclass(frozen=True)
class Binding:
    account_id: str
    generation: str
    model: str
    explicit: bool = False
    levels: tuple[str, ...] | None = None


def destination(
    account: ChatGPTAccount, requested: str | None = None
) -> tuple[Binding | None, Destination | None]:
    """A catalog lookup contains no question, workspace identifiers or passages."""
    before = account.authorization()
    if before is None:
        return None, None
    client, models = account.catalog()
    if not models or client != before.account_id or account.authorization() != before:
        raise SubscriptionError("Subscription model unavailable.")
    model = (
        next((m for m in models if m.id == requested), None)
        if requested is not None
        else next((m for m in models if m.is_default), models[0])
    )
    if not model or not model.id:
        raise SubscriptionError("Subscription model unavailable.")
    return (
        Binding(client, before.generation, model.id, requested is not None, model.levels),
        Destination(account_id=client, email=before.email, model=model.id, model_name=model.name),
    )


def verify(account: ChatGPTAccount, binding: Binding | None) -> None:
    """Local check used just before dispatch, on completion and before reuse."""
    grant = account.authorization()
    if (
        not binding
        or not grant
        or grant.account_id != binding.account_id
        or grant.generation != binding.generation
    ):
        raise HTTPException(409, "subscription_changed")


def prepare(account: ChatGPTAccount, binding: Binding | None) -> tuple[str, str]:
    verify(account, binding)
    try:
        current, _ = destination(account, binding.model if binding and binding.explicit else None)
        if current is None or binding != current:
            raise HTTPException(409, "subscription_changed")
        _, bearer = account.bearer(current.account_id)
        verify(account, binding)
        return bearer, current.model
    except SubscriptionError as exc:
        if exc.status == 503:
            raise HTTPException(503, "models_unavailable") from None
        raise HTTPException(409, "subscription_changed") from None


async def generate(
    token: responses.Access | MeetingTask,
    model: str,
    spec: PromptSpec,
    question: str,
    rows: list[TranscriptSearchHit],
    previous: Previous | None = None,
) -> draft.Draft:
    return await guarded(draft.generate(token, model, spec, question, rows, previous))


class _Preview(Protocol):
    expires: float


async def connected[Result](
    request: Request, job: Callable[[], Coroutine[Any, Any, Result]], *previews: _Preview
) -> Result:
    """Cancel on disconnect. Only the verified, dispatched turn pauses its review clock."""
    started = time.monotonic()
    active = [(p, p.expires) for p in previews]
    if any(deadline <= started for _, deadline in active):
        raise HTTPException(410, "preview_expired")
    task = asyncio.create_task(job())
    for preview, _ in active:
        preview.expires = math.inf
    try:
        while not task.done():
            await asyncio.wait([task], timeout=0.25)
            if await request.is_disconnected():
                raise HTTPException(499, "draft_cancelled")
        return task.result()
    finally:
        elapsed = time.monotonic() - started
        for preview, deadline in active:
            # Never restore a revoked approval or reinsert an evicted preview.
            if preview.expires == math.inf:
                preview.expires = deadline + elapsed
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def guarded[Result](job: Coroutine[Any, Any, Result]) -> Result:
    """Expose only stable error codes. Provider diagnostics may contain input."""
    try:
        return await job
    except draft.InvalidDraft:
        raise HTTPException(502, "invalid_draft") from None
    except (TimeoutError, APITimeoutError, httpx.TimeoutException):
        raise HTTPException(504, "draft_timeout") from None
    except (APIStatusError, httpx.HTTPStatusError) as exc:
        if exc.response.status_code in {401, 403}:
            raise HTTPException(401, "subscription_rejected") from None
        if exc.response.status_code == 429:
            raise HTTPException(429, "subscription_limit") from None
        raise HTTPException(502, "draft_unavailable") from None
    except (APIError, httpx.HTTPError, responses.IncompleteResponse, ValueError):
        raise HTTPException(502, "draft_unavailable") from None
