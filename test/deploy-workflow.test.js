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
// deploys run one at a time, and the one that runs last may be of an older run than one that ran
// before it, so each deploys main's head, and names that commit, not its own run's.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parse } from 'yaml';

const CI = new URL('../.github/workflows/ci.yml', import.meta.url);
const { deploy } = parse(readFileSync(CI, 'utf8')).jobs;
const { steps } = deploy;
/** Every value of `x` that is text, deeply: a step's run, its inputs, its env and its name. */
const texts = (x) => (typeof x === 'string' ? [x] : Object.values(x || {}).flatMap(texts));

describe('the deploy workflow', () => {
  it('deploys one at a time, never cancelling the one that runs', () => {
    assert.deepEqual(deploy.concurrency, { group: 'deploy-prod', 'cancel-in-progress': false });
  });

  it('checks out main\'s head, once, before anything else', () => {
    const checkouts = steps.filter((s) => /^actions\/checkout@/.test(s.uses || ''));
    assert.equal(checkouts.length, 1, 'every step deploys from one checkout');
    assert.equal(steps[0], checkouts[0], 'the checkout is the first step');
    assert.equal(checkouts[0].with?.ref, 'main', 'not the run\'s own commit (github.sha)');
  });

  it('names the commit it checked out, before any step that deploys', () => {
    assert.match(steps[1].run || '', /DEPLOY_SHA=\$sha" >> "\$GITHUB_ENV"/);
    assert.match(steps[1].run, /sha=\$\(git rev-parse HEAD\)/);
  });

  it('names no other commit: no step reads the run\'s own', () => {
    for (const step of steps) {
      for (const text of texts(step)) {
        assert.doesNotMatch(text, /GITHUB_SHA|github\.sha/, `${step.name || step.uses || step.run}`);
      }
    }
  });

  it('labels each version it deploys with the commit deployed', () => {
    const messages = steps.flatMap((s) => (s.run || '').match(/--message "[^"]*"/g) || []);
    // The portal, the renderer and the inbox.
    assert.equal(messages.length, 3);
    for (const m of messages) {
      assert.match(m, /^--message "ci \$\{DEPLOY_SHA::7\}"$/);
    }
  });
});
