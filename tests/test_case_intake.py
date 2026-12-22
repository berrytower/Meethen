from fastapi.testclient import TestClient
from meethen.main import app


def test_file_records_preserves_case_notes_and_handles_retries_and_missing_sources() -> None:
    with TestClient(app) as client:

        def record(title: str) -> str:
            imported = client.post(
                "/api/v1/written-records",
                json={
                    "title": title,
                    "passages": [{"text": title}],
                    "attribution": "An earlier source notice.",
                    "source_url": "https://example.org/notes/source.md",
                },
            )
            return imported.json()["id"]

        first, next_one, next_two = (record(name) for name in ("First", "May 8", "May 29"))
        case = client.post(
            "/api/v1/cases",
            json={
                "title": "Maintenance",
                "return_note": "Check the July minutes.",
                "meeting_ids": [first],
            },
        ).json()
        path = "/api/v1/cases/" + case["id"]
        defaults = client.get(path + "/written-sources").json()
        assert [row["meeting_id"] for row in defaults] == [first]
        assert defaults[0]["attribution"] == "An earlier source notice."
        payload = {"expected_version": 1, "meeting_ids": [next_one, next_two, next_one]}
        saved = client.post(path + "/meetings", json=payload)
        assert saved.is_success and saved.json()["version"] == 2
        assert [m["id"] for m in saved.json()["meetings"]] == [first, next_one, next_two]
        assert saved.json()["return_note"] == case["return_note"]
        assert client.post(path + "/meetings", json=payload).json() == saved.json()
        assert (
            client.post(
                path + "/meetings", json={"expected_version": 2, "meeting_ids": ["removed"]}
            ).status_code
            == 422
        )
        assert client.get(path).json() == saved.json()
        # A later deliberate removal must survive a delayed retry of the original request.
        changed = client.put(
            path,
            json={
                "expected_version": 2,
                "title": case["title"],
                "return_note": "Ready for July.",
                "meeting_ids": [first, next_two],
            },
        ).json()
        assert client.post(path + "/meetings", json=payload).status_code == 409
        assert client.get(path).json() == changed
