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
  channelPath, FORMAT, merge, parse, render, writeMessage,
} from '../src/channels.js';
import { htmlToMarkdown } from '../src/html.js';
import {
  durationText, normalize, slackLinkIn, slackVersion, teamsEventText, teamsEventUsers,
} from '../src/normalize.js';

// Made-up ids only.
const slack = (event, extra = {}) => ({
  type: 'event_callback', enterprise_id: 'E1', team_id: 'T1', event_id: 'Ev1', event, ...extra,
});
const SKEY = 'slack/E1/C1/2026/10/21/x.json';

describe('normalize (slack)', () => {
  it('opens a Slack link in a given workspace', () => {
    const link = 'https://slack.com/archives/C1/p11?thread_ts=1.1&cid=C1';
    assert.equal(slackLinkIn('acme', link), 'https://acme.slack.com/archives/C1/p11?thread_ts=1.1&cid=C1');
    assert.equal(slackLinkIn('acme', 'https://other.slack.com/archives/C1/p11'), 'https://acme.slack.com/archives/C1/p11');
    assert.equal(slackLinkIn('', link), link);
    assert.equal(slackLinkIn('acme', 'https://example.com/archives/C1'), 'https://example.com/archives/C1');
    assert.equal(slackLinkIn('acme', undefined), undefined);
  });

  it('turns a root message into an upsert', () => {
    const { op, message } = normalize(SKEY, slack({
      type: 'message', channel: 'C1', user: 'U1', ts: '1792584000.000100', text: 'hi',
    }));
    assert.equal(op, 'upsert');
    assert.equal(message.rootId, '1792584000.000100');
    assert.equal(message.thread, 'slack:E1:C1:1792584000.000100');
    assert.equal(message.at, '2026-10-21T12:00:00.000Z');
    assert.equal(message.permalink, 'https://slack.com/archives/C1/p1792584000000100');
    assert.deepEqual(message.authorRef, {
      source: 'slack', tenant: 'E1', userId: 'U1', home: undefined, bot: false,
    });
  });

  it('files a reply under its root', () => {
    const { message } = normalize(SKEY, slack({
      type: 'message', channel: 'C1', user: 'U1', ts: '1792584060.000200', thread_ts: '1792584000.000100',
    }));
    assert.equal(message.rootId, '1792584000.000100');
    assert.equal(message.id, '1792584060.000200');
    assert.match(message.permalink, /\?thread_ts=1792584000\.000100&cid=C1$/);
  });

  it('uses the new message and the edit time for message_changed', () => {
    const { op, message } = normalize(SKEY, slack({
      type: 'message',
      subtype: 'message_changed',
      channel: 'C1',
      event_ts: '1792584100.000000',
      message: {
        user: 'U1', ts: '1792584000.000100', text: 'fixed', edited: { ts: '1792584090.000000' },
      },
    }));
    assert.equal(op, 'upsert');
    assert.equal(message.text, 'fixed');
    assert.equal(message.editedAt, '2026-10-21T12:01:30.000Z');
    assert.equal(message.version, slackVersion('1792584090.000000'));
  });

  it('versions an unedited change (an unfurl) by the change itself', () => {
    const { message } = normalize(SKEY, slack({
      type: 'message',
      subtype: 'message_changed',
      channel: 'C1',
      event_ts: '1792584100.000000',
      message: { user: 'U1', ts: '1792584000.000100', text: 'same' },
    }));
    assert.equal(message.version, slackVersion('1792584100.000000'));
    assert.equal(message.editedAt, undefined);
  });

  it('marks a bot\'s update that changes the text as edited (chat.update)', () => {
    const change = (text) => normalize(SKEY, slack({
      type: 'message',
      subtype: 'message_changed',
      channel: 'C1',
      event_ts: '1792584100.000000',
      message: {
        bot_id: 'B1', ts: '1792584000.000100', text,
      },
      previous_message: { bot_id: 'B1', ts: '1792584000.000100', text: 'before' },
    })).message;
    assert.equal(change('after').editedAt, '2026-10-21T12:01:40.000Z');
    assert.equal(change('after').version, slackVersion('1792584100.000000'));
    // The same text with an unfurl added is no edit.
    assert.equal(change('before').editedAt, undefined);
  });

  it('turns message_deleted into a tombstone', () => {
    const { op, message } = normalize(SKEY, slack({
      type: 'message',
      subtype: 'message_deleted',
      channel: 'C1',
      deleted_ts: '1792584000.000100',
      event_ts: '1792584200.000000',
      previous_message: { user: 'U1', ts: '1792584000.000100', text: 'oops' },
    }));
    assert.equal(op, 'delete');
    assert.equal(message.id, '1792584000.000100');
    assert.equal(message.deletedAt, '2026-10-21T12:03:20.000Z');
  });

  it('marks bots and system messages', () => {
    const bot = normalize(SKEY, slack({
      type: 'message', subtype: 'bot_message', channel: 'C1', ts: '1.1', bot_id: 'B1', username: 'ci',
    }));
    assert.deepEqual(bot.message.authorRef, {
      kind: 'bot', name: 'ci', botId: 'B1', tenant: 'E1', teamId: 'T1',
    });
    const join = normalize(SKEY, slack({
      type: 'message', subtype: 'channel_join', channel: 'C1', ts: '1.2', user: 'U1',
    }));
    assert.equal(join.message.authorRef.kind, 'system');
  });

  it('skips reactions and records renames', () => {
    assert.equal(normalize(SKEY, slack({ type: 'reaction_added', item: { channel: 'C1' } })).op, 'skip');
    const r = normalize(SKEY, slack({ type: 'channel_rename', channel: { id: 'C1', name: 'new' } }));
    // When it happened, to the millisecond of `event_ts` (the envelope's is whole seconds).
    const timed = normalize(SKEY, {
      ...slack({ type: 'channel_rename', channel: { id: 'C1', name: 'new' }, event_ts: '1761048000.900' }),
      event_time: 1761048000,
    });
    assert.equal(timed.channel.at, '2025-10-21T12:00:00.900Z');
    assert.deepEqual(r, {
      op: 'channel',
      channel: {
        source: 'slack', tenant: 'E1', channelId: 'C1', name: 'new',
      },
    });
  });

  it('keeps file links', () => {
    const { message } = normalize(SKEY, slack({
      type: 'message',
      subtype: 'file_share',
      channel: 'C1',
      user: 'U1',
      ts: '1.3',
      text: 'log',
      files: [{ name: 'a.txt', permalink: 'https://files.example/a' }],
    }));
    assert.match(message.files, /- \[a\.txt\]\(https:\/\/files\.example\/a\)$/);
  });

  it('names a file by the title Slack shows, not its escaped one', () => {
    const { message } = normalize(SKEY, slack({
      type: 'message',
      subtype: 'file_share',
      channel: 'C1',
      user: 'U1',
      ts: '1.3',
      text: 'log',
      files: [{ name: 'a.gsheet', title: 'Q&amp;A &lt;draft&gt;', permalink: 'https://files.example/a' }],
    }));
    assert.match(message.files, /- \[Q&A <draft>\]\(https:\/\/files\.example\/a\)$/);
  });

  it('keeps the messages a Slack message quotes apart from its text', () => {
    const { message } = normalize(SKEY, slack({
      type: 'message',
      channel: 'C1',
      user: 'U1',
      ts: '1.5',
      text: 'see this',
      attachments: [
        {
          is_share: true,
          author_id: 'U2',
          author_name: 'Some App',
          author_subname: 'Ada',
          ts: '1792583000.000100',
          from_url: 'https://example.slack.com/archives/C1/p1792583000000100',
          text: 'hi <@U3>',
        },
        { is_msg_unfurl: true, from_url: 'https://example.slack.com/archives/C2/p2' },
        { from_url: 'https://docs.example/a', title: 'Docs', text: 'About' },
      ],
    }));
    assert.equal(message.text, 'see this');
    assert.deepEqual(message.quotes, [
      {
        authorId: 'U2', author: 'Ada', at: '2026-10-21T11:43:20.000Z', url: 'https://example.slack.com/archives/C1/p1792583000000100', text: 'hi <@U3>',
      },
      {
        authorId: undefined, author: undefined, at: undefined, url: 'https://example.slack.com/archives/C2/p2', text: '',
      },
    ]);
    // Whom a quoted message mentions, this one does not.
    assert.deepEqual(message.mentionIds, []);
  });

  it('keeps a bot\'s legacy attachments, but not the link previews and quotes among them', () => {
    const status = {
      color: 'daa038', fallback: 'Updated', pretext: 'Status page', text: '*Updated*',
    };
    const { message } = normalize(SKEY, slack({
      type: 'message',
      subtype: 'bot_message',
      channel: 'C1',
      bot_id: 'B1',
      ts: '1.6',
      text: '',
      attachments: [
        status,
        { from_url: 'https://docs.example/a', original_url: 'https://docs.example/a', title: 'Docs' },
        { is_app_unfurl: true, title: 'An app\'s preview' },
        { is_share: true, from_url: 'https://example.slack.com/archives/C1/p1', text: 'hi' },
      ],
    }));
    assert.deepEqual(message.legacyAttachments, [status]);
    assert.equal(normalize(SKEY, slack({
      type: 'message', channel: 'C1', user: 'U1', ts: '1.7', text: 'x',
    })).message.legacyAttachments, undefined);
  });

  it('gives Slack images their size, so the inbox can reserve the space', () => {
    const { message } = normalize(SKEY, slack({
      type: 'message',
      subtype: 'file_share',
      channel: 'C1',
      user: 'U1',
      ts: '1.4',
      text: '',
      files: [{
        name: 'shot.png', mimetype: 'image/png', url_private: 'https://files.example/shot.png', original_w: 1200, original_h: 800,
      }],
    }));
    assert.match(message.files, /!\[shot\.png\]\(https:\/\/files\.example\/shot\.png "1200x800"\)/);
  });
});

describe('normalize (teams)', () => {
  const TKEY = 'teams/tenant-1/team-1/19:c@thread.tacv2/2026/10/21/1-2.json';
  const msg = (extra = {}) => ({
    id: '1792584060000',
    replyToId: '1792584000000',
    messageType: 'message',
    createdDateTime: '2026-10-21T12:01:00Z',
    lastModifiedDateTime: '2026-10-21T12:02:00Z',
    channelIdentity: { teamId: 'team-1', channelId: '19:c@thread.tacv2' },
    from: { user: { id: 'u-1', displayName: 'Ada', tenantId: 'tenant-1' } },
    body: { contentType: 'html', content: '<p>hi</p>' },
    webUrl: 'https://teams.example/l/message/1',
    ...extra,
  });

  it('turns a reply into an upsert under its root', () => {
    const { op, message } = normalize(TKEY, msg());
    assert.equal(op, 'upsert');
    assert.equal(message.rootId, '1792584000000');
    assert.equal(message.thread, 'teams:tenant-1:team-1:19:c@thread.tacv2:1792584000000');
    assert.equal(message.format, 'html');
    assert.equal(message.authorRef.userId, 'u-1');
    assert.equal(message.permalink, 'https://teams.example/l/message/1');
  });

  it('lists file attachments as links, with spaces in their addresses encoded', () => {
    const attachments = [{
      contentType: 'reference',
      name: 'notes [v2].pdf',
      contentUrl: 'https://files.example/sites/x/Shared Documents/A B/notes [v2].pdf',
    }];
    const link = '- [notes \\[v2\\].pdf](https://files.example/sites/x/Shared%20Documents/A%20B/notes%20[v2].pdf)';
    const { message } = normalize(TKEY, msg({ attachments }));
    assert.equal(htmlToMarkdown(message.text), `hi\n\nAttachments:\n\n${link}`);
    const plain = normalize(TKEY, msg({ attachments, body: { contentType: 'text', content: 'hi' } }));
    assert.equal(plain.message.text, `hi\n\nAttachments:\n\n${link}`);
  });

  it('shows an attached image opspile copied where Teams shows it, and lists the rest', () => {
    const attachments = [{
      id: 'a-1',
      contentType: 'reference',
      name: 'Screenshot 10.02.11\u202fAM.png',
      contentUrl: 'https://contoso.sharepoint.com/sites/x/Shared Documents/Screenshot 10.02.11\u202fAM.png',
      opspile: { type: 'image/png', width: 1280, height: 720 },
    }, {
      id: 'a-2',
      contentType: 'reference',
      name: 'trace.har',
      contentUrl: 'https://contoso.sharepoint.com/sites/x/Shared Documents/trace.har',
      opspile: { type: 'application/json' },
    }];
    const body = { contentType: 'html', content: '<p>look</p><attachment id="a-1"></attachment>' };
    const { message } = normalize(TKEY, msg({ attachments, body }));
    const src = 'https://contoso.sharepoint.com/sites/x/Shared%20Documents/Screenshot%2010.02.11%E2%80%AFAM.png';
    assert.equal(htmlToMarkdown(message.text), `look\n\n![Screenshot 10.02.11\u202fAM.png](${src} "1280x720")\n\nAttachments:\n\n`
      + '- [trace.har](https://contoso.sharepoint.com/sites/x/Shared%20Documents/trace.har)');
    // Without its tag in the body, the image goes after the text.
    const loose = normalize(TKEY, msg({ attachments: attachments.slice(0, 1) }));
    assert.equal(htmlToMarkdown(loose.message.text), `hi\n\n![Screenshot 10.02.11\u202fAM.png](${src} "1280x720")`);
    // Not copied: a link, as before.
    const uncopied = { ...attachments[0], opspile: undefined };
    const link = normalize(TKEY, msg({ attachments: [uncopied], body }));
    assert.match(htmlToMarkdown(link.message.text), /^look\n\nAttachments:\n\n- \[Screenshot/);
  });

  it('reads an Adaptive Card a bot posted where Teams shows it, and its links', () => {
    const card = {
      type: 'AdaptiveCard',
      version: '1.5',
      body: [
        {
          type: 'TextBlock', text: 'Publishing degraded', weight: 'Bolder', size: 'Large',
        },
        { type: 'TextBlock', text: 'Hi <at>Ada</at>, it fails for **some sites**.', wrap: true },
        { type: 'FactSet', facts: [{ title: 'Status', value: 'Investigating' }, { title: 'Next update', value: '10:30 UTC' }] },
        {
          type: 'Table',
          columns: [{ width: 1 }, { width: 1, horizontalCellContentAlignment: 'Right' }],
          rows: [['region', 'p99'], ['eu', '310ms'], ['us', '2.4s']].map((r) => ({
            type: 'TableRow',
            cells: r.map((c) => ({ type: 'TableCell', items: [{ type: 'TextBlock', text: c }] })),
          })),
        },
        {
          type: 'ColumnSet',
          columns: [{ type: 'Column', items: [{ type: 'Image', url: 'https://example.com/a.png', altText: 'chart' }] }],
        },
        { type: 'Input.Text', id: 'why', label: 'Why?' },
        { type: 'TextBlock', text: 'hidden', isVisible: false },
      ],
      actions: [
        { type: 'Action.Execute', title: 'Acknowledge' },
        { type: 'Action.OpenUrl', title: 'Open in the inbox', url: 'https://example.com/t/1' },
      ],
    };
    const shown = '**Publishing degraded**\n\nHi @Ada, it fails for **some sites**.\n\n'
      + '**Status** Investigating\n**Next update** 10:30 UTC\n\n'
      + '| region | p99 |\n| --- | ---: |\n| eu | 310ms |\n| us | 2.4s |\n\n'
      + '[chart](https://example.com/a.png)\n\n[Open in the inbox](https://example.com/t/1)';
    const attachments = [{
      id: 'c-1', contentType: 'application/vnd.microsoft.card.adaptive', content: JSON.stringify(card),
    }];
    const from = { application: { id: 'bot-1', displayName: 'Status', applicationIdentityType: 'bot' } };
    const body = { contentType: 'html', content: '<p>Update</p><attachment id="c-1"></attachment>' };
    const { message } = normalize(TKEY, msg({ from, attachments, body }));
    assert.equal(htmlToMarkdown(message.text), `Update\n\n${shown}`);
    // Without its tag, after the text; in a plain-text body, as markdown.
    const loose = normalize(TKEY, msg({ from, attachments }));
    assert.equal(htmlToMarkdown(loose.message.text), `hi\n\n${shown}`);
    const plain = normalize(TKEY, msg({ from, attachments, body: { contentType: 'text', content: 'Update' } }));
    assert.equal(plain.message.text, `Update\n\n${shown}`);
    // A card that shows nothing is its fallback text; what is not a card, nothing.
    const empty = [{ ...attachments[0], content: JSON.stringify({ type: 'AdaptiveCard', body: [], fallbackText: 'See Teams' }) }];
    assert.equal(htmlToMarkdown(normalize(TKEY, msg({ from, attachments: empty })).message.text), 'hi\n\nSee Teams');
    const broken = [{ ...attachments[0], content: '{not json' }];
    assert.equal(htmlToMarkdown(normalize(TKEY, msg({ from, attachments: broken })).message.text), 'hi');
  });

  it('turns a soft-deleted message into a tombstone', () => {
    assert.equal(normalize(TKEY, msg({ deletedDateTime: '2026-10-21T12:05:00Z' })).op, 'delete');
  });

  describe('system notices', () => {
    const user = (id, displayName = null) => ({
      user: {
        '@odata.type': '#microsoft.graph.teamworkUserIdentity', id, displayName, userIdentityType: 'aadUser', tenantId: 'tenant-1',
      },
    });
    const notice = (eventDetail, extra = {}) => msg({
      messageType: 'unknownFutureValue',
      from: null,
      body: { contentType: 'html', content: '<systemEventMessage/>' },
      eventDetail,
      ...extra,
    });

    it('says what a meeting notice says, not nothing', () => {
      const started = normalize(TKEY, notice({
        '@odata.type': '#microsoft.graph.callStartedEventMessageDetail',
        callId: 'c-1',
        callEventType: 'meeting',
        initiator: user('u-1'),
      }, { replyToId: null, id: '1792584000000' }));
      assert.equal(started.op, 'upsert');
      assert.deepEqual(started.message.authorRef, { kind: 'system', name: 'Microsoft Teams' });
      assert.equal(started.message.format, 'teams-event');
      assert.equal(started.message.thread, 'teams:tenant-1:team-1:19:c@thread.tacv2:1792584000000');
      // Graph leaves the name out here: the normalizer looks it up (src/normalizer.js).
      assert.equal(started.message.text, 'Meeting started.');
      assert.equal(teamsEventText(started.message.event, () => 'Ada'), 'Meeting started by Ada.');

      const ended = normalize(TKEY, notice({
        '@odata.type': '#microsoft.graph.callEndedEventMessageDetail',
        callDuration: 'PT50S',
        callEventType: 'meeting',
        callParticipants: [{ participant: user('u-1', 'Ada') }],
        initiator: user('u-1'),
      }));
      assert.equal(ended.message.rootId, '1792584000000');
      assert.equal(ended.message.text, 'Meeting ended after 50 s. Only Ada joined.');
      const many = teamsEventText({
        ...ended.message.event,
        callDuration: 'PT1H2M3S',
        callParticipants: ['Ada', 'Bo', 'Cy'].map((n, i) => ({ participant: user(`u-${i}`, n) })),
      });
      assert.equal(many, 'Meeting ended after 1 h 2 min 3 s. Joined: Ada, Bo and Cy.');
    });

    it('names the people a notice is about', () => {
      const detail = {
        '@odata.type': '#microsoft.graph.membersAddedEventMessageDetail',
        initiator: user('u-1'),
        members: [{ id: 'u-2', displayName: null, userIdentityType: 'aadUser' }, { id: 'u-3', displayName: 'Cy_x' }],
      };
      assert.deepEqual(teamsEventUsers(detail).map((u) => u.id), ['u-1', 'u-2', 'u-3']);
      assert.equal(teamsEventText(detail), 'Someone added someone and Cy\\_x.');
      const names = { 'u-1': 'Ada', 'u-2': 'Bo' };
      assert.equal(teamsEventText(detail, (u) => names[u.id] || u.displayName), 'Ada added Bo and Cy\\_x.');
      assert.equal(teamsEventText({
        '@odata.type': '#microsoft.graph.channelRenamedEventMessageDetail',
        channelDisplayName: 'aem-acme',
        initiator: { application: { displayName: 'Admin app' } },
      }), 'Admin app renamed the channel to \u201caem-acme\u201d.');
      assert.equal(teamsEventText({
        '@odata.type': '#microsoft.graph.callRecordingEventMessageDetail',
        callRecordingDisplayName: 'Sync',
        callRecordingDuration: 'PT10M',
        callRecordingUrl: 'https://files.example/rec.mp4',
        callRecordingStatus: 'success',
      }), 'Recording: [Sync](https://files.example/rec.mp4) (10 min).');
    });

    it('puts one Graph does not have yet in words', () => {
      assert.equal(teamsEventText({
        '@odata.type': '#microsoft.graph.fooBarUpdatedEventMessageDetail', initiator: user('u-1', 'Ada'),
      }), 'Foo bar updated (Ada).');
      assert.equal(teamsEventText({}), '');
    });

    it('leaves a notice without details as Teams sent it', () => {
      const { message } = normalize(TKEY, notice(undefined));
      assert.equal(message.format, 'html');
      assert.equal(message.text, '<systemEventMessage/>');
    });

    it('reads Graph\'s durations', () => {
      assert.equal(durationText('PT15S'), '15 s');
      assert.equal(durationText('PT2M0.4S'), '2 min');
      assert.equal(durationText('P1DT1H'), '1 d 1 h');
      assert.equal(durationText('PT0S'), '0 s');
      assert.equal(durationText('soon'), null);
    });
  });

  it('skips notifications and marks bots', () => {
    assert.equal(normalize('teams/t/x/y/2026/10/21/notification-ab.json', {}).op, 'skip');
    const bot = normalize(TKEY, msg({ from: { application: { displayName: 'Alerts' } } }));
    assert.deepEqual(bot.message.authorRef, { kind: 'bot', name: 'Alerts' });
  });

  describe('a deleted message\'s notification', () => {
    const NKEY = 'teams/tenant-1/team-1/19:c@thread.tacv2/2026/10/21/notification-ab.json';
    const RES = "teams('team-1')/channels('19:c@thread.tacv2')/messages('1792584000000')";
    const note = (extra = {}) => ({
      subscriptionId: 'sub-1',
      changeType: 'deleted',
      tenantId: 'tenant-1',
      resource: `${RES}/replies('1792584060000')`,
      resourceData: { id: '1792584060000', '@odata.type': '#Microsoft.Graph.chatMessage' },
      ...extra,
    });

    it('is the tombstone of the reply it names', () => {
      const { op, message } = normalize(NKEY, note(), { receivedAt: '2026-10-21T12:05:00.000Z' });
      assert.equal(op, 'delete');
      assert.deepEqual(message, {
        source: 'teams',
        tenant: 'tenant-1',
        channelId: '19:c@thread.tacv2',
        groupId: 'team-1',
        rootId: '1792584000000',
        id: '1792584060000',
        thread: 'teams:tenant-1:team-1:19:c@thread.tacv2:1792584000000',
        // The id is the time Teams created the message.
        at: '2026-10-21T12:01:00.000Z',
        version: '999999999999999',
        deletedAt: '2026-10-21T12:05:00.000Z',
        authorRef: { kind: 'system', name: 'Microsoft Teams' },
        format: 'text',
        text: '',
        raw: NKEY,
      });
      // Newer than any version of the message Graph returned before.
      assert.ok(message.version > normalize(TKEY, msg()).message.version);
    });

    it('is the tombstone of a root message, as of the day it came without its metadata', () => {
      const { op, message } = normalize(NKEY, note({ resource: RES }));
      assert.equal(op, 'delete');
      assert.equal(message.id, '1792584000000');
      assert.equal(message.rootId, '1792584000000');
      assert.equal(message.deletedAt, '2026-10-21T00:00:00.000Z');
    });

    it('keeps the thread a fetched copy of the message has', () => {
      const fetched = normalize(TKEY, msg());
      const { message } = normalize(NKEY, note());
      for (const field of ['tenant', 'channelId', 'groupId', 'rootId', 'id', 'thread']) {
        assert.equal(message[field], fetched.message[field], field);
      }
    });

    it('leaves new and edited messages to their fetched copies, and other resources alone', () => {
      assert.equal(normalize(NKEY, note({ changeType: 'created' })).op, 'skip');
      assert.equal(normalize(NKEY, note({ changeType: 'updated' })).op, 'skip');
      assert.equal(normalize(NKEY, note({ resource: "chats('x')/messages('1')" })).op, 'skip');
      assert.equal(normalize(NKEY, null).op, 'skip');
    });
  });

  it('keeps a bot author\'s id, but not a webhook\'s', () => {
    const bot = normalize(TKEY, msg({
      from: { application: { id: 'b-1', displayName: 'helper-agent', applicationIdentityType: 'bot' } },
    }));
    assert.deepEqual(bot.message.authorRef, {
      kind: 'bot', name: 'helper-agent', source: 'teams', tenant: 'tenant-1', botId: 'b-1',
    });
    const hook = normalize(TKEY, msg({
      from: { application: { id: 'w-1', displayName: 'Hook', applicationIdentityType: 'webhook' } },
    }));
    assert.deepEqual(hook.message.authorRef, { kind: 'bot', name: 'Hook' });
  });

  it('lists the bots a message mentions, by the name it used', () => {
    const app = (id, type = 'bot') => ({
      application: { id, displayName: `${id}-long`, applicationIdentityType: type },
    });
    const { message } = normalize(TKEY, msg({
      mentions: [
        { id: 0, mentionText: 'helper', mentioned: app('b-1') },
        { id: 1, mentionText: 'helper', mentioned: app('b-1') },
        { id: 2, mentioned: app('b-2') },
        { id: 3, mentionText: 'Hook', mentioned: app('w-1', 'webhook') },
        { id: 4, mentionText: 'Ada', mentioned: { user: { id: 'u-1' } } },
      ],
    }));
    assert.deepEqual(message.botMentions, [
      { id: 'b-1', name: 'helper' }, { id: 'b-2', name: 'b-2-long' },
    ]);
    assert.deepEqual(message.mentionIds, ['u-1']);
  });

  it('names whom each mention of the body mentions', () => {
    const user = (id) => ({ user: { id } });
    const { message } = normalize(TKEY, msg({
      body: { contentType: 'html', content: '<at id="0">Ada</at>&nbsp;<at id="1">Lovelace</at>' },
      mentions: [
        { id: 0, mentionText: 'Ada', mentioned: user('u-1') },
        { id: 1, mentionText: 'Lovelace', mentioned: user('u-1') },
        { id: 2, mentionText: 'helper', mentioned: { application: { id: 'b-1' } } },
        { id: 3, mentionText: 'nobody', mentioned: {} },
      ],
    }));
    assert.deepEqual(message.mentionPeople, { 0: 'user:u-1', 1: 'user:u-1', 2: 'application:b-1' });
    assert.equal(normalize(TKEY, msg({ mentions: [] })).message.mentionPeople, undefined);
  });
});

describe('pile-2 files', () => {
  it('builds the path', () => {
    assert.equal(
      channelPath({
        org: 'acme', team: 'helix', source: 'slack', channelId: 'C1', rootId: '1.1', id: '1.2',
      }),
      'channels/acme/helix/slack-C1/1.1/1.2.md',
    );
  });

  it('renders frontmatter that parses back', () => {
    const meta = {
      source: 'slack', id: '1.2', author: { kind: 'person', name: 'A: B', staff: true }, raw: ['k1'],
    };
    const text = render(meta, 'body\nline');
    assert.match(text, /^---\nsource: "slack"\nid: "1\.2"\nauthor: \{/);
    assert.deepEqual(parse(text), { meta, body: 'body\nline' });
  });

  const file = (version, extra = {}, body = 'b') => ({
    version, deleted: false, meta: { raw: [`k${version}`], at: `at${version}`, ...extra }, body,
  });

  it('writes a new file', () => {
    assert.deepEqual(merge(null, file('1')), file('1'));
  });

  it('moves forward to a newer version and keeps the original time', () => {
    const next = merge(file('1'), file('2', {}, 'new'));
    assert.equal(next.body, 'new');
    assert.equal(next.meta.at, 'at1');
    assert.deepEqual(next.meta.raw, ['k1', 'k2']);
  });

  it('never goes back to an older version, but records its raw key', () => {
    const next = merge(file('2', {}, 'new'), file('1', {}, 'old'));
    assert.equal(next.body, 'new');
    assert.deepEqual(next.meta.raw, ['k1', 'k2']);
  });

  it('does nothing for a replay of the same raw object', () => {
    assert.equal(merge(file('1'), file('1')), null);
  });

  it('rewrites the same version when a newer normalizer renders it differently, once', () => {
    const old = { ...file('1', {}, 'plain'), format: 1 };
    const now = { ...file('1', {}, 'with size'), format: FORMAT };
    assert.equal(merge(old, now).body, 'with size');
    assert.equal(merge({ ...now, format: FORMAT }, { ...file('1', {}, 'other'), format: FORMAT }), null);
    // An older format never wins.
    assert.equal(merge({ ...file('1', {}, 'with size'), format: FORMAT }, { ...file('1', {}, 'plain'), format: 1 }), null);
  });

  it('rewrites the same version when a newer normalizer finds what its markdown dropped', () => {
    const old = { ...file('1', {}, 'same'), format: FORMAT - 1 };
    const now = { ...file('1', { dropped: ['color'] }, 'same'), format: FORMAT };
    assert.deepEqual(merge(old, now).meta.dropped, ['color']);
    assert.equal(merge(old, { ...file('1', {}, 'same'), format: FORMAT }), null);
    assert.match(render(now.meta, now.body), /\ndropped: \["color"\]\n/);
  });

  it('turns a file into a tombstone and keeps it one', () => {
    const del = { ...file('3', { deletedAt: 'd' }), deleted: true };
    const tomb = merge(file('1'), del);
    assert.equal(tomb.deleted, true);
    assert.equal(tomb.body, '');
    assert.equal(tomb.meta.deletedAt, 'd');
    const after = merge(tomb, file('4', {}, 'resurrected?'));
    assert.equal(after.deleted, true);
    assert.equal(after.body, '');
    assert.deepEqual(after.meta.raw, ['k1', 'k3', 'k4']);
  });

  it('writes a tombstone without body when the delete comes first', () => {
    const del = { ...file('3', { deletedAt: 'd' }), deleted: true };
    assert.equal(merge(null, del).body, '');
  });

  // An R2 bucket with etags that honours `onlyIf`, as R2 does; `between` runs once, after the
  // next read, as a job that runs at once with the one reading.
  const racing = () => {
    const objects = new Map();
    let etags = 0;
    const bucket = {
      objects,
      between: null,
      async get(key) {
        const o = objects.get(key);
        const read = o ? { ...o, text: async () => o.body } : null;
        const { between } = bucket;
        bucket.between = null;
        await between?.();
        return read;
      },
      async put(key, body, { customMetadata, onlyIf }) {
        const now = objects.get(key);
        const fresh = onlyIf instanceof Headers
          ? !(onlyIf.get('if-none-match') === '*' && now)
          : onlyIf.etagMatches === now?.etag;
        if (!fresh) {
          return null;
        }
        etags += 1;
        objects.set(key, { body, customMetadata, etag: `e${etags}` });
        return { etag: `e${etags}` };
      },
    };
    return bucket;
  };
  const PATH = 'channels/acme/helix/slack-C1/1.1/1.2.md';

  it('keeps the tombstone a deletion wrote while the post was being written', async () => {
    const bucket = racing();
    bucket.between = () => writeMessage(bucket, PATH, { ...file('2', { deletedAt: 'd' }), deleted: true });
    assert.equal(await writeMessage(bucket, PATH, file('1', {}, 'sent by accident')), PATH);
    const now = bucket.objects.get(PATH);
    assert.equal(now.customMetadata.deleted, '1');
    assert.equal(parse(now.body).body, '');
    assert.deepEqual(parse(now.body).meta.raw, ['k1', 'k2']);
  });

  it('keeps an edit written while the older version was being written', async () => {
    const bucket = racing();
    await writeMessage(bucket, PATH, file('1', {}, 'old'));
    bucket.between = () => writeMessage(bucket, PATH, file('2', {}, 'edited'));
    await writeMessage(bucket, PATH, { ...file('1', {}, 'old'), meta: { raw: ['k1b'], at: 'at1' } });
    assert.equal(parse(bucket.objects.get(PATH).body).body, 'edited');
  });

  it('gives up when the file changes under every write, so the queue tries the job again', async () => {
    const bucket = racing();
    let n = 0;
    const meddle = async () => {
      n += 1;
      await writeMessage(bucket, PATH, file(String(100 + n), {}, `meddled ${n}`));
      bucket.between = meddle;
    };
    bucket.between = meddle;
    await assert.rejects(writeMessage(bucket, PATH, file('1')), /changed under each of 5 writes/);
  });
});
