"""Exercise local consent and evidence binding. No external network in this suite."""

import asyncio
import json
from contextlib import nullcontext
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from meethen import draft_subscription as provider
from meethen.ai import responses
from meethen.ai.agents.draft import InvalidDraft, decode
from meethen.ai.prompts.draft import quoted_data
from meethen.config import get_settings
from meethen.db import SessionLocal
from meethen.draft_assistant import Assistant, router
from meethen.main import app
from meethen.models import CaseFolder, CaseMeeting, Meeting, TranscriptSegment
from meethen.processing_tables import Processing
from meethen.subscription import DIRECT, RESOURCE, ChatGPTAccount, Installation, Profile

URL = "/api/v1/workspace/ai"
ORIGIN = "http://127.0.0.1:8438"
HEADERS = {"Origin": ORIGIN, "X-Meethen-Draft": "1"}
DATA = {
    "mode": "reply",
    "language": "zh-TW",
    "question": "晚間也交了嗎？",
}
RESULT = {
    "draft": "午間已交，晚間尚缺。",
    "follow_up": "請補晚間。",
    "claims": [
        {"text": "只交午間", "kind": "caution", "citations": [1]},
    ],
}


def local(account: ChatGPTAccount) -> FastAPI:
    instance = FastAPI()
    instance.state.drafts = Assistant(8438, account)
    instance.include_router(router)
    return instance


@pytest.fixture
def subscription(monkeypatch):
    account = ChatGPTAccount(get_settings().model_copy(update={"port": 8438}))
    store = Installation(
        active="plan",
        profiles={
            name: Profile(
                subject=name,
                email=name + "@example.test",
                access="synthetic",
                scopes=[DIRECT],
                expires=4102444800,
            )
            for name in ("plan", "other")
        },
    )
    monkeypatch.setattr(account, "_store", lambda *, create=False: nullcontext(store))
    remote = {"catalog": ["default"], "requests": [], "terminal": "completed"}

    def catalog(url, *, headers, **kwargs):
        assert url == RESOURCE + "/models"
        assert headers == {"Authorization": "Bearer synthetic"}
        return httpx.Response(
            200,
            request=httpx.Request("GET", url),
            json={
                "models": [
                    {"slug": model, "visibility": "list", **remote.get("metadata", {})}
                    for model in remote["catalog"]
                ]
            },
        )

    def infer(request):
        assert str(request.url) == RESOURCE + "/responses"
        assert request.headers["authorization"] == "Bearer synthetic"
        assert "openai-project" not in request.headers
        remote["requests"].append(json.loads(request.content))
        terminal = remote["terminal"]
        if isinstance(terminal, int):
            return httpx.Response(
                terminal,
                headers={"location": "https://unreviewed.example/"},
                json={"error": {"message": "private details"}},
            )
        if terminal == "timeout":
            raise httpx.ReadTimeout("private details")
        output = [{"type": "function_call"}] if terminal == "tool" else []
        result = RESULT if terminal != "invalid" else {"draft": "missing references"}
        events = [{"type": "response.output_text.delta", "delta": json.dumps(result)}]
        if terminal == "completed":
            msg = {
                "type": "message",
                "role": "assistant",
                "status": "completed",
                "content": [{"type": "output_text", "text": json.dumps(result)}],
            }
            events.insert(
                0,
                {
                    "type": "response.output_item.added",
                    "item": {**msg, "content": [], "status": "in_progress"},
                },
            )
            events.append({"type": "response.output_item.done", "item": msg})
            output = [msg]
        if terminal != "interrupted":
            kind = terminal if terminal in {"failed", "incomplete"} else "completed"
            events.append(
                {"type": "response." + kind, "response": {"output": output, "error": None}}
            )
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="".join("data: " + json.dumps(e) + "\n\n" for e in events),
        )

    monkeypatch.setattr(httpx, "get", catalog)
    monkeypatch.setattr(
        responses,
        "DefaultAsyncHttpxClient",
        lambda **kw: httpx.AsyncClient(**kw, transport=httpx.MockTransport(infer), trust_env=False),
    )
    return account, store, remote


@pytest.fixture
def client(subscription):
    with TestClient(app) as setup:
        data = {
            "title": f"Secret title {uuid4()}",
            "meeting_date": "2026-11-01",
            "passages": [
                {"speaker": "Secret actor", "text": "只交午間，晚間尚缺。"},
                {"text": "Unselected other passage"},
            ],
        }
        mid = setup.post("/api/v1/written-records", json=data).json()["id"]
        rows = setup.get(f"/api/v1/meetings/{mid}/transcript").json()
        with TestClient(
            local(subscription[0]), base_url=ORIGIN, client=("127.0.0.1", 3888), headers=HEADERS
        ) as browser:
            yield browser, [row["id"] for row in rows]


def reviewed(client):
    browser, ids = client
    data = {**DATA, "segment_ids": ids}
    request = browser.post(URL + "/preview", json=data)
    assert request.status_code == 200
    assert request.headers["cache-control"] == "no-store"
    assert [r["id"] for r in request.json()["sources"]] == ids
    return {**data, "token": request.json()["token"], "selected": ids[:1]}


@pytest.mark.parametrize("effort", ["xhigh", "max", "high", "auto", "changed"])
def test_subscription_catalog_controls_review_and_dispatch(
    client, monkeypatch, subscription, effort
):
    from meethen import chatgpt_account, workspace_catalog
    from meethen.workspace_preferences import Preferences

    browser, _ = client
    account, _, remote = subscription
    remote["metadata"] = {
        "supported_reasoning_levels": [
            {"effort": "xhigh", "description": "hidden"},
            {"effort": "max"},
            "max",
            "invalid",
            "off",
            None,
        ]
    }
    (option,) = chatgpt_account.account_models(account)
    assert option.thinking == ["xhigh", "max"]
    assert "levels" not in option.model_dump() and "hidden" not in option.model_dump_json()
    requested = "max" if effort == "changed" else effort
    settings = Preferences.model_validate({"ai": {"reasoning": requested}})
    monkeypatch.setattr(workspace_catalog, "preferences", settings.model_dump)
    monkeypatch.setattr(workspace_catalog, "record_use", lambda model: None)
    browser.app.state.drafts = Assistant(8438, account, configured=True)
    approved = reviewed(client)
    if effort == "changed":
        remote["metadata"]["supported_reasoning_levels"] = []
    reply = browser.post(URL + "/generate", json=approved)
    if effort == "changed":
        assert reply.status_code == 409 and not remote["requests"]
        return
    assert reply.status_code == 200
    (request,) = remote["requests"]
    if effort in ("high", "auto"):
        assert "reasoning" not in request
    else:
        assert request["reasoning"] == {"effort": effort}


@pytest.mark.parametrize("change", ["settings", "provider", "none", "subscription", "favorites"])
def test_workspace_model_and_style_are_bound_to_one_preview(
    client, monkeypatch, subscription, change
):
    from meethen import workspace_catalog as catalog
    from meethen.workspace_preferences import Preferences

    browser, ids = client
    account, _, remote = subscription
    model = "default" if change == "subscription" else "demo:gpt-5"
    settings = Preferences.model_validate(
        {
            "revision": 3,
            "llm": "" if change == "subscription" else model,
            "ai": {
                "language": "ja",
                "instructions": "保留限制",
                "template": "核對",
                "reasoning": "low",
            },
            "glossary": [{"name": "午間", "note": "正午"}],
            "templates": [
                {"name": "核對", "sections": ["待補"]},
                {"name": "未選範本", "sections": []},
            ],
        }
    ).model_dump()
    profile = {
        "source": "openai",
        "url": RESOURCE,
        "name": "Demo",
        "generation": "first",
        "credential": "demo-reference",
        "enabled": True,
        "models": {"gpt-5": "llm"},
    }
    uses, leases = [], []
    monkeypatch.setattr(catalog, "read", lambda _: {"demo": profile})
    monkeypatch.setattr(catalog, "preferences", lambda: settings)
    monkeypatch.setattr(catalog, "record_use", uses.append)
    monkeypatch.setattr(catalog.credentials, "get", lambda ref: leases.append(ref) or "synthetic")
    browser.app.state.drafts = Assistant(
        8438, account if change == "subscription" else None, configured=True
    )
    data = {**DATA, "segment_ids": ids, "model": model}
    preview = browser.post(URL + "/preview", json=data).raise_for_status().json()
    target = preview["subscription"]
    assert target["model"] == model and target["revision"] == 3
    assert target["host"] == "api.openai.com" and target["remote"]
    assert "synthetic" not in str(preview) and RESOURCE not in str(preview)
    assert not leases and not remote["requests"]
    if change == "provider":
        profile["generation"] = "changed"
    if change == "settings":
        settings["revision"] += 1
        settings["ai"]["instructions"] = "新的外送指示"
    if change == "favorites":
        settings["revision"] += 1
        settings["favorites"] = [model]
        settings["templates"][1]["instructions"] = "不會附上的指示"
    approved = {**data, "token": preview["token"], "selected": ids[:1]}
    reply = browser.post(
        URL + "/generate",
        json=approved,
        headers={"accept": "application/x-ndjson", "x-meethen-phases": "1"},
    )
    if change in ("provider", "settings"):
        assert reply.status_code == 409
        assert not remote["requests"] and not leases and not uses
        return
    assert reply.status_code == 200
    events = [json.loads(line) for line in reply.text.splitlines()]
    assert [e["type"] for e in events] == ["text", "checking", "result"]
    assert events[0]["text"] == RESULT["draft"]
    assert events[-1]["value"]["claims"][0]["citations"] == ids[:1]
    (request,) = remote["requests"]
    assert "只交午間" in request["input"][0]["content"] and "Unselected" not in str(request)
    assert all(s in request["instructions"] for s in ("Japanese", "保留限制", "正午", "待補"))
    assert "未選範本" not in str(request) and "demo-reference" not in str(request)
    settings["ai"]["instructions"] = "只影響下次生成"
    settings["revision"] += 1
    assert browser.post(URL + "/check", json=approved).status_code == 204
    if change == "subscription":
        assert "reasoning" not in request and not leases
        assert uses == [model]
    else:
        assert request["model"] == "gpt-5" and request["reasoning"] == {"effort": "low"}
        assert leases == ["demo-reference"] and uses == [model]
        profile["generation"] = "changed"
        assert browser.post(URL + "/check", json=approved).status_code == 409


def test_reverting_prompt_requires_new_confirmation(client, monkeypatch):
    from meethen.ai.prompts import draft

    browser, ids = client
    payload = reviewed(client)
    state = browser.app.state.drafts
    assert state.revision == "v2"
    state.revision = "v1"
    assert browser.post(URL + "/generate", json=payload).status_code == 409
    response = browser.post(URL + "/preview", json={**DATA, "segment_ids": ids}).json()
    assert response["prompt_version"] == "v1"
    assert response["prompt_digest"] == draft.spec("reply", "zh-TW", "v1").digest
    monkeypatch.setitem(draft.TASKS, "reply", "Changed task text")
    assert (
        browser.post(URL + "/generate", json={**payload, "token": response["token"]}).status_code
        == 409
    )


def test_closed_by_default_and_only_same_origin(client):
    with TestClient(app) as regular:
        assert regular.post(URL + "/preview", headers=HEADERS, json=DATA).status_code in (404, 405)
    browser, _ = client
    for header in (
        {"Origin": "http://127.0.0.1:5173"},
        {"Host": "proxy.example"},
        {"Sec-Fetch-Site": "cross-site"},
        {"X-Meethen-Draft": ""},
        {"Content-Type": "text/plain"},
    ):
        assert browser.post(URL + "/preview", headers=header, json=DATA).status_code == 403
    with TestClient(
        local(browser.app.state.drafts.account), base_url=ORIGIN, headers=HEADERS
    ) as remote:
        assert remote.post(URL + "/preview", json=DATA).status_code == 403


def test_draft_preview_is_bound_to_the_question_and_scope(client, monkeypatch):
    browser, ids = client
    calls = []

    async def fake(token, model, template, question, rows, previous=None):
        assert previous is None
        calls.append(quoted_data(question, rows))
        return decode(json.dumps(RESULT), [r.id for r in rows])

    monkeypatch.setattr(provider, "generate", fake)
    payload = reviewed(client)
    assert browser.post(URL + "/check", json=payload).status_code == 409
    for change in (
        {"case_id": "new"},
        {"meeting_ids": ["other"]},
        {"segment_ids": ids[::-1]},
        {"selected": ids[:1] * 2},
        {"selected": ["outside"]},
        {"language": "en"},
        {"mode": "check"},
        {"question": "全店已驗收？"},
    ):
        response = browser.post(URL + "/generate", json={**payload, **change})
        assert response.status_code == 409
    assert not calls
    result = browser.post(URL + "/generate", json=payload)
    assert result.status_code == 200
    assert result.json()["claims"][0]["citations"] == ids[:1]
    assert browser.post(URL + "/check", json=payload).status_code == 204
    assert browser.post(URL + "/check", json={**payload, "selected": ids}).status_code == 409
    assert browser.post(URL + "/generate", json=payload).status_code == 409
    assert len(calls) == 1
    prompt = calls[0]
    assert "2026-11-01" in prompt and "只交午間" in prompt
    assert all(x not in prompt for x in (*ids, "Secret title", "Secret actor", "Unselected other"))


def change(segment_id):
    with SessionLocal() as session:
        row = session.get(TranscriptSegment, segment_id)
        row.text += " 來源已更正"
        session.commit()


@pytest.mark.parametrize("when", ["before", "during", "after"])
def test_mutated_source_is_blocked_before_during_and_after(client, monkeypatch, when):
    browser, ids = client
    payload = reviewed(client)

    async def fake(token, model, template, question, rows, previous=None):
        assert previous is None
        assert when != "before"
        if when == "during":
            change(ids[0])
        return decode(json.dumps(RESULT), ids)

    monkeypatch.setattr(provider, "generate", fake)
    if when == "before":
        change(ids[0])
    generated = browser.post(URL + "/generate", json=payload)
    if when == "after":
        assert generated.status_code == 200
        change(ids[0])
    else:
        assert generated.status_code == 409
    assert browser.post(URL + "/check", json=payload).status_code == 409


def test_expired_busy_and_failed_send_are_not_silently_retried(client, monkeypatch):
    browser, _ = client
    payload = reviewed(client)
    state = browser.app.state.drafts
    state.busy = True
    assert browser.post(URL + "/generate", json=payload).status_code == 429
    state.busy = False
    state.reviews[payload["token"]].expires = 0
    assert browser.post(URL + "/generate", json=payload).status_code == 410
    payload = reviewed(client)

    async def fail(*args):
        raise HTTPException(504, "draft_timeout")

    monkeypatch.setattr(provider, "generate", fail)
    assert browser.post(URL + "/generate", json=payload).status_code == 504
    assert not state.busy
    assert browser.post(URL + "/generate", json=payload).status_code == 409


@pytest.mark.parametrize("refs", [[], [0], [2], [-1], [True], ["1"]])
def test_out_of_scope_or_missing_citations_fail_closed(refs):
    raw = {**RESULT, "claims": [{**RESULT["claims"][0], "citations": refs}]}
    with pytest.raises(InvalidDraft):
        decode(json.dumps(raw), ["only"])


@pytest.mark.parametrize("event", ["source", "cancel", "expired"])
def test_recheck_after_login_before_sending(client, monkeypatch, event):
    from fastapi import Request

    browser, ids = client
    payload = reviewed(client)
    ready = False

    def login(account, binding):
        nonlocal ready
        ready = True
        if event == "expired":
            browser.app.state.drafts.reviews[payload["token"]].expires = 0
        if event == "source":
            change(ids[0])
        return "synthetic", "default"

    async def disconnected(request):
        return ready and event == "cancel"

    monkeypatch.setattr(provider, "prepare", login)
    monkeypatch.setattr(Request, "is_disconnected", disconnected)
    response = browser.post(URL + "/generate", json=payload)
    assert response.status_code == {"source": 409, "cancel": 499, "expired": 410}[event]
    assert not browser.app.state.drafts.busy


def test_large_local_scope_and_empty_selection_keep_original_source_checks(client, monkeypatch):
    browser, ids = client
    with SessionLocal.begin() as db:
        mid = db.get(TranscriptSegment, ids[0]).meeting_id
        folder = CaseFolder(title="Private")
        db.add(folder)
        db.flush()
        case_id = folder.id
        db.add(CaseMeeting(case_id=case_id, meeting_id=mid, position=0))
    meeting_ids = [str(uuid4()) for _ in range(1200)]
    data = DATA | dict(case_id=case_id, segment_ids=ids)
    path = URL + "/preview"
    assert browser.post(path, json=data | dict(meeting_ids=meeting_ids)).status_code == 409
    assert browser.post(path, json=data | dict(meeting_ids=[])).status_code == 409
    assert browser.post(path, json=DATA | dict(meeting_ids=[])).json()["detail"] == "no_sources"
    for selection in ([mid], [*meeting_ids, mid]):
        body = data | dict(meeting_ids=selection)
        review = browser.post(path, json=body).raise_for_status().json()
        assert [row["id"] for row in review["sources"]] == ids
    assert browser.post(path, json=body | dict(question="?" * 501)).status_code == 422
    assert browser.post(path, json=body | dict(segment_ids=meeting_ids[:13])).status_code == 422
    assert browser.post(path, json=body | dict(meeting_ids=meeting_ids * 10)).status_code == 413
    packet = body | dict(token=review["token"], selected=ids[:1])
    assert browser.post(URL + "/generate", json=packet | dict(meeting_ids=[])).status_code == 409

    async def fake(token, model, template, question, rows, previous=None):
        assert [row.id for row in rows] == ids[:1]
        assert mid not in quoted_data(question, rows)
        return decode(json.dumps(RESULT), ids[:1])

    monkeypatch.setattr(provider, "generate", fake)
    browser.post(URL + "/generate", json=packet).raise_for_status()
    browser.post(URL + "/check", json=packet).raise_for_status()
    with SessionLocal.begin() as db:
        db.delete(db.get(CaseMeeting, (case_id, mid)))
    assert browser.post(URL + "/check", json=packet).status_code == 409
    assert browser.post(path, json=data | dict(meeting_ids=[])).status_code == 409
    assert browser.post(path, json=data | dict(meeting_ids=[], case_id=None)).status_code == 409
    browser.post(path, json=data | dict(case_id=None)).raise_for_status()


def test_selected_meeting_preference_and_policy_are_rechecked(client, subscription):
    browser, ids = client
    _, _, remote = subscription
    remote["catalog"] = ["default", "other"]
    with SessionLocal.begin() as db:
        mid = db.get(TranscriptSegment, ids[0]).meeting_id
        blocked = Meeting(id="private", status="ready", title="Hidden title")
        blocked.segments.append(
            TranscriptSegment(id="hidden", sequence=0, start_ms=0, end_ms=1, text="晚間 Secret")
        )
        db.add(blocked)
        db.flush()
        db.merge(Processing(meeting_id=mid, options={"model": "other"}))
        db.add(Processing(meeting_id=blocked.id, options={"local_only": True}))
    path = URL + "/preview"
    data = DATA | dict(meeting_ids=[mid, "private"], segment_ids=ids)
    single = browser.post(path, json=data).raise_for_status().json()
    assert single["subscription"]["model"] == "other"
    data["segment_ids"] = [ids[0], "hidden"]
    mixed = browser.post(path, json=data).raise_for_status().json()
    assert mixed["subscription"]["model"] == "default"
    assert mixed["meetings"] == mixed["excluded"] == 1
    assert [row["id"] for row in mixed["sources"]] == ids[:1]
    assert "Hidden title" not in str(mixed) and "Secret" not in str(mixed["sources"][0]["text"])
    blocked_request = browser.post(path, json=data | dict(segment_ids=["hidden"]))
    assert blocked_request.json()["detail"] == "local_model_required"
    with SessionLocal.begin() as db:
        db.get(Processing, mid).options = {"local_only": True}
    approve = data | dict(token=mixed["token"], selected=ids[:1])
    assert browser.post(URL + "/generate", json=approve).status_code == 403
    assert not remote["requests"]


@pytest.mark.parametrize("workspace", [False, True])
def test_follow_up_binds_original_exchange_and_selected_model(
    client, subscription, monkeypatch, workspace
):
    from meethen import workspace_catalog
    from meethen.workspace_preferences import Preferences

    browser, ids = client
    _, _, remote = subscription
    remote["catalog"] = ["default", "other"]
    if workspace:
        browser.app.state.drafts.configured = True
        remote["metadata"] = {"supported_reasoning_levels": ["low", "xhigh"]}
        monkeypatch.setattr(workspace_catalog, "preferences", Preferences().model_dump)
        monkeypatch.setattr(workspace_catalog, "record_use", lambda model: None)
    previous = {"question": DATA["question"], "draft": RESULT["draft"]}
    first = DATA | dict(segment_ids=ids, model="other")
    if workspace:
        first["reasoning"] = "low"
    ticket = browser.post(URL + "/preview", json=first).raise_for_status().json()
    browser.post(
        URL + "/generate", json=first | dict(token=ticket["token"], selected=ids[:1])
    ).raise_for_status()
    if workspace:
        assert remote["requests"][0]["reasoning"] == {"effort": "low"}
    remote["requests"].clear()
    data = {
        **DATA,
        "segment_ids": ids[:1],
        "question": "那還缺什麼？",
        "previous": previous,
        "model": "other",
    }
    if workspace:
        data["reasoning"] = "xhigh"
        assert browser.post(URL + "/preview", json=data | dict(model="default")).status_code == 409
    assert browser.post(URL + "/preview", json=data | dict(segment_ids=ids)).status_code == 409
    snapshot = browser.post(URL + "/preview", json=data).raise_for_status().json()
    assert snapshot["subscription"]["model"] == "other"
    ask = {**data, "token": snapshot["token"], "selected": ids[:1]}
    for delta in (
        {"previous": None},
        {"model": "default"},
        {"reasoning": "auto"},
        {"previous": {**previous, "draft": "修改"}},
    ):
        assert browser.post(URL + "/generate", json={**ask, **delta}).status_code == 409
    assert remote["requests"] == []
    assert browser.post(URL + "/generate", json=ask).status_code == 200
    assert browser.post(URL + "/check", json=ask).status_code == 204
    (sent,) = remote["requests"]
    assert sent["model"] == "other"
    if workspace:
        assert sent["reasoning"] == {"effort": "xhigh"}
    body = json.loads(sent["input"][0]["content"])
    assert body["previous"] == previous and body["question"] == data["question"]
    assert len(body["records"]) == 1 and "Unselected" not in str(sent)


def test_only_reviewed_data_goes_to_subscription(client, subscription, monkeypatch):
    browser, ids = client
    _, _, remote = subscription
    monkeypatch.setenv("OPENAI_API_KEY", "excluded")
    monkeypatch.setenv("OPENAI_BASE_URL", "http://127.0.0.1:1/disabled/")
    monkeypatch.setenv("OPENAI_CUSTOM_HEADERS", "Authorization: Bearer excluded")
    monkeypatch.setenv("OPENAI_PROJECT_ID", "excluded")
    preview = browser.post(URL + "/preview", json={**DATA, "segment_ids": ids}).json()
    assert preview["subscription"] == {
        "account_id": "plan",
        "email": "plan@example.test",
        "model": "default",
        "model_name": "default",
    }
    assert remote["requests"] == []
    payload = reviewed(client)
    assert browser.post(URL + "/generate", json=payload).status_code == 200
    assert browser.post(URL + "/check", json=payload).status_code == 204
    (request,) = remote["requests"]
    assert request["model"] == "default" and request["stream"] and request["store"] is False
    assert "tools" not in request and request["text"]["format"]["strict"]
    assert request["input"][0]["role"] == "user"
    assert json.loads(request["input"][0]["content"]) == {
        "question": DATA["question"],
        "records": [{"number": 1, "text": "只交午間，晚間尚缺。", "date": "2026-11-01"}],
    }
    raw = json.dumps(request, ensure_ascii=False)
    assert all(
        x not in raw
        for x in (
            *ids,
            "Secret title",
            "Secret actor",
            "Unselected other",
            "excluded",
            "plan@example.test",
        )
    )


@pytest.mark.parametrize(
    ("event", "status"),
    [
        (401, 401),
        (403, 401),
        (429, 429),
        (307, 502),
        ("timeout", 504),
        ("invalid", 502),
        ("tool", 502),
        ("failed", 502),
        ("interrupted", 502),
        ("incomplete", 502),
    ],
)
def test_never_retry_or_use_failed_responses(client, subscription, event, status):
    browser, _ = client
    remote = subscription[2]
    remote["terminal"] = event
    payload = reviewed(client)
    result = browser.post(URL + "/generate", json=payload)
    assert result.status_code == status and "private details" not in result.text
    assert browser.post(URL + "/generate", json=payload).status_code == 409
    assert browser.post(URL + "/check", json=payload).status_code == 409
    assert len(remote["requests"]) == 1


@pytest.mark.parametrize(
    "event", ["switch", "same-login", "pending", "logout", "model", "during", "after"]
)
def test_binding_cannot_be_reused_after_account_or_model_change(
    client, subscription, monkeypatch, event
):
    browser, _ = client
    account, store, remote = subscription
    payload = reviewed(client)
    if event == "switch":
        store.active = "other"
    if event in {"same-login", "pending"}:
        account.login("plan")
        if event == "same-login":
            account.cancel()
    if event == "logout":
        account.logout()
    if event == "model":
        remote["catalog"] = ["other-model"]
    if event == "during":
        send = provider.generate

        async def switched(*args):
            result = await send(*args)
            store.active = "other"
            return result

        monkeypatch.setattr(provider, "generate", switched)
    result = browser.post(URL + "/generate", json=payload)
    if event == "after":
        assert result.status_code == 200
        account.logout()
    else:
        assert result.status_code == 409 and result.json()["detail"] == "subscription_changed"
    assert browser.post(URL + "/check", json=payload).status_code == 409
    assert len(remote["requests"]) == int(event in {"during", "after"})


@pytest.mark.parametrize("unavailable", ["disconnected", "no-model"])
def test_still_preview_locally_without_an_account_or_model(client, subscription, unavailable):
    browser, ids = client
    account, store, remote = subscription
    if unavailable == "disconnected":
        account.logout()
    else:
        remote["catalog"] = []
    preview = browser.post(URL + "/preview", json={**DATA, "segment_ids": ids}).json()
    assert preview["subscription"] is None
    assert preview["subscription_error"] == (
        "models_unavailable" if unavailable == "no-model" else None
    )
    payload = reviewed(client)
    store.active = "other"
    remote["catalog"] = ["default"]
    assert browser.post(URL + "/generate", json=payload).status_code == 409
    assert not remote["requests"]


def test_cancel_closes_in_flight_stream_and_does_not_authorize_use(
    client, subscription, monkeypatch
):
    from fastapi import Request

    browser, _ = client
    payload = reviewed(client)
    running = closed = False

    class Stream(httpx.AsyncByteStream):
        async def __aiter__(self):
            nonlocal running
            running = True
            await asyncio.sleep(5)
            yield b""

        async def aclose(self):
            nonlocal closed
            closed = True

    async def interrupted(request):
        return running

    monkeypatch.setattr(Request, "is_disconnected", interrupted)
    monkeypatch.setattr(
        responses,
        "DefaultAsyncHttpxClient",
        lambda **kw: httpx.AsyncClient(
            **kw,
            transport=httpx.MockTransport(
                lambda request: httpx.Response(
                    200, headers={"content-type": "text/event-stream"}, stream=Stream()
                )
            ),
        ),
    )
    assert browser.post(URL + "/generate", json=payload).status_code == 499
    assert closed and not browser.app.state.drafts.busy
    assert browser.post(URL + "/check", json=payload).status_code == 409
