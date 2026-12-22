"""Keep recordings until manual removal and store processing and speaker data."""

import sqlalchemy as sa

from alembic import op

revision = "20261218_0004"
down_revision = "20261218_0003"


def upgrade() -> None:
    op.drop_column("meetings", "retention_policy")
    op.create_table(
        "meeting_processing",
        sa.Column(
            "meeting_id",
            sa.String(36),
            sa.ForeignKey("meetings.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("options", sa.JSON(), nullable=False),
        sa.Column("job", sa.JSON(), nullable=False),
        sa.Column("review", sa.JSON(), nullable=False),
        sa.Column("items", sa.JSON(), nullable=False),
    )
    op.create_index("ix_meeting_processing_status", "meeting_processing", ["status"])
    op.create_table(
        "people",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column("aliases", sa.JSON(), nullable=False),
        sa.Column("remember", sa.Boolean(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
    )
    op.create_table(
        "person_speakers",
        sa.Column(
            "speaker_id",
            sa.String(36),
            sa.ForeignKey("speakers.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("person_id", sa.String(36), sa.ForeignKey("people.id"), nullable=False),
    )
    op.create_index("ix_person_speakers_person_id", "person_speakers", ["person_id"])
    op.create_table(
        "speaker_changes",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "meeting_id",
            sa.String(36),
            sa.ForeignKey("meetings.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("before", sa.JSON(), nullable=False),
        sa.Column(
            "speaker_id",
            sa.String(36),
            sa.ForeignKey("speakers.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("created_at", sa.String(40), nullable=False),
    )
    op.create_index("ix_speaker_changes_meeting_id", "speaker_changes", ["meeting_id"])
    op.create_table(
        "voice_samples",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("person_id", sa.String(36), sa.ForeignKey("people.id"), nullable=False),
        sa.Column("meeting_id", sa.String(36), sa.ForeignKey("meetings.id", ondelete="CASCADE")),
        sa.Column(
            "segment_id",
            sa.String(36),
            sa.ForeignKey("transcript_segments.id", ondelete="CASCADE"),
            unique=True,
        ),
        sa.Column("start_ms", sa.Integer()),
        sa.Column("end_ms", sa.Integer()),
        sa.Column("model", sa.String(128), nullable=False),
        sa.Column("preprocessing", sa.String(64), nullable=False),
        sa.Column("dimension", sa.Integer(), nullable=False),
        sa.Column("features", sa.LargeBinary(), nullable=False),
    )
    op.create_index("ix_voice_samples_person_id", "voice_samples", ["person_id"])
    op.create_index("ix_voice_samples_meeting_id", "voice_samples", ["meeting_id"])


def downgrade() -> None:
    if op.get_context().as_sql:
        raise RuntimeError("Cannot check for data offline")
    connection = op.get_bind()
    if any(
        connection.execute(sa.select(sa.literal(1)).select_from(sa.table(name)).limit(1)).first()
        for name in sa.inspect(connection).get_table_names()
        if name != "alembic_version"
    ):
        raise RuntimeError("Cannot discard a populated workspace")
    for name in (
        "voice_samples",
        "speaker_changes",
        "person_speakers",
        "people",
        "meeting_processing",
    ):
        op.drop_table(name)
    op.add_column("meetings", sa.Column("retention_policy", sa.String(32), nullable=False))
