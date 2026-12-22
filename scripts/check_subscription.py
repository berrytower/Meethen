"""Exercise one fixed synthetic draft through the installed subscription. Never open the daily DB."""

from __future__ import annotations

import argparse
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi import FastAPI
from fastapi.testclient import TestClient


def reviewed_minutes(records: TestClient, browser: TestClient, path: str) -> None:
    """Organize the full synthetic meeting, verify the narrow decision and reopen."""
    passages = [{"text": f"測試會議第 {n} 項，例行點名，無其他事項。"} for n in range(1, 100)]
    passages[40] = {"text": "全店都可以嗎？"}
    passages[41] = {"text": "會議決議只同意兩店試辦，晚間結果待補，其他店尚未核准。"}
    passages[42] = {"text": "小林承諾下週一補上兩店晚間的測試結果。"}
    mid = (
        records.post(
            "/api/v1/written-records",
            json={"title": "MH-OMIT-99", "meeting_date": "2026-12-01", "passages": passages},
        )
        .raise_for_status()
        .json()["id"]
    )
    url = f"/api/v1/meetings/{mid}"
    scope = {"meeting_id": mid, "language": "zh-TW", "first": 1, "last": 99}
    preview = browser.post(path + "minutes/preview", json=scope).raise_for_status().json()
    if [row["text"] for row in preview["sources"]] != [p["text"] for p in passages] or not preview[
        "subscription"
    ]:
        raise RuntimeError("Check preview")
    print("Synthetic full meeting preview ready", preview["prompt_version"], flush=True)
    approval = {"token": preview["token"]}
    sent = browser.post(path + "minutes/generate", json=approval)
    if not sent.is_success:
        print("No automatic retry. HTTP", sent.status_code, flush=True)
        raise RuntimeError("Generation failed")
    content = sent.json()["content"]
    decision = preview["sources"][41]["id"]
    owner = preview["sources"][42]["id"]
    if not (
        any(
            decision in item["citations"]
            and any(term in item["text"] for term in ("兩店", "兩家", "2 店", "2家", "二店", "2店"))
            for item in content["decisions"]
        )
        and any(
            owner in item["citations"] and "小林" in item["text"] and "晚間" in item["text"]
            for item in content["actions"]
        )
        and "MH-OMIT" not in str(content)
        and records.get(url + "/minutes").json() is None
    ):
        raise RuntimeError("Check synthetic scope and citations")
    adopted = (
        browser.post(path + "minutes/save", json=approval | {"content": content})
        .raise_for_status()
        .json()
    )
    if (
        adopted["revision"] != 1
        or records.get(url + "/minutes").json() != adopted
        or records.get(url).json()["summary"]
    ):
        raise RuntimeError("Check adoption")
    print("PASS 99 passages, two stores, evening action, preview, adoption and reopen.", flush=True)


def verify(root: Path, minutes: bool = False) -> None:
    from meethen.text_workspace import configure

    target = configure(root, "acceptance.db")
    from meethen.config import get_settings

    settings = get_settings()
    if settings.database_url != "sqlite:///" + target.as_posix() or not settings.text_only:
        raise RuntimeError("Expected a new isolated process")
    from meethen import db
    from meethen.draft_assistant import Assistant, router
    from meethen.main import app
    from meethen.subscription import ChatGPTAccount

    local = FastAPI()
    local.state.drafts = Assistant(
        settings.port, ChatGPTAccount(settings), settings.draft_prompt_version
    )
    local.include_router(router)
    origin = f"http://127.0.0.1:{settings.port}"
    path = "/api/v1/workspace/ai/"
    try:
        with (
            TestClient(app) as records,
            TestClient(
                local,
                base_url=origin,
                client=("127.0.0.1", 9810),
                headers={"Origin": origin, "X-Meethen-Draft": "1"},
            ) as browser,
        ):
            if minutes:
                reviewed_minutes(records, browser, path)
                return
            mid = records.post(
                "/api/v1/written-records",
                json={
                    "title": "Synthetic acceptance",
                    "meeting_date": "2026-12-01",
                    "passages": [
                        {"text": "新店會議需要分別提供午間與晚間結果。"},
                        {"text": "午間已有結果，晚間仍缺資料。"},
                        {"text": "不要引用的其他案號 MH-OMIT-99"},
                    ],
                },
            ).json()["id"]
            ids = [r["id"] for r in records.get(f"/api/v1/meetings/{mid}/transcript").json()]
            body = {
                "question": "新店兩時段資料都交了嗎？請分時段回答。",
                "mode": "check",
                "language": "zh-TW",
                "segment_ids": ids,
            }
            preview = browser.post(path + "preview", json=body).json()
            if (
                len(ids) != 3
                or [r["id"] for r in preview["sources"]] != ids
                or not preview["subscription"]
            ):
                raise RuntimeError("Preview or model catalog unavailable")
            print("Synthetic preview ready", preview["prompt_version"], flush=True)
            confirmed = {**body, "token": preview["token"], "selected": ids[:2]}
            sent = browser.post(path + "generate", json=confirmed)
            if not sent.is_success:
                print("No automatic retry. HTTP", sent.status_code, flush=True)
                raise RuntimeError("Subscription draft rejected")
            result = sent.json()
            text = result["draft"]
            cited = {cid for row in result["claims"] for cid in row["citations"]}
            if not (
                cited
                and cited <= set(ids[:2])
                and "午" in text
                and "晚" in text
                and any(s in text for s in ("缺", "未", "補", "尚無", "沒有"))
                and "MH-OMIT" not in str(result)
                and "全部完成" not in text
            ):
                raise RuntimeError("Synthetic result requires review")
            if browser.post(path + "check", json=confirmed).status_code != 204:
                raise RuntimeError("Citation check failed")
            if browser.post(path + "generate", json=confirmed).status_code != 409:
                raise RuntimeError("Consent was not consumed")
            print("PASS synthetic noon, missing evening, citations and single use", flush=True)
    finally:
        db.engine.dispose()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--send", action="store_true", help="Use the authorized plan once on synthetic input."
    )
    parser.add_argument(
        "--minutes", action="store_true", help="Use the 99-passage synthetic meeting."
    )
    args = parser.parse_args()
    if not args.send:
        print("No network request. Pass --send to verify one synthetic draft.")
        return 0
    try:
        with TemporaryDirectory(prefix="meethen-plan-") as root:
            verify(Path(root), args.minutes)
    except Exception as exc:
        print("Check stopped:", type(exc).__name__)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
