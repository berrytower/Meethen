from __future__ import annotations

from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import Mock

from meethen import doctor
from meethen.doctor import _module_available
from pytest import MonkeyPatch


def test_optional_dotted_module_is_false_when_parent_is_missing() -> None:
    assert _module_available("meethen_missing_parent.optional") is False


def test_command_version_checks_virtualenv_sibling(
    tmp_path: Path, monkeypatch: MonkeyPatch
) -> None:
    executable = tmp_path / "tool"
    executable.touch()
    monkeypatch.setattr(doctor.shutil, "which", lambda _: None)
    monkeypatch.setattr(doctor.sys, "executable", str(tmp_path / "python"))
    run = Mock(return_value=CompletedProcess([], 0, stdout="tool 1.0\n", stderr=""))
    monkeypatch.setattr(doctor.subprocess, "run", run)

    assert doctor._command_version("tool", ["--version"]) == "tool 1.0"
    assert run.call_args.args[0] == [str(executable), "--version"]
