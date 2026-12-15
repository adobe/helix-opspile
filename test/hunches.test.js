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
import { beforeEach, describe, it } from 'node:test';
import {
  ALERT_QUESTION, alertGroups, anchorOf, burstFacts, centred, cluster, decideHunch, dismissMember,
  GROUP_QUESTION, getHunch, HUNCH_P, independentScopes, lease, listHunches, MEMBER_QUESTION,
  sweepHunches, workableThreads,
} from '../src/hunches.js';
import { api } from '../src/api.js';
import { forgetHubs } from '../src/threadlinks.js';
import { threadVectorId } from '../src/vectors.js';
import { d1 } from './d1.js';
import { fakeBucket } from './fakes.js';

// Made-up customers, vendors, channels and problems only.
const DAY = 86400 * 1000;
const NOW = new Date(Date.UTC(2026, 11, 10, 12));
const ago = (days) => new Date(NOW.getTime() - days * DAY).toISOString();

/** Four customers' incidents alike, a vendor's case alike, two other things. */
const THREADS = [
  ['slack:E1:CA:1.1', 'acme', 'customer', [1, 0.1, 0, 0, 0], 2, 'Publishing hangs'],
  ['slack:E1:CB:1.2', 'globex', 'customer', [1, 0, 0.1, 0, 0], 1.5, 'Preview times out'],
  ['slack:E1:CC:1.3', 'initech', 'customer', [1, 0.05, 0.05, 0, 0], 1, 'Config request slow'],
  ['slack:E1:CD:1.4', 'hooli', 'customer', [0.95, 0.1, 0.1, 0, 0], 0.5, 'Admin API does not answer'],
  ['slack:E1:CV:1.5', 'vendo', 'vendor', [1, 0.08, 0.02, 0, 0], 0.4, 'Requests hang from one region'],
  ['slack:E1:CE:1.6', 'umbrella', 'customer', [0, 0, 0, 1, 0], 2, 'Invoice question'],
  ['slack:E1:CF:1.7', 'stark', 'customer', [0, 0, 0, 0, 1], 3, 'Forms break'],
];

function world({ clef = () => 0.8 } = {}) {
  const DB = d1({
    people: [{
      id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['helix'],
    }],
    teams: [{ slug: 'helix', name: 'Helix ops' }],
  });
  const sql = DB.sqlite;
  const vectors = new Map();
  for (const [key, org, type, vector, days, title] of THREADS) {
    sql.prepare('INSERT OR IGNORE INTO orgs (slug, name, type, updated_at) VALUES (?, ?, ?, ?)')
      .run(org, org[0].toUpperCase() + org.slice(1), type, ago(30));
    const [, , channel, root] = key.split(':');
    sql.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        channel_name, title, path, root_at, last_at, any_at, messages, updated_at, embedded)
      VALUES (?, 'slack', 'E1', ?, ?, ?, 'helix', 'channel', ?, ?, ?, ?, ?, ?, 2, ?, 'h')`)
      .run(
        key,
        channel,
        root,
        org,
        `aem-${org}`,
        title,
        `channels/${org}/helix/slack-${channel}/${root}/`,
        ago(days),
        ago(days),
        ago(days),
        ago(days),
      );
    sql.prepare(`INSERT INTO labels (thread, kind, kind_p, urgency, labeled_through, model, labeled_at)
      VALUES (?, 'incident', 0.9, 2, ?, 'clef', ?)`).run(key, ago(days), ago(days));
    vectors.set(key, vector);
  }
  const asked = [];
  const told = [];
  const e = {
    DB,
    CHANNELS: fakeBucket({}),
    asked,
    told,
    vectors,
    AI: {
      async run(model, input) {
        const q = input.questions && input.questions.one;
        if (q) {
          asked.push(q.instructions);
          const p = clef(q.instructions, input.state);
          if (p instanceof Error) {
            throw p;
          }
          return { answers: { one: { type: 'noul', noul: p } } };
        }
        return { data: input.text.map(() => [1, 0, 0, 0, 0]) };
      },
    },
    CONTENT: {
      async getByIds(ids) {
        const out = [];
        for (const [key, v] of vectors) {
          // eslint-disable-next-line no-await-in-loop
          if (ids.includes(await threadVectorId(key))) {
            // eslint-disable-next-line no-await-in-loop
            out.push({ id: await threadVectorId(key), values: v });
          }
        }
        return out;
      },
      async query() {
        return { matches: [] };
      },
    },
    AGENTS: {
      idFromName: (name) => name,
      get: (name) => ({
        // eslint-disable-next-line no-underscore-dangle
        __unsafe_ensureInitialized: async () => {},
        hunchUpdate: async (change) => {
          told.push({ name, ...change });
        },
      }),
    },
  };
  return e;
}

const later = (hours) => new Date(NOW.getTime() + hours * 3600 * 1000);
const all = async () => true;

beforeEach(() => {
  forgetHubs();
});

describe('grouping threads of several customers', () => {
  const item = (entry, org, vector, extra = {}) => ({
    entry, org, vector, hub: false, ...extra,
  });

  it('links each other\'s nearest threads of other orgs, and keeps a group of three customers or more', () => {
    const X = centred([[1, 0.1, 0], [1, 0, 0.1], [0.9, 0.1, 0.1], [0, 1, 0], [0, 0, 1]]);
    const groups = cluster([
      item('a', 'acme', X[0]), item('b', 'globex', X[1]), item('c', 'initech', X[2]),
      item('d', 'hooli', X[3]), item('e', 'stark', X[4]),
    ]);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].members.map((m) => m.entry).sort(), ['a', 'b', 'c']);
    assert.equal(groups[0].orgs, 3);
  });

  it('counts no hub as a customer, and never links two threads of one org', () => {
    const X = centred([[1, 0, 0], [1, 0.05, 0], [1, 0, 0.05], [0, 1, 0], [0, 0, 1]]);
    const two = cluster([
      item('a', 'acme', X[0]), item('b', 'globex', X[1]), item('h', 'vendo', X[2], { hub: true }),
      item('d', 'hooli', X[3]), item('e', 'stark', X[4]),
    ]);
    assert.equal(two.length, 0, 'two customers and a hub are no hunch');
    const one = cluster([
      item('a', 'acme', X[0]), item('b', 'acme', X[1]), item('c', 'acme', X[2]),
      item('d', 'hooli', X[3]), item('e', 'stark', X[4]),
    ]);
    assert.equal(one.length, 0);
  });

  it('links threads that name a fact that is news, where they are alike at all', () => {
    const X = [[1, 0, 0], [0.3, 0.95, 0], [0.3, 0, 0.95]].map((v) => {
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    });
    const items = [item('a', 'acme', X[0], { keys: new Set(['ip:1']) }),
      item('b', 'globex', X[1], { keys: new Set(['ip:1']) }), item('c', 'initech', X[2], { keys: new Set(['ip:1']) })];
    assert.equal(cluster(items, { edgeMin: 0.9 }).length, 0);
    assert.equal(cluster(items, { edgeMin: 0.9, edgeKeys: new Set(['ip:1']) }).length, 1);
  });

  it('weighs a fact by how many more customers name it this week than before', () => {
    const since = ago(7);
    const base = { since: ago(63), until: NOW.toISOString() };
    const now = (org, entry) => ({
      entry, org, field: 'cloud_region', value: 'somewhere east', first: ago(1),
    });
    const facts = [now('acme', 'a'), now('globex', 'b'), now('initech', 'c')];
    const news = burstFacts(facts, { since, base });
    const [[, x]] = [...news.keys];
    assert.equal(x.orgs, 3);
    assert.ok(x.w >= 0.6, `news weighs ${x.w}`);
    // Named by as many customers every week before: no news.
    const usual = [...facts, ...['d', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', 'aa']
      .map((o) => ({
        entry: `old-${o}`, org: o, field: 'cloud_region', value: 'somewhere east', first: ago(30),
      }))];
    assert.equal(burstFacts(usual, { since, base }).keys.size, 0);
    // One customer is no news.
    assert.equal(burstFacts([now('acme', 'a'), now('acme', 'b')], { since, base }).keys.size, 0);
  });
});

describe('the cron', () => {
  it('finds a hunch where Clef says one problem, its hub among its threads, and tells their agents once', async () => {
    const e = world();
    const r = await sweepHunches(e, NOW);
    assert.equal(r.result, 'ran');
    assert.equal(r.created, 1);
    const [h] = await listHunches(e, all);
    assert.equal(h.status, 'open');
    assert.ok(h.p >= HUNCH_P);
    assert.equal(h.orgs, 4);
    assert.deepEqual(h.threads.filter((t) => t.hub).map((t) => t.thread), ['slack:E1:CV:1.5']);
    assert.ok(e.asked.every((q) => q === GROUP_QUESTION));
    // Each thread's agent, and the hub's of each other thread.
    assert.equal(e.told.filter((x) => x.kind === 'member').length, 5);
    assert.equal(e.told.filter((x) => x.kind === 'joined' && x.name === 'slack:E1:CV:1.5').length, 4);
    // Within the hour: no run. After it: nobody is told again.
    assert.equal((await sweepHunches(e, later(0.5))).result, 'skip');
    const n = e.told.length;
    await sweepHunches(e, later(2));
    assert.equal(e.told.length, n);
  });

  it('keeps no hunch where Clef did not answer, and asks again the next run', async () => {
    let up = false;
    const e = world({ clef: () => (up ? 0.8 : new Error('overloaded')) });
    assert.equal((await sweepHunches(e, NOW)).created, 0);
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM hunches').get().n, 0);
    up = true;
    assert.equal((await sweepHunches(e, later(2))).created, 1);
  });

  it('keeps Clef\'s no, hidden, and asks it again only once more threads joined', async () => {
    const e = world({ clef: () => 0.1 });
    await sweepHunches(e, NOW);
    assert.equal((await listHunches(e, all)).length, 0);
    assert.equal((await listHunches(e, all, { status: 'open' })).length, 1);
    const n = e.asked.length;
    await sweepHunches(e, later(2));
    assert.equal(e.asked.length, n, 'the same threads are not asked about again');
  });

  it('never grows a hunch people dismissed, nor finds it again', async () => {
    const e = world();
    await sweepHunches(e, NOW);
    const [h] = await listHunches(e, all);
    assert.equal((await decideHunch(e, { email: 'ada@staff.example' }, { id: h.id, status: 'dismissed', version: h.version })).ok, true);
    // Another customer's thread alike: neither added, nor a hunch of its own.
    e.DB.sqlite.prepare('INSERT INTO orgs (slug, name, type, updated_at) VALUES (\'wayne\', \'Wayne\', \'customer\', ?)').run(ago(30));
    e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        title, path, root_at, last_at, any_at, messages, updated_at, embedded)
      VALUES ('slack:E1:CW:1.8', 'slack', 'E1', 'CW', '1.8', 'wayne', 'helix', 'channel', 'Publishing hangs too',
        'channels/wayne/helix/slack-CW/1.8/', ?, ?, ?, 1, ?, 'h')`).run(ago(0.2), ago(0.2), ago(0.2), ago(0.2));
    e.DB.sqlite.prepare(`INSERT INTO labels (thread, kind, urgency, labeled_through, model, labeled_at)
      VALUES ('slack:E1:CW:1.8', 'incident', 2, ?, 'clef', ?)`).run(ago(0.2), ago(0.2));
    e.vectors.set('slack:E1:CW:1.8', [1, 0.1, 0.05, 0, 0]);
    const r = await sweepHunches(e, later(2));
    assert.equal(r.created, 0);
    assert.equal(r.added, 0);
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM hunch_threads WHERE entry = ?').get('slack:E1:CW:1.8').n, 0);
  });

  it('adds a thread that joins an open hunch, asks Clef about it alone, and keeps a thread people took out', async () => {
    const e = world();
    await sweepHunches(e, NOW);
    const [h] = await listHunches(e, all);
    await dismissMember(e, { email: 'ada@staff.example' }, { id: h.id, thread: 'slack:E1:CD:1.4' });
    e.DB.sqlite.prepare('INSERT INTO orgs (slug, name, type, updated_at) VALUES (\'wayne\', \'Wayne\', \'customer\', ?)').run(ago(30));
    e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        title, path, root_at, last_at, any_at, messages, updated_at, embedded)
      VALUES ('slack:E1:CW:1.8', 'slack', 'E1', 'CW', '1.8', 'wayne', 'helix', 'channel', 'Publishing hangs too',
        'channels/wayne/helix/slack-CW/1.8/', ?, ?, ?, 1, ?, 'h')`).run(ago(0.2), ago(0.2), ago(0.2), ago(0.2));
    e.DB.sqlite.prepare(`INSERT INTO labels (thread, kind, urgency, labeled_through, model, labeled_at)
      VALUES ('slack:E1:CW:1.8', 'incident', 2, ?, 'clef', ?)`).run(ago(0.2), ago(0.2));
    e.vectors.set('slack:E1:CW:1.8', [1, 0.1, 0.05, 0, 0]);
    const r = await sweepHunches(e, later(2));
    assert.equal(r.added, 1);
    assert.equal(r.asked, 1);
    assert.ok(e.asked.includes(MEMBER_QUESTION));
    const v = await getHunch(e, h.id, all);
    assert.equal(v.threads.find((t) => t.thread === 'slack:E1:CD:1.4').dismissed, true);
    assert.equal(v.threads.find((t) => t.thread === 'slack:E1:CW:1.8').shown, true);
    assert.equal(v.orgs, 4, 'a thread taken out counts no customer');
  });

  it('runs once at a time: a second lease waits for the first', async () => {
    const e = world();
    assert.ok(await lease(e, NOW));
    assert.equal(await lease(e, NOW), null);
    assert.equal((await sweepHunches(e, NOW)).result, 'skip');
  });
});

describe('what people see and decide', () => {
  it('counts the threads the viewer may not see, without their titles, customers or facts\' values', async () => {
    const e = world();
    await sweepHunches(e, NOW);
    const hidden = new Set(['slack:E1:CB:1.2']);
    const [h] = await listHunches(e, async (k) => !hidden.has(k));
    const other = h.threads.find((t) => t.thread === 'slack:E1:CB:1.2');
    assert.equal(other.can_see, false);
    assert.equal(other.title, undefined);
    assert.equal(other.org, undefined);
    assert.equal(h.signals, undefined, 'the signals are Adobe\'s people\'s only');
    assert.equal(h.note, undefined, 'so is what people wrote of it');
    assert.equal(h.decided_by, undefined);
    // Nobody sees a hunch none of whose threads they may see.
    assert.equal((await listHunches(e, async () => false)).length, 0);
  });

  it('decides from the version read, and only from it', async () => {
    const e = world();
    await sweepHunches(e, NOW);
    const [h] = await listHunches(e, all);
    const me = { email: 'ada@staff.example' };
    assert.equal((await decideHunch(e, me, { id: h.id, status: 'confirmed', version: 'old' })).status, 409);
    const ok = await decideHunch(e, me, { id: h.id, status: 'confirmed', version: h.version });
    assert.equal(ok.ok, true);
    assert.equal((await decideHunch(e, me, { id: h.id, status: 'nope', version: ok.version })).status, 400);
    assert.deepEqual((await workableThreads(e, h.id, async (k) => k === 'slack:E1:CA:1.1')), ['slack:E1:CA:1.1']);
  });

  it('answers Adobe\'s people only, over the API', async () => {
    const e = { ...world(), STAFF_DOMAINS: 'staff.example' };
    await sweepHunches(e, NOW);
    const call = async (me, method, path, body) => {
      const url = new URL(`https://opspile.example${path}`);
      const init = { method, ...(body ? { body: JSON.stringify(body) } : {}) };
      const res = await api(new Request(url, init), e, url, { viewer: me });
      return { status: res.status, body: await res.json() };
    };
    const outsider = {
      id: 9, email: 'x@partner.example', name: 'X', teams: [],
    };
    const ada = {
      id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: [{ slug: 'helix' }],
    };
    assert.equal((await call(outsider, 'GET', '/api/hunches')).status, 404);
    const listed = await call(ada, 'GET', '/api/hunches');
    assert.equal(listed.status, 200);
    const [h] = listed.body.hunches;
    assert.equal((await call(outsider, 'GET', `/api/hunch?id=${h.id}`)).status, 404);
    assert.equal((await call(outsider, 'POST', '/api/hunch', { id: h.id, status: 'dismissed', version: h.version })).status, 404);
    const decided = await call(ada, 'POST', '/api/hunch', { id: h.id, status: 'confirmed', version: h.version });
    assert.equal(decided.body.hunch.status, 'confirmed');
  });
});

describe('alert hunches', () => {
  const SIGNALS = new URL('../signals/migrations/', import.meta.url);
  const ACME_ALERTS = 'slack:E1:CAA:9.1';
  const OWN_ALERTS = 'slack:E1:CHE:9.2';

  /** The world above, with Acme's alert channel and the team's own bursting, and an incident. */
  function alerting(opts) {
    const e = world(opts);
    const sql = e.DB.sqlite;
    sql.prepare('INSERT INTO orgs (slug, name, type, updated_at) VALUES (\'adobe\', \'Adobe\', \'internal\', ?)').run(ago(30));
    for (const [key, org, title] of [[ACME_ALERTS, 'acme', 'Checkout fails'], [OWN_ALERTS, 'adobe', 'Admin API timeouts']]) {
      const [, , channel, root] = key.split(':');
      sql.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, channel_name,
          title, path, root_at, last_at, any_at, messages, updated_at)
        VALUES (?, 'slack', 'E1', ?, ?, ?, 'helix', 'alert', 'alerts', ?, ?, ?, NULL, ?, 9, ?)`)
        .run(key, channel, root, org, title, `channels/${org}/helix/x/${root}/`, ago(20), ago(0.1), ago(0.1));
    }
    const S = d1({ migrations: SIGNALS });
    const at = new Date(NOW.getTime() - 3600 * 1000).toISOString();
    const source = (id, scope, kind, extra = {}) => S.sqlite.prepare(`INSERT INTO sources (id, scope,
        kind, name, url, channel, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, scope, kind, id, extra.url || null, extra.channel || null, at, at);
    source('s_acme', 'org:acme', 'channel', { channel: 'slack:E1:CAA' });
    source('s_own', 'team:helix', 'channel', { channel: 'slack:E1:CHE' });
    source('s_status', 'team:helix', 'statuspage', { url: 'https://status.example' });
    const item = (src, ref, grp, when, kind, title) => S.sqlite.prepare(`INSERT INTO items (source, ref, grp, at,
        kind, title, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(src, ref, grp, when, kind, title, when);
    for (let i = 0; i < 5; i += 1) {
      item('s_acme', `a${i}`, ACME_ALERTS, new Date(NOW.getTime() - (4 - i * 0.5) * 3600 * 1000).toISOString(), 'alert', 'Checkout fails');
      item('s_own', `o${i}`, OWN_ALERTS, new Date(NOW.getTime() - (3.5 - i * 0.5) * 3600 * 1000).toISOString(), 'alert', 'Admin API timeouts');
    }
    item('s_status', 'inc1', 'inc1', new Date(NOW.getTime() - 3 * 3600 * 1000).toISOString(), 'incident', 'Elevated errors');
    e.SIGNALS = S;
    return e;
  }

  it('finds one from several scopes\' episodes, its feed\'s incident among its threads, asked with its own question', async () => {
    const e = alerting();
    const r = await sweepHunches(e, NOW);
    assert.equal(r.alerts, 1);
    const found = await listHunches(e, async () => true, { internal: true });
    const h = found.find((x) => x.alerts);
    assert.ok(h, 'an alert hunch');
    assert.equal(h.orgs, 2, 'two scopes: the customer\'s and the team\'s');
    assert.ok(e.asked.includes(ALERT_QUESTION));
    const signal = h.threads.find((t) => t.signal);
    assert.equal(signal.title, 'Elevated errors');
    assert.deepEqual(h.threads.filter((t) => t.alert).map((t) => t.count).sort(), [5, 5]);
    // Nobody tells a feed's item: it has no agent.
    assert.ok(!e.told.some((x) => x.name.startsWith('signal:')));
    // Found again the next run: nothing new.
    assert.equal((await sweepHunches(e, new Date(NOW.getTime() + 2 * 3600 * 1000))).created, 0);
  });

  it('counts one feed\'s event once, however many scopes follow it', async () => {
    const e = alerting();
    const S = e.SIGNALS.sqlite;
    // No bursts: only the Statuspage's incident, which a customer follows too.
    S.prepare("DELETE FROM items WHERE source != 's_status'").run();
    const at = new Date(NOW.getTime() - 3600 * 1000).toISOString();
    S.prepare(`INSERT INTO sources (id, scope, kind, name, url, created_at, updated_at)
      VALUES ('s_status2', 'org:acme', 'statuspage', 'status', 'https://status.example/', ?, ?)`).run(at, at);
    S.prepare(`INSERT INTO items (source, ref, grp, at, kind, title, seen_at)
      SELECT 's_status2', ref, grp, at, kind, title, seen_at FROM items WHERE source = 's_status'`).run();
    assert.equal((await alertGroups(e, NOW)).groups.length, 0, 'one incident, two copies');
    // One status page filing one problem twice, each on a page another scope follows: an echo.
    S.prepare(`INSERT INTO items (source, ref, grp, at, kind, title, seen_at)
      VALUES ('s_status2', 'inc2', 'inc2', ?, 'incident', 'Elevated errors again', ?)`).run(at, at);
    assert.equal((await alertGroups(e, NOW)).groups.length, 0, 'two events, one status page');
    const x = (scope) => ({ scope, event: 'x|1' });
    const burst = (scope) => ({ scope, source: `s_${scope}`, grp: 'g' });
    assert.equal(independentScopes([x('a'), x('b')]), 0, 'one signal');
    assert.equal(independentScopes([x('a'), { scope: 'b', event: 'x|2' }]), 0, 'one origin');
    assert.equal(independentScopes([x('a'), { scope: 'b', event: 'y|1' }]), 2, 'two status pages');
    assert.equal(independentScopes([x('a'), burst('b')]), 2);
    // One channel's bursts, of two of its threads: one origin.
    assert.equal(independentScopes([burst('a'), { ...burst('a'), grp: 'h', scope: 'b' }]), 0);
    // Whichever copy comes first: the same answer.
    assert.equal(independentScopes([x('a'), x('b'), burst('a')]), 2);
    assert.equal(independentScopes([x('b'), x('a'), burst('a')]), 2);
    assert.equal(independentScopes([burst('a'), burst('a')]), 0, 'one burst');
  });

  it('reads what started around when most of a hunch\'s threads did, not its oldest', async () => {
    const e = alerting();
    e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        title, path, root_at, last_at, any_at, messages, updated_at)
      VALUES ('slack:E1:CX:1.9', 'slack', 'E1', 'CX', '1.9', 'acme', 'helix', 'channel', 'Old and stray',
        'channels/acme/helix/slack-CX/1.9/', ?, ?, ?, 1, ?)`).run(ago(80), ago(1), ago(1), ago(1));
    const h = {
      first_at: ago(80),
      members: [{ entry: 'slack:E1:CX:1.9' }, { entry: ACME_ALERTS }, { entry: OWN_ALERTS },
        { entry: 'signal:s_status:inc1' }, { entry: 'slack:E1:CX:1.9', dismissed_at: ago(1) }],
    };
    assert.equal(await anchorOf(e, h), ago(20));
    assert.equal(await anchorOf(e, { first_at: ago(5), members: [] }), ago(5));
    // Times written otherwise (no milliseconds, an offset) are still times.
    e.DB.sqlite.prepare('UPDATE threads SET root_at = ? WHERE thread = ?')
      .run('2026-12-01T10:00:00+02:00', 'slack:E1:CX:1.9');
    assert.equal(await anchorOf(e, { members: [{ entry: 'slack:E1:CX:1.9' }] }), '2026-12-01T08:00:00.000Z');
  });

  it('takes in a customer\'s incident that starts after it and reads like it, asked about alone', async () => {
    const e = alerting();
    await sweepHunches(e, NOW);
    e.DB.sqlite.prepare('INSERT INTO orgs (slug, name, type, updated_at) VALUES (\'wayne\', \'Wayne\', \'customer\', ?)').run(ago(30));
    e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        title, path, root_at, last_at, any_at, messages, updated_at, embedded)
      VALUES ('slack:E1:CW:1.8', 'slack', 'E1', 'CW', '1.8', 'wayne', 'helix', 'channel', 'Checkout is down',
        'channels/wayne/helix/slack-CW/1.8/', ?, ?, ?, 1, ?, 'h')`).run(ago(0.02), ago(0.02), ago(0.02), ago(0.02));
    e.DB.sqlite.prepare(`INSERT INTO labels (thread, kind, urgency, labeled_through, model, labeled_at)
      VALUES ('slack:E1:CW:1.8', 'incident', 2, ?, 'clef', ?)`).run(ago(0.02), ago(0.02));
    e.vectors.set('slack:E1:CW:1.8', [1, 0.05, 0.02, 0, 0]);
    const r = await sweepHunches(e, new Date(NOW.getTime() + 2 * 3600 * 1000));
    assert.ok(r.added >= 1);
    const h = (await listHunches(e, async () => true, { internal: true })).find((x) => x.alerts);
    assert.ok(h.threads.find((t) => t.thread === 'slack:E1:CW:1.8').shown);
    assert.ok(e.asked.includes(MEMBER_QUESTION));
  });

  it('shows a scope\'s signals only to who reads that scope', async () => {
    const e = alerting();
    await sweepHunches(e, NOW);
    const { id } = e.DB.sqlite.prepare('SELECT id FROM hunches WHERE alerts = 1').get();
    const theirs = await getHunch(e, id, async () => true, { internal: true, scopes: ['org:acme'] });
    assert.equal(theirs.threads.find((t) => t.signal).can_see, false, 'the team\'s Statuspage is not Acme\'s');
    assert.equal(theirs.threads.find((t) => t.signal).title, undefined);
    const outside = await getHunch(e, id, async () => true);
    assert.equal(outside.signals, undefined);
  });
});
