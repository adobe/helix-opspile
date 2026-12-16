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
import {
  mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';
import { LAYERS } from '../scripts/computer-images.mjs';
import { imagesUnbuilt } from './images-installed.js';

describe('the images\' tests outside CI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'opspile-images-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const root = pathToFileURL(`${dir}/`);
  const names = Object.values(LAYERS).flat().map((p) => p.name);
  const install = (name, version) => {
    mkdirSync(join(dir, 'node_modules', name), { recursive: true });
    writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
  };
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
    packages: Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0' }])),
  }));

  it('are skipped, saying what to run, where node_modules lacks a package the lockfile pins', () => {
    names.slice(1).forEach((n) => install(n, '1.0.0'));
    const why = imagesUnbuilt({ root, env: {} });
    assert.equal(why, `node_modules is not what package-lock.json pins (${names[0]} is not installed): run npm ci`);
  });

  it('are skipped where it has another version, and run where it is what is pinned', () => {
    install(names[0], '0.9.0');
    assert.match(imagesUnbuilt({ root, env: {} }), new RegExp(`\\(${names[0]} is 0\\.9\\.0, the lockfile pins 1\\.0\\.0\\)`));
    install(names[0], '1.0.0');
    assert.equal(imagesUnbuilt({ root, env: {} }), false);
  });

  it('are never skipped in CI, where a missing package is a failure', () => {
    rmSync(join(dir, 'node_modules'), { recursive: true, force: true });
    assert.equal(imagesUnbuilt({ root, env: { CI: 'true' } }), false);
    assert.ok(imagesUnbuilt({ root, env: {} }));
  });
});
