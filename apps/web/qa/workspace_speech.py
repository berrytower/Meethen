"""Opt-in local vLLM transcription using an existing model on Windows.

A Windows voice synthesizes all media. This runs the actual local workspace in
a disposable database with no account and no subscription. Never pass real recordings.
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import wave
from fractions import Fraction
from pathlib import Path

import av
import httpx
import numpy as np
import uvicorn
from qa_ports import RESERVED_PORTS

HERE = Path(__file__).resolve().parent


def media(root: Path) -> None:
    voice = """
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
    $s.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::NotSet,
        [System.Speech.Synthesis.VoiceAge]::NotSet, 0, [System.Globalization.CultureInfo]::GetCultureInfo('en-US'))
    $s.SetOutputToWaveFile((Join-Path (Get-Location) 'sample.wav'))
    $s.Speak('Welcome to the project meeting. We agreed to open two stores in May. Please review the budget on Friday.')
} finally { $s.Dispose() }
"""
    subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", voice], cwd=root, check=True
    )
    with wave.open(str(root / "sample.wav")) as source:
        rate = source.getframerate()
        buf = np.frombuffer(source.readframes(source.getnframes()), dtype="<i2")
    mono = np.tile(np.concatenate((buf, np.zeros(rate * 3, dtype="<i2"))), 33)
    with av.open(str(root / "sample.mp4"), mode="w") as container:
        picture = container.add_stream("mpeg4", rate=1)
        picture.width = 160
        picture.height = 90
        picture.pix_fmt = "yuv420p"
        stream = container.add_stream("aac", rate=rate)
        stream.layout = "mono"
        for i in range(0, len(mono), rate):
            frame = av.VideoFrame.from_ndarray(
                np.zeros((90, 160, 3), dtype="uint8"), format="rgb24"
            )
            frame.pts = i // rate
            for packet in picture.encode(frame):
                container.mux(packet)
            audio = av.AudioFrame.from_ndarray(
                mono[i : i + rate].reshape(1, -1), format="s16", layout="mono"
            )
            audio.pts = i
            audio.sample_rate = rate
            audio.time_base = Fraction(1, rate)
            for packet in stream.encode(audio):
                container.mux(packet)
        for codec in (stream, picture):
            for packet in codec.encode():
                container.mux(packet)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--web", type=Path, default=HERE.parent / "dist")
    parser.add_argument(
        "--weights", type=Path, required=True, help="Existing local speech model directory"
    )
    parser.add_argument("--repo", help="Model ID for a folder without a download manifest")
    args = parser.parse_args()
    from meethen import text_workspace

    with tempfile.TemporaryDirectory(
        prefix="speech-check-", ignore_cleanup_errors=False
    ) as directory:
        root = Path(directory)
        media(root)
        os.environ["MEETHEN_CHATGPT_HOME"] = str(root / "no-account")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        if port in RESERVED_PORTS:
            raise RuntimeError(f"Port {port} is reserved. Choose another disposable port.")
        sys.argv = [
            "workspace",
            "--store",
            str(root / "store"),
            "--web",
            str(args.web.absolute()),
            "--port",
            str(port),
        ]
        model = args.weights.resolve(strict=True)
        marker = model / ".owned"
        repo = (
            json.loads(marker.read_text(encoding="utf8"))["repo"] if marker.exists() else args.repo
        )
        if not repo or not repo.startswith(("openai/whisper-", "Qwen/Qwen3-ASR-")):
            raise RuntimeError("Use a local Whisper or Qwen3-ASR folder")
        os.environ["MEETHEN_QA_SPEECH_ID"] = "managed:" + repo
        original = uvicorn.Server.run
        failures: list[Exception] = []

        def trial(server: uvicorn.Server, sockets: list[socket.socket] | None = None) -> None:
            # The browser has already finished all jobs when it requests exit.
            # Bound the drain of any abandoned HTTP polls in this test only.
            server.config.timeout_graceful_shutdown = 10

            def verify() -> None:
                try:
                    for _ in range(200):
                        if server.started:
                            break
                        time.sleep(0.1)
                    if not server.started:
                        raise RuntimeError("Could not start the disposable workspace")
                    # Only register an external directory in the disposable store.
                    origin = f"http://127.0.0.1:{port}"
                    with httpx.Client(
                        base_url=origin, headers={"Origin": origin}, trust_env=False, timeout=25
                    ) as client:
                        client.post(
                            "/api/v1/workspace/models/local",
                            json={"action": "register", "repo": repo, "path": str(model)},
                        ).raise_for_status()
                    from meethen.workspace_catalog import resolve_model

                    selected = resolve_model(
                        os.environ["MEETHEN_QA_SPEECH_ID"], "speech", secret=False
                    )
                    if (
                        selected["source"] != "managed"
                        or selected["remote"]
                        or not Path(selected["url"]).samefile(model)
                    ):
                        raise RuntimeError("Speech model does not match the requested directory")
                    print(f"Verified {selected['id']} ({selected['bytes']} bytes)", flush=True)
                    subprocess.run(
                        ["node", str(HERE / "speech-journey.mjs"), str(port), str(root)],
                        check=True,
                        cwd=HERE.parent,
                        timeout=900,
                    )
                except Exception as error:
                    failures.append(error)
                finally:
                    server.should_exit = True

            browser = threading.Thread(target=verify, daemon=True)
            browser.start()
            try:
                original(server, sockets=sockets)
            finally:
                browser.join(timeout=25)

        uvicorn.Server.run = trial  # type: ignore[method-assign]
        try:
            text_workspace.main()
        finally:
            uvicorn.Server.run = original  # type: ignore[method-assign]
            from meethen.db import engine

            engine.dispose()
        if failures:
            raise failures[0]


if __name__ == "__main__":
    main()
