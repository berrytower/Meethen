#requires -Version 7.0
[CmdletBinding()]
param([switch]$ReplaceToken, [switch]$SaveTokenOnly)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$tokenDirectory = Join-Path $projectRoot 'models/pyannote'
$tokenFile = Join-Path $tokenDirectory 'token'
Get-Command wslc -ErrorAction Stop | Out-Null
if ($ReplaceToken -or -not (Test-Path -LiteralPath $tokenFile)) {
    Write-Host 'First accept model access conditions at https://huggingface.co/pyannote/speaker-diarization-community-1'
    Write-Host 'Create a read token at https://huggingface.co/settings/tokens. Paste it at the hidden prompt below.'
    $secret = Read-Host -Prompt 'Hugging Face read token (hidden)' -AsSecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try {
        $tokenValue = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer).Trim()
        if ($tokenValue -notmatch '^hf_[A-Za-z0-9]+$') { throw 'This is not a valid Hugging Face token format.' }
        New-Item -ItemType Directory -Force -Path $tokenDirectory | Out-Null
        [IO.File]::WriteAllText($tokenFile, $tokenValue, [Text.UTF8Encoding]::new($false))
        $security = Get-Acl -LiteralPath $tokenFile
        $security.SetAccessRuleProtection($true, $false)
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'Allow')
        $security.SetAccessRule($rule)
        Set-Acl -LiteralPath $tokenFile -AclObject $security
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
        $tokenValue = $null
        $secret.Dispose()
    }
}
if ($SaveTokenOnly) {
    Write-Host 'Token saved locally. Model loading will be verified after the speaker runtime is ready.'
    return
}
Write-Host 'Checking model access and downloading speaker models. No meeting audio is sent.'
$result = & wslc exec meethen-worker python -m meethen.diarization --prepare
if ($LASTEXITCODE -ne 0) { throw 'Speaker setup did not finish. Check model access conditions and token permissions; retry this script after correcting them.' }
try { $verification = ($result | Select-Object -Last 1) | ConvertFrom-Json } catch { throw 'The worker must be updated before speaker setup can be verified.' }
if (-not $verification.model_loaded -or -not $verification.configured) { throw 'The worker did not confirm successful speaker model loading.' }
Write-Host 'Speaker model loaded successfully. Refresh Meethen and select automatic speaker identification.'
