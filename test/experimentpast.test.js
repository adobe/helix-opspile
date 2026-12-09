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
  asChange, cogsReport, diffInDiff, logRatio, pastOf,
} from '../src/cogs/report.js';
import {
  assignedArm, CACHE, COMPACT, DREAM, MODEL, PLAYBOOKS, PROMPT, QUIET, WRAPUP,
} from '../src/experiments.js';
import {
  buildPasts, COLUMNS, COUNTS, inboxHours, memorySql, memoryUse, PAST_DAYS, PASTS, periods,
  quietAt, readPasts, replyHours, RETRY_MS, rowsOf, SETTLE_MS, settled, SNAPSHOT_KEY, STALE_MS,
  sweepPasts,
} from '../src/experimentpast.js';
import { d1 } from './d1.js';
import { fakeBucket, quiet as silenced } from './fakes.js';

// Made-up teams, customers, channels, threads and people only.
const H = 3600000;
const DAY = 24 * H;
const FROM = Date.parse(QUIET.from);
const DURING = FROM + 2 * DAY;
const IDS = Array.from({ length: 200 }, (_, i) => `C0P${i}`);
const ofArm = (arm) => IDS.filter((c) => assignedArm(QUIET, c).id === arm);
const [A1, A2, A3] = ofArm('always');
const [Q1, Q2, Q3] = ofArm('quiet');
/** Made-up thread keys, by their arm of `x`. */
const KEYS = Array.from({ length: 200 }, (_, i) => `slack:T0:C0P1:17000000${i}.000100`);
const threadsOf = (x, arm) => KEYS.filter((k) => assignedArm(x, k).id === arm);
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);
const iso = (ms) => new Date(ms).toISOString();

const MEMORY = {
  MEMORY_CLICKHOUSE_URL: 'https://memory.clickhouse.example',
  MEMORY_CLICKHOUSE_PASSWORD: 'writer-secret',
  MEMORY_CLICKHOUSE_TEAM_KEY: 'team-key',
};

/** An entry of an agent's transcript, as memorySql adds them up. */
const entry = (agent, channel, org, hour, more = {}) => ({
  agent,
  channel,
  org,
  hour,
  turns: 1,
  usd: 0.5,
  calls: 0,
  errors: 0,
  knowledge: 0,
  resolutions: 0,
  followups: 0,
  ...more,
});
const READ = ['turns', 'usd', 'calls', 'errors', 'knowledge', 'resolutions', 'followups'];

/**
 * The agents' memory: each team's entries (`entry`), answered a page at a time as ClickHouse would
 * memorySql's query: by agent and slot, or by channel and hour, the threads' agents only.
 * `missing` teams have no user until one is made; `refuse` teams' queries fail; `wide` teams'
 * pages of more than `wide` rows are longer than queryAs answers whole; `moving` teams have a row
 * more at the start once their first page was read. What was asked is in `asked`.
 */
function memory(byTeam, {
  missing = [], refuse = [], wide = {}, moving = {},
} = {}) {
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
    const byAgent = /SELECT agent AS unit/.test(body);
    const slots = byAgent
      ? /\[([\d, ]*)\]\)\) AS hour/.exec(body)[1].split(',').map((s) => Number(s) * 1000) : [];
    const groups = new Map();
    const entries = [...(byTeam[team] || [])];
    if (moving[team] && offset > 0) {
      entries.unshift(moving[team]);
    }
    for (const e of entries) {
      if (e.hour >= since && e.hour < until
        && (byAgent || (!e.agent.startsWith('kb:') && e.channel))) {
        const hour = byAgent ? Math.max(...slots.filter((s) => s <= e.hour)) : e.hour;
        const unit = byAgent ? e.agent : e.channel;
        const k = `${unit}\t${e.org}\t${hour / 1000}`;
        const g = groups.get(k) || groups.set(k, {
          unit, org: e.org, hour, ...Object.fromEntries(READ.map((c) => [c, 0])),
        }).get(k);
        for (const c of READ) {
          g[c] += e[c];
        }
      }
    }
    const rows = [...groups.values()].sort((a, b) => a.unit.localeCompare(b.unit)
      || a.org.localeCompare(b.org) || a.hour - b.hour);
    const page = rows.slice(offset, offset + limit)
      .map((g) => [g.unit, g.org, g.hour / 1000, ...READ.map((c) => g[c])].join('\t'));
    const pad = wide[team] && page.length > wide[team] ? 'x'.repeat(70 * 1024) : '';
    return new Response([`unit\torg\thour\t${READ.join('\t')}`, ...page, pad].join('\n'));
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

describe('experiments against their past: what is read', () => {
  it('sets the running experiments against their past, not the pinned or finished ones', () => {
    assert.deepEqual(PASTS.map((x) => x.id).sort(), ['dream', 'memory', 'playbooks', 'prompt', 'quiet', 'wrapup']);
    for (const x of [CACHE, MODEL, COMPACT]) {
      assert.ok(!PASTS.includes(x), x.id);
    }
  });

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

  it('compares each window so far with the two weeks before it', () => {
    const { past, window } = periods(QUIET, DURING);
    assert.equal(window.from, iso(FROM));
    assert.equal(window.until, iso(DURING));
    assert.equal(past.until, iso(FROM));
    assert.equal(past.from, iso(FROM - PAST_DAYS * DAY));
    // After the window: all of it.
    const end = Date.parse(QUIET.until);
    assert.equal(periods(QUIET, end + 5 * DAY).window.until, iso(end));
    // The dream experiment's opened at 15:00.
    assert.equal(periods(DREAM, DURING).past.from, iso(Date.parse(DREAM.from) - PAST_DAYS * DAY));
    assert.equal(periods(DREAM, DURING).window.until, iso(DURING));
  });

  it('adds up a team\'s memory in ClickHouse, by agent and slot or by channel and hour', () => {
    const slots = [FROM - PAST_DAYS * DAY, FROM, DURING];
    const byAgent = memorySql('helix', {
      since: slots[0], until: DURING, by: 'agent', slots,
    }, 200, 0);
    assert.match(byAgent, /^SELECT agent AS unit, org, arrayMax\(arrayFilter\(s -> s <= toUnixTimestamp\(toStartOfHour\(at\)\), \[\d+, \d+, \d+\]\)\) AS hour/);
    assert.match(byAgent, /FROM entries FINAL\s+WHERE team = 'helix'/);
    // Every agent, the knowledge bases' too (a customer's dreams).
    assert.doesNotMatch(byAgent, /startsWith\(agent, 'kb:'\)/);
    assert.match(byAgent, /tool_name IN \('kb_write', 'draw_stack'\)\) AS knowledge/);
    assert.match(byAgent, /tool_name IN \('resolve_thread'\)\) AS resolutions/);
    assert.match(byAgent, /GROUP BY unit, org, hour ORDER BY unit, org, hour LIMIT 200 OFFSET 0$/);
    const byChannel = memorySql('helix', { since: slots[0], until: DURING, by: 'channel' }, 100, 200);
    assert.match(byChannel, /^SELECT channel AS unit, org, toUnixTimestamp\(toStartOfHour\(at\)\) AS hour/);
    assert.match(byChannel, /NOT startsWith\(agent, 'kb:'\) AND channel != ''/);
    assert.match(byChannel, /LIMIT 100 OFFSET 200$/);
  });

  it('reads a team\'s agents\' turns and cost a page at a time, as its user, making the user first', async () => {
    const rows = Array.from({ length: 450 }, (_, i) => entry(`a${String(i).padStart(3, '0')}`, `C${i}`, 'acme', FROM - 3 * DAY + (i % 24) * H, { turns: 2 }));
    const m = memory({ helix: rows }, { missing: ['helix'] });
    const reading = { since: FROM - PAST_DAYS * DAY, until: DURING, by: 'channel' };
    const got = await memoryUse(MEMORY, 'helix', reading, { fetch: m.fetch });
    assert.equal(got.length, 450);
    assert.deepEqual(got.find((r) => r.channel === 'C0'), {
      channel: 'C0',
      org: 'acme',
      team: 'helix',
      hour: FROM - 3 * DAY,
      turns: 2,
      usd: 0.5,
      calls: 0,
      errors: 0,
      knowledge: 0,
      resolutions: 0,
      followups: 0,
    });
    const queries = m.asked.filter((q) => q.user === 'opspile_team_helix');
    // Refused once (no user), made by the writer, then three pages.
    assert.equal(queries.length, 4);
    assert.ok(m.asked.some((q) => q.user === 'opspile_writer' && /CREATE USER/.test(q.body)));
    assert.deepEqual(queries.slice(1).map((q) => /OFFSET (\d+)/.exec(q.body)[1]), ['0', '200', '400']);
    await assert.rejects(memoryUse(MEMORY, "x' OR 1=1 --", reading, { fetch: m.fetch }), /not a team slug/);
    const refused = memory({ edge: [] }, { refuse: ['edge'] });
    await assert.rejects(memoryUse(MEMORY, 'edge', reading, { fetch: refused.fetch }), /Code: 241/);
  });

  it('asks again in smaller pages where a page is too long, and reads a row twice as one', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => entry(`a${String(i).padStart(3, '0')}`, 'C1', 'acme', FROM + H));
    const reading = {
      since: FROM, until: DURING, by: 'agent', slots: [FROM, DURING],
    };
    // Pages of more than 60 rows are too long: 200, 100, then 50 at a time.
    const wide = memory({ helix: rows.slice(0, 150) }, { wide: { helix: 60 } });
    const got = await memoryUse(MEMORY, 'helix', reading, { fetch: wide.fetch });
    assert.equal(got.length, 150);
    assert.deepEqual(wide.asked.map((q) => /LIMIT (\d+) OFFSET (\d+)/.exec(q.body).slice(1).join(' ')), [
      '200 0', '100 0', '50 0', '50 50', '50 100', '50 150',
    ]);
    // Too long even then: the team fails.
    const wider = memory({ helix: rows }, { wide: { helix: 10 } });
    await assert.rejects(memoryUse(MEMORY, 'helix', reading, { fetch: wider.fetch }), /cut short/);
    // A row written before the second page moves the rest by one: the first page's last is read
    // again, once.
    const moved = memory({ helix: rows }, { moving: { helix: entry('a', 'C1', 'acme', FROM + 2 * H) } });
    const again = await memoryUse(MEMORY, 'helix', reading, { fetch: moved.fetch });
    assert.equal(moved.asked.length, 2);
    assert.equal(again.length, 250);
    assert.equal(new Set(again.map((r) => r.agent)).size, 250);
  });

  it('reads the hours someone who uses the inbox posted in, and the agents\' replies by thread', async () => {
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
    // Before the two weeks: not counted. A thread the index does not have: no channel.
    event(db, 'k2', 'posted', { at: iso(since - H), byAgent: 1 });
    event(db, 'k3', 'posted', { at: iso(FROM + H), byAgent: 1 });
    const replies = await replyHours({ DB: db }, since, DURING);
    assert.deepEqual(replies.sort((a, b) => a.hour - b.hour), [
      {
        thread: 'k1', channel: A1, org: 'acme', team: 'helix', hour: FROM - 3 * DAY, replies: 1, accepted: 1,
      },
      {
        thread: 'k3', channel: '', org: 'acme', team: 'helix', hour: FROM + H, replies: 1, accepted: 0,
      },
      {
        thread: 'k2', channel: Q1, org: 'acme', team: 'helix', hour: FROM + 3 * H, replies: 1, accepted: 0,
      },
    ]);
  });

  it('adds up the quiet experiment by channel, period and whether the channel was quiet at the hour', () => {
    const p = periods(QUIET, DURING);
    const posts = new Map([[A1, [FROM - 2 * DAY]]]);
    const use = [
      // Quiet: its latest post was 8 days before.
      { ...entry('x', A1, 'acme', FROM - 10 * DAY, { turns: 3, usd: 1 }), team: 'helix' },
      // Awake: two days after a post.
      { ...entry('x', A1, 'acme', FROM, { turns: 2, usd: 2, calls: 4 }), team: 'helix' },
      { ...entry('x', A1, 'acme', FROM + H, { turns: 1, usd: 0.5, errors: 1 }), team: 'helix' },
      // Before the two weeks, after the window so far: left out.
      { ...entry('x', A1, 'acme', FROM - 20 * DAY, { turns: 9, usd: 9 }), team: 'helix' },
      { ...entry('x', A1, 'acme', DURING, { turns: 9, usd: 9 }), team: 'helix' },
    ].map((r) => ({ ...r, agent: undefined }));
    const replies = [{
      thread: 'k1', channel: A1, org: 'acme', team: 'helix', hour: FROM + 2 * H, replies: 2, accepted: 1,
    }];
    const rows = rowsOf(QUIET, { use, replies, posts }, p);
    assert.deepEqual(rows.map((r) => [r.unit, r.arm, r.window, r.quiet, r.turns, r.usd, r.replies,
      r.accepted, r.calls, r.errors]), [
      [0, 'always', false, true, 3, 1, 0, 0, 0, 0], [0, 'always', true, false, 3, 2.5, 2, 1, 4, 1],
    ]);
  });

  it('adds up an experiment by thread by its agent, and one by customer by its customer', () => {
    const [full] = threadsOf(PROMPT, 'full');
    const [short] = threadsOf(PROMPT, 'short');
    const use = [
      { ...entry(full, 'C1', 'acme', FROM - DAY, { turns: 2, usd: 1 }), team: 'helix' },
      { ...entry(full, 'C1', 'acme', FROM, { turns: 1, usd: 1 }), team: 'helix' },
      { ...entry(short, 'C1', 'acme', FROM + H, { turns: 4, usd: 3, knowledge: 1 }), team: 'helix' },
      // A knowledge base's agent is in no arm of an experiment by thread.
      { ...entry('kb:helix:acme', '', 'acme', FROM, { turns: 5, usd: 5 }), team: 'helix' },
    ].map((r) => ({ ...r, channel: undefined }));
    const replies = [{
      thread: full, channel: 'C1', org: 'acme', team: 'helix', hour: FROM - DAY, replies: 1, accepted: 1,
    }, {
      thread: 'kb:helix:acme', channel: '', org: 'acme', team: 'helix', hour: FROM, replies: 1, accepted: 1,
    }];
    const p = periods(PROMPT, DURING);
    const rows = rowsOf(PROMPT, { use, replies }, p);
    const of = (r) => [r.unit, r.arm, r.window, r.turns, r.usd, r.replies, r.knowledge];
    assert.deepEqual(rows.map(of), [
      [0, 'full', false, 2, 1, 1, 0], [0, 'full', true, 1, 1, 0, 0], [1, 'short', true, 4, 3, 0, 1],
    ]);
    // By customer: every thread of it and its knowledge bases' agents together.
    const d = periods(DREAM, DURING);
    const dream = rowsOf(DREAM, {
      use: use.map((r) => ({ ...r, hour: r.hour - 3 * DAY })),
      replies: replies.map((r) => ({ ...r, hour: r.hour - 3 * DAY })),
    }, d);
    assert.deepEqual(dream.map((r) => [r.unit, r.arm, r.window, r.turns, r.usd, r.replies]), [
      [0, assignedArm(DREAM, 'acme').id, true, 12, 10, 2],
    ]);
  });

  /** A team's agents: an experiment by thread's, the quiet one's by channel, a customer's. */
  const teamMemory = () => {
    const [full] = threadsOf(PROMPT, 'full');
    return {
      helix: [
        entry(full, A1, 'acme', FROM - DAY, { turns: 4, usd: 2 }),
        entry(full, A1, 'acme', FROM + H, { turns: 1, usd: 0.25 }),
        entry('kb:helix:acme', '', 'acme', FROM + H, { turns: 1, usd: 0.5 }),
      ],
      edge: [],
    };
  };

  it('builds every experiment whose window opened, each from the reading it needs', async () => {
    const db = d1({ teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'edge', name: 'Edge' }] });
    people(db);
    const m = memory(teamMemory(), { refuse: ['edge'] });
    const env = { DB: db, ...MEMORY };
    const built = await silenced(() => buildPasts(env, DURING, { fetch: m.fetch }));
    assert.deepEqual(Object.keys(built.experiments).sort(), PASTS.map((x) => x.id).sort());
    assert.deepEqual(built.columns, COLUMNS);
    const { prompt } = built.experiments;
    assert.deepEqual(prompt.failed, ['edge']);
    assert.equal(prompt.teams, 2);
    assert.deepEqual(prompt.past, periods(PROMPT, DURING).past);
    // The thread's agent, before and in the window; not the knowledge base's.
    const col = (c) => COLUMNS.indexOf(c);
    assert.deepEqual(prompt.rows.map((r) => [r[col('window')], r[col('turns')], r[col('usd')]]), [
      [0, 4, 2], [1, 1, 0.25],
    ]);
    // The quiet experiment's by channel; the dream experiment's by customer, its knowledge base
    // too.
    assert.deepEqual(built.experiments.quiet.rows.map((r) => [r[col('arm')], r[col('quiet')], r[col('turns')]]), [
      [assignedArm(QUIET, A1).id, 1, 4], [assignedArm(QUIET, A1).id, 1, 1],
    ]);
    assert.deepEqual(built.experiments.dream.rows.map((r) => [r[col('window')], r[col('turns')]]), [[1, 6]]);
    // Each reading once a team: by agent with every experiment's edges for slots, by channel.
    const helix = m.asked.filter((q) => q.user === 'opspile_team_helix');
    assert.equal(helix.length, 2);
    const slots = /\[([\d, ]*)\]\)\) AS hour/.exec(helix[0].body)[1].split(', ').map((s) => iso(Number(s) * 1000));
    assert.ok(slots.includes(iso(Date.parse(DREAM.from))));
    assert.ok(slots.includes(iso(Date.parse(PLAYBOOKS.from))));
    assert.ok(slots.includes(iso(DURING)) && !slots.includes(iso(Date.parse(PROMPT.until))));
    assert.match(helix[1].body, /SELECT channel AS unit/);
  });

  it('keeps an experiment built for good, and reads only for the others', async () => {
    const db = d1({ teams: [{ slug: 'helix', name: 'Helix' }] });
    const m = memory(teamMemory());
    const env = { DB: db, ...MEMORY };
    // After the quiet experiment's window and its last build, before the dream experiment's end.
    const late = Date.parse(QUIET.until) + 2 * DAY;
    const first = await buildPasts(env, Date.parse(QUIET.until) + SETTLE_MS, { fetch: m.fetch });
    assert.ok(settled(QUIET, first.experiments.quiet));
    m.asked.length = 0;
    const next = await buildPasts(env, late, { fetch: m.fetch, previous: first });
    assert.equal(next.experiments.quiet, first.experiments.quiet);
    assert.equal(next.experiments.dream.at, iso(late));
    // No channel reading for the quiet experiment any more.
    assert.ok(m.asked.every((q) => /SELECT agent AS unit/.test(q.body)));
    // A last build that could not read every team is built again, for a day.
    const failed = { ...first.experiments.quiet, failed: ['edge'] };
    assert.equal(settled(QUIET, failed), false);
    assert.equal(settled(QUIET, { ...failed, at: iso(Date.parse(QUIET.until) + RETRY_MS) }), true);
    assert.equal(settled(QUIET, null), false);
  });

  it('builds it once an hour while a window is open, and once more after the last closed', async () => {
    const db = d1({ teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'edge', name: 'Edge' }] });
    people(db);
    const m = memory(teamMemory(), { refuse: ['edge'] });
    const CHANNELS = fakeBucket();
    const env = { DB: db, CHANNELS, ...MEMORY };
    assert.deepEqual(await sweepPasts({ DB: db, CHANNELS }, DURING), { skipped: 'no memory' });
    const first = Math.min(...PASTS.map((x) => Date.parse(x.from)));
    assert.deepEqual(await sweepPasts(env, first - H), { skipped: 'not yet' });
    const built = await silenced(() => sweepPasts(env, DURING, { fetch: m.fetch }));
    assert.deepEqual(built.built.sort(), PASTS.map((x) => x.id).sort());
    assert.equal(built.failed, 1);
    assert.ok(built.rows > 0 && built.ms >= 0);
    const read = await readPasts(env);
    assert.equal(read.at, iso(DURING));
    assert.deepEqual(read.experiments.prompt.rows[0], {
      unit: 0,
      arm: 'full',
      org: 'acme',
      team: 'helix',
      window: false,
      quiet: false,
      ...Object.fromEntries(COUNTS.map((c) => [c, 0])),
      turns: 4,
      usd: 2,
    });
    assert.equal(CHANNELS.objects.get(SNAPSHOT_KEY).options.customMetadata.at, iso(DURING));
    assert.deepEqual(await sweepPasts(env, DURING + STALE_MS - 1), { fresh: iso(DURING) });
    // The last window closes: after its last build, nothing more.
    const end = Math.max(...PASTS.map((x) => Date.parse(x.until)));
    const ok = memory(teamMemory());
    await sweepPasts({ ...env, DB: d1({ teams: [{ slug: 'helix', name: 'Helix' }] }) }, end + SETTLE_MS, { fetch: ok.fetch });
    assert.deepEqual(await sweepPasts(env, end + 10 * DAY), { done: iso(end + SETTLE_MS) });
    // Another version, or none: nothing to show.
    await CHANNELS.put(SNAPSHOT_KEY, JSON.stringify({ v: 0, rows: [] }));
    assert.equal(await readPasts(env), null);
    assert.equal(await readPasts({}), null);
  });
});

/**
 * A build of one experiment, its rows `[unit, window, quiet, turns, usd, replies, org, more]`
 * (`more` the other counts), the arms by the unit's key as `keys` has it.
 */
const builtOf = (x, rows, { now = DURING, keys = (u) => u } = {}) => ({
  v: 1,
  at: iso(now),
  experiments: {
    [x.id]: {
      at: iso(now),
      ...periods(x, now),
      teams: 2,
      failed: ['edge'],
      rows: rows.map(([unit, window, quiet, turns, usd, replies, org = 'acme', more = {}]) => ({
        unit,
        arm: assignedArm(x, keys(unit)).id,
        org,
        team: 'helix',
        window,
        quiet,
        ...Object.fromEntries(COUNTS.map((c) => [c, 0])),
        turns,
        usd,
        replies,
        accepted: replies,
        ...more,
      })),
    },
  },
});

describe('experiments against their past: each arm against its own', () => {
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

  it('sets each arm of the quiet experiment against its own channels\' past, while quiet and awake', () => {
    // The quiet arm's channels cost twice the baseline's before; both halve while quiet in the
    // window, but the quiet arm's go to nothing. The window is 2 days, the past 14.
    const rows = [
      [A1, false, true, 14, 14, 2], [A1, true, true, 1, 1, 1], [A1, true, false, 4, 4, 2],
      [A2, false, true, 14, 14, 2], [A2, true, true, 1, 1, 0], [A2, false, false, 7, 7, 1],
      [Q1, false, true, 28, 28, 2], [Q1, true, false, 4, 4, 2],
      [Q2, false, true, 28, 28, 2], [Q2, true, true, 0, 0, 0], [Q2, true, false, 2, 2, 1],
    ];
    const p = pastOf(QUIET, builtOf(QUIET, rows));
    assert.equal(p.unit, 'channel');
    assert.equal(p.judged, 'quiet');
    assert.equal(p.past.days, PAST_DAYS);
    assert.equal(p.window.days, 2);
    assert.equal(p.failed, 1);
    assert.equal(p.settled, false);
    const { all } = p.strata;
    assert.deepEqual(Object.keys(all.arms), ['always', 'quiet']);
    const a = all.arms.always;
    assert.equal(a.units, 2);
    assert.deepEqual([a.past.units, a.window.units], [2, 2]);
    assert.deepEqual([a.past.usd, a.window.usd, a.past.turns, a.window.turns, a.past.replies,
      a.window.replies], [35, 6, 35, 6, 5, 3]);
    close(a.past.usdPerUnitDay, 35 / 2 / 14);
    close(a.window.usdPerUnitDay, 6 / 2 / 2);
    close(a.change.usd.change, (6 / 2) / (35 / 14) - 1);
    close(a.change.per.change, (6 / 3) / (35 / 5) - 1);
    const q = all.arms.quiet;
    close(q.change.usd.change, (6 / 2) / (56 / 14) - 1);
    // The quiet arm's change over the baseline's: the days cancel.
    close(all.did.usd.change, (6 / 56) / (6 / 35) - 1);
    close(all.did.turns.change, (6 / 56) / (6 / 35) - 1);
    close(all.did.per.change, ((6 / 3) / (56 / 4)) / ((6 / 3) / (35 / 5)) - 1);
    assert.ok(all.did.usd.lo < all.did.usd.change && all.did.usd.hi > all.did.usd.change);
    // While quiet, the quiet arm's agents took nothing in the window: −100%, no interval.
    const { quiet } = p.strata;
    assert.deepEqual(quiet.arms.quiet.change.usd, { change: -1, lo: null, hi: null });
    assert.deepEqual(quiet.did.usd, { change: -1, lo: null, hi: null });
    assert.equal(quiet.did.per, null);
    // While awake: the past's A2 only, of the baseline's.
    assert.equal(p.strata.awake.arms.always.units, 2);
    const awake = p.strata.awake.arms.always;
    assert.deepEqual([awake.past.units, awake.window.units], [1, 1]);
    close(p.strata.awake.arms.always.past.usd, 7);
  });

  it('sets an experiment by thread against its threads\' past, new and old threads alike', () => {
    const [f1, f2, f3] = threadsOf(WRAPUP, 'daily');
    const [n1, n2, n3] = threadsOf(WRAPUP, 'none');
    const k = (key) => ({ knowledge: 2, calls: 10, errors: key === n1 ? 3 : 1 });
    // Threads over before the window, threads begun in it, threads in both.
    const rows = [
      [f1, false, false, 14, 14, 2, 'acme', k(f1)], [f1, true, false, 2, 2, 1, 'acme', k(f1)],
      [f2, false, false, 14, 14, 2, 'acme', k(f2)],
      [f3, true, false, 2, 2, 1, 'acme', k(f3)],
      [n1, false, false, 14, 14, 2, 'acme', k(n1)], [n1, true, false, 1, 1, 1, 'acme', k(n1)],
      [n2, false, false, 14, 14, 2, 'acme', k(n2)],
      [n3, true, false, 1, 1, 0, 'acme', k(n3)],
    ];
    const p = pastOf(WRAPUP, builtOf(WRAPUP, rows));
    assert.equal(p.unit, 'thread');
    assert.equal(p.judged, 'all');
    assert.deepEqual(Object.keys(p.strata), ['all']);
    const { daily, none } = p.strata.all.arms;
    assert.deepEqual([daily.units, daily.past.units, daily.window.units], [3, 2, 2]);
    close(daily.change.usd.change, (4 / 2) / (28 / 14) - 1);
    close(none.change.usd.change, (2 / 2) / (28 / 14) - 1);
    close(p.strata.all.did.usd.change, (2 / 28) / (4 / 28) - 1);
    // The share of tool calls that failed: (3 + 1) of 20 in the window, (3 + 1) of 20 before.
    close(none.window.errorRate, 4 / 20);
    close(none.change.errors.change, 0);
    // The knowledge filed a day: 4 in two days, 4 in fourteen.
    close(none.window.perDay.knowledge, 2);
    close(none.past.perDay.knowledge, 4 / 14);
    close(none.change.knowledge.change, 2 / (4 / 14) - 1);
    close(p.strata.all.did.knowledge.change, 0);
    // Without each arm's largest thread by cost, both periods.
    assert.deepEqual(p.strata.all.left.daily, { org: 'acme', share: 16 / 32 });
  });

  it('judges an experiment measured by accepted drafts by those, of its customers', () => {
    const names = ['acme', 'globex', 'hooli', 'initech', 'umbrella', 'wayne', 'stark', 'wonka'];
    const [o1, o2] = names.filter((o) => assignedArm(DREAM, o).id === 'off');
    const [d1o, d2o] = names.filter((o) => assignedArm(DREAM, o).id === 'dream');
    const now = Date.parse(DREAM.from) + 14 * DAY;
    // Both periods alike, but the dream arm's accepted drafts double in the window.
    const both = (org, accepted) => [
      [org, false, false, 10, 10, 4, org, { accepted: 2 }],
      [org, true, false, 10, 10, 4, org, { accepted }],
    ];
    const rows = [...both(o1, 2), ...both(o2, 2), ...both(d1o, 4), ...both(d2o, 4)];
    const p = pastOf(DREAM, builtOf(DREAM, rows, { now }));
    assert.equal(p.unit, 'org');
    assert.equal(p.measure, 'drafts');
    // Half the cost per accepted draft in the dream arm, the same in the other.
    close(p.strata.all.arms.off.change.per.change, 0);
    close(p.strata.all.did.per.change, -0.5);
    close(p.strata.all.arms.dream.window.perAccepted, 20 / 8);
    // A customer is its own largest customer.
    assert.deepEqual(p.strata.all.left.off, { org: o1, share: 0.5 });
  });

  it('shows how much of an arm\'s cost its largest unit and customer carry, and the result without it', () => {
    const rows = [
      // The baseline: one big channel, of its own customer, and two small ones.
      [A1, false, true, 80, 80, 4, 'big'], [A1, true, true, 4, 4, 1, 'big'],
      [A2, false, true, 10, 10, 2], [A2, true, true, 2, 2, 1],
      [A3, false, true, 10, 10, 2], [A3, true, true, 2, 2, 1],
      [Q1, false, true, 20, 20, 2], [Q1, true, true, 1, 1, 1],
      [Q2, false, true, 20, 20, 2], [Q2, true, true, 1, 1, 1],
      [Q3, false, true, 20, 20, 2], [Q3, true, true, 1, 1, 1],
    ];
    const p = pastOf(QUIET, builtOf(QUIET, rows));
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
    const big = pastOf(QUIET, builtOf(QUIET, rows), (r) => r.org === 'big');
    assert.equal(big.strata.quiet.arms.always.units, 1);
    assert.equal(big.strata.quiet.arms.quiet.units, 0);
    assert.equal(big.strata.quiet.did.usd, null);
    assert.equal(pastOf(QUIET, null), null);
    assert.equal(pastOf(PROMPT, builtOf(QUIET, rows)), null);
    // Before the window has anything: no change.
    const start = pastOf(QUIET, builtOf(QUIET, rows, { now: FROM }));
    assert.equal(start.strata.all.did.usd, null);
    assert.equal(start.strata.all.arms.always.change.usd, null);
  });

  it('comes with every experiment set against its past on the dashboard, of what is picked', async () => {
    const db = d1({ teams: [{ slug: 'helix', name: 'Helix' }] });
    const [full] = threadsOf(PROMPT, 'full');
    const [short] = threadsOf(PROMPT, 'short');
    const stored = (x, rows, keys) => {
      const b = builtOf(x, rows, { keys });
      const part = b.experiments[x.id];
      return [x.id, { ...part, rows: part.rows.map((r) => COLUMNS.map((c) => (typeof r[c] === 'boolean' ? Number(r[c]) : r[c]))) }];
    };
    const keyOf = [full, short];
    const CHANNELS = fakeBucket({
      [SNAPSHOT_KEY]: JSON.stringify({
        v: 1,
        at: iso(DURING),
        columns: COLUMNS,
        experiments: Object.fromEntries([
          stored(QUIET, [
            [A1, false, false, 14, 14, 2], [A1, true, false, 2, 2, 1],
            [Q1, false, false, 14, 14, 2], [Q1, true, false, 1, 1, 1],
          ]),
          stored(PROMPT, [
            [0, false, false, 14, 14, 2], [0, true, false, 2, 2, 1],
            [1, false, false, 14, 14, 2], [1, true, false, 4, 4, 1],
          ], (u) => keyOf[u]),
        ]),
      }),
    });
    db.sqlite.prepare(`INSERT INTO cogs_usage (day, source, service, metric, detail, org, team,
        quantity, updated_at) VALUES (?, 'meter', 'bedrock', 'input_tokens', ?, 'acme', 'helix', 1e6, ?)`)
      .run(iso(DURING).slice(0, 10), 'us.anthropic.claude-opus-5-5#quiet=always#prompt=full#wrapup=daily', iso(DURING));
    const url = (q) => new URL(`https://inbox.example/api/admin/cogs?experiments=arms&${q}`);
    const env = { DB: db, CHANNELS, ...MEMORY };
    const r = await cogsReport(env, url(`from=${iso(FROM).slice(0, 10)}`), { now: DURING });
    const of = (report, id) => report.experiments.find((e) => e.id === id);
    close(of(r, 'quiet').past.strata.all.did.usd.change, (1 / 14) / (2 / 14) - 1);
    close(of(r, 'prompt').past.strata.all.did.usd.change, (4 / 14) / (2 / 14) - 1);
    assert.equal(of(r, 'prompt').past.stale, false);
    // Not built yet: said so.
    assert.deepEqual(of(r, 'wrapup').past, { missing: 'building' });
    const other = await cogsReport(env, url(`from=${iso(FROM).slice(0, 10)}&org=globex`), { now: DURING });
    assert.equal(of(other, 'quiet')?.past?.strata.all.arms.always.units ?? 0, 0);
    // Without the agents' memory, nor a build: why not. With a build it no longer makes: stale
    // once it missed one, not before, nor where it was built for good.
    const none = await cogsReport({ DB: db }, url(`from=${iso(FROM).slice(0, 10)}`), { now: DURING });
    assert.deepEqual(of(none, 'prompt').past, { missing: 'memory' });
    const kept = { DB: db, CHANNELS };
    const soon = await cogsReport(kept, url(`from=${iso(FROM).slice(0, 10)}`), { now: DURING + H });
    assert.equal(of(soon, 'prompt').past.stale, false);
    const later = await cogsReport(kept, url(`from=${iso(FROM).slice(0, 10)}`), { now: DURING + 3 * H });
    assert.equal(of(later, 'prompt').past.stale, true);
  });
});
