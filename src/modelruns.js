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
import { candidateModels, compatibleModel } from './agent/model.js';
import { MODEL } from './experiments.js';

/** The part of a new plan the server decides, or an error. */
export function comparison(env, input, now) {
  const { control, candidate, prices } = input.modelTest;
  if (control !== env.AGENT_MODEL || !compatibleModel(control, candidate)) {
    return { error: 'Choose a different Claude or GPT profile in the deployed model’s geography.' };
  }
  const from = Date.parse(input.from);
  const until = Date.parse(input.until);
  if (!(from > now && from >= Date.parse(MODEL.released) && until > from
    && until - from <= 28 * 86400000)) {
    return { error: 'Choose a future window of up to 28 days, after the previous model test.' };
  }
  const modelTest = { control, candidate };
  if (!candidateModels(control).includes(candidate)) {
    const cost = {};
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
      const value = prices?.[key];
      const rate = Number(value);
      if (!['string', 'number'].includes(typeof value) || !String(value).trim()
        || !(rate >= 0 && rate <= 10000) || (!rate && !key.startsWith('cache'))) {
        return { error: 'For an unlisted profile enter all four prices in USD per million tokens.' };
      }
      cost[key] = rate;
    }
    modelTest.prices = cost;
  }
  return {
    modelTest,
    unit: 'thread',
    baseline: 'control',
    arms: [{ id: 'control', label: control }, { id: 'candidate', label: candidate }],
  };
}

/** As src/experiments.js describes a pinned experiment, released at the end of its window. */
export function modelRun(id, plan) {
  const { modelTest, from, until } = plan;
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
    arms: plan.arms.map((a) => ({ ...a, model: modelTest[a.id] })),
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
