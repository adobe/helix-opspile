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
 * terminal is linked, a person's Deny, the audit trail of each grant (`browser_grants`) and End
 * now in the inbox.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { admin } from '../src/admin.js';
import {
  approvedBrowserRequest, browserRequestOf, browserRequestsFor, changeOf, denyBrowserRequest,
  endedBrowserRequest, insertBrowserRequest, linkedBrowserRequest, openBrowserRequest,
  refuseBrowserRequest, revokeBrowserRequest,
} from '../src/browserrequests.js';
import {
  browserEvents, requestBrowser, requestedText, startCommand,
} from '../src/agent/browserrequest.js';
import {
  canOf, expandFits, fits, leaseFits, opFits, scopeOf, sitesOf, ttlOf,
} from '../src/agent/browserscope.js';
import { mayEndBrowser, staffLease } from '../src/agent/stub.js';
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
    teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'admin', name: 'Admin' }],
    people: [{
      id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['helix'],
    }, {
      id: 2, email: 'bo@staff.example', name: 'Bo', staff: 1, teams: ['helix'],
    }, {
      id: 3, email: 'cy@staff.example', name: 'Cy', staff: 1, teams: ['admin'],
    }],
  });
  DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
    kind, channel_name, path, root_at, last_at, any_at, messages, updated_at) VALUES (?, 'slack',
    'E1', 'C1', '1.1', 'acme', 'helix', 'channel', 'aem-acme', 'p/1.1/', '2026-10-21T10:00:00Z',
    '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z', 1, '2026-10-21T10:00:00Z')`).run(THREAD);
  const told = [];
  // The leases the thread agents were told to end (ThreadAgent.stopBrowser).
  const stopped = [];
  return {
    DB,
    told,
    stopped,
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
        stopBrowser: async (id) => {
          stopped.push(id);
          return true;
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

// Made-up sites of a request for more than reading, and the grants native may make of it.
const ADMIN_SITE = 'https://admin.example/orders/1';
const origin = { kind: 'origin', url: SITE };
const page = { kind: 'exact', url: ADMIN_SITE };
const ALL = ['read', 'interact', 'eval', 'storage'];
/** Request `id`, asking for both sites and every scope, its terminal Ada's. */
async function wideRequest(e, id = 'r1', now = T0) {
  await request(e, id, now, { sites: [SITE, ADMIN_SITE], can: ALL });
  assert.ok(await linkedBrowserRequest(e, id, 1, now));
}
/** Native's grant of `sites` and `can` of request `id` at minute `minutes`, until `until`. */
function grant(e, id, minutes, sites, can, until = 30, expand = undefined) {
  return approvedBrowserRequest(e, id, {
    expires: at(until).getTime(), sites, can, expand,
  }, at(minutes));
}
const rows = (e) => e.DB.rows('SELECT * FROM browser_grants ORDER BY id');

describe('the audit trail of a browser grant', () => {
  it('writes one row for each change of the grant: who approved it, its scopes, its end, when', async () => {
    const e = env();
    await wideRequest(e);
    // Approved with less than asked, then the same grant again (a write retried): one row.
    assert.ok(await grant(e, 'r1', 1, [origin], ['read', 'interact']));
    assert.ok(await grant(e, 'r1', 2, [origin], ['read', 'interact']));
    // The operator adds eval in the console; grants the agent's expand of storage; takes
    // interact away; extends it; swaps the origin for the exact page and drops eval.
    assert.ok(await grant(e, 'r1', 3, [origin], ['read', 'interact', 'eval']));
    assert.ok(await grant(e, 'r1', 4, [origin], ['read', 'interact', 'eval', 'storage'], 30, { sites: [], can: ['storage'] }));
    assert.ok(await grant(e, 'r1', 5, [origin], ['read', 'eval', 'storage']));
    assert.ok(await grant(e, 'r1', 6, [origin], ['read', 'eval', 'storage'], 45));
    assert.ok(await grant(e, 'r1', 7, [page], ['read', 'storage'], 45));
    assert.ok(await endedBrowserRequest(e, 'r1', 'E_EXPIRED', at(8)));
    const all = rows(e);
    assert.deepEqual(all.map((g) => g.change), ['approved', 'widened', 'expanded', 'narrowed', 'extended', 'changed', 'ended']);
    for (const g of all) {
      assert.deepEqual([g.request, g.thread, g.operator], ['r1', THREAD, 1]);
    }
    assert.deepEqual(all.map((g) => g.at), [1, 3, 4, 5, 6, 7, 8].map((m) => at(m).toISOString()));
    assert.deepEqual(all.map((g) => JSON.parse(g.can)), [['read', 'interact'], ['read', 'interact', 'eval'],
      ALL, ['read', 'eval', 'storage'], ['read', 'eval', 'storage'], ['read', 'storage'], ['read', 'storage']]);
    assert.deepEqual(JSON.parse(all[5].sites), [page]);
    assert.deepEqual(all.map((g) => g.expires_at), [30, 30, 30, 30, 45, 45, 8]
      .map((m) => at(m).toISOString()));
    assert.equal(all[6].reason, 'E_EXPIRED');
    // The request keeps what it holds now, as before; its history shows every change, named.
    const r = await browserRequestOf(e, 'r1', at(9));
    assert.deepEqual([r.status, r.approved_at, r.granted.can], ['done', at(1).toISOString(), ['read', 'storage']]);
    assert.deepEqual(r.history.map((g) => [g.change, g.operator.name]), all.map((g) => [g.change, 'Ada']));
    assert.deepEqual(r.history[1].can, ['read', 'interact', 'eval']);
    assert.deepEqual((await browserRequestsFor(e, [THREAD], at(9)))[0].history, r.history);
    // Never changed, nor deleted.
    assert.throws(() => e.DB.sqlite.exec("UPDATE browser_grants SET change = 'approved'"), /append-only/);
    assert.throws(() => e.DB.sqlite.exec('DELETE FROM browser_grants'), /append-only/);
  });

  it('names each change against the grant it starts from', () => {
    const was = {
      approved_at: 'x', expires_at: '2026-10-21T10:30:00.000Z', granted: JSON.stringify({ sites: [origin], can: ['read', 'eval'] }),
    };
    const next = (sites, can, until = was.expires_at) => ({ sites, can, expires_at: until });
    assert.equal(changeOf({ ...was, approved_at: null }, next([origin], ['read'])), 'approved');
    assert.equal(changeOf(was, next([origin], ['read', 'eval'])), null);
    assert.equal(changeOf(was, next([origin, page], ['read', 'eval'])), 'widened');
    assert.equal(changeOf(was, next([origin, page], ['read', 'eval']), { sites: [`exact ${ADMIN_SITE}`], can: [] }), 'expanded');
    // More than the agent asked for is the operator's own widening.
    assert.equal(changeOf(was, next([origin], ['read', 'eval', 'interact', 'storage']), { sites: [], can: ['storage'] }), 'widened');
    assert.equal(changeOf(was, next([origin], ['read'])), 'narrowed');
    assert.equal(changeOf(was, next([page], ['read', 'eval'])), 'changed');
    assert.equal(changeOf(was, next([origin], ['read', 'eval'], '2026-10-21T10:45:00.000Z')), 'extended');
    assert.equal(changeOf(was, next([origin], ['read', 'eval'], '2026-10-21T10:15:00.000Z')), 'shortened');
  });

  it('leaves one outcome where an End races an approval or a scope record', async () => {
    const e = env();
    await wideRequest(e);
    // Nothing runs yet: End now has nothing to end, and the approval that follows stands.
    assert.equal(await revokeBrowserRequest(e, 'r1', 1, at(1)), false);
    assert.ok(await grant(e, 'r1', 1, [origin], ['read']));
    // A scope record read the request before End now landed: its write, and its row, lose.
    const { batch } = e.DB;
    e.DB.batch = async (statements) => {
      e.DB.batch = batch;
      assert.ok(await revokeBrowserRequest(e, 'r1', 2, at(2)));
      return batch(statements);
    };
    assert.equal(await grant(e, 'r1', 2, [origin], ['read', 'interact']), false);
    // Nor does a later one, or the job's own end, write anything: End now was the end.
    assert.equal(await grant(e, 'r1', 3, [origin], ['read', 'eval']), false);
    assert.equal(await endedBrowserRequest(e, 'r1', 'E_REVOKED', at(3)), false);
    assert.equal(await revokeBrowserRequest(e, 'r1', 1, at(3)), false);
    const r = await browserRequestOf(e, 'r1', at(4));
    assert.deepEqual([r.status, r.outcome, r.ended_by.name, r.granted.can], ['done', 'E_REVOKED', 'Bo', ['read']]);
    assert.deepEqual(r.history.map((g) => [g.change, g.reason, g.ended_by?.name || null]), [
      ['approved', null, null], ['ended', 'E_REVOKED', 'Bo']]);
    assert.deepEqual(r.history[1].can, ['read']);
    assert.equal(r.history[1].expires_at, at(2).toISOString());
    // The other order: the approval's write lands first, then End now ends it.
    await wideRequest(e, 'r2', at(5));
    assert.ok(await grant(e, 'r2', 6, [origin], ['read', 'eval']));
    assert.ok(await revokeBrowserRequest(e, 'r2', 3, at(7)));
    assert.deepEqual((await browserRequestOf(e, 'r2', at(8))).history.map((g) => g.change), ['approved', 'ended']);
    // Past its end, End now is too late: done off the clock, no row.
    await wideRequest(e, 'r3', at(40));
    assert.ok(await grant(e, 'r3', 41, [origin], ['read'], 45));
    assert.equal(await revokeBrowserRequest(e, 'r3', 1, at(46)), false);
    assert.equal(rows(e).filter((g) => g.request === 'r3').length, 1);
  });
});

describe('End now in the inbox', () => {
  const ada = {
    id: 1, name: 'Ada', staff: true, teams: [{ slug: 'helix' }],
  };
  const bo = {
    id: 2, name: 'Bo', staff: true, teams: [{ slug: 'helix' }],
  };
  const cy = {
    id: 3, name: 'Cy', staff: true, teams: [{ slug: 'admin' }],
  };
  const end = (e, me, id = 'r1', thread = THREAD) => quiet(() => staffLease(e, me, { thread, action: 'revoke', request: id }, () => true));

  it('ends a running lease, its operator\'s or the admin team\'s to end, and the agent\'s lease of it', async () => {
    const e = env();
    await wideRequest(e, 'r1', new Date());
    assert.equal((await end(e, ada)).status, 409); // nothing runs yet
    assert.ok(await approvedBrowserRequest(e, 'r1', { expires: Date.now() + 600000, sites: [origin], can: ['read', 'interact'] }));
    // Whoever else works the thread, or looks as someone: there is nothing for them to end.
    assert.equal((await end(e, bo)).status, 404);
    assert.equal((await end(e, { ...ada, readonly: true })).status, 403);
    assert.equal((await end(e, ada, 'r1', 'slack:E1:C1:2.2')).status, 404);
    assert.equal((await end(e, ada, 'other')).status, 404);
    assert.deepEqual(e.stopped, []);
    const res = await end(e, ada);
    assert.equal(res.status, 200);
    const { request: r } = await res.json();
    assert.deepEqual([r.status, r.outcome, r.ended_by.name], ['done', 'E_REVOKED', 'Ada']);
    assert.deepEqual(r.history.map((g) => [g.change, g.ended_by?.name || null]), [['approved', null], ['ended', 'Ada']]);
    assert.deepEqual(e.stopped, ['r1']);
    assert.equal(await openBrowserRequest(e, THREAD), null);
    assert.equal((await end(e, ada)).status, 409);
    // The admin team ends anyone's.
    await wideRequest(e, 'r2', new Date());
    assert.ok(await approvedBrowserRequest(e, 'r2', { expires: Date.now() + 600000, sites: [origin], can: ['read'] }));
    assert.equal((await end(e, cy, 'r2')).status, 200);
    assert.equal((await browserRequestOf(e, 'r2')).ended_by.name, 'Cy');
    assert.deepEqual(e.stopped, ['r1', 'r2']);
  });

  it('stands where the thread agent cannot be told: the request is ended first', async () => {
    const e = env();
    e.AGENTS.get = () => ({
      __unsafe_ensureInitialized: async () => {},
      stopBrowser: async () => { throw new Error('the agent did not answer'); },
    });
    await wideRequest(e, 'r1', new Date());
    assert.ok(await approvedBrowserRequest(e, 'r1', { expires: Date.now() + 600000, sites: [origin], can: ['read'] }));
    const res = await end(e, ada);
    assert.equal(res.status, 200);
    assert.equal((await browserRequestOf(e, 'r1')).status, 'done');
    // Not open any more, so ThreadLease refuses the job's next command (test/threadlease.test.js).
    assert.equal(await openBrowserRequest(e, THREAD), null);
  });

  it('is offered to its operator and the admin team only, as themselves', () => {
    const r = { status: 'reading', operator: { id: 1, name: 'Ada' } };
    assert.equal(mayEndBrowser(ada, r), true);
    assert.equal(mayEndBrowser(cy, r), true);
    assert.equal(mayEndBrowser(bo, r), false);
    assert.equal(mayEndBrowser({ ...ada, readonly: true }, r), false);
    assert.equal(mayEndBrowser({ ...cy, staff: false }, r), false);
    assert.equal(mayEndBrowser(null, r), false);
  });
});

describe('the admin team\'s listing of browser grants', () => {
  const cy = {
    id: 3, name: 'Cy', staff: true, teams: [{ slug: 'admin' }],
  };
  const list = async (e, query, me = cy) => {
    const url = new URL(`https://inbox.example/api/admin/browser-grants${query}`);
    return admin(new Request(url), e, url, me);
  };

  it('lists who approved what for which thread, and filters by thread, person and time', async () => {
    const e = env();
    const other = 'slack:E1:C1:2.2';
    await wideRequest(e, 'r1');
    assert.ok(await grant(e, 'r1', 1, [origin], ['read', 'interact']));
    assert.ok(await grant(e, 'r1', 2, [origin], ['read']));
    // Another thread's, Bo's terminal: ended in the inbox by Ada.
    await insertBrowserRequest(e, 'r2', other, {
      sidebar: SIDEBAR, allow: SITE, scope_kind: 'origin', ttl_seconds: 600, reason: 'fixture',
    }, at(3));
    assert.ok(await linkedBrowserRequest(e, 'r2', 2, at(3)));
    assert.ok(await grant(e, 'r2', 4, [origin], ['read']));
    assert.ok(await revokeBrowserRequest(e, 'r2', 1, at(5)));
    const grants = async (q) => (await (await list(e, q)).json()).grants;
    const all = await grants('');
    assert.deepEqual(all.map((g) => [g.request, g.change]), [['r2', 'ended'], ['r2', 'approved'], ['r1', 'narrowed'], ['r1', 'approved']]);
    assert.deepEqual([all[0].operator.name, all[0].ended_by.name, all[0].thread], ['Bo', 'Ada', other]);
    assert.deepEqual(all[3].can, ['read', 'interact']);
    assert.deepEqual(all[3].sites, [origin]);
    assert.equal(all[3].at, at(1).toISOString());
    assert.deepEqual((await grants(`?thread=${encodeURIComponent(THREAD)}`)).map((g) => g.request), ['r1', 'r1']);
    // A person: whose terminal granted it, or who ended it.
    assert.deepEqual((await grants('?person=2')).map((g) => g.change), ['ended', 'approved']);
    assert.deepEqual((await grants('?person=1')).map((g) => [g.request, g.change]), [['r2', 'ended'], ['r1', 'narrowed'], ['r1', 'approved']]);
    assert.deepEqual((await grants(`?person=1&thread=${encodeURIComponent(THREAD)}&since=${at(2).toISOString()}`)).map((g) => g.change), ['narrowed']);
    assert.equal((await list(e, '?person=Ada')).status, 400);
    assert.equal((await list(e, '?since=yesterday')).status, 400);
    // For the admin team only: not for a team's manager.
    assert.equal((await list(e, '', { id: 2, name: 'Bo', teams: [{ slug: 'helix', role: 'manager' }] })).status, 403);
  });
});
