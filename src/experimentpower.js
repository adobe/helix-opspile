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
 * Extending an experiment for power (docs/ARCHITECTURE.md, "Extending for power"): how long its
 * window would have to be for a metric to find what its plan means to find, decided from how
 * uncertain the metric is, never from what it shows. Running until the interval leaves out no
 * change, looking every day, finds an effect where there is none far more often than the 5% the
 * interval promises; a window set from the noise alone does not.
 *
 * A metric's interval so far (`change`, `{ lo, hi }`, the scorecard's) is its log's standard
 * error σ (`seOf`). Its data grow with the days, so σ shrinks as one over the square root of
 * them: by the window's end σ·√(elapsed/length), and the window that finds the plan's effect `d`
 * (80% power, 95% both sided: σ_d = ln(1/(1−d)) / k for a fall, ln(1+d) / k for a rise) is
 * `elapsed · (σ/σ_d)²` days long. Where units are few and large (an experiment by customer or by
 * channel), more days add less than that (the units' own differences do not shrink), which the
 * answer says (`units`). Past MAX_FACTOR times the window, or MAX_DAYS, no extension reaches it.
 */

const Z_ALPHA = 1.959964;
const Z_POWER = 0.841621;
const K = Z_ALPHA + Z_POWER;
const DAY_MS = 86400000;
/** The longest a window may be extended to, as a multiple of its length, and in days. */
export const MAX_FACTOR = 4;
export const MAX_DAYS = 90;
/** The fewest days of data a projection is read from. */
export const MIN_DAYS = 2;

/** A 95% interval of a change (`{ lo, hi }`) back to its log's standard error, or null. */
export const seOf = (c) => (c && Number.isFinite(c.lo) && Number.isFinite(c.hi) && c.lo > -1
  ? (Math.log1p(c.hi) - Math.log1p(c.lo)) / (2 * Z_ALPHA) : null);

/** The standard error that finds a change `d` (0.2: 20%), sought as a fall or a rise. */
export const seFor = (d, better = 'lower') => {
  if (!(d > 0)) {
    return null;
  }
  return (better === 'higher' ? Math.log1p(d) : -Math.log(1 - Math.min(d, 0.999))) / K;
};

/** The change a standard error `se` finds, sought as a fall or a rise. */
export const findsOf = (se, better = 'lower') => {
  if (!(se > 0)) {
    return null;
  }
  return better === 'higher' ? Math.exp(K * se) - 1 : 1 - Math.exp(-K * se);
};

/** Midnight UTC at or after `ms`, as an ISO time. */
const dayAfter = (ms) => {
  const d = new Date(ms);
  return (d.getUTCHours() || d.getUTCMinutes() || d.getUTCSeconds() || d.getUTCMilliseconds())
    ? new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString()
    : d.toISOString();
};

/**
 * What a metric's window gives it (`change`: its interval so far; `target`: what the plan means to
 * find with it; `better`; `from`, `until`: the window; `now`; `unit`: what the arms split;
 * `horizon`: the days an outcome's threads wait to be counted; `better`: the direction sought, a
 * guardrail's the one it gets worse in): `{ finds, seeks, target, enough, needs,
 * until, factor, reachable, units }`: what it finds by the window's end, whether that is enough,
 * the window's length it needs in days and where that window ends (a midnight UTC), how many
 * times the window that is, whether an extension within MAX_FACTOR and MAX_DAYS reaches it, and
 * whether the units are few and large. Null without an interval, a target, or MIN_DAYS of data.
 */
export function powerOf({
  change, target, better = 'lower', from, until, now = Date.now(), unit = 'thread', horizon = 0,
}) {
  const se = seOf(change);
  const want = seFor(target, better);
  const start = Date.parse(from);
  const end = Date.parse(until);
  // The days its data cover: an outcome's threads are counted once old enough (`horizon` days).
  const elapsed = (Math.min(now - horizon * DAY_MS, end) - start) / DAY_MS;
  const length = (end - start) / DAY_MS;
  if (!se || !want || !(elapsed >= MIN_DAYS) || !(length > 0)) {
    return null;
  }
  const atEnd = se * Math.sqrt(elapsed / length);
  const needs = elapsed * (se / want) ** 2;
  const enough = needs <= length;
  const factor = needs / length;
  const days = Math.ceil(needs);
  return {
    finds: findsOf(atEnd, better),
    // The direction sought: a fall (`lower`) or a rise (`higher`).
    seeks: better,
    target,
    enough,
    needs: days,
    until: enough ? new Date(end).toISOString() : dayAfter(start + days * DAY_MS),
    factor,
    reachable: enough || (factor <= MAX_FACTOR && days <= MAX_DAYS),
    units: unit !== 'thread',
  };
}
