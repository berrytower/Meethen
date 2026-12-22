from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient
from meethen.db import SessionLocal
from meethen.main import app
from meethen.models import WrittenAttributionRevision, WrittenRecord

API = "/api/v1"
WRITTEN = API + "/written-records"


def test_correct_credit_keeps_import_identity_passages_and_citations() -> None:
    with TestClient(app) as client:
        original = "Copyright Node contributors · MIT"
        full = original + "\n\nThe license applies to these minutes."
        payload = {
            "title": "May diagnostics workgroup",
            "meeting_date": "2025-05-29",
            "source_url": "https://example.org/minutes.md",
            "attribution": original,
            "passages": [
                {"text": "Keep the diagnostic fixture.", "locator": "§ 4"},
                {"text": "Next item"},
            ],
        }
        created = client.post(WRITTEN, json=payload).json()
        mid = created["id"]
        meeting = API + "/meetings/" + mid
        credit_url = WRITTEN + "/" + mid + "/attribution"
        rows = client.get(meeting + "/transcript").json()
        anchor = rows[0]["id"]
        with SessionLocal() as session:
            record = session.get(WrittenRecord, mid)
            assert record
            identity = (record.digest, record.imported_at)
        case = client.post(
            API + "/cases", json={"title": "Diagnostics", "meeting_ids": [mid]}
        ).json()
        assert client.get(credit_url).json() == {
            "original_attribution": original,
            "attribution": original,
            "version": 0,
        }
        assert client.patch(
            credit_url, json={"expected_version": 0, "attribution": full}
        ).json() == {
            "original_attribution": original,
            "attribution": full,
            "version": 1,
        }
        assert client.get(meeting).json()["written_record"]["attribution"] == full
        updated = client.get(meeting + "/transcript").json()
        assert updated == [{**row, "attribution": full} for row in rows]
        assert full in client.get(meeting + "/exports/md").text
        templates = client.get(f"{API}/cases/{case['id']}/written-sources").json()
        assert [(row["meeting_id"], row["attribution"]) for row in templates] == [(mid, full)]
        (cited,) = client.get(
            API + "/search/transcript", params={"q": "diagnostic fixture", "case_id": case["id"]}
        ).json()["items"]
        assert cited["id"] == anchor and cited["attribution"] == full
        assert (
            client.patch(
                credit_url, json={"expected_version": 0, "attribution": "stale"}
            ).status_code
            == 409
        )
        for credit in (original, full):
            assert client.post(WRITTEN, json={**payload, "attribution": credit}).json() == {
                **created,
                "existing": True,
            }
        unrelated = {**payload, "attribution": full, "passages": [{"text": "Different content"}]}
        assert client.post(WRITTEN, json=unrelated).json()["id"] != mid
        assert (
            client.patch(credit_url, json={"expected_version": 1, "attribution": full}).json()[
                "version"
            ]
            == 1
        )
        assert (
            client.patch(credit_url, json={"expected_version": 1, "attribution": original}).json()[
                "version"
            ]
            == 2
        )
        assert client.get(meeting + "/transcript").json() == rows
        assert client.post(WRITTEN, json={**payload, "attribution": full}).json()["id"] == mid
        with SessionLocal() as session:
            record = session.get(WrittenRecord, mid)
            assert record and (record.digest, record.imported_at) == identity
        assert client.delete(meeting + "/permanent").status_code == 204
        with SessionLocal() as session:
            assert session.get(WrittenAttributionRevision, (mid, 0)) is None


def test_empty_legacy_credit_can_be_restored_and_concurrent_writers_cannot_overwrite() -> None:
    with TestClient(app) as client, ThreadPoolExecutor(max_workers=2) as pool:
        payload = {"title": "Old record without attribution", "passages": [{"text": "Original"}]}
        mid = client.post(WRITTEN, json=payload).json()["id"]
        url = WRITTEN + "/" + mid + "/attribution"
        assert client.get(url).json()["original_attribution"] is None
        results = [
            pool.submit(client.patch, url, json={"attribution": credit, "expected_version": 0})
            for credit in ("license-a", "license-b")
        ]
        responses = [future.result() for future in results]
        assert sorted(response.status_code for response in responses) == [200, 409]
        credit = client.get(url).json()["attribution"]
        assert client.post(WRITTEN, json={**payload, "attribution": credit}).json()["id"] == mid
        assert client.post(WRITTEN, json=payload).json()["id"] == mid
        assert (
            client.patch(url, json={"attribution": "x" * 4001, "expected_version": 1}).status_code
            == 422
        )
        assert client.patch(url, json={"expected_version": 1}).status_code == 422
        assert client.patch(url, json={"attribution": None, "expected_version": 1}).json() == {
            "original_attribution": None,
            "attribution": None,
            "version": 2,
        }
        assert client.get(WRITTEN + "/missing/attribution").status_code == 404


def test_shared_old_edits_never_select_arbitrary_meeting() -> None:
    with TestClient(app) as client:
        payload = {"title": "Two distinct imports", "passages": [{"text": "Same text"}]}
        originals = {}
        for original in ("First attribution", "Second attribution"):
            data = {**payload, "attribution": original}
            originals[original] = client.post(WRITTEN, json=data).json()["id"]
        assert len(set(originals.values())) == 2
        for mid in originals.values():
            update = client.patch(
                f"{WRITTEN}/{mid}/attribution",
                json={"expected_version": 0, "attribution": "Shared correction"},
            )
            assert update.is_success
        ambiguous = client.post(WRITTEN, json={**payload, "attribution": "Shared correction"})
        assert (
            ambiguous.status_code == 409
            and ambiguous.json()["detail"] == "written_import_ambiguous"
        )
        for original, mid in originals.items():
            assert (
                client.post(WRITTEN, json={**payload, "attribution": original}).json()["id"] == mid
            )
