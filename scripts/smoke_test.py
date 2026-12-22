"""Upload an explicitly supplied synthetic recording and verify the real pipeline.

Run: uv run python scripts/smoke_test.py data/wslc-smoke.wav
The test creates a meeting and retains its evidence for inspection.
"""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import httpx


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("audio", type=Path)
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--timeout", type=int, default=1800)
    args = parser.parse_args()
    with httpx.Client(base_url=args.base_url, timeout=60) as client:
        with args.audio.open("rb") as handle:
            response = client.post(
                "/api/v1/meetings",
                data={
                    "title": "WSLC synthetic smoke test",
                    "language": "en",
                    "analysis_provider": "local",
                },
                files={"media": (args.audio.name, handle, "audio/wav")},
            )
        response.raise_for_status()
        meeting_id = response.json()["id"]
        print(f"Created synthetic meeting: {meeting_id}", flush=True)
        deadline = time.monotonic() + args.timeout
        previous = None
        while time.monotonic() < deadline:
            response = client.get(f"/api/v1/meetings/{meeting_id}")
            response.raise_for_status()
            meeting = response.json()
            status = meeting["status"]
            if status != previous:
                print(f"Stage: {status}", flush=True)
                previous = status
            if status == "failed":
                raise RuntimeError(meeting.get("error_message", "Pipeline failed"))
            if status == "ready":
                break
            time.sleep(5)
        else:
            raise TimeoutError(f"Meeting {meeting_id} did not finish within {args.timeout}s")

        response = client.get(f"/api/v1/meetings/{meeting_id}/transcript")
        response.raise_for_status()
        segments = response.json()
        if not segments or not any(segment["text"].strip() for segment in segments):
            raise AssertionError("ASR produced no transcript")
        valid_ids = {segment["id"] for segment in segments}
        if meeting.get("analysis_provider", "local") != "local":
            raise AssertionError("The meeting used a different analysis provider")
        records = meeting["decisions"] + meeting["action_items"]
        if not records:
            raise AssertionError("Expected decisions or actions from the synthetic meeting")
        for record in records:
            if (
                not record["evidence_segment_ids"]
                or not set(record["evidence_segment_ids"]) <= valid_ids
            ):
                raise AssertionError("Analysis contains missing/invalid evidence")
            if record["review_status"] != "draft":
                raise AssertionError("AI records must remain drafts")
        for suffix in ("md", "srt", "vtt", "json"):
            exported = client.get(f"/api/v1/meetings/{meeting_id}/exports/{suffix}")
            exported.raise_for_status()
            if not exported.content:
                raise AssertionError(f"Empty {suffix} export")
        print(
            json.dumps(
                {
                    "meeting_id": meeting_id,
                    "analysis_provider": "local",
                    "segments": len(segments),
                    "decisions": len(meeting["decisions"]),
                    "actions": len(meeting["action_items"]),
                    "exports": ["md", "srt", "vtt", "json"],
                    "status": "passed",
                },
                indent=2,
            ),
            flush=True,
        )


if __name__ == "__main__":
    main()
