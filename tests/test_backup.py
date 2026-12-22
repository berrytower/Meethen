"""No shared test database, no model calls. Reopen a moved copy in a fresh API process."""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import threading
import wave
from contextlib import closing
from pathlib import Path
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from meethen import backup
from meethen.config import Settings
from meethen.evidence import sha256_file
from meethen.local_storage import StorageError

API = "/api/v1"
SECRET = "synthetic-account-private"
RECORDING = "18f45295-58a4-4f67-ad88-8c561db92e44"
QUOTE = "週五先測右側按鈕。"


def _seed(client: TestClient, data: Path, context: Path) -> None:
    from meethen.db import SessionLocal
    from meethen.models import Meeting, PipelineJob

    media = data / "media" / RECORDING
    media.mkdir()
    sound = media / "舊錄音.wav"
    with wave.open(str(sound), "wb") as stream:
        stream.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        stream.writeframes(bytes(1600))
    teams = media / "附件.vtt"
    teams.write_text("WEBVTT\n", encoding="utf-8")
    outputs = data / "runs" / RECORDING
    outputs.mkdir()
    (outputs / "transcript.md").write_text(QUOTE, encoding="utf-8")
    for secret in (data / ".env", media / "other.wav", outputs / "subscription.sqlite3"):
        secret.write_text(SECRET, encoding="utf-8")
    with SessionLocal.begin() as session:
        session.add(
            Meeting(
                id=RECORDING,
                title="舊會議",
                media_filename=sound.name,
                media_path=str(sound),
                media_sha256=sha256_file(sound),
                teams_path=str(teams),
                analysis_provider="codex",
            )
        )
        session.flush()
        session.add(
            PipelineJob(
                meeting_id=RECORDING,
                config_hash="test",
                status="running",
                subscription_client=SECRET,
                analysis_consent_sha256=SECRET,
            )
        )
    # This original installation stores absolute paths and keeps SQLite outside data_dir.
    audio = client.get(f"{API}/meetings/{RECORDING}/media", headers={"Range": "bytes=0-3"})
    assert audio.status_code == 206 and audio.content == b"RIFF"
    written = client.post(
        API + "/written-records",
        json={
            "title": "書面補充",
            "passages": [{"text": QUOTE, "locator": "§2"}],
        },
    ).json()
    mid = written["id"]
    sid = client.get(f"{API}/meetings/{mid}/transcript").json()[0]["id"]
    folder = client.post(API + "/cases", json={"title": "交接", "meeting_ids": [mid]}).json()
    action = client.post(
        API + "/action-items/from-passage",
        json={
            "confirmed": True,
            "request_id": str(uuid4()),
            "case_id": folder["id"],
            "task": "確認廠商報價",
            "segment_id": sid,
        },
    ).json()
    client.post(
        f"{API}/action-items/{action['id']}/progress",
        json={
            "confirmed": True,
            "request_id": str(uuid4()),
            "case_id": folder["id"],
            "body": "廠商預計週五報價。",
            "expected_updated_at": action["updated_at"],
        },
    ).raise_for_status()
    context.write_text(
        json.dumps({"case": folder["id"], "meeting": mid, "source": sid, "action": action["id"]}),
        encoding="utf-8",
    )


def _check(client: TestClient, data: Path, context: Path) -> None:
    saved = json.loads(context.read_text(encoding="utf-8"))
    case_id = saved["case"]
    folder = client.get(f"{API}/cases/{case_id}").json()
    assert folder["title"] == "交接" and folder["version"] == 1
    (action,) = client.get(API + "/action-items", params={"case_id": case_id}).json()
    assert action["id"] == saved["action"] and action["workflow_status"] == "open"
    assert action["evidence_segment_ids"] == [saved["source"]]
    assert action["followup"]["body"] == "廠商預計週五報價。"
    assert "status" not in action["followup"]
    (passage,) = client.get(f"{API}/meetings/{saved['meeting']}/transcript").json()
    assert passage["id"] == saved["source"] and passage["text"] == QUOTE
    audio = client.get(f"{API}/meetings/{RECORDING}/media", headers={"Range": "bytes=0-3"})
    assert audio.status_code == 206 and audio.content == b"RIFF"
    assert client.get(f"{API}/meetings/{RECORDING}/exports/md").text == QUOTE
    with closing(sqlite3.connect(data / backup.DATABASE)) as db:
        name, status, media, teams = db.execute(
            "SELECT title,status,media_path,teams_path FROM meetings WHERE id=?", (RECORDING,)
        ).fetchone()
        assert (name, status) == ("寫入 WAL", "failed")
        assert media == f"media/{RECORDING}/recording.wav"
        assert teams == f"media/{RECORDING}/teams.vtt"
        assert (data / teams).read_bytes().startswith(b"WEBVTT")
        assert db.execute(
            "SELECT status,subscription_client,analysis_consent_sha256 FROM pipeline_jobs"
        ).fetchone() == ("failed", None, None)


def _progress(client: TestClient, context: Path) -> None:
    """Edits to a case and its tasks must not appear in an earlier snapshot."""
    saved = json.loads(context.read_text(encoding="utf-8"))
    case_id = saved["case"]
    client.put(
        f"{API}/cases/{case_id}",
        json={"expected_version": 1, "title": "後續討論", "meeting_ids": [saved["meeting"]]},
    ).raise_for_status()
    client.post(
        API + "/action-items/from-passage",
        json={
            "confirmed": True,
            "request_id": str(uuid4()),
            "case_id": case_id,
            "task": "確認時間",
            "segment_id": saved["source"],
        },
    ).raise_for_status()


def test_moving_a_live_wal_database_preserves_case_citations_and_audio(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data, source = tmp_path / "old", tmp_path / "other-name.sqlite"
    archive, target = tmp_path / "copies" / "snapshot", tmp_path / "新位置"
    archive.parent.mkdir()
    inspect = ["preflight", str(archive.parent), "--database", str(source)]
    context = tmp_path / "context.json"

    def api(mode: str, root: Path, database: Path) -> None:
        env = {
            **os.environ,
            "PYTHONPATH": str(Path(backup.__file__).resolve().parents[1]),
            "MEETHEN_DATABASE_URL": f"sqlite:///{database}",
            "MEETHEN_DATA_DIR": str(root),
            "MEETHEN_EMBEDDED_WORKER": "false",
            "MEETHEN_CHATGPT_HOME": str(root / "private"),
        }
        subprocess.run(
            [sys.executable, __file__, mode, str(context)],
            env=env,
            cwd=tmp_path,
            timeout=45,
            check=True,
        )

    api("seed", data, source)
    with closing(sqlite3.connect(source)) as original:
        original.execute("UPDATE meetings SET title=? WHERE id=?", ("寫入 WAL", RECORDING))
        original.commit()
        assert Path(str(source) + "-wal").stat().st_size > 0
        report = backup.create(Settings(data_dir=data, database_url=f"sqlite:///{source}"), archive)
        assert report.meetings == 2 and report.paused_jobs == 1
        assert original.execute(
            "SELECT status,subscription_client FROM pipeline_jobs"
        ).fetchone() == ("running", SECRET)
        assert backup.main(inspect) == 2
        assert "差異未知" in capsys.readouterr().out
    assert backup.main(inspect) == 0
    assert "沒有差異" in capsys.readouterr().out
    api("progress", data, source)
    original_hash = sha256_file(source)
    assert backup.main(inspect) == 0
    result = capsys.readouterr().out
    assert "案件　目前新增 0，已變動 1" in result
    assert "待辦　目前新增 1，已變動 0" in result
    assert all(word not in result for word in (SECRET, QUOTE, RECORDING, "後續討論", "確認時間"))
    assert sha256_file(source) == original_hash
    assert all(
        SECRET.encode() not in file.read_bytes() for file in archive.rglob("*") if file.is_file()
    )
    data.rename(tmp_path / "retired")
    assert backup.main(["verify", str(archive)]) == 0
    assert backup.main(["restore", str(archive), str(target)]) == 0
    moved = target.rename(tmp_path / "搬移後")
    api("check", moved, moved / backup.DATABASE)
    second = backup.create(
        Settings(data_dir=moved, database_url=f"sqlite:///{moved / backup.DATABASE}"),
        tmp_path / "second",
    )
    for filename in ("teams.vtt", "recording.wav"):
        entry = f"media/{RECORDING}/{filename}"
        assert second.checksums[entry] == report.checksums[entry]
    assert sha256_file(source) == original_hash
    assert backup.verify(archive) == report


@pytest.fixture
def recording(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "data"
    folder = root / "media" / "legacy"
    folder.mkdir(parents=True)
    media = folder / "test.wav"
    media.write_bytes(b"recording")
    from meethen.models import Meeting, PipelineJob
    from meethen.table_registry import Base
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session

    database = root / "source.db"
    engine = create_engine(f"sqlite:///{database}")
    try:
        Base.metadata.create_all(engine)
        with Session(engine) as session:
            session.add(
                Meeting(
                    id="legacy",
                    title="Example",
                    media_path=str(media),
                    media_sha256=sha256_file(media),
                )
            )
            session.flush()
            session.add(PipelineJob(meeting_id="legacy", config_hash="synthetic"))
            session.commit()
    finally:
        engine.dispose()
    monkeypatch.setenv("MEETHEN_DATABASE_URL", f"sqlite:///{database}")
    monkeypatch.setenv("MEETHEN_DATA_DIR", str(root))
    return media


def test_portable_copies_do_not_preload_managed_models(
    recording: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from meethen import workspace_preferences, workspace_preload
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    root = recording.parents[2]
    archive, restored = tmp_path / "archive", tmp_path / "restored"
    selected = {"llm": "managed:test", "preload": True, "revision": 4}
    with closing(sqlite3.connect(root / "source.db")) as db:
        db.execute(
            "INSERT INTO workspace_settings VALUES ('preferences', ?)", (json.dumps(selected),)
        )
        db.commit()
        report = backup.create(Settings(), archive)
        assert (
            json.loads(db.execute("SELECT value FROM workspace_settings").fetchone()[0]) == selected
        )

    # An older backup may still include the source installation's preload setting.
    with closing(sqlite3.connect(archive / backup.DATABASE)) as db:
        prefs = json.loads(db.execute("SELECT value FROM workspace_settings").fetchone()[0])
        assert prefs["llm"] == selected["llm"] and prefs["preload"] is False
        db.execute("UPDATE workspace_settings SET value=?", (json.dumps(selected),))
        db.commit()
    report.checksums[backup.DATABASE] = sha256_file(archive / backup.DATABASE)
    (archive / backup.MANIFEST).write_text(report.model_dump_json(), encoding="utf-8")
    backup.restore(archive, restored)
    engine = create_engine(f"sqlite:///{restored / backup.DATABASE}")
    try:
        monkeypatch.setattr(workspace_preferences, "SessionLocal", sessionmaker(engine))
        lease = MagicMock()
        monkeypatch.setattr(workspace_preload, "model_lease", lease)
        monkeypatch.setattr(threading.Thread, "start", threading.Thread.run)
        workspace_preload.start_preload(threading.Event())
        lease.assert_not_called()
        assert workspace_preferences.preferences()["llm"] == selected["llm"]
        assert workspace_preferences.preferences()["preload"] is False
        with closing(sqlite3.connect(restored / backup.DATABASE)) as db:
            assert db.execute("SELECT status FROM pipeline_jobs").fetchall() == [("failed",)]
    finally:
        engine.dispose()


@pytest.mark.parametrize("fault", ["missing", "checksum", "escape", "link", "foreign_key"])
def test_source_failure_never_publishes_partial_backup(
    recording: Path, tmp_path: Path, fault: str
) -> None:
    if fault == "missing":
        recording.rename(recording.with_suffix(".gone"))
    elif fault == "checksum":
        recording.write_bytes(b"different")
    elif fault == "link":
        (tmp_path / "alias").hardlink_to(recording)
    else:
        with closing(sqlite3.connect(recording.parents[2] / "source.db")) as db:
            if fault == "escape":
                other = tmp_path / "other.wav"
                other.write_bytes(recording.read_bytes())
                db.execute("UPDATE meetings SET media_path=?", (str(other),))
            else:
                db.execute("UPDATE pipeline_jobs SET meeting_id='missing'")
            db.commit()
    archive = tmp_path / "backup"
    assert backup.main(["create", str(archive)]) == 1
    assert not archive.exists()


@pytest.mark.parametrize(
    "fault",
    ["missing", "checksum", "escape", "corrupt", "invalid_path", "absolute", "extra", "database"],
)
def test_damaged_archive_is_rejected_before_restore(
    recording: Path, tmp_path: Path, fault: str
) -> None:
    archive, target = tmp_path / "backup", tmp_path / "new"
    assert backup.main(["create", str(archive)]) == 0
    copy = next(archive.rglob("*.wav"))
    manifest = archive / backup.MANIFEST
    if fault == "missing":
        copy.rename(archive / "elsewhere.wav")
    elif fault == "checksum":
        copy.write_bytes(b"different")
    elif fault == "extra":
        (archive / "subscription.sqlite3").write_text(SECRET, encoding="utf-8")
    elif fault == "database":
        (archive / backup.DATABASE).write_bytes(b"broken")
    elif fault == "corrupt":
        manifest.write_bytes(b"{")
    else:
        report = json.loads(manifest.read_text(encoding="utf-8"))
        if fault == "escape":
            report["checksums"]["../outside"] = "0" * 64
        else:
            database = archive / backup.DATABASE
            with closing(sqlite3.connect(database)) as db:
                stored = str(recording) if fault == "absolute" else "../../outside.wav"
                db.execute("UPDATE meetings SET media_path=?", (stored,))
                db.commit()
            report["checksums"][backup.DATABASE] = sha256_file(database)
        manifest.write_text(json.dumps(report), encoding="utf-8")
    assert backup.main(["verify", str(archive)]) == 1
    assert backup.main(["restore", str(archive), str(target)]) == 1
    assert not target.exists()


def test_existing_and_nested_destinations_are_never_used(recording: Path, tmp_path: Path) -> None:
    archive = tmp_path / "backup"
    assert backup.main(["create", str(archive)]) == 0
    assert backup.main(["create", str(archive)]) == 1
    assert backup.main(["restore", str(archive), str(archive / "new")]) == 1
    assert backup.main(["restore", str(archive), str(recording.parents[2])]) == 1
    assert recording.read_bytes() == b"recording"
    assert backup.verify(archive).paused_jobs == 1


def test_backup_rejects_unrelated_and_missing_databases(recording: Path, tmp_path: Path) -> None:
    missing = tmp_path / "missing.sqlite"
    for url in ("sqlite:///:memory:", "postgresql://localhost/remote", f"sqlite:///{missing}"):
        with pytest.raises(StorageError):
            backup.create(Settings(database_url=url), tmp_path / "bad")
    assert not missing.exists()


if __name__ == "__main__":
    from meethen.db import engine
    from meethen.main import app

    settings = Settings()
    assert not settings.embedded_worker
    with TestClient(app) as client:
        if sys.argv[1] == "progress":
            _progress(client, Path(sys.argv[2]))
        else:
            (_seed if sys.argv[1] == "seed" else _check)(
                client, settings.data_dir, Path(sys.argv[2])
            )
    engine.dispose()
