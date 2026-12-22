"""Read-only batch previews. Writes recompute identities under the normal import lock."""

import hashlib
from datetime import date
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, HttpUrl
from sqlalchemy import select
from sqlalchemy.orm import Session

from .caption_records import caption_digest, previous_caption
from .config import Settings, get_settings
from .db import get_session
from .models import Meeting
from .speech_jobs import SPEECH
from .written_records import RecordImport, RecordImported, _import_digest, previous_written

router = APIRouter(prefix="/imports", tags=["Import preview"])
SHA256 = Annotated[str, Field(pattern="^[a-f0-9]{64}$")]


class RecordingIdentity(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["recording"]
    media: SHA256


class CaptionIdentity(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    kind: Literal["captions"]
    captions: SHA256
    media: SHA256 | None = None
    title: str = Field(min_length=1, max_length=240)
    meeting_date: date | None = None
    source_url: HttpUrl | None = None
    attribution: str | None = Field(default=None, max_length=1000)


class Preview(BaseModel):
    digest: str
    existing: RecordImported | None


def previous_recording(session: Session, media: str) -> Meeting | None:
    # Keep the original hash even after the user removes the media.
    return session.scalar(
        select(Meeting)
        .where(Meeting.media_sha256 == media, Meeting.speaker_mode == SPEECH)
        .order_by(Meeting.created_at, Meeting.id)
        .limit(1)
    )


@router.post("/preview")
def preview(
    payload: RecordImport | CaptionIdentity | RecordingIdentity,
    session: Session = Depends(get_session),
) -> Preview:
    if isinstance(payload, RecordingIdentity):
        meeting = previous_recording(session, payload.media)
        return Preview(
            digest=payload.media,
            existing=RecordImported(
                id=meeting.id, title=meeting.title, status=meeting.status, existing=True
            )
            if meeting
            else None,
        )
    if isinstance(payload, CaptionIdentity):
        digest = caption_digest(
            payload.captions,
            payload.media,
            payload.title,
            payload.meeting_date,
            str(payload.source_url) if payload.source_url else None,
            payload.attribution or None,
        )
        return Preview(digest=digest, existing=previous_caption(session, digest))
    digest = _import_digest(payload)
    return Preview(digest=digest, existing=previous_written(session, payload, digest))


@router.post("/digest")
async def digest_stream(request: Request, settings: Settings = Depends(get_settings)) -> str:
    """Stream large media to the local hasher without buffering an entire file in the UI."""
    if request.headers.get("content-type") != "application/octet-stream":
        raise HTTPException(415, "expected_binary")
    digest = hashlib.sha256()
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > settings.max_upload_mb * 1024 * 1024:
            raise HTTPException(413, "Upload exceeds configured size limit")
        digest.update(chunk)
    if not size:
        raise HTTPException(422, "empty_media")
    return digest.hexdigest()
