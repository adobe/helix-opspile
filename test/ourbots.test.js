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
import { api, accountAuthor } from '../src/api.js';
import { render } from '../src/channels.js';
import { loadRules, toAuthor } from '../src/lookup.js';
import { plan, refile } from '../src/refile.js';
import { d1 } from './d1.js';
import { fakeBucket, quiet } from './fakes.js';

// Made-up people, bots, ids and messages only.
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada', teams: [{ slug: 'admin' }, { slug: 'helix' }],
};
const BO = {
  id: 2, email: 'bo@staff.example', name: 'Bo', teams: [{ slug: 'helix' }],
};
const THREAD = 'teams:T:19:c:5';
const AT = '2026-10-21T10:00:00Z';
const HELPER = 'teams:T:bot-helper';
const OTHER = 'teams:T:bot-other';
const ENV = { STAFF_DOMAINS: 'staff.example' };

function env() {
  const DB = d1({
    teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix' }],
    people: [
      {
        id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['admin', 'helix'],
      },
      {
        id: 2, email: 'bo@staff.example', name: 'Bo', staff: 1, teams: ['helix'],
      },
    ],
  });
  DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      channel_name, path, root_at, last_at, any_at, messages, updated_at)
    VALUES (?, 'teams', 'T', '19:c', '5', 'acme', 'helix', 'acme support', 'q/5/', ?, ?, ?, 3, ?)`)
    .run(THREAD, AT, AT, AT, AT);
  const account = (id, kind, name, handle = null) => DB.sqlite.prepare(`INSERT INTO identities
      (source, tenant, user_id, kind, name, handle, email, fetched_at)
    VALUES ('teams', 'T', ?, ?, ?, ?, ?, ?)`)
    .run(id, kind, name, handle, kind === 'person' ? `${id}@customer.example` : null, AT);
  account('u-cy', 'person', 'Cy');
  account('bot-helper', 'bot', 'helper-agent', 'helper');
  account('bot-other', 'bot', 'Their Deploy Bot');
  // Mentioned only: it never posted.
  account('bot-quiet', 'bot', null, 'quiet');
  const message = (id, at, author, authorKey) => DB.sqlite.prepare(`INSERT INTO messages (source,
      tenant, channel_id, id, thread, at, staff, counted, author_key, author_kind)
    VALUES ('teams', 'T', '19:c', ?, ?, ?, 0, ?, ?, ?)`)
    .run(id, THREAD, at, Number(author === 'person'), authorKey, author);
  message('5', '2026-10-21T10:00:00Z', 'person', 'teams:T:u-cy');
  message('6', '2026-10-21T10:01:00Z', 'bot', HELPER);
  message('7', '2026-10-21T10:02:00Z', 'bot', OTHER);
  const CHANNELS = fakeBucket();
  const file = (id, at, author) => CHANNELS.put(`q/5/${id}.md`, render({
    source: 'teams', thread: THREAD, id, at, author,
  }, `message ${id}`));
  file('5', '2026-10-21T10:00:00Z', {
    kind: 'person', name: 'Cy', org: 'customer.example', staff: false,
  });
  // Written before anyone said the bot is Adobe's.
  file('6', '2026-10-21T10:01:00Z', {
    kind: 'bot', name: 'helper-agent', org: null, staff: false,
  });
  file('7', '2026-10-21T10:02:00Z', {
    kind: 'bot', name: 'Their Deploy Bot', org: null, staff: false,
  });
  return {
    DB, CHANNELS, ...ENV, MS_TENANT_ID: 'T',
  };
}

const call = async (e, who, method, path, body) => {
  const res = await api(
    new Request(`https://opspile.test${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }),
    e,
    new URL(`https://opspile.test${path}`),
    { viewer: who },
  );
  return { status: res.status, body: await res.json() };
};
const sides = async (e) => Object.fromEntries((await call(e, ADA, 'GET', `/api/thread?thread=${THREAD}`))
  .body.messages.map((m) => [m.id, m.author.staff]));

describe('Adobe\'s bots', () => {
  it('count as staff, with no mail address to say so', () => {
    assert.equal(toAuthor(ENV, { kind: 'bot', name: 'b' }).staff, false);
    assert.equal(toAuthor(ENV, { kind: 'bot', name: 'b', ours: 1 }).staff, true);
    assert.equal(toAuthor(ENV, { kind: 'bot', name: 'b', ours: 0 }).staff, false);
    // A Discord bot with a staff role stays staff, whatever an admin said.
    assert.equal(toAuthor(ENV, {
      kind: 'bot', name: 'b', staff: 1, ours: 0,
    }).staff, true);
  });

  it('move the messages a bot wrote before to the side an admin said, and leave the rest', () => {
    const bot = { kind: 'bot', name: 'b', staff: false };
    const account = (ours, extra = {}) => ({ account_kind: 'bot', ours, ...extra });
    assert.deepEqual(accountAuthor(ENV, bot, account(1)), { ...bot, staff: true });
    assert.deepEqual(accountAuthor(ENV, { ...bot, staff: true }, account(0)), bot);
    // Nobody decided: as its frontmatter says.
    assert.equal(accountAuthor(ENV, bot, account(null)), bot);
    assert.equal(accountAuthor(ENV, { ...bot, staff: true }, account(null)).staff, true);
    // A person's message, or a bot's without an account, is not a bot's to move.
    const person = { kind: 'person', name: 'p', staff: false };
    assert.equal(accountAuthor(ENV, person, { account_kind: 'person', ours: 1 }), person);
    assert.equal(accountAuthor(ENV, bot, {}), bot);
    // The name an admin gave it, whether or not anybody said whose it is.
    assert.deepEqual(accountAuthor(ENV, bot, account(null, { display_name: 'Helper' })), { ...bot, name: 'Helper' });
    assert.deepEqual(accountAuthor(ENV, bot, account(1, { display_name: 'Helper' })), {
      ...bot, name: 'Helper', staff: true,
    });
    assert.equal(accountAuthor(ENV, person, { account_kind: 'person', display_name: 'x' }), person);
  });

  it('go by the name an admin gave them, a person by theirs', () => {
    assert.equal(toAuthor(ENV, { kind: 'bot', name: 'b-agent', display_name: 'B' }).name, 'B');
    assert.equal(toAuthor(ENV, { kind: 'bot', name: 'b-agent' }).name, 'b-agent');
    assert.equal(toAuthor(ENV, { kind: 'person', name: 'p', display_name: 'x' }).name, 'p');
  });

  it('are named and pictured by the admin team, their messages written before too', async () => {
    const e = env();
    const put = (body) => quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', { key: HELPER, ...body }));
    assert.equal((await call(e, BO, 'PUT', '/api/admin/bots', { key: HELPER, name: 'Helper' })).status, 403);
    assert.equal((await put({ avatar: 'http://pictures.example/helper.png' })).status, 400);
    assert.equal((await put({ avatar: 'data:image/png;base64,AA==' })).status, 400);
    assert.equal((await put({ name: 7 })).status, 400);
    assert.equal((await put({ name: 'x'.repeat(81) })).status, 400);
    assert.equal((await quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', {
      key: 'teams:T:u-cy', name: 'Cy',
    }))).status, 404);
    const r = await put({ name: ' Helper ', avatar: 'https://pictures.example/helper.png' });
    assert.equal(r.status, 200);
    const { bot } = r.body;
    assert.deepEqual([bot.name, bot.displayName, bot.displayAvatar, bot.ours], [
      'helper-agent', 'Helper', 'https://pictures.example/helper.png', null,
    ]);
    const thread = async () => Object.fromEntries((await call(e, ADA, 'GET', `/api/thread?thread=${THREAD}`))
      .body.messages.map((m) => [m.id, [m.author.name, m.avatar]]));
    assert.deepEqual(await thread(), {
      5: ['Cy', null], 6: ['Helper', 'https://pictures.example/helper.png'], 7: ['Their Deploy Bot', null],
    });
    assert.deepEqual(e.DB.rows('SELECT id, author FROM messages ORDER BY id'), [
      { id: '5', author: null }, { id: '6', author: 'Helper' }, { id: '7', author: null },
    ]);
    // Who it is stays as it was, and the name stays when that is said.
    const ours = await put({ ours: true });
    assert.deepEqual([ours.body.bot.ours, ours.body.bot.displayName], [true, 'Helper']);
    // Empty: the platform's again.
    const back = await put({ name: '', avatar: null });
    assert.deepEqual([back.body.bot.displayName, back.body.bot.displayAvatar], [null, null]);
    assert.deepEqual((await thread())[6], ['helper-agent', null]);
    assert.deepEqual(e.DB.rows("SELECT author FROM messages WHERE id = '6'"), [{ author: 'helper-agent' }]);
  });

  it('are listed for the admin team, those that posted last first', async () => {
    const e = env();
    assert.equal((await call(e, BO, 'GET', '/api/admin/bots')).status, 403);
    const { status, body } = await call(e, ADA, 'GET', '/api/admin/bots');
    assert.equal(status, 200);
    const rows = body.bots.map((b) => [b.name, b.source, b.messages, b.threads, b.ours, b.staff]);
    assert.deepEqual(rows, [
      ['Their Deploy Bot', 'teams', 1, 1, null, false],
      ['helper-agent', 'teams', 1, 1, null, false],
      [null, 'teams', 0, 0, null, false],
    ]);
    const helper = body.bots.find((b) => b.key === HELPER);
    assert.deepEqual([helper.id, helper.handle, helper.channel, helper.org, helper.latest], [
      'bot-helper', 'helper', 'acme support', 'acme', '2026-10-21T10:01:00Z',
    ]);
    // People are not bots.
    assert.ok(!body.bots.some((b) => b.key === 'teams:T:u-cy'));
  });

  it('show their latest messages, where they were posted, to the admin team', async () => {
    const e = env();
    const said = (id, at, preview) => e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant,
        channel_id, id, thread, at, staff, counted, deleted, author_key, author_kind, preview)
      VALUES ('teams', 'T', '19:c', ?, ?, ?, 0, 0, ?, ?, 'bot', ?)`)
      .run(id, THREAD, at, Number(id === '9'), HELPER, preview);
    said('8', '2026-10-21T10:03:00Z', 'Added 1 guest.');
    said('9', '2026-10-21T10:04:00Z', 'Gone.');
    said('10', '2026-10-21T10:05:00Z', 'Removed 1 guest.');
    said('11', '2026-10-21T10:06:00Z', 'Renamed the channel.');
    assert.equal((await call(e, BO, 'GET', `/api/admin/bot?key=${HELPER}`)).status, 403);
    assert.equal((await call(e, ADA, 'GET', '/api/admin/bot?key=teams:T:nobody')).status, 404);
    assert.equal((await call(e, ADA, 'GET', '/api/admin/bot?key=teams:T:u-cy')).status, 404);
    const { status, body } = await call(e, ADA, 'GET', `/api/admin/bot?key=${HELPER}`);
    assert.equal(status, 200);
    assert.equal(body.bot.key, HELPER);
    // The latest three, the deleted one left out.
    assert.deepEqual(body.recent.map((m) => [m.id, m.preview]), [
      ['11', 'Renamed the channel.'], ['10', 'Removed 1 guest.'], ['8', 'Added 1 guest.'],
    ]);
    assert.deepEqual([body.recent[0].thread, body.recent[0].team, body.recent[0].channel], [
      THREAD, 'helix', 'acme support',
    ]);
  });

  it('are said to be Adobe\'s by the admin team, which moves their messages to Adobe\'s side', async () => {
    const e = env();
    assert.deepEqual(await sides(e), { 5: false, 6: false, 7: false });
    assert.equal((await call(e, BO, 'PUT', '/api/admin/bots', { key: HELPER, ours: true })).status, 403);
    assert.equal((await call(e, ADA, 'PUT', '/api/admin/bots', { key: HELPER })).status, 400);
    assert.equal((await call(e, ADA, 'PUT', '/api/admin/bots', { key: HELPER, ours: 'yes' })).status, 400);
    assert.equal((await call(e, ADA, 'PUT', '/api/admin/bots', { key: 'nope', ours: true })).status, 400);
    // A person is not a bot to flag.
    assert.equal((await call(e, ADA, 'PUT', '/api/admin/bots', { key: 'teams:T:u-cy', ours: true })).status, 404);
    const r = await quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', { key: HELPER, ours: true }));
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.bot.ours, r.body.bot.staff, r.body.bot.oursBy], [true, true, 'ada@staff.example']);
    assert.deepEqual(await sides(e), { 5: false, 6: true, 7: false });
    assert.deepEqual(e.DB.rows('SELECT id, staff, counted FROM messages ORDER BY id'), [
      { id: '5', staff: 0, counted: 1 },
      { id: '6', staff: 1, counted: 0 },
      { id: '7', staff: 0, counted: 0 },
    ]);
    // Taken back: on the customer's side again, the messages it wrote meanwhile too.
    await e.CHANNELS.put('q/5/6.md', render({
      source: 'teams',
      thread: THREAD,
      id: '6',
      at: '2026-10-21T10:01:00Z',
      author: {
        kind: 'bot', name: 'helper-agent', org: null, staff: true,
      },
    }, 'message 6'));
    const back = await quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', { key: HELPER, ours: false }));
    assert.deepEqual([back.body.bot.ours, back.body.bot.staff], [false, false]);
    assert.deepEqual(await sides(e), { 5: false, 6: false, 7: false });
    assert.deepEqual(e.DB.rows("SELECT staff FROM messages WHERE id = '6'"), [{ staff: 0 }]);
    // Kept, with who said it.
    assert.deepEqual(e.DB.rows("SELECT ours, ours_by FROM identities WHERE user_id = 'bot-helper'"), [
      { ours: 0, ours_by: 'ada@staff.example' },
    ]);
  });

  it('wait in the admin team\'s inbox until an admin says whose they are, if they posted', async () => {
    const e = env();
    const open = async () => (await call(e, ADA, 'GET', '/api/admin/requests?count=1')).body.open;
    // The two that posted; the one only mentioned changes nothing in the inbox.
    assert.equal(await open(), 2);
    assert.equal((await call(e, ADA, 'GET', '/api/admin/teams')).body.requests, 2);
    await quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', { key: HELPER, ours: true }));
    assert.equal(await open(), 1);
    // External is an answer too.
    await quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', { key: OTHER, ours: false }));
    assert.equal(await open(), 0);
    // Only posting alerts is not whose it is.
    e.DB.sqlite.exec("UPDATE identities SET ours = NULL WHERE user_id = 'bot-other'");
    await quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', { key: OTHER, alerts: true }));
    assert.equal(await open(), 1);
  });

  it('only post alerts, as an admin says: the threads they started are re-filed as alerts', async () => {
    const e = env();
    e.DB.sqlite.prepare(`INSERT INTO rules (id, target, priority, field, pattern, value)
      VALUES (1, 'team', 100, 'name', '^acme', 'helix'), (2, 'org', 100, 'name', '^acme', 'acme')`).run();
    e.DB.sqlite.prepare(`INSERT INTO channels (source, tenant, channel_id, name, fetched_at)
      VALUES ('teams', 'T', '19:c', 'acme support', ?)`).run(AT);
    // A thread the other bot started, and a person's reply to it; the person's thread stays theirs.
    const ALERT = 'teams:T:19:c:8';
    e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
        kind, channel_name, path, root_at, any_at, messages, updated_at, vectorized_through)
      VALUES (?, 'teams', 'T', '19:c', '8', 'acme', 'helix', 'channel', 'acme support', 'q/8/', ?, ?, 2, ?, ?)`)
      .run(ALERT, AT, AT, AT, AT);
    const message = (id, authorKey, kind) => e.DB.sqlite.prepare(`INSERT INTO messages (source,
        tenant, channel_id, id, thread, at, staff, counted, author_key, author_kind)
      VALUES ('teams', 'T', '19:c', ?, ?, ?, 0, ?, ?, ?)`)
      .run(id, ALERT, AT, Number(kind === 'person'), authorKey, kind);
    message('8', OTHER, 'bot');
    message('9', 'teams:T:u-cy', 'person');
    const queued = [];
    e.NORMALIZE = { send: async (body) => queued.push(body) };
    assert.equal((await call(e, ADA, 'PUT', '/api/admin/bots', { key: OTHER, alerts: 'yes' })).status, 400);
    const r = await quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', { key: OTHER, alerts: true }));
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.bot.alerts, r.body.bot.ours, r.body.refile], [true, null, 1]);
    // Its channel is re-filed, every thread of it, and nothing moves but the kind.
    assert.deepEqual(queued.map((q) => [q.refile.channelId, q.refile.threads.length]), [['19:c', 2]]);
    assert.equal((await plan(e, await loadRules(e))).length, 1);
    await quiet(() => refile(e, queued[0].refile));
    assert.deepEqual(e.DB.rows('SELECT thread, team, kind, vectorized_through FROM threads ORDER BY thread'), [
      {
        thread: THREAD, team: 'helix', kind: 'channel', vectorized_through: null,
      },
      {
        thread: ALERT, team: 'helix', kind: 'alert', vectorized_through: AT,
      },
    ]);
    // Filed as the rules and the bots say: nothing left to move.
    assert.deepEqual(await plan(e, await loadRules(e)), []);
    // Said again: nothing to re-file.
    const again = await quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', { key: OTHER, alerts: true }));
    assert.equal(again.body.refile, undefined);
    assert.equal(queued.length, 1);
    // Taken back: a conversation again.
    await quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', { key: OTHER, alerts: false }));
    await quiet(() => refile(e, queued[1].refile));
    assert.deepEqual(e.DB.rows(`SELECT kind FROM threads WHERE thread = '${ALERT}'`), [{ kind: 'channel' }]);
  });

  it('may be messaged by the agents, as the admin team says: an Adobe Slack bot, in a channel of Adobe\'s it is in', async () => {
    const e = { ...env(), SLACK_BOT_TOKEN: 'xoxb-made-up' };
    e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, fetched_at)
      VALUES ('slack', 'E1', 'UHELPER', 'bot', 'helper-claude', ?), ('slack', 'E1', 'B0NOUSER', 'bot', 'webhook', ?)`)
      .run(AT, AT);
    const BOT = 'slack:E1:UHELPER';
    const channels = {
      C0ASKHELP: { name: 'ask-helper', is_member: false, members: ['UHELPER', 'UAPP'] },
      C0PRIVATE: {
        name: 'private-one', is_member: false, is_private: true, members: ['UHELPER'],
      },
      C0SHARED1: {
        name: 'with-a-customer', is_member: true, is_ext_shared: true, members: ['UHELPER'],
      },
      C0EMPTY01: { name: 'without-it', is_member: true, members: ['UAPP'] },
    };
    const calls = [];
    const { fetch } = globalThis;
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      const method = u.pathname.split('/').pop();
      const c = channels[u.searchParams.get('channel')];
      calls.push(method);
      const answer = (body) => new Response(JSON.stringify(body));
      if (!c) {
        return answer({ ok: false, error: 'channel_not_found' });
      }
      if (method === 'conversations.join') {
        c.is_member = true;
        return answer({ ok: true });
      }
      if (method === 'conversations.members') {
        return answer({ ok: true, members: c.members, response_metadata: { next_cursor: '' } });
      }
      return answer({ ok: true, channel: { id: u.searchParams.get('channel'), ...c } });
    };
    try {
      const put = (body) => quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', { key: BOT, ...body }));
      // Only Adobe's.
      let r = await put({ askable: true, channel: 'C0ASKHELP' });
      assert.equal(r.status, 400);
      assert.match(r.body.error, /Adobe's first/);
      assert.deepEqual(calls, []);
      // A bot without a user of its own cannot be mentioned.
      r = await quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', {
        key: 'slack:E1:B0NOUSER', ours: true, askable: true, channel: 'C0ASKHELP',
      }));
      assert.equal(r.status, 400);
      assert.match(r.body.error, /user of their own/);
      // Nor a Teams bot.
      r = await quiet(() => call(e, ADA, 'PUT', '/api/admin/bots', {
        key: HELPER, ours: true, askable: true, channel: 'C0ASKHELP',
      }));
      assert.equal(r.status, 400);
      for (const [channel, why] of [
        ['C0UNKNOWN', /invite it there first/],
        ['C0PRIVATE', /not in #private-one/],
        ['C0SHARED1', /shared outside Adobe/],
        ['C0EMPTY01', /the bot is not in #without-it/],
        ['nonsense', /its id/],
      ]) {
        // eslint-disable-next-line no-await-in-loop
        r = await put({ ours: true, askable: true, channel });
        assert.equal(r.status, 400, channel);
        assert.match(r.body.error, why, channel);
      }
      // Nothing was changed by a refusal.
      assert.equal(e.DB.rows('SELECT ours, askable FROM identities WHERE user_id = \'UHELPER\'')[0].ours, null);
      // A link to the channel does; the app joins a public channel it is not in.
      r = await put({
        ours: true, askable: true, channel: 'https://example.slack.com/archives/C0ASKHELP/p1700000000000100', about: '  Knows the deploy pipelines.  ',
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(calls.includes('conversations.join'));
      assert.deepEqual(
        e.DB.rows('SELECT askable, ask_channel, ask_about, ask_by FROM identities WHERE user_id = \'UHELPER\''),
        [{
          askable: 1, ask_channel: 'C0ASKHELP', ask_about: 'Knows the deploy pipelines.', ask_by: ADA.email,
        }],
      );
      assert.equal(r.body.bot.askable, true);
      // The note alone changes without asking Slack.
      calls.length = 0;
      r = await put({ about: 'Knows the deploy pipelines, and the runbooks.' });
      assert.equal(r.status, 200);
      assert.deepEqual(calls, []);
      assert.equal(r.body.bot.askAbout, 'Knows the deploy pipelines, and the runbooks.');
      assert.equal(r.body.bot.askChannel, 'C0ASKHELP');
      // Not Adobe's any more: none may message it.
      r = await put({ ours: false });
      assert.equal(r.status, 200);
      assert.equal(r.body.bot.askable, false);
      // The channel and the note stay for the next time.
      r = await put({ ours: true, askable: true });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.bot.askable, true);
      assert.equal(r.body.bot.askAbout, 'Knows the deploy pipelines, and the runbooks.');
      // Only the admin team says so.
      r = await quiet(() => call(e, BO, 'PUT', '/api/admin/bots', { key: BOT, askable: false }));
      assert.equal(r.status, 403);
    } finally {
      globalThis.fetch = fetch;
    }
  });
});
