import json
from pathlib import Path

import pytest

from scripts import meeting_fixtures


def test_browser_fixtures() -> None:
    rows = meeting_fixtures.browser_materials()
    assert [row["code"] for row in rows] == ["A", "B"]
    fixture = json.loads(meeting_fixtures.MATERIALS.read_text(encoding="utf-8"))
    for row in rows:
        data = fixture[row["code"]]
        assert set(row) == {"code", "records", "prompts"}
        assert row["records"] == data["records"] and len(data["records"]) == 6
        assert row["prompts"] == [p["question"] for p in data["prompts"]]
        assert len(data["prompts"]) == 2


@pytest.mark.parametrize("invalid", ["missing", "extra", "records", "prompt", "blank"])
def test_invalid_materials(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, invalid: str) -> None:
    data = json.loads(meeting_fixtures.MATERIALS.read_text(encoding="utf-8"))
    if invalid == "missing":
        del data["B"]
    elif invalid == "extra":
        data["A"]["prompts"][0]["answers"] = "example"
    elif invalid == "records":
        data["A"]["records"].pop()
    elif invalid == "prompt":
        data["B"]["prompts"][1]["question"] = ""
    else:
        data["B"]["records"][0] = "   "
    source = tmp_path / "fixtures.json"
    source.write_text(json.dumps(data), encoding="utf-8")
    monkeypatch.setattr(meeting_fixtures, "MATERIALS", source)
    with pytest.raises(ValueError):
        meeting_fixtures.browser_materials()
