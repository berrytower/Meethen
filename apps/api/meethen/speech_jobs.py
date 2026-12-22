"""Durable speech-only work in the personal workspace, isolated from AI analysis."""

from __future__ import annotations

import threading
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, BinaryIO

import structlog
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import select
from sqlalchemy.orm import Session

from .config import Settings
from .db import SessionLocal, begin_write
from .deletion import retry_locked
from .evidence import (
    SAMPLE_RATE,
    finalize_transcript,
    sha256_file,
    write_json_atomic,
)
from .failure_messages import failure
from .local_storage import StorageError, check_meeting_id, local_path, media_file, regular_file
from .models import Meeting, PipelineJob
from .processing_state import check_scope, ready, restricted, transcription_only
from .speech_options import SpeechOptions, select_options
from .speech_restart import RestartPlan, discard_uncommitted_source, restart_plan, verify_source
from .transcript_store import stage_transcript

ACTIVE = ("queued", "running")
SPEECH = "whisper"  # Persisted meeting type, independent of the transcription model.
CLEANUP = ("speech_checkpoint", "speech_remove")

# Only the workspace holding the worker slot publishes originals. Track the
# short gap between committing the original and clearing the draft checkpoint.
# Unlike a persisted cleanup intent, this marker cannot survive a crash.
_publishing: set[str] = set()


def publishing(meeting_id: str) -> bool:
    return meeting_id in _publishing


class Passage(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    start_ms: int = Field(ge=0)
    end_ms: int = Field(gt=0)
    text: str = Field(min_length=1, max_length=12000)
    speaker: str | None = Field(default=None, min_length=1, max_length=120)
    part_id: str | None = None
    detected_language: str | None = Field(default=None, max_length=32)
    estimated: bool = False


class Partial(BaseModel):
    """Never part of the searchable transcript, citations, history, backup or AI inputs."""

    key: str
    samples: int = Field(default=0, ge=0)
    total_ms: int | None = None
    rows: list[Passage] = Field(default_factory=list)
    originals: dict[str, str] = Field(default_factory=dict)

    @property
    def elapsed_ms(self) -> int:
        return self.samples * 1000 // SAMPLE_RATE


@dataclass
class Claimed:
    id: str
    meeting_id: str
    attempt: int
    path: Path
    digest: str
    language: str
    partial: Partial
    options: SpeechOptions

    @property
    def samples(self) -> int:
        return self.partial.samples


class SpeechStatus(BaseModel):
    id: str
    meeting_id: str
    title: str
    stage: str
    progress: float
    can_retry: bool
    reason: str | None
    elapsed_ms: int | None = None
    total_ms: int | None = None
    rows: list[Passage] | None = None
    options: SpeechOptions | None = None
    language: str
    attempt: int
    restart: RestartPlan | None = None


def speech_job(session: Session, key: str) -> tuple[PipelineJob, Meeting]:
    job = session.get(PipelineJob, key)
    meeting = session.get(Meeting, job.meeting_id) if job else None
    if not job or not meeting or meeting.speaker_mode != SPEECH or meeting.status == "archived":
        raise HTTPException(404, "speech_job_not_found")
    return job, meeting


def active_jobs(session: Session) -> list[tuple[PipelineJob, Meeting]]:
    return list(
        session.execute(
            select(PipelineJob, Meeting)
            .join(Meeting)
            .where(
                Meeting.speaker_mode == SPEECH,
                Meeting.status != "archived",
                PipelineJob.status.in_(ACTIVE),
            )
            .order_by(PipelineJob.created_at)
        ).tuples()
    )


def owned(session: Session, task: Claimed) -> tuple[PipelineJob, Meeting] | None:
    job = session.get(PipelineJob, task.id)
    if not job or job.attempts != task.attempt or job.status != "running":
        return None
    meeting = session.get(Meeting, task.meeting_id)
    if not meeting or meeting.status != "transcribing" or meeting.speaker_mode != SPEECH:
        return None
    return job, meeting


def mark_failed(job: PipelineJob, meeting: Meeting, code: str) -> None:
    meeting.error_code, meeting.error_message = failure(code)
    meeting.status = job.status = "failed"
    job.stage = "speech_cancelled" if code == "speech_cancelled" else "speech_failed"
    job.error_message = meeting.error_message
    job.finished_at = datetime.now(UTC)


def saved_options(job: PipelineJob) -> SpeechOptions | None:
    try:
        return SpeechOptions.model_validate(job.speech_config)
    except ValidationError:
        return None


def checkpoint_key(job: PipelineJob) -> str:
    # Retain the upload digest for idempotency. Each confirmed restart owns a
    # distinct checkpoint, even after a crash before unlinking the old file.
    snapshot = job.speech_config
    if isinstance(snapshot, dict) and isinstance(snapshot.get("restart_id"), str):
        return str(snapshot["restart_id"])
    return job.config_hash


def interrupted_reason(job: PipelineJob, *, user_pause: bool = False) -> str | None:
    """A paused or interrupted job may only resume with its original binding."""
    options = saved_options(job)
    if job.stage == "speech_sent":
        # Only an explicit pause of our own local inference can discard the
        # in-flight reply and recompute that part from the previous checkpoint.
        if (
            user_pause
            and options
            and options.bound
            and options.source == "managed"
            and not options.remote
        ):
            return None
        return "speech_unknown"
    if not options or not options.bound:
        return "speech_model_changed"
    return "speech_confirmation_required" if options.remote else None


def visible_stage(job: PipelineJob, meeting: Meeting) -> str:
    """Expose the same transcription result while internal file cleanup is pending."""
    if meeting.speaker_mode != SPEECH:
        return job.stage
    if job.stage == "speech_sent":
        return "speech_decode"
    if job.stage in CLEANUP:
        if job.stage == "speech_checkpoint" and publishing(meeting.id):
            return "speech_finishing"
        if meeting.error_code == "speech_cancel_pending":
            return "speech_cancelled"
        return "speech_complete" if job.status == "complete" else "speech_failed"
    return job.stage if job.stage.startswith("speech_") else "speech_failed"


class SpeechJobs:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._files = threading.Lock()

    def checkpoint(self, mid: str) -> Path:
        check_meeting_id(mid)
        return local_path(self.settings.runs_dir / mid / "speech.partial.json")

    def read(self, job: PipelineJob) -> Partial:
        path = self.checkpoint(job.meeting_id)
        if path.exists():
            try:
                with self._files:
                    raw = regular_file(path).read_bytes()
                state = Partial.model_validate_json(raw)
                if state.key == checkpoint_key(job):
                    return state
            except (OSError, StorageError, ValidationError):
                pass
        return Partial(key=checkpoint_key(job))

    def update_checkpoint(self, mid: str, state: Partial | None = None) -> None:
        # Windows may hold a short-lived file handle open after a poll. Retry
        # only the local atomic replace, never submit audio for recognition again.
        path = self.checkpoint(mid)
        with self._files:
            if state is None:
                retry_locked(lambda: path.unlink(missing_ok=True))
            else:
                retry_locked(lambda: write_json_atomic(path, state.model_dump()))

    def status(self, mid: str | None = None) -> list[SpeechStatus]:
        with SessionLocal() as session:
            query = (
                select(PipelineJob, Meeting)
                .join(Meeting)
                .where(
                    Meeting.speaker_mode == SPEECH,
                    Meeting.status != "archived",
                )
            )
            if mid is None:
                query = query.where(
                    PipelineJob.status.in_(ACTIVE) | (PipelineJob.stage == "speech_checkpoint")
                )
            else:
                query = query.where(Meeting.id == mid)
            results = []
            for job, meeting in session.execute(query.order_by(PipelineJob.created_at)):
                stage = visible_stage(job, meeting)
                if mid is None and job.status not in ACTIVE and stage != "speech_finishing":
                    continue
                options = saved_options(job)
                can_retry = (
                    job.status == "failed"
                    and job.stage != "speech_remove"
                    and meeting.media_available
                    and not meeting.transcript_available
                )
                reason = failure(meeting.error_code)[0] if meeting.error_code else None
                if can_retry and (not options or not options.bound):
                    can_retry = False
                    if reason != "speech_unknown":
                        reason = "speech_model_changed"
                if can_retry and options and options.remote and restricted(session, {meeting.id}):
                    can_retry = False
                    reason = "local_model_required"
                # A failed job may still have a usable checkpoint. Expose its
                # position for retry without returning the unfinished transcript.
                restart = restart_plan(session, job, meeting) if mid else None
                resume = restart is not None or (can_retry and job.stage == "speech_failed")
                partial = self.read(job) if mid and (job.status in ACTIVE or resume) else None
                results.append(
                    SpeechStatus(
                        id=job.id,
                        attempt=job.attempts,
                        language=meeting.language,
                        options=options,
                        meeting_id=meeting.id,
                        title=meeting.title,
                        stage=stage,
                        progress=0.99 if stage == "speech_finishing" else job.progress,
                        reason=reason,
                        can_retry=can_retry,
                        restart=restart,
                        elapsed_ms=partial.elapsed_ms if partial else meeting.duration_ms,
                        total_ms=partial.total_ms if partial else meeting.duration_ms,
                        rows=partial.rows if partial and job.status in ACTIVE else None,
                    )
                )
            return results

    def claim(self) -> Claimed | None:
        with SessionLocal() as session:
            begin_write(session)
            for job, meeting in active_jobs(session):
                if job.stage == "speech_paused" or meeting.transcript_available:
                    continue
                if job.stage == "speech_sent":
                    mark_failed(job, meeting, "speech_unknown")
                    continue
                options = saved_options(job)
                if not options or not options.bound:
                    mark_failed(job, meeting, "speech_model_changed")
                    continue
                if options.remote and restricted(session, {meeting.id}):
                    mark_failed(job, meeting, "local_model_required")
                    continue
                try:
                    path = media_file(self.settings.data_dir, meeting.id, meeting.media_path or "")
                    partial = self.read(job)
                except (StorageError, OSError):
                    mark_failed(job, meeting, "storage_error")
                    continue
                job.status, job.stage = "running", "speech_decode"
                job.started_at = datetime.now(UTC)
                job.attempts += 1
                meeting.status = "transcribing"
                session.commit()
                return Claimed(
                    job.id,
                    meeting.id,
                    job.attempts,
                    path,
                    meeting.media_sha256 or "",
                    meeting.language,
                    partial,
                    options,
                )
            session.commit()
            return None

    def before_request(self, task: Claimed) -> bool:
        """A crash between sending and committing a complete reply must not replay audio."""
        with SessionLocal() as session:
            begin_write(session)
            pair = owned(session, task)
            if not pair or pair[0].stage != "speech_decode":
                return False
            job, meeting = pair
            if task.options.remote and restricted(session, {meeting.id}):
                mark_failed(job, meeting, "local_model_required")
                session.commit()
                return False
            if (
                meeting.media_sha256 != task.digest
                or not meeting.media_available
                or meeting.language != task.language
                or checkpoint_key(job) != task.partial.key
                or job.speech_config != task.options.model_dump(exclude_none=True)
            ):
                mark_failed(job, meeting, "recording_changed")
                session.commit()
                return False
            job.stage = "speech_sent"
            session.commit()
            return True

    def chunk(
        self, task: Claimed, samples: int, total_ms: int | None, rows: list[dict[str, Any]]
    ) -> bool:
        state = task.partial
        if samples <= state.samples:
            raise ValueError("unexpected_clock")
        before = state.elapsed_ms
        end = samples * 1000 // SAMPLE_RATE
        additions: list[Passage] = []
        normalized = finalize_transcript(rows, task.language, task.options.transcript_script)
        for source, raw in zip(rows, normalized, strict=True):
            row = Passage.model_validate(raw)
            if source["text"] != row.text:
                state.originals[str(len(state.rows) + len(additions))] = source["text"]
            if not before <= row.start_ms < row.end_ms <= end:
                raise ValueError("unexpected_timestamp")
            additions.append(row)
            before = row.end_ms
        state.samples = samples
        state.total_ms = total_ms
        state.rows.extend(additions)
        with SessionLocal() as session:
            begin_write(session)
            pair = owned(session, task)
            if not pair:
                return False
            job, _ = pair
            self.update_checkpoint(task.meeting_id, state)
            job.stage = "speech_decode"
            job.progress = min(0.99, end / total_ms) if total_ms and total_ms > 0 else 0
            session.commit()
            return True

    def finish(self, task: Claimed, samples: int) -> bool:
        _publishing.add(task.meeting_id)
        try:
            return self._publish(task, samples)
        finally:
            _publishing.discard(task.meeting_id)

    def _publish(self, task: Claimed, samples: int) -> bool:
        with SessionLocal() as session:
            begin_write(session)
            pair = owned(session, task)
            if not pair:
                return False
            job, meeting = pair
            if samples != task.samples or samples <= 0 or meeting.transcript_available:
                raise ValueError("incomplete_transcript")
            rows = [
                {
                    "text": row.text,
                    "sequence": i,
                    "start": row.start_ms / 1000,
                    "end": row.end_ms / 1000,
                    "speaker": row.speaker or "未辨識講者",
                    "evidence": {
                        "engine": task.options.id,
                        "language": task.language,
                        **(
                            {"detected_language": row.detected_language}
                            if row.detected_language
                            else {}
                        ),
                        **(
                            {"recognized_text": task.partial.originals[str(i)]}
                            if str(i) in task.partial.originals
                            else {}
                        ),
                        **(
                            {"transcript_script": task.options.transcript_script}
                            if task.options.transcript_script
                            else {}
                        ),
                        "estimated": row.estimated,
                        **({"part_id": row.part_id} if row.part_id else {}),
                    },
                }
                for i, row in enumerate(task.partial.rows)
            ]
            stage_transcript(session, meeting, rows, samples / SAMPLE_RATE)
            ready(session, meeting.id)
            job.stage = "speech_checkpoint"
            job.status, job.progress = "complete", 1
            job.finished_at = datetime.now(UTC)
            meeting.status = "ready"
            session.commit()
        self.finish_cleanup(task.id)
        return True

    def recover_cleanup(self) -> None:
        with SessionLocal() as session:
            pending = session.scalars(
                select(PipelineJob.id).where(PipelineJob.stage.in_(CLEANUP))
            ).all()
        for key in pending:
            self.finish_cleanup(key)

    def clear_checkpoint(self, mid: str) -> bool:
        try:
            self.update_checkpoint(mid)
        except (StorageError, OSError):
            structlog.get_logger().warning("speech.checkpoint_pending", code="storage_error")
            return False
        return True

    def finish_cleanup(self, key: str, *, previous_stage: str | None = None) -> None:
        with SessionLocal() as session:
            begin_write(session)
            job = session.get(PipelineJob, key)
            if not job or job.stage not in CLEANUP:
                return
            meeting = session.get(Meeting, job.meeting_id)
            if not meeting or meeting.speaker_mode != SPEECH:
                return
            complete = job.status == "complete" and meeting.transcript_available
            manual = job.stage == "speech_remove"
            cancelled = (
                job.stage == "speech_checkpoint" and meeting.error_code == "speech_cancel_pending"
            )
            failed = (
                job.status == "failed"
                and not meeting.transcript_available
                and (manual or cancelled or (meeting.media_deleted_at and not meeting.media_path))
            )
            if not complete and not failed:
                return
            if manual:
                try:
                    self.discard_media(meeting)
                except (StorageError, OSError) as error:
                    if previous_stage is not None:
                        # A rejected manual request must not turn into a future deletion.
                        job.stage = previous_stage
                        session.commit()
                        code = (
                            "recording_changed"
                            if isinstance(error, StorageError)
                            else "storage_error"
                        )
                        raise HTTPException(409, code) from error
                    meeting.error_code, meeting.error_message = failure("speech_remove_pending")
                    if complete:
                        self.clear_checkpoint(meeting.id)
                    session.commit()
                    return
                if failed:
                    meeting.error_code, meeting.error_message = failure("speech_source_deleted")
                    job.error_message = meeting.error_message
            if meeting.error_code == "speech_remove_pending":
                meeting.error_code = meeting.error_message = None
            if not self.clear_checkpoint(meeting.id):
                job.stage = "speech_checkpoint"
            else:
                job.stage = "speech_complete" if complete else "speech_failed"
                if cancelled:
                    job.stage = "speech_cancelled"
                    meeting.error_code, meeting.error_message = failure("speech_cancelled")
                    job.error_message = meeting.error_message
            session.commit()

    def discard_media(self, meeting: Meeting) -> None:
        # Only unlink the installation-owned recording whose hash we committed.
        if not meeting.media_path and meeting.media_deleted_at:
            return
        check_meeting_id(meeting.id)
        path = media_file(
            self.settings.data_dir, meeting.id, meeting.media_path or "", missing_ok=True
        )
        if (
            meeting.media_deleted_at is not None
            or path.stem != "recording"
            or path.suffix != Path(meeting.media_filename or "").suffix.lower()
            or not meeting.media_sha256
        ):
            raise StorageError("source_changed")

        verified: tuple[int, int, int, int] | None = None

        def stamp() -> tuple[int, int, int, int]:
            info = path.stat()
            return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns

        def remove() -> None:
            nonlocal verified
            try:
                current = stamp()
            except FileNotFoundError:
                return  # An earlier unlink may have succeeded before its database commit.
            source = regular_file(path)
            # Do not rehash a large recording on each transient sharing violation.
            if current != verified:
                if sha256_file(source) != meeting.media_sha256 or stamp() != current:
                    raise StorageError("source_changed")
                verified = current
            source.unlink()

        retry_locked(remove)
        meeting.media_path = None
        meeting.media_deleted_at = datetime.now(UTC)

    def remove_recording(self, session: Session, meeting: Meeting) -> None:
        """Handle a confirmed manual removal after success, failure or cancellation."""
        job = session.scalar(
            select(PipelineJob)
            .where(PipelineJob.meeting_id == meeting.id)
            .order_by(PipelineJob.created_at.desc())
            .limit(1)
        )
        if not job or job.status not in {"failed", "complete"}:
            raise HTTPException(409, "speech_job_changed")
        previous = job.stage
        job.stage = "speech_remove"
        session.commit()
        self.finish_cleanup(job.id, previous_stage=previous)

    def fail(self, task: Claimed, reason: str) -> None:
        with SessionLocal() as session:
            begin_write(session)
            if pair := owned(session, task):
                mark_failed(*pair, reason)
                session.commit()

    def fail_pending(self, reason: str) -> None:
        with SessionLocal() as session:
            begin_write(session)
            for job, meeting in active_jobs(session):
                if job.stage != "speech_paused":
                    mark_failed(job, meeting, reason)
            session.commit()

    def recover_requests(self) -> None:
        with SessionLocal() as session:
            begin_write(session)
            for job, meeting in active_jobs(session):
                if reason := interrupted_reason(job):
                    mark_failed(job, meeting, reason)
            session.commit()

    def pause(self, expected: list[str]) -> None:
        with SessionLocal() as session:
            begin_write(session)
            active = active_jobs(session)
            if sorted(expected) != sorted(job.id for job, _ in active):
                raise HTTPException(409, "speech_queue_changed")
            for job, meeting in active:
                if reason := interrupted_reason(job, user_pause=True):
                    mark_failed(job, meeting, reason)
                    continue
                job.stage = "speech_paused"
                job.status = meeting.status = "queued"
            session.commit()

    def resume(self) -> None:
        with SessionLocal() as session:
            begin_write(session)
            for job, _ in active_jobs(session):
                if job.stage == "speech_paused":
                    job.stage = "speech_wait"
            session.commit()

    def cancel(self, key: str) -> None:
        with SessionLocal() as session:
            begin_write(session)
            job, meeting = speech_job(session, key)
            if job.status not in ACTIVE:
                raise HTTPException(409, "speech_job_changed")
            mark_failed(job, meeting, "speech_cancel_pending")
            job.stage, job.progress = "speech_checkpoint", 0
            session.commit()
        self.finish_cleanup(key)

    def restart(
        self,
        key: str,
        revision: str,
        confirmed_attempt: int,
        model_id: str,
        generation: str,
        allow_remote: bool,
        media: BinaryIO | None,
    ) -> None:
        with SessionLocal() as session:
            begin_write(session)
            job, meeting = speech_job(session, key)
            plan = restart_plan(session, job, meeting)
            if (
                not plan
                or plan.revision != revision
                or confirmed_attempt != job.attempts
                or plan.needs_media != (media is not None)
            ):
                raise HTTPException(409, "speech_job_changed")
            options = select_options(
                model_id, generation, [], False, allow_remote, meeting.language
            )
            if options.remote != allow_remote:
                raise HTTPException(409, "speech_model_changed")
            check_scope(session, {meeting.id}, options.remote)
            transcription_only(session, meeting.id)
            previous = saved_options(job)
            options.transcript_script = previous.transcript_script if previous else None
            options.restart_id = revision
            job.speech_config = options.model_dump(exclude_none=True)
            job.attempts += 1
            job.progress = 0
            job.started_at = job.finished_at = None
            job.stage = "speech_wait"
            job.status = meeting.status = "queued"
            job.error_message = meeting.error_code = meeting.error_message = None
            replacement = verify_source(self.settings.data_dir, meeting, media)
            try:
                session.commit()
            except BaseException:
                if replacement:
                    discard_uncommitted_source(session, key, revision, replacement)
                raise
            self.clear_checkpoint(meeting.id)

    def retry(self, key: str, confirmed_attempt: int | None = None, generation: str = "") -> None:
        with SessionLocal() as session:
            begin_write(session)
            job, meeting = speech_job(session, key)
            if (
                job.status != "failed"
                or job.stage == "speech_remove"
                or meeting.transcript_available
                or not meeting.media_available
            ):
                raise HTTPException(409, "speech_job_changed")
            options = saved_options(job)
            if not options or not options.bound:
                raise HTTPException(409, "speech_model_changed")
            check_scope(session, {meeting.id}, options.remote)
            if (options.remote or meeting.error_code == "speech_unknown") and (
                confirmed_attempt != job.attempts or generation != options.generation
            ):
                raise HTTPException(403, "speech_confirmation_required")
            options.revalidate(meeting.language)
            # Consume this confirmation even if the queue stops before claim().
            if confirmed_attempt is not None:
                job.attempts += 1
            if job.stage == "speech_checkpoint" and not self.clear_checkpoint(meeting.id):
                raise HTTPException(409, "storage_error")
            job.stage = "speech_wait"
            job.status = meeting.status = "queued"
            job.error_message = meeting.error_code = meeting.error_message = None
            job.finished_at = None
            if not self.checkpoint(meeting.id).exists():
                job.progress = 0
            session.commit()
