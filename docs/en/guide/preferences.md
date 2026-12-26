# Set up services and languages

**English** · [简体中文](../../zh-CN/guide/preferences.md) · [繁體中文](../../zh-TW/guide/preferences.md)

Text and captions work without a service. Choose a **speech model** to transcribe recordings and a **text model** for proofreading, minutes and chat. You can use either one on its own.

<a id="services"></a>

## Connect a service

Open [System and data](http://127.0.0.1:8411/system). Pick the setup that matches what you have, then choose defaults in [Preferences](http://127.0.0.1:8411/preferences).

| What you have | Where to start |
| --- | --- |
| An existing text or speech service | [Connect an existing service](http://127.0.0.1:8411/system#providers). Enter the OpenAI-compatible base URL and the server’s model ID. Local examples are `http://127.0.0.1:8002/v1` for text and `http://127.0.0.1:8001/v1` for speech. Other hosts require HTTPS and count as remote, even on a LAN. |
| A Windows PC with a compatible NVIDIA GPU | [Set up local models](http://127.0.0.1:8411/system#models). With WSLC ready, run `./scripts/wslc.ps1 runtime` in PowerShell 7 to build the [shared vLLM image (Traditional Chinese)](../../zh-TW/operations/recording.md#workspace-speech). Register or download weights in advanced settings. Automatic speech selection covers desk-managed models only. |
| A ChatGPT subscription | Choose **Connect ChatGPT subscription** for text proofreading, minutes and chat. Check the account and available models. Audio review needs a separate setup. |
| A personal Claude subscription | Install the latest native [Claude Code](https://code.claude.com/docs/en/setup). Run `claude auth login` in a terminal, then check `claude auth status`. |
| Gemini through Google Antigravity | Install the latest [Antigravity CLI](https://antigravity.google/docs/install/?tab=cli). Run `agy login` with a personal Gmail account, then check `agy login --status` and `agy models`. |
| An API key | Add a provider connection and enable it. API credentials, usage and billing are separate from a subscription. |

### Use a subscription for meeting minutes

**ChatGPT, Claude and Gemini have not been tested with live subscriptions.** Tests use simulated responses. Connection checks cannot confirm model access, quota or billing. Sign in to ChatGPT through [OpenAI authorization](https://developers.openai.com/siwc/token-sharing-open-source/).

Claude Code and Antigravity handle text tasks you start manually. Install and sign in as the same OS user running Meethen. If the native CLI is missing, check its installation directory or PATH and restart Meethen.

1. Under [AI services](http://127.0.0.1:8411/system#providers), connect the CLI and verify the account. Meethen stops if it cannot identify the personal account or Gemini model. There is no automatic API fallback.
2. Choose a model in the minutes, proofreading, meeting chat, search and Q&A, or comparison panel. These clients are unavailable for defaults, background tasks, local-only meetings and audio.
3. Review the scope. Proofreading sends text only and may use several batches. To compare specific meetings, select them under **Local comparison**, then choose **Compare now → Compare with AI**. Pick a model and check the quotes to share. When following up, check whether earlier exchanges are included. Minutes, comparisons and answers can include writing preferences, the selected template and the full glossary. Minutes and answers can also include speakers, dates and timestamps. Check suggestions and citations before using them.
4. Keep the same account throughout the task. Meethen checks the account before sending and after receiving a reply but cannot lock the CLI sign-in. Disconnect when finished. The CLI stays signed in. Reconnect after restarting Meethen or switching accounts.

**Check subscription restrictions before letting AI search other meetings.** Your consent lets Meethen run one search and send excerpts. The provider’s terms still apply.

- [Anthropic](https://code.claude.com/docs/en/legal-and-compliance) allows personal sign-in to the unmodified Claude Code client but restricts third parties from using your subscription on your behalf. Its [consumer terms](https://www.anthropic.com/legal/consumer-terms) restrict automated access without express permission. Meethen has not verified that your plan permits this automated search. Violations may restrict access.
- [Google](https://antigravity.google/terms/) permits invoking the unmodified Antigravity CLI for tasks but prohibits turning it into a general model backend for external agents or other apps. Violations may suspend Antigravity access.

**Review what gets sent.** In meeting chat, expand the scope to search other meetings. This covers eligible meetings in the current case, or the workspace when opened outside a case. By default, you review the list and approve each turn. The first request uses only your question to choose search terms. Meethen searches locally and sends up to 16 matching excerpts with the approved context for a second request. Matches can reveal sensitive information from other meetings. Two requests can use more quota. Stopping cannot recall sent data. To review individual quotes, use the comparison panel instead.

**Hide repeated reminders.** On the confirmation screen, select **Don't show … again** and confirm the search. This browser remembers Claude and Gemini separately. Future searches show a short cloud notice. **Search and send** or Enter sends excerpts without a second confirmation. You still choose whether to search other meetings in each new chat. To restore subscription and privacy reminders, use **Restore … search reminders** under the chat scope or the provider in **AI services**.

Check [Claude Code](https://code.claude.com/docs/en/legal-and-compliance) usage settings for paid credits. [Antigravity limits](https://antigravity.google/docs/plans/) can differ from Gemini chat limits. Meethen requests that Antigravity disable extra AI credit use. The client may retain task history. Check client extensions and data settings before sending.

### Check a connection

Refreshing the model list checks discovery only. For compatible APIs or external vLLM, choose **Test model** and preview the fictional example. Confirm to test streaming and then structured text output. The provider may charge for both calls. This check covers neither speech nor tool use. Automated service tests use simulated responses. They do not verify live audio support.

<a id="languages"></a>

## Choose languages independently

- **Interface.** The browser remembers your choice beside the Meethen logo. The default follows the browser. Changing it leaves existing content intact. Chinese searches also try the other script locally. Verify names in the original passage.
- **AI responses.** The default follows the interface. In Preferences, select a language or follow the source. For mixed or unclear material the prompt falls back to the task language. Override it for a single request in the model picker. Check the preview again after a change. Results depend on the model.
- **Speech.** Set the spoken language and Chinese transcript script separately. New workspaces opened in English keep the recognizer’s script. A Chinese interface initially selects its matching script. Older workspaces keep Traditional Chinese. Changing the interface later leaves this setting intact. The script choice affects new transcriptions only.

<a id="privacy"></a>

## What reaches the provider?

With local transcription and remote text generation, the recording stays on your computer **while remote audio review is off**. Text still goes to the remote model. Check each destination separately.

| Operation | Material sent to the chosen service |
| --- | --- |
| Text generation | Selected material, writing preferences, custom instructions, template and glossary. Chat can include recent exchanges. |
| Remote transcription | The complete audio track of each confirmed recording, sent in parts with language settings and selected terms. |
| Audio review, off by default | Clips up to 30 seconds each, their transcripts and nearby text from the same meeting. This text can extend beyond your selection. |

**Use Codex for audio review…** checks the local Codex account and available models. Starting the review sends the clips and context to OpenAI through Codex and may use subscription quota. Meethen requests temporary sessions and saves findings locally. You can also configure an audio-capable API. [Audio review setup (Traditional Chinese)](../../zh-TW/operations/recording.md#講者與複聽)

Interactive text generation waits until the model finishes or you stop it. Network errors and provider limits can interrupt a request. Stopping cannot recall sent material. [Privacy and reporting](../../../SECURITY.md#protect-meeting-material)

[User guides](../../../README.md#user-guides) · [Transcribe a recording](import.md#speech) · [Review minutes](notes.md#draft) · [Separate recording deployment and data store (Traditional Chinese)](../../zh-TW/operations/recording.md)
