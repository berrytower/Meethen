"""Review a failed job and recheck its source before starting from the beginning."""

from __future__ import annotations

import hashlib
import shutil
from pathlib import Path
from typing import BinaryIO

from fastapi import HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from .evidence import config_hash, sha256_file
from .local_storage import StorageError, media_file, media_reference
from .models import CaseMeeting, Meeting, PipelineJob, TranscriptSegment
from .processing_tables import Processing


class RestartPlan(BaseModel):
    revision: str
    local_only: bool
    needs_media: bool


def restart_plan(session: Session, job: PipelineJob, meeting: Meeting) -> RestartPlan | None:
    if (
        job.status != "failed"
        or meeting.status != "failed"
        or job.stage not in ("speech_failed", "speech_cancelled", "failed")
        or meeting.transcript_available
        or not meeting.media_sha256
    ):
        return None
    mid = meeting.id
    if session.scalar(
        select(TranscriptSegment.id).where(TranscriptSegment.meeting_id == mid).limit(1)
    ):
        return None
    if session.scalar(
        select(PipelineJob.id)
        .where(
            PipelineJob.meeting_id == mid,
            PipelineJob.id != job.id,
            PipelineJob.status.in_(("queued", "running", "complete")),
        )
        .limit(1)
    ):
        return None
    policy = session.get(Processing, mid)
    if policy and policy.status in ("queued", "running"):
        return None
    cases = session.scalars(select(CaseMeeting.case_id).where(CaseMeeting.meeting_id == mid))
    needs_media = not meeting.media_available
    revision = config_hash(
        {
            "job": [
                job.id,
                job.stage,
                job.attempts,
                job.progress,
                job.config_hash,
                job.speech_config,
            ],
            "meeting": [
                mid,
                meeting.error_code,
                meeting.language,
                meeting.media_sha256,
                meeting.media_path,
                meeting.media_filename,
                str(meeting.media_deleted_at),
                needs_media,
            ],
            "cases": sorted(cases),
            "processing": [policy.options, policy.status, policy.job.get("id")] if policy else None,
        }
    )
    return RestartPlan(
        revision=revision,
        local_only=bool(policy and policy.options.get("local_only")),
        needs_media=needs_media,
    )


def verify_source(root: Path, meeting: Meeting, replacement: BinaryIO | None) -> Path | None:
    """Existing media must match. A missing copy can be recreated only from identical bytes."""
    try:
        if replacement is None:
            source = media_file(root, meeting.id, meeting.media_path or "")
            if meeting.media_deleted_at or sha256_file(source) != meeting.media_sha256:
                raise HTTPException(409, "recording_changed")
            return None
        digest = hashlib.sha256()
        while block := replacement.read(1024 * 1024):
            digest.update(block)
        if digest.hexdigest() != meeting.media_sha256:
            raise HTTPException(409, "recording_changed")
        replacement.seek(0)
        suffix = Path(meeting.media_filename or "").suffix.lower()
        reference = media_reference(meeting.id, suffix)
        target = media_file(root, meeting.id, reference, missing_ok=True)
        target.parent.mkdir(parents=True, exist_ok=True)
        created = False
        try:
            with target.open("xb") as output:
                created = True
                shutil.copyfileobj(replacement, output)
        except BaseException:
            if created:
                target.unlink(missing_ok=True)
            raise
        meeting.media_path = reference
        meeting.media_deleted_at = None
        return target
    except (OSError, StorageError) as exc:
        raise HTTPException(409, "storage_error") from exc


def discard_uncommitted_source(session: Session, key: str, revision: str, path: Path) -> None:
    try:
        session.rollback()
        with Session(session.get_bind()) as check:
            job = check.get(PipelineJob, key)
            if not job or (job.speech_config or {}).get("restart_id") == revision:
                return
            if job.status == "failed":
                path.unlink(missing_ok=True)
    except Exception:
        # Never remove potentially committed audio when the result is unknown.
        return
