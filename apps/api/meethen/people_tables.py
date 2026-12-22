"""Confirmed identities, reversible speaker assignments and optional local samples."""

from uuid import uuid4

from sqlalchemy import JSON, Connection, ForeignKey, String, delete, event, inspect
from sqlalchemy.orm import Mapped, Mapper, mapped_column

from .models import TranscriptSegment
from .orm_base import Base


def _key() -> str:
    return str(uuid4())


class Person(Base):
    __tablename__ = "people"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_key)
    name: Mapped[str] = mapped_column(String(160))
    aliases: Mapped[list[str]] = mapped_column(JSON, default=list)
    remember: Mapped[bool] = mapped_column(default=False)
    revision: Mapped[int] = mapped_column(default=1)


class PersonSpeaker(Base):
    __tablename__ = "person_speakers"
    speaker_id: Mapped[str] = mapped_column(
        ForeignKey("speakers.id", ondelete="CASCADE"), primary_key=True
    )
    person_id: Mapped[str] = mapped_column(ForeignKey("people.id"), index=True)


class SpeakerChange(Base):
    __tablename__ = "speaker_changes"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_key)
    meeting_id: Mapped[str] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), index=True
    )
    before: Mapped[dict[str, str | None]] = mapped_column(JSON)
    speaker_id: Mapped[str] = mapped_column(ForeignKey("speakers.id", ondelete="CASCADE"))
    created_at: Mapped[str] = mapped_column(String(40))


class VoiceSample(Base):
    __tablename__ = "voice_samples"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_key)
    person_id: Mapped[str] = mapped_column(ForeignKey("people.id"), index=True)
    meeting_id: Mapped[str | None] = mapped_column(
        ForeignKey("meetings.id", ondelete="CASCADE"), index=True
    )
    segment_id: Mapped[str | None] = mapped_column(
        ForeignKey("transcript_segments.id", ondelete="CASCADE"), unique=True
    )
    start_ms: Mapped[int | None]
    end_ms: Mapped[int | None]
    model: Mapped[str] = mapped_column(String(128))
    preprocessing: Mapped[str] = mapped_column(String(64))
    dimension: Mapped[int]
    features: Mapped[bytes]


@event.listens_for(TranscriptSegment, "after_update")
def _discard_retimed(
    mapper: Mapper[TranscriptSegment], connection: Connection, row: TranscriptSegment
) -> None:
    """A moved time boundary makes the old feature ineligible, even without an audio file."""
    attrs = inspect(row).attrs
    if attrs.start_ms.history.has_changes() or attrs.end_ms.history.has_changes():
        connection.execute(delete(VoiceSample).where(VoiceSample.segment_id == row.id))
