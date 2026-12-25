#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.moon/bin:$PATH"
command -v moon > /dev/null || { echo "build-core: MoonBit (moon) が見つからない。~/.moon に入れてから実行する" >&2; exit 1; }
cd "$ROOT/core"
moon build --target js --release
mkdir -p "$ROOT/src/generated"
cp _build/js/release/build/core.js _build/js/release/build/core.d.ts _build/js/release/build/moonbit.d.ts "$ROOT/src/generated/"
