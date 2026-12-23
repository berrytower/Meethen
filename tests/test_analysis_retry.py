import io
import wave

import pytest
from fastapi.testclient import TestClient
from meethen import api, db, pipeline, worker
from meethen.ai.agents.meeting import SubscriptionMeetingAgent
from meethen.config import get_settings
from meethen.main import app
from meethen.models import PipelineJob
from meethen.pipeline import PipelineRunner
from meethen.schemas import AgentAnalysis, AgentDecision
from meethen.subscription import AccountState, AnalysisModel, ChatGPTAccount
from meethen.worker import fail_job
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker


@pytest.fixture(autouse=True)
def isolated_database(tmp_path, monkeypatch):
    def available_models(_self):
        return "test-client", [
            AnalysisModel(id=model, name=model, is_default=False)
            for model in ("model-a", "model-b")
        ]

    monkeypatch.setattr(ChatGPTAccount, "catalog", available_models)
    monkeypatch.setattr(
        ChatGPTAccount,
        "status",
        lambda _self: AccountState(status="connected", account_id="test-client"),
    )
    settings = get_settings().model_copy(update={"data_dir": tmp_path})
    engine = create_engine(f"sqlite:///{tmp_path / 'test.db'}")
    sessions = sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(db, "engine", engine)
    for module in (api, db, pipeline, worker):
        monkeypatch.setattr(module, "SessionLocal", sessions)
    app.dependency_overrides[get_settings] = lambda: settings
    yield settings
    app.dependency_overrides.pop(get_settings)
    engine.dispose()


def test_failed_analysis_can_retry_from_transcript_and_preserves_review(
    monkeypatch, isolated_database
):
    audio = io.BytesIO()
    with wave.open(audio, "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", ""))
        wav.writeframes(bytes(32000))
    runner = PipelineRunner(isolated_database)
    with TestClient(app, base_url="http://localhost") as client:
        uploaded = client.post("/api/v1/meetings", files={"media": ("test.wav", audio.getvalue())})
        assert uploaded.status_code == 202
        meeting_id = uploaded.json()["id"]
        path = f"/api/v1/meetings/{meeting_id}"

        def queued_job():
            with db.SessionLocal() as session:
                return session.scalars(
                    select(PipelineJob.id).where(
                        PipelineJob.meeting_id == meeting_id, PipelineJob.status == "queued"
                    )
                ).one()

        assert client.get(path).json()["analysis_provider"] == "local"
        assert not client.get(path).json()["transcript_available"]
        monkeypatch.setattr(
            runner.asr,
            "transcribe",
            lambda *_: {"segments": [{"start": 0, "end": 1, "text": "Use blue folders."}]},
        )

        def offline(*_args):
            detail = client.get(path).json()
            assert detail["status"] == "analyzing" and detail["transcript_available"]
            raise RuntimeError("model offline")

        monkeypatch.setattr(runner.agent, "analyze", offline)
        job_id = queued_job()
        with pytest.raises(RuntimeError, match="model offline") as error:
            runner.run(meeting_id, job_id)
        fail_job(meeting_id, job_id, error.value)
        assert client.get(path).json()["status"] == "failed"
        transcript = client.get(path + "/transcript").json()
        assert transcript[0]["text"] == "Use blue folders."
        assert client.delete(path + "/media").status_code == 204
        monkeypatch.setattr(
            runner.asr, "transcribe", lambda *_: pytest.fail("repeated transcription")
        )

        used_models = []

        def analyze(_agent, segments, _sections):
            used_models.append(_agent.model)
            return AgentAnalysis(
                summary="Synthetic",
                decisions=[
                    AgentDecision(
                        statement="Use blue folders.", evidence_segment_ids=[segments[0]["id"]]
                    )
                ],
            )

        monkeypatch.setattr(SubscriptionMeetingAgent, "analyze", analyze)

        def confirm(model):
            preview = client.post(
                path + "/analysis-preview",
                headers={"X-Meethen-Account": "1"},
                json={"analysis_model": model},
            )
            assert preview.status_code == 200
            return {
                "analysis_provider": "codex",
                "analysis_model": model,
                "confirmed_preview": preview.json()["preview_id"],
            }

        assert client.post(path + "/retry", json=confirm("obsolete")).status_code == 422
        assert client.post(path + "/retry", json=confirm("model-a")).status_code == 200
        rejected = client.post(path + "/retry")
        assert rejected.status_code == 409
        assert rejected.json()["detail"] == "analysis_preview_required"
        runner.run(meeting_id, queued_job())
        detail = client.get(path).json()
        assert detail["analysis_provider"] == "codex"
        assert detail["analysis_model"] == "model-a"
        decision = detail["decisions"][0]
        reviewed = client.patch(
            "/api/v1/decisions/" + decision["id"],
            json={
                "review_status": "confirmed",
                "statement": "Blue folders approved.",
                "rationale": "Checked against the transcript.",
            },
        ).json()
        rejected = client.post(path + "/retry")
        assert rejected.status_code == 409
        assert rejected.json()["detail"] == "analysis_preview_required"
        assert client.post(path + "/retry", json=confirm("model-a")).status_code == 200
        runner.run(meeting_id, queued_job())
        assert client.post(path + "/retry", json=confirm("model-b")).status_code == 200
        runner.run(meeting_id, queued_job())
        assert used_models == ["model-a", "model-a", "model-b"]
        assert client.get(path).json()["decisions"] == [reviewed]
        assert client.get(path + "/transcript").json() == transcript
        assert client.post(path + "/retry", json={"analysis_provider": "local"}).status_code == 200
        assert client.get(path).json()["analysis_model"] is None


def test_upload_can_transcribe_only_without_choosing_a_model():
    files = {"media": ("test.wav", b"fixture")}
    with TestClient(app, base_url="http://localhost") as client:
        for provider in ("local", "transcript"):
            assert (
                client.post(
                    "/api/v1/meetings",
                    data={"analysis_provider": provider, "analysis_model": "model-a"},
                    files=files,
                ).status_code
                == 422
            )
        response = client.post(
            "/api/v1/meetings", data={"analysis_provider": "transcript"}, files=files
        )
        assert response.status_code == 202
        detail = client.get("/api/v1/meetings/" + response.json()["id"]).json()
        assert detail["analysis_provider"] == "transcript"
        assert detail["analysis_model"] is None


def test_upload_provider_must_be_explicit_and_valid():
    with TestClient(app, base_url="http://localhost") as client:
        files = {"media": ("test.wav", b"fixture")}
        uploaded = client.post("/api/v1/meetings", data={"analysis_provider": "codex"}, files=files)
        assert uploaded.status_code == 409
        assert (
            client.post(
                "/api/v1/meetings", data={"analysis_provider": "other"}, files=files
            ).status_code
            == 422
        )
