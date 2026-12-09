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
import { SCRIPTS } from './ui.js';

/**
 * An element as far as ui/kbchat.js uses one: what it asks for inside is another, the same one
 * until its HTML is set again; a class or id neither its HTML nor what is inside has is not there.
 */
function element(tag = 'div') {
  const classes = new Set();
  const props = new Map();
  const kids = new Map();
  let html = '';
  const el = {
    tagName: tag.toUpperCase(),
    hidden: false,
    get innerHTML() { return html; },
    set innerHTML(v) {
      html = v;
      kids.clear();
    },
    value: '',
    dataset: {},
    offsetWidth: 400,
    scrollHeight: 0,
    scrollTop: 0,
    clientHeight: 0,
    attrs: {},
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, on) => (on ?? !classes.has(c) ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    style: {
      setProperty: (k, v) => props.set(k, v),
      removeProperty: (k) => props.delete(k),
      getPropertyValue: (k) => props.get(k) ?? '',
    },
    setAttribute: (k, v) => { el.attrs[k] = v; },
    addEventListener: () => {},
    append: () => {},
    focus: () => {},
    contains: () => false,
    setPointerCapture: () => {},
    getBoundingClientRect: () => ({}),
    querySelector: (s) => {
      const named = s.match(/^([.#])([\w-]+)$/);
      if (named && !el.has(`${named[1] === '.' ? 'class' : 'id'}="${named[2]}`)) {
        return null;
      }
      if (!kids.has(s)) {
        kids.set(s, element());
      }
      return kids.get(s);
    },
    querySelectorAll: () => [],
    // Whether its HTML, or that of what is inside, has `text`.
    has: (text) => html.includes(text) || [...kids.values()].some((k) => k.has(text)),
  };
  return el;
}

/**
 * ui/kbchat.js in Node: `KbChat` on a window `width` wide, with `stored` as what the browser
 * kept, and the motion at once (as where motion is reduced).
 */
function load({ width = 1600, stored = null, fetch = () => new Promise(() => {}) } = {}) {
  const main = element('main');
  const made = {};
  const store = new Map(stored ? [['opspile.kbchat', stored]] : []);
  const document = {
    querySelector: (s) => (s === 'main' ? main : null),
    createElement: (tag) => {
      const el = element(tag);
      made[tag] = el;
      return el;
    },
    addEventListener: () => {},
    activeElement: null,
  };
  const matchMedia = (q) => {
    const px = Number((q.match(/min-width: (\d+)px/) || [])[1]);
    return { matches: px ? width >= px : /reduced-motion/.test(q), addEventListener: () => {} };
  };
  const localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  const globals = {
    document,
    matchMedia,
    localStorage,
    getComputedStyle: () => ({ getPropertyValue: () => '0' }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
    fetch,
    // At once: what the tab does after a pull, before the next click.
    setTimeout: (fn) => fn(),
    clearTimeout: () => {},
    globalThis: {},
  };
  // eslint-disable-next-line no-new-func
  const KbChat = new Function(...Object.keys(globals), `${SCRIPTS['kbchat.js']}\nreturn globalThis.KbChat;`)(
    ...Object.values(globals),
  );
  KbChat.show({
    repo: 'kb-team-a', kind: 'team', slug: 'a', name: 'A', write: true,
  });
  const panel = made.aside;
  const tab = made.button;
  return {
    KbChat,
    main,
    panel,
    tab,
    store,
    open: () => !panel.hidden && main.classList.contains('kbchatting') && !main.classList.contains('kbchat-moving'),
  };
}

/** Pulls the tab `dx` px (right is positive), resting a moment before letting go. */
function pull(tab, dx) {
  const at = (x, t) => ({
    button: 0, pointerId: 1, clientX: x, timeStamp: t,
  });
  tab.onpointerdown(at(1000, 0));
  for (let i = 1; i <= 10; i += 1) {
    tab.onpointermove(at(1000 + (dx * i) / 10, i * 10));
  }
  tab.onpointerup(at(1000 + dx, 500));
}

/** An answer of /api/kb/chat: busy (D1 overloaded, src/api.js), or a conversation. */
const answer = (busy) => Promise.resolve({
  ok: !busy,
  json: async () => (busy ? { error: 'The inbox is busy: try again in a moment.', busy: true }
    : { chat: null, messages: [] }),
});
const settle = async (times) => {
  for (let i = 0; i < times; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
};

describe('the knowledge base\'s sidebar (ui/kbchat.js)', () => {
  it('asks for the conversation again while the inbox is busy, and says so meanwhile', async () => {
    let asked = 0;
    const fetch = () => {
      asked += 1;
      return answer(asked <= 2);
    };
    const { panel } = load({ fetch });
    await settle(10);
    assert.equal(asked, 3);
    assert.doesNotMatch(panel.querySelector('.kbc-body').innerHTML, /kbc-err/);
  });

  it('says the inbox is busy once it has asked enough times', async () => {
    let asked = 0;
    const fetch = () => {
      asked += 1;
      return answer(true);
    };
    const { panel } = load({ fetch });
    await settle(20);
    // Once, and five times again.
    assert.equal(asked, 6);
    assert.match(panel.querySelector('.kbc-body').innerHTML, /kbc-err[^>]*>The inbox is busy: try again in a moment\./);
  });

  /**
   * The panel asked for a conversation that waits for the agent, then again (its poll) as the
   * agent answered, scrolled `top` of 1000 px in 300 px by then.
   */
  async function answered(top) {
    const said = {
      id: 'sb_1', role: 'person', state: 'done', body: 'Is that in the knowledge base?', at: '2026-01-01T10:00:00Z',
    };
    const reply = {
      id: 'sb_1:answer', role: 'agent', state: 'done', reply_to: 'sb_1', body: 'It is now.', at: '2026-01-01T10:01:00Z',
    };
    const answers = [[said], [said, reply]];
    const shown = {};
    let asked = 0;
    const fetch = () => {
      const messages = answers[asked];
      asked += 1;
      if (asked === 2) {
        shown.scroller = shown.panel.querySelector('.kbc-scroll');
        shown.box = shown.panel.querySelector('#kbcText');
        Object.assign(shown.scroller, { scrollHeight: 1000, clientHeight: 300, scrollTop: top });
      }
      return Promise.resolve({ ok: true, json: async () => ({ chat: 'kc_1', write: true, messages }) });
    };
    const { panel } = load({ fetch });
    shown.panel = panel;
    await settle(10);
    // Answered, it stops asking.
    assert.equal(asked, 2);
    assert.match(panel.querySelector('.kbc-body').innerHTML, /It is now\./);
    return shown;
  }

  it('stays where the conversation was scrolled to as the agent answers', async () => {
    const { panel, scroller, box } = await answered(100);
    // Drawn in place: the same scroller, where it was, and the same box (its focus, what is typed).
    assert.equal(panel.querySelector('.kbc-scroll'), scroller);
    assert.equal(panel.querySelector('#kbcText'), box);
    assert.equal(scroller.scrollTop, 100);
  });

  it('follows the conversation to its end where it was there', async () => {
    const { scroller } = await answered(700);
    assert.equal(scroller.scrollTop, 1000);
  });

  it('shows by itself where the page is wide enough, unless you closed it there', () => {
    assert.equal(load({ width: 1600 }).open(), true);
    assert.equal(load({ width: 1600, stored: 'closed' }).open(), false);
    // Beside the page, not wide enough: only as you left it.
    assert.equal(load({ width: 1200 }).open(), false);
    assert.equal(load({ width: 1200, stored: 'open' }).open(), true);
    // Over the page: only when you open it.
    assert.equal(load({ width: 1000, stored: 'open' }).open(), false);
  });

  it('settles back open when pulled part of the way in and let go where it stays', () => {
    const { tab, main, open } = load({ width: 1600 });
    assert.equal(open(), true);
    // A quarter of its width in, and let go: it stays open, all of it.
    pull(tab, 100);
    assert.equal(open(), true);
    assert.equal(main.style.getPropertyValue('--kbchat-open'), '');
    assert.equal(tab.attrs['aria-expanded'], 'true');
  });

  it('opens or closes by where a pull lets go, and keeps what you did', () => {
    const {
      tab, open, store,
    } = load({ width: 1600, stored: 'closed' });
    assert.equal(open(), false);
    pull(tab, -300);
    assert.equal(open(), true);
    assert.equal(store.get('opspile.kbchat'), 'open');
    pull(tab, 300);
    assert.equal(open(), false);
    assert.equal(store.get('opspile.kbchat'), 'closed');
    // A click that did not pull opens it again.
    tab.onclick();
    assert.equal(open(), true);
  });
});
