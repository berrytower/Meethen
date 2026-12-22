"""Only the optional recording pipeline imports this transcription adapter."""

from pathlib import Path
from typing import Any

import httpx
from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_exponential

from .config import Settings


class VLLMUnavailable(RuntimeError):
    pass


class VLLMASRClient:
    def __init__(self, settings: Settings) -> None:
        self.base_url = settings.asr_base_url.rstrip("/")
        self.model = settings.asr_model
        self.api_key = settings.local_api_key

    @retry(
        stop=stop_after_attempt(3),
        wait=wait_exponential(multiplier=0.5, min=0.5, max=4),
        retry=retry_if_exception_type((httpx.TransportError, httpx.TimeoutException)),
        reraise=True,
    )
    def transcribe(self, audio_path: Path, language: str, glossary: list[str]) -> dict[str, Any]:
        data: dict[str, Any] = {
            "model": self.model,
            "response_format": "verbose_json",
            "temperature": "0",
            "timestamp_granularities[]": ["segment", "word"],
        }
        if language != "auto":
            data["language"] = language
        if glossary:
            data["hotwords"] = ", ".join(glossary)
            data["prompt"] = "Domain terms: " + ", ".join(glossary)
        headers = {"Authorization": f"Bearer {self.api_key}"}
        with audio_path.open("rb") as handle, httpx.Client(timeout=900) as client:
            response = client.post(
                f"{self.base_url}/audio/transcriptions",
                data=data,
                files={"file": (audio_path.name, handle, "audio/wav")},
                headers=headers,
            )
        if response.status_code >= 400:
            raise VLLMUnavailable(f"ASR returned HTTP {response.status_code}")
        payload = response.json()
        if not isinstance(payload, dict):
            raise VLLMUnavailable("ASR returned an invalid transcription object")
        return payload

    def healthy(self) -> bool:
        try:
            response = httpx.get(
                f"{self.base_url}/models",
                headers={"Authorization": f"Bearer {self.api_key}"},
                timeout=3,
            )
            return response.status_code == 200
        except httpx.HTTPError:
            return False
