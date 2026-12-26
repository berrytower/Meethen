"""User-initiated meeting tasks for the unmodified Claude Code and Antigravity CLIs."""

from __future__ import annotations

import json
import re
import secrets
from dataclasses import dataclass, field
from typing import Any

from . import client_process as process
from .client_process import Check, Client, ClientError, Program

PROVIDERS = {
    "claude_code": ("Claude Code", "Anthropic"),
    "antigravity": ("Google Antigravity", "Google"),
}
# These are Claude Code's built-in selectors. Account access is decided by Claude Code.
_CLAUDE = {"sonnet": "Claude Sonnet", "opus": "Claude Opus", "haiku": "Claude Haiku"}
_EMAIL = re.compile(r"[\w.+%-]+@[\w-]+(?:\.[\w-]+)+")
_GOOGLE_LOGIN = re.compile(
    r"(?:logged in|signed in|authenticated) as:?\s+([a-z0-9.+_-]+@gmail\.com)", re.I | re.ASCII
)
_GEMINI = re.compile(r"(gemini-[a-z0-9][a-z0-9.-]{0,89})(?:[ \t]+(Gemini [a-zA-Z0-9 ().-]{1,90}))?")
_AGY_SETTINGS = json.dumps(
    {
        "toolPermission": "strict",
        "agentMode": "",
        "allowNonWorkspaceAccess": False,
        "modelProvider": "",
        "useG1Credits": False,
        "permissions": {
            "deny": [
                "read_file(*)",
                "write_file(*)",
                "command(*)",
                "unsandboxed(*)",
                "read_url(*)",
                "execute_url(*)",
                "mcp(*)",
            ],
        },
    },
    separators=(",", ":"),
)


def _object(text: str) -> dict[str, Any]:
    try:
        value = json.loads(text)
    except (ValueError, RecursionError):
        raise ClientError() from None
    if not isinstance(value, dict):
        raise ClientError()
    return value


@dataclass(frozen=True)
class Account:
    email: str
    plan: str
    org: str = ""


async def _account(name: Client, program: Program) -> Account:
    if name == "claude_code":
        state = _object(await process.invoke(program, ["auth", "status"]))
        email = state.get("email")
        plan = state.get("subscriptionType")
        if (
            state.get("loggedIn") is not True
            or state.get("authMethod") != "claude.ai"
            or state.get("apiProvider", "firstParty") != "firstParty"
            or state.get("apiKeySource")
            or not isinstance(email, str)
            or not _EMAIL.fullmatch(email)
            or plan not in ("pro", "max", "ultra")
        ):
            raise ClientError("client_login")
        return Account(email, plan, str(state.get("orgId", "")))
    # Personal Google sign-ins only. Never infer an account from a success exit code.
    status = await process.invoke(program, ["login", "--status"])
    active = _GOOGLE_LOGIN.fullmatch(status.strip())
    if not active:
        raise ClientError("client_login")
    return Account(active[1], "personal")


async def _models(name: Client, program: Program) -> dict[str, str]:
    if name == "claude_code":
        return _CLAUDE.copy()
    listing = await process.invoke(program, ["--no-server", "models"])
    # Accept only actual Gemini selectors, never an orchestrator or a third-party model.
    choices = {}
    for line in listing.splitlines():
        row = _GEMINI.fullmatch(line.strip())
        if row and not any(
            word in row[0].lower()
            for word in ("orchestrator", "image", "custom", "audio", "unavailable", "locked")
        ):
            choices[row[1]] = row[2] or row[1]
    if not choices or len(choices) > 100:
        raise ClientError("client_models")
    return choices


@dataclass(frozen=True)
class Connection:
    client: Client
    program: Program
    account: Account
    models: dict[str, str]
    generation: str = field(default_factory=lambda: secrets.token_hex(16))

    @classmethod
    async def connect(cls, name: Client) -> Connection:
        program = Program.find(name)
        account = await _account(name, program)
        models = await _models(name, program)
        return cls(name, program, account, models)

    async def verify(self, model: str, *, catalog: bool = False) -> None:
        if (
            model not in self.models
            or Program.find(self.client) != self.program
            or (catalog and model not in await _models(self.client, self.program))
            or await _account(self.client, self.program) != self.account
        ):
            raise ClientError("subscription_changed")


def _claude_args(model: str, schema: str) -> list[str]:
    return [
        "--safe-mode",
        "--restricted",
        "-p",
        "--no-session-persistence",
        "--disable-slash-commands",
        "--tools",
        "",
        "--strict-mcp-config",
        "--disallowedTools",
        "mcp__*",
        "--permission-prompts",
        "none",
        "--max-turns",
        "3",
        "--model",
        model,
        "--output-format",
        "json",
        "--json-schema",
        schema,
    ]


def _google_args(model: str, schema: str) -> list[str]:
    return [
        "--no-server",
        "--settings",
        _AGY_SETTINGS,
        "--disable-slash-commands",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--model",
        model,
        "--json-schema",
        schema,
    ]


def _result(name: Client, model: str, output: str) -> str:
    if name == "claude_code":
        reply = _object(output)
        if (
            reply.get("type") != "result"
            or reply.get("subtype") != "success"
            or reply.get("is_error") is not False
            or reply.get("permission_denials")
        ):
            raise ClientError()
    else:
        reply = None
        for index, line in enumerate(output.splitlines()):
            event = _object(line)
            kind = event.get("event")
            if reply is not None:
                raise ClientError()
            if not index:
                init = event.get("init")
                if (
                    kind != "init"
                    or not isinstance(init, dict)
                    or init.get("model") != model
                    or init.get("permission_mode") != "strict"
                ):
                    raise ClientError()
            elif kind == "step_update":
                step = event.get("step_update")
                if not isinstance(step, dict) or step.get("step_type") == "tool":
                    raise ClientError()
            elif kind == "result":
                reply = event.get("result")
                if not isinstance(reply, dict):
                    raise ClientError()
            else:
                raise ClientError()
        if not reply or reply.get("status") != "SUCCESS" or reply.get("error"):
            raise ClientError()
    if reply is None or not isinstance(reply.get("structured_output"), dict):
        raise ClientError()
    return json.dumps(reply["structured_output"], ensure_ascii=False)


async def deliver(
    session: Connection, model: str, check: Check, task: str, output_schema: dict[str, Any]
) -> str:
    schema = json.dumps(output_schema, separators=(",", ":"))
    if session.client == "claude_code":
        args = _claude_args(model, schema)
        data = task.encode()
    else:
        args = _google_args(model, schema)
        event = {"event": "user", "message": {"content": task}}
        data = (json.dumps(event, ensure_ascii=False) + "\n").encode()
    await check()
    await session.verify(model, catalog=True)

    async def before_write() -> None:
        # The official process has started but has not received any meeting data yet.
        await session.verify(model)
        await check()

    output = await process.invoke(session.program, args, data=data, check=before_write)
    await session.verify(model)
    await check()
    return _result(session.client, model, output)
