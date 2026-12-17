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

// Splitting (docs/models/TopicSplit.tla). Made-up teams, customers, paths and text.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { d1 } from './d1.js';
import { gitServer, hasGit } from './git-server.js';
import { syncCatalogs } from '../src/catalogsync.js';
import { random } from '../src/topicmap.js';
import { cronWrites, partFile, writeDrafts } from '../src/topicdrafts.js';
import {
  agreement, cohesionOf, MIN_PART, planSplits, SPLIT_PARTS, SPLIT_THREADS, splitMap, splitParts,
  splitReasons, splitStored,
} from '../src/topicsplit.js';
import { threadVectorId } from '../src/vectors.js';

const NOW = new Date('2026-12-14T12:00:00.000Z');
const LAST = '2026-12-10T00:00:00.000Z';
const DIM = 768;

/** A unit vector near axis `axis`, with noise from `rnd`. */
const vec = (axis, rnd, noise = 0.3) => {
  const v = new Float32Array(DIM);
  for (let d = 0; d < 32; d += 1) {
    v[d] = (rnd() - 0.5) * noise;
  }
  v[axis] += 1;
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / n);
};
const keys = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

/**
 * The threads of a map: `groups` `[[prefix, n, axis, orgs]]`, each thread near its group's axis,
 * of one of `orgs` customers in turn. `{ threads, mean }`, as src/topicsplit.js planSplits reads.
 */
function mapOf(groups, seed = 3) {
  const rnd = random(seed);
  const threads = new Map();
  for (const [prefix, n, axis, orgs = 6] of groups) {
    keys(prefix, n).forEach((k, i) => threads.set(k, {
      org: `org${i % orgs}`, team: 'edge', area: 'cdn', last: LAST, vector: vec(axis, rnd),
    }));
  }
  const mean = new Float32Array(DIM);
  for (const t of threads.values()) {
    for (let d = 0; d < DIM; d += 1) {
      mean[d] += t.vector[d] / threads.size;
    }
  }
  return { threads, mean };
}

describe('the splitter', () => {
  it('tells how alike two clusterings are, whatever their parts are called', () => {
    assert.equal(agreement([0, 0, 1, 1], [1, 1, 0, 0], 2), 1);
    assert.equal(agreement([0, 0, 1, 1], [0, 1, 0, 1], 2), 1 / 3);
  });

  it('says why a path is split, and splits none too small', () => {
    assert.deepEqual(splitReasons({
      n: SPLIT_THREADS + 1, parent: 10000, cohesion: 0.3,
    }).why, ['threads']);
    assert.deepEqual(splitReasons({
      n: 100, parent: 300, cohesion: 0.1, covered: true,
    }).why, ['share', 'cohesion', 'covered']);
    assert.deepEqual(splitReasons({
      n: 2 * MIN_PART - 1, parent: 50, cohesion: 0,
    }).why, []);
  });

  it('splits two groups apart into two parts that every seed finds', () => {
    const { threads, mean } = mapOf([['a', 40, 100], ['b', 40, 200]]);
    const list = [...threads.values()];
    const X = list.map((t) => {
      const x = t.vector.map((y, d) => y - mean[d]);
      const n = Math.sqrt(x.reduce((s, y) => s + y * y, 0));
      return x.map((y) => y / n);
    });
    const idx = list.map((_, i) => i);
    assert.ok(cohesionOf(X, idx) < 0.2);
    const got = splitParts(X, idx, {
      orgs: list.map((t) => t.org), raw: list.map((t) => t.vector), mean,
    });
    assert.equal(got.k, 2);
    assert.deepEqual(got.parts.map((p) => p.members.length), [40, 40]);
    assert.ok(got.agree === 1 && got.apart < 0);
    // More parts were tried first (at most a part per MIN_PART threads), and refused.
    assert.deepEqual(got.tried.map((t) => t.k), [3, 2]);
    assert.ok(got.tried[0].outcome && !got.tried[1].outcome);
  });

  it('refuses parts that are one customer\'s, of one customer, or too small', () => {
    // Group b is all one customer's.
    const { threads, mean } = mapOf([['a', 40, 100], ['b', 40, 200, 1]]);
    const list = [...threads.values()];
    const X = list.map((t) => t.vector);
    const got = splitParts(X, list.map((_, i) => i), { orgs: list.map((t) => t.org), mean });
    assert.equal(got.k, null);
    assert.ok(got.tried.some((t) => /one customer/.test(t.outcome)));
    const small = mapOf([['a', 60, 100], ['b', MIN_PART - 4, 200]]);
    const sl = [...small.threads.values()];
    const s = splitParts(sl.map((t) => t.vector), sl.map((_, i) => i), {
      orgs: sl.map((t) => t.org),
    });
    assert.ok(!s.parts.some((p) => p.members.length < MIN_PART));
  });

  it('plans a path\'s parts, matched to its files and to the parts of the map before', () => {
    const { threads, mean } = mapOf([['a', 40, 100], ['b', 40, 200]]);
    const members = new Map([['cdn', new Set(threads.keys())]]);
    const paths = [{ path: 'cdn', kind: 'topic', parent: null }];
    const [plan] = planSplits({
      threads, mean, members, paths, now: NOW,
    });
    assert.deepEqual([plan.path, plan.k, plan.why], ['cdn', 2, ['share', 'cohesion']]);
    assert.ok(plan.parts.every((p) => !p.match && !p.again && p.others.length === 8));
    // The others Clef's check asks are the path's other part's.
    const [a, b] = plan.parts;
    assert.ok(a.others.every((k) => b.keys.includes(k)));
    // A part that was a part before is a candidate; one a file under the path has is its match.
    const files = [{
      path: 'cdn/b-things', status: 'dismissed', yes: new Set(keys('b', 40)), asked: 80, due: 80,
    }];
    const [again] = planSplits({
      threads, mean, members, paths, now: NOW, files, previous: new Map([['cdn', [keys('a', 38)]]]),
    });
    const part = (p) => again.parts.find((x) => x.keys[0].startsWith(p));
    assert.deepEqual([part('a').again, part('a').match], [true, null]);
    assert.deepEqual(part('b').match, { path: 'cdn/b-things', by: 'answers', score: 1 });
    // Threads older than SPLIT_WEEKS are not counted.
    for (const t of threads.values()) {
      t.last = '2026-01-01T00:00:00.000Z';
    }
    assert.deepEqual(planSplits({
      threads, mean, members, paths, now: NOW,
    }), []);
  });
});

// ---- D1 -------------------------------------------------------------------------------------

/** The admin team's areas cdn and seo, threads of map 7 and 6, and the parts map 6 found. */
function world({ previous = true } = {}) {
  const DB = d1({ teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge' }] });
  const e = { DB };
  const area = (id, status = 'confirmed', by = null, team = 'admin') => DB.sqlite.prepare(`INSERT INTO areas
      (team, id, name, what, enabled, path, changed_by, changed_at, status, parent, depth)
    VALUES (?, ?, ?, 'x', 1, ?, ?, ?, ?, ?, ?)`).run(team, id, id, `areas/${id}.md`, by, NOW.toISOString(), status, id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : null, id.split('/').length);
  area('cdn');
  area('seo');
  const { threads, mean } = mapOf([['a', 40, 100], ['b', 40, 200], ['s', 30, 300]]);
  for (const k of threads.keys()) {
    DB.sqlite.prepare('INSERT INTO thread_areas (thread, area, p) VALUES (?, ?, 0.9)')
      .run(k, k.startsWith('s') ? 'seo' : 'cdn');
  }
  // A technology of the catalog on every thread of cdn.
  DB.sqlite.exec(`INSERT INTO tech_stack (team, tech, name, description, kind)
    VALUES ('admin', 'acme/edge', 'Edge', 'x', 'Feature')`);
  for (const k of threads.keys()) {
    if (!k.startsWith('s')) {
      DB.sqlite.prepare("INSERT INTO thread_tech (thread, tech, p, about) VALUES (?, 'acme/edge', 1, 0.9)").run(k);
    }
  }
  const json = JSON.stringify({ threads: [...threads.keys()].map((key) => ({ key, topic: 0 })) });
  DB.sqlite.prepare(`INSERT INTO topic_maps (id, built_at, built_by, threads, k, map, reconciled_at)
    VALUES (6, '2026-12-07T00:00:00Z', 'cron', 0, 0, ?1, '2026-12-07T00:00:00Z'),
      (7, ?2, 'cron', 0, 0, ?1, ?2)`)
    .run(json, NOW.toISOString());
  if (previous) {
    // Map 6 split cdn and the technology the same way.
    const part = (cluster, kind, of, target, list, state) => DB.sqlite.prepare(`INSERT INTO
        topic_candidates (map, cluster, area, kind, target, team, threads, customers, state, found_at)
      VALUES (6, ?, ?, ?, ?, 'edge', ?, 6, ?, '2026-12-07T00:00:00Z')`)
      .run(cluster, of, kind, target, JSON.stringify(list), state);
    part(100, 'split', 'cdn', 'cdn', keys('a', 40), 'once');
    part(101, 'split', 'cdn', 'cdn', keys('b', 40), 'once');
    part(102, 'feature', 'cdn', 'acme/edge', keys('a', 40), 'once');
  }
  const built = {
    id: 7,
    map: { threads: [...threads.keys()].map((key) => ({ key, last: LAST })) },
    parts: {
      mean, threads, clusters: [], dissolved: [],
    },
  };
  const rows = (map = 7) => DB.sqlite.prepare(`SELECT cluster, area, kind, target, state, outcome,
      threads FROM topic_candidates WHERE map = ? ORDER BY cluster`).all(map)
    .map((r) => ({ ...r, threads: JSON.parse(r.threads).length }));
  return {
    e, built, rows, area,
  };
}

describe('the splits in D1', () => {
  it('records each split, its parts as candidates when they were parts before, a technology\'s as Features', async () => {
    const { e, built, rows } = world();
    const r = await splitMap(e, built, NOW);
    assert.deepEqual(r.split, ['cdn:2']);
    assert.deepEqual(r.proposed, ['acme/edge:2']);
    const got = rows();
    assert.deepEqual(got.filter((x) => x.kind === 'split').map((x) => [x.area, x.state, x.threads]), [
      ['cdn', 'new', 40], ['cdn', 'new', 40],
    ]);
    assert.deepEqual(got.filter((x) => x.kind === 'feature').map((x) => [x.target, x.state]), [
      ['acme/edge', 'proposed'], ['acme/edge', 'once'],
    ]);
    const split = e.DB.sqlite.prepare("SELECT * FROM topic_splits WHERE map = 7 AND path = 'cdn'").get();
    assert.deepEqual([split.kind, split.k, split.threads, JSON.parse(split.why)[0]], ['topic', 2, 80, 'share']);
    // seo is too small for two parts of MIN_PART with its 30 threads.
    assert.equal(e.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM topic_splits WHERE path = 'seo'").get().n, 0);
    // Run again: nothing more.
    await splitMap(e, built, NOW);
    assert.equal(rows().length, got.length);
  });

  it('read back, numbers its parts after the reconcile\'s dissolved clusters', async () => {
    const { e, built, rows } = world();
    // Map 7 as D1 keeps it, its threads' vectors in CONTENT, and its reconcile's two dissolved
    // clusters, candidates 0 and 1 (its report: two clusters, none of them the map's topics).
    const ids = new Map();
    for (const [k, t] of built.parts.threads) {
      // eslint-disable-next-line no-await-in-loop
      ids.set(await threadVectorId(k), [...t.vector]);
    }
    e.CONTENT = {
      getByIds: async (list) => list.filter((id) => ids.has(id))
        .map((id) => ({ id, values: ids.get(id) })),
    };
    e.DB.sqlite.prepare('UPDATE topic_maps SET map = ? WHERE id = 7').run(JSON.stringify({
      topics: [],
      threads: [...built.parts.threads].map(([key, t]) => ({
        key, team: t.team, org: t.org, topic: 0, last: LAST, tags: [],
      })),
    }));
    for (const cluster of [0, 1]) {
      e.DB.sqlite.prepare(`INSERT INTO topic_candidates (map, cluster, area, kind, team, threads,
          customers, state, found_at) VALUES (7, ?, 'cdn', 'team', 'edge', '[]', 2, 'once', ?)`)
        .run(cluster, NOW.toISOString());
    }
    e.DB.sqlite.prepare(`INSERT INTO topic_reconciles (map, at, report)
      VALUES (7, ?, '{"clusters":2}')`).run(NOW.toISOString());
    const r = await splitStored(e, 7, NOW);
    assert.equal(r.error, undefined);
    const got = rows();
    assert.deepEqual(got.filter((x) => x.kind === 'team').map((x) => x.cluster), [0, 1]);
    const parts = got.filter((x) => x.kind === 'split');
    assert.deepEqual(parts.map((x) => [x.state, x.threads]), [['new', 40], ['new', 40]]);
    assert.ok(parts.every((x) => x.cluster >= 2));
    assert.equal(got.filter((x) => x.kind === 'feature').length, 2);
  });

  it('proposes a part found once no more than once: the next map\'s is', async () => {
    const { e, built, rows } = world({ previous: false });
    await splitMap(e, built, NOW);
    assert.deepEqual(rows().map((x) => x.state), ['once', 'once', 'once', 'once']);
  });

  it('waits while a split of the path is open, and splits it no more once a person dismissed it', async () => {
    const {
      e, built, rows, area,
    } = world();
    // A part of map 6's that a run which read map 6 as the newest may still write.
    e.DB.sqlite.exec("UPDATE topic_candidates SET state = 'checked' WHERE map = 6 AND cluster = 100");
    await splitMap(e, built, NOW);
    assert.deepEqual(rows().filter((x) => x.kind === 'split').map((x) => [x.state, x.outcome]), [
      ['waiting', 'a split is open'], ['waiting', 'a split is open'],
    ]);
    // Written, two days ago, and a draft still: open.
    e.DB.sqlite.exec("UPDATE topic_candidates SET state = 'written' WHERE map = 6");
    e.DB.sqlite.exec('DELETE FROM topic_candidates WHERE map = 7');
    e.DB.sqlite.exec(`INSERT INTO topic_writes (team, path, action, map, at, commit_id, done_at, split)
      VALUES ('edge', 'cdn/a-things', 'draft', 6, '2026-12-12T00:00:00Z', 'c1', '2026-12-12T00:00:00Z', 'cdn')`);
    area('cdn/a-things', 'draft', 'inbox:topics', 'edge');
    await splitMap(e, built, NOW);
    assert.deepEqual(rows().filter((x) => x.kind === 'split').map((x) => x.state), ['waiting', 'waiting']);
    // Dismissed, and none confirmed: a split a person said no to.
    e.DB.sqlite.exec("UPDATE areas SET status = 'dismissed' WHERE id = 'cdn/a-things'");
    e.DB.sqlite.exec('DELETE FROM topic_candidates WHERE map = 7');
    await splitMap(e, built, NOW);
    assert.deepEqual(rows().filter((x) => x.kind === 'split').map((x) => [x.state, x.outcome]), [
      ['no', 'split dismissed'], ['no', 'split dismissed'],
    ]);
    // A person confirmed another part of it: the split stands, and is not undone.
    e.DB.sqlite.exec(`INSERT INTO topic_writes (team, path, action, map, at, commit_id, done_at, split)
      VALUES ('edge', 'cdn/b-things', 'draft', 6, '2026-12-12T00:00:00Z', 'c2', '2026-12-12T00:00:00Z', 'cdn')`);
    area('cdn/b-things', 'confirmed', 'ada', 'edge');
    e.DB.sqlite.exec('DELETE FROM topic_candidates WHERE map = 7');
    await splitMap(e, built, NOW);
    assert.deepEqual(rows().filter((x) => x.kind === 'split').map((x) => x.state), ['new', 'new']);
  });

  it('decides in the batch: a part written between the read and the batch keeps the path waiting', async () => {
    const { e, built, rows } = world();
    const batch = e.DB.batch.bind(e.DB);
    e.DB.batch = async (list) => {
      // Another run's write of a part, recorded after this split's read.
      e.DB.sqlite.exec(`INSERT INTO topic_writes (team, path, action, map, at, split)
        VALUES ('edge', 'cdn/a-things', 'draft', 6, '${NOW.toISOString()}', 'cdn')`);
      return batch(list);
    };
    await splitMap(e, built, NOW);
    assert.deepEqual(rows().filter((x) => x.kind === 'split').map((x) => x.state), ['waiting', 'waiting']);
  });

  /** Two more areas split as cdn is, assets of 72 threads and code of 66, parts of map 6 too. */
  function twoMore(e, built) {
    const extra = [];
    for (const [area, n] of [['assets', 72], ['code', 66]]) {
      const more = mapOf([[`${area}x`, n / 2, 400], [`${area}y`, n / 2, 500]], 9);
      for (const [k, t] of more.threads) {
        built.parts.threads.set(k, t);
        built.map.threads.push({ key: k, last: LAST });
        e.DB.sqlite.prepare('INSERT INTO thread_areas (thread, area, p) VALUES (?, ?, 0.9)').run(k, area);
        extra.push(k);
      }
      e.DB.sqlite.prepare(`INSERT INTO areas (team, id, name, what, enabled, path, changed_at, status, depth)
        VALUES ('admin', ?, ?, 'x', 1, ?, ?, 'confirmed', 1)`).run(area, area, `areas/${area}.md`, NOW.toISOString());
      for (const [cluster, p] of [[200, 'x'], [201, 'y']]) {
        e.DB.sqlite.prepare(`INSERT INTO topic_candidates (map, cluster, area, kind, target, team,
            threads, customers, state, found_at) VALUES (6, ?, ?, 'split', ?, 'edge', ?, 6, 'once', ?)`)
          .run(cluster + (area === 'code' ? 10 : 0), area, area, JSON.stringify(keys(`${area}${p}`, n / 2)), NOW.toISOString());
      }
    }
    const json = JSON.stringify({
      threads: built.map.threads.map((t) => ({ key: t.key, topic: 0 })),
    });
    e.DB.sqlite.prepare('UPDATE topic_maps SET map = ? WHERE id = 6').run(json);
  }

  it('takes the parts of the paths with the most threads, SPLIT_PARTS a map', async () => {
    const { e, built, rows } = world();
    // Two more areas just as split: their parts wait for the next map.
    twoMore(e, built);
    await splitMap(e, built, NOW);
    const split = rows().filter((x) => x.kind === 'split');
    const by = (area) => split.filter((x) => x.area === area).map((x) => x.state);
    assert.ok(SPLIT_PARTS < 6);
    assert.deepEqual([by('cdn'), by('assets'), by('code')], [['new', 'new'], ['new', 'new'], ['later', 'later']]);
  });

  it('takes the parts of the areas with the most threads uncovered first, as the reconcile counted', async () => {
    const { e, built, rows } = world();
    twoMore(e, built);
    // The map's reconcile: code, the smallest, is the least covered; assets the most.
    e.DB.sqlite.prepare('INSERT INTO topic_reconciles (map, at, report) VALUES (7, ?, ?)')
      .run(NOW.toISOString(), JSON.stringify({ uncovered: { cdn: 30, assets: 4, code: 60 } }));
    await splitMap(e, built, NOW);
    const split = e.DB.sqlite.prepare(`SELECT area, state, uncovered FROM topic_candidates
      WHERE map = 7 AND kind = 'split' ORDER BY cluster`).all();
    const by = (area) => split.filter((x) => x.area === area).map((x) => [x.state, x.uncovered]);
    assert.deepEqual([by('code'), by('cdn'), by('assets')], [
      [['new', 60], ['new', 60]], [['new', 30], ['new', 30]], [['later', 4], ['later', 4]],
    ]);
    // No count (a reconcile from before): none stored, and the most threads first, as before.
    e.DB.sqlite.exec('DELETE FROM topic_candidates WHERE map = 7; DELETE FROM topic_reconciles');
    await splitMap(e, built, NOW);
    assert.deepEqual(rows().filter((x) => x.kind === 'split').map((x) => x.state), [
      'new', 'new', 'new', 'new', 'later', 'later',
    ]);
    assert.deepEqual(e.DB.sqlite.prepare(`SELECT DISTINCT uncovered FROM topic_candidates
      WHERE map = 7 AND kind = 'split'`).all().map((r) => r.uncovered), [null]);
  });
});

describe('the cron writes a split\'s parts', { skip: !hasGit() && 'git is not installed' }, () => {
  it('as drafts under the topic, recorded as parts of its split, which it keeps open', async () => {
    const srv = await gitServer();
    try {
      const { e, built, rows } = world();
      srv.create('kb-team-admin');
      srv.create('kb-team-edge');
      for (const t of ['admin', 'edge']) {
        e.DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
          VALUES ('kb-team-${t}', 'team', '${t}', 'r', '2026-11-20T00:00:00Z')`);
      }
      e.ARTIFACTS = srv.artifacts;
      srv.commitElsewhere('kb-team-admin', 'areas/cdn.md', '---\ntype: Area\ntitle: CDN\ndescription: caching and delivery\n---\n\nAbout.\n');
      await syncCatalogs(e);
      await splitMap(e, built, NOW);
      const [first] = rows().filter((x) => x.kind === 'split');
      e.DB.sqlite.prepare(`UPDATE topic_candidates SET state = 'checked', name = 'A things',
          what = 'the things of a', path = 'cdn/a-things' WHERE map = 7 AND cluster = ?`).run(first.cluster);
      assert.deepEqual(await writeDrafts(e, 7, { now: NOW }), { written: 'cdn/a-things' });
      const file = srv.show('kb-team-edge', 'areas/cdn/a-things.md');
      assert.equal(file, partFile('A things', 'the things of a')
        .replace('---\n\nFound', `generated: { by: inbox:topics, at: ${NOW.toISOString()} }\n---\n\nFound`));
      assert.doesNotMatch(file, /org\d|a\d+\b/);
      const [w] = await cronWrites(e);
      assert.equal(w.path, 'cdn/a-things');
      assert.equal(e.DB.sqlite.prepare('SELECT split FROM topic_writes').get().split, 'cdn');
      // The next map's split of cdn waits while its part is a draft.
      const next = { ...built, id: 8 };
      e.DB.sqlite.prepare(`INSERT INTO topic_maps (id, built_at, built_by, threads, k, map,
          reconciled_at) VALUES (8, ?1, 'cron', 0, 0, (SELECT map FROM topic_maps WHERE id = 7), ?1)`)
        .run(NOW.toISOString());
      await splitMap(e, next, new Date(NOW.getTime() + 2 * 86400000));
      const later = rows(8).filter((x) => x.kind === 'split');
      // The written part is its file's now (its centre); the other waits.
      assert.deepEqual(later.map((x) => x.state), ['waiting']);
    } finally {
      await srv.close();
    }
  });
});
