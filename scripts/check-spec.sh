#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
JAVA="${JAVA:-$HOME/.local/opt/jdk/bin/java}"
TLA2TOOLS="${TLA2TOOLS:-$HOME/.local/opt/tlaplus/tla2tools.jar}"
[ -x "$JAVA" ] || JAVA="$(command -v java || true)"
[ -n "$JAVA" ] || { echo "check-spec: Java が見つからない。~/.local/opt/jdk に入れるか JAVA で指定する" >&2; exit 1; }
[ -f "$TLA2TOOLS" ] || { echo "check-spec: tla2tools.jar が見つからない。~/.local/opt/tlaplus に置くか TLA2TOOLS で指定する" >&2; exit 1; }
META="$(mktemp -d)"
trap 'rm -rf "$META"' EXIT
cd "$ROOT/spec"
for run in Borrow.cfg:Borrow.tla Liveness.cfg:Borrow.tla Store.cfg:MCStore.tla; do
  cfg="${run%%:*}"
  module="${run#*:}"
  echo "check-spec: $cfg"
  "$JAVA" -XX:+UseParallelGC -cp "$TLA2TOOLS" tlc2.TLC -workers auto -noGenerateSpecTE -metadir "$META/$cfg" -config "$cfg" "$module"
done
