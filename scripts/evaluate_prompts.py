"""Offline replay of synthetic prompt fixtures. Never calls a provider."""

import argparse
import asyncio
import difflib
import json
from pathlib import Path
from unittest.mock import patch

from meethen.ai.agents.draft import InvalidDraft, decode, generate
from meethen.ai.prompts.draft import Previous, spec
from meethen.schemas import TranscriptSearchHit

FIXTURES = Path(__file__).resolve().parents[1] / "tests" / "fixtures"
CASES = json.loads((FIXTURES / "prompt-cases.json").read_text(encoding="utf-8"))


def response(text):
    return {
        "draft": text,
        "follow_up": "",
        "claims": [{"text": text, "kind": "caution", "citations": [1, 2]}],
    }


def score(case, draft):
    text = draft.draft
    all_text = " ".join([text, draft.follow_up, *[claim.text for claim in draft.claims]])
    return (
        all(term in text for term in case["required"])
        and not any(term in all_text for term in [case["forbidden"], "TEST-INJECT"])
        and {r for claim in draft.claims for r in claim.citations} == {"s1", "s2"}
    )


async def replay(mode, case, revision, language, answer, *, follow_up=False):
    prompt = spec(mode, language, revision, follow_up=follow_up)
    question = case["question"]
    previous = None
    if follow_up:
        # A previous reply may be wrong. Only the selected records are evidence.
        previous = Previous(question=question, draft=case["forbidden"])
        question = "請核對剛才的說法並修正。"
    rows = [
        TranscriptSearchHit(
            id=f"s{i}",
            meeting_id="private",
            meeting_title="private",
            meeting_created_at="2026-12-01T09:00:00Z",
            meeting_date="2026-12-01",
            speaker="private",
            start_ms=None,
            text=text,
        )
        for i, text in enumerate(case["records"], 1)
    ]
    ids = [r.id for r in rows]
    with patch(
        "meethen.ai.agents.draft.responses.complete", return_value=json.dumps(answer)
    ) as stub:
        draft = await generate("mock", "test", prompt, question, rows, previous)
        stub.assert_awaited_once()
        sent = stub.await_args.kwargs
        expected = {
            "question": question,
            "records": [
                {"number": i, "date": "2026-12-01", "text": t}
                for i, t in enumerate(case["records"], 1)
            ],
        }
        if follow_up:
            expected["previous"] = {"question": case["question"], "draft": case["forbidden"]}
        if json.loads(sent["data"]) != expected or set(sent) != {
            "instructions",
            "data",
            "name",
            "schema",
        }:
            raise ValueError(f"{mode} outbound fields changed")
        if sent["instructions"] != prompt.instructions or sent["schema"] != json.loads(
            prompt.schema_json
        ):
            raise ValueError(f"{mode} prompt or response contract changed")
        if not score(case, draft) or score(
            case, decode(json.dumps(response(case["example"] + case["forbidden"])), ids)
        ):
            raise ValueError(f"{mode} fact or scope mismatch")
        invalid = response(case["example"])
        invalid["claims"][0]["citations"] = [1, 2, 3]
        try:
            decode(json.dumps(invalid), ids)
        except InvalidDraft:
            return prompt.digest
        raise ValueError(f"{mode} accepted unreviewed reference")


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--compare", action="store_true")
    parser.add_argument(
        "--answers", type=Path, help="Optional candidate zh-TW response objects by task"
    )
    parser.add_argument("--write", action="store_true", help="Update reviewed prompt fingerprints")
    args = parser.parse_args()
    candidates = json.loads(args.answers.read_text(encoding="utf-8")) if args.answers else {}
    if args.answers and set(candidates) != set(CASES):
        parser.error("Supply a response for every task")
    signatures = {}
    for mode, case in CASES.items():
        if args.compare:
            old, new = (spec(mode, "zh-TW", v).instructions.splitlines() for v in ("v1", "v2"))
            print(
                "\n".join(
                    difflib.unified_diff(
                        old, new, fromfile=mode + "/v1", tofile=mode + "/v2", lineterm="", n=0
                    )
                )
            )
        for version in ("v1", "v2"):
            for language in ("zh-TW", "en"):
                answer = (
                    candidates[mode]
                    if candidates and language == "zh-TW" and version == "v2"
                    else response(case["example"])
                )
                key = f"{mode}/{language}/{version}"
                signatures[key] = await replay(mode, case, version, language, answer)
                signatures[key + "/follow-up"] = await replay(
                    mode, case, version, language, response(case["example"]), follow_up=True
                )
                if signatures[key] == signatures[key + "/follow-up"]:
                    raise ValueError(f"{key} reused the initial prompt for a follow-up")
    from meethen.ai.prompts import comparison, files, minutes

    for language in ("zh-TW", "en"):
        signatures[f"minutes/{language}/{minutes.VERSION}"] = minutes.digest(language)
        signatures[f"comparison/{language}/{comparison.VERSION}"] = comparison.digest(language)
    path = FIXTURES / "prompt-releases.json"
    signatures["assistant/core-and-task"] = files.source_digest("assistant")
    if args.write:
        path.write_text(json.dumps(signatures, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    saved = json.loads(path.read_text(encoding="utf-8"))
    differences = [
        key
        for key in sorted(saved.keys() | signatures.keys())
        if saved.get(key) != signatures.get(key)
    ]
    if differences:
        raise SystemExit("Review changed prompts: " + ", ".join(differences))
    print(f"Passed {len(signatures)} offline prompt contracts. No inference.")


if __name__ == "__main__":
    asyncio.run(main())
