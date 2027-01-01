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
 * When the cron's jobs run (src/index.js `scheduled`): one trigger every five minutes, and this
 * table. A job runs every five, ten or twenty minutes, in one five-minute slot of its period.
 * Which tick it is comes from the trigger's `scheduledTime`, never the clock, so a late trigger
 * runs what its own tick runs and a doubled one what it ran.
 *
 * Before, a second trigger started every twenty-minute job at once, some fifty of them, and D1
 * turned many away ("DB is overloaded", within the tick's first ten seconds), and the inbox's
 * requests of the same seconds with them. Now each slot carries about a quarter of them, and a
 * tick's heavy ones run in turn (`inTurn`): each starts once the one before it is done, or
 * HEAVY_WAIT_MS after it started, and after D1 turned a query away only once that is over.
 *
 * Turns do not make a job cheaper: D1 counts what the last ten seconds took (src/d1pace.js), and
 * the partner pairs' scans, sent at once, filled that alone, on more than half of their runs
 * (December 23 to 30), and closed D1 to the jobs after them and to everyone. A job whose scans add
 * up spreads them itself (`pacedDatabase`), and comes late in its tick, so none waits long for it:
 * the partner pairs last, the overviews before the topic map alone. The search box's names are due
 * in any tick and take half a minute, so they come first, done before the next job starts.
 *
 * A heavy job is one that costs D1 most (D1_MS, measured), or a lot on the runs it works (a
 * daily model, the weekly map, a compile). Fifteen twenty-minute jobs are, and four slots cannot
 * give each its own, so each slot has three or four, which run in turn.
 */

import { WINDOW_MS } from './d1pace.js';

/** The one trigger (cloudflare.config.ts). */
export const CRON = '*/5 * * * *';

/** A tick: the trigger's period. */
export const TICK_MS = 5 * 60000;

/** The twenty-minute jobs' period, whose slots are the ticks in it. */
export const PERIOD_MS = 20 * 60000;

export const SLOTS = PERIOD_MS / TICK_MS;

/**
 * How long a heavy job holds up the next one of its tick at most: past what the slowest takes that
 * others wait for (half a minute, the search box's names'), so one that hangs costs the others
 * under a minute each.
 * With D1's window waited for after each (WINDOW_MS, ten seconds), the last of a tick's six heavy
 * jobs at most starts within 275 seconds, before the next tick, and the partner pairs, fifth in
 * theirs, within 220: their minute or so of spread scans ends before it too. So do the overviews,
 * fifth in theirs, which start none late in the tick (src/profilerefresh.js LAST_MS).
 */
export const HEAVY_WAIT_MS = 45000;

const sleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/** `when`, for each of `light` and each of `heavy`. */
function entries(when, light, heavy) {
  return [
    ...light.map((job) => ({ job, ...when, heavy: false })),
    ...heavy.map((job) => ({ job, ...when, heavy: true })),
  ];
}

/**
 * Every job of the cron, by the name its log line has (`{ route: 'cron', <name>: … }`; `kb:
 * 'catalog'` is kbCatalog), in the order a tick runs its heavy ones.
 */
export const SCHEDULE = [
  // Every five minutes: the GitHub items agents watch; the search box's names and the
  // experiments' past, each once an hour by its own age (two scans of D1, spread over half a
  // minute; three reads of D1 and the agents' memory, some 8 seconds).
  ...entries({ every: 5 }, ['watches'], ['searchNames', 'pasts']),
  // Slots 0 and 2, away from the weekly topic map. Two bounded sweeps of twenty sources
  // every twenty minutes; the fifteen-minute freshness check skips the last sweep's successes.
  ...entries({ every: 10, slot: 0 }, ['signals'], []),
  // Slot 0 (:00, :20, :40): the partner pairs, the costliest of all, nearly alone, once an hour by
  // the age of the list kept. Last: they take a minute or so, a scan at a time, and the others need
  // only a small read on most runs.
  ...entries({ every: 20, slot: 0 }, [
    'subscription', 'kbTeams', 'kbEntries', 'kbStacks', 'accessSync', 'mirrors', 'discord',
    'mcpOauth', 'mcpGlobals', 'oauth',
  ], ['mentionModel', 'kbCatalog', 'partners']),
  // Slot 1 (:05, :25, :45).
  ...entries({ every: 20, slot: 1 }, [
    'rethreads', 'suggest', 'dreams', 'githubRequests', 'claims', 'slackJoin', 'followRules',
    'deadJobs', 'topicRebuilds',
  // The overviews after those that need little: paced, they take a minute, and four or five where
  // many are due. The weekly topic map last: a build holds some 80 MB, and no heavy job of the tick
  // starts after it (src/topicmap.js).
  ], ['exports', 'kbSearch', 'profiles', 'topicMap']),
  // Slot 2 (:10, :30, :50).
  ...entries({ every: 20, slot: 2 }, [
    'experimentStates', 'bots', 'channels', 'topicBackfill', 'kbTopics', 'kbReviews', 'kbConfirm',
    'backfills', 'feedback', 'kbDecisions',
  ], ['followModel', 'labels', 'trends', 'followCounts']),
  // Slot 3 (:15, :35, :55).
  ...entries({ every: 20, slot: 3 }, [
    'vectors', 'domainCounts', 'draftUndo', 'rankEvents', 'postKeys', 'translations',
    'expertEvents', 'kbTopicTeams', 'ownBots',
  ], ['previews', 'hunches', 'cogs', 'kbSignalRefs']),
];

/**
 * What a run cost D1, in milliseconds of query time over the queries' own of the same seconds
 * five minutes on (events.d1Queries, the first two minutes of 93 twenty-minute ticks, December 13
 * and 14); a job not named cost too little to tell, or works too seldom (the models, the map).
 *
 * Three are newer, from their queries' own means over December 23 to 30: `partners` and
 * `domainCounts`, whose scans grew with every thread and message. `partners` is from before its
 * scans were made one of the messages and one of the threads (on made-up data of that size, 56%
 * less), and is a run that works: one in three since, spread over a minute or so. `domainCounts`
 * is an estimate: its 2,800 then, less the 64% its query saves on made-up data of that size since
 * it reads two indexes instead (the migration scan_indexes). `dreams` and `vectors` read every
 * thread too, 1 to 2 s a run by then, and find the few they want by an index since: too little to
 * tell. `labels` is an estimate too, of the one run an hour that works: about 1,000 then, less the
 * three quarters and more its query saves on made-up data of that size since it reads only the
 * threads of its two weeks, by an index. `profiles` is an estimate from its queries' means at the
 * turn of the year: a third of the teams a run, some 200 ms each, and a few customers of 30 ms.
 * `searchNames` is its two scans', on the one run an hour that works, ten seconds apart.
 */
export const D1_MS = {
  partners: 4600,
  domainCounts: 1000,
  searchNames: 2300,
  profiles: 2200,
  exports: 400,
  followModel: 300,
  labels: 200,
  previews: 160,
  hunches: 150,
  trends: 100,
  cogs: 40,
  signals: 35,
  experimentStates: 21,
  bots: 18,
  rethreads: 14,
  suggest: 12,
  channels: 3,
};

/** The slot of the tick a trigger was scheduled for: 0 at :00, :20 and :40. */
export const slotOf = (scheduledTime) => Math.floor(scheduledTime / TICK_MS) % SLOTS;

/**
 * What a trigger runs (`controller`: its `cron` and `scheduledTime`): `{ slot, light, heavy }`,
 * the jobs' names, the heavy ones in the order they run. Nothing for another trigger than CRON:
 * the twenty-minute one of before, until the deploy that drops it, would run its jobs twice.
 */
export function due({ cron, scheduledTime } = {}) {
  if (cron && cron !== CRON) {
    return { slot: null, light: [], heavy: [] };
  }
  const slot = slotOf(scheduledTime || Date.now());
  const jobs = SCHEDULE.filter((j) => slot % ((j.every * 60000) / TICK_MS) === (j.slot ?? 0));
  return {
    slot,
    light: jobs.filter((j) => !j.heavy).map((j) => j.job),
    heavy: jobs.filter((j) => j.heavy).map((j) => j.job),
  };
}

/**
 * Runs `runs` (functions that start a job) in turn: each once the one before it settled, or
 * `waitMs` after it started, whichever comes first. If D1 turned something of the run away as
 * overloaded by then, whichever job's, the next one starts only when that window is over (`left`,
 * src/d1pace.js `overloadWatch`'s): it would only be turned away too. It waits so once, at most
 * WINDOW_MS, so a D1 that stays overloaded does not push a tick's jobs into the next tick. Settles
 * when all of them have.
 */
export async function inTurn(runs, {
  waitMs = HEAVY_WAIT_MS, left = () => 0, pause = sleep,
} = {}) {
  const started = [];
  for (const run of runs) {
    const closed = Math.min(left(), WINDOW_MS);
    if (closed > 0) {
      // eslint-disable-next-line no-await-in-loop
      await pause(closed);
    }
    const p = Promise.resolve().then(run).catch(() => {});
    started.push(p);
    let timer;
    // eslint-disable-next-line no-await-in-loop
    await Promise.race([p, new Promise((resolve) => {
      timer = setTimeout(resolve, waitMs);
    })]);
    clearTimeout(timer);
  }
  await Promise.all(started);
}
