# 连接服务和设置语言

[English](../../en/guide/preferences.md) · **简体中文** · [繁體中文](../../zh-TW/guide/preferences.md)

文字和字幕不需要服务。转写录音需要**语音模型**，校对、整理和问答需要**文字模型**。两种模型可以单独使用。

<a id="services"></a>

## 选择连接方式

打开[系统与数据](http://127.0.0.1:8411/system)，根据已有条件选择一种方式，再到[个人化](http://127.0.0.1:8411/preferences)选择默认模型。

| 已有条件 | 怎么连接 |
| --- | --- |
| 已运行的文字或语音服务 | 选择 [连接已有服务](http://127.0.0.1:8411/system#providers)，填写兼容 OpenAI 的基础网址和模型 ID。例如本地文字服务 `http://127.0.0.1:8002/v1`，语音服务 `http://127.0.0.1:8001/v1`。其他主机需要 HTTPS，局域网也按远程处理。 |
| 有兼容 NVIDIA GPU 的 Windows 电脑 | 打开[本地模型设置](http://127.0.0.1:8411/system#models)。准备好 WSLC 后，在 PowerShell 7 执行 `./scripts/wslc.ps1 runtime`，按[部署说明（繁体中文）](../../zh-TW/operations/recording.md#workspace-speech)构建共用的 vLLM 镜像，再登记或下载模型权重。 |
| ChatGPT 订阅 | 选择 **连接 ChatGPT 订阅**，核对账号和模型。可用于文字校对、整理和问答。原音复听需要另行设置。 |
| Claude 个人订阅 | 按照 [Claude Code 官方指南](https://code.claude.com/docs/en/setup)安装最新版原生程序。在终端执行 `claude auth login`，以个人方案登录，再用 `claude auth status` 核对。 |
| 通过 Google Antigravity 使用 Gemini | 安装最新版 [Antigravity CLI](https://antigravity.google/docs/install/?tab=cli)。在终端执行 `agy login`，使用个人 Gmail 账号，再用 `agy login --status` 和 `agy models` 核对。 |
| API 密钥 | 添加服务商连接并启用。API 和订阅使用不同的凭据，费用和额度分开计算。 |

更新模型列表只能查询型号。兼容 API 或外部 vLLM 的文字模型可选择 **测试模型**，先预览虚构示例，确认后测试流式文字和结构化输出。服务商可能收取两次请求的费用。此操作不测试语音或工具调用。

### 使用订阅整理会议

**ChatGPT、Claude 和 Gemini 均未以真实订阅实测。** 测试使用模拟回复。账号连接成功无法保证可用模型、额度或费用。ChatGPT 使用 [OpenAI 官方授权](https://developers.openai.com/siwc/token-sharing-open-source/)。

Claude Code 和 Antigravity 仅用于你手动发起的文字任务。请在运行 Meethen 的同一台电脑上，以同一系统用户安装并登录。找不到原生程序时，检查默认安装位置或 PATH，重启 Meethen 后再试。

1. 前往[系统与数据 → AI 服务](http://127.0.0.1:8411/system#providers)，点击“连接”并核对账号。无法确认个人账号或 Gemini 型号时会停止，不会自动改用 API。
2. 在整理、AI 校对、会议对话、搜索与 AI 问答或跨会议对照的“AI 模型”中选择 Claude Code 或 Google Antigravity。两者均不能设为默认模型，也不用于后台任务、仅限本地的会议或复听。
3. 核对本次范围。校对只发送文字，长文可能分批。比较指定会议时，在“本地对照”中选择会议，点击“开始对照 → 请 AI 比对”，选择模型并勾选要发送的引文。追问时注意是否附带以往问答。整理、比对和问答可能附带写作偏好、所用模板和完整词库，整理和问答还可能包含发言人、日期及时间。检查建议和引用后再采用。
4. 执行期间请勿切换账号。Meethen 会在发送前和收到回复后核对账号，但无法锁定官方工具的登录状态。用完点击“断开连接”，官方工具仍会保持登录。重启 Meethen 或更换账号后需重新连接。

**让 AI 搜索其他会议前，请先核对订阅授权。** 勾选同意只授权 Meethen 执行本次搜索并发送摘录，无法取代服务商的许可。

- [Anthropic](https://code.claude.com/docs/en/legal-and-compliance) 允许本人登录原版 Claude Code，但限制第三方代用个人订阅。[个人方案条款](https://www.anthropic.com/legal/consumer-terms)限制未经明确允许的自动访问。Meethen 尚未确认你的方案允许这项自动搜索。违规可能导致使用权受限。
- [Google](https://antigravity.google/terms/) 允许调用原版 Antigravity CLI 执行任务，但禁止将它用作外部代理或其他程序的通用模型服务。违规可能导致 Antigravity 使用权暂停。

**确认发送范围。** 在“会议对话 → 范围”勾选搜索其他会议。从案件进入时仅搜索该案件，否则覆盖工作库内可用的会议。默认每轮都要核对列表并勾选同意。第一个请求只用问题选关键词。Meethen 在本地搜索，再把最多 16 条匹配摘录连同本次批准的上下文交给官方工具回答。摘录可能含有其他会议的机密，两次请求也可能占用更多额度。停止操作无法撤回已发送的内容。若要逐段检查外发文字，请使用指定会议和引文的对照。

**以后不再提醒。** 在跨会议搜索确认页面另勾选“以后不再提醒”，点击“确认送出”后，这个浏览器会分别记住 Claude 和 Gemini 的选择。下次开启跨会议搜索时只显示简短的外发提示。点击“搜索并发送”或按 Enter 就会搜索并发送摘录，不再另行确认。新对话仍须手动开启跨会议搜索。要恢复授权和隐私提醒，可在“会议对话 → 范围”或“系统与数据 → AI 服务”点击对应服务的“恢复搜索提醒”。

请先检查 [Claude Code](https://code.claude.com/docs/en/legal-and-compliance) 的付费额度设置。Gemini 适用 [Antigravity 方案](https://antigravity.google/docs/plans/)，额度可能与 Gemini 聊天不同。Meethen 要求 Antigravity 关闭超额使用 AI 点数，官方工具仍可能保留任务记录。请检查扩展和数据设置。

<a id="languages"></a>

## 分别设置语言

- **界面语言**　默认跟随浏览器。在侧栏 Meethen 旁切换，选择保存在当前浏览器。已保存的内容保留原文。搜索中文时也会在本地尝试另一种字形，请回到原文核对姓名。
- **AI 回复语言**　默认跟随界面。可在个人化中指定语言或跟随原文，在模型选择器中单独调整本次任务。原文混杂或不明确时，提示模型使用本次任务语言。请求变更后请重新核对预览。实际效果取决于模型。
- **录音语言与中文转写稿字形**　录音语言默认自动识别，也可指定。字形可保留识别结果或选简体、繁体，只影响新转写。新工作库根据首次使用的中文界面选择字形，英文界面保留识别结果。旧工作库沿用繁体处理，切换界面不会改变设置。

<a id="privacy"></a>

## 哪些内容会发送给服务商？

本地转写配合远程文字模型时，**关闭远程复听**可以让录音留在本机，文字仍会发送给远程服务。请分别核对每项操作的目的地。

| 操作 | 发送内容 |
| --- | --- |
| 文字生成 | 所选内容、写作偏好、自定义指令、模板和术语表。对话还可能包含最近的问答。 |
| 远程转写 | 已确认录音的完整音轨，分段发送，另附语言设置和所选词汇。 |
| 原音复听，默认关闭 | 每段最长 30 秒的音频、对应的文字和同场会议的上下文。附近的文字可能超出所选范围。 |

复听可以使用已登录 ChatGPT 的本地 Codex 或支持音频的 API。选择 Codex 开始复听会通过 Codex 向 OpenAI 发送片段和上下文，可能消耗订阅额度。结果保存在本机。停止请求无法撤回已发送的内容。详见[原音复听设置（繁体中文）](../../zh-TW/operations/recording.md#講者與複聽)。

[返回操作指南](../README.md#guide) · [转写录音](import.md#speech) · [核对整理稿](notes.md#draft)
