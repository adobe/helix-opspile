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
 * and a queue job (`{ topicmap: id }`, src/normalizer.js) builds the map and reconciles it
 * (`runRebuild`) in one invocation, under the queue's limits, not the request's, and while the
 * map's dissolved clusters are at hand: they are kept nowhere. Its split is a job of its own
 * (`{ topicsplit: map }`, `runSplit`), of the map read back. The map takes its turn in one
 * statement (src/topicmap.js claimReconcile), so the job and the cron, or two jobs, reconcile one
 * map; the cron's map is reconciled in its run and split by the same job (src/index.js). A
 * Rebuild inside the gap builds a map only, in the request, as before; it holds off no reconcile,
 * the cron's week counting from the newest reconciled map.
 */

import {
  afterBuilt, buildTopicMap, MIN_RECONCILE_GAP, STALE_DAYS,
} from './topicmap.js';
import { reconcileAfter } from './topicdrafts.js';
import { recordSplit, splitStored } from './topicsplit.js';
import { balanceMap, leanOf } from './topicbalance.js';

/**
 * A Rebuild asked for is open this long at most: the queue's fifteen minutes of a job, and its
 * delivery. One open longer is let go as one whose job died, and another may be asked.
 */
export const ASK_MS = 20 * 60000;

/**
 * A turn (`topic_maps.reconciled_at`) this old whose reconcile never landed is given back by the
 * cron (endStaleRebuilds): the run that took it is over. A run lives fifteen minutes at most, the
 * cron's and a queue job's alike (the platform's limit), and the cron's turn is of its run's
 * start; on production (Dec 2026) a cron tick ran under ten minutes, a build some 90 s and its
 * reconcile 2 s. Twice the limit, and no later for that: the weekly map starts within four
 * minutes of its tick, so the sweep of the same slot two ticks on (forty minutes) gives it back
 * as it would at twenty, and the cron builds again only CRON_RETRY_MS after its try anyway.
 */
export const TURN_GRACE_MS = 30 * 60000;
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
 * at, state, report, written, pending }`, `state` reconciling (no report yet) or splitting (a
 * report without its split) while under way, done, unsplit (the split failed or did not run)
 * or unfinished (no report: from before reports, or its run died, until the cron gives its turn
 * back: endStaleRebuilds); `failed`: the newest Rebuild since then that came to nothing.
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
  // Under way: the open Rebuild's map, or (the cron's) a split queued within ASK_MS.
  const busy = last && ((asked && asked.map === last.id) || last.reconciled_at > since);
  let state = 'done';
  if (!report) {
    state = busy ? 'reconciling' : 'unfinished';
  } else if (!report.split) {
    state = busy ? 'splitting' : 'unsplit';
  } else if (report.split.error) {
    state = 'unsplit';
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
 * Queues a topic map's job (`{ topicmap }`, `{ topicsplit }`) on the queue of its own
 * (`TOPICS`: one message a batch, one batch at a time), or the normalize queue where that is
 * not bound (the preview, the tests), which runs them the same way (src/normalizer.js).
 */
export const sendTopicJob = (env, body) => (env.TOPICS || env.NORMALIZE).send(body);

/**
 * Map `built`, whose turn it took (src/topicmap.js afterBuilt), reconciled (src/topicdrafts.js),
 * and its split queued (`{ topicsplit: map, rebuild }`): a job of its own, so that the build and
 * the reconcile, and the split, each have an invocation's CPU, and a split that dies is delivered
 * again alone. The reconcile's time is added to its report. A split that could not be queued is
 * recorded as one that did not run. What the reconcile answered, with `split` queued or failed.
 */
export async function reconcileThenSplit(env, built, rebuild = null) {
  const reconciled = await reconcileAfter(env, built);
  if (reconciled.error || reconciled.skipped) {
    return reconciled;
  }
  await env.DB.prepare(`UPDATE topic_reconciles SET report = json_set(COALESCE(report, '{}'),
      '$.ms', ?2) WHERE map = ?1`).bind(built.id, reconciled.ms ?? null).run().catch(() => null);
  try {
    await sendTopicJob(env, { topicsplit: built.id, ...(rebuild ? { rebuild } : {}) });
    return { ...reconciled, split: 'queued' };
  } catch (e) {
    const split = await recordSplit(env, built.id, { error: `not queued: ${e.message}` })
      .catch(() => ({ error: e.message }));
    return { ...reconciled, split };
  }
}

/**
 * Map `map`'s turn given back when no reconcile of it landed (`topic_reconciles`): a turn whose
 * batch never came. Only once the invocation that took it is over (a job delivered again; a
 * Rebuild let go after ASK_MS, or any turn TURN_GRACE_MS old: endStaleRebuilds): one under way may
 * still land it.
 */
const giveBack = (env, map) => env.DB.prepare(`UPDATE topic_maps SET reconciled_at = NULL
    WHERE id = ?1 AND reconciled_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM topic_reconciles WHERE map = ?1)`).bind(map).run();

/** What a split that did not run says, in the Rebuild's row. */
const unsplit = (error) => `the split did not run: ${error}`;

/**
 * Queue job `{ topicsplit: map, rebuild? }`: map `map`'s split (src/topicsplit.js splitStored),
 * with the balance's pressure and proposals (src/topicbalance.js), then Rebuild `rebuild` ended
 * with what came of it. A map split already (the job delivered again after it was done) is not
 * split again. `{ map, split?, skipped?, error? }`.
 */
export async function runSplit(env, map, rebuild = null) {
  const row = await env.DB.prepare('SELECT report FROM topic_reconciles WHERE map = ?').bind(map)
    .first();
  const done = parse(row?.report)?.split;
  // The balance's pressure moves the split's thresholds, and its proposals follow the split.
  const res = done ? { map, skipped: 'split', split: done }
    : await splitStored(env, map, new Date(), { lean: leanOf, balance: balanceMap });
  const error = res.error || res.split?.error || null;
  if (rebuild) {
    await end(env, rebuild, error ? unsplit(error) : null);
  }
  return { ...res, ...(rebuild ? { rebuild } : {}) };
}

/**
 * Queue job `{ topicmap: id }`: Rebuild `id` built (by who asked), then, when it takes its turn
 * (src/topicmap.js afterBuilt), reconciled, and its split queued (reconcileThenSplit). One map
 * per Rebuild: the build is taken first (`started_at`, in one statement) and its map recorded
 * after it, so a job delivered again (its invocation died: CPU, the isolate) builds no second
 * map. It goes on from where the first stopped: a map reconciled and not split is split in this
 * invocation; else it ends the Rebuild with what stopped it, giving back a turn the map took
 * whose reconcile never landed (a landed batch keeps it: no double count). A Rebuild ended or
 * let go (ASK_MS) is not built again. Logged with how long the build and the reconcile took.
 * `{ rebuild, map?, reconciled?, skipped?, error? }`.
 */
export async function runRebuild(env, id, now = new Date()) {
  const ask = await env.DB.prepare(`SELECT asked_by, asked_at, started_at, map, done_at
    FROM topic_rebuilds WHERE id = ?`).bind(id).first();
  if (!ask || ask.done_at || Date.parse(ask.asked_at) <= now.getTime() - ASK_MS) {
    return { rebuild: id, skipped: ask ? 'ended' : 'no such rebuild' };
  }
  const stop = async (error, more = {}) => {
    await end(env, id, error);
    console.log(JSON.stringify({
      route: 'topics', action: 'rebuild', rebuild: id, error, ...more,
    }));
    return { rebuild: id, error, ...more };
  };
  if (ask.map) {
    const was = await env.DB.prepare(`SELECT m.reconciled_at, r.report FROM topic_maps m
      LEFT JOIN topic_reconciles r ON r.map = m.id WHERE m.id = ?`).bind(ask.map).first();
    if (was?.report && !parse(was.report)?.split) {
      return runSplit(env, ask.map, id);
    }
    if (was?.report) {
      const { split } = parse(was.report);
      await end(env, id, split.error ? unsplit(split.error) : null);
      return { rebuild: id, map: ask.map, skipped: 'split' };
    }
    // A turn taken whose batch never landed is no reconcile: given back, so that it holds off
    // neither the next Rebuild nor the cron's week (a batch that landed keeps it).
    if (was?.reconciled_at) {
      await giveBack(env, ask.map);
    }
    return stop(`the job stopped before map ${ask.map} was reconciled`, { map: ask.map });
  }
  const take = await env.DB.prepare(`UPDATE topic_rebuilds SET started_at = ? WHERE id = ?
    AND started_at IS NULL AND done_at IS NULL`).bind(new Date().toISOString(), id).run();
  if (!take?.meta?.changes) {
    return stop('the job stopped while it built the map');
  }
  const started = Date.now();
  const built = await buildTopicMap(env, { now, by: ask.asked_by });
  if (built.error) {
    return stop(built.error);
  }
  const buildMs = Date.now() - started;
  const kept = await env.DB.prepare(`UPDATE topic_rebuilds SET map = ? WHERE id = ?
    AND done_at IS NULL`).bind(built.id, id).run();
  if (!kept?.meta?.changes) {
    // Ended meanwhile (let go): its map only shows.
    return { rebuild: id, map: built.id, skipped: 'ended' };
  }
  const topics = await afterBuilt(env, built, (e, b) => reconcileThenSplit(e, b, id), new Date());
  const log = {
    map: built.id, threads: built.threads, build_ms: buildMs, reconcile_ms: topics.ms ?? null,
  };
  if (topics.reconciled === false) {
    return stop('another map was reconciled meanwhile', log);
  }
  if (topics.error || topics.skipped) {
    return stop(topics.error || topics.skipped, log);
  }
  if (topics.split?.error) {
    return stop(unsplit(topics.split.error), log);
  }
  console.log(JSON.stringify({
    route: 'topics', action: 'rebuild', rebuild: id, ...log, split: 'queued',
  }));
  return { rebuild: id, map: built.id, reconciled: true };
}

/**
 * Cron: the Rebuilds open longer than ASK_MS (their job died and was not delivered again, or
 * never ran) ended as such, so that the page says so and another may be asked; before, in the
 * same batch, the turns whose reconcile never landed given back, in one statement that holds only
 * while there is no `topic_reconciles` row (a batch that landed late keeps its turn): of their
 * maps, and of every map whose turn is TURN_GRACE_MS old. By then no invocation of it runs (a
 * cron run that died between its turn and its batch, which no queue delivers again), so none
 * holds off the next Rebuild a day or the cron's week (docs/models/TopicRebuild.tla `Sweep`).
 * `{ ended, turns }`: the Rebuilds ended, the turns given back.
 */
export async function endStaleRebuilds(env, now = new Date()) {
  const before = new Date(now.getTime() - ASK_MS).toISOString();
  const [turns, res] = await env.DB.batch([
    env.DB.prepare(`UPDATE topic_maps SET reconciled_at = NULL WHERE reconciled_at IS NOT NULL
      AND (reconciled_at <= ?2
        OR id IN (SELECT map FROM topic_rebuilds WHERE done_at IS NULL AND asked_at <= ?1))
      AND NOT EXISTS (SELECT 1 FROM topic_reconciles r WHERE r.map = topic_maps.id)`)
      .bind(before, new Date(now.getTime() - TURN_GRACE_MS).toISOString()),
    env.DB.prepare(`UPDATE topic_rebuilds SET done_at = ?1,
      error = 'the job did not finish' WHERE done_at IS NULL AND asked_at <= ?2`)
      .bind(now.toISOString(), before),
  ]);
  return { ended: res?.meta?.changes || 0, turns: turns?.meta?.changes || 0 };
}

/** A topic map's job, as either queue delivers it: what it came to. */
export async function runTopicJob(env, body) {
  if (body.topicmap) {
    return runRebuild(env, body.topicmap);
  }
  if (body.topicsplit) {
    return runSplit(env, body.topicsplit, body.rebuild || null);
  }
  return { skipped: 'no topic job' };
}

/**
 * The TOPICS queue's batch (of one): each job run (runTopicJob) and acked, or, when it threw,
 * delivered again a minute on (the queue's retryDelay), which goes on from its Rebuild's row.
 */
export async function consumeTopics(batch, env) {
  for (const msg of batch.messages) {
    const body = msg.body || {};
    const key = body.topicmap ? `topicmap:${body.topicmap}` : `topicsplit:${body.topicsplit}`;
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await runTopicJob(env, body);
      console.log(JSON.stringify({ route: 'topics-queue', key, ...r }));
      msg.ack();
    } catch (e) {
      console.error(JSON.stringify({ route: 'topics-queue', key, error: e.message }));
      msg.retry({ delaySeconds: 60 });
    }
  }
}
