import hashlib
import io
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from meethen.config import get_settings
from meethen.db import SessionLocal
from meethen.main import app
from meethen.models import CaptionRecord, Meeting, PipelineJob
from sqlalchemy import select

IMPORT = "/api/v1/caption-records"
MEETINGS = "/api/v1/meetings"
VTT = (
    "\ufeffWEBVTT source\r\n\r\nNOTE original note\r\n\r\nclip-7\r\n"
    "00:00:00.125 --> 00:00:00.875 align:start\r\n<v 王芳>保留<i>原文</i> &amp; 換行\r\n第二行\r\n\r\n"
    "8\r\n00:00:00.675 --> 00:00:00.925\r\n<v.guild Min>另一句</v>\r\n\r\n"
    "9\r\n00:00:00.925 --> 00:00:00.975\r\n尾句\r\n"
).encode()


def _wav() -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as output:
        output.setparams((1, 2, 8000, 8000, "NONE", "not compressed"))
        output.writeframes(bytes(16000))
    return buf.getvalue()


def test_caption_and_audio_preserve_source_and_deduplicate_concurrent_import() -> None:
    recording = _wav()
    files = {"captions": ("來源.vtt", VTT), "media": ("original.wav", recording)}
    source = "https://example.org/collection/5"
    data = {
        "source_url": source,
        "title": "同場聽讀",
        "meeting_date": "2024-02-20",
        "attribution": "Archive · CC BY",
    }
    with TestClient(app) as client, ThreadPoolExecutor(max_workers=2) as pool:
        media_root = get_settings().media_dir
        earlier = set(media_root.iterdir()) if media_root.exists() else set()
        identity = {
            "kind": "captions",
            "captions": hashlib.sha256(VTT).hexdigest(),
            "media": hashlib.sha256(recording).hexdigest(),
            **data,
        }
        preview = client.post("/api/v1/imports/preview", json=identity).json()
        assert preview["existing"] is None
        responses = [pool.submit(client.post, IMPORT, data=data, files=files) for _ in range(2)]
        first, second = (future.result().json() for future in responses)
        assert first["id"] == second["id"] and first["existing"] != second["existing"]
        duplicate = client.post("/api/v1/imports/preview", json=identity).json()
        assert (
            duplicate["digest"] == preview["digest"] and duplicate["existing"]["id"] == first["id"]
        )
        url = f"{MEETINGS}/{first['id']}"
        assert set(media_root.iterdir()) - earlier == {media_root / first["id"]}
        info = client.get(url).json()
        assert info["caption_record"] == {
            "source_url": source,
            "filename": "來源.vtt",
            "meeting_date": "2024-02-20",
            "attribution": "Archive · CC BY",
        }
        assert (
            info["status"] == "ready"
            and info["transcript_available"]
            and info["duration_ms"] is None
        )
        rows = client.get(url + "/transcript").json()
        assert [(row["start_ms"], row["end_ms"], row["overlap"]) for row in rows] == [
            (125, 875, True),
            (675, 925, True),
            (925, 975, False),
        ]
        assert [row["speaker"]["label"] if row["speaker"] else None for row in rows] == [
            "王芳",
            "Min",
            None,
        ]
        assert rows[0]["text"] == "保留原文 & 換行\n第二行"
        hit = client.get("/api/v1/search/transcript", params={"q": "保留原文 & 換行"}).json()[
            "items"
        ][0]
        assert (hit["id"], hit["start_ms"], hit["source_url"]) == (rows[0]["id"], 125, source)
        assert hit["attribution"] == rows[0]["attribution"] == data["attribution"]
        scoped = client.post(
            "/api/v1/workspace/search", json={"q": "保留原文", "meeting_ids": [first["id"]]}
        ).json()["items"][0]["hit"]
        assert (scoped["id"], scoped["attribution"], scoped["source_url"]) == (
            hit["id"],
            data["attribution"],
            source,
        )
        assert info["media_available"]
        assert client.get(url + "/reading-position").status_code == 200
        playable = client.get(
            "/api/v1/search/transcript", params={"q": "保留原文 & 換行", "media_only": True}
        ).json()["items"]
        assert any(item["id"] == hit["id"] for item in playable)
        assert client.get(url + "/media", headers={"Range": "bytes=0-3"}).content == b"RIFF"
        rejected = client.post(url + "/retry", json={"analysis_provider": "codex"})
        assert rejected.status_code == 409
        assert rejected.json()["detail"] == "retry_captions"
        with SessionLocal() as session:
            stored = session.get(Meeting, first["id"])
            assert stored and stored.media_path == f"media/{first['id']}/recording.wav"
            assert not session.scalar(
                select(PipelineJob.id).where(PipelineJob.meeting_id == first["id"])
            )
        assert client.delete(url + "/media").status_code == 204
        assert client.get(url + "/exports/original").content == VTT
        assert client.get(url + "/exports/vtt").content == VTT
        assert client.get(url + "/exports/json").status_code == 404
        assert client.post(IMPORT, data=data, files=files).json()["existing"]
        assert client.get(url + "/media").status_code == 404
        assert client.delete(url + "/permanent").status_code == 204
        assert not (media_root / first["id"]).exists()
        with SessionLocal() as session:
            assert session.get(CaptionRecord, first["id"]) is None


def test_srt_caption_only_keeps_turns_with_shared_timing_and_original_bytes() -> None:
    content = "1\n00:01:02,042 --> 00:01:04,041\n- Rita: First.\n- 张：简体原稿。\n".encode()
    with TestClient(app) as client:
        result = client.post(IMPORT, files={"captions": ("discussion.srt", content)}).json()
        url = f"{MEETINGS}/{result['id']}"
        assert client.get(url).json()["media_filename"] is None
        assert client.get(url + "/media").status_code == 404
        assert client.get(url + "/exports/original").content == content
        rows = client.get(url + "/transcript").json()
        assert all("attribution" not in row for row in rows)
        assert [(r["speaker"]["label"], r["text"], r["start_ms"]) for r in rows] == [
            ("Rita", "First.", 62042),
            ("张", "简体原稿。", 62042),
        ]
        assert (
            client.post(IMPORT, files={"captions": ("discussion.srt", content)}).json()["id"]
            == result["id"]
        )
        assert client.delete(url + "/permanent").status_code == 204


@pytest.mark.parametrize(
    ("captions", "media", "status", "detail"),
    [
        (("bad.vtt", b"missing header"), None, 422, "caption_header"),
        (("bad.vtt", b"WEBVTT\n\n01:00.500 --> 00:00.100\nBad"), None, 422, "caption_duration:1"),
        (
            ("bad.srt", b"1\n00:00:01,000 --> 00:00:02,000\nfirst\n\nmalformed"),
            None,
            422,
            "caption_timing:2",
        ),
        (("bad.vtt", b"\xff"), None, 422, "caption_encoding"),
        (("bad.txt", VTT), None, 415, "caption_format"),
        (("bad.vtt", bytes(4 * 1024 * 1024 + 1)), None, 413, "caption_size"),
        (("ok.vtt", VTT), ("bad.wav", b""), 422, "empty_media"),
        (("ok.vtt", VTT), ("bad.txt", b"words"), 415, "unsupported_media"),
    ],
    ids=[
        "header",
        "reversed",
        "bad-last-cue",
        "encoding",
        "caption-format",
        "size",
        "empty-media",
        "media-format",
    ],
)
def test_rejected_import_never_publishes_partial_record(
    captions: tuple[str, bytes], media: tuple[str, bytes] | None, status: int, detail: str
) -> None:
    files = {"captions": captions}
    if media:
        files["media"] = media
    with TestClient(app) as client:
        root: Path = get_settings().media_dir
        earlier = set(root.iterdir()) if root.exists() else set()
        response = client.post(IMPORT, files=files, data={"title": "Invalid import"})
        assert response.status_code == status
        assert response.json()["detail"] == detail
        assert (set(root.iterdir()) if root.exists() else set()) == earlier
        with SessionLocal() as session:
            assert (
                session.scalar(select(Meeting.id).where(Meeting.title == "Invalid import")) is None
            )
