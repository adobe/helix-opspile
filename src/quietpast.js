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
import { QUIET } from './experiments.js';
import { QUIET_DAYS } from './quiet.js';

/*
 * The quiet experiment against its past (QUIET in src/experiments.js; docs/ARCHITECTURE.md, "Quiet
 * channels"). Its arms are by channel, and a few channels carry most of the agents' cost, so its
 * arms differed before it did anything. A channel's arm is a function of its id, so each arm can
 * be set against its own channels' PAST_DAYS before the window (src/cogs/report.js `quietPast`).
 *
 * Per channel, customer, team, period (`window` or not) and whether the channel was quiet at the
 * hour (`quiet`): the thread agents' turns (what they were told, `pi.user`) and what their model
 * cost (`pi.assistant`, pi's catalog prices), from their transcripts in the agents' memory
 * (src/agent/memorydb.js, as each team's user: no other record has a thread's cost); and the
 * replies (a draft a person sent, whenever, by when it was started; a post of the agent's own),
 * from `draft_events`, by their thread's channel. Quiet is as src/quiet.js has it, but from the
 * record, to the hour, for the past too: no message, nor app post, in the channel for QUIET_DAYS
 * by someone who uses the inbox now (migration 0133's backfill). The same for both periods, so
 * that what differs between them is the experiment.
 *
 * The five-minute cron builds it once it is STALE_MS old while the window is open, and once more
 * after it closed (SNAPSHOT_KEY, in the CHANNELS bucket); the dashboard only reads it. A team
 * whose memory could not be read is named in `failed`, its channels short.
 */

export const SNAPSHOT_KEY = 'snapshots/quiet-past.json';
const VERSION = 1;
/** The days before the window each arm is set against. */
export const PAST_DAYS = 14;
/** How old the comparison gets before the cron builds it again. */
export const STALE_MS = 60 * 60 * 1000;
/** How long after the window closes the last build waits, for the last transcripts. */
export const SETTLE_MS = 60 * 60 * 1000;
/**
 * Rows a page of a team's memory: under the reader profile's MAX_QUERY_ROWS, and so that a page of
 * the longest channel ids (Teams') stays under what queryAs answers whole (MAX_QUERY_BYTES).
 */
const PAGE = Math.min(MAX_QUERY_ROWS, 200);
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

/** The periods compared: the window so far (to `now`), and the PAST_DAYS before it. */
export function periods(now = Date.now()) {
  const from = Date.parse(QUIET.from);
  const until = Math.min(now, Date.parse(QUIET.until));
  return {
    past: { from: iso(from - PAST_DAYS * DAY_MS), until: iso(from) },
    window: { from: iso(from), until: iso(Math.max(from, until)) },
  };
}

/**
 * What a team's thread agents did per channel, customer and hour in [since, until) (ms), from
 * their transcripts (`entries`, deduplicated): `[{ channel, org, team, hour, turns, usd }]`, as
 * the team's user, a page at a time. A team without its user gets it (`provisionTeam`), as an
 * agent's first query does. Throws on any other refusal, and on a page cut short.
 */
export async function memoryUse(env, team, since, until, { fetch: fetchFn = fetch } = {}) {
  if (!SLUG.test(String(team || ''))) {
    throw new Error('not a team slug');
  }
  const out = [];
  let provisioned = false;
  for (let offset = 0; ; offset += PAGE) {
    const sql = `SELECT channel, org, toUnixTimestamp(toStartOfHour(at)) AS hour,
        countIf(kind = 'pi.user') AS turns, sumIf(cost, kind = 'pi.assistant') AS usd
      FROM entries FINAL
      WHERE team = '${team}' AND at >= toDateTime64('${chTime(since)}', 3, 'UTC')
        AND at < toDateTime64('${chTime(until)}', 3, 'UTC')
        AND kind IN ('pi.user', 'pi.assistant') AND NOT startsWith(agent, 'kb:') AND channel != ''
      GROUP BY channel, org, hour ORDER BY channel, org, hour LIMIT ${PAGE} OFFSET ${offset}`;
    // eslint-disable-next-line no-await-in-loop
    let res = await queryAs(env, team, sql, { fetch: fetchFn });
    if (!res.ok && noSuchUser(res.text) && !provisioned) {
      provisioned = true;
      // eslint-disable-next-line no-await-in-loop
      await provisionTeam(env, team, { fetch: fetchFn });
      // eslint-disable-next-line no-await-in-loop
      res = await queryAs(env, team, sql, { fetch: fetchFn });
    }
    if (!res.ok || res.truncated) {
      throw new Error(res.ok ? 'a page cut short' : (/Code: \d+/.exec(res.text) || ['refused'])[0]);
    }
    const lines = res.text.split('\n').slice(1).filter(Boolean);
    for (const line of lines) {
      const [channel, org, hour, turns, usd] = line.split('\t');
      out.push({
        channel,
        org,
        team,
        hour: Number(hour) * 1000,
        turns: Number(turns) || 0,
        usd: Number(usd) || 0,
      });
    }
    if (lines.length < PAGE) {
      return out;
    }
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
 * `experimentDrafts`): a draft the agent started then, which a person sent, whenever they did; a
 * post of the agent's own then. By their thread's channel, customer, team and hour (the draft's
 * start, the post's time): `[{ channel, org, team, hour, replies }]`.
 */
export async function replyHours(env, since, until) {
  const { results } = await env.DB.prepare(`SELECT t.channel_id AS channel, e.org, e.team,
      substr(CASE WHEN e.action = 'posted' THEN e.at ELSE e.draft END, 1, 13) AS hour,
      COUNT(*) AS replies
    FROM draft_events e JOIN threads t ON t.thread = e.thread
    WHERE (e.action = 'sent' AND e.origin_agent = 1 AND e.draft >= ?1 AND e.draft < ?2)
      OR (e.action = 'posted' AND e.by_agent = 1 AND e.at >= ?1 AND e.at < ?2)
    GROUP BY 1, 2, 3, 4`).bind(iso(since), iso(until)).all();
  return (results || []).filter((r) => r.channel).map((r) => ({
    channel: String(r.channel),
    org: r.org || '',
    team: r.team || '',
    hour: hourOf(r.hour),
    replies: Number(r.replies) || 0,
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
 * The comparison's rows from what was read: `use` (memoryUse's) and `replies` (replyHours'), by
 * channel, customer, team, period and whether the channel was quiet at the hour (`posts`,
 * inboxHours'). `[{ channel, org, team, window, quiet, turns, usd, replies }]`.
 */
export function rowsOf({ use, replies, posts }, { past, window }) {
  const cells = new Map();
  const [pastFrom, from, until] = [past.from, window.from, window.until].map((t) => Date.parse(t));
  const cellOf = (r) => {
    const inWindow = r.hour >= from && r.hour < until;
    if (!inWindow && !(r.hour >= pastFrom && r.hour < from)) {
      return null;
    }
    const quiet = quietAt(posts.get(r.channel), r.hour);
    const key = [r.channel, r.org || '', r.team || '', inWindow, quiet].join('\u0000');
    return cells.get(key) || cells.set(key, {
      channel: r.channel,
      org: r.org || '',
      team: r.team || '',
      window: inWindow,
      quiet,
      turns: 0,
      usd: 0,
      replies: 0,
    }).get(key);
  };
  for (const r of use) {
    const c = cellOf(r);
    if (c) {
      c.turns += r.turns;
      c.usd += r.usd;
    }
  }
  for (const r of replies) {
    const c = cellOf(r);
    if (c) {
      c.replies += r.replies;
    }
  }
  return [...cells.values()];
}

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
 * The comparison at `now` (see above): `{ v, at, past, window, teams, failed, rows }`, every team's
 * memory read as its user, `failed` the teams whose could not be.
 */
export async function buildQuietPast(env, now = Date.now(), { fetch: fetchFn = fetch } = {}) {
  const { past, window } = periods(now);
  const since = Date.parse(past.from);
  const until = Date.parse(window.until);
  const [teams, posts, replies] = await Promise.all([
    env.DB.prepare('SELECT slug FROM teams ORDER BY slug').all()
      .then((r) => (r.results || []).map((t) => t.slug).filter((s) => SLUG.test(String(s)))),
    inboxHours(env, since - QUIET_MS, until),
    replyHours(env, since, until),
  ]);
  const use = [];
  const failed = [];
  await pool(teams, AT_ONCE, async (team) => {
    try {
      use.push(...await memoryUse(env, team, since, until, { fetch: fetchFn }));
    } catch (e) {
      failed.push(team);
      console.log(JSON.stringify({
        route: 'cron', quietPast: 'team failed', team, error: e.message,
      }));
    }
  });
  return {
    v: VERSION,
    at: iso(now),
    past,
    window,
    teams: teams.length,
    failed: failed.sort(),
    rows: rowsOf({ use, replies, posts }, { past, window }),
  };
}

/**
 * The cron (src/index.js, the five-minute runs between the twenty-minute ones): the comparison
 * again once it is STALE_MS old, from when the window opens until a build SETTLE_MS after it
 * closed. Only where the agents' memory is set up. A failed build writes nothing.
 */
export async function sweepQuietPast(env, now = Date.now(), options = {}) {
  if (!env.CHANNELS || !env.DB || !memoryEnabled(env)) {
    return { skipped: 'no memory' };
  }
  if (now < Date.parse(QUIET.from)) {
    return { skipped: 'not yet' };
  }
  const head = await env.CHANNELS.head(SNAPSHOT_KEY);
  const at = Date.parse(head?.customMetadata?.at || '');
  if (at >= Date.parse(QUIET.until) + SETTLE_MS) {
    return { done: iso(at) };
  }
  if (now - at < STALE_MS) {
    return { fresh: iso(at) };
  }
  const built = await buildQuietPast(env, now, options);
  await env.CHANNELS.put(SNAPSHOT_KEY, JSON.stringify(built), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    customMetadata: { at: built.at },
  });
  return { built: built.rows.length, failed: built.failed.length };
}

/** The latest comparison the cron built, or null (none yet, no bucket, another version). */
export async function readQuietPast(env) {
  const obj = env.CHANNELS && await env.CHANNELS.get(SNAPSHOT_KEY).catch(() => null);
  if (!obj) {
    return null;
  }
  try {
    const built = JSON.parse(await obj.text());
    return built && built.v === VERSION ? built : null;
  } catch {
    return null;
  }
}
