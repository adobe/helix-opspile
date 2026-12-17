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

/*
 * An agent's question, where the thread it comes from is on Slack, Teams or Discord
 * (src/requestthreads.js `originOf`): its view's header icon opens the thread there, with the
 * platform's badge, as a thread's own icon does (ui/inbox.js `rqSource`, `headSource`), and its
 * notification has a button that does (`showNote`, the page's own without it, `deliverNote`;
 * the service worker's click, src/pwa.js). The page's own code, in pieces, run in Node.
 * Made-up links only.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SCRIPTS } from './ui.js';

const js = SCRIPTS['inbox.js'];
const slice = (from, to) => {
  const a = js.indexOf(from);
  const b = js.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `${from} … ${to} not found`);
  return js.slice(a, b);
};
/** The page's names the pieces use, as the page has them. */
const NAMES = [
  slice('const esc = ', '\n'),
  slice('const PLATFORM = {', 'const platform = '),
  slice('const PLATFORM_SITE = ', '\n'),
  slice('const wf = ', '\n'),
].join('\n');
const SLACK_LINK = 'https://acme-example.slack.com/archives/C0ACME1/p1700000000000100';

/** `names` of the page's code `src`, with `globals` for what else of the page it needs. */
function run(src, names, globals = {}) {
  // eslint-disable-next-line no-new-func
  return new Function(...Object.keys(globals), `${NAMES}\n${src}\nreturn { ${names.join(', ')} };`)(
    ...Object.values(globals),
  );
}

describe('a question\'s header icon', () => {
  const { rqSource } = run(slice('function rqSource', '/**\n * Shows request `key`'), ['rqSource'], {
    KIND_ICON: { request: 'request' },
    favImg: (domain, { cls }) => `<img class="${cls}" data-domain="${domain}">`,
  });
  const req = (origin) => ({ kindName: 'Questions for you', ...(origin ? { origin } : {}) });

  it('opens the thread it comes from on its platform, with the platform\'s badge', () => {
    const html = rqSource(req({ source: 'slack', permalink: SLACK_LINK }));
    assert.match(html, /^<a class="src rqsrc" href="https:\/\/acme-example\.slack\.com\/archives\/C0ACME1\/p1700000000000100" target="_blank" rel="noopener"/);
    assert.match(html, /title="Open the thread it comes from in Slack"/);
    assert.match(html, /<span class="wf wf-request" aria-hidden="true"><\/span><img class="plat" data-domain="slack\.com"><\/a>$/);
    assert.match(rqSource(req({ source: 'teams', permalink: 'https://teams.example/l/message/1' })), /in Teams".*data-domain="teams\.microsoft\.com"/);
  });

  it('is the request\'s icon alone without one: a portal\'s thread, an admin\'s request', () => {
    const plain = '<span class="src rqsrc" title="Questions for you"><span class="wf wf-request" aria-hidden="true"></span></span>';
    assert.equal(rqSource(req(null)), plain);
    assert.equal(rqSource(req({ source: 'slack', permalink: 'data:text/html,hi' })), plain);
  });
});

describe('a question\'s notification', () => {
  /** `showNote` of the page, with the notification it delivers in `delivered`. */
  function page() {
    const delivered = [];
    const { showNote } = run(slice('async function showNote', '/**\n * A click on a notification, in this inbox'), ['showNote'], {
      notifying: () => true,
      watch: { noted: new Set() },
      document: { hasFocus: () => false, visibilityState: 'hidden' },
      state: { open: null },
      noteUrl: (view, thread) => `/inbox/@me/-/-/${thread}`,
      noteView: () => '~personal',
      noteFace: async () => '/face.png',
      playChime: () => {},
      deliverNote: async (title, opts) => delivered.push([title, opts]),
    });
    return { showNote, delivered };
  }
  const note = (origin) => ({
    thread: 'request:question:abc', at: '2026-11-25T10:00:00Z', title: 'Thread agent', body: 'b', views: ['~personal'], origin,
  });

  it('has a button that opens the thread it comes from there', async () => {
    const { showNote, delivered } = page();
    await showNote(note({ source: 'slack', permalink: SLACK_LINK }));
    const [[, opts]] = delivered;
    assert.deepEqual(opts.actions, [{ action: 'platform', title: 'Open in Slack' }]);
    assert.deepEqual(opts.data, { url: '/inbox/@me/-/-/request:question:abc', views: ['~personal'], platform: SLACK_LINK });
  });

  it('has none without one, nor for a link that is not https', async () => {
    const { showNote, delivered } = page();
    await showNote(note(null));
    await showNote({ ...note({ source: 'slack', permalink: 'http://acme.example/x' }), at: '2026-11-25T11:00:00Z' });
    const buttons = delivered.map(([, o]) => [o.actions, o.data.platform]);
    assert.deepEqual(buttons, [[undefined, undefined], [undefined, undefined]]);
  });

  it('is shown without the button where only the page shows notifications', async () => {
    const made = [];
    // Your menu's (ui/menu.js), which the inbox shows its notifications with.
    const menu = SCRIPTS['menu.js'];
    const from = menu.indexOf('async function deliverNote');
    const src = menu.slice(from, menu.indexOf('/** The troubleshooter\'s dialog', from));
    const { deliverNote } = run(src, ['deliverNote'], {
      navigator: {},
      Notification: class {
        constructor(title, opts) {
          if (opts.actions) {
            throw new TypeError('Actions are only supported for persistent notifications');
          }
          made.push([title, opts]);
        }
      },
      window: { focus: () => {} },
      cfg: { opened: () => {} },
    });
    await deliverNote('Thread agent', { body: 'b', actions: [{ action: 'platform', title: 'Open in Slack' }], data: { url: '/inbox' } });
    assert.deepEqual(made, [['Thread agent', { body: 'b', data: { url: '/inbox' } }]]);
  });
});
