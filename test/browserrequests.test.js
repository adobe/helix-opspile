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
  canOf, expandFits, fits, leaseFits, opFits, scopeOf, sitesOf, ttlOf,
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
    // A site of a kind native does not have is not within any.
    assert.ok(!leaseFits(origin, { scopes: [{ kind: 'wildcard', url: SITE }], can: ['read'], ttlSeconds: 60 }));
  });

  it('takes up to eight sites and the scopes as native does, read always among them', () => {
    const other = 'https://admin.example/orders/1';
    assert.deepEqual(sitesOf(SITE), { sites: [{ kind: 'origin', url: SITE }] });
    assert.deepEqual(sitesOf([SITE, other]).sites.map((x) => x.kind), ['origin', 'exact']);
    assert.ok(sitesOf(Array.from({ length: 8 }, (_, i) => `https://s${i}.example`)).sites);
    for (const bad of [[], Array.from({ length: 9 }, (_, i) => `https://s${i}.example`), [SITE, SITE],
      [SITE, 'http://admin.example'], [SITE, 7], undefined]) {
      assert.ok(sitesOf(bad).error, JSON.stringify(bad));
    }
    // In native's order, read first and always, as browser-lease.mjs's canList.
    assert.deepEqual(canOf(undefined), { can: ['read'] });
    assert.deepEqual(canOf([]), { can: ['read'] });
    assert.deepEqual(canOf('eval'), { can: ['read', 'eval'] });
    assert.deepEqual(canOf(['storage', 'interact', 'read', 'eval']), { can: ['read', 'interact', 'eval', 'storage'] });
    for (const bad of [['click'], ['eval', 'write'], [1], 'all']) {
      assert.ok(canOf(bad).error, JSON.stringify(bad));
    }
  });

  it('lets a lease have what its request asked for or less: sites, scopes and time', () => {
    const r = {
      allow: SITE,
      scope_kind: 'origin',
      sites: [SITE, 'https://admin.example/orders/1'],
      can: ['read', 'interact', 'eval'],
      ttl_seconds: 600,
    };
    const job = (sites, can, ttl = 600) => ({
      scope: sites[0], scopes: sites, can, ttlSeconds: ttl,
    });
    const origin = { kind: 'origin', url: SITE };
    const page = { kind: 'exact', url: 'https://admin.example/orders/1' };
    assert.ok(leaseFits(r, job([origin, page], ['read', 'interact', 'eval'])));
    // Less of it: one site, one page of it, fewer scopes, less time.
    assert.ok(leaseFits(r, job([{ kind: 'exact', url: `${SITE}/a` }], ['read', 'eval'], 60)));
    assert.ok(leaseFits(r, job([page], ['read'])));
    // More: a scope it did not ask for, another site, the exact page's whole origin, longer.
    assert.ok(!leaseFits(r, job([origin], ['read', 'storage'])));
    assert.ok(!leaseFits(r, job([origin, { kind: 'origin', url: 'https://other.example' }], ['read'])));
    assert.ok(!leaseFits(r, job([{ kind: 'origin', url: 'https://admin.example' }], ['read'])));
    assert.ok(!leaseFits(r, job([{ kind: 'path-prefix', url: 'https://admin.example/orders/' }], ['read'])));
    assert.ok(!leaseFits(r, job([origin], ['read'], 601)));
  });

  it('admits an op only of a scope both the request and the grant have, an unknown grant reading', () => {
    const r = { allow: SITE, can: ['read', 'interact', 'eval'] };
    const granted = { can: ['read', 'interact'] };
    for (const op of ['goto', 'snapshot', 'back', 'forward', 'reload', 'click', 'fill', 'type', 'press', 'select', 'scroll']) {
      assert.ok(opFits(op, r, granted), op);
    }
    // Asked for, not granted; granted, not asked for; neither; and no op of no scope.
    assert.ok(!opFits('eval', r, granted));
    assert.ok(!opFits('cookies', r, { can: ['read', 'storage'] }));
    assert.ok(!opFits('storage', r, granted));
    for (const op of ['start', 'stop', 'expand', 'unknown', 'constructor', '__proto__', undefined]) {
      assert.ok(!opFits(op, r, granted), String(op));
    }
    // A grant it cannot read is read alone; so is a request from before scopes.
    assert.ok(opFits('goto', r, {}));
    assert.ok(!opFits('click', r, {}));
    assert.ok(!opFits('click', r, { can: 'interact' }));
    assert.ok(!opFits('click', { allow: SITE }, { can: ['read', 'interact'] }));
  });

  it('lets an expansion ask only within its request', () => {
    const r = { allow: SITE, sites: [SITE, 'https://admin.example/orders/1'], can: ['read', 'eval'] };
    assert.ok(expandFits(r, { can: ['eval'] }));
    assert.ok(expandFits(r, { can: 'eval', allow: `${SITE}/b` }));
    assert.ok(expandFits(r, { allow: ['https://admin.example/orders/1'] }));
    assert.ok(!expandFits(r, { can: ['interact'] }));
    assert.ok(!expandFits(r, { can: ['eval', 'storage'] }));
    assert.ok(!expandFits(r, { allow: 'https://admin.example' }));
    assert.ok(!expandFits(r, { allow: 'https://other.example' }));
    for (const bad of [{}, null, [], { can: ['eval'], also: 1 }, { allow: [] }, { can: ['bogus'] }]) {
      assert.ok(!expandFits(r, bad), JSON.stringify(bad));
    }
    assert.ok(!expandFits(null, { can: ['eval'] }));
  });
});

describe('the command the agent is told to run', () => {
  it('passes slicc every site and scope asked for, through a shell', () => {
    const r = {
      allow: SITE, sites: [SITE, "https://admin.example/it's"], can: ['read', 'interact', 'storage'], ttl_seconds: 300,
    };
    const args = execFileSync('sh', ['-c', `slicc() { printf '%s\\n' "$@"; }; ${startCommand(r)}`], { encoding: 'utf8' })
      .trimEnd().split('\n');
    assert.deepEqual(args, ['lease', 'start', '--allow', SITE, '--allow', "https://admin.example/it's",
      '--can', 'interact,storage', '--for', '5m']);
  });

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
    assert.ok(await approvedBrowserRequest(e, 'r1', { expires: at(10).getTime() }, at(1)));
    assert.equal((await browserRequestOf(e, 'r1', at(2))).status, 'reading');
    assert.equal(await denyBrowserRequest(e, 'r1', 1, at(2)), false);
    assert.equal(await refuseBrowserRequest(e, 'r1', at(2)), false);
    assert.ok(await endedBrowserRequest(e, 'r1', 'E_REVOKED', at(3)));
    const done = await browserRequestOf(e, 'r1', at(3));
    assert.equal(done.status, 'done');
    assert.equal(done.expires_at, at(3).toISOString());
    assert.ok(await request(e, 'r2', at(4)));
    assert.ok(await denyBrowserRequest(e, 'r2', 1, at(5)));
    assert.equal(await approvedBrowserRequest(e, 'r2', { expires: at(10).getTime() }, at(5)), false);
    assert.equal((await browserRequestOf(e, 'r2', at(5))).by.name, 'Ada');
  });

  it('keeps every site and scope asked for, and what native granted, until when', async () => {
    const e = env();
    await request(e, 'r1', T0, {
      sites: [SITE, 'https://admin.example/orders/1'], can: ['read', 'interact', 'eval'],
    });
    let r = await browserRequestOf(e, 'r1', T0);
    assert.deepEqual(r.sites, [SITE, 'https://admin.example/orders/1']);
    assert.deepEqual(r.can, ['read', 'interact', 'eval']);
    assert.equal(r.granted, null);
    // Native granted less: one site, no eval.
    const part = { sites: [{ kind: 'origin', url: SITE }], can: ['read', 'interact'] };
    assert.ok(await approvedBrowserRequest(e, 'r1', { expires: at(10).getTime(), ...part }, at(1)));
    r = await browserRequestOf(e, 'r1', at(2));
    assert.equal(r.status, 'reading');
    assert.deepEqual(r.granted, part);
    // The operator extends it in the console: the request stays open for as long.
    assert.ok(await approvedBrowserRequest(e, 'r1', { expires: at(25).getTime(), ...part }, at(9)));
    r = await browserRequestOf(e, 'r1', at(11));
    assert.equal(r.status, 'reading');
    assert.equal(r.expires_at, at(25).toISOString());
    assert.equal(r.approved_at, at(1).toISOString());
    assert.equal((await openBrowserRequest(e, THREAD, at(20))).id, 'r1');
    // A change that comes after its end opens it no more.
    assert.equal(await approvedBrowserRequest(e, 'r1', { expires: at(40).getTime(), ...part }, at(26)), false);
    assert.equal((await browserRequestOf(e, 'r1', at(27))).status, 'done');
    // One from before 0159: its one site, reading only.
    e.DB.sqlite.prepare('UPDATE browser_requests SET sites = NULL, can = NULL, granted = \'{bad\' WHERE id = ?').run('r1');
    r = await browserRequestOf(e, 'r1', at(27));
    assert.deepEqual([r.sites, r.can, r.granted], [[SITE], ['read'], null]);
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

  it('asks for the sites and scopes it needs, as native takes them, and keeps them', async () => {
    const e = { ...env(), PUBLIC_ORIGIN: 'https://inbox.example', LEASE_LIMIT: {} };
    const args = {
      allow: [SITE, 'https://admin.example/orders/1'], can: ['eval', 'interact'], for: '10m', reason: 'To fill in the form.',
    };
    assert.match((await requestBrowser(ctx(e), { ...args, can: ['write'] })).error, /`can` as scopes among read, interact, eval, storage/);
    assert.match((await requestBrowser(ctx(e), { ...args, allow: [SITE, SITE] })).error, /once/);
    assert.match((await requestBrowser(ctx(e), { ...args, allow: Array.from({ length: 9 }, (_, i) => `https://s${i}.example`) })).error, /1 to 8 sites/);
    // The inbox itself: native refuses a lease of its own endpoint's origin.
    assert.match((await requestBrowser(ctx(e), { ...args, allow: ['https://inbox.example/x'] })).error, /inbox itself/);
    const res = await quiet(() => requestBrowser(ctx(e), args, T0));
    const r = await browserRequestOf(e, res.request.id, T0);
    assert.deepEqual([r.allow, r.scope_kind], [SITE, 'origin']);
    assert.deepEqual(r.sites, [SITE, 'https://admin.example/orders/1']);
    assert.deepEqual(r.can, ['read', 'interact', 'eval']);
    assert.match(await requestedText(e, res), /https:\/\/portal.example, https:\/\/admin.example\/orders\/1 \(read, interact, eval\) for 10 min/);
    // A read-only one keeps read alone, and the command its one site.
    const e2 = env();
    const one = await quiet(() => requestBrowser(ctx(e2), { allow: [SITE], for: '5m', reason: 'To read.' }, T0));
    assert.deepEqual((await browserRequestOf(e2, one.request.id, T0)).can, ['read']);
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
