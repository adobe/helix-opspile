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
import { grounded, otherLanguage, saysNothing } from '../src/grounded.js';

// Made-up messages, names and domains only.
const said = (...bodies) => bodies.map((body) => ({ body }));

describe('a message that says nothing of its own', () => {
  it('is a mention and a caret, thanks, an emoji, a ping or a picture', () => {
    for (const body of ['@Bo Berg ^', '@Lind, Ada ^^^', '+1', ':eyes:', '👍', 'Thanks @Bo Berg!',
      'thank you!', 'bump', '?', 'any update?', 'Hi @Ada Lind :wave:', 'ok', 'done', 'same here',
      'cc @Ada Lind @Bo Berg', '', 'Attachments:\n![screenshot.png](https://files.acme.example/screenshot.png)']) {
      assert.equal(saysNothing(body), true, body);
    }
  });

  it('is not a question, an answer, a link or a file', () => {
    for (const body of ['@Ada Lind can you check the purge?', '@Bo Berg ^ the 404 is back',
      'Thanks, I can see the channel now.', 'https://www.acme.example/products',
      'Attachments:\n[error-log.txt](https://files.acme.example/error-log.txt)',
      'Danke, jetzt klappt es', 'Wednesday 3pm works for us']) {
      assert.equal(saysNothing(body), false, body);
    }
  });
});

describe('a grounded title', () => {
  it('names something the messages say, give or take its ending', () => {
    const access = said(
      'Thanks @Ada Lind, I can see the channel now.',
      'Great to have you here, welcome!',
      '@Bo Berg thanks for the call today, here are the notes on the launch checklist.',
    );
    assert.equal(grounded('Launch checklist notes after call', access), true);
    assert.equal(grounded('Channel visibility confirmed', access), true);
    // What no message says: a guess at a support topic, or the example of the instructions.
    assert.equal(grounded('Webhook retries hit rate limit', access), false);
    assert.equal(grounded('Sidekick login fails after SSO change', access), false);
    assert.equal(grounded('Purging product pages fails', said('the purge failed again on the shop')), true);
    assert.equal(grounded('Login fails after SSO change', said("I can't log in since we moved to SSO")), true);
    // A word of two is compared as it is, a word of three by what it starts.
    assert.equal(grounded('MX site URL change', said('vt mx: https://main--www--acme.aem.page')), true);
    assert.equal(grounded('CDN purge delay', said('the cdn is slow to purge')), true);
  });

  it('may name only the kind of talk, and never nothing at all', () => {
    assert.equal(grounded('Meeting scheduling', said('Sure @Bo Berg, Wednesday 3pm works for us')), true);
    assert.equal(grounded('Rescheduling meeting time', said('can we move it to Friday?')), true);
    assert.equal(grounded('Support request', said('can you look at this?')), false);
    assert.equal(grounded('', said('the purge failed')), false);
  });

  it('is not compared with a thread in another language', () => {
    const german = said('Hallo zusammen, die Vorschau zeigt nach dem Veröffentlichen immer noch die alte'
      + ' Version der Startseite. Könnt ihr bitte schauen, ob das bei euch auch so ist?');
    assert.equal(otherLanguage(german[0].body), true);
    assert.equal(grounded('Preview shows old home page after publishing', german), true);
    const japanese = said('プレビューで古いページが表示されます。公開後も更新されません。');
    assert.equal(otherLanguage(japanese[0].body), true);
    assert.equal(grounded('Preview shows stale page', japanese), true);
    // An alert, a log or code has few little words of any language: English, and compared.
    const alert = ':rotating_light: [PROD] Checkout failed\nEnvironment: PROD\nPath: /orders/preview\nStatus: 422';
    assert.equal(otherLanguage(alert), false);
    assert.equal(grounded('Order preview fetch fails', said(alert)), true);
    assert.equal(grounded('Webhook retries hit rate limit', said(alert)), false);
    // Two words are too few to tell.
    assert.equal(otherLanguage('jetzt ja'), false);
  });
});
