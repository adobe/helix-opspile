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
 * A person card's mail address (ui/inbox.js): a thread's cards have a person's full address for
 * staff (`email`, src/profiles.js), the inbox list's only their mail domain. The card shows the
 * address with a copy button, and keeps it when the list draws the card again.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SCRIPTS } from './ui.js';

const js = SCRIPTS['inbox.js'];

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

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// Made-up people and domains.
const KEY = 'teams:T1:u1';
const LIST = { name: 'Cy', domain: 'acme.example', relation: 'customer' };
const THREAD = { ...LIST, email: 'cy@acme.example' };

describe('a person card\'s mail address', () => {
  const state = { profiles: new Map() };
  const { mergeProfiles } = piece('function mergeProfiles(', '\nfunction profileKey', 'mergeProfiles', { state });

  it('stays when the inbox list, which has the domain only, draws the card again', () => {
    mergeProfiles({ [KEY]: THREAD });
    mergeProfiles({ [KEY]: { ...LIST, title: 'CTO' } });
    assert.deepEqual(state.profiles.get(KEY), { ...LIST, title: 'CTO', email: 'cy@acme.example' });
    // Not once the account's mail domain is another.
    mergeProfiles({ [KEY]: { ...LIST, domain: 'other.example' } });
    assert.ok(!state.profiles.get(KEY).email);
  });

  it('is shown with a copy button and its own domain\'s icon, else the domain', () => {
    const { cardHtml } = piece(
      '// ---------------------------------------------------------------- profile cards',
      '// ---------------------------------------------------------------- customer cards',
      'cardHtml',
      {
        state: {
          profiles: new Map(), cache: new Map(), data: { me: { id: 1 } }, me: { id: 1 },
        },
        esc,
        favImg: (d) => (d ? `<img src="/fav/${d}">` : ''),
        avatar: (name) => `<span class="av">${esc(name[0])}</span>`,
        PLATFORM: { teams: 'Teams' },
        Follow: { button: () => '' },
        Person: {},
        cardOrg: () => false,
        SIDE_ICON: '',
      },
    );
    const mail = (p) => (/<dt>Mail<\/dt><dd>(.*?)<\/dd>/.exec(cardHtml(p, {}, null, KEY)) || [])[1];
    const copy = (a) => `<a href="mailto:${a}">${a}</a><button type="button" class="pc-copy" data-copy-mail="${a}" title="Copy the mail address">Copy</button>`;
    assert.equal(mail(THREAD), `<img src="/fav/acme.example">${copy('cy@acme.example')}`);
    // Their person's address, at another domain than the account's: that domain's icon.
    assert.equal(mail({ ...THREAD, email: 'Cy@Parent.example' }), `<img src="/fav/parent.example">${copy('Cy@Parent.example')}`);
    // An account without an address of its own, whose person has one.
    assert.equal(mail({ ...THREAD, domain: null }), `<img src="/fav/acme.example">${copy('cy@acme.example')}`);
    // Without an address, the domain as before; with neither, no mail at all.
    assert.equal(mail(LIST), '<img src="/fav/acme.example">acme.example');
    assert.equal(mail({ ...LIST, domain: null }), undefined);
    assert.match(js, /const mail = e\.target\.closest\('#pcard \[data-copy-mail\]'\);\n {4}if \(mail\) \{\n {6}e\.preventDefault\(\);\n {6}copyMail\(mail\);/);
  });

  it('is copied, and the button says so', async () => {
    const written = [];
    const clipboard = {
      writeText: async (t) => {
        written.push(t);
      },
    };
    const timers = [];
    const { copyMail } = piece('async function copyMail(', '\n/** Picks only', 'copyMail', {
      navigator: { clipboard }, setTimeout: (f) => timers.push(f),
    });
    const button = { dataset: { copyMail: THREAD.email }, textContent: 'Copy', isConnected: true };
    await copyMail(button);
    assert.deepEqual(written, [THREAD.email]);
    assert.equal(button.textContent, 'Copied ✓');
    timers.forEach((f) => f());
    assert.equal(button.textContent, 'Copy');
    clipboard.writeText = async () => {
      throw new Error('denied');
    };
    await copyMail(button);
    assert.equal(button.textContent, 'Could not copy');
  });
});
