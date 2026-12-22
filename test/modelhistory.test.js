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
import { modelsReport, network } from '../src/modelhistory.js';
import { d1 } from './d1.js';

const near = (a, b, within = 1e-9) => assert.ok(Math.abs(a - b) < within, `${a} is not ${b}`);
/** A phase's rows: each model's value, and the variance of its log. */
const phase = (run, values, v = 0.01) => Object.entries(values)
  .map(([model, value]) => ({
    run, model, y: Math.log(value), v,
  }));

describe('the models against each other over the phases', () => {
  it('compares two models of one phase as their ratio, with both their variances', () => {
    const compare = network(phase('p1', { a: 2, b: 3 }));
    const c = compare('b', 'a');
    near(c.change, 0.5);
    near(Math.log((1 + c.hi) / 1.5), 1.959964 * Math.sqrt(0.02));
    near((1 + c.lo) * (1 + c.hi), 1.5 ** 2);
    assert.equal(c.direct, 1);
    near(compare('a', 'b').change, 1 / 1.5 - 1);
    assert.equal(compare('a', 'a'), null);
  });

  it('takes out what the time did: a dearer month changes no comparison', () => {
    // The base switches from a to b half way, and everything costs three times as much after it.
    const compare = network([...phase('p1', { a: 1, b: 2 }), ...phase('p2', { a: 3, b: 6, c: 1.5 })]);
    near(compare('b', 'a').change, 1);
    assert.equal(compare('b', 'a').direct, 2);
    near(compare('c', 'a').change, -0.5);
  });

  it('compares models that never met through the one both ran beside, less surely', () => {
    const compare = network([...phase('p1', { a: 1, b: 2 }), ...phase('p2', { b: 10, c: 5 })]);
    const c = compare('c', 'a');
    near(c.change, 0);
    assert.equal(c.direct, 0);
    near(Math.log(1 + c.hi), 1.959964 * Math.sqrt(0.04));
    const direct = compare('b', 'a');
    assert.ok(c.hi - c.lo > (direct.hi - direct.lo) / (1 + direct.change));
  });

  it('says nothing of models nothing links, nor of what was not counted', () => {
    const compare = network([
      ...phase('p1', { a: 1, b: 2 }), ...phase('p2', { c: 1, d: 2 }), ...phase('p3', { a: 5 }),
      {
        run: 'p1', model: 'e', y: Math.log(undefined), v: undefined,
      },
      {
        run: 'p1', model: 'f', y: -Infinity, v: Infinity,
      },
    ]);
    assert.equal(compare('c', 'a'), null);
    assert.equal(compare('e', 'a'), null);
    assert.equal(compare('f', 'a'), null);
    near(compare('d', 'c').change, 1);
  });

  it('widens the interval where the phases disagree, and never narrows it', () => {
    const width = (rows) => {
      const c = network(rows)('b', 'a');
      return Math.log((1 + c.hi) / (1 + c.lo));
    };
    const agree = width([...phase('p1', { a: 1, b: 2 }), ...phase('p2', { a: 1, b: 2 })]);
    const differ = width([...phase('p1', { a: 1, b: 1 }), ...phase('p2', { a: 1, b: 4 })]);
    near(agree, 2 * 1.959964 * Math.sqrt(0.01));
    assert.ok(differ > 3 * agree);
  });

  it('weighs a phase by how much it counted', () => {
    const compare = network([...phase('p1', { a: 1, b: 2 }, 0.001), ...phase('p2', { a: 1, b: 4 }, 0.1)]);
    assert.ok(compare('b', 'a').change < 1.1);
  });
});

describe('the Models page\'s answer', () => {
  const OPUS55 = 'us.anthropic.claude-opus-5-5';
  const OPUS56 = 'us.anthropic.claude-opus-5-6';
  const SONNET56 = 'us.anthropic.claude-sonnet-5-6';
  const ASTRA = 'us.openai.gpt-6.3-astra';
  const now = Date.parse('2027-01-10T00:00:00Z');

  /** Astra scheduled against Opus 5.5 as before the lineups, then two lineups. */
  function setup() {
    const DB = d1();
    const run = (sql, rows) => {
      const q = DB.sqlite.prepare(sql);
      rows.forEach((r) => q.run(...r));
    };
    run('INSERT INTO experiment_plans (experiment, version, plan, why, at, by) VALUES (?, 1, ?, NULL, ?, NULL)', [
      ['astra-63', JSON.stringify({
        title: 'Astra',
        from: '2026-12-15T00:00:00.000Z',
        until: '2027-01-12T00:00:00.000Z',
        unit: 'thread',
        baseline: 'control',
        primary: 'cost_per_reply',
        arms: [{ id: 'control', label: OPUS55 }, { id: 'candidate', label: ASTRA }],
        modelTest: { control: OPUS55, candidate: ASTRA },
      }), '2026-12-14T00:00:00.000Z'],
    ]);
    const models = (...ids) => JSON.stringify(ids.map(([arm, model]) => ({ arm, model })));
    const [O5, O6, S6] = [['opus-5-5', OPUS55], ['opus-5-6', OPUS56], ['sonnet-5-6', SONNET56]];
    run('INSERT INTO model_lineups (version, at, base, models, why, by) VALUES (?, ?, ?, ?, ?, NULL)', [
      [1, '2026-12-23T00:00:00.000Z', OPUS55, models(O5, O6), null],
      [2, '2027-01-02T00:00:00.000Z', OPUS56, models(O6, S6), 'Opus 5.6 is the base'],
    ]);
    // Ten threads an arm: what each arm's replies cost, and how many knowledge commits it made.
    const arm = (id, name, model, day, usd, commits, { ran = model, replies = 10 } = {}) => {
      const at = `${day}T12:00:00.000Z`;
      const threads = Array.from({ length: 10 }, (_, i) => `${id}:${name}:${i}`);
      run('INSERT INTO agent_arms (name, experiment, arm, at) VALUES (?, ?, ?, ?)', threads.map((t) => [t, id, name, at]));
      run(`INSERT INTO draft_events (thread, draft, version, action, by_agent, origin_agent, changed,
        org, team, at) VALUES (?, ?, ?, 'posted', 1, 1, 0, 'acme', 'ops', ?)`, threads.slice(0, replies).map((t) => [t, at, at, at]));
      run(`INSERT INTO cogs_usage (day, source, service, metric, detail, org, team, quantity, updated_at)
        VALUES (?, 'meter', 'bedrock', 'catalog_usd', ?, 'acme', 'ops', ?, ?)`, [[day, `${ran}#${id}=${name}`, usd, at]]);
      run('INSERT INTO agent_actions (agent, action, org, team, at) VALUES (?, \'kb_write\', \'acme\', \'ops\', ?)', Array.from({ length: commits }, (_, i) => [threads[i % 10], at]));
    };
    run('INSERT INTO agent_actions (agent, action, org, team, at) VALUES (?, \'kb_write\', \'acme\', \'ops\', ?)', [['x', '2026-12-20T00:00:00.000Z']]);
    return { env: { DB, AGENT_MODEL: OPUS55 }, arm };
  }

  it('puts every phase together: the first test, those scheduled, and the lineups', async () => {
    const { env, arm } = setup();
    // `catalog_usd` prices a model COGS has no prices for: the GPT's; Claude's tokens are priced.
    const tokens = (id, name, model, day, millions) => env.DB.sqlite.prepare(`INSERT INTO cogs_usage
      (day, source, service, metric, detail, org, team, quantity, updated_at)
      VALUES (?, 'meter', 'bedrock', 'output_tokens', ?, 'acme', 'ops', ?, ?)`)
      .run(day, `${model}#${id}=${name}`, millions * 1e6, day);
    arm('astra-63', 'control', OPUS55, '2026-12-16', 0, 0);
    tokens('astra-63', 'control', OPUS55, '2026-12-16', 1); // $20
    arm('astra-63', 'candidate', ASTRA, '2026-12-16', 10, 0);
    arm('models-1', 'opus-5-5', OPUS55, '2026-12-24', 0, 20);
    tokens('models-1', 'opus-5-5', OPUS55, '2026-12-24', 2); // $40
    arm('models-1', 'opus-5-6', OPUS56, '2026-12-24', 0, 10);
    tokens('models-1', 'opus-5-6', OPUS56, '2026-12-24', 1); // $20
    arm('models-2', 'opus-5-6', OPUS56, '2027-01-03', 0, 20);
    tokens('models-2', 'opus-5-6', OPUS56, '2027-01-03', 3); // $60
    arm('models-2', 'sonnet-5-6', SONNET56, '2027-01-03', 0, 5);
    tokens('models-2', 'sonnet-5-6', SONNET56, '2027-01-03', 3); // $30
    const r = await modelsReport(env, { now });
    assert.deepEqual(r.phases.map((p) => [p.id, p.until, p.base]), [
      ['models-2', null, 'claude-opus-5-6'],
      ['models-1', '2027-01-02T00:00:00.000Z', 'claude-opus-5-5'],
      // Over with the first lineup, not at the end it was scheduled for.
      ['astra-63', '2026-12-23T00:00:00.000Z', 'claude-opus-5-5'],
      ['model', '2026-12-01T00:00:00.000Z', 'claude-opus-5-5'],
    ]);
    assert.deepEqual(r.models.map((m) => [m.name, m.role]).sort(), [
      ['Claude Opus 5.5', 'retired'], ['Claude Opus 5.6', 'base'], ['Claude Sonnet 5.5', 'retired'],
      ['Claude Sonnet 5.6', 'split'], ['GPT-6.3 Astra', 'retired'],
    ]);
    const cost = r.against.cost_per_reply['claude-opus-5-6'];
    near(cost['claude-opus-5-5'].change, 1, 1e-6);
    near(cost['claude-sonnet-5-6'].change, -0.5, 1e-6);
    // Astra never ran beside Opus 5.6: half of Opus 5.5, which is twice Opus 5.6.
    near(cost['gpt-6.3-astra'].change, 0, 1e-6);
    assert.equal(cost['gpt-6.3-astra'].direct, 0);
    assert.equal(cost['claude-sonnet-5-5'], undefined);
    // Knowledge commits, not of a phase that began before they were recorded.
    const knowledge = r.against.knowledge_per_thread['claude-opus-5-6'];
    near(knowledge['claude-sonnet-5-6'].change, -0.75, 1e-6);
    assert.equal(knowledge['gpt-6.3-astra'], undefined);
    assert.equal(knowledge['claude-sonnet-5-6'].verdict, 'worse');
    assert.equal(r.phases[0].arms[0].threads, 10);
  });

  it('does not compare an arm that ran on the fallback', async () => {
    const { env, arm } = setup();
    arm('models-2', 'opus-5-6', ASTRA, '2027-01-03', 10, 0);
    arm('models-2', 'sonnet-5-6', SONNET56, '2027-01-03', 10, 0, { ran: ASTRA });
    const r = await modelsReport(env, { now });
    const [opus, sonnet] = r.phases[0].arms;
    assert.deepEqual([opus, sonnet].map((a) => [a.fallback, a.counted]), [[1, false], [1, false]]);
    assert.deepEqual(r.against.cost_per_reply['claude-opus-5-6'], {});
  });

  it('answers where nothing was ever set', async () => {
    const r = await modelsReport({ DB: d1(), AGENT_MODEL: OPUS55 }, { now });
    assert.deepEqual(r.lineup.models.map((m) => m.name), ['Claude Opus 5.5']);
    assert.equal(r.lineup.version, 0);
    assert.match(r.problem, /missing/);
  });
});
