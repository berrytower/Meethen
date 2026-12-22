from __future__ import annotations

from datetime import date

from meethen.db import SessionLocal, create_schema
from meethen.models import (
    ActionItem,
    Decision,
    Keyword,
    Meeting,
    MeetingSection,
    Speaker,
    TranscriptSegment,
)


def seed_demo() -> str:
    create_schema()
    with SessionLocal() as session:
        existing = session.query(Meeting).filter(Meeting.title == "Q3 產品同步會議").first()
        if existing:
            return existing.id
        meeting = Meeting(
            title="Q3 產品同步會議",
            status="ready",
            language="zh",
            speaker_mode="teams",
            duration_ms=1_104_000,
            summary="團隊確認 Meethen v0.1 以本機批次轉錄與可追溯決策管理為核心。",
            glossary=["vLLM", "Meethen", "Whisper"],
            media_filename="demo-meeting.wav",
        )
        session.add(meeting)
        session.flush()
        alice = Speaker(
            meeting_id=meeting.id, label="SPEAKER_00", display_name="怡君", source="teams"
        )
        ben = Speaker(
            meeting_id=meeting.id, label="SPEAKER_01", display_name="柏翰", source="teams"
        )
        session.add_all([alice, ben])
        session.flush()
        rows = [
            (alice, 0, 12_000, "今天要確認第一版範圍，先把批次上傳和會議紀錄做好。"),
            (ben, 13_000, 25_000, "模型全部在本機 vLLM 執行，不使用付費 API。"),
            (alice, 27_000, 42_000, "決策和待辦都要保留逐字稿時間戳，AI 先標成草稿。"),
            (
                ben,
                44_000,
                58_000,
                "我會在 2026 年 9 月 5 日前完成 Docker Compose 和 GPU 效能測試。",
            ),
            (alice, 61_000, 73_000, "好，那就照這個範圍進行，即時轉錄放到下一版。"),
        ]
        segments: list[TranscriptSegment] = []
        for index, (speaker, start, end, text) in enumerate(rows):
            segment = TranscriptSegment(
                meeting_id=meeting.id,
                speaker_id=speaker.id,
                sequence=index,
                start_ms=start,
                end_ms=end,
                text=text,
                evidence={"source": "synthetic-demo", "timestamp_granularity": "segment"},
            )
            session.add(segment)
            segments.append(segment)
        session.flush()
        session.add(
            MeetingSection(meeting_id=meeting.id, title="MVP 範圍", start_ms=0, end_ms=73_000)
        )
        session.add_all(
            [
                Keyword(
                    meeting_id=meeting.id,
                    label="vLLM",
                    normalized_label="vllm",
                    evidence_segment_ids=[segments[1].id],
                ),
                Keyword(
                    meeting_id=meeting.id,
                    label="證據追溯",
                    normalized_label="證據追溯",
                    evidence_segment_ids=[segments[2].id],
                ),
                Decision(
                    meeting_id=meeting.id,
                    statement="v0.1 聚焦批次上傳與可追溯會議紀錄。",
                    rationale="決策和待辦都要保留逐字稿時間戳。",
                    evidence_segment_ids=[segments[0].id, segments[2].id, segments[4].id],
                ),
                Decision(
                    meeting_id=meeting.id,
                    statement="推論全部使用本機 vLLM，不呼叫付費 API。",
                    evidence_segment_ids=[segments[1].id],
                ),
                ActionItem(
                    meeting_id=meeting.id,
                    task="完成 Docker Compose 和 GPU 效能測試。",
                    assignee="柏翰",
                    due_date=date(2026, 9, 5),
                    evidence_segment_ids=[segments[3].id],
                ),
            ]
        )
        session.commit()
        return meeting.id
