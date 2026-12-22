"""Normalize meeting inputs and verify references independently of model transport."""

from typing import Any

from ..schemas import AgentAnalysis


def compact_segment(segment: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": segment["id"],
        "sequence": segment["sequence"],
        "speaker": segment.get("speaker", "未辨識講者"),
        "start_ms": segment["start_ms"],
        "end_ms": segment["end_ms"],
        "text": segment["text"],
    }


def validate_agent_evidence(analysis: AgentAnalysis, valid_ids: set[str]) -> AgentAnalysis:
    def supported(items: list[Any]) -> list[Any]:
        return [
            item
            for item in items
            if item.evidence_segment_ids
            and all(segment_id in valid_ids for segment_id in item.evidence_segment_ids)
        ]

    analysis.topics = supported(analysis.topics)
    analysis.keywords = supported(analysis.keywords)
    analysis.decisions = supported(analysis.decisions)
    analysis.action_items = supported(analysis.action_items)
    analysis.open_questions = supported(analysis.open_questions)
    return analysis
