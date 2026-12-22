"""Create the initial Meethen workspace."""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "20261217_0002"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    if not op.get_context().as_sql and set(sa.inspect(op.get_bind()).get_table_names()) - {
        "alembic_version"
    }:
        raise RuntimeError("Initial migration requires an empty database.")
    op.create_table(
        "case_folders",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("title", sa.String(length=240), nullable=False),
        sa.Column("return_note", sa.Text(), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_table(
        "entity_revisions",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("entity_type", sa.String(length=40), nullable=False),
        sa.Column("entity_id", sa.String(length=36), nullable=False),
        sa.Column("before", sa.JSON(), nullable=False),
        sa.Column("after", sa.JSON(), nullable=False),
        sa.Column("action", sa.String(length=40), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_entity_revision_latest",
        "entity_revisions",
        ["entity_type", "entity_id", "action", "created_at", "id"],
        unique=False,
    )
    op.create_index(
        op.f("ix_entity_revisions_entity_id"), "entity_revisions", ["entity_id"], unique=False
    )
    op.create_index(
        op.f("ix_entity_revisions_entity_type"), "entity_revisions", ["entity_type"], unique=False
    )
    op.create_table(
        "meetings",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("title", sa.String(length=240), nullable=False),
        sa.Column("status", sa.String(length=24), nullable=False),
        sa.Column("language", sa.String(length=24), nullable=False),
        sa.Column("speaker_mode", sa.String(length=24), nullable=False),
        sa.Column("analysis_model", sa.String(length=256), nullable=True),
        sa.Column(
            "analysis_provider", sa.String(length=16), server_default="local", nullable=False
        ),
        sa.Column("retention_policy", sa.String(length=32), nullable=False),
        sa.Column("media_filename", sa.String(length=512), nullable=True),
        sa.Column("media_path", sa.String(length=1024), nullable=True),
        sa.Column("media_sha256", sa.String(length=64), nullable=True),
        sa.Column("media_deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("teams_path", sa.String(length=1024), nullable=True),
        sa.Column("duration_ms", sa.Integer(), nullable=True),
        sa.Column("glossary", sa.JSON(), nullable=False),
        sa.Column("summary", sa.Text(), nullable=True),
        sa.Column("open_questions", sa.JSON(), nullable=False),
        sa.Column("error_code", sa.String(length=80), nullable=True),
        sa.Column("error_message", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_meetings_media_sha256"), "meetings", ["media_sha256"], unique=False)
    op.create_index(op.f("ix_meetings_status"), "meetings", ["status"], unique=False)
    op.create_table(
        "pending_meeting_cleanup",
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.PrimaryKeyConstraint("meeting_id"),
    )
    op.create_table(
        "workspace_settings",
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("value", sa.JSON(), nullable=False),
        sa.PrimaryKeyConstraint("name"),
    )
    op.create_table(
        "action_items",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("meeting_id", sa.String(length=36), nullable=True),
        sa.Column("case_id", sa.String(length=36), nullable=True),
        sa.Column("task", sa.Text(), nullable=False),
        sa.Column("assignee", sa.String(length=160), nullable=True),
        sa.Column("due_date", sa.Date(), nullable=True),
        sa.Column("review_status", sa.String(length=24), nullable=False),
        sa.Column("workflow_status", sa.String(length=24), nullable=False),
        sa.Column("evidence_segment_ids", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_action_items_meeting_id"), "action_items", ["meeting_id"], unique=False
    )
    op.create_index(
        op.f("ix_action_items_review_status"), "action_items", ["review_status"], unique=False
    )
    op.create_index(
        op.f("ix_action_items_workflow_status"), "action_items", ["workflow_status"], unique=False
    )
    op.create_table(
        "caption_records",
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("digest", sa.String(length=64), nullable=False),
        sa.Column("filename", sa.String(length=240), nullable=False),
        sa.Column("original", sa.LargeBinary(), nullable=False),
        sa.Column("source_url", sa.Text(), nullable=True),
        sa.Column("attribution", sa.Text(), nullable=True),
        sa.Column("meeting_date", sa.Date(), nullable=True),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("meeting_id"),
        sa.UniqueConstraint("digest"),
    )
    op.create_table(
        "case_meetings",
        sa.Column("case_id", sa.String(length=36), nullable=False),
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.ForeignKeyConstraint(["case_id"], ["case_folders.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("case_id", "meeting_id"),
    )
    op.create_index(
        op.f("ix_case_meetings_meeting_id"), "case_meetings", ["meeting_id"], unique=False
    )
    op.create_table(
        "decisions",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("meeting_id", sa.String(length=36), nullable=True),
        sa.Column("statement", sa.Text(), nullable=False),
        sa.Column("rationale", sa.Text(), nullable=True),
        sa.Column("review_status", sa.String(length=24), nullable=False),
        sa.Column("lifecycle_status", sa.String(length=24), nullable=False),
        sa.Column("supersedes_decision_id", sa.String(length=36), nullable=True),
        sa.Column("evidence_segment_ids", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(
            ["supersedes_decision_id"],
            ["decisions.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_decisions_lifecycle_status"), "decisions", ["lifecycle_status"], unique=False
    )
    op.create_index(op.f("ix_decisions_meeting_id"), "decisions", ["meeting_id"], unique=False)
    op.create_index(
        op.f("ix_decisions_review_status"), "decisions", ["review_status"], unique=False
    )
    op.create_table(
        "keywords",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("label", sa.String(length=160), nullable=False),
        sa.Column("normalized_label", sa.String(length=160), nullable=False),
        sa.Column("review_status", sa.String(length=24), nullable=False),
        sa.Column("evidence_segment_ids", sa.JSON(), nullable=False),
        sa.Column("source", sa.String(length=24), nullable=False),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_keywords_label"), "keywords", ["label"], unique=False)
    op.create_index(op.f("ix_keywords_meeting_id"), "keywords", ["meeting_id"], unique=False)
    op.create_index(
        op.f("ix_keywords_normalized_label"), "keywords", ["normalized_label"], unique=False
    )
    op.create_index(op.f("ix_keywords_review_status"), "keywords", ["review_status"], unique=False)
    op.create_table(
        "listening_chapters",
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("start_ms", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(length=160), nullable=False),
        sa.Column("note", sa.Text(), nullable=False),
        sa.Column("revision", sa.String(length=36), nullable=False),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("meeting_id", "start_ms"),
    )
    op.create_table(
        "meeting_minutes",
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("first", sa.Integer(), nullable=False),
        sa.Column("last", sa.Integer(), nullable=False),
        sa.Column("total", sa.Integer(), nullable=False),
        sa.Column("source_digest", sa.String(length=64), nullable=False),
        sa.Column("request_digest", sa.String(length=64), nullable=False),
        sa.Column("prompt_digest", sa.String(length=64), nullable=False),
        sa.Column("prompt_version", sa.String(length=32), nullable=False),
        sa.Column("model", sa.String(length=256), nullable=False),
        sa.Column("edited", sa.Boolean(), nullable=False),
        sa.Column("content", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("meeting_id", "revision"),
        sa.UniqueConstraint("request_digest"),
    )
    op.create_table(
        "meeting_sections",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("title", sa.String(length=240), nullable=False),
        sa.Column("start_ms", sa.Integer(), nullable=False),
        sa.Column("end_ms", sa.Integer(), nullable=False),
        sa.Column("presenter", sa.String(length=160), nullable=True),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_meeting_sections_meeting_id"), "meeting_sections", ["meeting_id"], unique=False
    )
    op.create_table(
        "pipeline_jobs",
        sa.Column("speech_config", sa.JSON(), nullable=True),
        sa.Column("subscription_client", sa.String(length=256), nullable=True),
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("status", sa.String(length=24), nullable=False),
        sa.Column("stage", sa.String(length=40), nullable=False),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("progress", sa.Float(), nullable=False),
        sa.Column("config_hash", sa.String(length=64), nullable=False),
        sa.Column("analysis_consent_sha256", sa.String(length=64), nullable=True),
        sa.Column("error_message", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_pipeline_jobs_meeting_id"), "pipeline_jobs", ["meeting_id"], unique=False
    )
    op.create_index(op.f("ix_pipeline_jobs_status"), "pipeline_jobs", ["status"], unique=False)
    op.create_table(
        "speakers",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("label", sa.String(length=120), nullable=False),
        sa.Column("display_name", sa.String(length=160), nullable=True),
        sa.Column("source", sa.String(length=24), nullable=False),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_speakers_meeting_id"), "speakers", ["meeting_id"], unique=False)
    op.create_table(
        "written_records",
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("digest", sa.String(length=64), nullable=False),
        sa.Column("kind", sa.String(length=24), nullable=False),
        sa.Column("attribution", sa.Text(), nullable=True),
        sa.Column("source_url", sa.Text(), nullable=True),
        sa.Column("meeting_date", sa.Date(), nullable=True),
        sa.Column("imported_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("meeting_id"),
        sa.UniqueConstraint("digest"),
    )
    op.create_table(
        "transcript_segments",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("speaker_id", sa.String(length=36), nullable=True),
        sa.Column("sequence", sa.Integer(), nullable=False),
        sa.Column("start_ms", sa.Integer(), nullable=False),
        sa.Column("end_ms", sa.Integer(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("avg_logprob", sa.Float(), nullable=True),
        sa.Column("overlap", sa.Boolean(), nullable=False),
        sa.Column("evidence", sa.JSON(), nullable=False),
        sa.ForeignKeyConstraint(["meeting_id"], ["meetings.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["speaker_id"], ["speakers.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_transcript_segments_meeting_id"),
        "transcript_segments",
        ["meeting_id"],
        unique=False,
    )
    op.create_index(
        op.f("ix_transcript_segments_start_ms"), "transcript_segments", ["start_ms"], unique=False
    )
    op.create_table(
        "written_attribution_revisions",
        sa.Column("meeting_id", sa.String(length=36), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("attribution", sa.Text(), nullable=True),
        sa.Column("credit_hash", sa.String(length=64), nullable=False),
        sa.ForeignKeyConstraint(["meeting_id"], ["written_records.meeting_id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("meeting_id", "version"),
    )
    op.create_index(
        op.f("ix_written_attribution_revisions_credit_hash"),
        "written_attribution_revisions",
        ["credit_hash"],
        unique=False,
    )
    op.create_table(
        "written_revisions",
        sa.Column("child_id", sa.String(length=36), nullable=False),
        sa.Column("parent_id", sa.String(length=36), nullable=True),
        sa.Column("linked_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["child_id"], ["written_records.meeting_id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["parent_id"], ["written_records.meeting_id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("child_id"),
        sa.UniqueConstraint("parent_id"),
    )


def downgrade() -> None:
    # Check every table before dropping any. SQLite DDL may commit independently.
    if op.get_context().as_sql:
        raise RuntimeError("Cannot check for saved data offline.")
    connection = op.get_bind()
    for name in sa.inspect(connection).get_table_names():
        if name == "alembic_version":
            continue
        table = sa.table(name)
        if connection.scalar(sa.select(sa.literal(1)).select_from(table).limit(1)):
            raise RuntimeError("Cannot discard a populated workspace.")
    op.drop_table("written_revisions")
    op.drop_index(
        op.f("ix_written_attribution_revisions_credit_hash"),
        table_name="written_attribution_revisions",
    )
    op.drop_table("written_attribution_revisions")
    op.drop_index(op.f("ix_transcript_segments_start_ms"), table_name="transcript_segments")
    op.drop_index(op.f("ix_transcript_segments_meeting_id"), table_name="transcript_segments")
    op.drop_table("transcript_segments")
    op.drop_table("written_records")
    op.drop_index(op.f("ix_speakers_meeting_id"), table_name="speakers")
    op.drop_table("speakers")
    op.drop_index(op.f("ix_pipeline_jobs_status"), table_name="pipeline_jobs")
    op.drop_index(op.f("ix_pipeline_jobs_meeting_id"), table_name="pipeline_jobs")
    op.drop_table("pipeline_jobs")
    op.drop_index(op.f("ix_meeting_sections_meeting_id"), table_name="meeting_sections")
    op.drop_table("meeting_sections")
    op.drop_table("meeting_minutes")
    op.drop_table("listening_chapters")
    op.drop_index(op.f("ix_keywords_review_status"), table_name="keywords")
    op.drop_index(op.f("ix_keywords_normalized_label"), table_name="keywords")
    op.drop_index(op.f("ix_keywords_meeting_id"), table_name="keywords")
    op.drop_index(op.f("ix_keywords_label"), table_name="keywords")
    op.drop_table("keywords")
    op.drop_index(op.f("ix_decisions_review_status"), table_name="decisions")
    op.drop_index(op.f("ix_decisions_meeting_id"), table_name="decisions")
    op.drop_index(op.f("ix_decisions_lifecycle_status"), table_name="decisions")
    op.drop_table("decisions")
    op.drop_index(op.f("ix_case_meetings_meeting_id"), table_name="case_meetings")
    op.drop_table("case_meetings")
    op.drop_table("caption_records")
    op.drop_index(op.f("ix_action_items_workflow_status"), table_name="action_items")
    op.drop_index(op.f("ix_action_items_review_status"), table_name="action_items")
    op.drop_index(op.f("ix_action_items_meeting_id"), table_name="action_items")
    op.drop_table("action_items")
    op.drop_table("workspace_settings")
    op.drop_table("pending_meeting_cleanup")
    op.drop_index(op.f("ix_meetings_status"), table_name="meetings")
    op.drop_index(op.f("ix_meetings_media_sha256"), table_name="meetings")
    op.drop_table("meetings")
    op.drop_index(op.f("ix_entity_revisions_entity_type"), table_name="entity_revisions")
    op.drop_index(op.f("ix_entity_revisions_entity_id"), table_name="entity_revisions")
    op.drop_index("ix_entity_revision_latest", table_name="entity_revisions")
    op.drop_table("entity_revisions")
    op.drop_table("case_folders")
