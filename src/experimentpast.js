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

import {
  MAX_QUERY_ROWS, memoryEnabled, noSuchUser, provisionTeam, queryAs,
} from './agent/memorydb.js';
import { ACTION_TOOLS } from './agentactions.js';
import {
  assignedArm, EXPERIMENTS, QUIET, unitOf,
} from './experiments.js';
import { QUIET_DAYS } from './quiet.js';

/*
 * The experiments against their past (those with `past`, src/experiments.js; docs/ARCHITECTURE.md,
 * "How an experiment is set against its past"). An experiment's arm is a function of its unit's key
 * (a thread's, a customer's, a channel's: `unitOf`, `assignedArm`), so a unit has its arm for the
 * days before the window too, and each arm can be set against its own units' PAST_DAYS before it
 * (src/cogs/report.js `pastOf`): what the arms differed in before the experiment did anything
 * cancels out, and so does what changed for everyone between the two periods.
 *
 * Per experiment, unit, customer, team, period (`window` or not) and, for the quiet experiment,
 * whether the channel was quiet at the hour (`quiet`, STRATIFIED): the thread agents' turns (what
 * they were told, `pi.user`), what their model cost (`pi.assistant`, pi's catalog prices), their
 * tool calls and those that failed, and those that did not fail of the tools that stand for
 * knowledge filed, resolutions and follow-ups (ACTION_TOOLS, src/agentactions.js), from their
 * transcripts in the agents' memory (src/agent/memorydb.js, as each team's user: no other record
 * has a thread's cost, nor what the agents did before `agent_actions` began); and the replies (a
 * draft the agent started then, which a person sent, whenever, `accepted`; or a post of the
 * agent's own), from `draft_events`. Read the same way for both periods, so that what differs
 * between them hits both arms alike. A unit with nothing in a period is not in it: a thread that
 * began in the window has no past. Quiet is as src/quiet.js has it, but from the record, to the
 * hour, for the past too: no message, nor app post, in the channel for QUIET_DAYS by someone who
 * uses the inbox now (migration 0133's backfill).
 *
 * A team's memory is read in two ways, each added up in ClickHouse and read a page at a time: by
 * agent and slot (`by: 'agent'`), for the experiments by thread and by customer (a customer's
 * knowledge-base agents too, which dream); the slots are the periods' edges, so that a row is what
 * an agent did in a stretch inside one period of every experiment. And by channel and hour (`by:
 * 'channel'`), for the quiet experiment, whose quiet is the channel's and changes by the hour.
 *
 * The five-minute cron builds it all once it is STALE_MS old, from when the first window opens; an
 * experiment for the last time once SETTLE_MS after its window closed, with every team read (else
 * again hourly, for RETRY_MS), which is then kept as it is and not read again (`settled`;
 * SNAPSHOT_KEY, in the CHANNELS bucket). The dashboard only reads it. A team whose memory could
 * not be read is named in an experiment's `failed`, its units short.
 */

export const SNAPSHOT_KEY = 'snapshots/experiment-pasts.json';
const VERSION = 1;
/** The days before the window each arm is set against. */
export const PAST_DAYS = 14;
/** How old the comparison gets before the cron builds it again. */
export const STALE_MS = 60 * 60 * 1000;
/** How long after a window closes its last build waits, for the last transcripts. */
export const SETTLE_MS = 60 * 60 * 1000;
/** How long a last build that could not read every team is built again, hourly, before it stays. */
export const RETRY_MS = 24 * 60 * 60 * 1000;
/** The experiments set against their past. */
export const PASTS = EXPERIMENTS.filter((x) => x.past);
/** Those whose rows are split by whether their channel was quiet at the hour: the quiet one. */
export const STRATIFIED = new Set([QUIET.id]);
/** What a row counts. */
export const COUNTS = ['turns', 'usd', 'replies', 'accepted', 'calls', 'errors', ...Object.keys(ACTION_TOOLS)];
/** A stored row's columns: its unit (the experiment's n-th), arm, customer, team, period, quiet. */
export const COLUMNS = ['unit', 'arm', 'org', 'team', 'window', 'quiet', ...COUNTS];
/**
 * Rows a page of a team's memory, at most: under the reader profile's MAX_QUERY_ROWS, and so that
 * a page of the longest thread keys (Teams') stays under what queryAs answers whole
 * (MAX_QUERY_BYTES); a page that does not is asked again in halves, down to MIN_PAGE.
 */
const PAGE = Math.min(MAX_QUERY_ROWS, 200);
const MIN_PAGE = 25;
/** The teams whose memory is read at once. */
const AT_ONCE = 4;

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const QUIET_MS = QUIET_DAYS * DAY_MS;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

const iso = (ms) => new Date(ms).toISOString();
/** A time as ClickHouse compares it with a DateTime64 in UTC. */
const chTime = (ms) => iso(ms).replace('T', ' ').replace('Z', '');
/** The hour of a D1 time (`YYYY-MM-DDTHH…`), as ms. */
const hourOf = (at) => Date.parse(`${String(at).slice(0, 13)}:00:00Z`);
/** A ClickHouse string. */
const quote = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** The periods compared: the window so far (to `now`), and the PAST_DAYS before it. */
export function periods(experiment, now = Date.now()) {
  const from = Date.parse(experiment.from);
  const until = Math.min(now, Date.parse(experiment.until));
  return {
    past: { from: iso(from - PAST_DAYS * DAY_MS), until: iso(from) },
    window: { from: iso(from), until: iso(Math.max(from, until)) },
  };
}

/**
 * Whether an experiment's comparison (`part`) was built for good: SETTLE_MS after its window, with
 * every team read, or RETRY_MS after it whatever failed.
 */
export function settled(experiment, part) {
  const at = Date.parse(part?.at || '');
  const end = Date.parse(experiment.until);
  return at >= end + SETTLE_MS && (!part.failed?.length || at >= end + RETRY_MS);
}

/**
 * The query of a page (`limit` rows from `offset`) of what a team's agents did in [since, until)
 * (ms): by agent (every agent, the knowledge bases' too) and slot, the latest of `slots` at or
 * before the hour (`by: 'agent'`); or by channel and hour, the threads' agents only (`by:
 * 'channel'`). Per customer too, and as COUNTS has them but the replies.
 */
export function memorySql(team, {
  since, until, by = 'agent', slots = [],
}, limit, offset) {
  const hour = 'toUnixTimestamp(toStartOfHour(at))';
  const slot = by === 'agent'
    ? `arrayMax(arrayFilter(s -> s <= ${hour}, [${slots.map((s) => Math.floor(s / 1000)).join(', ')}]))`
    : hour;
  const unit = by === 'agent' ? 'agent' : 'channel';
  const only = by === 'agent' ? '' : " AND NOT startsWith(agent, 'kb:') AND channel != ''";
  const done = Object.entries(ACTION_TOOLS).map(([k, tools]) => `countIf(kind = 'pi.tool-result'
        AND NOT is_error AND tool_name IN (${tools.map(quote).join(', ')})) AS ${k}`);
  return `SELECT ${unit} AS unit, org, ${slot} AS hour,
      countIf(kind = 'pi.user') AS turns, round(sumIf(cost, kind = 'pi.assistant'), 6) AS usd,
      countIf(kind = 'pi.tool-result') AS calls,
      countIf(kind = 'pi.tool-result' AND is_error) AS errors,
      ${done.join(',\n      ')}
    FROM entries FINAL
    WHERE team = '${team}' AND at >= toDateTime64('${chTime(since)}', 3, 'UTC')
      AND at < toDateTime64('${chTime(until)}', 3, 'UTC')
      AND kind IN ('pi.user', 'pi.assistant', 'pi.tool-result')${only}
    GROUP BY unit, org, hour ORDER BY unit, org, hour LIMIT ${limit} OFFSET ${offset}`;
}

/** The memory's counts of a row, in memorySql's order after the unit, customer and hour. */
const READ = ['turns', 'usd', 'calls', 'errors', ...Object.keys(ACTION_TOOLS)];

/**
 * What a team's agents did (`memorySql`) as the team's user, a page at a time:
 * `[{ agent | channel, org, team, hour, ...counts }]`, `hour` the slot's or the hour's start (ms).
 * A team without its user gets it (`provisionTeam`), as an agent's first query does. A row read
 * twice (rows written meanwhile move the pages) is one. Throws on any other refusal, and on a page
 * cut short even at MIN_PAGE.
 */
export async function memoryUse(env, team, reading, { fetch: fetchFn = fetch } = {}) {
  if (!SLUG.test(String(team || ''))) {
    throw new Error('not a team slug');
  }
  const key = reading.by === 'channel' ? 'channel' : 'agent';
  const out = new Map();
  let provisioned = false;
  let page = PAGE;
  for (let offset = 0; ;) {
    const sql = memorySql(team, reading, page, offset);
    // eslint-disable-next-line no-await-in-loop
    let res = await queryAs(env, team, sql, { fetch: fetchFn });
    if (!res.ok && noSuchUser(res.text) && !provisioned) {
      provisioned = true;
      // eslint-disable-next-line no-await-in-loop
      await provisionTeam(env, team, { fetch: fetchFn });
      // eslint-disable-next-line no-await-in-loop
      res = await queryAs(env, team, sql, { fetch: fetchFn });
    }
    if (res.ok && res.truncated && page > MIN_PAGE) {
      page = Math.max(MIN_PAGE, Math.floor(page / 2));
      // eslint-disable-next-line no-continue
      continue;
    }
    if (!res.ok || res.truncated) {
      throw new Error(res.ok ? 'a page cut short' : (/Code: \d+/.exec(res.text) || ['refused'])[0]);
    }
    const lines = res.text.split('\n').slice(1).filter(Boolean);
    for (const line of lines) {
      const [unit, org, hour, ...counts] = line.split('\t');
      out.set(`${unit}\u0000${org}\u0000${hour}`, {
        [key]: unit,
        org,
        team,
        hour: Number(hour) * 1000,
        ...Object.fromEntries(READ.map((k, i) => [k, Number(counts[i]) || 0])),
      });
    }
    if (lines.length < page) {
      return [...out.values()];
    }
    offset += page;
  }
}

/**
 * The hours in [since, until) (ms) in which someone who uses the inbox now posted in each channel:
 * a message of theirs, or an app post from the inbox, as migration 0133 read them. A channel id to
 * its hours, ascending.
 */
export async function inboxHours(env, since, until) {
  const { results } = await env.DB.prepare(`SELECT channel_id, substr(at, 1, 13) AS hour FROM (
      SELECT m.channel_id, m.at FROM messages m
      WHERE m.at >= ?1 AND m.at < ?2 AND m.deleted = 0
        AND m.person IN (SELECT person FROM watermarks WHERE via = 'open')
      UNION ALL
      SELECT channel_id, at FROM app_posts WHERE at >= ?1 AND at < ?2
    ) GROUP BY 1, 2`).bind(iso(since), iso(until)).all();
  const out = new Map();
  for (const r of results || []) {
    const id = String(r.channel_id);
    (out.get(id) || out.set(id, []).get(id)).push(hourOf(r.hour));
  }
  for (const hours of out.values()) {
    hours.sort((a, b) => a - b);
  }
  return out;
}

/**
 * The agents' replies in [since, until) (ms), as the dashboard counts an arm's (src/cogs/report.js
 * `experimentDrafts`): a draft the agent started then, which a person sent (`accepted`) or the
 * agent itself, whenever; a post of the agent's own then. By their thread, its channel, customer,
 * team and hour (the draft's start, the post's time): `[{ thread, channel, org, team, hour,
 * replies, accepted }]`.
 */
export async function replyHours(env, since, until) {
  const { results } = await env.DB.prepare(`SELECT e.thread, t.channel_id AS channel, e.org,
      e.team, substr(CASE WHEN e.action = 'posted' THEN e.at ELSE e.draft END, 1, 13) AS hour,
      COUNT(*) AS replies, SUM(e.action = 'sent' AND e.by_agent = 0) AS accepted
    FROM draft_events e LEFT JOIN threads t ON t.thread = e.thread
    WHERE (e.action = 'sent' AND e.origin_agent = 1 AND e.draft >= ?1 AND e.draft < ?2)
      OR (e.action = 'posted' AND e.by_agent = 1 AND e.at >= ?1 AND e.at < ?2)
    GROUP BY 1, 2, 3, 4, 5`).bind(iso(since), iso(until)).all();
  return (results || []).map((r) => ({
    thread: String(r.thread),
    channel: r.channel ? String(r.channel) : '',
    org: r.org || '',
    team: r.team || '',
    hour: hourOf(r.hour),
    replies: Number(r.replies) || 0,
    accepted: Number(r.accepted) || 0,
  }));
}

/**
 * Whether a channel whose inbox posts were in `hours` (ascending, ms) was quiet in the hour `t`: no
 * post in it, nor in the QUIET_DAYS before it (a post's hour wakes the channel for the whole hour;
 * the turns it brings come after it).
 */
export function quietAt(hours, t) {
  let lo = 0;
  let hi = (hours || []).length;
  // The first post after the hour: the one before it is the hour's latest.
  while (lo < hi) {
    const mid = (lo + hi) >> 1; // eslint-disable-line no-bitwise
    if (hours[mid] <= t) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo === 0 || hours[lo - 1] <= t - QUIET_MS;
}

/**
 * An experiment's rows from what was read: `use` (memoryUse's, of the reading it needs) and
 * `replies` (replyHours'), by unit (`unitOf`: a thread's agent, a customer, a channel; the n-th
 * the experiment met), its arm (units in none are left out: a knowledge base in an experiment by
 * thread), customer, team, period and, for one in STRATIFIED, whether the channel was quiet at
 * the hour (`posts`, inboxHours'). `[{ unit, arm, org, team, window, quiet, ...COUNTS }]`.
 */
export function rowsOf(experiment, { use, replies, posts = new Map() }, { past, window }) {
  const byQuiet = STRATIFIED.has(experiment.id);
  const units = new Map();
  const cells = new Map();
  const [pastFrom, from, until] = [past.from, window.from, window.until].map((t) => Date.parse(t));
  const cellOf = (r, key) => {
    const arm = key ? assignedArm(experiment, key)?.id : null;
    const inWindow = r.hour >= from && r.hour < until;
    if (!arm || (!inWindow && !(r.hour >= pastFrom && r.hour < from))) {
      return null;
    }
    if (!units.has(key)) {
      units.set(key, units.size);
    }
    const unit = units.get(key);
    const quiet = byQuiet && quietAt(posts.get(r.channel), r.hour);
    const k = [unit, r.org || '', r.team || '', inWindow, quiet].join('\u0000');
    return cells.get(k) || cells.set(k, {
      unit,
      arm,
      org: r.org || '',
      team: r.team || '',
      window: inWindow,
      quiet,
      ...Object.fromEntries(COUNTS.map((c) => [c, 0])),
    }).get(k);
  };
  for (const r of use) {
    const c = cellOf(r, unitOf(experiment, { name: r.agent, org: r.org, channel: r.channel }));
    for (const k of c ? READ : []) {
      c[k] += r[k] || 0;
    }
  }
  for (const r of replies) {
    const c = cellOf(r, unitOf(experiment, { name: r.thread, org: r.org, channel: r.channel }));
    if (c) {
      c.replies += r.replies;
      c.accepted += r.accepted;
    }
  }
  return [...cells.values()];
}

/** A row as it is stored: its COLUMNS, the periods as 0 and 1, the cost to a millionth. */
const stored = (r) => COLUMNS.map((c) => {
  if (typeof r[c] === 'boolean') {
    return Number(r[c]);
  }
  return c === 'usd' ? Math.round(r.usd * 1e6) / 1e6 : r[c];
});

/** Runs `fn` over `items`, `n` at a time. */
async function pool(items, n, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => {
    while (queue.length) {
      // eslint-disable-next-line no-await-in-loop
      await fn(queue.shift());
    }
  }));
}

/**
 * The comparison at `now` (see above): `{ v, at, columns, experiments }`, an experiment's
 * `{ at, past, window, teams, failed, rows }` (rows as COLUMNS), every team's memory read as its
 * user, `failed` the teams whose could not be. Of `previous` (the last build), an experiment built
 * for good (`settled`) is kept as it was; one whose window has not opened is not built.
 */
export async function buildPasts(env, now = Date.now(), {
  fetch: fetchFn = fetch, previous = null,
} = {}) {
  const kept = Object.fromEntries(PASTS.map((x) => [x.id, previous?.experiments?.[x.id]])
    .filter(([id, part]) => settled(PASTS.find((x) => x.id === id), part)));
  const plans = PASTS.filter((x) => !kept[x.id] && now >= Date.parse(x.from))
    .map((x) => ({ x, ...periods(x, now) }));
  const out = {
    v: VERSION, at: iso(now), columns: COLUMNS, experiments: { ...kept },
  };
  if (!plans.length) {
    return out;
  }
  const span = (list) => list.length && {
    since: Math.min(...list.map((p) => Date.parse(p.past.from))),
    until: Math.max(...list.map((p) => Date.parse(p.window.until))),
  };
  const byChannel = plans.filter((p) => p.x.unit === 'channel');
  const byAgent = plans.filter((p) => p.x.unit !== 'channel');
  const readings = [
    byAgent.length && {
      by: 'agent',
      ...span(byAgent),
      slots: [...new Set(byAgent.flatMap((p) => [p.past.from, p.window.from, p.window.until])
        .map((t) => Date.parse(t)))].sort((a, b) => a - b),
    },
    byChannel.length && { by: 'channel', ...span(byChannel) },
  ].filter(Boolean);
  const all = span(plans);
  const quiet = span(byChannel.filter((p) => STRATIFIED.has(p.x.id)));
  const [teams, posts, replies] = await Promise.all([
    env.DB.prepare('SELECT slug FROM teams ORDER BY slug').all()
      .then((r) => (r.results || []).map((t) => t.slug).filter((s) => SLUG.test(String(s)))),
    quiet ? inboxHours(env, quiet.since - QUIET_MS, quiet.until) : new Map(),
    replyHours(env, all.since, all.until),
  ]);
  const use = { agent: [], channel: [] };
  const failed = [];
  await pool(teams, AT_ONCE, async (team) => {
    try {
      const read = [];
      for (const reading of readings) {
        // eslint-disable-next-line no-await-in-loop
        read.push([reading.by, await memoryUse(env, team, reading, { fetch: fetchFn })]);
      }
      // All of a team's or none.
      for (const [by, rows] of read) {
        use[by].push(...rows);
      }
    } catch (e) {
      failed.push(team);
      console.log(JSON.stringify({
        route: 'cron', pasts: 'team failed', team, error: e.message,
      }));
    }
  });
  failed.sort();
  for (const p of plans) {
    const rows = rowsOf(p.x, {
      use: p.x.unit === 'channel' ? use.channel : use.agent, replies, posts,
    }, p);
    out.experiments[p.x.id] = {
      at: out.at,
      past: p.past,
      window: p.window,
      teams: teams.length,
      failed,
      rows: rows.map(stored),
    };
  }
  return out;
}

/** The last build as it is stored, or null (none yet, no bucket, another version). */
async function readStored(env) {
  const obj = env.CHANNELS && await env.CHANNELS.get(SNAPSHOT_KEY).catch(() => null);
  if (!obj) {
    return null;
  }
  try {
    const built = JSON.parse(await obj.text());
    return built && built.v === VERSION && built.experiments ? built : null;
  } catch {
    return null;
  }
}

/** The experiments built for good, as the object's metadata names them. */
const doneIds = () => PASTS.map((x) => x.id).join(',');

/**
 * The cron (src/schedule.js: every five minutes, in turn with the tick's other heavy jobs): the
 * comparison again once it is STALE_MS old, from when the first window opens until every
 * experiment's was built for good (`settled`). Only where the agents' memory is set up. A failed
 * build writes nothing. Says what it built, its rows, the teams that failed and how long it took
 * (`ms`).
 */
export async function sweepPasts(env, now = Date.now(), options = {}) {
  if (!env.CHANNELS || !env.DB || !memoryEnabled(env)) {
    return { skipped: 'no memory' };
  }
  if (!PASTS.some((x) => now >= Date.parse(x.from))) {
    return { skipped: 'not yet' };
  }
  const head = await env.CHANNELS.head(SNAPSHOT_KEY);
  const at = Date.parse(head?.customMetadata?.at || '');
  if (head?.customMetadata?.done === doneIds()) {
    return { done: iso(at) };
  }
  if (now - at < STALE_MS) {
    return { fresh: iso(at) };
  }
  const start = Date.now();
  const previous = await readStored(env);
  const built = await buildPasts(env, now, { ...options, previous });
  const fresh = Object.entries(built.experiments).filter(([, part]) => part.at === built.at);
  const done = PASTS.every((x) => settled(x, built.experiments[x.id]));
  await env.CHANNELS.put(SNAPSHOT_KEY, JSON.stringify(built), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    customMetadata: { at: built.at, ...(done ? { done: doneIds() } : {}) },
  });
  return {
    built: fresh.map(([id]) => id),
    rows: fresh.reduce((n, [, part]) => n + part.rows.length, 0),
    failed: fresh[0]?.[1].failed.length || 0,
    ms: Date.now() - start,
  };
}

/**
 * The latest comparison the cron built, its rows as objects (`{ unit, arm, org, team, window,
 * quiet, ...COUNTS }`), or null (none yet, no bucket, another version).
 */
export async function readPasts(env) {
  const built = await readStored(env);
  if (!built) {
    return null;
  }
  const columns = Array.isArray(built.columns) ? built.columns : COLUMNS;
  const rowOf = (row) => {
    const r = Object.fromEntries(columns.map((c, i) => [c, row[i]]));
    return { ...r, window: Boolean(r.window), quiet: Boolean(r.quiet) };
  };
  const experiments = Object.fromEntries(Object.entries(built.experiments)
    .map(([id, part]) => [id, { ...part, rows: (part.rows || []).map(rowOf) }]));
  return { ...built, experiments };
}
