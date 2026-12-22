import threading
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from meethen import deletion, worker
from meethen.config import get_settings
from meethen.db import SessionLocal
from meethen.main import app
from meethen.models import (
    ActionItem,
    Decision,
    EntityRevision,
    Keyword,
    Meeting,
    MeetingSection,
    PendingMeetingCleanup,
    PipelineJob,
    Speaker,
    TranscriptSegment,
)
from sqlalchemy import select

BASE = "/api/v1/meetings"


def upload(client: TestClient, title: str) -> str:
    result = client.post(
        BASE,
        data={"title": title},
        files={
            "media": ("fixture.wav", b"synthetic recording", "audio/wav"),
            "teams_transcript": ("fixture.vtt", b"WEBVTT", "text/vtt"),
        },
    )
    assert result.status_code == 202
    return str(result.json()["id"])


def test_deleting_during_transcription_stops_before_the_next_chunk() -> None:
    from meethen import pipeline

    settings = get_settings()
    runner = pipeline.PipelineRunner(settings)
    with TestClient(app) as client:
        target = upload(client, "Interrupt synthetic transcription")
        with SessionLocal.begin() as db:
            job = db.scalars(select(PipelineJob).where(PipelineJob.meeting_id == target)).one()
            job.status = "running"
            job_id = job.id
        chunks = [
            {"index": index, "start": index, "accept_start": index, "path": f"chunk-{index}.wav"}
            for index in range(2)
        ]

        def delete_during_asr(*args: object) -> dict[str, list[object]]:
            assert client.delete(f"{BASE}/{target}/permanent").status_code == 202
            return {"segments": []}

        with (
            patch.object(pipeline, "prepare_audio_chunks", return_value=(chunks, 2)),
            patch.object(runner.asr, "transcribe", side_effect=delete_during_asr) as asr,
            pytest.raises(pipeline.MeetingDeleted),
        ):
            runner.run(target, job_id)
        asr.assert_called_once()
        deletion.finish_file_cleanup(target, settings)
        assert not (settings.runs_dir / target).exists()


def test_purge_meeting_and_files_without_touching_other_meetings() -> None:
    settings = get_settings()
    with TestClient(app) as client:
        target = upload(client, "Delete this fixture")
        other = upload(client, "Keep this fixture")
        run = settings.runs_dir / target
        for name in ("analysis/meeting-record.json", "transcript.md", "raw/chunks/part.wav"):
            path = run / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_bytes(b"fixture")
        with SessionLocal() as db:
            keep = Decision(meeting_id=other, statement="Keep related decision")
            decision = Decision(
                meeting_id=target, statement="Remove confirmed decision", review_status="confirmed"
            )
            action = ActionItem(meeting_id=target, task="Remove task")
            keyword = Keyword(meeting_id=target, label="Topic", normalized_label="topic")
            db.add_all(
                [
                    keep,
                    decision,
                    action,
                    keyword,
                    Speaker(meeting_id=target, label="Speaker"),
                    MeetingSection(meeting_id=target, title="Intro", start_ms=0, end_ms=10),
                    TranscriptSegment(
                        meeting_id=target,
                        sequence=0,
                        start_ms=0,
                        end_ms=10,
                        text="Remove transcript",
                    ),
                ]
            )
            db.flush()
            keep.supersedes_decision_id = decision.id
            keep_id = keep.id
            own_ids = [target, decision.id, action.id, keyword.id]
            for kind, entity_id in zip(
                ("meeting_summary", "decision", "action_item", "keyword", "decision"),
                [*own_ids, keep_id],
                strict=True,
            ):
                db.add(
                    EntityRevision(
                        entity_type=kind,
                        entity_id=entity_id,
                        action="update",
                        before={"text": "prior value"},
                    )
                )
            db.commit()
        assert client.delete(f"{BASE}/{target}/permanent?delete_related=true").status_code == 204
        assert client.delete(f"{BASE}/{target}/permanent").status_code == 204
        for suffix in ("", "/media", "/transcript", "/exports/md"):
            assert client.get(f"{BASE}/{target}{suffix}").status_code == 404
        assert client.get(f"{BASE}/{other}/media").content == b"synthetic recording"
        assert not (settings.media_dir / target).exists() and not run.exists()
        with SessionLocal() as db:
            assert db.get(Meeting, target) is None and db.get(PendingMeetingCleanup, target) is None
            for model in (
                TranscriptSegment,
                Speaker,
                MeetingSection,
                ActionItem,
                Keyword,
                Decision,
                PipelineJob,
            ):
                assert db.scalar(select(model.id).where(model.meeting_id == target)) is None
            assert (
                db.scalar(select(EntityRevision.id).where(EntityRevision.entity_id.in_(own_ids)))
                is None
            )
            assert db.scalar(select(EntityRevision.id).where(EntityRevision.entity_id == keep_id))
            surviving = db.get(Decision, keep_id)
            assert surviving and surviving.supersedes_decision_id is None
        assert client.delete(f"{BASE}/{other}/permanent").status_code == 204


@pytest.mark.parametrize("active", [True, False], ids=["in-flight-writer", "filesystem-error"])
def test_worker_finishes_deletion_after_a_writer_or_io_failure(active: bool) -> None:
    settings = get_settings()
    with TestClient(app) as client:
        target = upload(client, "Cleanup fixture")
        if active:
            with SessionLocal() as db:
                job = db.scalars(select(PipelineJob).where(PipelineJob.meeting_id == target)).one()
                job.status = "running"
                db.commit()
        with patch.object(deletion.shutil, "rmtree", side_effect=PermissionError):
            result = client.delete(f"{BASE}/{target}/permanent")
            assert result.status_code == 202 and result.json()["cleanup_pending"]
        assert client.get(f"{BASE}/{target}").status_code == 404
        if active:
            (settings.runs_dir / target).mkdir()
            (settings.runs_dir / target / "last-chunk.json").write_text("{}")
        stop = threading.Event()

        def end_poll() -> None:
            stop.set()

        with patch.object(worker, "claim_job", side_effect=end_poll):
            worker._consume_jobs(stop, settings, worker.PipelineRunner(settings))
        assert not (settings.media_dir / target).exists()
        assert not (settings.runs_dir / target).exists()
        assert client.delete(f"{BASE}/{target}/permanent").status_code == 204


def test_retained_decision_is_reachable_on_second_page_with_tied_dates() -> None:
    from datetime import UTC, datetime

    with TestClient(app) as client:
        source = upload(client, "Retained")
        other = upload(client, "Active")
        with SessionLocal.begin() as session:
            session.add_all(
                Decision(
                    id=f"item-{i:03d}",
                    meeting_id=source if i == 300 else other,
                    created_at=datetime(2026, 1, 1, tzinfo=UTC),
                    statement=f"Retained pagination example {i}",
                    review_status="confirmed",
                )
                for i in reversed(range(301))
            )
        client.delete(f"{BASE}/{source}/permanent").raise_for_status()
        url = "/api/v1/decisions"
        filters = {"query": "Retained pagination example"}
        first = client.get(url, params=filters).json()
        assert [row["id"] for row in first] == [f"item-{i:03d}" for i in range(300)]
        (last,) = client.get(url, params={**filters, "offset": 300}).json()
        assert last["meeting_id"] is None and last["id"] == "item-300"
        assert client.get(url, params={"limit": 301}).status_code == 422
