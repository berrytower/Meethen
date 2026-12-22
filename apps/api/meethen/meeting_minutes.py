"""Meeting-level read model and append-only adoption. One source order as /transcript."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from functools import cache, cached_property
from typing import Any

from fastapi import Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import Select, func, select
from sqlalchemy.orm import Session, with_expression

from .ai.agents.minutes import Content, Source
from .ai.prompts.minutes import Language
from .db import begin_write, get_session
from .knowledge import index_revision, items
from .models import (
    CaptionRecord,
    EntityRevision,
    Meeting,
    MeetingMinutes,
    MeetingStatus,
    PendingMeetingCleanup,
    TranscriptSegment,
    WrittenRecord,
)
from .processing_state import record_items, track, unresolved, validated
from .processing_tables import Processing
from .schemas import OutputLanguage
from .transcript_query import transcript_hits


def meeting_list() -> Select[tuple[Meeting]]:
    return select(Meeting).options(
        with_expression(
            Meeting.meeting_date,
            func.coalesce(
                select(WrittenRecord.meeting_date)
                .where(WrittenRecord.meeting_id == Meeting.id)
                .correlate(Meeting)
                .scalar_subquery(),
                select(CaptionRecord.meeting_date)
                .where(CaptionRecord.meeting_id == Meeting.id)
                .correlate(Meeting)
                .scalar_subquery(),
            ),
        ),
        with_expression(
            Meeting.transcript_count,
            select(func.count(TranscriptSegment.id))
            .where(TranscriptSegment.meeting_id == Meeting.id)
            .correlate(Meeting)
            .scalar_subquery(),
        ),
        with_expression(
            Meeting.minutes_revision,
            select(func.coalesce(func.max(MeetingMinutes.revision), 0))
            .where(MeetingMinutes.meeting_id == Meeting.id)
            .correlate(Meeting)
            .scalar_subquery(),
        ),
    )


class CitationHistory(BaseModel):
    number: int
    original: str
    current: str


class Saved(BaseModel):
    ui_language: Language | None = None
    output_language: OutputLanguage | None = None
    revision: int
    first: int
    last: int
    total: int
    stale: bool
    content: Content
    sources: list[Source]
    edited: bool
    history: dict[str, CitationHistory] = Field(default_factory=dict)
    item_history: dict[str, dict[str, CitationHistory]] = Field(default_factory=dict)
    protected: list[str] = Field(default_factory=list)


@dataclass(frozen=True)
class Selection:
    total: int
    revision: int
    sources: list[Source]

    @cached_property
    def digest(self) -> str:
        # Historical editions and cross-meeting comparisons use this exact projection.
        digest = hashlib.sha256(str(self.total).encode())
        for row in self.sources:
            digest.update(row.model_dump_json(include={"id", "number", "text"}).encode())
        return digest.hexdigest()

    @cached_property
    def metadata_digest(self) -> str:
        """Bind additional outbound context without invalidating pre-existing editions."""
        digest = hashlib.sha256()
        for row in self.sources:
            digest.update(row.model_dump_json(exclude={"id", "number", "text"}).encode())
        return digest.hexdigest()


def _rows(session: Session, meeting_id: str, first: int, last: int) -> list[Source]:
    seg = TranscriptSegment
    hits = transcript_hits()
    fields = hits.selected_columns
    rows = session.execute(
        hits.with_only_columns(
            seg.id,
            seg.text,
            fields.speaker,
            fields.meeting_date,
            fields.locator,
            seg.start_ms,
            seg.end_ms,
        )
        .where(seg.meeting_id == meeting_id)
        .order_by(seg.sequence, seg.id)
        .offset(first - 1)
        .limit(last - first + 1)
    )
    return [
        Source(
            id=row.id,
            number=n,
            text=row.text,
            speaker=row.speaker,
            meeting_date=row.meeting_date.isoformat() if row.meeting_date else None,
            start_ms=None if row.locator else row.start_ms,
            end_ms=None if row.locator else row.end_ms,
        )
        for n, row in enumerate(rows, first)
    ]


def selection(
    session: Session,
    meeting_id: str,
    first: int,
    last: int,
    *,
    locked: bool = False,
    allow_hidden: bool = False,
) -> Selection:
    statement = meeting_list().where(Meeting.id == meeting_id)
    meeting = session.scalar(statement.with_for_update() if locked else statement)
    if meeting is None:
        raise HTTPException(404, "Meeting not found")
    # A failed analysis may still have a complete, readable transcript.
    pending = session.get(PendingMeetingCleanup, meeting_id)
    if meeting.status not in {MeetingStatus.READY, MeetingStatus.FAILED} or pending is not None:
        raise HTTPException(409, "preview_changed")
    total = meeting.transcript_count
    if not 1 <= first <= last <= total:
        raise HTTPException(422, "minutes_range_invalid")
    sources = _rows(session, meeting_id, first, last)
    if len(sources) != last - first + 1 or (
        not allow_hidden and not any(row.text.strip() for row in sources)
    ):
        raise HTTPException(422, "minutes_range_invalid")
    return Selection(total, meeting.minutes_revision, sources)


def _snapshot(session: Session, row: MeetingMinutes) -> dict[str, Any]:
    snapshot = session.scalar(
        select(EntityRevision.after).where(
            EntityRevision.entity_id == row.meeting_id,
            EntityRevision.entity_type == "minutes_items",
            EntityRevision.action == str(row.revision),
        )
    )
    return snapshot or {}


def saved(
    row: MeetingMinutes,
    current: Selection,
    snapshot: dict[str, Any],
    policy: Processing | None = None,
) -> Saved:
    language = snapshot.get("$language", {})
    stale = validated(row, policy) != current.digest
    return Saved(
        ui_language=language.get("ui_language"),
        output_language=language.get("output_language"),
        revision=row.revision,
        first=row.first,
        last=row.last,
        total=row.total,
        content=Content.model_validate(row.content),
        edited=row.edited,
        stale=stale,
        sources=[] if stale else current.sources,
    )


def read_minutes(
    meeting_id: str,
    response: Response,
    revision: int | None = Query(default=None, ge=1, le=2**63 - 1),
    session: Session = Depends(get_session),
) -> Saved | None:
    response.headers["Cache-Control"] = "no-store"
    meeting = session.scalar(meeting_list().where(Meeting.id == meeting_id))
    if not meeting:
        raise HTTPException(404, "Meeting not found")
    if revision is None and not meeting.minutes_revision:
        return None
    row = session.get(MeetingMinutes, (meeting_id, revision or meeting.minutes_revision))
    if row is None:
        raise HTTPException(404, "Minutes not found")
    sources = _rows(session, meeting_id, row.first, row.last)
    policy = (
        session.get(Processing, meeting_id) if row.revision == meeting.minutes_revision else None
    )
    snapshot = _snapshot(session, row)
    result = saved(
        row,
        Selection(meeting.transcript_count, meeting.minutes_revision, sources),
        snapshot,
        policy,
    )
    if policy:
        changed = set(policy.job.get("changed", [])) | unresolved(policy)
        result.protected = [
            key
            for key, point in items(row.content)
            if policy.items.get(key, {}).get("suggestion")
            or policy.items.get(key, {}).get("hidden")
            or changed.intersection(point["citations"])
        ]
    if snapshot:
        by_id = {s.id: s for s in sources}
        different = {
            (sid, version["digest"])
            for meta in snapshot.values()
            for sid, version in meta.get("sources", {}).items()
            if sid in by_id
            and hashlib.sha256(by_id[sid].text.encode()).hexdigest() != version["digest"]
        }
        if different:
            quotes = {}
            for prior in session.scalars(
                select(EntityRevision.before).where(
                    EntityRevision.entity_id == meeting_id,
                    EntityRevision.entity_type == "transcript",
                )
            ):
                for sid, value in prior.items():
                    identity = (sid, hashlib.sha256(value["text"].encode()).hexdigest())
                    if identity in different:
                        quotes[identity] = value["text"]
            for loc, meta in snapshot.items():
                for sid, version in meta.get("sources", {}).items():
                    if original := quotes.get((sid, version["digest"])):
                        result.item_history.setdefault(loc, {})[sid] = CitationHistory(
                            number=by_id[sid].number, original=original, current=by_id[sid].text
                        )
    if result.stale:
        # Display past quotations separately. Never feed reconstructed passages to generation.
        originals = {s.id: s.text for s in sources}
        for changes in session.scalars(
            select(EntityRevision.before)
            .where(
                EntityRevision.entity_id == meeting_id,
                EntityRevision.entity_type == "transcript",
                EntityRevision.created_at >= row.created_at,
            )
            .order_by(EntityRevision.created_at.desc())
        ):
            for sid, change in changes.items():
                if sid in originals:
                    originals[sid] = change["text"]
        historical = [s.model_copy(update={"text": originals[s.id]}) for s in sources]
        if (
            Selection(meeting.transcript_count, row.revision, historical).digest
            == row.source_digest
        ):
            result.history = {
                s.id: CitationHistory(number=s.number, original=originals[s.id], current=s.text)
                for s in sources
            }
    return result


def valid_section(original: list[list[str]], edited: list[list[str]]) -> bool:
    """Every surviving point must consume whole, disjoint points of the original section.

    Different points may cite the same records. A greedy match can wrongly refuse
    a valid edit, so try alternative assignments within the twelve-point section.
    """
    if len(edited) > len(original):
        return False
    sources = [frozenset(refs) for refs in original]
    targets = sorted(map(frozenset, edited), key=len)

    @cache
    def assign(index: int, available: int) -> bool:
        if index == len(targets):
            return True
        if available.bit_count() < len(targets) - index:
            return False
        target = targets[index]

        def cover(missing: frozenset[str], remaining: int) -> bool:
            if not missing:
                return assign(index + 1, remaining)
            # Only consider complete points that cover the next missing citation.
            key = next(iter(missing))
            return any(
                cover(missing - refs, remaining ^ (1 << i))
                for i, refs in enumerate(sources)
                if remaining & (1 << i) and key in refs and refs <= target
            )

        return bool(target) and cover(target, available)

    return assign(0, (1 << len(original)) - 1)


def validate_edit(references: list[list[list[str]]] | None, content: Content) -> None:
    """Allow text edits, omissions, reordering and merges within the same section."""
    if references is None:
        raise HTTPException(409, "preview_changed")
    for original, edited in zip(references, content.references(), strict=True):
        if not valid_section(original, edited):
            raise HTTPException(409, "preview_changed")


def append_revision(
    session: Session,
    current: Selection,
    row: MeetingMinutes,
    terms: dict[str, list[str]] | None = None,
    *,
    automatic: bool = False,
    generated: set[str] | None = None,
    languages: tuple[Language, OutputLanguage] | None = None,
    preserve_scope: MeetingMinutes | None = None,
) -> Saved:
    """Both adoption and corrections hold the meeting write lock here."""
    if preserve_scope is not None:
        # A local decision on one point must not validate unrelated source changes.
        if (
            not automatic
            or preserve_scope.meeting_id != row.meeting_id
            or preserve_scope.revision != current.revision
            or (row.first, row.last, row.total)
            != (preserve_scope.first, preserve_scope.last, preserve_scope.total)
            or row.source_digest
            != validated(preserve_scope, session.get(Processing, row.meeting_id))
        ):
            raise HTTPException(409, "preview_changed")
    elif row.source_digest != current.digest:
        raise HTTPException(409, "preview_changed")
    if row.revision != current.revision + 1:
        latest = session.get(MeetingMinutes, (row.meeting_id, current.revision))
        if latest and latest.request_digest == row.request_digest and latest.content == row.content:
            return saved(latest, current, _snapshot(session, latest))
        raise HTTPException(409, "minutes_conflict")
    if not automatic:
        previous = (
            session.get(MeetingMinutes, (row.meeting_id, current.revision))
            if current.revision
            else None
        )
        track(session, row, previous, generated, languages)
    record_items(session, row, languages)
    session.add(row)
    session.flush()
    index_revision(session, row, terms)
    session.commit()
    return saved(row, current, _snapshot(session, row))


class MinutesCorrection(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    expected_revision: int = Field(ge=1, le=2**63 - 1)
    content: Content


def revise_minutes(
    meeting_id: str,
    payload: MinutesCorrection,
    response: Response,
    session: Session = Depends(get_session),
) -> Saved:
    """Correct an adopted edition locally, even with subscription features disabled."""
    response.headers["Cache-Control"] = "no-store"
    begin_write(session)
    original = session.get(MeetingMinutes, (meeting_id, payload.expected_revision))
    if original is None:
        raise HTTPException(409, "minutes_conflict")
    try:
        current = selection(session, meeting_id, original.first, original.last, locked=True)
    except HTTPException as exc:
        if exc.status_code == 422:
            raise HTTPException(409, "preview_changed") from None
        raise
    if current.revision not in (original.revision, original.revision + 1):
        raise HTTPException(409, "minutes_conflict")
    validate_edit(Content.model_validate(original.content).references(), payload.content)
    body = payload.content.model_dump()
    policy = session.get(Processing, meeting_id)
    if original.content == body:
        if current.revision != original.revision:
            raise HTTPException(409, "minutes_conflict")
        if validated(original, policy) != current.digest:
            raise HTTPException(409, "preview_changed")
        return saved(original, current, _snapshot(session, original), policy)
    # The source request identifies both the meeting and the precise parent edition.
    fingerprint = hashlib.sha256(
        (original.request_digest + payload.model_dump_json()).encode()
    ).hexdigest()
    row = MeetingMinutes(
        meeting_id=meeting_id,
        revision=original.revision + 1,
        first=original.first,
        last=original.last,
        total=original.total,
        content=body,
        edited=True,
        source_digest=validated(original, policy),
        request_digest=fingerprint,
        prompt_digest=original.prompt_digest,
        prompt_version=original.prompt_version,
        model=original.model,
    )
    return append_revision(session, current, row)
