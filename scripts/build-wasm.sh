#!/usr/bin/env bash
# Builds the server (blood/server, with blood/core) into dist/borrow.wasm: one WebAssembly module
# that is the whole server. Where and how it runs is up to whoever deploys it (see README).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"
command -v blood > /dev/null || { echo "build-wasm: Blood (blood) が見つからない。README のセットアップの手順で入れてから実行する" >&2; exit 1; }
cd "$ROOT/blood"
mkdir -p "$ROOT/dist"
blood build bcore_wasm --target wasm32-unknown-unknown --emit cdylib --release -o "$ROOT/dist/borrow.wasm"
