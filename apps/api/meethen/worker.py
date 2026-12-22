from __future__ import annotations

import logging
import sqlite3
import threading
import time
from collections.abc import Iterator
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from pathlib import Path

import structlog
from httpx import TimeoutException
from openai import APITimeoutError
from pydantic import ValidationError
from sqlalchemy import select, update
from sqlalchemy.engine import make_url

from .ai.transcript_tools import ToolRejected
from .analysis_cache import AnalysisChanged
from .asr import VLLMUnavailable
from .config import Settings, get_settings
from .db import SessionLocal, create_schema
from .deletion import finish_file_cleanup
from .failure_messages import failure
from .models import JobStatus, Meeting, MeetingStatus, PendingMeetingCleanup, PipelineJob
from .pipeline import MeetingDeleted, PipelineRunner
from .subscription import SubscriptionError

log = structlog.get_logger()


@contextmanager
def worker_slot(settings: Settings) -> Iterator[bool]:
    """Hold the single worker slot on the DB volume, including during model calls.

    A separate SQLite file keeps this OS-backed lock off the application database.
    Process death releases it, even before a replacement worker starts.
    """
    database = make_url(settings.database_url).database
    path = Path(database) if database and database != ":memory:" else settings.data_dir / "worker"
    with closing(sqlite3.connect(str(path) + ".worker-lock", timeout=0)) as lock:
        try:
            lock.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError as error:
            if error.sqlite_errorcode != sqlite3.SQLITE_BUSY:
                raise
            yield False
        else:
            yield True


def claim_job() -> tuple[str, str] | None:
    """Caller holds worker_slot, so any outstanding running job has lost its owner."""
    with SessionLocal() as session:
        candidate = (
            select(PipelineJob.id)
            .where(~PipelineJob.stage.startswith("speech_"))
            .where(PipelineJob.status.in_([JobStatus.RUNNING.value, JobStatus.QUEUED.value]))
            .order_by(
                (PipelineJob.status == JobStatus.RUNNING.value).desc(), PipelineJob.created_at
            )
            .limit(1)
            .scalar_subquery()
        )
        row = session.execute(
            update(PipelineJob)
            .where(PipelineJob.id == candidate)
            .values(
                status="running",
                stage="starting",
                started_at=datetime.now(UTC),
                attempts=PipelineJob.attempts + 1,
            )
            .returning(PipelineJob.meeting_id, PipelineJob.id)
            .execution_options(synchronize_session=False)
        ).first()
        session.commit()
        return (row[0], row[1]) if row else None


def public_failure(error: Exception) -> tuple[str, str]:
    # Messages, validation inputs, provider bodies and chained tracebacks
    # must stay out of persisted state, SSE and operational logs.
    if isinstance(error, AnalysisChanged):
        return failure("analysis_changed")
    if isinstance(error, ToolRejected):
        return failure("invalid_tool")
    if isinstance(error, SubscriptionError):
        return failure("account_required")
    if isinstance(error, (TimeoutError, TimeoutException, APITimeoutError)):
        return failure("provider_timeout")
    if isinstance(error, (ValidationError, VLLMUnavailable)):
        return failure("invalid_response")
    if isinstance(error, OSError):
        return failure("storage_error")
    return failure("processing_failed")


def fail_job(meeting_id: str, job_id: str, error: Exception) -> None:
    code, message = public_failure(error)
    with SessionLocal() as session:
        changed = session.scalar(
            update(PipelineJob)
            .where(
                PipelineJob.id == job_id,
                PipelineJob.meeting_id == meeting_id,
                PipelineJob.status.in_([JobStatus.QUEUED.value, JobStatus.RUNNING.value]),
            )
            .returning(PipelineJob.id)
            .values(
                status=JobStatus.FAILED.value,
                stage="failed",
                error_message=message,
                finished_at=datetime.now(UTC),
            )
        )
        if changed is None:
            return
        session.execute(
            update(Meeting)
            .where(Meeting.id == meeting_id)
            .values(
                status=MeetingStatus.FAILED.value,
                error_code=code,
                error_message=message,
            )
        )
        session.commit()


def run_worker(stop_event: threading.Event, settings: Settings | None = None) -> None:
    settings = settings or get_settings()
    if settings.text_only:
        log.info("worker.disabled_in_text_mode")
        return
    create_schema()
    runner = PipelineRunner(settings)
    log.info("worker.started", poll_seconds=settings.job_poll_seconds)
    while not stop_event.is_set():
        with worker_slot(settings) as acquired:
            if acquired:
                _consume_jobs(stop_event, settings, runner)
                return
        stop_event.wait(settings.job_poll_seconds)


def _consume_jobs(stop_event: threading.Event, settings: Settings, runner: PipelineRunner) -> None:
    while not stop_event.is_set():
        # Only the process holding worker_slot may clean up an interrupted active writer.
        with SessionLocal() as session:
            pending = session.scalars(select(PendingMeetingCleanup.meeting_id)).all()
        for meeting_id in pending:
            try:
                finish_file_cleanup(meeting_id, settings)
            except OSError:
                log.warning("meeting.cleanup_pending", meeting_id=meeting_id, code="storage_error")
        claimed = claim_job()
        if claimed is None:
            stop_event.wait(settings.job_poll_seconds)
            continue
        meeting_id, job_id = claimed
        log.info("job.started", meeting_id=meeting_id, job_id=job_id)
        try:
            runner.run(meeting_id, job_id)
        except MeetingDeleted:
            log.info("job.deleted", meeting_id=meeting_id, job_id=job_id)
        except Exception as error:  # worker boundary must persist failure details
            log.error(
                "job.failed", meeting_id=meeting_id, job_id=job_id, code=public_failure(error)[0]
            )
            fail_job(meeting_id, job_id, error)
        else:
            log.info("job.completed", meeting_id=meeting_id, job_id=job_id)


def main() -> None:
    logging.basicConfig(level=get_settings().log_level)
    stop_event = threading.Event()
    try:
        run_worker(stop_event)
    except KeyboardInterrupt:
        stop_event.set()
        time.sleep(0.1)


if __name__ == "__main__":
    main()
