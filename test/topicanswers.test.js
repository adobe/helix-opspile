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

// Clef down the topic tree, and the backfill of a new topic (docs/models/TopicBackfill.tla).
// Made-up teams, customers, paths and text only.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { d1 } from './d1.js';
import { fakeBucket, quiet } from './fakes.js';
import { render } from '../src/channels.js';
import {
  areaQuestions, areasToAsk, askDown, labelThread, MAX_QUESTIONS, QUESTIONS, topicList,
} from '../src/label.js';
import { countedArea, topicsFor, uncountedTopics } from '../src/areas.js';
import { teamsFollowing } from '../src/follows.js';
import { followableAreas } from '../src/followsuggest.js';
import {
  BACKFILL_PER_DAY, BACKFILL_SPACING_SECONDS, backfillTopics, queueTopicBackfills,
} from '../src/topicbackfill.js';

const NOW = new Date('2026-12-10T12:00:00.000Z');
const KEY = 'slack:E1:C1:1.1';

// [team, path, what, status, enabled]
const TREE = [
  ['admin', 'cdn', 'caching and delivery'],
  ['admin', 'seo', 'SEO'],
  ['admin', 'cdn/purges', 'purging a cache'],
  ['edge', 'cdn/purges', 'purges at the edge, as the edge team words it'],
  ['edge', 'cdn/edge-rules', 'rules at the edge', 'draft'],
  ['admin', 'cdn/purges/keys', 'purging by surrogate key'],
  ['admin', 'cdn/purges/tags', 'purging by cache tag', 'draft'],
  ['admin', 'cdn/old', 'an old way of caching', 'retired'],
  ['admin', 'seo/sitemaps', 'sitemaps'],
];

/** What Clef says, by the words a question asks about; a word of `fail` fails its call. */
const SAYS = {
  'caching and delivery': 0.9,
  SEO: 0.2,
  'purges at the edge, as the edge team words it': 0.8,
  'rules at the edge': 0.7,
  'purging by surrogate key': 0.6,
  'purging by cache tag': 0.9,
  'purging a cache': 0.3,
  'redirects at the edge': 0.75,
};

function fakeAI({ fail = [], during = null } = {}) {
  const calls = [];
  return {
    calls,
    async run(model, input) {
      calls.push({ model, input });
      if (!model.endsWith('/clef-2')) {
        return model.endsWith('/clairic') ? { model: 'clairic', answers: {} } : { response: '' };
      }
      const answers = {};
      for (const [k, q] of Object.entries(input.questions || {})) {
        const what = /^Is this thread about (.*)\?$/.exec(q.instructions || '')?.[1];
        if (fail.includes(what)) {
          throw new Error('3040: capacity');
        }
        if (what in SAYS) {
          answers[k] = { type: 'noul', noul: SAYS[what] };
        }
      }
      if (during) {
        await during(input);
      }
      return { model: 'clef', answers };
    },
  };
}

function setup(AI, { tree = TREE } = {}) {
  const DB = d1({ teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge' }] });
  const add = ([team, id, what, status = 'confirmed', enabled = 1]) => DB.sqlite.prepare(`INSERT INTO areas
      (team, id, name, what, enabled, path, changed_at, status, parent, depth)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    team,
    id,
    id,
    what,
    enabled,
    `areas/${id}.md`,
    NOW.toISOString(),
    status,
    id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : null,
    id.split('/').length,
  );
  tree.forEach(add);
  const CHANNELS = fakeBucket();
  const thread = (key, at, team = 'edge') => {
    const path = `slack/E1/C1/${key.split(':').pop()}`;
    DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
        kind, path, root_at, last_at, any_at, messages, updated_at)
      VALUES (?, 'slack', 'E1', 'C1', ?, 'acme', ?, 'channel', ?, ?, ?, ?, 1, ?)`)
      .run(key, key.split(':').pop(), team, path, at, at, at, at);
    CHANNELS.objects.set(`${path}/1.md`, {
      body: render({
        source: 'slack',
        thread: key,
        id: '1',
        at,
        author: { kind: 'person', name: 'Cy', staff: false },
      }, 'the purge did not clear the cache at the edge'),
      options: {},
      version: `v-${key}`,
    });
  };
  const queued = [];
  return {
    env: {
      DB,
      CHANNELS,
      AI,
      NORMALIZE: { send: async (body, options) => queued.push({ body, options }) },
    },
    add,
    thread,
    queued,
  };
}

const clefCalls = (ai) => ai.calls.filter((c) => c.model.endsWith('/clef-2'))
  .map((c) => c.input.questions);
const whats = (questions) => Object.values(questions).map((q) => /about (.*)\?$/.exec(q.instructions)?.[1]);

describe('the topics Clef asks, by team', () => {
  it('asks the channel\'s team\'s own file of a path there, and elsewhere the admin team\'s', async () => {
    const { env } = setup(null);
    const edge = await topicsFor(env, 'edge');
    assert.deepEqual(edge.map((t) => [t.id, t.what, t.status]), [
      ['cdn/edge-rules', 'rules at the edge', 'draft'],
      ['cdn/purges', 'purges at the edge, as the edge team words it', 'confirmed'],
      ['cdn/purges/keys', 'purging by surrogate key', 'confirmed'],
      ['cdn/purges/tags', 'purging by cache tag', 'draft'],
      ['seo/sitemaps', 'sitemaps', 'confirmed'],
    ]);
    // A retired topic is asked nowhere; another team's channels ask the admin team's words.
    const other = await topicsFor(env, 'other');
    assert.equal(other.find((t) => t.id === 'cdn/purges').what, 'purging a cache');
    assert.ok(!other.some((t) => t.id === 'cdn/old'));
    // Turned off in a team's own file, it is not asked in its channels, and still is elsewhere.
    env.DB.sqlite.exec("UPDATE areas SET enabled = 0 WHERE team = 'edge' AND id = 'cdn/purges'");
    assert.ok(!(await topicsFor(env, 'edge')).some((t) => t.id === 'cdn/purges'));
    assert.ok((await topicsFor(env, 'other')).some((t) => t.id === 'cdn/purges'));
  });
});

describe('what to follow, suggested', () => {
  it('suggests the areas, not the topics and parts under them', async () => {
    const { env } = setup(null);
    assert.deepEqual((await followableAreas(env)).map((a) => a.id).sort(), ['cdn', 'seo']);
  });
});

describe('Clef down the tree', () => {
  it('asks the areas as before, then their topics and the parts of those it is in, a call per level', async () => {
    const AI = fakeAI();
    const { env, thread } = setup(AI);
    thread(KEY, '2026-12-09T10:00:00.000Z');
    const r = await quiet(() => labelThread(env, KEY, NOW));
    assert.equal(r.result, 'labeled');
    const calls = clefCalls(AI);
    // The areas' call is the one it was: the same questions, in the same order.
    const areas = await areasToAsk(env);
    const first = calls.find((q) => q.next_actor);
    assert.deepEqual(Object.keys(first), Object.keys({ ...QUESTIONS, ...areaQuestions(areas) }));
    // Below it, the confirmed topics in calls of their own and the drafts in others; by hash.
    const below = calls.filter((q) => Object.keys(q).some((k) => k.startsWith('sub.')));
    assert.deepEqual(below.map(whats), [
      ['purges at the edge, as the edge team words it'],
      ['rules at the edge'],
      ['purging by surrogate key'],
      ['purging by cache tag'],
    ]);
    assert.ok(below.every((q) => Object.keys(q).every((k) => /^sub\.[0-9a-f]{8,16}$/.test(k))));
    // Not seo's: the thread is not in it.
    assert.deepEqual(JSON.parse(env.DB.rows('SELECT subtopics FROM labels')[0].subtopics), {
      'cdn/purges': 0.8, 'cdn/edge-rules': 0.7, 'cdn/purges/keys': 0.6, 'cdn/purges/tags': 0.9,
    });
    assert.deepEqual(env.DB.rows('SELECT area, p FROM thread_areas ORDER BY area'), [
      { area: 'cdn', p: 0.9 },
      { area: 'cdn/edge-rules', p: 0.7 },
      { area: 'cdn/purges', p: 0.8 },
      { area: 'cdn/purges/keys', p: 0.6 },
      { area: 'cdn/purges/tags', p: 0.9 },
    ]);
    assert.deepEqual(r.topics, ['cdn']);
    assert.deepEqual(r.areas.gained, ['cdn', 'cdn/edge-rules', 'cdn/purges', 'cdn/purges/keys',
      'cdn/purges/tags']);
    // The inbox's topics leave the drafts out (src/areas.js uncountedTopics): they filter nothing.
    const [label] = env.DB.rows('SELECT topics, subtopics FROM labels');
    assert.deepEqual(topicList(label.topics, await uncountedTopics(env), label.subtopics), [
      'cdn', 'cdn/purges', 'cdn/purges/keys',
    ]);
    // The overviews and the follow suggestions count the areas, as before, none uncounted.
    assert.deepEqual(env.DB.rows(`SELECT area FROM thread_areas a WHERE ${countedArea('a.area')}`), [
      { area: 'cdn' },
    ]);
    // And a team that follows the area hears of what its threads joined, of no draft.
    env.DB.sqlite.exec(`INSERT INTO team_follows_by (team, kind, target, added_at)
      VALUES ('edge', 'area', 'cdn', '${NOW.toISOString()}')`);
    assert.deepEqual(await teamsFollowing(env, [], ['cdn/edge-rules']), []);
    assert.deepEqual(await teamsFollowing(env, [], ['cdn/purges']), ['edge']);
  });

  it('keeps a confirmed topic\'s call apart from the drafts, so a draft moves none of its answers', async () => {
    const AI = fakeAI();
    const { env } = setup(AI, {
      tree: [...TREE, ['admin', 'cdn/edge-rules/geo', 'rules by country']],
    });
    const tree = await topicsFor(env, 'edge');
    await askDown(env, 'state', tree, { cdn: 0.9 });
    const below = clefCalls(AI).map(whats);
    // A confirmed part under a draft is asked with the drafts.
    assert.deepEqual(below, [
      ['purges at the edge, as the edge team words it'],
      ['rules at the edge'],
      ['purging by surrogate key'],
      ['rules by country', 'purging by cache tag'],
    ]);
  });

  it('asks at most MAX_QUESTIONS a call, and more calls at once', async () => {
    const AI = fakeAI();
    const many = Array.from({ length: MAX_QUESTIONS + 3 }, (_, i) => ['admin', `cdn/t${i}`, `topic ${i}`]);
    const { env } = setup(AI, { tree: [['admin', 'cdn', 'caching and delivery'], ...many] });
    await askDown(env, 'state', await topicsFor(env, 'edge'), { cdn: 0.9 });
    assert.deepEqual(clefCalls(AI).map((q) => Object.keys(q).length), [MAX_QUESTIONS, 3]);
  });

  it('leaves a path of a call that failed unasked, and asks nothing under it', async () => {
    const AI = fakeAI({ fail: ['purges at the edge, as the edge team words it'] });
    const { env, thread } = setup(AI);
    thread(KEY, '2026-12-09T10:00:00.000Z');
    const r = await quiet(() => labelThread(env, KEY, NOW));
    assert.equal(r.unasked, 1);
    // The drafts' call answered: its answer is kept. The confirmed one's failed: no key, no row,
    // and its parts were not asked.
    assert.deepEqual(JSON.parse(env.DB.rows('SELECT subtopics FROM labels')[0].subtopics), {
      'cdn/edge-rules': 0.7,
    });
    assert.deepEqual(env.DB.rows('SELECT area FROM thread_areas ORDER BY area').map((x) => x.area), [
      'cdn', 'cdn/edge-rules',
    ]);
  });

  it('keeps what the label before said of a path whose call failed, and its parts, with their rows', async () => {
    const { env, thread } = setup(fakeAI());
    thread(KEY, '2026-12-09T10:00:00.000Z');
    await quiet(() => labelThread(env, KEY, NOW));
    const rows = () => env.DB.rows('SELECT area, p FROM thread_areas ORDER BY area');
    const before = rows();
    // Relabeled, and the confirmed topics' call times out: the thread stays in cdn/purges and its
    // parts, which a follow of cdn/purges catches; the drafts' call is answered anew.
    env.AI = fakeAI({ fail: ['purges at the edge, as the edge team words it'] });
    const r = await quiet(() => labelThread(env, KEY, NOW, { force: true }));
    assert.equal(r.unasked, 1);
    assert.equal(r.areas, undefined);
    assert.deepEqual(rows(), before);
    assert.deepEqual(JSON.parse(env.DB.rows('SELECT subtopics FROM labels')[0].subtopics), {
      'cdn/purges': 0.8, 'cdn/edge-rules': 0.7, 'cdn/purges/keys': 0.6, 'cdn/purges/tags': 0.9,
    });
    // A path no longer in the tree is not kept.
    env.DB.sqlite.exec("DELETE FROM areas WHERE id = 'cdn/purges/tags'");
    await quiet(() => labelThread(env, KEY, NOW, { force: true }));
    assert.ok(!rows().some((x) => x.area === 'cdn/purges/tags'));
  });

  it('writes no answers of a thread in no area, and the label from before keeps none', async () => {
    const AI = fakeAI();
    const { env, thread } = setup(AI, { tree: TREE.filter(([, id]) => id !== 'cdn') });
    thread(KEY, '2026-12-09T10:00:00.000Z');
    await quiet(() => labelThread(env, KEY, NOW));
    assert.deepEqual(env.DB.rows('SELECT topics, subtopics FROM labels'), [{ topics: null, subtopics: null }]);
  });
});

describe('the backfill of a new topic', () => {
  const labeled = async (options = {}) => {
    const AI = fakeAI(options);
    const s = setup(AI);
    s.thread(KEY, '2026-12-09T10:00:00.000Z');
    // Out of the window, and in no area: neither is asked.
    s.thread('slack:E1:C1:2.2', '2025-11-01T10:00:00.000Z');
    s.thread('slack:E1:C1:3.3', '2026-12-08T10:00:00.000Z');
    await quiet(() => labelThread(s.env, KEY, new Date('2026-12-09T11:00:00.000Z')));
    await quiet(() => labelThread(s.env, 'slack:E1:C1:2.2', new Date('2025-11-01T11:00:00.000Z')));
    s.env.DB.sqlite.exec("DELETE FROM thread_areas WHERE thread = 'slack:E1:C1:3.3'");
    AI.calls.length = 0;
    // A topic written after the label: no thread from before has an answer to it.
    s.add(['admin', 'cdn/redirects', 'redirects at the edge']);
    return { ...s, AI };
  };

  it('queues the threads of its parent of the last 52 weeks, spaced out, once a day', async () => {
    const { env, queued } = await labeled();
    assert.deepEqual(await queueTopicBackfills(env, NOW), { queued: 1 });
    assert.deepEqual(queued, [{ body: { topics: KEY }, options: { delaySeconds: 0 } }]);
    assert.equal(BACKFILL_SPACING_SECONDS, 60);
    // Queued within the day, it is not queued again, whether or not its job ran yet.
    const later = new Date(NOW.getTime() + 20 * 60 * 1000);
    assert.deepEqual(await queueTopicBackfills(env, later), { queued: 0 });
  });

  it('queues no thread of a team whose own file of the topic is off', async () => {
    const { env, add } = await labeled();
    add(['edge', 'cdn/redirects', 'redirects, as the edge team words it', 'confirmed', 0]);
    assert.deepEqual(await queueTopicBackfills(env, NOW), { queued: 0 });
    // Of another team's channel, it is: the admin team's file is asked there.
    env.DB.sqlite.exec(`UPDATE threads SET team = 'other' WHERE thread = '${KEY}'`);
    assert.deepEqual(await queueTopicBackfills(env, NOW), { queued: 1 });
  });

  it('queues no more than BACKFILL_PER_DAY a day', async () => {
    const { env, queued } = await labeled();
    const ins = env.DB.sqlite.prepare('INSERT INTO topic_backfills (thread, queued_at) VALUES (?, ?)');
    for (let i = 0; i < BACKFILL_PER_DAY; i += 1) {
      ins.run(`other:${i}`, '2026-12-10T01:00:00.000Z');
    }
    assert.deepEqual(await queueTopicBackfills(env, NOW), { queued: 0, today: BACKFILL_PER_DAY });
    assert.deepEqual(queued, []);
  });

  it('asks a thread only what it has no answer to, in one call, and writes it with its row', async () => {
    const { env, AI } = await labeled();
    const r = await backfillTopics(env, KEY);
    assert.deepEqual([r.result, r.asked, r.kept], ['backfilled', 1, 1]);
    assert.deepEqual(clefCalls(AI).map(whats), [['redirects at the edge']]);
    assert.equal(JSON.parse(env.DB.rows('SELECT subtopics FROM labels')[0].subtopics)['cdn/redirects'], 0.75);
    assert.deepEqual(env.DB.rows("SELECT p FROM thread_areas WHERE area = 'cdn/redirects'"), [{ p: 0.75 }]);
    assert.deepEqual(r.areas, { gained: ['cdn/redirects'], lost: [] });
    // Nothing left to ask.
    assert.equal((await backfillTopics(env, KEY)).result, 'unchanged');
    const days = new Date(NOW.getTime() + 2 * 86400000);
    assert.deepEqual(await queueTopicBackfills(env, days), { queued: 0 });
  });

  it('writes nothing when a label came between its read and its write: the label wins', async () => {
    const { env, AI } = await labeled();
    // The thread's label is written while the backfill's call is out (TopicBackfill.tla, FixGen).
    AI.run = fakeAI({
      during: async () => {
        env.DB.sqlite.exec("UPDATE labels SET labeled_at = '2026-12-10T12:00:01.000Z'");
      },
    }).run;
    const r = await backfillTopics(env, KEY);
    assert.deepEqual([r.result, r.kept, r.stale], ['backfilled', 0, 1]);
    assert.equal(JSON.parse(env.DB.rows('SELECT subtopics FROM labels')[0].subtopics)['cdn/redirects'], undefined);
    assert.deepEqual(env.DB.rows("SELECT p FROM thread_areas WHERE area = 'cdn/redirects'"), []);
  });

  it('keeps the first answer of a job delivered twice at once, with its row (FixUnasked)', async () => {
    const { env, AI } = await labeled();
    let n = 0;
    const gate = [];
    AI.run = async (model, input) => {
      n += 1;
      const p = n === 1 ? 0.9 : 0.1;
      // Both read before either writes.
      await new Promise((resolve) => {
        gate.push(resolve);
        if (gate.length === 2) {
          gate.forEach((g) => g());
        }
      });
      const answers = Object.keys(input.questions).map((k) => [k, { noul: p }]);
      return { model: 'clef', answers: Object.fromEntries(answers) };
    };
    const [a, b] = await Promise.all([backfillTopics(env, KEY), backfillTopics(env, KEY)]);
    assert.deepEqual([a.kept, b.kept].sort(), [0, 1]);
    const p = JSON.parse(env.DB.rows('SELECT subtopics FROM labels')[0].subtopics)['cdn/redirects'];
    const rows = env.DB.rows("SELECT p FROM thread_areas WHERE area = 'cdn/redirects'");
    // Its row is its answer's: a yes has one, a no none.
    assert.deepEqual(rows, p >= 0.55 ? [{ p }] : []);
  });

  it('writes nothing of a call that failed: the path stays unasked for the next day', async () => {
    const { env, AI } = await labeled();
    AI.run = fakeAI({ fail: ['redirects at the edge'] }).run;
    const r = await quiet(() => backfillTopics(env, KEY));
    assert.deepEqual(r, { result: 'failed', unasked: 1 });
    assert.equal(JSON.parse(env.DB.rows('SELECT subtopics FROM labels')[0].subtopics)['cdn/redirects'], undefined);
    assert.deepEqual(await queueTopicBackfills(env, NOW), { queued: 1 });
  });
});
