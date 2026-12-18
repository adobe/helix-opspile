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
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { bundle } from '../scripts/ui-markdown.mjs';
import { inboxPage } from '../src/page.js';
import BUNDLE from '../src/ui-markdown.bundle.js';
import { quoteMarkdown } from '../src/markdown.js';
import {
  channelUrlKey, fileKind, mentionPattern, messageHtml, render, splitAttachments,
} from '../src/ui-markdown.js';
import { PAGES, SCRIPTS } from './ui.js';

// Made-up names and addresses only.
const proxy = (u) => (/^https:\/\/files\.slack\.com\//.test(u) ? `/api/media?u=${encodeURIComponent(u)}` : u);
const opts = {
  mentions: mentionPattern(['Ada Lovelace', "Grace O'Hara"]),
  emoji: (name) => ({ eyes: '👀', wave: '👋' }[name]),
  proxy,
};
const md = (src) => render(src, opts).replace(/\n/g, '');

describe('ui markdown', () => {
  it('renders attachment lists the same from Slack and Teams, as file cards', () => {
    const card = '<div class="files"><div class="file" data-kind="pdf"><span class="file-ico" aria-hidden="true">PDF</span>'
      + '<span class="file-nm"><a class="file-name" href="https://files.example/a%20b.pdf" target="_blank" rel="noopener" title="Open: a b.pdf">a b.pdf</a>'
      + '<span class="file-sub">PDF</span></span><a class="file-go" href="https://files.example/a%20b.pdf" target="_blank" rel="noopener" title="Open: a b.pdf" tabindex="-1" aria-hidden="true">↗</a></div></div>';
    assert.equal(md('Attachments:\n- [a b.pdf](https://files.example/a%20b.pdf)'), card);
    assert.equal(md('Attachments:\n\n- [a b.pdf](https://files.example/a%20b.pdf)'), card);
  });

  it('shows a message\'s files as cards: where they live, and a preview of tables and text', () => {
    const html = render('See these.\n\nAttachments:\n- [table (3).csv](https://acme.slack.com/files/U1/F1/table__3_.csv)\n'
      + '- [Quiz \\[v2\\].mov](https://acme.slack.com/files/U1/F2/quiz.mov)\n- [a.log](https://cdn.discordapp.com/attachments/1/2/a.log)');
    assert.match(html, /^<p>See these\.<\/p><div class="files">/);
    assert.doesNotMatch(html, /Attachments:/);
    assert.match(html, /data-kind="table" data-home="Slack"><span class="file-ico" aria-hidden="true">CSV<\/span>/);
    assert.match(html, /title="Open in Slack: table \(3\)\.csv">table \(3\)\.csv<\/a><span class="file-sub">Table, Slack<\/span>/);
    assert.match(html, /<button type="button" class="file-act" data-preview="table" aria-expanded="false"/);
    assert.match(html, />Quiz \[v2\]\.mov<\/a><span class="file-sub">Video, Slack<\/span><\/span><a class="file-go"/);
    assert.match(html, /data-kind="text" data-home="Discord">.*data-preview="text"/);
    // A file of another workspace: a card without a link.
    const unseen = render('Attachments:\n- CSV file (shared from another workspace; opspile cannot see it)');
    assert.match(unseen, /<span class="file-name">CSV file<\/span><span class="file-sub">Shared from another workspace; the inbox cannot see it<\/span>/);
    assert.match(unseen, />CSV<\/span>/);
    assert.doesNotMatch(unseen, /data-preview|file-go/);
  });

  it('plays video and audio files in their cards, with Slack\'s still as the poster', () => {
    const fileUrl = (u, what) => `/api/file/${what}?u=${encodeURIComponent(u)}`;
    const html = render('Attachments:\n- [rec.mov](https://acme.slack.com/files/U1/F1/rec.mov)\n- [a.mp3](https://cdn.discordapp.com/attachments/1/2/a.mp3)\n- [b.mp4](https://cdn.discordapp.com/attachments/1/2/b.mp4)', { fileUrl });
    assert.match(html, /<div class="file has-player" data-kind="video" data-home="Slack"><video class="file-player" controls playsinline preload="none" src="\/api\/file\/stream\?u=https%3A%2F%2Facme\.slack\.com%2Ffiles%2FU1%2FF1%2Frec\.mov" poster="\/api\/file\/poster\?u=[^"]+" aria-label="Play: rec\.mov"><\/video>/);
    assert.match(html, /<audio class="file-player" controls preload="none" src="\/api\/file\/stream\?u=[^"]+a\.mp3"/);
    // Only Slack makes stills.
    assert.match(html, /<video [^>]*b\.mp4" aria-label/);
    // Without a place to load them from, they are cards as any other file.
    assert.doesNotMatch(render('Attachments:\n- [rec.mov](https://acme.slack.com/files/U1/F1/rec.mov)'), /<video|has-player/);
  });

  it('keeps the links of file cards as safe as other links', () => {
    const html = render('Attachments:\n- [x.csv](javascript:alert(1))\n- [<b>y</b>.txt](https://files.example/y.txt)');
    assert.doesNotMatch(html, /javascript:/);
    assert.doesNotMatch(html, /<b>/);
  });

  it('shows Slack\'s attached images without the "Attachments:" line, two or more as a gallery', () => {
    const html = render('Look\n\nAttachments:\n![a.png](https://files.slack.com/a.png "800x600")\n![b.png](https://files.slack.com/b.png "800x600")\n\n- [c.txt](https://files.example/c.txt)');
    assert.match(html, /^<p>Look<\/p>\n+<div class="gallery">(<img class="att sized"[^>]*>){2}<\/div>\s*<div class="files">/);
    assert.doesNotMatch(html, /Attachments:/);
  });

  it('leaves text of the person\'s own that starts with "Attachments:" as it is', () => {
    assert.equal(md('Attachments:\nThe logs are in the ticket.'), '<p>Attachments:<br />The logs are in the ticket.</p>');
    // Only the last list is the files; one earlier is text.
    assert.match(render('Attachments:\nsee below\n\nAttachments:\n- [a.csv](https://files.example/a.csv)'), /^<p>Attachments:<br \/>\nsee below<\/p><div class="files">/);
  });

  it('names a file\'s kind by its extension', () => {
    assert.deepEqual(fileKind('Report.XLSX'), { kind: 'sheet', label: 'Spreadsheet', ext: 'xlsx' });
    assert.deepEqual(fileKind('trace.har'), { kind: 'text', label: 'Text', ext: 'har' });
    assert.deepEqual(fileKind('README'), { kind: 'file', label: 'File', ext: '' });
    assert.equal(splitAttachments('no files'), null);
    assert.deepEqual(splitAttachments('Hi\n\nAttachments:\n- [a.csv](https://x.example/a.csv)'), {
      text: 'Hi\n\n', images: [], links: ['- [a.csv](https://x.example/a.csv)'], unseen: [],
    });
  });

  it('shows the label of Slack link markup inside code, not the markup', () => {
    const html = render('see (`<https://www.site.example|www.site.example>`) and `a.html`\n\n```\n<https://x.example/p>\n```');
    assert.match(html, /<code>www\.site\.example<\/code>/);
    assert.match(html, /<code>https:\/\/x\.example\/p\n<\/code>/);
    assert.doesNotMatch(html, /&lt;https/);
    // Outside code, `<…>` stays what markdown makes of it.
    assert.match(render('<https://x.example>'), /href="https:\/\/x\.example"/);
  });

  it('reserves the space of images whose size is known, scaled to the maximum height', () => {
    const html = render('![shot.png](https://files.example/a.png "1600x900") ![b](https://files.example/b.png "200x100") ![c](https://files.example/c.png)');
    assert.match(html, /class="att sized" src="https:\/\/files\.example\/a\.png" width="640" height="360"/);
    assert.match(html, /width="200" height="100"/);
    assert.match(html, /class="att" src="https:\/\/files\.example\/c\.png"/);
    assert.doesNotMatch(html, /title="\d+x\d+"/);
  });

  it('shows images one after the other as a gallery, and no other images', () => {
    const img = (n) => `![${n}](https://files.example/${n}.png "800x600")`;
    const run = render(`Text.\n\n${img('a')}\n\n${img('b')}\n\n${img('c')} ${img('d')}\n\nMore text.`);
    assert.match(run, /^<p>Text\.<\/p>\n+<div class="gallery">(<img class="att sized"[^>]*>){4}<\/div>\n<p>More text\.<\/p>$/);
    // One image alone, or images with text between them, stay as they are.
    assert.doesNotMatch(render(img('a')), /gallery/);
    assert.doesNotMatch(render(`${img('a')}\n\nsee\n\n${img('b')}`), /gallery/);
    assert.doesNotMatch(render(`see ${img('a')} and ${img('b')}`), /gallery/);
    // Not in code.
    assert.doesNotMatch(render(`\`\`\`\n${img('a')}\n\n${img('b')}\n\`\`\``), /gallery/);
  });

  it('repairs links stored with spaces in their address', () => {
    assert.equal(
      md('- [a b.pdf](https://files.example/Shared Documents/a b.pdf)'),
      '<ul><li><a target="_blank" rel="noopener" href="https://files.example/Shared%20Documents/a%20b.pdf">a b.pdf</a></li></ul>',
    );
    assert.equal(
      md('[x](https://example.com "title")'),
      '<p><a target="_blank" rel="noopener" href="https://example.com" title="title">x</a></p>',
    );
  });

  it('breaks lines like chat does, but not in code or between blocks', () => {
    assert.equal(render('one\ntwo **b**\nthree', opts), '<p>one<br />\ntwo <strong>b</strong><br />\nthree</p>');
    // A knowledge base's file, wrapped at a line length: a line break is a space there.
    assert.equal(render('one\ntwo\n\n- a\n- b', { ...opts, soft: true }), '<p>one\ntwo</p>\n\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>');
    assert.equal(render('```\na\nb\n```\nafter', opts), '<pre><code>a\nb\n</code></pre>\n\n<p>after</p>');
    assert.equal(md('> one\n> two'), '<blockquote><p>one<br />two</p></blockquote>');
    assert.equal(md('- a\n- b\n\n1. c'), '<ul><li>a</li><li>b</li></ul><ol><li>c</li></ol>');
  });

  it('ends a quote where its `>` lines do, as Slack does, but not in code', () => {
    assert.equal(md('> asked\nanswer'), '<blockquote><p>asked</p></blockquote><p>answer</p>');
    // A code span on a line of its own opens no code block.
    assert.equal(md('```x```\n> asked\nanswer'), '<p><code>x</code></p><blockquote><p>asked</p></blockquote><p>answer</p>');
    assert.equal(md('> one\n> two\nthree\nfour'), '<blockquote><p>one<br />two</p></blockquote><p>three<br />four</p>');
    assert.equal(md('```\n> a\nb\n```'), '<pre><code>&gt; a\nb\n</code></pre>'.replace(/\n/g, ''));
    assert.equal(messageHtml('> asked\nanswer'), '<blockquote><p>asked</p></blockquote><p>answer</p>');
  });

  it('shows raw HTML and indented text as text', () => {
    assert.equal(md('<b>x</b> <script>alert(1)</script>'), '<p>&lt;b&gt;x&lt;/b&gt; &lt;script&gt;alert(1)&lt;/script&gt;</p>');
    assert.equal(md('    indented'), '<p>indented</p>');
  });

  it('drops unsafe link protocols', () => {
    assert.equal(md('[x](javascript:alert(1))'), '<p><a target="_blank" rel="noopener" href="">x</a></p>');
  });

  it('links the channels a message names, by name, to where they are', () => {
    const channels = {
      C0AAAAAAAA1: {
        name: 'acme-ops', href: '/inbox?team=ops&filters=1&f.customer=acme', inbox: true, title: '#acme-ops: Acme in Ops',
      },
      'beta-help': { name: 'beta-help', href: 'https://slack.com/archives/C0BBBBBBBB2' },
    };
    const html = render('New channel: #C0AAAAAAAA1. Ask in #beta-help, not #other, `#C0AAAAAAAA1` or [#beta-help](https://x.example)', {
      channel: (token) => channels[token],
    }).replace(/\n/g, '');
    assert.equal(html, '<p>New channel: <a class="channel" href="/inbox?team=ops&amp;filters=1&amp;f.customer=acme" data-inbox title="#acme-ops: Acme in Ops">#acme-ops</a>. '
      + 'Ask in <a class="channel" href="https://slack.com/archives/C0BBBBBBBB2" target="_blank" rel="noopener">#beta-help</a>, not #other, '
      + '<code>#C0AAAAAAAA1</code> or <a target="_blank" rel="noopener" href="https://x.example">#beta-help</a></p>');
    // Without channels, the text stays as it was.
    assert.equal(md('see #C0AAAAAAAA1'), '<p>see #C0AAAAAAAA1</p>');
  });

  it('links channel links, on any platform, to where the inbox has the channel', () => {
    const teams = 'https://teams.microsoft.com/l/channel/19%3Acdn%40thread.tacv2/CDN?groupId=G1&tenantId=TN1';
    const known = {
      'teams:19:cdn@thread.tacv2': {
        name: 'CDN tickets', href: '/inbox?team=ops&filters=1', inbox: true, title: '#CDN tickets: Ops',
      },
      'slack:C0BBBBBBBB2': { name: 'beta-help', title: 'Open #beta-help in Slack' },
    };
    const html = render(`${teams} or [the CDN channel](${teams}), https://acme.slack.com/archives/C0BBBBBBBB2 and https://acme.slack.com/archives/C0ZZZZZZZZ9`, {
      channelUrl: (href) => known[channelUrlKey(href)],
    }).replace(/\n/g, '');
    assert.equal(html, '<p><a class="channel" href="/inbox?team=ops&amp;filters=1" data-inbox title="#CDN tickets: Ops">#CDN tickets</a> '
      + 'or <a class="channel" href="/inbox?team=ops&amp;filters=1" data-inbox title="#CDN tickets: Ops">the CDN channel</a>, '
      + '<a target="_blank" rel="noopener" class="channel" href="https://acme.slack.com/archives/C0BBBBBBBB2" title="Open #beta-help in Slack">#beta-help</a> '
      + 'and <a target="_blank" rel="noopener" href="https://acme.slack.com/archives/C0ZZZZZZZZ9">https://acme.slack.com/archives/C0ZZZZZZZZ9</a></p>');
  });

  it('links bare and bracketed URLs, and strikes through only with two tildes', () => {
    assert.equal(
      md('see <https://example.org> and https://example.com/x. ~~gone~~ ~5 min'),
      '<p>see <a target="_blank" rel="noopener" href="https://example.org">https://example.org</a> and <a target="_blank" rel="noopener" href="https://example.com/x">https://example.com/x</a>. <del>gone</del> ~5 min</p>',
    );
  });

  it('shows Slack and Teams images through the media proxy', () => {
    assert.equal(
      md('![shot](https://files.slack.com/a?b=1&c=2)'),
      '<p><img class="att" src="/api/media?u=https%3A%2F%2Ffiles.slack.com%2Fa%3Fb%3D1%26c%3D2" alt="shot" loading="lazy" tabindex="0"></p>',
    );
    assert.equal(
      md('![x](https://img.example/x.png)'),
      '<p><img class="att" src="https://img.example/x.png" alt="x" loading="lazy" tabindex="0"></p>',
    );
  });

  it('marks mentions and replaces emoji codes, except in code', () => {
    assert.equal(
      md("hi @Ada Lovelace, @Grace O'Hara and @Someone :eyes: :nope: `@Ada Lovelace :wave:`"),
      '<p>hi <span class="mention">@Ada Lovelace</span>, <span class="mention">@Grace O\'Hara</span> and <span class="mention">@Someone</span> 👀 :nope: <code>@Ada Lovelace :wave:</code></p>',
    );
    assert.equal(md('ask @Lovelace, Ada'), '<p>ask <span class="mention">@Lovelace, Ada</span></p>');
    assert.equal(md('@Ada Lovelacey'), '<p><span class="mention">@Ada</span> Lovelacey</p>');
    assert.equal(mentionPattern([]), null);
  });

  it('asks the emoji callback only for names on their own, and takes HTML from it', () => {
    const seen = [];
    const img = '<img class="emoji" src="https://emoji.example/a.png">';
    const emoji = (name) => {
      seen.push(name);
      return ['approved', 'aem', '53', 'x'].includes(name) ? img : undefined;
    };
    assert.equal(
      render('LGTM :approved: urn:aem:sites 09:53:22 a:x:b (:done:) :approved::approved:', { emoji }),
      `<p>LGTM ${img} urn:aem:sites 09:53:22 a:x:b (:done:) ${img}${img}</p>`,
    );
    assert.deepEqual(seen, ['approved', 'done', 'approved', 'approved']);
  });

  it('leaves a message that is one custom emoji out of the galleries', () => {
    const emoji = () => '<img class="emoji" src="https://emoji.example/a.png">';
    assert.equal(render(':a: :b:', { emoji }), `<p>${emoji()} ${emoji()}</p>`);
  });

  it('tells mentions of Adobe people from those of customers and partners', () => {
    const kinds = { 'ada lovelace': 'adobe', "grace o'hara": 'customer', someone: 'partner' };
    const out = render("@Ada Lovelace, @Grace O'Hara, @Someone and @Nobody", {
      ...opts, kindOf: (name) => kinds[name.toLowerCase()],
    });
    assert.equal(
      out,
      '<p><span class="mention adobe" title="Adobe">@Ada Lovelace</span>, '
        + '<span class="mention external customer" title="Customer, not Adobe">@Grace O\'Hara</span>, '
        + '<span class="mention external partner" title="Partner, not Adobe">@Someone</span> and '
        + '<span class="mention">@Nobody</span></p>',
    );
  });

  it('gives mentions the profile card of the person they name', () => {
    const keys = { 'ada lovelace': 'slack:E1:U"1', someone: 'local:person:0::Someone' };
    const out = render('@Ada Lovelace, @Someone and @Nobody', {
      ...opts,
      kindOf: (name) => (name === 'Ada Lovelace' ? 'adobe' : undefined),
      person: (name) => keys[name.toLowerCase()],
    });
    assert.equal(
      out,
      '<p><span class="mention adobe" data-p="slack:E1:U&quot;1" role="button" tabindex="0">@Ada Lovelace</span>, '
        + '<span class="mention" data-p="local:person:0::Someone" role="button" tabindex="0">@Someone</span> and '
        + '<span class="mention">@Nobody</span></p>',
    );
  });

  it('reads no emoji code in the profile key of a mention', () => {
    // A workspace's own emoji named "person" broke the attribute of every local key.
    const out = render('@Ada Lovelace @Someone :person:', {
      ...opts,
      mentions: mentionPattern(['Ada Lovelace']),
      emoji: (name) => `<img alt=":${name}:">`,
      person: (name) => `local:person:0::${name}`,
    });
    assert.equal(
      out,
      '<p><span class="mention" data-p="local:person:0::Ada Lovelace" role="button" tabindex="0">@Ada Lovelace</span> '
        + '<span class="mention" data-p="local:person:0::Someone" role="button" tabindex="0">@Someone</span> '
        + '<img alt=":person:"></p>',
    );
  });

  it('renders tables and task lists', () => {
    assert.equal(
      md('| a | b |\n|---|---|\n| 1 | 2 |'),
      '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>',
    );
    assert.equal(md('- [x] done'), '<ul><li><input type="checkbox" disabled="" checked="" /> done</li></ul>');
  });

  it('is bundled into the page, current with its source', async () => {
    const file = readFileSync(new URL('../src/ui-markdown.bundle.js', import.meta.url), 'utf8');
    assert.equal(file, await bundle(), 'run node scripts/ui-markdown.mjs');
    assert.ok(BUNDLE.startsWith('var Markdown='));
    const served = inboxPage(PAGES['inbox.html'], SCRIPTS);
    const at = served.indexOf('var Markdown=');
    const script = served.slice(at, served.indexOf('</script>', at));
    // In the browser, entities are decoded by the DOM.
    const document = {
      createElement: () => {
        let text = '';
        return {
          set innerHTML(v) { text = { '&copy;': '©' }[v] ?? v; },
          get textContent() { return text; },
        };
      },
    };
    // eslint-disable-next-line no-new-func
    const Markdown = new Function('document', `${script}\nreturn Markdown;`)(document);
    assert.equal(Markdown.render('**hi**\nthere &copy;'), '<p><strong>hi</strong><br />\nthere ©</p>');
  });
});

const SLACK = 'https://acme.slack.com/archives/C0ACMEAEM/p1700000000000001?thread_ts=1700000000.000001&cid=C0ACMEAEM';
const KNOWN = {
  channel: 'C0ACMEAEM',
  id: '1700000000.000001',
  thread: 'slack:E1:C0ACMEAEM:1700000000.000001',
  href: '/inbox?view=personal&filters=1&t=slack%3AE1%3AC0ACMEAEM%3A1700000000.000001',
  author: 'Sam Reyes',
  authorKey: 'slack:E1:sam',
  at: '2026-10-21T11:43:20.000Z',
  preview: 'Preview is **down**.',
};
const slackMd = (src, slack = (url) => (url.split('?')[0] === SLACK.split('?')[0] || url === SLACK ? KNOWN : undefined)) => render(src, { ...opts, slack }).replace(/\n/g, '');

describe('quoted messages', () => {
  it('shows a quoted message as a card: the name is a person, the time opens Slack', () => {
    const html = md(`Any news?\n\n${quoteMarkdown({
      author: 'Ada Lovelace', url: 'https://example.slack.com/archives/C1/p1?thread_ts=0.1&cid=C1', at: '2026-10-21T11:43:20.000Z', text: 'Preview is *down* for :eyes:',
    })}`);
    assert.match(html, /^<p>Any news\?<\/p><blockquote class="quote"><p class="quote-by"><b data-quote-author="Ada Lovelace" role="button" tabindex="0">Ada Lovelace<\/b> <a target="_blank" rel="noopener" href="https:\/\/example\.slack\.com\/archives\/C1\/p1\?thread_ts=0\.1&amp;cid=C1" title="Open the quoted message"><time datetime="2026-10-21T11:43:20\.000Z">[^<]+<\/time><\/a><\/p><p>Preview is <em>down<\/em> for 👀<\/p><\/blockquote>$/);
  });

  it('points a known quote at opspile, and keeps the name a profile', () => {
    const html = slackMd(`Any news?\n\n${quoteMarkdown({
      author: 'Ada Lovelace', url: SLACK, at: '2026-10-21T11:43:20.000Z', text: 'Preview is *down* for :eyes:',
    })}`);
    assert.match(html, /<blockquote class="quote"><p class="quote-by"><b data-p="slack:E1:sam" role="button" tabindex="0">Ada Lovelace<\/b> <a href="\/inbox\?view=personal&amp;filters=1&amp;t=slack%3AE1%3AC0ACMEAEM%3A1700000000\.000001" data-thread="slack:E1:C0ACMEAEM:1700000000\.000001" title="Open in opspile"><time datetime="2026-10-21T11:43:20\.000Z">[^<]+<\/time><\/a><\/p>/);
    assert.equal(html.includes('target="_blank"'), false);
    assert.equal((html.match(/<blockquote class="quote">/g) || []).length, 1);
  });

  it('embeds a permalink that is the whole paragraph, and offers a link in a sentence', () => {
    const other = 'https://acme.slack.com/archives/C0ACMEAEM/p1700000000000002';
    const hits = {
      [SLACK.split('?')[0]]: KNOWN,
      [other]: {
        ...KNOWN, id: '1700000000.000002', preview: 'A <b>note', author: 'Priya', authorKey: '',
      },
    };
    const html = slackMd(`See ${other} too.\n\n${SLACK.split('?')[0]}`, (url) => hits[url.split('?')[0]]);
    assert.match(html, /<p>See <a data-pile="\/inbox\?view=personal&amp;filters=1&amp;t=slack%3AE1%3AC0ACMEAEM%3A1700000000\.000001" data-thread="slack:E1:C0ACMEAEM:1700000000\.000001" aria-haspopup="menu" title="Open in Opspile or Slack" target="_blank" rel="noopener" href="https:\/\/acme\.slack\.com\/archives\/C0ACMEAEM\/p1700000000000002">/);
    assert.match(html, /<blockquote class="quote"><p class="quote-by"><b data-quote-author="Priya" role="button" tabindex="0">Priya<\/b>.*<p>A &lt;b&gt;note<\/p><\/blockquote><blockquote class="quote">/);
    assert.equal((html.match(/<blockquote class="quote">/g) || []).length, 2);
  });

  it('keeps the other words when a paragraph has more than one link', () => {
    const report = SLACK.split('?')[0];
    const status = 'https://status.example.com/incidents/1';
    const html = slackMd(
      `[Original report](${report}) IMPORTANT: compare this with [the status page](${status})`,
      (link) => (link === report ? KNOWN : undefined),
    );
    assert.match(html, /<p><a data-pile="[^"]*" data-thread="slack:E1:C0ACMEAEM:1700000000\.000001" aria-haspopup="menu" title="Open in Opspile or Slack" target="_blank" rel="noopener" href="https:\/\/acme\.slack\.com\/archives\/C0ACMEAEM\/p1700000000000001">Original report<\/a> IMPORTANT: compare this with <a target="_blank" rel="noopener" href="https:\/\/status\.example\.com\/incidents\/1">the status page<\/a><\/p><blockquote class="quote">/);
    assert.equal((html.match(/<blockquote class="quote">/g) || []).length, 1);
  });

  it('embeds a paragraph that is one formatted link', () => {
    const html = slackMd(`[*Original report*](${SLACK.split('?')[0]})`);
    assert.equal(html.startsWith('<blockquote class="quote">'), true);
    assert.equal(html.includes('Original report'), false);
  });

  it('does not embed a second card when the quote is the same message', () => {
    const html = slackMd(`${SLACK.split('?')[0]}\n\n${quoteMarkdown({
      author: 'Sam Reyes', url: SLACK, at: '2026-10-21T11:43:20.000Z', text: 'hello',
    })}`);
    assert.equal((html.match(/<blockquote class="quote">/g) || []).length, 1);
    assert.match(html, /data-pile="/);
  });

  it('offers a permalink in a tight list item, with its card under the item', () => {
    const html = slackMd(`1. See ${SLACK} there.\n   - a note\n2. Other`);
    assert.match(html, /<ol><li>See <a data-pile="[^"]*" data-thread="slack:E1:C0ACMEAEM:1700000000\.000001" aria-haspopup="menu" title="Open in Opspile or Slack" target="_blank" rel="noopener" href="https:\/\/acme\.slack\.com\/archives\/C0ACMEAEM\/p1700000000000001\?thread_ts=1700000000\.000001&amp;cid=C0ACMEAEM">[^<]*<\/a> there\.<blockquote class="quote">[\s\S]*?<\/blockquote><ul><li>a note<\/li><\/ul><\/li><li>Other<\/li><\/ol>$/);
    assert.equal((html.match(/<blockquote class="quote">/g) || []).length, 1);
  });

  it('gives one card for a message linked in a paragraph and in a list', () => {
    const url = SLACK.split('?')[0];
    const html = slackMd(`See ${url}.\n\n- again ${url}`);
    assert.equal((html.match(/data-pile=/g) || []).length, 2);
    assert.equal((html.match(/<blockquote class="quote">/g) || []).length, 1);
  });

  it('offers a permalink in a heading or a table cell; a cell gets no card', () => {
    const url = SLACK.split('?')[0];
    const heading = slackMd(`# [report](${url})`);
    assert.match(heading, /^<h1><a data-pile="[^"]*"[^>]*>report<\/a><\/h1><blockquote class="quote">/);
    const table = slackMd(`| a |\n|---|\n| [report](${url}) |`);
    assert.match(table, /<td><a data-pile="[^"]*"[^>]*>report<\/a><\/td>/);
    assert.equal(table.includes('blockquote'), false);
  });

  it('leaves a permalink inside code as code', () => {
    const url = SLACK.split('?')[0];
    const html = slackMd(`Use \`${url}\` or\n\n\`\`\`\n${url}\n\`\`\``);
    assert.equal(html.includes('blockquote'), false);
    assert.equal(html.includes('data-pile'), false);
    assert.match(html, /<code>[^<]*acme\.slack\.com[^<]*<\/code>/);
  });

  it('keeps a quote typed by hand a quote', () => {
    assert.equal(md('> [Ada](https://example.com/a)\n>\n> said so'), '<blockquote><p><a target="_blank" rel="noopener" href="https://example.com/a">Ada</a></p><p>said so</p></blockquote>');
  });
});
