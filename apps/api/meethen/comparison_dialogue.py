"""Per-send consent to discuss selected excerpts. Never persist a conversation."""

import secrets
import time
from dataclasses import dataclass
from typing import Annotated, Literal, Protocol

from fastapi import Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy.orm import Session

from . import draft_models, draft_stream
from . import draft_subscription as provider
from .ai.agents import comparison as agent
from .ai.profile import Reasoning
from .ai.prompts import comparison as prompt
from .config import get_settings
from .db import get_session
from .evidence import config_hash
from .local_comparison import Quote
from .local_passages import Digest, Identifier
from .local_review import (
    ReviewScope,
    reviewed_comparison,
    stable_read,
)
from .processing_state import check_scope, options
from .schemas import OutputLanguage
from .subscription import ChatGPTAccount, SubscriptionError

Token = Annotated[str, StringConstraints(min_length=24, max_length=80)]


class PriorTurn(prompt.Turn):
    token: Token


class ComparisonQuestion(ReviewScope):
    model_config = ConfigDict(extra="forbid", strict=True)
    meeting_id: Identifier
    model: str | None = Field(default=None, min_length=1, max_length=128)
    reasoning: Reasoning | None = None
    output_language: OutputLanguage | None = None
    question: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
    history: list[PriorTurn] = Field(max_length=2)

    digest: Digest
    remote_digest: Digest | None = None
    selected: list[Digest] = Field(min_length=1, max_length=8)
    allow_notes: bool = False
    allow_past: bool = False

    def fingerprint(self) -> str:
        return config_hash(self.model_dump(exclude={"token", "result"}))

    def conversation(self) -> str:
        return config_hash(
            self.model_dump(exclude={"token", "result", "question", "history", "reasoning"})
        )


class ComparisonSend(ComparisonQuestion):
    token: Token


class ComparisonApply(ComparisonSend):
    result: agent.Result


class ComparisonPreview(BaseModel):
    token: str
    sources: list[Quote]
    subscription: draft_models.Destination | None
    subscription_error: Literal["models_unavailable"] | None
    prompt_version: str


@dataclass
class Approval:
    expires: float
    fingerprint: str
    conversation: str
    instructions: str
    binding: draft_models.Binding | None
    remote: bool = True
    used: bool = False
    turn: str | None = None
    result: str | None = None


class Assistant(Protocol):
    account: ChatGPTAccount | None
    configured: bool
    comparisons: dict[str, Approval]
    busy: bool


def _comparison(session: Session, q: ComparisonQuestion, remote: bool) -> list[Quote]:
    digest = q.remote_digest if remote and q.remote_digest else q.digest
    try:
        view = reviewed_comparison(session, q.meeting_id, q, digest, remote=remote)
    except HTTPException as error:
        if q.allow_past and error.detail == "local_sources_changed":
            raise HTTPException(409, "incomplete_comparison") from None
        raise
    chosen = {item.key: item for item in view.quotes}
    if remote and q.remote_digest and not chosen.keys() >= set(q.selected):
        raise HTTPException(403, "incomplete_comparison")
    if len(q.selected) != len(set(q.selected)) or not chosen.keys() >= set(q.selected):
        raise HTTPException(409, "preview_changed")
    rows = [chosen[key] for key in q.selected]
    # Grant exactly the selected categories. No blanket grant to future notes or meetings.
    if (
        any(item.kind == "note" for item in rows) != q.allow_notes
        or any(item.meeting_id != q.meeting_id for item in rows) != q.allow_past
    ):
        raise HTTPException(403, "local_confirmation_required")
    return rows


def _sources(
    session: Session,
    q: ComparisonQuestion,
    account: ChatGPTAccount | None = None,
    binding: draft_models.Binding | None = None,
    remote: bool = False,
) -> list[Quote]:
    try:
        if not get_settings().text_only:
            raise HTTPException(404, "text_workspace_required")
        with stable_read(session):
            rows = _comparison(session, q, remote)
            check_scope(session, {q.meeting_id, *(r.meeting_id for r in rows)}, remote)
            if account is not None or binding is not None:
                draft_models.verify(account, binding)
        return rows
    finally:
        session.close()


def _history(
    state: Assistant, q: ComparisonQuestion, binding: draft_models.Binding | None
) -> list[prompt.Turn]:
    turns = []
    for item in q.history:
        ticket = state.comparisons.get(item.token)
        turn = prompt.Turn.model_validate(item.model_dump(exclude={"token"}))
        if (
            not ticket
            or ticket.expires <= time.monotonic()
            or ticket.conversation != q.conversation()
            or not draft_models.same_conversation(ticket.binding, binding)
            or ticket.instructions != prompt.digest(q.language)
            or ticket.turn != config_hash(turn.model_dump())
        ):
            raise HTTPException(409, "preview_changed")
        turns.append(turn)
    return turns


async def preview(
    payload: ComparisonQuestion, request: Request, session: Session = Depends(get_session)
) -> ComparisonPreview:
    state: Assistant = request.app.state.drafts
    requested = payload.model
    if not requested and not payload.allow_past:
        requested = (await run_in_threadpool(options, session, payload.meeting_id)).model or None
    binding = destination = None
    unavailable = False
    try:
        binding, destination = await run_in_threadpool(
            draft_models.destination,
            state,
            requested,
            payload.reasoning,
            **draft_models.output_option(payload.output_language, manual_model=payload.model),
        )
    except SubscriptionError:
        unavailable = True
    rows = await run_in_threadpool(
        _sources, session, payload, remote=getattr(destination, "remote", True)
    )
    now = time.monotonic()
    state.comparisons = {k: v for k, v in state.comparisons.items() if v.expires > now}
    if len(state.comparisons) >= 128:
        del state.comparisons[next(iter(state.comparisons))]
    _history(state, payload, binding)
    token = secrets.token_urlsafe(32)
    state.comparisons[token] = Approval(
        now + 1800,
        payload.fingerprint(),
        payload.conversation(),
        prompt.digest(payload.language),
        binding,
        getattr(destination, "remote", True),
    )
    return ComparisonPreview(
        token=token,
        sources=rows,
        subscription=destination,
        prompt_version=prompt.VERSION,
        subscription_error="models_unavailable" if unavailable else None,
    )


def _ticket(state: Assistant, q: ComparisonSend) -> Approval:
    ticket = state.comparisons.get(q.token)
    if not ticket or ticket.expires <= time.monotonic():
        raise HTTPException(410, "preview_expired")
    if ticket.fingerprint != q.fingerprint() or ticket.instructions != prompt.digest(q.language):
        raise HTTPException(409, "preview_changed")
    return ticket


async def _verified(state: Assistant, session: Session, q: ComparisonSend) -> list[Quote]:
    binding = _ticket(state, q).binding
    await run_in_threadpool(draft_models.verify, state.account, binding)
    rows = await run_in_threadpool(
        _sources, session, q, state.account, binding, _ticket(state, q).remote
    )
    _ticket(state, q)
    return rows


async def generate(
    payload: ComparisonSend, request: Request, session: Session = Depends(get_session)
) -> agent.Result:
    state: Assistant = request.app.state.drafts
    ticket = _ticket(state, payload)
    if ticket.used:
        raise HTTPException(409, "preview_already_used")
    if state.busy:
        raise HTTPException(429, "draft_in_progress")
    ticket.used = state.busy = True

    async def check_dispatch() -> None:
        await _verified(state, session, payload)
        await run_in_threadpool(draft_models.revalidate, state.account, ticket.binding)
        _history(state, payload, ticket.binding)
        if await request.is_disconnected():
            raise HTTPException(499, "draft_cancelled")

    try:
        async with draft_models.prepare_manual(state.account, ticket.binding, check_dispatch) as (
            bearer,
            model,
        ):
            # Finish pending I/O before the final source lookup. A meeting may have
            # left the selected case while the browser or subscription was checked.
            if await request.is_disconnected():
                raise HTTPException(499, "draft_cancelled")
            rows = await _verified(state, session, payload)
            groups = {payload.meeting_id: 0}
            records = [
                agent.Record(
                    key=r.key,
                    group=groups.setdefault(r.meeting_id, len(groups)),
                    kind=r.kind,
                    text=r.text,
                )
                for r in rows
            ]
            history = _history(state, payload, ticket.binding)
            draft_stream.protect(
                request,
                session,
                lambda: draft_models.verify(state.account, _ticket(state, payload).binding),
                lambda reader: _verified(state, reader, payload),
            )
            approvals = [state.comparisons[item.token] for item in payload.history]
            reply = await provider.connected(
                request,
                lambda: provider.guarded(
                    agent.generate(
                        bearer, model, payload.language, records, payload.question, history
                    )
                ),
                ticket,
                *approvals,
            )
            await draft_stream.checking(request)
            await _verified(state, session, payload)
            if not set(reply.citations) <= {row.key for row in rows}:
                raise HTTPException(502, "invalid_draft")
            turn = prompt.Turn(
                question=payload.question,
                answer=reply.answer,
                clarification=reply.question,
                suggestion=reply.suggestion,
            )
            ticket.turn = config_hash(turn.model_dump())
            ticket.result = config_hash(reply.model_dump())
            return reply
    finally:
        state.busy = False


async def check(
    payload: ComparisonApply, request: Request, session: Session = Depends(get_session)
) -> None:
    state: Assistant = request.app.state.drafts
    if _ticket(state, payload).result != config_hash(payload.result.model_dump()):
        raise HTTPException(409, "preview_changed")
    await _verified(state, session, payload)
