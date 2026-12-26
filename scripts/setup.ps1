#Requires -Version 7.0
<#
.SYNOPSIS
    Downloads whisper.cpp server binaries and the Whisper large-v3-turbo q5_0 model
    into the default DeepSeek Harness speech-to-text directory.
.DESCRIPTION
    Windows x64 only. Downloads the pinned whisper.cpp v1.9.2 CPU/BLAS release
    (whisper-blas-bin-x64.zip) and ggml-large-v3-turbo-q5_0.bin from Hugging
    Face, verifies SHA-256 hashes, and installs them under
    ~/.dsh/speech-to-text/whisper/{bin,models}.

    Before downloading, the script prints the source URL, destination path and
    download size. Existing files with the expected SHA-256 are reused without a
    download. Incomplete or mismatched downloads are removed and reported with a
    clear error. Run with -CheckOnly to verify an existing installation without
    network access.
.PARAMETER WhisperVersion
    whisper.cpp release tag. Only the pinned v1.9.2 is supported for automatic
    download. For other versions see Manual setup in README.md.
.PARAMETER Model
    Whisper ggml model file name. Only the pinned ggml-large-v3-turbo-q5_0.bin is
    supported for automatic download.
.PARAMETER TargetDir
    Installation directory. Default: ~/.dsh/speech-to-text/whisper.
.PARAMETER Force
    Re-download and overwrite existing files even when they verify.
.PARAMETER CheckOnly
    Do not download; verify that the server and model exist and match the known
    SHA-256 values.
.EXAMPLE
    pwsh -NoProfile -File scripts/setup.ps1
.EXAMPLE
    pwsh -NoProfile -File scripts/setup.ps1 -CheckOnly
#>
[CmdletBinding()]
param(
    [string]$WhisperVersion = 'v1.9.2',
    [string]$Model = 'ggml-large-v3-turbo-q5_0.bin',
    [string]$TargetDir = (Join-Path $HOME '.dsh/speech-to-text/whisper'),
    [switch]$Force,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'

if (-not $IsWindows) {
    throw 'This setup script supports Windows x64 only. See README.md for manual Linux/macOS setup.'
}

$script:PinnedVersion = 'v1.9.2'
$script:PinnedModel = 'ggml-large-v3-turbo-q5_0.bin'
$zipName = 'whisper-blas-bin-x64.zip'
$script:ExpectedHashes = @{
    $zipName = 'FFE5B47CA8E53A7677949F23A9C4641BBEC4EEE8A5714C3D14B67BB8D7B24A78'
    'whisper-server.exe' = '92D770B9FAEA90C631EFA43E15F37A042AA541E675DD1230D22D9039F707BA21'
    $script:PinnedModel = '394221709CD5AD1F40C46E6031CA61BCE88931E6E088C188294C6D5A55FFA7E2'
}
$binDir = Join-Path $TargetDir 'bin'
$modelDir = Join-Path $TargetDir 'models'
$serverExe = Join-Path $binDir 'whisper-server.exe'
$modelPath = Join-Path $modelDir $Model
$zipUri = "https://github.com/ggml-org/whisper.cpp/releases/download/$WhisperVersion/$zipName"
$modelUri = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$Model"

function Get-Sha256([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToUpperInvariant()
}

function Format-Bytes([long]$Bytes) {
    if ($Bytes -ge 1GB) { return ('{0:N2} GB' -f ($Bytes / 1GB)) }
    if ($Bytes -ge 1MB) { return ('{0:N1} MB' -f ($Bytes / 1MB)) }
    return ('{0:N0} KB' -f ($Bytes / 1KB))
}

function Test-VerifiedFile([string]$Path, [string]$Name) {
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $actual = Get-Sha256 $Path
    $known = $script:ExpectedHashes[$Name]
    return ($actual -eq $known)
}

function Assert-Verified([string]$Path, [string]$Name) {
    $known = $script:ExpectedHashes[$Name]
    if (-not $known) { throw "No pinned SHA-256 is known for $Name." }
    if (-not (Test-Path -LiteralPath $Path)) { throw "Missing file: $Path" }
    $actual = Get-Sha256 $Path
    if ($actual -ne $known) {
        throw "SHA-256 mismatch for $Name`: expected $known, got $actual. The file is incomplete, corrupt, or a different build. Delete it or rerun the script to download it again."
    }
    Write-Host "SHA-256 OK: $Name"
}

function Get-RemoteSize([string]$Uri) {
    try {
        $response = Invoke-WebRequest -Uri $Uri -Method Head -MaximumRedirection 10 -TimeoutSec 30
        $length = $response.Headers['Content-Length'] | Select-Object -First 1
        if ($length) { return [long]$length }
    } catch {
        return $null
    }
    return $null
}

function Confirm-Directory([string]$Directory) {
    try { New-Item -ItemType Directory -Path $Directory -Force | Out-Null }
    catch { throw "Cannot create directory $Directory`: $($_.Exception.Message). Check write permissions and retry." }
}

function Confirm-Space([string]$Directory, [long]$RequiredBytes) {
    if ($RequiredBytes -le 0) { return }
    $root = [System.IO.Path]::GetPathRoot($Directory)
    if (-not $root) { return }
    $drive = Get-PSDrive -Name $root.TrimEnd('\').TrimEnd(':') -ErrorAction SilentlyContinue
    if (-not $drive) { return }
    $free = [long]$drive.Free
    if ($free -lt $RequiredBytes) {
        throw "Not enough free disk space on $root`: need at least $(Format-Bytes $RequiredBytes), available $(Format-Bytes $free). Free space and retry."
    }
}

function Invoke-Download([string]$Uri, [string]$OutFile, [long]$RequiredBytes) {
    $directory = Split-Path -Parent $OutFile
    Confirm-Directory $directory
    Confirm-Space $directory $RequiredBytes
    Write-Host "Downloading:"
    Write-Host "  source: $Uri"
    Write-Host "  save:   $OutFile"
    Write-Host "  size:   $(Format-Bytes $RequiredBytes)"
    $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
    if ($curl) {
        & curl.exe -L --fail --retry 3 --retry-delay 2 --connect-timeout 30 --silent --show-error -o $OutFile $Uri
        if ($LASTEXITCODE -ne 0) {
            throw "Download failed (curl exit code $LASTEXITCODE) for $Uri. Check network connectivity and retry."
        }
    } else {
        try { Invoke-WebRequest -Uri $Uri -OutFile $OutFile -MaximumRedirection 10 -TimeoutSec 300 }
        catch { throw "Download failed for $Uri`: $($_.Exception.Message). Check network connectivity and retry." }
    }
    if (-not (Test-Path -LiteralPath $OutFile)) { throw "Download did not create $OutFile. Retry the script." }
    $length = (Get-Item -LiteralPath $OutFile).Length
    if ($RequiredBytes -gt 0 -and $length -ne $RequiredBytes) {
        throw "Downloaded file size mismatch for $OutFile`: expected $RequiredBytes bytes, got $length. The download was incomplete; retry the script."
    }
    Write-Host "  downloaded $(Format-Bytes $length)"
}

if ($CheckOnly) {
    if ($WhisperVersion -ne $script:PinnedVersion) {
        throw "CheckOnly supports only the pinned whisper.cpp $($script:PinnedVersion). Use the default or verify other files manually."
    }
    if ($Model -ne $script:PinnedModel) {
        throw "CheckOnly supports only the pinned model $($script:PinnedModel). Use the default or verify other files manually."
    }
    $failed = $false
    foreach ($item in @(
            @{ Path = $serverExe; Name = 'whisper-server.exe'; Label = 'server' },
            @{ Path = $modelPath; Name = $script:PinnedModel; Label = 'model' })) {
        try { Assert-Verified $item.Path $item.Name }
        catch { Write-Host "INVALID: $($item.Label): $($_.Exception.Message)"; $failed = $true }
    }
    if ($failed) { exit 1 }
    Write-Host "Installation verified: $TargetDir"
    & $serverExe --help *> $null
    if ($LASTEXITCODE -ne 0) {
        Write-Host "ERROR: whisper-server.exe failed to start (exit $LASTEXITCODE)."
        exit 1
    }
    exit 0
}

if ($WhisperVersion -ne $script:PinnedVersion) {
    throw "No pinned SHA-256 for whisper.cpp $WhisperVersion. Use the default $($script:PinnedVersion) or follow Manual setup in README.md and verify the hash yourself. Refusing to install an unverified server binary."
}
if ($Model -ne $script:PinnedModel) {
    throw "No pinned SHA-256 for model $Model. Use the default $($script:PinnedModel) or follow Manual setup in README.md and verify the hash yourself. Refusing to install an unverified model."
}

Write-Host "Target directory: $TargetDir"
Confirm-Directory $binDir
Confirm-Directory $modelDir

$needServer = $Force -or -not (Test-VerifiedFile $serverExe 'whisper-server.exe')
if (-not $needServer) {
    Write-Host "whisper-server already verified: $serverExe"
    & $serverExe --help *> $null
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Existing whisper-server.exe did not start correctly; reinstalling."
        $needServer = $true
    }
} elseif (Test-Path -LiteralPath $serverExe) {
    Write-Host "Existing whisper-server.exe does not match the pinned build; reinstalling."
}

if ($needServer) {
    $zipPath = Join-Path ([System.IO.Path]::GetTempPath()) $zipName
    $extractDir = Join-Path ([System.IO.Path]::GetTempPath()) ("whisper-cpp-" + [guid]::NewGuid().ToString('N'))
    try {
        $size = Get-RemoteSize $zipUri
        if (-not $size) { $size = 20981386 }
        Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
        Invoke-Download $zipUri $zipPath $size
        Assert-Verified $zipPath $zipName
        Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
        $releaseDir = Join-Path $extractDir 'Release'
        if (-not (Test-Path -LiteralPath (Join-Path $releaseDir 'whisper-server.exe'))) {
            throw "whisper-server.exe was not found in $zipName. The archive is corrupt or unexpected; delete the zip and retry."
        }
        Copy-Item -Path (Join-Path $releaseDir '*') -Destination $binDir -Recurse -Force
        if (-not (Test-VerifiedFile $serverExe 'whisper-server.exe')) {
            throw "Installed whisper-server.exe does not match the expected SHA-256. The installation may be incomplete; retry."
        }
    } finally {
        Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    }
}

$needModel = $Force -or -not (Test-VerifiedFile $modelPath $script:PinnedModel)
if (-not $needModel) {
    Write-Host "Model already verified: $modelPath"
} elseif (Test-Path -LiteralPath $modelPath) {
    Write-Host "Existing model does not match the pinned file; downloading again."
}
if ($needModel) {
    $partPath = "$modelPath.part"
    try {
        $size = Get-RemoteSize $modelUri
        if (-not $size) { $size = 574041195 }
        Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue
        Invoke-Download $modelUri $partPath $size
        Assert-Verified $partPath $script:PinnedModel
        Move-Item -LiteralPath $partPath -Destination $modelPath -Force
    } finally {
        Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue
    }
}

Assert-Verified $serverExe 'whisper-server.exe'
& $serverExe --help *> $null
if ($LASTEXITCODE -ne 0) { throw "whisper-server.exe did not start correctly (exit $LASTEXITCODE). Rerun with -Force." }

Write-Host ''
Write-Host 'Installed and verified:'
Write-Host "  server: $serverExe"
Write-Host "  model:  $modelPath"
Write-Host ''
Write-Host 'Restart the DeepSeek Harness Web UI, then select "Whisper large-v3-turbo (q5_0)" in the voice settings.'
Write-Host 'Re-check without downloading: pwsh -NoProfile -File scripts/setup.ps1 -CheckOnly'
