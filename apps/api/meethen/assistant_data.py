"""Private single-workspace data. Chat history never participates in search."""

from collections.abc import Iterator
from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .assistant_tables import ChatTurn, Knowledge, Reminder
from .db import begin_write, get_session
from .knowledge import index_revision
from .local_passages import Identifier
from .local_review import check_membership
from .models import Meeting, MeetingMinutes, PendingMeetingCleanup
from .source_scope import case_meetings, meeting_selection

router = APIRouter()
type Object = dict[str, Any]


def existing(session: Session, mid: str, case_id: Identifier | None = None) -> Meeting:
    check_membership(session, mid, case_id)
    row = session.get(Meeting, mid)
    if not row or session.get(PendingMeetingCleanup, mid) is not None:
        raise HTTPException(404, "meeting_not_found")
    return row


def last_id(session: Session, mid: str) -> tuple[int, str, bool] | None:
    last = session.execute(
        select(ChatTurn.id, ChatTurn.created_at, ChatTurn.reset)
        .where(ChatTurn.meeting_id == mid)
        .order_by(ChatTurn.id.desc())
        .limit(1)
    ).first()
    return (last.id, last.created_at, last.reset) if last else None


def timestamp() -> str:
    return datetime.now(UTC).isoformat()


def visible_turns(
    session: Session, mid: str, case_id: str | None, *, context: set[str] | None = None
) -> Iterator[ChatTurn]:
    query = select(ChatTurn).where(ChatTurn.meeting_id == mid)
    if context is not None:
        # Exclude entire conversations before materialising questions or answers.
        sources = func.json_each(ChatTurn.sources).table_valued("value")
        outside = select(sources.c.value).where(
            ~sources.c.value.in_(select(meeting_selection(context).c.value))
        )
        query = (
            query.where(ChatTurn.reset | ~outside.exists()).order_by(ChatTurn.id.desc()).limit(64)
        )
    else:
        query = query.order_by(ChatTurn.id)
        if case_id:
            context = set(session.scalars(case_meetings(case_id))) | {"notes", "reminders", "draft"}
    for row in session.scalars(query):
        if row.reset:
            if not row.sources or row.sources == [case_id]:
                yield row
        elif context is None or set(row.sources) <= context:
            yield row


@router.get("/history/{meeting_id}")
def history(
    meeting_id: str, case_id: Identifier | None = None, session: Session = Depends(get_session)
) -> Object:
    existing(session, meeting_id, case_id)
    return {
        "turns": [
            dict(
                question=t.question,
                answer=t.answer,
                activities=t.activities,
                created_at=t.created_at,
                reset=t.reset,
            )
            for t in visible_turns(session, meeting_id, case_id)
        ]
    }


def mark_reset(session: Session, meeting_id: str, case_id: str | None) -> None:
    session.add(
        ChatTurn(
            meeting_id=meeting_id,
            question="",
            answer="",
            reset=True,
            created_at=timestamp(),
            activities=[],
            sources=[case_id] if case_id else [],
        )
    )


@router.post("/history/{meeting_id}/reset")
def reset(
    meeting_id: str, case_id: Identifier | None = None, session: Session = Depends(get_session)
) -> Object:
    begin_write(session)
    existing(session, meeting_id, case_id)
    mark_reset(session, meeting_id, case_id)
    session.commit()
    return {"reset": True}


@router.delete("/history/{meeting_id}")
def clear_history(
    meeting_id: str, case_id: Identifier | None = None, session: Session = Depends(get_session)
) -> Object:
    begin_write(session)
    existing(session, meeting_id, case_id)
    if case_id:
        for row in visible_turns(session, meeting_id, case_id):
            if not row.reset or row.sources:
                session.delete(row)
    else:
        session.query(ChatTurn).filter(ChatTurn.meeting_id == meeting_id).delete()
    mark_reset(session, meeting_id, case_id)
    session.commit()
    return {"deleted": True}


@router.post("/index/{meeting_id}/dismiss")
def dismiss(
    meeting_id: str,
    revision: int | None = None,
    case_id: Identifier | None = None,
    session: Session = Depends(get_session),
) -> Object:
    begin_write(session)
    existing(session, meeting_id, case_id)
    index = session.get(Knowledge, meeting_id)
    if not index:
        saved = session.scalar(
            select(MeetingMinutes)
            .where(MeetingMinutes.meeting_id == meeting_id)
            .order_by(MeetingMinutes.revision.desc())
            .limit(1)
        )
        if saved:
            index_revision(session, saved)
            session.flush()
            index = session.get(Knowledge, meeting_id)
    if index:
        if revision is not None and index.revision != revision:
            raise HTTPException(409, "minutes_conflict")
        index.dismissed = True
        session.commit()
    return {"dismissed": True}


class Schedule(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    text: str = Field(min_length=1, max_length=1000)
    due_at: AwareDatetime


class CreateReminder(Schedule):
    meeting_id: str | None = None
    request_id: str = Field(min_length=1, max_length=80, pattern=r"^[\w.-]+$")


class ChangeReminder(Schedule):
    state: Literal["pending", "done", "cancelled"]
    revision: int = Field(ge=1)


def reminder(row: Reminder) -> Object:
    return dict(
        id=row.id,
        text=row.text,
        meeting_id=row.meeting_id,
        due_at=row.due_at,
        state=row.state,
        revision=row.revision,
    )


def schedule(session: Session, data: CreateReminder, case_id: str | None = None) -> Reminder:
    if data.meeting_id:
        existing(session, data.meeting_id, case_id)
    due = data.due_at.astimezone(UTC).isoformat()
    row = session.get(Reminder, data.request_id)
    if row:
        if (row.text, row.meeting_id, row.due_at) != (data.text, data.meeting_id, due):
            raise HTTPException(409, "reminder_conflict")
        return row
    row = Reminder(
        id=data.request_id,
        text=data.text,
        meeting_id=data.meeting_id,
        due_at=due,
        state="pending",
        revision=1,
    )
    session.add(row)
    return row


@router.get("/reminders")
def reminders(session: Session = Depends(get_session)) -> list[Object]:
    return [
        reminder(r)
        for r in session.scalars(select(Reminder).order_by(Reminder.due_at, Reminder.id))
    ]


@router.post("/reminders")
def create_reminder(
    data: CreateReminder, case_id: Identifier | None = None, session: Session = Depends(get_session)
) -> Object:
    begin_write(session)
    row = schedule(session, data, case_id)
    session.commit()
    return reminder(row)


@router.put("/reminders/{rid}")
def change_reminder(
    rid: str,
    data: ChangeReminder,
    case_id: Identifier | None = None,
    session: Session = Depends(get_session),
) -> Object:
    begin_write(session)
    row = session.get(Reminder, rid)
    if not row or row.revision != data.revision:
        raise HTTPException(409, "reminder_conflict")
    if case_id and row.meeting_id:
        existing(session, row.meeting_id, case_id)
    apply_change(row, data)
    session.commit()
    return reminder(row)


def apply_change(row: Reminder, data: ChangeReminder) -> None:
    row.text = data.text
    row.due_at = data.due_at.astimezone(UTC).isoformat()
    row.state = data.state
    row.revision += 1
