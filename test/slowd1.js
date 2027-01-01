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

import { WINDOW_MS } from '../src/d1pace.js';

/** What D1 says when the last ten seconds took too much. */
export const BUSY = 'D1_ERROR: D1 DB is overloaded. Too many resources consumed.';

/**
 * `db` (test/d1.js) on a clock of its own, which only its queries and `pause` move: each takes
 * `cost(sql, args)` ms of D1's time and `way` ms more to get there and back, and says so as D1 does
 * (`first()` says nothing). `ran` is what ran, `{ sql, start, end, ms }`. While `w.limit` is set,
 * D1 turns away what is asked once the last ten seconds took more than it; `refused` is when.
 */
export function slowD1(db, cost, { start = 0, way = 5 } = {}) {
  const w = {
    now: start, ran: [], refused: [], limit: null, clock: () => w.now,
  };
  w.pause = async (ms) => {
    w.now += ms;
  };
  w.pace = { clock: w.clock, pause: w.pause };
  /** What D1 spent in the ten seconds until now. */
  w.used = () => {
    let n = 0;
    for (let i = w.ran.length - 1; i >= 0 && w.ran[i].end > w.now - WINDOW_MS; i -= 1) {
      n += w.ran[i].ms;
    }
    return n;
  };
  const ask = async (sql, args, send) => {
    w.now += way;
    if (w.limit !== null && w.used() > w.limit) {
      w.refused.push(w.now);
      throw new Error(BUSY);
    }
    const ms = cost(sql, args);
    const at = w.now;
    w.now += ms;
    w.ran.push({
      sql, start: at, end: w.now, ms,
    });
    return { answer: await send(), ms };
  };
  const statement = (sql, s, args = []) => {
    const told = async (send) => {
      const { answer, ms } = await ask(sql, args, send);
      return { ...answer, meta: { ...answer.meta, duration: ms } };
    };
    return {
      ...s,
      bind: (...a) => statement(sql, s.bind(...a), a),
      all: () => told(() => s.all()),
      run: () => told(() => s.run()),
      first: async (...c) => (await ask(sql, args, () => s.first(...c))).answer,
    };
  };
  w.db = { ...db, prepare: (sql) => statement(sql, db.prepare(sql)) };
  return w;
}

/** The most D1 time any ten seconds hold of `ran`, in the order it ran. */
export function busiest(ran) {
  let most = 0;
  let from = 0;
  let sum = 0;
  for (const r of ran) {
    sum += r.ms;
    while (ran[from].end <= r.end - WINDOW_MS) {
      sum -= ran[from].ms;
      from += 1;
    }
    // Of the oldest, what is within.
    most = Math.max(most, sum - Math.max(0, r.end - WINDOW_MS - ran[from].start));
  }
  return most;
}
