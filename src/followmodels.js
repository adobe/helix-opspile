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

import {
  FEATURE_DAYS, fitFollows, inputsOf, LABEL_DAYS, TREND_DAYS, usable,
} from './followmodel.js';
import { repliedBy, signalsOf } from './followsignals.js';

/**
 * The follow model (src/followmodel.js) in D1, `follow_models` (migration 0143): fit by the cron
 * once the newest is STALE_HOURS old, read by the suggestions, which keep it per isolate for
 * KEEP_MS. As the mention model (src/mentionmodels.js): one run fits and writes one row, the
 * newest KEPT are kept, and two runs at once both write one, the newer used.
 *
 * What it learns from: the Adobe people who replied at least MIN_REPLIES times in the
 * FEATURE_DAYS before a cut LABEL_DAYS ago, and at least once since (the TRAIN_PEOPLE who replied
 * most). For each, every product, topic and customer a signal of theirs names before the cut, and
 * the TRENDING products and topics most talked about then, is an example; it is a yes when they
 * replied in a conversation that shows it after the cut.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
export const STALE_HOURS = 24;
const KEPT = 3;
const KEEP_MS = HOUR;
export const TRAIN_PEOPLE = 60;
export const MIN_REPLIES = 5;
export const TRENDING = 8;

const iso = (ms) => new Date(ms).toISOString();

/** The people a fit at `now` learns from, as described above: ids. */
async function trainingPeople(env, from, cut) {
  const { results } = await env.DB.prepare(`SELECT m.person,
      SUM(CASE WHEN m.at < ?2 THEN 1 ELSE 0 END) AS before,
      SUM(CASE WHEN m.at >= ?2 THEN 1 ELSE 0 END) AS after
    FROM messages m WHERE m.at >= ?1 AND m.person IS NOT NULL AND m.staff = 1
      AND m.counted = 1 AND m.deleted = 0
    GROUP BY m.person HAVING before >= ?3 AND after >= 1
    ORDER BY before DESC, m.person LIMIT ?4`).bind(from, cut, MIN_REPLIES, TRAIN_PEOPLE).all();
  return (results || []).map((r) => r.person);
}

/**
 * The examples of a fit at `now`: `[{ person, kind, id, x, y }]` (x by `inputsOf`), the signals
 * of the FEATURE_DAYS before the cut and the replies after it.
 */
export async function followExamples(env, now = Date.now()) {
  const cut = iso(now - LABEL_DAYS * DAY);
  const from = iso(now - (LABEL_DAYS + FEATURE_DAYS) * DAY);
  const people = await trainingPeople(env, from, cut);
  if (!people.length) {
    return [];
  }
  const [{ signals, trend }, after] = await Promise.all([
    // Strict: a fit that learnt from a Vectorize outage would say meaning counts for nothing, and
    // be kept a day. It throws instead, and the next cron run fits again.
    signalsOf(env, people, from, cut, { trendDays: TREND_DAYS, strict: true }),
    repliedBy(env, people, cut, iso(now)),
  ]);
  const top = (kind) => [...trend[kind]].sort((a, b) => b[1].recent - a[1].recent)
    .slice(0, TRENDING).map(([id]) => id);
  const trending = { tech: top('tech'), area: top('area'), org: [] };
  const out = [];
  for (const person of people) {
    for (const kind of ['tech', 'area', 'org']) {
      const known = signals.get(person)[kind];
      const yes = after.get(person)[kind];
      for (const id of new Set([...known.keys(), ...trending[kind]])) {
        const t = trend[kind] && trend[kind].get(id);
        out.push({
          person,
          kind,
          id,
          x: inputsOf(kind, { ...(known.get(id) || {}), trend: t ? t.recent : 0 }),
          y: yes.get(id) > 0 ? 1 : 0,
        });
      }
    }
  }
  return out;
}

/** Fits the model at `now` and keeps it: `{ built, examples, positives, auc }`. */
export async function buildFollowModel(env, now = Date.now()) {
  const examples = await followExamples(env, now);
  const model = fitFollows(examples, { now });
  const built = iso(now);
  // Too little to learn from is kept too, as null: the next runs wait a day, and PRIOR serves.
  await env.DB.prepare(`INSERT INTO follow_models (built_at, examples, positives, auc, model)
    VALUES (?, ?, ?, ?, ?)`).bind(
    built,
    examples.length,
    examples.filter((e) => e.y).length,
    model && model.tested ? model.tested.auc : null,
    JSON.stringify(model),
  ).run();
  await env.DB.prepare(`DELETE FROM follow_models WHERE id NOT IN
    (SELECT id FROM follow_models ORDER BY built_at DESC, id DESC LIMIT ${KEPT})`).run();
  return {
    built,
    examples: examples.length,
    positives: examples.filter((e) => e.y).length,
    auc: model && model.tested ? model.tested.auc : null,
    prior: model && model.tested ? model.tested.prior : null,
  };
}

/** Cron: fits the model when the newest is STALE_HOURS old, or there is none. */
export async function sweepFollowModel(env, now = Date.now()) {
  const row = await env.DB.prepare('SELECT MAX(built_at) AS at FROM follow_models').first();
  if (row && row.at && now - Date.parse(row.at) < STALE_HOURS * HOUR) {
    return { fresh: row.at };
  }
  return buildFollowModel(env, now);
}

let kept = null;

/**
 * The model the suggestions use: the newest fit, or PRIOR before the first, when the newest is
 * empty, or when D1 cannot say (a failure is no model: the next ask reads again). Kept KEEP_MS.
 */
export async function followModel(env, now = Date.now()) {
  if (kept && now - kept.read < KEEP_MS) {
    return kept.model;
  }
  try {
    const row = await env.DB.prepare(`SELECT model FROM follow_models
      ORDER BY built_at DESC, id DESC LIMIT 1`).first();
    kept = { read: now, model: usable(row ? JSON.parse(row.model) : null) };
    return kept.model;
  } catch (e) {
    console.error(JSON.stringify({ route: 'followmodels', read: 'error', error: e.message }));
    return usable(null);
  }
}

/** Forgets the model an isolate kept (tests). */
export function clearFollowModel() {
  kept = null;
}
