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
import { api } from '../src/api.js';
import { IN_HAND } from '../src/experts.js';
import { memberSql, signalsOf } from '../src/hand.js';
import { d1 } from './d1.js';
import { fakeBucket } from './fakes.js';

// Made-up people, teams, channels and customers only.
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['helix'],
};
const BEA = {
  id: 2, email: 'bea@staff.example', name: 'Bea', staff: 1, teams: ['helix'],
};
const SOLO = {
  id: 3, email: 'solo@staff.example', name: 'Solo', staff: 1, teams: [],
};
const asMe = (p) => ({ ...p, teams: p.teams.map((slug) => ({ slug, role: 'member' })) });

const NOW = Date.now();
const ago = (days) => new Date(NOW - days * 24 * 3600 * 1000).toISOString();
const key = (channel, root) => `slack:E1:${channel}:${root}`;

function env() {
  const DB = d1({
    teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix' }],
    people: [ADA, BEA, SOLO],
  });
  DB.sqlite.exec(`INSERT INTO orgs (slug, name, type, updated_at) VALUES
      ('acme', 'Acme Co', 'customer', '${ago(1)}');
    INSERT INTO identities (source, tenant, user_id, kind, name, email, person, fetched_at, staff)
      VALUES ('slack', 'E1', 'UB', 'person', 'Bea', 'bea@staff.example', 2, '${ago(1)}', 1);`);
  return {
    DB, CHANNELS: fakeBucket(), STAFF_DOMAINS: 'staff.example',
  };
}

/** A thread of a customer's, waiting on us by default, showing `tech`. */
function add(e, root, {
  channel = 'C1', org = 'acme', kind = 'channel', source = 'slack', last = 1, staff = 0,
  group = null, imported = 0, tech = 'xw', lastStaff = 0, team = 'helix',
} = {}) {
  const k = source === 'slack' ? key(channel, root) : `${source}:E1:${channel}:${root}`;
  e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      kind, channel_name, title, path, root_at, last_at, any_at, messages, updated_at,
      logical_thread, last_staff, imported)
    VALUES (?, ?, 'E1', ?, ?, ?, ?, ?, 'help', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
    .run(
      k,
      source,
      channel,
      root,
      org,
      team,
      kind,
      `about ${root}`,
      `p/${root}/`,
      ago(last),
      ago(last),
      ago(last),
      ago(last),
      group,
      lastStaff,
      imported,
    );
  const msg = (id, who, isStaff) => e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant,
      channel_id, id, thread, at, staff, counted, author_key) VALUES (?, 'E1', ?, ?, ?, ?, ?, 1, ?)`)
    .run(source, channel, id, k, ago(last), isStaff, who);
  msg(root, 'slack:E1:U9', 0);
  for (let i = 0; i < staff; i += 1) {
    msg(`${root}-s${i}`, 'slack:E1:UB', 1);
  }
  if (tech) {
    e.DB.sqlite.prepare('INSERT INTO thread_tech (thread, tech, p) VALUES (?, ?, 1)').run(k, tech);
  }
  return k;
}

const follow = (e, person, tech = 'xw') => e.DB.sqlite
  .prepare('INSERT OR IGNORE INTO person_follows (person, tech, added_at) VALUES (?, ?, ?)')
  .run(person, tech, ago(5));
const followBy = (e, person, kind, target) => e.DB.sqlite.prepare(`INSERT INTO person_follows_by
  (person, kind, target, added_at) VALUES (?, ?, ?, ?)`).run(person, kind, target, ago(5));
const react = (e, thread, emoji, user = 'UB', at = ago(0.1)) => e.DB.sqlite.prepare(`INSERT INTO
  reactions (message, thread, emoji, user_key, at) VALUES (?, ?, ?, ?, ?)`)
  .run(`${thread}#${emoji}${user}`, thread, emoji, `slack:E1:${user}`, at);

async function call(e, me, method, path, body) {
  const url = new URL(`https://opspile.example${path}`);
  const request = new Request(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  const res = await api(request, e, url, { viewer: me });
  return { status: res.status, body: await res.json() };
}
const hand = async (e, me = asMe(ADA)) => {
  const res = await call(e, me, 'GET', '/api/inbox?view=hand');
  assert.equal(res.status, 200);
  return res.body;
};
const keys = async (e, me) => (await hand(e, me)).threads.map((t) => t.thread);
const dismiss = (e, me, thread, method = 'POST') => call(e, me, method, '/api/hand/dismiss', { thread });

describe('needs a hand', () => {
  it('lists what waits on us in what the viewer follows, with the staff count', async () => {
    const e = env();
    follow(e, 1);
    const a = add(e, '1.1', { last: 1, staff: 1 });
    const b = add(e, '2.1', { last: 2 });
    const res = await hand(e);
    assert.deepEqual(res.threads.map((t) => t.thread), [a, b]);
    assert.equal(res.threads[0].waiting_on, 'us');
    assert.equal(res.threads[0].hand.staff, 1);
    assert.equal(res.threads[1].hand.staff, 0);
    assert.equal(res.me.id, 1);
  });

  it('needs a follow: a channel the viewer posted in is not enough', async () => {
    const e = env();
    const k = add(e, '1.1');
    e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff,
      counted, person, author_key) VALUES ('slack', 'E1', 'C1', '9.9', ?, ?, 1, 1, 1, 'slack:E1:UA')`)
      .run(k, ago(5));
    // In their personal inbox (they posted there), but no follow.
    const inbox = await call(e, asMe(ADA), 'GET', '/api/inbox?view=personal');
    assert.deepEqual(inbox.body.threads.map((t) => t.thread), [k]);
    assert.deepEqual(await keys(e), []);
    follow(e, 1);
    assert.deepEqual(await keys(e), [k]);
  });

  it('leaves out what does not wait on us, is resolved, imported, an alert or on Discord', async () => {
    const e = env();
    follow(e, 1);
    const ok = add(e, '1.1');
    add(e, '2.1', { lastStaff: 1 });
    const done = add(e, '3.1');
    e.DB.sqlite.prepare(`INSERT INTO reactions (message, thread, emoji, user_key, at)
      VALUES (?, ?, 'white_check_mark', 'slack:E1:UB', ?)`)
      .run('slack:E1:C1:3.1', done, ago(0.2));
    add(e, '4.1', { imported: 1 });
    add(e, '5.1', { kind: 'alert' });
    add(e, '6.1', { source: 'discord', channel: 'D1' });
    const customer = add(e, '7.1');
    e.DB.sqlite.prepare(`INSERT INTO labels (thread, labeled_through, model, labeled_at, next_actor)
      VALUES (?, ?, 't', ?, 'customer')`).run(customer, ago(0), ago(0));
    assert.deepEqual(await keys(e), [ok]);
  });

  it('leaves out entries older than 14 days', async () => {
    const e = env();
    follow(e, 1);
    const k = add(e, '1.1', { last: 13 });
    add(e, '2.1', { last: 15 });
    assert.deepEqual(await keys(e), [k]);
  });

  it('leaves out an entry in hand, unless a colleague asked for help with 🛟', async () => {
    const e = env();
    follow(e, 1);
    add(e, '1.1', { staff: IN_HAND - 1 });
    const busy = add(e, '2.1', { staff: IN_HAND });
    const helped = add(e, '3.1', { staff: IN_HAND + 1 });
    assert.equal((await keys(e)).includes(busy), false);
    react(e, helped, 'ring_buoy');
    const res = await hand(e);
    assert.deepEqual(res.threads.map((t) => t.thread).sort(), [key('C1', '1.1'), helped].sort());
    assert.equal(res.threads.find((t) => t.thread === helped).hand.staff, IN_HAND + 1);
    // Their own 🛟 is not a colleague's.
    const own = add(e, '4.1', { staff: IN_HAND });
    react(e, own, '🛟', 'UA');
    e.DB.sqlite.exec(`INSERT INTO identities (source, tenant, user_id, kind, name, person,
      fetched_at, staff) VALUES ('slack', 'E1', 'UA', 'person', 'Ada', 1, '${ago(1)}', 1)`);
    assert.equal((await keys(e)).includes(own), false);
  });

  it('counts the staff messages of every member of an entry', async () => {
    const e = env();
    follow(e, 1);
    const root = add(e, '1.1', { staff: 2, last: 3 });
    add(e, '2.1', { staff: 1, last: 1, group: root });
    const res = await hand(e);
    assert.deepEqual(res.threads.map((t) => t.thread), []);
    assert.equal(IN_HAND, 3);
    const other = add(e, '3.1', { staff: 1, last: 3 });
    add(e, '4.1', { staff: 1, last: 1, group: other });
    const list = (await hand(e)).threads;
    assert.deepEqual(list.map((t) => [t.thread, t.hand.staff]), [[other, 2]]);
  });

  it('leaves out an entry a colleague put 👀 on since the customer wrote, not their own', async () => {
    const e = env();
    follow(e, 1);
    const early = add(e, '1.1', { last: 1 });
    const late = add(e, '2.1', { last: 1 });
    const mine = add(e, '3.1', { last: 1 });
    react(e, early, 'eyes', 'UB', ago(2));
    react(e, late, 'eyes', 'UB', ago(0.5));
    e.DB.sqlite.exec(`INSERT INTO identities (source, tenant, user_id, kind, name, person,
      fetched_at, staff) VALUES ('slack', 'E1', 'UA', 'person', 'Ada', 1, '${ago(1)}', 1)`);
    react(e, mine, '👀', 'UA', ago(0.5));
    assert.deepEqual((await keys(e)).sort(), [early, mine].sort());
  });

  it('reads the reactions of every member, also those the inbox leaves out', async () => {
    const e = env();
    follow(e, 1);
    // Root plus seven members: the inbox loads the root and the latest five only.
    const entry = (root, days) => {
      const k = add(e, root, { last: 9, staff: days });
      const old = [];
      for (let i = 1; i <= 7; i += 1) {
        old.push(add(e, `${root}-m${i}`, { last: 9 - i, group: k, staff: 0 }));
      }
      return { k, old };
    };
    const seen = entry('1.1', 0);
    react(e, seen.old[0], 'eyes', 'UB', ago(0.5));
    const buoy = entry('2.1', 0);
    // Staff messages on the root's own thread and on an omitted member: three in all.
    [1, 2, 3].forEach((n) => e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id,
      id, thread, at, staff, counted, author_key) VALUES ('slack', 'E1', 'C1', ?, ?, ?, 1, 1,
      'slack:E1:UB')`).run(`b${n}`, buoy.old[0], ago(8)));
    const plain = await keys(e);
    assert.equal(plain.includes(seen.k), false);
    assert.equal(plain.includes(buoy.k), false);
    react(e, buoy.old[1], 'ring_buoy');
    const res = await keys(e);
    assert.equal(res.includes(buoy.k), true);
    assert.equal(res.includes(seen.k), false);
  });

  it('says which follows matched', async () => {
    const e = env();
    follow(e, 1);
    followBy(e, 1, 'org', 'acme');
    followBy(e, 1, 'area', 'perf');
    followBy(e, 1, 'account', 'slack:E1:U9');
    followBy(e, 1, 'org', 'other');
    const k = add(e, '1.1');
    const lone = add(e, '2.1', { org: 'globex', tech: null });
    e.DB.sqlite.exec(`INSERT INTO thread_areas (thread, area, p) VALUES ('${k}', 'perf', 1)`);
    followBy(e, 1, 'thread', lone);
    const res = await hand(e);
    const reasons = (t) => res.threads.find((x) => x.thread === t).hand.reasons
      .map((r) => `${r.kind}:${r.target}=${r.name}`).sort();
    assert.deepEqual(reasons(k), [
      'account:slack:E1:U9=slack:E1:U9', 'area:perf=perf', 'org:acme=Acme Co', 'tech:xw=Experience Workspace',
    ]);
    assert.deepEqual(reasons(lone), ['account:slack:E1:U9=slack:E1:U9', `thread:${lone}=about 2.1`]);
  });

  it('shows another person their own follows, and not what only the viewer follows', async () => {
    const e = env();
    follow(e, 1);
    const k = add(e, '1.1');
    assert.deepEqual(await keys(e, asMe(BEA)), []);
    follow(e, 2);
    assert.deepEqual(await keys(e, asMe(BEA)), [k]);
    assert.deepEqual(await keys(e, asMe(SOLO)), []);
  });

  it('leaves out the portal where the viewer may not post, and keeps it where they may', async () => {
    const e = { ...env(), PORTAL: {} };
    follow(e, 1);
    const k = add(e, '1.1', { source: 'portal', channel: 'P1', team: 'ew' });
    assert.deepEqual(await keys(e), []);
    e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff,
      counted, person, author_key) VALUES ('portal', 'E1', 'P1', '9.9', ?, ?, 1, 1, 1, 'portal:E1:UA')`)
      .run(k, ago(5));
    assert.deepEqual(await keys(e), [k]);
  });

  it('leaves out the portal where it is not bound, and says how a bound one is sent', async () => {
    const e = env();
    follow(e, 1);
    const k = add(e, '1.1', { source: 'portal', channel: 'P1', team: 'helix' });
    assert.deepEqual(await keys(e), []);
    e.PORTAL = {};
    const [t] = (await hand(e)).threads;
    assert.equal(t.thread, k);
    assert.equal(t.hand.send, 'portal');
    assert.equal(t.hand.connect, undefined);
  });

  it('says to connect the account where the viewer has none for Slack', async () => {
    const e = env();
    follow(e, 1);
    add(e, '1.1');
    const [before] = (await hand(e)).threads;
    assert.equal(before.hand.send, 'person');
    assert.equal(before.hand.connect, true);
    e.DB.sqlite.prepare(`INSERT INTO user_tokens (person, platform, user_id, access_token, updated_at)
      VALUES (1, 'slack', 'UA', 'x', ?)`).run(ago(1));
    const [after] = (await hand(e)).threads;
    assert.equal(after.hand.send, 'person');
    assert.equal(after.hand.connect, undefined);
  });

  it('reads as the person looked at, read-only, under view as', async () => {
    const e = env();
    follow(e, 2);
    const k = add(e, '1.1');
    const url = new URL('https://opspile.example/api/inbox?view=hand&as=2');
    const res = await api(new Request(url), e, url, { viewer: { ...asMe(BEA), readonly: true } });
    assert.deepEqual((await res.json()).threads.map((t) => t.thread), [k]);
    // Their dismissals are theirs: the admin looking as them cannot write.
    const w = await call(e, { ...asMe(BEA), readonly: true }, 'POST', '/api/hand/dismiss', { thread: k });
    assert.equal(w.status, 403);
    const del = await call(e, { ...asMe(BEA), readonly: true }, 'DELETE', '/api/hand/dismiss', { thread: k });
    assert.equal(del.status, 403);
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM hand_dismissals').get().n, 0);
  });
});

describe('dismissing needs a hand', () => {
  it('hides the entry, idempotently, and the undo brings it back', async () => {
    const e = env();
    follow(e, 1);
    const k = add(e, '1.1');
    const other = add(e, '2.1');
    assert.equal((await dismiss(e, asMe(ADA), k)).status, 200);
    assert.equal((await dismiss(e, asMe(ADA), k)).status, 200);
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM hand_dismissals').get().n, 1);
    assert.deepEqual(await keys(e), [other]);
    assert.equal((await dismiss(e, asMe(ADA), k, 'DELETE')).status, 200);
    assert.equal((await dismiss(e, asMe(ADA), k, 'DELETE')).status, 200);
    assert.deepEqual((await keys(e)).sort(), [k, other].sort());
    assert.equal((await call(e, asMe(ADA), 'POST', '/api/hand/dismiss', {})).status, 400);
    assert.equal((await call(e, asMe(ADA), 'GET', '/api/hand/dismiss')).status, 405);
  });

  it('stays dismissed when the entry is folded into another, and for a split-out member', async () => {
    const e = env();
    follow(e, 1);
    const g = add(e, '1.1', { last: 3 });
    const m = add(e, '2.1', { last: 2 });
    const solo = add(e, '3.1', { last: 1 });
    await dismiss(e, asMe(ADA), solo);
    // Folded into another entry: the group is dismissed with it.
    e.DB.sqlite.prepare('UPDATE threads SET logical_thread = ? WHERE thread = ?').run(g, solo);
    assert.deepEqual(await keys(e), [m]);
    // Split out again, it is still the dismissed key.
    e.DB.sqlite.prepare('UPDATE threads SET logical_thread = NULL WHERE thread = ?').run(solo);
    assert.equal((await keys(e)).includes(solo), false);
    assert.equal((await keys(e)).includes(g), true);
    // A group dismissed by its key; a member that was not that key comes back when split out.
    e.DB.sqlite.prepare('UPDATE threads SET logical_thread = ? WHERE thread = ?').run(g, m);
    await dismiss(e, asMe(ADA), m);
    assert.equal((await keys(e)).includes(g), false);
    await dismiss(e, asMe(ADA), m, 'DELETE');
    await dismiss(e, asMe(ADA), g);
    e.DB.sqlite.prepare('UPDATE threads SET logical_thread = NULL WHERE thread = ?').run(m);
    assert.deepEqual(await keys(e), [m]);
  });

  it('keys the dismissal by the entry, whichever member is given', async () => {
    const e = env();
    follow(e, 1);
    const g = add(e, '1.1', { last: 3 });
    const m = add(e, '2.1', { last: 1, group: g });
    const res = await dismiss(e, asMe(ADA), m);
    assert.equal(res.body.thread, g);
    assert.deepEqual(e.DB.rows('SELECT person, thread FROM hand_dismissals'), [{ person: 1, thread: g }]);
    assert.deepEqual(await keys(e), []);
    await dismiss(e, asMe(ADA), m, 'DELETE');
    assert.deepEqual(await keys(e), [g]);
  });

  it('is the person\'s own: another person\'s dismissal does not hide it', async () => {
    const e = env();
    follow(e, 1);
    follow(e, 2);
    const k = add(e, '1.1');
    await dismiss(e, asMe(BEA), k);
    assert.deepEqual(await keys(e, asMe(ADA)), [k]);
    assert.deepEqual(await keys(e, asMe(BEA)), []);
    // Their undo does not touch Bea's.
    await dismiss(e, asMe(ADA), k, 'DELETE');
    assert.deepEqual(await keys(e, asMe(BEA)), []);
  });

  it('refuses an entry the viewer may not work, and an unknown one, alike', async () => {
    const e = env();
    const k = add(e, '1.1');
    const solo = await dismiss(e, asMe(SOLO), k);
    assert.equal(solo.status, 404);
    assert.equal((await dismiss(e, asMe(SOLO), 'slack:E1:C1:nope')).status, 404);
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM hand_dismissals').get().n, 0);
    // A follow of a product it shows lets them work it.
    follow(e, 3);
    assert.equal((await dismiss(e, asMe(SOLO), k)).status, 200);
  });

  it('does not tell an unauthorized undo the entry of a member key', async () => {
    const e = env();
    const root = add(e, '1.1');
    const member = add(e, '1.2', { group: root });
    const res = await dismiss(e, asMe(SOLO), member, 'DELETE');
    assert.equal(res.status, 404);
    assert.equal(JSON.stringify(res.body).includes(root), false);
    assert.deepEqual(res.body, (await dismiss(e, asMe(SOLO), 'slack:E1:C1:nope', 'DELETE')).body);
  });

  it('refuses a dismissal made while viewing as someone', async () => {
    const e = env();
    follow(e, 1);
    const k = add(e, '1.1');
    const res = await dismiss(e, { ...asMe(ADA), readonly: true, viewer: { id: 4 } }, k);
    assert.equal(res.status, 403);
    assert.deepEqual(await keys(e), [k]);
  });
});

describe('signalsOf', () => {
  it('reads a colleague\'s 👀 since the customer wrote, and their 🛟', () => {
    const t = {
      last_staff: 0,
      last_at: '2026-01-02T00:00:00Z',
      signals: [
        {
          signal: 'seen', person: 2, staff: true, at: '2026-01-01T00:00:00Z',
        },
        {
          signal: 'help', person: 2, staff: false, at: '2026-01-03T00:00:00Z',
        },
      ],
    };
    assert.deepEqual(signalsOf(t, 1), { others: false, help: false });
    assert.equal(signalsOf({ ...t, last_staff: 1 }, 1).others, true);
    assert.equal(signalsOf({ ...t, last_staff: 1 }, 2).others, false);
  });
});

describe('member query plan', () => {
  it('starts from the requested keys by index, not a scan of threads', () => {
    const { DB } = env();
    const plan = DB.sqlite.prepare(`EXPLAIN QUERY PLAN ${memberSql}`).all()
      .map((r) => r.detail).join('\n');
    assert.doesNotMatch(plan, /SCAN t\b/);
    assert.match(plan, /SEARCH t USING .*INDEX/);
  });
});
