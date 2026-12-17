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

// How much of each area its confirmed topics cover, and the cron's candidates ranked by it.
// Made-up teams, customers, paths and threads.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { d1 } from './d1.js';
import { packVectors } from '../src/trends.js';
import {
  areaCoverage, COVERAGE_MIN, COVERAGE_WEEKS, shareOf, uncoveredFor, uncoveredOf,
} from '../src/topiccoverage.js';
import { SPLIT_WEEKS } from '../src/topicsplit.js';
import {
  checkCandidates, nameCandidates, reconcileMap, writeDrafts,
} from '../src/topicdrafts.js';

const NOW = new Date('2026-12-14T12:00:00.000Z');
const DAY = 86400000;
const DIM = 768;
const vec = (axis) => {
  const v = new Float32Array(DIM);
  v[axis] = 1;
  return v;
};
const keys = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

/** The areas cdn (two confirmed topics, a draft, a part) and seo (none), and their threads. */
function world() {
  const DB = d1({ teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge' }] });
  const e = { DB };
  const area = (id, status = 'confirmed', team = 'admin', enabled = 1) => DB.sqlite.prepare(`INSERT
      INTO areas (team, id, name, what, enabled, path, changed_at, status, parent, depth)
    VALUES (?, ?, ?, 'x', ?, ?, ?, ?, ?, ?)`).run(team, id, id, enabled, `areas/${id}.md`, NOW.toISOString(), status, id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : null, id.split('/').length);
  area('cdn');
  area('seo');
  area('cdn/purges');
  area('cdn/images', 'confirmed', 'edge');
  area('cdn/loops', 'draft', 'edge');
  area('cdn/purges/keys');
  area('cdn/old', 'retired');
  /**
   * Thread `key` in `areas`, its last message `days` ago, labeled with Clef's answers `answers`
   * (none: no label at all).
   */
  const thread = (key, areas, answers, { days = 1, kind = 'channel' } = {}) => {
    const at = new Date(NOW.getTime() - days * DAY).toISOString();
    DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
        kind, path, root_at, last_at, any_at, messages, updated_at)
      VALUES (?, 'slack', 'E1', 'C1', ?, 'acme', 'edge', ?, ?, ?, ?, ?, 3, ?)`)
      .run(key, key, kind, `p/${key}`, at, at, at, at);
    for (const a of areas) {
      DB.sqlite.prepare('INSERT INTO thread_areas (thread, area, p) VALUES (?, ?, 0.8)').run(key, a);
    }
    if (answers !== 'none') {
      DB.sqlite.prepare(`INSERT INTO labels (thread, kind, topics, subtopics, labeled_at,
          labeled_through, model) VALUES (?, 'question', '{}', ?, ?, ?, 'clef')`)
        .run(key, typeof answers === 'string' ? answers : answers && JSON.stringify(answers), at, at);
    }
  };
  return { e, thread, area };
}

describe('coverage of an area', () => {
  it('counts its threads asked about every confirmed topic of it, and those in one', async () => {
    const { e, thread } = world();
    // Covered: a yes to one (the other not asked yet is no matter).
    thread('c1', ['cdn'], { 'cdn/purges': 0.9 });
    thread('c2', ['cdn'], { 'cdn/purges': 0.1, 'cdn/images': 0.7 });
    // Asked, and in neither: uncovered. A draft's and a part's answers count for nothing.
    thread('c3', ['cdn'], {
      'cdn/purges': 0.1, 'cdn/images': 0.2, 'cdn/loops': 0.9, 'cdn/purges/keys': 0.9,
    });
    // Asked about one, no, and not the other yet (a topic confirmed since): to ask, no gap.
    thread('c4', ['cdn'], { 'cdn/purges': 0.1 });
    // No label, no answers, an answer that is no JSON: to ask.
    thread('c5', ['cdn'], 'none');
    thread('c6', ['cdn'], null);
    thread('c7', ['cdn'], '{not json');
    // Older than COVERAGE_WEEKS, or no channel's thread: not counted.
    thread('c8', ['cdn'], { 'cdn/purges': 0.9 }, { days: COVERAGE_WEEKS * 7 + 1 });
    thread('c9', ['cdn'], { 'cdn/purges': 0.9 }, { kind: 'dm' });
    // seo has no confirmed topic: none asked, none covered.
    thread('s1', ['seo'], { 'cdn/purges': 0.9 });
    thread('s2', ['seo', 'cdn'], { 'cdn/purges': 0.2, 'cdn/images': 0.9 });
    assert.deepEqual(await areaCoverage(e, NOW), {
      cdn: {
        threads: 8, asked: 4, covered: 3, topics: 2,
      },
      seo: {
        threads: 2, asked: 0, covered: 0, topics: 0,
      },
    });
  });

  it('counts no area that is not confirmed, and no topic that is off', async () => {
    const { e, thread, area } = world();
    area('limits', 'draft');
    e.DB.sqlite.exec("UPDATE areas SET enabled = 0 WHERE id = 'cdn/images'");
    thread('c1', ['cdn', 'limits'], { 'cdn/purges': 0.1 });
    const got = await areaCoverage(e, NOW);
    assert.deepEqual(Object.keys(got), ['cdn', 'seo']);
    assert.deepEqual(got.cdn, {
      threads: 1, asked: 1, covered: 0, topics: 1,
    });
  });

  it('is on the Topics page, counts only, kept a few minutes', async () => {
    const { e, thread } = world();
    thread('c1', ['cdn'], { 'cdn/purges': 0.9, 'cdn/images': 0.1 });
    const { topicsPage } = await import('../src/topicsapi.js');
    const me = { email: 'ada@staff.example', teams: [{ slug: 'admin', role: 'member' }] };
    const first = await (await topicsPage(e, me, {})).json();
    assert.deepEqual(first.coverage, {
      cdn: {
        threads: 1, asked: 1, covered: 1, topics: 2,
      },
      seo: {
        threads: 0, asked: 0, covered: 0, topics: 0,
      },
    });
    thread('c2', ['cdn'], { 'cdn/purges': 0.1 });
    assert.deepEqual((await (await topicsPage(e, me, {})).json()).coverage, first.coverage);
  });

  it('is counted over the weeks the split counts', () => {
    assert.equal(COVERAGE_WEEKS, SPLIT_WEEKS);
  });

  it('says how many threads are left uncovered, an area with few asked at every area\'s share', () => {
    const coverage = {
      // A quarter of its asked threads covered.
      authoring: {
        threads: 1200, asked: 400, covered: 100, topics: 3,
      },
      // Three quarters.
      commerce: {
        threads: 800, asked: 400, covered: 300, topics: 4,
      },
      // No topic: all of them.
      cdn: {
        threads: 700, asked: 0, covered: 0, topics: 0,
      },
      // A topic just confirmed, too few asked to say: every area's share (half).
      seo: {
        threads: 500, asked: COVERAGE_MIN - 1, covered: COVERAGE_MIN - 1, topics: 1,
      },
      empty: {
        threads: 0, asked: 0, covered: 0, topics: 1,
      },
    };
    assert.equal(shareOf(coverage.authoring), 0.25);
    assert.equal(shareOf(coverage.cdn), 0);
    assert.equal(shareOf(coverage.seo, 0.5), 0.5);
    assert.equal(shareOf(coverage.empty), null);
    assert.deepEqual(uncoveredOf(coverage), {
      authoring: 900, commerce: 200, cdn: 700, seo: 250, empty: 0,
    });
    // A new topic of an area, or a part of an area's split, covers its area's; a part of a topic's
    // split covers none more. No count, no rank.
    const u = uncoveredOf(coverage);
    assert.equal(uncoveredFor('authoring', u), 900);
    assert.equal(uncoveredFor('cdn/purges', u), 0);
    assert.equal(uncoveredFor('nowhere', u), 0);
    assert.equal(uncoveredFor('authoring', null), null);
  });
});

// ---- the cron's rank ----------------------------------------------------------------------

/** A candidate of map 7: `area`, `customers`, and what its area has uncovered (`uncovered`). */
function candidate(e, cluster, {
  area = 'cdn', customers = 3, uncovered = null, state = 'named', path = `${area}/c${cluster}`,
} = {}) {
  e.DB.sqlite.prepare(`INSERT INTO topic_candidates (map, cluster, area, kind, team, threads,
      others, customers, centre, name, what, path, state, found_at, uncovered)
    VALUES (7, ?, ?, 'topic', 'edge', ?, ?, ?, ?, ?, 'things of it', ?, ?, ?, ?)`)
    .run(cluster, area, JSON.stringify(keys(`gone${cluster}-`, 8)), JSON.stringify(keys('o', 8)), customers, packVectors([vec(cluster)]), `C ${cluster}`, path, state, NOW.toISOString(), uncovered);
}
const claimed = (e) => e.DB.sqlite.prepare(`SELECT cluster FROM topic_candidates
  WHERE claimed_at IS NOT NULL OR tries > 0 ORDER BY cluster`).all().map((r) => r.cluster);

describe('the cron\'s candidates, by how much of their area they would cover', () => {
  it('stores what each candidate\'s area has uncovered with the reconcile, and its counts', async () => {
    const { e, thread } = world();
    keys('a', 30).forEach((k, i) => thread(k, ['cdn'], { 'cdn/purges': i < 20 ? 0.9 : 0.1, 'cdn/images': 0.1 }));
    keys('s', 30).forEach((k) => thread(k, ['seo'], {}));
    e.DB.sqlite.prepare(`INSERT INTO topic_maps (id, built_at, built_by, threads, k, map, reconciled_at)
      VALUES (7, ?1, 'cron', 0, 0, '{"threads":[]}', ?1)`).run(NOW.toISOString());
    const threads = new Map();
    for (const [p, area, axis] of [['x', 'cdn', 1], ['y', 'seo', 2], ['z', 'cdn', 3], ['w', 'seo', 4]]) {
      keys(p, 10).forEach((k, i) => threads.set(k, {
        team: 'edge', org: i % 2 ? 'acme' : 'globex', area, vector: vec(axis),
      }));
    }
    const cluster = (id, p, area, axis) => ({
      id, area, keys: keys(p, 10), centre: vec(axis),
    });
    await reconcileMap(e, {
      id: 7,
      parts: {
        mean: null,
        threads,
        clusters: [cluster(0, 'x', 'cdn', 1), cluster(1, 'y', 'seo', 2)],
        dissolved: [],
      },
    }, NOW);
    assert.deepEqual(e.DB.sqlite.prepare('SELECT cluster, area, uncovered FROM topic_candidates ORDER BY cluster').all()
      .map((r) => ({ ...r })), [
      { cluster: 0, area: 'cdn', uncovered: 10 },
      { cluster: 1, area: 'seo', uncovered: 30 },
    ]);
    const report = JSON.parse(e.DB.sqlite.prepare('SELECT report FROM topic_reconciles WHERE map = 7').get().report);
    assert.deepEqual(report.uncovered, { cdn: 10, seo: 30 });
    assert.deepEqual(report.coverage.cdn, {
      threads: 30, asked: 30, covered: 20, topics: 2,
    });
  });

  it('a count that fails ranks none, and the reconcile goes on', async () => {
    const { e } = world();
    e.DB.sqlite.prepare(`INSERT INTO topic_maps (id, built_at, built_by, threads, k, map, reconciled_at)
      VALUES (7, ?1, 'cron', 0, 0, '{"threads":[]}', ?1)`).run(NOW.toISOString());
    const prepare = e.DB.prepare.bind(e.DB);
    e.DB.prepare = (sql) => {
      if (/SUM\(x\.yes > 0\)/.test(sql)) {
        throw new Error('D1 overloaded');
      }
      return prepare(sql);
    };
    const threads = new Map(keys('y', 10).map((k, i) => [k, {
      team: 'edge', org: i % 2 ? 'acme' : 'globex', area: 'seo', vector: vec(2),
    }]));
    keys('s', 10).forEach((k) => threads.set(k, {
      team: 'edge', org: 'acme', area: 'seo', vector: vec(5),
    }));
    const r = await reconcileMap(e, {
      id: 7,
      parts: {
        mean: null,
        threads,
        clusters: [{
          id: 0, area: 'seo', keys: keys('y', 10), centre: vec(2),
        }],
        dissolved: [],
      },
    }, NOW);
    assert.equal(r.error, undefined);
    assert.deepEqual({ ...e.DB.sqlite.prepare('SELECT uncovered FROM topic_candidates').get() }, { uncovered: null });
    assert.equal(JSON.parse(e.DB.sqlite.prepare('SELECT report FROM topic_reconciles').get().report).uncovered, undefined);
  });

  it('checks the candidates of the least covered areas first, after the turns of those that failed', async () => {
    const { e } = world();
    // More customers, an area covered well; fewer, one left uncovered; a row from before.
    candidate(e, 1, { customers: 9, uncovered: 20 });
    candidate(e, 2, { area: 'seo', customers: 2, uncovered: 400 });
    candidate(e, 3, { customers: 5, uncovered: null });
    // Their threads are gone: every check fails, and keeps its claim's time.
    const run = (i) => checkCandidates(e, 7, new Date(NOW.getTime() + i * 20 * 60000));
    await run(0);
    assert.deepEqual(claimed(e), [1, 2]);
    // The one never tried takes the next turn, whatever its rank.
    await run(1);
    assert.deepEqual(claimed(e), [1, 2, 3]);
  });

  it('names and writes the least covered areas\' candidates first, within the same caps', async () => {
    const { e } = world();
    candidate(e, 1, { state: 'new', customers: 9, uncovered: 20 });
    candidate(e, 2, {
      area: 'seo', state: 'new', customers: 2, uncovered: 400,
    });
    const asked = [];
    e.AI = {
      run: async (model, input) => {
        asked.push(input.messages.at(-1).content);
        return { response: '[]' };
      },
    };
    await nameCandidates(e, 7, NOW);
    assert.match(asked[0], /Candidate 0, in the area seo[\s\S]*Candidate 1, in the area cdn/);
    // Checked, both: the seo one is written first.
    e.DB.sqlite.exec("UPDATE topic_candidates SET state = 'checked', tries = 0");
    const written = [];
    const io = {
      write: async (env, repo, changes) => {
        written.push(changes[0].path);
        return { commit: `c${written.length}` };
      },
    };
    assert.deepEqual(await writeDrafts(e, 7, { io, now: NOW }), { written: 'seo/c2' });
    assert.deepEqual(await writeDrafts(e, 7, { io, now: new Date(NOW.getTime() + 20 * 60000) }), { written: 'cdn/c1' });
    assert.deepEqual(written, ['areas/seo/c2.md', 'areas/cdn/c1.md']);
  });
});
