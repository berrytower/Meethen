"""Live passage visibility. Saved versions retain their own snapshots."""

import json
from collections.abc import Collection
from dataclasses import dataclass
from itertools import batched

from fastapi import HTTPException
from sqlalchemy import ColumnElement, Select, func, select
from sqlalchemy.orm import Session
from sqlalchemy.sql.selectable import TableValuedAlias

from .models import (
    CaseFolder,
    CaseMeeting,
    Meeting,
    MeetingStatus,
    PendingMeetingCleanup,
    TranscriptSegment,
)
from .schemas import TranscriptSearchHit
from .transcript_query import transcript_hits


def meeting_selection(ids: Collection[str]) -> TableValuedAlias:
    """Keep input order with a single SQLite parameter, even for very large folders."""
    return func.json_each(json.dumps(list(ids))).table_valued("key", "value")


def case_meetings(case_id: str) -> Select[tuple[str]]:
    """A missing or unknown case never grants owner-wide access."""
    return (
        select(CaseMeeting.meeting_id)
        .join(CaseFolder, CaseFolder.id == CaseMeeting.case_id)
        .where(CaseFolder.id == case_id)
        .correlate(None)
    )


@dataclass(frozen=True)
class SourceScope:
    """Intersect a case with a selected batch. None means unrestricted, [] means none.

    Archival reads retain surviving passages. Sending or adopting a draft additionally
    requires a ready meeting, no pending removal, and nonblank text.
    """

    case_id: str | None
    meeting_ids: Collection[str] | None = None
    ready_only: bool = False

    def filters(self) -> list[ColumnElement[bool]]:
        conditions: list[ColumnElement[bool]] = []
        mid = TranscriptSegment.meeting_id
        if self.case_id is not None:
            conditions.append(mid.in_(case_meetings(self.case_id)))
        if self.meeting_ids is not None:
            conditions.append(mid.in_(select(meeting_selection(self.meeting_ids).c.value)))
        if self.ready_only:
            conditions.extend(
                (
                    mid.in_(
                        select(Meeting.id)
                        .where(Meeting.status == MeetingStatus.READY.value)
                        .correlate(None)
                    ),
                    ~mid.in_(select(PendingMeetingCleanup.meeting_id)),
                    func.trim(TranscriptSegment.text) != "",
                )
            )
        return conditions

    def hits(self, session: Session, ids: Collection[str]) -> dict[str, TranscriptSearchHit]:
        """Keyed lookup only. Each view retains its own sequence and missing-ID policy."""
        query = transcript_hits().where(*self.filters())
        return {
            row.id: TranscriptSearchHit.model_validate(row)
            for batch in batched(ids, 500)
            for row in session.execute(query.where(TranscriptSegment.id.in_(batch)))
            if not self.ready_only or row.text.strip()
        }

    def lock_segment(self, session: Session, segment_id: str) -> TranscriptSegment | None:
        return session.scalar(
            select(TranscriptSegment)
            .where(TranscriptSegment.id == segment_id, *self.filters())
            .with_for_update()
        )


def checked_sources(
    session: Session,
    segment_ids: list[str],
    case_id: str | None,
    meeting_ids: Collection[str] | None = None,
) -> list[TranscriptSearchHit]:
    """All requested passages must still be eligible, in the original selection order."""
    live = SourceScope(case_id, meeting_ids, ready_only=True).hits(session, segment_ids)
    if not live.keys() >= set(segment_ids):
        raise HTTPException(409, "source_changed")
    return [live[key] for key in segment_ids]
