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

import {
  ADMITTED, followable, MAX_FOLLOWS, personFollows, personFollowsBy, signInDomains,
} from './follows.js';
import {
  FEATURE_DAYS, inputsOf, oddsOf, PRIOR, reasonOf, TREND_DAYS,
} from './followmodel.js';
import { CONFIRMED, TOPIC_ROWS } from './areas.js';
import { followModel } from './followmodels.js';
import { signalsOf, trendAt } from './followsignals.js';
import { likePattern } from './like.js';
import { orgMailDomains } from './orgpartners.js';
import { AVATAR, NAME } from './personsql.js';
import { inPersonalView, isInternal } from './shares.js';

/**
 * What to follow, suggested (GET /api/follows/suggest; docs/ARCHITECTURE.md, "What to follow,
 * suggested"): products (the tech stack's technologies), topics (areas) and customers, for
 * anyone signed in, on a team or not, ranked by the follow model (src/followmodel.js): the odds
 * that they work on it next month, from where they replied, their channels, what is like their
 * work by meaning, what their colleagues follow, their teams' follows and what is talked about
 * (src/followsignals.js). Each says why (`why`, the signal it owes most to), which customers are
 * at work in it lately (`customers`) and who else follows it (`followers`). With a query (`q`),
 * what matches it by name, followed or not, in the same order.
 *
 * Who sees what: a customer is suggested, and named among a product's or a topic's customers,
 * only where the viewer may see its threads: for an internal viewer (src/shares.js `isInternal`,
 * who sees every thread, as the Topics page does) any, for anyone else those of their own
 * channels (the others are counted). The colleagues who follow something are named for internal
 * viewers only (others get how many), and only those who may still sign in. Never a thread.
 */

export { TREND_DAYS };
/** The suggestions of each kind, and the matches of a query. */
export const SUGGEST = { tech: 6, area: 6, org: 5 };
export const MATCHES = 12;
/**
 * Of each kind's places, this many are kept for what is new to the person: on a signal of theirs
 * (like their work, their colleagues' or their team's follows) but in none of their channels yet,
 * when the model finds any. Without them, where someone replied in many things, those fill the
 * list, and they see their threads already.
 */
export const DISCOVER = 2;
/** Trending only: at least this many threads in the last TREND_DAYS. */
export const MIN_TRENDING = 2;
export const MAX_QUERY = 60;
/** Customers and followers a suggestion names; the rest are counted. */
export const NAMED = 3;
export const FOLLOWERS = 4;
/** A person's signals are kept this long per isolate: the dialog and the inbox both ask. */
const SIGNALS_MS = 10 * 60 * 1000;
const SIGNALS_MAX = 200;

const DAY = 24 * 60 * 60 * 1000;
const since = (now, days) => new Date(now - days * DAY).toISOString();
const ENTRY = 'COALESCE(t.logical_thread, t.thread)';
const KINDS = ['tech', 'area', 'org'];

/** The trending counts are every team's, the same for everyone: an isolate keeps them this long. */
export const TREND_TTL_MS = 60 * 60 * 1000;

const signalCache = new Map();
let trendCache = null;

/** Forgets the signals and trending counts kept (tests). */
export function forgetTrends() {
  signalCache.clear();
  trendCache = null;
}

/** Every product's and topic's conversations lately (src/followsignals.js `trendAt`), kept. */
async function trending(env, now) {
  if (trendCache && trendCache.until > now) {
    return trendCache.value;
  }
  const value = await trendAt(env, new Date(now).toISOString(), TREND_DAYS);
  trendCache = { until: now + TREND_TTL_MS, value };
  return value;
}

/**
 * The areas one may follow (enabled in a team's tree, and confirmed: src/areas.js), with their
 * names: `[{ id, name }]`. The top of the tree only: the suggestions stay on the areas, whose
 * signals are counted (src/areas.js `countedArea`); a topic under one is followed from its thread.
 */
export async function followableAreas(env) {
  const { results } = await env.DB.prepare(`SELECT id, name, enabled FROM (${TOPIC_ROWS})
    WHERE status = '${CONFIRMED}' AND depth = 1 ORDER BY team = 'admin' DESC, team`).all();
  const by = new Map();
  const on = new Set();
  for (const r of results || []) {
    if (!by.has(r.id)) {
      by.set(r.id, { id: r.id, name: r.name || r.id });
    }
    if (r.enabled) {
      on.add(r.id);
    }
  }
  return [...by.values()].filter((a) => on.has(a.id));
}

/** The names of the teams that follow each technology: `Map<tech, [name]>`. */
async function teamsByTech(env) {
  const { results } = await env.DB.prepare(`SELECT f.tech, COALESCE(t.name, f.team) AS name
    FROM team_follows f LEFT JOIN teams t ON t.slug = f.team ORDER BY name`).all();
  const out = new Map();
  for (const r of results || []) {
    out.set(r.tech, [...(out.get(r.tech) || []), r.name]);
  }
  return out;
}

/** The names of the teams that follow each area (migration 0105): `Map<area, [name]>`. */
async function teamsByArea(env) {
  const { results } = await env.DB.prepare(`SELECT f.target AS area, COALESCE(t.name, f.team) AS name
    FROM team_follows_by f LEFT JOIN teams t ON t.slug = f.team WHERE f.kind = 'area'
    ORDER BY name`).all();
  const out = new Map();
  for (const r of results || []) {
    out.set(r.area, [...(out.get(r.area) || []), r.name]);
  }
  return out;
}

/** Customers by slug: `Map<slug, { slug, name, icon, type }>`, for those the admin pages named. */
async function orgNames(env, slugs) {
  if (!slugs.length) {
    return new Map();
  }
  const { results } = await env.DB.prepare(`SELECT slug, name, icon, type FROM orgs
    WHERE slug IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(slugs)).all();
  return new Map((results || []).map((o) => [o.slug, o]));
}

/**
 * Gives each of the customers shown (`[{ id, icon }]`) that has no icon of its own the favicon of
 * its usual mail domain, as the inbox and Customers show it (src/orgpartners.js `orgMailDomains`),
 * not its initial alone. Asked last, once, and for those shown only: it reads every message of
 * theirs, and a person's signals name hundreds of customers.
 */
async function addIcons(env, shown) {
  const bare = shown.filter((o) => !o.icon);
  const domains = await orgMailDomains(env, [...new Set(bare.map((o) => o.id))]);
  for (const o of bare) {
    o.icon = (domains.get(o.id) || [])[0] || null;
  }
}

/**
 * The customers whose name or slug has `q`: those the admin pages named, and the slugs of
 * conversations (by the `threads_org` index, from the start of the slug). At most MATCHES.
 */
async function orgsMatching(env, q) {
  const low = q.toLowerCase();
  const [{ results: named }, { results: slugs }] = await Promise.all([
    env.DB.prepare(`SELECT slug FROM orgs WHERE (name LIKE ?1 ESCAPE '\\' OR slug LIKE ?1 ESCAPE '\\')
      AND slug NOT LIKE '\\_%' ESCAPE '\\' AND COALESCE(type, 'customer') != 'internal'
      ORDER BY name LIMIT ?2`).bind(likePattern(q), MATCHES).all(),
    env.DB.prepare(`SELECT DISTINCT org AS slug FROM threads WHERE org >= ?1 AND org < ?2
      AND kind = 'channel' LIMIT ?3`).bind(low, `${low}\uffff`, MATCHES).all(),
  ]);
  return [...new Set([...(named || []), ...(slugs || [])].map((r) => r.slug))]
    .filter((s) => s && !s.startsWith('_')).slice(0, MATCHES);
}

/** A customer as the suggestions show it: `{ id, name, icon }`. */
const orgOf = (names, slug) => ({
  id: slug,
  name: (names.get(slug) && names.get(slug).name) || slug,
  icon: (names.get(slug) && names.get(slug).icon) || null,
});

/** Whether `text` has every word of `q` in it, as a person searching would mean it. */
const matches = (q) => {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return (...texts) => {
    const hay = texts.filter(Boolean).join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  };
};

const NONE = {
  replied: 0, channels: 0, meaning: 0, peers: 0, team: 0,
};

/**
 * The suggestions, or the matches of `query`, from what was asked for (`suggestFollows`), without
 * D1, so that `npm run ui:dev` makes them from its fake data the same way. `techs` as `followable`
 * answers, `areaList` `[{ id, name }]`, `teams` the names of the teams that follow each
 * technology (`areaTeams`, each area), `trend` the counts everywhere (`{ tech, area }` of Maps of
 * `{ recent, before }`), `signals` the person's (`{ tech, area, org }` of Maps of counts, see
 * src/followsignals.js `signalsOf`), `followed` and `followedBy` what the person follows, `orgs`
 * the customers' slugs that may be suggested (theirs, or those the query found), `names` what
 * the admin pages call them, and `model` the follow model.
 */
export function suggestionsOf({
  query = '', techs, areaList, teams, areaTeams = new Map(), trend, signals, followed, followedBy,
  orgs, names, model = PRIOR,
}) {
  const row = (kind, id, more) => {
    const c = (signals[kind] && signals[kind].get(id)) || NONE;
    const t = trend[kind] && trend[kind].get(id);
    const counts = { ...c, trend: t ? t.recent : 0 };
    return {
      ...more,
      id,
      replied: c.replied || 0,
      mine: c.channels || 0,
      meaning: Math.round((c.meaning || 0) * 100) / 100,
      peers: Math.round((c.peers || 0) * 100) / 100,
      team: Boolean(c.team),
      ...(kind === 'org' ? {} : { recent: t ? t.recent : 0, before: t ? t.before : 0 }),
      score: Math.round(oddsOf(model, inputsOf(kind, counts)) * 1000) / 1000,
      why: reasonOf(model, kind, counts),
      signal: c.replied > 0 || c.channels > 0 || c.meaning > 0 || c.peers > 0 || c.team > 0,
    };
  };
  const tech = techs.map((t) => row('tech', t.tech, {
    name: t.name, product: t.product, icon: t.icon || null, teams: teams.get(t.tech) || [],
  }));
  const area = areaList.map((a) => row('area', a.id, { name: a.name, teams: areaTeams.get(a.id) || [] }));
  const org = orgs.map((s) => row('org', s, orgOf(names, s)));
  const order = (a, b) => b.score - a.score || (b.recent || 0) - (a.recent || 0)
    || a.name.localeCompare(b.name);
  const clean = (x) => {
    const { signal: _, ...out } = x;
    return out;
  };
  const done = { max: MAX_FOLLOWS, days: TREND_DAYS, model: model.prior ? 'prior' : model.at };
  if (query) {
    const has = matches(query);
    return {
      q: query,
      tech: tech.filter((t) => has(t.name, t.product, t.id)).sort(order).slice(0, MATCHES)
        .map(clean),
      area: area.filter((a) => has(a.name, a.id)).sort(order).slice(0, MATCHES).map(clean),
      org: org.sort(order).slice(0, MATCHES).map(clean),
      ...done,
    };
  }
  const suggested = (list, kind) => {
    const already = new Set((kind === 'tech' ? followed : followedBy[kind] || []).map(String));
    const ranked = list.filter((x) => !already.has(String(x.id)))
      .filter((x) => x.signal || (x.recent || 0) >= MIN_TRENDING)
      .sort(order);
    const fresh = ranked.filter((x) => x.signal && !x.replied && !x.mine).slice(0, DISCOVER);
    const rest = ranked.filter((x) => !fresh.includes(x)).slice(0, SUGGEST[kind] - fresh.length);
    return [...rest, ...fresh].sort(order).map(clean);
  };
  return {
    q: null, tech: suggested(tech, 'tech'), area: suggested(area, 'area'), org: suggested(org, 'org'), ...done,
  };
}

/** The search's query: whitespace collapsed, at most MAX_QUERY characters. */
export const cleanQuery = (q) => String(q || '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY);

/** SQL: thread row `alias` is in person `id`'s personal view (an integer, checked), or false. */
const viewOf = (id) => (Number.isInteger(Number(id))
  ? (alias) => inPersonalView(alias, String(Number(id))) : () => '0');

/** Person `me`'s signals (src/followsignals.js) of the FEATURE_DAYS before `now`, kept a while. */
async function signalsFor(env, me, internal, now) {
  const key = `${me.id}|${internal}`;
  const hit = signalCache.get(key);
  if (hit && now - hit.at < SIGNALS_MS) {
    return hit.value;
  }
  const to = new Date(now).toISOString();
  const { signals, trend } = await signalsOf(env, [me.id], since(now, FEATURE_DAYS), to, {
    orgWhere: viewOf(me.id), trendDays: TREND_DAYS, trend: await trending(env, now),
  });
  const value = { signals: signals.get(me.id), trend };
  signalCache.delete(key);
  signalCache.set(key, { at: now, value });
  while (signalCache.size > SIGNALS_MAX) {
    signalCache.delete(signalCache.keys().next().value);
  }
  return value;
}

/**
 * The customers at work lately (TREND_DAYS) in each of the products and topics `items`
 * (`{ tech: [id], area: [id] }`): `Map<'kind:id', { list: [{ id, name, icon }], count }>`, the
 * NAMED busiest of those the viewer may see (`internal`: any; else those in their personal view,
 * by `seen`), `count` all of them; `icon` their own (`addIcons` has the others'). Customers only:
 * not Adobe's own nor public channels.
 */
async function customersIn(env, items, me, internal, now) {
  if (!items.tech.length && !items.area.length) {
    return new Map();
  }
  // From the conversations of those days (`threads_talk`) to their tags (`+`: each thread's, not a
  // search for each tag asked for): a tag has every thread it ever had.
  const seen = internal ? '1' : `CASE WHEN ${viewOf(me.id)('t')} THEN 1 ELSE 0 END`;
  const { results } = await env.DB.prepare(`WITH t AS MATERIALIZED (
      SELECT t.thread, ${ENTRY} AS k, t.org, o.name, o.icon, ${seen} AS seen
      FROM threads t LEFT JOIN orgs o ON o.slug = t.org
      WHERE t.kind IS 'channel' AND t.last_at >= ?3
        AND t.org IS NOT NULL AND t.org NOT LIKE '\\_%' ESCAPE '\\'
        AND COALESCE(o.type, 'customer') = 'customer')
    SELECT 'tech' AS kind, g.tech AS id, t.org, t.name, t.icon, COUNT(DISTINCT t.k) AS n,
      MAX(t.seen) AS seen
    FROM t CROSS JOIN thread_tech g ON g.thread = t.thread
    WHERE +g.tech IN (SELECT value FROM json_each(?1)) GROUP BY g.tech, t.org
    UNION ALL SELECT 'area', g.area, t.org, t.name, t.icon, COUNT(DISTINCT t.k), MAX(t.seen)
    FROM t CROSS JOIN thread_areas g ON g.thread = t.thread
    WHERE +g.area IN (SELECT value FROM json_each(?2)) GROUP BY g.area, t.org`)
    .bind(JSON.stringify(items.tech), JSON.stringify(items.area), since(now, TREND_DAYS)).all();
  const by = new Map();
  for (const r of results || []) {
    const key = `${r.kind}:${r.id}`;
    if (!by.has(key)) {
      by.set(key, []);
    }
    by.get(key).push(r);
  }
  return new Map([...by].map(([key, list]) => [key, {
    list: list.filter((r) => r.seen).sort((a, b) => b.n - a.n || a.org.localeCompare(b.org))
      .slice(0, NAMED).map((r) => ({ id: r.org, name: r.name || r.org, icon: r.icon || null })),
    count: list.length,
  }]));
}

/**
 * The people other than `me` who follow each of `items` (`{ tech, area, org }` of ids), and may
 * still sign in: `Map<'kind:id', { list: [{ id, name, avatar }], count }>`, named (FOLLOWERS,
 * the most recent first) for an internal viewer only.
 */
async function followersIn(env, items, me, internal) {
  const domains = JSON.stringify(signInDomains(env));
  const cols = internal ? `, ${NAME('p.id')} AS name, ${AVATAR('p.id')} AS avatar` : '';
  const [{ results: tech }, { results: by }] = await Promise.all([
    items.tech.length ? env.DB.prepare(`SELECT 'tech' AS kind, f.tech AS target, p.id, f.added_at${cols}
      FROM person_follows f JOIN people p ON p.id = f.person
      WHERE f.tech IN (SELECT value FROM json_each(?1)) AND p.id != ?3 AND ${ADMITTED}`)
      .bind(JSON.stringify(items.tech), domains, me.id).all() : { results: [] },
    items.area.length || items.org.length ? env.DB.prepare(`SELECT f.kind, f.target, p.id, f.added_at${cols}
      FROM person_follows_by f JOIN people p ON p.id = f.person
      WHERE f.kind IN ('area', 'org') AND f.kind || ':' || f.target IN (SELECT value FROM json_each(?1))
        AND p.id != ?3 AND ${ADMITTED}`)
      .bind(JSON.stringify([...items.area.map((a) => `area:${a}`), ...items.org.map((o) => `org:${o}`)]), domains, me.id)
      .all() : { results: [] },
  ]);
  const out = new Map();
  for (const r of [...(tech || []), ...(by || [])]) {
    const k = `${r.kind}:${r.target}`;
    const was = out.get(k) || { list: [], count: 0 };
    was.count += 1;
    if (internal) {
      was.list.push({
        id: r.id, name: r.name, avatar: r.avatar || null, at: r.added_at,
      });
    }
    out.set(k, was);
  }
  for (const v of out.values()) {
    v.list = v.list.sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, FOLLOWERS).map((p) => ({ id: p.id, name: p.name, avatar: p.avatar }));
  }
  return out;
}

/**
 * Suggestions for `me` (`{ id }`), or the matches of query `q`: `{ q, tech, area, org, max, days,
 * model }`, each a list of `{ id, name, replied, mine, meaning, peers, team, recent, before, score,
 * why, customers, customerCount, followers, followerCount }`: `replied` the conversations they
 * replied in, `mine` those of their channels, `meaning` and `peers` shares (0 to 1), `recent` and
 * `before` every team's (none for customers), `score` the model's odds, `why` the signal it owes
 * most to (`replied`, `channels`, `similar`, `peers`, `team` or `trending`). A technology or an
 * area has the `teams` that follow it, a technology its `product` and `icon` (its own, its
 * product's or its vendor's, src/techicon.js), a customer its `icon`.
 */
export async function suggestFollows(env, me, { q = '', now = Date.now() } = {}) {
  const query = cleanQuery(q);
  const internal = isInternal(env, me);
  const [
    techs, areaList, teams, areaTeams, mine, followed, followedBy, found, model,
  ] = await Promise.all([
    followable(env), followableAreas(env), teamsByTech(env), teamsByArea(env),
    signalsFor(env, me, internal, now), personFollows(env, me.id), personFollowsBy(env, me.id),
    query ? orgsMatching(env, query) : null, followModel(env, now),
  ]);
  const { signals, trend } = mine;
  // Customers from the viewer's own channels (`replied`, `channels`, narrowed to their personal
  // view); for an internal viewer, from every signal.
  const own = [...signals.org].filter(([, c]) => internal || c.replied > 0 || c.channels > 0)
    .map(([id]) => id);
  const slugs = found || own;
  const names = await orgNames(env, slugs);
  const orgs = slugs.filter((s) => (names.get(s) ? !['internal', 'public'].includes(names.get(s).type) : true));
  const out = suggestionsOf({
    query,
    techs,
    areaList,
    teams,
    areaTeams,
    trend,
    signals,
    followed,
    followedBy,
    orgs,
    names,
    model,
  });
  const items = Object.fromEntries(KINDS.map((k) => [k, out[k].map((x) => x.id)]));
  const [customers, followers] = await Promise.all([
    customersIn(env, items, me, internal, now), followersIn(env, items, me, internal),
  ]);
  for (const kind of KINDS) {
    out[kind] = out[kind].map((x) => {
      const c = customers.get(`${kind}:${x.id}`);
      const f = followers.get(`${kind}:${x.id}`);
      return {
        ...x,
        ...(kind === 'org' ? {} : { customers: c ? c.list : [], customerCount: c ? c.count : 0 }),
        followers: f ? f.list : [],
        followerCount: f ? f.count : 0,
      };
    });
  }
  await addIcons(env, [...out.org, ...[...out.tech, ...out.area].flatMap((x) => x.customers)]);
  return out;
}
