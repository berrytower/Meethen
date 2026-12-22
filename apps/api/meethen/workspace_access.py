"""Restrictions for the loopback-only text workspace and its account UI."""

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse


def require_workspace_origin(request: Request, host: str, *, callback: bool = False) -> None:
    headers = request.headers
    if (
        request.client is None
        or request.client.host != "127.0.0.1"
        or headers.getlist("host") != [host]
    ):
        raise HTTPException(403, "local_confirmation_required")
    # The provider returns via a top-level navigation. The callback validates
    # redirect, state, PKCE, ID token signature, audience and nonce separately.
    if callback and request.method == "GET":
        if headers.get("sec-fetch-mode", "navigate") != "navigate":
            raise HTTPException(403, "local_confirmation_required")
        return
    origins = headers.getlist("origin")
    if (origins != ["http://" + host] and (origins or request.method != "GET")) or (
        headers.getlist("sec-fetch-site") not in ([], ["same-origin"], ["none"])
    ):
        raise HTTPException(403, "local_confirmation_required")


def text_only_response(request: Request) -> JSONResponse | None:
    """Subscription access does not enable recording, analysis or local model probes."""
    route = request.scope["path"].rstrip("/")
    if route == "/api/v1/system/models":
        return JSONResponse({"text_only": True}, headers={"Cache-Control": "no-store"})
    if (
        (
            (route.startswith("/api/v1/system/chatgpt") or route == "/auth/callback")
            and getattr(getattr(request.app.state, "drafts", None), "account", None) is None
        )
        or (request.method == "POST" and route == "/api/v1/meetings")
        or (
            route.startswith("/api/v1/meetings/")
            and route.endswith(("/retry", "/analysis-preview"))
        )
    ):
        return JSONResponse({"detail": "text_only"}, status_code=403)
    return None
