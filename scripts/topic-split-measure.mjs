#!/usr/bin/env node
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
 * Which areas, topics and technologies the weekly cron would split, and into how many parts
 * (src/topicsplit.js `planSplits`), measured on a D1 database and its CONTENT index through the
 * `cf` CLI, reading only: the threads of a topic map (its keys, customers and last messages),
 * Clef's answers by path (`thread_areas`) and its technologies (`thread_tech.about`), and the
 * threads' vectors (`cf vectorize get-by-ids`). It prints paths, technology ids and counts, never
 * a thread, a title, a customer or a message.
 *
 *   node scripts/topic-split-measure.mjs <database id> --vectors <CONTENT index> [--map <id>]
 *     [--profile <cf profile>] [--cache <dir>] [--seeds <n>] [--tech <n>]
 *
 * `--map`: the topic map whose threads are split (the newest cron map by default). `--cache`: a
 * directory the vectors are kept in between runs (make one with mktemp -d, and delete it after).
 * `--tech`: how many technologies with the most threads are tried (20).
 */

import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { threadVectorId } from '../src/vectors.js';
import {
  APART, MAX_PARTS, MIN_PART, planSplits, SAME, SPLIT_COHESION, SPLIT_SHARE,
  SPLIT_THREADS, SPLIT_WEEKS,
} from '../src/topicsplit.js';

const [db, ...rest] = process.argv.slice(2);
const opt = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : null);
if (!db || !opt('--vectors')) {
  console.error('usage: node scripts/topic-split-measure.mjs <database id> --vectors <index> [--map <id>] [--cache <dir>]');
  process.exit(2);
}
const profile = opt('--profile') ? ['--profile', opt('--profile')] : [];
const cache = opt('--cache');
const seeds = Number(opt('--seeds')) || undefined;
const techs = Number(opt('--tech')) || 20;
const run = promisify(execFile);

function all(sql, ...params) {
  if (!/^\s*(SELECT|WITH)\b/i.test(sql)) {
    throw new Error('read only');
  }
  const out = execFileSync('cf', [...profile, 'd1', 'query', db, '--body', JSON.stringify({ sql, params })], {
    encoding: 'utf8', maxBuffer: 1024 * 1024 * 512,
  });
  return JSON.parse(out)[0].results || [];
}
const cfJson = async (args) => JSON.parse((await run('cf', [...profile, ...args], {
  encoding: 'utf8', maxBuffer: 1024 * 1024 * 64,
})).stdout);

/** Runs `fn` on each of `items`, `n` at a time. */
async function pool(items, n, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => {
    while (queue.length) {
      // eslint-disable-next-line no-await-in-loop
      await fn(queue.shift());
    }
  }));
}

const cached = (name, make) => {
  const file = cache && join(cache, name);
  if (file && existsSync(file)) {
    return JSON.parse(readFileSync(file, 'utf8'));
  }
  return Promise.resolve(make()).then((v) => {
    if (file) {
      writeFileSync(file, JSON.stringify(v));
    }
    return v;
  });
};

const cronMaps = all(`SELECT id, built_at FROM topic_maps WHERE built_by = 'cron'
  ORDER BY built_at DESC, id DESC`);
const map = Number(opt('--map')) || cronMaps[0]?.id;
const prevMap = cronMaps.find((m) => m.id < map)?.id || null;
const areaRows = await cached('areas.json', () => all('SELECT thread, area FROM thread_areas'));
const techRows = await cached('tech.json', () => all(`SELECT thread, tech FROM thread_tech
  WHERE about IS NOT NULL`));
const techList = new Set(all(`SELECT DISTINCT tech FROM tech_stack WHERE enabled = 1
  AND kind IN ('Product', 'Feature')`).map((r) => r.tech));
const areaList = all('SELECT DISTINCT id FROM areas WHERE enabled = 1').map((r) => r.id);
const vectorFile = cache && join(cache, 'vectors.json');
const vectors = vectorFile && existsSync(vectorFile) ? JSON.parse(readFileSync(vectorFile, 'utf8')) : {};

/** Map `id`'s threads, their vectors fetched where the cache has none. */
async function load(id) {
  const rows = await cached(`threads-${id}.json`, () => all(`SELECT json_extract(t.value, '$.key') AS k,
      json_extract(t.value, '$.org') AS org, json_extract(t.value, '$.last') AS last
    FROM topic_maps m, json_each(m.map, '$.threads') t WHERE m.id = ?`, id));
  const missing = rows.filter((r) => !vectors[r.k]);
  if (missing.length) {
    const ids = await Promise.all(missing.map(async (r) => [await threadVectorId(r.k), r.k]));
    const keyOf = new Map(ids);
    const batches = [];
    for (let i = 0; i < ids.length; i += 20) {
      batches.push(ids.slice(i, i + 20).map(([v]) => v));
    }
    await pool(batches, 4, async (b) => {
      const got = await cfJson(['vectorize', 'get-by-ids', opt('--vectors'), '--body', JSON.stringify({ ids: b })]);
      for (const v of got || []) {
        vectors[keyOf.get(v.id)] = v.values;
      }
    });
    if (vectorFile) {
      writeFileSync(vectorFile, JSON.stringify(vectors));
    }
  }
  const threads = new Map(rows.map((r) => [r.k, {
    org: r.org, last: r.last, vector: vectors[r.k] || null,
  }]));
  const withVector = [...threads.values()].filter((t) => t.vector);
  const mean = new Float32Array(withVector[0].vector.length);
  for (const t of withVector) {
    for (let d = 0; d < mean.length; d += 1) {
      mean[d] += t.vector[d] / withVector.length;
    }
  }
  const members = new Map();
  const add = (path, k) => members.set(path, (members.get(path) || new Set()).add(k));
  for (const r of areaRows) {
    if (threads.has(r.thread)) {
      add(r.area, r.thread);
    }
  }
  const techCount = new Map();
  for (const r of techRows) {
    if (threads.has(r.thread) && techList.has(r.tech)) {
      add(`tech:${r.tech}`, r.thread);
      techCount.set(r.tech, (techCount.get(r.tech) || 0) + 1);
    }
  }
  const topTech = [...techCount].sort((a, b) => b[1] - a[1]).slice(0, techs).map(([t]) => t);
  const paths = [
    ...areaList.map((path) => ({ path, kind: 'topic', parent: null })),
    ...topTech.map((t) => ({ path: `tech:${t}`, kind: 'tech', parent: null })),
  ];
  const { built_at: at } = all('SELECT built_at FROM topic_maps WHERE id = ?', id)[0];
  return {
    id, threads, mean, members, paths, now: new Date(at),
  };
}

const recentOf = (m, path) => [...(m.members.get(path) || [])]
  .filter((k) => m.threads.get(k)?.vector
  && Date.parse(m.threads.get(k).last) >= m.now.getTime() - SPLIT_WEEKS * 7 * 86400000).length;
const before = prevMap ? await load(prevMap) : null;
const t0 = Date.now();
const previousPlans = before ? planSplits({ ...before, seeds }) : [];
const ms = Date.now() - t0;
const m = await load(map);
const plans = planSplits({
  ...m,
  seeds,
  previous: new Map(previousPlans.map((p) => [p.path, p.parts.map((x) => x.keys)])),
  common: before ? new Set([...m.threads.keys()].filter((k) => before.threads.has(k))) : null,
});
console.log(JSON.stringify({
  map,
  previous: prevMap,
  threads: m.threads.size,
  recent: [...m.threads.values()].filter((t) => t.vector
    && Date.parse(t.last) >= m.now.getTime() - SPLIT_WEEKS * 7 * 86400000).length,
  thresholds: {
    SPLIT_SHARE, SPLIT_THREADS, SPLIT_COHESION, SAME, APART, MIN_PART, MAX_PARTS,
  },
  ms,
}));
const was = new Map(previousPlans.map((p) => [p.path, p]));
const planned = new Map(plans.map((p) => [p.path, p]));
for (const p of m.paths) {
  const got = planned.get(p.path);
  const prev = was.get(p.path);
  console.log(JSON.stringify(got ? {
    path: p.path,
    n: got.n,
    share: Math.round(got.share * 1000) / 1000,
    cohesion: Math.round(got.cohesion * 1000) / 1000,
    why: got.why,
    k: got.k,
    parts: got.parts.map((x) => `${x.keys.length}/${x.customers}${x.again ? ' again' : ''}`),
    tried: got.tried.map((x) => `${x.k}: ${x.agree} ${x.apart} ${x.outcome || 'ok'}`),
    before: prev ? prev.k : null,
  } : { path: p.path, n: recentOf(m, p.path), why: [] }));
}
