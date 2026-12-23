"""Workspace transcription queue, recording upload and per-meeting controls."""

from __future__ import annotations

from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from .db import begin_write, get_session
from .evidence import config_hash
from .import_preview import previous_recording
from .local_storage import MEDIA_EXTENSIONS
from .models import Meeting, PipelineJob
from .processing_api import import_processing
from .processing_state import Options, register, require_allowed
from .schemas import MeetingCreateResponse, TranscriptScript
from .speech_jobs import SPEECH, SpeechStatus, speech_job
from .speech_options import select_options
from .speech_service import SpeechService, SpeechState
from .uploads import safe_name, save_upload, upload_target
from .workspace_access import require_workspace_origin

router = APIRouter(prefix="/api/v1/workspace/speech", tags=["Local speech"])


def service(request: Request, response: Response) -> SpeechService:
    engine: SpeechService | None = getattr(request.app.state, "speech", None)
    if engine is None:
        raise HTTPException(404, "speech_disabled")
    require_workspace_origin(request, engine.host)
    if request.method != "GET" and request.headers.getlist("x-meethen-speech") != ["1"]:
        raise HTTPException(403, "local_confirmation_required")
    response.headers["Cache-Control"] = "no-store"
    return engine


class StopSpeech(BaseModel):
    model_config = ConfigDict(extra="forbid")
    jobs: list[str]


class RetrySpeech(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    confirmed_attempt: int = Field(ge=0)
    generation: str


@router.get("")
def state(engine: SpeechService = Depends(service)) -> SpeechState:
    return engine.snapshot()


@router.post("/start")
def start(engine: SpeechService = Depends(service)) -> SpeechState:
    if not engine.available():
        raise HTTPException(503, "model_unavailable")
    with engine.control:
        engine.jobs.resume()
        engine.start()
    return engine.snapshot()


@router.post("/stop")
def stop(data: StopSpeech, engine: SpeechService = Depends(service)) -> SpeechState:
    engine.stop(data.jobs)
    return engine.snapshot()


@router.get("/meetings/{meeting_id}")
def progress(meeting_id: str, engine: SpeechService = Depends(service)) -> SpeechStatus:
    rows = engine.jobs.status(meeting_id)
    if not rows:
        raise HTTPException(404, "speech_job_not_found")
    return rows[-1]


@router.get("/jobs/{key}", response_model=MeetingCreateResponse)
def lookup(
    key: UUID,
    engine: SpeechService = Depends(service),
    session: Session = Depends(get_session),
) -> Meeting:
    """Resolve a lost upload acknowledgment without resubmitting the recording."""
    with engine.control:
        return speech_job(session, str(key))[1]


@router.post("/jobs/{key}/cancel")
def cancel(key: str, engine: SpeechService = Depends(service)) -> SpeechState:
    engine.cancel(key)
    return engine.snapshot()


@router.post("/jobs/{key}/retry")
def retry(
    key: str, data: RetrySpeech | None = None, engine: SpeechService = Depends(service)
) -> SpeechState:
    if not engine.available():
        raise HTTPException(503, "model_unavailable")
    with engine.control:
        engine.jobs.retry(
            key, data.confirmed_attempt if data else None, data.generation if data else ""
        )
        engine.start()
    return engine.snapshot()


@router.post("/jobs/{key}/restart")
def restart(
    key: str,
    revision: str = Form(..., min_length=64, max_length=64),
    confirmed_attempt: int = Form(..., ge=0),
    model_id: str = Form(..., min_length=1, max_length=128),
    generation: str = Form(..., min_length=1, max_length=256),
    confirmed: bool = Form(default=False),
    allow_remote: bool = Form(default=False),
    media: UploadFile | None = File(default=None),
    engine: SpeechService = Depends(service),
) -> SpeechState:
    """Explicitly replace a failed transcription, never a committed original."""
    if not engine.available():
        raise HTTPException(503, "model_unavailable")
    if not confirmed:
        raise HTTPException(403, "speech_confirmation_required")
    if media and (not media.size or media.size > engine.settings.max_upload_mb * 1024 * 1024):
        raise HTTPException(413, "invalid_media_size")
    with engine.control:
        engine.jobs.restart(
            key,
            revision,
            confirmed_attempt,
            model_id,
            generation,
            allow_remote,
            media.file if media else None,
        )
        engine.start()
    return engine.snapshot()


def enqueue(
    engine: SpeechService,
    session: Session,
    meeting: Meeting,
    key: str,
    digest: str,
    model_id: str,
    generation: str,
    glossary: list[str],
    speakers: bool,
    confirmed: bool,
    processing: Options | None = None,
    transcript_script: TranscriptScript | None = None,
) -> Meeting:
    with engine.control:
        begin_write(session)
        prior = session.get(PipelineJob, key)
        if prior:
            current = session.get(Meeting, prior.meeting_id)
            if not current or current.speaker_mode != SPEECH or prior.config_hash != digest:
                raise HTTPException(409, "speech_request_changed")
            return current
        assert meeting.media_sha256
        options = select_options(
            model_id, generation, glossary, speakers, confirmed, meeting.language
        )
        options.transcript_script = transcript_script
        if processing:
            require_allowed(processing, options)
        duplicate = previous_recording(session, meeting.media_sha256)
        if duplicate:
            return duplicate
        session.add(meeting)
        session.flush()
        register(session, meeting.id, processing, awaiting_audio=True)
        session.add(
            PipelineJob(
                id=key,
                meeting_id=meeting.id,
                stage="speech_wait",
                config_hash=digest,
                speech_config=options.model_dump(exclude_none=True),
            )
        )
        session.commit()
        return meeting


@router.post("/recordings", status_code=202, response_model=MeetingCreateResponse)
async def record(
    processing: Options | None = Depends(import_processing),
    request_id: UUID = Form(...),
    media: UploadFile = File(...),
    title: str | None = Form(default=None, max_length=240),
    language: Literal["zh", "en", "ja", "auto"] = Form(default="auto"),
    transcript_script: TranscriptScript | None = Form(default=None),
    model_id: str = Form(..., min_length=1, max_length=128),
    generation: str = Form(..., min_length=1, max_length=256),
    glossary: list[str] = Form(default=[], max_length=500),
    speakers: bool = Form(default=False),
    confirmed: bool = Form(default=False),
    engine: SpeechService = Depends(service),
    session: Session = Depends(get_session),
) -> Meeting:
    if not engine.available():
        # A local retry can reuse the ID of an upload whose reply was lost.
        # Keep that request recoverable if it was already committed.
        if session.get(PipelineJob, str(request_id)):
            raise HTTPException(503, "model_unavailable")
        raise HTTPException(503, "speech_upload_rejected")
    name = safe_name(media.filename, "")
    suffix = Path(name).suffix.lower()
    if suffix not in MEDIA_EXTENSIONS:
        raise HTTPException(415, "unsupported_media")
    mid = str(uuid4())
    reference, path = upload_target(engine.settings.data_dir, mid, suffix)
    kept = False
    try:
        media_hash = await save_upload(media, path, engine.settings.max_upload_mb * 1024 * 1024)
        if not path.stat().st_size:
            raise HTTPException(422, "empty_media")
        meeting = Meeting(
            id=mid,
            title=(title or "").strip() or Path(name).stem[:240],
            speaker_mode=SPEECH,
            language=language,
            analysis_provider="transcript",
            media_filename=name if len(name) <= 512 else name[: 512 - len(suffix)] + suffix,
            media_sha256=media_hash,
            media_path=reference,
        )
        digest = config_hash(
            {
                "media": media_hash,
                "title": meeting.title,
                "language": language,
                **({"transcript_script": transcript_script} if transcript_script else {}),
                "model": model_id,
                "generation": generation,
                "glossary": glossary,
                "speakers": speakers,
                "confirmed": confirmed,
                **(
                    {
                        "processing": processing.model_dump(
                            exclude=None if processing.codex_audio else {"codex_audio"}
                        )
                    }
                    if processing
                    else {}
                ),
            }
        )
        registered = await run_in_threadpool(
            enqueue,
            engine,
            session,
            meeting,
            str(request_id),
            digest,
            model_id,
            generation,
            glossary,
            speakers,
            confirmed,
            processing,
            transcript_script,
        )
        kept = registered.id == mid
        if kept:
            engine.start()
        return registered
    finally:
        if not kept:
            path.unlink(missing_ok=True)
            if path.parent.is_dir() and not any(path.parent.iterdir()):
                path.parent.rmdir()
