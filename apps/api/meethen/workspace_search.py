"""Look up original passages and their context inside an explicit batch."""

from datetime import date
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from .db import get_session
from .models import TranscriptSegment
from .schemas import SearchResultHit, TranscriptSearchHit
from .search_references import References
from .source_scope import SourceScope, case_meetings, meeting_selection
from .workspace_terms import query_variants, workspace_key

router = APIRouter(prefix="/api/v1/workspace", tags=["Workspace"])
MeetingId = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=36)]


class WorkspaceQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")

    meeting_ids: list[MeetingId] = Field(min_length=1)
    case_id: MeetingId | None = None

    q: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
    offset: int = Field(default=0, ge=0, le=2**63 - 1)
    limit: int = Field(default=12, ge=1, le=50)

    def checked_ids(self, session: Session) -> list[str]:
        ids = list(dict.fromkeys(self.meeting_ids))
        if self.case_id is not None:
            live = set(session.scalars(case_meetings(self.case_id)))
            if not live.issuperset(ids):
                raise HTTPException(422, "case_scope_changed")
        return ids


class PassageMatch(BaseModel):
    previous: TranscriptSearchHit | None
    hit: SearchResultHit
    following: TranscriptSearchHit | None
    continuation: TranscriptSearchHit | None
    meeting_date: date | None


class WorkspaceResults(BaseModel):
    items: list[PassageMatch]
    has_more: bool


@router.post("/search")
def search_workspace(
    payload: WorkspaceQuery, session: Session = Depends(get_session)
) -> WorkspaceResults:
    ids = payload.checked_ids(session)
    batch = meeting_selection(ids)
    references = References(session, payload.q, payload.case_id, ids)
    terms = query_variants(payload.q)
    exact = func.meethen_workspace_contains(TranscriptSegment.text, workspace_key(terms[0])) == 1
    match = or_(
        exact,
        references.condition,
        *(
            func.meethen_workspace_contains(TranscriptSegment.text, workspace_key(q)) == 1
            for q in terms[1:]
        ),
    )
    # Find the next passage before filtering matches or paging. A reply need
    # not repeat the question and may follow a gap in sequence numbers.
    passages = (
        select(
            TranscriptSegment.id,
            batch.c.key.label("position"),
            TranscriptSegment.sequence,
            match.label("matched"),
            exact.label("exact"),
            func.lag(TranscriptSegment.id)
            .over(
                partition_by=TranscriptSegment.meeting_id,
                order_by=(TranscriptSegment.sequence, TranscriptSegment.id),
            )
            .label("previous"),
            func.lead(TranscriptSegment.id)
            .over(
                partition_by=TranscriptSegment.meeting_id,
                order_by=(TranscriptSegment.sequence, TranscriptSegment.id),
            )
            .label("following"),
            func.lead(TranscriptSegment.id, 2)
            .over(
                partition_by=TranscriptSegment.meeting_id,
                order_by=(TranscriptSegment.sequence, TranscriptSegment.id),
            )
            .label("continuation"),
        )
        .join(batch, batch.c.value == TranscriptSegment.meeting_id)
        .where(TranscriptSegment.text != "")
    )
    if payload.case_id is not None:
        # Filter the batch first so SQLite can use the meeting index for each ID.
        # Filtering the transcript here makes SQLite rescan the batch per passage.
        passages = passages.where(batch.c.value.in_(case_meetings(payload.case_id)))
    scoped = passages.subquery()
    rows = session.execute(
        select(scoped.c.id, scoped.c.previous, scoped.c.following, scoped.c.continuation)
        .where(scoped.c.matched == 1)
        .order_by(
            *([scoped.c.exact.desc()] if len(terms) > 1 else []),
            scoped.c.position,
            scoped.c.sequence,
            scoped.c.id,
        )
        .offset(payload.offset)
        .limit(payload.limit + 1)
    ).all()
    page = rows[: payload.limit]
    items: list[PassageMatch] = []
    if page:
        # Load only the current page's original text, speakers and locators.
        source_ids = {
            sid
            for row in page
            for sid in (row.id, row.previous, row.following, row.continuation)
            if sid
        }
        hits = SourceScope(payload.case_id, ids).hits(session, source_ids)
        items = [
            PassageMatch(
                previous=hits.get(row.previous),
                hit=references.annotate(hits[row.id]),
                following=hits.get(row.following),
                continuation=hits.get(row.continuation),
                meeting_date=hits[row.id].meeting_date,
            )
            for row in page
            if row.id in hits
        ]
    return WorkspaceResults(items=items, has_more=len(rows) > payload.limit)
