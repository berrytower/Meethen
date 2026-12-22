"""The desk selects one private data root before opening its database."""

import argparse
import tempfile
from pathlib import Path

import pytest
from meethen import workspace_paths as layout
from meethen.workspace_paths import WorkspacePaths, add_desk_options, maintenance_settings


@pytest.fixture(autouse=True)
def isolated_environment(monkeypatch):
    monkeypatch.delenv("MEETHEN_ROOT", raising=False)
    monkeypatch.delenv("MEETHEN_MODELS_DIR", raising=False)
    monkeypatch.setattr(tempfile, "tempdir", tempfile.tempdir)


def test_source_checkout_can_be_replaced(tmp_path, monkeypatch):
    monkeypatch.setattr(layout, "SOURCE", True)
    monkeypatch.setattr(layout, "CHECKOUT", tmp_path / "src")
    monkeypatch.chdir(tmp_path)
    paths = WorkspacePaths.resolve()
    assert paths.root == tmp_path / "Meethen-data"
    assert paths.store == paths.root / "workspace"
    assert paths.models == paths.root / "models"
    assert not paths.root.exists()
    paths.validate(tmp_path / "src/web", tmp_path / "auth")
    paths.prepare()
    assert Path(tempfile.gettempdir()) == paths.root / "temp"
    assert set(p.name for p in paths.root.iterdir()) == {"temp", "cache", "backups", "logs"}
    assert not (tmp_path / "src").exists()


def test_installed_package_does_not_depend_on_current_directory(tmp_path, monkeypatch):
    monkeypatch.setattr(layout, "SOURCE", False)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    assert WorkspacePaths.resolve().root == tmp_path / "Meethen-data"


def test_root_and_models_overrides_and_disposable_workspace(tmp_path, monkeypatch):
    monkeypatch.setenv("MEETHEN_ROOT", str(tmp_path / "我的會議"))
    monkeypatch.setenv("MEETHEN_MODELS_DIR", str(tmp_path / "weights"))
    env = WorkspacePaths.resolve()
    assert env.models == tmp_path / "weights"
    assert env.store == tmp_path / "我的會議/workspace"
    chosen = WorkspacePaths.resolve(tmp_path / "alt", models_dir=tmp_path / "other")
    assert chosen.models == tmp_path / "other"
    separate = WorkspacePaths.resolve(store=tmp_path / "sandbox")
    assert separate.models == tmp_path / "sandbox/models"
    assert separate.root == separate.store
    shared = WorkspacePaths.resolve(tmp_path / "alt", tmp_path / "second")
    assert shared.models == env.models
    assert shared.store == tmp_path / "second"


@pytest.mark.parametrize(
    "directory", ["workspace", "workspace/media", "cache", "temp", "runtime", "backups"]
)
def test_unsafe_models_overlap_rejected(tmp_path, directory):
    with pytest.raises(ValueError):
        WorkspacePaths.resolve(tmp_path, models_dir=tmp_path / directory)


def test_paths_cannot_expose_weights_or_credentials(tmp_path):
    paths = WorkspacePaths.resolve(tmp_path / "data", models_dir=tmp_path / "public/models")
    with pytest.raises(ValueError, match="web bundle"):
        paths.validate(tmp_path / "public", tmp_path / "account")
    with pytest.raises(ValueError, match="credentials"):
        paths.validate(tmp_path / "web", tmp_path / "public")
    assert not paths.root.exists()


def test_maintenance_resolves_same_database_without_creating_it(tmp_path, monkeypatch):
    monkeypatch.setenv("MEETHEN_ROOT", str(tmp_path / "source"))
    parser = argparse.ArgumentParser()
    add_desk_options(parser)
    default = maintenance_settings(parser.parse_args(["--desk"]))
    assert default.data_dir == WorkspacePaths.resolve().store
    assert default.database_url == "sqlite:///" + (default.data_dir / "meethen.db").as_posix()
    assert not default.data_dir.exists()
    custom = maintenance_settings(
        parser.parse_args(["--store", str(tmp_path), "--database", "my.db"])
    )
    assert custom.database_url == "sqlite:///" + (tmp_path / "my.db").as_posix()
    with pytest.raises(ValueError):
        maintenance_settings(parser.parse_args(["--database", "../other.db"]))


@pytest.mark.parametrize("name", ["models", "workspace", "temp", "runtime"])
def test_linked_subfolders_are_rejected_before_finding_models(tmp_path, name):
    outside = tmp_path / "unrelated"
    root = tmp_path / "selected"
    outside.mkdir()
    root.mkdir()
    alias = root / name
    try:
        if layout.os.name == "nt":
            import _winapi

            _winapi.CreateJunction(str(outside), str(alias))
        else:
            alias.symlink_to(outside, target_is_directory=True)
        with pytest.raises(ValueError):
            WorkspacePaths.resolve(root)
        assert not list(outside.iterdir())
    finally:
        if alias.is_symlink():
            alias.unlink()
        elif alias.is_junction():
            alias.rmdir()


@pytest.mark.parametrize("suffix", ["", "-shm", "-wal", "-journal", ".worker-lock"])
def test_hard_linked_database_files_rejected_before_open(tmp_path, suffix):
    from meethen.text_workspace import configure

    unrelated = tmp_path / "elsewhere"
    unrelated.write_bytes(b"unrelated")
    (tmp_path / ("meethen.db" + suffix)).hardlink_to(unrelated)
    with pytest.raises(ValueError, match="regular file"):
        configure(tmp_path, "meethen.db")
    assert unrelated.read_bytes() == b"unrelated"


def test_other_database_stays_untouched(tmp_path):
    import socket

    from meethen.text_workspace import _serve

    root = tmp_path / "existing"
    root.mkdir()
    original = root / "another.db"
    original.touch()
    args = argparse.Namespace(store=root, database="meethen.db", port=8745)
    with socket.socket() as listener, pytest.raises(SystemExit):
        _serve(argparse.ArgumentParser(), args, tmp_path / "web", listener)
    assert list(root.iterdir()) == [original]


@pytest.mark.parametrize("option", ["root", "store", "models_dir"])
def test_snapshot_cannot_be_used_as_live_storage(tmp_path, option):
    snapshot = tmp_path / "copy"
    snapshot.mkdir()
    manifest = snapshot / "backup.json"
    manifest.touch()
    with pytest.raises(ValueError, match="Restore"):
        WorkspacePaths.resolve(**{option: snapshot})
    assert list(snapshot.iterdir()) == [manifest]
