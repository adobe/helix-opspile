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

/** Emit host notifications only. No synthetic authorization, handle checks, scope checks
 * or page text: those assertions run against the published requester in the workerd test.
 */
function fixture(t) {
  let now = 1000000;
  let opts;
  let job;
  const policy = { assignment: 'assigned', version: 'initial', expires: Infinity };
  const lease = new ThreadLease({
    origin,
    id,
    clock: () => now,
    image: () => 'slicc',
    policy: async (op) => (op === operator ? policy : null),
    create: (options) => {
      opts = options;
      job = null;
      assert.equal(opts.guestPair, false);
      assert.equal(opts.once, true);
      return {
        job: () => job,
        pair: () => ({ ok: true }),
        facades: { link: { hook: () => 'fixture link' } },
        fetchBroker: () => new Response(),
        close: () => { job = null; },
      };
    },
  });
  t.after(() => lease.retire());
  return {
    lease,
    get opts() { return opts; },
    tick(ms) { now += ms; },
    enroll: () => lease.enroll(operator, policy.version),
    status: () => lease.control(operator, { action: 'status' }),
    check: () => opts.check(stamp, { stage: 'result', signal: AbortSignal.timeout(5000) }),
    notify(phase) {
      job = {
        phase, jkt: 'holder', scope: { url: site }, expires: now + 600000,
      };
      opts.onJob(job);
    },
  };
}

describe('one native browser session per eligible thread', () => {
  it('pairs only its own operator, session and pending holder and routes only its endpoint', async (t) => {
    const a = fixture(t);
    const b = fixture(t);
    const { session } = await a.enroll();
    const other = await b.enroll();
    assert.notEqual(session, other.session);
    a.notify('pending');
    const pair = {
      action: 'pair', session, jkt: 'holder', fingerprint: pin,
    };
    assert.equal((await a.lease.control(2, pair)).status, 404);
    assert.equal((await b.lease.control(operator, pair)).status, 404);
    assert.equal((await a.lease.control(operator, { ...pair, jkt: 'wrong' })).status, 409);
    assert.equal((await a.lease.control(operator, { ...pair, fingerprint: 'bad' })).status, 409);
    assert.equal((await a.lease.upgrade(req(a.opts.endpoint))).status, 403);
    assert.ok((await a.lease.control(operator, pair)).paired);
    assert.equal((await a.lease.upgrade(req(b.opts.endpoint))).status, 403);
    assert.equal((await a.lease.upgrade(req(a.opts.endpoint))).status, 200);
    b.lease.retire();
    assert.equal((await a.status()).session, session);
    assert.throws(() => a.lease.open({ ...stamp, uid: 7 }), /EACCES/);
    assert.equal(a.opts.authorize({ ...stamp, users: 'report' }), false);
  });

  it('keeps the supplied native deadline fixed and never trusts a second active notification', async (t) => {
    const a = fixture(t);
    const { session } = await a.enroll();
    assert.deepEqual(await a.status(), { phase: 'enrolled', session });
    a.notify('pending');
    assert.equal((await a.status()).session, session);
    a.notify('active');
    a.tick(599999);
    assert.equal((await a.status()).session, session);
    assert.equal(await a.check(), true);
    a.tick(1);
    assert.equal(await a.check(), false);
    assert.deepEqual(await a.status(), { phase: 'none' });
    assert.notEqual((await a.enroll()).session, session);
    a.notify('active');
    a.notify('active');
    assert.equal(await a.check(), false);
  });

  it('does not release text, retire a successor, or complete a stale enrollment across an await', async (t) => {
    const a = fixture(t);
    await a.enroll();
    a.notify('active');
    const { policy } = a.lease;
    const delay = Promise.withResolvers();
    a.lease.policy = () => delay.promise;
    const result = a.check();
    a.lease.retire();
    const stale = a.enroll();
    a.lease.retire();
    a.lease.policy = policy;
    const next = await a.enroll();
    delay.resolve(await policy(operator));
    assert.equal(await result, false);
    assert.equal((await stale).status, 403);
    assert.equal((await a.status()).session, next.session);
    a.lease.policy = async () => null;
    assert.equal(await a.check(), false);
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
