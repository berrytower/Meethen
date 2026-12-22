from __future__ import annotations

import asyncio
import json
import uuid
from collections.abc import AsyncIterator
from contextlib import ExitStack, suppress
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any, Literal
from urllib.parse import quote

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
    status,
)
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from sqlalchemy import Select, select, tuple_
from sqlalchemy.orm import Session, selectinload

from .action_amendments import router as amendments_router
from .action_followups import router as followups_router
from .action_scope import action_in_case
from .ai.responses import DESTINATION
from .analysis_preview import agent_segments, consent_hash, preview_id
from .caption_records import export_captions
from .caption_records import router as captions_router
from .catalog_search import router as search_router
from .chatgpt_account import local_account, validate_analysis_model
from .config import Settings, get_settings
from .db import SessionLocal, begin_write, get_session
from .deletion import purge_meeting
from .diarization import diarization_status
from .entity_revisions import record_revision
from .entity_revisions import router as revisions_router
from .evidence import config_hash, transcript_texts
from .failure_messages import visible_failure
from .import_preview import router as import_preview_router
from .local_storage import (
    MEDIA_EXTENSIONS,
    TEAMS_EXTENSIONS,
    StorageError,
    available_recording,
    media_file,
)
from .meeting_minutes import meeting_list, read_minutes, revise_minutes
from .models import (
    ActionItem,
    CaseMeeting,
    JobStatus,
    Meeting,
    MeetingStatus,
    PipelineJob,
    TranscriptSegment,
)
from .people import router as people_router
from .people_speakers import router as people_speakers_router
from .processing_api import router as processing_router
from .review_candidates import router as review_candidates_router
from .schemas import (
    AnalysisPreviewOptions,
    MeetingCreateResponse,
    MeetingDetail,
    MeetingListItem,
    MeetingPatch,
    RetryOptions,
    TranscriptScript,
    TranscriptSearchHit,
    TranscriptSegmentOut,
)
from .speech_jobs import SPEECH, SpeechJobs, publishing, visible_stage
from .subscription import ChatGPTAccount
from .system_health import router as health_router
from .transcript_edits import router as transcript_edits_router
from .transcript_query import transcript_hits
from .transcript_windows import router as transcript_windows_router
from .uploads import safe_name as _safe_name
from .uploads import save_upload as _save_upload
from .uploads import upload_target
from .written_records import export_written_record
from .written_records import router as written_router

router = APIRouter(prefix="/api/v1")
router.include_router(amendments_router)
router.include_router(followups_router)
router.include_router(written_router)
router.include_router(captions_router)
router.include_router(import_preview_router)
router.include_router(transcript_windows_router)
router.include_router(review_candidates_router)
router.include_router(processing_router)
router.include_router(transcript_edits_router)
router.include_router(people_router)
router.include_router(people_speakers_router)


def _meeting_query(case_id: str | None = None) -> Select[tuple[Meeting]]:
    # Shared meeting pages must never merge case-specific follow-ups.
    tasks = action_in_case(case_id) if case_id is not None else ActionItem.case_id.is_(None)
    return meeting_list().options(
        selectinload(Meeting.speakers),
        selectinload(Meeting.sections),
        selectinload(Meeting.keywords),
        selectinload(Meeting.decisions),
        selectinload(Meeting.action_items.and_(tasks)),
        selectinload(Meeting.written_record),
        selectinload(Meeting.caption_record),
    )


def _get_meeting(session: Session, meeting_id: str, case_id: str | None = None) -> Meeting:
    query = _meeting_query(case_id).where(Meeting.id == meeting_id)
    if case_id is not None:
        query = query.join(CaseMeeting).where(CaseMeeting.case_id == case_id)
    meeting = session.scalar(query)
    if meeting is None:
        raise HTTPException(status_code=404, detail="Meeting not found")
    return meeting


def _upload_absent(session: Session, meeting_id: str) -> bool:
    """A failed commit acknowledgement does not prove the upload rolled back."""
    try:
        session.rollback()
        with Session(session.get_bind()) as check:
            return check.get(Meeting, meeting_id) is None
    except Exception:
        # Keep the files if the database cannot confirm the outcome.
        return False


def _remove_empty_directory(folder: Path) -> None:
    with suppress(OSError):
        folder.rmdir()


@router.post(
    "/meetings",
    response_model=MeetingCreateResponse,
    status_code=status.HTTP_202_ACCEPTED,
)
async def create_meeting(
    request: Request,
    media: UploadFile = File(...),
    teams_transcript: UploadFile | None = File(default=None),
    title: str | None = Form(default=None),
    language: str = Form(default="auto"),
    transcript_script: TranscriptScript | None = Form(default=None),
    speaker_mode: str = Form(default="none"),
    analysis_provider: Literal["local", "codex", "transcript"] = Form(default="local"),
    analysis_model: str | None = Form(default=None, min_length=1, max_length=256),
    glossary: str = Form(default="[]"),
    session: Session = Depends(get_session),
    settings: Settings = Depends(get_settings),
) -> Meeting:
    media_name = _safe_name(media.filename, "meeting.wav")
    suffix = Path(media_name).suffix.lower()
    if suffix not in MEDIA_EXTENSIONS:
        raise HTTPException(status_code=415, detail="Unsupported media format")
    if speaker_mode not in {"none", "teams", "pyannote"}:
        raise HTTPException(status_code=422, detail="speaker_mode must be none, teams, or pyannote")
    has_teams_file = bool(teams_transcript is not None and teams_transcript.filename)
    if (
        speaker_mode == "pyannote"
        and not has_teams_file
        and not diarization_status(settings)["configured"]
    ):
        raise HTTPException(
            status_code=422,
            detail="Speaker identification is not configured. Complete scripts/configure-speakers.ps1 before uploading with this option.",
        )
    if speaker_mode == "teams" and not has_teams_file:
        raise HTTPException(
            status_code=422, detail="Teams speaker mode requires a VTT or DOCX file"
        )
    try:
        terms = json.loads(glossary)
        if not isinstance(terms, list) or not all(isinstance(term, str) for term in terms):
            raise ValueError
        terms = [term.strip() for term in terms if term.strip()][:100]
    except (json.JSONDecodeError, ValueError) as error:
        raise HTTPException(
            status_code=422, detail="glossary must be a JSON string array"
        ) from error

    if analysis_provider == "codex":
        raise HTTPException(409, "請先只轉錄。完成後在會議頁預覽並確認送往 OpenAI 的內容。")
    subscription_client, analysis_model = await validate_analysis_model(
        request, analysis_provider, analysis_model
    )
    meeting_id = str(uuid.uuid4())
    media_ref, media_path = upload_target(settings.data_dir, meeting_id, suffix)
    teams_ref = None
    teams_path = None
    if has_teams_file and teams_transcript is not None:
        teams_name = _safe_name(teams_transcript.filename, "teams.vtt")
        teams_suffix = Path(teams_name).suffix.lower()
        if teams_suffix not in TEAMS_EXTENSIONS:
            raise HTTPException(status_code=415, detail="Teams transcript must be VTT or DOCX")
        teams_ref, teams_path = upload_target(
            settings.data_dir, meeting_id, teams_suffix, teams=True
        )
        speaker_mode = "teams"
    with ExitStack() as cleanup:
        try:
            media_path.parent.mkdir(parents=True)
        except FileExistsError:
            pass
        else:
            cleanup.callback(_remove_empty_directory, media_path.parent)
        media_hash = await _save_upload(media, media_path, settings.max_upload_mb * 1024 * 1024)
        cleanup.callback(media_path.unlink, missing_ok=True)
        if teams_path is not None and teams_transcript is not None:
            await _save_upload(teams_transcript, teams_path, 50 * 1024 * 1024)
            cleanup.callback(teams_path.unlink, missing_ok=True)

        meeting = Meeting(
            id=meeting_id,
            title=(title or Path(media_name).stem).strip()[:240],
            language=language.strip()[:24] or "auto",
            speaker_mode=speaker_mode,
            analysis_provider=analysis_provider,
            analysis_model=analysis_model,
            media_filename=media_name,
            media_path=media_ref,
            media_sha256=media_hash,
            teams_path=teams_ref,
            glossary=terms,
        )
        job_config = {
            "media_sha256": media_hash,
            "language": meeting.language,
            "speaker_mode": speaker_mode,
            "glossary": terms,
            "asr_model": settings.asr_model,
            "agent_model": meeting.agent_model_name(settings.agent_model),
        }
        if transcript_script:
            job_config["transcript_script"] = transcript_script
        session.add(meeting)
        session.add(
            PipelineJob(
                meeting_id=meeting_id,
                speech_config={"transcript_script": transcript_script}
                if transcript_script
                else None,
                config_hash=config_hash(job_config),
                subscription_client=subscription_client,
            )
        )
        try:
            session.commit()
        except BaseException:
            if not _upload_absent(session, meeting_id):
                cleanup.pop_all()
            raise
        cleanup.pop_all()
    session.refresh(meeting)
    return meeting


@router.get("/meetings", response_model=list[MeetingListItem])
def list_meetings(
    query: str | None = None,
    meeting_status: str | None = Query(default=None, alias="status"),
    include_archived: bool = False,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    session: Session = Depends(get_session),
) -> list[Meeting]:
    statement = meeting_list()
    if not include_archived:
        statement = statement.where(Meeting.status != MeetingStatus.ARCHIVED.value)
    if meeting_status:
        statement = statement.where(Meeting.status == meeting_status)
    if query:
        statement = statement.where(Meeting.title.ilike(f"%{query.strip()}%"))
    return list(
        session.scalars(
            statement.order_by(Meeting.created_at.desc(), Meeting.title, Meeting.id)
            .offset(offset)
            .limit(limit)
        )
    )


@router.get("/meetings/{meeting_id}", response_model=MeetingDetail)
def get_meeting_detail(
    meeting_id: str, session: Session = Depends(get_session), case_id: str | None = None
) -> Meeting:
    return _get_meeting(session, meeting_id, case_id)


router.get("/meetings/{meeting_id}/minutes")(read_minutes)
router.post("/meetings/{meeting_id}/minutes")(revise_minutes)


@router.patch("/meetings/{meeting_id}", response_model=MeetingDetail)
def patch_meeting(
    meeting_id: str,
    payload: MeetingPatch,
    session: Session = Depends(get_session),
    case_id: str | None = None,
) -> Meeting:
    begin_write(session)
    meeting = _get_meeting(session, meeting_id, case_id)
    changes = {
        key: value
        for key, value in payload.model_dump(
            exclude_unset=True, exclude={"expected_summary"}
        ).items()
        if value is not None
    }
    if "summary" in changes:
        if meeting.status == MeetingStatus.ARCHIVED:
            raise HTTPException(409, "meeting_archived")
        if (
            "expected_summary" in payload.model_fields_set
            and meeting.summary != payload.expected_summary
        ):
            raise HTTPException(409, "summary_conflict")
        record_revision(
            session,
            "meeting_summary",
            meeting.id,
            {"summary": meeting.summary},
            {"summary": changes["summary"]},
        )
    for key, value in changes.items():
        setattr(meeting, key, value)
    session.commit()
    return _get_meeting(session, meeting_id, case_id)


@router.delete("/meetings/{meeting_id}", response_model=MeetingDetail)
def archive_meeting(meeting_id: str, session: Session = Depends(get_session)) -> Meeting:
    begin_write(session)
    meeting = _get_meeting(session, meeting_id)
    if meeting.speaker_mode == SPEECH and meeting.status in {"queued", "transcribing"}:
        raise HTTPException(409, "cancel_transcription_first")
    meeting.status = MeetingStatus.ARCHIVED.value
    session.commit()
    return _get_meeting(session, meeting_id)


@router.delete(
    "/meetings/{meeting_id}/permanent",
    status_code=204,
    responses={202: {"description": "File cleanup pending"}},
)
def permanently_delete_meeting(
    meeting_id: str,
    delete_related: bool = False,
    remove_voice: bool = False,
    voice_count: int | None = Query(default=None, ge=0),
    session: Session = Depends(get_session),
    settings: Settings = Depends(get_settings),
) -> Response:
    if purge_meeting(
        session,
        meeting_id,
        settings,
        delete_related=delete_related,
        remove_voice=remove_voice,
        voice_count=voice_count,
    ):
        return Response(status_code=204)
    return JSONResponse({"cleanup_pending": True}, status_code=202)


@router.post("/meetings/{meeting_id}/analysis-preview")
def analysis_preview(
    meeting_id: str,
    options: AnalysisPreviewOptions,
    session: Session = Depends(get_session),
    account: ChatGPTAccount = Depends(local_account),
) -> dict[str, Any]:
    meeting = session.get(Meeting, meeting_id)
    if meeting is None:
        raise HTTPException(404, "Meeting not found")
    if not meeting.transcript_available or meeting.speaker_mode in {"written", "captions"}:
        raise HTTPException(409, "請先完成錄音轉錄，再預覽分析內容。")
    state = account.status()
    if state.status != "connected" or not state.account_id:
        raise HTTPException(409, "請先連接 ChatGPT 帳號。")
    segments = agent_segments(session, meeting_id)
    if not segments:
        raise HTTPException(409, "逐字稿沒有可分析的段落。")
    digest = consent_hash(meeting, state.account_id, options.analysis_model, segments)
    return {
        "preview_id": preview_id(session, meeting_id, digest),
        "destination": DESTINATION,
        "account_email": state.email,
        "model": options.analysis_model,
        "segments": segments,
    }


@router.post("/meetings/{meeting_id}/retry", response_model=MeetingCreateResponse)
async def retry_meeting(
    meeting_id: str,
    request: Request,
    options: RetryOptions | None = None,
    session: Session = Depends(get_session),
    settings: Settings = Depends(get_settings),
) -> Meeting:
    # Close the read transaction before contacting the account's model catalog.
    with SessionLocal() as lookup:
        previous = lookup.execute(
            select(Meeting.analysis_provider, Meeting.analysis_model, Meeting.speaker_mode).where(
                Meeting.id == meeting_id
            )
        ).one_or_none()
    if previous is None:
        raise HTTPException(404, "Meeting not found")
    if previous.speaker_mode == "captions":
        raise HTTPException(409, "Imported captions retain the supplied transcript")
    if previous.speaker_mode == "written":
        raise HTTPException(409, "This written record has no recording to process")
    provider = (options.analysis_provider if options else None) or previous.analysis_provider
    model = previous.analysis_model if provider == previous.analysis_provider else None
    if options and "analysis_model" in options.model_fields_set:
        model = options.analysis_model
    confirmed = options.confirmed_preview if options else None
    if provider == "codex" and (not confirmed or not model):
        raise HTTPException(409, "外部分析需要先預覽並確認完整逐字稿。")
    if provider != "codex" and confirmed:
        raise HTTPException(409, "分析服務已變更，請重新選擇。")
    subscription_client, model = await validate_analysis_model(request, provider, model)
    # Serialize the active-job check and insertion, including simultaneous retry clicks.
    begin_write(session)
    meeting = _get_meeting(session, meeting_id)
    if not meeting.media_path and not meeting.transcript_available:
        raise HTTPException(
            status_code=409, detail="Neither a transcript nor source media is available"
        )
    running = session.scalar(
        select(PipelineJob.id).where(
            PipelineJob.meeting_id == meeting.id,
            PipelineJob.status.in_([JobStatus.QUEUED.value, JobStatus.RUNNING.value]),
        )
    )
    if running:
        raise HTTPException(status_code=409, detail="Meeting already has an active job")
    if (meeting.analysis_provider, meeting.analysis_model) != (
        previous.analysis_provider,
        previous.analysis_model,
    ):
        raise HTTPException(409, "Analysis settings changed. Refresh the meeting and try again.")
    digest = None
    if provider == "transcript" and meeting.transcript_available:
        raise HTTPException(409, "逐字稿已完成，可直接閱讀或選擇分析服務。")
    if provider == "codex":
        if not meeting.transcript_available or not subscription_client or not model:
            raise HTTPException(409, "請先完成轉錄，再預覽並確認分析內容。")
        segments = agent_segments(session, meeting.id)
        digest = consent_hash(meeting, subscription_client, model, segments)
        if not segments or preview_id(session, meeting.id, digest) != confirmed:
            raise HTTPException(409, "逐字稿、帳號、模型或工作狀態已變更。請重新預覽。")
    speech_config = session.scalar(
        select(PipelineJob.speech_config)
        .where(PipelineJob.meeting_id == meeting.id)
        .order_by(PipelineJob.created_at.desc(), PipelineJob.id.desc())
        .limit(1)
    )
    meeting.analysis_provider = provider
    meeting.analysis_model = model
    meeting.status = MeetingStatus.QUEUED.value
    meeting.error_code = None
    meeting.error_message = None
    session.add(
        PipelineJob(
            meeting_id=meeting.id,
            subscription_client=subscription_client,
            analysis_consent_sha256=digest,
            speech_config=speech_config,
            config_hash=config_hash(
                {
                    "media_sha256": meeting.media_sha256,
                    "language": meeting.language,
                    **(speech_config or {}),
                    "speaker_mode": meeting.speaker_mode,
                    "asr_model": settings.asr_model,
                    "agent_model": meeting.agent_model_name(settings.agent_model),
                }
            ),
        )
    )
    session.commit()
    return meeting


@router.get("/meetings/{meeting_id}/transcript", response_model=list[TranscriptSegmentOut])
def get_transcript(
    meeting_id: str,
    limit: int = Query(default=500, ge=1, le=2000),
    offset: int = Query(default=0, ge=0),
    ids: Annotated[list[str] | None, Query(max_length=100)] = None,
    session: Session = Depends(get_session),
) -> list[TranscriptSegment]:
    if session.scalar(select(Meeting.id).where(Meeting.id == meeting_id)) is None:
        raise HTTPException(404, "Meeting not found")
    rows = select(TranscriptSegment).where(
        TranscriptSegment.meeting_id == meeting_id, TranscriptSegment.text != ""
    )
    if ids is not None:
        rows = rows.where(TranscriptSegment.id.in_(ids))
    return list(
        session.scalars(
            rows.options(selectinload(TranscriptSegment.speaker))
            .order_by(TranscriptSegment.sequence, TranscriptSegment.id)
            .offset(offset)
            .limit(limit)
        )
    )


@router.get("/meetings/{meeting_id}/transcript/{segment_id}/context")
def passage_context(
    meeting_id: str,
    segment_id: str,
    session: Session = Depends(get_session),
) -> dict[str, list[TranscriptSearchHit]]:
    focus = session.execute(
        select(TranscriptSegment.sequence, TranscriptSegment.id).where(
            TranscriptSegment.meeting_id == meeting_id,
            TranscriptSegment.id == segment_id,
            TranscriptSegment.text != "",
        )
    ).one_or_none()
    if focus is None:
        raise HTTPException(404, "Passage not found")
    key = tuple_(TranscriptSegment.sequence, TranscriptSegment.id)
    position = (focus.sequence, focus.id)
    base = transcript_hits().where(
        TranscriptSegment.meeting_id == meeting_id, TranscriptSegment.text != ""
    )
    before = session.execute(
        base.where(key < position)
        .order_by(TranscriptSegment.sequence.desc(), TranscriptSegment.id.desc())
        .limit(2)
    ).all()
    after = session.execute(
        base.where(key > position)
        .order_by(TranscriptSegment.sequence, TranscriptSegment.id)
        .limit(3)
    ).all()
    return {
        "before": [TranscriptSearchHit.model_validate(row) for row in reversed(before)],
        "after": [TranscriptSearchHit.model_validate(row) for row in after],
    }


@router.get("/meetings/{meeting_id}/media")
def get_media(
    meeting_id: str,
    session: Session = Depends(get_session),
    settings: Settings = Depends(get_settings),
) -> FileResponse:
    meeting = session.execute(
        select(Meeting.media_path, Meeting.media_filename, Meeting.media_deleted_at).where(
            Meeting.id == meeting_id
        )
    ).one_or_none()
    if meeting is None:
        raise HTTPException(404, "Meeting not found")
    path = available_recording(settings.data_dir, meeting_id, meeting.media_path)
    if path is None or meeting.media_deleted_at is not None:
        raise HTTPException(status_code=404, detail="Original media has been deleted")
    return FileResponse(path, filename=meeting.media_filename)


@router.delete("/meetings/{meeting_id}/media", status_code=204)
def delete_media(
    meeting_id: str,
    session: Session = Depends(get_session),
    settings: Settings = Depends(get_settings),
) -> None:
    begin_write(session)
    meeting = _get_meeting(session, meeting_id)
    if meeting.status not in {MeetingStatus.READY.value, MeetingStatus.FAILED.value}:
        raise HTTPException(status_code=409, detail="Media can only be removed after processing")
    if meeting.speaker_mode == SPEECH:
        SpeechJobs(settings).remove_recording(session, meeting)
        return
    if meeting.media_path is not None:
        try:
            path = media_file(settings.data_dir, meeting.id, meeting.media_path, missing_ok=True)
            path.unlink(missing_ok=True)
        except (StorageError, OSError) as error:
            raise HTTPException(409, "recording_unavailable") from error
    meeting.media_path = None
    meeting.media_deleted_at = datetime.now(UTC)
    session.commit()


@router.get("/meetings/{meeting_id}/exports/{format_name}")
def export_transcript(
    meeting_id: str,
    format_name: str,
    session: Session = Depends(get_session),
    settings: Settings = Depends(get_settings),
) -> Response:
    meeting = _get_meeting(session, meeting_id)
    if meeting.caption_record:
        return export_captions(meeting.caption_record, format_name)
    if meeting.written_record:
        if format_name != "md":
            raise HTTPException(404, "This written record is available as Markdown")
        return export_written_record(meeting)
    if meeting.speaker_mode != SPEECH:
        names = {
            "md": "transcript.md",
            "srt": "transcript.srt",
            "vtt": "transcript.vtt",
            "json": "analysis/meeting-record.json",
        }
        if format_name not in names:
            raise HTTPException(status_code=404, detail="Unknown export format")
        path = settings.runs_dir / meeting.id / names[format_name]
        # Alignment can render files before the transcript transaction commits.
        # A restored backup may contain only its original file, with no duration.
        restored = meeting.status in {MeetingStatus.FAILED, MeetingStatus.ARCHIVED} and (
            meeting.error_code == "RecoveryReview"
        )
        if not meeting.transcript_available and not restored:
            raise HTTPException(404, "Export is not ready")
        if path.is_file() and path.stat().st_size:
            return FileResponse(
                path, filename=f"{_safe_name(meeting.title, 'meeting')}.{format_name}"
            )

    # Older recordings can have a full transcript without the rendered files.
    # Keep original exports when present. Never reconstruct an analysis or a partial draft.
    types = {"md": "text/markdown", "srt": "application/x-subrip", "vtt": "text/vtt"}
    if format_name not in types or not meeting.transcript_available or not meeting.segments:
        raise HTTPException(404, "Export is not ready")
    rows = (
        {
            "speaker": (row.speaker.display_name or row.speaker.label)
            if row.speaker
            else "未辨識講者",
            "text": row.text,
            "start": row.start_ms / 1000,
            "end": row.end_ms / 1000,
        }
        for row in meeting.segments
    )
    filename = quote(_safe_name(meeting.title, "meeting"), safe="")
    return Response(
        transcript_texts(meeting.title, rows)[format_name],
        media_type=types[format_name],
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{filename}.{format_name}"},
    )


@router.get("/meetings/{meeting_id}/events")
async def meeting_events(meeting_id: str) -> StreamingResponse:
    async def stream() -> AsyncIterator[str]:
        last = ""
        rechecked = False
        for _ in range(1_800):
            # Wait until the worker finishes clearing the draft checkpoint.
            if publishing(meeting_id):
                await asyncio.sleep(0.2)
                continue
            with SessionLocal() as session:
                # Read both sides in one snapshot even if a retry or completion
                # commits concurrently with this poll.
                row = session.execute(
                    select(Meeting, PipelineJob)
                    .outerjoin(PipelineJob, PipelineJob.meeting_id == Meeting.id)
                    .where(Meeting.id == meeting_id)
                    .order_by(PipelineJob.created_at.desc(), PipelineJob.id.desc())
                    .limit(1)
                ).first()
                if row is None:
                    yield 'event: error\ndata: {"detail":"Meeting not found"}\n\n'
                    return
                meeting, job = row
                # The worker may have started during this query. Re-read once
                # when idle, so stale cleanup after an interruption never hangs.
                if job and job.stage == "speech_checkpoint" and not rechecked:
                    rechecked = True
                    continue
                rechecked = False
                payload = json.dumps(
                    {
                        "status": meeting.status,
                        "stage": visible_stage(job, meeting) if job else meeting.status,
                        "progress": job.progress if job else 0,
                        "error": visible_failure(meeting.error_code, meeting.error_message)[1],
                    },
                    ensure_ascii=False,
                )
            if payload != last:
                yield f"event: progress\ndata: {payload}\n\n"
                last = payload
            if meeting.status in {"ready", "failed", "archived"}:
                return
            await asyncio.sleep(1)

    return StreamingResponse(stream(), media_type="text/event-stream")


router.include_router(revisions_router)
router.include_router(search_router)
router.include_router(health_router)
