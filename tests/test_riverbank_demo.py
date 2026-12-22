from __future__ import annotations

import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from meethen.db import get_session
from meethen.main import app
from meethen.models import ActionItem, Decision, EntityRevision, Meeting, PipelineJob
from sqlalchemy import URL, create_engine, select
from sqlalchemy.orm import Session

from .fixtures.riverbank_case import MEETINGS
from .fixtures.trial_case import ActionUpdate
from .fixtures.trial_demo import RIVERBANK, seed_trial


def seed_riverbank(database: Path) -> bool:
    return seed_trial(database, RIVERBANK, MEETINGS)


def test_repeated_import_preserves_participant_changes(tmp_path: Path) -> None:
    database = tmp_path / "case.sqlite"
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(seed_riverbank, [database, database]))
    assert sorted(results) == [False, True]
    with closing(sqlite3.connect(database)) as connection:
        count = connection.execute("SELECT count(*) FROM meetings").fetchone()
        assert count == (8,)
        connection.execute("UPDATE meetings SET summary = 'trial annotation'")
        connection.commit()
    assert not seed_riverbank(database)
    with closing(sqlite3.connect(database)) as connection:
        assert connection.execute("SELECT DISTINCT summary FROM meetings").fetchall() == [
            ("trial annotation",)
        ]


def test_unrelated_database_is_preserved(tmp_path: Path) -> None:
    database = tmp_path / "already-in-use.sqlite"
    with closing(sqlite3.connect(database)) as connection:
        connection.execute("CREATE TABLE originals (value TEXT)")
        connection.execute("INSERT INTO originals VALUES ('keep')")
        connection.commit()
    before = database.read_bytes()
    with pytest.raises(ValueError, match="其他資料庫"):
        seed_riverbank(database)
    assert database.read_bytes() == before


def test_partial_import_rolls_back_schema_and_records(tmp_path: Path) -> None:
    database = tmp_path / "case.sqlite"
    first, second = MEETINGS[:2]
    invalid = replace(second, updates=(ActionUpdate("missing", (1,), status="done"),))
    with pytest.raises(ValueError, match="Unknown action"):
        seed_trial(database, RIVERBANK, (first, invalid))
    with closing(sqlite3.connect(database)) as connection:
        assert connection.execute("SELECT name FROM sqlite_schema").fetchall() == []
        assert connection.execute("PRAGMA application_id").fetchone() == (0,)
    assert seed_riverbank(database)


def test_cross_meeting_sources_and_history(tmp_path: Path) -> None:
    database = tmp_path / "case.sqlite"
    seed_riverbank(database)
    engine = create_engine(URL.create("sqlite", database=str(database)))
    try:
        with Session(engine) as session:
            meetings = session.scalars(select(Meeting).order_by(Meeting.created_at)).all()
            assert (meetings[-1].created_at - meetings[0].created_at).days == 84
            assert session.scalars(select(PipelineJob)).first() is None
            revisions = {row.id: row for row in session.scalars(select(EntityRevision))}
            cited_changes: set[str] = set()
            for meeting in meetings:
                assert meeting.media_path is None and meeting.media_filename is None
                assert "合成逐字節選" in meeting.summary and "無音訊" in meeting.summary
                ids = {segment.id for segment in meeting.segments}
                for segment in meeting.segments:
                    assert 0 <= segment.start_ms < segment.end_ms <= meeting.duration_ms
                    assert segment.speaker.meeting_id == meeting.id
                    cited_changes.update(segment.evidence.get("revision_ids", []))
                for record in [*meeting.decisions, *meeting.action_items, *meeting.keywords]:
                    assert record.evidence_segment_ids and set(record.evidence_segment_ids) <= ids
                for question in meeting.open_questions:
                    assert (
                        question["evidence_segment_ids"]
                        and set(question["evidence_segment_ids"]) <= ids
                    )
            assert cited_changes == set(revisions)
            decisions = {row.id: row for row in session.scalars(select(Decision))}
            assert {row.review_status for row in decisions.values()} == {
                "confirmed",
                "draft",
                "rejected",
            }
            (current,) = [
                row
                for row in decisions.values()
                if row.supersedes_decision_id and row.lifecycle_status == "active"
            ]
            middle = decisions[current.supersedes_decision_id]
            oldest = decisions[middle.supersedes_decision_id]
            assert oldest.lifecycle_status == middle.lifecycle_status == "superseded"
            assert oldest.created_at < middle.created_at < current.created_at
            card = session.scalars(
                select(ActionItem).where(ActionItem.task.startswith("製作交班卡"))
            ).one()
            changes = sorted(
                (r for r in revisions.values() if r.entity_id == card.id),
                key=lambda r: r.created_at,
            )
            assert [
                r.after["workflow_status"] for r in changes if "workflow_status" in r.after
            ] == [
                "in_progress",
                "done",
            ]
            assert changes[0].before == {"workflow_status": "open"}
            assert changes[1].before == {"assignee": "陳廷安", "due_date": "2026-09-04"}
            assert changes[1].after == {
                "assignee": card.assignee,
                "due_date": card.due_date.isoformat(),
            }
            assert changes[-1].after["workflow_status"] == card.workflow_status
    finally:
        engine.dispose()


def test_action_history_api_links_each_change_to_its_own_meeting(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "case.sqlite"
    seed_riverbank(database)
    engine = create_engine(URL.create("sqlite", database=str(database)))
    try:
        with Session(engine) as session, TestClient(app) as client:
            monkeypatch.setitem(app.dependency_overrides, get_session, lambda: session)
            (card,) = client.get("/api/v1/action-items", params={"query": "製作交班卡"}).json()
            history = client.get(f"/api/v1/action-items/{card['id']}/history")
            assert history.status_code == 200
            entries = history.json()
            assert [entry["created_at"][:10] for entry in entries] == [
                "2026-08-25",
                "2026-09-08",
                "2026-09-22",
            ]
            assert [len(entry["sources"]) for entry in entries] == [1, 3, 3]
            assert entries[1]["before"] == {"assignee": "陳廷安", "due_date": "2026-09-04"}
            assert entries[1]["after"] == {"assignee": "林庭安", "due_date": "2026-09-18"}
            assert entries[2]["after"] == {"workflow_status": "done"}
            for entry in entries:
                assert entry["action"] == "update" and entry["created_at"].endswith("Z")
                sources = entry["sources"]
                meeting_id = sources[0]["meeting_id"]
                assert meeting_id != card["meeting_id"]
                meeting = client.get(f"/api/v1/meetings/{meeting_id}").json()
                transcript = client.get(f"/api/v1/meetings/{meeting_id}/transcript").json()
                segments = {row["id"]: row for row in transcript}
                assert [s["start_ms"] for s in sources] == sorted(s["start_ms"] for s in sources)
                for source in sources:
                    segment = segments[source["segment_id"]]
                    assert source["meeting_id"] == meeting_id
                    assert source["meeting_title"] == meeting["title"]
                    assert source["meeting_created_at"][:10] == entry["created_at"][:10]
                    assert source["meeting_created_at"].endswith("Z")
                    assert source["speaker"] == segment["speaker"]["display_name"]
                    for field in ("start_ms", "end_ms", "text"):
                        assert source[field] == segment[field]
            assert "期限延到九月十八" in entries[1]["sources"][-1]["text"]
            assert "今天可以結案" in entries[2]["sources"][-1]["text"]

            (other,) = client.get("/api/v1/action-items", params={"query": "盤點櫃台"}).json()
            assert client.get(f"/api/v1/action-items/{other['id']}/history").json() == []
            missing = client.get("/api/v1/action-items/missing/history")
            assert missing.status_code == 404
    finally:
        engine.dispose()
