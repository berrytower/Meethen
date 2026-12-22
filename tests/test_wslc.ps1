# Run with: pwsh -NoProfile -File tests/test_wslc.ps1
# Exercise orchestration without downloading models or changing a real WSLC session.
$ErrorActionPreference = 'Stop'
$global:wslcTestContainers = @{}
$global:wslcTestCalls = [Collections.Generic.List[object]]::new()
function wslc {
    $arguments = @($args)
    $global:wslcTestCalls.Add($arguments)
    $global:LASTEXITCODE = 0
    switch ($arguments[0]) {
        'inspect' {
            $name = $arguments[-1]
            if (-not $global:wslcTestContainers.ContainsKey($name)) { $global:LASTEXITCODE = 1; return }
            ConvertTo-Json -Depth 8 -InputObject @($global:wslcTestContainers[$name])
        }
        'run' {
            $name = $arguments[[array]::IndexOf($arguments, '--name') + 1]
            $labels = @{}
            for ($i = 0; $i -lt $arguments.Count; $i++) {
                if ($arguments[$i] -eq '--label') {
                    $pair = $arguments[$i + 1].Split('=', 2)
                    $labels[$pair[0]] = $pair[1]
                }
            }
            $global:wslcTestContainers[$name] = @{
                Name = $name; Config = @{ Labels = $labels }; State = @{ Running = $true }
            }
        }
        'stop' { $global:wslcTestContainers[$arguments[-1]].State.Running = $false }
        'start' { $global:wslcTestContainers[$arguments[-1]].State.Running = $true }
        'remove' { $global:wslcTestContainers.Remove($arguments[-1]) }
    }
}
function Assert([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}
$launcher = Join-Path $PSScriptRoot '../scripts/wslc.ps1'
& $launcher up -SkipBuild
$runs = @($global:wslcTestCalls | Where-Object { $_[0] -eq 'run' })
Assert ($runs.Count -eq 4) 'Expected four service containers.'
$names = @($runs | ForEach-Object { $_[[array]::IndexOf($_, '--name') + 1] })
Assert (($names -join ',') -eq 'meethen-asr,meethen-agent,meethen-app,meethen-worker') 'Incorrect startup order.'
foreach ($run in $runs[0..1]) {
    Assert ($run -contains '--gpus') 'Model container requires GPU access.'
    Assert (-not ($run -contains '-p')) 'Inference ports must remain unpublished.'
}
$cacheFlag = [array]::IndexOf($runs[1], '--kv-cache-memory-bytes')
Assert ($cacheFlag -ge 0 -and $runs[1][$cacheFlag + 1] -eq '1073741824') 'The shared GPU profile must set a 1 GiB KV cache for Qwen alongside Whisper.'
Assert ($runs[2] -contains '127.0.0.1:8000:8000') 'App must bind to loopback.'
Assert ($runs[3] -contains 'meethen-worker') 'Worker command missing.'
foreach ($run in $runs[2..3]) {
    Assert ($run -contains 'MEETHEN_CHATGPT_HOME=/app/chatgpt') 'API and worker need the same ChatGPT login directory.'
    Assert ($run -contains 'meethen-chatgpt-login:/app/chatgpt') 'The local ChatGPT connection must persist across container replacement.'
    Assert (-not ($run -contains '--gpus')) 'App and speaker worker must use CPU only.'
    Assert ($run -contains 'HF_TOKEN_PATH=/app/speaker-cache/token') 'Speaker token file is missing.'
    Assert ($run -contains 'HF_HOME=/app/speaker-cache') 'Speaker model cache is missing.'
    Assert (-not (@($run | Where-Object { $_ -match '^HF_TOKEN=' }).Count)) 'Do not put speaker secrets in container arguments.'
}
& $launcher up -SkipBuild
Assert (@($global:wslcTestCalls | Where-Object { $_[0] -eq 'run' }).Count -eq 4) 'Repeated up must reuse containers.'
$global:wslcTestContainers['meethen-agent'].Config.Labels['io.meethen.signature'] = 'different'
$rejected = $false
try { & $launcher up -SkipBuild } catch { $rejected = $_.Exception.Message -like '*Configuration changed*' }
Assert $rejected 'Changed configuration must not silently reuse a container.'
$global:wslcTestContainers['meethen-worker'].Config.Labels['io.meethen.managed'] = 'someone-else'
$rejected = $false
try { & $launcher down } catch { $rejected = $_.Exception.Message -like '*not managed*' }
Assert $rejected 'Must not delete containers owned by another tool.'
$global:wslcTestContainers['meethen-worker'].Config.Labels['io.meethen.managed'] = 'wslc'
& $launcher down
Assert ($global:wslcTestContainers.Count -eq 0) 'Down must remove managed containers.'
$removes = @($global:wslcTestCalls | Where-Object { $_[0] -eq 'remove' })
Assert ($removes[0][-1] -eq 'meethen-worker') 'Stop worker before model services.'
Assert (-not (@($global:wslcTestCalls | Where-Object { $_ -contains '--volumes' }).Count)) 'Down must preserve volumes.'
$global:wslcTestCalls.Clear()
& $launcher up -SkipBuild -SkipQwen
Assert ($global:wslcTestContainers.Count -eq 3 -and $global:wslcTestContainers.ContainsKey('meethen-worker')) 'Subscription analysis still needs Whisper, the app and the worker.'
Assert (-not (@($global:wslcTestCalls | Where-Object { $_ -contains 'meethen-agent' }).Count)) 'SkipQwen must not start or probe the local Qwen container.'
Write-Host 'WSLC orchestration tests passed.'
