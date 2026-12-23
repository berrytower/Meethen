from __future__ import annotations

import uuid
from datetime import UTC, date, datetime
from enum import StrEnum
from pathlib import Path
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    Text,
    case,
    func,
    select,
)
from sqlalchemy.orm import Mapped, column_property, mapped_column, query_expression, relationship

from .config import get_settings
from .local_storage import available_recording
from .orm_base import Base


def utc_now() -> datetime:
    return datetime.now(UTC)


def new_id() -> str:
    return str(uuid.uuid4())


class MeetingStatus(StrEnum):
    QUEUED = "queued"
    TRANSCRIBING = "transcribing"
    ALIGNING = "aligning"
    ANALYZING = "analyzing"
    READY = "ready"
    FAILED = "failed"
    ARCHIVED = "archived"


class ReviewStatus(StrEnum):
    DRAFT = "draft"
    CONFIRMED = "confirmed"
    REJECTED = "rejected"


class JobStatus(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    COMPLETE = "complete"
    FAILED = "failed"


class Meeting(Base):
    __tablename__ = "meetings"

    meeting_date: Mapped[date | None] = query_expression()
    transcript_count: Mapped[int] = query_expression()
    minutes_revision: Mapped[int] = query_expression()
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    title: Mapped[str] = mapped_column(String(240))
    status: Mapped[str] = mapped_column(String(24), default=MeetingStatus.QUEUED.value, index=True)
    language: Mapped[str] = mapped_column(String(24), default="auto")
    speaker_mode: Mapped[str] = mapped_column(String(24), default="none")
    analysis_model: Mapped[str | None] = mapped_column(String(256), nullable=True)
    analysis_provider: Mapped[str] = mapped_column(
        String(16), default="local", server_default="local"
    )
    media_filename: Mapped[str | None] = mapped_column(String(512), nullable=True)
    media_path: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    media_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    media_deleted_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    teams_path: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    glossary: Mapped[list[str]] = mapped_column(JSON, default=list)
    summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    open_questions: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    error_code: Mapped[str | None] = mapped_column(String(80), nullable=True)
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now, onupdate=utc_now
    )

    segments: Mapped[list[TranscriptSegment]] = relationship(
        back_populates="meeting",
        cascade="all, delete-orphan",
        order_by="TranscriptSegment.sequence",
    )
    speakers: Mapped[list[Speaker]] = relationship(
        back_populates="meeting", cascade="all, delete-orphan"
    )
    sections: Mapped[list[MeetingSection]] = relationship(
        back_populates="meeting", cascade="all, delete-orphan", order_by="MeetingSection.start_ms"
    )
    keywords: Mapped[list[Keyword]] = relationship(
        back_populates="meeting", cascade="all, delete-orphan"
    )
    decisions: Mapped[list[Decision]] = relationship(back_populates="meeting", passive_deletes=True)
    action_items: Mapped[list[ActionItem]] = relationship(
        back_populates="meeting", passive_deletes=True
    )
    written_record: Mapped[WrittenRecord | None] = relationship(cascade="all, delete-orphan")
    caption_record: Mapped[CaptionRecord | None] = relationship(cascade="all, delete-orphan")

    def agent_model_name(self, local_model: str) -> str:
        if self.analysis_provider == "transcript":
            return "none"
        return (
            (self.analysis_model or "codex") if self.analysis_provider == "codex" else local_model
        )

    @property
    def recording(self) -> Path | None:
        if self.media_deleted_at is not None or self.media_path is None:
            return None
        return available_recording(get_settings().data_dir, self.id, self.media_path)

    @property
    def media_available(self) -> bool:
        return self.recording is not None

    @property
    def transcript_available(self) -> bool:
        # Duration is committed together with the complete transcript (including silence).
        return self.duration_ms is not None or self.speaker_mode in {"written", "captions"}


class ListeningChapter(Base):
    __tablename__ = "listening_chapters"

    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), primary_key=True
    )
    start_ms: Mapped[int] = mapped_column(Integer, primary_key=True)
    title: Mapped[str] = mapped_column(String(160))
    note: Mapped[str] = mapped_column(Text)
    revision: Mapped[str] = mapped_column(String(36), default=new_id)


class WrittenRecord(Base):
    __tablename__ = "written_records"

    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), primary_key=True
    )
    digest: Mapped[str] = mapped_column(String(64), unique=True)
    kind: Mapped[str] = mapped_column(String(24))
    attribution: Mapped[str | None] = mapped_column(Text)
    source_url: Mapped[str | None] = mapped_column(Text)
    meeting_date: Mapped[date | None] = mapped_column(Date)
    imported_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class WrittenAttributionRevision(Base):
    __tablename__ = "written_attribution_revisions"

    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("written_records.meeting_id", ondelete="CASCADE"), primary_key=True
    )
    version: Mapped[int] = mapped_column(Integer, primary_key=True)
    attribution: Mapped[str | None] = mapped_column(Text)
    credit_hash: Mapped[str] = mapped_column(String(64), index=True)


class CaptionRecord(Base):
    __tablename__ = "caption_records"

    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), primary_key=True
    )
    digest: Mapped[str] = mapped_column(String(64), unique=True)
    filename: Mapped[str] = mapped_column(String(240))
    original: Mapped[bytes] = mapped_column(LargeBinary, deferred=True)
    source_url: Mapped[str | None] = mapped_column(Text)
    attribution: Mapped[str | None] = mapped_column(Text)
    meeting_date: Mapped[date | None] = mapped_column(Date)


class MeetingMinutes(Base):
    """A reviewed, shared edition. Does not replace notes or create formal decisions."""

    __tablename__ = "meeting_minutes"

    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), primary_key=True
    )
    revision: Mapped[int] = mapped_column(Integer, primary_key=True)
    first: Mapped[int] = mapped_column(Integer)
    last: Mapped[int] = mapped_column(Integer)
    total: Mapped[int] = mapped_column(Integer)
    source_digest: Mapped[str] = mapped_column(String(64))
    request_digest: Mapped[str] = mapped_column(String(64), unique=True)
    prompt_digest: Mapped[str] = mapped_column(String(64))
    prompt_version: Mapped[str] = mapped_column(String(32))
    model: Mapped[str] = mapped_column(String(256))
    edited: Mapped[bool] = mapped_column(Boolean)
    content: Mapped[dict[str, Any]] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class PendingMeetingCleanup(Base):
    """Keep a durable file-cleanup request after the meeting and its jobs are gone."""

    __tablename__ = "pending_meeting_cleanup"
    meeting_id: Mapped[str] = mapped_column(String(36), primary_key=True)


class WorkspaceSetting(Base):
    __tablename__ = "workspace_settings"
    name: Mapped[str] = mapped_column(String(128), primary_key=True)
    value: Mapped[dict[str, Any]] = mapped_column(JSON)


class PipelineJob(Base):
    __tablename__ = "pipeline_jobs"
    speech_config: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    subscription_client: Mapped[str | None] = mapped_column(String(256), nullable=True)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), index=True
    )
    status: Mapped[str] = mapped_column(String(24), default=JobStatus.QUEUED.value, index=True)
    stage: Mapped[str] = mapped_column(String(40), default="queued")
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    progress: Mapped[float] = mapped_column(Float, default=0.0)
    config_hash: Mapped[str] = mapped_column(String(64))
    analysis_consent_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class Speaker(Base):
    __tablename__ = "speakers"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), index=True
    )
    label: Mapped[str] = mapped_column(String(120))
    display_name: Mapped[str | None] = mapped_column(String(160), nullable=True)
    source: Mapped[str] = mapped_column(String(24), default="unknown")
    meeting: Mapped[Meeting] = relationship(back_populates="speakers")

    # Only an unassigned recording/manual label is a placeholder. A speaker
    # supplied by a person, written record or caption can have this literal name.
    attributed_name: Mapped[str | None] = column_property(
        func.coalesce(
            func.nullif(display_name, ""),
            case(
                (source.in_(("written", "captions", "person")), label),
                else_=func.nullif(label, "未辨識講者"),
            ),
        )
    )

    @property
    def unidentified(self) -> bool:
        return self.attributed_name is None


class TranscriptSegment(Base):
    __tablename__ = "transcript_segments"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), index=True
    )
    attribution: Mapped[str | None] = column_property(
        func.coalesce(
            select(CaptionRecord.attribution)
            .where(CaptionRecord.meeting_id == meeting_id)
            .correlate_except(CaptionRecord)
            .scalar_subquery(),
            select(WrittenRecord.attribution)
            .where(WrittenRecord.meeting_id == meeting_id)
            .correlate_except(WrittenRecord)
            .scalar_subquery(),
        )
    )
    speaker_id: Mapped[str | None] = mapped_column(
        ForeignKey("speakers.id", ondelete="SET NULL"), nullable=True
    )
    sequence: Mapped[int] = mapped_column(Integer)
    start_ms: Mapped[int] = mapped_column(Integer, index=True)
    end_ms: Mapped[int] = mapped_column(Integer)
    text: Mapped[str] = mapped_column(Text)
    avg_logprob: Mapped[float | None] = mapped_column(Float, nullable=True)
    overlap: Mapped[bool] = mapped_column(Boolean, default=False)
    evidence: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    meeting: Mapped[Meeting] = relationship(back_populates="segments")
    speaker: Mapped[Speaker | None] = relationship()

    @property
    def locator(self) -> str | None:
        value = self.evidence.get("locator") if self.evidence else None
        return value if isinstance(value, str) else None

    @property
    def source_url(self) -> str | None:
        value = self.evidence.get("source_url") if self.evidence else None
        return value if isinstance(value, str) else None


class MeetingSection(Base):
    __tablename__ = "meeting_sections"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), index=True
    )
    title: Mapped[str] = mapped_column(String(240))
    start_ms: Mapped[int] = mapped_column(Integer)
    end_ms: Mapped[int] = mapped_column(Integer)
    presenter: Mapped[str | None] = mapped_column(String(160), nullable=True)
    meeting: Mapped[Meeting] = relationship(back_populates="sections")


class Keyword(Base):
    __tablename__ = "keywords"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), index=True
    )
    label: Mapped[str] = mapped_column(String(160), index=True)
    normalized_label: Mapped[str] = mapped_column(String(160), index=True)
    review_status: Mapped[str] = mapped_column(
        String(24), default=ReviewStatus.DRAFT.value, index=True
    )
    evidence_segment_ids: Mapped[list[str]] = mapped_column(JSON, default=list)
    source: Mapped[str] = mapped_column(String(24), default="ai")
    meeting: Mapped[Meeting] = relationship(back_populates="keywords")


class Decision(Base):
    __tablename__ = "decisions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    meeting_id: Mapped[str | None] = mapped_column(
        ForeignKey("meetings.id", ondelete="SET NULL"), index=True
    )
    statement: Mapped[str] = mapped_column(Text)
    rationale: Mapped[str | None] = mapped_column(Text, nullable=True)
    review_status: Mapped[str] = mapped_column(
        String(24), default=ReviewStatus.DRAFT.value, index=True
    )
    lifecycle_status: Mapped[str] = mapped_column(String(24), default="active", index=True)
    supersedes_decision_id: Mapped[str | None] = mapped_column(
        ForeignKey("decisions.id"), nullable=True
    )
    evidence_segment_ids: Mapped[list[str]] = mapped_column(JSON, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now, onupdate=utc_now
    )
    meeting: Mapped[Meeting | None] = relationship(back_populates="decisions")


class EntityRevision(Base):
    __tablename__ = "entity_revisions"
    # The latest progress note is looked up for each task shown in a list.
    __table_args__ = (
        Index(
            "ix_entity_revision_latest", "entity_type", "entity_id", "action", "created_at", "id"
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    entity_type: Mapped[str] = mapped_column(String(40), index=True)
    entity_id: Mapped[str] = mapped_column(String(36), index=True)
    before: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    after: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    action: Mapped[str] = mapped_column(String(40))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class ActionItem(Base):
    __tablename__ = "action_items"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    meeting_id: Mapped[str | None] = mapped_column(
        ForeignKey("meetings.id", ondelete="SET NULL"), index=True
    )
    # Keep the original scope even if the meeting is later removed.
    case_id: Mapped[str | None] = mapped_column(String(36))
    task: Mapped[str] = mapped_column(Text)
    assignee: Mapped[str | None] = mapped_column(String(160), nullable=True)
    due_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    review_status: Mapped[str] = mapped_column(
        String(24), default=ReviewStatus.DRAFT.value, index=True
    )
    workflow_status: Mapped[str] = mapped_column(String(24), default="open", index=True)
    evidence_segment_ids: Mapped[list[str]] = mapped_column(JSON, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now, onupdate=utc_now
    )
    meeting: Mapped[Meeting | None] = relationship(back_populates="action_items")
    followup: Mapped[dict[str, Any] | None] = column_property(
        select(
            func.json_object(
                "report_id",
                EntityRevision.id,
                "body",
                EntityRevision.after["body"].as_string(),
                "created_at",
                EntityRevision.created_at,
                type_=JSON,
            )
        )
        .where(
            EntityRevision.entity_type == "action_item",
            EntityRevision.entity_id == id,
            EntityRevision.action == "report",
        )
        .order_by(EntityRevision.created_at.desc(), EntityRevision.id.desc())
        .limit(1)
        .correlate_except(EntityRevision)
        .scalar_subquery()
    )


class CaseFolder(Base):
    __tablename__ = "case_folders"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    title: Mapped[str] = mapped_column(String(240))
    return_note: Mapped[str] = mapped_column(Text, default="")
    version: Mapped[int] = mapped_column(Integer, default=1)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class CaseMeeting(Base):
    __tablename__ = "case_meetings"

    case_id: Mapped[str] = mapped_column(
        ForeignKey("case_folders.id", ondelete="CASCADE"), primary_key=True
    )
    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    position: Mapped[int] = mapped_column(Integer)
