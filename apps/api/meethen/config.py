from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="MEETHEN_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    env: str = "development"
    host: str = "127.0.0.1"
    port: int = 8000
    data_dir: Path = Path("data")
    database_url: str = "sqlite:///./data/meethen.db"
    embedded_worker: bool = True
    text_only: bool = False
    draft_prompt_version: Literal["v1", "v2"] = "v2"
    max_upload_mb: int = 2048

    asr_base_url: str = "http://127.0.0.1:8001/v1"
    asr_model: str = "openai/whisper-large-v3"
    agent_base_url: str = "http://127.0.0.1:8002/v1"
    agent_model: str = "Qwen/Qwen3.5-4B"
    local_api_key: str = "EMPTY"
    agent_max_rounds: int = Field(default=6, ge=1, le=12)
    chatgpt_home: Path = Path.home() / ".meethen" / "chatgpt"

    job_poll_seconds: float = Field(default=1.0, ge=0.1, le=30)
    log_level: str = "INFO"
    pyannote_model: str = "pyannote/speaker-diarization-community-1"

    @property
    def media_dir(self) -> Path:
        return self.data_dir / "media"

    @property
    def runs_dir(self) -> Path:
        return self.data_dir / "runs"

    def ensure_directories(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.media_dir.mkdir(parents=True, exist_ok=True)
        self.runs_dir.mkdir(parents=True, exist_ok=True)


@lru_cache
def get_settings() -> Settings:
    settings = Settings()
    settings.ensure_directories()
    return settings
