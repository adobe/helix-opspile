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

// The balance engine (docs/models/TopicBalance.tla). Made-up areas, topics, customers and threads.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { d1 } from './d1.js';
import {
  alikeOf, balanceKey, balanceLevel, balanceMap, balanceProposals, dismissBalance, evenness,
  leanOf, mergeScore, OPTIMUM, planBalance, pressureOf, splitScore,
} from '../src/topicbalance.js';
import { balanceProposals as decisionSources } from '../src/topicdecisions.js';
import { proposedTopics } from '../src/topicpage.js';
import { dismissBalanceApi } from '../src/topicsapi.js';
import { splitMap, splitReasons, SPLIT_SHARE } from '../src/topicsplit.js';
import { dryRun, syntheticTree } from '../scripts/topic-balance-dryrun.mjs';

const NOW = new Date('2026-12-14T12:00:00.000Z');
const ADMIN = {
  id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: [{ slug: 'admin', role: 'member' }],
};
const MEMBER = {
  id: 3, email: 'mo@staff.example', name: 'Mo', staff: 1, teams: [{ slug: 'edge', role: 'member' }],
};
const LEAD = {
  id: 2, email: 'lee@staff.example', name: 'Lee', staff: 1, teams: [{ slug: 'edge', role: 'manager' }],
};

/** Items of `sizes` threads each, apart (no thread in two, no centre). */
const items = (sizes) => {
  let next = 0;
  return sizes.map((n, i) => ({
    path: `a/t${i}`,
    idx: Array.from({ length: n }, () => {
      next += 1;
      return next;
    }),
    cohesion: 0.5,
    centre: null,
  }));
};

describe('the pressure toward twelve', () => {
  it('is nought at twelve, as hard toward merges at 24 as toward splits at six, and bounded', () => {
    assert.equal(pressureOf(OPTIMUM), 0);
    assert.equal(pressureOf(24), -pressureOf(6));
    assert.ok(pressureOf(1000) < 1 && pressureOf(0) === -1);
    assert.equal(leanOf(12), 1);
    assert.ok(leanOf(3) < 0.5 && leanOf(24) > 1.5);
  });

  it('scores a split by size over the target, a merge by size under it, both by the count', () => {
    // Twice the target at twelve: a split; the same item among 24 is not.
    assert.equal(splitScore({ size: 200, target: 100, n: 12 }), 1);
    assert.ok(splitScore({ size: 200, target: 100, n: 24 }) < 1);
    assert.ok(splitScore({ size: 130, target: 100, n: 6 }) >= 1);
    // Half the target together at twelve: a merge; among 36, at the target.
    assert.equal(mergeScore({ size: 50, target: 100, n: 12 }), 1);
    assert.ok(mergeScore({ size: 100, target: 100, n: 36 }) >= 1);
    assert.ok(mergeScore({ size: 50, target: 100, n: 4 }) < 1);
  });

  it('measures evenness by the spread of the sizes and the distance of the count from twelve', () => {
    const even = evenness(Array(12).fill(10));
    assert.deepEqual(even, {
      n: 12, cv: 0, gini: 0, cost: 0,
    });
    const few = evenness([10, 10, 10]);
    assert.equal(few.cost, 4);
    const uneven = evenness([1, 1, 1, 1, 96]);
    assert.ok(uneven.gini > 0.7 && uneven.cv > 1.5);
    assert.equal(evenness([]).n, 0);
  });

  it('calls two siblings alike by the threads Clef put in both, else by their centres', () => {
    const a = { idx: new Set([1, 2, 3, 4, 5, 6]), centre: [1, 0] };
    const b = { idx: new Set([1, 2, 3, 9, 10, 11, 12]), centre: [0, 1] };
    assert.deepEqual(alikeOf(a, b, () => 0), { by: 'shared', score: 0.5 });
    const c = { idx: new Set([20, 21, 22, 23, 24]), centre: [1, 0] };
    assert.equal(alikeOf(a, c, () => 0.3), null);
    assert.deepEqual(alikeOf(a, c, () => 0.65), { by: 'centre', score: 0.65 });
  });
});

describe('a level', () => {
  it('proposes nothing for twelve even items', () => {
    const got = balanceLevel({
      items: items(Array(12).fill(50)), total: 600, split: true, partsOf: () => [[1], [2]],
    });
    assert.deepEqual(got.proposals, []);
    assert.equal(got.pressure, 0);
  });

  it('splits a big item where its parts even the level out, and not where they do not', () => {
    const level = items([400, ...Array(9).fill(50)]);
    const partsOf = (x) => [x.idx.slice(0, 200), x.idx.slice(200)];
    const got = balanceLevel({
      items: level, total: 850, split: true, partsOf,
    });
    const [s] = got.proposals;
    assert.deepEqual([s.kind, s.path, s.why, s.parts.length], ['split', 'a/t0', ['size'], 2]);
    assert.ok(s.after.cost < s.before.cost && got.after.n === 11);
    // Parts of 390 and 10 make the sizes more uneven than the count is brought nearer: none.
    const lopsided = balanceLevel({
      items: level,
      total: 850,
      split: true,
      partsOf: (x) => [x.idx.slice(0, 390), x.idx.slice(390)],
    });
    assert.deepEqual(lopsided.proposals, []);
    // Where its items may not be split beside each other (an area's topics), none either.
    assert.deepEqual(balanceLevel({ items: level, total: 850, partsOf }).proposals, []);
  });

  it('merges small alike siblings, the more of them the harder, into the biggest', () => {
    const level = items([...Array(20).fill(30), 6, 5, 4]);
    const near = new Set(['a/t20', 'a/t21', 'a/t22']);
    level.forEach((x) => {
      Object.assign(x, { centre: near.has(x.path) ? [1, 0] : [0, 1] });
    });
    // The tiny ones are alike each other only.
    const sim = (x, y) => (x[0] === 1 && y[0] === 1 ? 0.9 : 0);
    const got = balanceLevel({
      items: level, total: 625, sim, centreOf: () => [1, 0],
    });
    const merges = got.proposals.filter((p) => p.kind === 'merge');
    assert.equal(merges.length, 1);
    assert.deepEqual([merges[0].into, merges[0].from], ['a/t20', ['a/t21', 'a/t22']]);
    assert.equal(merges[0].key, undefined);
    assert.equal(balanceKey(merges[0]), 'balance:merge:a/t20+a/t21+a/t22');
    // Among four items, the same three tiny ones are not merged: fewer items push toward splits.
    const four = balanceLevel({
      items: level.slice(19), total: 45, sim, centreOf: () => [1, 0],
    });
    assert.deepEqual(four.proposals, []);
  });
});

describe('the synthetic tree (scripts/topic-balance-dryrun.mjs)', () => {
  it('splits the big area, merges the two small alike ones and the tiny topics, and breaks up the area of one topic', () => {
    const { proposals, levels, text } = dryRun();
    const by = (kind) => proposals.filter((p) => p.kind === kind).map((p) => p.key).sort();
    assert.deepEqual(by('split'), ['balance:split:alpha']);
    assert.deepEqual(by('merge'), [
      'balance:merge:beta+gamma', 'balance:merge:kappa/s0+kappa/s1',
      'balance:merge:kappa/s2+kappa/s3', 'balance:merge:kappa/s4+kappa/s5',
    ]);
    assert.deepEqual(by('split-area'), ['balance:split-area:delta']);
    for (const p of proposals) {
      assert.ok(p.after.cost < p.before.cost, p.key);
      assert.equal(p.again, false);
    }
    const areas = levels.find((l) => l.level === '');
    assert.ok(areas.after.cv < areas.before.cv);
    const delta = proposals.find((p) => p.kind === 'split-area');
    assert.deepEqual([delta.level, delta.depth, delta.parts.length, delta.threads], ['delta', 2, 3, 400]);
    assert.match(text, /split alpha into 2 parts/);
    assert.doesNotMatch(text, /org-|thread-/);
  });

  it('proposes again what the map before proposed: a merge by its paths, a split by its parts', () => {
    const tree = syntheticTree();
    const first = planBalance(tree).proposals;
    const previous = new Map(first.map((p) => [p.key, {
      parts: p.parts ? p.parts.map((x) => x.keys) : null,
    }]));
    const again = planBalance({ ...tree, previous }).proposals;
    assert.ok(again.every((p) => p.again));
    // Parts of other threads than the map before's: not the same split.
    const other = new Map([...previous].map(([k, v]) => [k, {
      parts: v.parts && v.parts.map((list) => list.slice(0, 10)),
    }]));
    const moved = planBalance({ ...tree, previous: other }).proposals;
    assert.deepEqual(moved.filter((p) => !p.again).map((p) => p.kind).sort(), [
      'split', 'split-area',
    ]);
  });
});

describe('the split\'s thresholds under the pressure', () => {
  it('split a topic among few siblings sooner, among many later', () => {
    const at = { n: 100, parent: 600, cohesion: 0.5 };
    assert.ok(100 / 600 < SPLIT_SHARE);
    assert.deepEqual(splitReasons(at).why, []);
    assert.deepEqual(splitReasons({ ...at, lean: leanOf(3) }).why, ['share']);
    assert.deepEqual(splitReasons({ ...at, n: 160, lean: leanOf(24) }).why, []);
    assert.deepEqual(splitReasons({ ...at, n: 160 }).why, ['share']);
  });
});

// ---- D1 -------------------------------------------------------------------------------------

/** The synthetic tree's paths as the admin team's files, and its balance's input. */
function world() {
  const DB = d1({ teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge' }] });
  const env = { DB };
  const tree = syntheticTree();
  for (const r of tree.rows) {
    DB.sqlite.prepare(`INSERT INTO areas (team, id, name, what, enabled, path, changed_at, status,
        parent, depth) VALUES ('admin', ?, ?, 'x', 1, ?, ?, 'confirmed', ?, ?)`)
      .run(r.id, r.id.toUpperCase(), `areas/${r.id}.md`, NOW.toISOString(), r.parent, r.depth);
  }
  const input = (previousId = null) => ({ ...tree, previousId, now: NOW });
  const rows = (map) => DB.sqlite.prepare(`SELECT key, kind, state, outcome FROM topic_balance
    WHERE map = ? ORDER BY key`).all(map);
  const states = (map) => Object.fromEntries(rows(map).map((r) => [r.key, r.state]));
  return {
    env, DB, input, rows, states,
  };
}

describe('the balance in D1', () => {
  it('keeps a proposal once, then hands it on (proposed) when the next map makes it too', async () => {
    const {
      env, input, rows, states,
    } = world();
    const first = await balanceMap(env, { id: 6 }, input());
    assert.equal(first.proposals, 6);
    assert.ok(rows(6).every((r) => r.state === 'once'));
    // Run again (the job delivered again): nothing more.
    await balanceMap(env, { id: 6 }, input());
    assert.equal(rows(6).length, 6);
    await balanceMap(env, { id: 7 }, input(6));
    assert.ok(Object.values(states(7)).every((s) => s === 'proposed'));
    // The cron's pick: the newest map's proposed rows.
    const picked = env.DB.sqlite.prepare(`SELECT key, kind, path, into_path, from_paths, parts,
        threads, customers FROM topic_balance
      WHERE state = 'proposed' AND map = (SELECT MAX(map) FROM topic_balance)`).all();
    const merge = picked.find((r) => r.key === 'balance:merge:beta+gamma');
    assert.deepEqual([merge.path, merge.into_path, JSON.parse(merge.from_paths)], ['beta', 'beta', ['gamma']]);
    const split = picked.find((r) => r.kind === 'split');
    assert.deepEqual(JSON.parse(split.parts).map((p) => p.keys.length), [448, 448]);
    // What the prepared decisions' cron reads of each part (src/topicdecisions.js).
    assert.deepEqual(JSON.parse(split.parts).map((p) => p.threads), [448, 448]);
    // The prepared decisions' cron reads them: by key, its parts counted, the owner's team.
    const sources = await decisionSources(env);
    assert.equal(sources.length, 6);
    const alpha = sources.find((x) => x.key === 'balance:split:alpha');
    assert.deepEqual([alpha.subject, alpha.team, alpha.input.move, alpha.input.parts], [
      'balance:split:alpha', 'admin', 'split', [
        { threads: 448, customers: 9 }, { threads: 448, customers: 9 }],
    ]);
    // Map 8 deletes map 6's rows (the maps before the previous one).
    await balanceMap(env, { id: 8 }, input(7));
    assert.equal(rows(6).length, 0);
  });

  it('leaves no older map\'s proposals standing once a newer map balances, with none or late', async () => {
    const {
      env, DB, input, states,
    } = world();
    await balanceMap(env, { id: 6 }, input());
    await balanceMap(env, { id: 7 }, input(6));
    assert.ok(Object.values(states(7)).every((s) => s === 'proposed'));
    // Map 8 balances cleanly: nothing to propose.
    const clean = await balanceMap(env, { id: 8 }, { ...input(7), rows: [] });
    assert.equal(clean.proposals, 0);
    assert.ok(Object.values(states(7)).every((s) => s === 'stale'));
    // The prepared decisions' cron's pick, and the page's list: nothing.
    assert.deepEqual(DB.sqlite.prepare(`SELECT key FROM topic_balance WHERE state = 'proposed'
      AND map = (SELECT MAX(map) FROM topic_balance)`).all(), []);
    assert.deepEqual(await balanceProposals(env), []);
    assert.deepEqual(await decisionSources(env), []);
    // Map 7's job delivered again late, after map 8's: its rows stay stale, and a fresh one is too.
    DB.sqlite.exec('DELETE FROM topic_balance WHERE map = 7');
    await balanceMap(env, { id: 7 }, input(6));
    assert.ok(Object.values(states(7)).every((s) => s === 'stale'));
    assert.deepEqual(await balanceProposals(env), []);
    // Map 9 proposes again: it is what stands.
    await balanceMap(env, { id: 9 }, input(8));
    assert.equal((await balanceProposals(env)).length, 6);
  });

  it('waits while a split or a merge of its paths is open, and says no to one a path of changed', async () => {
    const {
      env, DB, input, rows,
    } = world();
    await balanceMap(env, { id: 6 }, input());
    // A part of delta's split may still be written; a merge of gamma is half done.
    DB.sqlite.exec(`INSERT INTO topic_candidates (map, cluster, area, kind, target, threads, state,
        found_at) VALUES (6, 1, 'delta', 'split', 'delta', '[]', 'checked', 'x');
      INSERT INTO topic_merges (team, path, into_team, into_path, name, status, by, at)
        VALUES ('admin', 'gamma', 'admin', 'filler0', 'G', 'confirmed', 'ada', 'x');
      UPDATE areas SET status = 'retired' WHERE id = 'kappa/s1'`);
    await balanceMap(env, { id: 7 }, input(6));
    const of = (key) => rows(7).find((r) => r.key === key);
    assert.deepEqual(
      [of('balance:split-area:delta').state, of('balance:merge:beta+gamma').state],
      ['waiting', 'waiting'],
    );
    assert.deepEqual({ ...of('balance:merge:kappa/s0+kappa/s1') }, {
      key: 'balance:merge:kappa/s0+kappa/s1', kind: 'merge', state: 'no', outcome: 'a path changed',
    });
    assert.equal(of('balance:split:alpha').state, 'proposed');
  });

  it('decides in the batch: a dismissal between the read and the batch is a no', async () => {
    const {
      env, DB, input, states,
    } = world();
    await balanceMap(env, { id: 6 }, input());
    const batch = DB.batch.bind(DB);
    DB.batch = async (list) => {
      DB.sqlite.exec(`INSERT INTO topic_balance_dismissed (key, by, at)
        VALUES ('balance:split:alpha', 'ada@staff.example', 'x')`);
      return batch(list);
    };
    await balanceMap(env, { id: 7 }, input(6));
    assert.equal(states(7)['balance:split:alpha'], 'no');
  });

  it('writes nothing when it fails, and the next map proposes it as new', async () => {
    const { env, DB, input } = world();
    DB.batch = async () => {
      throw new Error('D1 overloaded');
    };
    assert.deepEqual(await balanceMap(env, { id: 6 }, input()), { error: 'D1 overloaded' });
    assert.equal(DB.sqlite.prepare('SELECT COUNT(*) AS n FROM topic_balance').get().n, 0);
  });

  it('is dismissed for good by who may change areas, and shown with its decision until then', async () => {
    const { env, DB, input } = world();
    await balanceMap(env, { id: 6 }, input());
    await balanceMap(env, { id: 7 }, input(6));
    const listed = await balanceProposals(env);
    assert.equal(listed.length, 6);
    assert.ok(listed.every((b) => !JSON.stringify(b).includes('thread-')));
    const page = await proposedTopics(env, ADMIN, {
      prepared: new Map([['balance:split:alpha', {
        summary: 'Split it in two.', change: { kind: 'split', path: 'alpha', parts: ['A', 'B'] },
      }]]),
    });
    const alpha = page.balance.find((b) => b.key === 'balance:split:alpha');
    assert.deepEqual(
      [alpha.name, alpha.parts.map((p) => p.threads), alpha.decision.state],
      ['ALPHA', [448, 448], 'ready'],
    );
    const beta = page.balance.find((b) => b.key === 'balance:merge:beta+gamma');
    assert.deepEqual(beta.decision, { state: 'gathering', waiting: 'agent is preparing it', prepared: null });
    // A member may not; who may change areas may.
    const no = await dismissBalanceApi(env, MEMBER, { key: 'balance:split:alpha' });
    assert.equal(no.status, 403);
    assert.equal((await dismissBalance(env, 'balance:split:nowhere', 'x', ['admin'])).status, 404);
    // Another team's manager may not: alpha is the admin team's file.
    const other = await dismissBalanceApi(env, LEAD, { key: 'balance:split:alpha' });
    assert.equal(other.status, 403);
    // A merge of two teams' topics takes changing both teams' areas.
    DB.sqlite.exec(`INSERT INTO areas (team, id, name, what, enabled, path, changed_at, status,
        parent, depth) VALUES ('edge', 'gamma', 'GAMMA', 'x', 1, 'areas/gamma.md', 'x', 'confirmed',
        NULL, 1)`);
    const both = await dismissBalance(env, 'balance:merge:beta+gamma', 'x', ['edge']);
    assert.deepEqual([both.status, both.error], [403, 'dismissing it takes changing admin\'s areas']);
    const ok = await dismissBalanceApi(env, ADMIN, { key: 'balance:split:alpha' });
    assert.equal(ok.status, 200);
    assert.ok(DB.sqlite.prepare('SELECT state FROM topic_balance WHERE key = \'balance:split:alpha\'')
      .all().every((r) => r.state === 'no'));
    assert.ok(!(await balanceProposals(env)).some((b) => b.key === 'balance:split:alpha'));
    // The next map proposes it no more.
    await balanceMap(env, { id: 8 }, input(7));
    assert.equal(DB.sqlite.prepare(`SELECT state FROM topic_balance
      WHERE map = 8 AND key = 'balance:split:alpha'`).get().state, 'no');
  });

  it('runs after the split, which reports it', async () => {
    const { env, DB } = world();
    const tree = syntheticTree();
    const json = JSON.stringify({
      threads: [...tree.threads.keys()].map((key) => ({ key, topic: 0 })),
    });
    DB.sqlite.prepare(`INSERT INTO topic_maps (id, built_at, built_by, threads, k, map, reconciled_at)
      VALUES (7, ?1, 'cron', 0, 0, ?2, ?1)`).run(NOW.toISOString(), json);
    for (const [path, list] of tree.members) {
      for (const k of list) {
        DB.sqlite.prepare('INSERT INTO thread_areas (thread, area, p) VALUES (?, ?, 0.9)').run(k, path);
      }
    }
    const built = {
      id: 7,
      map: { threads: [...tree.threads].map(([key, t]) => ({ key, last: t.last })) },
      parts: {
        mean: tree.mean, threads: tree.threads, clusters: [], dissolved: [],
      },
    };
    const { balanceMap: hook } = await import('../src/topicbalance.js');
    const r = await splitMap(env, built, NOW, { lean: leanOf, balance: hook });
    assert.equal(r.balance.proposals, 6);
    assert.equal(DB.sqlite.prepare('SELECT COUNT(*) AS n FROM topic_balance WHERE map = 7').get().n, 6);
  });
});
