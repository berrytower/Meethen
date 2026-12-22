from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
from typing import Any

from .config import Settings


def _token() -> str | None:
    if value := os.environ.get("HF_TOKEN", "").strip():
        return value
    token_path = Path(
        os.environ.get("HF_TOKEN_PATH")
        or str(Path(os.environ.get("HF_HOME", "~/.cache/huggingface")).expanduser() / "token")
    )
    try:
        return token_path.read_text(encoding="utf-8").strip() or None
    except (OSError, UnicodeError):
        return None


def diarization_status(settings: Settings) -> dict[str, Any]:
    try:
        installed = importlib.util.find_spec("pyannote.audio") is not None
    except ModuleNotFoundError:
        installed = False
    token_available = bool(_token())
    return {
        "model": settings.pyannote_model,
        "installed": installed,
        "token_available": token_available,
        "configured": installed and token_available,
        "device": "cpu",
    }


def load_diarization_pipeline(settings: Settings) -> Any:
    token = _token()
    if not token:
        raise RuntimeError(
            "Speaker identification needs a Hugging Face token and accepted Community-1 access conditions. Run scripts/configure-speakers.ps1 first."
        )
    os.environ.setdefault("PYANNOTE_METRICS_ENABLED", "0")
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
    try:
        torch = importlib.import_module("torch")
        Pipeline = importlib.import_module("pyannote.audio").Pipeline
    except ImportError as error:
        raise RuntimeError(
            "Rebuild Meethen with INSTALL_DIARIZATION=1 to install speaker identification."
        ) from error
    pipeline = Pipeline.from_pretrained(settings.pyannote_model, token=token)
    if pipeline is None:
        raise RuntimeError(
            "Cannot load the speaker model. Check the token and model access conditions."
        )
    pipeline.to(torch.device("cpu"))
    return pipeline


def diarize_media(media_path: Path, settings: Settings) -> list[dict[str, Any]]:
    pipeline = load_diarization_pipeline(settings)
    result = pipeline(str(media_path))
    annotation = getattr(result, "speaker_diarization", result)
    turns: list[dict[str, Any]] = []
    for turn, _, speaker in annotation.itertracks(yield_label=True):
        turns.append(
            {
                "speaker": str(speaker),
                "start": float(turn.start),
                "end": float(turn.end),
                "source": "pyannote",
            }
        )
    if not turns:
        raise RuntimeError("pyannote returned no speaker turns")
    return turns


if __name__ == "__main__":
    import argparse

    from .config import get_settings

    parser = argparse.ArgumentParser(description="Check local speaker identification setup.")
    parser.add_argument(
        "--prepare",
        action="store_true",
        help="Download and load the model without sending any meeting audio.",
    )
    args = parser.parse_args()
    settings = get_settings()
    if args.prepare:
        load_diarization_pipeline(settings)
    print(json.dumps({**diarization_status(settings), "model_loaded": args.prepare}))
