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

// A model comparison is executable only on explicit registration, never inferred from a title,
// labels or metrics. Version 1 fixes the entire routing decision. Later versions can amend how
// it is judged, but cannot silently move the window or change the model a thread is pinned to.
import {
  candidateModels, compatibleModel, modelProblem, testModel,
} from './agent/model.js';
import { MODEL } from './experiments.js';
import { json } from './http.js';

/** How many models one comparison may set against the deployed one. */
export const MAX_CANDIDATES = 2;

/**
 * A comparison's candidates, each an arm: `{ id, model, prices? }`. The first is `candidate`, the
 * next `candidate-2`. A plan of when there was only one names it `candidate`, its prices beside it.
 */
export const candidatesOf = ({ candidates, candidate, prices }) => (Array.isArray(candidates)
  ? candidates : [{ model: candidate, prices }])
  .map((c, i) => ({ id: i ? `candidate-${i + 1}` : 'candidate', model: c?.model, prices: c?.prices }));

/** The prices given for a profile the catalog does not list, all four, or null. */
function pricesOf(given) {
  const cost = {};
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
    const value = given?.[key];
    const rate = Number(value);
    if (!['string', 'number'].includes(typeof value) || !String(value).trim()
      || !(rate >= 0 && rate <= 10000) || (!rate && !key.startsWith('cache'))) {
      return null;
    }
    cost[key] = rate;
  }
  return cost;
}

/** The part of a new plan the server decides, or an error. */
export function comparison(env, input, now) {
  const { control } = input.modelTest;
  const wanted = candidatesOf(input.modelTest);
  if (control !== env.AGENT_MODEL || !wanted.length
    || !wanted.every((c) => compatibleModel(control, c.model))) {
    return { error: 'Choose a different Claude or GPT profile in the deployed model’s geography.' };
  }
  if (wanted.length > MAX_CANDIDATES || new Set(wanted.map((c) => c.model)).size < wanted.length) {
    return { error: `Choose up to ${MAX_CANDIDATES} candidates, each a different profile.` };
  }
  const from = Date.parse(input.from);
  const until = Date.parse(input.until);
  if (!(from > now && from >= Date.parse(MODEL.released) && until > from
    && until - from <= 28 * 86400000)) {
    return { error: 'Choose a future window of up to 28 days, after the previous model test.' };
  }
  const listed = candidateModels(control);
  const candidates = wanted.map(({ model, prices }) => (listed.includes(model)
    ? { model } : { model, prices: pricesOf(prices) }));
  if (candidates.some((c) => c.prices === null)) {
    return { error: 'For an unlisted profile enter all four prices in USD per million tokens.' };
  }
  return {
    modelTest: { control, candidates },
    unit: 'thread',
    baseline: 'control',
    arms: [{ id: 'control', label: control },
      ...wanted.map((c) => ({ id: c.id, label: c.model }))],
  };
}

/**
 * Whether this account may use the profile `body.model`, the deployed one or one that could be
 * compared with it: asked once from here, where the Bedrock key is (`testModel`).
 */
export async function tryModel(env, body) {
  const id = body?.model;
  const problem = modelProblem(env);
  if (problem) {
    return json({ error: `Agents are off: ${problem}.` }, 503);
  }
  if (id !== env.AGENT_MODEL && !compatibleModel(env.AGENT_MODEL, id)) {
    return json({ error: 'Choose a Claude or GPT profile in the deployed model’s geography.' }, 400);
  }
  return json(await testModel(env, id));
}

/** As src/experiments.js describes a pinned experiment, released at the end of its window. */
export function modelRun(id, plan) {
  const { modelTest, from, until } = plan;
  const candidates = new Map(candidatesOf(modelTest).map((c) => [c.id, c]));
  return {
    id,
    title: plan.title,
    from,
    until,
    released: until,
    pinned: true,
    mixed: true,
    measure: 'replies',
    default: plan.baseline,
    arms: plan.arms.map((a) => ({
      ...a,
      model: candidates.get(a.id)?.model || modelTest.control,
      prices: candidates.get(a.id)?.prices,
    })),
    applies: (env) => env.AGENT_MODEL === modelTest.control,
    modelTest,
  };
}

// Only the first version schedules work. Half-open windows may touch but never intersect. The
// guard is in the same D1 statement as the insert: even two different ids can race for a slot.
const RUNS = 'version = 1 AND json_type(plan, \'$.modelTest\') = \'object\'';

export async function schedule(env, values, { from, until }) {
  const r = await env.DB.prepare(`INSERT INTO experiment_plans (experiment, version, plan, why, at, by)
    SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM experiment_plans
      WHERE ${RUNS} AND json_extract(plan, '$.from') < ? AND json_extract(plan, '$.until') > ?)`)
    .bind(...values, until, from).run();
  return r.meta.changes > 0;
}

/** Once, on the first open of a thread. A failed read must not become a durable 'no arm'. */
export async function currentRun(env, now) {
  const at = new Date(now).toISOString();
  const row = await env.DB.prepare(`SELECT experiment, plan FROM experiment_plans WHERE ${RUNS}
    AND json_extract(plan, '$.from') <= ? AND json_extract(plan, '$.until') > ?`).bind(at, at).first();
  return row ? modelRun(row.experiment, JSON.parse(row.plan)) : null;
}

/** Routing definitions only, for the costs page. */
export async function modelRuns(env) {
  const { results } = await env.DB.prepare(`SELECT experiment, plan FROM experiment_plans WHERE ${RUNS}`).all();
  return results.map((r) => modelRun(r.experiment, JSON.parse(r.plan)));
}
