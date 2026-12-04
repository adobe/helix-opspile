#!/usr/bin/env bash
# Read-only Linux CI. npm ci installed the published WASI guest and its trusted Worker host.
set -euo pipefail
root=$PWD
cd "$1"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export GOMAXPROCS=4
# Exercise the matching published native executable without touching a browser or PTY.
# The signed synthetic-document fixture below needs a test-only native adapter; the released
# CLI intentionally has no means to approve a lease without an operator terminal.
guest="$root/node_modules/@ai-ecoverse/wasi-slicc/package.json"
version=$(node -p 'require(process.argv[1]).version' "$guest")
native="@ai-ecoverse/slicc-linux-amd64@$version"
# Do not silently test a different native registry when the image's pin changes.
release=$(git rev-parse HEAD)
[[ $(npm view "@ai-ecoverse/wasi-slicc@$version" gitHead) == "$release" ]]
[[ $(npm view "$native" gitHead) == "$release" ]]
archive=$(npm pack --silent --ignore-scripts --pack-destination "$work" "$native")
tar -xzf "$work/$archive" -C "$work" package/bin/slicc
"$work/package/bin/slicc" lease worker --help | grep -F 'slicc lease worker --endpoint'
# Refuse before opening a browser, the network or any review, when there is no owner terminal.
if "$work/package/bin/slicc" lease worker --endpoint https://inbox.example/fixture \
    --to "jkt:$(printf 'A%.0s' {1..43})" </dev/null >"$work/noninteractive" 2>&1; then
  exit 1
fi
grep -F 'terminal' "$work/noninteractive"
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
