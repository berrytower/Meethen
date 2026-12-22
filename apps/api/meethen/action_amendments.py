"""Apply a confirmed change to one existing action, citing the new passage."""

from datetime import date
from typing import Annotated, Self

from fastapi import APIRouter, Depends, HTTPException
from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    StringConstraints,
    model_validator,
)
from sqlalchemy.orm import Session

from .action_commands import ActionRequest, Identifier, require_open_version, save_change
from .action_scope import get_action, resolve_action_scope
from .db import begin_write, get_session
from .models import ActionItem, CaseFolder
from .schemas import ActionItemOut, UtcTimestamp
from .source_scope import SourceScope

router = APIRouter(prefix="/action-items")


def _calendar_date(value: object) -> date:
    # A numeric timestamp (including 0) is not a calendar date supplied by the user.
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        parsed = date.fromisoformat(value)
        if parsed.isoformat() == value:
            return parsed
    raise ValueError("Use YYYY-MM-DD for a due date")


DueDate = Annotated[date, BeforeValidator(_calendar_date)]


class ExpectedAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task: str
    assignee: str | None
    due_date: DueDate | None


class ActionChanges(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task: (
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
        | None
    ) = None
    assignee: (
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
        | None
    ) = None
    due_date: DueDate | None = None

    @model_validator(mode="after")
    def task_cannot_be_cleared(self) -> Self:
        if "task" in self.model_fields_set and self.task is None:
            raise ValueError("An action needs a task")
        return self


class ActionAmendment(ActionRequest):
    case_id: Identifier | None = None
    expected_updated_at: UtcTimestamp
    segment_id: Identifier
    expected: ExpectedAction
    changes: ActionChanges


@router.post("/{entity_id}/amend", response_model=ActionItemOut)
def amend_action_item(
    entity_id: str,
    payload: ActionAmendment,
    session: Session = Depends(get_session),
    case_id: Identifier | None = None,
) -> ActionItem:
    payload.case_id = resolve_action_scope(case_id, payload.case_id)
    expected = payload.expected.model_dump(mode="json")
    changes = payload.changes.model_dump(mode="json", exclude_unset=True)
    with session.begin():
        begin_write(session)
        scope = payload.case_id
        if scope and not session.get(CaseFolder, scope, with_for_update=True):
            raise HTTPException(404, "action_not_found")
        item = get_action(session, entity_id, scope, write=True)
        if payload.replay(session, "amend", entity_id):
            return item
        require_open_version(item, payload.expected_updated_at)
        if ExpectedAction.model_validate(item, from_attributes=True) != payload.expected:
            raise HTTPException(409, "action_stale")
        if not any(expected[key] != value for key, value in changes.items()):
            raise HTTPException(422, "action_no_changes")
        cited_case = scope or item.case_id
        source = SourceScope(cited_case).lock_segment(session, payload.segment_id)
        if cited_case and source is None:
            raise HTTPException(404, "action_source_unavailable")
        if source is None or not source.text.strip() or source.id in item.evidence_segment_ids:
            raise HTTPException(422, "action_source_unavailable")

        for key in changes:
            setattr(item, key, getattr(payload.changes, key))
        return save_change(
            session,
            item,
            payload,
            "amend",
            changes,
            before={key: expected[key] for key in changes},
            source=source,
        )
