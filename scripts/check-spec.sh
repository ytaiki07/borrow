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
for run in Integrate.cfg:Integrate.tla Integrate-live.cfg:Integrate.tla Store.cfg:MCStore.tla Names-reserve.cfg:MCNames.tla Names-rewrite.cfg:MCNames.tla Names-two-reserve.cfg:MCNames.tla Names-two-rewrite.cfg:MCNames.tla; do
  cfg="${run%%:*}"
  module="${run#*:}"
  echo "check-spec: $cfg"
  "$JAVA" -XX:+UseParallelGC -cp "$TLA2TOOLS" tlc2.TLC -workers auto -noGenerateSpecTE -metadir "$META/$cfg" -config "$cfg" "$module"
done
# These must fail, so that the properties above are known to say something: without the check by
# lines a later change overwrites one it never saw, a text merge lets a broken call in, and
# checking names alone can keep a refactoring out for ever.
for run in "Integrate-none.cfg:Integrate.tla:Invariant NoLostUpdate is violated" "Names-text.cfg:MCNames.tla:Invariant Fits is violated" "Names-names.cfg:MCNames.tla:Temporal property RefactorsLand was violated"; do
  cfg="${run%%:*}"
  rest="${run#*:}"
  module="${rest%%:*}"
  want="${rest#*:}"
  echo "check-spec: $cfg (must find: $want)"
  out="$("$JAVA" -XX:+UseParallelGC -cp "$TLA2TOOLS" tlc2.TLC -workers auto -noGenerateSpecTE -metadir "$META/$cfg" -config "$cfg" "$module" 2>&1 || true)"
  if ! printf '%s' "$out" | grep -q "$want"; then
    printf '%s\n' "$out" | tail -20
    echo "check-spec: $cfg did not find what it should" >&2
    exit 1
  fi
done
