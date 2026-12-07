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

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import {
  CompactionEntry, createRegistry, Harness, MemoryStorage,
} from '@earendil-works/pi-durable';
import {
  armOf, armTags, assignedArm, COMPACT, MODEL,
} from '../src/experiments.js';
import {
  armCompact, COMPACT_IDLE_SECONDS, COMPACT_INSTRUCTIONS, COMPACT_MIN_TOKENS, compactIdle,
  compacting,
} from '../src/agent/idlecompact.js';

// Made-up thread keys only.
const names = Array.from({ length: 400 }, (_, i) => `slack:T0000:C${2000 + i}:${1790000000 + i * 41}.000100`);
const DURING = Date.parse('2026-11-25T12:00:00Z');
const AFTER = Date.parse(COMPACT.until) + 86400000;
const IDLE = names.find((n) => armOf(COMPACT, n, DURING).id === 'idle');
const OFF = names.find((n) => armOf(COMPACT, n, DURING).id === 'off');
const ENV = {
  AGENT_MODEL: 'made-up',
  AGENT_BASE_URL: 'https://made-up.example',
  BEDROCK_API_KEY: 'made-up',
};
const ctx = BACKGROUND_CONTEXT;
const MINUTE = 60_000;
const IDLE_MS = COMPACT_IDLE_SECONDS * 1000;
// About 4 characters a token, as the faux provider counts a prompt: a context past the minimum.
const LONG = 'the customer wrote about purges again '
  .repeat(Math.ceil((COMPACT_MIN_TOKENS * 4.2) / 38));
// What a summary keeps as it is (pi's ~20k tokens), so that there is something before it to
// summarize.
const RECENT = 'and then about the cache keys '.repeat(Math.ceil((22_000 * 4) / 30));

/**
 * A ThreadAgent as far as idle compaction goes: its storage and schedules, and pi (on the faux
 * provider, on its own clock `time.now`) behind a harness with `pi()` and `pending()`.
 */
async function threadAgent(name, { now = AFTER, env = ENV } = {}) {
  const time = { now };
  // Opus' and Sonnet's window, as pi-ai has them: pi compacts nothing on its own here.
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model', contextWindow: 1_000_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const pi = await Harness.open(new MemoryStorage(), {
    models, registry: createRegistry(), now: () => time.now, onWake: () => {},
  }, ctx);
  const root = await pi.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-model' } } });
  const kept = new Map();
  const agent = {
    name,
    env,
    time,
    faux,
    pi,
    root,
    kept,
    pending: [],
    schedules: [],
    cancelled: [],
    summaries: [],
    ctx: {
      storage: {
        get: async (k) => kept.get(k),
        put: async (k, v) => {
          kept.set(k, v);
        },
        delete: async (k) => kept.delete(k),
      },
    },
    async schedule(when, callback, payload) {
      const id = `s${this.schedules.length}`;
      this.schedules.push({
        id, when, callback, payload,
      });
      return { id };
    },
    async cancelSchedule(id) {
      this.cancelled.push(id);
      return true;
    },
    harness: {
      pi: async () => pi,
      pending: async ({ session } = {}) => agent.pending
        .filter((p) => session === undefined || p.session === session),
    },
  };
  return agent;
}

/** A turn of the thread at `agent.time.now`: `text` in, a short answer out. */
async function turn(agent, text) {
  agent.faux.appendResponses([() => fauxAssistantMessage('Noted.', { timestamp: agent.time.now })]);
  const sub = await agent.root.submit({ type: 'input', content: text }, ctx);
  assert.equal((await sub.wait(ctx)).status, 'done');
}

/** A thread to summarize: a long turn, and a recent one that the summary keeps as it is. */
async function longThread(agent) {
  await turn(agent, LONG);
  await turn(agent, RECENT);
}

/** The summary's answer, keeping the request it was asked with. */
function summary(agent) {
  agent.faux.appendResponses([(context) => {
    agent.summaries.push(JSON.stringify(context.messages.at(-1)));
    const at = { timestamp: agent.time.now };
    return fauxAssistantMessage('What the customer asked, and what is open.', at);
  }]);
}

/** The summaries in the thread's transcript, once pi has placed what it was doing. */
async function compactions(agent) {
  for (let i = 0; i < 200 && agent.pi.wake().active; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  const { entries } = await agent.root.context(ctx);
  return entries.filter((e) => e.kind === CompactionEntry.kind).length;
}
const second = (ms) => new Date(Math.ceil(ms / 1000) * 1000);

describe('the compaction experiment', () => {
  it('splits the threads in two for two weeks, and leaves knowledge-base agents out', () => {
    assert.equal(Date.parse(COMPACT.until) - Date.parse(COMPACT.from), 14 * 86400000);
    const counts = {};
    for (const n of names) {
      const a = armOf(COMPACT, n, DURING);
      counts[a.id] = (counts[a.id] || 0) + 1;
    }
    assert.ok(Math.abs(counts.idle - counts.off) < 60, JSON.stringify(counts));
    assert.equal(armOf(COMPACT, 'kb:helix:acme', DURING), null);
    assert.equal(compacting(IDLE, ENV, DURING), true);
    assert.equal(compacting(OFF, ENV, DURING), false);
    // After the experiment: on for every thread agent, never for a knowledge base's.
    const after = Date.parse(COMPACT.until);
    assert.equal(compacting(IDLE, ENV, after), true);
    assert.equal(compacting(OFF, ENV, after), true);
    assert.equal(compacting('kb:helix:acme', ENV, after), false);
    assert.equal(compacting('kb:helix:acme', ENV, DURING), false);
  });

  it('crosses the model experiment: each of its arms half in each', () => {
    const cells = {};
    for (const n of names) {
      const cell = `${assignedArm(MODEL, n).id}/${assignedArm(COMPACT, n).id}`;
      cells[cell] = (cells[cell] || 0) + 1;
    }
    assert.deepEqual(Object.keys(cells).sort(), ['opus/idle', 'opus/off', 'sonnet/idle', 'sonnet/off']);
    for (const count of Object.values(cells)) {
      assert.ok(Math.abs(count - names.length / 4) < 40, JSON.stringify(cells));
    }
  });

  it('tags model use with the arm, both arms', () => {
    assert.match(armTags(IDLE, DURING, ENV), /#compact=idle/);
    assert.match(armTags(OFF, DURING, ENV), /#compact=off/);
    assert.doesNotMatch(armTags(IDLE, Date.parse(COMPACT.until), ENV), /compact/);
  });
});

describe('compacting an idle thread', () => {
  it('waits 65 minutes from the thread\'s newest message, in the idle arm only', async () => {
    const off = await threadAgent(OFF, { now: DURING });
    await turn(off, 'Purges are slow.');
    await armCompact(off, DURING);
    assert.deepEqual(off.schedules, []);
    const kb = await threadAgent('kb:helix:acme');
    await turn(kb, 'Purges are slow.');
    await armCompact(kb, AFTER);
    assert.deepEqual(kb.schedules, []);

    const agent = await threadAgent(IDLE, { now: DURING });
    const quiet = agent.time.now;
    await turn(agent, 'Purges are slow.');
    // Noticed a little later: the wait is from the answer, not from now.
    agent.time.now += 3000;
    await armCompact(agent, agent.time.now);
    assert.equal(COMPACT_IDLE_SECONDS, 65 * 60);
    assert.deepEqual(agent.schedules.map((s) => [s.when, s.callback]), [
      [second(quiet + IDLE_MS), 'compactIdle'],
    ]);
    assert.equal(agent.kept.get('compact-idle').due, quiet + IDLE_MS);
    assert.equal(agent.kept.get('compact-idle').token, agent.schedules[0].payload.token);
    // The same turn's end, noticed again: the same schedule.
    await armCompact(agent, agent.time.now + 2000);
    assert.equal(agent.schedules.length, 1);
    // Another turn waits from its own answer, in place of the first.
    agent.time.now += 10 * MINUTE;
    const later = agent.time.now;
    await turn(agent, 'Still slow.');
    await armCompact(agent, agent.time.now);
    assert.deepEqual(agent.schedules.map((s) => s.when), [
      second(quiet + IDLE_MS), second(later + IDLE_MS),
    ]);
    assert.deepEqual(agent.cancelled, ['s0']);
    assert.equal(agent.kept.get('compact-idle').schedule, 's1');
    await agent.pi.close(ctx);
  });

  it('compacts a large quiet context once, with the thread\'s instructions', async () => {
    const agent = await threadAgent(IDLE);
    await longThread(agent);
    await armCompact(agent, agent.time.now);
    const [{ payload }] = agent.schedules;
    agent.time.now = agent.kept.get('compact-idle').due;
    summary(agent);
    const r = await compactIdle(agent, payload, agent.time.now);
    assert.equal(r.compacted, 'completed');
    assert.ok(r.tokens >= COMPACT_MIN_TOKENS, `${r.tokens}`);
    assert.equal(await compactions(agent), 1);
    assert.equal(agent.summaries.length, 1);
    assert.ok(agent.summaries[0].includes(JSON.stringify(COMPACT_INSTRUCTIONS).slice(1, -1)));
    assert.deepEqual(await compactIdle(agent, payload, agent.time.now), { skipped: 'superseded' });
    // The same quiet stretch, armed again (a turn's end noticed once more): not compacted twice.
    await armCompact(agent, agent.time.now);
    agent.time.now += IDLE_MS;
    const again = agent.schedules.at(-1).payload;
    assert.deepEqual(await compactIdle(agent, again, agent.time.now), { skipped: 'again' });
    assert.equal(await compactions(agent), 1);
    await agent.pi.close(ctx);
  });

  it('leaves a small context, a busy agent and an earlier wait alone', async () => {
    const small = await threadAgent(IDLE);
    await turn(small, 'Purges are slow.');
    await armCompact(small, small.time.now);
    small.time.now += IDLE_MS;
    const r = await compactIdle(small, small.schedules[0].payload, small.time.now);
    assert.equal(r.skipped, 'small');
    assert.ok(r.tokens > 0 && r.tokens < COMPACT_MIN_TOKENS, `${r.tokens}`);

    const busy = await threadAgent(IDLE);
    await turn(busy, LONG);
    await armCompact(busy, busy.time.now);
    busy.time.now += IDLE_MS;
    // The thread's work pending (running, or parked on a tool): that work's end arms it again.
    busy.pending = [{ operationId: 'deliver:1', session: '1', status: 'running' }];
    assert.deepEqual(await compactIdle(busy, busy.schedules[0].payload, busy.time.now), { skipped: 'busy' });
    assert.equal(busy.kept.get('compact-idle'), undefined);

    const again = await threadAgent(IDLE);
    await turn(again, LONG);
    await armCompact(again, again.time.now);
    again.time.now += MINUTE;
    await turn(again, 'One more thing.');
    await armCompact(again, again.time.now);
    again.time.now += IDLE_MS;
    assert.deepEqual(await compactIdle(again, again.schedules[0].payload, again.time.now), { skipped: 'superseded' });

    const unusable = await threadAgent(IDLE, { env: {} });
    await turn(unusable, LONG);
    await armCompact(unusable, unusable.time.now);
    unusable.time.now += IDLE_MS;
    assert.deepEqual(await compactIdle(unusable, unusable.schedules[0].payload, unusable.time.now), { skipped: 'off' });
    for (const a of [small, busy, again, unusable]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await compactions(a), 0);
      // eslint-disable-next-line no-await-in-loop
      await a.pi.close(ctx);
    }
  });

  it('compacts beside a seed\'s work, which is a session of its own', async () => {
    const agent = await threadAgent(IDLE);
    await longThread(agent);
    await armCompact(agent, agent.time.now);
    agent.time.now += IDLE_MS;
    agent.pending = [{ operationId: 'seed:org:1', session: '2', status: 'running' }];
    summary(agent);
    const r = await compactIdle(agent, agent.schedules[0].payload, agent.time.now);
    assert.equal(r.compacted, 'completed');
    assert.equal(await compactions(agent), 1);
    await agent.pi.close(ctx);
  });

  it('waits again when a message came after it was armed', async () => {
    const agent = await threadAgent(IDLE);
    await longThread(agent);
    await armCompact(agent, agent.time.now);
    const [{ payload }] = agent.schedules;
    agent.time.now += 30 * MINUTE;
    const newer = agent.time.now;
    // Answered, but the turn's end was not noticed (the object went away meanwhile).
    await turn(agent, 'Any news?');
    agent.time.now = agent.kept.get('compact-idle').due;
    assert.deepEqual(await compactIdle(agent, payload, agent.time.now), {
      skipped: 'early', due: new Date(newer + IDLE_MS).toISOString(),
    });
    assert.deepEqual(agent.schedules.map((s) => s.when).at(-1), second(newer + IDLE_MS));
    // The turn's end, noticed after all: that schedule is this one.
    const count = agent.schedules.length;
    await armCompact(agent, agent.time.now);
    assert.equal(agent.schedules.length, count);
    agent.time.now = newer + IDLE_MS;
    summary(agent);
    const r = await compactIdle(agent, agent.schedules.at(-1).payload, agent.time.now);
    assert.equal(r.compacted, 'completed');
    assert.equal(await compactions(agent), 1);
    await agent.pi.close(ctx);
  });

  it('fires the schedule a deploy found, armed by the code before', async () => {
    const agent = await threadAgent(IDLE);
    await longThread(agent);
    // What the code before kept: no `due`, and nothing in pi's session doc.
    const token = `${agent.time.now + 2000}`;
    agent.kept.set('compact-idle', { schedule: 'old', token, set: new Date(agent.time.now).toISOString() });
    agent.time.now += IDLE_MS + 2000;
    summary(agent);
    const r = await compactIdle(agent, { token }, agent.time.now);
    assert.equal(r.compacted, 'completed');
    assert.equal(await compactions(agent), 1);

    // One that is still waiting is replaced by the next turn's.
    const waiting = await threadAgent(IDLE);
    await turn(waiting, 'Purges are slow.');
    waiting.kept.set('compact-idle', { schedule: 'old', token: '1', set: new Date(waiting.time.now).toISOString() });
    await armCompact(waiting, waiting.time.now);
    assert.deepEqual(waiting.cancelled, ['old']);
    assert.equal(waiting.kept.get('compact-idle').schedule, 's0');
    assert.deepEqual(await compactIdle(waiting, { token: '1' }, waiting.time.now + IDLE_MS), { skipped: 'superseded' });
    await agent.pi.close(ctx);
    await waiting.pi.close(ctx);
  });

  it('compacts every idle thread since the experiment, knowledge bases left alone', async () => {
    const off = await threadAgent(OFF);
    await longThread(off);
    await armCompact(off, off.time.now);
    off.time.now += IDLE_MS;
    summary(off);
    const r = await compactIdle(off, off.schedules[0].payload, off.time.now);
    assert.equal(r.compacted, 'completed');
    const kb = await threadAgent('kb:helix:acme');
    await longThread(kb);
    await armCompact(kb, kb.time.now);
    assert.deepEqual(kb.schedules, []);
    await off.pi.close(ctx);
    await kb.pi.close(ctx);
  });
});
