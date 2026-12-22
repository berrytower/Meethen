from collections.abc import Iterator
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from meethen.config import get_settings
from meethen.db import SessionLocal
from meethen.learned_terms import _difference
from meethen.main import app
from meethen.models import EntityRevision, Meeting, PendingMeetingCleanup, TranscriptSegment


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ("小張負責", "阿明負責"),
        ("本週五交件", "下週三交件"),
        ("預算二十萬", "預算三十萬"),
        ("我們同意", "我們不同意"),
        ("這件事我來處理。", "請明早寄出文件。"),
    ],
)
def test_sensitive_changes_are_not_spellings(before: str, after: str) -> None:
    assert _difference(before, after) is None


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    settings = get_settings()
    monkeypatch.setattr(settings, "text_only", True)
    origin = f"http://127.0.0.1:{settings.port}"
    with TestClient(
        app, base_url=origin, client=("127.0.0.1", 1122), headers={"origin": origin}
    ) as local:
        yield local


def seed(mode: str = "written", status: str = "ready") -> tuple[str, str, str]:
    with SessionLocal.begin() as session:
        meeting = Meeting(title="Example", speaker_mode=mode, status=status)
        a, b = [
            TranscriptSegment(
                meeting=meeting,
                text=text,
                sequence=i,
                start_ms=i,
                end_ms=i + 1,
                evidence={"locator": "§1"},
            )
            for i, text in enumerate(("甲", "乙"))
        ]
        session.add(meeting)
        session.flush()
        return f"/api/v1/meetings/{meeting.id}", a.id, b.id


def edit(
    key: str, before: str = "甲", text: str = "丙", revision: str | None = None
) -> dict[str, str | None]:
    return dict(id=key, before=before, text=text, revision=revision)


@pytest.mark.parametrize("mode", ["whisper", "captions", "written"])
def test_edit_retry_restore_and_delete(client: TestClient, mode: str) -> None:
    root, a, b = seed(mode, "failed" if mode == "whisper" else "ready")
    url = root + "/transcript-edits"
    path = url + "/" + a
    initial = client.get(root + "/review-candidates").json()["version"]
    assert client.get(path).json() == dict(text="甲", revision=None, history=[])
    first, second = str(uuid4()), str(uuid4())
    payload = dict(request_id=first, edits=[edit(a), edit(b, "乙", "丁")])
    assert client.post(url, json=payload).json() == {"changed": 2}
    assert client.post(url, json=payload).json() == {"changed": 2}
    assert client.get(path).json() == dict(text="丙", revision=first, history=["甲"])
    assert client.post(url, json=dict(request_id=first, edits=[edit(a)])).status_code == 409
    restore = dict(
        request_id=second, edits=[edit(a, "丙", "甲", first), edit(b, "丁", "乙", first)]
    )
    assert client.post(url, json=restore).json() == {"changed": 2}
    assert client.post(url, json=payload).json() == {"changed": 2}
    assert client.post(url, json=dict(request_id=str(uuid4()), edits=[edit(a)])).status_code == 409
    assert client.get(path).json() == dict(text="甲", revision=second, history=["丙", "甲"])
    assert client.get(root + "/review-candidates").json()["version"] != initial
    with SessionLocal() as session:
        row = session.get(TranscriptSegment, a)
        assert row and row.evidence["correction"] == second and row.evidence["locator"] == "§1"
        assert not row.evidence["reviewed"] and not row.evidence["hidden"]
    assert client.delete(root + "/permanent").status_code == 204
    with SessionLocal() as session:
        for key in [first, second]:
            assert session.get(EntityRevision, key) is None


def test_atomic_conflict_and_scope(client: TestClient) -> None:
    root, a, b = seed()
    _, other, _ = seed()
    url = root + "/transcript-edits"
    assert client.get(url + "/" + other).status_code == 404
    for last, status in [(other, 409), (b, 409), (a, 422)]:
        payload = dict(request_id=str(uuid4()), edits=[edit(a), edit(last)])
        assert client.post(url, json=payload).status_code == status
    assert client.get(url + "/" + a).json() == dict(text="甲", revision=None, history=[])


def test_learned_spelling_follows_restore_and_forget(client: TestClient) -> None:
    root, key, _ = seed()
    other, target, _ = seed()
    old, new = "請開米聽。", "請開Meethen。"
    with SessionLocal.begin() as session:
        for k in (key, target):
            row = session.get(TranscriptSegment, k)
            assert row
            row.text = old
    url = root + "/transcript-edits"
    settings = "/api/v1/meetings/learned-terms/"
    hints = other + "/learned-terms"
    first = str(uuid4())
    batch = dict(request_id=first, edits=[edit(key, old, new)])
    assert client.post(url, json=batch).is_success
    assert client.get(hints).json()[0]["replacement"] == "Meethen"
    assert client.post(
        url, json=dict(request_id=str(uuid4()), edits=[edit(key, new, old, first)])
    ).is_success
    assert client.get(hints).json() == []
    batch["request_id"] = str(uuid4())
    batch["edits"] = [edit(key, old, new, client.get(url + "/" + key).json()["revision"])]
    assert client.post(url, json=batch).is_success
    change = dict(original="米聽", replacement="Meethen", value="MeetHen")
    assert client.post(settings + "update", json=change).is_success
    assert client.get(hints).json()[0]["replacement"] == "MeetHen"
    assert client.post(
        settings + "update", json=change | dict(replacement="MeetHen", value=None)
    ).is_success
    assert client.get(hints).json() == []
    assert client.post(url, json=batch).is_success
    assert client.get(url + "/" + key).json()["text"] == new


def test_disabled_and_pending(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    for root, a, _ in [seed("none"), seed(status="queued")]:
        url = root + "/transcript-edits"
        payload = dict(request_id=str(uuid4()), edits=[edit(a)])
        assert client.post(url, json=payload).status_code in (404, 409)
    root, a, _ = seed()
    url = root + "/transcript-edits"
    payload = dict(request_id=str(uuid4()), edits=[edit(a)])
    assert (
        client.post(url, json=payload, headers={"origin": "https://other.invalid"}).status_code
        == 403
    )
    with SessionLocal.begin() as session:
        session.add(PendingMeetingCleanup(meeting_id=root.split("/")[-1]))
    assert client.post(url, json=payload).status_code == 409
    with SessionLocal.begin() as session:
        pending = session.get(PendingMeetingCleanup, root.split("/")[-1])
        assert pending
        session.delete(pending)
    monkeypatch.setattr(get_settings(), "text_only", False)
    assert client.get(url + "/" + a).status_code == 403


def test_hide_keeps_original_audio_timing_and_restores_once(client: TestClient) -> None:
    root, a, b = seed("whisper")
    url = root + "/transcript-edits"
    previous = client.get(root + "/transcript").json()
    key = str(uuid4())
    hide = dict(request_id=key, edits=[dict(**edit(a, "甲", ""), hide=True)])
    assert client.post(url, json=hide).is_success
    assert client.post(url, json=hide).is_success
    assert client.get(root + "/transcript").json() == previous[1:]
    assert client.get(root + "/review-candidates").json()["hidden"] == 1
    assert client.get(root + f"/transcript/{a}/context").status_code == 404
    assert client.get(root + f"/transcript/{b}/context").json()["before"] == []
    assert client.get(root + "/hidden-passages").json() == [
        dict(id=a, text="甲", number=1, revision=key)
    ]
    assert client.get(root + "/hidden-passages?case_id=missing").status_code == 409
    assert (
        client.post(
            url, json=dict(request_id=str(uuid4()), edits=[edit(a, "", "篡改", key)])
        ).status_code
        == 409
    )
    restore = dict(request_id=str(uuid4()), edits=[edit(a, "", "甲", key)])
    assert client.post(url, json=restore).is_success
    assert client.post(url, json={**restore, "request_id": str(uuid4())}).status_code == 409
    assert client.get(root + "/transcript").json() == previous
    assert client.get(root + "/hidden-passages").json() == []


def test_human_edit_closes_repeat_flag_and_learned_hint_for_that_passage(
    client: TestClient,
) -> None:
    source, key, _ = seed()
    mid, a, b = seed()
    old = "請開米聽。"
    with SessionLocal.begin() as db:
        for sid in (a, b, key):
            db.get_one(TranscriptSegment, sid).text = old

    def write(url: str, sid: str, new: str) -> None:
        assert client.post(
            url + "/transcript-edits",
            json=dict(request_id=str(uuid4()), edits=[edit(sid, old, new)]),
        ).is_success

    write(source, key, "請開Meethen。")
    assert len(client.get(mid + "/learned-terms").json()) == 2
    write(mid, a, "我們不同意週五開米聽。")
    assert [h["passage"]["id"] for h in client.get(mid + "/learned-terms").json()] == [b]
    assert not client.get(mid + "/review-candidates").json()["items"]
    assert client.delete(source + "/permanent").status_code == 204
    assert client.delete(mid + "/permanent").status_code == 204
