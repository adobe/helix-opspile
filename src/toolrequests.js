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
 * Tool requests (migration 0080): while it answers a sidebar message, a thread agent asks for a
 * tool its channel does not have (its `request_tool`, src/agent/toolrequest.js): a switchable
 * tool (src/agent/agenttools.js) or an MCP server (src/agent/mcpclient.js, src/agent/globals.js).
 * The inbox shows the request in the sidebar, under the agent's answer, and whoever decides it
 * grants or denies it there (`approvers`, migration 0146): anyone who may work the thread, but
 * for another team's MCP server that team's managers and the admin team, and for a global server
 * only the admin team switches the admin team; a request of theirs is also a thread of their
 * inbox (src/requestthreads.js, kind `tool`). A personal MCP server (src/agent/personal.js) only
 * its owner grants (`approvers` 'person:<id>'), in the sidebar alone: it is no thread of anyone's
 * inbox, since they are the one who talks to the agent. A grant gives the thread's agent the tool
 * for GRANT_MS, in all its turns, on top of the switches of its team and channel; whoever may work
 * the thread, or decide it, can end it earlier.
 *
 * This file is the record in D1 and its lifecycle, `status`:
 *
 *   pending -> granted -> revoked
 *   pending -> denied
 *
 * A pending request past its deadline is `expired`, and a grant past `expires_at` has `ended`:
 * both read off the clock (`shape`), never written, so nothing has to wake up for them. Every
 * transition names the status it starts from (`WHERE status = …`), so two people who click at
 * once cannot both win.
 */

import { isAdmin, managesTeam } from './roles.js';

export const MAX_REASON = 500;
/** Requests of one thread that may wait at a time. */
export const MAX_OPEN = 5;
const HOUR = 60 * 60 * 1000;
/** How long a person may decide. */
export const DEADLINE_MS = 24 * HOUR;
/** How long a grant lasts. */
export const GRANT_MS = 24 * HOUR;
/** The latest requests of a thread the inbox shows. */
const SHOWN = 50;

/** A team as the agent and the inbox name it: its slug, and its name when that says more. */
export const teamLabel = (slug, name) => `the ops team ${slug}${name && name !== slug ? ` (${name})` : ''}`;

/** Whether `approvers` is a person's ('person:<id>', a personal server's owner): theirs alone. */
export const isPersonApprovers = (approvers) => /^person:\d+$/.test(String(approvers || ''));

/**
 * Who decides a request routed to `approvers` (a team's slug, 'admin', or a person's), as the
 * agent and the inbox say it; anyone who may work the thread for null. `name` is the team's
 * name, or the person's.
 */
export function decidersText(approvers, name = null) {
  if (!approvers) {
    return 'anyone who may work this thread';
  }
  if (approvers === 'admin') {
    return 'the admin team';
  }
  if (isPersonApprovers(approvers)) {
    return name || 'the colleague whose it is';
  }
  return `the managers of ${teamLabel(approvers, name)}, or the admin team`;
}

/**
 * Whether `me` decides a request routed to `approvers`: the admin team, and for a team's slug
 * its managers too, who manage its MCP servers (src/kbaccess.js `mayEdit`); for a person's, they
 * alone, not the admin team: it acts as them. Viewing as someone else, they decide nothing
 * (`decideTool` refuses it), but see what they would.
 */
export function mayApprove(me, approvers) {
  if (!me || !approvers) {
    return false;
  }
  if (isPersonApprovers(approvers)) {
    return !me.readonly && `person:${me.id}` === approvers;
  }
  return approvers === 'admin' ? isAdmin(me) : managesTeam(me, approvers);
}

/** The reason the agent gave, or `{ error }`. */
export function cleanReason(input) {
  const reason = String(input || '').trim();
  if (!reason || reason.length > MAX_REASON) {
    return { error: `say why, for the person who decides (up to ${MAX_REASON} characters)` };
  }
  return { reason };
}

/** A request's status as it stands at `now`: the clock's `expired` and `ended` included. */
function statusAt(r, at) {
  if (r.status === 'pending' && r.deadline <= at) {
    return 'expired';
  }
  if (r.status === 'granted' && r.expires_at <= at) {
    return 'ended';
  }
  return r.status;
}

const who = (id, name) => (id ? { id, name: name || null } : null);

/** A request as the inbox and the agent's code see it. */
const shape = (r, now) => ({
  id: r.id,
  thread: r.thread,
  sidebar: r.sidebar,
  kind: r.kind,
  name: r.name,
  title: r.title,
  about: r.about,
  reason: r.reason,
  // Who decides it: null for whoever may work the thread, else a team's slug, 'admin', or a
  // person's ('person:<id>', a personal server's owner).
  approvers: r.approvers || null,
  status: statusAt(r, now.toISOString()),
  created_at: r.created_at,
  deadline: r.deadline,
  by: who(r.decided_by, r.decider),
  decided_at: r.decided_at,
  expires_at: r.expires_at,
  revoked_by: who(r.revoked_by, r.revoker),
  revoked_at: r.revoked_at,
});

const SELECT = `SELECT r.*, d.name AS decider, v.name AS revoker FROM tool_requests r
  LEFT JOIN people d ON d.id = r.decided_by
  LEFT JOIN people v ON v.id = r.revoked_by`;

/** The request `id`, or null. */
export async function toolRequestOf(env, id, now = new Date()) {
  const row = id && await env.DB.prepare(`${SELECT} WHERE r.id = ?`).bind(String(id)).first();
  return row ? shape(row, now) : null;
}

/** The latest requests of an inbox entry (`keys`: its member threads), oldest first. */
export async function toolRequestsFor(env, keys, now = new Date()) {
  const list = [...new Set((keys || []).filter(Boolean))];
  if (!env.DB || !list.length) {
    return [];
  }
  const { results } = await env.DB.prepare(`SELECT * FROM (${SELECT}
    WHERE r.thread IN (SELECT value FROM json_each(?)) ORDER BY r.created_at DESC, r.id DESC
    LIMIT ${SHOWN}) ORDER BY created_at, id`).bind(JSON.stringify(list)).all();
  return (results || []).map((r) => shape(r, now));
}

/**
 * The request of `thread` for `kind` and `name` that waits or is granted at `now`, or null: the
 * agent does not ask twice.
 */
export async function openRequestFor(env, thread, { kind, name }, now = new Date()) {
  const at = now.toISOString();
  const row = await env.DB.prepare(`${SELECT} WHERE r.thread = ? AND r.kind = ? AND r.name = ?
      AND ((r.status = 'pending' AND r.deadline > ?) OR (r.status = 'granted' AND r.expires_at > ?))
    ORDER BY r.created_at DESC LIMIT 1`).bind(thread, kind, String(name), at, at).first();
  return row ? shape(row, now) : null;
}

/** How many requests of `thread` wait at `now`. */
export async function pendingCount(env, thread, now = new Date()) {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM tool_requests
    WHERE thread = ? AND status = 'pending' AND deadline > ?`)
    .bind(thread, now.toISOString()).first();
  return row ? row.n : 0;
}

const changed = (res) => Boolean(res && res.meta && res.meta.changes);

/**
 * Stores a new request of `thread` under `id`: pending until DEADLINE_MS from `now`.
 * `request`: `{ sidebar, kind, name, title, about, reason, approvers? }`. Null when one of its
 * tool is open (`openRequestFor`) as it is stored: the insert asks in the same statement, so that
 * of two calls at once one stores it (docs/models/ToolGrant.tla).
 */
export async function insertToolRequest(env, id, thread, request, now = new Date()) {
  const at = now.toISOString();
  const res = await env.DB.prepare(`INSERT INTO tool_requests (id, thread, sidebar, kind, name,
      title, about, reason, approvers, status, created_at, deadline)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM tool_requests WHERE thread = ? AND kind = ? AND name = ?
      AND ((status = 'pending' AND deadline > ?) OR (status = 'granted' AND expires_at > ?)))`)
    .bind(
      id,
      thread,
      request.sidebar || null,
      request.kind,
      String(request.name),
      request.title,
      request.about || null,
      request.reason,
      request.approvers || null,
      at,
      new Date(now.getTime() + DEADLINE_MS).toISOString(),
      thread,
      request.kind,
      String(request.name),
      at,
      at,
    ).run();
  return changed(res) ? toolRequestOf(env, id, now) : null;
}

/** pending -> granted, by `person`, for GRANT_MS from `now`, by the deadline: whether it did. */
export async function grantToolRequest(env, id, person, now = new Date()) {
  const at = now.toISOString();
  const until = new Date(now.getTime() + GRANT_MS).toISOString();
  return changed(await env.DB.prepare(`UPDATE tool_requests SET status = 'granted',
      decided_by = ?, decided_at = ?, expires_at = ?
    WHERE id = ? AND status = 'pending' AND deadline > ?`).bind(person, at, until, id, at).run());
}

/** pending -> denied, by `person`, before the deadline. Whether it did. */
export async function denyToolRequest(env, id, person, now = new Date()) {
  const at = now.toISOString();
  return changed(await env.DB.prepare(`UPDATE tool_requests SET status = 'denied',
      decided_by = ?, decided_at = ?
    WHERE id = ? AND status = 'pending' AND deadline > ?`).bind(person, at, id, at).run());
}

/** granted -> revoked, by `person`, while the grant lasts. Whether it did. */
export async function revokeToolRequest(env, id, person, now = new Date()) {
  const at = now.toISOString();
  return changed(await env.DB.prepare(`UPDATE tool_requests SET status = 'revoked',
      revoked_by = ?, revoked_at = ?
    WHERE id = ? AND status = 'granted' AND expires_at > ?`).bind(person, at, id, at).run());
}

/**
 * What `thread` (an entry's key) was granted and has at `now`, of `kind` ('tool' or 'server'):
 * the names, and when the latest of them was granted (for the MCP catalog's fingerprint), by
 * name: `Map<name, decided_at>`.
 */
export async function grantsOf(env, thread, kind, now = new Date()) {
  if (!thread || !env.DB) {
    return new Map();
  }
  const { results } = await env.DB.prepare(`SELECT name, MAX(decided_at) AS at FROM tool_requests
    WHERE thread = ? AND kind = ? AND status = 'granted' AND expires_at > ? GROUP BY name`)
    .bind(thread, kind, now.toISOString()).all();
  return new Map((results || []).map((r) => [r.name, r.at]));
}

/**
 * Whether `person` granted `thread` (an entry's key) the tool `name` themselves, and the grant is
 * in force at `now`: what lets the agent post from that person's sidebar turn
 * (src/agent/tools.js `sidebarRefusal`). Rejects when D1 does; the caller counts that as no.
 */
export async function grantedBy(env, thread, name, person, now = new Date()) {
  if (!thread || !env.DB || person === null || person === undefined) {
    return false;
  }
  const row = await env.DB.prepare(`SELECT 1 AS yes FROM tool_requests
    WHERE thread = ? AND kind = 'tool' AND name = ? AND status = 'granted' AND expires_at > ?
      AND decided_by = ? LIMIT 1`).bind(thread, name, now.toISOString(), Number(person)).first();
  return Boolean(row);
}

/** The fields of a routed request its thread in the inbox of who decides it shows. */
const ROUTED = `SELECT r.*, d.name AS decider, v.name AS revoker,
    COALESCE(l.title, t.title) AS thread_title, t.team AS thread_team, t.org AS thread_org,
    t.channel_name, a.name AS asker, (r.approvers = 'admin' OR NOT EXISTS (SELECT 1
      FROM team_members x WHERE x.team = r.approvers AND x.role = 'manager')) AS to_admin
  FROM tool_requests r
  LEFT JOIN people d ON d.id = r.decided_by
  LEFT JOIN people v ON v.id = r.revoked_by
  LEFT JOIN threads t ON t.thread = r.thread
  LEFT JOIN labels l ON l.thread = r.thread
  LEFT JOIN sidebar_messages m ON m.id = r.sidebar
  LEFT JOIN people a ON a.id = m.person`;

/** A routed request with its thread: where it was asked, and for whom. */
const routedShape = (r, now) => ({
  ...shape(r, now),
  threadTitle: r.thread_title || null,
  threadTeam: r.thread_team || null,
  threadOrg: r.thread_org || null,
  channelName: r.channel_name || null,
  asker: r.asker || null,
  // The admin team's to decide: routed to it, or to a team without a manager.
  toAdmin: Boolean(r.to_admin),
});

/**
 * SQL: request `r` is routed to a team of `?1` (a JSON array of slugs), or with `?2` to the admin
 * team: those routed to it, and to a team that has no manager to decide them. Never a personal
 * server's: its owner decides it in the sidebar, and it is no team's.
 */
const ROUTED_TO = `r.approvers IS NOT NULL AND r.approvers NOT LIKE 'person:%'
  AND (r.approvers IN (SELECT value FROM json_each(?1))
  OR (?2 = 1 AND (r.approvers = 'admin' OR NOT EXISTS (SELECT 1 FROM team_members x
    WHERE x.team = r.approvers AND x.role = 'manager'))))`;

/**
 * The requests routed to the managers of `teams` (slugs) and, with `admin`, to the admin team
 * (`ROUTED_TO`), the latest `limit`, newest first, each with its thread (`routedShape`): the
 * threads of their inboxes (src/requestthreads.js, kind `tool`).
 */
export async function routedRequests(env, {
  teams = [], admin = false, limit = 100,
} = {}, now = new Date()) {
  const list = [...new Set((teams || []).filter((x) => x && x !== 'admin'))];
  if (!env.DB || (!list.length && !admin)) {
    return [];
  }
  const { results } = await env.DB.prepare(`${ROUTED} WHERE ${ROUTED_TO}
    ORDER BY r.created_at DESC, r.id DESC LIMIT ?3`)
    .bind(JSON.stringify(list), admin ? 1 : 0, limit).all();
  return (results || []).map((r) => routedShape(r, now));
}

/** Request `id` with its thread, if it is a routed one (`routedShape`); else null. */
export async function routedRequestOf(env, id, now = new Date()) {
  const row = id && await env.DB.prepare(`${ROUTED} WHERE r.id = ? AND r.approvers IS NOT NULL
    AND r.approvers NOT LIKE 'person:%'`).bind(String(id)).first();
  return row ? routedShape(row, now) : null;
}

/**
 * How many routed requests wait at `now` for the managers of `teams` and, with `admin`, for the
 * admin team (`ROUTED_TO`), and the team of the latest: `{ open, team }`, as src/questions.js
 * `openQuestions` counts a person's questions.
 */
export async function routedOpen(env, { teams = [], admin = false } = {}, now = new Date()) {
  const list = [...new Set((teams || []).filter((x) => x && x !== 'admin'))];
  if (!env.DB || (!list.length && !admin)) {
    return { open: 0, team: null };
  }
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n, (SELECT r.approvers FROM tool_requests r
      WHERE ${ROUTED_TO} AND r.status = 'pending' AND r.deadline > ?3
      ORDER BY r.created_at DESC LIMIT 1) AS team
    FROM tool_requests r WHERE ${ROUTED_TO} AND r.status = 'pending' AND r.deadline > ?3`)
    .bind(JSON.stringify(list), admin ? 1 : 0, now.toISOString()).first();
  return { open: (row && row.n) || 0, team: (row && row.team) || null };
}
