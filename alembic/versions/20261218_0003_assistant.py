"""Add private conversation, knowledge and reminder records."""

import sqlalchemy as sa

from alembic import op

revision = "20261218_0003"
down_revision = "20261217_0002"


def upgrade() -> None:
    op.create_table(
        "assistant_turns",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "meeting_id",
            sa.String(36),
            sa.ForeignKey("meetings.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("created_at", sa.String(40), nullable=False),
        sa.Column("question", sa.Text(), nullable=False),
        sa.Column("answer", sa.Text(), nullable=False),
        sa.Column("reset", sa.Boolean(), nullable=False),
        sa.Column("activities", sa.JSON(), nullable=False),
        sa.Column("sources", sa.JSON(), nullable=False),
    )
    op.create_index("ix_assistant_turns_meeting_id", "assistant_turns", ["meeting_id"])
    op.create_table(
        "meeting_knowledge",
        sa.Column(
            "meeting_id",
            sa.String(36),
            sa.ForeignKey("meetings.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("terms", sa.JSON(), nullable=False),
        sa.Column("stale", sa.JSON(), nullable=False),
        sa.Column("dismissed", sa.Boolean(), nullable=False),
    )
    op.create_table(
        "private_reminders",
        sa.Column("id", sa.String(80), primary_key=True),
        sa.Column("meeting_id", sa.String(36), sa.ForeignKey("meetings.id", ondelete="SET NULL")),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("due_at", sa.String(40), nullable=False),
        sa.Column("state", sa.String(12), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
    )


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
    for name in ("private_reminders", "meeting_knowledge", "assistant_turns"):
        op.drop_table(name)
