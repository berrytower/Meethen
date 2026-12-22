from datetime import UTC, datetime

import pytest
from fastapi.testclient import TestClient
from meethen.db import SessionLocal, create_schema, get_session
from meethen.main import app
from meethen.models import Meeting, Speaker, TranscriptSegment

SEARCH = "/api/v1/search/transcript"


def test_transcript_search_pages_quotes_with_meeting_and_speaker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    create_schema()
    with SessionLocal() as db, TestClient(app) as client:
        monkeypatch.setitem(app.dependency_overrides, get_session, lambda: db)
        older = Meeting(title="上週討論", created_at=datetime(2026, 9, 1, tzinfo=UTC))
        newer = Meeting(title="本週討論", created_at=datetime(2026, 9, 8, tzinfo=UTC))
        named = Speaker(meeting=newer, label="S1", display_name="嘉欣")
        labeled = Speaker(meeting=newer, label="S2")
        quotes = [
            TranscriptSegment(
                meeting=newer,
                speaker=named,
                sequence=0,
                start_ms=100,
                end_ms=300,
                text="提出預算 Q_A/10%",
            ),
            TranscriptSegment(
                meeting=newer,
                speaker=labeled,
                sequence=1,
                start_ms=100,
                end_ms=350,
                text="預算 q_a/10% 再評估",
            ),
            TranscriptSegment(
                meeting=older, sequence=0, start_ms=0, end_ms=400, text="原始預算 Q_A/10%"
            ),
        ]
        db.add_all(list(reversed(quotes)))
        db.add_all(
            [
                TranscriptSegment(
                    meeting=newer, sequence=2, start_ms=400, end_ms=500, text="預算 QxA/10%"
                ),
                TranscriptSegment(
                    meeting=newer, sequence=3, start_ms=500, end_ms=600, text="預算 Q_A/100"
                ),
            ]
        )
        db.flush()
        params = {"q": " q_a/10% ", "limit": 2}
        first = client.get(SEARCH, params=params)
        assert first.status_code == 200
        assert first.json() == {
            "items": [
                {
                    "id": quote.id,
                    "meeting_id": newer.id,
                    "meeting_title": "本週討論",
                    "meeting_created_at": "2026-09-08T00:00:00Z",
                    "speaker": speaker,
                    "start_ms": 100,
                    "text": quote.text,
                }
                for quote, speaker in zip(quotes[:2], ["嘉欣", "S2"], strict=True)
            ],
            "has_more": True,
        }
        last = client.get(SEARCH, params={**params, "offset": 2}).json()
        assert last == {
            "items": [
                {
                    "id": quotes[2].id,
                    "meeting_id": older.id,
                    "meeting_title": "上週討論",
                    "meeting_created_at": "2026-09-01T00:00:00Z",
                    "speaker": None,
                    "start_ms": 0,
                    "text": quotes[2].text,
                }
            ],
            "has_more": False,
        }
        assert client.get(SEARCH, params={**params, "offset": 3}).json() == {
            "items": [],
            "has_more": False,
        }
        legacy = client.get("/api/v1/search", params={"q": "原始預算"}).json()
        assert set(legacy) == {"meetings", "decisions", "action_items", "segments"}
        assert legacy["segments"] == [
            {"id": quotes[2].id, "meeting_id": older.id, "text": quotes[2].text, "start_ms": 0}
        ]


@pytest.mark.parametrize(
    "params", [{"q": "  "}, {"q": "字", "offset": -1}, {"q": "字", "limit": 101}]
)
def test_transcript_search_rejects_invalid_query(params: dict[str, str | int]) -> None:
    with TestClient(app) as client:
        assert client.get(SEARCH, params=params).status_code == 422
