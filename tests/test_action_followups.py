from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from meethen import db, deletion
from meethen.config import get_settings
from meethen.main import app
from meethen.models import ActionItem, Decision, EntityRevision, TranscriptSegment
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

BASE = "/api/v1/action-items"
CREATE = f"{BASE}/from-passage"
MESSAGE = "報表已寄，\n法務還沒約。"
Json = dict[str, Any]


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    settings = get_settings()
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{tmp_path / 'actions.db'}")
    monkeypatch.setattr(settings, "embedded_worker", False)
    engine = db._build_engine()
    sessions = sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(db, "engine", engine)
    monkeypatch.setattr(db, "SessionLocal", sessions)
    monkeypatch.setattr(deletion, "SessionLocal", sessions)
    try:
        with TestClient(app) as api:
            yield api
    finally:
        engine.dispose()


def _passage(client: TestClient, title: str) -> tuple[str, str]:
    data = {"title": title, "passages": [{"text": "本週寄出報表並聯絡法務。", "speaker": "阿芳"}]}
    mid = client.post("/api/v1/written-records", json=data).json()["id"]
    sid = client.get(f"/api/v1/meetings/{mid}/transcript").json()[0]["id"]
    return mid, sid


def _create(sid: str, task: str = "尖峰報表") -> Json:
    return {"segment_id": sid, "task": task, "request_id": str(uuid4()), "confirmed": True}


def _progress(item: Json) -> Json:
    return {
        "body": MESSAGE,
        "expected_updated_at": item["updated_at"],
        "request_id": str(uuid4()),
        "confirmed": True,
    }


def test_private_action_needs_no_meeting_and_cannot_leak_to_a_case(client: TestClient) -> None:
    mid, sid = _passage(client, "公開說明")
    folder = client.post("/api/v1/cases", json={"title": "甲", "meeting_ids": [mid]}).json()
    scope = {"case_id": folder["id"]}
    request = {
        "request_id": str(uuid4()),
        "confirmed": True,
        "task": "  整理私人筆記 ",
        "assignee": "小李",
        "due_date": "2027-02-28",
    }
    for invalid in (scope, {"segment_id": sid}, {"task": " "}, {"confirmed": False}):
        assert client.post(BASE, json=request | invalid).status_code == 422
    assert client.post(BASE, params=scope, json=request).status_code == 422
    task = client.post(BASE, json=request).raise_for_status().json()
    assert client.post(BASE, json=request).json() == task
    assert task["meeting_id"] is None and task["case_id"] is None
    assert task["evidence_segment_ids"] == [] and task["review_status"] == "confirmed"
    assert task["task"] == request["task"].strip() and task["assignee"] == "小李"
    assert task["due_date"] == request["due_date"] and task["workflow_status"] == "open"
    assert client.get(BASE).json() == [task]
    path = f"{BASE}/{task['id']}"
    assert client.get(path).json() == task
    assert client.get(BASE, params=scope).json() == []
    assert client.get(path, params=scope).status_code == 404
    assert client.get(path + "/history", params=scope).status_code == 404
    assert client.patch(path, json=scope | {"task": "誤改"}).status_code == 404
    assert client.post(path + "/progress", json=scope | _progress(task)).status_code == 404
    search = client.get("/api/v1/search", params=scope | {"q": task["task"]}).json()
    assert search["action_items"] == []
    (entry,) = client.get(path + "/history").json()
    assert entry["action"] == "manual" and not entry["source_missing"] and not entry["sources"]
    assert entry["before"] == {} and entry["after"]["task"] == task["task"]
    reported = client.post(path + "/progress", json=_progress(task)).raise_for_status().json()
    client.delete(f"/api/v1/meetings/{mid}/permanent?delete_related=true").raise_for_status()
    assert client.get(BASE).json() == [reported]


def test_changed_source_alert_preserves_task_and_progress(client: TestClient) -> None:
    from meethen.processing_tables import Processing

    mid, sid = _passage(client, "核對待辦")
    item = client.post(CREATE, json=_create(sid)).raise_for_status().json()
    state = (
        client.post(f"{BASE}/{item['id']}/progress", json=_progress(item)).raise_for_status().json()
    )
    with db.SessionLocal.begin() as session:
        session.add(Processing(meeting_id=mid, review={"findings": [{"segment_id": sid}]}))
    assert client.get(BASE).json() == [dict(state, source_pending=True)]
    with db.SessionLocal.begin() as session:
        session.get(Processing, mid).review = {}
        key = str(uuid4())
        session.add(
            EntityRevision(id=key, entity_type="transcript", entity_id=mid, action="correct")
        )
        session.get(TranscriptSegment, sid).evidence = {"correction": key}
    assert client.get(BASE).json() == [dict(state, source_pending=True)]


def test_explicit_creation_retries_and_original_citation(client: TestClient) -> None:
    mid, sid = _passage(client, "板橋")
    request = _create(sid)
    for invalid in (
        {"confirmed": False},
        {"confirmed": 1},
        {"task": " "},
        {"segment_id": "missing"},
        {"due_date": "2026-02-30"},
        {"assignee": "人" * 161},
        {"review_status": "draft"},
    ):
        assert client.post(CREATE, json={**request, **invalid}).status_code == 422
    assert client.get(BASE).json() == []
    with ThreadPoolExecutor(max_workers=2) as pool:
        retries = [pool.submit(client.post, CREATE, json=request) for _ in range(2)]
        a, b = [future.result().json() for future in retries]
    assert [a] == client.get(BASE).json() and a == b
    assert a["meeting_id"] == mid and a["evidence_segment_ids"] == [sid]
    assert a["review_status"] == "confirmed" and a["workflow_status"] == "open"
    assert a["assignee"] is None and a["due_date"] is None and a["followup"] is None
    assert client.post(CREATE, json={**request, "task": "改名"}).status_code == 409
    (entry,) = client.get(f"{BASE}/{a['id']}/history").json()
    assert entry["action"] == "create" and entry["before"] == {}
    assert entry["sources"][0]["segment_id"] == sid
    assert entry["sources"][0]["locator"] == "§ 1"
    assert entry["sources"][0]["start_ms"] is None


def test_progress_survives_finishing_and_reopening_one_task(client: TestClient) -> None:
    mid, sid = _passage(client, "板橋")
    a = client.post(CREATE, json=_create(sid)).json()
    b = client.post(CREATE, json=_create(sid, "約法務")).json()
    path = f"{BASE}/{a['id']}"
    url = path + "/progress"
    progress = _progress(a)
    first = client.post(url, json=progress).raise_for_status().json()
    assert first["updated_at"] != a["updated_at"]
    note = first["followup"]
    assert set(note) == {"report_id", "body", "created_at"}
    assert note["created_at"] == first["updated_at"]
    assert note["body"] == MESSAGE and note["report_id"] == progress["request_id"]
    assert first["workflow_status"] == "open"
    assert client.post(url, json=progress | {"body": "誤改"}).status_code == 409
    assert client.post(f"{BASE}/{b['id']}/progress", json=progress).status_code == 409
    assert client.post(url, json=progress).json() == first
    with db.SessionLocal() as session:
        revision = session.get(EntityRevision, progress["request_id"])
        assert revision and revision.entity_id == a["id"] and revision.after == {"body": MESSAGE}
    done = client.patch(path, json={"workflow_status": "done"}).raise_for_status().json()
    assert done["workflow_status"] == "done" and done["followup"] == note
    assert client.post(url, json=progress).json() == done
    assert client.post(url, json=_progress(done)).status_code == 409
    all_rows = {item["id"]: item for item in client.get(BASE).json()}
    assert all_rows == {a["id"]: done, b["id"]: b}
    detail = client.get(f"/api/v1/meetings/{mid}").json()
    assert {item["id"]: item for item in detail["action_items"]} == all_rows
    reopened = client.patch(path, json={"workflow_status": "open"}).raise_for_status().json()
    assert reopened["workflow_status"] == "open" and reopened["followup"] == note
    assert client.get(path).json() == reopened
    assert client.post(url, json=progress).json() == reopened
    entries = client.get(path + "/history").json()
    assert [r["action"] for r in entries] == ["create", "report", "update", "update"]
    assert [r["report_body"] for r in entries] == [None, MESSAGE, None, None]
    assert entries[1]["report_id"] == progress["request_id"] and not entries[1]["sources"]
    assert entries[1]["before"] == entries[1]["after"] == {}
    assert entries[2]["before"] == entries[3]["after"] == {"workflow_status": "open"}
    assert entries[2]["after"] == entries[3]["before"] == {"workflow_status": "done"}


def test_progress_rejects_extra_fields_and_preserves_existing_workflow(client: TestClient) -> None:
    _, sid = _passage(client, "追蹤")
    task = client.post(CREATE, json=_create(sid)).json()
    path = f"{BASE}/{task['id']}"
    current = client.patch(path, json={"workflow_status": "in_progress"}).json()
    url = path + "/progress"
    for extra in (
        {"status": "submitted"},
        {"entries": [{"action_id": task["id"]}]},
        {"decision": "accept"},
        {"body": "   "},
        {"confirmed": False},
    ):
        assert client.post(url, json=_progress(current) | extra).status_code == 422
    assert client.get(path).json() == current
    updated = client.post(url, json=_progress(current)).raise_for_status().json()
    assert updated["workflow_status"] == "in_progress"
    rejected = client.patch(path, json={"review_status": "rejected"}).raise_for_status().json()
    assert rejected["followup"] == updated["followup"]
    assert client.post(url, json=_progress(rejected)).status_code == 409


def test_scope_and_stale_writes_are_rejected(client: TestClient) -> None:
    mid, sid = _passage(client, "甲會議")
    _, outside = _passage(client, "乙會議")
    folder = client.post("/api/v1/cases", json={"title": "甲案", "meeting_ids": [mid]}).json()
    scope = {"case_id": folder["id"]}
    assert client.post(CREATE, params=scope, json=_create(outside)).status_code == 422
    assert client.post(CREATE, json={**_create(outside), **scope}).status_code == 422
    a = client.post(CREATE, json={**_create(sid), **scope}).json()
    b = client.post(CREATE, json=_create(outside)).json()
    assert client.get(BASE, params=scope).json() == [a]
    assert client.get(BASE, params={"case_id": "missing"}).status_code == 404
    request = _progress(b)
    outside_path = f"{BASE}/{b['id']}"
    assert client.post(outside_path + "/progress", params=scope, json=request).status_code == 404
    assert client.post(outside_path + "/progress", json=request | scope).status_code == 404
    client.patch(outside_path, json={"assignee": "新負責人"}).raise_for_status()
    assert client.post(outside_path + "/progress", json=request).status_code == 409
    assert client.get(BASE, params=scope).json() == [a]
    with db.SessionLocal() as session:
        assert session.get(EntityRevision, request["request_id"]) is None
    url = f"{BASE}/{a['id']}"
    reported = client.post(url + "/progress", json=_progress(a) | scope).json()
    done = {"workflow_status": "done"}
    assert client.patch(url, json=done | {"case_id": "other"}).status_code == 404
    assert client.get(url, params={"case_id": "missing"}).status_code == 404
    assert client.get(url, params=scope).json() == reported
    completed = client.patch(url, json=done | scope).raise_for_status().json()
    assert completed["workflow_status"] == "done" and completed["followup"] == reported["followup"]


def test_one_meeting_two_cases_keeps_tasks_and_report_text_in_their_origin(
    client: TestClient,
) -> None:
    mid, sid = _passage(client, "共同會議")
    second_mid, segment = _passage(client, "另一次討論")

    def folder(title: str, ids: list[str]) -> Json:
        return client.post("/api/v1/cases", json={"title": title, "meeting_ids": ids}).json()

    a = folder("甲", [mid, second_mid])
    b = folder("乙", [mid, second_mid])
    c = folder("丙", [second_mid])
    scope = {"case_id": a["id"]}
    other = {"case_id": b["id"]}
    outside = {"case_id": c["id"]}
    source = f"/api/v1/meetings/{mid}"
    shared = client.post(CREATE, json=_create(sid, "共用事項")).json()
    assert shared["case_id"] is None
    create = _create(sid, "甲案限定") | scope
    initial = {key: value for key, value in create.items() if key != "case_id"}
    mine = client.post(CREATE, params=scope, json=initial).raise_for_status().json()
    assert client.post(CREATE, params=other, json=create).status_code == 422
    theirs = client.post(CREATE, json=_create(sid, "乙案限定") | other).json()
    assert mine["case_id"] == a["id"] and theirs["case_id"] == b["id"]
    assert client.get(BASE, params=scope).json() == [mine, shared]
    assert client.get(BASE, params=other).json() == [theirs, shared]
    assert client.get(BASE, params=outside).json() == []
    assert client.get(BASE, params=other | {"query": "甲案限定"}).json() == []
    progress = f"{BASE}/{mine['id']}/progress"
    data = _progress(mine) | scope
    reported = client.post(progress, json=data).json()
    assert client.post(progress, json=data).json() == reported
    retry = {key: value for key, value in data.items() if key != "case_id"}
    assert client.post(progress, params=scope, json=retry).json() == reported
    assert client.post(progress, params=other, json=data).status_code == 422
    assert client.post(progress, params=other, json=retry).status_code == 404
    assert client.post(CREATE, json=create).json() == reported
    assert client.get(source).json()["action_items"] == [shared]
    detail = client.get(source, params=other).json()["action_items"]
    assert {row["id"]: row for row in detail} == {row["id"]: row for row in (shared, theirs)}
    assert client.get(source, params=outside).status_code == 404
    detail = client.get(source, params=scope).json()["action_items"]
    assert reported in detail and theirs not in detail
    search = "/api/v1/search"
    assert len(client.get(search, params=scope | {"q": "甲案限定"}).json()["action_items"]) == 1
    assert client.get(search, params=other | {"q": "甲案限定"}).json()["action_items"] == []
    assert client.get(BASE, params=other).json() == [theirs, shared]
    assert len(client.get(BASE).json()) == 3
    url = f"{BASE}/{mine['id']}"
    assert client.get(url, params=scope).json() == reported
    assert client.get(url).json() == reported
    for suffix in ("", "/history"):
        assert client.get(url + suffix, params=other).status_code == 404
    assert client.patch(url, params=other, json={"task": "錯案"}).status_code == 404
    assert client.patch(url, json=other | {"task": "錯案"}).status_code == 404
    amend = {
        "request_id": str(uuid4()),
        "segment_id": segment,
        "expected_updated_at": reported["updated_at"],
        "expected": {key: reported[key] for key in ("task", "assignee", "due_date")},
        "changes": {"assignee": "錯案"},
    }
    assert client.post(url + "/amend", json=amend | other).status_code == 404
    assert client.post(url + "/amend", params=other, json=amend).status_code == 404
    assert client.post(url + "/amend", params=other, json=amend | scope).status_code == 422
    assert client.post(progress, json=_progress(reported) | other).status_code == 404
    assert client.patch(url, json=other | {"workflow_status": "done"}).status_code == 404
    assert (
        client.patch(url, params=scope, json=other | {"workflow_status": "open"}).status_code == 422
    )
    assert client.get(BASE, params=scope).json() == [reported, shared]
    notes = client.patch(source, params=scope, json={"summary": "共用會議筆記"})
    notes.raise_for_status()
    assert {row["id"] for row in notes.json()["action_items"]} == {reported["id"], shared["id"]}
    # Leaving a folder must neither orphan the owner's progress nor relax the boundary.
    endpoint = f"/api/v1/cases/{a['id']}"
    client.put(
        endpoint, json={"title": "甲", "meeting_ids": [second_mid], "expected_version": 1}
    ).raise_for_status()
    assert client.get(BASE, params=scope).json() == []
    assert client.patch(source, params=scope, json={"summary": "已離開案件"}).status_code == 404
    assert client.get(source, params=other).json()["summary"] == "共用會議筆記"
    assert client.post(progress, json=data).status_code == 404
    assert client.get(url, params=scope).status_code == 404
    assert client.get(url).json() == reported
    assert client.get(BASE, params=other).json() == [theirs, shared]
    assert reported in client.get(BASE).json()
    client.put(
        endpoint, json={"title": "甲", "meeting_ids": [mid], "expected_version": 2}
    ).raise_for_status()
    assert client.get(BASE, params=scope).json() == [reported, shared]


def test_competing_reports_preserve_history_and_retry_the_same_note_only_once(
    client: TestClient,
) -> None:
    _, sid = _passage(client, "另一場")
    item = client.post(CREATE, json=_create(sid)).json()
    url = f"{BASE}/{item['id']}/progress"
    with ThreadPoolExecutor(max_workers=2) as pool:
        requests = [pool.submit(client.post, url, json=_progress(item)) for _ in range(2)]
        results = [r.result() for r in requests]
        assert sorted(r.status_code for r in results) == [200, 409]
        current = next(r.json() for r in results if r.status_code == 200)
        progress = _progress(current) | {"body": "補充進度"}
        retries = [pool.submit(client.post, url, json=progress) for _ in range(2)]
        a, b = [request.result().raise_for_status().json() for request in retries]
        assert a == b
        assert a["followup"]["body"] == progress["body"]
        assert client.post(url, json=_progress(current)).status_code == 409
    history = client.get(f"{BASE}/{item['id']}/history").json()
    assert [r["action"] for r in history] == ["create", "report", "report"]
    assert [r["report_body"] for r in history] == [None, MESSAGE, progress["body"]]


def test_amending_or_reassigning_a_task_preserves_progress_without_duplicate_notes(
    client: TestClient,
) -> None:
    _, sid = _passage(client, "原始要求")
    _, next_sid = _passage(client, "補充要求")
    a = client.post(CREATE, json=_create(sid)).json()
    path = f"{BASE}/{a['id']}"
    reported = client.post(path + "/progress", json=_progress(a)).json()
    payload = {
        "request_id": str(uuid4()),
        "segment_id": next_sid,
        "expected_updated_at": reported["updated_at"],
        "expected": {key: a[key] for key in ("task", "assignee", "due_date")},
        "changes": {"task": "補充門市分布"},
    }
    stale = {**payload, "expected_updated_at": a["updated_at"]}
    assert client.post(path + "/amend", json=stale).status_code == 409
    assert client.get(BASE).json() == [reported]
    changed = client.post(path + "/amend", json=payload).json()
    assert changed["followup"] == reported["followup"]
    assert client.post(path + "/amend", json=payload).json() == changed
    last = client.get(path + "/history").json()[-1]
    assert last["sources"][0]["segment_id"] == next_sid
    assert last["report_body"] is None
    latest = client.patch(path, json={"assignee": "新承辦人"}).raise_for_status().json()
    assert latest["followup"] == reported["followup"]
    history = client.get(path + "/history").json()
    assert [row["report_body"] for row in history] == [None, MESSAGE, None, None]
    assert client.post(path + "/progress", json=_progress(changed)).status_code == 409


@pytest.mark.parametrize("delete_related", [False, True])
def test_meeting_deletion_cleans_work_and_reverse_citations(
    client: TestClient, delete_related: bool
) -> None:
    mid, sid = _passage(client, "原會議")
    second, other_sid = _passage(client, "另一次討論")
    folder = client.post("/api/v1/cases", json={"title": "甲", "meeting_ids": [mid, second]}).json()
    scope = {"case_id": folder["id"]}
    task = client.post(CREATE, json=_create(sid, "舊的敏感內容") | scope).json()
    other = client.post(CREATE, json=_create(other_sid, "另一場的事項")).json()
    path = f"{BASE}/{task['id']}"
    amendment = {
        "request_id": str(uuid4()),
        "segment_id": other_sid,
        "expected_updated_at": task["updated_at"],
        "expected": {key: task[key] for key in ("task", "assignee", "due_date")},
        "changes": {"task": "確認後的工作"},
    }
    updated = client.post(path + "/amend", json=amendment | scope).raise_for_status().json()
    progress = client.post(path + "/progress", json=_progress(updated) | scope).json()
    client.patch(path, json={"workflow_status": "done"}).raise_for_status()
    with db.SessionLocal.begin() as session:
        decision = Decision(
            meeting_id=mid,
            statement="確認後的決定",
            review_status="confirmed",
            evidence_segment_ids=[sid],
        )
        draft = Decision(meeting_id=mid, statement="未確認")
        rejected = ActionItem(meeting_id=mid, task="不採用", review_status="rejected")
        session.add_all([decision, draft, rejected])
        session.flush()
        decision_id, draft_id, rejected_id = decision.id, draft.id, rejected.id
        session.add(
            EntityRevision(
                entity_type="decision",
                entity_id=decision.id,
                before={"statement": "舊的敏感內容"},
                action="update",
            )
        )
    url = f"/api/v1/meetings/{mid}/permanent"
    if delete_related:
        url += "?delete_related=true"
    assert client.delete(url).status_code == 204
    assert client.delete(url).status_code == 204
    assert client.get(f"{BASE}/{other['id']}").json() == other
    assert client.get(path, params=scope).status_code == 404
    assert client.get(BASE, params=scope).json() == [other]
    decisions = client.get("/api/v1/decisions").json()
    with db.SessionLocal() as session:
        assert session.get(Decision, draft_id) is None
        assert session.get(ActionItem, rejected_id) is None
        revisions = list(session.scalars(select(EntityRevision)))
        for rev in revisions:
            values = str([rev.before, rev.after])
            assert sid not in values and mid not in values and "舊的敏感內容" not in values
        source = session.get(TranscriptSegment, other_sid)
        assert source and amendment["request_id"] not in source.evidence["revision_ids"]
        assert len(source.evidence["revision_ids"]) == 1
        assert all(rev.entity_id != decision_id for rev in revisions)
        if delete_related:
            assert all(rev.entity_id != task["id"] for rev in revisions)
            assert decisions == []
            assert client.get(path).status_code == client.get(path + "/history").status_code == 404
            return

    (kept_decision,) = decisions
    assert kept_decision["id"] == decision_id and kept_decision["meeting_id"] is None
    assert kept_decision["evidence_segment_ids"] == []
    assert kept_decision["statement"] == "確認後的決定"
    for endpoint in (path, f"/api/v1/decisions/{decision_id}"):
        for status in ("draft", "rejected"):
            stale = client.patch(endpoint, json={"review_status": status})
            assert stale.status_code == 409 and stale.json()["detail"] == "review_source_removed"
    assert client.get("/api/v1/decisions").json() == decisions
    kept = client.get(path).json()
    assert kept["meeting_id"] is None and kept["evidence_segment_ids"] == []
    assert kept["task"] == "確認後的工作" and kept["case_id"] == folder["id"]
    assert kept["workflow_status"] == "done" and kept["followup"] == progress["followup"]
    (entry,) = client.get(path + "/history").json()
    assert entry["report_body"] == MESSAGE and not entry["sources"]
    reopened = client.patch(path, json={"workflow_status": "open"}).raise_for_status().json()
    client.post(path + "/progress", json=_progress(reopened)).raise_for_status()
