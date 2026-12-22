"""Read-only comparison of a stopped installation with verified local snapshots.

Do not import the application, db or ORM here. Startup creates directories, switches
SQLite to WAL and may migrate the very database we are trying to inspect.
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from .backup_archive import (
    DATABASE,
    MANIFEST,
    Manifest,
    check_database,
    portable_processing,
    verify,
)
from .local_storage import StorageError, local_path, regular_file
from .workspace_schema import Schema, Unsupported, layout

# Keep labels local. Neither column names nor values from the inspected files go to stdout.
LABELS = {
    "meeting_processing": "會議處理進度",
    "people": "人物",
    "person_speakers": "講者身分",
    "speaker_changes": "講者修訂",
    "voice_samples": "聲音樣本",
    "assistant_turns": "私人對話",
    "meeting_knowledge": "會議知識索引",
    "private_reminders": "私人提醒",
    "workspace_settings": "工作台偏好與服務設定",
    "meetings": "會議",
    "meeting_minutes": "採用的會議整理稿",
    "transcript_segments": "引文原段",
    "written_records": "書面來源",
    "written_revisions": "來源版本關係",
    "written_attribution_revisions": "署名修訂",
    "caption_records": "字幕來源",
    "listening_chapters": "聆聽章節",
    "speakers": "講者",
    "meeting_sections": "會議段落",
    "keywords": "關鍵詞",
    "decisions": "決議",
    "case_folders": "案件",
    "case_meetings": "案件收錄",
    "action_items": "待辦",
    "entity_revisions": "修改及進度歷程",
}
INTERNAL = {"pipeline_jobs", "pending_meeting_cleanup"}
ERRORS = (StorageError, OSError, sqlite3.Error, ValueError, OverflowError, TypeError)
type Stamp = tuple[int, int, int, int]


class Unsettled(Exception):
    """An immutable SQLite connection would overlook potentially committed changes."""


@dataclass(frozen=True)
class Snapshot:
    folder: Path
    report: Manifest
    stamp: Stamp
    schema: Schema


def _stamp(path: Path) -> Stamp:
    stat = regular_file(path).stat()
    # Even a mode=ro WAL connection can create a shared-memory file. Never do that
    # here. immutable=1 is safe only when the main file by itself is sufficient.
    for suffix in ("-wal", "-journal"):
        sidecar = local_path(Path(str(path) + suffix))
        if sidecar.exists() and regular_file(sidecar).stat().st_size:
            raise Unsettled
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


def _uri(path: Path) -> str:
    return regular_file(path).as_uri() + "?mode=ro&immutable=1"


def _read(path: Path, *, verified: bool = False) -> tuple[Stamp, Schema]:
    stamp = _stamp(path)
    with closing(sqlite3.connect(_uri(path), uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        # verify() already checked every page and foreign key in the snapshot.
        tables = (
            {row[0] for row in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
            if verified
            else check_database(db)
        )
        schema = layout(db, tables)
    if _stamp(path) != stamp:
        raise Unsettled
    return stamp, schema


def _latest(folder: Path) -> Snapshot | None:
    candidates = list(local_path(folder).iterdir())
    latest: Snapshot | None = None
    invalid = incompatible = 0
    ambiguous = False
    for candidate in candidates:
        try:
            root = local_path(candidate)
            if not root.is_dir():
                continue
            path = root / DATABASE
            stamp = _stamp(path)
            manifest = _stamp(root / MANIFEST)
            report = verify(root)
            if report.created_at.astimezone(UTC) > datetime.now(UTC) or report.paused_jobs < 0:
                raise Unsupported
            checked, schema = _read(path, verified=True)
            if checked != stamp or manifest != _stamp(root / MANIFEST):
                raise Unsettled
        except Unsupported:
            incompatible += 1
            continue
        except (*ERRORS, Unsettled):
            invalid += 1
            continue
        if latest is None or report.created_at > latest.report.created_at:
            latest = Snapshot(root, report, stamp, schema)
            ambiguous = False
        elif (
            report.created_at == latest.report.created_at
            and report.checksums != latest.report.checksums
        ):
            ambiguous = True
    print(
        f"略過未通過驗證或無法讀取的目錄 {invalid} 份，版本或時間需另核對的備份 {incompatible} 份。"
    )
    if ambiguous:
        print("最新時間有多份內容不同的備份，請分開核對。")
        return None
    return latest


def _different(table: str, column: str) -> str:
    # Compare what would survive _portable_copy, not host paths, transient
    # errors or jobs paused in the backup.
    live, old = f'l."{column}"', f'b."{column}"'
    if table == "meeting_processing":
        live = portable_processing(column, live)
    if table == "meetings":
        if column in {"media_path", "teams_path"}:
            return f"({live} IS NULL) != ({old} IS NULL)"
        if column == "error_message":
            return "0"
        if column in {"status", "error_code"}:
            replaced = "'failed'" if column == "status" else "'RecoveryReview'"
            live = f"""CASE WHEN EXISTS (SELECT 1 FROM main.pipeline_jobs j
                WHERE j.meeting_id=l.id AND j.status IN ('queued','running'))
                THEN {replaced} ELSE {live} END"""
    return f"{live} IS NOT {old}"


def _count(db: sqlite3.Connection, table: str, schema: Schema) -> tuple[int, int, int]:
    columns = schema[table]
    keys = [name for name, _, pk in columns if pk]
    join = " AND ".join(f'l."{key}"=b."{key}"' for key in keys)
    changed = " OR ".join(_different(table, name) for name, _, pk in columns if not pk) or "0"
    current, matches, updates = db.execute(f"""
        SELECT count(*), count(b."{keys[0]}"),
               count(CASE WHEN b."{keys[0]}" IS NOT NULL AND ({changed}) THEN 1 END)
          FROM main."{table}" l LEFT JOIN saved."{table}" b ON {join}
    """).fetchone()
    saved = db.execute(f'SELECT count(*) FROM saved."{table}"').fetchone()[0]
    return current - matches, updates, saved - matches


def _compare(current: Path, latest: Snapshot, stamp: Stamp, schema: Schema) -> list[str]:
    saved = latest.folder / DATABASE
    if latest.schema != schema:
        raise Unsupported
    if _stamp(current) != stamp or _stamp(saved) != latest.stamp:
        raise Unsettled
    lines = []
    with closing(sqlite3.connect(_uri(current), uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA temp_store=MEMORY")
        db.execute("PRAGMA query_only=ON")
        db.execute("ATTACH DATABASE ? AS saved", (_uri(saved),))
        for table, title in LABELS.items():
            if table not in schema:
                continue
            new, changed, removed = _count(db, table, schema)
            if new or changed or removed:
                lines.append(f"{title}　目前新增 {new}，已變動 {changed}，僅備份有 {removed}")
    if _stamp(current) != stamp or _stamp(saved) != latest.stamp:
        raise Unsettled
    return lines


def preflight(folder: Path, current: Path) -> int:
    live = None
    try:
        live = _read(current)
        print("目前 SQLite 可讀，完整性與外鍵檢查通過。")
    except Unsettled:
        print("目前庫有未合併的日誌或仍在變動。請保留資料庫與所有同名附檔。")
    except Unsupported:
        print("目前庫可讀，但資料表或遷移版本不在支援範圍。")
    except ERRORS:
        print("目前庫無法完整讀取或未通過檢查。請保留現場。")
    try:
        latest = _latest(folder)
    except ERRORS:
        latest = None
    if latest is None:
        print("找不到唯一可核對的最新備份。差異未知，請勿切換。")
        return 1
    report = latest.report
    print(
        f"最近通過驗證的備份 {json.dumps(latest.folder.name, ensure_ascii=False)}，快照時間 {report.created_at.astimezone(UTC).isoformat()}。"
    )
    print(f"共 {report.meetings} 場會議。副本暫停 {report.paused_jobs} 筆工作。")
    print(
        f"備份未加密，含 {report.voice_samples} 筆聲音樣本。舊備份可能帶回已移除的影音或聲音記憶。"
    )
    try:
        if live is not None:
            lines = _compare(current, latest, *live)
            print(
                "切換後，新增項目不會帶入，變動項目回到備份時的內容，僅備份有的項目可能重新出現。"
            )
            print("\n".join(lines) if lines else "已比對的進度資料列沒有差異。")
            if not any(line.startswith(LABELS["voice_samples"]) for line in lines):
                print("聲音樣本　僅備份有 0")
            print("未比對檔案內容、瀏覽器暫存和背景工作。請先還原到新目錄核對，保留原庫。")
            return 0
    except Unsupported:
        print("兩庫的結構或版本不一致，請核對升級前的程式版本。")
    except (*ERRORS, Unsettled):
        print("無法完成全部項目的比較。")
    print("僅備份有的聲音樣本數未知。進度差異未知。請保留原庫，在新目錄驗證副本，暫勿切換。")
    return 2
