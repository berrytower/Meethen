import asyncio
import json
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException
from meethen import processing_worker as worker
from meethen.ai.agents.text_review import Finding
from meethen.assistant_context import Library, Task
from meethen.assistant_tables import Knowledge
from meethen.models import TranscriptSegment
from meethen.processing_state import corrected
from meethen.processing_tables import Processing
from sqlalchemy.orm import sessionmaker

from .test_meeting_organize_review import ANSWER, QUESTION, ROOT, desk  # noqa: F401


def imported(browser, kind="transcript", **choices):
    payload = {"title": "試辦", "kind": kind, "passages": [{"text": QUESTION}, {"text": ANSWER}]}
    return (
        browser.post(
            "/api/v1/written-records",
            json=payload,
            headers={"X-Meethen-Process": json.dumps(dict(automatic=True, **choices))},
        )
        .raise_for_status()
        .json()["id"]
    )


@pytest.fixture
def queued(desk, monkeypatch):  # noqa: F811
    browser, db, dispatch = desk
    monkeypatch.setattr(worker, "SessionLocal", sessionmaker(bind=db.get_bind()))
    mid = imported(browser)
    assert imported(browser) == mid
    return browser, db, dispatch, mid


@pytest.mark.parametrize(
    "ui, output", [("zh-TW", "ui"), ("en", "ui"), ("en", "ja"), ("zh-CN", "ui"), ("zh-CN", "zh-CN")]
)
@pytest.mark.parametrize("automatic", [True, False])
def test_minutes_language_survives_resume_and_cited_edits(
    desk,  # noqa: F811
    monkeypatch,
    ui,
    output,
    automatic,
):
    from meethen import workspace_catalog
    from meethen.ai.prompts.preferences import writing_instructions
    from meethen.models import MeetingMinutes

    from .test_meeting_organize_review import AI, candidate, generated

    browser, db, dispatch = desk
    state = browser.app.state.drafts
    state.configured = True
    settings = worker.workspace_preferences.Preferences(ai={"language": output}).model_dump()
    style = writing_instructions(settings)
    for module in (worker.workspace_preferences, workspace_catalog):
        monkeypatch.setattr(module, "preferences", lambda: settings)
    monkeypatch.setattr(worker.workspace_preferences, "subscription_model", lambda _: "test-model")
    monkeypatch.setattr(workspace_catalog, "record_use", lambda _: None)
    monkeypatch.setattr(worker, "SessionLocal", sessionmaker(bind=db.get_bind()))
    mid = imported(browser, workflow="minutes", ui_language=ui, output_language=output)
    path = ROOT + mid + "/processing"
    budgets = []
    input_budget = worker.minutes_batches.input_budget

    def budget(language, binding, destination):
        assert language == ui
        budgets.append(input_budget(language, binding, destination))
        return budgets[-1]

    monkeypatch.setattr(worker.minutes_batches, "input_budget", budget)
    params = dict(meeting_id=mid, first=1, last=2, language=ui)
    if output == "zh-CN":
        # A one-off choice wins over the workspace default, even on later retries.
        settings["ai"]["language"] = "en"
        params["output_language"] = output
    preview = browser.post(AI + "preview", json=params).raise_for_status().json()
    digest = state.minutes[preview["token"]].prompt_digest
    assert state.minutes[preview["token"]].budget == budgets[0]

    def generate(target, model, language, rows):
        assert language == ui and target.instructions == style
        return candidate("synthetic", model, "zh-TW", rows)

    dispatch.side_effect = generate
    if automatic:
        work = worker.claim()
        dispatch.side_effect = TimeoutError()
        with pytest.raises(TimeoutError):
            asyncio.run(worker.process(state, work))
        worker.recover()
        settings["ai"]["language"] = "en" if output == "ja" else "ja"
        payload = browser.get(path).json()
        browser.post(
            path, json=dict(action="start", job_id=work.key, options=payload["options"])
        ).raise_for_status()
        dispatch.side_effect = generate
        asyncio.run(worker.process(state, worker.claim()))
    else:
        # The manual draft supersedes the original import language.
        row = db.get(Processing, mid)
        row.options = dict(sync=True, ui_language="zh-TW", output_language="auto")
        row.status = "idle"
        db.commit()
        browser.post(AI + "save", json=generated(browser, preview["token"])).raise_for_status()
        settings["ai"]["language"] = "en" if output == "ja" else "ja"

    with worker.SessionLocal.begin() as fresh:
        edition = fresh.get(MeetingMinutes, (mid, 1))
        saved = browser.get(ROOT + mid + "/minutes?revision=1").raise_for_status().json()
        assert (saved["ui_language"], saved["output_language"]) == (ui, output)
        assert edition.prompt_digest == digest
        sid = edition.content["summary"]["citations"][0]
        fresh.get(TranscriptSegment, sid).text += " Updated."
        corrected(fresh, mid, [sid])
        row = fresh.get(Processing, mid)
        row.job = {**row.job, "after": 0}
    refresh = worker.claim()
    assert refresh.changed == {sid}
    asyncio.run(worker.process(state, refresh))
    assert len(set(budgets)) == 1 and len(budgets) == (4 if automatic else 2)
    assert len(dispatch.await_args.args[-1]) == 1
    assert dispatch.await_count == (3 if automatic else 2)


@pytest.mark.parametrize("decision", ["apply", "retain"])
def test_auto_review_and_partial_refresh_protect_manual(queued, monkeypatch, decision):
    browser, db, dispatch, mid = queued
    path = ROOT + mid + "/minutes"
    work = worker.claim()
    assert work.mid == mid
    sid = work.current.sources[-1].id
    check = AsyncMock(
        return_value=(
            [Finding(segment_id=sid, quote=ANSWER, reason="待確認", replacement="不同意")],
            "text_only",
        )
    )
    monkeypatch.setattr(worker.review_audio, "review_passages", check)
    asyncio.run(worker.process(browser.app.state.drafts, work))
    assert worker.claim() is None and dispatch.await_count == 1
    assert not db.get(Knowledge, mid).stale
    content = browser.get(path).raise_for_status().json()["content"]
    assert content["summary"]["text"].startswith(worker.PENDING)
    assert worker.PENDING not in content["questions"][0]["text"]
    assert db.get(TranscriptSegment, sid).text == ANSWER
    group = Library(db, Task(meeting_id=mid))
    assert sum(bool(doc.get("pending")) for doc in group.documents(db, "m0")) == 4
    content["summary"]["text"] = "手動摘要"
    browser.post(path, json={"expected_revision": 1, "content": content}).raise_for_status()
    db.expire_all()
    from meethen.models import EntityRevision
    from sqlalchemy import select

    db.add(
        EntityRevision(
            entity_type="transcript",
            entity_id=mid,
            action="edit",
            before={sid: {"text": ANSWER}},
            after={sid: {"text": "改為三店"}},
        )
    )
    db.get(TranscriptSegment, sid).text = "改為三店"
    corrected(db, mid, [sid])
    row = db.get(Processing, mid)
    row.job = {**row.job, "after": 0}
    db.commit()
    refresh = worker.claim()
    asyncio.run(worker.process(browser.app.state.drafts, refresh))
    assert check.await_count == 1 and dispatch.await_count == 2
    new = browser.get(path).json()
    assert new["revision"] == 3
    assert new["content"]["summary"]["text"] == "手動摘要"
    assert new["content"]["questions"] == content["questions"]
    assert worker.PENDING not in new["content"]["decisions"][0]["text"]
    assert (
        browser.get(ROOT + mid + "/processing").json()["suggestions"][0]["previous"] == "手動摘要"
    )

    assert new["item_history"]["summary:0"][sid]["original"] == ANSWER
    snapshots = list(
        db.scalars(
            select(EntityRevision.after)
            .where(EntityRevision.entity_type == "minutes_items")
            .order_by(EntityRevision.action)
        )
    )
    assert len(snapshots) == 3
    assert snapshots[0]["summary:0"]["id"] == snapshots[2]["summary:0"]["id"]
    assert snapshots[2]["summary:0"]["sources"][sid] != snapshots[2]["actions:0"]["sources"][sid]
    endpoint = ROOT + mid + "/processing"
    result = browser.get(endpoint).json()
    payload = dict(action=decision, job_id=result["job_id"], item_id=result["suggestions"][0]["id"])
    segment = db.get(TranscriptSegment, sid)
    previous = segment.evidence
    segment.evidence = {**previous, "assignment": "updated"}
    db.commit()
    assert browser.post(endpoint, json=payload).status_code == 409
    segment.evidence = previous
    db.commit()
    assert not browser.post(endpoint, json=payload).raise_for_status().json()["suggestions"]
    assert browser.post(endpoint, json=payload).status_code == 409
    final = browser.get(path).json()
    assert final["content"]["summary"]["text"] == (
        "手動摘要" if decision == "retain" else result["suggestions"][0]["text"]
    )
    assert final["revision"] == 4
    assert final["content"]["actions"] == new["content"]["actions"]


def test_pause_recovery_and_stale_tab(queued):
    browser, db, dispatch, mid = queued
    path = ROOT + mid + "/processing"
    work = worker.claim()
    worker.recover()
    assert browser.get(path).json()["status"] == "paused"
    corrected(db, mid, [work.current.sources[0].id])
    db.commit()
    assert worker.claim() is None
    with pytest.raises(HTTPException):
        asyncio.run(worker.process(browser.app.state.drafts, work))
    assert not dispatch.called
    stamp = browser.get(path).json()["job_id"]
    browser.post(
        path, json=dict(job_id=stamp, action="save", options={"local_only": True})
    ).raise_for_status()
    assert (
        browser.post(path, json=dict(job_id=stamp, action="start", options={})).status_code == 409
    )
    assert browser.get(path).json()["options"]["local_only"]


def test_only_transcripts_queue_and_remote_scope_revalidated(queued):
    browser, db, _, mid = queued
    other = imported(browser, kind="minutes")
    assert db.get(Processing, other) is None
    task = Task(meeting_id=other, scope="workspace")
    preview = Library(db, task, remote=True)
    row = db.get(Processing, mid)
    row.options = {"local_only": True}
    db.commit()
    with pytest.raises(HTTPException):
        preview.verify(db)
    cloud = Library(db, task, remote=True)
    assert cloud.excluded == 1 and cloud.authorized_ids == {other}
    assert Library(db, task).authorized_ids == {mid, other}
    with pytest.raises(HTTPException):
        Library(db, Task(meeting_id=mid), remote=True)
    with pytest.raises(HTTPException):
        asyncio.run(worker.process(browser.app.state.drafts, worker.claim()))
    browser.app.state.drafts.account.catalog.assert_not_called()


def test_local_only_never_queries_the_subscription_when_shared_models_change(queued, monkeypatch):
    from meethen import workspace_catalog

    browser, db, dispatch, mid = queued
    state = browser.app.state.drafts
    state.configured = True
    settings = worker.workspace_preferences.Preferences().model_dump()
    for module in (worker.workspace_preferences, workspace_catalog):
        monkeypatch.setattr(module, "preferences", lambda: settings)
    db.get(Processing, mid).options = {"local_only": True, "automatic": True}
    db.commit()
    with pytest.raises(HTTPException) as error:
        asyncio.run(worker.process(state, worker.claim()))
    assert error.value.detail == "local_model_required"
    state.account.authorization.assert_not_called()
    state.account.catalog.assert_not_called()
    dispatch.assert_not_awaited()


def test_background_activity_reports_only_counts_for_active_meeting(queued, monkeypatch):
    from meethen.ai import responses

    from .test_meeting_organize_review import written

    browser, _, _, mid = queued
    other = written(browser, ("另一場",))
    state = browser.app.state.drafts
    path = ROOT + mid + "/processing"

    async def stream(*args, emit, **kwargs):
        status = browser.get(path).raise_for_status().json()["activity"]
        assert status["phase"] == "text" and status["total"] == 2 and status["done"] == 0
        assert (status["first"], status["last"]) == (1, 2)
        await emit("private text")
        snapshot = browser.get(path).raise_for_status().json()["activity"]
        assert snapshot == {
            **status,
            "phase": "receiving",
            "received": 12,
            "elapsed_ms": snapshot["elapsed_ms"],
        }
        assert snapshot["elapsed_ms"] >= status["elapsed_ms"] >= 0
        assert "activity" not in browser.get(ROOT + other + "/processing").raise_for_status().json()
        raise TimeoutError()

    monkeypatch.setattr(responses, "chat", stream)
    with pytest.raises(TimeoutError):
        asyncio.run(worker.process(state, worker.claim()))
    assert "activity" not in browser.get(path).raise_for_status().json()


def test_background_review_uses_text_only_and_only_minutes_include_writing_preferences(
    queued, monkeypatch
):
    from meethen import workspace_catalog
    from meethen.ai import responses

    from .test_meeting_organize_review import candidate

    browser, _, dispatch, _ = queued
    state = browser.app.state.drafts
    state.configured = True
    settings = worker.workspace_preferences.Preferences(
        ai={"instructions": "style marker"},
        glossary=[{"name": "test term", "note": "glossary marker"}],
    ).model_dump()
    for module in (worker.workspace_preferences, workspace_catalog):
        monkeypatch.setattr(module, "preferences", lambda: settings)
    monkeypatch.setattr(worker.workspace_preferences, "subscription_model", lambda _: "test-model")
    monkeypatch.setattr(workspace_catalog, "record_use", lambda _: None)
    send = AsyncMock(return_value={"content": '{"findings":[]}'})
    monkeypatch.setattr(responses, "chat", send)
    source = Mock(side_effect=AssertionError("unexpected audio access"))
    monkeypatch.setattr(worker.review_audio, "_source", source)
    dispatch.side_effect = lambda _, *args: candidate("synthetic", *args)
    asyncio.run(worker.process(state, worker.claim()))
    send.assert_awaited_once()
    assert json.loads(send.await_args.kwargs["messages"][0]["content"]) == {
        "1": QUESTION,
        "2": ANSWER,
    }
    assert not send.await_args.args[0].instructions
    source.assert_not_called()
    dispatch.assert_awaited_once()
    text = dispatch.await_args.args[0].instructions
    assert "glossary marker" in text and "style marker" in text


@pytest.mark.parametrize("status", ["complete", "paused", "failed", "changed"])
def test_confirm_unflags_without_another_generation(queued, monkeypatch, status):
    from .test_meeting_organize_review import generated, preview

    browser, db, dispatch, mid = queued
    work = worker.claim()
    sid = work.current.sources[-1].id
    finding = Finding(segment_id=sid, quote="同意", reason="否定詞", replacement="不同意")
    check = AsyncMock(return_value=([finding], "text_only"))
    monkeypatch.setattr(worker.review_audio, "review_passages", check)
    asyncio.run(worker.process(browser.app.state.drafts, work))
    manual = generated(browser, preview(browser, mid)["token"])
    assert manual["content"]["summary"]["text"].startswith(worker.PENDING)
    assert dispatch.await_args.args[-1][-1].text.startswith(worker.PENDING)
    path = ROOT + mid
    db.get(Processing, mid).status = status
    db.commit()
    data = (
        browser.post(
            path + "/processing", json=dict(action="keep", segment_id=sid, job_id=work.key)
        )
        .raise_for_status()
        .json()
    )
    assert data["status"] == status
    assert data["review"]["findings"] == []
    assert worker.claim() is None
    assert worker.PENDING not in browser.get(path + "/minutes").json()["content"]["summary"]["text"]
    assert db.get(TranscriptSegment, sid).text == ANSWER


def test_one_fix_does_not_drop_other_findings_or_repeat_a_negation(queued):
    _, db, _, mid = queued
    work = worker.claim()
    sid = work.current.sources[-1].id
    segment = db.get(TranscriptSegment, sid)
    state = db.get(Processing, mid)
    state.review = {
        "findings": [
            dict(segment_id=sid, quote=q, replacement=r, before=ANSWER)
            for q, r in [("同意", "不同意"), ("兩店", "三店")]
        ]
    }
    segment.text = ANSWER.replace("同意", "不同意")
    segment.evidence = {"correction": "revision"}
    corrected(db, mid, [sid], edited={sid: segment})
    assert [(f["quote"], f["revision"]) for f in state.review["findings"]] == [("兩店", "revision")]


def test_retry_after_organizer_failure_reuses_transcript_review(queued, monkeypatch):
    browser, _, dispatch, mid = queued
    work = worker.claim()
    check = AsyncMock(return_value=([], "text_only"))
    monkeypatch.setattr(worker.review_audio, "review_passages", check)
    successful = dispatch.side_effect
    dispatch.side_effect = TimeoutError()
    with pytest.raises(TimeoutError):
        asyncio.run(worker.process(browser.app.state.drafts, work))
    worker._fail(work)
    assert browser.get(ROOT + mid + "/minutes").json() is None
    browser.post(
        ROOT + mid + "/processing",
        json=dict(action="start", job_id=work.key, options=dict(automatic=True)),
    ).raise_for_status()
    dispatch.side_effect = successful
    asyncio.run(worker.process(browser.app.state.drafts, worker.claim()))
    assert check.await_count == 1 and dispatch.await_count == 2
    assert browser.get(ROOT + mid + "/minutes").json()["revision"] == 1


def test_resume_review_and_organizer_batches_after_restart(queued, monkeypatch):
    browser, db, dispatch, mid = queued
    target = ROOT + mid + "/processing"
    first = worker.claim()
    saved = {"scope": "batch", "text": {"done": "validated"}, "audio": {}}

    async def partial(*args, checkpoint, resume, **kwargs):
        if not resume:
            await checkpoint(saved)
            raise TimeoutError()
        assert resume == saved
        return [], "text_only"

    monkeypatch.setattr(worker.review_audio, "review_passages", partial)
    with pytest.raises(TimeoutError):
        asyncio.run(worker.process(browser.app.state.drafts, first))
    worker.recover()

    def restart():
        state = browser.get(target).json()
        assert "resume" not in state
        browser.post(
            target, json=dict(action="start", job_id=state["job_id"], options=state["options"])
        ).raise_for_status()
        return worker.claim()

    second = restart()

    async def interrupted(*args):
        token, model, language, rows, _, _, cache, _, checkpoint = args
        if not cache:
            value = await dispatch(token, model, language, rows)
            value.summary._terms = ["試辦"]
            await checkpoint({(0, 1): value})
            raise TimeoutError()
        assert cache[(0, 1)].summary.terms == ["試辦"]
        return cache[(0, 1)]

    monkeypatch.setattr(worker.minutes_batches, "organize", interrupted)
    with pytest.raises(TimeoutError):
        asyncio.run(worker.process(browser.app.state.drafts, second))
    worker._fail(second)
    assert browser.get(ROOT + mid + "/minutes").json() is None
    asyncio.run(worker.process(browser.app.state.drafts, restart()))
    assert dispatch.await_count == 1
    assert "resume" not in db.get(Processing, mid).job
    assert db.get(Knowledge, mid).terms["summary:0"] == ["試辦"]


def test_same_citations_do_not_swap_siblings_or_force_ambiguous_choice():
    from .test_meeting_organize_review import candidate

    fresh = candidate(
        "synthetic", "test-model", "zh-TW", [worker.minutes.Source(id="s", number=1, text="決議")]
    )
    old = {
        f"decisions:{i}": {"text": text, "citations": ["s"]}
        for i, text in enumerate(["週五上線", "兩家門市試辦"])
    }
    fresh.decisions = [
        worker.minutes.Item(text=t, citations=["s"]) for t in ["三家門市試辦", "週六上線"]
    ]
    assert worker.match(old, fresh)["decisions:1"].text == "三家門市試辦"
    fresh.decisions[0] = fresh.decisions[1]
    assert not worker.match(old, fresh)


def test_keep_is_per_finding_and_unchanged_results_do_not_duplicate(queued, monkeypatch):
    browser, db, _, mid = queued
    path = ROOT + mid
    work = worker.claim()
    sid = work.current.sources[-1].id
    findings = [
        Finding(segment_id=sid, quote=quote, reason="請核對", replacement="")
        for quote in ("兩店", "晚間")
    ]
    monkeypatch.setattr(
        worker.review_audio, "review_passages", AsyncMock(return_value=(findings, "text_only"))
    )
    asyncio.run(worker.process(browser.app.state.drafts, work))
    state = browser.get(path + "/processing").json()
    first, second = state["review"]["findings"]

    def submit(action, finding):
        nonlocal state
        state = (
            browser.post(
                path + "/processing",
                json=dict(
                    action=action, job_id=state["job_id"], segment_id=sid, item_id=finding["id"]
                ),
            )
            .raise_for_status()
            .json()
        )

    submit("keep", second)
    assert len(state["review"]["findings"]) == 1
    assert browser.get(path + "/minutes").json()["revision"] == 1
    submit("keep", first)
    assert browser.get(path + "/minutes").json()["revision"] == 2
    db.get(TranscriptSegment, sid).text = "改成三店"
    corrected(db, mid, [sid])
    row = db.get(Processing, mid)
    row.job = {**row.job, "after": 0}
    db.commit()
    asyncio.run(worker.process(browser.app.state.drafts, worker.claim()))
    saved = browser.get(path + "/minutes").json()
    assert saved["revision"] == 2 and not saved["stale"]


def test_portable_queue_drops_incomplete_outputs_but_keeps_invalidated_citations():
    import sqlite3

    from meethen.backup_archive import portable_processing

    db = sqlite3.connect(":memory:")
    try:
        source = {"changed": ["s1"], "id": "worker", "resume": {"review": {"raw": "partial"}}}
        sql = portable_processing("job", "payload")
        (stored,) = db.execute(
            f"SELECT {sql} FROM (SELECT ? AS payload)", (json.dumps(source),)
        ).fetchone()
        assert json.loads(stored) == {"changed": ["s1"]}
    finally:
        db.close()


def test_manual_minutes_enforce_membership_before_loading_text_and_use_meeting_model(
    queued, monkeypatch
):
    from meethen import minutes_workflow

    from .test_meeting_organize_review import AI

    browser, db, _, mid = queued
    row = db.get(Processing, mid)
    row.options = {**row.options, "model": "test-model"}
    db.commit()
    calls = []
    source = minutes_workflow.selection

    def capture(*args, **kwargs):
        calls.append(True)
        return source(*args, **kwargs)

    monkeypatch.setattr(minutes_workflow, "selection", capture)
    query = dict(meeting_id=mid, language="zh-TW", first=1, last=2)
    response = browser.post(AI + "preview", json={**query, "case_id": "unknown"})
    assert response.status_code == 409
    assert not calls
    preview = browser.post(AI + "preview", json=query).raise_for_status().json()
    assert preview["model"] == "test-model"


def test_hidden_passage_never_reaches_review_or_minutes(queued, monkeypatch):
    from uuid import uuid4

    from .test_meeting_organize_review import AI, generated

    browser, db, dispatch, mid = queued
    path = ROOT + mid
    from meethen.config import get_settings

    monkeypatch.setattr(get_settings(), "text_only", True)
    monkeypatch.setattr(get_settings(), "port", 8438)
    first, second = browser.get(path + "/transcript").json()
    browser.post(
        path + "/transcript-edits",
        json={
            "request_id": str(uuid4()),
            "edits": [
                dict(id=first["id"], before=first["text"], text="", revision=None, hide=True)
            ],
        },
    ).raise_for_status()
    assert browser.get(path + "/processing").json()["coverage"]["available"] == [2]
    preview = (
        browser.post(AI + "preview", json=dict(meeting_id=mid, language="zh-TW", first=1, last=2))
        .raise_for_status()
        .json()
    )
    assert preview["hidden"] == [1] and [p["number"] for p in preview["sources"]] == [2]
    generated(browser, preview["token"])
    assert [p.text for p in dispatch.await_args.args[-1]] == [second["text"]]
    assert [
        item["text"] for item in Library(db, Task(meeting_id=mid)).documents(db, "m0", "transcript")
    ] == [second["text"]]
    row = db.get(Processing, mid)
    row.job = {**row.job, "after": 0}
    db.commit()
    check = AsyncMock(return_value=([], "text_only"))
    monkeypatch.setattr(worker.review_audio, "review_passages", check)
    asyncio.run(worker.process(browser.app.state.drafts, worker.claim()))
    assert check.await_args.args[2] == [(second["id"], second["text"])]
    assert [p.text for p in dispatch.await_args.args[-1]] == [second["text"]]


PROOFREAD = "/api/v1/workspace/ai/proofread"


def manual(browser, mid, **values):
    if values.get("listen"):
        values.setdefault("audio_context", True)
    version = browser.get(ROOT + mid + "/processing").raise_for_status().json()["version"]
    assert version == browser.get(ROOT + mid + "/review-candidates").json()["version"]
    return browser.post(
        PROOFREAD,
        json=dict(meeting_id=mid, version=version, model="test-model", account_id="demo", **values),
    )


@pytest.mark.parametrize("workflow", ["review", "minutes"])
def test_separate_import_stages_and_manual_reuse(queued, monkeypatch, workflow):
    from meethen.ai import responses

    browser, db, dispatch, mid = queued
    path = ROOT + mid
    row = db.get(Processing, mid)
    row.options = {**row.options, "workflow": workflow, "effort": "medium"}
    db.commit()
    check = AsyncMock(return_value={"content": '{"findings":[]}'})
    monkeypatch.setattr(responses, "chat", check)
    work = worker.claim()
    asyncio.run(worker.process(browser.app.state.drafts, work))
    assert dispatch.await_count == int(workflow == "minutes")
    assert check.await_count == int(workflow == "review")
    state = browser.get(path + "/processing").json()
    assert state["status"] == "complete"
    if workflow == "minutes":
        assert state["coverage"]["reviewed"] == []
        assert browser.get(path + "/minutes").json()["revision"] == 1
    else:
        assert state["coverage"]["reviewed"] == [1, 2]
        assert state["review"]["effort"] == "medium"
        assert browser.get(path + "/minutes").json() is None
        manual(browser, mid, effort="high").raise_for_status()
        assert check.await_count == 1
        manual(browser, mid, effort="high", listen=True).raise_for_status()
        # Requesting audio must not resend previously checked text to the text model.
        assert check.await_count == 1
        summary = browser.get(path + "/processing").json()["review"]["recording"]
        assert summary["done"] == 0 and summary["reasons"]
    db.expire_all()
    row = db.get(Processing, mid)
    if workflow == "minutes":
        row.options = {**row.options, "sync": False}
    corrected(db, mid, [work.current.sources[0].id])
    db.commit()
    assert browser.get(path + "/processing").json()["status"] == "changed"
    assert worker.claim() is None


def test_manual_range_then_queued_review_merges_and_keeps_decisions(queued, monkeypatch):
    from meethen.ai import responses

    from .test_meeting_organize_review import AI, preview

    browser, _, dispatch, mid = queued
    path = ROOT + mid + "/processing"
    prior = preview(browser, mid)

    def reply(quote):
        return {
            "content": json.dumps(
                {"findings": [dict(number=1, quote=quote, reason="核對", replacement="")]}
            )
        }

    check = AsyncMock(side_effect=[reply("兩店"), reply("全店"), reply("全店")])
    monkeypatch.setattr(responses, "chat", check)
    assert manual(browser, mid, first=2, last=1).status_code == 422
    assert manual(browser, mid, last=3).status_code == 422
    assert manual(browser, mid, effort="unknown").status_code == 422
    found = manual(browser, mid, first=2).raise_for_status().json()
    assert [item["passage"]["text"] for item in found] == [ANSWER]
    assert json.loads(check.await_args.kwargs["messages"][0]["content"]) == {"1": ANSWER}
    state = browser.get(path).json()
    assert state["coverage"] == {"total": 2, "available": [1, 2], "reviewed": [2], "changed": []}
    finding = state["review"]["findings"][0]
    assert finding["number"] == 2 and finding["before"] == ANSWER
    assert browser.post(AI + "generate", json={"token": prior["token"]}).status_code == 409
    asyncio.run(worker.process(browser.app.state.drafts, worker.claim()))
    assert json.loads(check.await_args.kwargs["messages"][0]["content"]) == {"1": QUESTION}
    assert check.await_count == 2 and dispatch.await_count == 1
    state = browser.get(path).json()
    assert state["coverage"]["reviewed"] == [1, 2]
    assert finding in state["review"]["findings"]
    assert len(state["review"]["findings"]) == 2
    assert len(manual(browser, mid).raise_for_status().json()) == 2
    assert check.await_count == 2
    browser.post(
        path,
        json=dict(
            action="keep",
            job_id=state["job_id"],
            segment_id=finding["segment_id"],
            item_id=finding["id"],
        ),
    ).raise_for_status()
    assert len(manual(browser, mid, reuse=False).raise_for_status().json()) == 1
    assert not browser.get(ROOT + mid + "/review-candidates").json()["items"]
    assert json.loads(check.await_args.kwargs["messages"][0]["content"]) == {"1": QUESTION}
    assert check.await_count == 3


def test_changed_only_and_stale_minutes_preview(desk, monkeypatch):  # noqa: F811
    from meethen.ai import responses

    from .test_meeting_organize_review import AI, preview, written

    browser, db, _ = desk
    mid = written(browser)
    path = ROOT + mid
    check = AsyncMock(return_value={"content": '{"findings":[]}'})
    monkeypatch.setattr(responses, "chat", check)
    old = preview(browser, mid)
    manual(browser, mid).raise_for_status()
    assert browser.post(AI + "generate", json={"token": old["token"]}).status_code == 409
    assert manual(browser, mid, changed_only=True).raise_for_status().json() == []
    assert check.await_count == 1
    segment = db.get(TranscriptSegment, browser.get(path + "/transcript").json()[1]["id"])
    segment.text = "我同意。"
    segment.evidence = {"correction": "new"}
    corrected(db, mid, [segment.id], edited={segment.id: segment})
    db.commit()
    assert browser.get(path + "/processing").json()["coverage"]["changed"] == [2]
    manual(browser, mid, changed_only=True).raise_for_status()
    assert check.await_count == 2
    assert json.loads(check.await_args.kwargs["messages"][0]["content"]) == {"1": "我同意。"}
    state = browser.get(path + "/processing").json()
    assert state["coverage"]["changed"] == []
    assert state["coverage"]["reviewed"] == [1, 2]
    assert browser.get(path + "/minutes").json() is None


@pytest.mark.parametrize("batch", [False, True])
def test_apply_rebases_remaining_findings_without_reusing_audio(desk, monkeypatch, batch):  # noqa: F811
    from uuid import uuid4

    from meethen.ai import responses
    from meethen.config import get_settings

    from .test_meeting_organize_review import written

    browser, db, _ = desk
    mid = written(browser)
    path = ROOT + mid
    monkeypatch.setattr(get_settings(), "text_only", True)
    monkeypatch.setattr(get_settings(), "port", 8438)
    suggestions = [
        dict(number=2, quote=q, replacement=r, reason="核對")
        for q, r in [("同意", "不同意"), ("兩店", "三店"), ("晚間", "")]
    ]
    chat = AsyncMock(return_value={"content": json.dumps(dict(findings=suggestions))})
    monkeypatch.setattr(responses, "chat", chat)
    manual(browser, mid).raise_for_status()
    state = browser.get(path + "/processing").json()
    first, second, last = state["review"]["findings"]
    sid = first["segment_id"]
    saved = db.get(Processing, mid)
    checked = dict(saved.review["checked"])
    checked[sid] = dict(checked[sid], audio="listened", listen=True, clips={"old": "listened"})
    saved.review = dict(saved.review, checked=checked)
    db.commit()
    expected = ANSWER.replace("同意", "不同意")
    ids = [first["id"]]
    if batch:
        expected = expected.replace("兩店", "三店")
        ids.insert(0, second["id"])
    rid = str(uuid4())
    edit = dict(id=sid, before=ANSWER, revision=None, text=expected, finding_ids=ids)

    def apply(**override):
        return browser.post(
            path + "/transcript-edits", json=dict(request_id=rid, edits=[{**edit, **override}])
        )

    assert apply(text=expected + "額外文字").status_code == 409
    assert apply(finding_ids=["unknown"]).status_code == 409
    assert apply(finding_ids=ids + ids).status_code == 409
    assert apply().raise_for_status().json() == apply().raise_for_status().json()
    current = browser.get(path + "/processing").json()
    assert current["review"]["id"] != state["review"]["id"]
    assert current["review"]["recording"]["done"] == 0
    remaining = current["review"]["findings"]
    assert [f["quote"] for f in remaining] == (["晚間"] if batch else ["兩店", "晚間"])
    assert last["id"] == remaining[-1]["id"]
    assert all(f["revision"] == rid and f["before"] == expected for f in remaining)
    assert all(f["audio"] == "text_only" for f in remaining)
    assert current["coverage"]["changed"] == [] and current["coverage"]["reviewed"] == [1, 2]
    assert manual(browser, mid).raise_for_status().json()[0]["passage"]["text"] == expected
    assert chat.await_count == 1
    single = dict(first=2, last=2, listen=True, audio_action="single")
    assert manual(browser, mid, **single, review_id=state["review"]["id"]).status_code == 409
    manual(browser, mid, **single, review_id=current["review"]["id"]).raise_for_status()
    assert chat.await_count == 1


@pytest.mark.parametrize("keep", [False, True])
def test_single_clip_after_an_older_edit_uses_live_text_and_rechecks_neighbours(
    desk,  # noqa: F811
    monkeypatch,
    keep,
):
    from uuid import uuid4

    from meethen import transcript_review
    from meethen.ai import responses
    from meethen.config import get_settings

    from .test_meeting_organize_review import written

    browser, db, _ = desk
    mid = written(browser, (QUESTION, ANSWER, "略過", "接著討論流程"))
    written(browser, ("其他會議",))
    path = ROOT + mid
    monkeypatch.setattr(get_settings(), "text_only", True)
    monkeypatch.setattr(get_settings(), "port", 8438)
    suggestions = [
        dict(number=1, quote=q, replacement=r, reason="核對")
        for q, r in [("同意", "不同意"), ("兩店", "三店")]
    ]
    if keep:
        suggestions.append(dict(number=1, quote="晚間", replacement="", reason="核對"))
    chat = AsyncMock(return_value={"content": json.dumps(dict(findings=suggestions))})
    monkeypatch.setattr(responses, "chat", chat)
    manual(browser, mid, first=2, last=2).raise_for_status()
    first, second, third, _ = browser.get(path + "/transcript").json()
    updated = ANSWER.replace("同意", "不同意")
    browser.post(
        path + "/transcript-edits",
        json=dict(
            request_id=str(uuid4()),
            edits=[
                dict(id=second["id"], before=ANSWER, text=updated, revision=None),
                dict(id=third["id"], before=third["text"], text="", hide=True, revision=None),
            ],
        ),
    ).raise_for_status()
    state = browser.get(path + "/processing").json()
    if keep:
        state = (
            browser.post(
                path + "/processing",
                json=dict(
                    action="keep",
                    job_id=state["job_id"],
                    segment_id=second["id"],
                    item_id=state["review"]["findings"][-1]["id"],
                ),
            )
            .raise_for_status()
            .json()
        )
    assert state["coverage"]["changed"] == [2]
    assert [f["audio"] for f in state["review"]["findings"]] == ["updated"]

    async def compare(token, name, passages, **kwargs):
        assert passages == [(second["id"], updated)]
        assert list(kwargs["transcript"].values()) == [QUESTION, updated, "接著討論流程"]
        assert [f.quote for f in kwargs["reused"][second["id"]]] == ["兩店"]
        db.get(TranscriptSegment, first["id"]).text = "改變上下文"
        db.commit()
        await kwargs["check"]()
        pytest.fail("A neighbouring passage changed before sending")

    single = dict(
        first=2, last=2, listen=True, audio_action="single", review_id=state["review"]["id"]
    )
    with monkeypatch.context() as guard:
        guard.setattr(transcript_review, "review_passages", compare)
        result = manual(browser, mid, **single)
    assert result.status_code == 409 and chat.await_count == 1
    assert browser.get(path + "/processing").json()["review"] == state["review"]
    result = manual(browser, mid, **single).raise_for_status()
    assert result.headers["X-Meethen-Audio"] == "unverified" and chat.await_count == 1
    assert browser.get(path + "/processing").json()["coverage"] == state["coverage"]
    chat.return_value = {"content": '{"findings":[]}'}
    manual(browser, mid, changed_only=True).raise_for_status()
    assert chat.await_count == 2
    assert json.loads(chat.await_args.kwargs["messages"][0]["content"]) == {"1": updated}
    assert browser.get(path + "/processing").json()["coverage"]["reviewed"] == [2]


def test_one_off_review_can_override_defaults_but_not_local_only(queued, monkeypatch):
    from meethen.ai import responses

    browser, db, _, mid = queued
    row = db.get(Processing, mid)
    row.options = {"model": "other", "local_only": True}
    db.commit()
    check = AsyncMock(return_value={"content": '{"findings":[]}'})
    monkeypatch.setattr(responses, "chat", check)
    assert manual(browser, mid, listen=True).status_code == 403
    check.assert_not_awaited()
    row.options = {"model": "other"}
    db.commit()
    assert manual(browser, mid, listen=True, audio_context=False).status_code == 409
    check.assert_not_awaited()
    attempt = manual(browser, mid, listen=True, effort="high").raise_for_status()
    assert attempt.headers["X-Meethen-Audio"] == "unverified"
    state = browser.get(ROOT + mid + "/processing").json()
    assert state["options"]["model"] == "other"
    assert not state["options"]["listen"]
    assert state["review"]["listen"] and state["review"]["model"] == "test-model"


def test_portable_processing_disables_future_sync_and_preserves_local_only():
    import sqlite3

    from meethen.backup_archive import portable_processing

    db = sqlite3.connect(":memory:")
    try:
        options = {"automatic": True, "sync": True, "local_only": True}
        sql = portable_processing("options", "payload")
        (stored,) = db.execute(
            f"SELECT {sql} FROM (SELECT ? AS payload)", (json.dumps(options),)
        ).fetchone()
        assert json.loads(stored) == {"automatic": False, "sync": False, "local_only": True}
    finally:
        db.close()


def test_restoring_hidden_passage_requires_review_and_keeps_original_numbers(desk, monkeypatch):  # noqa: F811
    from uuid import uuid4

    from meethen.ai import responses
    from meethen.config import get_settings

    from .test_meeting_organize_review import written

    browser, _, _ = desk
    mid = written(browser)
    path = ROOT + mid
    monkeypatch.setattr(get_settings(), "text_only", True)
    monkeypatch.setattr(get_settings(), "port", 8438)
    check = AsyncMock(return_value={"content": '{"findings":[]}'})
    monkeypatch.setattr(responses, "chat", check)
    manual(browser, mid).raise_for_status()
    first = browser.get(path + "/transcript").json()[0]
    rid = str(uuid4())
    browser.post(
        path + "/transcript-edits",
        json=dict(
            request_id=rid,
            edits=[dict(id=first["id"], before=first["text"], text="", hide=True, revision=None)],
        ),
    ).raise_for_status()
    state = browser.get(path + "/processing").json()
    assert state["coverage"] == {"total": 2, "available": [2], "reviewed": [2], "changed": []}
    manual(browser, mid, first=2, last=2).raise_for_status()
    assert check.await_count == 1
    browser.post(
        path + "/transcript-edits",
        json=dict(
            request_id=str(uuid4()),
            edits=[dict(id=first["id"], before="", text=first["text"], revision=rid)],
        ),
    ).raise_for_status()
    assert browser.get(path + "/processing").json()["coverage"]["changed"] == [1]
    manual(browser, mid, changed_only=True).raise_for_status()
    assert check.await_count == 2
    assert json.loads(check.await_args.kwargs["messages"][0]["content"]) == {"1": QUESTION}


def test_sync_after_manual_adoption_only_updates_cited_range(queued):
    from .test_meeting_organize_review import AI, generated, preview

    browser, db, dispatch, mid = queued
    row = db.get(Processing, mid)
    row.options = {"automatic": False, "sync": True, "workflow": "review"}
    row.status = "idle"
    db.commit()
    token = preview(browser, mid, first=2, last=2)["token"]
    browser.post(AI + "save", json=generated(browser, token)).raise_for_status()
    db.expire_all()
    first, second = browser.get(ROOT + mid + "/transcript").json()
    corrected(db, mid, [first["id"]])
    db.commit()
    assert db.get(Processing, mid).status != "queued"
    corrected(db, mid, [second["id"]])
    row = db.get(Processing, mid)
    assert row.status == "queued"
    row.job = {**row.job, "after": 0}
    db.commit()
    trigger = worker.claim()
    assert trigger.first == trigger.last == 2
    asyncio.run(worker.process(browser.app.state.drafts, trigger))
    assert dispatch.await_count == 2
    assert [s.text for s in dispatch.await_args.args[-1]] == [second["text"]]


def test_imported_minutes_disable_sync_even_with_explicit_model(queued):
    browser, db, _, _ = queued
    policy = dict(automatic=True, sync=True, workflow="both", model="test-model")
    mid = (
        browser.post(
            "/api/v1/written-records",
            json={"title": "既有紀錄", "kind": "minutes", "passages": [{"text": "已結案"}]},
            headers={"X-Meethen-Process": json.dumps(policy)},
        )
        .raise_for_status()
        .json()["id"]
    )
    row = db.get(Processing, mid)
    assert row.status == "idle" and row.options["model"] == "test-model"
    assert not row.options["automatic"] and not row.options["sync"]


@pytest.fixture
def marked(queued, monkeypatch):
    browser, db, dispatch, mid = queued
    work = worker.claim()
    sid = work.current.sources[-1].id
    finding = Finding(segment_id=sid, quote="同意", reason="核對", replacement="不同意")
    monkeypatch.setattr(
        worker.review_audio, "review_passages", AsyncMock(return_value=([finding], "text_only"))
    )
    asyncio.run(worker.process(browser.app.state.drafts, work))
    path = ROOT + mid
    content = browser.get(path + "/minutes").json()["content"]
    content["summary"]["text"] = "【待確認】04:50｜合理調整制度。【待確認】保留手動文字。"
    browser.post(
        path + "/minutes", json={"expected_revision": 1, "content": content}
    ).raise_for_status()
    return browser, db, dispatch, mid, sid


def test_confirm_saved_point_removes_only_its_markers_and_protects_pending_source(marked):
    browser, db, dispatch, mid, sid = marked
    path = ROOT + mid
    state = browser.get(path + "/processing").json()
    pending = next(p for p in state["pending"] if p["location"] == "summary:0")
    assert pending["unresolved"] == pending["citations"] == [sid]
    payload = dict(action="confirm", job_id=state["job_id"], item_id=pending["id"])
    after = browser.post(path + "/processing", json=payload).raise_for_status().json()
    assert after["review"]["findings"] == state["review"]["findings"]
    assert all(p["location"] != "summary:0" for p in after["pending"])
    before = browser.get(path + "/minutes?revision=2").json()["content"]
    assert before["summary"]["text"] == pending["text"]
    saved = browser.get(path + "/minutes").json()
    assert saved["revision"] == 3 and "summary:0" in saved["protected"]
    before["summary"]["text"] = "04:50｜合理調整制度。保留手動文字。"
    assert saved["content"] == before
    assert browser.post(path + "/processing", json=payload).status_code == 409
    assert dispatch.await_count == 1 and worker.claim() is None
    assert db.get(Processing, mid).items["summary:0"]["manual"]


def test_stale_proposal_can_be_declined_but_never_applied(marked):
    browser, db, dispatch, mid, sid = marked
    path = ROOT + mid
    row = db.get(Processing, mid)
    meta = row.items["summary:0"]
    row.items = {
        **row.items,
        "summary:0": {
            **meta,
            "suggestion": {
                "id": "old",
                "previous": "更早的標題",
                "text": "舊的建議",
                "citations": [sid],
                "sources": {},
            },
        },
    }
    db.commit()
    state = browser.get(path + "/processing").json()
    (suggestion,) = state["suggestions"]
    retain = dict(action="retain", job_id=state["job_id"], item_id=suggestion["id"])
    assert browser.post(path + "/processing", json={**retain, "action": "apply"}).status_code == 409
    after = browser.post(path + "/processing", json=retain).raise_for_status().json()
    assert suggestion["stale"] and suggestion["unresolved"] == [sid]
    assert all(p["location"] != "summary:0" for p in state["pending"])
    assert not after["suggestions"]
    assert (
        browser.get(path + "/minutes").json()["content"]["summary"]["text"]
        == "04:50｜合理調整制度。保留手動文字。"
    )
    assert dispatch.await_count == 1


def test_keep_while_sync_running_fences_out_old_results(marked):
    browser, db, dispatch, mid, sid = marked
    path = ROOT + mid
    first, _ = browser.get(path + "/transcript").json()
    db.get(TranscriptSegment, first["id"]).text = "其他分店也可以嗎？"
    corrected(db, mid, [first["id"]])
    row = db.get(Processing, mid)
    row.job = {**row.job, "after": 0}
    db.commit()
    old = worker.claim()
    state = browser.get(path + "/processing").json()
    payload = dict(action="keep", job_id=state["job_id"], segment_id=sid)
    after = browser.post(path + "/processing", json=payload).raise_for_status().json()
    assert state["syncing"] and after["syncing"] and after["status"] == "queued"
    assert not after["review"]["findings"]
    assert browser.get(path + "/minutes").json()["stale"]
    with pytest.raises(HTTPException):
        worker._check(old)
    db.expire_all()
    row = db.get(Processing, mid)
    row.job = {**row.job, "after": 0}
    db.commit()
    asyncio.run(worker.process(browser.app.state.drafts, worker.claim()))
    latest = browser.get(path + "/minutes").json()
    assert not latest["stale"] and dispatch.await_count == 2
    assert worker.PENDING not in latest["content"]["decisions"][0]["text"]
    assert latest["content"]["summary"]["text"].startswith(worker.PENDING)
    assert not browser.get(path + "/processing").json()["review"]["findings"]


def test_second_edit_during_sync_is_retained_and_blocks_a_late_result(marked, monkeypatch):
    from uuid import uuid4

    from meethen.config import get_settings

    browser, db, _, mid, _ = marked
    path = ROOT + mid
    monkeypatch.setattr(get_settings(), "text_only", True)
    monkeypatch.setattr(get_settings(), "port", 8438)
    first, second = browser.get(path + "/transcript").json()

    def edit(source, text):
        return browser.post(
            path + "/transcript-edits",
            json={
                "request_id": str(uuid4()),
                "edits": [dict(id=source["id"], before=source["text"], revision=None, text=text)],
            },
        )

    edit(first, "全店都同意嗎？").raise_for_status()
    row = db.get(Processing, mid)
    row.job = {**row.job, "after": 0}
    db.commit()
    old = worker.claim()
    edit(second, "不同意。").raise_for_status()
    with pytest.raises(HTTPException):
        worker._check(old)
    assert edit(second, "來遲的修訂").status_code == 409
    db.expire_all()
    assert set(row.job["changed"]) == {first["id"], second["id"]}
    assert row.status == "queued" and row.job["id"] != old.key
    assert browser.get(path + "/minutes").json()["revision"] == 2
    assert browser.get(path + "/transcript").json()[1]["text"] == "不同意。"


def test_confirm_rejects_old_card_and_preserves_stale_scope_after_hiding_all(marked):
    browser, db, _, mid, _ = marked
    path = ROOT + mid
    endpoint = path + "/processing"
    before = browser.get(endpoint).json()
    old = next(p for p in before["pending"] if p["location"] == "summary:0")
    row = db.get(Processing, mid)
    row.options = {**row.options, "sync": False}
    edited = {}
    for item in browser.get(path + "/transcript").json():
        seg = db.get(TranscriptSegment, item["id"])
        seg.text = ""
        seg.evidence = {"correction": "hidden"}
        edited[seg.id] = seg
    corrected(db, mid, list(edited), edited=edited)
    db.commit()
    state = browser.get(endpoint).json()
    payload = dict(action="confirm", job_id=state["job_id"], item_id=old["id"])
    assert browser.post(endpoint, json=payload).status_code == 409
    fresh = next(p for p in state["pending"] if p["location"] == "summary:0")
    browser.post(endpoint, json={**payload, "item_id": fresh["id"]}).raise_for_status()
    saved = browser.get(path + "/minutes").json()
    assert saved["stale"] and "summary:0" in saved["protected"]
    assert worker.PENDING not in saved["content"]["summary"]["text"]
    assert not saved["sources"] and worker.claim() is None


def test_keep_hidden_group_is_atomic_and_versioned(queued, monkeypatch):
    browser, _, _, mid = queued
    work = worker.claim()
    findings = [
        Finding(segment_id=s.id, quote=s.text, reason="疑似誤辨", replacement="", hide=True)
        for s in work.current.sources[:2]
    ]
    monkeypatch.setattr(
        worker.review_audio, "review_passages", AsyncMock(return_value=(findings, "text_only"))
    )
    asyncio.run(worker.process(browser.app.state.drafts, work))
    path = ROOT + mid + "/processing"
    state = browser.get(path).json()
    ids = [f["id"] for f in state["review"]["findings"]]
    assert len(ids) == 2
    body = dict(action="keep", job_id=state["job_id"], keep_ids=ids)
    assert browser.post(path, json={**body, "keep_ids": [ids[0], "missing"]}).status_code == 409
    assert len(browser.get(path).json()["review"]["findings"]) == 2
    assert not browser.post(path, json=body).raise_for_status().json()["review"]["findings"]
    assert browser.post(path, json=body).status_code == 409


def test_audio_retry_requires_the_displayed_review(queued, monkeypatch):
    from meethen.ai import responses

    browser, _, _, mid = queued
    check = AsyncMock(return_value={"content": '{"findings":[]}'})
    monkeypatch.setattr(responses, "chat", check)
    asyncio.run(worker.process(browser.app.state.drafts, worker.claim()))
    current = browser.get(ROOT + mid + "/processing").json()["review"]["id"]
    for token in [None, "other"]:
        assert (
            manual(browser, mid, listen=True, audio_action="retry", review_id=token).status_code
            == 409
        )
    manual(browser, mid, listen=True, audio_action="retry", review_id=current).raise_for_status()
    assert check.await_count == 1


def test_codex_opt_in_never_overrides_local_only(queued, monkeypatch):
    from meethen import codex_transport

    browser, db, _, mid = queued
    destination = {"model": "voice", "generation": "a" * 64}
    lookup = Mock(return_value=[])
    monkeypatch.setattr(codex_transport, "executables", lookup)
    assert manual(browser, mid, codex_audio=destination).status_code == 422
    row = db.get(Processing, mid)
    row.options = {**row.options, "local_only": True}
    db.commit()
    assert manual(browser, mid, codex_audio=destination, listen=True).status_code == 403
    lookup.assert_not_called()
    path = "/api/v1/workspace/ai/codex-audio"
    assert browser.post(path, json={}, headers={"X-Meethen-Draft": "0"}).status_code == 403
    assert browser.post(path, json={}).json()["status"] == "codex_missing"


@pytest.mark.parametrize("authorized", [False, True])
@pytest.mark.parametrize("field", ["audio_model", "audio_generation"])
def test_audio_import_rechecks_bound_account_even_for_older_jobs(
    queued, monkeypatch, authorized, field
):
    browser, db, _, mid = queued
    row = db.get(Processing, mid)
    row.options = {
        **row.options,
        "workflow": "review",
        "listen": True,
        "audio_model": "test-model",
        "audio_generation": "demo",
        **({"audio_context": True} if authorized else {}),
        field: "previous",
    }
    db.commit()
    review = AsyncMock()
    monkeypatch.setattr(worker.review_audio, "review_passages", review)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(worker.process(browser.app.state.drafts, worker.claim()))
    assert exc.value.detail == "subscription_changed"
    review.assert_not_called()


@pytest.mark.parametrize("authorized", [False, True])
def test_codex_import_reuses_original_text_destination(queued, monkeypatch, authorized):
    browser, db, _, mid = queued
    row = db.get(Processing, mid)
    choice = {"model": "voice", "generation": "a" * 64}
    row.options = {
        **row.options,
        "listen": True,
        "audio_context": authorized,
        "audio_model": "test-model",
        "audio_generation": "demo",
        "codex_audio": choice,
        "workflow": "review",
    }
    db.commit()
    review = AsyncMock(return_value=([], "unverified"))
    monkeypatch.setattr(worker.review_audio, "review_passages", review)
    asyncio.run(worker.process(browser.app.state.drafts, worker.claim()))
    assert review.await_args.args[1] == "test-model"
    assert review.await_args.kwargs["codex"].model_dump() == choice
    assert review.await_args.kwargs["listen"] is authorized
    nearby = review.await_args.kwargs["transcript"]
    if authorized:
        assert list(nearby.values()) == [QUESTION, ANSWER]
    else:
        assert nearby is None
