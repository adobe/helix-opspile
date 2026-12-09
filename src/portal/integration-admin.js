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

import { listChannels, listHosts } from './integration-auto.js';

/**
 * The integration's settings that the admin team changes on the inbox's Portal page
 * (src/portaladmin.js, docs/PORTAL-INTEGRATION.md "The Portal page"), through `PortalPlatform`:
 * a host's product, default audience, suspension and team (`setHost`), a channel's suspension
 * (`setChannelState`), a member's revocation (`setMember`), the members of a channel
 * (`listMembers`), and the record of every change (`listLog`, portal migration 0013), which the
 * database's triggers write in each change's own transaction.
 *
 * Who acts is the inbox's `by: { email, name }`; nothing here checks who that is. The binding is
 * the trust. Registering a host, its keys and its service credential stays an operator's SQL.
 */

const clean = (v, n = 200) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const iso = (s) => (Number.isFinite(s) && s > 0 ? new Date(s * 1000).toISOString() : null);
const fail = (error, status = 400) => ({ error, status });
const sec0 = (now) => Math.floor(now / 1000);
const whoActs = (args) => clean(args.by && args.by.email, 200).toLowerCase();

/**
 * `stmt` as `by` does it: in one batch that names them for the record first (portal migration
 * 0013, `integration_log_by`) and clears it last. Its result.
 */
async function asBy(db, by, stmt) {
  const [, res] = await db.batch([
    db.prepare('UPDATE integration_log_by SET by = ? WHERE id = 1').bind(by),
    stmt,
    db.prepare('UPDATE integration_log_by SET by = NULL WHERE id = 1'),
  ]);
  return res;
}

/** What a host's channels are named after, as portal migration 0006 has it. */
const PRODUCT = /^[a-z0-9][a-z0-9-]{0,29}$/;
/** An inbox team's slug, as portal migration 0014 keeps it. */
const TEAM = /^[a-z0-9][a-z0-9-]{0,62}$/;
const AUDIENCES = ['shared', 'individual'];

/**
 * `{ host, product?, audience?, suspended?, team?, by }`: a host's own settings. `product` (empty:
 * none) is what its new channels are named after; `audience` the one a new organization's channel
 * gets when nobody says otherwise (an approval, the host's own auto-approval); `suspended` admits
 * no call of the host, as no scopes would, and records no request, while its scopes, channels and
 * members stay; `team` (empty: none) the inbox team the app is delegated to (portal migration
 * 0014), which the inbox checks and nothing here does. What is left out stays. `{ ok, host }`.
 */
export async function setHost(env, args = {}, now = Date.now()) {
  const by = whoActs(args);
  if (!by) {
    return fail('say who changes it: by { email, name }');
  }
  const sets = [];
  const values = [];
  if (args.product !== undefined) {
    const product = clean(args.product, 40).toLowerCase();
    if (product && !PRODUCT.test(product)) {
      return fail('a product is up to 30 lowercase letters, digits and -');
    }
    sets.push('product = ?');
    values.push(product || null);
  }
  if (args.audience !== undefined) {
    if (!AUDIENCES.includes(args.audience)) {
      return fail(`an audience is ${AUDIENCES.join(' or ')}`);
    }
    sets.push('default_audience = ?');
    values.push(args.audience);
  }
  if (args.suspended !== undefined) {
    if (typeof args.suspended !== 'boolean') {
      return fail('say whether it is suspended: suspended true or false');
    }
    sets.push('suspended = ?');
    values.push(args.suspended ? 1 : 0);
  }
  if (args.team !== undefined) {
    const team = typeof args.team === 'string' ? args.team.trim().toLowerCase() : null;
    if (team && !TEAM.test(team)) {
      return fail('a team is the inbox\'s slug of it: lowercase letters, digits and -');
    }
    sets.push('team = ?');
    values.push(team || null);
  }
  if (!sets.length) {
    return fail('say what changes: product, audience, suspended or team');
  }
  const host = clean(args.host, 80);
  const { meta } = await asBy(env.DB, by, env.DB.prepare(`UPDATE integration_hosts
      SET ${sets.join(', ')}, settings_by = ?, settings_at = ? WHERE id = ?`)
    .bind(...values, by, sec0(now), host));
  if (!meta.changes) {
    return fail('no such host', 404);
  }
  console.log(JSON.stringify({ route: 'portal', integration: 'host settings', set: sets.length }));
  return listHosts(env, { host }, now);
}

/**
 * `{ channel, enabled, by }`: suspends a channel (nobody of it is admitted, its members stay) or
 * resumes one that was enabled before. One that was never enabled is finished by approving its
 * request, which files it in the inbox first; nothing here enables it. `{ ok, channel }`.
 */
export async function setChannelState(env, args = {}, now = Date.now()) {
  const by = whoActs(args);
  if (!by) {
    return fail('say who changes it: by { email, name }');
  }
  if (typeof args.enabled !== 'boolean') {
    return fail('say whether it is enabled: enabled true or false');
  }
  const channel = clean(args.channel, 20);
  const row = await env.DB.prepare(`SELECT channel, enabled, enabled_at FROM integration_customers
    WHERE channel = ?`).bind(channel).first();
  if (!row) {
    return fail('no such channel', 404);
  }
  if (args.enabled && !row.enabled_at) {
    return fail('this channel was never enabled: approving its access request files it in the inbox and enables it', 409);
  }
  if (Boolean(row.enabled) !== args.enabled) {
    // Conditional on what it was enabled from: a channel never enabled stays as it is.
    await asBy(env.DB, by, env.DB.prepare(`UPDATE integration_customers SET enabled = ?1,
        state_by = ?2, state_at = ?3 WHERE channel = ?4 AND (?1 = 0 OR enabled_at IS NOT NULL)`)
      .bind(args.enabled ? 1 : 0, by, sec0(now), channel));
    console.log(JSON.stringify({ route: 'portal', integration: 'channel state', enabled: args.enabled }));
  }
  return listChannels(env, { channel }, now);
}

/** A member as the admin team gets it. */
const shapeMember = (m) => ({
  actor: m.actor,
  subject: m.subject,
  name: m.name || m.actor_name || null,
  // The address the member is bound to (a caught domain's), else the actor's alias, else the one
  // their account last presented, verified.
  email: m.email || null,
  seenEmail: m.seen_email || null,
  seenAt: iso(m.seen_at),
  via: m.via || 'tenant',
  auto: Boolean(m.auto),
  active: Boolean(m.active),
  approvedBy: m.approved_by || null,
  approvedAt: iso(m.approved_at),
  activeBy: m.active_by || null,
  activeAt: iso(m.active_at),
});

const MEMBERS = `SELECT m.actor, m.subject, m.via, m.auto, m.active, m.approved_by, m.approved_at,
    m.active_by, m.active_at, a.name AS actor_name, u.name,
    COALESCE(m.bound_email, a.verified_email) AS email, u.verified_email AS seen_email,
    u.verified_at AS seen_at
  FROM integration_members m
  JOIN integration_actors a ON a.channel = m.channel AND a.actor = m.actor
  JOIN users u ON u.id = m.actor`;

/** `{ channel }`: a channel's members, the active first, the latest first. `{ ok, members }`. */
export async function listMembers(env, args = {}) {
  const channel = clean(args.channel, 20);
  const c = await env.DB.prepare('SELECT channel FROM integration_customers WHERE channel = ?')
    .bind(channel).first();
  if (!c) {
    return fail('no such channel', 404);
  }
  const { results } = await env.DB.prepare(`${MEMBERS} WHERE m.channel = ?
    ORDER BY m.active DESC, m.approved_at DESC, a.name LIMIT 500`).bind(channel).all();
  return { ok: true, members: (results || []).map(shapeMember) };
}

/**
 * `{ channel, actor, active, by }`: revokes a member (none of their calls is admitted from then
 * on; their threads and their name stay) or restores one. `{ ok, member }`.
 */
export async function setMember(env, args = {}, now = Date.now()) {
  const by = whoActs(args);
  if (!by) {
    return fail('say who changes it: by { email, name }');
  }
  if (typeof args.active !== 'boolean') {
    return fail('say whether they are a member: active true or false');
  }
  const channel = clean(args.channel, 20);
  const actor = clean(args.actor, 40);
  const { meta } = await asBy(env.DB, by, env.DB.prepare(`UPDATE integration_members
      SET active = ?1,
        active_by = CASE WHEN active IS NOT ?1 THEN ?2 ELSE active_by END,
        active_at = CASE WHEN active IS NOT ?1 THEN ?3 ELSE active_at END
      WHERE channel = ?4 AND actor = ?5`)
    .bind(args.active ? 1 : 0, by, sec0(now), channel, actor));
  if (!meta.changes) {
    return fail('no such member of this channel', 404);
  }
  console.log(JSON.stringify({ route: 'portal', integration: 'member', active: args.active }));
  const m = await env.DB.prepare(`${MEMBERS} WHERE m.channel = ? AND m.actor = ?`)
    .bind(channel, actor).first();
  return { ok: true, member: shapeMember(m) };
}

/** Rows of the record per call, at most. */
const LOG_MAX = 200;

/**
 * `{ host?, hosts?, channel?, before?, limit? }`: the record of the integration's changes, the
 * latest first: of one host, or one channel, or all, or all of `hosts` (a list: of the apps
 * delegated to a team, none when it is empty); `before` is the `cursor` of the last one shown, for
 * the ones before it. `{ ok, entries, cursor }`, `cursor` null at the end.
 */
export async function listLog(env, args = {}) {
  const limit = Math.max(1, Math.min(LOG_MAX, Number(args.limit) || 100));
  const [at, seq] = String(args.before || '').split(':').map(Number);
  const before = Number.isSafeInteger(at) && Number.isSafeInteger(seq);
  const hosts = Array.isArray(args.hosts)
    ? JSON.stringify(args.hosts.map((h) => clean(h, 80)).filter(Boolean)) : null;
  const { results } = await env.DB.prepare(`SELECT l.*, c.name AS channel_name
    FROM integration_log l LEFT JOIN integration_customers c ON c.channel = l.channel
    WHERE (?1 IS NULL OR l.host = ?1) AND (?2 IS NULL OR l.channel = ?2)
      AND (?3 = 0 OR l.at < ?4 OR (l.at = ?4 AND l.seq < ?5))
      AND (?7 IS NULL OR l.host IN (SELECT value FROM json_each(?7)))
    ORDER BY l.at DESC, l.seq DESC LIMIT ?6`)
    .bind(
      clean(args.host, 80) || null,
      clean(args.channel, 20) || null,
      before ? 1 : 0,
      before ? at : 0,
      before ? seq : 0,
      limit + 1,
      hosts,
    ).all();
  const rows = results || [];
  const entries = rows.slice(0, limit).map((r) => ({
    seq: r.seq,
    at: iso(r.at),
    host: r.host,
    channel: r.channel || null,
    channelName: r.channel_name || null,
    what: r.what,
    value: r.value ?? null,
    was: r.was ?? null,
    who: r.who || null,
    ref: r.ref || null,
    detail: r.detail || null,
    by: r.by || null,
  }));
  const last = rows.length > limit ? rows[limit - 1] : null;
  return { ok: true, entries, cursor: last ? `${last.at}:${last.seq}` : null };
}
