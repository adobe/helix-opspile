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
 * A person's mail on their card (ui/inbox.js, "profile cards"): for Adobe's people, who alone get
 * it (src/profiles.js `email`), the whole address, a mailto: link with a button beside it that
 * copies it; for anyone else the mail domain. Either with the domain's icon.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SCRIPTS } from './ui.js';

const js = SCRIPTS['inbox.js'];
const css = SCRIPTS['spectrum-inbox.css'];

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

/** A piece of the page's script, from `from` up to `to`, run in Node with these globals. */
function piece(from, to, expose, globals = {}) {
  const a = js.indexOf(from);
  const b = js.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `${from} … ${to} not found`);
  // eslint-disable-next-line no-new-func
  return new Function(...Object.keys(globals), `${js.slice(a, b)}\nreturn { ${expose} };`)(
    ...Object.values(globals),
  );
}

/** The cards' script, with the clipboard `clipboard` and timers that run when asked. */
function page({ clipboard = { writeText: async () => {} } } = {}) {
  const timers = [];
  const parts = piece(
    '// ---------------------------------------------------------------- profile cards',
    '// ---------------------------------------------------------------- customer cards',
    'cardMail, copyMail, cardHtml',
    {
      esc,
      state: {
        profiles: new Map(), cache: new Map(), data: { me: { id: 1 } }, me: { id: 1 },
      },
      favImg: (d) => (d ? `<img src="/fav/${d}">` : ''),
      wf: (name) => `<span class="wf wf-${name}" aria-hidden="true"></span>`,
      avatar: (name) => `<span class="av">${esc(name[0])}</span>`,
      PLATFORM: { slack: 'Slack' },
      Follow: { button: () => '' },
      Person: {},
      cardOrg: () => false,
      orgHref: (org) => `/inbox/admin?org=${org}`,
      SIDE_ICON: '',
      canSide: () => false,
      get: async () => ({}),
      navigator: { clipboard },
      setTimeout: (f) => timers.push(f),
      clearTimeout: () => {},
    },
  );
  return { ...parts, timers };
}

/** A button of the card, as the page has it: its data, classes and attributes. */
function button(html) {
  const address = /data-copy-mail="([^"]*)"/.exec(html);
  const classes = new Set(['copy-mail']);
  const attrs = { 'aria-label': /aria-label="([^"]*)"/.exec(html)[1] };
  return {
    dataset: { copyMail: address && address[1].replace(/&#39;/g, '\'') },
    classList: {
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => { attrs[k] = v; },
    getAttribute: (k) => attrs[k],
    title: attrs['aria-label'],
  };
}

const SAM = {
  name: 'Sam Reyes', platform: 'slack', kind: 'person', domain: 'acme.example', relation: 'customer', teams: [],
};

describe('a person\'s mail on their card', () => {
  it('is the whole address for Adobe\'s people: a link that writes to it, and a button that copies it', () => {
    const { cardMail, cardHtml } = page();
    const html = cardMail({ ...SAM, email: 'sam@acme.example' });
    assert.equal(html, '<img src="/fav/acme.example"><a class="mail" href="mailto:sam@acme.example" title="Write to sam@acme.example">sam@acme.example</a>'
      + '<button type="button" class="copy-mail" data-copy-mail="sam@acme.example" aria-label="Copy the mail address" title="Copy the mail address"><span class="wf wf-copy" aria-hidden="true"></span></button>');
    const card = cardHtml({ ...SAM, email: 'sam@acme.example' }, {}, null, 'slack:E1:U5');
    assert.ok(card.includes(`<dt>Mail</dt><dd>${html}</dd>`), card);
  });

  it('is the mail domain for anyone else, as before', () => {
    const { cardMail, cardHtml } = page();
    assert.equal(cardMail(SAM), '<img src="/fav/acme.example">acme.example');
    assert.equal(cardMail({ ...SAM, email: null }), '<img src="/fav/acme.example">acme.example');
    assert.equal(cardMail({ ...SAM, domain: null }), '');
    const card = cardHtml(SAM, {}, null, 'slack:E1:U5');
    assert.match(card, /<dt>Mail<\/dt><dd><img src="\/fav\/acme\.example">acme\.example<\/dd>/);
    assert.doesNotMatch(card, /mailto:|copy-mail/);
  });

  it('has the icon of the address\'s domain, and keeps what is in it from the page', () => {
    const { cardMail } = page();
    // The person's address may be at another domain than their account's.
    assert.match(cardMail({ ...SAM, email: 'Sam@Staff.example' }), /^<img src="\/fav\/staff\.example"><a class="mail" href="mailto:Sam@Staff\.example"/);
    const odd = cardMail({ ...SAM, email: 'o\'neil"<b>?x@acme.example' });
    assert.match(odd, /href="mailto:o&#39;neil%22%3Cb%3E%3Fx@acme\.example"/);
    assert.match(odd, />o&#39;neil&quot;&lt;b&gt;\?x@acme\.example<\/a>/);
    assert.doesNotMatch(odd, /<b>/);
    // Not an address: the domain.
    assert.equal(cardMail({ ...SAM, email: '@acme.example' }), '<img src="/fav/acme.example">acme.example');
  });

  it('copies the address, says so a moment, and says so when the browser refuses', async () => {
    const copied = [];
    const writeText = async (t) => {
      copied.push(t);
    };
    const ok = page({ clipboard: { writeText } });
    const b = button(ok.cardMail({ ...SAM, email: 'sam@acme.example' }));
    await ok.copyMail(b);
    assert.deepEqual(copied, ['sam@acme.example']);
    assert.equal(b.classList.contains('done'), true);
    assert.equal(b.getAttribute('aria-label'), 'Copied');
    assert.equal(b.title, 'Copied');
    ok.timers.forEach((f) => f());
    assert.equal(b.classList.contains('done'), false);
    assert.equal(b.getAttribute('aria-label'), 'Copy the mail address');
    assert.equal(b.title, 'Copy the mail address');

    const deny = async () => {
      throw new Error('denied');
    };
    const refused = page({ clipboard: { writeText: deny } });
    const r = button(refused.cardMail({ ...SAM, email: 'sam@acme.example' }));
    await refused.copyMail(r);
    assert.equal(r.classList.contains('done'), false);
    assert.match(r.getAttribute('aria-label'), /did not let the page write to the clipboard/);
  });

  it('copies on a click in the card, and shows a checkmark once it did', () => {
    assert.match(js, /const copy = e\.target\.closest\('#pcard \[data-copy-mail\]'\);\n {4}if \(copy\) \{\n {6}e\.preventDefault\(\);\n {6}copyMail\(copy\);/);
    assert.ok(css.includes('.spectrum .wf-copy { --wf: url("data:image/svg+xml;base64,'));
    assert.match(css, /\.spectrum \.pcard \.copy-mail\.done \.wf \{ --wf: var\(--s2-icon-checkmark\); \}/);
    assert.match(css, /\.pcard dd \.copy-mail \{ flex: none;/);
  });
});
