#!/usr/bin/env bash
# Sets up whisper.cpp and the Whisper model for dsh-whisper-voice on Linux and macOS.
#
# Linux x86_64 downloads the pinned official whisper.cpp v1.9.2 binary archive.
# macOS and other architectures build whisper.cpp v1.9.2 from source (requires
# git, cmake and a C/C++ compiler).
#
# Before downloading, prints the source URL, destination and size. Existing
# files with the expected SHA-256 are reused. Unverified versions or models are
# rejected.
set -euo pipefail

PINNED_VERSION="v1.9.2"
PINNED_MODEL="ggml-large-v3-turbo-q5_0.bin"
LINUX_X64_ASSET="whisper-bin-ubuntu-x64.tar.gz"
LINUX_X64_SHA256="46811a3ecf584307480a220b9ef5ff81b7b22dc41577cbc274ce3afc61f753b1"
MODEL_SHA256="394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2"
MODEL_SIZE=574041195
LINUX_X64_SIZE=9497583

TEMP_PATHS=()
cleanup_temp() {
  if [ "${#TEMP_PATHS[@]}" -gt 0 ]; then rm -rf "${TEMP_PATHS[@]}"; fi
}
trap cleanup_temp EXIT

VERSION="$PINNED_VERSION"
MODEL="$PINNED_MODEL"
TARGET_DIR="${HOME}/.dsh/speech-to-text/whisper"
FORCE=0
CHECK_ONLY=0
SKIP_MODEL=0

usage() {
  cat <<EOF
Usage: scripts/setup.sh [options]

Options:
  --target-dir DIR   Installation directory (default: ~/.dsh/speech-to-text/whisper)
  --force            Re-download and overwrite existing files
  --check-only       Verify an existing install without downloading
  --skip-model       Install/verify whisper-server only (no model download)
  -h, --help         Show this help

Environment:
  DSH_WHISPER_VERSION  Only v1.9.2 is pinned; other values are rejected
  DSH_WHISPER_MODEL    Only ggml-large-v3-turbo-q5_0.bin is pinned; other values are rejected
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --target-dir) TARGET_DIR="$2"; shift 2 ;;
    --force) FORCE=1; shift ;;
    --check-only) CHECK_ONLY=1; shift ;;
    --skip-model) SKIP_MODEL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done
VERSION="${DSH_WHISPER_VERSION:-$VERSION}"
MODEL="${DSH_WHISPER_MODEL:-$MODEL}"

BIN_DIR="$TARGET_DIR/bin"
MODEL_DIR="$TARGET_DIR/models"
SERVER_BIN="$BIN_DIR/whisper-server"
MODEL_PATH="$MODEL_DIR/$MODEL"
OS="$(uname -s)"
ARCH="$(uname -m)"

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print tolower($1)}'
  else shasum -a 256 "$1" | awk '{print tolower($1)}'; fi
}

format_bytes() {
  local b=$1
  if [ "$b" -ge 1073741824 ]; then awk -v b="$b" 'BEGIN{printf "%.2f GB", b/1073741824}'
  elif [ "$b" -ge 1048576 ]; then awk -v b="$b" 'BEGIN{printf "%.1f MB", b/1048576}'
  else awk -v b="$b" 'BEGIN{printf "%.0f KB", b/1024}'; fi
}

verify_model() {
  [ -f "$MODEL_PATH" ] || return 1
  [ "$(sha256 "$MODEL_PATH")" = "$MODEL_SHA256" ]
}

check_only() {
  local failed=0
  if [ "$VERSION" != "$PINNED_VERSION" ] || [ "$MODEL" != "$PINNED_MODEL" ]; then
    echo "CheckOnly supports only whisper.cpp $PINNED_VERSION and $PINNED_MODEL." >&2
    exit 1
  fi
  if [ ! -x "$SERVER_BIN" ]; then echo "INVALID: server: $SERVER_BIN missing or not executable"; failed=1
  elif ! "$SERVER_BIN" --help >/dev/null 2>&1; then echo "INVALID: server: $SERVER_BIN failed to run"; failed=1
  else echo "server OK: $SERVER_BIN"
  fi
  if [ -f "$MODEL_PATH" ]; then
    if [ "$(sha256 "$MODEL_PATH")" = "$MODEL_SHA256" ]; then echo "model OK: $MODEL_PATH"; else echo "INVALID: model: SHA-256 mismatch"; failed=1; fi
  elif [ "$SKIP_MODEL" = 1 ]; then echo "model skipped"
  else echo "INVALID: model: $MODEL_PATH missing"; failed=1
  fi
  [ "$failed" = 0 ] || exit 1
  echo "Installation verified: $TARGET_DIR"
}

if [ "$CHECK_ONLY" = 1 ]; then check_only; exit 0; fi

if [ "$VERSION" != "$PINNED_VERSION" ]; then
  echo "No pinned SHA-256 for whisper.cpp $VERSION. This script installs only $PINNED_VERSION. For another version, build from source and verify the binary yourself." >&2
  exit 1
fi
if [ "$MODEL" != "$PINNED_MODEL" ]; then
  echo "No pinned SHA-256 for model $MODEL. This script installs only $PINNED_MODEL. Download and verify another model manually." >&2
  exit 1
fi

mkdir -p "$BIN_DIR" "$MODEL_DIR"

download() {
  local uri="$1" out="$2" expected="$3"
  local dir; dir="$(dirname "$out")"
  mkdir -p "$dir"
  # Check free space (POSIX: use df -Pk).
  local need_kb; need_kb=$(( (expected + 1023) / 1024 ))
  local free_kb; free_kb=$(df -Pk "$dir" | awk 'NR==2 {print $4}')
  if [ "$free_kb" -lt "$need_kb" ]; then
    echo "Not enough free disk space in $dir: need $(format_bytes "$expected"), available $(format_bytes $((free_kb * 1024))). Free space and retry." >&2
    exit 1
  fi
  echo "Downloading:"
  echo "  source: $uri"
  echo "  save:   $out"
  echo "  size:   $(format_bytes "$expected")"
  if ! curl -fL --retry 3 --retry-delay 2 --connect-timeout 30 -sS -o "$out" "$uri"; then
    rm -f "$out"
    echo "Download failed for $uri. Check network connectivity and retry." >&2
    exit 1
  fi
  local got; got=$(wc -c < "$out" | tr -d ' ')
  if [ "$got" -ne "$expected" ]; then
    rm -f "$out"
    echo "Downloaded size mismatch for $out: expected $expected bytes, got $got. Retry the command." >&2
    exit 1
  fi
  echo "  downloaded $(format_bytes "$got")"
}

install_server() {
  if [ -x "$SERVER_BIN" ] && [ "$FORCE" = 0 ]; then
    if "$SERVER_BIN" --help >/dev/null 2>&1; then
      echo "whisper-server already present and runs: $SERVER_BIN"
      return
    fi
    echo "Existing whisper-server failed to run; reinstalling."
  fi

  if [ "$OS" = "Linux" ] && [ "$ARCH" = "x86_64" ]; then
    local archive; archive="$(mktemp "${TMPDIR:-/tmp}/whisper-dl-XXXXXX")"
    local extract; extract="$(mktemp -d "${TMPDIR:-/tmp}/whisper-bin-XXXXXX")"
    TEMP_PATHS+=("$archive" "$extract")
    download "https://github.com/ggml-org/whisper.cpp/releases/download/$VERSION/$LINUX_X64_ASSET" "$archive" "$LINUX_X64_SIZE"
    local got; got=$(sha256 "$archive")
    if [ "$got" != "$LINUX_X64_SHA256" ]; then
      echo "SHA-256 mismatch for $LINUX_X64_ASSET: expected $LINUX_X64_SHA256, got $got. Delete and retry." >&2
      exit 1
    fi
    echo "SHA-256 OK: $LINUX_X64_ASSET"
    tar -xzf "$archive" --strip-components=1 -C "$extract"
    if [ ! -f "$extract/whisper-server" ]; then
      echo "whisper-server was not found in $LINUX_X64_ASSET. The archive is corrupt or unexpected; retry." >&2
      exit 1
    fi
    cp -R "$extract/." "$BIN_DIR/"
    chmod +x "$BIN_DIR/whisper-server"
  else
    if [ "$OS" = "MINGW64_NT" ] || [ "$OS" = "MSYS_NT" ] || [ "$OS" = "CYGWIN_NT" ]; then
      echo "This script supports Linux and macOS. On Windows use scripts/setup.ps1." >&2
      exit 1
    fi
    echo "No official pinned whisper-server binary for $OS $ARCH; building whisper.cpp $VERSION from source."
    if ! command -v git >/dev/null 2>&1 || ! command -v cmake >/dev/null 2>&1 || ! command -v c++ >/dev/null 2>&1; then
      echo "Building from source needs git, cmake and a C++ compiler (for macOS: xcode-select --install and brew install cmake)." >&2
      exit 1
    fi
    local src; src="$(mktemp -d "${TMPDIR:-/tmp}/whisper-src-XXXXXX")"
    local build; build="$(mktemp -d "${TMPDIR:-/tmp}/whisper-build-XXXXXX")"
    TEMP_PATHS+=("$src" "$build")
    git clone --depth 1 --branch "$VERSION" https://github.com/ggml-org/whisper.cpp.git "$src"
    cmake -S "$src" -B "$build" -DCMAKE_BUILD_TYPE=Release -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON -DWHISPER_BUILD_SERVER=ON
    cmake --build "$build" --config Release --target whisper-server -j "$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
    local built; built="$(find "$build" -name 'whisper-server' -type f | head -n 1)"
    if [ -z "$built" ]; then echo "Build did not produce whisper-server. See the cmake output above." >&2; exit 1; fi
    cp -R "$(dirname "$built")/." "$BIN_DIR/"
    chmod +x "$BIN_DIR/whisper-server"
    echo "Built whisper-server from source: $SERVER_BIN"
  fi
  if ! "$SERVER_BIN" --help >/dev/null 2>&1; then
    echo "$SERVER_BIN did not start correctly. Check shared library dependencies (for example ldd \"$SERVER_BIN\") and reinstall." >&2
    exit 1
  fi
}

install_model() {
  if [ "$SKIP_MODEL" = 1 ]; then echo "Model install skipped (--skip-model)."; return; fi
  if verify_model && [ "$FORCE" = 0 ]; then
    echo "Model already verified: $MODEL_PATH"
    return
  fi
  if [ -f "$MODEL_PATH" ]; then echo "Existing model does not match the pinned SHA-256; downloading again."; fi
  local part="$MODEL_PATH.part"
  TEMP_PATHS+=("$part")
  download "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$MODEL" "$part" "$MODEL_SIZE"
  local got; got=$(sha256 "$part")
  if [ "$got" != "$MODEL_SHA256" ]; then
    rm -f "$part"
    echo "SHA-256 mismatch for $MODEL: expected $MODEL_SHA256, got $got. Check network/proxy and retry." >&2
    exit 1
  fi
  echo "SHA-256 OK: $MODEL"
  mv -f "$part" "$MODEL_PATH"
}

echo "Target directory: $TARGET_DIR"
install_server
install_model

echo
echo "Installed and verified:"
echo "  server: $SERVER_BIN"
if [ "$SKIP_MODEL" = 0 ]; then echo "  model:  $MODEL_PATH"; fi
echo
echo 'Restart the DeepSeek Harness Web UI, then select "Whisper large-v3-turbo (q5_0)" in the voice settings.'
echo 'If the voice settings report missing files, run with --check-only to verify the installation.'
