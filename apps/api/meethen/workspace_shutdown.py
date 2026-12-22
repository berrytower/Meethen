"""Explicit, one-time shutdown of the reviewed WSL environments."""

from __future__ import annotations

import json
import subprocess
import time
from uuid import uuid4

from fastapi import HTTPException
from pydantic import Field, field_validator

from . import workspace_wsl
from .workspace_preferences import Document, Strict
from .workspace_resources import ResourceManager, run


class Shutdown(Strict):
    token: str = Field(pattern=r"^[0-9a-f]{32}$")
    confirmed: bool
    wsl: bool
    wslc: bool

    @field_validator("confirmed")
    @classmethod
    def affirmative(cls, value: bool) -> bool:
        if not value:
            raise ValueError("Explicit confirmation required")
        return value


def _containers(session: str) -> list[Document] | None:
    """Only inspect a named existing session while preparing a manual action."""
    if not session or session.startswith("-") or "\ufffd" in session:
        return None
    try:
        result = run("wslc", "--session", session, "list", "--format", "json", timeout=6)
        if not result:
            return []
        items = (
            json.loads(result)
            if result.startswith("[")
            else [json.loads(x) for x in result.splitlines()]
        )
        rows = []
        for item in items:
            keys = {k.lower(): v for k, v in item.items()}
            name = keys.get("names") or keys.get("name")
            identifier = keys["id"]
            if not isinstance(identifier, str) or not identifier:
                return None
            if isinstance(name, list):
                name = ", ".join(name)
            if name and not isinstance(name, str):
                return None
            rows.append({"id": identifier, "name": (name or identifier).lstrip("/")})
        return sorted(rows, key=lambda item: item["id"])
    except (ValueError, KeyError, TypeError, AttributeError, OSError, subprocess.SubprocessError):
        return None


def _snapshot(manager: ResourceManager) -> Document:
    state = workspace_wsl.status()
    sessions = state.get("sessions")
    return {
        "state": state["state"],
        "pid": state.get("pid"),
        "distros": state.get("distros"),
        "sessions": sessions,
        "sessionIds": state.get("sessionIds"),
        "containers": {name: _containers(name) for name in sessions or []},
        "models": manager.managed_models(),
    }


def review(manager: ResourceManager) -> Document:
    with manager.exclusive_runtime():
        snapshot = _snapshot(manager)
        token = uuid4().hex
        manager.shutdown_review = (token, time.monotonic() + 90, snapshot)
        return snapshot | {"token": token}


def _verify_session(name: str, sid: str, expected: list[Document]) -> None:
    current = workspace_wsl.status()
    active = dict(zip(current["sessions"] or [], current["sessionIds"], strict=True))
    if active.get(name) != sid or _containers(name) != expected:
        raise HTTPException(409, "wsl_changed")


def _stop_sessions(manager: ResourceManager, view: Document) -> None:
    sessions = dict(zip(view["sessions"], view["sessionIds"], strict=True))
    owners: dict[str, str] = {}
    for mid, container in view["models"].items():
        matches = [
            name
            for name, rows in view["containers"].items()
            if any(row["name"] == container for row in rows)
        ]
        if len(matches) != 1:
            raise HTTPException(409, "wsl_changed")
        owners[mid] = matches[0]
    for name, sid in sessions.items():
        expected = view["containers"][name]
        for mid, owner in owners.items():
            if owner == name:
                _verify_session(name, sid, expected)
                manager.unload(mid, session=name)
                expected = [row for row in expected if row["name"] != view["models"][mid]]
        _verify_session(name, sid, expected)
        run("wslc", "--session", name, "system", "session", "terminate", timeout=20)


def shutdown(manager: ResourceManager, action: Shutdown) -> Document:
    with manager.exclusive_runtime():
        saved = manager.shutdown_review
        if not saved or saved[0] != action.token:
            raise HTTPException(409, "wsl_changed")
        manager.shutdown_review = None
        _, deadline, view = saved
        if not (action.wsl or action.wslc):
            raise HTTPException(422, "wsl_no_target")
        if action.wsl and (
            view["distros"] is None or not (view["state"] == "running" or view["distros"])
        ):
            raise HTTPException(409, "wsl_unknown")
        if action.wslc and (
            not view["sessions"]
            or len(view["sessions"]) != len(view["containers"])
            or any(v is None for v in view["containers"].values())
        ):
            raise HTTPException(409, "wsl_unknown")
        if time.monotonic() > deadline or _snapshot(manager) != view:
            raise HTTPException(409, "wsl_changed")
        try:
            if action.wslc:
                _stop_sessions(manager, view)
            if action.wsl:
                current = workspace_wsl.status()
                if any(view[key] != current.get(key) for key in ("pid", "state", "distros")):
                    raise HTTPException(409, "wsl_changed")
                run("wsl.exe", "--shutdown", timeout=30)
        except (OSError, subprocess.SubprocessError):
            raise HTTPException(503, "wsl_unconfirmed") from None
        for attempt in range(5):
            if attempt:
                time.sleep(0.5)
            after = workspace_wsl.status()
            if (not action.wsl or (after["state"] == "stopped" and after["distros"] == [])) and (
                not action.wslc or after["sessions"] == []
            ):
                return after
        raise HTTPException(503, "wsl_unconfirmed")
