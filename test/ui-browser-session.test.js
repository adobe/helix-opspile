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

/** The step of `slicc lease listen`'s console a card says it is on, by its name. */
const stepOf = (html) => html.match(/<li class="now" aria-current="step"><span aria-hidden="true">●<\/span>(\w+)<\/li>/)?.[1];

it('walks whoever connects through the console\'s steps, saying where each is done', async () => {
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
  assert.match(html, /1\.92\.1 or later/);
  // The terminal's steps, in its order: the browser is chosen there first, then the card links it.
  const steps = [...html.matchAll(/<li class="\w+"[^>]*><span aria-hidden="true">.<\/span>(\w+)<\/li>/g)];
  assert.deepEqual(steps.map((m) => m[1]), ['Browser', 'Link', 'Trust', 'Request', 'Access']);
  assert.equal(stepOf(html), 'Browser');
  assert.match(html, /<div class="bq-where">In your terminal<\/div><div class="bq-t">Run this, then choose the browser in the terminal/);
  assert.match(html, /<div class="bq-where">Here<\/div><div class="bq-t">Paste the broker fingerprint it shows, and choose Link terminal/);
  assert.match(html, /data-browser-act="link">Link terminal</);
  assert.match(html, /Your turn · [45]:\d\d to link/);
  // Nothing to confirm in the console: CONNECT only for the line prompts.
  assert.equal(html.match(/CONNECT/g).length, 1);
  assert.match(html, /--plain<\/code> or <code>--headless<\/code>, type CONNECT/);
  assert.doesNotMatch(html, /ONCE|REMEMBER|1\.89/);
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
  assert.equal(stepOf(html), 'Trust');
  assert.match(html, /Your turn · in your terminal/);
  assert.match(html, /Is this the thread you linked\?/);
  assert.match(html, /Press <kbd>o<\/kbd> only if the requester fingerprint it shows is exactly <code class="bq-fp">REQUESTER<\/code>, or <kbd>r<\/kbd> to also remember it/);
  assert.match(html, /A remembered thread skips this\. Trusting it approves nothing\./);
  assert.doesNotMatch(html, /slicc lease listen|CONNECT|ONCE|REMEMBER/);
  // Trusted: the terminal waits for the agent's request, with nothing to do.
  ui.answer({
    session: 's1', phase: 'waiting', pinned: true, command: 'x', fingerprint: 'REQUESTER',
  });
  await ui.browserAct(KEY, 'r1', 'status', { quiet: true });
  html = ui.browserCard(KEY, { ...r, operator: { id: 1, name: 'Ada' } });
  assert.equal(stepOf(html), 'Request');
  assert.match(html, /Waiting for the agent/);
  assert.match(html, /Nothing to do yet/);
  assert.match(html, /data-browser-act="end">Disconnect/);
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
  assert.equal(stepOf(html), 'Request');
  assert.match(html, /Your turn · in your terminal/);
  assert.match(html, /<kbd>space<\/kbd> leaves one out, <kbd>a<\/kbd> approves the rest, <kbd>d<\/kbd> denies/);
  assert.match(html, /Nothing is read until you approve it there/);
  assert.match(html, /orders\/1/);
  assert.match(html, /5 min/);
  ui.answer({
    session: 's1', phase: 'active', pinned: true, fingerprint: 'REQUESTER', scope: { kind: 'exact', url: 'https://portal.example/orders/1' }, ttlSeconds: 300, expires: Date.now() + 300000,
  });
  await ui.browserAct(KEY, 'r1', 'status', { quiet: true });
  html = ui.browserCard(KEY, r);
  assert.match(html, /is reading in your browser/);
  assert.match(html, /Active · [45]:\d\d left/);
  assert.equal(stepOf(html), 'Access');
  assert.match(html, /<kbd>y<\/kbd> or <kbd>n<\/kbd> answers when the agent asks for more, and <kbd>r<\/kbd> <kbd>r<\/kbd> ends it/);
  assert.match(html, /End now/);
  // The enrollment went away (Ctrl-C, an idle hour, a deploy): the request stays open.
  ui.answer({ error: 'No such browser session.' }, 404);
  await ui.browserAct(KEY, 'r1', 'status', { quiet: true });
  html = ui.browserCard(KEY, r);
  assert.match(html, /Terminal disconnected/);
  assert.match(html, /Nothing was read\. To go on, choose Connect again and run the new command\./);
  assert.match(html, /Connect again/);

  const other = cardOf({ me: 2 });
  html = other.browserCard(KEY, r);
  assert.match(html, /Ada(?:'|&#39;)s terminal is linked/);
  assert.doesNotMatch(html, /slicc lease|REQUESTER|Connect|bq-flow/);
  html = other.browserCard(KEY, asked({ status: 'reading', operator: { id: 1, name: 'Ada' }, expires_at: new Date(Date.now() + 60000).toISOString() }));
  assert.match(html, /In Ada(?:'|&#39;)s browser\. Only they, or the admin team, can end it\./);
  assert.doesNotMatch(html, /End now|bq-flow/);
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

it('shows every site and scope asked for, a line each in the terminal\'s words, before anyone grants it', async () => {
  const ui = cardOf();
  const r = wide();
  ui.state.cache.set(KEY, { data: { browser_requests: [r] } });
  for (const html of [ui.browserCard(KEY, r), cardOf({ me: 2 }).browserCard(KEY, { ...r, operator: { id: 1, name: 'Ada' } })]) {
    assert.match(html, /asks to use (?:your|a) browser/);
    for (const site of SITES) {
      assert.ok(html.includes(`<code>${site}</code>`), site);
    }
    assert.match(html, /up to 10 min/);
    assert.match(html, /<b>read<\/b><span>Open pages and read what they show\.<\/span>/);
    assert.match(html, /<b>interact<\/b><span>Click, type and fill in forms\.<\/span>/);
    assert.match(html, /<b>eval<\/b><span>Run its own JavaScript in the page\.<\/span>/);
    assert.doesNotMatch(html, /<b>storage<\/b>/); // not asked for
  }
  // Storage says what it reads.
  assert.match(ui.browserCard(KEY, wide({ can: ['read', 'storage'] })), /<b>storage<\/b><span>Read cookies and site storage\.<\/span>/);
  // A read-only request reads a page, as before.
  assert.match(ui.browserCard(KEY, asked()), /asks to read a page in your browser/);
  // What the agent's lease asks for, as the terminal shows it for approval.
  ui.answer({
    session: 's1', phase: 'pending', pinned: true, scope: { kind: 'origin', url: SITES[0] }, scopes: [{ kind: 'origin', url: SITES[0] }], can: ['read', 'eval'], ttlSeconds: 300,
  });
  await ui.browserAct(KEY, 'r1', 'status', { quiet: true });
  const html = ui.browserCard(KEY, { ...r, operator: { id: 1, name: 'Ada' } });
  assert.match(html, /Your turn · in your terminal/);
  assert.match(html, /<b>eval<\/b>/);
  assert.doesNotMatch(html, /<b>interact<\/b>|admin\.example/);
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
  assert.match(html, /Active · [45]:\d\d left/);
  assert.match(html, /<b>interact<\/b><span>Click/);
  // Asked for, not granted: the second site and eval.
  assert.match(html, /<code class="off" title="Asked for, not granted">https:\/\/admin\.example\/orders\/1<\/code>/);
  assert.match(html, /<li class="off"><b>eval<\/b><span>Asked for, not granted\.<\/span><\/li>/);
  assert.match(html, /Only what is granted here/);
  // The operator extends it by an hour in the console: the card's time follows the job's.
  ui.answer(active(Date.now() + 3900000));
  await ui.browserAct(KEY, 'r1', 'status', { quiet: true });
  html = ui.browserCard(KEY, { ...r, status: 'reading', expires_at: new Date(Date.now() + 300000).toISOString() });
  assert.match(html, /Active · 6[45]:\d\d left/);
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
  assert.match(html, /Active · (?:9|10):\d\d left/);
  assert.match(html, /<code class="off" title="Asked for, not granted">https:\/\/portal\.example<\/code>/);
  assert.match(html, /<li class="off"><b>interact<\/b>/);
  assert.match(html, /<li><b>eval<\/b>/);
  assert.match(html, /Only they, or the admin team, can end it/);
});

it('says in a line how a wider request ended', () => {
  const ui = cardOf();
  assert.match(ui.browserCard(KEY, wide({ status: 'done', operator: { id: 2, name: 'Bo' } })), /<code>https:\/\/portal\.example<\/code><span>\+1 · used in Bo(?:'|&#39;)s browser/);
  assert.match(ui.browserCard(KEY, wide({ status: 'done', outcome: 'E_WIDENED', operator: { id: 1 } })), /ended: your terminal widened the lease past the request/);
});

// A grant's audit rows (src/browserrequests.js `browser_grants`), as the thread carries them:
// Ada's terminal approved read and interact, added eval, took interact away.
const T = (m) => new Date(Date.UTC(2026, 9, 21, 10, m)).toISOString();
const row = (id, change, can, m, extra = {}) => ({
  id, change, operator: { id: 1, name: 'Ada' }, sites: [{ kind: 'origin', url: SITES[0] }], can, expires_at: T(40), reason: null, ended_by: null, at: T(m), ...extra,
});
const HISTORY = [row(1, 'approved', ['read', 'interact'], 2), row(2, 'widened', ['read', 'interact', 'eval'], 15),
  row(3, 'narrowed', ['read', 'eval'], 20)];
const clock = (m) => new Date(T(m)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

it('shows each change of the grant with its time, and End now for its operator and the admin team', async () => {
  const running = wide({
    status: 'reading',
    operator: { id: 1, name: 'Ada' },
    approved_at: T(2),
    expires_at: new Date(Date.now() + 600000).toISOString(),
    granted: { sites: [{ kind: 'origin', url: SITES[0] }], can: ['read', 'eval'] },
    history: HISTORY,
  });
  const said = `Ada granted read, interact · ${clock(2)}; added eval · ${clock(15)}; took interact away · ${clock(20)}`;
  // A colleague: the history, and no End now.
  let html = cardOf({ me: 2 }).browserCard(KEY, running);
  assert.ok(html.includes(`<p class="bq-history">${said}</p>`), html);
  assert.doesNotMatch(html, /End now/);
  // The admin team (`may_end`): End now, which revokes it in the inbox.
  const admin = cardOf({ me: 3 });
  html = admin.browserCard(KEY, { ...running, may_end: true });
  assert.match(html, /<button type="button" class="end" data-browser-act="revoke">End now<\/button>/);
  assert.match(html, /You can end it, as the admin team/);
  // Its operator, without a terminal session in this tab: End now too, the history as theirs.
  const own = cardOf({ me: 1 });
  html = own.browserCard(KEY, { ...running, may_end: true });
  assert.match(html, /data-browser-act="revoke">End now/);
  assert.ok(html.includes(`You granted read, interact · ${clock(2)}`));
  // Ending it: the request as the Worker answers it, ended by them, in one line with its history.
  const ended = {
    ...running,
    status: 'done',
    outcome: 'E_REVOKED',
    ended_by: { id: 3, name: 'Cy' },
    history: [...HISTORY, row(4, 'ended', ['read', 'eval'], 31, { reason: 'E_REVOKED', ended_by: { id: 3, name: 'Cy' } })],
  };
  admin.state.cache.set(KEY, { data: { browser_requests: [{ ...running, may_end: true }] } });
  admin.answer({ request: ended });
  await admin.browserAct(KEY, 'r1', 'revoke');
  assert.deepEqual(admin.sent.at(-1), {
    thread: KEY, action: 'revoke', request: 'r1', session: undefined,
  });
  const shown = admin.state.cache.get(KEY).data.browser_requests[0];
  assert.equal(shown.status, 'done');
  html = admin.browserCard(KEY, shown);
  assert.match(html, /class="bq-line has-history"/);
  assert.ok(html.includes(`took interact away · ${clock(20)}; ended by you · ${clock(31)}</span>`), html);
  // How else one ends: its time, the agent's own stop, a change past the request, the terminal.
  for (const [reason, words] of [['E_EXPIRED', 'expired'], ['E_STOPPED', 'stopped by the agent'],
    ['E_WIDENED', 'ended: widened past the request'], ['E_REVOKED', 'ended']]) {
    const line = admin.browserCard(KEY, { ...ended, history: [HISTORY[0], row(2, 'ended', ['read'], 9, { reason })] });
    assert.ok(line.includes(`; ${words} · ${clock(9)}</span>`), reason);
  }
  // An extension, the agent's expand, and a change of both kinds.
  const more = admin.browserCard(KEY, {
    ...ended,
    history: [HISTORY[0], row(2, 'extended', ['read', 'interact'], 5, { expires_at: T(55) }),
      row(3, 'expanded', ['read', 'interact', 'storage'], 6), row(4, 'changed', ['read', 'storage'], 7, { sites: [{ kind: 'exact', url: SITES[1] }] })],
  });
  assert.ok(more.includes(`extended to ${clock(55)} · ${clock(5)}; added storage, as the agent asked · ${clock(6)}; changed to read, storage · ${clock(7)}`), more);
  // One that no longer runs answers 409 with how it is now: the card shows that.
  const late = cardOf({ me: 1 });
  late.state.cache.set(KEY, { data: { browser_requests: [{ ...running, may_end: true }] } });
  late.answer({ error: 'This browser session is not running any more.', request: ended }, 409);
  await late.browserAct(KEY, 'r1', 'revoke');
  assert.equal(late.state.cache.get(KEY).data.browser_requests[0].status, 'done');
});
