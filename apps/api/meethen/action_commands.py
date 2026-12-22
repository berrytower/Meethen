"""Shared validation, replay checks and source links for confirmed task revisions."""

from datetime import datetime, timedelta
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import UUID4, BaseModel, ConfigDict, StringConstraints, field_validator
from sqlalchemy.orm import Session

from .evidence import config_hash
from .models import ActionItem, EntityRevision, TranscriptSegment, utc_now
from .schemas import utc_timestamp

Identifier = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=36)]
DIGEST_KEY = "_request_digest"
SOURCE_KEY = "_source_segment_id"


class ActionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    request_id: UUID4

    def digest(self) -> str:
        return config_hash(self.model_dump(mode="json", exclude_unset=True))

    def replay(
        self, session: Session, action: str, entity_id: str | None = None
    ) -> EntityRevision | None:
        previous = session.get(EntityRevision, str(self.request_id))
        if previous is not None and (
            previous.entity_type != "action_item"
            or previous.action != action
            or (entity_id is not None and previous.entity_id != entity_id)
            or previous.before.get(DIGEST_KEY) != self.digest()
        ):
            raise HTTPException(409, "action_request_conflict")
        return previous


class ConfirmedRequest(ActionRequest):
    confirmed: Literal[True]

    @field_validator("confirmed", mode="before")
    @classmethod
    def explicit_confirmation(cls, value: object) -> bool:
        if value is not True:
            raise ValueError("Confirm the selected action explicitly")
        return True


def require_open_version(item: ActionItem, expected: datetime) -> None:
    if item.review_status != "confirmed" or item.workflow_status not in {"open", "in_progress"}:
        raise HTTPException(409, "action_not_open")
    if utc_timestamp(item.updated_at) != expected:
        raise HTTPException(409, "action_stale")


def save_change(
    session: Session,
    item: ActionItem,
    request: ActionRequest,
    action: str,
    after: dict[str, str | None],
    *,
    before: dict[str, str | None] | None = None,
    source: TranscriptSegment | None = None,
) -> ActionItem:
    key = str(request.request_id)
    prior = {**(before or {}), DIGEST_KEY: request.digest()}
    if source is not None:
        prior[SOURCE_KEY] = source.id
        links = source.evidence.get("revision_ids", [])
        if key not in links:
            source.evidence = {**source.evidence, "revision_ids": [*links, key]}
    stamp = utc_now()
    if item.updated_at is not None:
        stamp = max(stamp, utc_timestamp(item.updated_at) + timedelta(microseconds=1))
    else:
        item.created_at = stamp
    item.updated_at = stamp
    session.add(item)
    session.add(
        EntityRevision(
            id=key,
            created_at=stamp,
            entity_type="action_item",
            entity_id=item.id,
            action=action,
            before=prior,
            after=after,
        )
    )
    session.flush()
    session.refresh(item)
    return item
