"""Loopback UI routes for the installation's ChatGPT subscription."""

from __future__ import annotations

import logging
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from .ai import profile
from .subscription import AccountState, AnalysisModel, ChatGPTAccount
from .workspace_access import require_workspace_origin
from .workspace_preferences import subscription_model

router = APIRouter(tags=["ChatGPT"])
PREFIX = "/api/v1/system/chatgpt"


class CallbackLogFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple) and len(record.args) == 5:
            client, method, path, version, status = record.args
            if isinstance(path, str) and path.split("?", 1)[0] == "/auth/callback":
                record.args = (client, method, "/auth/callback", version, status)
        return True


def installation_account(request: Request) -> ChatGPTAccount:
    account: ChatGPTAccount = request.app.state.chatgpt_account
    drafts = getattr(request.app.state, "drafts", None)
    if drafts is not None:
        require_workspace_origin(
            request, drafts.host, callback=request.url.path == "/auth/callback"
        )
        return account
    origin = request.headers.get("origin")
    if request.url.hostname not in {"localhost", "127.0.0.1", "::1"} or (
        origin
        and origin
        not in {str(request.base_url).rstrip("/"), "http://localhost:5173", "http://127.0.0.1:5173"}
    ):
        raise HTTPException(403, "Open this account from the local Meethen interface.")
    return account


def local_account(request: Request, response: Response) -> ChatGPTAccount:
    if request.headers.getlist("x-meethen-account") != ["1"]:
        raise HTTPException(403, "Use the local Meethen account interface.")
    response.headers["Cache-Control"] = "no-store"
    return installation_account(request)


async def validate_analysis_model(
    request: Request, provider: str, model: str | None
) -> tuple[str | None, str | None]:
    if provider != "codex":  # Existing meetings and API clients use this stored provider ID.
        if model is not None:
            raise HTTPException(422, "Choose a ChatGPT model only for subscription analysis.")
        return None, None
    client, models = await run_in_threadpool(installation_account(request).catalog)
    if not models or (model is not None and all(item.id != model for item in models)):
        raise HTTPException(422, "This ChatGPT model is unavailable. Choose another model.")
    return client, model or models[0].id


class WorkspaceAccount(AccountState):
    preferred_model: str | None = None


@router.get(PREFIX)
def account_status(
    request: Request, account: ChatGPTAccount = Depends(local_account)
) -> WorkspaceAccount:
    state = account.status()
    selected = None
    if (
        state.account_id
        and state.status == "connected"
        and getattr(request.app.state, "drafts", None)
    ):
        selected = subscription_model(state.account_id)
    return WorkspaceAccount(**state.model_dump(), preferred_model=selected)


class ChatModel(AnalysisModel):
    context: int
    tools: bool
    parallel: bool
    thinking: list[str]


@router.get(PREFIX + "/models")
def account_models(account: ChatGPTAccount = Depends(local_account)) -> list[ChatModel]:
    try:
        return [
            ChatModel(
                **item.model_dump(),
                **profile.resolve("subscription", item.id, item.levels).public(),
            )
            for item in account.catalog()[1]
        ]
    except ValueError:
        raise HTTPException(503, "invalid_model_profile") from None


class LoginOptions(BaseModel):
    profile: str | None = None


@router.post(PREFIX + "/{action}")
def change_account(
    action: Literal["login", "cancel", "logout"],
    options: LoginOptions | None = None,
    account: ChatGPTAccount = Depends(local_account),
) -> AccountState:
    if action == "login":
        return account.login(options.profile if options else None)
    return account.logout() if action == "logout" else account.cancel()


@router.get(PREFIX + "/authorize")
def authorize(account: ChatGPTAccount = Depends(installation_account)) -> RedirectResponse:
    return RedirectResponse(
        account.authorization_url(),
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
    )


@router.get("/auth/callback", include_in_schema=False)
def oauth_callback(
    request: Request, account: ChatGPTAccount = Depends(installation_account)
) -> RedirectResponse:
    args = request.query_params
    account.callback(
        args.get("state", ""),
        args.get("code", ""),
        args.get("client_id", ""),
        args.get("error", ""),
    )
    return RedirectResponse(
        "/system",
        status_code=303,
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
    )
