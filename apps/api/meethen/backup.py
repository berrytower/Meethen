"""Local SQLite snapshots for a trusted, single-user Meethen installation."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import sys
from collections.abc import Iterator
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from pydantic import ValidationError
from sqlalchemy.exc import ArgumentError

from .backup_archive import DATABASE as DATABASE
from .backup_archive import MANIFEST as MANIFEST
from .backup_archive import Manifest as Manifest
from .backup_archive import archive_files, check_database, portable_processing
from .backup_archive import verify as verify
from .backup_preflight import preflight
from .config import Settings
from .evidence import sha256_file
from .failure_messages import PAUSED
from .local_storage import (
    StorageError,
    database_path,
    local_path,
    regular_file,
)
from .workspace_paths import add_desk_options, maintenance_settings


@contextmanager
def _staging(destination: Path) -> Iterator[Path]:
    """Publish only a completely verified directory on the same volume."""
    if destination.exists() or not destination.parent.is_dir():
        raise StorageError("請在現有資料夾下指定全新的目錄名稱，不會覆寫既有資料。")
    with TemporaryDirectory(dir=destination.parent, prefix=".meethen-") as temporary:
        stage = Path(temporary) / "stage"
        stage.mkdir(mode=0o700)
        yield stage
        if destination.exists() or destination.is_symlink():
            raise StorageError("目的地已存在，請指定全新的目錄。")
        stage.rename(destination)


def _disconnect_models(db: sqlite3.Connection) -> None:
    """Opening a copy must not load models or reuse the original credentials."""
    row = db.execute("SELECT value FROM workspace_settings WHERE name='preferences'").fetchone()
    if row:
        preferences = json.loads(row[0])
        if preferences.get("preload"):
            preferences.update(preload=False, revision=preferences.get("revision", 0) + 1)
            db.execute(
                "UPDATE workspace_settings SET value=? WHERE name='preferences'",
                (json.dumps(preferences),),
            )

    row = db.execute("SELECT value FROM workspace_settings WHERE name='providers'").fetchone()
    if not row:
        return
    providers = json.loads(row[0])
    for provider in providers.values():
        provider.update(credential=None, enabled=False, generation=uuid4().hex)
    db.execute(
        "UPDATE workspace_settings SET value=? WHERE name='providers'", (json.dumps(providers),)
    )


def _pause_processing(db: sqlite3.Connection) -> int:
    paused = db.execute(
        f"SELECT count(*) FROM meeting_processing WHERE status != {portable_processing('status', 'status')}"
    ).fetchone()[0]
    assignments = ", ".join(
        f"{name}={portable_processing(name, name)}" for name in ("status", "options", "job")
    )
    db.execute(f"UPDATE meeting_processing SET {assignments}")
    return int(paused)


def _portable_copy(db: sqlite3.Connection) -> int:
    # The old installation retains its own queue and credentials. Even starting a
    # worker against the copy must not retry a previously authorized external job.
    check_database(db)
    _disconnect_models(db)
    db.execute("DELETE FROM pending_meeting_cleanup")
    # A confirmed manual removal can be interrupted before the file is unlinked.
    db.execute(
        """UPDATE meetings SET media_path=NULL, media_deleted_at=CURRENT_TIMESTAMP,
           error_code=CASE WHEN duration_ms IS NULL THEN 'speech_source_deleted'
                           WHEN error_code='speech_remove_pending' THEN NULL ELSE error_code END
           WHERE speaker_mode='whisper' AND media_path IS NOT NULL
           AND id IN (SELECT meeting_id FROM pipeline_jobs WHERE stage='speech_remove'
                      AND status IN ('failed','complete'))"""
    )
    db.execute(
        """UPDATE meetings SET error_code='speech_cancelled'
           WHERE speaker_mode='whisper' AND error_code='speech_cancel_pending'"""
    )
    db.execute(
        """UPDATE pipeline_jobs SET stage=CASE
               WHEN status='complete' THEN 'speech_complete'
               WHEN meeting_id IN (SELECT id FROM meetings WHERE error_code='speech_cancelled')
                   THEN 'speech_cancelled'
               ELSE 'speech_failed' END
           WHERE status IN ('complete','failed')
           AND stage IN ('speech_checkpoint','speech_remove')
           AND meeting_id IN (SELECT id FROM meetings WHERE speaker_mode='whisper')"""
    )
    db.execute("UPDATE pipeline_jobs SET subscription_client=NULL, analysis_consent_sha256=NULL")
    db.execute("UPDATE pipeline_jobs SET error_message=NULL WHERE error_message <> ?", (PAUSED,))
    db.execute("UPDATE meetings SET error_message=NULL WHERE error_message <> ?", (PAUSED,))
    db.execute(
        """UPDATE meetings SET status='failed', error_code='RecoveryReview', error_message=?
           WHERE id IN (SELECT meeting_id FROM pipeline_jobs WHERE status IN ('queued','running'))""",
        (PAUSED,),
    )
    jobs = db.execute(
        """UPDATE pipeline_jobs SET status='failed', stage='failed', error_message=?,
           finished_at=CURRENT_TIMESTAMP WHERE status IN ('queued','running')""",
        (PAUSED,),
    ).rowcount
    return jobs + _pause_processing(db)


def _copy(source: Path, destination: Path) -> str:
    destination.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    with regular_file(source).open("rb") as reader, destination.open("xb") as writer:
        before = os.fstat(reader.fileno())
        while block := reader.read(1024 * 1024):
            digest.update(block)
            writer.write(block)
        if before.st_mtime_ns != source.stat().st_mtime_ns or before.st_size != writer.tell():
            raise StorageError(f"複製時檔案已變更，請停止寫入後重試 {source}。")
    return digest.hexdigest()


def _check_lock(status: int, remaining: int, total: int) -> None:
    if status in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
        raise StorageError("資料庫忙碌中，請停止寫入後重試。")


def create(settings: Settings, destination: Path) -> Manifest:
    source = database_path(settings)
    root = local_path(settings.data_dir)
    destination = local_path(destination)
    if not root.is_dir() or destination.is_relative_to(root):
        raise StorageError("請確認資料目錄存在，並在目錄外另選備份位置。")
    with (
        _staging(destination) as stage,
        closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as original,
    ):
        version = original.execute("PRAGMA data_version").fetchone()
        stamp = datetime.now(UTC)
        snapshot = stage / DATABASE
        with closing(sqlite3.connect(snapshot)) as db:
            original.backup(db, progress=_check_lock)
            db.execute("PRAGMA journal_mode=DELETE")
            paused = _portable_copy(db)
            count = db.execute("SELECT count(*) FROM meetings").fetchone()[0]
            samples = db.execute("SELECT count(*) FROM voice_samples").fetchone()[0]
            files = archive_files(db, root)
            db.commit()
            db.execute("VACUUM")  # Discard freed pages and removed account identifiers.
        hashes = {DATABASE: sha256_file(snapshot)}
        for name, path in files.items():
            hashes[name] = _copy(path, stage / name)
        if original.execute("PRAGMA data_version").fetchone() != version:
            raise StorageError("備份期間資料庫已變更，請暫停寫入後重試。")
        report = Manifest(
            format="meethen-backup-v1",
            created_at=stamp,
            meetings=count,
            voice_samples=samples,
            paused_jobs=paused,
            checksums=hashes,
        )
        (stage / MANIFEST).write_text(report.model_dump_json(indent=2), encoding="utf-8")
        return verify(stage)


def restore(source: Path, destination: Path) -> Manifest:
    root, destination = local_path(source), local_path(destination)
    if destination.is_relative_to(root):
        raise StorageError("還原位置必須在備份目錄外。")
    report = verify(root)
    with _staging(destination) as stage:
        for name, expected in report.checksums.items():
            if (
                _copy(root / name, stage / name) != expected
                or sha256_file(stage / name) != expected
            ):
                raise StorageError("還原中備份已變更，請重新驗證。")
        with closing(sqlite3.connect(stage / DATABASE)) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            check_database(db)
            _disconnect_models(db)
            _pause_processing(db)
            db.commit()
            check_database(db)
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="單機 SQLite 備份、驗證與換機，請先停止資料寫入。")
    commands = parser.add_subparsers(dest="command", required=True)
    review = commands.add_parser("preflight", help="唯讀驗證備份並估算切換時的進度差異")
    review.add_argument("folder", type=Path, help="專門存放多份備份的上層目錄")
    review.add_argument("--database", type=Path, required=True, help="停止寫入的現有 SQLite 檔")
    for name, help_text in (
        ("create", "建立備份"),
        ("verify", "驗證備份"),
        ("restore", "還原至新資料夾"),
    ):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("backup", type=Path, help="備份目錄")
        if name == "create":
            add_desk_options(command)
        if name == "restore":
            command.add_argument("destination", type=Path, help="全新的資料目錄")
    args = parser.parse_args(argv)
    if args.command == "preflight":
        return preflight(args.folder, args.database)
    try:
        if args.command == "create":
            report = create(maintenance_settings(args), args.backup)
            print(f"備份完成，請妥善保管整個目錄 {args.backup}")
        elif args.command == "restore":
            report = restore(args.backup, args.destination)
            print(f"已還原至 {args.destination}。請先停用 worker，核對原機工作進度與會議內容。")
        else:
            report = verify(args.backup)
            print("備份驗證通過。")
    except StorageError as error:
        print(f"未完成。{error}", file=sys.stderr)
        return 1
    except (OSError, sqlite3.Error, ValidationError, ArgumentError, ValueError, OverflowError):
        print(
            "未完成。請確認設定、磁碟空間、檔案權限與備份格式，或改用較早的完整備份。",
            file=sys.stderr,
        )
        return 1
    print(
        f"快照時間 {report.created_at.isoformat()}。共 {report.meetings} 場會議、{len(report.checksums)} 個檔案，副本暫停 {report.paused_jobs} 筆工作。"
    )
    print(
        f"備份未加密，包含 {report.voice_samples} 筆聲音樣本。舊備份可能帶回已移除的影音或聲音記憶。"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
