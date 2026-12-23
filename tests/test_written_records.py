import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi.testclient import TestClient
from meethen import written_records
from meethen.db import Base, SessionLocal
from meethen.main import app
from meethen.models import Meeting, PipelineJob, WrittenRecord
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

URL = "/api/v1/written-records"
MEETINGS = "/api/v1/meetings"


def test_written_import_keep_original_and_export_without_media() -> None:
    payload = {
        "title": "移交案",
        "kind": "transcript",
        "meeting_date": "2022-04-22",
        "source_url": "https://example.org/record",
        "passages": [
            {
                "speaker": "簡女士",
                "locator": "第 4 頁",
                "text": "先保留場地。",
                "source_url": "https://example.org/record#speech-42",
            },
            {"text": "申請尚未通過。"},
        ],
    }
    with TestClient(app) as client:
        preview = client.post("/api/v1/imports/preview", json=payload).json()
        assert preview["existing"] is None
        created = client.post(URL, json=payload)
        assert created.status_code == 200
        result = created.json()
        assert result["existing"] is False
        meeting_id = result["id"]
        repeated = client.post("/api/v1/imports/preview", json=payload).json()
        assert repeated == {"digest": preview["digest"], "existing": {**result, "existing": True}}
        assert client.post(URL, json=payload).json() == {**result, "existing": True}
        record = client.get(f"{MEETINGS}/{meeting_id}").json()
        assert record["duration_ms"] is None and record["transcript_available"]
        assert record["written_record"]["meeting_date"] == "2022-04-22"
        matches = client.get(MEETINGS, params={"query": payload["title"]}).json()
        listed = next(row for row in matches if row["id"] == meeting_id)
        assert listed["meeting_date"] == record["meeting_date"] == "2022-04-22"
        assert listed["created_at"] == record["created_at"]
        assert record["created_at"].endswith("Z") and record["updated_at"].endswith("Z")
        assert record["media_filename"] is None
        first, last = client.get(f"{MEETINGS}/{meeting_id}/transcript").json()
        assert (first["start_ms"], first["end_ms"], first["locator"]) == (None, None, "第 4 頁")
        assert first["speaker"]["label"] == "簡女士"
        assert last["locator"] == "§ 2" and last["speaker"] is None
        hit = client.get("/api/v1/search/transcript", params={"q": "先保留場地"}).json()["items"][0]
        assert (
            hit["id"] == first["id"]
            and hit["start_ms"] is None
            and hit["locator"] == first["locator"]
        )
        assert hit["source_url"] == "https://example.org/record#speech-42"
        context = client.get(f"{MEETINGS}/{meeting_id}/transcript/{last['id']}/context").json()
        assert context["before"][0]["source_url"] == hit["source_url"]
        assert context["before"][0]["locator"] == "第 4 頁"
        export = client.get(f"{MEETINGS}/{meeting_id}/exports/md")
        assert export.status_code == 200
        for value in (
            "2022-04-22",
            "第 4 頁 · 簡女士",
            first["text"],
            hit["source_url"],
            last["text"],
        ):
            assert value in export.text
        assert "00:00" not in export.text
        assert client.get(f"{MEETINGS}/{meeting_id}/exports/srt").status_code == 404
        rejected = client.post(f"{MEETINGS}/{meeting_id}/retry")
        assert rejected.status_code == 409
        assert rejected.json()["detail"] == "retry_written"
        with SessionLocal() as db:
            assert not db.scalar(select(PipelineJob.id).where(PipelineJob.meeting_id == meeting_id))
        assert client.delete(f"{MEETINGS}/{meeting_id}/permanent").status_code == 204
        with SessionLocal() as db:
            assert db.get(WrittenRecord, meeting_id) is None and db.get(Meeting, meeting_id) is None


def test_duplicate_imports_from_two_windows_use_one_record() -> None:
    with TestClient(app) as client, ThreadPoolExecutor(max_workers=2) as pool:
        payload = {"title": "兩個視窗同時匯入", "passages": [{"text": "請保留分段。"}]}
        futures = [pool.submit(client.post, URL, json=payload) for _ in range(2)]
        results = [f.result().json() for f in futures]
        assert results[0]["id"] == results[1]["id"]
        assert {r["existing"] for r in results} == {False, True}


def test_fictional_meetings_keep_decisions_and_proposals_in_their_own_context() -> None:
    sample = URL + "/samples/store-pilot"
    with TestClient(app) as client:
        records = client.post(sample).json()
        assert len(records) == 2
        ids = [r["id"] for r in records]
        assert ids[0] != ids[1]
        assert all(r["title"].startswith("範例｜") for r in records)
        assert client.post(sample).json() == [{**r, "existing": True} for r in records]
        details = [client.get(f"{MEETINGS}/{mid}").json()["written_record"] for mid in ids]
        assert [item["meeting_date"] for item in details] == ["2026-05-06", "2026-05-13"]
        decision, turns = [client.get(f"{MEETINGS}/{mid}/transcript").json() for mid in ids]
        assert "同意板橋與新店" in decision[2]["text"]
        assert all(not t.get("source_url") for t in decision + turns)
        assert all(t["start_ms"] is None and t["end_ms"] is None for t in decision + turns)
        proposal = turns[2]
        assert proposal["speaker"]["label"] == "業務"
        assert "提議" in proposal["text"]
        path = f"{MEETINGS}/{ids[1]}/transcript/{proposal['id']}/context"
        around = client.get(path).json()
        assert [p["locator"] for p in around["after"]] == ["§ 4", "§ 5", "§ 6"]
        assert "不表決" in around["after"][1]["text"]
        assert len(around["before"]) == 2
        assert all(p["meeting_id"] == ids[1] for p in around["before"] + around["after"])
        assert client.get(path.replace(ids[1], ids[0])).status_code == 404
        found: set[str] = set()
        offset = 0
        while True:
            result = client.post(
                "/api/v1/workspace/search",
                json={"meeting_ids": ids, "q": "試辦", "offset": offset, "limit": 2},
            )
            result.raise_for_status()
            page = result.json()
            assert page["items"]
            found.update(r["hit"]["meeting_id"] for r in page["items"])
            if not page["has_more"]:
                break
            offset += len(page["items"])
            assert offset <= len(turns) + len(decision)
        assert offset > 0
        assert found == set(ids)


def test_invalid_text_or_source_does_not_create_a_record() -> None:
    with TestClient(app) as client:
        for passage in (
            {"text": " "},
            {"text": "來源", "source_url": "file:///local.txt"},
            {"text": "字" * 50_001},
        ):
            assert (
                client.post(URL, json={"title": "無效輸入", "passages": [passage]}).status_code
                == 422
            )


def test_language_samples_are_separate_idempotent_and_search_retains_originals() -> None:
    sample = URL + "/samples/store-pilot"
    with TestClient(app) as client:
        sets = {}
        for language, approval, proposal in (
            ("zh-TW", "同意板橋", "今天不表決"),
            ("zh-CN", "批准板桥", "今天不表决"),
            ("en", "approve the pilot", "won’t vote"),
        ):
            route = sample + "?language=" + language
            rows = client.post(route).json()
            ids = [row["id"] for row in rows]
            sets[language] = ids
            again = client.post(route).json()
            assert [row["id"] for row in again] == ids and all(row["existing"] for row in again)
            first, last = [client.get(f"{MEETINGS}/{mid}/transcript").json() for mid in ids]
            assert approval in first[2]["text"] and proposal in last[4]["text"]
            if language == "en":
                assert "finished testing" in first[0]["text"]
                assert "Banqiao and Xindian" in last[1]["text"]
                assert "all stores in Taiwan" in last[2]["text"]
                assert "equipment for the pickup area" in last[5]["text"]
        assert len({mid for group in sets.values() for mid in group}) == 6
        assert [row["id"] for row in client.post(sample).json()] == sets["zh-TW"]
        assert client.post(sample + "?language=ja").status_code == 422
        query = {"meeting_ids": sets["zh-TW"] + sets["zh-CN"], "q": "表决"}
        response = client.post("/api/v1/workspace/search", json=query)
        assert response.status_code == 200, response.text
        hits = [item["hit"] for item in response.json()["items"]]
        assert [hit["meeting_id"] for hit in hits] == [sets["zh-CN"][1], sets["zh-TW"][1]]
        assert "表決" in hits[1]["text"] and hits[1]["locator"] == "§ 5"
        query = {"meeting_ids": sets["zh-CN"], "q": "試點"}
        hits = client.post("/api/v1/workspace/search", json=query).json()["items"]
        assert hits and all("试点" in row["hit"]["text"] for row in hits)


def test_updated_english_samples_reopen_originals_without_replacing_edits() -> None:
    path = Path(written_records.__file__).with_name("samples") / "store-pilot.en.json"
    first, second = json.loads(path.read_text(encoding="utf-8"))
    first["title"] = "Store pickup pilot"
    second["title"] = "Pickup progress review"
    first["passages"][0]["text"] = (
        "Online ordering and in-store pickup passed our tests. Which stores should run the pilot?"
    )
    for index, text in {
        1: "Both stores have the pickup checklist. They’re still working on the shift schedule.",
        2: "Customers at other stores have asked about pickup. I propose expanding the pilot nationwide.",
        4: "We won’t vote on expanding the pilot today. Sales, please bring a cost estimate to our next meeting.",
        5: "I’ll list staffing and equipment costs separately.",
    }.items():
        second["passages"][index]["text"] = text

    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        old = [
            written_records.import_record(session, written_records.RecordImport.model_validate(row))
            for row in (first, second)
        ]
        edited = session.get(Meeting, old[0].id)
        assert edited
        edited.title = "My pilot"
        edited.summary = "Keep this note"
        session.commit()

        reopened = written_records.import_store_pilot(session, "en")
        assert [r.id for r in reopened] == [r.id for r in old]
        assert all(r.existing for r in reopened)
        assert edited.title == "My pilot" and edited.summary == "Keep this note"
        assert edited.segments[0].text == first["passages"][0]["text"]
