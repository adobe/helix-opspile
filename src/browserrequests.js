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
 * Browser requests (migration 0157): while it answers a sidebar message, a thread agent asks to
 * read a page in the signed-in browser of whoever works the thread (`request_browser`). The
 * inbox shows the request under its answer. Anyone who may work the thread connects their
 * native slicc terminal from there (src/agent/threadlease.js), or denies it. Once the terminal
 * is linked, the agent is told, as a sidebar message of whoever connected it, and starts a lease
 * (`slicc lease start`) that must fit the request (src/agent/browserscope.js `fits`); native
 * slicc approves it in the terminal. A lease that does not fit is refused before the terminal can
 * fetch it for review, and one lease ends its request.
 *
 *   pending -> connected -> approved -> done
 *   pending -> denied            (in the card, or in the terminal)
 *   pending -> refused           (a lease wider than asked)
 *
 * `connected`, `approved` are columns of a pending row, not statuses. A pending request never
 * approved is `expired` past its deadline; an approved one is `done` past `expires_at`: both
 * read off the clock (`statusAt`). Every write names the state it starts from, so a deny and an
 * approval that cross cannot both win (docs/models/BrowserRequest.tla).
 */

import { cleanReason } from './toolrequests.js';

export { cleanReason };
/** How long a request waits for someone to connect and the agent to start its lease. */
export const DEADLINE_MS = 30 * 60 * 1000;
const SHOWN = 20;

const changed = (res) => Boolean(res && res.meta && res.meta.changes);
const who = (id, name) => (id ? { id, name: name || null } : null);

/** A request's status at `at` (ISO): the clock's `expired` and `done` included. */
export function statusAt(r, at) {
  if (r.status !== 'pending') {
    return r.status;
  }
  if (r.approved_at) {
    return r.expires_at && r.expires_at <= at ? 'done' : 'reading';
  }
  return r.deadline <= at ? 'expired' : 'pending';
}

const shape = (r, now) => ({
  id: r.id,
  thread: r.thread,
  sidebar: r.sidebar,
  allow: r.allow,
  scope_kind: r.scope_kind,
  ttl_seconds: r.ttl_seconds,
  reason: r.reason,
  status: statusAt(r, now.toISOString()),
  created_at: r.created_at,
  deadline: r.deadline,
  operator: who(r.operator, r.operator_name),
  connected_at: r.connected_at,
  approved_at: r.approved_at,
  expires_at: r.expires_at,
  ended_at: r.ended_at,
  outcome: r.outcome,
  by: who(r.decided_by, r.decider),
});

const SELECT = `SELECT r.*, o.name AS operator_name, d.name AS decider FROM browser_requests r
  LEFT JOIN people o ON o.id = r.operator
  LEFT JOIN people d ON d.id = r.decided_by`;

/** Request `id`, or null. */
export async function browserRequestOf(env, id, now = new Date()) {
  const row = id && await env.DB.prepare(`${SELECT} WHERE r.id = ?`).bind(String(id)).first();
  return row ? shape(row, now) : null;
}

/** The latest requests of an inbox entry (`keys`: its member threads), oldest first. */
export async function browserRequestsFor(env, keys, now = new Date()) {
  const list = [...new Set((keys || []).filter(Boolean))];
  if (!env.DB || !list.length) {
    return [];
  }
  const { results } = await env.DB.prepare(`SELECT * FROM (${SELECT}
    WHERE r.thread IN (SELECT value FROM json_each(?)) ORDER BY r.created_at DESC, r.id DESC
    LIMIT ${SHOWN}) ORDER BY created_at, id`).bind(JSON.stringify(list)).all();
  return (results || []).map((r) => shape(r, now));
}

// Open: waiting for a lease (pending, not approved, before its deadline), or reading. `?1` is
// the time; `t` the table's alias.
const open = (t = '') => `${t}status = 'pending' AND ((${t}approved_at IS NULL AND ${t}deadline > ?1)
  OR (${t}approved_at IS NOT NULL AND ${t}expires_at > ?1))`;

/** The open request of `thread` at `now`, or null: there is at most one. */
export async function openBrowserRequest(env, thread, now = new Date()) {
  const row = await env.DB.prepare(`${SELECT} WHERE r.thread = ?2 AND ${open('r.')}
    ORDER BY r.created_at DESC LIMIT 1`).bind(now.toISOString(), thread).first();
  return row ? shape(row, now) : null;
}

/**
 * Stores request `id` of `thread`, `{ sidebar, allow, scope_kind, ttl_seconds, reason }`, pending
 * for DEADLINE_MS. Null when the thread has an open one as it is stored: one statement.
 */
export async function insertBrowserRequest(env, id, thread, r, now = new Date()) {
  const at = now.toISOString();
  const res = await env.DB.prepare(`INSERT INTO browser_requests (id, thread, sidebar, allow,
      scope_kind, ttl_seconds, reason, status, created_at, deadline)
    SELECT ?3, ?2, ?4, ?5, ?6, ?7, ?8, 'pending', ?1, ?9
    WHERE NOT EXISTS (SELECT 1 FROM browser_requests WHERE thread = ?2 AND ${open()})`)
    .bind(
      at,
      thread,
      id,
      r.sidebar || null,
      r.allow,
      r.scope_kind,
      r.ttl_seconds,
      r.reason,
      new Date(now.getTime() + DEADLINE_MS).toISOString(),
    ).run();
  return changed(res) ? browserRequestOf(env, id, now) : null;
}

/** Whoever connects a terminal for a waiting request: kept until the agent is told. */
export async function connectBrowserRequest(env, id, person, now = new Date()) {
  return changed(await env.DB.prepare(`UPDATE browser_requests SET operator = ?
    WHERE id = ? AND status = 'pending' AND approved_at IS NULL AND connected_at IS NULL
      AND deadline > ?`).bind(person, id, now.toISOString()).run());
}

/**
 * The terminal of `person` is linked and trusted for request `id`: whether this call is the one
 * that says so (the agent is told once, however many checks notice it).
 */
export async function linkedBrowserRequest(env, id, person, now = new Date()) {
  const at = now.toISOString();
  return changed(await env.DB.prepare(`UPDATE browser_requests SET connected_at = ?,
      operator = ? WHERE id = ? AND status = 'pending' AND approved_at IS NULL
      AND connected_at IS NULL AND deadline > ?`).bind(at, person, id, at).run());
}

/** Denied in the card by `person`, while no lease was approved: whether it did. */
export async function denyBrowserRequest(env, id, person, now = new Date()) {
  const at = now.toISOString();
  return changed(await env.DB.prepare(`UPDATE browser_requests SET status = 'denied',
      decided_by = ?, ended_at = ?, outcome = 'inbox' WHERE id = ? AND status = 'pending'
      AND approved_at IS NULL AND deadline > ?`).bind(person, at, id, at).run());
}

/** A lease of the agent's that did not fit (`outcome` 'scope'), before any approval. */
export async function refuseBrowserRequest(env, id, now = new Date()) {
  return changed(await env.DB.prepare(`UPDATE browser_requests SET status = 'refused',
      ended_at = ?, outcome = 'scope' WHERE id = ? AND status = 'pending' AND approved_at IS NULL`)
    .bind(now.toISOString(), id).run());
}

/** Native slicc approved its lease, until `expires` (epoch ms). */
export async function approvedBrowserRequest(env, id, expires, now = new Date()) {
  return changed(await env.DB.prepare(`UPDATE browser_requests SET approved_at = ?,
      expires_at = ? WHERE id = ? AND status = 'pending' AND approved_at IS NULL`)
    .bind(now.toISOString(), new Date(expires).toISOString(), id).run());
}

/**
 * Its lease ended with native `reason` (E_REVOKED, E_EXPIRED, E_DENIED…): after an approval
 * the request is done; a native denial before one denies it. Anything else (the agent stopped
 * a lease nobody approved yet, a review that timed out) leaves it pending: no answer.
 */
export async function endedBrowserRequest(env, id, reason, now = new Date()) {
  const at = now.toISOString();
  const done = await env.DB.prepare(`UPDATE browser_requests SET status = 'done', ended_at = ?,
      outcome = ?, expires_at = MIN(expires_at, ?) WHERE id = ? AND status = 'pending'
      AND approved_at IS NOT NULL`).bind(at, String(reason || ''), at, id).run();
  if (changed(done) || reason !== 'E_DENIED') {
    return changed(done);
  }
  return changed(await env.DB.prepare(`UPDATE browser_requests SET status = 'denied',
      ended_at = ?, outcome = 'terminal' WHERE id = ? AND status = 'pending'
      AND approved_at IS NULL`).bind(at, id).run());
}
