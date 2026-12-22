"""Coordinate only engines started by this workspace, never external vLLM services."""

from __future__ import annotations

import ctypes
import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
from collections import deque
from collections.abc import Callable, Iterator
from concurrent.futures import CancelledError
from contextlib import AbstractContextManager, ExitStack, contextmanager
from pathlib import Path
from typing import Literal
from uuid import uuid4

import httpx
from fastapi import HTTPException
from pydantic import Field

from .workspace_preferences import Document, Strict

RUNTIME_IMAGE = "meethen/vllm:0.26.0"
RUNTIME_RECORD = Path.home() / ".meethen" / "vllm-runtime.txt"


class Policy(Strict):
    mode: Literal["manual", "demand", "resident"] = "demand"
    gpu: float = Field(default=0.6, ge=0.1, le=0.95)
    context: int = Field(default=8192, ge=512, le=131072)
    precision: Literal["auto", "float16", "bfloat16"] = "auto"
    idle: int = Field(default=180, ge=10, le=3600)
    parallel: bool = False


def run(*command: str, timeout: int = 30) -> str:
    return subprocess.run(
        command,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=True,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ).stdout.strip()


def runtime_available() -> bool:
    """Use the installer record. Even 'wslc inspect' wakes a stopped VM."""
    try:
        if not shutil.which("wslc") or not shutil.which("nvidia-smi"):
            return False
        receipt = RUNTIME_RECORD.read_text(encoding="utf-8").splitlines()
        settings = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "wslc/settings.yaml"
        # Invalidate a stale build after relocating the default WSLC session.
        # This is only a passive check. Starting a session requires a user action.
        if not receipt or receipt[0] != RUNTIME_IMAGE:
            return False
        if len(receipt) != 2:
            return False
        digest = (
            hashlib.sha256(settings.read_bytes()).hexdigest() if settings.exists() else "default"
        )
        return receipt[1] == digest
    except (OSError, UnicodeError):
        return False


def check_cancelled(interrupt: threading.Event | None) -> None:
    if interrupt is not None and interrupt.is_set():
        raise CancelledError


def hardware(directory: Path) -> Document:
    disk = shutil.disk_usage(directory)
    info: Document = {
        "diskFree": disk.free,
        "diskTotal": disk.total,
        "gpu": "",
        "total": 0,
        "free": 0,
        "ram": 0,
        "ramFree": 0,
        "wslc": bool(shutil.which("wslc")),
    }
    if sys.platform == "win32":
        buf = (ctypes.c_ulonglong * 8)()
        buf[0] = ctypes.sizeof(buf)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(buf)):
            info.update(ram=buf[1], ramFree=buf[2])
    elif hasattr(os, "sysconf"):
        info.update(
            ram=os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES"),
            ramFree=os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_AVPHYS_PAGES"),
        )
    try:
        result = run(
            "nvidia-smi",
            "--query-gpu=name,memory.total,memory.free",
            "--format=csv,noheader,nounits",
            timeout=5,
        )
        name, total, free = result.splitlines()[0].split(",")
        info.update(gpu=name, total=int(total), free=int(free))
    except (OSError, IndexError, ValueError, subprocess.SubprocessError):
        pass
    return info


class ResourceManager:
    def __init__(
        self,
        directory: Path,
        *,
        file_access: Callable[[Document], AbstractContextManager[None]] | None = None,
    ):
        self.directory = directory
        self.file_access = file_access
        self.condition = threading.Condition()
        self.live: dict[str, Document] = {}
        self.usage: deque[Document] = deque(maxlen=60)
        self.loading = ""
        self.pending: list[object] = []
        self.closed = threading.Event()
        self.failed: dict[str, str] = {}
        self.shutdown_review: tuple[str, float, Document] | None = None

    @contextmanager
    def exclusive_runtime(self) -> Iterator[None]:
        """Reject a shutdown during inference or a cold start, and serialize new leases."""
        if not self.condition.acquire(blocking=False):
            raise HTTPException(409, "model_busy")
        try:
            if (
                self.closed.is_set()
                or self.pending
                or self.loading
                or any(entry["inUse"] for entry in self.live.values())
            ):
                raise HTTPException(409, "model_busy")
            yield
        finally:
            self.condition.release()

    def managed_models(self) -> dict[str, str]:
        return {mid: entry["container"] for mid, entry in self.live.items() if entry["container"]}

    def status(self) -> Document:
        live = self.live.copy()
        return {
            "loading": self.loading,
            "loaded": list(live),
            "loadIds": {mid: entry["loadId"] for mid, entry in live.items() if "loadId" in entry},
            "errors": self.failed.copy(),
            "history": list(self.usage),
            "waiting": max(0, len(self.pending) - int(bool(self.loading))),
        }

    def _release(self, id: str, *, session: str | None = None) -> None:
        entry = self.live.get(id)
        if not entry:
            return
        if entry["inUse"]:
            raise HTTPException(409, "model_busy")
        if entry["timer"]:
            entry["timer"].cancel()
        if entry["container"]:
            try:
                target = ("--session", session) if session else ()
                run("wslc", *target, "remove", "-f", entry["container"], timeout=60)
            except (OSError, subprocess.SubprocessError) as exc:
                raise HTTPException(503, "unload_failed") from exc
        self.live.pop(id)
        if access := entry.get("fileAccess"):
            access.close()
        self.usage.append({"model": id, "event": "unload", "at": int(time.time())})

    def unload(self, id: str, *, session: str | None = None, load_id: str | None = None) -> None:
        with self.condition:
            if load_id is not None and (
                not load_id or self.live.get(id, {}).get("loadId") != load_id
            ):
                raise HTTPException(409, "model_changed")
            self._release(id, session=session)
            self.condition.notify_all()

    def _launch(
        self, model: Document, policy: Policy, interrupt: threading.Event | None
    ) -> Document:
        mid = model["id"]
        root = Path(model["url"])
        self.loading = mid
        start = time.monotonic()
        container = ""
        try:
            check_cancelled(interrupt)
            stats = hardware(self.directory)
            if not stats["wslc"] or not stats["gpu"]:
                raise HTTPException(503, "runtime_unavailable")
            if (
                stats["free"] < stats["total"] * policy.gpu
                or model["bytes"] > stats["total"] * policy.gpu * 1048576
            ):
                raise HTTPException(409, "insufficient_vram")
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            mount = root
            # Cached HF snapshots can use relative links to the repository's blobs.
            if root.parent.name == "snapshots":
                mount = root.parent.parent
            if not mount.is_dir() or mount == mount.parent or "," in str(mount):
                raise HTTPException(422, "invalid_model_path")
            path = ("/weights/" + root.relative_to(mount).as_posix()).rstrip("/.")
            instance = "meethen-desk-" + uuid4().hex[:14]
            options = []
            if model["kind"] == "llm":
                options = ["--max-model-len", str(policy.context)]
            elif model.get("family") == "whisper":
                # The 448-token decoder limit is smaller than one audio encoder input.
                options = ["--max-num-batched-tokens", "2048"]
            elif model.get("family") == "qwen3_asr":
                # We submit short chunks. Reserving the full 65K context can exhaust VRAM.
                options = ["--max-model-len", "8192"]
            if model.get("family") in ("qwen3_5", "qwen3_5_moe"):
                options.append("--language-model-only")
            token = uuid4().hex
            # run can time out after the container has been created.
            check_cancelled(interrupt)
            container = instance
            run(
                "wslc",
                "run",
                "--pull",
                "never",
                "-d",
                "--name",
                instance,
                "--label",
                "io.meethen.managed=desk",
                "--gpus",
                "all",
                "--shm-size",
                "1G",
                "-p",
                f"127.0.0.1:{port}:8000",
                "-v",
                f"{mount}:/weights:ro",
                "-e",
                "HF_HUB_OFFLINE=1",
                "-e",
                "VLLM_USE_V2_MODEL_RUNNER=0",
                "-e",
                "VLLM_NO_USAGE_STATS=1",
                RUNTIME_IMAGE,
                path,
                "--served-model-name",
                model["model"],
                "--api-key",
                token,
                "--max-num-seqs",
                "1",
                "--enforce-eager",
                "--load-format",
                "safetensors",
                "--dtype",
                policy.precision,
                "--gpu-memory-utilization",
                str(policy.gpu),
                *options,
                timeout=100,
            )
            url = f"http://127.0.0.1:{port}/v1"
            with httpx.Client(timeout=3, trust_env=False) as client:
                while not self.closed.wait(1) and time.monotonic() - start < 300:
                    check_cancelled(interrupt)
                    try:
                        response = client.get(
                            url + "/models", headers={"Authorization": "Bearer " + token}
                        )
                        if response.is_success and any(
                            row["id"] == model["model"] for row in response.json()["data"]
                        ):
                            break
                    except httpx.HTTPError:
                        pass
                    if (
                        int(time.monotonic() - start) % 12 == 0
                        and not json.loads(run("wslc", "inspect", "--type", "container", instance))[
                            0
                        ]["State"]["Running"]
                    ):
                        raise HTTPException(503, "engine_exited")
                else:
                    raise HTTPException(503, "engine_timeout")
            model = model | {"url": url, "key": token}
            check_cancelled(interrupt)
            self.failed.pop(mid, None)
            self.usage.append(
                {
                    "model": mid,
                    "event": "load",
                    "at": int(time.time()),
                    "ms": int((time.monotonic() - start) * 1000),
                    "free": stats["free"],
                }
            )
            return {
                "model": model,
                "container": container,
                "inUse": False,
                "policy": policy,
                "timer": None,
            }
        except Exception as error:
            if container:
                try:
                    run("wslc", "remove", "-f", container, timeout=60)
                except (OSError, subprocess.SubprocessError):
                    self.usage.append(
                        {"model": mid, "event": "cleanup_unconfirmed", "at": int(time.time())}
                    )
            if isinstance(error, CancelledError):
                raise
            self.failed[mid] = error.detail if isinstance(error, HTTPException) else "engine_failed"
            raise HTTPException(503, self.failed[mid]) from error
        finally:
            self.loading = ""

    def _expire(self, mid: str, entry: Document) -> None:
        with self.condition:
            if self.live.get(mid) is entry and not entry["inUse"]:
                self._release(mid)

    @contextmanager
    def acquire(
        self,
        model: Document,
        policy: Policy,
        *,
        explicit: bool = False,
        interrupt: threading.Event | None = None,
    ) -> Iterator[Document]:
        mid = model["id"]
        ticket = object()
        with self.condition:
            self.pending.append(ticket)
            try:
                while not self.closed.is_set():
                    check_cancelled(interrupt)
                    blocked = any(
                        v["inUse"] and (not policy.parallel or key == mid)
                        for key, v in self.live.items()
                    )
                    if not blocked and self.pending[0] is ticket:
                        break
                    self.condition.wait(0.4)
                else:
                    raise HTTPException(503, "shutting_down")
                existing = self.live.get(mid)
                reload = (
                    not existing
                    or existing["policy"] != policy
                    or existing["model"]["generation"] != model["generation"]
                )
                if reload and policy.mode == "manual" and not explicit:
                    raise HTTPException(409, "load_first")
                check_cancelled(interrupt)
                for key in list(self.live):
                    if (not policy.parallel and key != mid) or (mid == key and reload):
                        self._release(key)
                if mid not in self.live:
                    # The container can keep a model mounted between requests.
                    # Transfer the lock only on a successful launch, release on unload.
                    with ExitStack() as access:
                        if self.file_access:
                            access.enter_context(self.file_access(model))
                        entry = self._launch(model, policy, interrupt)
                        entry["loadId"] = uuid4().hex
                        entry["fileAccess"] = access.pop_all()
                        self.live[mid] = entry
                entry = self.live[mid]
                if entry["timer"]:
                    entry["timer"].cancel()
                entry["inUse"] = True
            finally:
                self.pending.remove(ticket)
                self.condition.notify_all()
        try:
            yield entry["model"]
        finally:
            with self.condition:
                entry["inUse"] = False
                self.condition.notify_all()
                if self.closed.is_set():
                    self._release(mid)
                elif policy.mode == "demand":
                    timer = threading.Timer(policy.idle, self._expire, args=(mid, entry))
                    timer.daemon = True
                    entry["timer"] = timer
                    timer.start()

    def close(self) -> None:
        self.closed.set()
        with self.condition:
            self.condition.notify_all()
            for mid, entry in list(self.live.items()):
                if entry["timer"]:
                    entry["timer"].cancel()
                if not entry["inUse"]:
                    self._release(mid)
