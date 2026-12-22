"""Atomic, user-confirmed transcript edits. Imported files remain untouched."""

import hashlib
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from . import learned_terms
from .config import get_settings
from .db import begin_write, get_session
from .local_passages import Identifier
from .local_review import check_membership
from .models import (
    EntityRevision,
    Meeting,
    MeetingStatus,
    PendingMeetingCleanup,
    TranscriptSegment,
    utc_now,
)
from .processing_state import corrected
from .processing_tables import Processing
from .review_results import apply_findings
from .speech_jobs import SPEECH
from .workspace_access import require_workspace_origin


def _local(request: Request, response: Response) -> None:
    settings = get_settings()
    if not settings.text_only:
        raise HTTPException(403, "personal_workspace_required")
    require_workspace_origin(request, f"127.0.0.1:{settings.port}")
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(prefix="/meetings", dependencies=[Depends(_local)])


class Edit(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: str = Field(min_length=1, max_length=36)
    before: str
    revision: str | None
    text: str = Field(max_length=50_000)
    hide: bool = False
    finding_ids: list[Identifier] = Field(default_factory=list, max_length=4000)


class Edits(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: UUID
    edits: list[Edit] = Field(min_length=1, max_length=4000)


class History(BaseModel):
    text: str
    revision: str | None
    history: list[str]


def _meeting(session: Session, key: str) -> Meeting:
    meeting = session.get(Meeting, key)
    if not meeting or meeting.speaker_mode not in (SPEECH, "captions", "written"):
        raise HTTPException(404, "meeting_not_found")
    if (
        meeting.status not in (MeetingStatus.READY, MeetingStatus.FAILED)
        or session.get(PendingMeetingCleanup, key) is not None
    ):
        raise HTTPException(409, "transcript_conflict")
    return meeting


@router.get("/{meeting_id}/transcript-edits/{segment_id}")
def history(
    meeting_id: str,
    segment_id: str,
    case_id: Identifier | None = None,
    session: Session = Depends(get_session),
) -> History:
    check_membership(session, meeting_id, case_id)
    _meeting(session, meeting_id)
    row = session.get(TranscriptSegment, segment_id)
    if not row or row.meeting_id != meeting_id:
        raise HTTPException(404, "passage_not_found")
    current = revision = row.evidence.get("correction")
    previous: list[str] = []
    # Follow the per-segment chain so unrelated edits and timestamp ties cannot reorder history.
    visited: set[str] = set()
    while revision:
        entry = session.get(EntityRevision, revision)
        if (
            not entry
            or entry.entity_type != "transcript"
            or entry.entity_id != meeting_id
            or segment_id not in entry.before
            or revision in visited
        ):
            raise HTTPException(409, "transcript_conflict")
        visited.add(revision)
        snapshot = entry.before[segment_id]
        previous.append(snapshot["text"])
        revision = snapshot["revision"]
    return History(text=row.text, revision=current, history=previous)


class HiddenPassage(BaseModel):
    id: str
    number: int
    text: str
    revision: str


@router.get("/{meeting_id}/hidden-passages")
def hidden_passages(
    meeting_id: str, case_id: Identifier | None = None, session: Session = Depends(get_session)
) -> list[HiddenPassage]:
    check_membership(session, meeting_id, case_id)
    _meeting(session, meeting_id)
    seg = TranscriptSegment
    result = []
    for sid, number, rid, before in session.execute(
        select(seg.id, seg.sequence, EntityRevision.id, EntityRevision.before)
        .join(EntityRevision, EntityRevision.id == seg.evidence["correction"].as_string())
        .where(
            seg.meeting_id == meeting_id,
            seg.text == "",
            EntityRevision.entity_type == "transcript",
            EntityRevision.entity_id == meeting_id,
        )
        .order_by(seg.sequence, seg.id)
    ):
        result.append(
            HiddenPassage(id=sid, number=number + 1, text=before[sid]["text"], revision=rid)
        )
    return result


@router.post("/{meeting_id}/transcript-edits")
def correct(
    meeting_id: str,
    payload: Edits,
    case_id: Identifier | None = None,
    session: Session = Depends(get_session),
) -> dict[str, int]:
    key = str(payload.request_id)
    edits = payload.edits
    before = {e.id: {"text": e.before, "revision": e.revision} for e in edits}
    after = {e.id: {"text": e.text, "revision": key} for e in edits}
    if len(before) != len(edits) or any(
        (e.text != "" if e.hide else not e.text.strip()) or e.text == e.before for e in edits
    ):
        raise HTTPException(422, "invalid_transcript_edit")
    with session.begin():
        begin_write(session)
        check_membership(session, meeting_id, case_id)
        meeting = _meeting(session, meeting_id)
        existing = session.get(EntityRevision, key)
        if existing:
            if (
                existing.entity_type != "transcript"
                or existing.entity_id != meeting_id
                or existing.before != before
                or {
                    k: {"text": v["text"], "revision": v["revision"]}
                    for k, v in existing.after.items()
                }
                != after
            ):
                raise HTTPException(409, "transcript_conflict")
            return {"changed": len(edits)}
        rows = session.scalars(
            select(TranscriptSegment).where(
                TranscriptSegment.meeting_id == meeting_id, TranscriptSegment.id.in_(list(before))
            )
        )
        found = {row.id: row for row in rows}
        processing = session.get(Processing, meeting_id)
        for edit in edits:
            row = found.get(edit.id)
            if (
                not row
                or row.text != edit.before
                or row.evidence.get("correction") != edit.revision
            ):
                raise HTTPException(409, "transcript_conflict")
            if edit.finding_ids:
                if not processing or edit.hide:
                    raise HTTPException(409, "transcript_conflict")
                processing.review = apply_findings(
                    processing.review, row, edit.finding_ids, edit.text, key
                )
            if not row.text:
                prior = session.get(EntityRevision, edit.revision) if edit.revision else None
                if (
                    not prior
                    or prior.entity_id != meeting_id
                    or prior.before.get(row.id, {}).get("text") != edit.text
                ):
                    raise HTTPException(409, "transcript_conflict")
            first = (
                row.evidence.get("original_text_digest")
                or hashlib.sha256(row.text.encode()).hexdigest()
            )
            row.text = edit.text
            row.evidence = {
                **row.evidence,
                "correction": key,
                "original_text_digest": first,
                "reviewed": hashlib.sha256(edit.text.encode()).hexdigest() != first,
                "hidden": edit.hide,
            }
        session.add(
            EntityRevision(
                id=key,
                entity_type="transcript",
                entity_id=meeting_id,
                action="correct",
                before=before,
                after=after,
            )
        )
        meeting.updated_at = utc_now()
        corrected(session, meeting_id, list(before), edited=found)
    return {"changed": len(edits)}


@router.get("/{meeting_id}/learned-terms")
def suggestions(
    meeting_id: str, case_id: Identifier | None = None, session: Session = Depends(get_session)
) -> list[learned_terms.Hint]:
    check_membership(session, meeting_id, case_id)
    _meeting(session, meeting_id)
    return learned_terms.hints(session, meeting_id)


@router.get("/learned-terms/list")
def learned(session: Session = Depends(get_session)) -> list[learned_terms.Term]:
    return learned_terms.terms(session)


@router.post("/learned-terms/update")
def change_term(
    payload: learned_terms.Update, session: Session = Depends(get_session)
) -> list[learned_terms.Term]:
    with session.begin():
        begin_write(session)
        if not learned_terms.update(session, payload):
            raise HTTPException(409, "invalid_learned_term")
        return learned_terms.terms(session)
