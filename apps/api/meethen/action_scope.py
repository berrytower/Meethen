"""Task visibility in the trusted single-user workspace."""

from fastapi import HTTPException
from sqlalchemy import ColumnElement, and_, or_, select
from sqlalchemy.orm import Session

from .models import ActionItem
from .source_scope import case_meetings


def resolve_action_scope(query: str | None, body: str | None) -> str | None:
    """Never ignore a case bound by either the active page or the saved request."""
    if query is not None and body is not None and query != body:
        raise HTTPException(422, "action_scope_mismatch")
    return query if query is not None else body


def action_in_case(case_id: str) -> ColumnElement[bool]:
    """Require both the original task scope and current meeting membership."""
    return and_(
        or_(ActionItem.case_id.is_(None), ActionItem.case_id == case_id),
        ActionItem.meeting_id.in_(case_meetings(case_id)),
    )


def get_action(
    session: Session, action_id: str, case_id: str | None, write: bool = False
) -> ActionItem:
    # A missing case means the owner's all-tasks view. An invalid or stale case
    # must never fall back to that view, even for direct URLs or request retries.
    query = select(ActionItem).where(ActionItem.id == action_id)
    if case_id is not None:
        query = query.where(action_in_case(case_id))
    if write:
        query = query.with_for_update()
    item = session.scalar(query)
    if item is None:
        raise HTTPException(404, "action_not_found")
    return item
