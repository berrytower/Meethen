from uuid import uuid4

from fastapi.testclient import TestClient
from meethen.db import SessionLocal
from meethen.main import app
from meethen.models import ListeningChapter, Meeting


def test_place_search_paginates_folder_titles_and_notes_without_transcript_content() -> None:
    needle = "換鍵" + uuid4().hex[:8]
    with TestClient(app) as client:
        mid = client.post(
            "/api/v1/written-records",
            json={
                "title": "Model",
                "passages": [{"text": "原文限定" + needle}],
            },
        ).json()["id"]
        folder = client.post(
            "/api/v1/cases",
            json={
                "title": needle,
                "meeting_ids": [mid],
            },
        ).json()
        note = client.post(
            "/api/v1/cases", json={"title": "備註", "return_note": "查看 " + needle}
        ).json()
        url = "/api/v1/search/places"
        pages = [
            client.get(url, params={"q": needle, "limit": 1, "offset": offset}).json()
            for offset in (0, 1)
        ]
        assert [page["has_more"] for page in pages] == [True, False]
        assert [page["items"][0]["id"] for page in pages] == [folder["id"], note["id"]]
        assert needle in pages[-1]["items"][0]["excerpt"]
        assert client.get(url, params={"q": needle, "case_id": "missing"}).status_code == 404
        assert client.get(url, params={"q": needle, "case_id": folder["id"]}).json()["items"] == []
        assert client.get(url, params={"q": "原文限定" + needle}).json()["items"] == []


def test_search_uses_literal_casefolded_text_and_reflects_edits() -> None:
    word = "K_%Straße" + uuid4().hex[:5]
    with TestClient(app) as client:
        case_url = "/api/v1/cases"
        case = client.post(
            case_url, json={"title": "Unicode", "return_note": "ß" * 70 + word}
        ).json()
        params = {"q": word.upper()}
        url = "/api/v1/search/places"
        (row,) = client.get(url, params=params).json()["items"]
        assert word in row["excerpt"] and row["excerpt"].startswith("…")
        assert client.get(url, params={"q": word.replace("_%", "XY")}).json()["items"] == []
        client.put(
            case_url + "/" + case["id"],
            json={"title": "Unicode", "return_note": "改過了", "expected_version": 1},
        ).raise_for_status()
        assert client.get(url, params=params).json()["items"] == []


def test_case_audio_chapters_with_the_same_timestamp_keep_their_meeting() -> None:
    with TestClient(app) as client:
        ids = []
        with SessionLocal.begin() as session:
            for title in ("上午錄音", "下午錄音"):
                meeting = Meeting(title=title, status="ready", duration_ms=8_000)
                session.add(meeting)
                session.flush()
                ids.append(meeting.id)
                session.add(
                    ListeningChapter(
                        meeting_id=meeting.id, start_ms=2_210, title="坐墊錄音", note=title
                    )
                )
        for mid in ids:
            folder = client.post(
                "/api/v1/cases", json={"title": "錄音覆核", "meeting_ids": [mid]}
            ).json()
            (row,) = client.get(
                "/api/v1/search/places", params={"q": "坐墊錄音", "case_id": folder["id"]}
            ).json()["items"]
            assert (row["kind"], row["parent_id"], row["id"]) == ("chapter", mid, "2210")
