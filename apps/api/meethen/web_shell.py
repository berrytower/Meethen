"""Static assets and HTML navigation for the personal workspace only."""

from pathlib import Path

from fastapi import Request, Response
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.types import Scope

from .codex_transport import executables
from .config import get_settings


def _prefers_gzip(header: str) -> bool:
    weights: dict[str, float] = {}
    for entry in header.lower().split(","):
        coding, _, quality = entry.strip().partition(";")
        try:
            weight = float(quality.strip().removeprefix("q=")) if quality else 1.0
        except ValueError:
            continue
        if 0 <= weight <= 1:
            weights[coding.strip()] = weight
    gzip_weight = weights.get("gzip", weights.get("*", 0))
    return gzip_weight > 0 and gzip_weight >= weights.get("identity", 0)


class SPAStaticFiles(StaticFiles):
    """Serve browser navigation without masking missing API or asset responses."""

    drafts_enabled = False
    speech_enabled = False
    preferences_enabled = False

    async def get_response(self, path: str, scope: Scope) -> Response:
        request = Request(scope)
        # A stale secondary entry point from a previous build must not run on this origin.
        if path.lower().endswith(".html") and path.lower() != "index.html":
            raise StarletteHTTPException(status_code=404)
        suffix = Path(path).suffix
        if (
            request.method in {"GET", "HEAD"}
            and path.replace("\\", "/").startswith("assets/")
            and suffix in {".js", ".css"}
        ):
            if _prefers_gzip(request.headers.get("accept-encoding", "")):
                try:
                    encoded = await super().get_response(path + ".gz", scope)
                except StarletteHTTPException as error:
                    if error.status_code != 404:
                        raise
                else:
                    if encoded.status_code < 400:
                        encoded.headers["Content-Encoding"] = "gzip"
                        encoded.headers["Content-Type"] = (
                            "text/javascript" if suffix == ".js" else "text/css"
                        )
                        encoded.headers.add_vary_header("Accept-Encoding")
                        return encoded
            asset = await super().get_response(path, scope)
            asset.headers.add_vary_header("Accept-Encoding")
            return asset
        navigation = (
            request.method == "GET"
            and "text/html" in request.headers.get("accept", "")
            and not Path(path).suffix
            and path.replace("\\", "/").split("/")[0] not in {"api", "assets"}
        )
        try:
            response = await super().get_response(path, scope)
        except StarletteHTTPException as error:
            if error.status_code != 404 or not navigation:
                raise
            response = await super().get_response("index.html", scope)
        if response.status_code == 404 and navigation:
            response = await super().get_response("index.html", scope)
        if not isinstance(response, FileResponse) or self.directory is None:
            return response
        asset_path = Path(response.path)
        if asset_path.suffix.lower() != ".html":
            return response
        # StaticFiles(html=True) can resolve a directory to a nested index.html.
        if asset_path.resolve() != (Path(self.directory) / "index.html").resolve():
            raise StarletteHTTPException(status_code=404)
        if get_settings().text_only:
            html = asset_path.read_text(encoding="utf-8")
            marker = '<meta name="meethen-mode" content="text">'
            headers = {"Cache-Control": "no-store"}
            if self.preferences_enabled:
                marker += '<meta name="meethen-preferences" content="1">'
                headers["Content-Security-Policy"] = "frame-ancestors 'none'"
            if self.speech_enabled:
                marker += '<meta name="meethen-speech" content="local">'
                headers["Content-Security-Policy"] = "frame-ancestors 'none'"
            if self.drafts_enabled:
                if executables():
                    marker += '<meta name="meethen-codex-audio" content="installed">'
                marker += '<meta name="meethen-drafts" content="subscription">'
                headers["Content-Security-Policy"] = "frame-ancestors 'none'"
            return HTMLResponse(html.replace("<head>", "<head>" + marker, 1), headers=headers)
        return response
