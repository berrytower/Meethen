"""Review a selected range and persist suggestions without applying transcript changes."""

import time
from dataclasses import dataclass, replace
from typing import Literal
from uuid import uuid4

from fastapi import Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from . import draft_models, review_results
from . import draft_subscription as provider
from .ai.agents import text_review
from .ai.generation import Target
from .db import begin_write, get_session
from .local_passages import Identifier
from .local_review import check_membership
from .models import Meeting, MeetingStatus, PendingMeetingCleanup, TranscriptSegment
from .processing_state import options, require_allowed
from .processing_tables import Processing
from .review_audio import Activity, Progress, review_passages
from .schemas import CodexAudio, Reasoning, TranscriptSegmentOut
from .subscription import SubscriptionError


class CheckTranscript(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    meeting_id: str = Field(min_length=1, max_length=36)
    case_id: Identifier | None = None
    version: str = Field(pattern="^[0-9a-f]{64}$")
    model: str = Field(min_length=1, max_length=256)
    account_id: str = Field(min_length=1, max_length=512)
    revision: int | None = None
    listen: bool = False
    audio_context: bool = False
    codex_audio: CodexAudio | None = None
    full_audio: bool = False
    audio_action: Literal["retry", "more", "single", ""] = ""
    review_id: Identifier | None = None
    first: int = Field(default=1, ge=1)
    last: int | None = Field(default=None, ge=1)
    changed_only: bool = False
    reuse: bool = True
    effort: Reasoning | None = None


class Suggestion(BaseModel):
    finding: text_review.Finding
    passage: TranscriptSegmentOut
    revision: str | None


@dataclass
class Scope:
    source: review_results.Transcript
    selected: set[str]
    saved: review_results.Review
    job_id: str


def _read(session: Session, task: CheckTranscript) -> Scope:
    mid = task.meeting_id
    check_membership(session, mid, task.case_id)
    status = session.scalar(select(Meeting.status).where(Meeting.id == mid))
    row = session.get(Processing, mid)
    if task.codex_audio:
        if not task.listen:
            raise HTTPException(422, "review_range_invalid")
        if row and row.options.get("local_only"):
            raise HTTPException(403, "local_model_required")
    if (
        status not in (MeetingStatus.READY, MeetingStatus.FAILED)
        or session.get(PendingMeetingCleanup, mid) is not None
        or (row and row.status == "running")
    ):
        raise HTTPException(409, "preview_changed")
    source = review_results.transcript(session, mid)
    if not source.texts or source.version != task.version:
        raise HTTPException(409, "preview_changed")
    saved = row.review if row else {}
    if task.audio_action and (not task.review_id or saved.get("id") != task.review_id):
        raise HTTPException(409, "preview_changed")
    selected = source.select(task.first, task.last or len(source.numbers), task.changed_only, saved)
    return Scope(source, selected, saved, row.job.get("id", "") if row else "")


def _scope(
    session: Session, payload: CheckTranscript, target: draft_models.Destination, initial: Scope
) -> None:
    with session:
        if _read(session, payload) != initial:
            raise HTTPException(409, "preview_changed")
        require_allowed(options(session, payload.meeting_id), target)


def _result(
    session: Session,
    task: CheckTranscript,
    initial: Scope,
    binding: draft_models.Binding,
    target: draft_models.Destination,
    passages: list[tuple[str, str]],
    findings: list[text_review.Finding],
    audio: str,
    report: Progress | None = None,
) -> list[Suggestion]:
    begin_write(session)
    if _read(session, task) != initial:
        raise HTTPException(409, "preview_changed")
    require_allowed(options(session, task.meeting_id), target)
    saved = initial.saved
    if passages:
        row = session.get(Processing, task.meeting_id)
        if row is None:
            row = Processing(meeting_id=task.meeting_id, job={}, options={}, review={}, items={})
            session.add(row)
        saved = review_results.store(
            session,
            row,
            initial.source,
            passages,
            findings,
            audio,
            binding,
            task.listen,
            task.effort,
            report,
            audio_only=bool(task.audio_action),
        )
        row.job = {**row.job, "id": uuid4().hex}
    findings = [
        text_review.Finding.model_validate(f)
        for f in saved.get("findings", [])
        if f["segment_id"] in initial.selected
    ]
    ids = {item.segment_id for item in findings}
    rows = session.scalars(
        select(TranscriptSegment)
        .where(TranscriptSegment.meeting_id == task.meeting_id, TranscriptSegment.id.in_(ids))
        .options(selectinload(TranscriptSegment.speaker))
    )
    originals = {s.id: s for s in rows}
    if ids != originals.keys() or any(
        initial.source.texts.get(k) != s.text for k, s in originals.items()
    ):
        raise HTTPException(409, "preview_changed")
    result = [
        Suggestion(
            passage=TranscriptSegmentOut.model_validate(originals[item.segment_id]),
            revision=originals[item.segment_id].evidence.get("correction"),
            finding=item,
        )
        for item in findings
    ]
    session.commit()
    return result


async def proofread(
    payload: CheckTranscript,
    request: Request,
    response: Response,
    session: Session = Depends(get_session),
) -> list[Suggestion]:
    state = request.app.state.drafts
    if state.busy:
        raise HTTPException(429, "draft_in_progress")
    state.busy = True
    try:
        initial = await run_in_threadpool(_read, session, payload)
        activity = Activity(
            payload.meeting_id,
            initial.source.numbers,
            version=payload.version,
            case_id=payload.case_id,
        )
        state.review_activity = activity
        await run_in_threadpool(session.close)
        binding, target = await run_in_threadpool(
            draft_models.destination,
            state,
            payload.model,
            payload.effort,
            **draft_models.output_option(None, manual_model=payload.model),
        )
        if (
            not binding
            or not target
            or target.model != payload.model
            or target.account_id != payload.account_id
            or getattr(target, "revision", None) != payload.revision
        ):
            raise HTTPException(409, "subscription_changed")

        await run_in_threadpool(_scope, session, payload, target, initial)
        if draft_models.delegated(binding) and (
            payload.listen
            or payload.codex_audio
            or payload.audio_context
            or payload.full_audio
            or payload.audio_action
        ):
            raise HTTPException(422, "text_only")
        # Older tabs only disclosed a limited number of clips without adjacent text.
        if payload.listen and not payload.audio_context:
            raise HTTPException(409, "audio_scope_changed")
        if (
            (payload.audio_action and (not payload.reuse or payload.full_audio))
            or ((payload.audio_action or payload.full_audio) and not payload.listen)
            or (payload.audio_action == "single" and payload.first != payload.last)
        ):
            raise HTTPException(422, "review_range_invalid")
        if payload.audio_action == "single" and len(initial.selected) != 1:
            raise HTTPException(409, "preview_changed")
        report: Progress = {}
        passages = initial.source.pending(
            initial.selected,
            initial.saved,
            payload.listen,
            reuse=payload.reuse,
            full=payload.full_audio,
            action=payload.audio_action,
        )
        if payload.audio_action == "single" and not passages:
            raise HTTPException(409, "preview_changed")
        reused = (
            initial.source.reuse_text(
                passages, initial.saved, audio_only=bool(payload.audio_action)
            )
            if payload.reuse and payload.listen
            else {}
        )
        if not passages:
            statuses = {
                initial.saved.get("checked", {}).get(key, {}).get("audio")
                for key in initial.selected
            }
            response.headers["X-Meethen-Audio"] = (
                "unverified"
                if "unverified" in statuses
                else "listened"
                if statuses & {"listened", "unclear"}
                else "text_only"
            )
            return await run_in_threadpool(
                _result, session, payload, initial, binding, target, [], [], ""
            )

        # A retry may reuse only this app's last interrupted request, never an access token.
        owner = request.app.state
        scope = text_review.fingerprint(
            [
                payload.model_dump(),
                binding.generation,
                getattr(binding, "instructions_digest", None),
                passages,
            ]
        )
        prior, until, progress = getattr(owner, "review_retry", (None, 0, None))
        if prior != scope or time.monotonic() >= until:
            progress = None
            owner.review_retry = (None, 0, None)

        async def checkpoint(value: Progress) -> None:
            owner.review_retry = (scope, time.monotonic() + 900, value)

        async def check() -> None:
            await run_in_threadpool(_scope, session, payload, target, initial)
            await run_in_threadpool(draft_models.revalidate, state.account, binding)
            if draft_models.delegated(binding) and await request.is_disconnected():
                raise HTTPException(499, "draft_cancelled")

        async with draft_models.prepare_manual(state.account, binding, check) as (token, model):
            # Writing templates and glossary notes are outside this single-transcript task.
            if isinstance(token, Target):
                token = replace(token, instructions="")
            findings, audio_status = await provider.connected(
                request,
                lambda: provider.guarded(
                    review_passages(
                        token,
                        model,
                        passages,
                        check=check,
                        context=getattr(target, "context", None),
                        session=session,
                        meeting_id=payload.meeting_id,
                        listen=payload.listen,
                        transcript=initial.source.texts if payload.listen else None,
                        codex=payload.codex_audio,
                        action=payload.audio_action,
                        full=payload.full_audio or payload.audio_action in ("retry", "single"),
                        reused=reused,
                        previous={k: initial.saved["checked"][k] for k in reused},
                        report=report,
                        checkpoint=checkpoint,
                        resume=progress,
                        activity=activity,
                    )
                ),
            )
        await check()
        response.headers["X-Meethen-Audio"] = audio_status
        result = await run_in_threadpool(
            _result,
            session,
            payload,
            initial,
            binding,
            target,
            passages,
            findings,
            audio_status,
            report,
        )
        if audio_status != "unverified":
            owner.review_retry = (None, 0, None)
        return result
    except SubscriptionError:
        raise HTTPException(409, "subscription_changed") from None
    finally:
        state.review_activity = None
        state.busy = False
