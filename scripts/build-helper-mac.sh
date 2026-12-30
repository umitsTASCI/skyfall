#!/usr/bin/env bash
# Builds the native macOS helper as a universal (arm64 + x86_64) binary.
# Run on macOS with the Xcode command line tools installed: npm run build:helper:mac
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/helper/macos/main.swift"
OUT_DIR="$ROOT/helper/macos/bin"
OUT="$OUT_DIR/Skyfall.Helper"

if [ ! -f "$SRC" ]; then
  echo "Missing source: $SRC" >&2
  exit 1
fi
if ! command -v swiftc >/dev/null 2>&1; then
  echo "swiftc was not found. Install the Xcode command line tools (xcode-select --install)." >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
SDK="$(xcrun --sdk macosx --show-sdk-path 2>/dev/null || true)"

build_arch() {
  local arch="$1"
  local triple="$2"
  local out="$3"
  local args=(-O -whole-module-optimization -target "$triple" "$SRC" -o "$out")
  if [ -n "$SDK" ]; then
    args=(-sdk "$SDK" "${args[@]}")
  fi
  echo "Compiling Skyfall.Helper for $arch ($triple)…"
  swiftc "${args[@]}"
}

build_arch arm64 "arm64-apple-macos11.0" "$OUT_DIR/Skyfall.Helper.arm64"
build_arch x86_64 "x86_64-apple-macos11.0" "$OUT_DIR/Skyfall.Helper.x64"

if command -v lipo >/dev/null 2>&1; then
  lipo -create "$OUT_DIR/Skyfall.Helper.arm64" "$OUT_DIR/Skyfall.Helper.x64" -output "$OUT"
else
  cp "$OUT_DIR/Skyfall.Helper.arm64" "$OUT"
fi
chmod +x "$OUT" "$OUT_DIR/Skyfall.Helper.arm64" "$OUT_DIR/Skyfall.Helper.x64"

echo "Helper ready: $OUT"
ls -lh "$OUT"
