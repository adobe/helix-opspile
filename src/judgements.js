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

import { isResolvedEmoji } from './resolve.js';

/*
 * The judgements of a thread, each with the time of the conversation it judges (`judgements`,
 * migration 0172): whether it is resolved, and how urgent it is, by Clef (each label), by the
 * thread's agent (resolve_thread, label_thread) and by a ✅ on a message. `labels` and
 * `agent_labels` keep the latest; these keep all of them, so the Impact view (src/impact.js) can
 * say when a thread was first resolved, and when it was escalated and calmed again.
 *
 * Append-only and idempotent: every row is written once by its key (thread, question, source,
 * who, through) with INSERT OR IGNORE, nothing read before. A label job delivered again writes
 * the judgement it wrote the first time over nothing; an older label written after a newer one
 * is still what Clef said of the thread as it was then. A question Clef failed to answer is no
 * answer, and writes no row.
 */

const INSERT = `INSERT OR IGNORE INTO judgements (thread, question, source, who, through, value,
  message, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

const iso = (now) => (now instanceof Date ? now : new Date(now)).toISOString();

/**
 * Clef's judgements of `thread` as of `through` (the latest message it read): its resolved_p and
 * urgency (0 to 3), each where it answered (a number). Statements, for the label's batch.
 */
export function clefJudgements(db, thread, through, { resolved, urgency }, now = new Date()) {
  if (!thread || !through) {
    return [];
  }
  const at = iso(now);
  return [['resolved', resolved], ['urgency', urgency]]
    .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
    .map(([question, v]) => db.prepare(INSERT).bind(thread, question, 'clef', '', through, v, null, at));
}

/**
 * The agent's judgement of `question` (resolved, urgency) on `thread` at `at`: `value` 1 for
 * resolved, 0 taken back, the urgency it gave, or null where it gave its answer back.
 */
export function agentJudgement(db, thread, question, value, at) {
  const v = value === null || value === undefined ? null : Number(value);
  return db.prepare(INSERT).bind(thread, question, 'agent', '', at, Number.isFinite(v) ? v : null, null, at);
}

/**
 * The agent's judgements taken back on `keys` (its rows of `question` there, before they are
 * deleted), at `at`: statements, to run before the delete in one batch.
 */
export function agentRetractions(db, keys, question, at) {
  return [db.prepare(`INSERT OR IGNORE INTO judgements (thread, question, source, who, through,
      value, message, at)
    SELECT thread, question, 'agent', '', ?, ${question === 'resolved' ? '0' : 'NULL'}, NULL, ?
    FROM agent_labels WHERE question = ? AND thread IN (SELECT value FROM json_each(?))`)
    .bind(at, at, question, JSON.stringify(keys))];
}

/**
 * A ✅ (or ✔️) put on, or taken off (`removed`), `message` of `thread` by `userKey` at `at`
 * (the platform's time, else now). Other reactions write nothing: a statement, or null.
 */
export function checkJudgement(db, {
  thread, message, emoji, userKey, at, removed = false,
}, now = new Date()) {
  if (!thread || !userKey || !isResolvedEmoji(emoji)) {
    return null;
  }
  const written = iso(now);
  return db.prepare(INSERT).bind(
    thread,
    'resolved',
    'check',
    String(userKey),
    at || written,
    removed ? 0 : 1,
    message || null,
    written,
  );
}
