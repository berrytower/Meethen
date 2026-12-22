"""Explicit, read-only checks for external Chat Completions endpoints."""

import asyncio
import json
from typing import Literal

import httpx
from fastapi import HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import Field

from .ai import generation
from .workspace_catalog import registry_lock, resolve_model
from .workspace_preferences import Document, Strict, read


class ModelCheck(Strict):
    generation: str = Field(min_length=1, max_length=128)
    model: str = Field(min_length=1, max_length=111)
    kind: Literal["llm"]
    check: Literal["text", "structured"]
    confirmed: bool


class CheckResult(Strict):
    status: Literal["passed", "unsupported", "incomplete"]
    reason: str = ""


def sample() -> Document:
    return {
        "content": "The fictional Maple Store uses pickup code PINE.",
        "text": "Reply with only the pickup code.",
        "structured": "Return the pickup code as JSON in the field code.",
        "schema": {
            "type": "object",
            "properties": {"code": {"type": "string"}},
            "additionalProperties": False,
            "required": ["code"],
        },
    }


def _resolve(pid: str, check: ModelCheck, secret: bool) -> Document:
    # Refresh can change a model's role without changing the connection version.
    with registry_lock:
        provider = read("providers").get(pid)
        if not provider or provider["generation"] != check.generation:
            raise HTTPException(409, "provider_changed")
        if provider["source"] not in ("compatible", "vllm"):
            raise HTTPException(422, "unsupported_provider")
        return resolve_model(pid + ":" + check.model, check.kind, secret=secret)


def _failure(code: int) -> CheckResult:
    if code in (400, 405, 415, 422, 501):
        return CheckResult(status="unsupported", reason="format")
    reason = {
        401: "authorization",
        403: "authorization",
        404: "model",
        408: "timeout",
        429: "limit",
        504: "timeout",
    }.get(code, "connection")
    return CheckResult(status="incomplete", reason=reason)


async def _run(target: generation.Target, check: ModelCheck) -> CheckResult:
    structured = check.check == "structured"
    example = sample()
    size = 0

    async def count(chunk: str) -> None:
        nonlocal size
        size += len(chunk)
        if size > 1024:
            raise ValueError("Unexpected response size")

    try:
        async with asyncio.timeout(30):
            reply = await generation.stream(
                target,
                check.model,
                example[check.check],
                [{"role": "user", "content": example["content"]}],
                [],
                count,
                timeout=20,
                name="pickup" if structured else None,
                schema=example["schema"] if structured else None,
            )
    except httpx.HTTPStatusError as exc:
        return _failure(exc.response.status_code)
    except (TimeoutError, httpx.TimeoutException):
        return CheckResult(status="incomplete", reason="timeout")
    except httpx.HTTPError:
        return CheckResult(status="incomplete", reason="connection")
    except (ValueError, RecursionError):
        return CheckResult(status="incomplete", reason="stream")

    answer = reply["content"].strip()
    if structured:
        try:
            value = json.loads(answer)
        except (ValueError, RecursionError):
            value = None
        if (
            not isinstance(value, dict)
            or set(value) != {"code"}
            or not isinstance(value["code"], str)
        ):
            return CheckResult(status="unsupported", reason="format")
        answer = value["code"]
    if answer != "PINE":
        return CheckResult(status="incomplete", reason="answer")
    return CheckResult(status="passed")


async def check_model(pid: str, check: ModelCheck) -> CheckResult:
    if not check.confirmed:
        raise HTTPException(422, "confirmation_required")
    model = await run_in_threadpool(_resolve, pid, check, True)
    target = generation.Target(model["source"], model["url"], model["key"], "", None)
    result = await _run(target, check)
    await run_in_threadpool(_resolve, pid, check, False)
    return result
