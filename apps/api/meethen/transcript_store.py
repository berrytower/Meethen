"""Stage a complete transcript and its evidence in the caller's transaction."""

from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import Meeting, MeetingSection, Speaker, TranscriptSegment


def stage_transcript(
    session: Session, meeting: Meeting, aligned: list[dict[str, Any]], duration: float
) -> None:
    existing = session.scalar(
        select(TranscriptSegment.id).where(TranscriptSegment.meeting_id == meeting.id).limit(1)
    )
    if existing:
        return
    speaker_map: dict[tuple[str | None, str], Speaker] = {}
    for utterance in aligned:
        label = str(utterance["speaker"])
        evidence = dict(utterance.get("evidence", {}))
        key = (evidence.get("part_id") if label != "未辨識講者" else None, label)
        if key not in speaker_map:
            speaker = Speaker(
                meeting_id=meeting.id,
                label=label,
                display_name=None if label == "未辨識講者" else label,
                source=meeting.speaker_mode,
            )
            session.add(speaker)
            session.flush()
            speaker_map[key] = speaker
        session.add(
            TranscriptSegment(
                meeting_id=meeting.id,
                speaker_id=speaker_map[key].id,
                sequence=int(utterance["sequence"]),
                start_ms=round(float(utterance["start"]) * 1000),
                end_ms=round(float(utterance["end"]) * 1000),
                text=str(utterance["text"]),
                avg_logprob=utterance.get("avg_logprob"),
                overlap=bool(utterance.get("overlap")),
                evidence=evidence,
            )
        )
    meeting.duration_ms = round(duration * 1000)
    if aligned:
        session.add(
            MeetingSection(
                meeting_id=meeting.id,
                title="完整會議",
                start_ms=round(float(aligned[0]["start"]) * 1000),
                end_ms=round(float(aligned[-1]["end"]) * 1000),
            )
        )
