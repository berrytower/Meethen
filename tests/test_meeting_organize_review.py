"""Independent meeting-note acceptance. Only a private in-memory DB and a fake account."""

import json
from copy import deepcopy
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from meethen import api, draft_assistant
from meethen.ai import live_text, responses
from meethen.ai.agents import minutes
from meethen.ai.agents.minutes import generate as generate_minutes
from meethen.assistant_tables import Knowledge
from meethen.db import get_session
from meethen.models import (
    ActionItem,
    CaseFolder,
    CaseMeeting,
    Decision,
    Meeting,
    PendingMeetingCleanup,
    Speaker,
    TranscriptSegment,
)
from meethen.subscription import AnalysisModel, Authorization, ChatGPTAccount
from meethen.table_registry import Base
from sqlalchemy import create_engine, delete, select, update
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

ROOT = "/api/v1/meetings/"
AI = "/api/v1/workspace/ai/minutes/"
ORIGIN = "http://127.0.0.1:8438"
QUESTION = "全店都可以嗎？"
ANSWER = "只同意兩店試辦，晚間結果待補"


def candidate(token, model, language, sources):
    assert (token, model, language) == ("synthetic", "test-model", "zh-TW")
    first, last = sources[0].id, sources[-1].id
    return minutes.Content.model_validate(
        {
            "summary": {"text": "只同意兩店試辦。", "citations": [last]},
            "highlights": [{"text": "有人詢問是否全店開放。", "citations": [first]}],
            "decisions": [{"text": "僅限兩店。", "citations": [last]}],
            "actions": [{"text": "待補晚間結果。", "citations": [last]}],
            "questions": [{"text": "全店都可以嗎？", "citations": [first]}],
        }
    )


@pytest.fixture
def desk(monkeypatch):
    engine = create_engine(
        "sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False}
    )
    with engine.begin() as connection:
        connection.exec_driver_sql("PRAGMA foreign_keys=ON")
        Base.metadata.create_all(connection)

    def sessions():
        with Session(engine, expire_on_commit=False) as session:
            yield session

    account = Mock(spec=ChatGPTAccount)
    account.authorization.return_value = Authorization("demo", "session-1", "user@example.test")
    account.catalog.return_value = (
        "demo",
        [AnalysisModel(id="test-model", name="Demo", is_default=True)],
    )
    account.bearer.return_value = ("demo", "synthetic")
    dispatch = AsyncMock(side_effect=candidate)
    monkeypatch.setattr(minutes, "generate", dispatch)
    monkeypatch.setattr(
        responses, "complete", AsyncMock(side_effect=AssertionError("unexpected send"))
    )
    app = FastAPI()
    app.include_router(api.router)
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
            ) as browser,
            Session(engine) as db,
        ):
            yield browser, db, dispatch
    finally:
        engine.dispose()


def written(browser, texts=(QUESTION, ANSWER)):
    payload = {
        "title": "內部會議",
        "passages": [{"speaker": "僅限本機", "text": value} for value in texts],
    }
    return browser.post("/api/v1/written-records", json=payload).raise_for_status().json()["id"]


def selection(mid, first=1, last=2):
    return {"meeting_id": mid, "first": first, "last": last, "language": "zh-TW"}


def preview(browser, mid, first=1, last=2):
    response = browser.post(AI + "preview", json=selection(mid, first, last)).raise_for_status()
    assert response.headers["cache-control"] == "no-store"
    return response.json()


def generated(browser, token):
    response = browser.post(AI + "generate", json={"token": token}).raise_for_status()
    return {"token": token, "content": response.json()["content"]}


def preserved(db):
    # Check actual stored rows, including case-specific work omitted by the shared page.
    with db.get_bind().connect() as connection:
        return {
            name: connection.execute(
                (
                    select(table).where(table.c.entity_type != "minutes_items")
                    if name == "entity_revisions"
                    else select(table)
                ).order_by(*table.primary_key.columns)
            ).all()
            for name, table in Base.metadata.tables.items()
            if name
            in {
                "transcript_segments",
                "written_records",
                "caption_records",
                "case_meetings",
                "action_items",
                "decisions",
                "entity_revisions",
                "pipeline_jobs",
            }
        }


def test_manual_review_retry_only_reuses_complete_batches_until_success(desk, monkeypatch):
    browser, _, _dispatch = desk
    mid = written(browser, ("詞" * 1800, "稿" * 1800))
    version = browser.get(ROOT + mid + "/review-candidates").json()["version"]
    uri = "/api/v1/workspace/ai/proofread"
    data = dict(meeting_id=mid, version=version, model="test-model", account_id="demo")
    clean = {"content": '{"findings":[]}'}
    send = AsyncMock(side_effect=[clean, TimeoutError(), clean, clean, clean])
    monkeypatch.setattr(responses, "chat", send)
    assert browser.post(uri, json=data).status_code == 504
    assert browser.post(uri, json=data).raise_for_status().json() == []
    assert send.await_count == 3
    assert send.await_args_list[1].kwargs["messages"] == send.await_args_list[2].kwargs["messages"]
    assert browser.post(uri, json=data).raise_for_status().json() == []
    assert send.await_count == 3
    assert browser.post(uri, json=data | {"reuse": False}).raise_for_status().json() == []
    assert send.await_count == 5


def test_review_checks_model_scope_and_full_text_before_returning_suggestions(desk, monkeypatch):
    browser, db, _ = desk
    mid = written(browser)
    written(browser, ("其他會議",))
    version = browser.get(ROOT + mid + "/review-candidates").json()["version"]
    uri = "/api/v1/workspace/ai/proofread"
    data = dict(meeting_id=mid, version=version, model="test-model", account_id="demo")
    check = AsyncMock(
        return_value={
            "role": "assistant",
            "content": json.dumps(
                {
                    "findings": [
                        dict(number=2, reason="請聽原音", quote="只同意", replacement="不同意")
                    ]
                }
            ),
        }
    )
    monkeypatch.setattr(responses, "chat", check)
    for change in (dict(case_id="absent"), dict(version="0" * 64), dict(account_id="another")):
        assert browser.post(uri, json=data | change).status_code == 409
    check.assert_not_awaited()
    result = browser.post(uri, json=data).raise_for_status().json()
    assert result[0]["passage"]["text"] == ANSWER
    assert result[0]["finding"]["quote"] == "只同意"
    assert json.loads(check.await_args.kwargs["messages"][0]["content"]) == {
        "1": QUESTION,
        "2": ANSWER,
    }
    assert (
        db.scalar(
            select(TranscriptSegment.text).where(
                TranscriptSegment.id == result[0]["finding"]["segment_id"]
            )
        )
        == ANSWER
    )
    db.close()

    async def change_during_review(*args, **kwargs):
        db.execute(
            update(TranscriptSegment)
            .where(TranscriptSegment.meeting_id == mid)
            .values(text="已更新")
        )
        db.commit()
        return check.return_value

    check.side_effect = change_during_review
    assert browser.post(uri, json=data | {"reuse": False}).status_code == 409
    assert not browser.app.state.drafts.busy


def test_correction_hides_only_affected_old_minutes_from_assistant(desk):
    from meethen.assistant_context import Library, Task
    from meethen.models import EntityRevision

    browser, db, _ = desk
    mid = written(browser)
    source = preview(browser, mid)
    sid = source["sources"][-1]["id"]
    browser.post(AI + "save", json=generated(browser, source["token"])).raise_for_status()
    db.add(
        EntityRevision(
            entity_type="transcript",
            entity_id=mid,
            action="correct",
            before={sid: {"text": ANSWER}},
            after={sid: {"text": "改為不批准"}},
        )
    )
    db.execute(
        update(TranscriptSegment).where(TranscriptSegment.id == sid).values(text="改為不批准")
    )
    db.commit()
    lib = Library(db, Task(meeting_id=mid))
    docs = list(lib.documents(db, "m0"))
    assert [r["item"] for r in docs if r["source"] == "minutes"] == ["highlights:0", "questions:0"]
    assert any(r["text"] == "改為不批准" for r in docs)
    stale = browser.get(ROOT + mid + "/minutes").raise_for_status().json()
    assert stale["history"][sid] == dict(number=2, original=ANSWER, current="改為不批准")
    assert stale["sources"] == []


def test_selected_model_survives_reordering_but_never_falls_back(desk):
    browser, _, dispatch = desk
    account = browser.app.state.drafts.account
    models = account.catalog.return_value[1]
    models.insert(0, AnalysisModel(id="another", name="Another", is_default=True))
    data = {**selection(written(browser)), "model": "test-model"}
    snapshot = browser.post(AI + "preview", json=data).raise_for_status().json()
    assert snapshot["subscription"]["model"] == "test-model"
    models.reverse()
    generated(browser, snapshot["token"])
    dispatch.assert_awaited_once()
    retry = browser.post(AI + "preview", json=data).raise_for_status().json()
    models.pop(0)
    assert browser.post(AI + "generate", json={"token": retry["token"]}).status_code == 409
    invalid = browser.post(AI + "preview", json=data).raise_for_status().json()
    assert invalid["subscription"] is None and invalid["subscription_error"] == "models_unavailable"
    assert browser.post(AI + "generate", json={"token": invalid["token"]}).status_code != 200
    dispatch.assert_awaited_once()


@pytest.mark.parametrize("change", ["favorites", "instructions", "source", "version"])
def test_workspace_adoption_is_local_after_preferences_change(desk, monkeypatch, change):
    from meethen import workspace_catalog as catalog
    from meethen.workspace_preferences import Preferences

    browser, db, dispatch = desk
    settings = Preferences().model_dump()
    monkeypatch.setattr(catalog, "preferences", lambda: settings)
    # This fixture owns an isolated session, not the installation-wide usage database.
    monkeypatch.setattr(catalog, "record_use", Mock())
    browser.app.state.drafts.configured = True
    dispatch.side_effect = lambda token, *args: candidate(token.key, *args)
    mid = written(browser)
    approval = preview(browser, mid)
    payload = generated(browser, approval["token"])
    other = generated(browser, preview(browser, mid)["token"]) if change == "version" else None
    settings["revision"] += 1
    if change == "favorites":
        settings["favorites"] = ["demo:writer"]
    else:
        settings["ai"]["instructions"] = "下次改成正式語氣。"
    payload["content"]["summary"]["text"] = "人工核對，只同意兩店試辦。"
    if change == "source":
        db.execute(
            update(TranscriptSegment)
            .where(TranscriptSegment.meeting_id == mid)
            .values(text="新原文")
        )
        db.commit()
    if other:
        browser.post(AI + "save", json=other).raise_for_status()
    result = browser.post(AI + "save", json=payload)
    if change in ("source", "version"):
        assert result.status_code == 409
        assert result.json()["detail"] == (
            "preview_changed" if change == "source" else "minutes_conflict"
        )
    else:
        assert result.raise_for_status().json()["content"] == payload["content"]
        assert result.json()["edited"]
        dispatch.assert_awaited_once()


def test_shared_meeting_review_keeps_the_original_and_handwritten_work(desk):
    browser, db, dispatch = desk
    texts = [f"未勾選第 {i} 段" for i in range(1, 100)]
    texts[40:42] = [QUESTION, ANSWER]
    mid = written(browser, texts)
    path = ROOT + mid
    db.add_all([CaseFolder(id=case, title=case) for case in ("a", "b")])
    db.flush()
    for case in ("a", "b"):
        db.add(CaseMeeting(case_id=case, meeting_id=mid, position=1))
        db.add(ActionItem(meeting_id=mid, case_id=case, task="限本案 " + case))
    db.add(Decision(meeting_id=mid, statement="已確認的另一件事", review_status="confirmed"))
    db.commit()
    assert browser.get(path + "/minutes").raise_for_status().json() is None
    assert browser.get(path).json()["minutes_revision"] == 0
    assert (
        browser.patch(path, json={"summary": "舊手稿", "expected_summary": None}).status_code == 200
    )
    raw = browser.get(path + "/transcript").json()
    export = browser.get(path + "/exports/md").raise_for_status().content
    original = preserved(db)
    scope = preview(browser, mid, 41, 42)
    assert (scope["total"], scope["revision"], scope["first"], scope["last"]) == (99, 0, 41, 42)
    assert scope["sources"] == [
        {
            "id": raw[n - 1]["id"],
            "number": n,
            "text": texts[n - 1],
            "speaker": "僅限本機",
            "meeting_date": None,
            "start_ms": None,
            "end_ms": None,
        }
        for n in (41, 42)
    ]
    dispatch.assert_not_awaited()
    payload = generated(browser, scope["token"])
    dispatch.assert_awaited_once()
    assert [s.model_dump() for s in dispatch.await_args.args[-1]] == scope["sources"]
    assert browser.get(path + "/minutes").json() is None
    assert preserved(db) == original
    payload["content"]["summary"]["text"] = "核對後只同意兩店試辦，晚間結果待補。"
    payload["content"]["actions"] = []
    saved = browser.post(AI + "save", json=payload).raise_for_status().json()
    assert saved["content"] == payload["content"] and saved["revision"] == 1
    assert browser.post(AI + "save", json=payload).raise_for_status().json() == saved
    assert browser.get(path + "/exports/md").content == export
    assert preserved(db) == original
    assert browser.get(path).json()["summary"] == "舊手稿"
    listed = browser.get(ROOT.rstrip("/")).json()[0]
    assert (listed["transcript_count"], listed["minutes_revision"]) == (99, 1)
    assert "限本案" not in str(saved)
    del browser.app.state.drafts
    assert browser.get(path + "/minutes").raise_for_status().json() == saved
    assert browser.get(path).json()["minutes_revision"] == 1
    dispatch.assert_awaited_once()


def test_archiving_while_a_note_is_open_prevents_late_edits(desk):
    browser, db, _ = desk
    mid = written(browser)
    path = ROOT + mid
    browser.patch(path, json={"summary": "已存筆記"}).raise_for_status()
    with db.begin():
        db.execute(update(Meeting).where(Meeting.id == mid).values(status="archived"))
    late = browser.patch(path, json={"summary": "另一頁", "expected_summary": "已存筆記"})
    assert late.status_code == 409 and late.json()["detail"] == "meeting_archived"
    assert browser.get(path).json()["summary"] == "已存筆記"


def test_caption_versions_keep_handwriting_and_reject_obsolete_writers(desk):
    browser, db, dispatch = desk
    srt = f"1\n00:00:00,000 --> 00:00:01,500\n{QUESTION}\n\n2\n00:00:02,000 --> 00:00:05,000\n{ANSWER}\n".encode()
    record = browser.post(
        "/api/v1/caption-records", files={"captions": ("local.srt", srt, "text/plain")}
    )
    mid = record.raise_for_status().json()["id"]
    path = ROOT + mid
    a, b = [generated(browser, preview(browser, mid)["token"]) for _ in range(2)]
    assert (
        browser.patch(path, json={"summary": "原稿", "expected_summary": None}).status_code == 200
    )
    stale = browser.patch(path, json={"summary": "過期", "expected_summary": None})
    assert stale.status_code == 409 and stale.json()["detail"] == "summary_conflict"
    first = browser.post(AI + "save", json=a).raise_for_status().json()
    assert first["revision"] == 1
    b["content"]["summary"]["text"] = "另一窗的舊版本"
    assert browser.post(AI + "save", json=b).status_code == 409
    assert browser.get(path + "/minutes").json() == first
    assert (
        browser.patch(path, json={"summary": "新版", "expected_summary": "原稿"}).status_code == 200
    )
    assert (
        browser.patch(path, json={"summary": "重播", "expected_summary": "原稿"}).status_code == 409
    )
    redo = generated(browser, preview(browser, mid)["token"])
    redo["content"]["summary"]["text"] = "僅同意兩店試辦。"
    second = browser.post(AI + "save", json=redo).raise_for_status().json()
    assert second["revision"] == 2
    # A delayed retry must never imply that the old edition is current again.
    assert browser.post(AI + "save", json=a).status_code == 409
    assert browser.get(path + "/minutes?revision=1").raise_for_status().json() == first
    assert browser.get(path + "/minutes?revision=3").status_code == 404
    assert browser.get(path + "/minutes").json() == second
    assert browser.get(path + "/exports/original").content == srt
    assert browser.get(path).json()["summary"] == "新版"
    assert browser.patch(path, json={"summary": "舊版客戶端"}).json()["summary"] == "舊版客戶端"
    assert browser.get(path + "/minutes").json() == second
    assert dispatch.await_count == 3
    # Removing original meeting must not leave orphaned historical notes.
    db.execute(delete(Meeting).where(Meeting.id == mid))
    db.commit()
    assert not db.execute(select(Base.metadata.tables["meeting_minutes"])).all()


@pytest.mark.parametrize("change", ["foreign", "unselected", "wrong-section", "extra", "swapped"])
def test_edit_cannot_rebind_evidence_or_add_an_unreviewed_item(desk, change):
    browser, _, _ = desk
    mid = written(browser, [QUESTION, ANSWER, "同場未選"])
    other = written(browser, [QUESTION, ANSWER, "同名他場"])
    ref = browser.get(ROOT + other + "/transcript").json()[1]["id"]
    rows = browser.get(ROOT + mid + "/transcript").json()
    payload = generated(browser, preview(browser, mid)["token"])
    items = deepcopy(payload["content"])
    if change == "extra":
        items["actions"].append(items["actions"][0])
    elif change == "wrong-section":
        items["actions"] = items["questions"]
        items["questions"] = []
    else:
        new_id = {"foreign": ref, "unselected": rows[2]["id"], "swapped": rows[0]["id"]}[change]
        items["summary"]["citations"] = [new_id]
    rejection = browser.post(AI + "save", json=payload | {"content": items})
    assert rejection.status_code in (409, 422)
    assert browser.get(ROOT + mid + "/minutes").json() is None
    assert browser.get(ROOT + other + "/minutes").json() is None


@pytest.mark.parametrize("step", ["before", "during", "save", "reopen"])
def test_recheck_cited_text_at_each_boundary(desk, step):
    browser, db, dispatch = desk
    mid = written(browser)
    scope = preview(browser, mid)

    def change_text():
        db.execute(
            update(TranscriptSegment)
            .where(TranscriptSegment.id == scope["sources"][1]["id"])
            .values(text="已作廢。")
        )
        db.commit()

    if step == "before":
        change_text()
    if step == "during":

        def alter(*args, **kwargs):
            change_text()
            return candidate(*args, **kwargs)

        dispatch.side_effect = alter
    path = ROOT + mid + "/minutes"
    response = browser.post(AI + "generate", json={"token": scope["token"]})
    if step in ("before", "during"):
        assert response.status_code == 409
        assert dispatch.await_count == int(step == "during")
    else:
        payload = {
            "content": response.raise_for_status().json()["content"],
            "token": scope["token"],
        }
        if step == "save":
            change_text()
            assert browser.post(AI + "save", json=payload).status_code == 409
        else:
            browser.post(AI + "save", json=payload).raise_for_status()
            change_text()
            saved = browser.get(path).raise_for_status().json()
            assert saved["stale"] and saved["sources"] == []
            assert saved["content"] == payload["content"]
            return
    assert browser.get(path).json() is None


@pytest.mark.parametrize(
    "event", ["archive", "purge", "account", "foreign-origin", "disabled", "cancel"]
)
def test_preview_is_not_permanent_consent(desk, event, monkeypatch):
    browser, db, dispatch = desk
    mid = written(browser)
    token = preview(browser, mid)["token"]
    headers = {}
    if event == "purge":
        db.add(PendingMeetingCleanup(meeting_id=mid))
    elif event == "archive":
        db.execute(update(Meeting).where(Meeting.id == mid).values(status="archived"))
    elif event == "account":
        browser.app.state.drafts.account.authorization.return_value = Authorization(
            "demo", "session-2", "user@example.test"
        )
    elif event == "foreign-origin":
        headers["Origin"] = "http://127.0.0.1:8439"
    elif event == "cancel":
        monkeypatch.setattr(Request, "is_disconnected", AsyncMock(return_value=True))
    else:
        del browser.app.state.drafts
    db.commit()
    response = browser.post(AI + "generate", json={"token": token}, headers=headers)
    assert response.status_code in (403, 404, 409, 499)
    dispatch.assert_not_awaited()
    assert browser.get(ROOT + mid + "/minutes").json() is None


def test_slow_model_preserves_review_time_only_for_its_own_draft(desk, monkeypatch):
    from types import SimpleNamespace

    from meethen import draft_subscription, minutes_workflow

    browser, _, dispatch = desk
    mid = written(browser)
    now = 1000.0
    clock = SimpleNamespace(monotonic=lambda: now)
    for module in (minutes_workflow, draft_subscription):
        monkeypatch.setattr(module, "time", clock)
    selected = preview(browser, mid)["token"]
    unused = preview(browser, mid)["token"]

    def slow(*args):
        nonlocal now
        now += 3600
        return candidate(*args)

    dispatch.side_effect = slow
    payload = generated(browser, selected)
    assert browser.post(AI + "generate", json={"token": unused}).status_code == 410
    assert browser.post(AI + "generate", json={"token": selected}).status_code == 409
    assert browser.post(AI + "save", json=payload).raise_for_status().json()["revision"] == 1
    now += 1801
    assert browser.post(AI + "save", json=payload).status_code == 410
    dispatch.assert_awaited_once()


def test_failed_analysis_preserves_handwriting_and_previous_edition_on_redo(desk):
    browser, db, dispatch = desk
    mid = written(browser)
    path = ROOT + mid
    db.execute(update(Meeting).where(Meeting.id == mid).values(status="failed", summary="舊手稿"))
    db.commit()
    first = generated(browser, preview(browser, mid)["token"])
    saved = browser.post(AI + "save", json=first).raise_for_status().json()
    redo = generated(browser, preview(browser, mid)["token"])
    account = browser.app.state.drafts.account
    account.authorization.return_value = None
    assert browser.post(AI + "save", json=redo).status_code == 409
    unauthenticated = preview(browser, mid)
    assert unauthenticated["subscription"] is None
    assert (
        browser.post(AI + "generate", json={"token": unauthenticated["token"]}).status_code == 409
    )
    assert browser.get(path + "/minutes").json() == saved
    assert browser.get(path).json()["summary"] == "舊手稿"
    assert dispatch.await_count == 2


def test_long_ranges_preview_every_source_and_reject_invalid_bounds(desk):
    browser, _, dispatch = desk
    mid = written(browser, ["晚" * 50_000, "間" * 10_000, "補"])
    assert [len(s["text"]) for s in preview(browser, mid)["sources"]] == [50_000, 10_000]
    long_id = written(browser, [str(i) for i in range(1201)])
    assert len(preview(browser, long_id, 1, 1200)["sources"]) == 1200
    for meeting, count in [(mid, 3), (long_id, 1201)]:
        scope = preview(browser, meeting, 1, count)
        assert len(scope["sources"]) == count
        assert scope["batches"] > 1
    for args in [(mid, 1, 4), (mid, 3, 1)]:
        result = browser.post(AI + "preview", json=selection(*args))
        assert result.status_code == 422 and result.json()["detail"] == "minutes_range_invalid"
    dispatch.assert_not_awaited()


def test_long_citation_lists_fit_save_requests(desk):
    browser, _, dispatch = desk
    # Pick a synthetic large-context deployment so this tests a single 1200-source answer.
    browser.app.state.drafts.account.catalog.return_value = (
        "demo",
        [AnalysisModel(id="gpt-5-test", name="Demo", is_default=True)],
    )
    mid = written(browser, [str(i) for i in range(1200)])

    def many(token, model, lang, sources):
        point = minutes.Item(text="核對全部", citations=[s.id for s in sources])
        return minutes.Content(
            summary=point, highlights=[point] * 12, actions=[point] * 12, decisions=[], questions=[]
        )

    dispatch.side_effect = many
    payload = generated(browser, preview(browser, mid, last=1200)["token"])
    saved = browser.post(AI + "save", json=payload).raise_for_status().json()
    assert saved["content"] == payload["content"]


def test_large_review_and_lost_response_do_not_trigger_new_send_or_duplicate_revision(desk):
    browser, db, dispatch = desk
    mid = written(browser)
    path = ROOT + mid + "/minutes"

    def detailed(*args, **kwargs):
        result = candidate(*args, **kwargs)
        point = result.highlights[0]
        result.highlights = [
            point.model_copy(update={"text": str(n) + "核" * 1100}) for n in range(8)
        ]
        return result

    dispatch.side_effect = detailed
    token = preview(browser, mid)["token"]
    payload = generated(browser, token)
    assert browser.post(AI + "generate", json={"token": token}).status_code == 409
    initial = browser.post(AI + "save", json=payload).raise_for_status().json()
    assert initial["content"] == payload["content"]
    payload["content"]["summary"]["text"] = "改稿不得借用同一請求"
    assert browser.post(AI + "save", json=payload).status_code == 409
    assert browser.get(path).json() == initial
    assert len(db.execute(select(Base.metadata.tables["meeting_minutes"])).all()) == 1
    dispatch.assert_awaited_once()


@pytest.fixture
def adopted(desk):
    """Start with a partial edition, then remove subscription access entirely."""
    browser, db, dispatch = desk

    def with_two_points(*args):
        result = candidate(*args)
        result.highlights.append(result.summary.model_copy(deep=True))
        return result

    dispatch.side_effect = with_two_points
    mid = written(browser, ["未選開場", QUESTION, ANSWER, "未選結尾"])
    path = ROOT + mid
    browser.patch(path, json={"summary": "另存的手寫筆記"}).raise_for_status()
    payload = generated(browser, preview(browser, mid, 2, 3)["token"])
    first = browser.post(AI + "save", json=payload).raise_for_status().json()
    assert not first["edited"] and first["revision"] == 1
    dispatch.assert_awaited_once()
    dispatch.reset_mock()
    del browser.app.state.drafts
    del browser.headers["X-Meethen-Draft"]
    content = deepcopy(first["content"])
    content["summary"]["text"] = "核對後更正，兩店試辦仍缺晚間結果。"
    yield browser, db, path, first, {"expected_revision": 1, "content": content}
    dispatch.assert_not_awaited()


def test_correct_saved_minutes_offline_preserves_source_and_versions(adopted):
    browser, db, path, first, body = adopted
    endpoint = path + "/minutes"
    before = preserved(db)
    same = {"expected_revision": 1, "content": first["content"]}
    assert browser.post(endpoint, json=same).raise_for_status().json() == first
    body["content"]["highlights"].pop(0)
    body["content"]["actions"].clear()
    saved = browser.post(endpoint, json=body).raise_for_status().json()
    assert saved == first | {"revision": 2, "edited": True, "content": body["content"]}
    assert browser.post(endpoint, json=body).raise_for_status().json() == saved
    # Another tab started from the same revision but submitted different edits.
    body["content"]["summary"]["text"] = "另一分頁尚未核對的內容"
    conflict = browser.post(endpoint, json=body)
    assert conflict.status_code == 409 and conflict.json()["detail"] == "minutes_conflict"
    assert browser.get(endpoint + "?revision=1").json() == first
    assert browser.get(endpoint).json() == saved
    assert browser.get(path).json()["summary"] == "另存的手寫筆記"
    assert browser.get(path).json()["minutes_revision"] == 2
    assert preserved(db) == before


def test_manual_revision_needs_a_current_parent_and_never_revives_removed_items(adopted):
    browser, _, path, first, body = adopted
    endpoint = path + "/minutes"
    empty = ROOT + written(browser) + "/minutes"
    assert browser.post(empty, json=body).status_code == 409
    assert browser.get(empty).json() is None
    body["content"]["decisions"] = []
    second = browser.post(endpoint, json=body).raise_for_status().json()
    assert second["revision"] == 2
    restore = {"expected_revision": 2, "content": first["content"]}
    assert browser.post(endpoint, json=restore).status_code == 409
    update = {"expected_revision": 2, "content": second["content"]}
    update["content"]["summary"]["text"] = "勘誤補充，晚間資料待補。"
    third = browser.post(endpoint, json=update).raise_for_status().json()
    assert third["revision"] == 3
    assert browser.post(endpoint, json=body).status_code == 409
    assert browser.get(endpoint).json() == third
    assert browser.get(endpoint + "?revision=2").json()["content"] == body["content"]


@pytest.mark.parametrize("change", ["foreign", "outside", "swap", "append", "range"])
def test_correction_cannot_migrate_or_expand_citations(adopted, change):
    browser, _, path, first, body = adopted
    content = body["content"]
    if change == "range":
        body.update(first=1, last=4)
    elif change == "append":
        content["actions"].append(content["actions"][0])
    elif change == "swap":
        content["decisions"][0]["citations"] = content["questions"][0]["citations"]
    else:
        source_path = ROOT + written(browser) if change == "foreign" else path
        row = browser.get(source_path + "/transcript").json()[0]
        content["summary"]["citations"] = [row["id"]]
    response = browser.post(path + "/minutes", json=body)
    assert response.status_code in {409, 422}
    assert browser.get(path + "/minutes").json() == first


@pytest.mark.parametrize("change", ["text", "removed", "archive", "pending"])
def test_correction_requires_live_unchanged_sources(adopted, change):
    browser, db, path, first, body = adopted
    mid = path.removeprefix(ROOT)
    original = first["sources"][-1]["id"]
    if change == "removed":
        db.execute(delete(TranscriptSegment).where(TranscriptSegment.id == original))
    elif change == "text":
        db.execute(
            update(TranscriptSegment).where(TranscriptSegment.id == original).values(text="作廢。")
        )
    elif change == "archive":
        db.execute(update(Meeting).where(Meeting.id == mid).values(status="archived"))
    else:
        db.add(PendingMeetingCleanup(meeting_id=mid))
    db.commit()
    response = browser.post(path + "/minutes", json=body)
    assert response.status_code == 409 and response.json()["detail"] == "preview_changed"
    assert browser.get(path).json()["minutes_revision"] == 1
    if change in {"text", "removed"}:
        current = browser.get(path + "/minutes").json()
        assert current["stale"] and current["sources"] == []
        assert current["content"] == first["content"]


@pytest.mark.parametrize("phases", [False, True])
def test_live_minutes_only_prose_precedes_the_validated_draft(desk, phases):
    browser, _, dispatch = desk
    mid = written(browser)
    token = preview(browser, mid)["token"]

    async def generate(*args):
        feed = live_text.for_response("meeting_minutes")
        await feed('{"summary":{"text":"只同意兩')
        await feed('店試辦。","citations":[2]},"highlights":[{"text":"有人詢問')
        return candidate(*args)

    dispatch.side_effect = generate
    headers = {"Accept": "application/x-ndjson"}
    if phases:
        headers["X-Meethen-Phases"] = "1"
    response = browser.post(
        AI + "generate", json={"token": token}, headers=headers
    ).raise_for_status()
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["content-type"] == "application/x-ndjson"
    *events, final = map(json.loads, response.iter_lines())
    if phases:
        assert events.pop() == {"type": "checking"}
    assert events == [
        {"type": "text", "field": "summary", "index": 0, "text": "只同意兩"},
        {"type": "text", "field": "summary", "index": 0, "text": "只同意兩店試辦。"},
        {"type": "text", "field": "highlights", "index": 0, "text": "有人詢問"},
    ]
    assert final["type"] == "result"
    assert final["value"]["content"] == candidate(*dispatch.await_args.args).model_dump(mode="json")
    assert browser.get(ROOT + mid + "/minutes").json() is None
    assert not browser.app.state.drafts.busy


def _reply(citations, text="佐證整理", *, highlights=None, terms=None):
    return json.dumps(
        {
            "summary": {"text": text, "citations": citations, "terms": terms or []},
            "highlights": highlights or [],
            "decisions": [],
            "actions": [],
            "questions": [],
        }
    )


@pytest.fixture
def transport(desk, monkeypatch):
    browser, db, dispatch = desk
    dispatch.side_effect = generate_minutes
    send = AsyncMock()
    monkeypatch.setattr(responses, "complete", send)
    return browser, db, send


def test_generate_preserves_original_dates_times_and_scope(transport):
    browser, _, send = transport
    srt = f"1\n00:00:00,000 --> 00:00:01,500\n{QUESTION}\n\n2\n00:00:02,000 --> 00:00:05,000\n{ANSWER}\n".encode()
    record = browser.post(
        "/api/v1/caption-records",
        files={"captions": ("local.srt", srt, "text/plain")},
        data={"meeting_date": "2025-06-17"},
    )
    mid = record.raise_for_status().json()["id"]
    send.return_value = _reply([2])
    scope = preview(browser, mid, 2, 2)
    payload = generated(browser, scope["token"])
    assert payload["content"]["summary"]["citations"] == [scope["sources"][0]["id"]]
    assert json.loads(send.await_args.kwargs["data"]) == {
        "records": [
            {
                "number": 2,
                "text": ANSWER,
                "meeting_date": "2025-06-17",
                "start_ms": 2000,
                "end_ms": 5000,
            }
        ]
    }


def test_index_follows_unedited_claims_at_both_adoption_and_revision(transport):
    browser, db, send = transport
    mid = written(browser)
    send.return_value = _reply(
        [2],
        terms=["兩店", " 兩店 "],
        highlights=[
            {"text": "第一項", "citations": [1], "terms": ["提問"]},
            {"text": "第二項", "citations": [2], "terms": ["條件", "限定"]},
        ],
    )
    scope = preview(browser, mid)
    body = generated(browser, scope["token"])
    assert db.get(Knowledge, mid) is None
    assert "terms" not in body["content"]["summary"]
    assert "terms" in send.await_args.kwargs["schema"]["$defs"]["Point"]["required"]
    body["content"]["highlights"].reverse()
    body["content"]["summary"]["text"] = "已更正"
    saved = browser.post(AI + "save", json=body).raise_for_status().json()
    assert saved["revision"] == 1
    first = db.get(Knowledge, mid)
    assert first.stale == ["summary:0"]
    assert first.terms == {"highlights:0": ["條件", "限定"], "highlights:1": ["提問"]}
    body["content"]["highlights"].reverse()
    corrected = browser.post(
        ROOT + mid + "/minutes", json={"expected_revision": 1, "content": body["content"]}
    )
    assert corrected.raise_for_status().json()["revision"] == 2
    db.refresh(first)
    assert first.terms == {"highlights:1": ["條件", "限定"], "highlights:0": ["提問"]}
    assert first.revision == 2
    send.assert_awaited_once()


def test_reorder_then_merge_without_splitting_or_reusing_citations(adopted):
    browser, _, path, first, body = adopted
    endpoint = path + "/minutes"
    items = body["content"]["highlights"]
    items.reverse()
    refs = [s for item in items for s in item["citations"]]
    second = browser.post(endpoint, json=body).raise_for_status().json()
    assert second["content"]["highlights"] == items
    body["expected_revision"] = 2
    merged = {"text": "提問與回答", "citations": refs}
    items[0] = merged
    assert browser.post(endpoint, json=body).status_code == 409
    items.pop()
    third = browser.post(endpoint, json=body).raise_for_status().json()
    assert third["content"]["highlights"] == [merged]
    body["expected_revision"] = 3
    merged["citations"] = refs[:1]
    assert browser.post(endpoint, json=body).status_code == 409
    assert browser.get(endpoint + "?revision=1").json() == first


def test_same_section_merge_can_be_saved_on_adoption(transport):
    browser, _, send = transport
    mid = written(browser, ["開場", QUESTION, ANSWER, "結尾"])
    scope = preview(browser, mid, 2, 3)
    send.return_value = _reply(
        [2],
        highlights=[
            {"text": "提問", "citations": [2], "terms": []},
            {"text": "回答", "citations": [3], "terms": []},
        ],
    )
    body = generated(browser, scope["token"])
    item = {"text": "問答", "citations": [s["id"] for s in scope["sources"]]}
    body["content"]["highlights"] = [item]
    assert browser.post(AI + "save", json=body).raise_for_status().json()["edited"]


def test_multilevel_batches_keep_all_evidence_and_only_stream_the_final_draft(
    transport, monkeypatch
):
    from meethen import minutes_batches
    from meethen.ai.budget import estimate

    browser, db, send = transport
    seed = ["僅前文", *[str(n) + "核" * 110 for n in range(9)], "僅後文"]
    mid = written(browser, seed)
    budget = 340
    monkeypatch.setattr(minutes_batches, "input_budget", lambda *_: budget)
    scope = preview(browser, mid, 2, 10)
    assert scope["batches"] == 9
    seen = []

    async def complete(*args, **kwargs):
        data = json.loads(kwargs["data"])
        assert estimate(data) <= budget + estimate({"records": []})
        assert mid not in kwargs["data"] and all(
            s["id"] not in kwargs["data"] for s in scope["sources"]
        )
        records = data["records"]
        if "section" not in records[0]:
            seen.extend(records)
            assert all(row["speaker"] == "僅限本機" for row in records)
        else:
            assert all(row["evidence"] for row in records)
        feed = live_text.for_response(kwargs["name"])
        if feed:
            await feed('{"summary":{"text":"最後彙整"')
        return _reply([row["number"] for row in records], "最後彙整" if feed else "暫存摘要")

    send.side_effect = complete
    response = browser.post(
        AI + "generate",
        json={"token": scope["token"]},
        headers={
            "Accept": "application/x-ndjson",
            "X-Meethen-Phases": "1",
        },
    ).raise_for_status()
    events = list(map(json.loads, response.iter_lines()))
    assert [row["number"] for row in seen] == list(range(2, 11))
    assert [row["text"] for row in seen] == seed[1:-1]
    assert [event["text"] for event in events if event["type"] == "text"] == ["最後彙整"]
    reports = [e["data"] for e in events if e["type"] == "activity" and e["name"] == "batch"]
    assert [r["current"] for r in reports if r["stage"] == "chunk"] == list(range(1, 10))
    assert len([r for r in reports if r["stage"] == "merge"]) >= 3
    assert reports[-1] == {"stage": "merge", "total": 1, "current": 1}
    assert events[-2:][0] == {"type": "checking"}
    assert events[-1]["type"] == "result"
    assert events[-1]["value"]["content"]["summary"]["citations"] == [
        s["id"] for s in scope["sources"]
    ]
    assert not db.get(Knowledge, mid)
    assert not browser.app.state.drafts.minutes[scope["token"]].checkpoints


@pytest.mark.parametrize("failure", ["timeout", "cancel", "invalid_reference"])
def test_failure_resume_requires_new_consent_and_only_reuses_validated_batches(
    transport, monkeypatch, failure
):
    from meethen import minutes_batches

    browser, _, send = transport
    mid = written(browser, ["問" * 115, "答" * 115, "補" * 115])
    monkeypatch.setattr(minutes_batches, "input_budget", lambda *_: 340)
    first = preview(browser, mid, 1, 3)
    assert first["batches"] == 3
    seen = []
    fail = True

    async def complete(*args, **kwargs):
        records = json.loads(kwargs["data"])["records"]
        if "section" in records[0]:
            return _reply([record["number"] for record in records])
        number = records[0]["number"]
        seen.append(number)
        if number == 2 and fail:
            if failure == "timeout":
                raise TimeoutError
            if failure == "invalid_reference":
                return _reply([1])
        return _reply([number])

    send.side_effect = complete
    if failure == "cancel":

        async def disconnected(_request):
            return fail and seen == [1]

        monkeypatch.setattr(Request, "is_disconnected", disconnected)
    unsuccessful = browser.post(AI + "generate", json={"token": first["token"]})
    assert (
        unsuccessful.status_code
        == {"timeout": 504, "cancel": 499, "invalid_reference": 502}[failure]
    )
    assert browser.get(ROOT + mid + "/minutes").json() is None
    assert browser.post(AI + "generate", json={"token": first["token"]}).status_code == 409
    fail = False
    before = len(seen)
    retried = preview(browser, mid, 1, 3)
    result = generated(browser, retried["token"])
    assert seen[before:] == [2, 3]
    assert result["content"]["summary"]["citations"] == [s["id"] for s in retried["sources"]]
    assert not browser.app.state.drafts.busy


@pytest.mark.parametrize("changed", ["speaker", "account", "preference"])
def test_batches_stop_before_another_send_after_scope_changes(transport, monkeypatch, changed):
    from meethen import minutes_batches, workspace_catalog
    from meethen.workspace_preferences import Preferences

    browser, db, send = transport
    state = browser.app.state.drafts
    settings = Preferences().model_dump()
    monkeypatch.setattr(workspace_catalog, "preferences", lambda: settings)
    monkeypatch.setattr(workspace_catalog, "record_use", Mock())
    state.configured = True
    mid = written(browser, ["問" * 115, "答" * 115])
    monkeypatch.setattr(minutes_batches, "input_budget", lambda *_: 340)
    scope = preview(browser, mid)
    assert scope["batches"] == 2
    calls = []

    def send_once(*args, **kwargs):
        records = json.loads(kwargs["data"])["records"]
        calls.append(records[0]["number"])
        if len(calls) == 1:
            if changed == "speaker":
                db.execute(update(Speaker).values(display_name="新講者"))
                db.commit()
            elif changed == "account":
                state.account.authorization.return_value = Authorization(
                    "demo", "session-2", "user@example.test"
                )
            else:
                settings["ai"]["instructions"] = "這是剛更新的偏好"
        return _reply([records[0]["number"]])

    send.side_effect = send_once
    assert browser.post(AI + "generate", json={"token": scope["token"]}).status_code == 409
    assert calls == [1]
    generated(browser, preview(browser, mid)["token"])
    # The changed speaker, login or preferences also invalidates the partial result for reuse.
    assert calls == [1, 1, 2, 1]


def test_profile_and_writing_preferences_reduce_available_input_before_dispatch(desk, monkeypatch):
    from meethen import workspace_catalog
    from meethen.workspace_preferences import Preferences

    browser, _, dispatch = desk
    state = browser.app.state.drafts
    settings = Preferences().model_dump()
    monkeypatch.setattr(workspace_catalog, "preferences", lambda: settings)
    state.configured = True
    mid = written(browser, ["討論" * 500, "同意"])
    plain = preview(browser, mid)
    assert plain["batches"] == 1
    settings["ai"]["instructions"] = "正式語氣" * 200
    shorter = preview(browser, mid)
    assert shorter["batches"] > 1
    assert browser.post(AI + "generate", json={"token": plain["token"]}).status_code == 409
    settings["ai"]["instructions"] = "詞庫" * 1600
    impossible = browser.post(AI + "preview", json=selection(mid))
    assert (
        impossible.status_code == 422 and impossible.json()["detail"] == "minutes_range_too_large"
    )
    dispatch.assert_not_awaited()


def test_model_specific_prompt_is_rechecked_before_dispatch(desk, monkeypatch):
    from meethen.ai.prompts import files

    browser, _, dispatch = desk
    mid = written(browser)
    scope = preview(browser, mid)
    original = files.instructions

    def changed(task, source, model):
        text = original(task, source, model)
        return text + "\nChanged guidance" if model == "test-model" else text

    monkeypatch.setattr(files, "instructions", changed)
    rejected = browser.post(AI + "generate", json={"token": scope["token"]})
    assert rejected.status_code == 409 and rejected.json()["detail"] == "preview_changed"
    dispatch.assert_not_awaited()
