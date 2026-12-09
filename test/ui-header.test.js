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
import vm from 'node:vm';
import * as Address from '../src/address.js';
import { SCRIPTS } from './ui.js';

const ORIGIN = 'https://pile.example';

/**
 * ui/header.js on a page at `path`, with a browser tab's sessionStorage and history, and the
 * browser's localStorage (`local`).
 */
function tab(path, storage = new Map(), local = new Map(), preset = {}, counts = []) {
  const location = new URL(path, ORIGIN);
  const element = () => ({
    dataset: {},
    hidden: true,
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    matches: () => false,
  });
  const go = (url) => {
    const u = new URL(url, location.href);
    location.href = u.href;
  };
  location.assign = go;
  const listeners = {};
  // The <header>'s own listeners (its clicks), by type.
  const header = { ...element(), on: {} };
  header.addEventListener = (type, fn) => {
    header.on[type] = fn;
  };
  const elements = new Map();
  const root = { dataset: {} };
  const metas = [
    { dataset: {}, media: '(prefers-color-scheme: dark)' },
    { dataset: {}, media: '(prefers-color-scheme: light)' },
  ];
  const byId = (id) => {
    if (id in preset) {
      return preset[id];
    }
    if (!elements.has(id)) {
      elements.set(id, element());
    }
    return elements.get(id);
  };
  const context = {
    window: {},
    location,
    URL,
    URLSearchParams,
    Address,
    history: { pushState: (s, t, url) => go(url), replaceState: (s, t, url) => go(url) },
    sessionStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    localStorage: {
      getItem: (k) => (local.has(k) ? local.get(k) : null),
      setItem: (k, v) => local.set(k, String(v)),
      removeItem: (k) => local.delete(k),
    },
    matchMedia: () => ({ matches: false }),
    addEventListener: (type, fn) => { listeners[type] = fn; },
    document: {
      createElement: (tag) => ({ tag, innerHTML: '', addEventListener() {} }),
      documentElement: root,
      getElementById: byId,
      querySelector: (sel) => (sel === 'header' ? header : element()),
      querySelectorAll: (sel) => {
        if (sel.startsWith('meta')) {
          return metas;
        }
        return sel.includes('.count') ? counts : [];
      },
    },
  };
  vm.runInNewContext(SCRIPTS['header.js'], context);
  return {
    Header: context.window.Header,
    history: context.history,
    storage,
    location,
    byId,
    root,
    metas,
    listeners,
    local,
    header,
  };
}

/**
 * A click on Inbox in the header, on its number (`count`) or on its name; says whether the
 * page took it (the browser follows the link otherwise).
 */
function clickInbox(t, { count = true, asks = false } = {}) {
  const a = {
    dataset: { page: 'inbox' },
    target: '',
    hasAttribute: () => false,
    getAttribute: () => '/inbox/@edge',
    closest: () => null,
  };
  const badge = { hidden: false, classList: { contains: (c) => asks && c === 'asks' } };
  let prevented = false;
  t.header.on.click({
    button: 0,
    target: {
      closest: (sel) => ({ 'a[data-page]': a, '.count:not(.total)': count ? badge : null }[sel] ?? null),
    },
    preventDefault: () => { prevented = true; },
  });
  return prevented;
}

describe('the header', () => {
  it('draws the page in the color scheme picked in this browser, the system\'s by default', () => {
    const system = tab('/inbox');
    assert.equal(system.Header.scheme(), 'system');
    assert.equal(system.root.dataset.scheme, undefined);
    assert.deepEqual(system.metas.map((m) => m.media), ['(prefers-color-scheme: dark)', '(prefers-color-scheme: light)']);

    const dark = tab('/inbox', new Map(), new Map([['opspile.scheme', 'dark']]));
    assert.equal(dark.Header.scheme(), 'dark');
    assert.equal(dark.root.dataset.scheme, 'dark');
    assert.deepEqual(dark.metas.map((m) => m.media), ['all', 'not all']);

    // Another tab goes back to the system's.
    dark.local.delete('opspile.scheme');
    dark.listeners.storage({ key: 'opspile.scheme' });
    assert.equal(dark.root.dataset.scheme, undefined);
    assert.deepEqual(dark.metas.map((m) => m.media), ['(prefers-color-scheme: dark)', '(prefers-color-scheme: light)']);

    const odd = tab('/inbox', new Map(), new Map([['opspile.scheme', 'sepia']]));
    assert.equal(odd.Header.scheme(), 'system');
  });

  it('puts Appearance in your menu before the keyboard, in its column where the menu has columns', () => {
    /** A menu of sections (`keys`: the keyboard's), each noting what is put before it. */
    const menu = (names) => {
      const placed = [];
      const sections = names.map((name) => ({
        name,
        querySelector: (sel) => (sel === '.keys' && name === 'keys' ? {} : null),
        before: (box) => placed.push({ before: name, box }),
      }));
      return {
        placed,
        querySelectorAll: (sel) => (sel === 'section' ? sections : []),
        append: (box) => placed.push({ before: null, box }),
        addEventListener() {},
      };
    };
    // The inbox's: its sections in columns, which `section` finds as it finds them on the menu.
    const inbox = menu(['asBox', 'expertBox', 'followBox', 'notifyBox', 'tracesBox', 'keys', 'logout']);
    tab('/inbox', new Map(), new Map(), { menu: inbox, schemes: null });
    assert.equal(inbox.placed.length, 1);
    assert.equal(inbox.placed[0].before, 'keys');
    assert.match(inbox.placed[0].box.innerHTML, /^<h4 id="schemesLabel">Appearance<\/h4><div id="schemes" role="radiogroup"/);
    assert.deepEqual([...inbox.placed[0].box.innerHTML.matchAll(/data-scheme="(\w+)"/g)].map((m) => m[1]), ['system', 'light', 'dark']);
    // A page with no keyboard section: before logging out; one with no section at all: at its end.
    const admin = menu(['logout']);
    tab('/inbox/admin/teams', new Map(), new Map(), { menu: admin, schemes: null });
    assert.deepEqual(admin.placed.map((p) => p.before), ['logout']);
    const bare = menu([]);
    tab('/inbox/cogs', new Map(), new Map(), { menu: bare, schemes: null });
    assert.deepEqual(bare.placed.map((p) => p.before), [null]);
  });

  it('knows which page an address is, on this origin only', () => {
    const { Header } = tab('/inbox/@me');
    assert.equal(Header.pageOf('/inbox'), 'inbox');
    assert.equal(Header.pageOf('/inbox/@me?f.customer=acme'), 'inbox');
    assert.equal(Header.pageOf('/inbox/@t/slack/acme/E1:C1:1.2#m=1.3'), 'inbox');
    assert.equal(Header.pageOf('/inbox/admin/teams/t/kb/a.md'), 'teams');
    assert.equal(Header.pageOf('/inbox/admin/teams'), 'teams');
    assert.equal(Header.pageOf('/inbox/admin/customers/o/manage'), 'orgs');
    assert.equal(Header.pageOf('/inbox/admin/customers/_review/duplicates/a/b'), 'orgs');
    assert.equal(Header.pageOf('/inbox/cogs?range=7d'), 'cogs');
    assert.equal(Header.pageOf('/inbox/topics/topic:x?team=helix'), 'topics');
    assert.equal(Header.pageOf('/inbox/portal/orgs/c0123456789ab'), 'portal');
    assert.equal(Header.pageOf('/inbox/portal'), 'portal');
    // The addresses from before, which the Worker sends on: where they go.
    assert.equal(Header.pageOf('/inbox?team=t'), 'inbox');
    assert.equal(Header.pageOf('/inbox/kb?repo=kb-org-acme'), 'orgs');
    assert.equal(Header.pageOf('/inbox/admin?tab=teams&team=t&view=kb&path=a.md'), 'teams');
    assert.equal(Header.pageOf('/inbox/admin'), 'teams');
    assert.equal(Header.pageOf('/inbox/admin?tab=orgs&org=o'), 'orgs');
    assert.equal(Header.pageOf('/inbox/portal?view=org&id=c0123456789ab'), 'portal');
    assert.equal(Header.pageOf('/inbox/admin?tab=nope'), 'teams');
    // The requests are threads of the admin team's inbox: no page of their own.
    assert.equal(Header.pageOf('/inbox/admin?tab=requests'), 'inbox');
    assert.equal(Header.pageOf('/inbox/team'), null);
    assert.equal(Header.pageOf('/inbox/highlight.js'), null);
    assert.equal(Header.pageOf('https://elsewhere.example/inbox/@me'), null);
    assert.equal(Header.pageOf('/api/me'), null);
  });

  it('opens every page as it was left in the tab', () => {
    const { Header, history, storage } = tab('/inbox/@t?f.type=conversation');
    assert.equal(Header.href('inbox'), '/inbox/@t?f.type=conversation');
    // Changing the address (filters, the open thread, where it is read) keeps it.
    history.replaceState(null, '', '/inbox/@t/slack/acme/E1:C1:1.2?f.type=conversation#at=1.5');
    assert.equal(Header.href('inbox'), '/inbox/@t/slack/acme/E1:C1:1.2?f.type=conversation#at=1.5');
    history.replaceState(null, '', '/inbox/@t/slack/acme/E1:C1:1.2?f.type=conversation');
    // Off to Teams, a team picked there, then Customers.
    const admin = tab('/inbox/admin/teams', storage);
    admin.history.replaceState(null, '', '/inbox/admin/teams/edge');
    admin.history.pushState(null, '', '/inbox/admin/customers/acme');
    assert.equal(admin.Header.href('inbox'), '/inbox/@t/slack/acme/E1:C1:1.2?f.type=conversation');
    assert.equal(admin.Header.href('teams'), '/inbox/admin/teams/edge');
    assert.equal(admin.Header.href('orgs'), '/inbox/admin/customers/acme');
    // Never opened: where it starts.
    assert.equal(admin.Header.href('cogs'), '/inbox/cogs');
    // A section of a team's page, and the file open there, too.
    admin.history.pushState(null, '', '/inbox/admin/teams/edge/kb/a.md');
    assert.equal(admin.Header.href('teams'), '/inbox/admin/teams/edge/kb/a.md');
    // Back in the inbox, as it was.
    assert.equal(tab('/inbox/topics', storage).Header.href('inbox'), '/inbox/@t/slack/acme/E1:C1:1.2?f.type=conversation');
  });

  it('asks the page where a page opens that was not opened yet', () => {
    const { Header } = tab('/inbox/@t');
    Header.init({ admin: true }, { count: false, fallback: { orgs: () => '/inbox/admin/customers/acme' } });
    assert.equal(Header.href('orgs'), '/inbox/admin/customers/acme');
    Header.remember('/inbox/admin/customers/r');
    assert.equal(Header.href('orgs'), '/inbox/admin/customers/r');
  });

  it('opens a page where the page on screen sends it, before where it was left', () => {
    const { Header } = tab('/inbox/@t');
    let customer = 'acme';
    Header.init({ admin: true }, {
      count: false,
      prefer: { orgs: () => (customer ? `/inbox/admin/customers/${customer}` : null) },
    });
    Header.remember('/inbox/admin/customers/r');
    assert.equal(Header.href('orgs'), '/inbox/admin/customers/acme');
    customer = null;
    assert.equal(Header.href('orgs'), '/inbox/admin/customers/r');
  });

  it('shows Stats to whom /api/me gives it, a plain member too, after the other pages', () => {
    const nav = (me) => {
      const { Header, byId } = tab('/inbox');
      Header.init(me, { count: false });
      const pages = [...byId('pages').innerHTML.matchAll(/data-page="(\w+)"/g)].map((m) => m[1]);
      return { pages, hidden: byId('pages').hidden, html: byId('pages').innerHTML };
    };
    const stats = { url: 'https://klickhaus.example/opspile.html' };
    assert.deepEqual(nav({}), { pages: [], hidden: true, html: '' });
    const member = nav({ teams: [{ slug: 'edge' }], stats });
    assert.deepEqual([member.pages, member.hidden], [['inbox', 'teams', 'orgs', 'topics', 'stats'], false]);
    assert.deepEqual(nav({ teams: [{ slug: 'edge' }] }).pages, ['inbox', 'teams', 'orgs', 'topics']);
    // Another site, in a new tab, with what it is in its title.
    assert.match(member.html, /<a data-page="stats" href="https:\/\/klickhaus\.example\/opspile\.html\?t=1mo" title="Statistics of all threads[^"]*klickhaus[^"]*new tab\)" target="_blank" rel="noopener">Stats/);
    assert.deepEqual(nav({ manages: ['edge'], stats }).pages, ['inbox', 'teams', 'orgs', 'topics', 'stats']);
    assert.deepEqual(nav({ admin: true, stats }).pages, ['inbox', 'teams', 'orgs', 'topics', 'portal', 'cogs', 'stats']);
    const admin = nav({ admin: true });
    assert.deepEqual(admin.pages, ['inbox', 'teams', 'orgs', 'topics', 'portal', 'cogs']);
    // What waits for you is one red number on Inbox: the admin team's requests among it.
    assert.match(admin.html, /<a data-page="inbox" href="\/inbox\/@me" title="[^"]*">Inbox<span class="count waits" hidden><\/span><\/a>/);
    assert.match(admin.html, /<a data-page="teams" href="\/inbox\/admin\/teams" /);
    assert.match(admin.html, /<a data-page="orgs" href="\/inbox\/admin\/customers" /);
    assert.match(nav({ teams: [{ slug: 'edge' }] }).html, /Inbox<span class="count waits" hidden><\/span><\/a>/);
    assert.equal([...nav({ admin: true, teams: [{ slug: 'admin' }] }).html.matchAll(/class="count/g)].length, 1);
    assert.doesNotMatch(nav({ staff: true }).html, /class="count/);
  });

  it('shows the number on Inbox but in the inbox, where its views and filters say it', () => {
    const badge = () => ({ hidden: true, textContent: '', closest: () => ({}) });
    const here = [badge()];
    const inbox = tab('/inbox/@edge', new Map(), new Map(), {}, here);
    inbox.Header.init({ teams: [{ slug: 'edge' }], questions: { open: 2, team: 'edge' } }, { count: true });
    assert.deepEqual([here[0].hidden, here[0].textContent], [true, '2']);
    const away = [badge()];
    const teams = tab('/inbox/admin/teams', new Map(), new Map(), {}, away);
    teams.Header.init({ teams: [{ slug: 'edge' }], questions: { open: 2, team: 'edge' } }, { count: true });
    assert.deepEqual([away[0].hidden, away[0].textContent], [false, '2']);
    // In a team's inbox only what is counted already changes: Personal has every one of them.
    teams.Header.waiting({ a: { n: 1 } }, { update: true });
    assert.equal(teams.Header.counts().you, 0);
    teams.Header.waiting({ a: { n: 1 } });
    teams.Header.waiting({ a: { n: 3 }, z: { n: 5 } }, { update: true });
    assert.equal(teams.Header.counts().you, 3);
  });

  it('counts what waits for you as one number, and opens where it is', () => {
    const inbox = tab('/inbox/@edge');
    const opened = [];
    inbox.Header.init({ teams: [{ slug: 'edge' }], questions: { open: 2, team: 'helix' } }, { open: (url) => opened.push(url) });
    assert.equal(inbox.byId('pages').dataset.count, '2');
    // The messages for you the inbox knows of (a bot's reply among them), with the questions.
    inbox.Header.waiting({ a: { n: 3, team: 'edge' }, b: { n: 1, team: 'helix' }, c: { n: 0 } });
    assert.equal(inbox.byId('pages').dataset.count, '6');
    // Personal has each of them, by entry (a group's first thread).
    assert.deepEqual([...inbox.Header.waitingEntries()], ['a', 'b']);
    // One no inbox of yours has: not counted.
    inbox.Header.forget(['b']);
    assert.equal(inbox.byId('pages').dataset.count, '5');
    inbox.Header.waiting({ b: { n: 1, team: 'helix' } });
    // Read here: gone at once, whatever the server says until it has the read.
    inbox.Header.readHere(['a']);
    assert.equal(inbox.byId('pages').dataset.count, '3');
    // Something came in since: it counts again.
    inbox.Header.waiting({ a: { n: 1 } });
    assert.equal(inbox.byId('pages').dataset.count, '4');
    // They are in the personal view: the number opens it.
    assert.equal(clickInbox(inbox), true);
    assert.deepEqual(opened, ['/inbox/@me']);
    // An admin's requests are in the same number; with nothing else waiting, it opens them.
    inbox.Header.setCounts({ admin: 3 });
    assert.equal(inbox.byId('pages').dataset.count, '7');
    inbox.Header.waiting({ a: { n: 0 }, b: { n: 0 } });
    inbox.Header.setCounts({ questions: 0, team: null });
    clickInbox(inbox);
    assert.deepEqual(opened.slice(1), [inbox.Header.REQUESTS]);
    // None: nothing to click.
    inbox.Header.setCounts({ admin: 0 });
    clickInbox(inbox);
    assert.equal(opened.length, 2);
    // Viewing as someone else (`count: false`), theirs are not counted.
    const as = tab('/inbox/@edge');
    as.Header.init({ teams: [{ slug: 'edge' }], questions: { open: 1, team: 'edge' } }, { count: false });
    assert.equal(as.byId('pages').dataset.count, '0');
  });

  it('opens the admin team\'s open requests from the number on Inbox', () => {
    const requests = '/inbox/@admin?f.type=request&f.resolved=open';
    // In the inbox: the inbox opens them itself, in the tab.
    const inbox = tab('/inbox/@edge');
    const opened = [];
    inbox.Header.init({ admin: true }, { count: false, open: (url) => opened.push(url) });
    assert.equal(inbox.Header.REQUESTS, requests);
    inbox.Header.setCount(1);
    assert.equal(clickInbox(inbox), true);
    assert.deepEqual(opened, [requests]);
    // Inbox's name, on the inbox: nothing to open.
    clickInbox(inbox, { count: false });
    assert.deepEqual(opened, [requests]);
    // No request waits: the number is not there to click.
    inbox.Header.setCount(0);
    clickInbox(inbox);
    assert.deepEqual(opened, [requests]);

    // A page that opens the others itself (Teams, which saves what its agent has open first).
    const admin = tab('/inbox/admin/teams');
    const went = [];
    admin.Header.init({ admin: true }, { count: false, go: (id, url) => went.push([id, url]) });
    admin.Header.setCount(2);
    assert.equal(clickInbox(admin), true);
    assert.deepEqual(went, [['inbox', requests]]);
    // Its name: the inbox as it was left.
    clickInbox(admin, { count: false });
    assert.deepEqual(went, [['inbox', requests], ['inbox', '/inbox/@edge']]);

    // Any other page: the browser goes there.
    const cogs = tab('/inbox/cogs');
    cogs.Header.init({ admin: true }, { count: false });
    cogs.Header.setCount(1);
    assert.equal(clickInbox(cogs), true);
    assert.equal(cogs.location.href, `${ORIGIN}${requests}`);
  });

  it('opens Stats on the org and the team the page on screen sends', () => {
    const { Header } = tab('/inbox/@edge');
    let on = {};
    Header.init({ stats: { url: 'https://klickhaus.example/opspile.html' } }, {
      count: false,
      prefer: { stats: () => Header.stats(on) },
    });
    const filters = () => {
      const u = new URL(Header.href('stats'));
      assert.equal(`${u.origin}${u.pathname}`, 'https://klickhaus.example/opspile.html');
      assert.equal(u.searchParams.get('t'), '1mo');
      return JSON.parse(u.searchParams.get('filters') || 'null');
    };
    assert.equal(filters(), null);
    on = { org: 'acme' };
    assert.deepEqual(filters(), [{ col: '`org.slug`', value: 'acme', exclude: false }]);
    on = { team: 'edge' };
    assert.deepEqual(filters(), [{
      col: 'arrayJoin(`teams`)', value: 'edge', exclude: false, filterCol: '`teams`', filterOp: 'HAS',
    }]);
    on = { org: 'acme', team: 'edge' };
    assert.deepEqual(filters().map((f) => f.value), ['acme', 'edge']);
    // Not a page of this origin: never kept as where a page was left.
    assert.equal(Header.pageOf(Header.href('stats')), null);
  });

  it('has no Stats address before /api/me gave one', () => {
    const { Header } = tab('/inbox');
    assert.equal(Header.stats({ org: 'acme' }), null);
    Header.init({ admin: true }, { count: false });
    assert.equal(Header.href('stats'), null);
  });

  it('keeps nothing from another origin or another path', () => {
    const { Header, storage } = tab('/inbox');
    storage.clear();
    Header.remember('https://elsewhere.example/inbox/@x');
    Header.remember('/api/inbox');
    assert.equal(storage.size, 0);
  });
});
