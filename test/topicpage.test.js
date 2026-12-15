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
import { mergeArea } from '../src/topicsapi.js';
import {
  clusterPaths, examplesOf, mergeSuggestions, proposedTopics, taxonomyEvents, topicTree, treeRows,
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
      from: 'cdn/chains', into: 'cdn/loops', by: 'answers', score: 0.6,
    }]);
  });

  it('suggests no merge while Clef has asked too few, and none of a confirmed pair', async () => {
    const DB = db();
    const env = { DB };
    await compile(env, 'edge', [['cdn', AREA('CDN')], ['cdn/a', DRAFT('A')], ['cdn/b', TOPIC('B')], ['cdn/c', TOPIC('C')]]);
    threads(DB, ['k0', 'k1', 'k2', 'k3', 'k4']);
    answers(DB, ['k0', 'k1', 'k2', 'k3', 'k4'], ['cdn'], []);
    // Only two of five asked: no answer to go by, and no centres.
    answers(DB, ['k0', 'k1'], ['cdn', 'cdn/a', 'cdn/b', 'cdn/c']);
    assert.deepEqual(await mergeSuggestions(env, await treeRows(env)), []);
    answers(DB, ['k2', 'k3', 'k4'], ['cdn'], ['cdn/a', 'cdn/b', 'cdn/c']);
    // Asked of all now: the draft into the confirmed one; B and C, both confirmed, are left alone.
    assert.deepEqual((await mergeSuggestions(env, await treeRows(env))).map((m) => [m.from, m.into]), [['cdn/a', 'cdn/b']]);
  });

  it('puts a split\'s parts under their topic, and the catalog\'s proposals apart', async () => {
    const DB = db();
    const env = { DB };
    await compile(env, 'edge', [['cdn', AREA('CDN')], ['cdn/purges', TOPIC('Purges')], ['cdn/purges/keys', DRAFT('Keys')]]);
    threads(DB, ['k0', 'k1']);
    DB.sqlite.exec(`INSERT INTO topic_writes (team, path, action, at, done_at, split) VALUES
      ('edge', 'cdn/purges/keys', 'draft', '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z', 'cdn/purges');
      INSERT INTO topic_splits (map, kind, path, threads, customers, why, k, found_at)
      VALUES (2, 'topic', 'cdn/purges', 40, 9, '{"threads":true,"share":false}', 2, '2026-12-07T00:00:00Z');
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
    assert.deepEqual(s.why, ['threads']);
    assert.deepEqual(s.drafts, ['cdn/purges/keys']);
    assert.deepEqual(s.parts.map((p) => [p.name, p.state, p.threads]), [['Errors', 'checked', 1]]);
    // Two maps in a row only (`proposed`), each of its technology and its catalog's team.
    assert.deepEqual(out.features.map((f) => [f.kind, f.tech, f.name, f.teams, f.threads]), [
      ['feature', 'edge/thing', 'Thing', ['edge'], 2], ['product', 'edge/thing', 'Thing', ['edge'], 1],
    ]);
    assert.equal(out.features[0].examples.length, 2);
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
