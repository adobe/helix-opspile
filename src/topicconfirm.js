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
 * Any follow confirms a draft (docs/ARCHITECTURE.md, "Labels and facts"; the design is
 * docs/TOPIC-TAXONOMY.md). A person's or a team's follow of a draft topic (src/follows.js lets it)
 * has the inbox write `status: confirmed` and `confirmed: { by, at, via: follow }` into the file
 * the taxonomy picks for the path (src/areas.js `TOPIC_ROWS`), in whichever team's knowledge base
 * holds it, as whoever followed: the commit names them, whether or not they may write that
 * knowledge base. The write is conditional, from the blob it read: a 409, or the knowledge base
 * unreachable, keeps the follow and leaves the draft followed and not confirmed, and the cron
 * confirms the followed drafts it finds (`confirmFollowedDrafts`). Until the file says confirmed
 * and is compiled, the draft is in no follow's catch. An unfollow undoes nothing; a dismissed or a
 * retired topic is not followed, and a file that is no draft any more is not written
 * (docs/models/TopicConfirm.tla).
 */

import { readText } from './agent/repos.js';
import { writeKnowledge } from './agent/kbwrite.js';
import {
  CONFIRMED, parseArea, TOPIC_ROWS, withAreaFields,
} from './areas.js';
import { PERIOD_MS } from './schedule.js';

export const DRAFT = 'draft';
/** How a follow's confirmation says it came about (`confirmed.via`). */
export const VIA_FOLLOW = 'follow';
/** At most this many followed drafts are confirmed per cron run: each is a commit. */
export const CONFIRMS_PER_RUN = 5;

/**
 * SQL: somebody follows topic path `path` itself, a person or a team (a follow of a path above it
 * catches no draft, and keeps none). What the cron's removal of a stale draft (stage 4 of the
 * design) holds to, in the statement that decides it.
 */
export const FOLLOWED_TOPIC = (path) => `(EXISTS (SELECT 1 FROM person_follows_by f
      WHERE f.kind = 'area' AND f.target = ${path})
    OR EXISTS (SELECT 1 FROM team_follows_by f WHERE f.kind = 'area' AND f.target = ${path}))`;

/**
 * Of `paths`, the drafts that nobody follows (`FOLLOWED_TOPIC`), by the file the taxonomy picks:
 * those the cron may remove once it finds no cluster for them. A Set.
 */
export async function unfollowedDrafts(env, paths) {
  const list = [...new Set([].concat(paths || []).filter(Boolean))];
  if (!env.DB || !list.length) {
    return new Set();
  }
  const { results } = await env.DB.prepare(`SELECT t.id FROM (${TOPIC_ROWS}) t
    WHERE t.id IN (SELECT value FROM json_each(?1)) AND t.status = '${DRAFT}'
      AND NOT ${FOLLOWED_TOPIC('t.id')}`).bind(JSON.stringify(list)).all();
  return new Set((results || []).map((r) => r.id));
}

/** The knowledge bases as the inbox reads and writes them: the preview and tests pass theirs. */
export const KB_IO = {
  read: (env, repo, path) => (env.ARTIFACTS ? readText(env, repo, path, { full: true })
    : { error: 'knowledge bases are not configured' }),
  write: (env, repo, changes, options) => writeKnowledge(env, repo, changes, options),
};

/**
 * Confirms draft topic `path` because `who` (`{ email, name, team?, at? }`: the person who
 * followed, `team` the team they followed for, `at` when) follows it: the file the taxonomy picks
 * for the path, written from the blob it read. What came of it, `{ path, status, team?, by?, at?,
 * via?, commit?, pending? }`: `status` what the file says now (`confirmed`, `dismissed`, …),
 * `pending` for a draft whose write failed (a 409, the knowledge base unreachable: the cron
 * confirms it), or null for a path that is no draft in D1 (nothing to do).
 */
export async function confirmTopic(env, path, who, io = KB_IO) {
  const row = await env.DB.prepare(`SELECT team, path, name, status FROM (${TOPIC_ROWS})
    WHERE id = ?1 AND enabled = 1`).bind(path).first();
  if (!row || row.status !== DRAFT) {
    return null;
  }
  const repo = `kb-team-${row.team}`;
  const log = (outcome, more = {}) => console.log(JSON.stringify({
    route: 'topics', action: 'confirm', path, team: row.team, outcome, ...more,
  }));
  // What the file says: its status, and who confirmed it (named as D1 has them).
  const answer = async (text) => {
    const f = parseArea(row.path, text);
    const c = f?.confirmed;
    const named = c?.by ? await env.DB.prepare('SELECT name FROM people WHERE email = ?')
      .bind(c.by).first('name').catch(() => null) : null;
    return {
      path,
      team: row.team,
      status: f?.status || null,
      ...(c || {}),
      ...(named ? { name: named } : {}),
    };
  };
  const isDraft = (text) => parseArea(row.path, text)?.status === DRAFT;
  let file;
  try {
    file = await io.read(env, repo, row.path);
  } catch (e) {
    file = { error: e.message };
  }
  if (file.error) {
    log('unread', { error: file.error });
    return {
      path, team: row.team, status: DRAFT, pending: true,
    };
  }
  // D1 may be behind the file: confirmed or dismissed since, it is no draft to confirm.
  if (!isDraft(file.text)) {
    return answer(file.text);
  }
  const at = who.at || new Date().toISOString();
  const by = who.email || (who.team ? `team:${who.team}` : 'inbox');
  const name = who.name || who.email || by;
  const title = row.name || path;
  const what = `Confirm the topic ${title} (${path}), followed by ${name}${
    who.team ? ` for ${who.team}` : ''}`;
  let res;
  try {
    res = await io.write(env, repo, [{
      path: row.path,
      content: withAreaFields(file.text, {
        status: CONFIRMED, confirmed: { by, at, via: VIA_FOLLOW },
      }),
      base: file.hash,
    }], {
      message: `${what}\n\nOpspile-Editor: ${name}`,
      by: who.email ? `human:${who.email}` : 'inbox:topics',
      at: new Date().toISOString(),
      ...(who.email ? { author: { name, email: who.email } } : {}),
      logEntry: `**Update**: ${what}`,
      // On their behalf: a follower need not be one who writes this knowledge base.
      staff: true,
    });
  } catch (e) {
    res = { error: e.message };
  }
  if (res.commit) {
    log('confirmed', { commit: res.commit });
    return {
      path, team: row.team, status: CONFIRMED, by, name, at, via: VIA_FOLLOW, commit: res.commit,
    };
  }
  // Another write was first (two tabs, the cron, a person's dismissal): what the file says now.
  log(res.conflict ? 'conflict' : 'failed', { error: res.error || res.conflict || 'unchanged' });
  let now = null;
  try {
    now = await io.read(env, repo, row.path);
  } catch {
    now = null;
  }
  if (now && !now.error && !isDraft(now.text)) {
    return answer(now.text);
  }
  return {
    path, team: row.team, status: DRAFT, pending: true,
  };
}

/**
 * Who confirms followed draft `path` for the cron: whoever followed it first, a person (their
 * address and name) or a team (who followed for it), `{ email, name, team, at }`, or null.
 */
async function firstFollower(env, path) {
  const { results } = await env.DB.prepare(`SELECT * FROM (
      SELECT p.email, p.name, NULL AS team, f.added_at AS at
        FROM person_follows_by f JOIN people p ON p.id = f.person
        WHERE f.kind = 'area' AND f.target = ?1
      UNION ALL SELECT f.added_by, p.name, f.team, f.added_at FROM team_follows_by f
        LEFT JOIN people p ON p.email = f.added_by
        WHERE f.kind = 'area' AND f.target = ?1)
    ORDER BY at, team IS NOT NULL, email LIMIT 1`).bind(path).all();
  return (results || [])[0] || null;
}

/**
 * How often the cron runs this (src/schedule.js, a twenty-minute job): a run's turn. Its slot's
 * minutes in the period do not move a run's scheduled time to another period, so each period's run
 * has a turn of its own, the one after the last.
 */
export const RUN_MS = PERIOD_MS;

/**
 * Cron: the drafts somebody follows that are not confirmed yet (their follow's write failed, or
 * it came while another was being written), CONFIRMS_PER_RUN at most, each as its first follower
 * (`confirmTopic`). `{ confirmed, pending, waiting }`, `waiting` the followed drafts left for the
 * next runs. The runs take turns, by `now` (the run's scheduled time): each takes the next
 * CONFIRMS_PER_RUN by id, from where the run before left off, around and around, so that drafts
 * whose write keeps failing (they stay followed drafts) do not take every run's slots; with only
 * those left, each draft has its turn every ceil(n / CONFIRMS_PER_RUN) runs.
 */
export async function confirmFollowedDrafts(env, {
  limit = CONFIRMS_PER_RUN, io = KB_IO, now = Date.now(),
} = {}) {
  if (!env.DB || (io === KB_IO && !env.ARTIFACTS)) {
    return { skipped: 'no knowledge bases' };
  }
  // Every followed draft's path (a handful: a follow confirms it, mostly at once).
  const { results: all } = await env.DB.prepare(`SELECT t.id FROM (${TOPIC_ROWS}) t
    WHERE t.status = '${DRAFT}' AND t.enabled = 1 AND ${FOLLOWED_TOPIC('t.id')}
    ORDER BY t.id`).all();
  const ids = (all || []).map((r) => r.id);
  const from = ids.length > limit ? (Math.floor(now / RUN_MS) * limit) % ids.length : 0;
  const results = [...ids.slice(from), ...ids.slice(0, from)].slice(0, limit).map((id) => ({ id }));
  const out = { confirmed: [], pending: [], waiting: ids.length - results.length };
  for (const { id } of results) {
    // eslint-disable-next-line no-await-in-loop
    const who = await firstFollower(env, id);
    // eslint-disable-next-line no-await-in-loop
    const res = who ? await confirmTopic(env, id, who, io) : null;
    if (res?.pending) {
      out.pending.push(id);
    } else if (res?.commit) {
      out.confirmed.push(id);
    }
  }
  return out;
}
