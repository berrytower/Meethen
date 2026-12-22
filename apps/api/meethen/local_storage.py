"""Local storage boundaries shared by the workspace, workers and offline tools."""

import os
import re
import stat
from pathlib import Path, PureWindowsPath

from sqlalchemy.engine import make_url

from .config import Settings

MEDIA_EXTENSIONS = {
    ".wav",
    ".mp3",
    ".m4a",
    ".mp4",
    ".mpeg",
    ".mpga",
    ".ogg",
    ".webm",
    ".flac",
    ".mov",
}
TEAMS_EXTENSIONS = {".vtt", ".docx"}


class StorageError(Exception):
    pass


def local_path(path: Path) -> Path:
    if path.anchor.startswith(("//", "\\\\")):
        raise StorageError("請使用本機磁碟。")
    path = Path(os.path.abspath(path))
    for part in (*reversed(path.parents), path):
        if part.is_symlink() or part.is_junction():
            raise StorageError(f"不使用符號連結或目錄接合點，請確認 {part}。")
    return path


def regular_file(path: Path, *, missing_ok: bool = False) -> Path:
    path = local_path(path)
    try:
        info = path.stat()
    except FileNotFoundError as error:
        if missing_ok:
            return path
        raise StorageError(f"缺少必要檔案，請確認 {path}。") from error
    if not stat.S_ISREG(info.st_mode):
        raise StorageError(f"缺少必要檔案，請確認 {path}。")
    if info.st_nlink != 1:
        raise StorageError(f"請改用沒有硬連結的獨立檔案 {path}。")
    return path


def database_path(settings: Settings) -> Path:
    url = make_url(settings.database_url)
    if (
        url.drivername not in {"sqlite", "sqlite+pysqlite"}
        or url.query
        or url.host
        or url.username
        or url.password
        or url.port
        or not url.database
        or url.database.startswith(("file:", ":memory:"))
    ):
        raise StorageError("只支援本機 SQLite 檔案，請核對 MEETHEN_DATABASE_URL。")
    source = regular_file(local_path(Path(url.database)))
    for suffix in ("-wal", "-shm", "-journal"):
        sidecar = local_path(Path(str(source) + suffix))
        if sidecar.exists():
            regular_file(sidecar)
    return source


def check_meeting_id(mid: str) -> None:
    if (
        not isinstance(mid, str)
        or not re.fullmatch(r"[\w-]{1,36}", mid, re.ASCII)
        or PureWindowsPath(mid).is_reserved()
    ):
        raise StorageError("會議識別碼不適用於本機路徑。")


def _check_media(mid: str, suffix: str, teams: bool) -> None:
    check_meeting_id(mid)
    if suffix not in (TEAMS_EXTENSIONS if teams else MEDIA_EXTENSIONS):
        raise StorageError(f"會議 {mid} 的附件格式無法安全搬移。")


def media_reference(mid: str, suffix: str, *, teams: bool = False) -> str:
    """Stable path shared by new uploads and portable backup snapshots."""
    _check_media(mid, suffix, teams)
    return f"media/{mid}/{'teams' if teams else 'recording'}{suffix}"


def media_file(
    root: Path, mid: str, stored: str, *, teams: bool = False, missing_ok: bool = False
) -> Path:
    """Resolve against this workspace only. Never follow an old path to another installation."""
    if not isinstance(stored, str):
        raise StorageError(f"會議 {mid} 的附件路徑無效。")
    source = Path(stored)
    _check_media(mid, source.suffix.lower(), teams)
    directory = Path(os.path.abspath(root)) / "media" / mid
    # Older installations wrote absolute paths with sanitized upload names.
    # Check the parent lexically before inspecting any path from the database.
    if (
        (source.is_absolute() and source.parent != directory)
        or (not source.is_absolute() and stored != f"media/{mid}/{source.name}")
        or not re.fullmatch(r"[\w.() -]+", source.name)
        or PureWindowsPath(source.name).is_reserved()
    ):
        raise StorageError(f"會議 {mid} 的附件不在指定資料目錄，請核對 MEETHEN_DATA_DIR。")
    return regular_file(directory / source.name, missing_ok=missing_ok)


def available_recording(root: Path, mid: str, stored: str | None) -> Path | None:
    """A missing or unsafe file must not prevent reading the meeting's text."""
    if stored is None:
        return None
    try:
        return media_file(root, mid, stored)
    except (StorageError, OSError):
        return None
