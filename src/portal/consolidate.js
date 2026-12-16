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
 * An organization's own mapping outranks a domain catch, even before its first post. Only the
 * admin team may release one, and only into the channel that would have caught the verified
 * address without it. No tenant alias: other people of the tenant must qualify on their own.
 * The same predicate offers the action and claims it inside the portal transaction.
 */
function eligible() {
  return `FROM integration_requests r
  JOIN integration_hosts h ON h.id = r.host AND h.identity IS NOT NULL AND h.suspended = 0
  JOIN integration_customers s ON s.host = r.host AND s.tenant = r.tenant AND s.channel = r.channel
  JOIN integration_catches k ON k.host = r.host AND k.kind = 'domain'
    AND k.value = substr(r.email, instr(r.email, '@') + 1)
  JOIN integration_customers d ON d.host = r.host AND d.channel = k.channel
  JOIN channel_audiences a ON a.channel = s.channel AND a.audience = 'individual'
  JOIN channel_audiences b ON b.channel = d.channel AND b.audience = 'individual'
  WHERE r.id = ?1 AND s.channel <> d.channel AND s.auto_reserved = 1 AND s.pruned_seq = 0
    AND d.enabled = 1 AND d.auto_approve = 1 AND d.auto_by IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM integration_catches WHERE channel = s.channel)
    AND NOT EXISTS (SELECT 1 FROM channels WHERE id = s.channel)
    AND NOT EXISTS (SELECT 1 FROM integration_receipts WHERE channel = s.channel)
    AND NOT EXISTS (SELECT 1 FROM integration_changes WHERE channel = s.channel)
    AND NOT EXISTS (SELECT 1 FROM integration_requests x WHERE x.host = r.host
      AND (x.tenant = r.tenant OR x.channel = s.channel) AND x.id <> r.id)
    AND ((r.status = 'pending' AND s.enabled = 0 AND s.enabled_at IS NULL AND r.actor IS NULL
        AND NOT EXISTS (SELECT 1 FROM integration_actors WHERE channel = s.channel)
        AND NOT EXISTS (SELECT 1 FROM integration_members m JOIN integration_customers c
          ON c.channel = m.channel WHERE c.host = r.host AND m.subject = r.subject))
      OR (r.status = 'approved' AND s.enabled = 1
        AND (SELECT COUNT(*) FROM integration_actors WHERE channel = s.channel) = 1
        AND EXISTS (SELECT 1 FROM integration_members m JOIN integration_actors x
          ON x.channel = m.channel AND x.actor = m.actor JOIN users u ON u.id = x.actor
          WHERE m.channel = s.channel AND m.actor = r.actor AND m.subject = r.subject
            AND m.active = 1 AND m.via IS NULL AND m.bound_email IS NULL AND x.verified_email IS NULL
            AND u.kind = 'customer' AND u.email IS NULL
            AND (u.verified_email IS NULL OR u.verified_email = r.email))))`;
}

/** The only possible destination, for a single request's admin view. */
export function destination(db, id) {
  return db.prepare(`SELECT d.channel, d.name ${eligible()}`).bind(id).first();
}

/** A single batch, also used by an operator before rollout. A lost answer is safe to retry. */
export function consolidationBatch(db, {
  id, channel, into, status, by,
}) {
  const token = crypto.randomUUID();
  const actor = `p${crypto.randomUUID().replaceAll('-', '')}`;
  const mine = `EXISTS (SELECT 1 FROM integration_log WHERE channel = ?2
    AND what = 'channel.consolidated' AND detail = ?3)`;
  const step = (sql, ...extra) => db.prepare(sql).bind(id, into, token, ...extra);
  return [
    step(`INSERT INTO integration_log(host, channel, what, value, was, ref, detail, by)
      SELECT r.host, d.channel, 'channel.consolidated', s.name, s.channel, r.id, ?3, ?6
      ${eligible()} AND d.channel = ?2 AND s.channel = ?4 AND r.status = ?5`, channel, status, by.email),
    // Preserve the original decision on a move. A pending request is approved here instead.
    step(`UPDATE integration_requests SET channel = ?2, actor = COALESCE(actor, ?4),
      decided_at = COALESCE(decided_at, unixepoch()),
      decided_by = CASE WHEN status = 'pending' THEN ?5 ELSE decided_by END,
      decided_name = CASE WHEN status = 'pending' THEN ?6 ELSE decided_name END, status = 'approved'
      WHERE id = ?1 AND ${mine}`, actor, by.email, by.name || null),
    ...(status === 'pending' ? [
      step(`INSERT INTO integration_actors(channel, actor, name)
        SELECT ?2, actor, COALESCE(NULLIF(name, ''), 'Customer') FROM integration_requests
        WHERE id = ?1 AND ${mine}`),
    ] : [
      // The original actor and user survive. Never update a member's immutable mapping; issue
      // a fresh membership and cursor, bound to the exact address on every subsequent call.
      step(`DELETE FROM integration_members WHERE channel = ?4 AND actor =
        (SELECT actor FROM integration_requests WHERE id = ?1) AND ${mine}`, channel),
      step(`UPDATE integration_actors SET channel = ?2 WHERE channel = ?4 AND actor =
        (SELECT actor FROM integration_requests WHERE id = ?1) AND ${mine}`, channel),
    ]),
    step(`INSERT INTO integration_members(channel, subject, actor, approved_by, approved_at,
        via, bound_email) SELECT ?2, subject, actor, ?4, unixepoch(),
        'domain:' || substr(email, instr(email, '@') + 1), email FROM integration_requests
      WHERE id = ?1 AND ${mine}`, by.email),
    ...['channel_audiences', 'integration_customers'].map((table) => db.prepare(
      `DELETE FROM ${table} WHERE channel = ?1 AND ${mine}`,
    ).bind(channel, into, token)),
  ];
}

/** The receipt allows a retry to finish inbox cleanup without granting access a second time. */
export async function consolidateAccess(env, args = {}) {
  const {
    id, channel, into, status, by,
  } = args;
  if (!Number.isSafeInteger(id) || !by?.email || !['pending', 'approved'].includes(status)
      || ![channel, into].every((c) => /^c[0-9a-z]{12}$/.test(c)) || channel === into) {
    return { error: 'give the request, both channels, its state and who decides', status: 400 };
  }
  const [claim] = await env.DB.batch(consolidationBatch(env.DB, args));
  if (claim.meta.changes) {
    return { ok: true };
  }
  const prior = await env.DB.prepare(`SELECT 1 FROM integration_log l JOIN integration_requests r
    ON r.id = ?1 AND r.channel = l.channel AND r.status = 'approved'
    WHERE l.channel = ?2 AND l.what = 'channel.consolidated' AND l.was = ?3 AND l.ref = ?4
      AND NOT EXISTS (SELECT 1 FROM integration_customers WHERE channel = ?3)`)
    .bind(id, into, channel, String(id)).first();
  return prior ? { ok: true, already: true }
    : { error: 'the reservation or domain rule changed, or the channel is in use', status: 409 };
}
