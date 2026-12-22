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
 * The Experiments page's numbers (`GET /api/admin/cogs/experiments`, the admin team;
 * ui/experiments.js, docs/ARCHITECTURE.md "The Experiments page"): every experiment over its own
 * window, not the COGS dashboard's period, with what the register says of it
 * (src/experimentplans.js: its plan, when it was registered, its amendments, where the code does
 * otherwise), judged by the metrics its plan names (src/experimentmetrics.js), each against the
 * baseline:
 *
 * - from the window's totals per arm (src/cogs/report.js `experimentsOf`), with the intervals their
 *   counts give (`counts`);
 * - where the comparison with the past has the units' own numbers (src/experimentpast.js), from
 *   those: the arms before the window (`before`, how alike the split made them), the window alone
 *   per unit (`within`), and CUPED for each unit's own past (`adjusted`), which is what the metric
 *   is judged by (`judged`) where it is there;
 * - the primary metric's change day by day, as it added up (`series`), where its facts are counted
 *   by day.
 *
 * And the experiments that ran at once (src/experimentoverlap.js): the days they shared, how their
 * arms crossed (`balance`), and whether one's effect on its primary metric depended on the other's
 * arm (`interaction`), corrected for the number of pairs. The events (what changed for every arm at
 * once) and the pre-period every experiment with `past` is set against, with what else ran or
 * changed in it. `?id=` adds one experiment's every table (`detail`).
 */

import {
  EXPERIMENTS, holding, unitOf, assignedArm, tagsOf,
} from '../experiments.js';
import {
  codeOf, effective, namedMetrics, planState, readRegister,
} from '../experimentplans.js';
import {
  armFacts, FACTS, guardOf, horizonOf, isDaily, isPast, LEVELS, metricValue, pastEstimates,
  verdictOf, versus,
} from '../experimentmetrics.js';
import {
  balance, crossCells, interaction, overlapOf,
} from '../experimentoverlap.js';
import { lineupEvents, readLineups } from '../lineups.js';
import { modelRun } from '../modelruns.js';
import { PAST_DAYS, readPasts } from '../experimentpast.js';
import { windowThreads } from '../experimentstates.js';
import {
  armRows, countDraft, csv, noDrafts, pastPos, pastUnits, periodExperiments,
} from './report.js';
import { VOLUME } from './prices.js';
import { powerOf } from '../experimentpower.js';
import {
  NOISY, OVERLAPS, REDUNDANT, reviewMetrics,
} from '../metricreview.js';
import { TOOL_CALLS, TOOL_ERRORS } from '../agent/toolcount.js';

const DAY_MS = 86400000;
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const iso = (t) => new Date(typeof t === 'number' ? t : Date.parse(t)).toISOString();
const PROMPT = ['input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cache_write_1h_tokens'];

/** The primary metric of an experiment that has no plan, by its `measure` (src/experiments.js). */
const BY_MEASURE = {
  prompt: 'cost_per_m_prompt', drafts: 'cost_per_accepted_draft', replies: 'cost_per_reply',
};

/**
 * An experiment registered in D1 only, not in the code yet: its plan's window, unit and arms; a
 * model comparison over by the first of `lineups` (src/modelruns.js).
 */
const plannedOf = (id, plan, lineups) => (plan.modelTest ? modelRun(id, plan, lineups[0]?.at) : {
  id,
  title: plan.title || id,
  from: plan.from,
  until: plan.until,
  unit: plan.unit === 'thread' ? undefined : plan.unit,
  arms: plan.arms,
  default: plan.baseline,
  mixed: true,
  planned: true,
});

/** Where an experiment is at `now`: planned (no code), scheduled, running, ended, off. */
function statusOf(x, env, now) {
  if (x.planned) {
    return 'planned';
  }
  if (x.modelTest && now >= Date.parse(x.until)) {
    return 'ended';
  }
  if (x.applies && !x.applies(env)) {
    return 'off';
  }
  if (now < Date.parse(x.from)) {
    return 'scheduled';
  }
  return now < Date.parse(x.until) ? 'running' : 'ended';
}

/**
 * When an experiment's arms are in effect: its window, a pinned one's until it was released (its
 * threads keep their arm), to `now` at most.
 */
function spanOf(x, now) {
  const last = x.pinned && x.released ? x.released : x.until;
  return { from: iso(x.from), until: new Date(Math.min(now, Date.parse(last))).toISOString() };
}

/**
 * The agents' drafts and own posts from `since` to `until` (times), each with its thread's channel
 * and `at`, when the draft was started or the post posted: what the cells of two experiments and
 * the days of one count (as src/cogs/report.js `experimentDrafts` does, but once for all).
 */
async function draftRows(env, since, until) {
  const { results } = await env.DB.prepare(`SELECT e.thread, e.org, e.team, e.action, e.by_agent,
      e.changed, e.version = e.draft AS first, c.channel_id AS channel,
      CASE WHEN e.action = 'posted' THEN e.at ELSE e.draft END AS at
    FROM draft_events e LEFT JOIN threads c ON c.thread = e.thread
    WHERE (e.action != 'posted' AND e.origin_agent = 1 AND e.draft >= ? AND e.draft < ?)
      OR (e.action = 'posted' AND e.by_agent = 1 AND e.at >= ? AND e.at < ?)`)
    .bind(since, until, since, until).all();
  return results || [];
}

/** A day's sums of an arm, as `experimentsOf`'s arms have them, for `armFacts`. */
const emptySums = () => ({
  usd: 0, prompt: 0, promptUsd: 0, metrics: {}, toolCalls: 0, toolErrors: 0, drafts: noDrafts(),
});

/** Adds a row of `armRows` to an arm's sums. */
function addRow(c, r) {
  const s = c;
  if (r.service === VOLUME) {
    s.toolCalls += r.metric === TOOL_CALLS ? r.quantity : 0;
    s.toolErrors += r.metric === TOOL_ERRORS ? r.quantity : 0;
    return;
  }
  if (r.service !== 'bedrock') {
    return;
  }
  const m = s.metrics[r.metric] || (s.metrics[r.metric] = { quantity: 0, usd: 0 });
  m.quantity += r.quantity;
  m.usd += r.usd;
  s.usd += r.usd;
  if (PROMPT.includes(r.metric)) {
    s.prompt += r.quantity;
    s.promptUsd += r.usd;
  }
}

/** An arm's sums with its accepted drafts and replies, for `armFacts`. */
export const settled = (c) => {
  const accepted = c.drafts.sent + c.drafts.edited;
  return { ...c, accepted, replies: accepted + c.drafts.posts };
};

/**
 * An experiment's sums by day and arm (`Map(day → { [arm]: sums })`, as `experimentsOf`'s arms
 * have them once `settled`): its agents' tagged rows of the day (`armRows`), and the drafts
 * started and posts posted that day in its window, by their thread's arm.
 */
export function dailySums(x, rows, drafts) {
  const days = new Map();
  const at = (day, arm) => {
    const d = days.get(day) || days.set(day, {}).get(day);
    if (!d[arm]) {
      d[arm] = emptySums();
    }
    return d[arm];
  };
  for (const r of rows) {
    const arm = tagsOf(r.detail).find((t) => t.experiment === x.id)?.arm;
    if (arm) {
      addRow(at(r.day, arm), r);
    }
  }
  const from = iso(x.from);
  const until = iso(x.until);
  for (const r of drafts) {
    if (r.at >= from && r.at < until) {
      const unit = unitOf(x, { name: r.thread, org: r.org, channel: r.channel });
      const arm = unit && assignedArm(x, unit)?.id;
      if (arm) {
        countDraft(at(String(r.at).slice(0, 10), arm).drafts, r);
      }
    }
  }
  return days;
}

/**
 * The primary metric (`def`) of an unpinned experiment `x`, day by day, as it added up from its
 * window's first day to `last`: per day `{ day, change, lo, hi }` of the first arm that is not
 * the baseline, against it. Empty where its facts are not counted by day.
 */
export function seriesOf(x, def, rows, drafts, last) {
  if (!def || !isDaily(def) || x.pinned) {
    return [];
  }
  const base = x.default;
  const other = x.arms.find((a) => a.id !== base)?.id;
  const days = dailySums(x, rows, drafts);
  const out = [];
  const sums = { [base]: emptySums(), [other]: emptySums() };
  const add = (into, c) => {
    const s = into;
    for (const k of ['usd', 'prompt', 'promptUsd', 'toolCalls', 'toolErrors']) {
      s[k] += c[k];
    }
    for (const [k, m] of Object.entries(c.metrics)) {
      const t = s.metrics[k] || (s.metrics[k] = { quantity: 0, usd: 0 });
      t.quantity += m.quantity;
      t.usd += m.usd;
    }
    for (const k of Object.keys(s.drafts)) {
      s.drafts[k] += c.drafts[k];
    }
  };
  for (let t = Date.parse(`${x.from.slice(0, 10)}T00:00:00Z`); dayOf(t) <= last; t += DAY_MS) {
    const day = dayOf(t);
    for (const arm of [base, other]) {
      const c = days.get(day)?.[arm];
      if (c) {
        add(sums[arm], c);
      }
    }
    const c = versus(
      metricValue(def, armFacts(settled(sums[other]))),
      metricValue(def, armFacts(settled(sums[base]))),
    );
    out.push({
      day, change: c?.change ?? null, lo: c?.lo ?? null, hi: c?.hi ?? null,
    });
  }
  return out;
}

/** The direction a metric gets worse in: a rise where lower is better, a fall where higher is. */
const worseOf = (better) => (better === 'higher' ? 'lower' : 'higher');

/**
 * An experiment's scorecard: per metric its plan names (`named`: `{ primary, secondary,
 * guardrails }`, the definitions in `defs`), each arm's value, the change against the baseline
 * from the counts and, where the units' numbers are there (`past`, `pastUnits`), from them; the
 * change it is judged by (`judged`, CUPED's where there is one, `by` says which), and what that
 * says: `verdict` (better, worse, unclear), a guardrail's `guard` (held, breached, unclear).
 * `exploratory`: a metric the plan did not name when the window opened (`lockedNames`). `level`
 * its place in the hierarchy (src/experimentmetrics.js LEVELS, the catalog's where the plan's copy
 * has none), `final` when the last of its threads will be old enough, where that is after `now`.
 * It is of one arm against the baseline: `other`, or the first that is not the baseline.
 */
export function scorecardOf(x, summary, named, defs, past, {
  lockedNames = null, catalog = {}, now = Date.now(),
  other = x.arms.find((a) => a.id !== x.default)?.id,
} = {}) {
  const base = x.default;
  const factsOf = (id) => {
    const a = summary?.arms.find((arm) => arm.id === id);
    return a ? armFacts(a) : null;
  };
  const facts = Object.fromEntries(x.arms.map((a) => [a.id, factsOf(a.id)]));
  const entry = (id, role, margin = null) => {
    const def = defs[id];
    if (!def) {
      return {
        id, role, missing: true, label: id,
      };
    }
    const values = Object.fromEntries(x.arms.map((a) => [a.id, metricValue(def, facts[a.id])]));
    const counts = versus(values[other], values[base]);
    const fromUnits = past && isPast(def)
      ? pastEstimates(def, past.units, pastPos, base, other) : null;
    const judged = fromUnits?.adjusted || counts;
    // What waits for its threads to be old enough: final once the last of them is.
    const horizon = horizonOf(def);
    const final = horizon ? Date.parse(x.until) + horizon * DAY_MS : null;
    return {
      id,
      role,
      // The level: the plan's copy's, else the catalog's (a plan saved before there were levels).
      level: def.level || catalog[id]?.level || 'leading',
      ...(final && now < final ? { final: new Date(final).toISOString() } : {}),
      label: def.label,
      description: def.description || '',
      better: def.better,
      format: def.format,
      version: def.version || null,
      margin,
      exploratory: Boolean(lockedNames && !lockedNames.includes(id)),
      arms: x.arms.map((a) => ({ id: a.id, value: values[a.id]?.value ?? null })),
      counts,
      ...(fromUnits ? { past: fromUnits } : {}),
      judged,
      by: fromUnits?.adjusted ? 'cuped' : 'counts',
      verdict: role === 'guardrail' ? null : verdictOf(judged, def.better),
      guard: role === 'guardrail' ? guardOf(judged, def.better, margin) : null,
      // Whether the window lets it find what the plan means to, from its noise alone
      // (src/experimentpower.js): a guardrail that it got worse by its margin, the others that
      // they got better by the plan's smallest effect.
      power: powerOf({
        change: judged,
        target: role === 'guardrail' ? margin : named.mde,
        better: role === 'guardrail' ? worseOf(def.better) : def.better,
        from: x.from,
        until: x.until,
        now,
        unit: x.unit || 'thread',
        horizon,
      }),
    };
  };
  return [
    ...(named.primary ? [entry(named.primary, 'primary')] : []),
    ...(named.secondary || []).map((m) => entry(m, 'secondary')),
    ...(named.guardrails || []).map((g) => entry(g.metric, 'guardrail', g.margin)),
  ];
}

/** The finest of two experiments' units: a pair is balanced over those. */
const RANK = { thread: 0, channel: 1, org: 2 };
const finest = (a, b) => ((RANK[a.unit || 'thread'] <= RANK[b.unit || 'thread']) ? a : b);

/**
 * The experiments' numbers, as the Experiments page shows them (above). Of what the customers
 * and teams picked select (`org`, `team`).
 */
export async function experimentsReport(env, url, { now = Date.now() } = {}) {
  const orgs = csv(url.searchParams.get('org'));
  const teams = csv(url.searchParams.get('team'));
  const only = url.searchParams.get('id') || null;
  const pick = (r) => (!orgs.length || orgs.includes(r.org))
    && (!teams.length || teams.includes(r.team));
  const [register, lineups] = await Promise.all([readRegister(env), readLineups(env)]);
  const events = [...register.events, ...lineupEvents(lineups)]
    .sort((a, b) => a.at.localeCompare(b.at));
  const planned = Object.entries(register.plans).filter(([id]) => !codeOf(id))
    .map(([id, versions]) => plannedOf(id, versions.at(-1).plan, lineups));
  const all = [...EXPERIMENTS, ...planned];
  const runs = all.filter((x) => !x.planned);
  const started = runs.filter((x) => Date.parse(x.from) <= now);
  const first = started.map((x) => Date.parse(x.from)).sort((a, b) => a - b)[0] ?? now;
  const from = dayOf(first);
  const to = dayOf(now);
  // The unpinned experiments that ran at once, and the time any of them did: whose threads the
  // pairs' balance is counted over.
  const pairs = [];
  all.forEach((a, i) => all.slice(i + 1).forEach((b) => {
    const span = overlapOf(spanOf(a, Infinity), spanOf(b, Infinity));
    if (span) {
      pairs.push({ a, b, span });
    }
  }));
  const live = pairs.filter((p) => !p.a.pinned && !p.b.pinned && !p.a.planned && !p.b.planned
    && Date.parse(p.span.from) < now);
  const since = live.map((p) => p.span.from).sort()[0];
  const until = live.map((p) => p.span.until).sort().at(-1);
  const [rows, built, drafts, threads, names] = await Promise.all([
    armRows(env, from, to).then((rs) => rs.filter(pick)),
    readPasts(env),
    draftRows(env, `${from}T00:00:00.000Z`, new Date(now).toISOString()).then((rs) => rs.filter(pick)),
    since ? windowThreads(env, since, until < iso(now) ? until : iso(now))
      .then((rs) => rs.filter(pick)) : [],
    // The customers' and teams' names, for the filters and the largest units' customers.
    Promise.all(['orgs', 'teams'].map((t) => env.DB.prepare(`SELECT slug, name FROM ${t}`).all()
      .then((r) => Object.fromEntries((r.results || []).map((o) => [o.slug, o.name])))
      .catch(() => ({})))),
  ]);
  const period = await periodExperiments(env, { from, to, runs }, pick, rows, now, built);
  const summaries = new Map(period.map((s) => [s.id, s]));

  const metricsOf = (x, state) => {
    if (state) {
      return {
        named: {
          primary: state.plan.primary,
          secondary: state.plan.secondary || [],
          guardrails: state.plan.guardrails || [],
          mde: state.plan.mde || null,
        },
        defs: state.plan.metrics || {},
      };
    }
    const primary = BY_MEASURE[x.measure] || BY_MEASURE.replies;
    return {
      named: {
        primary, secondary: [], guardrails: [], mde: null,
      },
      defs: register.metrics,
    };
  };
  const experiments = all.map((x) => {
    const versions = register.plans[x.id] || [];
    const state = planState(versions, x.planned ? null : x, now);
    const { named, defs } = metricsOf(x, state);
    const locked = state?.locked ? versions.find((v) => v.version === state.locked) : null;
    const summary = summaries.get(x.id) || null;
    // The candidates' arms whose requests, some or all, ran on another model than theirs.
    const fallbacks = (x.modelTest ? x.arms : []).filter((a) => a.id !== x.default).map((a) => {
      const ran = Object.keys(summary?.arms.find((s) => s.id === a.id)?.models || {});
      const how = ran.includes(a.model) ? 'some' : 'all';
      return ran.some((m) => m !== a.model) ? { arm: a.id, how } : null;
    }).filter(Boolean);
    const units = built ? pastUnits(x, built, pick) : null;
    // A scorecard for each arm against the baseline: the first's, and those of any more.
    const [scorecard, ...more] = x.arms.filter((a) => a.id !== x.default).map((a) => scorecardOf(
      x,
      summary,
      named,
      defs,
      units,
      {
        lockedNames: locked ? namedMetrics(locked.plan) : null,
        catalog: register.metrics,
        now,
        other: a.id,
      },
    ));
    const later = x.arms.filter((a) => a.id !== x.default).slice(1);
    const status = statusOf(x, env, now);
    const last = dayOf(Math.min(now, Date.parse(x.until) - 1));
    const eff = effective(x.planned ? null : x, state?.plan);
    const pre = x.past ? {
      from: new Date(Date.parse(x.from) - PAST_DAYS * DAY_MS).toISOString(),
      until: iso(x.from),
    } : null;
    return {
      id: x.id,
      title: x.title,
      status,
      from: iso(eff.from),
      until: iso(eff.until),
      unit: eff.unit,
      arms: eff.arms,
      baseline: eff.baseline,
      pinned: Boolean(x.pinned),
      ...(fallbacks.length ? { fallbacks } : {}),
      released: x.released || null,
      holding: Boolean(x.pinned && holding(x, now) && status === 'ended'),
      measure: x.measure || null,
      // An extension the plan registered that the code does not have yet: the plan's end, later
      // than the code's, which the agents follow (src/experiments.js).
      extension: !x.planned && state?.plan?.until
        && Date.parse(state.plan.until) > Date.parse(x.until) ? state.plan.until : null,
      plan: state,
      scorecard,
      ...(more.length ? {
        others: more.map((card, i) => ({ arm: later[i].id, scorecard: card })),
      } : {}),
      series: status === 'running' || status === 'ended'
        ? seriesOf(x, defs[named.primary], rows, drafts, last) : [],
      pre: pre && {
        ...pre,
        events: events.filter((e) => e.at >= pre.from && e.at < pre.until),
        running: all.filter((y) => y.id !== x.id && overlapOf(pre, spanOf(y, Infinity)))
          .map((y) => y.id),
      },
      summary,
    };
  });
  const byId = new Map(experiments.map((x) => [x.id, x]));

  // The pairs: the days they share, how they crossed, and whether they interact.
  const tested = live.length * 2;
  const level = tested ? 1 - 0.05 / tested : 0.95;
  const overlaps = pairs.map((pair) => {
    const { a, b, span } = pair;
    const out = {
      a: a.id, b: b.id, from: span.from, until: span.until, days: span.days,
    };
    if (!live.includes(pair)) {
      let why = 'not yet';
      if (a.planned || b.planned) {
        why = 'planned';
      } else if (a.pinned || b.pinned) {
        why = 'pinned';
      }
      return { ...out, crossed: false, why };
    }
    // Over the finest unit of the two, each once.
    const fine = finest(a, b);
    const seen = new Set();
    const units = threads.filter((t) => {
      const k = unitOf(fine, { name: t.thread, org: t.org, channel: t.channel_id });
      if (!k || seen.has(k)) {
        return false;
      }
      seen.add(k);
      return true;
    });
    const cells = crossCells(a, b, rows, drafts, {
      from: span.from, until: span.until < iso(now) ? span.until : iso(now),
    });
    const facts = Object.fromEntries(Object.entries(cells).map(([x, by]) => [x,
      Object.fromEntries(Object.entries(by).map(([y, c]) => [y, armFacts(c)]))]));
    // `a` and `b` swapped: whether b's arm changes a's effect.
    const swapped = Object.fromEntries(b.arms.map((y) => [y.id,
      Object.fromEntries(a.arms.map((x) => [x.id, facts[x.id]?.[y.id]]))]));
    const primaryOf = (x) => {
      const s = byId.get(x.id);
      const id = s.scorecard.find((m) => m.role === 'primary')?.id;
      return s.plan?.plan?.metrics?.[id] || register.metrics[id] || null;
    };
    const defB = primaryOf(b);
    const defA = primaryOf(a);
    const flag = (r) => r && { ...r, flagged: r.lo !== null && (r.lo > 0 || r.hi < 0) };
    return {
      ...out,
      crossed: true,
      balance: balance(units, a, b),
      // Whether a's arm changes b's effect on b's primary metric, and the other way round.
      onB: defB ? flag(interaction(defB, facts, a, b, level)) : null,
      onA: defA ? flag(interaction(defA, swapped, b, a, level)) : null,
      cells: Object.fromEntries(Object.entries(cells).map(([x, by]) => [x,
        Object.fromEntries(Object.entries(by).map(([y, c]) => [y, {
          usd: c.usd, replies: c.replies, accepted: c.accepted, calls: c.toolCalls,
        }]))])),
    };
  });

  // The list's: without each experiment's tables, its days and its metrics' past.
  const light = (x) => ({
    ...x,
    summary: undefined,
    series: undefined,
    scorecard: x.scorecard.map((m) => ({ ...m, past: undefined })),
    others: x.others?.map((o) => ({
      ...o, scorecard: o.scorecard.map((m) => ({ ...m, past: undefined })),
    })),
  });
  return {
    now: new Date(now).toISOString(),
    filters: { org: orgs, team: teams },
    names: { orgs: names[0], teams: names[1] },
    level,
    experiments: experiments.map((x) => (x.id === only ? x : light(x))),
    overlaps: overlaps.map((o) => (o.a === only || o.b === only ? o : { ...o, cells: undefined })),
    events,
    levels: LEVELS,
    metrics: Object.values(register.metrics),
    facts: Object.entries(FACTS).map(([id, f]) => ({
      id, label: f.label, kind: f.kind, daily: Boolean(f.daily), past: Boolean(f.past),
    })),
    ...(only && register.plans[only] ? { versions: register.plans[only] } : {}),
  };
}

/**
 * The metrics' review (`GET /api/admin/cogs/experiments/metrics`, src/metricreview.js): every
 * metric of the catalog against the others and against the effects worth finding, from every
 * experiment that ran (its units in the comparison with the past, its days, its arms' totals), of
 * what the customers and teams picked select; and the plans that name each.
 */
export async function metricsReview(env, url, { now = Date.now() } = {}) {
  const orgs = csv(url.searchParams.get('org'));
  const teams = csv(url.searchParams.get('team'));
  const pick = (r) => (!orgs.length || orgs.includes(r.org))
    && (!teams.length || teams.includes(r.team));
  const [register, lineups] = await Promise.all([readRegister(env), readLineups(env)]);
  const ran = EXPERIMENTS.filter((x) => Date.parse(x.from) <= now && !x.pinned);
  const first = ran.map((x) => Date.parse(x.from)).sort((a, b) => a - b)[0] ?? now;
  const from = dayOf(first);
  const to = dayOf(now);
  const [rows, built, drafts] = await Promise.all([
    armRows(env, from, to).then((rs) => rs.filter(pick)),
    readPasts(env),
    draftRows(env, `${from}T00:00:00.000Z`, new Date(now).toISOString()).then((rs) => rs.filter(pick)),
  ]);
  const summaries = new Map((await periodExperiments(env, { from, to }, pick, rows, now, built))
    .map((s) => [s.id, s]));
  const units = {};
  const days = {};
  const counts = {};
  for (const x of ran) {
    const base = x.default;
    const other = x.arms.find((a) => a.id !== base)?.id;
    const u = built ? pastUnits(x, built, pick) : null;
    if (u) {
      units[x.id] = { arms: u.units, base, other };
    }
    const d = dailySums(x, rows, drafts);
    if (d.size) {
      days[x.id] = {
        base,
        other,
        days: new Map([...d].map(([day, arms]) => [day, Object.fromEntries(Object.entries(arms)
          .map(([arm, sums]) => [arm, armFacts(settled(sums))]))])),
      };
    }
    const s = summaries.get(x.id);
    if (s) {
      const f = (id) => {
        const a = s.arms.find((arm) => arm.id === id);
        return a ? armFacts(a) : null;
      };
      counts[x.id] = Object.fromEntries(Object.values(register.metrics).map((m) => [m.id,
        versus(metricValue(m, f(other)), metricValue(m, f(base)))]));
    }
  }
  const plans = Object.entries(register.plans).map(([id, versions]) => {
    const code = codeOf(id);
    const { plan } = versions.at(-1);
    return { ...plan, id, status: statusOf(code || plannedOf(id, plan, lineups), env, now) };
  });
  // How much of its window each has had: what a running one's numbers will grow by.
  const share = Object.fromEntries(ran.map((x) => {
    const start = Date.parse(x.from);
    return [x.id, Math.min(1, Math.max(0, (now - start) / (Date.parse(x.until) - start)))];
  }));
  const review = reviewMetrics({
    metrics: register.metrics, units, pos: pastPos, days, counts, plans, share,
  });
  return {
    now: new Date(now).toISOString(),
    filters: { org: orgs, team: teams },
    thresholds: { redundant: REDUNDANT, overlaps: OVERLAPS, noisy: NOISY },
    levels: LEVELS,
    experiments: ran.map((x) => ({
      id: x.id,
      title: x.title,
      unit: x.unit || 'thread',
      units: Boolean(units[x.id]),
      share: share[x.id],
    })),
    metrics: Object.values(register.metrics),
    facts: Object.entries(FACTS).map(([id, f]) => ({
      id, label: f.label, kind: f.kind, daily: Boolean(f.daily), past: Boolean(f.past),
    })),
    plans: plans.map((p) => ({
      id: p.id,
      title: p.title,
      status: p.status,
      primary: p.primary,
      secondary: p.secondary || [],
      guardrails: p.guardrails || [],
      mde: p.mde || null,
    })),
    review: review.metrics,
    pairs: review.pairs,
    candidates: review.candidates,
  };
}
