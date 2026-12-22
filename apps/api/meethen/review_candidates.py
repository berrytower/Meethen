"""Local first pass over the entire transcript. Signals are not corrections."""

import hashlib
import json
import re
from collections.abc import Iterator
from typing import Literal, Protocol

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from .ai.agents.transcript_noise import clues
from .config import get_settings
from .db import begin_write, get_session
from .local_passages import Identifier
from .local_review import check_membership
from .models import Meeting, MeetingStatus, PendingMeetingCleanup, TranscriptSegment
from .processing_tables import Processing
from .schemas import TranscriptSegmentOut
from .speech_jobs import SPEECH
from .workspace_access import require_workspace_origin

router = APIRouter(prefix="/meetings")
Reason = Literal[
    "decision",
    "negation",
    "amount",
    "date",
    "owner",
    "repeat",
    "overlap",
    "unclear",
    "promotion",
    "duplicate",
]
_SIGNALS: tuple[tuple[Reason, re.Pattern[str]], ...] = (
    (
        "decision",
        re.compile(
            r"同意|批准|通過|通过|決議|决定|決定|取消|否決|定案|上線|上线|\b(?:approved?|agreed?|decided|cancelled)\b",
            re.I,
        ),
    ),
    (
        "negation",
        re.compile(
            r"不同意|不批准|不能|不得|不可|不要|尚未|未通過|不會|沒有|并非|並非|\b(?:not|never)\b|n't\b",
            re.I,
        ),
    ),
    (
        "amount",
        re.compile(
            r"[$¥￥€£]\s*\d|[0-9零〇一二兩三四五六七八九十百千萬億]\s*(?:[萬万億亿]|元|塊|%|％|美元|美金)|百分之"
        ),
    ),
    (
        "date",
        re.compile(
            r"(?:星期|禮拜|週|周)[一二三四五六日天]|[今明後]天|[0-9一二三四五六七八九十]{1,4}(?:月|號|号|日|點)|截至|截止|期限|\b(?:deadline|due|tomorrow)\b",
            re.I,
        ),
    ),
    ("owner", re.compile(r"負責|负责|交給|交给|承辦|經手|指派|\b(?:owner|assigned)\b", re.I)),
    (
        "repeat",
        re.compile(r"([\u3400-\u9fff]{2,8})(?:[，、 ]?\1){2}|\b([a-z]+)(?:\s+\2){2}\b", re.I),
    ),
)


class ReviewCandidate(BaseModel):
    passage: TranscriptSegmentOut
    reasons: list[Reason]


class ConfirmCandidate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: Identifier
    before: str
    revision: Identifier | None


class ReviewQueue(BaseModel):
    version: str
    hidden: int = 0
    revisions: dict[str, str]
    scanned: int
    total: int
    items: list[ReviewCandidate]


def signals(text: str, overlap: bool, logprob: float | None) -> list[Reason]:
    result = [name for name, pattern in _SIGNALS if pattern.search(text)]
    if overlap:
        result.append("overlap")
    if "�" in text or (logprob is not None and logprob < -1):
        result.append("unclear")
    return result


class Digest(Protocol):
    def update(self, data: bytes, /) -> None: ...


def scan(
    session: Session,
    meeting_id: str,
    digest: Digest,
    *,
    reviewed: set[str] | None = None,
    hidden: set[str] | None = None,
    revisions: dict[str, str] | None = None,
    numbers: dict[str, int] | None = None,
) -> Iterator[tuple[str, str, bool, float | None]]:
    seg = TranscriptSegment
    rows = session.execute(
        select(
            seg.id,
            seg.text,
            seg.overlap,
            seg.avg_logprob,
            seg.evidence["correction"].as_string(),
            seg.evidence["reviewed"].as_boolean(),
            seg.evidence["candidate_confirmed"].as_string(),
        )
        .where(seg.meeting_id == meeting_id)
        .order_by(seg.sequence, seg.id)
        .execution_options(yield_per=256)
    )
    for number, (key, text, overlap, probability, revision, done, stamp) in enumerate(rows, 1):
        if numbers is not None:
            numbers[key] = number
        if revisions is not None and revision:
            revisions[key] = revision
        if reviewed is not None:
            # A manual confirmation only covers this exact text and revision. Other
            # passages keep the existing rule that a correction resolves local flags.
            resolved = done if done is not None else revision
            if stamp:
                resolved = stamp == review_stamp(text, revision)
            if resolved:
                reviewed.add(key)
        digest.update(json.dumps([key, text, revision], ensure_ascii=False).encode())
        if not text:
            if hidden is not None:
                hidden.add(key)
            continue
        yield key, text, overlap, probability


def priority(reasons: list[Reason]) -> int:
    return (
        6 * ("promotion" in reasons)
        + 4 * ("decision" in reasons)
        + 2 * ("negation" in reasons)
        + len(reasons)
    )


def review_stamp(text: str, revision: str | None) -> str:
    return hashlib.sha256(json.dumps([text, revision], ensure_ascii=False).encode()).hexdigest()


@router.post("/{meeting_id}/review-candidates/confirm")
def confirm_candidate(
    request: Request,
    response: Response,
    meeting_id: str,
    payload: ConfirmCandidate,
    case_id: Identifier | None = None,
    session: Session = Depends(get_session),
) -> dict[str, bool]:
    """Dismiss one local signal without changing transcript or AI review history."""
    settings = get_settings()
    if not settings.text_only:
        raise HTTPException(403, "personal_workspace_required")
    require_workspace_origin(request, f"127.0.0.1:{settings.port}")
    response.headers["Cache-Control"] = "no-store"
    with session.begin():
        begin_write(session)
        check_membership(session, meeting_id, case_id)
        meeting = session.get(Meeting, meeting_id)
        if not meeting or meeting.speaker_mode not in (SPEECH, "written", "captions"):
            raise HTTPException(404, "meeting_not_found")
        if (
            meeting.status not in (MeetingStatus.READY, MeetingStatus.FAILED)
            or session.get(PendingMeetingCleanup, meeting_id) is not None
        ):
            raise HTTPException(409, "transcript_conflict")
        row = session.get(TranscriptSegment, payload.id)
        if (
            not row
            or row.meeting_id != meeting_id
            or not row.text
            or row.text != payload.before
            or row.evidence.get("correction") != payload.revision
            or (
                not signals(row.text, row.overlap, row.avg_logprob)
                and row.id
                not in clues((k, t) for k, t, _, _ in scan(session, meeting_id, hashlib.sha256()))
            )
        ):
            raise HTTPException(409, "transcript_conflict")
        stamp = review_stamp(row.text, payload.revision)
        if row.evidence.get("candidate_confirmed") != stamp:
            row.evidence = {**row.evidence, "candidate_confirmed": stamp}
    return {"confirmed": True}


@router.get("/{meeting_id}/review-candidates")
def review_candidates(
    meeting_id: str,
    response: Response,
    case_id: Identifier | None = None,
    session: Session = Depends(get_session),
    limit: int = Query(default=20, ge=1),
) -> ReviewQueue:
    response.headers["Cache-Control"] = "no-store"
    check_membership(session, meeting_id, case_id)
    if session.scalar(select(Meeting.id).where(Meeting.id == meeting_id)) is None:
        raise HTTPException(404, "Meeting not found")
    seg = TranscriptSegment
    digest = hashlib.sha256()
    # Use a stable rank so loading another page preserves the current order.
    ranked: list[tuple[int, int, str, list[Reason]]] = []
    reviewed: set[str] = set()
    hidden: set[str] = set()
    revisions: dict[str, str] = {}
    state = session.get(Processing, meeting_id)
    checked = state.review.get("checked", {}) if state else {}
    scanned = total = 0
    rows = list(
        scan(session, meeting_id, digest, reviewed=reviewed, hidden=hidden, revisions=revisions)
    )
    noise = clues((k, t) for k, t, _, _ in rows)
    for scanned, (key, text, overlap, probability) in enumerate(rows, 1):
        prior = checked.get(key, {})
        if key in reviewed or (
            prior.get("confirmed") and prior.get("stamp") == review_stamp(text, revisions.get(key))
        ):
            continue
        reasons = signals(text, overlap, probability)
        if key in noise:
            reasons.append("promotion" if noise[key] == "promotion" else "duplicate")
        if not reasons:
            continue
        total += 1
        ranked.append((-priority(reasons), scanned, key, reasons))
    ranked = sorted(ranked)[:limit]
    passages = {
        row.id: TranscriptSegmentOut.model_validate(row)
        for row in session.scalars(
            select(seg)
            .where(seg.meeting_id == meeting_id, seg.id.in_([item[2] for item in ranked]))
            .options(selectinload(seg.speaker))
        )
    }
    return ReviewQueue(
        version=digest.hexdigest(),
        scanned=scanned,
        hidden=len(hidden),
        revisions=revisions,
        total=total,
        items=[
            ReviewCandidate(passage=passages[key], reasons=reasons)
            for _, _, key, reasons in ranked
            if key in passages
        ],
    )
