import shutil
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi.testclient import TestClient
from meethen.config import get_settings
from meethen.db import SessionLocal
from meethen.main import app
from meethen.models import ListeningChapter, Meeting, new_id


def _seed(path: Path | None, *, mode: str = "none", duration: int | None = 10_000) -> str:
    mid = new_id()
    stored = None
    if path:
        stored = f"media/{mid}/recording.wav"
        retained = get_settings().data_dir / stored
        retained.parent.mkdir()
        shutil.copyfile(path, retained)
    with SessionLocal.begin() as session:
        meeting = Meeting(
            id=mid,
            title="Listening test",
            status="ready",
            speaker_mode=mode,
            duration_ms=duration,
            media_path=stored,
            media_filename=path.name if path else None,
        )
        session.add(meeting)
        session.flush()
        return meeting.id


def _body(title: str, note: str = "", revision: str | None = None) -> dict[str, str | None]:
    return {"title": title, "note": note, "expected_revision": revision}


def test_chapters_keep_exact_order_independent_of_transcript_and_survive_audio_removal(
    tmp_path: Path,
) -> None:
    path = tmp_path / "capture.wav"
    path.touch()
    with TestClient(app) as client:
        meeting_id = _seed(path)
        url = f"/api/v1/meetings/{meeting_id}/listening-chapters"
        assert client.get(url).json() == []
        late = client.put(url + "/8599", json=_body("Owner", "Follow the handoff.")).json()
        first = client.put(url + "/1225", json=_body("  Problem  ", "Listen for the pause.")).json()
        assert first["title"] == "Problem" and first["start_ms"] == 1225
        assert client.get(url).json() == [first, late]
        assert client.put(url + "/1225", json=_body("Problem", first["note"])).json() == first
        assert client.put(url + "/1225", json=_body("Another person's label")).status_code == 409
        assert client.put(url + "/10000", json=_body("Past end")).status_code == 422
        assert client.put(url + "/-1", json=_body("Before start")).status_code == 422
        assert client.put(url + "/333", json=_body("   ")).status_code == 422
        assert client.put(url + "/0", json=_body("Opening")).status_code == 200
        assert client.delete(url.rsplit("/", 1)[0] + "/media").status_code == 204
        assert client.put(url + "/1850", json=_body("Removed recording")).status_code == 409
        edited = client.put(
            url + "/1225", json=_body("Opening question", "New note", first["revision"])
        ).json()
        assert edited["note"] == "New note" and edited["revision"] != first["revision"]
        assert (
            client.delete(
                url + "/1225", params={"expected_revision": first["revision"]}
            ).status_code
            == 409
        )
        for _ in range(2):
            assert (
                client.delete(
                    url + "/1225", params={"expected_revision": edited["revision"]}
                ).status_code
                == 204
            )
        assert [r["start_ms"] for r in client.get(url).json()] == [0, 8599]
        assert client.delete(url.rsplit("/", 1)[0] + "/permanent").status_code == 204
        assert client.get(url).status_code == 404
        with SessionLocal() as session:
            assert session.get(ListeningChapter, (meeting_id, 8599)) is None


def test_caption_audio_uses_the_recording_duration_and_text_only_has_no_marks(
    tmp_path: Path,
) -> None:
    path = tmp_path / "original.wav"
    with wave.open(str(path), "wb") as output:
        output.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        output.writeframes(bytes(16000))
    with TestClient(app) as client:
        for mode in ("captions", "written"):
            text = _seed(None, mode=mode, duration=None)
            assert (
                client.put(
                    f"/api/v1/meetings/{text}/listening-chapters/0", json=_body("No audio")
                ).status_code
                == 409
            )
        audio = _seed(path, mode="captions", duration=None)
        url = f"/api/v1/meetings/{audio}/listening-chapters"
        assert client.put(url + "/999", json=_body("Closing syllable")).status_code == 200
        assert client.put(url + "/1000", json=_body("After the end")).status_code == 422


def test_concurrent_listeners_keep_independent_chapters_and_stale_edits_cannot_overwrite(
    tmp_path: Path,
) -> None:
    path = tmp_path / "concurrent.wav"
    path.touch()
    with TestClient(app) as client, ThreadPoolExecutor(max_workers=2) as pool:
        meeting_id = _seed(path)
        url = f"/api/v1/meetings/{meeting_id}/listening-chapters"
        requests = [
            pool.submit(client.put, url + f"/{ms}", json=_body(str(ms))) for ms in (203, 150)
        ]
        assert all(result.result().status_code == 200 for result in requests)
        first, later = client.get(url).json()
        assert [first["start_ms"], later["start_ms"]] == [150, 203]
        same = url + "/150"
        requests = [
            pool.submit(client.put, same, json=_body(title, revision=first["revision"]))
            for title in ("First writer", "Other writer")
        ]
        assert sorted(result.result().status_code for result in requests) == [200, 409]
        latest = client.get(url).json()[0]
        assert (
            client.delete(same, params={"expected_revision": latest["revision"]}).status_code == 204
        )
        restored = client.put(same, json=_body("Recreated")).json()
        assert restored["revision"] != latest["revision"]
        assert (
            client.delete(same, params={"expected_revision": latest["revision"]}).status_code == 409
        )
