from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

_suite = tempfile.TemporaryDirectory(prefix="meethen-tests-", ignore_cleanup_errors=True)
TEST_ROOT = Path(_suite.name)
# The CLI and worker subprocesses inherit these defaults before importing settings.
for name in tuple(os.environ):
    if name.startswith("MEETHEN_"):
        del os.environ[name]
os.environ["MEETHEN_ROOT"] = str(TEST_ROOT / "desk")
os.environ["MEETHEN_PORT"] = "8000"
os.environ["MEETHEN_TEXT_ONLY"] = "false"
os.environ["MEETHEN_DATA_DIR"] = str(TEST_ROOT)
os.environ["MEETHEN_DATABASE_URL"] = f"sqlite:///{TEST_ROOT / 'test.db'}"
os.environ["MEETHEN_EMBEDDED_WORKER"] = "false"
os.environ["MEETHEN_CHATGPT_HOME"] = str(TEST_ROOT / "chatgpt")


def pytest_unconfigure() -> None:
    """Release the isolated SQLite handles before removing this run's files on Windows."""
    database = sys.modules.get("meethen.db")
    engine = getattr(database, "engine", None)
    if engine is not None and engine.url.database == str(TEST_ROOT / "test.db"):
        engine.dispose()
    _suite.cleanup()
