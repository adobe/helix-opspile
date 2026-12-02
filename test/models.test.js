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
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  DIR, fingerprint, models, run,
} from '../scripts/models.mjs';

/** What a broken configuration may end in: a property it breaks, not a model that does not run. */
const VIOLATIONS = ['invariant', 'invariant-init', 'action-property', 'implied-init', 'liveness', 'deadlock'];
const readme = readFileSync(join(DIR, 'README.md'), 'utf8');

describe('the models of docs/models', () => {
  const all = models();

  it('are there', () => {
    assert.ok(all.length, 'docs/models has no model');
  });

  for (const m of all) {
    describe(m.name, () => {
      it('is listed in docs/models/README.md', () => {
        assert.ok(readme.includes(`(${m.file})`), `add ${m.file} to the table of docs/models/README.md`);
      });

      it('names the functions it stands for, as they were when it was compared with them', () => {
        assert.ok(m.code.length, `${m.file} names no code: add a Code: block (docs/models/README.md)`);
        for (const c of m.code) {
          const now = fingerprint(c.file, c.fn);
          assert.ok(now, `${m.file} names ${c.fn} in ${c.file}, which has no such top-level function`);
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
        it(c.broken ? `fails with ${c.file}` : `holds with ${c.file}`, async () => {
          const r = await run(m, c);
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
