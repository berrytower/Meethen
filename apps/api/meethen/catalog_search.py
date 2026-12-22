"""Dashboard counts and global or case-scoped catalog queries."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from fastapi import (
    APIRouter,
    Depends,
    Query,
)
from pydantic import BaseModel
from sqlalchemy import String, case, cast, func, literal, null, or_, select, union_all
from sqlalchemy.orm import Session

from .action_scope import action_in_case
from .case_folders import load_case
from .config import Settings, get_settings
from .db import get_session
from .local_storage import available_recording
from .models import (
    ActionItem,
    CaseFolder,
    Decision,
    Keyword,
    ListeningChapter,
    Meeting,
    TranscriptSegment,
)
from .schemas import (
    TranscriptSearchHit,
    TranscriptSearchPage,
)
from .search_references import References
from .source_scope import case_meetings, meeting_selection
from .transcript_query import transcript_hits
from .workspace_terms import query_variants

router = APIRouter()


@router.get("/dashboard")
def dashboard(session: Session = Depends(get_session)) -> dict[str, Any]:
    return {
        "meetings": session.scalar(
            select(func.count()).select_from(Meeting).where(Meeting.status != "archived")
        ),
        "draft_decisions": session.scalar(
            select(func.count()).select_from(Decision).where(Decision.review_status == "draft")
        ),
        "open_actions": session.scalar(
            select(func.count())
            .select_from(ActionItem)
            .where(ActionItem.workflow_status.in_(["open", "in_progress"]))
        ),
        "keywords": session.scalar(select(func.count()).select_from(Keyword)),
    }


@router.get("/search")
def global_search(
    q: Annotated[str, Query(min_length=1, max_length=200)],
    session: Session = Depends(get_session),
    case_id: str | None = None,
) -> dict[str, Any]:
    terms = query_variants(q.strip())
    meeting_query = select(Meeting).where(
        or_(*(Meeting.title.icontains(term, autoescape=True) for term in terms))
    )
    decisions_query = select(Decision).where(
        or_(*(Decision.statement.icontains(term, autoescape=True) for term in terms))
    )
    actions_query = select(ActionItem).where(
        or_(*(ActionItem.task.icontains(term, autoescape=True) for term in terms))
    )
    references = References(session, q, case_id)
    segments_query = select(TranscriptSegment).where(
        TranscriptSegment.text != "",
        or_(*(TranscriptSegment.text.icontains(term, autoescape=True) for term in terms))
        | references.condition,
    )
    if len(terms) > 1:
        meeting_query = meeting_query.order_by(
            Meeting.title.icontains(terms[0], autoescape=True).desc()
        )
        decisions_query = decisions_query.order_by(
            Decision.statement.icontains(terms[0], autoescape=True).desc()
        )
        actions_query = actions_query.order_by(
            ActionItem.task.icontains(terms[0], autoescape=True).desc()
        )
        segments_query = segments_query.order_by(
            TranscriptSegment.text.icontains(terms[0], autoescape=True).desc()
        )
    if case_id is not None:
        load_case(session, case_id)
        visible = case_meetings(case_id)
        meeting_query = meeting_query.where(Meeting.id.in_(visible))
        decisions_query = decisions_query.where(Decision.meeting_id.in_(visible))
        actions_query = actions_query.where(action_in_case(case_id))
        segments_query = segments_query.where(TranscriptSegment.meeting_id.in_(visible))
    meetings = session.scalars(meeting_query.limit(20)).all()
    decisions = session.scalars(decisions_query.limit(20)).all()
    actions = session.scalars(actions_query.limit(20)).all()
    segments = session.scalars(segments_query.limit(30)).all()
    return {
        "meetings": [{"id": row.id, "title": row.title} for row in meetings],
        "decisions": [
            {"id": row.id, "meeting_id": row.meeting_id, "text": row.statement} for row in decisions
        ],
        "action_items": [
            {"id": row.id, "meeting_id": row.meeting_id, "text": row.task} for row in actions
        ],
        "segments": [
            {
                "id": row.id,
                "meeting_id": row.meeting_id,
                "start_ms": None if row.locator else row.start_ms,
                **({"locator": row.locator} if row.locator else {}),
                **({"source_url": row.source_url} if row.source_url or row.locator else {}),
                **({"attribution": row.attribution} if row.attribution else {}),
                "text": row.text,
                **(
                    {"reference": ref}
                    if (ref := references.details.get((row.meeting_id, row.id)))
                    else {}
                ),
            }
            for row in segments
        ],
    }


@router.get("/search/transcript", response_model=TranscriptSearchPage)
def search_transcript(
    q: Annotated[str, Query(min_length=1, max_length=200, pattern=r"\S")],
    media_only: bool = False,
    case_id: str | None = None,
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    session: Session = Depends(get_session),
    settings: Settings = Depends(get_settings),
) -> TranscriptSearchPage:
    references = References(session, q, case_id)
    terms = query_variants(q.strip())
    statement = (
        transcript_hits()
        .where(
            TranscriptSegment.text != "",
            or_(*(TranscriptSegment.text.icontains(term, autoescape=True) for term in terms))
            | references.condition,
        )
        .order_by(
            *(
                [TranscriptSegment.text.icontains(terms[0], autoescape=True).desc()]
                if len(terms) > 1
                else []
            ),
            Meeting.created_at.desc(),
            Meeting.id,
            TranscriptSegment.start_ms,
            TranscriptSegment.sequence,
            TranscriptSegment.id,
        )
        .offset(offset)
        .limit(limit + 1)
    )
    if case_id is not None:
        load_case(session, case_id)
        statement = statement.where(Meeting.id.in_(case_meetings(case_id)))
    if media_only:
        paths = session.execute(
            select(Meeting.id, Meeting.media_path).where(
                Meeting.media_deleted_at.is_(None), Meeting.media_path.is_not(None)
            )
        )
        available = [
            mid
            for mid, stored in paths
            if available_recording(settings.data_dir, mid, stored) is not None
        ]
        statement = statement.where(
            Meeting.id.in_(select(meeting_selection(available).c.value)),
            TranscriptSegment.end_ms > TranscriptSegment.start_ms,
        )
    rows = session.execute(statement).all()
    return TranscriptSearchPage(
        items=[
            references.annotate(TranscriptSearchHit.model_validate(row)) for row in rows[:limit]
        ],
        has_more=len(rows) > limit,
    )


class PlaceMatch(BaseModel):
    kind: Literal["case", "chapter"]
    id: str
    parent_id: str
    title: str
    parent_title: str
    excerpt: str
    matched_term: str | None = None


class PlacePage(BaseModel):
    items: list[PlaceMatch]
    has_more: bool


def _excerpt(body: str, needle: str) -> str:
    line = " ".join(body.split())
    folded = line.casefold()
    match = folded.find(needle)
    if match < 0:
        return ""
    if len(folded) != len(line):
        # Case folding can expand a character, for example German sharp S.
        positions = [index for index, char in enumerate(line) for _ in char.casefold()]
        match = positions[match]
    start = max(0, match - 32)
    end = min(len(line), match + len(needle) + 80)
    return ("…" if start else "") + line[start:end] + ("…" if end < len(line) else "")


@router.get("/search/places")
def search_places(
    q: str = Query(min_length=1, max_length=200),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=12, ge=1, le=50),
    case_id: str | None = None,
    session: Session = Depends(get_session),
) -> PlacePage:
    """Find folder notes and listening chapters. Within a folder only its chapters apply."""
    needle = q.strip().casefold()
    if case_id is not None:
        load_case(session, case_id)
    if not needle:
        return PlacePage(items=[], has_more=False)
    chapters = select(
        literal("chapter").label("kind"),
        cast(ListeningChapter.start_ms, String).label("id"),
        Meeting.id.label("parent_id"),
        ListeningChapter.title,
        Meeting.title.label("parent_title"),
        ListeningChapter.note.label("body"),
        null().label("changed"),
    ).join(Meeting, Meeting.id == ListeningChapter.meeting_id)
    if case_id is not None:
        places = chapters.where(Meeting.id.in_(case_meetings(case_id))).subquery()
    else:
        folders = select(
            literal("case"),
            CaseFolder.id,
            literal(""),
            CaseFolder.title,
            literal(""),
            CaseFolder.return_note,
            CaseFolder.updated_at,
        )
        places = union_all(chapters, folders).subquery()
    fields = places.c
    title = func.meethen_casefold(fields.title)
    terms = query_variants(needle)
    in_title = or_(*(func.instr(title, term) > 0 for term in terms))
    in_note = or_(*(func.instr(func.meethen_casefold(fields.body), term) > 0 for term in terms))
    rank = case((title == needle, 0), (func.instr(title, needle) > 0, 1), (in_title, 2), else_=3)
    rows = (
        session.execute(
            select(places)
            .where(in_title | in_note)
            .order_by(
                rank,
                fields.changed.desc(),
                fields.title.collate("NOCASE"),
                fields.kind,
                fields.parent_id,
                fields.id,
            )
            .limit(limit + 1)
            .offset(offset)
        )
        .mappings()
        .all()
    )
    items = []
    for row in rows[:limit]:
        body = row["body"] or ""
        matched = next((q for q in terms if q in body.casefold()), None)
        title_match = next((q for q in terms if q in row["title"].casefold()), None)
        items.append(
            PlaceMatch.model_validate(
                {
                    **row,
                    "excerpt": _excerpt(body, matched) if matched else "",
                    "matched_term": matched or title_match,
                }
            )
        )
    return PlacePage(
        items=items,
        has_more=len(rows) > limit,
    )
