import sqlite3
from uuid import uuid4

from fastapi import Response
from fastapi.testclient import TestClient
from meethen.case_folders import (
    CaseCreate,
    CaseFiling,
    CaseUpdate,
    create_case,
    file_meetings,
    update_case,
)
from meethen.main import app
from meethen.models import Meeting, TranscriptSegment
from meethen.source_scope import checked_sources
from meethen.table_registry import Base
from meethen.workspace_search import WorkspaceQuery, search_workspace
from meethen.workspace_terms import workspace_contains
from sqlalchemy import create_engine, insert
from sqlalchemy.orm import Session


def meeting(client: TestClient, title: str, text: str) -> str:
    resp = client.post(
        "/api/v1/written-records", json={"title": title, "passages": [{"text": text}]}
    )
    return str(resp.raise_for_status().json()["id"])


def test_case_keeps_membership_order_and_limits_search_to_current_members() -> None:
    with TestClient(app) as client:
        a = meeting(client, "甲 · 早期", "交接工單")
        b = meeting(client, "乙 · 後期", "交接工單")
        other = meeting(client, "丙 · 同名工單", "交接工單")
        create = client.post(
            "/api/v1/cases",
            json={
                "id": str(uuid4()),
                "title": "工程移轉",
                "meeting_ids": [b, a],
                "return_note": "週一確認倉庫。",
            },
        )
        assert create.status_code == 201
        case = create.json()
        assert [m["id"] for m in case["meetings"]] == [b, a]
        assert client.post("/api/v1/cases", json={"id": case["id"], "title": "重送"}).json() == case
        assert (
            client.post(
                "/api/v1/cases", json={"title": "異常案例", "meeting_ids": [a, a]}
            ).status_code
            == 422
        )
        related = client.get(f"/api/v1/meetings/{a}/cases").raise_for_status().json()
        assert related == [{k: v for k, v in case.items() if k != "meetings"}]
        assert client.get(f"/api/v1/meetings/{other}/cases").json() == []
        assert client.get("/api/v1/meetings/missing/cases").status_code == 404
        matches = client.get(
            "/api/v1/search/transcript", params={"q": "交接工單", "case_id": case["id"]}
        ).json()
        assert {hit["meeting_id"] for hit in matches["items"]} == {a, b}
        assert (
            client.get(
                "/api/v1/search/transcript", params={"q": "移轉", "case_id": "missing"}
            ).status_code
            == 404
        )
        assert client.delete(f"/api/v1/meetings/{a}/permanent").is_success
        after = client.get(f"/api/v1/cases/{case['id']}").json()
        assert after["return_note"] == case["return_note"] and after["meeting_count"] == 1
        assert [row["id"] for row in after["meetings"]] == [b]


def test_case_update_keeps_notes_and_invalid_changes_are_atomic() -> None:
    with TestClient(app) as client:
        a = meeting(client, "行程一", "範例")
        case = client.post("/api/v1/cases", json={"title": "出發", "meeting_ids": [a]}).json()
        url = f"/api/v1/cases/{case['id']}"
        update = {
            "title": "等答覆",
            "return_note": "星期三先打給王小姐",
            "meeting_ids": [a],
            "expected_version": 1,
        }
        saved = client.put(url, json=update).json()
        assert saved["version"] == 2
        assert client.put(url, json=update).json() == saved
        assert client.put(url, json={**update, "title": "過期資料"}).status_code == 409
        assert (
            client.put(
                url, json={**update, "expected_version": 2, "meeting_ids": ["bad-id"]}
            ).status_code
            == 422
        )
        assert client.get(url).json() == saved


def test_large_folder_edits_and_search_keep_order_under_sqlite_variable_limit() -> None:
    engine = create_engine("sqlite://")
    try:
        with engine.begin() as connection:
            db = connection.connection.driver_connection
            db.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 64)
            db.create_function("meethen_workspace_contains", 2, workspace_contains)
            Base.metadata.create_all(connection)
            ids = [f"record-{i}" for i in range(1200)]
            connection.execute(
                insert(Meeting), [{"id": mid, "title": mid, "status": "ready"} for mid in ids]
            )
            connection.execute(
                insert(TranscriptSegment),
                [
                    dict(
                        id="s-" + mid,
                        meeting_id=mid,
                        sequence=0,
                        start_ms=0,
                        end_ms=1,
                        text="look up",
                    )
                    for mid in (ids[0], ids[99], ids[-1])
                ],
            )
        with Session(engine) as session:
            folder = create_case(
                CaseCreate(title="Long project", return_note="Keep this", meeting_ids=ids[:1000]),
                Response(),
                session,
            )
            request = CaseFiling(expected_version=1, meeting_ids=[*ids[999:], ids[-1]])
            filed = file_meetings(folder.id, request, session)
            assert [row.id for row in filed.meetings] == ids and filed.version == 2
            assert file_meetings(folder.id, request, session) == filed
            reordered = update_case(
                folder.id,
                CaseUpdate(
                    title=folder.title,
                    return_note=folder.return_note,
                    expected_version=2,
                    meeting_ids=ids[::-1],
                ),
                session,
            )
            assert [row.id for row in reordered.meetings] == ids[::-1]
            assert reordered.return_note == "Keep this"
            query = WorkspaceQuery(case_id=folder.id, meeting_ids=ids[::-1], q="look", limit=2)
            page = search_workspace(query, session)
            assert [row.hit.meeting_id for row in page.items] == [ids[-1], ids[99]]
            assert page.has_more
            query.offset = 2
            last = search_workspace(query, session)
            assert not last.has_more and last.items[0].hit.meeting_id == ids[0]
            refs = checked_sources(session, ["s-" + ids[-1]], folder.id, ids)
            assert [row.meeting_id for row in refs] == [ids[-1]]
    finally:
        engine.dispose()
