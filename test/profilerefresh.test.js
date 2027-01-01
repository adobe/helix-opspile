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
import { MAX_AGE_MS } from '../src/profilesnapshots.js';
import {
  dueProfiles, enough, LAST_MS, OVERLOADS, QUIET_MS, refreshProfiles, ROOM_MS,
} from '../src/profilerefresh.js';
import { orgCore, orgProfile } from '../src/orgprofile.js';
import { PERIOD_MS, TICK_MS } from '../src/schedule.js';
import { teamCore, teamProfile } from '../src/teamprofile.js';
import { d1 } from './d1.js';
import { quiet } from './fakes.js';
import { busiest, slowD1 } from './slowd1.js';

// Made-up teams, people and customers only.
const NOW = new Date('2026-11-25T12:00:00Z');
const H = 3600000;
const WEEK = '2026-11-23';
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada Ops', staff: 1, teams: ['edge'],
};

describe('the overviews the cron counts', () => {
  it('are those never counted, of an earlier week, active and an hour old, or a day old', () => {
    const at = (h) => NOW.getTime() - h * H;
    const due = dueProfiles({
      teams: ['edge', 'forms', 'fresh'],
      orgs: [
        { slug: 'acme', last: new Date(at(0.5)).toISOString() },
        { slug: 'globex', last: new Date(at(3)).toISOString() },
        { slug: 'initech', last: new Date(at(0.1)).toISOString() },
        { slug: 'hooli', last: null },
      ],
      stored: [
        {
          kind: 'team', slug: 'edge', at: at(2), week: WEEK,
        },
        {
          kind: 'team', slug: 'forms', at: at(1), week: '2026-11-16',
        },
        {
          kind: 'team', slug: 'fresh', at: at(0.2), week: WEEK,
        },
        // Active since it was counted, an hour ago: due.
        {
          kind: 'org', slug: 'acme', at: at(2), week: WEEK,
        },
        // Quiet since: not before a day.
        {
          kind: 'org', slug: 'globex', at: at(2), week: WEEK,
        },
        // Active, but counted a moment ago.
        {
          kind: 'org', slug: 'initech', at: at(0.3), week: WEEK,
        },
        // No thread in the window any more: once a day.
        {
          kind: 'org', slug: 'gone', at: at(24), week: WEEK,
        },
      ],
      now: NOW.getTime(),
      week: WEEK,
    });
    assert.deepEqual(due.map((d) => [d.kind, d.slug, d.why]), [
      ['team', 'forms', 'week'],
      ['org', 'hooli', 'new'],
      ['org', 'acme', 'active'],
      ['team', 'edge', 'active'],
      ['org', 'gone', 'day'],
    ]);
  });

  it('are counted and stored, and the pages read them', async () => {
    const DB = d1({
      teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge ops' }],
      people: [ADA],
    });
    const db = DB.sqlite;
    db.exec(`INSERT INTO orgs (slug, name, type, updated_at) VALUES ('acme', 'ACME', 'customer', '${NOW.toISOString()}');
      INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, path, root_at,
        last_at, any_at, messages, updated_at) VALUES ('t:1', 'slack', 'T', 'C1', 'r1', 'acme', 'edge',
        'channel', 'p/', '${new Date(NOW - 2 * H).toISOString()}', '${new Date(NOW - H).toISOString()}',
        '${new Date(NOW - H).toISOString()}', 1, '${NOW.toISOString()}');
      INSERT INTO messages (source, tenant, channel_id, id, thread, at, person, staff, counted, deleted,
        author_key) VALUES ('slack', 'T', 'C1', 'm1', 't:1', '${new Date(NOW - H).toISOString()}', 1, 1, 1, 0,
        'slack:T:U1')`);
    const e = { DB };
    const first = await refreshProfiles(e, { now: NOW });
    assert.ok(first.d1.queries > 30);
    assert.deepEqual({ ...first, d1: null }, {
      due: 3, ahead: 0, counted: 3, gone: 0, failed: 0, left: 0, d1: null,
    });
    assert.deepEqual(DB.rows('SELECT kind, slug FROM profile_snapshots ORDER BY 1, 2'), [
      { kind: 'org', slug: 'acme' }, { kind: 'team', slug: 'admin' }, { kind: 'team', slug: 'edge' },
    ]);
    // Nothing is due a moment later; the pages show what was stored.
    assert.equal((await refreshProfiles(e, { now: new Date(NOW.getTime() + 60000) })).due, 0);
    db.exec('DELETE FROM messages');
    const me = { ...ADA, teams: [{ slug: 'edge', role: 'member' }] };
    assert.equal((await teamProfile(e, me, 'edge', { now: NOW })).threadCount, 1);
    assert.equal((await orgProfile(e, me, 'acme', { now: NOW })).threadCount, 1);
    // A team gone loses its row; at most `most` a run, the rest left for the next.
    db.exec('DELETE FROM teams WHERE slug = \'admin\'');
    const later = await refreshProfiles(e, { now: new Date(NOW.getTime() + 2 * H), most: 1 });
    assert.deepEqual({ ...later, d1: null }, {
      due: 2, ahead: 0, counted: 0, gone: 1, failed: 0, left: 1, d1: null,
    });
    assert.deepEqual(DB.rows('SELECT slug FROM profile_snapshots WHERE kind = \'team\''), [{ slug: 'edge' }]);
  });
});

describe('how many overviews a run counts', () => {
  const now = NOW.getTime();
  const run = (k) => now + k * PERIOD_MS;
  const many = (n, at) => Array.from({ length: n }, () => at);

  it('is those due, where no later run has more than its share', () => {
    assert.equal(enough([], now, 0), 0);
    const even = [...many(10, now - 1), ...many(10, run(1)), ...many(10, run(2))];
    assert.equal(enough(even, now, 10), 10);
    assert.equal(enough(many(3, run(5)), now, 1), 0);
    // All of a bunch that is due.
    assert.equal(enough(many(30, now), now, 10), 30);
  });

  it('is some of a bunch ahead of its time, so that it comes apart', () => {
    assert.equal(enough(many(30, run(2)), now, 10), 10);
    assert.equal(enough([...many(10, run(2)), ...many(20, run(1))], now, 10), 10);
  });
});

/**
 * An inbox of 30 teams and 400 customers on a D1 with a clock: what each overview's queries take is
 * about what production's took at the turn of the year, a customer's now and then a hundred times
 * more. `runs(from, hours)` runs the cron's runs of those hours, a few customers writing before
 * each, and gives what each did; `waited` is how long each count came after the one before it.
 */
function inbox() {
  const H_AGO = (h) => new Date(Date.parse('2026-12-26T00:00:00Z') - h * H).toISOString();
  const teams = Array.from({ length: 30 }, (_, i) => `team${i}`);
  const orgs = Array.from({ length: 400 }, (_, i) => `org${i}`);
  const DB = d1({ teams: teams.map((slug) => ({ slug, name: slug })), people: [{ ...ADA, teams: ['team0'] }] });
  const db = DB.sqlite;
  const add = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')})
    VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  db.exec('BEGIN');
  orgs.forEach((slug, i) => {
    const c = { source: 'slack', tenant: 'T', channel_id: `C${i}` };
    add('orgs', {
      slug, name: `Org ${i}`, type: 'customer', updated_at: H_AGO(0),
    });
    add('threads', {
      ...c, thread: `t:${i}`, root_id: `r${i}`, org: slug, team: teams[i % 30], kind: 'channel', path: 'p/', root_at: H_AGO(i + 2), last_at: H_AGO(i + 1), any_at: H_AGO(i + 1), messages: 1, updated_at: H_AGO(0),
    });
    add('messages', {
      ...c, id: `m${i}`, thread: `t:${i}`, at: H_AGO(i + 1), person: 1, staff: 1, counted: 1, deleted: 0, author_key: 'slack:T:U1',
    });
  });
  db.exec('COMMIT');
  let asked = 0;
  const w = slowD1(DB, (sql, [slug]) => {
    asked += 1;
    const slow = asked % 997 === 0;
    if (/^WITH/.test(sql) && /^team/.test(slug)) {
      // By whom and when; the rest of what a team's overview reads, one query's worst at times.
      return slow ? 800 : 50;
    }
    return slow ? 400 : 1;
  });
  const env = { DB: w.db, STAFF_DOMAINS: 'staff.example' };
  const rows = () => new Map(DB.rows('SELECT kind, slug, at, week FROM profile_snapshots')
    .map((r) => [`${r.kind} ${r.slug}`, r]));
  const waited = { team: [], active: [], quiet: [] };
  let turn = 0;
  const one = async (tick, options = {}) => {
    // A few customers wrote since the last run.
    const wrote = new Set();
    for (let i = 0; i < 4; i += 1) {
      turn += 1;
      wrote.add(orgs[(turn * 7) % 120]);
    }
    for (const org of wrote) {
      db.prepare('UPDATE threads SET last_at = ? WHERE org = ?')
        .run(new Date(tick - 60000).toISOString(), org);
    }
    const last = new Map(DB.rows('SELECT org, last_at FROM threads').map((r) => [r.org, Date.parse(r.last_at)]));
    const before = rows();
    // The tick's other jobs come first, and take a while, never the same.
    w.now = Math.max(w.now, tick) + (turn % 5) * 9000;
    const from = w.ran.length;
    const r = await refreshProfiles(env, {
      now: new Date(w.now), tick, pace: w.pace, ...options,
    });
    for (const [key, row] of rows()) {
      const was = before.get(key);
      if (was && was.at !== row.at) {
        const moved = last.get(row.slug) > was.at;
        const kind = row.kind === 'team' ? 'team' : (moved && 'active') || 'quiet';
        waited[kind].push(row.at - was.at);
      }
    }
    return { ...r, took: w.now - tick, ran: w.ran.slice(from) };
  };
  const runs = async (from, hours) => {
    const out = [];
    for (let t = Date.parse(from); t < Date.parse(from) + hours * H; t += PERIOD_MS) {
      // eslint-disable-next-line no-await-in-loop
      out.push(await one(t));
    }
    return out;
  };
  return {
    DB, env, w, one, runs, rows, waited, teams, orgs,
  };
}

describe('the overviews of a few hundred teams and customers', () => {
  const LONGEST = 800;
  const most = (list) => Math.max(...list);
  const forget = (i) => Object.values(i.waited).forEach((l) => l.splice(0));
  /** What holds of every run, however much is due. */
  const fits = (runs) => {
    for (const r of runs) {
      assert.ok(busiest(r.ran) <= ROOM_MS + LONGEST, String(busiest(r.ran)));
      assert.ok(r.took < TICK_MS, String(r.took));
      assert.equal(r.failed, 0);
    }
  };

  it('are spread over the hour and the day, in the room D1 has, from a start all at once', async () => {
    const i = inbox();
    // A Saturday: nothing is stored yet, and all of it is within four runs.
    const start = await i.runs('2026-12-26T00:05:00Z', 2);
    fits(start);
    assert.equal(start[0].due, 430);
    assert.equal(start[3].left, 0);
    assert.equal(i.rows().size, 430);
    fits(await i.runs('2026-12-26T02:05:00Z', 24));

    // The next day the bunch is gone: every run does about a third of the teams and its part of the
    // customers, none of them late.
    forget(i);
    const day = await i.runs('2026-12-27T02:05:00Z', 22);
    fits(day);
    assert.ok(day.every((r) => r.left === 0));
    const counted = day.map((r) => r.counted);
    assert.ok(most(counted) <= 30, String(counted));
    assert.ok(most(day.map((r) => r.took)) < 120000);
    assert.ok(most(i.waited.team) <= H + 60000, String(most(i.waited.team)));
    assert.ok(most(i.waited.quiet) <= QUIET_MS + PERIOD_MS + 60000);
    // No team is counted more often than it was for being spread: once an hour.
    assert.ok(i.waited.team.length <= 22 * 30 + 15, String(i.waited.team.length));

    // Monday, all are due for the new week, the teams first; no hourly one waits for long.
    forget(i);
    const monday = await i.runs('2026-12-28T00:05:00Z', 4);
    fits(monday);
    assert.equal(monday[0].due, 430);
    assert.equal(monday[3].left, 0);
    assert.ok([...i.rows().values()].every((r) => r.week === '2026-12-28'));
    assert.ok(most(i.waited.team) <= H + PERIOD_MS + 60000, String(most(i.waited.team)));
  });

  it('are all counted again soon after half a day without the cron', async () => {
    const i = inbox();
    await i.runs('2026-12-26T00:05:00Z', 24);
    forget(i);
    const back = await i.runs('2026-12-27T12:05:00Z', 2);
    fits(back);
    assert.ok(back[0].counted > 30);
    assert.equal(back[2].left, 0);
    const now = Date.parse('2026-12-27T14:00:00Z');
    for (const r of i.rows().values()) {
      assert.ok(now - r.at < (r.kind === 'team' ? H + PERIOD_MS : MAX_AGE_MS), `${r.kind} ${r.slug}`);
    }
  });

  it('wait for the window after D1 turned one away, and stop where it does not get better', async () => {
    const i = inbox();
    const at = Date.parse('2026-12-26T00:05:00Z');
    // Someone else's scan closes D1 a minute into the run.
    let scans = 1;
    const { prepare } = i.w.db;
    i.w.db.prepare = (sql) => {
      if (scans && i.w.now > at + 60000) {
        scans -= 1;
        i.w.ran.push({
          sql: 'else', start: i.w.now - 1, end: i.w.now, ms: 5000,
        });
      }
      return prepare(sql);
    };
    i.w.limit = 2000;
    const r = await quiet(() => i.one(at));
    assert.equal(r.failed, 1);
    assert.equal(i.w.refused.length, 1);
    assert.ok(r.counted > 30);
    const next = i.w.ran.find((x) => x.start > i.w.refused[0]);
    assert.ok(next.start >= i.w.refused[0] + 10000);
    // What failed is due still, and counted with the next run.
    assert.equal(i.rows().size, r.counted);
    const then = await quiet(() => i.runs('2026-12-26T00:25:00Z', 1));
    assert.equal(then[2].left, 0);
    assert.equal(i.rows().size, 430);

    // Closed all along: a query each ten seconds, OVERLOADS of them, and all are left.
    const shut = inbox();
    await shut.one(at);
    const kept = shut.rows();
    const open = shut.w.db.prepare;
    shut.w.db.prepare = (sql) => {
      if (/FROM teams t WHERE|FROM orgs WHERE slug = \?/.test(sql)) {
        shut.w.limit = -1;
      }
      return open(sql);
    };
    shut.w.refused.length = 0;
    const none = await quiet(() => shut.one(at + PERIOD_MS));
    assert.equal(none.counted, 0);
    assert.equal(none.failed, OVERLOADS);
    assert.ok(none.left > 100);
    assert.equal(shut.w.refused.length, OVERLOADS);
    shut.w.refused.slice(1).forEach((t, k) => assert.ok(t - shut.w.refused[k] >= 10000));
    assert.deepEqual(shut.rows(), kept);
  });

  it('start none late in the tick, and nothing where the run comes too late', async () => {
    const i = inbox();
    const tick = Date.parse('2026-12-26T00:05:00Z');
    i.w.now = tick + LAST_MS - 60000;
    const late = await i.one(tick);
    assert.ok(late.counted > 0 && late.left > 300);
    assert.ok(late.took < TICK_MS);
    i.w.now = tick + PERIOD_MS + LAST_MS;
    const none = await i.one(tick + PERIOD_MS);
    assert.equal(none.counted, 0);
    assert.ok(none.left > 300);
  });

  it('are what counting one alone gives, read from a copy, and kept in the primary', async () => {
    const i = inbox();
    const primary = [];
    const copy = [];
    const log = (list) => (sql) => {
      list.push(sql);
      return i.w.db.prepare(sql);
    };
    const DB = {
      ...i.w.db,
      prepare: log(primary),
      withSession: () => ({
        prepare: log(copy), getBookmark: () => '00000085-0000024d-00000001-0123456789abcdef',
      }),
    };
    const now = new Date('2026-12-26T00:05:00Z');
    i.w.now = now.getTime();
    await refreshProfiles({ ...i.env, DB, D1_READ_REPLICAS: '1' }, { now, pace: i.w.pace });
    assert.ok(primary.length > 30);
    assert.ok(primary.every((sql) => /profile_snapshots/.test(sql)));
    assert.ok(copy.length > 1000);
    assert.ok(copy.every((sql) => !/INSERT|UPDATE|DELETE/.test(sql)));
    const stored = (kind, slug) => JSON.parse(i.DB.rows(`SELECT numbers FROM profile_snapshots
      WHERE kind = ? AND slug = ?`, kind, slug)[0].numbers);
    const alone = { ...i.env, DB: i.DB };
    const plain = (x) => JSON.parse(JSON.stringify(x));
    assert.deepEqual(stored('team', 'team3'), plain(await teamCore(alone, 'team3', { now })));
    assert.deepEqual(stored('org', 'org5'), plain(await orgCore(alone, 'org5', { now })));
  });
});
