from __future__ import annotations

import json
import struct
import wave
from pathlib import Path

import pytest
from meethen.evidence import (
    align_segments_to_speakers,
    build_chunk_ranges,
    build_qc_report,
    finalize_transcript,
    parse_teams_transcript,
    prepare_audio_chunks,
    render_transcript_outputs,
)


@pytest.mark.parametrize(
    ("requested", "detected", "source", "expected"),
    [
        ("zh", None, "头发、开发 API", "頭髮、開發 API"),
        ("auto", "Chinese", "会议记录在这里。", "會議記錄在這裡。"),
        ("auto", "en", "Review the 会议记录 in Git.", "Review the 會議記錄 in Git."),
        ("auto", None, "已经完成。", "已經完成。"),
        ("auto", "ja", "株式会社", "株式会社"),
        ("auto", None, "次の会議です。", "次の会議です。"),
        ("ja", None, "会議", "会議"),
        ("auto", None, "API v2.1 – release", "API v2.1 – release"),
    ],
)
def test_finalize_transcript_converts_only_utterance_text(
    requested: str, detected: str | None, source: str, expected: str
) -> None:
    row = {
        "sequence": 0,
        "speaker": "张伟",
        "start": 1.25,
        "end": 2.0,
        "text": source,
        "evidence": {"raw_segment_index": 4, "language": detected},
    }
    assert finalize_transcript([row], requested) == [{**row, "text": expected}]
    assert row["text"] == source


def test_chunk_ranges_use_bounded_overlap() -> None:
    ranges = build_chunk_ranges(0, 65, chunk_seconds=30, overlap_seconds=5)

    assert ranges == [
        {"index": 0, "start": 0, "end": 30},
        {"index": 1, "start": 25, "end": 55},
        {"index": 2, "start": 50, "end": 65},
    ]


def test_real_pcm_chunks_respect_asr_limit_and_preserve_overlap(tmp_path: Path) -> None:
    sample_rate = 16_000
    duration = 1200.25
    media = tmp_path / "long-meeting.wav"
    with wave.open(str(media), "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(sample_rate)
        # Stream small blocks so a realistic long recording does not require a large buffer.
        for second in range(1200):
            audio.writeframesraw(struct.pack("<h", second) * sample_rate)
        audio.writeframesraw(struct.pack("<h", 1200) * (sample_rate // 4))

    chunks, measured_duration = prepare_audio_chunks(media, tmp_path / "chunks")

    assert measured_duration == pytest.approx(duration)
    assert [(item["start"], item["end"]) for item in chunks] == [
        (0.0, 600.0),
        (595.0, 1195.0),
        (1190.0, 1200.25),
    ]
    assert [item["accept_start"] for item in chunks] == [0.0, 600.0, 1195.0]
    previous_tail: bytes | None = None
    for chunk in chunks:
        with wave.open(str(chunk["path"]), "rb") as audio:
            assert (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) == (
                1,
                2,
                sample_rate,
            )
            chunk_duration = audio.getnframes() / audio.getframerate()
            assert chunk_duration <= 600.0
            assert chunk_duration == pytest.approx(chunk["end"] - chunk["start"])
            if previous_tail is not None:
                assert audio.readframes(5 * sample_rate) == previous_tail
            audio.setpos(audio.getnframes() - 5 * sample_rate)
            previous_tail = audio.readframes(5 * sample_rate)

    with wave.open(str(chunks[-1]["path"]), "rb") as final:
        final.setpos(final.getnframes() - sample_rate // 4)
        assert final.readframes(sample_rate // 4) == struct.pack("<h", 1200) * (sample_rate // 4)


def test_audio_chunk_cache_separates_changed_geometry(tmp_path: Path) -> None:
    media = tmp_path / "meeting.wav"
    with wave.open(str(media), "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(16_000)
        audio.writeframes(bytes(7 * 16_000 * 2))
    output = tmp_path / "chunks"

    old_chunks, _ = prepare_audio_chunks(media, output, chunk_seconds=4, overlap_seconds=1)
    old_files = {chunk["path"]: chunk["path"].read_bytes() for chunk in old_chunks}
    new_chunks, duration = prepare_audio_chunks(media, output, chunk_seconds=3, overlap_seconds=1)

    assert duration == 7.0
    assert {chunk["path"] for chunk in new_chunks}.isdisjoint(old_files)
    assert all(path.read_bytes() == original for path, original in old_files.items())
    assert [(chunk["start"], chunk["end"]) for chunk in new_chunks] == [
        (0.0, 3.0),
        (2.0, 5.0),
        (4.0, 7.0),
    ]
    for chunk in new_chunks:
        with wave.open(str(chunk["path"]), "rb") as audio:
            assert audio.getnframes() / audio.getframerate() == 3.0


@pytest.mark.parametrize(
    ("chunk", "overlap"),
    [(0, 0), (10, -1), (10, 10), (10, 11)],
)
def test_chunk_ranges_reject_invalid_configuration(chunk: float, overlap: float) -> None:
    with pytest.raises(ValueError):
        build_chunk_ranges(0, 60, chunk_seconds=chunk, overlap_seconds=overlap)


def test_teams_vtt_is_used_only_for_speaker_timing(tmp_path: Path) -> None:
    source = tmp_path / "teams.vtt"
    source.write_text(
        "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v 怡君>這段文字不可信任\n\n"
        "00:00:04.000 --> 00:00:08.000\n柏翰: 也不要拿來當逐字稿\n",
        encoding="utf-8",
    )

    turns = parse_teams_transcript(source)

    assert turns == [
        {"speaker": "怡君", "start": 1.0, "end": 4.0, "source": "teams"},
        {"speaker": "柏翰", "start": 4.0, "end": 8.0, "source": "teams"},
    ]
    serialized = json.dumps(turns, ensure_ascii=False)
    assert "不可信任" not in serialized
    assert "不要拿來" not in serialized


def test_alignment_qc_and_exports_preserve_timestamped_evidence(tmp_path: Path) -> None:
    raw = [
        {"index": 0, "start": 1.5, "end": 3.0, "text": "採用本機推論", "avg_logprob": -0.2},
        {"index": 1, "start": 3.0, "end": 5.5, "text": "九月交付", "avg_logprob": -1.2},
    ]
    speakers = [
        {"speaker": "怡君", "start": 0.0, "end": 4.0},
        {"speaker": "柏翰", "start": 3.5, "end": 8.0},
    ]

    aligned = align_segments_to_speakers(raw, speakers)
    report = build_qc_report(aligned)
    paths = render_transcript_outputs(tmp_path, "產品同步", aligned)

    assert aligned[0]["speaker"] == "怡君"
    assert aligned[1]["speaker"] == "柏翰"
    assert aligned[1]["overlap"] is True
    assert aligned[0]["evidence"]["raw_segment_index"] == 0
    assert {issue["kind"] for issue in report["issues"]} == {
        "overlapping_speakers",
        "low_confidence",
    }
    assert "[00:00:02] 怡君" in paths["md"].read_text(encoding="utf-8")
    assert "00:00:01,500 --> 00:00:03,000" in paths["srt"].read_text(encoding="utf-8")
