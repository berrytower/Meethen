from collections.abc import Iterator
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from meethen.config import get_settings
from meethen.db import SessionLocal
from meethen.main import app
from meethen.models import EntityRevision, Meeting, PendingMeetingCleanup, TranscriptSegment
from meethen.processing_tables import Processing
from meethen.review_candidates import signals
from meethen.review_results import transcript
from sqlalchemy import select


def test_local_signals():
    assert signals("我們不同意這週五上線。", False, None) == ["decision", "negation", "date"]
    assert signals("由小林負責五十萬的預算", False, None) == ["amount", "owner"]
    assert signals("這個這個這個", True, -1.2) == ["repeat", "overlap", "unclear"]
    assert signals("大家好", False, None) == []


def test_prioritizes_decisions_across_pages_without_changing_sources():
    with TestClient(app) as client:
        with SessionLocal.begin() as session:
            meeting = Meeting(title="Example", speaker_mode="written", status="ready")
            other = Meeting(title="Unrelated", speaker_mode="written", status="ready")
            for index in range(75):
                session.add(
                    TranscriptSegment(
                        meeting=meeting,
                        sequence=index,
                        start_ms=0,
                        end_ms=0,
                        text="明天開會",
                        evidence={"locator": f"§ {index}"},
                    )
                )
            for target in (meeting, other):
                session.add(
                    TranscriptSegment(
                        meeting=target,
                        sequence=75,
                        start_ms=0,
                        end_ms=0,
                        text="我們同意這週五上線。" if target is meeting else "不同意",
                        evidence={"locator": "§ 75"},
                    )
                )
            session.flush()
            url = f"/api/v1/meetings/{meeting.id}/review-candidates"
        response = client.get(url)
        assert response.status_code == 200
        result = response.json()
        assert result["scanned"] == result["total"] == 76
        assert len(result["items"]) == 20
        more = client.get(url, params={"limit": 80}).json()
        assert len(more["items"]) == 76 and more["items"][:20] == result["items"]
        first = result["items"][0]
        assert first["passage"]["text"] == "我們同意這週五上線。"
        assert first["passage"]["start_ms"] is None
        assert first["reasons"] == ["decision", "date"]
        assert client.get(url).json() == result
        assert client.get("/api/v1/meetings/missing/review-candidates").status_code == 404


@pytest.fixture
def local(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    settings = get_settings()
    monkeypatch.setattr(settings, "text_only", True)
    origin = f"http://127.0.0.1:{settings.port}"
    with TestClient(
        app, base_url=origin, client=("127.0.0.1", 1122), headers={"origin": origin}
    ) as browser:
        yield browser


def seed() -> tuple[str, str, str]:
    with SessionLocal.begin() as db:
        meeting = Meeting(title="Local review", speaker_mode="written", status="ready")
        rows = [
            TranscriptSegment(
                meeting=meeting,
                text="明天上線。",
                sequence=i,
                start_ms=0,
                end_ms=0,
                evidence={"locator": f"§ {i}", "assignment": "existing"},
            )
            for i in range(2)
        ]
        db.add(meeting)
        db.flush()
        return meeting.id, rows[0].id, rows[1].id


def test_confirm_only_removes_one_local_candidate_and_preserves_ai_state(local: TestClient):
    mid, first, second = seed()
    root = f"/api/v1/meetings/{mid}"
    url = root + "/review-candidates"
    original = local.get(url).json()
    review = {"id": "prior", "findings": [{"segment_id": first, "quote": "明天"}]}
    with SessionLocal.begin() as db:
        source = transcript(db, mid)
        modified = db.get_one(Meeting, mid).updated_at
        db.add(Processing(meeting_id=mid, review=review))
    payload = {"id": first, "before": "明天上線。", "revision": None}
    for _ in range(2):
        response = local.post(url + "/confirm", json=payload)
        assert response.status_code == 200
        assert response.json() == {"confirmed": True}
        assert response.headers["Cache-Control"] == "no-store"
        queue = local.get(url).json()
        assert queue == {**original, "total": 1, "items": original["items"][1:]}
        assert queue["items"][0]["passage"]["id"] == second
    with SessionLocal() as db:
        assert transcript(db, mid) == source
        assert db.get_one(Meeting, mid).updated_at == modified
        assert db.scalar(select(EntityRevision).where(EntityRevision.entity_id == mid)) is None
        state = db.get_one(Processing, mid)
        assert state.review == review and state.job == {} and state.status == "idle"
        evidence = db.get_one(TranscriptSegment, first).evidence
        assert evidence.keys() == {"locator", "assignment", "candidate_confirmed"}
        assert evidence["locator"] == "§ 0" and evidence["assignment"] == "existing"
    assert local.get(root + "/transcript-edits/" + first).json() == {
        "text": "明天上線。",
        "revision": None,
        "history": [],
    }


def test_confirmation_expires_on_edit_and_restore(local: TestClient):
    mid, key, _ = seed()
    root = f"/api/v1/meetings/{mid}"
    url = root + "/review-candidates"
    initial = {"id": key, "before": "明天上線。", "revision": None}
    current = initial
    for replacement in ["週五上線。", "明天上線。"]:
        assert local.post(url + "/confirm", json=current).is_success
        assert local.get(url).json()["total"] == 1
        revision = str(uuid4())
        change = {"request_id": revision, "edits": [{**current, "text": replacement}]}
        assert local.post(root + "/transcript-edits", json=change).is_success
        assert local.post(url + "/confirm", json=initial).status_code == 409
        queue = local.get(url).json()
        assert queue["total"] == 2 and queue["revisions"][key] == revision
        current = {"id": key, "before": replacement, "revision": revision}


def test_confirm_rejects_stale_or_unavailable_sources(
    local: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    mid, key, _ = seed()
    _, unrelated, _ = seed()
    url = f"/api/v1/meetings/{mid}/review-candidates"
    confirm = url + "/confirm"
    payload = {"id": key, "before": "明天上線。", "revision": None}
    for change in [{"id": unrelated}, {"before": "明天"}, {"revision": "old"}]:
        assert local.post(confirm, json=payload | change).status_code == 409
    assert local.post(confirm, json=payload | {"text": "修改"}).status_code == 422
    assert local.post(confirm + "?case_id=missing", json=payload).status_code == 409
    wrong = {"origin": "https://other.invalid"}
    assert local.post(confirm, json=payload, headers=wrong).status_code == 403
    with SessionLocal.begin() as db:
        db.add(PendingMeetingCleanup(meeting_id=mid))
    assert local.post(confirm, json=payload).status_code == 409
    with SessionLocal.begin() as db:
        db.delete(db.get_one(PendingMeetingCleanup, mid))
        assert db.get(Processing, mid) is None
    monkeypatch.setattr(get_settings(), "text_only", False)
    assert local.post(confirm, json=payload).status_code == 403
    assert local.get(url).json()["total"] == 2
