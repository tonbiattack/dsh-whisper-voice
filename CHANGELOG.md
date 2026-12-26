# Changelog

## Unreleased

- Linux/macOS setup script (`scripts/setup.sh`) with pre-download details, disk
  space checks, pinned SHA-256 verification, idempotent re-runs, and `--check-only`.
- Linux x64 uses the official whisper.cpp v1.9.2 binary; macOS builds from source.
- CI smoke-checks the Linux setup script on Ubuntu.

## 1.0.0 — 2026-12-24

- Initial public release.
- Local Whisper large-v3-turbo provider for DeepSeek Harness via whisper.cpp.
- Japanese-first default with a sentence-style Japanese/English technical-term prompt.
- Portable `cordis.patch.yml` using `dshHomePath` and CPU detection.
- Setup script for Windows x64 with SHA-256 verification.
