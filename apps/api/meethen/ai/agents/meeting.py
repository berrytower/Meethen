"""Meeting worker adapter. Validate evidence after a single subscription request."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
from openai import APIError, APIStatusError, AuthenticationError

from ...config import Settings
from ...schemas import AgentAnalysis
from ...subscription import ChatGPTAccount
from .. import responses
from ..evidence import compact_segment, validate_agent_evidence
from ..prompts.meeting import MEETING_INSTRUCTIONS, analysis_schema


class SubscriptionMeetingAgent:
    def __init__(self, settings: Settings, model: str | None, client_id: str | None) -> None:
        self.account = ChatGPTAccount(settings)
        self.model = model
        self.client_id = client_id

    def analyze(
        self, segments: list[dict[str, Any]], sections: list[dict[str, Any]]
    ) -> AgentAnalysis:
        if not self.client_id or not self.model:
            raise RuntimeError("Reconnect ChatGPT and select a model to retry this meeting.")
        passages = json.dumps([compact_segment(row) for row in segments], ensure_ascii=False)
        _, token = self.account.bearer(self.client_id)
        try:
            result = self._request(token, self.model, passages)
        except AuthenticationError:
            raise RuntimeError(
                "OpenAI 未接受這次登入授權，已停止分析。請重新登入並預覽逐字稿，再決定是否送出。"
            ) from None
        except APIStatusError as error:
            raise RuntimeError(
                f"ChatGPT Responses API returned HTTP {error.status_code} (request rejected). Check your connection, model and plan usage."
            ) from None
        except (APIError, httpx.HTTPError):
            raise RuntimeError(
                "Connection to the ChatGPT Responses API was interrupted. Retry analysis."
            ) from None
        return validate_agent_evidence(result, {str(row["id"]) for row in segments})

    @staticmethod
    def _request(token: str, model: str, passages: str) -> AgentAnalysis:
        output = asyncio.run(
            responses.complete(
                token,
                model,
                instructions=MEETING_INSTRUCTIONS,
                data=passages,
                name="meeting_analysis",
                schema=analysis_schema(),
                timeout=600,
            )
        )
        try:
            return AgentAnalysis.model_validate_json(output)
        except ValueError:
            raise RuntimeError("ChatGPT did not return a valid meeting analysis.") from None
