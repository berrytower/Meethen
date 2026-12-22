from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, nullcontext
from pathlib import Path

import structlog
import uvicorn
from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest

from . import __version__
from .api import router
from .assistant_api import router as assistant_router
from .case_folders import router as case_folders_router
from .chatgpt_account import CallbackLogFilter
from .chatgpt_account import router as chatgpt_router
from .config import get_settings
from .db import create_schema
from .listening_chapters import router as listening_chapters_router
from .local_review import router as local_review_router
from .people_audio import model_file
from .people_hints import VoiceHints
from .subscription import ChatGPTAccount, SubscriptionError
from .web_shell import SPAStaticFiles
from .worker import run_worker, worker_slot
from .workspace_access import text_only_response
from .workspace_search import router as workspace_search_router

REQUEST_COUNT = Counter(
    "meethen_http_requests_total", "HTTP request count", ["method", "path", "status"]
)
REQUEST_DURATION = Histogram(
    "meethen_http_request_duration_seconds", "HTTP request latency", ["method", "path"]
)


@asynccontextmanager
async def lifespan(application: FastAPI) -> AsyncIterator[None]:
    settings = get_settings()
    speech = getattr(application.state, "speech", None) if settings.text_only else None
    # Only a single owner may resume running jobs or clean up interrupted writers.
    slot = worker_slot(settings) if speech is not None else nullcontext(True)
    with slot as acquired:
        if not acquired:
            raise RuntimeError("已有其他服務使用這個工作台的轉錄佇列，請先關閉該服務。")
        create_schema()
        if settings.text_only:
            drafts = getattr(application.state, "drafts", None)
            account = drafts.account if drafts else None
        else:
            account = ChatGPTAccount(settings)
        log_filter = CallbackLogFilter()
        logging.getLogger("uvicorn.access").addFilter(log_filter)
        application.state.chatgpt_account = account
        stop_event = threading.Event()
        thread: threading.Thread | None = None
        catalog = getattr(application.state, "catalog", None)
        processor = None
        voice = None
        try:
            if speech is not None:
                if catalog is not None:
                    catalog.files.cleanup_incomplete()
                speech.recover()
                if catalog is not None:
                    from .workspace_preload import start_preload

                    start_preload(stop_event)
            if settings.embedded_worker and not settings.text_only:
                thread = threading.Thread(
                    target=run_worker,
                    args=(stop_event, settings),
                    name="meethen-worker",
                    daemon=True,
                )
                thread.start()
            if settings.text_only and drafts and getattr(drafts, "configured", False):
                from .processing_worker import serve

                processor = asyncio.create_task(serve(drafts, speech))
            if settings.text_only and model_file(False):
                voice = VoiceHints()
                application.state.voice_hints = voice
                voice.thread.start()
            yield
        finally:
            if voice:
                del application.state.voice_hints
                voice.close()
            if processor:
                processor.cancel()
                await asyncio.gather(processor, return_exceptions=True)
            stop_event.set()
            if speech is not None:
                speech.shutdown()
            if catalog is not None:
                catalog.close()
            logging.getLogger("uvicorn.access").removeFilter(log_filter)
            if thread and thread.is_alive():
                thread.join(timeout=5)


app = FastAPI(
    title="Meethen API",
    version=__version__,
    description="Evidence-first local meeting intelligence powered by vLLM.",
    lifespan=lifespan,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://127.0.0.1:5173", "http://localhost:5173"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def metrics_middleware(
    request: Request, call_next: Callable[[Request], Awaitable[Response]]
) -> Response:
    started = time.perf_counter()
    if get_settings().text_only:
        blocked = text_only_response(request)
        if blocked is not None:
            return blocked
    response = await call_next(request)
    path = getattr(request.scope.get("route"), "path", request.url.path)
    REQUEST_COUNT.labels(request.method, path, str(response.status_code)).inc()
    REQUEST_DURATION.labels(request.method, path).observe(time.perf_counter() - started)
    return response


@app.get("/healthz", include_in_schema=False)
def healthz() -> dict[str, str]:
    return {"status": "ok", "version": __version__}


@app.get("/readyz", include_in_schema=False)
def readyz() -> dict[str, str]:
    create_schema()
    return {"status": "ready"}


@app.get("/metrics", include_in_schema=False)
def metrics() -> Response:
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)


app.include_router(router)
app.include_router(assistant_router)
app.include_router(chatgpt_router)
app.include_router(local_review_router)
app.include_router(case_folders_router)
app.include_router(listening_chapters_router)
app.include_router(workspace_search_router)


@app.exception_handler(SubscriptionError)
async def subscription_error(request: Request, error: SubscriptionError) -> JSONResponse:
    return JSONResponse(
        {"detail": str(error)}, status_code=error.status, headers={"Cache-Control": "no-store"}
    )


web_dist = Path(__file__).resolve().parents[2] / "web" / "dist"
if web_dist.is_dir():
    app.mount("/", SPAStaticFiles(directory=web_dist, html=True), name="web")
else:

    @app.get("/", include_in_schema=False)
    def root() -> JSONResponse:
        return JSONResponse(
            {
                "name": "Meethen",
                "version": __version__,
                "docs": "/docs",
                "message": "Run the Vite frontend on port 5173 during development.",
            }
        )


def run() -> None:
    settings = get_settings()
    logging.basicConfig(level=settings.log_level)
    structlog.configure(wrapper_class=structlog.make_filtering_bound_logger(logging.INFO))
    uvicorn.run("meethen.main:app", host=settings.host, port=settings.port, reload=False)


if __name__ == "__main__":
    run()
