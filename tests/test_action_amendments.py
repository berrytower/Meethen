from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from meethen import db, deletion
from meethen.config import get_settings
from meethen.main import app
from meethen.models import ActionItem, EntityRevision, Meeting, TranscriptSegment
from meethen.pipeline import PipelineRunner
from meethen.schemas import AgentActionItem, AgentAnalysis
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

BASE = "/api/v1/action-items"
ORIGINAL = {"task": "尖峰報表", "assignee": "何岑", "due_date": "2026-09-18"}
CHANGE = {"assignee": "盧苡安", "due_date": "2026-09-29"}
QUOTE = "板橋那份延到 9 月 29 日，由盧苡安接手。"


@pytest.fixture(autouse=True)
def isolated_actions(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    # Exercise concurrent requests using separate sessions against one real SQLite file.
    monkeypatch.setattr(get_settings(), "database_url", f"sqlite:///{tmp_path / 'actions.db'}")
    engine = db._build_engine()
    sessions = sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(db, "engine", engine)
    monkeypatch.setattr(db, "SessionLocal", sessions)
    monkeypatch.setattr(deletion, "SessionLocal", sessions)
    try:
        yield
    finally:
        engine.dispose()


def _scenario(client: TestClient) -> tuple[str, str, str, str, str]:
    with db.SessionLocal.begin() as session:
        meeting = Meeting(title="兩店分工", status="ready")
        session.add(meeting)
        items = []
        for i, store in enumerate(("板橋", "新店")):
            segment = TranscriptSegment(
                meeting=meeting, sequence=i, start_ms=i * 500, end_ms=i * 500 + 400, text=store
            )
            session.add(segment)
            session.flush()
            item = ActionItem(
                meeting=meeting,
                task=ORIGINAL["task"],
                assignee=ORIGINAL["assignee"],
                due_date=date.fromisoformat(ORIGINAL["due_date"]),
                evidence_segment_ids=[segment.id],
                review_status="confirmed",
            )
            session.add(item)
            items.append(item)
    source = client.post(
        "/api/v1/written-records",
        json={
            "title": f"追蹤會議 {uuid4()}",
            "meeting_date": "2026-09-15",
            "passages": [
                {"text": "其他事項。"},
                {"text": QUOTE, "locator": "追蹤 § 2", "speaker": "客戶"},
            ],
        },
    ).json()["id"]
    first, second = client.get(f"/api/v1/meetings/{source}/transcript").json()
    return f"{BASE}/{items[0].id}", f"{BASE}/{items[1].id}", source, second["id"], first["id"]


def _body(segment: str, path: str) -> dict[str, object]:
    with db.SessionLocal() as session:
        item = session.get(ActionItem, path.split("/")[-1])
        assert item
        stamp = item.updated_at.isoformat()
    return {
        "request_id": str(uuid4()),
        "expected_updated_at": stamp,
        "expected": ORIGINAL,
        "changes": CHANGE,
        "segment_id": segment,
    }


@pytest.mark.parametrize("delete_related", [False, True])
def test_amend_one_of_two_matching_actions_and_preserve_the_original_evidence(
    delete_related: bool,
) -> None:
    with TestClient(app) as client:
        path, other, source, sid, alt = _scenario(client)
        with db.SessionLocal() as session:
            item = session.get(ActionItem, path.split("/")[-1])
            assert item
            original_evidence = item.evidence_segment_ids
        payload = _body(sid, path)
        url = path + "/amend"
        response = client.post(url, json=payload)
        assert response.status_code == 200
        result = response.json()
        assert path.endswith(result["id"]) and result["evidence_segment_ids"] == original_evidence
        assert {k: result[k] for k in ORIGINAL} == {**ORIGINAL, **CHANGE}
        assert result["workflow_status"] == "open" and result["review_status"] == "confirmed"
        assert client.post(url, json=payload).json() == result
        for override in (
            {"segment_id": alt},
            {"changes": {"assignee": None}},
            {"expected": {**ORIGINAL, "task": "新店"}},
        ):
            assert client.post(url, json={**payload, **override}).status_code == 409
        assert client.post(other + "/amend", json=payload).status_code == 409
        assert client.get(other + "/history").json() == []
        with db.SessionLocal() as session:
            untouched = session.get(ActionItem, other.split("/")[-1])
            assert untouched and untouched.assignee == ORIGINAL["assignee"]
            assert untouched.due_date == date.fromisoformat(ORIGINAL["due_date"])
        (record,) = client.get(path + "/history").json()
        assert record["id"] == payload["request_id"] and record["action"] == "amend"
        assert record["before"] == {k: ORIGINAL[k] for k in CHANGE}
        assert record["after"] == CHANGE and not record["source_missing"]
        (citation,) = record["sources"]
        assert citation["meeting_id"] == source and citation["segment_id"] == sid
        assert citation["speaker"] == "客戶" and citation["text"] == QUOTE
        assert citation["meeting_date"] == "2026-09-15"
        assert citation["locator"] == "追蹤 § 2"
        assert citation["start_ms"] is None and citation["end_ms"] is None

        client.delete(
            f"/api/v1/meetings/{source}/permanent", params={"delete_related": delete_related}
        ).raise_for_status()
        with db.SessionLocal() as session:
            revision = session.get(EntityRevision, payload["request_id"])
            assert revision and sid not in str(revision.before)
        (missing,) = client.get(path + "/history").json()
        assert missing == {**record, "sources": [], "source_missing": True}
        assert client.post(url, json=payload).json() == result
        assert client.post(url, json={**payload, "segment_id": alt}).status_code == 409
        assert client.post(other + "/amend", json=_body(sid, other)).status_code == 422


@pytest.mark.parametrize("remove", ["original", "new"])
def test_amendment_cannot_use_a_removed_meeting_or_lose_its_scope(remove: str) -> None:
    with TestClient(app) as client:
        path, _, source, sid, _ = _scenario(client)
        with db.SessionLocal() as session:
            item = session.get(ActionItem, path.split("/")[-1])
            assert item
            original = item.meeting_id
        members = [original, source]
        case = client.post("/api/v1/cases", json={"title": "兩店", "meeting_ids": members}).json()
        payload = {**_body(sid, path), "case_id": case["id"]}
        url = path + "/amend"
        folder = "/api/v1/cases/" + case["id"]
        assert (
            client.post(
                url, json={k: v for k, v in payload.items() if k != "expected_updated_at"}
            ).status_code
            == 422
        )
        client.put(
            folder,
            json={
                "title": "兩店",
                "expected_version": case["version"],
                "meeting_ids": [source if remove == "original" else original],
            },
        ).raise_for_status()
        assert client.post(url, json=payload).status_code == 404
        assert client.get(path + "/history").json() == []
        client.put(
            folder,
            json={
                "title": "兩店",
                "expected_version": case["version"] + 1,
                "meeting_ids": members,
            },
        ).raise_for_status()
        result = client.post(url, json=payload)
        result.raise_for_status()
        assert client.post(url, json=payload).json() == result.json()
        assert client.post(url, json={**payload, "case_id": None}).status_code == 409
        assert len(client.get(path + "/history").json()) == 1


def test_parallel_amendments_compare_the_entire_snapshot_and_replay_current_state() -> None:
    with TestClient(app) as client, ThreadPoolExecutor(max_workers=2) as pool:
        path, _, _, sid, _ = _scenario(client)
        url = path + "/amend"
        changes = [{"assignee": None}, {"due_date": None}]
        requests = [{**_body(sid, path), "changes": change} for change in changes]
        futures = [pool.submit(client.post, url, json=data) for data in requests]
        responses = [future.result() for future in futures]
        assert sorted(r.status_code for r in responses) == [200, 409]
        winner = next(i for i, r in enumerate(responses) if r.status_code == 200)
        assert responses[1 - winner].json()["detail"] == "action_stale"
        assert len(client.get(path + "/history").json()) == 1

        second = {
            **_body(sid, path),
            "expected": {**ORIGINAL, **changes[winner]},
            "changes": changes[1 - winner],
        }
        retries = [pool.submit(client.post, url, json=second) for _ in range(2)]
        updated, duplicate = (future.result().json() for future in retries)
        assert updated == duplicate == client.post(url, json=requests[winner]).json()
        assert updated["assignee"] is None and updated["due_date"] is None
        history = client.get(path + "/history").json()
        assert len(history) == 2
        assert all(r["sources"][0]["segment_id"] == sid for r in history)


def test_invalid_amendments_do_not_write_history_or_reopen_closed_work() -> None:
    with TestClient(app) as client:
        path, _, _, sid, _ = _scenario(client)
        url = path + "/amend"
        assert client.post(BASE + "/missing/amend", json=_body(sid, path)).status_code == 404
        for changes in (
            {},
            {"task": None},
            {"task": "  "},
            {"task": ORIGINAL["task"]},
            {"assignee": ""},
            {"assignee": "人" * 161},
            {"due_date": "2026-02-30"},
            {"due_date": "2026-02-28T00:00:00"},
            {"due_date": 0},
            {"workflow_status": "done"},
        ):
            assert (
                client.post(url, json={**_body(sid, path), "changes": changes}).status_code == 422
            )
        with db.SessionLocal() as session:
            item = session.get(ActionItem, path.split("/")[-1])
            assert item
            assert (
                client.post(url, json=_body(item.evidence_segment_ids[0], path)).status_code == 422
            )
        assert client.get(path + "/history").json() == []
        for status in (
            {"review_status": "draft"},
            {"review_status": "rejected"},
            {"review_status": "confirmed", "workflow_status": "done"},
            {"workflow_status": "cancelled"},
        ):
            client.patch(path, json=status).raise_for_status()
            previous = client.get(path + "/history").json()
            result = client.post(url, json=_body(sid, path))
            assert result.status_code == 409 and result.json()["detail"] == "action_not_open"
            assert client.get(path + "/history").json() == previous


def test_renamed_action_is_not_recreated_when_original_analysis_retries() -> None:
    with TestClient(app) as client:
        path, _, _, sid, _ = _scenario(client)
        payload = {**_body(sid, path), "changes": {"task": "板橋尖峰報表"}}
        updated = client.post(path + "/amend", json=payload).json()
        with db.SessionLocal() as session:
            meeting = session.get(Meeting, updated["meeting_id"])
            assert meeting
            analysis = AgentAnalysis(
                summary="重新分析",
                action_items=[
                    AgentActionItem(
                        task=ORIGINAL["task"], evidence_segment_ids=updated["evidence_segment_ids"]
                    )
                ],
            )
            runner = PipelineRunner(get_settings())
            runner._persist_analysis(session, meeting, analysis, [])
            items = session.scalars(select(ActionItem).where(ActionItem.meeting_id == meeting.id))
            assert sorted(item.task for item in items) == sorted(["板橋尖峰報表", ORIGINAL["task"]])
