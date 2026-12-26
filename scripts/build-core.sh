#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"
command -v blood > /dev/null || { echo "build-core: Blood (blood) が見つからない。README のセットアップの手順で入れてから実行する" >&2; exit 1; }
cd "$ROOT/blood"
mkdir -p "$ROOT/src/generated"
blood build bcore_wasm --target wasm32-unknown-unknown --emit cdylib --release -o "$ROOT/src/generated/core.wasm"
