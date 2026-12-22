"""Local assistant records. No remote accounts or credentials."""

from typing import Any

from sqlalchemy import JSON, ForeignKey, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from .orm_base import Base


class ChatTurn(Base):
    __tablename__ = "assistant_turns"
    id: Mapped[int] = mapped_column(primary_key=True)
    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), index=True
    )
    created_at: Mapped[str] = mapped_column(String(40))
    question: Mapped[str] = mapped_column(Text)
    answer: Mapped[str] = mapped_column(Text)
    reset: Mapped[bool]
    activities: Mapped[list[dict[str, Any]]] = mapped_column(JSON)
    sources: Mapped[list[str]] = mapped_column(JSON)


class Knowledge(Base):
    __tablename__ = "meeting_knowledge"
    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), primary_key=True
    )
    revision: Mapped[int]
    terms: Mapped[dict[str, list[str]]] = mapped_column(JSON)
    stale: Mapped[list[str]] = mapped_column(JSON)
    dismissed: Mapped[bool] = mapped_column(default=False)


class Reminder(Base):
    __tablename__ = "private_reminders"
    id: Mapped[str] = mapped_column(String(80), primary_key=True)
    meeting_id: Mapped[str | None] = mapped_column(ForeignKey("meetings.id", ondelete="SET NULL"))
    text: Mapped[str] = mapped_column(Text)
    due_at: Mapped[str] = mapped_column(String(40))
    state: Mapped[str] = mapped_column(String(12))
    revision: Mapped[int]
