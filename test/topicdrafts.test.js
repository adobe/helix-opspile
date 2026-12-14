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

// Drafts from the cron (docs/models/TopicDrafts.tla). Made-up teams, customers, paths and text.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { d1 } from './d1.js';
import { fakeBucket } from './fakes.js';
import { gitServer, hasGit } from './git-server.js';
import { render } from '../src/channels.js';
import { syncCatalogs } from '../src/catalogsync.js';
import { setPersonFollowBy } from '../src/follows.js';
import { packVectors } from '../src/trends.js';
import { KB_IO } from '../src/topicconfirm.js';
import {
  BY, centreSim, checkCandidate, checkCandidates, cronWrites, DRAFTS_PER_MAP, draftFile,
  matchCluster, nameCandidates, namesOne, parseDraftNames, previousOf, proposeTopics, reconcile,
  reconcileMap, removeDraft, removeStaleDrafts, routeOf, slugOf, STALE_MAPS, writeDrafts,
} from '../src/topicdrafts.js';

const NOW = new Date('2026-12-14T12:00:00.000Z');
/** The `i`th cron run after NOW, twenty minutes apart. */
const RUN = (i) => new Date(NOW.getTime() + i * 20 * 60000);
const DIM = 768;

/** A vector near axis `axis`, a little of axis `wobble` in it. */
const vec = (axis, wobble = 0, w = 0.1) => {
  const v = new Float32Array(DIM);
  v[axis] = 1;
  v[wobble] += w;
  return v;
};
const keys = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe('the reconcile\'s match', () => {
  const cluster = { area: 'cdn', keys: keys('a', 10), centre: vec(1) };
  const asked = { asked: 20, due: 20 };

  it('matches a file by the threads Clef put in it, where Clef asked enough of its parent\'s', () => {
    const files = [{
      path: 'cdn/purges', status: 'confirmed', yes: new Set(keys('a', 8)), ...asked,
    }];
    assert.deepEqual(matchCluster(cluster, files), { path: 'cdn/purges', by: 'answers', score: 0.8 });
    // Under another area: no.
    assert.equal(matchCluster(cluster, [{ ...files[0], path: 'seo/purges' }]), null);
    // A cluster mostly inside a broad topic is that topic's, in part.
    const broad = [{
      path: 'cdn/caching', status: 'confirmed', yes: new Set([...keys('a', 8), ...keys('z', 20)]), ...asked,
    }];
    assert.equal(matchCluster(cluster, broad).by, 'covered');
  });

  it('matches a file Clef asked on too few threads by its centre, or by those it has', () => {
    const fresh = {
      path: 'cdn/edge-rules', status: 'draft', yes: new Set(), asked: 2, due: 20, centre: vec(1, 5),
    };
    assert.equal(matchCluster(cluster, [fresh]).by, 'centre');
    assert.equal(matchCluster(cluster, [{ ...fresh, centre: vec(2) }]), null);
    // No centre: the mean of the vectors of the threads it has.
    const vectorOf = (k) => (k.startsWith('a') ? vec(1) : null);
    assert.equal(matchCluster(cluster, [{ ...fresh, centre: null, yes: new Set(['a1']) }], { vectorOf }).by, 'centre');
  });

  it('compares centres with the map\'s mean taken away', () => {
    const mean = new Float32Array(DIM).fill(0);
    mean[0] = 1;
    const a = vec(0, 1, 0.2);
    const b = vec(0, 2, 0.2);
    assert.ok(centreSim(a, b) > 0.9);
    assert.ok(centreSim(a, b, mean) < 0.2);
  });

  it('routes what areaTopics dissolved', () => {
    assert.deepEqual(routeOf(null), { kind: 'topic' });
    assert.deepEqual(routeOf('team:edge'), { kind: 'team', target: 'edge' });
    assert.deepEqual(routeOf('product:tech:fastly'), { kind: 'product', target: 'tech:fastly' });
    assert.deepEqual(routeOf('customer:acme'), { kind: 'customer', target: 'acme' });
  });

  it('proposes a cluster no file has that was a cluster of the map before, and counts the drafts it missed', () => {
    const threads = new Map();
    const put = (prefix, n, axis, team, area = 'cdn', orgs = ['acme', 'globex']) => keys(prefix, n)
      .forEach((k, i) => threads.set(k, {
        team, org: orgs[i % orgs.length], area, vector: vec(axis),
      }));
    put('a', 10, 1, 'edge');
    put('b', 10, 2, 'edge');
    put('c', 10, 3, 'platform');
    put('d', 10, 4, 'edge');
    put('e', 10, 5, 'edge');
    put('f', 10, 6, 'edge', 'cdn', ['acme']);
    put('g', 10, 7, 'edge');
    put('h', 10, 8, 'edge');
    const files = [
      {
        path: 'cdn/purges', status: 'confirmed', yes: new Set(keys('a', 9)), asked: 80, due: 80,
      },
      // Dismissed: matched by its centre, so its cluster is proposed no more.
      {
        path: 'cdn/no-thanks', status: 'dismissed', yes: new Set(), asked: 0, due: 80, centre: vec(2),
      },
      {
        path: 'cdn/gone', status: 'draft', yes: new Set(), asked: 0, due: 80, centre: vec(99),
      },
    ];
    const clusters = [
      {
        id: 0, area: 'cdn', keys: keys('a', 10), centre: vec(1),
      },
      {
        id: 1, area: 'cdn', keys: keys('b', 10), centre: vec(2),
      },
      {
        id: 2, area: 'cdn', keys: keys('c', 10), centre: vec(3),
      },
      {
        id: 3, area: 'cdn', keys: keys('d', 10), centre: vec(4),
      },
      {
        id: 4, area: 'cdn', keys: keys('e', 10), centre: vec(5), why: 'team:support',
      },
      {
        id: 5, area: 'cdn', keys: keys('f', 10), centre: vec(6),
      },
      {
        id: 6, area: 'cdn', keys: keys('g', 10), centre: vec(7), why: 'product:tech:fastly',
      },
      {
        id: 7, area: 'cdn', keys: keys('h', 10), centre: vec(8), why: 'customer:acme',
      },
      {
        id: 8, area: null, keys: keys('n', 5), centre: vec(9),
      },
    ];
    const previous = [keys('c', 9), keys('e', 10), keys('f', 10), keys('g', 10), keys('h', 10)];
    const common = new Set(threads.keys());
    const { matched, candidates, missed } = reconcile({
      clusters, threads, previous, common, files,
    });
    assert.deepEqual([...matched.keys()].sort(), ['cdn/no-thanks', 'cdn/purges']);
    const by = Object.fromEntries(candidates.map((c) => [c.id, c]));
    assert.equal(by[2].state, 'new');
    // The team most of its threads are filed under.
    assert.equal(by[2].team, 'platform');
    assert.equal(by[2].others.length, 8);
    assert.ok(by[2].others.every((k) => !k.startsWith('c')));
    // Not a cluster of the map before: not yet.
    assert.equal(by[3].state, 'once');
    // One team's concern: into that team's knowledge base.
    assert.deepEqual([by[4].state, by[4].kind, by[4].team], ['new', 'team', 'support']);
    assert.deepEqual([by[5].state, by[5].outcome], ['no', 'one customer']);
    assert.deepEqual([by[6].state, by[6].target], ['proposed', 'tech:fastly']);
    // One customer's: dissolved, as ever; the threads in no area: no draft.
    assert.equal(by[7], undefined);
    assert.equal(by[8], undefined);
    assert.deepEqual(missed, ['cdn/gone']);
  });

  it('takes a cluster that is its area, or nearly, for the area: no candidate', () => {
    const threads = new Map(keys('s', 14).map((k, i) => [k, {
      team: 'edge', org: i % 2 ? 'acme' : 'globex', area: 'seo', vector: vec(1),
    }]));
    const area = {
      id: 0, area: 'seo', keys: keys('s', 14), centre: vec(1),
    };
    const nearly = { ...area, keys: keys('s', 10) };
    for (const c of [area, nearly]) {
      const r = reconcile({
        clusters: [c], threads, previous: [c.keys], common: new Set(threads.keys()), files: [],
      });
      assert.deepEqual([r.candidates, r.whole], [[], [0]]);
    }
    // Five others left: a candidate, checked against them.
    const r = reconcile({
      clusters: [{ ...area, keys: keys('s', 9) }], threads, previous: [keys('s', 9)], common: new Set(threads.keys()), files: [],
    });
    assert.deepEqual([r.candidates.map((c) => c.others.length), r.whole], [[5], []]);
  });
});

describe('the namer\'s names', () => {
  it('makes a path of a name, and refuses one that names a customer', () => {
    assert.equal(slugOf('Redirect loops at the edge'), 'redirect-loops-at-the-edge');
    assert.equal(slugOf('Ünïcode «names»'), 'unicode-names');
    assert.equal(slugOf('42'), null);
    assert.equal(slugOf(`${'a'.repeat(30)} ${'b'.repeat(30)}`), 'a'.repeat(30));
    assert.ok(namesOne('Checkout at Acme Corp', ['acme corp']));
    assert.ok(!namesOne('Checkout at acmeish', ['acme']));
    const rows = [{ cluster: 4 }, { cluster: 9 }];
    const names = parseDraftNames(JSON.stringify([
      { id: 0, name: 'Redirect loops', question: 'Is this thread about redirects that loop back to a page?' },
      { id: 1, name: 'Globex rollout', question: 'the rollout of a new storefront' },
    ]), rows, new Map([[9, ['globex']]]));
    assert.deepEqual(names.get(4), { name: 'Redirect loops', what: 'redirects that loop back to a page' });
    assert.deepEqual(names.get(9), { named: true });
  });
});

// ---- D1 and the knowledge bases ---------------------------------------------------------

const AREA = '---\ntype: Area\ntitle: CDN\ndescription: caching and delivery\n---\n\nAbout.\n';

/** The admin team's area cdn, the teams' knowledge bases, a cron map, and Clef. */
async function world(srv, { clef = () => 0.1 } = {}) {
  const DB = d1({
    teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge' }],
    people: [{
      id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['admin'],
    }, {
      id: 2, email: 'lee@staff.example', name: 'Lee', staff: 1, teams: ['edge'],
    }],
  });
  for (const t of ['admin', 'edge']) {
    srv?.create(`kb-team-${t}`);
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
      VALUES ('kb-team-${t}', 'team', '${t}', 'r', '2026-11-20T00:00:00Z')`);
  }
  const CHANNELS = fakeBucket();
  const AI = {
    namer: '[]',
    async run(model, input) {
      if (!model.endsWith('/clef-2')) {
        return { response: this.namer };
      }
      const answers = {};
      for (const [k] of Object.entries(input.questions || {})) {
        const p = clef(input.state);
        if (p === null) {
          throw new Error('3040: capacity');
        }
        answers[k] = { type: 'noul', noul: p };
      }
      return { model: 'clef', answers };
    },
  };
  const e = {
    DB, ARTIFACTS: srv?.artifacts, STAFF_DOMAINS: 'staff.example', CHANNELS, AI,
  };
  if (srv) {
    srv.commitElsewhere('kb-team-admin', 'areas/cdn.md', AREA);
    await syncCatalogs(e);
  }
  DB.sqlite.prepare(`INSERT INTO topic_maps (id, built_at, built_by, threads, k, map, reconciled_at)
    VALUES (7, ?1, 'cron', 0, 0, '{"threads":[]}', ?1)`).run(NOW.toISOString());
  const thread = (key, text, org = 'acme') => {
    const path = `slack/E1/C1/${key}`;
    DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
        kind, path, root_at, last_at, any_at, messages, updated_at, title)
      VALUES (?, 'slack', 'E1', 'C1', ?, ?, 'edge', 'channel', ?, ?, ?, ?, 3, ?, ?)`)
      .run(key, key, org, path, NOW.toISOString(), NOW.toISOString(), NOW.toISOString(), NOW.toISOString(), `About ${key}`);
    CHANNELS.objects.set(`${path}/1.md`, {
      body: render({
        source: 'slack', thread: key, id: '1', at: NOW.toISOString(), author: { kind: 'person', name: 'Cy', staff: false },
      }, text),
      options: {},
      version: `v-${key}`,
    });
  };
  return { e, thread };
}

/** A candidate of map 7, in `state`. */
function candidate(e, cluster, {
  state = 'checked', path = 'cdn/redirect-loops', name = 'Redirect loops', team = 'edge',
  centre = vec(1), threads = keys('a', 12), others = keys('o', 8),
} = {}) {
  e.DB.sqlite.prepare(`INSERT INTO topic_candidates (map, cluster, area, kind, team, threads,
      others, customers, centre, name, what, path, state, found_at)
    VALUES (7, ?, 'cdn', 'topic', ?, ?, ?, 3, ?, ?, ?, ?, ?, ?)`)
    .run(
      cluster,
      team,
      JSON.stringify(threads),
      JSON.stringify(others),
      packVectors([centre]),
      name,
      'redirects that send a page back to itself',
      path,
      state,
      NOW.toISOString(),
    );
}
const stateOf = (e, cluster) => ({ ...e.DB.sqlite.prepare('SELECT state, outcome FROM topic_candidates WHERE map = 7 AND cluster = ?').get(cluster) });
const centreRow = (e, path) => e.DB.sqlite.prepare('SELECT * FROM topic_centres WHERE path = ?').get(path);

describe('the reconcile in D1', () => {
  it('compares with the reconciled map before, and works on the newest reconciled one', async () => {
    const { e } = await world(null);
    // Map 8, a Rebuild's that only showed, is newer than 7, the reconciled one, and is neither.
    e.DB.sqlite.prepare(`INSERT INTO topic_maps (id, built_at, built_by, threads, k, map)
      VALUES (8, ?, 'Ada', 0, 0, '{"threads":[]}')`).run(new Date(NOW.getTime() + 1000).toISOString());
    assert.equal((await previousOf(e, 9)).id, 7);
    assert.equal((await proposeTopics({ DB: e.DB }, { now: NOW })).map, 7);
  });

  it('updates the centres it matched, keeps the candidates, and counts a map\'s misses once', async () => {
    const { e } = await world(null);
    const add = (id, status, by = null) => e.DB.sqlite.prepare(`INSERT INTO areas (team, id, name,
        what, enabled, path, changed_by, changed_at, status, parent, depth)
      VALUES ('edge', ?, ?, 'x', 1, ?, ?, ?, ?, ?, ?)`).run(id, id, `areas/${id}.md`, by, NOW.toISOString(), status, id.includes('/') ? 'cdn' : null, id.split('/').length);
    add('cdn', 'confirmed');
    add('cdn/old-draft', 'draft', BY);
    add('cdn/redirects', 'draft', BY);
    e.DB.sqlite.prepare("INSERT INTO topic_centres (path, centre, threads) VALUES ('cdn/old-draft', ?, 9), ('cdn/redirects', ?, 9)")
      .run(packVectors([vec(50)]), packVectors([vec(1, 3)]));
    // The map before, a cron's: the cluster of b's was one of it.
    e.DB.sqlite.prepare(`INSERT INTO topic_maps (id, built_at, built_by, threads, k, map,
        reconciled_at) VALUES (5, '2026-12-01T00:00:00Z', 'cron', 0, 0, ?, '2026-12-01T00:00:00Z')`)
      .run(JSON.stringify({ threads: keys('b', 10).map((key) => ({ key, topic: 0 })) }));
    const threads = new Map();
    for (const [p, axis] of [['a', 1], ['b', 2]]) {
      keys(p, 10).forEach((k, i) => threads.set(k, {
        team: 'edge', org: i % 2 ? 'acme' : 'globex', area: 'cdn', vector: vec(axis),
      }));
    }
    const built = {
      id: 7,
      parts: {
        mean: null,
        threads,
        clusters: [
          {
            id: 0, area: 'cdn', keys: keys('a', 10), centre: vec(1),
          },
          {
            id: 1, area: 'cdn', keys: keys('b', 10), centre: vec(2),
          },
        ],
        dissolved: [],
      },
    };
    const r = await reconcileMap(e, built, NOW);
    assert.deepEqual([r.matched, r.candidates, r.missed], [1, 1, 1]);
    assert.deepEqual({ ...centreRow(e, 'cdn/redirects'), centre: undefined }, {
      path: 'cdn/redirects', centre: undefined, threads: 10, customers: 2, map: 7, matched_at: NOW.toISOString(), missed: 0, missed_map: 7, removing: null, removed_at: null,
    });
    assert.equal(centreRow(e, 'cdn/old-draft').missed, 1);
    assert.equal(stateOf(e, 1).state, 'new');
    // Again: nothing more.
    await reconcileMap(e, built, NOW);
    assert.equal(centreRow(e, 'cdn/old-draft').missed, 1);
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM topic_candidates').get().n, 1);
  });
});

describe('the namer and Clef\'s check', () => {
  it('names each candidate once; a path a tree has is a match; a failed call names nothing', async () => {
    const { e } = await world(null);
    e.DB.sqlite.prepare(`INSERT INTO areas (team, id, name, what, enabled, path, changed_at, status,
        parent, depth) VALUES ('admin', 'cdn/purges', 'Purges', 'x', 1, 'areas/cdn/purges.md', ?, 'confirmed', 'cdn', 2)`)
      .run(NOW.toISOString());
    candidate(e, 1, { state: 'new', path: null, name: null });
    candidate(e, 2, { state: 'new', path: null, name: null });
    e.AI.namer = 'nothing useful';
    assert.equal((await nameCandidates(e, 7, NOW)).named, 0);
    assert.equal(e.DB.sqlite.prepare('SELECT tries FROM topic_candidates WHERE cluster = 1').get().tries, 1);
    e.AI.namer = JSON.stringify([
      { id: 0, name: 'Redirect loops', question: 'redirects that send a page back to itself' },
      { id: 1, name: 'Purges', question: 'purging the cache' },
    ]);
    assert.equal((await nameCandidates(e, 7, NOW)).named, 1);
    assert.deepEqual({ ...e.DB.sqlite.prepare('SELECT state, path, name FROM topic_candidates WHERE cluster = 1').get() }, {
      state: 'named', path: 'cdn/redirect-loops', name: 'Redirect loops',
    });
    assert.deepEqual(stateOf(e, 2), { state: 'matched', outcome: 'path' });
  });

  it('passes a question Clef says yes to on its threads and no to on the others; a failure is asked again', async () => {
    let fail = false;
    const { e, thread } = await world(null, {
      clef: (state) => {
        if (fail) {
          return null;
        }
        return /redirect/.test(state) ? 0.9 : 0.1;
      },
    });
    keys('a', 8).forEach((k) => thread(k, 'the redirect sends the page back to itself'));
    keys('o', 8).forEach((k) => thread(k, 'the purge did not clear the cache'));
    const row = {
      path: 'cdn/redirect-loops', what: 'redirect loops', threads: JSON.stringify(keys('a', 8)), others: JSON.stringify(keys('o', 8)),
    };
    assert.deepEqual(await checkCandidate(e, row), { pass: true, own: '8/8', others: '0/8' });
    // Clef says yes to everything: it tells nothing apart.
    assert.equal((await checkCandidate(e, { ...row, others: JSON.stringify(keys('a', 8)) })).pass, false);
    fail = true;
    assert.equal((await checkCandidate(e, row)).failed, true);
    // In the cron: a failed check leaves it named, to be asked again by a later run.
    candidate(e, 3, { state: 'named', threads: keys('a', 8) });
    await proposeTopics({ ...e, ARTIFACTS: undefined }, { now: NOW });
    assert.deepEqual(stateOf(e, 3), { state: 'named', outcome: 'check failed (1 of 3)' });
    fail = false;
    await proposeTopics({ ...e, ARTIFACTS: undefined }, { now: RUN(1) });
    assert.deepEqual(stateOf(e, 3), { state: 'checked', outcome: 'own 8/8, others 0/8' });
  });

  it('takes turns over the candidates whose check fails, and lets one go after CHECK_TRIES', async () => {
    const { e, thread } = await world(null, { clef: (state) => (/redirect/.test(state) ? 0.9 : 0.1) });
    keys('a', 8).forEach((k) => thread(k, 'the redirect sends the page back to itself'));
    keys('o', 8).forEach((k) => thread(k, 'the purge did not clear the cache'));
    // Two candidates first by customers whose threads are gone: their check always fails.
    for (const n of [1, 2]) {
      candidate(e, n, { state: 'named', path: `cdn/gone-${n}`, threads: keys('x', 8) });
    }
    e.DB.sqlite.exec('UPDATE topic_candidates SET customers = 9');
    candidate(e, 3, { state: 'named', threads: keys('a', 8) });
    const run = (i) => checkCandidates(e, 7, RUN(i));
    assert.deepEqual(await run(0), { checked: 0, no: 0, failed: 2 });
    // The next run: the one never tried before them.
    assert.deepEqual(await run(1), { checked: 1, no: 0, failed: 1 });
    assert.equal(stateOf(e, 3).state, 'checked');
    await run(2);
    await run(3);
    assert.deepEqual([stateOf(e, 1), stateOf(e, 2)], [
      { state: 'no', outcome: 'check failed (3 of 3)' },
      { state: 'no', outcome: 'check failed (3 of 3)' },
    ]);
    assert.deepEqual(await run(4), { checked: 0, no: 0, failed: 0 });
  });
});

describe('the cron writes drafts', { skip: !hasGit() && 'git is not installed' }, () => {
  it('writes a draft to the team\'s knowledge base as the inbox, with no thread in it, and records it', async () => {
    const srv = await gitServer();
    try {
      const { e } = await world(srv);
      candidate(e, 1);
      assert.deepEqual(await writeDrafts(e, 7, { now: NOW }), { written: 'cdn/redirect-loops' });
      const file = srv.show('kb-team-edge', 'areas/cdn/redirect-loops.md');
      assert.match(file, /\ntype: Topic\n/);
      assert.match(file, /\nstatus: draft\n/);
      assert.match(file, /\ngenerated: \{ by: inbox:topics, at: /);
      assert.doesNotMatch(file, /About a\d|acme|globex/i);
      assert.equal(file, draftFile('Redirect loops', 'redirects that send a page back to itself')
        .replace('---\n\nFound', `generated: { by: inbox:topics, at: ${NOW.toISOString()} }\n---\n\nFound`));
      // Compiled with its write: a draft of the cron's.
      assert.deepEqual({ ...e.DB.sqlite.prepare('SELECT status, changed_by FROM areas WHERE id = ?').get('cdn/redirect-loops') }, {
        status: 'draft', changed_by: BY,
      });
      assert.equal(stateOf(e, 1).state, 'written');
      assert.equal(centreRow(e, 'cdn/redirect-loops').threads, 12);
      const [w] = await cronWrites(e);
      assert.deepEqual([w.team, w.path, w.action, w.map, Boolean(w.commit)], ['edge', 'cdn/redirect-loops', 'draft', 7, true]);
      // The page counts it, and says who found it.
      const { topicsPage } = await import('../src/topicsapi.js');
      const page = await (await topicsPage(e, { email: 'ada@staff.example', teams: [{ slug: 'admin', role: 'member' }] }, {})).json();
      assert.deepEqual(page.areas.find((a) => a.id === 'cdn/redirect-loops').found, {
        threads: 12, customers: 3, at: NOW.toISOString(),
      });
      // A second candidate of the same path, or near its centre: a match, never a second file.
      candidate(e, 2, { name: 'Loops', path: 'cdn/loops', centre: vec(1, 4) });
      assert.deepEqual(await writeDrafts(e, 7, { now: NOW }), { matched: 'cdn/redirect-loops' });
      candidate(e, 3);
      assert.deepEqual(await writeDrafts(e, 7, { now: NOW }), { matched: 'cdn/redirect-loops' });
      assert.deepEqual(srv.files('kb-team-edge').filter((f) => f.startsWith('areas/') && !/(index|log)\.md$/.test(f)), ['areas/cdn/redirect-loops.md']);
    } finally {
      await srv.close();
    }
  });

  it('writes one at a time, DRAFTS_PER_MAP a map; a file there already is a 409, retried next run', async () => {
    const srv = await gitServer();
    try {
      const { e } = await world(srv);
      // A write under way: no second at once.
      candidate(e, 1, { state: 'writing', path: 'cdn/a' });
      e.DB.sqlite.prepare('UPDATE topic_candidates SET claimed_at = ?').run(NOW.toISOString());
      candidate(e, 2, { path: 'cdn/b', centre: vec(2) });
      assert.deepEqual(await writeDrafts(e, 7, { now: NOW }), { written: 0, waiting: true });
      // The map's limit.
      e.DB.sqlite.exec('UPDATE topic_candidates SET state = \'written\' WHERE cluster = 1');
      for (let i = 0; i < DRAFTS_PER_MAP - 1; i += 1) {
        candidate(e, 10 + i, { state: 'written', path: `cdn/w${i}`, centre: vec(10 + i) });
      }
      assert.deepEqual(await writeDrafts(e, 7, { now: NOW }), { written: 0, waiting: true });
      e.DB.sqlite.exec('DELETE FROM topic_candidates WHERE cluster >= 10');
      // A person's file at the path, not compiled yet: the create is refused, and nothing kept.
      srv.commitElsewhere('kb-team-edge', 'areas/cdn/b.md', '---\ntype: Topic\ntitle: B\ndescription: b things\n---\n\nB.\n');
      assert.deepEqual(await writeDrafts(e, 7, { now: NOW }), { conflict: 'cdn/b' });
      assert.deepEqual(stateOf(e, 2), { state: 'checked', outcome: 'conflict (1 of 3)' });
      assert.deepEqual(await cronWrites(e), []);
      // Compiled, it is a match, by the next run.
      await syncCatalogs(e);
      assert.deepEqual(await writeDrafts(e, 7, { now: NOW }), { written: 0 });
      assert.deepEqual(await writeDrafts(e, 7, { now: RUN(1) }), { matched: 'cdn/b' });
    } finally {
      await srv.close();
    }
  });

  it('takes turns over the drafts whose write fails, and lets one go after WRITE_TRIES', async () => {
    const { e } = await world(null);
    // The knowledge base refuses cdn/a every time (unreachable, say); cdn/b is written.
    const io = {
      read: KB_IO.read,
      write: async (env, repo, [change]) => (change.path === 'areas/cdn/a.md'
        ? { error: 'unreachable' } : { commit: 'c0ffee' }),
    };
    candidate(e, 1, { path: 'cdn/a' });
    e.DB.sqlite.exec('UPDATE topic_candidates SET customers = 9');
    candidate(e, 2, { path: 'cdn/b', centre: vec(2) });
    assert.deepEqual(await writeDrafts(e, 7, { io, now: RUN(0) }), { failed: 'cdn/a' });
    assert.deepEqual(stateOf(e, 1), { state: 'checked', outcome: 'failed: unreachable (1 of 3)' });
    // No file, so no centre of it left to match the next map's cluster.
    assert.equal(centreRow(e, 'cdn/a'), undefined);
    // The next run: the one never tried, before the one that failed.
    assert.deepEqual(await writeDrafts(e, 7, { io, now: RUN(1) }), { written: 'cdn/b' });
    assert.deepEqual(await writeDrafts(e, 7, { io, now: RUN(2) }), { failed: 'cdn/a' });
    assert.deepEqual(await writeDrafts(e, 7, { io, now: RUN(3) }), { failed: 'cdn/a' });
    assert.deepEqual(stateOf(e, 1), { state: 'no', outcome: 'failed: unreachable (3 of 3)' });
    assert.deepEqual(await writeDrafts(e, 7, { io, now: RUN(4) }), { written: 0 });
  });

  it('finishes a write whose run died after its push', async () => {
    const srv = await gitServer();
    try {
      const { e } = await world(srv);
      candidate(e, 1);
      // The run dies once the file is pushed: its candidate left writing, its record open.
      const io = {
        read: KB_IO.read,
        async write(...args) {
          await KB_IO.write(...args);
          throw new Error('the isolate went away');
        },
      };
      await writeDrafts(e, 7, { io, now: NOW });
      e.DB.sqlite.exec("UPDATE topic_candidates SET state = 'writing', claimed_at = '2026-12-14T11:00:00.000Z'");
      e.DB.sqlite.exec("INSERT INTO topic_writes (team, path, action, map, at) VALUES ('edge', 'cdn/redirect-loops', 'draft', 7, '2026-12-14T11:00:00.000Z')");
      assert.deepEqual(await writeDrafts(e, 7, { now: NOW }), { written: 'cdn/redirect-loops' });
      assert.equal((await cronWrites(e)).length, 1);
    } finally {
      await srv.close();
    }
  });
});

describe('the cron removes stale drafts', { skip: !hasGit() && 'git is not installed' }, () => {
  /** A draft of the cron's, written, that no cluster matched for STALE_MAPS maps. */
  async function stale(srv) {
    const w = await world(srv);
    candidate(w.e, 1);
    await writeDrafts(w.e, 7, { now: NOW });
    w.e.DB.sqlite.prepare('UPDATE topic_centres SET missed = ? WHERE path = ?').run(STALE_MAPS, 'cdn/redirect-loops');
    return w.e;
  }
  const follow = (e, person = 2) => setPersonFollowBy(e, {
    person, kind: 'area', target: 'cdn/redirect-loops', follow: true,
  });

  it('makes the path unfollowable first, a compile in between does not undo it, then deletes the file', async () => {
    const srv = await gitServer();
    try {
      const e = await stale(srv);
      const seen = {};
      const io = {
        async read(...args) {
          // Between the mark and the deletion: a compile, then a follow.
          e.DB.sqlite.exec('UPDATE knowledge_bases SET catalog_commit = NULL');
          await syncCatalogs(e);
          seen.follow = await follow(e);
          return KB_IO.read(...args);
        },
        write: KB_IO.write,
      };
      const r = await removeStaleDrafts(e, { io, now: NOW });
      assert.deepEqual(r, { removed: ['cdn/redirect-loops'] });
      assert.match(seen.follow.error, /no such/);
      assert.ok(!srv.files('kb-team-edge').includes('areas/cdn/redirect-loops.md'));
      const writes = await cronWrites(e);
      assert.deepEqual(writes.map((w) => w.action), ['draft', 'remove']);
      // Compiled out of areas, a day later: the path is free.
      await removeStaleDrafts(e, { now: NOW });
      assert.ok(centreRow(e, 'cdn/redirect-loops'));
      await removeStaleDrafts(e, { now: new Date(NOW.getTime() + 86400001) });
      assert.equal(centreRow(e, 'cdn/redirect-loops'), undefined);
    } finally {
      await srv.close();
    }
  });

  it('keeps one somebody follows, one somebody dismissed, and one that changed in between', async () => {
    const srv = await gitServer();
    try {
      const e = await stale(srv);
      // Followed: its confirmation was written, or is pending; either way it stays.
      e.DB.sqlite.exec("INSERT INTO person_follows_by (person, kind, target, added_at) VALUES (2, 'area', 'cdn/redirect-loops', '2026-12-13T00:00:00Z')");
      assert.deepEqual(await removeStaleDrafts(e, { now: NOW }), { kept: ['cdn/redirect-loops'] });
      e.DB.sqlite.exec('DELETE FROM person_follows_by');
      // Dismissed: not the cron's draft any more, so kept, and it stops the next proposal.
      e.DB.sqlite.exec("UPDATE areas SET status = 'dismissed' WHERE id = 'cdn/redirect-loops'");
      assert.deepEqual(await removeStaleDrafts(e, { now: NOW }), {});
      e.DB.sqlite.exec("UPDATE areas SET status = 'draft' WHERE id = 'cdn/redirect-loops'");
      // Renamed by a person between the read and the deletion: a 409, and the mark goes.
      const io = {
        async read(...args) {
          const read = await KB_IO.read(...args);
          srv.commitElsewhere('kb-team-edge', 'areas/cdn/redirect-loops.md', read.text.replace('title: Redirect loops', 'title: Loops'));
          return read;
        },
        write: KB_IO.write,
      };
      assert.deepEqual(await removeStaleDrafts(e, { io, now: NOW }), { conflict: ['cdn/redirect-loops'] });
      assert.equal(centreRow(e, 'cdn/redirect-loops').removing, null);
      assert.ok(srv.files('kb-team-edge').includes('areas/cdn/redirect-loops.md'));
      assert.equal((await follow(e)).ok, true);
      assert.deepEqual((await cronWrites(e)).map((w) => w.action), ['draft']);
    } finally {
      await srv.close();
    }
  });

  it('takes over a removal that died after its mark, and a matching map stops it', async () => {
    const srv = await gitServer();
    try {
      const e = await stale(srv);
      e.DB.sqlite.exec("UPDATE topic_centres SET removing = '2026-12-14T11:00:00.000Z'");
      // Unfollowable while it is marked.
      assert.match((await follow(e)).error, /no such/);
      // A map matched it meanwhile: the re-check takes the mark away.
      e.DB.sqlite.exec('UPDATE topic_centres SET missed = 0');
      const r = await removeDraft(e, {
        path: 'cdn/redirect-loops', team: 'edge', file: 'areas/cdn/redirect-loops.md', was: '2026-12-14T11:00:00.000Z',
      }, { now: NOW });
      assert.deepEqual(r, { outcome: 'matched' });
      e.DB.sqlite.prepare('UPDATE topic_centres SET missed = ?').run(STALE_MAPS);
      assert.deepEqual(await removeStaleDrafts(e, { now: NOW }), { removed: ['cdn/redirect-loops'] });
    } finally {
      await srv.close();
    }
  });
});
