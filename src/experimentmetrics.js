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
 * The experiments' metrics (docs/ARCHITECTURE.md, "Experiments' plans and metrics"): what an
 * arm is judged by is data, a metric of the catalog in D1 (`experiment_metrics`,
 * src/experimentplans.js), not code. A metric is a ratio of two FACTS, the numbers the code counts
 * per arm (`armFacts`: the Bedrock cost and tokens, the tool calls, the drafts and replies, what
 * the agents did, how their threads stood, the turns), times a `scale`: `cost_per_reply` is
 * `bedrock_usd` over `replies`. A `proportion` (`tool_errors` over `tool_calls`) is a share of
 * its denominator. `better` says which way is good, `format` how it is shown.
 *
 * Each arm's value has its interval from the counts in it (`metricValue`): a count is as uncertain
 * as a Poisson count of its size, so a ratio's log varies by the sum of one over each count in it
 * (a share's by the binomial's); dollars, tokens and the arm's units are taken as measured. Its
 * change against the baseline (`versus`) adds the two arms'. That is what the window's totals can
 * tell; where the units' own numbers are there (the comparison with the past,
 * src/experimentpast.js, a row per unit), `pastEstimates` does better: the units as clusters, and
 * the CUPED adjustment for each unit's own past.
 */

/** z at 97.5%: the intervals are 95%, both sided. */
const Z = 1.959964;

/** How long a case is followed for the impact facts (src/impact.js FOLLOW_DAYS). */
const IMPACT_HORIZON = 30;

/**
 * The impact facts (`impact_<name>`), each `[kind, label, horizon]`, read from an arm's
 * outcomes' `impact` (src/impact.js `experimentImpact`, by src/cogs/report.js
 * `periodExperiments`).
 */
function impactFacts(defs) {
  return Object.fromEntries(Object.entries(defs).map(([name, [kind, label, horizon]]) => [
    `impact_${name}`,
    {
      kind, label, ...(horizon ? { horizon } : {}), of: (a) => a.outcomes?.impact?.[name],
    },
  ]));
}

/**
 * The numbers counted per arm, by name: `kind` says how uncertain each is (`count`: a Poisson
 * count; `usd`, `tokens`, `units`, `measure`: measured), `label` what it is, `horizon` the days
 * after a thread's moment it waits for (src/experimentoutcomes.js), `daily` whether it is counted
 * per day too (the Bedrock and tool rows' day, a draft's start), `past` its count in the
 * comparison with the past (src/experimentpast.js COUNTS; `units` is one per unit), and `of` how
 * it is read from an arm of src/cogs/report.js `experimentsOf`.
 */
export const FACTS = {
  bedrock_usd: {
    kind: 'usd', label: 'Bedrock cost', daily: true, past: 'usd', of: (a) => a.usd,
  },
  prompt_tokens: {
    kind: 'tokens', label: 'Prompt tokens', daily: true, of: (a) => a.prompt,
  },
  prompt_usd: {
    kind: 'usd', label: 'Prompt cost', daily: true, of: (a) => a.promptUsd,
  },
  cache_read_tokens: {
    kind: 'tokens', label: 'Cache reads', daily: true, of: (a) => a.metrics?.cache_read_tokens?.quantity,
  },
  output_tokens: {
    kind: 'tokens', label: 'Output tokens', daily: true, of: (a) => a.metrics?.output_tokens?.quantity,
  },
  tool_calls: {
    kind: 'count', label: 'Tool calls', daily: true, past: 'calls', of: (a) => a.toolCalls,
  },
  tool_errors: {
    kind: 'count', label: 'Failed tool calls', daily: true, past: 'errors', of: (a) => a.toolErrors,
  },
  drafts_started: {
    kind: 'count', label: 'Drafts started', daily: true, of: (a) => a.drafts?.started,
  },
  drafts_accepted: {
    kind: 'count', label: 'Accepted drafts', daily: true, past: 'accepted', of: (a) => a.accepted,
  },
  drafts_decided: {
    kind: 'count',
    label: 'Drafts decided',
    daily: true,
    of: (a) => (a.drafts ? a.accepted + a.drafts.discarded + a.drafts.withdrawn : undefined),
  },
  agent_posts: {
    kind: 'count', label: 'Agent posts', daily: true, of: (a) => a.drafts?.posts,
  },
  replies: {
    kind: 'count', label: 'Replies', daily: true, past: 'replies', of: (a) => a.replies,
  },
  threads: {
    kind: 'units', label: 'Threads with a message', past: 'units', of: (a) => a.actions?.threads,
  },
  knowledge: {
    kind: 'count', label: 'Knowledge commits', past: 'knowledge', of: (a) => a.actions?.knowledge?.count,
  },
  resolutions: {
    kind: 'count', label: 'Threads resolved', past: 'resolutions', of: (a) => a.actions?.resolutions?.count,
  },
  followups: {
    kind: 'count', label: 'Follow-ups', past: 'followups', of: (a) => a.actions?.followups?.count,
  },
  open_threads: {
    kind: 'count', label: 'Threads open', of: (a) => a.actions?.state?.open,
  },
  waiting_threads: {
    kind: 'count', label: 'Threads waiting on us', of: (a) => a.actions?.state?.waiting,
  },
  counted_threads: {
    kind: 'units', label: 'Threads counted', of: (a) => a.actions?.state?.threads,
  },
  turns: {
    kind: 'count', label: 'Turns taken', past: 'turns', of: (a) => a.turns?.turns,
  },
  turns_passed: {
    kind: 'count', label: 'Turns let pass', of: (a) => a.turns?.passed,
  },
  draft_change: {
    kind: 'measure', label: 'Text changed in sent drafts', daily: true, of: (a) => a.drafts?.changed,
  },
  agent_actions: {
    kind: 'count',
    label: 'Agent actions',
    of: (a) => (a.actions ? (a.actions.knowledge?.count || 0) + (a.actions.resolutions?.count || 0)
      + (a.actions.followups?.count || 0) : undefined),
  },
  // What became of the arm's threads (src/experimentoutcomes.js), each over those old enough.
  customer_threads: {
    kind: 'units', label: 'Threads the customer wrote in', of: (a) => a.outcomes?.customer_threads,
  },
  answer_threads: {
    kind: 'units', label: 'Threads a day old', horizon: 1, of: (a) => a.outcomes?.answer_threads,
  },
  answered: {
    kind: 'count', label: 'Answered within a day', horizon: 1, of: (a) => a.outcomes?.answered,
  },
  resolve_threads: {
    kind: 'units', label: 'Threads a week old', horizon: 7, of: (a) => a.outcomes?.resolve_threads,
  },
  resolved: {
    kind: 'count', label: 'Resolved within a week', horizon: 7, of: (a) => a.outcomes?.resolved,
  },
  engage_threads: {
    kind: 'units', label: 'Threads two days old', horizon: 2, of: (a) => a.outcomes?.engage_threads,
  },
  engaged: {
    kind: 'count', label: 'Threads someone engaged the agent in', horizon: 2, of: (a) => a.outcomes?.engaged,
  },
  engaged_replied: {
    kind: 'count', label: 'Engaged, then answered the customer', horizon: 2, of: (a) => a.outcomes?.engaged_replied,
  },
  // How opspile got the arm's cases moving (src/impact.js `armImpact`, the Impact view's): from
  // Adobe's first reply, each case followed for up to FOLLOW_DAYS, resolved or not. A pace is a
  // count over its case-days at risk. Nothing after the window's end and FOLLOW_DAYS counts
  // (src/impact.js `armImpact`), so every one of them, the cases counted too (a first reply may
  // come late), says it is final then.
  ...impactFacts({
    answered: ['units', 'Cases answered by Adobe', IMPACT_HORIZON],
    worked: ['count', 'Cases whose first reply was worked with opspile', IMPACT_HORIZON],
    engaged: ['count', 'Cases worked with opspile at any time', IMPACT_HORIZON],
    engaged_days: ['measure', 'Case-days worked with opspile after the first reply', IMPACT_HORIZON],
    followed: ['units', 'Cases followed from the first reply', IMPACT_HORIZON],
    resolved: ['count', 'Cases resolved after the first reply', IMPACT_HORIZON],
    followed_days: ['measure', 'Case-days open after the first reply', IMPACT_HORIZON],
    week_cases: ['units', 'Cases a week past the first reply', IMPACT_HORIZON],
    resolved_week: ['count', 'Resolved within a week of the first reply', IMPACT_HORIZON],
    escalated: ['units', 'Cases high or critical at the first reply', IMPACT_HORIZON],
    calmed: ['count', 'Cases high or critical at the first reply, calmed or resolved', IMPACT_HORIZON],
    escalated_days: ['measure', 'Case-days escalated', IMPACT_HORIZON],
    escalated_any: ['units', 'Cases ever high or critical', IMPACT_HORIZON],
    calmed_any: ['count', 'Cases calmed or resolved after first high or critical', IMPACT_HORIZON],
    escalated_any_days: ['measure', 'Case-days escalated, from first high or critical', IMPACT_HORIZON],
    waiting: ['units', 'Cases waiting for a first reply', IMPACT_HORIZON],
    replied: ['count', 'Cases given a first reply', IMPACT_HORIZON],
    waiting_days: ['measure', 'Case-days waiting for a first reply', IMPACT_HORIZON],
  }),
};

/**
 * A metric's level (docs/ARCHITECTURE.md, "The hierarchy of metrics"), from what an experiment
 * wants to what tells how it gets there: `outcome` (what became of the threads: the one to decide
 * by where the experiment is large enough), `value` (what the agent's work came to: its drafts),
 * `leading` (what moves first and often: engagement, the agents' actions, cost per turn), and
 * `guardrail` (clear-cut, and it vetoes).
 */
export const LEVELS = ['outcome', 'value', 'leading', 'guardrail'];

/** The days after a moment a metric's facts wait for (`horizon`): the longest of its two. */
export const horizonOf = (def) => Math.max(
  FACTS[def.num]?.horizon || 0,
  FACTS[def.den]?.horizon || 0,
);

export const TYPES = ['ratio', 'proportion'];
export const BETTER = ['lower', 'higher'];
export const FORMATS = ['usd', 'pct', 'number'];
/** A metric's id: a few words with underscores. */
export const METRIC_ID = /^[a-z][a-z0-9_]{1,47}$/;

/**
 * A metric's definition as stored, checked: `{ id, label, description, num, den, type, better,
 * format, scale, level }` and `retired` where it is, or `{ error }` saying what is wrong with it.
 */
export function checkMetric(input) {
  const m = input || {};
  const id = String(m.id || '').trim();
  const label = String(m.label || '').trim().slice(0, 80);
  if (!METRIC_ID.test(id)) {
    return { error: 'id: lowercase letters, digits and underscores, starting with a letter' };
  }
  if (!label) {
    return { error: 'label: say what it is' };
  }
  if (!FACTS[m.num] || !FACTS[m.den]) {
    return { error: `num and den: one of ${Object.keys(FACTS).join(', ')}` };
  }
  const type = TYPES.includes(m.type) ? m.type : 'ratio';
  if (type === 'proportion' && FACTS[m.num].kind !== 'count') {
    return { error: 'a proportion counts a part of its denominator: its num must be a count' };
  }
  const scale = m.scale === undefined || m.scale === null || m.scale === '' ? 1 : Number(m.scale);
  if (!(scale > 0) || !Number.isFinite(scale)) {
    return { error: 'scale: a positive number' };
  }
  return {
    id,
    label,
    description: String(m.description || '').trim().slice(0, 500),
    num: m.num,
    den: m.den,
    type,
    better: BETTER.includes(m.better) ? m.better : 'lower',
    format: FORMATS.includes(m.format) ? m.format : 'number',
    scale,
    level: LEVELS.includes(m.level) ? m.level : 'leading',
    // Retired (src/metricreview.js): kept for the plans that name it, offered to no new one.
    ...(m.retired === true || m.retired === 'true' ? { retired: true } : {}),
  };
}

/** An arm's facts (`experimentsOf`'s arm): `{ [fact]: number }`, those it has. */
export function armFacts(arm) {
  return Object.fromEntries(Object.entries(FACTS)
    .map(([k, f]) => [k, f.of(arm)])
    .filter(([, v]) => Number.isFinite(v)));
}

/** Whether every fact `def` reads is counted per day. */
export const isDaily = (def) => Boolean(FACTS[def.num]?.daily && FACTS[def.den]?.daily);

/**
 * A metric of `facts` (`armFacts`): `{ value, v }`, `v` the variance of the value's log from the
 * counts in it (null where none of it is a count, Infinity where a count is 0); null where the
 * facts are missing or the denominator is 0.
 */
export function metricValue(def, facts) {
  const num = facts?.[def.num];
  const den = facts?.[def.den];
  if (!Number.isFinite(num) || !Number.isFinite(den) || !(den > 0)) {
    return null;
  }
  const value = (num / den) * (def.scale || 1);
  const counted = (k, n) => (FACTS[k].kind === 'count' ? 1 / n : 0);
  let v;
  if (def.type === 'proportion') {
    v = num > 0 ? 1 / num - 1 / den : Infinity;
  } else if (FACTS[def.num].kind !== 'count' && FACTS[def.den].kind !== 'count') {
    v = null;
  } else {
    v = (num > 0 ? counted(def.num, num) : Infinity) + counted(def.den, den);
  }
  return { value, v: v === 0 ? null : v };
}

/**
 * An arm's metric (`metricValue`) against the baseline's: `{ change, lo, hi }`, its 95% interval
 * from both arms' counts; `lo` and `hi` null without one. Null where either has no value.
 */
export function versus(arm, base) {
  if (!arm || !base || !(base.value > 0) || !(arm.value >= 0)) {
    return null;
  }
  if (arm.value === 0) {
    return { change: -1, lo: null, hi: null };
  }
  const l = Math.log(arm.value / base.value);
  const v = arm.v === null || base.v === null ? null : arm.v + base.v;
  const half = v === null || !Number.isFinite(v) ? null : Z * Math.sqrt(v);
  return {
    change: Math.exp(l) - 1,
    lo: half === null ? null : Math.exp(l - half) - 1,
    hi: half === null ? null : Math.exp(l + half) - 1,
  };
}

/**
 * What a change says, for a metric that is better `lower` or `higher`: `better` or `worse` where
 * its interval leaves out no change, else `unclear`; `none` without an interval.
 */
export function verdictOf(c, better = 'lower') {
  if (!c || c.lo === null || c.hi === null) {
    return 'none';
  }
  if (c.hi >= 0 && c.lo <= 0) {
    return 'unclear';
  }
  const down = c.hi < 0;
  return down === (better !== 'higher') ? 'better' : 'worse';
}

/**
 * Whether a guardrail held: `{ margin }` the most the metric may get worse by (0.2: by 20%), as
 * the interval's far end in the bad direction says: `held` where even that end is within it,
 * `breached` where the near end is past it, else `unclear`; `none` without an interval.
 */
export function guardOf(c, better, margin) {
  if (!c || c.lo === null || c.hi === null || !(margin >= 0)) {
    return 'none';
  }
  const worst = better === 'higher' ? -c.lo : c.hi;
  const least = better === 'higher' ? -c.hi : c.lo;
  if (least > margin) {
    return 'breached';
  }
  return worst <= margin ? 'held' : 'unclear';
}

// ---- the units' own numbers: the comparison with the past ------------------------------------

/**
 * A unit's count `k` (FACTS' `past`) in period `w` (0 the past, 1 the window) of a vector as
 * src/cogs/report.js `pastUnits` gives it (`pos`, a count's index): `units` is one.
 */
const countOf = (u, k, w, pos) => (k === 'units' ? 1 : u[pos(k, w)] || 0);

/** Whether `def` can be read from the units' rows: both its facts are in them. */
export const isPast = (def) => Boolean(FACTS[def.num]?.past && FACTS[def.den]?.past);

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/**
 * The CUPED estimate of a ratio of sums per arm, `Y` over `N` (a unit's numerator and denominator
 * in the window), adjusted for each unit's own `X` over `M` in the past (Deng et al., 2013, with
 * the delta method for a ratio): each unit's linearized window value `e` (its `Y` less the arm's
 * ratio times its `N`, over the arm's mean `N`) and its past's `z` (the same of `X` and `M`, with
 * the ratio of all units together, so that it is the same function for both arms) give the slope
 * θ (their covariance over the variance of `z`, within the arms); each arm's ratio moves by θ
 * times how far its mean `z` is from all units' (which the split makes zero but for chance), and
 * its variance is that of `e − θz`. `t` and `c` are the arms' units, each `{ y, n, x, m }`.
 * `{ change, lo, hi, reduction }`: the change of `t` over `c`, its 95% interval, and how much the
 * adjustment narrowed the variance (`reduction`, 0 to 1). Null where an arm lacks its ratio.
 */
export function cuped(t, c) {
  const all = [...t, ...c];
  const sum = (us, k) => us.reduce((a, u) => a + u[k], 0);
  if (t.length < 2 || c.length < 2 || !(sum(t, 'n') > 0) || !(sum(c, 'n') > 0)) {
    return null;
  }
  const pastN = sum(all, 'm');
  const pastX = sum(all, 'x');
  const rPast = pastN > 0 ? pastX / pastN : 0;
  const mBar = pastN > 0 ? pastN / all.length : 1;
  const z = (u) => (pastN > 0 ? (u.x - rPast * u.m) / mBar : u.x);
  const arm = (us) => {
    const r = sum(us, 'y') / sum(us, 'n');
    const nBar = sum(us, 'n') / us.length;
    return {
      r, nBar, e: us.map((u) => (u.y - r * u.n) / nBar), z: us.map(z),
    };
  };
  const at = arm(t);
  const ac = arm(c);
  const zAll = mean([...at.z, ...ac.z]);
  let sxy = 0;
  let sxx = 0;
  for (const a of [at, ac]) {
    const ze = mean(a.z);
    for (let i = 0; i < a.z.length; i += 1) {
      sxy += (a.z[i] - ze) * a.e[i];
      sxx += (a.z[i] - ze) ** 2;
    }
  }
  const theta = sxx > 0 ? sxy / sxx : 0;
  const variance = (xs) => {
    const m = mean(xs);
    return xs.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, xs.length - 1);
  };
  const adjust = (a) => {
    const shift = theta * (mean(a.z) - zAll);
    const resid = a.e.map((e, i) => e - theta * a.z[i]);
    return {
      r: a.r - shift,
      // The variance of the ratio, by the delta method: of the linearized values over n.
      v: variance(resid) / a.e.length,
      raw: variance(a.e) / a.e.length,
    };
  };
  const xt = adjust(at);
  const xc = adjust(ac);
  if (!(xt.r > 0) || !(xc.r > 0)) {
    return null;
  }
  const l = Math.log(xt.r / xc.r);
  const v = xt.v / xt.r ** 2 + xc.v / xc.r ** 2;
  const raw = at.r > 0 ? xt.raw / at.r ** 2 + xc.raw / ac.r ** 2 : null;
  const half = Z * Math.sqrt(v);
  return {
    change: Math.exp(l) - 1,
    lo: Math.exp(l - half) - 1,
    hi: Math.exp(l + half) - 1,
    reduction: raw > 0 ? Math.max(0, 1 - v / raw) : null,
  };
}

/**
 * The plain comparison of two arms' units, in one period, each unit a cluster (the delta method):
 * the ratio of sums `y` over `n` of `t` over `c`'s. `{ change, lo, hi }`, or null.
 */
export function clustered(t, c) {
  const one = (us) => {
    const Y = us.reduce((a, u) => a + u.y, 0);
    const N = us.reduce((a, u) => a + u.n, 0);
    if (us.length < 2 || !(N > 0) || !(Y > 0)) {
      return null;
    }
    const r = Y / N;
    const e = us.map((u) => (u.y - r * u.n) / (N / us.length));
    const m = mean(e);
    const v = e.reduce((s, x) => s + (x - m) ** 2, 0) / (us.length - 1) / us.length;
    return { r, v: v / r ** 2 };
  };
  const a = one(t);
  const b = one(c);
  if (!a || !b) {
    return null;
  }
  const l = Math.log(a.r / b.r);
  const half = Z * Math.sqrt(a.v + b.v);
  return { change: Math.exp(l) - 1, lo: Math.exp(l - half) - 1, hi: Math.exp(l + half) - 1 };
}

/**
 * What a metric (`def`, `isPast`) says from the units' own numbers (`units`: `{ [arm]: vectors }`,
 * src/cogs/report.js `pastUnits`, `pos` their counts' index) of the arm `other` against `base`:
 * - `before`: the arms in the days before the window, when the experiment did nothing yet: a
 *   change there is how unlike the split made them (by chance, or a few large units);
 * - `within`: the window alone, each unit a cluster: what the experiment did, as uncertain as the
 *   units make it;
 * - `adjusted`: the same, CUPED for each unit's own past: the estimate to judge by;
 * and `persist`, the share of the window's units that were there before (a thread that began in
 * the window has no past, and adjusts nothing). Null where an arm has no units.
 */
export function pastEstimates(def, units, pos, base, other) {
  const t = units?.[other];
  const c = units?.[base];
  if (!isPast(def) || !t?.length || !c?.length) {
    return null;
  }
  const num = FACTS[def.num].past;
  const den = FACTS[def.den].past;
  const of = (us, w) => us.map((u) => ({ y: countOf(u, num, w, pos), n: countOf(u, den, w, pos) }));
  const has = (u, w) => countOf(u, den, w, pos) > 0 || countOf(u, num, w, pos) > 0;
  const inWindow = (us) => us.filter((u) => has(u, 1));
  const hadPast = (u) => has(u, 0);
  // The units of each period: for a mean (per unit) every unit of the arm, as both periods' are
  // the same split; for a ratio of counts those with any of it.
  const both = (us) => us.map((u) => ({
    y: countOf(u, num, 1, pos),
    n: countOf(u, den, 1, pos),
    x: countOf(u, num, 0, pos),
    m: countOf(u, den, 0, pos),
  }));
  const windowed = [...inWindow(t), ...inWindow(c)];
  return {
    before: clustered(of(t, 0), of(c, 0)),
    within: clustered(of(t, 1), of(c, 1)),
    adjusted: cuped(both(t), both(c)),
    persist: windowed.length ? windowed.filter(hadPast).length / windowed.length : null,
  };
}
