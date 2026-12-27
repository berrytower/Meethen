"""Run a minutes client in an empty directory without a shell or inherited API settings."""

from __future__ import annotations

import asyncio
import os
import signal
import subprocess
import sys
import tempfile
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import IO, Literal

type Client = Literal["claude_code", "antigravity"]
type Check = Callable[[], Awaitable[None]]

if sys.platform == "win32":
    import ctypes
    from ctypes import wintypes

    _CREATION_FLAGS = subprocess.CREATE_NO_WINDOW
    _kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel.CreateJobObjectW.argtypes = [wintypes.LPVOID, wintypes.LPCWSTR]
    _kernel.CreateJobObjectW.restype = wintypes.HANDLE
    _kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _kernel.OpenProcess.restype = wintypes.HANDLE
    _kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    _kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    _kernel.CloseHandle.argtypes = [wintypes.HANDLE]

    def _track(child: subprocess.Popen[bytes]) -> Callable[[], None]:
        """Keep helpers that inherit the request's pipes in the same Windows job."""
        job = _kernel.CreateJobObjectW(None, None)
        if not job:
            raise ctypes.WinError(ctypes.get_last_error())
        handle = _kernel.OpenProcess(0x100 | 0x1, False, child.pid)  # SET_QUOTA | TERMINATE
        try:
            if not handle or not _kernel.AssignProcessToJobObject(job, handle):
                raise ctypes.WinError(ctypes.get_last_error())
        except OSError:
            _kernel.CloseHandle(job)
            raise
        finally:
            if handle:
                _kernel.CloseHandle(handle)

        def stop_job() -> None:
            _kernel.TerminateJobObject(job, 1)
            _kernel.CloseHandle(job)

        return stop_job

else:
    _CREATION_FLAGS = 0

    def _track(child: subprocess.Popen[bytes]) -> Callable[[], None]:
        """Stop the entire process group created by start_new_session."""

        def stop_group() -> None:
            with suppress(ProcessLookupError):
                os.killpg(child.pid, signal.SIGKILL)

        return stop_group


class ClientError(Exception):
    """Only stable error codes may reach an HTTP response."""

    def __init__(self, code: str = "client_failed"):
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Program:
    path: Path
    identity: tuple[int, int, int, int]

    @classmethod
    def find(cls, client: Client) -> Program:
        name = "claude" if client == "claude_code" else "agy"
        if os.name == "nt":
            name += ".exe"
        folders = [Path.home() / ".local/bin"]
        if os.name == "nt" and client == "antigravity" and os.getenv("LOCALAPPDATA"):
            folders.insert(0, Path(os.environ["LOCALAPPDATA"]) / "agy/bin")
        folders.extend(Path(value.strip('"')) for value in os.get_exec_path())
        for folder in folders:
            if not folder.is_absolute() or folder.drive.startswith("\\\\"):
                continue
            with suppress(OSError, RuntimeError, ValueError):
                path = (folder / name).resolve(strict=True)
                if (
                    path.drive.startswith("\\\\")
                    or path.parent == Path.cwd().resolve()
                    or (os.name == "nt" and path.suffix.lower() != ".exe")
                    or not path.is_file()
                    or not os.access(path, os.X_OK)
                ):
                    continue
                stat = path.stat()
                return cls(path, (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns))
        raise ClientError("client_missing")


def _environment() -> dict[str, str]:
    # Keep OS keyring access. The CLI, not Meethen, owns the user's sign-in.
    allowed = {
        "HOME",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "PATH",
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "TEMP",
        "TMP",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "USER",
        "USERNAME",
        "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS",
    }
    return {k: v for k, v in os.environ.items() if k.upper() in allowed} | {
        "NO_COLOR": "1",
        "DISABLE_AUTOUPDATER": "1",
        "CLAUDE_CODE_SKIP_PROMPT_HISTORY": "1",
    }


def _write(pipe: IO[bytes], data: bytes) -> None:
    with pipe:
        pipe.write(data)


def _read(pipe: IO[bytes], limit: int) -> bytes:
    with pipe:
        data = pipe.read(limit + 1)
        if len(data) > limit:
            raise ClientError()
        return data


async def invoke(
    program: Program, args: list[str], *, data: bytes = b"", check: Check | None = None
) -> str:
    """Windows selector loops require threaded pipe I/O. Cancel the child before closing pipes."""
    try:
        async with asyncio.timeout(600 if data else 20):
            with tempfile.TemporaryDirectory(prefix="meethen-task-") as work:
                child = subprocess.Popen(
                    [str(program.path), *args],
                    cwd=work,
                    env=_environment(),
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    creationflags=_CREATION_FLAGS,
                    start_new_session=sys.platform != "win32",
                )
                assert child.stdin and child.stdout and child.stderr
                readers = [
                    asyncio.create_task(asyncio.to_thread(_read, child.stdout, 4_000_000)),
                    asyncio.create_task(asyncio.to_thread(_read, child.stderr, 500_000)),
                ]
                writer = None
                stop = None
                try:
                    stop = _track(child)
                    if data:
                        if check is None:
                            raise ClientError()
                        await check()
                    writer = asyncio.create_task(asyncio.to_thread(_write, child.stdin, data))
                    await asyncio.gather(*(asyncio.shield(t) for t in [*readers, writer]))
                    while child.poll() is None:
                        await asyncio.sleep(0.05)
                finally:
                    if stop is not None:
                        stop()
                    if child.poll() is None:
                        with suppress(OSError):
                            child.kill()
                    if writer is None:
                        child.stdin.close()
                    else:
                        await asyncio.gather(writer, return_exceptions=True)
                    await asyncio.gather(*readers, return_exceptions=True)
                    await asyncio.to_thread(child.wait)
                out, err = (t.result() for t in readers)
                if child.returncode:
                    diagnostics = (err + out).lower()
                    if any(s in diagnostics for s in (b"quota", b"rate limit", b"usage limit")):
                        raise ClientError("subscription_limit")
                    if not data and ("login" in args or "auth" in args):
                        raise ClientError("client_login")
                    raise ClientError()
                return (out or (err if not data else b"")).decode("utf-8-sig")
    except TimeoutError:
        raise ClientError("draft_timeout") from None
    except (OSError, UnicodeError, ValueError, subprocess.SubprocessError):
        raise ClientError() from None
