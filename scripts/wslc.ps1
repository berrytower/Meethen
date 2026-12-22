#requires -Version 7.0
[CmdletBinding()]
param(
    [ValidateSet('up', 'down', 'status', 'logs', 'build', 'runtime', 'check')]
    [string]$Action = 'status',
    [ValidateSet('app', 'worker', 'asr', 'agent')]
    [string]$Service = 'app',
    [string]$ConfigPath = "$PSScriptRoot/../infra/wslc/shared-gpu.psd1",
    [int]$ReadyTimeoutSeconds = 1800,
    [switch]$SkipBuild,
    [switch]$SkipQwen
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$config = Import-PowerShellDataFile -LiteralPath $ConfigPath
$prefix = 'meethen-'
$network = 'meethen-inference'
$owner = 'io.meethen.managed=wslc'
$cache = Join-Path $root 'models/huggingface'
$data = Join-Path $root 'data'
$speakerCache = Join-Path $root 'models/pyannote'

function Invoke-Wslc([string[]]$Arguments) {
    & wslc @Arguments
    if ($LASTEXITCODE -ne 0) { throw "wslc failed ($LASTEXITCODE): $($Arguments -join ' ')" }
}

function Get-Container([string]$Name) {
    $raw = & wslc inspect --type container $Name 2>$null
    if ($LASTEXITCODE -ne 0) { return $null }
    return @($raw | ConvertFrom-Json)[0]
}

function Assert-Owned($Container) {
    if ($Container.Config.Labels.'io.meethen.managed' -ne 'wslc') {
        throw "Container $($Container.Name) is not managed by this script. Refusing to change it."
    }
}

function Start-ServiceContainer([string]$Name, [string[]]$Options, [string]$Image, [string[]]$Command) {
    $arguments = @('run', '-d', '--name', $Name, '--label', $owner, '--network', $network) + $Options + @($Image) + $Command
    $signature = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData(
        [Text.Encoding]::UTF8.GetBytes(($arguments | ConvertTo-Json -Compress))))
    $existing = Get-Container $Name
    if ($null -ne $existing) {
        Assert-Owned $existing
        if ($existing.Config.Labels.'io.meethen.signature' -ne $signature) {
            throw "Configuration changed for $Name. Run down, then up to recreate containers (data is kept)."
        }
        if (-not $existing.State.Running) { Invoke-Wslc @('start', $Name) }
        return
    }
    $arguments = @('run', '--label', "io.meethen.signature=$signature") + $arguments[1..($arguments.Length - 1)]
    Invoke-Wslc $arguments
}

function Wait-Service([string]$Name, [string]$Url) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $lastReport = -30
    while ($timer.Elapsed.TotalSeconds -lt $ReadyTimeoutSeconds) {
        $container = Get-Container $Name
        if ($null -eq $container -or -not $container.State.Running) {
            & wslc logs --tail 80 $Name
            throw "$Name stopped before becoming ready. See logs above."
        }
        # Probe inside the container: inference ports are never published to Windows.
        $probe = 'import urllib.request; urllib.request.urlopen(urllib.request.Request("' + $Url + '", headers={"Authorization":"Bearer EMPTY"}), timeout=3).read()'
        & wslc exec $Name python3 -c $probe 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { Write-Host "$Name is ready."; return }
        if ($timer.Elapsed.TotalSeconds - $lastReport -ge 30) {
            Write-Host "Waiting for $Name ($([int]$timer.Elapsed.TotalSeconds)s); inspect with: ./scripts/wslc.ps1 logs -Service $($Name.Replace($prefix, ''))"
            $lastReport = $timer.Elapsed.TotalSeconds
        }
        Start-Sleep -Seconds 5
    }
    & wslc logs --tail 80 $Name
    throw "Timed out waiting for $Name. Containers and downloads are preserved; rerun up -SkipBuild to retry."
}

function Build-Runtime {
    $context = Join-Path $root 'infra/vllm'
    Invoke-Wslc @('build', '--progress', 'plain', '-t', $config.RuntimeImage, '-f', (Join-Path $context 'Dockerfile.runtime'), $context)
    # Reading the model catalog must not start WSLC after an explicit shutdown.
    $settings = Join-Path $HOME '.meethen'
    New-Item -ItemType Directory -Force -Path $settings | Out-Null
    $sessionConfig = Join-Path $env:LOCALAPPDATA 'wslc/settings.yaml'
    $fingerprint = if (Test-Path -LiteralPath $sessionConfig) {
        (Get-FileHash -Algorithm SHA256 -LiteralPath $sessionConfig).Hash.ToLowerInvariant()
    } else { 'default' }
    Set-Content -LiteralPath (Join-Path $settings 'vllm-runtime.txt') -Value @($config.RuntimeImage, $fingerprint) -Encoding utf8NoBOM
}

function Build-Images {
    Invoke-Wslc @('build', '--progress', 'plain', '--build-arg', 'INSTALL_DIARIZATION=1', '-t', $config.AppImage, '-f', (Join-Path $root 'Dockerfile'), $root)
    Build-Runtime
}

Get-Command wslc -ErrorAction Stop | Out-Null
switch ($Action) {
    'status' { Invoke-Wslc @('list', '--all', '--filter', "label=$owner"); break }
    'logs' { Invoke-Wslc @('logs', '--tail', '100', "$prefix$Service"); break }
    'check' {
        Invoke-Wslc @('version')
        Invoke-Wslc @('info')
        Invoke-Wslc @('run', '--rm', '--gpus', 'all', 'nvidia/cuda:12.8.1-base-ubuntu24.04', 'nvidia-smi')
        break
    }
    'down' {
        # Stop the worker first. Never remove data directories, model caches or volumes.
        foreach ($name in @('worker', 'app', 'agent', 'asr')) {
            $container = Get-Container "$prefix$name"
            if ($null -ne $container) {
                Assert-Owned $container
                if ($container.State.Running) { Invoke-Wslc @('stop', '--time', '30', "$prefix$name") }
                Invoke-Wslc @('remove', "$prefix$name")
            }
        }
        break
    }
    'runtime' { Build-Runtime; break }
    'build' { Build-Images; break }
    'up' {
        if (-not $SkipBuild) { Build-Images }
        New-Item -ItemType Directory -Force -Path $cache, $data, $speakerCache | Out-Null
        & wslc network inspect $network 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { Invoke-Wslc @('network', 'create', '--label', $owner, $network) }
        # v0.26's V2 runner requires UVA, which is unavailable in this WSL environment.
        $gpuOptions = @('--gpus', 'all', '--shm-size', '1G', '-v', "${cache}:/root/.cache/huggingface", '-e', 'VLLM_USE_V2_MODEL_RUNNER=0', '-e', 'VLLM_NO_USAGE_STATS=1', '-e', 'HF_HUB_DISABLE_TELEMETRY=1')
        $common = @('--host', '0.0.0.0', '--port', '8000', '--api-key', 'EMPTY', '--max-num-seqs', '1', '--enforce-eager')
        $asr = @($config.AsrModel, '--dtype', 'float16', '--ignore-patterns', 'model.fp32*', '--max-num-batched-tokens', '2048', '--gpu-memory-utilization', $config.AsrMemory) + $common
        Start-ServiceContainer 'meethen-asr' ($gpuOptions + @('-e', 'VLLM_MAX_AUDIO_CLIP_FILESIZE_MB=128')) $config.RuntimeImage $asr
        Wait-Service 'meethen-asr' 'http://127.0.0.1:8000/v1/models'
        if (-not $SkipQwen) {
            $agent = @($config.AgentModel, '--revision', $config.AgentRevision, '--language-model-only', '--dtype', 'float16', '--max-model-len', $config.ContextLength, '--max-num-batched-tokens', '2048', '--gpu-memory-utilization', $config.AgentMemory, '--enable-auto-tool-choice', '--tool-call-parser', 'qwen3_coder', '--reasoning-parser', 'qwen3') + $common
            if ($config.AgentKVCacheBytes) { $agent += @('--kv-cache-memory-bytes', [string]$config.AgentKVCacheBytes) }
            Start-ServiceContainer 'meethen-agent' $gpuOptions $config.RuntimeImage $agent
            Wait-Service 'meethen-agent' 'http://127.0.0.1:8000/v1/models'
        }
        # SQLite WAL/shared memory must stay on Linux storage, not a Windows bind mount.
        $appOptions = @('-v', "${data}:/app/data", '-v', 'meethen-db:/app/db', '-e', 'MEETHEN_HOST=0.0.0.0', '-e', 'MEETHEN_DATABASE_URL=sqlite:////app/db/meethen.db', '-e', 'MEETHEN_DATA_DIR=/app/data', '-e', 'MEETHEN_EMBEDDED_WORKER=false', '-e', 'MEETHEN_ASR_BASE_URL=http://meethen-asr:8000/v1', '-e', 'MEETHEN_AGENT_BASE_URL=http://meethen-agent:8000/v1', '-e', "MEETHEN_ASR_MODEL=$($config.AsrModel)", '-e', "MEETHEN_AGENT_MODEL=$($config.AgentModel)")
        $appOptions += @('-v', "${speakerCache}:/app/speaker-cache", '-e', 'HF_HOME=/app/speaker-cache', '-e', 'HF_TOKEN_PATH=/app/speaker-cache/token', '-e', 'HF_HUB_DISABLE_TELEMETRY=1', '-e', 'PYANNOTE_METRICS_ENABLED=0')
        $appOptions += @('-e', 'MEETHEN_CHATGPT_HOME=/app/chatgpt', '-v', 'meethen-chatgpt-login:/app/chatgpt')
        Start-ServiceContainer 'meethen-app' ($appOptions + @('-p', '127.0.0.1:8000:8000')) $config.AppImage @()
        Wait-Service 'meethen-app' 'http://127.0.0.1:8000/healthz'
        Start-ServiceContainer 'meethen-worker' $appOptions $config.AppImage @('meethen-worker')
        Write-Host 'Meethen: http://127.0.0.1:8000'
        $restartOptions = if ($SkipQwen) { '-SkipBuild -SkipQwen' } else { '-SkipBuild' }
        Write-Host "To start Meethen after a reboot, run ./scripts/wslc.ps1 up $restartOptions"
        break
    }
}
