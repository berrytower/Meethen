# 备份和恢复工作台

[English](../../en/guide/backup.md) · **简体中文** · [繁體中文](../../zh-TW/guide/backup.md)

[数据位置](#location) · [创建备份](#backup) · [恢复到新目录](#restore)

<a id="location"></a>

## 数据存在哪里？

从源码启动时，默认数据目录 `Meethen-data` 与源码目录同级。数据库在 `workspace/meethen.db`，请核对终端显示的实际路径。安装 Python 包后从其他位置运行，默认数据目录位于用户主目录。

| 目录 | 内容 |
| --- | --- |
| `workspace` | 数据库、音视频、附件和处理进度 |
| `models` | 下载的模型 |
| `backups` | 可以存放手动备份，重要资料请在另一块磁盘上再留一份 |
| `temp`、`cache`、`logs` | 上传临时文件、缓存和日志 |
| `runtime` | 可选的容器数据，需另行设置 WSLC |

- 使用 `--root` 或 `MEETHEN_ROOT` 指定数据根目录，使用 `--models-dir` 或 `MEETHEN_MODELS_DIR` 指定模型目录。命令行参数优先。更改路径只会切换位置，不会搬移文件。
- 单独指定 `--store` 时，工作库和模型都独立存放。要共用模型，请同时指定 `--root` 或 `--models-dir`。
- 默认端口为 `8411`。同时运行另一个工作台时，请使用不同的工作库和 `--port`。添加资料前先核对网址。

<a id="backup"></a>

## 创建并验证备份

**备份未加密。** 可能包含录音、声音样本、笔记、粘贴的密钥和订阅连接标识符。恢复旧备份可能带回已经删除的音视频和声音样本。

- **会保留**　已保存的会议对话、笔记、待办和关联的音视频。
- **不会转移**　未保存的修改、本地对照结果、临时音频片段、模型权重、运行环境、登录令牌和服务密钥。请先把要保留的结论写进笔记并保存。

1. 保存所有修改，记下一场会议和一条待办，便于恢复后核对。停止工作台和其他写入。
2. 在原来的源码目录打开 PowerShell。在已有的私人备份目录下选一个**尚不存在**的文件夹。以下示例适用于默认工作库。如果启动时指定了 `--root`、`--store` 或 `--database`，请在 `create` 命令中附上同样的参数。
3. 执行以下命令。备份工具会显示繁体中文，看到“備份驗證通過”后，核对备份时间、会议数和文件数。验证失败时保留原库，停止切换。请完整复制备份文件夹，在另一块磁盘上保存一份。

```powershell
$copy = '../Meethen-data/backups/before-upgrade'
.\.venv\Scripts\python.exe -m meethen.backup create $copy --desk
if ($LASTEXITCODE -ne 0) { throw '备份失败' }
.\.venv\Scripts\python.exe -m meethen.backup verify $copy
```

<a id="restore"></a>

## 恢复到新目录

使用相同版本的程序，保持工作台关闭，在同一 PowerShell 窗口继续操作。备份位置变动时，先把 `$copy` 改为实际路径。目标目录必须尚不存在。旧库若仍使用绝对路径，请先在原位置备份。

```powershell
$new = '../Meethen-data/restored-workspace'
.\.venv\Scripts\python.exe -m meethen.backup verify $copy
if ($LASTEXITCODE -ne 0) { throw '验证失败' }
.\.venv\Scripts\python.exe -m meethen.backup restore $copy $new
if ($LASTEXITCODE -ne 0) { throw '恢复失败' }
.\.venv\Scripts\python.exe -m meethen.text_workspace --store $new
```

核对新数据库路径，再检查笔记、待办进度和录音。以后打开这份副本时也要指定 `--store $new`。恢复后自动处理和服务连接已关闭，请逐一核对后再启用。确认副本可用前请保留原库。

[返回操作指南](../README.md#guide) · [升级中断后的恢复步骤（繁体中文）](../../zh-TW/guide/backup.md) · [服务设置](preferences.md)
