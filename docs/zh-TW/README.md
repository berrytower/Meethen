# Meethen

[English](../../README.md) · [简体中文](../zh-CN/README.md) · **繁體中文**

**讓 AI 整理會議紀錄，點開引文就能核對原話。**

Meethen 是 Windows 上的開源 AI 會議助理，會議資料存在本機。將錄音轉成文字或貼上逐字稿後，就能用本機或雲端的大型語言模型（LLM）整理重點、決議和待辦。想知道決議後來怎麼改的，可以搜尋歷次會議，比對當時的說法。

**v0.1.0 開發預覽版** · [在 Windows 啟動](#start) · [試用兩場範例會議](#sample) · [操作指南](#guide)

![左側是會議摘要，右側並列兩段原話。業務提議擴大試辦，主持人表示今天不表決。](../images/meeting.png)

*圖中是 5 月 13 日虛構會議的示意稿。想用 AI 整理範例逐字稿，請先[連接文字模型](guide/preferences.md#services)。*

<a id="start"></a>

## 在 Windows 啟動

試用範例不需要帳號、API 金鑰或 GPU。工作台供個人使用，請只開放本機存取。

**第一次安裝**　準備 Python 3.12、uv、Node.js 22 和 pnpm 10.30.1。完整解壓縮原始碼 ZIP 或用 Git 複製專案，在含有 `pyproject.toml` 的資料夾開啟 PowerShell。首次安裝需連網。

```powershell
uv sync --frozen
pnpm --dir apps/web install --frozen-lockfile
pnpm --dir apps/web build
```

**每次啟動**　在同一個資料夾執行下列指令，核對終端機顯示的網址和資料庫，再開啟[我的工作台](http://127.0.0.1:8411/desk)。

```powershell
.\.venv\Scripts\python.exe -m meethen.text_workspace
```

結束前先儲存各分頁的修改，等背景工作完成，再回到終端機按 Ctrl+C。

<a id="sample"></a>

## 會上有通過擴大試辦的提案嗎？

在工作台選「加入會議 → 貼上文字紀錄 → 試用範例會議 → 加入這兩場會議」。

搜尋「試辦」，比較兩場會議的原話，再把第二場提到的「補上成本估算」加進待辦。[跟著截圖操作](operations/samples.md)

**已連接模型的話**，開啟 5 月 13 日的會議，讓 AI [整理會議紀錄](guide/notes.md#draft)。在摘要旁點「查看原話」，核對主持人當時怎麼回應這項提案。

<a id="guide"></a>

## 操作指南

| 我想做什麼 | 操作說明 |
| --- | --- |
| <a id="batch"></a><a id="speech"></a>加入自己的資料 | [貼上文字或批次匯入](guide/import.md) · [配對字幕](guide/import.md#batch) · [轉錄錄音或影片](guide/import.md#speech) |
| <a id="minutes"></a><a id="export"></a>整理會議紀錄 | [寫筆記](guide/notes.md) · [校對逐字稿](guide/proofreading.md) · [核對 AI 整理稿](guide/notes.md#draft) · [匯出 Markdown](guide/notes.md#export) |
| <a id="resume"></a>追蹤後續 | [跨場搜尋](operations/samples.md#search) · [更新待辦](operations/samples.md#tasks) · [對照筆記與舊紀錄](guide/ai-drafts.md#compare) |
| 使用語音或 AI | [連接服務](guide/preferences.md#services) · [設定語言](guide/preferences.md#languages) · [指定講者](guide/people.md) · [追問與擬稿](guide/ai-drafts.md) |
| 管理本機資料 | [資料位置](guide/backup.md#location) · [備份與換機](guide/backup.md) · [清除錄音和音訊分段](guide/clear-audio.md) |

<a id="limits"></a>

文字、字幕、筆記、搜尋與待辦可在本機使用。語音轉錄和 AI 需另接服務，使用遠端服務前請[核對送出內容](guide/ai-drafts.md)。原音複聽和聲音比對仍在實驗中。

這是我利用空閒時間維護的興趣專案，沒有固定更新時程。預覽版的資料格式可能變動，升級前請[先備份](guide/backup.md)。Linux 和 macOS 尚未完整測試。

[回報問題或提交修改（英文）](../../CONTRIBUTING.md) · [程式與測試索引](../architecture/README.md#boundaries) · [私下回報安全問題（英文）](../../SECURITY.md#report-a-concern-privately) · [MIT 授權](../../LICENSE) · [第三方聲明](../../THIRD_PARTY.md)
