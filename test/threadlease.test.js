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
import { describe, it } from 'node:test';
import { leasePolicy } from '../src/agent/leasepolicy.js';
import { staffLease } from '../src/agent/stub.js';
import { ThreadLease } from '../src/agent/threadlease.js';
import { leaseUpgrade } from '../src/leaseroute.js';
import { d1 } from './d1.js';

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

/** Adapter at the requester's public host API, not a second wire protocol or native approval.
 * The broker fixture supplies synthetic decisions, time and text. Exercise both host gates.
 */
function fixture(t) {
  let now = 1000000;
  let policy = { version: 'initial', expires: Infinity };
  let job;
  let opts;
  const { signal } = new AbortController();
  const lease = new ThreadLease({
    origin,
    id,
    clock: () => now,
    image: () => 'slicc',
    policy: async () => policy,
    create: (options) => {
      opts = options;
      job = null;
      assert.equal(opts.guestPair, false);
      assert.equal(opts.once, true);
      return {
        job: () => job,
        pair: (fingerprint, jkt) => ({ ok: fingerprint === pin && jkt === job.jkt }),
        facades: { link: { hook: () => 'connected' } },
        fetchBroker: () => Response.json({ fixture: true }),
        close: () => { job = null; },
      };
    },
  });
  t.after(() => lease.retire());
  let session;
  const f = {
    lease,
    get opts() { return opts; },
    get job() { return job; },
    get now() { return now; },
    get session() { return session; },
    tick: (ms) => { now += ms; },
    setPolicy: (p) => { policy = p; },
    check: (stage = 'request') => opts.check(stamp, { stage, op: 'snapshot', signal }),
    async enroll() {
      ({ session } = await lease.enroll(operator, policy?.version));
      assert.ok(session);
    },
    async start(seconds = 600) {
      if (job) {
        return 'E_BUSY';
      }
      if (!await f.check()) {
        return 'E_DENIED';
      }
      job = {
        phase: 'pending',
        ttlSeconds: seconds,
        jkt: crypto.randomUUID(),
        handle: crypto.randomUUID(),
        scope: { kind: 'origin', url: site },
      };
      opts.onJob(job);
      return job.handle;
    },
    pair: () => lease.control(operator, {
      session, action: 'pair', jkt: job.jkt, fingerprint: pin,
    }),
    approve() {
      job = {
        ...job, phase: 'active', grant: crypto.randomUUID(), expires: now + job.ttlSeconds * 1000,
      };
      opts.onJob(job);
    },
    async read(handle, url = site) {
      if (!await f.check() || !job || job.handle !== handle) {
        return 'E_DENIED';
      }
      if (job.phase !== 'active') {
        return 'E_PENDING';
      }
      if (new URL(url).origin !== job.scope.url) {
        return 'E_SCOPE';
      }
      return await f.check('result') ? 'Fixture page text' : 'E_DENIED';
    },
    end: (reason) => opts.onJob({ phase: 'ended', reason }),
  };
  return f;
}

describe('one native browser session per eligible thread', () => {
  it('keeps A pending until approval, fixed at ten minutes even across B stopping and two reads', async (t) => {
    const a = fixture(t);
    const b = fixture(t);
    await a.enroll();
    const handle = await a.start();
    assert.equal(await a.read(handle), 'E_PENDING');
    const review = await a.pair();
    assert.deepEqual(review.scope, { kind: 'origin', url: site });
    assert.equal(review.ttlSeconds, 600);
    assert.equal(review.handle, undefined);
    a.tick(30000);
    a.approve();
    const { grant, expires } = a.job;
    assert.equal(expires, a.now + 600000);
    await b.enroll();
    assert.deepEqual(
      await b.lease.control(operator, { session: b.session, action: 'status' }),
      { session: b.session, phase: 'enrolled' },
    );
    assert.equal(await b.read(handle), 'E_DENIED');
    const other = await b.start();
    assert.notEqual(other, handle);
    assert.notEqual(a.job.jkt, b.job.jkt);
    assert.equal(await b.read(other), 'E_PENDING');
    b.end('E_REVOKED');
    assert.equal(await a.read(handle), 'Fixture page text');
    a.tick(90000);
    assert.equal(await a.read(handle), 'Fixture page text');
    assert.equal(await a.start(1200), 'E_BUSY');
    assert.equal(a.job.expires, expires);
    assert.equal(a.job.grant, grant);
    assert.equal(await a.read(handle, 'https://elsewhere.example'), 'E_SCOPE');
    a.end('E_REVOKED');
    assert.equal(await a.read(handle), 'E_DENIED');
    await a.enroll();
    assert.equal(await a.read(await a.start()), 'E_PENDING');
    assert.equal(await a.read(handle), 'E_DENIED');
  });

  it('rejects wrong operator/session/holder/pin; never accepts guest pairing or restores after denial', async (t) => {
    const a = fixture(t);
    await a.enroll();
    const h = await a.start();
    const args = {
      action: 'pair', session: a.session, jkt: a.job.jkt, fingerprint: pin,
    };
    assert.equal((await a.lease.control(2, args)).status, 404);
    assert.equal((await a.lease.control(operator, { ...args, session: 'old' })).status, 404);
    assert.equal((await a.lease.control(operator, { ...args, jkt: 'wrong' })).status, 409);
    assert.equal((await a.lease.control(operator, { ...args, fingerprint: 'ba'.repeat(32) })).status, 409);
    assert.equal((await a.lease.upgrade(req(a.opts.endpoint))).status, 403);
    assert.throws(() => a.lease.open({ ...stamp, uid: 7 }), /EACCES/);
    assert.equal(a.opts.authorize({ ...stamp, users: 'report' }), false);
    await a.pair();
    assert.equal((await a.lease.upgrade(req(`${a.opts.endpoint}/other`))).status, 403);
    assert.equal((await a.lease.upgrade(req(a.opts.endpoint))).status, 200);
    a.end('E_DENIED');
    assert.equal(await a.read(h), 'E_DENIED');
    assert.equal((await a.lease.upgrade(req(a.opts.endpoint))).status, 403);
  });

  it('checks expiry on access, not only in a timer; never slides the deadline', async (t) => {
    const a = fixture(t);
    await a.enroll();
    const handle = await a.start(4);
    await a.pair();
    a.approve();
    a.tick(3999);
    assert.equal(await a.read(handle), 'Fixture page text');
    a.tick(1);
    assert.equal(await a.read(handle), 'E_DENIED');
    assert.equal(a.lease.current, undefined);
  });

  it('returns the actual session to its operator reopening the dialog, in each phase', async (t) => {
    const a = fixture(t);
    await a.enroll();
    const status = () => a.lease.control(operator, { action: 'status' });
    assert.deepEqual(await status(), { session: a.session, phase: 'enrolled' });
    await a.start();
    assert.equal((await status()).session, a.session);
    await a.pair();
    a.approve();
    assert.equal((await status()).session, a.session);
    assert.deepEqual(await a.lease.control(2, { action: 'status' }), { phase: 'none' });
  });

  it('does not let a late policy read release text, or retire the next enrollment', async (t) => {
    const a = fixture(t);
    await a.enroll();
    const { policy } = a.lease;
    const pending = Promise.withResolvers();
    a.lease.policy = () => pending.promise;
    const result = a.check('result');
    a.lease.retire();
    a.lease.policy = policy;
    await a.enroll();
    pending.resolve({ version: 'initial' });
    assert.equal(await result, false);
    assert.equal(a.lease.current.session, a.session);
    a.setPolicy(null);
    assert.equal(await a.check('result'), false);
    assert.equal(a.lease.current, undefined);
  });
});

function setup() {
  const DB = d1();
  DB.sqlite.exec(`INSERT INTO threads (thread, root_id, tenant, org, team, source, channel_id, path, updated_at)
    VALUES ('a','root','tenant','acme','support','portal','one','fixture','now');
    INSERT INTO agent_tool_options VALUES ('computer','support','image','slicc','Ada','now');
    INSERT INTO agent_tool_switches VALUES ('local_browser','team','support',1,'Ada','now'),
      ('computer','team','support',1,'Ada','now');`);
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
    assert.equal(await leasePolicy(env, 'kb:support:'), null);
    assert.equal(await leasePolicy(env, 'missing'), null);
    const me = { id: 1, staff: true };
    const call = (who, may) => staffLease(env, who, { thread: 'a', action: 'enroll' }, () => may);
    assert.equal((await call({ ...me, readonly: true }, true)).status, 403);
    assert.equal((await call({ ...me, staff: false }, true)).status, 403);
    assert.equal((await call(me, false)).status, 404);
    assert.equal((await policy()).tracked, false);
    env.AGENTS = {
      idFromName: (k) => k,
      get: (k) => ({
        __unsafe_ensureInitialized() {},
        staffLease: (op, { version }) => ({ k, op, version }),
      }),
    };
    const res = await call(me, true);
    assert.deepEqual(await res.json(), { k: 'a', op: 1, version: (await policy()).version });
    assert.equal((await policy()).tracked, true);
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
    // Deleting the thread cannot leave a reusable assignment token or an orphan record.
    sqlite.exec("DELETE FROM threads WHERE thread='a'");
    assert.deepEqual(env.DB.rows("SELECT target FROM lease_policy_versions WHERE scope='thread'"), []);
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
    assert.deepEqual([...forwarded.headers.keys()].sort(), ['sec-websocket-protocol', 'slicc-lease-certificate', 'upgrade']);
    env.LEASE_LIMIT.limit = () => ({ success: false });
    assert.equal((await leaseUpgrade(good, env)).status, 429);
  });
});
