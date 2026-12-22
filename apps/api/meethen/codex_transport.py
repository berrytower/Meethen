"""Optional local Codex app-server. The client owns its login and receives JSONL."""

import asyncio
import contextlib
import ctypes
import json
import os
import subprocess
import sys
import tempfile
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any


def _desktop() -> list[Path]:
    if sys.platform != "win32":
        return []
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    family = "OpenAI.Codex_2p2nqsd0c76g0"
    count, size = ctypes.c_uint32(), ctypes.c_uint32()
    if (
        kernel.GetPackagesByPackageFamily(
            family, ctypes.byref(count), None, ctypes.byref(size), None
        )
        != 122
    ):
        return []
    names = (ctypes.c_wchar_p * count.value)()
    data = ctypes.create_unicode_buffer(size.value)
    if kernel.GetPackagesByPackageFamily(
        family, ctypes.byref(count), names, ctypes.byref(size), data
    ):
        return []
    result = []
    for name in names:
        length = ctypes.c_uint32(32768)
        directory = ctypes.create_unicode_buffer(length.value)
        if not kernel.GetPackagePathByFullName(name, ctypes.byref(length), directory):
            result.append(Path(directory.value) / "app" / "resources" / "codex.exe")
    return result


def executables() -> list[Path]:
    # The Windows desktop package may be newer than the standalone CLI in PATH.
    paths: list[Path] = []
    with contextlib.suppress(AttributeError, OSError, ValueError):
        paths.extend(_desktop())
    if sys.platform == "darwin":
        paths.append(Path("/Applications/Codex.app/Contents/Resources/codex"))
    name = "codex.exe" if os.name == "nt" else "codex"
    for entry in os.get_exec_path():
        folder = Path(entry.strip('"'))
        if folder.is_absolute() and not folder.drive.startswith("\\\\") and folder != Path.cwd():
            paths.append(folder / name)
    found: list[Path] = []
    for path in paths:
        with contextlib.suppress(OSError, RuntimeError):
            if path.is_file() and os.access(path, os.X_OK):
                resolved = path.resolve(strict=True)
                if resolved not in found:
                    found.append(resolved)
    return found


class Unavailable(Exception):
    def __init__(self, reason: str = "connection"):
        self.reason = reason
        super().__init__(reason)


def _failure(error: Any) -> Unavailable:
    # Do not put server error details, inputs or account data into application logs.
    brief = str(error).lower()
    if any(word in brief for word in ("quota", "usagelimit", "usage_limit", "rate limit", "429")):
        return Unavailable("quota")
    if "unauthorized" in brief or "401" in brief:
        return Unavailable("auth")
    return Unavailable()


_SETTINGS = [
    'history.persistence="none"',
    "features.shell_tool=false",
    "features.apps=false",
    "features.multi_agent=false",
    "features.memories=false",
    "features.hooks=false",
    "features.plugins=false",
    'web_search="disabled"',
    "project_doc_max_bytes=0",
    "mcp_servers={}",
]


class Server:
    def __init__(self, child: subprocess.Popen[bytes], folder: str):
        self.child = child
        self.folder = folder
        self.sequence = 0

    async def _send(self, packet: dict[str, Any]) -> None:
        stream = self.child.stdin
        if not stream:
            raise Unavailable()
        data = (json.dumps(packet, ensure_ascii=False) + "\n").encode()
        # Windows workspaces use a selector loop, which cannot manage subprocess pipes.
        try:
            await asyncio.to_thread(stream.write, data)
            await asyncio.to_thread(stream.flush)
        except asyncio.CancelledError:
            # A worker can still hold the pipe lock. End the child before closing stdin.
            with contextlib.suppress(OSError):
                self.child.kill()
            raise

    async def _event(self) -> dict[str, Any]:
        stream = self.child.stdout
        if not stream:
            raise Unavailable()
        line = await asyncio.to_thread(stream.readline, 6_000_000)
        if not line.endswith(b"\n"):
            raise Unavailable()
        msg = json.loads(line)
        if not isinstance(msg, dict) or ("id" in msg and "method" in msg):
            raise Unavailable()
        if "error" in msg:
            raise _failure(msg["error"])
        return msg

    async def rpc(self, method: str, **params: Any) -> dict[str, Any]:
        self.sequence += 1
        await self._send(dict(id=self.sequence, method=method, params=params))
        while True:
            msg = await self._event()
            if msg.get("id") == self.sequence:
                result = msg.get("result")
                if not isinstance(result, dict):
                    raise Unavailable()
                return result

    async def initialize(self) -> None:
        await self.rpc(
            "initialize",
            clientInfo={"name": "meethen", "title": "Meethen", "version": "1.0"},
            capabilities=None,
        )
        await self._send(dict(method="initialized", params={}))

    async def thread(self, model: str, instructions: str) -> str:
        info = await self.rpc(
            "thread/start",
            model=model,
            modelProvider="openai",
            cwd=self.folder,
            ephemeral=True,
            approvalPolicy="never",
            sandbox="read-only",
            baseInstructions=instructions,
        )
        thread = info["thread"]
        if (
            thread.get("ephemeral") is not True
            or thread.get("path") is not None
            or info.get("model") != model
            or info.get("modelProvider") != "openai"
        ):
            raise Unavailable("codex_changed")
        return str(thread["id"])

    async def turn(
        self, thread: str, parts: list[dict[str, Any]], schema: dict[str, Any], effort: str | None
    ) -> str:
        info = await self.rpc(
            "turn/start", threadId=thread, input=parts, outputSchema=schema, effort=effort
        )
        turn_id = info["turn"]["id"]
        final = ""
        while True:
            msg = await self._event()
            params = msg.get("params", {})
            if params.get("threadId") != thread or params.get("turnId", turn_id) != turn_id:
                continue
            kind = msg.get("method")
            if kind in ("item/started", "item/completed"):
                item = params["item"]
                if item["type"] not in ("userMessage", "agentMessage", "reasoning"):
                    raise Unavailable("invalid_reply")
                if kind == "item/completed" and item["type"] == "agentMessage":
                    final = item["text"]
            if kind == "turn/completed":
                turn = params["turn"]
                if turn["id"] != turn_id or turn["status"] != "completed":
                    raise _failure(turn.get("error"))
                if not final or len(final) > 40_000:
                    raise Unavailable("invalid_reply")
                return final


@contextlib.asynccontextmanager
async def connect(path: Path) -> AsyncIterator[Server]:
    env = {
        k: v
        for k, v in os.environ.items()
        if k.upper()
        not in {
            "OPENAI_API_KEY",
            "CODEX_API_KEY",
            "CODEX_ACCESS_TOKEN",
            "OPENAI_BASE_URL",
            "CODEX_THREAD_ID",
        }
    }
    args = [
        str(path),
        "app-server",
        "--stdio",
        *[a for setting in _SETTINGS for a in ("-c", setting)],
    ]
    creationflags = 0
    if sys.platform == "win32":
        creationflags = subprocess.CREATE_NO_WINDOW
    with tempfile.TemporaryDirectory(prefix="meethen-audio-", ignore_cleanup_errors=True) as folder:
        child = subprocess.Popen(
            args,
            cwd=folder,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=creationflags,
        )
        try:
            server = Server(child, folder)
            await server.initialize()
            yield server
        finally:
            # On cancellation, end the reader/writer before trying to close its buffered pipes.
            if sys.exc_info()[0] and child.poll() is None:
                with contextlib.suppress(OSError):
                    child.kill()
            with contextlib.suppress(OSError):
                await asyncio.to_thread(_close, child)


def _close(child: subprocess.Popen[bytes]) -> None:
    if child.stdin:
        with contextlib.suppress(OSError):
            child.stdin.close()
    try:
        child.wait(timeout=4)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()
    if child.stdout:
        child.stdout.close()
