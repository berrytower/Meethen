"""Independent recovery and authorization checks using fabricated input only."""

import json
from pathlib import Path
from unittest.mock import Mock

import pytest
from meethen import analysis_cache, pipeline, worker
from meethen.ai.prompts import local_meeting
from meethen.ai.prompts.draft import Mode, spec
from meethen.ai.transcript_tools import ToolRejected, TranscriptTools
from meethen.config import Settings
from meethen.models import Meeting, PipelineJob
from meethen.schemas import AgentAnalysis
from meethen.table_registry import Base
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker


@pytest.mark.parametrize("job_owner,previous", [("other", "running"), ("first", "complete")])
def test_late_failure_cannot_reopen_a_finished_meeting(
    monkeypatch: pytest.MonkeyPatch, job_owner: str, previous: str
) -> None:
    engine = create_engine("sqlite://")
    sessions = sessionmaker(engine)
    monkeypatch.setattr(worker, "SessionLocal", sessions)
    try:
        Base.metadata.create_all(engine)
        with sessions.begin() as session:
            session.add_all(
                Meeting(id=mid, title=mid, status="ready") for mid in ("first", "other")
            )
            session.flush()
            session.add(
                PipelineJob(id="job", meeting_id=job_owner, config_hash="test", status=previous)
            )
        worker.fail_job("first", "job", ValueError("sensitive input"))
        with sessions() as session:
            meeting = session.get(Meeting, "first")
            assert meeting is not None and meeting.status == "ready"
            assert not meeting.error_message and not meeting.error_code
            job = session.get(PipelineJob, "job")
            assert job is not None and job.status == previous
    finally:
        engine.dispose()


def test_failed_job_cannot_apply_or_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = create_engine("sqlite://")
    sessions = sessionmaker(engine)
    monkeypatch.setattr(pipeline, "SessionLocal", sessions)
    try:
        Base.metadata.create_all(engine)
        with sessions.begin() as session:
            session.add(
                Meeting(
                    id="first",
                    title="test",
                    summary="manual",
                    status="ready",
                    analysis_provider="transcript",
                )
            )
            session.flush()
            session.add(
                PipelineJob(id="old", meeting_id="first", config_hash="test", status="failed")
            )
        runner = object.__new__(pipeline.PipelineRunner)
        runner.settings = Settings(data_dir=tmp_path)
        runner.agent = Mock()
        runner.asr = Mock()
        runner.run("first", "old")
        assert not runner.agent.mock_calls and not runner.asr.mock_calls
        assert not list(tmp_path.iterdir())
        with sessions() as session:
            job = session.get(PipelineJob, "old")
            assert job is not None and job.status == "failed"
            meeting = session.get(Meeting, "first")
            assert meeting is not None and meeting.status == "ready" and meeting.summary == "manual"
    finally:
        engine.dispose()


def test_local_result_is_bound_to_job_and_exact_section(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = Settings(data_dir=tmp_path, agent_base_url="http://127.0.0.1:1/disabled")
    meeting = Meeting(id="first", title="test", analysis_provider="local")
    job = PipelineJob(id="a", meeting_id="first", config_hash="A")
    rows = [{"id": "a", "text": "proposal"}]
    sections = [{"id": "s", "title": "old"}]
    before = analysis_cache.fingerprint(meeting, job, settings, rows, sections)
    path = tmp_path / "result.json"
    analysis_cache.save(path, before, AgentAnalysis(summary="not signed off"))
    assert analysis_cache.load(path, before, rows).summary == "not signed off"
    other = PipelineJob(id="b", meeting_id="first", config_hash="A")
    for digest in (
        analysis_cache.fingerprint(meeting, other, settings, rows, sections),
        analysis_cache.fingerprint(meeting, job, settings, rows, [{"id": "s", "title": "new"}]),
    ):
        with pytest.raises(analysis_cache.AnalysisChanged):
            analysis_cache.load(path, digest, rows)
    for field, value in (
        ("PREVIEW_PROMPT", "different preview"),
        ("FINAL_PROMPT", "different final"),
        ("PREVIEW_LIMIT", 1),
    ):
        with monkeypatch.context() as patch:
            patch.setattr(local_meeting, field, value)
            changed = analysis_cache.fingerprint(meeting, job, settings, rows, sections)
            with pytest.raises(analysis_cache.AnalysisChanged):
                analysis_cache.load(path, changed, rows)


@pytest.mark.parametrize("mode", ["reply", "brief", "check"])
def test_replaying_prompt_revision_preserves_contract_but_invalidates_approval(mode: Mode) -> None:
    old = spec(mode, "zh-TW", "v1")
    new = spec(mode, "zh-TW", "v2")
    assert old == spec(mode, "zh-TW", "v1")
    assert old.digest != new.digest and old.instructions != new.instructions
    assert json.loads(old.schema_json) == json.loads(new.schema_json)


@pytest.mark.parametrize(
    "payload",
    ['{"query":"test","max_results":1.5}', '{"query":"test","max_results":"1"}', "null", "[]"],
)
def test_rejected_tool_input_never_reaches_search(
    payload: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    tools = TranscriptTools([], [])
    search = Mock(side_effect=AssertionError("rejected arguments reached search"))
    monkeypatch.setattr(tools, "search_transcript", search)
    with pytest.raises(ToolRejected) as failure:
        tools.dispatch("search_transcript", payload)
    search.assert_not_called()
    assert worker.public_failure(failure.value)[0] == "invalid_tool"
