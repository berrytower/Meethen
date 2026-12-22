from concurrent.futures import ThreadPoolExecutor
from typing import Any
from uuid import uuid4

from fastapi.testclient import TestClient
from meethen.db import SessionLocal
from meethen.main import app
from meethen.models import TranscriptSegment
from sqlalchemy import select

RECORDS = "/api/v1/written-records"
MEETINGS = "/api/v1/meetings"


def _input(line: str, parent: str | None = None) -> dict[str, Any]:
    return {"title": "進度表", "passages": [{"text": line}], "revision_of": parent}


def _record(client: TestClient, text: str, parent: str | None = None) -> str:
    response = client.post(RECORDS, json=_input(text, parent))
    response.raise_for_status()
    return str(response.json()["id"])


def test_same_name_does_not_change_an_old_record_or_implicitly_form_a_revision() -> None:
    with TestClient(app) as client:
        first = _record(client, "原承諾")
        independent = _record(client, "另一個專案")
        assert independent != first
        assert client.get(f"{RECORDS}/{first}/versions").json()["next"] is None
        assert client.post(RECORDS, json=_input("另一個專案", first)).status_code == 409
        assert client.post(RECORDS, json=_input("原承諾", first)).status_code == 409
        assert client.post(RECORDS, json=_input("來源錯誤", "missing")).status_code == 422
        second = _record(client, "延到週五", first)
        third = _record(client, "待確認", second)
        assert _record(client, "延到週五", first) == second
        assert _record(client, "延到週五") == second
        assert client.post(RECORDS, json=_input("原承諾", third)).status_code == 409
        assert client.get(f"{MEETINGS}/{first}/transcript").json()[0]["text"] == "原承諾"
        links = client.get(f"{RECORDS}/{second}/versions").json()
        assert links["previous"]["id"] == first
        assert links["next"]["id"] == third
        assert not links["previous_removed"]
        client.delete(f"{MEETINGS}/{first}/permanent").raise_for_status()
        deleted = client.get(f"{RECORDS}/{second}/versions").json()
        assert deleted["previous"] is None and deleted["previous_removed"]
        assert deleted["next"]["id"] == third
        assert client.get(f"{RECORDS}/{first}/versions").status_code == 404


def test_simultaneous_revisions_do_not_fork_or_leave_a_failed_import_behind() -> None:
    with TestClient(app) as client:
        token = str(uuid4())
        parent = _record(client, token)

        def write(line: str) -> int:
            return client.post(RECORDS, json=_input(line, parent)).status_code

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(write, [token + "甲", token + "乙"]))
        assert sorted(results) == [200, 409]
        with SessionLocal() as session:
            matches = select(TranscriptSegment.id).where(TranscriptSegment.text.startswith(token))
            assert len(session.scalars(matches).all()) == 2
