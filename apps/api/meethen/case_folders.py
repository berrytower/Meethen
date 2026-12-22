"""Group meetings in ordered folders and keep the reader's return note."""

from typing import Annotated, Self
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field, StringConstraints, field_validator
from sqlalchemy import delete, func, insert, literal, select
from sqlalchemy.orm import Session

from .db import begin_write, get_session
from .meeting_minutes import meeting_list
from .models import CaseFolder, CaseMeeting, Meeting, WrittenRecord, new_id, utc_now
from .schemas import MeetingListItem, UtcTimestamp
from .source_scope import case_meetings, meeting_selection

router = APIRouter(prefix="/api/v1")
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=240)]
Name = Annotated[str, StringConstraints(min_length=1, max_length=36)]


class CaseInput(BaseModel):
    title: Title
    return_note: str = Field(default="", max_length=4000)
    meeting_ids: list[Name] = Field(default_factory=list)

    @field_validator("meeting_ids")
    @classmethod
    def distinct_meetings(cls, values: list[str]) -> list[str]:
        if len(set(values)) != len(values):
            raise ValueError("A meeting can appear only once in a case")
        return values


class CaseCreate(CaseInput):
    id: UUID | None = None


class CaseUpdate(CaseInput):
    expected_version: int = Field(ge=1)


class WrittenSourceTemplate(BaseModel):
    meeting_id: str
    title: str
    source_url: str | None
    attribution: str | None


class CaseFiling(BaseModel):
    meeting_ids: list[Name] = Field(min_length=1)
    expected_version: int = Field(ge=1)


class CaseSummary(BaseModel):
    id: str
    title: str
    return_note: str
    meeting_count: int
    version: int
    updated_at: UtcTimestamp

    @classmethod
    def from_folder(cls, case: CaseFolder, count: int) -> Self:
        return cls(
            id=case.id,
            title=case.title,
            return_note=case.return_note,
            meeting_count=count,
            version=case.version,
            updated_at=case.updated_at,
        )


class CaseDetail(CaseSummary):
    meetings: list[MeetingListItem]


def _summaries(session: Session, *, meeting_id: str | None = None) -> list[CaseSummary]:
    query = (
        select(CaseFolder, func.count(CaseMeeting.meeting_id))
        .outerjoin(CaseMeeting, CaseMeeting.case_id == CaseFolder.id)
        .group_by(CaseFolder.id)
        .order_by(CaseFolder.updated_at.desc(), CaseFolder.id)
    )
    if meeting_id is not None:
        scope = (
            select(CaseMeeting.case_id).where(CaseMeeting.meeting_id == meeting_id).correlate(None)
        )
        query = query.where(CaseFolder.id.in_(scope))
    return [CaseSummary.from_folder(case, count) for case, count in session.execute(query)]


def load_case(session: Session, case_id: str, *, write: bool = False) -> CaseFolder:
    case = session.get(CaseFolder, case_id, with_for_update=write)
    if case is None:
        raise HTTPException(404, "Case folder not found")
    return case


def _detail(session: Session, case: CaseFolder) -> CaseDetail:
    rows = session.scalars(
        meeting_list()
        .join(CaseMeeting, CaseMeeting.meeting_id == Meeting.id)
        .where(CaseMeeting.case_id == case.id)
        .order_by(CaseMeeting.position)
    ).all()
    meetings = [MeetingListItem.model_validate(meeting) for meeting in rows]
    return CaseDetail(
        **CaseSummary.from_folder(case, len(meetings)).model_dump(), meetings=meetings
    )


def _add_members(session: Session, case_id: str, ids: list[str], start: int = 0) -> None:
    if not ids:
        return
    selected = meeting_selection(ids)
    count = session.scalar(
        select(func.count()).select_from(Meeting).where(Meeting.id.in_(select(selected.c.value)))
    )
    if count != len(ids):
        raise HTTPException(422, "A selected meeting is unavailable")
    session.execute(
        insert(CaseMeeting).from_select(
            ["case_id", "meeting_id", "position"],
            select(literal(case_id), selected.c.value, selected.c.key + start),
        )
    )


@router.get("/meetings/{meeting_id}/cases")
def meeting_cases(meeting_id: str, session: Session = Depends(get_session)) -> list[CaseSummary]:
    if session.get(Meeting, meeting_id) is None:
        raise HTTPException(404, "Meeting not found")
    return _summaries(session, meeting_id=meeting_id)


@router.get("/cases")
def list_cases(session: Session = Depends(get_session)) -> list[CaseSummary]:
    return _summaries(session)


@router.get("/cases/{case_id}")
def get_case(case_id: str, session: Session = Depends(get_session)) -> CaseDetail:
    return _detail(session, load_case(session, case_id))


@router.post("/cases", status_code=201)
def create_case(
    payload: CaseCreate, response: Response, session: Session = Depends(get_session)
) -> CaseDetail:
    with session.begin():
        begin_write(session)
        key = str(payload.id) if payload.id else new_id()
        existing = session.get(CaseFolder, key)
        if existing is not None:
            response.status_code = 200
            return _detail(session, existing)
        folder = CaseFolder(id=key, title=payload.title, return_note=payload.return_note)
        session.add(folder)
        session.flush()
        _add_members(session, folder.id, payload.meeting_ids)
        return _detail(session, folder)


@router.get("/cases/{case_id}/written-sources")
def written_source_templates(
    case_id: str, session: Session = Depends(get_session)
) -> list[WrittenSourceTemplate]:
    load_case(session, case_id)
    rows = session.execute(
        select(Meeting.id, Meeting.title, WrittenRecord.source_url, WrittenRecord.attribution)
        .join(CaseMeeting, CaseMeeting.meeting_id == Meeting.id)
        .join(WrittenRecord, WrittenRecord.meeting_id == Meeting.id)
        .where(CaseMeeting.case_id == case_id)
        .order_by(WrittenRecord.imported_at.desc(), Meeting.id)
    )
    return [
        WrittenSourceTemplate(meeting_id=mid, title=title, source_url=url, attribution=credit)
        for mid, title, url, credit in rows
        if url or credit
    ]


@router.post("/cases/{case_id}/meetings")
def file_meetings(
    case_id: str, payload: CaseFiling, session: Session = Depends(get_session)
) -> CaseDetail:
    with session.begin():
        begin_write(session)
        folder = load_case(session, case_id, write=True)
        requested = meeting_selection(payload.meeting_ids)
        members = set(
            session.scalars(
                case_meetings(case_id).where(CaseMeeting.meeting_id.in_(select(requested.c.value)))
            )
        )
        additions = [mid for mid in dict.fromkeys(payload.meeting_ids) if mid not in members]
        if not additions:
            return _detail(session, folder)
        if folder.version != payload.expected_version:
            raise HTTPException(409, "case_filing_changed")
        # Deleting a meeting can leave holes in the stored positions.
        last = session.scalar(
            select(func.max(CaseMeeting.position)).where(CaseMeeting.case_id == case_id)
        )
        _add_members(session, case_id, additions, 0 if last is None else last + 1)
        folder.version += 1
        folder.updated_at = utc_now()
        session.flush()
        return _detail(session, folder)


@router.put("/cases/{case_id}")
def update_case(
    case_id: str, payload: CaseUpdate, session: Session = Depends(get_session)
) -> CaseDetail:
    with session.begin():
        begin_write(session)
        folder = load_case(session, case_id, write=True)
        current = list(session.scalars(case_meetings(case_id).order_by(CaseMeeting.position)))
        if (folder.title, folder.return_note, current) == (
            payload.title,
            payload.return_note,
            payload.meeting_ids,
        ):
            return _detail(session, folder)
        if folder.version != payload.expected_version:
            raise HTTPException(409, "This case folder has changed")
        folder.title, folder.return_note = payload.title, payload.return_note
        folder.version += 1
        folder.updated_at = utc_now()
        if current != payload.meeting_ids:
            session.execute(delete(CaseMeeting).where(CaseMeeting.case_id == case_id))
            _add_members(session, folder.id, payload.meeting_ids)
        session.flush()
        return _detail(session, folder)
