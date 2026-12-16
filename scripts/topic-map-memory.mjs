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

/**
 * How much memory a topic map's build holds (src/topicmap.js buildTopicMap), on a made-up inbox
 * of production's size: `threads` channel threads (5,000 by default; 4,500 on production, Dec
 * 2026) of 768-dimension vectors, which the fake CONTENT answers as JSON, as the binding does,
 * about three posters each, four facts and a technology or two, in a dozen areas. Nothing here is
 * real. Run with the garbage collector exposed, so each step's memory is what it keeps:
 *
 *   node --expose-gc scripts/topic-map-memory.mjs [threads]
 *
 * Prints, per step of the build and the reconcile after it (as a Rebuild's job runs them), the
 * heap and the array buffers held (MB), the most of both the build reached between two steps
 * (`peak`, sampled at its reads: garbage too), and the time it took. The heap the whole needs is
 * the least `--max-old-space-size` it passes with; the buffers come on top.
 */

import { performance } from 'node:perf_hooks';
import { d1 } from '../test/d1.js';
import { buildTopicMap, random } from '../src/topicmap.js';
import { reconcileMap } from '../src/topicdrafts.js';
import { threadVectorId } from '../src/vectors.js';

const DIM = 768;
const AREAS = ['cdn', 'seo', 'publishing', 'performance', 'authoring', 'urls', 'auth', 'errors',
  'project', 'frontend', 'cache', 'forms'];

/** A made-up inbox of `n` threads, and an env to build its map from. */
export async function syntheticInbox(n = 5000) {
  const DB = d1({ teams: [{ slug: 'edge', name: 'Edge' }, { slug: 'platform', name: 'Platform' }] });
  const db = DB.sqlite;
  const rnd = random(11);
  const at = '2026-12-01T00:00:00.000Z';
  db.exec('BEGIN');
  const org = db.prepare('INSERT INTO orgs (slug, name, type, updated_at) VALUES (?, ?, ?, ?)');
  for (let o = 0; o < 60; o += 1) {
    org.run(`org${o}`, `Org ${o}`, 'customer', at);
  }
  const person = db.prepare(`INSERT OR IGNORE INTO people (id, email, name, staff)
    VALUES (?, ?, ?, 1)`);
  // Production's people's ids run to some 1,900, which a thread's posters are keyed by.
  for (let p = 1; p <= 1900; p += 1) {
    person.run(p, `p${p}@staff.example`, `Person ${p}`);
  }
  const ident = db.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, fetched_at)
    VALUES ('slack', 'E1', ?, 'person', ?, ?)`);
  for (let a = 0; a < 3000; a += 1) {
    ident.run(`U${a}`, `Someone ${a}`, at);
  }
  const thread = db.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org,
      team, kind, title, path, root_at, last_at, any_at, messages, embedded, updated_at)
    VALUES (?, 'slack', 'E1', ?, ?, ?, ?, 'channel', ?, 'p/', ?, ?, ?, ?, 'h', ?)`);
  const label = db.prepare(`INSERT INTO labels (thread, kind, labeled_through, model, labeled_at,
      topics, title) VALUES (?, 'question', ?, 'clef', ?, ?, ?)`);
  const msg = db.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, person,
      staff, counted, author_key, author_kind) VALUES ('slack', 'E1', ?, ?, ?, ?, ?, ?, 1, ?, ?)`);
  const fact = db.prepare(`INSERT OR IGNORE INTO facts (thread, source, field, value)
    VALUES (?, 'clairic', ?, ?)`);
  const tech = db.prepare('INSERT OR IGNORE INTO thread_tech (thread, tech, p, about) VALUES (?, ?, 0.9, 0.9)');
  const keys = [];
  for (let i = 0; i < n; i += 1) {
    const key = `slack:E1:C${i % 400}:${i}.0001`;
    keys.push(key);
    const area = AREAS[i % AREAS.length];
    thread.run(
      key,
      `C${i % 400}`,
      `${i}.0001`,
      `org${i % 60}`,
      i % 2 ? 'edge' : 'platform',
      `A made-up thread about ${area} number ${i}`,
      at,
      at,
      at,
      3 + (i % 5),
      at,
    );
    label.run(key, at, at, JSON.stringify({ [area]: 0.9 }), `About ${area} ${i}`);
    for (let m = 0; m < 3; m += 1) {
      const staff = m < 2;
      msg.run(
        `C${i % 400}`,
        `${i}.${m}`,
        key,
        at,
        staff ? 1 + Math.floor(rnd() * 1900) : null,
        staff ? 1 : 0,
        staff ? null : `slack:E1:U${Math.floor(rnd() * 3000)}`,
        'person',
      );
    }
    for (let f = 0; f < 4; f += 1) {
      fact.run(key, f % 2 ? 'doc' : 'url', `https://docs.example/${area}/${Math.floor(rnd() * 200)}`);
    }
    tech.run(key, `tech${i % 40}`);
  }
  db.exec('COMMIT');
  // Each thread's vector: its area's direction, one of eight subjects in it, and noise; made on
  // each read, so that the fake index holds none of them.
  const ids = new Map(await Promise.all(keys.map(async (k, i) => [await threadVectorId(k), i])));
  const vectorOf = (i) => {
    const r = random(i + 1);
    const a = i % AREAS.length;
    const sub = Math.floor(i / AREAS.length) % 8;
    return Array.from({ length: DIM }, (_, d) => (d % AREAS.length === a ? 1 : 0)
      + (d % 61 === sub ? 0.6 : 0) + (r() - 0.5) * 0.4);
  };
  const env = {
    DB,
    STAFF_DOMAINS: 'staff.example',
    CONTENT: {
      // As the binding answers: JSON, parsed.
      getByIds: async (list) => JSON.parse(JSON.stringify(list.filter((id) => ids.has(id))
        .map((id) => ({ id, values: vectorOf(ids.get(id)) })))),
    },
    AI: { run: async () => ({ response: '' }) },
  };
  return { env, keys };
}

const MB = 1024 * 1024;
const round = (x) => Math.round(x * 10) / 10;

/** The build of the map of `env`, with each step's memory (`--expose-gc` to see what it keeps). */
export async function measure(env) {
  const steps = [];
  const gc = globalThis.gc || (() => {});
  let peak = 0;
  const sample = () => {
    const m = process.memoryUsage();
    peak = Math.max(peak, m.heapUsed + m.arrayBuffers);
  };
  // Sampled as often as the build gives the event loop a turn (its reads), and at every step.
  const timer = setInterval(sample, 5);
  gc();
  const base = process.memoryUsage();
  let last = performance.now();
  const memory = (step) => {
    sample();
    const before = peak;
    gc();
    const m = process.memoryUsage();
    steps.push({
      step,
      heap: round((m.heapUsed - base.heapUsed) / MB),
      buffers: round((m.arrayBuffers - base.arrayBuffers) / MB),
      peak: round((before - base.heapUsed - base.arrayBuffers) / MB),
      ms: Math.round(performance.now() - last),
    });
    peak = 0;
    last = performance.now();
  };
  const built = await buildTopicMap(env, { memory });
  // The job reconciles it in the same invocation (src/topicrebuild.js), its parts at hand.
  if (!built.error) {
    await reconcileMap(env, built);
    memory('reconciled');
  }
  clearInterval(timer);
  return { built, steps };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const n = Number(process.argv[2]) || 5000;
  const { env } = await syntheticInbox(n);
  const { built, steps } = await measure(env);
  console.log(`${built.threads} threads, ${built.k} topics${built.error ? `, ${built.error}` : ''}`);
  console.table(steps);
}
