from fastapi.testclient import TestClient
from meethen.db import SessionLocal
from meethen.main import app
from meethen.models import Meeting, Speaker, TranscriptSegment, new_id


def test_window_filters_and_focus_use_the_same_meeting_and_stable_order() -> None:
    with TestClient(app) as client, SessionLocal.begin() as setup:
        meeting = Meeting(title="Window test", speaker_mode="written", status="ready")
        foreign = Meeting(title="Foreign window", speaker_mode="written", status="ready")
        alias = Speaker(
            meeting=meeting, label="SPK_01", display_name="Alex Élodie", source="written"
        )
        # Pairs share sequence numbers and arrive in reverse ID order.
        ids = sorted(new_id() for _ in range(123))
        for i in reversed(range(123)):
            setup.add(
                TranscriptSegment(
                    id=ids[i],
                    meeting=meeting,
                    sequence=i // 2,
                    start_ms=0,
                    end_ms=0,
                    speaker=alias if i % 2 == 0 else None,
                    evidence={"locator": f"§ {i + 1}"},
                    text=f"Rare 100% {i}" if i == 122 else f"Quote {i}",
                )
            )
        outside = TranscriptSegment(
            meeting=foreign, sequence=0, start_ms=0, end_ms=0, text="Elsewhere"
        )
        setup.add(outside)
        setup.flush()
        mid, other, fid = meeting.id, foreign.id, outside.id
    url = f"/api/v1/meetings/{mid}"
    with TestClient(app) as client:
        assert client.get(url).json()["transcript_count"] == 123

        def window(**params: str | int) -> dict:
            response = client.get(url + "/transcript-window", params=params)
            assert response.status_code == 200
            return response.json()

        target = window(focus=ids[81])
        assert (target["page"], target["total"]) == (3, 123)
        assert [r["id"] for r in target["rows"]] == ids[80:120]
        assert target["anchors"] == ["§ 1", "§ 41", "§ 81", "§ 121"]
        assert target["rows"][1]["start_ms"] is None and target["rows"][1]["end_ms"] is None
        assert window(page=400)["rows"][-1]["id"] == ids[-1]
        assert [r["id"] for r in window(q="100%")["rows"]] == [ids[-1]]
        for name in ("alex", "élodie", "spk_01"):
            found = window(q=name, focus=ids[122])
            assert (found["page"], found["total"]) == (2, 62)
            assert [r["id"] for r in found["rows"]] == ids[80::2]
        assert window(q="No such passage") == {"page": 1, "total": 0, "anchors": [], "rows": []}
        assert [r["id"] for r in window(q="§ 123", picker="passages")["rows"]] == [ids[122]]
        assert window(q="§ 123", picker="audio")["total"] == 0
        for missing in (fid, new_id()):
            assert [r["id"] for r in window(focus=missing)["rows"]] == ids[:40]
        bounded = client.get(
            url + "/transcript",
            params=[("ids", ids[122]), ("ids", fid), ("ids", new_id()), ("ids", ids[0])],
        )
        assert [r["id"] for r in bounded.json()] == [ids[0], ids[122]]
        position = url + "/reading-position"
        assert client.get(position, params={"segment_id": ids[81]}).json() == {
            "title": "Window test",
            "locator": "§ 82",
            "start_ms": None,
        }
        assert client.get(position, params={"segment_id": fid}).status_code == 404
        assert client.get(position).status_code == 404
        with SessionLocal.begin() as edit:
            edit.delete(edit.get(TranscriptSegment, ids[81]))
        assert client.get(position, params={"segment_id": ids[81]}).status_code == 404
        after_delete = window(focus=ids[81])
        assert after_delete["total"] == 122 and after_delete["page"] == 1
        assert client.delete(f"/api/v1/meetings/{other}/permanent").status_code == 204
        assert client.delete(url + "/permanent").status_code == 204
        assert client.get(url + "/transcript-window").status_code == 404


def test_audio_picker_finds_the_displayed_byline_and_omits_unplayable_passages() -> None:
    with TestClient(app) as client, SessionLocal.begin() as setup:
        meeting = Meeting(title="Recorded design meeting", status="ready")
        speaker = Speaker(meeting=meeting, label="A", display_name="Participant", source="manual")
        valid = TranscriptSegment(
            meeting=meeting,
            sequence=1,
            start_ms=359280,
            end_ms=360000,
            speaker=speaker,
            text="Playable quote",
        )
        setup.add_all(
            [
                valid,
                TranscriptSegment(
                    meeting=meeting, sequence=2, start_ms=359900, end_ms=359900, text="Empty clip"
                ),
                TranscriptSegment(
                    meeting=meeting,
                    sequence=3,
                    start_ms=359280,
                    end_ms=360000,
                    text="Written quote",
                    evidence={"locator": "§ 1"},
                ),
            ]
        )
        setup.flush()
        mid, target = meeting.id, valid.id
    with TestClient(app) as client:
        url = f"/api/v1/meetings/{mid}"
        for needle in ("", "05:59", "Participant · 05:59"):
            result = client.get(url + "/transcript-window", params={"picker": "audio", "q": needle})
            assert result.status_code == 200
            assert [row["id"] for row in result.json()["rows"]] == [target]
        assert client.delete(url + "/permanent").status_code == 204
