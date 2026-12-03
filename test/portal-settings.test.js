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
import { describe, it } from 'node:test';
import {
  droppedBindings, NAMES, portalDomains, portalServices, portalVars,
} from '../scripts/portal-settings.mjs';

// What a deployed portal Worker lists, as the API does (made up).
const DEPLOYED = [
  { type: 'plain_text', name: 'ACCESS_AUD' },
  { type: 'plain_text', name: 'ACCESS_TEAM_DOMAIN' },
  { type: 'd1', name: 'DB' },
  { type: 'r2_bucket', name: 'FILES' },
  { type: 'service', name: 'OPSPILE' },
  { type: 'plain_text', name: 'PORTAL_DOMAINS' },
  { type: 'plain_text', name: 'PORTAL_INTEGRATION_AUD' },
  { type: 'plain_text', name: 'PORTAL_NAME' },
  { type: 'plain_text', name: 'PUBLIC_ORIGIN' },
];
const FULL = {
  PORTAL_DOMAINS: 'example.test',
  ACCESS_TEAM_DOMAIN: 'https://team.example.test',
  PORTAL_ACCESS_AUD: 'aud',
  PORTAL_INTEGRATION_AUD: 'integration',
  PORTAL_ORIGIN: 'https://portal.example.test',
  PORTAL_OPSPILE_WORKER: 'inbox',
};

describe('the portal\'s deploy settings', () => {
  it('names the vars as the Worker reads them, from what they are exported as', () => {
    const vars = Object.fromEntries(portalVars(FULL, 'test').map((v) => [v.name, v.value]));
    assert.deepEqual(vars, {
      PORTAL_DOMAINS: 'example.test',
      ACCESS_TEAM_DOMAIN: 'https://team.example.test',
      ACCESS_AUD: 'aud',
      PORTAL_INTEGRATION_AUD: 'integration',
      PUBLIC_ORIGIN: 'https://portal.example.test',
      PORTAL_NAME: 'test',
    });
    // The portal's own team domain first; a name set is kept; nothing defaults locally.
    assert.equal(portalVars({ ...FULL, PORTAL_ACCESS_TEAM_DOMAIN: 'https://own.example.test' }, 'prod')
      .find((v) => v.name === 'ACCESS_TEAM_DOMAIN').value, 'https://own.example.test');
    assert.equal(portalVars({ PORTAL_NAME: 'two' }, 'prod').find((v) => v.name === 'PORTAL_NAME').value, 'two');
    assert.equal(portalVars({}, undefined).find((v) => v.name === 'PORTAL_NAME').value, undefined);
    assert.deepEqual(portalVars({}, 'test').filter((v) => v.required).map((v) => v.from), [
      'PORTAL_DOMAINS', 'PORTAL_ACCESS_TEAM_DOMAIN', 'PORTAL_ACCESS_AUD',
    ]);
    assert.deepEqual(portalServices(FULL), [{ name: 'OPSPILE', from: 'PORTAL_OPSPILE_WORKER', value: 'inbox' }]);
    assert.deepEqual(portalDomains({ PORTAL_WORKER_DOMAINS: ' a.example.test, ,b.example.test' }), ['a.example.test', 'b.example.test']);
  });

  it('says which vars and services a deploy would drop, and what to set for them', () => {
    assert.deepEqual(droppedBindings(DEPLOYED, FULL, 'test'), []);
    const less = { ...FULL, PORTAL_INTEGRATION_AUD: '', PORTAL_OPSPILE_WORKER: undefined };
    assert.deepEqual(droppedBindings(DEPLOYED, less, 'test'), [
      { name: 'OPSPILE', from: 'PORTAL_OPSPILE_WORKER' },
      { name: 'PORTAL_INTEGRATION_AUD', from: 'PORTAL_INTEGRATION_AUD' },
    ]);
    // A var the settings do not know of is dropped too, by its own name.
    assert.deepEqual(droppedBindings([...DEPLOYED, { type: 'plain_text', name: 'OLD' }], FULL, 'test'), [
      { name: 'OLD', from: null },
    ]);
    assert.deepEqual(droppedBindings(undefined, FULL, 'test'), []);
  });

  it('is what CI deploys: the Workers the config names, through the deploy script', () => {
    assert.deepEqual(NAMES, { prod: 'helix-opspile-portal', test: 'helix-opspile-portal-test' });
    const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    assert.match(ci, /node scripts\/deploy-portal\.mjs/);
    // Every variable the settings read reaches the deploy job.
    for (const from of [...portalVars({}, 'test'), ...portalServices({})].map((v) => v.from)
      .concat('PORTAL_WORKER', 'PORTAL_WORKER_DOMAINS')) {
      assert.match(ci, new RegExp(`${from}: \\$\\{\\{ secrets\\.${from} \\}\\}`), from);
    }
  });
});
