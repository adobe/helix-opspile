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

// CI's deploy job (.github/workflows/ci.yml): what docs/models/DeployOrder.tla assumes of it. The
// deploys run one at a time, in the order their runs' tests finished, so every one waits its
// turn, and only the run of main's head deploys: an older commit's would roll production back.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { parse } from 'yaml';

const CI = new URL('../.github/workflows/ci.yml', import.meta.url);
const { deploy } = parse(readFileSync(CI, 'utf8')).jobs;
const { steps } = deploy;
const check = steps.findIndex((s) => s.id === 'head');
const GO = 'steps.head.outputs.deploy == \'yes\'';

const SHA = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const dir = mkdtempSync(join(tmpdir(), 'deploy-workflow-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Runs the check's script as GitHub does (`bash -e`), with a `git` whose `ls-remote` prints
 * `remote` and exits `code`: its outputs, its log and its exit code.
 */
function runCheck(remote, code = 0) {
  const bin = mkdtempSync(join(dir, 'bin-'));
  const git = join(bin, 'git');
  writeFileSync(git, `#!/bin/sh\n[ "$1" = ls-remote ] || exit 9\nprintf '%s' '${remote}'\nexit ${code}\n`);
  chmodSync(git, 0o755);
  const output = join(bin, 'output');
  writeFileSync(output, '');
  const r = spawnSync('bash', ['-e', '-c', steps[check].run], {
    encoding: 'utf8',
    env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_SHA: SHA, GITHUB_OUTPUT: output,
    },
  });
  return { outputs: readFileSync(output, 'utf8'), log: r.stdout + r.stderr, status: r.status };
}

describe('the deploy workflow', () => {
  it('deploys one at a time, and every deploy waits its turn', () => {
    assert.deepEqual(deploy.concurrency, {
      group: 'deploy-prod', 'cancel-in-progress': false, queue: 'max',
    });
  });

  it('checks out the run\'s own commit, once, and checks it is main\'s head first', () => {
    const checkouts = steps.filter((s) => /^actions\/checkout@/.test(s.uses || ''));
    assert.equal(checkouts.length, 1, 'every step deploys from one checkout');
    assert.equal(steps[0], checkouts[0]);
    assert.equal(checkouts[0].with?.ref, undefined, 'github.sha, whose workflow this is');
    assert.equal(check, 1, 'the check comes before any step that deploys');
  });

  it('runs every step after the check only when it said so', () => {
    assert.ok(steps.length > check + 1);
    for (const step of steps.slice(check + 1)) {
      assert.equal(step.if, GO, step.name || step.uses || step.run);
    }
  });

  it('labels each version with the run\'s commit, which it deploys', () => {
    const messages = steps.flatMap((s) => (s.run || '').match(/--message "[^"]*"/g) || []);
    // The portal, the renderer and the inbox.
    assert.equal(messages.length, 3);
    for (const m of messages) {
      assert.match(m, /^--message "ci \$\{GITHUB_SHA::7\}"$/);
    }
  });

  describe('its check', () => {
    it('deploys the run\'s commit while it is main\'s head', () => {
      const r = runCheck(`${SHA}\trefs/heads/main\n`);
      assert.equal(r.status, 0, r.log);
      assert.equal(r.outputs, 'deploy=yes\n');
    });

    it('skips, and says why, once main moved on', () => {
      const r = runCheck(`${NEWER}\trefs/heads/main\n`);
      assert.equal(r.status, 0, r.log);
      assert.equal(r.outputs, '');
      assert.match(r.log, /::notice::main is at bbbbbbb now, not aaaaaaa/);
    });

    it('fails when main\'s head is unknown: neither deploys nor skips', () => {
      for (const [remote, code] of [['', 2], ['', 128], ['oops\trefs/heads/main\n', 0], ['', 0]]) {
        const r = runCheck(remote, code);
        assert.notEqual(r.status, 0, `${JSON.stringify(remote)} ${code}`);
        assert.equal(r.outputs, '');
      }
    });
  });
});
