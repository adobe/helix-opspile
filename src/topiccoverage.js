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
 * How much of each area its confirmed topics cover (docs/ARCHITECTURE.md, "Labels and facts",
 * "Coverage"): of an area's threads of the last COVERAGE_WEEKS weeks (`thread_areas`, by path, as
 * the split counts them), those Clef asked about its confirmed topics (their keys in
 * `labels.subtopics`), and of those, the ones it put in one at TOPIC_MIN or above.
 *
 * A thread is asked once it has an answer to every confirmed topic of its area, or a yes to one: a
 * thread asked about the old topics and not yet about one confirmed since (the backfill, under its
 * daily cap) is neither covered nor uncovered yet, so a backfill under way reads as threads to ask,
 * never as a gap. Counts only, never which thread: the Topics page shows them to every internal
 * user, and the cron ranks its candidates by them (`uncoveredOf`, `RANK`), so the areas least
 * covered get their drafts first within the same caps.
 */

import { CONFIRMED, TOPIC_ROWS } from './areas.js';
import { TOPIC_MIN } from './label.js';

/** The weeks an area's threads are counted over: the split's (src/topicsplit.js SPLIT_WEEKS). */
export const COVERAGE_WEEKS = 26;
/**
 * Asked threads an area needs for its own share to stand: fewer (topics confirmed, the backfill
 * just begun), and its share is that of every area with that many, as nothing says it is less.
 */
export const COVERAGE_MIN = 20;

const WEEK_MS = 7 * 86400000;

/**
 * SQL: the order the cron takes a map's candidates in, after the turns of those whose check or
 * write failed (src/topicdrafts.js): the most threads of its area left uncovered times its
 * customers (`topic_candidates.uncovered`, fixed by the batch that wrote the row), then its
 * customers, then its number. A row from before has none, and goes by its customers as it did.
 */
export const RANK = 'COALESCE(uncovered, 0) * customers DESC, customers DESC, cluster';

/**
 * The areas and their confirmed topics as the inbox counts them (src/areas.js TOPIC_ROWS, every
 * path once): `{ areas: [id], topics: Map(area → [id]) }`, the areas confirmed and on, and their
 * topics of the second level confirmed and on (a part is inside its topic, which counts it).
 */
async function confirmedTree(env) {
  const { results } = await env.DB.prepare(`SELECT id, parent, depth, status, enabled
    FROM (${TOPIC_ROWS}) WHERE depth <= 2 ORDER BY depth, id`).all();
  const on = (r) => Boolean(r.enabled) && (r.status || CONFIRMED) === CONFIRMED;
  const areas = (results || []).filter((r) => Number(r.depth || 1) === 1 && on(r)).map((r) => r.id);
  const topics = new Map(areas.map((a) => [a, []]));
  for (const r of results || []) {
    if (Number(r.depth) === 2 && on(r) && topics.has(r.parent)) {
      topics.get(r.parent).push(r.id);
    }
  }
  return { areas, topics };
}

/**
 * Each area's coverage at `now`, in one read by index (thread_areas by area, then each thread's
 * row and label by key): `{ [area]: { threads, asked, covered, topics } }`, `threads` its channel
 * threads of the last COVERAGE_WEEKS weeks, `asked` those Clef answered every confirmed topic of
 * it on (or put in one), `covered` those it put in one, `topics` how many it has. An area with no
 * confirmed topic has none asked. On production (December 2026, 17 areas, about 10,000 rows of
 * thread_areas) it reads some 84,000 rows in under 200 ms.
 */
export async function areaCoverage(env, now = new Date()) {
  const { areas, topics } = await confirmedTree(env);
  if (!areas.length) {
    return {};
  }
  const count = Object.fromEntries([...topics].map(([a, list]) => [a, list.length]));
  // A topic of the thread's area, of those confirmed: `|a/b|c/d|` holds each once.
  const ids = `|${[...topics.values()].flat().join('|')}|`;
  const mine = `substr(j.key, 1, length(a.area) + 1) = a.area || '/'
    AND instr(?4, '|' || j.key || '|') > 0`;
  const answers = 'json_each(CASE WHEN json_valid(l.subtopics) THEN l.subtopics END) j';
  const { results } = await env.DB.prepare(`SELECT x.area, COUNT(*) AS threads,
      SUM(x.yes > 0 OR (x.topics > 0 AND x.got = x.topics)) AS asked, SUM(x.yes > 0) AS covered
    FROM (SELECT a.area, COALESCE(json_extract(?2, '$."' || a.area || '"'), 0) AS topics,
        (SELECT COUNT(*) FROM ${answers} WHERE ${mine}) AS got,
        (SELECT COUNT(*) FROM ${answers} WHERE ${mine} AND j.value >= ?5) AS yes
      FROM thread_areas a JOIN threads t ON t.thread = a.thread
        LEFT JOIN labels l ON l.thread = a.thread
      WHERE a.area IN (SELECT value FROM json_each(?1)) AND t.kind = 'channel'
        AND t.last_at >= ?3) x
    GROUP BY x.area`)
    .bind(
      JSON.stringify(areas),
      JSON.stringify(count),
      new Date(now.getTime() - COVERAGE_WEEKS * WEEK_MS).toISOString(),
      ids,
      TOPIC_MIN,
    ).all();
  const by = new Map((results || []).map((r) => [r.area, r]));
  return Object.fromEntries(areas.map((a) => {
    const r = by.get(a);
    return [a, {
      threads: Number(r?.threads) || 0,
      asked: Number(r?.asked) || 0,
      covered: Number(r?.covered) || 0,
      topics: count[a] || 0,
    }];
  }));
}

/**
 * The share of area coverage `c` (areaCoverage's) covered: its own of its asked threads, that of
 * every area with COVERAGE_MIN asked (`overall`) where it has fewer and has topics, none where it
 * has no topic. Null for an area of no threads.
 */
export function shareOf(c, overall = 0) {
  if (!c || !c.threads) {
    return null;
  }
  if (!c.topics) {
    return 0;
  }
  return c.asked >= COVERAGE_MIN ? c.covered / c.asked : overall;
}

/**
 * How many threads of each area are left uncovered, `{ [area]: n }`: its threads times the share
 * not covered (shareOf), its asked threads standing for the rest, so a backfill under way neither
 * adds nor takes away. The cron's rank of a candidate (`uncoveredFor`).
 */
export function uncoveredOf(coverage) {
  const known = Object.values(coverage || {}).filter((c) => c.topics && c.asked >= COVERAGE_MIN);
  const asked = known.reduce((s, c) => s + c.asked, 0);
  const overall = asked ? known.reduce((s, c) => s + c.covered, 0) / asked : 0;
  return Object.fromEntries(Object.entries(coverage || {}).map(([a, c]) => [
    a, Math.round(c.threads * (1 - (shareOf(c, overall) ?? 1))),
  ]));
}

/**
 * The uncovered threads a candidate under path `path` would cover (`uncovered`: uncoveredOf's):
 * a new topic of an area, or a part of an area's split, its area's; a part of a topic's split
 * none, as its threads are its topic's already (it makes the tree finer, not wider). Null where
 * the coverage is not known (its read failed): no rank, rather than a made-up one.
 */
export function uncoveredFor(path, uncovered) {
  if (!uncovered || !path) {
    return null;
  }
  return String(path).includes('/') ? 0 : (uncovered[path] ?? 0);
}
