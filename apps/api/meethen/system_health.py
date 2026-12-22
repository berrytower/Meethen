"""Service status endpoints. Text workspaces block local probes at the boundary."""

from __future__ import annotations

from typing import Any

from fastapi import (
    APIRouter,
    Depends,
)

from . import __version__
from .config import Settings, get_settings
from .diarization import diarization_status
from .inference import VLLMASRClient, VLLMMeetingAgent
from .schemas import (
    HealthResponse,
)

router = APIRouter()


@router.get("/system/health", response_model=HealthResponse)
def system_health(settings: Settings = Depends(get_settings)) -> HealthResponse:
    return HealthResponse(
        status="ok",
        version=__version__,
        database="ok",
        asr_url=settings.asr_base_url,
        agent_url=settings.agent_base_url,
    )


@router.get("/system/models")
def model_health(settings: Settings = Depends(get_settings)) -> dict[str, Any]:
    return {
        "asr": {
            "model": settings.asr_model,
            "base_url": settings.asr_base_url,
            "healthy": VLLMASRClient(settings).healthy(),
        },
        "agent": {
            "model": settings.agent_model,
            "base_url": settings.agent_base_url,
            "healthy": VLLMMeetingAgent(settings).healthy(),
        },
        "billing": "local by default; optional Responses requests use the authorized ChatGPT plan",
        "diarization": diarization_status(settings),
    }
