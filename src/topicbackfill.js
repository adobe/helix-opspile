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
 * The topics' backfill (docs/ARCHITECTURE.md, "Labels and facts"; docs/STATE-MACHINES.md, "Topic
 * backfill"; docs/models/TopicBackfill.tla). A new topic (a draft, or one confirmed by hand) has
 * no answers on the threads labeled before it: the cron (`queueTopicBackfills`) queues the
 * threads of its parent of the last BACKFILL_WEEKS that have no answer to it, a few each run and
 * spaced out, at most BACKFILL_PER_DAY a day, so that the queue live labels share never backs up
 * (a relabel of every thread at once did, December 2026). Each job (`backfillTopics`) asks its
 * thread only the questions it has no answer to, the confirmed topics' in one call and the
 * drafts' in another, and writes each answer only while the label it read is the thread's and
 * the path is still unanswered, its row of thread_areas and its key of labels.subtopics in one
 * batch: a label written meanwhile wins, and no path is asked without its answer.
 */

import { askedTopics, topicsFor } from './areas.js';
import {
  askTopics, MAX_QUESTIONS, stateOf, threadMessages, threadReactions, TOPIC_MIN, topicsToAsk,
} from './label.js';

/** Threads queued a UTC day at most: a whole tree's worth (about 10,000) in a week. */
export const BACKFILL_PER_DAY = 1440;
/** Threads queued a cron run (every twenty minutes) at most: BACKFILL_PER_DAY in a day. */
export const BACKFILL_PER_RUN = 20;
/** Seconds between the jobs of a run, so that they come one a minute, not twenty at once. */
export const BACKFILL_SPACING_SECONDS = 60;
/** How far back a thread's last message may be, to be asked. */
export const BACKFILL_WEEKS = 52;
const DAY_MS = 86400 * 1000;
/** A thread queued is not queued again within a day: its job may be under way, or have failed. */
const AGAIN_MS = DAY_MS;
/** How long a row of topic_backfills is kept: as long as it paces anything. */
const KEEP_MS = 2 * DAY_MS;

/** SQL JSON path of topic path `?n` in labels.subtopics: a path is a key with slashes. */
const KEY = (n) => `'$."' || ?${n} || '"'`;

/**
 * Cron: the threads to backfill, queued (`{ topics: thread }`), BACKFILL_SPACING_SECONDS apart.
 * A thread is due when it is in the parent of a topic it has no answer to (thread_areas,
 * labels.subtopics) that is asked in its channel's team's channels (src/areas.js
 * `askedTopics`), its last message is of the last BACKFILL_WEEKS, its label read it (else its
 * label job, or the label sweep's, is still to come, and asks it), and it was not queued within
 * the day. The latest first.
 * Each is claimed in topic_backfills before it is sent, and only while today's are fewer than
 * BACKFILL_PER_DAY, so that two runs at once queue no more.
 */
export async function queueTopicBackfills(env, now = new Date()) {
  if (!env.AI || !env.NORMALIZE) {
    return { skipped: 'no AI binding' };
  }
  const at = now.toISOString();
  const day = at.slice(0, 10);
  const again = new Date(now.getTime() - AGAIN_MS).toISOString();
  await env.DB.prepare('DELETE FROM topic_backfills WHERE queued_at < ?')
    .bind(new Date(now.getTime() - KEEP_MS).toISOString()).run();
  const today = await env.DB.prepare('SELECT COUNT(*) AS n FROM topic_backfills WHERE queued_at >= ?')
    .bind(day).first();
  const room = Math.min(BACKFILL_PER_RUN, BACKFILL_PER_DAY - Number(today?.n || 0));
  if (room <= 0) {
    return { queued: 0, today: Number(today?.n || 0) };
  }
  // The topics below the areas, and where each is asked: none, nothing to do.
  const topics = await askedTopics(env);
  if (!topics.length) {
    return { queued: 0 };
  }
  // Per parent, by index (thread_areas_area), its threads once: those with no key of one of its
  // topics asked in the channels of the thread's team (its own file's say where it has one, else
  // the topic's row's).
  const parents = new Map();
  for (const t of topics) {
    parents.set(t.parent, [...(parents.get(t.parent) || []), { id: t.id, ok: t.ok, own: t.own }]);
  }
  const { results } = await env.DB.prepare(`WITH p AS (SELECT json_extract(j.value, '$.parent') AS parent,
        json_extract(j.value, '$.children') AS children
      FROM json_each(?1) j)
    SELECT t.thread, MAX(t.last_at) AS last FROM p
      JOIN thread_areas a ON a.area = p.parent
      JOIN threads t ON t.thread = a.thread
      JOIN labels l ON l.thread = a.thread
    WHERE t.kind = 'channel' AND t.last_at >= ?2 AND l.labeled_through >= t.last_at
      AND EXISTS (SELECT 1 FROM json_each(p.children) c
        WHERE json_type(l.subtopics, '$."' || json_extract(c.value, '$.id') || '"') IS NULL
          AND COALESCE(json_extract(c.value, '$.own."' || t.team || '"'),
            json_extract(c.value, '$.ok')) = 1)
      AND NOT EXISTS (SELECT 1 FROM topic_backfills b WHERE b.thread = t.thread AND b.queued_at >= ?3)
    GROUP BY t.thread ORDER BY last DESC LIMIT ?4`)
    .bind(
      JSON.stringify([...parents].map(([parent, children]) => ({ parent, children }))),
      new Date(now.getTime() - BACKFILL_WEEKS * 7 * DAY_MS).toISOString(),
      again,
      room,
    ).all();
  let queued = 0;
  for (const { thread } of results || []) {
    // eslint-disable-next-line no-await-in-loop -- each claim counts the ones before it
    const claim = await env.DB.prepare(`INSERT INTO topic_backfills (thread, queued_at)
        SELECT ?1, ?2 WHERE (SELECT COUNT(*) FROM topic_backfills WHERE queued_at >= ?3) < ?4
      ON CONFLICT (thread) DO UPDATE SET queued_at = excluded.queued_at
        WHERE topic_backfills.queued_at < ?5`).bind(thread, at, day, BACKFILL_PER_DAY, again).run();
    if (claim?.meta?.changes) {
      // eslint-disable-next-line no-await-in-loop
      await env.NORMALIZE.send({ topics: thread }, {
        delaySeconds: queued * BACKFILL_SPACING_SECONDS,
      });
      queued += 1;
    }
  }
  return { queued };
}

/**
 * The statements that write `answers` (`{ path: p }`) of thread `thread` as a backfill does: for
 * each path, its row of thread_areas (at TOPIC_MIN or above; none below it), then its key of
 * labels.subtopics, each only while the label is the one read (`labeledAt`, which every label
 * writes anew) and the path is unanswered. One batch, so both hold or neither: a label written
 * after the read wins, and no path is asked without its answer (docs/models/TopicBackfill.tla).
 */
export function backfillStatements(db, thread, labeledAt, answers) {
  const holds = `EXISTS (SELECT 1 FROM labels l WHERE l.thread = ?1 AND l.labeled_at = ?4
      AND json_type(l.subtopics, ${KEY(2)}) IS NULL)`;
  return Object.entries(answers).flatMap(([path, p]) => [
    p >= TOPIC_MIN
      ? db.prepare(`INSERT INTO thread_areas (thread, area, p) SELECT ?1, ?2, ?3 WHERE ${holds}
        ON CONFLICT (thread, area) DO UPDATE SET p = excluded.p`).bind(thread, path, p, labeledAt)
      // A row a move left under the path (src/areas.js topicRewrites) goes with a no.
      : db.prepare(`DELETE FROM thread_areas WHERE thread = ?1 AND area = ?2 AND ${holds}`)
        .bind(thread, path, p, labeledAt),
    db.prepare(`UPDATE labels SET subtopics = json_set(COALESCE(subtopics, '{}'), ${KEY(2)}, ?3)
      WHERE thread = ?1 AND labeled_at = ?4 AND json_type(subtopics, ${KEY(2)}) IS NULL`)
      .bind(thread, path, p, labeledAt),
  ]);
}

/**
 * A backfill job: thread `key` asked what it has no answer to, of the topics under the paths it
 * is in (thread_areas), its channel's team's (src/areas.js `topicsFor`), one level, the confirmed
 * ones in a call and the drafts in another (src/label.js `topicsToAsk`, `askTopics`; at most
 * MAX_QUESTIONS each, the rest next time). A failed call writes nothing: its paths stay unasked
 * and the cron queues the thread again the next day. Its answers move a little with the questions
 * of the call, fewer than a label's; the thread's next label asks them again, and wins. Parts of
 * a topic it now is in are asked by its next backfill.
 */
export async function backfillTopics(env, key) {
  const [thread, label] = await Promise.all([
    env.DB.prepare('SELECT * FROM threads WHERE thread = ?').bind(key).first(),
    env.DB.prepare('SELECT labeled_at, subtopics FROM labels WHERE thread = ?').bind(key).first(),
  ]);
  if (!thread || thread.kind !== 'channel' || !label || !label.labeled_at) {
    // No label yet: its label asks everything.
    return { result: 'skip', reason: thread ? 'no label' : 'missing' };
  }
  const [tree, { results: rows }] = await Promise.all([
    topicsFor(env, thread.team),
    env.DB.prepare('SELECT area FROM thread_areas WHERE thread = ?').bind(key).all(),
  ]);
  let asked = {};
  try {
    asked = JSON.parse(label.subtopics || '{}') || {};
  } catch {
    asked = {};
  }
  const { confirmed, drafts } = topicsToAsk(tree, new Set((rows || []).map((r) => r.area)), asked);
  if (!confirmed.length && !drafts.length) {
    return { result: 'unchanged' };
  }
  const [messages, rx, org] = await Promise.all([
    threadMessages(env, thread),
    threadReactions(env, key),
    env.DB.prepare('SELECT type FROM orgs WHERE slug = ?').bind(thread.org).first(),
  ]);
  if (!messages.length) {
    return { result: 'skip', reason: 'no messages' };
  }
  const state = stateOf({ ...thread, org_type: (org && org.type) || 'customer' }, messages, rx.by);
  const ask = [confirmed.slice(0, MAX_QUESTIONS), drafts.slice(0, MAX_QUESTIONS)];
  const got = await askTopics(env, state, ...ask);
  const paths = Object.keys(got.answers);
  if (!paths.length) {
    return { result: 'failed', unasked: got.failed.length };
  }
  const done = await env.DB.batch(backfillStatements(env.DB, key, label.labeled_at, got.answers));
  // Each path's second statement, its key of labels.subtopics: written, or a label came first.
  const kept = paths.filter((_, i) => Number(done[2 * i + 1]?.meta?.changes) > 0);
  const gained = kept.filter((p) => got.answers[p] >= TOPIC_MIN);
  return {
    result: 'backfilled',
    asked: ask[0].length + ask[1].length,
    kept: kept.length,
    ...(kept.length < paths.length ? { stale: paths.length - kept.length } : {}),
    ...(got.failed.length ? { unasked: got.failed.length } : {}),
    // Those who follow a topic it is in now hear of it, as of a label's (src/normalizer.js).
    ...(gained.length ? { areas: { gained, lost: [] } } : {}),
    ...(Number(thread.imported) ? { imported: true } : {}),
  };
}
