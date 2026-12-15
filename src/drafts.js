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

import { json } from './http.js';
import { linkedMessage, messageRef } from './messagelinks.js';
import { notifyRoom } from './notify.js';
import { cleanSources, lookAt, sourcesOf } from './sources.js';
import { draftFileResponse, filesOf, savedFiles } from './draftfiles.js';
import { PUBLIC_NOW } from './follows.js';
import { underTopic, UNCOUNTED_TOPICS } from './areas.js';
import { targetOf, translateDraft } from './translate.js';
import {
  AGENT_EMAIL, changeOf, keepForUndo, recordDraftEvent, textHash, undoneDiscard,
} from './draftevents.js';
import { NAME } from './personsql.js';

/**
 * Shared drafts: an inbox entry carries at most one unsent reply, which everyone in the teams
 * that follow the channel (the one it is filed under, and those it is shared with) sees and
 * can change, send or discard. A draft is keyed by the entry
 * (a re-threaded group's first thread), and its `updated_at` is its version: a save or a
 * discard names the version it starts from, so nobody overwrites a colleague's newer draft
 * without seeing it first.
 */

/** The person drafts by thread agents are saved as (src/agent/tools.js agentPerson). */
export { AGENT_EMAIL };

const MAX_TEXT = 8000;
const MAX_MENTIONS = 20;
const PREVIEW = 140;

/**
 * The entry a thread key belongs to: its key, the team it is filed under, every team whose
 * inbox has it (a shared channel's too), and every member thread.
 */
/**
 * SQL, `?1` the thread: `WITH t AS (the thread, `k` its entry's key) SELECT t.*, shares, follows`
 * (the teams its channel is shared with, as JSON, in `sharesOf`'s order, and the teams that
 * follow a technology the entry shows, an area it is in, or a customer whose people posted in it
 * when it is public, in `followingTeams`'), for
 * `entryFields`; more columns may follow, then `FROM t`.
 */
export const ENTRY_ROW = `WITH t AS (SELECT thread, org, team, logical_thread, source, tenant,
      channel_id, COALESCE(logical_thread, thread) AS k FROM threads WHERE thread = ?1)
  SELECT t.*, (SELECT json_group_array(c.team ORDER BY c.added_at, c.team) FROM channel_teams c
      WHERE c.source = t.source AND c.channel_id = t.channel_id) AS shares,
    (SELECT json_group_array(team) FROM (SELECT f.team FROM threads x
      JOIN thread_tech g ON g.thread = x.thread JOIN team_follows f ON f.tech = g.tech
      WHERE (x.thread = t.k OR x.logical_thread = t.k) AND x.kind = 'channel'
      UNION SELECT f.team FROM threads x
      JOIN thread_areas a ON a.thread = x.thread
      JOIN team_follows_by f ON f.kind = 'area' AND ${underTopic('a.area', 'f.target')}
      WHERE (x.thread = t.k OR x.logical_thread = t.k) AND x.kind = 'channel'
        AND a.area NOT IN (${UNCOUNTED_TOPICS})
      UNION SELECT r.value FROM threads x
      JOIN thread_orgs o ON o.thread = x.thread AND o.role = 'customer' AND o.dismissed_at IS NULL
        AND ${PUBLIC_NOW('o')}
      JOIN rules r ON r.target = 'follow' AND r.field = 'org' AND r.pattern = '^' || o.org || '$'
      WHERE (x.thread = t.k OR x.logical_thread = t.k) AND x.kind = 'channel' ORDER BY 1))
      AS follows`;

/** An entry from an `ENTRY_ROW` row, without its members' keys. */
export function entryFields(row) {
  return {
    key: row.k,
    org: row.org,
    team: row.team,
    // The channel and the thread, for who may work it (src/shares.js, `mayWork`).
    source: row.source,
    tenant: row.tenant,
    channel_id: row.channel_id,
    thread: row.thread,
    // Every team whose inbox has it (`teamsOf`): the one it is filed under, then the shares,
    // then the teams that follow a technology it shows.
    teams: [...new Set([row.team, ...JSON.parse(row.shares || '[]'),
      ...JSON.parse(row.follows || '[]')].filter(Boolean))],
    // The teams that follow a technology it shows (src/follows.js): its agent has their
    // knowledge bases as a shared channel's.
    follows: JSON.parse(row.follows || '[]'),
  };
}

export async function entryOf(env, key) {
  // In one round trip: the thread, its group's members and the teams its channel is shared
  // with (as `teamsOf` has them), which were three in a row.
  const row = key && await env.DB.prepare(`${ENTRY_ROW},
      (SELECT json_group_array(m.thread) FROM threads m
        WHERE m.thread = t.k OR m.logical_thread = t.k) AS members
    FROM t`).bind(String(key)).first();
  if (!row) {
    return null;
  }
  return {
    ...entryFields(row),
    keys: [...new Set([row.k, row.thread, ...JSON.parse(row.members || '[]')])],
  };
}

const mentionsOf = (raw) => {
  try {
    return JSON.parse(raw || '[]');
  } catch {
    return [];
  }
};

const shape = (r) => ({
  thread: r.thread,
  body: r.body,
  mentions: mentionsOf(r.mentions),
  sources: sourcesOf(r.sources),
  // Pictures that go with it when it is sent (src/draftfiles.js).
  files: filesOf(r.files),
  by: { id: r.person, name: r.name || null },
  // Who saved its first version (src/draftevents.js).
  origin: r.origin ?? null,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

/** The drafts on any of these threads, keyed by thread. */
export async function draftsFor(env, keys) {
  const list = [...new Set(keys || [])];
  if (!list.length) {
    return new Map();
  }
  // Who saved it, as their card names them: a row without a name is not "someone".
  const { results } = await env.DB.prepare(`SELECT d.*, ${NAME('p.id')} AS name FROM drafts d
    LEFT JOIN people p ON p.id = d.person
    WHERE d.thread IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(list)).all();
  return new Map((results || []).map((r) => [r.thread, shape(r)]));
}

/** The newest draft on any of these threads (an entry has one, unless groups changed). */
export function draftOf(drafts, keys) {
  return keys.map((k) => drafts.get(k)).filter(Boolean)
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0] || null;
}

/** What the inbox list needs: who, when, and the start of the text. */
export const draftSummary = (d) => d && ({
  by: d.by,
  updated_at: d.updated_at,
  preview: d.body.length > PREVIEW ? `${d.body.slice(0, PREVIEW - 1)}…` : d.body,
});

const conflict = (current) => json({
  error: `${current.by.name || 'Someone'} changed this draft meanwhile`,
  conflict: true,
  draft: current,
}, 409);

/** Picked @-mentions as the composer sends them to /api/post: `{ id, name }`. */
const cleanMentions = (list) => (Array.isArray(list) ? list : [])
  .filter((m) => m && m.id && m.name)
  .slice(0, MAX_MENTIONS)
  .map((m) => ({ id: String(m.id).slice(0, 100), name: String(m.name).slice(0, 200) }));

/** A version that sorts after the one it replaces, even within the same millisecond. */
function nextVersion(previous) {
  const now = new Date();
  if (previous && now.toISOString() <= previous) {
    return new Date(Date.parse(previous) + 1).toISOString();
  }
  return now.toISOString();
}

/** The latest text the first author of `draft` saved (null when the draft is gone). */
async function originBody(env, draft) {
  if (!draft) {
    return null;
  }
  const row = await env.DB.prepare('SELECT origin_body FROM drafts WHERE thread = ? AND updated_at = ?')
    .bind(draft.thread, draft.updated_at).first();
  return row ? row.origin_body : null;
}

/**
 * GET /api/draft?thread=…: the entry's draft, or null.
 */
export async function getDraft(env, key, canSee) {
  const e = await entryOf(env, key);
  if (!e || !await canSee(e.teams, e)) {
    return json({ error: 'not found' }, 404);
  }
  return json({ draft: draftOf(await draftsFor(env, e.keys), e.keys) });
}

/**
 * GET /api/draft/file?thread=&id=: a file of the entry's draft (src/draftfiles.js).
 */
export async function getDraftFile(env, key, id, canSee) {
  const e = await entryOf(env, key);
  if (!e || !await canSee(e.teams, e)) {
    return json({ error: 'not found' }, 404);
  }
  return draftFileResponse(env, draftOf(await draftsFor(env, e.keys), e.keys), id);
}

/**
 * PUT /api/draft `{ thread, text, mentions?, sources?, files?, base }`: saves the entry's draft
 * as the signed-in person. `base` is the `updated_at` of the draft the text was written from
 * (null if there was none); if the draft is no longer that version, nothing is saved and the
 * answer is 409 with the current draft, or null when it is gone. `sources` (src/sources.js)
 * replaces the draft's; left out, they stay, as when a person edits the text. `files`, the ids
 * of the draft's files to keep (src/draftfiles.js), takes the others off; left out, they stay.
 * `added` are files stored for it just now (the agent's, `storeDraftFile`), after those.
 */
export async function saveDraft(env, me, request, inTeam, { added = [] } = {}) {
  const {
    thread: key, text, mentions, sources, files: keep, base = null,
  } = request || {};
  const body = String(text || '');
  if (!body.trim() || body.length > MAX_TEXT) {
    return json({ error: 'write something to save (up to 8000 characters)' }, 400);
  }
  const given = sources === undefined ? null : cleanSources(sources);
  if (given?.error) {
    return json({ error: given.error }, 400);
  }
  const e = await entryOf(env, key);
  if (!e || !await inTeam(e.teams, e)) {
    return json({ error: 'not found' }, 404);
  }
  const current = draftOf(await draftsFor(env, e.keys), e.keys);
  if (current && current.updated_at !== base) {
    return conflict(current);
  }
  // Written from a draft that is gone: it was discarded or sent, which is a change like any other.
  if (!current && base) {
    return json({
      error: 'This draft was discarded or sent meanwhile', conflict: true, draft: null,
    }, 409);
  }
  // Undo of a discard saves the same text again: the draft goes on as the one it was, its
  // pictures too.
  const undone = current ? null : await undoneDiscard(env, me, e.keys, body);
  const pictures = savedFiles(current?.files || undone?.files || [], keep, added);
  if (pictures.error) {
    return json({ error: pictures.error }, 400);
  }
  const version = nextVersion(current && current.updated_at);
  const picked = JSON.stringify(cleanMentions(mentions));
  const cited = JSON.stringify(given ? given.sources : (current?.sources || []));
  const attached = JSON.stringify(pictures.files);
  // Who saved the first version, and the latest text they saved: what is sent is compared with it.
  const origin = undone?.origin ?? current?.origin ?? me.id;
  const created = undone?.draft || current?.created_at || version;
  let changes;
  if (current && current.thread === e.key) {
    ({ meta: { changes } } = await env.DB.prepare(`UPDATE drafts SET body = ?, mentions = ?,
        sources = ?, files = ?, person = ?, updated_at = ?,
        origin_body = CASE WHEN origin = ? THEN ? ELSE origin_body END
      WHERE thread = ? AND updated_at = ?`)
      .bind(body, picked, cited, attached, me.id, version, me.id, body, e.key, current.updated_at)
      .run());
  } else {
    // A draft saved under a thread that has since been folded into a group moves to the
    // group's key. One that comes back by an Undo is still compared with its origin's text.
    let proposed = body;
    if (origin !== me.id) {
      proposed = undone ? undone.origin_body ?? body : await originBody(env, current);
    }
    if (current) {
      await env.DB.prepare('DELETE FROM drafts WHERE thread = ? AND updated_at = ?')
        .bind(current.thread, current.updated_at).run();
    }
    ({ meta: { changes } } = await env.DB.prepare(`INSERT INTO drafts (thread, body, mentions,
        sources, files, person, created_at, updated_at, origin, origin_body)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (thread) DO NOTHING`)
      .bind(e.key, body, picked, cited, attached, me.id, created, version, origin, proposed)
      .run());
  }
  if (!changes) {
    // Somebody else saved in between.
    return conflict(draftOf(await draftsFor(env, e.keys), e.keys) || current);
  }
  await recordDraftEvent(env, e, {
    action: 'saved', draft: created, version, person: me.id, origin,
  });
  // At most one draft per entry.
  await env.DB.prepare(`DELETE FROM drafts WHERE thread IN (SELECT value FROM json_each(?))
    AND thread != ?`).bind(JSON.stringify(e.keys), e.key).run();
  await notifyRoom(env, e.teams, { type: 'draft', thread: e.key });
  const draft = draftOf(await draftsFor(env, [e.key]), [e.key]);
  return json({ ok: true, draft });
}

/**
 * DELETE /api/draft `{ thread, base? }`: discards the entry's draft. With `base`, only that
 * version: a colleague's newer draft is kept (409). Sending a reply uses this too, with `sent`:
 * `{ how, text }`, how it went out (`me`, `app`, `agent`) and what was sent, which records the
 * draft as sent rather than discarded (src/draftevents.js).
 */
export async function discardDraft(env, me, request, inTeam, { sent = null } = {}) {
  const { thread: key, base = null } = request || {};
  const e = await entryOf(env, key);
  if (!e || !await inTeam(e.teams, e)) {
    return json({ error: 'not found' }, 404);
  }
  const current = draftOf(await draftsFor(env, e.keys), e.keys);
  if (!current) {
    return json({ ok: true, discarded: false });
  }
  if (base && current.updated_at !== base) {
    return conflict(current);
  }
  // What its origin proposed: what a sent draft is compared with, and what an Undo of a
  // discard by somebody else needs to compare it with once it is back.
  const proposed = sent || current.origin !== me.id ? await originBody(env, current) : null;
  const { meta: { changes } } = await env.DB.prepare(`DELETE FROM drafts
    WHERE thread IN (SELECT value FROM json_each(?)) AND (? IS NULL OR updated_at = ?)`)
    .bind(JSON.stringify(e.keys), base, base).run();
  if (changes) {
    await recordDraftEvent(env, e, {
      action: sent ? 'sent' : 'discarded',
      draft: current.created_at,
      version: current.updated_at,
      how: sent ? sent.how : null,
      person: me.id,
      origin: current.origin,
      changed: sent ? changeOf(proposed ?? current.body, sent.text) : null,
      hash: sent ? null : await textHash(current.body),
      // A discard keeps its pictures for an Undo.
      files: sent ? null : current.files,
    });
    if (!sent && proposed != null && proposed !== current.body) {
      await keepForUndo(env, e, current.created_at, proposed);
    }
    await notifyRoom(env, e.teams, { type: 'draft', thread: e.key });
  }
  return json({ ok: true, discarded: Boolean(changes), draft: current });
}

/**
 * GET /api/draft/translation?thread=&to=: the entry's draft translated into `to` (a BCP 47 tag,
 * the reader's language; src/translate.js `translateDraft`), for whoever sees the entry:
 * `{ to, draft: { for, from, text } | null, failed }`, `for` the version it is of, `from` the
 * language it is written in, `text` null when it is in `to` already. The draft is sent as
 * written: the translation is only for reading it.
 */
export async function draftTranslation(env, key, tag, canSee) {
  const to = targetOf(tag);
  if (!to) {
    return json({ error: 'to must be a language' }, 400);
  }
  const e = await entryOf(env, key);
  if (!e || !await canSee(e.teams, e)) {
    return json({ error: 'not found' }, 404);
  }
  const draft = draftOf(await draftsFor(env, e.keys), e.keys);
  const made = draft && await translateDraft(env, { key: draft.thread, body: draft.body }, to);
  return json({
    to: to.lang,
    draft: made ? { for: draft.updated_at, from: made.from, text: made.text } : null,
    failed: Boolean(draft) && !made,
  });
}

/**
 * GET /api/draft/source?thread=&url=: how the inbox can show one of the sources of the entry's
 * draft (src/sources.js). Any other address is not fetched. A Slack or Teams message is not
 * fetched either: it is the message as opspile has it (`view: 'message'`, src/messagelinks.js),
 * which the inbox shows as it shows a message link, else nothing (the platform's page needs
 * the viewer signed in there, which a frame is not).
 */
export async function draftSource(env, key, address, canSee, { own, fetchImpl } = {}) {
  const e = await entryOf(env, key);
  if (!e || !await canSee(e.teams, e)) {
    return json({ error: 'not found' }, 404);
  }
  const draft = draftOf(await draftsFor(env, e.keys), e.keys);
  if (!draft?.sources.some((s) => s.url === address)) {
    return json({ error: 'not a source of this draft' }, 404);
  }
  const ref = messageRef(address);
  if (ref) {
    const message = await linkedMessage(env, address, { near: e, canSee });
    const where = ref.source === 'teams' ? 'Teams' : 'Slack';
    return json(message ? { view: 'message', url: address, message } : {
      view: 'none',
      url: address,
      reason: `The inbox does not have this ${where} message, or it is not yours to see.`,
    });
  }
  return json(await lookAt(address, { own, fetchImpl }));
}
