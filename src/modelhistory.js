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
 * The agents' models against each other, over every phase they ran in (docs/ARCHITECTURE.md,
 * "Comparing models over time"): the lineups' (src/lineups.js), the comparisons scheduled before
 * them, and the first one, Opus or Sonnet 5.5.
 *
 * Only what ran at the same time is compared: what a reply costs changes with the threads, the
 * prompts and the tools of the time, so a model's March is never set against another's June. In a
 * phase a metric's log is what the phase does to it plus what the model does; the phases'
 * part drops out, and the models' are fitted to all of them at once by weighted least squares
 * (`network`). Two models that ran side by side are compared by that; two that never did, through
 * the models both ran beside, with the wider interval that costs; two that nothing links, not.
 * Which model was the base does not matter to it, so a change of the base is only another phase.
 */

import { armRows, experimentDrafts, experimentsOf } from './cogs/report.js';
import { ACTIONS } from './agentactions.js';
import { readRegister } from './experimentplans.js';
import { armFacts, metricValue, verdictOf } from './experimentmetrics.js';
import { MODEL, tagsOf } from './experiments.js';
import {
  candidateModels, modelKey, modelName, modelProblem,
} from './agent/model.js';
import { currentLineup, MAX_MODELS, readLineups } from './lineups.js';
import { modelRuns } from './modelruns.js';

/** z at 97.5%: the intervals are 95%, both sided. */
const Z = 1.959964;

/** What the models are compared by, of the metrics' catalog: cost, use, mistakes, learning. */
export const METRICS = ['cost_per_reply', 'acceptance', 'tool_error_rate', 'knowledge_per_thread'];

/** The most of an arm's cost that may be another model's (the fallback's), to count as its own. */
const MAX_FALLBACK = 0.1;

/** The first model experiment as a run: its arms named no profile for the deployed one. */
const firstRun = () => ({
  ...MODEL,
  arms: MODEL.arms.map((a) => ({ ...a, model: `us.anthropic.${a.model || 'claude-opus-5-5'}` })),
});

/** The inverse of the symmetric positive definite matrix `m` (Gauss-Jordan). */
function inverse(m) {
  const n = m.length;
  const a = m.map((row, i) => [...row, ...row.map((_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c += 1) {
    let p = c;
    for (let r = c + 1; r < n; r += 1) {
      if (Math.abs(a[r][c]) > Math.abs(a[p][c])) {
        p = r;
      }
    }
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c];
    a[c] = a[c].map((v) => v / d);
    for (let r = 0; r < n; r += 1) {
      if (r !== c && a[r][c]) {
        const f = a[r][c];
        a[r] = a[r].map((v, k) => v - f * a[c][k]);
      }
    }
  }
  return a.map((row) => row.slice(n));
}

/**
 * The models' effects on a metric's log from what each came to in each phase: `rows`
 * `{ run, model, y, v }`, `v` the variance of `y`. Returns `(model, against) => { change, lo, hi,
 * direct }`, `direct` the phases both ran in (0: through others), or null where nothing links the
 * two. Where the phases disagree by more than their intervals allow, every interval widens by as
 * much (Birge's ratio), never narrows.
 */
export function network(rows) {
  const runs = [...Map.groupBy(rows.filter((r) => Number.isFinite(r.y) && r.v > 0
    && Number.isFinite(r.v)), (r) => r.run).values()].filter((g) => g.length > 1);
  // Which models are linked: those of a phase, and through one of them those of another.
  const group = new Map();
  for (const g of runs) {
    const joined = new Set(g.map((r) => group.get(r.model)).filter(Boolean));
    const all = new Set([...g.map((r) => r.model), ...[...joined].flatMap((s) => [...s])]);
    for (const m of all) {
      group.set(m, all);
    }
  }
  const fits = new Map();
  for (const linked of new Set(group.values())) {
    const models = [...linked];
    const at = (m) => models.indexOf(m) - 1;
    const n = models.length - 1;
    // The normal equations with each phase's own level taken out, the first model at 0.
    const L = Array.from({ length: n }, () => Array(n).fill(0));
    const b = Array(n).fill(0);
    const mine = runs.filter((g) => linked.has(g[0].model)).map((g) => {
      const total = g.reduce((s, r) => s + 1 / r.v, 0);
      const mean = g.reduce((s, r) => s + r.y / r.v, 0) / total;
      return { g, total, mean };
    });
    for (const { g, total, mean } of mine) {
      for (const p of g.filter((r) => at(r.model) >= 0)) {
        b[at(p.model)] += (p.y - mean) / p.v;
        L[at(p.model)][at(p.model)] += 1 / p.v;
        for (const q of g.filter((r) => at(r.model) >= 0)) {
          L[at(p.model)][at(q.model)] -= 1 / p.v / q.v / total;
        }
      }
    }
    const C = inverse(L);
    const beta = C.map((row) => row.reduce((s, c, k) => s + c * b[k], 0));
    const effect = (m) => (at(m) < 0 ? 0 : beta[at(m)]);
    const cov = (p, q) => (at(p) < 0 || at(q) < 0 ? 0 : C[at(p)][at(q)]);
    // How far the phases are from the fit, against how far their intervals let them be.
    let off = 0;
    let free = -n;
    for (const { g, total, mean } of mine) {
      const level = mean - g.reduce((s, r) => s + effect(r.model) / r.v, 0) / total;
      off += g.reduce((s, r) => s + (r.y - level - effect(r.model)) ** 2 / r.v, 0);
      free += g.length - 1;
    }
    const spread = free > 0 ? Math.max(1, off / free) : 1;
    models.forEach((m) => fits.set(m, {
      linked, effect, cov, spread,
    }));
  }
  return (model, against) => {
    const fit = fits.get(model);
    if (model === against || !fit?.linked.has(against)) {
      return null;
    }
    const l = fit.effect(model) - fit.effect(against);
    const half = Z * Math.sqrt(fit.spread * (fit.cov(model, model) + fit.cov(against, against)
      - 2 * fit.cov(model, against)));
    const ran = (m) => (g) => g.some((r) => r.model === m);
    return {
      change: Math.exp(l) - 1,
      lo: Math.exp(l - half) - 1,
      hi: Math.exp(l + half) - 1,
      direct: runs.filter(ran(model)).filter(ran(against)).length,
    };
  };
}

/**
 * The threads pinned to each arm of `runs`, and their agents' commits to the knowledge bases in
 * its phase: `{ [run]: { [arm]: { threads, commits } } }`, `commits` null for a phase that began
 * before they were recorded.
 */
async function pinnedWork(env, runs) {
  const [first, { results }] = await Promise.all([
    env.DB.prepare('SELECT MIN(at) AS at FROM agent_actions').first('at'),
    env.DB.prepare(`SELECT a.experiment AS run, a.arm, COUNT(DISTINCT a.name) AS threads,
        COUNT(k.id) AS commits
      FROM json_each(?) r JOIN agent_arms a ON a.experiment = json_extract(r.value, '$.id')
        LEFT JOIN agent_actions k ON k.agent = a.name
          AND k.action IN (SELECT value FROM json_each(?))
          AND k.at >= json_extract(r.value, '$.from') AND k.at < json_extract(r.value, '$.until')
      GROUP BY a.experiment, a.arm`)
      .bind(
        JSON.stringify(runs.map((x) => ({
          id: x.id,
          from: new Date(x.from).toISOString(),
          until: new Date(x.until).toISOString(),
        }))),
        JSON.stringify(ACTIONS.knowledge),
      ).all(),
  ]);
  const out = {};
  for (const r of results || []) {
    const run = runs.find((x) => x.id === r.run);
    (out[r.run] ||= {})[r.arm] = {
      threads: r.threads,
      commits: first && Date.parse(first) <= Date.parse(run.from) ? r.commits : null,
    };
  }
  return out;
}

/** What `arm` of a run cost on other models than its own, as a share. */
function fallbackShare(arm, model) {
  const other = Object.entries(arm.models || {})
    .reduce((s, [id, usd]) => s + (modelKey(id) === modelKey(model) ? 0 : usd), 0);
  return arm.usd > 0 ? other / arm.usd : 0;
}

/**
 * The Models page's answer: the lineup in effect and what may join it; every phase, the latest
 * first, with what each model came to in it; and every model against every other
 * (`against[metric][reference][model]`, `network`).
 */
export async function modelsReport(env, { now = Date.now() } = {}) {
  const [lineup, lineups, register] = await Promise.all([
    currentLineup(env), readLineups(env), readRegister(env),
  ]);
  const runs = [firstRun(), ...await modelRuns(env, lineups)]
    .filter((x) => Date.parse(x.from) <= now);
  const ids = new Set(runs.map((x) => x.id));
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const span = { from: day(Math.min(...runs.map((x) => Date.parse(x.from)))), to: day(now) };
  const [rows, drafts, work] = await Promise.all([
    armRows(env, span.from, span.to)
      .then((rs) => rs.filter((r) => tagsOf(r.detail).some((t) => ids.has(t.experiment)))),
    experimentDrafts(env, span, undefined, runs),
    pinnedWork(env, runs),
  ]);
  const sums = new Map(experimentsOf(rows, drafts, {}, {}, {}, {}, runs).map((x) => [x.id, x]));
  const defs = METRICS.map((id) => register.metrics[id]).filter(Boolean);
  const phases = runs.map((x) => ({
    id: x.id,
    lineup: x.lineup || null,
    title: x.title,
    from: new Date(x.from).toISOString(),
    until: Date.parse(x.until) > now ? null : new Date(x.until).toISOString(),
    base: modelKey(x.arms.find((a) => a.id === x.default)?.model),
    why: lineups.find((l) => l.version === x.lineup)?.why || null,
    by: lineups.find((l) => l.version === x.lineup)?.by || null,
    arms: x.arms.map((a) => {
      const { threads = 0, commits = null } = work[x.id]?.[a.id] || {};
      const sum = sums.get(x.id)?.arms.find((s) => s.id === a.id);
      const facts = sum ? armFacts({
        ...sum,
        ...(commits === null ? {} : { actions: { threads, knowledge: { count: commits } } }),
      }) : {};
      const fallback = sum ? fallbackShare(sum, a.model) : 0;
      return {
        model: modelKey(a.model),
        threads,
        replies: sum?.replies || 0,
        usd: sum?.usd || 0,
        ...(fallback > 0 ? { fallback, counted: fallback <= MAX_FALLBACK } : {}),
        values: Object.fromEntries(defs.map((d) => [d.id, metricValue(d, facts)])),
      };
    }),
  }));
  const names = new Map([...runs.flatMap((x) => x.arms.map((a) => a.model)),
    ...lineup.models.map((m) => m.model), ...(lineup.base ? [lineup.base] : [])]
    .map((id) => [modelKey(id), modelName(id)]));
  const against = Object.fromEntries(defs.map((d) => {
    const compare = network(phases.flatMap((p) => p.arms.filter((a) => a.counted !== false)
      .map((a) => ({
        run: p.id, model: a.model, y: Math.log(a.values[d.id]?.value), v: a.values[d.id]?.v,
      }))));
    return [d.id, Object.fromEntries([...names.keys()].map((ref) => [ref,
      Object.fromEntries([...names.keys()].map((m) => [m, compare(m, ref)]).filter(([, c]) => c)
        .map(([m, c]) => [m, { ...c, verdict: verdictOf(c, d.better) }]))]))];
  }));
  const running = new Set(lineup.models.map((m) => modelKey(m.model)));
  const base = modelKey(lineup.base);
  return {
    now: new Date(now).toISOString(),
    problem: modelProblem(env),
    max: MAX_MODELS,
    fallback: modelName(env.AGENT_MODEL),
    lineup: {
      ...lineup,
      models: (lineup.models.length || !lineup.base ? lineup.models : [{ model: lineup.base }])
        .map((m) => ({ ...m, key: modelKey(m.model), name: modelName(m.model) })),
    },
    candidates: [env.AGENT_MODEL, ...candidateModels(env.AGENT_MODEL)].filter(Boolean)
      .map((id) => ({ model: id, name: modelName(id) })),
    metrics: defs.map((d) => ({
      id: d.id, label: d.label, description: d.description, better: d.better, format: d.format,
    })),
    models: [...names].map(([key, name]) => {
      const mine = phases.filter((p) => p.arms.some((a) => a.model === key));
      let role = running.has(key) ? 'split' : 'retired';
      if (key === base) {
        role = 'base';
      }
      return {
        key,
        name,
        role,
        phases: mine.length,
        first: mine.map((p) => p.from).sort()[0] || null,
        threads: mine.reduce((s, p) => s + p.arms.find((a) => a.model === key).threads, 0),
      };
    }),
    phases: phases.reverse(),
    against,
  };
}
