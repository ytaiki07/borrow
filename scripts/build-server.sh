#!/usr/bin/env bash
# Builds the server for a VM into dist/borrow-server: workerd (Cloudflare's open-source Workers
# runtime) with wrangler.jsonc and all its code (the server's .wasm, built from blood/, and the thin
# JavaScript in src/core that hands it to the runtime) inside, the
# same code `bun run deploy` puts on Cloudflare. It needs no other files on the VM.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
mkdir -p dist
node_modules/.bin/workerd compile wrangler.jsonc > dist/borrow-server.tmp
chmod 755 dist/borrow-server.tmp
mv dist/borrow-server.tmp dist/borrow-server
