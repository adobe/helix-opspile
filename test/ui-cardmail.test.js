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

  it('is shown with a copy button, else the domain', () => {
    assert.match(js, /if \(p\.email\) rows\.push\(\['Mail', `\$\{ico\(p\.domain\)\}<a href="mailto:\$\{esc\(p\.email\)\}">\$\{esc\(p\.email\)\}<\/a><button type="button" class="pc-copy" data-copy-mail="\$\{esc\(p\.email\)\}"/);
    assert.match(js, /else if \(p\.domain\) rows\.push\(\['Mail', `\$\{ico\(p\.domain\)\}\$\{esc\(p\.domain\)\}`\]\);/);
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
