# Changelog

## Unreleased

- Reproducible SenseVoice vs Whisper benchmark under `benchmark/`: 22 synthetic
  Japanese/mixed and English clips, raw hypotheses, per-clip metrics, and a
  recompute script (`benchmark/recompute.mjs`).
- Benchmark metric unit tests and README comparison table with normalization
  and measurement conditions.
- Linux/macOS setup script (`scripts/setup.sh`) with pre-download details, disk
  space checks, pinned SHA-256 verification, idempotent re-runs, and `--check-only`.
- Linux x64 uses the official whisper.cpp v1.9.2 binary; macOS builds from source.
- CI smoke-checks the Linux setup script on Ubuntu.
- GPU options (Issue #6): CPU remains the explicit default (`useGpu: false`,
  `-ng`); `useGpu: true` enables whisper.cpp GPU backends, falls back to CPU
  with a clear message when a GPU backend fails at startup, and the README
  documents Vulkan build steps and measured CPU/Vulkan numbers on Intel Xe.
  CUDA/Metal/AMD/discrete GPUs are marked unverified.
- README demo GIF of the real DSH voice-input flow, a quick-start overview
  (install command, local processing, resources, existing UI), and a
  side-by-side SenseVoice/Whisper example from the benchmark (Issue #7).

## 1.0.0 — 2026-12-24

- Initial public release.
- Local Whisper large-v3-turbo provider for DeepSeek Harness via whisper.cpp.
- Japanese-first default with a sentence-style Japanese/English technical-term prompt.
- Portable `cordis.patch.yml` using `dshHomePath` and CPU detection.
- Setup script for Windows x64 with SHA-256 verification.
