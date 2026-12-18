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

import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { deliver, idle } from '../src/agent/delivery.js';
import {
  armOf, armTags, assignedArm, MEMORY, QUIET, unitOf,
} from '../src/experiments.js';
import { processKey } from '../src/normalizer.js';
import { recordAppPost } from '../src/postapp.js';
import {
  awake, exemptions, isQuiet, noteInboxPost, QUIET_DAYS, quietCost,
} from '../src/quiet.js';
import { d1 } from './d1.js';
import { fakeBucket, quiet as silenced } from './fakes.js';

const DAY = 86400000;
const DURING = Date.parse('2026-12-10T12:00:00Z');
const CHANNELS = Array.from({ length: 200 }, (_, i) => `C0Q${i}`);
const QUIET_CH = CHANNELS.find((c) => assignedArm(QUIET, c).id === 'quiet');
const ALWAYS_CH = CHANNELS.find((c) => assignedArm(QUIET, c).id === 'always');
/** Ada uses the inbox (a thread she opened there); Bo, also Adobe's, never did. */
const ADA = 7;
const BO = 8;

const ts = (ms) => `${Math.floor(ms / 1000)}.000100`;
const atOf = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString();

const USERS = {
  U1: {
    id: 'U1', real_name: 'Ada', profile: { email: 'ada@staff.example' }, team_id: 'T1',
  },
  U2: {
    id: 'U2', real_name: 'Cy', profile: { email: 'cy@customer.example' }, team_id: 'T9',
  },
  U3: {
    id: 'U3', real_name: 'Bo', profile: { email: 'bo@staff.example' }, team_id: 'T1',
  },
};

function fetchSlack(url) {
  const { pathname, searchParams } = new URL(String(url));
  const reply = {
    '/api/users.info': () => ({ ok: true, user: USERS[searchParams.get('user')] }),
    '/api/conversations.info': () => ({
      ok: true, channel: { id: searchParams.get('channel'), name: 'aem-acme', is_channel: true },
    }),
    '/api/team.info': () => ({ ok: true, team: { domain: 'made-up' } }),
  }[pathname];
  return Response.json(reply ? reply() : { ok: false, error: 'not_found' });
}

function env() {
  const DB = d1({
    rules: [
      {
        id: 1, target: 'org', priority: 100, source: null, field: 'name', pattern: '^aem-(.+)$', value: '$1',
      },
      {
        id: 2, target: 'team', priority: 100, source: null, field: 'name', pattern: '^aem-', value: 'helix',
      },
    ],
    people: [
      {
        id: ADA, email: 'ada@staff.example', name: 'Ada Staff', staff: 1, teams: ['helix'],
      },
      {
        id: BO, email: 'bo@staff.example', name: 'Bo Staff', staff: 1, teams: ['helix'],
      },
    ],
    teams: [{ slug: 'helix', name: 'Helix' }],
  });
  DB.sqlite.prepare(`INSERT INTO watermarks (person, thread, read_at, via, updated_at)
    VALUES (?, 'slack:E1:C0:1', '2026-11-01T00:00:00.000Z', 'open', '2026-11-01T00:00:00.000Z')`)
    .run(ADA);
  DB.sqlite.prepare(`INSERT INTO watermarks (person, thread, read_at, via, updated_at)
    VALUES (?, 'slack:E1:C0:1', '2026-11-01T00:00:00.000Z', 'post', '2026-11-01T00:00:00.000Z')`)
    .run(BO);
  const queued = [];
  return {
    queued,
    NORMALIZE: {
      send: async (body, options) => {
        queued.push({ body, options });
      },
    },
    RAW: fakeBucket(),
    CHANNELS: fakeBucket(),
    DB,
    SLACK_BOT_TOKEN: 'xoxb-made-up',
    STAFF_DOMAINS: 'staff.example',
    AGENTS: {},
    AGENT_CHANNELS: CHANNELS.join(','),
    AGENT_MODEL: 'made-up',
    AGENT_BASE_URL: 'https://made-up.example',
    BEDROCK_API_KEY: 'made-up',
    AI: { run: async () => ({ answers: { injection: { noul: 0.01 } } }) },
  };
}

/** Slack messages `{ ts, user, text, thread_ts? }` of `channel`, through the normalizer. */
async function ingest(e, channel, messages) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => fetchSlack(url);
  try {
    for (const [i, m] of messages.entries()) {
      const key = `slack/E1/${channel}/2026/12/10/${m.ts}-Ev${i}${m.ts}.json`;
      // eslint-disable-next-line no-await-in-loop
      await e.RAW.put(key, JSON.stringify({
        type: 'event_callback',
        enterprise_id: 'E1',
        team_id: 'T1',
        event_id: `Ev${i}${m.ts}`,
        event: { type: 'message', channel, ...m },
      }));
      // eslint-disable-next-line no-await-in-loop
      await processKey(e, key);
    }
  } finally {
    globalThis.fetch = real;
  }
}

/** A ThreadAgent as far as its turns go: its storage, schedules and harness. */
function fakeAgent(e, t) {
  const kept = new Map();
  const agent = {
    env: e,
    submitted: [],
    schedules: [],
    kept,
    ctx: {
      storage: {
        get: async (k) => (Array.isArray(k)
          ? new Map(k.filter((x) => kept.has(x)).map((x) => [x, kept.get(x)])) : kept.get(k)),
        put: async (k, v) => { kept.set(k, v); },
        delete: async (k) => kept.delete(k),
      },
    },
    target: async () => ({
      kind: 'channel', team: 'helix', org: 'acme', ...t,
    }),
    syncTools: async () => {},
    syncMcp: async () => {},
    syncUploads: async () => {},
    verdicts: async (messages) => new Map(messages.map((m) => [m.id, { p: 0.01, flagged: false }])),
    async schedule(seconds, name, payload) {
      const id = `s${this.schedules.length}`;
      this.schedules.push({
        id, seconds, name, payload,
      });
      return { id };
    },
    async cancelSchedule() {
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

const rows = (e, sql) => e.DB.rows(sql);
const turns = (e) => rows(e, 'SELECT arm, kind, quiet, taken, turns FROM quiet_turns ORDER BY kind, taken');
const skips = (e) => rows(e, 'SELECT channel_id, thread FROM quiet_skips ORDER BY thread');

/** Runs `fn` after the first statement of `db` whose SQL matches `pattern` read its row. */
function afterRead(db, pattern, fn) {
  const { prepare } = db;
  let left = 1;
  Object.assign(db, {
    prepare: (sql) => {
      const s = prepare(sql);
      return !pattern.test(sql) ? s : {
        ...s,
        bind: (...args) => {
          const b = s.bind(...args);
          return {
            ...b,
            async first(...a) {
              const r = await b.first(...a);
              if (left > 0) {
                left -= 1;
                await fn();
              }
              return r;
            },
          };
        },
      };
    },
  });
}

describe('the quiet experiment', () => {
  it('runs two weeks from midnight, by channel, crossed with the other experiments', () => {
    assert.equal(Date.parse(QUIET.until) - Date.parse(QUIET.from), 14 * DAY);
    assert.match(QUIET.from, /T00:00:00Z$/);
    assert.equal(QUIET.measure, 'replies');
    assert.equal(QUIET.unit, 'channel');
    assert.equal(QUIET.default, 'always');
    const arms = CHANNELS.map((c) => armOf(QUIET, c, DURING).id);
    const half = arms.filter((a) => a === 'quiet').length;
    assert.ok(half > 70 && half < 130, `${half} of 200 channels in the quiet arm`);
    // A thread's arm is its channel's, whatever its key.
    assert.equal(unitOf(QUIET, { name: `slack:E1:${QUIET_CH}:1`, org: 'acme', channel: QUIET_CH }), QUIET_CH);
    assert.equal(armOf(QUIET, QUIET_CH, Date.parse(QUIET.from) - 1), null);
    assert.equal(armOf(QUIET, QUIET_CH, Date.parse(QUIET.until)), null);
    // Crossed with the memory experiment, which runs at the same time by thread.
    const keys = CHANNELS.map((c) => `slack:E1:${c}:1700000000.000100`);
    const both = keys.filter((k, i) => assignedArm(MEMORY, k).id === 'sql'
      && assignedArm(QUIET, CHANNELS[i]).id === 'quiet').length;
    assert.ok(both > 25 && both < 75, `${both} of 200 in both`);
  });

  it('tags a thread agent\'s model use with its channel\'s arm, a knowledge base\'s with none', () => {
    const name = `slack:E1:${QUIET_CH}:1`;
    assert.match(armTags(name, DURING, {}, {}, 'acme', QUIET_CH), /#quiet=quiet/);
    assert.match(armTags(name, DURING, {}, {}, 'acme', ALWAYS_CH), /#quiet=always/);
    assert.doesNotMatch(armTags(name, DURING, {}, {}, 'acme'), /quiet/);
    assert.doesNotMatch(armTags('kb:helix:acme', DURING, {}, {}, 'acme'), /quiet/);
    assert.doesNotMatch(armTags(name, Date.parse(QUIET.until), {}, {}, 'acme', QUIET_CH), /quiet/);
  });
});

describe('a channel\'s latest post by someone who uses the inbox', () => {
  it('is kept for whoever opened a thread in the inbox, only ever later', async () => {
    const e = env();
    const t1 = '2026-12-09T10:00:00.000Z';
    const t2 = '2026-12-09T11:00:00.000Z';
    const post = (person, at, more = {}) => noteInboxPost(e, {
      channelId: 'C9', person, at, ...more,
    }, DURING);
    assert.equal(await post(BO, t2), false);
    assert.deepEqual(rows(e, 'SELECT * FROM inbox_posts'), []);
    assert.equal(await post(ADA, t1), true);
    assert.equal(await post(ADA, '2026-12-09T09:00:00.000Z'), false);
    assert.deepEqual(rows(e, 'SELECT * FROM inbox_posts'), [{ channel_id: 'C9', at: t1, person: ADA }]);
    // Posted from the inbox itself, as the app: whoever it was.
    assert.equal(await post(BO, t2, { inbox: true }), true);
    assert.deepEqual(rows(e, 'SELECT * FROM inbox_posts'), [{ channel_id: 'C9', at: t2, person: BO }]);
    // Once the experiment is over, nothing is kept.
    assert.equal(await noteInboxPost(e, {
      channelId: 'C9', person: ADA, at: '2026-12-24T00:00:00.000Z',
    }, Date.parse(QUIET.until)), false);
  });

  it('makes a channel quiet once it is a week old, with nothing written', () => {
    const at = '2026-12-09T10:00:00.000Z';
    assert.equal(isQuiet(null, DURING), true);
    assert.equal(isQuiet(at, Date.parse(at) + QUIET_DAYS * DAY - 1), false);
    assert.equal(isQuiet(at, Date.parse(at) + QUIET_DAYS * DAY), true);
  });

  it('comes from the normalizer: a message of someone who uses the inbox, nobody else\'s', async () => {
    const e = env();
    mock.timers.enable({ apis: ['Date'], now: DURING });
    try {
      await silenced(() => ingest(e, 'C7', [
        { ts: ts(DURING - 3 * 3600000), user: 'U2', text: 'Please help' },
        { ts: ts(DURING - 2 * 3600000), user: 'U3', text: 'Looking' },
      ]));
      assert.deepEqual(rows(e, 'SELECT * FROM inbox_posts'), []);
      await silenced(() => ingest(e, 'C7', [{ ts: ts(DURING - 3600000), user: 'U1', text: 'On it' }]));
      assert.deepEqual(rows(e, 'SELECT channel_id, at, person FROM inbox_posts'), [
        { channel_id: 'C7', at: atOf(DURING - 3600000), person: ADA },
      ]);
    } finally {
      mock.timers.reset();
    }
  });

  it('comes from a post as the app, which never fails it', async () => {
    const e = env();
    const t = {
      source: 'slack', tenant: 'E1', channel_id: 'C8', thread: 'slack:E1:C8:1',
    };
    await recordAppPost(e, { id: BO }, t, '1', new Date(DURING));
    assert.deepEqual(rows(e, 'SELECT channel_id, person FROM inbox_posts'), [{ channel_id: 'C8', person: BO }]);
    e.DB.sqlite.exec('DROP TABLE inbox_posts');
    await silenced(() => recordAppPost(e, { id: BO }, t, '2', new Date(DURING)));
    assert.equal(rows(e, 'SELECT COUNT(*) AS n FROM app_posts')[0].n, 2);
  });
});

describe('an agent in a quiet channel', () => {
  const T = (channelId, key = `slack:E1:${channelId}:1`) => ({ key, channelId });

  it('takes every turn outside the window, reading nothing', async () => {
    const e = env();
    const agent = fakeAgent(e);
    assert.equal(await awake(agent, T(QUIET_CH), 'messages', Date.parse(QUIET.from) - 1), true);
    assert.deepEqual(turns(e), []);
  });

  it('takes every turn in the other arm, counted as a quiet channel\'s', async () => {
    const e = env();
    const agent = fakeAgent(e);
    const t = { ...T(ALWAYS_CH), org: 'acme', team: 'helix' };
    assert.equal(await awake(agent, t, 'messages', DURING), true);
    assert.equal(await awake(agent, t, 'idle', DURING), true);
    assert.deepEqual(turns(e), [
      {
        arm: 'always', kind: 'idle', quiet: 1, taken: 1, turns: 1,
      },
      {
        arm: 'always', kind: 'messages', quiet: 1, taken: 1, turns: 1,
      },
    ]);
    assert.deepEqual(skips(e), []);
    assert.deepEqual(agent.kept.get('quiet:turn'), {
      arm: 'always', org: 'acme', team: 'helix', kind: 'idle', quiet: true,
    });
  });

  it('in its arm lets every turn pass but a sidebar message\'s, and keeps a row for its messages', async () => {
    const e = env();
    const agent = fakeAgent(e);
    const t = T(QUIET_CH);
    assert.equal(await silenced(() => awake(agent, t, 'assigned', DURING)), false);
    assert.equal(await silenced(() => awake(agent, t, 'idle', DURING)), false);
    assert.equal(await silenced(() => awake(agent, t, 'wakeup', DURING)), false);
    assert.equal(await awake(agent, t, 'sidebar', DURING), true);
    assert.deepEqual(skips(e), [{ channel_id: QUIET_CH, thread: t.key }]);
    assert.deepEqual(turns(e).map((r) => [r.kind, r.quiet, r.taken]), [
      ['assigned', 1, 0], ['idle', 1, 0], ['sidebar', 1, 1], ['wakeup', 1, 0],
    ]);
  });

  it('takes its turns in the week after a post, and clears its row with the first on messages', async () => {
    const e = env();
    const agent = fakeAgent(e);
    const t = T(QUIET_CH);
    await silenced(() => awake(agent, t, 'messages', DURING));
    await noteInboxPost(e, { channelId: QUIET_CH, person: ADA, at: atOf(DURING) }, DURING);
    const later = DURING + QUIET_DAYS * DAY - 1000;
    assert.equal(await awake(agent, t, 'idle', later), true);
    assert.equal(skips(e).length, 1);
    assert.equal(await awake(agent, t, 'messages', later), true);
    assert.deepEqual(skips(e), []);
    // A week on, quiet again.
    assert.equal(await silenced(() => awake(agent, t, 'messages', DURING + QUIET_DAYS * DAY)), false);
  });

  it('sees a post that woke the channel after it read it, before its row (QuietChannelBrokenRecheck)', async () => {
    const e = env();
    const agent = fakeAgent(e);
    const t = T(QUIET_CH);
    // The post lands just after the agent read the channel as quiet: its wake finds no row yet.
    afterRead(e.DB, /AS skipped/, () => noteInboxPost(e, {
      channelId: QUIET_CH, person: ADA, at: atOf(DURING),
    }, DURING));
    assert.equal(await awake(agent, t, 'messages', DURING), true);
    assert.deepEqual(e.queued, []);
    assert.deepEqual(skips(e), []);
  });

  it('is woken by a post after it let messages pass, and reads the thread as it is', async () => {
    const e = env();
    mock.timers.enable({ apis: ['Date'], now: DURING });
    try {
      const root = ts(DURING - 3 * 3600000);
      const key = `slack:E1:${QUIET_CH}:${root}`;
      const agent = fakeAgent(e, { key, channelId: QUIET_CH });
      await silenced(() => ingest(e, QUIET_CH, [{ ts: root, user: 'U2', text: 'Please help' }]));
      assert.deepEqual(await silenced(() => deliver(agent)), {
        result: 'skip', reason: 'quiet channel', messages: 1,
      });
      await silenced(() => ingest(e, QUIET_CH, [{
        ts: ts(DURING - 2 * 3600000), thread_ts: root, user: 'U2', text: 'Anyone?',
      }]));
      assert.equal((await silenced(() => deliver(agent))).result, 'skip');
      assert.equal(agent.submitted.length, 0);
      assert.equal(agent.kept.has('mark'), false);
      assert.equal(agent.schedules.length, 0);
      assert.deepEqual(skips(e), [{ channel_id: QUIET_CH, thread: key }]);

      // Ada answers in another thread of the channel: the agent is poked too.
      e.queued.length = 0;
      await silenced(() => ingest(e, QUIET_CH, [{ ts: ts(DURING - 3600000), user: 'U1', text: 'Hello' }]));
      assert.ok(e.queued.some((j) => j.body.agent === key), JSON.stringify(e.queued));
      const told = await silenced(() => deliver(agent));
      assert.equal(told.result, 'delivered');
      assert.equal(told.messages, 2);
      assert.match(agent.submitted[0][0], /^You have been assigned this thread\. Here it is so far \(2 messages\)/);
      assert.match(agent.submitted[0][0], /Anyone\?/);
      assert.deepEqual(skips(e), []);
      assert.equal(agent.schedules.length, 1);

      // A week on, its wrap-up is let pass.
      mock.timers.setTime(DURING + QUIET_DAYS * DAY);
      await silenced(() => idle(agent, { mark: agent.kept.get('mark') }));
      assert.equal(agent.submitted.length, 1);
    } finally {
      mock.timers.reset();
    }
  });

  it('is woken by the post delivered again after its wake failed, not by an older one (QuietChannelBrokenReplay)', async () => {
    const e = env();
    const agent = fakeAgent(e);
    const t = T(QUIET_CH);
    await silenced(() => awake(agent, t, 'messages', DURING));
    const batches = [];
    e.NORMALIZE.sendBatch = async (jobs) => {
      batches.push(jobs);
      if (batches.length === 1) {
        throw new Error('the queue is unavailable');
      }
    };
    const post = { channelId: QUIET_CH, person: ADA, at: atOf(DURING) };
    await assert.rejects(noteInboxPost(e, post, DURING), /unavailable/);
    assert.deepEqual(rows(e, 'SELECT at, person FROM inbox_posts'), [{ at: post.at, person: ADA }]);
    // The queue delivers the job again: the post is the one kept, and wakes the agent.
    assert.equal(await noteInboxPost(e, post, DURING), true);
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[1], [{ body: { agent: t.key }, delaySeconds: 15 }]);
    // An older post, or another of the same time as the app, wakes nobody.
    assert.equal(await noteInboxPost(e, { ...post, at: atOf(DURING - 1000) }, DURING), false);
    assert.equal(await noteInboxPost(e, { ...post, person: BO, inbox: true }, DURING), false);
    assert.equal(batches.length, 2);
    assert.deepEqual(skips(e), [{ channel_id: QUIET_CH, thread: t.key }]);
    // Poked, it takes its turn, which clears its row.
    assert.equal(await awake(agent, t, 'messages', DURING), true);
    assert.deepEqual(skips(e), []);
  });

  it('adds what the model cost to the count of the turn it took last', async () => {
    const e = env();
    const agent = fakeAgent(e);
    const t = { ...T(ALWAYS_CH), org: 'acme', team: 'helix' };
    await awake(agent, t, 'messages', DURING);
    await quietCost(agent, 0.25, DURING);
    await quietCost(agent, 0.5, DURING + DAY);
    assert.deepEqual(rows(e, 'SELECT day, kind, turns, usd FROM quiet_turns ORDER BY day'), [
      {
        day: '2026-12-10', kind: 'messages', turns: 1, usd: 0.25,
      },
      {
        day: '2026-12-11', kind: 'messages', turns: 0, usd: 0.5,
      },
    ]);
    // Outside the window, nothing.
    await quietCost(agent, 1, Date.parse(QUIET.until));
    assert.equal(rows(e, 'SELECT SUM(usd) AS usd FROM quiet_turns')[0].usd, 0.75);
  });
});

describe('a thread out of the quiet experiment', () => {
  it('is listed by channel, or by channel and the bot that starts it', () => {
    assert.deepEqual(exemptions({}), new Map());
    assert.deepEqual(exemptions({ QUIET_EXEMPT: ' C1/U1, C1/U2,C2,, C3/U3 ,C3' }), new Map([
      ['C1', new Set(['U1', 'U2'])], ['C2', null], ['C3', null],
    ]));
  });

  it('takes every turn in a quiet channel, uncounted, where its root\'s author is listed', async () => {
    const e = env();
    mock.timers.enable({ apis: ['Date'], now: DURING });
    try {
      const root = ts(DURING - 3 * 3600000);
      const other = ts(DURING - 2 * 3600000);
      const key = `slack:E1:${QUIET_CH}:${root}`;
      const otherKey = `slack:E1:${QUIET_CH}:${other}`;
      await silenced(() => ingest(e, QUIET_CH, [
        { ts: root, user: 'U2', text: 'Errors over threshold' },
        { ts: other, user: 'U3', text: 'Something else' },
      ]));
      const agent = fakeAgent(e, { key, channelId: QUIET_CH });
      // Let pass before it was listed: its row is kept, and a turn it was counted for.
      assert.equal(await silenced(() => awake(agent, { key, channelId: QUIET_CH }, 'messages', DURING)), false);
      agent.kept.set('quiet:turn', { arm: 'quiet', kind: 'sidebar' });
      assert.deepEqual(skips(e), [{ channel_id: QUIET_CH, thread: key }]);
      const before = turns(e);

      e.QUIET_EXEMPT = `${QUIET_CH}/U2`;
      for (const kind of ['messages', 'idle', 'wakeup', 'watch']) {
        // eslint-disable-next-line no-await-in-loop
        assert.equal(await awake(agent, { key, channelId: QUIET_CH }, kind, DURING), true, kind);
      }
      assert.deepEqual(skips(e), []);
      assert.deepEqual(turns(e), before);
      assert.equal(agent.kept.has('quiet:turn'), false);
      // Another author's thread of the channel stays in.
      assert.equal(await silenced(() => awake(agent, { key: otherKey, channelId: QUIET_CH }, 'messages', DURING)), false);
      // A channel listed whole: all of its threads are out.
      e.QUIET_EXEMPT = `C0,${QUIET_CH}`;
      assert.equal(await awake(agent, { key: otherKey, channelId: QUIET_CH }, 'messages', DURING), true);
      assert.deepEqual(skips(e), []);
    } finally {
      mock.timers.reset();
    }
  });
});
