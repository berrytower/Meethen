"""Import a supplied caption track and optional recording without creating a pipeline job."""

import hashlib
from datetime import UTC, date, datetime, time
from pathlib import Path, PureWindowsPath
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Form, HTTPException, Response, UploadFile
from pydantic import HttpUrl
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .captions import parse_captions
from .config import Settings, get_settings
from .db import begin_write, get_session
from .evidence import config_hash
from .local_storage import MEDIA_EXTENSIONS
from .models import CaptionRecord, Meeting, Speaker, TranscriptSegment, new_id
from .processing_api import import_processing
from .processing_state import Options, register
from .uploads import safe_name, save_upload, upload_target
from .written_records import RecordImported

router = APIRouter(prefix="/caption-records", tags=["Timed captions"])
MAX_CAPTION_BYTES = 4 * 1024 * 1024


def caption_digest(
    captions: str,
    media: str | None,
    title: str,
    meeting_date: date | None,
    source_url: str | None,
    attribution: str | None,
) -> str:
    return config_hash(
        {
            "captions": captions,
            "media": media,
            "title": title,
            "date": meeting_date.isoformat() if meeting_date else None,
            "source_url": source_url,
            "attribution": attribution,
        }
    )


def previous_caption(session: Session, digest: str) -> RecordImported | None:
    meeting = session.scalar(
        select(Meeting).join(Meeting.caption_record).where(CaptionRecord.digest == digest)
    )
    if meeting:
        return RecordImported(
            id=meeting.id, title=meeting.title, status=meeting.status, existing=True
        )
    return None


@router.post("")
async def create_caption_record(
    processing: Options | None = Depends(import_processing),
    captions: UploadFile = File(...),
    media: UploadFile | None = File(default=None),
    title: str | None = Form(default=None, max_length=240),
    meeting_date: date | None = Form(default=None),
    source_url: HttpUrl | None = Form(default=None),
    attribution: str | None = Form(default=None, max_length=1000),
    session: Session = Depends(get_session),
    settings: Settings = Depends(get_settings),
) -> RecordImported:
    filename = PureWindowsPath(captions.filename or "").name
    suffix = Path(filename).suffix.lower()
    if suffix not in {".srt", ".vtt"}:
        raise HTTPException(415, "Choose a WebVTT (.vtt) or SubRip (.srt) caption file")
    if len(filename) > 240 or any(ord(char) < 32 for char in filename):
        raise HTTPException(422, "Invalid caption filename")
    original = await captions.read(MAX_CAPTION_BYTES + 1)
    if len(original) > MAX_CAPTION_BYTES:
        raise HTTPException(413, "Caption files must be 4 MiB or smaller")
    try:
        rows = parse_captions(original, suffix)
    except UnicodeDecodeError as error:
        raise HTTPException(422, "Save the caption file as UTF-8 and try again") from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error

    meeting_id = new_id()
    media_ref: str | None = None
    media_path: Path | None = None
    media_name: str | None = None
    media_hash: str | None = None
    keep_media = False
    try:
        if media is not None:
            media_name = safe_name(media.filename, "recording")
            media_suffix = Path(media_name).suffix.lower()
            if media_suffix not in MEDIA_EXTENSIONS:
                raise HTTPException(415, "Unsupported media format")
            media_ref, media_path = upload_target(settings.data_dir, meeting_id, media_suffix)
            media_hash = await save_upload(media, media_path, settings.max_upload_mb * 1024 * 1024)
            if not media_path.stat().st_size:
                raise HTTPException(422, "The recording is empty")
        title = (title or "").strip() or Path(filename).stem
        url = str(source_url) if source_url else None
        attribution = (attribution or "").strip() or None
        digest = caption_digest(
            hashlib.sha256(original).hexdigest(), media_hash, title, meeting_date, url, attribution
        )
        begin_write(session)
        previous = previous_caption(session, digest)
        if previous:
            return previous
        meeting = Meeting(
            id=meeting_id,
            title=title,
            status="ready",
            speaker_mode="captions",
            created_at=datetime.combine(meeting_date, time(12), UTC)
            if meeting_date
            else datetime.now(UTC),
            media_filename=media_name,
            media_sha256=media_hash,
            media_path=media_ref,
            caption_record=CaptionRecord(
                digest=digest,
                filename=filename,
                original=original,
                meeting_date=meeting_date,
                source_url=url,
                attribution=attribution,
            ),
        )
        session.add(meeting)
        speakers: dict[str, Speaker] = {}
        for sequence, row in enumerate(rows):
            if row.speaker and row.speaker not in speakers:
                speakers[row.speaker] = Speaker(
                    meeting=meeting, label=row.speaker, source="captions"
                )
            session.add(
                TranscriptSegment(
                    meeting=meeting,
                    sequence=sequence,
                    text=row.text,
                    speaker=speakers.get(row.speaker or ""),
                    start_ms=row.start_ms,
                    end_ms=row.end_ms,
                    overlap=row.overlap,
                    evidence={"cue": row.cue, "source_url": url},
                )
            )
        try:
            session.flush()
            register(session, meeting_id, processing)
            session.commit()
        except IntegrityError:
            session.rollback()
            previous = previous_caption(session, digest)
            if previous:
                return previous
            raise
        keep_media = True
        return RecordImported(id=meeting_id, title=title, status="ready", existing=False)
    finally:
        # Each attempt stages media in its own UUID directory. A failed or duplicate
        # attempt only removes its own upload, even with other writers running.
        if media_path is not None and not keep_media and media_path.parent.is_dir():
            media_path.unlink(missing_ok=True)
            media_path.parent.rmdir()


def export_captions(record: CaptionRecord, format_name: str) -> Response:
    suffix = Path(record.filename).suffix.lower()
    if format_name not in {"original", suffix[1:]}:
        raise HTTPException(404, "Download the supplied caption file in its original format")
    return Response(
        record.original,
        media_type="text/vtt" if suffix == ".vtt" else "application/x-subrip",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(record.filename, safe='')}"
        },
    )
