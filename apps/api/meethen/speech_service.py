"""Run the workspace transcription queue using the selected catalog model."""

from __future__ import annotations

import threading
import time
from concurrent.futures import CancelledError
from contextlib import closing
from typing import Any

import httpx
import structlog
from fastapi import HTTPException
from pydantic import BaseModel

from . import speech_transport, workspace_catalog
from .config import Settings
from .deletion import finish_file_cleanup, resume_file_cleanup
from .speech_jobs import Claimed, SpeechJobs, SpeechStatus

IDLE_SECONDS = 180


class SpeechState(BaseModel):
    state: str
    device: str | None
    idle_seconds: int
    jobs: list[SpeechStatus]


class EngineStopped(Exception):
    pass


class SpeechService:
    def __init__(self, settings: Settings, port: int) -> None:
        self.settings = settings
        self.jobs = SpeechJobs(settings)
        self.host = f"127.0.0.1:{port}"
        self.state = "off"
        self.current: str | None = None
        self.control = threading.Condition()
        self.thread: threading.Thread | None = None
        self.interrupt = threading.Event()
        self.wanted = False
        self.shutdown_requested = False
        self.last_used = 0.0

    def snapshot(self) -> SpeechState:
        with self.control:
            return SpeechState(
                state=self.state if self.available() else "unavailable",
                device=None,
                idle_seconds=IDLE_SECONDS,
                jobs=self.jobs.status(),
            )

    def available(self) -> bool:
        return workspace_catalog.configured()

    def recover(self) -> None:
        # The workspace lifespan holds the database's worker slot until shutdown.
        self.cleanup()
        self.jobs.recover_requests()
        if any(job.stage != "speech_paused" for job in self.jobs.status()):
            if self.available():
                self.start()
            else:
                self.jobs.fail_pending("model_unavailable")

    def cleanup(self) -> None:
        resume_file_cleanup(self.settings)
        self.jobs.recover_cleanup()

    def start(self) -> None:
        with self.control:
            if self.shutdown_requested or not self.available():
                raise HTTPException(503, "model_unavailable")
            self.wanted = True
            self.last_used = time.monotonic()
            if self.thread is None:
                self.state = "starting"
                self.thread = threading.Thread(
                    target=self.run, daemon=True, name="workspace-speech"
                )
                self.thread.start()
            self.control.notify_all()

    def stop(self, expected: list[str]) -> None:
        with self.control:
            self.jobs.pause(expected)
            self.wanted = False
            self.interrupt.set()
            self.state = "stopping" if self.thread else "off"
            self.control.notify_all()

    def cancel(self, key: str) -> None:
        with self.control:
            self.jobs.cancel(key)
            if self.current == key or (self.state == "starting" and not self.jobs.status()):
                self.wanted = any(job.stage != "speech_paused" for job in self.jobs.status())
                self.state = "stopping"
                self.interrupt.set()
            self.control.notify_all()

    def shutdown(self) -> None:
        with self.control:
            self.wanted = False
            self.shutdown_requested = True
            self.interrupt.set()
            self.control.notify_all()
            thread = self.thread
        if thread:
            # Do not release the workspace slot while a writer can still run.
            thread.join()
        self.cleanup()

    def process(self, task: Claimed) -> None:
        try:
            with workspace_catalog.model_lease(
                task.options.id,
                "speech",
                generation=task.options.generation,
                interrupt=self.interrupt,
            ) as resolved:
                task.options.check(resolved, task.language)
                if self.interrupt.is_set():
                    raise EngineStopped
                self.recognize_audio(task, resolved)
        except EngineStopped:
            raise
        except CancelledError as error:
            raise EngineStopped from error
        except speech_transport.RecordingError as error:
            self.jobs.fail(task, error.reason)
        except HTTPException as error:
            # Manual loading, VRAM limits and launch errors leave the binding intact.
            unavailable = (
                task.options.source == "managed" and error.detail != "speech_model_changed"
            )
            self.jobs.fail(task, "model_unavailable" if unavailable else "speech_model_changed")
        except Exception as error:
            self.jobs.fail(
                task, "storage_error" if isinstance(error, OSError) else "transcription_failed"
            )
            raise EngineStopped from error
        finally:
            try:
                finish_file_cleanup(task.meeting_id, self.settings)
            except OSError:
                # A locked recording must not mark the rest of the queue as model failures.
                structlog.get_logger().warning("meeting.cleanup_pending", code="storage_error")

    def recognize_audio(self, task: Claimed, model: dict[str, Any]) -> None:
        options = task.options
        parts = speech_transport.audio_parts(
            task.path, task.digest, task.samples, self.interrupt, long=options.source == "gemini"
        )
        # Release the recording before cleanup even when a request is interrupted.
        with (
            closing(parts),
            httpx.Client(
                timeout=httpx.Timeout(120, connect=10), trust_env=False, follow_redirects=False
            ) as client,
        ):
            for samples, total in parts:
                if self.interrupt.is_set():
                    raise EngineStopped
                audio = speech_transport.wav(samples)
                # Check credentials, destination and ownership before *each* part.
                options.revalidate(task.language)
                with self.control:
                    if self.interrupt.is_set() or not self.jobs.before_request(task):
                        raise EngineStopped
                phase = "request"
                try:
                    data = speech_transport.request_audio(
                        client, model, options, audio, task.language
                    )
                    if self.interrupt.is_set():
                        raise EngineStopped
                    phase = "parse"
                    rows = speech_transport.passages(data, options, samples, task.samples)
                    phase = "checkpoint"
                    if not self.jobs.chunk(task, task.samples + len(samples), total, rows):
                        raise EngineStopped
                except EngineStopped:
                    raise
                except speech_transport.Rejected:
                    self.jobs.fail(task, "speech_rejected")
                    return
                except Exception as error:
                    # Never log the reply, file, glossary or exception text.
                    structlog.get_logger().warning(
                        "speech.part_failed", phase=phase, error_type=type(error).__name__
                    )
                    reason = "speech_unknown"
                    if options.source == "managed" and not options.remote:
                        if phase == "checkpoint" and isinstance(error, OSError):
                            reason = "storage_error"
                        elif isinstance(error, (ValueError, TypeError, KeyError, OverflowError)):
                            reason = "invalid_response"
                    self.jobs.fail(task, reason)
                    return
        if self.interrupt.is_set():
            raise EngineStopped
        if not task.samples or not task.partial.rows:
            self.jobs.fail(task, "no_audio")
            return
        if self.jobs.finish(task, task.samples):
            workspace_catalog.record_use(options.id)

    def serve(self) -> None:
        self.last_used = time.monotonic()
        while not self.interrupt.is_set():
            with self.control:
                if not self.wanted:
                    return
                task = self.jobs.claim()
                if task is None:
                    self.state = "ready"
                    remaining = self.last_used + IDLE_SECONDS - time.monotonic()
                    if remaining <= 0:
                        self.wanted = False
                        return
                    self.control.wait(timeout=remaining)
                    continue
                self.current = task.id
                self.state = "transcribing"
            try:
                self.process(task)
            finally:
                self.current = None
                self.last_used = time.monotonic()

    def run(self) -> None:
        while True:
            with self.control:
                if not self.wanted:
                    if self.state != "error":
                        self.state = "off"
                    self.thread = None
                    return
                self.state = "starting"
                self.interrupt.clear()
            try:
                self.serve()
            except EngineStopped:
                pass
            except Exception:
                with self.control:
                    if not self.interrupt.is_set():
                        self.wanted = False
                        self.state = "error"
                        self.jobs.fail_pending("model_unavailable")
