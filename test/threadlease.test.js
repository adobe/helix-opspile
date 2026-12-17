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
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { identityStorage } from '../src/agent/leaseidentity.js';
import { leasePolicy } from '../src/agent/leasepolicy.js';
import { staffLease } from '../src/agent/stub.js';
import { ThreadLease } from '../src/agent/threadlease.js';
import { leaseUpgrade } from '../src/leaseroute.js';
import { d1 } from './d1.js';
import { quiet } from './fakes.js';

const origin = 'https://inbox.example';
const stamp = { users: 'enforce', uid: 0 };
const pin = 'ab'.repeat(32);
const operator = 1;
const site = 'https://acme.example';
const id = 'a'.repeat(64);
const req = (url, init) => new Request(url, {
  headers: {
    upgrade: 'websocket',
    'sec-websocket-protocol': 'slicc-worker-lease-v1',
    'slicc-lease-certificate': 'AA',
  },
  ...init,
});

/** Test the host boundary at the waiting requester's public API; signing and native approval
 * are exercised in the workerd fixture, not reimplemented here.
 */
function fixture(t, { hold } = {}) {
  let now = 1000;
  // The thread's open browser request (src/browserrequests.js), as `request` reads it.
  let asked = {
    id: 'r1', status: 'pending', allow: site, scope_kind: 'origin', ttl_seconds: 600,
  };
  const events = [];
  let policy = { version: 'initial', assignment: 'assigned', expires: Infinity };
  let opts;
  let trusted;
  let closed;
  let job;
  let forwarded;
  // The requester's lease facade, as the kernel's connection reaches it: what it was sent.
  const facade = {
    sent: [],
    send(bytes) {
      this.sent.push(bytes);
    },
    close() {
      this.closed = true;
    },
  };
  const lease = new ThreadLease({
    origin,
    id,
    clock: () => now,
    image: () => 'slicc',
    ...(hold ? { hold } : {}),
    request: async () => asked,
    events: Object.fromEntries(['linked', 'refused', 'approved', 'ended'].map((e) => [e,
      (...args) => { events.push([e, ...args]); }])),
    policy: async (op) => (op === operator ? policy : null),
    create: (options) => {
      opts = options;
      trusted = false;
      closed = false;
      job = null;
      return {
        connection: () => ({
          command: 'fixture listen',
          fingerprint: 'fixture identity',
          waiting: trusted && (!job || job.phase === 'ended'),
          closed,
        }),
        job: () => job,
        enrollBroker: (v) => v === pin,
        facades: { link: { hook: () => facade } },
        fetchBroker: (r) => {
          forwarded = r.url;
          return Response.json({ fixture: true });
        },
        close: () => {
          closed = true;
        },
      };
    },
  });
  t.after(() => lease.retire());
  const f = {
    lease,
    get opts() {
      return opts;
    },
    get session() {
      return lease.current?.session;
    },
    get forwarded() {
      return forwarded;
    },
    facade,
    tick(ms) {
      now += ms;
    },
    setPolicy(p) {
      policy = p;
    },
    setAsked(r) {
      asked = r;
    },
    events,
    /** `slicc lease start`, as the requester runs it: the request-stage check, then pending. */
    async start(jkt = 'holder', scope = { kind: 'origin', url: site }, ttl = 600, more = {}) {
      if (!await opts.check(stamp, { op: 'start', stage: 'request', signal: AbortSignal.timeout(3000) })) {
        return false;
      }
      job = {
        phase: 'pending', jkt, scope, ttlSeconds: ttl, expires: undefined, ...more,
      };
      opts.onJob(job);
      return true;
    },
    disconnect() {
      closed = true;
    },
    trust() {
      trusted = true;
    },
    control: (action, extra) => lease.control(operator, { action, session: f.session, ...extra }),
    enroll: () => lease.enroll(operator, policy.version),
    /** The result-stage check of facade op `op`, before its output is returned. */
    result: (op = 'snapshot') => opts.check(stamp, { op, stage: 'result', signal: AbortSignal.timeout(3000) }),
    /** The request-stage check of facade op `op` (`slicc lease exec`, `expand`, …). */
    ask: (op) => opts.check(stamp, { op, stage: 'request', signal: AbortSignal.timeout(3000) }),
    /** The requester's job is now `phase`; `more` its `scopes`, `can`, `reason`… */
    job(phase, jkt = 'holder', expires = now + 600000, more = {}) {
      job = {
        phase, jkt, scope: { kind: 'origin', url: site }, ttlSeconds: 600, expires, ...more,
      };
      opts.onJob(job);
    },
  };
  return f;
}

describe('a waiting native terminal serves independent leases, each within its request', () => {
  it('pins only before a job, for the enrolling operator/session; neither pin nor trust grants a read', async (t) => {
    const a = fixture(t);
    const view = await a.enroll();
    assert.ok(view.session);
    assert.equal(view.command, 'fixture listen');
    assert.equal(view.fingerprint, 'fixture identity');
    const args = { action: 'link', session: a.session, fingerprint: pin };
    assert.equal((await a.lease.control(2, args)).status, 404);
    assert.equal((await a.control('link', { ...args, session: 'old' })).status, 404);
    assert.equal((await a.control('link', { fingerprint: 'bad' })).status, 409);
    assert.equal((await a.lease.upgrade(req(a.opts.endpoint))).status, 403);
    assert.throws(() => a.lease.open(stamp), /EACCES/);
    assert.equal((await a.control('link', args)).phase, 'connecting');
    assert.equal((await a.control('link', args)).status, 409);
    assert.equal(a.opts.authorize({ ...stamp, users: 'report' }), false);
    assert.throws(() => a.lease.open({ ...stamp, uid: 1 }), /EACCES/);
    a.trust();
    assert.equal(await a.result(), false);
    assert.equal((await a.control('status')).phase, 'waiting');
    assert.equal(await a.start(), true);
    assert.equal(await a.result(), false);
    assert.equal((await a.lease.control(operator, { action: 'status' })).session, a.session);
    assert.deepEqual(await a.lease.control(2, { action: 'status' }), { phase: 'none' });
  });

  it('routes the original parent and child only for the pinned live enrollment', async (t) => {
    const a = fixture(t);
    await a.enroll();
    await a.control('link', { fingerprint: pin });
    const { endpoint } = a.opts;
    const child = `${endpoint}/job/${'a'.repeat(24)}`;
    for (const url of [endpoint, child]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await a.lease.upgrade(req(url))).status, 200);
      assert.equal(a.forwarded, url);
    }
    for (const url of [`${child}?`, `${child}/`, `${child}X`, `${endpoint}/other`,
      endpoint.replace(a.session, crypto.randomUUID())]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await a.lease.upgrade(req(url))).status, 403);
    }
    a.disconnect();
    assert.equal((await a.lease.upgrade(req(child))).status, 403);
    assert.equal((await a.control('status')).phase, 'none');
    assert.notEqual((await a.enroll()).session, endpoint.split('/').pop());
    assert.equal((await a.lease.upgrade(req(endpoint))).status, 403);
  });

  it('denial, expiry and revoke do not retire a healthy listener or approve its next request', async (t) => {
    const a = fixture(t);
    const { session } = await a.enroll();
    await a.control('link', { fingerprint: pin });
    a.trust();
    assert.equal(await a.start('first'), true);
    a.job('active', 'first', 5000);
    assert.equal(await a.result(), true);
    a.tick(4000);
    assert.equal(await a.result(), false);
    a.job('ended');
    a.tick(600000);
    assert.equal((await a.control('status')).phase, 'waiting');
    a.setAsked({
      id: 'r2', status: 'pending', allow: site, scope_kind: 'origin', ttl_seconds: 600,
    });
    assert.equal(await a.start('second'), true);
    assert.equal(await a.result(), false);
    a.job('active', 'second');
    assert.equal(await a.result(), true);
    assert.equal(a.session, session);
    a.disconnect();
    assert.equal(await a.result(), false);
    assert.equal(a.session, undefined);
  });

  it('rejects a result racing job or enrollment replacement without closing its successor', async (t) => {
    const a = fixture(t);
    await a.enroll();
    await a.control('link', { fingerprint: pin });
    a.trust();
    await a.start('first');
    a.job('active', 'first');
    const { policy } = a.lease;
    const delay = Promise.withResolvers();
    a.lease.policy = () => delay.promise;
    const result = a.result();
    a.job('ended', 'first');
    a.job('active', 'second');
    delay.resolve({ version: 'initial' });
    assert.equal(await result, false);
    const later = Promise.withResolvers();
    a.lease.policy = () => later.promise;
    const end = a.result();
    a.lease.retire();
    const stale = a.enroll();
    a.lease.retire();
    a.lease.policy = policy;
    const fresh = await a.enroll();
    later.resolve(await policy(operator));
    assert.equal(await end, false);
    assert.equal((await stale).status, 403);
    assert.equal(a.session, fresh.session);
    a.setPolicy(null);
    assert.equal(await a.result(), false);
    assert.equal(a.session, undefined);
  });

  it('holds the object in memory from enrollment until it is retired, never longer', async (t) => {
    const holds = new Set();
    let n = 0;
    const later = [];
    const hold = async () => {
      n += 1;
      const h = n;
      if (h === 2) {
        await new Promise((r) => {
          later.push(r);
        });
      }
      holds.add(h);
      return () => holds.delete(h);
    };
    const a = fixture(t, { hold });
    await a.enroll();
    await new Promise(setImmediate);
    assert.deepEqual([...holds], [1]);
    await a.control('end');
    assert.deepEqual([...holds], []);
    // Retired before its hold arrives (the SDK's first heartbeat is a storage write).
    await a.enroll();
    a.lease.retire();
    later.forEach((r) => r());
    await new Promise(setImmediate);
    assert.deepEqual([...holds], []);
    await a.enroll();
    await a.control('link', { fingerprint: pin });
    a.trust();
    assert.equal((await a.control('status')).phase, 'waiting');
    await new Promise(setImmediate);
    assert.deepEqual([...holds], [3]);
    a.disconnect();
    assert.equal((await a.control('status')).status, 404);
    assert.deepEqual([...holds], []);
  });

  it('ends a linked listener after an hour without a job, never during one', async (t) => {
    const a = fixture(t);
    await a.enroll();
    await a.control('link', { fingerprint: pin });
    a.trust();
    assert.equal((await a.control('status')).phase, 'waiting');
    a.tick(59 * 60000);
    await a.start();
    a.job('active', 'holder', Infinity);
    a.tick(90 * 60000);
    assert.equal((await a.control('status')).phase, 'active');
    a.job('ended');
    a.tick(59 * 60000);
    assert.equal((await a.control('status')).phase, 'waiting');
    a.tick(60001);
    assert.equal((await a.control('status')).status, 404);
    assert.equal(a.session, undefined);
  });

  it('starts a lease only for an open request, and only one that fits it', async (t) => {
    const a = fixture(t);
    await a.enroll();
    await a.control('link', { fingerprint: pin });
    a.trust();
    assert.equal((await a.control('status')).phase, 'waiting');
    assert.deepEqual(a.events.map(([e]) => e), ['linked']);
    assert.equal((await a.control('status')).phase, 'waiting');
    assert.equal(a.events.length, 1); // told once per enrollment, however often it is checked
    a.setAsked(null);
    assert.equal(await a.start(), false);
    a.setAsked({
      id: 'r1', status: 'reading', allow: site, scope_kind: 'origin', ttl_seconds: 600,
    });
    assert.equal(await a.start(), false); // one lease per request
    a.setAsked({
      id: 'r1', status: 'pending', allow: site, scope_kind: 'origin', ttl_seconds: 600,
    });
    // Wider than asked: another origin, or longer. The requester ends a job onJob throws for.
    await assert.rejects(a.start('wide', { kind: 'origin', url: 'https://other.example' }), /fit/);
    await assert.rejects(a.start('long', { kind: 'origin', url: site }, 601), /fit/);
    assert.deepEqual(a.events.slice(1).map(([e, r]) => [e, r.id]), [['refused', 'r1'], ['refused', 'r1']]);
    // Narrower is fine: one exact page of the origin, for less time.
    assert.equal(await a.start('page', { kind: 'exact', url: `${site}/orders/1` }, 300), true);
    a.job('active', 'page');
    assert.equal(await a.result(), true);
    a.job('ended', 'page');
    assert.deepEqual(a.events.slice(3).map(([e, r]) => [e, r]), [['approved', 'r1'], ['ended', 'r1']]);
  });

  it('keeps a lease of a read-only request to reading, with wasi-slicc 1.89.0 scopes', async (t) => {
    const a = fixture(t);
    await a.enroll();
    await a.control('link', { fingerprint: pin });
    a.trust();
    await a.control('status');
    const first = { kind: 'origin', url: site };
    // A second site beyond the request, or a scope beyond reading: wider, refused before review.
    await assert.rejects(a.start('sites', first, 600, {
      scopes: [first, { kind: 'origin', url: 'https://other.example' }], can: ['read'],
    }), /fit/);
    await assert.rejects(a.start('eval', first, 600, { scopes: [first], can: ['read', 'eval'] }), /fit/);
    await assert.rejects(a.start('storage', first, 600, { scopes: [first], can: ['read', 'storage'] }), /fit/);
    assert.deepEqual(a.events.slice(1).map(([e]) => e), ['refused', 'refused', 'refused']);
    // Every site of it within the request, reading only: it fits.
    assert.equal(await a.start('reads', first, 600, {
      scopes: [first, { kind: 'exact', url: `${site}/orders/1` }], can: ['read'],
    }), true);
    a.job('active', 'reads');
    // The host admits reading, and no op of another scope.
    for (const op of ['goto', 'snapshot', 'back', 'forward', 'reload', 'status', 'stop']) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await a.ask(op), true, op);
    }
    for (const op of ['click', 'fill', 'type', 'press', 'scroll', 'eval', 'cookies', 'storage', 'unknown']) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await a.ask(op), false, op);
    }
    assert.equal(await a.result(), true);
  });

  // A request for more than reading (made-up sites): every site and scope of it, read first.
  const wide = (extra = {}) => ({
    id: 'r1',
    status: 'pending',
    allow: site,
    scope_kind: 'origin',
    sites: [site, 'https://admin.example/orders/1'],
    can: ['read', 'interact', 'eval'],
    ttl_seconds: 600,
    ...extra,
  });
  /** A fixture with request `r` whose lease (`can` asked for) native approved with `granted`. */
  async function granted(t, granting, r = wide()) {
    const a = fixture(t);
    a.setAsked(r);
    await a.enroll();
    await a.control('link', { fingerprint: pin });
    a.trust();
    await a.control('status');
    const first = { kind: 'origin', url: site };
    assert.equal(await a.start('holder', first, 600, { scopes: [first], can: r.can }), true);
    a.job('active', 'holder', undefined, { scopes: [first], can: granting });
    return a;
  }

  it('runs a command only of a scope its request asked for and native granted', async (t) => {
    // Native granted interact, not eval, of read, interact and eval.
    const a = await granted(t, ['read', 'interact']);
    for (const op of ['goto', 'snapshot', 'click', 'dblclick', 'hover', 'check', 'uncheck', 'fill', 'type', 'press', 'select', 'scroll']) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await a.ask(op), true, op);
    }
    // Asked for and not granted, or never asked for: refused, whatever the broker would say.
    for (const op of ['eval', 'cookies', 'storage']) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await a.ask(op), false, op);
    }
    assert.equal(await a.result('click'), true);
    assert.equal(await a.result('eval'), false);
    // The operator takes interact away in the console (a scope record): its commands stop.
    a.job('active', 'holder', undefined, { scopes: [{ kind: 'origin', url: site }], can: ['read'] });
    assert.equal(await a.ask('click'), false);
    assert.equal(await a.ask('goto'), true);
    // A grant the host cannot read is read alone.
    a.job('active', 'holder', undefined, { scopes: [{ kind: 'origin', url: site }], can: undefined });
    assert.equal(await a.ask('click'), false);
    assert.equal(await a.ask('snapshot'), true);
    // The card of whoever connected shows what native granted.
    a.job('active', 'holder', undefined, { scopes: [{ kind: 'origin', url: site }], can: ['read', 'interact'] });
    const view = await a.control('status');
    assert.deepEqual([view.phase, view.scopes, view.can], ['active', [{ kind: 'origin', url: site }], ['read', 'interact']]);
  });

  /** The facade's opening record of `open`, as the kernel's slicc sends it. */
  const opening = (open) => {
    const body = new TextEncoder().encode(JSON.stringify({ v: 1, open }));
    const frame = new Uint8Array(body.length + 5);
    frame[0] = 1;
    new DataView(frame.buffer).setUint32(1, body.length);
    frame.set(body, 5);
    return frame;
  };
  /** What the requester got, and what the kernel was answered, for opening `open`. */
  const asks = (a, open, chunk = Infinity) => {
    const before = a.facade.sent.length;
    const conn = a.lease.open(stamp);
    const answered = [];
    conn.onmessage = (bytes) => {
      answered.push(JSON.parse(new TextDecoder().decode(bytes.subarray(5))));
    };
    const frame = opening(open);
    for (let at = 0; at < frame.length; at += chunk) {
      conn.send(frame.subarray(at, at + chunk));
    }
    return { passed: a.facade.sent.length > before, answered };
  };

  it('lets an expansion ask only within its request: more never reaches the terminal', async (t) => {
    const a = await granted(t, ['read']);
    const expand = (args) => ({
      kind: 'lease', op: 'expand', handle: 'h', args,
    });
    // Within the request: on to the requester, which asks the terminal; and its check passes.
    assert.equal(asks(a, expand({ can: ['interact', 'eval'] })).passed, true);
    assert.equal(asks(a, expand({ allow: ['https://admin.example/orders/1'], can: 'eval' }), 7).passed, true);
    assert.equal(await a.ask('expand'), true);
    // Beyond it: answered EACCES here, the requester never sees it.
    for (const args of [{ can: ['storage'] }, { allow: ['https://other.example'] },
      { allow: ['https://admin.example'] }, { can: ['eval'], also: true }, {}]) {
      const { passed, answered } = asks(a, expand(args), 3);
      assert.equal(passed, false, JSON.stringify(args));
      assert.match(answered[0].reset, /^EACCES: more than the browser request asked for/);
    }
    // Other ops go on as they came, for the requester (and its check) to answer.
    assert.equal(asks(a, {
      kind: 'lease', op: 'goto', handle: 'h', url: 'https://other.example',
    }).passed, true);
    // Once the request is no longer open, its check refuses an expansion too.
    a.setAsked(null);
    assert.equal(await a.ask('expand'), false);
  });

  it('ends a lease a scope record widens past its request', async (t) => {
    const a = await granted(t, ['read', 'interact']);
    const first = { kind: 'origin', url: site };
    // Within the request: the operator narrows or widens it as far as the request goes.
    a.job('active', 'holder', undefined, { scopes: [first, { kind: 'exact', url: 'https://admin.example/orders/1' }], can: ['read', 'interact', 'eval'] });
    // Past it: the requester took the record already, and stops a job onJob throws for.
    assert.throws(() => a.job('active', 'holder', undefined, {
      scopes: [first, { kind: 'origin', url: 'https://admin.example' }], can: ['read'],
    }), /wider than its request/);
    a.job('ended', 'holder', undefined, { reason: 'E_UNAVAILABLE' });
    await new Promise(setImmediate);
    assert.deepEqual(a.events.at(-1).slice(0, 2), ['ended', 'r1']);
    assert.equal(a.events.at(-1)[2].reason, 'E_WIDENED');
    // So does a scope it did not ask for.
    const b = await granted(t, ['read']);
    assert.throws(() => b.job('active', 'holder', undefined, { scopes: [first], can: ['read', 'storage'] }), /wider/);
  });

  it('writes the grant and deadline to the request in order, the latest after an extension', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const a = fixture(t);
    a.setAsked(wide());
    await a.enroll();
    await a.control('link', { fingerprint: pin });
    a.trust();
    await a.control('status');
    const first = { kind: 'origin', url: site };
    await a.start('holder', first, 600, { scopes: [first], can: ['read', 'interact'] });
    const writes = [];
    a.lease.events.approved = (request, job) => {
      const w = Promise.withResolvers();
      writes.push({
        request, expires: job.expires, can: job.can, ...w,
      });
      return w.promise;
    };
    const t0 = 1000 + 600000;
    a.job('active', 'holder', t0, { scopes: [first], can: ['read', 'interact'] });
    assert.deepEqual(writes.map((w) => w.expires), [t0]);
    // Two extensions in the console while the approval is written: neither overtakes it.
    a.job('active', 'holder', t0 + 300000, { scopes: [first], can: ['read', 'interact'] });
    a.job('active', 'holder', t0 + 3600000, { scopes: [first], can: ['read'] });
    assert.equal(writes.length, 1);
    assert.equal((await a.control('status')).expires, t0 + 3600000); // the card's time left
    writes[0].resolve();
    await new Promise(setImmediate);
    // Then the latest, once: the request's end follows native's.
    assert.deepEqual(writes.map((w) => [w.expires, w.can]), [[t0, ['read', 'interact']], [t0 + 3600000, ['read']]]);
    writes[1].resolve();
    await new Promise(setImmediate);
    assert.equal(writes.length, 2);
    // A write that fails is written again at the next recheck, not lost.
    a.job('active', 'holder', t0 + 7200000, { scopes: [first], can: ['read'] });
    writes[2].reject(new Error('D1 is overloaded'));
    await quiet(() => new Promise(setImmediate));
    assert.equal(writes.length, 3);
    t.mock.timers.tick(60000);
    await new Promise(setImmediate);
    assert.deepEqual(writes.map((w) => w.expires).slice(3), [t0 + 7200000]);
    // Its end lands after the write in flight.
    a.job('ended', 'holder', undefined, { reason: 'E_REVOKED' });
    await new Promise(setImmediate);
    assert.equal(a.events.filter(([e]) => e === 'ended').length, 0);
    writes[3].resolve();
    await new Promise(setImmediate);
    assert.deepEqual(a.events.filter(([e]) => e === 'ended').map(([e, r]) => [e, r]), [['ended', 'r1']]);
  });

  it('returns no page text once the request was denied in the inbox', async (t) => {
    const a = fixture(t);
    await a.enroll();
    await a.control('link', { fingerprint: pin });
    a.trust();
    await a.control('status');
    await a.start();
    a.job('active');
    assert.equal(await a.result(), true);
    a.setAsked(null); // denied (or done): no longer open
    assert.equal(await a.result(), false);
    a.setAsked({
      id: 'r2', status: 'pending', allow: site, scope_kind: 'origin', ttl_seconds: 600,
    });
    assert.equal(await a.result(), false); // another request is not this job's
  });

  it('enforces the setup deadline before trust, even without a timer callback', async (t) => {
    const a = fixture(t);
    await a.enroll();
    a.tick(299999);
    await a.control('link', { fingerprint: pin });
    a.tick(300000);
    assert.equal((await a.lease.upgrade(req(a.opts.endpoint))).status, 403);
    assert.equal(a.session, undefined);
  });

  it('refuses the next command of a lease ended in the inbox, and ends it, told or not', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const a = await granted(t, ['read', 'interact']);
    await new Promise(setImmediate);
    assert.equal(await a.ask('click'), true);
    // End now ends the request first (src/browserrequests.js revokeBrowserRequest): before this
    // object is told, the job's commands and results are refused, as it is no longer open.
    a.setAsked(null);
    for (const op of ['goto', 'snapshot', 'click']) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await a.ask(op), false, op);
    }
    assert.equal(await a.result('snapshot'), false);
    assert.equal(await a.ask('status'), true); // no command
    // Told (ThreadAgent.stopBrowser): the enrollment is retired, closing the requester, whose
    // job ends as a revoke in the terminal does.
    assert.equal(a.lease.stop('r2'), false);
    assert.equal(a.lease.stop('r1'), true);
    assert.equal(a.lease.current, undefined);
    assert.equal(await a.ask('goto'), false);
    // Not told (the agent did not answer): the minute's recheck finds the request ended.
    const b = await granted(t, ['read']);
    await new Promise(setImmediate);
    assert.equal(await b.ask('goto'), true);
    b.setAsked(null);
    t.mock.timers.tick(60000);
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise(setImmediate);
    }
    assert.equal(b.lease.current, undefined);
    // Where D1 does not answer, nothing is ended for it: a failure is no answer.
    const c = await granted(t, ['read']);
    c.lease.request = async () => {
      throw new Error('D1 is overloaded');
    };
    t.mock.timers.tick(60000);
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise(setImmediate);
    }
    assert.ok(c.lease.current);
  });

  it('runs a command only of a grant on the record: a widening once written, a narrowing at once', async (t) => {
    const a = fixture(t);
    a.setAsked(wide());
    await a.enroll();
    await a.control('link', { fingerprint: pin });
    a.trust();
    await a.control('status');
    const first = { kind: 'origin', url: site };
    await a.start('holder', first, 600, { scopes: [first], can: ['read', 'interact', 'eval'] });
    // Not approved yet: on to the requester, which runs nothing and says so (E_PENDING).
    assert.equal(await a.ask('snapshot'), true);
    assert.equal(await a.ask('cookies'), false); // never asked for
    const writes = [];
    a.lease.events.approved = (request, job, asked) => {
      const w = Promise.withResolvers();
      writes.push({
        request, can: job.can, asked, ...w,
      });
      return w.promise;
    };
    /** `op`'s check, and whether it was answered before the next turn of the event loop. */
    const asking = async (op) => {
      let answered = false;
      const answer = a.ask(op).then((ok) => {
        answered = true;
        return ok;
      });
      await new Promise(setImmediate);
      return { answer, answered: () => answered };
    };
    a.job('active', 'holder', undefined, { scopes: [first], can: ['read', 'interact'] });
    // Approved in the terminal, its audit row being written: a command waits for it. A write
    // that does not land (End now won, D1 failed) puts nothing on the record: refused.
    let check = await asking('goto');
    assert.equal(check.answered(), false);
    writes[0].resolve(false);
    assert.equal(await check.answer, false);
    // Written at the next change (or the recheck): then it runs.
    a.job('active', 'holder', undefined, { scopes: [first], can: ['read', 'interact'] });
    check = await asking('click');
    assert.equal(check.answered(), false);
    writes[1].resolve(true);
    assert.equal(await check.answer, true);
    assert.equal(await a.ask('goto'), true);
    // The agent asks for eval (`slicc lease expand`), and the operator grants it: its write says
    // so, and eval runs once it is written.
    asks(a, {
      kind: 'lease', op: 'expand', handle: 'h', args: { can: ['eval'] },
    });
    a.job('active', 'holder', undefined, { scopes: [first], can: ['read', 'interact', 'eval'] });
    check = await asking('eval');
    assert.deepEqual(writes[2].asked, { sites: [], can: ['eval'] });
    assert.equal(check.answered(), false);
    writes[2].resolve(true);
    assert.equal(await check.answer, true);
    // Interact taken away in the console: refused at once, its write still in flight.
    a.job('active', 'holder', undefined, { scopes: [first], can: ['read', 'eval'] });
    check = await asking('click');
    assert.equal(check.answered(), true);
    assert.equal(await check.answer, false);
    assert.equal(await a.ask('eval'), true);
    assert.deepEqual(writes.map((w) => w.request), ['r1', 'r1', 'r1', 'r1']);
  });

  it('tells the agent\'s own stop apart from a revoke in the terminal', async (t) => {
    const a = await granted(t, ['read']);
    assert.equal(await a.ask('stop'), true);
    a.job('ended', 'holder', undefined, { reason: 'E_REVOKED' });
    await new Promise(setImmediate);
    assert.deepEqual(a.events.at(-1).slice(0, 2), ['ended', 'r1']);
    assert.equal(a.events.at(-1)[2].reason, 'E_STOPPED');
    const b = await granted(t, ['read']);
    b.job('ended', 'holder', undefined, { reason: 'E_REVOKED' });
    await new Promise(setImmediate);
    assert.equal(b.events.at(-1)[2].reason, 'E_REVOKED');
  });
});

function setup() {
  const DB = d1();
  DB.sqlite.exec(`INSERT INTO threads (thread, root_id, tenant, org, team, source, channel_id, path, updated_at)
    VALUES ('a','root','tenant','acme','support','portal','one','fixture','now');
    INSERT INTO agent_tool_options VALUES ('computer','support','image','slicc','Ada','now');
    INSERT INTO agent_tool_switches VALUES ('local_browser','team','support',1,'Ada','now'),
      ('computer','team','support',1,'Ada','now');
    INSERT INTO browser_requests (id, thread, allow, scope_kind, ttl_seconds, reason, status,
      created_at, deadline) VALUES ('r1','a','https://acme.example','origin',600,'fixture',
      'pending','2000-01-01T00:00:00Z','9999-01-01T00:00:00Z');`);
  return {
    DB,
    AGENT_CHANNELS: 'one',
    AGENTS: {},
    LOADER: {},
    IMAGES: {},
    PUBLIC_ORIGIN: origin,
    LEASE_LIMIT: {},
    AGENT_MODEL: 'fixture',
    AGENT_BASE_URL: origin,
    BEDROCK_API_KEY: 'fixture',
  };
}

describe('browser session policy and ingress', () => {
  it('checks the anchor, image, enabled agent, both tools and configuration generation', async () => {
    const env = setup();
    const { sqlite } = env.DB;
    const policy = () => leasePolicy(env, 'a');
    const first = await policy();
    assert.ok(first);
    // A team that chose no image has the default, slicc (a new generation, as any change of
    // the team's options is).
    sqlite.exec("DELETE FROM agent_tool_options WHERE name = 'image'");
    assert.equal(JSON.parse((await policy()).version).image, 'slicc');
    sqlite.exec("INSERT INTO agent_tool_options VALUES ('computer','support','image','slicc','Ada','now')");
    assert.equal(await leasePolicy(env, 'kb:support:'), null);
    assert.equal(await leasePolicy(env, 'missing'), null);
    const me = { id: 1, staff: true };
    const call = (who, may, request = 'r1') => staffLease(env, who, {
      thread: 'a', action: 'enroll', request,
    }, () => may);
    // Only for the thread's open browser request: the agent asks first.
    assert.equal((await call(me, true, 'other')).status, 409);
    assert.equal((await call({ ...me, readonly: true }, true)).status, 403);
    assert.equal((await call({ ...me, staff: false }, true)).status, 403);
    assert.equal((await call(me, false)).status, 404);
    assert.equal((await policy()).assignment, null);
    env.AGENTS = {
      idFromName: (k) => k,
      get: (k) => ({
        __unsafe_ensureInitialized() {},
        staffLease: (op, { version }) => ({ k, op, version }),
      }),
    };
    const res = await call(me, true);
    assert.deepEqual(await res.json(), { k: 'a', op: 1, version: (await policy()).version });
    assert.ok((await policy()).assignment);
    // Each mutation and re-read is ordered: off, back on, still a new generation.
    /* eslint-disable no-await-in-loop */
    for (const [off, on] of [
      ["UPDATE threads SET team='other'", "UPDATE threads SET team='support'"],
      ["UPDATE threads SET logical_thread='other'", 'UPDATE threads SET logical_thread=NULL'],
      ["UPDATE agent_tool_options SET value='base'", "UPDATE agent_tool_options SET value='slicc'"],
      ["INSERT INTO agent_channels VALUES ('one',0,'Ada','now')", 'DELETE FROM agent_channels'],
      ...['computer', 'local_browser'].map((tool) => [
        `INSERT INTO agent_tool_switches VALUES ('${tool}','channel','one',0,'Ada','now')`,
        "DELETE FROM agent_tool_switches WHERE scope='channel'",
      ]),
    ]) {
      const before = await policy();
      sqlite.exec(off);
      assert.equal(await policy(), null, off);
      sqlite.exec(on);
      assert.notEqual((await policy()).version, before.version, on);
    }
    /* eslint-enable no-await-in-loop */
    // Recreating the very same anchor cannot resurrect the tracked assignment or its version.
    const old = await policy();
    sqlite.exec(`DELETE FROM threads WHERE thread='a';
      INSERT INTO threads (thread, root_id, tenant, org, team, source, channel_id, path, updated_at)
      VALUES ('a','root','tenant','acme','support','portal','one','fixture','now')`);
    assert.equal((await policy()).assignment, null);
    assert.equal((await call(me, true)).status, 200);
    assert.notEqual((await policy()).assignment, old.assignment);
    assert.notEqual((await policy()).version, old.version);
  });

  it('rechecks the enrolling operator’s current staff and work rights', async () => {
    const env = { ...setup(), DB: d1() };
    const { sqlite } = env.DB;
    sqlite.exec(await readFile('scripts/lease-fixture/seed.sql', 'utf8'));
    assert.ok(await leasePolicy(env, 'dev:a', 1));
    assert.ok(await leasePolicy(env, 'dev:b', 1));
    sqlite.exec('UPDATE people SET staff=0 WHERE id=1');
    assert.equal(await leasePolicy(env, 'dev:a', 1), null);
    sqlite.exec('UPDATE people SET staff=1 WHERE id=1; DELETE FROM team_members WHERE person=1');
    assert.equal(await leasePolicy(env, 'dev:a', 1), null);
    assert.ok(await leasePolicy(env, 'dev:a')); // still eligible for another operator
  });

  it('retains only the current assignment’s opaque identity and fences a stale loader', async () => {
    const records = new Map();
    const kv = { get: (k) => records.get(k), put: (k, v) => records.set(k, v) };
    const host = { ...kv, transaction: (f) => f(kv) };
    let live = true;
    const old = identityStorage(host, 'first', () => live);
    await old.transaction((tx) => tx.put('identity', 'first identity'));
    assert.equal(await identityStorage(host, 'first', () => true).get('identity'), 'first identity');
    live = false;
    const next = identityStorage(host, 'new assignment', () => true);
    assert.equal(await next.get('identity'), undefined);
    await next.transaction((tx) => tx.put('identity', 'replacement'));
    assert.throws(() => old.transaction((tx) => tx.put('identity', 'late')));
    assert.equal(await next.get('identity'), 'replacement');
    assert.equal(records.size, 1);
  });

  it('routes only the exact upgrade, without cookies or SDK headers; limits before dispatch', async () => {
    let forwarded;
    const env = {
      PUBLIC_ORIGIN: origin,
      LEASE_LIMIT: { limit: async () => ({ success: true }) },
      AGENTS: {
        idFromString: (s) => {
          assert.equal(s, id);
          return id;
        },
        get: () => ({
          fetch: (r) => {
            forwarded = r;
            return new Response();
          },
        }),
      },
    };
    const url = `${origin}/lease/${id}/${crypto.randomUUID()}`;
    for (const bad of [req(`${url}?x`), req(`${url}/`), req(url.replace('inbox.', 'other.')),
      req(url, { method: 'POST' }), new Request(url), req(`${origin}/api/agent/lease`)]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await leaseUpgrade(bad, env)).status, 403);
    }
    assert.equal(forwarded, undefined);
    const good = req(url);
    good.headers.set('cookie', 'fixture');
    good.headers.set('x-agents-lifecycle-props', 'fixture');
    assert.equal((await leaseUpgrade(good, env)).status, 200);
    assert.equal(forwarded.url, url);
    const child = `${url}/job/${'A'.repeat(24)}`;
    assert.equal((await leaseUpgrade(req(child), env)).status, 200);
    assert.equal(forwarded.url, child);
    assert.deepEqual([...forwarded.headers.keys()].sort(), ['sec-websocket-protocol', 'slicc-lease-certificate', 'upgrade']);
    env.LEASE_LIMIT.limit = () => ({ success: false });
    assert.equal((await leaseUpgrade(good, env)).status, 429);
  });
});
