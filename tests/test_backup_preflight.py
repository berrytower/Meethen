"""Inspect isolated snapshots, including incomplete upgrades, without starting an app."""

import json
import os
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from shutil import copytree

import pytest
from meethen import backup, db
from meethen.config import Settings
from meethen.evidence import sha256_file
from meethen.workspace_schema import Unsupported
from sqlalchemy import create_engine

PRIVATE = "synthetic title from a private case"


def _snapshot(root: Path) -> dict[str, str]:
    return {
        str(path.relative_to(root)): sha256_file(path) for path in root.rglob("*") if path.is_file()
    }


@pytest.fixture
def pair(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path]:
    current = tmp_path / "current.db"
    directory = tmp_path / "copies"
    directory.mkdir()
    settings = Settings(data_dir=tmp_path / "data", database_url=f"sqlite:///{current}")
    settings.data_dir.mkdir()
    engine = create_engine(settings.database_url)
    monkeypatch.setattr(db, "engine", engine)
    try:
        db.create_schema()
        with engine.begin() as conn:
            conn.exec_driver_sql(
                "INSERT INTO case_folders(id,title,return_note,version,updated_at) "
                "VALUES ('old',?,'',1,CURRENT_TIMESTAMP)",
                (PRIVATE,),
            )
    finally:
        engine.dispose()
    backup.create(settings, directory / "one")
    return directory, current


def _set_date(folder: Path, value: str) -> None:
    manifest = folder / backup.MANIFEST
    report = json.loads(manifest.read_bytes())
    report["created_at"] = value
    manifest.write_text(json.dumps(report), encoding="utf-8")


def _args(pair: tuple[Path, Path]) -> list[str]:
    return ["preflight", str(pair[0]), "--database", str(pair[1])]


def test_scans_by_verified_time_not_folder_name_and_handles_broken_newer_copies(
    pair: tuple[Path, Path],
    tmp_path: Path,
) -> None:
    directory, current = pair
    good = directory / "one"
    _set_date(good, "2024-01-03T01:01:00+08:00")
    older = copytree(good, directory / "zzz-most-recent")
    _set_date(older, "2024-01-02T17:00:00Z")
    corrupt = copytree(good, directory / "damaged")
    _set_date(corrupt, "2024-01-04T00:00:00Z")
    (corrupt / backup.DATABASE).write_bytes(PRIVATE.encode())
    future = copytree(good, directory / "future")
    _set_date(future, "9999-05-05T00:00:00Z")
    partial = directory / "partial"
    partial.mkdir()
    (partial / backup.MANIFEST).write_bytes(PRIVATE.encode())
    with closing(sqlite3.connect(current)) as live:
        live.execute("DELETE FROM case_folders WHERE id='old'")
        live.execute(
            "INSERT INTO case_folders(id,title,return_note,version,updated_at) "
            "VALUES ('new',?,'',1,CURRENT_TIMESTAMP)",
            (PRIVATE,),
        )
        live.commit()
    before = _snapshot(tmp_path)
    env = {
        **os.environ,
        "PYTHONPATH": str(Path(backup.__file__).resolve().parents[1]),
        "PYTHONUTF8": "1",
        "MEETHEN_EMBEDDED_WORKER": "false",
        "MEETHEN_DATA_DIR": str(tmp_path / "must-not-exist"),
        "MEETHEN_DATABASE_URL": f"sqlite:///{tmp_path / 'never-open.db'}",
    }
    result = subprocess.run(
        [sys.executable, "-m", "meethen.backup", *_args(pair)],
        cwd=tmp_path,
        env=env,
        timeout=30,
        capture_output=True,
        encoding="utf-8",
        check=True,
    )
    assert not result.stderr
    assert '"one"' in result.stdout and "2024-01-02T17:01:00+00:00" in result.stdout
    assert "目前新增 1，已變動 0，僅備份有 1" in result.stdout
    assert PRIVATE not in result.stdout
    assert not (tmp_path / "must-not-exist").exists()
    assert before == _snapshot(tmp_path)


@pytest.mark.parametrize(
    ("table", "column"),
    [
        ("action_items", "case_id"),
        ("case_folders", "return_note"),
        ("entity_revisions", "before"),
        ("meeting_minutes", "content"),
        ("written_records", "attribution"),
    ],
)
def test_incomplete_upgrade_does_not_displace_intact_backup(
    pair: tuple[Path, Path], table: str, column: str, capsys: pytest.CaptureFixture[str]
) -> None:
    directory, current = pair
    good = directory / "one"
    _set_date(good, "2024-01-01T00:00:00Z")
    incomplete = copytree(good, directory / "newer")
    _set_date(incomplete, "2024-01-02T00:00:00Z")
    for path in (current, incomplete / backup.DATABASE):
        with closing(sqlite3.connect(path)) as live:
            live.execute(f'ALTER TABLE "{table}" DROP COLUMN "{column}"')
            live.commit()
    manifest = incomplete / backup.MANIFEST
    report = json.loads(manifest.read_text(encoding="utf-8"))
    report["checksums"][backup.DATABASE] = sha256_file(incomplete / backup.DATABASE)
    manifest.write_text(json.dumps(report), encoding="utf-8")
    with pytest.raises(Unsupported):
        backup.verify(incomplete)
    assert backup.main(_args(pair)) == 2
    output = capsys.readouterr().out
    assert '"one"' in output and '"newer"' not in output


def _damage_settings(connection: sqlite3.Connection) -> None:
    connection.execute(
        "INSERT INTO workspace_settings(name,value) VALUES ('preferences',?)",
        (PRIVATE,),
    )


@pytest.mark.parametrize(
    "fault", ["missing", "broken", "schema", "revision", "journal", "settings"]
)
def test_incomplete_live_database_is_unknown_not_zero(
    pair: tuple[Path, Path], tmp_path: Path, fault: str, capsys: pytest.CaptureFixture[str]
) -> None:
    _, current = pair
    if fault == "missing":
        current.rename(tmp_path / "moved")
    elif fault == "broken":
        current.write_bytes(PRIVATE.encode())
    elif fault == "journal":
        Path(str(current) + "-journal").write_bytes(b"pending")
    else:
        with closing(sqlite3.connect(current)) as live:
            if fault == "schema":
                live.execute("ALTER TABLE case_folders DROP COLUMN return_note")
            elif fault == "settings":
                _damage_settings(live)
            else:
                live.executescript("""
                    CREATE TABLE alembic_version(version_num TEXT PRIMARY KEY);
                    INSERT INTO alembic_version VALUES('20991231_0099');
                """)
            live.commit()
    before = _snapshot(tmp_path)
    assert backup.main(_args(pair)) == 2
    result = capsys.readouterr().out
    assert "最近通過驗證" in result and "差異未知" in result
    assert all(token not in result for token in (PRIVATE, "沒有差異", "目前新增"))
    assert before == _snapshot(tmp_path)


@pytest.mark.parametrize(
    "fault", ["format", "tie", "revision", "bad_manifest", "schema", "settings"]
)
def test_no_supported_unambiguous_snapshot_cannot_be_selected(
    pair: tuple[Path, Path], fault: str, capsys: pytest.CaptureFixture[str]
) -> None:
    directory, _ = pair
    first = directory / "one"
    folder = copytree(first, directory / "two") if fault == "tie" else first
    manifest = folder / backup.MANIFEST
    report = json.loads(manifest.read_bytes())
    if fault == "format":
        report["format"] = "meethen-backup-v9"
    elif fault == "bad_manifest":
        report["created_at"] = PRIVATE
    else:
        path = folder / backup.DATABASE
        with closing(sqlite3.connect(path)) as db_copy:
            if fault == "tie":
                db_copy.execute("UPDATE case_folders SET title='different'")
            elif fault == "schema":
                db_copy.execute("ALTER TABLE case_folders DROP COLUMN return_note")
            elif fault == "settings":
                _damage_settings(db_copy)
            else:
                db_copy.executescript("""
                    CREATE TABLE alembic_version(version_num TEXT PRIMARY KEY);
                    INSERT INTO alembic_version VALUES('20991231_0099');
                """)
            db_copy.commit()
        report["checksums"][backup.DATABASE] = sha256_file(path)
    manifest.write_text(json.dumps(report), encoding="utf-8")
    before = _snapshot(directory)
    assert backup.main(_args(pair)) == 1
    result = capsys.readouterr().out
    assert "差異未知" in result and PRIVATE not in result
    assert "最近通過驗證" not in result
    assert before == _snapshot(directory)
