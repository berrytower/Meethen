import hashlib
import wave
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from uuid import uuid4

import numpy as np
import pytest
from fastapi.testclient import TestClient
from meethen import backup, db
from meethen import people_audio as audio
from meethen.backup_preflight import preflight
from meethen.config import get_settings
from meethen.db import SessionLocal
from meethen.local_storage import StorageError
from meethen.main import app
from meethen.models import CaseFolder, CaseMeeting, Meeting, PipelineJob, TranscriptSegment
from meethen.people_hints import VoiceHints
from meethen.people_tables import VoiceSample
from meethen.processing_tables import Processing
from meethen.table_registry import Base
from meethen.transcript_store import stage_transcript
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session


@pytest.fixture
def isolated(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[None]:
    settings = get_settings()
    data = tmp_path / "live"
    data.mkdir()
    monkeypatch.setattr(settings, "data_dir", data)
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{data / 'live.db'}")
    engine = db._build_engine()
    monkeypatch.setitem(SessionLocal.kw, "bind", engine)
    Base.metadata.create_all(engine)
    try:
        yield
    finally:
        engine.dispose()


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    settings = get_settings()
    monkeypatch.setattr(settings, "text_only", True)
    origin = f"http://127.0.0.1:{settings.port}"
    with TestClient(
        app, base_url=origin, client=("127.0.0.1", 1122), headers={"origin": origin}
    ) as local:
        yield local


def seed(count: int, *, media: bool = False, unknown: bool = False) -> tuple[str, list[str]]:
    with SessionLocal.begin() as session:
        meeting = Meeting(title="Example", speaker_mode="whisper", status="ready")
        session.add(meeting)
        session.flush()
        if media:
            path = get_settings().media_dir / meeting.id / "recording.wav"
            meeting.media_filename = "test.wav"
            path.parent.mkdir(parents=True)
            with wave.open(str(path), "wb") as wav:
                wav.setparams((1, 2, 16000, 0, "NONE", ""))
                wav.writeframes(
                    (np.sin(np.arange(16000 * 3 * count) * 0.1) * 10000).astype("<i2").tobytes()
                )
            meeting.media_path = str(path)
            meeting.media_sha256 = hashlib.sha256(path.read_bytes()).hexdigest()
            session.add(
                PipelineJob(
                    meeting_id=meeting.id, stage="complete", status="complete", config_hash="test"
                )
            )
        stage_transcript(
            session,
            meeting,
            [
                {
                    "sequence": i,
                    "text": f"測試 {i} 孫先生",
                    "start": 3 * i,
                    "end": 3 * (i + 1),
                    "speaker": "未辨識講者" if unknown or i == 9 else "A",
                    "evidence": {"part_id": str(i // 8)},
                }
                for i in range(count)
            ],
            3 * count,
        )
        session.flush()
        return f"/api/v1/meetings/{meeting.id}", [r.id for r in meeting.segments]


people = "/api/v1/people"


def create(client: TestClient, remember: bool = False) -> str:
    return str(
        client.post(
            people, json={"name": "阿孫", "aliases": ["孫先生"], "remember": remember}
        ).json()["id"]
    )


def assign(client: TestClient, mid: str, ids: list[str], person: str) -> dict[str, Any]:
    path = mid + "/speakers"
    preview = client.get(path, params={"anchor": ids[0]}).json()
    result = client.post(
        path,
        json={
            "version": preview["version"],
            "anchor": ids[0],
            "ids": ids,
            "person_id": person,
            "revision": 1,
        },
    )
    assert result.status_code == 200, result.text
    return dict(result.json())


def test_written_export_localizes_only_cleared_speakers(client: TestClient) -> None:
    imported = client.post(
        "/api/v1/written-records",
        json={
            "title": "Speaker labels",
            "kind": "transcript",
            "passages": [
                {"speaker": "Lin", "text": "One."},
                {"speaker": "未辨識講者", "text": "Two."},
                {"text": "Three."},
            ],
        },
    ).json()
    mid = "/api/v1/meetings/" + imported["id"]
    anchor = client.get(mid + "/transcript").json()[0]["id"]
    path = mid + "/speakers"
    preview = client.get(path, params={"anchor": anchor}).json()
    result = client.post(
        path,
        json={
            "version": preview["version"],
            "anchor": anchor,
            "ids": [anchor],
            "person_id": None,
            "revision": None,
        },
    )
    assert result.status_code == 200, result.text
    for language, label in (("en", "Unidentified speaker"), ("zh-CN", "未识别发言人")):
        text = client.get(mid + "/exports/md", params={"language": language}).text
        assert f"## § 1 · {label}" in text
        assert "## § 2 · 未辨識講者" in text
        assert "## § 3\n" in text
    assert client.get(path).json()["undo"]["speaker"] is None


def test_partitioned_speaker_assignment_and_undo(client: TestClient) -> None:
    mid, ids = seed(10)
    meeting_id = mid.split("/")[-1]
    findings = [{"segment_id": ids[0], "quote": "測試"}]
    with SessionLocal.begin() as session:
        session.add(Processing(meeting_id=meeting_id, review={"findings": findings}))
    path = mid + "/speakers"
    profile = create(client)
    other = create(client)
    assert other != profile
    preview = client.get(path, params={"anchor": ids[0]}).json()
    assert [r["id"] for r in preview["rows"]] == ids[:8]
    body = {
        "version": preview["version"],
        "anchor": ids[0],
        "ids": [*ids[:7], ids[8]],
        "person_id": profile,
        "revision": 1,
    }
    assert client.post(path, json=body).status_code == 409
    assert assign(client, mid, ids[:7], profile)["changed"] == 7
    assert client.post(path, json={**body, "ids": ids[:7]}).status_code == 409
    assert len(client.get(path, params={"anchor": ids[7]}).json()["rows"]) == 1
    assert client.patch(
        people + "/" + profile, json={"name": "孫立", "aliases": ["孫先生"], "revision": 1}
    ).is_success
    passages = client.get(people + "/" + profile).json()["passages"]
    assert len([p for p in passages if p["spoken"] and p["meeting_id"] == mid.split("/")[-1]]) == 7
    assert any(p["id"] == ids[7] and not p["spoken"] for p in passages)
    assert client.get(mid + "/transcript").json()[0]["speaker"]["display_name"] == "孫立"
    undo = client.get(path).json()["undo"]
    assert client.post(path + "/undo", json={"change_id": undo["id"]}).json()["changed"] == 7
    assert client.post(path + "/undo", json={"change_id": undo["id"]}).status_code == 409
    with SessionLocal() as session:
        state = session.get_one(Processing, meeting_id)
        assert state.review["findings"] == findings
        assert set(state.job["changed"]) == set(ids[:7])
    assert all(r["speaker"]["label"] == "A" for r in client.get(mid + "/transcript").json()[:9])
    assert client.delete(mid + "/permanent").status_code == 204


@pytest.fixture
def model(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    file = tmp_path / "test"
    file.write_bytes(uuid4().bytes)
    monkeypatch.setattr(audio, "model_file", lambda diarize: file)
    monkeypatch.setattr(
        audio,
        "infer",
        lambda path, clips, diarize: (
            {"turns": [[0, 3000, "P1"], [3000, 6000, "P2"], [4000, 4500, "P1"]]}
            if diarize
            else {k: [1.0, 0.0] for k in clips}
        ),
    )


def test_diarization_source_and_overlap(client: TestClient, model: None) -> None:
    mid, ids = seed(4, media=True, unknown=True)
    assert len(client.get(mid + "/speakers", params={"anchor": ids[0]}).json()["rows"]) == 1
    person = create(client, True)
    assign(client, mid, [ids[2]], person)
    result = client.post(mid + "/speakers/diarize")
    assert result.json() == {"changed": 1, "overlap": 1}
    rows = client.get(mid + "/transcript").json()
    assert rows[0]["speaker"]["label"] == "P1"
    assert rows[1]["overlap"] and rows[1]["speaker"]["label"] == "未辨識講者"
    assert rows[2]["speaker"]["display_name"] == "阿孫"
    assert assign(client, mid, [ids[1]], person)["samples"] == 0
    assert client.delete(mid + "/permanent?voice_count=1&remove_voice=true").is_success


@pytest.mark.parametrize("remove", [True, False])
def test_samples_survive_deleted_media_and_detach_or_remove(
    isolated: None,
    client: TestClient,
    model: None,
    remove: bool,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    person = create(client, True)
    url = people + "/" + person
    meetings = [seed(n, media=True) for n in [5, 8, 6]]
    for mid, ids in meetings:
        assert assign(client, mid, ids, person)["samples"] == len(ids)
        assert assign(client, mid, [ids[0]], person)["samples"] == 0
    first, keys = meetings[0]
    middle = meetings[1][0]
    assert client.delete(first + "/media").is_success
    assert client.get(first + "/voice-count").json()["count"] == 5
    settings = get_settings()
    assert backup.create(settings, tmp_path / "after-media").voice_samples == 19
    assert client.delete(middle + "/permanent").status_code == 409
    assert client.delete(middle + f"/permanent?voice_count=8&remove_voice={remove}").is_success
    samples = client.get(url).json()["samples"]
    assert len(samples) == (11 if remove else 19)
    assert sum(s["meeting_id"] is None for s in samples) == (0 if remove else 8)
    assert all("features" not in s for s in samples)
    copies = tmp_path / "copies"
    copies.mkdir()
    saved = copies / "one"
    moved = tmp_path / "restored"
    assert backup.create(settings, saved).voice_samples == len(samples)
    report = backup.restore(saved, moved)
    assert report.voice_samples == len(samples)
    assert not (moved / "media" / first.split("/")[-1]).exists()
    assert not (moved / "media" / middle.split("/")[-1]).exists()
    engine = create_engine(f"sqlite:///{moved / backup.DATABASE}")
    try:
        with Session(engine) as session:
            assert session.get(Meeting, middle.split("/")[-1]) is None
            restored = list(session.scalars(select(VoiceSample)))
            assert {sample.id for sample in restored} == {s["id"] for s in samples}
            assert audio.match(session, "unavailable-version", restored[0].features) is None
            assert audio.match(session, restored[0].model, restored[0].features) == person
    finally:
        engine.dispose()
    if not remove:
        orphan = next(s for s in samples if s["meeting_id"] is None)
        assert orphan["segment_id"] is None and orphan["start_ms"] is None
        assert client.delete(url + "/voice?revision=1&sample_id=" + orphan["id"]).is_success
    test, passages = seed(2, media=True, unknown=True)
    assert (
        client.post(test + "/speakers/suggest?anchor=" + passages[0]).json()["person_id"] == person
    )
    assert assign(client, first, keys[:1], create(client, True))["samples"] == 0
    assert client.get(first + "/voice-count").json()["count"] == 4
    assert client.delete(url + f"/voice?revision={1 if remove else 2}").is_success
    assert client.get(url).json()["samples"] == []
    after = tmp_path / "after-forgetting"
    assert backup.create(settings, after).voice_samples == 0
    assert preflight(copies, after / backup.DATABASE) == 0
    assert f"僅備份有 {len(samples)}" in capsys.readouterr().out
    assert client.post(test + "/speakers/suggest?anchor=" + passages[0]).json()["person_id"] is None
    assert any(p["spoken"] for p in client.get(url).json()["passages"])
    for root in [first, test, meetings[2][0]]:
        assert client.delete(root + "/permanent").is_success


def test_forget_during_analysis_discards_late_sample(
    client: TestClient, model: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    mid, ids = seed(3, media=True)
    person = create(client, True)
    with SessionLocal.begin() as session:
        session.get_one(TranscriptSegment, ids[1]).evidence = {"part_id": "0", "estimated": True}
        session.get_one(TranscriptSegment, ids[2]).end_ms = 6100

    def infer(path: Path, clips: dict[str, bytes], diarize: bool) -> dict[str, list[int]]:
        assert list(clips) == [ids[0]]
        assert client.delete(people + "/" + person + "/voice?revision=1").is_success
        return {ids[0]: [1, 0]}

    monkeypatch.setattr(audio, "infer", infer)
    assert assign(client, mid, ids, person) == {"changed": 3, "samples": 0}
    with SessionLocal() as session:
        assert not session.scalar(select(VoiceSample).where(VoiceSample.person_id == person))
    assert client.delete(mid + "/permanent").is_success


def test_corrupt_voice_feature_is_not_portable(
    isolated: None, client: TestClient, model: None, tmp_path: Path
) -> None:
    mid, ids = seed(1, media=True)
    assign(client, mid, ids, create(client, True))
    with SessionLocal.begin() as session:
        sample = session.scalars(select(VoiceSample)).one()
        sample.features = bytes(len(sample.features))
    with pytest.raises(StorageError, match="聲音樣本"):
        backup.create(get_settings(), tmp_path / "invalid")


def test_only_changed_time_range_loses_its_feature(client: TestClient, model: None) -> None:
    mid, ids = seed(2, media=True)
    pid = create(client, True)
    assert assign(client, mid, ids, pid)["samples"] == 2
    with SessionLocal.begin() as session:
        session.get_one(TranscriptSegment, ids[0]).start_ms += 200
        session.get_one(TranscriptSegment, ids[1]).text = "更正原句"
    assert [s["segment_id"] for s in client.get(people + "/" + pid).json()["samples"]] == ids[1:]
    assert client.delete(mid + "/permanent?voice_count=1&remove_voice=true").is_success


def test_case_removal_keeps_assignment_but_discards_late_sample(
    client: TestClient, model: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    mid, ids = seed(1, media=True)
    person = create(client, True)
    key = mid.rsplit("/", 1)[1]
    case = str(uuid4())
    with SessionLocal.begin() as session:
        session.add(CaseFolder(id=case, title="Case"))
        session.flush()
        session.add(CaseMeeting(meeting_id=key, case_id=case, position=0))

    def infer(path: Path, clips: dict[str, bytes], diarize: bool) -> dict[str, list[int]]:
        with SessionLocal.begin() as session:
            session.delete(session.get_one(CaseMeeting, (case, key)))
        return {ids[0]: [1, 0]}

    monkeypatch.setattr(audio, "infer", infer)
    root = mid + "/speakers?case_id=" + case
    version = client.get(root + "&anchor=" + ids[0]).json()["version"]
    result = client.post(
        root,
        json={"version": version, "anchor": ids[0], "ids": ids, "person_id": person, "revision": 1},
    )
    assert result.json() == {"changed": 1, "samples": 0, "warning": "case_scope_changed"}
    assert client.get(mid + "/speakers?anchor=" + ids[0]).json()["person_id"] == person
    assert client.delete(mid + "/permanent").is_success


def test_background_suggestions_survive_restart_without_becoming_samples(
    isolated: None, client: TestClient, model: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    worker = VoiceHints()
    monkeypatch.setattr(app.state, "voice_hints", worker, raising=False)
    owner = create(client, True)
    first, a = seed(3, media=True, unknown=True)
    second, b = seed(2, media=True, unknown=True)
    assert assign(client, first, a[:1], owner)["samples"] == 1
    calls: list[list[str]] = []

    def infer(path: Path, clips: dict[str, bytes], diarize: bool) -> dict[str, list[float]]:
        calls.append(list(clips))
        return {sid: [1.0, 0.0] for sid in clips}

    monkeypatch.setattr(audio, "infer", infer)
    worker.tick()
    assert len(calls) == 2
    assert set(client.get(first + "/speakers/hints").json()["items"]) == set(a[1:])
    assert client.get(second + "/speakers/hints?case_id=unknown").status_code == 409
    result = client.get(second + "/speakers/hints").json()["items"]
    assert set(result) == set(b)
    assert result[b[0]]["person_id"] == owner
    assert client.get(second + "/voice-count").json() == {"count": 0}
    cache = get_settings().runs_dir / second.rsplit("/", 1)[1] / "voice-hints.json"
    assert owner not in cache.read_text() and "阿孫" not in cache.read_text()
    assert not any(
        "voice-hints" in f for f in backup.create(get_settings(), tmp_path / "save").checksums
    )
    worker = VoiceHints()
    worker.request(second.rsplit("/", 1)[1])
    worker.tick()
    assert len(calls) == 2

    def payload(index: int) -> dict[str, Any]:
        version = client.get(second + "/speakers?anchor=" + b[index]).json()["version"]
        return {
            "version": version,
            "ids": [b[index]],
            "anchor": b[index],
            "person_id": owner,
            "revision": 1,
            "hint_token": result[b[index]]["token"],
        }

    stale = payload(1)
    assert client.post(second + "/speakers", json=payload(0)).json()["samples"] == 1
    assert client.post(second + "/speakers", json=stale).status_code == 409
    worker.tick()
    assert client.get(second + "/voice-count").json()["count"] == 1
    assert client.delete(people + "/" + owner + "/voice?revision=1").is_success
    assert not client.get(second + "/speakers/hints").json()["items"]
    worker.tick()
    assert not cache.exists()


def test_no_guess_for_tie_and_discard_late_result_after_media_deletion(
    isolated: None, client: TestClient, model: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    worker = VoiceHints()
    monkeypatch.setattr(app.state, "voice_hints", worker, raising=False)
    mid, keys = seed(3, media=True, unknown=True)
    one, two = create(client, True), create(client, True)
    assign(client, mid, keys[:1], one)
    assign(client, mid, keys[1:2], two)
    worker.tick()
    assert client.get(mid + "/speakers/hints").json()["items"] == {}
    assert client.delete(people + "/" + two + "/voice?revision=1").is_success

    def infer(path: Path, clips: dict[str, bytes], diarize: bool) -> dict[str, list[int]]:
        assert client.delete(mid + "/media").is_success
        return {sid: [1, 0] for sid in clips}

    monkeypatch.setattr(audio, "infer", infer)
    worker.tick()
    assert client.get(mid + "/speakers/hints").json()["items"] == {}
    assert client.get(mid + "/voice-count").json() == {"count": 1}
    assert not (get_settings().runs_dir / mid.rsplit("/", 1)[1] / "voice-hints.json").exists()
