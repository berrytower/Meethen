"""Exercise Windows host queries without starting WSL, a session, or a container."""

import json
import subprocess

import pytest
from meethen import workspace_wsl as wsl

VM = {"ProcessName": "VmmemWSL", "Id": 612, "WorkingSet64": 5 * 1024**3}


@pytest.fixture
def host(monkeypatch):
    replies = {
        "powershell.exe": json.dumps([VM]).encode(),
        "wsl.exe": b"",
        "wslc.exe": b"[wslc] Found 0 sessions\n",
    }

    def query(command, **options):
        exe, *args = command
        if exe == "powershell.exe":
            assert args[:-1] == ["-NoProfile", "-NonInteractive", "-Command"]
            assert "Get-Process" in args[-1] and "vmmem*" in args[-1]
        elif exe == "wsl.exe":
            assert args == ["--list", "--running", "--quiet"]
        else:
            assert exe == "wslc.exe"
            assert args == ["system", "session", "list", "--verbose"]
        assert options["check"] and options["timeout"] <= 5
        assert options["stdin"] == subprocess.DEVNULL
        data = replies[exe]
        if isinstance(data, Exception):
            raise data
        return subprocess.CompletedProcess(command, 0, data)

    monkeypatch.setattr(wsl, "_WINDOWS", True)
    monkeypatch.setattr(wsl.subprocess, "run", query)
    return replies


def test_distros_and_other_vms_do_not_inflate_wsl_memory(host):
    other = dict(VM, ProcessName="vmmemwslc-cli-user", Id=72)
    host["powershell.exe"] = json.dumps([other, VM]).encode()
    host["wsl.exe"] = "Ubuntu\r\n測試 Linux\r\n".encode("utf-16-le")
    assert wsl.status() == {
        "state": "running",
        "pid": 612,
        "ram": 5 * 1024**3,
        "distros": ["Ubuntu", "測試 Linux"],
        "sessions": [],
        "sessionIds": [],
        "otherVms": ["vmmemwslc-cli-user"],
    }


def test_wslc_sessions_survive_without_running_vms(host):
    host["powershell.exe"] = b"[]"
    host["wslc.exe"] = (
        "[wslc] Found 2 sessions\r\n識別碼       建立者 PID   顯示名稱\r\n"
        "1         49084     wslc-cli-user\r\n 2    45     Other session\r\n"
    ).encode()
    assert wsl.status() == {
        "state": "stopped",
        "pid": None,
        "ram": 0,
        "distros": [],
        "sessions": ["Other session", "wslc-cli-user"],
        "sessionIds": ["2-45", "1-49084"],
        "otherVms": [],
    }


def test_wslc_vm_is_visible_even_if_the_shared_wsl_vm_has_stopped(host):
    host["powershell.exe"] = json.dumps([dict(VM, ProcessName="vmmemwslc-cli-user")]).encode()
    host["wslc.exe"] = (
        "[wslc] Found 1 session\r\n識別碼       建立者 PID   顯示名稱\r\n"
        "1         49084     wslc-cli-user\r\n"
    ).encode("utf-16")
    info = wsl.status()
    assert info["state"] == "stopped" and info["ram"] == 0
    assert info["otherVms"] == ["vmmemwslc-cli-user"]
    assert info["sessions"] == ["wslc-cli-user"]
    assert info["sessionIds"] == ["1-49084"]


@pytest.mark.parametrize("failure", [FileNotFoundError(), b"[wslc] Found 1 session\n", b"???"])
def test_missing_or_incomplete_sessions_stay_unknown(host, failure):
    host["wslc.exe"] = failure
    host["wsl.exe"] = b"Ubuntu\n"
    info = wsl.status()
    assert info["sessions"] is None
    assert info["sessionIds"] == []
    assert info["distros"] == ["Ubuntu"]
    assert info["state"] == "running"


@pytest.mark.parametrize("failure", [subprocess.TimeoutExpired("wsl", 5), b"\x00\xff\x00"])
def test_failed_distro_query_is_not_an_empty_list(host, failure):
    host["wsl.exe"] = failure
    info = wsl.status()
    assert info["distros"] is None
    assert info["pid"] == 612


@pytest.mark.parametrize(
    "failure",
    [
        b"null",
        b"{}",
        b"[{}]",
        json.dumps([VM, VM]).encode(),
        json.dumps([dict(VM, WorkingSet64=None)]).encode(),
        subprocess.CalledProcessError(1, "ps"),
    ],
)
def test_unreadable_or_ambiguous_vm_is_not_stopped(host, failure):
    host["powershell.exe"] = failure
    info = wsl.status()
    assert info["state"] == "unknown" and info["ram"] is None and info["pid"] is None
    assert info["distros"] == []


def test_other_platforms_skip_all_queries(host, monkeypatch):
    monkeypatch.setattr(wsl, "_WINDOWS", False)
    host.clear()
    assert wsl.status()["state"] == "unsupported"
