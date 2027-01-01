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

/**
 * The cron's part of the stored overviews (src/profilesnapshots.js; docs/ARCHITECTURE.md, "Stored
 * overviews"): every run counts again those that are due, one after the other:
 *
 * 1. one never counted: every team, and every org with a thread in the window;
 * 2. one counted for an earlier week (its window moved on);
 * 3. a team's an hour old, and an org's an hour old whose threads moved since;
 * 4. an org's a day old (QUIET_MS).
 *
 * The first two come first, for no page can use what is stored, the teams before the orgs and the
 * busiest org before the others. The rest go by how long ago each should have been counted, so none
 * waits for ever behind the others. A team that is gone and an org merged into another lose their
 * row.
 *
 * What was counted in one run is due in one run again. So a run also counts some ahead of their
 * time, the oldest first, where a later run would have more than its share of them (`ahead`): a
 * bunch, as a Monday or an outage leaves one, comes apart within a round.
 *
 * All a run asks D1 is paced (src/d1pace.js `pacedDatabase`): a query at a time, none while those
 * of the last ten seconds took more than ROOM_MS, so no ten seconds hold more than that and the
 * longest query. What bounds a run is how long it takes, not how many it counts: it starts none
 * after LAST_MS of its tick. What it did not get to stays due.
 */

import {
  teamCore, teamInputs, UNASSIGNED, WEEKS, windowWeek,
} from './teamprofile.js';
import { orgCore, orgInputs } from './orgprofile.js';
import { overloaded } from './d1batch.js';
import { pacedDatabase } from './d1pace.js';
import { scanDatabase } from './d1session.js';
import { PERIOD_MS, TICK_MS } from './schedule.js';
import { weeksTo } from './trends.js';
import { digestOf, dropStored, writeStored } from './profilesnapshots.js';

const HOUR_MS = 3600000;
/**
 * How old a team's, and an org's whose threads moved, is when it is counted again: every hour, as
 * the runs are twenty minutes apart, and the one an hour on is not to miss it by a few minutes.
 */
export const ACTIVE_MS = 50 * 60000;
/** And any other org's: under MAX_AGE_MS, with a run every 20 minutes. */
export const QUIET_MS = 23 * HOUR_MS;
/** Any other org's goes before the hourly ones from this age on, ahead of MAX_AGE_MS. */
export const QUIET_LATE_MS = 25 * HOUR_MS;
/**
 * What a run may have used of ten seconds of D1 and still send the next query, in ms. A team's
 * overview takes some 200 ms of D1, its longest query 400 at the 99th percentile; a customer's some
 * 30 (January 2027). D1 took a second and a half in ten seconds from the partner pairs without
 * turning anyone away.
 */
export const ROOM_MS = 750;
/** No overview is started later than this after the tick's trigger: the next tick is TICK_MS. */
export const LAST_MS = TICK_MS - 30000;
/** At most this many a run: some thirty queries each, of the 10,000 an invocation may send. */
export const MOST = 200;
/** A run D1 turned away this often stops: it waited for the window each time, and D1 is busy. */
export const OVERLOADS = 3;

/**
 * How many of `dues` (when each falls due, in ms) to count in the run of `now`: those that are due,
 * and as many ahead of their time as keep every later run, one each PERIOD_MS, at an even share of
 * all (`share`) or less.
 */
export function enough(dues, now, share) {
  const sorted = [...dues].sort((a, b) => a - b);
  let n = 0;
  sorted.forEach((at, i) => {
    // The run it falls due in, this one's being 0.
    const run = Math.max(0, Math.ceil((at - now) / PERIOD_MS));
    n = Math.max(n, i + 1 - run * share);
  });
  return n;
}

/**
 * What to count at `now` (ms), most due first: `[{ kind, slug, why }]`, from the teams (`[slug]`),
 * the orgs with threads in the window (`[{ slug, last }]`, `last` their latest activity) and the
 * stored rows (`[{ kind, slug, at, week }]`); `week` is the window's of now. `why` is `new`,
 * `week`, `active`, `day`, or `ahead` for one that is not due yet.
 */
export function dueProfiles({
  teams, orgs, stored, now, week,
}) {
  const by = new Map(stored.map((s) => [`${s.kind} ${s.slug}`, s]));
  const lastOf = new Map(orgs.map((o) => [o.slug, o.last || null]));
  const first = [];
  const rounds = {
    active: { every: ACTIVE_MS, late: ACTIVE_MS, list: [] },
    day: { every: QUIET_MS, late: QUIET_LATE_MS, list: [] },
  };
  const add = (kind, slug, last) => {
    const s = by.get(`${kind} ${slug}`);
    if (!s || s.week !== week) {
      first.push({
        kind, slug, last, why: s ? 'week' : 'new',
      });
      return;
    }
    const why = kind === 'team' || (last && Date.parse(last) > s.at) ? 'active' : 'day';
    rounds[why].list.push({
      kind, slug, why, at: s.at,
    });
  };
  for (const slug of teams) {
    add('team', slug, null);
  }
  const orgSlugs = new Set([...orgs.map((o) => o.slug),
    ...stored.filter((s) => s.kind === 'org').map((s) => s.slug)]);
  for (const slug of orgSlugs) {
    add('org', slug, lastOf.get(slug) || null);
  }
  const named = (a, b) => `${a.kind} ${a.slug}`.localeCompare(`${b.kind} ${b.slug}`);
  first.sort((a, b) => (b.kind === 'team') - (a.kind === 'team')
    || (b.why === 'new') - (a.why === 'new')
    || String(b.last || '').localeCompare(String(a.last || '')) || named(a, b));
  const rest = Object.values(rounds).flatMap(({ every, late, list }) => {
    list.sort((a, b) => a.at - b.at || named(a, b));
    const share = Math.ceil(list.length / Math.ceil(every / PERIOD_MS));
    return list.slice(0, enough(list.map((x) => x.at + every), now, share)).map((x) => ({
      ...x, by: x.at + late, why: now - x.at >= every ? x.why : 'ahead',
    }));
  });
  rest.sort((a, b) => (a.why === 'ahead') - (b.why === 'ahead') || a.by - b.by || named(a, b));
  return [...first, ...rest].map(({ kind, slug, why }) => ({ kind, slug, why }));
}

/**
 * Counts the overview of `kind` and `slug` now from what `reads` (an env) has, and keeps it in
 * `env`'s: false for one that is gone.
 */
async function countOne(env, reads, kind, slug, now, week) {
  const team = kind === 'team';
  const inputs = team ? await teamInputs(reads, slug) : await orgInputs(reads, slug);
  let core = null;
  if (team && inputs.team) {
    core = await teamCore(reads, slug, { now, inputs });
  } else if (!team && !inputs.merged) {
    core = await orgCore(reads, slug, { now, inputs });
  }
  if (!core || core.mergedInto) {
    await dropStored(env, kind, slug);
    return false;
  }
  await writeStored(env, kind, slug, {
    at: now.getTime(), week, inputs: await digestOf(inputs), numbers: core,
  });
  return true;
}

/**
 * The cron's: the overviews that are due counted again, and some ahead (`dueProfiles`), `{ due,
 * ahead, counted, gone, failed, left, d1 }`: `left` were not got to, `d1` is what it all cost.
 * `tick` is when the run's tick was triggered (ms, without it now), `pace` the options of
 * `pacedDatabase`.
 *
 * It reads a copy of the database where there is one (`scanDatabase`), at least as new as the
 * primary when the run began, which is what an overview is stored as of; it writes to the primary.
 * After D1 turned a query away the overview fails, nothing more of it is sent, and the next starts
 * once that window is over.
 */
export async function refreshProfiles(env, {
  now = new Date(), tick = null, most = MOST, pace = {},
} = {}) {
  const { clock = () => Date.now() } = pace;
  const last = (tick ?? clock()) + LAST_MS;
  const week = windowWeek(now);
  const since = `${weeksTo(now, WEEKS)[0]}T00:00:00.000Z`;
  const copy = await scanDatabase(env);
  const ran = [];
  const d1 = {
    queries: 0, ms: 0, max: 0, replica: 0,
  };
  /** `job` with both databases paced, by what all before it asked. */
  const paced = async (job) => {
    const [reads, writes] = [copy, env.DB]
      .map((db) => pacedDatabase(db, { quietMs: ROOM_MS, ...pace, ran }));
    try {
      return await job({ ...env, DB: reads.db }, { ...env, DB: writes.db });
    } finally {
      for (const { stats } of [reads, writes]) {
        d1.queries += stats.queries;
        d1.ms += stats.ms;
        d1.max = Math.max(d1.max, stats.max);
        d1.replica += stats.replica;
      }
    }
  };
  const [teams, orgs, stored] = await paced(({ DB }) => Promise.all([
    DB.prepare('SELECT slug FROM teams ORDER BY slug').all().then((r) => (r.results || [])
      .map((t) => t.slug)),
    DB.prepare(`SELECT org AS slug, MAX(last_at) AS last FROM threads
      WHERE last_at >= ? AND org != ? AND org NOT IN (SELECT slug FROM org_merges) GROUP BY org`)
      .bind(since, UNASSIGNED).all().then((r) => r.results || []),
    DB.prepare(`SELECT kind, slug, at, week FROM profile_snapshots
      WHERE kind IN ('team', 'org')`).all().then((r) => r.results || []),
  ]));
  // A stored team that is gone is due too: counting it drops it.
  const known = new Set(teams);
  const gone = stored.filter((s) => s.kind === 'team' && !known.has(s.slug)).map((s) => s.slug);
  const list = dueProfiles({
    teams: [...teams, ...gone], orgs, stored, now: now.getTime(), week,
  });
  const ahead = list.filter((d) => d.why === 'ahead').length;
  const out = {
    due: list.length - ahead, ahead, counted: 0, gone: 0, failed: 0, left: 0,
  };
  let busy = 0;
  for (const [i, d] of list.entries()) {
    if (i >= most || busy >= OVERLOADS || clock() >= last) {
      out.left = list.length - i;
      break;
    }
    try {
      // One after the other, in the room the ones before it left.
      // eslint-disable-next-line no-await-in-loop
      const kept = await paced((reads, writes) => countOne(
        writes,
        reads,
        d.kind,
        d.slug,
        now,
        week,
      ));
      out[kept ? 'counted' : 'gone'] += 1;
    } catch (e) {
      out.failed += 1;
      busy += overloaded(e) ? 1 : 0;
      console.error(JSON.stringify({
        route: 'profiles', kind: d.kind, failed: e.message,
      }));
    }
  }
  return { ...out, d1: { ...d1, ms: Math.round(d1.ms), max: Math.round(d1.max) } };
}
