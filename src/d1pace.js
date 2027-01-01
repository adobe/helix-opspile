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

import { askedThrough, overloaded } from './d1batch.js';

/*
 * The cron's part in D1's limit. D1 runs a database's queries one at a time, and turns every
 * query away ("D1 DB is overloaded. Too many resources consumed within a 10 second window.") once
 * those of the last ten seconds took too much, the inbox's requests with the cron's. Sending
 * scans one after another does not help by itself: they take as much of the window. What helps is
 * a job that leaves the windows room (`pacedDatabase`, for one whose scans add up), and none that
 * starts into a window that is closed (`overloadWatch`, src/schedule.js `inTurn`).
 */

/** D1's window: what its queries took is counted over this long. */
export const WINDOW_MS = 10000;

/** What a paced job may have used of a window and still send the next query at once. */
export const QUIET_MS = 250;

const sleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/** What an answer cost D1 in ms, as it says (`meta.duration`), or null (`first()` does not). */
function durationOf(answer) {
  const list = Array.isArray(answer) ? answer : [answer];
  const said = list.map((r) => r && r.meta && r.meta.duration);
  return said.length && said.every((ms) => typeof ms === 'number')
    ? said.reduce((n, ms) => n + ms, 0) : null;
}

/**
 * `db` for one run of a job whose scans add up: whatever it is asked at once goes to D1 one query
 * at a time, and none while those of the last WINDOW_MS took more than QUIET_MS. So no ten seconds
 * hold more than one of its scans and QUIET_MS of small reads, however long the scans get and
 * however many there are. A query's cost is what D1 says it took, else how long it was waited for;
 * one D1 turned away as overloaded fills the window.
 *
 * Once a query fails, the ones after it fail with it, unsent: the run is lost, and its other scans
 * would only add to what overloads D1. A run of many parts, each of which may fail alone, paces
 * each with a call of its own and hands them all the same `ran`, what was asked so far
 * (src/profilerefresh.js): the next part is sent, once the window has room. `stats` is what was
 * asked so far: `{ queries, ms, max, replica }`, `replica` those a read replica answered.
 */
export function pacedDatabase(db, {
  windowMs = WINDOW_MS, quietMs = QUIET_MS, clock = () => Date.now(), pause = sleep,
  ran = [], // { end, ms }, the oldest first
} = {}) {
  const stats = {
    queries: 0, ms: 0, max: 0, replica: 0,
  };
  let failed = null;
  let last = Promise.resolve();
  /** How long until the window has room again. */
  const wait = () => {
    let used = 0;
    for (let i = ran.length - 1; i >= 0; i -= 1) {
      used += ran[i].ms;
      if (used > quietMs) {
        return ran[i].end + windowMs - clock();
      }
    }
    return 0;
  };
  const send = async (ask) => {
    if (failed) {
      throw failed.error;
    }
    const ms = wait();
    if (ms > 0) {
      await pause(ms);
    }
    const start = clock();
    try {
      const answer = await ask();
      const end = clock();
      const cost = durationOf(answer) ?? end - start;
      ran.push({ end, ms: cost });
      stats.queries += 1;
      stats.ms += cost;
      stats.max = Math.max(stats.max, cost);
      stats.replica += answer && answer.meta && answer.meta.served_by_primary === false ? 1 : 0;
      return answer;
    } catch (error) {
      const end = clock();
      ran.push({ end, ms: overloaded(error) ? Infinity : end - start });
      failed = { error };
      throw error;
    }
  };
  const paced = askedThrough(db, (ask) => {
    const mine = last.then(() => send(ask));
    last = mine.catch(() => {});
    return mine;
  });
  return { db: paced, stats };
}

/**
 * Notices D1 turning a query of `db` away as overloaded, whoever catches the error: `{ db, left }`,
 * `db` to use in its place, and `left()` how long until D1's window is over since the last one, in
 * ms (0 without one). The cron's jobs log their own errors, and some go on past one, so nothing
 * they answer says it.
 */
export function overloadWatch(db, { windowMs = WINDOW_MS, clock = () => Date.now() } = {}) {
  let at = null;
  return {
    db: askedThrough(db, async (ask) => {
      try {
        return await ask();
      } catch (e) {
        if (overloaded(e)) {
          at = clock();
        }
        throw e;
      }
    }),
    left: () => (at === null ? 0 : Math.max(0, at + windowMs - clock())),
  };
}
