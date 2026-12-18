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
 * A dry run of the balance engine (src/topicbalance.js `planBalance`) on a made-up tree: areas,
 * topics, threads, customers and vectors are all placeholders, nothing is read from D1. It prints
 * each level's count, target, pressure and evenness before and after, and each proposal.
 *
 *   node scripts/topic-balance-dryrun.mjs [--json]
 *
 * The tree (`syntheticTree`, which test/topicbalance.test.js checks too): 14 areas of the map's
 * 3,540 threads. `alpha` holds a quarter of them in two kinds of thread; `beta` and `gamma` are
 * small and about one thing; `delta` has one topic and three kinds of thread none holds; `kappa`
 * has 20 topics, six of them tiny and alike in pairs; nine areas of 180 threads about one thing
 * each fill the rest.
 */

import { random } from '../src/topicmap.js';
import { planBalance } from '../src/topicbalance.js';

const DIM = 128;
const NOW = new Date('2026-12-14T12:00:00.000Z');
const LAST = '2026-12-10T00:00:00.000Z';

/** A unit vector of `axes` (`[[axis, weight]]`) with noise from `rnd`. */
function vec(axes, rnd, noise = 0.3) {
  const v = new Float32Array(DIM);
  for (let d = 0; d < 32; d += 1) {
    v[d] = (rnd() - 0.5) * noise;
  }
  for (const [axis, w] of axes) {
    v[axis] += w;
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / n);
}

/**
 * The made-up tree: `{ threads, mean, members, rows, now }`, as planBalance reads them. Each group
 * `[n, axes, topic?]` of an area is `n` threads near `axes`, in the area and in `topic` if given.
 */
export function syntheticTree(seed = 5) {
  const rnd = random(seed);
  const spec = [
    ['alpha', [
      ...[0, 1, 2, 3].map((i) => [112, [[40, 1], [60 + i, 0.5]], `alpha/a${i}`]),
      ...[0, 1, 2, 3].map((i) => [112, [[41, 1], [64 + i, 0.5]], `alpha/b${i}`]),
    ]],
    ['beta', [[60, [[42, 1]]]]],
    ['gamma', [[60, [[42, 1], [43, 0.2]]]]],
    ['delta', [[100, [[44, 1]], 'delta/one'], [130, [[45, 1]]], [130, [[46, 1]]], [140, [[47, 1]]]]],
    ['kappa', [
      ...Array.from({ length: 14 }, (_, i) => [25, [[48, 1], [70 + i, 0.8]], `kappa/t${i}`]),
      ...Array.from({ length: 6 }, (_, i) => [8, [[48, 1], [90 + Math.floor(i / 2), 0.8]],
        `kappa/s${i}`]),
      [0, []],
    ]],
    ...Array.from({ length: 9 }, (_, i) => [`filler${i}`, [[180, [[100 + i, 1]]]]]),
  ];
  const threads = new Map();
  const members = new Map();
  const rows = [];
  const put = (path, key) => members.set(path, (members.get(path) || new Set()).add(key));
  let next = 0;
  for (const [area, groups] of spec) {
    rows.push({
      id: area, parent: null, depth: 1, status: 'confirmed', enabled: 1,
    });
    for (const [n, axes, topic] of groups) {
      if (topic && !rows.some((r) => r.id === topic)) {
        rows.push({
          id: topic, parent: area, depth: 2, status: 'confirmed', enabled: 1,
        });
      }
      for (let i = 0; i < n; i += 1) {
        const key = `thread-${next}`;
        next += 1;
        threads.set(key, {
          org: `org-${next % 9}`, team: 'team-a', area, last: LAST, vector: vec(axes, rnd),
        });
        put(area, key);
        if (topic) {
          put(topic, key);
        }
      }
    }
  }
  const mean = new Float32Array(DIM);
  for (const t of threads.values()) {
    for (let d = 0; d < DIM; d += 1) {
      mean[d] += t.vector[d] / threads.size;
    }
  }
  return {
    threads, mean, members, rows, now: NOW,
  };
}

const fmt = (e) => `n ${e.n}, cv ${e.cv}, gini ${e.gini}, cost ${e.cost}`;

/** The dry run, as text: each level with a proposal or off twelve, then the proposals. */
export function dryRun(tree = syntheticTree()) {
  const { levels, proposals } = planBalance(tree);
  const lines = ['Levels (parent, items, target threads per item, pressure; evenness before → after):'];
  for (const l of levels) {
    lines.push(`  ${l.level || '(the areas)'}: ${l.n} items, target ${l.target}, pressure`
      + ` ${l.pressure}; ${fmt(l.before)} → ${fmt(l.after)}`);
  }
  lines.push('', 'Proposals:');
  for (const p of proposals) {
    const what = p.kind === 'merge' ? `${p.from.join(' + ')} into ${p.into}`
      : `${p.path} into ${p.parts.length} parts (${p.parts.map((x) => x.keys.length).join(', ')})`;
    lines.push(`  ${p.kind} ${what}: ${p.threads} threads, score ${p.score}, why ${p.why.join(', ')};`
      + ` level ${p.level || '(the areas)'} ${fmt(p.before)} → ${fmt(p.after)}`);
  }
  return { text: lines.join('\n'), levels, proposals };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const got = dryRun();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({
      levels: got.levels,
      proposals: got.proposals.map(({ parts, ...p }) => ({
        ...p, ...(parts ? { parts: parts.map((x) => x.keys.length) } : {}),
      })),
    }, null, 2));
  } else {
    console.log(got.text);
  }
}
