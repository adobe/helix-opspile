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
 * Replies being sent, kept in localStorage until they are back from the platform (ui/inbox.js,
 * "replies kept until they arrive"): a reload shows them again, one that was on its way as
 * unsure, one the platform took as waiting; other tabs follow. The page's own code, its block
 * cut out and run in Node with what it needs of the page stubbed. Made-up threads and people.
 */

import assert from 'node:assert/strict';
import {
  afterEach, beforeEach, describe, it,
} from 'node:test';
import { api } from '../src/api.js';
import { seal } from '../src/post.js';
import { d1 } from './d1.js';
import { quiet } from './fakes.js';
import { SCRIPTS } from './ui.js';

const js = SCRIPTS['inbox.js'];
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-10-21T12:00:00Z');

let storage;
let listeners;
let opened;
let timers;

/** What a tab of `state` has of the browser: the store it shares with other tabs, and `window`. */
function tab(state) {
  const tell = (e) => {
    for (const [l, from] of listeners) {
      if (from !== state) {
        l(e);
      }
    }
  };
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => {
      storage.set(k, v);
      tell({ key: k, newValue: v });
    },
    removeItem: (k) => {
      storage.delete(k);
      tell({ key: k, newValue: null });
    },
  };
  const window = { addEventListener: (type, l) => listeners.push([l, state]) };
  return { localStorage, window };
}

/** A page: its state, the store it shares with other tabs, and the block's functions. */
function page(state) {
  const a = js.indexOf('// ---------------------------------------------------------------- replies kept until they arrive');
  const b = js.indexOf('// Leaving the page (a reload', a);
  assert.ok(a >= 0 && b > a);
  const { localStorage, window } = tab(state);
  // eslint-disable-next-line no-new-func
  return new Function('state', 'localStorage', 'window', 'openThread', 'showSending', 'takeBack', 'setTimeout', 'Date', 'STARTED', 'NEW', 'SEND_KEEP_MS', 'SEND_ARRIVE_MS', 'SEND_APP_ARRIVE_MS', `${js.slice(a, b)}
return { keptReply, restoredReply, saveSending, restoreSending };`)(
    state,
    localStorage,
    window,
    (key) => opened.push(key),
    (key) => opened.push(`shown ${key}`),
    (p) => opened.push(`undo ${p.id}`),
    (fn, ms) => timers.push({ fn, ms }),
    { now: () => NOW, parse: Date.parse },
    'started',
    'new',
    DAY,
    60 * 1000,
    3 * 60 * 1000,
  );
}

/**
 * A page's sending, from a reply's bubble to its post ("Sending, as in iMessage" up to new
 * threads), on the real clock: `post` answers its POSTs, which `posts` records.
 */
function sender(state, post, posts = [], more = {}) {
  const a = js.indexOf('// Sending, as in iMessage');
  const b = js.indexOf('// ---------------------------------------------------------------- new threads', a);
  assert.ok(a >= 0 && b > a);
  const globals = {
    state,
    ...tab(state),
    matchMedia: () => ({ matches: true }),
    postWith: (path, payload, files) => {
      posts.push({ path, payload, files });
      return post(path, payload, files);
    },
    openThread: () => {},
    setTimeout: () => {},
    toast: () => {},
    startedShown: () => false,
    started: null,
    STARTED: 'started',
    NEW: 'new',
    mentionKindOf: () => null,
    invitedSaying: () => '',
    remindSaying: () => '',
    missedMention: () => false,
    setCachedDraft: () => {},
    ...more,
  };
  // eslint-disable-next-line no-new-func
  return new Function(...Object.keys(globals), `${js.slice(a, b)}
return {
  sendAsApp, retrySend, restoreSending, sendQueue, takeBack, undoLine, undoOffered,
};`)(...Object.values(globals));
}

const reply = (more = {}) => ({
  thread: 'slack:E1:C1:1.1',
  body: 'On it.',
  mentions: [],
  kinds: {},
  at: new Date(NOW - 5000).toISOString(),
  id: 'pending-1',
  key: 'k-1',
  source: 'slack',
  status: 'sending',
  author: { kind: 'person', name: 'Ada' },
  files: [],
  uploads: [],
  ...more,
});
const fresh = () => ({
  me: { id: 7 }, as: null, sending: [], open: null, cache: new Map(), composers: new Map(),
});

beforeEach(() => {
  storage = new Map();
  listeners = [];
  opened = [];
  timers = [];
});

describe('replies kept until they arrive', () => {
  it('shows a reply that was on its way after a reload, unsure, with its key', () => {
    const before = fresh();
    page(before);
    before.sending.push(reply());
    page(before).saveSending();
    assert.ok(storage.has('opspile.sending.7'));

    const after = fresh();
    page(after).restoreSending();
    assert.equal(after.sending.length, 1);
    const [p] = after.sending;
    assert.equal(p.status, 'unknown');
    assert.equal(p.key, 'k-1');
    assert.equal(p.asked, false);
    assert.match(p.error, /page was left/);
    assert.equal(p.filesLost, undefined);
  });

  it('says when a restored reply is late to come back', () => {
    const before = fresh();
    before.sending.push(reply({ status: 'sent', postedId: '1.9', sentAt: NOW - 20 * 1000 }));
    page(before).saveSending();
    page(fresh()).restoreSending();
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 40 * 1000 + 500);
    timers[0].fn();
    assert.deepEqual(opened, ['shown slack:E1:C1:1.1']);
  });

  it('keeps one the platform took waiting for its message, for a day', () => {
    const sent = reply({ status: 'sent', postedId: '1.9', sentAt: NOW - 1000 });
    const { restoredReply } = page(fresh());
    const p = restoredReply(page(fresh()).keptReply(sent));
    assert.equal(p.status, 'delivered');
    assert.equal(p.postedId, '1.9');
    assert.equal(restoredReply({ ...sent, sentAt: NOW - DAY }), null);
    // One that did not go out stays up to a week, for the person to decide.
    assert.ok(restoredReply(reply({ status: 'failed', at: new Date(NOW - 3 * DAY).toISOString() })));
    assert.equal(restoredReply(reply({ status: 'failed', at: new Date(NOW - 8 * DAY).toISOString() })), null);
  });

  it('keeps no file bytes: one with files that did not go out cannot go again', () => {
    const { keptReply, restoredReply } = page(fresh());
    const o = keptReply(reply({ files: [{ name: 'a.png', type: 'image/png', url: 'blob:x' }], uploads: [{}] }));
    assert.deepEqual(o.files, [{ name: 'a.png', type: 'image/png' }]);
    assert.equal(o.uploads, undefined);
    assert.equal(restoredReply(o).filesLost, true);
    assert.equal(restoredReply({ ...o, status: 'sent', sentAt: NOW }).filesLost, undefined);
  });

  it('keeps no new thread, and nothing while viewing as someone else', () => {
    const s = fresh();
    s.sending.push(reply({ thread: 'started', id: 'pending-2' }), reply({ id: 'pending-3', started: {} }));
    page(s).saveSending();
    assert.equal(storage.size, 0);
    const as = { ...fresh(), as: 9 };
    as.sending.push(reply());
    page(as).saveSending();
    assert.equal(storage.size, 0);
  });

  it('drops a reply from the store once it is gone here, and leaves other tabs\' alone', () => {
    const one = fresh();
    const two = fresh();
    const p1 = page(one);
    const p2 = page(two);
    one.sending.push(reply());
    p1.saveSending();
    two.sending.push(reply({ id: 'pending-9', body: 'Other tab.' }));
    p2.saveSending();
    assert.deepEqual(Object.keys(JSON.parse(storage.get('opspile.sending.7'))).sort(), ['pending-1', 'pending-9']);
    // It arrived here.
    one.sending = [];
    p1.saveSending();
    assert.deepEqual(Object.keys(JSON.parse(storage.get('opspile.sending.7'))), ['pending-9']);
  });

  it('follows another tab: a reply gone there goes here, one that went out there shows so', () => {
    const one = fresh();
    const p1 = page(one);
    one.sending.push(reply({ status: 'failed', error: 'Slack: x' }), reply({ id: 'pending-2', status: 'failed', error: 'Slack: y' }));
    p1.saveSending();
    const two = fresh();
    two.open = 'slack:E1:C1:1.1';
    two.cache.set(two.open, {});
    const p2 = page(two);
    p2.restoreSending();
    assert.equal(two.sending.length, 2);
    // The first tab retried one, which went out, and discarded the other.
    one.sending[0] = {
      ...one.sending[0], status: 'sent', postedId: '1.9', sentAt: NOW,
    };
    one.sending.pop();
    p1.saveSending();
    assert.equal(two.sending.length, 1);
    assert.equal(two.sending[0].status, 'delivered');
    assert.equal(two.sending[0].postedId, '1.9');
    assert.ok(opened.includes('slack:E1:C1:1.1'));
  });
});

/*
 * Undo of a reply just sent is under its bubble, as Retry is under one that failed: not in a
 * toast, for `UNDO_MS`, and once.
 */
describe('Undo under a reply just sent', () => {
  const THREAD = 'slack:E1:C1:1.1';
  const ok = { ok: true, status: 200, data: { ok: true, id: '1.9', text: 'On it.' } };

  it('offers Undo under the bubble, not in a toast, until the time is up', async () => {
    const state = { ...fresh(), deleting: new Map() };
    const toasts = [];
    const taken = [];
    const code = sender(state, async () => ok, [], {
      esc: (x) => x,
      toast: (text, action) => toasts.push({ text, action }),
      request: async (method, path, body) => {
        taken.push(body);
        return { ok: true, status: 200, data: { ok: true, thread: THREAD, id: '1.9' } };
      },
      refusal: () => {},
      pickMentions: () => {},
      inPane: () => false,
    });
    const sent = await code.sendAsApp(THREAD, 'On it.', null, { mentions: [] });
    assert.equal(sent.undo, undefined);
    assert.deepEqual(toasts, []);
    const [p] = state.sending;
    assert.match(code.undoLine(THREAD, '1.9'), new RegExp(`Sent as the bot</span>[\\s\\S]*data-undo-send="${p.id}"[^>]*>Undo<`));
    assert.equal(code.undoLine(THREAD, '1.8'), '');
    // The same id in another thread (another channel's message) is not this reply.
    assert.equal(code.undoLine('slack:E1:C2:1.1', '1.9'), '');

    // Pressed: it is taken back, and offered no more.
    code.undoOffered(p.id);
    code.undoOffered(p.id);
    await new Promise((done) => {
      setImmediate(done);
    });
    assert.deepEqual(taken, [{ thread: THREAD, id: '1.9' }]);
    assert.equal(code.undoLine(THREAD, '1.9'), '');
  });

  it('takes Undo away once the time is up', async () => {
    const later = [];
    const code = sender(fresh(), async () => ok, [], {
      esc: (x) => x,
      setTimeout: (fn, ms) => later.push({ fn, ms }),
    });
    await code.sendAsApp(THREAD, 'On it.', null, { mentions: [] });
    assert.notEqual(code.undoLine(THREAD, '1.9'), '');
    const up = later.find((t) => t.ms === 10000);
    assert.ok(up);
    up.fn();
    assert.equal(code.undoLine(THREAD, '1.9'), '');
  });
});

/*
 * A thread posted from the composer has its Undo under its first message, as a reply has: not in
 * the "Posted in …" toast, unless the pane moved on before the platform answered.
 */
describe('Undo under a new thread just posted', () => {
  const CHANNEL = {
    ref: 'slack:E1:C1', name: '#ops', source: 'slack', org: 'acme', orgName: 'Acme',
  };
  const THREAD = 'slack:E1:C1:1.1';
  const ok = {
    ok: true,
    status: 200,
    data: {
      ok: true, thread: THREAD, id: '1.1', text: 'Hello',
    },
  };

  /** A page posting `Hello` to the composer's channel: its code, state, toasts and deletions. */
  function poster(more = {}) {
    const a = js.indexOf('// Sending, as in iMessage');
    const b = js.indexOf('// ---------------------------------------------------------------- new threads', a);
    const c = js.indexOf('// ---------------------------------------------------------------- editing', b);
    assert.ok(a >= 0 && b > a && c > b);
    const state = {
      ...fresh(),
      me: { id: 7, edit: { slack: true } },
      deleting: new Map(),
      attachments: new Map(),
      compose: { channel: CHANNEL, posting: false },
      data: { threads: [] },
    };
    const toasts = [];
    const deleted = [];
    const box = { value: 'Hello', focus: () => {} };
    const pane = { innerHTML: '', querySelector: () => ({ scrollTop: 0, clientHeight: 0, scrollHeight: 0 }) };
    const globals = {
      state,
      ...tab(state),
      matchMedia: () => ({ matches: false }),
      $: (id) => ({ reply: box, pane, send: {} }[id] || null),
      postWith: async () => ok,
      request: async (method, path, body) => {
        deleted.push(body);
        return { ok: true, status: 200, data: { ok: true, thread: THREAD, id: '1.1' } };
      },
      toast: (text, action) => toasts.push({ text, action }),
      openThread: () => {},
      setTimeout: () => {},
      refusal: () => {},
      mention: { picked: new Map() },
      mentionsIn: () => [],
      mentionKindOf: () => null,
      attachRule: () => ({}),
      attachProblem: () => null,
      closeMentions: () => {},
      invitedSaying: () => '',
      remindSaying: () => '',
      missedMention: () => false,
      syncReading: () => {},
      toUrl: () => {},
      renderThreads: () => {},
      composerFor: () => ({ text: '' }),
      // Undone: the composer again, in the channel.
      postableChannels: async () => [CHANNEL],
      pickMentions: () => {},
      accountFor: (x) => x.source,
      orgIcon: () => null,
      headSource: () => '',
      headWhat: () => '',
      channelTitle: () => '',
      dayLabel: () => 'Today',
      continues: () => false,
      message: () => '',
      growReply: () => {},
      PAPERCLIP: '',
      wireAttach: () => {},
      accountName: () => '',
      authStart: () => '',
      PLATFORM: {},
      PLATFORM_SITE: {},
      favImg: () => '',
      hideSource: () => {},
      flushPlace: () => {},
      TAKING_TURNS: { matches: false },
      requestAnimationFrame: () => 0,
      BACK: '',
      document: { activeElement: null, querySelectorAll: () => [] },
      esc: (x) => x,
      ...more,
    };
    // eslint-disable-next-line no-new-func
    const code = new Function(...Object.keys(globals), `${js.slice(a, b)}${js.slice(b, c)}
return { postNew, undoLine, undoOffered };`)(...Object.values(globals));
    return {
      code, state, toasts, deleted,
    };
  }

  it('offers Undo under its first message, not in the toast', async () => {
    const {
      code, state, toasts, deleted,
    } = poster();
    await code.postNew();
    assert.deepEqual(toasts, []);
    const [p] = state.sending;
    assert.equal(p.thread, THREAD);
    assert.match(code.undoLine(THREAD, '1.1'), new RegExp(`Posted</span>[\\s\\S]*data-undo-send="${p.id}"[^>]*>Undo<`));
    assert.equal(code.undoLine('slack:E1:C2:1.1', '1.1'), '');

    // Pressed: its first message is deleted, once, and the line goes.
    code.undoOffered(p.id);
    code.undoOffered(p.id);
    await new Promise((done) => {
      setImmediate(done);
    });
    assert.deepEqual(deleted, [{ channel: CHANNEL.ref, id: '1.1' }]);
    assert.equal(code.undoLine(THREAD, '1.1'), '');
  });

  it('offers Undo in the toast when the pane moved on before the answer', async () => {
    let answer;
    const { code, state, toasts } = poster({
      postWith: () => new Promise((done) => { answer = done; }),
    });
    const posting = code.postNew();
    state.compose = null;
    answer(ok);
    await posting;
    assert.equal(toasts.length, 1);
    assert.match(toasts[0].text, /^Posted in #ops\./);
    assert.deepEqual(toasts[0].action.map((x) => x.label), ['Undo']);
  });

  it('offers no Undo where the post cannot be deleted', async () => {
    const { code, state } = poster();
    state.me.edit = {};
    await code.postNew();
    assert.equal(code.undoLine(THREAD, '1.1'), '');
  });
});

describe('a reply as the bot that a page left behind', () => {
  const THREAD = 'slack:E1:C1:1.1';
  const ok = { ok: true, status: 200, data: { ok: true, id: '1.9', text: 'On it.' } };

  /** Sends "On it." as the bot and leaves the page while it goes: the post it made. */
  function left(files = []) {
    const posts = [];
    sender(fresh(), () => new Promise(() => {}), posts)
      .sendAsApp(THREAD, 'On it.', null, { mentions: [], files });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, '/api/post/app');
    assert.equal(typeof posts[0].payload.key, 'string');
    return posts[0];
  }

  /** The next page, answering its posts with `answers` in turn: its reply restored, retried. */
  function next(...answers) {
    const state = fresh();
    const posts = [];
    const page2 = sender(state, async () => answers.shift(), posts);
    page2.restoreSending();
    assert.equal(state.sending.length, 1);
    const [p] = state.sending;
    const retry = async () => {
      page2.retrySend(p.id);
      await Promise.all(page2.sendQueue.values());
    };
    return { p, posts, retry };
  }

  it('is retried as the bot, under the key it was sent with', async () => {
    const first = left();
    const { p, posts, retry } = next(ok);
    assert.equal(p.status, 'unknown');
    assert.equal(p.app, true);
    assert.equal(p.key, first.payload.key);
    await retry();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, '/api/post/app');
    assert.equal(posts[0].payload.key, first.payload.key);
    assert.equal(posts[0].payload.thread, THREAD);
    assert.equal(posts[0].payload.text, 'On it.');
    assert.equal(p.status, 'delivered');
    assert.equal(p.postedId, '1.9');
  });

  it('goes under a new key, still as the bot, once only the person can decide', async () => {
    const first = left();
    const unfinished = {
      ok: false, status: 409, data: { error: 'this reply may have gone out: the first try did not finish', unknown: true },
    };
    const { p, posts, retry } = next(unfinished, ok);
    await retry();
    assert.equal(p.status, 'unknown');
    assert.equal(p.asked, true);
    await retry();
    assert.deepEqual(posts.map((x) => x.path), ['/api/post/app', '/api/post/app']);
    assert.equal(posts[0].payload.key, first.payload.key);
    assert.notEqual(posts[1].payload.key, first.payload.key);
    assert.equal(p.status, 'delivered');
  });

  it('cannot go again with files, which stayed with the page it left', async () => {
    const first = left([{ name: 'a.png', type: 'image/png', size: 3 }]);
    assert.deepEqual(first.files.map((f) => f.name), ['a.png']);
    const { p, posts, retry } = next(ok);
    assert.equal(p.filesLost, true);
    assert.deepEqual(p.files, [{ name: 'a.png', type: 'image/png' }]);
    await retry();
    assert.equal(posts.length, 0);
  });

  it('leaves a reply as you to go as you', async () => {
    storage.set('opspile.sending.7', JSON.stringify({ 'pending-1': reply({ at: new Date().toISOString() }) }));
    const { posts, retry } = next(ok);
    await retry();
    assert.equal(posts[0].path, '/api/post');
    assert.equal(posts[0].payload.key, 'k-1');
  });
});

/*
 * Undo (`takeBack`) through the page's code, as docs/models/MessageDelete.tla has it: an answer
 * lost on the way, a page left while it asked, the Worker busy. The text is never lost.
 */
describe('a reply taken back', () => {
  const THREAD = 'slack:E1:C1:1.1';
  const deleted = { ok: true, status: 200, data: { ok: true, thread: THREAD, id: '1.9' } };
  const lost = () => {
    throw new TypeError('Failed to fetch');
  };
  const delivered = () => reply({
    status: 'delivered', postedId: '1.9', sentAt: Date.now(), at: new Date().toISOString(),
  });
  const stored = () => JSON.parse(storage.get('opspile.sending.7') || '{}');

  /**
   * A page whose POSTs to /api/delete `answers` answers in turn (a function is called: one that
   * throws is a fetch without an answer): its code, what it asked, its toasts.
   */
  function undoing(state, answers) {
    const asked = [];
    const toasts = [];
    const code = sender(state, () => {}, [], {
      setTimeout: (fn) => fn(),
      request: async (method, path, body) => {
        asked.push({ method, path, body });
        const a = answers.shift();
        return typeof a === 'function' ? a() : a;
      },
      refusal: (res) => toasts.push(`refused ${res.status}`),
      toast: (text) => toasts.push(text),
      pickMentions: () => {},
      inPane: () => false,
    });
    return { code, asked, toasts };
  }
  const page2 = () => ({ ...fresh(), deleting: new Map() });

  it('asks again when the answer is lost, once for two clicks, and puts the text back', async () => {
    const state = page2();
    const p = delivered();
    state.sending.push(p);
    const { code, asked, toasts } = undoing(state, [lost, deleted]);
    await Promise.all([code.takeBack(p), code.takeBack(p)]);
    assert.equal(asked.length, 2);
    assert.deepEqual(asked.map((x) => x.body), [{ thread: THREAD, id: '1.9' }, { thread: THREAD, id: '1.9' }]);
    assert.equal(state.composers.get(THREAD).text, 'On it.');
    assert.deepEqual(state.sending, []);
    assert.ok(state.deleting.has(`${THREAD}|1.9`));
    assert.deepEqual(toasts, ['Deleted. Its text is back in its thread\'s reply box.']);
    assert.deepEqual(stored(), {});
  });

  it('keeps a reply being taken back, also one already back, and the next page asks again', async () => {
    // Its message came before the Undo: the reply had settled.
    const one = page2();
    const p = delivered();
    undoing(one, [() => new Promise(() => {})]).code.takeBack(p);
    assert.deepEqual(one.sending, [p]);
    assert.equal(stored()['pending-1'].undoing, true);
    // The page is left before the answer: the next one deletes it, and has the text.
    const two = page2();
    const { code, asked, toasts } = undoing(two, [deleted]);
    code.restoreSending();
    await new Promise(setImmediate);
    assert.equal(asked.length, 1);
    assert.equal(two.composers.get(THREAD).text, 'On it.');
    assert.deepEqual(two.sending, []);
    assert.match(toasts[0], /^Deleted/);
    assert.deepEqual(stored(), {});
  });

  it('leaves a reply the platform would not delete sent, and says so', async () => {
    const state = page2();
    const p = delivered();
    state.sending.push(p);
    const { code, toasts } = undoing(state, [{ ok: false, status: 409, data: { error: 'Slack: cant_delete_message' } }]);
    await code.takeBack(p);
    assert.deepEqual(state.sending, [p]);
    assert.equal(p.undoing, undefined);
    assert.equal(stored()['pending-1'].undoing, undefined);
    assert.equal(state.composers.get(THREAD), undefined);
    assert.deepEqual(toasts, ['refused 409']);
  });

  it('asks again while the Worker is busy, and puts the text back unsure when none answers', async () => {
    const state = page2();
    const p = delivered();
    state.sending.push(p);
    const busy = { ok: false, status: 503, data: { error: 'busy' } };
    const { code, asked, toasts } = undoing(state, [busy, lost, lost]);
    await code.takeBack(p);
    assert.equal(asked.length, 3);
    assert.equal(state.composers.get(THREAD).text, 'On it.');
    assert.deepEqual(state.sending, []);
    assert.equal(state.deleting.size, 0);
    assert.match(toasts[0], /^No answer: it may not be deleted\. .*look at the thread before you send it again/);
  });
});

/*
 * The traces docs/models/ReplySend.tla found, run through the page's code and the Worker's real
 * /api/post and /api/post/app, on D1's fake, with Slack answering as each trace has it.
 */
describe('a reply under its key, from the page to Slack and back', () => {
  const THREAD = 'slack:E1:C1:1.1';
  const ADA = {
    id: 7, email: 'ada@staff.example', name: 'Ada', teams: [{ slug: 'helix' }],
  };
  const real = globalThis.fetch;
  // What Slack answers each chat.postMessage, in turn, and whether it took the post.
  let slack;
  let took;
  beforeEach(() => {
    slack = [];
    took = 0;
    globalThis.fetch = async (url) => {
      if (!String(url).endsWith('/chat.postMessage')) {
        throw new Error(`unexpected ${url}`);
      }
      const [answer, taken] = slack.shift() || [{ ok: true, ts: '1.9' }, true];
      took += taken ? 1 : 0;
      return answer instanceof Response ? answer : Response.json(answer);
    };
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  async function worker() {
    const DB = d1({
      teams: [{ slug: 'helix', name: 'Helix' }],
      people: [{
        id: 7, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['helix'],
      }],
    });
    const at = '2026-10-21T10:00:00Z';
    DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      path, root_at, last_at, any_at, messages, updated_at) VALUES (?, 'slack', 'E1', 'C1', '1.1',
      'acme', 'helix', 'p/1.1/', ?, ?, ?, 1, ?)`).run(THREAD, at, at, at, at);
    DB.sqlite.prepare(`INSERT INTO agent_tool_switches (tool, scope, target, enabled, changed_by,
      changed_at) VALUES ('post_message', 'team', 'helix', 1, 'Ada', ?)`).run(at);
    const e = {
      DB,
      STAFF_DOMAINS: 'staff.example',
      SLACK_BOT_TOKEN: 'xoxb-made-up',
      TOKEN_KEY: Buffer.alloc(32, 7).toString('base64url'),
    };
    DB.sqlite.prepare(`INSERT INTO user_tokens (person, platform, user_id, access_token, updated_at)
      VALUES (7, 'slack', 'U1', ?, ?)`).run(await seal(e, 'xoxp-made-up'), at);
    return e;
  }

  /** What `postWith` gives the page, from the Worker's /api; its error page when it throws. */
  const through = (e) => async (path, payload) => {
    const url = new URL(`https://opspile.test${path}`);
    try {
      const res = await quiet(() => api(new Request(url, { method: 'POST', body: JSON.stringify(payload) }), e, url, { viewer: ADA }));
      return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
    } catch {
      return { ok: false, status: 500, data: {} };
    }
  };
  const gate = () => {
    let open;
    const shut = new Promise((r) => {
      open = r;
    });
    return { shut, open };
  };
  const restored = (more) => storage.set('opspile.sending.7', JSON.stringify({
    'pending-1': reply({ at: new Date().toISOString(), ...more }),
  }));

  it('says nobody knows when Slack answers internal_error, and keeps the key', async () => {
    const e = await worker();
    restored();
    const state = fresh();
    const tab1 = sender(state, through(e));
    tab1.restoreSending();
    const [p] = state.sending;
    // Slack failed on its side after it took the post (it says that may happen).
    slack.push([{ ok: false, error: 'internal_error' }, true]);
    tab1.retrySend(p.id);
    await Promise.all(tab1.sendQueue.values());
    assert.equal(p.status, 'unknown', 'not "Not sent"');
    // A retry under its key (the page's Retry, had it said "Not sent") does not post it again.
    const again = await through(e)('/api/post', { thread: THREAD, text: 'On it.', key: 'k-1' });
    assert.equal(again.status, 409);
    assert.equal(took, 1);
  });

  it('says nobody knows when Slack answers with an error page, and keeps the key', async () => {
    const e = await worker();
    slack.push([new Response('<html>bad gateway</html>', { status: 504 }), true]);
    const first = await through(e)('/api/post', { thread: THREAD, text: 'On it.', key: 'k-2' });
    assert.equal(first.data.unknown, true);
    assert.equal((await through(e)('/api/post', { thread: THREAD, text: 'On it.', key: 'k-2' })).status, 409);
    assert.equal(took, 1);
  });

  it('does not post a reply as the bot twice when D1 was busy after Slack took it', async () => {
    const e = await worker();
    const { prepare } = e.DB;
    e.DB.prepare = function busy(sql) {
      if (/INSERT INTO app_posts/.test(sql)) {
        throw new Error('D1 DB is overloaded. Requests queued for too long.');
      }
      return prepare.call(this, sql);
    };
    const tab1 = sender(fresh(), through(e));
    const first = await tab1.sendAsApp(THREAD, 'On it.', null, { mentions: [] });
    assert.equal(first.unsure, true, 'it may have gone out');
    e.DB.prepare = prepare;
    // The person sends the same again, as the toast and the box let them.
    const second = await tab1.sendAsApp(THREAD, 'On it.', null, { mentions: [] });
    assert.equal(second.unsure, true);
    assert.equal(took, 1);
  });

  it('does not post a reply as the bot twice when a second tab retried it as it went', async () => {
    const e = await worker();
    const one = fresh();
    const two = fresh();
    const wait = gate();
    const tab1 = sender(one, through(e));
    const tab2 = sender(two, async (path, payload) => {
      await wait.shut;
      return through(e)(path, payload);
    });
    // Tab 1 sends as the bot; tab 2, opened meanwhile, shows it unsure and Retry is pressed.
    slack.push([{ ok: false, error: 'ratelimited' }, false]);
    const sending = tab1.sendAsApp(THREAD, 'On it.', null, { mentions: [] });
    tab2.restoreSending();
    tab2.retrySend(two.sending[0].id);
    // Slack refused tab 1's; tab 2's then goes, under the same key, and Slack takes it.
    assert.equal((await sending).unsure, false);
    wait.open();
    await Promise.all(tab2.sendQueue.values());
    assert.equal(took, 1);
    // Tab 1 sends the same again.
    await tab1.sendAsApp(THREAD, 'On it.', null, { mentions: [] });
    assert.equal(took, 1);
  });

  it('keeps a reply sent here sent when another tab\'s try of it failed', async () => {
    const e = await worker();
    const one = fresh();
    const two = fresh();
    const start = gate();
    const tried = gate();
    const answered = gate();
    const tab1 = sender(one, async (path, payload) => {
      await start.shut;
      return through(e)(path, payload);
    });
    const tab2 = sender(two, async (path, payload) => {
      const res = await through(e)(path, payload);
      tried.open();
      await answered.shut;
      return res;
    });
    // Tab 1 sends as the bot; tab 2, opened meanwhile, retries it first, and Slack refuses.
    slack.push([{ ok: false, error: 'ratelimited' }, false]);
    const sending = tab1.sendAsApp(THREAD, 'On it.', null, { mentions: [] });
    tab2.restoreSending();
    tab2.retrySend(two.sending[0].id);
    await tried.shut;
    // Tab 1's goes, under the same key, and Slack takes it.
    start.open();
    await sending;
    assert.equal(took, 1);
    assert.equal(one.sending[0].postedId, '1.9');
    // Tab 2 hears that its own try failed, and says so; tab 1 still shows it sent.
    answered.open();
    await Promise.all(tab2.sendQueue.values());
    assert.equal(two.sending[0].status, 'failed');
    assert.equal(one.sending[0].status, 'delivered');
    assert.equal(one.sending[0].postedId, '1.9');
  });
});
