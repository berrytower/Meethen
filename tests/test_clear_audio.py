"""Irreversible operations are exercised only on a new per-test synthetic directory."""

import sqlite3
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import pytest
from meethen import clear_audio
from meethen.evidence import sha256_file

MID = "legacy"
DB = "synthetic.db"


@pytest.fixture
def recording(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    source = tmp_path / "media" / MID / "原始.wav"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"synthetic")
    teams = source.parent / "teams.vtt"
    teams.write_bytes(b"WEBVTT")
    run = tmp_path / "runs" / MID
    for name in (
        "raw/audio_chunks/audio-0000.wav",
        "raw/audio_chunks/old/audio-0000.wav",
        "raw/audio_chunks/current/.audio-0001.wav.12345abc",
        "derived/clip.pcm",
        "tmp/reel.wav.tmp",
        "analysis/meeting-record.json",
        "raw/whisper.jsonl",
        "transcript.md",
    ):
        file = run / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(b"synthetic")
    for copy in (tmp_path / "backup" / "copy.wav", tmp_path / "media/other/copy.wav"):
        copy.parent.mkdir(parents=True)
        copy.write_bytes(b"other copy")
    with closing(sqlite3.connect(tmp_path / DB)) as db:
        db.executescript("""
            CREATE TABLE meetings(id TEXT PRIMARY KEY, title, status, media_path, media_sha256, media_deleted_at, teams_path, updated_at);
            CREATE TABLE pipeline_jobs(meeting_id, status);
            CREATE TABLE transcript_segments(id, text);
            INSERT INTO transcript_segments VALUES('old','保留原話');
        """)
        db.execute(
            "INSERT INTO meetings(id,title,status,media_path,media_sha256,teams_path) VALUES(?,?,'ready',?,?,?)",
            (MID, "合成錄音", str(source), sha256_file(source), str(teams)),
        )
        db.commit()
    monkeypatch.setenv("MEETHEN_DATABASE_URL", f"sqlite:///{tmp_path / DB}")
    monkeypatch.setenv("MEETHEN_DATA_DIR", str(tmp_path))
    return source


def _preview(capsys: pytest.CaptureFixture[str]) -> str:
    assert clear_audio.main([MID]) == 0
    result = capsys.readouterr().out
    assert "無法復原" in result
    assert "同一條指令" in result
    return result.split("--confirm ")[-1].strip()


@pytest.mark.parametrize("relative", [True, False])
def test_confirm_deletes_only_this_meetings_audio_and_saves_state(
    recording: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str], relative: bool
) -> None:
    if relative:
        with closing(sqlite3.connect(tmp_path / DB)) as db:
            db.execute(
                "UPDATE meetings SET media_path=?,teams_path=?",
                (recording.relative_to(tmp_path).as_posix(), f"media/{MID}/teams.vtt"),
            )
            db.commit()
    code = _preview(capsys)
    assert recording.is_file()
    assert clear_audio.main([MID, "--confirm", "wrong"]) == 1
    assert recording.exists()
    assert clear_audio.main([MID, "--confirm", code]) == 0
    assert not recording.exists()
    assert (recording.parent / "teams.vtt").read_bytes() == b"WEBVTT"
    run = tmp_path / "runs" / MID
    assert sorted(p.name for p in run.rglob("*") if p.is_file()) == [
        "meeting-record.json",
        "transcript.md",
        "whisper.jsonl",
    ]
    assert (tmp_path / "media/other/copy.wav").read_bytes() == b"other copy"
    assert (tmp_path / "backup/copy.wav").read_bytes() == b"other copy"
    with closing(sqlite3.connect(tmp_path / DB)) as db:
        path, deleted = db.execute("SELECT media_path,media_deleted_at FROM meetings").fetchone()
        assert path is None and deleted
        assert db.execute("SELECT text FROM transcript_segments").fetchone() == ("保留原話",)
    assert clear_audio.main([MID]) == 0
    assert "未找到音訊" in capsys.readouterr().out


def test_case_only_collision_without_media_stops_even_a_previous_confirmation(
    recording: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code = _preview(capsys)
    with closing(sqlite3.connect(tmp_path / DB)) as db:
        db.execute("INSERT INTO meetings(id,status) VALUES(?, 'ready')", (MID.upper(),))
        db.commit()
    assert clear_audio.main([MID, "--confirm", code]) == 1
    assert clear_audio.main([MID]) == 1
    assert recording.is_file()
    assert (tmp_path / "runs" / MID / "raw/audio_chunks/audio-0000.wav").is_file()


@pytest.mark.parametrize(
    "fault", ["busy", "queued", "alias", "shared", "outside", "changed", "other", "unknown"]
)
def test_stale_confirmations_and_unsafe_paths_do_not_delete(
    recording: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str], fault: str
) -> None:
    code = _preview(capsys)
    run = tmp_path / "runs" / MID
    with closing(sqlite3.connect(tmp_path / DB)) as db:
        if fault == "busy":
            db.execute("UPDATE meetings SET status='analyzing'")
        elif fault == "queued":
            db.execute("INSERT INTO pipeline_jobs VALUES(?, 'queued')", (MID,))
        elif fault == "alias":
            (tmp_path / "alias.wav").hardlink_to(recording)
        elif fault == "shared":
            db.execute("INSERT INTO meetings(id,media_path) VALUES('other',?)", (str(recording),))
        elif fault == "outside":
            db.execute("UPDATE meetings SET media_path=?", (str(tmp_path / "backup/copy.wav"),))
        elif fault == "changed":
            (run / "derived/clip.pcm").write_bytes(b"changed")
        elif fault == "other":
            (recording.parent / "unknown.wav").write_bytes(b"other")
        else:
            (run / "raw/audio_chunks/unknown").write_bytes(b"unknown")
        db.commit()
    assert clear_audio.main([MID, "--confirm", code]) == 1
    assert clear_audio.main(["../other"]) == 1
    assert recording.is_file() and (run / "tmp/reel.wav.tmp").is_file()
    assert (tmp_path / "backup/copy.wav").read_bytes() == b"other copy"


def test_already_removed_source_keeps_the_original_deletion_time(
    recording: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    recording.rename(tmp_path / "outside.wav")
    with closing(sqlite3.connect(tmp_path / DB)) as db:
        db.execute("UPDATE meetings SET media_path=NULL,media_deleted_at='2026-09-10'")
        db.commit()
    assert clear_audio.main([MID, "--confirm", _preview(capsys)]) == 0
    assert (tmp_path / "outside.wav").is_file()
    assert not list((tmp_path / "runs").rglob("*.wav"))
    with closing(sqlite3.connect(tmp_path / DB)) as db:
        assert db.execute("SELECT media_deleted_at FROM meetings").fetchone() == ("2026-09-10",)


def test_lock_and_failed_removal_require_a_fresh_preview(
    recording: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code = _preview(capsys)
    with closing(sqlite3.connect(tmp_path / (DB + ".worker-lock"))) as worker:
        worker.execute("BEGIN IMMEDIATE")
        assert clear_audio.main([MID, "--confirm", code]) == 1
        assert recording.exists()
    unlink = Path.unlink

    def fail_at_original(path: Path) -> None:
        assert path.is_relative_to(tmp_path)
        if path == recording:
            raise PermissionError
        unlink(path)

    with patch.object(Path, "unlink", fail_at_original):
        assert clear_audio.main([MID, "--confirm", code]) == 1
    assert "已移除 5 個檔案" in capsys.readouterr().err
    assert recording.exists()
    with closing(sqlite3.connect(tmp_path / DB)) as db:
        assert db.execute("SELECT media_deleted_at FROM meetings").fetchone() == (None,)
    assert clear_audio.main([MID, "--confirm", code]) == 1
    assert clear_audio.main([MID, "--confirm", _preview(capsys)]) == 0
    assert not recording.exists()
