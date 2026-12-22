"""Project the exact outbound meeting fields and bind them to one analysis job."""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .ai.evidence import compact_segment
from .ai.prompts.meeting import MEETING_INSTRUCTIONS, analysis_schema
from .ai.responses import DESTINATION
from .evidence import config_hash
from .models import Meeting, PipelineJob, Speaker, TranscriptSegment


def agent_segments(session: Session, meeting_id: str) -> list[dict[str, Any]]:
    # A single query gives preview and execution the same ordered snapshot, even
    # when the meeting's speakers or metadata have been loaded earlier.
    rows = session.execute(
        select(
            TranscriptSegment.id,
            TranscriptSegment.sequence,
            func.coalesce(func.nullif(Speaker.display_name, ""), Speaker.label, "未辨識講者").label(
                "speaker"
            ),
            TranscriptSegment.start_ms,
            TranscriptSegment.end_ms,
            TranscriptSegment.text,
        )
        .outerjoin(
            Speaker,
            (TranscriptSegment.speaker_id == Speaker.id) & (Speaker.meeting_id == meeting_id),
        )
        .where(TranscriptSegment.meeting_id == meeting_id, TranscriptSegment.text != "")
        .order_by(TranscriptSegment.sequence, TranscriptSegment.id)
    )
    return [compact_segment(dict(row)) for row in rows.mappings()]


def consent_hash(meeting: Meeting, account: str, model: str, rows: list[dict[str, Any]]) -> str:
    return config_hash(
        {
            "meeting": meeting.id,
            "destination": DESTINATION,
            "account": account,
            "model": model,
            "instructions": MEETING_INSTRUCTIONS,
            "output_schema": analysis_schema(),
            "segments": rows,
        }
    )


def preview_id(session: Session, meeting_id: str, digest: str) -> str:
    # Once a job is enqueued the same confirmation cannot be replayed.
    prior_jobs = session.scalar(
        select(func.count()).select_from(PipelineJob).where(PipelineJob.meeting_id == meeting_id)
    )
    return config_hash({"confirmed_content": digest, "generation": prior_jobs})


def check_consent(meeting: Meeting, job: PipelineJob, reviewed: list[dict[str, Any]]) -> None:
    if (
        not reviewed
        or not job.subscription_client
        or not meeting.analysis_model
        or job.attempts > 1
        or job.analysis_consent_sha256
        != consent_hash(meeting, job.subscription_client, meeting.analysis_model, reviewed)
    ):
        raise RuntimeError("外部分析已停止。請確認是否曾送出，再預覽逐字稿並確認帳號及模型。")
