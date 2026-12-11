#!/usr/bin/env bash
# Read-only Linux CI. npm ci installed the published WASI guest and its trusted Worker host.
set -euo pipefail
root=$PWD
cd "$1"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export GOMAXPROCS=4
# Exercise the published native launcher and its Linux binary without a browser or a PTY.
# Check their gitHead against the Go source used only for the synthetic broker adapter below.
guest="$root/node_modules/@ai-ecoverse/wasi-slicc/package.json"
version=$(node -p 'require(process.argv[1]).version' "$guest")
native="@ai-ecoverse/slicc@$version"
platform="@ai-ecoverse/slicc-linux-amd64@$version"
release=$(git rev-parse HEAD)
for pkg in "@ai-ecoverse/wasi-slicc@$version" "$native" "$platform"; do
  [[ $(npm view "$pkg" gitHead) == "$release" ]]
done
npm install --prefix "$work" --no-save --ignore-scripts --omit=optional --no-audit --no-fund \
  "$native" "$platform"
slicc="$work/node_modules/.bin/slicc"
"$slicc" lease listen --help 2>&1 | grep -F 'slicc lease listen [--plain | --headless [--no-notify]] --endpoint'
# Without --headless, native still requires the operator's terminal (its console, or line prompts
# with --plain) before connecting or processing trust decisions (--headless moves them to
# `slicc lease review`, still a TTY).
if "$slicc" lease listen --endpoint https://inbox.example/fixture --thread fixture \
    </dev/null >"$work/noninteractive" 2>&1; then
  exit 1
fi
grep -F 'requester trust and approval require an owner terminal' "$work/noninteractive"
# Test-only adapter over the native registry. Replace the document in this *test build*, and
# leave out its CDP input, eval, cookie and storage ops (ops.go), so even a bug in the test
# driver cannot discover, attach to, navigate or drive a real browser.
node - "$root" "$work" <<'JS'
const { resolve } = require('node:path');
const { writeFileSync } = require('node:fs');
const [, , repo, tmp] = process.argv;
writeFileSync(resolve(tmp, 'overlay.json'), JSON.stringify({ Replace: {
  [resolve('internal/lease/browser.go')]: resolve(repo, 'scripts/lease-fixture/document.go'),
  [resolve('internal/lease/ops.go')]: '',
  [resolve('cmd/slicc/opspile_test.go')]: resolve(repo, 'scripts/lease-fixture/broker_test.go'),
} }));
JS
go test -p 4 -overlay "$work/overlay.json" -c -o "$work/broker-test" ./cmd/slicc
cd "$root"
OPSPILE_FIXTURE_BROKER="$work/broker-test" node --test test/lease-workerd.test.js
