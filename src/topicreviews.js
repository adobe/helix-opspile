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

import { modelProblem } from './agent/model.js';
import { agentStub } from './agent/stub.js';
import { DRAFT, RUN_MS } from './topicconfirm.js';
import { BY, namesOne } from './topicnames.js';
import { parentOf } from './areas.js';
import { readMarkdown } from './mdast.js';

/*
 * The knowledge-base agent reviews what the cron wrote (docs/ARCHITECTURE.md, "Labels and facts";
 * docs/STATE-MACHINES.md, "Topic review"; docs/models/TopicReview.tla). Each done row of
 * `topic_writes` that wrote a draft (src/topicdrafts.js `cronWrites`) starts one review by the
 * agent of the knowledge base the draft is in (`kb:<team>:`), in a session of its own
 * (src/agent/topicreview.js), as a dream does for a customer's (src/dreams.js). A row of
 * `topic_reviews` is each review, written before the agent is asked, in one statement with the
 * check that the write has none: so a change is reviewed once. What is left to do is in its
 * columns, for the sweep: an unsubmitted row is asked again, a submitted one asked where it
 * stands, and one still open after MAX_REVIEW_MS ends as `timeout`.
 *
 * A removal starts no review: the draft is gone, and what its review could say (that it was worth
 * keeping) nobody would read beside it; the cron removes only drafts nobody followed and no map
 * found for STALE_MAPS maps.
 *
 * The agent's write keeps the drafts the inbox's (`generated: { by: inbox:topics }`, kbwrite's
 * `review.stamp`), so stage 4's removal goes on taking them for the cron's: the commit and its
 * `Opspile-Topic-Review` trailer say it was the agent, and this row records it (`agent_commit`).
 * Its writes are no rows of `topic_writes`, so they start no review.
 */

/** Reviews started a cron run (every twenty minutes) at most: a map's ten drafts in two hours. */
export const REVIEWS_PER_RUN = 2;
/** A review open this long ends as `timeout`, whatever the agent still does. */
export const MAX_REVIEW_MS = 2 * 60 * 60 * 1000;
/** Reviews whose stale answers are reset a cron run, at most. */
export const RESETS_PER_RUN = 5;
/** Writes older than this are not reviewed: a draft people have had for weeks is theirs. */
export const REVIEW_WITHIN_MS = 14 * 24 * 60 * 60 * 1000;

const iso = (ms) => new Date(ms).toISOString();
const parse = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

/** SQL, `?1` a topic path, `?2` a team: its file is a draft of the inbox's, in that team's tree. */
const INBOX_DRAFT = `EXISTS (SELECT 1 FROM areas a WHERE a.id = ?1 AND a.team = ?2
    AND a.status = '${DRAFT}' AND a.changed_by = '${BY}')`;

// ---- the cron -----------------------------------------------------------------------------

/**
 * The cron's writes due a review at `now`: drafts written (every action but `remove`), done
 * within REVIEW_WITHIN_MS, with no review yet, the oldest first. `[{ id, team, path, action,
 * commit }]`.
 */
export async function dueReviews(env, now = Date.now(), limit = REVIEWS_PER_RUN * 3) {
  const { results } = await env.DB.prepare(`SELECT w.id, w.team, w.path, w.action,
      w.commit_id AS "commit" FROM topic_writes w
    WHERE w.done_at IS NOT NULL AND w.done_at >= ? AND w.action != 'remove'
      AND NOT EXISTS (SELECT 1 FROM topic_reviews r WHERE r.write_id = w.id)
    ORDER BY w.done_at, w.id LIMIT ?`).bind(iso(now - REVIEW_WITHIN_MS), limit).all();
  return results || [];
}

/** Hands review `row` to its agent; `submitted_at` once it took it, else the error, kept open. */
async function submit(env, row, now) {
  // Why the draft is in this knowledge base: Clef's decision (src/topicteams.js), if it has one.
  const pick = await env.DB.prepare(`SELECT team, p, runner, runner_p, prior, by FROM topic_teams
    WHERE path = ? AND team = ?`).bind(row.path, row.team).first().catch(() => null);
  const res = await (await agentStub(env, `kb:${row.team}:`)).topicReview({
    id: row.id,
    team: row.team,
    path: row.path,
    action: row.action,
    commit: row.commit_id || null,
    ...(pick ? { pick } : {}),
  }).catch((e) => ({ error: e.message }));
  if (!res || res.error) {
    await env.DB.prepare('UPDATE topic_reviews SET error = ? WHERE id = ? AND ended_at IS NULL')
      .bind(String(res?.error || 'no answer').slice(0, 500), row.id).run();
    return false;
  }
  await env.DB.prepare(`UPDATE topic_reviews SET submitted_at = COALESCE(submitted_at, ?),
      error = NULL WHERE id = ?`).bind(iso(now), row.id).run();
  return true;
}

/** The longest closing note kept, in characters of its text. */
export const MAX_NOTE = 500;
/** The threads of a topic whose customers, authors and titles a note is checked against. */
const NOTE_THREADS = 2000;

/** The text of markdown `src`, from its tree: words only, no addresses, no markup. */
export function noteText(src) {
  const out = [];
  const walk = (node) => {
    if (node.type === 'text' || node.type === 'inlineCode') {
      out.push(node.value);
    } else if (node.type !== 'image' && node.type !== 'html' && node.type !== 'code') {
      (node.children || []).forEach(walk);
      if (/^(paragraph|heading|listItem|tableCell|blockquote)$/.test(node.type)) {
        out.push(' ');
      }
    }
  };
  walk(readMarkdown(src));
  return out.join('').replace(/\s+/g, ' ').trim();
}

/**
 * Review `row`'s closing note as the Topics page may show it to everyone, or null (withheld,
 * `why` logged): the text of the agent's markdown, at most MAX_NOTE characters, and none that
 * names a customer, a person who wrote in or a title of the topic's threads (those Clef put in
 * it, and of its cluster, where it is now and where it was), nor an address or a thread's key.
 * The agent read threads the viewer may not see; its prompt asks it for none of that, and this
 * holds when it does not listen.
 */
export async function reviewNote(env, row, note) {
  const text = noteText(note || '');
  if (!text) {
    return null;
  }
  const withheld = (why) => {
    console.log(JSON.stringify({
      route: 'topics', action: 'review note', review: row.id, withheld: why,
    }));
    return null;
  };
  if (/https?:\/\/|www\.|\b(slack|teams|discord|portal):\S+:/i.test(text)) {
    return withheld('address');
  }
  const paths = JSON.stringify([...new Set([row.path, row.now_path].filter(Boolean))]);
  const { results } = await env.DB.prepare(`WITH k(thread) AS (
      SELECT thread FROM thread_areas WHERE area IN (SELECT value FROM json_each(?1))
      UNION SELECT j.value FROM topic_candidates c, json_each(c.threads) j
        WHERE c.path IN (SELECT value FROM json_each(?1)) LIMIT ?2)
    SELECT 'org' AS kind, o.slug AS a, o.name AS b FROM threads t JOIN k ON k.thread = t.thread
      JOIN orgs o ON o.slug = t.org
    UNION SELECT 'person', m.author, NULL FROM messages m JOIN k ON k.thread = m.thread
      WHERE m.author IS NOT NULL
    UNION SELECT 'title', COALESCE(l.title, t.title), NULL FROM threads t JOIN k ON k.thread = t.thread
      LEFT JOIN labels l ON l.thread = t.thread`).bind(paths, NOTE_THREADS).all();
  const of = (kind) => (results || []).filter((r) => r.kind === kind).flatMap((r) => [r.a, r.b])
    .filter(Boolean);
  if (namesOne(text, of('org'))) {
    return withheld('customer');
  }
  // A person by their whole name as it is shown, and by each part of it of four letters or more.
  const people = of('person').flatMap((n) => [n, ...String(n).split(/\s+/).filter((w) => w.length >= 4)]);
  if (namesOne(text, people)) {
    return withheld('person');
  }
  // A title of three words or more, quoted.
  if (namesOne(text, of('title').filter((t) => String(t).trim().split(/\s+/).length >= 3))) {
    return withheld('title');
  }
  return text.length > MAX_NOTE ? `${text.slice(0, MAX_NOTE - 1).replace(/\s+\S*$/, '')}…` : text;
}

/** Ends review `row` with `outcome` and the agent's `note`, once. */
async function end(env, row, now, { outcome, note = null }) {
  await env.DB.prepare(`UPDATE topic_reviews SET ended_at = ?, outcome = ?, note = ?
    WHERE id = ? AND ended_at IS NULL`).bind(iso(now), outcome, note, row.id).run();
}

/**
 * The sweep of the open reviews: each unsubmitted one asked again, each submitted one asked
 * where it stands (ended when it settled), and any open for MAX_REVIEW_MS ended as `timeout`.
 */
export async function sweepReviews(env, now = Date.now()) {
  const { results } = await env.DB.prepare(`SELECT id, team, path, now_path, action, commit_id,
      started_at, submitted_at FROM topic_reviews WHERE ended_at IS NULL ORDER BY started_at, id LIMIT 20`).all();
  const counts = { open: 0, ended: 0, submitted: 0 };
  for (const row of results || []) {
    if (now - Date.parse(row.started_at) > MAX_REVIEW_MS) {
      // eslint-disable-next-line no-await-in-loop
      await end(env, row, now, { outcome: 'timeout' });
      counts.ended += 1;
      // eslint-disable-next-line no-continue
      continue;
    }
    let state = { state: 'unknown' };
    if (row.submitted_at) {
      // eslint-disable-next-line no-await-in-loop
      state = await (await agentStub(env, `kb:${row.team}:`)).topicReviewState({ id: row.id })
        .catch((e) => ({ state: 'error', error: e.message }));
    }
    if (state.state === 'settled') {
      // eslint-disable-next-line no-await-in-loop
      const note = await reviewNote(env, row, state.note);
      // eslint-disable-next-line no-await-in-loop
      await end(env, row, now, { outcome: state.status, note });
      counts.ended += 1;
    } else if (state.state === 'unknown') {
      // Never taken, or its agent does not know it: asked again, the same review.
      // eslint-disable-next-line no-await-in-loop
      counts.submitted += await submit(env, row, now) ? 1 : 0;
      counts.open += 1;
    } else {
      counts.open += 1;
    }
  }
  return counts;
}

/**
 * Starts the review of cron write `w`: its row, in one statement with the check that the write has
 * none, so two runs at once start one. A draft that is no draft of the inbox's any more (confirmed,
 * dismissed, changed by a person, removed) gets a row ended at once, `gone`, and no agent. The
 * row, `{ id, outcome }`, or null when another run has it.
 */
export async function startReview(env, w, now = Date.now()) {
  return env.DB.prepare(`INSERT OR IGNORE INTO topic_reviews (write_id, team, repo, path, action,
      commit_id, started_at, ended_at, outcome)
    SELECT ?3, ?2, 'kb-team-' || ?2, ?1, ?4, ?5, ?6,
      CASE WHEN ${INBOX_DRAFT} THEN NULL ELSE ?6 END,
      CASE WHEN ${INBOX_DRAFT} THEN NULL ELSE 'gone' END
    WHERE NOT EXISTS (SELECT 1 FROM topic_reviews WHERE write_id = ?3)
    RETURNING id, outcome`)
    .bind(w.path, w.team, w.id, w.action, w.commit || null, iso(now)).first();
}

/**
 * The answers of the questions reviews changed, reset: of each ended review with `stale` paths
 * and no `reset_at`, once D1 has each path's new question (its compile, else the backfill would
 * ask the old one), the path's rows of thread_areas and its key of labels.subtopics on its
 * parent's threads, in one batch with `reset_at`. Unasked, the backfill (src/topicbackfill.js)
 * asks them again, under its daily cap. Done after the review ended, so no write of it follows.
 * RESETS_PER_RUN a run, the runs taking turns by `now` (the run's scheduled time), as
 * src/topicconfirm.js `confirmFollowedDrafts` does: a row whose question never compiles (a
 * person changed it since, or removed the draft) waits its turn and takes no other's, until it
 * is REVIEW_WITHIN_MS old.
 */
export async function resetStaleAnswers(env, now = Date.now()) {
  const { results: all } = await env.DB.prepare(`SELECT id, team, stale FROM topic_reviews
    WHERE stale IS NOT NULL AND reset_at IS NULL AND ended_at IS NOT NULL AND ended_at >= ?
    ORDER BY id`).bind(iso(now - REVIEW_WITHIN_MS)).all();
  const rows = all || [];
  const from = rows.length > RESETS_PER_RUN
    ? (Math.floor(now / RUN_MS) * RESETS_PER_RUN) % rows.length : 0;
  const results = [...rows.slice(from), ...rows.slice(0, from)].slice(0, RESETS_PER_RUN);
  let reset = 0;
  for (const r of results) {
    const stale = parse(r.stale, []);
    // eslint-disable-next-line no-await-in-loop
    const compiled = await Promise.all(stale.map((s) => env.DB.prepare(`SELECT 1 FROM areas
      WHERE team = ? AND id = ? AND what = ?`).bind(r.team, s.path, s.what).first()));
    if (stale.length && compiled.every(Boolean)) {
      const at = iso(now);
      const mine = (id, when) => `EXISTS (SELECT 1 FROM topic_reviews WHERE id = ${id} AND reset_at = ${when})`;
      // eslint-disable-next-line no-await-in-loop
      await env.DB.batch([
        env.DB.prepare('UPDATE topic_reviews SET reset_at = ? WHERE id = ? AND reset_at IS NULL')
          .bind(at, r.id),
        ...stale.flatMap((s) => [
          env.DB.prepare(`DELETE FROM thread_areas WHERE area = ?1 AND ${mine('?2', '?3')}`)
            .bind(s.path, r.id, at),
          env.DB.prepare(`UPDATE labels SET subtopics = json_remove(subtopics, ?1)
            WHERE thread IN (SELECT thread FROM thread_areas WHERE area = ?2)
              AND json_type(subtopics, ?1) IS NOT NULL AND ${mine('?3', '?4')}`)
            .bind(`$."${s.path}"`, parentOf(s.path), r.id, at),
        ]),
      ]);
      reset += 1;
    }
  }
  return reset;
}

/**
 * The cron's reviews: the sweep, the answers of the questions reviews changed reset, then up to
 * REVIEWS_PER_RUN new ones started (a write whose draft is gone counts none).
 */
export async function runReviews(env, now = Date.now()) {
  if (!env.DB || !env.AGENTS || !env.AGENT_MODEL || modelProblem(env)) {
    return { skipped: 'agents off' };
  }
  const swept = await sweepReviews(env, now);
  const reset = await resetStaleAnswers(env, now);
  let started = 0;
  let gone = 0;
  for (const w of await dueReviews(env, now)) {
    if (started >= REVIEWS_PER_RUN) {
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    const row = await startReview(env, w, now);
    if (row && row.outcome) {
      gone += 1;
    } else if (row) {
      // eslint-disable-next-line no-await-in-loop
      await submit(env, {
        id: row.id, team: w.team, path: w.path, action: w.action, commit_id: w.commit,
      }, now);
      started += 1;
    }
  }
  return {
    ...swept, reset, started, ...(gone ? { gone } : {}),
  };
}

// ---- the Topics page ----------------------------------------------------------------------

/**
 * The reviews, for the Topics page: `${team}\0${path}` → the latest review of the draft now at
 * `path` (`now_path`, else the path reviewed): `{ state: 'open' | outcome, changed, commit, at,
 * note, from }`, `from` the path it was reviewed at when it moved; and for a draft that moved, the
 * cron's counts (`found`), which src/topicdrafts.js `foundTopics` has by the path it wrote.
 */
export async function reviewedTopics(env) {
  const { results } = await env.DB.prepare(`SELECT r.id, r.team, r.path, r.now_path, r.outcome,
      r.ended_at, r.started_at, r.note, r.changed, r.agent_commit, c.threads, c.customers, w.done_at
    FROM topic_reviews r LEFT JOIN topic_centres c ON c.path = r.now_path
      LEFT JOIN topic_writes w ON w.id = r.write_id
    WHERE r.outcome IS NOT 'gone' ORDER BY r.id`).all().catch(() => ({ results: [] }));
  const out = new Map();
  for (const r of results || []) {
    const at = r.now_path || r.path;
    out.set(`${r.team}\u0000${at}`, {
      state: r.ended_at ? r.outcome : 'open',
      changed: parse(r.changed, []),
      commit: r.agent_commit || null,
      at: r.ended_at || r.started_at,
      note: r.note || null,
      ...(r.now_path && r.now_path !== r.path ? { from: r.path } : {}),
      ...(r.now_path && r.threads !== null && r.threads !== undefined ? {
        found: {
          threads: Number(r.threads) || 0, customers: Number(r.customers) || 0, at: r.done_at,
        },
      } : {}),
    });
  }
  return out;
}
