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

// What a read of a thread asks for, and what it says when that is nothing
// (src/agent/threadread.js; test/agent-threadread.test.js reads a long one through pi). Made-up
// ids and texts only.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readThread, windowOf } from '../src/agent/threadread.js';

describe('what a read asks for', () => {
  const messages = [
    { id: '1.1', at: '2026-10-21T10:00:00.000Z' },
    { id: '1.2', at: '2026-10-21T10:01:00.000Z' },
    { id: '1.3', at: '2026-10-21T10:02:00.000Z' },
  ];

  it('is from a message or a time on, and before one', () => {
    assert.deepEqual(windowOf(messages, {}), { lo: 0, hi: 3 });
    assert.deepEqual(windowOf(messages, { since: '1.2' }), { lo: 1, hi: 3 });
    assert.deepEqual(windowOf(messages, { since: '2026-10-21T10:01:00Z' }), { lo: 1, hi: 3 });
    assert.deepEqual(windowOf(messages, { since: '2026-10-21T10:00:30+00:00' }), { lo: 1, hi: 3 });
    assert.deepEqual(windowOf(messages, { before: '1.2' }), { lo: 0, hi: 1 });
    assert.deepEqual(windowOf(messages, { since: '1.2', before: '1.3' }), { lo: 1, hi: 2 });
    assert.deepEqual(windowOf(messages, { since: '1.3', before: '1.2' }), { lo: 2, hi: 2 });
    assert.deepEqual(windowOf(messages, { since: '2027-01-01' }), { lo: 3, hi: 3 });
    assert.match(windowOf(messages, { before: '9.9' }).error, /^`before` "9\.9" is neither/);
  });

  it('says so when nothing is there', async () => {
    const entry = { key: 'k', messages: messages.map((m) => ({ ...m, body: 'x', author: { kind: 'person', name: 'Bo' } })) };
    const res = await readThread(entry, { since: '2027-01-01' }, {
      verdicts: async () => new Map(), tool: 'read_any_thread', place: 'a channel', ref: 'k',
    });
    assert.equal(res.text, 'Thread k of a channel, 3 messages; none from 2027-01-01 on. The latest is message 1.3, at 2026-10-21T10:02:00.000Z.');
    assert.deepEqual([res.value.messages, res.value.older, res.value.before], [[], 3, null]);
  });
});

describe('a thread of many short messages', () => {
  const thread = (n) => ({
    key: 'k',
    messages: Array.from({ length: n }, (_, i) => ({
      id: `1.${String(i).padStart(4, '0')}`,
      at: new Date(Date.UTC(2026, 9, 21, 10, i)).toISOString(),
      body: `Short ${i}.`,
      author: { kind: 'person', name: 'Bo', org: 'acme' },
    })),
  });
  const opts = {
    verdicts: async () => new Map(), tool: 'read_any_thread', place: 'a channel', ref: 'k',
  };
  const shownIds = (text) => [...text.matchAll(/, message (1\.\d{4})/g)].map((m) => m[1]);

  it('gives the model a hundred of them, the first and the newest, and a script all', async () => {
    const res = await readThread(thread(150), {}, opts);
    const ids = shownIds(res.text);
    assert.equal(ids.length, 100);
    assert.deepEqual([ids[0], ids[1], ids.at(-1)], ['1.0000', '1.0051', '1.0149']);
    assert.match(res.text, /^Thread k of a channel, 150 messages; shown: the first and messages 52 to 150, the newest; 50 older ones \(messages 2 to 51\) left out: read them with read_any_thread with `thread` k and `before` 1\.0051\./);
    const { value } = res;
    assert.deepEqual([value.messages.length, value.whole, value.before], [150, true, null]);
    // As many as asked for: the newest, and no first.
    const few = await readThread(thread(150), { limit: 3 }, opts);
    assert.deepEqual(shownIds(few.text), ['1.0147', '1.0148', '1.0149']);
    assert.deepEqual(few.value.messages.map((m) => m.id), ['1.0147', '1.0148', '1.0149']);
    assert.deepEqual([few.value.older, few.value.before], [147, '1.0147']);
  });

  it('gives a script the newest two hundred, and where the rest begin', async () => {
    const res = await readThread(thread(250), {}, opts);
    assert.equal(res.value.messages.length, 200);
    assert.deepEqual([res.value.messages[0].id, res.value.older, res.value.before, res.value.whole], ['1.0050', 50, '1.0050', false]);
    const back = await readThread(thread(250), { before: res.value.before }, opts);
    assert.deepEqual([back.value.messages.length, back.value.older, back.value.newer, back.value.since], [50, 0, 200, '1.0050']);
    // A customer's message as the model reads it: who, never more of it than Clef checked.
    assert.deepEqual(back.value.messages[0], {
      id: '1.0000',
      at: '2026-10-21T10:00:00.000Z',
      author: 'Bo',
      kind: 'person',
      staff: false,
      org: 'acme',
      own: false,
      text: 'Short 0.',
      withheld: null,
      released: null,
      edited: null,
      permalink: null,
    });
  });
});
