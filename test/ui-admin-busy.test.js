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
 * Teams and Customers when D1 is overloaded (`call` and `warm` in ui/admin.js): a 503 that says
 * `busy` is asked again once only, and nothing is read ahead meanwhile.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { SCRIPTS } from './ui.js';

const between = (js, from, to) => {
  const a = js.indexOf(from);
  const b = js.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `${from} … ${to}`);
  return js.slice(a, b);
};

/** `call` and `warm` of ui/admin.js, with `answers` (a status a request) for what it sends. */
function load(answers) {
  const js = SCRIPTS['admin.js'];
  const sent = [];
  const ctx = {
    sent,
    now: 0,
    send: async (path) => {
      sent.push(path);
      const status = answers.length ? answers.shift() : 200;
      return status === 200 ? { ok: true, status, body: {} }
        : { ok: false, status, body: status === 503 ? { error: 'busy', busy: true } : {} };
    },
    sleep: async () => {},
    serial: (fn) => fn(),
    forget: () => {},
    agented: () => true,
    sectionsOf: () => ['own'],
    UNASSIGNED: '',
    Agent: { preload: () => {} },
  };
  vm.createContext(ctx);
  vm.runInContext(`Date.now = () => now;
    ${between(js, 'let busyUntil = 0;', '// ---- read ahead')}
    const READS = { own: (tab, sel) => '/api/admin/team?slug=' + sel };
    const suggestPath = (slug) => '/api/admin/member-suggestions?team=' + slug;
    const cached = (path) => call(path);
    ${between(js, 'function warm(tab, sel, section', '/**\n * Once the section shown is there')}
    globalThis.call = call; globalThis.warm = warm;`, ctx);
  return ctx;
}

describe('Teams and Customers while D1 is overloaded (ui/admin.js)', () => {
  it('asks a read again once only when the inbox is busy, and after other failures more', async () => {
    const busy = load([503, 503, 503, 503]);
    assert.equal((await busy.call('/api/x')).status, 503);
    assert.equal(busy.sent.length, 2);
    // A lost connection, not D1: asked again up to three times, as before.
    const lost = load([0, 0, 0, 0]);
    lost.send = async (path) => {
      lost.sent.push(path);
      return { ok: false, status: 0, body: {} };
    };
    assert.equal((await lost.call('/api/x')).status, 0);
    assert.equal(lost.sent.length, 4);
  });

  it('reads nothing ahead for half a minute after the inbox was busy', async () => {
    const ctx = load([503, 503]);
    await ctx.call('/api/x');
    ctx.sent.length = 0;
    ctx.warm('teams', 'helix', 'own');
    assert.deepEqual(ctx.sent, []);
    ctx.now = 31000;
    ctx.warm('teams', 'helix', 'own');
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.deepEqual(ctx.sent, ['/api/admin/team?slug=helix', '/api/admin/member-suggestions?team=helix']);
  });
});
