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
 * The runs of the agents' models, as src/experiments.js describes a pinned experiment: the
 * lineups' phases (src/lineups.js), and the comparisons scheduled before there were lineups, whose
 * plans (`modelTest`, src/experimentplans.js) are still read. The first lineup ended them.
 */

import { lineupRuns, readLineups } from './lineups.js';

/**
 * A scheduled comparison's candidates, each an arm: `{ id, model }`. The first is `candidate`, the
 * next `candidate-2`. A plan of when there was only one names it `candidate`.
 */
const candidatesOf = ({ candidates, candidate }) => (Array.isArray(candidates)
  ? candidates : [{ model: candidate }])
  .map((c, i) => ({ id: i ? `candidate-${i + 1}` : 'candidate', model: c?.model }));

/** A scheduled comparison (`plan`) as a run, over by `ended`, the first lineup's start, if any. */
export function modelRun(id, plan, ended = null) {
  const { modelTest, from } = plan;
  const until = ended && ended < plan.until ? ended : plan.until;
  const candidates = new Map(candidatesOf(modelTest).map((c) => [c.id, c.model]));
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
    arms: plan.arms.map((a) => ({ ...a, model: candidates.get(a.id) || modelTest.control })),
    modelTest,
  };
}

/** Every run, the scheduled comparisons' first; `lineups` where they were read already. */
export async function modelRuns(env, lineups = null) {
  const [{ results }, versions] = await Promise.all([
    env.DB.prepare(`SELECT experiment, plan FROM experiment_plans
      WHERE version = 1 AND json_type(plan, '$.modelTest') = 'object'`).all(),
    lineups || readLineups(env),
  ]);
  const ended = versions[0]?.at || null;
  return [
    ...results.map((r) => modelRun(r.experiment, JSON.parse(r.plan), ended))
      .filter((x) => x.from < x.until),
    ...lineupRuns(versions),
  ];
}
