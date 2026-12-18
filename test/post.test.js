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
import {
  channelPlace, checkState, connections, discordMessage, finishAuth, knownMentions, learnMembers,
  makeState, keepTeamsPost, mentionable, post,
  postableChannels, seal, slackAccounts, slackBlocks, slackMarkdown, slackText, splitMentions,
  startAuth, teamsBotMessage, teamsMessage, unseal, withTypedBots, writtenMentions,
} from '../src/post.js';
import { htmlToMarkdown } from '../src/html.js';
import { suggestMentions } from '../src/mention-match.js';
import { normalize } from '../src/normalize.js';
import { d1 } from './d1.js';
import { fakeBucket, quiet } from './fakes.js';

// Made-up keys, ids and people only.
const KEY = Buffer.alloc(32, 7).toString('base64url');
const ME = {
  id: 1, email: 'ada@staff.example', name: 'Ada', teams: [{ slug: 'helix' }],
};

function env() {
  const DB = d1({
    teams: [{ slug: 'helix', name: 'Helix' }],
    people: [{
      id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['helix'],
    }],
  });
  DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
    path, any_at, updated_at) VALUES ('slack:E1:C1:1.1', 'slack', 'E1', 'C1', '1.1', 'acme', 'helix',
    'p/', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z')`).run();
  DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
    path, any_at, updated_at) VALUES ('teams:T:G:19:c:5', 'teams', 'T', '19:c', '5', 'acme', 'helix',
    'q/', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z')`).run();
  DB.sqlite.prepare(`INSERT INTO channels (source, tenant, channel_id, group_id, fetched_at)
    VALUES ('teams', 'T', '19:c', 'G1', '2026-10-21T10:00:00Z')`).run();
  return {
    DB,
    TOKEN_KEY: KEY,
    STAFF_DOMAINS: 'staff.example',
    PUBLIC_ORIGIN: 'https://opspile.test',
    SLACK_CLIENT_ID: 'cid',
    SLACK_CLIENT_SECRET: 'csecret',
    SLACK_BOT_TOKEN: 'xoxb-made-up',
    MS_TENANT_ID: 'T',
    MS_CLIENT_ID: 'mcid',
    MS_CLIENT_SECRET: 'msecret',
  };
}
const inTeam = (t) => [].concat(t).includes('helix');

// Made-up accounts: two Slack people (one a bot) and one Teams person, all in D1 already.
function withAccounts(e) {
  const add = (source, tenant, id, kind, name, person = null) => e.DB.sqlite.prepare(`INSERT INTO
    identities (source, tenant, user_id, kind, name, person, fetched_at) VALUES (?, ?, ?, ?, ?, ?,
    '2026-10-21T10:00:00Z')`).run(source, tenant, id, kind, name, person);
  add('slack', 'E1', 'U1', 'person', 'ada.l', 1);
  add('slack', 'E1', 'U2', 'person', 'Bob Builder');
  add('slack', 'E1', 'U3', 'person', 'Bea Bunny');
  add('slack', 'E1', 'B1', 'bot', 'Bobbot');
  add('slack', 'E9', 'U4', 'person', 'Bob Elsewhere');
  add('teams', 'T', 'u-bob', 'person', 'Bob Builder');
  // Teams bots: one seen in the thread's Teams team (G1), one only in another team.
  add('teams', 'T', 'b-help', 'bot', 'helper-agent');
  add('teams', 'T', 'b-else', 'bot', 'bob-bot');
  e.DB.sqlite.prepare("UPDATE identities SET handle = 'helper' WHERE user_id = 'b-help'").run();
  e.DB.sqlite.prepare(`INSERT INTO bot_teams (source, tenant, bot_id, group_id, at) VALUES
    ('teams', 'T', 'b-help', 'G1', '2026-10-21T10:00:00Z'),
    ('teams', 'T', 'b-else', 'G2', '2026-10-21T10:00:00Z')`).run();
  e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key)
    VALUES ('slack', 'E1', 'C1', '1.2', 'slack:E1:C1:1.1', '2026-10-21T10:00:00Z', 'slack:E1:U3')`).run();
  return e;
}

describe('mentions', () => {
  const ada = { id: 'U1', name: 'Ada' };
  const lovelace = { id: 'U5', name: 'Ada Lovelace' };

  it('splits @Name into mentions, longest name first, at word ends only', () => {
    assert.deepEqual(splitMentions('hi @Ada Lovelace and @Ada, not @Adam', [ada, lovelace]), [
      'hi ', lovelace, ' and ', ada, ', not @Adam',
    ]);
    assert.deepEqual(splitMentions('plain @Ada', []), ['plain @Ada']);
  });

  it('writes Slack mentions as <@id> and escapes the rest', () => {
    assert.equal(slackText('@Ada see a<b & c>d', [ada]), '<@U1> see a&lt;b &amp; c&gt;d');
    assert.equal(slackText('<@U9> by hand', []), '&lt;@U9&gt; by hand');
    assert.equal(slackText('**@Ada**, see `a<b`', [ada]), '*<@U1>*, see `a&lt;b`');
  });

  it('writes the code in a Slack link label as its text, and a mention there as @Name', () => {
    const url = 'https://acme.example/x';
    assert.equal(slackText(`[see \`foo\`](${url})`), `<${url}|see foo>`);
    assert.equal(
      slackText(`[see \`foo\` and \`bar\`](${url}) and \`baz\``),
      `<${url}|see foo and bar> and \`baz\``,
    );
    assert.equal(slackText(`[**bold** \`foo\`](${url})`), `<${url}|bold foo>`);
    // A mention beside a link is one; in its label, where Slack takes none, it is the name.
    assert.equal(slackText(`@Ada see [\`foo\`](${url})@Ada`, [ada]), `<@U1> see <${url}|foo><@U1>`);
    assert.equal(slackText(`[@Ada's \`notes\`](${url}), @Ada`, [ada]), `<${url}|@Ada's notes>, <@U1>`);
    // A table goes as a `markdown` block too, which Slack renders itself, code in labels and all.
    const table = `| a |\n|---|\n| [see \`foo\`](${url}) @Ada |`;
    assert.deepEqual(slackBlocks(table, [ada]), [{
      type: 'markdown', text: `| a |\n|---|\n| [see \`foo\`](${url}) <@U1> |`,
    }]);
    assert.equal(slackText(table, [ada]), `| a |\n|---|\n| <${url}|see foo> <@U1> |`);
  });

  it('lets no placeholder reach a posted message, on any platform', () => {
    // As a body read with one left in it would have (U+E010, src/slackmd.js).
    const body = 'a\uE010b\uE0030\uE003 [`c`](https://acme.example/x) @Ada';
    const sent = [
      slackText(body, [ada]), slackMarkdown(body, [ada]), teamsMessage(body, [ada]).body.content,
      teamsBotMessage(body, [ada]).text, discordMessage(body, [ada]).content,
    ];
    for (const out of sent) {
      assert.doesNotMatch(out, /[\uE000-\uE01F]/, out);
    }
    assert.equal(sent[0], 'ab0 <https://acme.example/x|c> <@U1>');
  });

  it('writes Teams mentions as <at> with a mention entry each', () => {
    assert.deepEqual(teamsMessage('@Ada &\n@Ada', [ada]), {
      body: { contentType: 'html', content: '<at id="0">Ada</at> &amp;<br><at id="1">Ada</at>' },
      mentions: [0, 1].map((id) => ({
        id,
        mentionText: 'Ada',
        mentioned: { user: { id: 'U1', displayName: 'Ada', userIdentityType: 'aadUser' } },
      })),
    });
    assert.deepEqual(teamsMessage('no one', [ada]), { body: { contentType: 'html', content: 'no one' } });
  });

  it('writes Teams messages as HTML from their Markdown', () => {
    const html = (md, mentions) => teamsMessage(md, mentions).body.content;
    assert.equal(
      html('**Rename** `a<b`, see the [docs](https://example.com/a?b=1&c=2) ~~now~~'),
      '<strong>Rename</strong> <code>a&lt;b</code>, see the <a href="https://example.com/a?b=1&amp;c=2">docs</a> <s>now</s>',
    );
    assert.equal(html('one\ntwo\n\nthree'), 'one<br>two<br><br>three');
    assert.equal(html('Steps:\n\n- one\n- two\n\nDone'), '<p>Steps:</p><ul><li>one</li><li>two</li></ul><p>Done</p>');
    assert.equal(html('```\na\n  b\n```'), '<pre><code>a\n  b\n</code></pre>');
    assert.equal(html('> quoted\n> twice'), '<blockquote><p>quoted<br>twice</p></blockquote>');
    assert.equal(html('<b>typed</b> &amp;'), '&lt;b&gt;typed&lt;/b&gt; &amp;');
    assert.equal(html('**@Ada** and `x`', [ada]), '<strong><at id="0">Ada</at></strong> and <code>x</code>');
    assert.equal(html(''), '');
  });

  it('reads back what it writes to Teams', () => {
    for (const md of [
      '**One** and *two*\nline\n\n- a\n- b\n\n> c\n> d\n\n```\ne\n  f\n```\n\n[g](https://example.com/)',
      '| Service | Status |\n| --- | --- |\n| API | Down |\n| Web | Up |',
      '| a | b | c |\n| :--- | ---: | :---: |\n| **d** | e \\| f | `g` |',
      '- [ ] open\n- [x] done',
      'above\n\n---\n\nbelow',
      '- a\n  - b\n    - c\n- d\n\n1. e\n   - f\n2. g',
    ]) {
      assert.equal(htmlToMarkdown(teamsMessage(md).body.content), md);
    }
    // A hard break is one break.
    assert.equal(teamsMessage('a  \nb').body.content, 'a<br>b');
  });

  it('writes a Teams bot mention as an application, so the bot receives it', () => {
    const bot = { id: 'b-help', name: 'helper', kind: 'bot' };
    assert.deepEqual(teamsMessage('@helper add x@example.com', [bot]), {
      body: { contentType: 'html', content: '<at id="0">helper</at> add x@example.com' },
      mentions: [{
        id: 0,
        mentionText: 'helper',
        mentioned: { application: { id: 'b-help', displayName: 'helper', applicationIdentityType: 'bot' } },
      }],
    });
  });

  it('suggests people in D1 on the thread platform, those in the thread first', async () => {
    const e = withAccounts(env());
    const names = async (thread, q) => (await (await mentionable(e, thread, q, inTeam)).json())
      .people.map((p) => p.name);
    assert.deepEqual(await names('slack:E1:C1:1.1', 'b'), ['Bea Bunny', 'Bob Builder']);
    assert.deepEqual(await names('slack:E1:C1:1.1', 'build'), ['Bob Builder']);
    assert.deepEqual(await names('slack:E1:C1:1.1', 'bob b'), ['Bob Builder']);
    // Staff (a known person) before others, then by name; never bots or other workspaces.
    assert.deepEqual(await names('slack:E1:C1:1.1', ''), ['Bea Bunny', 'Ada', 'Bob Builder']);
    assert.deepEqual(await names('slack:E1:C1:1.1', '%'), []);
    assert.deepEqual(await names('teams:T:G:19:c:5', 'bo'), ['Bob Builder']);
    // Teams bots of the thread's Teams team, by handle, after the people.
    assert.deepEqual(await names('teams:T:G:19:c:5', 'help'), ['helper']);
    assert.deepEqual(await names('teams:T:G:19:c:5', ''), ['Bob Builder', 'helper']);
    const helper = (await (await mentionable(e, 'teams:T:G:19:c:5', 'h', inTeam)).json()).people[0];
    assert.deepEqual(helper, {
      id: 'b-help', name: 'helper', avatar: null, here: false, staff: false, kind: 'bot',
    });
    assert.equal((await mentionable(e, 'slack:E1:C1:1.1', 'b', () => false)).status, 404);
  });

  it('finds the accounts of the @Names a text is written with', async () => {
    const e = withAccounts(env());
    const key = 'slack:E1:C1:1.1';
    const bob = { id: 'U2', name: 'Bob Builder', kind: 'person' };
    const member = e.DB.sqlite.prepare(`INSERT INTO channel_members (source, tenant, channel_id,
      user_id) VALUES ('slack', 'E1', 'C1', ?)`);
    // Outside Adobe and not in the channel: perhaps another customer's, so no mention.
    assert.deepEqual(await writtenMentions(e, key, 'Hi @Bob Builder, thanks.'), []);
    member.run('U2');
    assert.deepEqual(await writtenMentions(e, key, 'Hi @Bob Builder, thanks.'), [bob]);
    assert.deepEqual(await writtenMentions(e, key, '@Bob Builder and @Bob Builder'), [bob]);
    // Only whole names, of this workspace, of people: the rest stays text.
    assert.deepEqual(await writtenMentions(e, key, 'Hi @Bob, @Bob Elsewhere and @Bobbot'), []);
    assert.deepEqual(await writtenMentions(e, key, 'no one here'), []);
    assert.deepEqual(await writtenMentions(e, 'slack:E1:C1:9.9', '@Bob Builder'), []);
    // Two accounts with one name, only one of them in the channel: that one.
    e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, fetched_at)
      VALUES ('slack', 'E1', 'U9', 'person', 'Bob Builder', '2026-10-21T10:00:00Z')`).run();
    assert.deepEqual(await writtenMentions(e, key, '@Bob Builder'), [bob]);
    // Both in it: neither is guessed, nor someone named by the name's first word.
    member.run('U9');
    e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, staff,
      fetched_at) VALUES ('slack', 'E1', 'U11', 'person', 'Bob', 1, '2026-10-21T10:00:00Z')`).run();
    const text = '@Bob Builder can you send it?';
    assert.deepEqual(await writtenMentions(e, key, text), []);
    assert.equal(slackText(text, await writtenMentions(e, key, text)), text);
    // That first word alone is that one.
    assert.deepEqual(await writtenMentions(e, key, 'cc @Bob'), [
      { id: 'U11', name: 'Bob', kind: 'person' },
    ]);
    // Unless one of them posted in the thread: the one a reply there names.
    e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at,
      author_key) VALUES ('slack', 'E1', 'C1', '1.4', 'slack:E1:C1:1.1', '2026-10-21T10:00:00Z',
      'slack:E1:U9')`).run();
    assert.equal(slackText(text, await writtenMentions(e, key, text)), '<@U9> can you send it?');
  });

  it('finds @Names that are not all letters, and mentions them on Slack', async () => {
    const e = withAccounts(env());
    const key = 'slack:E1:C1:1.1';
    const add = e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name,
      fetched_at) VALUES ('slack', 'E1', ?, 'person', ?, '2026-10-21T10:00:00Z')`);
    // Made-up names as Slack shows them: a company after a dash, pronouns, an apostrophe, accents.
    add.run('U31', 'Cy Young - Acme');
    add.run('U32', 'Di Duck (she/her)');
    add.run('U33', 'Ed O\u2019Hare');
    add.run('U34', 'Fe\u0301lix Nu\u0301n\u0303ez');
    for (const id of ['U31', 'U32', 'U33', 'U34']) {
      e.DB.sqlite.prepare(`INSERT INTO channel_members (source, tenant, channel_id, user_id)
        VALUES ('slack', 'E1', 'C1', ?)`).run(id);
    }
    const text = '@Cy Young - Acme one small fix.\n\n(@Di Duck (she/her)), **@Ed O\u2019Hare**'
      + ' and @Fe\u0301lix Nu\u0301n\u0303ez: thanks!';
    const found = await writtenMentions(e, key, text);
    assert.deepEqual(found.map((m) => m.id).sort(), ['U31', 'U32', 'U33', 'U34']);
    assert.equal(
      slackText(text, found),
      '<@U31> one small fix.\n\n(<@U32>), *<@U33>* and <@U34>: thanks!',
    );
  });

  it('finds an @Name its account writes in another order, among the channel\'s people', async () => {
    const e = withAccounts(env());
    const key = 'slack:E1:C1:1.1';
    const add = e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name,
      staff, fetched_at) VALUES ('slack', 'E1', ?, 'person', ?, ?, '2026-10-21T10:00:00Z')`);
    const member = e.DB.sqlite.prepare(`INSERT INTO channel_members (source, tenant, channel_id,
      user_id) VALUES ('slack', 'E1', 'C1', ?)`);
    // Made-up people, named as some tenants name them.
    add.run('U41', 'Lark, Gil (Acme)', 0);
    add.run('U42', 'Moss Hal', 0);
    add.run('U44', 'Ivo Reed', 0);
    add.run('U45', 'Reed, Ivo', 1);
    member.run('U42');
    // Not in the channel: nobody, though the name is theirs in another order.
    assert.deepEqual(await writtenMentions(e, key, 'Hi @Gil Lark, thanks'), []);
    member.run('U41');
    // A colleague named by the first word: the longer name in another order is still found.
    add.run('U43', 'Gil', 1);
    const text = 'Hi @Gil Lark and @hal moss: see @Gil.';
    const found = await writtenMentions(e, key, text);
    assert.deepEqual(found.sort((a, b) => a.id.localeCompare(b.id)), [
      { id: 'U41', name: 'Gil Lark', kind: 'person' },
      { id: 'U42', name: 'hal moss', kind: 'person' },
      { id: 'U43', name: 'Gil', kind: 'person' },
    ]);
    assert.equal(slackText(text, found), 'Hi <@U41> and <@U42>: see <@U43>.');
    // A name someone has exactly is theirs, whoever in the channel has it in another order.
    member.run('U45');
    assert.deepEqual(await writtenMentions(e, key, '@Ivo Reed'), []);
    // One word is no name in another order.
    assert.deepEqual(await writtenMentions(e, key, '@Moss'), []);
  });

  it('mentions the account a person uses when they have two of one name', async () => {
    const e = withAccounts(env());
    const key = 'slack:E1:C1:1.1';
    const add = e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name,
      person, fetched_at) VALUES ('slack', 'E1', ?, 'person', 'Ada', 1, '2026-10-21T10:00:00Z')`);
    const member = e.DB.sqlite.prepare(`INSERT INTO channel_members (source, tenant, channel_id,
      user_id) VALUES ('slack', 'E1', ?, ?)`);
    // Ada (person 1) has a second account, from another workspace of the grid.
    add.run('U7');
    const adaAs = (id) => [{ id, name: 'Ada', kind: 'person' }];
    // Neither is in the channel: the one in more channels.
    member.run('C2', 'U7');
    assert.deepEqual(await writtenMentions(e, key, 'cc @Ada'), adaAs('U7'));
    member.run('C2', 'U1');
    member.run('C3', 'U1');
    assert.deepEqual(await writtenMentions(e, key, 'cc @Ada'), adaAs('U1'));
    // The one in the channel.
    member.run('C1', 'U7');
    assert.deepEqual(await writtenMentions(e, key, 'cc @Ada'), adaAs('U7'));
    // Both in it: again the one in more channels.
    member.run('C1', 'U1');
    assert.deepEqual(await writtenMentions(e, key, 'cc @Ada'), adaAs('U1'));
    // Someone else of that name, in the channel too: nobody.
    e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, fetched_at)
      VALUES ('slack', 'E1', 'U8', 'person', 'Ada', '2026-10-21T10:00:00Z')`).run();
    member.run('C1', 'U8');
    assert.deepEqual(await writtenMentions(e, key, 'cc @Ada'), []);
  });

  it('suggests one account a person: the one a mention reaches', async () => {
    const e = withAccounts(env());
    // Ada (person 1) also has a guest account in another workspace, in no channel here.
    e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, person, home,
      fetched_at) VALUES ('slack', 'E1', 'U0', 'person', 'ada', 1, 'T-ELSE', '2026-10-21T10:00:00Z')`).run();
    const member = e.DB.sqlite.prepare(`INSERT INTO channel_members (source, tenant, channel_id,
      user_id) VALUES ('slack', 'E1', ?, ?)`);
    const adaIds = async () => {
      const { people, pool } = await (await mentionable(e, 'slack:E1:C1:1.1', 'ad', inTeam, { pool: true })).json();
      return [people.filter((p) => p.name === 'Ada').map((p) => p.id),
        pool.accounts.filter((p) => p.name === 'Ada').map((p) => p.id)];
    };
    // Neither in a channel: the one of the thread's own workspace.
    assert.deepEqual(await adaIds(), [['U1'], ['U1']]);
    // The other one, in the channel: that one.
    member.run('C1', 'U0');
    assert.deepEqual(await adaIds(), [['U0'], ['U0']]);
    // Both in it: hers, of the thread's own workspace.
    member.run('C1', 'U1');
    assert.deepEqual(await adaIds(), [['U1'], ['U1']]);

    // Mentioning the other one mentions the one in the channel, once.
    const t = { source: 'slack', tenant: 'E1', channel_id: 'C1' };
    assert.deepEqual(await knownMentions(e, t, [{ id: 'U0' }, { id: 'U1' }, { id: 'U2' }]), [
      { id: 'U1', name: 'Ada', kind: 'person' }, { id: 'U2', name: 'Bob Builder', kind: 'person' },
    ]);
  });

  it('suggests a person once with what all of their accounts have', async () => {
    const e = withAccounts(env());
    const { sqlite } = e.DB;
    // Ada's account from another workspace posted in the thread, under another login; hers of
    // the thread's own workspace is in the channel.
    sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, person, home,
      aliases, fetched_at) VALUES ('slack', 'E1', 'U0', 'person', 'ada', 1, 'T-ELSE',
      '["countess"]', '2026-10-21T10:00:00Z')`).run();
    sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key)
      VALUES ('slack', 'E1', 'C1', '1.3', 'slack:E1:C1:1.1', '2026-10-21T10:00:00Z',
        'slack:E1:U0')`).run();
    sqlite.prepare(`INSERT INTO channel_members (source, tenant, channel_id, user_id)
      VALUES ('slack', 'E1', 'C1', 'U1')`).run();
    // Someone outside Adobe with two accounts of one mail address: a guest one in the grid,
    // and a full one, neither in the channel.
    const customer = sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name,
      email, guest, fetched_at) VALUES ('slack', 'E1', ?, 'person', 'Cy Cust', ?, ?,
      '2026-10-21T10:00:00Z')`);
    customer.run('U8', 'cy@customer.example', 1);
    customer.run('U9', 'Cy@Customer.example', 0);
    const { people, pool } = await (await mentionable(e, 'slack:E1:C1:1.1', '', inTeam, {
      pool: true,
    })).json();
    const hers = pool.accounts.filter((a) => a.name === 'Ada');
    assert.deepEqual(hers.map((a) => [a.id, a.here, a.member, a.staff]), [['U1', true, true, true]]);
    // Her other account's names find her too.
    assert.ok(hers[0].aliases.includes('countess'));
    assert.ok(hers[0].aliases.includes('ada.l'));
    assert.deepEqual(pool.accounts.filter((a) => a.name === 'Cy Cust').map((a) => a.id), ['U9']);
    assert.equal(people.filter((p) => p.name === 'Ada').length, 1);
    const found = await (await mentionable(e, 'slack:E1:C1:1.1', 'countess', inTeam)).json();
    assert.deepEqual(found.people.map((p) => p.id), ['U1']);
    // Written by name, or picked by either account, the mention goes to that one.
    const t = { source: 'slack', tenant: 'E1', channel_id: 'C1' };
    assert.deepEqual(await knownMentions(e, t, ['U8', 'U0']), [
      { id: 'U1', name: 'Ada', kind: 'person' }, { id: 'U9', name: 'Cy Cust', kind: 'person' },
    ]);
    // Written by an agent, a customer in no channel here stays text.
    const written = await writtenMentions(e, 'slack:E1:C1:1.1', 'cc @Cy Cust and @Ada');
    assert.deepEqual(written.map((m) => `${m.id} ${m.name}`).sort(), ['U1 Ada']);
  });

  // Made-up: a colleague who never posted in the thread, with a login unlike her name.
  function withColleagues(e) {
    const insert = e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name,
      email, aliases, staff, fetched_at) VALUES ('slack', 'E1', ?, 'person', ?, ?, ?, ?,
      '2026-10-21T10:00:00Z')`);
    const add = (id, name, { email = null, aliases = null, staff = false } = {}) => insert
      .run(id, name, email, aliases && JSON.stringify(aliases), staff ? 1 : null);
    add('U10', 'Kira Selby', { email: 'kira.s@staff.example', aliases: ['kselby', 'Kiki'], staff: true });
    // Staff whose last name starts with K, sorted before her by name.
    ['Ann Kahn', 'Ben Katz', 'Cy Kehl', 'Di Kerr', 'Ed Kidd', 'Flo Kim', 'Gus Klee', 'Hal Knox']
      .forEach((name, i) => add(`U2${i}`, name, { staff: true }));
    return e;
  }

  it('finds a colleague by any case, the start of any name, her login or her mail', async () => {
    const e = withColleagues(withAccounts(env()));
    const names = async (q) => (await (await mentionable(e, 'slack:E1:C1:1.1', q, inTeam)).json())
      .people.map((p) => p.name);
    const typed = ['K', 'k', 'KI', 'kira', 'Kira S', 'sel', 'SELBY', 'kse', 'KSEL', 'kiki', 'kira.s',
      'selby k'];
    const found = await Promise.all(typed.map(names));
    typed.forEach((q, i) => assert.ok(found[i].includes('Kira Selby'), q));
    // Her first name starts with K: she comes before the eight whose last name does.
    assert.equal((await names('K'))[0], 'Kira Selby');
    assert.deepEqual(await names('kse'), ['Kira Selby']);
    // The mail's domain is no name.
    assert.deepEqual(await names('staff'), []);
  });

  it('puts the members of the channel after the thread, before everyone else', async () => {
    const e = withColleagues(withAccounts(env()));
    e.DB.sqlite.prepare(`INSERT INTO channel_members (source, tenant, channel_id, user_id)
      VALUES ('slack', 'E1', 'C1', 'U27')`).run();
    // Posted in another thread of the channel: a member too.
    e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key)
      VALUES ('slack', 'E1', 'C1', '2.1', 'slack:E1:C1:2.1', '2026-10-21T10:00:00Z', 'slack:E1:U26')`).run();
    const { people } = await (await mentionable(e, 'slack:E1:C1:1.1', 'k', inTeam)).json();
    assert.deepEqual(people.slice(0, 3).map((p) => [p.name, p.member]), [
      ['Gus Klee', true], ['Hal Knox', true], ['Kira Selby', false],
    ]);
    const { people: blank } = await (await mentionable(e, 'slack:E1:C1:1.1', '', inTeam)).json();
    assert.deepEqual(blank.slice(0, 3).map((p) => [p.name, p.here, p.member]), [
      ['Bea Bunny', true, true], ['Gus Klee', false, true], ['Hal Knox', false, true],
    ]);
  });

  it('counts whoever posted anywhere in the Teams team as a member', async () => {
    const e = withAccounts(env());
    e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, fetched_at)
      VALUES ('teams', 'T', 'u-zed', 'person', 'Bo Zed', '2026-10-21T10:00:00Z')`).run();
    e.DB.sqlite.prepare(`INSERT INTO channels (source, tenant, channel_id, group_id, fetched_at)
      VALUES ('teams', 'T', '19:other', 'G1', '2026-10-21T10:00:00Z')`).run();
    e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key)
      VALUES ('teams', 'T', '19:other', '9', 'teams:T:G:19:other:9', '2026-10-21T10:00:00Z',
        'teams:T:u-zed')`).run();
    const { people } = await (await mentionable(e, 'teams:T:G:19:c:5', 'B', inTeam)).json();
    assert.deepEqual(people.map((p) => [p.name, p.member]), [['Bo Zed', true], ['Bob Builder', false]]);
  });

  it('says who is not in the Teams team, once its members are listed in full', async () => {
    const e = withAccounts(env());
    e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, fetched_at)
      VALUES ('teams', 'T', 'u-bea', 'person', 'Bea Inside', '2026-10-21T10:00:00Z')`).run();
    e.DB.sqlite.prepare(`INSERT INTO channel_members (source, tenant, channel_id, user_id)
      VALUES ('teams', 'T', '19:c', 'u-bea')`).run();
    const ask = async () => (await mentionable(e, 'teams:T:G:19:c:5', 'b', inTeam, { pool: true })).json();
    // Never listed: nobody can be said to be out.
    let { people, pool } = await ask();
    assert.deepEqual(people.map((p) => [p.name, p.member, Boolean(p.outside)]), [
      ['Bea Inside', true, false], ['Bob Builder', false, false],
    ]);
    e.DB.sqlite.prepare('UPDATE channels SET members_at = ? WHERE channel_id = ?')
      .run('2026-10-21T10:00:00Z', '19:c');
    ({ people, pool } = await ask());
    assert.deepEqual(people.map((p) => [p.name, Boolean(p.outside)]), [
      ['Bea Inside', false], ['Bob Builder', true],
    ]);
    assert.equal(pool.accounts.find((a) => a.id === 'u-bob').outside, true);
    assert.deepEqual(suggestMentions(pool, 'b'), people);
    // A list that failed, or a shared channel's, says nothing of it.
    for (const set of ["members_error = 'graph members 403'", 'shared = 1']) {
      e.DB.sqlite.prepare(`UPDATE channels SET ${set} WHERE channel_id = ?`).run('19:c');
      // eslint-disable-next-line no-await-in-loop
      assert.ok(!(await ask()).people.some((p) => p.outside), set);
      e.DB.sqlite.prepare(`UPDATE channels SET members_error = NULL, shared = 0
        WHERE channel_id = ?`).run('19:c');
    }
  });

  it('lists the channel\'s members once a week, and looks up the ones it never saw', async () => {
    const e = withAccounts(env());
    e.DB.sqlite.prepare(`INSERT INTO channels (source, tenant, channel_id, fetched_at)
      VALUES ('slack', 'E1', 'C1', '2026-10-21T10:00:00Z')`).run();
    const listed = [];
    const slack = async (method, params) => {
      listed.push([method, params.channel]);
      return { ok: true, members: ['U2', 'U-NEW'] };
    };
    const looked = [];
    const getIdentity = async (env2, ref) => {
      looked.push(ref.userId);
      env2.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, aliases,
        fetched_at) VALUES (?, ?, ?, 'person', 'Nia Quiet', '["nquiet"]', '2026-10-21T10:00:00Z')`)
        .run(ref.source, ref.tenant, ref.userId);
    };
    const t = { source: 'slack', tenant: 'E1', channel_id: 'C1' };
    const now = Date.parse('2026-10-22T10:00:00Z');
    assert.deepEqual(await learnMembers(e, t, { now, slack, getIdentity }), {
      members: 2, looked_up: 1,
    });
    assert.deepEqual(listed, [['conversations.members', 'C1']]);
    assert.deepEqual(looked, ['U-NEW']);
    // Never posted, now found by login, as a member of the channel.
    const { people } = await (await mentionable(e, 'slack:E1:C1:1.1', 'nqu', inTeam)).json();
    assert.deepEqual(people.map((p) => [p.name, p.member]), [['Nia Quiet', true]]);
    // A day later: still fresh. Eight days later: listed again.
    assert.deepEqual(await learnMembers(e, t, { now: now + 86400000, slack, getIdentity }), {
      skipped: 'listed recently',
    });
    await learnMembers(e, t, { now: now + 8 * 86400000, slack, getIdentity });
    assert.equal(listed.length, 2);
    assert.deepEqual(looked, ['U-NEW']);
    assert.deepEqual(await learnMembers(e, { ...t, source: 'discord' }), { skipped: 'members are not listed here' });
  });

  it('answers with the pool, from which the page suggests as the Worker does', async () => {
    const e = withColleagues(withAccounts(env()));
    e.DB.sqlite.prepare(`INSERT INTO channel_members (source, tenant, channel_id, user_id)
      VALUES ('slack', 'E1', 'C1', 'U27')`).run();
    const ask = async (thread, q, opts) => (await mentionable(e, thread, q, inTeam, opts)).json();
    const { pool } = await ask('slack:E1:C1:1.1', '', { pool: true });
    const kira = pool.accounts.find((a) => a.name === 'Kira Selby');
    // Only what is set, and the mail without its domain.
    assert.deepEqual(kira, {
      id: 'U10', name: 'Kira Selby', aliases: ['kselby', 'Kiki', 'kira.s'], staff: true,
    });
    assert.equal(pool.accounts.find((a) => a.id === 'U27').member, true);
    for (const [thread, typed] of [['slack:E1:C1:1.1', ['', 'k', 'KSEL', 'kira.s', 'b', 'bob b', 'staff', 'x y']],
      ['teams:T:G:19:c:5', ['', 'b', 'help', 'h']]]) {
      // eslint-disable-next-line no-await-in-loop
      const { pool: p } = await ask(thread, '', { pool: true });
      for (const q of typed) {
        // eslint-disable-next-line no-await-in-loop
        const { people, pool: none } = await ask(thread, q);
        assert.equal(none, undefined);
        assert.deepEqual(suggestMentions(p, q), people, `${thread} ${q}`);
      }
    }
  });

  it('gives no pool to a viewer who may not see the thread', async () => {
    const e = withAccounts(env());
    const res = await mentionable(e, 'slack:E1:C1:1.1', 'b', async () => false, { pool: true });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'not found' });
  });

  it('lists the members in the background when the suggestions open', async () => {
    const e = withAccounts(env());
    const waited = [];
    await mentionable(e, 'slack:E1:C1:1.1', 'b', inTeam, { waitUntil: (p) => waited.push(p) });
    assert.equal(waited.length, 0);
    await mentionable(e, 'slack:E1:C1:1.1', '', inTeam, { waitUntil: (p) => waited.push(p) });
    assert.equal(waited.length, 1);
    await waited[0];
  });

  it('lists the members again for a name nobody matches: someone may just have been added', async () => {
    const e = withAccounts(env());
    // Listed a minute ago (the @ of the request to the admin bot), before they were added.
    const now = Date.now();
    e.DB.sqlite.prepare('UPDATE channels SET members_at = ? WHERE channel_id = ?')
      .run(new Date(now - 60 * 1000).toISOString(), '19:c');
    const graphed = [];
    let team = [{ userId: 'u-bob', email: null, displayName: 'Bob Builder' }];
    const graph = async (path) => {
      graphed.push(path);
      return Response.json({ value: team });
    };
    const looked = [];
    const getIdentity = async (env2, ref) => {
      looked.push(ref.userId);
      env2.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name,
        fetched_at) VALUES (?, ?, ?, 'person', 'Ash Newcomer', '2026-10-21T10:00:00Z')`)
        .run(ref.source, ref.tenant, ref.userId);
    };
    const learn = { graph, getIdentity };
    const ask = async (q) => (await mentionable(e, 'teams:T:G:19:c:5', q, inTeam, {
      learn, pool: true,
    })).json();
    // Nobody new in the Teams team: listed, nothing looked up, still nobody.
    assert.deepEqual((await ask('ash')).people, []);
    assert.deepEqual([graphed.length, looked], [1, []]);
    // Listed just now: typing on lists nothing again.
    assert.deepEqual((await ask('ashn')).people, []);
    assert.equal(graphed.length, 1);
    // Half a minute later the admin bot has added them: listed, looked up, and in the answer,
    // and in its pool, as a member.
    team = [...team, { userId: 'u-ash', email: null, displayName: 'Ash Newcomer' }];
    e.DB.sqlite.prepare('UPDATE channels SET members_at = ? WHERE channel_id = ?')
      .run(new Date(now - 31 * 1000).toISOString(), '19:c');
    const { people, pool } = await ask('ash');
    assert.deepEqual(people.map((p) => [p.id, p.name, p.member]), [['u-ash', 'Ash Newcomer', true]]);
    assert.ok(pool.accounts.some((a) => a.id === 'u-ash' && a.member));
    assert.deepEqual([graphed.length, looked], [2, ['u-ash']]);
    // A name that matches someone lists nobody.
    e.DB.sqlite.prepare('UPDATE channels SET members_at = NULL WHERE channel_id = ?').run('19:c');
    await ask('bob');
    assert.equal(graphed.length, 2);
  });
});

describe('channels to start a thread in', () => {
  const thread = (e, id, channel, {
    source = 'slack', team = 'helix', kind = 'channel', at = '2026-10-21T10:00:00Z',
  } = {}) => e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id,
    org, team, path, kind, channel_name, any_at, updated_at) VALUES (?, ?, 'E1', ?, ?, 'acme', ?,
    'r/', ?, ?, ?, ?)`).run(id, source, channel, id, team, kind, `name-${channel}`, at, at);
  const list = async (e, me = ME) => (await (await postableChannels(e, me)).json()).channels;

  it('lists the viewer\'s teams\' conversations, latest first, without Discord', async () => {
    const e = env();
    thread(e, 'n1', 'C2', { at: '2026-10-22T10:00:00Z' });
    thread(e, 'n2', 'CA', { kind: 'alert' });
    thread(e, 'n3', 'CI', { kind: 'ignore' });
    thread(e, 'n4', 'D1', { source: 'discord' });
    thread(e, 'n5', 'CO', { team: 'other' });
    assert.deepEqual((await list(e)).map((c) => c.ref), ['slack:E1:C2', 'slack:E1:C1', 'teams:T:19:c']);
    assert.deepEqual((await list(e))[0], {
      ref: 'slack:E1:C2',
      source: 'slack',
      name: 'name-C2',
      group: null,
      org: 'acme',
      orgName: 'acme',
      teams: ['helix'],
      personal: false,
    });
  });

  it('lists channels shared with a team, and those of the personal view', async () => {
    const e = env();
    thread(e, 'n1', 'CS', { team: 'other' });
    thread(e, 'n2', 'CP', { team: 'other' });
    thread(e, 'n3', 'CX', { team: 'other' });
    e.DB.sqlite.prepare(`INSERT INTO channel_teams (source, channel_id, team, added_at)
      VALUES ('slack', 'CS', 'helix', '2026-10-21T10:00:00Z')`).run();
    e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, person)
      VALUES ('slack', 'E1', 'CP', 'm1', 'n2', '2026-10-21T10:00:00Z', 1)`).run();
    const channels = await list(e);
    assert.deepEqual(channels.find((c) => c.ref === 'slack:E1:CS').teams, ['other', 'helix']);
    assert.equal(channels.find((c) => c.ref === 'slack:E1:CP').personal, true);
    assert.equal(channels.some((c) => c.ref === 'slack:E1:CX'), false);
    // Someone on no team has their personal view only.
    assert.deepEqual((await list(e, { ...ME, teams: [] })).map((c) => c.ref), ['slack:E1:CP']);
  });

  it('suggests people for a channel, none of them in a thread yet', async () => {
    const e = withAccounts(env());
    const names = async (channel, ok = inTeam) => {
      const res = await mentionable(e, null, 'bob', ok, { channel });
      return res.ok ? (await res.json()).people.map((p) => [p.name, p.here]) : res.status;
    };
    assert.deepEqual(await names('slack:E1:C1'), [['Bob Builder', false]]);
    assert.deepEqual(await names('teams:T:19:c'), [['Bob Builder', false]]);
    assert.equal(await names('slack:E1:C1', () => false), 404);
    assert.equal(await names('slack:E1:nope'), 404);
  });
});

describe('token sealing and OAuth state', () => {
  it('round-trips a sealed token and never stores it in the clear', async () => {
    const e = env();
    const sealed = await seal(e, 'xoxp-secret');
    assert.doesNotMatch(sealed, /xoxp/);
    assert.equal(await unseal(e, sealed), 'xoxp-secret');
    assert.notEqual(await seal(e, 'xoxp-secret'), sealed); // fresh IV
  });

  it('accepts only its own, fresh state for the same person and platform', async () => {
    const e = env();
    const s = await makeState(e, 1, 'slack', 1000);
    assert.equal(await checkState(e, s, 1, 'slack', 2000), true);
    assert.equal(await checkState(e, s, 2, 'slack', 2000), false);
    assert.equal(await checkState(e, s, 1, 'teams', 2000), false);
    assert.equal(await checkState(e, s, 1, 'slack', 1000 + 11 * 60 * 1000), false);
    assert.equal(await checkState(e, `${s.split('.')[0]}.forged`, 1, 'slack', 2000), false);
  });
});

describe('connecting and posting', () => {
  const real = globalThis.fetch;
  let calls;
  beforeEach(() => {
    calls = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      calls.push({ u, init });
      if (u.endsWith('/oauth.v2.access')) {
        return Response.json({
          ok: true, enterprise: { id: 'E1' }, authed_user: { id: 'U1', access_token: 'xoxp-ada', scope: 'chat:write' },
        });
      }
      if (u.includes('/users.info')) {
        const user = new URL(u).searchParams.get('user');
        const email = user === 'U1' ? 'ada@staff.example' : 'eve@else.example';
        return Response.json({ ok: true, user: { id: user, real_name: 'X', profile: { email } } });
      }
      if (u.endsWith('/chat.postMessage')) {
        return Response.json({ ok: true, ts: '1.9' });
      }
      if (u.endsWith('/oauth2/v2.0/token')) {
        return Response.json({ access_token: 'ms-ada', refresh_token: 'ms-refresh', expires_in: 3600 });
      }
      if (u.includes('/v1.0/me?')) {
        return Response.json({ id: 'u-ada', mail: 'ada@staff.example' });
      }
      if (u.includes('/v1.0/users/')) {
        return Response.json({ displayName: 'Ada', mail: 'ada@staff.example' });
      }
      if (u.includes('/replies') || u.endsWith('/messages')) {
        return Response.json({ id: '9' }, { status: 201 });
      }
      throw new Error(`unexpected ${u}`);
    };
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('asks the person to connect before the first reply', async () => {
    const res = await post(env(), ME, { thread: 'slack:E1:C1:1.1', text: 'hi' }, inTeam);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).connect, 'slack');
  });

  it('connects Slack, then replies in the thread as the person', async () => {
    const e = env();
    const state = await makeState(e, 1, 'slack');
    const back = await finishAuth(e, ME, 'slack', new URL(`https://opspile.test/api/auth/slack/callback?code=c&state=${state}`));
    assert.equal(back.headers.get('location'), 'https://opspile.test/inbox/@me?connected=slack');
    assert.deepEqual(await connections(e, 1), { slack: true, teams: false, discord: false });
    assert.doesNotMatch(JSON.stringify(e.DB.rows('SELECT * FROM user_tokens')), /xoxp-ada/);

    const res = await post(e, ME, { thread: 'slack:E1:C1:1.1', text: 'On it.' }, inTeam);
    assert.equal(res.status, 200);
    const sent = calls.find((c) => c.u.endsWith('/chat.postMessage'));
    assert.equal(sent.init.headers.authorization, 'Bearer xoxp-ada');
    assert.deepEqual(JSON.parse(sent.init.body), { channel: 'C1', thread_ts: '1.1', text: 'On it.' });
  });

  it('connects and replies in another Slack org through its own app, account by account', async () => {
    const e = {
      ...env(),
      SLACK_APPS: JSON.stringify([{ name: 'corp', tenants: ['E2'], clientId: 'cid-corp' }]),
      SLACK_CORP_CLIENT_SECRET: 'csecret-corp',
      SLACK_CORP_BOT_TOKEN: 'xoxb-corp',
    };
    e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      path, any_at, updated_at) VALUES ('slack:E2:C2:2.1', 'slack', 'E2', 'C2', '2.1', 'acme', 'helix',
      'r/', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z')`).run();
    await finishAuth(e, ME, 'slack', new URL(`https://opspile.test/api/auth/slack/callback?code=c&state=${await makeState(e, 1, 'slack')}`));
    // Connected in the first org: the other org's thread asks for its own account.
    const ask = await post(e, ME, { thread: 'slack:E2:C2:2.1', text: 'hi' }, inTeam);
    assert.equal(ask.status, 409);
    assert.equal((await ask.json()).connect, 'slack:corp');

    const start = await startAuth(e, ME, 'slack', { app: 'corp' });
    const consent = new URL(start.headers.get('location'));
    assert.equal(consent.searchParams.get('client_id'), 'cid-corp');
    // Every app comes back to the one callback, the state says which.
    assert.equal(consent.searchParams.get('redirect_uri'), 'https://opspile.test/api/auth/slack/callback');
    calls.length = 0;
    await finishAuth(e, ME, 'slack', new URL(`https://opspile.test/api/auth/slack/callback?code=c&state=${consent.searchParams.get('state')}`));
    const redeem = calls.find((c) => c.u.endsWith('/oauth.v2.access'));
    assert.equal(redeem.init.body.get('client_id'), 'cid-corp');
    assert.equal(redeem.init.body.get('client_secret'), 'csecret-corp');
    assert.deepEqual(await connections(e, 1), {
      slack: true, 'slack:corp': true, teams: false, discord: false,
    });
    assert.deepEqual(e.DB.rows('SELECT platform FROM user_tokens ORDER BY platform').map((r) => r.platform), ['slack', 'slack:corp']);

    const res = await post(e, ME, { thread: 'slack:E2:C2:2.1', text: 'On it.' }, inTeam);
    assert.equal(res.status, 200);
    assert.equal(slackAccounts(e).E2, 'slack:corp');
    assert.equal((await startAuth(e, ME, 'slack', { app: 'nope' })).status, 404);
  });

  it('sends a table to Slack as a markdown block, with mentions, the text as mrkdwn', async () => {
    const e = withAccounts(env());
    await e.DB.sqlite.prepare(`INSERT INTO user_tokens (person, platform, user_id, access_token,
      updated_at) VALUES (1, 'slack', 'U1', ?, '2026-10-21T10:00:00Z')`).run(await seal(e, 'xoxp-ada'));
    const text = '@Bob Builder, **per minute**:\n\n| UTC | total |\n|---|---|\n| 13:18 | 16,172 |';
    const res = await post(e, ME, { thread: 'slack:E1:C1:1.1', text, mentions: [{ id: 'U2' }] }, inTeam);
    assert.equal(res.status, 200);
    const sent = JSON.parse(calls.find((c) => c.u.endsWith('/chat.postMessage')).init.body);
    assert.deepEqual(sent.blocks, [{ type: 'markdown', text: text.replace('@Bob Builder', '<@U2>') }]);
    assert.match(sent.text, /^<@U2>, \*per minute\*:/);
  });

  it('sends a table as text alone when Slack refuses its blocks', async () => {
    const e = env();
    await e.DB.sqlite.prepare(`INSERT INTO user_tokens (person, platform, user_id, access_token,
      updated_at) VALUES (1, 'slack', 'U1', ?, '2026-10-21T10:00:00Z')`).run(await seal(e, 'xoxp-ada'));
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => (String(url).endsWith('/chat.postMessage')
      && JSON.parse(init.body).blocks
      ? (calls.push({ u: String(url), init }), Response.json({ ok: false, error: 'invalid_blocks' }))
      : inner(url, init));
    const res = await post(e, ME, { thread: 'slack:E1:C1:1.1', text: '| a |\n|---|\n| 1 |' }, inTeam);
    assert.equal(res.status, 200);
    const posts = calls.filter((c) => c.u.endsWith('/chat.postMessage'));
    assert.equal(posts.length, 2);
    assert.equal(JSON.parse(posts[1].init.body).blocks, undefined);
  });

  it('keeps a folded root in its group once a reply of the group goes to its thread', async () => {
    const e = env();
    await e.DB.sqlite.prepare(`INSERT INTO user_tokens (person, platform, user_id, access_token,
      updated_at) VALUES (1, 'slack', 'U1', ?, '2026-10-21T10:00:00Z')`).run(await seal(e, 'xoxp-ada'));
    e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      path, any_at, logical_thread, logical_via, updated_at) VALUES ('slack:E1:C1:1.5', 'slack', 'E1',
      'C1', '1.5', 'acme', 'helix', 'p/', '2026-10-21T11:00:00Z', 'slack:E1:C1:1.1', 'clef',
      '2026-10-21T11:00:00Z')`).run();
    const routed = () => e.DB.rows('SELECT thread FROM threads WHERE routed_at IS NOT NULL')
      .map((r) => r.thread);
    // The member's own entry (a link to it): the person chose that thread.
    await post(e, ME, { thread: 'slack:E1:C1:1.5', text: 'Hi.' }, inTeam);
    assert.deepEqual(routed(), []);
    // The group's entry: the inbox picks the latest member, which is held in the group now.
    const res = await post(e, ME, { thread: 'slack:E1:C1:1.1', text: 'On it.' }, inTeam);
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(calls.at(-1).init.body).thread_ts, '1.5');
    assert.deepEqual(routed(), ['slack:E1:C1:1.5']);
    const [{ routed_at: first }] = e.DB.rows('SELECT routed_at FROM threads WHERE routed_at IS NOT NULL');
    await post(e, ME, { thread: 'slack:E1:C1:1.1', text: 'Again.' }, inTeam);
    assert.deepEqual(e.DB.rows('SELECT routed_at FROM threads WHERE routed_at IS NOT NULL'), [{ routed_at: first }]);
  });

  it('sends emoji names as the platform knows them, and says what it sent', async () => {
    const e = env();
    await e.DB.sqlite.prepare(`INSERT INTO user_tokens (person, platform, user_id, access_token,
      updated_at) VALUES (1, 'slack', 'U1', ?, '2026-10-21T10:00:00Z')`).run(await seal(e, 'xoxp-ada'));
    const res = await post(e, ME, { thread: 'slack:E1:C1:1.1', text: 'never mind :facepalm:' }, inTeam);
    const sent = JSON.parse(calls.find((c) => c.u.endsWith('/chat.postMessage')).init.body);
    assert.equal(sent.text, 'never mind :face_palm:');
    assert.equal((await res.json()).text, 'never mind :face_palm:');

    await e.DB.sqlite.prepare(`INSERT INTO user_tokens (person, platform, user_id, access_token,
      updated_at) VALUES (1, 'teams', 'u-ada', ?, '2026-10-21T10:00:00Z')`).run(await seal(e, 'ms-ada'));
    const teams = await post(e, ME, { thread: 'teams:T:G:19:c:5', text: 'done :white_check_mark:' }, inTeam);
    assert.equal(teams.status, 200);
    const reply = JSON.parse(calls.find((c) => c.u.includes('/replies')).init.body);
    assert.equal(reply.body.content, 'done ✅');
  });

  it('turns picked @Names into Slack mentions, only for accounts in D1', async () => {
    const e = withAccounts(env());
    await e.DB.sqlite.prepare(`INSERT INTO user_tokens (person, platform, user_id, access_token,
      updated_at) VALUES (1, 'slack', 'U1', ?, '2026-10-21T10:00:00Z')`).run(await seal(e, 'xoxp-ada'));
    const res = await post(e, ME, {
      thread: 'slack:E1:C1:1.1',
      text: '@Bob Builder @Bobbot @Bob Elsewhere see this',
      mentions: [{ id: 'U2' }, { id: 'B1' }, { id: 'U4' }],
    }, inTeam);
    assert.equal(res.status, 200);
    const sent = JSON.parse(calls.find((c) => c.u.endsWith('/chat.postMessage')).init.body);
    assert.equal(sent.text, '<@U2> @Bobbot @Bob Elsewhere see this');
  });

  it('refuses a Slack account that belongs to someone else', async () => {
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => (String(url).endsWith('/oauth.v2.access')
      ? Response.json({ ok: true, enterprise: { id: 'E1' }, authed_user: { id: 'U9', access_token: 'xoxp-eve' } })
      : inner(url, init));
    const e = env();
    const state = await makeState(e, 1, 'slack');
    const back = await finishAuth(e, ME, 'slack', new URL(`https://opspile.test/api/auth/slack/callback?code=c&state=${state}`));
    assert.match(back.headers.get('location'), /connect_error=that\+Slack\+account\+belongs\+to\+someone\+else/);
    assert.deepEqual(await connections(e, 1), { slack: false, teams: false, discord: false });
  });

  it('connects Microsoft and replies in a Teams thread as the person', async () => {
    const e = env();
    const state = await makeState(e, 1, 'teams');
    await finishAuth(e, ME, 'teams', new URL(`https://opspile.test/api/auth/teams/callback?code=c&state=${state}`));
    const res = await post(e, ME, { thread: 'teams:T:G:19:c:5', text: 'a < b\nnext' }, inTeam);
    assert.equal(res.status, 200);
    const sent = calls.find((c) => c.u.includes('/replies'));
    assert.match(sent.u, /\/teams\/G1\/channels\/19%3Ac\/messages\/5\/replies$/);
    assert.equal(sent.init.headers.authorization, 'Bearer ms-ada');
    assert.deepEqual(JSON.parse(sent.init.body).body, { contentType: 'html', content: 'a &lt; b<br>next' });

    withAccounts(e);
    await post(e, ME, { thread: 'teams:T:G:19:c:5', text: 'thanks @Bob Builder', mentions: ['u-bob'] }, inTeam);
    const mentioned = JSON.parse(calls.filter((c) => c.u.includes('/replies')).pop().init.body);
    assert.equal(mentioned.body.content, 'thanks <at id="0">Bob Builder</at>');
    assert.deepEqual(mentioned.mentions[0].mentioned.user, {
      id: 'u-bob', displayName: 'Bob Builder', userIdentityType: 'aadUser',
    });

    // A bot of this Teams team becomes an application mention; one from elsewhere does not.
    await post(e, ME, {
      thread: 'teams:T:G:19:c:5', text: '@helper add x@example.com @bob-bot', mentions: ['b-help', 'b-else'],
    }, inTeam);
    const asked = JSON.parse(calls.filter((c) => c.u.includes('/replies')).pop().init.body);
    assert.equal(asked.body.content, '<at id="0">helper</at> add x@example.com @bob-bot');
    assert.deepEqual(asked.mentions, [{
      id: 0,
      mentionText: 'helper',
      mentioned: { application: { id: 'b-help', displayName: 'helper', applicationIdentityType: 'bot' } },
    }]);

    // A bot of the team typed, not picked, is mentioned all the same: it acts only on a mention.
    // A person typed stays text, and so does a bot of another team.
    await post(e, ME, {
      thread: 'teams:T:G:19:c:5', text: '@helper add x@example.com, cc @Bob Builder @bob-bot',
    }, inTeam);
    const typed = JSON.parse(calls.filter((c) => c.u.includes('/replies')).pop().init.body);
    assert.equal(typed.body.content, '<at id="0">helper</at> add x@example.com, cc @Bob Builder @bob-bot');
    assert.deepEqual(typed.mentions.map((m) => m.mentioned.application?.id), ['b-help']);
  });

  it('mentions a typed bot of the Teams team once, and not one whose name two bots share', async () => {
    const e = withAccounts(env());
    const t = { source: 'teams', tenant: 'T', group_id: 'G1' };
    const helper = { id: 'b-help', name: 'helper', kind: 'bot' };
    assert.deepEqual(await withTypedBots(e, t, [], '@helper add a@x.example @helper'), [helper]);
    assert.deepEqual(await withTypedBots(e, t, [helper], '@helper add a@x.example'), [helper]);
    assert.deepEqual(await withTypedBots(e, { ...t, source: 'slack' }, [], '@helper'), []);
    e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, handle,
      fetched_at) VALUES ('teams', 'T', 'b-two', 'bot', 'helper', 'helper', '2026-10-21T10:00:00Z')`).run();
    e.DB.sqlite.prepare(`INSERT INTO bot_teams (source, tenant, bot_id, group_id, at)
      VALUES ('teams', 'T', 'b-two', 'G1', '2026-10-21T10:00:00Z')`).run();
    assert.deepEqual(await withTypedBots(e, t, [], '@helper add a@x.example'), []);
  });

  it('says whom a Teams reply mentions who is not in its Teams team, listed again first', async () => {
    const e = withAccounts(env());
    const state = await makeState(e, 1, 'teams');
    await finishAuth(e, ME, 'teams', new URL(`https://opspile.test/api/auth/teams/callback?code=c&state=${state}`));
    e.DB.sqlite.prepare("UPDATE identities SET email = 'bob@staff.example' WHERE user_id = 'u-bob'").run();
    e.DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, fetched_at)
      VALUES ('teams', 'T', 'u-bea', 'person', 'Bea Inside', '2026-10-21T10:00:00Z')`).run();
    e.DB.sqlite.prepare(`INSERT INTO channel_members (source, tenant, channel_id, user_id)
      VALUES ('teams', 'T', '19:c', 'u-bea')`).run();
    e.DB.sqlite.prepare('UPDATE channels SET members_at = ? WHERE channel_id = ?')
      .run(new Date(Date.now() - 60 * 1000).toISOString(), '19:c');
    let team = [{ userId: 'u-bea', email: null, displayName: 'Bea Inside' }];
    const graphed = [];
    const learn = {
      graph: async (path) => {
        graphed.push(path);
        return Response.json({ value: team });
      },
      getIdentity: async () => null,
    };
    const reply = async (text, mentions) => (await post(e, ME, {
      thread: 'teams:T:G:19:c:5', text, mentions,
    }, inTeam, [], { learn })).json();
    const sentBody = () => JSON.parse(calls.filter((c) => c.u.includes('/replies')).pop().init.body);
    // Bob is not in the team, listed again just now: the mention would not reach him, so his
    // address goes in its place, and the answer says so.
    const out = await reply('thanks @Bob Builder and @Bea Inside', ['u-bob', 'u-bea']);
    assert.equal(out.ok, true);
    assert.equal(out.text, 'thanks bob@staff.example and @Bea Inside');
    assert.deepEqual(out.outside, [{ name: 'Bob Builder', email: 'bob@staff.example', asEmail: true }]);
    assert.equal(graphed.length, 1);
    let sent = sentBody();
    assert.match(sent.body.content, /bob@staff\.example/);
    assert.doesNotMatch(sent.body.content, /Bob Builder/);
    assert.deepEqual(sent.mentions.map((m) => m.mentioned.user?.id), ['u-bea']);
    // `@admin-bot add @Name`: the command admin-bot takes, with his address. Nothing to say.
    e.TEAMS_ADMIN_BOT = 'helper';
    const asked = await reply('@helper add @Bob Builder', ['b-help', 'u-bob']);
    assert.equal(asked.text, '@helper add bob@staff.example');
    assert.equal(asked.outside, undefined);
    sent = sentBody();
    assert.equal(sent.body.content, '<at id="0">helper</at> add bob@staff.example');
    assert.deepEqual(sent.mentions.map((m) => m.mentioned.application?.id), ['b-help']);
    // Of no known address, he stays mentioned, and the answer says the mention misses him.
    e.DB.sqlite.prepare("UPDATE identities SET email = NULL WHERE user_id = 'u-bob'").run();
    const unknown = await reply('thanks @Bob Builder', ['u-bob']);
    assert.equal(unknown.text, 'thanks @Bob Builder');
    assert.deepEqual(unknown.outside, [{ name: 'Bob Builder' }]);
    assert.deepEqual(sentBody().mentions.map((m) => m.mentioned.user?.id), ['u-bob']);
    e.DB.sqlite.prepare("UPDATE identities SET email = 'bob@staff.example' WHERE user_id = 'u-bob'").run();
    // A member, or a bot of the team, is no one to tell about.
    assert.equal((await reply('thanks @Bea Inside @helper', ['u-bea', 'b-help'])).outside, undefined);
    // Added since: the list from over half a minute ago is listed again, and he is in.
    team = [...team, { userId: 'u-bob', email: 'bob@staff.example', displayName: 'Bob Builder' }];
    e.DB.sqlite.prepare('UPDATE channels SET members_at = ? WHERE channel_id = ?')
      .run(new Date(Date.now() - 60 * 1000).toISOString(), '19:c');
    assert.equal((await reply('thanks @Bob Builder', ['u-bob'])).outside, undefined);
    assert.equal(graphed.length, 2);
  });

  it('starts a Slack thread in a channel, and says which entry it will be', async () => {
    const e = env();
    await finishAuth(e, ME, 'slack', new URL(`https://opspile.test/api/auth/slack/callback?code=c&state=${await makeState(e, 1, 'slack')}`));
    const res = await post(e, ME, { channel: 'slack:E1:C1', text: 'Heads-up.' }, inTeam);
    assert.equal(res.status, 200);
    const sent = calls.find((c) => c.u.endsWith('/chat.postMessage'));
    assert.deepEqual(JSON.parse(sent.init.body), { channel: 'C1', text: 'Heads-up.' });
    const { thread, id } = await res.json();
    assert.equal(thread, `slack:E1:C1:${id}`);
    assert.ok(id);
  });

  it('starts a Teams thread in a channel, whose id has colons of its own', async () => {
    const e = env();
    await finishAuth(e, ME, 'teams', new URL(`https://opspile.test/api/auth/teams/callback?code=c&state=${await makeState(e, 1, 'teams')}`));
    const res = await post(e, ME, { channel: 'teams:T:19:c', text: 'Heads-up.' }, inTeam);
    assert.equal(res.status, 200);
    const sent = calls.find((c) => c.u.includes('graph.microsoft.com') && c.u.includes('/messages'));
    assert.match(sent.u, /\/teams\/G1\/channels\/19%3Ac\/messages$/);
    const { thread, id } = await res.json();
    assert.equal(thread, `teams:T:G1:19:c:${id}`);
  });

  it('replies in a thread it started before the inbox has it, on Slack and on Teams', async () => {
    const e = env();
    await finishAuth(e, ME, 'slack', new URL(`https://opspile.test/api/auth/slack/callback?code=c&state=${await makeState(e, 1, 'slack')}`));
    await finishAuth(e, ME, 'teams', new URL(`https://opspile.test/api/auth/teams/callback?code=c&state=${await makeState(e, 1, 'teams')}`));
    const slack = await post(e, ME, { channel: 'slack:E1:C1', root: '1793799329.853649', text: 'And one more thing.' }, inTeam);
    assert.equal(slack.status, 200);
    assert.equal((await slack.json()).thread, undefined);
    const sent = calls.find((c) => c.u.endsWith('/chat.postMessage'));
    assert.deepEqual(JSON.parse(sent.init.body), { channel: 'C1', thread_ts: '1793799329.853649', text: 'And one more thing.' });
    const teams = await post(e, ME, { channel: 'teams:T:19:c', root: '1793796088682', text: 'And one more thing.' }, inTeam);
    assert.equal(teams.status, 200);
    const reply = calls.find((c) => c.u.includes('graph.microsoft.com') && c.u.includes('/messages'));
    assert.match(reply.u, /\/teams\/G1\/channels\/19%3Ac\/messages\/1793796088682\/replies$/);
    // Only a thread's id: nothing else goes into the platform's path.
    calls.length = 0;
    for (const root of ['', '../x', '1.2/../3', 42.5]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await post(e, ME, { channel: 'teams:T:19:c', root, text: 'x' }, inTeam)).status, 400);
    }
    assert.equal((await post(e, ME, { channel: 'slack:E1:C1', root: '1.2', text: 'x' }, () => false)).status, 404);
    assert.deepEqual(calls, []);
  });

  it('keeps a Teams reply as Graph answered it, so it shows before its notification', async () => {
    const e = env();
    const queued = [];
    e.RAW = fakeBucket();
    e.NORMALIZE = { send: async (body) => queued.push(body) };
    await finishAuth(e, ME, 'teams', new URL(`https://opspile.test/api/auth/teams/callback?code=c&state=${await makeState(e, 1, 'teams')}`));
    const inner = globalThis.fetch;
    const message = {
      id: '1793796099000',
      replyToId: '5',
      createdDateTime: '2026-10-21T10:00:00.000Z',
      lastModifiedDateTime: '2026-10-21T10:00:00.000Z',
      from: { user: { id: 'u-ada', displayName: 'Ada' } },
      body: { contentType: 'html', content: 'On it.' },
    };
    globalThis.fetch = async (url, init) => (String(url).includes('/replies')
      ? Response.json(message, { status: 201 }) : inner(url, init));
    const later = [];
    const res = await post(e, ME, { thread: 'teams:T:G:19:c:5', text: 'On it.' }, inTeam, [], {
      waitUntil: (p) => later.push(p),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).id, '1793796099000');
    const [key] = await Promise.all(later);
    assert.equal(key, 'teams/T/G1/19:c/2026/10/21/1792576800000-1793796099000.json');
    assert.deepEqual(queued, [{ key }]);
    const kept = JSON.parse(e.RAW.objects.get(key).body);
    assert.deepEqual(kept.channelIdentity, { teamId: 'G1', channelId: '19:c' });
    assert.equal(e.RAW.objects.get(key).options.customMetadata.via, 'post');
    // What the normalizer makes of it: the reply, in its thread.
    const { message: m } = normalize(key, kept);
    assert.equal(m.id, '1793796099000');
    assert.equal(m.channelId, '19:c');
  });

  it('offers Request to join when Teams refuses a post, where admin-bot is bound', async () => {
    const e = env();
    await finishAuth(e, ME, 'teams', new URL(`https://opspile.test/api/auth/teams/callback?code=c&state=${await makeState(e, 1, 'teams')}`));
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => (String(url).includes('/replies')
      ? Response.json({ error: { code: 'Forbidden' } }, { status: 403 }) : inner(url, init));
    const send = async () => {
      const res = await post(e, ME, { thread: 'teams:T:G:19:c:5', text: 'On it.' }, inTeam);
      assert.equal(res.status, 502);
      return res.json();
    };
    assert.deepEqual(await send(), { error: 'Teams: Forbidden' });
    e.TEAMS_ADMIN = { submit: async () => ({ ok: true }) };
    assert.deepEqual(await send(), { error: 'Teams: Forbidden', join: true });
  });

  it('posts all the same when keeping the Teams reply fails, or Graph answered no message', async () => {
    const e = env();
    e.RAW = {
      put: async () => {
        throw new Error('R2 down');
      },
    };
    e.NORMALIZE = { send: async () => {} };
    await finishAuth(e, ME, 'teams', new URL(`https://opspile.test/api/auth/teams/callback?code=c&state=${await makeState(e, 1, 'teams')}`));
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => (String(url).includes('/replies')
      ? Response.json({ id: '7', createdDateTime: '2026-10-21T10:00:00Z' }, { status: 201 })
      : inner(url, init));
    const res = await quiet(() => post(e, ME, { thread: 'teams:T:G:19:c:5', text: 'x' }, inTeam));
    assert.equal(res.status, 200);
    assert.equal(await keepTeamsPost(e, { tenant: 'T' }, { id: '7' }), null);
  });

  it('starts no thread without a channel, or in one that is not a conversation', async () => {
    const e = env();
    e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      path, kind, any_at, updated_at) VALUES ('slack:E1:CA:1.1', 'slack', 'E1', 'CA', '1.1', 'acme',
      'helix', 'a/', 'alert', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z')`).run();
    const start = (channel, ok = inTeam) => post(e, ME, { channel, text: 'x' }, ok);
    assert.equal((await start(undefined)).status, 404);
    assert.equal((await start('slack:E1')).status, 404);
    assert.equal((await start('slack:E1:C-unknown')).status, 404);
    assert.equal((await start('slack:E1:CA')).status, 404);
    assert.equal((await start('slack:E1:C1', () => false)).status, 404);
    assert.equal(await channelPlace(e, 'slack:E1:CA'), null);
    assert.deepEqual(calls, []);
  });

  it('only lets staff reply, and only in their teams', async () => {
    const e = env();
    const outsider = { ...ME, email: 'ada@else.example' };
    assert.equal((await post(e, outsider, { thread: 'slack:E1:C1:1.1', text: 'x' }, inTeam)).status, 403);
    assert.equal((await post(e, ME, { thread: 'slack:E1:C1:1.1', text: 'x' }, () => false)).status, 404);
    assert.equal((await post(e, ME, { thread: 'slack:E1:C1:1.1', text: '' }, inTeam)).status, 400);
  });
});

describe('Discord accounts', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const G = '100000000000000001';
  const U = '400000000000000001';
  function discordEnv() {
    const e = env();
    Object.assign(e, {
      DISCORD_GUILDS: G, DISCORD_CLIENT_ID: 'dcid', DISCORD_CLIENT_SECRET: 'dsecret', DISCORD_BOT_TOKEN: 'made-up',
    });
    e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      path, any_at, updated_at) VALUES (?, 'discord', ?, '2', '3', 'acme', 'helix', 'd/',
      '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z')`).run(`discord:${G}:2:3`, G);
    e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key,
      counted) VALUES ('discord', ?, '2', '3', ?, '2026-10-21T10:00:00Z', ?, 1)`)
      .run(G, `discord:${G}:2:3`, `discord:${G}:${U}`);
    return e;
  }

  it('links the account to the person: identity and earlier posts', async () => {
    const e = discordEnv();
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/oauth2/token')) {
        return Response.json({ access_token: 'dat', expires_in: 604800, scope: 'identify' });
      }
      if (String(url).endsWith('/users/@me')) {
        return Response.json({ id: U, username: 'ada' });
      }
      throw new Error(`unexpected ${url}`);
    };
    const state = await makeState(e, 1, 'discord');
    const res = await finishAuth(e, ME, 'discord', new URL(`https://x/cb?code=c&state=${encodeURIComponent(state)}`));
    assert.match(res.headers.get('location'), /connected=discord/);
    assert.deepEqual(await connections(e, 1), { slack: false, teams: false, discord: true });
    const [identity] = e.DB.rows(`SELECT person FROM identities WHERE source = 'discord' AND user_id = '${U}'`);
    assert.equal(identity.person, 1);
    const [m] = e.DB.rows("SELECT person, staff FROM messages WHERE source = 'discord'");
    assert.deepEqual([m.person, m.staff], [1, 1]);
  });

  it('does not reply on Discord', async () => {
    const res = await post(discordEnv(), ME, { thread: `discord:${G}:2:3`, text: 'hi' }, inTeam);
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /reply in Discord/);
  });
});
