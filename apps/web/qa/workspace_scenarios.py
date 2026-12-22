"""Run workspace journeys on a fresh, loopback-only database."""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import ExitStack
from pathlib import Path

from qa_ports import workspace_port

WEB = Path(__file__).resolve().parents[1]
ROOT = WEB.parents[1]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    for name in ("scenarios", "organize"):
        group.add_argument(
            "--" + name,
            dest="suite",
            action="store_const",
            const=name,
            help=f"Test {name} with synthetic data",
        )
    parser.add_argument("--port", default=8487, type=workspace_port)
    parser.add_argument("--screenshots", action="store_true")
    parser.add_argument("--web", type=Path, default=WEB / "dist", help="Path to the web build")
    args = parser.parse_args()
    suite = args.suite
    bundle = args.web.resolve()
    if not (bundle / "index.html").is_file():
        parser.error("Build apps/web first")
    stories: list[dict[str, object]] = []
    if suite == "scenarios":
        sys.path.insert(0, str(ROOT))
        from scripts.meeting_fixtures import browser_materials

        stories = browser_materials()
    cache = ROOT / ".cache"
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="scenarios-", dir=cache) as directory:
        return run_scenario(args, suite, stories, bundle, Path(directory))


def run_scenario(
    args: argparse.Namespace, suite: str, stories: list[dict[str, object]], bundle: Path, run: Path
) -> int:
    data = run / "data"
    data.mkdir()
    db = data / "test.db"
    db_url = f"sqlite:///{db.as_posix()}"
    disabled = "http://127.0.0.1:1/disabled"
    os.environ.update(
        MEETHEN_DATA_DIR=str(data),
        MEETHEN_DATABASE_URL=db_url,
        MEETHEN_CHATGPT_HOME=str(run / "chatgpt"),
        MEETHEN_EMBEDDED_WORKER="false",
        MEETHEN_AGENT_BASE_URL=disabled,
        MEETHEN_ASR_BASE_URL=disabled,
    )
    if suite == "organize":
        os.environ.update(MEETHEN_TEXT_ONLY="true", MEETHEN_PORT=str(args.port))
    import uvicorn
    from meethen.config import get_settings
    from meethen.db import engine
    from meethen.main import app
    from meethen.web_shell import SPAStaticFiles
    from starlette.routing import Mount

    if bundle != WEB / "dist" and suite != "organize":
        app.routes[:] = [
            route for route in app.routes if not isinstance(route, Mount) or route.name != "web"
        ]
        app.mount("/", SPAStaticFiles(directory=bundle, html=True), name="web")

    settings = get_settings()
    if (
        settings.embedded_worker
        or settings.data_dir != data
        or settings.chatgpt_home != run / "chatgpt"
        or settings.database_url != db_url
        or settings.agent_base_url != disabled
        or settings.asr_base_url != disabled
        or db.exists()
    ):
        raise RuntimeError("Expected a new isolated test instance")
    with socket.socket() as bound, ExitStack() as fixtures:
        bound.bind(("127.0.0.1", args.port))
        if suite == "organize":
            from organize_fixture import install, recordings

            fixtures.enter_context(install(app, bundle, args.port))
        config = uvicorn.Config(app, access_log=False, log_level="error")
        server = uvicorn.Server(config)
        thread = threading.Thread(target=server.run, kwargs={"sockets": [bound]}, daemon=True)
        thread.start()
        try:
            for _ in range(300):
                if server.started:
                    break
                if not thread.is_alive():
                    raise RuntimeError("Failed to start the test instance")
                time.sleep(0.1)
            if not server.started or not db.exists():
                raise RuntimeError("Test database is not ready")
            if suite == "organize":
                stories = recordings()
            payload = {
                "port": args.port,
                "stories": stories,
                "screenshots": args.screenshots,
                "suite": suite,
            }
            result = subprocess.run(
                ["node", f"qa/workspace-{suite}.mjs"],
                input=json.dumps(payload).encode(),
                cwd=WEB,
                check=False,
            )
            return result.returncode
        finally:
            server.should_exit = True
            thread.join(timeout=10)
            engine.dispose()


if __name__ == "__main__":
    raise SystemExit(main())
