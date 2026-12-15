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
import { parse } from '../src/channels.js';
import { rethread } from '../src/rethread.js';
import {
  requestOf, runBackfill, slackBackfillKey, sweepBackfills,
} from '../src/backfill.js';
import {
  labelThread, MAX_QUESTIONS, QUESTIONS, queueRelabel, setTitle, TITLER,
} from '../src/label.js';
import { askForTitle } from '../src/agent/stub.js';
import { getChannel, resetSlackDomains } from '../src/lookup.js';
import {
  consume, processKey, recordBots, teamsEventMarkdown,
} from '../src/normalizer.js';
import { d1 } from './d1.js';
import { questionKeys } from '../src/techid.js';
import { forgetWatched } from '../src/agent/watches.js';
import { forgetMembers } from '../src/slackowner.js';
import { fakeArtifacts, fakeBucket, quiet } from './fakes.js';

// Made-up ids, names and domains only.
const RULES = [
  {
    id: 1, target: 'org', priority: 100, source: null, field: 'name', pattern: '^aem-(.+)$', value: '$1',
  },
  {
    id: 2, target: 'team', priority: 100, source: null, field: 'name', pattern: '^aem-', value: 'helix',
  },
];
const PEOPLE = [{
  id: 7, email: 'ada@staff.example', name: 'Ada Staff', staff: 1, teams: ['helix'],
}];
const USERS = {
  U1: {
    id: 'U1',
    name: 'alove',
    real_name: 'Ada',
    profile: { email: 'ada@staff.example', display_name: 'Countess' },
    team_id: 'T1',
  },
  U2: {
    id: 'U2',
    real_name: 'Cy',
    profile: { email: 'cy@customer.example', title: 'CTO' },
    team_id: 'T9',
    is_restricted: true,
  },
  UB: {
    id: 'UB', real_name: 'Helper Bot', is_bot: true, profile: {}, team_id: 'T1',
  },
};

function env(raw, extra = {}) {
  const queued = [];
  return {
    queued,
    NORMALIZE: { send: async (body, options) => queued.push({ body, options }) },
    ...extra,
    RAW: fakeBucket(Object.fromEntries(
      Object.entries(raw).map(([k, v]) => [k, JSON.stringify(v)]),
    )),
    CHANNELS: fakeBucket(),
    DB: d1({ rules: RULES, people: PEOPLE, teams: [{ slug: 'helix', name: 'Helix' }] }),
    SLACK_BOT_TOKEN: 'xoxb-made-up',
    STAFF_DOMAINS: 'staff.example',
  };
}

const NOW_ISO = '2026-10-21T12:00:00Z';
const event = (e) => ({
  type: 'event_callback', enterprise_id: 'E1', team_id: 'T1', event_id: 'Ev', event: e,
});

describe('processKey', () => {
  const realFetch = globalThis.fetch;
  let calls;
  let channelInfo;
  let teamDown;
  beforeEach(() => {
    calls = [];
    teamDown = false;
    channelInfo = { id: 'C1', name: 'aem-acme', context_team_id: 'T1' };
    resetSlackDomains();
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      calls.push(u.pathname);
      if (u.pathname === '/api/conversations.info') {
        return Response.json({ ok: true, channel: channelInfo });
      }
      if (u.pathname === '/api/team.info') {
        if (teamDown) {
          return Response.json({ ok: false, error: 'internal_error' });
        }
        const domains = { T1: 'acme-support', T2: 'acme-internal' };
        const domain = domains[u.searchParams.get('team')];
        return Response.json(domain ? { ok: true, team: { id: u.searchParams.get('team'), domain } }
          : { ok: false, error: 'team_not_found' });
      }
      if (u.pathname === '/api/conversations.replies') {
        return Response.json({
          ok: true,
          messages: [
            { user: 'U2', ts: '1.1', text: 'root from history' },
            {
              user: 'U2', ts: '1.2', text: 'a reply', thread_ts: '1.1',
            },
          ],
        });
      }
      if (u.pathname === '/api/files.info') {
        const id = u.searchParams.get('file');
        return Response.json(id === 'F1' ? {
          ok: true,
          file: {
            id: 'F1',
            name: 'flow.pdf',
            title: 'Quiz flow',
            mimetype: 'application/pdf',
            filetype: 'pdf',
            permalink: 'https://example.slack.com/files/U2/F1/flow.pdf',
            url_private: 'https://files.slack.com/files-pri/T1-F1/flow.pdf',
            shares: { private: { C9: [{ preview: 'another channel' }] } },
          },
        } : { ok: false, error: 'file_not_found' });
      }
      if (u.pathname === '/api/users.info') {
        const user = USERS[u.searchParams.get('user')];
        return Response.json(user ? { ok: true, user } : { ok: false, error: 'user_not_found' });
      }
      throw new Error(`unexpected ${url}`);
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('asks for the copies of a message\'s files, where there is a bucket for them', async () => {
    const key = 'slack/E1/C1/2026/10/21/1792584000.000100-Ev1.json';
    const raw = {
      [key]: event({
        type: 'message',
        channel: 'C1',
        user: 'U2',
        ts: '1792584000.000100',
        text: 'See attached',
        files: [{ name: 'a.txt', permalink: 'https://acme.slack.com/files/U2/F1/a.txt' }],
      }),
    };
    const withBucket = env(raw, { FILES: {} });
    await processKey(withBucket, key);
    assert.ok(withBucket.queued.some((q) => q.body.files === 'slack:E1:C1:1792584000.000100'));
    const without = env(raw);
    await processKey(without, key);
    assert.ok(!without.queued.some((q) => q.body.files));
  });

  it('files a shared channel under the older Slack org whose app is in it', async () => {
    forgetMembers();
    const key = 'slack/E2/C1/2026/10/21/1792584000.000100-Ev1.json';
    const theirs = {
      ...event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1792584000.000100', text: 'hello',
      }),
      enterprise_id: 'E2',
      is_ext_shared_channel: true,
    };
    const apps = {
      SLACK_APPS: JSON.stringify([{ name: 'corp', tenants: ['E2'], clientId: 'c' }]),
      SLACK_CORP_BOT_TOKEN: 'xoxb-corp',
    };
    // The first app is in the channel: the younger org's copy of it is not filed.
    channelInfo = { ...channelInfo, is_member: true };
    const e = env({ [key]: theirs }, apps);
    assert.deepEqual(await processKey(e, key), {
      key, result: 'skip', reason: 'an older Slack org has this channel',
    });
    assert.equal(e.CHANNELS.objects.size, 0);
    // Not in it: the younger org files it under its own tenant.
    forgetMembers();
    channelInfo = { ...channelInfo, is_member: false };
    const f = env({ [key]: theirs }, apps);
    assert.equal((await processKey(f, key)).result, 'upsert');
    assert.ok(f.DB.rows('SELECT thread FROM threads').some((t) => t.thread.startsWith('slack:E2:C1:')));
  });

  it('writes a Slack message as markdown with a normalized author', async () => {
    const key = 'slack/E1/C1/2026/10/21/1792584000.000100-Ev1.json';
    const e = env({
      [key]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1792584000.000100', text: '*help* <@U1>',
      }),
    });
    const r = await processKey(e, key);
    assert.deepEqual([r.result, r.org, r.team], ['upsert', 'acme', 'helix']);
    const path = 'channels/acme/helix/slack-C1/1792584000.000100/1792584000.000100.md';
    const { meta, body } = parse(e.CHANNELS.objects.get(path).body);
    assert.equal(body, '**help** @Ada Staff');
    assert.deepEqual(meta.author, {
      kind: 'person', name: 'Cy', org: 'customer.example', staff: false,
    });
    assert.deepEqual(meta.raw, [key]);
    const [who] = e.DB.rows("SELECT title, guest FROM identities WHERE user_id = 'U2'");
    assert.deepEqual([who.title, who.guest], ['CTO', 1]);
  });

  it('counts a bot an admin said is Adobe\'s as staff, from its next message on', async () => {
    const at = (n) => `1792584000.00030${n}`;
    const key = (n) => `slack/E1/C1/2026/10/21/${at(n)}-Ev${n}.json`;
    const bot = (n) => event({
      type: 'message', subtype: 'bot_message', channel: 'C1', bot_id: 'B1', bot_profile: { name: 'Helper' }, ts: at(n), text: 'Done.',
    });
    const e = env({ [key(1)]: bot(1), [key(2)]: bot(2) });
    const author = (n) => parse(e.CHANNELS.objects.get(`channels/acme/helix/slack-C1/${at(n)}/${at(n)}.md`).body).meta.author;
    await processKey(e, key(1));
    assert.deepEqual(author(1), {
      kind: 'bot', name: 'Helper', org: null, staff: false,
    });
    // Its first message wrote its account, so the admin page lists it.
    assert.deepEqual(e.DB.rows("SELECT kind, name, ours FROM identities WHERE user_id = 'B1'"), [
      { kind: 'bot', name: 'Helper', ours: null },
    ]);
    e.DB.sqlite.exec("UPDATE identities SET ours = 1 WHERE user_id = 'B1'");
    await processKey(e, key(2));
    assert.equal(author(2).staff, true);
    assert.deepEqual(e.DB.rows('SELECT id, staff, counted FROM messages ORDER BY id'), [
      { id: at(1), staff: 0, counted: 0 },
      { id: at(2), staff: 1, counted: 0 },
    ]);
  });

  it('files the threads a bot that only posts alerts starts as alerts, in a conversation channel', async () => {
    const at = (n) => `1792584000.00040${n}`;
    const key = (n) => `slack/E1/C1/2026/10/21/${at(n)}-Ev${n}.json`;
    const bot = (n, thread) => event({
      type: 'message', subtype: 'bot_message', channel: 'C1', bot_id: 'B1', bot_profile: { name: 'Monitor' }, ts: at(n), text: 'CPU high.', ...(thread ? { thread_ts: at(thread) } : {}),
    });
    const person = (n, thread) => event({
      type: 'message', channel: 'C1', user: 'U2', ts: at(n), text: 'Looking.', ...(thread ? { thread_ts: at(thread) } : {}),
    });
    // An alert, a person's reply to it, a person's question and the bot's reply to that.
    const notified = [];
    const ROOMS = {
      idFromName: (n) => n,
      get: () => ({
        fetch: async (u, init) => {
          notified.push(JSON.parse(init.body));
          return new Response(null, { status: 204 });
        },
      }),
    };
    const e = env({
      [key(1)]: bot(1), [key(2)]: person(2, 1), [key(3)]: person(3), [key(4)]: bot(4, 3),
    }, { AI: {}, ROOMS });
    await processKey(e, key(1));
    const [{ author_key: bot1 }] = e.DB.rows(`SELECT author_key FROM messages WHERE id = '${at(1)}'`);
    // Not yet: its first alert is a conversation's, as the channel's are.
    assert.deepEqual(e.DB.rows('SELECT kind FROM threads'), [{ kind: 'channel' }]);
    e.DB.sqlite.prepare("UPDATE identities SET alerts = 1 WHERE source || ':' || tenant || ':' || user_id = ?").run(bot1);
    e.queued.length = 0;
    notified.length = 0;
    for (const n of [1, 2, 3, 4]) {
      // eslint-disable-next-line no-await-in-loop
      await processKey(e, key(n));
    }
    assert.deepEqual(e.DB.rows('SELECT root_id, kind FROM threads ORDER BY root_id'), [
      { root_id: at(1), kind: 'alert' },
      { root_id: at(3), kind: 'channel' },
    ]);
    // The room hears which are alerts': an inbox that lists none need not reload for them.
    assert.deepEqual(notified.filter((n) => n.type === 'thread').map((n) => [n.thread.endsWith(at(1)), Boolean(n.alert)]), [
      [true, true], [true, true], [false, false], [false, false],
    ]);
    // Clef labels only the person's conversation; the alert gets its title when it is re-threaded.
    const labels = e.queued.filter((q) => q.body.label).map((q) => q.body.label);
    assert.ok(labels.length > 0);
    assert.ok(labels.every((t) => t.endsWith(at(3))), labels.join(' '));
  });

  it('groups a mirrored firing and its all-clear in a mixed signal channel, not the next firing', async () => {
    const e = env({}, { SIGNALS: d1({ migrations: new URL('../signals/migrations/', import.meta.url) }) });
    const rule = 'Queue wait above 30 seconds on shard 42';
    const add = async (seconds, bot, state) => {
      const ts = `${1792584000 + seconds}.000111`;
      const key = `slack/E1/C1/2026/10/21/${ts}-Ev${seconds}.json`;
      const title = `${state} [Monitor] API (prod) - ${rule}`;
      const msg = bot === 'B1' ? { text: `ERROR - ${rule}\nSample: 84 seconds` }
        : { text: '', attachments: [{ title, text: '<https://status.example|Status>' }] };
      await e.RAW.put(key, JSON.stringify(event({
        type: 'message', subtype: 'bot_message', channel: 'C1', bot_id: bot, ts, ...msg,
      })));
      await processKey(e, key);
      return `slack:E1:C1:${ts}`;
    };
    const first = await add(0, 'B1');
    const copy = await add(5, 'B2', ':boom:');
    const clear = await add(1200, 'B2', ':white_check_mark:');
    const next = await add(3600, 'B2', ':boom:');
    const end = await add(3900, 'B2', ':white_check_mark:');
    const [{ team }] = e.DB.rows('SELECT team FROM threads LIMIT 1');
    e.SIGNALS.sqlite.prepare(`INSERT INTO sources (id, scope, kind, name, channel, created_at, updated_at)
      VALUES ('s1', ?, 'channel', 'Signals', 'slack:E1:C1', 'now', 'now')`).run(`team:${team}`);
    // The jobs may run backwards. The first bot edits the firing to say it recovered in place.
    e.DB.sqlite.prepare('UPDATE messages SET title = ?, edited = 1 WHERE thread = ?')
      .run(`RESOLVED - ${rule}`, first);
    for (const key of [end, next, clear, copy, first]) {
      // eslint-disable-next-line no-await-in-loop
      await rethread(e, key);
    }
    assert.deepEqual(e.DB.rows('SELECT logical_thread, logical_via FROM threads ORDER BY root_at'), [
      { logical_thread: null, logical_via: null },
      { logical_thread: first, logical_via: 'monitor' },
      { logical_thread: first, logical_via: 'monitor' },
      { logical_thread: null, logical_via: null },
      { logical_thread: next, logical_via: 'monitor' },
    ]);
    const [{ path, root_id: id }] = e.DB.rows('SELECT path, root_id FROM threads WHERE thread = ?', clear);
    assert.equal(parse(await (await e.CHANNELS.get(`${path}${id}.md`)).text()).meta.logicalThread, first);
    assert.equal((await rethread(e, clear)).result, 'unchanged');
  });

  it('keeps a Slack bot\'s picture, and writes the name an admin gave it', async () => {
    const at = (n) => `1792584000.00050${n}`;
    const key = (n) => `slack/E1/C1/2026/10/21/${at(n)}-Ev${n}.json`;
    const icon = (n) => `https://pictures.example/helper-${n}.png`;
    const bot = (n) => event({
      type: 'message',
      subtype: 'bot_message',
      channel: 'C1',
      bot_id: 'B3',
      bot_profile: { name: 'Helper', icons: { image_36: icon(36), image_72: icon(72) } },
      ts: at(n),
      text: 'Done.',
    });
    const e = env({ [key(1)]: bot(1), [key(2)]: bot(2), [key(3)]: bot(3) });
    const author = (n) => parse(e.CHANNELS.objects.get(`channels/acme/helix/slack-C1/${at(n)}/${at(n)}.md`).body).meta.author;
    // Written before by a bot's account without a picture: its next message gives it one.
    e.DB.sqlite.exec(`INSERT INTO identities (source, tenant, user_id, kind, name, fetched_at)
      VALUES ('slack', 'E1', 'B3', 'bot', 'Helper', '2026-10-01T00:00:00Z')`);
    await processKey(e, key(1));
    assert.deepEqual(e.DB.rows("SELECT avatar FROM identities WHERE user_id = 'B3'"), [{ avatar: icon(72) }]);
    // A picture it has is kept.
    e.DB.sqlite.exec("UPDATE identities SET avatar = 'https://pictures.example/kept.png' WHERE user_id = 'B3'");
    await processKey(e, key(2));
    assert.deepEqual(e.DB.rows("SELECT avatar FROM identities WHERE user_id = 'B3'"), [
      { avatar: 'https://pictures.example/kept.png' },
    ]);
    assert.equal(author(2).name, 'Helper');
    e.DB.sqlite.exec("UPDATE identities SET display_name = 'Helper Agent' WHERE user_id = 'B3'");
    await processKey(e, key(3));
    assert.equal(author(3).name, 'Helper Agent');
  });

  it('keeps an admin\'s say on a bot user when the account is looked up again', async () => {
    const key = 'slack/E1/C1/2026/10/21/1792584000.000400-Ev4.json';
    const e = env({
      [key]: event({
        type: 'message', channel: 'C1', user: 'UB', bot_id: 'B2', ts: '1792584000.000400', text: 'Done.',
      }),
    });
    // Looked up long ago: the platform is asked again, and the flag stays.
    e.DB.sqlite.exec(`INSERT INTO identities (source, tenant, user_id, kind, name, fetched_at, avatar, ours)
      VALUES ('slack', 'E1', 'UB', 'bot', 'Helper Bot', '2020-01-01T00:00:00Z', '', 1)`);
    await processKey(e, key);
    const path = 'channels/acme/helix/slack-C1/1792584000.000400/1792584000.000400.md';
    assert.deepEqual(parse(e.CHANNELS.objects.get(path).body).meta.author, {
      kind: 'bot', name: 'Helper Bot', org: null, staff: true,
    });
    const [row] = e.DB.rows("SELECT ours, fetched_at FROM identities WHERE user_id = 'UB'");
    assert.equal(row.ours, 1);
    assert.notEqual(row.fetched_at, '2020-01-01T00:00:00Z');
  });

  it('writes a Slack message from its blocks, which say what Slack shows', async () => {
    const key = 'slack/E1/C1/2026/10/21/1792584000.000200-Ev2.json';
    const e = env({
      [key]: event({
        type: 'message',
        channel: 'C1',
        user: 'U2',
        ts: '1792584000.000200',
        text: '*Status:* down <@U1>\n• one',
        blocks: [{
          type: 'rich_text',
          elements: [
            {
              type: 'rich_text_section',
              elements: [
                { type: 'text', text: 'Status: ', style: { bold: true } },
                { type: 'text', text: 'down ' },
                { type: 'user', user_id: 'U1' },
              ],
            },
            {
              type: 'rich_text_list',
              style: 'bullet',
              elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] }],
            },
          ],
        }, { type: 'divider' }],
      }),
    });
    await processKey(e, key);
    const path = 'channels/acme/helix/slack-C1/1792584000.000200/1792584000.000200.md';
    assert.equal(parse(e.CHANNELS.objects.get(path).body).body, '**Status:** down @Ada Staff\n\n- one\n\n---');
  });

  it('reads a bot\'s legacy attachments, for a message that has nothing else', async () => {
    const key = 'slack/E1/C1/2026/10/21/1792584000.000300-Ev1.json';
    const e = env({
      [key]: event({
        type: 'message',
        subtype: 'bot_message',
        channel: 'C1',
        bot_id: 'B1',
        bot_profile: { id: 'B1', name: 'Status' },
        ts: '1792584000.000300',
        text: '',
        attachments: [{
          color: 'daa038',
          fallback: 'Automation updated Webhooks to Operational.',
          pretext: 'Status page',
          text: '*Automation* updated *Webhooks* to *Operational* for <@U1>.',
        }],
      }),
    });
    await processKey(e, key);
    const path = 'channels/acme/helix/slack-C1/1792584000.000300/1792584000.000300.md';
    assert.equal(
      parse(e.CHANNELS.objects.get(path).body).body,
      'Status page\n\n> **Automation** updated **Webhooks** to **Operational** for @Ada Staff.',
    );
  });

  it('puts a message the Slack message quotes below its text, as a quote of its author', async () => {
    const key = 'slack/E1/C1/2026/10/21/1792584000.000100-Ev1.json';
    const from = 'https://example.slack.com/archives/C1/p1792583000000100?thread_ts=1792582000.000100&cid=C1';
    const e = env({
      [key]: event({
        type: 'message',
        channel: 'C1',
        user: 'U2',
        ts: '1792584000.000100',
        text: 'First step in that direction',
        attachments: [
          {
            is_share: true,
            is_msg_unfurl: true,
            author_id: 'U2',
            author_subname: 'cy',
            ts: '1792583000.000100',
            from_url: from,
            text: '*Pages* for <@U1> &amp; friends',
          },
          // A link's preview is not a quote.
          { from_url: 'https://docs.example/a', title: 'Docs', text: 'About' },
        ],
        files: [{ name: 'a.txt', permalink: 'https://files.example/a' }],
      }),
    });
    await processKey(e, key);
    const path = 'channels/acme/helix/slack-C1/1792584000.000100/1792584000.000100.md';
    const { body } = parse(e.CHANNELS.objects.get(path).body);
    assert.equal(body, [
      'First step in that direction',
      '',
      `> [Cy](${from} "Quoted message, 2026-10-21T11:43:20.000Z")`,
      '>',
      '> **Pages** for @Ada Staff & friends',
      '',
      'Attachments:',
      '- [a.txt](https://files.example/a)',
    ].join('\n'));
    // Whom the quoted message mentions, this one does not.
    assert.equal(e.DB.rows('SELECT COUNT(*) AS n FROM mentions')[0].n, 0);
    const [row] = e.DB.rows('SELECT title, last_text FROM threads');
    assert.deepEqual(row, {
      title: 'First step in that direction',
      last_text: 'First step in that direction Cy wrote: Pages for @Ada Staff & friends Attachments: a.txt',
    });
  });

  it('looks up Slack Connect file stubs once, keeps the answer in pile 1, and skips it', async () => {
    const key = 'slack/E1/C1/2026/10/21/1792584000.000100-Ev1.json';
    const stub = (id) => ({
      id, file_access: 'check_file_info', filetype: 'pdf', created: 0, user: '',
    });
    const e = env({
      [key]: event({
        type: 'message', subtype: 'file_share', channel: 'C1', user: 'U2', ts: '1792584000.000100', text: 'See attached', files: [stub('F1'), stub('F2')],
      }),
    });
    await quiet(() => processKey(e, key));
    const path = 'channels/acme/helix/slack-C1/1792584000.000100/1792584000.000100.md';
    const { body } = parse(e.CHANNELS.objects.get(path).body);
    assert.match(body, /- \[Quiz flow\]\(https:\/\/example\.slack\.com\/files\/U2\/F1\/flow\.pdf\)/);
    assert.match(body, /- PDF file \(shared from another workspace; opspile cannot see it\)/);
    const kept = JSON.parse(e.RAW.objects.get('slack/E1/C1/files/F1.json').body);
    assert.deepEqual([kept.type, kept.file.name, 'shares' in kept.file], ['file_info', 'flow.pdf', false]);
    // Refused files are not kept, so a later pass asks again.
    assert.equal(e.RAW.objects.has('slack/E1/C1/files/F2.json'), false);
    assert.equal(calls.filter((c) => c === '/api/files.info').length, 2);
    // The kept answer is a pile-1 object a replay lists: it is skipped, and the next pass
    // uses it instead of asking Slack.
    assert.equal((await processKey(e, 'slack/E1/C1/files/F1.json')).result, 'skip');
    await quiet(() => processKey(e, key));
    assert.equal(calls.filter((c) => c === '/api/files.info').length, 3);
  });

  it('creates the knowledge bases of a channel\'s org and team when it is discovered', async () => {
    const key = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const ARTIFACTS = fakeArtifacts();
    const e = env({
      [key]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1.1', text: 'hello',
      }),
    }, { ARTIFACTS });
    await processKey(e, key, {});
    await processKey(e, key, {});
    assert.deepEqual(ARTIFACTS.calls.map((c) => c[1]), ['kb-org-acme', 'kb-team-helix']);
    assert.deepEqual(e.DB.rows('SELECT repo FROM knowledge_bases ORDER BY repo').map((r) => r.repo), [
      'kb-org-acme', 'kb-team-helix',
    ]);
  });

  it('pokes the thread agent in the channels that have one, and only there', async () => {
    const key = 'slack/E1/C1/2026/10/21/1792584000.000100-Ev1.json';
    const raw = {
      [key]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1792584000.000100', text: 'hello',
      }),
    };
    const off = env(raw, { AGENTS: {}, AGENT_CHANNELS: 'C9' });
    await processKey(off, key);
    assert.equal(off.queued.filter((q) => q.body.agent).length, 0);
    const on = env(raw, { AGENTS: {}, AGENT_CHANNELS: 'C9, C1' });
    await processKey(on, key);
    assert.deepEqual(on.queued.filter((q) => q.body.agent), [{
      body: { agent: 'slack:E1:C1:1792584000.000100' }, options: { delaySeconds: 15 },
    }]);
    // Seen again (a redelivered event): nothing new for the agent.
    await processKey(on, key);
    assert.equal(on.queued.filter((q) => q.body.agent).length, 1);
  });

  it('pokes a new root\'s agent after re-threading it, so it is the group\'s', async () => {
    const key = 'slack/E1/C1/2026/10/21/1792584000.000100-Ev1.json';
    const e = env({
      [key]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1792584000.000100', text: 'hello',
      }),
    }, {
      AGENTS: {}, AGENT_CHANNELS: 'C1', VECTORS: {}, AI: {},
    });
    await processKey(e, key);
    const thread = 'slack:E1:C1:1792584000.000100';
    assert.equal(e.queued.filter((q) => q.body.agent).length, 0);
    assert.deepEqual(e.queued.filter((q) => q.body.rethread), [{
      body: { rethread: thread, poke: true }, options: { delaySeconds: 30 },
    }]);
    // The re-threading job pokes the agent when it is done (and when it is given up).
    const job = (body, attempts = 1) => {
      const m = { body, attempts };
      m.ack = () => Object.assign(m, { acked: true });
      m.retry = () => Object.assign(m, { retried: true });
      return m;
    };
    e.queued.length = 0;
    await quiet(() => consume({ messages: [job({ rethread: 'slack:E1:C1:404.1', poke: true })] }, e));
    assert.deepEqual(e.queued, [{ body: { agent: 'slack:E1:C1:404.1' }, options: undefined }]);
    e.queued.length = 0;
    const failing = {
      ...e,
      DB: {
        prepare() {
          throw new Error('down');
        },
      },
    };
    const first = job({ rethread: thread, poke: true });
    const last = job({ rethread: thread, poke: true }, 6);
    await quiet(() => consume({ messages: [first, last] }, failing));
    assert.equal(first.retried && last.retried, true);
    assert.deepEqual(e.queued, [{ body: { agent: thread }, options: undefined }]);
  });

  it('links to the message in its channel\'s workspace, not whichever was used last', async () => {
    const key = 'slack/E1/C1/2026/10/21/1.2-a.json';
    const e = env({
      [key]: event({
        type: 'message', channel: 'C1', user: 'U1', ts: '1.2', text: 'a', thread_ts: '1.1',
      }),
    });
    await processKey(e, key);
    const { permalink } = e.DB.sqlite.prepare("SELECT permalink FROM messages WHERE id = '1.2'").get();
    assert.equal(permalink, 'https://acme-support.slack.com/archives/C1/p12?thread_ts=1.1&cid=C1');
    const path = 'channels/acme/helix/slack-C1/1.1/1.2.md';
    assert.equal(parse(e.CHANNELS.objects.get(path).body).meta.permalink, permalink);
  });

  it('links a channel of the whole org to the workspace most channels live in', async () => {
    channelInfo = {
      id: 'C1', name: 'aem-acme', context_team_id: 'E1', shared_team_ids: ['T2', 'T1', 'T8'],
    };
    const key = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const e = env({
      [key]: event({
        type: 'message', channel: 'C1', user: 'U1', ts: '1.1', text: 'a',
      }),
    });
    e.DB.sqlite.exec(`INSERT INTO channels (source, tenant, channel_id, name, group_id, fetched_at)
      VALUES ('slack', 'E1', 'C7', 'aem-x', 'T1', '2026-10-21T00:00:00Z'),
        ('slack', 'E1', 'C8', 'aem-y', 'T1', '2026-10-21T00:00:00Z'),
        ('slack', 'E1', 'C9', 'aem-z', 'T2', '2026-10-21T00:00:00Z')`);
    await processKey(e, key);
    const { permalink } = e.DB.sqlite.prepare("SELECT permalink FROM messages WHERE id = '1.1'").get();
    assert.equal(permalink, 'https://acme-support.slack.com/archives/C1/p11');
  });

  it('points the links filed before the workspace was known at it, and keeps going without', async () => {
    const k1 = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const k2 = 'slack/E1/C1/2026/10/21/1.2-b.json';
    const e = env({
      [k1]: event({
        type: 'message', channel: 'C1', user: 'U1', ts: '1.1', text: 'a',
      }),
      [k2]: event({
        type: 'message', channel: 'C1', user: 'U1', ts: '1.2', text: 'b', thread_ts: '1.1',
      }),
    });
    // Looked up while team.info failed: the link stays a bare slack.com one.
    channelInfo = { ...channelInfo, context_team_id: 'T5' };
    await quiet(() => processKey(e, k1));
    const link = () => e.DB.sqlite.prepare("SELECT permalink FROM messages WHERE id = '1.1'").get()
      .permalink;
    assert.equal(link(), 'https://slack.com/archives/C1/p11');
    assert.equal(e.DB.sqlite.prepare("SELECT domain FROM channels WHERE channel_id = 'C1'").get()
      .domain, '');
    // A row from before the domain column: looked up again, and its old links follow.
    e.DB.sqlite.exec("UPDATE channels SET domain = NULL WHERE channel_id = 'C1'");
    channelInfo = { ...channelInfo, context_team_id: 'T1' };
    await processKey(e, k2);
    assert.equal(link(), 'https://acme-support.slack.com/archives/C1/p11');
  });

  it('asks for a workspace again a day after its lookup failed, and keeps one that answered', async () => {
    const e = env({});
    const t0 = Date.parse(NOW_ISO);
    const hours = (h) => t0 + h * 60 * 60 * 1000;
    const ch = (channelId, now) => getChannel(e, { source: 'slack', tenant: 'E1', channelId }, now);
    teamDown = true;
    assert.equal((await quiet(() => ch('C1', t0))).domain, null);
    teamDown = false;
    // Within the day the row is fresh; after it, the lookup is made again and now answers.
    assert.equal((await ch('C1', hours(1))).domain, null);
    assert.equal((await ch('C1', hours(25))).domain, 'acme-support');
    // Another channel of the same workspace, the same day: no second team.info.
    assert.equal((await ch('C2', hours(26))).domain, 'acme-support');
    assert.equal(calls.filter((c) => c === '/api/team.info').length, 2);
  });

  it('splits a folded root back out of its group when a person replies in its thread', async () => {
    const k = (ts) => `slack/E1/C1/2026/10/21/${ts}-a.json`;
    const e = env({
      [k('1.1')]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1.1', text: 'the dates are off',
      }),
      [k('1.5')]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1.5', text: 'I cannot roll out',
      }),
      [k('1.6')]: event({
        type: 'message', channel: 'C1', user: 'U1', ts: '1.6', text: 'which site?', thread_ts: '1.5',
      }),
    });
    await processKey(e, k('1.1'));
    await processKey(e, k('1.5'));
    e.DB.sqlite.prepare(`UPDATE threads SET logical_thread = 'slack:E1:C1:1.1', logical_via = 'clef',
      logical_p = 0.96, rethreaded_at = '2026-10-21T12:00:00Z' WHERE thread = 'slack:E1:C1:1.5'`).run();
    await processKey(e, k('1.6'));
    assert.deepEqual(e.DB.rows(`SELECT logical_thread, logical_via FROM threads
      WHERE thread = 'slack:E1:C1:1.5'`), [{ logical_thread: null, logical_via: 'split' }]);
  });

  it('caches channels and people in D1', async () => {
    const k1 = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const k2 = 'slack/E1/C1/2026/10/21/1.2-b.json';
    const e = env({
      [k1]: event({
        type: 'message', channel: 'C1', user: 'U1', ts: '1.1', text: 'a',
      }),
      [k2]: event({
        type: 'message', channel: 'C1', user: 'U1', ts: '1.2', text: 'b', thread_ts: '1.1',
      }),
    });
    await processKey(e, k1);
    await processKey(e, k2);
    assert.deepEqual(calls, ['/api/conversations.info', '/api/team.info', '/api/users.info']);
    // The login and the display name, which people type after @ to mention her.
    const { aliases, guest } = e.DB.sqlite.prepare("SELECT aliases, guest FROM identities WHERE user_id = 'U1'").get();
    assert.deepEqual(JSON.parse(aliases), ['alove', 'Countess']);
    // A full member, not a guest (src/accounts.js prefers those).
    assert.equal(guest, 0);
    const reply = parse(e.CHANNELS.objects.get('channels/acme/helix/slack-C1/1.1/1.2.md').body);
    assert.deepEqual(reply.meta.author, {
      kind: 'person', name: 'Ada Staff', org: 'staff.example', staff: true,
    });
  });

  it('gives the same result in any order: edit before original, delete first', async () => {
    const orig = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const edit = 'slack/E1/C1/2026/10/21/1.5-b.json';
    const del = 'slack/E1/C1/2026/10/21/1.9-c.json';
    const raw = {
      [orig]: event({
        type: 'message', channel: 'C1', user: 'U1', ts: '1.1', text: 'v1',
      }),
      [edit]: event({
        type: 'message',
        subtype: 'message_changed',
        channel: 'C1',
        event_ts: '1.5',
        message: {
          user: 'U1', ts: '1.1', text: 'v2', edited: { ts: '1.5' },
        },
      }),
      [del]: event({
        type: 'message', subtype: 'message_deleted', channel: 'C1', deleted_ts: '1.1', event_ts: '1.9',
      }),
    };
    const path = 'channels/acme/helix/slack-C1/1.1/1.1.md';

    const forward = env(raw);
    await processKey(forward, orig);
    await processKey(forward, edit);
    assert.equal(parse(forward.CHANNELS.objects.get(path).body).body, 'v2');

    const backward = env(raw);
    await processKey(backward, edit);
    await processKey(backward, orig);
    assert.equal(parse(backward.CHANNELS.objects.get(path).body).body, 'v2');

    const deleteFirst = env(raw);
    for (const k of [del, orig, edit]) {
      // eslint-disable-next-line no-await-in-loop
      await processKey(deleteFirst, k);
    }
    const tomb = parse(deleteFirst.CHANNELS.objects.get(path).body);
    assert.equal(tomb.body, '');
    assert.ok(tomb.meta.deletedAt);
    assert.deepEqual(tomb.meta.raw, [orig, edit, del].sort());
  });

  it('files a Teams message deleted in Teams (Graph answers 404) as a tombstone, in any order', async () => {
    const CH = '19:c@thread.tacv2';
    const day = `teams/TN/G1/${CH}/2026/10/21`;
    const reply = `${day}/1792584120000-1792584060000.json`;
    const note = `${day}/notification-ab.json`;
    const raw = {
      [reply]: {
        id: '1792584060000',
        replyToId: '1792584000000',
        messageType: 'message',
        createdDateTime: '2026-10-21T12:01:00Z',
        lastModifiedDateTime: '2026-10-21T12:02:00Z',
        channelIdentity: { teamId: 'G1', channelId: CH },
        from: { application: { displayName: 'Alerts' } },
        body: { contentType: 'html', content: '<p>made up</p>' },
      },
      [note]: {
        subscriptionId: 'sub-1',
        changeType: 'deleted',
        tenantId: 'TN',
        resource: `teams('G1')/channels('${CH}')/messages('1792584000000')/replies('1792584060000')`,
      },
    };
    const path = `channels/acme/helix/teams-${CH}/1792584000000/1792584060000.md`;
    const run = async (order) => {
      const e = env(raw);
      e.DB.sqlite.exec(`INSERT INTO channels (source, tenant, channel_id, name, group_id, fetched_at)
        VALUES ('teams', 'TN', '${CH}', 'aem-acme', 'G1', '2099-01-01T00:00:00Z')`);
      const results = [];
      for (const k of order) {
        // eslint-disable-next-line no-await-in-loop
        results.push((await processKey(e, k)).result);
      }
      return { e, results };
    };

    const after = await run([reply, note]);
    assert.deepEqual(after.results, ['upsert', 'delete']);
    const tomb = parse(after.e.CHANNELS.objects.get(path).body);
    assert.equal(tomb.body, '');
    assert.ok(tomb.meta.deletedAt);
    // Who wrote it and when stay in the file.
    assert.deepEqual([tomb.meta.author.name, tomb.meta.at], ['Alerts', '2026-10-21T12:01:00Z']);
    assert.deepEqual(tomb.meta.raw, [reply, note].sort());
    assert.deepEqual(after.e.DB.rows('SELECT id, at, deleted FROM messages'), [
      { id: '1792584060000', at: '2026-10-21T12:01:00.000Z', deleted: 1 },
    ]);

    // The fetched copy last (a notification is queued before its message is fetched).
    const before = await run([note, reply]);
    const first = parse(before.e.CHANNELS.objects.get(path).body);
    assert.equal(first.body, '');
    assert.ok(first.meta.deletedAt);
    assert.deepEqual(before.e.DB.rows('SELECT id, deleted FROM messages'), [
      { id: '1792584060000', deleted: 1 },
    ]);

    // A notification of a new or an edited message files nothing itself.
    const created = env({ [note]: { ...raw[note], changeType: 'created' } });
    assert.deepEqual(await processKey(created, note), {
      key: note, result: 'skip', reason: 'notification',
    });
  });

  it('takes no Teams notice naming an admin account linked to someone for a mention of them', async () => {
    const CH = '19:n@thread.tacv2';
    const day = `teams/TN/G1/${CH}/2026/10/21`;
    const base = (id) => ({
      id,
      createdDateTime: new Date(Number(id)).toISOString(),
      lastModifiedDateTime: new Date(Number(id)).toISOString(),
      channelIdentity: { teamId: 'G1', channelId: CH },
    });
    const added = (id, members) => ({
      ...base(id),
      messageType: 'systemEventMessage',
      body: { contentType: 'html', content: '<systemEventMessage/>' },
      eventDetail: {
        '@odata.type': '#microsoft.graph.membersAddedEventMessageDetail',
        members: members.map((m) => ({ id: m, displayName: null, userIdentityType: 'aadUser' })),
        initiator: { application: { id: 'app-1', displayName: null } },
      },
    });
    const admin = `${day}/1792584000000-1792584000000.json`;
    const both = `${day}/1792584060000-1792584060000.json`;
    const at = `${day}/1792584120000-1792584120000.json`;
    const e = env({
      [admin]: added('1792584000000', ['u-admin']),
      [both]: added('1792584060000', ['u-admin', 'u-ada']),
      [at]: {
        ...base('1792584120000'),
        messageType: 'message',
        from: { application: { displayName: 'Alerts' } },
        body: { contentType: 'html', content: '<p><at id="0">AS</at> made up</p>' },
        mentions: [{
          id: 0, mentionText: 'AS', mentioned: { user: { id: 'u-admin', userIdentityType: 'aadUser' } },
        }],
      },
    });
    e.DB.sqlite.exec(`INSERT INTO channels (source, tenant, channel_id, name, group_id, fetched_at)
      VALUES ('teams', 'TN', '${CH}', 'aem-acme', 'G1', '2099-01-01T00:00:00Z')`);
    e.DB.sqlite.exec(`INSERT INTO identities (source, tenant, user_id, kind, name, person, staff,
        linked_at, fetched_at)
      VALUES ('teams', 'TN', 'u-admin', 'person', 'AS', 7, 1, '2026-10-01T00:00:00Z', '2099-01-01T00:00:00Z'),
        ('teams', 'TN', 'u-ada', 'person', 'ada', 7, 0, NULL, '2099-01-01T00:00:00Z')`);
    const mentions = () => e.DB.rows('SELECT message, via FROM mentions WHERE person = 7 ORDER BY message')
      .map((r) => [r.message.split(':').pop(), r.via]);

    await processKey(e, admin);
    // It shows as Ada, but adding her admin account mentions nobody.
    assert.deepEqual(e.DB.rows('SELECT preview FROM messages').map((r) => r.preview), [
      'Someone added Ada Staff.',
    ]);
    assert.deepEqual(mentions(), []);
    // Her own account added is a mention, and so is her admin account mentioned in a message.
    await processKey(e, both);
    await processKey(e, at);
    assert.deepEqual(mentions(), [['1792584060000', 'name'], ['1792584120000', 'id']]);
  });

  it('counts someone a Teams notice adds as a member of the team\'s channels at once', async () => {
    const CH = '19:n@thread.tacv2';
    const key = `teams/TN/G1/${CH}/2026/10/21/1792584000000-1792584000000.json`;
    const e = env({
      [key]: {
        id: '1792584000000',
        createdDateTime: new Date(1792584000000).toISOString(),
        lastModifiedDateTime: new Date(1792584000000).toISOString(),
        channelIdentity: { teamId: 'G1', channelId: CH },
        messageType: 'systemEventMessage',
        body: { contentType: 'html', content: '<systemEventMessage/>' },
        eventDetail: {
          '@odata.type': '#microsoft.graph.membersAddedEventMessageDetail',
          members: [{ id: 'u-new', displayName: null, userIdentityType: 'aadUser' }],
          initiator: { user: { id: 'u-new', displayName: null, userIdentityType: 'aadUser' } },
        },
      },
    });
    // A fresh row, from before `membership` was recorded: the notice looks the channel up.
    e.DB.sqlite.exec(`INSERT INTO channels (source, tenant, channel_id, name, group_id,
        fetched_at, members_at, members_from)
      VALUES ('teams', 'TN', '${CH}', 'aem-acme', 'G1', '2099-01-01T00:00:00Z',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
      INSERT INTO identities (source, tenant, user_id, kind, name, email, avatar, fetched_at)
      VALUES ('teams', 'TN', 'u-new', 'person', 'New', 'new@staff.example', '', '2099-01-01T00:00:00Z')`);
    const stub = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      if (u.hostname === 'login.microsoftonline.com') {
        return Response.json({ access_token: `x.${btoa('{}')}.y`, expires_in: 3600 });
      }
      if (u.pathname === '/v1.0/teams/G1') {
        return Response.json({ displayName: 'Acme' });
      }
      if (u.pathname === `/v1.0/teams/G1/channels/${encodeURIComponent(CH)}`) {
        return Response.json({ displayName: 'aem-acme', membershipType: 'standard' });
      }
      return stub(url);
    };
    try {
      await processKey(e, key);
    } finally {
      globalThis.fetch = stub;
    }
    assert.equal(e.DB.rows('SELECT membership FROM channels')[0].membership, 'standard');
    assert.deepEqual(e.DB.rows('SELECT user_id, email FROM channel_members'), [
      { user_id: 'u-new', email: 'new@staff.example' },
    ]);
  });

  it('lists a Teams team never listed in a job of its own, when a notice says someone was added', async () => {
    const CH = '19:g@thread.tacv2';
    // Just now: an old notice (a replay, a catch-up) asks for no listing.
    const ms = Date.now() - 60000;
    const day = new Date(ms).toISOString().slice(0, 10).replaceAll('-', '/');
    const key = `teams/TN/G1/${CH}/${day}/${ms}-${ms}.json`;
    const e = env({
      [key]: {
        id: String(ms),
        createdDateTime: new Date(ms).toISOString(),
        lastModifiedDateTime: new Date(ms).toISOString(),
        channelIdentity: { teamId: 'G1', channelId: CH },
        messageType: 'systemEventMessage',
        body: { contentType: 'html', content: '<systemEventMessage/>' },
        eventDetail: {
          '@odata.type': '#microsoft.graph.membersAddedEventMessageDetail',
          members: [{ id: 'u-new', displayName: null, userIdentityType: 'aadUser' }],
          initiator: { user: { id: 'u-admin', displayName: null, userIdentityType: 'aadUser' } },
        },
      },
    });
    // A standard channel of a team none of whose channels was ever listed.
    e.DB.sqlite.exec(`INSERT INTO channels (source, tenant, channel_id, name, group_id,
        membership, fetched_at)
      VALUES ('teams', 'TN', '${CH}', 'General', 'G1', 'standard', '2099-01-01T00:00:00Z');
      INSERT INTO identities (source, tenant, user_id, kind, name, email, avatar, fetched_at)
      VALUES ('teams', 'TN', 'u-new', 'person', 'New', 'new@staff.example', '', '2099-01-01T00:00:00Z'),
        ('teams', 'TN', 'u-admin', 'person', 'Admin', 'admin@staff.example', '',
          '2099-01-01T00:00:00Z')`);
    const stub = globalThis.fetch;
    const graph = [];
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      if (u.hostname === 'login.microsoftonline.com') {
        return Response.json({ access_token: `x.${btoa('{}')}.y`, expires_in: 3600 });
      }
      graph.push(u.pathname);
      if (u.pathname === '/v1.0/teams/G1') {
        return Response.json({ displayName: 'Acme' });
      }
      if (u.pathname === `/v1.0/teams/G1/channels/${encodeURIComponent(CH)}`) {
        return Response.json({ displayName: 'General', membershipType: 'standard' });
      }
      if (u.pathname === '/v1.0/teams/G1/members') {
        // Graph does not list the person just added yet.
        return Response.json({ value: [{ userId: 'u-admin', email: 'admin@staff.example' }] });
      }
      return stub(url);
    };
    try {
      await processKey(e, key);
      assert.deepEqual(e.DB.rows('SELECT user_id FROM channel_members'), []);
      const jobs = e.queued.filter((q) => q.body.members);
      assert.deepEqual(jobs.map((q) => q.body), [{ members: { tenant: 'TN', channelId: CH } }]);
      assert.ok(!graph.includes('/v1.0/teams/G1/members'));
      // The job, delivered twice: the second finds the team listed.
      const acked = [];
      const msg = (body) => ({
        body, attempts: 1, ack: () => acked.push(body), retry: () => assert.fail('retried'),
      });
      await quiet(() => consume({ messages: [msg(jobs[0].body), msg(jobs[0].body)] }, e));
      assert.equal(acked.length, 2);
      assert.equal(graph.filter((p) => p === '/v1.0/teams/G1/members').length, 1);
    } finally {
      globalThis.fetch = stub;
    }
    assert.deepEqual(e.DB.rows('SELECT user_id, email FROM channel_members ORDER BY user_id'), [
      { user_id: 'u-admin', email: 'admin@staff.example' },
      { user_id: 'u-new', email: 'new@staff.example' },
    ]);
  });

  it('indexes the thread and moves a reactor\'s watermark', async () => {
    const root = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const react = 'slack/E1/C1/2026/10/21/1.4-r.json';
    const e = env({
      [root]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1792584000.000100', text: 'help',
      }),
      [react]: event({
        type: 'reaction_added',
        user: 'U1',
        event_ts: '1792584100.000000',
        item: { type: 'message', channel: 'C1', ts: '1792584000.000100' },
      }),
    });
    assert.equal((await processKey(e, react)).result, 'skip'); // message not known yet
    await processKey(e, root);
    const [t] = e.DB.rows('SELECT * FROM threads');
    assert.deepEqual([
      t.org, t.team, t.title, t.last_author, t.last_staff, t.last_text, t.channel_name,
    ], [
      'acme', 'helix', 'help', 'Cy', 0, 'help', 'aem-acme',
    ]);
    assert.equal((await processKey(e, react)).result, 'reaction');
    assert.deepEqual(e.DB.rows('SELECT person, read_at, via FROM watermarks'), [
      { person: 7, read_at: '2026-10-21T12:00:00.000Z', via: 'react' },
    ]);
  });

  it('skips missing objects and reactions by outsiders', async () => {
    const root = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const react = 'slack/E1/C1/2026/10/21/1.4-r.json';
    const e = env({
      [root]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1.1', text: 'x',
      }),
      [react]: event({
        type: 'reaction_added', user: 'U2', reaction: 'eyes', event_ts: '1.4', item: { type: 'message', channel: 'C1', ts: '1.1' },
      }),
    });
    await processKey(e, root);
    // Shown in the thread, but it says nothing about anyone's read state.
    assert.equal((await processKey(e, react)).result, 'reaction');
    assert.deepEqual(e.DB.rows('SELECT emoji, user_key FROM reactions'), [
      { emoji: 'eyes', user_key: 'slack:E1:U2' },
    ]);
    assert.deepEqual(e.DB.rows('SELECT * FROM watermarks'), []);
    assert.equal((await processKey(e, 'slack/none.json')).result, 'missing');
  });
});

describe('consume', () => {
  it('takes the job of copying a thread\'s files, with or without a bucket', async () => {
    const acked = [];
    const job = { body: { files: 'slack:E1:C1:1.1' }, ack: () => acked.push('job'), retry: () => acked.push('retry') };
    await quiet(() => consume({ messages: [job] }, env({})));
    assert.deepEqual(acked, ['job']);
  });

  it('acks processed messages and retries failures', async () => {
    const e = env({});
    e.RAW.get = async (key) => {
      if (key === 'boom') {
        throw new Error('r2 down');
      }
      return null;
    };
    const acked = [];
    const retried = [];
    const msg = (key) => ({
      body: { key }, ack: () => acked.push(key), retry: () => retried.push(key),
    });
    await quiet(() => consume({ messages: [msg('ok'), msg('boom')] }, e));
    assert.deepEqual(acked, ['ok']);
    assert.deepEqual(retried, ['boom']);
  });
});

describe('backfill, mentions and labels', () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      if (u.pathname === '/api/conversations.info') {
        return Response.json({ ok: true, channel: { id: 'C1', name: 'aem-acme', context_team_id: 'T1' } });
      }
      if (u.pathname === '/api/conversations.replies') {
        return Response.json({
          ok: true,
          messages: [
            { user: 'U2', ts: '1.1', text: 'site down on https://main--web--acme.aem.live' },
            {
              user: 'U2', ts: '1.2', text: 'still down', thread_ts: '1.1',
            },
          ],
        });
      }
      if (u.pathname === '/api/users.info') {
        const user = USERS[u.searchParams.get('user')];
        return Response.json(user ? { ok: true, user } : { ok: false, error: 'user_not_found' });
      }
      throw new Error(`unexpected ${url}`);
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const reply = 'slack/E1/C1/2026/10/21/1.2-r.json';
  const replyEvent = event({
    type: 'message', channel: 'C1', user: 'U2', ts: '1.2', thread_ts: '1.1', text: 'still down, Ada Staff?',
  });

  it('requests the history of a thread once, when a reply arrives before its root', async () => {
    const e = env({ [reply]: replyEvent });
    await processKey(e, reply);
    await processKey(e, reply);
    const backfills = e.queued.filter((q) => q.body.backfill);
    assert.equal(backfills.length, 1);
    assert.deepEqual(backfills[0].body.backfill, {
      source: 'slack', tenant: 'E1', channelId: 'C1', groupId: undefined, rootId: '1.1', thread: 'slack:E1:C1:1.1',
    });
  });

  describe('a request that does not go through', () => {
    const THREAD = 'slack:E1:C1:1.1';
    const request = {
      source: 'slack', tenant: 'E1', channelId: 'C1', rootId: '1.1', thread: THREAD,
    };
    const open = (e, at, seen = '2026-10-21T10:00:00.000Z') => {
      e.DB.sqlite.prepare('INSERT INTO backfills (thread, requested_at) VALUES (?, ?)').run(THREAD, at);
      e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
        path, any_at, updated_at) VALUES (?, 'slack', 'E1', 'C1', '1.1', 'acme', 'helix', 'p/', ?, ?)`)
        .run(THREAD, seen, seen);
    };
    const row = (e) => ({ ...e.DB.rows('SELECT done_at, error, requested_at FROM backfills')[0] });
    const slackSays = (error) => {
      globalThis.fetch = async () => Response.json({ ok: false, error });
    };
    const real = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = real;
    });

    it('retries an error that may pass, and leaves it open', async () => {
      const e = env({});
      open(e, '2026-10-21T10:00:00.000Z');
      slackSays('ratelimited');
      await assert.rejects(runBackfill(e, request), /ratelimited/);
      assert.equal(row(e).done_at, null);
      assert.match(row(e).error, /ratelimited/);
    });

    it('backs off when Slack says ratelimited', async () => {
      const e = env({});
      open(e, '2026-10-21T10:00:00.000Z');
      slackSays('ratelimited');
      const msg = {
        body: { backfill: request },
        attempts: 1,
        ack() {},
        retry(options) {
          this.options = options;
        },
      };
      await quiet(() => consume({ messages: [msg] }, e));
      assert.ok(msg.options.delaySeconds >= 60, `${msg.options.delaySeconds}`);
    });

    it('ends on an error that stays', async () => {
      const e = env({});
      open(e, '2026-10-21T10:00:00.000Z');
      slackSays('not_in_channel');
      assert.equal((await runBackfill(e, request)).result, 'backfill-failed');
      assert.ok(row(e).done_at);
    });

    it('clears the error once it goes through', async () => {
      const e = env({});
      open(e, '2026-10-21T10:00:00.000Z');
      slackSays('ratelimited');
      await assert.rejects(runBackfill(e, request));
      globalThis.fetch = async () => Response.json({ ok: true, messages: [] });
      assert.equal((await runBackfill(e, request)).result, 'backfilled');
      assert.equal(row(e).error, null);
    });

    it('is sent out again by the cron, an hour apart', async () => {
      const e = env({});
      open(e, '2026-10-21T10:00:00.000Z', '2026-10-21T10:00:00.000Z');
      e.queued.length = 0;
      const now = new Date('2026-10-21T10:30:00.000Z');
      assert.deepEqual(await sweepBackfills(e, now), { sent: 0, gaveUp: 0 });
      const later = new Date('2026-10-21T11:30:00.000Z');
      assert.deepEqual(await sweepBackfills(e, later), { sent: 1, gaveUp: 0 });
      assert.deepEqual(e.queued.map((q) => q.body.backfill.thread), [THREAD]);
      assert.deepEqual(await sweepBackfills(e, later), { sent: 0, gaveUp: 0 });
    });

    it('is given up once the thread has been quiet for a week', async () => {
      const e = env({});
      open(e, '2026-10-21T10:00:00.000Z', '2026-10-21T10:00:00.000Z');
      e.queued.length = 0;
      const now = new Date('2026-10-29T10:00:00.000Z');
      assert.deepEqual(await sweepBackfills(e, now), { sent: 0, gaveUp: 1 });
      assert.deepEqual([row(e).error, e.queued.length], ['gave up', 0]);
      assert.ok(row(e).done_at);
    });

    it('is rebuilt from the thread key, on every platform', () => {
      assert.deepEqual(requestOf('slack:E1:C1:1.1'), request);
      assert.deepEqual(requestOf('teams:T:G1:19:abc@thread.tacv2:1729'), {
        source: 'teams', tenant: 'T', groupId: 'G1', channelId: '19:abc@thread.tacv2', rootId: '1729', thread: 'teams:T:G1:19:abc@thread.tacv2:1729',
      });
      assert.deepEqual(requestOf('discord:1:2:3'), {
        source: 'discord', tenant: '1', channelId: '2', rootId: '3', thread: 'discord:1:2:3',
      });
    });
  });

  it('stores the backfilled thread in pile 1 and normalizes it like events', async () => {
    const e = env({ [reply]: replyEvent });
    e.RAW.put = async (key, body, options) => e.RAW.objects.set(key, { body, options });
    await processKey(e, reply);
    const { backfill } = e.queued.find((q) => q.body.backfill).body;
    const r = await runBackfill(e, backfill);
    assert.deepEqual([r.result, r.messages], ['backfilled', 2]);
    const rootKey = slackBackfillKey('E1', 'C1', { ts: '1.1' });
    assert.equal(rootKey, 'slack/E1/C1/1970/01/01/1.1-backfill.json');
    assert.equal(e.RAW.objects.get(rootKey).options.customMetadata.via, 'backfill');
    await processKey(e, rootKey);
    const [t] = e.DB.rows('SELECT title, root_at, messages FROM threads');
    assert.equal(t.title, 'site down on https://main--web--acme.aem.live');
    assert.ok(t.root_at);
    assert.deepEqual(e.DB.rows('SELECT done_at IS NOT NULL AS done, messages, error FROM backfills'), [
      { done: 1, messages: 2, error: null },
    ]);
  });

  it('tells the room whom a message just posted newly mentions, once', async () => {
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
    const ts = (Date.now() / 1000).toFixed(6);
    const live = `slack/E1/C1/2026/10/21/${ts}-l.json`;
    const e = env({
      [live]: event({
        type: 'message', channel: 'C1', user: 'U2', ts, thread_ts: '1.1', text: 'Ada Staff, can you look?',
      }),
      [reply]: replyEvent,
    }, { ROOMS });
    await processKey(e, live);
    const threads = notified.filter((n) => n.type === 'thread');
    assert.deepEqual(threads.map((n) => [n.team, n.mentions, n.author]), [['helix', [7], 'Cy']]);
    // Delivered again: nobody is newly mentioned.
    notified.length = 0;
    await processKey(e, live);
    assert.deepEqual(notified.filter((n) => n.type === 'thread').map((n) => n.mentions), [undefined]);
    // An old message (a backfill, a replay) mentions Ada too, but is not announced as one.
    await processKey(e, reply);
    assert.deepEqual(notified.filter((n) => n.type === 'thread').map((n) => n.mentions), [undefined, undefined]);
    assert.equal(e.DB.rows('SELECT COUNT(*) AS n FROM mentions')[0].n, 2);
  });

  it('tells the room whose thread a new message is in, and only for a new message', async () => {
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
    const announced = () => notified.splice(0).filter((n) => n.type === 'thread').map((n) => n.involved);
    const at = (s) => (Date.now() / 1000 - s).toFixed(6);
    const message = (user, ts, extra = {}) => event({
      type: 'message', channel: 'C1', user, ts, thread_ts: '1.1', text: 'Still broken', ...extra,
    });
    const first = `slack/E1/C1/2026/10/21/${at(30)}-a.json`;
    const second = `slack/E1/C1/2026/10/21/${at(20)}-b.json`;
    const ts = at(10);
    const third = `slack/E1/C1/2026/10/21/${ts}-c.json`;
    const unfurl = `slack/E1/C1/2026/10/21/${at(5)}-d.json`;
    const e = env({
      [first]: message('U2', at(30)),
      [second]: message('U1', at(20)),
      [third]: message('U2', ts),
      [unfurl]: event({
        type: 'message',
        subtype: 'message_changed',
        channel: 'C1',
        ts: at(5),
        event_ts: at(5),
        message: {
          type: 'message', user: 'U2', ts, thread_ts: '1.1', text: 'Still broken',
        },
        previous_message: { text: 'Still broken' },
      }),
    }, { ROOMS });

    await processKey(e, first);
    assert.deepEqual(announced(), [undefined], 'nobody known is in the thread yet');
    await processKey(e, second);
    assert.deepEqual(announced(), [[7]]);
    // A reply from someone else: Ada posted in the thread, so they are told.
    await processKey(e, third);
    assert.deepEqual(announced(), [[7]]);
    // An unfurl rewrites that message: nothing new to tell anyone.
    await processKey(e, unfurl);
    assert.deepEqual(announced(), [undefined]);
  });

  it('counts 👀 on a thread, and the threads of its group, as someone\'s thread', async () => {
    const notified = [];
    const ROOMS = {
      idFromName: (n) => n,
      get: () => ({
        fetch: async (u, init) => {
          notified.push(JSON.parse(init.body));
          return new Response(null, { status: 204 });
        },
      }),
    };
    const announced = () => notified.splice(0).filter((n) => n.type === 'thread').at(-1).involved;
    const at = (s) => (Date.now() / 1000 - s).toFixed(6);
    const message = (user, ts, root, n) => [`slack/E1/C1/2026/10/21/${ts}-${n}.json`, event({
      type: 'message', channel: 'C1', user, ts, thread_ts: root, text: 'Still broken',
    })];
    const rootTs = at(40);
    const [root, rootEvent] = message('U2', rootTs, rootTs, 'a');
    const eyes = 'slack/E1/C1/2026/10/21/eyes.json';
    const [watched, watchedEvent] = message('U2', at(30), rootTs, 'b');
    const otherTs = at(20);
    const [other, otherEvent] = message('U2', otherTs, otherTs, 'c');
    const [follow, followEvent] = message('U2', at(10), otherTs, 'd');
    const e = env({
      [root]: rootEvent,
      [eyes]: event({
        type: 'reaction_added',
        user: 'U1',
        reaction: 'eyes',
        item: { type: 'message', channel: 'C1', ts: rootTs },
        event_ts: at(35),
      }),
      [watched]: watchedEvent,
      [other]: otherEvent,
      [follow]: followEvent,
    }, { ROOMS });
    await processKey(e, root);
    await processKey(e, eyes);
    notified.length = 0;
    await processKey(e, watched);
    assert.deepEqual(announced(), [7]);
    // A thread of its own at first, then folded into the one Ada is watching (as a burst: a
    // root folded by Clef would be split out again by the reply in its thread).
    await processKey(e, other);
    assert.equal(announced(), undefined);
    const [a, b] = e.DB.rows('SELECT thread FROM threads ORDER BY root_at').map((r) => r.thread);
    await e.DB.prepare("UPDATE threads SET logical_thread = ?, logical_via = 'burst' WHERE thread = ?")
      .bind(a, b).run();
    await processKey(e, follow);
    assert.deepEqual(announced(), [7]);
  });

  it('records mentions by name, and a staff author becomes a person', async () => {
    const e = env({ [reply]: replyEvent });
    await processKey(e, reply);
    assert.deepEqual(e.DB.rows('SELECT person, via FROM mentions'), [{ person: 7, via: 'name' }]);
    const staff = 'slack/E1/C1/2026/10/21/1.3-s.json';
    const e2 = env({
      [staff]: event({
        type: 'message', channel: 'C1', user: 'U3', ts: '1.3', text: 'on it',
      }),
    });
    USERS.U3 = {
      id: 'U3', real_name: 'Zed', profile: { email: 'zed@staff.example' }, team_id: 'T1',
    };
    await processKey(e2, staff);
    assert.deepEqual(e2.DB.rows("SELECT name, staff FROM people WHERE email = 'zed@staff.example'"), [
      { name: 'Zed', staff: 1 },
    ]);
    assert.deepEqual(e2.DB.rows('SELECT via FROM watermarks'), [{ via: 'post' }]);
  });

  it('keeps what the klickhaus export needs in D1, and queues the export', async () => {
    const root = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const edit = 'slack/E1/C1/2026/10/21/1.5-b.json';
    const file = {
      id: 'F3',
      name: 'a.png',
      mimetype: 'image/png',
      url_private: 'https://files.slack.com/files-pri/T1-F3/a.png',
      permalink: 'https://acme-support.slack.com/files/U2/F3/a.png',
    };
    const e = env({
      [root]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1.1', text: 'see this', files: [file],
      }),
      [edit]: event({
        type: 'message',
        subtype: 'message_changed',
        channel: 'C1',
        event_ts: '1.5',
        message: {
          user: 'U2', ts: '1.1', text: 'see this, please', edited: { ts: '1.5' }, files: [file],
        },
      }),
    }, {
      CLICKHOUSE_URL: 'https://clickhouse.example',
      CLICKHOUSE_DATABASE: 'logs',
      CLICKHOUSE_USER: 'writer',
      CLICKHOUSE_PASSWORD: 'made-up',
    });
    await processKey(e, root);
    assert.deepEqual(e.DB.rows('SELECT author_kind, edited, attachments FROM messages'), [
      { author_kind: 'person', edited: 0, attachments: 1 },
    ]);
    await processKey(e, edit);
    assert.deepEqual(e.DB.rows('SELECT author_kind, edited, attachments FROM messages'), [
      { author_kind: 'person', edited: 1, attachments: 1 },
    ]);
    const jobs = e.queued.filter((q) => q.body.export);
    assert.equal(jobs.length, 2);
    assert.equal(jobs[0].body.export, 'slack:E1:C1:1.1');
    assert.deepEqual(jobs[0].options, { delaySeconds: 180 });
  });

  it('vectorizes a thread a person posted in, through the queue', async () => {
    const stored = new Map();
    const AI = { run: async (model, { text }) => ({ data: text.map((t) => [t.length, 1]) }) };
    const CONTENT = {
      upsert: async (items) => items.forEach((i) => stored.set(i.id, i)),
      deleteByIds: async (ids) => ids.forEach((id) => stored.delete(id)),
    };
    const root = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const e = env({
      [root]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1.1', text: 'site down on https://main--web--acme.aem.live',
      }),
    }, { AI, CONTENT });
    await processKey(e, root);
    const jobs = e.queued.filter((q) => q.body.vectorize);
    assert.deepEqual(jobs, [{ body: { vectorize: 'slack:E1:C1:1.1' }, options: { delaySeconds: 120 } }]);
    await quiet(() => consume({ messages: [{ body: jobs[0].body, ack() {}, retry() {} }] }, e));
    assert.deepEqual([...stored.values()].map((v) => v.metadata.type).sort(), ['message', 'thread']);
  });

  it('tells the watches of a thread about a new message, a minute later', async () => {
    const root = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const e = env({
      [root]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1.1', text: 'the purge is fixed now',
      }),
    });
    e.DB.sqlite.prepare(`INSERT INTO agent_watches (id, watcher, kind, target, url, why, set_at, expires_at)
      VALUES ('w1', 'slack:E1:C9:9.9', 'thread', 'slack:E1:C1:1.1', 'u', 'x', ?, '2099-01-01T00:00:00Z')`).run(NOW_ISO);
    forgetWatched();
    await processKey(e, root);
    assert.deepEqual(e.queued.filter((q) => q.body.watched), [
      { body: { watched: 'slack:E1:C1:1.1' }, options: { delaySeconds: 60 } },
    ]);
    forgetWatched();
  });

  it('asks Clef of a vendor\'s thread the other way round', async () => {
    const calls = [];
    const AI = {
      async run(model, input) {
        calls.push({ model, input });
        return model.endsWith('/clef-2') ? {
          model: 'clef',
          answers: { next_actor: { type: 'choice', choice: 'vendor', probabilities: { vendor: 0.8 } } },
        } : { model: 'clairic', answers: {} };
      },
    };
    const root = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const e = env({
      [root]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1.1', text: 'we are looking into the purge',
      }),
    }, { AI });
    await processKey(e, root);
    const [{ org }] = e.DB.rows('SELECT org FROM threads');
    e.DB.sqlite.prepare(`INSERT INTO orgs (slug, type, updated_at) VALUES (?, 'vendor', ?)
      ON CONFLICT (slug) DO UPDATE SET type = 'vendor'`).run(org, NOW_ISO);
    const r = await labelThread(e, 'slack:E1:C1:1.1', new Date(NOW_ISO));
    assert.equal(r.next_actor, 'vendor');
    const first = calls.find((c) => c.model.endsWith('/clef-2') && c.input.questions.next_actor);
    assert.match(first.input.questions.next_actor.instructions, /Adobe is the customer/);
    assert.deepEqual(Object.keys(first.input.questions.next_actor.criteria), ['us', 'vendor', 'nobody']);
    assert.match(first.input.state, /\nVendor: .* \(Adobe is its customer here\)\n/);
    assert.match(first.input.state, /Cy \(vendor, customer\.example\):/);
  });

  it('labels a thread with Clef and keeps confident Clairic facts', async () => {
    const calls = [];
    const AI = {
      async run(model, input) {
        calls.push({ model, input });
        if (model.endsWith('/clef-2')) {
          return {
            model: 'clef',
            answers: {
              next_actor: {
                type: 'choice', choice: 'us', probabilities: { us: 0.9 }, confidence: 0.8,
              },
              kind: {
                type: 'choice', choice: 'incident', probabilities: { incident: 0.95 }, confidence: 0.9,
              },
              urgency: { type: 'score', score: 2.6 },
              resolved: { type: 'noul', noul: 0.05 },
              'topic.cdn': { type: 'noul', noul: 0.9 },
              'topic.seo': { type: 'noul', noul: 0.2 },
              language: {
                type: 'choice', choice: 'de', probabilities: { de: 0.96, en: 0.03 }, confidence: 0.9,
              },
            },
          };
        }
        return {
          model: 'clairic',
          answers: {
            problem: { type: 'text', value: 'site down', confidence: 0.97 },
            error: { type: 'text', value: 'maybe a 503', confidence: 0.4 },
            deadline: { type: 'date', value: null, confidence: 0.99 },
          },
        };
      },
    };
    const root = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const e = env({
      [root]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1.1', text: 'site down on https://main--web--acme.aem.live, see CVE-2026-1234',
      }),
    }, { AI });
    await processKey(e, root);
    const labelJobs = e.queued.filter((q) => q.body.label).map((q) => q.options);
    assert.deepEqual(labelJobs, [{ delaySeconds: 120 }]);
    // No CONTENT index bound: no vector jobs.
    assert.deepEqual(e.queued.filter((q) => q.body.vectorize), []);
    const r = await labelThread(e, 'slack:E1:C1:1.1', new Date(NOW_ISO));
    assert.deepEqual([r.result, r.next_actor, r.kind, r.facts], ['labeled', 'us', 'incident', 1]);
    // Clef is asked in calls of at most MAX_QUESTIONS: the labels first, then topics and the
    // tech stack the admin team configured (migration 0043).
    const clef = calls.filter((c) => c.model.endsWith('/clef-2'));
    const sizes = clef.map((c) => Object.keys(c.input.questions).length);
    assert.ok(sizes.length > 1 && sizes.every((n) => n <= MAX_QUESTIONS));
    const asked = clef.flatMap((c) => Object.keys(c.input.questions));
    assert.deepEqual(asked.slice(0, 4), Object.keys(QUESTIONS));
    // Each technology by the hash of its id (src/techid.js), mapped back in the call.
    assert.ok(asked.includes(`tech.${questionKeys(['eds']).eds}`));
    assert.ok(!asked.includes('tech.eds'));
    // What it shows (Edge Delivery, by the rules), and only that, is asked "about" in a call after.
    const about = clef.filter((c) => Object.keys(c.input.questions).some((k) => k.startsWith('about.')));
    assert.deepEqual(about.map((c) => Object.keys(c.input.questions)), [[`about.${questionKeys(['eds']).eds}`]]);
    assert.match(Object.values(about[0].input.questions)[0].instructions, /^Is this thread about /);
    assert.ok(asked.includes('topic.cdn'));
    // The language in a call of its own (src/translate.js), so that it moves no other answer.
    assert.equal(clef.filter((c) => Object.keys(c.input.questions).join() === 'language').length, 1);
    assert.equal(asked.filter((q) => q === 'language').length, 1);
    assert.deepEqual(e.DB.rows('SELECT language, language_p FROM labels'), [{ language: 'de', language_p: 0.96 }]);
    // The rules detected Edge Delivery, as sure as can be; Clef said nothing about it.
    // And the thread's own (labels.tech), for its header.
    assert.deepEqual(e.DB.rows('SELECT tech FROM labels'), [{ tech: '{"eds":1}' }]);
    // By index too, for the teams and people who follow it (src/follows.js), and what changed.
    assert.deepEqual(e.DB.rows('SELECT thread, tech, p FROM thread_tech'), [
      { thread: 'slack:E1:C1:1.1', tech: 'eds', p: 1 },
    ]);
    assert.deepEqual(r.tech, { gained: ['eds'], lost: [] });
    assert.deepEqual(r.topics, ['cdn']);
    // The areas it is in, by index, and that it joined one, for those who follow it.
    assert.deepEqual(e.DB.rows('SELECT area, p FROM thread_areas'), [{ area: 'cdn', p: 0.9 }]);
    assert.deepEqual(r.areas, { gained: ['cdn'], lost: [] });
    assert.deepEqual(e.DB.rows('SELECT topics FROM labels'), [{ topics: '{"cdn":0.9}' }]);
    assert.match(calls[0].input.state, /Cy \(customer, customer\.example\):\nsite down/);
    assert.equal(calls.find((c) => c.model.endsWith('/clairic')).input.reference_date, '2026-10-21');
    const [label] = e.DB.rows('SELECT next_actor, kind, urgency, resolved_p FROM labels');
    assert.deepEqual(label, {
      next_actor: 'us', kind: 'incident', urgency: 2.6, resolved_p: 0.05,
    });
    assert.deepEqual(e.DB.rows("SELECT field, value FROM facts WHERE source = 'clairic'"), [
      { field: 'problem', value: 'site down' },
    ]);
    assert.deepEqual(
      e.DB.rows("SELECT field, value FROM facts WHERE source = 'rule' ORDER BY field").map((f) => f.field),
      ['cve', 'site', 'url'],
    );
    assert.equal((await labelThread(e, 'slack:E1:C1:1.1')).result, 'unchanged');
    assert.equal(calls.length, clef.length + 2); // Clef, Clairic and the title, once
    // Asked to (`POST /api/admin/relabel`), an unchanged thread is labeled again; queued, as a
    // forced job.
    const forced = await labelThread(e, 'slack:E1:C1:1.1', new Date(NOW_ISO), { force: true });
    assert.equal(forced.result, 'labeled');
    e.queued.length = 0;
    const first = await queueRelabel(e, { limit: 5, minMessages: 1 });
    assert.deepEqual(first, { queued: 1, next: null });
    assert.deepEqual(e.queued.map((q) => q.body), [{ label: 'slack:E1:C1:1.1', force: true }]);
    const rest = await queueRelabel(e, { after: 'slack:E1:C1:1.1', minMessages: 1 });
    assert.deepEqual(rest, { queued: 0, next: null });
    const none = await queueRelabel(e, { threads: ['slack:E1:C1:9.9'], minMessages: 1 });
    assert.deepEqual(none, { queued: 0, next: null });
    const named = await queueRelabel(e, { threads: ['slack:E1:C1:1.1'], minMessages: 1 });
    assert.deepEqual(named, { queued: 1, next: null });

    // Labeled live, what it now shows is news for those who follow it; imported (the history
    // import's, src/history.js), it tells nobody.
    const told = [];
    e.ROOMS = {
      idFromName: (n) => n,
      get: (team) => ({
        fetch: async (u, init) => {
          told.push({ team, ...JSON.parse(init.body) });
          return new Response(null, { status: 204 });
        },
      }),
    };
    const relabel = async () => {
      e.DB.sqlite.exec('DELETE FROM thread_tech; DELETE FROM thread_areas');
      await quiet(() => consume({
        messages: [{
          body: { label: 'slack:E1:C1:1.1', force: true }, attempts: 1, ack() {}, retry() {},
        }],
      }, e));
    };
    await relabel();
    assert.ok(told.some((t) => t.type === 'thread' && t.tech && t.tech.includes('eds')));
    told.length = 0;
    e.DB.sqlite.exec('UPDATE threads SET imported = 1');
    await relabel();
    assert.deepEqual(told, []);
    assert.deepEqual(e.DB.rows('SELECT tech FROM thread_tech'), [{ tech: 'eds' }]);
  });

  it('keeps "about" unasked, not empty, when its call fails', async () => {
    const AI = {
      async run(model, input) {
        if (model.endsWith('/clef-2')) {
          if (Object.keys(input.questions).some((k) => k.startsWith('about.'))) {
            throw new Error('3040: capacity');
          }
          return { model: 'clef', answers: {} };
        }
        return { model: 'clairic', answers: {} };
      },
    };
    const root = 'slack/E1/C1/2026/10/21/1.1-a.json';
    const e = env({
      [root]: event({
        type: 'message', channel: 'C1', user: 'U2', ts: '1.1', text: 'see https://main--web--acme.aem.live',
      }),
    }, { AI });
    await processKey(e, root);
    const logged = [];
    const { error } = console;
    console.error = (line) => logged.push(line);
    try {
      assert.equal((await labelThread(e, 'slack:E1:C1:1.1', new Date(NOW_ISO))).result, 'labeled');
    } finally {
      console.error = error;
    }
    assert.deepEqual(e.DB.rows('SELECT tech, about FROM labels'), [{ tech: '{"eds":1}', about: null }]);
    assert.deepEqual(e.DB.rows('SELECT tech, about FROM thread_tech'), [{ tech: 'eds', about: null }]);
    assert.ok(logged.some((l) => /"about":"failed"/.test(l)));
  });

  it('titles a thread with a draft Clef accepts, and asks its agent when Clef rejects it', async () => {
    const drafts = [];
    const fit = {};
    const read = [];
    const AI = {
      async run(model, input) {
        if (model === TITLER) {
          read.push(input.messages[1].content);
          const answer = drafts.shift();
          if (answer instanceof Error) {
            throw answer;
          }
          return { response: (typeof answer === 'function' ? answer() : answer) ?? 'None' };
        }
        if (model.endsWith('/clef-2') && input.questions.title) {
          const title = /the title "([^"]*)"/.exec(input.questions.title.instructions)[1];
          return { model: 'clef', answers: { title: { type: 'noul', noul: fit[title] ?? 0.9 } } };
        }
        return model.endsWith('/clef-2') ? { model: 'clef', answers: {} } : { model: 'clairic', answers: {} };
      },
    };
    const keys = {
      root: 'slack/E1/C1/2026/10/21/1.1-a.json',
      r2: 'slack/E1/C1/2026/10/21/1.2-a.json',
      r3: 'slack/E1/C1/2026/10/21/1.3-a.json',
    };
    const post = (user, ts, text) => event({
      type: 'message', channel: 'C1', user, ts, text, ...(ts === '1.1' ? {} : { thread_ts: '1.1' }),
    });
    const told = [];
    const AGENTS = {
      idFromName: (name) => ({ name }),
      get: (id) => ({
        __unsafe_ensureInitialized: async () => true,
        async retitle(note) {
          told.push([id.name, note]);
          return { result: 'told' };
        },
      }),
    };
    const e = env({
      // A mention and a caret, pointing at a message above it that is not in the thread.
      [keys.root]: post('U1', '1.1', '<@U2> ^'),
      [keys.r2]: post('U2', '1.2', 'Thanks <@U1>, I can see the channel now.'),
      [keys.r3]: post('U1', '1.3', '<@U2> thanks for the call today, here are the notes on the launch checklist.'),
    }, { AI, AGENTS, AGENT_CHANNELS: 'C1' });
    const key = 'slack:E1:C1:1.1';
    const row = () => e.DB.rows('SELECT title, title_by, title_wanted, title_asked FROM labels')[0];
    // The label job, through the queue, and the jobs it sends.
    const label = async (force = true) => {
      e.queued.length = 0;
      await quiet(() => consume({
        messages: [{
          body: { label: key, force }, attempts: 1, ack() {}, retry() {},
        }],
      }, e));
      return e.queued.filter((q) => q.body.retitle);
    };
    const retitle = (jobs) => quiet(() => consume({
      messages: jobs.map((j) => ({
        body: j.body, attempts: 1, ack() {}, retry() {},
      })),
    }, e));

    await processKey(e, keys.root);
    // Nothing says anything: the title model is not asked, and no agent.
    drafts.push('Dispatcher-style made-up topic');
    assert.deepEqual(await label(), []);
    assert.deepEqual([read.length, row().title, row().title_wanted], [0, null, null]);
    drafts.length = 0;

    await processKey(e, keys.r2);
    await processKey(e, keys.r3);
    // An invented topic: Clef rejects it. No title, it wants one, and its agent is asked.
    const invented = 'Webhook retries hit rate limit';
    fit[invented] = 0.04;
    drafts.push(invented);
    // The retitle job is sent after the label is written. Sending it failed: the label job's retry,
    // which finds the label as it was written, sends it (docs/models/LabelTitle.tla).
    const { send } = e.NORMALIZE;
    e.NORMALIZE.send = async (body, options) => {
      if (body.retitle) {
        e.NORMALIZE.send = send;
        throw new Error('queue down');
      }
      return send(body, options);
    };
    assert.deepEqual(await label(), []);
    const jobs = await label(false);
    assert.deepEqual(jobs, [{ body: { retitle: key }, options: undefined }]);
    // Only a retry does, soon after the label: a later job that finds it unchanged sends nothing
    // (a thread without an agent wants a title, unasked, for good).
    const { labeled_at: labeledAt } = e.DB.rows('SELECT labeled_at FROM labels')[0];
    e.DB.sqlite.prepare('UPDATE labels SET labeled_at = ?').run('2026-10-21T00:00:00.000Z');
    assert.deepEqual(await label(false), []);
    e.DB.sqlite.prepare('UPDATE labels SET labeled_at = ?').run(labeledAt);
    assert.equal(row().title, null);
    assert.ok(row().title_wanted);
    await retitle(jobs);
    assert.deepEqual(told, [[key, { thread: key, wanted: row().title_wanted }]]);
    assert.ok(row().title_asked);
    // Asked once per mark: a job delivered again, or the next rejection's, asks nothing.
    await retitle(jobs);
    drafts.push(invented);
    await retitle(await label());
    assert.equal(told.length, 1);

    // A draft Clef accepts is the title, and the thread wants none.
    drafts.push('Launch checklist notes after call');
    await label();
    assert.deepEqual(row(), {
      title: 'Launch checklist notes after call', title_by: null, title_wanted: null, title_asked: null,
    });
    // And stays when the next draft is rejected, as Clef accepts it still: nobody is asked.
    drafts.push(invented);
    assert.deepEqual(await label(), []);
    assert.equal(row().title, 'Launch checklist notes after call');
    // ... or when the title model fails.
    drafts.push(new Error('3040: capacity'));
    await label();
    assert.equal(row().title, 'Launch checklist notes after call');

    // set_title: the agent's title holds. No label job writes it again, nor asks the title model.
    assert.equal(await setTitle(e.DB, key, [key], 'Channel access and launch checklist'), true);
    const asked = read.length;
    drafts.push(invented);
    assert.deepEqual(await label(), []);
    assert.deepEqual(row(), {
      title: 'Channel access and launch checklist', title_by: 'agent', title_wanted: null, title_asked: null,
    });
    assert.equal(read.length, asked);
    drafts.length = 0;
    // Not even a label job that read the row before the agent set it (docs/models/LabelTitle.tla).
    e.DB.sqlite.prepare('UPDATE labels SET title = NULL, title_by = NULL').run();
    drafts.push(() => {
      e.DB.sqlite.prepare("UPDATE labels SET title = 'Set by the agent meanwhile', title_by = 'agent'").run();
      return invented;
    });
    await label();
    const meanwhile = ['Set by the agent meanwhile', 'agent', null];
    assert.deepEqual([row().title, row().title_by, row().title_wanted], meanwhile);
    // Without a labels row there is nothing to set.
    assert.equal(await setTitle(e.DB, 'slack:E1:C1:9.9', ['slack:E1:C1:9.9'], 'x'), false);
  });

  it('leaves a thread without an agent wanting a title, untold, until it has one', async () => {
    const e = env({}, { AGENTS: { idFromName: () => assert.fail('no agent to ask') } });
    const key = 'slack:E1:C1:1.1';
    e.DB.sqlite.exec(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        channel_name, path, root_at, last_at, any_at, updated_at)
      VALUES ('${key}', 'slack', 'E1', 'C1', '1.1', 'acme', 'helix', 'channel', 'aem-acme', 'p/',
        '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z');
      INSERT INTO labels (thread, labeled_through, model, labeled_at, title, title_wanted)
      VALUES ('${key}', '2026-10-21T10:00:00Z', 'clef', '2026-10-21T10:02:00Z', 'Kept title',
        '2026-10-21T10:02:00Z')`);
    assert.deepEqual(await askForTitle(e, key), { result: 'skip', reason: 'no agent' });
    assert.deepEqual(e.DB.rows('SELECT title, title_wanted, title_asked FROM labels'), [{
      title: 'Kept title', title_wanted: '2026-10-21T10:02:00Z', title_asked: null,
    }]);
  });
});

describe('recordBots', () => {
  const teamsMessage = (extra) => ({
    source: 'teams', tenant: 'T', groupId: 'G1', at: '2026-10-21T12:00:00Z', authorRef: {}, ...extra,
  });

  it('keeps a Teams bot\'s name and handle, and the Teams teams it was seen in', async () => {
    const e = env({});
    // Mentioned first (by its handle), then it answers (under its own name), in two teams.
    await recordBots(e, teamsMessage({ botMentions: [{ id: 'b-1', name: 'helper' }] }));
    await recordBots(e, teamsMessage({
      at: '2026-10-21T12:01:00Z',
      authorRef: { kind: 'bot', name: 'helper-agent', botId: 'b-1' },
    }));
    await recordBots(e, teamsMessage({ groupId: 'G2', botMentions: [{ id: 'b-1', name: 'helper' }] }));
    // An older message, replayed late, does not move the time back.
    await recordBots(e, teamsMessage({ at: '2026-10-20T08:00:00Z', botMentions: [{ id: 'b-1' }] }));
    assert.deepEqual(e.DB.rows(`SELECT kind, name, handle FROM identities
      WHERE source = 'teams' AND user_id = 'b-1'`), [{ kind: 'bot', name: 'helper-agent', handle: 'helper' }]);
    assert.deepEqual(e.DB.rows('SELECT group_id, at FROM bot_teams ORDER BY group_id'), [
      { group_id: 'G1', at: '2026-10-21T12:01:00Z' },
      { group_id: 'G2', at: '2026-10-21T12:00:00Z' },
    ]);
  });

  it('ignores Slack and messages without a Teams team', async () => {
    const e = env({});
    await recordBots(e, { ...teamsMessage({ botMentions: [{ id: 'b-1', name: 'x' }] }), source: 'slack' });
    await recordBots(e, teamsMessage({ groupId: undefined, botMentions: [{ id: 'b-1', name: 'x' }] }));
    assert.deepEqual(e.DB.rows('SELECT * FROM bot_teams'), []);
  });
});

describe('teamsEventMarkdown', () => {
  it('names the people of a Teams notice as the inbox knows them', async () => {
    const e = env({});
    e.DB.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, person, fetched_at)
      VALUES ('teams', 'T', 'u-1', 'person', 'ada.l', 7, ?), ('teams', 'T', 'u-2', 'person', 'Cy', NULL, ?)`)
      .bind(NOW_ISO, NOW_ISO).run();
    const who = (id, displayName = null) => ({ user: { id, displayName, userIdentityType: 'aadUser' } });
    const text = await teamsEventMarkdown(e, {
      tenant: 'T',
      event: {
        '@odata.type': '#microsoft.graph.callEndedEventMessageDetail',
        callDuration: 'PT50S',
        callEventType: 'meeting',
        callParticipants: [{ participant: who('u-1') }, { participant: who('u-2', 'Cy Graph') }],
        initiator: who('u-1'),
      },
    });
    // The person's name first, then the identity's; Graph asked nothing.
    assert.equal(text, 'Meeting ended after 50 s. Joined: Ada Staff and Cy.');
  });
});
