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
 * verified mail domain or the organization's name. When a customer has a portal channel by that
 * name already, the name gets the organization's own words (`<product>-<customer>-<org words>`),
 * then `-2`, `-3` (`nameSuffixes`).
 */

/** Words of a company's name that are not its name, nor tell its organizations apart. */
const FILLER = new Set(['inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'llc', 'llp',
  'ltd', 'limited', 'gmbh', 'ag', 'se', 'sa', 'sas', 'sarl', 'srl', 'spa', 'bv', 'nv', 'oy', 'ab',
  'as', 'aps', 'kk', 'pty', 'pte', 'plc', 'group', 'holding', 'holdings', 'international', 'intl',
  'global', 'worldwide', 'the', 'and', 'of', 'org', 'organization', 'organisation', 'enterprise']);
/** Words of a company's name that are not its name: the filler and its environments. */
const NOISE = new Set([...FILLER, 'prod', 'production', 'stage', 'test', 'dev']);
/** The longest customer part suggested: IMS names are often long. */
const SHORT = 20;
const LIMIT = 100;
/**
 * Names a new organization's channel is tried by when the first is another's on the host: its
 * name, its organization's words, then `-2` up to `-99` (`nameSuffixes`).
 */
const AUTO_NAMES = 99;

const clean = (v, n = 200) => String(v ?? '').trim().slice(0, n);
const plain = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
const wordsOf = (s) => plain(s).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** Where IMS names add to the company's name: ` - `, `:`, `|` or `(`. */
const ADDED = /\s[-–—:|]\s|[:|([]/;

/** The first of `words` that fit in twenty characters, joined by `-`; else the first, cut. */
function fit(words) {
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
  return fit(wordsOf(plain(name).split(ADDED)[0]).filter((w) => !NOISE.has(w)));
}

/**
 * What tells organization `name` apart from its customer's others, for its channel's name: the
 * words IMS added after ` - `, `:`, `|` or `(` (`Acme Inc. - Marketing (Stage)` gives
 * `marketing-stage`), else those before (`Acme Training Sandbox` gives `training-sandbox`), without
 * filler words and without the words of `own` (the customer part, the customer's name), the
 * first that fit in twenty characters. Environments count here: they tell organizations apart.
 * '' when nothing is left (`Acme Inc.` of customer `acme`).
 */
export function orgWords(name, own = []) {
  const skip = new Set(own.flatMap(wordsOf));
  const keep = (s) => wordsOf(s).filter((w) => !FILLER.has(w) && !skip.has(w));
  const text = plain(name);
  const at = text.search(ADDED);
  const added = at < 0 ? [] : keep(text.slice(at));
  return fit(added.length ? added : keep(at < 0 ? text : text.slice(0, at)));
}

/** `s` and `suffix` joined by `-`, `s` cut so the whole fits in `max`; `s` itself without one. */
export const withSuffix = (s, suffix, max) => (suffix
  ? `${s.slice(0, Math.max(1, max - suffix.length - 1)).replace(/-+$/, '')}-${suffix}` : s);

/**
 * The suffixes a new organization's channel name is tried with, in order: none, the
 * organization's words (`orgWords`, when it has any), then `2`, `3`, … up to `n` names.
 */
export function nameSuffixes(words, n = AUTO_NAMES) {
  const numbered = Array.from({ length: n }, (_, k) => String(k + 2));
  return [...new Set(['', ...(words ? [words] : []), ...numbered])].slice(0, n);
}

/** A new organization's channel name with suffix `s`, and its new customer's slug with it. */
export const nthName = (name, s) => withSuffix(name, s, 79);
export const nthCustomer = (customer, s) => withSuffix(customer, s, 62);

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

/**
 * The first of a new organization's names (`nameSuffixes`) that no portal channel of the inbox
 * has: what the approval form suggests. Only the portal knows what its host has; approving with a
 * name another channel of the host has is refused, and the admin picks another.
 */
async function freeName(env, base, words) {
  const names = nameSuffixes(words).map((s) => nthName(base, s));
  const { results } = await env.DB.prepare(`SELECT name FROM channels WHERE source = 'portal'
      AND name IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(names)).all();
  const taken = new Set((results || []).map((x) => x.name));
  return names.find((n) => !taken.has(n)) || base;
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
  const base = channelName(r.product, part);
  const words = orgWords(r.orgName, [part, org ? org.name : '']);
  return {
    ...r,
    mapping,
    suggest: {
      name: r.status === 'pending' && !r.mapping ? await freeName(env, base, words) : base,
      // `<product>-<customer>`, and what tells the organization apart from the customer's others:
      // the names a new channel is tried by (`nameSuffixes`).
      base,
      words,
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
