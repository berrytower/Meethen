from __future__ import annotations

import gzip
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from meethen.main import SPAStaticFiles


@pytest.fixture
def spa_client(tmp_path: Path) -> TestClient:
    (tmp_path / "index.html").write_text("<h1>Meethen SPA</h1>", encoding="utf-8")
    (tmp_path / "assets").mkdir()
    (tmp_path / "extra").mkdir()
    (tmp_path / "extra/index.html").write_text("Stale secondary page", encoding="utf-8")
    (tmp_path / "assets" / "app.js").write_text("export const ready = true", encoding="utf-8")
    (tmp_path / "assets" / "app.js.gz").write_bytes(gzip.compress(b"export const ready = true"))
    app = FastAPI()
    app.mount("/", SPAStaticFiles(directory=tmp_path, html=True))
    return TestClient(app)


@pytest.mark.parametrize(
    "path", ["/meetings", "/meetings/qa-ready", "/followups", "/ledger", "/system"]
)
def test_browser_deep_link_serves_spa(spa_client: TestClient, path: str) -> None:
    response = spa_client.get(path, headers={"Accept": "text/html"})
    assert response.status_code == 200
    assert "text/html" in response.headers["content-type"]
    assert response.text == "<h1>Meethen SPA</h1>"


@pytest.mark.parametrize(
    "path",
    [
        "/api",
        "/api/v1/missing",
        "/api/v1/meetings/missing/exports/md",
        "/assets/missing",
        "/assets/missing.js",
        "/logo.svg",
        "/extra/index.html",
        "/extra/",
    ],
)
def test_spa_keeps_missing_api_and_asset_requests_as_404(spa_client: TestClient, path: str) -> None:
    response = spa_client.get(path, headers={"Accept": "text/html"})
    assert response.status_code == 404
    assert "Meethen SPA" not in response.text


def test_spa_serves_real_assets_and_does_not_fallback_for_other_requests(
    spa_client: TestClient,
) -> None:
    asset = spa_client.get("/assets/app.js")
    assert asset.status_code == 200
    assert asset.text == "export const ready = true"
    assert spa_client.get("/meetings", headers={"Accept": "application/json"}).status_code == 404
    assert spa_client.post("/meetings", headers={"Accept": "text/html"}).status_code == 405


def test_precompressed_asset_uses_the_requested_representation(spa_client: TestClient) -> None:
    packed = spa_client.get("/assets/app.js", headers={"Accept-Encoding": "gzip"})
    assert packed.text == "export const ready = true"
    assert packed.headers["content-encoding"] == "gzip"
    assert packed.headers["content-type"] == "text/javascript"
    assert packed.headers["vary"] == "Accept-Encoding"
    identity = spa_client.get("/assets/app.js", headers={"Accept-Encoding": "*;q=1, gzip;q=0"})
    assert "content-encoding" not in identity.headers and identity.content == packed.content
    assert identity.headers["etag"] != packed.headers["etag"]
    unchanged = spa_client.get(
        "/assets/app.js",
        headers={
            "Accept-Encoding": "gzip",
            "If-None-Match": packed.headers["etag"],
        },
    )
    assert unchanged.status_code == 304
    fallback = spa_client.get(
        "/assets/app.js",
        headers={
            "Accept-Encoding": "gzip;q=0.4, identity",
            "If-None-Match": packed.headers["etag"],
        },
    )
    assert fallback.status_code == 200 and "content-encoding" not in fallback.headers
