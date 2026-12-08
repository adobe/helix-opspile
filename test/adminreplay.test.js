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
import { adminCommand, REPLAY_VIA } from '../src/adminreplay.js';
import { processKey } from '../src/normalizer.js';
import { d1 } from './d1.js';
import { fakeBucket, quiet } from './fakes.js';

// Made-up ids, names and domains only.
const CH = '19:c@thread.tacv2';
const BOT = 'b-admin';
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
const BOLD = '<p><strong>@admin-bot</strong> add <a href="mailto:new.person@customer.example" title="mailto:new.person@customer.example">new.person@customer.example</a></p>';

describe('adminCommand', () => {
  it('reads a pasted (bold) and a typed (plain) @admin-bot command', () => {
    assert.deepEqual(adminCommand(BOLD), {
      action: 'add', emails: ['new.person@customer.example'], form: 'bold',
    });
    assert.deepEqual(adminCommand('<p>@admin-bot invite a@x.example, B@y.example</p>'), {
      action: 'add', emails: ['a@x.example', 'b@y.example'], form: 'text',
    });
    assert.deepEqual(adminCommand('@Admin-Bot: remove a@x.example please', 'text'), {
      action: 'remove', emails: ['a@x.example'], form: 'text',
    });
    assert.deepEqual(adminCommand('<div><b>@admin-bot</b>&nbsp;add</div><div>a@x.example<br>b@x.example</div>'), {
      action: 'add', emails: ['a@x.example', 'b@x.example'], form: 'bold',
    });
    // A mail link's address counts, whatever its text says.
    assert.deepEqual(adminCommand('<p>@admin-bot add <a href="mailto:a@x.example">Ada</a></p>'), {
      action: 'add', emails: ['a@x.example'], form: 'text',
    });
    // Another name, from TEAMS_ADMIN_BOT.
    assert.deepEqual(adminCommand('<p>@helper add a@x.example</p>', 'html', 'helper'), {
      action: 'add', emails: ['a@x.example'], form: 'text',
    });
  });

  it('reads no real mention, and nothing that is not a clean command', () => {
    // Teams delivered these to the bot.
    assert.equal(adminCommand('<p><at id="0">admin-bot</at> add a@x.example</p>'), null);
    // Not a command to the bot, or not at its start.
    assert.equal(adminCommand('<p>hi @admin-bot add a@x.example</p>'), null);
    assert.equal(adminCommand('<p>@admin-botty add a@x.example</p>'), null);
    assert.equal(adminCommand('<p>@admin-bot help</p>'), null);
    assert.equal(adminCommand('<p>@admin-bot additional a@x.example</p>'), null);
    assert.equal(adminCommand('<p>@helper add a@x.example</p>'), null);
    // A command that does not read cleanly.
    assert.equal(
      adminCommand('<p><strong>@admin-bot</strong> add my colleague</p>').error,
      'no email address',
    );
    assert.equal(
      adminCommand(`@admin-bot add ${Array.from({ length: 11 }, (_, i) => `p${i}@x.example`).join(' ')}`, 'text').error,
      'more than 10 people',
    );
    assert.equal(
      adminCommand('@admin-bot add a@x.example once the contract is signed', 'text').error,
      'other words besides the addresses',
    );
  });
});

describe('replaying unmentioned admin-bot commands', () => {
  let stub;
  let calls;
  beforeEach(() => {
    stub = globalThis.fetch;
    // Nothing here asks Graph: the channel and the people are known.
    globalThis.fetch = async (url) => assert.fail(`unexpected fetch ${url}`);
  });
  afterEach(() => {
    globalThis.fetch = stub;
  });

  /** A Teams message object of pile 1, `ago` ms old, and its key. */
  function teams(id, {
    html = BOLD, mentions = [], from, editedAgo, ago = 60000, replyTo,
  } = {}) {
    const ms = Date.now() - ago;
    const at = new Date(ms).toISOString();
    const day = at.slice(0, 10).replaceAll('-', '/');
    const mod = editedAgo !== undefined ? Date.now() - editedAgo : ms;
    return [`teams/TN/G1/${CH}/${day}/${id}-${mod}.json`, {
      id,
      replyToId: replyTo,
      createdDateTime: at,
      lastModifiedDateTime: new Date(mod).toISOString(),
      lastEditedDateTime: editedAgo !== undefined ? new Date(mod).toISOString() : undefined,
      messageType: 'message',
      channelIdentity: { teamId: 'G1', channelId: CH },
      from: from || { user: { id: 'u-ada', displayName: 'Ada', tenantId: 'TN' } },
      body: { contentType: 'html', content: html },
      mentions,
    }];
  }

  function env(objects, { submit } = {}) {
    calls = [];
    const e = {
      NORMALIZE: { send: async () => {} },
      RAW: fakeBucket(Object.fromEntries(objects.map(([k, v]) => [k, JSON.stringify(v)]))),
      CHANNELS: fakeBucket(),
      DB: d1({ rules: RULES, people: PEOPLE, teams: [{ slug: 'helix', name: 'Helix' }] }),
      STAFF_DOMAINS: 'staff.example',
      TEAMS_ADMIN: {
        submit: async (input) => {
          calls.push(input);
          return submit ? submit(input) : {
            ok: true,
            created: input.emails.map((email, i) => ({ id: i, email })),
            skipped: [],
            failed: [],
            replied: true,
          };
        },
      },
    };
    e.DB.sqlite.exec(`INSERT INTO channels (source, tenant, channel_id, name, group_id,
        membership, fetched_at)
      VALUES ('teams', 'TN', '${CH}', 'aem-acme', 'G1', 'standard', '2099-01-01T00:00:00Z');
      INSERT INTO identities (source, tenant, user_id, kind, name, email, avatar, fetched_at)
      VALUES ('teams', 'TN', 'u-ada', 'person', 'Ada', 'ada@staff.example', '', '2099-01-01T00:00:00Z');
      INSERT INTO identities (source, tenant, user_id, kind, name, handle, fetched_at)
      VALUES ('teams', 'TN', '${BOT}', 'bot', 'teams-admin-agent', 'admin-bot', '2099-01-01T00:00:00Z');
      INSERT INTO bot_teams (source, tenant, bot_id, group_id, at)
      VALUES ('teams', 'TN', '${BOT}', 'G1', '2026-10-01T00:00:00Z')`);
    return e;
  }

  const replays = (e) => e.DB.rows('SELECT message_id, status, action, emails FROM admin_replays');

  it('files a bold @admin-bot command once, in its thread, for its author', async () => {
    const [key, msg] = teams('1001');
    const e = env([[key, msg]]);
    const r = await quiet(() => processKey(e, key));
    assert.equal(r.adminReplay.filed, 1);
    assert.equal(r.adminReplay.form, 'bold');
    assert.deepEqual(calls, [{
      action: 'add',
      emails: ['new.person@customer.example'],
      teamId: 'G1',
      conversationId: `${CH};messageid=1001`,
      requester: { name: 'Ada', email: 'ada@staff.example', aadObjectId: 'u-ada' },
      via: REPLAY_VIA,
      message: calls[0].message,
    }]);
    assert.match(calls[0].message, /without mentioning admin-bot/);
    assert.deepEqual(replays(e), [{
      message_id: '1001', status: 'filed', action: 'add', emails: '["new.person@customer.example"]',
    }]);
    // Delivered again (a replay, a retry): nothing is filed twice.
    const again = await quiet(() => processKey(e, key));
    assert.equal(again.adminReplay.skipped, 'filed already');
    assert.equal(calls.length, 1);
  });

  it('files a plain-text command in a reply, answering in the reply\'s thread', async () => {
    const [key, msg] = teams('1003', {
      html: '<p>@admin-bot remove gone@customer.example</p>', replyTo: '1002',
    });
    const e = env([[key, msg]]);
    const r = await quiet(() => processKey(e, key));
    assert.equal(r.adminReplay.form, 'text');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].action, 'remove');
    assert.equal(calls[0].conversationId, `${CH};messageid=1002`);
  });

  it('files nothing for a real mention, which Teams delivered', async () => {
    const [key, msg] = teams('1004', {
      html: '<p><at id="0">admin-bot</at> add a@customer.example</p>',
      mentions: [{
        id: 0,
        mentionText: 'admin-bot',
        mentioned: { application: { id: BOT, displayName: 'teams-admin-agent', applicationIdentityType: 'bot' } },
      }],
    });
    // Bold text with a real mention of the bot too (as the inbox posts a typed one, #764).
    const [key2, msg2] = teams('1005', {
      mentions: [{
        id: 0,
        mentionText: 'admin-bot',
        mentioned: { application: { id: BOT, displayName: 'teams-admin-agent', applicationIdentityType: 'bot' } },
      }],
    });
    const e = env([[key, msg], [key2, msg2]]);
    assert.equal((await quiet(() => processKey(e, key))).adminReplay, undefined);
    assert.equal((await quiet(() => processKey(e, key2))).adminReplay.skipped, 'mentioned');
    assert.equal(calls.length, 0);
    assert.deepEqual(replays(e), []);
  });

  it('files nothing for an edit of a message it filed, and files an edit that made one a command', async () => {
    const [key, msg] = teams('1006', { ago: 120000 });
    const [edited, edit] = teams('1006', {
      ago: 120000, editedAgo: 30000, html: BOLD.replace('add', 'add  '),
    });
    const [plain, plainMsg] = teams('1007', { ago: 120000, html: '<p>can someone add me?</p>' });
    const [fixed, fixedMsg] = teams('1007', {
      ago: 120000, editedAgo: 30000, html: '<p><strong>@admin-bot</strong> add me@customer.example</p>',
    });
    const e = env([[key, msg], [edited, edit], [plain, plainMsg], [fixed, fixedMsg]]);
    await quiet(() => processKey(e, key));
    const r = await quiet(() => processKey(e, edited));
    assert.equal(r.adminReplay.skipped, 'filed already');
    assert.equal(calls.length, 1);
    await quiet(() => processKey(e, plain));
    assert.equal(calls.length, 1);
    await quiet(() => processKey(e, fixed));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].emails, ['me@customer.example']);
  });

  it('files nothing for a bot, an old message, a bot not in the team, or one that answered', async () => {
    const [byBot, botMsg] = teams('1008', {
      from: { application: { id: 'b-other', displayName: 'other', applicationIdentityType: 'bot' } },
    });
    const [old, oldMsg] = teams('1009', { ago: 2 * 60 * 60 * 1000 });
    const [mine, mineMsg] = teams('1010');
    const e = env([[byBot, botMsg], [old, oldMsg], [mine, mineMsg]]);
    assert.equal((await quiet(() => processKey(e, byBot))).adminReplay, undefined);
    assert.equal((await quiet(() => processKey(e, old))).adminReplay, undefined);
    // admin-bot answered in the thread since (it got the command another way).
    e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author,
        author_key) VALUES ('teams', 'TN', ?, '1011', ?, ?, 'admin-bot', ?)`)
      .run(CH, `teams:TN:G1:${CH}:1010`, new Date().toISOString(), `teams:TN:${BOT}`);
    assert.equal((await quiet(() => processKey(e, mine))).adminReplay.skipped, 'answered');
    e.DB.sqlite.exec('DELETE FROM messages; DELETE FROM bot_teams');
    assert.equal((await quiet(() => processKey(e, mine))).adminReplay.skipped, 'bot not in this team');
    assert.equal(calls.length, 0);
  });

  it('records a refusal and a failed call, and asks neither again', async () => {
    const [key, msg] = teams('1012');
    const [key2, msg2] = teams('1013');
    let n = 0;
    const e = env([[key, msg], [key2, msg2]], {
      submit: () => {
        n += 1;
        if (n === 1) {
          return { ok: false, error: 'teamId must be the team\'s group id' };
        }
        throw new Error('network');
      },
    });
    assert.equal((await quiet(() => processKey(e, key))).adminReplay.skipped, 'refused');
    assert.equal((await quiet(() => processKey(e, key2))).adminReplay.skipped, 'unknown');
    await quiet(() => processKey(e, key));
    await quiet(() => processKey(e, key2));
    assert.equal(calls.length, 2);
    assert.deepEqual(replays(e).map((r) => r.status), ['refused', 'unknown']);
  });
});
