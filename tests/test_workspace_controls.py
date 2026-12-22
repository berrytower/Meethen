"""Isolated settings, model ownership, provider discovery and recovery."""

import json
import sqlite3
import subprocess
import threading
from concurrent.futures import CancelledError, ThreadPoolExecutor
from contextlib import closing

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from meethen import backup
from meethen import workspace_catalog as catalog
from meethen import workspace_preferences as prefs
from meethen import workspace_providers as providers
from meethen import workspace_resources as resources
from meethen import workspace_shutdown as shutdown
from meethen.config import get_settings
from meethen.table_registry import Base
from meethen.workspace_controls import router
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

WSL = "hardware/wsl"


@pytest.fixture
def environment(monkeypatch):
    info = dict(
        state="running",
        pid=77,
        ram=111,
        distros=["Ubuntu", "Debian"],
        sessions=["demo"],
        sessionIds=["1-58"],
        otherVms=[],
    )
    calls = []

    def command(*args, **kwargs):
        calls.append(args)
        if args == ("wslc", "--session", "demo", "list", "--format", "json"):
            return '{"ID":"101","Names":["external-service"]}'
        if args == ("wsl.exe", "--shutdown"):
            info.update(state="stopped", pid=None, distros=[])
        elif args == ("wslc", "--session", "demo", "system", "session", "terminate"):
            info.update(sessions=[], sessionIds=[])
        else:
            pytest.fail(f"unexpected command {args}")
        return ""

    monkeypatch.setattr(shutdown.workspace_wsl, "status", lambda: info.copy())
    monkeypatch.setattr(shutdown, "run", command)
    monkeypatch.setattr(
        resources, "run", lambda *a, **kw: pytest.fail("unexpected engine operation")
    )
    return info, calls


@pytest.mark.parametrize("wsl,wslc", [(True, False), (False, True), (True, True)])
def test_review_shutdown_only_selected_environments(desk, environment, wsl, wslc):
    info, calls = environment
    assert desk.get(WSL).json()["distros"] == ["Ubuntu", "Debian"]
    assert not calls
    view = desk.post(WSL + "/preview").json()
    assert view["containers"]["demo"] == [{"id": "101", "name": "external-service"}]
    assert len(calls) == 1
    data = dict(token=view["token"], confirmed=True, wsl=wsl, wslc=wslc)
    endpoint = WSL + "/shutdown"
    assert desk.post(endpoint, json=data | {"confirmed": False}).status_code == 422
    assert desk.post(endpoint, json=data | {"confirmed": 1}).status_code == 422
    assert (
        desk.post(endpoint, json=data, headers={"Origin": "https://example.invalid"}).status_code
        == 403
    )
    assert desk.post(endpoint, json=data | {"command": "abc"}).status_code == 422
    info["ram"] = 54321
    assert desk.post(endpoint, json=data).is_success
    assert (not info["distros"]) == wsl and (not info["sessions"]) == wslc
    assert desk.post(endpoint, json=data).status_code == 409
    assert len(calls) == 2 + int(wsl) + 2 * int(wslc)


@pytest.mark.parametrize(
    "change", ["distros", "sessionIds", "pid", "timeout", "model", "containers", "expired"]
)
def test_shutdown_requires_unchanged_inventory(desk, environment, monkeypatch, change):
    info, calls = environment
    manager = catalog.catalog().resources
    view = desk.post(WSL + "/preview").json()
    if change == "expired":
        manager.shutdown_review = (view["token"], 0, view)
    elif change == "model":
        manager.loading = "loading"
    elif change == "timeout":

        def timeout(*args, **kwargs):
            raise subprocess.TimeoutExpired(args, 5)

        monkeypatch.setattr(shutdown, "run", timeout)
    elif change == "containers":
        monkeypatch.setattr(shutdown, "_containers", lambda _: [])
    else:
        info[change] = ["new"] if change != "pid" else 78
    data = dict(token=view["token"], confirmed=True, wsl=True, wslc=True)
    assert desk.post(WSL + "/shutdown", json=data).status_code == 409
    assert all("list" in call for call in calls)


def test_changed_session_never_unloads_its_replacement(desk, environment, monkeypatch):
    info, calls = environment
    info.update(sessions=["Alpha", "Beta"], sessionIds=["1-111", "2-222"])
    manager = catalog.catalog().resources
    monkeypatch.setattr(manager, "managed_models", lambda: {"model": "local"})
    monkeypatch.setattr(manager, "unload", lambda *a, **kw: pytest.fail("replacement was targeted"))
    monkeypatch.setattr(
        shutdown,
        "_containers",
        lambda name: [] if name == "Alpha" else [{"id": "2", "name": "local"}],
    )

    def terminate(*args, **kwargs):
        calls.append(args)
        info.update(sessions=["Beta"], sessionIds=["3-999"])

    monkeypatch.setattr(shutdown, "run", terminate)
    view = desk.post(WSL + "/preview").json()
    data = dict(token=view["token"], confirmed=True, wsl=True, wslc=True)
    assert desk.post(WSL + "/shutdown", json=data).status_code == 409
    assert calls == [("wslc", "--session", "Alpha", "system", "session", "terminate")]


def test_shutdown_does_not_report_success_on_command_failure(desk, environment, monkeypatch):
    view = desk.post(WSL + "/preview").json()

    def fail(*args, **kwargs):
        if "list" in args:
            return '{"id":"101","name":"external-service"}'
        raise OSError

    monkeypatch.setattr(shutdown, "run", fail)
    data = dict(token=view["token"], confirmed=True, wsl=True, wslc=False)
    assert desk.post(WSL + "/shutdown", json=data).json()["detail"] == "wsl_unconfirmed"
    assert desk.post(WSL + "/shutdown", json=data).status_code == 409


@pytest.fixture
def desk(tmp_path, monkeypatch):
    store = tmp_path / "desk"
    store.mkdir()
    engine = create_engine(f"sqlite:///{store / 'workspace.db'}")
    Base.metadata.create_all(engine)
    monkeypatch.setattr(prefs, "SessionLocal", sessionmaker(bind=engine))
    instance = catalog.Catalog(store, tmp_path / "hf")
    monkeypatch.setattr(catalog, "_instance", instance)
    monkeypatch.setattr(catalog, "runtime_available", lambda: True)
    app = FastAPI()
    app.include_router(router)
    origin = f"http://127.0.0.1:{get_settings().port}"
    with TestClient(
        app,
        base_url=origin + "/api/v1/workspace/",
        client=("127.0.0.1", 1234),
        headers={"Origin": origin},
    ) as client:
        yield client
    instance.close()
    engine.dispose()


def test_subscription_choice_is_account_scoped_and_committed_with_shared_route(desk):
    from types import SimpleNamespace

    from meethen.chatgpt_account import account_status
    from meethen.subscription import AccountState

    active = "first"
    account = SimpleNamespace(
        authorization=lambda: SimpleNamespace(account_id=active),
        catalog=lambda: (active, [SimpleNamespace(id="writer"), SimpleNamespace(id="editor")]),
        status=lambda: AccountState(status="connected", account_id=active),
    )
    desk.app.state.chatgpt_account = account
    desk.app.state.drafts = True
    request = SimpleNamespace(app=desk.app)
    settings = desk.get("preferences").json()
    payload = settings | {"subscription_choice": {"account": "first", "model": "writer"}}
    result = desk.put("preferences", json=payload).raise_for_status().json()
    assert result["revision"] == settings["revision"] + 1 and result["llm"] == ""
    assert "subscription_choice" not in result and "writer" not in str(prefs.preferences())
    assert account_status(request, account).preferred_model == "writer"
    assert desk.put("preferences", json=payload).status_code == 409
    active = "second"
    assert account_status(request, account).preferred_model is None
    assert (
        desk.put("preferences", json=payload | {"revision": result["revision"]}).status_code == 409
    )
    assert (
        desk.put(
            "preferences",
            json=result | {"subscription_choice": {"account": "second", "model": "other"}},
        ).status_code
        == 409
    )
    assert desk.put(
        "preferences",
        json=result | {"subscription_choice": {"account": "second", "model": "editor"}},
    ).is_success
    assert prefs.subscription_model("second") == "editor"
    assert prefs.subscription_model("first") == "writer"


@pytest.mark.parametrize("ready", [False, True])
def test_downloaded_whisper_uses_only_the_shared_runtime(desk, ready, monkeypatch):
    instance = catalog.catalog()
    monkeypatch.setattr(catalog, "runtime_available", lambda: ready)
    repo = "openai/whisper-large-v3-turbo"
    key = "managed:" + repo

    def models():
        return {m["id"]: m for m in desk.get("models").json() if m.get("repo") == repo}

    assert models()[key]["status"] == "not_installed"
    folder = instance.files.destination(repo, "main")
    folder.mkdir(parents=True)
    (folder / ".owned").write_text(json.dumps({"repo": repo}))
    (folder / "config.json").write_text('{"model_type":"whisper"}')
    (folder / "model.safetensors").write_bytes(b"synthetic")
    (folder / "tokenizer.json").write_text("{}")
    assert not models()[key]["available"]
    (folder / "preprocessor_config.json").write_text("{}")
    found = models()
    assert found[key]["available"] is ready
    assert list(found) == [key]
    assert found[key]["provider"] == "vLLM"
    assert found[key]["status"] == ("ready" if ready else "runtime_missing")
    assert not found[key]["remote"]
    assert found[key]["owned"] and found[key]["bytes"] > 0
    assert not instance.resources.live


def test_catalog_does_not_start_a_container_session(tmp_path, monkeypatch):
    receipt = tmp_path / "vllm-runtime.txt"
    monkeypatch.setattr(resources, "RUNTIME_RECORD", receipt)
    monkeypatch.setattr(resources.shutil, "which", lambda _: "installed")
    monkeypatch.setattr(resources, "run", lambda *a, **kw: pytest.fail("Do not wake WSL"))
    assert not resources.runtime_available()
    receipt.write_text("unrelated:version")
    assert not resources.runtime_available()
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    receipt.write_text(resources.RUNTIME_IMAGE + "\n")
    assert not resources.runtime_available()
    receipt.write_text(resources.RUNTIME_IMAGE + "\ndefault\n")
    assert resources.runtime_available()
    config = tmp_path / "wslc/settings.yaml"
    config.parent.mkdir()
    config.write_text("session: {}")
    assert not resources.runtime_available()
    fingerprint = resources.hashlib.sha256(config.read_bytes()).hexdigest()
    receipt.write_text(resources.RUNTIME_IMAGE + "\n" + fingerprint)
    assert resources.runtime_available()
    config.write_text("session: {storagePath: D:/another}")
    assert not resources.runtime_available()


def test_branch_replacement_invalidates_audio_before_switch(desk, monkeypatch):
    instance = catalog.catalog()
    repo = "Qwen/Qwen3-ASR-0.6B"
    key = "managed:" + repo
    folder = instance.files.destination(repo, "main")
    folder.mkdir(parents=True)
    (folder / "config.json").write_text('{"model_type":"qwen3_asr"}')
    (folder / "model.safetensors").write_bytes(b"fake")

    def install(commit):
        (folder / ".owned").write_text(json.dumps({"repo": repo, "sha": commit}))
        return catalog.resolve_model(key, "speech")

    prev = install("a" * 40)
    current = install("b" * 40)
    assert prev["bytes"] == current["bytes"] and prev["generation"] != current["generation"]
    monkeypatch.setattr(
        instance.resources, "acquire", lambda *a, **kw: pytest.fail("stale generation loaded")
    )
    with (
        pytest.raises(HTTPException, match="speech_model_changed"),
        catalog.model_lease(key, "speech", generation=prev["generation"]),
    ):
        pytest.fail("stale model")


def test_cancel_pending_speech_never_replaces_active_text(tmp_path, monkeypatch):
    manager = resources.ResourceManager(tmp_path)
    manager.live["text"] = {"inUse": True}
    interrupt = threading.Event()
    waiting = threading.Event()
    original = manager.condition.wait

    def wait(timeout):
        waiting.set()
        return original(timeout)

    monkeypatch.setattr(manager.condition, "wait", wait)
    monkeypatch.setattr(manager, "_launch", lambda *a: pytest.fail("cancelled speech started"))

    def queued():
        with manager.acquire({"id": "asr"}, resources.Policy(), interrupt=interrupt):
            pytest.fail("cancelled speech admitted")

    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(queued)
        try:
            assert waiting.wait(3)
        finally:
            with manager.condition:
                interrupt.set()
                manager.live["text"]["inUse"] = False
                manager.condition.notify_all()
        with pytest.raises(CancelledError):
            future.result(timeout=4)
    assert list(manager.live) == ["text"]
    assert not manager.pending


@pytest.mark.parametrize(
    "kind,family", [("speech", "whisper"), ("speech", "qwen3_asr"), ("llm", "qwen3_5")]
)
def test_one_runtime_handles_all_managed_models(tmp_path, monkeypatch, kind, family):
    manager = resources.ResourceManager(tmp_path)
    monkeypatch.setattr(
        resources, "hardware", lambda _: dict(wslc=True, gpu="test", total=12000, free=11000)
    )
    commands = []

    def command(*args, **kwargs):
        commands.append(args)
        return ""

    monkeypatch.setattr(resources, "run", command)
    monkeypatch.setattr(manager.closed, "wait", lambda _: False)
    real = httpx.Client

    def reply(request):
        assert request.url.host == "127.0.0.1"
        return httpx.Response(200, json={"data": [{"id": "fake"}]})

    monkeypatch.setattr(
        httpx, "Client", lambda **kwargs: real(transport=httpx.MockTransport(reply), **kwargs)
    )
    model = dict(
        id="managed:fake",
        model="fake",
        url=str(tmp_path),
        generation="one",
        bytes=456,
        kind=kind,
        family=family,
        source="managed",
    )
    with manager.acquire(model, resources.Policy(context=4096)) as m:
        assert m["url"].startswith("http://127.0.0.1:")
    manager.close()
    launch, remove = commands
    assert launch[:4] == ("wslc", "run", "--pull", "never")
    assert resources.RUNTIME_IMAGE in launch
    assert launch[launch.index("-v") + 1].endswith(":/weights:ro")
    assert "HF_HUB_OFFLINE=1" in launch
    assert remove == ("wslc", "remove", "-f", launch[launch.index("--name") + 1])
    if family == "whisper":
        assert launch[launch.index("--max-num-batched-tokens") + 1] == "2048"
    else:
        assert launch[launch.index("--max-model-len") + 1] == ("4096" if kind == "llm" else "8192")
    assert ("--language-model-only" in launch) == (kind == "llm")


def test_voice_preferences_only_use_managed_ids(desk):
    initial = desk.get("preferences").json()
    assert initial["voice"] == ""
    old = "whisper:whisper-large-v3-turbo"
    new = "managed:openai/whisper-large-v3-turbo"
    prefs.record_use(old)
    result = desk.put("preferences", json=initial | {"voice": old, "favorites": [old, new]}).json()
    assert result["voice"] == new
    assert result["favorites"] == result["recent"] == [new]
    result["voice"] = "whisper:whisper-large-v3"
    assert desk.put("preferences", json=result).json()["voice"] == ""
    with pytest.raises(HTTPException):
        catalog.resolve_model(old, "speech")


def test_preferences_revision_and_glossary(desk):
    assert desk.get("preferences", headers={"Origin": "http://localhost"}).status_code == 403
    initial = desk.get("preferences").json()
    assert initial["llm"] == ""
    changes = {"revision": 0, "glossary": [{"name": "Test"}]}
    assert desk.put("glossary", json=changes).json()["revision"] == 1
    assert desk.put("preferences", json=initial).status_code == 409
    changes.update(revision=1, glossary=[{"name": "Test"}, {"name": "test"}])
    assert desk.put("glossary", json=changes).status_code == 422
    assert len(desk.get("glossary").json()) == 1
    assert desk.put(
        "templates", json={"revision": 1, "templates": [{"name": "Brief", "sections": ["Summary"]}]}
    ).is_success
    prefs.record_use("foo:bar")
    assert desk.get("preferences").json()["recent"] == ["foo:bar"]


def test_setup_offline_and_secret_isolation(desk, monkeypatch, tmp_path):
    saved = {}
    monkeypatch.setattr(catalog.credentials, "save", saved.__setitem__)
    monkeypatch.setattr(catalog.credentials, "delete", saved.__delitem__)
    data = {"name": "Work", "source": "openai", "models": {"gpt": "llm"}}
    connection = desk.post("providers", json=data).json()
    path = "providers/" + connection["id"]
    assert desk.post(path + "/refresh").status_code == 409
    assert not next(m for m in desk.get("models").json() if m["model"] == "gpt")["available"]
    secret = "private-test-value"
    data.update(key=secret, generation=connection["generation"])
    invalid = desk.put(path, json=data | {"key": secret * 200})
    assert invalid.status_code == 422 and secret not in invalid.text
    reply = desk.put(path, json=data)
    assert reply.json()["hasKey"] and secret not in reply.text
    assert secret not in str(prefs.read("providers"))
    assert desk.put(path, json=data).status_code == 409
    root = tmp_path / "desk"
    settings = get_settings().model_copy(
        update={"database_url": f"sqlite:///{root / 'workspace.db'}", "data_dir": root}
    )
    backup.create(settings, tmp_path / "archive")
    backup.restore(tmp_path / "archive", tmp_path / "copy")
    for name in ("archive", "copy"):
        with closing(sqlite3.connect(tmp_path / name / backup.DATABASE)) as conn:
            obj = json.loads(
                conn.execute(
                    "SELECT value FROM workspace_settings WHERE name='providers'"
                ).fetchone()[0]
            )[connection["id"]]
            assert not obj["credential"] and not obj["enabled"]
            assert obj["generation"] != reply.json()["generation"]
    assert saved and desk.get("providers").json()[0]["hasKey"]
    assert desk.delete(path).is_success and not saved


@pytest.mark.parametrize("source", ["openai", "anthropic", "gemini", "compatible", "vllm"])
@pytest.mark.parametrize("status", [200, 401, 429, 500, 408, 204])
def test_discovery(source, status, monkeypatch):
    def mock(request):
        assert request.url.path.endswith("/models")
        if status == 408:
            raise httpx.ReadTimeout("timeout")
        if status == 204:
            return httpx.Response(status, content=b"bad-json")
        return httpx.Response(
            status, json={"models": [{"name": "models/new"}], "data": [{"id": "new"}]}
        )

    client = httpx.Client
    monkeypatch.setattr(
        httpx, "Client", lambda **kw: client(transport=httpx.MockTransport(mock), **kw)
    )
    monkeypatch.setattr(catalog.credentials, "get", lambda ref: "synthetic")
    profile = {
        "source": source,
        "enabled": True,
        "url": "https://example.invalid/v1",
        "credential": "mock",
    }
    if status == 200:
        assert providers.get_catalog(profile) == {"new": "llm"}
    else:
        with pytest.raises(HTTPException) as caught:
            providers.get_catalog(profile)
        assert caught.value.status_code == (status if status in (401, 429) else 502)


@pytest.fixture
def probe(monkeypatch, desk):
    calls = []
    responses = []

    def mock(request):
        calls.append(request)
        if not responses:
            pytest.fail("Unexpected provider request")
        result = responses.pop(0)
        if callable(result):
            return result()
        if isinstance(result, Exception):
            raise result
        return result

    client = httpx.AsyncClient

    def isolated(**kwargs):
        assert kwargs["follow_redirects"] is kwargs["trust_env"] is False
        return client(transport=httpx.MockTransport(mock), **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", isolated)
    secrets = {}
    monkeypatch.setattr(catalog.credentials, "save", secrets.__setitem__)
    monkeypatch.setattr(catalog.credentials, "get", secrets.__getitem__)
    monkeypatch.setattr(catalog.credentials, "delete", secrets.__delitem__)
    config = {
        "name": "Store",
        "source": "compatible",
        "models": {"demo": "llm", "asr": "speech"},
        "url": "https://demo.invalid/v1",
        "key": "synthetic-only",
    }
    provider = desk.post("providers", json=config).json()
    path = "providers/" + provider["id"]
    body = dict(
        generation=provider["generation"], model="demo", check="text", kind="llm", confirmed=True
    )
    return path, config, body, calls, responses


def _answer(content, finish="stop"):
    parts = [
        {"choices": [{"delta": {"content": content}}]},
        {"choices": [{"delta": {}, "finish_reason": finish}]},
    ]
    return httpx.Response(200, text="".join("data: " + json.dumps(p) + "\n\n" for p in parts))


@pytest.mark.parametrize("source", ["compatible", "vllm"])
def test_provider_checks_use_only_displayed_example_without_saving_results(desk, probe, source):
    path, config, body, calls, responses = probe
    updated = desk.put(path, json=config | {"source": source, "generation": body["generation"]})
    body["generation"] = updated.json()["generation"]
    assert desk.put("glossary", json={"revision": 0, "glossary": [{"name": "Private"}]}).is_success
    prefs.record_use("existing:only")
    before = desk.get("preferences").json()
    providers = desk.get("providers").json()
    models = desk.get("models").json()
    sample = desk.get("provider-test").json()
    assert not calls
    responses.extend([_answer("PINE"), _answer('{"code":"PINE"}')])
    for check in ("text", "structured"):
        result = desk.post(path + "/test", json=body | {"check": check})
        assert result.json() == {"status": "passed", "reason": ""}
        request = calls[-1]
        assert request.method == "POST"
        assert str(request.url) == "https://demo.invalid/v1/chat/completions"
        assert request.headers["authorization"] == "Bearer synthetic-only"
        sent = json.loads(request.content)
        assert sent["messages"] == [
            {"role": "system", "content": sample[check]},
            {"role": "user", "content": sample["content"]},
        ]
        assert sent["stream"] and sent["model"] == "demo" and "tools" not in sent
        if check == "structured":
            assert sent["response_format"]["json_schema"]["schema"] == sample["schema"]
        else:
            assert "response_format" not in sent
        assert result.headers["cache-control"] == "no-store"
    assert len(calls) == 2
    assert desk.get("preferences").json() == before
    assert desk.get("providers").json() == providers
    assert desk.get("models").json() == models


def test_model_checks_refuse_unconfirmed_stale_custom_input_and_wrong_targets(desk, probe):
    path, config, body, calls, _ = probe
    for changes in (
        {"confirmed": False},
        {"generation": "old"},
        {"kind": "speech"},
        {"model": "asr"},
        {"model": "unknown"},
        {"check": "tools"},
        {"content": "private"},
        {"url": "https://unlisted.invalid"},
        {"key": "private"},
    ):
        response = desk.post(path + "/test", json=body | changes)
        assert response.status_code in (409, 422) and "private" not in response.text
    for pid in ("subscription", "managed"):
        assert desk.post(f"providers/{pid}/test", json=body).status_code == 409
    assert (
        desk.post(path + "/test", json=body, headers={"Origin": "https://other"}).status_code == 403
    )
    for update in ({"enabled": False}, {"source": "openai"}):
        link = desk.put(path, json=config | update | {"generation": body["generation"]}).json()
        body["generation"] = link["generation"]
        assert desk.post(path + "/test", json=body).status_code in (409, 422)
    assert not calls


def test_model_check_discards_response_if_destination_changes(desk, probe):
    path, config, body, calls, responses = probe

    def change():
        providers.save_connection(
            providers.Connection.model_validate(config | {"generation": body["generation"]}),
            path.split("/")[-1],
        )
        return _answer("PINE")

    responses.append(change)
    for check in ("text", "structured"):
        assert desk.post(path + "/test", json=body | {"check": check}).status_code == 409
    assert len(calls) == 1


@pytest.mark.parametrize(
    ("reply", "check", "status", "reason"),
    [
        (httpx.ConnectError("private"), "text", "incomplete", "connection"),
        (httpx.ReadTimeout("private"), "text", "incomplete", "timeout"),
        (401, "text", "incomplete", "authorization"),
        (403, "text", "incomplete", "authorization"),
        (429, "text", "incomplete", "limit"),
        (404, "text", "incomplete", "model"),
        (422, "structured", "unsupported", "format"),
        (_answer("PINE", None), "text", "incomplete", "stream"),
        (_answer("PINE", "length"), "text", "incomplete", "stream"),
        (_answer("private"), "text", "incomplete", "answer"),
        (_answer('{"code":"PINE","extra":"private"}'), "structured", "unsupported", "format"),
        (_answer("PINE"), "structured", "unsupported", "format"),
        (_answer('{"code":"private"}'), "structured", "incomplete", "answer"),
    ],
)
def test_model_check_reports_only_safe_results_and_never_retries(
    desk, probe, reply, check, status, reason
):
    path, _, body, calls, responses = probe
    responses.append(httpx.Response(reply, text="private") if isinstance(reply, int) else reply)
    result = desk.post(path + "/test", json=body | {"check": check})
    assert result.json() == {"status": status, "reason": reason}
    assert len(calls) == 1


def test_cancel_download_restores_uninstalled_model(desk, monkeypatch):
    files = catalog.catalog().files
    started = threading.Event()

    def download(repo, revision, stage, stop, task):
        (stage / "model.safetensors").write_bytes(b"partial")
        started.set()
        assert stop.wait(5)
        raise InterruptedError

    monkeypatch.setattr(files, "_download", download)
    repo = "example/test"
    local = "models/local"
    assert desk.post(local, json={"repo": repo, "action": "download"}).is_success
    assert started.wait(5)
    task = desk.get(local).json()["downloads"][repo]
    assert task["state"] == "downloading"
    request = {"repo": repo, "action": "cancel", "id": task["id"], "revision": task["revision"]}
    for old in ({"id": "previous"}, {"revision": "previous"}, {"id": ""}):
        stale = desk.post(local, json=request | old)
        assert stale.status_code == 409 and stale.json()["detail"] == "download_changed"
        assert desk.get(local).json()["downloads"][repo] == task
    result = desk.post(local, json=request)
    assert result.json()["downloads"] == {}
    files.workers[-1].join(5)
    assert not list(files.base.glob("partial-*"))
    assert desk.get(local).json()["downloads"] == {}
    item = next(m for m in desk.get("models").json() if m["repo"] == repo)
    assert item["status"] == "not_installed" and not item["available"]


def test_local_registration_is_read_only(desk, tmp_path, monkeypatch):
    local = "models/local"
    assert not desk.get(local).json()["loaded"]
    assert desk.post(local, json={"action": "unload", "id": "external:1"}).status_code == 422
    repo = "example/demo"
    folder = tmp_path / "folder"
    folder.mkdir()
    (folder / "config.json").write_text('{"model_type":"qwen3"}')
    (folder / "demo.safetensors").write_bytes(b"sample")
    assert desk.post(
        local, json={"action": "register", "repo": repo, "path": str(folder)}
    ).is_success
    assert desk.post(local, json={"action": "remove", "repo": repo}).status_code == 409
    mid = "managed:" + repo
    assert catalog.resolve_model(mid, "llm")["registered"]
    monkeypatch.setattr(
        resources, "hardware", lambda root: dict(wslc=True, gpu="test", total=12000, free=1)
    )
    assert (
        desk.post(local, json={"action": "load", "id": mid}).json()["detail"] == "insufficient_vram"
    )
    assert not desk.get(local).json()["loaded"]
    generation = catalog.resolve_model(mid, "llm")["generation"]
    assert desk.post(
        local, json={"action": "unregister", "repo": repo, "generation": generation}
    ).is_success
    assert (folder / "demo.safetensors").read_bytes() == b"sample"


def test_external_asr_must_match_service_metadata(desk, monkeypatch):
    from meethen.speech_options import SpeechOptions
    from meethen.speech_transport import passages

    item = desk.post(
        "providers",
        json={
            "name": "External",
            "source": "vllm",
            "url": "http://127.0.0.1:8912/v1",
            "models": {"recording": "speech"},
        },
    ).json()
    mid = item["id"] + ":recording"
    with pytest.raises(HTTPException):
        catalog.resolve_model(mid, "speech")

    def mock(request):
        assert request.url.path == "/v1/models"
        return httpx.Response(
            200, json={"data": [{"id": "recording", "supported_tasks": ["transcription"]}]}
        )

    real = httpx.Client
    monkeypatch.setattr(
        httpx, "Client", lambda **kw: real(transport=httpx.MockTransport(mock), **kw)
    )
    assert desk.post("providers/" + item["id"] + "/refresh").is_success
    model = catalog.resolve_model(mid, "speech")
    options = SpeechOptions(
        **{key: model[key] for key in SpeechOptions.model_fields if key in model}
    )
    rows = passages({"words": [{"word": "hello", "start": 0.25, "end": 1.5}]}, options, [], 16000)
    assert rows == [
        {"start_ms": 1250, "end_ms": 2500, "text": "hello", "speaker": None, "part_id": "16000"}
    ]
    words = [{"word": "Hello", "start": 0, "end": 0.4}, {"word": "world", "start": 0.5, "end": 1}]
    assert passages({"words": words}, options, [], 0)[0]["text"] == "Hello world"
    assert (
        passages({"words": words, "text": "Hello, world!"}, options, [], 0)[0]["text"]
        == "Hello, world!"
    )
    words[0]["word"] = "Do"
    words[1]["word"] = "ship"
    data = {"words": words, "text": "Do not ship."}
    estimate = passages(data, options, [0.1] * 16000, 0)[0]
    assert estimate["text"] == "Do not ship." and estimate["estimated"]
    data["segments"] = [{"text": "Do not ship.", "start": 0.1, "end": 1.2}]
    row = passages(data, options, [], 0)[0]
    assert row["text"] == "Do not ship." and row["start_ms"] == 100


def install_model(files, repo="example/demo", revision="main", stage=None):
    folder = stage or files.destination(repo, revision)
    folder.mkdir(parents=True, exist_ok=True)
    contents = {
        "config.json": b'{"model_type":"qwen3"}',
        "part1.safetensors": b"weights",
        "part2.safetensors": b"more",
    }
    for name, data in contents.items():
        (folder / name).write_bytes(data)
    meta = dict(repo=repo, revision=revision, files={k: len(v) for k, v in contents.items()})
    (folder / ".owned").write_text(json.dumps(meta), encoding="utf8")
    return folder


def test_registered_path_cannot_hide_a_download(desk, tmp_path):
    files = catalog.catalog().files
    repo = "example/demo"
    folder = install_model(files, repo, "stable")
    external = install_model(files, repo, stage=tmp_path / "external")
    request = {"action": "register", "repo": repo, "path": str(external)}
    result = desk.post("models/local", json=request)
    assert result.status_code == 409 and result.json()["detail"] == "already_managed"
    assert prefs.read("local") == {}
    row = catalog.resolve_model("managed:" + repo, "llm")
    assert row["revision"] == "stable" and row["url"] == str(folder)
    assert row["owned"] and not row["registered"]
    assert (external / "part1.safetensors").read_bytes() == b"weights"


@pytest.mark.parametrize("damage", ["missing-shard", "truncated", "bad-config"])
def test_damaged_download_can_be_removed_then_downloaded_again(desk, monkeypatch, damage):
    files = catalog.catalog().files
    repo = "example/demo"
    folder = install_model(files)
    if damage == "missing-shard":
        (folder / "part1.safetensors").unlink()
    elif damage == "truncated":
        (folder / "part1.safetensors").write_bytes(b"x")
    else:
        (folder / "config.json").write_bytes(b"invalid")
    row = next(m for m in desk.get("models").json() if m.get("repo") == repo)
    assert row["owned"] and not row["available"]
    assert desk.post(
        "models/local", json={"action": "remove", "repo": repo, "generation": row["generation"]}
    ).is_success
    assert not folder.exists()

    def fetch(repo, revision, stage, stop, task):
        install_model(files, repo, revision, stage)

    monkeypatch.setattr(files, "_download", fetch)
    assert desk.post("models/local", json={"action": "download", "repo": repo}).is_success
    files.workers[-1].join(5)
    assert catalog.resolve_model("managed:" + repo, "llm")["available"]


def test_shared_directory_and_locations_are_local_only(desk, tmp_path):
    base = tmp_path / "weights"
    other = catalog.configure(tmp_path / "other", tmp_path / "cache", models_dir=base)
    try:
        folder = install_model(other.files, revision="stable")
        assert folder.parent == base
        assert all("url" not in m and "path" not in m for m in desk.get("models").json())
        assert {"modelsDir", "paths"}.isdisjoint(desk.get("models/local").json())
        assert (
            desk.get("models/local?locations=true", headers={"Origin": "http://other"}).status_code
            == 403
        )
        response = desk.get("models/local?locations=true")
        assert response.headers["cache-control"] == "no-store"
        assert response.json()["modelsDir"] == str(base)
        assert response.json()["paths"]["example/demo"] == str(folder)
    finally:
        other.close()


def test_active_and_resident_weights_cannot_be_removed_by_another_store(
    desk, tmp_path, monkeypatch
):
    store = catalog.catalog()
    folder = install_model(store.files)
    model = catalog.resolve_model("managed:example/demo", "llm")
    other = catalog.Catalog(tmp_path / "other", tmp_path / "cache", models_dir=folder.parent)
    policy = resources.Policy(mode="resident")

    def blocked():
        with pytest.raises(HTTPException, match="model_busy"):
            other.files.remove(model["repo"], "main", generation=model["generation"])
        assert (folder / "part1.safetensors").read_bytes() == b"weights"

    def launch(model, policy, interrupt):
        blocked()
        return dict(model=model, policy=policy, inUse=False, container="", timer=None)

    monkeypatch.setattr(store.resources, "_launch", launch)
    try:
        with store.resources.acquire(model, policy):
            blocked()
        blocked()
        with ThreadPoolExecutor() as pool:
            pool.submit(store.resources.unload, model["id"]).result()
        other.files.remove(model["repo"], "main", generation=model["generation"])
        assert not folder.exists()
        with pytest.raises(HTTPException), store.resources.acquire(model, policy):
            pytest.fail("a stale selection launched after removal")
    finally:
        other.close()


@pytest.mark.parametrize(
    "change", ["extra", "hardlink", "marker", "wrong-repo", "bad-list", "missing"]
)
def test_delete_never_follows_links_or_removes_unverified_files(desk, tmp_path, change):
    files = catalog.catalog().files
    repo = "Qwen/Qwen3-0.6B"
    folder = install_model(files, repo)
    extra = tmp_path / "private.txt"
    extra.write_text("private")
    marker = folder / ".owned"
    if change == "extra":
        (folder / "manual.txt").write_text("keep")
    elif change == "hardlink":
        weight = folder / "part2.safetensors"
        weight.unlink()
        weight.hardlink_to(extra)
    elif change == "missing":
        marker.unlink()
    elif change == "marker":
        marker.write_text("not json")
    else:
        meta = json.loads(marker.read_text())
        meta["repo" if change == "wrong-repo" else "files"] = []
        marker.write_text(json.dumps(meta))
    item = next(m for m in desk.get("models").json() if m.get("repo") == repo)
    assert item["protected"] and not item["available"]
    before = {p.name: p.read_bytes() for p in folder.iterdir()}
    assert (
        desk.post(
            "models/local",
            json={"repo": repo, "action": "remove", "generation": item["generation"]},
        ).status_code
        == 409
    )
    assert desk.post("models/local", json={"repo": repo, "action": "download"}).status_code == 409
    assert {p.name: p.read_bytes() for p in folder.iterdir()} == before
    assert extra.read_text() == "private"


def test_cross_workspace_download_keeps_a_registered_path_until_unregistered(desk, tmp_path):
    files = catalog.catalog().files
    repo = "example/demo"
    external = install_model(files, repo, stage=tmp_path / "external")
    request = {"action": "register", "repo": repo, "path": str(external)}
    assert desk.post("models/local", json=request).is_success
    owned = install_model(files, repo)
    row = catalog.resolve_model("managed:" + repo, "llm")
    assert row["url"] == str(external) and row["alsoManaged"] and not row["owned"]
    assert desk.post("models/local", json={"action": "remove", "repo": repo}).status_code == 409
    assert desk.post(
        "models/local", json={"action": "unregister", "repo": repo, "generation": row["generation"]}
    ).is_success
    assert catalog.resolve_model("managed:" + repo, "llm")["url"] == str(owned)
    assert (external / "part1.safetensors").read_bytes() == b"weights"


def test_stale_delete_rechecks_generation_inside_the_exclusive_lock(desk, monkeypatch):
    from contextlib import contextmanager

    files = catalog.catalog().files
    repo = "example/demo"
    folder = install_model(files)
    (folder / "part1.safetensors").unlink()
    row = next(m for m in desk.get("models").json() if m.get("repo") == repo)
    request = {"repo": repo, "action": "remove"}
    assert desk.post("models/local", json=request).status_code == 409
    assert folder.is_dir()
    access = files.access

    @contextmanager
    def replace_before_lock(*args, **kwargs):
        assert kwargs.get("exclusive")
        folder.rename(folder.parent / "old")
        install_model(files)
        marker = folder / ".owned"
        marker.write_text(json.dumps(json.loads(marker.read_text()) | {"sha": "b" * 40}))
        with access(*args, **kwargs) as dest:
            yield dest

    with monkeypatch.context() as patch:
        patch.setattr(files, "access", replace_before_lock)
        result = desk.post("models/local", json=request | {"generation": row["generation"]})
    assert result.status_code == 409 and result.json()["detail"] == "model_changed"
    assert (folder / "part1.safetensors").read_bytes() == b"weights"
    fresh = catalog.resolve_model("managed:" + repo, "llm")["generation"]
    assert fresh != row["generation"]
    assert desk.post("models/local", json=request | {"generation": fresh}).is_success


def test_incomplete_model_identity_includes_the_folder_marker_and_remaining_files(desk):
    files = catalog.catalog().files
    folder = install_model(files)
    (folder / "part1.safetensors").unlink()

    def generation():
        row = next(m for m in desk.get("models").json() if m.get("repo") == "example/demo")
        assert not row["available"]
        return row["generation"]

    initial = generation()
    (folder / "part2.safetensors").write_bytes(b"short")
    truncated = generation()
    marker = folder / ".owned"
    marker.write_text(marker.read_text() + " ")
    remarked = generation()
    previous = folder.parent / "previous"
    folder.rename(previous)
    folder.mkdir()
    for p in previous.iterdir():
        p.rename(folder / p.name)
    assert len({initial, truncated, remarked, generation()}) == 4


def test_stale_unregister_cannot_forget_the_replacement_folder(desk, tmp_path):
    repo = "example/demo"
    command = {"action": "register", "repo": repo}

    def register(name):
        path = install_model(catalog.catalog().files, stage=tmp_path / name)
        assert desk.post("models/local", json=command | {"path": str(path)}).is_success
        return catalog.resolve_model("managed:" + repo, "llm")["generation"]

    old, new = register("first"), register("second")
    remove = {"action": "unregister", "repo": repo}
    for stale in ({}, {"generation": old}):
        assert desk.post("models/local", json=remove | stale).status_code == 409
        assert prefs.read("local")[repo]["path"] == str(tmp_path / "second")
    assert desk.post("models/local", json=remove | {"generation": new}).is_success


def test_stale_unload_cannot_stop_a_new_instance_of_the_same_weights(desk, monkeypatch):
    store = catalog.catalog()
    install_model(store.files)
    model = catalog.resolve_model("managed:example/demo", "llm")
    mid = model["id"]
    command = {"action": "unload", "id": mid}

    def launch(model, policy, interrupt):
        return dict(model=model, policy=policy, inUse=False, container="", timer=None)

    monkeypatch.setattr(store.resources, "_launch", launch)

    def load():
        with store.resources.acquire(model, resources.Policy(mode="resident")):
            return desk.get("models/local").json()["loadIds"][mid]

    old = load()
    store.resources.unload(mid)
    new = load()
    assert new != old
    for stale in ({}, {"generation": old}):
        assert desk.post("models/local", json=command | stale).status_code == 409
        assert mid in store.resources.live
    assert desk.post("models/local", json=command | {"generation": new}).is_success
    assert mid not in store.resources.live


@pytest.mark.parametrize("managed", [True, False])
def test_registered_weights_take_the_owner_lock_only_for_verified_downloads(
    desk, tmp_path, monkeypatch, managed
):
    store = catalog.catalog()
    owner = catalog.ModelFiles(tmp_path / "other")
    path = install_model(owner, revision="stable")
    if not managed:
        (path / ".owned").unlink()
    repo = "example/alias"
    command = {"action": "register", "repo": repo, "path": str(path)}
    assert desk.post("models/local", json=command).is_success
    model = catalog.resolve_model("managed:" + repo, "llm")
    before = {p.relative_to(owner.base) for p in owner.base.rglob("*")}

    def launch(model, policy, interrupt):
        return dict(model=model, policy=policy, inUse=False, container="", timer=None)

    monkeypatch.setattr(store.resources, "_launch", launch)
    with store.resources.acquire(model, resources.Policy(mode="resident")):
        assert model["registered"] and not model["owned"]
    if managed:
        with pytest.raises(HTTPException, match="model_busy"):
            owner.remove("example/demo", "stable", generation="stale")
    else:
        assert before == {p.relative_to(owner.base) for p in owner.base.rglob("*")}
    store.resources.unload(model["id"])
    assert (path / "part1.safetensors").read_bytes() == b"weights"
    if managed:
        with owner.access("example/demo", "stable", exclusive=True):
            pass


def test_script_is_initialized_only_once_for_fresh_workspaces(desk):
    path = "preferences/initial-script?script="
    # No marker on upgraded databases, even when preferences were never saved.
    assert desk.post(path + "zh-CN").raise_for_status().json()["transcript_script"] is None
    with prefs.SessionLocal.begin() as session:
        session.add(prefs.WorkspaceSetting(name="initial-script", value={"pending": True}))
    header = "X-Meethen-Initialize-Script"
    assert desk.get("preferences").headers[header] == "1"
    assert desk.post(path + "ja").status_code == 422
    assert (
        desk.post(path + "zh-CN", headers={"Origin": "https://invalid.example"}).status_code == 403
    )
    assert desk.post(path + "zh-CN").raise_for_status().json()["transcript_script"] == "zh-CN"
    assert desk.post(path + "original").raise_for_status().json()["transcript_script"] == "zh-CN"
    assert header not in desk.get("preferences").headers
