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
 * Which of the experiments' metrics are worth keeping (src/metricreview.js), and the review the
 * Experiments page's metrics show (src/cogs/experiments.js `metricsReview`). Made-up units only.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkMetric } from '../src/experimentmetrics.js';
import { readRegister, saveMetric } from '../src/experimentplans.js';
import {
  dailyCorrelation, leastOf, mdeOf, pooled, reviewMetrics, sameDefinition, unitCorrelation,
} from '../src/metricreview.js';
import { metricsReview } from '../src/cogs/experiments.js';
import { d1 } from './d1.js';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
function random(seed) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}
const gauss = (rnd) => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());

const metric = (id, num, den, more = {}) => ({
  ...checkMetric({
    id, label: id, num, den, ...more,
  }),
  version: 1,
  at: '2026-12-01T00:00:00.000Z',
});
const COST = metric('cost_per_reply', 'bedrock_usd', 'replies');
const SPEND = metric('spend_per_reply', 'bedrock_usd', 'replies');
const DRAFT = metric('cost_per_accepted_draft', 'bedrock_usd', 'drafts_accepted');
const TURN = metric('cost_per_turn', 'bedrock_usd', 'turns');
const ERRORS = metric('tool_error_rate', 'tool_errors', 'tool_calls', { type: 'proportion' });
const KNOWLEDGE = metric('knowledge_per_thread', 'knowledge', 'threads', { better: 'higher' });

// A unit's counts in the window only: usd, replies, accepted, turns, calls, errors, knowledge.
const KEYS = ['usd', 'replies', 'accepted', 'turns', 'calls', 'errors', 'knowledge'];
const pos = (k, w) => (w ? KEYS.indexOf(k) : -1);
/**
 * An arm's units: replies mostly accepted drafts (so the two costs move together), turns of their
 * own, tool calls and errors unrelated to the cost, and a knowledge commit in one unit of twenty.
 */
function arm(rnd, n) {
  return Array.from({ length: n }, () => {
    const size = Math.exp(0.8 * gauss(rnd));
    const accepted = Math.round(size * 10);
    const replies = accepted + (rnd() < 0.1 ? 1 : 0);
    const calls = 20 + Math.round(10 * rnd());
    return [size * 10 * Math.exp(0.3 * gauss(rnd)), replies, accepted,
      Math.round(5 + 30 * rnd()), calls, Math.round(calls * 0.05 * rnd() * 2),
      rnd() < 0.05 ? 1 : 0];
  });
}

describe('which metrics are worth keeping', () => {
  it('knows a metric that is another by definition', () => {
    assert.ok(sameDefinition(COST, SPEND));
    assert.ok(!sameDefinition(COST, DRAFT));
    assert.ok(!sameDefinition(COST, { ...SPEND, scale: 2 }));
  });

  it('correlates what an experiment estimates of two metrics, over its units', () => {
    const rnd = random(11);
    const arms = { off: arm(rnd, 300), on: arm(rnd, 300) };
    // The same metric: one.
    close(unitCorrelation(COST, COST, arms, pos).rho, 1, 1e-9);
    // Per reply and per accepted draft share all but a few counts: near one.
    const r = unitCorrelation(COST, DRAFT, arms, pos);
    assert.ok(r.rho > 0.95, `rho ${r.rho}`);
    assert.equal(r.n, 600);
    // Tool errors have nothing to do with the cost: near none.
    assert.ok(Math.abs(unitCorrelation(COST, ERRORS, arms, pos).rho) < 0.2);
    const lone = { off: arms.off.slice(0, 1), on: arms.on };
    assert.equal(unitCorrelation(COST, DRAFT, lone, pos), null);
  });

  it('pools by Fisher\'s z, and reads how much two overlap at least', () => {
    close(pooled([{ rho: 0.5, n: 103 }, { rho: 0.5, n: 53 }]).rho, 0.5, 1e-9);
    assert.equal(pooled([{ rho: 0.9, n: 3 }]), null);
    assert.equal(pooled([{ rho: 0.9, n: 50 }, null]).of, 1);
    // Many units: the near end is close to the estimate; a few days: far from it.
    assert.ok(leastOf(0.95, 1000) > 0.94);
    assert.ok(leastOf(0.79, 15) < 0.5);
    assert.equal(leastOf(0.1, 20), 0);
    assert.equal(leastOf(null, 20), 0);
    // A fall for a metric whose lower is better, a rise for one whose higher is.
    close(mdeOf(0.1), 1 - Math.exp(-2.801585 * 0.1), 1e-6);
    close(mdeOf(0.1, 'higher'), Math.exp(2.801585 * 0.1) - 1, 1e-6);
    close(mdeOf(0.5), 0.7535, 1e-3);
    assert.equal(mdeOf(0), null);
  });

  it('correlates daily changes over the days both have, from MIN_POINTS on', () => {
    const a = { x: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`d${i}`, i])) };
    const b = { x: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`d${i}`, 2 * i + 1])) };
    close(dailyCorrelation(a, b).rho, 1, 1e-9);
    assert.equal(dailyCorrelation(a, b).n, 12);
    const few = { x: { d0: 1, d1: 2 } };
    assert.equal(dailyCorrelation(few, few), null);
  });

  it('says which to drop: the duplicate, the redundant, the noisy, the unused, and which to keep', () => {
    const rnd = random(5);
    const units = {};
    for (const x of ['one', 'two', 'three']) {
      units[x] = { arms: { off: arm(rnd, 400), on: arm(rnd, 400) }, base: 'off', other: 'on' };
    }
    const metrics = Object.fromEntries([COST, SPEND, DRAFT, TURN, ERRORS, KNOWLEDGE,
      { ...metric('old', 'bedrock_usd', 'turns'), retired: true }].map((m) => [m.id, m]));
    const plans = [
      {
        primary: 'cost_per_reply', secondary: ['cost_per_accepted_draft', 'knowledge_per_thread'], guardrails: [{ metric: 'tool_error_rate', margin: 0.2 }], status: 'running', mde: 0.2,
      },
      { primary: 'cost_per_reply', status: 'ended' },
    ];
    const { metrics: r, pairs } = reviewMetrics({
      metrics, units, pos, plans,
    });
    assert.equal(r.cost_per_reply.status, 'useful');
    assert.deepEqual(r.cost_per_reply.uses, { primary: 2, named: 2, open: 1 });
    assert.equal(r.spend_per_reply.status, 'duplicate');
    assert.equal(r.spend_per_reply.keep, 'cost_per_reply');
    assert.equal(r.cost_per_accepted_draft.status, 'redundant');
    assert.equal(r.cost_per_accepted_draft.keep, 'cost_per_reply');
    assert.ok(r.cost_per_accepted_draft.with[0].least >= 0.9);
    assert.equal(r.cost_per_accepted_draft.with.find((w) => w.id === 'cost_per_reply').of, 3);
    // A commit in one thread of twenty: nothing under ±20% to be found.
    assert.equal(r.knowledge_per_thread.status, 'noisy');
    assert.ok(r.knowledge_per_thread.mde.median > 0.2);
    assert.equal(r.cost_per_turn.status, 'unused');
    assert.equal(r.tool_error_rate.status, 'useful');
    assert.equal(r.old.status, 'retired');
    // Every pair of the live metrics once; the retired one in none.
    assert.equal(pairs.length, (6 * 5) / 2);
    assert.ok(!pairs.some((p) => p.a === 'old' || p.b === 'old'));
  });

  it('holds a metric to the smallest effects its plans mean to find, ±50% only where none says', () => {
    const cost = metric('cost', 'bedrock_usd', 'replies');
    // Finds a fall of 30% (a standard error that 80% power and 95% turn into it).
    const se = -Math.log(0.7) / 2.801585;
    const half = Math.exp(1.959964 * se) - 1;
    const counts = { one: { cost: { change: 0, lo: Math.exp(-1.959964 * se) - 1, hi: half } } };
    const of = (plans) => reviewMetrics({ metrics: { cost }, counts, plans }).metrics.cost;
    // A plan that means to find ±20%: too noisy for it, though under ±50%.
    const strict = of([{ primary: 'cost', mde: 0.2, status: 'running' }]);
    assert.ok(Math.abs(strict.mde.median - 0.3) < 1e-9, `mde ${strict.mde.median}`);
    assert.equal(strict.status, 'noisy');
    // The largest of its plans': one that means ±40% is content.
    assert.equal(of([{ primary: 'cost', mde: 0.2 }, { primary: 'cost', mde: 0.4 }]).status, 'useful');
    // None says: ±50%.
    assert.equal(of([{ primary: 'cost' }]).status, 'useful');
    // A guardrail is held to its margin, not to the plan's smallest effect.
    const guard = (margin) => of([{ primary: 'other', mde: 0.1, guardrails: [{ metric: 'cost', margin }] }]);
    assert.equal(guard(0.25).status, 'noisy');
    assert.equal(guard(0.35).status, 'useful');
  });

  it('reads a running experiment at its window\'s end: its error shrinks with its days', () => {
    const cost = metric('cost', 'bedrock_usd', 'replies');
    const se = 0.4;
    const z = 1.959964 * se;
    const interval = { change: 0, lo: Math.exp(-z) - 1, hi: Math.exp(z) - 1 };
    const counts = { one: { cost: interval } };
    const r = (share) => reviewMetrics({ metrics: { cost }, counts, share }).metrics.cost.mde;
    close(r({ one: 1 }).median, 1 - Math.exp(-2.801585 * se), 1e-6);
    // A quarter of its window: half the error by its end.
    close(r({ one: 0.25 }).median, 1 - Math.exp(-2.801585 * se * 0.5), 1e-6);
    close(r({ one: 0.25 }).now, 1 - Math.exp(-2.801585 * se), 1e-6);
  });

  it('offers the candidates that would find what the plans mean to, and not those the catalog has', () => {
    const rnd = random(21);
    // Turns come in tens a unit, replies in ones: the cost per turn finds far smaller changes.
    const many = (n) => Array.from({ length: n }, () => {
      const size = Math.exp(0.5 * gauss(rnd));
      const turns = Math.round(40 * size);
      return [turns * 0.05 * Math.exp(0.1 * gauss(rnd)), rnd() < 0.2 ? 1 : 0, 0, turns, 0, 0, 0];
    });
    const units = { one: { arms: { off: many(300), on: many(300) }, base: 'off', other: 'on' } };
    const r = reviewMetrics({
      metrics: { cost_per_reply: COST },
      units,
      pos,
      plans: [{ primary: 'cost_per_reply', mde: 0.2, status: 'running' }],
    });
    assert.equal(r.metrics.cost_per_reply.status, 'noisy');
    const turn = r.candidates.find((c) => c.id === 'cost_per_turn');
    assert.equal(turn.status, 'useful');
    assert.ok(turn.mde.median < 0.2, `mde ${turn.mde.median}`);
    assert.equal(turn.target, 0.2);
    // Best first (those nothing measured last), and never in the catalog's pairs.
    const found = r.candidates.map((c) => c.mde.median).filter(Number.isFinite);
    assert.deepEqual(found, [...found].sort((a, b) => a - b));
    const last = r.candidates.at(-1).mde.median;
    assert.ok(last === null || found.length === r.candidates.length);
    assert.ok(!r.pairs.some((p) => p.a === 'cost_per_turn' || p.b === 'cost_per_turn'));
    // One the catalog has, by its definition, is not offered.
    const again = reviewMetrics({ metrics: { cost_per_reply: COST, mine: { ...TURN, id: 'mine' } }, units, pos });
    assert.ok(!again.candidates.some((c) => c.id === 'cost_per_turn'));
  });

  it('keeps, of two that measure the same, the one nearer the outcome, before the plans\' favourite', () => {
    const outcome = metric('cost_per_resolved', 'bedrock_usd', 'resolved', { level: 'outcome' });
    const value = metric('cost_per_reply', 'bedrock_usd', 'replies', { level: 'value' });
    const { metrics: r } = reviewMetrics({
      metrics: { cost_per_resolved: outcome, cost_per_reply: value },
      // The value metric is the primary of two plans, the outcome of none.
      plans: [{ primary: 'cost_per_reply', secondary: ['cost_per_resolved'], status: 'running' },
        { primary: 'cost_per_reply', status: 'running' }],
      candidates: [],
      pairOf: () => ({
        rho: 0.98, n: 2000, of: 1, source: 'units',
      }),
    });
    assert.equal(r.cost_per_resolved.keep, null);
    assert.equal(r.cost_per_reply.status, 'redundant');
    assert.equal(r.cost_per_reply.keep, 'cost_per_resolved');
    assert.equal(r.cost_per_resolved.level, 'outcome');
    // A metric saved without a level is a leading one.
    assert.equal(checkMetric({
      id: 'xy', label: 'x', num: 'replies', den: 'threads',
    }).level, 'leading');
    assert.equal(checkMetric({
      id: 'xy', label: 'x', num: 'replies', den: 'threads', level: 'nope',
    }).level, 'leading');
  });

  it('drops no metric of the catalog for a candidate, and keeps a candidate only for the catalog', () => {
    // A and B (the catalog) each measure what candidate T does, not each other; U what T does.
    const a = metric('a_cost', 'bedrock_usd', 'replies');
    const b = metric('b_cost', 'bedrock_usd', 'drafts_accepted');
    const t = {
      id: 'cost_per_turn', label: 'T', num: 'bedrock_usd', den: 'turns', format: 'usd',
    };
    const u = {
      id: 'cost_per_thread', label: 'U', num: 'bedrock_usd', den: 'threads', format: 'usd',
    };
    const rho = {
      'a_cost|cost_per_turn': 0.97, 'b_cost|cost_per_turn': 0.97, 'cost_per_thread|cost_per_turn': 0.97,
    };
    const r = reviewMetrics({
      metrics: { a_cost: a, b_cost: b },
      candidates: [t, u],
      plans: [{ primary: 'a_cost', secondary: ['b_cost'], status: 'running' }],
      pairOf: (p, q) => ({
        rho: rho[`${p}|${q}`] ?? rho[`${q}|${p}`] ?? 0.2, n: 2000, of: 1, source: 'units',
      }),
    });
    assert.equal(r.metrics.a_cost.keep, null);
    assert.equal(r.metrics.b_cost.keep, null);
    assert.ok(!r.metrics.a_cost.with.some((w) => w.id === 'cost_per_turn'));
    const ct = r.candidates.find((c) => c.id === 'cost_per_turn');
    assert.equal(ct.status, 'redundant');
    assert.ok(['a_cost', 'b_cost'].includes(ct.keep));
    // U measures what T does, not what A or B does: offered, not kept for T.
    const cu = r.candidates.find((c) => c.id === 'cost_per_thread');
    assert.notEqual(cu.status, 'redundant');
    assert.ok(!cu.with.some((w) => w.id === 'cost_per_turn'));
  });

  it('keeps one of every group that measures the same, through one another too', () => {
    // A measures what B does, B what C does, A and C less: one kept for all three.
    const a = metric('a_cost', 'bedrock_usd', 'replies');
    const b = metric('b_cost', 'bedrock_usd', 'drafts_accepted');
    const c = metric('c_cost', 'bedrock_usd', 'turns');
    const rho = { 'a_cost|b_cost': 0.97, 'b_cost|c_cost': 0.97, 'a_cost|c_cost': 0.8 };
    // The pairs' correlations given, as `reviewMetrics` would read them from the units.
    const { metrics: r } = reviewMetrics({
      metrics: { a_cost: a, b_cost: b, c_cost: c },
      plans: [{ primary: 'c_cost', secondary: ['a_cost', 'b_cost'], status: 'running' }],
      pairOf: (p, q) => ({
        rho: rho[`${p}|${q}`], n: 2000, of: 1, source: 'units',
      }),
    });
    assert.equal(r.c_cost.status, 'useful');
    assert.equal(r.c_cost.keep, null);
    assert.equal(r.b_cost.keep, 'c_cost');
    assert.equal(r.b_cost.via, 'c_cost');
    // A is kept for nothing, dropped for C, through B.
    assert.equal(r.a_cost.status, 'redundant');
    assert.equal(r.a_cost.keep, 'c_cost');
    assert.equal(r.a_cost.via, 'b_cost');
  });

  it('judges a metric by its counts where its units are not counted, and says when nothing did', () => {
    const acceptance = metric('acceptance', 'drafts_accepted', 'drafts_decided', {
      type: 'proportion', better: 'higher',
    });
    const share = metric('open_share', 'open_threads', 'counted_threads', { type: 'proportion' });
    const { metrics: r } = reviewMetrics({
      metrics: { acceptance, open_share: share },
      counts: { one: { acceptance: { change: 0.05, lo: -0.1, hi: 0.2 } } },
      plans: [{ primary: 'acceptance', secondary: ['open_share'], status: 'running' }],
    });
    assert.equal(r.acceptance.mde.source, 'counts');
    assert.equal(r.acceptance.status, 'useful');
    assert.equal(r.open_share.status, 'unknown');
  });
});

describe('the metrics\' review on the page', () => {
  it('reviews the catalog, and a retired metric stays for the plans but leaves the review', async () => {
    const env = { DB: d1() };
    const url = new URL('https://opspile.example/api/admin/cogs/experiments/metrics');
    const now = Date.parse('2026-12-12T12:00:00Z');
    const me = { email: 'dana@example.com' };
    const spend = {
      id: 'spend_per_reply', label: 'Spend per reply', num: 'bedrock_usd', den: 'replies', format: 'usd',
    };
    assert.equal((await saveMetric(env, me, { metric: spend, version: 0 })).status, 200);
    let r = await metricsReview(env, url, { now });
    assert.equal(r.review.spend_per_reply.status, 'duplicate');
    assert.equal(r.review.spend_per_reply.keep, 'cost_per_reply');
    assert.ok(r.review.cost_per_reply.uses.primary >= 4);
    assert.ok(r.plans.every((p) => p.status));
    const retire = { metric: { ...spend, retired: true }, version: 1 };
    assert.equal((await saveMetric(env, me, retire)).status, 200);
    r = await metricsReview(env, url, { now });
    assert.equal(r.review.spend_per_reply.status, 'retired');
    assert.ok(!r.pairs.some((p) => p.a === 'spend_per_reply' || p.b === 'spend_per_reply'));
    assert.equal((await readRegister(env)).metrics.spend_per_reply.retired, true);
    // Restored: a version without it.
    assert.equal((await saveMetric(env, me, { metric: spend, version: 2 })).status, 200);
    assert.equal((await readRegister(env)).metrics.spend_per_reply.retired, undefined);
  });
});
