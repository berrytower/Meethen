"""Read-only local comparison with live scope checks before optional AI use."""

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Self

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from .config import get_settings
from .db import get_session
from .evidence import config_hash
from .local_comparison import Comparison, compare, history_candidates
from .local_passages import Identifier, PassageSelection, selected_passages
from .meeting_minutes import selection
from .models import (
    CaseFolder,
    CaseMeeting,
    Meeting,
    MeetingStatus,
    PendingMeetingCleanup,
)
from .processing_state import flagged, restricted
from .schemas import InterfaceLanguage
from .source_scope import case_meetings, meeting_selection
from .workspace_access import require_workspace_origin


def _local_only(request: Request, response: Response) -> None:
    settings = get_settings()
    if not settings.text_only:
        raise HTTPException(404, "text_workspace_required")
    require_workspace_origin(request, f"127.0.0.1:{settings.port}")
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(
    prefix="/api/v1/meetings/{meeting_id}/local-review",
    tags=["Local review"],
    dependencies=[Depends(_local_only)],
)


class ReviewTargets(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    language: InterfaceLanguage
    case_id: Identifier | None
    meeting_ids: list[Identifier]

    @model_validator(mode="after")
    def unambiguous(self) -> Self:
        if self.case_id and self.meeting_ids:
            raise ValueError("Choose a case or individual meetings")
        if len(set(self.meeting_ids)) != len(self.meeting_ids):
            raise ValueError("Duplicate meeting")
        return self


class ReviewScope(ReviewTargets):
    first: int = Field(ge=1)
    last: int = Field(ge=1)


class PreviousRequest(ReviewTargets, PassageSelection):
    @model_validator(mode="after")
    def require_history(self) -> Self:
        if not self.case_id and not self.meeting_ids:
            raise ValueError("Choose a case or a previous meeting first")
        return self


class ReviewOption(BaseModel):
    id: str
    title: str


class ReviewChoices(BaseModel):
    cases: list[ReviewOption]
    meetings: list[ReviewOption]


class ReviewView(Comparison):
    digest: str
    visible_meeting_ids: list[str]
    remote_digest: str | None = None


def check_membership(session: Session, meeting_id: str, case_id: str | None) -> None:
    if case_id and not session.get(CaseMeeting, (case_id, meeting_id)):
        raise HTTPException(409, "case_scope_changed")


@router.get("")
def choices(
    meeting_id: str,
    case_id: Identifier | None = None,
    session: Session = Depends(get_session),
) -> ReviewChoices:
    """List only the titles available to the comparison picker."""
    with stable_read(session):
        return _choices(session, meeting_id, case_id)


def _choices(session: Session, meeting_id: str, case_id: str | None) -> ReviewChoices:
    check_membership(session, meeting_id, case_id)
    current = session.get(Meeting, meeting_id)
    if current is None:
        raise HTTPException(404, "Meeting not found")
    if (
        current.status not in (MeetingStatus.READY, MeetingStatus.FAILED)
        or session.get(PendingMeetingCleanup, meeting_id) is not None
    ):
        raise HTTPException(409, "local_sources_changed")
    case_query = (
        select(CaseFolder.id, CaseFolder.title)
        .join(CaseMeeting)
        .where(CaseMeeting.meeting_id == meeting_id)
        .order_by(CaseFolder.updated_at.desc(), CaseFolder.id)
    )
    if case_id:
        case_query = case_query.where(CaseFolder.id == case_id)
    cases = [ReviewOption(id=k, title=t) for k, t in session.execute(case_query)]
    meetings = []
    if not case_id:
        available = history_candidates(current).order_by(Meeting.created_at.desc(), Meeting.id)
        meetings = [ReviewOption(id=k, title=t) for k, t in session.execute(available)]
    return ReviewChoices(cases=cases, meetings=meetings)


def _history_ids(session: Session, meeting: Meeting, scope: ReviewTargets) -> list[str]:
    query = history_candidates(meeting).with_only_columns(Meeting.id)
    if scope.case_id:
        query = query.where(Meeting.id.in_(case_meetings(scope.case_id)))
    else:
        # Here an empty selection always means this meeting only.
        query = query.where(Meeting.id.in_(select(meeting_selection(scope.meeting_ids).c.value)))
    history = list(session.scalars(query.order_by(Meeting.id)))
    if not scope.case_id and len(history) != len(scope.meeting_ids):
        raise HTTPException(409, "local_sources_changed")
    return history


def _resolve(
    session: Session, meeting_id: str, scope: ReviewScope, *, remote: bool = False
) -> ReviewView:
    check_membership(session, meeting_id, scope.case_id)
    if remote and restricted(session, {meeting_id}):
        raise HTTPException(
            403,
            "incomplete_comparison"
            if scope.case_id or scope.meeting_ids
            else "local_model_required",
        )
    current = selection(session, meeting_id, scope.first, scope.last)
    meeting = session.get(Meeting, meeting_id)
    if not meeting:
        raise HTTPException(404, "Meeting not found")
    history = _history_ids(session, meeting, scope)
    if remote:
        blocked = restricted(session, set(history))
        history = [mid for mid in history if mid not in blocked]
    comparison = compare(
        session,
        meeting,
        current.sources,
        history,
        scope.language,
        manual=not scope.case_id,
        pending=flagged(session, meeting_id),
    )
    visible = {meeting_id, *history}
    if any(quote.meeting_id not in visible for quote in comparison.quotes):
        raise HTTPException(409, "local_sources_changed")
    # Pin the entire selected range and personal note, even if only a few lines matched.
    personal = (
        meeting.speaker_mode in {"written", "captions"} or meeting.analysis_provider == "transcript"
    )
    digest = config_hash(
        {
            "meeting": meeting_id,
            "case": scope.case_id,
            "range": current.digest,
            "note": meeting.summary if personal else None,
            "history": history,
            # Localized questions are presentation. Keep their kind and evidence in scope.
            "comparison": comparison.model_dump(
                mode="json", exclude={"issues": {"__all__": {"question"}}}
            ),
        }
    )
    return ReviewView(**comparison.model_dump(), digest=digest, visible_meeting_ids=sorted(visible))


@contextmanager
def stable_read(session: Session) -> Iterator[None]:
    """Detect commits from other tabs during a long lookup on this SQLite connection."""
    connection = session.connection()
    if connection.dialect.name != "sqlite":
        yield
        return
    before = connection.exec_driver_sql("PRAGMA data_version").scalar_one()
    yield
    if connection.exec_driver_sql("PRAGMA data_version").scalar_one() != before:
        raise HTTPException(409, "local_sources_changed")


def reviewed_comparison(
    session: Session, meeting_id: str, scope: ReviewScope, digest: str, *, remote: bool = False
) -> Comparison:
    """An optional subscription request must resolve exactly the same local material."""
    context = _resolve(session, meeting_id, scope, remote=remote)
    if context.digest != digest:
        raise HTTPException(409, "local_sources_changed")
    return context


@router.post("/previous")
def previous_evidence(
    meeting_id: str, payload: PreviousRequest, session: Session = Depends(get_session)
) -> Comparison:
    """Look up a selected sentence without including personal notes."""
    with stable_read(session):
        check_membership(session, meeting_id, payload.case_id)
        passages = selected_passages(session, meeting_id, payload)
        meeting = session.get(Meeting, meeting_id)
        if not meeting:
            raise HTTPException(404, "Meeting not found")
        history = _history_ids(session, meeting, payload)
        return compare(
            session,
            meeting,
            passages,
            history,
            payload.language,
            include_notes=False,
            pending=flagged(session, meeting_id),
        )


@router.post("/preview")
def preview_review(
    meeting_id: str, payload: ReviewScope, session: Session = Depends(get_session)
) -> ReviewView:
    with stable_read(session):
        view = _resolve(session, meeting_id, payload)
        # Local browsing always retains the full case. A model that cannot see
        # every meeting must revalidate against its own ranked set of quotes.
        blocked = restricted(session, set(view.visible_meeting_ids))
        if blocked and meeting_id not in blocked:
            view.remote_digest = _resolve(session, meeting_id, payload, remote=True).digest
        return view
