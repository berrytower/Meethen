"""End-to-end consent and continuity on a disposable store with a fake subscription."""

import asyncio
import hashlib
import json
from datetime import date
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from meethen import draft_assistant, local_review
from meethen.ai import live_text, responses
from meethen.config import get_settings
from meethen.db import get_session
from meethen.models import (
    CaseFolder,
    CaseMeeting,
    Meeting,
    MeetingMinutes,
    TranscriptSegment,
    WrittenRecord,
)
from meethen.processing_tables import Processing
from meethen.subscription import AnalysisModel, Authorization, ChatGPTAccount
from meethen.table_registry import Base
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

ROOT = "/api/v1/meetings/today/local-review"
AI = "/api/v1/workspace/ai/comparison/"
ORIGIN = "http://127.0.0.1:8438"
SCOPE = dict(first=41, last=42, case_id="north", meeting_ids=[], language="zh-TW")
TODAY = "業務提議把試辦擴大到全台門市。"
END = "主持人請業務先補成本估算，今天沒有表決。"
EARLIER = "這次同意板橋與新店兩家門市試辦。"
NOTE = "全台門市試辦已核准。"
REPLY = dict(
    answer="擴大試辦未表決。",
    citations=[1],
    question="還有其他決議嗎？",
    suggestion="擴大範圍待定。",
)


@pytest.fixture
def desk(tmp_path, monkeypatch):
    monkeypatch.setattr(get_settings(), "port", 8438)
    monkeypatch.setattr(get_settings(), "text_only", True)
    engine = create_engine(f"sqlite:///{tmp_path / 'review.db'}")
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        for key, rows in (
            ("today", ["PRIVATE"] * 40 + [TODAY, END] + ["PRIVATE"] * 57),
            ("old", [EARLIER]),
            ("other", ["PRIVATE 全台門市試辦已核准。"]),
        ):
            meeting = Meeting(
                id=key, title=f"Internal {key}", speaker_mode="written", status="ready"
            )
            meeting.summary = NOTE if key == "today" else "PRIVATE"
            for i, text in enumerate(rows):
                meeting.segments.append(
                    TranscriptSegment(id=f"{key}-{i}", sequence=i, start_ms=0, end_ms=1, text=text)
                )
            session.add(meeting)
        for case_id, mid in [("north", "old"), ("south", "other")]:
            session.add(CaseFolder(id=case_id, title=case_id))
            session.flush()
            session.add(CaseMeeting(case_id=case_id, meeting_id="today", position=0))
            session.add(CaseMeeting(case_id=case_id, meeting_id=mid, position=1))
        session.commit()

    def sessions():
        with Session(engine, expire_on_commit=False) as session:
            yield session

    account = Mock(spec=ChatGPTAccount)
    account.authorization.return_value = Authorization("demo", "session-1", "user@example.test")
    account.catalog.return_value = (
        "demo",
        [AnalysisModel(id="model", name="Test", is_default=True)],
    )
    account.bearer.return_value = ("demo", "synthetic")
    send = AsyncMock(return_value=json.dumps(REPLY))
    monkeypatch.setattr(responses, "complete", send)
    app = FastAPI()
    app.include_router(local_review.router)
    app.include_router(draft_assistant.router)
    app.state.drafts = draft_assistant.Assistant(8438, account)
    app.dependency_overrides[get_session] = sessions
    try:
        with (
            TestClient(
                app,
                base_url=ORIGIN,
                client=("127.0.0.1", 3888),
                headers={"Origin": ORIGIN, "X-Meethen-Draft": "1"},
            ) as client,
            Session(engine) as db,
        ):
            yield client, db, send
    finally:
        engine.dispose()


def view(client, **changes):
    response = client.post(ROOT + "/preview", json=SCOPE | changes).raise_for_status()
    assert response.headers["cache-control"] == "no-store"
    return response.json()


def question(client, texts=(TODAY,)):
    data = view(client)
    index = {q["text"]: q["key"] for q in data["quotes"]}
    return SCOPE | dict(
        digest=data["digest"],
        remote_digest=data.get("remote_digest"),
        meeting_id="today",
        selected=[index[t] for t in texts],
        allow_notes=NOTE in texts,
        allow_past=EARLIER in texts,
        question="請幫我改寫",
        history=[],
        model="model",
    )


def preview(client, payload):
    response = client.post(AI + "preview", json=payload).raise_for_status().json()
    assert [row["key"] for row in response["sources"]] == payload["selected"]
    return payload | {"token": response["token"]}


STREAM = {"Accept": "application/x-ndjson"}


def test_first_line_reaches_client_before_model_completion(desk):
    client, _, provider = desk
    payload = preview(client, question(client))
    path = AI + "generate"
    body = json.dumps(payload).encode()
    scope = dict(
        type="http",
        method="POST",
        path=path,
        query_string=b"",
        scheme="http",
        root_path="",
        http_version="1.1",
        client=("127.0.0.1", 3888),
        server=("127.0.0.1", 8438),
        headers=[
            (b"host", b"127.0.0.1:8438"),
            (b"origin", ORIGIN.encode()),
            (b"x-meethen-draft", b"1"),
            (b"content-type", b"application/json"),
            (b"content-length", str(len(body)).encode()),
            (b"accept", b"application/x-ndjson"),
        ],
    )

    async def run():
        first = asyncio.Event()
        messages = []
        read = False

        async def generate(*args, **kwargs):
            feed = live_text.for_response(kwargs["name"])
            await feed('{"answer":"擴大試辦')
            # Only the HTTP consumer can release the rest of the fake reply.
            await asyncio.wait_for(first.wait(), timeout=2)
            await feed('未表決。"')
            return json.dumps(REPLY)

        async def receive():
            nonlocal read
            if read:
                await asyncio.Event().wait()
            read = True
            return {"type": "http.request", "body": body, "more_body": False}

        async def send(message):
            if message["type"] == "http.response.start":
                assert message["status"] == 200
                assert dict(message["headers"])[b"cache-control"] == b"no-store"
            elif message.get("body"):
                messages.append(json.loads(message["body"]))
                if len(messages) == 1:
                    assert message["more_body"]
                    assert messages[0] == dict(
                        type="text", field="answer", index=0, text="擴大試辦"
                    )
                    first.set()

        provider.side_effect = generate
        await client.app(scope, receive, send)
        assert [m["type"] for m in messages] == ["text", "text", "result"]
        assert messages[-1]["value"] == REPLY | dict(citations=payload["selected"])

    asyncio.run(run())
    provider.assert_awaited_once()
    assert not client.app.state.drafts.busy
    assert client.post(path, json=payload, headers=STREAM).status_code == 409


@pytest.mark.parametrize("reason", ["invalid", "case", "account", "failure"])
def test_partial_answer_never_becomes_an_approved_turn_on_failure(desk, reason):
    client, db, provider = desk
    payload = preview(client, question(client, (TODAY, EARLIER)))
    state = client.app.state.drafts

    async def generate(*args, **kwargs):
        feed = live_text.for_response(kwargs["name"])
        await feed('{"answer":"尚待確認')
        if reason == "invalid":
            return json.dumps(REPLY | dict(citations=[9]))
        if reason == "failure":
            raise responses.IncompleteResponse("Private upstream message")
        if reason == "account":
            state.account.authorization.return_value = None
        else:
            db.delete(db.get(CaseMeeting, ("north", "old")))
            db.commit()
        await feed('REVOKED"')
        return json.dumps(REPLY)

    provider.side_effect = generate
    response = client.post(AI + "generate", headers=STREAM, json=payload)
    events = [json.loads(line) for line in response.iter_lines()]
    assert [e["type"] for e in events] == ["text", "error"]
    assert events[-1]["status"] == (409 if reason in {"case", "account"} else 502)
    assert "Private" not in response.text and "REVOKED" not in response.text
    ticket = state.comparisons[payload["token"]]
    assert ticket.used and ticket.turn is None and ticket.result is None and not state.busy
    provider.assert_awaited_once()


def test_local_only_or_manual_scope_never_widens_to_other_meetings(desk):
    client, _, send = desk
    options = client.get(ROOT, params={"case_id": "north"}).raise_for_status()
    assert options.json() == dict(cases=[dict(id="north", title="north")], meetings=[])
    local = view(client, case_id=None)
    assert local["visible_meeting_ids"] == ["today"]
    assert {row["meeting_id"] for row in local["quotes"]} == {"today"}
    for data in [view(client), view(client, case_id=None, meeting_ids=["old"])]:
        assert "PRIVATE" not in str(data)
        assert {row["text"] for row in data["quotes"]} == {TODAY, END, NOTE, EARLIER}
    assert (
        client.post(ROOT + "/preview", json=SCOPE | dict(meeting_ids=["other"])).status_code == 422
    )
    assert client.post(ROOT + "/preview", json=SCOPE | dict(case_id="gone")).status_code == 409
    assert (
        client.post(
            ROOT + "/preview", json=SCOPE, headers={"Origin": "https://unrelated.test"}
        ).status_code
        == 403
    )
    send.assert_not_called()


def test_local_read_and_remote_pair_have_distinct_verified_sources(desk):
    client, db, send = desk
    packet = preview(client, question(client, (TODAY, EARLIER)))
    db.add(Processing(meeting_id="old", options={"local_only": True}))
    db.commit()
    stale = client.post(AI + "generate", json=packet)
    assert stale.json()["detail"] == "incomplete_comparison"
    pair = question(client, (TODAY, EARLIER))
    assert pair["remote_digest"] and pair["remote_digest"] != pair["digest"]
    assert client.post(AI + "preview", json=pair).json()["detail"] == "incomplete_comparison"
    send.assert_not_called()
    single = preview(client, question(client))
    client.post(AI + "generate", json=single).raise_for_status()
    assert TODAY in send.await_args.kwargs["data"] and EARLIER not in send.await_args.kwargs["data"]


def test_comparison_is_read_only_and_rechecks_case_access(desk):
    client, db, send = desk
    assert {"version", "saved"}.isdisjoint(view(client))
    assert client.post(ROOT + "/save", json=SCOPE).status_code == 404
    assert client.post(ROOT + "/preview", json=SCOPE | dict(version=1)).status_code == 422
    assert db.get(Meeting, "today").summary == NOTE
    assert db.get(TranscriptSegment, "today-40").text == TODAY
    assert db.scalar(select(MeetingMinutes)) is None
    db.delete(db.get(CaseMeeting, ("north", "old")))
    db.commit()
    assert view(client)["visible_meeting_ids"] == ["today"]
    db.delete(db.get(CaseMeeting, ("north", "today")))
    db.commit()
    assert client.get(ROOT, params={"case_id": "north"}).status_code == 409
    assert client.post(ROOT + "/preview", json=SCOPE).status_code == 409
    send.assert_not_called()


def test_large_manual_selection_is_local_and_does_not_expand_consent(desk):
    client, db, send = desk
    ids = [f"history-{i:028d}" for i in range(1300)]
    db.add_all(Meeting(id=mid, title=mid, status="ready") for mid in ids)
    db.commit()
    scope = dict(case_id=None, meeting_ids=[*ids, "old"])
    data = view(client, **scope)
    assert set(data["visible_meeting_ids"]) == {"today", "old", *ids}
    assert {q["meeting_id"] for q in data["quotes"]} == {"today", "old"}
    q = question(client) | scope | dict(digest=data["digest"])
    packet = preview(client, q)
    assert client.post(AI + "generate", json=packet | dict(meeting_ids=[])).status_code == 409
    send.assert_not_called()
    client.post(AI + "generate", json=packet).raise_for_status()
    records = json.loads(send.await_args.kwargs["data"])["records"]
    assert records == [dict(number=1, group=0, kind="passage", text=TODAY)]


def test_correcting_a_displayed_prior_day_invalidates_the_old_preview(desk):
    client, db, send = desk
    for mid, day in (("today", 20), ("old", 10)):
        db.add(
            WrittenRecord(
                meeting_id=mid, digest=mid, kind="transcript", meeting_date=date(2026, 11, day)
            )
        )
    db.commit()
    before = view(client)
    assert before["relations"][0]["prior_date"] == "2026-11-10"
    packet = preview(client, question(client, (TODAY, EARLIER)))
    db.get(WrittenRecord, "old").meeting_date = date(2026, 11, 15)
    db.commit()
    after = view(client)
    assert after["relations"][0]["prior_date"] == "2026-11-15"
    assert before["digest"] != after["digest"]
    assert client.post(AI + "generate", json=packet).status_code == 409
    send.assert_not_called()


def test_later_date_correction_hides_previous_comparison_and_removes_it_from_picker(desk):
    client, db, send = desk
    for mid, day in (("today", 5), ("old", 1)):
        db.add(
            WrittenRecord(
                meeting_id=mid, digest=mid, kind="transcript", meeting_date=date(2026, 11, day)
            )
        )
    db.commit()
    assert "old" in view(client)["visible_meeting_ids"]
    assert "Internal old" in client.get(ROOT).text
    db.get(WrittenRecord, "old").meeting_date = date(2026, 11, 9)
    db.commit()
    assert "Internal old" not in client.get(ROOT).text
    assert "old" not in view(client)["visible_meeting_ids"]
    assert (
        client.post(
            ROOT + "/preview", json=SCOPE | dict(case_id=None, meeting_ids=["old"])
        ).status_code
        == 409
    )
    send.assert_not_called()


def test_previous_reads_only_the_exact_local_selection_and_related_history(desk):
    client, db, send = desk
    part = dict(
        id="today-40",
        number=41,
        digest=hashlib.sha256(TODAY.encode()).hexdigest(),
        start=0,
        end=len(TODAY),
    )
    path = ROOT + "/previous"
    payload = dict(
        case_id="north", meeting_ids=[], language="zh-TW", total=99, revision=0, passages=[part]
    )
    for data in (payload, payload | dict(case_id=None, meeting_ids=["old"])):
        result = client.post(path, json=data).raise_for_status()
        assert result.headers["cache-control"] == "no-store"
        body = result.json()
        assert {q["text"] for q in body["quotes"]} == {TODAY, EARLIER}
        assert body["relations"][0]["current_status"] == "proposal"
        assert body["relations"][0]["prior_status"] == "approval"
        assert "saved" not in body and "PRIVATE" not in result.text
    for changes in (
        dict(case_id=None),
        dict(meeting_ids=["old"]),
        dict(passages=[part, part]),
        dict(history=["DRAFT"]),
        dict(question="PRIVATE"),
    ):
        assert client.post(path, json=payload | changes).status_code == 422
    for changes in (
        dict(case_id="gone"),
        dict(revision=1),
        dict(total=100),
        dict(passages=[part | dict(digest="1" * 64)]),
        dict(passages=[part | dict(id="other-0")]),
    ):
        assert client.post(path, json=payload | changes).status_code == 409
    db.delete(db.get(CaseMeeting, ("north", "old")))
    db.commit()
    assert client.post(path, json=payload).raise_for_status().json()["relations"] == []
    db.get(TranscriptSegment, "today-40").text = TODAY + "原文已更新"
    db.commit()
    assert client.post(path, json=payload).status_code == 409
    send.assert_not_called()


@pytest.mark.parametrize("texts", [(TODAY,), (NOTE,), (EARLIER,), (NOTE, TODAY, EARLIER)])
def test_approved_sources_only_and_single_use(desk, texts):
    client, db, send = desk
    q = question(client, texts)
    for flag in ["allow_notes", "allow_past"]:
        assert client.post(AI + "preview", json=q | {flag: not q[flag]}).status_code == 403
    packet = preview(client, q)
    assert client.post(AI + "generate", json=packet | dict(question="改了")).status_code == 409
    send.assert_not_called()
    result = client.post(AI + "generate", json=packet).raise_for_status().json()
    assert result["citations"] == q["selected"][:1]
    outbound = json.loads(send.await_args.kwargs["data"])
    assert outbound == dict(
        question=q["question"],
        history=[],
        records=[
            dict(
                number=n,
                group=int(text == EARLIER),
                kind="note" if text == NOTE else "passage",
                text=text,
            )
            for n, text in enumerate(texts, 1)
        ],
    )
    assert client.post(AI + "generate", json=packet).status_code == 409
    apply = packet | dict(result=result)
    client.post(AI + "check", json=apply).raise_for_status()
    assert (
        client.post(
            AI + "check", json=packet | dict(result=REPLY | dict(citations=["forged"]))
        ).status_code
        == 409
    )
    db.get(Meeting, "today").summary = "更新"
    db.commit()
    assert client.post(AI + "check", json=apply).status_code == 409
    send.assert_awaited_once()


@pytest.mark.parametrize("change", ["case", "account"])
def test_withdrawal_during_comparison_is_seen_before_dispatch(desk, monkeypatch, change):
    client, db, send = desk
    packet = preview(client, question(client, (NOTE, EARLIER)))
    compare = local_review.compare

    def interrupt(*args, **kwargs):
        result = compare(*args, **kwargs)
        if change == "account":
            client.app.state.drafts.account.authorization.return_value = None
        else:
            db.delete(db.get(CaseMeeting, ("north", "old")))
            db.commit()
        return result

    monkeypatch.setattr(local_review, "compare", interrupt)
    response = client.post(AI + "generate", json=packet)
    assert response.status_code == 409
    send.assert_not_called()


@pytest.mark.parametrize("workspace", [False, True])
def test_follow_up_keeps_the_ai_question_and_edit_but_cannot_reuse_revoked_notes(
    desk, monkeypatch, workspace
):
    from meethen import workspace_catalog
    from meethen.workspace_preferences import Preferences

    client, _, send = desk
    q = question(client, (TODAY, NOTE))
    if workspace:
        state = client.app.state.drafts
        state.configured = True
        state.account.catalog.return_value[1][0].levels = ("low", "max")
        monkeypatch.setattr(workspace_catalog, "preferences", Preferences().model_dump)
        monkeypatch.setattr(workspace_catalog, "record_use", lambda model: None)
        q["reasoning"] = "low"
    packet = preview(client, q)
    assert client.post(AI + "generate", json=packet | dict(reasoning="high")).status_code == 409
    send.assert_not_called()
    client.post(AI + "generate", json=packet).raise_for_status()
    turn = dict(
        question=q["question"],
        answer=REPLY["answer"],
        clarification=REPLY["question"],
        suggestion=REPLY["suggestion"],
    )
    follow = q | dict(question="沒有，請修正", history=[turn | dict(token=packet["token"])])
    if workspace:
        assert send.await_args.args[0].effort == "low"
        follow["reasoning"] = "max"
    assert (
        client.post(
            AI + "preview", json=follow | dict(selected=q["selected"][:1], allow_notes=False)
        ).status_code
        == 409
    )
    assert (
        client.post(
            AI + "preview", json=follow | dict(history=[follow["history"][0] | dict(answer="替換")])
        ).status_code
        == 409
    )
    client.post(AI + "generate", json=preview(client, follow)).raise_for_status()
    if workspace:
        assert send.await_args.args[0].effort == "max"
    assert json.loads(send.await_args.kwargs["data"])["history"] == [turn]
    assert send.await_count == 2


@pytest.mark.parametrize(
    "when", ["before", "disconnect", "during", "account", "expired", "invalid"]
)
def test_late_or_invalid_replies_fail_closed_without_retry(desk, when, monkeypatch):
    client, db, send = desk
    packet = preview(client, question(client, (TODAY, EARLIER)))
    state = client.app.state.drafts

    def revoke(*args, **kwargs):
        db.delete(db.get(CaseMeeting, ("north", "old")))
        db.commit()
        return json.dumps(REPLY)

    if when == "before":
        revoke()
    elif when == "disconnect":

        async def connection_status(request):
            revoke()
            return False

        monkeypatch.setattr(Request, "is_disconnected", connection_status)
    elif when == "during":
        send.side_effect = revoke
    elif when == "account":
        state.account.authorization.return_value = Authorization(
            "demo", "session-2", "user@example.test"
        )
    elif when == "expired":
        state.comparisons[packet["token"]].expires = 0
    else:
        send.return_value = json.dumps(REPLY | dict(citations=[3]))
    response = client.post(AI + "generate", json=packet)
    assert response.status_code == {"invalid": 502, "expired": 410}.get(when, 409)
    assert send.await_count == int(when in {"during", "invalid"})
    assert not state.busy
