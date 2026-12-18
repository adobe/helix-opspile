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

// The Topics page on the tree (src/topicpage.js, src/topicsapi.js): New and proposed, as the
// viewer may see it, its Move under and Merge into, the tree of the map, the addresses of the
// clusters, the trends' marks, and the customers' overviews' topics. Made-up teams, customers,
// paths and titles only.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { api } from '../src/api.js';
import { compileAreas, countedTopic } from '../src/areas.js';
import { storeCatalog } from '../src/catalog.js';
import { reconcile } from '../src/topicdrafts.js';
import { setPersonFollowBy } from '../src/follows.js';
import { mergeArea } from '../src/topicsapi.js';
import {
  clusterPaths, decisionKey, decisionOf, examplesOf, mergeSuggestions, proposedTopics, splitReasons,
  taxonomyEvents, topicTree, treeRows,
} from '../src/topicpage.js';
import { BY } from '../src/topicnames.js';
import { d1 } from './d1.js';
import { gitServer, hasGit } from './git-server.js';

const ADMIN = {
  id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['admin'],
};
const LEAD = {
  id: 2, email: 'lee@staff.example', name: 'Lee', staff: 1, teams: ['edge'],
};
const MEMBER = {
  id: 3, email: 'mo@staff.example', name: 'Mo', staff: 1, teams: ['edge'],
};
const OUTSIDE = {
  id: 4, email: 'oz@staff.example', name: 'Oz', staff: 1, teams: ['portal'],
};
const as = (p, role = 'member') => ({ ...p, teams: p.teams.map((slug) => ({ slug, role })) });

const file = (type, title, what, more = '') => `---\ntype: ${type}\ntitle: ${title}\ndescription: ${what}\n${more}---\n\n${title}.\n`;
const AREA = (title) => file('Area', title, title.toLowerCase());
const TOPIC = (title, more = '') => file('Topic', title, title.toLowerCase(), more);
const DRAFT = (title, by = BY) => TOPIC(title, `status: draft\ngenerated: { by: ${by}, at: 2026-12-01T10:00:00Z }\n`);

/** A D1 with the teams, their knowledge bases' rows and the people. */
function db() {
  const DB = d1({
    teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge' }, { slug: 'portal', name: 'Portal' }],
    people: [ADMIN, LEAD, MEMBER, OUTSIDE],
  });
  DB.sqlite.exec(`UPDATE team_members SET role = 'manager' WHERE person = ${LEAD.id}`);
  for (const t of ['admin', 'edge']) {
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
      VALUES ('kb-team-${t}', 'team', '${t}', 'r', '2026-11-20T00:00:00Z')`);
  }
  return DB;
}

/** Threads `keys` in team `team`'s channel (`individual` a portal channel of one person each). */
function threads(DB, keys, {
  team = 'edge', org = 'acme', individual = false, title = 'A thread',
} = {}) {
  const source = individual ? 'portal' : 'slack';
  for (const [i, k] of keys.entries()) {
    DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
        kind, title, root_at, last_at, any_at, messages, updated_at, path)
      VALUES (?, ?, 'T', ?, ?, ?, ?, 'channel', ?, ?, ?, ?, 3, ?, 'p')`)
      .run(
        k,
        source,
        individual ? 'CH-ONE' : 'C1',
        String(i),
        org,
        team,
        `${title} ${i}`,
        '2026-12-01T00:00:00Z',
        '2026-12-02T00:00:00Z',
        '2026-12-02T00:00:00Z',
        '2026-12-02T00:00:00Z',
      );
  }
  if (individual) {
    DB.sqlite.exec(`INSERT OR IGNORE INTO channel_audiences (source, tenant, channel_id, audience, seq, at)
      VALUES ('portal', 'T', 'CH-ONE', 'individual', 1, '2026-12-01T00:00:00Z')`);
  }
}

/** Clef's answers: `keys` in `paths`, each asked of every path in `asked` under their area. */
function answers(DB, keys, paths, asked = paths) {
  for (const k of keys) {
    for (const p of paths) {
      DB.sqlite.prepare('INSERT OR IGNORE INTO thread_areas (thread, area, p) VALUES (?, ?, 0.9)').run(k, p);
    }
    const sub = Object.fromEntries(asked.filter((p) => p.includes('/')).map((p) => [p, paths.includes(p) ? 0.9 : 0.1]));
    DB.sqlite.prepare(`INSERT INTO labels (thread, kind, subtopics, labeled_at, labeled_through, model)
      VALUES (?, 'question', ?, 'x', 'x', 'clef') ON CONFLICT (thread) DO UPDATE SET
        subtopics = json_patch(COALESCE(labels.subtopics, '{}'), excluded.subtopics)`).run(k, JSON.stringify(sub));
  }
}

async function compile(env, team, files) {
  await storeCatalog(env, { team, repo: `kb-team-${team}` }, {
    rows: [], moves: [], areas: compileAreas(files.map(([path, text]) => ({ path: `areas/${path}.md`, text }))),
  });
}

async function call(e, me, method, path, body) {
  const url = new URL(`https://opspile.example${path}`);
  const request = new Request(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  const res = await api(request, e, url, { viewer: me });
  return { status: res.status, body: await res.json() };
}

describe('New and proposed (src/topicpage.js)', () => {
  it('lists the drafts with their counts, check and review, and quotes only what the viewer may see', async () => {
    const DB = db();
    const env = { DB, STAFF_DOMAINS: 'staff.example' };
    await compile(env, 'admin', [['cdn', AREA('CDN')]]);
    await compile(env, 'edge', [
      ['cdn/loops', DRAFT('Loops')],
      ['cdn/chains', DRAFT('Chains', 'human:lee@staff.example')],
      ['cdn/purges', TOPIC('Purges')],
    ]);
    const loops = ['k0', 'k1', 'k2', 'k3'];
    threads(DB, loops);
    threads(DB, ['p0'], { team: 'edge', org: 'beta' });
    // One of an individual portal channel, filed under Edge: Lee works it, Oz does not.
    threads(DB, ['i0'], { individual: true, org: 'gamma', title: 'Their own' });
    const all = [...loops, 'p0', 'i0'];
    answers(DB, all, ['cdn'], ['cdn', 'cdn/loops', 'cdn/chains', 'cdn/purges']);
    answers(DB, [...loops, 'i0'], ['cdn', 'cdn/loops'], ['cdn/loops', 'cdn/chains', 'cdn/purges']);
    answers(DB, loops.slice(0, 3), ['cdn', 'cdn/chains'], ['cdn/loops', 'cdn/chains', 'cdn/purges']);
    answers(DB, ['p0'], ['cdn', 'cdn/purges'], ['cdn/loops', 'cdn/chains', 'cdn/purges']);
    // The likeliest of the draft's: the first an example would be.
    DB.sqlite.exec("UPDATE thread_areas SET p = 0.99 WHERE thread = 'i0' AND area = 'cdn/loops'");
    DB.sqlite.exec(`INSERT INTO topic_checks (path, map, cluster, own, others, pass, at)
      VALUES ('cdn/loops', 1, 3, '7/8', '1/8', 1, '2026-12-01T00:00:00Z')`);
    DB.sqlite.exec(`INSERT INTO topic_writes (team, path, action, at, done_at) VALUES
      ('edge', 'cdn/loops', 'draft', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`);
    DB.sqlite.exec(`INSERT INTO topic_centres (path, threads, customers, matched_at)
      VALUES ('cdn/loops', 9, 4, '2026-12-01T00:00:00Z')`);
    const out = await proposedTopics(env, as(OUTSIDE));
    const draft = (id) => out.drafts.find((d) => d.id === id);
    assert.deepEqual(out.drafts.map((d) => d.id).sort(), ['cdn/chains', 'cdn/loops']);
    const l = draft('cdn/loops');
    assert.equal(l.by, 'inbox');
    assert.deepEqual(l.check, {
      own: '7/8', others: '1/8', pass: true, at: '2026-12-01T00:00:00Z',
    });
    assert.deepEqual(l.found, { threads: 9, customers: 4, at: '2026-12-01T00:00:00Z' });
    // Five threads of two customers; the individual channel's counted, never quoted, to Oz.
    assert.equal(l.threads, 5);
    assert.equal(l.customers, 2);
    assert.equal(l.unseen, 1);
    assert.ok(l.examples.length === 3 && l.examples.every((x) => !x.title.startsWith('Their own')));
    assert.equal(JSON.stringify(out).includes('Their own'), false);
    // Lee works Edge's channels, the individual one too: shown, not counted unseen.
    const lee = (await proposedTopics(env, as(LEAD, 'manager'))).drafts.find((d) => d.id === 'cdn/loops');
    assert.equal(lee.unseen, 0);
    assert.ok(lee.examples.some((x) => x.title.startsWith('Their own')));
    // A person's draft says whose, by name.
    assert.equal(draft('cdn/chains').by, 'person');
    assert.equal(draft('cdn/chains').who, 'Lee');
    // Chains' threads are Loops' (Jaccard 3/5), both asked on all of CDN's: merge it there.
    assert.deepEqual(out.merges, [{
      from: 'cdn/chains',
      into: 'cdn/loops',
      by: 'answers',
      score: 0.6,
      fromTeam: 'edge',
      intoTeam: 'edge',
      // Clef's answers suggest it: a person's to decide now.
      decision: { state: 'ready', waiting: null, prepared: null },
    }]);
  });

  it('suggests no merge while Clef has asked too few, then a draft\'s, and a confirmed pair\'s', async () => {
    const DB = db();
    const env = { DB };
    await compile(env, 'edge', [['cdn', AREA('CDN')], ['cdn/a', DRAFT('A')], ['cdn/b', TOPIC('B')], ['cdn/c', TOPIC('C')]]);
    threads(DB, ['k0', 'k1', 'k2', 'k3', 'k4']);
    answers(DB, ['k0', 'k1', 'k2', 'k3', 'k4'], ['cdn'], []);
    // Only two of five asked: no answer to go by, and no centres.
    answers(DB, ['k0', 'k1'], ['cdn', 'cdn/a', 'cdn/b', 'cdn/c']);
    assert.deepEqual(await mergeSuggestions(env, await treeRows(env)), []);
    answers(DB, ['k2', 'k3', 'k4'], ['cdn'], ['cdn/a', 'cdn/b', 'cdn/c']);
    // Asked of all now: the draft into the confirmed one. B and C, both confirmed, have two
    // threads each, both the other's too: too few (SHARED_MIN) to go by, and no centres.
    const pairs = async () => (await mergeSuggestions(env, await treeRows(env)))
      .map((m) => [m.from, m.into, m.by]);
    assert.deepEqual(await pairs(), [
      ['cdn/a', 'cdn/b', 'answers'],
    ]);
    answers(DB, ['k5', 'k6', 'k7'], ['cdn', 'cdn/a', 'cdn/b', 'cdn/c']);
    // Five now, all of them both's: C into B (as big, by path).
    assert.deepEqual(await pairs(), [
      ['cdn/a', 'cdn/b', 'answers'], ['cdn/c', 'cdn/b', 'shared'],
    ]);
  });

  it('suggests merging two confirmed topics of two knowledge bases by the threads Clef asked both', async () => {
    const DB = db();
    const env = { DB };
    await compile(env, 'admin', [['shop', AREA('Shop')], ['shop/orders', TOPIC('Orders')], ['shop/tax', TOPIC('Tax')]]);
    await compile(env, 'edge', [['shop/carts', TOPIC('Carts')]]);
    const keys = Array.from({ length: 20 }, (_, i) => `s${i}`);
    threads(DB, keys);
    answers(DB, keys, ['shop'], []);
    // Carts was asked of the first twelve only (a newer topic, the backfill not through): of
    // those, seven are Carts', six of them Orders' too, and Orders has two more. Orders has eight
    // more of the others.
    const all = ['shop/orders', 'shop/carts', 'shop/tax'];
    answers(DB, keys.slice(0, 6), ['shop', 'shop/orders', 'shop/carts'], all);
    answers(DB, ['s6'], ['shop', 'shop/carts'], all);
    answers(DB, keys.slice(7, 9), ['shop', 'shop/orders'], all);
    answers(DB, keys.slice(9, 12), ['shop'], all);
    answers(DB, keys.slice(12), ['shop', 'shop/orders'], ['shop/orders', 'shop/tax']);
    // Tax: four of Orders' threads among its six, under SHARED_MATCH.
    DB.sqlite.exec(`INSERT OR IGNORE INTO thread_areas (thread, area, p) VALUES
      ('s12', 'shop/tax', 0.9), ('s13', 'shop/tax', 0.9), ('s14', 'shop/tax', 0.9), ('s15', 'shop/tax', 0.9),
      ('s9', 'shop/tax', 0.9), ('s10', 'shop/tax', 0.9)`);
    const merges = await mergeSuggestions(env, await treeRows(env));
    // 6 of Carts' 7 (0.86), though by Jaccard (6 of 17) they would not be.
    assert.deepEqual(merges, [{
      from: 'shop/carts', into: 'shop/orders', by: 'shared', score: 0.86, fromTeam: 'edge', intoTeam: 'admin',
    }]);
  });

  it('puts a split\'s parts under their topic, and the catalog\'s proposals apart', async () => {
    const DB = db();
    const env = { DB };
    await compile(env, 'edge', [['cdn', AREA('CDN')], ['cdn/purges', TOPIC('Purges')], ['cdn/purges/keys', DRAFT('Keys')]]);
    threads(DB, ['k0', 'k1']);
    DB.sqlite.exec(`INSERT INTO topic_writes (team, path, action, at, done_at, split) VALUES
      ('edge', 'cdn/purges/keys', 'draft', '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z', 'cdn/purges');
      INSERT INTO topic_splits (map, kind, path, threads, customers, why, k, found_at)
      VALUES (2, 'topic', 'cdn/purges', 40, 9, '["threads","share"]', 2, '2026-12-07T00:00:00Z');
      INSERT INTO topic_candidates (map, cluster, area, kind, target, threads, customers, name, what, path, state, found_at)
      VALUES (2, 30, 'cdn/purges', 'split', 'cdn/purges', '["k1"]', 1, 'Errors', 'purge errors', 'cdn/purges/errors', 'checked', 'x'),
        (2, 31, '', 'feature', 'edge/thing', '["k0","k1"]', 2, NULL, NULL, NULL, 'proposed', 'x'),
        (2, 32, 'cdn', 'product', 'tech:edge/thing', '["k1"]', 1, NULL, NULL, NULL, 'proposed', 'x'),
        (2, 33, '', 'feature', 'edge/thing', '["k0"]', 1, NULL, NULL, NULL, 'once', 'x');
      INSERT INTO tech_stack (team, tech, name, description, product, enabled, path)
      VALUES ('edge', 'edge/thing', 'Thing', 'the thing', 'Things', 1, 'products/edge/thing.md');`);
    const out = await proposedTopics(env, as(ADMIN));
    assert.equal(out.drafts.find((d) => d.id === 'cdn/purges/keys').split, 'cdn/purges');
    const [s] = out.splits;
    assert.equal(s.path, 'cdn/purges');
    // Its reasons as src/topicsplit.js writes them, a list of ids: not their indexes ("0").
    assert.deepEqual(s.why, ['threads', 'share']);
    assert.deepEqual(s.drafts, ['cdn/purges/keys']);
    // A part still to be written: the split waits on the system, nothing to decide yet.
    assert.deepEqual(s.decision, { state: 'gathering', waiting: 'parts being written', prepared: null });
    assert.deepEqual(s.parts.map((p) => [p.name, p.state, p.threads]), [['Errors', 'checked', 1]]);
    // Two maps in a row only (`proposed`), each of its technology and its catalog's team.
    assert.deepEqual(out.features.map((f) => [f.kind, f.tech, f.name, f.teams, f.threads]), [
      ['feature', 'edge/thing', 'Thing', ['edge'], 2], ['product', 'edge/thing', 'Thing', ['edge'], 1],
    ]);
    assert.equal(out.features[0].examples.length, 2);
    // No prepared change yet: the agent prepares it, and it is no decision until then.
    assert.deepEqual(out.features.map((f) => f.decision), [
      { state: 'gathering', waiting: 'agent is preparing it', prepared: null },
      { state: 'gathering', waiting: 'agent is preparing it', prepared: null },
    ]);
    assert.equal(out.drafts.find((d) => d.id === 'cdn/purges/keys').decision.state, 'ready');
    // With one prepared (by its key), that one is ready, with it.
    const prepared = new Map([[decisionKey('catalog', out.features[0]), {
      at: '2026-12-08T00:00:00Z', by: 'agent:edge', summary: 'Make it a Feature.', change: { kind: 'feature', name: 'Bit', of: 'Thing' }, commit: null,
    }]]);
    const again = await proposedTopics(env, as(ADMIN), { prepared });
    assert.equal(again.features[0].decision.state, 'ready');
    assert.equal(again.features[0].decision.prepared.change.of, 'Thing');
    assert.equal(again.features[1].decision.state, 'gathering');
  });

  it('reads a split\'s reasons as a list of ids, and as the objects of rows from before', () => {
    assert.deepEqual(splitReasons('["share"]'), ['share']);
    assert.deepEqual(splitReasons('["share","cohesion"]'), ['share', 'cohesion']);
    assert.deepEqual(splitReasons('{"threads":true,"covered":true,"share":false}'), ['threads', 'covered']);
    assert.deepEqual(splitReasons(['threads']), ['threads']);
    for (const none of [null, '', 'not json', '3', '[1,2]']) {
      assert.deepEqual(splitReasons(none), [], String(none));
    }
  });

  it('says which item is a person\'s to decide now, and what the others wait for', () => {
    const part = (state) => ({ state, threads: 3, customers: 1 });
    const split = (parts, drafts = []) => decisionOf('split', { path: 'cdn', parts, drafts });
    // A split: a part waiting for other splits, or for one more map, waits; its written parts
    // with nothing else to come are a person's.
    assert.deepEqual(split([part('later')]), { state: 'gathering', waiting: 'waiting for other splits', prepared: null });
    assert.equal(split([part('waiting')]).waiting, 'waiting for other splits');
    assert.equal(split([part('once'), part('once')]).waiting, 'needs one more map');
    assert.equal(split([part('once'), part('named')], ['cdn/a']).waiting, 'parts being written');
    assert.equal(split([part('no')], ['cdn/a']).state, 'ready');
    assert.deepEqual(split([part('no')]), { state: 'gathering', waiting: 'no part proposed yet', prepared: null });
    // A merge, and one half done, are ready; a draft too, but while its agent reviews it.
    assert.equal(decisionOf('merge', { from: 'cdn/a', into: 'cdn/b' }).state, 'ready');
    assert.equal(decisionOf('half', { team: 'edge', id: 'cdn/a' }).state, 'ready');
    assert.equal(decisionOf('draft', { id: 'cdn/a' }).state, 'ready');
    assert.deepEqual(decisionOf('draft', { id: 'cdn/a', review: { state: 'open' } }), {
      state: 'gathering', waiting: 'agent is reviewing it', prepared: null,
    });
    // A catalog or balance proposal: the agent's prepared change makes it a decision, and a run
    // that failed (no summary, or no change) is none: it stays gathering, to be prepared again.
    const ok = { summary: 'Merge them.', change: { kind: 'merge', from: 'cdn/a', into: 'cdn/b' }, by: 'agent:edge' };
    assert.equal(decisionOf('catalog', { key: 'feature:1:2', teams: ['edge'] }, { prepared: ok }).state, 'ready');
    // Of a technology no team's catalog has, no agent prepares one: it says so.
    assert.equal(decisionOf('catalog', { key: 'feature:1:2', teams: [] }).waiting, 'in no team\'s catalog');
    const balance = { key: 'balance:split:cdn', state: 'proposed' };
    assert.equal(decisionOf('balance', balance, { prepared: ok }).prepared.summary, 'Merge them.');
    assert.equal(decisionOf('balance', balance).waiting, 'agent is preparing it');
    // A balance proposal of one map, or one waiting on another: gathering, prepared or not.
    assert.equal(decisionOf('balance', { ...balance, state: 'once' }, { prepared: ok }).waiting, 'needs one more map');
    assert.deepEqual(decisionOf('balance', { ...balance, state: 'waiting', waiting: 'its parent splits first' }), {
      state: 'gathering', waiting: 'its parent splits first', prepared: null,
    });
    for (const failed of [{ error: 'timeout' }, { summary: '', change: { kind: 'merge' } }, { summary: 'x' }, null]) {
      assert.deepEqual(decisionOf('catalog', { key: 'feature:1:2', teams: ['edge'] }, { prepared: failed }), {
        state: 'gathering', waiting: 'agent is preparing it', prepared: null,
      });
    }
    assert.deepEqual([
      decisionKey('catalog', { key: 'feature:1:2' }), decisionKey('split', { path: 'cdn' }),
      decisionKey('merge', { from: 'cdn/a', into: 'cdn/b' }), decisionKey('draft', { id: 'cdn/a' }),
    ], ['feature:1:2', 'split:cdn', 'merge:cdn/a>cdn/b', 'draft:cdn/a']);
  });

  it('counts the threads of an individual channel apart as it quotes them: by who may work it', async () => {
    const DB = db();
    const env = { DB };
    threads(DB, ['i0', 'i1'], { individual: true });
    const groups = [{ id: 'p', keys: ['i0', 'i1'] }];
    assert.deepEqual((await examplesOf(env, as(OUTSIDE), groups)).get('p').examples, []);
    assert.equal((await examplesOf(env, as(OUTSIDE), groups)).get('p').unseen, 2);
    assert.equal((await examplesOf(env, as(MEMBER), groups)).get('p').examples.length, 2);
  });

  it('asks who may see a busy individual channel\'s threads by channel, not thread by thread', async () => {
    const reads = async (n) => {
      const DB = db();
      const keys = Array.from({ length: n }, (_, i) => `b${i}`);
      threads(DB, keys, { individual: true });
      let count = 0;
      const counted = {
        ...DB,
        prepare: (sql) => {
          count += 1;
          return DB.prepare(sql);
        },
      };
      const out = (await examplesOf({ DB: counted }, as(OUTSIDE), [{ id: 'p', keys }])).get('p');
      assert.equal(out.unseen, n);
      assert.deepEqual(out.examples, []);
      return count;
    };
    // A dozen threads looked at for examples at most, then the channel: as many reads for 200.
    assert.equal(await reads(200), await reads(20));
  });
});

describe('the map and the trends on the tree (src/topicpage.js)', () => {
  it('names each path as its row, says which count, and gives the map\'s threads by path', async () => {
    const DB = db();
    const env = { DB };
    await compile(env, 'admin', [['cdn', AREA('CDN')], ['cdn/purges', TOPIC('Purges')], ['seo', AREA('SEO')]]);
    await compile(env, 'edge', [['cdn/purges/keys', DRAFT('Keys')], ['cdn/old', TOPIC('Old', 'status: retired\n')],
      ['seo/maps', TOPIC('Maps')], ['seo/maps/x', TOPIC('X')]]);
    threads(DB, ['k0', 'k1']);
    answers(DB, ['k0'], ['cdn', 'cdn/purges', 'cdn/purges/keys', 'cdn/old']);
    const tree = await topicTree(env, ['k0', 'k1']);
    const by = Object.fromEntries(tree.paths.map((p) => [p.id, p]));
    // A retired topic is no bubble; a draft is one, counted nowhere until it is confirmed.
    assert.equal(by['cdn/old'], undefined);
    assert.equal(by['cdn/purges/keys'].counted, false);
    assert.equal(by['cdn/purges'].counted, true);
    assert.deepEqual(tree.threads.k0.map((i) => tree.paths[i].id), ['cdn', 'cdn/purges', 'cdn/purges/keys']);
    assert.equal(tree.threads.k1, undefined);
  });

  it('reads an address of a cluster as the file it matched, where the path is now', async () => {
    const DB = db();
    const env = { DB };
    await compile(env, 'edge', [['cdn', AREA('CDN')], ['cdn/purges', TOPIC('Purges', 'moved_from: [cdn/stale]\n')], ['cdn/loops', DRAFT('Loops')]]);
    DB.sqlite.exec(`INSERT INTO topic_maps (id, built_at, built_by, threads, k, map, reconciled_at) VALUES (5, 'x', 'cron', 1, 3, '{}', 'x');
      INSERT INTO topic_matches (map, cluster, path, by, score) VALUES (5, 0, 'cdn/stale', 'answers', 0.7),
        (5, 1, 'cdn/gone', 'centre', 0.9), (4, 0, 'cdn/purges', 'answers', 0.8);
      INSERT INTO topic_candidates (map, cluster, area, kind, threads, path, state, found_at)
      VALUES (5, 2, 'cdn', 'topic', '[]', 'cdn/loops', 'written', 'x');`);
    // cdn/stale moved to cdn/purges; cdn/gone is no team's; map 4 is not kept.
    assert.deepEqual(await clusterPaths(env), {
      5: { 0: { path: 'cdn/purges', by: 'answers' }, 2: { path: 'cdn/loops', by: 'draft' } },
    });
  });

  it('records which file each cluster matched, inside one too', () => {
    const files = [{
      path: 'cdn/purges', status: 'confirmed', yes: new Set(['a', 'b', 'c', 'd', 'e']), asked: 10, due: 10,
    }];
    const threadsOf = new Map(['a', 'b', 'c', 'd', 'e', 'f'].map((k) => [k, { area: 'cdn', org: k }]));
    const { matches } = reconcile({
      clusters: [
        { id: 0, area: 'cdn', keys: ['a', 'b', 'c', 'd'] },
        { id: 1, area: 'cdn', keys: ['a', 'b', 'f'] },
      ],
      threads: threadsOf,
      files,
    });
    assert.deepEqual(matches.map((m) => [m.id, m.path, m.by]), [[0, 'cdn/purges', 'answers'], [1, 'cdn/purges', 'covered']]);
  });

  it('marks when a topic was born, confirmed, split, merged or retired, and when Clef\'s questions changed', async () => {
    const DB = db();
    const env = { DB };
    await compile(env, 'edge', [
      ['cdn', AREA('CDN')],
      ['cdn/purges', TOPIC('Purges', 'moved_from: [cdn/stale, seo/purges]\nconfirmed: { by: lee@staff.example, at: 2026-11-10T00:00:00Z, via: follow }\n')],
      ['cdn/old', TOPIC('Old', 'status: retired\n')],
    ]);
    DB.sqlite.exec(`INSERT INTO topic_writes (team, path, action, at, done_at, split) VALUES
      ('edge', 'cdn/purges/keys', 'draft', 'x', '2026-11-20T00:00:00Z', 'cdn/purges');`);
    // The compiles above are the log's first rows: no change. Then one of the catalog's.
    DB.sqlite.exec("INSERT INTO taxonomy_changes (team, at, tech, areas) SELECT team, '2026-11-25T00:00:00Z', 'other', areas FROM taxonomy_changes WHERE team = 'edge' ORDER BY id DESC LIMIT 1");
    const events = await taxonomyEvents(env, '2026-01-01');
    const kinds = events.map((e) => [e.kind, e.path || e.team, e.other || null]);
    for (const k of [['confirmed', 'cdn/purges', null], ['born', 'cdn/purges/keys', null],
      ['split', 'cdn/purges', 'cdn/purges/keys'], ['merged', 'cdn/purges', 'cdn/stale'],
      ['moved', 'cdn/purges', 'seo/purges'], ['retired', 'cdn/old', null], ['catalog', 'edge', null]]) {
      assert.ok(kinds.some((x) => JSON.stringify(x) === JSON.stringify(k)), JSON.stringify(k));
    }
    assert.ok(!kinds.some(([k]) => k === 'areas'));
  });

  it('logs a compile only when what Clef is asked changed', async () => {
    const DB = db();
    const env = { DB };
    const rows = (what) => [{
      tech: 'x/y', name: 'Y', description: what, enabled: true, path: 'products/x/y.md',
    }];
    const store = (what, tree) => storeCatalog(env, { team: 'edge', repo: 'kb-team-edge' }, {
      rows: rows(what), moves: [], areas: compileAreas(tree.map(([p, t]) => ({ path: `areas/${p}.md`, text: t }))),
    });
    const n = () => DB.sqlite.prepare('SELECT COUNT(*) AS n FROM taxonomy_changes').get().n;
    await store('the y', [['cdn', AREA('CDN')]]);
    await store('the y', [['cdn', AREA('CDN')]]);
    assert.equal(n(), 1);
    // A draft is asked in calls of its own: no change of what counts.
    await store('the y', [['cdn', AREA('CDN')], ['cdn/d', DRAFT('D')]]);
    assert.equal(n(), 1);
    await store('the y, and more', [['cdn', AREA('CDN')], ['cdn/d', DRAFT('D')]]);
    await store('the y, and more', [['cdn', AREA('CDN')], ['cdn/d', TOPIC('D')]]);
    assert.equal(n(), 3);
  });
});

describe('the customers\' overviews\' topics (src/areas.js countedTopic)', () => {
  it('are the confirmed topics under counted areas, not their parts, nor drafts', async () => {
    const DB = db();
    const env = { DB };
    await compile(env, 'edge', [['cdn', AREA('CDN')], ['cdn/a', TOPIC('A')], ['cdn/a/p', TOPIC('P')], ['cdn/d', DRAFT('D')],
      ['old', AREA('Old').replace('---\n\n', 'status: retired\n---\n\n')], ['old/t', TOPIC('T')]]);
    threads(DB, ['k0']);
    answers(DB, ['k0'], ['cdn', 'cdn/a', 'cdn/a/p', 'cdn/d', 'old', 'old/t', 'cdn/none']);
    const { results } = await DB.prepare(`SELECT area FROM thread_areas a WHERE ${countedTopic('a.area')}`).all();
    assert.deepEqual(results.map((r) => r.area), ['cdn/a']);
  });
});

describe('Move under and Merge into (src/topicsapi.js)', { skip: !hasGit() && 'git is not installed' }, () => {
  it('moves and merges a topic in one write each, as the admin team and the team\'s managers may', async () => {
    const srv = await gitServer();
    try {
      const DB = db();
      for (const t of ['admin', 'edge']) {
        srv.create(`kb-team-${t}`);
      }
      const e = { DB, ARTIFACTS: srv.artifacts, STAFF_DOMAINS: 'staff.example' };
      const admin = as(ADMIN);
      const lead = as(LEAD, 'manager');
      const post = (me, path, body) => call(e, me, 'POST', path, body);
      await call(e, admin, 'POST', '/api/areas', {
        team: 'admin', id: 'cdn', title: 'CDN', what: 'the CDN',
      });
      await call(e, admin, 'POST', '/api/areas', {
        team: 'admin', id: 'seo', title: 'SEO', what: 'search',
      });
      for (const [id, title, status] of [['cdn/loops', 'Loops', 'draft'], ['cdn/chains', 'Chains', 'draft'],
        ['cdn/purges', 'Purges', 'confirmed'], ['cdn/purges/keys', 'Keys', 'draft']]) {
        // eslint-disable-next-line no-await-in-loop
        assert.equal((await call(e, lead, 'POST', '/api/areas', {
          team: 'edge', id, title, what: title.toLowerCase(), status,
        })).status, 200);
      }
      threads(DB, ['k0', 'k1']);
      answers(DB, ['k0'], ['cdn', 'cdn/chains']);
      answers(DB, ['k1'], ['cdn', 'cdn/loops']);
      DB.sqlite.exec(`INSERT INTO person_follows_by (person, kind, target, added_at)
          VALUES (3, 'area', 'cdn/chains', '2026-12-01T00:00:00Z');
        INSERT INTO topic_centres (path, threads, customers) VALUES ('cdn/loops', 9, 4), ('cdn/chains', 5, 2);
        INSERT INTO topic_checks (path, map, cluster, own, others, pass, at)
          VALUES ('cdn/loops', 1, 1, '7/8', '1/8', 1, 'x');
        INSERT INTO topic_writes (id, team, path, action, at, done_at)
          VALUES (7, 'edge', 'cdn/loops', 'draft', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
        INSERT INTO topic_reviews (write_id, team, repo, path, action, started_at, ended_at, outcome,
          note, agent_commit, changed) VALUES (7, 'edge', 'kb-team-edge', 'cdn/loops', 'draft', 'x',
          '2026-12-01T01:00:00Z', 'done', 'Asks about both hosts now.', 'abc123', '["question"]');`);
      // The cron wrote it; Lee's own edit since (the file's changed_by) makes it no less its find.
      const before = (await proposedTopics(e, lead)).drafts.find((d) => d.id === 'cdn/loops');
      assert.equal(before.by, 'inbox');
      assert.equal(before.who, 'Lee');
      assert.deepEqual(before.found, { threads: 9, customers: 4, at: '2026-12-01T00:00:00Z' });
      // A member may not; nor a topic with parts under it, nor under itself, nor onto a path.
      assert.equal((await post(as(MEMBER), '/api/areas/move', { team: 'edge', id: 'cdn/loops', under: 'seo' })).status, 403);
      assert.equal((await post(lead, '/api/areas/move', { team: 'edge', id: 'cdn/purges', under: 'seo' })).status, 409);
      assert.equal((await post(lead, '/api/areas/move', { team: 'edge', id: 'cdn', under: 'seo' })).status, 400);
      assert.equal((await post(lead, '/api/areas/move', { team: 'edge', id: 'cdn/loops', under: 'cdn' })).status, 400);
      assert.equal((await post(lead, '/api/areas/move', { team: 'edge', id: 'cdn/loops', under: 'nowhere' })).status, 400);
      // Moved: one commit, the old file gone, the new one listing the old path; its centre and
      // check with it, and Clef's answers by the compile.
      let r = await post(lead, '/api/areas/move', { team: 'edge', id: 'cdn/loops', under: 'seo' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.path, 'seo/loops');
      assert.throws(() => srv.show('kb-team-edge', 'areas/cdn/loops.md'));
      assert.match(srv.show('kb-team-edge', 'areas/seo/loops.md'), /moved_from: \[cdn\/loops\]/);
      assert.match(srv.show('kb-team-edge', 'areas/seo/loops.md'), /status: draft/);
      assert.deepEqual(DB.sqlite.prepare("SELECT path FROM topic_centres WHERE path LIKE '%loops'").all().map((x) => x.path), ['seo/loops']);
      assert.deepEqual(DB.sqlite.prepare('SELECT path FROM topic_checks').all().map((x) => x.path), ['seo/loops']);
      assert.deepEqual(DB.sqlite.prepare("SELECT area FROM thread_areas WHERE thread = 'k1' ORDER BY area").all().map((x) => x.area), ['cdn', 'seo/loops']);
      // Where it went, still the inbox's find, with its counts, its check and its review.
      const moved = (await proposedTopics(e, lead)).drafts.find((d) => d.id === 'seo/loops');
      assert.equal(moved.by, 'inbox');
      assert.deepEqual(moved.found, { threads: 9, customers: 4, at: '2026-12-01T00:00:00Z' });
      assert.equal(moved.check.own, '7/8');
      assert.equal(moved.review.note, 'Asks about both hosts now.');
      assert.equal(moved.review.commit, 'abc123');
      // And in the panel's list of the areas (`found`, `review` of GET /api/topics).
      const listed = (await call(e, lead, 'GET', '/api/topics')).body.areas.find((a) => a.id === 'seo/loops');
      assert.equal(listed.found.threads, 9);
      assert.equal(listed.review.commit, 'abc123');
      // Merged into a topic beside it: its file gone, its paths in the other's, its follows there.
      assert.equal((await post(lead, '/api/areas/merge', { team: 'edge', id: 'cdn/chains', into: 'seo/loops' })).status, 400);
      r = await post(lead, '/api/areas/merge', { team: 'edge', id: 'cdn/chains', into: 'cdn/purges' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.throws(() => srv.show('kb-team-edge', 'areas/cdn/chains.md'));
      assert.match(srv.show('kb-team-edge', 'areas/cdn/purges.md'), /moved_from: \[cdn\/chains\]/);
      assert.deepEqual(DB.sqlite.prepare('SELECT target FROM person_follows_by WHERE person = 3').all().map((x) => x.target), ['cdn/purges']);
      assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS n FROM topic_centres WHERE path = 'cdn/chains'").get().n, 0);
      // Into another knowledge base's topic: no one write can, so none.
      await call(e, admin, 'POST', '/api/areas', {
        team: 'admin', id: 'cdn/edge', title: 'Edge', what: 'edge', status: 'draft',
      });
      assert.equal((await post(admin, '/api/areas/merge', { team: 'admin', id: 'cdn/edge', into: 'cdn/purges' })).status, 409);
    } finally {
      await srv.close();
    }
  });

  /**
   * Two knowledge bases, a topic of each under the admin team's CDN: the admin team's Edge
   * (confirmed by Ada on the page) and Edge ops' Purges (confirmed, no stamp), Mo following both,
   * Edge ops following Edge, and a thread in each and one in both.
   */
  async function twoBases(srv) {
    const DB = db();
    for (const t of ['admin', 'edge']) {
      srv.create(`kb-team-${t}`);
    }
    const e = { DB, ARTIFACTS: srv.artifacts, STAFF_DOMAINS: 'staff.example' };
    const admin = as(ADMIN);
    await call(e, admin, 'POST', '/api/areas', {
      team: 'admin', id: 'cdn', title: 'CDN', what: 'the CDN',
    });
    await call(e, admin, 'POST', '/api/areas', {
      team: 'admin', id: 'cdn/edge', title: 'Edge', what: 'edge rules', status: 'draft',
    });
    await call(e, admin, 'PUT', '/api/areas', {
      team: 'admin', id: 'cdn/edge', status: 'confirmed', from: 'draft',
    });
    await call(e, as(LEAD, 'manager'), 'POST', '/api/areas', {
      team: 'edge', id: 'cdn/purges', title: 'Purges', what: 'purges',
    });
    threads(DB, ['k0', 'k1', 'k2']);
    answers(DB, ['k0'], ['cdn', 'cdn/edge']);
    answers(DB, ['k1'], ['cdn', 'cdn/edge', 'cdn/purges']);
    answers(DB, ['k2'], ['cdn', 'cdn/purges']);
    DB.sqlite.exec(`INSERT INTO person_follows_by (person, kind, target, added_at)
        VALUES (3, 'area', 'cdn/edge', 'x'), (3, 'area', 'cdn/purges', 'x');
      INSERT INTO team_follows_by (team, kind, target, added_at) VALUES ('edge', 'area', 'cdn/edge', 'x');
      INSERT INTO topic_centres (path, threads, customers) VALUES ('cdn/edge', 3, 1);`);
    const q = (sql) => DB.sqlite.prepare(sql).all();
    const state = () => ({
      follows: q("SELECT person AS who, target FROM person_follows_by WHERE kind = 'area' UNION ALL SELECT team, target FROM team_follows_by ORDER BY 1, 2")
        .map((r) => `${r.who}:${r.target}`),
      areas: q("SELECT thread, area FROM thread_areas WHERE area LIKE 'cdn/%' ORDER BY 1, 2").map((r) => `${r.thread}:${r.area}`),
    });
    return {
      DB, e, admin, state,
    };
  }

  it('merges a topic into another knowledge base\'s in two writes, its file first, for who may write both', async () => {
    const srv = await gitServer();
    try {
      const {
        DB, e, admin, state,
      } = await twoBases(srv);
      const body = {
        team: 'admin', id: 'cdn/edge', into: 'cdn/purges', intoTeam: 'edge',
      };
      // Edge ops' manager may not write the admin team's knowledge base.
      assert.equal((await call(e, as(LEAD, 'manager'), 'POST', '/api/areas/merge', body)).status, 403);
      const order = [];
      const { KB_IO } = await import('../src/topicconfirm.js');
      const io = {
        read: KB_IO.read,
        write: (env, repo, changes, options) => {
          order.push(`${repo} ${changes.map((c) => (c.delete ? `-${c.path}` : c.path)).join(' ')}`);
          return KB_IO.write(env, repo, changes, options);
        },
      };
      const r = await mergeArea(e, admin, body, io);
      assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
      // The merged file deleted first, then the target written: each its knowledge base's commit.
      assert.deepEqual(order, ['kb-team-admin -areas/cdn/edge.md', 'kb-team-edge areas/cdn/purges.md']);
      assert.throws(() => srv.show('kb-team-admin', 'areas/cdn/edge.md'));
      const purges = srv.show('kb-team-edge', 'areas/cdn/purges.md');
      assert.match(purges, /moved_from: \[cdn\/edge\]/);
      // Purges had no stamp: it takes Edge's, Ada's on the page.
      assert.match(purges, /confirmed: \{ by: ada@staff\.example, at: \S+, via: page \}/);
      // The follows moved once (Mo followed both: one follow), Clef's answers with them.
      assert.deepEqual(state(), {
        follows: ['3:cdn/purges', 'edge:cdn/purges'],
        areas: ['k0:cdn/purges', 'k1:cdn/purges', 'k2:cdn/purges'],
      });
      assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS n FROM topic_centres WHERE path = 'cdn/edge'").get().n, 0);
      assert.ok(DB.sqlite.prepare('SELECT done_at FROM topic_merges').get().done_at);
      assert.deepEqual((await call(e, admin, 'GET', '/api/topics/proposed')).body.merging, []);
    } finally {
      await srv.close();
    }
  });

  it('leaves a merge whose second write failed safe, shown, and finished by merging again', async () => {
    const srv = await gitServer();
    try {
      const {
        e, admin, state,
      } = await twoBases(srv);
      const before = state();
      const { KB_IO } = await import('../src/topicconfirm.js');
      const failing = {
        read: KB_IO.read,
        write: (env, repo, changes, options) => (repo === 'kb-team-edge' ? { error: 'unreachable' }
          : KB_IO.write(env, repo, changes, options)),
      };
      const body = {
        team: 'admin', id: 'cdn/edge', into: 'cdn/purges', intoTeam: 'edge',
      };
      const r = await mergeArea(e, admin, body, failing);
      assert.equal(r.status, 400);
      assert.match((await r.json()).error, /Half merged/);
      // Its file is gone, the target not written; its threads and follows keep their rows.
      assert.throws(() => srv.show('kb-team-admin', 'areas/cdn/edge.md'));
      assert.doesNotMatch(srv.show('kb-team-edge', 'areas/cdn/purges.md'), /moved_from/);
      assert.deepEqual(state(), before);
      // The page shows it, counted; and no follow of the old path is taken meanwhile.
      const { merging } = (await call(e, admin, 'GET', '/api/topics/proposed')).body;
      assert.deepEqual(merging.map((m) => [m.team, m.id, m.intoTeam, m.into, m.threads,
        m.follows]), [
        ['admin', 'cdn/edge', 'edge', 'cdn/purges', 2, 2],
      ]);
      assert.notEqual((await setPersonFollowBy(e, {
        person: 4, kind: 'area', target: 'cdn/edge', follow: true,
      })).ok, true);
      // Merged again: the second write and the rest, from the merge's row.
      const again = await mergeArea(e, admin, body);
      assert.equal(again.status, 200, JSON.stringify(await again.clone().json()));
      assert.match(srv.show('kb-team-edge', 'areas/cdn/purges.md'), /moved_from: \[cdn\/edge\]/);
      assert.deepEqual(state().follows, ['3:cdn/purges', 'edge:cdn/purges']);
      assert.deepEqual((await call(e, admin, 'GET', '/api/topics/proposed')).body.merging, []);
    } finally {
      await srv.close();
    }
  });

  it('finishes a merge the target\'s compile only mapped, once the merged topic\'s compile caught up', async () => {
    // TopicMerge.tla's BrokenLate: a compile of an older commit of the admin team's knowledge base
    // puts cdn/edge back between the deletion's compile and the target's.
    const srv = await gitServer();
    try {
      const {
        DB, e, admin, state,
      } = await twoBases(srv);
      const { KB_IO } = await import('../src/topicconfirm.js');
      const old = DB.sqlite.prepare("SELECT * FROM areas WHERE team = 'admin' AND id = 'cdn/edge'").get();
      const late = {
        read: KB_IO.read,
        write: async (env, repo, changes, options) => {
          if (repo === 'kb-team-edge') {
            const cols = Object.keys(old);
            DB.sqlite.prepare(`INSERT INTO areas (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
              .run(...cols.map((c) => old[c]));
          }
          return KB_IO.write(env, repo, changes, options);
        },
      };
      const body = {
        team: 'admin', id: 'cdn/edge', into: 'cdn/purges', intoTeam: 'edge',
      };
      const r = await mergeArea(e, admin, body, late);
      assert.equal(r.status, 202);
      assert.equal((await r.json()).half, true);
      // Only mapped: the move is the team's, nothing under the old path moved.
      assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS n FROM topic_moves WHERE team = 'edge' AND old = 'cdn/edge'").get().n, 1);
      assert.ok(state().follows.includes('3:cdn/edge'));
      // Back in D1's tree, it is followed by nobody new all the same.
      assert.notEqual((await setPersonFollowBy(e, {
        person: 4, kind: 'area', target: 'cdn/edge', follow: true,
      })).ok, true);
      // The cron's compile of the head takes it out again; merged again, the rest is moved.
      DB.sqlite.exec("DELETE FROM areas WHERE team = 'admin' AND id = 'cdn/edge'");
      const again = await mergeArea(e, admin, body);
      assert.equal(again.status, 200, JSON.stringify(await again.clone().json()));
      assert.deepEqual(state(), {
        follows: ['3:cdn/purges', 'edge:cdn/purges'],
        areas: ['k0:cdn/purges', 'k1:cdn/purges', 'k2:cdn/purges'],
      });
    } finally {
      await srv.close();
    }
  });

  it('writes nothing when the merged file cannot be read, a merge left open or not', async () => {
    const srv = await gitServer();
    try {
      const {
        DB, e, admin, state,
      } = await twoBases(srv);
      // A first try whose delete never landed: its row open, no deleted_at, the file still there.
      DB.sqlite.exec(`INSERT INTO topic_merges (team, path, into_team, into_path, name, status, by, at)
        VALUES ('admin', 'cdn/edge', 'edge', 'cdn/purges', 'Edge', 'confirmed', 'ada@staff.example', 'x')`);
      const before = state();
      const purges = srv.show('kb-team-edge', 'areas/cdn/purges.md');
      const { KB_IO } = await import('../src/topicconfirm.js');
      const writes = [];
      const io = {
        read: (env, repo, path) => (repo === 'kb-team-admin' ? Promise.reject(new Error('timed out'))
          : KB_IO.read(env, repo, path)),
        write: (...args) => {
          writes.push(args[1]);
          return KB_IO.write(...args);
        },
      };
      const r = await mergeArea(e, admin, {
        team: 'admin', id: 'cdn/edge', into: 'cdn/purges', intoTeam: 'edge',
      }, io);
      assert.equal(r.status, 503);
      assert.match((await r.json()).error, /try again/);
      assert.deepEqual(writes, []);
      assert.equal(srv.show('kb-team-edge', 'areas/cdn/purges.md'), purges);
      assert.equal(DB.sqlite.prepare('SELECT deleted_at FROM topic_merges').get().deleted_at, null);
      assert.deepEqual(state(), before);
      // Still a topic to follow.
      assert.equal((await setPersonFollowBy(e, {
        person: 4, kind: 'area', target: 'cdn/edge', follow: true,
      })).ok, true);
    } finally {
      await srv.close();
    }
  });

  it('confirms a draft a confirmed topic is merged into, and refuses a path another team has too', async () => {
    const srv = await gitServer();
    try {
      const { e, admin } = await twoBases(srv);
      await call(e, admin, 'POST', '/api/areas', {
        team: 'edge', id: 'cdn/loops', title: 'Loops', what: 'loops', status: 'draft',
      });
      await call(e, admin, 'POST', '/api/areas', {
        team: 'edge', id: 'cdn/edge', title: 'Edge too', what: 'edge', status: 'draft',
      });
      const r = await mergeArea(e, admin, {
        team: 'admin', id: 'cdn/edge', into: 'cdn/loops', intoTeam: 'edge',
      });
      assert.equal(r.status, 409);
      assert.match((await r.json()).error, /edge's knowledge base has cdn\/edge too/);
      await call(e, admin, 'DELETE', '/api/areas', { team: 'edge', id: 'cdn/edge' });
      const ok = await mergeArea(e, admin, {
        team: 'admin', id: 'cdn/edge', into: 'cdn/loops', intoTeam: 'edge',
      });
      assert.equal(ok.status, 200, JSON.stringify(await ok.clone().json()));
      const loops = srv.show('kb-team-edge', 'areas/cdn/loops.md');
      assert.doesNotMatch(loops, /status: draft/);
      assert.match(loops, /confirmed: \{ by: ada@staff\.example/);
    } finally {
      await srv.close();
    }
  });

  it('answers a 409 when the file changed between its read and its write, and writes nothing', async () => {
    const srv = await gitServer();
    try {
      const DB = db();
      for (const t of ['admin', 'edge']) {
        srv.create(`kb-team-${t}`);
      }
      const e = { DB, ARTIFACTS: srv.artifacts, STAFF_DOMAINS: 'staff.example' };
      const lead = as(LEAD, 'manager');
      await call(e, as(ADMIN), 'POST', '/api/areas', {
        team: 'admin', id: 'cdn', title: 'CDN', what: 'the CDN',
      });
      for (const [id, title] of [['cdn/a', 'A'], ['cdn/b', 'B']]) {
        // eslint-disable-next-line no-await-in-loop
        await call(e, lead, 'POST', '/api/areas', {
          team: 'edge', id, title, what: title, status: 'draft',
        });
      }
      // A follow's confirmation (or the cron) lands between the merge's read and its write.
      const { KB_IO } = await import('../src/topicconfirm.js');
      const io = {
        read: KB_IO.read,
        write: (env, repo, changes, options) => {
          srv.commitElsewhere('kb-team-edge', 'areas/cdn/b.md', srv.show('kb-team-edge', 'areas/cdn/b.md').replace('status: draft\n', ''));
          return KB_IO.write(env, repo, changes, options);
        },
      };
      const r = await mergeArea(e, lead, { team: 'edge', id: 'cdn/a', into: 'cdn/b' }, io);
      assert.equal(r.status, 409);
      assert.match(srv.show('kb-team-edge', 'areas/cdn/a.md'), /title: A/);
      assert.doesNotMatch(srv.show('kb-team-edge', 'areas/cdn/b.md'), /moved_from/);
    } finally {
      await srv.close();
    }
  });
});
