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
import { SCRIPTS } from './ui.js';

// ui/inbox.js: the sidebar's links to messages of other threads open in Opspile too.
const source = SCRIPTS['inbox.js'];
const start = source.indexOf('function messageLinkPlatform(');
const end = source.indexOf('\n/** Letters and digits only', start);
assert.ok(start >= 0 && end > start);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const attrText = (s) => String(s).replace(/&amp;/g, '&');

function load({ answer }) {
  const asked = [];
  const drawn = [];
  const deps = {
    esc,
    attrText,
    pileHref: (thread) => `/inbox/@me/x/${thread}`,
    request: async (method, path, body) => {
      asked.push({ method, path, ref: body.ref });
      return answer(body.ref);
    },
    showSide: (key) => drawn.push(key),
  };
  // eslint-disable-next-line no-new-func
  const api = new Function(...Object.keys(deps), `${source.slice(start, end)}
return { messageLinkPlatform, linkPlatform, sideLinked, sideLinks, sideLinksAsked };`)(...Object.values(deps));
  return { ...api, asked, drawn };
}

const settle = () => new Promise((resolve) => {
  setTimeout(resolve, 5);
});
const TEAMS = 'https://teams.microsoft.com/l/message/19%3Aabc%40thread.tacv2/1700000000001?parentMessageId=1700000000001';
const SLACK = 'https://acme.slack.com/archives/C1/p1700000000000100';
const a = (href) => `<p><a href="${esc(href)}">cited</a></p>`;

describe('sidebar message links', () => {
  it('knows message links of Slack, Teams and Discord, and nothing else', () => {
    const { messageLinkPlatform, linkPlatform } = load({ answer: () => ({}) });
    assert.equal(messageLinkPlatform(TEAMS), 'Teams');
    assert.equal(messageLinkPlatform(SLACK), 'Slack');
    assert.equal(messageLinkPlatform('https://discord.com/channels/1/2/3'), 'Discord');
    assert.equal(messageLinkPlatform('https://acme.slack.com/archives/C1'), null);
    assert.equal(messageLinkPlatform('https://example.com/l/message/C2/4'), null);
    assert.equal(messageLinkPlatform('https://github.com/acme/site/pull/12'), null);
    assert.equal(messageLinkPlatform('ftp://acme.slack.com/archives/C1/p1700000000000100'), null);
    // The choice's name for a Slack link the thread's messages resolved (src/slacklinks.js).
    assert.equal(linkPlatform('https://acme.enterprise.slack.com/archives/C1/p1700000000000100'), 'Slack');
  });

  it('asks once which thread a link is to, then offers Opspile or the platform', async () => {
    const t = load({ answer: () => ({ ok: true, status: 200, data: { thread: 'teams:T:G:C:1' } }) });
    const html = a(TEAMS);
    // Until the inbox answers, the link is as the agent wrote it.
    assert.equal(t.sideLinked('k', html), html);
    assert.equal(t.sideLinked('k', html), html);
    await settle();
    assert.equal(t.asked.length, 1);
    assert.deepEqual(t.asked[0], { method: 'POST', path: '/api/thread/resolve', ref: TEAMS });
    assert.deepEqual(t.drawn, ['k']);
    const out = t.sideLinked('k', html);
    assert.match(out, /data-pile="\/inbox\/@me\/x\/teams:T:G:C:1"/);
    assert.match(out, /data-thread="teams:T:G:C:1"/);
    assert.match(out, /title="Open in Opspile or Teams"/);
    // Still the platform's address, for the choice and a modifier click.
    assert.match(out, /href="https:\/\/teams\.microsoft\.com\/l\/message\//);
    assert.equal(t.asked.length, 1);
  });

  it('keeps a link the viewer may not open (404) as it is, without asking again', async () => {
    const t = load({ answer: () => ({ ok: false, status: 404, data: { error: 'not found' } }) });
    const html = a(SLACK);
    t.sideLinked('k', html);
    await settle();
    assert.equal(t.sideLinked('k', html), html);
    assert.equal(t.sideLinks.get(SLACK), null);
    assert.deepEqual(t.drawn, []);
    await settle();
    assert.equal(t.asked.length, 1);
  });

  it('never keeps a failed lookup as "none": it is asked again later', async () => {
    let fail = true;
    const t = load({
      answer: () => {
        if (fail) {
          throw new Error('offline');
        }
        return { ok: true, status: 200, data: { thread: 'slack:E:C1:1.1' } };
      },
    });
    const html = a(SLACK);
    t.sideLinked('k', html);
    await settle();
    assert.equal(t.sideLinks.has(SLACK), false);
    // Not again at once …
    t.sideLinked('k', html);
    await settle();
    assert.equal(t.asked.length, 1);
    // … but once the wait is over.
    t.sideLinksAsked.set(SLACK, Date.now() - 60_000);
    fail = false;
    t.sideLinked('k', html);
    await settle();
    assert.equal(t.asked.length, 2);
    assert.match(t.sideLinked('k', html), /data-thread="slack:E:C1:1\.1"/);
  });

  it('leaves other links, and links the inbox already resolved, alone', async () => {
    const t = load({ answer: () => ({ ok: true, status: 200, data: { thread: 'x' } }) });
    const other = '<p><a href="https://example.com/docs">docs</a></p>';
    const chosen = `<p><a data-pile="/inbox/x" data-thread="x" href="${SLACK}">x</a></p>`;
    const channel = '<p><a class="channel" href="/inbox?f.customer=acme" data-inbox>#acme</a></p>';
    assert.equal(t.sideLinked('k', other), other);
    assert.equal(t.sideLinked('k', chosen), chosen);
    assert.equal(t.sideLinked('k', channel), channel);
    await settle();
    assert.equal(t.asked.length, 0);
  });
});
