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
import { alertKey } from '../src/alertkey.js';
import { fold } from '../src/api.js';
import { titleOf } from '../src/threads.js';
import { parse, render } from '../src/channels.js';
import { quoteMarkdown } from '../src/markdown.js';
import { routeReply, target } from '../src/post.js';
import {
  addresses, ago, dethread, greets, mentionsOnly, numbersItem, REPLY, rethread, skeleton, SPLIT,
  sweepRethreads,
} from '../src/rethread.js';
import { d1 } from './d1.js';
import { fakeBucket } from './fakes.js';

// Made-up alert texts and ids only.
const DAY = 86400 * 1000;
const T0 = Date.UTC(2026, 9, 20, 10, 0, 0);

/**
 * A Vectorize stand-in with real cosine similarity, and an embedding model that maps a
 * text to a bag-of-words vector, so near-identical texts score near 1.
 */
function fakes({
  clefChoice = 'new', clefP = 0.9, clefProbabilities = null, separateP = 0.05,
} = {}) {
  const vocab = new Map();
  const vec = (text) => {
    const v = new Array(64).fill(0);
    for (const w of String(text).toLowerCase().split(/\W+/).filter(Boolean)) {
      if (!vocab.has(w)) {
        vocab.set(w, vocab.size % 64);
      }
      v[vocab.get(w)] += 1;
    }
    return v;
  };
  const cos = (a, b) => {
    const dot = a.reduce((s, x, i) => s + x * b[i], 0);
    const n = (x) => Math.sqrt(x.reduce((s, y) => s + y * y, 0)) || 1;
    return dot / n(a) / n(b);
  };
  const stored = new Map();
  const clefCalls = [];
  const separateCalls = [];
  return {
    clefCalls,
    separateCalls,
    VECTORS: {
      async upsert(items) {
        items.forEach((i) => stored.set(i.id, i));
      },
      async query(values, { filter, topK }) {
        return {
          matches: [...stored.values()]
            .filter((i) => i.metadata.channel === filter.channel)
            .map((i) => ({ id: i.id, score: cos(values, i.values), metadata: i.metadata }))
            .sort((a, b) => b.score - a.score)
            .slice(0, topK),
        };
      },
    },
    AI: {
      async run(model, input) {
        if (model.includes('bge')) {
          return { data: input.text.map(vec) };
        }
        if (input.questions.separate) {
          separateCalls.push(input);
          const p = typeof separateP === 'function' ? separateP(input.state) : separateP;
          return { answers: { separate: { type: 'noul', noul: p } } };
        }
        clefCalls.push(input);
        return {
          answers: {
            continues: {
              choice: clefChoice,
              probabilities: clefProbabilities || { [clefChoice]: clefP },
              confidence: clefP,
            },
          },
        };
      },
    },
  };
}

async function seed(env, n, text, at, author = null) {
  const thread = `slack:E1:C1:${n}`;
  const path = `channels/acme/helix/slack-C1/${n}/`;
  env.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
    kind, path, root_at, last_at, any_at, updated_at) VALUES (?, 'slack', 'E1', 'C1', ?, 'acme', 'helix',
    'alert', ?, ?, ?, ?, ?)`).run(thread, n, path, at, at, at, at);
  await env.CHANNELS.put(`${path}${n}.md`, render({
    source: 'slack', thread, id: n, at, ...(author ? { author: { kind: 'person', name: author } } : {}),
  }, text), {
    customMetadata: { version: '1', deleted: '0' },
  });
  return thread;
}

const alert = (status, ray, time) => `*:rotating_light: [PROD] Ops alert — acme/site*

*Method:* POST
*Path:* /estimate/price
*Status:* ${status}
*Time:* ${time}
*Ray ID:* \`${ray}\`
*User-Agent:* Mozilla/5.0 (X11; Linux) Chrome/155.0`;

/**
 * `db.prepare`, running `step` once, just before the first statement whose SQL matches `sql`
 * is executed: what another request did between this one's read and its write
 * (docs/models/Split.tla).
 */
const between = (db, sql, step) => {
  const { prepare } = db;
  let pending = true;
  return (text) => {
    const stmt = prepare(text);
    if (!sql.test(text)) {
      return stmt;
    }
    const hook = (bound) => ({
      ...bound,
      bind: (...args) => hook(bound.bind(...args)),
      async [text.includes('RETURNING') ? 'first' : 'run']() {
        if (pending) {
          pending = false;
          await step();
        }
        return text.includes('RETURNING') ? bound.first() : bound.run();
      },
    });
    return hook(stmt);
  };
};

describe('bot alert keys', () => {
  const at = (seconds) => new Date(T0 + seconds * 1000).toISOString();
  const setup = () => ({ DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 1 }) });
  const add = async (env, seconds, body, bot = 'B1') => {
    const id = `${seconds}.001`;
    const thread = await seed(env, id, body, at(seconds));
    const title = titleOf(null, body);
    env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, title,
      author_key, author_kind, alert_key) VALUES ('slack', 'E1', 'C1', ?, ?, ?, ?, ?, 'bot', ?)`)
      .run(id, thread, at(seconds), title, bot, await alertKey(title, body));
    return thread;
  };
  const group = (env, key) => env.DB.rows('SELECT logical_thread FROM threads WHERE thread = ?', key)[0].logical_thread;

  it('uses an incident id even when the skeleton drops it and another incident looks identical', async () => {
    const e = setup();
    const text = (n) => `Queue lag above limit\n\n**Incident ID:** \`${n}\``;
    assert.equal(skeleton(text(456789)), skeleton(text(456790)));
    const first = await add(e, 0, text(456789));
    const other = await add(e, 1, text(456790));
    const clear = await add(e, 900, 'Recovered: capacity restored.\n\nIncident ID: 456789');
    await rethread(e, first);
    assert.equal((await rethread(e, other)).result, 'new-topic');
    assert.equal((await rethread(e, clear)).via, 'incident');
    assert.equal(group(e, clear), first);
    assert.equal(group(e, other), null);
    assert.equal(e.clefCalls.length, 0);
    await rethread(e, first, { force: true });
    assert.equal(group(e, other), null);
  });

  it('keeps the incident from a link, not its query, a dashboard or a sample log', async () => {
    const link = (host, query) => `[View](https://${host}/incidents/evt-345?ref=${query})`;
    const id = await alertKey('', link('status.example', 'new'));
    assert.match(id, /^incident:/);
    assert.equal(await alertKey('', link('status.example', 'end')), id);
    assert.notEqual(await alertKey('', link('other.example', 'new')), id);
    assert.equal(await alertKey('', '[Status](https://status.example/)'), null);
    assert.equal(await alertKey('', '```\nINC123456\n```'), null);
    assert.equal(await alertKey('', 'INC123456 and INC223456'), null);
    assert.match(await alertKey('', 'OCINC123456 fired'), /^incident:/);
    assert.equal(await alertKey('', 'OCINC123456 fired'), await alertKey('', 'Fixed OCINC123456'));
    assert.equal(await alertKey('', '[Open](https://status.example/incidents/latest)'), null);
    assert.equal(await alertKey('ERROR - A very long but cut off alarm…', ''), null);
  });

  it('never crosses a tenant, channel, thread kind, team, org, tombstone or split', async () => {
    const e = setup();
    const statements = [
      "messages SET tenant = 'E2'", "messages SET channel_id = 'C2'", "threads SET kind = 'channel'",
      "threads SET team = 'other'", "threads SET org = 'other'", 'messages SET deleted = 1',
      "threads SET logical_via = 'split'", "messages SET author_kind = 'person'",
    ];
    for (const [i, set] of statements.entries()) {
      // eslint-disable-next-line no-await-in-loop
      const thread = await add(e, i, 'Firing INC123456');
      e.DB.sqlite.prepare(`UPDATE ${set} WHERE thread = ?`).run(thread);
    }
    const other = await add(e, 360, 'Closing INC123456');
    assert.equal((await rethread(e, other)).result, 'new-topic');
    const late = await add(e, 16 * 86400, 'INC123456');
    assert.equal((await rethread(e, late)).result, 'new-topic');
  });

  it('folds repeated firings from one bot until recovery, then starts a new entry', async () => {
    for (const prefix of ['Error:', 'Triggered:', ':boom: [Monitor] Queue -']) {
      const e = setup();
      const rule = 'Worker backlog above 200 tasks';
      const firing = `${prefix} ${rule}`;
      const clear = prefix.startsWith(':') ? ':white_check_mark: [Monitor] Queue -' : 'RESOLVED -';
      const posts = [firing, firing, firing, `${clear} ${rule}`, firing, firing];
      const roots = [];
      for (const [i, body] of posts.entries()) {
        // eslint-disable-next-line no-await-in-loop
        const key = await add(e, i * 600, body);
        roots.push(key);
        // eslint-disable-next-line no-await-in-loop
        await rethread(e, key);
      }
      assert.deepEqual(roots.map((key) => group(e, key)), [
        null, roots[0], roots[0], roots[0], null, roots[4],
      ], prefix);
    }
  });

  it('keeps the alert repeat window without extending the one-minute mirror window', async () => {
    const e = setup();
    const firing = 'Queue depth above 10';
    const original = await add(e, 0, `ERROR - ${firing}`);
    const lateCopy = await add(e, 90, `:boom: [Monitor] Queue - ${firing}`, 'B2');
    const repeat = await add(e, 86400, `ERROR - ${firing}`);
    const unrelated = await add(e, 17 * 86400, `ERROR - ${firing}`);
    await rethread(e, original);
    assert.equal((await rethread(e, lateCopy)).result, 'new-topic');
    await rethread(e, repeat);
    assert.equal(group(e, repeat), original);
    assert.equal((await rethread(e, unrelated)).result, 'new-topic');
  });

  it('treats an in-place recovery as a boundary for later firings, not a repeat', async () => {
    const e = setup();
    const first = await add(e, 0, 'RESOLVED - Queue depth above 10');
    e.DB.sqlite.prepare('UPDATE messages SET edited = 1 WHERE thread = ?').run(first);
    const next = await add(e, 600, 'ERROR - Queue depth above 10');
    await rethread(e, first);
    assert.equal((await rethread(e, next)).result, 'new-topic');
  });

  it('requires the same bot, full rule and window for a recovery without an incident id', async () => {
    const e = setup();
    const title = '[Monitor] Queue - More than 140 pending';
    await add(e, 0, `:boom: ${title}`);
    const different = await add(e, 300, `:white_check_mark: ${title}`, 'B2');
    const service = await add(e, 400, ':white_check_mark: [Monitor] Sync - More than 140 pending');
    const limit = await add(e, 500, ':white_check_mark: [Monitor] Queue - More than 141 pending');
    const late = await add(e, 7 * 3600, `:white_check_mark: ${title}`);
    for (const thread of [different, service, limit, late]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await rethread(e, thread)).result, 'new-topic');
    }
  });

  it('follows the mirror into its group when it moves just before the recovery writes', async () => {
    const e = setup();
    const rule = 'Requests waiting above 70';
    const a = await add(e, 0, `ERROR - ${rule}`);
    const b = await add(e, 5, `:boom: [Monitor] Queue - ${rule}`, 'B2');
    const c = await add(e, 600, `:white_check_mark: [Monitor] Queue - ${rule}`, 'B2');
    // AlertFoldBroken: the recovery picked B, which is still on its own. Now B folds into A
    // and finishes its scan, before the recovery has written anything.
    e.DB.prepare = between(e.DB, /logical_p = \?/, () => rethread(e, b));
    await rethread(e, c);
    assert.equal(group(e, b), a);
    assert.equal(group(e, c), a);
  });

  it('leaves an ordinary conversation to the usual classifier', async () => {
    const e = setup();
    const root = await add(e, 0, 'Firing INC123456');
    const next = await add(e, 300, 'Cleared INC123456');
    e.DB.sqlite.exec("UPDATE threads SET kind = 'channel'");
    await rethread(e, root);
    await rethread(e, next);
    assert.equal(e.clefCalls.length, 1);
  });
});

describe('skeleton', () => {
  it('drops what differs between repeats and keeps status codes', () => {
    const a = skeleton(alert(422, 'a4e16b8edcc84c7a', '2026-10-21T15:50:49.420Z'));
    const b = skeleton(alert(422, 'ffe1aa8edcc84c00', '2026-10-22T01:02:03.000Z'));
    assert.equal(a, b);
    assert.notEqual(a, skeleton(alert(500, 'a4e16b8edcc84c7a', '2026-10-21T15:50:49.420Z')));
    assert.match(a, /<time>/);
    assert.match(a, /<user-agent>/);
  });
});

describe('rethread', () => {
  it('folds repeats of the same alert into the first thread, in any order', async () => {
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes() };
      const keys = [];
      for (const [i, ray] of ['a4e16b8edcc84c7a', 'b5f27c9fedd95d8b', 'c6038da0fee06e9c'].entries()) {
        const at = new Date(T0 + i * 3600 * 1000).toISOString();
        // eslint-disable-next-line no-await-in-loop
        keys.push(await seed(env, `1.${i}`, alert(422, ray, at), at));
      }
      for (const i of order) {
        // eslint-disable-next-line no-await-in-loop
        await rethread(env, keys[i]);
      }
      const rows = env.DB.rows('SELECT thread, logical_thread FROM threads ORDER BY root_at');
      assert.deepEqual(rows.map((r) => r.logical_thread), [null, keys[0], keys[0]], `order ${order}`);
      assert.equal(env.clefCalls.length, 0); // identical skeletons need no Clef
      // eslint-disable-next-line no-await-in-loop
      const file = await env.CHANNELS.get('channels/acme/helix/slack-C1/1.2/1.2.md');
      // eslint-disable-next-line no-await-in-loop
      const root = parse(await file.text());
      assert.equal(root.meta.logicalThread, keys[0]);
    }
  });

  it('tells open inboxes which threads it folded into which group', async () => {
    const notified = [];
    const ROOMS = {
      idFromName: (n) => n,
      get: (team) => ({
        fetch: async (u, init) => {
          notified.push({ team, ...JSON.parse(init.body) });
          return new Response(null, { status: 204 });
        },
      }),
    };
    const env = {
      DB: d1(), CHANNELS: fakeBucket(), ROOMS, ...fakes(),
    };
    const keys = [];
    for (const [i, ray] of ['a4e16b8edcc84c7a', 'b5f27c9fedd95d8b'].entries()) {
      const at = new Date(T0 + i * 3600 * 1000).toISOString();
      // eslint-disable-next-line no-await-in-loop
      keys.push(await seed(env, `9.${i}`, alert(422, ray, at), at));
    }
    await rethread(env, keys[0]);
    assert.deepEqual(notified, []); // a new topic changes no group
    await rethread(env, keys[1]);
    assert.deepEqual(notified, [{
      team: 'helix', type: 'thread', thread: keys[0], folded: [keys[1]],
    }]);
    // Decided again, the same way: nothing moved.
    await rethread(env, keys[1], { force: true });
    assert.equal(notified.length, 1);
  });

  it('matches exact repeats by skeleton even when vector search has not caught up', async () => {
    const f = fakes();
    f.VECTORS.query = async () => ({ matches: [] }); // nothing visible yet
    for (const order of [[0, 1, 2], [2, 0, 1]]) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...f };
      const keys = [];
      for (const [i, ray] of ['a4e16b8edcc84c7a', 'b5f27c9fedd95d8b', 'c6038da0fee06e9c'].entries()) {
        const at = new Date(T0 + i * 3600 * 1000).toISOString();
        // eslint-disable-next-line no-await-in-loop
        keys.push(await seed(env, `4.${i}`, alert(422, ray, at), at));
      }
      for (const i of order) {
        // eslint-disable-next-line no-await-in-loop
        await rethread(env, keys[i]);
      }
      const rows = env.DB.rows('SELECT logical_thread, logical_via FROM threads ORDER BY root_at');
      assert.deepEqual(rows.map((r) => r.logical_thread), [null, keys[0], keys[0]], `order ${order}`);
    }
  });

  it('keeps different failures apart, and lets Clef decide the unclear cases', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'new' }) };
    const at0 = new Date(T0).toISOString();
    const at1 = new Date(T0 + DAY).toISOString();
    const a = await seed(env, '2.0', alert(422, 'a4e16b8edcc84c7a', at0), at0);
    const b = await seed(env, '2.1', alert(500, 'b5f27c9fedd95d8b', at1), at1);
    await rethread(env, a);
    const r = await rethread(env, b);
    assert.equal(r.result, 'new-topic');
    assert.equal(env.clefCalls.length, 1);
    assert.deepEqual(Object.keys(env.clefCalls[0].questions.continues.criteria), ['new', 'c0']);
  });

  it('follows Clef when it is sure, and ignores roots outside the window', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.85 }) };
    const old = new Date(T0 - 30 * DAY).toISOString();
    const at0 = new Date(T0).toISOString();
    const at1 = new Date(T0 + DAY).toISOString();
    const ancient = await seed(env, '3.0', alert(500, 'aaaaaaaaaaaaaaaa', old), old);
    const a = await seed(env, '3.1', alert(422, 'a4e16b8edcc84c7a', at0), at0);
    const b = await seed(env, '3.2', alert(500, 'b5f27c9fedd95d8b', at1), at1);
    await rethread(env, ancient);
    await rethread(env, a);
    const r = await rethread(env, b);
    assert.deepEqual([r.result, r.via], ['rethreaded', 'clef']);
    assert.equal(env.DB.rows('SELECT logical_thread FROM threads WHERE thread = ?', b)[0].logical_thread, a);
    assert.equal((await rethread(env, b)).result, 'unchanged');
  });
});

describe('a re-threading job that fails half way', () => {
  it('is finished by its retry, in the file too', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes() };
    const keys = [];
    for (const [i, ray] of ['a4e16b8edcc84c7a', 'b5f27c9fedd95d8b'].entries()) {
      const at = new Date(T0 + i * 3600 * 1000).toISOString();
      // eslint-disable-next-line no-await-in-loop
      keys.push(await seed(env, `1.${i}`, alert(422, ray, at), at));
    }
    await rethread(env, keys[0]);

    // R2 fails just as the match is written into the root's file.
    const { put } = env.CHANNELS;
    let failing = true;
    env.CHANNELS.put = async (...args) => {
      if (failing) {
        failing = false;
        throw new Error('R2 is down');
      }
      return put.apply(env.CHANNELS, args);
    };
    await assert.rejects(rethread(env, keys[1]), /R2 is down/);
    const undecided = env.DB.rows('SELECT rethreaded_at FROM threads WHERE thread = ?', keys[1]);
    assert.equal(undecided[0].rethreaded_at, null);

    const r = await rethread(env, keys[1]);
    assert.equal(r.result, 'rethreaded');
    const [row] = env.DB.rows('SELECT logical_thread, rethreaded_at FROM threads WHERE thread = ?', keys[1]);
    assert.equal(row.logical_thread, keys[0]);
    assert.ok(row.rethreaded_at);
    const file = await env.CHANNELS.get('channels/acme/helix/slack-C1/1.1/1.1.md');
    assert.match(await file.text(), new RegExp(`logicalThread: ?"?${keys[0]}`));
    assert.equal((await rethread(env, keys[1])).result, 'unchanged');
  });
});

describe('bursts', () => {
  it('folds a second root by the same person minutes later, in any order', async () => {
    for (const order of [[0, 1], [1, 0]]) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes() };
      const at0 = new Date(T0).toISOString();
      const at1 = new Date(T0 + 12000).toISOString();
      // eslint-disable-next-line no-await-in-loop
      const a = await seed(env, '5.0', 'Hi Amol', at0);
      // eslint-disable-next-line no-await-in-loop
      const b = await seed(env, '5.1', 'we are on call, can you join?', at1);
      env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
      for (const [k, at, id] of [[a, at0, '5.0'], [b, at1, '5.1']]) {
        env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key, counted)
          VALUES ('slack', 'E1', 'C1', ?, ?, ?, 'slack:E1:U7', 1)`).run(id, k, at);
      }
      for (const i of order) {
        // eslint-disable-next-line no-await-in-loop
        await rethread(env, [a, b][i]);
      }
      const rows = env.DB.rows('SELECT logical_thread, logical_via FROM threads ORDER BY root_at');
      assert.deepEqual(rows, [{ logical_thread: null, logical_via: null }, { logical_thread: a, logical_via: 'burst' }], `order ${order}`);
    }
  });

  it('does not fold a root into one that was deleted: it was posted again', async () => {
    for (const order of [[0, 1], [1, 0]]) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes() };
      const at0 = new Date(T0).toISOString();
      const at1 = new Date(T0 + 36000).toISOString();
      // eslint-disable-next-line no-await-in-loop
      const a = await seed(env, '6.0', 'Hi Ada, the report is attached', at0);
      // eslint-disable-next-line no-await-in-loop
      const b = await seed(env, '6.1', 'Hi Ada, the report is attached, CC Bo', at1);
      // eslint-disable-next-line no-await-in-loop
      await env.CHANNELS.put('channels/acme/helix/slack-C1/6.0/6.0.md', render({
        source: 'slack', thread: a, id: '6.0', at: at0, deletedAt: at1,
      }, ''));
      env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
      for (const [k, at, id, deleted] of [[a, at0, '6.0', 1], [b, at1, '6.1', 0]]) {
        env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key, counted,
          deleted) VALUES ('slack', 'E1', 'C1', ?, ?, ?, 'slack:E1:U7', 1, ?)`).run(id, k, at, deleted);
      }
      for (const i of order) {
        // eslint-disable-next-line no-await-in-loop
        await rethread(env, [a, b][i]);
      }
      const rows = env.DB.rows('SELECT logical_thread, logical_via FROM threads ORDER BY root_at');
      assert.deepEqual(rows.map((r) => r.logical_via), [null, null], `order ${order}`);
    }
  });
});

describe('bursts Clef tells apart', () => {
  const at = (seconds) => new Date(T0 + seconds * 1000).toISOString();
  const row = (env, k) => env.DB.rows('SELECT logical_thread, logical_via FROM threads WHERE thread = ?', k)[0];

  /** Two roots by one person, `gap` seconds apart, decided in `order`. Made-up texts. */
  async function two(first, second, { gap = 40, order = [0, 1], ...opts } = {}) {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.999, ...opts }) };
    const a = await seed(env, '60.0', first, at(0));
    const b = await seed(env, '60.1', second, at(gap));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
    for (const [k, when, id] of [[a, at(0), '60.0'], [b, at(gap), '60.1']]) {
      env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key,
        counted) VALUES ('slack', 'E1', 'C1', ?, ?, ?, 'slack:E1:U7', 1)`).run(id, k, when);
    }
    const results = {};
    for (const i of order) {
      // eslint-disable-next-line no-await-in-loop
      results[i] = await rethread(env, [a, b][i]);
    }
    return {
      env, a, b, results,
    };
  }

  const ACCESS = 'Can we get access to the staging author for two of our developers?';
  const REVIEW = 'Also, the review page of staging does not load for me, is that known?';

  it('keeps a request of its own apart, in any order, and out of the conversation it follows', async () => {
    for (const order of [[0, 1], [1, 0]]) {
      // eslint-disable-next-line no-await-in-loop
      const { env, b, results } = await two(ACCESS, REVIEW, { order, separateP: 0.9 });
      assert.deepEqual(row(env, b), { logical_thread: null, logical_via: null }, `order ${order}`);
      if (order[1] === 1) {
        // Clef, sure that it continues the conversation before, is not asked about that one.
        assert.deepEqual(results[1], {
          result: 'new-topic', via: null, p: null, separate: 0.9,
        });
        assert.equal(env.clefCalls.length, 0);
      }
      const { state, questions } = env.separateCalls[0];
      assert.equal(questions.separate.type, 'noul');
      assert.match(state, /by the same person, 40 seconds before:\nCan we get access/);
      assert.match(state, /New message:\nAlso, the review page/);
    }
  });

  it('leaves the burst when Clef is not sure', async () => {
    const { env, a, b } = await two(ACCESS, REVIEW, { separateP: 0.7 });
    assert.deepEqual(row(env, b), { logical_thread: a, logical_via: 'burst' });
    assert.equal(env.separateCalls.length, 1);
    // Decided again, the root before it does not ask about the burst it holds already.
    await rethread(env, a, { force: true });
    assert.deepEqual(row(env, b), { logical_thread: a, logical_via: 'burst' });
    assert.equal(env.separateCalls.length, 1);
  });

  it('does not ask after a greeting or a picture, nor about a ping', async () => {
    const cases = [
      ['Hi team :wave:', ACCESS],
      ['Attachments:\n![screen.png](https://files.example.com/screen.png)', REVIEW],
      [ACCESS, '@Ada Lovelace'],
    ];
    for (const [first, second] of cases) {
      // eslint-disable-next-line no-await-in-loop
      const { env, a, b } = await two(first, second, { separateP: 0.99 });
      assert.deepEqual(row(env, b), { logical_thread: a, logical_via: 'burst' }, second);
      assert.equal(env.separateCalls.length, 0, second);
    }
  });
});

describe('greetings', () => {
  const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();
  const post = (env, k, id, when, user) => env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant,
    channel_id, id, thread, at, author_key, counted) VALUES ('slack', 'E1', 'C1', ?, ?, ?, ?, 1)`)
    .run(id, k, when, `slack:E1:${user}`);
  const rows = (env) => env.DB.rows('SELECT logical_thread, logical_via FROM threads ORDER BY root_at');

  it('tells a root that only greets from one that says something', () => {
    for (const text of ['Hello Ada', 'hi @Ada Lovelace', 'Hallo zusammen.', 'Hi Everyone',
      'Hi \u{1F642}', 'hello, good morning', 'Hi team :wave:', 'Good morning all!', 'Bonjour à tous',
      'Hey Ada, how are you?', 'Hi @Ada and @Grace']) {
      assert.equal(greets(text), true, text);
    }
    for (const text of ['Hello I have imported the new catalog tonight', 'Hi, preview is down',
      'Hi Ada, quick question', 'Good news: the fix is deployed', 'Hi CDN team', 'we are on call',
      'Thanks Ada!', '']) {
      assert.equal(greets(text), false, text);
    }
  });

  it('folds the next root of the one who greeted, minutes later, in any order', async () => {
    for (const order of [[0, 1], [1, 0]]) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'new' }) };
      // eslint-disable-next-line no-await-in-loop
      const a = await seed(env, '40.0', 'Hello Ada', at(0));
      // eslint-disable-next-line no-await-in-loop
      const b = await seed(env, '40.1', 'Publishing fails for one of our pages. Can you have a look?', at(6));
      env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
      post(env, a, '40.0', at(0), 'U1');
      post(env, b, '40.1', at(6), 'U1');
      for (const i of order) {
        // eslint-disable-next-line no-await-in-loop
        await rethread(env, [a, b][i]);
      }
      assert.deepEqual(rows(env), [
        { logical_thread: null, logical_via: null }, { logical_thread: a, logical_via: 'burst' },
      ], `order ${order}`);
      // Answered in its own platform thread, it stays in the group: a burst member.
      post(env, b, '40.2', at(60), 'U3');
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await dethread(env, b), { result: 'unchanged' });
    }
  });

  it('does not after someone else posted between them, nor much later', async () => {
    for (const [other, minutes] of [[true, 6], [false, 20]]) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'new' }) };
      // eslint-disable-next-line no-await-in-loop
      const a = await seed(env, '41.0', 'Hello Ada', at(0));
      // eslint-disable-next-line no-await-in-loop
      const o = other && await seed(env, '41.5', 'Is preview down for anyone else?', at(3));
      // eslint-disable-next-line no-await-in-loop
      const b = await seed(env, '41.1', 'Publishing fails for one of our pages', at(minutes));
      env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
      post(env, a, '41.0', at(0), 'U1');
      if (o) {
        post(env, o, '41.5', at(3), 'U2');
      }
      post(env, b, '41.1', at(minutes), 'U1');
      // eslint-disable-next-line no-await-in-loop
      await rethread(env, a);
      // eslint-disable-next-line no-await-in-loop
      const r = await rethread(env, b);
      assert.equal(r.result, 'new-topic', `other ${other}, ${minutes} minutes`);
      assert.equal(env.clefCalls.length, 1, 'Clef decides instead');
    }
  });
});

/**
 * A root that only @-mentions: its author calls the bot (or a colleague) to the question they
 * posted minutes before, as a message of its own. Made-up names and texts only.
 */
describe('roots that only mention', () => {
  const sec = (s) => new Date(T0 + s * 1000).toISOString();
  const post = (env, k, id, when, user, author = null) => env.DB.sqlite.prepare(`INSERT INTO messages
    (source, tenant, channel_id, id, thread, at, author, author_key, counted)
    VALUES ('slack', 'E1', 'C1', ?, ?, ?, ?, ?, 1)`).run(id, k, when, author, `slack:E1:${user}`);
  const rows = (env) => env.DB.rows(`SELECT thread, logical_thread, logical_via FROM threads
    ORDER BY root_at`).map((r) => [r.thread.split(':').pop(), r.logical_thread, r.logical_via]);

  it('tells a root that only mentions from one that says something', () => {
    for (const text of ['@Acme Support Bot', '@Ada Lovelace', '@Lovelace, Ada', '@here',
      '@Ada @Grace Hopper', '@Ada :pray:', '@Ada \u{1F440}', '@U0123ABC', '@AEM Bot!', '?',
      ':eyes:', '@Jean-Luc Picard']) {
      assert.equal(mentionsOnly(text), true, text);
    }
    for (const text of ['@Ada can you look at this?', '@Grace Hi! I heard you are working on it',
      '@Mina Okafor when that happens to me, I reconnect', 'Hello Ada', 'cc @Ada', 'thanks @Ada',
      '@Ada Lovelace @Grace Hopper Bo Berg Kit Alder Ivy', 'Attachments:\n\n![shot](x.png)', '',
      '+1']) {
      assert.equal(mentionsOnly(text), false, text);
    }
  });

  /**
   * A customer thanks for one answer and asks a question, in three roots seconds apart (a burst),
   * then, three and a half minutes later, posts a root that only mentions the bot.
   */
  async function pinged(env, { last = '@Acme Support Bot', gap = 210, user = 'U1' } = {}) {
    const keys = [
      await seed(env, '50.0', 'Thanks Bo, the redirect works now', sec(0), 'Kim Lee'),
      await seed(env, '50.1', '@Bo Berg', sec(5), 'Kim Lee'),
      await seed(env, '50.2', 'Is preview down at the moment? Our authors get errors', sec(30), 'Kim Lee'),
      await seed(env, '50.3', last, sec(30 + gap), user === 'U1' ? 'Kim Lee' : 'Kit Alder'),
    ];
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
    keys.forEach((k, i) => post(env, k, `50.${i}`, [sec(0), sec(5), sec(30), sec(30 + gap)][i], i === 3 ? user : 'U1'));
    return keys;
  }

  it('folds it into its author\'s question minutes before, in any order', async () => {
    for (const order of [[0, 1, 2, 3], [3, 2, 1, 0], [0, 3, 1, 2]]) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'new' }) };
      // eslint-disable-next-line no-await-in-loop
      const keys = await pinged(env);
      for (const i of order) {
        // eslint-disable-next-line no-await-in-loop
        await rethread(env, keys[i]);
      }
      assert.deepEqual(rows(env), [
        ['50.0', null, null], ['50.1', keys[0], 'burst'], ['50.2', keys[0], 'burst'],
        ['50.3', keys[0], 'burst'],
      ], `order ${order}`);
      assert.equal(env.clefCalls.length, 0, `order ${order}`);
      // eslint-disable-next-line no-await-in-loop
      const file = parse(await (await env.CHANNELS.get('channels/acme/helix/slack-C1/50.3/50.3.md')).text());
      assert.equal(file.meta.logicalThread, keys[0]);
    }
  });

  it('does not much later, after someone else\'s root, once the question was answered, or for another author', async () => {
    const cases = [
      ['20 minutes later', { gap: 20 * 60 }],
      ['someone else posted between', { other: true }],
      ['answered in its thread', { answered: true }],
      ['by somebody else', { user: 'U2' }],
      ['saying something', { last: '@Acme Support Bot is the sitemap job still running?' }],
    ];
    for (const [label, opts] of cases) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'new' }) };
      // eslint-disable-next-line no-await-in-loop
      const keys = await pinged(env, opts);
      if (opts.other) {
        // eslint-disable-next-line no-await-in-loop
        const o = await seed(env, '50.25', 'Is preview down for anyone else?', sec(120), 'Ivy Chen');
        env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
        post(env, o, '50.25', sec(120), 'U3');
      }
      if (opts.answered) {
        post(env, keys[2], '50.2.1', sec(60), 'U3');
      }
      for (const k of keys) {
        // eslint-disable-next-line no-await-in-loop
        await rethread(env, k);
      }
      assert.deepEqual(rows(env).find((r) => r[0] === '50.3'), ['50.3', null, null], label);
      assert.equal(env.clefCalls.length, 1, `${label}: Clef decides instead`);
      // Nor does the root before it pull it in, decided again.
      // eslint-disable-next-line no-await-in-loop
      await rethread(env, keys[2], { force: true });
      assert.deepEqual(rows(env).find((r) => r[0] === '50.3'), ['50.3', null, null], label);
    }
  });

  it('goes along when the root before it is split out of its group', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.9 }) };
    const a = await seed(env, '51.0', 'Rolling out the banner shows the dates in the wrong format', sec(0));
    const b = await seed(env, '51.5', 'I cannot roll out to the other site either', sec(600));
    const c = await seed(env, '51.6', '@Acme Support Bot', sec(840));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
    post(env, a, '51.0', sec(0), 'U1');
    post(env, b, '51.5', sec(600), 'U2');
    post(env, c, '51.6', sec(840), 'U2');
    for (const k of [a, b, c]) {
      // eslint-disable-next-line no-await-in-loop
      await rethread(env, k);
    }
    assert.deepEqual(rows(env), [['51.0', null, null], ['51.5', a, 'clef'], ['51.6', a, 'burst']]);
    post(env, b, '51.7', sec(900), 'U3');
    assert.deepEqual((await dethread(env, b)).split, [b, c]);
    assert.deepEqual(rows(env), [['51.0', null, null], ['51.5', null, SPLIT], ['51.6', b, 'burst']]);
  });

  it('leaves a colleague\'s reply posted top-level to Clef, as the asker\'s', async () => {
    // Somebody else answers the question as a root of its own, seconds later, @-mentioning its
    // asker: a reply that landed top-level (REPLY), not this rule's.
    for (const body of ['@Kim Lee when that happens to me, I reconnect the account', '@Kim Lee']) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.9 }) };
      // eslint-disable-next-line no-await-in-loop
      const a = await seed(env, '52.0', 'our chatbot is gone, can we get it back?', sec(0), 'Kim Lee');
      // eslint-disable-next-line no-await-in-loop
      const b = await seed(env, '52.5', body, sec(36), 'Kit Alder');
      env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
      post(env, a, '52.0', sec(0), 'U1', 'Kim Lee');
      post(env, b, '52.5', sec(36), 'U2', 'Kit Alder');
      // eslint-disable-next-line no-await-in-loop
      await rethread(env, a);
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await rethread(env, b), { result: 'rethreaded', via: REPLY, p: 0.9 }, body);
      assert.equal(env.clefCalls.length, 1, body);
    }
  });

  it('leaves one on its own that follows nothing of its author, and the join it caused', async () => {
    // A customer @-mentions a colleague who is not in the channel yet, who joins seconds later;
    // the channel's root before it is somebody else's, days earlier.
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'new' }) };
    const old = await seed(env, '53.0', 'Content fragment migration to sheets', sec(-5 * 86400), 'Ivy Chen');
    const a = await seed(env, '53.5', '@Ada Lovelace', sec(0), 'Kim Lee');
    const j = 'slack:E1:C1:53.6';
    env.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      kind, path, root_at, any_at, updated_at) VALUES (?, 'slack', 'E1', 'C1', '53.6', 'acme', 'helix',
      'channel', 'channels/acme/helix/slack-C1/53.6/', ?, ?, ?)`).run(j, sec(4), sec(4), sec(4));
    await env.CHANNELS.put('channels/acme/helix/slack-C1/53.6/53.6.md', render({
      source: 'slack', thread: j, id: '53.6', at: sec(4), author: { kind: 'system', name: 'Slack' },
    }, '@Ada Lovelace has joined the channel'));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
    post(env, old, '53.0', sec(-5 * 86400), 'U3');
    post(env, a, '53.5', sec(0), 'U1');
    await rethread(env, old);
    assert.equal((await rethread(env, a)).result, 'new-topic');
    assert.deepEqual(await rethread(env, j), { result: 'skip', reason: 'system message' });
    assert.deepEqual(rows(env), [['53.0', null, null], ['53.5', null, null], ['53.6', null, null]]);
  });
});

describe('conversations', () => {
  const conversation = (env, messages) => {
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
    for (const [k, at, id, user] of messages) {
      env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key, counted)
        VALUES ('slack', 'E1', 'C1', ?, ?, ?, ?, 1)`).run(id, k, at, `slack:E1:${user}`);
    }
  };
  const reply = (env, n, id, text, at) => env.CHANNELS.put(`channels/acme/helix/slack-C1/${n}/${id}.md`, render({
    source: 'slack', thread: `slack:E1:C1:${n}`, id, at,
  }, text));
  const ask = (env) => env.clefCalls[0].questions.continues;

  it('asks Clef which of the latest conversations a root continues, reading them as a transcript', async () => {
    // Sure enough for a conversation that is answered in its thread (MIN_CLEF_THREADED).
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.995 }) };
    const at0 = new Date(T0).toISOString();
    const atReply = new Date(T0 + 20 * 60000).toISOString();
    const at1 = new Date(T0 + 5 * 3600000).toISOString();
    const a = await seed(env, '7.0', 'Publishing a page from author fails with a permission error', at0);
    await reply(env, '7.0', '7.5', 'Which page? Send me the URL', atReply);
    const b = await seed(env, '7.1', 'This is a BLOCKER for our go live, please help asap', at1);
    conversation(env, [[a, at0, '7.0', 'U1'], [a, atReply, '7.5', 'U3'], [b, at1, '7.1', 'U2']]);
    await rethread(env, a);
    const r = await rethread(env, b);
    assert.deepEqual([r.result, r.via], ['rethreaded', 'clef']);
    assert.equal(env.clefCalls.length, 1);
    const { state } = env.clefCalls[0];
    assert.match(state, /^Earlier messages in the channel, by conversation:\n\[A, 5 hours before\] Publishing/);
    assert.match(state, /\n\[A, 5 hours before\] Which page\? Send me the URL\n/);
    assert.match(state, /\n\nNew message: This is a BLOCKER/);
    assert.deepEqual(Object.keys(ask(env).criteria), ['new', 'c0']);
    assert.match(ask(env).criteria.c0, /^Continues conversation A \(Publishing/);
    assert.equal(env.DB.rows('SELECT logical_thread FROM threads WHERE thread = ?', b)[0].logical_thread, a);
  });

  it('does not ask about an unrelated conversation that has been quiet for more than three days', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.9 }) };
    const at0 = new Date(T0).toISOString();
    const at1 = new Date(T0 + 3 * DAY + 60000).toISOString();
    const a = await seed(env, '8.0', 'Publishing a page from author fails with a permission error', at0);
    const b = await seed(env, '8.1', 'This is a BLOCKER for our go live, please help asap', at1);
    conversation(env, [[a, at0, '8.0', 'U1'], [b, at1, '8.1', 'U2']]);
    await rethread(env, a);
    assert.equal((await rethread(env, b)).result, 'new-topic');
    assert.equal(env.clefCalls.length, 0);
  });

  it('offers a group once, with its first and latest messages', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.85 }) };
    const at0 = new Date(T0).toISOString();
    const at1 = new Date(T0 + 5 * 60000).toISOString();
    const at2 = new Date(T0 + 30 * 60000).toISOString();
    const a = await seed(env, '9.0', 'Publishing a page from author fails with a permission error', at0);
    const b = await seed(env, '9.1', 'yes, I can look into it, send me the page', at1);
    const c = await seed(env, '9.2', 'Done, the page is published now', at2);
    conversation(env, [[a, at0, '9.0', 'U1'], [b, at1, '9.1', 'U3'], [c, at2, '9.2', 'U1']]);
    await rethread(env, a);
    env.DB.sqlite.prepare('UPDATE threads SET logical_thread = ?, rethreaded_at = ? WHERE thread = ?').run(a, at1, b);
    const r = await rethread(env, c);
    assert.deepEqual(Object.keys(ask(env).criteria), ['new', 'c0']);
    assert.match(env.clefCalls[0].state, /\[A, 30 minutes before\] Publishing.*\n\[A, 25 minutes before\] yes, I can/);
    assert.deepEqual([r.result, r.via, r.p], ['rethreaded', 'clef', 0.85]);
    assert.equal(env.DB.rows('SELECT logical_thread FROM threads WHERE thread = ?', c)[0].logical_thread, a);
  });

  it('says how sure Clef was when it said no, and needs it surer than for alerts', async () => {
    for (const p of [0.57, 0.75]) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: p }) };
      const at0 = new Date(T0).toISOString();
      const at1 = new Date(T0 + 25 * 60000).toISOString();
      // eslint-disable-next-line no-await-in-loop
      const a = await seed(env, '10.0', 'Publishing a page from author fails', at0);
      // eslint-disable-next-line no-await-in-loop
      const b = await seed(env, '10.1', 'Can someone help please', at1);
      conversation(env, [[a, at0, '10.0', 'U1'], [b, at1, '10.1', 'U2']]);
      // eslint-disable-next-line no-await-in-loop
      await rethread(env, a);
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await rethread(env, b), {
        result: 'new-topic', via: null, p: null, clef: p,
      });
    }
  });

  it('asks Clef about a second root by the same person more than three minutes later', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'new' }) };
    const at0 = new Date(T0).toISOString();
    const at1 = new Date(T0 + 4 * 60000).toISOString();
    const a = await seed(env, '11.0', 'See you on the call then', at0);
    const b = await seed(env, '11.1', 'The fix for the cache headers is deployed', at1);
    conversation(env, [[a, at0, '11.0', 'U1'], [b, at1, '11.1', 'U1']]);
    await rethread(env, a);
    assert.equal((await rethread(env, b)).result, 'new-topic');
    assert.equal(env.clefCalls.length, 1);
  });

  it('does not take the same words for a repeat', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'new' }) };
    const at0 = new Date(T0).toISOString();
    const at1 = new Date(T0 + 2 * DAY).toISOString();
    const a = await seed(env, '12.0', 'Thank you!!', at0);
    const b = await seed(env, '12.1', 'Thank you!!', at1);
    conversation(env, [[a, at0, '12.0', 'U1'], [b, at1, '12.1', 'U2']]);
    await rethread(env, a);
    assert.equal((await rethread(env, b)).result, 'new-topic');
    assert.equal(env.clefCalls.length, 1);
  });

  it('leaves a root that quotes a message on its own, and out of a burst', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.99 }) };
    const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();
    const quote = (id) => quoteMarkdown({
      author: 'Ada', url: `https://example.slack.com/archives/C1/p${id}`, at: at(0), text: 'We should rank people by what they know',
    });
    const a = await seed(env, '14.0', `I just merged the change that lets everyone in.\n\n${quote(1)}`, at(0));
    const b = await seed(env, '14.1', 'Looks good on stage', at(59));
    const c = await seed(env, '14.2', `First step in that direction\n\n${quote(2)}`, at(60));
    const d = await seed(env, '14.3', 'and the next one is up for review', at(61));
    conversation(env, [[a, at(0), '14.0', 'U1'], [b, at(59), '14.1', 'U1'], [c, at(60), '14.2', 'U1'],
      [d, at(61), '14.3', 'U1']]);
    await rethread(env, a);
    // Clef would have put the quoting root into the first one, and it follows a root by the
    // same person within minutes: it is new all the same.
    assert.deepEqual(await rethread(env, c), {
      result: 'new-topic', via: null, p: null, reason: 'quotes a message',
    });
    assert.equal(env.clefCalls.length, 0);
    // The root before it, re-threaded later, does not pull it in either.
    await rethread(env, b);
    assert.equal(env.DB.rows('SELECT logical_thread FROM threads WHERE thread = ?', c)[0].logical_thread, null);
    // What follows it within minutes continues it, as any burst.
    assert.deepEqual(env.DB.rows('SELECT logical_thread, logical_via FROM threads WHERE thread = ?', d), [
      { logical_thread: c, logical_via: 'burst' },
    ]);
  });

  it('reads a quote in the transcript as who wrote it, not as a link', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'new' }) };
    const at0 = new Date(T0).toISOString();
    const at1 = new Date(T0 + 30 * 60000).toISOString();
    const a = await seed(env, '15.0', `Look at this\n\n${quoteMarkdown({
      author: 'Ada', url: 'https://example.slack.com/archives/C1/p1', at: at0, text: 'Preview is down',
    })}`, at0);
    const b = await seed(env, '15.1', 'Is preview back?', at1);
    conversation(env, [[a, at0, '15.0', 'U1'], [b, at1, '15.1', 'U2']]);
    await rethread(env, a);
    await rethread(env, b);
    assert.match(env.clefCalls[0].state, /\[A, 30 minutes before\] Look at this\n\n> Ada wrote:\n> Preview is down\n/);
  });

  it('leaves platform notices alone', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.99 }) };
    const at0 = new Date(T0).toISOString();
    const at1 = new Date(T0 + 60000).toISOString();
    const a = await seed(env, '13.0', 'Could you invite our new developer?', at0);
    const b = 'slack:E1:C1:13.1';
    env.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      kind, path, root_at, any_at, updated_at) VALUES (?, 'slack', 'E1', 'C1', '13.1', 'acme', 'helix',
      'channel', 'channels/acme/helix/slack-C1/13.1/', ?, ?, ?)`).run(b, at1, at1, at1);
    await env.CHANNELS.put('channels/acme/helix/slack-C1/13.1/13.1.md', render({
      source: 'slack', thread: b, id: '13.1', at: at1, author: { kind: 'system', name: 'Slack' },
    }, '@Someone has joined the channel'));
    conversation(env, [[a, at0, '13.0', 'U1']]);
    assert.deepEqual(await rethread(env, b), { result: 'skip', reason: 'system message' });
    assert.equal(env.clefCalls.length, 0);
  });
});

describe('de-threading', () => {
  const rooms = (notified) => ({
    idFromName: (n) => n,
    get: (team) => ({
      fetch: async (u, init) => {
        notified.push({ team, ...JSON.parse(init.body) });
        return new Response(null, { status: 204 });
      },
    }),
  });
  const post = (env, k, id, at, user) => {
    env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key, counted)
      VALUES ('slack', 'E1', 'C1', ?, ?, ?, ?, 1)`).run(id, k, at, `slack:E1:${user}`);
    env.DB.sqlite.prepare('UPDATE threads SET last_at = ?, any_at = ? WHERE thread = ?').run(at, at, k);
  };
  const row = (env, k) => env.DB.rows(`SELECT logical_thread, logical_via, logical_p FROM threads
    WHERE thread = ?`, k)[0];
  const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();

  /**
   * A conversation (a customer's question, Adobe's answers in its thread), then another
   * customer's new root that @-mentions whoever answered last about a related problem, which
   * Clef folds into it (all but certain: the conversation is held in its thread).
   */
  async function folded(extra = {}) {
    const notified = [];
    const env = {
      DB: d1(), CHANNELS: fakeBucket(), ROOMS: rooms(notified), ...fakes({ clefChoice: 'c0', clefP: 0.995 }), ...extra,
    };
    const a = await seed(env, '20.0', 'Rolling out the banner to the second locale shows the dates in the wrong format', at(0));
    const b = await seed(env, '20.5', '@Grace Hi! I heard you are working on the rollout? I cannot roll out to the other site', at(60));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
    post(env, a, '20.0', at(0), 'U1');
    post(env, a, '20.1', at(30), 'U3');
    post(env, a, '20.2', at(50), 'U3');
    post(env, b, '20.5', at(60), 'U2');
    await rethread(env, a);
    assert.deepEqual((await rethread(env, b)).result, 'rethreaded');
    notified.length = 0;
    return {
      env, a, b, notified,
    };
  }

  it('splits a folded root back out once it gets replies of its own', async () => {
    const {
      env, a, b, notified,
    } = await folded();
    assert.deepEqual(row(env, b), { logical_thread: a, logical_via: 'clef', logical_p: 0.995 });
    // Folded, the entry's replies go to the platform thread it was last active in: the other one.
    assert.equal((await target(env, a)).thread, b);
    // Nobody answered yet: it stays.
    assert.deepEqual(await dethread(env, b), { result: 'unchanged' });

    post(env, b, '20.6', at(70), 'U3');
    assert.deepEqual(await dethread(env, b), { result: 'split', group: a, split: [b] });
    assert.deepEqual(row(env, b), { logical_thread: null, logical_via: SPLIT, logical_p: null });
    const root = parse(await (await env.CHANNELS.get('channels/acme/helix/slack-C1/20.5/20.5.md')).text());
    assert.equal(root.meta.logicalThread, undefined);
    assert.deepEqual(notified, [{
      team: 'helix', type: 'thread', thread: a, split: [b],
    }]);
    // Each entry's replies go to its own platform thread now.
    assert.equal((await target(env, a)).thread, a);
    assert.equal((await target(env, b)).thread, b);

    // For good: once more, a forced re-threading, or the root before it decided again.
    assert.deepEqual(await dethread(env, b), { result: 'unchanged' });
    assert.deepEqual(await rethread(env, b, { force: true }), {
      result: 'unchanged', logical: null, reason: 'split',
    });
    await rethread(env, a, { force: true });
    assert.deepEqual(row(env, b), { logical_thread: null, logical_via: SPLIT, logical_p: null });
    assert.equal(notified.length, 1);
  });

  it('keeps a folded root in its group once the inbox replied for the group in its thread', async () => {
    const {
      env, a, b, notified,
    } = await folded();
    // The entry's own thread, or a member's key: nothing to keep.
    await routeReply(env, a, { thread: a });
    await routeReply(env, b, await target(env, b));
    assert.equal(env.DB.rows('SELECT COUNT(*) AS n FROM threads WHERE routed_at IS NOT NULL')[0].n, 0);
    // A reply to the group goes to the member it was last active in.
    await routeReply(env, a, await target(env, a));
    // The inbox's reply there, and the customer answering it there, split nothing.
    post(env, b, '20.6', at(70), 'U3');
    assert.deepEqual(await dethread(env, b), { result: 'unchanged' });
    post(env, b, '20.7', at(71), 'U2');
    assert.deepEqual(await dethread(env, b), { result: 'unchanged' });
    assert.deepEqual(await rethread(env, b, { force: true }), {
      result: 'unchanged', logical: a, reason: 'routed',
    });
    assert.deepEqual(row(env, b), { logical_thread: a, logical_via: 'clef', logical_p: 0.995 });
    assert.equal((await target(env, a)).thread, b);
    assert.deepEqual(notified, []);
  });

  it('does not fold a root that has replies of its own when it is decided', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.99 }) };
    const a = await seed(env, '21.0', 'Rolling out the banner shows the dates in the wrong format', at(0));
    const b = await seed(env, '21.5', 'I cannot roll out to the other site', at(60));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
    post(env, a, '21.0', at(0), 'U1');
    post(env, b, '21.5', at(60), 'U2');
    post(env, b, '21.6', at(60.2), 'U3');
    await rethread(env, a);
    assert.deepEqual(await rethread(env, b), {
      result: 'new-topic', via: null, p: null, reason: 'has replies of its own',
    });
    assert.equal(env.clefCalls.length, 0);
  });

  it('takes the roots of a burst that followed it along', async () => {
    const { env, a, b } = await folded();
    const c = await seed(env, '20.7', 'it says the site is not configured', at(61));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel' WHERE thread = ?").run(c);
    post(env, c, '20.7', at(61), 'U2');
    assert.deepEqual((await rethread(env, c)).via, 'burst');
    assert.equal(row(env, c).logical_thread, a);
    post(env, b, '20.8', at(70), 'U3');
    assert.deepEqual((await dethread(env, b)).split, [b, c]);
    assert.deepEqual(row(env, c), { logical_thread: b, logical_via: 'burst', logical_p: 1 });
    const file = parse(await (await env.CHANNELS.get('channels/acme/helix/slack-C1/20.7/20.7.md')).text());
    assert.equal(file.meta.logicalThread, b);
  });

  /** `bucket.put`, failing for the next put of `path`, as a storage outage does. */
  const failOnce = (bucket, path) => {
    const real = bucket.put.bind(bucket);
    let failing = true;
    return async (k, ...rest) => {
      if (failing && k === path) {
        failing = false;
        throw new Error('storage unavailable');
      }
      return real(k, ...rest);
    };
  };
  const fileOf = async (env, n) => parse(await (await env.CHANNELS
    .get(`channels/acme/helix/slack-C1/${n}/${n}.md`)).text()).meta.logicalThread;

  it('finishes a split on its retry when pile 2 failed half way', async () => {
    const {
      env, a, b, notified,
    } = await folded();
    const c = await seed(env, '20.7', 'it says the site is not configured', at(61));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel' WHERE thread = ?").run(c);
    post(env, c, '20.7', at(61), 'U2');
    assert.equal((await rethread(env, c)).via, 'burst');
    notified.length = 0;
    post(env, b, '20.8', at(70), 'U3');
    // The root's file cannot be written: the split is decided, but nothing else is done yet.
    env.CHANNELS.put = failOnce(env.CHANNELS, 'channels/acme/helix/slack-C1/20.5/20.5.md');
    await assert.rejects(dethread(env, b), /storage unavailable/);
    assert.deepEqual(row(env, b), { logical_thread: null, logical_via: SPLIT, logical_p: null });
    assert.equal(await fileOf(env, '20.5'), a);
    assert.equal(row(env, c).logical_thread, a);
    assert.deepEqual(notified, []);
    // The queue's retry of the reply finishes it.
    assert.deepEqual(await dethread(env, b), { result: 'split', group: a, split: [b, c] });
    assert.equal(await fileOf(env, '20.5'), undefined);
    assert.deepEqual(row(env, c), { logical_thread: b, logical_via: 'burst', logical_p: 1 });
    assert.equal(await fileOf(env, '20.7'), b);
    assert.deepEqual(notified, [{
      team: 'helix', type: 'thread', thread: a, split: [b, c],
    }]);
    // Done now, for good.
    assert.deepEqual(await dethread(env, b), { result: 'unchanged' });
    assert.equal(notified.length, 1);
  });

  it('finishes a split whose jobs gave up from the sweep', async () => {
    const sent = [];
    const {
      env, a, b, notified,
    } = await folded({ NORMALIZE: { send: async (body) => sent.push(body) } });
    const c = await seed(env, '20.7', 'it says the site is not configured', at(61));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel' WHERE thread = ?").run(c);
    post(env, c, '20.7', at(61), 'U2');
    assert.equal((await rethread(env, c)).via, 'burst');
    notified.length = 0;
    post(env, b, '20.8', at(70), 'U3');
    // The root's file is written, the burst member's is not.
    env.CHANNELS.put = failOnce(env.CHANNELS, 'channels/acme/helix/slack-C1/20.7/20.7.md');
    await assert.rejects(dethread(env, b), /storage unavailable/);
    assert.equal(await fileOf(env, '20.5'), undefined);
    assert.equal(row(env, c).logical_thread, b);
    assert.equal(await fileOf(env, '20.7'), a);
    assert.deepEqual(notified, []);

    // An hour later, the sweep sends it out again, and re-threading finishes it.
    env.DB.sqlite.prepare('UPDATE threads SET rethreaded_at = ? WHERE thread IN (?, ?)')
      .run(at(70), b, c);
    sent.length = 0;
    assert.deepEqual(await sweepRethreads(env, new Date(T0 + 3 * 3600 * 1000)), { queued: 1 });
    assert.deepEqual(sent, [{ rethread: b }]);
    assert.deepEqual(await rethread(env, b), {
      result: 'unchanged', logical: null, reason: 'split', group: a, split: [b, c],
    });
    assert.equal(await fileOf(env, '20.7'), b);
    assert.deepEqual(notified, [{
      team: 'helix', type: 'thread', thread: a, split: [b, c],
    }]);
    sent.length = 0;
    assert.deepEqual(await sweepRethreads(env, new Date(T0 + 4 * 3600 * 1000)), { queued: 0 });
    assert.deepEqual(await rethread(env, b), {
      result: 'unchanged', logical: null, reason: 'split',
    });
  });

  it('keeps a root in its group when the inbox replies there while its split is decided', async () => {
    const { env, a, b } = await folded();
    post(env, b, '20.6', at(70), 'U3');
    // The customer's reply is being dethreaded when the inbox's reply for the group goes to its
    // platform thread, the latest one of the group.
    env.DB.prepare = between(env.DB, /SET logical_thread = NULL, logical_via/, async () => {
      assert.equal((await target(env, a)).thread, b);
      await routeReply(env, a, await target(env, a));
    });
    assert.deepEqual(await dethread(env, b), { result: 'unchanged' });
    assert.deepEqual(row(env, b), { logical_thread: a, logical_via: 'clef', logical_p: 0.995 });
    assert.equal((await target(env, a)).thread, b);
  });

  it('leaves a burst root in the group when the inbox replies there while its root is split', async () => {
    const { env, a, b } = await folded();
    const c = await seed(env, '20.7', 'it says the site is not configured', at(61));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel' WHERE thread = ?").run(c);
    post(env, c, '20.7', at(61), 'U2');
    assert.equal((await rethread(env, c)).via, 'burst');
    post(env, b, '20.8', at(70), 'U3');
    // The split took the root out; the inbox's reply for the group goes to the burst root's
    // platform thread, the latest of the group now, before the split takes that one along.
    env.DB.prepare = between(env.DB, /SET logical_thread = \?, rethreaded_at = \?/, async () => {
      assert.equal((await target(env, a)).thread, c);
      await routeReply(env, a, await target(env, a));
    });
    assert.deepEqual(await dethread(env, b), { result: 'split', group: a, split: [b] });
    assert.deepEqual(row(env, c), { logical_thread: a, logical_via: 'burst', logical_p: 1 });
    assert.equal(await fileOf(env, '20.7'), a);
    assert.equal((await target(env, a)).thread, c);
  });

  it('keeps a forced re-threading from moving a root the inbox replied in meanwhile', async () => {
    const { env, a, b } = await folded();
    // A reply of its own: re-threaded now, it is a topic of its own.
    post(env, b, '20.6', at(70), 'U3');
    // While Clef is asked, the inbox replies for the group in its platform thread.
    env.DB.prepare = between(env.DB, /RETURNING logical_thread/, async () => {
      await routeReply(env, a, await target(env, a));
    });
    assert.equal((await rethread(env, b, { force: true })).result, 'unchanged');
    assert.deepEqual(row(env, b), { logical_thread: a, logical_via: 'clef', logical_p: 0.995 });
  });

  it('keeps a forced re-threading from undoing a split made meanwhile', async () => {
    const { env, a, b } = await folded();
    // While Clef is asked, somebody answers the root in its platform thread, which splits it.
    env.DB.prepare = between(env.DB, /RETURNING logical_thread/, async () => {
      post(env, b, '20.6', at(70), 'U3');
      assert.equal((await dethread(env, b)).result, 'split');
    });
    assert.equal((await rethread(env, b, { force: true })).result, 'unchanged');
    assert.deepEqual(row(env, b), { logical_thread: null, logical_via: SPLIT, logical_p: null });
    assert.notEqual((await target(env, a)).thread, b);
  });

  /** `db.prepare`, running `step` once, just after the first statement whose SQL matches `sql`. */
  const after = (db, sql, step) => {
    const { prepare } = db;
    let pending = true;
    return (text) => {
      const stmt = prepare(text);
      if (!sql.test(text)) {
        return stmt;
      }
      const hook = (bound) => ({
        ...bound,
        bind: (...args) => hook(bound.bind(...args)),
        async [text.includes('RETURNING') ? 'first' : 'run']() {
          const res = await (text.includes('RETURNING') ? bound.first() : bound.run());
          if (pending) {
            pending = false;
            await step();
          }
          return res;
        },
      });
      return hook(stmt);
    };
  };

  /** A root of its author's right after the folded one, a burst of it (docs/models/Split.tla). */
  async function burst(env) {
    const c = await seed(env, '20.7', 'it says the site is not configured', at(61));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel' WHERE thread = ?").run(c);
    post(env, c, '20.7', at(61), 'U2');
    assert.equal((await rethread(env, c)).via, 'burst');
    return c;
  }

  it('keeps a forced re-threading\'s later writes from undoing a split made meanwhile', async () => {
    const { env, a, b } = await folded();
    const c = await burst(env);
    // Its decision is written; then somebody answers the root in its platform thread, which
    // splits it out with its burst, all before the re-threading's next step.
    env.DB.prepare = after(env.DB, /RETURNING logical_thread/, async () => {
      post(env, b, '20.8', at(70), 'U3');
      assert.deepEqual((await dethread(env, b)).split, [b, c]);
    });
    const r = await rethread(env, b, { force: true });
    assert.deepEqual(row(env, b), { logical_thread: null, logical_via: SPLIT, logical_p: null });
    assert.deepEqual(row(env, c), { logical_thread: b, logical_via: 'burst', logical_p: 1 });
    assert.equal((await target(env, a)).thread, a);
    assert.equal(await fileOf(env, '20.5'), undefined);
    assert.equal(await fileOf(env, '20.7'), b);
    assert.deepEqual(r, {
      result: 'unchanged', logical: null, reason: 'split meanwhile', group: a, split: [b, c],
    });
  });

  it('keeps the burst of a split made meanwhile with it when a re-threading dies after', async () => {
    const { env, a, b } = await folded();
    const c = await burst(env);
    env.DB.prepare = after(env.DB, /RETURNING logical_thread/, async () => {
      post(env, b, '20.8', at(70), 'U3');
      assert.deepEqual((await dethread(env, b)).split, [b, c]);
    });
    // D1 is overloaded once the burst root is looked at: the job dies, and its retry finds the
    // root split (and finished), which it leaves.
    const { prepare } = env.DB;
    env.DB.prepare = (text) => (/WHERE logical_thread IN \(SELECT value FROM json_each/.test(text) ? {
      bind: () => ({ all: async () => { throw new Error('D1 DB is overloaded'); } }),
    } : prepare(text));
    await assert.rejects(rethread(env, b, { force: true }), /overloaded/);
    env.DB.prepare = prepare;
    assert.equal((await rethread(env, b, { force: true })).reason, 'split');
    assert.deepEqual(row(env, c), { logical_thread: b, logical_via: 'burst', logical_p: 1 });
    assert.equal((await target(env, a)).thread, a);
  });

  it('finishes again a split made while a re-threading moved the roots that go with it', async () => {
    const { env, a, b } = await folded();
    const c = await burst(env);
    // The root was a topic of its own, the next one its burst, when a forced re-threading folds
    // it (and so its burst) into the conversation before it. The burst root is moved, and its
    // split comes before its file is written.
    env.DB.sqlite.prepare(`UPDATE threads SET logical_thread = NULL, logical_via = NULL,
      logical_p = NULL WHERE thread = ?`).run(b);
    env.DB.sqlite.prepare('UPDATE threads SET logical_thread = ? WHERE thread = ?').run(b, c);
    env.DB.prepare = after(env.DB, /^UPDATE threads SET logical_thread = \? WHERE thread = \?/, async () => {
      assert.equal(row(env, c).logical_thread, a);
      post(env, b, '20.8', at(70), 'U3');
      assert.deepEqual((await dethread(env, b)).split, [b, c]);
    });
    const r = await rethread(env, b, { force: true });
    assert.deepEqual(row(env, b), { logical_thread: null, logical_via: SPLIT, logical_p: null });
    assert.deepEqual(row(env, c), { logical_thread: b, logical_via: 'burst', logical_p: 1 });
    assert.equal(await fileOf(env, '20.5'), undefined);
    assert.equal(await fileOf(env, '20.7'), b);
    assert.equal(r.reason, 'split meanwhile');
  });

  it('leaves a burst member and alerts in their group', async () => {
    const { env, a, b } = await folded();
    env.DB.sqlite.prepare("UPDATE threads SET logical_via = 'burst' WHERE thread = ?").run(b);
    // Its author adding to it answers nothing (see 'bursts answered apart').
    post(env, b, '20.6', at(70), 'U2');
    assert.deepEqual(await dethread(env, b), { result: 'unchanged' });
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'alert', logical_via = 'vector'").run();
    assert.deepEqual(await dethread(env, b), { result: 'unchanged' });
    assert.equal(row(env, b).logical_thread, a);
  });

  it('only undoes the fold it saw', async () => {
    const { env, a, b } = await folded();
    post(env, b, '20.6', at(70), 'U3');
    // Re-threading decided otherwise between the read and the write.
    const real = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql) => {
      if (/SET logical_thread = NULL/.test(sql)) {
        env.DB.sqlite.prepare('UPDATE threads SET logical_thread = ? WHERE thread = ?').run('slack:E1:C1:other', b);
      }
      return real(sql);
    };
    assert.deepEqual(await dethread(env, b), { result: 'unchanged' });
    assert.equal(row(env, b).logical_thread, 'slack:E1:C1:other');
    assert.notEqual(row(env, b).logical_thread, a);
  });

  it('is not pulled into a burst by the root before it', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes() };
    const a = await seed(env, '22.0', 'Hi', at(0));
    const b = await seed(env, '22.1', 'the other site does not roll out', at(1));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
    post(env, a, '22.0', at(0), 'U2');
    post(env, b, '22.1', at(1), 'U2');
    env.DB.sqlite.prepare('UPDATE threads SET logical_via = ?, rethreaded_at = ? WHERE thread = ?').run(SPLIT, at(2), b);
    await rethread(env, a, { force: true });
    assert.deepEqual(row(env, b), { logical_thread: null, logical_via: SPLIT, logical_p: null });
  });
});

describe('conversations held in threads', () => {
  const post = (env, k, id, at, user) => env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant,
    channel_id, id, thread, at, author_key, counted) VALUES ('slack', 'E1', 'C1', ?, ?, ?, ?, 1)`)
    .run(id, k, at, `slack:E1:${user}`);
  const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();
  const channel = (env) => env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
  const row = (env, k) => env.DB.rows('SELECT logical_thread, logical_via FROM threads WHERE thread = ?', k)[0];

  it('needs Clef all but certain to fold a root into a conversation answered in its thread', async () => {
    const cases = [[false, 0.96, true], [true, 0.96, false], [true, 0.995, true]];
    for (const [threaded, p, folds] of cases) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: p }) };
      // eslint-disable-next-line no-await-in-loop
      const a = await seed(env, '30.0', 'Rolling out the banner shows the dates in the wrong format', at(0));
      // eslint-disable-next-line no-await-in-loop
      const f = await seed(env, '30.1', 'Which locale?', at(20));
      // eslint-disable-next-line no-await-in-loop
      const b = await seed(env, '30.5', '@Grace I cannot roll out to the other site either', at(60));
      channel(env);
      post(env, a, '30.0', at(0), 'U1');
      if (threaded) {
        // The answer in the conversation's thread.
        post(env, a, '30.2', at(20), 'U3');
      } else {
        // The answer as a message of its own, folded into it.
        post(env, f, '30.1', at(20), 'U3');
        env.DB.sqlite.prepare("UPDATE threads SET logical_thread = ?, logical_via = 'clef' WHERE thread = ?").run(a, f);
      }
      post(env, b, '30.5', at(60), 'U2');
      // eslint-disable-next-line no-await-in-loop
      await rethread(env, a);
      // eslint-disable-next-line no-await-in-loop
      const r = await rethread(env, b);
      assert.equal(r.result, folds ? 'rethreaded' : 'new-topic', `threaded ${threaded}, p ${p}`);
      if (!folds) {
        assert.deepEqual([r.clef, r.threaded], [p, true]);
      }
    }
  });

  it('needs Clef all but certain in a channel that replies in threads, also for a conversation without replies', async () => {
    // Earlier roots, days before, each answered in its thread or not; then a question nobody
    // answered yet, and another one an hour later. Of the six roots before it, half answered is
    // a channel that replies in threads, a third is not; four roots say nothing yet.
    const cases = [[5, 0, 0.96, false], [3, 2, 0.96, false], [2, 3, 0.96, true], [3, 0, 0.96, true],
      [5, 0, 0.995, true]];
    for (const [answered, unanswered, p, folds] of cases) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: p }) };
      for (let i = 0; i < answered + unanswered; i += 1) {
        const when = at(-(10 + i) * 24 * 60);
        // eslint-disable-next-line no-await-in-loop
        const k = await seed(env, `34.${i}`, `unrelated topic number ${i} ${'x'.repeat(i)}`, when);
        post(env, k, `34.${i}`, when, 'U1');
        if (i < answered) {
          post(env, k, `34.${i}.1`, at(-(10 + i) * 24 * 60 + 5), 'U3');
        }
      }
      // eslint-disable-next-line no-await-in-loop
      const a = await seed(env, '35.0', 'Rolling out the banner shows the dates in the wrong format', at(0));
      // eslint-disable-next-line no-await-in-loop
      const b = await seed(env, '35.5', 'Is the sale sheet adding products to the exclusion list?', at(60));
      channel(env);
      post(env, a, '35.0', at(0), 'U1');
      post(env, b, '35.5', at(60), 'U1');
      // eslint-disable-next-line no-await-in-loop
      const r = await rethread(env, b);
      const label = `${answered} of ${answered + unanswered} answered, p ${p}`;
      assert.equal(r.result, folds ? 'rethreaded' : 'new-topic', label);
      if (folds) {
        assert.equal(row(env, b).logical_thread, a, label);
      } else {
        assert.deepEqual([r.clef, r.threaded], [p, true], label);
      }
    }
  });

  it('is no burst of a root that was answered in its thread already', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'new' }) };
    const a = await seed(env, '31.0', 'Can teams be excluded from the list?', at(0));
    const b = await seed(env, '31.1', 'Also, search does not find people by their handle', at(2));
    channel(env);
    post(env, a, '31.0', at(0), 'U1');
    post(env, a, '31.5', at(1), 'U3');
    post(env, b, '31.1', at(2), 'U1');
    assert.equal((await rethread(env, b)).result, 'new-topic');
    assert.equal(env.clefCalls.length, 1, 'Clef decides instead');
    // Nor does the root before it pull it in, decided again.
    await rethread(env, a, { force: true });
    assert.deepEqual(row(env, b), { logical_thread: null, logical_via: null });
  });

  it('still is a burst of one whose reply came after it', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes() };
    const a = await seed(env, '32.0', 'Hi team', at(0));
    const b = await seed(env, '32.1', 'preview is down for our site', at(1));
    channel(env);
    post(env, a, '32.0', at(0), 'U1');
    post(env, b, '32.1', at(1), 'U1');
    post(env, a, '32.5', at(5), 'U3');
    await rethread(env, a);
    assert.deepEqual(row(env, b), { logical_thread: a, logical_via: 'burst' });
  });

  it('leaves a root that announces a thread on its own, and out of a burst', async () => {
    for (const mark of [':thread:', '\u{1F9F5}']) {
      const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.999 }) };
      // eslint-disable-next-line no-await-in-loop
      const a = await seed(env, '33.0', `Feed - missing products ${mark}`, at(0));
      // eslint-disable-next-line no-await-in-loop
      const b = await seed(env, '33.1', `Feed - missing GTIN ${mark}`, at(2));
      channel(env);
      post(env, a, '33.0', at(0), 'U1');
      post(env, b, '33.1', at(2), 'U1');
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await rethread(env, b), {
        result: 'new-topic', via: null, p: null, reason: 'starts a thread',
      });
      // eslint-disable-next-line no-await-in-loop
      await rethread(env, a, { force: true });
      assert.deepEqual(row(env, b), { logical_thread: null, logical_via: null });
      assert.equal(env.clefCalls.length, 0);
    }
  });

  it('leaves each item of a numbered series on its own, and out of a burst', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.999 }) };
    const a = await seed(env, '34.0', 'Hello team, our questions for the tender follow', at(0));
    const b = await seed(env, '34.1', '**1/3 \\[must] Login areas**\nWhich architecture do you recommend?', at(0.1));
    const c = await seed(env, '34.2', '**2/3 \\[must] Forms**\nForms or our own toolkit?', at(0.2));
    const d = await seed(env, '34.3', '(3/3) Search: which engine do you recommend?', at(2.5));
    channel(env);
    [[a, '34.0', 0], [b, '34.1', 0.1], [c, '34.2', 0.2], [d, '34.3', 2.5]]
      .forEach(([k, id, m]) => post(env, k, id, at(m), 'U1'));
    // In any order: the roots before them do not pull them in either.
    for (const k of [d, c, b, a]) {
      // eslint-disable-next-line no-await-in-loop
      await rethread(env, k);
    }
    assert.deepEqual(await rethread(env, c, { force: true }), {
      result: 'new-topic', via: null, p: null, reason: 'numbers an item',
    });
    for (const k of [b, c, d]) {
      assert.deepEqual(row(env, k), { logical_thread: null, logical_via: null });
    }
    assert.equal(env.clefCalls.length, 0);
  });

  it('tells a series item from a date or a ratio', () => {
    for (const body of ['1/14 Login', '**2/14 \\[grey] Forms**', '(3/3) Search', '[1/2] x', '> 4/5: y']) {
      assert.equal(numbersItem(body), true, body);
    }
    for (const body of ['1/14/2027 outage', '3/40 pages fail', '50/50 chance', '24/7 support', '5/3 is when', 'see 1/2', '0/3 done', '1/1 ok', '2/3% of']) {
      assert.equal(numbersItem(body), false, body);
    }
  });
});

describe('bursts answered apart', () => {
  const post = (env, k, id, when, user) => env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant,
    channel_id, id, thread, at, author_key, counted) VALUES ('slack', 'E1', 'C1', ?, ?, ?, ?, 1)`)
    .run(id, k, when, `slack:E1:${user}`);
  const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();
  const row = (env, k) => env.DB.rows('SELECT logical_thread, logical_via FROM threads WHERE thread = ?', k)[0];

  /** Three roots by one person, a minute apart: a burst. Made-up texts. */
  async function burst(first = 'Can teams be excluded from the list?') {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes() };
    const a = await seed(env, '50.0', first, at(0));
    const b = await seed(env, '50.1', 'Also, search does not find people by their handle', at(1));
    const c = await seed(env, '50.2', 'and the box is too small', at(2));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
    [[a, '50.0', 0], [b, '50.1', 1], [c, '50.2', 2]].forEach(([k, id, m]) => post(env, k, id, at(m), 'U1'));
    for (const k of [a, b, c]) {
      // eslint-disable-next-line no-await-in-loop
      await rethread(env, k);
    }
    assert.deepEqual([row(env, b), row(env, c)], [
      { logical_thread: a, logical_via: 'burst' }, { logical_thread: a, logical_via: 'burst' }]);
    return {
      env, a, b, c,
    };
  }

  it('splits a member out once somebody else answered it and the root before it, each in its thread', async () => {
    const {
      env, a, b, c,
    } = await burst();
    post(env, b, '50.5', at(5), 'U3');
    assert.deepEqual(await dethread(env, b), { result: 'unchanged' }, 'the root before it is unanswered');
    post(env, a, '50.6', at(6), 'U1');
    assert.deepEqual(await dethread(env, a), { result: 'unchanged' }, 'its author adding answers nothing');
    // The reply to the root before it shows it, and the burst after the member goes along.
    post(env, a, '50.7', at(7), 'U3');
    assert.deepEqual(await dethread(env, a), { result: 'split', group: a, split: [b, c] });
    assert.deepEqual(row(env, b), { logical_thread: null, logical_via: SPLIT });
    assert.deepEqual(row(env, c), { logical_thread: b, logical_via: 'burst' });
    // For good.
    await rethread(env, a, { force: true });
    assert.deepEqual(row(env, b), { logical_thread: null, logical_via: SPLIT });
  });

  it('keeps a greeting\'s and a ping\'s together', async () => {
    const { env, a, b } = await burst('Hi team');
    post(env, a, '50.5', at(5), 'U3');
    post(env, b, '50.6', at(6), 'U3');
    assert.deepEqual(await dethread(env, b), { result: 'unchanged' });
    assert.deepEqual(await dethread(env, a), { result: 'unchanged' });
    assert.deepEqual(row(env, b), { logical_thread: a, logical_via: 'burst' });
  });

  it('does not fold them again when they are decided later, as on a replay', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes() };
    const a = await seed(env, '51.0', 'Can teams be excluded from the list?', at(0));
    const b = await seed(env, '51.1', 'Also, search does not find people by their handle', at(1));
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
    post(env, a, '51.0', at(0), 'U1');
    post(env, b, '51.1', at(1), 'U1');
    post(env, a, '51.5', at(5), 'U3');
    post(env, b, '51.6', at(6), 'U4');
    await rethread(env, a);
    assert.deepEqual(row(env, b), { logical_thread: null, logical_via: null });
    assert.equal((await rethread(env, b)).reason, 'has replies of its own');
    assert.deepEqual(row(env, b), { logical_thread: null, logical_via: null });
  });
});

/**
 * A reply that landed top-level: somebody answers in the channel's box instead of the thread's,
 * @-mentioning whoever they answer, seconds later. Made-up names and texts only.
 */
describe('a reply posted top-level', () => {
  const post = (env, k, id, when, user, author) => env.DB.sqlite.prepare(`INSERT INTO messages (source,
    tenant, channel_id, id, thread, at, author, author_key, counted)
    VALUES ('slack', 'E1', 'C1', ?, ?, ?, ?, ?, 1)`).run(id, k, when, author, `slack:E1:${user}`);
  const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();
  const row = (env, k) => env.DB.rows(`SELECT logical_thread, logical_via, logical_p FROM threads
    WHERE thread = ?`, k)[0];

  /** Five roots of earlier days, each answered in its thread: a channel that replies in threads. */
  async function habit(env) {
    for (let i = 0; i < 5; i += 1) {
      const when = at(-(10 + i) * 24 * 60);
      // eslint-disable-next-line no-await-in-loop
      const k = await seed(env, `40.${i}`, `unrelated topic number ${i} ${'x'.repeat(i)}`, when, 'Ivy Chen');
      post(env, k, `40.${i}`, when, 'U9', 'Ivy Chen');
      post(env, k, `40.${i}.1`, at(-(10 + i) * 24 * 60 + 5), 'U3', 'Ada Lovelace');
    }
  }

  /**
   * A customer's question, and a colleague's answer to her as a root of its own, `gap` minutes
   * later, in a channel that replies in threads.
   */
  async function pair({
    gap = 0.6,
    clefP = 0.9,
    body = '@Mina Okafor when that happens to me, I reconnect the account on the right',
  } = {}) {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP }) };
    await habit(env);
    const a = await seed(env, '41.0', 'our chatbot is gone and a colleague sees an error, can we get it back?', at(0), 'Mina Okafor');
    const b = await seed(env, '41.5', body, at(gap), 'Kit Alder');
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
    post(env, a, '41.0', at(0), 'U1', 'Mina Okafor');
    post(env, b, '41.5', at(gap), 'U2', 'Kit Alder');
    await rethread(env, a);
    return { env, a, b };
  }

  it('folds it into the conversation it answers, and keeps it there when it is answered itself', async () => {
    const { env, a, b } = await pair();
    assert.deepEqual(await rethread(env, b), { result: 'rethreaded', via: REPLY, p: 0.9 });
    assert.deepEqual(row(env, b), { logical_thread: a, logical_via: REPLY, logical_p: 0.9 });
    const file = parse(await (await env.CHANNELS.get('channels/acme/helix/slack-C1/41.5/41.5.md')).text());
    assert.equal(file.meta.logicalThread, a);
    // The conversation goes on in its platform thread: the asker answers there, and the group's
    // replies go there, so it is no conversation of its own.
    post(env, b, '41.6', at(1.5), 'U1', 'Mina Okafor');
    assert.deepEqual(await dethread(env, b), { result: 'unchanged' });
    assert.equal(row(env, b).logical_thread, a);
    assert.equal((await target(env, a)).thread, b);
  });

  it('folds it when it has replies of its own already', async () => {
    const { env, a, b } = await pair();
    post(env, b, '41.6', at(1.5), 'U1', 'Mina Okafor');
    assert.deepEqual(await rethread(env, b), { result: 'rethreaded', via: REPLY, p: 0.9 });
    assert.equal(row(env, b).logical_thread, a);
  });

  it('is no reply when the conversation was last active longer ago', async () => {
    const { env, b } = await pair({ gap: 30 });
    const r = await rethread(env, b);
    assert.deepEqual([r.result, r.clef, r.threaded], ['new-topic', 0.9, true]);
    assert.equal(row(env, b).logical_thread, null);
  });

  it('is no reply when it @-mentions nobody of the conversation', async () => {
    const { env, b } = await pair({ body: '@Ada Lovelace is the feed of our other site still being built?' });
    const r = await rethread(env, b);
    assert.deepEqual([r.result, r.clef, r.threaded], ['new-topic', 0.9, true]);
  });

  it('still needs Clef sure that it continues that conversation', async () => {
    const { env, b } = await pair({ clefP: 0.7 });
    const r = await rethread(env, b);
    assert.deepEqual([r.result, r.clef, r.threaded], ['new-topic', 0.7, undefined]);
  });

  it('only lowers the bar for the conversation it addresses', async () => {
    // Clef picks the conversation that was active last (c0), which the root addresses not.
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes({ clefChoice: 'c0', clefP: 0.9 }) };
    await habit(env);
    const a = await seed(env, '42.0', 'our chatbot is gone and a colleague sees an error, can we get it back?', at(0), 'Mina Okafor');
    const other = await seed(env, '42.2', 'the sitemap of the second locale is empty since this morning', at(0.2), 'Ada Lovelace');
    const b = await seed(env, '42.5', '@Mina Okafor when that happens to me, I reconnect the account on the right', at(0.6), 'Kit Alder');
    env.DB.sqlite.prepare("UPDATE threads SET kind = 'channel'").run();
    post(env, a, '42.0', at(0), 'U1', 'Mina Okafor');
    post(env, other, '42.2', at(0.2), 'U3', 'Ada Lovelace');
    post(env, b, '42.5', at(0.6), 'U2', 'Kit Alder');
    const r = await rethread(env, b);
    assert.deepEqual([r.result, r.clef, r.threaded], ['new-topic', 0.9, true]);
  });
});

describe('addresses', () => {
  it('finds the @-mention of a person by their name or its first word', () => {
    const found = (body, names) => addresses(body, names);
    assert.equal(found('@Mina Okafor any news on this?', ['Mina Okafor']), true);
    assert.equal(found('hi @mina, any news on this?', ['Mina Okafor']), true);
    assert.equal(found('@Okafor, Mina - any news?', ['Okafor, Mina']), true);
    assert.equal(found('@Zoe did you see this?', ['Zo\u00eb Brandt']), true);
    assert.equal(found('cc @Kit Alder @Mina Okafor', ['Ada Lovelace', 'Mina Okafor']), true);
    // Not another name that starts the same, a name without the @, or somebody else.
    assert.equal(found('@minarik any news?', ['Mina Okafor']), false);
    assert.equal(found('Mina Okafor said it works now', ['Mina Okafor']), false);
    assert.equal(found('@Ada can you look at this?', ['Mina Okafor']), false);
    assert.equal(found('@Mina Okafor any news?', []), false);
  });
});

describe('ago', () => {
  it('says minutes, hours or days', () => {
    assert.deepEqual([ago(60000), ago(25 * 60000), ago(3 * 3600000), ago(5 * DAY)], [
      '1 minute', '25 minutes', '3 hours', '5 days',
    ]);
  });
});

describe('bursts and bots', () => {
  it('never treats a bot posting different alerts as a burst', async () => {
    const env = { DB: d1(), CHANNELS: fakeBucket(), ...fakes() };
    const at0 = new Date(T0).toISOString();
    const at1 = new Date(T0 + 60000).toISOString();
    const a = await seed(env, '6.0', alert(422, 'a4e16b8edcc84c7a', at0), at0);
    const b = await seed(env, '6.1', 'Disk full on build-7', at1);
    for (const [k, at, id] of [[a, at0, '6.0'], [b, at1, '6.1']]) {
      env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key, counted)
        VALUES ('slack', 'E1', 'C1', ?, ?, ?, 'slack:E1:B1', 0)`).run(id, k, at);
    }
    await rethread(env, a);
    await rethread(env, b);
    assert.deepEqual(env.DB.rows('SELECT logical_via FROM threads ORDER BY root_at').map((r) => r.logical_via), [null, null]);
  });
});

describe('fold', () => {
  it('shows a group as one entry with the latest activity and the most pressing attention', () => {
    const t = (thread, at, extra = {}) => ({
      thread,
      root_at: at,
      last_at: at,
      any_at: at,
      messages: 1,
      attention: null,
      participants: [],
      ...extra,
    });
    const [g, solo] = fold([
      t('a', '2026-10-20T10:00:00Z', { title: 'first', attention: 'me', last_text: 'older' }),
      t('b', '2026-10-21T10:00:00Z', {
        logical_thread: 'a', attention: 'adobe', label: { next_actor: 'us' }, last_text: 'newer',
      }),
      t('c', '2026-10-19T10:00:00Z', { title: 'other' }),
    ]);
    assert.deepEqual([g.thread, g.title, g.last_at, g.messages, g.attention, g.label.next_actor], [
      'a', 'first', '2026-10-21T10:00:00Z', 2, 'adobe', 'us',
    ]);
    assert.equal(g.last_text, 'newer'); // the latest member's
    assert.deepEqual(g.members.map((m) => m.thread), ['a', 'b']);
    assert.equal(solo.thread, 'c');
  });

  it('shows the next member for a first thread whose messages are all deleted', () => {
    // The first thread's root was deleted after the next one folded into it: no activity, no
    // title, no link, no label.
    const [g] = fold([
      {
        thread: 'a',
        root_at: '2026-10-20T10:00:00Z',
        last_at: null,
        any_at: null,
        messages: 0,
        title: null,
        permalink: null,
        label: null,
        participants: [],
      },
      {
        thread: 'b',
        logical_thread: 'a',
        root_at: '2026-10-20T10:00:36Z',
        last_at: '2026-10-20T10:00:36Z',
        any_at: '2026-10-20T10:00:36Z',
        messages: 1,
        title: 'Report attached',
        permalink: 'https://example.com/b',
        label: { next_actor: 'us', label_kind: 'request' },
        last_text: 'the report',
        participants: [],
      },
    ]);
    assert.deepEqual([g.thread, g.title, g.permalink, g.label.label_kind, g.last_text], [
      'a', 'Report attached', 'https://example.com/b', 'request', 'the report',
    ]);
  });

  it('shows a member\'s title for a first thread that says nothing of its own', () => {
    // A mention and a caret, and the answer to it as a root of its own, folded into it: the first
    // thread has no title (src/label.js titleThread), and its first words say nothing.
    const t = (thread, at, extra = {}) => ({
      thread, root_at: at, last_at: at, any_at: at, messages: 1, participants: [], ...extra,
    });
    const ping = t('a', '2026-10-20T10:00:00Z', { title: '@Bo Berg ^', label: { next_actor: 'customer', title: null } });
    const answer = t('b', '2026-10-20T10:00:25Z', {
      logical_thread: 'a',
      title: 'Launch checklist notes after call',
      label: { next_actor: 'nobody', title: 'Launch checklist notes after call' },
    });
    const [g] = fold([ping, answer]);
    assert.deepEqual([g.thread, g.title], ['a', 'Launch checklist notes after call']);
    // First words that say something are the group's title, as before; so is its own title.
    const [asked] = fold([{ ...ping, title: '@Bo Berg is the purge done?' }, answer]);
    assert.equal(asked.title, '@Bo Berg is the purge done?');
    const titled = { ...ping, title: 'Purge status', label: { title: 'Purge status' } };
    assert.equal(fold([titled, answer])[0].title, 'Purge status');
    // Without a member's title, the first words stay.
    assert.equal(fold([ping, { ...answer, label: { next_actor: 'nobody' } }])[0].title, '@Bo Berg ^');
  });
});
