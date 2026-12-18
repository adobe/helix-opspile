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

// The Topics page on the tree: the graph and its places by path (ui/topicgraph.js,
// ui/topicspace.js), New and proposed (ui/topicnew.js), the chart's marks (ui/trendview.js) and
// the addresses (src/address.js). Made-up paths, names and titles only.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SCRIPTS } from './ui.js';
import { clusterOf, topicNode } from '../src/address.js';

const run = (file, name, globals = {}) => {
  const keys = Object.keys(globals);
  // eslint-disable-next-line no-new-func
  return new Function('globalThis', ...keys, `${SCRIPTS[file]}\nreturn globalThis.${name};`)({ ...globals }, ...Object.values(globals));
};
const TopicGraph = run('topicgraph.js', 'TopicGraph');
const TopicSpace = run('topicspace.js', 'TopicSpace');
const Address = { topicNode, clusterOf };
const TopicNew = run('topicnew.js', 'TopicNew', { Address });

/** The tree: an area with a topic, its part, a draft beside it, and an area with none. */
const TREE = {
  paths: [
    {
      id: 'cdn', name: 'CDN', depth: 1, parent: null, status: 'confirmed', counted: true,
    },
    {
      id: 'cdn/purges', name: 'Purges', depth: 2, parent: 'cdn', status: 'confirmed', counted: true,
    },
    {
      id: 'cdn/purges/keys', name: 'Keys', depth: 3, parent: 'cdn/purges', status: 'confirmed', counted: true,
    },
    {
      id: 'cdn/loops', name: 'Loops', depth: 2, parent: 'cdn', status: 'draft', counted: false,
    },
    {
      id: 'seo', name: 'SEO', depth: 1, parent: null, status: 'confirmed', counted: true,
    },
  ],
  // k0 in a part, k1 in the topic and the draft, k2 in the area only, k3 in no area.
  threads: {
    k0: [0, 1, 2], k1: [0, 1, 3], k2: [4],
  },
};
const MAP = {
  version: 2,
  topics: [{ label: 'Cluster 0', area: 'cdn' }],
  people: { 1: 'P1' },
  peopleOf: { 1: { staff: true, team: 'a' } },
  tags: {},
  orgs: { acme: { name: 'Acme', type: 'customer' } },
  threads: ['k0', 'k1', 'k2', 'k3'].map((key) => ({
    key, team: 'a', topic: 0, org: 'acme', staff: { 1: 1 }, customers: {}, tags: [],
  })),
};
const SHOWN = ['topic', 'person', 'product'];

describe('the map on the tree (ui/topicgraph.js)', () => {
  it('makes a bubble per path, areas, topics and parts, a thread in each Clef put it in', () => {
    const g = TopicGraph.build(MAP, { shown: SHOWN, tree: { ...TREE, drafts: false } });
    assert.ok(g.tree);
    const area = g.all.get('tag:cdn');
    const topic = g.all.get('topic:cdn/purges');
    const part = g.all.get('topic:cdn/purges/keys');
    assert.deepEqual(area.children, ['topic:cdn/purges']);
    assert.deepEqual(topic.children, ['topic:cdn/purges/keys']);
    assert.equal(part.parent, 'topic:cdn/purges');
    assert.equal(topic.parent, 'tag:cdn');
    // A file's group of one stays a group (as a customer does), so its child is not it.
    assert.equal(area.stays, true);
    assert.equal(TopicGraph.standsFor(g, 'tag:cdn').id, 'tag:cdn');
    assert.equal(TopicSpace.opens(area), true);
    // Counts: an area its threads, whatever its topics; the draft is in no bubble.
    assert.equal(area.threads.length, 2);
    assert.equal(topic.threads.length, 2);
    assert.equal(part.threads.length, 1);
    assert.equal(g.all.has('topic:cdn/loops'), false);
    // An area with no topic is a bubble of its own, and a thread in none is in "Not in an area".
    assert.equal(g.all.get('tag:seo').threads.length, 1);
    assert.deepEqual(g.all.get(`tag:${TopicGraph.NONE}`).threads.map((t) => t.key), ['k3']);
    // Closed, the area stands for what is in it; opened, the topic does for its part.
    assert.ok(g.nodes.some((n) => n.id === 'tag:cdn'));
    const opened = TopicGraph.build(MAP, { shown: SHOWN, tree: { ...TREE, drafts: false }, open: ['tag:cdn'] });
    assert.ok(opened.nodes.some((n) => n.id === 'topic:cdn/purges'));
    assert.ok(!opened.nodes.some((n) => n.id === 'topic:cdn/purges/keys'));
    assert.deepEqual(g.pathsOf(MAP.threads[1]).map((p) => p.id), ['cdn', 'cdn/purges']);
  });

  it('shows the drafts when asked, as drafts', () => {
    const g = TopicGraph.build(MAP, { shown: SHOWN, tree: { ...TREE, drafts: true } });
    const draft = g.all.get('topic:cdn/loops');
    assert.equal(draft.draft, true);
    assert.equal(draft.parent, 'tag:cdn');
    assert.deepEqual(draft.threads.map((t) => t.key), ['k1']);
  });

  it('places a path by its path alone: the same every week, its topics near its area', () => {
    const a = TopicSpace.treePlace('cdn');
    assert.deepEqual(TopicSpace.treePlace('cdn'), a);
    const t = TopicSpace.treePlace('cdn/purges');
    const far = Math.hypot(...a.map((x, i) => x - t[i]));
    assert.ok(far > 0.19 && far < 0.21);
    const g = TopicGraph.build(MAP, { shown: SHOWN, min: 1, tree: { ...TREE, drafts: true } });
    const pos = TopicSpace.places(MAP, g);
    const again = TopicSpace.places({ ...MAP, topics: [{ label: 'Another week', area: 'seo' }] }, g);
    assert.deepEqual(pos.get('topic:cdn/purges/keys'), again.get('topic:cdn/purges/keys'));
  });

  it('keeps the clusters as they were without the tree', () => {
    const g = TopicGraph.build(MAP, { shown: SHOWN });
    assert.equal(g.tree, false);
    assert.ok(g.all.has('topic:0'));
    assert.equal(TopicGraph.standsFor(g, 'tag:cdn').id, 'topic:0');
  });
});

describe('the addresses of the tree (src/address.js)', () => {
  it('names a path the same every week, and tells a cluster from a path', () => {
    assert.equal(topicNode('cdn'), 'tag:cdn');
    assert.equal(topicNode('cdn/purges'), 'topic:cdn/purges');
    assert.equal(clusterOf('topic:33'), 33);
    assert.equal(clusterOf('topic:cdn/purges'), null);
    assert.equal(clusterOf('tag:cdn'), null);
  });
});

describe('New and proposed (ui/topicnew.js)', () => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  TopicNew.setEsc(esc);
  const ctx = (data, more = {}) => ({
    data,
    drafts: false,
    act: null,
    note: null,
    readonly: false,
    may: (team) => team === 'edge',
    nameOf: (id) => ({ cdn: 'CDN', 'cdn/loops': 'Loops', 'cdn/chains': 'Chains' }[id] || id),
    parentOf: (id) => id.split('/').slice(0, -1).join('/'),
    row: (id) => data.drafts.find((d) => d.id === id),
    teamName: (t) => t,
    personName: (x) => x,
    orgName: (x) => x,
    threadHref: (x) => `/inbox/x/${x.key}`,
    spark: () => '',
    follow: (d) => `<span class="fo" data-fo-id="${d.id}" data-fo-confirm></span>`,
    reviewBy: () => '<span>reviewed</span>',
    parents: () => [{ id: 'seo', name: 'SEO' }],
    siblings: () => [{ id: 'cdn/chains', name: 'Chains', status: 'draft' }],
    agentFor: () => ({ repo: 'kb-team-edge', name: 'Edge', write: true }),
    ...more,
  });
  const READY = { state: 'ready', waiting: null, prepared: null };
  const DRAFT = {
    decision: READY,
    id: 'cdn/loops',
    team: 'edge',
    teams: ['edge'],
    name: 'Loops',
    what: 'redirect loops',
    parent: 'cdn',
    by: 'inbox',
    threads: 14,
    customers: 6,
    check: {
      own: '7/8', others: '1/8', pass: true, at: '2026-12-08',
    },
    review: { state: 'done', note: 'Asks about the origin too.' },
    examples: [{
      key: 'k1', title: 'A loop on a page', org: 'acme', at: '2026-12-01',
    }],
    unseen: 2,
  };

  it('says each draft\'s counts, check, review and examples, a thread it may not see counted only', () => {
    const html = TopicNew.render(ctx({
      drafts: [DRAFT], splits: [], features: [], merges: [],
    }));
    assert.match(html, /found by the inbox<\/span>, 14 threads, 6 customers/);
    assert.match(html, /Clef's check: 7 of 8 of its own, 1 of 8 of the others/);
    assert.match(html, /Asks about the origin too\./);
    assert.match(html, /A loop on a page/);
    assert.match(html, /and 2 threads of an individual channel you do not work, not shown/);
    // Anyone confirms (a follow); who changes the team's areas renames, moves, merges, dismisses.
    assert.match(html, /data-fo-confirm/);
    for (const act of ['rename', 'move', 'merge', 'dismiss']) {
      assert.match(html, new RegExp(`data-new-act="${act}"`));
    }
  });

  it('gives who changes the team\'s areas Confirm and Dismiss, its edits in a menu, Follow last', () => {
    const html = TopicNew.render(ctx({
      drafts: [DRAFT], splits: [], features: [], merges: [],
    }));
    const acts = html.match(/<div class="acts">([^]*?)<\/li>/)[1];
    // Confirm without a follow, as the team whose file it is; then Dismiss, then the menu.
    assert.match(acts, /^<button type="button" data-new-confirm="cdn\/loops" data-team="edge"[^>]*>Confirm<\/button>/);
    const order = ['data-new-confirm', 'data-new-act="dismiss"', 'popovertarget="newmenu-cdn/loops"', 'data-fo-confirm'];
    const at = order.map((x) => acts.indexOf(x));
    assert.ok(at.every((x, i) => x > (i ? at[i - 1] : -1)), at.join(' '));
    // Rename, Move under and Merge into are the menu's items, nowhere else.
    const menu = acts.match(/<div class="newmenu" id="newmenu-cdn\/loops" popover role="menu"[^>]*>([^]*?)<\/div>/)[1];
    assert.deepEqual([...menu.matchAll(/role="menuitem" data-new-act="(\w+)"/g)].map((m) => m[1]), ['rename', 'move', 'merge']);
    assert.equal(acts.match(/data-new-act="(rename|move|merge)"/g).length, 3);
    // While it is written, its buttons wait.
    const busy = TopicNew.render(ctx({
      drafts: [DRAFT], splits: [], features: [], merges: [],
    }, { busy: 'cdn/loops' }));
    assert.match(busy, /data-new-confirm="cdn\/loops"[^>]* disabled/);
    assert.match(busy, /data-new-act="dismiss"[^>]* disabled/);
  });

  it('offers only Follow and confirm to who may not change the team\'s areas', () => {
    const html = TopicNew.render(ctx({
      drafts: [{ ...DRAFT, team: 'other', teams: ['other'] }], splits: [], features: [], merges: [],
    }));
    assert.match(html, /data-fo-confirm/);
    assert.doesNotMatch(html, /data-new-act|data-new-confirm|newmenu/);
    // And nothing at all to who views as someone else.
    const ro = TopicNew.render(ctx({
      drafts: [DRAFT], splits: [], features: [], merges: [],
    }, { readonly: true }));
    assert.doesNotMatch(ro, /data-fo-confirm|data-new-act|data-new-confirm/);
  });

  it('offers to merge a draft into a confirmed topic, which is no row of the drafts', () => {
    const data = {
      drafts: [DRAFT],
      splits: [],
      features: [],
      merges: [{
        from: 'cdn/loops', into: 'cdn/purges', by: 'answers', score: 0.8,
      }],
    };
    // As the page's: its rows are the drafts'; the tree has the confirmed topic and its teams.
    const html = TopicNew.render(ctx(data, {
      topics: [{
        id: 'cdn/purges', name: 'Purges', status: 'confirmed', teams: ['edge'],
      }],
    }));
    assert.match(html, /data-new-merge="cdn\/loops" data-into="cdn\/purges" data-team="edge"/);
  });

  it('offers to merge two confirmed topics of two knowledge bases to who may change both', () => {
    const data = {
      drafts: [],
      splits: [],
      features: [],
      merges: [{
        from: 'cdn/edge', into: 'cdn/purges', by: 'shared', score: 0.9, fromTeam: 'admin', intoTeam: 'edge', decision: READY,
      }],
    };
    const topics = [
      {
        id: 'cdn/edge', name: 'Edge', status: 'confirmed', teams: ['admin'], team: 'admin',
      },
      {
        id: 'cdn/purges', name: 'Purges', status: 'confirmed', teams: ['edge'], team: 'edge',
      },
    ];
    const both = TopicNew.render(ctx(data, { topics, may: () => true }));
    // Each named with its knowledge base, and how Clef answers them alike.
    assert.match(both, /<b>cdn\/edge<\/b> <span class="sub">of admin's knowledge base<\/span>/);
    assert.match(both, /<b>cdn\/purges<\/b> <span class="sub">of edge's knowledge base<\/span>/);
    assert.match(both, /Clef puts the smaller&#39;s threads in both \(0\.9\)/);
    assert.match(both, /a merge of two knowledge bases, in two writes/);
    assert.match(both, /data-new-merge="cdn\/edge" data-into="cdn\/purges" data-team="admin" data-into-team="edge"/);
    // Two confirmed topics: neither dot a draft's.
    assert.doesNotMatch(both, /data-draft/);
    // Edge ops' manager may not write the admin team's: the pair, and no Merge.
    const one = TopicNew.render(ctx(data, { topics }));
    assert.match(one, /of admin's knowledge base/);
    assert.doesNotMatch(one, /data-new-merge/);
  });

  it('shows a merge half done, its rows waiting under the old path, and Merge again', () => {
    const data = {
      drafts: [],
      splits: [],
      features: [],
      merges: [],
      merging: [{
        team: 'admin', id: 'cdn/edge', intoTeam: 'edge', into: 'cdn/purges', name: 'Edge', at: '2026-12-16T10:00:00Z', threads: 12, follows: 2, decision: READY,
      }],
    };
    const html = TopicNew.render(ctx(data, { may: () => true }));
    assert.match(html, /<p class="detail">Merge half done<\/p>/);
    assert.match(html, /<p class="change">Finish merging Edge into cdn\/purges<\/p>/);
    assert.match(html, /Half merged 2026-12-16: its file is deleted, and cdn\/purges does not take it in yet\. Its 12 threads and 2 follows wait under cdn\/edge\./);
    assert.match(html, /data-new-merge="cdn\/edge" data-into="cdn\/purges" data-team="admin" data-into-team="edge">Merge again to finish/);
    assert.doesNotMatch(TopicNew.render(ctx(data)), /Merge again/);
  });

  it('shows a move to another knowledge base half done, and Move again, which says no merge', () => {
    const data = {
      drafts: [],
      splits: [],
      features: [],
      merges: [],
      merging: [{
        team: 'admin', id: 'cdn/edge', intoTeam: 'edge', into: 'cdn/edge', name: 'Edge', at: '2026-12-16T10:00:00Z', threads: 12, follows: 2,
      }],
    };
    const html = TopicNew.render(ctx(data, { may: () => true }));
    assert.match(html, /Half moved 2026-12-16: its file is deleted, and not written to edge's knowledge base yet\./);
    assert.match(html, /data-transfer="admin\|cdn\/edge\|edge" data-again>Move again to finish/);
    assert.doesNotMatch(html, /data-new-merge/);
  });

  it('says a cron draft a person changed is the inbox\'s find, and who changed it', () => {
    const html = TopicNew.render(ctx({
      drafts: [{ ...DRAFT, who: 'Lee' }], splits: [], features: [], merges: [],
    }));
    assert.match(html, /found by the inbox<\/span>, changed by Lee, 14 threads/);
  });

  it('lists a split\'s parts under their topic, a merge, and the catalog\'s proposals', () => {
    const part = {
      ...DRAFT, id: 'cdn/purges/keys', name: 'Keys', parent: 'cdn/purges', split: 'cdn/purges',
    };
    const html = TopicNew.render(ctx({
      drafts: [DRAFT, part, {
        ...DRAFT, id: 'cdn/chains', name: 'Chains', by: 'person',
      }],
      splits: [{
        path: 'cdn/purges',
        name: 'Purges',
        k: 2,
        why: ['threads'],
        threads: 40,
        customers: 9,
        drafts: ['cdn/purges/keys'],
        parts: [{
          threads: 12, customers: 4, state: 'checked', name: 'Purge errors',
        }],
      }],
      merges: [{
        from: 'cdn/chains', into: 'cdn/loops', by: 'answers', score: 0.87,
      }],
      features: [{
        key: 'feature:1:9', kind: 'feature', tech: 'x/y', name: 'Y', teams: ['edge'], threads: 20, customers: 7, examples: [],
      }],
    }));
    assert.match(html, /Purges in 2 parts/);
    assert.match(html, /Purge errors/);
    assert.match(html, /checked, to be written/);
    // The part is under its topic, not a card of its own: two drafts, beside the split.
    assert.equal(html.match(/<p class="detail">New topic<\/p>/g).length, 2);
    assert.match(html, /<p class="change">Split Purges into: Keys, Purge errors<\/p>/);
    assert.match(html, /data-new-merge="cdn\/chains" data-into="cdn\/loops" data-team="edge"/);
    assert.match(html, /A part of Y/);
    assert.match(html, /data-new-ask="feature:1:9"/);
    // The agent is asked, and asked to name no customer: the proposal writes nothing itself.
    assert.match(TopicNew.featureAsk({
      kind: 'feature', name: 'Y', tech: 'x/y', threads: 20, customers: 7, examples: [],
    }), /Name no customer/);
  });

  it('lists what is ready to decide apart from what gathers data, each saying what it waits for', () => {
    const wait = (waiting) => ({ state: 'gathering', waiting, prepared: null });
    const data = {
      drafts: [DRAFT, {
        ...DRAFT, id: 'cdn/slow', name: 'Slow', decision: wait('agent is reviewing it'),
      }],
      splits: [{
        path: 'cdn/purges', name: 'Purges', k: 2, why: ['share'], threads: 40, customers: 9, drafts: [], parts: [{ threads: 12, customers: 4, state: 'later' }], decision: wait('waiting for other splits'),
      }],
      merges: [],
      // No decision: the page takes it as gathering, as the contract says.
      features: [{
        key: 'feature:1:9', kind: 'feature', tech: 'x/y', name: 'Y', teams: ['edge'], threads: 20, customers: 7, examples: [],
      }],
    };
    assert.equal(TopicNew.readyCount(data), 1);
    const html = TopicNew.render(ctx(data));
    const [ready, gathering] = html.split('Upcoming decisions, gathering more data');
    assert.match(ready, /Ready to decide <span class="sub">1<\/span>/);
    assert.match(ready, /data-new-confirm="cdn\/loops"/);
    assert.doesNotMatch(ready, /Slow|Purges|A part of Y/);
    // One row each, what it waits for a Badge, its detail folded (its actions in it).
    assert.match(gathering, /<span class="sub">3<\/span>/);
    assert.deepEqual([...gathering.matchAll(/<span class="chip wait">([^<]*)<\/span>/g)].map((m) => m[1]), [
      'gathering', 'waiting for other splits', 'agent is reviewing it',
    ]);
    assert.match(gathering, /<details data-keep="wait:draft:cdn\/slow">[^]*data-new-confirm="cdn\/slow"/);
    // A split's reasons by name, never their indexes ("0").
    assert.match(gathering, /in 2 parts, a big share of its parent; 40 threads/);
    // Opened, it stays open when the panel is drawn again; and so while its form is open.
    assert.match(TopicNew.render(ctx(data, { isOpen: (k) => k === 'wait:draft:cdn/slow' })), /<details data-keep="wait:draft:cdn\/slow" open>/);
    assert.match(TopicNew.render(ctx(data, { act: { id: 'cdn/slow', kind: 'rename' } })), /<details data-keep="wait:draft:cdn\/slow" open>/);
    // A ready one's examples are folded behind how many there are.
    assert.match(ready, /<details class="newex" data-keep="ex:draft:cdn\/loops"><summary>1 example thread<\/summary>/);
  });

  it('says what a prepared change would do, the agent\'s summary, and Apply and Dismiss for who may write', () => {
    const prepared = {
      at: '2026-12-18T09:00:00Z', by: 'agent:edge', summary: 'Its threads are one setup step: a Feature of Y.', change: { kind: 'feature', name: 'Y setup', of: 'Y' }, commit: null,
    };
    const data = {
      drafts: [],
      splits: [],
      merges: [],
      features: [{
        key: 'feature:1:9',
        kind: 'feature',
        tech: 'x/y',
        name: 'Y',
        teams: ['edge'],
        threads: 20,
        customers: 7,
        examples: [{
          key: 'k1', title: 'A setup question', org: 'acme', at: '2026-12-01',
        }],
        decision: { state: 'ready', waiting: null, prepared },
      }],
    };
    const html = TopicNew.render(ctx(data, { mayWrite: (t) => t === 'edge' }));
    assert.match(html, /<p class="change">Make Y setup a Feature of Y<\/p>/);
    assert.match(html, /<p class="summary">Its threads are one setup step: a Feature of Y\.<\/p>/);
    assert.match(html, /Prepared by edge&#39;s agent on 2026-12-18/);
    assert.match(html, /data-new-decide="apply" data-key="feature:1:9" data-at="2026-12-18T09:00:00Z"/);
    assert.match(html, /data-new-decide="dismiss" data-key="feature:1:9"/);
    assert.match(html, /Ask Edge's agent to apply it/);
    assert.match(html, /<summary>1 example thread<\/summary>/);
    // Who may not write its team's knowledge base: no Apply, nor to who views as someone.
    assert.doesNotMatch(TopicNew.render(ctx(data, { mayWrite: () => false })), /data-new-decide/);
    assert.doesNotMatch(TopicNew.render(ctx(data, { mayWrite: () => true, readonly: true })), /data-new-decide/);
    // A keep has nothing to apply: only its Dismiss, as agreeing, and no agent to apply it.
    const keep = { ...data.features[0], decision: { state: 'ready', waiting: null, prepared: { ...prepared, change: { kind: 'keep', reason: 'it is the product itself' } } } };
    const kept = TopicNew.render(ctx({ ...data, features: [keep] }, { mayWrite: () => true }));
    assert.match(kept, /<p class="change">Leave it as it is: it is the product itself<\/p>/);
    assert.doesNotMatch(kept, /data-new-decide="apply"/);
    assert.match(kept, /data-new-decide="dismiss" data-key="feature:1:9"[^>]*>\s*Agree, keep it<\/button>/);
    assert.doesNotMatch(kept, /to apply it/);
    // The agent is asked to apply what it prepared, and to name no customer.
    assert.match(TopicNew.featureAsk(data.features[0]), /change you prepared[^]*Make Y setup a Feature of Y[^]*Name no customer/);
    // Each kind of change, said legibly; a merge of several, a split's parts, a title first.
    const nameOf = (id) => ({ 'cdn/a': 'A', 'cdn/b': 'B', 'cdn/c': 'C' }[id] || id);
    const said = (c) => TopicNew.changeText(c, { nameOf });
    assert.equal(said({ kind: 'merge', from: ['cdn/a', 'cdn/b'], into: 'cdn/c' }), 'Merge A and B into C');
    assert.equal(said({ kind: 'merge', from: 'cdn/a', into: 'cdn/c' }), 'Merge A into C');
    assert.equal(said({ kind: 'split', path: 'cdn/a', parts: ['p1', 'p2'] }), 'Split A into: p1, p2');
    assert.equal(said({
      kind: 'split', path: 'cdn', parts: ['p1'], title: 'Split CDN into two areas',
    }), 'Split CDN into two areas');
    assert.equal(said({ kind: 'product', name: 'Y', features: ['f1', 'f2'] }), 'Make Y a Product of its own, with the Features f1 and f2');
    assert.equal(said({ kind: 'keep', reason: 'it is one topic' }), 'Leave it as it is: it is one topic');
    assert.equal(said({ kind: 'unknown' }), '');
  });

  it('shows a balance proposal\'s evenness, its Merge of each topic that goes, and its Dismiss', () => {
    const wait = (waiting) => ({ state: 'gathering', waiting, prepared: null });
    const prepared = {
      at: '2026-12-18T09:00:00Z', by: 'agent:edge', summary: 'Two small topics beside a third.', change: { kind: 'merge', from: ['cdn/a', 'cdn/b'], into: 'cdn/c' },
    };
    const item = {
      key: 'balance:merge:cdn/a+cdn/b',
      kind: 'merge',
      level: 'cdn',
      path: 'cdn/a',
      name: 'A',
      from: ['cdn/a', 'cdn/b'],
      into: 'cdn/c',
      threads: 6,
      customers: 3,
      before: {
        n: 5, cv: 0.912, gini: 0.44, cost: 3.1,
      },
      after: {
        n: 3, cv: 0.41, gini: 0.2, cost: 1.2,
      },
      state: 'proposed',
      decision: { state: 'ready', waiting: null, prepared },
    };
    const topics = ['cdn/a', 'cdn/b', 'cdn/c'].map((id) => ({
      id, name: id, status: 'confirmed', team: 'edge', teams: ['edge'],
    }));
    const data = {
      drafts: [], splits: [], merges: [], features: [], balance: [item],
    };
    const html = TopicNew.render(ctx(data, { topics, mayChange: true }));
    assert.match(html, /<p class="detail">Balance<\/p>/);
    assert.match(html, /<p class="change">Merge cdn\/a and cdn\/b into cdn\/c<\/p>/);
    assert.match(html, /Under CDN: 5 topics → 3, their spread 0\.91 → 0\.41, Gini 0\.44 → 0\.2/);
    assert.match(html, /data-new-merge="cdn\/a" data-into="cdn\/c" data-team="edge"/);
    assert.match(html, /data-new-merge="cdn\/b" data-into="cdn\/c" data-team="edge"/);
    assert.match(html, /data-new-balance-dismiss="balance:merge:cdn\/a\+cdn\/b"/);
    assert.doesNotMatch(TopicNew.render(ctx(data, { topics, mayChange: false })), /data-new-balance-dismiss/);
    // Gathering (of one map): no Merge yet, its detail folded; dismissed ones are not listed.
    const once = { ...item, state: 'once', decision: { state: 'gathering', waiting: 'needs one more map', prepared: null } };
    const later = TopicNew.render(ctx({ ...data, balance: [once, { ...item, key: 'balance:x', state: 'no' }] }, { topics, mayChange: true }));
    assert.match(later, /<span class="chip wait">needs one more map<\/span>/);
    assert.doesNotMatch(later, /data-new-merge/);
    assert.doesNotMatch(later, /balance:x/);
    // A split as the engine has it (its parts counted, not named, its reasons ids), and its
    // agent the one that prepared it, before the knowledge bases of its path.
    const split = {
      key: 'balance:split:cdn', kind: 'split', level: '', path: 'cdn', name: 'CDN', parts: [{ threads: 9, customers: 3 }, { threads: 7, customers: 2 }], why: ['size'], state: 'proposed', decision: wait('agent is preparing it'),
    };
    const asked = [];
    const html2 = TopicNew.render(ctx({ ...data, balance: [split] }, {
      mayChange: true,
      teamsOf: () => ['admin'],
      agentFor: (x) => {
        asked.push(x.teams);
        return { name: x.teams[0], write: true };
      },
    }));
    assert.match(html2, /<p class="change">Split CDN into 2 parts<\/p>/);
    assert.match(html2, /<p class="sub facts">too big for its level<\/p>/);
    assert.deepEqual(asked, [['admin']]);
    TopicNew.render(ctx({ ...data, balance: [{ ...split, decision: { state: 'ready', waiting: null, prepared: { ...prepared, change: { kind: 'split', path: 'cdn', parts: ['p1', 'p2'] } } } }] }, {
      mayChange: true,
      teamsOf: () => ['admin'],
      agentFor: (x) => {
        asked.push(x.teams);
        return { name: x.teams[0], write: true };
      },
    }));
    assert.deepEqual(asked[1], ['edge', 'admin']);
  });

  it('shows Manage while the areas\' form is open, from whatever tab was kept', () => {
    // The sidebar's New area opens its form from Overview or Review too: Manage holds it.
    for (const kept of ['overview', 'review', 'manage', undefined, 'gone']) {
      assert.equal(TopicNew.tabFor(kept, { form: true }), 'manage', String(kept));
    }
    assert.equal(TopicNew.tabFor('review'), 'review');
    assert.equal(TopicNew.tabFor('gone'), 'overview');
    assert.deepEqual(TopicNew.TABS, ['overview', 'review', 'manage']);
  });

  it('says how much of its area a draft under an area, or an area\'s split, would add to', () => {
    const coverage = {
      cdn: {
        threads: 120, asked: 80, covered: 20, topics: 2,
      },
      seo: {
        threads: 40, asked: 0, covered: 0, topics: 0,
      },
    };
    const html = TopicNew.render(ctx({
      drafts: [DRAFT, {
        ...DRAFT, id: 'cdn/purges/keys', name: 'Keys', parent: 'cdn/purges',
      }, {
        ...DRAFT, id: 'seo/maps', name: 'Maps', parent: 'seo',
      }],
      splits: [{
        path: 'seo', name: 'SEO', k: 2, why: ['threads'], threads: 40, customers: 9, drafts: [], parts: [{ threads: 12, customers: 4, state: 'new' }],
      }],
      features: [],
      merges: [],
    }, { coverage: (a) => coverage[a] || null }));
    assert.match(html, /Would cover threads of CDN, of which its topics cover 25% now/);
    assert.match(html, /title="Of its 120 threads of the last 26 weeks, Clef was asked about every confirmed topic of it on 80, and put 20 of those in one; 40 not asked yet, which the backfill asks"/);
    // A draft and a split under seo, which has no topic; none for a part of a topic.
    assert.equal(html.match(/Would cover threads of seo, which has no confirmed topic yet/g).length, 2);
    assert.equal(html.match(/Would cover/g).length, 3);
    // The areas' list: the share of the asked, and those to ask apart.
    assert.match(TopicNew.coverage(coverage.cdn), />25%<span class="sub">40 to ask<\/span>/);
    assert.match(TopicNew.coverage(coverage.seo), />no topics</);
    assert.match(TopicNew.coverage({ ...coverage.cdn, asked: 0, covered: 0 }), />not asked yet</);
    assert.equal(TopicNew.coverage(null), '');
  });
});

describe('the chart\'s marks (ui/trendview.js)', () => {
  const globals = {
    Trends: run('trends.js', 'Trends'),
    TopicGraph,
    location: { search: '' },
    document: { getElementById: () => null, activeElement: null },
  };
  const data = {
    weeks: ['2026-11-02', '2026-11-09', '2026-11-16'],
    events: [
      { week: 1, kind: 'confirmed', path: 'cdn/purges' },
      {
        week: 2, kind: 'split', path: 'cdn/purges', other: 'cdn/purges/keys',
      },
      { week: 2, kind: 'born', path: 'seo/maps' },
      { week: 0, kind: 'catalog', team: 'edge' },
    ],
    threads: [],
  };
  globals.fetch = async () => ({ ok: true, json: async () => data });
  const TrendView = run('trendview.js', 'TrendView', globals);

  it('marks what happened to a line\'s topic, and every change of what Clef is asked', async () => {
    await TrendView.load();
    const marks = TrendView.marksOf([
      { id: 'tag:cdn', term: 'tag:cdn', label: 'CDN' },
      { id: 'topic:3', term: 'topic:3', label: 'A cluster' },
    ]);
    // The area's line gets its topics' marks; a cluster's none; another area's none.
    assert.deepEqual(marks.lines.map((m) => [m.week, m.kind]), [[1, 'confirmed'], [2, 'split']]);
    assert.deepEqual([...marks.taxonomy.keys()], [0]);
    assert.deepEqual(TrendView.marksAt(marks, 0), ['the catalog changed (edge)']);
    assert.deepEqual(TrendView.marksAt(marks, 1), ['CDN: cdn/purges confirmed']);
    assert.deepEqual(TrendView.marksAt(marks, 2), ['CDN: cdn/purges split: cdn/purges/keys written']);
  });
});
