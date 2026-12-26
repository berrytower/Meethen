"""Consent for organizing one meeting. Preview and generation never persist a draft."""

from __future__ import annotations

import hashlib
import secrets
import time
from dataclasses import dataclass, field
from typing import Literal, Protocol

from fastapi import Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from . import draft_models, draft_stream, minutes_batches, workspace_catalog
from . import draft_subscription as provider
from .ai.agents import minutes
from .ai.profile import Reasoning
from .ai.prompts import minutes as prompt
from .db import begin_write, get_session
from .local_review import check_membership
from .meeting_minutes import Saved, Selection, append_revision, selection, validate_edit
from .models import MeetingMinutes
from .processing_state import (
    PENDING,
    check_scope,
    mark,
    options,
    require_allowed,
    review_state,
)
from .schemas import OutputLanguage
from .subscription import ChatGPTAccount, SubscriptionError


class Assistant(Protocol):
    account: ChatGPTAccount | None
    configured: bool
    minutes: dict[str, Review]
    busy: bool


class Range(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    case_id: str | None = Field(default=None, min_length=1, max_length=36)
    meeting_id: str = Field(min_length=1, max_length=36)
    first: int
    last: int
    language: prompt.Language
    model: str | None = Field(default=None, min_length=1, max_length=128)
    reasoning: Reasoning | None = None
    output_language: OutputLanguage | None = None


class Preview(Range):
    token: str
    total: int
    revision: int
    sources: list[minutes.Source]
    hidden: list[int]
    batches: int
    subscription: draft_models.Destination | None
    subscription_error: Literal["models_unavailable"] | None
    prompt_version: str


class Consent(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    token: str = Field(min_length=24, max_length=80)


class Candidate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    content: minutes.Content


class Adoption(Consent, Candidate):
    pass


@dataclass
class Review:
    expires: float
    scope: Range
    revision: int
    source_digest: str
    metadata_digest: str
    prompt_digest: str
    binding: draft_models.Binding | None
    budget: int
    batches: int
    remote: bool = True
    pending: set[str] = field(default_factory=set)
    reviewed: str = ""
    used: bool = False
    references: list[list[list[str]]] | None = None
    original: str | None = None
    terms: dict[tuple[str, str], list[str]] = field(default_factory=dict)
    # Only validated intermediate notes, in memory for the life of a failed review.
    checkpoints: minutes_batches.Checkpoints = field(default_factory=dict)

    def resume_key(self) -> tuple[object, ...]:
        return (
            self.scope,
            self.revision,
            self.source_digest,
            self.metadata_digest,
            self.prompt_digest,
            self.binding,
            self.budget,
            self.batches,
            self.reviewed,
        )


def _digest(content: minutes.Content | minutes.Item) -> str:
    return hashlib.sha256(content.model_dump_json().encode()).hexdigest()


def _adopted_terms(review: Review, content: minutes.Content) -> dict[str, list[str]]:
    # Match original claims by complete text and citations, even after reordering.
    return {
        f"{name}:{index}": terms
        for name, items in content.sections()
        for index, item in enumerate(items)
        if (terms := review.terms.get((name, _digest(item)))) is not None
    }


def _resume(state: Assistant, review: Review) -> None:
    if review.batches == 1:
        return
    now = time.monotonic()
    for other in reversed(state.minutes.values()):
        if other is review or not other.checkpoints or other.expires <= now:
            continue
        if other.resume_key() == review.resume_key():
            review.checkpoints, other.checkpoints = other.checkpoints, {}
            return


def active_review(state: Assistant, token: str) -> Review:
    review = state.minutes.get(token)
    if not review or review.expires <= time.monotonic():
        raise HTTPException(410, "preview_expired")
    try:
        current = prompt.digest(review.scope.language, *minutes_batches.deployment(review.binding))
    except ValueError:
        raise HTTPException(409, "preview_changed") from None
    if review.prompt_digest != current:
        raise HTTPException(409, "preview_changed")
    return review


def _verified(session: Session, review: Review, *, locked: bool = False) -> Selection:
    scope = review.scope
    check_membership(session, scope.meeting_id, scope.case_id)
    try:
        current = selection(session, scope.meeting_id, scope.first, scope.last, locked=locked)
    except HTTPException as exc:
        if exc.status_code == 422:
            raise HTTPException(409, "preview_changed") from None
        raise
    if review_state(session, scope.meeting_id) != (review.pending, review.reviewed):
        raise HTTPException(409, "preview_changed")
    if current.digest != review.source_digest or current.metadata_digest != review.metadata_digest:
        raise HTTPException(409, "preview_changed")
    return current


def _indicate(rows: list[minutes.Source], pending: set[str]) -> list[minutes.Source]:
    return [
        row.model_copy(update={"text": PENDING + row.text}) if row.id in pending else row
        for row in rows
        if row.text
    ]


def _for_generation(session: Session, review: Review) -> list[minutes.Source]:
    check_scope(session, {review.scope.meeting_id}, review.remote)
    current = _verified(session, review)
    if current.revision != review.revision:
        raise HTTPException(409, "minutes_conflict")
    session.close()
    return _indicate(current.sources, review.pending)


async def preview(
    payload: Range, request: Request, session: Session = Depends(get_session)
) -> Preview:
    state: Assistant = request.app.state.drafts
    await run_in_threadpool(check_membership, session, payload.meeting_id, payload.case_id)
    explicit = payload.model
    policy = await run_in_threadpool(options, session, payload.meeting_id)
    if payload.reasoning is None and policy.effort is not None:
        payload = payload.model_copy(update={"reasoning": policy.effort})
    if not payload.model:
        model = policy.model
        if state.configured and not model:
            prefs = await run_in_threadpool(workspace_catalog.preferences)
            model = prefs.get("organize_llm") or prefs.get("llm") or ""
        if model:
            payload = payload.model_copy(update={"model": model})
    await run_in_threadpool(session.close)
    binding = destination = None
    unavailable = False
    try:
        binding, destination = await run_in_threadpool(
            draft_models.destination,
            state,
            payload.model,
            payload.reasoning,
            **draft_models.output_option(payload.output_language, manual_model=explicit),
        )
    except SubscriptionError:
        unavailable = True
    try:
        digest = prompt.digest(payload.language, *minutes_batches.deployment(binding))
        budget = minutes_batches.input_budget(payload.language, binding, destination)
    except ValueError:
        raise HTTPException(503, "models_unavailable") from None
    require_allowed(policy, destination)
    remote = getattr(destination, "remote", True)
    await run_in_threadpool(check_membership, session, payload.meeting_id, payload.case_id)
    await run_in_threadpool(check_scope, session, {payload.meeting_id}, remote)
    current = await run_in_threadpool(
        selection, session, payload.meeting_id, payload.first, payload.last
    )
    pending, reviewed = await run_in_threadpool(review_state, session, payload.meeting_id)
    count = len(
        await run_in_threadpool(minutes_batches.plan, _indicate(current.sources, pending), budget)
    )
    if count > 1 and draft_models.delegated(binding):
        raise HTTPException(422, "minutes_range_too_large")
    now = time.monotonic()
    token = secrets.token_urlsafe(32)
    state.minutes = {key: item for key, item in state.minutes.items() if item.expires > now}
    if len(state.minutes) >= 128:
        del state.minutes[next(iter(state.minutes))]
    state.minutes[token] = Review(
        now + 1800,
        payload,
        current.revision,
        current.digest,
        current.metadata_digest,
        digest,
        binding,
        budget,
        count,
        remote,
        pending,
        reviewed,
    )
    return Preview(
        **payload.model_dump(),
        token=token,
        total=current.total,
        revision=current.revision,
        sources=[s for s in current.sources if s.text],
        hidden=[s.number for s in current.sources if not s.text],
        batches=count,
        subscription=destination,
        subscription_error="models_unavailable" if unavailable else None,
        prompt_version=prompt.VERSION,
    )


async def generate(
    payload: Consent, request: Request, session: Session = Depends(get_session)
) -> Candidate:
    state: Assistant = request.app.state.drafts
    review = active_review(state, payload.token)
    if review.used:
        raise HTTPException(409, "preview_already_used")
    if state.busy:
        raise HTTPException(429, "draft_in_progress")
    state.busy = True
    review.used = True

    async def check() -> None:
        # The official tool may have waited for account and model discovery.
        await run_in_threadpool(_for_generation, session, review)
        await run_in_threadpool(draft_models.revalidate, state.account, review.binding)
        active_review(state, payload.token)
        if await request.is_disconnected():
            raise HTTPException(499, "draft_cancelled")

    try:
        async with draft_models.prepare_manual(state.account, review.binding, check) as (
            bearer,
            model,
        ):
            rows = await run_in_threadpool(_for_generation, session, review)
            await run_in_threadpool(draft_models.revalidate, state.account, review.binding)
            if await request.is_disconnected():
                raise HTTPException(499, "draft_cancelled")
            active_review(state, payload.token)
            draft_stream.protect(
                request,
                session,
                lambda: draft_models.verify(
                    state.account, active_review(state, payload.token).binding
                ),
                lambda reader: run_in_threadpool(_for_generation, reader, review),
            )

            async def progress(depth: int, current: int, total: int) -> None:
                await draft_stream.activity(
                    request,
                    "batch",
                    {
                        "current": current,
                        "total": total,
                        "stage": "chunk" if not depth else "merge",
                    },
                )
                # Each additional call is a new dispatch under the same approval.
                await run_in_threadpool(_for_generation, session, review)
                await run_in_threadpool(draft_models.revalidate, state.account, review.binding)
                if await request.is_disconnected():
                    raise HTTPException(499, "draft_cancelled")
                active_review(state, payload.token)

            _resume(state, review)
            content = await provider.connected(
                request,
                lambda: provider.guarded(
                    minutes_batches.organize(
                        bearer,
                        model,
                        review.scope.language,
                        rows,
                        review.budget,
                        review.batches,
                        review.checkpoints,
                        progress,
                    )
                ),
                review,
            )
            await draft_stream.checking(request)
            await run_in_threadpool(_for_generation, session, review)
            await run_in_threadpool(draft_models.verify, state.account, review.binding)
            active_review(state, payload.token)
            references = content.references()
            valid = {row.id for row in rows}
            if any(not valid.issuperset(refs) for section in references for refs in section):
                raise HTTPException(502, "invalid_draft")
            for _, section in content.sections():
                for point in section:
                    if review.pending.intersection(point.citations):
                        point.text = mark(point.text)
            review.references = references
            review.original = _digest(content)
            review.terms = {
                (name, _digest(item)): item.terms
                for name, items in content.sections()
                for item in items
            }
            review.checkpoints.clear()
            return Candidate(content=content)
    finally:
        state.busy = False


def save(payload: Adoption, request: Request, session: Session = Depends(get_session)) -> Saved:
    state: Assistant = request.app.state.drafts
    review = active_review(state, payload.token)
    validate_edit(review.references, payload.content)
    scope = review.scope
    begin_write(session)
    current = _verified(session, review, locked=True)
    draft_models.verify(state.account, review.binding)
    active_review(state, payload.token)
    if not review.binding:
        raise HTTPException(409, "subscription_changed")
    request_digest = hashlib.sha256(payload.token.encode()).hexdigest()
    body = payload.content.model_dump()
    row = MeetingMinutes(
        meeting_id=scope.meeting_id,
        revision=review.revision + 1,
        first=scope.first,
        last=scope.last,
        total=current.total,
        content=body,
        edited=_digest(payload.content) != review.original,
        source_digest=review.source_digest,
        request_digest=request_digest,
        prompt_digest=review.prompt_digest,
        prompt_version=prompt.VERSION,
        model=review.binding.model,
    )
    terms = _adopted_terms(review, payload.content)
    return append_revision(
        session,
        current,
        row,
        {k: v for k, v in terms.items() if v},
        generated=set(terms),
        languages=(scope.language, getattr(review.binding, "output_language", "ui")),
    )
