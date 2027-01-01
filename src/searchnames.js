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

import { activeSince } from './listactivity.js';
import { UNASSIGNED } from './rules.js';
import { orgDomain } from './favicons.js';
import { pacedDatabase } from './d1pace.js';
import { scanDatabase } from './d1session.js';
import { confirmedPairs } from './orgpartners.js';
import { partnerDomains, withoutPartners } from './partners.js';
import { sharesByChannel } from './shares.js';

/**
 * The search box's names (ui/searchnames.js, docs/ARCHITECTURE.md "Search names"): every
 * customer, partner and vendor, channel and person the inbox has threads of, so that what is
 * typed in the search box finds them in the page, at once, without asking the Worker.
 *
 * The cron builds them at most once every STALE_MS (`sweepSearchNames`), its scans of D1 spread
 * over half a minute, and writes them to pile 2's read cache, beside the folder snapshots
 * (`NAMES_KEY`). `GET /api/search/names` answers from there, kept KEEP_MS in the isolate, and the
 * browser keeps the answer for a while (`MAX_AGE`): a page that asks reads no D1, and typing asks
 * nothing at all. Before the first build it answers no names, for a minute (`EMPTY_MAX_AGE`).
 *
 * Names, numbers and team slugs only: no mail address, no message text. Every internal user may
 * read them, as they may read the Customers and Teams pages, which show the same names.
 *
 * Each name is `{ k, id, name, n, at, teams }`: `k` its kind (`org`, `channel`, `person` (one of
 * Adobe's people, `people.id`) or `account` (a customer's, by its `messages.author_key`)), `n` its
 * threads active in the last ACTIVE_DAYS, `at` the day of its latest, `teams` the inboxes its
 * threads are filed under or shared with (indexes into `teams`). An org has its `type` and its
 * `icon` (a domain or an image URL), a channel and an account their `org` and their platform
 * (`src`), a channel its Teams team (`group`) and whether it is archived, a person their ops
 * teams (`on`).
 */

/** Where the cron writes them: pile 2's read cache (docs/ARCHITECTURE.md, "Folder snapshots"). */
export const NAMES_KEY = 'snapshots/search-names.json';
/** The cron builds them again once they are this old. */
export const STALE_MS = 60 * 60 * 1000;
/** An isolate reads them again from R2 after this long. */
export const KEEP_MS = 5 * 60 * 1000;
/** And the browser asks again after this long (seconds). */
export const MAX_AGE = 10 * 60;
/** Or, while there are none yet, after this long (seconds). */
export const EMPTY_MAX_AGE = 60;
export const VERSION = 1;

const day = (at) => (at ? String(at).slice(0, 10) : null);

/** `{ teams, n, at }` for every key: the teams it was seen in, its recent threads, its latest. */
function tally() {
  const by = new Map();
  return {
    add(key, { team, recent = 0, at = null }) {
      const e = by.get(key) || { teams: new Set(), n: 0, at: null };
      if (team) {
        e.teams.add(team);
      }
      e.n += Number(recent) || 0;
      if (at && (!e.at || at > e.at)) {
        e.at = at;
      }
      by.set(key, e);
      return e;
    },
    get: (key) => by.get(key),
    keys: () => by.keys(),
  };
}

/**
 * A person's name as their cards have it (src/personsql.js `NAME`), from their row and their
 * accounts (Slack's first): a full one (with a space) first, then any, then their mail's start.
 */
export function personName(person, accounts = []) {
  const own = String(person.name || '').trim();
  const names = [...accounts].sort((a, b) => (b.source === 'slack') - (a.source === 'slack'))
    .map((a) => String(a.name || '').trim()).filter(Boolean);
  const mail = String(person.email || '');
  return (own.includes(' ') && own) || names.find((n) => n.includes(' ')) || own || names[0]
    || (mail.includes('@') ? mail.slice(0, mail.indexOf('@')) : '') || null;
}

/**
 * The names, built from D1: `{ v, at, teams, names }`, the busiest of each kind first. Two of its
 * queries read every thread and every message, one after the other, and small ones are between and
 * after them: the cron hands it a database that spreads them (`sweepSearchNames`).
 */
export async function buildNames(env, now = Date.now()) {
  const since = activeSince(now);
  const all = async (sql, ...binds) => {
    const stmt = env.DB.prepare(sql);
    return (await (binds.length ? stmt.bind(...binds) : stmt).all()).results || [];
  };
  const teamRows = await all('SELECT slug FROM teams ORDER BY slug');
  const orgRows = await all(`SELECT slug, name, COALESCE(type, 'customer') AS type, icon FROM orgs
    WHERE slug != ?1 AND slug NOT IN (SELECT slug FROM org_merges)`, UNASSIGNED);
  const merged = new Set((await all('SELECT slug FROM org_merges')).map((r) => r.slug));
  const domains = await all('SELECT org, domain FROM domain_counts ORDER BY org, threads DESC');
  // An org's icon without one is its usual mail domain's, never one of its confirmed partners'.
  const confirmed = await confirmedPairs(env);
  const partners = confirmed.size ? await partnerDomains(env) : null;
  // Threads by channel, team and org: one scan, which the orgs' numbers are summed from.
  const byChannel = await all(`SELECT source, tenant, channel_id, team, org,
      MAX(channel_name) AS channel_name, MAX(COALESCE(last_at, any_at)) AS at,
      COUNT(CASE WHEN kind = 'channel' AND last_at >= ?1 THEN 1 END) AS recent
    FROM threads WHERE kind != 'ignore' GROUP BY source, tenant, channel_id, team, org`, since);
  const channelRows = await all(`SELECT source, tenant, channel_id, name, group_name, archived_at
    FROM channels`);
  const shares = await sharesByChannel(env);
  // Who posted, by person (Adobe's) or account (a customer's), the org and the team of the thread.
  const posted = await all(`SELECT m.person, CASE WHEN m.person IS NULL THEN m.author_key END AS account,
      t.org, t.team, MAX(m.at) AS at, COUNT(DISTINCT CASE WHEN m.at >= ?1 THEN m.thread END) AS recent,
      COUNT(DISTINCT m.thread) AS threads
    FROM messages m JOIN threads t ON t.thread = m.thread
    WHERE m.deleted = 0 AND m.counted = 1 AND t.kind != 'ignore'
      AND (m.person IS NOT NULL OR (m.staff = 0 AND m.author_key IS NOT NULL))
    GROUP BY m.person, account, t.org, t.team`, since);
  const peopleRows = await all('SELECT id, name, email, staff FROM people');
  const members = await all('SELECT person, team FROM team_members');
  const accountRows = await all(`SELECT source || ':' || tenant || ':' || user_id AS key, source,
      person, COALESCE(NULLIF(display_name, ''), NULLIF(name, ''), handle) AS name, staff
    FROM identities WHERE kind = 'person'`);

  const teams = teamRows.map((t) => t.slug);
  const index = new Map(teams.map((t, i) => [t, i]));
  const teamList = (set) => [...set].filter((t) => index.has(t)).map((t) => index.get(t))
    .sort((a, b) => a - b);

  // Orgs: its threads' teams, its recent threads, its icon or its usual mail domain.
  const orgs = tally();
  for (const r of byChannel) {
    if (r.org && r.org !== UNASSIGNED && !merged.has(r.org)) {
      orgs.add(r.org, r);
    }
  }
  const domainOf = new Map();
  for (const r of domains) {
    if (!domainOf.has(r.org) && orgDomain(env, r.domain)
      && withoutPartners([r.domain], partners, confirmed.get(r.org)).length) {
      domainOf.set(r.org, r.domain);
    }
  }
  const known = new Map(orgRows.map((o) => [o.slug, o]));
  const orgNames = [...new Set([...known.keys(), ...orgs.keys()])].map((slug) => {
    const o = known.get(slug) || { slug, type: 'customer' };
    const t = orgs.get(slug) || { teams: new Set(), n: 0, at: null };
    return {
      k: 'org',
      id: slug,
      name: o.name || slug,
      type: o.type || 'customer',
      ...(o.icon || domainOf.get(slug) ? { icon: o.icon || domainOf.get(slug) } : {}),
      n: t.n,
      at: day(t.at),
      teams: teamList(t.teams),
    };
  });

  // Channels: the teams they are filed under (a re-filing not done yet: both) and shared with.
  const channels = tally();
  const about = new Map();
  for (const r of byChannel) {
    const key = `${r.source}:${r.tenant}:${r.channel_id}`;
    const e = channels.add(key, r);
    (shares.get(`${r.source}:${r.channel_id}`) || []).forEach((t) => e.teams.add(t));
    const was = about.get(key);
    const org = r.org && r.org !== UNASSIGNED && !merged.has(r.org) ? r.org : null;
    // Its org is that of its latest thread with one.
    const newer = org && (!was?.org || String(r.at || '') > was.orgAt);
    about.set(key, {
      source: r.source,
      org: newer ? org : was?.org || null,
      orgAt: newer ? String(r.at || '') : was?.orgAt || '',
      name: was?.name || r.channel_name || null,
    });
  }
  const channelInfo = new Map(channelRows.map((c) => [`${c.source}:${c.tenant}:${c.channel_id}`, c]));
  const channelNames = [...channels.keys()].map((key) => {
    const c = channelInfo.get(key) || {};
    const a = about.get(key);
    const t = channels.get(key);
    const name = c.name || a.name;
    return name ? {
      k: 'channel',
      id: key,
      name,
      src: a.source,
      ...(a.org ? { org: a.org } : {}),
      ...(c.group_name ? { group: c.group_name } : {}),
      ...(c.archived_at ? { archived: 1 } : {}),
      n: t.n,
      at: day(t.at),
      teams: teamList(t.teams),
    } : null;
  }).filter(Boolean);

  // People: Adobe's by person, a customer's by account, with the org they post for the most.
  const people = tally();
  const accounts = tally();
  const orgCount = new Map();
  for (const r of posted) {
    if (r.person != null) {
      people.add(String(r.person), r);
    } else if (r.account) {
      accounts.add(r.account, r);
      if (r.org && r.org !== UNASSIGNED && !merged.has(r.org)) {
        const m = orgCount.get(r.account) || new Map();
        m.set(r.org, (m.get(r.org) || 0) + (Number(r.threads) || 0));
        orgCount.set(r.account, m);
      }
    }
  }
  const memberOf = new Map();
  for (const m of members) {
    const k = String(m.person);
    memberOf.set(k, [...(memberOf.get(k) || []), m.team]);
  }
  const accountsOf = new Map();
  for (const a of accountRows.filter((x) => x.person != null)) {
    const k = String(a.person);
    accountsOf.set(k, [...(accountsOf.get(k) || []), a]);
  }
  const personNames = peopleRows.map((p) => {
    const k = String(p.id);
    const t = people.get(k);
    const on = memberOf.get(k) || [];
    if ((!p.staff && !on.length) || (!t && !on.length)) {
      return null;
    }
    const name = personName(p, accountsOf.get(k));
    return name ? {
      k: 'person',
      id: k,
      name,
      ...(on.length ? { on: teamList(new Set(on)) } : {}),
      n: t ? t.n : 0,
      at: day(t && t.at),
      teams: teamList(new Set([...(t ? t.teams : []), ...on])),
    } : null;
  }).filter(Boolean);
  const accountInfo = new Map(accountRows.map((a) => [a.key, a]));
  const accountNames = [...accounts.keys()].map((key) => {
    const a = accountInfo.get(key);
    if (!a || a.person != null || a.staff || !String(a.name || '').trim()) {
      return null;
    }
    const t = accounts.get(key);
    const org = [...(orgCount.get(key) || new Map())].sort((x, y) => y[1] - x[1])[0]?.[0];
    return {
      k: 'account',
      id: key,
      name: String(a.name).trim(),
      src: a.source,
      ...(org ? { org } : {}),
      n: t.n,
      at: day(t.at),
      teams: teamList(t.teams),
    };
  }).filter(Boolean);

  const busiest = (a, b) => b.n - a.n || String(b.at || '').localeCompare(String(a.at || ''))
    || a.name.localeCompare(b.name);
  return {
    v: VERSION,
    at: new Date(now).toISOString(),
    teams,
    names: [orgNames, channelNames, personNames, accountNames].flatMap((l) => l.sort(busiest)),
  };
}

/** Writes the names to R2, with when they were built. */
async function writeNames(env, names) {
  const body = JSON.stringify(names);
  await env.CHANNELS.put(NAMES_KEY, body, {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    customMetadata: { at: names.at },
  });
  return body;
}

/**
 * The cron: the names again once they are STALE_MS old (or missing). Every five minutes, in turn
 * with the tick's other heavy jobs (src/schedule.js).
 *
 * Its two scans cost D1 a second or more each, and one right after the other they closed it to
 * everyone. So they read a copy of the database where there is one (`scanDatabase`), each once the
 * ten seconds before it held little else of this job (src/d1pace.js `pacedDatabase`, whose options
 * `pace` is), and so do the small reads after the last: the next job of the tick finds the window
 * empty. A build takes some 25 seconds, and `d1` says what it cost.
 */
export async function sweepSearchNames(env, now = Date.now(), { pace = {} } = {}) {
  if (!env.CHANNELS) {
    return { skipped: 'no bucket' };
  }
  const head = await env.CHANNELS.head(NAMES_KEY);
  const at = head?.customMetadata?.at;
  if (at && now - Date.parse(at) < STALE_MS) {
    return { fresh: at };
  }
  const scans = pacedDatabase(await scanDatabase(env), pace);
  const names = await buildNames({ ...env, DB: scans.db }, now);
  const body = await writeNames(env, names);
  return {
    built: names.names.length,
    bytes: body.length,
    d1: { ...scans.stats, ms: Math.round(scans.stats.ms), max: Math.round(scans.stats.max) },
  };
}

// What the isolate read: one bucket per Worker, whose binding each request wraps anew (COGS).
let kept = null; // { read, body, etag }

/** What the page gets before the cron's first build: no names, asked for again soon. */
const NONE = JSON.stringify({
  v: VERSION, at: null, teams: [], names: [],
});

/**
 * The names as `GET /api/search/names` sends them: `{ body, etag, empty }`, the JSON as R2 has
 * it, kept KEEP_MS by the isolate. Never built here, in a request: before the cron's first build
 * there are none (`empty`), and every isolate that asked would otherwise scan D1 at once.
 */
export async function searchNames(env, { now = Date.now() } = {}) {
  if (kept && now - kept.read < KEEP_MS) {
    return kept;
  }
  const obj = await env.CHANNELS.get(NAMES_KEY);
  if (!obj) {
    return { body: NONE, etag: '"names-none"', empty: true };
  }
  const at = obj.customMetadata?.at || '';
  kept = {
    read: now, body: await obj.text(), etag: `"names-${Date.parse(at) || now}"`, empty: false,
  };
  return kept;
}

/** Forgets what the isolate kept (tests). */
export function forgetSearchNames() {
  kept = null;
}
