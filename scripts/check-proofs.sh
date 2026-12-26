#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VECTORS="test/lean-vectors.json"
export PATH="$HOME/.elan/bin:$PATH"
command -v lake > /dev/null || { echo "check-proofs: Lean (lake) が見つからない。elan で入れてから実行する" >&2; exit 1; }
cd "$ROOT/proofs"
lake build
lake exe vectors > "$ROOT/$VECTORS"
cd "$ROOT"
git diff --quiet -- "$VECTORS" || { echo "check-proofs: $VECTORS が Lean のモデルと合っていない。生成し直した内容をコミットする" >&2; exit 1; }
"$ROOT/scripts/build-wasm.sh" > /dev/null
bunx vitest run --project unit test/lean-conformance.test.ts
