#Requires -Version 7.0
<#
.SYNOPSIS
  Render the synthetic benchmark clips with Windows SAPI desktop voices.
.DESCRIPTION
  Reads benchmark/dataset.json and renders each utterance to a canonical
  16 kHz mono PCM16 WAV with ffmpeg. This is a Windows-only helper; the
  generated WAV files are committed, so running it is not required to
  recompute metrics or re-run inference.
#>
param(
  [string]$Dataset = (Join-Path $PSScriptRoot 'dataset.json'),
  [string]$OutputDirectory = (Join-Path $PSScriptRoot 'audio')
)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) {
  throw 'Audio generation uses Windows SAPI desktop voices. The committed WAV files can be used on any OS.'
}
Add-Type -AssemblyName System.Speech
$ffmpeg = (Get-Command ffmpeg -ErrorAction Stop).Source
$fs = [System.IO.File]::OpenRead($Dataset)
try {
  $reader = [System.IO.StreamReader]::new($fs, [System.Text.Encoding]::UTF8, $true)
  $data = $reader.ReadToEnd() | ConvertFrom-Json
} finally {
  $fs.Dispose()
}

New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ("dsh-whisper-bench-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp -Force | Out-Null
try {
  $utterances = @($data.utterances)
  foreach ($utterance in $utterances) {
    $raw = Join-Path $temp ($utterance.id + '.raw.wav')
    $target = Join-Path $PSScriptRoot $utterance.audio
    New-Item -ItemType Directory -Path (Split-Path $target) -Force | Out-Null
    $synth = [System.Speech.Synthesis.SpeechSynthesizer]::new()
    try {
      $synth.SelectVoice([string]$utterance.speaker)
      $synth.Rate = 0
      $synth.Volume = 100
      $synth.SetOutputToWaveFile($raw)
      $synth.Speak([string]$utterance.text)
    } finally {
      $synth.Dispose()
    }
    & $ffmpeg -y -hide_banner -loglevel error -i $raw -fflags +bitexact -flags:a +bitexact -c:a pcm_s16le -ar 16000 -ac 1 -map_metadata -1 $target
    if ($LASTEXITCODE -ne 0) { throw "ffmpeg failed for $($utterance.id)" }

    $bytes = [System.IO.File]::ReadAllBytes($target)
    $riff = [System.Text.Encoding]::ASCII.GetString($bytes, 0, 4)
    $wave = [System.Text.Encoding]::ASCII.GetString($bytes, 8, 4)
    $fmt = [System.Text.Encoding]::ASCII.GetString($bytes, 12, 4)
    $dataTag = [System.Text.Encoding]::ASCII.GetString($bytes, 36, 4)
    $formatLength = [BitConverter]::ToUInt32($bytes, 16)
    $format = [BitConverter]::ToUInt16($bytes, 20)
    $channels = [BitConverter]::ToUInt16($bytes, 22)
    $rate = [BitConverter]::ToInt32($bytes, 24)
    $bits = [BitConverter]::ToUInt16($bytes, 34)
    if ($riff -ne 'RIFF' -or $wave -ne 'WAVE' -or $fmt -ne 'fmt ' -or $dataTag -ne 'data' -or
        $formatLength -ne 16 -or $format -ne 1 -or $channels -ne 1 -or $rate -ne 16000 -or $bits -ne 16) {
      throw "Generated WAV is not canonical 16 kHz mono PCM16: $target"
    }
    Write-Host ("{0}  {1:N2}s  {2}" -f $utterance.id, (($bytes.Length - 44) / 32000), $utterance.audio)
  }
  Write-Host "Rendered $($utterances.Count) clips into $OutputDirectory"
} finally {
  Remove-Item -Recurse -Force $temp -ErrorAction SilentlyContinue
}
