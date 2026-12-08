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
import * as Address from '../src/address.js';
import { SCRIPTS } from './ui.js';

const source = SCRIPTS['inbox.js'];
const start = source.indexOf('function pastedThreadLink(');
const end = source.indexOf('\nlet pastedLinkSequence', start);
assert.ok(start >= 0 && end > start);
// eslint-disable-next-line no-new-func
const pastedThreadLink = new Function('Address', `${source.slice(start, end)}\nreturn pastedThreadLink;`)(Address);
const wireStart = source.indexOf('let pastedLinkSequence = 0;');
const wireEnd = source.indexOf('\n// Slack, Teams and Discord images', wireStart);
assert.ok(wireStart >= 0 && wireEnd > wireStart);

describe('pasted thread links', () => {
  it('takes the thread and optional message from an Opspile inbox URL', () => {
    assert.deepEqual(pastedThreadLink('https://inbox.example/inbox/team/helix/teams/acme/T1:G1:19:c@thread.tacv2:4#m=4'), {
      thread: 'teams:T1:G1:19:c@thread.tacv2:4',
      message: '4',
    });
    assert.deepEqual(pastedThreadLink('https://inbox.example/inbox/me/slack/-/E1:C1:1.2?f.customer=acme'), {
      thread: 'slack:E1:C1:1.2',
      message: null,
    });
    assert.equal(pastedThreadLink('https://inbox.example/inbox/team/helix'), null);
    assert.equal(pastedThreadLink('https://inbox.example/inbox/teams/helix'), null);
    // One from before, as the Worker sends it on.
    assert.deepEqual(pastedThreadLink('https://inbox.example/inbox?team=helix&t=teams%3AT1%3AG1%3AC2%3A4&m=4'), {
      thread: 'teams:T1:G1:C2:4',
      message: '4',
    });
    assert.equal(pastedThreadLink('https://inbox.example/inbox?team=helix'), null);
  });

  it('recognizes the supported Teams and Slack message links', () => {
    assert.deepEqual(pastedThreadLink('https://teams.microsoft.com/l/message/C2/4?parentMessageId=4'), {
      ref: 'https://teams.microsoft.com/l/message/C2/4?parentMessageId=4',
    });
    assert.deepEqual(pastedThreadLink('https://acme.slack.com/archives/C1/p1234567890123456'), {
      ref: 'https://acme.slack.com/archives/C1/p1234567890123456',
    });
  });

  it('ignores unrelated or non-web URLs', () => {
    assert.equal(pastedThreadLink('not a link'), null);
    assert.equal(pastedThreadLink('https://example.com/l/message/C2/4'), null);
    assert.equal(pastedThreadLink('ftp://example.com/l/message/C2/4'), null);
  });

  it('opens a pasted link anywhere except another text field', async () => {
    const listeners = {};
    const q = { value: '', closest: () => null };
    const opened = [];
    const searches = [];
    const requests = [];
    const deps = {
      $: (id) => (id === 'q' ? q : null),
      document: { addEventListener: (name, fn) => { listeners[name] = fn; } },
      pastedThreadLink,
      clearSearch: () => {},
      openThread: (thread) => opened.push(thread),
      openMessage: () => {},
      request: async (method, path, body) => {
        requests.push({ method, path, body });
        return { ok: true, data: { thread: 'slack:E1:C1:1.1' } };
      },
      runSearch: (query) => searches.push(query),
      toast: (message) => assert.fail(message),
    };
    // eslint-disable-next-line no-new-func
    const wire = new Function(...Object.keys(deps), `${source.slice(wireStart, wireEnd)}\nreturn wirePastedLinks;`)(
      ...Object.values(deps),
    );
    wire();
    const paste = (target) => {
      let prevented = false;
      return {
        event: {
          target,
          clipboardData: { getData: () => 'https://acme.slack.com/archives/C1/p1234567890123456' },
          preventDefault: () => { prevented = true; },
        },
        prevented: () => prevented,
      };
    };

    const elsewhere = paste({ closest: () => null });
    await listeners.paste(elsewhere.event);
    assert.equal(elsewhere.prevented(), true);
    assert.deepEqual(opened, ['slack:E1:C1:1.1']);
    assert.equal(requests.length, 1);

    const inSearch = paste(q);
    await listeners.paste(inSearch.event);
    assert.deepEqual(searches, ['https://acme.slack.com/archives/C1/p1234567890123456']);
    assert.equal(requests.length, 2);

    const inComposer = paste({ closest: () => ({}) });
    await listeners.paste(inComposer.event);
    assert.equal(inComposer.prevented(), false);
    assert.equal(requests.length, 2);
  });
});
