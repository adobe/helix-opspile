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
  blockUsers, slackAttachmentsToMarkdown, slackBlocksToMarkdown, slackLabels, slackPlain,
  slackToMarkdown,
} from '../src/slackmd.js';

const names = { U1: 'Ada' };
const user = (id) => names[id];

describe('slackToMarkdown', () => {
  it('converts emphasis, strike-through and quotes', () => {
    assert.equal(slackToMarkdown('*bold* and _it_ and ~gone~'), '**bold** and *it* and ~~gone~~');
    assert.equal(slackToMarkdown('_*both*_, *a _b_ c*, :x:*after an emoji*'), '***both***, **a *b* c**, :x:**after an emoji**');
    assert.equal(slackToMarkdown('&gt; quoted\n&gt; twice\nreply'), '> quoted\n> twice\n\nreply');
  });

  it('leaves what Slack shows as text text, escaped where markdown would read it', () => {
    // Slack takes no `*` inside a word or before a space; CommonMark would make 3 italic.
    assert.equal(slackToMarkdown('2*3*4, snake_case and * not bold *'), '2\\*3\\*4, snake_case and \\* not bold \\*');
    assert.equal(slackToMarkdown('• one\n- two\n1. three'), '• one\n\\- two\n1\\. three');
  });

  it('converts links, mentions and channel references', () => {
    assert.equal(
      slackToMarkdown('see <https://example.com|docs> and <https://example.org> <@U1> <@U2> <#C1|ops> <!here> <!subteam^S1|@oncall>', user),
      'see [docs](https://example.com) and [https://example.org](https://example.org) @Ada @U2 #ops @here @oncall',
    );
    assert.equal(slackToMarkdown('*<https://example.com/i|Errors & latency>*'), '**[Errors & latency](https://example.com/i)**');
  });

  it('keeps paragraphs and line breaks', () => {
    assert.equal(slackToMarkdown('one\ntwo\n\nthree\n *indented*'), 'one\ntwo\n\nthree\n**indented**');
  });

  it('leaves code alone', () => {
    assert.equal(slackToMarkdown('run `a *b* c` now'), 'run `a *b* c` now');
    assert.equal(slackToMarkdown('```\nif (a &lt; b) *x*\n```'), '```\nif (a < b) *x*\n```');
  });

  it('unescapes entities', () => {
    assert.equal(slackToMarkdown('a &amp; b &lt;c&gt;'), 'a & b \\<c>');
  });

  it('keeps what the person typed in code: the label, the URL or @name', () => {
    const md = slackToMarkdown('try (`<https://www.site.example|www.site.example>`) or `<@U1>`\n```<http://x.example/a>```', user);
    assert.match(md, /\(`www\.site\.example`\)/);
    assert.match(md, /`@Ada`/);
    assert.match(md, /```\nhttp:\/\/x\.example\/a\n```/);
  });

  it('keeps the code in a link\'s label code, and leaves no placeholder in the label', () => {
    const url = 'https://acme.example/x';
    assert.equal(slackToMarkdown(`<${url}|see \`foo\`>`), `[see \`foo\`](${url})`);
    assert.equal(
      slackToMarkdown(`<${url}|see \`foo\` and \`bar\`> and \`baz\``),
      `[see \`foo\` and \`bar\`](${url}) and \`baz\``,
    );
    assert.equal(slackToMarkdown(`*<${url}|\`foo\` bar>*`), `**[\`foo\` bar](${url})**`);
    assert.equal(
      slackToMarkdown(`<@U1> see <${url}|\`foo\`> <@U1>`, user),
      `@Ada see [\`foo\`](${url}) @Ada`,
    );
    // A backtick in the address is no code.
    assert.equal(slackToMarkdown('<https://acme.example/a`b`|c>'), '[c](https://acme.example/a`b`)');
    // The rich text Slack makes of it: one link, in one style.
    assert.equal(slackBlocksToMarkdown([{
      type: 'rich_text',
      elements: [{ type: 'rich_text_section', elements: [{ type: 'link', url, text: 'see foo and bar' }] }],
    }]), `[see foo and bar](${url})`);
  });
});

const section = (...elements) => ({ type: 'rich_text_section', elements });
const t = (text, style) => ({ type: 'text', text, ...(style ? { style } : {}) });

describe('slackBlocksToMarkdown', () => {
  it('writes an emoji next to a word as its character, which no page takes for a time', () => {
    const blocks = [{
      type: 'rich_text',
      elements: [section(
        t('done'),
        { type: 'emoji', name: 'white_check_mark', unicode: '2705' },
        {
          type: 'emoji', name: '+1', unicode: '1f44d-1f3fc', skin_tone: 3,
        },
        t(' then '),
        { type: 'emoji', name: 'tada', unicode: '1f389' },
        t(' and v2'),
        { type: 'emoji', name: 'shipit' },
        t(' at 09:53:22'),
      )],
    }];
    assert.equal(slackBlocksToMarkdown(blocks), 'done✅:+1::skin-tone-3: then :tada: and v2:shipit: at 09:53:22');
  });

  it('writes rich text as Slack shows it: styles, mentions, lists, code and quotes', () => {
    const blocks = [{
      type: 'rich_text',
      elements: [
        section(
          t('Status: ', { bold: true }),
          { type: 'emoji', name: 'warning' },
          t('degraded\n', { bold: true }),
          { type: 'user', user_id: 'U1' },
          t(' see '),
          { type: 'link', url: 'https://example.com/a_b', text: 'the docs' },
          t(' in '),
          { type: 'channel', channel_id: 'C1' },
          t(', '),
          t('x', { code: true }),
          t(' and 2*3*4'),
        ),
        {
          type: 'rich_text_list', style: 'bullet', indent: 0, elements: [section(t('one')), section(t('two'))],
        },
        {
          type: 'rich_text_list', style: 'ordered', indent: 1, elements: [section(t('nested'))],
        },
        {
          type: 'rich_text_list', style: 'bullet', indent: 0, elements: [section(t('three'))],
        },
        { type: 'rich_text_preformatted', elements: [t('a < b\n  c\n')] },
        { type: 'rich_text_quote', elements: [t('quoted\nlines')] },
        section(t('one\n\ntwo')),
      ],
    }];
    assert.equal(
      slackBlocksToMarkdown(blocks, { user, ...slackLabels('<#C1|ops>') }),
      [
        '**Status:** :warning:**degraded**',
        '@Ada see [the docs](https://example.com/a_b) in #ops, `x` and 2\\*3\\*4',
        '',
        '- one',
        '- two',
        '  1. nested',
        '- three',
        '',
        '```',
        'a < b',
        '  c',
        '```',
        '',
        '> quoted',
        '> lines',
        '',
        'one',
        '',
        'two',
      ].join('\n'),
    );
    assert.deepEqual(blockUsers(blocks), ['U1']);
  });

  it('writes a link as its address was sent: without the entities Slack keeps from mrkdwn', () => {
    const url = 'https://example.com/inbox?team=a&filters=1&t=b%3Ac';
    const link = (e) => slackBlocksToMarkdown([{
      type: 'rich_text',
      elements: [{ type: 'rich_text_section', elements: [{ type: 'link', ...e }] }],
    }]);
    const written = `[${url}](${url})`;
    // Pasted in Slack: the address as it is.
    assert.equal(link({ url }), written);
    // Posted from the inbox as a person (mrkdwn `<…&amp;…>`): Slack's blocks keep `&amp;`.
    assert.equal(link({ url: url.replaceAll('&', '&amp;'), text: url }), written);
    assert.equal(link({ url: url.replaceAll('&', '&amp;'), text: 'the inbox' }), `[the inbox](${url})`);
    // Posted as the app (a markdown block): Slack shortens the label, so the address is it.
    assert.equal(link({ url, text: 'example.com/inbox?t=b%3Ac&team=a&…', truncated: true }), written);
    // A `&` is escaped only where it would start a character reference.
    assert.equal(slackToMarkdown('&amp;copy; and &amp;#38; but a&amp;b'), '\\&copy; and \\&#38; but a&b');
  });

  it('writes a permalink Slack made a message mention of as its address', () => {
    // An app posts a bare permalink; Slack edits the post into a `message_mention`, without text.
    const url = 'https://example.slack.com/archives/C1/p1700000000000100';
    const mention = {
      type: 'message_mention', message_ts: '1700000000.000100', channel_id: 'C1', url,
    };
    const blocks = [{ type: 'rich_text', elements: [section(t('The thread: '), mention)] }];
    assert.equal(slackBlocksToMarkdown(blocks), `The thread: [${url}](${url})`);
    assert.equal(slackBlocksToMarkdown([{
      type: 'rich_text', elements: [{ type: 'rich_text_preformatted', elements: [mention] }],
    }]), `\`\`\`\n${url}\n\`\`\``);
  });

  it('writes what apps send: headers, sections, fields, context, dividers and markdown', () => {
    assert.equal(
      slackBlocksToMarkdown([
        { type: 'header', text: { type: 'plain_text', text: 'Deploy *done*' } },
        { type: 'section', text: { type: 'mrkdwn', text: '*Service* is <https://example.com|up>' } },
        {
          type: 'section',
          fields: [{ type: 'mrkdwn', text: '*Region:*\neu' }, { type: 'mrkdwn', text: '*Took:*\n3 s' }],
        },
        { type: 'divider' },
        {
          type: 'context',
          elements: [{ type: 'mrkdwn', text: '_by_ ops' }, { type: 'plain_text', text: 'today' }, { type: 'image', image_url: 'x' }],
        },
        { type: 'markdown', text: '**Done** in `1 s`' },
        { type: 'actions', elements: [] },
      ]),
      '**Deploy \\*done\\***\n\n**Service** is [up](https://example.com)\n\n**Region:** eu\n**Took:** 3 s\n\n---\n\n*by* ops · today\n\n**Done** in `1 s`',
    );
  });

  it('writes tables', () => {
    assert.equal(
      slackBlocksToMarkdown([{
        type: 'table',
        column_settings: [null, { align: 'right' }],
        rows: [
          [{ type: 'rich_text', elements: [section(t('Check', { bold: true }))] }, { type: 'raw_text', text: 'Count' }],
          [{ type: 'raw_text', text: 'a|b' }, { type: 'raw_text', text: '1' }],
        ],
      }]),
      '| **Check** | Count |\n| --- | ---: |\n| a\\|b | 1 |',
    );
  });

  it('writes data tables, a button cell as its fallback or its label', () => {
    assert.equal(
      slackBlocksToMarkdown([{
        type: 'data_table',
        caption: 'Open threads',
        rows: [
          [{ type: 'raw_text', text: 'Thread' }, { type: 'raw_text', text: 'Waiting' }, { type: 'raw_text', text: 'Do' }],
          [{ type: 'rich_text', elements: [section(t('Publish fails', { bold: true }))] }, { type: 'raw_number', value: 3, text: '3 h' }, {
            type: 'action_cell',
            element: { type: 'button', text: { type: 'plain_text', text: 'Take it' }, action_id: 'take' },
            fallback: { type: 'raw_text', text: 'Open' },
          }],
          [{ type: 'raw_text', text: 'Cache' }, { type: 'raw_number', value: 12 }, {
            type: 'action_cell',
            element: { type: 'button', text: { type: 'plain_text', text: 'Take it' }, action_id: 'take' },
          }],
        ],
      }]),
      '| Thread | Waiting | Do |\n| --- | --- | --- |\n| **Publish fails** | 3 h | Open |\n| Cache | 12 | Take it |',
    );
  });

  it('finds the users the mrkdwn of apps\' blocks mentions, for their names', () => {
    const blocks = [
      { type: 'section', text: { type: 'mrkdwn', text: 'Assigned to <@U1>' }, fields: [{ type: 'mrkdwn', text: 'cc <@U2|bo>' }] },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'by <@W3>' }] },
      { type: 'table', rows: [[{ type: 'raw_text', text: 'x' }, { type: 'rich_text', elements: [section({ type: 'user', user_id: 'U4' })] }]] },
    ];
    assert.deepEqual(blockUsers(blocks), ['U1', 'U2', 'W3', 'U4']);
    assert.match(slackBlocksToMarkdown(blocks, { user }), /^Assigned to @Ada\n\ncc @bo/);
  });

  it('shows nothing for blocks that show nothing, so the text is read', () => {
    assert.equal(slackBlocksToMarkdown([{ type: 'actions', elements: [] }]), null);
    assert.equal(slackBlocksToMarkdown([]), null);
    assert.equal(slackBlocksToMarkdown(undefined), null);
  });
});

describe('slackAttachmentsToMarkdown', () => {
  it('writes a bot\'s legacy attachment: its pretext, then the rest in a quote', () => {
    // As a status page posts an update: no text, no blocks, only the attachment.
    assert.equal(slackAttachmentsToMarkdown([{
      color: 'daa038',
      fallback: 'Automation updated component Webhooks from Degraded to Operational.',
      pretext: 'Example (3rd Party Services) page',
      text: '*Automation* updated component *Webhooks* from *Degraded* to *Operational*.\n<https://status.example/c?a=1&amp;b=2|Manage your Components>',
    }]), [
      'Example (3rd Party Services) page',
      '',
      '> **Automation** updated component **Webhooks** from **Degraded** to **Operational**.',
      '> [Manage your Components](https://status.example/c?a=1&b=2)',
    ].join('\n'));
  });

  it('writes its author, title, fields, blocks, image and footer, and mentions by name', () => {
    const md = slackAttachmentsToMarkdown([{
      author_name: 'Monitor',
      author_link: 'https://monitor.example/',
      title: 'Errors & latency',
      title_link: 'https://monitor.example/i/1',
      text: 'paged <@U1>',
      fields: [{ title: 'Region', value: 'eu', short: true }, { title: 'Priority', value: '*P1*' }],
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'from a block' } }],
      image_url: 'https://monitor.example/graph.png',
      footer: 'Monitor',
      ts: 1792584000,
    }], { user });
    assert.equal(md, [
      '> [Monitor](https://monitor.example/)',
      '>',
      '> **[Errors & latency](https://monitor.example/i/1)**',
      '>',
      '> paged @Ada',
      '>',
      '> from a block',
      '>',
      '> **Region** eu',
      '> **Priority** **P1**',
      '>',
      '> [image](https://monitor.example/graph.png)',
      '>',
      '> Monitor · 2026-10-21',
    ].join('\n'));
  });

  it('reads the fallback where an attachment shows nothing else, and nothing as null', () => {
    assert.equal(slackAttachmentsToMarkdown([{ fallback: 'Build #12 passed', color: 'good' }]), '> Build #12 passed');
    assert.equal(slackAttachmentsToMarkdown([{ color: 'good' }]), null);
    assert.equal(slackAttachmentsToMarkdown([]), null);
    assert.equal(slackAttachmentsToMarkdown(undefined), null);
  });
});

describe('slackPlain', () => {
  it('is the text Slack shows: entities decoded, tokens as their labels, no markup', () => {
    assert.equal(slackPlain('Acme &amp; Adobe &lt;-&gt; Q&amp;A'), 'Acme & Adobe <-> Q&A');
    assert.equal(slackPlain('&amp;lt;b&amp;gt; is a tag'), '&lt;b&gt; is a tag');
    assert.equal(slackPlain('<https://www.a.example/?x=1&amp;y=2|the site> or <https://b.example/>'), 'the site (a.example) or https://b.example/');
    assert.equal(slackPlain('<http://a.example|a.example> and <mailto:x@a.example|x@a.example>'), 'a.example and x@a.example');
    assert.equal(slackPlain('ask <@U1> or <@U2|bo> in <#C1|general>, <!here>', { user }), 'ask @Ada or @bo in #general, @here');
    assert.equal(slackPlain('*not bold* _nor this_'), '*not bold* _nor this_');
    assert.equal(slackPlain(null), '');
  });
});
