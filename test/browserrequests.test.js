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
 * Browser requests (src/browserrequests.js, src/agent/browserrequest.js): the agent's
 * request_browser, the scope a lease must fit, the record's lifecycle, the agent told once a
 * terminal is linked, and a person's Deny.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import {
  approvedBrowserRequest, browserRequestOf, denyBrowserRequest, endedBrowserRequest,
  insertBrowserRequest, openBrowserRequest, refuseBrowserRequest,
} from '../src/browserrequests.js';
import {
  browserEvents, requestBrowser, requestedText, startCommand,
} from '../src/agent/browserrequest.js';
import {
  fits, leaseFits, READS, scopeOf, ttlOf,
} from '../src/agent/browserscope.js';
import { staffLease } from '../src/agent/stub.js';
import { d1 } from './d1.js';
import { quiet } from './fakes.js';

// Made-up people, threads and sites only.
const THREAD = 'slack:E1:C1:1.1';
const SIDEBAR = 'sb_00000000-0000-4000-8000-000000000001';
const SITE = 'https://portal.example';
const MIN = 60 * 1000;
const T0 = new Date('2026-10-21T10:00:00Z');
const at = (m) => new Date(T0.getTime() + m * MIN);

function env() {
  const DB = d1({
    teams: [{ slug: 'helix', name: 'Helix' }],
    people: [{
      id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['helix'],
    }],
  });
  DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
    kind, channel_name, path, root_at, last_at, any_at, messages, updated_at) VALUES (?, 'slack',
    'E1', 'C1', '1.1', 'acme', 'helix', 'channel', 'aem-acme', 'p/1.1/', '2026-10-21T10:00:00Z',
    '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z', 1, '2026-10-21T10:00:00Z')`).run(THREAD);
  const told = [];
  return {
    DB,
    told,
    ROOMS: {
      idFromName: (n) => n,
      get: () => ({ fetch: async () => new Response(null, { status: 204 }) }),
    },
    AGENTS: {
      idFromName: (n) => n,
      get: () => ({
        __unsafe_ensureInitialized: async () => {},
        sidebar: async (m) => {
          told.push(m);
          return { ok: true };
        },
      }),
    },
  };
}

const request = (e, id = 'r1', now = T0, r = {}) => insertBrowserRequest(e, id, THREAD, {
  sidebar: SIDEBAR, allow: SITE, scope_kind: 'origin', ttl_seconds: 600, reason: 'fixture', ...r,
}, now);

describe('the scope a lease must fit', () => {
  it('takes an https origin or exact URL, and a duration of at most an hour', () => {
    assert.deepEqual(scopeOf(SITE), { kind: 'origin', url: SITE });
    assert.deepEqual(scopeOf(`${SITE}/orders/1`), { kind: 'exact', url: `${SITE}/orders/1` });
    assert.equal(scopeOf(`${SITE}/`).kind, 'exact'); // as native slicc reads it
    for (const bad of ['http://portal.example', 'https://a@portal.example', `${SITE}/*`, '']) {
      assert.ok(scopeOf(bad).error, bad);
    }
    assert.deepEqual(ttlOf('10m'), { seconds: 600 });
    assert.deepEqual(ttlOf('1h'), { seconds: 3600 });
    for (const bad of ['61m', '2h', '0m', 'soon']) {
      assert.ok(ttlOf(bad).error, bad);
    }
  });

  it('lets a lease be narrower, never wider', () => {
    const origin = { allow: SITE, scope_kind: 'origin', ttl_seconds: 600 };
    const page = { allow: `${SITE}/a`, scope_kind: 'exact', ttl_seconds: 600 };
    assert.ok(fits(origin, { kind: 'origin', url: SITE }, 600));
    assert.ok(fits(origin, { kind: 'exact', url: `${SITE}/a` }, 60));
    assert.ok(!fits(origin, { kind: 'origin', url: SITE }, 601));
    assert.ok(!fits(origin, { kind: 'origin', url: 'https://other.example' }, 60));
    assert.ok(fits(page, { kind: 'exact', url: `${SITE}/a` }, 60));
    assert.ok(!fits(page, { kind: 'exact', url: `${SITE}/b` }, 60));
    assert.ok(!fits(page, { kind: 'origin', url: SITE }, 60));
    assert.ok(!fits(null, { kind: 'origin', url: SITE }, 60));
  });

  it('lets a lease of wasi-slicc 1.89.0 fit only with every site in it, reading only', () => {
    const origin = { allow: SITE, scope_kind: 'origin', ttl_seconds: 600 };
    const rule = (url) => ({ kind: url === SITE ? 'origin' : 'exact', url });
    const job = (sites, can, ttl = 600) => ({
      scope: rule(sites[0]), scopes: sites.map(rule), can, ttlSeconds: ttl,
    });
    assert.ok(leaseFits(origin, job([SITE], ['read'])));
    assert.ok(leaseFits(origin, job([`${SITE}/a`, `${SITE}/b`], ['read'])));
    // An older requester's view: one site, no `can`.
    assert.ok(leaseFits(origin, { scope: rule(SITE), ttlSeconds: 600 }));
    // A second site outside the request: its first site alone would have fit.
    assert.ok(!leaseFits(origin, job([SITE, 'https://other.example'], ['read'])));
    for (const can of [['read', 'interact'], ['read', 'eval'], ['read', 'storage'], [], ['eval'], 'read']) {
      assert.ok(!leaseFits(origin, job([SITE], can)), JSON.stringify(can));
    }
    assert.ok(!leaseFits(origin, job([SITE], ['read'], 601)));
    assert.ok(!leaseFits(origin, { scopes: [], can: ['read'], ttlSeconds: 60 }));
    assert.ok(!leaseFits(null, job([SITE], ['read'])));
    assert.ok(!leaseFits(origin, null));
    // The ops of reading, and nothing of interact, eval, storage or expand.
    assert.deepEqual([...READS].sort(), ['back', 'forward', 'goto', 'pair', 'reload', 'snapshot', 'start', 'status', 'stop']);
  });
});

describe('the command the agent is told to run', () => {
  it('passes slicc the very scope and time asked for, through a shell, which then fit', () => {
    for (const [allow, ttl, wanted] of [
      ['https://portal.example/orders?id=4711&tab=payment', 90, '90s'],
      ["https://portal.example/it's;$x(y)|z", 45, '45s'],
      [SITE, 600, '10m'],
    ]) {
      const r = { allow, scope_kind: scopeOf(allow).kind, ttl_seconds: ttl };
      // The command as a shell reads it, with slicc a function that prints its arguments.
      const args = execFileSync('sh', ['-c', `slicc() { printf '%s\\n' "$@"; }; ${startCommand(r)}`], { encoding: 'utf8' })
        .trimEnd().split('\n');
      assert.deepEqual(args, ['lease', 'start', '--allow', allow, '--for', wanted]);
      assert.ok(fits(r, scopeOf(args[3]), ttlOf(args[5]).seconds), allow);
    }
  });
});

describe('a browser request', () => {
  it('is one open request per thread, read off the clock once it is due', async () => {
    const e = env();
    assert.ok(await request(e));
    assert.equal(await request(e, 'r2'), null);
    assert.equal((await openBrowserRequest(e, THREAD, at(29))).id, 'r1');
    assert.equal((await browserRequestOf(e, 'r1', at(31))).status, 'expired');
    assert.equal(await openBrowserRequest(e, THREAD, at(31)), null);
    assert.ok(await request(e, 'r2', at(31)));
  });

  it('is done when its approved lease ends; a deny and an approval that cross, one wins', async () => {
    const e = env();
    await request(e);
    assert.ok(await approvedBrowserRequest(e, 'r1', at(10).getTime(), at(1)));
    assert.equal((await browserRequestOf(e, 'r1', at(2))).status, 'reading');
    assert.equal(await denyBrowserRequest(e, 'r1', 1, at(2)), false);
    assert.equal(await refuseBrowserRequest(e, 'r1', at(2)), false);
    assert.ok(await endedBrowserRequest(e, 'r1', 'E_REVOKED', at(3)));
    const done = await browserRequestOf(e, 'r1', at(3));
    assert.equal(done.status, 'done');
    assert.equal(done.expires_at, at(3).toISOString());
    assert.ok(await request(e, 'r2', at(4)));
    assert.ok(await denyBrowserRequest(e, 'r2', 1, at(5)));
    assert.equal(await approvedBrowserRequest(e, 'r2', at(10).getTime(), at(5)), false);
    assert.equal((await browserRequestOf(e, 'r2', at(5))).by.name, 'Ada');
  });

  it('takes only a native denial as an answer: a stopped or timed-out review leaves it open', async () => {
    const e = env();
    await request(e);
    assert.equal(await endedBrowserRequest(e, 'r1', 'E_REVOKED', at(1)), false);
    assert.equal(await endedBrowserRequest(e, 'r1', 'E_EXPIRED', at(1)), false);
    assert.equal((await browserRequestOf(e, 'r1', at(1))).status, 'pending');
    assert.ok(await endedBrowserRequest(e, 'r1', 'E_DENIED', at(2)));
    const r = await browserRequestOf(e, 'r1', at(2));
    assert.equal(r.status, 'denied');
    assert.equal(r.outcome, 'terminal');
  });
});

describe('the agent asks, and hears once a terminal is linked', () => {
  const ctx = (e, extra = {}) => ({
    env: e,
    target: async () => ({ key: THREAD }),
    sidebarMessage: async () => SIDEBAR,
    ...extra,
  });

  it('asks only in the sidebar, for a valid scope, one at a time', async () => {
    const e = env();
    const args = { allow: SITE, for: '10m', reason: 'To read the order page.' };
    assert.match((await requestBrowser({ ...ctx(e), sidebarMessage: async () => null }, args)).error, /sidebar/);
    assert.match((await requestBrowser(ctx(e), { ...args, allow: 'http://x.example' })).error, /https/);
    assert.match((await requestBrowser(ctx(e), { ...args, for: '3h' })).error, /at most 60 minutes/);
    const res = await quiet(() => requestBrowser(ctx(e), args, T0));
    assert.equal(res.linked, null);
    assert.match(await requestedText(e, res), /Do not start a lease before that/);
    assert.match((await requestBrowser(ctx(e), args, T0)).error, /open already/);
  });

  it('starts at once where a terminal of the thread is linked already', async () => {
    const e = env();
    const res = await quiet(() => requestBrowser(ctx(e, { browserLinked: () => 1 }), {
      allow: `${SITE}/orders/1`, for: '5m', reason: 'To read the order page.',
    }, T0));
    assert.equal(res.linked, 1);
    assert.match(await requestedText(e, res), /Ada has a terminal linked already.*--allow 'https:\/\/portal.example\/orders\/1' --for 5m/);
    const r = await browserRequestOf(e, res.request.id, T0);
    assert.equal(r.operator.name, 'Ada');
    assert.ok(r.connected_at);
  });

  it('tells the agent once, as a sidebar message of who linked; a failure tries again', async () => {
    const e = env();
    await request(e, 'r1', new Date());
    let down = true;
    const agent = {
      env: e,
      name: THREAD,
      sidebar: async (m) => (down ? { error: 'busy' } : e.AGENTS.get().sidebar(m)),
    };
    const events = browserEvents(agent);
    assert.equal(await quiet(() => events.linked({ operator: 1 })), false);
    assert.equal((await browserRequestOf(e, 'r1')).connected_at, null);
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM sidebar_messages').get().n, 0);
    down = false;
    assert.equal(await events.linked({ operator: 1 }), true);
    assert.equal(await events.linked({ operator: 1 }), true);
    assert.equal(e.told.length, 1);
    assert.match(e.told[0].text, /Ada linked their browser.*slicc lease start --allow 'https:\/\/portal.example' --for 10m/);
    assert.equal(e.told[0].by, 'Ada');
    assert.ok((await browserRequestOf(e, 'r1')).connected_at);
  });

  it('is denied by whoever works the thread, and the agent is told so', async () => {
    const e = env();
    await request(e, 'r1', new Date());
    const me = { id: 1, name: 'Ada', staff: true };
    const deny = (id, working = () => true) => staffLease(e, me, { thread: THREAD, action: 'deny', request: id }, working);
    assert.equal((await deny('other')).status, 409);
    assert.equal((await deny('r1', () => false)).status, 404);
    const res = await quiet(() => deny('r1'));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).request.status, 'denied');
    assert.match(e.told[0].text, /Denied: no browser session for https:\/\/portal.example/);
    assert.equal((await deny('r1')).status, 409);
    const enroll = await staffLease(e, me, { thread: THREAD, action: 'enroll', request: 'r1' }, () => true);
    assert.equal(enroll.status, 409);
  });
});
