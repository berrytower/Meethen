"""Synthetic subscription boundary for the disposable meeting-minutes journey."""

from __future__ import annotations

import asyncio
import json
import socket
from collections.abc import Iterator
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from typing import cast
from unittest.mock import patch

from fastapi import FastAPI
from meethen.ai import responses
from meethen.ai.agents import minutes
from meethen.config import get_settings
from meethen.db import SessionLocal
from meethen.draft_assistant import Assistant, router
from meethen.models import Meeting, TranscriptSegment
from meethen.processing_worker import serve
from meethen.subscription import AccountState, AnalysisModel, Authorization, ChatGPTAccount
from meethen.web_shell import SPAStaticFiles

GRANT = Authorization("organize-qa", "one", "synthesized.account+minutes@example.invalid")
MODEL = AnalysisModel(id="qa-only", name="本機測試回覆", is_default=True)


class SyntheticAccount:
    def authorization(self) -> Authorization:
        return GRANT

    def status(self) -> AccountState:
        return AccountState(status="connected", account_id=GRANT.account_id, email=GRANT.email)

    def catalog(self) -> tuple[str, list[AnalysisModel]]:
        return GRANT.account_id, [MODEL]

    def bearer(self, expected: str) -> tuple[str, str]:
        assert expected == GRANT.account_id
        return expected, "fixture"


async def answer(
    token: str, model: str, language: str, sources: list[minutes.Source]
) -> minutes.Content:
    # The other 97 passages, other meetings and handwritten note must stay out.
    assert (token, model, language) == ("fixture", MODEL.id, "zh-TW")
    assert [s.number for s in sources] in ([41, 42], [1, 2])
    assert [s.text.removeprefix("【待確認】") for s in sources] == [
        "全店都可以嗎？",
        "只同意兩店試辦，晚間結果待補。",
    ]
    question, reply = sources
    return minutes.Content.model_validate(
        {
            "summary": {"text": "僅兩店試辦，待補晚間結果。", "citations": [question.id, reply.id]},
            "highlights": [{"text": "詢問是否適用全店。", "citations": [question.id]}],
            "decisions": [{"text": "僅同意兩店試辦。", "citations": [reply.id]}],
            "actions": [{"text": "補上晚間結果。", "citations": [reply.id]}],
            "questions": [{"text": "晚間結果何時提供？", "citations": [reply.id]}],
        }
    )


async def check_transcript(
    token: str, model: str, *, emit: responses.dialogue.Emit, **options: object
) -> dict[str, str]:
    assert (token, model) == ("fixture", MODEL.id)
    promo = "歡迎按讚訂閱測試頻道"
    if promo in json.dumps(options["messages"], ensure_ascii=False):
        return {
            "role": "assistant",
            "content": json.dumps(
                {
                    "findings": [],
                    "hides": [
                        {
                            "number": n,
                            "quote": promo,
                            "reason": "與前後文無關的重複口播",
                            "replacement": "",
                            "hide": True,
                        }
                        for n in (1, 3)
                    ],
                }
            ),
        }
    await emit('{"findings":[')
    await asyncio.sleep(2.6)
    return {
        "role": "assistant",
        "content": json.dumps(
            {
                "findings": [
                    {"number": 2, "quote": "只同意", "reason": "核對決議", "replacement": "不同意"},
                    {"number": 2, "quote": "兩店", "reason": "核對店數", "replacement": "三店"},
                ]
            }
        ),
    }


@contextmanager
def install(app: FastAPI, bundle: Path, port: int) -> Iterator[None]:
    settings = get_settings()
    if not settings.text_only or settings.port != port:
        raise RuntimeError("Expected the disposable text workspace")
    app.routes[:] = [r for r in app.routes if getattr(r, "name", None) not in {"web", "root"}]
    # Never construct a real account or open a credential store during this exercise.
    account = cast(ChatGPTAccount, SyntheticAccount())
    app.state.drafts = Assistant(port, account, settings.draft_prompt_version)
    app.include_router(router)
    original = app.router.lifespan_context

    @asynccontextmanager
    async def lifecycle(app: FastAPI):
        async with original(app):
            task = asyncio.create_task(serve(app.state.drafts, None))
            try:
                yield
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    app.router.lifespan_context = lifecycle
    web = SPAStaticFiles(directory=bundle, html=True)
    web.drafts_enabled = True
    app.mount("/", web, name="web")

    # Windows asyncio creates a loopback socket pair for its event loop.
    connect = socket.socket.connect

    def loopback(sock: socket.socket, address: object) -> None:
        if not isinstance(address, tuple) or address[0] not in ("127.0.0.1", "::1"):
            raise AssertionError("External connections are disabled in meeting QA")
        connect(sock, address)

    with (
        patch.object(socket.socket, "connect", loopback),
        patch("meethen.web_shell.executables", return_value=[Path("synthetic")]),
        patch("meethen.codex_transport.executables", return_value=[]),
        patch.object(minutes, "generate", answer),
        patch.object(responses, "chat", check_transcript),
    ):
        yield


def recordings() -> list[dict[str, object]]:
    # The text API intentionally cannot create recordings or run analysis jobs.
    with SessionLocal.begin() as session:
        if session.query(Meeting).first() is not None:
            raise RuntimeError("Expected an empty disposable store")
        silent = Meeting(title="測試靜音錄音", status="ready", duration_ms=12_000)
        failed = Meeting(
            title="測試分析中斷", status="failed", duration_ms=2_000, summary="中斷前已存的筆記。"
        )
        plain = Meeting(
            title="測試只有逐字稿",
            status="ready",
            duration_ms=2_000,
            analysis_provider="transcript",
        )
        for row in (failed, plain):
            for i, text in enumerate(["全店都可以嗎？", "只同意兩店試辦，晚間結果待補。"]):
                row.segments.append(
                    TranscriptSegment(
                        sequence=i, start_ms=i * 1000, end_ms=(i + 1) * 1000, text=text
                    )
                )
        session.add_all([silent, failed, plain])
        session.flush()
        return [{"id": row.id, "title": row.title} for row in (silent, failed, plain)]
