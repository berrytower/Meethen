"""Read host-side WSL state without opening a distribution or a container session."""

import json
import os
import re
import subprocess
from typing import Any

_WINDOWS = os.name == "nt"
_PROCESSES = """
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
ConvertTo-Json -Compress -InputObject @(Get-Process -Name 'vmmem*' |
    Select-Object ProcessName,Id,WorkingSet64)
"""


def _query(*command: str) -> str | None:
    try:
        data = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=5,
            check=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ).stdout
        # Redirected wsl.exe output is normally UTF-16LE, including without a BOM.
        encoding = "utf-16-le" if b"\x00" in data or data.startswith(b"\xff\xfe") else "utf-8-sig"
        return data.decode(encoding).removeprefix("\ufeff")
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return None


def _processes() -> dict[str, Any]:
    output = _query("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", _PROCESSES)
    unknown = {"state": "unknown", "pid": None, "ram": None, "otherVms": None}
    try:
        rows = json.loads(output or "")
    except ValueError:
        return unknown
    if not isinstance(rows, list):
        return unknown
    others = []
    pid = None
    ram: int | None = 0
    for row in rows:
        if not isinstance(row, dict):
            return unknown
        name = row.get("ProcessName")
        if not isinstance(name, str) or not name.lower().startswith("vmmem"):
            return unknown
        if name.lower() != "vmmemwsl":
            others.append(name)
            continue
        if pid is not None:  # Can't bind a confirmation to a single VM.
            return unknown
        pid, ram = row.get("Id"), row.get("WorkingSet64")
        if type(pid) is not int or pid <= 0 or type(ram) is not int or ram < 0:
            return unknown
    return {
        "state": "running" if pid else "stopped",
        "pid": pid,
        "ram": ram,
        "otherVms": sorted(others),
    }


def _sessions() -> tuple[list[str] | None, list[str]]:
    # Container list resolves a default session and can wake its VM. Session list
    # reads the session manager instead, even when a session has no live VM.
    output = _query("wslc.exe", "system", "session", "list", "--verbose") or ""
    count = re.search(r"(?m)^\[wslc\] Found (\d+) sessions?\s*$", output)
    rows = []
    for line in output.splitlines():
        match = re.fullmatch(r"(\d+)\s+(\d+)\s+(.+)", line.strip())
        if match:
            sid, pid, name = match.groups()
            rows.append((name, f"{sid}-{pid}"))
    if not count or int(count[1]) != len(rows):
        return None, []
    rows.sort()
    return [name for name, _ in rows], [key for _, key in rows]


def status() -> dict[str, Any]:
    """Report VmmemWSL alone in state/ram. Unknown inventories are never empty lists."""
    if not _WINDOWS:
        return {
            "state": "unsupported",
            "pid": None,
            "ram": None,
            "distros": None,
            "sessions": None,
            "sessionIds": [],
            "otherVms": None,
        }
    info = _processes()
    output = _query("wsl.exe", "--list", "--running", "--quiet")
    info["distros"] = (
        sorted(line.strip() for line in output.splitlines() if line.strip())
        if output is not None
        else None
    )
    info["sessions"], info["sessionIds"] = _sessions()
    return info
