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
import {
  advanceWatermark, inboxReadFacts, indexMessage, latestMember, mentionedByName, PREVIEW_MAX,
  previewOf, readState, titleOf, unreadInYours, waitingOn,
} from '../src/threads.js';
import { d1 } from './d1.js';

// Made-up ids and names only.
const PEOPLE = [
  {
    id: 1, email: 'a@staff.example', name: 'A', staff: 1, teams: ['helix'],
  },
  {
    id: 2, email: 'b@staff.example', name: 'B', staff: 1, teams: ['helix'],
  },
];
const db = () => d1({ teams: [{ slug: 'helix', name: 'Helix' }], people: PEOPLE });
const T = 'slack:E1:C1:1.1';
const msg = (id, at, extra = {}) => ({
  source: 'slack',
  tenant: 'E1',
  channelId: 'C1',
  rootId: '1.1',
  id,
  thread: T,
  at,
  author: 'Cy',
  person: null,
  staff: false,
  counted: true,
  deleted: false,
  title: `title ${id}`,
  org: 'acme',
  team: 'helix',
  kind: 'channel',
  channelName: 'aem-acme',
  path: 'channels/acme/helix/slack-C1/1.1/',
  ...extra,
});
const thread = (D) => D.rows('SELECT * FROM threads WHERE thread = ?', T)[0];

describe('indexMessage', () => {
  it('derives the same thread row in any order', async () => {
    const msgs = [
      msg('1.1', '2026-10-21T10:00:00Z'),
      msg('1.2', '2026-10-21T10:05:00Z', {
        author: 'A', person: 1, staff: true, preview: 'on it',
      }),
      msg('1.3', '2026-10-21T10:09:00Z', { author: 'bot', counted: false, preview: 'beep' }),
    ];
    const forward = db();
    for (const m of msgs) {
      // eslint-disable-next-line no-await-in-loop
      await indexMessage(forward, m);
    }
    const backward = db();
    for (const m of [...msgs].reverse()) {
      // eslint-disable-next-line no-await-in-loop
      await indexMessage(backward, m);
    }
    for (const D of [forward, backward]) {
      const t = thread(D);
      assert.equal(t.title, 'title 1.1');
      assert.equal(t.root_at, '2026-10-21T10:00:00Z');
      assert.equal(t.last_at, '2026-10-21T10:05:00Z'); // the bot does not count
      assert.equal(t.last_author, 'A');
      assert.equal(t.last_staff, 1);
      assert.equal(t.last_text, 'on it');
      assert.equal(t.any_at, '2026-10-21T10:09:00Z');
      assert.equal(t.messages, 3);
    }
  });

  it('titles a thread by its earliest known message until the root arrives', async () => {
    const D = db();
    await indexMessage(D, msg('1.3', '2026-10-21T10:09:00Z'));
    await indexMessage(D, msg('1.2', '2026-10-21T10:05:00Z'));
    assert.deepEqual([thread(D).title, thread(D).root_at], ['title 1.2', null]);
    await indexMessage(D, msg('1.1', '2026-10-21T10:00:00Z'));
    assert.deepEqual([thread(D).title, thread(D).root_at], ['title 1.1', '2026-10-21T10:00:00Z']);
  });

  it('titles and counts a thread by what people and bots said, not by system notices', async () => {
    const D = db();
    const notice = { author: 'Microsoft Teams', authorKind: 'system', counted: false };
    await indexMessage(D, msg('1.1', '2026-10-21T10:00:00Z', { ...notice, title: 'Meeting started by Cy.' }));
    const row = () => [thread(D).title, thread(D).messages, thread(D).last_at, thread(D).any_at];
    assert.deepEqual(row(), ['Meeting started by Cy.', 0, null, '2026-10-21T10:00:00Z']);
    await indexMessage(D, msg('1.2', '2026-10-21T10:01:00Z', { authorKind: 'person', title: 'Can we talk?' }));
    await indexMessage(D, msg('1.3', '2026-10-21T10:02:00Z', { ...notice, title: 'Meeting ended after 50 s.' }));
    assert.deepEqual(row(), ['Can we talk?', 1, '2026-10-21T10:01:00Z', '2026-10-21T10:02:00Z']);
  });

  it('follows a rule change: org, team and the pile-2 folder move together', async () => {
    const D = db();
    await indexMessage(D, msg('1.1', '2026-10-21T10:00:00Z'));
    await indexMessage(D, msg('1.1', '2026-10-21T10:00:00Z', { org: 'adobe', path: 'channels/adobe/helix/slack-C1/1.1/' }));
    assert.deepEqual([thread(D).org, thread(D).path], ['adobe', 'channels/adobe/helix/slack-C1/1.1/']);
  });

  it('keeps the latest message\'s text: an edit changes it, a deletion falls back', async () => {
    const D = db();
    await indexMessage(D, msg('1.1', '2026-10-21T10:00:00Z', { preview: 'help' }));
    await indexMessage(D, msg('1.2', '2026-10-21T10:05:00Z', { preview: 'on it' }));
    assert.equal(thread(D).last_text, 'on it');
    await indexMessage(D, msg('1.2', '2026-10-21T10:05:00Z', { preview: 'on it, fixed' }));
    assert.equal(thread(D).last_text, 'on it, fixed');
    await indexMessage(D, msg('1.2', '2026-10-21T10:05:00Z', { deleted: true, preview: null }));
    assert.equal(thread(D).last_text, 'help');
  });

  it('drops a deleted message from the thread, and the deletion is final', async () => {
    const D = db();
    await indexMessage(D, msg('1.1', '2026-10-21T10:00:00Z'));
    await indexMessage(D, msg('1.2', '2026-10-21T10:05:00Z'));
    await indexMessage(D, msg('1.2', '2026-10-21T10:05:00Z', { deleted: true }));
    await indexMessage(D, msg('1.2', '2026-10-21T10:05:00Z')); // replayed original
    assert.equal(thread(D).last_at, '2026-10-21T10:00:00Z');
    assert.equal(thread(D).messages, 1);
  });

  it('moves the author\'s watermark when a team member posts', async () => {
    const D = db();
    await indexMessage(D, msg('1.2', '2026-10-21T10:05:00Z', { person: 2, staff: true }));
    assert.deepEqual(D.rows('SELECT person, read_at, via FROM watermarks'), [
      { person: 2, read_at: '2026-10-21T10:05:00Z', via: 'post' },
    ]);
  });
});

describe('advanceWatermark', () => {
  it('only moves forward', async () => {
    const D = db();
    await advanceWatermark(D, 1, T, '2026-10-21T10:05:00Z', 'open');
    await advanceWatermark(D, 1, T, '2026-10-21T10:01:00Z', 'react');
    assert.equal(D.rows('SELECT read_at FROM watermarks')[0].read_at, '2026-10-21T10:05:00Z');
    await advanceWatermark(D, 1, T, '2026-10-21T10:07:00Z', 'react');
    assert.deepEqual(D.rows('SELECT read_at, via FROM watermarks')[0], {
      read_at: '2026-10-21T10:07:00Z', via: 'react',
    });
  });
});

describe('readState', () => {
  const t = (key, last, extra = {}) => ({
    thread: key, kind: 'channel', last_at: last, any_at: last, ...extra,
  });
  const LAST = '2026-10-21T10:05:00Z';
  const EARLY = '2026-10-21T10:00:00Z';
  // 1 = me, 2 = teammate, 9 = staff outside the team
  const w = (person, key, readAt, staff = 1, inTeam = person !== 9) => ({
    person, thread: key, read_at: readAt, staff, in_team: inTeam ? 1 : 0,
  });

  it('tells unread, seen by others and unseen apart', () => {
    const [a, b, c, d] = readState([t('a', LAST), t('b', LAST), t('c', LAST), t('d', null)], [
      w(1, 'a', LAST),
      w(2, 'b', LAST),
      w(1, 'c', EARLY),
    ], [], 1);
    assert.deepEqual([a.unread, a.seenByOthers, a.unseen], [false, false, false]);
    assert.deepEqual([b.unread, b.seenByOthers, b.unseen, b.readers], [true, true, false, [2]]);
    // c: read, but before the last message
    assert.deepEqual([c.unread, c.seenByOthers, c.unseen], [true, false, true]);
    assert.deepEqual([d.unread, d.unseen, d.attention], [false, false, null]); // bots only
  });

  it('ranks attention: adobe, mentioned me, mentioned team, team, me', () => {
    const rows = readState([
      t('nobody', LAST),
      t('staff-elsewhere', LAST),
      t('mentioned-me', LAST),
      t('mentioned-team', LAST),
      t('teammate-read', LAST),
      t('all-read', LAST),
    ], [
      w(9, 'staff-elsewhere', LAST),
      w(9, 'mentioned-me', LAST),
      w(9, 'mentioned-team', LAST),
      w(1, 'mentioned-team', LAST),
      w(2, 'mentioned-team', EARLY),
      w(2, 'teammate-read', LAST),
      w(1, 'all-read', LAST),
      w(2, 'all-read', LAST),
    ], [
      { thread: 'mentioned-me', person: 1, at: LAST },
      { thread: 'mentioned-team', person: 2, at: LAST },
      { thread: 'all-read', person: 2, at: EARLY }, // read since: no longer asks for attention
    ], 1);
    assert.deepEqual(rows.map((r) => [r.thread, r.attention]), [
      ['nobody', 'adobe'],
      ['staff-elsewhere', 'team'],
      ['mentioned-me', 'mentioned-me'],
      ['mentioned-team', 'mentioned-team'],
      ['teammate-read', 'me'],
      ['all-read', null],
    ]);
    assert.deepEqual(rows[3].mentionedTeam, [2]);
    assert.equal(rows[1].unseenByAdobe, false); // staff outside the team saw it
    assert.deepEqual(rows[1].readers, []); // but they are not readers on this team
  });

  it('uses any message for alert threads, and never asks Adobe to look at them', () => {
    const [alert] = readState([t('x', null, { kind: 'alert', any_at: LAST })], [], [], 1);
    assert.deepEqual([alert.unread, alert.unseenByAdobe, alert.attention], [true, false, 'team']);
  });
});

describe('the red badge and your own posts', () => {
  const U = 'slack:E1:C1:2.1';
  const other = (m) => ({
    ...m, thread: U, rootId: '2.1', path: 'channels/acme/helix/slack-C1/2.1/',
  });
  const me = { author: 'A', person: 1, staff: true };
  const app = { author: 'opspile', authorKind: 'bot', counted: false };
  const appPost = (D, id, key, at) => D.sqlite.prepare(`INSERT INTO app_posts
    (source, tenant, channel_id, id, thread, person, at) VALUES ('slack', 'E1', 'C1', ?, ?, 1, ?)`)
    .run(id, key, at);
  const count = async (D, keys = [T]) => Object.fromEntries(await unreadInYours(D, keys, 1));

  it('counts what came after your last reply, never the reply nor what it answered', async () => {
    const D = db();
    await indexMessage(D, msg('1.1', '2026-10-21T10:00:00Z'));
    await indexMessage(D, msg('1.2', '2026-10-21T10:05:00Z', me));
    await indexMessage(D, msg('1.3', '2026-10-21T10:06:00Z'));
    await indexMessage(D, msg('1.4', '2026-10-21T10:07:00Z'));
    assert.deepEqual(await count(D), { [T]: 2 });
    // Your reply as the app moves no watermark of the message's own, yet it reads all before it.
    await indexMessage(D, msg('1.5', '2026-10-21T10:08:00Z', app));
    appPost(D, '1.5', T, '2026-10-21T10:08:01Z');
    D.sqlite.exec('DELETE FROM watermarks');
    assert.deepEqual(await count(D), {});
    // And your own reply that mentions you is still yours.
    await indexMessage(D, msg('1.6', '2026-10-21T10:09:00Z', me));
    D.sqlite.exec(`INSERT INTO mentions (thread, message, person, at, via)
      VALUES ('${T}', 'slack:E1:C1:1.6', 1, '2026-10-21T10:09:00Z', 'id')`);
    D.sqlite.exec('DELETE FROM watermarks');
    assert.deepEqual(await count(D), {});
    // What comes after it counts again: a bot's reply as a person's.
    await indexMessage(D, msg('1.7', '2026-10-21T10:10:00Z', { author: 'bot', authorKind: 'bot', counted: false }));
    assert.deepEqual(await count(D), { [T]: 1 });
  });

  it('reads every thread of a conversation up to your last reply in any of them', async () => {
    const D = db();
    await indexMessage(D, msg('1.1', '2026-10-21T10:00:00Z'));
    await indexMessage(D, msg('1.2', '2026-10-21T10:01:00Z', me));
    // A thread folded into the conversation, never opened: its messages before your reply are read.
    await indexMessage(D, other(msg('2.1', '2026-10-21T10:02:00Z')));
    await indexMessage(D, other(msg('2.2', '2026-10-21T10:03:00Z')));
    D.sqlite.prepare('UPDATE threads SET logical_thread = ? WHERE thread = ?').run(T, U);
    assert.deepEqual(await count(D, [T, U]), { [U]: 2 });
    await indexMessage(D, msg('1.3', '2026-10-21T10:04:00Z', me));
    // Asked of the folded thread alone, too: the reply is in another thread of its entry.
    assert.deepEqual(await count(D, [U]), {});
    assert.deepEqual(await count(D, [T, U]), {});
    const { yours, own } = await inboxReadFacts(D, [T, U], 1);
    assert.deepEqual(yours, await unreadInYours(D, [T, U], 1));
    assert.deepEqual(Object.fromEntries(own), {
      [T]: { at: '2026-10-21T10:04:00Z', staff: true },
      [U]: { at: '2026-10-21T10:04:00Z', staff: true },
    });
    // The read state says the same: read by you, and not turned unread by the badge.
    const rows = D.rows('SELECT * FROM threads ORDER BY thread');
    const marks = D.rows('SELECT person, thread, read_at, 1 AS staff, 1 AS in_team FROM watermarks');
    const before = readState(rows, marks, [], 1);
    assert.deepEqual(before.map((x) => [x.thread, x.unread]), [[T, false], [U, true]]);
    const after = readState(rows, marks, [], 1, await unreadInYours(D, [T, U], 1), own);
    assert.deepEqual(after.map((x) => [x.thread, x.unread, x.unreadForYou, x.readers]), [
      [T, false, 0, [1]], [U, false, 0, [1]]]);
    // Something new in the folded thread after your reply: unread, and counted.
    await indexMessage(D, other(msg('2.3', '2026-10-21T10:05:00Z')));
    assert.deepEqual(await count(D, [T, U]), { [U]: 1 });
  });

  it('finds your reply in a member of the conversation that was not asked for', async () => {
    const D = db();
    await indexMessage(D, msg('1.1', '2026-10-21T10:00:00Z'));
    await indexMessage(D, msg('1.2', '2026-10-21T10:01:00Z'));
    await indexMessage(D, other(msg('2.1', '2026-10-21T10:02:00Z')));
    D.sqlite.prepare('UPDATE threads SET logical_thread = ? WHERE thread = ?').run(T, U);
    // Your reply as the app, in the folded thread: the root, asked alone, is read up to it.
    await indexMessage(D, other(msg('2.2', '2026-10-21T10:03:00Z', app)));
    appPost(D, '2.2', U, '2026-10-21T10:03:01Z');
    const { own } = await inboxReadFacts(D, [T], 1);
    assert.deepEqual(Object.fromEntries(own), { [T]: { at: '2026-10-21T10:03:00Z', staff: true } });
    // And as yourself, later, in the same thread.
    await indexMessage(D, other(msg('2.3', '2026-10-21T10:04:00Z', me)));
    const later = await inboxReadFacts(D, [T], 1);
    assert.deepEqual(Object.fromEntries(later.own), { [T]: { at: '2026-10-21T10:04:00Z', staff: true } });
  });

  it('leaves the read state as it was where you never posted', () => {
    const at = '2026-10-21T10:05:00Z';
    const t = {
      thread: 'x', kind: 'channel', last_at: at, any_at: at,
    };
    const [s] = readState([t], [], [], 1, new Map(), new Map());
    assert.deepEqual([s.unread, s.readers], [true, []]);
  });
});

describe('waitingOn', () => {
  const t = (lastStaff, nextActor, kind = 'channel') => ({
    kind, last_staff: lastStaff, label: nextActor === undefined ? null : { next_actor: nextActor },
  });

  it('never waits on us when Adobe posted last, whatever the label says', () => {
    assert.equal(waitingOn(t(1, 'us')), 'nobody');
    assert.equal(waitingOn(t(0, 'us')), 'us');
  });

  it('follows the label for the customer, the vendor and nobody', () => {
    assert.deepEqual(
      [t(1, 'customer'), t(0, 'customer'), t(1, 'vendor'), t(0, 'nobody')].map(waitingOn),
      ['customer', 'customer', 'vendor', 'nobody'],
    );
  });

  it('in a vendor\'s thread, waits on the vendor whatever the label calls them', () => {
    const v = (lastStaff, nextActor) => ({ ...t(lastStaff, nextActor), org_type: 'vendor' });
    assert.deepEqual(
      [v(1, 'customer'), v(1, 'vendor'), v(0, 'us'), v(1, 'us'), v(0, 'nobody'), v(0)].map(waitingOn),
      ['vendor', 'vendor', 'us', 'nobody', 'nobody', 'us'],
    );
  });

  it('without a label, waits on us when the customer posted last', () => {
    assert.deepEqual([t(0), t(1), t(0, null)].map(waitingOn), ['us', 'nobody', 'us']);
  });

  it('never waits for alerts or threads nobody posted in', () => {
    assert.deepEqual([t(0, 'us', 'alert'), t(null, 'us'), t(null)].map(waitingOn), ['nobody', 'nobody', 'nobody']);
  });
});

describe('mentionedByName', () => {
  const people = [{ id: 1, name: 'Ada Lovelace' }, { id: 2, name: 'Bob Lovelace' }, { id: 3, name: 'Adam Smith' }, { id: 4, name: 'Cher' }];
  it('finds full names, including "Last, First", as whole words', () => {
    const hits = mentionedByName('hi Ada Lovelace and Lovelace, Bob; adam smithers and Cher', people);
    assert.deepEqual(hits.map((p) => p.id), [1, 2]);
  });
});

describe('titleOf', () => {
  it('prefers the subject, then the first line, without markdown', () => {
    assert.equal(titleOf('Outage', 'body'), 'Outage');
    assert.equal(titleOf(undefined, '\n> **Site down** since 9\nmore'), 'Site down since 9');
    assert.equal(titleOf(undefined, 'x'.repeat(200)).length, 140);
    assert.equal(
      titleOf(undefined, 'removed. [Learn more](https://x.example/l)'),
      'removed. Learn more',
    );
    assert.equal(
      titleOf(undefined, '![shot](https://x.example/a.png)\nsee <https://x.example|it>'),
      'see it',
    );
  });
});

describe('previewOf', () => {
  it('is one line of plain text, cut off at PREVIEW_MAX', () => {
    const quoted = previewOf('> **Site down** since 9\n- see [the log](https://x.example/l)');
    assert.equal(quoted, 'Site down since 9 see the log');
    const shown = previewOf('look:\n```\nerror\n```\n![shot](https://x.example/a.png)');
    assert.equal(shown, 'look: [code] [image]');
    assert.equal(previewOf(':rotating_light: _now_ `prod`'), ':rotating_light: now prod');
    assert.equal(previewOf(''), '');
    const long = previewOf('word '.repeat(100));
    assert.equal(long.length, PREVIEW_MAX);
    assert.ok(long.endsWith('…'));
  });

  it('shows the code of a message that is only code, not [code] alone', () => {
    assert.equal(previewOf('```\nIt is a stale bundle.\n\n• Reload the tab.\n```'), 'It is a stale bundle. • Reload the tab.');
    assert.equal(previewOf('```js\nreload();\n```\n\n```\nok\n```'), 'reload(); ok');
    assert.equal(previewOf('```Slack puts the text after the fence```'), 'Slack puts the text after the fence');
    assert.equal(previewOf('see:\n```\nreload();\n```'), 'see: [code]');
  });
});

describe('latestMember', () => {
  it('takes a member whose messages are all deleted for the oldest, not the latest', () => {
    const members = [
      { thread: 'a', any_at: null },
      { thread: 'b', any_at: '2026-10-20T10:00:36Z' },
      { thread: 'c', any_at: '2026-10-20T10:00:12Z' },
    ];
    assert.equal(latestMember(members).thread, 'b');
    assert.equal(latestMember([{ thread: 'a', any_at: null }]).thread, 'a');
  });
});
