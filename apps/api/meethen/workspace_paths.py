"""Storage layout shared by the local desk and its maintenance commands."""

from __future__ import annotations

import argparse
import os
import re
import tempfile
from dataclasses import dataclass
from pathlib import Path

from .config import Settings
from .local_storage import StorageError, local_path

PORT = 8411
PACKAGE = Path(__file__).resolve().parent
SOURCE = PACKAGE.parent.parts[-2:] == ("apps", "api")
CHECKOUT = PACKAGE.parents[2] if SOURCE else Path.cwd()


def default_root() -> Path:
    configured = os.environ.get("MEETHEN_ROOT")
    if configured:
        return Path(configured).expanduser()
    return (CHECKOUT.parent if SOURCE else Path.home()) / "Meethen-data"


def checked(path: Path) -> Path:
    try:
        return local_path(path.expanduser())
    except StorageError as exc:
        raise ValueError(str(exc)) from exc


def intersects(first: Path, second: Path) -> bool:
    return first.is_relative_to(second) or second.is_relative_to(first)


@dataclass(frozen=True)
class WorkspacePaths:
    root: Path
    store: Path
    models: Path

    @classmethod
    def resolve(
        cls, root: Path | None = None, store: Path | None = None, models_dir: Path | None = None
    ) -> WorkspacePaths:
        # A standalone --store doubles as a sandbox. It must never clean up
        # another installation's staging area or discover its models.
        isolated = store is not None and root is None
        if isolated:
            root = store
        base = checked(root or default_root())
        workspace = checked(store or base / "workspace")
        configured = None if isolated else os.environ.get("MEETHEN_MODELS_DIR")
        models = checked(models_dir or (Path(configured) if configured else base / "models"))
        for directory in (base, workspace, models):
            if (directory / "backup.json").exists():
                raise ValueError("Restore the snapshot to a new workspace before opening it")
            if (
                directory == directory.parent
                or directory.as_posix().startswith("//")
                or "?" in str(directory)
            ):
                raise ValueError("Choose local directories below a volume root")
        if intersects(workspace, models) and not (isolated and models == workspace / "models"):
            raise ValueError("Keep model storage separate from workspace data")
        for name in ("temp", "cache", "logs", "backups", "runtime"):
            folder = checked(base / name)
            if intersects(folder, models) or (not isolated and intersects(folder, workspace)):
                raise ValueError(
                    "Keep workspace and models separate from temporary and runtime data"
                )
        return cls(base, workspace, models)

    def validate(self, bundle: Path, account: Path) -> None:
        if intersects(bundle, account):
            raise ValueError("Keep ChatGPT credentials separate from the web bundle.")
        for directory in (self.root, self.store, self.models):
            if intersects(directory, bundle):
                raise ValueError("Keep the web bundle and private data in separate directories.")
            if intersects(directory, account):
                raise ValueError("Keep ChatGPT credentials separate from workspace data.")

    def prepare(self) -> None:
        for name in ("temp", "cache", "backups", "logs"):
            folder = self.root / name
            if folder.resolve() != folder:
                raise ValueError("Choose a local storage root without linked subdirectories")
            folder.mkdir(parents=True, exist_ok=True)
        # Starlette spools uploads before the request handler runs. This
        # process owns the desk only. Never change the user's system TEMP.
        tempfile.tempdir = str(self.root / "temp")


def db_file(root: Path, name: str) -> Path:
    if not re.fullmatch(r"[a-zA-Z0-9_-]+\.(?:db|sqlite|sqlite3)", name):
        raise ValueError("Expected a SQLite filename such as meethen.db")
    return root / name


def add_desk_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--desk", action="store_true", help="Use the personal desk instead of worker settings"
    )
    parser.add_argument("--root", type=Path)
    parser.add_argument("--store", type=Path)
    parser.add_argument("--database", help="Desk database filename")


def maintenance_settings(args: argparse.Namespace) -> Settings:
    if not (args.desk or args.root or args.store or args.database):
        return Settings()
    paths = WorkspacePaths.resolve(args.root, args.store)
    db = db_file(paths.store, args.database or "meethen.db")
    return Settings(data_dir=paths.store, database_url="sqlite:///" + db.as_posix())
