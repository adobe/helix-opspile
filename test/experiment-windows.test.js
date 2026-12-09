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

/*
 * No suite may depend on where today falls against an experiment's window (src/experiments.js):
 * the clock passes a window's edge with no change to the code, and a suite that passed the day
 * before fails from then on (the quiet experiment's `from` once failed the agent-delivery and
 * watch tests, whose channel no one in the inbox had posted in). So the suites whose thread
 * agents take their turns through the experiments' arms, with a D1, run again with the clock
 * moved to each edge still ahead (`from`, `until`, `released`; test/clock.js): between two edges,
 * the same experiments run.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXPERIMENTS } from '../src/experiments.js';

const SUITES = ['agent-delivery', 'watches'];
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLOCK = new URL('./clock.js', import.meta.url).href;

/** The experiments' edges still ahead, each once, in order. */
const EDGES = [...new Set(EXPERIMENTS.flatMap((x) => [x.from, x.until, x.released]))]
  .filter(Boolean).map(Date.parse).filter((t) => t > Date.now())
  .sort((a, b) => a - b);

/** Suite `name` run with the clock at `at` (epoch ms): its exit code and what it wrote. */
function run(name, at) {
  const env = { ...process.env, OPSPILE_TEST_NOW: new Date(at).toISOString() };
  // A test file's own process, not one the runner reads.
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', CLOCK, '--test-reporter=dot', `test/${name}.test.js`],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    const add = (d) => {
      out += d;
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.on('error', reject);
    child.on('close', (code) => resolve({ name, code, out }));
  });
}

describe('the agents\' suites at the experiments\' edges still ahead', () => {
  for (const at of EDGES) {
    it(`pass from ${new Date(at).toISOString()}`, async () => {
      for (const r of await Promise.all(SUITES.map((s) => run(s, at)))) {
        assert.equal(r.code, 0, `test/${r.name}.test.js fails from then on:\n${r.out}`);
      }
    });
  }
});
