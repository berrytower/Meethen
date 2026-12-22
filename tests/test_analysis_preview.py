"""All requests stay in process. No uploads are written or model clients created."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import nullcontext
from pathlib import Path
from typing import Any
from unittest.mock import Mock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from meethen import api, db, pipeline
from meethen.ai.agents import meeting as subscription_agent
from meethen.ai.agents.meeting import SubscriptionMeetingAgent
from meethen.ai.evidence import compact_segment
from meethen.analysis_preview import agent_segments, check_consent
from meethen.config import get_settings
from meethen.models import Meeting, PipelineJob, Speaker, TranscriptSegment
from meethen.pipeline import PipelineRunner
from meethen.subscription import (
    DIRECT,
    AccountState,
    AnalysisModel,
    Installation,
    Login,
    Profile,
    SubscriptionError,
)
from openai import AuthenticationError
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

PATH = "/api/v1/meetings/recording"
HEADERS = {"X-Meethen-Account": "1"}
MODEL = {"analysis_model": "A"}
EXTERNAL = {**MODEL, "analysis_provider": "codex"}


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    engine = create_engine(f"sqlite:///{tmp_path / 'isolated.db'}")
    sessions = sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(db, "engine", engine)
    for module in (api, db, pipeline):
        monkeypatch.setattr(module, "SessionLocal", sessions)
    db.create_schema()
    app = FastAPI()
    app.include_router(api.router)
    app.dependency_overrides[get_settings] = lambda: get_settings().model_copy(
        update={"data_dir": tmp_path}
    )
    app.state.chatgpt_account = Mock()
    app.state.chatgpt_account.status.return_value = AccountState(
        status="connected", account_id="mock-client", email="reader@example.test"
    )
    app.state.chatgpt_account.catalog.return_value = (
        "mock-client",
        [AnalysisModel(id=v, name=v, is_default=False) for v in ("A", "B")],
    )
    with sessions.begin() as session:
        meeting = Meeting(
            id="recording",
            title="PRIVATE_TITLE",
            status="failed",
            duration_ms=4000,
            summary="PRIVATE_DRAFT",
            media_filename="PRIVATE_AUDIO",
            analysis_provider="codex",
            analysis_model="A",
        )
        speaker = Speaker(id="person", label="PRIVATE_LABEL", display_name="小陳")
        meeting.speakers.append(speaker)
        meeting.segments.extend(
            [
                TranscriptSegment(
                    id="late",
                    sequence=3,
                    start_ms=2010,
                    end_ms=3105,
                    text="第二句",
                ),
                TranscriptSegment(
                    id="early",
                    sequence=0,
                    start_ms=15,
                    end_ms=1015,
                    text="第一句\n接續",
                    speaker=speaker,
                    evidence={"internal": "PRIVATE_NOTE"},
                ),
            ]
        )
        session.add(meeting)
    try:
        with TestClient(app, base_url="http://localhost") as test_client:
            yield test_client
    finally:
        engine.dispose()


def confirmation(client: TestClient) -> dict[str, str]:
    response = client.post(PATH + "/analysis-preview", headers=HEADERS, json=MODEL)
    assert response.status_code == 200
    return {**EXTERNAL, "confirmed_preview": response.json()["preview_id"]}


def test_preview_contains_only_outbound_fields_and_never_enqueues(client: TestClient) -> None:
    url = PATH + "/analysis-preview"
    assert client.post(url, json=MODEL).status_code == 403
    assert (
        client.post(
            url, headers={**HEADERS, "origin": "https://example.test"}, json=MODEL
        ).status_code
        == 403
    )
    response = client.post(url, headers=HEADERS, json=MODEL)
    assert response.headers["cache-control"] == "no-store"
    result = response.json()
    assert result["destination"] == "https://api.openai.com/v1/responses"
    assert result["model"] == "A" and result["account_email"] == "reader@example.test"
    assert "PRIVATE" not in response.text and "mock-client" not in response.text
    assert result["segments"] == [
        dict(id="early", sequence=0, speaker="小陳", start_ms=15, end_ms=1015, text="第一句\n接續"),
        dict(
            id="late", sequence=3, speaker="未辨識講者", start_ms=2010, end_ms=3105, text="第二句"
        ),
    ]
    assert client.post(PATH + "/retry").status_code == 409
    assert client.post(PATH + "/retry", json=EXTERNAL).status_code == 409
    client.app.state.chatgpt_account.catalog.assert_not_called()  # type: ignore[attr-defined]
    with db.SessionLocal() as session:
        assert session.scalar(select(PipelineJob)) is None


@pytest.mark.parametrize(
    "what", ["model", "account", "speaker", "id", "sequence", "text", "start_ms", "end_ms"]
)
def test_changed_scope_requires_another_preview(client: TestClient, what: str) -> None:
    data = confirmation(client)
    if what == "model":
        data["analysis_model"] = "B"
    elif what == "account":
        account = client.app.state.chatgpt_account  # type: ignore[attr-defined]
        account.catalog.return_value = ("switched", account.catalog.return_value[1])
    else:
        with db.SessionLocal.begin() as session:
            speaker = session.get(Speaker, "person")
            row = session.get(TranscriptSegment, "early")
            assert row and speaker
            if what == "speaker":
                speaker.display_name = "換人"
            else:
                setattr(row, what, "changed" if what in ("id", "text") else 98)
    assert client.post(PATH + "/retry", json=data).status_code == 409
    with db.SessionLocal() as session:
        assert session.scalar(select(PipelineJob)) is None


def test_confirmation_is_single_use_and_old_or_changed_jobs_cannot_send(client: TestClient) -> None:
    data = confirmation(client)
    assert client.post(PATH + "/retry", json=data).status_code == 200
    with db.SessionLocal.begin() as session:
        job = session.scalars(select(PipelineJob)).one()
        meeting = session.get(Meeting, "recording")
        assert meeting and job.analysis_consent_sha256 != job.config_hash
        rows = agent_segments(session, "recording")
        check_consent(meeting, job, rows)
        with pytest.raises(RuntimeError):
            check_consent(meeting, job, [])
        with pytest.raises(RuntimeError):
            check_consent(meeting, job, [*rows, rows[0]])
        job.attempts = 2
        with pytest.raises(RuntimeError):
            check_consent(meeting, job, rows)
        job.attempts = 1
        job.analysis_consent_sha256 = None
        with pytest.raises(RuntimeError):
            check_consent(meeting, job, rows)
        job.status = "failed"
        meeting.status = "failed"
    assert client.post(PATH + "/retry", json=data).status_code == 409
    assert client.post(PATH + "/retry", json=confirmation(client)).status_code == 200


@pytest.mark.parametrize("change", ["legacy", "speaker_changed", "interrupted"])
def test_execution_rechecks_before_constructing_any_external_client(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    assert client.post(PATH + "/retry", json=confirmation(client)).status_code == 200
    with db.SessionLocal.begin() as session:
        job = session.scalars(select(PipelineJob)).one()
        job_id = job.id
        if change == "legacy":
            job.analysis_consent_sha256 = None
        elif change == "interrupted":
            job.attempts = 2
        else:
            speaker = session.get(Speaker, "person")
            assert speaker
            speaker.display_name = "變更講者"

    runner = object.__new__(PipelineRunner)
    runner.settings = get_settings().model_copy(update={"data_dir": tmp_path})
    monkeypatch.setattr(
        pipeline, "SubscriptionMeetingAgent", lambda *_: pytest.fail("external client created")
    )
    with pytest.raises(RuntimeError, match="外部分析已停止"):
        runner.run("recording", job_id)


@pytest.mark.parametrize(
    "change",
    [
        "none",
        "speaker",
        "text",
        "model",
        "corrupt",
        "legacy",
        "job",
        "result",
        "reference",
        "during",
    ],
)
def test_resume_only_same_analysis(client, monkeypatch, tmp_path, change):
    from meethen import analysis_cache as cache
    from meethen.models import Decision
    from meethen.schemas import AgentAnalysis, AgentDecision

    assert client.post(PATH + "/retry", json=confirmation(client)).status_code == 200
    runner = object.__new__(PipelineRunner)
    runner.settings = get_settings().model_copy(update={"data_dir": tmp_path})
    result = AgentAnalysis(
        summary="Recovered",
        decisions=[
            AgentDecision(
                statement="New proposal",
                evidence_segment_ids=["unknown" if change == "reference" else "early"],
            )
        ],
    )
    with db.SessionLocal.begin() as session:
        job = session.scalars(select(PipelineJob)).one()
        job_id = job.id
        meeting = session.get(Meeting, "recording")
        job.attempts = 1 if change == "during" else 2
        session.add(
            Decision(
                meeting_id="recording",
                statement="Keep",
                review_status="confirmed",
                evidence_segment_ids=["early"],
            )
        )
        rows = agent_segments(session, "recording")
        digest = cache.fingerprint(meeting, job, runner.settings, rows, [])
        path = runner.settings.runs_dir / "recording" / "analysis" / f"{job.id}.json"
        if change != "during":
            cache.save(path, "other" if change == "job" else digest, result)
        if change == "result":
            path.write_bytes(path.read_bytes().replace(b"Recovered", b"tampered"))
        if change == "legacy":
            path.write_text(result.model_dump_json(), encoding="utf-8")
        if change == "corrupt":
            path.write_bytes(b"{")
        if change == "speaker":
            session.get(Speaker, "person").display_name = "Renamed"
        if change == "text":
            session.get(TranscriptSegment, "early").text = "Corrected"
        if change == "model":
            meeting.analysis_model = "B"

    def respond(*args):
        with db.SessionLocal.begin() as session:
            session.get(TranscriptSegment, "late").text = "Changed while waiting"
        return result

    provider = Mock()
    provider.return_value.analyze.side_effect = respond
    monkeypatch.setattr(pipeline, "SubscriptionMeetingAgent", provider)
    if change == "none":
        runner.run("recording", job_id)
        runner.run("recording", job_id)
    else:
        with pytest.raises(cache.AnalysisChanged):
            runner.run("recording", job_id)
    assert (
        provider.call_count == provider.return_value.analyze.call_count == int(change == "during")
    )
    if change == "during":
        assert not path.exists()
    with db.SessionLocal() as session:
        assert session.get(Meeting, "recording").summary == (
            "Recovered" if change == "none" else "PRIVATE_DRAFT"
        )
        assert (
            session.scalar(select(Decision).where(Decision.statement == "Keep")).review_status
            == "confirmed"
        )


@pytest.mark.parametrize(
    "error,code",
    [
        (TimeoutError, "provider_timeout"),
        (OSError, "storage_error"),
        (ValueError, "processing_failed"),
    ],
)
def test_failure_boundary(client, monkeypatch, error, code):
    import threading

    from meethen import worker
    from structlog.testing import capture_logs

    assert client.post(PATH + "/retry", json=confirmation(client)).status_code == 200
    monkeypatch.setattr(worker, "SessionLocal", db.SessionLocal)
    marker = "Bearer TEST-ONLY-318 隱私原文 {invalid json"
    stop = threading.Event()

    def broken(*args):
        stop.set()
        raise error(marker)

    runner = Mock()
    runner.run.side_effect = broken
    with capture_logs() as events:
        worker._consume_jobs(stop, get_settings(), runner)
    assert events[-1]["code"] == code
    with db.SessionLocal() as session:
        meeting = session.get(Meeting, "recording")
        job = session.scalars(select(PipelineJob)).one()
        assert job.status == meeting.status == "failed" and meeting.error_code == code
        assert job.error_message == meeting.error_message
        message = meeting.error_message
    detail = client.get(PATH)
    stream = client.get(PATH + "/events")
    assert detail.status_code == stream.status_code == 200 and message in stream.text
    for value in (str(events), message, detail.text, stream.text):
        for secret in ("TEST-ONLY-318", "隱私原文", "invalid json"):
            assert secret not in value


@pytest.mark.parametrize("code", ["LEGACY_PROVIDER_DATA", "provider_timeout"])
def test_legacy_error_text_never_reaches_client(client, code):
    with db.SessionLocal.begin() as session:
        meeting = session.get(Meeting, "recording")
        meeting.error_message = "Bearer LEGACY_PRIVATE_93"
        meeting.error_code = code
    for response in (client.get(PATH), client.get(PATH + "/events")):
        assert response.status_code == 200
        assert "LEGACY_" not in response.text


def test_even_replayed_external_uploads_never_create_jobs_or_write_media(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(api, "_save_upload", lambda *_: pytest.fail("unexpected upload"))
    data = {**EXTERNAL, "confirm_full_transcript_for": "mock-client"}
    for _ in range(2):
        response = client.post(
            "/api/v1/meetings", data=data, files={"media": ("fiction.wav", b"mock")}
        )
        assert response.status_code == 409
    client.app.state.chatgpt_account.catalog.assert_not_called()  # type: ignore[attr-defined]
    with db.SessionLocal() as session:
        assert session.scalar(select(PipelineJob)) is None
        assert session.scalars(select(Meeting.id)).all() == ["recording"]


@pytest.mark.parametrize("condition", ["pending", "switch", "unauthorized"])
def test_prepared_input_preserves_account_binding_and_never_replays(
    monkeypatch: pytest.MonkeyPatch, condition: str
) -> None:
    store = Installation(
        active="original",
        profiles={
            name: Profile(
                subject=name,
                email=name + "@example.test",
                access="synthetic",
                scopes=[DIRECT],
                expires=4102444800,
            )
            for name in ("original", "new")
        },
    )
    agent = SubscriptionMeetingAgent(get_settings(), "A", "original")
    monkeypatch.setattr(agent.account, "_store", lambda: nullcontext(store))
    request = Mock(
        side_effect=AuthenticationError(
            "unauthorized",
            response=httpx.Response(401, request=httpx.Request("POST", "https://example.test")),
            body={},
        )
    )
    monkeypatch.setattr(agent, "_request", request)
    if condition == "pending":
        store.pending = Login(client="new", redirect="mock")
    elif condition == "switch":

        def change_during_serialization(row: dict[str, Any]) -> dict[str, Any]:
            store.active = "new"
            return compact_segment(row)

        monkeypatch.setattr(subscription_agent, "compact_segment", change_during_serialization)
    rows = [dict(id="passage", sequence=0, speaker="A", start_ms=0, end_ms=1, text="合成")]
    if condition == "unauthorized":
        with pytest.raises(RuntimeError, match="重新登入並預覽"):
            agent.analyze(rows, [])
        request.assert_called_once()
    else:
        with pytest.raises(SubscriptionError):
            agent.analyze(rows, [])
        request.assert_not_called()


def test_no_transcript_can_retry_transcription_without_analyzing(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with db.SessionLocal.begin() as session:
        meeting = session.get(Meeting, "recording")
        assert meeting
        meeting.duration_ms = None
        meeting.media_path = "fiction.wav"
        meeting.segments.clear()
    assert client.post(PATH + "/analysis-preview", headers=HEADERS, json=MODEL).status_code == 409
    response = client.post(PATH + "/retry", json={"analysis_provider": "transcript"})
    assert response.status_code == 200
    with db.SessionLocal() as session:
        job_id = session.scalars(select(PipelineJob.id)).one()
    runner = object.__new__(PipelineRunner)
    runner.settings = get_settings().model_copy(update={"data_dir": tmp_path})

    def fake_transcript(_session: object, meeting: Meeting, *_args: object) -> None:
        meeting.duration_ms = 4000

    monkeypatch.setattr(runner, "_prepare_transcript", fake_transcript)
    monkeypatch.setattr(pipeline, "agent_segments", lambda *_: pytest.fail("no analysis"))
    runner.run("recording", job_id)
    result = client.get(PATH).json()
    assert result["transcript_available"] and result["status"] == "ready"
    assert result["analysis_provider"] == "transcript" and result["analysis_model"] is None
    assert result["summary"] == "PRIVATE_DRAFT"
    assert client.post(PATH + "/analysis-preview", headers=HEADERS, json=MODEL).status_code == 409
    client.app.state.chatgpt_account.catalog.assert_not_called()  # type: ignore[attr-defined]
