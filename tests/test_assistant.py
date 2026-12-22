"""No providers, no live workspaces. Drive the actual approval and streaming routes."""

import json
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from meethen import assistant_api, assistant_runtime, draft_assistant, draft_models
from meethen.ai import responses
from meethen.assistant_tables import Knowledge, Reminder
from meethen.db import get_session
from meethen.knowledge import index_revision
from meethen.models import CaseFolder, CaseMeeting, Meeting, MeetingMinutes, TranscriptSegment
from meethen.processing_tables import Processing
from meethen.table_registry import Base
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

ORIGIN = "http://127.0.0.1:8448"
URL = "/api/v1/assistant"
CONTENT = {
    "summary": {"text": "原摘要", "citations": ["s1"]},
    "highlights": [],
    "decisions": [],
    "actions": [],
    "questions": [],
}


@pytest.fixture
def desk(tmp_path, monkeypatch):
    engine = create_engine("sqlite:///" + (tmp_path / "synthetic.db").as_posix())
    Base.metadata.create_all(engine)

    def sessions():
        with Session(engine, expire_on_commit=False) as db:
            yield db

    with Session(engine) as db:
        for i, text in enumerate(["場地五月二日", "第二場地點"], 1):
            m = Meeting(id=f"t{i}", status="ready", title=f"會議{i}", summary=f"私人筆記{i}")
            m.segments.append(
                TranscriptSegment(id=f"s{i}", sequence=0, start_ms=0, end_ms=1000, text=text)
            )
            db.add(m)
        db.commit()
    app = FastAPI()
    app.include_router(assistant_api.router)
    app.state.drafts = draft_assistant.Assistant(8448, None)
    app.dependency_overrides[get_session] = sessions
    dest = draft_models.WorkspaceDestination(
        account_id="fake",
        email=None,
        model="demo",
        model_name="demo",
        revision=1,
        provider="mock",
        host="example.invalid",
        remote=True,
        generation="v1",
        effort=None,
        context=16000,
        thinking=[],
        tools=False,
        parallel=False,
    )

    @asynccontextmanager
    async def prepare(*args):
        yield "fake", "demo"

    monkeypatch.setattr(draft_models, "prepare", prepare)
    monkeypatch.setattr(draft_models, "destination", lambda *args: (dest, dest))
    monkeypatch.setattr(draft_models, "verify", lambda *args: None)
    monkeypatch.setattr(draft_models, "revalidate", lambda *args: None)
    chat = AsyncMock(return_value={"role": "assistant", "content": "查到答案"})
    monkeypatch.setattr(responses, "chat", chat)
    with TestClient(
        app, base_url=ORIGIN, client=("127.0.0.1", 4000), headers={"origin": ORIGIN}
    ) as client:
        yield client, engine, dest, chat
    engine.dispose()


def preview(client, **kwargs):
    body = {"meeting_id": "t1", "question": "場地", **kwargs}
    return client.post(URL + "/preview", json=body).raise_for_status().json()


def ask(client, **kwargs):
    return (
        client.post(URL + "/run", json={"token": preview(client, **kwargs)["token"]})
        .raise_for_status()
        .json()
    )


def test_workspace_intersection_rechecks_allowed_meetings_and_uses_query_model(desk, monkeypatch):
    client, engine, dest, chat = desk
    requested = []

    def resolve(state, model, reasoning):
        requested.append(model)
        return dest, dest

    monkeypatch.setattr(draft_models, "destination", resolve)
    with Session(engine) as db:
        db.add(Processing(meeting_id="t1", options={"model": "single"}))
        db.add(Processing(meeting_id="t2", options={"local_only": True}))
        db.commit()
    preview(client)
    data = preview(client, scope="workspace", meeting_ids=["t1", "t2", "missing"])
    assert requested == ["single", None]
    assert data["meetings"] == 1 and data["excluded"] == 2
    assert [row["id"] for row in data["sources"]] == ["t1"]
    empty = dict(meeting_id="t1", scope="workspace", meeting_ids=[], question="場地")
    assert client.post(URL + "/preview", json=empty).json()["detail"] == "no_sources"
    with Session(engine) as db:
        db.get(Processing, "t1").options = {"local_only": True}
        db.commit()
    assert client.post(URL + "/run", json={"token": data["token"]}).status_code == 409
    chat.assert_not_awaited()


def call(name, **args):
    return {
        "role": "assistant",
        "content": "",
        "tool_calls": [
            {
                "id": "abc",
                "type": "function",
                "function": {"name": name, "arguments": json.dumps(args)},
            }
        ],
    }


def test_consent_history_stream_and_reset(desk):
    client, _engine, _, chat = desk

    async def fake(*a, **kw):
        await kw["emit"]("查到")
        await kw["emit"]("答案")
        return {"role": "assistant", "content": "查到答案"}

    chat.side_effect = fake
    ticket = preview(client)
    assert ticket["meetings"] == 1 and not chat.called
    body = {"token": ticket["token"]}
    assert (
        client.post(URL + "/run", json=body, headers={"origin": "https://example.org"}).status_code
        == 403
    )
    reply = client.post(
        URL + "/run", json=body, headers={"accept": "application/x-ndjson", "x-meethen-phases": "1"}
    ).raise_for_status()
    lines = [json.loads(s) for s in reply.text.splitlines()]
    assert lines[0]["type"] == "activity" and lines[-1]["value"]["answer"] == "查到答案"
    assert client.post(URL + "/run", json=body).status_code == 410
    payload = str(chat.call_args.kwargs["messages"])
    assert "場地五月" in payload and "私人筆記" not in payload and "第二場" not in payload
    ask(client, history=True)
    assert "查到答案" in str(chat.call_args.kwargs["messages"])
    client.post(URL + "/history/t1/reset", json={}).raise_for_status()
    ask(client, history=True)
    assert "查到答案" not in str(chat.call_args.kwargs["messages"])
    assert len(client.get(URL + "/history/t1").json()["turns"]) == 4
    assert not client.get(URL + "/history/t2").json()["turns"]


def test_draft_citations_and_revision_must_match_current_meeting(desk):
    client, _, _, chat = desk
    body = {"meeting_id": "t1", "question": "修訂", "intent": "edit", "draft": CONTENT}
    foreign = {**CONTENT, "summary": {"text": "外場", "citations": ["s2"]}}
    for mismatch in ({"draft": foreign}, {"draft_revision": 1}):
        assert client.post(URL + "/preview", json={**body, **mismatch}).status_code == 409
    assert not chat.called


def test_orphaned_reminder_cannot_enter_existing_task(desk):
    client, engine, _, chat = desk
    client.post(
        URL + "/reminders",
        json={
            "meeting_id": "t2",
            "text": "外場提醒",
            "request_id": "r",
            "due_at": "2026-12-18T16:00:00+08:00",
        },
    ).raise_for_status()
    ticket = preview(client, intent="reminder")
    with Session(engine) as db:
        # ON DELETE SET NULL changes the scope without incrementing revision.
        db.get(Reminder, "r").meeting_id = None
        db.commit()
    assert client.post(URL + "/run", json={"token": ticket["token"]}).status_code == 409
    assert not chat.called


@pytest.mark.parametrize("tools", [False, True])
def test_focused_reading_and_general_chat_share_scope_and_history(desk, tools):
    client, engine, dest, chat = desk
    dest.tools = tools
    with Session(engine) as db:
        for n in range(1, 5):
            db.add(
                TranscriptSegment(
                    id=f"line{n}",
                    meeting_id="t1",
                    sequence=n,
                    start_ms=n * 1000,
                    end_ms=(n + 1) * 1000,
                    text=f"第{n + 1}句",
                )
            )
        db.commit()
    ask(client, question="先前的問題")
    if tools:
        chat.side_effect = [
            call("read", meeting="m1", source="transcript"),
            {"content": "已查其他會議"},
        ]
    payload = dict(
        question="這句後來改了嗎？",
        focus="第3句",
        focus_refs=["line2"],
        scope="workspace",
        history=True,
    )
    answer = ask(client, **payload)
    sent = chat.call_args.kwargs
    current = json.loads(sent["messages"][2]["content"])
    assert sent["messages"][0]["content"] == "先前的問題"
    assert current["focus"] == "第3句" and current["focus_passages"] == [3]
    assert [s["number"] for s in current["nearby"]] == [2, 3, 4]
    assert "line2" not in str(current)
    if tools:
        assert {t["function"]["name"] for t in sent["tools"]} == {"list", "search", "read"}
        assert "第二場地點" in sent["messages"][-1]["content"]
    assert not answer["draft"]
    assert len(client.get(URL + "/history/t1").json()["turns"]) == 2


def test_focus_does_not_authorize_another_meeting_or_a_withdrawn_case(desk):
    client, engine, dest, chat = desk
    dest.tools = True
    body = dict(meeting_id="t1", question="幫我找", focus="場地", scope="workspace")
    for ref in ("s2", "unknown"):
        assert client.post(URL + "/preview", json={**body, "focus_refs": [ref]}).status_code == 409
    with Session(engine) as db:
        db.add(CaseFolder(id="case", title="本案"))
        db.add(CaseMeeting(case_id="case", meeting_id="t1", position=0))
        db.commit()
    ticket = preview(client, **body, case_id="case", focus_refs=["s1"])
    assert [m["id"] for m in ticket["sources"]] == ["t1"]
    with Session(engine) as db:
        db.delete(db.get(CaseMeeting, ("case", "t1")))
        db.commit()
    assert client.post(URL + "/run", json={"token": ticket["token"]}).status_code == 409
    for method, path in (
        ("GET", "/history/t1"),
        ("POST", "/history/t1/reset"),
        ("DELETE", "/history/t1"),
        ("POST", "/index/t1/dismiss"),
    ):
        assert client.request(method, URL + path + "?case_id=case", json={}).status_code == 409
    data = dict(meeting_id="t1", text="查核", request_id="r", due_at="2026-12-19T16:00:00Z")
    assert client.post(URL + "/reminders?case_id=case", json=data).status_code == 409
    assert not client.get(URL + "/reminders").json()
    assert not chat.called


def test_shared_meeting_filters_history_and_scopes_resets_and_deletions(desk):
    client, engine, _, chat = desk
    with Session(engine) as db:
        for cid, mids in [("a", ["t1", "t2"]), ("b", ["t1"])]:
            db.add(CaseFolder(id=cid, title=cid))
            for i, mid in enumerate(mids):
                db.add(CaseMeeting(case_id=cid, meeting_id=mid, position=i))
        db.commit()
    ask(client, case_id="a", scope="workspace", question="兩場比較")
    ask(client, case_id="b", question="共同問題")
    history = URL + "/history/t1"
    narrow = history + "?case_id=b"
    assert [t["question"] for t in client.get(narrow).json()["turns"]] == ["共同問題"]
    client.post(history + "/reset?case_id=b", json={}).raise_for_status()
    ask(client, case_id="b", history=True)
    assert "共同問題" not in str(chat.call_args.kwargs["messages"])
    ask(client, case_id="a", scope="workspace", history=True)
    assert "兩場比較" in str(chat.call_args.kwargs["messages"])
    client.delete(narrow).raise_for_status()
    assert all(t["reset"] for t in client.get(narrow).json()["turns"])
    assert client.get(history + "?case_id=a").json()["turns"][0]["question"] == "兩場比較"


def test_newly_local_only_meeting_removes_prior_multi_meeting_dialogue(desk):
    client, engine, _, chat = desk
    ask(client, scope="workspace", question="兩場一起看的問題")
    ask(client, question="單場保留的問題")
    with Session(engine) as db:
        db.add(Processing(meeting_id="t2", options={"local_only": True}))
        db.commit()
    ask(client, scope="workspace", history=True)
    sent = str(chat.call_args.kwargs["messages"])
    assert "兩場一起看的問題" not in sent and "第二場地點" not in sent
    assert "單場保留的問題" in sent


def test_only_current_failed_meeting_with_transcript_is_readable(desk):
    client, engine, _, _ = desk
    with Session(engine) as db:
        for mid in ("t1", "t2"):
            db.get(Meeting, mid).status = "failed"
        db.commit()
    assert preview(client, scope="workspace", focus_refs=["s1"])["meetings"] == 1
    with Session(engine) as db:
        db.delete(db.get(TranscriptSegment, "s1"))
        db.commit()
    assert (
        client.post(URL + "/preview", json={"meeting_id": "t1", "question": "能讀嗎"}).status_code
        == 409
    )


def test_focus_rechecks_sources_before_followup_and_never_commits_partial_output(desk):
    client, engine, dest, chat = desk
    dest.tools = True

    async def changed(*args, **kwargs):
        await kwargs["emit"]("尚未核對")
        with Session(engine) as db:
            db.get(TranscriptSegment, "s1").text = "已更正"
            db.commit()
        return {"content": "已完成"}

    chat.side_effect = changed
    token = preview(client, focus="場地", focus_refs=["s1"])["token"]
    response = client.post(
        URL + "/run",
        json={"token": token},
        headers={"accept": "application/x-ndjson", "x-meethen-phases": "1"},
    )
    events = [json.loads(line) for line in response.iter_lines()]
    assert events[-1]["type"] == "error" and events[-1]["status"] == 409
    assert client.get(URL + "/history/t1").json()["turns"] == []


def test_changed_source_rejected(desk):
    client, engine, _, chat = desk
    ticket = preview(client)
    with Session(engine) as db:
        db.get(TranscriptSegment, "s1").text = "changed"
        db.commit()
    assert client.post(URL + "/run", json={"token": ticket["token"]}).status_code == 409
    assert not chat.called


def test_truncated_read_can_resume_and_search_includes_late_match(desk):
    from meethen.assistant_context import Library, Task
    from meethen.assistant_tools import Browse, browse

    _, engine, _, _ = desk
    passage = "開場🚉ﬃ" * 1500 + "交付文件 ＡＢＣ ＤＥＦ 臺北" + "細節" * 400
    with Session(engine) as db:
        db.get(TranscriptSegment, "s1").text = passage
        db.commit()
        lib = Library(db, Task(meeting_id="t1"))
        found = browse(db, lib, "search", Browse(query="交付文件"), 1200)
        assert "交付文件" in found[0]["text"]
        for query, literal in [("台北", "臺北"), ("abc", "ＡＢＣ"), ("交付文件", "交付文件")]:
            (short,) = browse(db, lib, "search", Browse(query=query), 300)
            assert literal in short["text"]
            assert short["text"] == passage[short["offset"] : short["next_offset"]]
        offset = 0
        text = ""
        for _ in range(60):
            (entry,) = browse(
                db, lib, "read", Browse(source="transcript", start=1, offset=offset), 1200
            )
            text += entry["text"]
            if not entry.get("truncated"):
                break
            offset = entry["next_offset"]
            assert offset == len(text)
        assert text == passage


def test_tool_reads_and_continuation(desk, monkeypatch):
    client, _, dest, chat = desk
    dest.tools = True
    monkeypatch.setattr(assistant_runtime, "ROUND_LIMIT", 1)
    chat.side_effect = [
        call("read", meeting="m1", source="transcript"),
        {"role": "assistant", "content": "好了"},
    ]
    first = ask(client, scope="workspace")
    assert first["continuation"] and not client.get(URL + "/history/t1").json()["turns"]
    resp = (
        client.post(URL + "/run", json={"token": first["continuation"], "decision": "answer"})
        .raise_for_status()
        .json()
    )
    assert resp["answer"] == "好了"
    assert "第二場地點" in str(chat.call_args.kwargs["messages"])
    assert not chat.call_args.kwargs["tools"]


def test_edit_draft_and_no_automatic_save(desk):
    client, engine, dest, chat = desk
    edit = {"document": "minutes", "patches": [{"summary": {"summary:0": "新摘要"}}]}
    chat.return_value = {
        "content": json.dumps({"answer": "改好", "operation": "edit", "write": edit})
    }
    assert ask(client, draft=CONTENT, intent="edit")["draft"]["summary"]["text"] == "新摘要"
    dest.tools = True
    chat.side_effect = [call("edit", **edit), {"content": "好"}]
    assert ask(client, draft=CONTENT, intent="edit")["draft"]["summary"]["citations"] == ["s1"]
    with Session(engine) as db:
        assert not db.scalar(select(MeetingMinutes))


def test_reminder_and_note_scope(desk):
    client, _, dest, chat = desk
    dest.tools = True
    chat.side_effect = [call("create", document="notes", text="後續追蹤"), {"content": "更新"}]
    assert ask(client, notes=True, intent="note")["note"] == "私人筆記1\n\n後續追蹤"
    tool = call("create", document="reminders", text="追蹤", due_at="2026-12-18T16:00:00+08:00")
    chat.side_effect = [tool]
    assert (
        client.post(URL + "/run", json={"token": preview(client, notes=True)["token"]}).status_code
        == 403
    )
    assert client.get(URL + "/reminders").json() == []
    chat.side_effect = [tool, {"content": "完成"}]
    task = ask(client, remind=True, intent="reminder", direct_reminder=True)["reminder"]
    assert task["meeting_id"] == "t1" and task["text"] == "追蹤"
    assert client.get(URL + "/reminders").json() == [task]
    changes = dict(text="更新", due_at=task["due_at"], revision=1, state="done")
    url = URL + "/reminders/" + task["id"]
    assert client.put(url, json=changes).json()["state"] == "done"
    assert client.put(url, json=changes).status_code == 409


def test_reindex_only_changed_items(desk):
    client, engine, _, chat = desk
    with Session(engine) as db:
        for n in (1, 2):
            row = MeetingMinutes(
                meeting_id="t1",
                revision=n,
                first=1,
                last=1,
                total=1,
                content=CONTENT
                if n == 1
                else {**CONTENT, "summary": {"text": "已修訂", "citations": ["s1"]}},
                edited=n == 2,
                source_digest="hash",
                request_digest=str(n),
                prompt_digest="prompt",
                prompt_version="1",
                model="demo",
            )
            db.add(row)
            index_revision(db, row, {"summary:0": ["關鍵字"]} if n == 1 else None)
            db.commit()
        assert db.get(Knowledge, "t1").stale == ["summary:0"]
    assert ask(client, question="已修訂")["stale"] == ["t1"]
    chat.return_value = {"content": json.dumps({"summary:0": ["新關鍵字"]})}
    ask(client, mode="index", question="")
    with Session(engine) as db:
        index = db.get(Knowledge, "t1")
        assert index.terms == {"summary:0": ["新關鍵字"]} and not index.stale

        # Full rebuilds must also skip saved items citing hidden passages.
        row = db.get(MeetingMinutes, ("t1", 2))
        row.content = {**row.content, "actions": [{"text": "不可送出的舊稿", "citations": ["s9"]}]}
        db.add(
            TranscriptSegment(
                id="s9", meeting_id="t1", sequence=1, start_ms=1000, end_ms=2000, text=""
            )
        )
        db.commit()
    chat.reset_mock()
    ask(client, mode="index_all", question="")
    chat.assert_awaited_once()
    assert "不可送出的舊稿" not in str(chat.await_args.kwargs["messages"])


def test_clearing_history_invalidates_even_after_id_reuse(desk):
    client, _, _, chat = desk
    ask(client, question="old")
    token = preview(client, history=True)["token"]
    client.delete(URL + "/history/t1").raise_for_status()
    assert client.post(URL + "/run", json={"token": token}).status_code == 409
    assert chat.call_count == 1


def test_cross_meeting_stale_before_first_tool_read(desk):
    client, engine, dest, chat = desk
    dest.tools = True
    token = preview(client, scope="workspace")["token"]
    with Session(engine) as db:
        db.get(TranscriptSegment, "s2").text = "unapproved"
        db.commit()
    chat.side_effect = [call("read", meeting="m1", source="transcript"), {"content": "bad"}]
    assert client.post(URL + "/run", json={"token": token}).status_code == 409
    assert chat.call_count <= 1


def test_reminder_proposal_needs_explicit_adoption(desk):
    client, _, dest, chat = desk
    dest.tools = True
    chat.side_effect = [
        call("create", document="reminders", text="test", due_at="2026-12-19T07:00:00+08:00"),
        {"content": "proposed"},
    ]
    result = ask(client, intent="reminder")
    assert not result["reminder"] and result["reminder_proposal"]["text"] == "test"
    assert not client.get(URL + "/reminders").json()
