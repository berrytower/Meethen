"""Local identity directory. Voice vectors never appear in HTTP responses."""

from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.orm import Session

from .config import get_settings
from .db import begin_write, get_session
from .models import CaseMeeting, Meeting, Speaker, TranscriptSegment
from .people_tables import Person, PersonSpeaker, VoiceSample
from .workspace_access import require_workspace_origin
from .workspace_terms import workspace_key


def local(request: Request, response: Response) -> None:
    settings = get_settings()
    if not settings.text_only:
        raise HTTPException(403, "personal_workspace_required")
    require_workspace_origin(request, f"127.0.0.1:{settings.port}")
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(dependencies=[Depends(local)])
Database = Annotated[Session, Depends(get_session)]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]


class Profile(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: Name
    aliases: list[Name] = Field(max_length=20, default_factory=list)
    remember: bool = False


class Update(Profile):
    revision: int


def person_row(session: Session, key: str, revision: int | None = None) -> Person:
    person = session.get(Person, key)
    if person is None:
        raise HTTPException(404, "person_not_found")
    if revision is not None and revision != person.revision:
        raise HTTPException(409, "person_changed")
    return person


@router.get("/people")
def directory(session: Database) -> list[dict[str, Any]]:
    return [
        {
            "id": p.id,
            "name": p.name,
            "aliases": p.aliases,
            "remember": p.remember,
            "revision": p.revision,
        }
        for p in session.scalars(select(Person).order_by(Person.name, Person.id))
    ]


@router.post("/people")
def create(payload: Profile, session: Database) -> dict[str, str]:
    with session.begin():
        begin_write(session)
        person = Person(**payload.model_dump())
        session.add(person)
        session.flush()
        return {"id": person.id}


@router.patch("/people/{person_id}")
def edit(person_id: str, payload: Update, session: Database) -> dict[str, int]:
    with session.begin():
        begin_write(session)
        person = person_row(session, person_id, payload.revision)
        if person.remember and not payload.remember:
            raise HTTPException(422, "use_forget_voice")
        if person.name != payload.name:
            speakers = select(PersonSpeaker.speaker_id).where(PersonSpeaker.person_id == person_id)
            session.execute(
                update(Speaker)
                .where(Speaker.id.in_(speakers))
                .values(label=payload.name, display_name=payload.name)
            )
        person.name, person.aliases, person.remember = (
            payload.name,
            payload.aliases,
            payload.remember,
        )
        person.revision += 1
        return {"revision": person.revision}


@router.delete("/people/{person_id}/voice")
def forget(
    person_id: str, revision: int, session: Database, sample_id: str | None = None
) -> dict[str, int]:
    with session.begin():
        begin_write(session)
        person = person_row(session, person_id, revision)
        query = delete(VoiceSample).where(VoiceSample.person_id == person_id)
        if sample_id:
            query = query.where(VoiceSample.id == sample_id)
        else:
            person.remember = False
        ids = session.scalars(query.returning(VoiceSample.id)).all()
        if sample_id and not ids:
            raise HTTPException(404, "sample_not_found")
        person.revision += 1
        return {"removed": len(ids)}


@router.get("/meetings/{meeting_id}/voice-count")
def voice_count(meeting_id: str, session: Database) -> dict[str, int]:
    return {
        "count": session.scalar(
            select(func.count())
            .select_from(VoiceSample)
            .where(VoiceSample.meeting_id == meeting_id)
        )
        or 0
    }


@router.get("/people/{person_id}")
def activity(
    person_id: str, session: Database, case_id: str | None = None, offset: int = 0
) -> dict[str, Any]:
    person = person_row(session, person_id)
    segment = TranscriptSegment
    speaker = PersonSpeaker.person_id == person_id
    terms = [workspace_key(term) for term in (person.name, *person.aliases)]
    query = (
        select(segment, Meeting.title, PersonSpeaker.person_id)
        .join(Meeting, Meeting.id == segment.meeting_id)
        .outerjoin(PersonSpeaker, PersonSpeaker.speaker_id == segment.speaker_id)
        .where(
            Meeting.status != "archived",
            segment.text != "",
            or_(
                speaker,
                *(func.meethen_workspace_contains(segment.text, term) for term in terms if term),
            ),
        )
    )
    if case_id:
        query = query.join(CaseMeeting, CaseMeeting.meeting_id == Meeting.id).where(
            CaseMeeting.case_id == case_id
        )
    rows = session.execute(
        query.order_by(Meeting.created_at.desc(), Meeting.id, segment.sequence)
        .offset(max(0, offset))
        .limit(101)
    ).all()
    # Account-wide samples have no case scope. Show them only from the workspace directory.
    samples = (
        []
        if case_id
        else [
            {
                "id": sample.id,
                "meeting_id": sample.meeting_id,
                "title": title,
                "segment_id": sample.segment_id,
                "start_ms": sample.start_ms,
                "model": sample.model,
                "preprocessing": sample.preprocessing,
                "dimension": sample.dimension,
            }
            for sample, title in session.execute(
                select(VoiceSample, Meeting.title)
                .outerjoin(Meeting, Meeting.id == VoiceSample.meeting_id)
                .where(VoiceSample.person_id == person_id)
                .order_by(Meeting.created_at.desc(), VoiceSample.start_ms)
            )
        ]
    )
    return {
        "samples": samples,
        "more": len(rows) > 100,
        "passages": [
            {
                "id": row.id,
                "meeting_id": row.meeting_id,
                "title": title,
                "text": row.text,
                "spoken": who == person_id,
            }
            for row, title, who in rows[:100]
        ],
    }
