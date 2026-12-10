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
 * Extending an experiment for power (src/experimentpower.js): the window a metric needs to find
 * what its plan means to, from its noise alone.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  findsOf, powerOf, seFor, seOf,
} from '../src/experimentpower.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
const Z = 1.959964;
/** An interval of a change whose log has standard error `se`, around `change`. */
const interval = (se, change = 0) => ({
  change, lo: (1 + change) * Math.exp(-Z * se) - 1, hi: (1 + change) * Math.exp(Z * se) - 1,
});
const FROM = '2026-12-09T00:00:00Z';
const UNTIL = '2026-12-23T00:00:00Z';
const at = (days) => Date.parse(FROM) + days * 86400000;

describe('extending for power', () => {
  it('turns an interval into its standard error and back into what it finds', () => {
    close(seOf(interval(0.3)), 0.3);
    close(findsOf(seFor(0.2)), 0.2);
    close(findsOf(seFor(0.2, 'higher'), 'higher'), 0.2);
    assert.equal(seOf({ lo: null, hi: 1 }), null);
    assert.equal(seFor(0), null);
  });

  it('projects the window\'s end, and the window that finds the plan\'s effect', () => {
    // Day 7 of 14, finding a fall of 20% would take σ = seFor(0.2); σ is twice that now.
    const se = 2 * seFor(0.2);
    const p = powerOf({
      change: interval(se), target: 0.2, from: FROM, until: UNTIL, now: at(7),
    });
    // By the end σ/√2: still short.
    close(p.finds, findsOf(se / Math.SQRT2));
    assert.equal(p.enough, false);
    // (σ/σ_d)² = 4 times the 7 days so far: 28 days, to 01-06.
    assert.equal(p.needs, 28);
    assert.equal(p.until, '2027-01-06T00:00:00.000Z');
    close(p.factor, 2);
    assert.equal(p.reachable, true);
  });

  it('seeks a rise as a rise and a fall as a fall: 25% up needs more than 25% down', () => {
    // The reviewer's case: log σ 0.09 after 14 days of a 14-day window.
    const args = {
      change: interval(0.09), target: 0.25, from: FROM, until: UNTIL, now: at(14),
    };
    const fall = powerOf({ ...args, better: 'lower' });
    const rise = powerOf({ ...args, better: 'higher' });
    assert.equal(fall.seeks, 'lower');
    assert.equal(rise.seeks, 'higher');
    // ln(1/0.75) = 0.288 against ln(1.25) = 0.223: a fall of 25% within the 14 days, a rise not.
    assert.equal(fall.enough, true);
    assert.equal(fall.needs, 11);
    assert.equal(rise.enough, false);
    assert.equal(rise.needs, 18);
  });

  it('says when the window is enough, and when no extension reaches it', () => {
    const enough = powerOf({
      change: interval(seFor(0.2) / 2), target: 0.2, from: FROM, until: UNTIL, now: at(7),
    });
    assert.equal(enough.enough, true);
    assert.equal(enough.until, '2026-12-23T00:00:00.000Z');
    const far = powerOf({
      change: interval(5 * seFor(0.2)), target: 0.2, from: FROM, until: UNTIL, now: at(7),
    });
    assert.equal(far.enough, false);
    assert.equal(far.reachable, false);
  });

  it('judges by the noise, not by what the metric shows', () => {
    const args = {
      target: 0.2, from: FROM, until: UNTIL, now: at(7),
    };
    const none = powerOf({ ...args, change: interval(0.15, 0) });
    const large = powerOf({ ...args, change: interval(0.15, -0.4) });
    assert.deepEqual(
      { ...none, factor: none.factor.toFixed(9) },
      { ...large, factor: large.factor.toFixed(9) },
    );
  });

  it('reads an outcome\'s data as its threads old enough, and flags few large units', () => {
    const args = {
      change: interval(0.2), target: 0.2, from: FROM, until: UNTIL, now: at(8),
    };
    // A week's horizon: a day of data, under the two it reads from.
    assert.equal(powerOf({ ...args, horizon: 7 }), null);
    const day = powerOf({ ...args, horizon: 1 });
    assert.ok(day.needs < powerOf(args).needs);
    assert.equal(powerOf({ ...args, unit: 'channel' }).units, true);
    assert.equal(powerOf(args).units, false);
    assert.equal(powerOf({ ...args, target: null }), null);
  });
});
