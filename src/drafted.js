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

/*
 * Which of a person's messages were accepted drafts: a shared draft (src/drafts.js) whose first
 * version the thread agent or someone else wrote, which they sent as it was or edited, as
 * themselves. Their involvement with a customer (src/standing.js) counts an hour of such messages
 * only for half (`halveDrafted`).
 *
 * Nothing ties a draft's `sent` event (draft_events, migration 0058) to the message it became:
 * the event names the inbox entry (`COALESCE(logical_thread, thread)`) and the time it was
 * recorded, which is once the post went out (POST /api/post, `discardDraft` with `sent`). Its
 * message is the person's latest in the entry's threads at most TIE_SECONDS before it (at the
 * platform's time). In production, 203 of 208 sent events have one less than two seconds before
 * them; the others none. Each is looked up by index, from the person's sent events
 * (draft_events_sent, migration 0136), through the entry's threads (their key and
 * threads_logical) to the thread's messages by time (messages_thread): a few rows each, never all
 * of the person's messages. A draft sent as the opspile app is the bot's message, not theirs, and
 * is not in their involvement either: it is left out.
 */

/** How long before its `sent` event a draft's message may be. */
export const TIE_SECONDS = 120;

/**
 * SQL: the messages person `param` (an SQL parameter, an id) sent as accepted drafts, by their
 * `sent` events since `since` (SQL, an ISO time): a row per event, `id` the rowid of the message
 * it ties to, null when none does. A deleted message is tied still, so that it is not mistaken for
 * an earlier one. By index, as above: a few rows per event. The one test of an accepted draft,
 * for the involvement with a customer (`draftedHours`) and for how long a channel stays in the
 * personal list (src/shares.js `inPersonalInbox`).
 */
export const acceptedDrafts = (param, since) => `SELECT (SELECT m.rowid
      FROM threads t CROSS JOIN messages m
        ON m.thread = t.thread AND m.at <= s.at AND m.at >= s.after
      WHERE (t.thread = s.g OR t.logical_thread = s.g) AND +m.person = ${param}
      ORDER BY m.at DESC LIMIT 1) AS id
    FROM (SELECT d.thread AS g, d.at,
        strftime('%Y-%m-%dT%H:%M:%fZ', d.at, '-${TIE_SECONDS} seconds') AS after
      FROM draft_events d
      WHERE d.person = ${param} AND d.action = 'sent' AND d.at >= ${since} AND d.how = 'me'
        AND (d.origin_agent = 1 OR d.origin IS NOT ${param})) s`;

/**
 * The accepted drafts person `person` sent as themselves since `since` (an ISO time), by customer
 * and UTC hour of their message: `[{ org, hour, n }]`, `hour` the message time's first 13
 * characters (`YYYY-MM-DDTHH`), `n` the messages. A message counts once, even when two events tie
 * to it; a deleted one (tied still, so that it is not mistaken for an earlier one), or one in a
 * thread of no customer, not at all.
 */
export async function draftedHours(db, person, since) {
  const { results } = await db.prepare(`WITH tied AS MATERIALIZED (${acceptedDrafts('?1', '?2')})
    SELECT t.org, substr(m.at, 1, 13) AS hour, COUNT(DISTINCT m.rowid) AS n
      FROM tied x JOIN messages m ON m.rowid = x.id JOIN threads t ON t.thread = m.thread
      WHERE m.deleted = 0 AND t.org IS NOT NULL
      GROUP BY 1, 2`).bind(person, since).all();
  return results || [];
}

/**
 * `posted` (customerStanding's rows, `[{ org, hour, n, w, seen }]`, `n` the person's messages of
 * that customer and hour) with `w` halved where every one of the hour's messages was an accepted
 * draft (`drafted`, draftedHours' rows): an hour they only sent what the agent or a colleague
 * wrote counts for half of one they wrote in. An hour a mark zeroed stays 0.
 */
export function halveDrafted(posted, drafted) {
  const by = new Map((drafted || []).map((r) => [`${r.org}\n${r.hour}`, r.n]));
  return (posted || []).map((r) => {
    const d = by.get(`${r.org}\n${r.hour}`) || 0;
    return d > 0 && d >= r.n ? { ...r, w: Number(r.w ?? 1) * 0.5 } : r;
  });
}
