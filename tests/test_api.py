from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from meethen import api as api_module
from meethen.db import SessionLocal, create_schema, get_session
from meethen.main import app
from meethen.models import ActionItem, Meeting, Speaker, TranscriptSegment, new_id
from pytest import mark

from .fixtures.demo_seed import seed_demo


def test_health_dashboard_and_seeded_evidence() -> None:
    create_schema()
    with SessionLocal() as session:
        # Search and case tests may already have added meetings to the suite database.
        active = {row.id for row in session.query(Meeting.id).filter(Meeting.status != "archived")}
    meeting_id = seed_demo()

    with TestClient(app) as client:
        health = client.get("/healthz")
        dashboard = client.get("/api/v1/dashboard")
        meeting = client.get(f"/api/v1/meetings/{meeting_id}")
        transcript = client.get(f"/api/v1/meetings/{meeting_id}/transcript")

    assert health.status_code == 200
    assert health.json()["status"] == "ok"
    assert dashboard.json()["meetings"] == len(active | {meeting_id})
    task = meeting.json()["action_items"][0]
    speech = next(s for s in transcript.json() if s["id"] in task["evidence_segment_ids"])
    assert task["task"] in speech["text"] and "2026 年 9 月 5 日" in speech["text"]
    assert task["due_date"] == "2026-09-05"
    decision = next(item for item in meeting.json()["decisions"] if "可追溯" in item["statement"])
    assert transcript.json()[2]["id"] in decision["evidence_segment_ids"]
    assert transcript.json()[0]["speaker"]["display_name"] == "怡君"


def test_missing_recording_exports_use_only_the_committed_transcript() -> None:
    create_schema()
    with SessionLocal() as session, TestClient(app) as client:
        meeting = Meeting(
            title="核對舊錄音",
            status="ready",
            analysis_provider="transcript",
            summary="私人手稿",
            segments=[
                TranscriptSegment(sequence=i, start_ms=i * 1000, end_ms=i * 1000 + 900, text=text)
                for i, text in enumerate(["僅核准兩店。", "下週再討論。"])
            ],
        )
        unknown = Speaker(label="未辨識講者", source="manual", meeting=meeting)
        meeting.segments[0].speaker = unknown
        session.add(meeting)
        session.commit()
        path = f"/api/v1/meetings/{meeting.id}/exports/"
        assert client.get(path + "md").status_code == 404
        meeting.duration_ms = 2000
        session.flush()
        assert client.get(path + "md").status_code == 404
        session.commit()
        for fmt in ("md", "srt", "vtt"):
            response = client.get(path + fmt)
            assert response.status_code == 200
            assert response.headers["content-disposition"].endswith("." + fmt)
            assert response.text.index("僅核准兩店。") < response.text.index("下週再討論。")
            assert "私人手稿" not in response.text
            assert "未辨識講者" in response.text
            for language, name in (("en", "Unidentified speaker"), ("zh-CN", "未识别发言人")):
                translated = client.get(path + fmt, params={"language": language}).text
                assert name in translated and "未辨識講者" not in translated
                assert "僅核准兩店。" in translated

        transcript = f"/api/v1/meetings/{meeting.id}/transcript"
        assert client.get(transcript).json()[0]["speaker"]["unidentified"] is True
        unknown.display_name = "Lin"
        session.commit()
        assert client.get(transcript).json()[0]["speaker"]["unidentified"] is False
        assert "Lin" in client.get(path + "md?language=en").text
        unknown.display_name = None
        unknown.source = "captions"
        session.commit()
        assert client.get(transcript).json()[0]["speaker"]["unidentified"] is False
        assert "未辨識講者" in client.get(path + "md?language=en").text
        assert client.get(path + "json").status_code == 404
        assert client.get(path + "unknown").status_code == 404
        assert not (api_module.get_settings().runs_dir / meeting.id).exists()


def test_rendered_files_are_not_published_until_commit(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    create_schema()
    settings = api_module.Settings(data_dir=tmp_path)
    with SessionLocal() as session, TestClient(app) as client:
        monkeypatch.setitem(app.dependency_overrides, api_module.get_settings, lambda: settings)
        meeting = Meeting(title="轉錄中", status="aligning")
        session.add(meeting)
        session.commit()
        path = f"/api/v1/meetings/{meeting.id}/exports/"
        folder = settings.runs_dir / meeting.id
        (folder / "analysis").mkdir(parents=True)
        for name in (
            "transcript.md",
            "transcript.srt",
            "transcript.vtt",
            "analysis/meeting-record.json",
        ):
            (folder / name).write_bytes(b"original")
        for fmt in ("md", "srt", "vtt", "json"):
            assert client.get(path + fmt).status_code == 404
        meeting.duration_ms = 1000
        meeting.status = "ready"
        session.flush()
        for fmt in ("md", "srt", "vtt", "json"):
            assert client.get(path + fmt).status_code == 404
        session.commit()
        for fmt in ("md", "srt", "vtt", "json"):
            assert client.get(path + fmt).content == b"original"


def test_invalid_upload_is_rejected_before_persistence() -> None:
    create_schema()
    with TestClient(app) as client:
        response = client.post(
            "/api/v1/meetings",
            files={"media": ("unsafe.exe", b"not media", "application/octet-stream")},
        )

    assert response.status_code == 415


def test_teams_speaker_mode_requires_a_teams_file() -> None:
    create_schema()
    with TestClient(app) as client:
        response = client.post(
            "/api/v1/meetings",
            data={"speaker_mode": "teams"},
            files={"media": ("meeting.wav", b"synthetic", "audio/wav")},
        )

    assert response.status_code == 422


def test_unconfigured_speakers_are_rejected_before_saving(monkeypatch: pytest.MonkeyPatch) -> None:
    create_schema()
    monkeypatch.setattr(api_module, "diarization_status", lambda _: {"configured": False})

    async def should_not_save(*args: object) -> str:
        pytest.fail("An unconfigured upload must not persist media")

    monkeypatch.setattr(api_module, "_save_upload", should_not_save)
    with TestClient(app) as client:
        before = client.get("/api/v1/meetings").json()
        response = client.post(
            "/api/v1/meetings",
            data={"speaker_mode": "pyannote"},
            files={"media": ("meeting.wav", b"synthetic", "audio/wav")},
        )
        after = client.get("/api/v1/meetings").json()
    assert response.status_code == 422
    assert response.json()["detail"] == "speaker_setup_required"
    assert before == after


def test_teams_attachment_does_not_require_pyannote(monkeypatch: pytest.MonkeyPatch) -> None:
    create_schema()
    monkeypatch.setattr(api_module, "diarization_status", lambda _: {"configured": False})
    with TestClient(app) as client:
        response = client.post(
            "/api/v1/meetings",
            data={"speaker_mode": "pyannote"},
            files={
                "media": ("meeting.wav", b"synthetic", "audio/wav"),
                "teams_transcript": ("meeting.vtt", b"WEBVTT\n", "text/vtt"),
            },
        )
        assert response.status_code == 202
        mid = response.json()["id"]
        meeting = client.get(f"/api/v1/meetings/{mid}").json()
        assert meeting["speaker_mode"] == "teams" and meeting["media_available"]
        assert meeting["media_filename"] == "meeting.wav"
        with SessionLocal() as session:
            row = session.get(Meeting, mid)
            assert row and row.media_path == f"media/{mid}/recording.wav"
            assert row.teams_path == f"media/{mid}/teams.vtt"
            assert (api_module.get_settings().data_dir / row.teams_path).read_bytes() == b"WEBVTT\n"


@pytest.mark.parametrize(
    "fault", ["attachment", "collision", "rollback", "unknown", "ack", "refresh"]
)
def test_recording_files_follow_the_committed_meeting(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fault: str
) -> None:
    create_schema()
    settings = api_module.Settings(data_dir=tmp_path)
    mid = new_id()
    monkeypatch.setattr(api_module, "uuid", SimpleNamespace(uuid4=lambda: mid))
    folder = settings.media_dir / mid
    media, attachment = folder / "recording.wav", folder / "teams.vtt"
    with SessionLocal() as session, TestClient(app, raise_server_exceptions=False) as client:
        monkeypatch.setitem(app.dependency_overrides, get_session, lambda: session)
        monkeypatch.setitem(app.dependency_overrides, api_module.get_settings, lambda: settings)
        commit = session.commit
        save = api_module._save_upload

        def fail(*args: object) -> None:
            raise OSError("interrupted")

        def interrupt_commit() -> None:
            session.flush()
            if fault == "ack":
                commit()
            fail()

        async def interrupt_attachment(upload, path, limit):
            if path == attachment:
                if fault == "collision":
                    path.write_bytes(b"existing")
                else:
                    limit = 1
            return await save(upload, path, limit)

        if fault in ("attachment", "collision"):
            monkeypatch.setattr(api_module, "_save_upload", interrupt_attachment)
        elif fault == "refresh":
            monkeypatch.setattr(session, "refresh", fail)
        else:
            monkeypatch.setattr(session, "commit", interrupt_commit)
            if fault == "unknown":
                monkeypatch.setattr(session, "rollback", fail)
        response = client.post(
            "/api/v1/meetings",
            files={
                "media": ("test.wav", b"recording", "audio/wav"),
                "teams_transcript": ("test.vtt", b"WEBVTT", "text/vtt"),
            },
        )
        assert response.status_code == (413 if fault == "attachment" else 500)
    with SessionLocal.begin() as check:
        row = check.get(Meeting, mid)
        if fault in ("refresh", "ack"):
            assert row and row.media_path and row.teams_path
            assert tmp_path / row.media_path == media and tmp_path / row.teams_path == attachment
            check.delete(row)
        else:
            assert not row
    if fault in ("refresh", "ack", "unknown"):
        assert media.read_bytes() == b"recording" and attachment.read_bytes() == b"WEBVTT"
    elif fault == "collision":
        assert not media.exists() and attachment.read_bytes() == b"existing"
    else:
        assert not folder.exists()


@pytest.mark.parametrize("fault", ["external", "traversal", "owner", "teams", "hardlink"])
def test_invalid_recording_is_never_served_or_deleted(tmp_path: Path, fault: str) -> None:
    create_schema()
    mid = new_id()
    root = api_module.get_settings().data_dir
    other = tmp_path / "external.wav"
    other.write_bytes(b"untouched")
    source = root / "media" / mid / "recording.wav"
    source.parent.mkdir()
    if fault == "external":
        stored = str(other)
    elif fault == "traversal":
        stored = f"media/{mid}/../{mid}/recording.wav"
        source.write_bytes(b"untouched")
    elif fault == "owner":
        source = root / "media" / new_id() / "recording.wav"
        source.parent.mkdir()
        source.write_bytes(b"untouched")
        stored = source.relative_to(root).as_posix()
    elif fault == "teams":
        source = source.with_name("teams.vtt")
        source.write_bytes(b"untouched")
        stored = source.relative_to(root).as_posix()
    else:
        source.hardlink_to(other)
        stored = source.relative_to(root).as_posix()
    with SessionLocal.begin() as session:
        session.add(Meeting(id=mid, title="Invalid path", status="ready", media_path=stored))
    with TestClient(app) as client:
        url = f"/api/v1/meetings/{mid}"
        assert not client.get(url).json()["media_available"]
        assert client.get(url + "/media").status_code == 404
        assert client.delete(url + "/media").status_code == 409
        assert other.read_bytes() == b"untouched"
        if fault != "external":
            assert source.read_bytes() == b"untouched"
        with SessionLocal.begin() as session:
            meeting = session.get(Meeting, mid)
            assert meeting and meeting.media_path == stored and meeting.media_deleted_at is None
            session.delete(meeting)


def test_action_review_can_clear_nullable_fields() -> None:
    create_schema()
    seed_demo()
    with TestClient(app) as client:
        action = client.get("/api/v1/action-items").json()[0]
        history_url = f"/api/v1/action-items/{action['id']}/history"
        previous = client.get(history_url).json()
        response = client.patch(
            f"/api/v1/action-items/{action['id']}",
            json={"review_status": "confirmed", "assignee": None, "due_date": None},
        )
        latest = client.get(history_url).json()

    assert response.status_code == 200
    assert response.json()["review_status"] == "confirmed"
    assert response.json()["assignee"] is None
    assert response.json()["due_date"] is None
    assert latest[:-1] == previous
    assert latest[-1]["before"] == {key: action[key] for key in latest[-1]["after"]}
    assert latest[-1]["after"] == {"review_status": "confirmed", "assignee": None, "due_date": None}
    assert latest[-1]["sources"] == []


def test_action_list_pages_across_300_items_with_stable_order(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    create_schema()
    url = "/api/v1/action-items"
    filters = {"query": "分頁測試"}
    date = datetime(2026, 9, 1, tzinfo=UTC)
    with SessionLocal() as session, TestClient(app) as client:
        monkeypatch.setitem(app.dependency_overrides, get_session, lambda: session)
        meeting = Meeting(title="清單分頁")
        ids = [f"page-{index:03}" for index in range(302)]
        session.add_all(
            [
                ActionItem(
                    id=item_id,
                    meeting=meeting,
                    task="分頁測試",
                    workflow_status="done" if index < 2 else "open",
                    created_at=date + timedelta(days=1) if index == 301 else date,
                )
                for index, item_id in reversed(list(enumerate(ids)))
            ]
        )
        session.flush()
        expected = [ids[-1], *ids[:-1]]
        first = client.get(url, params=filters)
        assert first.status_code == 200
        assert [item["id"] for item in first.json()] == expected[:300]
        last = client.get(url, params={**filters, "limit": 300, "offset": 300}).json()
        assert [item["id"] for item in last] == expected[300:]
        assert client.get(url, params={**filters, "offset": len(expected)}).json() == []
        done = client.get(
            url, params={**filters, "workflow_status": "done", "limit": 1, "offset": 1}
        ).json()
        assert [item["id"] for item in done] == [ids[1]]


@pytest.mark.parametrize("params", [{"limit": 0}, {"limit": 301}, {"offset": -1}])
def test_action_list_rejects_invalid_pagination(params: dict[str, int]) -> None:
    with TestClient(app) as client:
        assert client.get("/api/v1/action-items", params=params).status_code == 422


def test_summary_patch_persists_without_changing_source_evidence() -> None:
    create_schema()
    meeting_id = seed_demo()
    updated_summary = "會議紀錄先呈現摘要與待辦。\n需要核對時，再展開講者原話。"

    with TestClient(app) as client:
        before = client.get(f"/api/v1/meetings/{meeting_id}").json()
        transcript_before = client.get(f"/api/v1/meetings/{meeting_id}/transcript").json()
        response = client.patch(
            f"/api/v1/meetings/{meeting_id}",
            json={"summary": f"  {updated_summary}\n "},
        )

    assert response.status_code == 200
    assert response.json()["summary"] == updated_summary

    with TestClient(app) as client:
        saved = client.get(f"/api/v1/meetings/{meeting_id}").json()
        listed = next(
            item for item in client.get("/api/v1/meetings").json() if item["id"] == meeting_id
        )
        transcript_after = client.get(f"/api/v1/meetings/{meeting_id}/transcript").json()

    assert saved["summary"] == listed["summary"] == updated_summary
    assert transcript_after == transcript_before
    assert saved["decisions"] == before["decisions"]
    assert saved["action_items"] == before["action_items"]
    assert saved["title"] == before["title"]


@mark.parametrize("summary", ["", " \n\t ", "字" * 20_001], ids=["empty", "whitespace", "too-long"])
def test_summary_patch_rejects_blank_or_oversized_text(summary: str) -> None:
    create_schema()
    meeting_id = seed_demo()
    with TestClient(app) as client:
        before = client.get(f"/api/v1/meetings/{meeting_id}").json()["summary"]
        response = client.patch(f"/api/v1/meetings/{meeting_id}", json={"summary": summary})
        after = client.get(f"/api/v1/meetings/{meeting_id}").json()["summary"]

    assert response.status_code == 422
    assert any(error["loc"] == ["body", "summary"] for error in response.json()["detail"])
    assert after == before


def test_summary_patch_omitted_or_null_keeps_existing_summary() -> None:
    create_schema()
    meeting_id = seed_demo()
    with TestClient(app) as client:
        before = client.get(f"/api/v1/meetings/{meeting_id}").json()["summary"]
        omitted = client.patch(f"/api/v1/meetings/{meeting_id}", json={})
        explicit_null = client.patch(f"/api/v1/meetings/{meeting_id}", json={"summary": None})

    assert omitted.status_code == explicit_null.status_code == 200
    assert omitted.json()["summary"] == explicit_null.json()["summary"] == before
