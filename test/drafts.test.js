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
import {
  afterEach, beforeEach, describe, it,
} from 'node:test';
import { api, inbox, MAX_READ_MEMBERS } from '../src/api.js';
import { render } from '../src/channels.js';
import {
  AGENT_EMAIL, discardDraft, entryOf, saveDraft,
} from '../src/drafts.js';
import { changeOf, pruneDraftUndo, UNDO_SECONDS } from '../src/draftevents.js';
import { seal } from '../src/post.js';
import { d1 } from './d1.js';
import { fakeBucket } from './fakes.js';
import { teamsOf } from '../src/shares.js';

// Made-up keys, ids and people only.
const KEY = Buffer.alloc(32, 7).toString('base64url');
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada', teams: [{ slug: 'helix' }],
};
const BO = {
  id: 2, email: 'bo@staff.example', name: 'Bo', teams: [{ slug: 'helix' }],
};
const EVE = {
  id: 3, email: 'eve@staff.example', name: 'Eve', teams: [{ slug: 'other' }],
};
// Not Adobe's, and on no team.
const OUT = {
  id: 4, email: 'out@partner.example', name: 'Out', teams: [],
};
const ROOT = 'slack:E1:C1:1.1';
const FOLLOW = 'slack:E1:C1:2.1';

function env() {
  const DB = d1({
    teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'other', name: 'Other' }],
    people: [
      {
        id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['helix'],
      },
      {
        id: 2, email: 'bo@staff.example', name: 'Bo', staff: 1, teams: ['helix'],
      },
      {
        id: 3, email: 'eve@staff.example', name: 'Eve', staff: 1, teams: ['other'],
      },
    ],
  });
  for (const [thread, root] of [[ROOT, '1.1'], [FOLLOW, '2.1']]) {
    DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      path, root_at, last_at, any_at, messages, updated_at) VALUES (?, 'slack', 'E1', 'C1', ?,
      'acme', 'helix', ?, '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z',
      1, '2026-10-21T10:00:00Z')`).run(thread, root, `p/${root}/`);
    DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff,
      counted, author_key) VALUES ('slack', 'E1', 'C1', ?, ?, '2026-10-21T10:00:00Z', 0, 1,
      'slack:E1:U9')`).run(root, thread);
  }
  const notified = [];
  const ROOMS = {
    idFromName: (n) => n,
    get: (team) => ({
      fetch: async (u, init) => {
        notified.push({ team, ...JSON.parse(init.body) });
        return new Response(null, { status: 204 });
      },
    }),
  };
  return {
    DB,
    ROOMS,
    CHANNELS: fakeBucket(),
    notified,
    TOKEN_KEY: KEY,
    STAFF_DOMAINS: 'staff.example',
  };
}

const call = (e, who, method, path, body) => api(
  new Request(`https://opspile.test${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }),
  e,
  new URL(`https://opspile.test${path}`),
  { viewer: who },
);
const draftOf = async (e, who, thread = ROOT) => (await (await call(e, who, 'GET', `/api/draft?thread=${encodeURIComponent(thread)}`)).json()).draft;

describe('shared drafts', () => {
  it('finds a thread\'s entry, its members and teams in one query', async () => {
    const e = env();
    e.DB.sqlite.exec(`UPDATE threads SET logical_thread = '${ROOT}' WHERE thread = '${FOLLOW}';
      INSERT INTO channel_teams (source, channel_id, team, added_at)
        VALUES ('slack', 'C1', 'other', '2026-10-22'), ('slack', 'C2', 'other', '2026-10-22')`);
    const asked = [];
    const prepare = e.DB.prepare.bind(e.DB);
    const counted = { ...e, DB: { ...e.DB, prepare: (sql) => asked.push(sql) && prepare(sql) } };
    const entry = await entryOf(counted, FOLLOW);
    assert.equal(asked.length, 1);
    assert.deepEqual(entry, {
      key: ROOT,
      org: 'acme',
      team: 'helix',
      source: 'slack',
      tenant: 'E1',
      channel_id: 'C1',
      thread: FOLLOW,
      teams: await teamsOf(e, {
        team: 'helix', source: 'slack', channel_id: 'C1', thread: FOLLOW,
      }),
      follows: [],
      keys: [ROOT, FOLLOW],
    });
    assert.deepEqual(entry.teams, ['helix', 'other']);
    assert.deepEqual((await entryOf(e, ROOT)).keys, [ROOT, FOLLOW]);
    assert.equal(await entryOf(e, 'slack:E1:C1:9.9'), null);
    assert.equal(await entryOf(e, null), null);
  });

  it('keeps one draft per thread, which the whole team sees', async () => {
    const e = env();
    assert.equal(await draftOf(e, ADA), null);
    const res = await call(e, ADA, 'PUT', '/api/draft', {
      thread: ROOT, text: 'Looking into it, @Cy', mentions: [{ id: 'U9', name: 'Cy' }], base: null,
    });
    assert.equal(res.status, 200);
    const saved = (await res.json()).draft;
    assert.equal(saved.body, 'Looking into it, @Cy');
    assert.deepEqual(saved.mentions, [{ id: 'U9', name: 'Cy' }]);
    assert.deepEqual(saved.by, { id: 1, name: 'Ada' });
    assert.deepEqual(e.notified, [{ team: 'helix', type: 'draft', thread: ROOT }]);

    // A colleague sees it, and changes it from that version.
    assert.equal((await draftOf(e, BO)).body, 'Looking into it, @Cy');
    const again = await call(e, BO, 'PUT', '/api/draft', { thread: ROOT, text: 'Fixed in 1.2', base: saved.updated_at });
    assert.equal(again.status, 200);
    const changed = (await again.json()).draft;
    assert.deepEqual(changed.by, { id: 2, name: 'Bo' });
    assert.equal(changed.created_at, saved.created_at);
    assert.ok(changed.updated_at > saved.updated_at);
    assert.equal(e.DB.rows('SELECT * FROM drafts').length, 1);
  });

  it('names who saved it as their card does, where their row has no name', async () => {
    const e = env();
    // Bo's row without a name, as a row made from a mail address alone; his Slack account names
    // him. Ada has neither: her mail address's start does.
    e.DB.sqlite.exec(`UPDATE people SET name = NULL WHERE id IN (1, 2);
      INSERT INTO identities (source, tenant, user_id, kind, name, person, fetched_at)
        VALUES ('slack', 'E1', 'U2', 'person', 'Bo Lund', 2, '2026-10-21T10:00:00Z')`);
    const res = await call(e, { ...BO, name: null }, 'PUT', '/api/draft', { thread: ROOT, text: 'Fixed in 1.2', base: null });
    assert.equal(res.status, 200);
    assert.deepEqual((await draftOf(e, ADA)).by, { id: 2, name: 'Bo Lund' });
    e.DB.sqlite.exec('UPDATE drafts SET person = 1');
    assert.deepEqual((await draftOf(e, BO)).by, { id: 1, name: 'ada' });
  });

  it('does not bring back a draft that was discarded meanwhile', async () => {
    const e = env();
    const first = (await (await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'one', base: null })).json()).draft;
    await call(e, BO, 'DELETE', '/api/draft', { thread: ROOT, base: first.updated_at });
    // A save from the draft that is gone: nothing is saved, and the answer says so.
    const res = await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'two', base: first.updated_at });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.deepEqual([body.conflict, body.draft], [true, null]);
    assert.equal(e.DB.rows('SELECT * FROM drafts').length, 0);
    // Saving it as a new draft is a decision of its own, as is Undo of a discard.
    assert.equal((await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'two', base: null })).status, 200);
  });

  it('does not overwrite a draft somebody changed meanwhile', async () => {
    const e = env();
    const first = (await (await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'one', base: null })).json()).draft;
    // Bo started without a draft: his save would overwrite Ada's.
    let res = await call(e, BO, 'PUT', '/api/draft', { thread: ROOT, text: 'two', base: null });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.conflict, true);
    assert.equal(body.draft.body, 'one');
    // He saw it and chose to overwrite.
    res = await call(e, BO, 'PUT', '/api/draft', { thread: ROOT, text: 'two', base: first.updated_at });
    assert.equal(res.status, 200);
    // Ada's stale version cannot discard it either.
    res = await call(e, ADA, 'DELETE', '/api/draft', { thread: ROOT, base: first.updated_at });
    assert.equal(res.status, 409);
    assert.equal((await draftOf(e, ADA)).body, 'two');
  });

  it('is shared with the teams a channel is shared with, and tells all their rooms', async () => {
    const e = env();
    assert.equal((await call(e, EVE, 'PUT', '/api/draft', { thread: ROOT, text: 'x', base: null })).status, 404);
    e.DB.sqlite.exec(`INSERT INTO channel_teams (source, channel_id, team, added_at)
      VALUES ('slack', 'C1', 'other', '2026-10-21T10:00:00Z')`);
    const res = await call(e, EVE, 'PUT', '/api/draft', { thread: ROOT, text: 'From the other team', base: null });
    assert.equal(res.status, 200);
    assert.deepEqual(e.notified.map((n) => n.team).sort(), ['helix', 'other']);
    assert.equal((await draftOf(e, ADA)).body, 'From the other team');
    // A read goes to the room of the inbox it was read in.
    e.notified.length = 0;
    const read = await call(e, EVE, 'POST', '/api/read', { thread: ROOT, at: '2026-10-21T10:00:00Z', team: 'other' });
    assert.equal(read.status, 204);
    assert.deepEqual(e.notified.map((n) => n.team), ['other']);
  });

  it('discards a draft', async () => {
    const e = env();
    const d = (await (await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'one', base: null })).json()).draft;
    const res = await call(e, BO, 'DELETE', '/api/draft', { thread: ROOT, base: d.updated_at });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).discarded, true);
    assert.equal(await draftOf(e, ADA), null);
    assert.equal((await (await call(e, BO, 'DELETE', '/api/draft', { thread: ROOT })).json()).discarded, false);
  });

  it('tells the thread agent who discarded its draft', async () => {
    const e = env();
    const told = [];
    e.AGENT_CHANNELS = 'C1';
    e.AGENTS = {
      idFromName: (name) => name,
      get: (name) => ({
        async __unsafe_ensureInitialized() {
          told.push(['init', name]);
        },
        async discarded(note) {
          told.push([name, note]);
          return { ok: true };
        },
      }),
    };
    e.DB.sqlite.prepare("INSERT INTO people (id, email, name, staff) VALUES (91, ?, 'opspile agent', 0)")
      .run(AGENT_EMAIL);
    e.DB.sqlite.prepare(`INSERT INTO drafts (thread, body, person, created_at, updated_at)
      VALUES (?, 'Hi Cy', 91, '2026-10-21T10:01:00Z', '2026-10-21T10:01:00Z')`).run(ROOT);
    const res = await call(e, BO, 'DELETE', '/api/draft', { thread: ROOT, base: '2026-10-21T10:01:00Z' });
    assert.equal((await res.json()).discarded, true);
    assert.deepEqual(told, [['init', ROOT], [ROOT, { by: 'Bo', body: 'Hi Cy', version: '2026-10-21T10:01:00Z' }]]);
    // A colleague's draft is not the agent's business.
    await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'Mine', base: null });
    assert.equal((await (await call(e, BO, 'DELETE', '/api/draft', { thread: ROOT })).json()).discarded, true);
    assert.equal(told.length, 2);
  });

  describe('sources', () => {
    const PAGE = 'https://docs.example.org/purge';
    const SOURCES = [{ url: PAGE, title: 'Purging', quote: 'Purged at once' }];
    const save = async (e, who, body) => (await call(e, who, 'PUT', '/api/draft', { thread: ROOT, ...body })).json();
    const look = (e, who, url = PAGE) => call(e, who, 'GET', `/api/draft/source?thread=${encodeURIComponent(ROOT)}&url=${encodeURIComponent(url)}`);

    it('go with the draft, stay when a person edits it, and are replaced when given', async () => {
      const e = env();
      const first = (await save(e, ADA, { text: 'one', base: null, sources: SOURCES })).draft;
      assert.deepEqual(first.sources, SOURCES);
      const edited = (await save(e, BO, { text: 'two', base: first.updated_at })).draft;
      assert.deepEqual(edited.sources, SOURCES);
      const none = (await save(e, BO, { text: 'three', base: edited.updated_at, sources: [] })).draft;
      assert.deepEqual(none.sources, []);
    });

    it('move with a draft into its group', async () => {
      const e = env();
      await save(e, ADA, { text: 'one', base: null, sources: SOURCES });
      const { updated_at: base } = await draftOf(e, ADA);
      e.DB.sqlite.prepare('UPDATE threads SET logical_thread = ? WHERE thread = ?').run(FOLLOW, ROOT);
      assert.deepEqual((await save(e, BO, { text: 'two', base })).draft.sources, SOURCES);
    });

    it('refuse an address a browser should not open, and save nothing', async () => {
      const e = env();
      const res = await call(e, ADA, 'PUT', '/api/draft', {
        thread: ROOT, text: 'one', base: null, sources: [{ url: 'ftp://docs.example.org/' }],
      });
      assert.equal(res.status, 400);
      assert.equal(await draftOf(e, ADA), null);
    });

    it('are not in the inbox list', async () => {
      const e = env();
      await save(e, ADA, { text: 'one', base: null, sources: SOURCES });
      const { threads } = await inbox(e, BO, 'helix');
      const { draft } = threads.find((t) => t.thread === ROOT);
      assert.equal(draft.preview, 'one');
      assert.equal(draft.sources, undefined);
    });

    it('are looked at for the people who see the draft, and nothing else is fetched', async (t) => {
      const e = env();
      const fetched = [];
      t.mock.method(globalThis, 'fetch', async (url) => {
        fetched.push(url);
        return new Response('<h1>x</h1>', { headers: { 'content-type': 'text/html' } });
      });
      await save(e, ADA, { text: 'one', base: null, sources: SOURCES });
      assert.equal((await look(e, OUT)).status, 404);
      assert.equal((await look(e, BO, 'https://elsewhere.example.org/')).status, 404);
      assert.deepEqual(fetched, []);
      assert.deepEqual(await (await look(e, BO)).json(), { view: 'frame', url: PAGE });
      assert.deepEqual(fetched, [PAGE]);
    });

    it('that are messages are the messages opspile has, and never fetched', async (t) => {
      const e = env();
      const fetched = [];
      t.mock.method(globalThis, 'fetch', async (url) => {
        fetched.push(url);
        return new Response('<h1>x</h1>', { headers: { 'content-type': 'text/html' } });
      });
      // A message in another of the team's channels (Slack's ids: the links name them).
      const CHANNEL = 'C0AAAAAAAA1';
      const THREAD = `slack:E1:${CHANNEL}:1700000000.000001`;
      const message = `https://acme.slack.com/archives/${CHANNEL}/p1700000000000002?thread_ts=1700000000.000001`;
      const gone = `https://acme.slack.com/archives/${CHANNEL}/p1700000000000009`;
      e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org,
        team, path, any_at, updated_at) VALUES (?, 'slack', 'E1', ?, '1700000000.000001', 'acme',
        'helix', 'p/', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z')`).run(THREAD, CHANNEL);
      e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author,
        author_key, preview) VALUES ('slack', 'E1', ?, '1700000000.000002', ?,
        '2026-10-21T10:00:00Z', 'Cy', 'slack:E1:U9', 'It is down.')`).run(CHANNEL, THREAD);
      await save(e, ADA, {
        text: 'one', base: null, sources: [{ url: message, title: 'Cy' }, { url: gone, title: 'Gone' }],
      });
      assert.deepEqual(await (await look(e, BO, message)).json(), {
        view: 'message',
        url: message,
        message: {
          source: 'slack',
          channel: CHANNEL,
          id: '1700000000.000002',
          thread: THREAD,
          at: '2026-10-21T10:00:00Z',
          author: 'Cy',
          authorKey: 'slack:E1:U9',
          preview: 'It is down.',
        },
      });
      const none = await (await look(e, BO, gone)).json();
      assert.equal(none.view, 'none');
      assert.match(none.reason, /Slack message/);
      assert.deepEqual(fetched, []);
    });
  });

  it('is only for the team that owns the channel to write', async () => {
    const e = env();
    await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'one', base: null });
    assert.equal((await call(e, OUT, 'GET', `/api/draft?thread=${ROOT}`)).status, 404);
    // Everyone on a team sees every thread, so its draft, but writes only in their own teams'.
    assert.equal((await draftOf(e, EVE)).body, 'one');
    assert.equal((await call(e, EVE, 'PUT', '/api/draft', { thread: ROOT, text: 'x', base: null })).status, 404);
    assert.equal((await call(e, EVE, 'DELETE', '/api/draft', { thread: ROOT })).status, 404);
    const admin = { ...EVE, teams: [{ slug: 'admin' }] };
    assert.equal((await draftOf(e, admin)).body, 'one');
    assert.equal((await call(e, admin, 'PUT', '/api/draft', { thread: ROOT, text: 'x', base: null })).status, 404);
    // Viewing as someone else is read-only.
    const as = { ...BO, readonly: true, viewer: { id: 9, name: 'Admin' } };
    assert.equal((await call(e, as, 'PUT', '/api/draft', { thread: ROOT, text: 'x', base: null })).status, 403);
    assert.equal((await call(e, as, 'DELETE', '/api/draft', { thread: ROOT })).status, 403);
  });

  it('refuses empty and overlong drafts', async () => {
    const e = env();
    assert.equal((await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: '  \n', base: null })).status, 400);
    assert.equal((await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'x'.repeat(8001), base: null })).status, 400);
  });

  it('follows a thread into its group', async () => {
    const e = env();
    await call(e, ADA, 'PUT', '/api/draft', { thread: FOLLOW, text: 'on the follow-up', base: null });
    // The follow-up is re-threaded into ROOT's group: the draft shows on the entry.
    e.DB.sqlite.prepare('UPDATE threads SET logical_thread = ? WHERE thread = ?').run(ROOT, FOLLOW);
    const d = await draftOf(e, BO, ROOT);
    assert.equal(d.body, 'on the follow-up');
    const { threads } = await inbox(e, BO, 'helix');
    assert.equal(threads.length, 1);
    assert.equal(threads[0].draft.preview, 'on the follow-up');
    // Saving it again moves it to the group's key; there is still one.
    await call(e, BO, 'PUT', '/api/draft', { thread: ROOT, text: 'merged', base: d.updated_at });
    assert.deepEqual(e.DB.rows('SELECT thread, body FROM drafts'), [{ thread: ROOT, body: 'merged' }]);
  });

  it('opens a folded thread as its group, not on its own', async () => {
    const e = env();
    e.DB.sqlite.prepare('UPDATE threads SET logical_thread = ? WHERE thread = ?').run(ROOT, FOLLOW);
    for (const key of [FOLLOW, ROOT]) {
      // eslint-disable-next-line no-await-in-loop
      const data = await (await call(e, BO, 'GET', `/api/thread?thread=${key}`)).json();
      assert.equal(data.thread.thread, ROOT);
      assert.deepEqual(data.members.map((m) => m.thread).sort(), [ROOT, FOLLOW]);
    }
    // A group whose first thread is gone shows the asked thread alone.
    e.DB.sqlite.prepare('UPDATE threads SET logical_thread = ? WHERE thread = ?').run('slack:E1:C1:0.1', FOLLOW);
    const alone = await (await call(e, BO, 'GET', `/api/thread?thread=${FOLLOW}`)).json();
    assert.equal(alone.thread.thread, FOLLOW);
    assert.deepEqual(alone.members.map((m) => m.thread), [FOLLOW]);
  });

  it('gives the header each folded post\'s link and the technologies the thread shows', async () => {
    const e = env();
    e.DB.sqlite.prepare('UPDATE threads SET logical_thread = ? WHERE thread = ?').run(ROOT, FOLLOW);
    e.DB.sqlite.prepare('UPDATE messages SET permalink = \'https://s.example/p\' || id').run();
    const open = async () => (await call(e, BO, 'GET', `/api/thread?thread=${ROOT}`)).json();
    let data = await open();
    assert.deepEqual(data.members.map((m) => [m.thread, m.permalink]), [
      [ROOT, 'https://s.example/p1.1'], [FOLLOW, 'https://s.example/p2.1'],
    ]);
    // Nothing at the channel's level: what the members' labels say, and none yet.
    assert.deepEqual(data.tech, []);
    assert.deepEqual(data.thread_tech, []);
    // Once a member is labeled again, what the labels say.
    e.DB.sqlite.prepare(`INSERT INTO labels (thread, labeled_through, model, labeled_at, tech)
      VALUES (?, '', 'clef', '', '{"akamai":0.85}'), (?, '', 'clef', '', '{}')`).run(FOLLOW, ROOT);
    data = await open();
    assert.deepEqual(data.thread_tech, [{ tech: 'akamai', p: 0.85 }]);
    // A thread on its own needs no list of posts.
    e.DB.sqlite.prepare('UPDATE threads SET logical_thread = NULL').run();
    data = await open();
    assert.equal(data.members[0].permalink, undefined);
  });

  it('reads the latest posts of a very large group, with its first and the asked one', async () => {
    const e = env();
    // An alert channel folds thousands of posts into one entry; every post is a folder, and an
    // invocation may make 10,000 calls: reading them all answered 500.
    const n = MAX_READ_MEMBERS + 3;
    const insert = e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id,
      root_id, org, team, path, root_at, last_at, any_at, messages, updated_at, logical_thread)
      VALUES (?, 'slack', 'E1', 'C1', ?, 'acme', 'helix', ?, ?, ?, ?, 1, ?, ?)`);
    const keyOf = (i) => `slack:E1:C1:${10 + i}.1`;
    await e.CHANNELS.put('p/1.1/1.1.md', render({
      source: 'slack', thread: ROOT, id: '1.1', at: '2026-10-21T10:00:00Z',
    }, 'the first alert'));
    for (let i = 0; i < n; i += 1) {
      const root = `${10 + i}.1`;
      const at = new Date(Date.parse('2026-10-22T00:00:00Z') + i * 60000).toISOString();
      insert.run(keyOf(i), root, `p/${root}/`, at, at, at, at, ROOT);
      // eslint-disable-next-line no-await-in-loop
      await e.CHANNELS.put(`p/${root}/${root}.md`, render({
        source: 'slack', thread: keyOf(i), id: root, at,
      }, `alert ${i}`));
    }
    const listed = [];
    const { list } = e.CHANNELS;
    e.CHANNELS.list = (opts) => {
      listed.push(opts.prefix);
      return list(opts);
    };
    const res = await call(e, BO, 'GET', `/api/thread?thread=${keyOf(0)}`);
    assert.equal(res.status, 200);
    const data = await res.json();
    // Every member is named; the messages of MAX_READ_MEMBERS of them are read.
    assert.equal(data.members.length, n + 1);
    assert.equal(listed.length, MAX_READ_MEMBERS);
    assert.equal(data.earlier_posts, n + 1 - MAX_READ_MEMBERS);
    // Which ones, so the page says where posts are missing: the oldest but the first and asked.
    const out = data.members.flatMap((m, i) => (m.left_out ? [i] : []));
    assert.equal(out.length, data.earlier_posts);
    assert.deepEqual([out[0], out.at(-1)], [2, data.earlier_posts + 1]);
    const bodies = data.messages.map((m) => m.body);
    // The group's first post, the asked one (the oldest alert) and the latest.
    assert.equal(bodies[0], 'the first alert');
    assert.equal(bodies[1], 'alert 0');
    assert.equal(bodies.at(-1), `alert ${n - 1}`);
    assert.ok(!bodies.includes('alert 1'));
    // A small group reads every post.
    assert.equal((await (await call(e, BO, 'GET', `/api/thread?thread=${FOLLOW}`)).json())
      .earlier_posts, 0);
  });

  it('marks threads with a draft in the inbox and the thread', async () => {
    const e = env();
    await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: `long ${'x'.repeat(200)}`, base: null });
    const { threads } = await inbox(e, BO, 'helix');
    const root = threads.find((t) => t.thread === ROOT);
    assert.deepEqual(root.draft.by, { id: 1, name: 'Ada' });
    assert.equal(root.draft.preview.length, 140);
    assert.equal(threads.find((t) => t.thread === FOLLOW).draft, null);
    const res = await call(e, BO, 'GET', `/api/thread?thread=${ROOT}`);
    assert.equal((await res.json()).draft.body.length, 205);
  });

  describe('sending', () => {
    const real = globalThis.fetch;
    beforeEach(() => {
      globalThis.fetch = async (url) => {
        if (String(url).endsWith('/chat.postMessage')) {
          return Response.json({ ok: true, ts: '1.9' });
        }
        throw new Error(`unexpected ${url}`);
      };
    });
    afterEach(() => {
      globalThis.fetch = real;
    });
    const connect = async (e, person) => e.DB.sqlite.prepare(`INSERT INTO user_tokens (person,
      platform, user_id, access_token, scope, updated_at) VALUES (?, 'slack', 'U1', ?, 'chat:write',
      '2026-10-21T10:00:00Z')`).run(person, await seal(e, 'xoxp-made-up'));

    it('says whom it mentions who may never see it, with its link', async () => {
      const e = env();
      await connect(e, 2);
      // Eve has never posted: the answer suggests a personal reminder.
      e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, person,
        fetched_at) VALUES ('slack', 'E1', 'U3', 'person', 'Eve', 3, '2026-10-21T10:00:00Z')`).run();
      const res = await call(e, BO, 'POST', '/api/post', { thread: ROOT, text: 'Can you look, @Eve?', mentions: ['U3'] });
      const data = await res.json();
      assert.equal(res.status, 200, JSON.stringify(data));
      assert.deepEqual(data.reminders.map((r) => [r.name, r.why]), [['Eve', 'quiet']]);
      assert.equal(data.permalink, 'https://slack.com/archives/C1/p19?thread_ts=1.1&cid=C1');
      // Nobody mentioned: nothing to say.
      const plain = await (await call(e, BO, 'POST', '/api/post', { thread: ROOT, text: 'one' })).json();
      assert.equal(plain.reminders, undefined);
    });

    it('uses up the draft it was written from', async () => {
      const e = env();
      await connect(e, 2);
      const d = (await (await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'one', base: null })).json()).draft;
      const res = await call(e, BO, 'POST', '/api/post', { thread: ROOT, text: 'one', draft: d.updated_at });
      assert.equal(res.status, 200);
      assert.equal(await draftOf(e, ADA), null);
    });

    it('keeps a draft that changed, or that the reply was not written from', async () => {
      const e = env();
      await connect(e, 2);
      const d = (await (await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'one', base: null })).json()).draft;
      await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'two', base: d.updated_at });
      await call(e, BO, 'POST', '/api/post', { thread: ROOT, text: 'one', draft: d.updated_at });
      assert.equal((await draftOf(e, ADA)).body, 'two');
      await call(e, BO, 'POST', '/api/post', { thread: ROOT, text: 'something else' });
      assert.equal((await draftOf(e, ADA)).body, 'two');
    });

    it('posts as the opspile app where Post messages is on, for the thread\'s teams', async () => {
      const e = { ...env(), SLACK_BOT_TOKEN: 'xoxb-made-up' };
      const off = await call(e, BO, 'POST', '/api/post/app', { thread: ROOT, text: 'one' });
      assert.equal(off.status, 409);
      const asBot = async (who) => (await (await call(e, who, 'GET', `/api/thread?thread=${ROOT}`)).json()).can_post_as_bot;
      assert.equal(await asBot(BO), false);
      e.DB.sqlite.prepare(`INSERT INTO agent_tool_switches (tool, scope, target, enabled,
        changed_by, changed_at) VALUES ('post_message', 'channel', 'C1', 1, 'Ada',
        '2026-10-21T10:00:00Z')`).run();
      // The thread says so, for its teams' staff, and not when viewing as someone.
      assert.equal(await asBot(BO), true);
      assert.equal(await asBot({ ...BO, readonly: true, viewer: { id: 1, name: 'Ada' } }), false);
      const elsewhere = await call(e, EVE, 'POST', '/api/post/app', { thread: ROOT, text: 'one' });
      assert.equal(elsewhere.status, 404);
      const d = (await (await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'one', base: null })).json()).draft;
      // No personal account needed: it goes out with the bot token.
      const res = await call(e, BO, 'POST', '/api/post/app', { thread: ROOT, text: 'one', draft: d.updated_at });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        ok: true, platform: 'slack', id: '1.9', text: 'one',
      });
      assert.equal(await draftOf(e, ADA), null);
    });

    describe('what became of the agent\'s drafts', () => {
      const AGENT = 91;
      /** An env where the agent saved `text` as the draft, and Bo may post as himself. */
      const withDraft = async (text = 'Purges take up to 5 minutes.') => {
        const e = { ...env(), SLACK_BOT_TOKEN: 'xoxb-made-up' };
        await connect(e, 2);
        e.DB.sqlite.prepare("INSERT INTO people (id, email, name, staff) VALUES (?, ?, 'opspile agent', 0)")
          .run(AGENT, AGENT_EMAIL);
        const draft = { thread: ROOT, text, base: null };
        const res = await saveDraft(e, { id: AGENT }, draft, () => true);
        return { e, d: (await res.json()).draft };
      };
      const events = (e) => e.DB.rows(`SELECT action, how, by_agent, origin_agent, changed,
        hash IS NOT NULL AS hashed, org, team, draft FROM draft_events ORDER BY id`);

      it('records a draft the agent saved and a person sent as it was', async () => {
        const { e, d } = await withDraft();
        await call(e, BO, 'POST', '/api/post', { thread: ROOT, text: d.body, draft: d.updated_at });
        assert.deepEqual(events(e), [{
          action: 'saved', how: null, by_agent: 1, origin_agent: 1, changed: null, hashed: 0, org: 'acme', team: 'helix', draft: d.created_at,
        }, {
          action: 'sent', how: 'me', by_agent: 0, origin_agent: 1, changed: 0, hashed: 0, org: 'acme', team: 'helix', draft: d.created_at,
        }]);
      });

      it('says how much was changed, in the reply box or saved over first', async () => {
        let { e, d } = await withDraft();
        await call(e, BO, 'POST', '/api/post', { thread: ROOT, text: 'Purges take up to 10 minutes.', draft: d.updated_at });
        // One word of six.
        assert.equal(events(e).at(-1).changed, 0.167);
        ({ e, d } = await withDraft());
        const edited = (await (await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'Purges take a minute.', base: d.updated_at })).json()).draft;
        e.DB.sqlite.prepare(`INSERT INTO agent_tool_switches (tool, scope, target, enabled,
          changed_by, changed_at) VALUES ('post_message', 'channel', 'C1', 1, 'Ada', '2026-10-21T10:00:00Z')`).run();
        // Ada's version, sent as it is, is compared with what the agent proposed.
        await call(e, BO, 'POST', '/api/post/app', { thread: ROOT, text: edited.body, draft: edited.updated_at });
        const sent = events(e).at(-1);
        assert.deepEqual([sent.action, sent.how, sent.origin_agent], ['sent', 'app', 1]);
        assert.ok(sent.changed > 0.5);
      });

      it('tells a person\'s discard from the agent\'s, and an Undo from a new draft', async () => {
        const { e, d } = await withDraft();
        await call(e, BO, 'DELETE', '/api/draft', { thread: ROOT, base: d.updated_at });
        assert.deepEqual(events(e).at(-1), {
          action: 'discarded', how: null, by_agent: 0, origin_agent: 1, changed: null, hashed: 1, org: 'acme', team: 'helix', draft: d.created_at,
        });
        // Undo saves the same text again: the discard is gone, and the draft is still the agent's.
        const back = (await (await call(e, BO, 'PUT', '/api/draft', { thread: ROOT, text: d.body, base: null })).json()).draft;
        assert.equal(back.created_at, d.created_at);
        assert.equal(back.origin, AGENT);
        assert.deepEqual(events(e).map((v) => v.action), ['saved', 'saved']);
        // The agent withdraws it.
        await discardDraft(e, { id: AGENT }, { thread: ROOT, base: back.updated_at }, () => true);
        assert.deepEqual([events(e).at(-1).action, events(e).at(-1).by_agent], ['discarded', 1]);
        // Another person's new draft is theirs, even with the same text, after the Undo's time.
        const later = (await (await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: d.body, base: null })).json()).draft;
        assert.notEqual(later.created_at, d.created_at);
        assert.equal(events(e).at(-1).origin_agent, 0);
      });

      it('compares a draft edited, discarded and brought back with what the agent proposed', async () => {
        const { e, d } = await withDraft('one two three');
        const edited = (await (await call(e, BO, 'PUT', '/api/draft', { thread: ROOT, text: 'one two four', base: d.updated_at })).json()).draft;
        await call(e, BO, 'DELETE', '/api/draft', { thread: ROOT, base: edited.updated_at });
        // What the agent proposed is kept for the Undo, and only while it can come.
        assert.equal(e.DB.rows('SELECT * FROM draft_undo').length, 1);
        assert.deepEqual(await pruneDraftUndo(e), { pruned: 0 });
        // Undo: the same text again, from no draft.
        const back = (await (await call(e, BO, 'PUT', '/api/draft', { thread: ROOT, text: 'one two four', base: null })).json()).draft;
        assert.equal(back.origin, AGENT);
        await call(e, BO, 'POST', '/api/post', { thread: ROOT, text: back.body, draft: back.updated_at });
        const sent = events(e).at(-1);
        assert.deepEqual([sent.action, sent.origin_agent, sent.changed], ['sent', 1, 0.333]);
        // What was kept for the Undo is gone with it.
        assert.deepEqual(e.DB.rows('SELECT * FROM draft_undo'), []);
      });

      it('keeps what the agent proposed for an Undo for the Undo\'s time only', async () => {
        const { e, d } = await withDraft('one two three');
        const edited = (await (await call(e, BO, 'PUT', '/api/draft', { thread: ROOT, text: 'one two four', base: d.updated_at })).json()).draft;
        await call(e, BO, 'DELETE', '/api/draft', { thread: ROOT, base: edited.updated_at });
        const later = Date.now() + (UNDO_SECONDS + 1) * 1000;
        assert.deepEqual(await pruneDraftUndo(e, later), { pruned: 1 });
        // A draft discarded as its origin proposed it, or by its origin, needs nothing kept.
        const again = await withDraft('one two three');
        await call(again.e, BO, 'DELETE', '/api/draft', { thread: ROOT, base: again.d.updated_at });
        const own = (await (await call(again.e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'mine', base: null })).json()).draft;
        const over = (await (await call(again.e, BO, 'PUT', '/api/draft', { thread: ROOT, text: 'theirs', base: own.updated_at })).json()).draft;
        await call(again.e, ADA, 'DELETE', '/api/draft', { thread: ROOT, base: over.updated_at });
        assert.deepEqual(again.e.DB.rows('SELECT * FROM draft_undo'), []);
      });

      it('offers a manager to let the agent post, after the third of its drafts they sent in the channel', async () => {
        const BOSS = { ...BO, teams: [{ slug: 'helix', role: 'manager' }] };
        const { e } = await withDraft();
        /** Bo sends the agent's next draft (the first is there), and what the post answers. */
        const sendOne = async (who = BOSS, text = 'Purges take up to 5 minutes.') => {
          let d = await draftOf(e, who);
          if (!d) {
            const mine = { thread: ROOT, text, base: null };
            const saved = await saveDraft(e, { id: AGENT }, mine, () => true);
            d = (await saved.json()).draft;
          }
          return (await call(e, who, 'POST', '/api/post', { thread: ROOT, text: 'sent', draft: d.updated_at })).json();
        };
        // Bo (who manages nothing here) sends two of the agent's drafts, and one of Ada's.
        assert.equal((await sendOne(BO)).postingOffer, undefined);
        assert.equal((await sendOne(BO)).postingOffer, undefined);
        await call(e, ADA, 'PUT', '/api/draft', { thread: ROOT, text: 'mine', base: null });
        assert.equal((await sendOne(BOSS)).postingOffer, undefined);
        // The agent's third: still no question, as he may not switch it.
        assert.equal((await sendOne(BO)).postingOffer, undefined);
        // As a manager of the channel's team, he is asked.
        assert.deepEqual((await sendOne()).postingOffer, { channel: 'C1', team: 'helix', sent: 4 });
        // Not without the platform's bot, nor where the channel or its team has it on already,
        // nor where the channel was switched off on purpose.
        const { SLACK_BOT_TOKEN: token } = e;
        delete e.SLACK_BOT_TOKEN;
        assert.equal((await sendOne()).postingOffer, undefined);
        e.SLACK_BOT_TOKEN = token;
        const sw = (scope, target, on) => e.DB.sqlite.prepare(`INSERT OR REPLACE INTO agent_tool_switches
          (tool, scope, target, enabled, changed_by, changed_at) VALUES ('post_message', ?, ?, ?, 'Ada',
          '2026-10-21T10:00:00Z')`).run(scope, target, on);
        sw('channel', 'C1', 0);
        assert.equal((await sendOne()).postingOffer, undefined);
        e.DB.sqlite.exec('DELETE FROM agent_tool_switches');
        sw('team', 'helix', 1);
        assert.equal((await sendOne()).postingOffer, undefined);
        e.DB.sqlite.exec('DELETE FROM agent_tool_switches');
        assert.equal((await sendOne()).postingOffer.sent, 8);
        // The admin team is asked too; not once they said no there.
        const ADMIN = { ...BO, teams: [{ slug: 'helix' }, { slug: 'admin' }] };
        assert.equal((await sendOne(ADMIN)).postingOffer.channel, 'C1');
        await call(e, BOSS, 'PUT', '/api/settings', { postingDeclined: ['C1'] });
        assert.equal((await sendOne()).postingOffer, undefined);
      });
    });
  });
});

describe('a sent draft\'s changes', () => {
  it('count the words changed, over the longer text', () => {
    assert.equal(changeOf('Purges take 5 minutes.', ' Purges  take\n5 minutes. '), 0);
    assert.equal(changeOf('Purges take 5 minutes.', 'Purges take 10 minutes.'), 0.25);
    assert.equal(changeOf('one two', 'one two three four'), 0.5);
    assert.equal(changeOf('', 'anything'), 1);
    assert.equal(changeOf('a b c', 'x y z'), 1);
  });
});

describe('own messages', () => {
  /** A reply in ROOT's folder, by `person` (a known person's id, or null). */
  const reply = async (e, id, person) => {
    const at = `2026-10-21T10:0${id}:00Z`;
    e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff,
      counted, person) VALUES ('slack', 'E1', 'C1', ?, ?, ?, 1, 1, ?)`).run(`1.${id}`, ROOT, at, person);
    await e.CHANNELS.put(`p/1.1/1.${id}.md`, render({
      source: 'slack', thread: ROOT, id: `1.${id}`, at,
    }, `reply ${id}`));
  };
  const mine = async (e, who) => {
    const { messages } = await (await call(e, who, 'GET', `/api/thread?thread=${ROOT}`)).json();
    return Object.fromEntries(messages.map((m) => [m.id, m.mine]));
  };

  it('says which messages the viewer posted, also when an admin views as them', async () => {
    const e = env();
    await reply(e, 2, 1); // Ada
    await reply(e, 3, 2); // Bo
    await reply(e, 4, null); // nobody known
    assert.deepEqual(await mine(e, ADA), { 1.2: true, 1.3: false, 1.4: false });
    assert.deepEqual(await mine(e, BO), { 1.2: false, 1.3: true, 1.4: false });
    // "View as" Bo: `viewer()` makes Bo the viewer, read-only.
    assert.deepEqual(await mine(e, { ...BO, readonly: true, viewer: { id: 1, name: 'Ada' } }), {
      1.2: false, 1.3: true, 1.4: false,
    });
  });
});
