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

// The knowledge-base agent's reviews of the cron's drafts (docs/models/TopicReview.tla). Made-up
// teams, customers, paths and text only.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import {
  createRegistry, defineExtension, defineTool, Harness, MemoryStorage,
} from '@earendil-works/pi-durable';
import { d1 } from './d1.js';
import { gitServer, hasGit } from './git-server.js';
import { syncCatalogs } from '../src/catalogsync.js';
import { checkChanges, commitChanges, writeKnowledge } from '../src/agent/kbwrite.js';
import { memfs } from '../src/agent/memfs.js';
import { opspileExtension } from '../src/agent/tools.js';
import { BY } from '../src/topicdrafts.js';
import {
  dueReviews, MAX_NOTE, MAX_REVIEW_MS, noteText, RESETS_PER_RUN, resetStaleAnswers, reviewedTopics,
  reviewNote, REVIEWS_PER_RUN, runReviews, startReview, sweepReviews,
} from '../src/topicreviews.js';
import { RUN_MS } from '../src/topicconfirm.js';
import {
  claimReviewWrite, releaseReviewWrite, REVIEW_STAMP, reviewChanges, reviewOf, reviewPin,
  reviewPrompt, reviewReads, reviewRefusal,
  reviewsOf, topicReview, topicReviewExtension, topicReviewState, topicThreads,
} from '../src/agent/topicreview.js';

const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const ENV = {
  AGENT_MODEL: 'made-up',
  AGENT_BASE_URL: 'https://made-up.example',
  BEDROCK_API_KEY: 'made-up',
};
const ctx = BACKGROUND_CONTEXT;

const AREA = '---\ntype: Area\ntitle: CDN\ndescription: the CDN\n---\n\nThe CDN.\n';
/** A topic's file: a draft of the inbox's unless `status` or `by` say otherwise. */
const topic = (title, what, { status = 'draft', by = BY, more = '' } = {}) => `---\ntype: Topic\ntitle: ${title}\ndescription: ${what}\n${status === 'confirmed' ? '' : `status: ${status}\n`}${more}generated: { by: ${by}, at: 2026-12-08T16:30:00.000Z }\n---\n\nFound by the inbox.\n`;

/** The knowledge-base agents, as the Worker reaches them, answering with `answers`. */
function fakeAgents(answers = {}) {
  const calls = [];
  return {
    calls,
    idFromName: (name) => name,
    get: (name) => ({
      // eslint-disable-next-line no-underscore-dangle
      __unsafe_ensureInitialized: async () => {},
      topicReview: async (note) => {
        calls.push([name, 'topicReview', note]);
        return answers.topicReview ? answers.topicReview(note) : { ok: true, accepted: true };
      },
      topicReviewState: async (q) => {
        calls.push([name, 'topicReviewState', q]);
        return answers.topicReviewState ? answers.topicReviewState(q) : { state: 'running' };
      },
    }),
  };
}

/** A draft of `team` at `path` in D1, as the compile has it, and the cron's done write of it. */
function cronDraft(DB, path, {
  team = 'edge', by = BY, status = 'draft', at = NOW - 3600000,
} = {}) {
  DB.sqlite.prepare(`INSERT INTO areas (team, id, name, what, enabled, path, changed_by, changed_at,
      status, parent, depth) VALUES (?, ?, ?, 'x', 1, ?, ?, ?, ?, ?, ?)`)
    .run(team, path, path, `areas/${path}.md`, by, iso(at), status, path.split('/').slice(0, -1).join('/'), path.split('/').length);
  return DB.sqlite.prepare(`INSERT INTO topic_writes (team, path, action, map, at, commit_id, done_at)
    VALUES (?, ?, 'draft', 7, ?, 'c0ffee', ?) RETURNING id`).get(team, path, iso(at), iso(at)).id;
}

const envOf = (DB, agents = fakeAgents()) => ({ ...ENV, DB, AGENTS: agents });
const rows = (DB) => DB.sqlite.prepare('SELECT write_id, path, submitted_at IS NOT NULL AS taken, outcome FROM topic_reviews ORDER BY id').all().map((r) => ({ ...r }));

describe('the cron starts the reviews', () => {
  it('reviews each draft the cron wrote once, by its knowledge base\'s agent, a few a run', async () => {
    const DB = d1();
    const paths = Array.from({ length: REVIEWS_PER_RUN + 1 }, (_, i) => `cdn/topic-${i}`);
    paths.forEach((p, i) => cronDraft(DB, p, { at: NOW - (10 - i) * 60000 }));
    // A removal starts none; nor does a write not done yet.
    DB.sqlite.exec(`INSERT INTO topic_writes (team, path, action, at, done_at) VALUES
      ('edge', 'cdn/old', 'remove', '${iso(NOW - 60000)}', '${iso(NOW - 60000)}'),
      ('edge', 'cdn/half', 'draft', '${iso(NOW - 60000)}', NULL)`);
    const agents = fakeAgents();
    assert.deepEqual(await runReviews(envOf(DB, agents), NOW), {
      open: 0, ended: 0, submitted: 0, reset: 0, started: REVIEWS_PER_RUN,
    });
    const asked = agents.calls.map(([name, what, note]) => [name, what, note.path, note.team]);
    assert.deepEqual(asked, paths
      .slice(0, REVIEWS_PER_RUN).map((p) => ['kb:edge:', 'topicReview', p, 'edge']));
    assert.deepEqual(agents.calls[0][2], {
      id: 1, team: 'edge', path: 'cdn/topic-0', action: 'draft', commit: 'c0ffee',
    });
    // The next run asks where the open ones stand, and starts the last.
    const later = NOW + 20 * 60000;
    assert.equal((await runReviews(envOf(DB, agents), later)).started, 1);
    assert.equal((await runReviews(envOf(DB, agents), later)).started, 0);
    assert.deepEqual(rows(DB).map((r) => r.path), paths);
    assert.deepEqual(await dueReviews(envOf(DB), later), []);
  });

  it('writes one row of a write, also when two runs start it at once', async () => {
    const DB = d1();
    const id = cronDraft(DB, 'cdn/redirect-loops');
    const [w] = await dueReviews({ DB }, NOW);
    const [a, b] = await Promise.all([startReview({ DB }, w, NOW), startReview({ DB }, w, NOW)]);
    assert.equal([a, b].filter(Boolean).length, 1);
    assert.equal(rows(DB).length, 1);
    assert.equal(rows(DB)[0].write_id, id);
    // And again later: none.
    assert.equal(await startReview({ DB }, w, NOW + 1), null);
  });

  it('asks nobody about a draft that is no draft of the inbox\'s any more', async () => {
    const DB = d1();
    cronDraft(DB, 'cdn/confirmed', { status: 'confirmed' });
    cronDraft(DB, 'cdn/theirs', { by: 'ada@staff.example' });
    DB.sqlite.exec(`INSERT INTO topic_writes (team, path, action, at, done_at)
      VALUES ('edge', 'cdn/removed', 'draft', '${iso(NOW - 60000)}', '${iso(NOW - 60000)}')`);
    const agents = fakeAgents();
    assert.deepEqual(await runReviews(envOf(DB, agents), NOW), {
      open: 0, ended: 0, submitted: 0, reset: 0, started: 0, gone: 3,
    });
    assert.deepEqual(agents.calls, []);
    assert.deepEqual(rows(DB).map((r) => r.outcome), ['gone', 'gone', 'gone']);
    // Not on the page either.
    assert.equal((await reviewedTopics({ DB })).size, 0);
  });

  it('asks again one not taken, ends one that settled, and gives up after a while', async () => {
    const DB = d1();
    ['cdn/a', 'cdn/b'].forEach((p) => cronDraft(DB, p));
    let refuse = true;
    const agents = fakeAgents({
      topicReview: ({ id }) => (refuse && id === 2 ? { error: 'missing AGENT_MODEL' } : { ok: true }),
      topicReviewState: ({ id }) => (id === 1
        ? { state: 'settled', status: 'done', note: 'Asks about the origin too.' } : { state: 'unknown' }),
    });
    await runReviews(envOf(DB, agents), NOW);
    assert.deepEqual(DB.sqlite.prepare('SELECT id, submitted_at IS NOT NULL AS taken, error FROM topic_reviews').all().map((r) => ({ ...r })), [
      { id: 1, taken: 1, error: null },
      { id: 2, taken: 0, error: 'missing AGENT_MODEL' },
    ]);
    refuse = false;
    const sweep = (at) => sweepReviews(envOf(DB, agents), at);
    assert.deepEqual(await sweep(NOW + 20 * 60000), { open: 1, ended: 1, submitted: 1 });
    assert.deepEqual({ ...DB.sqlite.prepare('SELECT outcome, note FROM topic_reviews WHERE id = 1').get() }, {
      outcome: 'done', note: 'Asks about the origin too.',
    });
    // Taken, but its agent does not know it (a restart before its prompt went in): asked again.
    assert.deepEqual(await sweep(NOW + 40 * 60000), { open: 1, ended: 0, submitted: 1 });
    assert.deepEqual(await sweep(NOW + MAX_REVIEW_MS + 1), { open: 0, ended: 1, submitted: 0 });
    assert.deepEqual(rows(DB).map((r) => r.outcome), ['done', 'timeout']);
    assert.deepEqual([...(await reviewedTopics({ DB })).values()].map((r) => r.state), ['done', 'timeout']);
  });

  it('does nothing without agents', async () => {
    assert.deepEqual(await runReviews({ DB: d1() }, NOW), { skipped: 'agents off' });
  });
});

describe('the closing note and the reset', () => {
  /** D1 with topic cdn/loops: a thread of a customer, by a person, with a title. */
  function topicDb() {
    const DB = d1();
    DB.sqlite.exec(`INSERT INTO orgs (slug, name, updated_at) VALUES ('acme', 'Acme Rockets', 'x');
      INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, path, updated_at, title)
        VALUES ('t1', 'slack', 'E1', 'C1', '1', 'acme', 'edge', 'channel', 'p', 'x', 'Checkout loops back to cart');
      INSERT INTO messages (source, tenant, channel_id, thread, id, at, author) VALUES ('slack', 'E1', 'C1', 't1', '1', 'x', 'Dana Example');
      INSERT INTO thread_areas (thread, area, p) VALUES ('t1', 'cdn/loops', 0.9)`);
    return DB;
  }
  const row = { id: 1, path: 'cdn/loops', now_path: null };

  it('keeps the note\'s text, short, and none that names a customer, a person or a thread', async () => {
    const DB = topicDb();
    assert.equal(noteText('**Asks** about [loops](https://x.example) between `hosts` now.\n\n- and hops'), 'Asks about loops between hosts now. and hops');
    assert.equal(await reviewNote({ DB }, row, 'It asks about *loops between hosts* now.'), 'It asks about loops between hosts now.');
    assert.equal(await reviewNote({ DB }, row, 'Mostly the Acme Rockets checkout.'), null);
    assert.equal(await reviewNote({ DB }, row, 'As acme said.'), null);
    assert.equal(await reviewNote({ DB }, row, 'Dana asked for it.'), null);
    assert.equal(await reviewNote({ DB }, row, 'Like "checkout loops back to cart".'), null);
    assert.equal(await reviewNote({ DB }, row, 'See https://example.com/t/1.'), null);
    assert.equal(await reviewNote({ DB }, row, 'See slack:E1:C1:1 for it.'), null);
    assert.equal(await reviewNote({ DB }, row, ''), null);
    const long = await reviewNote({ DB }, row, 'word '.repeat(400));
    assert.ok(long.length <= MAX_NOTE && long.endsWith('…'));
  });

  it('stores what the sweep let through, and nothing it withheld', async () => {
    const DB = topicDb();
    cronDraft(DB, 'cdn/loops');
    const agents = fakeAgents({
      topicReviewState: () => ({ state: 'settled', status: 'done', note: 'Acme Rockets loops, fixed.' }),
    });
    await runReviews(envOf(DB, agents), NOW);
    await sweepReviews(envOf(DB, agents), NOW + 60000);
    assert.deepEqual({ ...DB.sqlite.prepare('SELECT outcome, note FROM topic_reviews').get() }, { outcome: 'done', note: null });
  });

  it('resets the answers a few reviews a run, the runs taking turns, so none that never compiles starves the rest', async () => {
    const DB = d1();
    const n = RESETS_PER_RUN + 2;
    for (let i = 1; i <= n; i += 1) {
      DB.sqlite.prepare(`INSERT INTO topic_reviews (write_id, team, repo, path, action, started_at,
          ended_at, outcome, stale) VALUES (?, 'edge', 'kb-team-edge', ?, 'draft', ?, ?, 'done', ?)`)
        .run(i, `cdn/t${i}`, iso(NOW), iso(NOW), JSON.stringify([{ path: `cdn/t${i}`, what: 'new' }]));
    }
    // The last one alone compiled its new question; the rest a person changed since.
    DB.sqlite.exec(`INSERT INTO areas (team, id, name, what, enabled, path, status, parent, depth)
      VALUES ('edge', 'cdn/t${n}', 'T', 'new', 1, 'areas/cdn/t${n}.md', 'draft', 'cdn', 2)`);
    let reset = 0;
    for (let run = 0; run < 3; run += 1) {
      // eslint-disable-next-line no-await-in-loop
      reset += await resetStaleAnswers({ DB }, NOW + run * RUN_MS);
    }
    assert.equal(reset, 1);
    assert.ok(DB.sqlite.prepare(`SELECT reset_at FROM topic_reviews WHERE path = 'cdn/t${n}'`).get().reset_at);
  });
});

describe('what a review changed', () => {
  const was = (name, what, moved = []) => ({ name, what, moved });
  it('tells a new question, a new title, a move and a merge, and the paths whose answers are stale', () => {
    assert.deepEqual(reviewChanges('cdn/loops', [
      { path: 'cdn/loops', was: was('Loops', 'redirect loops'), now: was('Redirect loops', 'redirect loops') },
    ]), { changed: ['title'], now: null, stale: [] });
    assert.deepEqual(reviewChanges('cdn/loops', [
      { path: 'cdn/loops', was: was('Loops', 'redirect loops'), now: was('Loops', 'loops between hosts') },
    ]), { changed: ['question'], now: null, stale: [{ path: 'cdn/loops', what: 'loops between hosts' }] });
    // A move: its answers go with it (topic_moves), and stay its question's.
    assert.deepEqual(reviewChanges('cdn/loops', [
      { path: 'cdn/loops', was: was('Loops', 'redirect loops'), now: null },
      { path: 'cdn/redirects/loops', was: null, now: was('Loops', 'redirect loops', ['cdn/loops']) },
    ]), { changed: ['moved'], now: 'cdn/redirects/loops', stale: [] });
    // A merge: the draft it went into has its answers too, to another question.
    assert.deepEqual(reviewChanges('cdn/loops', [
      { path: 'cdn/loops', was: was('Loops', 'redirect loops'), now: null },
      { path: 'cdn/redirects', was: was('Redirects', 'redirects'), now: was('Redirects', 'redirects', ['cdn/loops']) },
    ]), { changed: ['merged'], now: 'cdn/redirects', stale: [{ path: 'cdn/redirects', what: 'redirects' }] });
    assert.deepEqual(reviewChanges('cdn/loops', []), { changed: [], now: null, stale: [] });
  });
});

describe('a review\'s write', () => {
  const at = '2026-12-14T12:00:00.000Z';
  const review = { stamp: BY };
  /** A team's knowledge base in memory, with `files`. */
  async function repo(files) {
    const fs = memfs();
    const git = (await import('isomorphic-git')).default;
    await fs.mkdirp('/kb');
    await git.init({ fs, dir: '/kb', defaultBranch: 'main' });
    await commitChanges(fs, Object.entries(files).map(([path, content]) => ({ path, content })), {
      message: 'Seed', by: BY, at, logEntry: '**Creation**: seed',
    });
    const hash = async (path) => (await git.hashBlob({ object: await fs.promises.readFile(`/kb/${path}`) })).oid;
    const read = (path) => fs.promises.readFile(`/kb/${path}`, 'utf8');
    return { fs, hash, read };
  }
  const write = (r, changes) => commitChanges(r.fs, changes, {
    message: 'Review', by: 'opspile-agent/x', at, logEntry: '**Update**: review', catalog: true, review,
  });

  it('is refused outside areas/ of a team\'s knowledge base, an area\'s file, and a draft made more', () => {
    const ok = { path: 'areas/cdn/loops.md', content: topic('Loops', 'loops') };
    assert.equal(checkChanges([ok], { kind: 'team', review }), null);
    assert.match(checkChanges([ok], { kind: 'org', review }), /team's knowledge base only/);
    assert.match(checkChanges([{ path: 'playbooks/x.md', content: '---\ntype: Playbook\ntitle: X\n---\nX' }], { kind: 'team', review }), /under areas\/<area>\/ only/);
    assert.match(checkChanges([{ path: 'areas/cdn.md', content: AREA }], { kind: 'team', review }), /never an area/);
    assert.match(checkChanges([{ path: 'areas/cdn/loops.md', content: topic('Loops', 'loops', { status: 'confirmed' }) }], { kind: 'team', review }), /leaves a draft a draft/);
    assert.match(checkChanges([{ path: 'areas/cdn/loops.md', content: topic('Loops', 'loops', { more: 'confirmed: { by: ada@staff.example }\n' }) }], { kind: 'team', review }), /no `confirmed`/);
    // Without `review`, an agent is refused under areas/ as before.
    assert.match(checkChanges([ok], { kind: 'team' }), /kept by the admin team and team managers/);
  });

  it('changes the inbox\'s draft it read, and keeps it the inbox\'s', async () => {
    const r = await repo({ 'areas/cdn.md': AREA, 'areas/cdn/loops.md': topic('Loops', 'redirect loops') });
    const res = await write(r, [{ path: 'areas/cdn/loops.md', base: await r.hash('areas/cdn/loops.md'), content: topic('Redirect loops', 'loops between hosts') }]);
    assert.ok(res.commit);
    assert.deepEqual(res.review, [{
      path: 'cdn/loops', was: { name: 'Loops', what: 'redirect loops', moved: [] }, now: { name: 'Redirect loops', what: 'loops between hosts', moved: [] },
    }]);
    assert.match(await r.read('areas/cdn/loops.md'), new RegExp(`\\ngenerated: \\{ by: ${BY}, at: ${at} \\}\\n`));
    // Without the hash it read: nothing.
    assert.match((await write(r, [{ path: 'areas/cdn/loops.md', content: topic('X', 'xx xx xx xx') }])).conflict, /give `base`/);
  });

  it('refuses a confirmed topic, a person\'s draft, and a confirmation that landed after its read', async () => {
    const r = await repo({
      'areas/cdn.md': AREA,
      'areas/cdn/loops.md': topic('Loops', 'redirect loops'),
      'areas/cdn/purges.md': topic('Purges', 'purging', { status: 'confirmed' }),
    });
    // A draft a person wrote.
    await commitChanges(r.fs, [{ path: 'areas/cdn/mine.md', content: topic('Mine', 'mine things') }], {
      message: 'Mine', by: 'human:ada@staff.example', at, logEntry: '**Update**: mine',
    });
    assert.match((await write(r, [{ path: 'areas/cdn/purges.md', base: await r.hash('areas/cdn/purges.md'), content: topic('Purges', 'purging') }])).conflict, /confirmed now: a review changes the inbox's drafts only/);
    assert.match((await write(r, [{ path: 'areas/cdn/mine.md', base: await r.hash('areas/cdn/mine.md'), content: topic('Mine', 'other things') }])).conflict, /no draft of the inbox's/);
    // The agent reads the draft; a follow confirms it; the agent writes from what it read.
    const base = await r.hash('areas/cdn/loops.md');
    await commitChanges(r.fs, [{ path: 'areas/cdn/loops.md', base, content: topic('Loops', 'redirect loops', { status: 'confirmed', more: 'confirmed: { by: ada@staff.example, via: follow }\n' }) }], {
      message: 'Confirm', by: 'human:ada@staff.example', at, logEntry: '**Update**: confirm',
    });
    assert.match((await write(r, [{ path: 'areas/cdn/loops.md', base, content: topic('Loops', 'loops between hosts') }])).conflict, /confirmed now/);
    assert.match(await r.read('areas/cdn/loops.md'), /confirmed: \{ by: ada@staff\.example, via: follow \}/);
  });

  it('moves and merges drafts, and creates none beside them', async () => {
    const r = await repo({
      'areas/cdn.md': AREA,
      'areas/cdn/loops.md': topic('Loops', 'redirect loops'),
      'areas/cdn/redirects.md': topic('Redirects', 'redirects'),
    });
    assert.match((await write(r, [{ path: 'areas/cdn/new.md', content: topic('New', 'new things') }])).conflict, /creates a draft only where it moves one/);
    // A move: the same title, so the new file lists the old path (kbwrite's keepMoves).
    const moved = await write(r, [
      { path: 'areas/cdn/loops.md', delete: true, base: await r.hash('areas/cdn/loops.md') },
      { path: 'areas/cdn/redirects/loops.md', content: topic('Loops', 'redirect loops') },
    ]);
    assert.deepEqual(reviewChanges('cdn/loops', moved.review), { changed: ['moved'], now: 'cdn/redirects/loops', stale: [] });
    // A merge, the draft it goes into listing it.
    const merged = await write(r, [
      { path: 'areas/cdn/redirects/loops.md', delete: true, base: await r.hash('areas/cdn/redirects/loops.md') },
      { path: 'areas/cdn/redirects.md', base: await r.hash('areas/cdn/redirects.md'), content: topic('Redirects', 'redirects, and loops of them', { more: 'moved_from: [cdn/redirects/loops]\n' }) },
    ]);
    assert.deepEqual(reviewChanges('cdn/redirects/loops', merged.review).changed, ['merged', 'question']);
  });
});

/** A world with a git server: kb-team-edge, its area and the cron's draft, compiled. */
async function world(srv) {
  const DB = d1({ teams: [{ slug: 'edge', name: 'Edge' }, { slug: 'platform', name: 'Platform' }] });
  srv.create('kb-team-edge');
  DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
    VALUES ('kb-team-edge', 'team', 'edge', 'r', '2026-11-20T00:00:00Z')`);
  const e = { ...ENV, DB, ARTIFACTS: srv.artifacts };
  srv.commitElsewhere('kb-team-edge', 'areas/cdn.md', AREA);
  srv.commitElsewhere('kb-team-edge', 'areas/cdn/loops.md', topic('Loops', 'redirect loops'));
  srv.commitElsewhere('kb-team-edge', 'areas/cdn/hops.md', topic('Hops', 'redirect hops'));
  await syncCatalogs(e);
  const { id } = DB.sqlite.prepare(`INSERT INTO topic_writes (team, path, action, map, at, commit_id, done_at)
    VALUES ('edge', 'cdn/loops', 'draft', 7, ?, 'c0ffee', ?) RETURNING id`).get(iso(NOW), iso(NOW));
  const row = await startReview(e, { ...(await dueReviews(e, NOW))[0] }, NOW);
  assert.equal(id, 1);
  return { e, DB, review: { id: String(row.id), input: { team: 'edge', path: 'cdn/loops', day: '2026-12-14' } } };
}

describe('a review\'s session writes', { skip: !hasGit() && 'git is not installed' }, () => {
  /** kb_write as the review's session calls it. */
  const kbWrite = (e, review) => {
    const tool = opspileExtension({
      env: e,
      hasThread: false,
      name: 'kb:edge:',
      target: async () => ({ key: null, team: 'edge', org: null }),
      pinned: async () => 'team',
      reviewOf: async (session) => (session === 'review-1' ? review : null),
    }).tools.find((t) => t.name === 'kb_write');
    return async (changes) => (await tool.execute({ kb: 'team', message: 'Ask about loops between hosts', changes }, { conversationId: 'review-1' })).output[0].text;
  };

  it('changes the question in a commit of its own, recorded on the review, and its answers are asked again', async () => {
    const srv = await gitServer();
    try {
      const { e, DB, review } = await world(srv);
      const { readText } = await import('../src/agent/repos.js');
      const blob = await readText(e, 'kb-team-edge', 'areas/cdn/loops.md', { full: true });
      // Clef's answers to the old question, of the area's threads.
      DB.sqlite.exec(`INSERT INTO thread_areas (thread, area, p) VALUES ('t1', 'cdn', 0.9), ('t1', 'cdn/loops', 0.8), ('t2', 'cdn', 0.9);
        INSERT INTO labels (thread, labeled_through, model, labeled_at, subtopics) VALUES
          ('t1', 'x', 'clef', 'x', '{"cdn/loops": 0.8}'), ('t2', 'x', 'clef', 'x', '{"cdn/loops": 0.1}')`);
      const said = await kbWrite(e, review)([{ path: 'areas/cdn/loops.md', base: blob.hash, content: topic('Loops', 'redirect loops between the CDN and the origin') }]);
      assert.match(said, /^committed [0-9a-f]{12} to kb-team: areas\/cdn\/loops\.md/);
      const file = srv.show('kb-team-edge', 'areas/cdn/loops.md');
      assert.match(file, /\ndescription: redirect loops between the CDN and the origin\n/);
      assert.match(file, /\ngenerated: \{ by: inbox:topics, at: /);
      assert.match(srv.lastMessage('kb-team-edge'), /\nOpspile-Topic-Review: 1\nOpspile-Agent: /);
      const row = { ...DB.sqlite.prepare('SELECT agent_commit, changed, now_path, stale FROM topic_reviews').get() };
      assert.equal(row.agent_commit, srv.head('kb-team-edge'));
      assert.deepEqual(JSON.parse(row.changed), ['question']);
      assert.deepEqual(JSON.parse(row.stale), [{ path: 'cdn/loops', what: 'redirect loops between the CDN and the origin' }]);
      // Still the inbox's draft, so stage 4 may remove it when it goes stale.
      assert.deepEqual({ ...DB.sqlite.prepare("SELECT status, changed_by, what FROM areas WHERE id = 'cdn/loops'").get() }, {
        status: 'draft', changed_by: BY, what: 'redirect loops between the CDN and the origin',
      });
      // One commit a review.
      assert.match(await kbWrite(e, review)([{ path: 'areas/cdn/loops.md', base: blob.hash, content: topic('Loops', 'x x x x x x') }]), /made its change already/);
      assert.equal(await claimReviewWrite(e, review), null);
      // The answers are reset once it ended, not before.
      assert.equal(await resetStaleAnswers(e, NOW), 0);
      DB.sqlite.prepare("UPDATE topic_reviews SET ended_at = ?, outcome = 'done'").run(iso(NOW));
      assert.equal(await resetStaleAnswers(e, NOW), 1);
      assert.equal(await resetStaleAnswers(e, NOW), 0);
      assert.deepEqual(DB.sqlite.prepare('SELECT thread, area FROM thread_areas ORDER BY thread, area').all().map((x) => ({ ...x })), [
        { thread: 't1', area: 'cdn' }, { thread: 't2', area: 'cdn' },
      ]);
      assert.deepEqual(DB.sqlite.prepare('SELECT subtopics FROM labels ORDER BY thread').all().map((x) => x.subtopics), ['{}', '{}']);
      // On the Topics page: what the agent changed, and its commit.
      const page = await reviewedTopics(e);
      assert.deepEqual(page.get('edge\u0000cdn/loops'), {
        state: 'done', changed: ['question'], commit: row.agent_commit, at: iso(NOW), note: null,
      });
    } finally {
      await srv.close();
    }
  });

  it('makes one commit of two kb_write calls at once, and lets one that landed nothing go', async () => {
    const srv = await gitServer();
    try {
      const { e, DB, review } = await world(srv);
      const { readText } = await import('../src/agent/repos.js');
      const hash = async (path) => (await readText(e, 'kb-team-edge', path, { full: true })).hash;
      const write = kbWrite(e, review);
      const before = srv.head('kb-team-edge');
      // A write that landed nothing (a stale base): the claim goes, and the next may write.
      assert.match(await write([{ path: 'areas/cdn/hops.md', base: 'f'.repeat(40), content: topic('Hops', 'hops between hosts') }]), /changed since you read it/);
      assert.equal(DB.sqlite.prepare('SELECT writing FROM topic_reviews').get().writing, null);
      const [a, b] = await Promise.all([
        write([{ path: 'areas/cdn/loops.md', base: await hash('areas/cdn/loops.md'), content: topic('Loops', 'loops between hosts') }]),
        write([{ path: 'areas/cdn/hops.md', base: await hash('areas/cdn/hops.md'), content: topic('Hops', 'hops between hosts') }]),
      ]);
      const said = [a, b].sort();
      assert.match(said[1], /^committed /);
      assert.match(said[0], /writing its change already, or has made it/);
      const log = await (await e.ARTIFACTS.get('kb-team-edge')).log({ limit: 5 });
      assert.equal(log.findIndex((c) => c.hash === before), 1);
      assert.equal(DB.sqlite.prepare('SELECT agent_commit FROM topic_reviews').get().agent_commit, srv.head('kb-team-edge'));
      // A claim held (a write under way, or one that died after its push): no other write.
      DB.sqlite.exec("UPDATE topic_reviews SET agent_commit = NULL, writing = 'x'");
      assert.equal(await claimReviewWrite(e, review), null);
      await releaseReviewWrite(e, review, 'y');
      assert.equal(DB.sqlite.prepare('SELECT writing FROM topic_reviews').get().writing, 'x');
    } finally {
      await srv.close();
    }
  });

  it('refuses what D1 knows it may not write: a followed draft, another team\'s path, a customer\'s name', async () => {
    const srv = await gitServer();
    try {
      const { e, DB, review } = await world(srv);
      const change = (path, content) => [{ path, content, base: 'x' }];
      DB.sqlite.exec(`INSERT INTO orgs (slug, name, updated_at) VALUES ('acme', 'Acme Rockets', 'x');
        INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, path, updated_at)
          VALUES ('t1', 'slack', 'E1', 'C1', '1', 'acme', 'edge', 'channel', 'p', 'x');
        INSERT INTO thread_areas (thread, area, p) VALUES ('t1', 'cdn/loops', 0.9);
        INSERT INTO areas (team, id, name, what, enabled, path, status, parent, depth)
          VALUES ('platform', 'cdn/theirs', 'Theirs', 'x', 1, 'areas/cdn/theirs.md', 'draft', 'cdn', 2)`);
      assert.match(await reviewRefusal(e, review, change('areas/cdn/loops.md', topic('Loops', 'loops on Acme Rockets sites'))), /names a customer/);
      assert.match(await reviewRefusal(e, review, change('areas/cdn/theirs.md', topic('Theirs', 'theirs'))), /platform's tree has that path/);
      DB.sqlite.exec("INSERT INTO team_follows_by (team, kind, target, added_at) VALUES ('edge', 'area', 'cdn/loops', 'x')");
      assert.match(await reviewRefusal(e, review, change('areas/cdn/loops.md', topic('Loops', 'loops'))), /somebody follows it/);
      DB.sqlite.exec("UPDATE topic_reviews SET ended_at = 'x'");
      assert.match(await reviewRefusal(e, review, change('areas/cdn/loops.md', topic('Loops', 'loops'))), /has ended/);
      assert.match(await reviewRefusal(e, { ...review, id: '9' }, []), /not in the inbox/);
    } finally {
      await srv.close();
    }
  });

  it('moves a draft, its centre with it, and the page counts it where it went', async () => {
    const srv = await gitServer();
    try {
      const { e, DB, review } = await world(srv);
      DB.sqlite.exec(`INSERT INTO topic_centres (path, threads, customers, matched_at) VALUES ('cdn/loops', 12, 3, '${iso(NOW)}')`);
      const { readText } = await import('../src/agent/repos.js');
      const blob = await readText(e, 'kb-team-edge', 'areas/cdn/loops.md', { full: true });
      const said = await kbWrite(e, review)([
        { path: 'areas/cdn/loops.md', delete: true, base: blob.hash },
        { path: 'areas/cdn/redirects/loops.md', content: topic('Loops', 'redirect loops') },
      ]);
      assert.match(said, /^committed/);
      assert.deepEqual({ ...DB.sqlite.prepare('SELECT now_path, changed, stale FROM topic_reviews').get() }, {
        now_path: 'cdn/redirects/loops', changed: '["moved"]', stale: null,
      });
      assert.deepEqual(DB.sqlite.prepare('SELECT path FROM topic_centres').all().map((x) => x.path), ['cdn/redirects/loops']);
      const page = (await reviewedTopics(e)).get('edge\u0000cdn/redirects/loops');
      assert.equal(page.from, 'cdn/loops');
      assert.deepEqual(page.found, { threads: 12, customers: 3, at: iso(NOW) });
      // GET /api/topics: the draft where it went, its counts and its review, open still.
      const { topicsPage } = await import('../src/topicsapi.js');
      const me = { email: 'ada@staff.example', teams: [{ slug: 'edge', role: 'member' }] };
      const area = (await (await topicsPage(e, me, {})).json()).areas
        .find((a) => a.id === 'cdn/redirects/loops');
      assert.deepEqual([area.found, area.review], [{ threads: 12, customers: 3, at: iso(NOW) }, {
        state: 'open', changed: ['moved'], commit: srv.head('kb-team-edge'), at: iso(NOW), note: null, from: 'cdn/loops',
      }]);
    } finally {
      await srv.close();
    }
  });

  it('writes only through kbwrite\'s check, after a push it lost too', async () => {
    const srv = await gitServer();
    try {
      const { e } = await world(srv);
      const { readText } = await import('../src/agent/repos.js');
      const blob = await readText(e, 'kb-team-edge', 'areas/cdn/loops.md', { full: true });
      // A follow's confirmation lands after the agent read the draft.
      srv.commitElsewhere('kb-team-edge', 'areas/cdn/loops.md', topic('Loops', 'redirect loops', { status: 'confirmed', by: 'human:ada@staff.example', more: 'confirmed: { by: ada@staff.example, via: follow }\n' }));
      const res = await writeKnowledge(e, 'kb-team-edge', [{ path: 'areas/cdn/loops.md', base: blob.hash, content: topic('Loops', 'loops between hosts') }], {
        message: 'Review', by: 'opspile-agent/x', logEntry: '**Update**: review', review: REVIEW_STAMP,
      });
      assert.match(res.conflict, /confirmed now/);
      assert.match(srv.show('kb-team-edge', 'areas/cdn/loops.md'), /\nconfirmed: /);
    } finally {
      await srv.close();
    }
  });
});

describe('the topic\'s threads', () => {
  it('lists those Clef put in it, then its cluster\'s, none of an individual channel, and reads only its area\'s', async () => {
    const DB = d1();
    const thread = (key, channel = 'C1') => DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant,
        channel_id, root_id, org, team, kind, path, last_at, updated_at, title)
      VALUES (?, 'portal', 'T1', ?, '1', 'acme', 'edge', 'channel', 'p', ?, 'x', ?)`).run(key, channel, iso(NOW), `About ${key}`);
    ['t1', 't2', 't3', 't4'].forEach((k) => thread(k));
    thread('solo', 'C9');
    DB.sqlite.exec(`INSERT INTO channel_audiences (source, tenant, channel_id, audience, at) VALUES ('portal', 'T1', 'C9', 'individual', 'x');
      INSERT INTO orgs (slug, name, updated_at) VALUES ('acme', 'Acme Rockets', 'x');
      INSERT INTO thread_areas (thread, area, p) VALUES ('t1', 'cdn/loops', 0.7), ('t2', 'cdn/loops', 0.9), ('solo', 'cdn/loops', 0.9), ('t1', 'cdn', 0.9);
      INSERT INTO labels (thread, labeled_through, model, labeled_at, subtopics) VALUES ('t1', 'x', 'clef', 'x', '{"cdn/loops": 0.7}');
      INSERT INTO topic_candidates (map, cluster, area, kind, threads, state, path, found_at)
        VALUES (7, 1, 'cdn', 'topic', '["t3", "t2", "solo"]', 'written', 'cdn/loops', 'x')`);
    const res = await topicThreads({ DB }, 'cdn/loops');
    assert.deepEqual(res.threads.map((t) => [t.thread, t.from, t.p]), [['t2', 'clef', 0.9], ['t1', 'clef', 0.7], ['t3', 'cluster', null]]);
    assert.equal(res.threads[0].org, 'Acme Rockets');
    assert.equal(res.asked, 1);
    const review = { id: '1', input: { path: 'cdn/loops' } };
    assert.equal(await reviewReads({ DB }, review, 't1'), true);
    assert.equal(await reviewReads({ DB }, review, 't3'), true);
    assert.equal(await reviewReads({ DB }, review, 't4'), false);
    assert.equal(await reviewReads({ DB }, review, 'solo'), false);
    // The tool, in a review's session only.
    const tool = topicReviewExtension({ env: { DB }, reviewOf: async (s) => (s === 'r' ? review : null) }).tools[0];
    assert.match((await tool.execute({}, { conversationId: 'r' })).output[0].text, /^cdn\/loops: Clef put 2 threads in it[\s\S]*- t2 \| About t2 \| Acme Rockets \| last 2026-12-14 \| Clef 90%/);
    assert.match((await tool.execute({}, { conversationId: 'x' })).output[0].text, /only for a topic review/);
    // Another area's topic: as read_any_thread, none.
    const other = await tool.execute({ path: 'seo/sitemaps' }, { conversationId: 'r' });
    assert.equal(other.isError, true);
    assert.match(other.output[0].text, /lists the topics of cdn only/);
    assert.equal((await tool.execute({ path: 'areas/cdn/other.md' }, { conversationId: 'r' })).isError, undefined);
  });
});

/** A team's knowledge-base agent as far as reviews go: its storage, and pi (faux) behind it. */
async function kbAgent(name = 'kb:edge:', { env = ENV } = {}) {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  let pi;
  const agent = {
    name,
    env,
    faux,
    submitted: [],
    syncTools: async () => {},
    syncMcp: async () => {},
    harness: {
      pi: async () => pi,
      sessions: {
        async create({ init } = {}) {
          const c = await pi.createConversation({
            ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-model' } }, ...(init ? { init } : {}),
          }, ctx);
          return { id: String(c.id) };
        },
      },
      async submit(input, options) {
        agent.submitted.push([input, options]);
        const c = await pi.conversation(Number(options.session), ctx);
        await c.submit({
          type: 'input', content: input, requestId: options.operationId, whenBusy: options.whenBusy,
        }, ctx);
        return { accepted: true };
      },
    },
  };
  const tools = defineExtension({
    name: 'test-kb',
    tools: ['kb_write', 'draw_stack', 'git_read'].map((n) => defineTool({
      name: n,
      description: n,
      parameters: { type: 'object', properties: {} },
      async execute(args, api) {
        const r = await reviewOf(agent, api.conversationId);
        return { output: [{ type: 'text', text: `${n} ran (review ${r && r.id})` }] };
      },
    })),
  });
  const registry = createRegistry();
  registry.install(tools);
  registry.install(reviewsOf(agent).extension);
  pi = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  agent.close = () => pi.close(ctx);
  return agent;
}

const call = (name, args) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });

async function settled(agent, id) {
  for (let i = 0; i < 400; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const s = await topicReviewState(agent, { id });
    if (s.state === 'settled') {
      return s;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error(`review ${id} did not settle`);
}

describe('a team\'s knowledge-base agent reviewing', () => {
  it('is told what to read and what it may change', () => {
    const text = reviewPrompt({ day: '2026-12-14', path: 'cdn/loops', commit: 'c0ffee1234567890' });
    assert.match(text, /^It is 2026-12-14\. The inbox wrote a draft topic to kb-team, areas\/cdn\/loops\.md \(commit c0ffee123456\)/);
    assert.match(text, /topic_threads/);
    assert.match(text, /`moved_from`/);
    assert.match(text, /never add `confirmed`, never change `generated`/);
    assert.match(text, /Name no customer/);
  });

  it('reviews in a session of its own, pinned to kb-team\'s areas, the same one when asked again', async () => {
    const agent = await kbAgent();
    const now = new Date(NOW);
    agent.faux.setResponses([
      call('draw_stack', {}),
      call('kb_write', { kb: 'org', changes: [{ path: 'areas/cdn/loops.md' }] }),
      call('kb_write', { kb: 'team', changes: [{ path: 'playbooks/x.md' }] }),
      call('git_read', {}),
      call('kb_write', { kb: 'team', changes: [{ path: 'areas/cdn/loops.md' }] }),
      fauxAssistantMessage('Asks about loops between hosts now.'),
    ]);
    assert.deepEqual(await topicReview(agent, {
      id: 3, team: 'edge', path: 'cdn/loops', commit: 'c0ffee', now,
    }), { ok: true, accepted: true });
    assert.deepEqual(await settled(agent, 3), { state: 'settled', status: 'done', note: 'Asks about loops between hosts now.' });
    assert.deepEqual(await topicReview(agent, {
      id: 3, team: 'edge', path: 'cdn/loops', now,
    }), { ok: true, accepted: false });
    assert.equal(agent.submitted.length, 1);
    const [[input, options]] = agent.submitted;
    assert.equal(input, reviewPrompt({ day: '2026-12-14', path: 'cdn/loops', commit: 'c0ffee' }));
    assert.equal(options.operationId, 'dream:3');
    const c = await (await agent.harness.pi()).conversation(Number(options.session), ctx);
    const results = (await c.context(ctx)).entries.filter((e) => e.kind === 'pi.tool-result')
      .map((e) => e.model[0].content.map((x) => x.text).join(''));
    assert.match(results[0], /draw_stack cannot run in a topic review/);
    assert.match(results[1], /goes to kb-team only: org cannot be written here/);
    assert.match(results[2], /under areas\/ only: playbooks\/x\.md cannot be written here/);
    assert.equal(results[3], 'git_read ran (review 3)');
    assert.equal(results[4], 'kb_write ran (review 3)');
    assert.deepEqual(await reviewOf(agent, options.session), {
      id: '3',
      input: {
        day: '2026-12-14', team: 'edge', path: 'cdn/loops', action: 'draft', commit: 'c0ffee',
      },
    });
    assert.equal(await reviewOf(agent, '999'), null);
    assert.equal(await reviewOf({ ...agent, name: 'kb:edge:acme' }, options.session), null);
    await agent.close();
  });

  it('is only a team\'s knowledge-base agent\'s, with a model', async () => {
    const other = await kbAgent('kb:edge:acme');
    assert.match((await topicReview(other, { id: 1, path: 'cdn/loops' })).error, /team's knowledge-base agent/);
    assert.deepEqual(await topicReview(other, {}), { error: 'no review' });
    const off = await kbAgent('kb:edge:', { env: {} });
    assert.match((await topicReview(off, { id: 1, path: 'cdn/loops' })).error, /missing/);
    assert.deepEqual(await topicReviewState(off, { id: 1 }), { state: 'unknown' });
    await other.close();
    await off.close();
  });

  it('pins reads and kb_write to kb-team\'s areas/', () => {
    assert.equal(reviewPin({ name: 'git_grep', arguments: {} }), true);
    assert.equal(reviewPin({ name: 'kb_write', arguments: { kb: 'kb-team', changes: [{ path: 'areas/cdn/x.md' }] } }), true);
    assert.match(reviewPin({ name: 'kb_write', arguments: { kb: 'kb-team-other', changes: [] } }), /kb-team-other cannot be written/);
    assert.match(reviewPin({ name: 'bash', arguments: {} }), /bash cannot run in a topic review/);
  });
});
