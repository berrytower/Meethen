# 從程式查證

<a id="boundaries"></a>

## 模組責任與依賴方向

先找要改的規則歸誰，再查下方的實作與測試。依賴方向由呼叫端指向提供能力的模組。頁面組合操作，後端流程決定能讀寫的資料和時機，資料層提供查詢與儲存。底層需要上層資訊時，由呼叫端傳入必要資料。

| 要改的規則 | 負責位置與界線 |
| --- | --- |
| 會議、匯入與錄音 | 匯入與語音工作各自管理進度及失敗復原。語音工作透過 `transcript_store` 提交原稿。播放位置由閱讀功能記錄，不能用來推斷轉錄進度。 |
| 單場閱讀 | `meetingReading` 處理當頁選取、焦點和側欄。`useReadingPlace` 與 `readingPlace` 負責下一次開啟的位置。明確指定段落或時間的連結優先。 |
| 逐字稿校對 | `review_candidates` 掃描本場原句並產生版次識別。`transcript_review` 重驗來源與模型，`ai.agents.text_review` 核對每批引文。`TranscriptReview` 展示建議，確認後由 `transcript_edits` 一次提交所選原句並保存修改歷程。 |
| 整理與編輯 | `MeetingOrganize` 組合整理操作，`useRevisionHistory` 負責手稿復原。`minutes_workflow` 核對採用條件，透過 `meeting_minutes` 保存版本。手寫筆記另存。 |
| 個人化與模型 | `workspace_controls` 核對本站請求。`workspace_preferences` 管工作庫偏好與版次，使用紀錄獨立更新。`workspace_providers` 管連線，金鑰交給 `provider_credentials`。`provider_checks` 僅測試明確選取的外部相容服務，重驗模型和連線版次後使用固定虛構範例。`workspace_catalog` 解析實際模型、用途、主機、能力和版本。`model_files` 管理下載暫存與安裝，工作台取得工作鎖後才清理中斷的下載。取消下載時，`models/local` 的 `id` 和 `revision` 取自該次下載進度，防止舊分頁誤停新下載。`workspace_resources` 協調本機資源，閒置卸載限受管模型。`workspace_wsl` 唯讀查核主機狀態，只有手動確認後的 `workspace_shutdown` 可按預覽範圍停止整個 WSL 或所列 WSLC 工作階段。 |
| 會議對話 | [MeetingAssistant](../../apps/web/src/components/MeetingAssistant.tsx) 呈現任務與確認。[assistant_api](../../apps/api/meethen/assistant_api.py) 管單次授權與提交，[assistant_context](../../apps/api/meethen/assistant_context.py) 查範圍與版本，[assistant_runtime](../../apps/api/meethen/assistant_runtime.py) 管預算及續行，[assistant_tools](../../apps/api/meethen/assistant_tools.py) 限制讀取與暫存修改。跨場不查其他會議的私人對話。 |
| 模型設定 | [profiles.yaml](../../apps/api/meethen/ai/profiles.yaml) 依協定與模型 ID 取第一個相符設定。未列者使用基本模式。[共用角色](../../apps/api/meethen/ai/prompts/core.md) 搭配整理或對話指示。模型專屬指示可附加或取代任務指示，共用角色仍保留。 |
| AI 請求 | 各業務流程核對來源與使用者授權，經 `draft_models` 綁定目的地及設定版次。Prompt 定義格式，Agent 驗證輸出。`ai.responses` 處理 Responses 請求，其餘交給 `ai.generation`。`draft_stream` 管理顯示中的回覆，不能決定採用或寫入。 |
| 跨場搜尋與對照 | `workspace_search` 依選取的會議查原文，`local_review` 核對範圍，`local_comparison` 比對來源。需要 AI 時按本次預覽重驗來源。 |
| 待辦與進度 | `action_scope` 檢查案件和會議範圍。`action_followups` 在 `entity_revisions` 寫入進度，待辦讀取最近一筆。完成與重開只改工作狀態。個人待辦可不關聯會議。 |
| 共用資料 | 來源可見範圍查 `source_scope` 和各流程的選段規則。資料表由 `table_registry` 登記，[共用的 SQLite 結構檢查](../../apps/api/meethen/workspace_schema.py)核對啟動、備份與還原的資料表、欄位、主鍵和遷移版本。 |

**會議提問共用一次任務授權。** 背景整理記住起始案件或全域狀態。延伸比對會核對同一範圍，遠端執行前另外確認。 原稿與整理稿選文都由 `MeetingAssistant` 交給 `/assistant/preview`，確認後以一次性憑證呼叫 `/assistant/run`。選文和引文位置決定優先閱讀的片段。工具可讀範圍由本場或跨場授權決定，從案件進入時另取該案交集。歷史只沿用來源仍在範圍內的問答。案內重設只影響本案，刪除只處理可見問答。

**固定流程**　原話擬稿、會議整理與手選對照各自使用 `draft_assistant`、`minutes_workflow`、`comparison_dialogue` 的預覽與重驗。調整預覽容量或有效期時，需分別核對整稿採用、勾選來源與會議對話的續行。

### 如何判斷能否直接引用

- **後端**　[依賴規則](../../scripts/architecture_audit.py)限制基礎模組、來源查詢與整理稿資料模組能匯入的專案模組。整理稿與對照只可從 minutes Agent 匯入 `Content`、`Source`，從 minutes Prompt 匯入 `Language`。AI、訂閱請求與串流工具不得反向依賴業務流程。Prompt 在專案內只能引用其他 Prompt 和 `schemas`。
- **前端**　[模組清單](../../apps/web/qa/module-boundaries.mjs)將同在 `components` 的閱讀、整理、編輯、比對、擬稿與語音分開。新增核心元件時登記所屬功能。其他功能優先用 `entry` 公開入口，引用 `internal` 須審查，包括型別與延遲載入。既有的[跨模組引用](../../apps/web/qa/module-edges.json)只適用於列出的呼叫端。`[type]` 限純型別，改為執行時引用要重新審查。
- **審核**　[跑邊界檢查](../../CONTRIBUTING.md#check-module-boundaries)。循環或違反依賴方向時先修正。若改一條規則要同步改多處，或難以單獨驗證，說明原因與下一步。檔案行數只作為查找線索。

## 實作與測試入口

| 要核對的行為 | 實作 | 可重跑的依據 |
| --- | --- | --- |
| 文字工作台、資料庫與 ChatGPT 登入 | [啟動設定](../../apps/api/meethen/text_workspace.py) | [工作台測試](../../tests/test_text_workspace.py) |
| 個人化與模型清單 | [設定入口](../../apps/api/meethen/workspace_controls.py) · [偏好與版次](../../apps/api/meethen/workspace_preferences.py) · [服務連線](../../apps/api/meethen/workspace_providers.py) · [模型解析](../../apps/api/meethen/workspace_catalog.py) · [本機檔案](../../apps/api/meethen/model_files.py) · [載入排程](../../apps/api/meethen/workspace_resources.py) | [設定、連線與隔離](../../tests/test_workspace_controls.py) · [編輯與預覽](../../apps/web/src/pages/PreferencesPage.test.tsx) |
| 工作台轉錄與續跑 | [逐場確認](../../apps/api/meethen/speech_options.py) · [服務控制](../../apps/api/meethen/speech_service.py) · [音訊傳輸](../../apps/api/meethen/speech_transport.py) · [工作與留存](../../apps/api/meethen/speech_jobs.py) · [原稿提交](../../apps/api/meethen/transcript_store.py) | [中斷與重試](../../tests/test_workspace_speech.py) · [匯入確認](../../apps/web/src/components/RecordingDialog.test.tsx) · [合成影音](../../apps/web/qa/workspace_speech.py) |
| 選取與查來源 | [閱讀狀態](../../apps/web/src/components/meetingReading.ts) · [原段核對](../../apps/api/meethen/local_passages.py) · [對話](../../apps/web/src/components/MeetingAssistant.tsx) · [上次說法](../../apps/web/src/components/PreviousEvidence.tsx) | [瀏覽器](../../apps/web/qa/meeting-layout.mjs) · [選句](../../apps/web/qa/meeting-reading.mjs) |
| 重開單場、跨場對照或案件查找 | [閱讀座標](../../apps/web/src/readingPlace.ts) · [位置恢復](../../apps/web/src/components/useReadingPlace.ts) · [對照原句](../../apps/web/src/components/LocalReviewItems.tsx) · [案件搜尋](../../apps/web/src/pages/WorkspacePage.tsx) | [接續閱讀](../../apps/web/qa/continue-reading.mjs) · [跨場對照](../../apps/web/src/components/LocalReview.test.tsx) · [案件回訪](../../apps/web/qa/workspace-scenarios.mjs) |
| 會議對話、索引與提醒 | [資料操作](../../apps/api/meethen/assistant_data.py) · [版本索引](../../apps/api/meethen/knowledge.py) | [範圍與續行](../../tests/test_assistant.py) · [會議對話](../../apps/web/src/components/MeetingAssistant.test.tsx) |
| 改稿與衝突 | [差異](../../apps/web/src/components/revisionText.ts) · [復原](../../apps/web/src/components/useRevisionHistory.ts) · [重套](../../apps/web/src/components/minutesRevisions.ts) | [版次與手稿](../../apps/web/src/components/MinutesRevisions.test.tsx) |
| 整理範圍、共用版本、引用與手改 | [整理流程](../../apps/api/meethen/minutes_workflow.py) · [儲存](../../apps/api/meethen/meeting_minutes.py) | [版本與授權](../../tests/test_meeting_organize_review.py) · [畫面](../../apps/web/src/components/MeetingOrganize.test.tsx) |
| 筆記與跨場對照 | [挑選原句](../../apps/api/meethen/local_comparison.py) · [範圍與來源](../../apps/api/meethen/local_review.py) · [逐次授權與追問](../../apps/api/meethen/comparison_dialogue.py) | [比對反例](../../tests/test_local_comparison.py) · [預覽與重驗](../../tests/test_local_review.py) · [畫面](../../apps/web/src/components/LocalReview.test.tsx) |
| 模型選擇與原話擬稿 | [模型偏好](../../apps/web/src/components/useDraftModel.ts) · [擬稿](../../apps/api/meethen/draft_assistant.py) | [擬稿](../../tests/test_draft_assistant.py) |
| 模型指令與回覆 | [目的地](../../apps/api/meethen/draft_models.py) · [寫作偏好](../../apps/api/meethen/ai/prompts/preferences.py) · [Prompt](../../apps/api/meethen/ai/prompts) · [Agent](../../apps/api/meethen/ai/agents) · [Responses](../../apps/api/meethen/ai/responses.py) · [其他服務](../../apps/api/meethen/ai/generation.py) | [串流與格式](../../tests/test_workspace_generation.py) · [離線重播](../../scripts/evaluate_prompts.py) · [反例](../../tests/test_minutes_prompt_replay.py) |
| 生成中閱讀與右欄 | [正文擷取](../../apps/api/meethen/ai/live_text.py) · [授權與串流](../../apps/api/meethen/draft_stream.py) · [顯示](../../apps/web/src/components/livePreview.ts) · [右欄](../../apps/web/src/components/meetingTools.css) | [分段輸出](../../tests/test_live_text.py) · [中斷與解碼](../../apps/web/src/components/livePreview.test.ts) · [桌面位置](../../apps/web/qa/minutes-range.mjs) |
| 資料表與備份 | [表格註冊](../../apps/api/meethen/table_registry.py) · [遷移](../../alembic/versions) | [升級](../../tests/test_schema_paths.py) · [復原](../../tests/test_backup.py) |
| 選用錄音服務 | [背景工作](../../apps/api/meethen/worker.py) · [預覽](../../apps/api/meethen/analysis_preview.py) · [快取](../../apps/api/meethen/analysis_cache.py) | [外送預覽](../../tests/test_analysis_preview.py) |

## 維護時不能破壞的行為

- **原文與版本**　文字工作台用單機 SQLite。整理稿明確儲存後才寫入 `meeting_minutes`。手動修訂核對最新版本與原段，保留舊版和引用。原文、手寫筆記、正式工作各自保存。
- **暫時顯示**　整理、會議對話和跨場比對都支援串流。用 `Accept: application/x-ndjson` 請求串流，沒有預覽時仍回 JSON。`text` 只含該欄位目前的正文，逐次查授權，資料有更新時重查來源。`error`、取消或未收到完整結尾都要清除預覽。只有核對後的 `result` 能進入後續操作或對話歷史。
- **生成與採用**　Prompt 定義指示與格式，Agent 核對回傳結構與引文，業務模組重查權限、選段、版本與授權。追問建議若引用其他原話，不能套入原引文。憑證與未採用建議不寫入整理稿。
- **目的地與偏好**　工作台預設提供設定、模型與轉錄路由。工作台提供 ChatGPT 登入入口，未連接時查詢狀態不會建立帳號庫。受管語音與文字模型共用 vLLM 映像、資源排程與卸載規則。語音匯入必須綁定模型識別碼和版本，舊工作不會自動改送其他模型。外觀保留在瀏覽器，ChatGPT 預設型號由工作庫依帳號保存。文字生成重驗工作庫偏好版次與連線版本或登入狀態，附寫作偏好、預設模板及完整詞庫。模板不能擴張證據範圍或更改必要欄位。
- **手動會議任務**　[官方命令列工具](../../apps/api/meethen/meeting_clients.py)執行[整理、文字校對、問答與對照](../../apps/api/meethen/ai/assignments.py)。[模型目錄](../../apps/api/meethen/workspace_catalog.py)只在記憶體保留連線，列出模型時不啟動工具，預設與背景作業無法選用。[跨場搜尋](../../apps/api/meethen/assistant_runtime.py)每次核准後先請工具選詞，由工作台在核准範圍內查找，再交付摘錄供回答。工具沒有工作庫查詢介面。[測試](../../tests/test_minutes_clients.py)核對範圍、撤銷、目的地與儲存。
- **語音與留存**　工作鎖隔離轉錄佇列與完整錄音 worker。`pipeline_jobs.speech_config` 保存逐場模型快照、勾選的詞名及講者選項，不存金鑰。遠端轉錄須核對本次錄音，批次只涵蓋列出的新檔案，分段傳送音軌。同名字幕與影音各一份才自動配對。服務中斷後，外送或結果不明的工作須重驗原設定和本次重試確認。已完成的分段保存在本機，正式原稿提交後才可引用。無法續跑時，`speech_restart` 核對來源、工作狀態、指定模型及同意，再於原會議重轉。轉錄完成只清除草稿，保留影音檔。手動刪除前先記錄刪除意圖，重啟時可接續。整場分析另用獨立資料庫。
- **設定還原**　[建立備份與還原](../../apps/api/meethen/backup.py)都要停用副本內的服務連線、移除憑證參照並重建連線版本。模型檔與 Windows 認證管理員的金鑰另行管理。
- **分頁狀態**　[整理進度](../../apps/web/src/components/minutesJobs.ts)和未送出的問題屬於當次分頁。每場的私人問答在成功後才存入本機 assistant_turns。重新載入不重送。文章定位只記識別碼、版次、段號或時間，不把對話寫入瀏覽器儲存。伺服器逐次重查範圍與版本。重新對照時，先核對本機可見範圍。
- **回退**　登出 ChatGPT 後仍能讀寫已存稿。[初始遷移](../../alembic/versions/20261217_0002_initial.py)只允許空庫降級。初始遷移只用於空庫。工作台與備份只接受[目前結構](../../alembic/versions/20261218_0004_processing.py)。Alembic 管理的工作庫須先升級到 20261218_0004。對話與索引隨會議刪除，私人提醒解除連結。遇其他不相容或不完整結構會停止啟動。請保留原庫，在相容版本中另選新目錄[還原並核對](../zh-TW/guide/backup.md)。

如需查模組與行數，執行 `python scripts/architecture_audit.py` 產生本機報告 `.cache/architecture.md`。依賴方向與循環由測試另行檢查。

[工程驗證](../../CONTRIBUTING.md#check-public-contracts-and-browser-workflows)
