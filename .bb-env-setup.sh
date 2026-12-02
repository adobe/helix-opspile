#!/usr/bin/env bash
# Setup hook for bb worktrees: bb runs `env bash .bb-env-setup.sh` in each new worktree it
# creates (`bb guide environments`). Nothing else runs it: not CI, not an npm script
# (test/bb-env-setup.test.js runs it with stand-ins for macOS's tools).
#
# `npm ci` writes over a gigabyte into every worktree. On macOS (APFS), when another checkout
# of this repository (the main checkout first, then every worktree of it) has a finished
# install from the same package-lock.json, this clones its node_modules copy-on-write instead
# (`cp -c`, a few MB), and `npm install` checks what the clone has. Otherwise, or on any other
# system, it runs a plain `npm ci`.
#
# Quiet, and it always exits 0: a setup problem must never keep the environment from opening.

set -u

log() { printf '.bb-env-setup.sh: %s\n' "$*" >&2; }

[ -n "${CI:-}" ] && exit 0
[ -f package-lock.json ] || exit 0
command -v npm >/dev/null 2>&1 || { log "npm not found; run npm ci by hand"; exit 0; }

out="$(mktemp -t bb-env-setup.XXXXXX 2>/dev/null || mktemp)" || out=/dev/null
trap '[ "$out" = /dev/null ] || rm -f "$out"' EXIT

# Runs a command quietly; on failure shows the end of its output.
run() {
  if "$@" >"$out" 2>&1; then return 0; fi
  log "'$*' failed:"; tail -n 20 "$out" >&2; return 1
}

# The checkouts of this repository, as absolute paths: the main checkout (the parent of the
# git common dir), then every worktree. Paths may have spaces.
checkouts() {
  local common
  common="$(git rev-parse --git-common-dir 2>/dev/null)" || return 0
  (cd "$common/.." 2>/dev/null && pwd -P)
  git worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p'
}

# Prints the first other checkout with a finished install (npm writes
# node_modules/.package-lock.json last) from the same lockfile, on this volume.
source_for_clone() {
  local here dev candidate
  here="$(pwd -P)"
  dev="$(stat -f %d .)" || return 1
  checkouts | while IFS= read -r candidate; do
    candidate="$(cd "$candidate" 2>/dev/null && pwd -P)" || continue
    [ "$candidate" != "$here" ] || continue
    [ -f "$candidate/node_modules/.package-lock.json" ] || continue
    cmp -s package-lock.json "$candidate/package-lock.json" || continue
    [ "$(stat -f %d "$candidate/node_modules")" = "$dev" ] || continue
    printf '%s\n' "$candidate"
    break
  done | grep .
}

# clonefile(2) needs macOS and APFS. The mount is found by its device, not by its mount point,
# which may have spaces.
can_clone() {
  local disk
  [ "$(uname -s)" = Darwin ] || return 1
  [ ! -e node_modules ] || return 1
  disk="$(df -P . | awk 'NR==2 {print $1}')"
  mount | awk -v d="$disk on " 'index($0, d) == 1 && /\(apfs/ {f=1} END {exit !f}' || return 1
  src="$(source_for_clone)" || return 1
}

if can_clone; then
  if cp -c -R "$src/node_modules" node_modules 2>"$out"; then
    # The clone is a whole install from the same lockfile. If `npm install` fails on it (a
    # lifecycle script, the network), keep it: `npm ci` would delete it and most likely fail
    # the same way.
    if run npm install --prefer-offline --no-audit --no-fund; then
      log "node_modules cloned from $src"
    else
      log "kept node_modules cloned from $src; run npm ci by hand if it misbehaves"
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
