"""Synthetic recordings in the isolated pytest workspace only. Never contacts a model."""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import threading
import wave
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path
from typing import Any
from unittest.mock import patch
from uuid import uuid4

import av
import httpx
import httpx2
import numpy as np
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from meethen import (
    api,
    backup,
    db,
    deletion,
    main,
    speech_jobs,
    speech_service,
    speech_transport,
    workspace_catalog,
)
from meethen.config import get_settings
from meethen.evidence import sha256_file, write_json_atomic
from meethen.models import (
    ActionItem,
    CaseFolder,
    CaseMeeting,
    Meeting,
    PendingMeetingCleanup,
    PipelineJob,
    TranscriptSegment,
)
from meethen.processing_tables import Processing
from meethen.speech_api import router
from meethen.speech_jobs import Claimed, SpeechJobs
from meethen.speech_service import SpeechService
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import Session, sessionmaker

BASE = "/api/v1/workspace/speech"
HOST = "http://127.0.0.1:8411"
HEADERS = {"Origin": HOST, "X-Meethen-Speech": "1"}
LOCAL = {"model_id": "managed:openai/whisper-large-v3-turbo", "generation": "local-version"}


@pytest.fixture()
def managed(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    model = dict(
        id=LOCAL["model_id"],
        generation=LOCAL["generation"],
        source="managed",
        host="localhost",
        provider="vLLM",
        name="local voice",
        model="openai/whisper-large-v3-turbo",
        key="only-on-wire",
        remote=False,
        capabilities=["timestamps", "glossary"],
        url="http://127.0.0.1:32123/v1",
    )
    monkeypatch.setattr(workspace_catalog, "configured", lambda: True)
    monkeypatch.setattr(
        workspace_catalog,
        "preferences",
        lambda: {"glossary": [{"name": "Meethen", "note": "private note"}]},
    )
    monkeypatch.setattr(workspace_catalog, "resolve_model", lambda *args, **kw: model)
    monkeypatch.setattr(
        workspace_catalog, "model_lease", lambda *args, **kwargs: nullcontext(model)
    )
    monkeypatch.setattr(workspace_catalog, "record_use", lambda *args: None)
    return model


@pytest.fixture()
def workspace(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path_factory: pytest.TempPathFactory,
    managed: dict[str, Any],
) -> Iterator[tuple[TestClient, SpeechJobs]]:
    settings = get_settings()
    root = tmp_path_factory.mktemp("speech") / "ws"
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{root / 'db.sqlite'}")
    monkeypatch.setattr(settings, "data_dir", root)
    settings.ensure_directories()
    engine = db._build_engine()
    monkeypatch.setattr(db, "engine", engine)
    sessions = sessionmaker(engine, expire_on_commit=False)
    for module in (api, db, deletion, speech_jobs):
        monkeypatch.setattr(module, "SessionLocal", sessions)
    db.create_schema()
    service = SpeechService(settings, 8411)
    monkeypatch.setattr(service, "start", lambda: None)
    app = FastAPI()
    app.include_router(router)
    app.include_router(api.router)
    app.state.speech = service
    try:
        with TestClient(app, base_url=HOST, client=("127.0.0.1", 55555), headers=HEADERS) as client:
            yield client, service.jobs
    finally:
        service.shutdown()
        engine.dispose()


def upload(
    client: TestClient, *, key: str | None = None, seconds: int = 1, level: float = 0.1
) -> str:
    response = client.post(
        BASE + "/recordings",
        files={"media": ("example.wav", speech_transport.wav(np.full(seconds * 16000, level)))},
        data={
            **LOCAL,
            "request_id": key or str(uuid4()),
            "title": "週五例會",
            "language": "zh",
        },
    )
    assert response.status_code == 202, response.text
    return str(response.json()["id"])


def test_upload_refusal_is_distinct_from_start_failure_after_commit(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, _ = workspace
    key = str(uuid4())

    def submit():
        return client.post(
            BASE + "/recordings",
            files={"media": ("sample.wav", b"sample")},
            data={**LOCAL, "request_id": key},
        )

    service: SpeechService = client.app.state.speech  # type: ignore[attr-defined]
    with patch.object(service, "available", return_value=False):
        rejected = submit()
    assert rejected.status_code == 503
    assert rejected.json()["detail"] == "speech_upload_rejected"
    assert client.get(BASE + "/jobs/" + key).status_code == 404

    with patch.object(service, "start", side_effect=HTTPException(503, "model_unavailable")):
        uncertain = submit()
    assert uncertain.status_code == 503
    assert uncertain.json()["detail"] == "model_unavailable"
    with patch.object(service, "available", return_value=False):
        retry = submit()
    assert retry.status_code == 503
    assert retry.json()["detail"] == "model_unavailable"
    assert client.get(BASE + "/jobs/" + key).status_code == 200


def test_speech_is_local_opt_in_and_job_ids_are_idempotent(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, _ = workspace
    assert (
        client.post(BASE + "/start", headers={"Origin": "http://elsewhere.test"}).status_code == 403
    )
    assert client.post(BASE + "/start", headers={"X-Meethen-Speech": ""}).status_code == 403
    assert client.get(BASE, headers={"Host": "untrusted.test"}).status_code == 403
    key = str(uuid4())
    mid = upload(client, key=key)
    assert upload(client, key=key) == mid
    assert (
        client.post(
            BASE + "/recordings",
            files={"media": ("b.mp4", b"another")},
            data={**LOCAL, "request_id": key},
        ).status_code
        == 409
    )
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, mid)
        assert meeting and meeting.analysis_provider == "transcript"
        assert meeting.media_path == f"media/{mid}/recording.wav"
        assert (
            len(session.scalars(select(PipelineJob).where(PipelineJob.meeting_id == mid)).all())
            == 1
        )


def test_upload_requires_explicit_current_model_and_generation(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    for fields, status in (
        ({}, 422),
        ({"model_id": LOCAL["model_id"]}, 422),
        ({"generation": LOCAL["generation"]}, 422),
        ({**LOCAL, "generation": "obsolete"}, 409),
        ({**LOCAL, "model_id": "whisper:whisper-large-v3"}, 409),
    ):
        response = client.post(
            BASE + "/recordings",
            files={"media": ("sample.wav", b"sample")},
            data={"request_id": str(uuid4()), **fields},
        )
        assert response.status_code == status, response.text
    assert not jobs.status() and not any(jobs.settings.media_dir.iterdir())


@pytest.mark.parametrize("binding", ["missing", "invalid", "standalone"])
@pytest.mark.parametrize("action", ["restart", "claim", "retry"])
def test_old_jobs_keep_audio_and_never_switch_to_another_model(
    workspace: tuple[TestClient, SpeechJobs], binding: str, action: str
) -> None:
    client, jobs = workspace
    task = _chunk(client, jobs)
    if action == "retry":
        jobs.fail(task, "transcription_failed")
    elif action == "restart":
        jobs.pause([task.id])
    with db.SessionLocal.begin() as session:
        job = session.get(PipelineJob, task.id)
        assert job and job.speech_config
        if binding == "standalone":
            job.speech_config = job.speech_config | {
                "id": "whisper:whisper-large-v3",
                "source": "whisper",
                "provider": "Whisper",
            }
        elif binding == "invalid":
            job.speech_config = {"generation": "unknown"}
        else:
            job.speech_config = None
    with (
        patch.object(workspace_catalog, "resolve_model") as resolve,
        patch.object(workspace_catalog, "model_lease") as lease,
    ):
        if action == "restart":
            client.app.state.speech.recover()  # type: ignore[attr-defined]
        assert not jobs.claim()
        state = client.get(f"{BASE}/meetings/{task.meeting_id}").json()
        assert state["stage"] == "speech_failed" and state["reason"] == "speech_model_changed"
        assert not state["can_retry"]
        path = f"{BASE}/jobs/{task.id}/retry"
        for approval in (
            None,
            {"confirmed_attempt": task.attempt, "generation": LOCAL["generation"]},
        ):
            response = client.post(path, json=approval)
            assert (
                response.status_code == 409 and response.json()["detail"] == "speech_model_changed"
            )
        resolve.assert_not_called()
        lease.assert_not_called()
    assert task.path.exists() and jobs.checkpoint(task.meeting_id).is_file()


@pytest.mark.parametrize("problem", ["load_first", "insufficient_vram", "engine_failed", "changed"])
def test_managed_launch_failure_is_retryable_and_does_not_send_audio(
    workspace: tuple[TestClient, SpeechJobs], managed: dict[str, Any], problem: str
) -> None:
    client, jobs = workspace
    mid = upload(client)
    task = jobs.claim()
    assert task
    service: SpeechService = client.app.state.speech  # type: ignore[attr-defined]
    with (
        patch.object(speech_transport, "request_audio") as send,
        patch.object(workspace_catalog, "model_lease") as lease,
    ):
        if problem == "changed":
            managed["generation"] = "other"
            lease.return_value = nullcontext(managed)
        else:
            lease.side_effect = HTTPException(409 if problem == "load_first" else 503, problem)
        service.process(task)
        send.assert_not_called()
    state = jobs.status(mid)[0]
    assert state.can_retry and task.path.exists()
    retry = client.post(f"{BASE}/jobs/{task.id}/retry")
    if problem == "changed":
        assert state.reason == "speech_model_changed" and retry.status_code == 409
        assert not jobs.claim()
    else:
        assert state.reason == "model_unavailable" and retry.is_success
        resumed = jobs.claim()
        assert resumed and resumed.options == task.options


@pytest.mark.parametrize("reason", ["no_audio", "unreadable_media"])
def test_unusable_recording_is_kept_and_not_sent(
    workspace: tuple[TestClient, SpeechJobs], reason: str
) -> None:
    client, jobs = workspace
    data = b"invalid media"
    if reason == "no_audio":
        video = io.BytesIO()
        with av.open(video, mode="w", format="mp4") as container:
            stream = container.add_stream("mpeg4", rate=1)
            stream.width = stream.height = 64
            frame = av.VideoFrame.from_ndarray(np.zeros((64, 64, 3), dtype=np.uint8), "rgb24")
            container.mux(stream.encode(frame))
            container.mux(stream.encode())
        data = video.getvalue()
    response = client.post(
        BASE + "/recordings",
        files={"media": ("sample.mp4", data)},
        data={
            **LOCAL,
            "request_id": str(uuid4()),
        },
    )
    assert response.status_code == 202
    task = jobs.claim()
    assert task
    with patch.object(speech_transport, "request_audio") as send:
        client.app.state.speech.process(task)  # type: ignore[attr-defined]
        send.assert_not_called()
    assert jobs.status(task.meeting_id)[0].reason == reason
    assert task.path.is_file()


def test_whisper_repairs_only_unusable_timing_within_the_current_audio(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    upload(client)
    task = jobs.claim()
    assert task
    samples = np.zeros(16000)
    samples[3200:6400] = 0.1
    segments = [
        {"start": 0, "end": 0.1, "text": "first"},
        {"start": 0.1, "end": 0.1, "text": "second"},
        {"start": 0.3, "end": 0.2, "text": "third"},
        {"start": 0.6, "end": 1, "text": "fourth"},
    ]
    rows = speech_transport.passages({"segments": segments}, task.options, samples, 16000)
    assert [(r["text"], r["start_ms"], r["end_ms"], r.get("estimated", False)) for r in rows] == [
        ("first", 1000, 1100, False),
        ("second third", 1200, 1400, True),
        ("fourth", 1600, 2000, False),
    ]
    # Do not let local Whisper's timing recovery weaken service contracts.
    for opts in ({"remote": True}, {"source": "vllm"}, {"capabilities": ["estimated"]}):
        with pytest.raises(ValueError, match="invalid_response"):
            speech_transport.passages(
                {"segments": segments}, task.options.model_copy(update=opts), samples, 0
            )


def test_whisper_keeps_words_when_invalid_cues_have_no_space_between_neighbours(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    upload(client)
    task = jobs.claim()
    assert task
    data = {
        "segments": [
            {"start": 0, "end": 0, "text": "before"},
            {"start": 0, "end": 0.5, "text": "one"},
            {"start": 0.4, "end": 0.5, "text": "middle"},
            {"start": 0.5, "end": 1, "text": "two"},
            {"start": 1, "end": 1.1, "text": "after"},
        ]
    }
    rows = speech_transport.passages(data, task.options, np.zeros(16000), 0)
    assert [(r["text"], r["start_ms"], r["end_ms"]) for r in rows] == [
        ("before one", 0, 500),
        ("middle two after", 500, 1000),
    ]
    assert all(r["estimated"] for r in rows)


@pytest.mark.parametrize("reason", ["invalid_response", "storage_error", "speech_unknown"])
def test_local_error_reports_saved_position_without_publishing_or_resending(
    workspace: tuple[TestClient, SpeechJobs], reason: str, capsys: pytest.CaptureFixture[str]
) -> None:
    client, jobs = workspace
    mid = upload(client, seconds=2)
    task = jobs.claim()
    assert task and jobs.before_request(task)
    assert jobs.chunk(task, 16000, 2000, [{"text": "private", "start_ms": 0, "end_ms": 1000}])
    with (
        patch.object(speech_transport, "request_audio") as send,
        patch.object(jobs, "update_checkpoint", side_effect=OSError("private file")),
    ):
        if reason == "invalid_response":
            send.return_value = {"segments": [{"start": 0, "end": 1, "text": None}]}
        elif reason == "storage_error":
            send.return_value = {"segments": [{"start": 0, "end": 1, "text": "private"}]}
        else:
            send.side_effect = httpx.ReadTimeout("private timeout")
        client.app.state.speech.process(task)  # type: ignore[attr-defined]
    assert send.call_count == 1
    state = client.get(BASE + "/meetings/" + mid).json()
    assert state["reason"] == reason and state["can_retry"]
    assert state["elapsed_ms"] == 1000 and state["total_ms"] == 2000 and state["rows"] is None
    assert task.path.is_file() and not jobs.claim()
    output = capsys.readouterr()
    assert "private" not in output.out + output.err


def test_whisper_preserves_text_when_the_last_segment_has_no_duration(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    mid = upload(client, seconds=23)
    task = jobs.claim()
    assert task and jobs.before_request(task)
    assert jobs.chunk(task, 24320, 23000, [{"text": "before", "start_ms": 0, "end_ms": 1500}])
    reply = {
        "segments": [
            {"start": 0.0, "end": 17.3, "text": "valid"},
            {"start": 21.48, "end": 21.48, "text": "last"},
        ]
    }
    with patch.object(speech_transport, "request_audio", return_value=reply) as send:
        client.app.state.speech.process(task)  # type: ignore[attr-defined]
    assert send.call_count == 1
    assert len(send.call_args.args[3]) == 44 + 2 * (23 * 16000 - 24320)
    assert jobs.status(mid)[0].stage == "speech_complete"
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, mid)
        assert meeting
        assert [
            (s.text, s.start_ms, s.end_ms, s.evidence["estimated"]) for s in meeting.segments
        ] == [
            ("before", 0, 1500, False),
            ("valid", 1520, 18820, False),
            ("last", 18820, 23000, True),
        ]


def test_managed_whisper_uses_timestamped_vllm_and_resumes_only_remaining_audio(
    workspace: tuple[TestClient, SpeechJobs], managed: dict[str, Any]
) -> None:
    client, jobs = workspace
    mid = upload(client, seconds=28)
    task = jobs.claim()
    assert task and task.options.id == LOCAL["model_id"]
    service: SpeechService = client.app.state.speech  # type: ignore[attr-defined]
    lengths: list[int] = []

    def handle(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == managed["url"] + "/audio/transcriptions"
        assert request.headers["authorization"] == "Bearer only-on-wire"
        assert b"openai/whisper-large-v3-turbo" in request.content
        assert b"verbose_json" in request.content and b"example.wav" not in request.content
        with wave.open(io.BytesIO(request.content[request.content.index(b"RIFF") :])) as stream:
            lengths.append(stream.getnframes())
        return httpx.Response(
            200,
            json={"segments": [{"start": 0.1, "end": 0.8, "text": f"part {len(lengths)}"}]},
        )

    chunk = jobs.chunk

    def pause_after_chunk(*args: Any) -> bool:
        assert chunk(*args)
        service.stop([task.id])
        return True

    transport = httpx.Client(transport=httpx.MockTransport(handle))
    with (
        patch.object(httpx, "Client", return_value=transport),
        patch.object(jobs, "chunk", side_effect=pause_after_chunk),
        pytest.raises(speech_service.EngineStopped),
    ):
        service.process(task)
    assert jobs.status(mid)[0].stage == "speech_paused"
    assert lengths == [task.samples] and 0 < task.samples < 28 * 16000
    assert task.path.is_file() and not jobs.claim()
    restarted = SpeechService(jobs.settings, 8412)
    restarted.recover()
    assert restarted.thread is None
    restarted.jobs.resume()
    resumed = restarted.jobs.claim()
    assert resumed and resumed.samples == task.samples
    transport = httpx.Client(transport=httpx.MockTransport(handle))
    with (
        patch.object(httpx, "Client", return_value=transport),
        patch.object(workspace_catalog, "record_use") as record,
    ):
        restarted.process(resumed)
        record.assert_called_once_with(LOCAL["model_id"])
    assert lengths == [task.samples, 28 * 16000 - task.samples]
    assert jobs.status(mid)[0].stage == "speech_complete"
    assert task.path.is_file() and not jobs.checkpoint(mid).exists()
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, mid)
        assert meeting and meeting.duration_ms == 28000
        assert [(r.start_ms, r.text) for r in meeting.segments] == [
            (100, "part 1"),
            (task.partial.elapsed_ms + 100, "part 2"),
        ]
        for row in meeting.segments:
            assert row.evidence["engine"] == LOCAL["model_id"]
            assert not row.evidence["estimated"]


def test_stop_during_managed_request_discards_late_reply_and_resumes_from_checkpoint(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    mid = upload(client, seconds=2)
    task = jobs.claim()
    assert task and jobs.before_request(task)
    assert jobs.chunk(task, 16000, 2000, [{"start_ms": 0, "end_ms": 500, "text": "first"}])
    service: SpeechService = client.app.state.speech  # type: ignore[attr-defined]
    sent, release = threading.Event(), threading.Event()

    def blocked(*args: Any) -> dict[str, Any]:
        sent.set()
        assert release.wait(10)
        return {"segments": [{"start": 0, "end": 0.5, "text": "late"}]}

    with (
        patch.object(speech_transport, "request_audio", side_effect=blocked) as first_request,
        ThreadPoolExecutor(max_workers=1) as executor,
    ):
        running = executor.submit(service.process, task)
        try:
            assert sent.wait(10)
            assert client.post(BASE + "/stop", json={"jobs": [task.id]}).is_success
        finally:
            release.set()
        with pytest.raises(speech_service.EngineStopped):
            running.result()
    paused = jobs.status(mid)[0]
    assert paused.stage == "speech_paused" and paused.reason is None
    assert paused.rows and [row.text for row in paused.rows] == ["first"]
    assert task.path.is_file() and jobs.claim() is None
    restarted = SpeechService(jobs.settings, 8412)
    restarted.recover()
    assert restarted.thread is None
    restarted.jobs.resume()
    resumed = restarted.jobs.claim()
    assert resumed and resumed.samples == 16000 and resumed.options == task.options
    result = {"segments": [{"start": 0, "end": 0.5, "text": "second"}]}
    with patch.object(speech_transport, "request_audio", return_value=result) as retry:
        restarted.process(resumed)
    assert first_request.call_count == retry.call_count == 1
    assert retry.call_args.args[3] == first_request.call_args.args[3]
    assert jobs.status(mid)[0].stage == "speech_complete" and task.path.is_file()
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, mid)
        assert meeting and [row.text for row in meeting.segments] == ["first", "second"]


@pytest.mark.parametrize("scenario", ["managed_crash", "unmanaged_stop"])
def test_other_inflight_interruptions_still_require_confirmation(
    workspace: tuple[TestClient, SpeechJobs], managed: dict[str, Any], scenario: str
) -> None:
    client, jobs = workspace
    if scenario == "unmanaged_stop":
        managed.update(id="connection:voice", source="vllm", remote=False)
    response = _send(client, managed, confirmed=False)
    assert response.status_code == 202
    task = jobs.claim()
    assert task and jobs.before_request(task)
    if scenario == "managed_crash":
        jobs.recover_requests()
    else:
        jobs.pause([task.id])
    assert jobs.status(task.meeting_id)[0].reason == "speech_unknown"
    assert not jobs.claim() and task.path.is_file()
    assert client.post(f"{BASE}/jobs/{task.id}/retry").status_code == 403


def test_partial_is_not_an_original_stop_resume_and_finish(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    mid = upload(client)
    current = jobs.claim()
    assert current and current.meeting_id == mid
    jobs.chunk(current, 16000, 5000, [{"start_ms": 0, "end_ms": 1000, "text": "建议试办。"}])
    state = client.get(BASE + "/meetings/" + mid).json()
    assert state["rows"][0]["text"] == "建議試辦。"
    assert state["progress"] == 0.2
    with db.SessionLocal() as session:
        assert not session.get(Meeting, mid).transcript_available  # type: ignore[union-attr]
        assert not session.scalar(
            select(TranscriptSegment).where(TranscriptSegment.meeting_id == mid)
        )
        session.get(Meeting, mid).summary = "轉錄時的筆記"  # type: ignore[union-attr]
        session.commit()
    assert client.post(BASE + "/stop", json={"jobs": []}).status_code == 409
    assert client.post(BASE + "/stop", json={"jobs": [current.id]}).is_success
    assert not jobs.finish(current, 16000)
    assert jobs.claim() is None
    jobs.resume()
    again = jobs.claim()
    assert again and again.samples == 16000 and again.meeting_id == mid
    assert not jobs.finish(current, 16000)
    assert jobs.finish(again, 16000)
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, mid)
        assert meeting and meeting.transcript_available and meeting.media_available
        assert meeting.status == "ready" and meeting.summary == "轉錄時的筆記"
        assert [s.text for s in meeting.segments] == ["建議試辦。"]
        assert not list((get_settings().runs_dir / mid).glob("transcript.*"))
    for ext, expected in (("md", "# 週五例會"), ("srt", "00:00:01,000"), ("vtt", "WEBVTT")):
        response = client.get(f"/api/v1/meetings/{mid}/exports/{ext}")
        assert response.is_success and expected in response.text and "建議試辦。" in response.text
        assert "attachment" in response.headers["Content-Disposition"]
    assert client.post(f"{BASE}/jobs/{again.id}/retry").status_code == 409


def test_cancel_retry_keeps_media_without_duplicating_jobs(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    mid = upload(client)
    current = jobs.claim()
    assert current
    assert client.post(f"{BASE}/jobs/{current.id}/cancel").is_success
    assert not jobs.finish(current, 16000)
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, mid)
        assert meeting and meeting.media_available and meeting.status == "failed"
    assert client.post(f"{BASE}/jobs/{current.id}/retry").is_success
    assert client.post(f"{BASE}/jobs/{current.id}/retry").status_code == 409
    again = jobs.claim()
    assert again and again.meeting_id == mid
    jobs.chunk(again, 16000, 1000, [])
    assert jobs.finish(again, 16000)
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, mid)
        assert meeting and meeting.media_available and not meeting.segments
        assert meeting.duration_ms == 1000


def test_recording_survives_restart_until_manual_removal(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    task = _chunk(client, jobs)
    assert jobs.finish(task, task.samples)
    _restart()
    assert task.path.is_file()
    assert client.delete(f"/api/v1/meetings/{task.meeting_id}/media").status_code == 204
    assert not task.path.exists()
    audio = speech_transport.wav(np.full(16000, 0.1))
    digest = client.post(
        "/api/v1/imports/digest",
        content=audio,
        headers={"Content-Type": "application/octet-stream"},
    ).json()
    assert digest == hashlib.sha256(audio).hexdigest()
    preview = client.post("/api/v1/imports/preview", json={"kind": "recording", "media": digest})
    assert preview.json()["existing"]["id"] == task.meeting_id
    assert upload(client) == task.meeting_id
    assert not task.path.exists()
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, task.meeting_id)
        assert (
            meeting and meeting.transcript_available and meeting.segments[0].text == "sample text"
        )


def test_live_progress_survives_a_temporarily_locked_file(
    workspace: tuple[TestClient, SpeechJobs], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, jobs = workspace
    mid = upload(client)
    task = jobs.claim()
    assert task
    assert jobs.chunk(task, 16000, 4000, [{"start_ms": 0, "end_ms": 1000, "text": "first"}])
    blocked = True

    def locked_once(path: Path, payload: object) -> None:
        nonlocal blocked
        if blocked:
            blocked = False
            raise PermissionError("sharing_violation")
        write_json_atomic(path, payload)

    monkeypatch.setattr(speech_jobs, "write_json_atomic", locked_once)
    assert jobs.chunk(task, 32000, 4000, [{"start_ms": 1000, "end_ms": 2000, "text": "second"}])
    rows = client.get(BASE + "/meetings/" + mid).json()["rows"]
    assert [row["text"] for row in rows] == ["first", "second"]


def _chunk(client: TestClient, jobs: SpeechJobs, *, level: float = 0.1) -> Claimed:
    mid = upload(client, level=level)
    task = jobs.claim()
    assert task and task.meeting_id == mid
    assert jobs.chunk(task, 16000, 1000, [{"start_ms": 0, "end_ms": 1000, "text": "sample text"}])
    return task


def _restart() -> None:
    # Cleanup must also work when no model catalog is configured.
    service = SpeechService(get_settings(), 8411)
    with patch.object(workspace_catalog, "configured", return_value=False):
        service.recover()
    assert service.thread is None


def _failed_binding(client: TestClient, jobs: SpeechJobs) -> Claimed:
    task = _chunk(client, jobs)
    jobs.fail(task, "speech_unknown")
    with db.SessionLocal.begin() as session:
        job = session.get(PipelineJob, task.id)
        assert job
        job.speech_config = None
    return task


def _restart_request(client: TestClient, task: Claimed) -> dict[str, Any]:
    state = client.get(f"{BASE}/meetings/{task.meeting_id}").raise_for_status().json()
    return dict(
        **LOCAL,
        confirmed=True,
        confirmed_attempt=state["attempt"],
        revision=state["restart"]["revision"],
    )


def test_retranscribe_reuses_one_failed_job_and_keeps_meeting_history(
    workspace: tuple[TestClient, SpeechJobs],
    managed: dict[str, Any],
) -> None:
    client, jobs = workspace
    task = _failed_binding(client, jobs)
    mid = task.meeting_id
    with db.SessionLocal.begin() as session:
        meeting = session.get(Meeting, mid)
        assert meeting
        meeting.summary = "private notes"
        session.add(CaseFolder(id="case", title="test"))
        session.flush()
        session.add(CaseMeeting(meeting_id=mid, case_id="case", position=0))
        session.add(ActionItem(meeting_id=mid, task="call"))
        session.add(
            Processing(
                meeting_id=mid,
                status="transcribing",
                options={"automatic": True, "listen": True, "sync": True, "model": "prior"},
                review={"findings": [{"id": "old"}]},
            )
        )
    assert upload(client) == mid and not jobs.status()
    state = client.get(f"{BASE}/meetings/{mid}").json()
    assert state["reason"] == "speech_unknown" and not state["can_retry"]
    assert state["elapsed_ms"] == 1000 and state["rows"] is None
    data = _restart_request(client, task)
    url = f"{BASE}/jobs/{task.id}/restart"
    managed.update(
        id="service:new", remote=True, generation="updated", host="example.invalid", source="openai"
    )
    data.update(model_id=managed["id"], generation=managed["generation"])
    with patch.object(workspace_catalog, "model_lease") as lease:
        assert client.post(url, data=data).status_code == 403
        data["allow_remote"] = True
        assert client.post(url, data=data | {"confirmed": False}).status_code == 403
        assert client.post(url, data=data | {"generation": "old"}).status_code == 409
        assert not jobs.status() and jobs.checkpoint(mid).exists()
        assert client.post(url, data=data).is_success
        assert client.post(url, data=data).status_code == 409
        lease.assert_not_called()
    assert len(jobs.status()) == 1 and not jobs.checkpoint(mid).exists()
    fresh = jobs.claim()
    assert fresh and fresh.id == task.id and fresh.meeting_id == mid
    assert fresh.options.id == managed["id"] and not fresh.options.glossary
    assert fresh.language == "zh" and fresh.samples == 0 and not fresh.partial.rows
    assert jobs.before_request(fresh)
    assert jobs.chunk(fresh, 16000, 1000, [{"start_ms": 0, "end_ms": 1000, "text": "new"}])
    assert jobs.finish(fresh, 16000)
    assert client.post(url, data=data).status_code == 409
    assert client.get(f"{BASE}/meetings/{mid}").json()["restart"] is None
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, mid)
        assert meeting and meeting.summary == "private notes"
        assert [row.text for row in meeting.segments] == ["new"]
        assert session.get(CaseMeeting, ("case", mid))
        assert [row.task for row in meeting.action_items] == ["call"]
        policy = session.get(Processing, mid)
        assert policy and policy.status == "idle"
        assert not any(policy.options[k] for k in ("automatic", "listen", "sync"))
        assert policy.options["model"] == "prior" and policy.review["findings"] == [{"id": "old"}]


@pytest.mark.parametrize(
    "fault",
    ["attempt", "binding", "language", "recording", "scope", "completed", "processing", "commit"],
)
def test_retranscription_rechecks_the_reviewed_job_before_discarding_progress(
    workspace: tuple[TestClient, SpeechJobs],
    fault: str,
) -> None:
    client, jobs = workspace
    task = _failed_binding(client, jobs)
    data = _restart_request(client, task)
    original = jobs.checkpoint(task.meeting_id).read_bytes()
    with db.SessionLocal.begin() as session:
        meeting = session.get(Meeting, task.meeting_id)
        job = session.get(PipelineJob, task.id)
        assert meeting and job
        if fault == "attempt":
            job.attempts += 1
        if fault == "binding":
            job.speech_config = task.options.model_dump()
        if fault == "language":
            meeting.language = "en"
        if fault == "recording":
            task.path.write_bytes(b"different recording")
        if fault in ("scope", "processing"):
            session.add(Processing(meeting_id=meeting.id, options={"local_only": fault == "scope"}))
        if fault == "completed":
            meeting.duration_ms = 1000
    url = f"{BASE}/jobs/{task.id}/restart"
    if fault == "commit":
        with patch.object(Session, "commit", side_effect=OSError("commit")), pytest.raises(OSError):
            client.post(url, data=data)
    else:
        assert client.post(url, data=data).status_code == 409
    assert not jobs.status()
    assert jobs.checkpoint(task.meeting_id).read_bytes() == original


def test_retranscription_ignores_locked_progress_and_obeys_local_only(
    workspace: tuple[TestClient, SpeechJobs], managed: dict[str, Any]
) -> None:
    client, jobs = workspace
    task = _failed_binding(client, jobs)
    with db.SessionLocal.begin() as session:
        session.add(Processing(meeting_id=task.meeting_id, options={"local_only": True}))
    url = f"{BASE}/jobs/{task.id}/restart"
    data = _restart_request(client, task)
    managed["remote"] = True
    denial = client.post(url, data=data | {"allow_remote": True})
    assert denial.status_code == 403 and denial.json()["detail"] == "local_model_required"
    managed["remote"] = False
    with patch.object(jobs, "update_checkpoint", side_effect=PermissionError):
        assert client.post(url, data=data).is_success
    assert jobs.checkpoint(task.meeting_id).exists()
    _restart()
    resumed = jobs.status(task.meeting_id)[0]
    assert resumed.elapsed_ms == 0 and resumed.progress == 0
    jobs.retry(task.id)
    fresh = jobs.claim()
    assert fresh and fresh.samples == 0 and fresh.options.id == task.options.id


@pytest.mark.parametrize("deleted", [True, False])
def test_retranscription_can_restore_only_the_original_audio(
    workspace: tuple[TestClient, SpeechJobs], deleted: bool
) -> None:
    client, jobs = workspace
    task = _failed_binding(client, jobs)
    original = task.path.read_bytes()
    if deleted:
        client.delete(f"/api/v1/meetings/{task.meeting_id}/media").raise_for_status()
    else:
        task.path.unlink()
    url = f"{BASE}/jobs/{task.id}/restart"
    data = _restart_request(client, task)
    assert client.post(url, data=data).status_code == 409
    assert (
        client.post(url, data=data, files={"media": ("different.wav", b"other")}).status_code == 409
    )
    assert not task.path.exists() and not jobs.status()
    files = {"media": ("original.wav", original)}
    assert client.post(url, data=data, files=files).is_success
    assert task.path.read_bytes() == original
    fresh = jobs.claim()
    assert fresh and fresh.path == task.path and fresh.samples == 0


@pytest.mark.parametrize("committed", [False, True])
def test_restored_file_survives_only_a_committed_restart(
    workspace: tuple[TestClient, SpeechJobs], committed: bool
) -> None:
    client, jobs = workspace
    task = _failed_binding(client, jobs)
    original = task.path.read_bytes()
    client.delete(f"/api/v1/meetings/{task.meeting_id}/media").raise_for_status()
    url = f"{BASE}/jobs/{task.id}/restart"
    data = _restart_request(client, task)
    commit = Session.commit

    def interrupt(session: Session) -> None:
        if committed:
            commit(session)
        else:
            session.flush()
        raise OSError("interrupted")

    with patch.object(Session, "commit", interrupt), pytest.raises(OSError):
        client.post(url, data=data, files={"media": ("original.wav", original)})
    assert task.path.exists() == committed
    assert len(jobs.status()) == int(committed)
    assert (
        client.post(url, data=data, files={"media": ("original.wav", original)}).is_success
        != committed
    )
    assert task.path.read_bytes() == original
    assert len(jobs.status()) == 1


def test_speech_lifespan_owns_the_queue_until_shutdown_and_releases_on_startup_failure(
    workspace: tuple[TestClient, SpeechJobs], monkeypatch: pytest.MonkeyPatch
) -> None:
    _, jobs = workspace
    monkeypatch.setattr(jobs.settings, "text_only", True)

    def desk(port: int) -> FastAPI:
        app = FastAPI(lifespan=main.lifespan)
        app.state.speech = SpeechService(jobs.settings, port)
        return app

    first, second = desk(8411), desk(8412)
    with TestClient(first), TestClient(FastAPI(lifespan=main.lifespan)):
        with (
            patch.object(second.state.speech, "recover") as recover,
            pytest.raises(RuntimeError, match="已有其他"),
            TestClient(second),
        ):
            pytest.fail("second speech instance acquired a live queue")
        recover.assert_not_called()
    with (
        patch.object(second.state.speech, "recover", side_effect=OSError),
        pytest.raises(OSError),
        TestClient(second),
    ):
        pytest.fail("startup should fail")
    with TestClient(desk(8413)):
        pass


@pytest.mark.parametrize("during_hash", [True, False])
def test_shutdown_keeps_slot_until_stopped_and_retries_pending_cleanup(
    workspace: tuple[TestClient, SpeechJobs], monkeypatch: pytest.MonkeyPatch, during_hash: bool
) -> None:
    client, jobs = workspace
    mid = upload(client, seconds=28)
    service = SpeechService(jobs.settings, 8412)
    monkeypatch.setattr(jobs.settings, "text_only", True)
    waiting, resume = threading.Event(), threading.Event()
    requests: list[httpx.Request] = []
    file_digest = hashlib.file_digest

    def digest(*args: Any, **kwargs: Any) -> Any:
        if during_hash:
            waiting.set()
            assert resume.wait(10)
        return file_digest(*args, **kwargs)

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if len(requests) > 1:
            waiting.set()
            assert resume.wait(10)
        return httpx.Response(200, json={"segments": [{"start": 0, "end": 1, "text": "part"}]})

    def release_when_interrupted() -> None:
        assert service.interrupt.wait(10)
        resume.set()

    desk = FastAPI(lifespan=main.lifespan)
    desk.state.speech = service
    transport = httpx.Client(transport=httpx.MockTransport(handle))
    with (
        patch.object(hashlib, "file_digest", side_effect=digest),
        patch.object(httpx, "Client", return_value=transport),
        patch.object(speech_service, "finish_file_cleanup", side_effect=PermissionError) as locked,
        ThreadPoolExecutor(max_workers=1) as executor,
    ):
        with TestClient(desk):
            assert waiting.wait(10)
            assert jobs.checkpoint(mid).is_file() == (not during_hash)
            assert client.delete(f"/api/v1/meetings/{mid}/permanent").status_code == 202
            release = executor.submit(release_when_interrupted)
        release.result()
    assert transport.is_closed and service.thread is None
    assert len(requests) == (0 if during_hash else 2)
    locked.assert_called_once_with(mid, jobs.settings)
    assert not jobs.checkpoint(mid).parent.exists()
    assert not (jobs.settings.media_dir / mid).exists()
    with db.SessionLocal() as session:
        assert session.get(PendingMeetingCleanup, mid) is None


def test_open_event_stream_waits_for_cleanup_and_reads_one_snapshot(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    task = _chunk(client, jobs)
    gate, release = threading.Event(), threading.Event()
    finish = jobs.finish_cleanup

    def paused(*args: object) -> None:
        gate.set()
        assert release.wait(10)
        finish(task.id)

    async def check() -> None:
        response = await api.meeting_events(task.meeting_id)
        stream = aiter(response.body_iterator)
        queries = []

        def count(conn: object, cursor: object, sql: str, *args: object) -> None:
            if sql.lstrip().upper().startswith("SELECT"):
                queries.append(sql)

        event.listen(db.engine, "before_cursor_execute", count)
        try:
            assert "speech_decode" in str(await anext(stream))
        finally:
            event.remove(db.engine, "before_cursor_execute", count)
        assert len(queries) == 1
        with (
            patch.object(jobs, "finish_cleanup", side_effect=paused),
            ThreadPoolExecutor(max_workers=1) as executor,
        ):
            commit = executor.submit(jobs.finish, task, task.samples)
            try:
                assert gate.wait(10)
                status = jobs.status(task.meeting_id)[0]
                assert status.stage == "speech_finishing" and status.progress < 1
                assert jobs.status() == [status]
                result = asyncio.ensure_future(anext(stream))
                await asyncio.sleep(1.1)
                assert not result.done()
            finally:
                release.set()
            assert commit.result()
        line = str(await asyncio.wait_for(result, timeout=3))
        state = json.loads(line.split("data: ", 1)[1])
        assert state["stage"] == "speech_complete" and state["status"] == "ready"
        assert state["progress"] == 1 and not state["error"]
        assert jobs.status() == []
        assert task.path.is_file()
        with pytest.raises(StopAsyncIteration):
            await anext(stream)

    asyncio.run(check())


def _interrupt_manual_removal(client: TestClient, jobs: SpeechJobs) -> Claimed:
    task = _chunk(client, jobs)
    assert jobs.finish(task, task.samples)
    with db.SessionLocal() as session, patch.object(jobs, "finish_cleanup"):
        meeting = session.get(Meeting, task.meeting_id)
        assert meeting
        jobs.remove_recording(session, meeting)
    assert task.path.exists()
    return task


def test_restart_finishes_only_confirmed_manual_removal(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    keep = _chunk(client, jobs, level=0.2)
    assert jobs.finish(keep, keep.samples)
    task = _interrupt_manual_removal(client, jobs)
    events = client.get(f"/api/v1/meetings/{task.meeting_id}/events")
    assert "speech_complete" in events.text and "speech_remove" not in events.text
    _restart()
    _restart()
    assert not task.path.exists() and keep.path.is_file()
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, task.meeting_id)
        assert meeting and meeting.media_path is None and meeting.media_deleted_at
        assert meeting.transcript_available and meeting.segments[0].text == "sample text"
        assert not meeting.error_code
        job = session.get(PipelineJob, task.id)
        assert job and job.status == "complete" and job.stage == "speech_complete"


@pytest.mark.parametrize("change", ["path", "suffix", "bytes", "no_marker", "no_original"])
def test_restart_rechecks_cleanup_intent_and_source(
    workspace: tuple[TestClient, SpeechJobs], change: str
) -> None:
    client, jobs = workspace
    task = _interrupt_manual_removal(client, jobs)
    other = (
        task.path.with_suffix(".mp4") if change == "suffix" else task.path.with_name("other.mp4")
    )
    other.write_bytes(task.path.read_bytes())
    with db.SessionLocal.begin() as session:
        meeting = session.get(Meeting, task.meeting_id)
        job = session.get(PipelineJob, task.id)
        assert meeting and job
        if change in {"path", "suffix"}:
            meeting.media_path = str(other)
        elif change == "bytes":
            task.path.write_bytes(b"replaced")
        elif change == "no_marker":
            job.stage = "speech_complete"
        else:
            meeting.duration_ms = None
    _restart()
    assert task.path.is_file() and other.is_file()
    if change in {"path", "suffix", "bytes"}:
        assert not jobs.checkpoint(task.meeting_id).exists()
        assert jobs.status(task.meeting_id)[0].reason == "speech_remove_pending"
        assert client.delete(f"/api/v1/meetings/{task.meeting_id}/media").status_code == 409
        assert task.path.is_file() and other.is_file()


def test_restart_after_media_was_already_unlinked(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    task = _interrupt_manual_removal(client, jobs)
    task.path.unlink()
    _restart()
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, task.meeting_id)
        assert meeting and meeting.media_path is None and meeting.media_deleted_at
        assert not meeting.error_code


@pytest.mark.parametrize("replace", [False, True])
def test_temporarily_locked_recording_is_rechecked_before_retry(
    workspace: tuple[TestClient, SpeechJobs], replace: bool
) -> None:
    client, jobs = workspace
    task = _interrupt_manual_removal(client, jobs)
    remove = Path.unlink
    locked = True

    def lock_once(path: Path, missing_ok: bool = False) -> None:
        nonlocal locked
        if path == task.path and locked:
            locked = False
            if replace:
                path.write_bytes(b"changed during the wait")
            raise PermissionError
        remove(path, missing_ok=missing_ok)

    with (
        patch.object(Path, "unlink", lock_once),
        patch.object(speech_jobs, "sha256_file", wraps=sha256_file) as digest,
    ):
        _restart()
    assert not locked and task.path.exists() == replace
    if replace:
        assert jobs.status(task.meeting_id)[0].reason == "speech_remove_pending"
    else:
        assert digest.call_count == 1


def test_permanent_lock_warns_until_manual_removal(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    task = _interrupt_manual_removal(client, jobs)
    with (
        patch.object(Path, "unlink", side_effect=PermissionError) as unlink,
        patch("meethen.deletion.time.sleep"),
    ):
        _restart()
    assert 1 < unlink.call_count <= 12
    assert jobs.status(task.meeting_id)[0].reason == "speech_remove_pending"
    assert client.delete(f"/api/v1/meetings/{task.meeting_id}/media").status_code == 204
    assert jobs.status(task.meeting_id)[0].reason is None
    _restart()
    assert not task.path.exists()


def test_manual_removal_after_failure_also_discards_unusable_partial(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    task = _chunk(client, jobs)
    jobs.fail(task, "transcription_failed")
    assert jobs.checkpoint(task.meeting_id).is_file()
    assert client.delete(f"/api/v1/meetings/{task.meeting_id}/media").status_code == 204
    assert not jobs.checkpoint(task.meeting_id).exists()
    assert not task.path.exists()
    status = jobs.status(task.meeting_id)[0]
    assert not status.can_retry and status.reason == "speech_source_deleted"


@pytest.mark.parametrize("complete", [True, False])
def test_manual_removal_recovers_an_interruption_between_unlink_and_commit(
    workspace: tuple[TestClient, SpeechJobs], complete: bool
) -> None:
    client, jobs = workspace
    task = _chunk(client, jobs)
    if complete:
        assert jobs.finish(task, task.samples)
    else:
        jobs.fail(task, "transcription_failed")
    remove = Path.unlink

    def interrupt(path: Path, missing_ok: bool = False) -> None:
        remove(path, missing_ok=missing_ok)
        if path == task.path:
            raise SystemExit

    with db.SessionLocal() as session, patch.object(Path, "unlink", interrupt):
        meeting = session.get(Meeting, task.meeting_id)
        assert meeting
        with pytest.raises(SystemExit):
            jobs.remove_recording(session, meeting)
    assert not task.path.exists()
    report = backup.create(get_settings(), jobs.settings.data_dir.parent / "interrupted")
    assert not any(name.startswith("media/") for name in report.checksums)
    _restart()
    assert not jobs.checkpoint(task.meeting_id).exists()
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, task.meeting_id)
        assert meeting and meeting.media_deleted_at and meeting.media_path is None
        assert meeting.error_code == (None if complete else "speech_source_deleted")


@pytest.mark.parametrize("restart", [True, False])
def test_cancelled_job_never_reuses_a_locked_checkpoint(
    workspace: tuple[TestClient, SpeechJobs], restart: bool
) -> None:
    client, jobs = workspace
    task = _chunk(client, jobs)
    with (
        patch.object(Path, "unlink", side_effect=PermissionError),
        patch("meethen.deletion.time.sleep"),
    ):
        assert client.post(f"{BASE}/jobs/{task.id}/cancel").is_success
        assert not jobs.finish(task, task.samples)
        status = jobs.status(task.meeting_id)[0]
        assert status.stage == "speech_cancelled" and status.reason == "speech_cancel_pending"
        assert client.post(f"{BASE}/jobs/{task.id}/retry").status_code == 409
        assert jobs.checkpoint(task.meeting_id).exists()
    if restart:
        _restart()
        assert not jobs.checkpoint(task.meeting_id).exists()
        assert jobs.status(task.meeting_id)[0].reason == "speech_cancelled"
    assert client.post(f"{BASE}/jobs/{task.id}/retry").is_success
    fresh = jobs.claim()
    assert fresh and fresh.samples == 0 and not fresh.partial.rows and fresh.path.is_file()


def test_restart_finishes_permanent_removal_without_deleting_other_meetings(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    task = _chunk(client, jobs)
    mid = task.meeting_id
    assert client.delete(f"/api/v1/meetings/{mid}/permanent").status_code == 202
    assert not jobs.finish(task, task.samples)
    keep = _chunk(client, jobs, level=0.2)
    jobs.pause([keep.id])
    with (
        patch("meethen.deletion.shutil.rmtree", side_effect=PermissionError) as remove,
        patch("meethen.deletion.time.sleep"),
    ):
        _restart()
    assert 1 < remove.call_count <= 6 and task.path.exists()
    with db.SessionLocal.begin() as session:
        assert session.get(PendingMeetingCleanup, mid)
        session.add(PendingMeetingCleanup(meeting_id=keep.meeting_id))
    _restart()
    assert not task.path.parent.exists() and not jobs.checkpoint(mid).parent.exists()
    assert keep.path.is_file() and jobs.checkpoint(keep.meeting_id).is_file()
    with db.SessionLocal() as session:
        assert session.get(PendingMeetingCleanup, mid) is None


def test_cancel_after_rollback_does_not_publish_or_back_up_uncommitted_exports(
    workspace: tuple[TestClient, SpeechJobs],
) -> None:
    client, jobs = workspace
    task = _chunk(client, jobs)
    mid = task.meeting_id
    with (
        patch.object(speech_jobs, "stage_transcript", side_effect=InterruptedError),
        pytest.raises(InterruptedError),
    ):
        jobs.finish(task, task.samples)
    assert client.post(f"{BASE}/jobs/{task.id}/cancel").is_success
    assert not jobs.checkpoint(mid).exists()
    assert not list(jobs.checkpoint(mid).parent.glob("transcript.*"))
    for ext in ("md", "srt", "vtt"):
        stale = jobs.checkpoint(mid).with_name("transcript." + ext)
        stale.write_text("stale content", encoding="utf-8")
        assert client.get(f"/api/v1/meetings/{mid}/exports/{ext}").status_code == 404
    report = backup.create(get_settings(), jobs.settings.data_dir.parent / "backup")
    assert not any(name.startswith("runs/") for name in report.checksums)
    assert f"media/{mid}/recording.wav" in report.checksums
    assert task.path.is_file()


def test_restore_excludes_pending_delete_media_and_keeps_approved_transcript(
    workspace: tuple[TestClient, SpeechJobs],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, jobs = workspace
    task = _interrupt_manual_removal(client, jobs)
    keep = _chunk(client, jobs, level=0.2)
    root = jobs.settings.data_dir.parent
    archive, restored = root / "backup", root / "new"
    report = backup.create(get_settings(), archive)
    assert f"media/{task.meeting_id}/recording.wav" not in report.checksums
    assert f"media/{keep.meeting_id}/recording.wav" in report.checksums
    assert not any(name.startswith("runs/") for name in report.checksums)
    assert backup.restore(archive, restored) == report
    assert task.path.is_file() and jobs.checkpoint(keep.meeting_id).is_file()
    monkeypatch.setattr(get_settings(), "data_dir", restored)
    engine = create_engine(f"sqlite:///{restored / backup.DATABASE}")
    try:
        with Session(engine) as session:
            finished = session.get(Meeting, task.meeting_id)
            assert finished and finished.media_path is None and finished.media_deleted_at
            assert finished.segments[0].text == "sample text"
            assert (
                "sample text"
                in bytes(
                    api.export_transcript(task.meeting_id, "md", session, get_settings()).body
                ).decode()
            )
            paused = session.get(Meeting, keep.meeting_id)
            assert paused and paused.media_available and paused.status == "failed"
            assert paused.media_path == f"media/{keep.meeting_id}/recording.wav"
            assert not paused.transcript_available and not paused.segments
    finally:
        engine.dispose()


@pytest.fixture()
def voice(managed: dict[str, Any]) -> dict[str, Any]:
    managed.update(
        id="service:gpt-transcribe",
        generation="snapshot",
        source="openai",
        host="example.invalid",
        provider="Synthetic provider",
        name="test voice",
        model="gpt-transcribe",
        key="only-on-wire",
        remote=True,
        capabilities=["estimated", "glossary"],
        url="https://example.invalid/v1",
    )
    return managed


def _send(
    client: TestClient, model: dict[str, Any], *, level: float = 0.1, **changes: Any
) -> httpx2.Response:
    pcm = np.zeros(16000)
    pcm[3200:12800] = level
    return client.post(
        BASE + "/recordings",
        files={"media": ("private-file.wav", speech_transport.wav(pcm))},
        data={
            "model_id": model["id"],
            "generation": model["generation"],
            "request_id": str(uuid4()),
            "language": "zh",
            "title": "private meeting",
            "glossary": ["Meethen"],
            "confirmed": "true",
            **changes,
        },
    )


def test_remote_consent_and_idempotency(
    workspace: tuple[TestClient, SpeechJobs], voice: dict[str, Any]
) -> None:
    client, jobs = workspace
    assert _send(client, voice, confirmed=False).status_code == 403
    assert _send(client, voice, generation="changed").status_code == 409
    assert _send(client, voice, glossary=["unknown"]).status_code == 409
    assert _send(client, voice, speakers=True).status_code == 422
    assert not jobs.status()
    key = str(uuid4())
    first = _send(client, voice, request_id=key)
    assert first.status_code == 202, first.text
    assert client.get(BASE + "/jobs/" + key).json()["id"] == first.json()["id"]
    assert client.get(BASE + "/jobs/" + str(uuid4())).status_code == 404
    assert _send(client, voice, request_id=key).json()["id"] == first.json()["id"]
    assert _send(client, voice, request_id=key, glossary=[]).status_code == 409
    assert len(jobs.status()) == 1
    with db.SessionLocal() as session:
        job = session.get(PipelineJob, key)
        assert job and job.speech_config and job.speech_config["glossary"] == ["Meethen"]
        snapshot = str(job.speech_config)
        assert (
            "only-on-wire" not in snapshot
            and "https://" not in snapshot
            and "private note" not in snapshot
        )
    assert "only-on-wire" not in client.get(BASE).text


def test_recording_processing_policy_binds_local_scope_and_request_id(
    workspace: tuple[TestClient, SpeechJobs], voice: dict[str, Any]
) -> None:
    client, jobs = workspace
    client.app.state.drafts = client.app.state.speech  # type: ignore[attr-defined]
    key = str(uuid4())
    policy = dict(local_only=True, automatic=True, workflow="review")
    client.headers["X-Meethen-Process"] = json.dumps(policy)
    rejected = _send(client, voice, request_id=key)
    assert rejected.status_code == 403 and rejected.json()["detail"] == "local_model_required"
    assert not jobs.status() and not any(jobs.settings.media_dir.iterdir())
    voice.update(remote=False, source="managed", host="localhost")
    mid = _send(client, voice, request_id=key).raise_for_status().json()["id"]
    client.headers["X-Meethen-Process"] = json.dumps({**policy, "listen": False})
    assert _send(client, voice, request_id=key).raise_for_status().json()["id"] == mid
    for change in (
        {"workflow": "minutes"},
        {"local_only": False},
        {"sync": False},
        {"effort": "high"},
    ):
        client.headers["X-Meethen-Process"] = json.dumps({**policy, **change})
        assert _send(client, voice, request_id=key).status_code == 409
    del client.headers["X-Meethen-Process"]
    assert _send(client, voice, request_id=key).status_code == 409
    assert len(jobs.status()) == 1
    with db.SessionLocal() as session:
        state = session.get(Processing, mid)
        assert state and state.options["local_only"] and state.options["workflow"] == "review"


@pytest.mark.parametrize("step", ["claim", "send", "retry"])
def test_cloud_transcription_rechecks_meeting_restriction(
    workspace: tuple[TestClient, SpeechJobs], voice: dict[str, Any], step: str
) -> None:
    client, jobs = workspace
    mid = _send(client, voice).raise_for_status().json()["id"]
    task = jobs.claim() if step != "claim" else None
    if step == "retry":
        assert task
        jobs.fail(task, "speech_rejected")
    with db.SessionLocal.begin() as session:
        session.add(Processing(meeting_id=mid, options={"local_only": True}))
    if step == "claim":
        assert jobs.claim() is None
    elif step == "send":
        assert task and not jobs.before_request(task)
    else:
        assert task
        result = client.post(
            f"{BASE}/jobs/{task.id}/retry",
            json={"confirmed_attempt": task.attempt, "generation": voice["generation"]},
        )
        assert result.status_code == 403 and result.json()["detail"] == "local_model_required"
    status = jobs.status(mid)[0]
    assert status.stage == "speech_failed" and not status.can_retry
    assert status.reason == "local_model_required"


@pytest.mark.parametrize("source", ["openai", "gemini", "vllm", "managed"])
def test_native_audio_only_and_word_or_activity_alignment(
    workspace: tuple[TestClient, SpeechJobs], voice: dict[str, Any], source: str
) -> None:
    client, jobs = workspace
    if source == "gemini":
        voice.update(
            source=source,
            model="gemini-transcribe-1",
            capabilities=["words", "speakers", "glossary"],
            url="https://example.invalid/v1beta",
        )
    elif source in {"managed", "vllm"}:
        voice.update(source=source, model="Qwen/Qwen3-ASR-1.7B", remote=False)
    voice["id"] = source + ":" + voice["model"]
    result = _send(client, voice, speakers=source == "gemini", confirmed=voice["remote"])
    assert result.status_code == 202, result.text
    task = jobs.claim()
    assert task and task.options
    seen: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        assert b"private" not in request.content
        if source == "gemini":
            assert request.url.path == "/v1beta/interactions"
            assert request.headers["x-goog-api-key"] == voice["key"]
            body = json.loads(request.content)
            assert not body["store"] and body["input"][0]["mime_type"] == "audio/wav"
            config = body["generation_config"]["transcription_config"]
            assert config == {
                "language_codes": ["cmn-Hans-CN"],
                "custom_vocabulary": ["Meethen"],
                "mode": {
                    "type": "verbatim",
                    "timestamp_granularities": ["word"],
                    "diarization_mode": "speaker",
                },
            }
            return httpx.Response(
                200,
                json={
                    "status": "completed",
                    "steps": [
                        {
                            "type": "model_output",
                            "content": [
                                {
                                    "type": "text",
                                    "text": "明天 開會。好",
                                    "annotations": [
                                        {
                                            "type": "word_info",
                                            "start_index": 0,
                                            "end_index": 6,
                                            "start_offset": "0.1s",
                                            "end_offset": "0.3s",
                                            "speaker": "spk:0",
                                        },
                                        {
                                            "type": "word_info",
                                            "text": "開會。",
                                            "start_offset": "0.4s",
                                            "end_offset": "0.7s",
                                            "speaker": "spk:0",
                                        },
                                        {
                                            "type": "word_info",
                                            "text": "好",
                                            "start_offset": "0.75s",
                                            "end_offset": "0.9s",
                                            "speaker": "spk:1",
                                        },
                                    ],
                                }
                            ],
                        }
                    ],
                },
            )
        assert request.url.path == "/v1/audio/transcriptions"
        assert request.headers["authorization"] == "Bearer only-on-wire"
        assert b'filename="audio.wav"' in request.content and b"Meethen" in request.content
        if source == "openai":
            assert b"languages[]" in request.content and b"keywords[]" in request.content
        else:
            assert b"Qwen/Qwen3-ASR-1.7B" in request.content and b'name="prompt"' in request.content
        return httpx.Response(200, json={"text": "明天開會"})

    transport = httpx.Client(transport=httpx.MockTransport(handle))
    with patch.object(httpx, "Client", return_value=transport):
        client.app.state.speech.process(task)  # type: ignore[attr-defined]
    assert len(seen) == 1
    assert jobs.status(task.meeting_id)[0].stage == "speech_complete"
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, task.meeting_id)
        assert meeting and meeting.duration_ms == 1000
        row = meeting.segments[0]
        assert row.evidence["engine"] == voice["id"]
        if source == "gemini":
            assert (row.start_ms, row.end_ms, row.text) == (100, 700, "明天 開會。")
            assert meeting.segments[1].speaker_id != row.speaker_id
        else:
            assert (row.start_ms, row.end_ms, row.text) == (200, 800, "明天開會")
            assert row.evidence["estimated"]


@pytest.mark.parametrize("problem", ["timeout", "crash", "changed", "malformed", "cancel", "pause"])
def test_no_automatic_resend_or_late_publish(
    workspace: tuple[TestClient, SpeechJobs], voice: dict[str, Any], problem: str
) -> None:
    client, jobs = workspace
    service: SpeechService = client.app.state.speech  # type: ignore[attr-defined]
    response = _send(client, voice)
    assert response.status_code == 202
    task = jobs.claim()
    assert task
    if problem == "crash":
        assert jobs.before_request(task)
    else:
        if problem == "changed":
            voice["generation"] = "new"

        def handle(*args: Any) -> dict[str, Any]:
            if problem == "timeout":
                raise httpx.ReadTimeout("private error")
            if problem == "cancel":
                jobs.cancel(task.id)
            if problem == "pause":
                jobs.pause([task.id])
            return {} if problem == "malformed" else {"text": "too late"}

        with patch.object(speech_transport, "request_audio", side_effect=handle) as send:
            try:
                service.process(task)
            except speech_service.EngineStopped:
                assert problem in {"cancel", "pause"}
        assert send.call_count == (0 if problem == "changed" else 1)
    service.recover()
    assert not jobs.claim()
    status = jobs.status(task.meeting_id)[0]
    assert status.reason == {"changed": "speech_model_changed", "cancel": "speech_cancelled"}.get(
        problem, "speech_unknown"
    )
    assert task.path.is_file()
    path = f"{BASE}/jobs/{task.id}/retry"
    assert client.post(path).status_code == 403
    assert (
        client.post(path, json={"confirmed_attempt": 0, "generation": "snapshot"}).status_code
        == 403
    )
    if problem == "changed":
        assert (
            client.post(path, json={"confirmed_attempt": 1, "generation": "snapshot"}).status_code
            == 409
        )
        assert jobs.claim() is None
        return
    assert client.post(path, json={"confirmed_attempt": 1, "generation": "snapshot"}).is_success
    assert (
        client.post(path, json={"confirmed_attempt": 1, "generation": "snapshot"}).status_code
        == 409
    )
    assert not jobs.finish(task, task.samples)


@pytest.mark.parametrize("provider", ["managed", "voice"])
def test_recording_replaced_or_approval_changed_before_send(
    workspace: tuple[TestClient, SpeechJobs], provider: str, request: pytest.FixtureRequest
) -> None:
    client, jobs = workspace
    voice = request.getfixturevalue(provider)
    service: SpeechService = client.app.state.speech  # type: ignore[attr-defined]
    with patch.object(speech_transport, "request_audio") as send:
        for changed in ("file", "authorization"):
            assert _send(client, voice, level=0.1 if changed == "file" else 0.2).status_code == 202
            task = jobs.claim()
            assert task and task.options
            if changed == "file":
                task.path.write_bytes(b"unapproved")
            else:
                with db.SessionLocal.begin() as session:
                    job = session.get(PipelineJob, task.id)
                    assert job and job.speech_config
                    job.speech_config = job.speech_config | {"glossary": []}
            try:
                service.process(task)
            except speech_service.EngineStopped:
                assert changed == "authorization"
            assert jobs.status(task.meeting_id)[0].reason == "recording_changed"
        send.assert_not_called()


def test_resume_rechecks_credential_generation_and_never_repeats_committed_audio(
    workspace: tuple[TestClient, SpeechJobs], voice: dict[str, Any]
) -> None:
    client, jobs = workspace
    service: SpeechService = client.app.state.speech  # type: ignore[attr-defined]
    assert _send(client, voice).status_code == 202
    first = jobs.claim()
    assert first and first.options
    assert jobs.before_request(first)
    assert jobs.chunk(
        first, 8000, 1000, [{"start_ms": 0, "end_ms": 500, "text": "first", "estimated": True}]
    )
    assert jobs.before_request(first)
    service.recover()
    assert jobs.status(first.meeting_id)[0].reason == "speech_unknown"
    path = f"{BASE}/jobs/{first.id}/retry"
    approval = {"confirmed_attempt": first.attempt, "generation": "snapshot"}
    assert client.post(path, json=approval).is_success
    # Restarted before the worker could pick it up: old consent cannot be replayed.
    service.recover()
    assert client.post(path, json=approval).status_code == 403
    approval["confirmed_attempt"] = jobs.status(first.meeting_id)[0].attempt
    assert client.post(path, json=approval).is_success
    task = jobs.claim()
    assert task and task.samples == 8000
    with patch.object(speech_transport, "request_audio", return_value={"text": "second"}) as send:
        service.process(task)
    assert send.call_count == 1
    assert len(send.call_args.args[3]) == 44 + 2 * 8000
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, task.meeting_id)
        assert meeting and [row.text for row in meeting.segments] == ["first", "second"]


def test_chinese_script_survives_checkpoint_and_rejects_changed_upload(workspace) -> None:
    client, jobs = workspace
    key = str(uuid4())
    data = {**LOCAL, "request_id": key, "language": "zh", "transcript_script": "zh-CN"}
    files = {"media": ("demo.wav", speech_transport.wav(np.full(16000, 0.1)))}
    response = client.post(BASE + "/recordings", data=data, files=files)
    assert response.status_code == 202, response.text
    data["transcript_script"] = "original"
    assert client.post(BASE + "/recordings", data=data, files=files).status_code == 409
    task = jobs.claim()
    assert task and task.options.transcript_script == "zh-CN"
    assert jobs.chunk(task, 16000, 1000, [{"text": "試點進度", "start_ms": 0, "end_ms": 800}])
    assert task.partial.rows[0].text == "试点进度"
    assert task.partial.originals == {"0": "試點進度"}
    assert jobs.finish(task, 16000)


def test_auto_speech_keeps_recognized_japanese_in_a_chinese_workspace(workspace) -> None:
    client, jobs = workspace
    samples = np.full(16000, 0.1)
    response = client.post(
        BASE + "/recordings",
        data={
            **LOCAL,
            "request_id": str(uuid4()),
            "language": "auto",
            "transcript_script": "zh-TW",
        },
        files={"media": ("example.wav", speech_transport.wav(samples))},
    )
    assert response.status_code == 202
    task = jobs.claim()
    assert task
    rows = speech_transport.passages(
        {
            "language": "ja",
            "segments": [
                {"text": "会議資料", "start": 0, "end": 0.4},
                {"text": "会议记录", "start": 0.5, "end": 0.9, "language": "zh"},
            ],
        },
        task.options,
        samples,
        0,
    )
    assert jobs.chunk(task, 16000, 1000, rows)
    assert [row.text for row in task.partial.rows] == ["会議資料", "會議記錄"]
    assert [row.detected_language for row in task.partial.rows] == ["ja", "zh"]
    assert jobs.finish(task, 16000)
