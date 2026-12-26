# dsh-whisper-voice

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![CI](https://github.com/tonbiattack/dsh-whisper-voice/actions/workflows/ci.yml/badge.svg)](https://github.com/tonbiattack/dsh-whisper-voice/actions/workflows/ci.yml)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2--rc.5-blue)](https://github.com/deepseek-ai/deepseek-harness)
[![GitHub release](https://img.shields.io/github/v/release/tonbiattack/dsh-whisper-voice)](https://github.com/tonbiattack/dsh-whisper-voice/releases)

Local Whisper large-v3-turbo speech-to-text provider for
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It keeps
DSH's stock microphone button and voice-input UI, and replaces the default
SenseVoice recognizer with a local `whisper.cpp` server plus a Japanese/English
technical-term prompt.

## Quick overview

- **Install:** `dsh plugin --profile web add github:tonbiattack/dsh-whisper-voice#main`
  (pin a tag or commit for reproducibility), run the setup script, and restart
  the Web UI.
- **Local processing:** audio is transcribed on the host machine by
  `whisper-server`; no cloud API or API key is used.
- **Resources:** about 600 MB disk, ~4 GB RAM while the server is warm, and a
  microphone.
- **Existing UI:** it keeps DSH's stock microphone button, recording flow, and
  voice settings.

## Demo

![DSH voice input demo](docs/voice-input-demo.gif)

The GIF shows the real DSH Web UI voice-input flow: click the microphone button,
record, stop, and the Whisper transcription is inserted into the composer. The
demo was captured from the running Web UI; the audio fed to the browser
microphone boundary is a synthetic TTS clip, not a live microphone recording.
PC DSH runs Whisper on the host machine. When using DSH Mobile, the audio is
still processed by the host DSH that the phone connects to; the phone itself
does not run Whisper. A real-microphone end-to-end check from a smartphone is
described under [Verification](#verification).

## Why this plugin

DSH's built-in voice input uses SenseVoiceSmall. It is fast and fully local, but
mixed Japanese/English engineering dictation often loses katakana technical
terms (for example GitHub → ジタブ, Issue → 臭). This plugin runs Whisper
large-v3-turbo locally through `whisper.cpp` and primes it with a sentence-style
prompt containing common engineering terms. On our test clips it kept GitHub,
Issue, API, SQL, README, pull request, TypeScript, node_modules, and PR intact.

## Features

- Local, offline transcription through `whisper-server` (no cloud API, no API key)
- Whisper large-v3-turbo q5_0 (574 MB) with a Japanese/English technical prompt
- Japanese-first default (`ja`), with `auto`, `ja`, `en`, `zh`, and `ko`
  selectable in the stock DSH voice settings
- Keeps DSH's existing microphone button, recording flow, and settings UI
- Registers alongside the shipped SenseVoice provider; switch back at any time
- Warm server process: the model loads once, then each utterance is transcribed
  with ~3.3 s latency on a 20-thread CPU (measured)
- Configurable threads, beam size, best-of, prompt, VAD, timeouts, and queue depth

## Requirements

- DeepSeek Harness **0.2.2-rc.5** or later (tested on 0.2.2-rc.5)
- Node.js **24.9+** (DSH requirement)
- Windows x64 and Linux x64 are tested; the setup scripts support both.
  macOS setup is provided but not verified on macOS hardware (see
  [Linux and macOS](#linux-and-macos))
- About 600 MB disk for the model and ~4 GB RAM while the server is warm
- A microphone

## Install

Install from GitHub. Pin a tag or a full commit so the install is reproducible:

```sh
dsh plugin --profile web add github:tonbiattack/dsh-whisper-voice#v1.0.0
```

Or install a local checkout:

```sh
dsh plugin --profile web add ./path/to/dsh-whisper-voice
```

Restart the Web UI after installing. The plugin is a DSH bundle: DSH adds it to
the profile's bundle list and applies `cordis.patch.yml`.

### Quick start from a fresh state (Windows x64)

With PowerShell 7+ and DSH already installed, run both lines from the same
PowerShell prompt:

```powershell
dsh plugin --profile web add github:tonbiattack/dsh-whisper-voice#main
pwsh -NoProfile -File "$HOME/.dsh/profiles/web/node_modules/dsh-whisper-voice/scripts/setup.ps1"
```

The first line installs the plugin bundle into the `web` profile. The second
line is the single setup command: it prints the download source, destination,
and size, downloads and SHA-256-verifies whisper.cpp v1.9.2 (CPU/BLAS) and the
large-v3-turbo q5_0 model, and installs them under
`~/.dsh/speech-to-text/whisper/`. Then restart the Web UI and select **Whisper
large-v3-turbo (q5_0)** in the voice settings. Re-running the setup command is
safe: files that already match the pinned SHA-256 are reused, and an incomplete
or mismatched file is never replaced in place without verification.

The automatic downloader accepts only the pinned, verified assets
(`v1.9.2` and `ggml-large-v3-turbo-q5_0.bin`). For another release or model,
use [Manual setup](#manual-setup) and verify its hash yourself; passing an
unregistered version or model to the script fails with an instruction instead
of silently installing an unverified executable.

## Setup

The plugin expects `whisper.cpp` and the model under the DSH home directory:

```text
~/.dsh/speech-to-text/whisper/
├── bin/
│   ├── whisper-server.exe   # whisper-server on Linux/macOS
│   └── ...                  # whisper.cpp DLLs / shared libraries
└── models/
    └── ggml-large-v3-turbo-q5_0.bin
```

### Windows (PowerShell 7+)

From a repository checkout:

```powershell
pwsh -NoProfile -File scripts/setup.ps1
```

Or, after installing the plugin into the `web` profile, call the copy under the
profile's `node_modules` (this is the command used in Quick start above).

Before downloading, the script prints the source URL, destination path, and
download size. It downloads and verifies:

- whisper.cpp v1.9.2 `whisper-blas-bin-x64.zip` (about 20 MB)
- `ggml-large-v3-turbo-q5_0.bin` from Hugging Face (about 574 MB)

The model is written to a temporary `.part` file, verified against its pinned
SHA-256, and only then moved into place as
`~/.dsh/speech-to-text/whisper/models/ggml-large-v3-turbo-q5_0.bin`. If download,
verification, disk space, or permissions fail, the temporary file is removed
and the command exits with a clear error; nothing unverified is left active.
The script also checks disk space against the target drive, verifies the
existing `whisper-server.exe` hash when reused, and starts `whisper-server.exe
--help` to confirm the binary runs.

Options: `-WhisperVersion`, `-Model`, `-TargetDir`, `-Force`, `-CheckOnly`.
`-WhisperVersion` and `-Model` accept only the pinned version/model; for any
other release, use Manual setup. `-CheckOnly` verifies an existing installation
without downloading. Exit code is non-zero on any verification failure. If the
command fails, check network connectivity, free disk space, and write
permissions for `~/.dsh/speech-to-text/whisper`, then re-run; use `-Force` to
replace files that exist but fail verification.

### Linux and macOS

The setup script downloads the pinned official whisper.cpp v1.9.2 binary on
Linux x86_64. On macOS (and other architectures) it builds whisper.cpp v1.9.2
from source, which needs `git`, `cmake` and a C/C++ compiler (on Apple Silicon,
`xcode-select --install` and `brew install cmake`). It verifies the binary and
model before installing them under `~/.dsh/speech-to-text/whisper/`.

```sh
scripts/setup.sh
```

Or, after installing the plugin into the `web` profile:

```sh
bash "$HOME/.dsh/profiles/web/node_modules/dsh-whisper-voice/scripts/setup.sh"
```

The script prints the download source, destination, and size before downloading,
checks free disk space, verifies the asset and model with pinned SHA-256 hashes,
and re-runs safely when files already match. Options: `--target-dir DIR`,
`--force`, `--check-only`, `--skip-model`. Only `v1.9.2` and
`ggml-large-v3-turbo-q5_0.bin` are pinned; other versions or models are rejected
with an instruction to build/download and verify them manually.

Verified on Linux x86_64 in WSL Ubuntu 24.04.3 (Node.js 24.12.0): `npm test`
passes, `setup.sh` installs and verifies the official binary and model, and the
installed `whisper-server` transcribes Japanese and mixed English/Japanese
16 kHz WAV clips. macOS (both the source build and the Apple Silicon binary) was
not verified on macOS hardware. Linux `whisper-server` requires a
`libstdc++`/`libgomp` runtime present on mainstream distributions; the official
archive bundles its whisper.cpp shared libraries next to `whisper-server`.

### Manual setup

1. Download `whisper-blas-bin-x64.zip` from the
   [whisper.cpp v1.9.2 release](https://github.com/ggml-org/whisper.cpp/releases/tag/v1.9.2)
   and extract `Release/*` into `~/.dsh/speech-to-text/whisper/bin`.
2. Download `ggml-large-v3-turbo-q5_0.bin` from
   [ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp) into
   `~/.dsh/speech-to-text/whisper/models`.
3. Verify SHA-256:
   - `whisper-blas-bin-x64.zip`:
     `FFE5B47CA8E53A7677949F23A9C4641BBEC4EEE8A5714C3D14B67BB8D7B24A78`
   - `ggml-large-v3-turbo-q5_0.bin`:
     `394221709CD5AD1F40C46E6031CA61BCE88931E6E088C188294C6D5A55FFA7E2`

On Linux/macOS, use `scripts/setup.sh` (see
[Linux and macOS](#linux-and-macos)) or build whisper.cpp and place
`whisper-server` in `bin/`. The default config resolves `whisper-server`
(without `.exe`) on non-Windows.

## Configuration

The bundle's `cordis.patch.yml` sets portable defaults. To override them, edit
the `speech-to-text-whisper` entry in your profile's `cordis.patch.yml` (or use
the DSH config editor) and restart the profile.

| Key | Default | Description |
| --- | --- | --- |
| `providerId` | `whisper-turbo-local` | Provider id registered with DSH |
| `serverPath` | `dshHomePath('speech-to-text', 'whisper', 'bin', ...)` | Path to `whisper-server` |
| `modelPath` | `dshHomePath('speech-to-text', 'whisper', 'models', 'ggml-large-v3-turbo-q5_0.bin')` | Path to a ggml Whisper model |
| `threads` | CPU count (`NUMBER_OF_PROCESSORS`, fallback 16) | CPU threads passed as `-t` |
| `beamSize` | `1` in the bundle patch (schema default `5`) | Beam width passed as `-bs` |
| `bestOf` | `1` in the bundle patch (schema default `5`) | Best-of passed as `-bo` |
| `language` | `ja` | Default language hint for the server; the UI selection (`auto`, `ja`, `en`, `zh`, `ko`) is honored per request |
| `prompt` | Japanese/English technical-term sentence | Initial prompt for Japanese/mixed input |
| `promptEn` | English technical-term list | Initial prompt for English input |
| `useVad` | `false` | Enable Silero VAD when `vadModelPath` exists |
| `useGpu` | `false` | Start `whisper-server` with GPU backends (omit `-ng`). The default CPU path is explicit (`-ng`). See [GPU acceleration](#gpu-acceleration-issue-6) |
| `vadModelPath` | `''` | Optional Silero VAD gguf path |
| `maxAudioBytes` | `4194304` | Maximum WAV size accepted |
| `prepareTimeoutMs` | `120000` | Server startup timeout |
| `inferenceTimeoutMs` | `120000` | Per-request transcription timeout |
| `idleTimeoutMs` | `0` | Stop the warm server after this idle time (`0` keeps it warm) |
| `maxPending` | `4` | Maximum queued requests |
| `graceMs` | `1500` | Subprocess termination grace period |
| `maxLogBytes` | `65536` | Captured stdout/stderr limit |
| `maxResponseBytes` | `262144` | Maximum response size |

## Benchmark: SenseVoice vs Whisper (Issue #1)

To measure accuracy and speed on the same data, this repository includes a
reproducible benchmark under [`benchmark/`](benchmark/):

- 22 synthetic 16 kHz mono PCM16 WAV clips (20 Japanese/mixed technical
  sentences from 2 voices, 2 English sentences from 1 voice), generated with
  Windows SAPI in `benchmark/generate-audio.ps1`.
- Raw hypotheses and per-clip metrics in `benchmark/results.json` and
  `benchmark/results.csv`.
- The evaluation script `benchmark/run.mjs` runs the stock DSH SenseVoice
  worker (small, int8, 2 threads, Silero VAD) and `whisper-server` v1.9.2 with
  large-v3-turbo q5_0 (`-t 20 -bs 1 -bo 1`, with and without the plugin's
  prompt), twice over all clips.
- `node benchmark/recompute.mjs` recomputes the summary from the stored raw
  hypotheses (no models required); headers explain every field.

Results (2026-12-26, Windows 11 Pro x64, Intel Core Ultra 7 265, 20 logical
cores, 32 GB RAM, no GPU acceleration; Node 26.13.1, DSH 0.2.2-rc.5,
whisper.cpp v1.9.2, warm server):

| System | CER (normalized) | Technical terms exact | Insertion rate | Load | Cold inference | Warm median | Warm RSS (private) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| DSH SenseVoice small int8, 2 threads, VAD | 0.2902 | 7/48 (14.6%) | 0.0069 | 2.25 s | 0.28 s | 0.20 s | 364.6 MB |
| Whisper large-v3-turbo q5_0 + prompt | 0.0879 | 33/48 (68.8%) | 0.0046 | 11.21 s | 3.93 s | 4.07 s | 4068.4 MB |
| Whisper large-v3-turbo q5_0, no prompt | 0.1803 | 22/48 (45.8%) | 0.0046 | 9.05 s | 3.48 s | 4.50 s | 3839.8 MB |

Japanese-only clips (20 of 22) show the same ordering: CER 0.3329 / terms 4/42
for SenseVoice, 0.1008 / 28/42 with the prompt, 0.2069 / 18/42 without it;
English-only clips (2) are perfect in CER for all three systems. SenseVoice is
much faster and smaller, but it rewrites technical terms into katakana or kanji
(GitHub → ジタブ, Issue → 異集, node_modules → のでモドエズ). Whisper keeps most
terms with the prompt, but still misses `pull request`, `Docker`, `YAML`,
`JSON`, `DeepSeek Harness`, `node_modules`, and `npm install`; without the
prompt it also loses `GitHub`, `Issue`, `TypeScript`, and `README`.

Example from `ja-01-haruka.wav` (pass 1; reference:
`GitHubのリポジトリにIssueを立てて、APIのSQLクエリを修正してください。`):

| System | Hypothesis |
| --- | --- |
| DSH SenseVoice | ジタブのリポジトリに 이슈を立てて、クエリを修正してください。 |
| Whisper + prompt | GitHubのリポジトリに Issue を立てて、API の SQL クエリを修正してください。 |
| Whisper no prompt | GTABのリポジトリにイシューを立てて、APIのSQLクエリを修正してください。 |

The full per-clip hypotheses are in `benchmark/results.json` and
`benchmark/results.csv`.

Definitions and measurement conditions:

- CER and insertion rate: Unicode NFKC, lowercase ASCII letters, then keep only
  Unicode letters, digits, and underscore; character-level Levenshtein. CER is
  substitutions + deletions + insertions divided by the normalized reference
  length; insertion rate is insertions divided by normalized reference length.
- Technical terms: case-sensitive verbatim occurrence of each term, with ASCII
  word boundaries for tokens that start or end with an ASCII letter, digit, or
  underscore. `Technical terms exact` is the pooled fraction of terms that
  occur in the hypothesis.
- `Cold` = first inference after process start; `warm` = median over a second
  pass with the same clips and order; `load` = spawn until `/health` or worker
  ready. Memory is the maximum sampled working set during pass 2 (the CSV also
  has private memory).
- Every clip is synthetic TTS, not human speech. `realSpeechIncluded` is
  `false` in `benchmark/dataset.json`; no real-voice recordings are
  distributed. The bundled reazon-speech corpus evaluation used earlier was
  intentionally not shipped because its redistribution conditions were not
  confirmed.
- The prompt contains terms that also appear in the dataset, so the
  prompt-enabled result shows an in-domain case; it is not evidence that
  unanticipated vocabulary is preserved.
- Results are from one Windows/CPU machine and one model pair; they are not a
  cross-platform or GPU benchmark.

## GPU acceleration (Issue #6)

The plugin ships **CPU by default**: `useGpu` is `false`, so
`whisper-server` is started with `-ng` (disable GPU) and never depends on a
GPU backend. This is the only configuration covered by the setup scripts and
CI, and it is what the benchmark above measured. Set `useGpu: true` in the
`speech-to-text-whisper` entry only after installing a `whisper-server` build
with a GPU backend (CUDA, Vulkan, or Metal).

When `useGpu: true` is set and the process exits before readiness with a GPU
backend error (for example `ggml_vulkan: ...` or `ggml_cuda: ...`), the plugin
retries once on CPU (`-ng`) and reports
`GPU backend unavailable (...); retried on CPU (-ng)` in the preparation
message. This fallback does not mask other startup errors, timeouts, or port
conflicts.

### Measured example: Intel Xe with Vulkan

Build a Vulkan-enabled `whisper-server` for whisper.cpp v1.9.2 and put it
(and its DLLs) in `~/.dsh/speech-to-text/whisper/bin` in place of the official
CPU build. On Windows, `scripts/setup.ps1` installs the pinned CPU build only;
a GPU build has to be built or fetched separately and verified by you.
Required for the build: Visual Studio 2022 C++ build tools, CMake, the Vulkan
SDK (headers, `glslc`, `vulkan-1.lib`, SPIRV-Headers), and a Vulkan-capable
GPU driver. Example (PowerShell, from a whisper.cpp v1.9.2 source checkout):

```powershell
cmake -S whisper.cpp-1.9.2 -B bld -G "Visual Studio 17 2022" -A x64 `
  -DGGML_VULKAN=ON -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=OFF `
  -DWHISPER_BUILD_SERVER=ON -DCMAKE_BUILD_TYPE=Release
cmake --build bld --config Release --target whisper-server
```

On Linux use `-DGGML_VULKAN=ON` with your Vulkan development packages and
`-G Ninja` (or Make); on macOS the equivalent backend is Metal, enabled by
building whisper.cpp on the Mac.

This repository measured one setup: Intel Core Ultra 7 265 (20 logical
cores), Intel Graphics Xe (integrated, Vulkan 1.4.350, driver
32.0.101.9150), Windows 11 Pro x64, whisper.cpp v1.9.2 built with Vulkan from
source, model `ggml-large-v3-turbo-q5_0.bin`, 22 synthetic clips, same
`-t 20 -bs 1 -bo 1 -sns`, two passes, `-ng` for CPU. Node 26.13.1.

| Configuration | Load | Cold inference | Warm median | Working set | Private memory (peak) | CER (normalized) |
| --- | --- | --- | --- | --- | --- | --- |
| Official CPU/BLAS build, `-ng` (default) | 1.06 s | 3.57 s | 3.83 s | 1061 MB | 4068 MB | 0.0879 |
| Vulkan-enabled build, `-ng` (CPU) | 0.92 s | 5.03 s | 5.87 s | 840 MB | 1299 MB | 0.0879 |
| Vulkan-enabled build, `useGpu: true` (Vulkan, Vulkan0) | 1.03 s | 5.06 s | 4.70 s | 954 MB | 1333 MB | 0.0879 |

On this machine Vulkan was **slower** than the official BLAS CPU build
(warm median 4.70 s vs 3.83 s); it was faster than the CPU path of the
Vulkan-enabled build (5.87 s). Hypotheses matched the CPU build exactly for
all three (same CER). Load is process start until `/health`; cold is the
first inference after load; warm median is over a second pass. Memory is the
maximum sampled `WorkingSet64` (working set) and `PrivateMemorySize64`
(private) while warm. `whisper.cpp` does not expose a VRAM counter through
`whisper-server`; the model was reported as 573.40 MB on `Vulkan0` and the
private-memory figure includes host memory mapped for the GPU. These numbers
are one CPU+integrated-GPU observation and not a claim about discrete GPUs.

Not verified: CUDA/NVIDIA, Apple Metal, AMD GPUs, discrete GPUs, and any
other GPU/driver than the one above. Those configurations can be tried
with `useGpu: true` and a corresponding backend build; if the backend fails
at startup, the plugin falls back to CPU and reports the reason.

## Performance

Measured on 2026-12-24 on an Intel Core Ultra 7 265 (20 logical cores, no NVIDIA
GPU), using 16 kHz mono PCM16 WAV clips of about 6 seconds:

| Settings | Average latency | Notes |
| --- | --- | --- |
| `-t 20 -bs 1 -bo 1` | ~3.3 s | Default; accurate on 8 TTS technical clips |
| `-t 16 -bs 5 -bo 5` | ~4.1 s | Same accuracy on the same clips |
| `ggml-large-v3-turbo-q8_0.bin` | — | No accuracy or speed gain over q5_0 |
| `kotoba-bilingual` | — | Produced garbage with the same prompt; rejected |

The model loads once (~8.5 s) when the provider is prepared. With
`idleTimeoutMs: 0` the server stays warm, so subsequent utterances skip the
load. The prompt is the biggest accuracy lever for mixed Japanese/English
technical terms. See [the benchmark](#benchmark-sensevoice-vs-whisper-issue-1)
for a like-for-like comparison with the stock SenseVoice provider.

## How it works

1. `apply()` validates the configured paths and registers a provider with DSH's
   `speechToText` service.
2. `prepare()` spawns `whisper-server` on a free localhost port with the model,
   language, threads, beam/best-of, and prompt, then polls `/health` until ready.
3. `transcribe()` posts the canonical 16 kHz mono PCM16 WAV to `/inference` with
   `response_format=json`, `language`, and `prompt`, and returns
   `{ text, audioSeconds, inferenceSeconds }`.
4. Requests are serialized; queue depth, timeouts, and byte limits are enforced.
   The server is stopped on dispose or on a failed request.

## Compatibility

- Built and verified against DeepSeek Harness **0.2.2-rc.5**.
- Host-only plugin: it registers a `SpeechProvider` with DSH's `speechToText`
  service and uses the `subprocess` service. It does not modify the Web UI.
- Windows x64 and Linux x64 are tested (Linux in WSL Ubuntu 24.04.3).
  macOS and other architectures build the same code and use `whisper-server`
  without `.exe`, but are not verified on macOS hardware in this repository.
- A DSH release that changes the `speechToText` or `subprocess` service APIs may
  need a plugin update.

## Verification

- `dsh --profile web --dump-config` shows the resolved `speech-to-text-whisper`
  paths and the `speech-to-text` default provider.
- In the Web UI, open the voice settings and confirm
  **Whisper large-v3-turbo (q5_0)** is listed and selected.
- Verified end-to-end from a smartphone via DSH Mobile (2026-12-24): speech
  recorded on the phone was sent to the host DSH Web UI, transcribed by the
  local `whisper-server`, and inserted into the chat correctly.
- The [Demo](#demo) GIF was captured from the running DSH Web UI using the
  stock voice-input flow; the audio supplied to the browser microphone boundary
  was a synthetic TTS clip, not a live microphone recording.
- `npm test` runs the unit tests (configuration, registration, and the
  benchmark metric helpers). To run the end-to-end benchmark, use
  `node benchmark/run.mjs` and regenerate the summary with
  `node benchmark/recompute.mjs --write`; it needs the installed SenseVoice
  model, whisper-server, and the q5_0 model.
- `npm test` covers worker startup, health polling, inference timeouts and
  cancellations, queue limits, restarts, idle shutdown, dispose, response byte
  limits, and port-conflict retries using mocked subprocess and local HTTP
  servers. It does not download the Whisper model or run the real server.
- CI runs `npm ci` and `npm test` on Windows and Ubuntu with Node.js 24 on every
  push to `main` and every pull request; see
  [`.github/workflows/ci.yml`](.github/workflows/ci.yml). Run the same commands
  locally with `npm ci && npm test`.

## Troubleshooting

- **"whisper-server not found" / "Whisper model not found"**: run
  `scripts/setup.ps1` (Windows) or `scripts/setup.sh` (Linux/macOS) or check
  `serverPath` / `modelPath`.
- **First recording is slow**: the first request starts the server and loads the
  model (~8.5 s). Later requests reuse the warm server.
- **Voice settings shows the provider as standby**: this is expected until the
  first recording; the provider starts on demand.
- **Switch back to SenseVoice**: choose `SenseVoice` in the voice settings, or
  set `speech-to-text.defaultProvider` to `sensevoice-local` in your profile
  patch.
- **Memory**: the warm server uses about 3.6 GB private memory. Set
  `idleTimeoutMs` (for example `300000`) to stop it after idle.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT — see [LICENSE](LICENSE).

## Acknowledgements

- [whisper.cpp](https://github.com/ggml-org/whisper.cpp) by Georgi Gerganov and
  contributors (MIT)
- [Whisper](https://github.com/openai/whisper) by OpenAI (MIT)
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (MIT)
