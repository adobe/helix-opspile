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
 * Browser requests (migrations 0157, 0159, 0160): while it answers a sidebar message, a thread
 * agent asks to use the signed-in browser of whoever works the thread (`request_browser`): up to
 * eight sites, the scopes (read, and any of interact, eval and storage) and a time. The inbox
 * shows the request under its answer, every site and scope of it. Anyone who may work the thread
 * connects their native slicc terminal from there (src/agent/threadlease.js), or denies it. Once
 * the terminal is linked, the agent is told, as a sidebar message of whoever connected it, and
 * starts a lease (`slicc lease start`) that must fit the request (src/agent/browserscope.js
 * `leaseFits`); native slicc approves it in the terminal, all of it or less (`granted`). A lease
 * that does not fit is refused before the terminal can fetch it for review, one widened past it
 * later is ended, and one lease ends its request.
 *
 *   pending -> connected -> approved -> done
 *   pending -> denied            (in the card, or in the terminal)
 *   pending -> refused           (a lease wider than asked)
 *
 * `connected`, `approved` are columns of a pending row, not statuses. A pending request never
 * approved is `expired` past its deadline; an approved one is `done` past `expires_at`: both
 * read off the clock (`statusAt`). Every write names the state it starts from, so a deny and an
 * approval that cross cannot both win (docs/models/BrowserRequest.tla).
 *
 * Each change of a lease's grant is a row of `browser_grants` (0160), the audit trail: the
 * approval, each change a scope record brings since (`changeOf`), and the end, whether in the
 * terminal, by the agent, at its time or by End now in the inbox (`revokeBrowserRequest`, the
 * operator's or the admin team's). Each row is written in the same batch as the change of the
 * request it records, on the same condition, so the two never disagree; none is changed or
 * deleted.
 */

import { cleanReason } from './toolrequests.js';

export { cleanReason };
/** How long a request waits for someone to connect and the agent to start its lease. */
export const DEADLINE_MS = 30 * 60 * 1000;
const SHOWN = 20;

const changed = (res) => Boolean(res && res.meta && res.meta.changes);
const who = (id, name) => (id ? { id, name: name || null } : null);

/** The JSON value of column `raw`, or undefined for none or one that does not parse. */
const parsed = (raw) => {
  try {
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
};
const strings = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string');

/** What the running lease of row `r` holds (`granted`), or null. */
function grantOf(r) {
  const g = parsed(r.granted);
  const sites = Array.isArray(g?.sites) ? g.sites.filter((x) => typeof x?.url === 'string') : [];
  return sites.length && strings(g.can)
    ? { sites: sites.map((x) => ({ kind: String(x.kind), url: x.url })), can: g.can } : null;
}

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

/** Audit row `g` of `browser_grants`, as the card and the admin team's listing show it. */
function grantRow(g) {
  const sites = parsed(g.sites);
  return {
    id: g.id,
    request: g.request,
    thread: g.thread,
    change: g.change,
    operator: who(g.operator, g.operator_name),
    sites: Array.isArray(sites) ? sites.filter((x) => typeof x?.url === 'string')
      .map((x) => ({ kind: String(x.kind), url: x.url })) : [],
    can: strings(parsed(g.can)) ? parsed(g.can) : [],
    expires_at: g.expires_at,
    reason: g.reason,
    ended_by: who(g.ended_by, g.ender),
    at: g.at,
  };
}

/** The audit rows of `raw` (a JSON array of them, `WITH_HISTORY`), oldest first. */
function historyOf(raw) {
  const list = parsed(raw);
  return Array.isArray(list) ? list.filter((g) => g && g.id).sort((a, b) => a.id - b.id)
    .map(grantRow) : [];
}

const shape = (r, now) => ({
  id: r.id,
  thread: r.thread,
  sidebar: r.sidebar,
  allow: r.allow,
  scope_kind: r.scope_kind,
  // Every site and scope asked for: one before 0159, read alone.
  sites: strings(parsed(r.sites)) ? parsed(r.sites) : [r.allow],
  can: strings(parsed(r.can)) ? parsed(r.can) : ['read'],
  ttl_seconds: r.ttl_seconds,
  reason: r.reason,
  status: statusAt(r, now.toISOString()),
  created_at: r.created_at,
  deadline: r.deadline,
  operator: who(r.operator, r.operator_name),
  connected_at: r.connected_at,
  approved_at: r.approved_at,
  expires_at: r.expires_at,
  granted: grantOf(r),
  ended_at: r.ended_at,
  outcome: r.outcome,
  by: who(r.decided_by, r.decider),
  // Who ended its lease in the inbox (End now).
  ended_by: who(r.ended_by, r.ender),
  // Its grant's audit rows, oldest first (`grantRow`); none where it was not asked for.
  history: historyOf(r.history),
});

const PEOPLE = `LEFT JOIN people o ON o.id = r.operator
  LEFT JOIN people d ON d.id = r.decided_by
  LEFT JOIN people e ON e.id = r.ended_by`;
const SELECT = `SELECT r.*, o.name AS operator_name, d.name AS decider, e.name AS ender
  FROM browser_requests r ${PEOPLE}`;
// With each request's audit rows, as one JSON array (a request has a few; ordered by `historyOf`).
const WITH_HISTORY = `SELECT r.*, o.name AS operator_name, d.name AS decider, e.name AS ender,
  (SELECT json_group_array(json_object('id', g.id, 'change', g.change, 'operator', g.operator,
      'operator_name', go.name, 'sites', g.sites, 'can', g.can, 'expires_at', g.expires_at,
      'reason', g.reason, 'ended_by', g.ended_by, 'ender', gb.name, 'at', g.at))
    FROM browser_grants g LEFT JOIN people go ON go.id = g.operator
      LEFT JOIN people gb ON gb.id = g.ended_by
    WHERE g.request = r.id) AS history
  FROM browser_requests r ${PEOPLE}`;

/** Request `id`, with its grant's history, or null. */
export async function browserRequestOf(env, id, now = new Date()) {
  const row = id && await env.DB.prepare(`${WITH_HISTORY} WHERE r.id = ?`).bind(String(id)).first();
  return row ? shape(row, now) : null;
}

/**
 * The latest requests of an inbox entry (`keys`: its member threads), oldest first, each with its
 * grant's history.
 */
export async function browserRequestsFor(env, keys, now = new Date()) {
  const list = [...new Set((keys || []).filter(Boolean))];
  if (!env.DB || !list.length) {
    return [];
  }
  const { results } = await env.DB.prepare(`SELECT * FROM (${WITH_HISTORY}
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
 * Stores request `id` of `thread`, `{ sidebar, allow, scope_kind, sites?, can?, ttl_seconds,
 * reason }` (`sites` the URLs, `allow` the first; `can` read alone where none), pending for
 * DEADLINE_MS. Null when the thread has an open one as it is stored: one statement.
 */
export async function insertBrowserRequest(env, id, thread, r, now = new Date()) {
  const at = now.toISOString();
  const res = await env.DB.prepare(`INSERT INTO browser_requests (id, thread, sidebar, allow,
      scope_kind, ttl_seconds, reason, status, created_at, deadline, sites, can)
    SELECT ?3, ?2, ?4, ?5, ?6, ?7, ?8, 'pending', ?1, ?9, ?10, ?11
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
      JSON.stringify(r.sites || [r.allow]),
      JSON.stringify(r.can || ['read']),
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

/** The JSON of what a request's lease held (`granted`), its sites and scopes, for an end's row. */
const HELD = `CASE WHEN json_valid(granted) THEN json_extract(granted, '$.sites') END,
  CASE WHEN json_valid(granted) THEN json_extract(granted, '$.can') END`;

/** `kind url` of each site of grant `g` (`{ sites: [{ kind, url }] }`). */
const siteKeys = (g) => g.sites.map((x) => `${x.kind} ${x.url}`);
const without = (a, b) => a.filter((x) => !b.includes(x));

/**
 * The kind of change grant `next` (`{ sites, can, expires_at }`) is to request row `was`: its
 * `approved`, the first; else `widened` (more sites or scopes), `expanded` (more, and all of it
 * what the agent asked for with `slicc lease expand`: `asked`, `{ sites, can }`, the sites as
 * `kind url`), `narrowed` (fewer), `changed` (more of one, less of another), `extended` or
 * `shortened` (its end alone); or null, for none.
 */
export function changeOf(was, next, asked) {
  if (!was.approved_at) {
    return 'approved';
  }
  const before = grantOf(was);
  if (!before) {
    return 'changed';
  }
  const sites = [siteKeys(next), siteKeys(before)];
  const added = [...without(sites[0], sites[1]), ...without(next.can, before.can)];
  const removed = [...without(sites[1], sites[0]), ...without(before.can, next.can)];
  if (added.length && removed.length) {
    return 'changed';
  }
  if (added.length) {
    const ask = new Set([...(asked?.sites || []), ...(asked?.can || [])]);
    return added.every((x) => ask.has(x)) ? 'expanded' : 'widened';
  }
  if (removed.length) {
    return 'narrowed';
  }
  if (next.expires_at === was.expires_at) {
    return null;
  }
  return next.expires_at > was.expires_at ? 'extended' : 'shortened';
}

/**
 * Native slicc approved its lease, until `expires` (epoch ms), granting `sites` (`{ kind, url }`
 * each) and `can` of it; or changed it since (a scope record: the operator extended, narrowed or
 * widened it, or granted the agent's `expand`, whose ask `expand` is, `changeOf`). The first
 * approves the request; a change of one still reading moves its end and grant. One past its end
 * stays done: a late change does not open it again. The grant and its audit row are one batch,
 * both on the state read before (an End or a denial meanwhile wins, and neither is written).
 * Whether the request holds this grant now: a change that is none is no write.
 */
export async function approvedBrowserRequest(env, id, {
  expires, sites, can, expand,
}, now = new Date()) {
  const at = now.toISOString();
  const was = await env.DB.prepare('SELECT * FROM browser_requests WHERE id = ?').bind(id).first();
  if (!was || was.status !== 'pending' || (was.approved_at && !(was.expires_at > at))) {
    return false;
  }
  const until = new Date(expires).toISOString();
  const grant = {
    sites: (Array.isArray(sites) ? sites : [])
      .map((x) => ({ kind: String(x?.kind), url: String(x?.url) })),
    can: Array.isArray(can) ? can.map(String) : ['read'],
  };
  const change = changeOf(was, { ...grant, expires_at: until }, expand);
  if (!change) {
    return true;
  }
  const from = `id = ?1 AND status = 'pending' AND approved_at IS ?2 AND expires_at IS ?3
    AND granted IS ?4`;
  const state = [id, was.approved_at, was.expires_at, was.granted];
  const [, res] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO browser_grants (request, thread, operator, change, sites, can,
        expires_at, at)
      SELECT id, thread, operator, ?5, ?6, ?7, ?8, ?9 FROM browser_requests WHERE ${from}`)
      .bind(...state, change, JSON.stringify(grant.sites), JSON.stringify(grant.can), until, at),
    env.DB.prepare(`UPDATE browser_requests SET approved_at = COALESCE(approved_at, ?5),
        expires_at = ?6, granted = ?7 WHERE ${from}`)
      .bind(...state, at, until, JSON.stringify(grant)),
  ]);
  return changed(res);
}

/**
 * Request `id`'s approved lease ends: done at `at` with `outcome` (and `by`, who ended it in the
 * inbox), and its audit row, one batch on `from` (`?1` the id, `?2` the time).
 */
async function endApproved(env, id, from, { outcome, by = null }, now) {
  const at = now.toISOString();
  const [, done] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO browser_grants (request, thread, operator, change, sites, can,
        expires_at, reason, ended_by, at)
      SELECT id, thread, operator, 'ended', ${HELD}, MIN(expires_at, ?2), ?3, ?4, ?2
      FROM browser_requests WHERE ${from}`).bind(id, at, outcome, by),
    env.DB.prepare(`UPDATE browser_requests SET status = 'done', ended_at = ?2, outcome = ?3,
        ended_by = ?4, expires_at = MIN(expires_at, ?2) WHERE ${from}`).bind(id, at, outcome, by),
  ]);
  return changed(done);
}

/**
 * Its lease ended with native `reason` (E_REVOKED, E_EXPIRED, E_DENIED…, or the host's
 * E_WIDENED and E_STOPPED): after an approval the request is done; a native denial before one
 * denies it. Anything else (the agent stopped a lease nobody approved yet, a review that timed
 * out) leaves it pending: no answer.
 */
export async function endedBrowserRequest(env, id, reason, now = new Date()) {
  const outcome = String(reason || '');
  const done = await endApproved(env, id, `id = ?1 AND status = 'pending'
    AND approved_at IS NOT NULL`, { outcome }, now);
  if (done || reason !== 'E_DENIED') {
    return done;
  }
  return changed(await env.DB.prepare(`UPDATE browser_requests SET status = 'denied',
      ended_at = ?, outcome = 'terminal' WHERE id = ? AND status = 'pending'
      AND approved_at IS NULL`).bind(now.toISOString(), id).run());
}

/**
 * End now in the inbox, by `person` (its operator, or one of the admin team: src/agent/stub.js
 * checks): request `id`'s running lease ends as a revoke in the terminal does (`E_REVOKED`),
 * with who ended it, and its audit row. Only one still running, approved and before its end:
 * whether it did. The thread agent's lease of it is ended after (ThreadAgent.stopBrowser).
 */
export async function revokeBrowserRequest(env, id, person, now = new Date()) {
  return endApproved(env, id, `id = ?1 AND status = 'pending' AND approved_at IS NOT NULL
    AND expires_at > ?2`, { outcome: 'E_REVOKED', by: person }, now);
}

/**
 * The audit rows of the browser grants (`browser_grants`), newest first, at most `limit`: of
 * thread `thread` (an inbox entry's key), of person `person` (whose terminal granted it, or who
 * ended it in the inbox), since `since` (ISO). For the admin team (src/admin.js).
 */
export async function browserGrants(env, {
  thread = null, person = null, since = null, limit = 200,
} = {}) {
  const where = [];
  const args = [];
  if (thread) {
    where.push('g.thread = ?');
    args.push(thread);
  }
  if (person) {
    where.push('(g.operator = ? OR g.ended_by = ?)');
    args.push(person, person);
  }
  if (since) {
    where.push('g.at >= ?');
    args.push(since);
  }
  const { results } = await env.DB.prepare(`SELECT g.*, o.name AS operator_name, b.name AS ender
    FROM browser_grants g LEFT JOIN people o ON o.id = g.operator
      LEFT JOIN people b ON b.id = g.ended_by
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY g.id DESC LIMIT ?`)
    .bind(...args, limit).all();
  return (results || []).map(grantRow);
}
