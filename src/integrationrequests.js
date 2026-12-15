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

import { slug as toSlug } from './rules.js';
import { domainOf, domainParts, isPublicMail } from './portal/ids.js';
import { portalBound, portalCall } from './portalsource.js';

/**
 * Integration access requests: people a host of the customer portal's integration signed in with
 * its identity provider (Adobe IMS), who are not enrolled yet (docs/PORTAL-INTEGRATION.md,
 * "Access requests"). The portal keeps them (src/portal/integration-requests.js); the inbox reads
 * them through the `PORTAL` binding, as it acts there, and keeps nothing of them. The admin team
 * decides them in its inbox, where each is a thread (src/requestthreads.js), as the portal's
 * lobbies: approving one either maps a new organization (its channel, filed under a team and a
 * customer by hand, as `portal/open` files a lobby's) or enrolls the person in the channel the
 * organization has on that host already (src/admin.js `approveIntegration`).
 *
 * This module shapes what the portal answers, with what approving would start from (`suggest`):
 * a channel name of our convention, `<product>-<customer>`, the customer part short, from the
 * verified mail domain or the organization's name.
 */

/** Words of a company's name that are not its name. */
const NOISE = new Set(['inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'llc', 'llp',
  'ltd', 'limited', 'gmbh', 'ag', 'se', 'sa', 'sas', 'sarl', 'srl', 'spa', 'bv', 'nv', 'oy', 'ab',
  'as', 'aps', 'kk', 'pty', 'pte', 'plc', 'group', 'holding', 'holdings', 'international', 'intl',
  'global', 'worldwide', 'the', 'and', 'of', 'org', 'organization', 'organisation', 'enterprise',
  'prod', 'production', 'stage', 'test', 'dev']);
/** The longest customer part suggested: IMS names are often long. */
const SHORT = 20;
const LIMIT = 100;

const clean = (v, n = 200) => String(v ?? '').trim().slice(0, n);

/** An address's company label (`mail.acme.co.uk` → `acme`), or '' for a public mail domain. */
export function mailCompany(email) {
  const parts = domainParts(domainOf(email));
  if (!parts || isPublicMail(parts.labels.join('.'))) {
    return '';
  }
  const part = toSlug(parts.labels[parts.at]);
  return /[a-z]/.test(part) && part.length >= 2 && part.length <= SHORT ? part : '';
}

/**
 * An organization's name, short: before the first `-`, `:`, `|` or `(` (what IMS names add,
 * `Acme Corp - Marketing (Prod)`), without legal forms and filler words, the first words that fit
 * in twenty characters. '' when nothing is left.
 */
export function orgShort(name) {
  const head = String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .split(/\s[-–—:|]\s|[:|([]/)[0];
  const words = head.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !NOISE.has(w));
  let out = '';
  for (const w of words.slice(0, 3)) {
    const next = out ? `${out}-${w}` : w;
    if (next.length > SHORT) {
      break;
    }
    out = next;
  }
  return out || (words[0] || '').slice(0, SHORT);
}

/**
 * The customer part of a new channel's name: the mail domain's company when there is one and it
 * is no longer than the organization's short name (or the organization has none), else that.
 */
export function customerPart(orgName, email) {
  const mail = mailCompany(email);
  const org = orgShort(orgName);
  if (mail && (!org || mail.length <= org.length || org.startsWith(mail))) {
    return mail;
  }
  return org || mail || 'customer';
}

/** A channel's name by our convention: `<product>-<customer>`, or the customer part alone. */
export const channelName = (product, part) => toSlug(product ? `${product}-${part}` : part).slice(0, 80);

/**
 * The customer the inbox knows already for a request, by mail domain, slug or name; or null.
 * `byDomain`: it matched on the provider-verified address's domain, the only match of these that
 * is not the organization's own free text (src/admin.js `autoApproveIntegration` uses no other).
 */
async function knownOrg(env, r, part) {
  const domain = mailCompany(r.email) ? String(r.email).split('@')[1].toLowerCase() : '';
  return env.DB.prepare(`SELECT slug, name, (?1 != '' AND LOWER(icon) = ?1) AS byDomain FROM orgs
      WHERE (?1 != '' AND LOWER(icon) = ?1)
      OR slug = ?2 OR (?3 != '' AND LOWER(name) = LOWER(?3))
    ORDER BY (?1 != '' AND LOWER(icon) = ?1) DESC, slug = ?2 DESC LIMIT 1`)
    .bind(domain, part, r.orgName || '').first();
}

/** Where the inbox files a portal channel by hand: `{ team, org }` of its manual rules. */
async function routeOf(env, channelId) {
  const { results } = await env.DB.prepare(`SELECT target, value FROM rules WHERE field = 'channel_id'
      AND pattern = ? AND priority = 10 AND target IN ('team', 'org')
      AND (source IS NULL OR source = 'portal') ORDER BY id`)
    .bind(`^${channelId}$`).all();
  const by = Object.fromEntries((results || []).map((x) => [x.target, x.value]));
  return { team: by.team || null, org: by.org || null };
}

// These are inbox settings, not the portal's admission checks. Leave configured channels alone.
const UNUSED = `NOT EXISTS (SELECT 1 FROM threads WHERE source = 'portal' AND channel_id = ?1)
  AND NOT EXISTS (SELECT 1 FROM channel_teams WHERE source = 'portal' AND channel_id = ?1)
  AND NOT EXISTS (SELECT 1 FROM agent_channels WHERE channel_id = ?1)
  AND NOT EXISTS (SELECT 1 FROM channel_requests WHERE source = 'portal' AND channel_id = ?1)`;

const unused = async (db, channel) => Boolean(await db.prepare(`SELECT 1 WHERE ${UNUSED}`)
  .bind(channel).first());

/** Never move an enrolled person across inbox routes. An unfinished filing may lack a rule. */
async function compatible(env, mapping, into) {
  const route = await routeOf(env, into);
  return ['team', 'org'].every((key) => route[key] && (mapping.route[key] === route[key]
    || (mapping.resumable && !mapping.route[key]))) && unused(env.DB, mapping.channel);
}

/** A request as the portal answers it, with where approving would start from. */
async function shape(env, r) {
  const part = customerPart(r.orgName, r.email);
  const org = await knownOrg(env, r, part);
  // The team the host is delegated to, else the one of its product's name: where the inbox has it.
  const slugs = [r.hostTeam, r.product && toSlug(r.product)].filter(Boolean);
  const team = slugs.length ? await env.DB.prepare(`SELECT slug FROM teams
      WHERE slug IN (SELECT value FROM json_each(?1)) ORDER BY slug != ?2 LIMIT 1`)
    .bind(JSON.stringify(slugs), slugs[0]).first() : null;
  const mapping = r.mapping ? { ...r.mapping, route: await routeOf(env, r.mapping.channel) } : null;
  const destination = r.destination && mapping
    && await compatible(env, mapping, r.destination.channel)
    ? r.destination : null;
  // A competing approval can finish its inbox writes after the portal released the ID. The
  // portal receipt lets an admin finish a lost or late cleanup without ever enrolling again.
  const cleanup = r.consolidation && await env.DB.prepare(`SELECT 1 WHERE ${UNUSED} AND (
    EXISTS (SELECT 1 FROM channels WHERE source = 'portal' AND channel_id = ?1)
    OR EXISTS (SELECT 1 FROM channel_audiences WHERE source = 'portal' AND channel_id = ?1)
    OR EXISTS (SELECT 1 FROM rules WHERE source = 'portal' AND field = 'channel_id'
      AND pattern = '^' || ?1 || '$' AND priority = 10 AND target IN ('org', 'team')))`)
    .bind(r.consolidation.channel).first();
  return {
    ...r,
    mapping,
    destination,
    cleanup: Boolean(cleanup),
    suggest: {
      name: channelName(r.product, part),
      org: org ? org.slug : toSlug(part),
      orgName: org ? org.name || org.slug : r.orgName || null,
      known: Boolean(org),
      // Known by the verified mail domain, not by a name (`knownOrg`).
      byDomain: Boolean(org && org.byDomain),
      // The customer part as a slug of its own, for a customer the inbox does not know.
      fresh: toSlug(part),
      // The team of the host (portal migration 0014), else the team of its product, when the
      // inbox has one of that name.
      team: team ? team.slug : null,
      person: r.name || (r.email ? r.email.split('@')[0] : '') || 'Customer',
    },
  };
}

/** Retire only the unused inbox stub and the exact manual rules made at approval. */
export function retireReservation(db, channel) {
  return db.batch([
    db.prepare(`DELETE FROM rules WHERE source = 'portal' AND field = 'channel_id'
      AND pattern = '^' || ?1 || '$' AND priority = 10 AND target IN ('team', 'org') AND ${UNUSED}`)
      .bind(channel),
    ...['channel_audiences', 'channels'].map((table) => db.prepare(`DELETE FROM ${table}
      WHERE source = 'portal' AND channel_id = ?1 AND tenant = ?1 || '.embed.invalid'
      AND ${UNUSED}`).bind(channel)),
  ]);
}

/** The requests the portal keeps, shaped: the pending ones first. [] when it is not bound. */
export async function listIntegrationRequests(env, { limit = LIMIT } = {}) {
  if (!portalBound(env)) {
    return [];
  }
  const res = await portalCall(env, 'accessRequests', {});
  if (!res.ok) {
    throw new Error(res.error || 'the portal did not list its access requests');
  }
  const rows = (res.requests || []).filter((r) => r.status === 'pending')
    .concat((res.requests || []).filter((r) => r.status !== 'pending').slice(0, limit));
  return Promise.all(rows.map((r) => shape(env, r)));
}

/** One request, shaped, or null. */
export async function getIntegrationRequest(env, id) {
  if (!portalBound(env) || !/^\d{1,15}$/.test(clean(id))) {
    return null;
  }
  const res = await portalCall(env, 'accessRequests', { id: Number(id) });
  return res.ok && res.request ? shape(env, res.request) : null;
}

/** Admin only. Pin the operation to the request, state and channel IDs the admin saw. */
export async function consolidateIntegration(env, me, {
  id, channel, into, status,
}) {
  const r = await getIntegrationRequest(env, id);
  const retry = r?.consolidation?.channel === channel && r?.channel === into && Boolean(channel);
  if (!r || (!retry && (r.status !== status || r.mapping?.channel !== channel
      || !r.destination || r.destination.channel !== into))) {
    return { error: 'the request or its route changed: look again', status: 409 };
  }
  const result = await portalCall(env, 'consolidateAccess', {
    id: r.id, channel, into, status, by: { email: me.email, name: me.name },
  });
  if (!result.ok) {
    return result;
  }
  // Repeating the same operation after a lost reply finishes cleanup from the portal's receipt.
  await retireReservation(env.DB, channel);
  return result;
}

/** How many wait; 0 when the portal is not bound or does not answer. */
export async function integrationOpenCount(env) {
  if (!portalBound(env)) {
    return 0;
  }
  const res = await portalCall(env, 'accessRequests', { count: true });
  return res.ok ? Number(res.pending) || 0 : 0;
}

/**
 * The channels of the integration's user-token hosts, as the portal answers them
 * (src/portal/integration-auto.js `listChannels`): each with its auto-approval, the org IDs and
 * mail domains it also catches, its members and the latest auto-approved ones, and where the
 * inbox files it (`route`); with `every`, the assertion hosts' channels too (the Portal page).
 * [] when the portal is not bound.
 */
export async function listIntegrationChannels(env, { every = false } = {}) {
  if (!portalBound(env)) {
    return [];
  }
  const res = await portalCall(env, 'accessChannels', every ? { every: true } : {});
  if (!res.ok) {
    throw new Error(res.error || 'the portal did not list its integration channels');
  }
  return Promise.all((res.channels || []).map(async (c) => ({
    ...c, route: await routeOf(env, c.channel),
  })));
}

/** One channel, as `listIntegrationChannels` has it, or null. */
export async function getIntegrationChannel(env, channel) {
  if (!portalBound(env) || !/^c[0-9a-z]{12}$/.test(clean(channel))) {
    return null;
  }
  const res = await portalCall(env, 'accessChannels', { channel: clean(channel) });
  if (!res.ok || !res.channel) {
    return null;
  }
  return { ...res.channel, route: await routeOf(env, res.channel.channel) };
}
