"""Read-only archive format, file allowlist and verification used by backup and preflight."""

from __future__ import annotations

import math
import sqlite3
import struct
from contextlib import closing
from pathlib import Path
from typing import Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict

from .evidence import sha256_file
from .local_storage import (
    StorageError,
    check_meeting_id,
    local_path,
    media_file,
    media_reference,
    regular_file,
)
from .workspace_schema import layout, validate_rows

DATABASE = "meethen.db"
MANIFEST = "backup.json"
# Only completed, user-readable outputs. Never recurse into a live data or account directory.
OUTPUTS = (
    "transcript.md",
    "transcript.vtt",
    "transcript.srt",
    "analysis/meeting-record.json",
    "raw/whisper.jsonl",
    "raw/speaker_hints.jsonl",
    "aligned/utterances.jsonl",
    "final/utterances.jsonl",
    "qc/report.json",
    "glossary.json",
)


class Manifest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    format: Literal["meethen-backup-v1"]
    created_at: AwareDatetime
    meetings: int
    voice_samples: int = 0
    paused_jobs: int
    checksums: dict[str, str]


def portable_processing(column: str, value: str) -> str:
    """SQL for both the saved processing state and the preflight comparison."""
    if column == "job":
        return f"""CASE WHEN json_array_length({value}, '$.changed')>0
                    THEN json_object('changed',json_extract({value},'$.changed')) ELSE '{{}}' END"""
    if column == "status":
        return f"CASE WHEN {value} IN ('queued','running','transcribing') THEN 'paused' ELSE {value} END"
    if column == "options":
        return f"json_set({value}, '$.automatic', json('false'), '$.sync', json('false'))"
    return value


def check_database(db: sqlite3.Connection) -> set[str]:
    db.execute("PRAGMA trusted_schema=OFF")
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    schema = layout(db, tables)
    if db.execute("SELECT 1 FROM sqlite_schema WHERE type='trigger'").fetchone():
        raise StorageError("不支援含自訂觸發器的資料庫。")
    if db.execute("PRAGMA integrity_check").fetchone() != ("ok",):
        raise StorageError("SQLite 完整性檢查失敗，請保留原資料並驗證較早的備份。")
    if db.execute("PRAGMA foreign_key_check").fetchone():
        raise StorageError("SQLite 關聯資料不完整，請保留原資料並驗證較早的備份。")
    validate_rows(db, schema)
    _validate_voice(db)
    return tables


def _validate_voice(db: sqlite3.Connection) -> None:
    """Verify opt-in, attribution and vectors without importing or running a model."""
    if db.execute("""
        SELECT 1 FROM voice_samples v
        LEFT JOIN people p ON p.id=v.person_id
        LEFT JOIN transcript_segments t ON t.id=v.segment_id
        LEFT JOIN person_speakers s ON s.speaker_id=t.speaker_id
        LEFT JOIN speakers k ON k.id=s.speaker_id
        WHERE p.remember IS NOT 1 OR trim(v.model)='' OR trim(v.preprocessing)=''
        OR typeof(v.dimension)!='integer' OR v.dimension<1
        OR typeof(v.features)!='blob' OR length(v.features)!=v.dimension*4
        OR CASE WHEN v.meeting_id IS NULL THEN
            v.segment_id IS NOT NULL OR v.start_ms IS NOT NULL OR v.end_ms IS NOT NULL
        ELSE
            t.meeting_id IS NOT v.meeting_id OR k.meeting_id IS NOT v.meeting_id
            OR s.person_id IS NOT v.person_id OR t.start_ms IS NOT v.start_ms
            OR t.end_ms IS NOT v.end_ms OR t.start_ms < 0 OR t.start_ms >= t.end_ms
            OR t.overlap != 0 OR json_extract(t.evidence,'$.estimated') = 1
            OR json_extract(t.evidence,'$.mixed_turns') = 1
        END LIMIT 1
    """).fetchone():
        raise StorageError("聲音樣本的來源、人物或模型版本無法核對。")
    for (vector,) in db.execute("SELECT features FROM voice_samples"):
        norm = sum(x * x for (x,) in struct.iter_unpack("<f", vector))
        if not math.isclose(norm, 1.0, rel_tol=1e-4):
            raise StorageError("聲音樣本的特徵無法核對。")


def archive_files(
    db: sqlite3.Connection, root: Path, *, report: Manifest | None = None
) -> dict[str, Path]:
    """Derive all permitted file names from meetings, never from manifest keys."""
    live = report is None
    files: dict[str, Path] = {}
    # Local speech downloads are derived from durable segments. Its run directory
    # only holds provisional work, even if an old export happens to be present.
    speech_ids = set()
    if live and any(row[1] == "speaker_mode" for row in db.execute("PRAGMA table_info(meetings)")):
        speech_ids = {
            row[0] for row in db.execute("SELECT id FROM meetings WHERE speaker_mode='whisper'")
        }
    query = "SELECT id, media_path, teams_path, media_sha256, media_deleted_at FROM meetings"
    for mid, media, teams, digest, deleted in db.execute(query):
        check_meeting_id(mid)
        if media is not None and deleted is not None:
            raise StorageError(f"會議 {mid} 的錄音刪除狀態不一致。")
        for column, stored in (("media_path", media), ("teams_path", teams)):
            if stored is None:
                continue
            if not isinstance(stored, str):
                raise StorageError(f"會議 {mid} 的附件路徑無效。")
            attachment = column == "teams_path"
            name = media_reference(mid, Path(stored).suffix.lower(), teams=attachment)
            if not live and stored != name:
                raise StorageError(f"會議 {mid} 的備份附件路徑無效。")
            files[name] = media_file(root, mid, stored, teams=attachment)
            if live:
                db.execute(f"UPDATE meetings SET {column}=? WHERE id=?", (name, mid))
            if (
                report is not None
                and column == "media_path"
                and digest is not None
                and report.checksums.get(name) != digest
            ):
                raise StorageError(f"會議 {mid} 的原始錄音與上傳時的 SHA-256 不符。")
        if mid in speech_ids or not local_path(root / "runs" / mid).is_dir():
            continue
        for output in OUTPUTS:
            name = f"runs/{mid}/{output}"
            path = local_path(root / name)
            if path.exists():
                files[name] = regular_file(path)
    return files


def verify(source: Path) -> Manifest:
    root = local_path(source)
    report = Manifest.model_validate_json(regular_file(root / MANIFEST).read_bytes())
    snapshot = regular_file(root / DATABASE)
    if report.checksums.get(DATABASE) != sha256_file(snapshot):
        raise StorageError("資料庫 SHA-256 不符，請重新複製完整備份。")
    with closing(sqlite3.connect(snapshot.as_uri() + "?immutable=1", uri=True)) as db:
        check_database(db)
        files = archive_files(db, root, report=report)
        if report.meetings != db.execute("SELECT count(*) FROM meetings").fetchone()[0]:
            raise StorageError("備份會議筆數不符。")
        if report.voice_samples != db.execute("SELECT count(*) FROM voice_samples").fetchone()[0]:
            raise StorageError("備份聲音樣本筆數不符。")
        if db.execute(
            "SELECT 1 FROM pipeline_jobs WHERE status IN ('queued','running')"
        ).fetchone():
            raise StorageError("備份含未暫停的工作。")
    files[DATABASE] = snapshot
    if files.keys() != report.checksums.keys():
        raise StorageError("備份清單含不明路徑或缺少檔案，請重新複製完整目錄。")
    for folder, dirs, names in root.walk():
        for subdir in dirs:
            local_path(folder / subdir)
        if any(
            (folder / name).relative_to(root).as_posix() not in files
            and folder / name != root / MANIFEST
            for name in names
        ):
            raise StorageError("備份目錄含未列入清單的檔案，請確認來源。")
    for name, path in files.items():
        if name != DATABASE and report.checksums[name] != sha256_file(path):
            raise StorageError(f"{name} 的 SHA-256 不符，請重新複製完整備份。")
    return report
