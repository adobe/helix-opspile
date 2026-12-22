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
import { createModels } from '@earendil-works/pi-ai/models';
import { admin } from '../src/admin.js';
import { pinnedArm, requestModel } from '../src/agent/arms.js';
import {
  agentModel, agentProvider, candidateModels, PROVIDER, resetUnusable,
} from '../src/agent/model.js';
import { experimentsReport } from '../src/cogs/experiments.js';
import { modelUsage } from '../src/cogs/meter.js';
import { costOf } from '../src/cogs/prices.js';
import { cogsReport } from '../src/cogs/report.js';
import { readRegister, savePlan } from '../src/experimentplans.js';
import { armTags, assignedArm } from '../src/experiments.js';
import { currentRun, modelRuns } from '../src/modelruns.js';
import { d1 } from './d1.js';

const control = 'us.anthropic.claude-opus-5-5';
const candidate = 'us.openai.gpt-6.3-astra';
const experiment = 'astra-63';
const from = '2027-01-01T00:00:00.000Z';
const until = '2027-01-15T00:00:00.000Z';
const start = Date.parse(from);
const end = Date.parse(until);
const me = { id: 1, teams: ['admin'] };
const setup = () => ({ DB: d1(), AGENT_MODEL: control });
const plan = {
  title: 'Compare models',
  from,
  until,
  primary: 'cost_per_reply',
  guardrails: [{ metric: 'acceptance', margin: 0.1 }, { metric: 'tool_error_rate', margin: 0.1 }],
  modelTest: { control, candidate },
};
const register = (env, changes = {}, id = experiment) => savePlan(env, me, {
  experiment: id, plan: { ...plan, ...changes },
}, start - 1);
const url = (q = '') => new URL(`https://example.org/api/admin/cogs/experiments${q}`);
const storage = () => {
  const data = new Map();
  return { get: (k) => data.get(k), put: (k, v) => data.set(k, v) };
};
const nameOf = (run, id) => Array.from({ length: 100 }, (_, i) => `thread-${i}`)
  .find((name) => assignedArm(run, name).id === id);

describe('model comparisons', () => {
  it('allows only admins to read or schedule, never a team manager', async () => {
    const env = setup();
    const manager = {
      id: 2, teams: ['ops'], manages: ['ops'], staff: 1,
    };
    const request = new Request(url('/plans'), {
      method: 'PUT', body: JSON.stringify({ experiment, plan }),
    });
    assert.equal((await admin(request, env, url('/plans'), manager)).status, 403);
    assert.equal((await admin(new Request(url()), env, url(), manager)).status, 403);
    assert.deepEqual(await modelRuns(env), []);
  });

  it('validates the control, candidate, pricing, window and countable metrics', async () => {
    const env = setup();
    assert.ok(candidateModels(control).includes(candidate));
    assert.ok(!candidateModels(control).includes(control));
    const unlisted = 'us.openai.gpt-next';
    const prices = {
      input: 3, output: 8, cacheRead: 0.3, cacheWrite: 0,
    };
    const invalid = [
      { modelTest: { control, candidate: control } },
      { modelTest: { control: 'us.anthropic.claude-other', candidate } },
      { modelTest: { control, candidate: 'global.openai.gpt-6.3-astra', prices } },
      { modelTest: { control, candidate: 'us.openai.gpt-new/../../elsewhere', prices } },
      { modelTest: { control, candidate: unlisted } },
      { modelTest: { control, candidate: unlisted, prices: { ...prices, cacheWrite: '' } } },
      { from: new Date(start - 1).toISOString() }, { until: '2027-02-02' },
      { primary: 'knowledge_per_thread' }, { secondary: ['cost_per_m_prompt'] },
    ];
    const failures = await Promise.all(invalid.map((p) => register(env, p)));
    assert.ok(failures.every((r) => r.status === 400));
    assert.equal((await register(env, {}, 'model')).status, 400);
    assert.equal((await register(env, {}, 'constructor')).status, 400);
    const modelTest = { control, candidate: unlisted, prices };
    assert.equal((await register(env, { modelTest })).status, 200);
    const run = await currentRun(env, start);
    const pin = await pinnedArm({
      env, name: nameOf(run, 'candidate'), storage: storage(), now: start,
    });
    assert.deepEqual(requestModel(env, pin, start), { id: unlisted, cost: prices });
    assert.equal(requestModel(env, pin, end), control);
  });

  it('splits new threads equally between the deployed model and two candidates', async () => {
    const opus = 'us.anthropic.claude-opus-5-6';
    const sonnet = 'us.anthropic.claude-sonnet-5-6';
    const env = { DB: d1(), AGENT_MODEL: opus };
    const test = (...models) => ({
      modelTest: { control: opus, candidates: models.map((model) => ({ model })) },
    });
    const refused = [test(), test(sonnet, sonnet), test(sonnet, opus),
      test(sonnet, candidate, control), test(sonnet, 'us.openai.gpt-next')];
    const failures = await Promise.all(refused.map((p) => register(env, p)));
    assert.ok(failures.every((r) => r.status === 400));
    assert.equal((await register(env, test(sonnet, candidate))).status, 200);
    const run = await currentRun(env, start);
    assert.deepEqual(run.arms.map((a) => [a.id, a.model]), [
      ['control', opus], ['candidate', sonnet], ['candidate-2', candidate]]);
    const names = Array.from({ length: 6000 }, (_, i) => `slack:C${i % 40}:${1797000000 + i}.${i}`);
    for (const a of run.arms) {
      const n = names.filter((name) => assignedArm(run, name).id === a.id).length;
      assert.ok(Math.abs(n - 2000) < 150, `${a.id}: ${n} of 6000`);
    }
    const asked = await Promise.all(run.arms.map(async (a) => {
      const pin = await pinnedArm({
        env, name: nameOf(run, a.id), storage: storage(), now: start,
      });
      return [requestModel(env, pin, start), requestModel(env, pin, end)];
    }));
    assert.deepEqual(asked, [[opus, opus], [sonnet, opus], [candidate, opus]]);
    // Each candidate has a scorecard of its own against the deployed model.
    const report = await experimentsReport(env, url(`?id=${experiment}`), { now: end });
    const x = report.experiments.find((e) => e.id === experiment);
    assert.deepEqual(x.others.map((o) => o.arm), ['candidate-2']);
    assert.deepEqual(x.others[0].scorecard.map((m) => m.id), x.scorecard.map((m) => m.id));
  });

  it('runs a comparison saved when there was only one candidate', async () => {
    const env = setup();
    await register(env);
    env.DB.sqlite.prepare(`UPDATE experiment_plans SET plan = json_set(plan, '$.modelTest',
      json(?)) WHERE experiment = ?`).run(JSON.stringify({ control, candidate }), experiment);
    const run = await currentRun(env, start);
    assert.deepEqual(run.arms.map((a) => a.model), [control, candidate]);
  });

  it('knows Claude 5.6 before pi-ai\'s catalog does, at each geography', () => {
    for (const [id, name, input] of [['claude-opus-5-6', 'Claude Opus 5.6', 4], ['claude-sonnet-5-6', 'Claude Sonnet 5.6', 2]]) {
      assert.ok(candidateModels(control).includes(`us.anthropic.${id}`));
      const model = agentModel({}, `us.anthropic.${id}`);
      assert.equal(model.name, `${name} (Bedrock)`);
      assert.equal(model.contextWindow, 1000000);
      assert.equal(model.compat.forceAdaptiveThinking, true);
      assert.equal(model.cost.input, input);
      const usd = costOf('bedrock', 'input_tokens', `us.anthropic.${id}#model=x`, 1e6);
      assert.ok(Math.abs(usd - input) < 1e-9);
    }
  });

  it('tests a model from the Worker, its own answer or refusal, for the admin team only', async () => {
    const env = {
      ...setup(), AGENT_GATEWAY: 'gateway', AI_GATEWAY_ACCOUNT: 'account', BEDROCK_API_KEY: 'test-key',
    };
    const boss = { id: 1, teams: [{ slug: 'admin' }], staff: 1 };
    const path = new URL('https://example.org/api/admin/cogs/experiments/test-model');
    const ask = async (model, who = boss, e = env) => {
      const res = await admin(new Request(path, { method: 'POST', body: JSON.stringify({ model }) }), e, path, who);
      return [res.status, await res.json()];
    };
    const manager = { id: 2, teams: [{ slug: 'ops', role: 'manager' }], staff: 1 };
    const calls = [];
    const saved = globalThis.fetch;
    globalThis.fetch = async (address, init) => {
      calls.push(JSON.parse(init.body));
      return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'data retention mode is not allowed' } }, { status: 400 });
    };
    try {
      const opus = 'us.anthropic.claude-opus-5-6';
      const [status, answer] = await ask(opus);
      assert.equal(status, 200);
      assert.deepEqual([answer.model, answer.ok, answer.tool], [opus, false, false]);
      assert.match(answer.error, /data retention mode/);
      // Asked as an agent asks, once, and never the deployed model instead.
      assert.deepEqual(calls.map((c) => c.model), [opus]);
      assert.equal(calls[0].thinking.type, 'adaptive');
      assert.equal(calls[0].tools[0].name, 'status');
      assert.equal((await ask('eu.anthropic.claude-opus-5-6'))[0], 400);
      assert.equal((await ask(opus, manager))[0], 403);
      assert.equal((await ask(opus, boss, setup()))[0], 503);
      assert.equal(calls.length, 1);
    } finally {
      globalThis.fetch = saved;
    }
  });

  it('reserves the window atomically across ids and fixes routing at version one', async () => {
    const env = setup();
    const writes = await Promise.all([register(env), register(env, {}, 'other')]);
    assert.deepEqual(writes.map((r) => r.status).sort(), [200, 409]);
    const run = await currentRun(env, start);
    assert.equal(await currentRun(env, start - 1), null);
    assert.equal(await currentRun(env, end), null);
    assert.equal((await register(env, { from: until, until: '2027-01-16' }, 'next')).status, 200);
    assert.equal((await currentRun(env, end)).id, 'next');
    const edited = {
      experiment: run.id,
      version: 1,
      why: 'Amend the hypothesis',
      plan: {
        ...plan, from: until, until: '2027-02-01', unit: 'org', modelTest: null, hypothesis: 'Updated',
      },
    };
    assert.equal((await savePlan(env, me, edited, start)).status, 200);
    assert.equal((await savePlan(env, me, edited, start)).status, 409);
    const latest = (await readRegister(env)).plans[run.id].at(-1).plan;
    assert.deepEqual(latest.modelTest, { control, candidates: [{ model: candidate }] });
    assert.deepEqual([latest.from, latest.until, latest.unit, latest.baseline], [from, until, 'thread', 'control']);
    assert.equal(latest.hypothesis, 'Updated');
    assert.equal((await register(env, { modelTest: null, arms: latest.arms }, 'ordinary')).status, 200);
    assert.equal((await register(env, {}, 'ordinary')).status, 400);
    assert.equal((await modelRuns(env)).length, 2);
  });

  it('pins only new threads, retries a failed read, and stops routing and tagging at release', async () => {
    const env = setup();
    await register(env);
    const name = nameOf(await currentRun(env, start), 'candidate');
    const args = {
      name, env, storage: storage(), now: start,
    };
    const prepare = () => {
      throw new Error('unavailable');
    };
    const broken = { ...env, DB: { prepare } };
    await assert.rejects(pinnedArm({ ...args, env: broken }), /unavailable/);
    const pin = await pinnedArm(args);
    assert.equal(requestModel(env, pin, start), candidate);
    assert.equal(requestModel(env, pin, end), control);
    assert.equal(armTags(name, end - 1, env, { model: pin }), '#astra-63=candidate');
    assert.equal(armTags(name, end, env, { model: pin }), '');
    assert.deepEqual(await pinnedArm({ ...args, env: broken, now: end }), pin);
    const changed = { ...env, AGENT_MODEL: 'us.anthropic.claude-sonnet-5-5' };
    assert.equal(requestModel(changed, pin, start), changed.AGENT_MODEL);
    assert.equal(armTags(name, start, changed, { model: pin }), '');
    assert.equal(await pinnedArm({ ...args, env: changed, storage: storage() }), null);
    assert.equal(await pinnedArm({
      ...args, name: 'kb:ops:example', env: broken, storage: storage(),
    }), null);
    const early = storage();
    assert.equal(await pinnedArm({ ...args, storage: early, now: start - 1 }), null);
    assert.equal(await pinnedArm({ ...args, storage: early }), null);
  });

  it('routes via Bedrock Responses, prices usage and joins replies to the actual pins on both pages', async () => {
    const env = {
      ...setup(),
      AGENT_GATEWAY: 'gateway',
      AI_GATEWAY_ACCOUNT: 'account',
      BEDROCK_API_KEY: 'test-key',
      AI_GATEWAY_TOKEN: 'test-token',
    };
    await register(env);
    const run = await currentRun(env, start);
    const name = nameOf(run, 'candidate');
    const pin = await pinnedArm({
      name, env, storage: storage(), now: start,
    });
    const models = createModels();
    models.setProvider(agentProvider(env, { model: () => requestModel(env, pin, start) }));
    const session = models.getModel(PROVIDER, control);
    const context = {
      messages: [{ role: 'user', content: 'Check status', timestamp: 1 }],
      tools: [{ name: 'status', description: 'Read status', parameters: { type: 'object', properties: {} } }],
    };
    const calls = [];
    const saved = globalThis.fetch;
    globalThis.fetch = async (address, init) => {
      calls.push({ address, body: JSON.parse(init.body), headers: new Headers(init.headers) });
      if (calls.length > 1) {
        return Response.json({ error: { message: 'Access denied' } }, { status: 403 });
      }
      const response = {
        status: 'completed',
        id: 'resp_1',
        output: [],
        usage: {
          input_tokens: 1000,
          output_tokens: 100,
          total_tokens: 1100,
          input_tokens_details: { cached_tokens: 100, cache_write_tokens: 200 },
        },
      };
      return new Response(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    };
    let result;
    try {
      result = await models.completeSimple(session, context, { reasoning: 'medium', sessionId: 'private' });
      assert.equal(result.model, candidate);
      assert.equal(result.stopReason, 'stop', result.errorMessage);
      const [{ address, body, headers }] = calls;
      assert.equal(address, 'https://gateway.ai.cloudflare.com/v1/account/gateway/aws-bedrock/bedrock-runtime/us-east-2/openai/v1/responses');
      assert.equal(headers.get('authorization'), 'Bearer test-key');
      assert.equal(headers.get('cf-aig-authorization'), 'Bearer test-token');
      assert.equal(headers.get('session-id'), null);
      assert.equal(body.store, false);
      assert.equal(body.prompt_cache_key, undefined);
      assert.equal(body.tools[0].name, 'status');
      assert.ok(Math.abs(result.usage.cost.total - 0.012804) < 1e-9);
      await models.completeSimple(session, context);
      await models.completeSimple(session, context);
      assert.deepEqual(calls.map((c) => c.body.model), [candidate, candidate, control, control]);
      assert.match(calls[2].address, /\/anthropic\/v1\/messages/);
    } finally {
      globalThis.fetch = saved;
      resetUnusable();
    }
    const tag = armTags(name, start, env, { model: pin });
    const ledger = { models: { [`${PROVIDER}/${candidate}`]: result.usage } };
    const use = env.DB.sqlite.prepare(`INSERT INTO cogs_usage (day, source, service, metric, detail,
      org, team, quantity, updated_at) VALUES ('2027-01-01', 'meter', 'bedrock', ?, ?, 'example', 'ops', ?, ?)`);
    for (const row of modelUsage({}, ledger, candidate, tag).adds) {
      use.run(...row, from);
    }
    const post = env.DB.sqlite.prepare(`INSERT INTO draft_events (thread, draft, version, action,
      by_agent, origin_agent, changed, org, team, at) VALUES (?, ?, ?, 'posted', 1, 1, 0, 'example', 'ops', ?)`);
    post.run(name, from, from, from);
    post.run('not-pinned', from, from, from);
    post.run(name, until, until, until);
    const report = await experimentsReport(env, url('?id=astra-63'), { now: end });
    const x = report.experiments.find((e) => e.id === experiment);
    assert.equal(x.status, 'ended');
    assert.ok(x.pinned && x.summary.models);
    assert.equal(x.summary.arms[0].replies, 1);
    assert.equal(x.summary.arms[0].perReply, result.usage.cost.total);
    assert.equal(x.summary.arms[0].requestedModel, candidate);
    assert.equal(x.fallbacks, undefined);
    assert.equal(x.others, undefined);
    env.DB.sqlite.prepare('UPDATE cogs_usage SET detail = ? WHERE detail = ?')
      .run(control + tag, candidate + tag);
    const list = await experimentsReport(env, url(), { now: end });
    assert.deepEqual(list.experiments.find((e) => e.id === experiment).fallbacks, [{ arm: 'candidate', how: 'all' }]);
    env.DB.sqlite.prepare('UPDATE cogs_usage SET detail = ? WHERE detail = ?')
      .run(candidate + tag, control + tag);
    const costs = await cogsReport(env, url('?experiments=arms&from=2027-01-01&to=2027-01-15'), { now: end });
    const summary = costs.experiments.find((e) => e.id === experiment);
    assert.equal(summary.arms[0].perReply, result.usage.cost.total);
  });
});
