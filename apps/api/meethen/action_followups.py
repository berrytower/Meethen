"""Create a private or sourced task and record progress on one task at a time."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from pydantic import Field, StringConstraints
from sqlalchemy.orm import Session

from .action_amendments import DueDate
from .action_commands import ConfirmedRequest, Identifier, require_open_version, save_change
from .action_scope import get_action, resolve_action_scope
from .db import begin_write, get_session
from .models import ActionItem, new_id
from .schemas import ActionItemOut, UtcTimestamp
from .source_scope import SourceScope

router = APIRouter(prefix="/action-items", tags=["Action follow-up"])


class PrivateAction(ConfirmedRequest):
    task: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
    assignee: (
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
        | None
    ) = None
    due_date: DueDate | None = None


class CreateAction(PrivateAction):
    segment_id: Identifier
    case_id: Identifier | None = None


class ProgressNote(ConfirmedRequest):
    case_id: Identifier | None = None
    expected_updated_at: UtcTimestamp
    body: str = Field(min_length=1, max_length=4000, pattern=r"\S")


def _create(session: Session, payload: PrivateAction) -> ActionItem:
    with session.begin():
        begin_write(session)
        case_id = payload.case_id if isinstance(payload, CreateAction) else None
        action = "create" if isinstance(payload, CreateAction) else "manual"
        previous = payload.replay(session, action)
        if previous:
            return get_action(session, previous.entity_id, case_id, write=True)
        source = None
        if isinstance(payload, CreateAction):
            source = SourceScope(case_id).lock_segment(session, payload.segment_id)
            if source is None or not source.text.strip():
                raise HTTPException(422, "action_source_unavailable")
        item = ActionItem(
            id=new_id(),
            meeting_id=source.meeting_id if source else None,
            case_id=case_id,
            task=payload.task,
            assignee=payload.assignee,
            due_date=payload.due_date,
            review_status="confirmed",
            workflow_status="open",
            evidence_segment_ids=[source.id] if source else [],
        )
        fields = payload.model_dump(mode="json", include={"task", "assignee", "due_date"})
        return save_change(session, item, payload, action, fields, source=source)


@router.post("", response_model=ActionItemOut)
def create_private_action(
    payload: PrivateAction,
    session: Session = Depends(get_session),
    case_id: Identifier | None = None,
) -> ActionItem:
    if case_id is not None:
        raise HTTPException(422, "action_scope_mismatch")
    return _create(session, payload)


@router.post("/from-passage", response_model=ActionItemOut)
def create_action(
    payload: CreateAction,
    session: Session = Depends(get_session),
    case_id: Identifier | None = None,
) -> ActionItem:
    payload.case_id = resolve_action_scope(case_id, payload.case_id)
    return _create(session, payload)


@router.post("/{entity_id}/progress", response_model=ActionItemOut)
def add_progress(
    entity_id: str,
    payload: ProgressNote,
    session: Session = Depends(get_session),
    case_id: Identifier | None = None,
) -> ActionItem:
    payload.case_id = resolve_action_scope(case_id, payload.case_id)
    with session.begin():
        begin_write(session)
        item = get_action(session, entity_id, payload.case_id, write=True)
        if payload.replay(session, "report", entity_id):
            return item
        require_open_version(item, payload.expected_updated_at)
        return save_change(session, item, payload, "report", {"body": payload.body})
