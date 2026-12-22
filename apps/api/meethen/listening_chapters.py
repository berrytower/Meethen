"""Named entry points into one meeting's retained recording."""

from typing import Annotated

import av
from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response
from pydantic import BaseModel, ConfigDict, StringConstraints
from sqlalchemy import select
from sqlalchemy.orm import Session

from .db import begin_write, get_session
from .models import ListeningChapter, Meeting, new_id
from .uploads import RECORDING_FORMATS

router = APIRouter(
    prefix="/api/v1/meetings/{meeting_id}/listening-chapters", tags=["Listening chapters"]
)
Position = Annotated[int, Path(ge=0, le=2_147_483_647)]


class ChapterWrite(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
    note: Annotated[str, StringConstraints(strip_whitespace=True, max_length=2000)] = ""
    expected_revision: Annotated[str, StringConstraints(min_length=36, max_length=36)] | None


class Chapter(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    start_ms: int
    title: str
    note: str
    revision: str


def _meeting(session: Session, meeting_id: str, *, write: bool = False) -> Meeting:
    meeting = session.get(Meeting, meeting_id, with_for_update=write)
    if meeting is None:
        raise HTTPException(404, "Meeting not found")
    return meeting


def _check_position(meeting: Meeting, ms: int) -> None:
    recording = meeting.recording
    if meeting.speaker_mode == "written" or recording is None:
        raise HTTPException(409, "recording_unavailable")
    duration = meeting.duration_ms
    if duration is None:
        # Caption imports can retain a recording longer than the final subtitle.
        try:
            with (
                recording.open("rb") as source,
                av.open(
                    source, mode="r", options={"format_whitelist": RECORDING_FORMATS}
                ) as container,
            ):
                if not container.streams.audio:
                    raise HTTPException(409, "recording_unavailable")
                if container.duration is not None:
                    duration = (container.duration * 1000 + av.time_base - 1) // av.time_base
        except (OSError, ValueError, av.FFmpegError) as error:
            raise HTTPException(409, "recording_unavailable") from error
    if duration is not None and ms >= duration:
        raise HTTPException(422, "outside_recording")


@router.get("")
def list_chapters(meeting_id: str, session: Session = Depends(get_session)) -> list[Chapter]:
    _meeting(session, meeting_id)
    rows = session.scalars(
        select(ListeningChapter)
        .where(ListeningChapter.meeting_id == meeting_id)
        .order_by(ListeningChapter.start_ms)
    )
    return [Chapter.model_validate(row) for row in rows]


@router.put("/{start_ms}")
def save_chapter(
    meeting_id: str,
    start_ms: Position,
    payload: ChapterWrite,
    session: Session = Depends(get_session),
) -> Chapter:
    with session.begin():
        begin_write(session)
        meeting = _meeting(session, meeting_id, write=True)
        row = session.get(ListeningChapter, (meeting_id, start_ms))
        if row is not None and (row.title, row.note) == (payload.title, payload.note):
            return Chapter.model_validate(row)
        if (row.revision if row else None) != payload.expected_revision:
            raise HTTPException(409, "chapter_changed")
        if row is None:
            _check_position(meeting, start_ms)
            row = ListeningChapter(meeting_id=meeting_id, start_ms=start_ms)
            session.add(row)
        row.title, row.note = payload.title, payload.note
        row.revision = new_id()
        session.flush()
        return Chapter.model_validate(row)


@router.delete("/{start_ms}", status_code=204)
def remove_chapter(
    meeting_id: str,
    start_ms: Position,
    expected_revision: Annotated[str, Query(min_length=36, max_length=36)],
    session: Session = Depends(get_session),
) -> Response:
    with session.begin():
        begin_write(session)
        _meeting(session, meeting_id, write=True)
        row = session.get(ListeningChapter, (meeting_id, start_ms))
        if row is not None:
            if row.revision != expected_revision:
                raise HTTPException(409, "chapter_changed")
            session.delete(row)
    return Response(status_code=204)
