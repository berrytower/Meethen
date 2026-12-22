"""Compare runtime, migrated and restored SQLite structures."""

import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock, call

import pytest
from alembic.config import Config
from meethen import backup, backup_preflight, db, workspace_schema
from meethen.config import get_settings
from meethen.local_review import ReviewScope, preview_review
from meethen.models import Meeting, TranscriptSegment
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from alembic import command

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from scripts import check_contracts  # noqa: E402
from scripts.check_contracts import changes, contracts, sqlite_layout  # noqa: E402

sys.path.pop(0)


@pytest.mark.skipif(
    sys.platform != "win32", reason="Use existing Windows system hard links read-only"
)
def test_existing_multilink_file_is_rejected():
    import os

    from meethen.local_storage import StorageError, regular_file

    # Use only filesystem metadata. Never create, open or remove a system file.
    system = Path(os.environ["SYSTEMROOT"]) / "System32"
    files = [system / name for name in ("where.exe", "notepad.exe", "whoami.exe")]
    candidate = next((p for p in files if p.is_file() and p.stat().st_nlink > 1), None)
    if not candidate:
        pytest.skip("No existing multi-link fixture")
    with pytest.raises(StorageError, match="硬連結"):
        regular_file(candidate)


def test_detect_contract_breaks():
    schema = {
        "paths": {"/receipt": {"post": {"description": "review"}}},
        "components": {"schemas": {"Receipt": {"properties": {"revision": {"type": "integer"}}}}},
    }
    layout = {"receipts": {"fields": {"id": ["TEXT"]}, "indexes": {}, "references": []}}
    initial = contracts(schema, layout)
    schema["components"]["schemas"]["Receipt"]["properties"]["revision"]["type"] = "string"
    del schema["paths"]["/receipt"]
    del layout["receipts"]["fields"]["id"]
    broken = list(changes(initial, contracts(schema, layout)))
    assert "removed POST /receipt" in broken
    assert "changed schemas.Receipt.revision" in broken
    assert "removed table.receipts.id" in broken


@pytest.mark.parametrize(
    ("mode", "port"),
    [("--workspace", p) for p in ("0", "1023", "65536", "invalid")]
    + [("--check", "8411"), ("--write", "8411")],
)
def test_workspace_port_requires_valid_workspace_target(monkeypatch, capsys, mode, port):
    monkeypatch.setattr(sys, "argv", ["check_contracts", mode, "--port", port])
    monkeypatch.setattr(check_contracts, "HTTPConnection", Mock(side_effect=AssertionError))
    monkeypatch.setattr(check_contracts, "snapshot", Mock(side_effect=AssertionError))
    with pytest.raises(SystemExit) as error:
        check_contracts.main()
    assert error.value.code == 2
    assert "--port" in capsys.readouterr().err


@pytest.mark.parametrize(("args", "port"), [([], 8411), (["--port", "8549"], 8549)])
def test_read_only_workspace_check_detects_stale_server_and_bundle(
    tmp_path, capsys, monkeypatch, args, port
):
    marker = '<meta name="meethen-mode" content="text">'
    marker += '<meta name="meethen-preferences" content="1">'
    marker += '<meta name="meethen-speech" content="local">'
    subscription = '<meta name="meethen-drafts" content="subscription">'
    shell = '<script src="/assets/main.js"></script>'
    (tmp_path / "index.html").write_text(shell, encoding="utf-8")
    (tmp_path / "assets").mkdir()
    (tmp_path / "assets/main.js").write_bytes(b"current")
    local = "/api/v1/meetings/{meeting_id}/local-review"
    ai = "/api/v1/workspace/ai/comparison/preview"
    paths = {local: {"get": {}}, ai: {"post": {}}}
    schema = {"paths": paths, "components": {}}
    baseline = tmp_path / "contracts.json"
    baseline.write_text(json.dumps(contracts(schema, {})), encoding="utf-8")
    monkeypatch.setattr(check_contracts, "BASELINE", baseline)
    monkeypatch.setattr(check_contracts, "DIST", tmp_path)
    monkeypatch.setattr(sys, "argv", ["check_contracts", "--workspace", *args])
    replies = {"/desk": (marker + subscription + shell).encode(), "/assets/main.js": b"current"}
    connect = Mock()
    connection = connect.return_value
    response = connection.getresponse.return_value
    response.status = 200

    def request(method, path, headers):
        assert method == "GET"
        response.read.return_value = replies[path]

    connection.request.side_effect = request
    monkeypatch.setattr(check_contracts, "HTTPConnection", connect)

    def check():
        replies["/openapi.json"] = json.dumps(schema).encode()
        return check_contracts.main()

    assert check() == 0
    assert connect.call_args_list == [call("127.0.0.1", port, timeout=5)] * 3
    assert f"{port} · 1 frontend assets match" in capsys.readouterr().out
    replies["/desk"] = (marker + shell).encode()
    assert check() == 1
    assert "Missing workspace ChatGPT sign-in marker" in capsys.readouterr().out
    replies["/desk"] = (marker + subscription + shell).encode()
    paths.pop(ai)
    assert check() == 1
    assert "removed POST " + ai in capsys.readouterr().out
    paths[ai] = {"post": {}}
    paths.pop(local)
    assert check() == 1
    assert "removed GET " + local in capsys.readouterr().out
    replies["/assets/main.js"] = b"stale"
    assert check() == 1
    assert "differs from the build" in capsys.readouterr().out
    replies["/desk"] = replies["/desk"].replace(b"main.js", b"old.js")
    assert check() == 1
    assert "current apps/web/dist" in capsys.readouterr().out
    replies["/desk"] = shell.encode()
    assert check() == 1
    error = capsys.readouterr().out
    assert f"Cannot verify workspace on {port}: Expected the Meethen text workspace" in error
    if port != 8411:
        assert "8411" not in error


def current(path, monkeypatch):
    engine = create_engine(f"sqlite:///{path}")
    try:
        monkeypatch.setattr(db, "engine", engine)
        db.create_schema()
        db.create_schema()
    finally:
        engine.dispose()


def migrate(path, revision, monkeypatch):
    monkeypatch.setattr(get_settings(), "database_url", f"sqlite:///{path}")
    config = Config()
    config.set_main_option("script_location", str(ROOT / "alembic"))
    command.upgrade(config, revision)


def checked_layout(path):
    with closing(sqlite3.connect(path)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        layout = sqlite_layout(conn)
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        workspace_schema.layout(conn, tables)
        assert backup_preflight.LABELS.keys() | backup_preflight.INTERNAL == tables - {
            "alembic_version"
        }
        return layout


def test_alembic_upgrade_is_explicit_and_preserves_meetings(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    migrate(path, "20261218_0003", monkeypatch)
    with closing(sqlite3.connect(path)) as conn:
        conn.execute(
            """INSERT INTO meetings(id, title, status, language, speaker_mode, retention_policy,
               glossary, summary, open_questions, created_at, updated_at)
               VALUES ('m', '留存', 'ready', 'zh', 'whisper', 'keep', '[]', '未完成', '[]',
                       CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"""
        )
        conn.commit()
    with pytest.raises(RuntimeError, match="Incompatible"):
        current(path, monkeypatch)
    migrate(path, "head", monkeypatch)
    current(path, monkeypatch)
    checked_layout(path)
    with closing(sqlite3.connect(path)) as conn:
        assert conn.execute("SELECT summary FROM meetings").fetchall() == [("未完成",)]
        assert "retention_policy" not in sqlite_layout(conn)["meetings"]["fields"]


def test_snapshot_pauses_processing_and_preserves_speaker_records(tmp_path, monkeypatch, capsys):
    from meethen.models import Speaker
    from meethen.people_tables import Person, PersonSpeaker, SpeakerChange, VoiceSample
    from meethen.processing_tables import Processing

    source = tmp_path / "data"
    source.mkdir()
    path = source / "workspace.db"
    current(path, monkeypatch)
    engine = create_engine(f"sqlite:///{path}")
    try:
        with Session(engine) as session:
            statuses = ("queued", "running", "transcribing", "complete")
            for status in statuses:
                session.add(Meeting(id=status, title=status, status="ready"))
            session.add(Person(id="p", name="小林", remember=True))
            session.flush()
            for status in statuses:
                session.add(
                    Processing(
                        meeting_id=status,
                        status=status,
                        options={"automatic": True, "sync": True, "model": "m"},
                        job={"request": "temporary"},
                        review={"text": "保留"},
                        items={"count": 1},
                    )
                )
            session.add(Speaker(id="s", meeting_id="complete", label="A"))
            session.flush()
            session.add(PersonSpeaker(person_id="p", speaker_id="s"))
            session.add(
                SpeakerChange(
                    id="c",
                    meeting_id="complete",
                    speaker_id="s",
                    before={"row": None},
                    created_at="2026-12-18",
                )
            )
            session.add(
                VoiceSample(
                    id="v",
                    person_id="p",
                    model="local",
                    preprocessing="v1",
                    dimension=1,
                    features=b"\x00\x00\x80\x3f",
                )
            )
            session.commit()
    finally:
        engine.dispose()
    settings = get_settings().model_copy(
        update={"data_dir": source, "database_url": f"sqlite:///{path}"}
    )
    archives = tmp_path / "archives"
    archives.mkdir()
    snapshot = archives / "one"
    assert backup.create(settings, snapshot).paused_jobs == 3
    assert backup_preflight.preflight(archives, path) == 0
    assert "沒有差異" in capsys.readouterr().out
    restored = tmp_path / "new"
    backup.restore(snapshot, restored)
    with closing(sqlite3.connect(path)) as conn:
        assert conn.execute(
            "SELECT count(*) FROM meeting_processing WHERE json_extract(options, '$.automatic')"
        ).fetchone() == (4,)
    with closing(sqlite3.connect(restored / backup.DATABASE)) as conn:
        for mid, status, options, job, review, items in conn.execute(
            "SELECT * FROM meeting_processing"
        ):
            assert status == ("complete" if mid == "complete" else "paused")
            assert json.loads(options) == {"automatic": False, "sync": False, "model": "m"}
            assert json.loads(job) == {}
            assert json.loads(review) == {"text": "保留"} and json.loads(items) == {"count": 1}
        assert conn.execute("SELECT features FROM voice_samples").fetchone() == (
            b"\x00\x00\x80\x3f",
        )
        assert conn.execute("SELECT person_id FROM person_speakers").fetchone() == ("p",)
        assert conn.execute("SELECT speaker_id FROM speaker_changes").fetchone() == ("s",)


def test_restore_local_review_with_original_references(tmp_path, monkeypatch):
    source = tmp_path / "prior"
    source.mkdir()
    path = source / "workspace.db"
    migrate(path, "head", monkeypatch)
    engine = create_engine(f"sqlite:///{path}")
    scope = dict(first=1, last=1, language="zh-TW", case_id=None, meeting_ids=[])
    request = ReviewScope.model_validate(scope)
    try:
        with Session(engine) as session:
            meeting = Meeting(id="m", title="試辦", speaker_mode="written", status="ready")
            meeting.summary = "下週開始？"
            meeting.segments.append(
                TranscriptSegment(id="p", sequence=0, text="試辦日期待確認。", start_ms=0, end_ms=1)
            )
            session.add(meeting)
            session.commit()
        with Session(engine) as session:
            view = preview_review("m", request, session)
            key = next(row.key for row in view.quotes if row.kind == "passage")
    finally:
        engine.dispose()

    settings = get_settings().model_copy(
        update={"data_dir": source, "database_url": f"sqlite:///{path}"}
    )
    archive = tmp_path / "snapshot"
    backup.create(settings, archive)
    backup.restore(archive, tmp_path / "restored")
    copy = tmp_path / "restored" / backup.DATABASE
    checked_layout(copy)
    engine = create_engine(f"sqlite:///{copy}")
    try:
        with Session(engine) as session:
            assert session.get(Meeting, "m").summary == "下週開始？"
            restored = preview_review("m", request, session)
            assert any(row.key == key and row.kind == "passage" for row in restored.quotes)
            assert restored.digest == view.digest
    finally:
        engine.dispose()

    config = Config()
    config.set_main_option("script_location", str(ROOT / "alembic"))
    monkeypatch.setattr(get_settings(), "database_url", f"sqlite:///{copy}")
    with pytest.raises(RuntimeError, match="Cannot discard a populated workspace"):
        command.downgrade(config, "base")
    assert checked_layout(copy) == checked_layout(path)


def test_migration_matches_fresh_workspace_and_downgrades_only_when_empty(tmp_path, monkeypatch):
    fresh, complete = tmp_path / "new.db", tmp_path / "head.db"
    current(fresh, monkeypatch)
    migrate(complete, "head", monkeypatch)
    current(complete, monkeypatch)
    assert checked_layout(complete) == checked_layout(fresh)
    config = Config()
    config.set_main_option("script_location", str(ROOT / "alembic"))
    command.downgrade(config, "base")
    with closing(sqlite3.connect(complete)) as conn:
        assert not sqlite_layout(conn)
    command.upgrade(config, "head")
    assert checked_layout(complete) == checked_layout(fresh)


def test_unknown_layout_cannot_be_silently_adopted(tmp_path, monkeypatch):
    path = tmp_path / "other.db"
    with closing(sqlite3.connect(path)) as conn:
        conn.executescript("CREATE TABLE other(id INTEGER); INSERT INTO other VALUES(1);")
    with pytest.raises(RuntimeError, match="Incompatible database schema"):
        current(path, monkeypatch)
    with closing(sqlite3.connect(path)) as conn:
        assert conn.execute("SELECT * FROM other").fetchall() == [(1,)]
        assert set(sqlite_layout(conn)) == {"other"}


@pytest.mark.parametrize("existing", ["other", "case_folders"])
def test_initial_migration_refuses_nonempty_store_before_first_write(
    tmp_path, monkeypatch, existing
):
    path = tmp_path / "other.db"
    with closing(sqlite3.connect(path)) as conn:
        conn.execute(f"CREATE TABLE {existing}(id INTEGER PRIMARY KEY)")
    before = path.read_bytes()
    with pytest.raises(RuntimeError, match="empty database"):
        migrate(path, "head", monkeypatch)
    assert path.read_bytes() == before


@pytest.mark.parametrize(
    "damage",
    ["revision", "missing_table", "extra_table", "missing_column", "missing_fk", "wrong_delete"],
)
def test_startup_backup_and_restore_reject_incompatible_database(tmp_path, monkeypatch, damage):
    from meethen.evidence import sha256_file

    root = tmp_path / "data"
    root.mkdir()
    path = root / "source.db"
    migrate(path, "head", monkeypatch)
    settings = get_settings().model_copy(
        update={"data_dir": root, "database_url": f"sqlite:///{path}"}
    )
    archive = tmp_path / "archive"
    backup.create(settings, archive)
    sql = {
        "revision": "UPDATE alembic_version SET version_num='unknown'",
        "missing_table": "DROP TABLE meeting_minutes",
        "extra_table": "CREATE TABLE other(id INTEGER)",
        "missing_column": "ALTER TABLE case_folders DROP COLUMN return_note",
    }.get(damage)
    for file in (path, archive / backup.DATABASE):
        with closing(sqlite3.connect(file)) as conn:
            if sql:
                conn.execute(sql)
            else:
                ddl = conn.execute(
                    "SELECT sql FROM sqlite_schema WHERE type='table' AND name='transcript_segments'"
                ).fetchone()[0]
                key = "FOREIGN KEY(meeting_id) REFERENCES meetings (id) ON DELETE CASCADE"
                assert key + "," in ddl
                ddl = (
                    ddl.replace(key + ",", "")
                    if damage == "missing_fk"
                    else ddl.replace("ON DELETE CASCADE", "ON DELETE RESTRICT")
                )
                conn.execute("DROP TABLE transcript_segments")
                conn.execute(ddl)
            conn.commit()
    manifest = archive / backup.MANIFEST
    report = json.loads(manifest.read_text(encoding="utf8"))
    report["checksums"][backup.DATABASE] = sha256_file(archive / backup.DATABASE)
    manifest.write_text(json.dumps(report), encoding="utf8")
    with pytest.raises(RuntimeError, match="Incompatible"):
        current(path, monkeypatch)
    with pytest.raises(workspace_schema.Unsupported):
        backup.create(settings, tmp_path / "bad")
    with pytest.raises(workspace_schema.Unsupported):
        backup.verify(archive)
    with pytest.raises(workspace_schema.Unsupported):
        backup.restore(archive, tmp_path / "dest")
    assert not (tmp_path / "dest").exists() and not (tmp_path / "bad").exists()
