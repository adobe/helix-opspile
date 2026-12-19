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

/*
 * How opspile gets support cases moving (`GET /api/admin/cogs/impact`, the admin team; the
 * Impact view of the Experiments page; docs/ARCHITECTURE.md, "Impact"). Five questions, each
 * answered for the period's cases worked with opspile against those worked without it, and then
 * for each experiment's arms and each tool of the agents:
 *
 * - `faster`: is a case resolved sooner after Adobe's first reply?
 * - `likely`: is it resolved within a week of that reply more often?
 * - `deescalate`: does a case that was high or critical calm down (its urgency falls, or it is
 *   resolved) sooner?
 * - `response`: does a person answer a customer who waits sooner on a day they use opspile?
 * - `reach`: does a person reach more customers on a day they use opspile?
 *
 * Using opspile is a day with a sign-in (src/usage.js: a page loaded, something done there, a
 * tool called from an MCP client), as the person's UTC day. A case (an inbox entry of a customer's
 * channel whose root is in the period, from its customer's first message) is worked with opspile
 * from the first time anyone from Adobe worked it with opspile (`engagedAt`), whenever that came:
 * a post of someone who used opspile that day, a post as the app or sent from it, the agent's own
 * post, a message to its agent, a decision on its agent's draft. Its time before then counts as
 * without opspile, its time after as with it (`stretch`: a case is two rows, src/survival.js), so
 * every engagement counts and a case that lasts longer, and so has more chances to be worked with
 * opspile, gets no credit for the hours before it was. The same for a tool: a case's time from
 * its agent's first use of it on, against its time before, from its agent's first use of any.
 * Its resolution is the first resolved judgement after the reply (src/judgements.js: Clef's
 * resolved_p ≥ 0.5, a staff ✅ on a member's root, the agent's resolve_thread); its urgency at a
 * time the latest judgement then (the agent's over Clef's where it is later).
 *
 * The answers compare like with like only as far as what was used is all that differs: the
 * people, customers and cases that come to opspile may differ in other ways. The experiments'
 * arms were assigned at random, so a difference between them is what the experiment did; the
 * tools are not, so theirs says only that the cases moved differently once a tool was used.
 * A time to an event is compared by the pace of its groups (src/survival.js `hazardRatio`), every
 * case counted for as long as it was followed, resolved or not; the week's share from each group's
 * Kaplan–Meier curve, its interval from the customers resampled (`weekShareOf`); a count per day
 * by the ratio of means, each person a cluster (src/experimentmetrics.js `clustered`).
 * A comparison with too few cases, events or clusters has no answer (null), never "no change".
 */

import { assignedArm, EXPERIMENTS, unitOf } from './experiments.js';
import { clustered, verdictOf } from './experimentmetrics.js';
import { isStaffDomain } from './lookup.js';
import { modelRuns } from './modelruns.js';
import { hazardRatio, kaplanMeier } from './survival.js';

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
/** How long a case is followed after its first reply, at most. */
export const FOLLOW_DAYS = 30;
/** "Within a week": the share `likely` counts, of the cases whose reply is a week old. */
export const LIKELY_DAYS = 7;
/** The urgency from which a case is escalated: high (2) or critical (3), as the inbox's. */
export const ESCALATED = 2;
/** The periods the view offers, in days, and the one it starts with. */
export const PERIODS = [28, 56, 91];
export const DEFAULT_DAYS = 56;
/** Clef's resolved_p from which a thread is resolved (src/resolve.js). */
const RESOLVED_P = 0.5;
/** The fewest cases on either side of a tool before it is compared. */
export const MIN_EXPOSED = 10;
/**
 * The threads that are customers' (`t` the thread, `o` its org, LEFT JOINed): of an org, and not a
 * vendor's (a vendor's case is Adobe's own, src/vendors.js). The cases and the posts that reach
 * customers are both of these, so every question counts the same people.
 */
const CUSTOMERS = "t.org != '' AND COALESCE(o.type, 'customer') != 'vendor'";
const CHUNK = 300;
const AT_ONCE = 4;

export const QUESTIONS = [
  {
    id: 'faster',
    title: 'Does using opspile lead to faster resolution?',
    measure: 'Pace of resolution after Adobe\'s first reply',
    kind: 'pace',
  },
  {
    id: 'likely',
    title: 'Does using opspile make resolution more likely?',
    measure: `Resolved within ${LIKELY_DAYS} days of Adobe's first reply`,
    kind: 'share',
  },
  {
    id: 'deescalate',
    title: 'Does using opspile lead to faster de-escalation?',
    measure: 'Pace from first being high or critical to lower urgency or resolved',
    kind: 'pace',
  },
  {
    id: 'response',
    title: 'Does using opspile lead to faster Adobe response times?',
    measure: 'Pace of a person\'s answer to a waiting customer, their days with and without opspile',
    kind: 'pace',
  },
  {
    id: 'reach',
    title: 'Does using opspile lead to more customers reached per user?',
    measure: 'Customers a person posted to, per day they posted, with and without opspile',
    kind: 'count',
  },
];

const iso = (ms) => new Date(ms).toISOString();
const csv = (v) => [...new Set(String(v || '').split(',').map((x) => x.trim()).filter(Boolean))];
const dayOf = (ms) => iso(ms).slice(0, 10);
const hours = (ms) => ms / HOUR_MS;

const chunks = (list) => Array.from(
  { length: Math.ceil(list.length / CHUNK) },
  (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK),
);

/** The rows of `sql` (its first `?` a JSON list of `keys`, then `binds`), chunk by chunk. */
async function byChunk(env, sql, keys, binds = []) {
  const out = [];
  const all = chunks([...new Set(keys)]);
  for (let i = 0; i < all.length; i += AT_ONCE) {
    // eslint-disable-next-line no-await-in-loop
    out.push(...await Promise.all(all.slice(i, i + AT_ONCE).map((k) => env.DB.prepare(sql)
      .bind(JSON.stringify(k), ...binds).all().then((r) => r.results || []))));
  }
  return out.flat();
}

const groupBy = (rows, key) => {
  const m = new Map();
  for (const r of rows) {
    const k = key(r);
    (m.get(k) || m.set(k, []).get(k)).push(r);
  }
  return m;
};

/** The period asked for: `days` back from today (PERIODS), or `from` and `to` (days, UTC). */
export function periodOf(url, now = Date.now()) {
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (day.test(from || '') && day.test(to || '') && from <= to) {
    return { from, to, days: null };
  }
  const asked = Number(url.searchParams.get('days'));
  const days = PERIODS.includes(asked) ? asked : DEFAULT_DAYS;
  return { from: dayOf(now - (days - 1) * DAY_MS), to: dayOf(now), days };
}

// ---- reading ------------------------------------------------------------------------------

/**
 * The period's cases: the entries of customers' channels (`CUSTOMERS`: not a vendor's) whose root
 * is in [since, until), with their members' keys, `pick`ed by customer and team.
 */
async function readCases(env, since, until, pick) {
  const { results } = await env.DB.prepare(`SELECT t.thread, t.org, t.team, t.channel_id,
      t.source, t.tenant, t.root_id FROM threads t LEFT JOIN orgs o ON o.slug = t.org
    WHERE t.root_at >= ? AND t.root_at < ? AND t.kind = 'channel' AND t.imported = 0
      AND t.logical_thread IS NULL AND ${CUSTOMERS}`).bind(since, until).all();
  const anchors = (results || []).filter(pick);
  const members = anchors.length ? await byChunk(
    env,
    `SELECT thread, logical_thread, source, tenant,
      channel_id, root_id FROM threads WHERE logical_thread IN (SELECT value FROM json_each(?))`,
    anchors.map((a) => a.thread),
  ) : [];
  const byEntry = groupBy(members, (m) => m.logical_thread);
  return anchors.map((a) => ({
    entry: a.thread,
    org: a.org || '',
    team: a.team || '',
    channel: a.channel_id,
    members: [a, ...(byEntry.get(a.thread) || [])],
  }));
}

/** Whose ✅ were staff's: the reactions' user keys that are Adobe's people. */
async function staffKeys(env, keys) {
  if (!keys.length) {
    return new Set();
  }
  const rows = await byChunk(env, `SELECT i.source || ':' || i.tenant || ':' || i.user_id AS k,
      MAX(COALESCE(p.staff, 0), COALESCE(i.staff, 0)) AS staff, i.email
    FROM identities i LEFT JOIN people p ON p.id = i.person
    WHERE i.source || ':' || i.tenant || ':' || i.user_id IN (SELECT value FROM json_each(?))`, keys);
  return new Set(rows.filter((r) => r.staff || isStaffDomain(env, r.email)).map((r) => r.k));
}

/** What every case's members and entry hold: messages, posts, judgements, tools and arms. */
async function readEvents(env, cases, now) {
  const memberKeys = cases.flatMap((c) => c.members.map((m) => m.thread));
  const entries = cases.map((c) => c.entry);
  const until = iso(now);
  const [
    messages, appPosts, agentPosts, judged, tools, pins, sidebar, decisions, posted,
  ] = await Promise.all([
    byChunk(env, `SELECT thread, at, staff, person FROM messages
      WHERE thread IN (SELECT value FROM json_each(?)) AND counted = 1 AND deleted = 0
        AND at <= ?`, memberKeys, [until]),
    byChunk(env, `SELECT thread, person, at FROM app_posts
      WHERE thread IN (SELECT value FROM json_each(?)) AND at <= ?`, memberKeys, [until]),
    byChunk(env, `SELECT thread, at FROM draft_events
      WHERE thread IN (SELECT value FROM json_each(?)) AND by_agent = 1
        AND (action = 'posted' OR (action = 'sent' AND how = 'agent')) AND at <= ?`, entries, [until]),
    byChunk(
      env,
      `SELECT thread, question, source, who, through, value, message FROM judgements
      WHERE thread IN (SELECT value FROM json_each(?)) AND through <= ?`,
      [...memberKeys, ...entries],
      [until],
    ),
    byChunk(env, `SELECT thread, tool, at FROM agent_tool_uses
      WHERE thread IN (SELECT value FROM json_each(?)) AND at <= ?`, entries, [until]),
    byChunk(env, `SELECT name, experiment, arm FROM agent_arms
      WHERE name IN (SELECT value FROM json_each(?))`, entries),
    // How Adobe's people worked the case in opspile, whenever: a message to its agent, a
    // decision on its agent's draft, a post sent from opspile.
    byChunk(env, `SELECT thread, person, at FROM sidebar_messages
      WHERE thread IN (SELECT value FROM json_each(?)) AND role = 'person' AND at <= ?`, entries, [until]),
    byChunk(env, `SELECT thread, person, at FROM draft_events
      WHERE thread IN (SELECT value FROM json_each(?)) AND by_agent = 0
        AND action IN ('sent', 'discarded') AND at <= ?`, entries, [until]),
    byChunk(env, `SELECT thread, person, at FROM person_posts
      WHERE thread IN (SELECT value FROM json_each(?)) AND at <= ?`, [...memberKeys, ...entries], [until]),
  ]);
  const checkers = await staffKeys(env, [...new Set(judged.filter((j) => j.source === 'check')
    .map((j) => j.who))]);
  return {
    messages, appPosts, agentPosts, judged, tools, pins, checkers, sidebar, decisions, posted,
  };
}

/** The sign-in days of the period and the day before: `${person}|${day}`, and since when. */
async function readSignins(env, from, to) {
  const [{ results }, first] = await Promise.all([
    env.DB.prepare('SELECT DISTINCT person, day FROM signins WHERE day >= ? AND day <= ?')
      .bind(from, to).all(),
    env.DB.prepare('SELECT MIN(day) AS day FROM signins WHERE via != \'trace\'').first(),
  ]);
  return {
    days: new Set((results || []).map((r) => `${r.person}|${r.day}`)),
    since: (first && first.day) || null,
  };
}

/**
 * The period's posts of Adobe's people in customers' channels, each with its customer: whom
 * they reached, by person and day (`reach`). `people`, when given, only theirs.
 */
async function readReach(env, since, until, orgs) {
  const { results } = await env.DB.prepare(`SELECT m.person, m.at, t.org FROM messages m
      JOIN threads t ON t.thread = m.thread
      LEFT JOIN orgs o ON o.slug = t.org
    WHERE m.at >= ? AND m.at < ? AND m.staff = 1 AND m.counted = 1 AND m.deleted = 0
      AND m.person IS NOT NULL AND t.kind = 'channel' AND ${CUSTOMERS}`).bind(since, until).all();
  return (results || []).filter((r) => !orgs.length || orgs.includes(r.org));
}

/** The members of `teams`, or null for everyone. */
async function teamPeople(env, teams) {
  if (!teams.length) {
    return null;
  }
  const rows = await byChunk(env, `SELECT DISTINCT person FROM team_members
    WHERE team IN (SELECT value FROM json_each(?))`, teams);
  return new Set(rows.map((r) => r.person));
}

// ---- a case, as followed --------------------------------------------------------------------

const level = (v) => Math.max(0, Math.min(3, Math.round(v)));

/**
 * The cases with what happened in them: `start` (the customer's first message), `replies` (ours,
 * by person, or null for the agent), `first` (the first after the start), `resolutions` (the
 * times it was judged resolved, sorted), `urgency(t)`, `calmed(t, from)`, `tools` (first use by
 * tool) and `agentFrom` (the first of them), `pins`, the waits answered (`answers`: `{ person,
 * at, waited }` in ms), and `engagements`: every time someone from Adobe worked it, sorted.
 */
export function followCases(cases, ev) {
  const memberOf = new Map();
  const roots = new Set();
  for (const c of cases) {
    for (const m of c.members) {
      memberOf.set(m.thread, c.entry);
      roots.add(`${m.source}:${m.tenant}:${m.channel_id}:${m.root_id}`);
    }
    memberOf.set(c.entry, c.entry);
  }
  const of = (rows, k = 'thread') => groupBy(rows.filter((r) => memberOf.has(r[k])), (r) => memberOf.get(r[k]));
  const messages = of(ev.messages);
  const appPosts = of(ev.appPosts);
  const agentPosts = of(ev.agentPosts);
  const judged = of(ev.judged);
  const tools = of(ev.tools);
  const pins = of(ev.pins, 'name');
  const inOpspile = of([...(ev.sidebar || []), ...(ev.decisions || []), ...(ev.posted || [])]);
  const out = [];
  for (const c of cases) {
    const msgs = (messages.get(c.entry) || []).map((m) => ({ ...m, t: Date.parse(m.at) }));
    const customer = msgs.filter((m) => !m.staff).sort((a, b) => a.t - b.t);
    if (customer.length) {
      const start = customer[0].t;
      // Ours: a person's post (as themselves, or as the app from the inbox) or the agent's.
      const replies = [
        ...msgs.filter((m) => m.staff && m.person).map((m) => ({ person: m.person, t: m.t })),
        ...(appPosts.get(c.entry) || []).map((p) => ({ person: p.person, t: Date.parse(p.at) })),
        ...(agentPosts.get(c.entry) || []).map((p) => ({ person: null, t: Date.parse(p.at) })),
      ].sort((a, b) => a.t - b.t);
      const first = replies.find((r) => r.t > start) || null;
      const js = (judged.get(c.entry) || []).map((j) => ({ ...j, t: Date.parse(j.through) }))
        .sort((a, b) => a.t - b.t);
      const resolutions = js.filter((j) => j.question === 'resolved' && (
        (j.source === 'clef' && j.value >= RESOLVED_P)
        || (j.source === 'agent' && j.value === 1)
        || (j.source === 'check' && j.value === 1 && roots.has(j.message) && ev.checkers.has(j.who))
      )).map((j) => j.t);
      const urgencies = js.filter((j) => j.question === 'urgency');
      // The urgency as of `t`: the latest judgement, the agent's where it is later than Clef's
      // and still gives one.
      const urgency = (t) => {
        let clef = null;
        let agent = null;
        for (const j of urgencies) {
          if (j.t > t) {
            break;
          }
          if (j.source === 'clef') {
            clef = j;
          } else if (j.source === 'agent') {
            agent = j;
          }
        }
        const chosen = agent && agent.value !== null && (!clef || agent.t >= clef.t) ? agent : clef;
        return chosen && chosen.value !== null ? level(chosen.value) : null;
      };
      // When after `t` its urgency first fell below `from`, or null.
      const calmed = (t, from) => {
        const later = urgencies.filter((j) => j.t > t);
        const hit = later.find((j) => {
          const u = urgency(j.t);
          return u !== null && u < from;
        });
        return hit ? hit.t : null;
      };
      // The waits we answered: from the customer's first message after our latest, to our next.
      const answers = [];
      let waiting = null;
      for (const m of [...customer.map((x) => ({ t: x.t, customer: true })), ...replies]
        .sort((a, b) => a.t - b.t || (a.customer ? -1 : 1))) {
        if (m.customer) {
          waiting ??= m.t;
        } else {
          if (waiting !== null && m.person) {
            answers.push({ person: m.person, t: m.t, waited: m.t - waiting });
          }
          waiting = null;
        }
      }
      // Every time someone from Adobe worked it: their posts (with opspile if they used it that
      // day, `person`), and what was done in opspile itself (`opspile`): a post as the app or sent
      // from it, the agent's own post, a message to the agent, a decision on its draft.
      const engagements = [
        ...replies.map((r) => (r.person === null
          ? { t: r.t, opspile: true } : { t: r.t, person: r.person })),
        ...(appPosts.get(c.entry) || []).map((p) => ({ t: Date.parse(p.at), opspile: true })),
        ...(inOpspile.get(c.entry) || []).map((p) => ({ t: Date.parse(p.at), opspile: true })),
      ].sort((a, b) => a.t - b.t);
      const used = new Map((tools.get(c.entry) || []).map((u) => [u.tool, Date.parse(u.at)]));
      out.push({
        ...c,
        start,
        first,
        resolutions,
        urgency,
        calmed,
        answers,
        engagements,
        tools: used,
        // When its agent first used any tool: from then on it is a case with an agent at work.
        agentFrom: used.size ? Math.min(...used.values()) : null,
        urgencyTimes: urgencies.map((j) => j.t),
        pins: new Map((pins.get(c.entry) || []).map((p) => [p.experiment, p.arm])),
      });
    }
  }
  return out;
}

/** The first time at or after `t` in sorted `times`, or null. */
const firstFrom = (times, t) => times.find((x) => x >= t) ?? null;

/** A case followed from `t0` to `end` (or for as long as it can be): `{ t, e }` in hours. */
function followed(t0, end, now) {
  const stop = Math.min(now, t0 + FOLLOW_DAYS * DAY_MS);
  const e = end !== null && end <= stop;
  return { t: Math.max(hours((e ? end : stop) - t0), 1 / 60), e };
}

/**
 * The subjects of the case questions for the cases `followed` by `cases`, each case's group by
 * `groupOf(case)` (1, 0, or null to leave it out): `faster`, `deescalate` (time-to-event) and
 * `likely` (resolved within the week, of the cases whose reply is a week old).
 */
export function caseSubjects(cases, groupOf, now, clusterOf = (c) => c.org || c.entry) {
  const faster = [];
  const deescalate = [];
  const likely = [];
  for (const c of cases) {
    const x = c.first ? groupOf(c) : null;
    if (x !== null && c.first.t <= now) {
      const t0 = c.first.t;
      const resolvedBefore = c.resolutions.some((r) => r >= c.start && r < t0);
      if (!resolvedBefore) {
        const resolved = firstFrom(c.resolutions, t0);
        const cl = clusterOf(c);
        faster.push({ ...followed(t0, resolved, now), x, c: cl });
        if (now - t0 >= LIKELY_DAYS * DAY_MS) {
          likely.push({ x, c: cl, y: resolved !== null && resolved - t0 <= LIKELY_DAYS * DAY_MS });
        }
        const u = c.urgency(t0);
        if (u !== null && u >= ESCALATED) {
          const calm = c.calmed(t0, u);
          const end = [resolved, calm].filter((v) => v !== null).sort((a, b) => a - b)[0] ?? null;
          deescalate.push({ ...followed(t0, end, now), x, c: cl });
        }
      }
    }
  }
  return { faster, deescalate, likely };
}

// ---- counting all of it: a case's time in each group ------------------------------------------

/**
 * When case `c` was first worked with opspile, or null: the first of its `engagements` that was in
 * opspile itself, or a post of someone who used opspile that day (`used(person, t)`). Whenever it
 * came: before Adobe's first reply, with it or long after.
 */
export function engagedAt(c, used) {
  const hit = c.engagements.find((g) => g.opspile || used(g.person, g.t));
  return hit ? hit.t : null;
}

/** The first time from its start that case `c` was high or critical, and how high, or null. */
function escalation(c) {
  for (const t of [c.start, ...c.urgencyTimes.filter((x) => x > c.start)]) {
    const u = c.urgency(t);
    if (u !== null && u >= ESCALATED) {
      return { t, u };
    }
  }
  return null;
}

/**
 * Case `c`'s time from `origin` to `end` (null: not yet) as rows of src/survival.js, hours from
 * the origin: from `enter` on (the origin, or later), until `end`, `now`, `close` or FOLLOW_DAYS
 * after the origin, whichever comes first; in group 0 until `from` (when it joined group 1: at
 * or before the time it is counted from, group 1 all along; null, never) and in group 1 after.
 * Every hour counts in the group the case was in then, so a case that lasts longer has no more
 * chances to be in group 1 than its hours give it.
 */
export function stretch(c, {
  origin, enter = origin, end, from, now, close = Infinity, cluster,
}) {
  const stop = Math.min(now, close, origin + FOLLOW_DAYS * DAY_MS);
  const e = end !== null && end <= stop;
  const exit = e ? end : stop;
  const a = Math.max(enter, origin);
  if (exit < a || (exit === a && !e)) {
    return [];
  }
  const h = (t) => hours(t - origin);
  const row = (lo, hi, x, ev) => ({
    id: c.entry, c: cluster, a: h(lo), t: Math.max(h(hi), h(lo) + 1 / 60), e: ev, x,
  });
  if (from === null || from >= exit) {
    return [row(a, exit, 0, e)];
  }
  if (from <= a) {
    return [row(a, exit, 1, e)];
  }
  return [row(a, from, 0, false), row(from, exit, 1, e)];
}

/**
 * The rows of the case questions: `faster` (from Adobe's first reply to the case's resolution,
 * of the cases not resolved before it) and `deescalate` (from the first time the case was high or
 * critical to its calming down below that, or its resolution). `fromOf(c)` is when the case
 * joined group 1 (null: never; undefined: the case is left out), `enterOf(c)` from when it is
 * counted (null: left out), `clusterOf(c)` its cluster.
 */
export function caseRows(cases, fromOf, now, {
  clusterOf = (c) => c.org || c.entry, enterOf = () => -Infinity, close = Infinity,
} = {}) {
  const faster = [];
  const deescalate = [];
  for (const c of cases) {
    const from = fromOf(c);
    const enter = enterOf(c);
    if (from !== undefined && enter !== null) {
      const cluster = clusterOf(c);
      const t0 = c.first ? c.first.t : null;
      if (t0 !== null && t0 <= Math.min(now, close)
        && !c.resolutions.some((r) => r >= c.start && r < t0)) {
        faster.push(...stretch(c, {
          origin: t0, enter, end: firstFrom(c.resolutions, t0), from, now, close, cluster,
        }));
      }
      const esc = escalation(c);
      if (esc && esc.t <= Math.min(now, close)) {
        const ends = [firstFrom(c.resolutions, esc.t), c.calmed(esc.t, esc.u)]
          .filter((v) => v !== null);
        deescalate.push(...stretch(c, {
          origin: esc.t,
          enter,
          end: ends.length ? Math.min(...ends) : null,
          from,
          now,
          close,
          cluster,
        }));
      }
    }
  }
  return { faster, deescalate };
}

/** The rows from each case's start to its first reply, as `caseRows` counts them. */
export function replyRows(cases, fromOf, now, {
  clusterOf = (c) => c.org || c.entry, enterOf = () => -Infinity, close = Infinity,
} = {}) {
  const out = [];
  for (const c of cases) {
    const from = fromOf(c);
    const enter = enterOf(c);
    if (from !== undefined && enter !== null && c.start <= Math.min(now, close)) {
      out.push(...stretch(c, {
        origin: c.start,
        enter,
        end: c.first ? c.first.t : null,
        from,
        now,
        close,
        cluster: clusterOf(c),
      }));
    }
  }
  return out;
}

// ---- comparing ------------------------------------------------------------------------------

/**
 * The time-to-event side of one group: its cases (`n`, each counted where it spent time), events,
 * case-days, median and the share by a day and a week, each from the time the cases spent in it
 * (a case that joined it late counted only from then).
 */
function side(subjects) {
  if (!subjects.length) {
    return {
      n: 0, events: 0, days: 0, median: null, day: null, week: null,
    };
  }
  const k = kaplanMeier(subjects);
  return {
    n: k.n,
    events: k.events,
    days: subjects.reduce((sum, r) => sum + (r.t - (r.a || 0)), 0) / 24,
    median: k.median,
    day: k.within(24),
    week: k.within(7 * 24),
  };
}

/** A pace comparison: `{ groups: { with, without }, effect, verdict }`. */
export function paceOf(subjects, options) {
  const hr = hazardRatio(subjects, options);
  const effect = hr ? { change: hr.ratio - 1, lo: hr.lo - 1, hi: hr.hi - 1 } : null;
  return {
    groups: {
      with: side(subjects.filter((s) => s.x)),
      without: side(subjects.filter((s) => !s.x)),
    },
    effect,
    verdict: effect ? verdictOf(effect, 'higher') : 'none',
    clusters: hr ? hr.clusters : new Set(subjects.map((s) => s.c)).size,
  };
}

/**
 * A ratio of means by cluster: `rows` `{ x, c, y }` (y a number or a boolean), compared as the
 * mean of group 1 over group 0's, each cluster's sum over its count.
 */
export function ratioOf(rows, { min = MIN_EXPOSED } = {}) {
  const units = (x) => [...groupBy(rows.filter((r) => Boolean(r.x) === x), (r) => r.c).values()]
    .map((us) => ({ y: us.reduce((s, r) => s + Number(r.y), 0), n: us.length }));
  const t = units(true);
  const c = units(false);
  const mean = (us) => {
    const n = us.reduce((s, u) => s + u.n, 0);
    return n ? us.reduce((s, u) => s + u.y, 0) / n : null;
  };
  const n1 = rows.filter((r) => r.x).length;
  const n0 = rows.length - n1;
  const effect = n1 >= min && n0 >= min ? clustered(t, c) : null;
  return {
    groups: { with: { n: n1, mean: mean(t) }, without: { n: n0, mean: mean(c) } },
    effect,
    verdict: effect ? verdictOf(effect, 'higher') : 'none',
    clusters: new Set(rows.map((r) => r.c)).size,
  };
}

/** Bootstrap resamples of the week's share (`weekShareOf`): the questions', and the drivers'. */
export const RESAMPLES = 200;
export const DRIVER_RESAMPLES = 60;

/**
 * The share resolved within a week (`rows` as `caseRows`' `faster`), in each group as its time
 * there has it (Kaplan–Meier of each group's rows, a case that joined late from then), and group
 * 1's against group 0's: `{ groups, effect, verdict }`, its 95% interval from `resamples` of the
 * customers (each with every row of its cases), the same on every run. Null effect where a group
 * has fewer than MIN_EXPOSED cases or 5 resolved, or there are fewer than 5 customers.
 */
export function weekShareOf(rows, { resamples = RESAMPLES, min = MIN_EXPOSED } = {}) {
  const week = 7 * 24;
  const groups = {
    with: side(rows.filter((r) => r.x)),
    without: side(rows.filter((r) => !r.x)),
  };
  const clusters = [...groupBy(rows, (r) => r.c).values()];
  const enough = groups.with.n >= min && groups.without.n >= min && groups.with.events >= 5
    && groups.without.events >= 5 && clusters.length >= 5 && groups.without.week > 0
    && groups.with.week > 0;
  let effect = null;
  if (enough) {
    let seed = 7;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) % (2 ** 32);
      return seed / 2 ** 32;
    };
    const share = (rs, x) => kaplanMeier(rs.filter((r) => Boolean(r.x) === x)).within(week);
    const logs = [];
    for (let b = 0; b < resamples; b += 1) {
      const rs = [];
      clusters.forEach((_, i) => {
        const picked = clusters[Math.floor(rnd() * clusters.length)];
        // A resampled customer is a customer of its own: its cases apart from its other draws.
        rs.push(...picked.map((r) => ({ ...r, c: i, id: `${r.id}|${i}` })));
      });
      const f1 = share(rs, true);
      const f0 = share(rs, false);
      if (f1 > 0 && f0 > 0) {
        logs.push(Math.log(f1 / f0));
      }
    }
    if (logs.length >= resamples * 0.9) {
      logs.sort((p, q) => p - q);
      const q = (v) => logs[Math.min(logs.length - 1, Math.floor(v * logs.length))];
      effect = {
        change: groups.with.week / groups.without.week - 1,
        lo: Math.exp(q(0.025)) - 1,
        hi: Math.exp(q(0.975)) - 1,
      };
    }
  }
  return {
    groups,
    effect,
    verdict: effect ? verdictOf(effect, 'higher') : 'none',
    clusters: clusters.length,
  };
}

/** Only the effect and verdict of a comparison, and how many it rests on: for the drivers. */
const brief = (cmp) => (cmp ? {
  effect: cmp.effect,
  verdict: cmp.verdict,
  n: [cmp.groups.without.n, cmp.groups.with.n],
} : null);

// ---- the report -----------------------------------------------------------------------------

/** The experiments whose arms can be compared over [since, until): code's and model runs. */
async function experimentsOf(env, since, until) {
  const runs = await modelRuns(env).catch(() => []);
  return [...EXPERIMENTS, ...runs.filter((r) => !EXPERIMENTS.some((x) => x.id === r.id))]
    .filter((x) => Date.parse(x.from) < until && Date.parse(x.until) > since)
    .filter((x) => !x.applies || x.applies(env) || x.pinned);
}

/** The arm of case `c` in experiment `x`, or null. */
function armOf(x, c) {
  if (x.pinned) {
    return c.pins.get(x.id) || null;
  }
  const unit = unitOf(x, { name: c.entry, org: c.org, channel: c.channel });
  return unit ? assignedArm(x, unit)?.id || null : null;
}

/** Hours as days. */
const daysOf = (h) => h / 24;

/**
 * What became of experiment `x`'s arm `arm` among `cases` (followed, `followCases`), as the facts
 * of src/experimentmetrics.js count it (`impact_*`): the cases answered, those whose first reply
 * was worked with opspile (`worked(c)`, as the first metric of it had it) and those worked with it
 * at any time by then (`engagedOf(c)`, `engaged`), with the case-days after the first reply that
 * were (`engaged_days`); resolution, a week's share and de-escalation from Adobe's
 * first reply, each with the case-days followed; and the first reply from the customer's first
 * message. A pace is its events over its case-days at risk (a Poisson rate: every case counted for
 * as long as it was followed, resolved or not), so its ratio between two arms is their pace's.
 *
 * Nothing after `close` counts (the window's end and FOLLOW_DAYS: `experimentImpact`), as though
 * it were now then: a case is followed until then at most, one Adobe first answered after it is
 * not answered, and a week's share counts the cases whose week after the reply ended by then. So
 * the facts are final at `close` (the metrics' `horizon`), however late a reply comes: a case
 * stopped short is counted for the days it was followed, which a pace takes as they are.
 */
export function armImpact(cases, inArm, worked, now, close = Infinity, engagedOf = () => null) {
  const at = Math.min(now, close);
  const mine = cases.filter(inArm);
  // Its time from Adobe's first reply and from its first escalation, with opspile and without
  // (`engagedOf`, whenever it came), and from its start to the first reply.
  const time = caseRows(mine, engagedOf, at);
  const replies = replyRows(mine, () => null, at);
  const s = caseSubjects(mine, () => 1, at);
  const answered = mine.filter((c) => c.first && c.first.t <= at);
  const sum = (rows) => rows.reduce((a, r) => a + daysOf(r.t - (r.a || 0)), 0);
  const events = (rows) => rows.filter((r) => r.e).length;
  const distinct = (rows) => new Set(rows.map((r) => r.id)).size;
  return {
    answered: answered.length,
    worked: answered.filter((c) => worked(c)).length,
    engaged: answered.filter((c) => {
      const t = engagedOf(c);
      return t !== null && t <= at;
    }).length,
    engaged_days: sum(time.faster.filter((r) => r.x)),
    followed: distinct(time.faster),
    resolved: events(time.faster),
    followed_days: sum(time.faster),
    week_cases: s.likely.length,
    resolved_week: s.likely.filter((r) => r.y).length,
    // As the first version of the metric had them, from Adobe's first reply (`deescalation_pace`
    // v1 names these), and from the first time the case was high or critical (v2).
    escalated: s.deescalate.length,
    calmed: events(s.deescalate),
    escalated_days: sum(s.deescalate),
    escalated_any: distinct(time.deescalate),
    calmed_any: events(time.deescalate),
    escalated_any_days: sum(time.deescalate),
    waiting: distinct(replies),
    replied: events(replies),
    waiting_days: sum(replies),
  };
}

/** An arm's impact with nothing counted (`armImpact`). */
export const noImpact = () => armImpact([], () => false, () => 0, 0);

/**
 * The impact facts of the experiments `runs` (src/experiments.js's and the admin team's model
 * comparisons) in the days `from` to `to`, each over the cases whose customer's first message
 * came in its window, at `now`, of what `pick` selects: `{ [experiment]: { [arm]: armImpact } }`.
 * A pinned experiment's arm is the thread's pin (`agent_arms`), the others' by the unit's hash.
 */
export async function experimentImpact(
  env,
  { from, to },
  pick = () => true,
  now = Date.now(),
  runs = EXPERIMENTS,
) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Math.min(now, Date.parse(`${to}T00:00:00Z`) + DAY_MS);
  const spans = runs.map((x) => ({
    x, lo: Math.max(start, Date.parse(x.from)), hi: Math.min(end, Date.parse(x.until)),
  })).filter((w) => w.lo < w.hi);
  if (!spans.length) {
    return {};
  }
  const since = Math.min(...spans.map((w) => w.lo));
  const until = Math.max(...spans.map((w) => w.hi));
  const [raw, signins] = await Promise.all([
    readCases(env, iso(since), iso(until), pick),
    readSignins(env, dayOf(since - DAY_MS), dayOf(now)),
  ]);
  if (!raw.length) {
    return {};
  }
  const cases = followCases(raw, await readEvents(env, raw, now));
  const used = (person, t) => signins.days.has(`${person}|${dayOf(t)}`);
  const worked = (c) => c.first.person === null || used(c.first.person, c.first.t);
  const engagedOf = (c) => engagedAt(c, used);
  const out = {};
  for (const { x, lo, hi } of spans) {
    const inside = cases.filter((c) => c.start >= lo && c.start < hi);
    const arms = {};
    for (const a of x.arms) {
      // Final FOLLOW_DAYS after the window's end, as its metrics' horizon says.
      const close = Date.parse(x.until) + FOLLOW_DAYS * DAY_MS;
      const counted = armImpact(inside, (c) => armOf(x, c) === a.id, worked, now, close, engagedOf);
      if (counted.answered || counted.waiting) {
        arms[a.id] = counted;
      }
    }
    if (Object.keys(arms).length) {
      out[x.id] = arms;
    }
  }
  return out;
}

/**
 * The Impact view's numbers: the five questions for opspile's use, then what each experiment's
 * arm and each agent tool did to them. `url`: `days` or `from` and `to`, `org`, `team`.
 */
export async function impactReport(env, url, { now = Date.now() } = {}) {
  const { from, to, days } = periodOf(url, now);
  const orgs = csv(url.searchParams.get('org'));
  const teams = csv(url.searchParams.get('team'));
  const since = Date.parse(`${from}T00:00:00Z`);
  const until = Math.min(now, Date.parse(`${to}T00:00:00Z`) + DAY_MS);
  const pick = (r) => (!orgs.length || orgs.includes(r.org))
    && (!teams.length || teams.includes(r.team));
  const [raw, signins, reachRows, people, experiments] = await Promise.all([
    readCases(env, iso(since), iso(until), pick),
    readSignins(env, dayOf(since - DAY_MS), dayOf(now)),
    readReach(env, iso(since), iso(until), orgs),
    teamPeople(env, teams),
    experimentsOf(env, since, until),
  ]);
  const ev = await readEvents(env, raw, now);
  const cases = followCases(raw, ev).filter((c) => c.start >= since && c.start < until);
  const used = (person, t) => signins.days.has(`${person}|${dayOf(t)}`);
  // Worked with opspile from its first engagement on, whenever that came: until then the case's
  // time counts as without it, from then on as with it.
  const engaged = new Map(cases.map((c) => [c.entry, engagedAt(c, used)]));
  const timed = caseRows(cases, (c) => engaged.get(c.entry), now);

  // `response`: the waits answered in the period, by whether the person who answered used
  // opspile that day, of the people who had days of both.
  const mine = (p) => !people || people.has(p);
  const answers = cases.flatMap((c) => c.answers).filter((a) => a.t >= since && a.t < until
    && mine(a.person)).map((a) => ({
    t: Math.max(hours(a.waited), 1 / 60), e: true, x: used(a.person, a.t) ? 1 : 0, c: a.person,
  }));
  const both = (rows) => {
    const sides = groupBy(rows, (r) => r.c);
    const keep = new Set([...sides].filter(([, rs]) => rs.some((r) => r.x) && rs.some((r) => !r.x))
      .map(([p]) => p));
    return rows.filter((r) => keep.has(r.c));
  };
  const response = paceOf(both(answers));
  // `reach`: the customers each person posted to, per day they posted.
  const perDay = groupBy(reachRows.filter((r) => mine(r.person)), (r) => `${r.person}|${r.at.slice(0, 10)}`);
  const reachDays = [...perDay].map(([k, rs]) => {
    const [person, day] = k.split('|');
    return {
      x: signins.days.has(`${person}|${day}`) ? 1 : 0,
      c: Number(person),
      y: new Set(rs.map((r) => r.org)).size,
    };
  });
  const reach = ratioOf(both(reachDays));
  const answer = {
    faster: paceOf(timed.faster),
    likely: weekShareOf(timed.faster),
    deescalate: paceOf(timed.deescalate),
    response,
    reach,
  };
  // The experiments: each arm against its baseline, over the cases that began in its window.
  const drivers = { experiments: [], tools: [] };
  for (const x of experiments) {
    const lo = Math.max(since, Date.parse(x.from));
    const hi = Math.min(until, Date.parse(x.until));
    const inside = cases.filter((c) => c.start >= lo && c.start < hi);
    const base = x.default;
    const other = x.arms.find((a) => a.id !== base);
    if (other) {
      const clusterOf = (c) => (x.unit === 'channel' ? c.channel : c.org || c.entry);
      // An arm is a case's all along; a case in neither arm is left out.
      const fromOf = (c) => {
        const arm = armOf(x, c);
        if (arm === other.id) {
          return -Infinity;
        }
        return arm === base ? null : undefined;
      };
      const r = caseRows(inside, fromOf, now, { clusterOf });
      drivers.experiments.push({
        id: x.id,
        title: x.title || x.id,
        unit: x.unit || 'thread',
        from: iso(lo),
        until: iso(hi),
        arm: { id: other.id, label: other.label },
        baseline: { id: base, label: x.arms.find((a) => a.id === base)?.label || base },
        cases: inside.filter((c) => fromOf(c) !== undefined).length,
        effects: {
          faster: brief(paceOf(r.faster)),
          likely: brief(weekShareOf(r.faster, { resamples: DRIVER_RESAMPLES })),
          deescalate: brief(paceOf(r.deescalate)),
          response: brief(paceOf(replyRows(inside, fromOf, now, { clusterOf }))),
          reach: null,
        },
      });
    }
  }
  // The tools: a case's time from its agent's first use of the tool on, whenever that came,
  // against its time before it, of the cases whose agent was at work (from its first use of any).
  const names = [...new Set(cases.flatMap((c) => [...c.tools.keys()]))].sort();
  const enterOf = (c) => c.agentFrom;
  for (const tool of names) {
    const fromOf = (c) => c.tools.get(tool) ?? null;
    const r = caseRows(cases, fromOf, now, { enterOf });
    const exposed = new Set(r.faster.filter((x) => x.x).map((x) => x.id)).size;
    const unexposed = new Set(r.faster.filter((x) => !x.x).map((x) => x.id)).size;
    if (exposed >= MIN_EXPOSED && unexposed >= MIN_EXPOSED) {
      drivers.tools.push({
        tool,
        cases: exposed,
        effects: {
          faster: brief(paceOf(r.faster)),
          likely: brief(weekShareOf(r.faster, { resamples: DRIVER_RESAMPLES })),
          deescalate: brief(paceOf(r.deescalate)),
          response: brief(paceOf(replyRows(cases, fromOf, now, { enterOf }))),
          reach: null,
        },
      });
    }
  }
  drivers.tools.sort((a, b) => b.cases - a.cases || a.tool.localeCompare(b.tool));
  const fromOpspile = await env.DB.prepare(`SELECT COUNT(*) AS n FROM person_posts
    WHERE at >= ? AND at < ?`).bind(iso(since), iso(until)).first();
  return {
    from,
    to,
    days,
    periods: PERIODS,
    now: iso(now),
    signinsSince: signins.since,
    usage: {
      cases: cases.length,
      answered: cases.filter((c) => c.first).length,
      worked: cases.filter((c) => c.first && engaged.get(c.entry) !== null).length,
      people: new Set([...signins.days].filter((k) => k.split('|')[1] >= from)
        .map((k) => k.split('|')[0])).size,
      posts: reachRows.length,
      postsFromOpspile: Number((fromOpspile && fromOpspile.n) || 0),
    },
    questions: QUESTIONS.map((q) => ({ ...q, ...answer[q.id] })),
    drivers,
  };
}
