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
 * Request to join (ui/inbox.js, "request to join"): the reply box's Send is Request to join in a
 * Teams team you are not in, and Send comes back once admin-bot or GET /api/join says you are
 * in, though the thread fetched since says you are out from a member list that does not show it
 * yet. The page's own block, cut out and run in Node with what it needs of the page stubbed.
 * Made-up threads only.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SCRIPTS } from './ui.js';

const js = SCRIPTS['inbox.js'];
const KEY = 'teams:X1:G1:C1:100';

/**
 * The page's request-to-join block, with the thread `KEY` cached as out, and POST /api/join
 * answering `answer`.
 */
function page(answer) {
  const a = js.indexOf('// ---------------------------------------------------------------- request to join');
  const b = js.indexOf('/** The live request is read from the enrolled thread', a);
  assert.ok(a >= 0 && b > a);
  const state = { cache: new Map([[KEY, { data: { team_join: 'out' } }]]), open: KEY, sending: [] };
  const seen = { toasts: [], opened: 0, timers: [] };
  // What openThread does: the thread fetched again, which still says out (the list is stale).
  const openThread = () => {
    seen.opened += 1;
    state.cache.set(KEY, { data: { team_join: 'out' } });
  };
  // eslint-disable-next-line no-new-func
  const make = new Function('state', 'openThread', 'request', 'get', 'toast', 'showSending', 'refusal', 'setTimeout', '$', 'esc', `${js.slice(a, b)}
    return { joinOut, askJoin, joinedTeams, joinable };`);
  const api = make(
    state,
    openThread,
    async () => ({ ok: true, status: 200, data: answer }),
    async () => ({ member: 'in' }),
    (t) => seen.toasts.push(t),
    () => {},
    () => {},
    (f) => seen.timers.push(f),
    () => null,
    (s) => String(s),
  );
  return { ...api, state, seen };
}

describe('Request to join (ui/inbox.js)', () => {
  it('gives Send back on admin-bot\'s already-a-member, though the thread still says out', async () => {
    const p = page({ ok: true, member: true });
    assert.equal(p.joinOut(KEY), true);
    await p.askJoin(KEY);
    assert.equal(p.seen.opened, 1);
    assert.equal(p.state.cache.get(KEY).data.team_join, 'out');
    assert.equal(p.joinOut(KEY), false);
    assert.match(p.seen.toasts.at(-1), /already/);
  });

  it('gives Send back once GET /api/join says in, though the thread still says out', async () => {
    const p = page({ ok: true, requested: true });
    await p.askJoin(KEY);
    assert.equal(p.joinOut(KEY), true);
    assert.equal(p.seen.timers.length, 1);
    await p.seen.timers[0]();
    assert.equal(p.state.cache.get(KEY).data.team_join, 'out');
    assert.equal(p.joinOut(KEY), false);
  });
});
