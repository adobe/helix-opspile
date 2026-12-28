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

import {
  afterEach, beforeEach, describe, it,
} from 'node:test';
import assert from 'node:assert/strict';
import { forgetWatched } from '../src/agent/watches.js';
import { api } from '../src/api.js';
import { parse } from '../src/channels.js';
import { processKey } from '../src/normalizer.js';
import {
  BY_APP, claimOwn, RECHECK_MS, settleOwnBots, unreviewedCount,
} from '../src/ourbots.js';
import { AGAIN_MS, appAccountsSoon, resetAppAccounts } from '../src/ownposts.js';
import { requestKey } from '../src/requestkeys.js';
import { d1 } from './d1.js';
import { fakeBucket, quiet } from './fakes.js';

// Made-up ids, names and domains only.
const NOW = Date.parse('2026-10-21T12:00:00Z');
const AT = '2026-10-21T10:00:00.000Z';
const TEAMS_APP = '00000000-aaaa-4bbb-8ccc-000000000001';
const DISCORD_APP = '123456789012345678';
const DISCORD_OTHER = '223456789012345678';
const GUILD = '323456789012345678';
const DISCORD_CHANNEL = '423456789012345678';
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada', teams: [{ slug: 'admin' }, { slug: 'helix' }],
};

function env() {
  const queued = [];
  const DB = d1({
    rules: [
      {
        id: 1, target: 'org', priority: 100, source: null, field: 'name', pattern: '^acme', value: 'acme',
      },
      {
        id: 2, target: 'team', priority: 100, source: null, field: 'name', pattern: '^acme', value: 'helix',
      },
    ],
    teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix' }],
    people: [{
      id: 1, email: ADA.email, name: 'Ada', staff: 1, teams: ['admin', 'helix'],
    }],
  });
  const channel = DB.sqlite.prepare(`INSERT INTO channels (source, tenant, channel_id, name,
    group_id, domain, fetched_at) VALUES (?, ?, ?, 'acme-support', ?, '', ?)`);
  const today = new Date().toISOString();
  channel.run('slack', 'E1', 'C1', 'T1', today);
  channel.run('teams', 'tid', '19:c', 'G1', today);
  channel.run('discord', GUILD, DISCORD_CHANNEL, GUILD, today);
  return {
    queued,
    NORMALIZE: { send: async (body) => queued.push(body) },
    RAW: fakeBucket(),
    CHANNELS: fakeBucket(),
    DB,
    SLACK_BOT_TOKEN: 'xoxb-made-up',
    MS_CLIENT_ID: TEAMS_APP,
    MS_TENANT_ID: 'tid',
    DISCORD_BOT_TOKEN: `${btoa(DISCORD_APP).replace(/=+$/, '')}.made.up`,
    STAFF_DOMAINS: 'staff.example',
  };
}

const RAW = {
  slack: (id, user) => [`slack/E1/C1/2026/10/21/${id}-Ev.json`, {
    type: 'event_callback',
    enterprise_id: 'E1',
    team_id: 'T1',
    event_id: `Ev${id}`,
    event: {
      type: 'message', channel: 'C1', user, bot_id: `B${user}`, ts: id, text: 'On it.',
    },
  }],
  teams: (id, bot) => [`teams/tid/19:c/2026/10/21/${id}.json`, {
    id,
    messageType: 'message',
    createdDateTime: AT,
    channelIdentity: { teamId: 'G1', channelId: '19:c' },
    from: { application: { id: bot, displayName: 'A bot', applicationIdentityType: 'bot' } },
    body: { contentType: 'text', content: 'On it.' },
  }],
  discord: (id, bot) => [`discord/${GUILD}/${DISCORD_CHANNEL}/2026/10/21/${id}-create.json`, {
    t: 'MESSAGE_CREATE',
    guild: GUILD,
    d: {
      id,
      type: 0,
      channel_id: DISCORD_CHANNEL,
      content: 'On it.',
      timestamp: AT,
      author: { id: bot, username: 'a-bot', bot: true },
    },
  }],
};

/** Has `bot` post message `id` on `source`, and normalizes it: the author its file has. */
async function post(e, source, id, bot) {
  const [key, raw] = RAW[source](id, bot);
  await e.RAW.put(key, JSON.stringify(raw));
  const r = await quiet(() => processKey(e, key));
  assert.equal(r.result, 'upsert', JSON.stringify(r));
  const [, file] = [...e.CHANNELS.objects].find(([path]) => path.endsWith(`/${id}.md`));
  return parse(file.body).meta.author;
}

const accounts = (e) => e.DB.rows('SELECT user_id, ours, ours_by FROM identities ORDER BY user_id');
const sides = (e) => e.DB.rows('SELECT id, staff, counted FROM messages ORDER BY id');

/** A bot's account and a message of it, as they were written before anyone knew the account. */
function before(e, source, tenant, bot, { ours = null, by = null, messages = 1 } = {}) {
  e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, fetched_at,
    ours, ours_by, ours_at) VALUES (?, ?, ?, 'bot', ?, ?, ?, ?, ?)`)
    .run(source, tenant, bot, `bot ${bot}`, AT, ours, by, by && AT);
  const thread = `${source}:${tenant}:c:1`;
  e.DB.sqlite.prepare(`INSERT OR IGNORE INTO threads (thread, source, tenant, channel_id, root_id,
      org, team, channel_name, path, root_at, last_at, any_at, messages, updated_at)
    VALUES (?, ?, ?, 'c', '1', 'acme', 'helix', 'acme-support', 'q/1/', ?, ?, ?, 1, ?)`)
    .run(thread, source, tenant, AT, AT, AT, AT);
  for (let i = 0; i < messages; i += 1) {
    e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff,
        counted, author_key, author_kind) VALUES (?, ?, 'c', ?, ?, ?, ?, 0, ?, 'bot')`)
      .run(source, tenant, `${bot}-${i}`, thread, AT, ours || 0, `${source}:${tenant}:${bot}`);
  }
}

const call = async (e, method, path, body) => {
  const url = `https://opspile.test${path}`;
  const res = await quiet(() => api(
    new Request(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) }),
    e,
    new URL(url),
    { viewer: ADA },
  ));
  return { status: res.status, body: await res.json() };
};

describe('the opspile app\'s own accounts are Adobe\'s', () => {
  const realFetch = globalThis.fetch;
  let slackUp;
  let authCalls;
  beforeEach(() => {
    resetAppAccounts();
    forgetWatched();
    slackUp = true;
    authCalls = 0;
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      if (u.pathname === '/api/auth.test') {
        authCalls += 1;
        return Response.json(slackUp ? { ok: true, user_id: 'UAPP', bot_id: 'BUAPP' }
          : { ok: false, error: 'fatal_error' });
      }
      if (u.pathname === '/api/users.info') {
        const id = u.searchParams.get('user');
        return Response.json({
          ok: true,
          user: {
            id, real_name: `Bot ${id}`, is_bot: true, profile: {},
          },
        });
      }
      const member = /\/members\/(\d+)$/.exec(u.pathname);
      if (member) {
        return Response.json({ user: { id: member[1], username: 'a-bot', bot: true }, roles: [] });
      }
      throw new Error(`unexpected ${url}`);
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  for (const [source, app, other, ids] of [
    ['slack', 'UAPP', 'UOTHER', ['1792576800.000100', '1792576800.000200']],
    ['teams', TEAMS_APP, 'another-app', ['1792576800001', '1792576800002']],
    ['discord', DISCORD_APP, DISCORD_OTHER, ['1430000000000000001', '1430000000000000002']],
  ]) {
    it(`from the first message on, on ${source}, and no other bot's`, async () => {
      const e = env();
      assert.equal((await post(e, source, ids[0], app)).staff, true);
      assert.equal((await post(e, source, ids[1], other)).staff, false);
      const by = new Map(accounts(e).map((a) => [a.user_id, [a.ours, a.ours_by]]));
      assert.deepEqual([by.get(app), by.get(other)], [[1, BY_APP], [null, null]]);
      // On Adobe's side, and still no reply.
      assert.deepEqual(sides(e), [
        { id: ids[0], staff: 1, counted: 0 }, { id: ids[1], staff: 0, counted: 0 },
      ]);
      assert.equal(await unreviewedCount(e), 1);
    });
  }

  it('once Slack can say so: a failed lookup stores nothing, and is asked again', async () => {
    const e = env();
    slackUp = false;
    assert.equal((await post(e, 'slack', '1792576800.000100', 'UAPP')).staff, false);
    assert.deepEqual(accounts(e), [{ user_id: 'UAPP', ours: null, ours_by: null }]);
    // The burst that follows is not held up by asking again and again.
    await post(e, 'slack', '1792576800.000200', 'UAPP');
    assert.equal(authCalls, 1);
    assert.deepEqual(await quiet(() => settleOwnBots(e)), { settled: 0, messages: 0, unknown: 1 });
    slackUp = true;
    assert.deepEqual(await settleOwnBots(e), { settled: 1, messages: 2, unknown: 0 });
    assert.deepEqual(accounts(e), [{ user_id: 'UAPP', ours: 1, ours_by: BY_APP }]);
    assert.deepEqual(sides(e).map((m) => m.staff), [1, 1]);
    assert.equal((await post(e, 'slack', '1792576800.000300', 'UAPP')).staff, true);
  });

  it('without waiting long for a platform that does not answer', async () => {
    const e = env();
    let asked = 0;
    globalThis.fetch = () => {
      asked += 1;
      return new Promise(() => {});
    };
    const soon = (now) => appAccountsSoon(e, 'slack', 'E1', { now, waitMs: 5 });
    assert.equal(await soon(NOW), null);
    assert.equal(await soon(NOW + 1000), null);
    assert.equal(asked, 1);
    assert.equal(await soon(NOW + AGAIN_MS), null);
    assert.equal(asked, 2);
  });

  it('for the message at hand also when D1 fails to keep it', async () => {
    const e = env();
    const DB = {
      prepare: (sql) => e.DB.prepare(sql),
      batch: async () => {
        throw new Error('D1 DB is overloaded');
      },
    };
    const ref = { source: 'teams', tenant: 'tid', userId: TEAMS_APP };
    const claimed = await quiet(() => claimOwn({ ...e, DB }, ref, { kind: 'bot', ours: null }));
    assert.equal(claimed.ours, 1);
    // A person is never the app.
    const person = { kind: 'person' };
    assert.equal(await claimOwn(e, ref, person), person);
  });

  it('the ones written before too, whatever an admin said; the others still wait', async () => {
    const e = env();
    before(e, 'teams', 'tid', TEAMS_APP, { messages: 2 });
    before(e, 'teams', 'tid', 'another-app');
    before(e, 'discord', GUILD, DISCORD_APP, { ours: 0, by: ADA.email });
    before(e, 'slack', 'E1', 'UAPP', { ours: 1, by: ADA.email });
    before(e, 'slack', 'E1', 'UOTHER', { ours: 1, by: ADA.email });
    assert.equal(await unreviewedCount(e), 2);
    assert.deepEqual(await settleOwnBots(e, NOW), { settled: 3, messages: 3, unknown: 0 });
    assert.deepEqual(accounts(e), [
      { user_id: TEAMS_APP, ours: 1, ours_by: BY_APP },
      { user_id: DISCORD_APP, ours: 1, ours_by: BY_APP },
      { user_id: 'UAPP', ours: 1, ours_by: BY_APP },
      { user_id: 'UOTHER', ours: 1, ours_by: ADA.email },
      { user_id: 'another-app', ours: null, ours_by: null },
    ]);
    assert.deepEqual(sides(e).filter((m) => !m.staff).map((m) => m.id), ['another-app-0']);
    assert.equal(await unreviewedCount(e), 1);
    // Settled: nothing left to write.
    assert.deepEqual(await settleOwnBots(e, NOW), { settled: 0, messages: 0, unknown: 0 });
  });

  it('with a message that was being normalized while its account was settled (docs/models/OwnBot.tla)', async () => {
    const e = env();
    before(e, 'teams', 'tid', TEAMS_APP);
    await settleOwnBots(e, NOW);
    // Its author was looked up before, and it is written after.
    e.DB.sqlite.exec('UPDATE messages SET staff = 0');
    assert.deepEqual(await settleOwnBots(e, NOW + RECHECK_MS / 2), {
      settled: 0, messages: 1, unknown: 0,
    });
    // A day on, no such message is left, and none is looked for.
    e.DB.sqlite.exec('UPDATE messages SET staff = 0');
    assert.equal((await settleOwnBots(e, NOW + RECHECK_MS + 1)).messages, 0);
  });

  it('so an agent that watches a thread is not woken by the app\'s posts', async () => {
    const e = env();
    const watched = () => e.queued.filter((q) => q.watched).length;
    for (const id of ['1792576800001', '1792576800002']) {
      e.DB.sqlite.prepare(`INSERT INTO agent_watches (id, watcher, kind, target, url, why, set_at,
          expires_at) VALUES (?, 'slack:E1:C1:1.0', 'thread', ?, 'u', 'w', ?, '2126-01-01T00:00:00Z')`)
        .run(`w${id}`, `teams:tid:G1:19:c:${id}`, AT);
    }
    await post(e, 'teams', '1792576800001', TEAMS_APP);
    assert.equal(watched(), 0);
    await post(e, 'teams', '1792576800002', 'another-app');
    assert.equal(watched(), 1);
  });

  it('and resolved in the admin team\'s inbox, with nothing to say of whose they are', async () => {
    const e = env();
    before(e, 'teams', 'tid', TEAMS_APP);
    before(e, 'teams', 'tid', 'another-app');
    await settleOwnBots(e, NOW);
    const own = requestKey('bot', `teams:tid:${TEAMS_APP}`);
    const other = requestKey('bot', 'teams:tid:another-app');
    const { body } = await call(e, 'GET', '/api/requests');
    const verdict = (key) => body.threads.find((t) => t.thread === key).resolution.verdict;
    assert.deepEqual([verdict(own), verdict(other)], ['resolved', 'open']);
    const { body: { messages, request } } = await call(e, 'GET', `/api/thread?thread=${encodeURIComponent(own)}`);
    assert.deepEqual([request.open, request.status], [false, 'own']);
    assert.match(messages[0].body, /^opspile's own account on Teams/);
    assert.doesNotMatch(messages.map((m) => m.body).join('\n'), /said |external/);
    assert.deepEqual(request.actions.map((a) => a.id), ['alerts', 'look']);
    const { body: list } = await call(e, 'GET', '/api/admin/bots');
    const bot = list.bots.find((b) => b.id === TEAMS_APP);
    assert.deepEqual([bot.own, bot.ours, bot.oursBy, bot.staff], [true, true, null, true]);
  });

  it('and stay so: an admin cannot say otherwise, and can still name them', async () => {
    const e = env();
    const key = `teams:tid:${TEAMS_APP}`;
    // Not settled yet when the admin says so: it is then.
    before(e, 'teams', 'tid', TEAMS_APP);
    const refused = await call(e, 'PUT', '/api/admin/bots', { key, ours: false });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /own account/);
    assert.deepEqual(accounts(e), [{ user_id: TEAMS_APP, ours: 1, ours_by: BY_APP }]);
    assert.deepEqual(sides(e).map((m) => m.staff), [1]);
    assert.equal((await call(e, 'PUT', '/api/admin/bots', { key, ours: false, name: 'x' })).status, 409);
    const named = await call(e, 'PUT', '/api/admin/bots', {
      key, name: 'Support', avatar: 'https://pictures.example/app.png',
    });
    assert.equal(named.status, 200);
    assert.deepEqual([named.body.bot.displayName, named.body.bot.own], ['Support', true]);
    // Said while the platform was down: the cron has the last word.
    before(e, 'slack', 'E1', 'UAPP');
    slackUp = false;
    assert.equal((await call(e, 'PUT', '/api/admin/bots', { key: 'slack:E1:UAPP', ours: false })).status, 200);
    slackUp = true;
    await settleOwnBots(e);
    assert.deepEqual(accounts(e).at(-1), { user_id: 'UAPP', ours: 1, ours_by: BY_APP });
    assert.deepEqual(sides(e).map((m) => m.staff), [1, 1]);
  });
});
