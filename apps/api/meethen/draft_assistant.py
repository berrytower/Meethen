"""Local preview and explicit, single-use consent for an optional writing assistant."""

from __future__ import annotations

import hashlib
import secrets
import time
from collections.abc import Callable, Coroutine
from dataclasses import dataclass
from typing import Annotated, Any, Literal, Self

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from . import (
    codex_audio,
    comparison_dialogue,
    draft_models,
    draft_sources,
    draft_stream,
    draft_subscription,
    minutes_workflow,
    transcript_review,
)
from .ai.agents.draft import Draft
from .ai.profile import Reasoning
from .ai.prompts.draft import Mode, Previous, PromptSpec, Revision, spec
from .db import get_session
from .draft_models import Binding, Destination
from .models import Meeting, MeetingStatus, PendingMeetingCleanup, TranscriptSegment
from .processing_state import PENDING, check_scope, flagged, options, restricted
from .schemas import InterfaceLanguage, OutputLanguage, TranscriptSearchHit
from .source_scope import SourceScope
from .subscription import ChatGPTAccount, SubscriptionError
from .workspace_access import require_workspace_origin


class _LocalOnly(APIRoute):
    max_bytes = 24576

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()

        async def guarded(request: Request) -> Response:
            state: Assistant | None = getattr(request.app.state, "drafts", None)
            if state is None:
                raise HTTPException(404, "drafts_disabled")
            require_workspace_origin(request, state.host)
            headers = request.headers
            if (
                headers.getlist("x-meethen-draft") != ["1"]
                or headers.getlist("sec-fetch-site") not in ([], ["same-origin"])
                or headers.get("content-type", "").split(";")[0] != "application/json"
            ):
                raise HTTPException(403, "local_confirmation_required")
            length = headers.get("content-length", "")
            if (
                not length.isdecimal()
                or len(length) > len(str(self.max_bytes))
                or int(length) > self.max_bytes
            ):
                raise HTTPException(413, "request_too_large")
            if headers.get("accept") == draft_stream.MEDIA and self.endpoint in (
                generate,
                minutes_workflow.generate,
                comparison_dialogue.generate,
            ):
                return draft_stream.LiveResponse(request, handler)
            response = await handler(request)
            response.headers["Cache-Control"] = "no-store"
            return response

        return guarded


class _AdoptMinutes(_LocalOnly):
    # Up to 49 items, each with 1,200 source UUIDs and edited UTF-8 text.
    max_bytes = 3 * 1024 * 1024


class _CrossMeeting(_LocalOnly):
    # Large folders include explicit local meeting IDs. The prompt and citation limits
    # are independent of the number of meetings in this lookup.
    max_bytes = 384 * 1024


router = APIRouter(prefix="/api/v1/workspace/ai", route_class=_CrossMeeting, tags=["Drafts"])
router.add_api_route(
    "/codex-audio", codex_audio.discover, methods=["POST"], route_class_override=_LocalOnly
)
router.add_api_route(
    "/proofread", transcript_review.proofread, methods=["POST"], route_class_override=_LocalOnly
)
for operation in (minutes_workflow.preview, minutes_workflow.generate):
    router.add_api_route(
        f"/minutes/{operation.__name__}",
        operation,
        methods=["POST"],
        route_class_override=_LocalOnly,
    )
for action in (
    comparison_dialogue.preview,
    comparison_dialogue.generate,
    comparison_dialogue.check,
):
    router.add_api_route(f"/comparison/{action.__name__}", action, methods=["POST"])
router.add_api_route(
    "/minutes/save", minutes_workflow.save, methods=["POST"], route_class_override=_AdoptMinutes
)
Identifier = Annotated[str, StringConstraints(min_length=1, max_length=36)]


class Question(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    question: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
    mode: Mode
    model: str | None = Field(default=None, min_length=1, max_length=128)
    reasoning: Reasoning | None = None
    output_language: OutputLanguage | None = None
    previous: Previous | None = None
    language: InterfaceLanguage
    case_id: Identifier | None = None
    meeting_ids: list[Identifier] | None = None
    segment_ids: list[Identifier] = Field(default_factory=list, max_length=12)

    @model_validator(mode="after")
    def unique(self) -> Self:
        if self.meeting_ids is None and "meeting_ids" in self.model_fields_set:
            raise ValueError("Specify a list of meetings")
        for ids in (self.meeting_ids or [], self.segment_ids):
            if len(ids) != len(set(ids)):
                raise ValueError("Duplicate identifiers")
        return self

    def template(self, revision: Revision) -> PromptSpec:
        return spec(self.mode, self.language, revision, follow_up=self.previous is not None)

    def fingerprint(self) -> bytes:
        return hashlib.sha256(
            self.model_dump_json(include=set(Question.model_fields)).encode()
        ).digest()


class Confirmation(Question):
    token: str = Field(min_length=24, max_length=80)
    selected: list[Identifier] = Field(min_length=1, max_length=12)


class Preview(BaseModel):
    token: str
    prompt_version: Revision
    prompt_digest: str
    sources: list[TranscriptSearchHit]
    meetings: int
    excluded: int
    subscription: Destination | None = None
    subscription_error: Literal["models_unavailable"] | None = None


def _signature(row: TranscriptSearchHit) -> bytes:
    return hashlib.sha256(row.model_dump_json().encode()).digest()


@dataclass
class _Review:
    expires: float
    question: bytes
    sources: dict[str, bytes]
    binding: Binding | None
    prompt_digest: str
    remote: bool = True
    used: bool = False
    completed: tuple[str, ...] = ()
    exchange: bytes | None = None


def _scope(session: Session, payload: Question, ids: list[str]) -> tuple[set[str], dict[str, str]]:
    """Intersect the requested range and case using identifiers only."""
    mid = TranscriptSegment.meeting_id
    filters = [
        *SourceScope(payload.case_id, payload.meeting_ids).filters(),
        mid.in_(select(Meeting.id).where(Meeting.status == MeetingStatus.READY)),
        ~mid.in_(select(PendingMeetingCleanup.meeting_id)),
    ]
    if not ids:
        return set(session.scalars(select(mid).where(*filters).distinct())), {}
    owners = {
        key: owner
        for key, owner in session.execute(
            select(TranscriptSegment.id, mid).where(*filters, TranscriptSegment.id.in_(ids))
        )
    }
    if len(owners) != len(ids):
        raise HTTPException(409, "source_changed")
    return set(owners.values()), owners


def _exchange(case: str | None, previous: Previous, rows: list[TranscriptSearchHit]) -> bytes:
    digest = hashlib.sha256(repr((case, previous.question, previous.draft)).encode())
    for row in rows:
        digest.update(_signature(row))
    return digest.digest()


class Assistant:
    """Single-process, single-user. Retain hashes and ids, never questions or drafts."""

    def __init__(
        self,
        port: int,
        account: ChatGPTAccount | None,
        revision: Revision = "v2",
        *,
        configured: bool = False,
    ) -> None:
        self.configured = configured
        self.revision = revision
        self.host = f"127.0.0.1:{port}"
        self.account = account
        self.reviews: dict[str, _Review] = {}
        self.minutes: dict[str, minutes_workflow.Review] = {}
        self.comparisons: dict[str, comparison_dialogue.Approval] = {}
        self.busy = False

    def _lookup(
        self, session: Session, payload: Question
    ) -> tuple[list[TranscriptSearchHit], int, int, Binding | None, Destination | None, bool]:
        meetings, _ = _scope(session, payload, payload.segment_ids)
        if not meetings:
            raise HTTPException(409, "no_sources")
        requested = payload.model
        if not requested and len(meetings) == 1:
            requested = options(session, next(iter(meetings))).model or None
        session.close()
        binding = destination = None
        unavailable = False
        try:
            binding, destination = draft_models.destination(
                self,
                requested,
                payload.reasoning,
                **draft_models.output_option(payload.output_language, manual_model=payload.model),
            )
        except SubscriptionError:
            unavailable = True
        # Recheck membership after model discovery, before reading text or ranking it.
        current, owners = _scope(session, payload, payload.segment_ids)
        current &= meetings
        blocked = restricted(session, current) if getattr(destination, "remote", True) else set()
        allowed = sorted(current - blocked)
        if not allowed:
            if blocked:
                raise HTTPException(403, "local_model_required")
            raise HTTPException(409, "no_sources")
        if payload.segment_ids:
            ids = [key for key in payload.segment_ids if owners[key] in allowed]
            rows = draft_sources.resolve(session, ids, payload.case_id, allowed)
        else:
            rows = draft_sources.suggest(session, payload.question, payload.case_id, allowed)
        rows = pending_rows(session, rows)
        session.close()
        excluded = len(meetings if owners else payload.meeting_ids or meetings) - len(allowed)
        return rows, len(allowed), excluded, binding, destination, unavailable

    async def preview(self, session: Session, payload: Question) -> Preview:
        rows, meetings, excluded, binding, destination, unavailable = await run_in_threadpool(
            self._lookup, session, payload
        )
        # Issue and prune tickets on the event loop, alongside generation and check.
        token = secrets.token_urlsafe(32)
        now = time.monotonic()
        self.reviews = {k: v for k, v in self.reviews.items() if v.expires > now}
        if payload.previous:
            previous = _exchange(payload.case_id, payload.previous, rows)
            if not any(
                r.exchange == previous and draft_models.same_conversation(r.binding, binding)
                for r in self.reviews.values()
            ):
                raise HTTPException(409, "preview_changed")
        if len(self.reviews) >= 128:
            del self.reviews[next(iter(self.reviews))]
        template = payload.template(self.revision)
        self.reviews[token] = _Review(
            now + 1800,
            payload.fingerprint(),
            {row.id: _signature(row) for row in rows},
            binding,
            template.digest,
            getattr(destination, "remote", True),
        )
        return Preview(
            token=token,
            prompt_version=self.revision,
            prompt_digest=template.digest,
            sources=rows,
            meetings=meetings,
            excluded=excluded,
            subscription=destination if rows else None,
            subscription_error="models_unavailable" if unavailable else None,
        )

    def review(self, payload: Confirmation) -> _Review:
        review = self.reviews.get(payload.token)
        if review is None or review.expires <= time.monotonic():
            raise HTTPException(410, "preview_expired")
        if (
            review.question != payload.fingerprint()
            or review.prompt_digest != payload.template(self.revision).digest
            or len(payload.selected) != len(set(payload.selected))
            or not review.sources.keys() >= set(payload.selected)
        ):
            raise HTTPException(409, "preview_changed")
        return review


def pending_rows(session: Session, rows: list[TranscriptSearchHit]) -> list[TranscriptSearchHit]:
    pending = {mid: flagged(session, mid) for mid in {r.meeting_id for r in rows}}
    return [
        r.model_copy(update={"text": PENDING + r.text}) if r.id in pending[r.meeting_id] else r
        for r in rows
    ]


def _verified(
    session: Session, payload: Confirmation, review: _Review
) -> list[TranscriptSearchHit]:
    session.expire_all()
    allowed, _ = _scope(session, payload, payload.selected)
    check_scope(session, allowed, review.remote)
    rows = draft_sources.resolve(session, payload.selected, payload.case_id, list(allowed))
    rows = pending_rows(session, rows)
    if (
        (payload.previous and set(review.sources) != set(payload.selected))
        or [row.id for row in rows] != payload.selected
        or any(review.sources[row.id] != _signature(row) for row in rows)
    ):
        raise HTTPException(409, "source_changed")
    if sum(len(row.text) for row in rows) > 16000:
        raise HTTPException(422, "selection_too_long")
    return rows


@router.post("/preview")
async def preview(
    payload: Question, request: Request, session: Session = Depends(get_session)
) -> Preview:
    state: Assistant = request.app.state.drafts
    return await state.preview(session, payload)


@router.post("/generate")
async def generate(
    payload: Confirmation, request: Request, session: Session = Depends(get_session)
) -> Draft:
    state: Assistant = request.app.state.drafts
    review = state.review(payload)
    if review.used:
        raise HTTPException(409, "preview_already_used")
    if state.busy:
        raise HTTPException(429, "draft_in_progress")
    state.busy = True

    async def check() -> None:
        state.review(payload)
        await run_in_threadpool(_verified, session, payload, review)
        await run_in_threadpool(session.close)
        await run_in_threadpool(draft_models.revalidate, state.account, review.binding)
        state.review(payload)
        if await request.is_disconnected():
            raise HTTPException(499, "draft_cancelled")

    try:
        review.used = True
        async with draft_models.prepare_manual(state.account, review.binding, check) as (
            token,
            model,
        ):
            # The login check can take seconds. Never send a pre-login snapshot.
            rows = await run_in_threadpool(_verified, session, payload, review)
            await run_in_threadpool(session.close)
            await run_in_threadpool(draft_models.verify, state.account, review.binding)
            if await request.is_disconnected():
                raise HTTPException(499, "draft_cancelled")
            state.review(payload)
            draft_stream.protect(
                request,
                session,
                lambda: draft_models.verify(state.account, state.review(payload).binding),
                lambda reader: run_in_threadpool(_verified, reader, payload, review),
            )
            result = await draft_subscription.connected(
                request,
                lambda: draft_subscription.generate(
                    token,
                    model,
                    payload.template(state.revision),
                    payload.question,
                    rows,
                    payload.previous,
                ),
                review,
            )
            await draft_stream.checking(request)
            await run_in_threadpool(_verified, session, payload, review)
            await run_in_threadpool(draft_models.verify, state.account, review.binding)
            state.review(payload)
            review.completed = tuple(payload.selected)
            review.exchange = _exchange(
                payload.case_id, Previous(question=payload.question, draft=result.draft), rows
            )
            return result
    finally:
        state.busy = False


@router.post("/check", status_code=204)
async def check(
    payload: Confirmation, request: Request, session: Session = Depends(get_session)
) -> Response:
    state: Assistant = request.app.state.drafts
    review = state.review(payload)
    if review.completed != tuple(payload.selected):
        raise HTTPException(409, "preview_changed")
    await run_in_threadpool(_verified, session, payload, review)
    await run_in_threadpool(draft_models.verify, state.account, review.binding)
    state.review(payload)
    return Response(status_code=204)
