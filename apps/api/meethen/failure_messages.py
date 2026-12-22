"""Publish only known messages, including when reading older databases."""

PAUSED = "換機後已暫停。請先核對原機結果與分析目的地，再決定是否重試。"
_MESSAGES = {
    "RecoveryReview": PAUSED,
    "analysis_changed": "分析來源或快取已變動。請重新核對逐字稿，再決定是否分析。",
    "invalid_tool": "分析工具的要求不合規格，已停止處理。",
    "account_required": "請檢查 ChatGPT 授權並重新核對送出範圍。",
    "provider_timeout": "等待回覆逾時。請確認處理結果後再決定是否重試。",
    "invalid_response": "無法使用服務回覆，請檢查模型及資料格式。",
    "storage_error": "無法存取工作檔案，請檢查空間與權限。",
    "processing_failed": "處理未完成。請檢查來源與服務狀態，確認結果後再重試。",
    "speech_cancelled": "已取消轉錄。可從保留的原檔重新開始。",
    "speech_cancel_pending": "已取消轉錄，草稿尚未清除。請關閉占用檔案的程式，重開工作台或重試轉錄。",
    "speech_remove_pending": "原檔尚未刪除。請核對檔案，關閉占用檔案的程式後再刪除。",
    "speech_source_deleted": "原檔已刪除。要重新轉錄，請在這場會議選回相同的影音檔。",
    "model_unavailable": "無法啟動本機語音辨識，請至系統與資料檢查語音服務。",
    "local_model_required": "本場限用本機模型，已停止雲端轉錄。",
    "recording_changed": "錄音與匯入時不符，請核對原檔。不同的錄音請另建會議。",
    "no_audio": "檔案沒有可讀的音軌，請改選含聲音的檔案。",
    "unreadable_media": "無法讀取音訊，請確認檔案可播放或改用其他格式。",
    "transcription_failed": "本機轉錄中斷，可從最近完成的段落重試。",
    "speech_unknown": "尚未確認這段音訊的轉錄結果，工作台沒有自動重試。請先核對轉錄進度。",
    "speech_confirmation_required": "轉錄已中斷。請重新核對錄音、模型和詞庫後再授權送出。",
    "speech_model_changed": "原轉錄模型或連線設定已變更。請核對設定，或選擇模型並重新轉錄。",
    "speech_rejected": "服務未接受這段音訊，請檢查模型、帳號、額度和設定。",
}


def failure(code: str) -> tuple[str, str]:
    safe = code if code in _MESSAGES else "processing_failed"
    return safe, _MESSAGES[safe]


def visible_failure(code: str | None, message: str | None) -> tuple[str | None, str | None]:
    if not code and not message:
        return None, None
    return failure(code or "processing_failed")
