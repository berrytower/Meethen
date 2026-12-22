"""Compare public routes and storage without starting the app, worker or models."""

from __future__ import annotations

import argparse
import functools
import hashlib
import json
import os
import re
import sqlite3
import tempfile
from http.client import HTTPConnection, HTTPException
from pathlib import Path

from meethen.workspace_paths import PORT as DEFAULT_PORT

BASELINE = Path(__file__).resolve().parents[1] / "tests" / "contracts.json"
DIST = BASELINE.parents[1] / "apps" / "web" / "dist"


def sqlite_layout(conn: sqlite3.Connection) -> dict:
    """Compare the live SQLite definitions, including inline FK actions."""
    tables = {}
    for (name,) in conn.execute("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name"):
        if name.startswith("sqlite_") or name == "alembic_version":
            continue
        fields = {
            r[1]: [r[2], r[3], r[5], r[6]]
            for r in conn.execute("SELECT * FROM pragma_table_xinfo(?)", (name,))
        }
        indexes = {}
        for _, idx, unique, origin, partial in conn.execute(
            "SELECT * FROM pragma_index_list(?)", (name,)
        ):
            keys = [
                row[2:5]
                for row in conn.execute(
                    "SELECT * FROM pragma_index_xinfo(?) WHERE key=1 ORDER BY seqno", (idx,)
                )
            ]
            label = idx if origin == "c" else f"{origin}:{keys}"
            indexes[label] = [unique, partial, keys]
        refs = sorted(
            r[1:] for r in conn.execute("SELECT * FROM pragma_foreign_key_list(?)", (name,))
        )
        tables[name] = {"fields": fields, "indexes": indexes, "references": refs}
    return tables


def digest(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()[:24]


def contracts(schema, layout):
    items = {}
    for route, methods in schema["paths"].items():
        for method, operation in methods.items():
            items[f"{method.upper()} {route}"] = digest(operation)
    for kind, models in schema["components"].items():
        for name, model in models.items():
            items[f"{kind}.{name}"] = digest(model)
            for field, definition in model.get("properties", {}).items():
                items[f"{kind}.{name}.{field}"] = digest(
                    [field in model.get("required", []), definition]
                )
    for table, definition in layout.items():
        for field, metadata in definition["fields"].items():
            items[f"table.{table}.{field}"] = digest(metadata)
        items[f"keys.{table}"] = digest([definition["indexes"], definition["references"]])
    return items


def changes(expected, actual):
    for name in sorted(expected.keys() | actual.keys()):
        if expected.get(name) != actual.get(name):
            label = (
                "added" if name not in expected else "removed" if name not in actual else "changed"
            )
            yield f"{label} {name}"


def snapshot(root):
    os.environ.update(
        MEETHEN_DATA_DIR=str(root),
        MEETHEN_DATABASE_URL="sqlite:///:memory:",
        MEETHEN_CHATGPT_HOME=str(root / "account"),
        MEETHEN_EMBEDDED_WORKER="false",
    )
    from meethen.draft_assistant import router
    from meethen.main import app
    from meethen.speech_api import router as speech_router
    from meethen.table_registry import Base
    from meethen.workspace_controls import router as controls_router
    from sqlalchemy import create_engine

    app.include_router(router)
    app.include_router(speech_router)
    app.include_router(controls_router)
    engine = create_engine("sqlite://")
    try:
        Base.metadata.create_all(engine)
        with engine.connect() as connection:
            layout = sqlite_layout(connection.connection.driver_connection)
        return contracts(app.openapi(), layout)
    finally:
        engine.dispose()


def workspace_get(port, path):
    """Use only loopback, without proxies, redirects, cookies or meeting data."""
    connection = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request(
            "GET", path, headers={"Accept": "text/html" if path == "/desk" else "*/*"}
        )
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError(f"GET {path} returned HTTP {response.status}")
        return response.read()
    finally:
        connection.close()


def check_workspace(dist, expected, port):
    """Compare published assets and API operations. Does not verify handler internals."""
    get = functools.partial(workspace_get, port)
    html = get("/desk").decode()
    if '<meta name="meethen-mode" content="text">' not in html:
        raise ValueError("Expected the Meethen text workspace")
    if '<meta name="meethen-drafts" content="subscription">' not in html:
        raise ValueError("Missing workspace ChatGPT sign-in marker")
    speech = '<meta name="meethen-speech" content="local">' in html
    if not speech or '<meta name="meethen-preferences" content="1">' not in html:
        raise ValueError("Missing workspace speech or preferences marker")
    assets = re.compile(r'"/(assets/[-.\w]+\.(?:css|js))"')
    entries = set(assets.findall((dist / "index.html").read_text(encoding="utf-8")))
    if not entries or entries != set(assets.findall(html)):
        raise ValueError("The /desk page does not reference the current apps/web/dist build")
    for entry in sorted(entries):
        if get("/" + entry) != (dist / entry).read_bytes():
            raise ValueError(f"Served file differs from the build: {entry}")
    live = contracts(json.loads(get("/openapi.json")), {})

    def operations(catalog):
        return {key: value for key, value in catalog.items() if " /" in key}

    routes = operations(expected)
    differences = list(changes(routes, operations(live)))
    print(
        f"{port} · {len(entries)} frontend assets match · ChatGPT sign-in available · speech controls {speech}"
    )
    if differences:
        print("\n".join(differences))
        return 1
    print(f"Verified {len(routes)} running API operations")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    flags = parser.add_mutually_exclusive_group(required=True)
    flags.add_argument("--write", action="store_true")
    flags.add_argument("--check", action="store_true")
    flags.add_argument(
        "--workspace", action="store_true", help="Read-only check of the running local desk"
    )
    parser.add_argument(
        "--port", type=int, help=f"Loopback port for --workspace (default: {DEFAULT_PORT})"
    )
    args = parser.parse_args()
    if args.port is not None and not args.workspace:
        parser.error("--port requires --workspace")
    if args.workspace:
        port = DEFAULT_PORT if args.port is None else args.port
        if not 1024 <= port <= 65535:
            parser.error("--port must be between 1024 and 65535")
        try:
            return check_workspace(DIST, json.loads(BASELINE.read_text(encoding="utf-8")), port)
        except (OSError, HTTPException, ValueError, KeyError, TypeError) as exc:
            print(f"Cannot verify workspace on {port}: {exc}")
            return 1
    with tempfile.TemporaryDirectory() as tmp:
        actual = snapshot(Path(tmp))
    if args.write:
        BASELINE.write_text(json.dumps(actual, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    else:
        differences = list(changes(json.loads(BASELINE.read_text(encoding="utf-8")), actual))
        if differences:
            print("\n".join(differences))
            return 1
    print(f"Verified {len(actual)} contract entries")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
