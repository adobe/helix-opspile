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
import {
  ARM_KEY, askedModel, LINEUP_KEY, livePin, pinnedArm, requestModel, syncLineup, threadModel,
} from '../src/agent/arms.js';
import {
  agentModel, agentProvider, candidateModels, modelName, PROVIDER, resetUnusable,
} from '../src/agent/model.js';
import { costOf } from '../src/cogs/prices.js';
import { armTags } from '../src/experiments.js';
import {
  currentLineup, lineupEvents, lineupRuns, OPEN, readLineups, saveLineup,
} from '../src/lineups.js';
import { d1 } from './d1.js';
import { quiet } from './fakes.js';

const OPUS55 = 'us.anthropic.claude-opus-5-5';
const OPUS56 = 'us.anthropic.claude-opus-5-6';
const SONNET56 = 'us.anthropic.claude-sonnet-5-6';
const ASTRA = 'us.openai.gpt-6.3-astra';
const NOW = Date.parse('2027-01-01T00:00:00Z');
const DAY = 86400000;
const me = { id: 1, email: 'dana@example.com', teams: [{ slug: 'admin' }] };

const setup = () => ({
  DB: d1(),
  AGENT_MODEL: OPUS55,
  AGENT_GATEWAY: 'gateway',
  AI_GATEWAY_ACCOUNT: 'account',
  BEDROCK_API_KEY: 'test-key',
});

/** Saves a lineup at `at`, every model answering unless `test` says otherwise. */
async function save(env, body, at = NOW, test = async () => ({ ok: true })) {
  const res = await quiet(() => saveLineup(env, me, body, { test, clock: () => at }));
  return { status: res.status, ...await res.json() };
}

/** An agent as syncLineup has it, with a Durable Object's storage. */
function agentOf(env, init = {}) {
  const m = new Map(Object.entries(init));
  const storage = { m, get: async (k) => m.get(k), put: async (k, v) => m.set(k, v) };
  return { env, ctx: { storage } };
}

/** The pin of a thread `name` that opens now. */
async function open(env, name, init = {}) {
  const agent = agentOf(env, init);
  await syncLineup(agent);
  const pin = await quiet(() => pinnedArm({
    storage: agent.ctx.storage, env, name, lineup: agent.lineup, now: NOW,
  }));
  return { agent, pin };
}

describe('the models\' lineup', () => {
  it('is AGENT_MODEL alone until one is saved', async () => {
    const env = setup();
    const lineup = await currentLineup(env);
    assert.deepEqual([lineup.version, lineup.base, lineup.models], [0, OPUS55, []]);
    const { pin } = await open(env, 'slack:C1:1');
    assert.equal(pin, null);
    assert.equal(askedModel(env, lineup, pin), OPUS55);
    // Without a model nothing is read: the computer's stage has no D1.
    assert.equal((await currentLineup({})).base, null);
  });

  it('changes the base and the split at once, the base first, each version from the one before', async () => {
    const env = setup();
    const first = await save(env, {
      version: 0, base: OPUS55, models: [ASTRA, OPUS55], why: ' Astra ',
    });
    assert.equal(first.status, 200, first.error);
    assert.deepEqual(first.lineup.models, [{ arm: 'opus-5-5', model: OPUS55 }, { arm: 'gpt-6-3-astra', model: ASTRA }]);
    assert.equal(first.lineup.why, 'Astra');
    // Two tabs at once, and one with an old page: one wins, nothing is undone unseen.
    const next = { version: 1, base: OPUS56, models: [OPUS56, SONNET56, ASTRA] };
    const both = await Promise.all([next, { ...next, base: SONNET56 }]
      .map((body) => save(env, body, NOW + 1)));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await save(env, { ...next, version: 0 })).status, 409);
    // A clock that is behind does not start a version before the one it follows.
    const back = await save(env, { version: 2, base: OPUS55, models: [OPUS55] }, NOW - DAY);
    assert.ok(back.lineup.at > (await readLineups(env))[1].at);
    assert.deepEqual((await readLineups(env)).map((l) => l.version), [1, 2, 3]);
  });

  it('refuses what cannot work, and a model that does not answer', async () => {
    const env = setup();
    const refused = [
      { base: OPUS55, models: [] },
      { base: OPUS56, models: [OPUS55] },
      { base: ASTRA, models: [ASTRA, OPUS55] },
      { base: OPUS55, models: [OPUS55, OPUS55] },
      { base: OPUS55, models: [OPUS55, 'eu.anthropic.claude-opus-5-6'] },
      { base: OPUS55, models: [OPUS55, 'us.openai.gpt-new/../../elsewhere'] },
      { base: OPUS55, models: [OPUS55, 'us.openai.gpt-next'] },
      {
        base: OPUS55,
        models: [OPUS55, {
          model: 'us.openai.gpt-next',
          prices: {
            input: 3, output: 8, cacheRead: 0.3, cacheWrite: '',
          },
        }],
      },
      { base: OPUS55, models: candidateModels(OPUS55).filter((m) => m.includes('claude')).slice(0, 7) },
    ];
    for (const body of refused) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await save(env, { version: 0, ...body })).status, 400, JSON.stringify(body));
    }
    const asked = [];
    const test = async (_, id) => {
      asked.push(id);
      return id === OPUS56 ? { ok: false, error: 'data retention mode' } : { ok: true };
    };
    const no = await save(env, { version: 0, base: OPUS56, models: [OPUS56, SONNET56] }, NOW, test);
    assert.equal(no.status, 400);
    assert.match(no.error, /Claude Opus 5\.6 did not answer: data retention mode/);
    assert.equal((await currentLineup(env)).version, 0);
    // Only what a save adds is asked.
    assert.equal((await save(env, { version: 0, base: SONNET56, models: [SONNET56] })).status, 200);
    asked.length = 0;
    const more = { version: 1, base: SONNET56, models: [SONNET56, ASTRA] };
    assert.equal((await save(env, more, NOW, test)).status, 200);
    assert.deepEqual(asked, [ASTRA]);
    // The same models are no change.
    assert.equal((await save(env, { ...more, version: 2 })).status, 400);
    assert.equal((await save({ ...env, BEDROCK_API_KEY: '' }, { version: 2, base: OPUS55, models: [OPUS55] })).status, 503);
  });

  it('is the admin team\'s to read and change', async () => {
    const env = setup();
    const url = new URL('https://example.org/api/admin/cogs/experiments/models');
    const manager = { id: 2, teams: [{ slug: 'ops', role: 'manager' }], staff: 1 };
    const put = new Request(url, { method: 'PUT', body: JSON.stringify({ version: 0, base: OPUS55, models: [OPUS55] }) });
    assert.equal((await admin(new Request(url), env, url, manager)).status, 403);
    assert.equal((await admin(put, env, url, manager)).status, 403);
    assert.equal((await currentLineup(env)).version, 0);
    assert.equal((await admin(new Request(url), env, url, me)).status, 200);
  });

  it('splits new threads equally, and leaves started ones and knowledge bases on the base', async () => {
    const env = setup();
    await save(env, { version: 0, base: OPUS56, models: [OPUS56, SONNET56, ASTRA] });
    const lineup = await currentLineup(env);
    const counts = {};
    const nowhere = { DB: { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }) } };
    await Promise.all(Array.from({ length: 6000 }, async (_, i) => {
      const pin = await pinnedArm({
        storage: agentOf(env).ctx.storage,
        env: nowhere,
        name: `slack:C${i % 40}:${1797000000 + i}.${i}`,
        lineup,
      });
      counts[pin.model] = (counts[pin.model] || 0) + 1;
    }));
    assert.deepEqual(Object.keys(counts).sort(), [OPUS56, SONNET56, ASTRA].sort());
    assert.ok(Object.values(counts).every((n) => Math.abs(n - 2000) < 150), JSON.stringify(counts));
    for (const [name, init] of [['kb:ops:acme', {}], ['slack:C1:1', { mark: '1' }], ['slack:C1:1', { 'cogs:usage': {} }]]) {
      // eslint-disable-next-line no-await-in-loop
      const { agent, pin } = await open(env, name, init);
      assert.equal(pin, null);
      assert.equal(askedModel(env, agent.lineup, pin), OPUS56);
    }
  });

  it('keeps a thread on its model through a change of the base, and counts it for its own phase only', async () => {
    const env = setup();
    await save(env, { version: 0, base: OPUS55, models: [OPUS55, ASTRA] });
    const opened = await Promise.all(Array.from({ length: 20 }, (_, i) => open(env, `slack:C1:${i}`)));
    const on = (model) => opened.find((o) => o.pin.model === model);
    const tag = ({ agent, pin }) => armTags('t', NOW, env, { model: livePin(agent.lineup, pin) });
    assert.equal(tag(on(ASTRA)), '#models-1=gpt-6-3-astra');
    assert.equal(tag(on(OPUS55)), '#models-1=opus-5-5');
    assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_arms WHERE experiment = \'models-1\'').get().n, 20);
    const asks = async () => {
      await Promise.all(opened.map((o) => syncLineup(o.agent)));
      return [OPUS55, ASTRA].map((m) => askedModel(env, on(m).agent.lineup, on(m).pin));
    };
    // The base changes, both stay in the split: neither thread changes model, nor counts any more.
    await save(env, { version: 1, base: OPUS56, models: [OPUS56, OPUS55, ASTRA] });
    assert.deepEqual(await asks(), [OPUS55, ASTRA]);
    assert.equal(tag(on(ASTRA)), '');
    // A model taken out: its threads go on with the base.
    await save(env, { version: 2, base: OPUS56, models: [OPUS56, OPUS55] });
    assert.deepEqual(await asks(), [OPUS55, OPUS56]);
  });

  it('runs a thread of a comparison from before the lineups on its model while the lineup has it', async () => {
    const env = setup();
    const test = {
      experiment: 'astra-63', arm: 'candidate', until: '2027-02-01', model: ASTRA, control: OPUS55,
    };
    const init = { [ARM_KEY]: { arm: 'candidate', recorded: true, test }, mark: '1' };
    const before = await open(env, 'slack:C1:1', init);
    assert.equal(askedModel(env, before.agent.lineup, before.pin), OPUS55);
    await save(env, { version: 0, base: OPUS55, models: [OPUS55, ASTRA] });
    const { agent, pin } = await open(env, 'slack:C1:1', init);
    assert.equal(askedModel(env, agent.lineup, pin), ASTRA);
    assert.equal(livePin(agent.lineup, pin), null);
  });

  it('goes on with the lineup it has when D1 does not answer, and guesses none it never read', async () => {
    const env = setup();
    await save(env, { version: 0, base: OPUS56, models: [OPUS56] });
    const down = {
      ...env,
      DB: {
        prepare: () => {
          throw new Error('D1 down');
        },
      },
    };
    await assert.rejects(syncLineup(agentOf(down)), /D1 down/);
    const agent = agentOf(env);
    await syncLineup(agent);
    const again = agentOf(down, { [LINEUP_KEY]: agent.ctx.storage.m.get(LINEUP_KEY) });
    await quiet(() => syncLineup(again));
    assert.equal(again.lineup.base, OPUS56);
  });

  it('never goes back to an older lineup read late', async () => {
    const env = setup();
    await save(env, { version: 0, base: OPUS55, models: [OPUS55, ASTRA] });
    let answer;
    const slow = agentOf(env);
    const old = await currentLineup(env);
    const row = { ...old, models: JSON.stringify(old.models) };
    const first = () => new Promise((r) => {
      answer = () => r(row);
    });
    slow.env = { ...env, DB: { prepare: () => ({ first }) } };
    const late = syncLineup(slow);
    await save(env, { version: 1, base: OPUS56, models: [OPUS56] });
    slow.env = env;
    await syncLineup(slow);
    answer();
    await late;
    assert.equal(slow.lineup.version, 2);
    assert.equal(slow.ctx.storage.m.get(LINEUP_KEY).version, 2);
  });

  it('records a pin it could not write to D1 the next time, without deciding it again', async () => {
    const env = setup();
    await save(env, { version: 0, base: OPUS55, models: [OPUS55, ASTRA] });
    const { storage } = agentOf(env).ctx;
    const down = {
      prepare: () => {
        throw new Error('D1 down');
      },
    };
    const args = { storage, name: 'slack:C1:1', now: NOW };
    const lineup = await currentLineup(env);
    const pin = await quiet(() => pinnedArm({ ...args, env: { DB: down }, lineup }));
    assert.equal(storage.m.get(ARM_KEY).recorded, false);
    await save(env, { version: 1, base: OPUS56, models: [OPUS56, SONNET56] });
    assert.deepEqual(await pinnedArm({ ...args, env, lineup: await currentLineup(env) }), pin);
    assert.deepEqual({ ...env.DB.sqlite.prepare('SELECT experiment, arm FROM agent_arms').get() }, { experiment: 'models-1', arm: pin.arm });
  });

  it('is a run for each phase with a split, the last one open, and an event for each new base', async () => {
    const env = setup();
    await save(env, { version: 0, base: OPUS55, models: [OPUS55, ASTRA] });
    await save(env, {
      version: 1, base: OPUS56, models: [OPUS56, OPUS55, ASTRA], why: 'Out today',
    }, NOW + DAY);
    await save(env, { version: 2, base: OPUS56, models: [OPUS56] }, NOW + 2 * DAY);
    await save(env, { version: 3, base: OPUS56, models: [OPUS56, SONNET56] }, NOW + 3 * DAY);
    const lineups = await readLineups(env);
    const at = (n) => new Date(NOW + n * DAY).toISOString();
    assert.deepEqual(lineupRuns(lineups).map((x) => [x.id, x.from, x.until, x.default]), [
      ['models-1', at(0), at(1), 'opus-5-5'],
      ['models-2', at(1), at(2), 'opus-5-6'],
      ['models-4', at(3), OPEN, 'opus-5-6'],
    ]);
    assert.deepEqual(lineupEvents(lineups).map((e) => [e.at, e.title, e.note]), [[at(1), 'Base model: Claude Opus 5.6', 'Out today']]);
  });

  it('knows Claude 5.6 before pi-ai\'s catalog does, and names the models', () => {
    for (const [id, name, input] of [[OPUS56, 'Claude Opus 5.6', 4], [SONNET56, 'Claude Sonnet 5.6', 2]]) {
      assert.ok(candidateModels(OPUS55).includes(id));
      const model = agentModel({}, id);
      assert.equal(model.name, `${name} (Bedrock)`);
      assert.equal(model.contextWindow, 1000000);
      assert.equal(model.compat.forceAdaptiveThinking, true);
      assert.equal(model.cost.input, input);
      assert.ok(Math.abs(costOf('bedrock', 'input_tokens', `${id}#model=x`, 1e6) - input) < 1e-9);
      assert.equal(modelName(id), name);
    }
    assert.equal(modelName(ASTRA), 'GPT-6.3 Astra');
    assert.equal(modelName('us.openai.gpt-next'), 'us.openai.gpt-next');
  });

  it('tests a model from the Worker: its own answer or refusal, for the admin team only', async () => {
    const env = setup();
    const url = new URL('https://example.org/api/admin/cogs/experiments/test-model');
    const manager = { id: 2, teams: [{ slug: 'ops', role: 'manager' }], staff: 1 };
    const ask = async (model, who = me, e = env) => {
      const res = await admin(new Request(url, { method: 'POST', body: JSON.stringify({ model }) }), e, url, who);
      return [res.status, await res.json()];
    };
    const calls = [];
    const saved = globalThis.fetch;
    globalThis.fetch = async (address, init) => {
      calls.push(JSON.parse(init.body));
      const error = { type: 'invalid_request_error', message: 'data retention mode is not allowed' };
      return Response.json({ type: 'error', error }, { status: 400 });
    };
    try {
      const [status, answer] = await ask(OPUS56);
      assert.equal(status, 200);
      assert.deepEqual([answer.model, answer.ok, answer.tool], [OPUS56, false, false]);
      assert.match(answer.error, /data retention mode/);
      // Asked as an agent asks, once, and never the deployed model instead.
      assert.deepEqual(calls.map((c) => c.model), [OPUS56]);
      assert.equal(calls[0].thinking.type, 'adaptive');
      assert.equal(calls[0].tools[0].name, 'status');
      assert.equal((await ask('eu.anthropic.claude-opus-5-6'))[0], 400);
      assert.equal((await ask(OPUS56, manager))[0], 403);
      assert.equal((await ask(OPUS56, me, { DB: env.DB }))[0], 503);
      assert.equal(calls.length, 1);
    } finally {
      globalThis.fetch = saved;
    }
  });

  it('asks the pin\'s model over its own API, with its prices, and falls back to AGENT_MODEL', async () => {
    resetUnusable();
    const env = { ...setup(), AI_GATEWAY_TOKEN: 'test-token' };
    const unlisted = 'us.anthropic.claude-next-1';
    const prices = {
      input: 3, output: 8, cacheRead: 0.3, cacheWrite: 0,
    };
    const next = { model: unlisted, prices };
    await save(env, { version: 0, base: OPUS56, models: [OPUS56, ASTRA, next] });
    const lineup = await currentLineup(env);
    const asked = requestModel(env, lineup, { model: unlisted });
    assert.deepEqual(asked, { id: unlisted, cost: prices });
    const pin = { model: ASTRA };
    const models = createModels();
    models.setProvider(agentProvider(env, { model: () => requestModel(env, lineup, pin) }));
    const session = models.getModel(PROVIDER, OPUS55);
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
    try {
      const result = await models.completeSimple(session, context, { reasoning: 'medium', sessionId: 'private' });
      assert.equal(result.model, ASTRA);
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
      const agent = async () => ({ model: { modelId: OPUS55 } });
      const runs = () => threadModel({
        env, lineup, pin, agent,
      });
      assert.equal(await runs(), ASTRA);
      await quiet(() => models.completeSimple(session, context));
      await quiet(() => models.completeSimple(session, context));
      assert.deepEqual(calls.map((c) => c.body.model), [ASTRA, ASTRA, OPUS55, OPUS55]);
      assert.match(calls[2].address, /\/anthropic\/v1\/messages/);
      assert.equal(await runs(), OPUS55);
    } finally {
      globalThis.fetch = saved;
      resetUnusable();
    }
  });
});
