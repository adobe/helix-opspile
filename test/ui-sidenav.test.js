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
import { SCRIPTS } from './ui.js';
import { ACTIVE_DAYS, activeSince } from '../src/listactivity.js';

/** ui/sidenav.js in a sandbox, with a localStorage of its own. */
function load() {
  const kept = new Map();
  const ctx = {
    window: {
      localStorage: {
        getItem: (k) => kept.get(k) ?? null,
        setItem: (k, v) => kept.set(k, String(v)),
      },
    },
    Intl,
    CSS: { escape: (s) => String(s) },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(SCRIPTS['sidenav.js'], ctx);
  return { SideNav: ctx.SideNav, kept };
}

describe('the sidebar of Teams, Customers and Topics', () => {
  it('ranks by activity, then by the latest message, then by name; or by name', () => {
    const { SideNav } = load();
    const list = [
      { name: 'Beta', recent: 2, latest: '2026-01-01' },
      { name: 'alpha', recent: 2, latest: '2026-02-01' },
      { name: 'Gamma', recent: 9 },
      { name: 'Delta', recent: 0 },
      { name: 'Epsilon' },
    ];
    const by = { activity: (x) => x.recent, latest: (x) => x.latest, name: (x) => x.name };
    assert.deepEqual([...SideNav.rank(list, 'activity', by).map((x) => x.name)], ['Gamma', 'alpha', 'Beta', 'Delta', 'Epsilon']);
    assert.deepEqual([...SideNav.rank(list, 'name', by).map((x) => x.name)], ['alpha', 'Beta', 'Delta', 'Epsilon', 'Gamma']);
    assert.equal(list[0].name, 'Beta', 'the list itself stays as it was');
  });

  it('sorts by activity unless asked for names, per list, and remembers it', () => {
    const { SideNav, kept } = load();
    assert.equal(SideNav.sortOf('orgs'), 'activity');
    kept.set('opspile.sidenav', JSON.stringify({ 'sort:orgs': 'name' }));
    assert.equal(SideNav.sortOf('orgs'), 'name');
    assert.equal(SideNav.sortOf('teams'), 'activity');
  });

  it('draws every row on one line: a visual, the name, one number', () => {
    const { SideNav } = load();
    const html = SideNav.row({
      sel: 'acme', on: true, lead: SideNav.tile('acme <b>'), label: 'ACME <Corp>', title: 'ACME, 3 channels', count: 12,
    });
    assert.match(html, /^<button type="button" class="navrow on" data-sel="acme" aria-current="page" title="ACME, 3 channels">/);
    assert.match(html, /<span class="navtile" aria-hidden="true">A<\/span><span class="nm">ACME &lt;Corp&gt;<\/span><span class="n">12<\/span><\/button>$/);
    assert.doesNotMatch(html, /class="sub"/);
    // No number, no column for it.
    assert.doesNotMatch(SideNav.row({ sel: 'x', label: 'X' }), /class="n"/);
    // The footer: the filter on the left, the sort on the right.
    const foot = SideNav.foot('orgs', { filter: { label: 'All types' } });
    assert.ok(foot.indexOf('data-nav-filter') < foot.indexOf('class="fill"'));
    assert.ok(foot.indexOf('class="fill"') < foot.indexOf('data-nav-sort="orgs"'));
    assert.match(foot, /<span>Activity<\/span>/);
  });

  it('opens a group of what waits when asked, or when what is open is in it', () => {
    const { SideNav, kept } = load();
    const args = {
      key: 'orgs:dups', label: 'Likely duplicates', count: 2, body: '<i>rows</i>',
    };
    assert.match(SideNav.group(args), /aria-expanded="false"/);
    assert.doesNotMatch(SideNav.group(args), /<i>rows<\/i>/);
    assert.match(SideNav.group({ ...args, holds: true }), /<i>rows<\/i>/);
    kept.set('opspile.sidenav', JSON.stringify({ 'open:orgs:dups': true }));
    assert.match(SideNav.group(args), /aria-expanded="true"[\s\S]*<span class="navbadge">2<\/span>[\s\S]*<i>rows<\/i>/);
  });

  it('shows one of two lists, the one picked last, and a row\'s share as a meter', () => {
    const { SideNav, kept } = load();
    const lists = [{ id: 'areas', label: 'Areas', count: 12 }, { id: 'products', label: 'Products', count: 3 }];
    assert.equal(SideNav.lensOf('topics', ['areas', 'products']), 'areas');
    const html = SideNav.lenses('topics', lists);
    assert.match(html, /^<div class="seg navlens" role="group" aria-label="List">/);
    assert.match(html, /data-id="areas" aria-pressed="true">Areas <span class="n">· 12<\/span>/);
    assert.match(html, /data-id="products" aria-pressed="false">Products/);
    SideNav.setLens('topics', 'products');
    assert.equal(JSON.parse(kept.get('opspile.sidenav'))['lens:topics'], 'products');
    assert.match(SideNav.lenses('topics', lists), /data-id="products" aria-pressed="true"/);
    // One it no longer has is the first.
    assert.equal(SideNav.lensOf('topics', ['areas']), 'areas');
    // A panel's tabs, kept so too (the Topics page's), named and classed as its own.
    const tabs = SideNav.lenses('topicpanel', [{ id: 'overview', label: 'Overview' }, { id: 'review', label: 'Review', count: 2 }], { label: 'Panel', cls: 'paneltabs' });
    assert.match(tabs, /^<div class="seg navlens paneltabs" role="group" aria-label="Panel">/);
    assert.match(tabs, /data-id="overview" aria-pressed="true">Overview<\/button>/);
    SideNav.setLens('topicpanel', 'review');
    assert.equal(SideNav.lensOf('topicpanel', ['overview', 'review']), 'review');
    assert.equal(SideNav.lensOf('topics', ['areas', 'products']), 'products');
    // A meter in tenths of the busiest, at least one of any, none of nothing.
    assert.match(SideNav.meter(5, 10), /<span class="w5"><\/span>/);
    assert.match(SideNav.meter(0.01, 10), /class="w1"/);
    assert.match(SideNav.meter(10, 10), /class="w10"/);
    assert.match(SideNav.meter(0, 10), /class="w0"/);
    assert.match(SideNav.meter(3, 0), /class="w0"/);
  });

  it('opens and folds a group on its header, but not one held open', () => {
    const { SideNav, kept } = load();
    const button = (attrs) => ({
      dataset: { navGroup: attrs['data-nav-group'] },
      getAttribute: (k) => attrs[k] ?? null,
      focus: () => {},
    });
    const free = button({ 'data-nav-group': 'topics:layer:edge', 'aria-expanded': 'false' });
    const held = button({ 'data-nav-group': 'topics:layer:code', 'aria-expanded': 'true', 'aria-disabled': 'true' });
    const root = {
      querySelectorAll: (sel) => (sel === '[data-nav-group]' ? [free, held] : []),
      querySelector: () => null,
    };
    let drawn = 0;
    SideNav.wire(root, () => {
      drawn += 1;
    });
    free.onclick();
    assert.equal(drawn, 1);
    assert.equal(SideNav.isOpen('topics:layer:edge'), true);
    // Held open (what is picked is in it): nothing kept, nothing drawn again.
    held.onclick();
    assert.equal(drawn, 1);
    assert.equal(JSON.parse(kept.get('opspile.sidenav'))['open:topics:layer:code'], undefined);
  });

  it('counts the threads active in the last 30 days', () => {
    assert.equal(ACTIVE_DAYS, 30);
    assert.equal(activeSince(Date.parse('2026-03-31T12:00:00.000Z')), '2026-03-01T12:00:00.000Z');
  });
});
