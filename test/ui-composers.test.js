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
 * kept"; docs/models/ComposerKeep.tla): a reload puts it back, a box that holds the draft
 * unchanged or is emptied leaves the store, tabs write only the boxes they changed and follow
 * each other's, and a root's box goes to its group. The page's own code, its blocks cut out and
 * run in Node with what they need of the page stubbed; the traces of the model's Broken
 * configurations, driven against it. Made-up threads and people.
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
let tabs;

/** The source of the function `name` of the page. */
function fn(name) {
  const a = js.indexOf(`function ${name}(`);
  const b = js.indexOf('\n}\n', a);
  assert.ok(a >= 0 && b > a, name);
  return js.slice(a, b + 2);
}

/**
 * A tab of person 7 (or `as` someone): its state, its timers, and the block's functions. The
 * store is shared; a write sends the other tabs a `storage` event, which `deliver` hands them
 * (as the browser does, a moment later).
 */
function page({ as = null } = {}) {
  const a = js.indexOf('// ---------------------------------------------------------------- reply boxes kept');
  const b = js.indexOf('const appKeys = new Map();', a);
  const c = js.indexOf('class Composers extends Map');
  const d = js.indexOf('const state = {', c);
  assert.ok(a >= 0 && b > a && c >= 0 && d > c);
  const timers = [];
  const listeners = {};
  const events = [];
  const tab = { events };
  const tell = (key, newValue) => {
    for (const t of tabs) {
      if (t !== tab) {
        t.events.push({ key, newValue });
      }
    }
  };
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => {
      storage.set(k, v);
      tell(k, v);
    },
    removeItem: (k) => {
      storage.delete(k);
      tell(k, null);
    },
  };
  const window = {
    addEventListener: (name, l) => {
      listeners[name] = l;
    },
  };
  const mention = { picked: new Map(), names: new Set() };
  const reply = { value: '' };
  // eslint-disable-next-line no-new-func
  const api = new Function('localStorage', 'window', 'document', 'setTimeout', 'clearTimeout', 'Date', 'mention', 'as', '$', 'growReply', 'renderDraftBar', `${js.slice(c, d)}
const state = { me: { id: 7 }, as, composers: new Composers(), cache: new Map(), open: null };
${fn('boxState')}
${fn('pickMentions')}
${js.slice(a, b)}
return { state, saveComposers, restoreComposers, moveComposer, adoptMemberComposers, emptyComposer };`)(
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
    (id) => (id === 'reply' ? reply : null),
    () => {},
    () => {},
  );
  const flush = () => {
    while (timers.length) {
      timers.shift().f();
    }
  };
  const deliver = () => {
    while (events.length) {
      listeners.storage(events.shift());
    }
  };
  Object.assign(tab, {
    ...api, mention, listeners, flush, deliver, reply, timers,
  });
  tabs.push(tab);
  return tab;
}

/** Tab `t` goes (pagehide), and is no tab anymore. */
function leave(t) {
  t.listeners.pagehide();
  tabs = tabs.filter((x) => x !== t);
}

/** Tab `t` opens thread `key`, as `composerFor` does: an empty box where there is none. */
function open(t, key, data = {}) {
  const { state, reply } = t;
  state.open = key;
  state.cache.set(key, { data });
  t.adoptMemberComposers(key, data);
  if (!state.composers.has(key)) {
    state.composers.set(key, { text: '', from: '', base: null });
  }
  reply.value = state.composers.get(key).text;
}

/** The person writes `text` in tab `t`'s open box. */
function type(t, text) {
  const c = t.state.composers.get(t.state.open);
  c.text = text;
  t.state.composers.set(t.state.open, c);
}

const stored = () => JSON.parse(storage.get(NAME) || '{}');
const textOf = (t, key) => t.state.composers.get(key)?.text;

describe('reply boxes kept', () => {
  beforeEach(() => {
    storage = new Map();
    clock = NOW;
    tabs = [];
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

  // ComposerKeepBrokenSeen: a tab opened before the text was saved, which opens the thread
  // later, made an empty box, and its save took the other tab's text away.
  it('does not lose another tab’s text to a tab that opens the thread later', () => {
    const a = page();
    open(a, 'm');
    type(a, 'Hi, the fix is out');
    const b = page();
    b.restoreComposers();
    a.flush();
    leave(a);
    open(b, 'm');
    b.flush();
    assert.equal(stored().m.text, 'Hi, the fix is out');
    b.deliver();
    assert.equal(textOf(b, 'm'), 'Hi, the fix is out');
  });

  // ComposerKeepBrokenFollow: a reply sent in one tab stayed in the box of a tab that had it
  // from the store, ready to be sent again.
  it('empties the box of another tab once the reply was sent in one', () => {
    const a = page();
    open(a, 'm');
    type(a, 'Hi, the fix is out');
    a.flush();
    const b = page();
    b.restoreComposers();
    open(b, 'm');
    assert.equal(b.reply.value, 'Hi, the fix is out');
    a.emptyComposer('m');
    assert.equal(storage.has(NAME), false, 'saved at once, not a moment later');
    b.deliver();
    assert.equal(textOf(b, 'm'), '');
    assert.equal(b.reply.value, '');
  });

  it('follows only a box it did not change since, and its own text stays', () => {
    const a = page();
    const b = page();
    open(a, 'm');
    open(b, 'm');
    a.flush();
    b.flush();
    type(b, 'mine');
    b.flush();
    a.deliver();
    assert.equal(textOf(a, 'm'), 'mine');
    type(a, 'mine, and more');
    type(b, 'mine, changed here');
    a.flush();
    b.deliver();
    assert.equal(textOf(b, 'm'), 'mine, changed here', 'not saved yet: the tab keeps it');
    b.flush();
    a.deliver();
    assert.equal(textOf(a, 'm'), 'mine, changed here', 'written last: the other tab follows');
  });

  // ComposerKeepBrokenReread: an event read after the page had read a newer store took the
  // box back to the older text.
  it('follows the store as it is, not the value of an older event', () => {
    const a = page();
    const b = page();
    open(a, 'g');
    type(a, 'first');
    a.flush();
    type(a, 'first, second');
    a.flush();
    b.restoreComposers();
    assert.equal(b.events.length, 2, 'both writes are on their way');
    b.listeners.storage(b.events.shift());
    assert.equal(textOf(b, 'g'), 'first, second', 'the first event is older than what it read');
    b.deliver();
    assert.equal(textOf(b, 'g'), 'first, second');
  });

  // ComposerKeepBrokenMembers: text kept under a root that was folded into a group since was
  // not in the group's box, so it was nowhere to be seen.
  it('gives the group what was typed in its root, from a page before', () => {
    const a = page();
    open(a, 'm');
    type(a, 'about the root');
    leave(a);
    const b = page();
    b.restoreComposers();
    open(b, 'g', { members: [{ thread: 'g' }, { thread: 'm' }] });
    assert.equal(b.reply.value, 'about the root');
    assert.deepEqual(Object.keys(stored()), ['g']);
  });

  it('gives the group text that another tab typed in its root', () => {
    const a = page();
    const b = page();
    open(b, 'g', { members: [{ thread: 'g' }, { thread: 'm' }] });
    b.flush();
    open(a, 'm');
    type(a, 'typed in the root');
    a.flush();
    b.deliver();
    assert.equal(textOf(b, 'g'), 'typed in the root');
    assert.equal(textOf(b, 'm'), undefined);
    assert.deepEqual(Object.keys(stored()), ['g']);
  });

  // ComposerKeepBrokenMoves: a root's box that went to its group in memory only, where the
  // group's own box won, lost what was typed in the root.
  it('puts the root’s text with the group’s when both have some', () => {
    const a = page();
    open(a, 'g');
    type(a, 'in the group');
    a.flush();
    open(a, 'm');
    type(a, 'in the root');
    a.moveComposer('m', 'g');
    assert.equal(textOf(a, 'g'), 'in the group\n\nin the root');
    assert.deepEqual(stored(), { g: { ...stored().g, text: 'in the group\n\nin the root' } });
  });

  // ComposerKeepBrokenSendSaves: a reply sent from a root whose box another tab moved to the
  // group before the send was saved came back in the group's box.
  it('does not bring a sent reply back through another tab’s move', () => {
    const a = page();
    open(a, 'm');
    type(a, 'the reply');
    a.flush();
    const b = page();
    b.restoreComposers();
    open(b, 'm');
    b.emptyComposer('m');
    a.moveComposer('m', 'g');
    b.moveComposer('m', 'g');
    a.deliver();
    b.deliver();
    assert.equal(storage.has(NAME), false);
    assert.equal(textOf(a, 'g') || '', '');
    assert.equal(textOf(b, 'g') || '', '');
  });
});
