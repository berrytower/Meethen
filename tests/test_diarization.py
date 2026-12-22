from pathlib import Path
from unittest.mock import patch

import pytest
from meethen.config import Settings
from meethen.diarization import _token, diarization_status, load_diarization_pipeline


def test_token_file_is_used_without_exposing_secret(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    token_file = tmp_path / "token"
    token_file.write_text("hf_synthetic_secret\n", encoding="utf-8")
    monkeypatch.delenv("HF_TOKEN", raising=False)
    monkeypatch.setenv("HF_TOKEN_PATH", str(token_file))
    with patch("meethen.diarization.importlib.util.find_spec", return_value=object()):
        result = diarization_status(Settings())
    assert result["configured"] is True
    assert result["device"] == "cpu"
    assert "hf_synthetic_secret" not in str(result)
    assert _token() == "hf_synthetic_secret"
    monkeypatch.setenv("HF_TOKEN", "  hf_environment  ")
    assert _token() == "hf_environment"


def test_missing_setup_has_actionable_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("HF_TOKEN", raising=False)
    monkeypatch.setenv("HF_TOKEN_PATH", str(tmp_path / "missing-token"))
    with patch("meethen.diarization.importlib.util.find_spec", side_effect=ModuleNotFoundError):
        assert diarization_status(Settings())["configured"] is False
    with pytest.raises(RuntimeError, match=r"configure-speakers\.ps1"):
        load_diarization_pipeline(Settings())
