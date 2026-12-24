#Requires -Version 7.0
<#
.SYNOPSIS
    Downloads whisper.cpp server binaries and the Whisper large-v3-turbo q5_0 model
    into the default DeepSeek Harness speech-to-text directory.
.DESCRIPTION
    Windows x64 only. Downloads whisper.cpp v1.9.2 (whisper-blas-bin-x64.zip) and
    ggml-large-v3-turbo-q5_0.bin from Hugging Face, verifies SHA-256, and installs
    them under ~/.dsh/speech-to-text/whisper/{bin,models}.
.PARAMETER WhisperVersion
    whisper.cpp release tag. Default: v1.9.2.
.PARAMETER Model
    Whisper ggml model file name. Default: ggml-large-v3-turbo-q5_0.bin.
.PARAMETER TargetDir
    Installation directory. Default: ~/.dsh/speech-to-text/whisper.
.PARAMETER Force
    Re-download and overwrite existing files.
.EXAMPLE
    pwsh -NoProfile -File scripts/setup.ps1
#>
[CmdletBinding()]
param(
    [string]$WhisperVersion = 'v1.9.2',
    [string]$Model = 'ggml-large-v3-turbo-q5_0.bin',
    [string]$TargetDir = (Join-Path $HOME '.dsh/speech-to-text/whisper'),
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

if (-not $IsWindows) {
    throw 'This setup script supports Windows x64 only. See README.md for manual Linux/macOS setup.'
}

$expected = @{
    'whisper-blas-bin-x64.zip' = 'FFE5B47CA8E53A7677949F23A9C4641BBEC4EEE8A5714C3D14B67BB8D7B24A78'
    'ggml-large-v3-turbo-q5_0.bin' = '394221709CD5AD1F40C46E6031CA61BCE88931E6E088C188294C6D5A55FFA7E2'
}

function Get-Sha256([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToUpperInvariant()
}

function Invoke-Download([string]$Uri, [string]$OutFile) {
    Write-Host "Downloading $Uri"
    $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
    if ($curl) {
        & $curl.Source -L --fail --retry 3 --silent --show-error -o $OutFile $Uri
        if ($LASTEXITCODE -ne 0) { throw "curl failed with exit code $LASTEXITCODE" }
    } else {
        Invoke-WebRequest -Uri $Uri -OutFile $OutFile
    }
}

$binDir = Join-Path $TargetDir 'bin'
$modelDir = Join-Path $TargetDir 'models'
New-Item -ItemType Directory -Path $binDir, $modelDir -Force | Out-Null

$serverExe = Join-Path $binDir 'whisper-server.exe'
if ($Force -or -not (Test-Path -LiteralPath $serverExe)) {
    $zipName = 'whisper-blas-bin-x64.zip'
    $zipPath = Join-Path ([System.IO.Path]::GetTempPath()) $zipName
    $extractDir = Join-Path ([System.IO.Path]::GetTempPath()) ("whisper-cpp-" + [guid]::NewGuid().ToString('N'))
    try {
        Invoke-Download "https://github.com/ggml-org/whisper.cpp/releases/download/$WhisperVersion/$zipName" $zipPath
        if ($WhisperVersion -eq 'v1.9.2') {
            $hash = Get-Sha256 $zipPath
            if ($hash -ne $expected[$zipName]) {
                throw "SHA-256 mismatch for $zipName`: expected $($expected[$zipName]), got $hash"
            }
        } else {
            Write-Warning "No pinned SHA-256 for whisper.cpp $WhisperVersion; skipping hash verification."
        }
        Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
        $releaseDir = Join-Path $extractDir 'Release'
        if (-not (Test-Path -LiteralPath (Join-Path $releaseDir 'whisper-server.exe'))) {
            throw "whisper-server.exe was not found in $zipName"
        }
        Copy-Item -Path (Join-Path $releaseDir '*') -Destination $binDir -Recurse -Force
    } finally {
        Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    }
} else {
    Write-Host "whisper-server already present: $serverExe"
}

$modelPath = Join-Path $modelDir $Model
if ($Force -or -not (Test-Path -LiteralPath $modelPath)) {
    $partPath = "$modelPath.part"
    try {
        Invoke-Download "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$Model" $partPath
        if ($expected.ContainsKey($Model)) {
            $hash = Get-Sha256 $partPath
            if ($hash -ne $expected[$Model]) {
                throw "SHA-256 mismatch for $Model`: expected $($expected[$Model]), got $hash"
            }
        } else {
            Write-Warning "No pinned SHA-256 for $Model; skipping hash verification."
        }
        Move-Item -LiteralPath $partPath -Destination $modelPath -Force
    } finally {
        Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue
    }
} else {
    Write-Host "Model already present: $modelPath"
}

Write-Host ''
Write-Host 'Installed:'
Write-Host "  server: $serverExe"
Write-Host "  model:  $modelPath"
Write-Host ''
Write-Host 'Restart the DeepSeek Harness Web UI, then select "Whisper large-v3-turbo (q5_0)" in the voice settings.'
