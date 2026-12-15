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
import { execFileSync } from 'node:child_process';
import {
  areaFile, areaNames, areasFor, checkArea, compileAreas, TOPIC_TYPE, uncountedTopics,
} from '../src/areas.js';
import { storeCatalog } from '../src/catalog.js';
import { setPersonFollowBy } from '../src/follows.js';
import { syncCatalogs } from '../src/catalogsync.js';
import { checkChanges, writeKnowledge } from '../src/agent/kbwrite.js';
import {
  areaQuestions, areasToAsk, BUILT_IN_AREAS, TOPICS, topicsOf, vocab,
} from '../src/label.js';
import { d1 } from './d1.js';
import { fakeRepo } from './fakes.js';
import { gitServer, hasGit } from './git-server.js';

const CDN = areaFile({ title: 'Caching and delivery', what: 'caching and delivery: purging and cache rules' });
const SEARCH = areaFile({ title: 'Site search', what: 'site search: ranking, indexing and search results' });
const PURGES = areaFile({ title: 'Purges and stale cache', what: 'purging a CDN cache and pages that stay stale', type: TOPIC_TYPE });

const kb = (DB, slug) => DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
  VALUES ('kb-team-${slug}', 'team', '${slug}', 'r', '2026-11-20T00:00:00Z')`);

describe('areas', () => {
  it('are an Area per file under areas/, its title the name, its description what Clef is asked', () => {
    assert.equal(checkArea('areas/cdn.md', CDN), null);
    assert.equal(checkArea('issues/x.md', 'anything'), null);
    // Its topics are under it, type Topic, three levels at most.
    assert.equal(checkArea('areas/cdn/purges.md', PURGES), null);
    assert.equal(checkArea('areas/cdn/purges/fastly.md', PURGES), null);
    assert.equal(checkArea('areas/cdn/index.md', '# index'), null);
    assert.match(checkArea('areas/cdn/purges.md', CDN), /type Topic below/);
    assert.match(checkArea('areas/cdn.md', PURGES), /type Area at areas\/<area>\.md/);
    assert.match(checkArea('areas/a/b/c/d.md', PURGES), /three levels at most/);
    assert.match(checkArea('areas/cdn/Purges.md', PURGES), /its id/);
    assert.match(checkArea('areas/cdn/purges.md', PURGES.replace('---\n\n', 'status: maybe\n---\n\n')), /status is draft, confirmed/);
    assert.match(checkArea('areas/cdn/purges.md', PURGES.replace('---\n\n', 'moved_from: [Not A Path]\n---\n\n')), /moved_from/);
    assert.match(checkArea('areas/Bad_Id.md', CDN), /path is its id/);
    assert.match(checkArea('areas/cdn.md', CDN.replace('type: Area', 'type: Reference')), /areas and topics only/);
    assert.match(checkArea('areas/cdn.md', CDN.replace(/description: .*\n/, '')), /description/);
    assert.match(checkChanges([{ path: 'areas/x.md', content: CDN.replace('title: Caching and delivery', 'title:') }], { staff: true, kind: 'team' }), /title/);
    // People author them, not agents.
    assert.match(checkChanges([{ path: 'areas/cdn.md', content: CDN }], { kind: 'team' }), /admin team and team managers/);
    assert.equal(checkChanges([{ path: 'areas/cdn.md', content: CDN }], { staff: true, kind: 'team' }), null);
    const rows = compileAreas([
      { path: 'areas/cdn.md', text: CDN },
      { path: 'areas/search.md', text: SEARCH.replace('---\n\n', 'enabled: false\n---\n\n') },
      { path: 'areas/index.md', text: '# index' },
      { path: 'areas/broken.md', text: 'no frontmatter' },
    ]);
    assert.deepEqual(rows.map((r) => [r.id, r.name, r.enabled]), [['cdn', 'Caching and delivery', true], ['search', 'Site search', false]]);
  });

  it('are the built-in list until a team writes any, then every team\'s, each id once', async () => {
    const DB = d1({ teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix' }] });
    ['admin', 'helix'].forEach((s) => kb(DB, s));
    const env = { DB };
    assert.deepEqual((await areasToAsk(env)).map((a) => a.id), Object.keys(TOPICS));
    assert.equal((await vocab(env)).topics.cdn, 'Caching and delivery');
    await storeCatalog(env, { team: 'admin', repo: 'kb-team-admin' }, {
      rows: [], moves: [], areas: compileAreas([{ path: 'areas/cdn.md', text: CDN }]),
    });
    await storeCatalog(env, { team: 'helix', repo: 'kb-team-helix' }, {
      rows: [],
      moves: [],
      areas: compileAreas([
        { path: 'areas/search.md', text: SEARCH },
        { path: 'areas/cdn.md', text: CDN.replace('Caching and delivery', 'CDN') },
      ]),
    });
    const asked = await areasToAsk(env);
    // The admin team's of an id; the measured order first, the others after.
    assert.deepEqual(asked.map((a) => [a.id, a.name]), [['cdn', 'Caching and delivery'], ['search', 'Site search']]);
    assert.deepEqual(Object.keys(areaQuestions(asked)), ['topic.cdn', 'topic.search']);
    assert.match(areaQuestions(asked)['topic.search'].instructions, /^Is this thread about site search/);
    assert.deepEqual(topicsOf({ 'topic.search': { noul: 0.9 }, 'topic.seo': { noul: 0.9 } }, asked), { search: 0.9 });
    assert.deepEqual(await areaNames(env), { cdn: 'Caching and delivery', search: 'Site search' });
    // The built-in names stay under the teams', for the labels from before.
    assert.equal((await vocab(env)).topics.seo, 'SEO');
    // Turned off by every team that has it, it is not asked.
    DB.sqlite.exec("UPDATE areas SET enabled = 0 WHERE id = 'search'");
    assert.deepEqual((await areasFor(env, { fallback: BUILT_IN_AREAS })).map((a) => a.id), ['cdn']);
  });

  it('are a tree: topics by path, under their area, with a status', () => {
    const rows = compileAreas([
      { path: 'areas/cdn.md', text: CDN },
      { path: 'areas/cdn/purges.md', text: PURGES.replace('---\n\n', 'moved_from: [cdn/stale]\nconfirmed: { by: ada@staff.example, at: 2026-11-20T10:00:00Z, via: page }\n---\n\n') },
      { path: 'areas/cdn/purges/fastly.md', text: PURGES.replace('Purges and stale cache', 'Fastly purges').replace('---\n\n', 'status: draft\n---\n\n') },
      { path: 'areas/cdn/index.md', text: '# cdn' },
    ]);
    assert.deepEqual(rows.map((r) => [r.id, r.parent, r.depth, r.status]), [
      ['cdn', null, 1, 'confirmed'],
      ['cdn/purges', 'cdn', 2, 'confirmed'],
      ['cdn/purges/fastly', 'cdn/purges', 3, 'draft'],
    ]);
    assert.deepEqual(rows[1].confirmed, { by: 'ada@staff.example', at: '2026-11-20T10:00:00Z', via: 'page' });
    assert.deepEqual(rows[1].moved, ['cdn/stale']);
  });

  it('asks Clef what it asked before: the confirmed areas that are on, not their topics', async () => {
    const DB = d1({ teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix' }] });
    ['admin', 'helix'].forEach((s) => kb(DB, s));
    const env = { DB };
    await storeCatalog(env, { team: 'admin', repo: 'kb-team-admin' }, {
      rows: [],
      moves: [],
      areas: compileAreas([
        { path: 'areas/cdn.md', text: CDN },
        { path: 'areas/cdn/purges.md', text: PURGES },
        { path: 'areas/later.md', text: SEARCH.replace('Site search', 'Later').replace('---\n\n', 'status: draft\n---\n\n') },
        { path: 'areas/gone.md', text: SEARCH.replace('Site search', 'Gone').replace('---\n\n', 'status: retired\n---\n\n') },
      ]),
    });
    // A topic under another team's area is one of the tree all the same.
    await storeCatalog(env, { team: 'helix', repo: 'kb-team-helix' }, {
      rows: [],
      moves: [],
      areas: compileAreas([
        { path: 'areas/cdn/edge-rules.md', text: PURGES.replace('Purges and stale cache', 'Edge rules') },
        { path: 'areas/nowhere/lost.md', text: PURGES.replace('Purges and stale cache', 'Lost') },
      ]),
    });
    assert.deepEqual((await areasToAsk(env)).map((a) => a.id), ['cdn']);
    assert.deepEqual([...await uncountedTopics(env)].sort(), ['gone', 'later']);
    // Every one is named, for the labels from before.
    assert.equal((await areaNames(env))['cdn/edge-rules'], 'Edge rules');
    assert.deepEqual(DB.rows('SELECT id, parent, depth FROM areas WHERE team = \'helix\' ORDER BY id'), [
      { id: 'cdn/edge-rules', parent: 'cdn', depth: 2 },
      { id: 'nowhere/lost', parent: 'nowhere', depth: 2 },
    ]);
  });

  it('rewrites what D1 keeps under a moved path once, unless the old path is still a topic', async () => {
    const DB = d1({
      teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix' }],
      people: [{ id: 1, email: 'ada@staff.example', name: 'Ada' }],
    });
    ['admin', 'helix'].forEach((s) => kb(DB, s));
    const env = { DB };
    const store = (team, files) => storeCatalog(env, { team, repo: `kb-team-${team}` }, { rows: [], moves: [], areas: compileAreas(files) });
    await store('admin', [{ path: 'areas/cdn.md', text: CDN }, { path: 'areas/cdn/stale.md', text: PURGES }]);
    DB.sqlite.exec(`INSERT INTO person_follows_by (person, kind, target, added_at) VALUES (1, 'area', 'cdn/stale', 'x');
      INSERT INTO team_follows_by (team, kind, target, added_at) VALUES ('helix', 'area', 'cdn/stale', 'x');
      INSERT INTO thread_areas (thread, area, p) VALUES ('t1', 'cdn/stale', 0.9), ('t2', 'cdn/stale', 0.8), ('t2', 'cdn/purges', 0.7)`);
    const moved = PURGES.replace('---\n\n', 'moved_from: [cdn/stale]\n---\n\n');
    const r = await store('admin', [{ path: 'areas/cdn.md', text: CDN }, { path: 'areas/cdn/purges.md', text: moved }]);
    assert.equal(r.moved, 1);
    assert.deepEqual(DB.rows('SELECT target FROM person_follows_by'), [{ target: 'cdn/purges' }]);
    assert.deepEqual(DB.rows('SELECT target FROM team_follows_by'), [{ target: 'cdn/purges' }]);
    // A thread in both keeps the one it had of the new path.
    assert.deepEqual(DB.rows('SELECT thread, area, p FROM thread_areas ORDER BY thread'), [
      { thread: 't1', area: 'cdn/purges', p: 0.9 }, { thread: 't2', area: 'cdn/purges', p: 0.7 },
    ]);
    assert.deepEqual(DB.rows('SELECT team, old, topic FROM topic_moves'), [{ team: 'admin', old: 'cdn/stale', topic: 'cdn/purges' }]);
    // A label from before is named as the topic it is now.
    assert.equal((await areaNames(env))['cdn/stale'], 'Purges and stale cache');
    // Compiled again: nothing new moved, nothing rewritten (a new follow of the old path stays).
    DB.sqlite.exec("INSERT INTO person_follows_by (person, kind, target, added_at) VALUES (1, 'area', 'cdn/stale', 'x')");
    assert.equal((await store('admin', [{ path: 'areas/cdn.md', text: CDN }, { path: 'areas/cdn/purges.md', text: moved }])).moved, 0);
    assert.equal(DB.rows("SELECT COUNT(*) AS n FROM person_follows_by WHERE target = 'cdn/stale'")[0].n, 1);
    DB.sqlite.exec("DELETE FROM person_follows_by WHERE target = 'cdn/stale'");
    // A path another team's tree still has is that team's topic: only mapped.
    await store('helix', [{ path: 'areas/seo.md', text: SEARCH }]);
    DB.sqlite.exec("INSERT INTO person_follows_by (person, kind, target, added_at) VALUES (1, 'area', 'seo', 'x')");
    await store('admin', [{ path: 'areas/cdn.md', text: CDN }, { path: 'areas/cdn/purges.md', text: moved }, { path: 'areas/search.md', text: SEARCH.replace('---\n\n', 'moved_from: [seo]\n---\n\n') }]);
    assert.deepEqual(DB.rows("SELECT target FROM person_follows_by WHERE target IN ('seo', 'search')"), [{ target: 'seo' }]);
  });

  it('moves a follow made while an older commit was compiled, whatever the compile read before its batch', async () => {
    // The trace of docs/models/TopicMovesBrokenBefore.cfg: a compile of the head reads the team's
    // moves, an older commit's compile lands before its batch does, and someone follows a path of
    // that older tree in between.
    const DB = d1({
      teams: [{ slug: 'admin', name: 'Admin' }],
      people: [{ id: 1, email: 'ada@staff.example', name: 'Ada' }],
    });
    kb(DB, 'admin');
    const tree = (k) => [{ path: 'areas/cdn.md', text: CDN }, ...[
      [],
      [{ path: 'areas/cdn/purges.md', text: PURGES.replace('---\n\n', 'moved_from: [cdn/stale]\n---\n\n') }],
      [{ path: 'areas/cdn/flush.md', text: PURGES.replace('---\n\n', 'moved_from: [cdn/purges, cdn/stale]\n---\n\n') }],
    ][k]];
    const store = (env, k) => storeCatalog(env, { team: 'admin', repo: 'kb-team-admin', commit: `c${k}` }, {
      rows: [], moves: [], areas: compileAreas(tree(k)),
    });
    await store({ DB }, 2);
    let release;
    const held = new Promise((r) => {
      release = r;
    });
    const gated = {
      prepare: (q) => DB.prepare(q),
      batch: async (statements) => {
        await held;
        return DB.batch(statements);
      },
    };
    // The cron's compile of the head has read the moves (the head's), and waits for its batch.
    const cron = store({ DB: gated }, 2);
    await new Promise((r) => {
      setTimeout(r, 20);
    });
    // A write's compile of the commit before it lands, and Ada follows a topic of that tree.
    await store({ DB }, 1);
    DB.sqlite.exec("INSERT INTO person_follows_by (person, kind, target, added_at) VALUES (1, 'area', 'cdn/purges', 'x')");
    release();
    await cron;
    assert.deepEqual(DB.rows('SELECT id FROM areas ORDER BY id'), [{ id: 'cdn' }, { id: 'cdn/flush' }]);
    assert.deepEqual(DB.rows('SELECT target FROM person_follows_by'), [{ target: 'cdn/flush' }]);
  });

  it('follows a path only while it is a topic as the follow is written', async () => {
    // The trace of docs/models/TopicMovesBrokenFollow.cfg: the move's compile lands between the
    // follow's check of the path and its insert.
    const DB = d1({
      teams: [{ slug: 'admin', name: 'Admin' }],
      people: [{ id: 1, email: 'ada@staff.example', name: 'Ada' }],
    });
    kb(DB, 'admin');
    const store = (files) => storeCatalog({ DB }, { team: 'admin', repo: 'kb-team-admin' }, {
      rows: [], moves: [], areas: compileAreas([{ path: 'areas/cdn.md', text: CDN }, ...files]),
    });
    await store([{ path: 'areas/cdn/stale.md', text: PURGES }]);
    const moving = {
      prepare: (q) => {
        const st = DB.prepare(q);
        return /^INSERT OR IGNORE INTO person_follows_by/.test(q) ? {
          bind: (...a) => ({
            run: async () => {
              await store([{ path: 'areas/cdn/purges.md', text: PURGES.replace('---\n\n', 'moved_from: [cdn/stale]\n---\n\n') }]);
              return st.bind(...a).run();
            },
          }),
        } : st;
      },
    };
    const r = await setPersonFollowBy({ DB: moving }, {
      person: 1, kind: 'area', target: 'cdn/stale', follow: true,
    });
    assert.equal(r.error, 'no such area');
    assert.deepEqual(DB.rows('SELECT target FROM person_follows_by'), []);
    // Followed once it is there, again as it is now.
    assert.equal((await setPersonFollowBy({ DB }, {
      person: 1, kind: 'area', target: 'cdn/purges', follow: true,
    })).changed, true);
    assert.equal((await setPersonFollowBy({ DB }, {
      person: 1, kind: 'area', target: 'cdn/purges', follow: true,
    })).changed, false);
  });

  it('are compiled by the cron with the catalog, from the same commit', async () => {
    const DB = d1({ teams: [{ slug: 'admin', name: 'Admin' }] });
    kb(DB, 'admin');
    const repos = { 'kb-team-admin': { 'areas/cdn.md': CDN, 'areas/search.md': SEARCH, 'issues/a.md': 'x' } };
    const env = { DB, ARTIFACTS: { get: async (name) => fakeRepo(repos[name]) } };
    assert.deepEqual(await syncCatalogs(env), { compiled: ['admin'], failed: 0 });
    assert.deepEqual(DB.rows('SELECT id FROM areas ORDER BY id'), [{ id: 'cdn' }, { id: 'search' }]);
    assert.deepEqual(await syncCatalogs(env), { compiled: [], failed: 0 });
    repos['kb-team-admin'] = { 'issues/a.md': 'x' };
    assert.deepEqual(await syncCatalogs(env), { compiled: ['admin'], failed: 0 });
    assert.deepEqual(DB.rows('SELECT id FROM areas'), []);
  });
});

describe('the areas bootstrap', () => {
  it('writes the built-in areas as files that compile back to the same questions', () => {
    const out = execFileSync(process.execPath, [new URL('../scripts/areas-bootstrap.mjs', import.meta.url).pathname], { encoding: 'utf8' });
    const rows = compileAreas(JSON.parse(out).map((c) => ({ path: c.path, text: c.content })));
    const byId = (x, y) => x.id.localeCompare(y.id);
    const got = rows.map((r) => ({ id: r.id, name: r.name, what: r.what })).sort(byId);
    assert.deepEqual(got, [...BUILT_IN_AREAS].sort(byId));
  });
});

describe('a write of a team\'s areas', { skip: !hasGit() && 'git is not installed' }, () => {
  it('compiles them', async () => {
    const srv = await gitServer();
    try {
      srv.create('kb-team-admin');
      const DB = d1({ teams: [{ slug: 'admin', name: 'Admin' }], people: [{ id: 1, email: 'ada@staff.example', name: 'Ada' }] });
      kb(DB, 'admin');
      const env = { DB, ARTIFACTS: srv.artifacts };
      await writeKnowledge(env, 'kb-team-admin', [{ path: 'areas/search.md', content: SEARCH }], {
        message: 'm', by: 'human:ada@staff.example', at: '2026-11-20T10:00:00.000Z', logEntry: 'e', staff: true,
      });
      assert.deepEqual(DB.rows('SELECT team, id, name, changed_by FROM areas'), [
        {
          team: 'admin', id: 'search', name: 'Site search', changed_by: 'ada@staff.example',
        },
      ]);
      // A topic moved under another area in one write keeps its path's follows.
      const by = {
        message: 'm', by: 'human:ada@staff.example', at: '2026-11-20T11:00:00.000Z', logEntry: 'e', staff: true,
      };
      await writeKnowledge(env, 'kb-team-admin', [{ path: 'areas/cdn.md', content: CDN }, { path: 'areas/cdn/purges.md', content: PURGES }], by);
      DB.sqlite.exec("INSERT INTO person_follows_by (person, kind, target, added_at) VALUES (1, 'area', 'cdn/purges', 'x')");
      await writeKnowledge(env, 'kb-team-admin', [
        { path: 'areas/cdn/purges.md', delete: true },
        { path: 'areas/search/purges.md', content: PURGES },
      ], by);
      assert.match(srv.show('kb-team-admin', 'areas/search/purges.md'), /moved_from: \[cdn\/purges\]/);
      assert.deepEqual(DB.rows('SELECT target FROM person_follows_by'), [{ target: 'search/purges' }]);
      assert.deepEqual(DB.rows('SELECT old, topic FROM topic_moves'), [{ old: 'cdn/purges', topic: 'search/purges' }]);
    } finally {
      await srv.close();
    }
  });
});
