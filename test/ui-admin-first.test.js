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
 * Teams and Customers ask D1 for the section they open at first ("first" in ui/admin.js): what
 * only the list's counts, the review and the agent's badges need waits until it is drawn.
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

describe('Teams and Customers, the section they open at first', () => {
  it('runs what waits once it is drawn, and what comes later at once', () => {
    const ctx = { ran: [] };
    vm.createContext(ctx);
    vm.runInContext(`${between(SCRIPTS['admin.js'], 'const FIRST_MS', '/**\n * The team wizard')}
      globalThis.afterFirst = afterFirst; globalThis.firstDone = firstDone;`, ctx);
    ctx.afterFirst(() => ctx.ran.push('groups'));
    ctx.afterFirst(() => ctx.ran.push('links'));
    assert.deepEqual(ctx.ran, []);
    ctx.firstDone();
    assert.deepEqual(ctx.ran, ['groups', 'links']);
    // Once only: the timer's call after the section's adds nothing.
    ctx.firstDone();
    ctx.afterFirst(() => ctx.ran.push('later'));
    assert.deepEqual(ctx.ran, ['groups', 'links', 'later']);
  });

  it('asks for the wizard\'s groups, the partners and the agent\'s badges after it', () => {
    const js = SCRIPTS['admin.js'];
    const load = between(js, 'async function load()', '// ---- first');
    assert.doesNotMatch(load, /^\s*if \(state\.me\.admin\) load(Groups|Links)\(\)/m);
    assert.match(load, /afterFirst\(loadGroups\)/);
    assert.match(load, /afterFirst\(loadLinks\)/);
    const picked = between(js, 'function showPicked(', '  loadingPage();\n  state.view = { target: \'agent\'');
    assert.match(picked, /Promise\.resolve\(shown\)[\s\S]*Agent\.load\(/);
    assert.doesNotMatch(picked, /^\s*if \(b\) Agent\.load\(/m);
  });
});
