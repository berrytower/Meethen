from __future__ import annotations

from datetime import UTC, date, datetime
from typing import Annotated, Any, Literal, Self

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    SerializerFunctionWrapHandler,
    StringConstraints,
    computed_field,
    model_serializer,
    model_validator,
)

from .failure_messages import visible_failure

ResponseMode = Literal["none", "minimal", "low", "medium", "high", "xhigh", "max"]
type Mode = Literal["on", "off"] | ResponseMode
type Reasoning = Literal["auto"] | Mode
type TranscriptScript = Literal["original", "zh-TW", "zh-CN"]
type InterfaceLanguage = Literal["zh-TW", "en", "zh-CN"]
type OutputLanguage = Literal["ui", "zh-TW", "en", "ja", "auto", "zh-CN"]


class CodexAudio(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    model: str = Field(min_length=1, max_length=256)
    generation: str = Field(pattern=r"^[a-f0-9]{64}$")


def utc_timestamp(value: datetime) -> datetime:
    # SQLite returns stored UTC timestamps without their offset.
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


UtcTimestamp = Annotated[datetime, AfterValidator(utc_timestamp)]


class ORMModel(BaseModel):
    model_config = ConfigDict(from_attributes=True)


class MeetingCreateResponse(ORMModel):
    id: str
    title: str
    status: str


class MeetingListItem(ORMModel):
    meeting_date: date | None = None
    transcript_count: int | None = None
    minutes_revision: int | None = None
    media_available: bool
    id: str
    title: str
    status: str
    language: str
    speaker_mode: str
    duration_ms: int | None
    created_at: UtcTimestamp
    updated_at: UtcTimestamp
    summary: str | None


class SpeakerOut(ORMModel):
    id: str
    label: str
    display_name: str | None
    source: str
    unidentified: bool = False


class LocatedPassage(ORMModel):
    start_ms: int | None
    locator: str | None = None
    source_url: str | None = None
    attribution: str | None = None

    @model_validator(mode="after")
    def apply_locator(self) -> Self:
        if self.locator:
            self.start_ms = None
        return self

    @model_serializer(mode="wrap")
    def serialize_position(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        values: dict[str, Any] = handler(self)
        for key in ("locator", "source_url", "attribution", "meeting_date", "reference"):
            if values.get(key) is None:
                values.pop(key, None)
        return values


class TranscriptSegmentOut(LocatedPassage):
    id: str
    sequence: int
    end_ms: int | None
    text: str
    avg_logprob: float | None
    overlap: bool
    speaker: SpeakerOut | None

    @model_validator(mode="after")
    def apply_written_end(self) -> Self:
        if self.locator:
            self.end_ms = None
        return self


class TranscriptSearchHit(LocatedPassage):
    id: str
    meeting_id: str
    meeting_title: str
    meeting_created_at: UtcTimestamp
    meeting_date: date | None = None
    speaker: str | None
    text: str


class SearchReference(BaseModel):
    minutes: str | None = None
    keyword: str | None = None
    pending: bool = False
    changed: bool = False


class SearchResultHit(TranscriptSearchHit):
    reference: SearchReference | None = None


class TranscriptSearchPage(BaseModel):
    items: list[SearchResultHit]
    has_more: bool


class SectionOut(ORMModel):
    id: str
    title: str
    start_ms: int
    end_ms: int
    presenter: str | None


class KeywordOut(ORMModel):
    id: str
    meeting_id: str
    label: str
    review_status: str
    evidence_segment_ids: list[str]
    source: str


class DecisionOut(ORMModel):
    id: str
    meeting_id: str | None
    statement: str
    rationale: str | None
    review_status: str
    lifecycle_status: str
    supersedes_decision_id: str | None
    evidence_segment_ids: list[str]
    created_at: UtcTimestamp
    updated_at: UtcTimestamp


class ActionFollowupOut(ORMModel):
    report_id: str
    body: str
    created_at: UtcTimestamp


class ActionItemOut(ORMModel):
    id: str
    meeting_id: str | None
    case_id: str | None = None
    task: str
    assignee: str | None
    due_date: date | None
    review_status: str
    workflow_status: str
    followup: ActionFollowupOut | None = None
    source_pending: bool = False
    evidence_segment_ids: list[str]
    created_at: UtcTimestamp
    updated_at: UtcTimestamp


class RevisionSource(LocatedPassage):
    segment_id: str
    meeting_id: str
    meeting_title: str
    meeting_created_at: UtcTimestamp
    meeting_date: date | None = None
    speaker: str | None
    end_ms: int | None
    text: str

    @model_validator(mode="after")
    def apply_written_end(self) -> Self:
        if self.locator:
            self.end_ms = None
        return self


class ActionItemRevisionOut(ORMModel):
    id: str
    action: str
    created_at: UtcTimestamp
    before: dict[str, str | None]
    after: dict[str, str | None]
    sources: list[RevisionSource] = Field(default_factory=list)
    report_id: str | None = None
    report_body: str | None = None

    @computed_field
    def source_missing(self) -> bool:
        return self.action in {"amend", "create"} and not self.sources


class WrittenRecordOut(ORMModel):
    attribution: str | None = None
    kind: Literal["minutes", "transcript"]
    source_url: str | None
    meeting_date: date | None
    imported_at: UtcTimestamp


class CaptionRecordOut(ORMModel):
    filename: str
    source_url: str | None
    attribution: str | None
    meeting_date: date | None


class MeetingDetail(MeetingListItem):
    caption_record: CaptionRecordOut | None = None
    written_record: WrittenRecordOut | None = None
    analysis_provider: Literal["local", "codex", "transcript"]
    analysis_model: str | None
    transcript_available: bool
    media_filename: str | None
    media_deleted_at: UtcTimestamp | None
    glossary: list[str]
    open_questions: list[dict[str, Any]]
    error_code: str | None
    error_message: str | None
    speakers: list[SpeakerOut]
    sections: list[SectionOut]
    keywords: list[KeywordOut]
    decisions: list[DecisionOut]
    action_items: list[ActionItemOut]

    @model_serializer(mode="wrap")
    def serialize_source(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        values: dict[str, Any] = handler(self)
        values["error_code"], values["error_message"] = visible_failure(
            self.error_code, self.error_message
        )
        if self.caption_record is None:
            values.pop("caption_record", None)
        return values


class MeetingPatch(BaseModel):
    expected_summary: str | None = None
    title: str | None = Field(default=None, min_length=1, max_length=240)
    summary: (
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20_000)]
        | None
    ) = None


class AnalysisPreviewOptions(BaseModel):
    analysis_model: str = Field(min_length=1, max_length=256)


class RetryOptions(BaseModel):
    confirmed_preview: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    analysis_provider: Literal["local", "codex", "transcript"] | None = None
    analysis_model: str | None = Field(default=None, min_length=1, max_length=256)


class ReviewPatch(BaseModel):
    review_status: Literal["draft", "confirmed", "rejected"] | None = None


class DecisionPatch(ReviewPatch):
    statement: str | None = Field(default=None, min_length=1)
    rationale: str | None = None
    lifecycle_status: Literal["active", "superseded"] | None = None
    supersedes_decision_id: str | None = None


class ActionItemPatch(ReviewPatch):
    model_config = ConfigDict(extra="forbid")
    case_id: str | None = Field(default=None, min_length=1, max_length=36)
    task: str | None = Field(default=None, min_length=1)
    assignee: str | None = None
    due_date: date | None = None
    workflow_status: Literal["open", "in_progress", "done", "cancelled"] | None = None


class KeywordPatch(ReviewPatch):
    label: str | None = Field(default=None, min_length=1, max_length=160)


class EvidenceEntity(BaseModel):
    evidence_segment_ids: list[str] = Field(min_length=1)


class AgentTopic(EvidenceEntity):
    label: str


class AgentKeyword(EvidenceEntity):
    label: str


class AgentDecision(EvidenceEntity):
    statement: str
    rationale: str | None = None


class AgentActionItem(EvidenceEntity):
    task: str
    assignee: str | None = None
    due_date: date | None = None


class AgentOpenQuestion(EvidenceEntity):
    question: str


class AgentAnalysis(BaseModel):
    summary: str
    topics: list[AgentTopic] = Field(default_factory=list)
    keywords: list[AgentKeyword] = Field(default_factory=list)
    decisions: list[AgentDecision] = Field(default_factory=list)
    action_items: list[AgentActionItem] = Field(default_factory=list)
    open_questions: list[AgentOpenQuestion] = Field(default_factory=list)

    @model_validator(mode="after")
    def limit_collections(self) -> AgentAnalysis:
        self.topics = self.topics[:12]
        self.keywords = self.keywords[:20]
        self.decisions = self.decisions[:30]
        self.action_items = self.action_items[:40]
        self.open_questions = self.open_questions[:20]
        return self


class HealthResponse(BaseModel):
    status: str
    version: str
    database: str
    asr_url: str
    agent_url: str
