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
 * The experiments' metrics (src/experimentmetrics.js), their register (src/experimentplans.js)
 * and the pairs that ran at once (src/experimentoverlap.js). Made-up units and numbers only.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkMetric, clustered, cuped, guardOf, metricValue, pastEstimates, verdictOf, versus,
} from '../src/experimentmetrics.js';
import {
  checkPlan, planState, readRegister, saveMetric, savePlan, addEvent, deleteEvent,
} from '../src/experimentplans.js';
import {
  balance, chiSquareP, crossCells, interaction, normalP, overlapOf, zOf,
} from '../src/experimentoverlap.js';
import { PLAYBOOKS, PROMPT, QUIET } from '../src/experiments.js';
import { d1 } from './d1.js';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
/** A seeded random number in [0, 1): the same draws on every run. */
function random(seed) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}
/** A normal draw, Box and Muller. */
const gauss = (rnd) => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());

const COST = checkMetric({
  id: 'cost_per_reply', label: 'Cost per reply', num: 'bedrock_usd', den: 'replies', format: 'usd',
});
const ERRORS = checkMetric({
  id: 'tool_error_rate', label: 'Tool errors', num: 'tool_errors', den: 'tool_calls', type: 'proportion',
});
const KNOWLEDGE = checkMetric({
  id: 'knowledge_per_thread', label: 'Knowledge', num: 'knowledge', den: 'threads', better: 'higher',
});

describe('experiments\' metrics', () => {
  it('checks a definition: facts the code counts, a share of a count, a positive scale', () => {
    assert.equal(COST.type, 'ratio');
    assert.equal(COST.scale, 1);
    assert.match(checkMetric({
      id: 'x', label: 'x', num: 'replies', den: 'replies',
    }).error, /id/);
    assert.match(checkMetric({ id: 'xy', num: 'replies', den: 'replies' }).error, /label/);
    assert.match(checkMetric({
      id: 'xy', label: 'x', num: 'nope', den: 'replies',
    }).error, /num and den/);
    assert.match(checkMetric({
      id: 'xy', label: 'x', num: 'bedrock_usd', den: 'replies', type: 'proportion',
    }).error, /proportion/);
    assert.match(checkMetric({
      id: 'xy', label: 'x', num: 'replies', den: 'replies', scale: -1,
    }).error, /scale/);
  });

  it('gives a value and its log\'s variance from the counts in it', () => {
    // Dollars are measured, replies counted: 1/40.
    const c = metricValue(COST, { bedrock_usd: 20, replies: 40 });
    close(c.value, 0.5);
    close(c.v, 1 / 40);
    // A share: the binomial's, 1/k − 1/n.
    close(metricValue(ERRORS, { tool_errors: 10, tool_calls: 100 }).v, 1 / 10 - 1 / 100);
    // Commits over the arm's threads: the threads are its units, not a draw.
    close(metricValue(KNOWLEDGE, { knowledge: 25, threads: 50 }).v, 1 / 25);
    // Tokens over tokens: no interval.
    const hit = checkMetric({
      id: 'hit', label: 'Hit', num: 'cache_read_tokens', den: 'prompt_tokens',
    });
    assert.equal(metricValue(hit, { cache_read_tokens: 5, prompt_tokens: 10 }).v, null);
    assert.equal(metricValue(COST, { bedrock_usd: 1, replies: 0 }), null);
    assert.equal(metricValue(COST, { replies: 3 }), null);
  });

  it('sets an arm against the baseline, and says what the interval says', () => {
    const base = metricValue(COST, { bedrock_usd: 40, replies: 100 });
    const arm = metricValue(COST, { bedrock_usd: 20, replies: 100 });
    const c = versus(arm, base);
    close(c.change, -0.5);
    const half = 1.959964 * Math.sqrt(2 / 100);
    close(c.lo, Math.exp(Math.log(0.5) - half) - 1);
    close(c.hi, Math.exp(Math.log(0.5) + half) - 1);
    assert.equal(verdictOf(c, 'lower'), 'better');
    assert.equal(verdictOf(c, 'higher'), 'worse');
    assert.equal(verdictOf({ change: 0.1, lo: -0.1, hi: 0.3 }, 'lower'), 'unclear');
    assert.equal(verdictOf({ change: 0.1, lo: null, hi: null }), 'none');
    // A guardrail: held where even the far end is within the margin, breached past it.
    assert.equal(guardOf({ change: 0.05, lo: -0.05, hi: 0.15 }, 'lower', 0.2), 'held');
    assert.equal(guardOf({ change: 0.3, lo: 0.25, hi: 0.35 }, 'lower', 0.2), 'breached');
    assert.equal(guardOf({ change: 0.1, lo: -0.05, hi: 0.3 }, 'lower', 0.2), 'unclear');
    assert.equal(guardOf({ change: -0.3, lo: -0.35, hi: -0.25 }, 'higher', 0.2), 'breached');
  });

  it('adjusts for each unit\'s own past (CUPED): the same effect, a narrower interval', () => {
    const rnd = random(7);
    // 400 units a side, each its own size and its own cost per reply, both kept from the past to
    // the window; the window's 20% cheaper per reply in the other arm.
    const units = (effect) => Array.from({ length: 400 }, () => {
      const n = 5 + Math.round(20 * rnd());
      const m = 5 + Math.round(20 * rnd());
      const r = Math.exp(0.6 * gauss(rnd));
      return {
        x: r * m * (1 + 0.1 * gauss(rnd)),
        m,
        y: r * n * effect * (1 + 0.1 * gauss(rnd)),
        n,
      };
    });
    const t = units(0.8);
    const c = units(1);
    const adjusted = cuped(t, c);
    const plain = clustered(t, c);
    assert.ok(Math.abs(adjusted.change + 0.2) < 0.05, `CUPED ${adjusted.change}`);
    assert.ok(adjusted.hi - adjusted.lo < plain.hi - plain.lo, 'narrower');
    assert.ok(adjusted.reduction > 0.3, `reduction ${adjusted.reduction}`);
    // A past that says nothing of the window neither biases nor narrows it much.
    const noise = (effect) => units(effect)
      .map((u) => ({ ...u, x: u.m * Math.exp(0.6 * gauss(rnd)) }));
    const blind = cuped(noise(0.8), noise(1));
    assert.ok(Math.abs(blind.change + 0.2) < 0.15, `blind ${blind.change}`);
    assert.ok(blind.reduction < 0.1, `blind reduction ${blind.reduction}`);
  });

  it('reads a metric from the units\' rows: before, within, adjusted, and who was there before', () => {
    // A unit's counts as src/cogs/report.js `pastUnits` gives them: here usd and replies of the
    // past (0, 1), then of the window (2, 3).
    const pos = (k, w) => ({ usd: 0, replies: 1 }[k] + 2 * w);
    const rnd = random(3);
    const arm = (effect, bias) => Array.from({ length: 300 }, (_, i) => {
      // Each unit's own cost per reply, kept from the past to the window.
      const r = Math.exp(0.5 * gauss(rnd)) * bias;
      // A tenth of the units began in the window: no past.
      const past = i % 10 ? [r * 10 * (1 + 0.1 * gauss(rnd)), 10] : [0, 0];
      return [...past, r * 10 * effect * (1 + 0.1 * gauss(rnd)), 10];
    });
    // The other arm's units were 50% dearer before anything: the split's chance.
    const units = { base: arm(1, 1), other: arm(0.8, 1.5) };
    const e = pastEstimates(COST, units, pos, 'base', 'other');
    assert.ok(e.before.change > 0.3, `before ${e.before.change}`);
    assert.ok(e.before.lo > 0, 'unlike before');
    // The window alone carries the split's +50%; adjusted for the past, the effect is left.
    assert.ok(e.within.change > 0.1, `within ${e.within.change}`);
    assert.ok(Math.abs(e.adjusted.change + 0.2) < 0.12, `adjusted ${e.adjusted.change}`);
    close(e.persist, 0.9, 1e-9);
    // Not every metric is in the units' rows.
    const acceptance = checkMetric({
      id: 'acceptance', label: 'A', num: 'drafts_accepted', den: 'drafts_decided', type: 'proportion',
    });
    assert.equal(pastEstimates(acceptance, units, pos, 'base', 'other'), null);
  });
});

describe('the experiments that ran at once', () => {
  it('finds the days two windows share', () => {
    const o = overlapOf(PLAYBOOKS, PROMPT);
    assert.equal(o.from, '2026-12-09T00:00:00.000Z');
    assert.equal(o.until, '2026-12-17T00:00:00.000Z');
    assert.equal(o.days, 8);
    assert.equal(overlapOf({ from: '2026-01-01', until: '2026-01-02' }, { from: '2026-01-02', until: '2026-01-03' }), null);
  });

  it('has χ² and the normal\'s tails right', () => {
    close(chiSquareP(3.841459, 1), 0.05, 1e-5);
    close(chiSquareP(5.991465, 2), 0.05, 1e-5);
    close(chiSquareP(18.307038, 10), 0.05, 1e-5);
    close(normalP(1.959964), 0.05, 1e-5);
    close(zOf(0.95), 1.959964, 1e-4);
    assert.ok(zOf(1 - 0.05 / 30) > 3);
  });

  it('crosses the mixed experiments\' arms as chance would, and catches one that is not', () => {
    const units = Array.from({ length: 4000 }, (_, i) => ({
      thread: `slack:T0000:C${1000 + (i % 300)}:${1700000000 + i * 37}.000100`, org: `org${i % 40}`, channel_id: `C${1000 + (i % 300)}`,
    }));
    const b = balance(units, PROMPT, PLAYBOOKS);
    assert.equal(b.n, 4000);
    assert.ok(b.p > 0.001, `p ${b.p}`);
    // The same split twice: every unit on the diagonal.
    const twin = { ...PROMPT, id: 'twin' };
    const same = balance(units, PROMPT, { ...twin, id: PROMPT.id });
    assert.ok(same.p < 1e-10);
    assert.equal(same.cells.full.short + same.cells.short.full, 0);
  });

  it('counts the cells from the rows that carry both tags and the drafts of both arms', () => {
    const rows = [
      {
        service: 'bedrock', metric: 'output_tokens', detail: 'm#playbooks=off#prompt=full', quantity: 1, usd: 4,
      },
      {
        service: 'bedrock', metric: 'output_tokens', detail: 'm#playbooks=clef#prompt=short', quantity: 1, usd: 2,
      },
      {
        service: 'bedrock', metric: 'output_tokens', detail: 'm#prompt=short', quantity: 1, usd: 9,
      },
    ];
    const span = { from: '2026-12-09T00:00:00.000Z', until: '2026-12-17T00:00:00.000Z' };
    const cells = crossCells(PLAYBOOKS, PROMPT, rows, [], span);
    assert.equal(cells.off.full.usd, 4);
    assert.equal(cells.clef.short.usd, 2);
    assert.equal(cells.off.short.usd, 0);
  });

  it('finds an interaction where one\'s effect turns with the other\'s arm, and none where not', () => {
    const facts = (usd, replies) => ({ bedrock_usd: usd, replies });
    // b (prompt) halves the cost per reply in a's (playbooks') baseline, does nothing in its other.
    const turned = {
      off: { full: facts(1000, 1000), short: facts(500, 1000) },
      clef: { full: facts(1000, 1000), short: facts(1000, 1000) },
    };
    const it1 = interaction(COST, turned, PLAYBOOKS, PROMPT);
    close(it1.within.off.change, -0.5);
    close(it1.within.clef.change, 0);
    close(it1.change, 1);
    assert.ok(it1.lo > 0 && it1.p < 0.001);
    const flat = {
      off: { full: facts(1000, 1000), short: facts(500, 1000) },
      clef: { full: facts(800, 1000), short: facts(400, 1000) },
    };
    const it2 = interaction(COST, flat, PLAYBOOKS, PROMPT);
    close(it2.change, 0);
    assert.ok(it2.lo < 0 && it2.hi > 0);
    assert.equal(interaction(COST, { off: {}, clef: {} }, PLAYBOOKS, PROMPT), null);
  });
});

describe('the experiments\' register', () => {
  const NOW = Date.parse('2026-12-10T12:00:00Z');

  it('comes with the metrics, a late plan for every experiment and the events', async () => {
    const { metrics, plans, events } = await readRegister({ DB: d1() });
    assert.ok(metrics.cost_per_reply && metrics.tool_error_rate && metrics.waiting_share);
    const s = planState(plans.quiet, QUIET, NOW);
    assert.equal(s.late, true);
    assert.equal(s.locked, null);
    assert.deepEqual(s.amendments, []);
    assert.deepEqual(s.deviations, []);
    assert.equal(s.plan.primary, 'cost_per_reply');
    assert.equal(s.plan.metrics.cost_per_reply.num, 'bedrock_usd');
    assert.ok(events.length >= 3);
  });

  it('says what a plan registered before its window says: locked, amended, and where the code differs', () => {
    const at = (d) => `2026-12-0${d}T00:00:00.000Z`;
    const plan = {
      primary: 'cost_per_reply', secondary: [], from: PROMPT.from, until: PROMPT.until,
    };
    const versions = [
      { version: 1, plan, at: at(1) },
      { version: 2, plan: { ...plan, secondary: ['tool_error_rate'] }, at: at(5) },
      {
        version: 3, plan: { ...plan, secondary: ['tool_error_rate'], until: '2026-12-30T00:00:00Z' }, at: '2026-12-10T00:00:00.000Z', why: 'longer',
      },
    ];
    const before = planState(versions.slice(0, 2), PROMPT, Date.parse(at(6)));
    assert.equal(before.late, false);
    assert.equal(before.locked, null);
    const s = planState(versions, PROMPT, NOW);
    assert.equal(s.locked, 2);
    assert.equal(s.amendments.length, 1);
    assert.deepEqual(s.amendments[0].changed, ['until']);
    assert.deepEqual(s.deviations.map((d) => d.field), ['until']);
  });

  it('reads each version by the window in force when it was saved, so moving the start keeps the record', () => {
    const plan = (from) => ({ primary: 'waiting_share', from, until: '2027-01-31T00:00:00.000Z' });
    // A planned experiment (no code): registered for 12-20, amended after it opened to start on
    // 12-25, then again before that.
    const versions = [
      { version: 1, plan: plan('2026-12-20T00:00:00.000Z'), at: '2026-12-01T00:00:00.000Z' },
      {
        version: 2, plan: plan('2026-12-25T00:00:00.000Z'), at: '2026-12-21T00:00:00.000Z', why: 'later',
      },
      {
        version: 3, plan: plan('2026-12-25T00:00:00.000Z'), at: '2026-12-22T00:00:00.000Z', why: 'again',
      },
    ];
    const s = planState(versions, null, Date.parse('2026-12-22T12:00:00Z'));
    assert.equal(s.late, false);
    assert.equal(s.opened, true);
    assert.equal(s.locked, 1);
    assert.deepEqual(s.amendments.map((a) => [a.version, a.changed]), [[2, ['from']], [3, []]]);
    // Registered late: the first version came after its own start.
    const late = planState([{ version: 1, plan: plan('2026-12-20T00:00:00.000Z'), at: '2026-12-21T00:00:00.000Z' }], null, Date.parse('2026-12-22T00:00:00Z'));
    assert.equal(late.late, true);
    assert.deepEqual(late.amendments, []);
  });

  it('checks a plan against the catalog and the code', async () => {
    const { metrics } = await readRegister({ DB: d1() });
    const ok = checkPlan('prompt', {
      primary: 'cost_per_reply', secondary: ['tool_error_rate', 'cost_per_reply'], guardrails: [{ metric: 'tool_error_rate', margin: 0.2 }],
    }, metrics, PROMPT);
    assert.deepEqual(ok.plan.secondary, ['tool_error_rate']);
    assert.equal(ok.plan.from, '2026-12-09T00:00:00.000Z');
    assert.deepEqual(ok.plan.arms.map((a) => a.id), ['full', 'short']);
    assert.deepEqual(Object.keys(ok.plan.metrics).sort(), ['cost_per_reply', 'tool_error_rate']);
    assert.equal(ok.plan.metrics.cost_per_reply.at, undefined);
    assert.match(checkPlan('prompt', { primary: 'nope' }, metrics, PROMPT).error, /primary/);
    assert.match(checkPlan('Bad id', { primary: 'cost_per_reply' }, metrics, null).error, /experiment/);
    assert.match(checkPlan('new-one', { primary: 'cost_per_reply' }, metrics, null).error, /from and until/);
    assert.match(checkPlan('new-one', {
      primary: 'cost_per_reply', from: '2027-01-01', until: '2027-01-15', arms: [{ id: 'a', label: 'A' }],
    }, metrics, null).error, /arms/);
    assert.match(checkPlan('prompt', { primary: 'cost_per_reply', guardrails: [{ metric: 'cost_per_reply', margin: -1 }] }, metrics, PROMPT).error, /guardrails/);
  });

  it('saves a version at a time: an amendment says why, what came of it waits for the end', async () => {
    const env = { DB: d1() };
    const me = { email: 'dana@example.com' };
    const body = (more) => ({
      experiment: 'digest',
      version: 0,
      plan: {
        title: 'A digest',
        primary: 'waiting_share',
        from: '2026-12-20T00:00:00Z',
        until: '2027-01-03T00:00:00Z',
        unit: 'channel',
        arms: [{ id: 'off', label: 'None' }, { id: 'digest', label: 'A digest' }],
      },
      ...more,
    });
    const status = async (r) => [r.status, await r.json()];
    // Registered before its window: no reason needed.
    assert.deepEqual(await status(await savePlan(env, me, body(), NOW)), [200, { ok: true, experiment: 'digest', version: 1 }]);
    // The same version again: someone saved meanwhile.
    assert.equal((await savePlan(env, me, body(), NOW)).status, 409);
    // Once it opened: why, or nothing.
    const open = Date.parse('2026-12-21T00:00:00Z');
    assert.equal((await savePlan(env, me, body({ version: 1 }), open)).status, 400);
    // Moving the start later is no way around it: the window in force is the saved one's.
    const later = { ...body().plan, from: '2026-12-28T00:00:00Z' };
    assert.equal((await savePlan(env, me, body({ version: 1, plan: later }), open)).status, 400);
    assert.equal((await savePlan(env, me, body({ version: 1, why: 'a day longer' }), open)).status, 200);
    // What came of it, only after it.
    const outcome = body({ version: 2, why: 'done', plan: { ...body().plan, outcome: 'ship', conclusion: 'Fewer wait.' } });
    assert.equal((await savePlan(env, me, outcome, open)).status, 400);
    assert.equal((await savePlan(env, me, outcome, Date.parse('2027-01-04T00:00:00Z'))).status, 200);
    const { plans } = await readRegister(env);
    const s = planState(plans.digest, null, Date.parse('2027-01-04T00:00:00Z'));
    assert.equal(s.late, false);
    assert.equal(s.locked, 1);
    assert.deepEqual(s.amendments.map((a) => a.why), ['a day longer', 'done']);
    assert.equal(s.plan.outcome, 'ship');
    assert.equal(plans.digest[0].by, 'dana@example.com');
  });

  it('keeps every version of a metric, and the events', async () => {
    const env = { DB: d1() };
    const me = { email: 'dana@example.com' };
    const def = {
      id: 'cost_per_turn', label: 'Cost per turn', num: 'bedrock_usd', den: 'turns', format: 'usd',
    };
    assert.equal((await saveMetric(env, me, { metric: def, version: 0 })).status, 200);
    assert.equal((await saveMetric(env, me, { metric: def, version: 0 })).status, 409);
    assert.equal((await saveMetric(env, me, { metric: { ...def, label: 'Per turn' }, version: 1 })).status, 200);
    assert.equal((await saveMetric(env, me, { metric: { ...def, den: 'nope' }, version: 2 })).status, 400);
    const { metrics } = await readRegister(env);
    assert.equal(metrics.cost_per_turn.version, 2);
    assert.equal(metrics.cost_per_turn.label, 'Per turn');
    const added = await (await addEvent(env, me, { at: '2026-12-11T00:00:00Z', title: 'A deploy' })).json();
    assert.equal((await addEvent(env, me, { title: 'no time' })).status, 400);
    assert.ok((await readRegister(env)).events.some((e) => e.title === 'A deploy'));
    assert.equal((await deleteEvent(env, { id: added.id })).status, 200);
    assert.equal((await deleteEvent(env, { id: added.id })).status, 404);
  });
});
