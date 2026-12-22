"""Preview and confirm removal of one meeting's local audio. Never exposed over HTTP."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sqlite3
import sys
from contextlib import ExitStack, closing
from dataclasses import dataclass
from pathlib import Path
from typing import NoReturn

from sqlalchemy.exc import ArgumentError

from .evidence import sha256_file
from .local_storage import (
    MEDIA_EXTENSIONS,
    StorageError,
    check_meeting_id,
    database_path,
    local_path,
    media_file,
    regular_file,
)
from .workspace_paths import add_desk_options, maintenance_settings

AUDIO = MEDIA_EXTENSIONS | {".pcm", ".aac", ".opus", ".m4b"}
CHUNKS = Path("raw/audio_chunks")


@dataclass(frozen=True)
class AudioFile:
    path: Path
    kind: str
    size: int
    digest: str


def _fail(error: OSError) -> NoReturn:
    raise error


def _classify(relative: Path) -> str | None:
    name = relative.name.lower()
    # evidence._write_wav uses mkstemp(prefix=".audio-0000.wav.") in the chunk directory.
    temporary = re.fullmatch(r"\.(.+)\.([a-z0-9_]{8}|tmp|part)", name)
    candidate = temporary[1] if temporary else name.removesuffix(".tmp").removesuffix(".part")
    if Path(candidate).suffix not in AUDIO:
        if relative.is_relative_to(CHUNKS) and Path(name).suffix not in {".json", ".jsonl"}:
            raise StorageError(f"分段目錄有無法辨認的檔案，請先檢查 {relative}。")
        return None
    if relative.is_relative_to(CHUNKS):
        kind = "PCM 分段"
    elif relative.parent in (Path("."), Path("derived"), Path("clips"), Path("tmp")):
        kind = "衍生音訊"
    else:
        raise StorageError(f"音訊位置無法確認，請先檢查 {relative}。")
    return "中斷暫存" if candidate != name or relative.parent == Path("tmp") else kind


def _files(root: Path, mid: str, original: Path | None) -> list[AudioFile]:
    result: list[AudioFile] = []
    media = local_path(root / "media" / mid)
    runs = local_path(root / "runs" / mid)
    for folder in (media, runs):
        if not folder.exists():
            continue
        for parent, dirs, files in folder.walk(on_error=_fail):
            for subdir in dirs:
                local_path(parent / subdir)
            for name in files:
                path = local_path(parent / name)
                if path == original:
                    continue
                kind = _classify(path.relative_to(folder))
                if kind is None:
                    continue
                if folder == media:
                    raise StorageError(f"發現未登記的媒體，請先確認歸屬 {path}。")
                regular_file(path)
                result.append(AudioFile(path, kind, path.stat().st_size, sha256_file(path)))
    result.sort(key=lambda file: file.path)
    # Delete the original last so a failed partial cleanup can still be retried.
    if original is not None and original.exists():
        regular_file(original)
        result.append(
            AudioFile(original, "原始錄音或影片", original.stat().st_size, sha256_file(original))
        )
    return result


def _confirm_code(
    database: Path, root: Path, meeting: tuple[object, ...], files: list[AudioFile]
) -> str:
    signature = [str(database), str(root), meeting, [(str(f.path), f.digest) for f in files]]
    return hashlib.sha256(json.dumps(signature).encode()).hexdigest()[:16]


def _clear(
    db: sqlite3.Connection, database: Path, root: Path, mid: str, confirm: str | None
) -> None:
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("BEGIN IMMEDIATE" if confirm is not None else "BEGIN")
    if db.execute("SELECT 1 FROM sqlite_schema WHERE type='trigger'").fetchone():
        raise StorageError("不支援含自訂觸發器的資料庫。")
    row = db.execute(
        "SELECT id,title,status,media_path,media_sha256,media_deleted_at FROM meetings WHERE id=?",
        (mid,),
    ).fetchone()
    if row is None:
        raise StorageError("查無這場會議，請核對資料庫與識別碼。")
    if (
        row[2] not in ("ready", "failed", "archived")
        or db.execute(
            "SELECT 1 FROM pipeline_jobs WHERE meeting_id=? AND status IN ('queued','running')",
            (mid,),
        ).fetchone()
    ):
        raise StorageError("這場會議還有處理中的工作，請先等工作結束。")
    original = media_file(root, mid, row[3], missing_ok=True) if row[3] is not None else None
    files = _files(root, mid, original)
    if original and original.exists() and (not files or (row[4] and files[-1].digest != row[4])):
        raise StorageError("原音與上傳時的 SHA-256 不符。")
    paths = {f.path for f in files}
    if database in paths:
        raise StorageError("資料庫不可放在音訊路徑。")
    # Refuse shared references, including paths reached via an unexpected meeting directory.
    for owner, media, teams in db.execute("SELECT id,media_path,teams_path FROM meetings"):
        # A moved database may have IDs which share a runs directory on Windows,
        # even when neither owner has a media attachment.
        check_meeting_id(owner)
        if owner != mid and owner.casefold() == mid.casefold():
            raise StorageError("不同會議的目錄名稱僅有大小寫差異，無法判斷歸屬。")
        for stored, attachment in ((media if owner != mid else None, False), (teams, True)):
            if (
                stored is not None
                and media_file(root, owner, stored, teams=attachment, missing_ok=True) in paths
            ):
                raise StorageError("其他會議或附件共用檔案，已停止。")

    print(f"會議 {mid}  {row[1]!r}\n資料庫 {database}\n資料目錄 {root}")
    if not files and original is None:
        print("在這場會議的本機儲存範圍內未找到音訊，沒有變更。")
        return
    for item in files:
        print(f"{item.kind}  {item.size} bytes  {item.path.relative_to(root)}")
    if original and not original.exists():
        print("已登記的原音遺失，確認後將移除失效的檔案連結。")
    print(
        f"將永久移除 {len(files)} 個檔案，共 {sum(f.size for f in files)} bytes。此操作無法復原。"
    )
    print(
        "保留逐字稿、Teams 文字附件、引文、手稿與備份。另存副本、瀏覽器快取與已交付的音訊不受影響。"
    )
    code = _confirm_code(database, root, row, files)
    if confirm is None:
        print(
            f"目前僅預覽。確認範圍後，保留原本的工作庫選項，在同一條指令末尾加上 --confirm {code}"
        )
        return
    if code != confirm:
        raise StorageError("確認碼不符或內容有變動，請重新預覽。")
    db.execute(
        """UPDATE meetings SET media_path=NULL, media_deleted_at=coalesce(media_deleted_at,CURRENT_TIMESTAMP),
           updated_at=CURRENT_TIMESTAMP WHERE id=?""",
        (mid,),
    )
    removed = 0
    try:
        for item in files:
            if sha256_file(regular_file(item.path)) != item.digest:
                raise StorageError("檔案已變更。")
            item.path.unlink()
            removed += 1
        if _files(root, mid, original):
            raise StorageError("仍有音訊。")
        db.commit()
    except (StorageError, OSError, sqlite3.Error) as error:
        raise StorageError(
            f"清除未完成，已移除 {removed} 個檔案，無法取回。請檢查權限並重新預覽剩餘範圍。"
        ) from error
    print(f"已移除 {removed} 個檔案，這場會議的本機音訊已清除。")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="僅限本機，單場會議永久清除音訊。請先停止 API 與 worker。"
    )
    add_desk_options(parser)
    parser.add_argument("meeting_id")
    parser.add_argument("--confirm", help="上次預覽顯示的確認碼")
    args = parser.parse_args(argv)
    try:
        check_meeting_id(args.meeting_id)
        settings = maintenance_settings(args)
        database, root = database_path(settings), local_path(settings.data_dir)
        if not root.is_dir() or (root / "backup.json").exists():
            raise StorageError("請確認這是使用中的資料目錄。")
        with ExitStack() as stack:
            lock = local_path(Path(str(database) + ".worker-lock"))
            if args.confirm is not None and lock.exists():
                guard = stack.enter_context(closing(sqlite3.connect(regular_file(lock), timeout=0)))
                guard.execute("BEGIN IMMEDIATE")
            mode = "ro" if args.confirm is None else "rw"
            db = stack.enter_context(
                closing(sqlite3.connect(f"{database.as_uri()}?mode={mode}", uri=True, timeout=0))
            )
            _clear(db, database, root, args.meeting_id, args.confirm)
    except StorageError as error:
        print(f"未完成。{error}", file=sys.stderr)
        return 1
    except (OSError, sqlite3.Error, ValueError, ArgumentError):
        print("未完成。請先停止 API 與 worker，核對設定、資料庫與檔案權限。", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
