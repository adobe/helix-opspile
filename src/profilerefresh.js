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
 * overviews"): every run counts again those that are due, most due first, one after the other,
 * up to MOST of them or BUDGET_MS:
 *
 * 1. one never counted: every team, and every org with a thread in the window;
 * 2. one counted for an earlier week (its window moved on);
 * 3. a team's an hour old, and an org's an hour old whose threads moved since (the busiest first);
 * 4. an org's a day old (QUIET_MS).
 *
 * A team that is gone and an org merged into another lose their row.
 */

import {
  teamCore, teamInputs, UNASSIGNED, WEEKS, windowWeek,
} from './teamprofile.js';
import { orgCore, orgInputs } from './orgprofile.js';
import { weeksTo } from './trends.js';
import { digestOf, dropStored, writeStored } from './profilesnapshots.js';

/** How often a team, and an org whose threads moved, is counted again. */
export const ACTIVE_MS = 3600000;
/** How often any other org is counted again: under MAX_AGE_MS, with a run every 20 minutes. */
export const QUIET_MS = 23 * 3600000;
/** At most this many a run, and for this long. */
export const MOST = 40;
export const BUDGET_MS = 60000;

/**
 * What is due at `now` (ms), most due first: `[{ kind, slug, why }]`, from the teams (`[slug]`),
 * the orgs with threads in the window (`[{ slug, last }]`, `last` their latest activity) and the
 * stored rows (`[{ kind, slug, at, week }]`); `week` is the window's of now.
 */
export function dueProfiles({
  teams, orgs, stored, now, week,
}) {
  const by = new Map(stored.map((s) => [`${s.kind} ${s.slug}`, s]));
  const lastOf = new Map(orgs.map((o) => [o.slug, o.last || null]));
  const due = [];
  const add = (kind, slug, last) => {
    const s = by.get(`${kind} ${slug}`);
    const age = s ? now - s.at : Infinity;
    let rank = null;
    if (!s) {
      rank = 0;
    } else if (s.week !== week) {
      rank = 1;
    } else if (age >= ACTIVE_MS && (kind === 'team'
      || (last && Date.parse(last) > s.at))) {
      rank = 2;
    } else if (age >= QUIET_MS) {
      rank = 3;
    }
    if (rank !== null) {
      due.push({
        kind, slug, rank, last, age,
      });
    }
  };
  for (const slug of teams) {
    add('team', slug, null);
  }
  const orgSlugs = new Set([...orgs.map((o) => o.slug),
    ...stored.filter((s) => s.kind === 'org').map((s) => s.slug)]);
  for (const slug of orgSlugs) {
    add('org', slug, lastOf.get(slug) || null);
  }
  const why = ['new', 'week', 'active', 'day'];
  return due.sort((a, b) => a.rank - b.rank
    || String(b.last || '').localeCompare(String(a.last || ''))
    || Math.sign(b.age - a.age)
    || `${a.kind} ${a.slug}`.localeCompare(`${b.kind} ${b.slug}`))
    .map(({ kind, slug, rank }) => ({ kind, slug, why: why[rank] }));
}

/** Counts the overview of `kind` and `slug` now, and keeps it: false for one that is gone. */
async function countOne(env, kind, slug, now, week) {
  const team = kind === 'team';
  const inputs = team ? await teamInputs(env, slug) : await orgInputs(env, slug);
  let core = null;
  if (team && inputs.team) {
    core = await teamCore(env, slug, { now, inputs });
  } else if (!team && !inputs.merged) {
    core = await orgCore(env, slug, { now, inputs });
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
 * The cron's: the overviews that are due counted again (`dueProfiles`), `{ due, counted, gone,
 * failed, left }`.
 */
export async function refreshProfiles(env, {
  now = new Date(), most = MOST, budget = BUDGET_MS, clock = () => Date.now(),
} = {}) {
  const week = windowWeek(now);
  const since = `${weeksTo(now, WEEKS)[0]}T00:00:00.000Z`;
  const [teams, orgs, stored] = await Promise.all([
    env.DB.prepare('SELECT slug FROM teams ORDER BY slug').all().then((r) => (r.results || [])
      .map((t) => t.slug)),
    env.DB.prepare(`SELECT org AS slug, MAX(last_at) AS last FROM threads
      WHERE last_at >= ? AND org != ? AND org NOT IN (SELECT slug FROM org_merges) GROUP BY org`)
      .bind(since, UNASSIGNED).all().then((r) => r.results || []),
    env.DB.prepare(`SELECT kind, slug, at, week FROM profile_snapshots
      WHERE kind IN ('team', 'org')`).all().then((r) => r.results || []),
  ]);
  // A stored team that is gone is due too: counting it drops it.
  const known = new Set(teams);
  const gone = stored.filter((s) => s.kind === 'team' && !known.has(s.slug)).map((s) => s.slug);
  const due = dueProfiles({
    teams: [...teams, ...gone], orgs, stored, now: now.getTime(), week,
  });
  const started = clock();
  const out = {
    due: due.length, counted: 0, gone: 0, failed: 0, left: 0,
  };
  for (const [i, d] of due.entries()) {
    if (i >= most || clock() - started >= budget) {
      out.left = due.length - i;
      break;
    }
    try {
      // One after the other: each is up to a second of D1, which the inbox shares.
      // eslint-disable-next-line no-await-in-loop
      out[await countOne(env, d.kind, d.slug, now, week) ? 'counted' : 'gone'] += 1;
    } catch (e) {
      out.failed += 1;
      console.error(JSON.stringify({
        route: 'profiles', kind: d.kind, failed: e.message,
      }));
    }
  }
  return out;
}
