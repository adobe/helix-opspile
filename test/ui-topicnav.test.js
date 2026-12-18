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

// The Topics page's sidebar, its two lists (ui/topicnav.js), on a graph of ui/topicgraph.js.
// Made-up paths, names and products only.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SCRIPTS } from './ui.js';

// eslint-disable-next-line no-new-func
const run = (file, name) => new Function('globalThis', `${SCRIPTS[file]}\nreturn globalThis.${name};`)({});
const TopicGraph = run('topicgraph.js', 'TopicGraph');
const TopicNav = run('topicnav.js', 'TopicNav');

/**
 * The graph on the tree of areas A to F (A with two topics), a thread in each and one in none,
 * and `threads` more (`{ key, paths, products }`) of the map's `products`.
 */
function graphOf(products = {}, threads = []) {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const tree = {
    paths: [
      ...ids.map((id) => ({
        id, name: id.toUpperCase(), depth: 1, parent: null, status: 'confirmed', counted: true,
      })),
      {
        id: 'a/one', name: 'A one', depth: 2, parent: 'a', status: 'confirmed', counted: true,
      },
      {
        id: 'a/two', name: 'A two', depth: 2, parent: 'a', status: 'confirmed', counted: true,
      },
    ],
    threads: {},
  };
  const all = [...ids.map((id, i) => ({ key: `k${id}`, paths: [i] })),
    { key: 'ka1', paths: [0, 6] }, { key: 'ka2', paths: [0, 7] }, { key: 'knone', paths: [] }, ...threads];
  for (const t of all) {
    tree.threads[t.key] = t.paths;
  }
  const map = {
    version: 2,
    topics: [{ label: 'Cluster 0', area: 'a' }],
    people: {},
    peopleOf: {},
    tags: {},
    orgs: {},
    products,
    threads: all.map((t) => ({
      key: t.key, team: 'x', topic: 0, org: '', staff: {}, customers: {}, tags: [], products: t.products || [],
    })),
  };
  return TopicGraph.build(map, { shown: ['topic', 'product'], tree: { ...tree, drafts: false } });
}

/** The sidebar's context for graph `g`: each node's share (of 1) and list by id. */
function ctxOf(g, items, extra = {}) {
  const item = (n) => {
    const [share, list = null] = items[n.id] || [];
    return share === undefined ? null : { stats: { share, recent: share * 100 }, list };
  };
  const activity = (n) => item(n)?.stats.recent || 0;
  const busiest = (list) => [...list]
    .sort((a, b) => activity(b) - activity(a) || a.label.localeCompare(b.label));
  return {
    graph: g,
    item,
    activity,
    order: busiest,
    busiest,
    byName: false,
    catalog: null,
    sel: '',
    isOpen: () => false,
    ...extra,
  };
}

const roots = (g, type) => [...g.all.values()].filter((n) => n.type === type && !n.parent);
const names = (rows) => rows.map((r) => (r.node ? r.node.label : `[${r.fold.label}]`));

describe('the sidebar of the Topics page (ui/topicnav.js)', () => {
  it('ranks the areas by activity, folds the quiet ones at the end, and lists the unsorted apart', () => {
    const g = graphOf();
    const ctx = ctxOf(g, {
      'tag:a': [0.3], 'tag:b': [0.1], 'tag:c': [0.2], 'tag:d': [0.001], 'tag:e': [0.002], 'tag:f': [0.001, 'trending'], 'tag:_none': [0.4],
    });
    const { areas } = TopicNav.lenses(ctx, { areas: roots(g, 'tag'), products: [] });
    // "Not in an area" is no area: not counted, not ranked, apart at the end.
    assert.equal(areas.count, 6);
    assert.deepEqual(areas.sections.map((s) => s.head), ['', 'Not sorted into an area']);
    // F is as quiet as D and E, but trending: it stays.
    assert.deepEqual(names(areas.sections[0].rows), ['A', 'C', 'B', 'F', '[+2 quiet]']);
    assert.deepEqual(names(areas.sections[0].rows[4].fold.rows), ['E', 'D']);
    assert.equal(areas.sections[0].rows[4].fold.open, false);
    assert.deepEqual(names(areas.sections[1].rows), ['Not in an area']);
    // The meters measure against the busiest in the list, the unsorted too.
    assert.equal(areas.max, 0.4);
  });

  it('says what moved in a group, and never folds the pick away', () => {
    const g = graphOf();
    const items = {
      'tag:a': [0.3], 'topic:a/one': [0.1, 'trending'], 'topic:a/two': [0.1, 'peaked'], 'tag:b': [0.2], 'tag:c': [0.1], 'tag:f': [0.05],
    };
    assert.deepEqual(TopicNav.moved(ctxOf(g, items), [g.all.get('topic:a/one'), g.all.get('topic:a/two')]), { up: 1, down: 1 });
    // A quiet area with a topic moving in it is no quiet one.
    items['tag:a'] = [0.001];
    assert.equal(TopicNav.quiet(ctxOf(g, items), g.all.get('tag:a')), false);
    const { areas } = TopicNav.lenses(ctxOf(g, items, { sel: 'tag:d' }), { areas: roots(g, 'tag'), products: [] });
    // D is picked: it stays out of the fold, and E, alone in it, is no fold.
    assert.deepEqual(names(areas.sections[0].rows), ['B', 'C', 'F', 'A', 'D', 'E']);
    // The fold remembers it was opened.
    const isOpen = (k) => k === 'topics:quiet:areas';
    const open = TopicNav.lenses(ctxOf(g, items, { isOpen }), { areas: roots(g, 'tag'), products: [] });
    const { fold } = open.areas.sections[0].rows.at(-1);
    assert.equal(fold.open, true);
    assert.equal(fold.kind, 'quiet');
  });

  it('lists Adobe\'s products first, the others\' by layer, and what the tech stack lacks apart', () => {
    const products = {
      'tech:adobe/sites/ue': { name: 'Editor', tech: 'adobe/sites/ue', product: 'Sites' },
      'tech:adobe/sites/eds': { name: 'Delivery', tech: 'adobe/sites/eds', product: 'Sites' },
      // Adobe's by the catalog only, as ids from before the catalog are.
      'tech:forms': { name: 'Forms', tech: 'forms', product: null },
      'tech:cdn-one': { name: 'CDN one', tech: 'cdn-one', product: null },
      'tech:cdn-two': { name: 'CDN two', tech: 'cdn-two', product: null },
      'tech:git': { name: 'Git host', tech: 'git', product: null },
      'tech:chat': { name: 'Chat', tech: 'chat', product: null },
      'new:thing': { name: 'Thing', tech: null, product: null },
    };
    const threads = Object.keys(products).map((id, i) => ({ key: `p${i}`, paths: [], products: [id] }));
    threads.push({ key: 'pboth', paths: [], products: ['tech:adobe/sites/ue', 'tech:adobe/sites/eds'] });
    const g = graphOf(products, threads);
    const list = [...g.all.values()].filter((n) => n.type === 'product' && (n.children ? n.children.length > 1 : !n.parent));
    const items = {
      'product:group:Sites': [0.3],
      'product:tech:forms': [0.05, 'declining'],
      'product:tech:cdn-one': [0.2],
      'product:tech:cdn-two': [0.1, 'trending'],
      'product:tech:git': [0.15],
      'product:tech:chat': [0.02],
    };
    const catalog = {
      adobe: ['forms'],
      layer: { 'cdn-one': 'edge', 'cdn-two': 'edge', git: 'code' },
      layers: [{ id: 'edge', name: 'Edge' }, { id: 'code', name: 'Code' }, { id: 'other', name: 'Other' }],
    };
    const ctx = ctxOf(g, items, { catalog });
    assert.equal(TopicNav.makerOf(ctx, g.all.get('product:group:Sites')), 'adobe');
    assert.equal(TopicNav.makerOf(ctx, g.all.get('product:tech:forms')), 'adobe');
    assert.equal(TopicNav.makerOf(ctx, g.all.get('product:tech:git')), 'other');
    assert.equal(TopicNav.makerOf(ctx, g.all.get('product:new:thing')), 'gap');
    const { products: lens } = TopicNav.lenses(ctx, { areas: [], products: list });
    assert.equal(lens.count, 7);
    assert.deepEqual(lens.sections.map((s) => s.head), ['Adobe', 'Third-party', 'Not in the tech stack']);
    assert.deepEqual(names(lens.sections[0].rows), ['Sites', 'Forms']);
    // Edge, the busiest layer, a fold of two with what moved in it; a layer of one is that one,
    // and one without a layer is Other's.
    const [edge, ...rest] = lens.sections[1].rows;
    assert.equal(edge.fold.label, 'Edge');
    assert.deepEqual(edge.fold.moved, { up: 1, down: 0 });
    assert.deepEqual(names(edge.fold.rows), ['CDN one', 'CDN two']);
    assert.deepEqual(names(rest), ['Git host', 'Chat']);
    assert.equal(edge.fold.open, false);
    assert.doesNotMatch(edge.fold.title, /stays open/);
    // Holding the pick, the layer is open whatever was kept, and says it stays so.
    const pickedCtx = ctxOf(g, items, { catalog, sel: 'product:tech:cdn-two' });
    const picked = TopicNav.lenses(pickedCtx, { areas: [], products: list });
    const { fold } = picked.products.sections[1].rows[0];
    assert.equal(fold.holds, true);
    assert.equal(fold.open, true);
    assert.match(fold.title, /^2 technologies of this layer of the stack\. It stays open while the selected row is in it\.$/);
    assert.deepEqual(names(lens.sections[2].rows), ['Thing']);
    // Without the catalog's layers, one list with a cap.
    const unlayered = ctxOf(g, items, { catalog: { ...catalog, layer: {} } });
    const flat = TopicNav.lenses(unlayered, { areas: [], products: list });
    assert.deepEqual(names(flat.products.sections[1].rows), ['CDN one', 'Git host', 'CDN two', 'Chat']);
  });

  it('caps a list at its busiest, the rest behind "+N more"', () => {
    const products = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`tech:adobe/p${i}`, {
      name: `P${String(i).padStart(2, '0')}`, tech: `adobe/p${i}`, product: null,
    }]));
    const threads = Object.keys(products).map((id, i) => ({ key: `p${i}`, paths: [], products: [id] }));
    const g = graphOf(products, threads);
    const list = [...g.all.values()].filter((n) => n.type === 'product');
    const items = Object.fromEntries(Object.keys(products).map((id, i) => [`product:${id}`, [0.01 * (i + 1)]]));
    items['product:tech:adobe/p0'] = [0.001];
    const { products: lens } = TopicNav.lenses(ctxOf(g, items), { areas: [], products: list });
    const [{ rows }] = lens.sections;
    assert.equal(rows.length, TopicNav.CAP.adobe + 1);
    assert.deepEqual(names(rows).slice(0, 3), ['P10', 'P09', 'P08']);
    // Not all of the rest are quiet: "more".
    assert.equal(rows.at(-1).fold.label, '+3 more');
    assert.deepEqual(names(rows.at(-1).fold.rows), ['P02', 'P01', 'P00']);
  });

  it('knows which list a node is in', () => {
    assert.equal(TopicNav.lensOf({ family: 'topic' }), 'areas');
    assert.equal(TopicNav.lensOf({ family: 'product' }), 'products');
    assert.equal(TopicNav.lensOf({ family: 'person' }), null);
    assert.equal(TopicNav.lensOf(undefined), null);
  });
});
