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

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { experimentsReport } from '../src/cogs/experiments.js';
import { savePlan } from '../src/experimentplans.js';
import { modelRuns } from '../src/modelruns.js';
import { d1 } from './d1.js';

const control = 'us.anthropic.claude-opus-5-5';
const candidate = 'us.openai.gpt-6.3-astra';
const from = '2026-12-15T00:00:00.000Z';
const until = '2027-01-12T00:00:00.000Z';
const switched = '2026-12-23T00:00:00.000Z';
const me = { id: 1, teams: [{ slug: 'admin' }] };
const plan = {
  title: 'Compare models',
  from,
  until,
  unit: 'thread',
  baseline: 'control',
  primary: 'cost_per_reply',
  arms: [{ id: 'control', label: control }, { id: 'candidate', label: candidate }],
  modelTest: { control, candidate },
};

/** A comparison scheduled before there were lineups, and the first lineup, where `at` says. */
function setup(at = null, modelTest = plan.modelTest) {
  const DB = d1();
  DB.sqlite.prepare(`INSERT INTO experiment_plans (experiment, version, plan, why, at, by)
    VALUES ('astra-63', 1, ?, NULL, '2026-12-14T00:00:00.000Z', NULL)`).run(JSON.stringify({ ...plan, modelTest }));
  if (at) {
    DB.sqlite.prepare('INSERT INTO model_lineups (version, at, base, models) VALUES (1, ?, ?, ?)')
      .run(at, control, JSON.stringify([{ arm: 'opus-5-5', model: control }]));
  }
  return { DB, AGENT_MODEL: control };
}

describe('model comparisons from before the lineups', () => {
  it('are runs still, over with the first lineup', async () => {
    const run = async (...args) => (await modelRuns(setup(...args)))[0];
    assert.equal((await run()).until, until);
    const ended = await run(switched);
    assert.deepEqual([ended.until, ended.released], [switched, switched]);
    assert.deepEqual(ended.arms.map((a) => a.model), [control, candidate]);
    // One that a lineup came before never ran.
    assert.equal(await run(from), undefined);
    const sonnet = 'us.anthropic.claude-sonnet-5-6';
    const two = await run(null, { control, candidates: [{ model: candidate }, { model: sonnet }] });
    assert.equal(two.arms[1].model, candidate);
  });

  it('are ended on the Experiments page, and only their plan is amended', async () => {
    const env = setup(switched);
    const now = Date.parse(switched) + 1000;
    const url = new URL('https://example.org/api/admin/cogs/experiments');
    const report = await experimentsReport(env, url, { now });
    const x = report.experiments.find((e) => e.id === 'astra-63');
    assert.deepEqual([x.status, x.until], ['ended', switched]);
    const amended = {
      ...plan, until: '2027-03-01', modelTest: null, hypothesis: 'Updated',
    };
    const res = await savePlan(env, me, {
      experiment: 'astra-63', version: 1, why: 'A better hypothesis', plan: amended,
    }, now);
    assert.equal(res.status, 200);
    const kept = JSON.parse(env.DB.sqlite.prepare('SELECT plan FROM experiment_plans WHERE version = 2 AND experiment = \'astra-63\'').get().plan);
    assert.deepEqual([kept.until, kept.modelTest, kept.hypothesis], [until, plan.modelTest, 'Updated']);
  });

  it('are scheduled no more: the models are set on the Models page', async () => {
    const res = await savePlan(setup(), me, { experiment: 'another', plan }, Date.parse(from) - 1);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /Models page/);
  });
});
