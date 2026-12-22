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
  costOf, isStock, metricOf, priceList, serviceOf, SERVICES, unitPrice, VOLUME,
} from './prices.js';
import { dayOf, HOUR_DAYS } from './rollup.js';
import { modelRuns } from '../modelruns.js';
import {
  assignedArm, BY_DRAFTS, EXPERIMENTS, QUIET, tagsOf, unitOf,
} from '../experiments.js';
import { draftCounts, draftsSince, openDrafts } from '../draftevents.js';
import { TOOL_CALLS, TOOL_ERRORS, TOOL_METRICS } from '../agent/toolcount.js';
import { ACTION_TOOLS, ACTIONS } from '../agentactions.js';
import { memoryEnabled } from '../agent/memorydb.js';
import { windowThreads } from '../experimentstates.js';
import { experimentOutcomes, noOutcomes } from '../experimentoutcomes.js';
import { experimentImpact } from '../impact.js';
import {
  COUNTS, PASTS, readPasts, settled, STALE_MS, STRATIFIED,
} from '../experimentpast.js';

/*
 * The COGS dashboard's numbers (`GET /api/admin/cogs`, the admin team): what the days from `from`
 * to `to` cost at list prices, from `cogs_usage` (src/cogs/rollup.js).
 *
 * Flow (requests, rows, tokens) costs what it used in the period. The estimates (a month at this
 * rate, per message and per thread) only count from the first whole day every source has counted
 * (`estimateWindow`): the day the newest one started is partial, and before it, the period had
 * messages but not all of their cost. A month at this rate divides by the time the window has had
 * so far (today's hours, not a whole day); per message and per thread by the window's messages
 * and new threads, in what is selected. Stock (bytes,
 * vectors, the plan) costs a month: each series' average over the days it was measured, at its
 * price per month.
 *
 * Shared costs (work for nobody in particular: the inbox's lists, the cron, the buckets) are
 * spread over the customers and teams by their share of the period's messages (`allocate`, the
 * default; `allocate=none` keeps them as "Shared"), a team's own shared costs over its customers.
 * Filters (customer, team, service) apply after that, so a customer's cost includes its share.
 *
 * D1 adds the days up (a row per series for the period, however long), and the chart's columns
 * without the customers (but for those picked, and the shared rows by team), so the answer stays
 * small for a long period too. The three sources count different metrics, so they add up.
 *
 * The chart has about as many columns whatever the period (`chartUnit`): an hour each for a week
 * or less (from `cogs_hours`, while it has the hours), a day each up to DAILY_DAYS, a week (from
 * Monday, UTC) each for longer. Its columns are by service, and by customer or team too when
 * asked (`by`): the customers the CHART_GROUPS biggest of what is selected, the rest as OTHER.
 */

const MAX_DAYS = 400;
const DEFAULT_DAYS = 30;
/** The longest period charted by the hour, and by the day. */
const HOURLY_DAYS = 7;
const DAILY_DAYS = 45;
const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SHARED = '';
/** What the chart can be by, as well as by service: customers or teams. */
const BY = ['services', 'orgs', 'teams'];
/** The most customers the chart has apiece; the rest are OTHER, together. */
export const CHART_GROUPS = 10;
export const OTHER = '(other)';

const ms = (day) => Date.parse(`${day}T00:00:00Z`);
/** A list parameter; `(shared)` (a customer) and `(none)` (a team) stand for the shared rows. */
export const csv = (v) => [...new Set(String(v || '').split(',').map((s) => s.trim()).filter(Boolean)
  .map((s) => (s === '(shared)' || s === '(none)' ? SHARED : s)))];

/** The period asked for: `from` and `to`, both included, at most MAX_DAYS. */
export function period(url, now = Date.now()) {
  const today = dayOf(now);
  const asked = (k) => (DAY.test(url.searchParams.get(k) || '') ? url.searchParams.get(k) : null);
  let to = asked('to') || today;
  let from = asked('from') || dayOf(ms(to) - (DEFAULT_DAYS - 1) * DAY_MS);
  if (from > to) {
    [from, to] = [to, from];
  }
  const days = Math.round((ms(to) - ms(from)) / DAY_MS) + 1;
  if (days > MAX_DAYS) {
    return { from: dayOf(ms(to) - (MAX_DAYS - 1) * DAY_MS), to, days: MAX_DAYS };
  }
  return { from, to, days };
}

/**
 * How long the chart's columns are for the period: `hour`, `day` or `week`. By the hour only while
 * `cogs_hours` has the period's hours (the rollup keeps them for HOUR_DAYS, backfills one less).
 */
export function chartUnit({ from, days }, now = Date.now()) {
  if (days <= HOURLY_DAYS && from >= dayOf(now - (HOUR_DAYS - 1) * DAY_MS)) {
    return 'hour';
  }
  return days <= DAILY_DAYS ? 'day' : 'week';
}

const pad = (n) => String(n).padStart(2, '0');
/**
 * The part of the period the estimates count, `{ from, days }`: from the first whole day of the
 * source that started last (`since`: each source's first day), up to `now` (`days`, fractional).
 * Null when the period ends before it.
 */
export function estimateWindow({ from, to }, since, now = Date.now()) {
  const firsts = Object.values(since || {}).filter((d) => DAY.test(d || ''));
  const whole = firsts.length ? dayOf(ms(firsts.sort().at(-1)) + DAY_MS) : from;
  const start = whole > from ? whole : from;
  const days = (Math.min(now, ms(to) + DAY_MS) - ms(start)) / DAY_MS;
  return start <= to && days > 0 ? { from: start, days } : null;
}

/** The Monday of `day`'s week (UTC). */
const mondayOf = (day) => dayOf(ms(day) - ((new Date(ms(day)).getUTCDay() + 6) % 7) * DAY_MS);

/**
 * The chart's columns, `{ at, services }` (and `until`, a week's last day): an hour's `at` is
 * `YYYY-MM-DDTHH:00:00Z`, up to the hour of `now`; a day's and a week's `YYYY-MM-DD`, a week cut
 * to the period. `costs` maps a day (and hour, `YYYY-MM-DD HH`) to its costs per service (or
 * customer, or team: `services` is then theirs).
 */
export function columns(unit, from, to, costs, now = Date.now()) {
  const out = [];
  const take = (key) => costs.get(key) || {};
  if (unit === 'hour') {
    for (let d = from; d <= to; d = dayOf(ms(d) + DAY_MS)) {
      for (let h = 0; h < 24 && ms(d) + h * HOUR_MS <= now; h += 1) {
        out.push({ at: `${d}T${pad(h)}:00:00Z`, services: take(`${d} ${pad(h)}`) });
      }
    }
    return out;
  }
  for (let d = from; d <= to; d = dayOf(ms(d) + DAY_MS)) {
    if (unit === 'day') {
      out.push({ at: d, services: take(d) });
    } else {
      const last = out[out.length - 1];
      if (!last || mondayOf(d) !== mondayOf(last.at)) {
        out.push({ at: d, until: d, services: {} });
      }
      const col = out[out.length - 1];
      col.until = d;
      for (const [id, v] of Object.entries(take(d))) {
        col.services[id] = (col.services[id] || 0) + v;
      }
    }
  }
  return out;
}

/**
 * How much of a shared row of `team` (`''`: nobody's) goes to whom: `weights` maps `org|team` to
 * the period's messages; a team's row goes to that team's customers, nobody's to everyone. Null
 * without messages to go by: the row stays shared.
 */
export function shares(weights, team) {
  const among = [...weights].filter(([k, w]) => w > 0 && (!team || k.slice(k.indexOf('|') + 1) === team));
  const total = among.reduce((n, [, w]) => n + w, 0);
  return total ? among.map(([k, w]) => [k.slice(0, k.indexOf('|')), k.slice(k.indexOf('|') + 1), w / total]) : null;
}

/**
 * How much of a shared row of `pool` is in what `pick` selects: its share (`shares`), or, when it
 * stays shared (not `spread`, or no messages to go by), all of it or none.
 */
function pickedShare(weights, pool, spread, pick) {
  const split = spread ? shares(weights, pool) : null;
  if (split) {
    return split.filter(([org, team]) => pick({ org, team })).reduce((n, [, , p]) => n + p, 0);
  }
  return pick({ org: SHARED, team: pool }) ? 1 : 0;
}

/** Shared rows (`org` ''), spread over customers and teams by `weights` (see `shares`). */
export function allocate(rows, weights) {
  const out = [];
  const cache = new Map();
  for (const r of rows) {
    if (r.org !== SHARED) {
      out.push(r);
      // eslint-disable-next-line no-continue
      continue;
    }
    if (!cache.has(r.team)) {
      cache.set(r.team, shares(weights, r.team));
    }
    const split = cache.get(r.team);
    if (!split) {
      out.push(r);
      // eslint-disable-next-line no-continue
      continue;
    }
    for (const [org, team, part] of split) {
      out.push({
        ...r, org, team, quantity: r.quantity * part, usd: r.usd * part, shared: true,
      });
    }
  }
  return out;
}

const sum = (rows, f = (r) => r.usd) => rows.reduce((n, r) => n + f(r), 0);
const per = (usd, n) => (n > 0 ? usd / n : null);
const known = (r) => r.service !== VOLUME && serviceOf(r.service) && metricOf(r.service, r.metric);
/** A row's cost: a flow's for the period, a stock's a month at its average. */
const usdOf = (r) => (isStock(r.service, r.metric)
  ? costOf(r.service, r.metric, r.detail, r.quantity / Math.max(1, r.days))
  : costOf(r.service, r.metric, r.detail, r.quantity));

/** The stock metrics, for SQL: the chart has flow only. */
const STOCKS = SERVICES.flatMap((s) => s.metrics.filter((m) => m.stock).map((m) => `${s.id}/${m.id}`));

/** Every series of the period, its days added up (a stock's over the days it was measured). */
async function seriesOf(env, from, to) {
  const { results } = await env.DB.prepare(`SELECT service, metric, detail, org, team,
      SUM(quantity) AS quantity, COUNT(DISTINCT day) AS days
    FROM cogs_usage WHERE day >= ? AND day <= ?
    GROUP BY service, metric, detail, org, team`).bind(from, to).all();
  return results || [];
}

/** What became of the agents' drafts (src/draftevents.js), as `volume` rows of the period. */
export const DRAFT_METRICS = ['agent_drafts', 'drafts_sent', 'drafts_edited', 'drafts_discarded',
  'drafts_withdrawn', 'agent_posts'];

async function draftRows(env, from, to) {
  const counts = await draftCounts(env, new Date(ms(from)).toISOString(), new Date(ms(to) + DAY_MS)
    .toISOString()).catch(() => []);
  return counts.flatMap((r) => DRAFT_METRICS.filter((m) => r[m] > 0).map((metric) => ({
    service: VOLUME, metric, detail: '', org: r.org || '', team: r.team || '', quantity: r[metric], days: 1,
  })));
}

/** Every series of the period (`seriesOf`) and its drafts (`draftRows`). */
async function periodRows(env, from, to) {
  const [rows, drafts] = await Promise.all([seriesOf(env, from, to), draftRows(env, from, to)]);
  return [...rows, ...drafts];
}

/** The agents' drafts a person sent, as they were or edited. */
const acceptedOf = (d) => (d.drafts_sent || 0) + (d.drafts_edited || 0);

/**
 * The flow per day (`hourly`: and hour) and service, of what is selected: the rows of the
 * customers picked (all, when none are), and the shared ones by team, to be shared out. By
 * customer (`by`), the customers `top` (the others as OTHER) or those picked; by team, the teams.
 */
async function chartRows(env, from, to, {
  orgs, teams, hourly, by, top,
}) {
  const filters = [];
  // The placeholders in the order of the statement: the columns' before the conditions'.
  const binds = [];
  let org = "''";
  if (orgs.length) {
    org = "CASE WHEN org = '' THEN '' ELSE org END";
  } else if (by === 'orgs') {
    org = top.length
      ? `CASE WHEN org = '' THEN '' WHEN org IN (${top.map(() => '?').join(', ')}) THEN org ELSE '${OTHER}' END`
      : `CASE WHEN org = '' THEN '' ELSE '${OTHER}' END`;
    binds.push(...top);
  }
  binds.push(from, to, ...STOCKS);
  if (orgs.length) {
    filters.push(`(org = '' OR org IN (${orgs.map(() => '?').join(', ')}))`);
    binds.push(...orgs);
  }
  const { results } = await env.DB.prepare(`SELECT day, ${hourly ? 'hour' : '0'} AS hour,
      service, metric, detail,
      CASE WHEN org = '' THEN '' ELSE '*' END AS who, CASE WHEN org = '' THEN team ELSE '' END AS pool,
      ${org} AS org, ${teams.length || by === 'teams' ? 'team' : "''"} AS team,
      SUM(quantity) AS quantity
    FROM ${hourly ? 'cogs_hours' : 'cogs_usage'} WHERE day >= ? AND day <= ? AND service != 'volume'
      AND service || '/' || metric NOT IN (${STOCKS.map(() => '?').join(', ')})
      ${filters.length ? `AND ${filters.join(' AND ')}` : ''}
    GROUP BY day, 2, service, metric, detail, who, pool, 8, 9`).bind(...binds).all();
  return results || [];
}

/**
 * A period's rows (`seriesOf`) priced and shared out: `volume`, the message `weights`, the priced
 * `rows` (shared out, unless not `spread`), and `unpriced`.
 */
function costed(rows, spread) {
  const volume = rows.filter((r) => r.service === VOLUME);
  const weights = new Map();
  for (const r of volume.filter((v) => v.metric === 'messages')) {
    const k = `${r.org}|${r.team}`;
    weights.set(k, (weights.get(k) || 0) + r.quantity);
  }
  const priced = rows.filter(known).map((r) => ({
    ...r,
    // A stock's quantity is its average over the days it was measured.
    quantity: isStock(r.service, r.metric) ? r.quantity / Math.max(1, r.days) : r.quantity,
    usd: usdOf(r),
  }));
  // Counted, but not priced here (a new model): shown, so that the price list can follow.
  const unpriced = [...new Set(rows
    .filter((r) => r.service !== VOLUME && (!known(r) || !unitPrice(r.service, r.metric, r.detail)))
    .map((r) => `${r.service}/${r.metric}${r.detail ? ` (${r.detail})` : ''}`))];
  return {
    volume, weights, rows: spread ? allocate(priced, weights) : priced, unpriced,
  };
}

/**
 * What `c` (`costed`) adds up to, in what `pick` and `inServices` select: flow, stock, messages
 * and threads, flow per service, and per customer and team (`group`: every customer, or team, of
 * the other filter).
 */
function totalsOf(c, {
  pick, inServices, orgs, teams,
}) {
  const chosen = c.rows.filter((r) => pick(r) && inServices(r));
  const vol = c.volume.filter(pick);
  const flowBy = new Map();
  for (const r of chosen.filter((x) => !isStock(x.service, x.metric))) {
    flowBy.set(r.service, (flowBy.get(r.service) || 0) + r.usd);
  }
  const group = (key) => {
    const m = new Map();
    const of = (k) => m.get(k) || m.set(k, {
      key: k, flow: 0, shared: 0, stock: 0, messages: 0, threads: 0,
    }).get(k);
    const otherFilter = key === 'org' ? (r) => !teams.length || teams.includes(r.team)
      : (r) => !orgs.length || orgs.includes(r.org);
    for (const r of c.rows.filter((x) => inServices(x) && otherFilter(x))) {
      const g = of(r[key]);
      if (isStock(r.service, r.metric)) {
        g.stock += r.usd;
      } else {
        g.flow += r.usd;
        g.shared += r.shared ? r.usd : 0;
      }
    }
    for (const r of c.volume.filter(otherFilter)) {
      const g = of(r[key]);
      g.messages += r.metric === 'messages' ? r.quantity : 0;
      g.threads += r.metric === 'threads' ? r.quantity : 0;
      if (DRAFT_METRICS.includes(r.metric)) {
        g.drafts = g.drafts || {};
        g.drafts[r.metric] = (g.drafts[r.metric] || 0) + r.quantity;
      }
    }
    return m;
  };
  const drafts = Object.fromEntries(DRAFT_METRICS.map((metric) => [metric,
    sum(vol.filter((r) => r.metric === metric), (r) => r.quantity)]));
  return {
    chosen,
    drafts,
    // The agents' tool calls, by the arms in their detail (src/agent/toolcount.js).
    tools: vol.filter((r) => TOOL_METRICS.includes(r.metric)),
    flow: sum(chosen.filter((r) => !isStock(r.service, r.metric))),
    stock: sum(chosen.filter((r) => isStock(r.service, r.metric))),
    messages: sum(vol.filter((r) => r.metric === 'messages'), (r) => r.quantity),
    threads: sum(vol.filter((r) => r.metric === 'threads'), (r) => r.quantity),
    flowBy,
    org: group('org'),
    team: group('team'),
  };
}

/** The Bedrock metrics that are the prompt, as the model reads it. */
const PROMPT = ['input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cache_write_1h_tokens'];

/** An arm's drafts, as `draftCounts` (src/draftevents.js) counts them. */
export const noDrafts = () => ({
  started: 0, sent: 0, edited: 0, discarded: 0, withdrawn: 0, posts: 0, changed: 0,
});

/**
 * Counts a row of `draft_events` (`action`, `by_agent`, `changed`, `first`) into an arm's drafts
 * (`noDrafts`): a draft started, sent as it was or edited, discarded or withdrawn, or a post of the
 * agent's own.
 */
export function countDraft(c, r) {
  const d = c;
  if (r.action === 'saved' && r.first) {
    d.started += 1;
  } else if (r.action === 'sent' && r.by_agent) {
    d.posts += 1;
  } else if (r.action === 'sent') {
    d[Number(r.changed) > 0 ? 'edited' : 'sent'] += 1;
    // How much of the sent drafts' text a person changed, added up (0 to 1 each).
    d.changed = (d.changed || 0) + (Number(r.changed) || 0);
  } else if (r.action === 'discarded') {
    d[r.by_agent ? 'withdrawn' : 'discarded'] += 1;
  } else if (r.action === 'posted') {
    d.posts += 1;
  }
  return d;
}

/**
 * The drafts of the experiments measured by them (`measure: 'drafts'` or `'replies'`), by arm:
 * the agents' drafts started in the period, by the arm their thread is pinned to (`agent_arms`,
 * for a pinned experiment, until it was `released`; else by its thread's arm, or its customer's
 * for one by customer, its channel's for one by channel, started in the window), and what became
 * of them, whenever it did (a draft sent after the period still counts); the agents' own posts
 * by when they were posted. Of what `pick` selects (customer and team).
 * `{ [experiment]: { [arm]: counts } }`.
 */
export async function experimentDrafts(env, { from, to }, pick = () => true, runs = EXPERIMENTS) {
  const out = {};
  const start = `${from}T00:00:00.000Z`;
  const end = new Date(ms(to) + DAY_MS).toISOString();
  for (const x of runs.filter((e) => BY_DRAFTS.has(e.measure))) {
    const iso = (t) => new Date(Date.parse(t)).toISOString();
    const since = iso(x.from) < start ? start : iso(x.from);
    const last = x.pinned ? x.released : x.until;
    const until = !last || iso(last) > end ? end : iso(last);
    if (since >= until) {
      // eslint-disable-next-line no-continue
      continue;
    }
    const arm = x.pinned ? 'a.arm' : 'NULL';
    const join = x.pinned ? 'JOIN agent_arms a ON a.name = e.thread AND a.experiment = ?' : '';
    // By channel: the thread's, as the index has it.
    const byChannel = x.unit === 'channel';
    const channel = byChannel ? 'c.channel_id' : 'NULL';
    const threads = byChannel ? 'LEFT JOIN threads c ON c.thread = e.thread' : '';
    // eslint-disable-next-line no-await-in-loop
    const { results } = await env.DB.prepare(`SELECT e.thread, e.org, e.team, e.action,
        e.by_agent, e.changed, e.version = e.draft AS first, ${arm} AS arm, ${channel} AS channel
      FROM draft_events e ${join} ${threads}
      WHERE (e.action != 'posted' AND e.origin_agent = 1 AND e.draft >= ? AND e.draft < ?)
        OR (e.action = 'posted' AND e.by_agent = 1 AND e.at >= ? AND e.at < ?)`)
      .bind(...(x.pinned ? [x.id] : []), since, until, since, until).all()
      .catch(() => ({ results: [] }));
    const arms = {};
    for (const r of (results || []).filter(pick)) {
      const unit = unitOf(x, { name: r.thread, org: r.org, channel: r.channel });
      const id = r.arm || (unit && assignedArm(x, unit)?.id);
      if (id) {
        countDraft(arms[id] || (arms[id] = noDrafts()), r);
      }
    }
    if (Object.keys(arms).length) {
      out[x.id] = arms;
    }
  }
  return out;
}

/** What an arm's agents did, as `experimentActions` counts it. */
const noActions = () => ({
  threads: 0,
  writes: 0,
  files: 0,
  writers: 0,
  resolutions: 0,
  takenBack: 0,
  labels: 0,
  followups: 0,
  by: {},
});

/** Which of `experimentActions`' counts an action of src/agentactions.js is. */
const COUNTED = Object.fromEntries(Object.entries({
  knowledge: 'writes', resolutions: 'resolutions', takenBack: 'takenBack', labels: 'labels', followups: 'followups',
}).flatMap(([group, count]) => ACTIONS[group].map((action) => [action, count])));

/**
 * What the agents of the arms of the experiments measured by drafts or replies did (but the
 * pinned ones'), from `agent_actions` (src/agentactions.js): per arm, in the window and the
 * period, the commits to the knowledge bases (`writes`, the `files` in them, and how many of the
 * arm's agents wrote, `writers`), the threads resolved (`resolutions`; `takenBack`, resolutions
 * undone) and labeled (`labels`), and the follow-ups (`followups`: questions to colleagues, words
 * to whoever asked in the sidebar, wake-ups set, membership requests; each in `by`); and the arm's
 * threads, those with a message in the window, in a channel with an agent (`threads`,
 * src/experimentstates.js `windowThreads`), which the arms do not change, so that per thread they
 * compare the arms however the threads fell. A thread is in its key's arm, or its customer's for
 * an experiment by customer (whose knowledge-base agents count too), or its channel's for one by
 * channel (the agent's thread's, `threads.channel_id`; a knowledge-base agent is in no arm).
 * Counted from the first action recorded, as the drafts are from their first day: `since`, where
 * that is after the window opened and the period started, else null. And, for an experiment that
 * keeps them, how its arms stood at the latest count of the period (`states`: `{ day, at,
 * threads, open, waiting }` per arm). Of what `pick` selects (customer and team).
 * `{ [experiment]: { since, arms: { [arm]: counts }, states: { [arm]: state } } }`.
 */
export async function experimentActions(env, { from, to }, pick = () => true) {
  const first = await env.DB.prepare('SELECT MIN(at) AS at FROM agent_actions').first('at')
    .catch(() => null);
  // A time as the windows are written, to compare; '' for none.
  const iso = (t) => (Number.isFinite(Date.parse(t)) ? new Date(Date.parse(t)).toISOString() : '');
  const start = `${from}T00:00:00.000Z`;
  const end = new Date(ms(to) + DAY_MS).toISOString();
  const spans = EXPERIMENTS.filter((e) => BY_DRAFTS.has(e.measure) && !e.pinned).map((x) => ({
    x,
    since: [start, iso(x.from), first ? iso(first) : ''].sort().at(-1),
    until: [end, iso(x.until)].sort()[0],
  })).filter((s) => s.since < s.until);
  if (!spans.length) {
    return {};
  }
  const lo = spans.map((s) => s.since).sort()[0];
  const hi = spans.map((s) => s.until).sort().at(-1);
  const rows = (q) => q.then((r) => (r.results || []).filter(pick)).catch(() => []);
  const [actions, stateRows] = await Promise.all([
    // With the channel of the agent's thread, for an experiment by channel.
    first ? rows(env.DB.prepare(`SELECT a.agent, a.action, a.org, a.team, a.files, a.at,
        t.channel_id AS channel
      FROM agent_actions a LEFT JOIN threads t ON t.thread = a.agent
      WHERE a.at >= ? AND a.at < ?`).bind(lo, hi).all()) : [],
    rows(env.DB.prepare(`SELECT experiment, arm, day, org, team, threads, open, waiting, at
      FROM experiment_states WHERE experiment IN (SELECT value FROM json_each(?))
        AND day >= ? AND day <= ?`)
      .bind(JSON.stringify(spans.filter((s) => s.x.states).map((s) => s.x.id)), from, to).all()),
  ]);
  const out = {};
  for (const { x, since, until } of spans) {
    const arms = {};
    const armOfRow = (name, org, channel) => {
      const unit = unitOf(x, { name, org, channel });
      const id = unit && assignedArm(x, unit)?.id;
      if (id && !arms[id]) {
        arms[id] = { ...noActions(), wrote: new Set() };
      }
      return id ? arms[id] : null;
    };
    const done = first ? actions.filter((r) => iso(r.at) >= since && iso(r.at) < until) : [];
    for (const w of done) {
      const a = armOfRow(w.agent, w.org, w.channel);
      const count = COUNTED[w.action];
      if (a && count) {
        a[count] += 1;
        if (count === 'writes') {
          a.files += Number(w.files) || 0;
          a.wrote.add(w.agent);
        }
        if (count === 'followups') {
          a.by[w.action] = (a.by[w.action] || 0) + 1;
        }
      }
    }
    if (done.length) {
      // eslint-disable-next-line no-await-in-loop
      for (const t of (await windowThreads(env, since, until).catch(() => [])).filter(pick)) {
        const a = armOfRow(t.thread, t.org, t.channel_id);
        if (a) {
          a.threads += 1;
        }
      }
    }
    // The latest count of the window that the period has: how the arms stood then.
    const mine = stateRows.filter((r) => r.experiment === x.id && r.day >= x.from.slice(0, 10)
      && r.day <= iso(until).slice(0, 10));
    const day = mine.map((r) => r.day).sort().at(-1);
    const states = {};
    for (const r of mine.filter((m) => m.day === day)) {
      const st = states[r.arm] || (states[r.arm] = {
        day, at: r.at, threads: 0, open: 0, waiting: 0,
      });
      st.threads += r.threads;
      st.open += r.open;
      st.waiting += r.waiting;
      st.at = [st.at, r.at].sort().at(-1);
    }
    if (done.length || Object.keys(states).length) {
      out[x.id] = {
        since: first && since === iso(first) ? since : null,
        arms: Object.fromEntries(Object.entries(arms).map(([id, { wrote, ...a }]) => [id, {
          ...a, writers: wrote.size,
        }])),
        states,
      };
    }
  }
  return out;
}

/**
 * The quiet experiment's turns (`quiet_turns`, src/quiet.js), of the days of the period in its
 * window and of what `pick` selects (customer and team), by arm: the turns taken (`turns`), those
 * in a quiet channel (`quiet`), those let pass (`passed`), and what the model cost after the turns
 * taken, all of them and in a quiet channel (`usd`, `quietUsd`, pi's catalog prices), with the
 * same by kind (`kinds`). `{ quiet: { [arm]: counts } }`, or `{}` without any.
 */
export async function experimentTurns(env, { from, to }, pick = () => true) {
  const since = QUIET.from.slice(0, 10) > from ? QUIET.from.slice(0, 10) : from;
  const until = dayOf(Date.parse(QUIET.until) - 1);
  const last = until < to ? until : to;
  if (since > last) {
    return {};
  }
  const { results } = await env.DB.prepare(`SELECT arm, org, team, kind, quiet, taken,
      SUM(turns) AS turns, SUM(usd) AS usd
    FROM quiet_turns WHERE day >= ? AND day <= ? GROUP BY arm, org, team, kind, quiet, taken`)
    .bind(since, last).all().catch(() => ({ results: [] }));
  const arms = {};
  const none = () => ({
    turns: 0, quiet: 0, passed: 0, usd: 0, quietUsd: 0,
  });
  for (const r of (results || []).filter(pick)) {
    const a = arms[r.arm] || (arms[r.arm] = { ...none(), kinds: {} });
    const k = a.kinds[r.kind] || (a.kinds[r.kind] = none());
    for (const c of [a, k]) {
      if (r.taken) {
        c.turns += r.turns;
        c.usd += r.usd;
        c.quiet += r.quiet ? r.turns : 0;
        c.quietUsd += r.quiet ? r.usd : 0;
      } else {
        c.passed += r.turns;
      }
    }
  }
  return Object.keys(arms).length ? { [QUIET.id]: arms } : {};
}

/**
 * The experiments' arms side by side (src/experiments.js), from the priced `rows` of what is
 * selected whose detail names an arm (Bedrock's, and the `volume` rows of the agents' tool calls,
 * src/agent/toolcount.js) and `drafts` (`experimentDrafts`): per arm, its tokens and cost per
 * metric, the models it ran, its tool calls and the share of them that failed (`toolCalls`,
 * `toolErrors`, `toolErrorRate`), and what the experiment is judged by (`measure`):
 * - `prompt`: what the prompt (input, cache reads and writes, which a cache policy does not change)
 *   cost per million tokens, which compares the arms however the threads fell;
 * - `drafts`: what the model cost per accepted draft (sent by a person, as it was or edited), with
 *   the acceptance rate, and `margin`, the relative 95% interval of a count of so many accepted;
 * - `replies`: what it cost per reply (`perReply`: an accepted draft, or a post of the agent's
 *   own), `margin` the interval of so many replies.
 * `vs`: how much more (or less, below 0) that is than in the experiment's default arm. And, from
 * `done` (`experimentActions`), what each arm's agents did (`actions`): its `threads`, and per
 * thread of them its `knowledge` (commits), `resolutions` (with those taken back and the labels)
 * and `followups` (with each kind), each `{ count, perThread, margin, vs }` (`margin` the
 * interval of so many, `vs` against the default arm), and how its threads stood at the latest
 * count (`state`, with the shares open and waiting on the team); and since when the actions were
 * counted, where the first one recorded is later than the window and the period
 * (`actionsSince`). The cost alone does not say which arm is better: one that does less pays less.
 * An experiment that counts its turns (`turns`, `experimentTurns`) has them on each arm, and one
 * set against its past (`pasts`, by experiment, `pastOf`; or why it is not, `{ missing }`) has it
 * (`past`).
 */
export function experimentsOf(
  rows,
  drafts = {},
  done = {},
  turns = {},
  pasts = {},
  outcomes = {},
  runs = EXPERIMENTS,
) {
  const found = new Map();
  const armIn = (experiment, arm) => {
    if (!found.has(experiment)) {
      found.set(experiment, new Map());
    }
    const arms = found.get(experiment);
    return arms.get(arm) || arms.set(arm, {
      id: arm,
      usd: 0,
      prompt: 0,
      promptUsd: 0,
      metrics: {},
      models: {},
      toolCalls: 0,
      toolErrors: 0,
    }).get(arm);
  };
  const toolRow = (r) => r.service === VOLUME && TOOL_METRICS.includes(r.metric);
  for (const r of rows.filter(toolRow)) {
    for (const tag of tagsOf(r.detail)) {
      const a = armIn(tag.experiment, tag.arm);
      a.toolCalls += r.metric === TOOL_CALLS ? r.quantity : 0;
      a.toolErrors += r.metric === TOOL_ERRORS ? r.quantity : 0;
    }
  }
  for (const r of rows) {
    for (const tag of r.service === 'bedrock' ? tagsOf(r.detail) : []) {
      const a = armIn(tag.experiment, tag.arm);
      const m = a.metrics[r.metric] || (a.metrics[r.metric] = { quantity: 0, usd: 0 });
      m.quantity += r.quantity;
      m.usd += r.usd;
      a.usd += r.usd;
      a.models[tag.detail] = (a.models[tag.detail] || 0) + r.usd;
      if (PROMPT.includes(r.metric)) {
        a.prompt += r.quantity;
        a.promptUsd += r.usd;
      }
    }
  }
  for (const [experiment, arms] of [...Object.entries(drafts), ...Object.entries(turns),
    ...Object.entries(outcomes)]) {
    for (const arm of Object.keys(arms)) {
      armIn(experiment, arm);
    }
  }
  for (const [experiment, k] of Object.entries(done)) {
    for (const arm of [...Object.keys(k.arms), ...Object.keys(k.states || {})]) {
      armIn(experiment, arm);
    }
  }
  return [...found].map(([id, arms]) => {
    const def = runs.find((e) => e.id === id);
    const measure = def?.measure || 'prompt';
    const did = done[id];
    const actionsOf = (a) => {
      const c = did.arms[a.id] || noActions();
      const perThread = (count, more = {}) => ({
        count,
        ...more,
        perThread: c.threads ? count / c.threads : null,
        margin: count ? 1.96 / Math.sqrt(count) : null,
      });
      const st = did.states?.[a.id];
      return {
        threads: c.threads,
        knowledge: perThread(c.writes, { files: c.files, writers: c.writers }),
        resolutions: perThread(c.resolutions, { takenBack: c.takenBack, labels: c.labels }),
        followups: perThread(c.followups, { by: c.by }),
        state: st ? {
          ...st,
          openShare: st.threads ? st.open / st.threads : null,
          waitingShare: st.threads ? st.waiting / st.threads : null,
        } : null,
      };
    };
    const withDrafts = (a) => {
      const d = drafts[id]?.[a.id] || noDrafts();
      const accepted = d.sent + d.edited;
      const decided = accepted + d.discarded + d.withdrawn;
      const replies = accepted + d.posts;
      const counted = measure === 'replies' ? replies : accepted;
      return {
        ...a,
        drafts: d,
        accepted,
        replies,
        acceptance: decided ? accepted / decided : null,
        perAccepted: accepted ? a.usd / accepted : null,
        perReply: replies ? a.usd / replies : null,
        margin: counted ? 1.96 / Math.sqrt(counted) : null,
      };
    };
    const score = (a) => {
      if (measure === 'replies') {
        return a.perReply;
      }
      return measure === 'drafts' ? a.perAccepted : a.perMPrompt;
    };
    const order = def ? def.arms.map((x) => x.id) : [];
    const rank = (x) => (order.includes(x) ? order.indexOf(x) : order.length);
    const sorted = [...arms.values()]
      .sort((x, y) => rank(x.id) - rank(y.id) || x.id.localeCompare(y.id));
    const list = sorted.map((a) => {
      const read = a.metrics.cache_read_tokens?.quantity || 0;
      return {
        ...(BY_DRAFTS.has(measure) ? withDrafts(a) : a),
        ...(did ? { actions: actionsOf(a) } : {}),
        ...(turns[id] ? { turns: turns[id][a.id] || null } : {}),
        ...(outcomes[id] ? { outcomes: outcomes[id][a.id] || noOutcomes() } : {}),
        label: def?.arms.find((x) => x.id === a.id)?.label || a.id,
        ...(def?.modelTest ? { requestedModel: def.arms.find((x) => x.id === a.id)?.model } : {}),
        output: a.metrics.output_tokens?.quantity || 0,
        hitRate: a.prompt > 0 ? read / a.prompt : null,
        toolErrorRate: a.toolCalls > 0 ? a.toolErrors / a.toolCalls : null,
        perMPrompt: a.prompt > 0 ? (a.promptUsd / a.prompt) * 1e6 : null,
      };
    });
    const base = list.find((a) => a.id === def?.default);
    const b = base ? score(base) : null;
    // Each per-thread count against the default arm's.
    const against = (a) => Object.fromEntries(['knowledge', 'resolutions', 'followups'].map((k) => {
      const v = a.actions[k].perThread;
      const w = base?.actions?.[k]?.perThread;
      return [k, { ...a.actions[k], vs: a !== base && Number.isFinite(v) && w ? v / w - 1 : null }];
    }));
    return {
      id,
      title: def?.title || id,
      from: def?.from || null,
      until: def?.until || null,
      default: def?.default || null,
      measure,
      pinned: Boolean(def?.pinned),
      unit: def?.unit || 'thread',
      // Whether its arms run models of their own: more than one in an arm is then a fallback.
      models: Boolean(def?.arms.some((a) => a.model)),
      actionsSince: did?.since || null,
      ...(pasts[id] ? { past: pasts[id] } : {}),
      arms: list.map((a) => {
        const v = score(a);
        return {
          ...a,
          vs: a !== base && v !== null && b ? v / b - 1 : null,
          ...(a.actions ? { actions: { ...a.actions, ...against(a) } } : {}),
        };
      }),
    };
  }).sort((x, y) => String(y.from || '').localeCompare(String(x.from || '')));
}

/*
 * The big numbers' trends (`trends`): each against the same days a period earlier (shifted by the
 * period's length, so a week's weekdays meet theirs), whole days only (`trendWindows`: today is
 * not over), a day each for two weeks or less, a week or a few each for longer (`size`). A number
 * is a ratio of what the days add up to (flow over days, over messages, accepted drafts over
 * decided ones), and its change is clear when it is beyond what the days' own ups and downs
 * would give: a ratio estimator's variance (`ratioOf`), and Student's t at 95%, both sided
 * (`compare`). Otherwise it is steady. Only from the first whole day every source has counted
 * (and the drafts', for theirs), as the estimates.
 */

/** The fewest whole days a period has a trend over, and the most slots in each window. */
const MIN_TREND_DAYS = 3;
const TREND_SLOTS = 13;
/** The days a month has, for the month at this rate. */
const MONTH_DAYS = 30.44;

/**
 * The windows the trends compare: `from` … `to`, the period's whole days, and the same days a
 * period earlier (`prevFrom` … `prevTo`), cut into `slots` of `size` days (the last of each
 * window shorter). Null under MIN_TREND_DAYS.
 */
export function trendWindows({ from, to, days }, now = Date.now()) {
  const yesterday = dayOf(ms(dayOf(now)) - DAY_MS);
  const end = to < yesterday ? to : yesterday;
  const n = Math.round((ms(end) - ms(from)) / DAY_MS) + 1;
  if (n < MIN_TREND_DAYS) {
    return null;
  }
  const size = n <= 14 ? 1 : 7 * Math.ceil(n / (7 * TREND_SLOTS));
  const back = (d) => dayOf(ms(d) - days * DAY_MS);
  const slots = [];
  for (const [w, start] of [[0, back(from)], [1, from]]) {
    for (let i = 0; i < n; i += size) {
      const len = Math.min(size, n - i);
      const at = (k) => dayOf(ms(start) + k * DAY_MS);
      slots.push({
        w, from: at(i), to: at(i + len - 1), days: len,
      });
    }
  }
  return {
    from, to: end, prevFrom: back(from), prevTo: back(end), days: n, size, slots,
  };
}

/** The windows' days, for SQL: their `slot`, and the condition (two windows, not the gap). */
function slotSql(win) {
  return {
    slot: `CASE ${win.slots.map((_, i) => `WHEN day <= ? THEN ${i}`).join(' ')} END`,
    slotBinds: win.slots.map((s) => s.to),
    where: '((day >= ? AND day <= ?) OR (day >= ? AND day <= ?))',
    whereBinds: [win.prevFrom, win.prevTo, win.from, win.to],
  };
}

/**
 * The windows' usage per slot, flow and stock, as `chartRows` has it (what is picked's own, the
 * shared rows by team), with the days each series was measured; and their messages and new
 * threads per slot, customer and team.
 */
async function trendRows(env, win, { orgs, teams }) {
  const {
    slot, slotBinds, where, whereBinds,
  } = slotSql(win);
  const picked = orgs.length ? `AND (org = '' OR org IN (${orgs.map(() => '?').join(', ')}))` : '';
  const [usage, volume] = await Promise.all([
    env.DB.prepare(`SELECT ${slot} AS slot, service, metric, detail,
        CASE WHEN org = '' THEN '' ELSE '*' END AS who, CASE WHEN org = '' THEN team ELSE '' END AS pool,
        ${orgs.length ? 'org' : "''"} AS org, ${teams.length ? 'team' : "''"} AS team,
        SUM(quantity) AS quantity, COUNT(DISTINCT day) AS days
      FROM cogs_usage WHERE ${where} AND service != 'volume' ${picked}
      GROUP BY 1, service, metric, detail, who, pool, 7, 8`)
      .bind(...slotBinds, ...whereBinds, ...orgs).all(),
    env.DB.prepare(`SELECT ${slot} AS slot, metric, org, team, SUM(quantity) AS quantity
      FROM cogs_usage WHERE ${where} AND service = 'volume' AND metric IN ('messages', 'threads')
      GROUP BY 1, metric, org, team`).bind(...slotBinds, ...whereBinds).all(),
  ]);
  return { usage: usage.results || [], volume: volume.results || [] };
}

/**
 * A ratio of what the slots add up to, `y` over `x`, and its variance (a ratio estimator's:
 * the residuals' spread over the sum of `x`, squared). Null without `x`.
 */
export function ratioOf(slots, y, x) {
  const X = slots.reduce((n, s) => n + x(s), 0);
  if (!(X > 0) || slots.length < 2) {
    return null;
  }
  const r = slots.reduce((n, s) => n + y(s), 0) / X;
  const ss = slots.reduce((n, s) => n + (y(s) - r * x(s)) ** 2, 0);
  return { r, v: (slots.length * ss) / ((slots.length - 1) * X * X), n: slots.length };
}

/** Student's t at 97.5% for `df` degrees of freedom (Cornish and Fisher's expansion). */
function critical(df) {
  const z = 1.959964;
  return z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df ** 2)
    + (3 * z ** 7 + 19 * z ** 5 + 17 * z ** 3 - 15 * z) / (384 * df ** 3);
}

/**
 * A number then (`a`) and now (`b`), as `ratioOf` gives them: `was`, `now`, `change` (relative;
 * null from nothing) and `direction`, `up` or `down` when the change is clear, else `steady`.
 */
export function compare(a, b) {
  if (!a || !b || (a.r === 0 && b.r === 0)) {
    return null;
  }
  const diff = b.r - a.r;
  const se = Math.sqrt(a.v + b.v);
  const moved = Math.abs(diff) > 1e-9 * Math.max(Math.abs(a.r), Math.abs(b.r));
  const clear = moved && (se === 0 || Math.abs(diff) / se >= critical(a.n + b.n - 2));
  let direction = 'steady';
  if (clear) {
    direction = diff > 0 ? 'up' : 'down';
  }
  return {
    was: a.r, now: b.r, change: a.r ? b.r / a.r - 1 : null, direction,
  };
}

/*
 * The experiments against their past (`pastOf`, from src/experimentpast.js's comparison): an
 * experiment's arms are by thread, customer or channel, and a few of those carry most of the cost,
 * so its arms may differ before it does anything. Each arm is set against its own units' PAST_DAYS
 * before the window, and the experiment's effect is the other arm's change over the baseline's: a
 * difference in differences, as a ratio of ratios (`diffInDiff`). Each with its 95% interval by
 * the delta method, the units as clusters (`logRatio`): a unit is a draw of the arm's, both its
 * periods together, so that a unit that carries much carries its weight in the interval too, and
 * a thread that has no past (it began in the window) is a unit with nothing in the past.
 */

/**
 * A product of sums over `units` (one vector of quantities each: a unit's), `terms` its factors
 * (`[index, power]`, ±1): `{ l, v, n }`, its log and the log's variance by the delta method, each
 * unit a cluster (`n/(n−1)` times the sum of the squares of each unit's influence, Σ power·x/S,
 * off its mean). `l` is −Infinity where a sum above is 0 (no variance); null where one below is.
 */
export function logRatio(units, terms) {
  const sums = terms.map(([k]) => units.reduce((n, u) => n + (u[k] || 0), 0));
  if (terms.some(([, p], i) => p < 0 && !(sums[i] > 0))) {
    return null;
  }
  const n = units.length;
  if (terms.some(([, p], i) => p > 0 && !(sums[i] > 0))) {
    return { l: -Infinity, v: null, n };
  }
  const l = terms.reduce((acc, [, p], i) => acc + p * Math.log(sums[i]), 0);
  if (n < 2) {
    return { l, v: null, n };
  }
  const mean = terms.reduce((acc, [, p]) => acc + p, 0) / n;
  const ss = units.reduce((acc, u) => {
    const z = terms.reduce((a, [k, p], i) => a + (p * (u[k] || 0)) / sums[i], 0) - mean;
    return acc + z * z;
  }, 0);
  return { l, v: (n / (n - 1)) * ss, n };
}

/** `t`'s ratio over `c`'s (`logRatio`s), for the difference in differences; null without. */
export function diffInDiff(t, c) {
  if (!t || !c || c.l === -Infinity) {
    return null;
  }
  return {
    l: t.l - c.l,
    v: t.v === null || c.v === null ? null : t.v + c.v,
    n: t.n + c.n,
    df: t.n + c.n - 2,
  };
}

/**
 * A `logRatio` (times `factor`) as a change: `{ change, lo, hi }`, its 95% interval by Student's t
 * (`df`, or the units less one); none where it has no variance. Null for none.
 */
export function asChange(r, factor = 1) {
  if (!r) {
    return null;
  }
  if (r.l === -Infinity) {
    return { change: -1, lo: null, hi: null };
  }
  const l = r.l + Math.log(factor);
  const df = r.df ?? r.n - 1;
  const half = r.v === null || df < 1 ? null : critical(df) * Math.sqrt(r.v);
  return {
    change: Math.exp(l) - 1,
    lo: half === null ? null : Math.exp(l - half) - 1,
    hi: half === null ? null : Math.exp(l + half) - 1,
  };
}

/**
 * A unit's quantities, as `pastOf` adds them up: COUNTS (src/experimentpast.js) of the past, then
 * of the window (`posOf`).
 */
const Q = COUNTS.length;
const posOf = (count, w) => COUNTS.indexOf(count) + w * Q;
/** How a count changed, and a ratio of two. */
const growth = (count) => [[posOf(count, 1), 1], [posOf(count, 0), -1]];
const ratioTerms = (num, den) => [
  [posOf(num, 1), 1], [posOf(den, 1), -1], [posOf(num, 0), -1], [posOf(den, 0), 1],
];
/** The counts compared per day: the window has fewer days so far. */
const PER_DAY = ['usd', 'turns', ...Object.keys(ACTION_TOOLS)];
/**
 * What the comparison changes: the cost and the turns per unit and day, the experiment's measure
 * (`per`: the cost per accepted draft, or per reply), the share of tool calls that failed
 * (`errors`), and the action tools' calls that did not fail per day (ACTION_TOOLS).
 */
const pastTerms = (measure) => ({
  usd: growth('usd'),
  turns: growth('turns'),
  per: ratioTerms('usd', measure === 'drafts' ? 'accepted' : 'replies'),
  errors: ratioTerms('errors', 'calls'),
  ...Object.fromEntries(Object.keys(ACTION_TOOLS).map((k) => [k, growth(k)])),
});
/** The quiet experiment's units by the hour (STRATIFIED): all, while quiet, while awake. */
const STRATA = {
  all: () => true,
  quiet: (r) => Boolean(r.quiet),
  awake: (r) => !r.quiet,
};

/** The largest of `by` (a key's cost) and the share of `total` it carries: `{ key, share }`. */
function largest(by, total) {
  let top = null;
  for (const [key, usd] of by) {
    if (!top || usd > top.usd || (usd === top.usd && String(key) < String(top.key))) {
      top = { key, usd };
    }
  }
  return top && total > 0 ? { key: top.key, share: top.usd / total } : null;
}

const sumOf = (values) => values.reduce((a, b) => a + b, 0);

/**
 * A stratum's units of each arm (`armIds`), from `rows`: per unit its quantities (`x`, by `posOf`),
 * the periods it is in (`in`: it has a row there), its cost by customer (`orgUsd`) and its
 * customer (`org`, the one it cost the most for: its rows may name another).
 */
function unitsOf(rows, armIds) {
  const units = Object.fromEntries(armIds.map((a) => [a, new Map()]));
  for (const r of rows) {
    const arm = units[r.arm];
    if (arm) {
      const u = arm.get(r.unit) || arm.set(r.unit, {
        x: new Array(2 * Q).fill(0),
        in: [false, false],
        first: r.org,
        orgUsd: [new Map(), new Map()],
      }).get(r.unit);
      const w = r.window ? 1 : 0;
      COUNTS.forEach((k, i) => {
        u.x[i + w * Q] += r[k] || 0;
      });
      u.in[w] = true;
      u.orgUsd[w].set(r.org, (u.orgUsd[w].get(r.org) || 0) + (r.usd || 0));
    }
  }
  for (const arm of armIds) {
    for (const u of units[arm].values()) {
      const both = new Map(u.orgUsd[0]);
      for (const [org, usd] of u.orgUsd[1]) {
        both.set(org, (both.get(org) || 0) + usd);
      }
      u.org = largest(both, sumOf([...both.values()]))?.key ?? u.first;
    }
  }
  return units;
}

/**
 * An experiment (`experiment`, one with `past`) against its past, from the comparison the cron
 * built (`built`, src/experimentpast.js `readPasts`), of what `pick` selects (customer and team):
 * per stratum (`all`; for the quiet experiment also `quiet` and `awake`, the channel quiet at the
 * hour or not) and arm, its units (those with a row in the stratum, either period: `units`, and
 * how many each period has, `past.units` and `window.units`), and per period (`past`, `window`)
 * the COUNTS, the cost and the turns per unit and day, the action tools' calls per day, the cost
 * per reply and per accepted draft, the share of tool calls that failed, and how much of the cost
 * the largest unit and the largest customer carried (`largest`, `largestOrg`); its `change` from
 * the past, with intervals (`pastTerms`, `per` the experiment's measure); the `did`, the other
 * arm's change over the baseline's; and the same without each arm's largest unit by its cost in
 * the stratum, both periods (`without`; `left`, its customer and share). `judged` is the stratum
 * the verdict reads (the quiet experiment's while quiet), `settled` whether it was built for good.
 * Null without it.
 */
export function pastOf(experiment, built, pick = () => true) {
  const part = built?.experiments?.[experiment.id];
  if (!part || !Array.isArray(part.rows)) {
    return null;
  }
  const daysOf = (p) => Math.max(0, (Date.parse(p.until) - Date.parse(p.from)) / DAY_MS);
  const pastDays = daysOf(part.past);
  const windowDays = daysOf(part.window);
  // The counts per day: the window has fewer days so far.
  const perDay = windowDays && pastDays ? pastDays / windowDays : 1;
  const rows = part.rows.filter(pick);
  const armIds = experiment.arms.map((a) => a.id);
  const base = experiment.default;
  const other = armIds.find((a) => a !== base);
  const terms = pastTerms(experiment.measure);
  const stratified = STRATIFIED.has(experiment.id);
  const strata = {};
  for (const [stratum, inIt] of Object.entries(stratified ? STRATA : { all: STRATA.all })) {
    const units = unitsOf(rows.filter(inIt), armIds);
    const vectors = (arm, leave = null) => [...units[arm]].filter(([id]) => id !== leave)
      .map(([, u]) => u.x);
    const ratios = (arm, leave) => Object.fromEntries(Object.entries(terms)
      .map(([k, t]) => [k, logRatio(vectors(arm, leave), t)]));
    // Nothing to change from before the window has an hour.
    const changed = (r, k) => (windowDays > 0
      ? asChange(r, PER_DAY.includes(k) ? perDay : 1) : null);
    const arms = {};
    for (const arm of armIds) {
      const n = units[arm].size;
      const of = (w, days) => {
        const sums = Object.fromEntries(COUNTS.map((k) => [k,
          sumOf(vectors(arm).map((x) => x[posOf(k, w)]))]));
        const byOrg = new Map();
        for (const u of units[arm].values()) {
          for (const [org, v] of u.orgUsd[w]) {
            byOrg.set(org, (byOrg.get(org) || 0) + v);
          }
        }
        const byUnit = new Map([...units[arm]].map(([id, u]) => [id, u.x[posOf('usd', w)]]));
        const top = largest(byUnit, sums.usd);
        const topOrg = largest(byOrg, sums.usd);
        return {
          days,
          units: [...units[arm].values()].filter((u) => u.in[w]).length,
          ...sums,
          usdPerUnitDay: n && days ? sums.usd / n / days : null,
          turnsPerUnitDay: n && days ? sums.turns / n / days : null,
          perDay: Object.fromEntries(Object.keys(ACTION_TOOLS)
            .map((k) => [k, days ? sums[k] / days : null])),
          perReply: sums.replies ? sums.usd / sums.replies : null,
          perAccepted: sums.accepted ? sums.usd / sums.accepted : null,
          errorRate: sums.calls ? sums.errors / sums.calls : null,
          largest: top && { org: units[arm].get(top.key).org, share: top.share },
          largestOrg: topOrg && { org: topOrg.key, share: topOrg.share },
        };
      };
      const r = ratios(arm);
      arms[arm] = {
        units: n,
        past: of(0, pastDays),
        window: of(1, windowDays),
        change: Object.fromEntries(Object.entries(r).map(([k, v]) => [k, changed(v, k)])),
      };
    }
    // The unit of each arm that carried the most of the stratum's cost, both periods together.
    const left = Object.fromEntries(armIds.map((arm) => {
      const by = new Map([...units[arm]]
        .map(([id, u]) => [id, u.x[posOf('usd', 0)] + u.x[posOf('usd', 1)]]));
      const top = largest(by, sumOf([...by.values()]));
      return [arm, top && { unit: top.key, share: top.share }];
    }));
    const effect = (leave = {}) => {
      const t = ratios(other, leave[other]?.unit);
      const c = ratios(base, leave[base]?.unit);
      return Object.fromEntries(Object.keys(terms)
        .map((k) => [k, windowDays > 0 ? asChange(diffInDiff(t[k], c[k])) : null]));
    };
    strata[stratum] = {
      arms,
      did: effect(),
      without: effect(left),
      // Which units were left out: their customer and share, not their key.
      left: Object.fromEntries(Object.entries(left).map(([arm, l]) => [arm, l && {
        org: units[arm].get(l.unit).org, share: l.share,
      }])),
    };
  }
  return {
    at: part.at || null,
    unit: experiment.unit || 'thread',
    measure: experiment.measure,
    judged: stratified ? 'quiet' : 'all',
    settled: settled(experiment, part),
    past: { ...part.past, days: pastDays },
    window: { ...part.window, days: windowDays },
    teams: part.teams || 0,
    failed: (part.failed || []).length,
    strata,
  };
}

/**
 * The trends of the big numbers (see above), of what is selected; those of the costs only when
 * `costs` (the earlier window is after every source started), of the drafts only when `drafts`.
 */
async function trendsOf(env, win, {
  orgs, teams, pick, inServices, spread, costs, drafts,
}) {
  const iso = (t) => new Date(t).toISOString();
  const [rows, draftDays] = await Promise.all([
    costs ? trendRows(env, win, { orgs, teams }) : { usage: [], volume: [] },
    drafts ? draftCounts(env, iso(ms(win.prevFrom)), iso(ms(win.to) + DAY_MS), { byDay: true })
      .catch(() => []) : [],
  ]);
  const slots = win.slots.map((s) => ({
    ...s, flow: 0, stock: 0, messages: 0, threads: 0, accepted: 0, decided: 0, notSent: 0, posts: 0,
  }));
  // Each window's shared costs are shared out by its own messages, as the period's are.
  const weights = [new Map(), new Map()];
  for (const r of rows.volume) {
    const s = slots[r.slot];
    if (s && r.metric === 'messages') {
      const k = `${r.org}|${r.team}`;
      weights[s.w].set(k, (weights[s.w].get(k) || 0) + r.quantity);
    }
    if (s && pick(r)) {
      s[r.metric] += r.quantity;
    }
  }
  const parts = [new Map(), new Map()];
  const shareOf = (w, pool) => {
    if (!parts[w].has(pool)) {
      parts[w].set(pool, pickedShare(weights[w], pool, spread, pick));
    }
    return parts[w].get(pool);
  };
  for (const r of rows.usage) {
    const s = slots[r.slot];
    if (!s || !known(r) || !inServices(r)) {
      // eslint-disable-next-line no-continue
      continue;
    }
    const f = r.who === SHARED ? shareOf(s.w, r.pool) : Number(pick(r));
    if (isStock(r.service, r.metric)) {
      // A stock a month, at its average over the days it was measured, for every day of the slot.
      const average = r.quantity / Math.max(1, r.days);
      s.stock += costOf(r.service, r.metric, r.detail, average) * s.days * f;
    } else {
      s.flow += costOf(r.service, r.metric, r.detail, r.quantity) * f;
    }
  }
  for (const r of draftDays) {
    const s = slots.find((x) => x.from <= r.day && r.day <= x.to);
    if (s && pick({ org: r.org || '', team: r.team || '' })) {
      const accepted = acceptedOf(r);
      const notSent = (r.drafts_discarded || 0) + (r.drafts_withdrawn || 0);
      s.accepted += accepted;
      s.decided += accepted + notSent;
      s.notSent += notSent;
      s.posts += r.agent_posts || 0;
    }
  }
  const [was, now] = [0, 1].map((w) => slots.filter((s) => s.w === w));
  const trend = (y, x) => compare(ratioOf(was, y, x), ratioOf(now, y, x));
  const days = (s) => s.days;
  const out = {};
  if (costs) {
    const flow = (s) => s.flow;
    Object.assign(out, {
      flow: trend(flow, days),
      perMessage: trend(flow, (s) => s.messages),
      perThread: trend(flow, (s) => s.threads),
      stock: trend((s) => s.stock, days),
      // A month at the rate and the stock: one number of the two, their variances added.
      allIn: compare(...[was, now].map((ws) => {
        const f = ratioOf(ws, flow, days);
        const st = ratioOf(ws, (s) => s.stock, days);
        return f && st ? {
          r: MONTH_DAYS * f.r + st.r, v: MONTH_DAYS ** 2 * f.v + st.v, n: f.n,
        } : null;
      })),
    });
  }
  if (drafts) {
    Object.assign(out, {
      acceptance: trend((s) => s.accepted, (s) => s.decided),
      notSent: trend((s) => s.notSent, days),
      agentPosts: trend((s) => s.posts, days),
    });
  }
  if (costs && drafts) {
    Object.assign(out, {
      perAcceptedDraft: trend((s) => s.flow, (s) => s.accepted),
      perAgentReply: trend((s) => s.flow, (s) => s.accepted + s.posts),
    });
  }
  return out;
}

/**
 * The experiments' outcomes (`experimentOutcomes`) with each arm's impact (src/impact.js
 * `experimentImpact`) as its `impact`: an experiment or arm the outcomes do not count (a pinned
 * one's) has its impact alone.
 */
export function withImpact(outcomes, impact) {
  const out = { ...outcomes };
  for (const [x, arms] of Object.entries(impact || {})) {
    out[x] = { ...(out[x] || {}) };
    for (const [arm, counted] of Object.entries(arms)) {
      out[x][arm] = { ...(out[x][arm] || {}), impact: counted };
    }
  }
  return out;
}

/**
 * The experiments' arms side by side (`experimentsOf`) in the days `from` to `to`, each within its
 * window, from the priced `rows` of what `pick` selects that name an arm, with their drafts, what
 * their agents did, the quiet experiment's turns, and the comparison with the past the cron built
 * (src/experimentpast.js; without it, why not: no memory, or not built yet; one no longer built
 * again, without the memory, is `stale` once it missed a build), read here unless `kept` is it.
 */
export async function periodExperiments(env, window, pick, rows, now, kept = null) {
  const { from, to, runs = EXPERIMENTS } = window;
  return experimentsOf(rows, ...await Promise.all([
    experimentDrafts(env, { from, to }, pick, runs),
    experimentActions(env, { from, to }, pick),
    experimentTurns(env, { from, to }, pick),
    (kept ? Promise.resolve(kept) : readPasts(env)).then((built) => Object.fromEntries(PASTS
      .map((x) => {
        const past = pastOf(x, built, pick);
        const memory = memoryEnabled(env);
        if (!past) {
          return [x.id, { missing: memory ? 'building' : 'memory' }];
        }
        const missed = now - Date.parse(past.at) > 2 * STALE_MS;
        return [x.id, { ...past, stale: !memory && !past.settled && missed }];
      }))),
    // What became of the threads: left out, not zero, where it could not be read (a D1 timeout),
    // so the page still has the rest and no outcome is a failure's. With how opspile got the
    // cases moving (src/impact.js), each arm's `impact`, the same way.
    Promise.all([
      experimentOutcomes(env, { from, to }, pick, now).catch((e) => {
        console.log(JSON.stringify({ route: 'cogs', action: 'outcomes', error: e.message }));
        return {};
      }),
      experimentImpact(env, { from, to }, pick, now, runs).catch((e) => {
        console.log(JSON.stringify({ route: 'cogs', action: 'impact', error: e.message }));
        return {};
      }),
    ]).then(([outcomes, impact]) => withImpact(outcomes, impact)),
  ]), runs);
}

/**
 * The rows of `cogs_usage` from `from` to `to` (days) whose detail names an arm
 * (src/experiments.js `armTags`: the agents' model use and tool calls), by day, priced:
 * `{ day, service, metric, detail, org, team, quantity, usd }`. What the experiments are judged
 * by, without the rest of the period.
 */
export async function armRows(env, from, to) {
  const { results } = await env.DB.prepare(`SELECT day, service, metric, detail, org, team,
      SUM(quantity) AS quantity
    FROM cogs_usage WHERE day >= ? AND day <= ? AND detail LIKE '%#%=%'
    GROUP BY day, service, metric, detail, org, team`).bind(from, to).all();
  return (results || []).map((r) => ({
    ...r,
    usd: r.service === VOLUME || !known(r) ? 0 : costOf(r.service, r.metric, r.detail, r.quantity),
  }));
}

/**
 * An experiment's units in the comparison with its past (`built`, src/experimentpast.js), of what
 * `pick` selects, in the stratum its verdict reads (the quiet experiment's while quiet): per arm,
 * each unit's counts, the past's then the window's (`pastPos`). Null without it.
 */
export function pastUnits(experiment, built, pick = () => true) {
  const part = built?.experiments?.[experiment.id];
  if (!part || !Array.isArray(part.rows)) {
    return null;
  }
  const armIds = experiment.arms.map((a) => a.id);
  const stratified = STRATIFIED.has(experiment.id);
  const inIt = stratified ? STRATA.quiet : STRATA.all;
  const units = unitsOf(part.rows.filter(pick).filter(inIt), armIds);
  return {
    stratum: stratified ? 'quiet' : 'all',
    at: part.at || null,
    units: Object.fromEntries(armIds.map((a) => [a, [...units[a].values()].map((u) => u.x)])),
  };
}

/** Where a count of a period is in a unit's vector (`pastUnits`): 0 the past, 1 the window. */
export const pastPos = (count, w) => posOf(count, w);

/** The dashboard's numbers. `url`'s parameters: from, to, service, org, team, allocate, by. */
export async function cogsReport(env, url, { now = Date.now() } = {}) {
  const { from, to, days } = period(url, now);
  const unit = chartUnit({ from, days }, now);
  const services = csv(url.searchParams.get('service'));
  const orgs = csv(url.searchParams.get('org'));
  const teams = csv(url.searchParams.get('team'));
  const spread = url.searchParams.get('allocate') !== 'none';
  const by = BY.includes(url.searchParams.get('by')) ? url.searchParams.get('by') : 'services';
  const chartOf = (top) => chartRows(env, from, to, {
    orgs, teams, hourly: unit === 'hour', by, top,
  });
  // By customer, but none picked: the biggest customers' first, then their chart.
  const later = by === 'orgs' && !orgs.length;

  const [rows, early, firstDay, firstDraft, open] = await Promise.all([
    periodRows(env, from, to),
    later ? null : chartOf([]),
    env.DB.prepare('SELECT source, MIN(day) AS day FROM cogs_usage GROUP BY source').all()
      .then((r) => r.results || []).catch(() => []),
    draftsSince(env).catch(() => null),
    openDrafts(env).catch(() => []),
  ]);
  const since = Object.fromEntries(firstDay.map((r) => [r.source, r.day]));
  const estimate = estimateWindow({ from, to }, since, now);
  // Per accepted draft counts from the first whole day of the drafts' events too.
  const draftsDay = firstDraft ? firstDraft.slice(0, 10) : null;
  const draftEstimate = draftsDay
    ? estimateWindow({ from, to }, { ...since, drafts: draftsDay }, now) : null;

  const pick = (r) => (!orgs.length || orgs.includes(r.org))
    && (!teams.length || teams.includes(r.team));
  const inServices = (r) => !services.length || services.includes(r.service);
  const select = {
    pick, inServices, orgs, teams,
  };
  // The trends, while the rest is read: from the earlier window's first day on, every source
  // (and for the drafts', the drafts) counted.
  const win = trendWindows({ from, to, days }, now);
  const earlier = win && { from: win.prevFrom, to: win.prevTo };
  const whole = (firsts) => Boolean(win)
    && estimateWindow(earlier, firsts, now)?.from === win.prevFrom;
  const trendCosts = whole(since);
  const trendDrafts = Boolean(draftsDay) && whole({ drafts: draftsDay });
  const trending = trendCosts || trendDrafts ? trendsOf(env, win, {
    ...select, spread, costs: trendCosts, drafts: trendDrafts,
  }).catch((e) => {
    console.log(JSON.stringify({ route: 'cogs', action: 'trends', error: e.message }));
    return null;
  }) : null;
  const c = costed(rows, spread);
  const { weights, unpriced } = c;
  const all = totalsOf(c, select);
  // The estimates' part of the period: the same rows when it is the whole of it.
  const totalsFrom = async (start) => (start === from ? all
    : totalsOf(costed(await periodRows(env, start, to), spread), select));
  const est = estimate ? await totalsFrom(estimate.from) : null;
  let estD = null;
  if (draftEstimate) {
    estD = est && draftEstimate.from === estimate.from ? est : await totalsFrom(draftEstimate.from);
  }
  const perOf = (flow, n) => (est ? per(flow, n) : null);
  const perDraftOf = (flow) => (estD ? per(flow, acceptedOf(estD.drafts)) : null);
  const { chosen, messages, threads } = all;
  const top = later ? [...all.org.values()].filter((g) => g.key !== SHARED && g.flow > 0)
    .sort((a, b) => b.flow - a.flow).slice(0, CHART_GROUPS).map((g) => g.key) : null;
  const dayRows = later ? await chartOf(top) : early;
  const flowUsd = all.flow;

  const byService = SERVICES.map((s) => {
    const mine = chosen.filter((r) => r.service === s.id);
    const metrics = new Map();
    for (const r of mine) {
      const k = `${r.metric}\u0000${r.detail}`;
      const m = metrics.get(k) || {
        metric: r.metric,
        detail: r.detail,
        quantity: 0,
        usd: 0,
        stock: isStock(r.service, r.metric),
      };
      m.quantity += r.quantity;
      m.usd += r.usd;
      metrics.set(k, m);
    }
    const estFlow = est ? est.flowBy.get(s.id) || 0 : 0;
    return {
      id: s.id,
      name: s.name,
      flow: all.flowBy.get(s.id) || 0,
      stock: sum(mine.filter((r) => isStock(r.service, r.metric))),
      perMessage: perOf(estFlow, est?.messages),
      perThread: perOf(estFlow, est?.threads),
      perAcceptedDraft: perDraftOf(estD ? estD.flowBy.get(s.id) || 0 : 0),
      metrics: [...metrics.values()].map((m) => {
        const def = metricOf(s.id, m.metric);
        const p = unitPrice(s.id, m.metric, m.detail);
        return {
          ...m, label: def.label, unit: def.unit, per: p ? p.per : null, price: p ? p.usd : null,
        };
      }).sort((a, b) => b.usd - a.usd || b.quantity - a.quantity),
    };
  }).filter((s) => s.metrics.length).sort((a, b) => (b.flow + b.stock) - (a.flow + a.stock));

  // The chart: what is picked's own, and its share of the shared rows (or the shared rows, when
  // they are not shared out and Shared is picked, or nobody is).
  const part = new Map();
  const shareOf = (pool) => {
    if (!part.has(pool)) {
      part.set(pool, pickedShare(weights, pool, spread, pick));
    }
    return part.get(pool);
  };
  // By customer or team: whose a shared row of a pool is, `[customer or team, part]` of what is
  // picked, adding up to its `shareOf`; the customers not in `top` as OTHER.
  const keyOf = (org, team) => {
    if (by === 'teams') {
      return team;
    }
    return !top || org === SHARED || top.includes(org) ? org : OTHER;
  };
  const whose = new Map();
  const whoseOf = (pool) => {
    if (!whose.has(pool)) {
      const split = spread ? shares(weights, pool) : null;
      whose.set(pool, split
        ? split.filter(([org, team]) => pick({ org, team }))
          .map(([org, team, p]) => [keyOf(org, team), p])
        : [[keyOf(SHARED, pool), Number(pick({ org: SHARED, team: pool }))]]);
    }
    return whose.get(pool);
  };
  const costs = new Map();
  const groups = new Map();
  const add = (map, key, id, usd) => {
    if (usd) {
      const d = map.get(key) || {};
      d[id] = (d[id] || 0) + usd;
      map.set(key, d);
    }
  };
  for (const r of dayRows) {
    if (!known(r) || !inServices(r)) {
      // eslint-disable-next-line no-continue
      continue;
    }
    const f = r.who === SHARED ? shareOf(r.pool) : Number(pick(r));
    const cost = f ? costOf(r.service, r.metric, r.detail, r.quantity) : 0;
    const key = unit === 'hour' ? `${r.day} ${pad(r.hour)}` : r.day;
    add(costs, key, r.service, cost * f);
    if (cost && by !== 'services') {
      const parts = r.who === SHARED ? whoseOf(r.pool) : [[by === 'orgs' ? r.org : r.team, 1]];
      for (const [g, p] of parts) {
        add(groups, key, g, cost * p);
      }
    }
  }
  const chartColumns = columns(unit, from, to, costs, now);
  if (by !== 'services') {
    columns(unit, from, to, groups, now).forEach((col, i) => {
      chartColumns[i].groups = col.services;
    });
  }

  // Customers and teams: what they cost, of what is selected (but every customer, or team), and
  // per message and thread in the estimates' part of the period.
  const group = (key) => [...all[key].values()].map(({ drafts: gd = {}, ...g }) => {
    const e = est ? est[key].get(g.key) : null;
    const ed = estD ? estD[key].get(g.key) : null;
    return {
      ...g,
      accepted: acceptedOf(gd),
      agentPosts: gd.agent_posts || 0,
      perMessage: e ? per(e.flow, e.messages) : null,
      perThread: e ? per(e.flow, e.threads) : null,
      perAcceptedDraft: ed ? per(ed.flow, acceptedOf(ed.drafts || {})) : null,
    };
  }).sort((a, b) => b.flow - a.flow || b.messages - a.messages);

  // The agents' drafts of what is selected: what became of them in the period, and those open.
  const dr = all.drafts;
  const accepted = acceptedOf(dr);
  const decided = accepted + dr.drafts_discarded + dr.drafts_withdrawn;
  const drafts = {
    started: dr.agent_drafts,
    sent: dr.drafts_sent,
    edited: dr.drafts_edited,
    discarded: dr.drafts_discarded,
    withdrawn: dr.drafts_withdrawn,
    agentPosts: dr.agent_posts,
    accepted,
    decided,
    acceptance: decided ? accepted / decided : null,
    open: sum(open.filter(pick), (r) => r.n),
    estimate: draftEstimate,
  };

  const [orgNames, teamNames, scheduled] = await Promise.all([
    env.DB.prepare('SELECT slug, name, type FROM orgs').all().then((r) => r.results || []).catch(() => []),
    env.DB.prepare('SELECT slug, name FROM teams').all().then((r) => r.results || []).catch(() => []),
    modelRuns(env),
  ]);
  const runs = [...EXPERIMENTS, ...scheduled];
  const span = { from, to, runs };
  const orgInfo = new Map(orgNames.map((o) => [o.slug, o]));
  const teamInfo = new Map(teamNames.map((t) => [t.slug, t]));
  const trends = trending ? await trending : null;

  return {
    from,
    to,
    days,
    allocate: spread ? 'messages' : 'none',
    filters: { service: services, org: orgs, team: teams },
    estimate,
    totals: {
      flow: flowUsd,
      flowMonthly: est ? (est.flow / estimate.days) * 30.44 : null,
      stock: all.stock,
      messages,
      threads,
      perMessage: perOf(est?.flow, est?.messages),
      perThread: perOf(est?.flow, est?.threads),
      perAcceptedDraft: perDraftOf(estD?.flow),
      perAgentReply: estD
        ? per(estD.flow, acceptedOf(estD.drafts) + estD.drafts.agent_posts) : null,
    },
    drafts,
    trends: trends && {
      window: {
        from: win.from,
        to: win.to,
        prevFrom: win.prevFrom,
        prevTo: win.prevTo,
        days: win.days,
        size: win.size,
      },
      ...trends,
    },
    services: byService,
    // The experiments' arms in the period, asked for (`experiments=arms`): the dashboard has them
    // on a page of their own (src/cogs/experiments.js), over each experiment's own window.
    ...(url.searchParams.get('experiments') === 'arms' ? {
      experiments: await periodExperiments(env, span, pick, [...chosen, ...all.tools], now),
    } : {}),
    // The experiments' names and arms', for the metrics' details (`…#prompt=short`).
    arms: runs.map((x) => ({
      id: x.id,
      title: x.title,
      from: x.from,
      until: x.until,
      arms: x.arms.map((a) => ({ id: a.id, label: a.label })),
    })),
    chart: { unit, by, columns: chartColumns },
    orgs: group('org').map((g) => ({
      ...g,
      org: g.key,
      name: g.key === SHARED ? 'Shared' : (orgInfo.get(g.key)?.name || g.key),
      type: orgInfo.get(g.key)?.type || (g.key === SHARED ? 'shared' : 'customer'),
    })),
    teams: group('team').map((g) => ({
      ...g,
      team: g.key,
      name: g.key === SHARED ? 'No team' : (teamInfo.get(g.key)?.name || g.key),
    })),
    since: { ...since, ...(draftsDay ? { drafts: draftsDay } : {}) },
    unpriced,
    prices: priceList(),
  };
}
