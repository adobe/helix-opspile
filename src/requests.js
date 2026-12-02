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
import { PLATFORMS } from './platforms.js';
import { announceRequest } from './requestkeys.js';

/**
 * Channel assignment requests (migration 0028). A team manager does not assign channels: they
 * ask the admin team to, "assign channel X to team Y", with a note. The admin team confirms a
 * request, which runs the manual assignment of src/admin.js (`assign`: the channel moves to
 * the team, or is shared with it when another team holds it), or declines it with a reason.
 * The manager may withdraw an open request. One request per channel and team is open at a
 * time; decided ones stay, so the manager sees the outcome.
 *
 * A request may ask for a move (`move`, migration 0071): confirmed, the channel is filed under the
 * team even when another team holds it, instead of being shared with it. The thread agent files
 * those from its sidebar, for the person who asked there (src/agent/channelrequest.js), with the
 * thread whose sidebar it was (`thread`).
 *
 * This module keeps the rows; src/admin.js routes them and confirms.
 */

export const OUTCOMES = ['moved', 'shared', 'assigned'];
const MAX_NOTE = 500;
const LIMIT = 100;
/** How long a claim waits for its confirm to say what came of it, before the cron settles it. */
export const CLAIM_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const clean = (v, n = 200) => String(v ?? '').trim().slice(0, n);
const stamp = (me) => [me.email || String(me.id), me.name || null, new Date().toISOString()];

/** The pattern of a channel's manual assignment (src/admin.js `assign`): its id, whole. */
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const manualPattern = (channelId) => `^${escapeRe(channelId)}$`;

const SELECT = `SELECT r.*, c.tenant, c.name, c.group_name, c.shared,
    (SELECT th.team FROM threads th WHERE th.source = r.source AND th.channel_id = r.channel_id
      ORDER BY th.any_at DESC LIMIT 1) AS filed_team,
    (SELECT th.org FROM threads th WHERE th.source = r.source AND th.channel_id = r.channel_id
      ORDER BY th.any_at DESC LIMIT 1) AS filed_org,
    (SELECT COUNT(*) FROM threads th WHERE th.source = r.source
      AND th.channel_id = r.channel_id) AS threads,
    (SELECT o.name FROM orgs o JOIN threads th ON th.org = o.slug WHERE th.source = r.source
      AND th.channel_id = r.channel_id LIMIT 1) AS org_name
  FROM channel_requests r
  LEFT JOIN channels c ON c.source = r.source AND c.channel_id = r.channel_id
    AND c.tenant = (SELECT MIN(tenant) FROM channels x WHERE x.source = r.source
      AND x.channel_id = r.channel_id)`;

/** A request row as the API answers it: the channel as the admin pages show channels. */
function shape(r) {
  return {
    id: r.id,
    team: r.team,
    note: r.note,
    status: r.status,
    requestedBy: { email: r.requested_by, name: r.requested_name },
    requestedAt: r.requested_at,
    decidedBy: r.decided_by ? { email: r.decided_by, name: r.decided_name } : null,
    decidedAt: r.decided_at,
    reason: r.reason,
    outcome: r.outcome,
    move: Boolean(r.move),
    thread: r.thread || null,
    channel: {
      source: r.source,
      tenant: r.tenant || null,
      channelId: r.channel_id,
      name: r.name || null,
      groupName: r.group_name || null,
      shared: Boolean(r.shared),
      team: r.filed_team || null,
      org: r.filed_org || null,
      orgName: r.org_name || null,
      threads: r.threads || 0,
    },
  };
}

/** One request, shaped, or null. */
export async function getRequest(env, id) {
  const r = await env.DB.prepare(`${SELECT} WHERE r.id = ?`).bind(Number(id) || 0).first();
  return r ? shape(r) : null;
}

/**
 * Requests, the open ones first (oldest first: who waited longest), then the decided ones,
 * latest first. `teams` (slugs) limits them to those teams, `status` to open or decided ones,
 * `channel` (`{ source, channelId }`) to that channel's.
 */
export async function listRequests(env, {
  teams = null, status = null, channel = null, limit = LIMIT,
} = {}) {
  const where = [];
  const args = [];
  if (channel) {
    where.push('r.source = ? AND r.channel_id = ?');
    args.push(channel.source, channel.channelId);
  }
  if (teams) {
    where.push('r.team IN (SELECT value FROM json_each(?))');
    args.push(JSON.stringify(teams));
  }
  if (status === 'open') {
    where.push("r.status = 'open'");
  } else if (status === 'decided') {
    where.push("r.status != 'open'");
  }
  const { results } = await env.DB.prepare(`${SELECT}
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY r.status = 'open' DESC,
      CASE WHEN r.status = 'open' THEN r.requested_at END ASC,
      COALESCE(r.decided_at, r.requested_at) DESC, r.id DESC
    LIMIT ?`).bind(...args, limit).all();
  return (results || []).map(shape);
}

/** How many requests are open, of `teams` (slugs) or of every team. */
export async function openCount(env, teams = null) {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM channel_requests WHERE status = 'open'
    AND (?1 IS NULL OR team IN (SELECT value FROM json_each(?1)))`)
    .bind(teams ? JSON.stringify(teams) : null).first();
  return r ? r.n : 0;
}

/**
 * POST /api/admin/requests `{ team, source, channelId, note? }`: asks the admin team to put a
 * channel in a team's inbox. Refused for a channel opspile has not seen, one that is in the
 * team's inbox already, and when the same request is open (409, with that request). With `move`
 * (the agent's, src/agent/channelrequest.js; not from the API) it asks to file the channel under
 * the team, refused only when it is filed there already; `thread` is the entry whose sidebar
 * asked.
 */
export async function createRequest(env, me, body, { move = false, thread = null } = {}) {
  const team = clean(body.team);
  const channelId = clean(body.channelId);
  const source = clean(body.source);
  const note = clean(body.note, MAX_NOTE) || null;
  if (!team || !channelId || !PLATFORMS.includes(source)) {
    return json({ error: `give a team, a channelId and its source (${PLATFORMS.join(', ')})` }, 400);
  }
  if (!await env.DB.prepare('SELECT 1 FROM teams WHERE slug = ?').bind(team).first()) {
    return json({ error: 'no such team' }, 404);
  }
  const seen = await env.DB.prepare(`SELECT 1 FROM channels WHERE source = ?1 AND channel_id = ?2
    UNION SELECT 1 FROM threads WHERE source = ?1 AND channel_id = ?2 LIMIT 1`)
    .bind(source, channelId).first();
  if (!seen) {
    return json({ error: 'the inbox has not seen this channel' }, 404);
  }
  // A move is for a channel filed elsewhere: one only shared with the team can still move to it.
  const here = await env.DB.prepare(`SELECT 1 FROM threads WHERE source = ?1 AND channel_id = ?2
      AND team = ?3
    UNION SELECT 1 FROM channel_teams WHERE source = ?1 AND channel_id = ?2 AND team = ?3
      AND NOT ?4 LIMIT 1`)
    .bind(source, channelId, team, move ? 1 : 0).first();
  if (here) {
    return json({
      error: move ? 'this channel is filed under the team already' : 'this channel is in the team\'s inbox already',
    }, 409);
  }
  const [by, name, at] = stamp(me);
  const row = await env.DB.prepare(`INSERT INTO channel_requests (source, channel_id, team, note,
      requested_by, requested_name, requested_at, move, thread) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING RETURNING id`)
    .bind(source, channelId, team, note, by, name, at, move ? 1 : 0, thread).first();
  if (!row) {
    const open = await env.DB.prepare(`SELECT id FROM channel_requests WHERE source = ?
      AND channel_id = ? AND team = ? AND status = 'open'`).bind(source, channelId, team).first();
    return json({
      error: 'this channel is requested for the team already', request: open && await getRequest(env, open.id),
    }, 409);
  }
  console.log(JSON.stringify({
    route: 'admin', request: 'created', by: me.id, id: row.id, team, move, via: thread ? 'agent' : 'page',
  }));
  await announceRequest(env, 'channel', row.id);
  return json({ ok: true, request: await getRequest(env, row.id) });
}

/**
 * Closes an open request: `confirmed` (with its `outcome`), `declined` (with a `reason`) or
 * `withdrawn`. Returns the request as it is now, and whether this call closed it (`closed`):
 * false when someone else decided it first.
 */
export async function closeRequest(env, me, id, { status, reason = null, outcome = null }) {
  const [by, name, at] = stamp(me);
  const { meta } = await env.DB.prepare(`UPDATE channel_requests SET status = ?, reason = ?,
      outcome = ?, decided_by = ?, decided_name = ?, decided_at = ?
    WHERE id = ? AND status = 'open'`)
    .bind(status, reason, outcome, by, name, at, Number(id)).run();
  console.log(JSON.stringify({
    route: 'admin', request: status, by: me.id, id: Number(id), outcome, closed: meta.changes > 0,
  }));
  return { closed: meta.changes > 0, request: await getRequest(env, id) };
}

/** What came of confirmed request `id`, once the assignment is done: the request as it is now. */
export async function recordOutcome(env, id, outcome) {
  await env.DB.prepare('UPDATE channel_requests SET outcome = ? WHERE id = ?')
    .bind(outcome, Number(id)).run();
  return getRequest(env, id);
}

/**
 * Claims open request `id` as confirmed: whether this call did, or someone decided it first. The
 * assignment follows; `recordOutcome` says what came of it, and `reopenRequest` what did when it
 * did not finish.
 */
export async function claimRequest(env, me, id) {
  const [by, name, at] = stamp(me);
  const { meta } = await env.DB.prepare(`UPDATE channel_requests SET status = 'confirmed',
      decided_by = ?, decided_name = ?, decided_at = ? WHERE id = ? AND status = 'open'`)
    .bind(by, name, at, Number(id)).run();
  return meta.changes > 0;
}

/**
 * Settles request `id` (of channel `channelId`), claimed for an assignment that did not finish
 * (it failed, or its confirm died half way: `sweepClaims`), by what happened, in one batch that
 * looks the assignment up itself: the channel is assigned to the team or shared with it by hand,
 * so the request is confirmed, `assigned`; else it is open again, or, if a manager asked again
 * meanwhile, that request stands and this one is withdrawn: it did nothing. Each statement is
 * `WHERE status = 'confirmed' AND outcome IS NULL`: a request whose confirm said what came of it
 * stays as it is. docs/models/ClaimThenAct.tla.
 */
export async function reopenRequest(env, id, channelId) {
  const claimed = 'id = ?1 AND status = \'confirmed\' AND outcome IS NULL';
  await env.DB.batch([
    env.DB.prepare(`UPDATE channel_requests SET outcome = 'assigned' WHERE ${claimed}
      AND (EXISTS (SELECT 1 FROM rules WHERE target = 'team' AND field = 'channel_id'
          AND pattern = ?2 AND value = channel_requests.team)
        OR EXISTS (SELECT 1 FROM channel_teams t WHERE t.source = channel_requests.source
          AND t.channel_id = channel_requests.channel_id AND t.team = channel_requests.team))`)
      .bind(Number(id), manualPattern(channelId)),
    env.DB.prepare(`UPDATE OR IGNORE channel_requests SET status = 'open', decided_by = NULL,
        decided_name = NULL, decided_at = NULL WHERE ${claimed}`).bind(Number(id)),
    env.DB.prepare(`UPDATE channel_requests SET status = 'withdrawn' WHERE ${claimed}`)
      .bind(Number(id)),
  ]);
  return getRequest(env, id);
}

/**
 * The cron's: the requests claimed over CLAIM_MS ago whose confirm never said what came of it (the
 * isolate went half way, or D1 failed it and its reopening too), settled as the confirm would have
 * (`reopenRequest`). A confirm takes seconds, so none of these is still running. Claims of over a
 * day ago are left as they are: the sweep runs every twenty minutes.
 */
export async function sweepClaims(env, now = Date.now()) {
  const { results } = await env.DB.prepare(`SELECT id, channel_id FROM channel_requests
    WHERE status = 'confirmed' AND outcome IS NULL AND decided_at < ? AND decided_at > ?
    ORDER BY id LIMIT ?`)
    .bind(new Date(now - CLAIM_MS).toISOString(), new Date(now - DAY_MS).toISOString(), LIMIT)
    .all();
  for (const r of results || []) {
    // eslint-disable-next-line no-await-in-loop
    const request = await reopenRequest(env, r.id, r.channel_id);
    // eslint-disable-next-line no-await-in-loop
    await announceRequest(env, 'channel', r.id);
    console.log(JSON.stringify({
      route: 'cron', request: 'claim settled', id: r.id, status: request && request.status,
    }));
  }
  return { settled: (results || []).length };
}

/**
 * After the admin team assigned a channel to a team directly (not from a request), the open
 * requests for it are confirmed with it.
 */
export async function settleRequests(env, me, { channelId, team, outcome }) {
  const [by, name, at] = stamp(me);
  await env.DB.prepare(`UPDATE channel_requests SET status = 'confirmed', outcome = ?,
      decided_by = ?, decided_name = ?, decided_at = ?
    WHERE channel_id = ? AND team = ? AND status = 'open'`)
    .bind(outcome, by, name, at, channelId, team).run();
}

/**
 * After a rule moved channels (`moves`, src/refile.js), the open requests for them are confirmed:
 * they are in those teams' inboxes now. One statement, however many channels moved.
 */
export async function settleMoved(env, me, moves) {
  if (!moves.length) {
    return;
  }
  const [by, name, at] = stamp(me);
  await env.DB.prepare(`UPDATE channel_requests SET status = 'confirmed', outcome = 'moved',
      decided_by = ?, decided_name = ?, decided_at = ?
    WHERE status = 'open' AND channel_id || char(0) || team IN (SELECT value FROM json_each(?))`)
    .bind(by, name, at, JSON.stringify(moves
      .map((m) => `${m.channel.channelId}\u0000${m.to.team}`)))
    .run();
}

/** What a manual assignment's answer (src/admin.js `assign`) did, as a request's outcome. */
export function outcomeOf(answer) {
  if (answer.shared) {
    return 'shared';
  }
  return answer.moves && answer.moves.length ? 'moved' : 'assigned';
}
