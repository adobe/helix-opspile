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
 * The wrap-up experiment (src/experiments.js WRAPUP): the agents of half the threads get no
 * wrap-up a day after the latest message while it runs, decided when the wrap-up's schedule
 * fires; their own wake-ups work as before, and their prompt promises no wrap-up.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  armOf, armTags, assignedArm, COMPACT, DREAM, MEMORY, MODEL, PLAYBOOKS, WRAPUP, wrapsUp,
} from '../src/experiments.js';
import { armIdle, idle, IDLE_PROMPT } from '../src/agent/delivery.js';
import { agentToolsExtension, opspileExtension } from '../src/agent/tools.js';
import { setWakeup, wakeupDue } from '../src/agent/wakeups.js';
import { quiet } from './fakes.js';

// Made-up thread keys only.
const names = Array.from({ length: 2000 }, (_, i) => `slack:T0000:C${1000 + i}:${1700000000 + i * 37}.000100`);
const DURING = Date.parse('2026-12-15T12:00:00Z');
const BEFORE = Date.parse(WRAPUP.from) - 1;
const AFTER = Date.parse(WRAPUP.until);
const DAILY = names.find((n) => assignedArm(WRAPUP, n).id === 'daily');
const NONE = names.find((n) => assignedArm(WRAPUP, n).id === 'none');
const ENV = {
  AGENT_CHANNELS: 'C1',
  AGENT_MODEL: 'made-up',
  AGENT_BASE_URL: 'https://made-up.example',
  BEDROCK_API_KEY: 'made-up',
  AGENTS: {},
};

/** A ThreadAgent named `name` as far as its wrap-up and wake-ups go. */
function fakeAgent(name) {
  const kept = new Map();
  const agent = {
    name,
    env: ENV,
    submitted: [],
    schedules: [],
    cancelled: [],
    kept,
    ctx: {
      storage: {
        get: async (k) => kept.get(k),
        put: async (k, v) => { kept.set(k, v); },
        delete: async (k) => kept.delete(k),
      },
    },
    target: async () => ({
      key: name, kind: 'channel', channelId: 'C1', team: 'helix',
    }),
    syncTools: async () => {},
    syncMcp: async () => {},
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
      submit: async (input, options) => {
        agent.submitted.push([input, options]);
        return { accepted: true };
      },
    },
  };
  return agent;
}

/** The agent `name` told of message `mark`: its mark, and its wrap-up armed as a delivery does. */
async function told(name, mark = '2026-12-14T12:00:00.000Z') {
  const agent = fakeAgent(name);
  await armIdle(agent, mark);
  await agent.ctx.storage.put('mark', mark);
  return agent;
}

const wrapUps = (agent) => agent.submitted.filter(([input]) => input === IDLE_PROMPT);

describe('the wrap-up experiment', () => {
  it('runs for two weeks from midnight UTC, half the threads in each arm, by thread', () => {
    assert.equal(Date.parse(WRAPUP.until) - Date.parse(WRAPUP.from), 14 * 86400000);
    assert.match(WRAPUP.from, /T00:00:00Z$/);
    assert.equal(WRAPUP.measure, 'replies');
    assert.equal(WRAPUP.default, 'daily');
    assert.ok(!WRAPUP.pinned && !WRAPUP.unit);
    const counts = {};
    for (const n of names) {
      const a = armOf(WRAPUP, n, DURING);
      counts[a.id] = (counts[a.id] || 0) + 1;
      assert.equal(armOf(WRAPUP, n, DURING + 86400000).id, a.id);
    }
    assert.ok(Math.abs(counts.daily - counts.none) < 120, JSON.stringify(counts));
    assert.equal(armOf(WRAPUP, 'kb:helix:acme', DURING), null);
    assert.equal(armOf(WRAPUP, NONE, BEFORE), null);
    assert.equal(armOf(WRAPUP, NONE, AFTER), null);
  });

  it('crosses the other experiments by thread: each of their arms half in each', () => {
    for (const other of [MODEL, COMPACT, PLAYBOOKS, MEMORY]) {
      const cells = {};
      for (const n of names) {
        const cell = `${assignedArm(other, n).id}/${assignedArm(WRAPUP, n).id}`;
        cells[cell] = (cells[cell] || 0) + 1;
      }
      assert.equal(Object.keys(cells).length, 4, `${other.id}: ${JSON.stringify(cells)}`);
      for (const count of Object.values(cells)) {
        assert.ok(Math.abs(count - names.length / 4) < 80, `${other.id}: ${JSON.stringify(cells)}`);
      }
    }
    // By thread: a customer's threads fall in both arms, whatever its dream arm is.
    assert.equal(DREAM.unit, 'org');
  });

  it('wraps up a day after the latest message but in the none arm, while it runs', () => {
    assert.equal(wrapsUp(DAILY, ENV, DURING), true);
    assert.equal(wrapsUp(NONE, ENV, DURING), false);
    for (const at of [BEFORE, AFTER]) {
      assert.equal(wrapsUp(NONE, ENV, at), true);
    }
    assert.equal(wrapsUp('kb:helix:acme', ENV, DURING), true);
    assert.equal(wrapsUp(undefined, ENV, DURING), true);
  });

  it('tags the model use with the arm, both arms, in the window only', () => {
    assert.match(armTags(DAILY, DURING, ENV), /#wrapup=daily/);
    assert.match(armTags(NONE, DURING, ENV), /#wrapup=none/);
    assert.doesNotMatch(armTags(NONE, AFTER, ENV), /wrapup/);
  });
});

describe('the wrap-up in the experiment', () => {
  it('is armed in both arms, and skipped in the none arm when it fires in the window', async (t) => {
    const daily = await told(DAILY);
    const none = await told(NONE);
    // Armed as before: the arm is read when the schedule fires.
    for (const agent of [daily, none]) {
      assert.deepEqual(agent.schedules.map((s) => s.callback), ['idle']);
    }
    t.mock.timers.enable({ apis: ['Date'], now: DURING });
    await idle(daily, daily.schedules[0].payload);
    const lines = [];
    const { log } = console;
    console.log = (line) => lines.push(JSON.parse(line));
    try {
      assert.equal(await idle(none, none.schedules[0].payload), undefined);
    } finally {
      console.log = log;
    }
    assert.equal(wrapUps(daily).length, 1);
    assert.deepEqual(daily.submitted[0][1], { operationId: `idle:${daily.kept.get('mark')}`, whenBusy: 'followUp' });
    assert.deepEqual(none.submitted, []);
    assert.deepEqual(lines, [{ route: 'agent', wrapup: 'skipped', experiment: 'wrapup' }]);
    // Nothing is armed again for it: the next message arms the next one.
    assert.equal(none.schedules.length, 1);
    await armIdle(none, '2026-12-15T13:00:00.000Z');
    await none.ctx.storage.put('mark', '2026-12-15T13:00:00.000Z');
    assert.equal(none.schedules.length, 2);
  });

  it('is told again in the none arm once it fires after the window, or fired before it', async (t) => {
    const none = await told(NONE);
    t.mock.timers.enable({ apis: ['Date'], now: AFTER });
    await idle(none, none.schedules[0].payload);
    assert.equal(wrapUps(none).length, 1);

    // Due before the window: told, as it was.
    const early = await told(NONE, '2026-12-07T23:00:00.000Z');
    t.mock.timers.setTime(BEFORE);
    await idle(early, early.schedules[0].payload);
    assert.equal(wrapUps(early).length, 1);
  });

  it('is skipped by a retry that runs in the window, once D1 failed before it opened', async (t) => {
    const none = await told(NONE, '2026-12-07T23:30:00.000Z');
    const { target } = none;
    none.target = async () => {
      throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');
    };
    t.mock.timers.enable({ apis: ['Date'], now: BEFORE });
    assert.equal((await quiet(() => idle(none, none.schedules[0].payload))).result, 'later');
    none.target = target;
    const later = none.schedules.at(-1);
    assert.equal(later.payload.late, 1);
    // The window opened meanwhile: the arm is the one when it runs.
    t.mock.timers.setTime(Date.parse(WRAPUP.from) + 60000);
    await quiet(() => idle(none, later.payload));
    assert.deepEqual(none.submitted, []);
  });

  it('leaves the wake-ups the agent set itself as they are, in both arms', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: DURING });
    for (const name of [DAILY, NONE]) {
      // eslint-disable-next-line no-await-in-loop
      const agent = await told(name);
      // eslint-disable-next-line no-await-in-loop
      const after = await quiet(() => setWakeup(agent, 'after', { after: '2h', message: 'Check the deploy.' }, new Date(DURING)));
      // eslint-disable-next-line no-await-in-loop
      const quietly = await quiet(() => setWakeup(agent, 'idle', { after: '4h', message: 'Ask whether the purge worked.' }, new Date(DURING)));
      const due = agent.schedules.filter((s) => s.callback === 'wakeupDue');
      assert.equal(due.length, 2);
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await quiet(() => wakeupDue(agent, due[0].payload)), { result: 'told' });
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await quiet(() => wakeupDue(agent, due[1].payload)), { result: 'told' });
      assert.deepEqual(agent.submitted.map(([, o]) => o.operationId), [
        `wakeup:${after.wakeup.id}`, `wakeup:${quietly.wakeup.id}`,
      ]);
    }
  });
});

describe('the agents\' prompt in the experiment', () => {
  const ctx = (name) => ({
    env: ENV,
    name,
    hasThread: true,
    target: async () => ({
      key: name, kind: 'channel', channelId: 'C1', team: 'helix', org: 'acme', threads: [name],
    }),
  });
  const render = (ext, key) => ext.sections.find((s) => s.key === key).render({});

  it('promises the wrap-up only where it comes', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: DURING });
    const wakeups = (name) => render(opspileExtension(ctx(name)), 'wakeups');
    const resolving = (name) => render(agentToolsExtension(ctx(name), ['resolve']), 'resolving');
    assert.match(await wakeups(DAILY), /^You are woken by every new message, and by the wrap-up a day after the latest one; for anything else, wake yourself up\./);
    assert.match(await wakeups(NONE), /^You are woken by every new message; for anything else, wake yourself up\. wakeup_after wakes you/);
    assert.match(await resolving(DAILY), /- The wrap-up, a day after the latest message, is the time to look/);
    const none = await resolving(NONE);
    assert.doesNotMatch(none, /wrap-up/);
    assert.match(none, /you resolved it, and why\.$/);
    assert.match(none, /never mention it in a reply or draft\.\n- A customer's next message opens/);
    t.mock.timers.setTime(AFTER);
    assert.match(await wakeups(NONE), /and by the wrap-up a day after the latest one/);
  });
});
