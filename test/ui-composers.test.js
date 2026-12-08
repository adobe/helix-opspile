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
 * What was typed in a reply box and not sent, kept in localStorage (ui/inbox.js, "reply boxes
 * kept"): a reload puts it back, a box that holds the draft unchanged or is emptied leaves the
 * store, and tabs write only the boxes they changed. The page's own code, its blocks cut out and
 * run in Node with what they need of the page stubbed. Made-up threads and people.
 */

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { SCRIPTS } from './ui.js';

const js = SCRIPTS['inbox.js'];
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-10-21T12:00:00Z');
const NAME = 'opspile.composers.7';

let storage;
let clock;

/** The source of the function `name` of the page. */
function fn(name) {
  const a = js.indexOf(`function ${name}(`);
  const b = js.indexOf('\n}\n', a);
  assert.ok(a >= 0 && b > a, name);
  return js.slice(a, b + 2);
}

/** A tab of person 7 (or `as` someone): its state, its timers, and the block's functions. */
function page({ as = null } = {}) {
  const a = js.indexOf('// ---------------------------------------------------------------- reply boxes kept');
  const b = js.indexOf('const appKeys = new Map();', a);
  const c = js.indexOf('class Composers extends Map');
  const d = js.indexOf('const state = {', c);
  assert.ok(a >= 0 && b > a && c >= 0 && d > c);
  const timers = [];
  const listeners = {};
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, v),
    removeItem: (k) => storage.delete(k),
  };
  const window = {
    addEventListener: (type, l) => {
      listeners[type] = l;
    },
  };
  const mention = { picked: new Map(), names: new Set() };
  // eslint-disable-next-line no-new-func
  const api = new Function('localStorage', 'window', 'document', 'setTimeout', 'clearTimeout', 'Date', 'mention', 'as', `${js.slice(c, d)}
const state = { me: { id: 7 }, as, composers: new Composers() };
${fn('boxState')}
${fn('pickMentions')}
${js.slice(a, b)}
return { state, saveComposers, restoreComposers };`)(
    localStorage,
    window,
    { hidden: true },
    (f, ms) => {
      timers.push({ f, ms });
      return timers.length;
    },
    () => {},
    { now: () => clock },
    mention,
    as,
  );
  const flush = () => {
    while (timers.length) {
      timers.shift().f();
    }
  };
  return {
    ...api, mention, listeners, flush,
  };
}

const stored = () => JSON.parse(storage.get(NAME) || '{}');

describe('reply boxes kept', () => {
  beforeEach(() => {
    storage = new Map();
    clock = NOW;
  });

  it('keeps what was typed, and a new page puts it back with its mentions', () => {
    const p = page();
    p.mention.picked.set('t1', new Map([['Ada Example', { id: 'u1', name: 'Ada Example' }], ['Gone', { id: 'u2', name: 'Gone' }]]));
    p.state.composers.set('t1', { text: 'Hi @Ada Example, here is', from: '', base: null });
    assert.equal(storage.has(NAME), false, 'written a moment later');
    p.flush();
    assert.deepEqual(stored().t1.mentions, [{ id: 'u1', name: 'Ada Example' }]);

    const q = page();
    q.restoreComposers();
    assert.deepEqual(q.state.composers.get('t1'), { text: 'Hi @Ada Example, here is', from: '', base: null });
    assert.deepEqual([...q.mention.picked.get('t1').keys()], ['Ada Example']);
  });

  it('keeps text changed in place, and writes it when the page goes', () => {
    const p = page();
    p.state.composers.set('t1', { text: 'a', from: '', base: null });
    p.flush();
    p.state.composers.get('t1').text = 'ab';
    p.state.composers.set('t1', p.state.composers.get('t1'));
    p.listeners.pagehide();
    assert.equal(stored().t1.text, 'ab');
  });

  it('keeps a draft only once it was changed, and forgets an emptied box', () => {
    const p = page();
    p.state.composers.set('t1', { text: 'The draft', from: 'The draft', base: 'v1' });
    p.flush();
    assert.equal(storage.has(NAME), false, 'the draft unchanged is the draft');
    p.state.composers.set('t1', { text: 'The draft, edited', from: 'The draft', base: 'v1' });
    p.flush();
    assert.equal(stored().t1.base, 'v1');
    p.state.composers.set('t1', { text: '', from: '', base: null });
    p.flush();
    assert.equal(storage.has(NAME), false);
  });

  it('leaves the boxes of other tabs alone', () => {
    const a = page();
    const b = page();
    a.state.composers.set('t1', { text: 'one', from: '', base: null });
    a.flush();
    b.state.composers.set('t2', { text: 'two', from: '', base: null });
    b.flush();
    assert.deepEqual(Object.keys(stored()).sort(), ['t1', 't2']);
    b.state.composers.delete('t2');
    b.flush();
    assert.deepEqual(Object.keys(stored()), ['t1']);
  });

  it('drops what is a week old', () => {
    const p = page();
    p.state.composers.set('t1', { text: 'old', from: '', base: null });
    p.flush();
    clock = NOW + 8 * DAY;
    const q = page();
    q.restoreComposers();
    assert.equal(q.state.composers.has('t1'), false);
    q.state.composers.set('t2', { text: 'new', from: '', base: null });
    q.flush();
    assert.deepEqual(Object.keys(stored()), ['t2']);
  });

  it('keeps nothing while viewing as someone else, nor the new thread’s composer', () => {
    const p = page({ as: 'someone' });
    p.state.composers.set('t1', { text: 'theirs', from: '', base: null });
    p.flush();
    const q = page();
    q.state.composers.set('new', { text: 'a new thread', from: '', base: null });
    q.state.composers.set('started', { text: 'its reply', from: '', base: null });
    q.flush();
    assert.equal(storage.has(NAME), false);
  });
});
