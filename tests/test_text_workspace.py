"""Text-only mode keeps the rest of the workbench usable without any model calls."""

import argparse
import os
import socket
import sys
import threading
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from meethen import main, text_workspace, worker
from meethen.config import Settings, get_settings
from meethen.draft_assistant import Assistant
from meethen.subscription import ChatGPTAccount
from meethen.text_workspace import DISABLED, configure


@pytest.fixture
def checkout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    web = tmp_path / "apps/web/dist"
    (web / "assets").mkdir(parents=True)
    (web / "index.html").touch()
    monkeypatch.setattr(text_workspace, "CHECKOUT", tmp_path)
    monkeypatch.setenv("MEETHEN_ROOT", str(tmp_path / "isolated"))
    monkeypatch.chdir(web)
    return tmp_path


@pytest.mark.parametrize("store", ["private", ".", ".."])
def test_reject_web_and_store_overlap_before_creating_a_database(
    checkout: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], store: str
) -> None:
    monkeypatch.setattr(sys, "argv", ["workspace", "--store", store])
    with pytest.raises(SystemExit) as exit_info:
        text_workspace.main()
    assert exit_info.value.code == 2
    assert "separate directories" in capsys.readouterr().err
    assert not (checkout / "apps/web/dist/private").exists()
    assert not list(checkout.rglob("*.db"))


def test_repeat_launch_does_not_initialize_a_second_workspace(
    checkout: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert text_workspace.PORT == 8411
    with socket.socket() as occupied:
        occupied.bind((text_workspace.HOST, 0))
        occupied.listen()
        port = occupied.getsockname()[1]
        monkeypatch.setattr(text_workspace, "PORT", port)
        monkeypatch.setattr(sys, "argv", ["workspace"])
        with pytest.raises(SystemExit) as exit_info:
            text_workspace.main()
        assert exit_info.value.code == 2
        assert f"http://127.0.0.1:{port}/desk" in capsys.readouterr().err
        assert not (checkout / "isolated").exists()
        assert not (Path.cwd() / "data").exists()


@pytest.mark.parametrize("home", ["apps/web/dist/private", "data/workspace", "data"])
def test_default_launch_keeps_accounts_separate(
    checkout: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], home: str
) -> None:
    monkeypatch.setattr(os, "environ", os.environ.copy())
    monkeypatch.setenv("MEETHEN_CHATGPT_HOME", str(checkout / home))
    monkeypatch.setattr("meethen.config.get_settings", Settings)
    args = argparse.Namespace(store=checkout / "data/workspace", database="test.db", port=8549)
    with socket.socket() as listener, pytest.raises(SystemExit) as exit_info:
        text_workspace._serve(argparse.ArgumentParser(), args, Path.cwd(), listener)
    assert exit_info.value.code == 2
    assert "Keep ChatGPT credentials separate" in capsys.readouterr().err
    assert not (checkout / "data").exists()
    assert not list(checkout.rglob("*.sqlite3"))


def test_isolated_text_store_does_not_inherit_services(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(os, "environ", os.environ.copy())
    os.environ.update(
        MEETHEN_DATABASE_URL="sqlite:///wrong.db",
        MEETHEN_AGENT_BASE_URL="http://invalid",
        MEETHEN_EMBEDDED_WORKER="true",
    )
    root = tmp_path / "測試空間"
    target = configure(root, "review.db")
    settings = Settings()
    assert settings.text_only and not settings.embedded_worker
    assert settings.database_url == "sqlite:///" + target.as_posix()
    assert settings.agent_base_url == settings.asr_base_url == DISABLED
    assert settings.data_dir == root.resolve() and not target.exists()
    assert settings.port == 8411
    target.touch()
    with pytest.raises(ValueError):
        configure(root, "wrong.db")
    with pytest.raises(ValueError):
        configure(root, "../outside.db")


def test_no_model_probes_or_account_initialization_and_normal_writing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = get_settings()
    monkeypatch.setattr(settings, "text_only", True)
    monkeypatch.setattr(settings, "embedded_worker", True)

    def forbidden(*args: object, **kwargs: object) -> None:
        pytest.fail("Model or account code reached")

    monkeypatch.setattr(main, "ChatGPTAccount", forbidden)
    monkeypatch.setattr(main, "run_worker", forbidden)
    monkeypatch.setattr(worker, "PipelineRunner", forbidden)
    worker.run_worker(threading.Event(), settings)
    with TestClient(main.app) as client:
        assert client.get("/api/v1/system/models").json() == {"text_only": True}
        for path in ["/api/v1/system/chatgpt", "/api/v1/system/chatgpt/models", "/auth/callback"]:
            assert client.get(path).status_code == 403
        for path in [
            "/api/v1/system/chatgpt/login",
            "/api/v1/meetings",
            "/api/v1/meetings/m/retry/",
            "/api/v1/meetings/m/analysis-preview",
        ]:
            assert client.post(path).status_code == 403
        record = client.post(
            "/api/v1/written-records",
            json={"title": "文字啟動", "passages": [{"text": "週五再確認"}]},
        )
        record.raise_for_status()
        found = client.post(
            "/api/v1/workspace/search", json={"meeting_ids": [record.json()["id"]], "q": "週五"}
        )
        assert found.json()["items"][0]["hit"]["text"] == "週五再確認"


def test_text_marker_only_changes_the_main_shell(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "example").mkdir()
    original = "<html><head></head><body>app</body></html>"
    for target in [tmp_path / "index.html", tmp_path / "example" / "index.html"]:
        target.write_text(original, encoding="utf-8")
    app = FastAPI()
    app.mount("/", main.SPAStaticFiles(directory=tmp_path, html=True))
    with TestClient(app, headers={"Accept": "text/html"}) as client:
        monkeypatch.setattr(get_settings(), "text_only", False)
        assert client.get("/desk").text == original
        monkeypatch.setattr(get_settings(), "text_only", True)
        for path in ["/", "/index.html", "/desk", "/cases/1"]:
            page = client.get(path)
            assert '<meta name="meethen-mode" content="text">' in page.text
            assert page.headers["cache-control"] == "no-store"
        assert client.get("/example/index.html").status_code == 404
        assert client.get("/api/v1/not-real").status_code == 404


def test_account_routes_share_only_this_loopback_origin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = get_settings().model_copy(
        update={
            "text_only": True,
            "port": 8549,
            "chatgpt_home": tmp_path / "private",
            "embedded_worker": True,
        }
    )
    monkeypatch.setattr(main, "get_settings", lambda: settings)
    account = ChatGPTAccount(settings)
    monkeypatch.setattr(main.app.state, "drafts", Assistant(8549, account), raising=False)
    monkeypatch.setattr(main, "run_worker", lambda *a: pytest.fail("Worker was enabled"))
    origin = "http://127.0.0.1:8549"
    api = "/api/v1/system/chatgpt"
    headers = {"X-Meethen-Account": "1"}
    with TestClient(main.app, base_url=origin, client=("127.0.0.1", 1234)) as browser:
        assert browser.get(api).status_code == 403
        assert browser.get(api, headers=headers).json()["status"] == "disconnected"
        for bad in (
            {"Origin": "http://127.0.0.1:5173"},
            {"Host": "localhost:8549"},
            {"Sec-Fetch-Site": "cross-site"},
        ):
            assert browser.get(api, headers={**headers, **bad}).status_code == 403
        assert browser.post(api + "/login", headers=headers).status_code == 403
        assert browser.get("/api/v1/system/models").json() == {"text_only": True}
        for path in ["/meetings", "/meetings/m/retry", "/meetings/m/analysis-preview"]:
            assert browser.post("/api/v1" + path).status_code == 403
        assert account.authorization() is None
        assert not settings.chatgpt_home.exists()
        # A pending login created by the full service has a different callback port.
        other = ChatGPTAccount(settings.model_copy(update={"port": 8000}))
        other.login()
        previous = parse_qs(urlsplit(other.authorization_url()).query)["state"]
        logged = browser.post(api + "/login", headers={**headers, "Origin": origin})
        assert logged.json()["status"] == "pending"
        redirect = browser.get(api + "/authorize", follow_redirects=False)
        attrs = parse_qs(urlsplit(redirect.headers["location"]).query)
        assert attrs["redirect_uri"] == [origin + "/auth/callback"]
        assert attrs["state"] != previous
        callback = {"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate"}
        for state, expected in ((previous, 400), (attrs["state"], 303)):
            response = browser.get(
                "/auth/callback",
                params={"error": "access_denied", "state": state[0]},
                headers=callback,
                follow_redirects=False,
            )
            assert response.status_code == expected
        assert browser.get(api, headers=headers).json()["status"] == "disconnected"
    with TestClient(main.app, base_url=origin, headers=headers) as remote:
        assert remote.get(api).status_code == 403


def test_custom_port_and_selected_auth_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(os, "environ", os.environ.copy())
    os.environ["MEETHEN_CHATGPT_HOME"] = str(tmp_path / "account")
    configure(tmp_path / "workspace", "text.db", port=8520)
    settings = Settings()
    assert settings.chatgpt_home == tmp_path / "account"
    assert ChatGPTAccount(settings).redirect == "http://127.0.0.1:8520/auth/callback"
    assert not settings.chatgpt_home.exists()
