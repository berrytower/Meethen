from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from . import analysis_cache
from .ai.agents.meeting import SubscriptionMeetingAgent
from .analysis_preview import agent_segments, check_consent
from .config import Settings
from .db import SessionLocal, begin_write
from .diarization import diarize_media
from .evidence import (
    CHUNK_SECONDS,
    OVERLAP_SECONDS,
    align_segments_to_speakers,
    audio_chunk_config,
    build_qc_report,
    config_hash,
    finalize_transcript,
    parse_teams_transcript,
    prepare_audio_chunks,
    read_jsonl,
    render_transcript_outputs,
    sha256_file,
    transcript_profile,
    write_json_atomic,
    write_jsonl_atomic,
)
from .inference import VLLMASRClient, VLLMMeetingAgent
from .local_storage import check_meeting_id, local_path, media_file
from .models import (
    ActionItem,
    Decision,
    EntityRevision,
    Keyword,
    Meeting,
    MeetingSection,
    MeetingStatus,
    PendingMeetingCleanup,
    PipelineJob,
)
from .schemas import AgentAnalysis
from .transcript_store import stage_transcript


def now_iso() -> str:
    return datetime.now(UTC).isoformat()


class MeetingDeleted(Exception):
    """The user deleted this meeting while the worker was processing it."""


def _check_deletion(session: Session, meeting_id: str) -> None:
    if session.get(PendingMeetingCleanup, meeting_id) is not None:
        raise MeetingDeleted


def _section_rows(meeting: Meeting) -> list[dict[str, Any]]:
    return [
        {"id": s.id, "title": s.title, "start_ms": s.start_ms, "end_ms": s.end_ms}
        for s in meeting.sections
    ]


class PipelineRunner:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.asr = VLLMASRClient(settings)
        self.agent = VLLMMeetingAgent(settings)

    def run(self, meeting_id: str, job_id: str) -> None:
        with SessionLocal() as session:
            meeting = session.get(Meeting, meeting_id)
            job = session.get(PipelineJob, job_id)
            if meeting is None:
                raise MeetingDeleted
            if job is None or job.meeting_id != meeting_id:
                raise ValueError("meeting or pipeline job no longer exists")
            if job.status not in {"queued", "running"}:
                return
            check_meeting_id(meeting.id)
            run_dir = local_path(self.settings.runs_dir / meeting.id)
            run_dir.mkdir(parents=True, exist_ok=True)
            manifest_path = run_dir / "manifest.json"
            manifest = self._load_or_create_manifest(meeting, manifest_path)

            if not meeting.transcript_available:
                if meeting.analysis_provider == "codex":
                    raise RuntimeError("請先只轉錄。完成後在會議頁預覽並確認送往 OpenAI 的內容。")
                if not meeting.media_path:
                    raise ValueError("meeting media has been deleted")
                self._prepare_transcript(session, meeting, job, run_dir, manifest)
            if meeting.analysis_provider == "transcript":
                self._finish(session, meeting, job)
                return
            self._set_stage(session, meeting, job, MeetingStatus.ANALYZING.value, 0.76)
            segment_rows = agent_segments(session, meeting.id)
            section_rows = _section_rows(meeting)
            provider = meeting.analysis_provider
            analysis_path = run_dir / "analysis" / f"{job.id}.json"
            cached = analysis_path.exists()
            if not cached and provider == "codex":
                check_consent(meeting, job, segment_rows)
            digest = analysis_cache.fingerprint(
                meeting, job, self.settings, segment_rows, section_rows
            )
            if cached:
                analysis = analysis_cache.load(analysis_path, digest, segment_rows)
            else:
                agent = (
                    SubscriptionMeetingAgent(
                        self.settings, meeting.analysis_model, job.subscription_client
                    )
                    if provider == "codex"
                    else self.agent
                )
                _check_deletion(session, meeting_id)
                analysis = agent.analyze(segment_rows, section_rows)
                analysis_cache.validate_references(analysis, segment_rows)

            # The model may have taken minutes. Re-open a fresh snapshot and
            # hold the writer lock through verification and publication only.
            session.rollback()
            begin_write(session)
            _check_deletion(session, meeting_id)
            if session.get(Meeting, meeting_id) is None:
                raise MeetingDeleted
            session.refresh(meeting)
            session.refresh(job)
            if job.status not in {"queued", "running"}:
                return
            if digest != analysis_cache.fingerprint(
                meeting,
                job,
                self.settings,
                agent_segments(session, meeting_id),
                _section_rows(meeting),
            ):
                raise analysis_cache.AnalysisChanged
            if not cached:
                analysis_cache.save(analysis_path, digest, analysis)
            model_name = meeting.agent_model_name(self.settings.agent_model)
            manifest["models"]["agent"] = model_name
            manifest["stages"]["analysis"] = {
                "status": "complete",
                "completed_at": now_iso(),
                "provider": provider,
                "model": model_name,
            }
            write_json_atomic(
                run_dir / "analysis" / "meeting-record.json", analysis.model_dump(mode="json")
            )
            write_json_atomic(manifest_path, manifest)

            self._persist_analysis(session, meeting, analysis, segment_rows)
            self._finish(session, meeting, job)

    def _finish(self, session: Session, meeting: Meeting, job: PipelineJob) -> None:
        meeting.status = MeetingStatus.READY.value
        job.status = "complete"
        job.stage = "complete"
        job.progress = 1.0
        job.finished_at = datetime.now(UTC)
        session.commit()

    def _prepare_transcript(
        self,
        session: Session,
        meeting: Meeting,
        job: PipelineJob,
        run_dir: Path,
        manifest: dict[str, Any],
    ) -> None:
        manifest_path = run_dir / "manifest.json"
        self._set_stage(session, meeting, job, MeetingStatus.TRANSCRIBING.value, 0.08)
        raw_path = run_dir / "raw" / "whisper.jsonl"
        if raw_path.exists():
            raw_records = read_jsonl(raw_path)
            raw_segments = [row for row in raw_records if row.get("event") == "segment"]
            duration = float(raw_records[0].get("duration", 0)) if raw_records else 0.0
        else:
            raw_segments, duration = self._transcribe(meeting, run_dir, manifest, session)
            write_jsonl_atomic(
                raw_path,
                [
                    {
                        "event": "metadata",
                        "model": self.settings.asr_model,
                        "duration": duration,
                        "chunk_seconds": CHUNK_SECONDS,
                        "overlap_seconds": OVERLAP_SECONDS,
                    },
                    *raw_segments,
                ],
            )
        if manifest["stages"].get("asr", {}).get("status") != "complete":
            manifest["stages"].setdefault("asr", {}).update(
                {
                    "status": "complete",
                    "completed_at": now_iso(),
                    "path": str(raw_path),
                }
            )
            write_json_atomic(manifest_path, manifest)

        self._set_stage(session, meeting, job, MeetingStatus.ALIGNING.value, 0.58)
        speaker_path = run_dir / "raw" / "speaker_hints.jsonl"
        aligned_path = run_dir / "aligned" / "utterances.jsonl"
        if aligned_path.exists():
            aligned = read_jsonl(aligned_path)
        else:
            speaker_turns = self._speaker_turns(meeting, duration)
            write_jsonl_atomic(speaker_path, speaker_turns)
            aligned = align_segments_to_speakers(raw_segments, speaker_turns)
            write_jsonl_atomic(aligned_path, aligned)
        if manifest["stages"].get("alignment", {}).get("status") != "complete":
            write_json_atomic(run_dir / "qc" / "report.json", build_qc_report(aligned))
            manifest["stages"]["alignment"] = {
                "status": "complete",
                "completed_at": now_iso(),
                "speaker_method": meeting.speaker_mode,
                "path": str(aligned_path),
            }
        # Rebuild derived outputs even when resuming an older alignment checkpoint.
        # Committed transcripts skip this entire stage on analysis-only retries.
        script = (job.speech_config or {}).get("transcript_script")
        final = finalize_transcript(aligned, meeting.language, script)
        write_jsonl_atomic(run_dir / "final" / "utterances.jsonl", final)
        render_transcript_outputs(run_dir, meeting.title, final)
        manifest["config"]["chinese_transcript_profile"] = transcript_profile(script)
        write_json_atomic(manifest_path, manifest)
        self._persist_transcript(session, meeting, final, duration)

    def _load_or_create_manifest(self, meeting: Meeting, path: Path) -> dict[str, Any]:
        if path.exists():
            manifest: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
            if manifest["source"]["sha256"] != meeting.media_sha256:
                raise ValueError("source media changed; a new meeting run is required")
            return manifest
        manifest = {
            "schema_version": 1,
            "created_at": now_iso(),
            "source": {
                "filename": meeting.media_filename,
                "sha256": meeting.media_sha256,
            },
            "models": {
                "asr": self.settings.asr_model,
                "agent": meeting.agent_model_name(self.settings.agent_model),
            },
            "config": {
                "language": meeting.language,
                "speaker_mode": meeting.speaker_mode,
                "glossary": meeting.glossary,
                "chunk_seconds": CHUNK_SECONDS,
                "overlap_seconds": OVERLAP_SECONDS,
            },
            "stages": {},
        }
        write_json_atomic(path, manifest)
        write_json_atomic(
            path.parent / "glossary.json",
            {"schema_version": 1, "confirmed_terms": meeting.glossary},
        )
        return manifest

    def _transcribe(
        self,
        meeting: Meeting,
        run_dir: Path,
        manifest: dict[str, Any],
        session: Session | None = None,
    ) -> tuple[list[dict[str, Any]], float]:
        media_path = media_file(self.settings.data_dir, meeting.id, meeting.media_path or "")
        source_hash = sha256_file(media_path)
        if source_hash != meeting.media_sha256:
            raise ValueError("source media changed; a new meeting run is required")
        audio_config = audio_chunk_config(source_hash, CHUNK_SECONDS, OVERLAP_SECONDS)
        audio_hash = config_hash(audio_config)
        asr_config = {
            **audio_config,
            "asr_model": self.settings.asr_model,
            "language": meeting.language,
            "glossary": list(meeting.glossary),
        }
        asr_hash = config_hash(asr_config)
        response_dir = run_dir / "raw" / "chunks" / asr_hash
        manifest_path = run_dir / "manifest.json"
        manifest["config"].update(
            {
                **{
                    key: value
                    for key, value in audio_config.items()
                    if key not in {"schema_version", "media_sha256"}
                },
                "language": meeting.language,
                "glossary": list(meeting.glossary),
            }
        )
        manifest["models"]["asr"] = self.settings.asr_model
        manifest["audio"] = {
            "config_hash": audio_hash,
            "chunk_dir": str(run_dir / "raw" / "audio_chunks" / audio_hash),
        }
        manifest["stages"]["asr"] = {
            "status": "running",
            "started_at": now_iso(),
            "config_hash": asr_hash,
            "audio_config_hash": audio_hash,
            "cache_dir": str(response_dir),
        }
        # A retry that needs ASR records the active geometry before decoding or calling a service.
        # Completed whisper.jsonl runs never enter this method, so their original provenance stays.
        write_json_atomic(manifest_path, manifest)
        chunks, duration = prepare_audio_chunks(
            media_path, run_dir / "raw" / "audio_chunks", CHUNK_SECONDS, OVERLAP_SECONDS
        )
        manifest["audio"].update({"duration": duration, "chunk_count": len(chunks)})
        write_json_atomic(manifest_path, manifest)
        normalized: list[dict[str, Any]] = []
        response_dir.mkdir(parents=True, exist_ok=True)
        for chunk in chunks:
            if session is not None:
                _check_deletion(session, meeting.id)
            cache_path = response_dir / f"chunk-{int(chunk['index']):04d}.json"
            if cache_path.exists():
                payload = json.loads(cache_path.read_text(encoding="utf-8"))
            else:
                payload = self.asr.transcribe(
                    Path(chunk["path"]), meeting.language, list(meeting.glossary)
                )
                write_json_atomic(cache_path, payload)
            offset = float(chunk["start"])
            accept_start = float(chunk["accept_start"])
            words = payload.get("words") or []
            for segment in payload.get("segments") or []:
                start = offset + float(segment.get("start", 0))
                end = offset + float(segment.get("end", 0))
                if end <= accept_start:
                    continue
                normalized.append(
                    {
                        "event": "segment",
                        "start": max(start, accept_start),
                        "end": end,
                        "text": str(segment.get("text", "")).strip(),
                        "language": segment.get("language") or payload.get("language"),
                        "avg_logprob": segment.get("avg_logprob"),
                        "no_speech_prob": segment.get("no_speech_prob"),
                        "timestamp_granularity": "word" if words else "segment",
                        "words": [
                            {
                                **word,
                                "start": offset + float(word["start"]),
                                "end": offset + float(word["end"]),
                            }
                            for word in words
                            if offset + float(word["end"]) > max(accept_start, start)
                            and offset + float(word["start"]) < end
                        ],
                    }
                )
        normalized.sort(key=lambda row: float(row["start"]))
        for index, segment in enumerate(normalized):
            segment["index"] = index
        return normalized, duration

    def _speaker_turns(self, meeting: Meeting, duration: float) -> list[dict[str, Any]]:
        if meeting.speaker_mode == "teams":
            if not meeting.teams_path:
                raise ValueError("Teams speaker mode requires a VTT or DOCX transcript")
            return parse_teams_transcript(
                media_file(self.settings.data_dir, meeting.id, meeting.teams_path, teams=True)
            )
        if meeting.speaker_mode == "pyannote":
            path = media_file(self.settings.data_dir, meeting.id, meeting.media_path or "")
            return diarize_media(path, self.settings)
        return [
            {
                "speaker": "未辨識講者",
                "start": 0.0,
                "end": max(duration, 0.001),
                "source": "none",
            }
        ]

    def _persist_transcript(
        self, session: Session, meeting: Meeting, aligned: list[dict[str, Any]], duration: float
    ) -> None:
        stage_transcript(session, meeting, aligned, duration)
        session.commit()

    def _persist_analysis(
        self,
        session: Session,
        meeting: Meeting,
        analysis: AgentAnalysis,
        segment_rows: list[dict[str, Any]],
    ) -> None:
        # Only untouched drafts can be replaced. Keep IDs used by audit and supersession links.
        for model, entity_type in (
            (Keyword, "keyword"),
            (Decision, "decision"),
            (ActionItem, "action_item"),
        ):
            removable = delete(model).where(
                model.meeting_id == meeting.id,
                model.review_status == "draft",
                ~model.id.in_(
                    select(EntityRevision.entity_id).where(
                        EntityRevision.entity_type == entity_type
                    )
                ),
            )
            if model is Decision:
                removable = removable.where(
                    ~Decision.id.in_(
                        select(Decision.supersedes_decision_id).where(
                            Decision.supersedes_decision_id.is_not(None)
                        )
                    ),
                    Decision.lifecycle_status == "active",
                )
            if model is ActionItem:
                removable = removable.where(ActionItem.workflow_status == "open")
            session.execute(removable.execution_options(synchronize_session=False))
        kept_decisions = {
            (statement, frozenset(refs))
            for statement, refs in session.execute(
                select(Decision.statement, Decision.evidence_segment_ids).where(
                    Decision.meeting_id == meeting.id
                )
            )
        }
        # Recognize the original model wording when the reviewer has corrected the text.
        for before, refs in session.execute(
            select(EntityRevision.before, Decision.evidence_segment_ids)
            .join(Decision, Decision.id == EntityRevision.entity_id)
            .where(Decision.meeting_id == meeting.id, EntityRevision.entity_type == "decision")
        ):
            if "statement" in before:
                kept_decisions.add((before["statement"], frozenset(refs)))
        kept_actions = {
            (task, frozenset(refs))
            for task, refs in session.execute(
                select(ActionItem.task, ActionItem.evidence_segment_ids).where(
                    ActionItem.meeting_id == meeting.id
                )
            )
        }
        # An amendment may change the task's scope. Do not recreate the old
        # wording as a new draft when retrying analysis of the original meeting.
        for before, refs in session.execute(
            select(EntityRevision.before, ActionItem.evidence_segment_ids)
            .join(ActionItem, ActionItem.id == EntityRevision.entity_id)
            .where(ActionItem.meeting_id == meeting.id, EntityRevision.entity_type == "action_item")
        ):
            if "task" in before:
                kept_actions.add((before["task"], frozenset(refs)))
        kept_keywords = set(
            session.scalars(
                select(Keyword.normalized_label).where(Keyword.meeting_id == meeting.id)
            )
        )
        session.execute(delete(MeetingSection).where(MeetingSection.meeting_id == meeting.id))
        previous_summary = session.scalar(
            select(EntityRevision.id)
            .where(
                EntityRevision.entity_id == meeting.id,
                EntityRevision.entity_type == "meeting_summary",
            )
            .limit(1)
        )
        if not previous_summary:
            meeting.summary = analysis.summary
        meeting.open_questions = [item.model_dump(mode="json") for item in analysis.open_questions]
        segment_by_id = {row["id"]: row for row in segment_rows}
        for topic in analysis.topics:
            evidence = [segment_by_id[item] for item in topic.evidence_segment_ids]
            session.add(
                MeetingSection(
                    meeting_id=meeting.id,
                    title=topic.label,
                    start_ms=min(int(row["start_ms"]) for row in evidence),
                    end_ms=max(int(row["end_ms"]) for row in evidence),
                )
            )
        if not analysis.topics and segment_rows:
            session.add(
                MeetingSection(
                    meeting_id=meeting.id,
                    title="完整會議",
                    start_ms=int(segment_rows[0]["start_ms"]),
                    end_ms=int(segment_rows[-1]["end_ms"]),
                )
            )
        for keyword in analysis.keywords:
            if keyword.label.casefold().strip() in kept_keywords:
                continue
            session.add(
                Keyword(
                    meeting_id=meeting.id,
                    label=keyword.label,
                    normalized_label=keyword.label.casefold().strip(),
                    evidence_segment_ids=keyword.evidence_segment_ids,
                )
            )
        for decision in analysis.decisions:
            if (decision.statement, frozenset(decision.evidence_segment_ids)) in kept_decisions:
                continue
            session.add(
                Decision(
                    meeting_id=meeting.id,
                    statement=decision.statement,
                    rationale=decision.rationale,
                    evidence_segment_ids=decision.evidence_segment_ids,
                )
            )
        for action in analysis.action_items:
            if (action.task, frozenset(action.evidence_segment_ids)) in kept_actions:
                continue
            session.add(
                ActionItem(
                    meeting_id=meeting.id,
                    task=action.task,
                    assignee=action.assignee,
                    due_date=action.due_date,
                    evidence_segment_ids=action.evidence_segment_ids,
                )
            )

    def _set_stage(
        self, session: Session, meeting: Meeting, job: PipelineJob, stage: str, progress: float
    ) -> None:
        meeting.status = stage
        meeting.error_code = None
        meeting.error_message = None
        job.stage = stage
        job.progress = progress
        session.commit()
