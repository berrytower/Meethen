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
| An API key | Add a provider connection and enable it. API credentials, usage and billing are separate from a subscription. |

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
