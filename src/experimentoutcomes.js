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
 * What became of the experiments' threads (docs/ARCHITECTURE.md, "The hierarchy of metrics"): the
 * outcomes an arm is judged by first, per thread of the arm, which are many where its replies are
 * few. A thread of an experiment is one with a message of the customer's side (not staff, not a
 * bot's) in its window, in a channel with an agent (src/experimentstates.js `windowThreads`), its
 * arm its key's, its customer's or its channel's (`unitOf`); its moment is its first such message
 * in the window (`at`). Per arm:
 *
 * - `customer_threads`: those threads;
 * - `answer_threads`, `answered`: of them, those whose moment is a day old (ANSWER_MS), and of
 *   those, the ones our side answered within the day: a post of a person on the team, or a draft
 *   sent (as them, as the app, or by the agent), or an agent's own post;
 * - `resolve_threads`, `resolved`: of them, those whose moment is a week old (RESOLVE_MS), and of
 *   those, the ones resolved within the week: a staff ✅ on the root or the agent's resolution
 *   (src/resolve.js `resolutionFacts`), at or after the moment. Clef's label has no time and does
 *   not count;
 * - `engaged`, `engaged_replied`: of them, those where a person on the team engaged the thread's
 *   agent at least a day ago (a message in its sidebar, or a decision on its draft: sent, edited
 *   or discarded), first in the window, and of those, the ones where that person then answered
 *   the customer within the day. Conditional on the engagement, which the arm may change: it
 *   explains an arm's outcome, no arm is judged by it.
 *
 * A thread whose moment is too recent is in none of the matured counts, so a running experiment's
 * outcomes are of its older threads, and an ended one's grow for a week after its window.
 */

import { assignedArm, EXPERIMENTS, unitOf } from './experiments.js';
import { windowThreads } from './experimentstates.js';
import { resolutionFacts } from './resolve.js';

const HOUR_MS = 3600000;
export const ANSWER_MS = 24 * HOUR_MS;
export const RESOLVE_MS = 7 * 24 * HOUR_MS;
/** Threads a statement asks about at once (json_each of their keys). */
const CHUNK = 300;

/** An arm's counts, as `experimentOutcomes` gives them. */
export const noOutcomes = () => ({
  customer_threads: 0,
  answer_threads: 0,
  answered: 0,
  resolve_threads: 0,
  resolved: 0,
  engaged: 0,
  engaged_replied: 0,
});

const iso = (ms) => new Date(ms).toISOString();
const chunks = (list) => Array.from(
  { length: Math.ceil(list.length / CHUNK) },
  (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK),
);

/**
 * The rows of `sql` (one `?`, a JSON list of thread keys, then `binds`) for every chunk of
 * `threads`, together.
 */
async function byChunk(env, sql, threads, binds = []) {
  const out = await Promise.all(chunks(threads).map((keys) => env.DB.prepare(sql)
    .bind(JSON.stringify(keys), ...binds).all().then((r) => r.results || [])));
  return out.flat();
}

/**
 * What the threads of `threads` (keys) did from `since` to `until` (times): the customer side's
 * messages, our side's answers (with who), the engagements with their agents (with who), and
 * their resolutions' times. `{ customer, answers, engaged, resolutions }`, each by thread.
 */
export async function threadEvents(env, threads, since, until) {
  const late = iso(Date.parse(until) + RESOLVE_MS);
  const [customer, posts, drafts, sidebar, facts] = await Promise.all([
    byChunk(env, `SELECT thread, at FROM messages WHERE thread IN (SELECT value FROM json_each(?))
      AND at >= ? AND at < ? AND staff = 0 AND counted = 1 AND deleted = 0`, threads, [since, until]),
    byChunk(
      env,
      `SELECT thread, person, at FROM messages WHERE thread IN (SELECT value FROM json_each(?))
      AND at >= ? AND at < ? AND staff = 1 AND counted = 1 AND deleted = 0 AND person IS NOT NULL`,
      threads,
      [since, late],
    ),
    byChunk(env, `SELECT thread, person, action, by_agent, at FROM draft_events
      WHERE thread IN (SELECT value FROM json_each(?)) AND at >= ? AND at < ?
        AND action IN ('sent', 'discarded', 'posted')`, threads, [since, late]),
    byChunk(
      env,
      `SELECT thread, person, at FROM sidebar_messages
      WHERE thread IN (SELECT value FROM json_each(?)) AND role = 'person' AND at >= ? AND at < ?`,
      threads,
      [since, until],
    ),
    Promise.all(chunks(threads).map((keys) => resolutionFacts(env, keys)))
      .then((maps) => new Map(maps.flatMap((m) => [...m]))),
  ]);
  const by = (rows) => {
    const m = new Map();
    for (const r of rows) {
      (m.get(r.thread) || m.set(r.thread, []).get(r.thread)).push(r);
    }
    return m;
  };
  // Our side's answers: a person's post, or a draft sent or an agent's post (by_agent's person is
  // the agent's own).
  const answers = [...posts.map((p) => ({ thread: p.thread, person: p.person, at: p.at })),
    ...drafts.filter((d) => d.action !== 'discarded')
      .map((d) => ({ thread: d.thread, person: d.by_agent ? null : d.person, at: d.at }))];
  // A person's engagement with the agent: a sidebar message, or a decision on its draft.
  const engaged = [...sidebar,
    ...drafts.filter((d) => !d.by_agent && d.action !== 'posted' && d.person)
      .map((d) => ({ thread: d.thread, person: d.person, at: d.at }))];
  const resolutions = new Map([...facts].map(([k, f]) => [k,
    (f.checks || []).map((c) => c.at).filter(Boolean)]));
  return {
    customer: by(customer), answers: by(answers), engaged: by(engaged), resolutions,
  };
}

/**
 * Counts one thread (`t`: `at` its moment) into an arm's outcomes (`noOutcomes`), from its events
 * (`threadEvents`), at `now`.
 */
export function countThread(c, t, ev, now) {
  const o = c;
  const at = Date.parse(t.at);
  const within = (list, from, ms, who = null) => (list || []).some((e) => {
    const when = Date.parse(e.at);
    return when > from && when <= from + ms && (who === null || e.person === who);
  });
  o.customer_threads += 1;
  if (now - at >= ANSWER_MS) {
    o.answer_threads += 1;
    o.answered += within(ev.answers.get(t.thread), at, ANSWER_MS) ? 1 : 0;
  }
  if (now - at >= RESOLVE_MS) {
    o.resolve_threads += 1;
    o.resolved += (ev.resolutions.get(t.thread) || [])
      .some((r) => Date.parse(r) >= at && Date.parse(r) <= at + RESOLVE_MS) ? 1 : 0;
  }
  // The first engagement in the window that is a day old, and whether its person then answered.
  const first = (ev.engaged.get(t.thread) || [])
    .filter((e) => e.at >= t.since && e.at < t.until && now - Date.parse(e.at) >= ANSWER_MS)
    .sort((p, q) => p.at.localeCompare(q.at))[0];
  if (first) {
    o.engaged += 1;
    o.engaged_replied += within(
      ev.answers.get(t.thread),
      Date.parse(first.at),
      ANSWER_MS,
      first.person,
    ) ? 1 : 0;
  }
  return o;
}

/**
 * The outcomes of the unpinned experiments' arms in the days `from` to `to`, each in its window,
 * at `now`, of what `pick` selects (customer and team): `{ [experiment]: { [arm]: counts } }`.
 */
export async function experimentOutcomes(env, { from, to }, pick = () => true, now = Date.now()) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Math.min(now, Date.parse(`${to}T00:00:00Z`) + 24 * HOUR_MS);
  const spans = EXPERIMENTS.filter((x) => !x.pinned).map((x) => ({
    x,
    since: iso(Math.max(start, Date.parse(x.from))),
    until: iso(Math.min(end, Date.parse(x.until))),
  })).filter((s) => s.since < s.until);
  if (!spans.length) {
    return {};
  }
  const since = spans.map((s) => s.since).sort()[0];
  const until = spans.map((s) => s.until).sort().at(-1);
  const threads = (await windowThreads(env, since, until)).filter(pick);
  if (!threads.length) {
    return {};
  }
  const ev = await threadEvents(env, threads.map((t) => t.thread), since, until);
  const out = {};
  for (const { x, since: s, until: u } of spans) {
    const arms = {};
    for (const t of threads) {
      const first = (ev.customer.get(t.thread) || []).map((m) => m.at)
        .filter((at) => at >= s && at < u).sort()[0];
      const unit = first && unitOf(x, { name: t.thread, org: t.org, channel: t.channel_id });
      const arm = unit && assignedArm(x, unit)?.id;
      if (arm) {
        countThread(arms[arm] || (arms[arm] = noOutcomes()), {
          thread: t.thread, at: first, since: s, until: u,
        }, ev, now);
      }
    }
    if (Object.keys(arms).length) {
      out[x.id] = arms;
    }
  }
  return out;
}
