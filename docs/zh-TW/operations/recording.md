# 錄音服務

[在工作台設定本機模型](#workspace-speech) · [講者與複聽](#講者與複聽) · [進階部署獨立服務](#standalone)

<a id="workspace-speech"></a>

## 在個人工作台使用本機 vLLM

完成[工作台安裝](../README.md#start)後，已有字幕時可直接搭配錄音或影片回聽及寫筆記。只有影音時，請先選擇可用的語音轉錄模型。工作台管理的本機語音與文字模型共用同一份推論映像。使用[自行設定的服務](../guide/preferences.md#services)或已有字幕時，可跳過本節。

### 指定容器儲存位置（選用）

WSLC 的使用者層級設定可能影響其他程式，工作台不會自動改寫。第一次建置前，可依 [Microsoft 設定說明](https://learn.microsoft.com/en-us/windows/wsl/wsl-container-settings)在 `%LOCALAPPDATA%\wslc\settings.yaml` 的 `session.storagePath` 填入資料根目錄下 `runtime` 的完整路徑。已設定其他欄位時保留原值。換位置前先檢查工作階段、容器、映像與磁碟區，確保有可還原備份，並停止該工作階段。下次啟動會在新位置建立空白環境，原本的映像與磁碟區不會自動搬過去。變更工作台的 `--root` 也不會搬移容器。

### 首次建置

在有相容 NVIDIA GPU、驅動程式與 WSLC 的 Windows 電腦，用 PowerShell 7 在專案根目錄執行下列指令。首次建置會下載基礎映像與語音相依套件。這條指令只建置推論環境，無須啟動完整錄音服務或另外安裝語音 Python。

```powershell
./scripts/wslc.ps1 runtime
```

成功建置後，腳本將映像名稱與 WSLC 設定檔的校驗值寫入 `%USERPROFILE%\.meethen\vllm-runtime.txt`。工作台讀取這項紀錄，避免開啟模型清單就喚醒 WSL。若修改 WSLC 設定檔、手動刪除映像、清理了容器儲存空間或換了 Windows 使用者，請重新執行建置指令。工作台不會在轉錄時自行下載缺少的映像。

### 加入錄音

1. 在[系統與資料 → 進階設定](http://127.0.0.1:8411/system#models)查看本機模型，下載 Whisper 或 Qwen3-ASR，或[登記已下載的模型資料夾](../guide/preferences.md#local)。如果顯示「vLLM 尚未就緒」，請先檢查 WSLC、顯示卡驅動與映像建置結果。已有的模型檔可以沿用。
2. 在「加入會議」選錄音，核對模型與語言，按「開始本機轉錄」。下載後不用重啟工作台。預設「自動選擇工作台管理的模型」會優先選擇可用的 Whisper Large V3 Turbo，否則選用清單中第一個可用的受管本機語音模型。也可在[個人化](http://127.0.0.1:8411/preferences)指定固定型號。自動選擇不會選到外部連線。
3. 在「系統與資料 → 轉錄佇列」核對進度。首次啟動容器可能需要等待。本機 Whisper 優先使用模型回傳的分段時間。時間重疊、超出音訊或起訖相同時，工作台保留文字，在相鄰有效時間之間依聲音活動估算。沒有空隙時會把文字併入相鄰段落。Qwen3-ASR 只有文字時也會依聲音活動估算區間。轉錄草稿以「≈」標示估算的段落。
4. 預設按需載入，同一時間只執行一個受管模型。換模型時，工作台會先等原工作完成再卸載前一個模型。閒置預設 180 秒後卸載，也可在「本機模型」手動卸載。關閉轉錄佇列和卸載模型是兩個分開的操作。

主動暫停受管本機轉錄後，可從最後完成的段落繼續。若服務意外中斷或外部請求結果不明，請先核對工作狀態再重試。先前已完成的逐字稿可以繼續閱讀。

<a id="restart"></a>

### 選擇模型並重新轉錄

單檔或批次重匯相同錄音會指向原會議。若轉錄失敗、沒有正式逐字稿且原模型已無法續跑，可在原會議按「選擇模型並重新轉錄」。先核對要重做的進度、錄音語言和服務。舊請求可能已計費。若缺少原音，可選回相同原檔，工作台會核對檔案內容。不同檔案請另建會議。

取消時原進度不變。確認後在原會議從頭轉錄，保留案件、筆記和待辦。這次沿用原語言，不帶詞庫提示或講者設定，停用自動校對、複聽、整理與同步。遠端服務需要再次確認傳送完整音軌。

### 講者與複聽

字幕或語音服務回傳的講者代號只用於原錄音。可隨時手動標人。[選配本機講者分離和聲音記憶](../guide/people.md)需要額外套件及各自的權重，分別用來區分發言者及比對已確認人物。手動回聽使用本機錄音。AI 複聽預設關閉。

手動校對、整理前校對和匯入時的自動校對都可選擇複聽。只傳送要核對的錄音，每段最長 30 秒。每段會附原句和同場前後各最多 5 句可見逐字稿（每側最多 1,200 字）。單句複聽、指定範圍或重試時，前後文文字可能超出選取範圍。隱藏句、個人筆記和其他會議不會附上。前後文只供辨別語意，修正建議限於核對的原句。

#### 用 Codex 核對原音

1. 在執行工作台的電腦上開啟 Codex 並登入 ChatGPT。若已安裝支援音訊的 Codex 桌面版，無需另裝 CLI。開啟工作台後才安裝的話，請在新分頁開啟工作台。沒有 Codex 仍能轉錄、校對文字、整理和手動回聽。
2. 在有錄音的會議開啟「AI 校對…」，或勾選「整理前先校對」。選好段落和文字模型後，按「使用 Codex 核對原音…」。這一步只檢查 Codex 的登入帳號和可用模型。匯入錄音時若選擇自動校對，也能在匯入前指定。
3. 核對帳號、原音模型和複聽範圍。「智慧複聽」核對所選範圍內的疑點和重要片段。「完整複聽」核對範圍內所有可用片段。兩者都會自動分批處理，不需逐批按繼續。
4. 開始後，Codex 會用自己的 ChatGPT 登入，將片段、對應原句及前後文文字傳給 OpenAI，可能消耗訂閱額度。在「逐字稿校對」查看結果，確認後才會套用建議。若換檔、改段落範圍或換校對模型，請重新選擇原音核對方式。

Meethen 透過本機 Codex 的 `app-server` 建立暫時對話，要求關閉歷史記錄。工作庫會保留校對建議、核對狀態和模型名稱。服務端資料留存依服務設定而定。工作台的 ChatGPT 訂閱連線仍只用於文字校對。限用本機 AI 的會議不提供 Codex 選項。

若 Codex 無法使用、缺少支援音訊的模型，或送出前發現登入已變更，Meethen 不會自動把錄音交給另一個服務。可以繼續文字校對，或確認 Codex 狀態後重試未完成的片段。

#### 用支援音訊的 API 複聽

若已有支援音訊輸入的 API 或自架服務，可在「系統與資料」設定連線。複聽選項由[模型設定檔](../../../apps/api/meethen/ai/profiles.yaml)控制。OpenAI API 金鑰連線和 ChatGPT 訂閱分開判斷，實際可用性仍取決於所選服務。自架服務須支援 Chat Completions 的 WAV `input_audio`、串流和結構化 JSON 回覆。確認相容後，在現有設定檔前方加入指定機型的規則，將 `sources` 設為 `[compatible]` 或 `[vllm]`、`models` 設為實際模型識別碼、`audio` 設為 `true`，重啟後在校對時選取該連線。

時間不可靠、和略過段落重疊或原句過長的錄音可能無法比對。複聽時只在記憶體切片，核對結果會記錄成功、聽不清楚和失敗原因。同音詞仍需人判斷字形。

<a id="standalone"></a>

## 另行部署完整錄音服務

需要講者辨識和整場分析時才部署這套服務。**這套服務會下載和執行本機模型，請使用獨立資料庫，勿連到個人工作庫。**

### 部署與停止

- Docker 環境先核對 [Compose 設定](../../../compose.yaml)、GPU、磁碟空間及私有資料位置。先用 `docker compose config` 核對實際配置。更新時先停止工作並備份，再執行 `docker compose down`、`docker compose build` 和 `docker compose up -d`，保留資料卷。
- [範例環境變數](../../../.env.example)供直接執行獨立 API 和 worker 參考。Compose 只傳入服務的 `environment` 所列項目。兩者共用資料庫、資料目錄、登入目錄和兩個內部模型網址。app 另設監聽位址並關閉內嵌 worker。主機上的模型名稱、金鑰或上傳限制不會因為寫進 `.env` 就帶入容器。推論容器內的 8000 埠與主機的 8000 API 用途不同。
- 一般 Dockerfile 預設 `INSTALL_DIARIZATION=0`。獨立部署如需講者分離，須為 app 和 worker 設定建置參數 `INSTALL_DIARIZATION=1`、重建，並準備模型存取條件。下方 WSLC 的設定腳本專供該環境。
- Windows WSLC 從專案根目錄使用 [wslc.ps1](../../../scripts/wslc.ps1) 的 `check`、`up`、`status` 和 `down`。更新時依序執行 `down` 再 `up` 重建，核對 `status`。不要在更新時使用 `-SkipBuild`。資料庫位於 `meethen-db` volume，備份時也要保留媒體和工作檔案。舊庫不會自動搬移。
- 兩種部署都使用 [8000 入口](http://127.0.0.1:8000/)，選一種即可。更新前停用舊 API 和 worker，兩者與前端一起升級。登入憑證放在私有目錄，API 與 worker 需共用，不隨資料庫備份。

WSLC 預設使用 [shared-gpu.psd1](../../../infra/wslc/shared-gpu.psd1)，讓 Whisper 和 Qwen 共用 GPU。若要調整顯示記憶體用量，可複製這份設定並用 `-ConfigPath` 指定自己的檔案。

<details>
<summary>WSLC 自動區分講者</summary>

WSLC 建置會加入 `diarization` 套件與 FFmpeg，使用 CPU 版 PyTorch。
Community-1 在本機處理錄音，模型下載需要 Hugging Face 帳號的存取授權。

1. 登入並接受 [Community-1 模型存取條件](https://huggingface.co/pyannote/speaker-diarization-community-1)。
2. 建立有該模型讀取權限的 [Read Token](https://huggingface.co/settings/tokens)。
3. 服務啟動後，在專案目錄的 PowerShell 7 執行下方指令。

```powershell
./scripts/configure-speakers.ps1
# 更新已儲存的 Token：
./scripts/configure-speakers.ps1 -ReplaceToken
```

Token 透過隱藏提示輸入，儲存在 Git 忽略的 `models/pyannote/token`，
不放進映像或啟動參數。檔案權限限制為目前 Windows 使用者。
模型快取與 Token 由 app / worker 共用。腳本成功載入模型才會回報驗證完成，
不會提交會議錄音。若授權未生效或 Token 權限不足，修正後重新執行即可。
「本機系統」的「已設定」僅表示套件及 Token 已存在，模型存取權由此腳本驗證。
講者輸出為編號，真實姓名需要另行補上或搭配 Teams 逐字稿。

長錄音轉錄使用每段最多 600 秒、相鄰重疊 5 秒的 WAV，符合 vLLM 的解碼上限。
音訊與 ASR 快取依來源及切段設定分開儲存。舊的 30 分鐘失敗快取不會再被重用。

</details>

### 分析與重試

新錄音若使用 ChatGPT 訂閱，先選「先只轉錄」。有逐字稿後，連接帳號、選模型，核對服務、帳號和全份內容，按確認才送出。**這裡會送出整份逐字稿、講者標記、時間和段落識別。** 會議頁的選取範圍不會縮小分析內容。

切換模型、帳號、來源有變或授權失效時，重新核對。已送出時無法收回。結果不明或收到 401 不自動重送。分析失敗仍可讀逐字稿。重試沿用已存原文，已確認決議保留。轉錄中斷後只重做未完成的分段。實際判斷見[預覽](../../../apps/api/meethen/analysis_preview.py)與[恢復檢查](../../../apps/api/meethen/analysis_cache.py)。

<details>
<summary>API 整合</summary>

主服務屬於可信單人安裝。預覽比對用來避免誤送，不能代替主機存取控制。請只在受信任的本機環境使用帳號介面。

- 預覽使用 `POST /api/v1/meetings/{id}/analysis-preview`，帶入 `X-Meethen-Account: 1` 和 JSON 欄位 `analysis_model`。成功回傳的 `segments` 涵蓋全文，請勿寫入快取、記錄或第三方分析工具。
- 重新分析使用原有 `POST /api/v1/meetings/{id}/retry`。確認本次完整內容後，送出 `analysis_provider=codex`、同一個 `analysis_model` 和 `confirmed_preview`，其值取自預覽的 `preview_id`。不得自動代替使用者確認。已排程的同一份預覽無法重用。
- 新上傳與未完成轉錄的重試可用 `analysis_provider=transcript`，省略模型。新上傳若指定 `analysis_provider=codex`，會回傳 HTTP 409 並提示先只轉錄，需由使用者選擇下一步。此請求不會建立工作或改用本機分析。

</details>
