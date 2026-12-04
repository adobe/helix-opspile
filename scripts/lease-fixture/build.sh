#!/usr/bin/env bash
# Read-only CI, scratch checkout of the immutable candidate. No synthesized PTY decision.
set -euo pipefail
root=$PWD
cd "$1"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export GOMAXPROCS=4
# Guest and trusted host from the same package; nothing from this build is published or deployed.
CGO_ENABLED=0 GOOS=wasip1 GOARCH=wasm go build -p 4 -trimpath -o "$work/slicc-wasip1-wasm.wasm" ./cmd/slicc
node scripts/npm-stage.mjs --wasi-only --version 0.0.0-opspile-test --from "$work" --out "$work/pkg"
cp -R "$work/pkg/wasi-slicc/." "$root/node_modules/@ai-ecoverse/wasi-slicc/"
# Test-only adapter over the native registry. Replace the document in this *test build* so
# even a bug in the test driver cannot discover, attach to, or navigate a real browser.
node - "$root" "$work" <<'JS'
const { resolve } = require('node:path');
const { writeFileSync } = require('node:fs');
const [, , repo, tmp] = process.argv;
writeFileSync(resolve(tmp, 'overlay.json'), JSON.stringify({ Replace: {
  [resolve('internal/lease/browser.go')]: resolve(repo, 'scripts/lease-fixture/document.go'),
  [resolve('cmd/slicc/opspile_test.go')]: resolve(repo, 'scripts/lease-fixture/broker_test.go'),
} }));
JS
go test -p 4 -overlay "$work/overlay.json" -c -o "$work/broker-test" ./cmd/slicc
cd "$root"
OPSPILE_FIXTURE_BROKER="$work/broker-test" node --test test/lease-workerd.test.js
