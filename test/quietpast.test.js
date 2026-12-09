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
import {
  asChange, cogsReport, diffInDiff, logRatio, quietPastOf,
} from '../src/cogs/report.js';
import { assignedArm, QUIET } from '../src/experiments.js';
import {
  buildQuietPast, inboxHours, memoryUse, PAST_DAYS, periods, quietAt, readQuietPast, replyHours,
  rowsOf, SETTLE_MS, SNAPSHOT_KEY, STALE_MS, sweepQuietPast,
} from '../src/quietpast.js';
import { d1 } from './d1.js';
import { fakeBucket, quiet as silenced } from './fakes.js';

// Made-up teams, customers, channels and people only.
const H = 3600000;
const DAY = 24 * H;
const FROM = Date.parse(QUIET.from);
const DURING = FROM + 2 * DAY;
const IDS = Array.from({ length: 200 }, (_, i) => `C0P${i}`);
const ofArm = (arm) => IDS.filter((c) => assignedArm(QUIET, c).id === arm);
const [A1, A2, A3] = ofArm('always');
const [Q1, Q2, Q3] = ofArm('quiet');
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);
const iso = (ms) => new Date(ms).toISOString();

const MEMORY = {
  MEMORY_CLICKHOUSE_URL: 'https://memory.clickhouse.example',
  MEMORY_CLICKHOUSE_PASSWORD: 'writer-secret',
  MEMORY_CLICKHOUSE_TEAM_KEY: 'team-key',
};

/**
 * The agents' memory: each team's rows (`[channel, org, hour ms, turns, usd]`), answered a page at
 * a time as ClickHouse would the query of src/quietpast.js `memoryUse`. `missing` teams have no
 * user until one is made; `refuse` teams' queries fail. What was asked is in `asked`.
 */
function memory(byTeam, { missing = [], refuse = [] } = {}) {
  const users = new Set(Object.keys(byTeam).filter((t) => !missing.includes(t)));
  const asked = [];
  const fetch = async (url, { headers, body }) => {
    const user = headers['x-clickhouse-user'];
    asked.push({ user, body });
    const made = /^CREATE USER IF NOT EXISTS `opspile_team_([a-z0-9_]+)`/.exec(body);
    if (made) {
      users.add(made[1].replace(/_/g, '-'));
    }
    if (user === 'opspile_writer') {
      return new Response('');
    }
    const team = user.replace(/^opspile_team_/, '').replace(/_/g, '-');
    if (!users.has(team)) {
      return new Response('Code: 516. DB::Exception: opspile_team_x: Authentication failed', { status: 401 });
    }
    if (refuse.includes(team)) {
      return new Response('Code: 241. DB::Exception: Memory limit exceeded', { status: 500 });
    }
    const limit = Number(/LIMIT (\d+)/.exec(body)[1]);
    const offset = Number(/OFFSET (\d+)/.exec(body)[1]);
    const [since, until] = [...body.matchAll(/toDateTime64\('([^']+)'/g)]
      .map((m) => Date.parse(`${m[1].replace(' ', 'T')}Z`));
    const rows = (byTeam[team] || []).filter(([, , h]) => h >= since && h < until)
      .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]) || a[2] - b[2]);
    const page = rows.slice(offset, offset + limit)
      .map(([ch, org, h, turns, usd]) => [ch, org, h / 1000, turns, usd].join('\t'));
    return new Response(['channel\torg\thour\tturns\tusd', ...page, ''].join('\n'));
  };
  return { fetch, asked };
}

/** Someone who uses the inbox (a thread they opened there), and someone who never did. */
function people(db) {
  db.sqlite.exec(`INSERT INTO people (id, email, name, staff) VALUES
    (7, 'ada@staff.example', 'Ada', 1), (8, 'bo@staff.example', 'Bo', 1)`);
  db.sqlite.exec(`INSERT INTO watermarks (person, thread, read_at, via, updated_at)
    VALUES (7, 'any', '2026-11-01T00:00:00Z', 'open', '2026-11-01T00:00:00Z'),
      (8, 'any', '2026-11-01T00:00:00Z', 'post', '2026-11-01T00:00:00Z')`);
}

let n = 0;
function message(db, channel, at, person, { deleted = 0 } = {}) {
  n += 1;
  db.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, person,
      deleted) VALUES ('slack', 'T0', ?, ?, 't', ?, ?, ?)`).run(channel, `m${n}`, iso(at), person, deleted);
}

function thread(db, key, channel, org = 'acme', team = 'helix') {
  db.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      channel_name, path, root_at, last_at, any_at, messages, updated_at)
    VALUES (?, 'slack', 'T0', ?, ?, ?, ?, 'Main', 'p/', ?, ?, ?, 1, ?)`)
    .run(key, channel, key, org, team, iso(FROM), iso(FROM), iso(FROM), iso(FROM));
}

function event(db, key, action, { draft = '', at, byAgent = 0 } = {}) {
  db.sqlite.prepare(`INSERT INTO draft_events (thread, draft, version, action, person, by_agent,
      origin, origin_agent, changed, org, team, at) VALUES (?, ?, ?, ?, 1, ?, 1, 1, 0, 'acme', 'helix', ?)`)
    .run(key, draft, draft, action, byAgent, at);
}

describe('quiet experiment: against its past', () => {
  it('has a channel quiet a week after its latest post by someone who uses the inbox, to the hour', () => {
    const t = FROM;
    assert.equal(quietAt([], t), true);
    assert.equal(quietAt(undefined, t), true);
    // A post in the hour wakes it for the whole hour; one after it does not count yet.
    assert.equal(quietAt([t], t), false);
    assert.equal(quietAt([t + H], t), true);
    assert.equal(quietAt([t - 7 * DAY + H], t), false);
    assert.equal(quietAt([t - 7 * DAY], t), true);
    assert.equal(quietAt([t - 9 * DAY, t - 3 * DAY, t + 2 * H], t), false);
    assert.equal(quietAt([t - 9 * DAY, t - 8 * DAY, t + 2 * H], t), true);
  });

  it('compares the window so far with the two weeks before it', () => {
    const { past, window } = periods(DURING);
    assert.equal(window.from, iso(FROM));
    assert.equal(window.until, iso(DURING));
    assert.equal(past.until, iso(FROM));
    assert.equal(past.from, iso(FROM - PAST_DAYS * DAY));
    // After the window: all of it.
    const end = Date.parse(QUIET.until);
    assert.equal(periods(end + 5 * DAY).window.until, iso(end));
  });

  it('reads a team\'s agents\' turns and cost a page at a time, as its user, making the user first', async () => {
    const rows = Array.from({ length: 450 }, (_, i) => [`C${String(i).padStart(3, '0')}`, 'acme', FROM - 3 * DAY + (i % 24) * H, 2, 0.5]);
    const m = memory({ helix: rows }, { missing: ['helix'] });
    const got = await memoryUse(MEMORY, 'helix', FROM - PAST_DAYS * DAY, DURING, { fetch: m.fetch });
    assert.equal(got.length, 450);
    assert.deepEqual(got[0], {
      channel: 'C000', org: 'acme', team: 'helix', hour: FROM - 3 * DAY, turns: 2, usd: 0.5,
    });
    const queries = m.asked.filter((q) => q.user === 'opspile_team_helix');
    // Refused once (no user), made by the writer, then three pages.
    assert.equal(queries.length, 4);
    assert.ok(m.asked.some((q) => q.user === 'opspile_writer' && /CREATE USER/.test(q.body)));
    assert.match(queries[1].body, /FROM entries FINAL\s+WHERE team = 'helix'/);
    assert.match(queries[1].body, /NOT startsWith\(agent, 'kb:'\)/);
    assert.deepEqual(queries.slice(1).map((q) => /OFFSET (\d+)/.exec(q.body)[1]), ['0', '200', '400']);
    await assert.rejects(memoryUse(MEMORY, "x' OR 1=1 --", 0, 1, { fetch: m.fetch }), /not a team slug/);
    const refused = memory({ edge: [] }, { refuse: ['edge'] });
    await assert.rejects(memoryUse(MEMORY, 'edge', 0, DURING, { fetch: refused.fetch }), /Code: 241/);
  });

  it('reads the hours someone who uses the inbox posted in, and the agents\' replies by channel', async () => {
    const db = d1();
    people(db);
    const since = FROM - PAST_DAYS * DAY;
    message(db, A1, FROM - 2 * DAY + 10 * 60000, 7);
    message(db, A1, FROM - 2 * DAY + 20 * 60000, 7);
    message(db, A1, FROM - DAY, 8); // Bo never opened the inbox
    message(db, A2, FROM - DAY, 7, { deleted: 1 });
    db.sqlite.prepare(`INSERT INTO app_posts (source, tenant, channel_id, id, thread, person, at)
      VALUES ('slack', 'T0', ?, 'p1', 't', 8, ?)`).run(Q1, iso(FROM + 5 * H + 1000));
    const posts = await inboxHours({ DB: db }, since, DURING);
    assert.deepEqual(Object.fromEntries(posts), { [A1]: [FROM - 2 * DAY], [Q1]: [FROM + 5 * H] });

    thread(db, 'k1', A1);
    thread(db, 'k2', Q1, 'globex', 'edge');
    const draft = iso(FROM - 3 * DAY + 30 * 60000);
    event(db, 'k1', 'saved', { draft, at: draft, byAgent: 1 });
    // Sent the day after the window opened: by when it was started.
    event(db, 'k1', 'sent', { draft, at: iso(FROM + DAY) });
    event(db, 'k1', 'discarded', { draft, at: iso(FROM + DAY) });
    event(db, 'k2', 'posted', { at: iso(FROM + 3 * H + 5), byAgent: 1 });
    // Before the two weeks: not counted.
    event(db, 'k2', 'posted', { at: iso(since - H), byAgent: 1 });
    const replies = await replyHours({ DB: db }, since, DURING);
    assert.deepEqual(replies.sort((a, b) => a.hour - b.hour), [
      {
        channel: A1, org: 'acme', team: 'helix', hour: FROM - 3 * DAY, replies: 1,
      },
      {
        channel: Q1, org: 'acme', team: 'helix', hour: FROM + 3 * H, replies: 1,
      },
    ]);
  });

  it('adds up by channel, period and whether the channel was quiet at the hour', () => {
    const p = periods(DURING);
    const posts = new Map([[A1, [FROM - 2 * DAY]]]);
    const use = [
      // Quiet: its latest post was 8 days before.
      {
        channel: A1, org: 'acme', team: 'helix', hour: FROM - 10 * DAY, turns: 3, usd: 1,
      },
      // Awake: two days after a post.
      {
        channel: A1, org: 'acme', team: 'helix', hour: FROM, turns: 2, usd: 2,
      },
      {
        channel: A1, org: 'acme', team: 'helix', hour: FROM + H, turns: 1, usd: 0.5,
      },
      // Before the two weeks, after the window so far: left out.
      {
        channel: A1, org: 'acme', team: 'helix', hour: FROM - 20 * DAY, turns: 9, usd: 9,
      },
      {
        channel: A1, org: 'acme', team: 'helix', hour: DURING, turns: 9, usd: 9,
      },
    ];
    const replies = [{
      channel: A1, org: 'acme', team: 'helix', hour: FROM + 2 * H, replies: 2,
    }];
    const rows = rowsOf({ use, replies, posts }, p);
    assert.deepEqual(rows.map((r) => [r.window, r.quiet, r.turns, r.usd, r.replies]), [
      [false, true, 3, 1, 0], [true, false, 3, 2.5, 2],
    ]);
  });

  it('builds it once an hour while the window is open, and once more after it closed', async () => {
    const db = d1({ teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'edge', name: 'Edge' }] });
    people(db);
    const m = memory({
      helix: [[A1, 'acme', FROM - DAY, 4, 2], [Q1, 'acme', FROM + H, 1, 0.25]],
      edge: [],
    }, { refuse: ['edge'] });
    const CHANNELS = fakeBucket();
    const env = { DB: db, CHANNELS, ...MEMORY };
    assert.deepEqual(await sweepQuietPast({ DB: db, CHANNELS }, DURING), { skipped: 'no memory' });
    assert.deepEqual(await sweepQuietPast(env, FROM - H), { skipped: 'not yet' });
    const first = await silenced(() => sweepQuietPast(env, DURING, { fetch: m.fetch }));
    assert.deepEqual(first, { built: 2, failed: 1 });
    const built = await readQuietPast(env);
    assert.equal(built.at, iso(DURING));
    assert.deepEqual(built.failed, ['edge']);
    assert.equal(built.teams, 2);
    assert.equal(CHANNELS.objects.get(SNAPSHOT_KEY).options.customMetadata.at, iso(DURING));
    assert.deepEqual(await sweepQuietPast(env, DURING + STALE_MS - 1), { fresh: iso(DURING) });
    const end = Date.parse(QUIET.until);
    await silenced(() => sweepQuietPast(env, end + SETTLE_MS, { fetch: m.fetch }));
    assert.deepEqual(await sweepQuietPast(env, end + 10 * DAY), { done: iso(end + SETTLE_MS) });
    // Another version, or none: nothing to show.
    await CHANNELS.put(SNAPSHOT_KEY, JSON.stringify({ v: 0, rows: [] }));
    assert.equal(await readQuietPast(env), null);
    assert.equal(await readQuietPast({}), null);
  });

  it('builds without a team whose memory cannot be read, and names it', async () => {
    const db = d1({ teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'edge', name: 'Edge' }] });
    const m = memory({ helix: [[A1, 'acme', FROM - DAY, 4, 2]], edge: [] }, { refuse: ['edge'] });
    const env = { DB: db, ...MEMORY };
    const built = await silenced(() => buildQuietPast(env, DURING, { fetch: m.fetch }));
    assert.deepEqual(built.failed, ['edge']);
    assert.deepEqual(built.rows.map((r) => [r.channel, r.window, r.quiet, r.turns, r.usd]), [
      [A1, false, true, 4, 2],
    ]);
  });
});

describe('quiet experiment: each arm against its past', () => {
  it('has the log of a product of sums, and its variance with each unit a cluster', () => {
    // Two units: (window, past) = (2, 1) and (4, 4). The ratio 6/5.
    const r = logRatio([[2, 1], [4, 4]], [[0, 1], [1, -1]]);
    close(r.l, Math.log(6 / 5));
    // Influences: 2/6 − 1/5 and 4/6 − 4/5; n/(n−1) times their squares.
    const z = [2 / 6 - 1 / 5, 4 / 6 - 4 / 5];
    close(r.v, 2 * (z[0] ** 2 + z[1] ** 2));
    assert.equal(r.n, 2);
    // Nothing in the window: −100%, without an interval; nothing before: none at all.
    const ratio = [[0, 1], [1, -1]];
    assert.deepEqual(logRatio([[0, 1], [0, 2]], ratio), { l: -Infinity, v: null, n: 2 });
    assert.equal(logRatio([[1, 0]], ratio), null);
    assert.deepEqual(asChange({ l: -Infinity, v: null, n: 2 }), { change: -1, lo: null, hi: null });
    // One unit: no interval.
    assert.deepEqual(asChange(logRatio([[2, 1]], ratio)), { change: 1, lo: null, hi: null });
    const c = asChange(r);
    close(c.change, 0.2);
    assert.ok(c.lo < 0.2 && c.hi > 0.2);
    // A ratio of ratios: the logs subtract, the variances add.
    const d = diffInDiff(r, r);
    close(d.l, 0);
    close(d.v, 2 * r.v);
    assert.equal(d.df, 2);
    assert.equal(diffInDiff(r, { l: -Infinity, v: null, n: 2 }), null);
    assert.equal(diffInDiff(null, r), null);
  });

  /** A comparison with each arm's channels: `[channel, window, quiet, turns, usd, replies]`. */
  const builtOf = (rows, now = DURING) => ({
    v: 1,
    at: iso(now),
    ...periods(now),
    teams: 2,
    failed: ['edge'],
    rows: rows.map(([channel, window, quiet, turns, usd, replies, org = 'acme']) => ({
      channel, org, team: 'helix', window, quiet, turns, usd, replies,
    })),
  });

  it('sets each arm against its own channels\' past, and the one\'s change over the other\'s', () => {
    // The quiet arm's channels cost twice the baseline's before; both halve while quiet in the
    // window, but the quiet arm's go to nothing. The window is 2 days, the past 14.
    const rows = [
      [A1, false, true, 14, 14, 2], [A1, true, true, 1, 1, 1], [A1, true, false, 4, 4, 2],
      [A2, false, true, 14, 14, 2], [A2, true, true, 1, 1, 0], [A2, false, false, 7, 7, 1],
      [Q1, false, true, 28, 28, 2], [Q1, true, false, 4, 4, 2],
      [Q2, false, true, 28, 28, 2], [Q2, true, true, 0, 0, 0], [Q2, true, false, 2, 2, 1],
    ];
    const p = quietPastOf(builtOf(rows));
    assert.equal(p.past.days, PAST_DAYS);
    assert.equal(p.window.days, 2);
    assert.equal(p.failed, 1);
    const { all } = p.strata;
    assert.deepEqual(Object.keys(all.arms), ['always', 'quiet']);
    const a = all.arms.always;
    assert.equal(a.channels, 2);
    assert.deepEqual([a.past.usd, a.window.usd, a.past.turns, a.window.turns, a.past.replies,
      a.window.replies], [35, 6, 35, 6, 5, 3]);
    close(a.past.usdPerChannelDay, 35 / 2 / 14);
    close(a.window.usdPerChannelDay, 6 / 2 / 2);
    close(a.change.usd.change, (6 / 2) / (35 / 14) - 1);
    close(a.change.perReply.change, (6 / 3) / (35 / 5) - 1);
    const q = all.arms.quiet;
    close(q.change.usd.change, (6 / 2) / (56 / 14) - 1);
    // The quiet arm's change over the baseline's: the days cancel.
    close(all.did.usd.change, (6 / 56) / (6 / 35) - 1);
    close(all.did.turns.change, (6 / 56) / (6 / 35) - 1);
    close(all.did.perReply.change, ((6 / 3) / (56 / 4)) / ((6 / 3) / (35 / 5)) - 1);
    assert.ok(all.did.usd.lo < all.did.usd.change && all.did.usd.hi > all.did.usd.change);
    // While quiet, the quiet arm's agents took nothing in the window: −100%, no interval.
    const { quiet } = p.strata;
    assert.deepEqual(quiet.arms.quiet.change.usd, { change: -1, lo: null, hi: null });
    assert.deepEqual(quiet.did.usd, { change: -1, lo: null, hi: null });
    assert.equal(quiet.did.perReply, null);
    // While awake: the past's A2 only, of the baseline's.
    assert.equal(p.strata.awake.arms.always.channels, 2);
    close(p.strata.awake.arms.always.past.usd, 7);
  });

  it('shows how much of an arm\'s cost its largest channel and customer carry, and the result without it', () => {
    const rows = [
      // The baseline: one big channel, of its own customer, and two small ones.
      [A1, false, true, 80, 80, 4, 'big'], [A1, true, true, 4, 4, 1, 'big'],
      [A2, false, true, 10, 10, 2], [A2, true, true, 2, 2, 1],
      [A3, false, true, 10, 10, 2], [A3, true, true, 2, 2, 1],
      [Q1, false, true, 20, 20, 2], [Q1, true, true, 1, 1, 1],
      [Q2, false, true, 20, 20, 2], [Q2, true, true, 1, 1, 1],
      [Q3, false, true, 20, 20, 2], [Q3, true, true, 1, 1, 1],
    ];
    const p = quietPastOf(builtOf(rows));
    const s = p.strata.quiet;
    const a = s.arms.always;
    close(a.past.largest.share, 0.8);
    assert.equal(a.past.largest.org, 'big');
    close(a.past.largestOrg.share, 0.8);
    assert.deepEqual(a.window.largestOrg, { org: 'acme', share: 0.5 });
    close(s.arms.quiet.past.largestOrg.share, 1);
    close(s.arms.quiet.past.largest.share, 1 / 3);
    // Left out: the baseline's big channel and one of the quiet arm's, by both periods' cost.
    assert.equal(s.left.always.org, 'big');
    close(s.left.always.share, 84 / 108);
    close(s.without.usd.change, (2 / 40) / (4 / 20) - 1);
    close(s.did.usd.change, (3 / 60) / (8 / 100) - 1);
    // What is picked: the big customer's channel only, which the quiet arm has none of.
    const big = quietPastOf(builtOf(rows), (r) => r.org === 'big');
    assert.equal(big.strata.quiet.arms.always.channels, 1);
    assert.equal(big.strata.quiet.arms.quiet.channels, 0);
    assert.equal(big.strata.quiet.did.usd, null);
    assert.equal(quietPastOf(null), null);
  });

  it('comes with the quiet experiment on the dashboard, of what is picked', async () => {
    const db = d1({ teams: [{ slug: 'helix', name: 'Helix' }] });
    const CHANNELS = fakeBucket({
      [SNAPSHOT_KEY]: JSON.stringify(builtOf([
        [A1, false, false, 14, 14, 2], [A1, true, false, 2, 2, 1],
        [Q1, false, false, 14, 14, 2], [Q1, true, false, 1, 1, 1],
      ])),
    });
    db.sqlite.prepare(`INSERT INTO cogs_usage (day, source, service, metric, detail, org, team,
        quantity, updated_at) VALUES (?, 'meter', 'bedrock', 'input_tokens', ?, 'acme', 'helix', 1e6, ?)`)
      .run(iso(DURING).slice(0, 10), 'us.anthropic.claude-opus-5-5#quiet=always', iso(DURING));
    const url = (q) => new URL(`https://inbox.example/api/admin/cogs?${q}`);
    const r = await cogsReport({ DB: db, CHANNELS }, url(`from=${iso(FROM).slice(0, 10)}`), { now: DURING });
    const x = r.experiments.find((e) => e.id === 'quiet');
    close(x.past.strata.all.did.usd.change, (1 / 14) / (2 / 14) - 1);
    const other = await cogsReport({ DB: db, CHANNELS }, url(`from=${iso(FROM).slice(0, 10)}&org=globex`), { now: DURING });
    const y = other.experiments.find((e) => e.id === 'quiet');
    assert.equal(y?.past?.strata.all.arms.always.channels ?? 0, 0);
  });
});
