"""Synthetic CLI transcripts and a disposable workspace. No network or vendor executable."""

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from meethen import (
    api,
    assistant_api,
    client_process,
    draft_assistant,
    draft_models,
    local_review,
    minutes_batches,
    review_results,
    workspace_catalog,
    workspace_controls,
)
from meethen.ai import responses
from meethen.client_process import ClientError, Program
from meethen.config import get_settings
from meethen.db import get_session
from meethen.models import CaseFolder, CaseMeeting, Meeting
from meethen.processing_tables import Processing
from meethen.subscription import SubscriptionError
from meethen.table_registry import Base
from meethen.workspace_preferences import Preferences
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

ROOT = "/api/v1/workspace/"
AI = ROOT + "ai/minutes/"
ORIGIN = "http://127.0.0.1:8438"
CLIENTS = ROOT + "minutes-clients/"
GOOGLE = "antigravity"
CLAUDE = "claude_code"


class FakeClient:
    def __init__(self):
        self.claude = dict(
            loggedIn=True, authMethod="claude.ai", email="demo@example.test", subscriptionType="pro"
        )
        self.google = "Logged in as demo@gmail.com"
        self.models = "gemini-4-neon-high   Gemini Neon (High)\nother-1\ngemini-image"
        self.point = {"text": "只試辦兩店。", "citations": [2], "terms": []}
        self.probes = []
        self.tasks = []
        self.outputs = []
        self.before_send = None
        self.fail = False

    def text(self, index=-1):
        args, data = self.tasks[index]
        return json.loads(data)["message"]["content"] if "--input-format" in args else data

    async def invoke(self, program, args, *, data=b"", check=None):
        if not data:
            self.probes.append(args)
            if args == ["auth", "status"]:
                return json.dumps(self.claude)
            if args == ["login", "--status"]:
                return self.google
            assert args == ["--no-server", "models"]
            return self.models
        if self.before_send:
            self.before_send()
        await check()
        self.tasks.append((args, data.decode()))
        if self.fail:
            return "private credentials"
        body = dict(summary=self.point, highlights=[], decisions=[], actions=[], questions=[])
        if self.outputs:
            body = self.outputs.pop(0)
        if program.path.name == CLAUDE:
            return json.dumps(
                dict(type="result", subtype="success", is_error=False, structured_output=body)
            )
        return "\n".join(
            json.dumps(event)
            for event in [
                {
                    "event": "init",
                    "init": {"model": "gemini-4-neon-high", "permission_mode": "strict"},
                },
                {"event": "step_update", "step_update": {"step_type": "agent_response"}},
                {"event": "result", "result": {"status": "SUCCESS", "structured_output": body}},
            ]
        )


@pytest.fixture
def desk(tmp_path, monkeypatch):
    monkeypatch.setattr(get_settings(), "port", 8438)
    monkeypatch.setattr(get_settings(), "text_only", True)
    engine = create_engine(
        "sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False}
    )
    Base.metadata.create_all(engine)

    def sessions():
        with Session(engine, expire_on_commit=False) as session:
            yield session

    store = workspace_catalog.Catalog(tmp_path, tmp_path / "cache")
    monkeypatch.setattr(workspace_catalog, "_instance", store)
    monkeypatch.setattr(workspace_catalog, "read", lambda _: {})
    monkeypatch.setattr(store, "local", lambda: [])
    monkeypatch.setattr(workspace_controls, "get_settings", lambda: SimpleNamespace(port=8438))
    prefs = Preferences().model_dump()
    prefs["ai"]["instructions"] = "保留店名"
    monkeypatch.setattr(workspace_catalog, "preferences", lambda: prefs)
    fake = FakeClient()
    monkeypatch.setattr(Program, "find", lambda name: Program(tmp_path / name, (0, 0, 0, 1)))
    monkeypatch.setattr(client_process, "invoke", fake.invoke)
    monkeypatch.setattr(
        responses, "chat", AsyncMock(side_effect=AssertionError("unexpected API dispatch"))
    )
    monkeypatch.setattr(
        responses, "complete", AsyncMock(side_effect=AssertionError("unexpected API dispatch"))
    )
    app = FastAPI()
    for router in (
        api.router,
        draft_assistant.router,
        workspace_controls.router,
        local_review.router,
        assistant_api.router,
    ):
        app.include_router(router)
    app.state.drafts = draft_assistant.Assistant(8438, None, configured=True)
    app.dependency_overrides[get_session] = sessions
    try:
        with (
            TestClient(
                app,
                base_url=ORIGIN,
                client=("127.0.0.1", 3888),
                headers={"Origin": ORIGIN, "X-Meethen-Draft": "1"},
            ) as browser,
            Session(engine) as db,
        ):
            mid = (
                browser.post(
                    "/api/v1/written-records",
                    json={
                        "title": "未選取的標題",
                        "passages": [
                            {"text": "未選取的機密"},
                            {"text": "只試辦兩店。", "speaker": "甲"},
                        ],
                    },
                )
                .raise_for_status()
                .json()["id"]
            )
            yield browser, db, fake, dict(meeting_id=mid, first=2, last=2, language="zh-TW")
    finally:
        store.close()
        engine.dispose()


def connect(browser, name):
    browser.post(CLIENTS + name, json={"enabled": True}).raise_for_status()
    assert browser.get(ROOT + "models").json() == []
    return next(
        item for item in browser.get(ROOT + "minutes-clients").json() if item["source"] == name
    )


def preview(browser, scope, option):
    return (
        browser.post(AI + "preview", json={**scope, "model": option["id"]})
        .raise_for_status()
        .json()
    )


def generate(browser, ticket):
    return browser.post(AI + "generate", json={"token": ticket["token"]})


@pytest.mark.parametrize("name", [CLAUDE, GOOGLE])
def test_only_approved_manual_range_and_explicit_save(desk, name):
    browser, _, fake, scope = desk
    assert browser.get(ROOT + "minutes-clients").json() == [] and not fake.probes
    option = connect(browser, name)
    assert option["remote"] and "manual_meeting" in option["capabilities"]
    with pytest.raises(SubscriptionError):
        draft_models.destination(browser.app.state.drafts, option["id"], None)
    with pytest.raises(HTTPException):
        workspace_catalog.resolve_model(option["id"], "llm")
    ticket = preview(browser, scope, option)
    assert ticket["subscription"]["email"] == option["email"]
    assert not fake.tasks
    content = generate(browser, ticket).raise_for_status().json()["content"]
    assert content["summary"]["citations"] == [ticket["sources"][0]["id"]]
    assert generate(browser, ticket).status_code == 409
    [(args, data)] = fake.tasks
    assert "只試辦" not in str(args)
    if name == GOOGLE:
        event = json.loads(data)
        assert event["event"] == "user" and data.count("\n") == 1
        data = event["message"]["content"]
        assert args[args.index("--model") + 1] == "gemini-4-neon-high"
        settings = json.loads(args[args.index("--settings") + 1])
        assert settings["useG1Credits"] is False and settings["toolPermission"] == "strict"
    else:
        assert "--no-session-persistence" in args and args[args.index("--tools") + 1] == ""
    assert "只試辦兩店。" in data and "甲" in data and "保留店名" in data
    assert "未選取" not in data and scope["meeting_id"] not in data and option["email"] not in data
    path = "/api/v1/meetings/" + scope["meeting_id"] + "/minutes"
    assert browser.get(path).json() is None
    browser.post(
        AI + "save", json={"token": ticket["token"], "content": content}
    ).raise_for_status()
    assert browser.get(path).json()["content"] == content


@pytest.mark.parametrize(
    "change",
    ["logout", "account", "models", "local", "disconnect", "reconnect", "settings", "during_probe"],
)
def test_invalidated_preview_cannot_send(desk, change):
    browser, db, fake, scope = desk
    name = GOOGLE if change in ("account", "models") else CLAUDE
    option = connect(browser, name)
    ticket = preview(browser, scope, option)

    def local():
        db.merge(Processing(meeting_id=scope["meeting_id"], options={"local_only": True}))
        db.commit()

    if change == "logout":
        fake.claude["loggedIn"] = False
    elif change == "account":
        fake.google = "Logged in as changed@gmail.com"
    elif change == "models":
        fake.models = "gemini-4-new"
    elif change == "local":
        local()
        assert (
            browser.post(AI + "preview", json={**scope, "model": option["id"]}).status_code == 403
        )
    elif change == "during_probe":
        fake.before_send = local
    elif change == "settings":
        workspace_catalog.preferences()["ai"]["instructions"] = "新偏好"
    else:
        update = {"enabled": change == "reconnect", "generation": option["generation"]}
        browser.post(CLIENTS + name, json=update).raise_for_status()
        assert browser.post(CLIENTS + name, json=update).status_code == 409
    assert generate(browser, ticket).status_code in (409, 403)
    assert not fake.tasks


@pytest.mark.parametrize("name", [CLAUDE, GOOGLE])
def test_account_switch_during_startup_prevents_stdin_write(desk, name):
    browser, _, fake, scope = desk
    ticket = preview(browser, scope, connect(browser, name))

    def switch():
        fake.claude["email"] = "second@example.test"
        fake.google = "Logged in as second@gmail.com"

    fake.before_send = switch
    assert generate(browser, ticket).json() == {"detail": "subscription_changed"}
    assert not fake.tasks


ASSIST = "/api/v1/assistant/"


def written(browser, text):
    return (
        browser.post(
            "/api/v1/written-records",
            json={"title": "合成紀錄", "passages": [{"text": text}], "meeting_date": "2024-06-10"},
        )
        .raise_for_status()
        .json()["id"]
    )


@pytest.mark.parametrize("name", [CLAUDE, GOOGLE])
def test_proofread_is_range_bound_and_text_only(desk, name):
    browser, db, fake, scope = desk
    option = connect(browser, name)
    mid = scope["meeting_id"]
    path = ROOT + "ai/proofread"
    original = review_results.transcript(db, mid)
    payload = dict(
        meeting_id=mid,
        first=2,
        last=2,
        version=original.version,
        model=option["id"],
        account_id=option["generation"],
        revision=0,
    )
    assert (
        browser.post(path, json=payload | dict(listen=True, audio_context=True)).status_code == 422
    )
    assert not fake.tasks
    fake.outputs = [
        dict(findings=[dict(number=1, quote="兩店", reason="核對單位", replacement="兩間")])
    ]
    response = browser.post(path, json=payload).raise_for_status()
    assert "核對單位" in response.text
    assert len(fake.tasks) == 1 and "只試辦兩店。" in fake.text()
    assert "未選取" not in fake.text() and "保留店名" not in fake.text()
    db.expire_all()
    assert review_results.transcript(db, mid).texts == original.texts


@pytest.mark.parametrize("name", [CLAUDE, GOOGLE])
def test_ask_and_follow_up_only_when_authorized(desk, name):
    browser, _, fake, scope = desk
    option = connect(browser, name)
    q = dict(meeting_id=scope["meeting_id"], model=option["id"], question="試辦")
    for changes in [
        dict(mode="index"),
        dict(mode="extend"),
        dict(intent="reminder"),
        dict(intent="note", notes=True),
    ]:
        assert browser.post(ASSIST + "preview", json=q | changes).status_code == 403
    assert not fake.tasks
    for i, answer in enumerate(["第一輪答覆", "第二輪答覆", "第三輪答覆"]):
        fake.outputs = [dict(answer=answer)]
        ticket = (
            browser.post(ASSIST + "preview", json=q | dict(history=i == 1))
            .raise_for_status()
            .json()
        )
        assert not ticket["tools"]
        reply = (
            browser.post(ASSIST + "run", json=dict(token=ticket["token"])).raise_for_status().json()
        )
        assert reply["answer"] == answer and reply["draft"] is None
        assert ("第一輪答覆" in fake.text()) is (i == 1)
        assert "第二輪答覆" not in fake.text()
        assert "只試辦兩店。" in fake.text() and "保留店名" in fake.text()
        assert "未選取的機密" not in fake.text()
    assert len(fake.tasks) == 3


@pytest.mark.parametrize("name", [CLAUDE, GOOGLE])
def test_search_consent_case_and_access_checked_before_both_sends(desk, name):
    browser, db, fake, scope = desk
    option = connect(browser, name)
    mid = scope["meeting_id"]
    old = written(browser, "蘭花分店九月開幕。")
    blocked = written(browser, "蘭花私人資料")
    written(browser, "蘭花案件外資料")
    db.add(CaseFolder(id="north", title="北區"))
    db.flush()
    for i, key in enumerate([mid, old, blocked]):
        db.add(CaseMeeting(case_id="north", meeting_id=key, position=i))
    db.merge(Processing(meeting_id=blocked, options={"local_only": True}))
    db.get(Meeting, old).summary = "蘭花未授權筆記"
    db.commit()
    q = dict(
        meeting_id=mid,
        model=option["id"],
        question="何時開幕？",
        scope="workspace",
        case_id="north",
    )

    def review():
        ticket = browser.post(ASSIST + "preview", json=q).raise_for_status().json()
        assert {r["id"] for r in ticket["sources"]} == {mid, old}
        assert ticket["excluded"] == 1
        return {"token": ticket["token"]}

    def send(ticket):
        return browser.post(ASSIST + "run", json=ticket | dict(confirm_workspace=True))

    ticket = review()
    assert browser.post(ASSIST + "run", json=ticket).status_code == 403
    assert send(ticket).status_code == 410
    assert not fake.tasks
    fake.outputs = [dict(terms=["蘭花"]), dict(answer="九月開幕。")]
    result = send(review()).raise_for_status().json()
    assert result["answer"] == "九月開幕。" and len(fake.tasks) == 2
    assert "何時開幕" in fake.text(0)
    for word in ("未選取", "蘭花", "保留店名", "合成紀錄"):
        assert word not in fake.text(0)
    assert "蘭花分店九月開幕。" in fake.text()
    for word in ("私人資料", "案件外資料", "未授權筆記", "未選取的機密", "只試辦", old):
        assert word not in fake.text()
    fake.outputs = [dict(terms=["蘭花"] * 7)]
    assert send(review()).status_code == 502 and len(fake.tasks) == 3

    def revoke():
        if len(fake.tasks) == 4:
            db.merge(Processing(meeting_id=old, options={"local_only": True}))
            db.commit()

    fake.outputs = [dict(terms=["蘭花"]), dict(answer="不應送出")]
    fake.before_send = revoke
    assert send(review()).status_code == 409
    assert len(fake.tasks) == 4 and "蘭花" not in fake.text()


@pytest.mark.parametrize("name", [CLAUDE, GOOGLE])
def test_selected_evidence_and_follow_up(desk, name):
    browser, _, fake, scope = desk
    option = connect(browser, name)
    sid = preview(browser, scope, option)["sources"][0]["id"]
    q = dict(
        meeting_ids=[scope["meeting_id"]],
        segment_ids=[sid],
        mode="reply",
        question="試辦",
        model=option["id"],
        language="zh-TW",
    )
    for i in range(2):
        ticket = browser.post(ROOT + "ai/preview", json=q).raise_for_status().json()
        fake.outputs = [
            dict(
                draft="建議先試兩店。",
                follow_up="",
                claims=[dict(text="兩店", kind="fact", citations=[1])],
            )
        ]
        packet = q | dict(token=ticket["token"], selected=[sid])
        result = browser.post(ROOT + "ai/generate", json=packet).raise_for_status().json()
        assert result["claims"][0]["citations"] == [sid]
        assert "只試辦兩店。" in fake.text() and "未選取" not in fake.text()
        assert ("建議先試兩店。" in fake.text()) == bool(i)
        q.update(previous=dict(question=q["question"], draft=result["draft"]), question="幾間？")


@pytest.mark.parametrize("name", [CLAUDE, GOOGLE])
def test_manual_comparison_uses_approved_quotes_only(desk, name):
    browser, _, fake, scope = desk
    option = connect(browser, name)
    old = written(browser, "原本試辦兩店，先等核准。")
    written(browser, "其他試辦兩店不能外送。")
    mid = scope["meeting_id"]
    targets = dict(first=2, last=2, case_id=None, meeting_ids=[old], language="zh-TW")
    data = (
        browser.post(f"/api/v1/meetings/{mid}/local-review/preview", json=targets)
        .raise_for_status()
        .json()
    )
    selected = [r["key"] for r in data["quotes"]]
    assert len(selected) == 2, data["quotes"]
    q = targets | dict(
        meeting_id=mid,
        digest=data["digest"],
        remote_digest=data.get("remote_digest"),
        selected=selected,
        allow_notes=False,
        allow_past=True,
        question="請比較",
        model=option["id"],
        history=[],
    )
    path = ROOT + "ai/comparison/"
    for i in range(2):
        ticket = browser.post(path + "preview", json=q).raise_for_status().json()
        fake.outputs = [dict(answer="兩次都是兩店。", citations=[1, 2], question="", suggestion="")]
        answer = (
            browser.post(path + "generate", json=q | dict(token=ticket["token"]))
            .raise_for_status()
            .json()
        )
        assert answer["citations"] == selected
        assert "只試辦兩店。" in fake.text() and "原本試辦兩店" in fake.text()
        assert "不能外送" not in fake.text() and "未選取的機密" not in fake.text()
        assert ("兩次都是兩店。" in fake.text()) == bool(i)
        turn = dict(
            token=ticket["token"],
            question=q["question"],
            answer=answer["answer"],
            clarification="",
            suggestion="",
        )
        q.update(question="有核准嗎？", history=[turn])


def test_rejected_clients_never_fall_back_or_leak_details(desk, monkeypatch):
    browser, _, fake, scope = desk
    action = CLIENTS + CLAUDE
    assert (
        browser.post(
            action, json={"enabled": True}, headers={"Origin": "https://other.invalid"}
        ).status_code
        == 403
    )
    assert browser.post(action, json={"enabled": True, "command": "secret"}).status_code == 422
    assert not fake.probes
    fake.claude["apiKeySource"] = "private credentials"
    assert browser.post(action, json={"enabled": True}).json() == {"detail": "client_login"}
    for fake.google in (
        "Logged out",
        "Not signed in as demo@gmail.com",
        "demo@gmail.com",
        "Sign in required: demo@gmail.com",
        "No active account. Last account: demo@gmail.com",
        "Unauthorized: demo@gmail.com",
        "Logged in as demo@gmail.com\nAccount expired",
        "Logged in as demo@work.example",
        "user@company.test",
        "a@gmail.com b@gmail.com",
        "Vertex a@gmail.com",
    ):
        assert browser.post(CLIENTS + GOOGLE, json={"enabled": True}).json() == {
            "detail": "client_login"
        }
    assert browser.get(ROOT + "minutes-clients").json() == []
    fake.google = "Logged in as demo@gmail.com"
    fake.models = "Unavailable: gemini-4-locked\nNo models. See help for example gemini-3-test"
    assert browser.post(CLIENTS + GOOGLE, json={"enabled": True}).json() == {
        "detail": "client_models"
    }
    fake.claude.pop("apiKeySource")
    option = connect(browser, CLAUDE)
    fake.fail = True
    assert generate(browser, preview(browser, scope, option)).json() == {"detail": "client_failed"}
    fake.fail = False
    fake.point["citations"] = [1]
    assert generate(browser, preview(browser, scope, option)).json() == {"detail": "invalid_draft"}
    monkeypatch.setattr(minutes_batches, "plan", lambda *_: [[], []])
    assert browser.post(AI + "preview", json={**scope, "model": option["id"]}).json() == {
        "detail": "minutes_range_too_large"
    }
    assert len(fake.tasks) == 2


def test_native_pipe_check_and_error_redaction(monkeypatch):
    program = Program(Path(sys.executable), (0, 0, 0, 1))
    monkeypatch.setenv("ANTHROPIC_API_KEY", "private")
    monkeypatch.setenv("GEMINI_API_KEY", "private")
    check = AsyncMock()
    script = "import os,sys;assert not os.getenv('ANTHROPIC_API_KEY') and not os.getenv('GEMINI_API_KEY');sys.stdout.buffer.write(sys.stdin.buffer.read())"

    async def run():
        data = "測試\n--model &|>".encode()
        assert (
            await client_process.invoke(program, ["-c", script], data=data, check=check)
            == data.decode()
        )
        check.assert_awaited_once()
        check.side_effect = HTTPException(409, "changed")
        with pytest.raises(HTTPException):
            await client_process.invoke(program, ["-c", script], data=data, check=check)
        with pytest.raises(ClientError, match=r"^client_failed$"):
            await client_process.invoke(program, ["-c", "import sys;sys.exit('private')"])
        with pytest.raises(TimeoutError):
            async with asyncio.timeout(0.25):
                await client_process.invoke(program, ["-c", "import time;time.sleep(60)"])

    asyncio.run(run())


def test_cancellation_stops_helpers_holding_the_output_pipe(tmp_path):
    program = Program(Path(sys.executable), (0, 0, 0, 1))
    ready = tmp_path / "ready"
    marker = tmp_path / "must-not-finish"
    helper = (
        "import pathlib, time;"
        f"pathlib.Path({str(ready)!r}).touch(); time.sleep(1);"
        f"pathlib.Path({str(marker)!r}).touch()"
    )
    parent = (
        "import subprocess, sys, time;"
        f"subprocess.Popen([sys.executable, '-c', {helper!r}]);time.sleep(5)"
    )

    async def run():
        task = asyncio.create_task(client_process.invoke(program, ["-c", parent]))
        try:
            async with asyncio.timeout(4):
                while not ready.exists():
                    if task.done():
                        await task
                    await asyncio.sleep(0.02)
        finally:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        await asyncio.sleep(1.1)
        assert not marker.exists()

    asyncio.run(run())
