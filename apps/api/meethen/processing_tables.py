"""One durable processing state per meeting. Model identifiers only, never credentials."""

from typing import Any

from sqlalchemy import JSON, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column

from .orm_base import Base


class Processing(Base):
    __tablename__ = "meeting_processing"
    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), primary_key=True
    )
    status: Mapped[str] = mapped_column(String(24), default="idle", index=True)
    options: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    job: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    review: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    items: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
