#!/usr/bin/env bash
# Setup hook for bb worktrees: bb runs `env bash .bb-env-setup.sh` in each new worktree it
# creates (`bb guide environments`). Nothing else runs it: not CI, not an npm script.
#
# `npm ci` writes over a gigabyte into every worktree. On macOS (APFS), when the main checkout
# already has node_modules installed from the same package-lock.json, this clones it
# copy-on-write instead (`cp -c`, a few MB), and `npm install` checks what the clone has.
# Otherwise, or on any other system, it runs a plain `npm ci`.
#
# Quiet, and it always exits 0: a setup problem must never keep the environment from opening.

set -u

log() { printf '.bb-env-setup.sh: %s\n' "$*" >&2; }

[ -n "${CI:-}" ] && exit 0
[ -f package-lock.json ] || exit 0
command -v npm >/dev/null 2>&1 || { log "npm not found; run npm ci by hand"; exit 0; }

out="$(mktemp -t bb-env-setup.XXXXXX 2>/dev/null || mktemp)" || out=/dev/null
trap 'rm -f "$out"' EXIT

# Runs a command quietly; on failure shows the end of its output.
run() {
  if "$@" >"$out" 2>&1; then return 0; fi
  log "'$*' failed:"; tail -n 20 "$out" >&2; return 1
}

# The main checkout, as an absolute path: the parent of the git common dir.
main="$(cd "$(git rev-parse --git-common-dir 2>/dev/null)/.." 2>/dev/null && pwd -P)" || main=

can_clone() {
  [ "$(uname -s)" = Darwin ] || return 1
  [ -n "$main" ] && [ "$main" != "$(pwd -P)" ] || return 1
  [ ! -e node_modules ] && [ -d "$main/node_modules" ] || return 1
  cmp -s package-lock.json "$main/package-lock.json" || return 1
  # clonefile(2) needs APFS, and both trees on the same volume.
  [ "$(stat -f %d .)" = "$(stat -f %d "$main/node_modules")" ] || return 1
  mount | grep -qF " on $(df -P . | awk 'NR==2 {print $NF}') (apfs" || return 1
}

if can_clone; then
  if cp -c -R "$main/node_modules" node_modules 2>"$out"; then
    # The clone is a whole install from the same lockfile. If `npm install` fails on it (a
    # lifecycle script, the network), keep it: `npm ci` would delete it and most likely fail
    # the same way.
    if run npm install --prefer-offline --no-audit --no-fund; then
      log "node_modules cloned from $main"
    else
      log "kept node_modules cloned from $main; run npm ci by hand if it misbehaves"
    fi
    # npm install must not change the tracked lockfile.
    git diff --quiet -- package-lock.json 2>/dev/null || git checkout -q -- package-lock.json
    exit 0
  fi
  log "cp -c failed: $(head -n 1 "$out")"
  rm -rf node_modules
fi

run npm ci --no-audit --no-fund || log "npm ci failed; run it by hand"
exit 0
