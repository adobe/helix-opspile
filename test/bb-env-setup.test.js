/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

// .bb-env-setup.sh in real git worktrees, with stand-ins for macOS's uname, stat, df, mount
// and cp -c, and for npm, so that it runs the same on Linux (CI) as on a Mac.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  after, beforeEach, describe, it,
} from 'node:test';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '.bb-env-setup.sh');

const STUBS = {
  uname: 'echo "$FAKE_UNAME"',
  // stat -f %d <path>: the device of a path, 2 under $FAKE_OTHER_DEVICE, 1 elsewhere.
  stat: `p="$(cd "$3" 2>/dev/null && pwd -P)" || p="$3"
if [ -n "\${FAKE_OTHER_DEVICE:-}" ]; then
  case "$p" in "$FAKE_OTHER_DEVICE"*) echo 2; exit 0 ;; esac
fi
echo 1`,
  // A mount point with a space, and a disk whose name starts with the other's.
  df: `printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n'
printf '/dev/disk9s1 100 50 50 50%% /Volumes/Fake Disk\\n'`,
  mount: `echo '/dev/disk9s10 on /Volumes/Other (apfs, local)'
echo "/dev/disk9s1 on /Volumes/Fake Disk (\${FAKE_FS:-apfs}, local, journaled)"`,
  cp: `if [ "$1" = -c ]; then shift; echo "clone $*" >>"$FAKE_LOG"; fi
exec /bin/cp "$@"`,
  npm: `echo "npm $*" >>"$FAKE_LOG"
if [ "$1" = ci ]; then mkdir -p node_modules && : >node_modules/.package-lock.json; fi
if [ "$1" = install ]; then exit "\${FAKE_NPM_FAIL:-0}"; fi`,
};

describe('.bb-env-setup.sh', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'bb-env-setup-')));
  const bin = join(tmp, 'bin');
  const log = join(tmp, 'log');
  // Paths with spaces, as a home directory or a volume may have.
  const main = join(tmp, 'check outs', 'main');
  const one = join(tmp, 'check outs', 'wt one');
  const two = join(tmp, 'check outs', 'wt two');
  const fresh = join(tmp, 'check outs', 'new wt');
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_LOG: log,
    FAKE_UNAME: 'Darwin',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  delete env.CI;
  delete env.NODE_ENV;
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, stdio: 'pipe' });

  mkdirSync(bin);
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  // The main checkout is on an old branch with another lockfile; the worktrees on `next`.
  mkdirSync(main, { recursive: true });
  git(main, 'init', '-q', '-b', 'old');
  writeFileSync(join(main, 'package.json'), '{}\n');
  writeFileSync(join(main, 'package-lock.json'), '{"old":true}\n');
  git(main, 'add', 'package.json', 'package-lock.json');
  git(main, 'commit', '-q', '-m', 'old');
  git(main, 'checkout', '-q', '-b', 'next');
  writeFileSync(join(main, 'package-lock.json'), '{"next":true}\n');
  git(main, 'commit', '-q', '-am', 'next');
  git(main, 'checkout', '-q', 'old');
  git(main, 'worktree', 'add', '-q', '--detach', one, 'next');
  git(main, 'worktree', 'add', '-q', '--detach', two, 'next');

  /** Gives a checkout node_modules with a package, finished (as npm leaves it) or not. */
  const install = (dir, finished = true) => {
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), dir);
    if (finished) {
      writeFileSync(join(dir, 'node_modules', '.package-lock.json'), '{}');
    }
  };

  /** Runs the script in a checkout; what it logged, and what it ran. */
  const setup = (cwd, extra = {}) => {
    const r = spawnSync('bash', [SCRIPT], { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
    const ran = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
    return { status: r.status, stderr: r.stderr, ran };
  };

  beforeEach(() => {
    for (const dir of [main, one, two, fresh]) {
      rmSync(join(dir, 'node_modules'), { recursive: true, force: true });
    }
    rmSync(log, { force: true });
    if (existsSync(fresh)) {
      git(main, 'worktree', 'remove', '--force', fresh);
    }
    git(main, 'worktree', 'add', '-q', '--detach', fresh, 'next');
  });

  after(() => rmSync(tmp, { recursive: true, force: true }));

  it('clones from another worktree when the main checkout has another lockfile', () => {
    install(main);
    install(one);
    const r = setup(fresh);
    assert.equal(r.status, 0);
    assert.deepEqual(r.ran, [
      `clone -R ${one}/node_modules node_modules`,
      'npm install --prefer-offline --no-audit --no-fund',
    ]);
    assert.equal(readFileSync(join(fresh, 'node_modules', 'pkg', 'index.js'), 'utf8'), one);
    assert.match(r.stderr, new RegExp(`node_modules cloned from ${one}`));
  });

  it('prefers the main checkout when its lockfile is the same', () => {
    git(main, 'checkout', '-q', '--detach', 'next');
    try {
      install(main);
      install(one);
      assert.deepEqual(setup(fresh).ran[0], `clone -R ${main}/node_modules node_modules`);
    } finally {
      git(main, 'checkout', '-q', 'old');
    }
  });

  it('skips a worktree whose install did not finish', () => {
    install(one, false);
    install(two);
    assert.deepEqual(setup(fresh).ran[0], `clone -R ${two}/node_modules node_modules`);
  });

  it('never takes the checkout it runs in as its source', () => {
    const r = setup(main);
    assert.equal(r.status, 0);
    assert.deepEqual(r.ran, ['npm ci --no-audit --no-fund']);
  });

  it('runs npm ci when no checkout matches', () => {
    install(main);
    install(one, false);
    const r = setup(fresh);
    assert.equal(r.status, 0);
    assert.deepEqual(r.ran, ['npm ci --no-audit --no-fund']);
    assert.equal(r.stderr, '');
  });

  it('skips a checkout on another volume', () => {
    install(one);
    install(two);
    assert.deepEqual(setup(fresh, { FAKE_OTHER_DEVICE: one }).ran[0], `clone -R ${two}/node_modules node_modules`);
    rmSync(join(fresh, 'node_modules'), { recursive: true });
    rmSync(log);
    const r = setup(fresh, { FAKE_OTHER_DEVICE: join(tmp, 'check outs', 'wt') });
    assert.deepEqual(r.ran, ['npm ci --no-audit --no-fund']);
  });

  it('keeps the clone and exits 0 when npm install fails', () => {
    install(one);
    const r = setup(fresh, { FAKE_NPM_FAIL: '1' });
    assert.equal(r.status, 0);
    assert.equal(r.ran.length, 2);
    assert.ok(existsSync(join(fresh, 'node_modules', 'pkg', 'index.js')));
    assert.match(r.stderr, /kept node_modules cloned from/);
  });

  it('runs npm ci off macOS', () => {
    install(one);
    assert.deepEqual(setup(fresh, { FAKE_UNAME: 'Linux' }).ran, ['npm ci --no-audit --no-fund']);
  });

  it('runs npm ci off APFS', () => {
    install(one);
    assert.deepEqual(setup(fresh, { FAKE_FS: 'hfs' }).ran, ['npm ci --no-audit --no-fund']);
  });

  it('does nothing in CI', () => {
    install(one);
    const r = setup(fresh, { CI: 'true' });
    assert.equal(r.status, 0);
    assert.deepEqual(r.ran, []);
  });
});
