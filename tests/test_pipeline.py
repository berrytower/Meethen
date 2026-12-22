from __future__ import annotations

import json
import wave
from pathlib import Path
from typing import Any

from meethen.api import delete_media
from meethen.config import get_settings
from meethen.db import SessionLocal, create_schema
from meethen.evidence import (
    audio_chunk_config,
    config_hash,
    read_jsonl,
    sha256_file,
    write_json_atomic,
    write_jsonl_atomic,
)
from meethen.local_storage import StorageError
from meethen.models import Decision, Meeting, PipelineJob, TranscriptSegment, new_id
from meethen.pipeline import PipelineRunner
from meethen.schemas import AgentAnalysis
from pytest import MonkeyPatch, mark, raises


def test_pipeline_persists_evidence_bound_record(tmp_path: Path, monkeypatch: MonkeyPatch) -> None:
    create_schema()
    settings = get_settings().model_copy(update={"data_dir": tmp_path})
    mid = new_id()
    media = settings.media_dir / mid / "meeting.wav"
    media.parent.mkdir(parents=True)
    media.write_bytes(b"synthetic-media")
    with SessionLocal() as session:
        meeting = Meeting(
            id=mid,
            title="Synthetic pipeline",
            media_filename=media.name,
            media_path=str(media),
            media_sha256=sha256_file(media),
            speaker_mode="none",
            glossary=["vLLM"],
        )
        session.add(meeting)
        session.flush()
        job = PipelineJob(meeting_id=meeting.id, config_hash=config_hash({"test": True}))
        session.add(job)
        session.commit()
        meeting_id, job_id = meeting.id, job.id

    chunk = tmp_path / "chunk.wav"
    chunk.write_bytes(b"fake-wav")
    monkeypatch.setattr(
        "meethen.pipeline.prepare_audio_chunks",
        lambda *_: (
            [
                {
                    "index": 0,
                    "path": chunk,
                    "start": 0.0,
                    "end": 12.0,
                    "accept_start": 0.0,
                }
            ],
            12.0,
        ),
    )
    runner = PipelineRunner(settings)
    monkeypatch.setattr(
        runner.asr,
        "transcribe",
        lambda *_: {
            "segments": [
                {
                    "start": 0.5,
                    "end": 5.0,
                    "text": "我们决定使用本机 vLLM。",
                    "avg_logprob": -0.1,
                },
                {
                    "start": 5.5,
                    "end": 10.0,
                    "text": "下週完成 benchmark。",
                    "avg_logprob": -0.2,
                },
            ],
            "words": [],
        },
    )

    def fake_analysis(
        segments: list[dict[str, object]], _: list[dict[str, object]]
    ) -> AgentAnalysis:
        first, second = str(segments[0]["id"]), str(segments[1]["id"])
        assert segments[0]["text"] == "我們決定使用本機 vLLM。"
        return AgentAnalysis.model_validate(
            {
                "summary": "團隊採用本機 vLLM，並安排效能測試。",
                "topics": [{"label": "本機推論", "evidence_segment_ids": [first, second]}],
                "keywords": [{"label": "vLLM", "evidence_segment_ids": [first]}],
                "decisions": [{"statement": "採用本機 vLLM。", "evidence_segment_ids": [first]}],
                "action_items": [{"task": "完成 benchmark。", "evidence_segment_ids": [second]}],
                "open_questions": [],
            }
        )

    monkeypatch.setattr(runner.agent, "analyze", fake_analysis)

    runner.run(meeting_id, job_id)

    with SessionLocal() as session:
        meeting = session.get(Meeting, meeting_id)
        job = session.get(PipelineJob, job_id)
        segments = session.query(TranscriptSegment).filter_by(meeting_id=meeting_id).all()
        decision = session.query(Decision).filter_by(meeting_id=meeting_id).one()
        assert meeting is not None and meeting.status == "ready"
        assert job is not None and job.status == "complete" and job.progress == 1.0
        assert len(segments) == 2
        assert segments[0].text == "我們決定使用本機 vLLM。"
        assert (segments[0].start_ms, segments[0].end_ms) == (500, 5000)
        assert decision.evidence_segment_ids == [segments[0].id]

    run_dir = settings.runs_dir / meeting_id
    original = "我们决定使用本机 vLLM。"
    assert read_jsonl(run_dir / "raw" / "whisper.jsonl")[1]["text"] == original
    assert read_jsonl(run_dir / "aligned" / "utterances.jsonl")[0]["text"] == original
    assert (
        read_jsonl(run_dir / "final" / "utterances.jsonl")[0]["text"] == "我們決定使用本機 vLLM。"
    )
    for suffix in ("md", "srt", "vtt"):
        assert "我們決定使用本機 vLLM。" in (run_dir / f"transcript.{suffix}").read_text(
            encoding="utf-8"
        )
    assert (run_dir / "manifest.json").is_file()
    assert (run_dir / "raw" / "whisper.jsonl").is_file()
    assert (run_dir / "aligned" / "utterances.jsonl").is_file()
    assert (run_dir / "qc" / "report.json").is_file()
    assert (run_dir / "transcript.md").is_file()
    assert (run_dir / "analysis" / "meeting-record.json").is_file()
    manifest = json.loads((run_dir / "manifest.json").read_text(encoding="utf-8"))
    metadata = read_jsonl(run_dir / "raw" / "whisper.jsonl")[0]
    assert manifest["config"]["chunk_seconds"] == metadata["chunk_seconds"] == 600.0
    assert manifest["config"]["overlap_seconds"] == metadata["overlap_seconds"] == 5.0


def test_teams_and_manual_removal_use_only_the_selected_workspace(
    tmp_path: Path, monkeypatch: MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    settings = get_settings().model_copy(update={"data_dir": Path("workspace")})
    mid = new_id()
    media = f"media/{mid}/recording.wav"
    teams = f"media/{mid}/teams.vtt"
    for root, speaker in ((tmp_path, "Decoy"), (settings.data_dir, "Workspace")):
        (root / media).parent.mkdir(parents=True)
        (root / media).write_bytes(b"synthetic")
        (root / teams).write_text(
            f"WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n{speaker}: hello\n", encoding="utf-8"
        )
    meeting = Meeting(
        id=mid, title="Teams", speaker_mode="teams", media_path=media, teams_path=teams
    )
    runner = PipelineRunner(settings)
    assert runner._speaker_turns(meeting, 1.0)[0]["speaker"] == "Workspace"
    meeting.teams_path = str(tmp_path / teams)
    with raises(StorageError):
        runner._speaker_turns(meeting, 1.0)
    assert (settings.data_dir / media).read_bytes() == b"synthetic"
    create_schema()
    meeting.status = "ready"
    meeting.teams_path = teams
    with SessionLocal.begin() as session:
        session.add(meeting)
    with SessionLocal() as session:
        delete_media(mid, session, settings)
    assert not (settings.data_dir / media).exists()
    assert (settings.data_dir / teams).exists()
    assert (tmp_path / media).read_bytes() == b"synthetic"


def _pcm_meeting(root: Path, duration: float, mid: str = "isolated-cache-test") -> Meeting:
    reference = f"media/{mid}/recording.wav"
    media = root / reference
    media.parent.mkdir(parents=True)
    remaining = round(duration * 16_000)
    with wave.open(str(media), "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(16_000)
        while remaining:
            count = min(remaining, 16_000)
            audio.writeframesraw(bytes(count * 2))
            remaining -= count
    return Meeting(
        id=mid,
        title="Cache regression",
        media_filename=media.name,
        media_path=reference,
        media_sha256=sha256_file(media),
        language="zh",
        speaker_mode="none",
        glossary=["Meethen"],
    )


def test_transcription_ignores_legacy_and_old_geometry_caches(
    tmp_path: Path, monkeypatch: MonkeyPatch
) -> None:
    settings = get_settings().model_copy(update={"data_dir": tmp_path})
    runner = PipelineRunner(settings)
    meeting = _pcm_meeting(tmp_path, 12.0)
    run_dir = tmp_path / "run"
    legacy = {"segments": [{"start": 0.0, "end": 1700.0, "text": "OLD 1800 SECOND RESPONSE"}]}
    old_config = audio_chunk_config(str(meeting.media_sha256), chunk_seconds=1800.0)
    old_audio = run_dir / "raw" / "audio_chunks" / config_hash(old_config) / "audio-0000.wav"
    old_audio.parent.mkdir(parents=True)
    old_audio.write_bytes(b"immutable-old-1800-second-audio-cache")
    legacy_audio = run_dir / "raw" / "audio_chunks" / "audio-0000.wav"
    legacy_audio.write_bytes(b"legacy-unversioned-audio-cache")
    old_response_key = config_hash(
        {
            **old_config,
            "asr_model": settings.asr_model,
            "language": "zh",
            "glossary": ["Meethen"],
        }
    )
    for cache in [
        run_dir / "raw" / "chunks" / "chunk-0000.json",
        run_dir / "raw" / "chunks" / old_response_key / "chunk-0000.json",
    ]:
        write_json_atomic(cache, legacy)
    manifest_path = run_dir / "manifest.json"
    manifest = runner._load_or_create_manifest(meeting, manifest_path)
    manifest["config"]["chunk_seconds"] = 1800.0
    write_json_atomic(manifest_path, manifest)
    calls: list[Path] = []

    def transcribe(path: Path, _language: str, _glossary: list[str]) -> dict[str, Any]:
        calls.append(path)
        with wave.open(str(path), "rb") as audio:
            assert audio.getnframes() / audio.getframerate() == 12.0
        return {"segments": [{"start": 1.0, "end": 2.0, "text": "新的有效來源"}]}

    monkeypatch.setattr(runner.asr, "transcribe", transcribe)
    segments, duration = runner._transcribe(meeting, run_dir, manifest)

    assert duration == 12.0
    assert [row["text"] for row in segments] == ["新的有效來源"]
    assert len(calls) == 1
    assert calls[0] not in {old_audio, legacy_audio}
    assert old_audio.read_bytes() == b"immutable-old-1800-second-audio-cache"
    assert legacy_audio.read_bytes() == b"legacy-unversioned-audio-cache"
    stored = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert stored["config"]["chunk_seconds"] == 600.0
    assert stored["audio"]["duration"] == 12.0
    assert stored["audio"]["chunk_count"] == 1
    new_cache = Path(stored["stages"]["asr"]["cache_dir"])
    assert new_cache.name != old_response_key
    assert (
        json.loads((new_cache / "chunk-0000.json").read_text(encoding="utf-8"))["segments"][0][
            "text"
        ]
        == "新的有效來源"
    )


def test_failed_transcription_resumes_only_successful_current_chunks(
    tmp_path: Path, monkeypatch: MonkeyPatch
) -> None:
    runner = PipelineRunner(get_settings().model_copy(update={"data_dir": tmp_path}))
    meeting = _pcm_meeting(tmp_path, 601.25)
    run_dir = tmp_path / "run"
    manifest_path = run_dir / "manifest.json"
    manifest = runner._load_or_create_manifest(meeting, manifest_path)
    calls: list[int] = []

    def transcribe(path: Path, _language: str, _glossary: list[str]) -> dict[str, Any]:
        index = int(path.stem.split("-")[-1])
        calls.append(index)
        if calls == [0, 1]:
            raise RuntimeError("temporary ASR interruption")
        start = 0.5 if index == 0 else 5.0
        return {"segments": [{"start": start, "end": start + 1, "text": f"part {index}"}]}

    monkeypatch.setattr(runner.asr, "transcribe", transcribe)
    with raises(RuntimeError, match="temporary ASR interruption"):
        runner._transcribe(meeting, run_dir, manifest)
    stored = json.loads(manifest_path.read_text(encoding="utf-8"))
    cache_dir = Path(stored["stages"]["asr"]["cache_dir"])
    successful_cache = cache_dir / "chunk-0000.json"
    cached_bytes = successful_cache.read_bytes()
    cached_mtime = successful_cache.stat().st_mtime_ns
    assert not (cache_dir / "chunk-0001.json").exists()
    assert not (run_dir / "raw" / "whisper.jsonl").exists()

    resumed = runner._load_or_create_manifest(meeting, manifest_path)
    segments, duration = runner._transcribe(meeting, run_dir, resumed)

    assert calls == [0, 1, 1]
    assert [row["text"] for row in segments] == ["part 0", "part 1"]
    assert [(row["start"], row["end"]) for row in segments] == [(0.5, 1.5), (600.0, 601.0)]
    assert duration == 601.25
    assert successful_cache.read_bytes() == cached_bytes
    assert successful_cache.stat().st_mtime_ns == cached_mtime
    assert (cache_dir / "chunk-0001.json").is_file()


@mark.parametrize("alignment_complete", [False, True])
def test_completed_legacy_transcript_is_immutable_and_skips_asr(
    tmp_path: Path, monkeypatch: MonkeyPatch, alignment_complete: bool
) -> None:
    create_schema()
    settings = get_settings().model_copy(update={"data_dir": tmp_path / "data"})
    settings.ensure_directories()
    meeting = _pcm_meeting(settings.data_dir, 12.0, f"legacy-transcript-{alignment_complete}")
    with SessionLocal() as session:
        session.add(meeting)
        session.flush()
        job = PipelineJob(
            meeting_id=meeting.id, config_hash=config_hash({"test": "legacy-complete"})
        )
        session.add(job)
        session.commit()
        meeting_id, job_id = meeting.id, job.id
    runner = PipelineRunner(settings)
    run_dir = settings.runs_dir / meeting_id
    manifest = runner._load_or_create_manifest(meeting, run_dir / "manifest.json")
    manifest["config"]["chunk_seconds"] = 1800.0
    manifest["stages"]["asr"] = {"status": "complete", "completed_at": "2026-01-01T00:00:00Z"}
    write_json_atomic(run_dir / "manifest.json", manifest)
    raw = run_dir / "raw" / "whisper.jsonl"
    write_jsonl_atomic(
        raw,
        [
            {
                "event": "metadata",
                "duration": 12.0,
                "chunk_seconds": 1800.0,
                "overlap_seconds": 5.0,
            },
            {
                "event": "segment",
                "index": 0,
                "start": 1.0,
                "end": 2.0,
                "text": "既有不可变的逐字稿来源。",
            },
        ],
    )
    original = raw.read_bytes()
    # Simulate an old worker stopping after rendering exports but before committing to SQL.
    if alignment_complete:
        aligned_path = run_dir / "aligned" / "utterances.jsonl"
        write_jsonl_atomic(
            aligned_path,
            [
                {
                    "text": "既有不可变的逐字稿来源。",
                    "start": 1.0,
                    "end": 2.0,
                    "sequence": 0,
                    "speaker": "講者 A",
                    "evidence": {"raw_segment_index": 0},
                }
            ],
        )
        manifest["stages"]["alignment"] = {"status": "complete"}
        write_json_atomic(run_dir / "manifest.json", manifest)

    def unexpected_asr(*_args: Any, **_kwargs: Any) -> None:
        raise AssertionError("completed source evidence must not be decoded or transcribed again")

    monkeypatch.setattr("meethen.pipeline.prepare_audio_chunks", unexpected_asr)
    monkeypatch.setattr(runner.asr, "transcribe", unexpected_asr)
    monkeypatch.setattr(runner.agent, "analyze", lambda *_: AgentAnalysis(summary="沿用既有來源。"))

    runner.run(meeting_id, job_id)

    assert raw.read_bytes() == original
    assert "既有不可變的逐字稿來源。" in (run_dir / "transcript.srt").read_text(encoding="utf-8")
    saved = json.loads((run_dir / "manifest.json").read_text(encoding="utf-8"))
    assert saved["config"]["chunk_seconds"] == 1800.0
    assert saved["stages"]["asr"] == manifest["stages"]["asr"]
    with SessionLocal() as session:
        assert (
            session.query(TranscriptSegment).filter_by(meeting_id=meeting_id).one().text
            == "既有不可變的逐字稿來源。"
        )
        assert session.get(PipelineJob, job_id).status == "complete"
