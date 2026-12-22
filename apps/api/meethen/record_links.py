"""Version links between archived written records."""

from datetime import datetime

from sqlalchemy import DateTime, ForeignKey
from sqlalchemy.orm import Mapped, mapped_column

from .models import utc_now
from .orm_base import Base


class WrittenRevision(Base):
    __tablename__ = "written_revisions"

    child_id: Mapped[str] = mapped_column(
        ForeignKey("written_records.meeting_id", ondelete="CASCADE"), primary_key=True
    )
    parent_id: Mapped[str | None] = mapped_column(
        ForeignKey("written_records.meeting_id", ondelete="SET NULL"), unique=True
    )
    linked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
