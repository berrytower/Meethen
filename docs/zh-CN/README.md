# Meethen

[English](../../README.md) · **简体中文** · [繁體中文](../zh-TW/README.md)

**让 AI 整理会议纪要，点开引用就能核对原话。**

Meethen 是一款开源的 Windows AI 会议助手，会议资料保存在本地。将录音转成文字或粘贴转写稿后，就能用本地或云端的大语言模型（LLM）整理要点、决议和待办事项。想知道决议后来是怎么改的，可以搜索历次会议，对照当时的发言。

**v0.1.0 开发预览版** · [在 Windows 上运行](#start) · [试用两场示例会议](#sample) · [操作指南](#guide)

![左侧是会议摘要，右侧列出两段原话。销售提议扩大试点，主持人表示今天不表决。](../images/zh-CN/meeting.png)

*图中是 5 月 13 日虚构会议的纪要示例。想让 AI 整理示例转写稿，请先[连接文字模型](guide/preferences.md#services)。*

<a id="start"></a>

## 在 Windows 上运行

试用示例无需账号、API 密钥或 GPU。请在自己的电脑上使用，只允许本机访问。

**首次安装**　准备 Python 3.12、uv、Node.js 22 和 pnpm 10.30.1。完整解压源码 ZIP 或克隆仓库，在含有 `pyproject.toml` 的文件夹打开 PowerShell。首次安装需要联网。

```powershell
uv sync --frozen
pnpm --dir apps/web install --frozen-lockfile
pnpm --dir apps/web build
```

**每次启动**　在同一文件夹执行以下命令，核对终端显示的网址和数据库，再打开[我的工作台](http://127.0.0.1:8411/desk)。

```powershell
.\.venv\Scripts\python.exe -m meethen.text_workspace
```

退出前先保存各标签页的修改，等后台任务完成，再回到终端按 Ctrl+C。

<a id="sample"></a>

## 有人提议扩大试点，会上通过了吗？

在工作台选择 **加入会议 → 粘贴文字记录 → 试用示例会议 → 加入这两场会议**。

搜索“试点”，对照两场会议的原话，再把第二场提到的“补充成本估算”加到待办里。[跟着截图操作](operations/samples.md)

**如果已连接模型**，打开 5 月 13 日的会议，让 AI [生成会议纪要](guide/notes.md#draft)。在摘要旁点击“查看原话”，核对主持人当时是怎么回应这项提议的。

<a id="guide"></a>

## 操作指南

| 我想做什么 | 从这里开始 |
| --- | --- |
| 导入自己的资料 | [粘贴文字或批量导入](guide/import.md) · [配对字幕](guide/import.md#batch) · [转写录音或视频](guide/import.md#speech) |
| 整理会议记录 | [写笔记](guide/notes.md) · [校对转写稿](guide/notes.md#check) · [核对 AI 整理稿](guide/notes.md#draft) · [导出 Markdown](guide/notes.md#export) |
| 跟进工作 | [跨会议搜索](operations/samples.md#search) · [更新待办](operations/samples.md#tasks) · [对照历史记录](operations/samples.md#compare) |
| <a id="services"></a>使用语音或 AI | [连接服务](guide/preferences.md#services) · [设置语言](guide/preferences.md#languages) · [向 AI 提问](guide/notes.md#chat) |
| <a id="data"></a>管理本地数据 | [数据位置](guide/backup.md#location) · [备份与恢复](guide/backup.md) · [删除录音](guide/import.md#remove) |

文字、字幕、笔记、搜索和待办可在本地使用。语音转写和 AI 需另接服务，使用远程服务前请[核对发送内容](guide/preferences.md#privacy)。原音复听和声音比对仍属实验功能。

这是我利用业余时间维护的个人项目，没有固定更新计划。预览版的数据格式可能变化，升级前请[先备份](guide/backup.md)。Linux 和 macOS 尚未充分测试。

[反馈问题或提交修改（英文）](../../CONTRIBUTING.md) · [私下报告安全问题（英文）](../../SECURITY.md#report-a-concern-privately) · [MIT 许可](../../LICENSE) · [第三方声明](../../THIRD_PARTY.md)
