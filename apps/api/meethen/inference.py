from __future__ import annotations

import json
from typing import Any, cast

from openai import OpenAI
from openai.types.chat import ChatCompletionMessageParam, ChatCompletionToolParam

from .ai.evidence import compact_segment, validate_agent_evidence
from .ai.prompts import local_meeting as prompt
from .ai.transcript_tools import ToolRejected
from .ai.transcript_tools import TranscriptTools as TranscriptTools
from .asr import VLLMASRClient as VLLMASRClient
from .asr import VLLMUnavailable
from .config import Settings
from .schemas import AgentAnalysis


class VLLMMeetingAgent:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.client = OpenAI(
            base_url=settings.agent_base_url,
            api_key=settings.local_api_key,
            timeout=180,
            max_retries=0,
        )

    def healthy(self) -> bool:
        try:
            self.client.models.list()
            return True
        except Exception:
            return False

    def analyze(
        self, segments: list[dict[str, Any]], sections: list[dict[str, Any]]
    ) -> AgentAnalysis:
        tools = TranscriptTools(segments, sections)
        preview = [compact_segment(row) for row in segments[: prompt.PREVIEW_LIMIT]]
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": prompt.SYSTEM_PROMPT},
            {
                "role": "user",
                "content": prompt.PREVIEW_PROMPT + json.dumps(preview, ensure_ascii=False),
            },
        ]
        for _ in range(self.settings.agent_max_rounds):
            response = self.client.chat.completions.create(
                model=self.settings.agent_model,
                messages=cast(list[ChatCompletionMessageParam], messages),
                tools=cast(list[ChatCompletionToolParam], prompt.TOOLS),
                tool_choice="auto",
                temperature=0.2,
                extra_body={"chat_template_kwargs": {"enable_thinking": False}},
            )
            message = response.choices[0].message
            messages.append(message.model_dump(exclude_none=True))
            if not message.tool_calls:
                break
            if len(message.tool_calls) > 8:
                raise ToolRejected("Too many tool requests")
            for tool_call in message.tool_calls:
                if tool_call.type != "function":
                    raise ToolRejected("Unsupported tool request")
                result = tools.dispatch(tool_call.function.name, tool_call.function.arguments)
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": tool_call.id,
                        "content": json.dumps(result, ensure_ascii=False),
                    }
                )
        messages.append(
            {
                "role": "user",
                "content": prompt.FINAL_PROMPT,
            }
        )
        schema = AgentAnalysis.model_json_schema()
        final = self.client.chat.completions.create(
            model=self.settings.agent_model,
            messages=cast(list[ChatCompletionMessageParam], messages),
            temperature=0.1,
            response_format={
                "type": "json_schema",
                "json_schema": {"name": "meeting_analysis", "strict": True, "schema": schema},
            },
            extra_body={"chat_template_kwargs": {"enable_thinking": False}},
        )
        content = final.choices[0].message.content
        if not content:
            raise VLLMUnavailable("agent returned an empty structured response")
        try:
            analysis = AgentAnalysis.model_validate_json(content)
        except ValueError:
            raise VLLMUnavailable("Invalid structured analysis") from None
        return validate_agent_evidence(analysis, {str(segment["id"]) for segment in segments})
