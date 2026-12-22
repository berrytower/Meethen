"""Owned safetensor downloads. External and shared HF snapshots are read-only."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import shutil
import sqlite3
import threading
from collections.abc import Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
from fastapi import HTTPException

REPO = re.compile(r"[\w-][\w.-]*/[\w-][\w.-]*", re.ASCII)
FILE = re.compile(r"[a-zA-Z0-9_-][\w.-]*\.(safetensors|json|txt|jinja|model)", re.ASCII)
INSTALL = re.compile("[0-9a-f]{64}")
STAGE = re.compile(r"partial-[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}")
log = logging.getLogger(__name__)
WHISPER = ("tiny", "base", "small", "medium", "large-v3", "large-v3-turbo")


def inspect_weights(path: Path) -> dict[str, Any]:
    try:
        cfg = json.loads((path / "config.json").read_text(encoding="utf8"))
        family = cfg.get("model_type", "")
        quant = (cfg.get("quantization_config") or {}).get("quant_method", "")
        weights = list(path.glob("*.safetensors"))
        size = sum(p.stat().st_size for p in path.iterdir() if p.is_file())
        if not weights or not all(file.stat().st_size for file in weights):
            return {}
        if family == "whisper" and not all(
            (path / file).is_file() for file in ("tokenizer.json", "preprocessor_config.json")
        ):
            return {}
        return {"bytes": size, "family": family, "quantization": quant}
    except (OSError, ValueError, AttributeError):
        return {}


def local_generation(
    mid: str, path: Path | None, revision: str, info: dict[str, Any], commit: str | None
) -> str:
    # A branch name and byte count can stay the same after a replacement.
    # Use the download commit and local file identities, without rehashing GB per chunk.
    identity = hashlib.sha256(f"{mid}:{path}:{revision}:{info}:{commit or ''}".encode())
    owned = commit is not None
    if path and owned:
        # A damaged installation can have no usable weights. Still bind confirmation
        # to this directory, manifest and the remaining files, even for the same SHA.
        marker = path / ".owned"
        for item in (path, marker):
            stat = item.lstat()
            identity.update(f"{stat.st_dev}:{stat.st_ino}:{stat.st_mtime_ns}".encode())
        identity.update(hashlib.sha256(marker.read_bytes()).digest())
    if path and (info or owned):
        for file in sorted(path.iterdir()):
            if file.suffix.lower() not in {".safetensors", ".json", ".txt", ".model", ".jinja"}:
                continue
            stat = file.lstat() if owned else file.stat()
            identity.update(f"{file.name}:{stat.st_size}:{stat.st_ino}:{stat.st_mtime_ns}".encode())
    return identity.hexdigest()


@dataclass(frozen=True)
class Installation:
    path: Path
    revision: str
    commit: str
    info: dict[str, Any]
    protected: bool = False


class ModelFiles:
    def __init__(self, directory: Path):
        self.directory = directory.absolute()
        self.base = directory.resolve()
        self.lock = threading.RLock()
        self.tasks: dict[str, dict[str, Any]] = {}
        self.cancel: dict[str, threading.Event] = {}
        self.workers: list[threading.Thread] = []

    def destination(self, repo: str, revision: str) -> Path:
        if not REPO.fullmatch(repo) or not re.fullmatch(r"[\w-][\w.-]{0,99}", revision):
            raise HTTPException(422, "invalid_repository")
        return self.base / hashlib.sha256(f"{repo}@{revision}".encode()).hexdigest()

    @contextmanager
    def _access(self, target: Path, *, exclusive: bool) -> Iterator[None]:
        # Independent workspaces share this directory. Readers protect a live
        # download or a mounted model. An idle timer may close a reader on another thread.
        path = target.with_name(target.name + ".worker-lock")
        if (
            self.directory != self.base
            or self.base.resolve() != self.base
            or path.is_symlink()
            or (path.exists() and (not path.is_file() or path.stat().st_nlink != 1))
        ):
            raise OSError("Unsafe model lock")
        with closing(sqlite3.connect(path, timeout=0, check_same_thread=False)) as lock:
            lock.execute("BEGIN EXCLUSIVE" if exclusive else "BEGIN")
            if not exclusive:
                lock.execute("SELECT count(*) FROM sqlite_master").fetchone()
            yield

    @contextmanager
    def access(self, repo: str, revision: str, *, exclusive: bool = False) -> Iterator[Path]:
        dest = self.destination(repo, revision)
        try:
            with self._access(dest, exclusive=exclusive):
                yield dest
        except sqlite3.Error:
            raise HTTPException(409, "model_busy") from None
        except OSError:
            raise HTTPException(409, "files_changed") from None

    @classmethod
    @contextmanager
    def registered_access(cls, path: Path, revision: str) -> Iterator[Path]:
        # A workspace can register a download from another installation as a
        # read-only source. Only verified download directories get a sibling lock.
        if not INSTALL.fullmatch(path.name) or not (path / ".owned").exists(follow_symlinks=False):
            yield path
            return
        owner = cls(path.parent)

        def verify() -> tuple[str, str]:
            try:
                meta = owner._manifest(path)
                repo = meta["repo"]
                branch = meta.get("revision", revision)
                if path != owner.destination(repo, branch):
                    raise HTTPException(409, "not_owned")
                _, info = owner._contents(path, meta.get("files"))
                if not info:
                    raise HTTPException(409, "files_changed")
                return repo, branch
            except (HTTPException, OSError, RuntimeError):
                raise HTTPException(409, "model_unavailable") from None

        identity = verify()
        with owner.access(*identity) as dest:
            if verify() != identity:
                raise HTTPException(409, "model_changed")
            yield dest

    def _manifest(self, dest: Path) -> dict[str, Any]:
        marker = dest / ".owned"
        if (
            self.directory != self.base
            or dest.parent != self.base
            or dest.resolve() != dest
            or dest.is_symlink()
            or dest.is_junction()
            or dest.is_mount()
            or marker.is_symlink()
            or not marker.is_file()
            or marker.stat().st_nlink != 1
        ):
            raise HTTPException(409, "not_owned")
        try:
            data = json.loads(marker.read_text(encoding="utf8"))
        except (ValueError, RecursionError):
            raise HTTPException(409, "not_owned") from None
        if (
            not isinstance(data, dict)
            or not isinstance(data.get("repo"), str)
            or not isinstance(data.get("revision", ""), str)
            or not isinstance(data.get("sha", ""), str)
        ):
            raise HTTPException(409, "not_owned")
        return data

    @staticmethod
    def _contents(dest: Path, expected: Any) -> tuple[list[Path], dict[str, Any]]:
        # Missing or truncated private files can be removed after confirmation.
        # Never delete unexpected files, links or contents of nested directories.
        if (
            not isinstance(expected, dict)
            or "config.json" not in expected
            or not any(name.endswith(".safetensors") for name in expected)
            or any(
                not FILE.fullmatch(name) or type(size) is not int or size < 0
                for name, size in expected.items()
            )
        ):
            raise HTTPException(409, "files_changed")
        actual = {}
        for file in dest.iterdir():
            if file.name == ".owned":
                continue
            if file.name not in expected:
                raise HTTPException(409, "files_changed")
            if file.is_symlink() or not file.is_file() or file.stat().st_nlink != 1:
                raise HTTPException(409, "shared_files")
            actual[file] = file.stat().st_size
        complete = {file.name: size for file, size in actual.items()} == expected
        return list(actual), inspect_weights(dest) if complete else {}

    def installed(self, preferred: dict[str, str]) -> dict[str, Installation]:
        found: dict[str, Installation] = {}
        for dest in sorted(self.base.glob("*")):
            if not INSTALL.fullmatch(dest.name):
                continue
            try:
                meta = self._manifest(dest)
                repo = meta["repo"]
                # Older manifests omitted the branch. Accept it only if its hash matches.
                revision = meta.get("revision", preferred.get(repo, "main"))
                if dest != self.destination(repo, revision):
                    continue
                if repo in preferred and preferred[repo] != revision:
                    continue
                if repo in found and revision != "main":
                    continue
                info = {}
                protected = False
                if "files" not in meta:
                    # Legacy markers without a file list confer no deletion rights.
                    protected = True
                    info = inspect_weights(dest)
                else:
                    try:
                        _, info = self._contents(dest, meta["files"])
                    except HTTPException:
                        protected = True
                found[repo] = Installation(dest, revision, meta.get("sha", ""), info, protected)
            except (HTTPException, OSError, RuntimeError):
                continue
        return found

    def _discard(self, stage: Path) -> None:
        """Only remove flat files produced by the downloader. Never follow links."""
        try:
            if (
                stage.parent != self.base
                or not STAGE.fullmatch(stage.name)
                or not stage.is_dir()
                or stage.is_symlink()
                or stage.is_junction()
                or stage.is_mount()
                or stage.resolve() != stage
            ):
                return
            files = list(stage.iterdir())
            if any(
                (file.name != ".owned" and not FILE.fullmatch(file.name))
                or file.is_symlink()
                or not file.is_file()
                or file.stat().st_nlink != 1
                for file in files
            ):
                return
            for file in files:
                file.unlink()
            stage.rmdir()
        except OSError:
            log.warning("Model download cleanup deferred until next startup")

    def cleanup_incomplete(self) -> None:
        """Run after acquiring the workspace worker slot, before serving requests."""
        try:
            if (
                self.directory != self.base
                or not self.base.is_dir()
                or self.base.is_symlink()
                or self.base.is_junction()
                or self.base.resolve() != self.base
            ):
                return
            stages = list(self.base.glob("partial-*"))
            if stages:
                with self._access(self.base, exclusive=True):
                    for stage in stages:
                        self._discard(stage)
        except (OSError, RuntimeError, sqlite3.Error):
            log.warning("Model download cleanup skipped because storage is busy or unavailable")

    def cancel_download(self, repo: str, revision: str, download_id: str) -> None:
        with self.lock:
            stop = self.cancel.get(repo)
            task = self.tasks.get(repo)
            if stop is None or not task or task["state"] != "downloading":
                return
            # A different tab may already have cancelled and restarted this revision.
            if task["id"] != download_id or task["revision"] != revision:
                raise HTTPException(409, "download_changed")
            stop.set()
            del self.cancel[repo]
            del self.tasks[repo]

    def start(self, repo: str, revision: str) -> None:
        dest = self.destination(repo, revision)
        with self.lock:
            if repo in self.cancel or dest.exists(follow_symlinks=False):
                raise HTTPException(409, "download_exists")
            stop = self.cancel[repo] = threading.Event()
            task = self.tasks[repo] = {
                "id": uuid4().hex,
                "revision": revision,
                "done": 0,
                "total": 0,
                "state": "downloading",
            }
            worker = threading.Thread(
                target=self._fetch, args=(repo, revision, dest, stop, task), daemon=True
            )
            self.workers = [w for w in self.workers if w.is_alive()] + [worker]
            worker.start()

    def _fetch(
        self, repo: str, revision: str, dest: Path, stop: threading.Event, task: dict[str, Any]
    ) -> None:
        stage = self.base / ("partial-" + task["id"])
        try:
            self.base.mkdir(parents=True, exist_ok=True)
            with self._access(self.base, exclusive=False):
                if stop.is_set():
                    return
                stage.mkdir()
                try:
                    self._download(repo, revision, stage, stop, task)
                    # The last cancellation check and publication must be atomic.
                    with self.lock:
                        if stop.is_set():
                            return
                        stage.rename(dest)
                        task["state"] = "complete"
                finally:
                    self._discard(stage)
        except Exception as exc:
            with self.lock:
                if not stop.is_set():
                    task["error"] = (
                        str(exc.response.status_code)
                        if isinstance(exc, httpx.HTTPStatusError)
                        else type(exc).__name__
                    )
                    task["state"] = "error"
        finally:
            with self.lock:
                # A cancelled worker may finish after a new attempt has started.
                if self.cancel.get(repo) is stop:
                    self.cancel.pop(repo)
                    if stop.is_set():
                        self.tasks.pop(repo, None)

    @staticmethod
    def _download(
        repo: str, revision: str, stage: Path, stop: threading.Event, task: dict[str, Any]
    ) -> None:
        with httpx.Client(timeout=45, follow_redirects=True) as client:
            data = (
                client.get(
                    f"https://huggingface.co/api/models/{repo}/revision/{revision}?blobs=true"
                )
                .raise_for_status()
                .json()
            )
            sha = data["sha"]
            if not re.fullmatch("[a-f0-9]{40}", sha):
                raise ValueError("revision")
            files = [
                f
                for f in data["siblings"]
                if FILE.fullmatch(f["rfilename"])
                and not f["rfilename"].startswith(("model.fp32", "optimizer"))
            ]
            task["total"] = sum(f["size"] for f in files)
            if task["total"] > shutil.disk_usage(stage).free - 256 * 1024**2:
                raise OSError("disk")
            manifest = {}
            for item in files:
                if stop.is_set():
                    raise InterruptedError
                name = item["rfilename"]
                expected = item.get("lfs", {}).get("sha256")
                digest = hashlib.sha256()
                with (
                    client.stream(
                        "GET",
                        f"https://huggingface.co/{repo}/resolve/{sha}/{name}?download=true",
                    ) as resp,
                    (stage / name).open("xb") as out,
                ):
                    resp.raise_for_status()
                    for chunk in resp.iter_bytes(256 * 1024):
                        if stop.is_set():
                            raise InterruptedError
                        out.write(chunk)
                        digest.update(chunk)
                        task["done"] += len(chunk)
                    if out.tell() != item["size"] or (expected and digest.hexdigest() != expected):
                        raise ValueError("integrity")
                manifest[name] = item["size"]
        if not inspect_weights(stage):
            raise ValueError("incomplete")
        (stage / ".owned").write_text(
            json.dumps({"repo": repo, "revision": revision, "sha": sha, "files": manifest}),
            encoding="utf8",
        )

    def remove(self, repo: str, revision: str, *, generation: str) -> None:
        with self.lock, self.access(repo, revision, exclusive=True) as dest:
            meta = self._manifest(dest)
            if meta["repo"] != repo or meta.get("revision", revision) != revision:
                raise HTTPException(409, "not_owned")
            files, info = self._contents(dest, meta.get("files"))
            # Another workspace may have reinstalled this branch while the user
            # was confirming. Only the exclusive lock protects this final check.
            if not generation or generation != local_generation(
                "managed:" + repo, dest, revision, info, meta.get("sha", "")
            ):
                raise HTTPException(409, "model_changed")
            for file in files:
                file.unlink()
            (dest / ".owned").unlink()
            dest.rmdir()
            self.tasks.pop(repo, None)

    def close(self) -> None:
        with self.lock:
            for event in self.cancel.values():
                event.set()
        for worker in self.workers:
            worker.join(50)
