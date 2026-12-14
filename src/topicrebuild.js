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
 * A Rebuild on the Topics page that proposes topics, as the weekly cron does (docs/ARCHITECTURE.md,
 * "Topic maps"; docs/STATE-MACHINES.md, "Topic rebuild"; docs/models/TopicRebuild.tla).
 *
 * A Rebuild proposes topics when the newest reconciled map is MIN_RECONCILE_GAP old: it is asked
 * (`askRebuild`, a row of `topic_rebuilds`, inserted only while no other is open and the gap holds)
 * and a queue job (`{ topicmap: id }`, src/normalizer.js) builds the map, reconciles and splits it
 * (`runRebuild`) in one invocation, under the queue's limits, not the request's, and while the
 * map's vectors are at hand: they are kept nowhere. The map takes its turn in one statement
 * (src/topicmap.js claimReconcile), so the job and the cron, or two jobs, reconcile one map. A
 * Rebuild inside the gap builds a map only, in the request, as before; it holds off no reconcile,
 * the cron's week counting from the newest reconciled map.
 */

import {
  afterBuilt, buildTopicMap, MIN_RECONCILE_GAP, STALE_DAYS,
} from './topicmap.js';
import { afterMap } from './topicsplit.js';
import { assignPending } from './trends.js';

/**
 * A Rebuild asked for is open this long at most: the queue's fifteen minutes of a job, and its
 * delivery. One open longer is let go as one whose job died, and another may be asked.
 */
export const ASK_MS = 20 * 60000;
const DAY_MS = 86400000;

const parse = (s) => {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
};

/**
 * What a Rebuild does now, and what the last reconcile came to, for the Topics page (no names but
 * who asked, no thread): `{ reconciles, next, cron, asked, last, failed }`. `reconciles`: a
 * Rebuild now proposes topics; `next`: from when one does; `cron`: when the cron's is due;
 * `asked`: the open one, `{ by, at, map }`; `last`: the newest reconciled map, `{ map, built_at,
 * at, state, report, written, pending }`, `state` reconciling (no report with its split yet, for
 * ASK_MS), done or unfinished; `failed`: the newest Rebuild since then that came to nothing.
 */
export async function rebuildState(env, now = new Date()) {
  const since = new Date(now.getTime() - ASK_MS).toISOString();
  const [last, asked, failed] = await Promise.all([
    env.DB.prepare(`SELECT m.id, m.built_at, m.reconciled_at, r.report,
        (SELECT COUNT(*) FROM topic_candidates c WHERE c.map = m.id AND c.state = 'written')
          AS written,
        (SELECT COUNT(*) FROM topic_candidates c WHERE c.map = m.id
          AND c.state IN ('new', 'named', 'checked', 'writing')) AS pending
      FROM topic_maps m LEFT JOIN topic_reconciles r ON r.map = m.id
      WHERE m.reconciled_at IS NOT NULL ORDER BY m.reconciled_at DESC, m.id DESC LIMIT 1`).first(),
    env.DB.prepare(`SELECT asked_by, asked_at, map FROM topic_rebuilds
      WHERE done_at IS NULL AND asked_at > ? ORDER BY id DESC LIMIT 1`).bind(since).first(),
    // One that failed, or was let go: its job died.
    env.DB.prepare(`SELECT asked_at, done_at, COALESCE(error, 'it did not finish') AS error
      FROM topic_rebuilds WHERE error IS NOT NULL OR (done_at IS NULL AND asked_at <= ?)
      ORDER BY id DESC LIMIT 1`).bind(since).first(),
  ]);
  const report = parse(last?.report);
  let state = 'done';
  if (!report?.split) {
    state = last && last.reconciled_at > since ? 'reconciling' : 'unfinished';
  }
  const next = last ? new Date(Date.parse(last.reconciled_at) + MIN_RECONCILE_GAP) : now;
  return {
    reconciles: !asked && next <= now,
    next: next.toISOString(),
    cron: last ? new Date(Date.parse(last.reconciled_at) + STALE_DAYS * DAY_MS).toISOString()
      : null,
    asked: asked ? { by: asked.asked_by, at: asked.asked_at, map: asked.map } : null,
    last: last ? {
      map: last.id,
      built_at: last.built_at,
      at: last.reconciled_at,
      state,
      report,
      written: Number(last.written),
      pending: Number(last.pending),
    } : null,
    failed: failed && (!last || failed.asked_at > last.reconciled_at)
      ? { at: failed.done_at || failed.asked_at, error: failed.error } : null,
  };
}

/**
 * A Rebuild that proposes topics, asked by `by`: its row of `topic_rebuilds`, inserted in one
 * statement only while no other is open (ASK_MS) and no map was reconciled in the last
 * MIN_RECONCILE_GAP. Its id, or null when it may not.
 */
export async function askRebuild(env, by, now = new Date()) {
  const row = await env.DB.prepare(`INSERT INTO topic_rebuilds (asked_by, asked_at)
      SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM topic_rebuilds
        WHERE done_at IS NULL AND asked_at > ?3)
      AND NOT EXISTS (SELECT 1 FROM topic_maps WHERE reconciled_at IS NOT NULL
        AND reconciled_at > ?4)
    RETURNING id`).bind(
    by,
    now.toISOString(),
    new Date(now.getTime() - ASK_MS).toISOString(),
    new Date(now.getTime() - MIN_RECONCILE_GAP).toISOString(),
  ).first();
  return row ? row.id : null;
}

/** Rebuild `id` ended, with what failed or null. */
const end = (env, id, error, now = new Date()) => env.DB.prepare(`UPDATE topic_rebuilds
    SET done_at = ?, error = ? WHERE id = ? AND done_at IS NULL`)
  .bind(now.toISOString(), error, id).run();

/** The Rebuild's job could not be queued: it is let go at once, as one that failed. */
export const unqueued = (env, id, e) => end(env, id, `not queued: ${e.message}`);

/**
 * Queue job `{ topicmap: id }`: Rebuild `id` built (by who asked), then reconciled and split when
 * it takes its turn (src/topicmap.js afterBuilt), in this invocation. A Rebuild ended or let go
 * (ASK_MS) is not built again; one whose job died half way is built again by the queue's next
 * delivery, while it is open: a map it built before took no turn (the next one's may) or holds it
 * (the next takes none in the gap). Logged with how long each step took. `{ rebuild, map?,
 * reconciled?, skipped?, error? }`.
 */
export async function runRebuild(env, id, now = new Date()) {
  const ask = await env.DB.prepare(`SELECT asked_by, asked_at, done_at FROM topic_rebuilds
    WHERE id = ?`).bind(id).first();
  if (!ask || ask.done_at || Date.parse(ask.asked_at) <= now.getTime() - ASK_MS) {
    return { rebuild: id, skipped: ask ? 'ended' : 'no such rebuild' };
  }
  const started = Date.now();
  const built = await buildTopicMap(env, { now, by: ask.asked_by });
  if (built.error) {
    await end(env, id, built.error);
    return { rebuild: id, error: built.error };
  }
  await env.DB.prepare('UPDATE topic_rebuilds SET map = ? WHERE id = ?').bind(built.id, id).run();
  const buildMs = Date.now() - started;
  const topics = await afterBuilt(env, built, afterMap, now);
  // Its threads have other topics now, as after any map (src/trends.js).
  await assignPending(env).catch(() => null);
  let error = topics.error || topics.skipped || null;
  if (topics.reconciled === false) {
    error = 'another map was reconciled meanwhile';
  }
  await end(env, id, error);
  console.log(JSON.stringify({
    route: 'topics',
    action: 'rebuild',
    rebuild: id,
    map: built.id,
    threads: built.threads,
    build_ms: buildMs,
    reconcile_ms: topics.ms ?? null,
    split_ms: topics.split?.ms ?? null,
    ms: Date.now() - started,
    ...(error ? { error } : {}),
  }));
  return { rebuild: id, map: built.id, ...(error ? { error } : { reconciled: true }) };
}
