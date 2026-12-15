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

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { before, describe, it } from 'node:test';
import {
  AT_ONCE, fingerprint, fingerprintOf, LIMIT_MS, models, pool, ROOT, run, WALL_MS,
} from '../scripts/models.mjs';

/** What a broken configuration may end in: a property it breaks, not a model that does not run. */
const VIOLATIONS = ['invariant', 'invariant-init', 'action-property', 'implied-init', 'liveness', 'deadlock'];
const all = models();

// Every configuration is checked at once, AT_ONCE worker threads at a time, before the tests
// that read the results: in a test of its own each, they would run one after another.
// OPSPILE_MODELS=quick (CI's test job) leaves the configurations to CI's models job, which runs
// `npm run models`: the rest of these tests are quick.
const QUICK = process.env.OPSPILE_MODELS === 'quick';
const results = new Map();
before(async () => {
  if (QUICK) {
    return;
  }
  const jobs = all.flatMap((m) => m.configs.map((c) => async () => {
    const t = Date.now();
    const r = await run(m, c).catch((e) => ({ status: 'error', message: e.message }));
    results.set(`${m.name}/${c.file}`, { ...r, ms: Date.now() - t });
  }));
  await pool(jobs, AT_ONCE);
});

describe('the models of docs/models', () => {
  it('are there', () => {
    assert.ok(all.length, 'docs/models has no model');
  });

  for (const m of all) {
    describe(m.name, () => {
      it('says in its header what it is of', () => {
        assert.ok(m.summary, `${m.file} starts with no (* … *) header saying what it models`);
      });

      it('names the functions it stands for, as they were when it was compared with them', () => {
        assert.ok(m.code.length, `${m.file} names no code: add a Code: block (docs/models/README.md)`);
        for (const c of m.code) {
          const now = fingerprint(c.file, c.fn);
          assert.ok(now, `${m.file} names ${c.fn} in ${c.file}, which has no such top-level function (or job)`);
          assert.equal(c.hash, now, `${c.fn} (${c.file}) changed since ${m.file} was compared with it. `
            + 'Compare the model with the code, change the model where they differ, then '
            + `npm run models -- --stamp ${m.name}`);
        }
      });

      it('has its own configuration and one that must fail', () => {
        assert.ok(m.configs.some((c) => c.file === `${m.name}.cfg`), `${m.name}.cfg is missing`);
        assert.ok(m.configs.some((c) => c.broken), `${m.name}Broken.cfg is missing: a model that never failed proves nothing`);
      });

      for (const c of m.configs) {
        it(c.broken ? `fails with ${c.file}` : `holds with ${c.file}`, { skip: QUICK && 'checked by CI\'s models job' }, () => {
          const r = results.get(`${m.name}/${c.file}`);
          assert.notEqual(r.status, 'timeout', `${c.file} took more than ${r.wall ? `${WALL_MS / 1000} s on the clock`
            : `${LIMIT_MS / 1000} s of CPU`}: bound it tighter for npm test, and check bigger bounds by hand `
            + '(docs/models/README.md)');
          if (c.broken) {
            assert.ok(VIOLATIONS.includes(r.status), `${c.file} must break a property, and ended ${r.status}${r.message ? `: ${r.message}` : ''}`);
          } else {
            assert.equal(r.status, 'ok', `${c.file}: ${r.status} ${r.name || r.message || ''}`);
          }
        });
      }
    });
  }
});

describe('the fingerprint of a workflow\'s job', () => {
  const WORKFLOW = '.github/workflows/example.yml';
  const source = [
    'jobs:',
    '  deploy:',
    '    concurrency:',
    '      group: deploy-prod',
    '    env:',
    '      A: a',
    '    steps:',
    '      - uses: actions/checkout@v6',
    '        with:',
    '          ref: main',
    '      - run: npm run deploy',
    '        env:',
    '          B: b',
    '',
  ].join('\n');
  const of = (text) => fingerprintOf(WORKFLOW, text, 'deploy');

  it('is of the job\'s steps and settings, not its comments, layout or env', () => {
    assert.match(of(source), /^[0-9a-f]{8}$/);
    assert.equal(of(`# The deploy.\n${source}`), of(source));
    assert.equal(of(source.replace('ref: main', 'ref: main   # its head')), of(source));
    // A new binding passed to the deploy, as the job's or a step's env.
    assert.equal(of(source.replace('      A:', '      C: x\n      A:')), of(source));
    assert.equal(of(source.replace('          B:', '          D: y\n          B:')), of(source));
  });

  it('changes with a step or a setting', () => {
    assert.notEqual(of(source.replace('ref: main', 'ref: other')), of(source));
    assert.notEqual(of(source.replace('npm run deploy', 'npm run deploy:other')), of(source));
    assert.notEqual(of(source.replace('group: deploy-prod', 'group: other')), of(source));
  });

  it('is none for a job the workflow does not have', () => {
    assert.equal(fingerprintOf(WORKFLOW, source, 'test'), null);
  });
});

describe('npm run models -- --stamp', () => {
  it('passes once it stamped a function that changed', () => {
    // A copy of Watch and the code it names, with notifyWatched changed, stamped there.
    const dir = mkdtempSync(join(tmpdir(), 'models-stamp-'));
    try {
      for (const p of ['src/watches.js', 'src/agent/watches.js', 'docs/models/Watch.tla',
        'docs/models/Watch.cfg', 'docs/models/WatchBroken.cfg', 'docs/models/WatchBrokenMark.cfg']) {
        mkdirSync(dirname(join(dir, p)), { recursive: true });
        copyFileSync(join(ROOT, p), join(dir, p));
      }
      const code = join(dir, 'src/watches.js');
      writeFileSync(code, readFileSync(code, 'utf8').replace('failed += 1;', 'failed += 1 + 0;'));
      const out = execFileSync(process.execPath, [join(ROOT, 'scripts/models.mjs'), '--stamp', 'Watch'], {
        encoding: 'utf8', env: { ...process.env, OPSPILE_MODELS_ROOT: dir },
      });
      assert.match(out, /stamped notifyWatched/);
      assert.doesNotMatch(out, /FAIL/);
      assert.notEqual(readFileSync(join(dir, 'docs/models/Watch.tla'), 'utf8'), readFileSync(join(ROOT, 'docs/models/Watch.tla'), 'utf8'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
