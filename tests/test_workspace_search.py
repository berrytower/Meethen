from typing import Any

import pytest
from fastapi.testclient import TestClient
from meethen.assistant_tables import Knowledge
from meethen.db import SessionLocal
from meethen.main import app
from meethen.models import EntityRevision, MeetingMinutes
from meethen.processing_tables import Processing

SEARCH = "/api/v1/workspace/search"


def _written(client: TestClient, title: str, *lines: str, day: str | None = None) -> str:
    response = client.post(
        "/api/v1/written-records",
        json={
            "title": title,
            "meeting_date": day,
            "passages": [{"text": line, "speaker": f"S{i}"} for i, line in enumerate(lines)],
        },
    )
    response.raise_for_status()
    return str(response.json()["id"])


def test_minutes_keywords_and_pending_reviews_resolve_only_to_current_scoped_passages() -> None:
    with TestClient(app) as client:
        mid = _written(client, "新案", "原句甲", "原句乙", "原句丙", "原句丁")
        outside = _written(client, "別案", "另外的原句")
        a, b, c, d = [r["id"] for r in client.get(f"/api/v1/meetings/{mid}/transcript").json()]
        other = client.get(f"/api/v1/meetings/{outside}/transcript").json()[0]["id"]
        case = client.post("/api/v1/cases", json={"title": "新案", "meeting_ids": [mid]}).json()[
            "id"
        ]
        with SessionLocal.begin() as db:
            for rev, text in enumerate(("淘汰詞", "整稿專用詞"), 1):
                db.add(
                    MeetingMinutes(
                        meeting_id=mid,
                        revision=rev,
                        first=1,
                        last=4,
                        total=4,
                        source_digest="digest",
                        request_digest=f"{mid}-{rev}",
                        prompt_digest="p",
                        prompt_version="v",
                        model="local",
                        edited=False,
                        content=dict(
                            summary={"text": text, "citations": [a, b, other]},
                            highlights=[],
                            decisions=[{"text": "【待確認】新時程", "citations": [c]}],
                            actions=[],
                            questions=[],
                        ),
                    )
                )
            db.add(
                Knowledge(meeting_id=mid, revision=2, terms={"summary:0": ["專用索引"]}, stale=[])
            )
            db.add(Processing(meeting_id=mid, review={"findings": [{"segment_id": d}]}))
        for term in ("整稿專用詞", "專用索引"):
            scope = {"meeting_ids": [mid], "case_id": case, "q": term}
            rows = client.post(SEARCH, json=scope).json()["items"]
            assert [row["hit"]["id"] for row in rows] == [a, b]
            assert rows[0]["hit"]["text"] == "原句甲"
            assert rows[0]["hit"]["reference"]["minutes"] == "整稿專用詞"
            assert not rows[0]["hit"]["reference"]["pending"]
            assert rows[0]["following"]["id"] == b
            assert {
                row["id"]
                for row in client.get("/api/v1/search", params={"q": term}).json()["segments"]
            } == {a, b}
            page = client.get(
                "/api/v1/search/transcript", params={"q": term, "limit": 1, "case_id": case}
            ).json()
            assert page["has_more"] and page["items"][0]["id"] == a
            assert not client.get(
                "/api/v1/search/transcript", params={"q": term, "media_only": True}
            ).json()["items"]

        def hits(q: str) -> list[dict[str, Any]]:
            return [
                row["hit"]
                for row in client.post(SEARCH, json={"meeting_ids": [mid], "q": q}).json()["items"]
            ]

        assert not hits("淘汰詞")
        assert [r["id"] for r in hits("待確認")] == [c, d]
        assert hits("原句丁")[0]["reference"]["pending"]
        with SessionLocal.begin() as db:
            state = db.get(Processing, mid)
            assert state
            state.items = {"summary:0": {"suggestion": {"text": "未採用的內容"}}}
        assert not hits("未採用的內容")
        assert all(r["reference"]["changed"] for r in hits("整稿專用詞"))
        assert not hits("專用索引")
        with SessionLocal.begin() as db:
            state = db.get(Processing, mid)
            assert state
            state.items = {}
            db.add(
                EntityRevision(
                    entity_type="transcript", entity_id=mid, action="edit", after={a: "改過"}
                )
            )
        assert not hits("專用索引")
        assert all(r["reference"]["changed"] for r in hits("整稿專用詞"))
        assert [r["id"] for r in hits("待確認")] == [a, b, c, d]


def test_workspace_reads_the_next_line_only_from_the_same_meeting() -> None:
    with TestClient(app) as client:
        question = "能不能全店上線，每筆 ３０ 秒？"
        first = _written(client, "採購提問", question, "只先做兩店。", "全店條款下次再議。")
        second = _written(client, "驗收", "三十秒仍待核對。", day="2026-09-21")
        _written(client, "另一案", "30 秒已通過。")
        scope = {"meeting_ids": [first, first, second], "q": " 三十秒 ", "limit": 1}
        page = client.post(SEARCH, json=scope).json()
        assert page["has_more"] and page.keys() == {"items", "has_more"}
        (pair,) = page["items"]
        assert pair["meeting_date"] is None
        assert pair["hit"]["text"] == question
        assert pair["hit"]["speaker"] == "S0"
        assert pair["hit"]["locator"] == "§ 1"
        assert pair["hit"]["start_ms"] is None
        assert pair["following"]["text"] == "只先做兩店。"
        assert pair["following"]["speaker"] == "S1"
        assert pair["following"]["locator"] == "§ 2"
        assert pair["following"]["meeting_id"] == first
        assert pair["continuation"]["text"] == "全店條款下次再議。"
        assert client.post(SEARCH, json={**scope, "q": "每筆三十秒"}).json()["items"] == [pair]
        last = client.post(SEARCH, json={**scope, "offset": 1, "q": "30 秒"}).json()
        assert not last["has_more"]
        (pair,) = last["items"]
        assert pair["hit"]["meeting_id"] == second
        assert pair["following"] is None and pair["meeting_date"] == "2026-09-21"
        assert pair["continuation"] is None
        assert client.post(SEARCH, json={**scope, "q": "三十"}).json()["items"] == [pair]
        all_stores = client.post(SEARCH, json={"meeting_ids": [first], "q": "全店"}).json()
        assert [m["hit"]["text"] for m in all_stores["items"]] == [question, "全店條款下次再議。"]
        assert all_stores["items"][1]["following"] is None
        assert client.post(SEARCH, json={**scope, "meeting_ids": ["missing"]}).json() == {
            "items": [],
            "has_more": False,
        }


def test_case_lookup_can_read_a_cited_figure_in_context_without_leaving_scope() -> None:
    with TestClient(app) as client:
        mid = _written(client, "板橋報表", "計算條件？", "尖峰 49 筆", "限本次", "下輪仍待核對")
        other = _written(client, "另一案件", "不得帶入")
        ids = [r["id"] for r in client.get(f"/api/v1/meetings/{mid}/transcript").json()]
        case = client.post("/api/v1/cases", json={"title": "試用", "meeting_ids": [mid]}).json()
        scope = {"case_id": case["id"], "meeting_ids": [mid]}
        query = scope | {"q": "尖峰"}
        (group,) = client.post(SEARCH, json=query).json()["items"]
        assert [group[k]["id"] for k in ("previous", "hit", "following", "continuation")] == ids
        assert client.post(SEARCH, json={**query, "meeting_ids": [mid, other]}).status_code == 422
        assert client.post(SEARCH, json={**query, "case_id": "missing"}).status_code == 422


def test_workspace_matches_spelling_variants_without_rewriting() -> None:
    with TestClient(app) as client:
        a = _written(client, "場地", "台東預計 8 處", "仍有十八處", "臺東預計八處")
        _written(client, "範圍外", "台東預計八處，已更新")
        for needle in ("臺東", "台東預計八處", "八處", "8 處"):
            items = client.post(SEARCH, json={"meeting_ids": [a], "q": needle}).json()["items"]
            assert [i["hit"]["text"] for i in items] == ["台東預計 8 處", "臺東預計八處"]
        client.delete(f"/api/v1/meetings/{a}/permanent").raise_for_status()
        assert client.post(SEARCH, json={"meeting_ids": [a], "q": "台東"}).json()["items"] == []


def test_workspace_matches_literal_text_and_captions_without_changing_the_source() -> None:
    with TestClient(app) as client:
        mid = _written(client, "不同數字", "130 秒", "0.30 秒", "三百三十秒", "ABx100")
        original = "AＢ_% Straße，三十 秒"
        caption = f"WEBVTT\n\n00:00:00.100 --> 00:00:01.500\n{original}\n"
        response = client.post(
            "/api/v1/caption-records",
            data={"meeting_date": "2025-05-01"},
            files={"captions": ("驗證.vtt", caption.encode())},
        )
        response.raise_for_status()
        for term in ("ab_%", "STRASSE", "30 秒", "三十秒", "３０秒"):
            payload = {"meeting_ids": [mid, response.json()["id"]], "q": term}
            (pair,) = client.post(SEARCH, json=payload).json()["items"]
            assert pair["hit"]["text"] == original and pair["hit"]["start_ms"] == 100
            assert pair["meeting_date"] == "2025-05-01"


@pytest.mark.parametrize(
    "invalid",
    [
        {"meeting_ids": []},
        {"meeting_ids": [" "]},
        {"q": " "},
        {"q": "問" * 201},
        {"offset": -1},
        {"limit": 51},
    ],
)
def test_workspace_rejects_invalid_searches(invalid: dict[str, object]) -> None:
    with TestClient(app) as client:
        data = {"meeting_ids": ["a"], "q": "範圍", **invalid}
        assert client.post(SEARCH, json=data).status_code == 422
