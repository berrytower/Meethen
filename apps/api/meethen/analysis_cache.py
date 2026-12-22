"""A job can reuse only the result of the exact reviewed inputs and prompt."""

from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict

from .ai.prompts import local_meeting as prompt
from .analysis_preview import consent_hash
from .config import Settings
from .evidence import config_hash, write_json_atomic
from .models import Meeting, PipelineJob
from .schemas import AgentAnalysis


class AnalysisChanged(RuntimeError):
    def __init__(self) -> None:
        super().__init__("Analysis inputs or saved result changed. Review the transcript again.")


class Snapshot(BaseModel):
    model_config = ConfigDict(extra="forbid")
    format: Literal["meethen.analysis.v1"]
    input_digest: str
    output_digest: str
    analysis: AgentAnalysis


def fingerprint(
    meeting: Meeting,
    job: PipelineJob,
    settings: Settings,
    rows: list[dict[str, Any]],
    sections: list[dict[str, Any]],
) -> str:
    if job.meeting_id != meeting.id:
        raise AnalysisChanged
    provider = meeting.analysis_provider
    model = meeting.agent_model_name(settings.agent_model)
    if provider == "codex":
        if not job.subscription_client or not meeting.analysis_model or not rows:
            raise AnalysisChanged
        digest = consent_hash(meeting, job.subscription_client, meeting.analysis_model, rows)
        if job.analysis_consent_sha256 != digest:
            raise AnalysisChanged
    elif provider == "local":
        digest = config_hash(
            {
                "input": rows,
                "sections": sections,
                "instructions": prompt.SYSTEM_PROMPT,
                "preview": prompt.PREVIEW_PROMPT,
                "limit": prompt.PREVIEW_LIMIT,
                "final": prompt.FINAL_PROMPT,
                "tools": prompt.TOOLS,
                "schema": AgentAnalysis.model_json_schema(),
                "rounds": settings.agent_max_rounds,
                "endpoint": settings.agent_base_url,
            }
        )
    else:
        raise AnalysisChanged
    return config_hash(
        {
            "meeting": meeting.id,
            "job": job.id,
            "configuration": job.config_hash,
            "provider": provider,
            "model": model,
            "input": digest,
        }
    )


def validate_references(result: AgentAnalysis, rows: list[dict[str, Any]]) -> None:
    ids = {row["id"] for row in rows}
    for group in (
        result.topics,
        result.keywords,
        result.decisions,
        result.action_items,
        result.open_questions,
    ):
        for claim in group:
            if not claim.evidence_segment_ids or not ids.issuperset(claim.evidence_segment_ids):
                raise AnalysisChanged


def save(path: Path, digest: str, result: AgentAnalysis) -> None:
    data = result.model_dump(mode="json")
    snapshot = Snapshot(
        format="meethen.analysis.v1",
        input_digest=digest,
        output_digest=config_hash(data),
        analysis=result,
    )
    write_json_atomic(path, snapshot.model_dump(mode="json"))


def load(path: Path, digest: str, rows: list[dict[str, Any]]) -> AgentAnalysis:
    try:
        snapshot = Snapshot.model_validate_json(path.read_bytes())
    except (OSError, ValueError):
        # Legacy raw analyses carry no proof of scope. Do not send again to replace them.
        raise AnalysisChanged from None
    if (
        snapshot.input_digest != digest
        or config_hash(snapshot.analysis.model_dump(mode="json")) != snapshot.output_digest
    ):
        raise AnalysisChanged
    validate_references(snapshot.analysis, rows)
    return snapshot.analysis
