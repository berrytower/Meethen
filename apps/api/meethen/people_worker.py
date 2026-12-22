"""One offline CPU inference run, isolated from the workspace and its model services."""

import importlib
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np


def run() -> dict[str, Any]:
    # Keep model progress output separate from the framed response.
    torch = importlib.import_module("torch")
    audio = importlib.import_module("pyannote.audio")
    source = sys.stdin.buffer
    lengths = json.loads(source.readline())
    path = Path(sys.argv[2])
    if sys.argv[1] == "diarize":
        model = audio.Pipeline.from_pretrained(str(path))
        model.to(torch.device("cpu"))
    else:
        model = audio.Inference(
            audio.Model.from_pretrained(str(path), map_location="cpu"),
            window="whole",
            device=torch.device("cpu"),
        )
    results: dict[str, Any] = {}
    with torch.inference_mode():
        for key, nbytes in lengths:
            samples = np.frombuffer(source.read(nbytes), dtype="<f4").copy()
            output = model({"waveform": torch.from_numpy(samples)[None], "sample_rate": 16000})
            if sys.argv[1] == "diarize":
                turns = getattr(output, "speaker_diarization", output)
                results[key] = [
                    [round(turn.start * 1000), round(turn.end * 1000), str(label)]
                    for turn, _, label in turns.itertracks(yield_label=True)
                ]
            else:
                results[key] = np.asarray(output).flatten().tolist()
    return results


if __name__ == "__main__":
    out = sys.stdout
    sys.stdout = sys.stderr
    json.dump(run(), out, allow_nan=False)
