#!/usr/bin/env bash
# Builds the borrow command written in Blood (blood/cli) into dist/client/borrow: a single
# native executable that people download and use like git.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"
command -v blood > /dev/null || { echo "build-cli: Blood (blood) が見つからない。README のセットアップの手順で入れてから実行する" >&2; exit 1; }
mkdir -p "$ROOT/dist/client"
cd "$ROOT/blood"
blood build bcli.main --release -o "$ROOT/dist/client/borrow"
