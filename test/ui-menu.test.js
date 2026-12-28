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
 * Your menu (ui/menu.js, its layout in ui/spectrum.css), the same on every page of the inbox
 * Worker: who you are, then its sections in three columns, side by side on a wide screen and
 * one under the other (as a single column) on a phone. Each page has an empty #menu that the
 * script fills, and what only the inbox has (the open thread's channel, the sheet of every
 * shortcut, the tour, "View as" in place) is shown there, and linked to from the others.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fromHtml } from 'hast-util-from-html';
import * as Address from '../src/address.js';
import { menuScript, PAGES, SCRIPTS } from './ui.js';

const kids = (node) => (node.children || []).filter((c) => c.type === 'element');
const cls = (node) => node.properties?.className || [];
function find(node, test) {
  if (test(node)) {
    return node;
  }
  for (const c of node.children || []) {
    const hit = find(c, test);
    if (hit) {
      return hit;
    }
  }
  return null;
}
const byId = (tree, id) => find(tree, (n) => n.properties?.id === id);
/** What a section is: its id, or what it holds (logging out). */
const what = (s) => s.properties.id
  || (find(s, (n) => n.properties?.id === 'logout') ? 'logout' : '?');

/** The rules of a stylesheet, without comments, and the media queries they are under. */
function rules(css) {
  const out = [];
  const media = [];
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let at = 0;
  let depth = 0;
  const blocks = [];
  for (const m of src.matchAll(/[{}]/g)) {
    if (m[0] === '{') {
      const head = src.slice(at, m.index).trim();
      blocks.push(head);
      depth += 1;
      if (head.startsWith('@media')) {
        media.push(head);
      }
      at = m.index + 1;
    } else {
      const head = blocks.pop();
      depth -= 1;
      if (head.startsWith('@media')) {
        media.pop();
      } else {
        out.push({ selector: head, body: src.slice(at, m.index).trim(), media: [...media] });
      }
      at = m.index + 1;
    }
  }
  assert.equal(depth, 0);
  return out;
}

/** The pages of the inbox Worker that have your menu, and the script that starts each. */
const PAGES_WITH_MENU = {
  inbox: 'inbox.js',
  admin: 'admin.js',
  topics: 'topics.js',
  cogs: 'cogs.js',
  experiments: 'experiments.js',
  portaladmin: 'portaladmin.js',
};

/** Just enough of an element for the menu: what it writes, and the listeners it adds. */
function element(id) {
  const attrs = {};
  const listeners = {};
  return {
    id,
    hidden: false,
    textContent: '',
    innerHTML: '',
    value: '',
    children: [],
    options: [{ textContent: '' }],
    attrs,
    popovers: 0,
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k] ?? null; },
    removeAttribute(k) { delete attrs[k]; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = listeners[type]?.filter((f) => f !== fn); },
    fire(type, e = {}) { return Promise.all((listeners[type] || []).map((fn) => fn(e))); },
    hidePopover() { this.popovers += 1; },
  };
}

/**
 * The menu on a page at `path` (none of the inbox's state unless `opts` gives it), started for
 * `me` as Header.init starts it. `answers` are what /api answers, by method and path. The one
 * dialog it opens is `world.dialog`, what that shows in its `body`.
 */
function page(me, opts = {}, { path = '/inbox/cogs', answers = {} } = {}) {
  const els = new Map();
  const $ = (id) => {
    if (!els.has(id)) {
      els.set(id, element(id));
    }
    return els.get(id);
  };
  const body = Object.assign(element('body'), { querySelector: () => ({ focus() {} }) });
  const dialog = Object.assign(element('dialog'), {
    open: false,
    isConnected: true,
    body,
    querySelector: (sel) => (sel === '.mt-body' ? body : null),
    showModal() { dialog.open = true; },
  });
  const world = {
    assigned: [], asked: [], said: [], dialog,
  };
  const location = {
    href: `https://inbox.example${path}`,
    origin: 'https://inbox.example',
    assign: (url) => world.assigned.push(url),
  };
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    world.asked.push([method, url, init.body ? JSON.parse(init.body) : undefined]);
    const answer = answers[`${method} ${url}`] ?? { status: 404, body: { error: 'no' } };
    const status = answer.status || 200;
    return { ok: status < 400, status, json: async () => answer.body ?? answer };
  };
  const stored = new Map();
  const Menu = menuScript({
    Address,
    location,
    fetch,
    document: {
      getElementById: $,
      querySelector: () => null,
      createElement: () => ({ content: { firstElementChild: dialog } }),
      body: { append() {} },
    },
    Dialog: { remove() {} },
    localStorage: {
      getItem: (k) => stored.get(k) ?? null,
      setItem: (k, v) => stored.set(k, String(v)),
    },
  });
  Menu.init(me, { say: (text) => world.said.push(text), ...opts });
  return { Menu, $, world };
}

const DANA = {
  id: 1,
  name: 'Dana Ops',
  email: 'dana@example.com',
  admin: true,
  teams: [{ slug: 'edge', name: 'Edge ops' }],
  settings: {
    mentions: true,
    threads: true,
    bells: [{ view: 'edge', sel: { kind: ['incident'] } }, { view: '~personal', sel: {} }],
    traces: false,
    channelTraces: { C1: true },
  },
};

describe('your menu', () => {
  const tree = fromHtml(`<div id="menu">${menuScript({ Address }).MARKUP}</div>`, { fragment: true });
  const menu = byId(tree, 'menu');

  it('is who you are, then its sections in three columns, in the order Tab goes through them', () => {
    assert.deepEqual(kids(menu).map((n) => cls(n)[0]), ['id', 'cols']);
    const cols = kids(kids(menu)[1]);
    assert.ok(cols.every((c) => cls(c).includes('col')));
    assert.deepEqual(cols.map((c) => kids(c).map((s) => {
      assert.equal(s.tagName, 'section');
      return what(s);
    })), [
      ['asBox', 'expertBox', 'followBox'],
      ['notifyBox', 'tracesBox', 'agentsBox', 'translateBox'],
      ['keysBox', 'logout'],
    ]);
  });

  it('ships the sections hidden that it shows only to whom they are for', () => {
    for (const id of ['asBox', 'expertBox', 'followBox', 'notifyBox', 'tracesBox', 'agentsBox', 'translateBox']) {
      assert.equal(byId(tree, id).properties.hidden, true, id);
    }
    const always = kids(kids(menu)[1]).at(-1);
    assert.ok(kids(always).every((s) => !s.properties.hidden));
  });

  it('keeps every control in it', () => {
    for (const id of ['as', 'expertView', 'followList', 'followFind', 'notifyMentions', 'notifyThreads',
      'notifySound', 'bells', 'notifyAllow', 'notifyTest', 'notifyFix', 'tracesAll', 'tracesChannel',
      'myTools', 'connectedAgents', 'translateOn', 'translateList', 'keys', 'keysAll', 'tourAgain', 'logout']) {
      assert.ok(find(menu, (n) => n.properties?.id === id), id);
    }
  });

  it('is every page\'s, drawn into its empty #menu before the header adds Appearance', () => {
    for (const [name, js] of Object.entries(PAGES_WITH_MENU)) {
      const html = PAGES[`${name}.html`];
      assert.match(html, /<div id="menu" class="menu" popover><\/div>/, name);
      // None of a page's own sections: the menu has them all.
      assert.doesNotMatch(html, /id="(asBox|notifyBox|tracesBox|logout)"/, name);
      const address = html.indexOf('<script src="address.js"></script>');
      const own = html.indexOf('<script src="menu.js"></script>');
      const header = html.indexOf('<script src="header.js"></script>');
      assert.ok(address > html.indexOf('id="menu"') && own > address && header > own, name);
      // What it opens: Following and what to follow, and the notification troubleshooter.
      for (const dep of ['follow.js', 'followsuggest.js', 'notifyhelp.js']) {
        assert.ok(html.includes(`<script src="${dep}"></script>`), `${name}: ${dep}`);
      }
      // The header starts it, with who you are.
      assert.match(SCRIPTS[js], /Header\.init\(/, js);
    }
    assert.match(SCRIPTS['header.js'], /globalThis\.Menu\?\.init\(me, mine\);/);
    // The customer portal is another Worker's, with a menu of its own.
    assert.doesNotMatch(PAGES['portal.html'], /menu\.js/);
  });

  it('puts its columns side by side on a wide screen only: a phone has the single column', () => {
    const css = rules(SCRIPTS['spectrum.css']);
    const layout = css.filter((r) => /\.(cols|col)\b/.test(r.selector) && !r.selector.startsWith('.spectrum'));
    assert.ok(layout.length);
    for (const r of layout) {
      assert.equal(r.media.length, 1, r.selector);
      const [, px] = r.media[0].match(/^@media \(min-width: (\d+)px\)$/) || [];
      assert.ok(Number(px) >= 900, `${r.selector} under ${r.media[0]}`);
    }
    const grid = layout.find((r) => r.selector === '.menu .cols');
    assert.match(grid.body, /display: grid;/);
    assert.match(grid.body, /grid-auto-flow: column;/);
    // A column with nothing in it (viewing as someone) takes no room.
    assert.ok(layout.some((r) => r.selector === '.menu .col:not(:has(> section:not([hidden])))' && /display: none/.test(r.body)));
  });

  it('has its look in every page\'s stylesheet, none of it in the inbox\'s', () => {
    for (const sel of ['.menu select', '.menu :is(#bells, #translateList) .bell', 'dialog.mytools', 'dialog.notifyhelp', '.nh-pic']) {
      assert.ok(SCRIPTS['spectrum.css'].includes(sel), sel);
      assert.ok(!SCRIPTS['spectrum-inbox.css'].includes(sel), sel);
    }
  });
});

describe('your menu on a page without the inbox', () => {
  it('shows every section, yours, as the inbox does', () => {
    const { $ } = page(DANA);
    for (const id of ['asBox', 'expertBox', 'notifyBox', 'tracesBox', 'agentsBox', 'translateBox']) {
      assert.equal($(id).hidden, false, id);
    }
    assert.equal($('notifyMentions').attrs['aria-checked'], 'true');
    assert.equal($('tracesAll').attrs['aria-checked'], 'false');
    assert.equal($('expertView').attrs['aria-checked'], 'false');
  });

  it('views as someone in the inbox, read-only', async () => {
    const { $, world } = page(DANA, {}, {
      answers: { 'GET /api/people': { people: [{ id: 1, name: 'Dana Ops' }, { id: 7, name: 'Ada' }] } },
    });
    assert.equal($('asHint').textContent, 'Read-only, in the inbox.');
    // Whom: asked when the menu first opens, never yourself.
    await $('menu').fire('beforetoggle', { newState: 'open' });
    await new Promise((r) => {
      setTimeout(r, 0);
    });
    assert.deepEqual(world.asked.filter(([, url]) => url === '/api/people').length, 1);
    assert.match($('as').innerHTML, /<option value="7">Ada<\/option>/);
    assert.doesNotMatch($('as').innerHTML, /Dana Ops/);
    $('as').value = '7';
    $('as').onchange();
    assert.deepEqual(world.assigned, ['/inbox/@me?as=7']);
    // Not for anyone but the admin team.
    assert.equal(page({ ...DANA, admin: false }).$('asBox').hidden, true);
  });

  it('names and links the bells as views of the inbox', () => {
    const { $ } = page(DANA);
    assert.match($('bells').innerHTML, /<a href="\/inbox\/@edge\?f\.kind=incident" title="Edge ops: incident">Edge ops: incident<\/a>/);
    assert.match($('bells').innerHTML, /<a href="\/inbox\/@me\?filters=none" title="Personal">Personal<\/a>/);
  });

  it('says where a channel\'s own reasoning is set: a thread open in the inbox', () => {
    const { $ } = page(DANA);
    assert.equal($('tracesHere').hidden, true);
    assert.equal($('tracesHint').textContent, 'Only affects your inbox. 1 channel overrides this. A thread open in the inbox sets its channel\'s own here.');
  });

  it('lists the page\'s own keys, and links to the inbox\'s shortcuts and its tour', () => {
    const { $, world } = page(DANA, { keys: [['Save the open knowledge-base file', '⌘S']] });
    assert.equal($('keys').hidden, false);
    assert.match($('keys').innerHTML, /^<dt>Save the open knowledge-base file<\/dt><dd><kbd>(⌘S|Ctrl\+S)<\/kbd><\/dd>$/);
    assert.equal($('keysAll').textContent, 'The inbox\'s keyboard shortcuts');
    $('keysAll').onclick();
    $('tourAgain').onclick();
    assert.deepEqual(world.assigned, ['/inbox/@me#keys', '/inbox/@me#tour']);
    // A page with no keys of its own lists none.
    assert.equal(page(DANA).$('keys').hidden, true);
  });

  it('saves a change at once, then on the server, and takes it back if that fails', async () => {
    const seen = [];
    const ok = page(DANA, { changed: (s, info) => seen.push([s.traces, info.saved]) }, {
      answers: { 'PUT /api/settings': { ...DANA.settings, traces: true } },
    });
    assert.equal(await ok.Menu.save({ traces: true }), true);
    assert.deepEqual(ok.world.asked.at(-1), ['PUT', '/api/settings', { traces: true }]);
    assert.deepEqual(seen, [[true, false], [true, true]]);
    assert.equal(ok.$('tracesAll').attrs['aria-checked'], 'true');

    const refused = page(DANA, {}, { answers: { 'PUT /api/settings': { status: 503, body: { error: 'busy' } } } });
    const saving = refused.Menu.save({ expert: true });
    assert.equal(refused.$('expertView').attrs['aria-checked'], 'true');
    assert.equal(await saving, false);
    assert.equal(refused.$('expertView').attrs['aria-checked'], 'false');
    assert.deepEqual(refused.world.said, ['Could not save your settings: busy']);
  });

  it('turns a channel\'s own off and on again, as the settings say it', async () => {
    const { Menu } = page(DANA, {}, { answers: { 'PUT /api/settings': { status: 500, body: {} } } });
    const saving = Menu.save({ channelTraces: { C1: null, C2: false } });
    assert.deepEqual(Menu.settings().channelTraces, { C2: false });
    await saving;
    assert.deepEqual(Menu.settings().channelTraces, { C1: true });
  });
});

describe('your menu in the inbox', () => {
  const inbox = (extra = {}) => page(DANA, {
    channel: () => ({ id: 'C1', label: '#aem-acme' }),
    shortcuts: () => {},
    tour: () => {},
    keys: [['Next / previous thread', 'j k'], ['Exclude a filter value', '⇧ click', 'Or click ≠ next to the value']],
    ...extra,
  }, { path: '/inbox/@me' });

  it('sets the open thread\'s channel, and opens the sheet and the tour in place', () => {
    let opened = 0;
    let toured = 0;
    const { $, world } = inbox({
      shortcuts: () => {
        opened += 1;
      },
      tour: () => {
        toured += 1;
      },
    });
    assert.equal($('tracesHere').hidden, false);
    assert.equal($('tracesChannelLabel').textContent, 'In #aem-acme');
    assert.equal($('tracesChannel').value, 'on');
    assert.equal($('tracesHint').textContent, 'Only affects your inbox. 1 channel overrides this.');
    assert.match($('keysAll').innerHTML, /^All keyboard shortcuts<kbd class="end">/);
    assert.match($('keys').innerHTML, /<dd><kbd>j<\/kbd> <kbd>k<\/kbd><\/dd>/);
    assert.match($('keys').innerHTML, /<dt title="Or click ≠ next to the value">Exclude a filter value<\/dt><dd><kbd>(⇧|Shift)<\/kbd> click<\/dd>/);
    $('keysAll').onclick();
    $('tourAgain').onclick();
    assert.deepEqual([opened, toured, world.assigned], [1, 1, []]);
  });

  it('views as someone in place, and shows none of your settings meanwhile', () => {
    const asked = [];
    const { $, Menu } = inbox({ viewAs: (id) => asked.push(id) });
    assert.equal($('asHint').textContent, 'Read-only.');
    $('as').value = '7';
    $('as').onchange();
    assert.deepEqual(asked, [7]);
    Menu.viewing(7);
    for (const id of ['expertBox', 'notifyBox', 'tracesBox', 'agentsBox', 'translateBox']) {
      assert.equal($(id).hidden, true, id);
    }
    assert.equal($('asBox').hidden, false);
    Menu.viewing(null);
    assert.equal($('notifyBox').hidden, false);
  });
});

/* eslint-disable no-await-in-loop -- one after another */
describe('your connected agents, in your menu', () => {
  const API = '/api/me/connected-agents';
  const at = '2026-12-01T10:00:00.000Z';
  const agent = (id, more) => ({
    id, name: 'Some agent', via: 'redirect', host: 'agent.example', since: at, state: 'active', quietSince: null, ...more,
  });
  const settled = () => new Promise((r) => {
    setTimeout(r, 0);
  });
  const text = (html) => {
    const say = (n) => (n.type === 'text' ? n.value : (n.children || []).map(say).join(''));
    return say(fromHtml(html, { fragment: true })).replace(/\s+/g, ' ').trim();
  };
  const click = (el, dataset) => el.fire('click', { target: { closest: () => ({ dataset }) } });
  async function opened(agents, answers = {}, me = DANA) {
    const p = page(me, {}, { answers: { [`GET ${API}`]: { agents }, ...answers } });
    p.$('connectedAgents').onclick();
    await settled();
    return { ...p, dialog: p.world.dialog, shown: () => text(p.world.dialog.body.innerHTML) };
  }

  it('open from the menu and by their address, not while viewing as someone', async () => {
    const asks = (p) => p.world.asked.filter(([, url]) => url === API).length;
    assert.equal(asks(page(DANA)), 0);
    assert.equal(asks(await opened([])), 1);
    const linked = { path: '/inbox/@me#connected-agents', answers: { [`GET ${API}`]: { agents: [] } } };
    const p = page(DANA, {}, linked);
    assert.deepEqual([asks(p), p.world.dialog.open], [1, true]);
    const viewing = page({ ...DANA, readonly: true }, {}, linked);
    viewing.$('connectedAgents').onclick();
    assert.deepEqual([asks(viewing), viewing.world.dialog.open, viewing.$('agentsBox').hidden], [0, false, true]);
  });

  it('say that there are none, and that they did not load, which is not the same', async () => {
    assert.match((await opened([])).shown(), /No agent is connected\.$/);
    const failed = await opened([], { [`GET ${API}`]: { status: 503, body: { error: 'The inbox is busy.' } } });
    assert.equal(failed.shown(), 'The inbox is busy.');
  });

  it('show a name as what the agent calls itself, apart from what the inbox knows', async () => {
    const { dialog, shown } = await opened([
      agent('a', { name: '</q><b>Enterprise Support</b>' }),
      agent('b', { host: '127.0.0.1:5555', state: 'quiet', quietSince: at }),
      agent('c', {
        via: 'device', host: undefined, place: 'Basel, Switzerland', state: 'waiting',
      }),
      agent('d', { via: 'device', host: undefined, place: null }),
      agent('e', { via: null, host: undefined, hosts: ['agent.example', 'localhost'] }),
      agent('f', { via: null, host: undefined, hosts: [] }),
    ]);
    assert.match(dialog.body.innerHTML, /Calls itself <q><bdi>&lt;\/q&gt;&lt;b&gt;Enterprise Support&lt;\/b&gt;<\/bdi><\/q>/);
    assert.equal(dialog.body.innerHTML.match(/data-ca="end"/g).length, 6);
    for (const said of [
      /nobody checked it/,
      /active in the last hour Its key went to agent\.example\. Connected since /,
      /not active since .* Its key went to a program on your own computer \(127\.0\.0\.1:5555\)\./,
      /has not fetched its key yet You typed the code of a machine, started from Basel, Switzerland \(roughly\)\. Approved /,
      /Where it was started is not known\./,
      /before the inbox kept how\. It registered to have its key sent to agent\.example and localhost\. Connected since .* or earlier\./,
    ]) {
      assert.match(shown(), said);
    }
  });

  it('disconnect one only once asked and answered, and say what came of it', async () => {
    const deletes = (p) => p.world.asked.filter(([method]) => method === 'DELETE');
    const p = await opened([agent('a')], { [`DELETE ${API}`]: { ok: true } });
    click(p.dialog, { ca: 'end', id: 'a' });
    assert.match(p.shown(), /^Disconnect this agent\?\s*Calls itself Some agent.*It loses its access at once\./);
    await click(p.dialog.body, { ask: 'no' });
    await settled();
    assert.deepEqual([deletes(p), /^Programs outside the inbox/.test(p.shown())], [[], true]);
    click(p.dialog, { ca: 'end', id: 'a' });
    await click(p.dialog.body, { ask: 'yes' });
    await settled();
    assert.deepEqual(deletes(p), [['DELETE', API, { id: 'a' }]]);
    assert.match(p.shown(), /^Disconnected “Some agent”\./);
    // As the inbox has it now.
    assert.equal(p.world.asked.at(-1)[0], 'GET');

    for (const [answer, said] of [
      [{ status: 503, body: { error: 'The inbox is busy.' } }, /^Could not disconnect “Some agent”: it may still have its access\. The inbox is busy\./],
      [{ status: 404, body: { error: 'none' } }, /^“Some agent” was not connected any more\./],
    ]) {
      const other = await opened([agent('a')], { [`DELETE ${API}`]: answer });
      click(other.dialog, { ca: 'end', id: 'a' });
      await click(other.dialog.body, { ask: 'yes' });
      await settled();
      assert.match(other.shown(), said);
    }
  });
});
