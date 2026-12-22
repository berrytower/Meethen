from __future__ import annotations

import importlib.util
import json
import shutil
import subprocess
import sys
from pathlib import Path

from .config import get_settings
from .diarization import diarization_status
from .inference import VLLMASRClient, VLLMMeetingAgent


def _module_available(module: str) -> bool:
    try:
        return importlib.util.find_spec(module) is not None
    except ModuleNotFoundError:
        return False


def _command_version(command: str, args: list[str]) -> str | None:
    path = shutil.which(command)
    if not path:
        sibling = Path(sys.executable).with_name(command)
        if not sibling.is_file():
            return None
        path = str(sibling)
    completed = subprocess.run(
        [path, *args], capture_output=True, text=True, check=False, timeout=10
    )
    return (
        (completed.stdout or completed.stderr).splitlines()[0]
        if completed.returncode == 0
        else None
    )


def build_report() -> dict[str, object]:
    settings = get_settings()
    speakers = diarization_status(settings)
    return {
        "python_dependencies": {
            name: _module_available(name)
            for name in ["fastapi", "sqlalchemy", "av", "openai", "prometheus_client"]
        },
        "commands": {
            "docker": _command_version("docker", ["--version"]),
            "uv": _command_version("uv", ["--version"]),
            "node": _command_version("node", ["--version"]),
            "pnpm": _command_version("pnpm", ["--version"]),
            "ffmpeg": _command_version("ffmpeg", ["-version"]),
            "nvidia_smi": shutil.which("nvidia-smi"),
        },
        "services": {
            "asr": VLLMASRClient(settings).healthy(),
            "agent": VLLMMeetingAgent(settings).healthy(),
        },
        "paths": {
            "data": str(settings.data_dir.resolve()),
            "database": settings.database_url,
        },
        "optional": {
            "pyannote_installed": speakers["installed"],
            "hf_token_available": speakers["token_available"],
        },
    }


def main() -> None:
    print(json.dumps(build_report(), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
