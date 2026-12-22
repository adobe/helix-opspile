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
import { armIdle } from '../src/agent/delivery.js';
import { opspileExtension } from '../src/agent/tools.js';
import {
  cancelReminder, listReminders, MAX_REMINDERS, MAX_WAKEUPS, parseAfter, setReminder, setWakeup,
  spanText, wakeupDue,
} from '../src/agent/wakeups.js';
import { sidebarFor, sidebarOf } from '../src/sidebar.js';
import { d1 } from './d1.js';
import { quiet } from './fakes.js';

const THREAD = 'slack:E1:C1:1792584000.000100';
const NOW = new Date('2026-10-21T10:00:00.000Z');

/** A ThreadAgent as far as wake-ups go: its storage, schedules and harness. */
function fakeAgent({ enabled = true } = {}) {
  const kept = new Map();
  const agent = {
    env: {
      AGENT_CHANNELS: enabled ? 'C1' : '',
      AGENT_MODEL: 'made-up',
      AGENT_BASE_URL: 'https://made-up.example',
      BEDROCK_API_KEY: 'made-up',
      AGENTS: {},
    },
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
      key: THREAD, kind: 'channel', channelId: 'C1', team: 'helix',
    }),
    syncTools: async () => {},
    syncMcp: async () => {},
    async schedule(when, name, payload) {
      const id = `s${this.schedules.length}`;
      this.schedules.push({
        id, when, name, payload,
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

describe('wake-ups an agent sets itself', () => {
  it('reads a duration, or with `time` an ISO time, within a minute and 7 days', () => {
    assert.deepEqual(parseAfter('30m', NOW), { seconds: 1800 });
    assert.deepEqual(parseAfter(' 4H ', NOW), { seconds: 4 * 3600 });
    assert.deepEqual(parseAfter('2d', NOW), { seconds: 2 * 86400 });
    assert.match(parseAfter('2026-10-21T12:00:00Z', NOW).error, /duration \(30m/);
    assert.deepEqual(parseAfter('2026-10-21T12:00:00Z', NOW, { time: true }), { seconds: 7200 });
    assert.match(parseAfter('soon', NOW, { time: true }).error, /ISO 8601/);
    assert.match(parseAfter('0m', NOW).error, /at least a minute/);
    assert.match(parseAfter('8d', NOW).error, /at most 7 days/);
    assert.match(parseAfter(undefined, NOW).error, /duration/);
    assert.deepEqual([spanText(5400), spanText(7200), spanText(172800)], ['90m', '2h', '2d']);
  });

  it('wakes it at the time with its message, once, whatever is posted meanwhile', async () => {
    const agent = fakeAgent();
    agent.kept.set('mark', 'm1');
    const set = await quiet(() => setWakeup(agent, 'after', {
      after: '2h', message: 'Post the PR link from bb in the thread.',
    }, NOW));
    assert.equal(set.wakeup.due, '2026-10-21T12:00:00.000Z');
    assert.deepEqual(set.others, []);
    const [armed] = agent.schedules;
    assert.equal(armed.name, 'wakeupDue');
    assert.equal(armed.when.toISOString(), '2026-10-21T12:00:00.000Z');

    // A message comes: an `after` wake-up stays as it is.
    await armIdle(agent, 'm2');
    assert.deepEqual(agent.cancelled, []);

    assert.equal((await quiet(() => wakeupDue(agent, armed.payload))).result, 'told');
    const [input, options] = agent.submitted[0];
    assert.match(input, /wakeup_after at 2026-10-21T10:00:00.000Z, for 2026-10-21T12:00:00.000Z/);
    assert.match(input, /<wakeup>\nPost the PR link from bb in the thread.\n<\/wakeup>/);
    assert.deepEqual(options, { operationId: `wakeup:${set.wakeup.id}`, whenBusy: 'followUp' });
    assert.equal(agent.kept.has('wakeups'), false);

    assert.equal((await wakeupDue(agent, armed.payload)).result, 'skip');
    assert.equal(agent.submitted.length, 1);
  });

  it('counts an idle one from every later message again', async () => {
    const agent = fakeAgent();
    agent.kept.set('mark', 'm1');
    const { wakeup } = await quiet(() => setWakeup(agent, 'idle', {
      after: '4h', message: 'Ask the customer whether the purge worked.',
    }, NOW));
    const first = agent.schedules.find((s) => s.name === 'wakeupDue');
    assert.deepEqual([first.when, first.payload], [4 * 3600, { id: wakeup.id, mark: 'm1' }]);

    // The wrap-up is armed for the next message, and the wake-up counts from it again.
    await armIdle(agent, 'm2');
    assert.deepEqual(agent.cancelled, [first.id]);
    const again = agent.schedules.filter((s) => s.name === 'wakeupDue')[1];
    assert.deepEqual([again.when, again.payload], [4 * 3600, { id: wakeup.id, mark: 'm2' }]);
    assert.ok(agent.schedules.some((s) => s.name === 'idle'));

    assert.equal((await wakeupDue(agent, first.payload)).result, 'skip');
    assert.equal((await quiet(() => wakeupDue(agent, again.payload))).result, 'told');
    assert.match(agent.submitted[0][0], /wakeup_after_idle .*nothing has been posted in the thread for 4h/);
    assert.match(agent.submitted[0][0], /Ask the customer whether the purge worked/);
  });

  it('refuses a wake-up without a message, past its limits, or past the ones waiting', async () => {
    const agent = fakeAgent();
    assert.match((await setWakeup(agent, 'after', { after: '1h' }, NOW)).error, /Give the message/);
    assert.match((await setWakeup(agent, 'after', { after: '1h', message: 'x'.repeat(1001) }, NOW)).error, /at most 1000/);
    assert.match((await setWakeup(agent, 'idle', { after: '9d', message: 'x' }, NOW)).error, /at most 7 days/);
    for (let i = 0; i < MAX_WAKEUPS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await quiet(() => setWakeup(agent, 'after', { after: `${i + 1}h`, message: `check ${i}` }, NOW));
    }
    const full = await setWakeup(agent, 'after', { after: '1h', message: 'one more' }, NOW);
    assert.match(full.error, /5 of your wake-ups are waiting already/);
    assert.match(full.error, /check 4/);
    assert.equal(agent.kept.get('wakeups').length, MAX_WAKEUPS);
  });

  it('keeps a wake-up whose D1 failed for the time it is armed again, and wakes it once', async () => {
    const agent = fakeAgent();
    await quiet(() => setWakeup(agent, 'after', { after: '1h', message: 'check' }, NOW));
    const [armed] = agent.schedules;
    const { target } = agent;
    agent.target = async () => {
      throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');
    };
    // The Agents SDK's three attempts, every one turned away.
    let res;
    for (let attempt = 1; attempt <= 3 && !res; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      res = await quiet(() => wakeupDue(agent, armed.payload)).catch(() => null);
    }
    assert.equal(res && res.result, 'later');
    const later = agent.schedules.at(-1);
    assert.deepEqual([later.when, later.name, later.payload], [
      60, 'wakeupDue', { ...armed.payload, late: 1 },
    ]);
    assert.equal(agent.kept.get('wakeups').length, 1);

    // D1 answers again; another wake-up is set while the agent is told of this one.
    agent.target = target;
    const { submit } = agent.harness;
    agent.harness.submit = async (input, options) => {
      await quiet(() => setWakeup(agent, 'after', { after: '2h', message: 'other' }, NOW));
      return submit(input, options);
    };
    assert.equal((await quiet(() => wakeupDue(agent, later.payload))).result, 'told');
    assert.equal(agent.submitted.length, 1);
    assert.deepEqual(agent.kept.get('wakeups').map((w) => w.message), ['other']);
    assert.equal((await wakeupDue(agent, later.payload)).result, 'skip');
  });

  // docs/models/Wakeup.tla: a message rearms an idle wake-up while the agent is told of it (#810).
  it('wakes it once when a message rearms it during its delivery, failed or not', async () => {
    for (const fails of [false, true]) {
      const agent = fakeAgent();
      agent.kept.set('mark', 'm1');
      // eslint-disable-next-line no-await-in-loop
      const { wakeup } = await quiet(() => setWakeup(agent, 'idle', {
        after: '4h', message: 'Ask the customer whether the purge worked.',
      }, NOW));
      const first = agent.schedules.find((s) => s.name === 'wakeupDue');
      const { submit } = agent.harness;
      agent.harness.submit = async (input, options) => {
        agent.harness.submit = submit;
        // A message is delivered meanwhile: the wrap-up and the wake-up are armed from it.
        await armIdle(agent, 'm2');
        agent.kept.set('mark', 'm2');
        if (fails) {
          throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');
        }
        return submit(input, options);
      };
      // eslint-disable-next-line no-await-in-loop
      const res = await quiet(() => wakeupDue(agent, first.payload));
      assert.equal(res.result, fails ? 'later' : 'told');
      const due = agent.schedules.filter((s) => s.name === 'wakeupDue');
      const rearmed = due.find((s) => s.payload.mark === 'm2');
      assert.ok(rearmed);
      assert.deepEqual(agent.cancelled.slice(0, 1), [first.id]);
      // Failed: the one armed again by `orLater` has the old mark, and skips.
      for (const s of due.filter((x) => x !== first && x !== rearmed)) {
        // eslint-disable-next-line no-await-in-loop
        assert.equal((await wakeupDue(agent, s.payload)).result, 'skip');
      }
      // eslint-disable-next-line no-await-in-loop
      const second = await quiet(() => wakeupDue(agent, rearmed.payload));
      assert.equal(second.result, fails ? 'told' : 'skip');
      assert.deepEqual(agent.submitted.map(([, o]) => o.operationId), [`wakeup:${wakeup.id}`]);
      assert.equal(agent.kept.has('wakeups'), false);
    }
  });

  it('drops a wake-up that is due once the agent is turned off', async () => {
    const agent = fakeAgent({ enabled: false });
    await quiet(() => setWakeup(agent, 'after', { after: '1h', message: 'check' }, NOW));
    const { payload } = agent.schedules[0];
    assert.deepEqual(await wakeupDue(agent, payload), { result: 'skip', reason: 'no agent' });
    assert.equal(agent.submitted.length, 0);
    assert.equal(agent.kept.has('wakeups'), false);
  });

  it('are tools of a thread\'s agent, which list the ones waiting', async () => {
    const agent = fakeAgent();
    const ctx = {
      env: { ...agent.env, DB: d1() },
      hasThread: true,
      target: agent.target,
      verdicts: async () => new Map(),
      wakeup: (kind, args) => setWakeup(agent, kind, args, NOW),
    };
    const tools = Object.fromEntries(opspileExtension(ctx).tools.map((t) => [t.name, t]));
    const run = async (name, args) => {
      const res = await quiet(() => tools[name].execute(args, {}));
      return { text: res.output.map((o) => o.text).join(''), error: Boolean(res.isError) };
    };
    const first = await run('wakeup_after', { after: '2h', message: 'Post the PR link.' });
    assert.equal(first.error, false);
    assert.match(first.text, /you will be woken at 2026-10-21T12:00:00.000Z with your message, once\.$/);
    const second = await run('wakeup_after_idle', { after: '1d', message: 'Wrap up the purge question.' });
    assert.match(second.text, /once nothing has been posted for 1d \(2026-10-22T10:00:00.000Z if nothing is\)/);
    assert.match(second.text, /Also waiting:\n- [0-9a-f]{8}, at 2026-10-21T12:00:00.000Z: Post the PR link\./);
    assert.deepEqual(await run('wakeup_after', { after: 'later', message: 'x' }), {
      text: 'give `after` as a duration from now (30m, 4h, 2d) or an ISO 8601 time. Nothing was set.',
      error: true,
    });
    // The two that were set are follow-ups of the agent's (src/agentactions.js), as its thread's.
    assert.deepEqual(ctx.env.DB.rows('SELECT agent, action, team FROM agent_actions ORDER BY id'), [
      { agent: THREAD, action: 'wakeup_after', team: 'helix' },
      { agent: THREAD, action: 'wakeup_after_idle', team: 'helix' },
    ]);

    const filer = opspileExtension({ ...ctx, hasThread: false });
    assert.equal(filer.tools.some((t) => t.name.startsWith('wakeup_')), false);
  });
});

describe('reminders a person sets in a thread', () => {
  const ADA = { id: 1, email: 'ada@staff.example', name: 'Ada' };
  const BEA = { id: 2, email: 'bea@staff.example', name: 'Bea' };

  /** The agent of THREAD, with the thread in D1 as the inbox has it. */
  function remindingAgent() {
    const DB = d1({
      people: [ADA, BEA].map((p) => ({ ...p, staff: 1, teams: ['helix'] })),
      teams: [{ slug: 'helix', name: 'Helix' }],
    });
    DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
        kind, channel_name, path, any_at, updated_at)
      VALUES (?, 'slack', 'E1', 'C1', '1792584000.000100', 'acme', 'helix', 'channel', 'aem-acme',
        'channels/x/', ?, ?)`).run(THREAD, NOW.toISOString(), NOW.toISOString());
    const agent = fakeAgent();
    agent.env.DB = DB;
    agent.name = THREAD;
    return agent;
  }
  const remind = (agent, who, after = '2d', note = '') => quiet(() => setReminder(agent, {
    person: who.id, name: who.name, after, note,
  }, NOW));
  const due = (agent, i = 0) => agent.schedules.filter((s) => s.name === 'wakeupDue')[i];

  it('is counted from every post, and when it is due becomes their sidebar message', async () => {
    const agent = remindingAgent();
    agent.kept.set('mark', 'm1');
    const { reminder } = await remind(agent, ADA, '2d', 'Ask for the HAR file.');
    assert.equal(reminder.due, '2026-10-23T10:00:00.000Z');
    assert.deepEqual(await listReminders(agent, { person: ADA.id }), [reminder]);
    assert.deepEqual(await listReminders(agent, { person: BEA.id }), []);

    // A post: it counts from there again, as an idle wake-up of the agent's does.
    await armIdle(agent, 'm2');
    assert.equal((await wakeupDue(agent, due(agent).payload)).result, 'skip');
    assert.equal(agent.submitted.length, 0);

    assert.equal((await quiet(() => wakeupDue(agent, due(agent, 1).payload))).result, 'told');
    const [input, options] = agent.submitted[0];
    const id = sidebarOf(input);
    assert.match(id, /^sb_/);
    assert.match(input, /^Sidebar message sb_\S+ from Ada /);
    assert.match(input, /nobody has posted in this thread for 2d\. My note: Ask for the HAR file\./);
    assert.deepEqual(options, { operationId: `sidebar:${id}`, whenBusy: 'followUp' });
    const said = await sidebarFor(agent.env, [THREAD]);
    assert.deepEqual(said.map((m) => [m.id, m.role, m.by.name]), [[id, 'person', 'Ada']]);
    assert.equal(agent.kept.has('wakeups'), false);
    assert.equal((await wakeupDue(agent, due(agent, 1).payload)).result, 'skip');
  });

  it('is written once, and told again, when a failure came after it was written', async () => {
    const agent = remindingAgent();
    await remind(agent, ADA, '4h');
    const { submit } = agent.harness;
    agent.harness.submit = async () => {
      agent.harness.submit = submit;
      throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');
    };
    const first = await quiet(() => wakeupDue(agent, due(agent).payload));
    assert.equal(first.result, 'later');
    assert.equal(agent.kept.get('wakeups').length, 1);
    assert.equal((await sidebarFor(agent.env, [THREAD])).length, 1);

    const later = agent.schedules.at(-1);
    assert.equal((await quiet(() => wakeupDue(agent, later.payload))).result, 'told');
    assert.equal((await sidebarFor(agent.env, [THREAD])).length, 1);
    assert.equal(agent.kept.has('wakeups'), false);
  });

  it('is its owner\'s alone to list and cancel, and the agent has no part in it', async () => {
    const agent = remindingAgent();
    const { reminder } = await remind(agent, ADA);
    assert.match((await cancelReminder(agent, { id: reminder.id, person: BEA.id })).error, /not waiting/);
    assert.equal((await listReminders(agent, { person: ADA.id })).length, 1);
    const mine = { id: reminder.id, person: ADA.id };
    assert.deepEqual(await cancelReminder(agent, mine), { ok: true });
    assert.deepEqual(agent.cancelled, [due(agent).id]);
    assert.equal(agent.kept.has('wakeups'), false);
    assert.equal((await wakeupDue(agent, due(agent).payload)).result, 'skip');
    assert.equal(agent.submitted.length, 0);
  });

  it('has its own limit, which takes none of the agent\'s five', async () => {
    const agent = remindingAgent();
    for (let i = 0; i < MAX_REMINDERS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      assert.ok((await remind(agent, ADA, `${i + 1}h`)).reminder);
    }
    assert.match((await remind(agent, ADA)).error, /3 reminders waiting/);
    assert.ok((await remind(agent, BEA)).reminder);
    for (let i = 0; i < MAX_WAKEUPS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const set = await quiet(() => setWakeup(agent, 'after', { after: '1h', message: `check ${i}` }, NOW));
      assert.ok(set.wakeup);
    }
    const full = await setWakeup(agent, 'after', { after: '1h', message: 'one more' }, NOW);
    assert.doesNotMatch(full.error, /Ada|Bea/);
    assert.equal((full.error.match(/^- /gm) || []).length, MAX_WAKEUPS);
  });

  it('refuses what is no duration, more than 7 days, or a note that is too long', async () => {
    const agent = remindingAgent();
    assert.match((await remind(agent, ADA, 'soon')).error, /duration/);
    assert.match((await remind(agent, ADA, '8d')).error, /at most 7 days/);
    assert.match((await remind(agent, ADA, '1h', 'x'.repeat(501))).error, /at most 500/);
    assert.equal(agent.schedules.length, 0);
  });

  it('is dropped, unsaid, once its person may not use the sidebar any more', async () => {
    const agent = remindingAgent();
    await remind(agent, ADA, '1h');
    await remind(agent, BEA, '1h');
    const { sqlite } = agent.env.DB;
    // Ada is on no team now and not Adobe's: she signs in still, but nothing shows her the thread.
    agent.env.SIGNIN_DOMAINS = 'staff.example';
    sqlite.prepare('DELETE FROM team_members WHERE person = ?').run(ADA.id);
    sqlite.prepare('UPDATE people SET staff = 0 WHERE id = ?').run(ADA.id);
    assert.deepEqual(await quiet(() => wakeupDue(agent, due(agent).payload)), { result: 'skip', reason: 'no access' });
    assert.equal(agent.submitted.length, 0);
    assert.equal((await sidebarFor(agent.env, [THREAD])).length, 0);
    assert.equal((await listReminders(agent, { person: ADA.id })).length, 0);

    // Bea's is told: hers was never in question.
    assert.equal((await quiet(() => wakeupDue(agent, due(agent, 1).payload))).result, 'told');
    assert.deepEqual((await sidebarFor(agent.env, [THREAD])).map((m) => m.by.name), ['Bea']);
  });

  it('waits, not dropped, when it cannot be told whether its person may use the sidebar', async () => {
    const agent = remindingAgent();
    await remind(agent, ADA, '1h');
    const { DB } = agent.env;
    agent.env.DB = {
      prepare(sql) {
        if (/FROM people p LEFT JOIN team_members/.test(sql)) {
          throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');
        }
        return DB.prepare(sql);
      },
      batch: (list) => DB.batch(list),
    };
    assert.equal((await quiet(() => wakeupDue(agent, due(agent).payload))).result, 'later');
    assert.equal((await listReminders(agent, { person: ADA.id })).length, 1);
    agent.env.DB = DB;
    assert.equal((await quiet(() => wakeupDue(agent, agent.schedules.at(-1).payload))).result, 'told');
    assert.equal((await sidebarFor(agent.env, [THREAD])).length, 1);
  });

  it('is dropped, unsaid, once the agent is turned off', async () => {
    const agent = remindingAgent();
    await remind(agent, ADA, '1h');
    agent.env.AGENT_CHANNELS = '';
    assert.deepEqual(await wakeupDue(agent, due(agent).payload), { result: 'skip', reason: 'no agent' });
    assert.equal((await sidebarFor(agent.env, [THREAD])).length, 0);
    assert.equal(agent.kept.has('wakeups'), false);
  });
});
