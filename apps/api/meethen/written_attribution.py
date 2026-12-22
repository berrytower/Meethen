"""Read and correct publication credits while keeping the original import identity."""

import hashlib
from collections.abc import Callable
from datetime import date
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import func, select
from sqlalchemy.orm import Session, aliased

from .db import begin_write, get_session
from .models import WrittenAttributionRevision, WrittenRecord

router = APIRouter()
Credit = Annotated[str, StringConstraints(strip_whitespace=True, max_length=4000)]


class AttributionState(BaseModel):
    attribution: str | None
    original_attribution: str | None
    version: int


class AttributionUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: int = Field(ge=0)
    attribution: Credit | None


def _credit_hash(credit: str | None) -> str:
    return hashlib.sha256((credit or "").encode()).hexdigest()


def _state(session: Session, meeting_id: str) -> AttributionState:
    rev = WrittenAttributionRevision
    latest = (
        select(func.max(rev.version))
        .where(rev.meeting_id == WrittenRecord.meeting_id)
        .correlate(WrittenRecord)
        .scalar_subquery()
    )
    original = aliased(rev)
    row = session.execute(
        select(WrittenRecord.attribution, original.attribution, latest)
        .outerjoin(
            original, (original.meeting_id == WrittenRecord.meeting_id) & (original.version == 0)
        )
        .where(WrittenRecord.meeting_id == meeting_id)
    ).one_or_none()
    if row is None:
        raise HTTPException(404, "written_record_not_found")
    current, imported, version = row
    return AttributionState(
        attribution=current,
        original_attribution=imported if version is not None else current,
        version=version or 0,
    )


@router.get("/{meeting_id}/attribution")
def get_attribution(meeting_id: str, session: Session = Depends(get_session)) -> AttributionState:
    return _state(session, meeting_id)


@router.patch("/{meeting_id}/attribution")
def update_attribution(
    meeting_id: str, payload: AttributionUpdate, session: Session = Depends(get_session)
) -> AttributionState:
    with session.begin():
        begin_write(session)
        record = session.get(WrittenRecord, meeting_id, with_for_update=True)
        if record is None:
            raise HTTPException(404, "written_record_not_found")
        state = _state(session, meeting_id)
        if state.version != payload.expected_version:
            raise HTTPException(409, "written_attribution_changed")
        credit = payload.attribution or None
        if credit == state.attribution:
            return state
        if state.version == 0:
            session.add(
                WrittenAttributionRevision(
                    meeting_id=meeting_id,
                    version=0,
                    attribution=state.attribution,
                    credit_hash=_credit_hash(state.attribution),
                )
            )
        version = state.version + 1
        session.add(
            WrittenAttributionRevision(
                meeting_id=meeting_id,
                version=version,
                attribution=credit,
                credit_hash=_credit_hash(credit),
            )
        )
        record.attribution = credit
        return AttributionState(
            attribution=credit, original_attribution=state.original_attribution, version=version
        )


def find_corrected_import(
    session: Session,
    credit: str | None,
    source_url: str | None,
    meeting_date: date | None,
    digest_with: Callable[[str | None], str],
) -> WrittenRecord | None:
    """Recognize only verified full-payload matches under a credit accepted for that record."""
    revision = WrittenAttributionRevision
    original = aliased(revision)
    choices = session.execute(
        select(WrittenRecord, original.attribution)
        .join(revision, WrittenRecord.meeting_id == revision.meeting_id)
        .join(original, (original.meeting_id == revision.meeting_id) & (original.version == 0))
        .where(
            revision.credit_hash == _credit_hash(credit),
            WrittenRecord.source_url == source_url,
            WrittenRecord.meeting_date == meeting_date,
        )
        .distinct()
    )
    digests: dict[str | None, str] = {}
    match = None
    for record, imported in choices.tuples():
        if imported not in digests:
            digests[imported] = digest_with(imported)
        if digests[imported] == record.digest:
            if match is not None:
                raise HTTPException(409, "written_import_ambiguous")
            match = record
    return match
