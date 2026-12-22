"""Crash recovery through real worker processes, using synthetic audio and fake models."""

import os
import subprocess
import sys
import threading
import wave
from pathlib import Path
from unittest.mock import patch

from meethen import pipeline
from meethen.config import Settings
from meethen.db import SessionLocal, create_schema
from meethen.evidence import sha256_file
from meethen.models import Meeting, PipelineJob, TranscriptSegment
from meethen.schemas import AgentAnalysis
from meethen.worker import run_worker, worker_slot
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session


def test_worker_recovers_after_process_exit(tmp_path: Path) -> None:
    database = f"sqlite:///{tmp_path / 'recovery.db'}"
    env = {**os.environ, "MEETHEN_DATABASE_URL": database, "MEETHEN_DATA_DIR": str(tmp_path)}
    # Run the child worker from the same checkout as the parent test.
    api_root = str(Path(pipeline.__file__).resolve().parents[1])
    env["PYTHONPATH"] = os.pathsep.join(filter(None, (api_root, env.get("PYTHONPATH"))))

    def launch(mode: str) -> int:
        return subprocess.run(
            [sys.executable, __file__, mode], env=env, timeout=45, check=False
        ).returncode

    assert launch("crash") == 19
    assert launch("resume") == 0
    assert (tmp_path / "asr.log").read_text().splitlines() == [
        "audio-0000.wav",
        "audio-0001.wav",
        "audio-0001.wav",
    ]
    engine = create_engine(database)
    with Session(engine) as session:
        job = session.scalars(select(PipelineJob)).one()
        assert (job.status, job.attempts) == ("complete", 2)
        assert len(session.scalars(select(TranscriptSegment)).all()) == 2
    engine.dispose()


def test_only_one_worker_can_own_the_slot(tmp_path: Path) -> None:
    settings = Settings(database_url=f"sqlite:///{tmp_path / 'slot.db'}")
    with worker_slot(settings) as first, worker_slot(settings) as standby:
        assert first and not standby
    with worker_slot(settings) as replacement:
        assert replacement


def run_fixture_worker(mode: str) -> None:
    settings = Settings()
    create_schema()
    stop = threading.Event()
    if mode == "crash":
        mid = "crash-recovery"
        reference = f"media/{mid}/recording.wav"
        media = settings.data_dir / reference
        media.parent.mkdir(parents=True)
        with wave.open(str(media), "wb") as recording:
            recording.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            recording.writeframes(bytes(3 * 16000 * 2))
        with SessionLocal() as session:
            meeting = Meeting(
                id=mid, title="Fixture", media_path=reference, media_sha256=sha256_file(media)
            )
            session.add(meeting)
            session.flush()
            session.add(PipelineJob(meeting_id=meeting.id, config_hash="fixture"))
            session.commit()

    def transcribe(_client, path, _language, _glossary):
        with (settings.data_dir / "asr.log").open("a") as log:
            log.write(path.name + "\n")
        if path.name == "audio-0001.wav" and mode == "crash":
            os._exit(19)  # Deliberately skip finally blocks and database cleanup.
        return {"segments": [{"start": 0, "end": 0.5, "text": "Synthetic speech."}]}

    def analyze(*_args):
        stop.set()
        return AgentAnalysis(summary="Synthetic meeting")

    with (
        patch.object(pipeline, "CHUNK_SECONDS", 2),
        patch.object(pipeline, "OVERLAP_SECONDS", 0),
        patch.object(pipeline.VLLMASRClient, "transcribe", transcribe),
        patch.object(pipeline.VLLMMeetingAgent, "analyze", analyze),
    ):
        run_worker(stop, settings)


if __name__ == "__main__":
    run_fixture_worker(sys.argv[1])
