from datetime import date, datetime

from sqlalchemy import Select, func, select

from .models import CaptionRecord, Meeting, Speaker, TranscriptSegment, WrittenRecord


def transcript_hits() -> Select[
    tuple[str, str, str, datetime, str | None, int, str, str, str, str | None, date | None]
]:
    """Project transcript sources in the format used by search and saved citations."""
    return (
        select(
            TranscriptSegment.id,
            TranscriptSegment.meeting_id,
            Meeting.title.label("meeting_title"),
            Meeting.created_at.label("meeting_created_at"),
            func.coalesce(func.nullif(Speaker.display_name, ""), Speaker.label).label("speaker"),
            TranscriptSegment.start_ms,
            TranscriptSegment.text,
            TranscriptSegment.evidence["locator"].as_string().label("locator"),
            TranscriptSegment.evidence["source_url"].as_string().label("source_url"),
            func.coalesce(CaptionRecord.attribution, WrittenRecord.attribution).label(
                "attribution"
            ),
            # created_at can be the upload timestamp. Only report an explicit record date.
            func.coalesce(WrittenRecord.meeting_date, CaptionRecord.meeting_date).label(
                "meeting_date"
            ),
        )
        .join(TranscriptSegment.meeting)
        .outerjoin(TranscriptSegment.speaker)
        .outerjoin(WrittenRecord, WrittenRecord.meeting_id == TranscriptSegment.meeting_id)
        .outerjoin(CaptionRecord, CaptionRecord.meeting_id == TranscriptSegment.meeting_id)
    )
