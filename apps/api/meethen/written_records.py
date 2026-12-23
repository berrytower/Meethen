"""Import written meeting records without creating a recording or a transcription job."""

import hashlib
import json
from datetime import UTC, date, datetime, time
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    HttpUrl,
    StringConstraints,
    field_validator,
)
from sqlalchemy import select
from sqlalchemy.orm import Session

from .db import begin_write, get_session
from .models import Meeting, Speaker, TranscriptSegment, WrittenRecord, new_id
from .processing_api import import_processing
from .processing_state import Options, register
from .record_links import WrittenRevision
from .schemas import InterfaceLanguage, MeetingCreateResponse, UtcTimestamp
from .written_attribution import Credit, find_corrected_import
from .written_attribution import router as attribution_router

router = APIRouter(prefix="/written-records", tags=["Written records"])
router.include_router(attribution_router)

Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
Body = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=50_000)]


class WrittenPassage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: Body
    speaker: Label | None = None
    locator: Label | None = None
    source_url: HttpUrl | None = None


class RecordImport(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=240)]
    meeting_date: date | None = None
    kind: Literal["minutes", "transcript"] = "minutes"
    source_url: HttpUrl | None = None
    attribution: Credit | None = None
    passages: list[WrittenPassage] = Field(min_length=1, max_length=4_000)

    @field_validator("passages")
    @classmethod
    def bounded_text(cls, passages: list[WrittenPassage]) -> list[WrittenPassage]:
        if sum(len(p.text) for p in passages) > 1_000_000:
            raise ValueError("The record exceeds 1,000,000 characters")
        return passages


class RecordImported(MeetingCreateResponse):
    existing: bool


class CreateRecord(RecordImport):
    revision_of: (
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=36)] | None
    ) = None


class VersionRef(BaseModel):
    id: str
    title: str
    imported_at: UtcTimestamp


class VersionLinks(BaseModel):
    previous: VersionRef | None
    previous_removed: bool
    next: VersionRef | None


@router.get("/{meeting_id}/versions")
def written_versions(meeting_id: str, session: Session = Depends(get_session)) -> VersionLinks:
    if session.get(WrittenRecord, meeting_id) is None:
        raise HTTPException(404, "written_record_unavailable")
    older = session.get(WrittenRevision, meeting_id)
    newer = session.scalar(
        select(WrittenRevision.child_id).where(WrittenRevision.parent_id == meeting_id)
    )

    def describe(key: str | None) -> VersionRef | None:
        if key is None:
            return None
        record = session.get(WrittenRecord, key)
        meeting = session.get(Meeting, key)
        if not record or not meeting:
            return None
        return VersionRef(id=key, title=meeting.title, imported_at=record.imported_at)

    return VersionLinks(
        previous=describe(older.parent_id if older else None),
        previous_removed=older is not None and older.parent_id is None,
        next=describe(newer),
    )


def _import_digest(payload: RecordImport) -> str:
    # Older records were hashed before optional attribution was introduced.
    encoded = payload.model_dump_json(exclude={"attribution"} if not payload.attribution else set())
    return hashlib.sha256(encoded.encode()).hexdigest()


def previous_written(session: Session, payload: RecordImport, digest: str) -> RecordImported | None:
    previous = session.scalar(select(WrittenRecord).where(WrittenRecord.digest == digest))
    if previous is None:
        previous = find_corrected_import(
            session,
            payload.attribution,
            str(payload.source_url) if payload.source_url else None,
            payload.meeting_date,
            lambda original: _import_digest(payload.model_copy(update={"attribution": original})),
        )
    if previous:
        existing = session.get(Meeting, previous.meeting_id)
        assert existing is not None
        return RecordImported(
            id=existing.id, title=existing.title, status=existing.status, existing=True
        )
    return None


def import_record(
    session: Session, payload: RecordImport, *, previous_sample: str | None = None
) -> RecordImported:
    """The caller holds the write transaction, including for a multi-meeting sample."""
    digest = _import_digest(payload)
    previous = previous_written(session, payload, digest)
    if not previous and previous_sample:
        previous = previous_written(session, payload, previous_sample)
    if previous:
        return previous

    # The archive uses created_at as its record date for sorting. Keep the time of ingestion separately.
    recorded = (
        datetime.combine(payload.meeting_date, time(12), tzinfo=UTC)
        if payload.meeting_date
        else datetime.now(UTC)
    )
    meeting = Meeting(
        id=new_id(),
        title=payload.title,
        created_at=recorded,
        status="ready",
        speaker_mode="written",
        written_record=WrittenRecord(
            digest=digest,
            kind=payload.kind,
            attribution=payload.attribution or None,
            meeting_date=payload.meeting_date,
            source_url=str(payload.source_url) if payload.source_url else None,
        ),
    )
    session.add(meeting)
    speakers: dict[str, Speaker] = {}
    for number, passage in enumerate(payload.passages, 1):
        if passage.speaker and passage.speaker not in speakers:
            speakers[passage.speaker] = Speaker(
                meeting=meeting, label=passage.speaker, source="written"
            )
        source_url = passage.source_url or payload.source_url
        # Legacy segment storage requires integer bounds. Written sources expose null bounds
        # to clients and use their original paragraph locator throughout the public workflow.
        session.add(
            TranscriptSegment(
                meeting=meeting,
                speaker=speakers.get(passage.speaker or ""),
                sequence=number - 1,
                start_ms=0,
                end_ms=0,
                text=passage.text,
                evidence={
                    "locator": passage.locator or f"§ {number}",
                    "source_url": str(source_url) if source_url else None,
                },
            )
        )
    session.flush()
    return RecordImported(id=meeting.id, title=meeting.title, status=meeting.status, existing=False)


@router.post("")
def create_written_record(
    payload: CreateRecord,
    session: Session = Depends(get_session),
    processing: Options | None = Depends(import_processing),
) -> RecordImported:
    begin_write(session)
    parent = payload.revision_of
    if parent and not session.get(WrittenRecord, parent, with_for_update=True):
        raise HTTPException(422, "revision_source_unavailable")
    # Revision intent is metadata, never part of the historical import identity.
    record = RecordImport.model_validate(payload.model_dump(exclude={"revision_of"}))
    result = import_record(session, record)
    if not result.existing and processing:
        if record.kind == "transcript":
            register(session, result.id, processing)
        elif processing.local_only or processing.model:
            register(
                session,
                result.id,
                processing.model_copy(update={"automatic": False, "listen": False, "sync": False}),
            )
    if parent:
        previous = session.get(WrittenRevision, result.id)
        if result.existing:
            if not previous or previous.parent_id != parent:
                # Never retroactively turn an independent record into a revision, or create a cycle.
                raise HTTPException(409, "revision_existing_record")
        else:
            if session.scalar(
                select(WrittenRevision.child_id).where(WrittenRevision.parent_id == parent)
            ):
                raise HTTPException(409, "revision_source_has_newer")
            session.add(WrittenRevision(child_id=result.id, parent_id=parent))
    session.commit()
    return result


# Only the built-in sample loader may reopen a prior translation. Ordinary
# file imports still match the exact supplied content, even on these dates.
_PREVIOUS_ENGLISH_SAMPLES = {
    "2026-05-06": "ec815ffbd285ed5216b7c8de75329d376d7bb6830aa35dd1471d7318ea649751",
    "2026-05-13": "826fe9883d7371d7973308b86ddb6bd5b53928c89f4e13e917cfce3b6d869261",
}


@router.post("/samples/store-pilot")
def import_store_pilot(
    session: Session = Depends(get_session), language: InterfaceLanguage = "zh-TW"
) -> list[RecordImported]:
    filename = "store-pilot.json" if language == "zh-TW" else f"store-pilot.{language}.json"
    path = Path(__file__).with_name("samples") / filename
    records = [
        RecordImport.model_validate(row) for row in json.loads(path.read_text(encoding="utf-8"))
    ]
    begin_write(session)
    result = [
        import_record(
            session,
            record,
            previous_sample=_PREVIOUS_ENGLISH_SAMPLES.get(str(record.meeting_date))
            if language == "en"
            else None,
        )
        for record in records
    ]
    session.commit()
    return result


def export_written_record(meeting: Meeting, unknown: str) -> Response:
    record = meeting.written_record
    assert record is not None
    lines = [f"# {meeting.title}", ""]
    if record.meeting_date:
        lines.extend([record.meeting_date.isoformat(), ""])
    if record.source_url:
        lines.extend([record.source_url, ""])
    if record.attribution:
        lines.extend([record.attribution, ""])
    for segment in meeting.segments:
        speaker = (segment.speaker.attributed_name or unknown) if segment.speaker else None
        heading = " · ".join(s for s in (segment.locator, speaker) if s)
        lines.extend([f"## {heading}", "", segment.text, ""])
        if segment.source_url and segment.source_url != record.source_url:
            lines.extend([segment.source_url, ""])
    return Response(
        "\n".join(lines),
        media_type="text/markdown; charset=utf-8",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(meeting.title, safe='')}.md"
        },
    )
