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

// A request for more than reading, on two sites (made-up).
const SITES = ['https://portal.example', 'https://admin.example/orders/1'];
const wide = (extra = {}) => asked({ sites: SITES, can: ['read', 'interact', 'eval'], ...extra });

it('shows every site and scope asked for, a line each in plain words, before anyone grants it', async () => {
  const ui = cardOf();
  const r = wide();
  ui.state.cache.set(KEY, { data: { browser_requests: [r] } });
  for (const html of [ui.browserCard(KEY, r), cardOf({ me: 2 }).browserCard(KEY, { ...r, operator: { id: 1, name: 'Ada' } })]) {
    assert.match(html, /asks to use (?:your|a) browser/);
    for (const site of SITES) {
      assert.ok(html.includes(`<code>${site}</code>`), site);
    }
    assert.match(html, /up to 10 min/);
    assert.match(html, /<b>Read<\/b><span>Open pages of these sites and read what they show/);
    assert.match(html, /<b>Interact<\/b><span>Click, type, fill in and send forms/);
    assert.match(html, /<b>Run JavaScript<\/b><span>Run scripts in the page/);
    assert.doesNotMatch(html, /Cookies and storage/); // not asked for
  }
  // Storage says what it reads.
  assert.match(ui.browserCard(KEY, wide({ can: ['read', 'storage'] })), /cookies, sign-in cookies too, and their local and session storage/);
  // A read-only request reads a page, as before.
  assert.match(ui.browserCard(KEY, asked()), /asks to read a page in your browser/);
  // What the agent's lease asks for, as the terminal shows it for approval.
  ui.answer({
    session: 's1', phase: 'pending', pinned: true, scope: { kind: 'origin', url: SITES[0] }, scopes: [{ kind: 'origin', url: SITES[0] }], can: ['read', 'eval'], ttlSeconds: 300,
  });
  await ui.browserAct(KEY, 'r1', 'status', { quiet: true });
  const html = ui.browserCard(KEY, { ...r, operator: { id: 1, name: 'Ada' } });
  assert.match(html, /Approve in your terminal/);
  assert.match(html, /<b>Run JavaScript<\/b>/);
  assert.doesNotMatch(html, /<b>Interact<\/b>|admin\.example/);
});

it('shows what native granted while the lease runs, and the time left as the terminal extends it', async () => {
  const ui = cardOf();
  const r = wide({ operator: { id: 1, name: 'Ada' }, connected_at: '2026-10-21T10:01:00Z' });
  ui.state.cache.set(KEY, { data: { browser_requests: [r] } });
  const active = (expires) => ({
    session: 's1', phase: 'active', pinned: true, scope: { kind: 'origin', url: SITES[0] }, scopes: [{ kind: 'origin', url: SITES[0] }], can: ['read', 'interact'], ttlSeconds: 600, expires,
  });
  ui.answer(active(Date.now() + 300000));
  await ui.browserAct(KEY, 'r1', 'status', { quiet: true });
  let html = ui.browserCard(KEY, r);
  assert.match(html, /is using your browser/);
  assert.match(html, /In use · [45]:\d\d left/);
  assert.match(html, /<b>Interact<\/b><span>Click/);
  // Asked for, not granted: the second site and eval.
  assert.match(html, /<code class="off" title="Asked for, not granted">https:\/\/admin\.example\/orders\/1<\/code>/);
  assert.match(html, /<li class="off"><b>Run JavaScript<\/b><span>Asked for, not granted\.<\/span><\/li>/);
  assert.match(html, /Only what is granted here/);
  // The operator extends it by an hour in the console: the card's time follows the job's.
  ui.answer(active(Date.now() + 3900000));
  await ui.browserAct(KEY, 'r1', 'status', { quiet: true });
  html = ui.browserCard(KEY, { ...r, status: 'reading', expires_at: new Date(Date.now() + 300000).toISOString() });
  assert.match(html, /In use · 6[45]:\d\d left/);
  // A colleague sees what the inbox recorded of the grant and its end.
  const other = cardOf({ me: 2 });
  html = other.browserCard(KEY, {
    ...r,
    status: 'reading',
    approved_at: '2026-10-21T10:02:00Z',
    expires_at: new Date(Date.now() + 600000).toISOString(),
    granted: { sites: [{ kind: 'exact', url: SITES[1] }], can: ['read', 'eval'] },
  });
  assert.match(html, /is using a browser/);
  assert.match(html, /In use · (?:9|10):\d\d left/);
  assert.match(html, /<code class="off" title="Asked for, not granted">https:\/\/portal\.example<\/code>/);
  assert.match(html, /<li class="off"><b>Interact<\/b>/);
  assert.match(html, /<li><b>Run JavaScript<\/b>/);
  assert.match(html, /Only they can end it/);
});

it('says in a line how a wider request ended', () => {
  const ui = cardOf();
  assert.match(ui.browserCard(KEY, wide({ status: 'done', operator: { id: 2, name: 'Bo' } })), /<code>https:\/\/portal\.example<\/code><span>\+1 · used in Bo(?:'|&#39;)s browser/);
  assert.match(ui.browserCard(KEY, wide({ status: 'done', outcome: 'E_WIDENED', operator: { id: 1 } })), /ended: your terminal widened the lease past the request/);
});
