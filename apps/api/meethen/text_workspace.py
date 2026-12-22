"""Run a private text workspace with optional ChatGPT sign-in."""

from __future__ import annotations

import argparse
import os
import shutil
import socket
import sys
from pathlib import Path

import uvicorn

from .config import Settings
from .local_storage import StorageError, regular_file
from .workspace_paths import CHECKOUT, PORT, WorkspacePaths, checked, db_file

DISABLED = "http://127.0.0.1:1/disabled"
HOST = "127.0.0.1"


def configure(store: Path, database: str, *, port: int = PORT) -> Path:
    root = checked(store)
    if root == root.parent or root.as_posix().startswith("//") or "?" in str(root):
        raise ValueError("Choose a local workspace directory")
    if (root / "backup.json").exists():
        raise ValueError("Restore the snapshot to a new workspace before opening it")
    target = db_file(root, database)
    # SQLite may touch sidecars and the worker lock on its first connection.
    # Reject redirected or shared files before imports can open the database.
    for subdir in ("media", "runs"):
        checked(root / subdir)
    try:
        for suffix in ("", "-shm", "-wal", "-journal", ".worker-lock", ".worker-lock-journal"):
            regular_file(Path(str(target) + suffix), missing_ok=True)
    except StorageError as exc:
        raise ValueError("The database must be a local regular file") from exc
    if (
        not target.exists()
        and root.is_dir()
        and any(file.suffix.lower() in {".db", ".sqlite", ".sqlite3"} for file in root.iterdir())
    ):
        raise ValueError("Another database exists here. Check --store and --database.")
    root.mkdir(parents=True, exist_ok=True)
    os.environ.update(
        MEETHEN_DATA_DIR=str(root),
        MEETHEN_DATABASE_URL="sqlite:///" + target.as_posix(),
        MEETHEN_PORT=str(port),
        MEETHEN_TEXT_ONLY="true",
        MEETHEN_EMBEDDED_WORKER="false",
        MEETHEN_AGENT_BASE_URL=DISABLED,
        MEETHEN_ASR_BASE_URL=DISABLED,
    )
    return target


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--root", type=Path, help="Meethen data root next to the checkout by default"
    )
    parser.add_argument(
        "--store", type=Path, help="Workspace directory (isolated unless --root is also set)"
    )
    parser.add_argument("--models-dir", type=Path, help="Location of downloaded model files")
    parser.add_argument("--database", default="meethen.db")
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument(
        "--web", type=Path, help="Dedicated directory containing a built web client"
    )
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535:
        parser.error("Choose a port between 1024 and 65535")
    bundle = (args.web or CHECKOUT / "apps/web/dist").resolve()
    if not (bundle / "index.html").is_file() or not (bundle / "assets").is_dir():
        parser.error("Build the web client first with pnpm --dir apps/web build")
    try:
        args.paths = WorkspacePaths.resolve(args.root, args.store, args.models_dir)
    except ValueError as exc:
        parser.error(str(exc))
    store = args.store = args.paths.store
    if store.is_relative_to(bundle) or bundle.is_relative_to(store):
        parser.error("Keep the web bundle and private data in separate directories.")
    # Reserve the address before creating a store or running database migrations.
    with socket.socket() as listener:
        try:
            if sys.platform == "win32":
                listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            else:
                listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind((HOST, args.port))
            listener.listen()
        except OSError as exc:
            parser.error(
                f"Cannot open http://{HOST}:{args.port}/desk ({exc}). Check the running service."
            )
        _serve(parser, args, bundle, listener)


def _serve(
    parser: argparse.ArgumentParser, args: argparse.Namespace, bundle: Path, listener: socket.socket
) -> None:
    try:
        paths = getattr(args, "paths", None) or WorkspacePaths.resolve(store=args.store)
        home = Settings().chatgpt_home.expanduser().resolve()
        paths.validate(bundle, home)
        db = configure(paths.store, args.database, port=args.port)
        paths.prepare()
    except (ValueError, OSError) as exc:
        parser.error(str(exc))
    # Configure before importing any module that creates the SQLAlchemy engine.
    from .config import get_settings
    from .main import app
    from .web_shell import SPAStaticFiles

    settings = get_settings()
    if (
        not settings.text_only
        or settings.embedded_worker
        or settings.data_dir != db.parent
        or settings.port != args.port
        or settings.chatgpt_home.expanduser().resolve() != home
    ):
        parser.error("Unexpected cached settings. Start a new Python process.")
    app.routes[:] = [
        route for route in app.routes if getattr(route, "name", None) not in {"web", "root"}
    ]
    web = SPAStaticFiles(directory=bundle, html=True)
    from . import workspace_catalog, workspace_controls

    if settings.text_only:
        from .speech_api import router as speech_router
        from .speech_service import SpeechService

        app.state.catalog = workspace_catalog.configure(
            db.parent, paths.root / "cache/huggingface/hub", models_dir=paths.models
        )
        app.include_router(workspace_controls.router)
        app.state.speech = SpeechService(settings, args.port)
        app.include_router(speech_router)
        web.speech_enabled = True
    from .draft_assistant import Assistant, router
    from .subscription import ChatGPTAccount

    app.state.drafts = Assistant(
        args.port, ChatGPTAccount(settings), settings.draft_prompt_version, configured=True
    )
    app.include_router(router)
    web.preferences_enabled = True
    web.drafts_enabled = True
    app.mount("/", web, name="web")
    free = shutil.disk_usage(db.parent).free / 2**30
    print(f"Models | {paths.models}", flush=True)
    print(f"Meethen | {db} | {free:.2f} GiB free", flush=True)
    print(f"http://{HOST}:{args.port}/desk", flush=True)
    # On Windows a browser cancelling a poll can reset a Proactor socket
    # during connection_lost and leave server.wait_closed() waiting forever.
    # This loopback server only uses sockets. Speech pipes have their own
    # blocking reader thread. Older Uvicorn releases lack custom loop factories.
    selector = sys.platform == "win32" and hasattr(uvicorn.Config, "get_loop_factory")
    config = uvicorn.Config(
        app,
        host=HOST,
        port=args.port,
        access_log=False,
        proxy_headers=False,
        loop="asyncio:SelectorEventLoop" if selector else "auto",
    )
    uvicorn.Server(config).run(sockets=[listener])


if __name__ == "__main__":
    main()
