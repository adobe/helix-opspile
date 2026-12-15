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

import { isIndividualChannel } from './individual.js';
import { customerTeams, ownedCustomers } from './shares.js';
import { isAdmin, managesTeam } from './roles.js';
import {
  ADOBE_STATUS_EVENTS, adobeStatusItems, adobeStatusPage, feedItems, statuspageItems,
} from './signalfeeds.js';
import { readOnly } from './sqlguard.js';

/**
 * Signals: what a team's or a customer's alert channels and feeds say, for Hunch Engineering
 * (src/hunches.js) and the agents (docs/ARCHITECTURE.md, "Signals"). A team or a customer
 * declares its sources (`sources` in the signals database, env.SIGNALS, a D1 database of its
 * own; signals/migrations): an alert channel of its own (its bots' messages, or all), an
 * Atlassian Statuspage, an RSS or Atom feed. The cron polls them (`pollSignals`): a channel's new
 * messages from the inbox's database, a feed by a conditional GET; each item kept KEEP_DAYS.
 *
 * - **Episodes** (`episodes`): an alert thread holds every firing of one alert, so a burst is its
 *   rate: EPISODE_HOURS with at least EPISODE_MIN items, and EPISODE_LIFT times what the
 *   BASE_DAYS before had in as long. A connector's item (an incident, a post) is an event of its
 *   own. Hunch Engineering groups the episodes that start together in several scopes, and reads
 *   what started before a customers' hunch (`signalsAround`).
 * - **SQL** (`querySignals`): one SELECT over two views, `signals` and `signal_sources`, of the
 *   scopes the asker may read, with a LIMIT (src/sqlguard.js), in the signals database only.
 *
 * Scopes: `team:<slug>`, `org:<slug>`; the admin team's are everyone's. A team's sources are its
 * managers' and the admin team's to change, a customer's those of the teams that own it.
 * Adobe's people read every scope (they see every thread); an agent the scopes of its thread.
 */

export const KINDS = ['channel', 'statuspage', 'rss'];
export const GLOBAL = 'team:admin';
export const KEEP_DAYS = 90;
export const POLL_MS = 15 * 60 * 1000;
export const RETRY_MS = 5 * 60 * 1000;
export const LEASE_MS = 5 * 60 * 1000;
export const CHANNEL_BATCH = 500;
export const CHANNEL_PAGES = 10;
/** A cron run's pages of every channel it polls, together: its D1 writes stay bounded. */
export const RUN_PAGES = 10;
/** What a site with no Statuspage API answers there (not a throttle or a timeout: 429, 408). */
const NO_API = new Set([403, 404, 405, 410]);
export const POLLS_A_RUN = 20;
export const EPISODE_HOURS = 6;
export const EPISODE_MIN = 3;
export const EPISODE_LIFT = 4;
export const BASE_DAYS = 14;
export const MAX_ROWS = 200;
const MAX_CELL = 500;
const TIMEOUT_MS = 10000;
const MAX_BODY = 2 * 1024 * 1024;
/** status.adobe.com's one document of every product's events is larger (8 MB or so). */
const MAX_ADOBE_BODY = 24 * 1024 * 1024;
const DAY = 86400 * 1000;
const HOUR = 3600 * 1000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const signalsOn = (env) => Boolean(env && env.SIGNALS);
const iso = (ms) => new Date(ms).toISOString();
const clean = (v, n = 300) => String(v ?? '').trim().slice(0, n);

async function all(db, sql, ...args) {
  const { results } = await db.prepare(sql).bind(...args).all();
  return results || [];
}

// ---- scopes ----------------------------------------------------------------------------------

/** `{ type, slug }` of a scope key, or null. */
export function parseScope(scope) {
  const m = /^(team|org):([a-z0-9][a-z0-9-]{0,62})$/.exec(String(scope || ''));
  return m ? { type: m[1], slug: m[2] } : null;
}

/**
 * The scopes agent target `t` reads (src/agent/agent.js `target`): a thread agent its thread's
 * team and customer (not an individual channel's customer: only its team), a team's knowledge
 * base its team and the customers it owns, a customer's its own and the teams that own it;
 * the admin team's always.
 */
export async function agentScopes(env, t) {
  const out = new Set([GLOBAL]);
  if (!t) {
    return [...out];
  }
  if (t.team) {
    out.add(`team:${t.team}`);
  }
  const org = t.org && SLUG.test(t.org) ? t.org : null;
  if (t.key) {
    if (org && !t.individual) {
      out.add(`org:${org}`);
    }
  } else if (org) {
    out.add(`org:${org}`);
    (await customerTeams(env, org)).forEach((team) => out.add(`team:${team}`));
  } else if (t.team) {
    (await ownedCustomers(env, [t.team])).forEach((o) => SLUG.test(o) && out.add(`org:${o}`));
  }
  return [...out];
}

/** Whether `me` may change scope `scope`'s sources. */
export async function mayManage(env, me, scope) {
  const s = parseScope(scope);
  if (!s || !me || me.readonly) {
    return false;
  }
  if (s.type === 'team') {
    return managesTeam(me, s.slug);
  }
  return isAdmin(me) || (await customerTeams(env, s.slug)).some((team) => managesTeam(me, team));
}

// ---- sources ---------------------------------------------------------------------------------

const shape = (r) => ({
  id: r.id,
  scope: r.scope,
  kind: r.kind,
  name: r.name,
  url: r.url || null,
  channel: r.channel || null,
  include: r.include,
  enabled: Boolean(r.enabled),
  created_by: r.created_by || null,
  created_at: r.created_at,
  polled_at: r.polled_at || null,
  failed_at: r.failed_at || null,
  error: r.error || null,
  items: r.items ?? null,
  last_at: r.last_at || null,
});

/** The sources of `scopes` (all, where null), with how many items each has and its latest. */
export async function listSources(env, scopes = null) {
  if (!signalsOn(env)) {
    return [];
  }
  const rows = await all(env.SIGNALS, `SELECT s.*, (SELECT COUNT(*) FROM items i WHERE i.source = s.id) AS items,
      (SELECT MAX(at) FROM items i WHERE i.source = s.id) AS last_at
    FROM sources s WHERE ?1 IS NULL OR s.scope IN (SELECT value FROM json_each(?1))
    ORDER BY s.scope, s.name`, scopes ? JSON.stringify(scopes) : null);
  return rows.map(shape);
}

/**
 * Whether `url` may be polled: https, a name (no address, no localhost or internal name). The
 * Worker reaches no private network, and this keeps the feeds to the public web anyway.
 */
export function feedUrl(url) {
  let u;
  try {
    u = new URL(String(url || '').trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.username || u.password || !host.includes('.')
    || /^[\d.]+$/.test(host) || host.includes(':') || /(^|\.)(localhost|local|internal|lan|home|corp)$/.test(host)) {
    return null;
  }
  u.hash = '';
  return u.href;
}

/**
 * The channels a source of `scope` may be: those the inbox files under that team (`team:`) or
 * customer (`org:`), by their latest thread, with their names: `[{ channel, name, platform }]`.
 */
export async function scopeChannels(env, scope) {
  const s = parseScope(scope);
  if (!s) {
    return [];
  }
  const col = s.type === 'team' ? 't.team' : 't.org';
  // Never an individual channel (src/individual.js): each of its threads is one end user's, and
  // no signal of anybody else's.
  const rows = await all(env.DB, `SELECT t.source, t.tenant, t.channel_id, MAX(COALESCE(t.channel_name, '')) AS name,
      MAX(COALESCE(t.last_at, t.any_at)) AS latest FROM threads t
    LEFT JOIN channel_audiences a ON a.source = t.source AND a.tenant = t.tenant AND a.channel_id = t.channel_id
    WHERE ${col} = ? AND t.kind != 'ignore' AND COALESCE(a.audience, 'shared') != 'individual'
    GROUP BY t.source, t.tenant, t.channel_id ORDER BY latest DESC LIMIT 200`, s.slug);
  return rows.map((r) => ({
    channel: `${r.source}:${r.tenant}:${r.channel_id}`, name: r.name || r.channel_id, platform: r.source,
  }));
}

const newId = () => `sig_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

/**
 * `{ scope, kind, name, url?, channel?, include? }`: a new source, for one who may manage the
 * scope (the caller checks `mayManage`). A channel must be one of the scope's.
 */
export async function addSource(env, me, body) {
  if (!signalsOn(env)) {
    return { error: 'Signals are not set up here (no SIGNALS database).', status: 503 };
  }
  const scope = String(body.scope || '');
  const kind = String(body.kind || '');
  if (!parseScope(scope) || !KINDS.includes(kind)) {
    return { error: `Give a scope (team:<slug>, org:<slug>) and a kind (${KINDS.join(', ')}).`, status: 400 };
  }
  let url = null;
  let channel = null;
  let name = clean(body.name, 120);
  if (kind === 'channel') {
    const ch = (await scopeChannels(env, scope)).find((c) => c.channel === String(body.channel || ''));
    if (!ch) {
      return { error: 'Only one of this team\'s or customer\'s own channels.', status: 400 };
    }
    channel = ch.channel;
    name = name || `#${ch.name}`;
  } else {
    url = feedUrl(body.url);
    if (!url) {
      return { error: 'Give the feed\'s https address (a public host name).', status: 400 };
    }
    const adobe = kind === 'statuspage' && adobeStatusPage(url);
    if (adobe && adobe.error) {
      return { error: `${adobe.error[0].toUpperCase()}${adobe.error.slice(1)}.`, status: 400 };
    }
    name = name || new URL(url).hostname;
  }
  const include = body.include === 'all' ? 'all' : 'bots';
  const at = new Date().toISOString();
  const id = newId();
  const res = await env.SIGNALS.prepare(`INSERT INTO sources (id, scope, kind, name, url, channel, include,
      created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
    .bind(id, scope, kind, name, url, channel, include, String(me.email || me.id), at, at).run();
  if (!(res.meta && res.meta.changes)) {
    return { error: 'This scope has that source already.', status: 409 };
  }
  return { ok: true, source: shape((await all(env.SIGNALS, 'SELECT * FROM sources WHERE id = ?', id))[0]) };
}

/** The source `id`'s row, or null. */
export async function sourceRow(env, id) {
  if (!signalsOn(env)) {
    return null;
  }
  return env.SIGNALS.prepare('SELECT * FROM sources WHERE id = ?').bind(String(id || '')).first();
}

/** Removes source `id` and its items (the caller checks `mayManage` of its scope). */
export async function removeSource(env, id) {
  const res = await env.SIGNALS.prepare('DELETE FROM sources WHERE id = ?').bind(String(id || '')).run();
  await env.SIGNALS.prepare('DELETE FROM items WHERE source = ?').bind(String(id || '')).run();
  return res.meta && res.meta.changes ? { ok: true } : { error: 'not found', status: 404 };
}

/** `{ id, enabled }`: turns source `id` off or on again. */
export async function setEnabled(env, id, enabled) {
  const res = await env.SIGNALS.prepare('UPDATE sources SET enabled = ?, updated_at = ? WHERE id = ?')
    .bind(enabled ? 1 : 0, new Date().toISOString(), String(id || '')).run();
  return res.meta && res.meta.changes ? { ok: true } : { error: 'not found', status: 404 };
}

// ---- polling ---------------------------------------------------------------------------------

/** Takes source `id`'s lease, where nobody holds it: the lease's id, or null. */
export async function leaseSource(env, id, now = new Date()) {
  const lease = crypto.randomUUID();
  const res = await env.SIGNALS.prepare(`UPDATE sources SET lease = ?1, leased_until = ?2
    WHERE id = ?3 AND (leased_until IS NULL OR leased_until < ?4)`)
    .bind(lease, iso(now.getTime() + LEASE_MS), id, now.toISOString()).run();
  return res.meta && res.meta.changes ? lease : null;
}

async function timed(url, init) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: ctl.signal, redirect: 'follow' });
  } finally {
    clearTimeout(timer);
  }
}

/** A fetch of `url` as a connector's: its validators sent, `{ unchanged }` on a 304. */
async function fetchFeed(src, url, accept, max) {
  const headers = {
    accept,
    'user-agent': 'opspile-signals (+https://github.com/adobe/helix-opspile)',
  };
  if (src.etag) {
    headers['if-none-match'] = src.etag;
  }
  if (src.modified) {
    headers['if-modified-since'] = src.modified;
  }
  const res = await timed(url, { headers });
  if (res.status === 304) {
    return { unchanged: true };
  }
  if (!res.ok) {
    throw new Error(src.kind === 'statuspage' && NO_API.has(res.status) && !adobeStatusPage(src.url)
      ? `not a Statuspage (HTTP ${res.status} at /api/v2/incidents.json): add its RSS or Atom feed instead`
      : `HTTP ${res.status}`);
  }
  const text = await res.text();
  if (text.length > max) {
    throw new Error('the feed is too large');
  }
  return { text, etag: res.headers.get('etag'), modified: res.headers.get('last-modified') };
}

/**
 * status.adobe.com's events: one document, every product's, which each of its sources asks for
 * with its own validators. The first full answer of a cron run (`memo`, by `pollSignals`, which
 * polls one source at a time) is every later one's of that run, so it is read once a run at most.
 */
async function adobeEvents(src, memo) {
  if (memo && memo.has(ADOBE_STATUS_EVENTS)) {
    return memo.get(ADOBE_STATUS_EVENTS);
  }
  const r = await fetchFeed(src, ADOBE_STATUS_EVENTS, 'application/json', MAX_ADOBE_BODY);
  if (r.unchanged) {
    return r;
  }
  let data;
  try {
    data = JSON.parse(r.text);
  } catch {
    throw new Error('status.adobe.com answered no JSON');
  }
  if (!data || !data.incidentEvent) {
    throw new Error('status.adobe.com answered no events');
  }
  const got = { data, etag: r.etag, modified: r.modified };
  if (memo) {
    memo.set(ADOBE_STATUS_EVENTS, got);
  }
  return got;
}

/**
 * A connector's poll: `{ items, etag, modified }`, `{ unchanged }` on a 304; throws on failure.
 * A Statuspage of status.adobe.com (its whole page, a product's, a cloud's) is Adobe's own
 * format (src/signalfeeds.js `adobeStatusItems`), read once a run (`memo`).
 */
export async function pollFeed(src, memo = null) {
  const adobe = src.kind === 'statuspage' ? adobeStatusPage(src.url) : null;
  if (adobe && adobe.error) {
    throw new Error(adobe.error);
  }
  if (adobe) {
    const got = await adobeEvents(src, memo);
    return got.unchanged ? got : {
      items: adobeStatusItems(got.data, adobe).map((x) => ({ ...x, grp: x.grp || x.ref })),
      etag: got.etag,
      modified: got.modified,
    };
  }
  const base = String(src.url).replace(/\/+$/, '');
  const statuspage = src.kind === 'statuspage';
  const got = await fetchFeed(
    src,
    statuspage ? `${base}/api/v2/incidents.json` : src.url,
    statuspage ? 'application/json' : 'application/rss+xml, application/atom+xml, application/xml, text/xml',
    MAX_BODY,
  );
  if (got.unchanged) {
    return got;
  }
  const { text } = got;
  let items;
  if (statuspage) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('not a Statuspage: no JSON at /api/v2/incidents.json');
    }
    if (!data || !Array.isArray(data.incidents)) {
      throw new Error('not a Statuspage: no incidents at /api/v2/incidents.json');
    }
    items = statuspageItems(data);
  } else {
    if (!/<(rss|feed|rdf:RDF)\b/i.test(text)) {
      throw new Error('not an RSS or Atom feed');
    }
    items = feedItems(text);
  }
  return {
    items: items.map((x) => ({ ...x, grp: x.ref })), etag: got.etag, modified: got.modified,
  };
}

/**
 * A channel's poll: its messages after `cursor` (`<at>|<id>`), from the inbox's database, by its
 * threads active since then: the bots' (and an alert thread's any) or, with `include` all, every
 * one. A channel with no cursor yet starts a week before `now`, the poll's time (the cron's), not
 * the clock's. `{ items, cursor }`, `cursor` the last read: CHANNEL_PAGES of CHANNEL_BATCH at most
 * a poll, and of a cron run's (`memo`) RUN_PAGES those its earlier polls left, one at least.
 */
export async function pollChannel(env, src, now = new Date(), memo = null) {
  const [source, tenant, ...rest] = String(src.channel || '').split(':');
  const channelId = rest.join(':');
  // A channel that became individual since it was declared is read no more: a failure, which
  // its managers see, and its items stay until they remove it.
  if (await isIndividualChannel(env, { source, tenant, channelId })) {
    throw new Error('an individual channel: each thread is one end user\'s, never a signal');
  }
  const [atAfter = '', idAfter = ''] = String(src.cursor || '').split('|');
  const since = atAfter || iso(now.getTime() - 7 * DAY);
  const threads = await all(env.DB, `SELECT t.thread, COALESCE(t.logical_thread, t.thread) AS grp, t.kind,
      t.channel_name, COALESCE(l.title, t.title) AS title
    FROM threads t LEFT JOIN labels l ON l.thread = t.thread
    WHERE t.channel_id = ?1 AND t.source = ?2 AND t.tenant = ?3 AND t.any_at >= ?4`, channelId, source, tenant, since);
  if (!threads.length) {
    return { items: [], cursor: src.cursor || null };
  }
  const byThread = new Map(threads.map((t) => [t.thread, t]));
  // CHANNEL_PAGES pages of CHANNEL_BATCH at most, each after the last: a channel declared with
  // a week behind it (or one that was off) catches up in a poll or two, not a day of them.
  const rows = [];
  const left = memo ? memo.get('pages') ?? RUN_PAGES : CHANNEL_PAGES;
  const pages = Math.max(1, Math.min(CHANNEL_PAGES, left));
  let read = 0;
  for (let page = 0, after = [since, idAfter]; page < pages; page += 1) {
    read += 1;
    // eslint-disable-next-line no-await-in-loop
    const got = await all(env.DB, `SELECT m.thread, m.id, m.at, m.author_kind, m.preview, m.permalink
      FROM messages m WHERE m.thread IN (SELECT value FROM json_each(?1)) AND m.deleted = 0
        AND (m.at > ?2 OR (m.at = ?2 AND m.id > ?3))
      ORDER BY m.at, m.id LIMIT ?4`, JSON.stringify([...byThread.keys()]), after[0], after[1], CHANNEL_BATCH);
    rows.push(...got);
    if (got.length < CHANNEL_BATCH) {
      break;
    }
    after = [got[got.length - 1].at, got[got.length - 1].id];
  }
  if (memo) {
    memo.set('pages', Math.max(0, left - read));
  }
  let cursor = src.cursor || null;
  const items = [];
  for (const m of rows) {
    cursor = `${m.at}|${m.id}`;
    const t = byThread.get(m.thread);
    const wanted = src.include === 'all' || m.author_kind === 'bot' || t.kind === 'alert';
    if (wanted && m.author_kind !== 'system') {
      items.push({
        ref: m.id,
        grp: t.grp,
        at: m.at,
        ends_at: null,
        kind: t.kind === 'alert' || m.author_kind === 'bot' ? 'alert' : 'message',
        service: clean(t.channel_name, 200),
        title: clean(t.title, 300),
        body: clean(m.preview, 2000),
        url: clean(m.permalink, 500),
      });
    }
  }
  return { items, cursor };
}

/** Writes `items` of source `id`: new ones, and the changes of those it has (an incident's). */
async function writeItems(env, id, items, at) {
  const stmts = items.map((x) => env.SIGNALS.prepare(`INSERT INTO items (source, ref, grp, at, ends_at, kind,
      service, title, body, url, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source, ref) DO UPDATE SET ends_at = excluded.ends_at, kind = excluded.kind,
      service = excluded.service, title = excluded.title, body = excluded.body, url = excluded.url`)
    .bind(
      id,
      x.ref,
      x.grp,
      x.at,
      x.ends_at || null,
      x.kind,
      x.service || null,
      x.title || null,
      x.body || null,
      x.url || null,
      at,
    ));
  for (let i = 0; i < stmts.length; i += 50) {
    // eslint-disable-next-line no-await-in-loop
    await env.SIGNALS.batch(stmts.slice(i, i + 50));
  }
}

/**
 * Polls source `src` under lease `lease`: its items written, then what it read (the cursor, the
 * feed's validators) and that it answered, as the holder of the lease only. A failure writes
 * `failed_at` and `error` alone: the items and the cursor stay (a failure is no "nothing new").
 */
export async function pollSource(env, src, lease, now = new Date(), memo = null) {
  const at = now.toISOString();
  try {
    const got = src.kind === 'channel' ? await pollChannel(env, src, now, memo) : await pollFeed(src, memo);
    if (!got.unchanged) {
      const keep = iso(now.getTime() - KEEP_DAYS * DAY);
      await writeItems(env, src.id, got.items.filter((x) => x.at >= keep), at);
    }
    await env.SIGNALS.prepare(`UPDATE sources SET cursor = ?1, etag = ?2, modified = ?3, polled_at = ?4,
        failed_at = NULL, error = NULL, lease = NULL, leased_until = NULL WHERE id = ?5 AND lease = ?6`)
      .bind(
        got.cursor === undefined ? src.cursor : got.cursor,
        got.unchanged ? src.etag : got.etag || null,
        got.unchanged ? src.modified : got.modified || null,
        at,
        src.id,
        lease,
      ).run();
    return {
      id: src.id, items: got.unchanged ? 0 : got.items.length, unchanged: Boolean(got.unchanged),
    };
  } catch (e) {
    const error = String(e.name === 'AbortError' ? 'timed out' : e.message || e).slice(0, 300);
    await env.SIGNALS.prepare(`UPDATE sources SET failed_at = ?1, error = ?2, lease = NULL, leased_until = NULL
      WHERE id = ?3 AND lease = ?4`).bind(at, error, src.id, lease).run();
    return { id: src.id, error };
  }
}

/**
 * Cron: the sources that are due (not polled for POLL_MS, or failed RETRY_MS ago), POLLS_A_RUN of
 * them, each under its lease; then the items older than KEEP_DAYS. `{ polled, failed, pruned }`.
 */
export async function pollSignals(env, now = new Date()) {
  if (!signalsOn(env)) {
    return { result: 'off' };
  }
  const due = await all(
    env.SIGNALS,
    `SELECT * FROM sources WHERE enabled = 1
      AND (leased_until IS NULL OR leased_until < ?1)
      AND (polled_at IS NULL OR polled_at < ?2) AND (failed_at IS NULL OR failed_at < ?3)
    ORDER BY COALESCE(polled_at, '') LIMIT ?4`,
    now.toISOString(),
    iso(now.getTime() - POLL_MS),
    iso(now.getTime() - RETRY_MS),
    POLLS_A_RUN,
  );
  let polled = 0;
  let failed = 0;
  const memo = new Map();
  for (const src of due) {
    // eslint-disable-next-line no-await-in-loop
    const lease = await leaseSource(env, src.id, now);
    if (lease) {
      // eslint-disable-next-line no-await-in-loop
      const r = await pollSource(env, src, lease, now, memo);
      if (r.error) {
        failed += 1;
      } else {
        polled += 1;
      }
    }
  }
  const pruned = await env.SIGNALS.prepare(`DELETE FROM items WHERE rowid IN (SELECT rowid FROM items
    WHERE at < ? LIMIT 5000)`).bind(iso(now.getTime() - KEEP_DAYS * DAY)).run();
  return {
    result: 'ran', due: due.length, polled, failed, pruned: (pruned.meta && pruned.meta.changes) || 0,
  };
}

/**
 * The upstream event a feed's item is: its feed's host and its group. The same Statuspage
 * declared by two scopes, or two products' pages of status.adobe.com that one Adobe event spans,
 * are one event, each scope's item a copy of it.
 */
function eventOf(item) {
  let host = '';
  try {
    host = new URL(item.source_url).hostname.toLowerCase();
  } catch {
    host = item.source;
  }
  return `${host}|${item.grp || item.ref}`;
}

// ---- episodes --------------------------------------------------------------------------------

/**
 * The episodes that started in the EPISODE_HOURS before `now`: a channel's alert thread (`grp`)
 * with at least EPISODE_MIN items in them and EPISODE_LIFT times what the BASE_DAYS before had
 * in as long; and each connector's item of them (an incident, a post). `[{ source, scope,
 * source_name, source_kind, grp, start, count, usual, title, body, url, refs }]`, earliest
 * first. `hours`: another span (signalsAround reads a window).
 */
export async function episodes(env, {
  now = new Date(), since = null, until = null, scopes = null,
} = {}) {
  if (!signalsOn(env)) {
    return [];
  }
  const end = until ? Date.parse(until) : now.getTime();
  const start = since ? Date.parse(since) : end - EPISODE_HOURS * HOUR;
  const span = Math.max(HOUR, end - start);
  const base = start - BASE_DAYS * DAY;
  const scoped = scopes ? JSON.stringify(scopes) : null;
  const [bursts, events] = await Promise.all([
    all(
      env.SIGNALS,
      `WITH recent AS (SELECT i.source, i.grp, COUNT(*) AS n, MIN(i.at) AS first,
          MAX(i.at) AS last FROM items i JOIN sources s ON s.id = i.source
        WHERE s.kind = 'channel' AND i.at >= ?1 AND i.at < ?2
          AND (?4 IS NULL OR s.scope IN (SELECT value FROM json_each(?4)))
        GROUP BY i.source, i.grp HAVING n >= ?5)
      SELECT r.*, s.scope, s.name AS source_name, s.kind AS source_kind,
        (SELECT COUNT(*) FROM items b WHERE b.source = r.source AND b.grp = r.grp AND b.at >= ?3 AND b.at < ?1) AS before,
        (SELECT title FROM items x WHERE x.source = r.source AND x.grp = r.grp AND x.at >= ?1 ORDER BY x.at DESC LIMIT 1) AS title,
        (SELECT body FROM items x WHERE x.source = r.source AND x.grp = r.grp AND x.at >= ?1 ORDER BY x.at DESC LIMIT 1) AS body,
        (SELECT url FROM items x WHERE x.source = r.source AND x.grp = r.grp AND x.at >= ?1 ORDER BY x.at LIMIT 1) AS url
      FROM recent r JOIN sources s ON s.id = r.source`,
      iso(start),
      iso(end),
      iso(base),
      scoped,
      EPISODE_MIN,
    ),
    all(
      env.SIGNALS,
      `SELECT i.*, s.scope, s.name AS source_name, s.kind AS source_kind, s.url AS source_url FROM items i
      JOIN sources s ON s.id = i.source WHERE s.kind != 'channel' AND i.at >= ?1 AND i.at < ?2
        AND (?3 IS NULL OR s.scope IN (SELECT value FROM json_each(?3))) ORDER BY i.at LIMIT 200`,
      iso(start),
      iso(end),
      scoped,
    ),
  ]);
  const out = [];
  for (const b of bursts) {
    const usual = Math.round(((b.before * span) / (BASE_DAYS * DAY)) * 100) / 100;
    if (b.n >= EPISODE_LIFT * usual + EPISODE_MIN) {
      out.push({
        source: b.source,
        scope: b.scope,
        source_name: b.source_name,
        source_kind: 'channel',
        grp: b.grp,
        start: b.first,
        count: b.n,
        usual,
        title: b.title || '',
        body: String(b.body || '').slice(0, 300),
        url: b.url || '',
      });
    }
  }
  for (const e of events) {
    out.push({
      source: e.source,
      scope: e.scope,
      source_name: e.source_name,
      source_kind: e.source_kind,
      grp: `signal:${e.source}:${e.ref}`,
      event: eventOf(e),
      start: e.at,
      ends_at: e.ends_at || null,
      count: 1,
      usual: null,
      title: e.title || '',
      body: String(e.body || '').slice(0, 300),
      url: e.url || '',
      kind: e.kind,
    });
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

/**
 * What started from `before` hours before `at` to `after` after it, of every scope: the episodes
 * of that span, those just before it first. `{ signals, error }`: `error` where the signals
 * database did not answer (no answer, not "nothing happened").
 */
export async function signalsAround(env, at, { before = 72, after = 24, limit = 10 } = {}) {
  const t = Date.parse(at);
  if (!signalsOn(env) || !Number.isFinite(t)) {
    return { signals: [], error: signalsOn(env) ? null : 'off' };
  }
  try {
    const list = await episodes(env, {
      since: iso(t - before * HOUR), until: iso(t + after * HOUR),
    });
    const distance = (e) => {
      const d = Date.parse(e.start) - t;
      return d <= 0 ? -d : d * 4;
    };
    return { signals: list.sort((a, b) => distance(a) - distance(b)).slice(0, limit), error: null };
  } catch (e) {
    return { signals: [], error: String(e.message || e).slice(0, 200) };
  }
}

/** An episode as Clef and the agents read it, in a line. */
export function episodeText(e) {
  const where = `${e.source_name} (${e.scope.replace(':', ' ')}, ${e.source_kind})`;
  if (e.source_kind === 'channel') {
    return `Alert feed ${where}: "${e.title}", ${e.count} alerts since ${e.start.slice(0, 16)} UTC (usually ${e.usual} in as long)${e.body ? `; latest: ${e.body}` : ''}`;
  }
  return `${e.kind === 'incident' ? 'Status incident' : 'Feed entry'} of ${where} at ${e.start.slice(0, 16)} UTC: "${e.title}"${e.body ? `: ${e.body}` : ''}`;
}

// ---- SQL -------------------------------------------------------------------------------------

/**
 * The views a query is given, of `scopes` (null: every one), from the tables by their schema
 * (`main.items`), and the tables' own names shadowed by them: a name the guard missed
 * (src/sqlguard.js) reads the asker's scopes, never the tables (a CTE's name wins over a table's).
 */
export function scopedViews(scopes) {
  const where = scopes ? 'WHERE s.scope IN (SELECT value FROM json_each(?1))' : 'WHERE ?1 IS NULL';
  return `signal_sources AS (SELECT s.id, s.scope, s.kind, s.name, s.url, s.channel, s.include,
      s.enabled, s.polled_at, s.failed_at, s.error FROM main.sources s ${where}),
    signals AS (SELECT i.at, i.ends_at, s.scope, i.source, s.name AS source_name, s.kind AS source_kind,
      i.kind, i.grp, i.service, i.title, i.body, i.url, i.ref FROM main.items i
      JOIN main.sources s ON s.id = i.source ${where}),
    items AS (SELECT * FROM signals), sources AS (SELECT * FROM signal_sources),
    d1_migrations AS (SELECT NULL AS name WHERE 0), sqlite_master AS (SELECT NULL AS name WHERE 0),
    sqlite_schema AS (SELECT NULL AS name WHERE 0)`;
}

/**
 * `sql` (one SELECT over `signals` and `signal_sources`) over the scopes `scopes` (null: all),
 * in the signals database: `{ columns, rows, more }`, MAX_ROWS rows, long values cut; or
 * `{ error }` for a query that is not one read of those views, or that D1 refused.
 */
export async function querySignals(env, { sql, scopes = null }) {
  if (!signalsOn(env)) {
    return { error: 'Signals are not set up here (no SIGNALS database).' };
  }
  const q = readOnly(sql, { refused: ['items', 'sources', 'd1_migrations'] });
  if (q.error) {
    return q;
  }
  const full = `WITH ${scopedViews(scopes)} SELECT * FROM (${q.sql}) LIMIT ${MAX_ROWS + 1}`;
  try {
    const rows = await all(env.SIGNALS, full, scopes ? JSON.stringify(scopes) : null);
    const cut = rows.slice(0, MAX_ROWS).map((r) => Object.fromEntries(Object.entries(r)
      .map(([k, v]) => [k, typeof v === 'string' && v.length > MAX_CELL ? `${v.slice(0, MAX_CELL)}…` : v])));
    return {
      columns: rows.length ? Object.keys(rows[0]) : [], rows: cut, more: rows.length > MAX_ROWS,
    };
  } catch (e) {
    return { error: `D1: ${String(e.message || e).replace(/\s+/g, ' ').slice(0, 300)}` };
  }
}

/**
 * The latest signals of `scopes` (null: all), without SQL, narrowed by `query`, of the `days`
 * before `now`: `{ rows }`.
 */
export async function recentSignals(env, {
  scopes = null, days = 7, query = '', limit = 50, now = new Date(),
} = {}) {
  if (!signalsOn(env)) {
    return { error: 'Signals are not set up here (no SIGNALS database).' };
  }
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean)
    .slice(0, 6);
  const like = words.map((_, i) => `AND LOWER(COALESCE(i.title, '') || ' ' || COALESCE(i.body, '') || ' ' || COALESCE(i.service, '')) LIKE ?${i + 4}`).join(' ');
  const rows = await all(
    env.SIGNALS,
    `SELECT i.at, s.scope, s.name AS source_name, s.kind AS source_kind, i.kind,
      i.service, i.title, SUBSTR(i.body, 1, 300) AS body, i.url FROM items i JOIN sources s ON s.id = i.source
    WHERE i.at >= ?1 AND (?2 IS NULL OR s.scope IN (SELECT value FROM json_each(?2))) ${like}
    ORDER BY i.at DESC LIMIT ?3`,
    iso(now.getTime() - Math.max(1, Math.min(KEEP_DAYS, Number(days) || 7)) * DAY),
    scopes ? JSON.stringify(scopes) : null,
    Math.max(1, Math.min(MAX_ROWS, Number(limit) || 50)),
    ...words.map((w) => `%${w.replace(/[%_]/g, '')}%`),
  );
  return { rows };
}
