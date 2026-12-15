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
 * A team's overview, the first section of its page in Teams (ui/admin.js `showOverview`), for
 * every internal user (docs/ARCHITECTURE.md, "Team overview"):
 *
 * - `GET /api/teams`: every ops team, with how many people are on it, for the list.
 * - `GET /api/teams/profile?team=`: the team's last WEEKS weeks, from D1 alone:
 *   - its **members**, each with a picture, their title, how much they posted (anywhere) week by
 *     week, and what the threads they posted in are about (Clef's areas and technologies, the
 *     ones that set them apart from the rest of the team first) and for whom (customers); and,
 *     for whoever may invite them, whether they use the inbox (`invite`,
 *     src/inboxinvite.js);
 *   - its **customers**, by how much was said in the team's threads of each;
 *   - its **collaborators**: Adobe's people on other teams (or none) who post in its threads;
 *   - its **technologies**: those it follows, those of its catalog (its knowledge base's
 *     products/, src/catalog.js), and the others Clef sees most in its threads;
 *   - its **knowledge base**: its entries by type, listed for whoever may read it
 *     (src/kbaccess.js), counted for everyone else; and whether it has a stack drawing.
 *
 * "The team's threads" are its inbox's conversations: the threads filed under it, those of the
 * channels shared with it (src/shares.js) and those that show a technology it follows
 * (src/follows.js), active in the window. Names, numbers, pictures and titles only: no message
 * text, and no mail address, leaves the Worker. What was said in them, and by whom, is stored
 * (`teamCore`, src/profilesnapshots.js: the cron counts it every hour, src/profilerefresh.js); the
 * team, its members and follows (`teamInputs`) and its knowledge base (`teamKb`) are read on every
 * view, and a team changed since it was counted is counted again then.
 */

import { ADMIN_TEAM, managesTeam } from './roles.js';
import { readStored, storedOr } from './profilesnapshots.js';
import { activeSince } from './listactivity.js';
import { mayRead } from './kbaccess.js';
import { invitable } from './inboxinvite.js';
import { mondayOf, weeksTo } from './trends.js';
import { LAYERS, STACK_PATH } from './stack.js';
import { AVATAR, NAME, TITLE } from './personsql.js';
import { iconMaps, withIcons } from './techicon.js';
import { CONTACTS, personSlug } from './agent/okf.js';
import { catchesTopic, countedArea } from './areas.js';

/** The weeks an overview counts, up to this one. */
export const WEEKS = 26;
/** How long a team's vendors are kept, per isolate (src/vendors.js). */
export const CACHE_MS = 5 * 60000;
/** At most this many of each list. */
export const MAX_CUSTOMERS = 15;
export const MAX_COLLABORATORS = 15;
export const MAX_SEEN = 12;
/** What sets a member apart: at most this many areas and technologies each, and customers. */
export const MAX_EXPERTISE = 4;
export const MAX_KEY_CUSTOMERS = 3;
/** Entries listed per type of the knowledge base. */
export const MAX_ENTRIES = 8;
/** The types of the catalog (shown as technologies) and the files that are no entries. */
export const CATALOG_TYPES = new Set(['Vendor', 'Product', 'Feature', 'Category', 'Area', 'System Prompt']);
export const UNASSIGNED = '_unassigned';

/**
 * SQL: the team's threads (`thread`), `?1` the team, `?2` the first day counted: the
 * conversations filed under it, in the channels shared with it, and those that show a
 * technology it follows or that Clef puts in an area it follows, with a message by a person since.
 */
const SCOPE = `scope AS (
    SELECT h.thread FROM threads h WHERE h.team = ?1 AND h.kind = 'channel' AND h.last_at >= ?2
    UNION SELECT h.thread FROM channel_teams s JOIN threads h ON h.source = s.source
      AND h.channel_id = s.channel_id WHERE s.team = ?1 AND h.kind = 'channel' AND h.last_at >= ?2
    UNION SELECT x.thread FROM team_follows f JOIN thread_tech g ON g.tech = f.tech
      JOIN threads x ON x.thread = g.thread
      WHERE f.team = ?1 AND x.kind = 'channel' AND x.last_at >= ?2
    UNION SELECT x.thread FROM team_follows_by f JOIN thread_areas a ON ${catchesTopic('a.area', 'f.target')}
      JOIN threads x ON x.thread = a.thread
      WHERE f.team = ?1 AND f.kind = 'area' AND x.kind = 'channel' AND x.last_at >= ?2)`;

/** SQL: the platform accounts of the team's members (`person`, `key` as messages.author_key). */
const KEYS = `keys AS (SELECT DISTINCT i.person, i.source || ':' || i.tenant || ':' || i.user_id AS key
    FROM identities i JOIN team_members m ON m.person = i.person AND m.team = ?1)`;

/** SQL: each member's messages of the window, by thread. */
const MINE = `mine AS (SELECT keys.person, g.thread, COUNT(*) AS n FROM keys
    JOIN messages g ON g.author_key = keys.key AND g.at >= ?2
    WHERE g.deleted = 0 AND g.counted = 1 GROUP BY 1, 2)`;

/** SQL: the Monday of the week of `col`, as YYYY-MM-DD (src/trends.js `mondayOf`). */
export const WEEK = (col) => `date(${col}, '-6 days', 'weekday 1')`;

/**
 * The team's threads' messages, from rows of `{ id, org, day, key, n, staff, last }` (by thread,
 * day and Adobe's account, `key` null for the rest): `threadWeeks`, `{ id, org, week, n, staff,
 * last }` by thread and week; `threadDays`, `{ day, n }` the threads active each day; and
 * `staffKeys`, `{ key, week, n, threads, last }` by Adobe's account and week.
 */
export function fromDays(rows) {
  const mondays = new Map();
  const weekOf = (day) => {
    if (!mondays.has(day)) {
      mondays.set(day, mondayOf(day));
    }
    return mondays.get(day);
  };
  const weeks = new Map();
  const days = new Map();
  const staff = new Map();
  const later = (a, b) => (!a || (b && b > a) ? b : a);
  for (const r of rows) {
    if (r.day) {
      const week = weekOf(r.day);
      const k = `${r.id} ${week}`;
      const w = weeks.get(k) || {
        id: r.id, org: r.org, week, n: 0, staff: 0, last: null,
      };
      w.n += r.n;
      w.staff += r.staff || 0;
      w.last = later(w.last, r.last);
      weeks.set(k, w);
      days.set(r.day, (days.get(r.day) || new Set()).add(r.id));
      if (r.key) {
        const sk = `${r.key} ${week}`;
        const s = staff.get(sk) || {
          key: r.key, week, n: 0, ids: new Set(), last: null,
        };
        s.n += r.n;
        s.ids.add(r.id);
        s.last = later(s.last, r.last);
        staff.set(sk, s);
      }
    }
  }
  return {
    threadWeeks: [...weeks.values()],
    threadDays: [...days].map(([day, ids]) => ({ day, n: ids.size })),
    staffKeys: [...staff.values()].map(({ ids, ...s }) => ({ ...s, threads: ids.size })),
  };
}

/** A list of `n` zeros, one a week. */
export const zeros = (n) => Array.from({ length: n }, () => 0);

/**
 * `{ key: { ... , weekly } }` from rows of `{ [by], week, n }`: `n` added up per key and week
 * (into `weekly`, by the index of the week), and `extra(row, entry)` for the rest.
 */
export function byWeek(rows, by, weeks, extra = () => {}) {
  const at = new Map(weeks.map((w, i) => [w, i]));
  const out = new Map();
  for (const r of rows) {
    const k = r[by];
    if (!out.has(k)) {
      out.set(k, {
        weekly: zeros(weeks.length), n: 0, last: null,
      });
    }
    const e = out.get(k);
    const i = at.get(r.week);
    if (i !== undefined) {
      e.weekly[i] += r.n;
    }
    e.n += r.n;
    if (r.last && (!e.last || r.last > e.last)) {
      e.last = r.last;
    }
    extra(r, e);
  }
  return out;
}

/**
 * What sets each member apart, of one kind of tag (an area, a technology): `rows` of `{ person,
 * what, n, threads }`, each member's messages in the threads with that tag. A tag scores by how
 * much more of the member's messages it has than of the team's (its lift), times how many threads
 * it was in, on a log scale: a tag everyone has counts for its threads alone, and one a member
 * has much more than the rest comes first, from a few threads on. A tag of one thread counts
 * only for whoever has nothing more. `{ person: [{ id, n, threads }] }`.
 */
export function distinctive(rows, totals, { most = MAX_EXPERTISE } = {}) {
  const all = [...totals.values()].reduce((s, n) => s + n, 0);
  const tagTotal = new Map();
  for (const r of rows) {
    tagTotal.set(r.what, (tagTotal.get(r.what) || 0) + r.n);
  }
  const per = new Map();
  for (const r of rows) {
    const mine = totals.get(r.person) || 0;
    if (mine && all) {
      const lift = (r.n / mine) / (tagTotal.get(r.what) / all);
      const score = Math.log2(1 + r.threads) * lift;
      per.set(r.person, [...(per.get(r.person) || []), {
        id: r.what, n: r.n, threads: r.threads, score,
      }]);
    }
  }
  const out = new Map();
  for (const [person, tags] of per) {
    const sorted = tags.sort((a, b) => b.score - a.score || b.threads - a.threads
      || String(a.id).localeCompare(String(b.id)));
    const more = sorted.filter((t) => t.threads > 1);
    out.set(person, (more.length ? more : sorted).slice(0, most)
      .map(({ id, n, threads }) => ({ id, n, threads })));
  }
  return out;
}

/** The names of the technologies, as `team`'s catalog has them, else the admin team's. */
export function techNames(rows, team) {
  const by = new Map();
  // The team's own first, then the admin team's, then any other's.
  const rank = (r) => [team, ADMIN_TEAM, r.team].indexOf(r.team);
  for (const r of rows) {
    const was = by.get(r.tech);
    if (!was || rank(r) < rank(was)) {
      by.set(r.tech, r);
    }
  }
  return by;
}

/**
 * What people change on team `slug`, read live on every view (src/profilesnapshots.js): the team
 * (null for none), the threads filed under it and the channels shared with it, its members, the
 * technologies and areas it follows and the technologies of its catalog.
 */
export async function teamInputs(env, slug) {
  const db = env.DB;
  const [team, filed, shares, members, follows, areaFollows, catalog] = await Promise.all([
    db.prepare(`SELECT t.slug, t.name, t.self_managed,
        (SELECT COUNT(*) FROM channel_teams s WHERE s.team = t.slug) AS shared
      FROM teams t WHERE t.slug = ?`).bind(slug).first(),
    // Which threads are filed under it (their number and rowids, from the index): a thread refiled
    // or a channel moved to or from it counts it again.
    db.prepare('SELECT COUNT(*) AS n, TOTAL(rowid) AS ids FROM threads WHERE team = ?').bind(slug).first(),
    db.prepare('SELECT source, channel_id FROM channel_teams WHERE team = ? ORDER BY 1, 2').bind(slug)
      .all().then((r) => r.results || []),
    db.prepare(`SELECT p.id, ${NAME('p.id')} AS name, m.role, ${AVATAR('p.id')} AS avatar,
        ${TITLE('p.id')} AS title
      FROM team_members m JOIN people p ON p.id = m.person WHERE m.team = ? ORDER BY p.id`)
      .bind(slug).all().then((r) => r.results || []),
    db.prepare('SELECT tech, added_at FROM team_follows WHERE team = ? ORDER BY tech').bind(slug).all()
      .then((r) => r.results || []),
    // The areas it follows, which put threads in its scope as its technologies do.
    db.prepare('SELECT target FROM team_follows_by WHERE team = ? AND kind = \'area\' ORDER BY 1')
      .bind(slug).all().then((r) => r.results || []),
    db.prepare('SELECT tech FROM tech_stack WHERE team = ? AND enabled = 1 ORDER BY tech').bind(slug)
      .all().then((r) => r.results || []),
  ]);
  return {
    team, filed, shares, members, follows, areaFollows, catalog,
  };
}

/** The team's knowledge base, read live on every view: its concepts and its row. */
export async function teamKb(env, slug) {
  const db = env.DB;
  const [concepts, base] = await Promise.all([
    db.prepare('SELECT type, path, title, description FROM kb_concepts WHERE repo = ? ORDER BY title')
      .bind(`kb-team-${slug}`).all().then((r) => r.results || []),
    db.prepare('SELECT repo, entries FROM knowledge_bases WHERE kind = \'team\' AND slug = ?')
      .bind(slug).first(),
  ]);
  return { concepts, base };
}

/**
 * The overview of team `slug` without its knowledge base (`withTeamKb` draws it over them), as
 * src/profilesnapshots.js keeps it: null for none. `inputs` are `teamInputs`, read already.
 */
export async function teamCore(env, slug, { now = new Date(), inputs = null } = {}) {
  const weeks = weeksTo(now, WEEKS);
  const since = `${weeks[0]}T00:00:00.000Z`;
  const db = env.DB;
  const q = (sql, ...args) => db.prepare(sql).bind(slug, since, ...args).all()
    .then((r) => r.results || []);
  const [{
    team, members, follows, catalog,
  }, channelRow, posts, tags, days, threadTech] = await Promise.all([
    inputs || teamInputs(env, slug),
    db.prepare(`SELECT COUNT(DISTINCT channel_id) AS channels FROM threads WHERE team = ?
        AND kind = 'channel'`).bind(slug).first(),
    // What each member posted, anywhere, week by week.
    q(`WITH ${KEYS} SELECT keys.person, ${WEEK('g.at')} AS week, COUNT(*) AS n, MAX(g.at) AS last
      FROM keys JOIN messages g ON g.author_key = keys.key AND g.at >= ?2
      WHERE g.deleted = 0 AND g.counted = 1 GROUP BY 1, 2`),
    // And what about, for whom: the areas, technologies and customers of their threads.
    q(`WITH ${KEYS}, ${MINE}
      SELECT person, 'all' AS kind, NULL AS what, SUM(n) AS n, COUNT(*) AS threads FROM mine
        GROUP BY person
      UNION ALL SELECT mine.person, 'area', a.area, SUM(mine.n), COUNT(*) FROM mine
        JOIN thread_areas a ON a.thread = mine.thread WHERE ${countedArea('a.area')} GROUP BY 1, 3
      UNION ALL SELECT mine.person, 'tech', x.tech, SUM(mine.n), COUNT(*) FROM mine
        JOIN thread_tech x ON x.thread = mine.thread GROUP BY 1, 3
      UNION ALL SELECT mine.person, 'org', h.org, SUM(mine.n), COUNT(*) FROM mine
        JOIN threads h ON h.thread = mine.thread LEFT JOIN orgs o ON o.slug = h.org
        WHERE h.kind = 'channel' AND h.org != '${UNASSIGNED}'
          AND COALESCE(o.type, 'customer') NOT IN ('internal', 'public') GROUP BY 1, 3`),
    // The team's threads, day by day: what was said in each, how much of it by Adobe, and by
    // which of Adobe's accounts (`key`, null for the rest). The chart, the days, the customers,
    // the technologies and the collaborators are all counted from these, read once: each read of
    // the threads' messages is most of what the overview costs (a thread by its rowid, which is
    // shorter than its key).
    q(`WITH ${SCOPE} SELECT h.rowid AS id, h.org, date(g.at) AS day,
        CASE WHEN g.staff = 1 THEN g.author_key END AS key, COUNT(*) AS n,
        SUM(g.staff) AS staff, MAX(g.at) AS last
      FROM scope JOIN threads h ON h.thread = scope.thread
        JOIN messages g ON g.thread = scope.thread AND g.at >= ?2
      WHERE g.deleted = 0 AND g.counted = 1 GROUP BY 1, 3, 4`),
    // And what Clef sees in them.
    q(`WITH ${SCOPE} SELECT h.rowid AS id, x.tech FROM scope JOIN threads h ON h.thread = scope.thread
        JOIN thread_tech x ON x.thread = scope.thread`),
  ]);
  if (!team) {
    return null;
  }
  const { threadWeeks, threadDays, staffKeys } = fromDays(days);
  const at = new Map(weeks.map((w, i) => [w, i]));

  // The members: what they posted, and what sets them apart.
  const posted = byWeek(posts, 'person', weeks);
  const all = new Map(tags.filter((t) => t.kind === 'all').map((t) => [t.person, t]));
  const totals = new Map([...all].map(([p, t]) => [p, t.n]));
  const of = (kind) => tags.filter((t) => t.kind === kind);
  const areas = distinctive(of('area'), totals);
  const tech = distinctive(of('tech'), totals);
  const orgsOf = new Map();
  for (const t of of('org').sort((a, b) => b.n - a.n)) {
    orgsOf.set(t.person, [...(orgsOf.get(t.person) || []), {
      slug: t.what, n: t.n, threads: t.threads,
    }]);
  }

  // What the rest is looked up by, all at once below: the customers' orgs, Adobe's accounts in
  // the threads, the technologies' and the areas' names.
  const orgs = byWeek(threadWeeks, 'org', weeks, (r, e) => {
    e.staff = (e.staff || 0) + (r.staff || 0);
    e.ids = (e.ids || new Set()).add(r.id);
  });
  const orgSlugs = [...orgs.keys()].filter((o) => o !== UNASSIGNED);
  const weeksOf = new Map();
  for (const r of threadWeeks) {
    weeksOf.set(r.id, [...(weeksOf.get(r.id) || []), r]);
  }
  const seenBy = new Map();
  for (const { id, tech: t } of threadTech) {
    if (!seenBy.has(t)) {
      seenBy.set(t, { n: 0, weekly: zeros(weeks.length) });
    }
    const e = seenBy.get(t);
    e.n += 1;
    for (const r of weeksOf.get(id) || []) {
      if (at.has(r.week)) {
        e.weekly[at.get(r.week)] += r.n;
      }
    }
  }
  const followed = new Map(follows.map((f) => [f.tech, f.added_at]));
  const mine = new Set(catalog.map((c) => c.tech));
  const seenTop = [...seenBy].filter(([id]) => !followed.has(id) && !mine.has(id))
    .sort((a, b) => b[1].n - a[1].n).slice(0, MAX_SEEN).map(([id]) => id);
  const memberTech = [...tech.values()].flat().map((t) => t.id);
  const wantedTech = [...new Set([...followed.keys(), ...mine, ...seenTop, ...memberTech])];
  const areaIds = [...new Set([...areas.values()].flat().map((a) => a.id))];
  const keys = [...new Set(staffKeys.map((r) => r.key))];
  const lookUp = (ids, sql, ...args) => (ids.length ? db.prepare(sql)
    .bind(JSON.stringify(ids), ...args).all().then((r) => r.results || []) : []);
  const [orgRows, accounts, nameRows, areaRows] = await Promise.all([
    lookUp(orgSlugs, `SELECT slug, name, type, icon FROM orgs
      WHERE slug IN (SELECT value FROM json_each(?))`),
    lookUp(keys, `SELECT i.source || ':' || i.tenant || ':' || i.user_id AS key, i.person, i.kind,
        COALESCE(i.display_name, i.name) AS name
      FROM identities i WHERE i.source || ':' || i.tenant || ':' || i.user_id
        IN (SELECT value FROM json_each(?))`),
    lookUp(wantedTech, `SELECT team, tech, name, vendor, product, kind, layer, path FROM tech_stack
      WHERE tech IN (SELECT value FROM json_each(?))`),
    // The areas' names, the team's own words first.
    lookUp(areaIds, `SELECT id, name FROM areas
      WHERE id IN (SELECT value FROM json_each(?)) ORDER BY team = ? DESC, team = ? DESC`, slug, ADMIN_TEAM),
  ]);

  // The customers, with the members who work each most.
  const orgInfo = new Map(orgRows.map((o) => [o.slug, o]));
  const workers = new Map();
  for (const [person, list] of orgsOf) {
    for (const o of list) {
      workers.set(o.slug, [...(workers.get(o.slug) || []), { id: person, n: o.n }]);
    }
  }
  const customers = [...orgs].filter(([org]) => org !== UNASSIGNED
      && !['internal', 'public'].includes(orgInfo.get(org)?.type || 'customer'))
    .map(([org, o]) => ({
      slug: org,
      name: orgInfo.get(org)?.name || null,
      type: orgInfo.get(org)?.type || 'customer',
      icon: orgInfo.get(org)?.icon || null,
      messages: o.n,
      staff: o.staff,
      threads: o.ids.size,
      weekly: o.weekly,
      last: o.last,
      members: (workers.get(org) || []).sort((a, b) => b.n - a.n).slice(0, 4).map((w) => w.id),
    }))
    .sort((a, b) => b.messages - a.messages || a.slug.localeCompare(b.slug));

  // The collaborators: Adobe's people in the team's threads who are not on it. A person's
  // accounts count as one; an account without a person as its own.
  const accountOf = new Map(accounts.map((r) => [r.key, r]));
  const staffWeeks = staffKeys.map((r) => {
    const i = accountOf.get(r.key);
    return {
      ...r, person: i ? i.person : null, kind: i ? i.kind : null, name: i ? i.name : null,
    };
  });
  const onTeam = new Set(members.map((m) => m.id));
  const collab = [...byWeek(
    staffWeeks.filter((r) => !(r.person && onTeam.has(r.person)) && (r.kind || 'person') === 'person')
      .map((r) => ({ ...r, who: r.person ? `p:${r.person}` : `a:${r.key}` })),
    'who',
    weeks,
    (r, e) => {
      e.person = r.person ?? null;
      e.name = e.name || r.name || null;
      e.threads = (e.threads || 0) + r.threads;
    },
  )].sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]));
  const top = collab.slice(0, MAX_COLLABORATORS);
  const ids = top.map(([, c]) => c.person).filter(Boolean);
  const [whoRows, teamRows] = await Promise.all([
    lookUp(ids, `SELECT p.id, ${NAME('p.id')} AS name, ${AVATAR('p.id')} AS avatar,
        ${TITLE('p.id')} AS title, p.staff FROM people p
      WHERE p.id IN (SELECT value FROM json_each(?))`),
    lookUp(ids, `SELECT m.person, t.slug, t.name FROM team_members m JOIN teams t ON t.slug = m.team
      WHERE m.person IN (SELECT value FROM json_each(?)) ORDER BY t.name`),
  ]);
  const who = new Map(whoRows.map((r) => [r.id, r]));
  const teamsOf = new Map();
  for (const r of teamRows) {
    teamsOf.set(r.person, [...(teamsOf.get(r.person) || []), { slug: r.slug, name: r.name }]);
  }
  const collaborators = top.map(([, c]) => {
    const p = c.person ? who.get(c.person) : null;
    return {
      id: c.person,
      name: (p && p.name) || c.name || null,
      avatar: (p && p.avatar) || null,
      title: (p && p.title) || null,
      teams: (c.person && teamsOf.get(c.person)) || [],
      messages: c.n,
      // Threads a week, added up (as `active` of a customer).
      active: c.threads,
      weekly: c.weekly,
      last: c.last,
    };
  });

  // The technologies: followed, of the catalog, and seen in the threads; what was said in the
  // threads that show one, week by week.
  const names = techNames(nameRows, slug);
  const techOut = [...new Set([...followed.keys(), ...mine, ...seenTop])].map((id) => {
    const n = names.get(id);
    const s = seenBy.get(id);
    return {
      tech: id,
      name: (n && n.name) || id,
      vendor: (n && n.vendor) || null,
      product: (n && n.product) || null,
      kind: (n && n.kind) || null,
      layer: (n && n.layer) || null,
      // Its file in the team's knowledge base, where the catalog is the team's.
      path: mine.has(id) && n && n.team === slug ? n.path : null,
      followed: followed.has(id),
      catalog: mine.has(id),
      threads: s ? s.n : 0,
      weekly: s ? s.weekly : zeros(weeks.length),
    };
  }).sort((a, b) => b.threads - a.threads || a.name.localeCompare(b.name));
  const areaName = new Map();
  for (const a of areaRows) {
    if (!areaName.has(a.id)) {
      areaName.set(a.id, a.name);
    }
  }

  const orgName = new Map(customers.map((c) => [c.slug, c]));
  const memberOut = members.map((m) => {
    const p = posted.get(m.id);
    const a = all.get(m.id);
    return {
      id: m.id,
      name: m.name || null,
      role: m.role,
      avatar: m.avatar || null,
      title: m.title || null,
      messages: p ? p.n : 0,
      threads: a ? a.threads : 0,
      weekly: p ? p.weekly : zeros(weeks.length),
      last: p ? p.last : null,
      areas: (areas.get(m.id) || []).map((x) => ({ ...x, name: areaName.get(x.id) || x.id })),
      tech: (tech.get(m.id) || []).map((x) => ({ ...x, name: names.get(x.id)?.name || x.id })),
      customers: (orgsOf.get(m.id) || []).slice(0, MAX_KEY_CUSTOMERS).map((o) => ({
        ...o,
        name: orgName.get(o.slug)?.name || null,
        icon: orgName.get(o.slug)?.icon || null,
      })),
    };
  }).sort((a, b) => b.messages - a.messages || String(a.name).localeCompare(String(b.name)));

  // Everything said in the team's threads, week by week: by Adobe's people, and in how many;
  // and how many were active each day, from the first week's Monday on.
  const activity = {
    messages: zeros(weeks.length),
    staff: zeros(weeks.length),
    threads: zeros(weeks.length),
    days: zeros(7 * weeks.length),
  };
  const first = Date.parse(`${weeks[0]}T00:00:00Z`);
  for (const r of threadDays) {
    const i = Math.round((Date.parse(`${r.day}T00:00:00Z`) - first) / 86400000);
    if (i >= 0 && i < activity.days.length) {
      activity.days[i] = r.n;
    }
  }
  for (const r of threadWeeks) {
    const i = at.get(r.week);
    if (i !== undefined) {
      activity.messages[i] += r.n;
      activity.staff[i] += r.staff || 0;
      activity.threads[i] += 1;
    }
  }
  const threadCount = weeksOf.size;
  return {
    team: {
      slug: team.slug,
      name: team.name,
      self_managed: Boolean(team.self_managed),
      channels: (channelRow && channelRow.channels) || 0,
      shared: team.shared || 0,
    },
    weeks,
    // The layers of a stack (src/stack.js), which the technologies are in.
    layers: LAYERS.map(({ id, name }) => ({ id, name })),
    activity,
    threadCount,
    members: memberOut,
    customers: customers.slice(0, MAX_CUSTOMERS),
    customerCount: customers.length,
    collaborators,
    collaboratorCount: collab.length,
    tech: techOut,
  };
}

/**
 * `teamCore`'s numbers with the team's knowledge base (`teamKb`): each member's profile on the
 * team, their Contact there (src/person.js), and its entries by type, the catalog left out (it is
 * the technologies).
 */
export function withTeamKb(core, { concepts, base }) {
  const contacts = new Map(concepts.filter((c) => c.type === 'Contact').map((c) => [c.path, c]));
  const types = new Map();
  for (const c of concepts) {
    if (c.type && !CATALOG_TYPES.has(c.type) && c.path !== STACK_PATH) {
      types.set(c.type, [...(types.get(c.type) || []), {
        path: c.path, title: c.title || c.path, description: c.description || null,
      }]);
    }
  }
  return {
    ...core,
    members: core.members.map((m) => {
      const slugOf = personSlug(m.name);
      const contact = slugOf ? contacts.get(`${CONTACTS}/${slugOf}.md`) : null;
      return {
        ...m,
        profile: contact && contact.description
          ? { path: contact.path, description: contact.description } : null,
      };
    }),
    kb: base ? {
      repo: base.repo,
      entries: base.entries ?? null,
      stack: concepts.some((c) => c.path === STACK_PATH),
      types: [...types].map(([type, list]) => ({ type, n: list.length, entries: list }))
        .sort((a, b) => b.n - a.n || a.type.localeCompare(b.type)),
    } : null,
  };
}

/** The overview of team `slug`, as everyone sees it (`viewer` adds the rest): null for none. */
export async function teamNumbers(env, slug, { now = new Date() } = {}) {
  const [core, kb] = await Promise.all([teamCore(env, slug, { now }), teamKb(env, slug)]);
  return core && withTeamKb(core, kb);
}

/** The Monday of the last week of the window of `now`, which a stored overview is counted for. */
export const windowWeek = (now) => weeksTo(now, WEEKS).at(-1);

/**
 * GET /api/teams/profile?team=: `teamCore` as stored (src/profilesnapshots.js) unless the team
 * changed since, its knowledge base as it is now, and what `me` may do and read.
 */
export async function teamProfile(env, me, slug, { now = new Date() } = {}) {
  const key = String(slug || '');
  if (!key || key === UNASSIGNED) {
    return { error: 'no such team', status: 404 };
  }
  const [stored, inputs, kb] = await Promise.all([
    readStored(env, 'team', key), teamInputs(env, key), teamKb(env, key),
  ]);
  if (!inputs.team) {
    return { error: 'no such team', status: 404 };
  }
  const core = await storedOr(env, 'team', key, {
    now,
    week: windowWeek(now),
    stored,
    inputs,
    count: () => teamCore(env, key, { now, inputs }),
  });
  if (!core) {
    return { error: 'no such team', status: 404 };
  }
  const numbers = withTeamKb(core, kb);
  const [readable, invites, icons] = await Promise.all([
    numbers.kb ? mayRead(env, me, { kind: 'team', slug: key }) : false,
    // Who of them does not use the inbox, and may be invited to it (src/inboxinvite.js): live,
    // not stored, as it is the viewer's too.
    invitable(env, me, numbers.members.map((m) => m.id)),
    iconMaps(env).catch(() => ({ tech: {} })),
  ]);
  return {
    ...numbers,
    // Each technology with its icon as it is now (src/techicon.js), not as it was stored.
    tech: withIcons(numbers.tech, icons),
    // The members' profiles are the knowledge base's: for whoever may read it.
    members: numbers.members.map((m) => ({
      ...m,
      ...(readable ? {} : { profile: null }),
      ...(invites.has(m.id) ? { invite: invites.get(m.id) } : {}),
    })),
    // The entries' titles for whoever may read the knowledge base; their number for everyone.
    kb: numbers.kb && {
      ...numbers.kb,
      readable,
      types: numbers.kb.types.map((t) => ({
        type: t.type, n: t.n, entries: readable ? t.entries.slice(0, MAX_ENTRIES) : [],
      })),
      stack: readable && numbers.kb.stack,
    },
    may: { manage: managesTeam(me, key) },
  };
}

/** GET /api/teams: every ops team, `[{ slug, name, members, self_managed }]`, by name. */
export async function teamDirectory(env) {
  const { results } = await env.DB.prepare(`SELECT t.slug, t.name, t.self_managed,
      (SELECT COUNT(*) FROM team_members m WHERE m.team = t.slug) AS members,
      (SELECT COUNT(*) FROM threads th WHERE th.team = t.slug AND th.last_at >= ?) AS recent,
      (SELECT MAX(th.last_at) FROM threads th WHERE th.team = t.slug) AS latest
    FROM teams t ORDER BY t.name`).bind(activeSince()).all();
  return (results || []).map((t) => ({ ...t, self_managed: Boolean(t.self_managed) }));
}
