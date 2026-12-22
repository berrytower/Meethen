from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import ColumnElement, String, case, cast, func, literal, or_, select
from sqlalchemy.orm import Session, load_only, selectinload

from .db import get_session
from .models import Meeting, Speaker, TranscriptSegment
from .schemas import TranscriptSegmentOut
from .workspace_terms import query_variants

router = APIRouter(prefix="/meetings")
PAGE_SIZE = 40


class TranscriptWindow(BaseModel):
    page: int
    total: int
    # An audio page starts at a millisecond timestamp, a written page at its original locator.
    anchors: list[int | str]
    rows: list[TranscriptSegmentOut]


class ReadingPosition(BaseModel):
    title: str
    locator: str | None = None
    start_ms: int | None = None


@router.get("/{meeting_id}/reading-position")
def reading_position(
    meeting_id: str,
    segment_id: str | None = Query(default=None, min_length=1, max_length=36),
    session: Session = Depends(get_session),
) -> ReadingPosition:
    if segment_id is not None:
        row = session.execute(
            select(
                Meeting.title,
                TranscriptSegment.evidence["locator"].as_string(),
                TranscriptSegment.start_ms,
            )
            .join(TranscriptSegment, TranscriptSegment.meeting_id == Meeting.id)
            .where(
                Meeting.id == meeting_id,
                TranscriptSegment.id == segment_id,
                TranscriptSegment.text != "",
            )
        ).one_or_none()
        if row is None:
            raise HTTPException(404, "Passage no longer available")
        title, locator, start_ms = row
        return ReadingPosition(title=title, locator=locator, start_ms=None if locator else start_ms)
    meeting = session.get(
        Meeting,
        meeting_id,
        options=[
            load_only(Meeting.title, Meeting.media_path, Meeting.media_deleted_at),
        ],
    )
    if meeting is None or not meeting.media_available:
        raise HTTPException(404, "Recording no longer available")
    return ReadingPosition(title=meeting.title)


@router.get("/{meeting_id}/transcript-window")
def transcript_window(
    meeting_id: str,
    page: int = Query(default=1, ge=1),
    focus: str | None = Query(default=None, max_length=36),
    q: str = Query(default="", max_length=1000),
    picker: Literal["passages", "audio"] | None = None,
    session: Session = Depends(get_session),
) -> TranscriptWindow:
    if session.scalar(select(Meeting.id).where(Meeting.id == meeting_id)) is None:
        raise HTTPException(404, "Meeting not found")
    order = (TranscriptSegment.sequence, TranscriptSegment.id)
    scoped = select(TranscriptSegment.id).where(
        TranscriptSegment.meeting_id == meeting_id, TranscriptSegment.text != ""
    )
    locator = TranscriptSegment.evidence["locator"].as_string()
    if picker == "audio":
        scoped = scoped.where(
            TranscriptSegment.end_ms > TranscriptSegment.start_ms,
            func.coalesce(locator, "") == "",
        )
    needle = q.strip()
    if needle:
        fields: list[ColumnElement[str] | ColumnElement[str | None]] = [
            TranscriptSegment.text.expression,
            Speaker.label.expression,
            Speaker.display_name.expression,
        ]
        if picker:
            # The source picker's displayed byline is searchable, including exact original
            # locators and minutes/seconds, even for rows outside the loaded page.
            minutes = TranscriptSegment.start_ms // 60000
            seconds = (TranscriptSegment.start_ms // 1000) % 60
            minutes_text = case((minutes < 10, "0"), else_="") + cast(minutes, String)
            seconds_text = case((seconds < 10, "0"), else_="") + cast(seconds, String)
            position = func.coalesce(func.nullif(locator, ""), minutes_text + ":" + seconds_text)
            speaker = func.coalesce(func.nullif(Speaker.display_name, ""), Speaker.label, "")
            byline = case((speaker != "", speaker + " · "), else_="") + position
            fields.append(TranscriptSegment.text + literal(" ") + byline)
        terms = query_variants(needle)
        # SQLite's built-in lower() only folds ASCII, unlike the browser's local search.
        if session.get_bind().dialect.name == "sqlite":
            matches = [
                func.meethen_casefold(field).contains(term.casefold(), autoescape=True)
                for field in fields
                for term in terms
            ]
        else:
            matches = [field.icontains(term, autoescape=True) for field in fields for term in terms]
        scoped = scoped.outerjoin(TranscriptSegment.speaker).where(or_(*matches))
    # Only the page starts and the requested focus leave the ranked query. No passage
    # text, speaker objects, attribution or source URLs are loaded for the other pages.
    ranked = scoped.add_columns(
        (func.row_number().over(order_by=order) - 1).label("position"),
        func.count().over().label("total"),
        TranscriptSegment.start_ms,
        TranscriptSegment.evidence["locator"].as_string().label("locator"),
    ).subquery()
    mark = ranked.c.position % PAGE_SIZE == 0
    if focus:
        mark = or_(mark, ranked.c.id == focus)
    anchors: list[int | str] = []
    total = 0
    for row in session.execute(select(ranked).where(mark).order_by(ranked.c.position)):
        total = row.total
        if row.id == focus:
            page = row.position // PAGE_SIZE + 1
        if row.position % PAGE_SIZE == 0:
            anchors.append(row.locator or row.start_ms)
    page = min(page, max(1, len(anchors)))
    ids = scoped.order_by(*order).offset((page - 1) * PAGE_SIZE).limit(PAGE_SIZE)
    rows = session.scalars(
        select(TranscriptSegment)
        .where(TranscriptSegment.id.in_(ids))
        .options(selectinload(TranscriptSegment.speaker))
        .order_by(*order)
    )
    return TranscriptWindow(
        page=page,
        total=total,
        anchors=anchors,
        rows=[TranscriptSegmentOut.model_validate(row) for row in rows],
    )
