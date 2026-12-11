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
import { it } from 'node:test';
import { SCRIPTS } from './ui.js';

/** The browser request's card of ui/inbox.js, with the page around it stubbed. */
function cardOf({ me = 1, works = true } = {}) {
  const code = SCRIPTS['inbox.js'];
  const start = code.indexOf('// A page the agent asked to read in the browser of whoever');
  const end = code.indexOf('// Messages being released', start);
  assert.ok(start >= 0 && end > start);
  const sent = [];
  let answer = { ok: true, data: { phase: 'none' } };
  const state = { cache: new Map(), agents: new Map() };
  const mayConnect = works;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const page = {
    state,
    esc,
    request: async (method, path, body) => {
      assert.equal(method, 'POST');
      assert.equal(path, '/api/agent/lease');
      sent.push(body);
      return answer;
    },
    showSide() {},
    toast() {},
    loadAgent() {},
    viewerId: () => me,
    canSide: () => true,
    canWork: () => true,
    onlyTeam: (what) => `Only the thread's team can ${what}.`,
    timeLeft: () => '28 min',
    AGENT_NAME: 'opspile agent',
    document: { visibilityState: 'hidden', querySelectorAll: () => [] },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
  };
  const names = Object.keys(page);
  // eslint-disable-next-line no-new-func
  const ui = new Function(...names, `${code.slice(start, end)}
    return { browserCard, browserAct, browserTyped, browserLive };`)(...names.map((n) => page[n]));
  const { set } = state.cache;
  // The thread's data, as GET /api/thread answers: whether the viewer may connect.
  state.cache.set = function put(k, v) {
    return set.call(this, k, { ...v, data: { may_connect: mayConnect, ...v.data } });
  };
  return {
    ...ui,
    state,
    sent,
    answer(data, status = 200) {
      answer = { ok: status < 400, status, data };
    },
  };
}

const KEY = 'slack:E1:C1:1.1';
const asked = (extra = {}) => ({
  id: 'r1',
  thread: KEY,
  allow: 'https://portal.example',
  scope_kind: 'origin',
  ttl_seconds: 600,
  reason: 'To read the order page.',
  status: 'pending',
  deadline: '2999-01-01T00:00:00Z',
  operator: null,
  ...extra,
});

it('walks whoever connects through linking first, then CONNECT, with one action each', async () => {
  const ui = cardOf();
  const r = asked();
  ui.state.cache.set(KEY, { data: { browser_requests: [r] } });
  let html = ui.browserCard(KEY, r);
  assert.match(html, /Connect my browser/);
  assert.match(html, /data-browser-act="deny"/);
  assert.match(html, /https:\/\/portal\.example/);
  assert.match(html, /10 min/);
  ui.answer({
    session: 's1', phase: 'enrolled', pinned: false, command: 'slicc lease listen --endpoint E --thread T', fingerprint: 'REQUESTER',
  });
  await ui.browserAct(KEY, 'r1', 'enroll');
  assert.deepEqual(ui.sent.at(-1), {
    thread: KEY, action: 'enroll', request: 'r1', session: undefined,
  });
  html = ui.browserCard(KEY, { ...r, operator: { id: 1, name: 'Ada' } });
  assert.match(html, /slicc lease listen --endpoint E --thread T/);
  assert.match(html, /href="https:\/\/get\.sliccy\.ai"/);
  assert.match(html, /Don't confirm CONNECT yet/);
  assert.match(html, /Step 1 of 3/);
  assert.doesNotMatch(html, /REQUESTER/); // compared only once linked
  ui.browserTyped.set('r1', ' ab12 ');
  ui.answer({
    session: 's1', phase: 'connecting', pinned: true, command: 'x', fingerprint: 'REQUESTER',
  });
  await ui.browserAct(KEY, 'r1', 'link');
  assert.deepEqual(ui.sent.at(-1), {
    thread: KEY, action: 'link', request: 'r1', session: 's1', fingerprint: 'ab12',
  });
  html = ui.browserCard(KEY, { ...r, operator: { id: 1, name: 'Ada' } });
  assert.match(html, /Step 3 of 3/);
  assert.match(html, /confirm CONNECT/);
  assert.match(html, /exactly <code class="bq-fp">REQUESTER<\/code>/);
  assert.doesNotMatch(html, /slicc lease listen/);
});

it('follows native approval, and shows a colleague no command, fingerprint or page', async () => {
  const ui = cardOf();
  const r = asked({ operator: { id: 1, name: 'Ada' }, connected_at: '2026-10-21T10:01:00Z' });
  ui.state.cache.set(KEY, { data: { browser_requests: [r] } });
  ui.answer({
    session: 's1', phase: 'pending', pinned: true, fingerprint: 'REQUESTER', scope: { kind: 'exact', url: 'https://portal.example/orders/1' }, ttlSeconds: 300,
  });
  await ui.browserAct(KEY, 'r1', 'status', { quiet: true });
  let html = ui.browserCard(KEY, r);
  assert.match(html, /Approve in your terminal/);
  assert.match(html, /orders\/1/);
  assert.match(html, /5 min/);
  ui.answer({
    session: 's1', phase: 'active', pinned: true, fingerprint: 'REQUESTER', scope: { kind: 'exact', url: 'https://portal.example/orders/1' }, ttlSeconds: 300, expires: Date.now() + 300000,
  });
  await ui.browserAct(KEY, 'r1', 'status', { quiet: true });
  html = ui.browserCard(KEY, r);
  assert.match(html, /is reading in your browser/);
  assert.match(html, /Reading · [45]:\d\d left/);
  assert.match(html, /End now/);
  // The enrollment went away (Ctrl-C, an idle hour, a deploy): the request stays open.
  ui.answer({ error: 'No such browser session.' }, 404);
  await ui.browserAct(KEY, 'r1', 'status', { quiet: true });
  html = ui.browserCard(KEY, r);
  assert.match(html, /Terminal disconnected/);
  assert.match(html, /Connect again/);

  const other = cardOf({ me: 2 });
  html = other.browserCard(KEY, r);
  assert.match(html, /Ada(?:'|&#39;)s terminal is linked/);
  assert.doesNotMatch(html, /slicc lease|REQUESTER|Connect/);
  html = other.browserCard(KEY, asked({ status: 'reading', operator: { id: 1, name: 'Ada' }, expires_at: new Date(Date.now() + 60000).toISOString() }));
  assert.match(html, /In Ada(?:'|&#39;)s browser\. Only they can end it\./);
  assert.doesNotMatch(html, /End now/);
});

it('says in a line how a request ended', () => {
  const ui = cardOf();
  const line = (extra) => ui.browserCard(KEY, asked(extra));
  assert.match(line({ status: 'refused' }), /refused: the lease was wider than asked/);
  assert.match(line({ status: 'denied', outcome: 'terminal', operator: { id: 1 } }), /denied in your terminal/);
  assert.match(line({ status: 'done', operator: { id: 2, name: 'Bo' } }), /read in Bo(?:'|&#39;)s browser/);
  assert.match(line({ status: 'expired' }), /nobody connected/);
  assert.match(line({ status: 'withdrawn' }), /withdrawn/);
  // Not staff, or viewing as someone else (may_connect false): no Connect or Deny to refuse.
  const viewer = cardOf({ works: false });
  viewer.state.cache.set(KEY, { data: {} });
  const html = viewer.browserCard(KEY, asked());
  assert.match(html, /Only staff who work this thread, as themselves, can connect a browser/);
  assert.doesNotMatch(html, /data-browser-act/);
});
