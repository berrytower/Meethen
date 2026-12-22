"""Permanently delete meeting records and their installation-owned files."""

import shutil
import time
from collections.abc import Callable
from pathlib import Path

import structlog
from fastapi import HTTPException
from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session

from .action_commands import SOURCE_KEY
from .config import Settings
from .db import SessionLocal, begin_write
from .local_storage import StorageError, check_meeting_id
from .models import (
    ActionItem,
    Decision,
    EntityRevision,
    JobStatus,
    Keyword,
    Meeting,
    PendingMeetingCleanup,
    PipelineJob,
    TranscriptSegment,
)
from .people_tables import VoiceSample


def retry_locked(action: Callable[[], None]) -> None:
    """Allow a short-lived Windows file handle to close, with a bounded delay."""
    for attempt in range(6):
        try:
            action()
            return
        except PermissionError:
            if attempt == 5:
                raise
            time.sleep(0.025 * (2**attempt))


def resume_file_cleanup(settings: Settings) -> None:
    """Called while owning the worker slot, with no writer using these files."""
    with SessionLocal() as session:
        pending = session.scalars(select(PendingMeetingCleanup.meeting_id)).all()
    for meeting_id in pending:
        try:
            finish_file_cleanup(meeting_id, settings)
        except OSError:
            structlog.get_logger().warning("meeting.cleanup_pending", code="storage_error")


def finish_file_cleanup(meeting_id: str, settings: Settings) -> None:
    """Safe after the last writer stops. A failed or interrupted cleanup remains retryable."""
    with SessionLocal() as session:
        if session.get(PendingMeetingCleanup, meeting_id) is None:
            return
        if session.get(Meeting, meeting_id) is not None:
            raise OSError("Meeting still present")
    try:
        check_meeting_id(meeting_id)
    except StorageError as error:
        raise OSError("Unexpected meeting storage path") from error

    # Large recordings can have thousands of fragments. Keep the database available
    # while removing them. Concurrent cleanup of the same UUID is idempotent.
    def remove(root: Path) -> None:
        base = root.resolve()
        target = base / meeting_id
        if (
            base != settings.data_dir.resolve() / root.name
            or target.name != meeting_id
            or target.parent != base
            or target.resolve() != target
            or target == base
        ):
            raise OSError("Unexpected meeting storage path")
        try:
            shutil.rmtree(target)
        except FileNotFoundError:
            if target.exists():
                raise

    retry_locked(lambda: remove(settings.media_dir))
    retry_locked(lambda: remove(settings.runs_dir))
    with SessionLocal.begin() as session:
        session.execute(
            delete(PendingMeetingCleanup).where(PendingMeetingCleanup.meeting_id == meeting_id)
        )


def _purge_work(session: Session, meeting_id: str, delete_related: bool) -> None:
    # Remove obsolete snapshots even when keeping the accepted values. Only
    # independently entered progress notes travel with a retained task.
    removed: set[str] = set()
    for entity_type, model in (
        ("decision", Decision),
        ("action_item", ActionItem),
        ("keyword", Keyword),
    ):
        related = select(model.id).where(model.meeting_id == meeting_id)
        obsolete = delete(EntityRevision).where(
            EntityRevision.entity_type == entity_type,
            EntityRevision.entity_id.in_(related),
        )
        if model is ActionItem and not delete_related:
            keep = related.where(ActionItem.review_status == "confirmed")
            obsolete = obsolete.where(
                (EntityRevision.action != "report") | EntityRevision.entity_id.not_in(keep)
            )
        removed.update(session.scalars(obsolete.returning(EntityRevision.id)))
    session.execute(
        delete(EntityRevision).where(
            EntityRevision.entity_type.in_(("meeting_summary", "transcript", "minutes_items")),
            EntityRevision.entity_id == meeting_id,
        )
    )

    # Later meetings can cite an older task. Remove reverse links there too.
    if removed:
        linked = select(TranscriptSegment).where(
            TranscriptSegment.meeting_id != meeting_id,
            func.json_type(TranscriptSegment.evidence, "$.revision_ids") == "array",
        )
        for segment in session.scalars(linked):
            ids = segment.evidence["revision_ids"]
            if not removed.isdisjoint(ids):
                evidence = dict(segment.evidence)
                remaining = [key for key in ids if key not in removed]
                if remaining:
                    evidence["revision_ids"] = remaining
                else:
                    del evidence["revision_ids"]
                segment.evidence = evidence

    # An accepted amendment belongs to the other task. Its request digest
    # supports retries after this meeting and its passage identifiers are gone.
    sources = select(TranscriptSegment.id).where(TranscriptSegment.meeting_id == meeting_id)
    session.execute(
        update(EntityRevision)
        .where(EntityRevision.before[SOURCE_KEY].as_string().in_(sources))
        .values(before=func.json_remove(EntityRevision.before, f"$.{SOURCE_KEY}"))
    )
    if not delete_related:
        for model in (ActionItem, Decision):
            session.execute(
                update(model)
                .where(model.meeting_id == meeting_id, model.review_status == "confirmed")
                .values(meeting_id=None, evidence_segment_ids=[])
            )

    discarded = select(Decision.id).where(Decision.meeting_id == meeting_id)
    session.execute(
        update(Decision)
        .where(Decision.supersedes_decision_id.in_(discarded))
        .values(supersedes_decision_id=None)
    )
    for field in (EntityRevision.before, EntityRevision.after):
        session.execute(
            update(EntityRevision)
            .where(
                EntityRevision.entity_type == "decision",
                field["supersedes_decision_id"].as_string().in_(discarded),
            )
            .values({field: func.json_remove(field, "$.supersedes_decision_id")})
        )
    session.execute(delete(Decision).where(Decision.meeting_id == meeting_id))
    session.execute(delete(ActionItem).where(ActionItem.meeting_id == meeting_id))


def purge_meeting(
    session: Session,
    meeting_id: str,
    settings: Settings,
    *,
    delete_related: bool = False,
    remove_voice: bool = False,
    voice_count: int | None = None,
) -> bool:
    """Return True once files are gone, False when the worker must finish removing them."""
    with session.begin():
        begin_write(session)
        if session.get(Meeting, meeting_id, with_for_update=True) is None:
            return session.get(PendingMeetingCleanup, meeting_id) is None

        # Lock the jobs in the same transaction as deletion so a queued job cannot start
        # between inspecting its state and cascading the deletion.
        states = session.scalars(
            select(PipelineJob.status).where(PipelineJob.meeting_id == meeting_id).with_for_update()
        ).all()
        samples = VoiceSample.meeting_id == meeting_id
        count = session.scalar(select(func.count()).select_from(VoiceSample).where(samples))
        if (voice_count or 0) != count:
            raise HTTPException(409, "voice_count_changed")
        if count and not remove_voice:
            session.execute(
                update(VoiceSample)
                .where(samples)
                .values(meeting_id=None, segment_id=None, start_ms=None, end_ms=None)
            )
        _purge_work(session, meeting_id, delete_related)
        session.add(PendingMeetingCleanup(meeting_id=meeting_id))
        session.execute(delete(Meeting).where(Meeting.id == meeting_id))

    if JobStatus.RUNNING.value in states:
        return False
    try:
        finish_file_cleanup(meeting_id, settings)
    except OSError:
        return False
    return True
