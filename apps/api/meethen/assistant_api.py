"""Same-origin single-use work orders for Meethen's meeting assistant."""

from __future__ import annotations

import asyncio
import secrets
import time
from collections.abc import Callable, Coroutine
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from . import assistant_data, draft_models, draft_stream, draft_subscription
from .assistant_context import Library, Task
from .assistant_data import Object
from .assistant_runtime import Run
from .assistant_tables import ChatTurn, Knowledge, Reminder
from .db import begin_write, get_session
from .processing_state import options
from .subscription import SubscriptionError
from .workspace_access import require_workspace_origin


class Local(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()

        async def checked(request: Request) -> Response:
            try:
                response = await handler(request)
            except RequestValidationError:
                raise HTTPException(422, "invalid_assistant_request") from None
            response.headers["Cache-Control"] = "no-store"
            return response

        async def guard(request: Request) -> Response:
            drafts = getattr(request.app.state, "drafts", None)
            if not drafts:
                raise HTTPException(404, "drafts_disabled")
            require_workspace_origin(request, drafts.host)
            if request.method in ("POST", "PUT"):
                if request.headers.get("content-type", "").split(";")[0] != "application/json":
                    raise HTTPException(415, "json_required")
                length = request.headers.get("content-length", "")
                if not length.isdecimal() or len(length) > 8 or int(length) > 4 * 1024 * 1024:
                    raise HTTPException(413, "request_too_large")
            if self.name == "run" and request.headers.get("accept") == draft_stream.MEDIA:
                return draft_stream.LiveResponse(request, checked)
            return await checked(request)

        return guard


router = APIRouter(prefix="/api/v1/assistant", tags=["Meeting assistant"], route_class=Local)
for route in assistant_data.router.routes:
    if isinstance(route, APIRoute):
        router.add_api_route(route.path, route.endpoint, methods=list(route.methods or []))


def issue(state: Any, job: Run) -> str:
    now = time.monotonic()
    active: dict[str, Run] = {
        k: v for k, v in getattr(state, "assistant_jobs", {}).items() if v.expires > now
    }
    if len(active) >= 32:
        active.pop(next(iter(active)))
    nonce = secrets.token_urlsafe(32)
    active[nonce] = job
    state.assistant_jobs = active
    return nonce


@router.post("/preview")
async def preview(
    payload: Task, request: Request, session: Session = Depends(get_session)
) -> Object:
    state = request.app.state.drafts
    if payload.mode == "chat" and not payload.question.strip():
        raise HTTPException(422, "question_required")
    if payload.intent == "edit" and payload.draft is None:
        raise HTTPException(422, "draft_required")
    if payload.intent == "note" and not payload.notes:
        raise HTTPException(403, "outside_scope")
    requested = payload.model
    if not requested and (payload.scope == "meeting" or payload.mode.startswith("index")):
        requested = (await run_in_threadpool(options, session, payload.meeting_id)).model or None
    try:
        binding, destination = await run_in_threadpool(
            draft_models.destination,
            state,
            requested,
            payload.reasoning,
            **draft_models.output_option(payload.output_language, manual_model=payload.model),
        )
    except SubscriptionError:
        raise HTTPException(409, "model_unavailable") from None
    if not binding or not destination:
        raise HTTPException(409, "model_unavailable")
    if draft_models.delegated(binding) and (
        payload.mode != "chat"
        or payload.intent != "ask"
        or payload.reminders
        or payload.direct_reminder
    ):
        raise HTTPException(403, "outside_scope")
    lib = await run_in_threadpool(Library, session, payload, getattr(destination, "remote", True))
    job = Run(
        lib,
        binding,
        getattr(destination, "context", 8192),
        getattr(destination, "tools", False),
        getattr(destination, "parallel", False),
    )
    await run_in_threadpool(job.setup, session)
    return dict(
        token=issue(state, job),
        subscription=destination,
        context=job.context,
        tools=job.tools,
        used=job.used,
        meetings=len(lib.docs),
        **({"excluded": lib.excluded} if lib.excluded else {}),
        sources=[m.public() for m in lib.docs.values()],
    )


class Confirmation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    token: str = Field(min_length=24, max_length=80)
    decision: Literal["continue", "answer", "stop"] | None = None
    confirm_workspace: bool = False


def result(job: Run, answer: str, *, continuation: str | None = None) -> Object:
    return dict(
        answer=answer,
        activities=job.activities,
        used=job.used,
        context=job.context,
        stale=[] if job.lib.q.mode.startswith("index") else sorted(job.lib.stale),
        continuation=continuation,
        draft=None,
        note=None,
        reminder=None,
        reminder_proposal=None,
    )


def finish(session: Session, job: Run, answer: str) -> Object:
    begin_write(session)
    job.lib.verify(session)
    q = job.lib.q
    output = result(job, answer)
    if q.mode.startswith("index"):
        index = session.get(Knowledge, q.meeting_id)
        if not index:
            index = Knowledge(
                meeting_id=q.meeting_id, revision=job.lib.docs["m0"].revision, terms={}, stale=[]
            )
            session.add(index)
        index.terms = {**index.terms, **job.refresh}
        index.stale = [key for key in index.stale if key not in job.refresh]
        index.dismissed = False
    else:
        staged = job.staged
        output.update(draft=staged.draft, note=staged.note)
        if staged.reminder:
            proposal = staged.reminder
            if q.direct_reminder and q.intent == "reminder":
                output["reminder"] = assistant_data.reminder(
                    assistant_data.schedule(session, proposal)
                )
            else:
                output["reminder_proposal"] = dict(
                    id=proposal.request_id,
                    text=proposal.text,
                    meeting_id=proposal.meeting_id,
                    due_at=proposal.due_at.isoformat(),
                    state="pending",
                    revision=0,
                )
        if staged.change:
            rid, change = staged.change
            row = session.get(Reminder, rid)
            if not row or row.revision != change.revision:
                raise HTTPException(409, "reminder_conflict")
            output["reminder_proposal"] = dict(
                id=rid, meeting_id=row.meeting_id, **change.model_dump(mode="json")
            )
        question = q.question or ("Follow-up analysis" if q.language == "en" else "延伸分析")
        session.add(
            ChatTurn(
                meeting_id=q.meeting_id,
                created_at=assistant_data.timestamp(),
                question=question,
                answer=answer,
                activities=job.activities,
                sources=sorted(job.lib.history_scope),
                reset=False,
            )
        )
    session.commit()
    return output


@router.post("/run")
async def run(
    payload: Confirmation, request: Request, session: Session = Depends(get_session)
) -> Object:
    state = request.app.state.drafts
    job: Run | None = getattr(state, "assistant_jobs", {}).pop(payload.token, None)
    if not job or job.expires <= time.monotonic():
        raise HTTPException(410, "preview_expired")
    if bool(job.rounds) != bool(payload.decision):
        raise HTTPException(409, "preview_changed")
    if (
        draft_models.delegated(job.binding)
        and job.lib.q.scope == "workspace"
        and not payload.confirm_workspace
    ):
        raise HTTPException(403, "workspace_confirmation_required")
    if payload.decision == "stop":
        return result(job, "")
    if state.busy:
        await draft_stream.activity(request, "queue", {})
    while state.busy:
        if await request.is_disconnected():
            raise HTTPException(499, "draft_cancelled")
        if time.monotonic() >= job.expires:
            raise HTTPException(410, "preview_expired")
        await asyncio.sleep(0.15)
    state.busy = True
    try:

        async def check_sources(reader: Session) -> None:
            await run_in_threadpool(job.lib.verify, reader)

        draft_stream.protect(
            request, session, lambda: draft_models.verify(state.account, job.binding), check_sources
        )

        async def check_dispatch() -> None:
            await job.check(request, session)
            if await request.is_disconnected():
                raise HTTPException(499, "draft_cancelled")

        async def execute() -> str | None:
            await job.check(request, session)
            async with draft_models.prepare_manual(state.account, job.binding, check_dispatch) as (
                token,
                model,
            ):
                return await job.generate(
                    request, session, token, model, payload.decision == "answer"
                )

        answer = await draft_subscription.connected(
            request, lambda: draft_subscription.guarded(execute()), job
        )
        await draft_stream.checking(request)
        await job.check(request, session)
        if answer is None:
            return result(job, "", continuation=issue(state, job))
        if await request.is_disconnected():
            raise HTTPException(499, "draft_cancelled")
        return await run_in_threadpool(finish, session, job, answer)
    finally:
        state.busy = False
