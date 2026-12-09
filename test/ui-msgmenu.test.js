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
 * A message's menu (ui/inbox.js, `openMessageMenu`): the ⋮ at the end of its quick reactions,
 * as in Slack, which copies the message's links: on its platform, and in the inbox. An inbox
 * link (`/inbox/<view>/<platform>/<customer>/<thread>#m=…`, src/address.js) opens the thread at
 * the message, marked for a moment (markFound, `linked`), also in the installed app (src/pwa.js,
 * ui/app.js's Launch).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as Address from '../src/address.js';
import { MANIFEST } from '../src/pwa.js';
import { SCRIPTS } from './ui.js';

const js = SCRIPTS['inbox.js'];
const css = SCRIPTS['spectrum-inbox.css'];

/** A piece of the page's script, from the line starting with `from` up to `to`, run in Node. */
function piece(from, to, expose, globals = {}, source = js) {
  const a = source.indexOf(from);
  const b = source.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `${from} … ${to} not found`);
  // eslint-disable-next-line no-new-func
  return new Function(...Object.keys(globals), `${source.slice(a, b)}\nreturn { ${expose} };`)(
    ...Object.values(globals),
  );
}

const PLATFORM = {
  slack: 'Slack', teams: 'Teams', discord: 'Discord', portal: 'Portal',
};

/**
 * messageHref and messageActions, in the view `team` (none: Personal), at `search`; `mine` are
 * the messages you may change, `deleting` those being deleted, `deleted` gets what is deleted.
 */
function links({
  team = 'ops', search = '', mine = [], deleting = [], deleted = [],
} = {}) {
  return piece('/**\n * The inbox\'s address of message `m`', '/** The ⋮ the menu is open from', 'messageHref, messageActions', {
    state: { team, open: 'slack:T1:C1:100.1', deleting: new Map(deleting.map((id) => [id, {}])) },
    personal: () => !team,
    location: { origin: 'https://inbox.example', pathname: '/inbox/@ops', search },
    Address,
    // The open thread's customer, as the inbox knows it.
    orgOfThread: (key) => (key === 'slack:T1:C1:100.1' ? 'acme' : null),
    PLATFORM,
    canEdit: (m) => mine.includes(m.id),
    deleteOwn: (id) => deleted.push(id),
  });
}

describe('a message\'s links', () => {
  const slack = {
    thread: 'slack:T1:C1:100.1', id: '100.2', source: 'slack', permalink: 'https://acme.slack.com/archives/C1/p1002',
  };

  it('copies the message on its platform first, where it has a permalink, then in the inbox', () => {
    const { messageActions } = links();
    assert.deepEqual(messageActions(slack).map((a) => a.label), ['Copy Slack URL', 'Copy Opspile URL']);
    assert.equal(messageActions(slack)[0].url, slack.permalink);
    const teams = { ...slack, source: 'teams', permalink: 'https://teams.microsoft.com/l/message/1' };
    assert.deepEqual(messageActions(teams).map((a) => a.label), ['Copy Teams URL', 'Copy Opspile URL']);
    const discord = { ...slack, source: 'discord', permalink: 'https://discord.com/channels/1/2/3' };
    assert.equal(messageActions(discord)[0].label, 'Copy Discord URL');
    // Without one, the inbox's only.
    assert.deepEqual(messageActions({ ...slack, permalink: null }).map((a) => a.label), ['Copy Opspile URL']);
  });

  it('deletes your own message from it, once: not while it is being deleted', () => {
    const deleted = [];
    const acts = links({ mine: ['100.2'], deleted }).messageActions(slack);
    assert.deepEqual(acts.map((a) => a.label), ['Copy Slack URL', 'Copy Opspile URL', 'Delete message']);
    acts[2].run();
    assert.deepEqual(deleted, [`${slack.thread}|100.2`]);
    const going = links({ mine: ['100.2'], deleting: [`${slack.thread}|100.2`] });
    assert.equal(going.messageActions(slack).length, 2);
    assert.equal(links().messageActions(slack).length, 2);
  });

  it('links the inbox to the message\'s thread at the message, in the view on screen, and no more', () => {
    // The view's filters, a search and whom one views as are the sender's: not in the link.
    const { messageHref } = links({ search: '?f.customer=acme&q=deploy&as=7' });
    // The view, the thread's platform, its customer and the rest of its key; the message.
    assert.equal(messageHref(slack), 'https://inbox.example/inbox/@ops/slack/acme/T1:C1:100.1#m=100.2');
    // From Personal, the recipient's Personal.
    assert.equal(links({ team: null }).messageHref(slack), 'https://inbox.example/inbox/@me/slack/acme/T1:C1:100.1#m=100.2');
    // As the inbox reads it again.
    const read = Address.readInbox(messageHref(slack));
    assert.deepEqual([read.team, read.thread, read.hash.get('m'), [...read.query]], ['ops', slack.thread, slack.id, []]);
  });

  it('names the message\'s own thread, a member of a group, which the Worker always reads', () => {
    const member = { ...slack, thread: 'slack:T1:C1:200.1', id: '200.5' };
    // Of the open entry's customer.
    assert.equal(links().messageHref(member), 'https://inbox.example/inbox/@ops/slack/acme/T1:C1:200.1#m=200.5');
    assert.equal(Address.readInbox(links().messageHref(member)).thread, 'slack:T1:C1:200.1');
    // The Worker reads the asked thread's messages also where a group has too many to read.
    assert.match(SCRIPTS['inbox.js'], /if \(state\.jump\?\.key === key\) state\.jump\.key = entryKey;/);
  });
});

/** A menu's item: a button with its text, focus and classes. */
function item(doc, i) {
  const classes = new Set();
  return {
    dataset: { i: String(i) },
    textContent: `item ${i}`,
    classList: { add: (c) => classes.add(c), has: (c) => classes.has(c) },
    focus() { doc.focus(this); },
  };
}

/** closeMessageMenu, copyAction and messageMenuKey, on a menu open with two links. */
function menu({ copy = async () => {} } = {}) {
  const doc = {
    activeElement: null,
    focus(el) { this.activeElement = el; },
  };
  const items = [item(doc, 0), item(doc, 1)];
  const button = {
    attrs: { 'aria-expanded': 'true' },
    setAttribute(k, v) { this.attrs[k] = v; },
    focus() { doc.focus(this); },
  };
  const said = { textContent: '' };
  const el = {
    hidden: false,
    querySelectorAll: () => items,
    querySelector: (sel) => items[Number(/data-i="(\d+)"/.exec(sel)?.[1])] || null,
  };
  const msgMenu = {
    el,
    id: 'slack:T1:C1:100.1|100.2',
    acts: [{ label: 'Copy Slack URL', url: 'https://slack.example/p1' }, { label: 'Copy Opspile URL', url: 'https://inbox.example/inbox?t=a&m=b' }],
    timer: 0,
  };
  const timers = [];
  const toasts = [];
  const copied = [];
  const fns = piece('/** The ⋮ the menu is open from', '/** Opens the menu of the message', 'closeMessageMenu, copyAction, messageMenuKey', {
    msgMenu,
    focusMessage: () => {},
    $: (id) => (id === 'pane' ? { querySelector: () => button } : { 'msg-said': said }[id]),
    CSS: { escape: (s) => s },
    document: doc,
    navigator: {
      clipboard: {
        writeText: async (s) => {
          copied.push(s);
          await copy(s);
        },
      },
    },
    toast: (s) => toasts.push(s),
    setTimeout: (fn) => timers.push(fn),
    clearTimeout: () => {},
  });
  return {
    ...fns, doc, items, button, said, el, msgMenu, timers, toasts, copied,
  };
}

const key = (k, more = {}) => {
  const e = { key: k, ...more, prevented: false };
  e.preventDefault = () => {
    e.prevented = true;
  };
  e.stopPropagation = () => {};
  return e;
};

describe('a message\'s menu', () => {
  it('copies the link, says so in the item and to a screen reader, then goes, back to its ⋮', async () => {
    const m = menu();
    await m.copyAction(1);
    assert.deepEqual(m.copied, ['https://inbox.example/inbox?t=a&m=b']);
    assert.equal(m.items[1].textContent, 'Copied ✓');
    assert.ok(m.items[1].classList.has('done'));
    assert.equal(m.said.textContent, 'Copied the Opspile URL.');
    // Still open for a moment, then closed, the focus on the ⋮ again.
    assert.equal(m.el.hidden, false);
    m.timers.at(-1)();
    assert.equal(m.el.hidden, true);
    assert.equal(m.msgMenu.id, null);
    assert.equal(m.button.attrs['aria-expanded'], 'false');
    assert.equal(m.doc.activeElement, m.button);
  });

  it('says where the browser would not let it copy', async () => {
    const m = menu({
      copy: async () => {
        throw new Error('denied');
      },
    });
    await m.copyAction(0);
    assert.equal(m.el.hidden, true);
    assert.equal(m.items[0].textContent, 'item 0');
    assert.match(m.toasts[0], /Could not copy the link/);
  });

  it('moves with the arrows, Home and End, and closes with Esc or Tab, back to its ⋮', () => {
    const m = menu();
    m.items[0].focus();
    m.messageMenuKey(key('ArrowDown'));
    assert.equal(m.doc.activeElement, m.items[1]);
    m.messageMenuKey(key('ArrowDown'));
    assert.equal(m.doc.activeElement, m.items[0]);
    m.messageMenuKey(key('ArrowUp'));
    assert.equal(m.doc.activeElement, m.items[1]);
    m.messageMenuKey(key('Home'));
    assert.equal(m.doc.activeElement, m.items[0]);
    m.messageMenuKey(key('End'));
    assert.equal(m.doc.activeElement, m.items[1]);
    // Enter is the item's own (a button's click).
    const enter = key('Enter');
    m.messageMenuKey(enter);
    assert.equal(enter.prevented, false);
    const escape = key('Escape');
    m.messageMenuKey(escape);
    assert.ok(escape.prevented);
    assert.equal(m.el.hidden, true);
    assert.equal(m.doc.activeElement, m.button);
    const n = menu();
    n.items[0].focus();
    n.messageMenuKey(key('Tab'));
    assert.equal(n.el.hidden, true);
    assert.equal(n.doc.activeElement, n.button);
  });

  it('is a menu of menu items under a ⋮ that says it opens one, and m opens it from the message', () => {
    assert.match(js, /el\.setAttribute\('role', 'menu'\);/);
    assert.match(js, /<button type="button" role="menuitem" tabindex="-1" data-i="\$\{i\}">/);
    assert.match(js, /<button class="acts" data-acts="1" aria-haspopup="menu" aria-expanded="false" title="More actions \(m\)" aria-label="More actions">/);
    assert.match(js, /button\.setAttribute\('aria-expanded', 'true'\);/);
    assert.match(js, /if \(\(e\.key === 'm' && !e\.shiftKey\) \|\| e\.key === 'ContextMenu' \|\| \(e\.key === 'F10' && e\.shiftKey\)\)/);
    assert.match(js, /\['Message menu', 'm'\]/);
    // The bar stays while it is open: its ⋮ says so (aria-expanded), which keeps it shown.
    assert.match(css, /\.msg \.quick:has\(\[aria-expanded="true"\]\)/);
  });

  it('looks as the other floating menus do, its items as theirs', () => {
    assert.match(js, /el\.className = 'linkpick msgacts s2-float';/);
    assert.match(css, /\.spectrum :is\(\.mentions li, \.chans li, \.qnames li, \.expertlist button, \.linkpick a, \.linkpick button\) \{/);
    assert.match(css, /\.linkpick button \{ display: flex;[^}]*border: 0; background: none;/);
  });
});

/** markFound and remark, on fake messages, at time `now()`. */
function marks() {
  let t = 1000;
  const timers = [];
  const node = (id) => {
    const classes = new Set();
    const props = new Map();
    return {
      dataset: { id },
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
      },
      classes,
      props,
      querySelector: () => ({
        style: { setProperty: (k, v) => props.set(k, v), removeProperty: (k) => props.delete(k) },
      }),
    };
  };
  const fns = piece('/**\n * The message marked for a moment', '/**\n * Keeps message `id`', 'markFound, remark', {
    performance: { now: () => t },
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    clearTimeout: () => {},
    CSS: { escape: (s) => s },
  });
  return {
    ...fns,
    node,
    timers,
    tick: (ms) => {
      t += ms;
    },
  };
}

describe('a link to a message', () => {
  it('opens the thread the address names, at its message (`m`), from the start', () => {
    assert.match(js, /open: here\.thread,\s+msg: here\.hash\.get\('m'\),\s+top: here\.hash\.get\('at'\),/);
    assert.match(js, /if \(initial\.open && \(initial\.msg \|\| initial\.top\)\) \{\s+state\.jump = \{\s+key: initial\.open, id: initial\.msg, at: initial\.top, linked: Boolean\(initial\.msg\), keep: true,/);
    // Back and Forward open a thread where it was read, in their entry; a notification's or the
    // app's launch at its message.
    assert.match(js, /openThread\(open, \{ push: false \}\);/);
    assert.match(js, /showPlace\(open, \{ m: msg, at: top \}\);/);
    assert.match(js, /if \(key && msg\) openMessage\(key, msg, \{ linked: true \}\);/);
    // Once the thread is drawn: scrolled to, marked, kept in view while it settles; or said gone.
    assert.match(js, /if \(found && !again\) markFound\(found, \{ linked: jump\.linked \}\);/);
    assert.match(js, /holdAt\(scroller, held\.dataset\.id\);/);
    assert.match(js, /if \(jump\?\.linked && jump\.id && !found && !live\) toast\(/);
    // Drawn twice as the page opens, in either order: both at the message. The live one keeps
    // the jump for the one that opens it, and a live one drawn after it keeps its place.
    assert.match(js, /if \(!live\) state\.jump = null;/);
    assert.match(js, /const late = live && !switching && drawn && drawn !== prevScroller \? drawn : null;/);
    assert.match(js, /if \(late\) scroller\.scrollTop = lateTop;/);
  });

  it('marks the message for a moment, longer than a search\'s, and again where it is drawn anew', () => {
    const m = marks();
    const a = m.node('t|1');
    m.markFound(a, { linked: true });
    assert.ok(a.classes.has('linked'));
    assert.equal(m.timers.at(-1).ms, 3200);
    // Drawn again (a live update) a second later: marked, its fade a second in already.
    m.tick(1000);
    const b = m.node('t|1');
    const root = { querySelector: () => b };
    m.remark(root);
    assert.ok(b.classes.has('linked'));
    assert.equal(b.props.get('animation-delay'), '-1000ms');
    // Then unmarked, both.
    m.timers.at(-1).fn();
    assert.ok(!a.classes.has('linked') && !b.classes.has('linked'));
    m.tick(5000);
    const c = m.node('t|1');
    m.remark({ querySelector: () => c });
    assert.ok(!c.classes.has('linked'));
    // A search's: `found`, as before.
    const d = m.node('t|2');
    m.markFound(d);
    assert.ok(d.classes.has('found') && !d.classes.has('linked'));
    assert.equal(m.timers.at(-1).ms, 2400);
  });

  it('fades the mark out, and with less motion shows it still, then not', () => {
    assert.match(css, /\.msg\.linked \.bubble \{ animation: linked var\(--spectrum-animation-duration-6000\) [^;]+ both; \}/);
    assert.match(css, /@keyframes linked \{\s*from, 40% \{ box-shadow: 0 0 0 var\(--spectrum-border-width-400\) var\(--spectrum-notice-visual-color\)/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.msg\.linked \.bubble \{ animation: none; box-shadow: [^}]+\}/);
  });
});

describe('where the thread is read, in the address', () => {
  const KEY = 'slack:E1:C1:1.0';
  /**
   * A thread of messages 100 px apart (`ids`, their `data-id`), scrolled to `scrollTop` in a view
   * of 300 px, and the place pieces of the page over it.
   */
  function thread(ids, scrollTop = 0) {
    const pane = { __key: KEY };
    const scroller = {
      scrollTop,
      clientHeight: 300,
      offsetTop: 0,
      parentElement: pane,
      __held: null,
      getBoundingClientRect: () => ({ top: 0, bottom: 300 }),
    };
    const msgs = ids.map((id, i) => ({
      dataset: { id },
      offsetTop: i * 100,
      getClientRects: () => [{}],
      getBoundingClientRect: () => ({
        top: i * 100 - scroller.scrollTop, bottom: (i + 1) * 100 - scroller.scrollTop,
      }),
    }));
    scroller.scrollHeight = ids.length * 100;
    const attr = (sel, op) => new RegExp(`\\[data-id\\${op}="([^"]*)"\\]`).exec(sel)?.[1];
    scroller.querySelectorAll = () => msgs;
    scroller.querySelector = (sel) => {
      const exact = attr(sel, '');
      const end = attr(sel, '$');
      if (exact !== undefined) {
        return msgs.find((m) => m.dataset.id === exact) || null;
      }
      if (end !== undefined) {
        return msgs.find((m) => m.dataset.id.endsWith(end)) || null;
      }
      return msgs[0] || null;
    };
    const settled = [];
    const marked = [];
    const held = [];
    const state = { open: KEY, compose: null, jump: null };
    const fns = piece('// ---------------------------------------------------------------- where the thread is read', '/** Opens a result at the message that matched. */', 'threadPlace, ownId, messageEl, topMessage, notePlace, placeHash, placeOpened, placeSoon, flushPlace, cancelPlace', {
      state,
      $: () => pane,
      CSS: { escape: (x) => x },
      getComputedStyle: () => ({ paddingTop: '0' }),
      nearBottom: (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 80,
      messageTop: (sc, el) => Math.max(0, el.offsetTop - sc.offsetTop - 80),
      scrollToMessage: (sc, el) => Object.assign(sc, { scrollTop: Math.max(0, el.offsetTop - 80) }),
      settleUrl: () => settled.push({ ...fns.threadPlace }),
      mark: { id: null, until: 0 },
      markFound: (el, o) => marked.push([el.dataset.id, o?.linked || false]),
      holdAt: (sc, id) => held.push(id),
      toast: () => {},
      REDUCED_MOTION: { matches: true },
    });
    return {
      ...fns, scroller, msgs, state, settled, marked, held,
    };
  }
  const IDS = ['1.0', '1.1', '1.2', '1.3', '1.4', '1.5', '1.6', '1.7', '1.8', '1.9'].map((id) => `${KEY}|${id}`);

  it('names a message by its own id, found in any member of the entry', () => {
    const t = thread([...IDS.slice(0, 3), 'slack:E1:C1:0.9|2.5']);
    assert.equal(t.ownId('slack:E1:C1:0.9|2.5'), '2.5');
    assert.equal(t.ownId('2.5'), '2.5');
    assert.equal(t.messageEl(t.scroller, '2.5'), t.msgs[3]);
    assert.equal(t.messageEl(t.scroller, `${KEY}|1.1`), t.msgs[1]);
    // Of another thread by its key: that thread's own only.
    assert.equal(t.messageEl(t.scroller, 'slack:E1:C2:7.0|2.5'), null);
  });

  it('keeps the message at the top of the view, none at the thread\'s end', () => {
    const t = thread(IDS, 420);
    t.notePlace(t.scroller);
    assert.deepEqual(t.settled.at(-1), { key: KEY, m: null, at: '1.5' });
    // Opened there again, it is where it was.
    const again = thread(IDS);
    again.state.jump = { key: KEY, at: '1.5', keep: true };
    again.placeOpened(again.scroller, KEY, null);
    assert.equal(again.scroller.scrollTop, 420);
    assert.equal(again.topMessage(again.scroller).dataset.id, `${KEY}|1.5`);
    assert.deepEqual(again.held, [`${KEY}|1.5`]);
    assert.deepEqual(again.marked, []);
    // At the end: nothing to keep, where a thread opens anyway.
    t.scroller.scrollTop = 700;
    t.notePlace(t.scroller);
    assert.equal(t.settled.at(-1).at, null);
  });

  it('keeps the message in focus while it is in view, and the address says each once', () => {
    const t = thread(IDS, 420);
    Object.assign(t.threadPlace, { key: KEY, m: '1.6' });
    t.notePlace(t.scroller);
    assert.deepEqual(t.placeHash(), { m: '1.6', at: '1.5' });
    // At the top itself: `m` alone says it.
    t.threadPlace.m = '1.5';
    assert.deepEqual(t.placeHash(), { m: '1.5', at: null });
    // Scrolled away from it: no message in focus.
    t.scroller.scrollTop = 0;
    t.notePlace(t.scroller);
    assert.deepEqual([t.threadPlace.m, t.threadPlace.at], [null, '1.0']);
    // Another thread open: none of this one's.
    t.state.open = 'slack:E1:C1:2.0';
    assert.equal(t.placeHash(), null);
  });

  it('opens at the top it was at, the message in focus marked, and notes nothing until then', () => {
    const t = thread(IDS);
    t.state.jump = {
      key: KEY, id: '1.6', at: '1.4', linked: true, keep: true,
    };
    // A live draw first: the jump is kept for the one that opens it.
    t.placeOpened(t.scroller, KEY, null, { live: true });
    assert.ok(t.state.jump);
    t.notePlace(t.scroller);
    assert.deepEqual(t.settled, []);
    t.placeOpened(t.scroller, KEY, null);
    assert.equal(t.state.jump, null);
    assert.equal(t.scroller.scrollTop, 320);
    assert.deepEqual(t.marked.at(-1), [`${KEY}|1.6`, true]);
    // Held once, where both draws put it.
    assert.deepEqual(t.held, [`${KEY}|1.4`]);
  });

  it('notes where a thread opened, at its first message too, which fires no scroll event', () => {
    // docs/models/ThreadPlace.tla, Settled (ThreadPlaceBrokenOpened.cfg): opened from the list at
    // its first unread message, the first of the thread, its address said nothing of where.
    const t = thread(IDS);
    t.placeOpened(t.scroller, KEY, t.msgs[0]);
    assert.equal(t.scroller.scrollTop, 0);
    t.flushPlace();
    assert.deepEqual(t.settled, [{ key: KEY, m: null, at: '1.0' }]);
  });

  it('notes a place still to be noted when the thread is left, and none once Back changed the entry', () => {
    // ThreadPlace.tla, LeftKept (ThreadPlaceBrokenFlush.cfg): scrolled, then another thread opened
    // before the timer: the entry left says where its thread was left.
    const t = thread(IDS, 420);
    t.placeSoon(t.scroller);
    t.flushPlace();
    assert.deepEqual(t.settled, [{ key: KEY, m: null, at: '1.5' }]);
    // Nothing left to note: a second flush notes nothing.
    t.flushPlace();
    assert.equal(t.settled.length, 1);
    // Back or Forward: the entry on screen is another; what was still to be noted is dropped.
    t.scroller.scrollTop = 0;
    t.placeSoon(t.scroller);
    t.cancelPlace();
    t.flushPlace();
    assert.equal(t.settled.length, 1);
  });

  it('is kept by openThread and the page: a superseded call draws nothing, a late live one keeps its place', () => {
    const open = js.slice(js.indexOf('async function openThread('), js.indexOf('\n}\n', js.indexOf('async function openThread(')));
    // Leaving a thread notes its place into the entry left first.
    assert.match(open, /if \(switching\) flushPlace\(\);\n {2}const opening = switching \? \+\+openings : openings;/);
    // ThreadPlace.tla, OpensAsked (ThreadPlaceBrokenSeq.cfg): a call begun before the latest one
    // that opened a thread (Back before it was fetched) draws nothing.
    assert.equal(open.match(/state\.open !== key \|\| superseded\(\)/g).length, 2);
    // OpensAsked (ThreadPlaceBrokenLate.cfg): a live call keeps a scroller drawn since it began
    // where that draw put it, and restores its own `keepTop` only to the scroller it measured.
    assert.match(open, /const late = live && !switching && drawn && drawn !== prevScroller \? drawn : null;/);
    assert.match(open, /else if \(live && !switching && prevScroller && scroller === prevScroller\) \{/);
    assert.match(open, /if \(!following\) scroller\.scrollTop = keepTop;/);
    // Back and Forward drop what was still to be noted; leaving the page notes it.
    assert.match(js, /window\.addEventListener\('popstate', async \(e\) => \{\n(?: {4}\/\/[^\n]*\n)*\s*cancelPlace\(\);/);
    assert.match(js, /window\.addEventListener\('pagehide', flushPlace\);/);
    // The focus moving notes the place once it stops, as scrolling does: Safari refuses more than
    // 100 replaceState in 10 s, and ↑ held repeats some 30 times a second.
    const focus = js.slice(js.indexOf('function focusMessage('), js.indexOf('\n}\n', js.indexOf('function focusMessage(')));
    assert.match(focus, /if \(scroller\) placeSoon\(scroller\);/);
    assert.doesNotMatch(focus, /settleUrl/);
  });
});

describe('links in the installed app', () => {
  it('captures the inbox\'s links, in the window that is open', () => {
    assert.equal(MANIFEST.handle_links, 'preferred');
    assert.deepEqual(MANIFEST.launch_handler, { client_mode: ['focus-existing', 'auto'] });
  });

  it('gives a page the links it can show in place, loads the others, and not the page\'s own', () => {
    const src = SCRIPTS['app.js'];
    const a = src.indexOf('window.Launch = ');
    const b = src.indexOf('\n})();', a) + '\n})();'.length;
    let consumer = null;
    const went = [];
    const window = {
      launchQueue: {
        setConsumer: (fn) => {
          consumer = fn;
        },
      },
    };
    const location = { href: 'https://inbox.example/inbox/@me/-/-/a#m=1', assign: (u) => went.push(u) };
    // eslint-disable-next-line no-new-func
    const Launch = new Function('window', 'location', `${src.slice(a, b)}\nreturn window.Launch;`)(window, location);
    // The launch that loaded the page: shown already.
    consumer({ targetURL: 'https://inbox.example/inbox/@me/-/-/a#m=1' });
    assert.deepEqual(went, []);
    // A page that takes none: loaded.
    consumer({ targetURL: 'https://inbox.example/inbox/admin/teams' });
    assert.deepEqual(went, ['https://inbox.example/inbox/admin/teams']);
    // The inbox takes its own.
    const taken = [];
    Launch.take = (u) => {
      taken.push(u);
      return u.includes('/inbox/@me/');
    };
    consumer({ targetURL: 'https://inbox.example/inbox/@me/-/-/b#m=2' });
    consumer({ targetURL: 'https://inbox.example/inbox/admin/customers' });
    assert.deepEqual(taken, ['https://inbox.example/inbox/@me/-/-/b#m=2', 'https://inbox.example/inbox/admin/customers']);
    assert.deepEqual(went, ['https://inbox.example/inbox/admin/teams', 'https://inbox.example/inbox/admin/customers']);
    // The inbox takes the inbox's addresses only (its path), as a notification's click.
    assert.match(js, /if \(u\.origin !== location\.origin \|\| !Address\.isInbox\(u\.pathname\)\) return false;\s*openFromNote\(u\.href\);/);
  });
});
