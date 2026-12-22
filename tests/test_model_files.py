"""Offline recovery and publication checks for workspace-owned model downloads."""

import os
import threading
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException
from meethen.model_files import ModelFiles

REPO = "example/demo"


def partial(base: Path) -> Path:
    folder = base / ("partial-" + uuid4().hex)
    folder.mkdir(parents=True)
    (folder / "model.safetensors").write_bytes(b"unfinished")
    return folder


def test_startup_removes_only_flat_private_downloads(tmp_path):
    base = tmp_path / "models"
    store = ModelFiles(base)
    store.cleanup_incomplete()
    assert not base.exists()
    stale = partial(base)
    empty = base / ("partial-" + uuid4().hex)
    empty.mkdir()
    installed = store.destination(REPO, "main")
    installed.mkdir()
    (installed / ".owned").write_text("complete")
    (installed / "model.safetensors").write_bytes(b"complete")
    other = base / "partial-user-data"
    other.mkdir()
    (other / "notes.txt").write_text("private")
    nested = partial(base)
    (nested / "folder").mkdir()
    unknown = partial(base)
    (unknown / "document.md").write_text("private")
    shared = partial(base)
    (shared / "weights.safetensors").hardlink_to(installed / "model.safetensors")
    external = partial(tmp_path / "shared")
    store.cleanup_incomplete()
    store.cleanup_incomplete()
    assert not stale.exists() and not empty.exists()
    assert (installed / "model.safetensors").read_bytes() == b"complete"
    assert (other / "notes.txt").read_text() == "private"
    for folder in (nested, unknown, shared, external):
        assert (folder / "model.safetensors").read_bytes() == b"unfinished"


def test_startup_skips_directory_and_file_links(tmp_path):
    base = tmp_path / "models"
    linked_file = partial(base)
    outside = partial(tmp_path / "outside")
    linked_dir = base / ("partial-" + uuid4().hex)
    alias = tmp_path / "alias"
    if os.name == "nt":
        # Junctions do not require Developer Mode or elevated symlink privileges.
        import _winapi

        _winapi.CreateJunction(str(outside.parent), str(alias))
        _winapi.CreateJunction(str(outside), str(linked_dir))
        (linked_file / "config.json").hardlink_to(outside / "model.safetensors")
    else:
        alias.symlink_to(outside.parent, target_is_directory=True)
        linked_dir.symlink_to(outside, target_is_directory=True)
        (linked_file / "config.json").symlink_to(outside / "model.safetensors")
    ModelFiles(base).cleanup_incomplete()
    ModelFiles(alias).cleanup_incomplete()
    assert linked_dir.is_symlink() or linked_dir.is_junction()
    assert (linked_file / "model.safetensors").is_file()
    assert (outside / "model.safetensors").read_bytes() == b"unfinished"


def test_cleanup_failure_does_not_block_other_stages_or_next_start(tmp_path, monkeypatch):
    store = ModelFiles(tmp_path / "models")
    busy, stale = partial(store.base), partial(store.base)
    unlink = Path.unlink

    def locked(file, *args, **kwargs):
        if file.parent == busy:
            raise PermissionError
        return unlink(file, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", locked)
        store.cleanup_incomplete()
    assert busy.exists() and not stale.exists()
    store.cleanup_incomplete()
    assert not busy.exists()


def test_cancel_and_immediate_retry_cannot_publish_the_old_download(tmp_path, monkeypatch):
    store = ModelFiles(tmp_path / "models")
    started = [threading.Event(), threading.Event()]
    release = [threading.Event(), threading.Event()]
    stages = []

    def pause(repo, revision, stage, stop, task):
        attempt = len(stages)
        stages.append(stage)
        (stage / "config.json").write_text(str(attempt))
        started[attempt].set()
        assert release[attempt].wait(10)

    monkeypatch.setattr(store, "_download", pause)
    try:
        store.start(REPO, "main")
        assert started[0].wait(5)
        first = store.workers[-1]
        # Another workspace can point to the same folder with a different DB.
        ModelFiles(store.base).cleanup_incomplete()
        assert stages[0].is_dir()
        first_id = store.tasks[REPO]["id"]
        store.cancel_download(REPO, "main", first_id)
        assert REPO not in store.tasks
        store.start(REPO, "main")
        assert started[1].wait(5)
        with pytest.raises(HTTPException) as stale:
            store.cancel_download(REPO, "main", first_id)
        assert stale.value.detail == "download_changed"
        assert not store.cancel[REPO].is_set()
        release[0].set()
        first.join(5)
        assert not first.is_alive() and not stages[0].exists()
        assert not store.destination(REPO, "main").exists()
        assert store.tasks[REPO]["state"] == "downloading"
        assert REPO in store.cancel and stages[1].is_dir()
        release[1].set()
        store.workers[-1].join(5)
        store.cancel_download(REPO, "main", store.tasks[REPO]["id"])
        assert store.tasks[REPO]["state"] == "complete"
        assert (store.destination(REPO, "main") / "config.json").read_text() == "1"
    finally:
        for gate in release:
            gate.set()
        store.close()


def test_real_failure_retains_retry_state(tmp_path, monkeypatch):
    store = ModelFiles(tmp_path / "models")

    def unavailable(*args, **kwargs):
        return httpx.Response(503, request=httpx.Request("GET", "https://example.invalid"))

    monkeypatch.setattr(httpx.Client, "get", unavailable)
    store.start(REPO, "main")
    store.workers[-1].join(5)
    assert store.tasks[REPO]["state"] == "error"
    assert store.tasks[REPO]["error"] == "503"
    assert not list(store.base.glob("partial-*"))
