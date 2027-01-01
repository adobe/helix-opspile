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
import { api, searchInbox } from '../src/api.js';
import {
  buildNames, forgetSearchNames, NAMES_KEY, personName, STALE_MS, sweepSearchNames,
} from '../src/searchnames.js';
import { QUIET_MS, WINDOW_MS } from '../src/d1pace.js';
import { HEAVY_WAIT_MS } from '../src/schedule.js';
import { findEntity, parseEntity } from '../src/searchentity.js';
import { d1 } from './d1.js';
import { fakeBucket } from './fakes.js';
import { BUSY, busiest, slowD1 } from './slowd1.js';

// Made-up teams, channels, people and texts only.
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada Lovelace', staff: 1, teams: ['helix'],
};
const me = { ...ADA, teams: [{ slug: 'helix', name: 'Helix' }] };
const NOW = Date.parse('2026-10-22T10:00:00.000Z');
const ago = (days) => new Date(NOW - days * 86400000).toISOString();

/**
 * helix's channels C1 (acme) and C2 (globex, on Teams), edge's C3 (initech, shared with helix)
 * and C4 (umbrella): Ada posts in C1 and C3, a customer's person (U9) in C1 and C4.
 */
function setup() {
  const DB = d1({
    people: [ADA, {
      id: 2, email: 'bo@staff.example', name: null, staff: 1, teams: ['edge'],
    }],
    teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'edge', name: 'Edge' }],
  });
  const sql = DB.sqlite;
  const thread = ({
    key, source = 'slack', tenant = 'E1', channel, org, team, days = 1, kind = 'channel', logical = null,
  }) => {
    sql.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        channel_name, title, path, root_at, last_at, any_at, messages, logical_thread, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(
        key,
        source,
        tenant,
        channel,
        key.split(':').pop(),
        org,
        team,
        kind,
        `aem-${org}`,
        `About ${key}`,
        `channels/${org}/${team}/${source}-${channel}/${key.split(':').pop()}/`,
        ago(days),
        ago(days),
        ago(days),
        logical,
        ago(0),
      );
  };
  const post = ({
    thread: key, id, person = null, author, days = 1, staff = 0, preview = null,
  }) => {
    const [source, tenant, channel] = key.split(':');
    sql.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author, person,
        staff, counted, author_key, preview) VALUES (?, ?, ?, ?, ?, ?, 'x', ?, ?, 1, ?, ?)`)
      .run(source, tenant, channel, id, key, ago(days), person, staff, author, preview);
  };
  thread({
    key: 'slack:E1:C1:1.1', channel: 'C1', org: 'acme', team: 'helix', days: 3,
  });
  thread({
    key: 'slack:E1:C1:2.1', channel: 'C1', org: 'acme', team: 'helix', days: 1,
  });
  // A follow-up re-threaded into the first: one entry.
  thread({
    key: 'slack:E1:C1:3.1', channel: 'C1', org: 'acme', team: 'helix', days: 2, logical: 'slack:E1:C1:1.1',
  });
  thread({
    key: 'teams:T1:C2:4', source: 'teams', tenant: 'T1', channel: 'C2', org: 'globex', team: 'helix', days: 90,
  });
  thread({
    key: 'slack:E1:C3:5.1', channel: 'C3', org: 'initech', team: 'edge', days: 4,
  });
  thread({
    key: 'slack:E1:C4:6.1', channel: 'C4', org: 'umbrella', team: 'edge', days: 5,
  });
  thread({
    key: 'slack:E1:C4:7.1', channel: 'C4', org: 'umbrella', team: 'edge', days: 6, kind: 'ignore',
  });
  sql.exec(`INSERT INTO channel_teams (source, channel_id, team, added_at)
    VALUES ('slack', 'C3', 'helix', '${ago(9)}')`);
  sql.exec(`INSERT INTO channels (source, tenant, channel_id, name, group_name, fetched_at)
    VALUES ('teams', 'T1', 'C2', 'Globex Support', 'Globex Team', '${ago(9)}')`);
  sql.exec(`INSERT INTO orgs (slug, name, type, updated_at) VALUES
    ('acme', 'ACME Corporation', 'customer', '${ago(9)}'),
    ('globex', 'Globex', 'partner', '${ago(9)}'),
    ('initech', 'Initech', 'customer', '${ago(9)}'),
    ('oldco', 'Old Co', 'customer', '${ago(9)}')`);
  sql.exec(`INSERT INTO org_merges (slug, into_slug, name, type, merged_by, merged_at)
    VALUES ('oldco', 'acme', 'Old Co', 'customer', 'ada@staff.example', '${ago(9)}')`);
  sql.exec(`INSERT INTO identities (source, tenant, user_id, kind, name, email, person, fetched_at) VALUES
    ('slack', 'E1', 'UA', 'person', 'Ada Lovelace', 'ada@staff.example', 1, '${ago(9)}'),
    ('slack', 'E1', 'U9', 'person', 'Cy Customer', 'cy@acme.example', NULL, '${ago(9)}')`);
  post({
    thread: 'slack:E1:C1:1.1', id: '1.1', author: 'slack:E1:U9', days: 3,
  });
  post({
    thread: 'slack:E1:C1:3.1', id: '3.2', person: 1, author: 'slack:E1:UA', staff: 1, days: 2, preview: 'Purged it again',
  });
  post({
    thread: 'slack:E1:C1:2.1', id: '2.2', person: 1, author: 'slack:E1:UA', staff: 1, days: 1, preview: 'Looking at it',
  });
  post({
    thread: 'slack:E1:C3:5.1', id: '5.2', person: 1, author: 'slack:E1:UA', staff: 1, days: 4,
  });
  post({
    thread: 'slack:E1:C4:6.1', id: '6.1', author: 'slack:E1:U9', days: 5,
  });
  return { DB, CHANNELS: fakeBucket(), STAFF_DOMAINS: 'staff.example' };
}

const byId = (names) => Object.fromEntries(names.names.map((n) => [`${n.k}:${n.id}`, n]));

describe('search names', () => {
  beforeEach(() => forgetSearchNames());

  it('lists customers, channels and people with their inboxes and activity, no mail address', async () => {
    const env = setup();
    const names = await buildNames(env, NOW);
    assert.deepEqual(names.teams, ['edge', 'helix']);
    const n = byId(names);
    const team = (...slugs) => slugs.map((s) => names.teams.indexOf(s)).sort();
    assert.deepEqual(n['org:acme'], {
      k: 'org', id: 'acme', name: 'ACME Corporation', type: 'customer', n: 3, at: ago(1).slice(0, 10), teams: team('helix'),
    });
    assert.equal(n['org:globex'].type, 'partner');
    assert.equal(n['org:globex'].n, 0, 'its thread is older than 30 days');
    // A merged org is not suggested; an org without an orgs row is, by its slug.
    assert.equal(n['org:oldco'], undefined);
    assert.equal(n['org:umbrella'].name, 'umbrella');
    // Channels: D1's name first, else the threads'; the Teams team; shared with helix.
    assert.deepEqual(n['channel:teams:T1:C2'], {
      k: 'channel', id: 'teams:T1:C2', name: 'Globex Support', src: 'teams', org: 'globex', group: 'Globex Team', n: 0, at: ago(90).slice(0, 10), teams: team('helix'),
    });
    assert.equal(n['channel:slack:E1:C1'].name, 'aem-acme');
    assert.deepEqual(n['channel:slack:E1:C3'].teams, team('edge', 'helix'));
    // Adobe's people by person, their teams; a member who never posted too.
    assert.deepEqual(n['person:1'], {
      k: 'person', id: '1', name: 'Ada Lovelace', on: team('helix'), n: 3, at: ago(1).slice(0, 10), teams: team('edge', 'helix'),
    });
    assert.equal(n['person:2'].name, 'bo');
    // A customer's person by account, with the org they post for the most.
    assert.deepEqual(n['account:slack:E1:U9'], {
      k: 'account', id: 'slack:E1:U9', name: 'Cy Customer', src: 'slack', org: 'acme', n: 2, at: ago(3).slice(0, 10), teams: team('edge', 'helix'),
    });
    assert.equal(n['account:slack:E1:UA'], undefined, 'an Adobe account is its person');
    assert.doesNotMatch(JSON.stringify(names), /@/);
  });

  it('names a person as their cards do', () => {
    assert.equal(personName({ name: 'Ada' }, [{ source: 'teams', name: 'Ada L' }, { source: 'slack', name: 'Ada Lovelace' }]), 'Ada Lovelace');
    assert.equal(personName({ name: 'Ada King' }, [{ source: 'slack', name: 'Ada Lovelace' }]), 'Ada King');
    assert.equal(personName({ name: 'ada' }, [{ source: 'slack', name: 'adal' }]), 'ada');
    assert.equal(personName({ email: 'ada@staff.example' }), 'ada');
    assert.equal(personName({}), null);
  });

  it('is written by the cron once an hour, and served from R2 without D1', async () => {
    const env = setup();
    assert.ok((await sweepSearchNames(env, NOW)).built > 0);
    const kept = env.CHANNELS.objects.get(NAMES_KEY);
    assert.equal(kept.options.customMetadata.at, new Date(NOW).toISOString());
    const fresh = await sweepSearchNames(env, NOW + STALE_MS - 1);
    assert.deepEqual(fresh, { fresh: new Date(NOW).toISOString() });
    assert.ok((await sweepSearchNames(env, NOW + STALE_MS)).built > 0);

    // The API reads R2: a database that fails says D1 was not asked.
    const call = async (viewer, headers = {}) => {
      const url = new URL('https://opspile.example/api/search/names');
      return api(new Request(url, { headers }), { ...env, DB: null }, url, { viewer });
    };
    const res = await call(me);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control'), /^private, max-age=\d+$/);
    const body = await res.json();
    assert.ok(body.names.some((n) => n.id === 'acme'));
    const etag = res.headers.get('etag');
    assert.equal((await call(me, { 'if-none-match': etag })).status, 304);
    // Not for someone who is not Adobe's.
    assert.equal((await call({
      id: 9, email: 'x@else.example', teams: [], staff: 0,
    })).status, 403);
  });

  it('spreads its scans, is done before the next job starts, and finds the same', async () => {
    const env = setup();
    // As the two scans were measured in production, and the accounts' names.
    const w = slowD1(env.DB, (sql) => {
      if (/FROM messages m JOIN threads/.test(sql)) {
        return 1300;
      }
      return (/FROM threads WHERE kind/.test(sql) && 1500) || (/FROM identities/.test(sql) && 100) || 2;
    });
    const r = await sweepSearchNames({ ...env, DB: w.db }, NOW, { pace: w.pace });
    assert.equal(r.d1.max, 1500);
    const scans = w.ran.filter((x) => x.ms > QUIET_MS);
    assert.equal(scans.length, 2);
    assert.ok(scans[1].start >= scans[0].end + WINDOW_MS);
    assert.ok(busiest(w.ran) <= 1500 + QUIET_MS, String(busiest(w.ran)));
    // And the tick's next job finds little of it in its window.
    assert.ok(w.used() <= QUIET_MS);
    assert.ok(w.clock() < HEAVY_WAIT_MS, String(w.clock()));
    assert.deepEqual(
      JSON.parse(env.CHANNELS.objects.get(NAMES_KEY).body),
      JSON.parse(JSON.stringify(await buildNames(setup(), NOW))),
    );
  });

  it('sends nothing more once D1 turned a query away, and tries again in the next tick', async () => {
    const env = setup();
    await sweepSearchNames(env, NOW);
    const kept = env.CHANNELS.objects.get(NAMES_KEY);
    let asked = 0;
    const DB = {
      ...env.DB,
      prepare: (sql) => {
        asked += 1;
        if (/FROM threads WHERE kind/.test(sql)) {
          throw new Error(BUSY);
        }
        return env.DB.prepare(sql);
      },
    };
    await assert.rejects(sweepSearchNames({ ...env, DB }, NOW + STALE_MS), /overloaded/);
    assert.ok(asked < 8);
    assert.equal(env.CHANNELS.objects.get(NAMES_KEY), kept);
    assert.ok((await sweepSearchNames(env, NOW + STALE_MS + 300000)).built > 0);
  });

  it('answers none, for a minute, before the cron built them: never builds them in a request', async () => {
    const env = setup();
    const url = new URL('https://opspile.example/api/search/names');
    const call = () => api(new Request(url), { ...env, DB: null }, url, { viewer: me });
    const res = await call();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, max-age=60');
    assert.deepEqual((await res.json()).names, []);
    assert.equal(env.CHANNELS.objects.has(NAMES_KEY), false);
    // Once the cron wrote them, the next request has them: none was kept.
    await sweepSearchNames(env, NOW);
    assert.ok((await (await call()).json()).names.length > 0);
  });
});

describe('search by name', () => {
  it('reads what `in=` names', () => {
    assert.deepEqual(parseEntity('org:acme'), { kind: 'org', id: 'acme' });
    assert.deepEqual(parseEntity('channel:teams:T1:19:abc@thread.tacv2'), {
      kind: 'channel', id: 'teams:T1:19:abc@thread.tacv2', source: 'teams', tenant: 'T1', channel: '19:abc@thread.tacv2',
    });
    assert.deepEqual(parseEntity('person:12'), { kind: 'person', id: 12 });
    assert.deepEqual(parseEntity('account:slack:E1:U9'), { kind: 'account', id: 'slack:E1:U9' });
    for (const bad of ['', 'org:', 'person:x', 'person:0', 'channel:slack:E1', 'account:U9', 'team:helix', ':acme']) {
      assert.equal(parseEntity(bad), null, bad);
    }
  });

  it('finds the threads of a customer, a channel, a person and an account, latest first', async () => {
    const env = setup();
    const threads = async (entity, teams = ['helix']) => (await findEntity(env, teams, parseEntity(entity)))
      .hits.map((h) => h.thread);
    // One entry for a re-threaded group, at its latest.
    assert.deepEqual(await threads('org:acme'), ['slack:E1:C1:2.1', 'slack:E1:C1:1.1']);
    assert.deepEqual(await threads('channel:teams:T1:C2'), ['teams:T1:C2:4']);
    // A shared channel's threads are in helix's inbox; edge's own are not, nor ignored ones.
    assert.deepEqual(await threads('org:initech'), ['slack:E1:C3:5.1']);
    assert.deepEqual(await threads('org:umbrella'), []);
    assert.deepEqual(await threads('org:umbrella', ['edge']), ['slack:E1:C4:6.1']);
    assert.deepEqual(await threads('person:1'), ['slack:E1:C1:2.1', 'slack:E1:C1:1.1', 'slack:E1:C3:5.1']);
    assert.deepEqual(await threads('account:slack:E1:U9', ['helix', 'edge']), ['slack:E1:C1:1.1', 'slack:E1:C4:6.1']);
    // A person's hit says what they wrote there last.
    const { hits } = await findEntity(env, ['helix'], parseEntity('person:1'));
    assert.deepEqual(hits[1].said, {
      thread: 'slack:E1:C1:3.1', id: '3.2', at: ago(2), text: 'Purged it again',
    });
  });

  it('answers GET /api/search with in= as a search, without vectors or full text', async () => {
    const env = {
      ...setup(),
      AI: { run: () => assert.fail('no vector for a name') },
      SEARCH: { search: () => assert.fail('no full text for a name') },
    };
    const r = await searchInbox(env, me, 'helix', 'Ada Lovelace', { entity: 'person:1' });
    assert.equal(r.q, 'Ada Lovelace');
    assert.equal(r.entity, 'person:1');
    assert.deepEqual(r.words, []);
    assert.deepEqual(r.kb, []);
    assert.deepEqual(r.hits.map((h) => [h.thread, h.matched]), [
      ['slack:E1:C1:2.1', ['person']], ['slack:E1:C1:1.1', ['person']], ['slack:E1:C3:5.1', ['person']],
    ]);
    assert.deepEqual(r.hits[0].snippet, {
      message: 'slack:E1:C1:2.1|2.2', author: null, at: ago(1), text: 'Looking at it',
    });
    assert.equal(r.hits[2].snippet, undefined);
    assert.deepEqual(r.threads.map((t) => t.thread).sort(), r.hits.map((h) => h.thread).sort());
    // Through the API, and for a name the viewer's inbox does not have.
    const url = new URL('https://opspile.example/api/search?team=helix&q=umbrella&in=org:umbrella');
    const res = await api(new Request(url), env, url, { viewer: me });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).hits, []);
  });
});
