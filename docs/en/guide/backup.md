# Back up and restore the desk

**English** · [简体中文](../../zh-CN/guide/backup.md) · [繁體中文](../../zh-TW/guide/backup.md)

[Find the data](#location) · [Make a backup](#backup) · [Restore a copy](#restore)

<a id="location"></a>

## Find your data

When running from source, look for `../Meethen-data/workspace/meethen.db` beside the project folder. Replacing the source leaves that folder intact. An installed package defaults to `Meethen-data` under your home directory. Check the actual database path in the terminal.

| Location under Meethen-data | Contents |
| --- | --- |
| workspace | SQLite database, managed media, attachments and work in progress |
| models | Downloaded model files shared by workspaces using this root |
| backups | Suggested destination for manual snapshots. Keep another copy on a different disk. |
| temp, cache, logs | Local temporary uploads, cached files and diagnostic output |
| runtime | Optional Windows container storage. Configure WSLC separately before building. |

- Set `--root` or `MEETHEN_ROOT` for the data root. For a separate model disk use `--models-dir` or `MEETHEN_MODELS_DIR`. Command-line flags take priority. Changing a path selects a location without moving files.
- Using `--store` alone isolates both the workspace and models. To share weights, specify `--root` alongside `--store` or pass `--models-dir` explicitly. Keep credentials in your private user profile.
- The default port is `8411`. If you run a second desk, choose both a separate store and a different `--port`. Check the address before adding material.

<a id="backup"></a>

## Make and verify a backup

**Backups are unencrypted.** They can include recordings, voice samples, notes, pasted secrets and subscription connection identifiers. Restoring an older backup can bring back deleted media and voice samples.

- **Included** — saved meeting chats, notes, tasks and linked media.
- **Excluded** — unsaved changes, local comparison results, temporary audio segments, model weights, runtimes, sign-in tokens and service keys. Save important conclusions in your notes first.

1. Save all edits. Note one meeting and a task you can check later. Stop the desk and other writers.
2. Open PowerShell in the original project folder. Choose a **new** folder under an existing private backup directory. This example uses the default desk. For custom storage, repeat the same `--root`, `--store` or `--database` options on `create`.
3. Run the commands below. The backup tool prints Traditional Chinese. Look for `備份驗證通過` (verification passed) and check the time, meeting count and files. If verification fails, keep the original and stop. Keep a second copy of the entire backup on another disk.

```powershell
$copy = '../Meethen-data/backups/before-upgrade'
.\.venv\Scripts\python.exe -m meethen.backup create $copy --desk
if ($LASTEXITCODE -ne 0) { throw 'Backup failed' }
.\.venv\Scripts\python.exe -m meethen.backup verify $copy
```

<a id="restore"></a>

## Restore to a new folder

Use the same app version. Keep the desk stopped and use the same PowerShell window. If you moved the backup, set `$copy` to its new location. Choose a destination that does not exist. For older workspaces with absolute media paths, back up at the original location first.

```powershell
$new = '../Meethen-data/restored-workspace'
.\.venv\Scripts\python.exe -m meethen.backup verify $copy
if ($LASTEXITCODE -ne 0) { throw 'Verification failed' }
.\.venv\Scripts\python.exe -m meethen.backup restore $copy $new
if ($LASTEXITCODE -ne 0) { throw 'Restore failed' }
.\.venv\Scripts\python.exe -m meethen.text_workspace --store $new
```

Check the new database path, then compare the saved note, task history and media. Use `--store $new` again to open this copy. Automatic processing and service connections are disabled on restore. Review the settings before enabling any connections. Keep the original until you have checked the copy.

[User guides](../../../README.md#user-guides) · [Recovery after an interrupted upgrade (Traditional Chinese)](../../zh-TW/guide/backup.md) · [Service settings](preferences.md)
