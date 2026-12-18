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
 * The Topics page's API, for every internal user: the members of the ops teams, and Adobe's
 * people on none (docs/ARCHITECTURE.md, "Topic maps"):
 *
 * - `GET /api/topics`: the newest topic map, every team's areas (src/areas.js), what the viewer
 *   follows, every team's name, and what they may change: the areas of which teams
 *   (`may.areas`), and a rebuild.
 * - `POST /api/topics`: builds a map now, for the admin team and team managers, and the topics of
 *   the first of the threads it does not have (the cron finds the rest).
 * - `GET /api/topics/trends`: what the page's trends count (src/trends.js `trendsData`), kept a
 *   few minutes; `GET /api/topics/trends/match?term=` the threads a word or a phrase (`~…`) is in
 *   or about; `GET /api/topics/trends/threads?ids=` some of the threads, to list them.
 * - `POST /api/areas { team, id, title, what, status? }`, `PUT /api/areas { team, id, title?,
 *   what?, enabled?, status? }`, `DELETE /api/areas { team, id }`: an area or a topic of `team`'s
 *   knowledge base, `id` its path (`cdn`, `cdn/purges`), as a file at `areas/<id>.md` written as
 *   the viewer (the admin team any team's, a manager their teams'). A rename is a new title: the
 *   id, and the labels that have it, stay. A topic may go under another team's area; one under
 *   no team's is written all the same, and listed as orphaned.
 * - `POST /api/areas/move { team, id, under }`, `POST /api/areas/merge { team, id, into,
 *   intoTeam? }`: a topic moved under another, or merged into one beside it, in one conditional
 *   write (`moveArea`, `mergeArea`), or into one of another team's knowledge base in two
 *   (`mergeAcross`); `GET /api/topics/proposed`: New and proposed (src/topicpage.js), and the
 *   merges half done.
 * - `GET /api/topics` has the tree too (src/topicpage.js `topicTree`: the map's threads by path)
 *   and what each cluster of the kept maps stands for (`clusterPaths`), how much of each area its
 *   confirmed topics cover (src/topiccoverage.js, counts only), and the trends' data the paths'
 *   names and the taxonomy's marks (`withTree`); and which products are Adobe's and the layer of
 *   each, for the sidebar (`topicCatalog`).
 */

import { readText } from './agent/repos.js';
import { writeKnowledge } from './agent/kbwrite.js';
import {
  AREA_TYPE, areaFile, AREAS, CONFIRMED, isTopicId, MAX_TOPIC_ID, parentOf, parseArea, STATUSES,
  typeOf, withAreaFields,
} from './areas.js';
import { scalar, splitFrontmatter } from './agent/okf.js';
import { json } from './http.js';
import { underlying } from './d1batch.js';
import { linkPreview } from './linkpreview.js';
import { ADMIN_TEAM, isAdmin, managedTeams } from './roles.js';
import { buildTopicMap, latestTopicMap } from './topicmap.js';
import {
  askRebuild, rebuildState, sendTopicJob, unqueued,
} from './topicrebuild.js';
import { foundTopics } from './topicdrafts.js';
import { topicTeams } from './topicteams.js';
import { areaCoverage } from './topiccoverage.js';
import { reviewedTopics } from './topicreviews.js';
import { preparedDecisions } from './topicdecisions.js';
import { dismissBalance } from './topicbalance.js';
import { KB_IO } from './topicconfirm.js';
import {
  clusterPaths, decisionOf, proposedTopics, taxonomyEvents, topicTree, treeRows,
} from './topicpage.js';
import { iconMaps } from './techicon.js';
import { ADOBE } from './catalog.js';
import { LAYERS, techLayers } from './stack.js';
import {
  assignPending, matchTerm, trendsData, trendThreads,
} from './trends.js';

/**
 * How long GET /api/topics/trends is kept, per database (the binding, not the wrappers each
 * request puts it in, src/d1batch.js `underlying`): it reads every thread of a year.
 */
export const TRENDS_TTL_MS = 5 * 60000;
const trendsCache = new WeakMap();
/**
 * How long each area's coverage (src/topiccoverage.js) is kept for GET /api/topics, per database
 * as the trends are: a read of every area's threads of 26 weeks (under 200 ms on production), which
 * the backfill moves by a few threads a minute at most.
 */
export const COVERAGE_TTL_MS = 5 * 60000;
const coverageCache = new WeakMap();

/** Each area's coverage, kept COVERAGE_TTL_MS; null where it could not be read (none is shown). */
async function coverageOf(env) {
  const hit = coverageCache.get(underlying(env.DB));
  if (hit && Date.now() - hit.at < COVERAGE_TTL_MS) {
    return hit.coverage;
  }
  const coverage = await areaCoverage(env).catch(() => null);
  if (coverage) {
    coverageCache.set(underlying(env.DB), { at: Date.now(), coverage });
  }
  return coverage;
}

/** The teams whose areas `me` may change: every team for the admin team, else those they manage. */
async function areaTeams(env, me) {
  if (isAdmin(me)) {
    const { results } = await env.DB.prepare('SELECT slug FROM teams ORDER BY slug = ? DESC, slug')
      .bind(ADMIN_TEAM).all();
    return (results || []).map((r) => r.slug);
  }
  return managedTeams(me);
}

/**
 * Every team's areas and the topics under them, as the page lists them: `parent` the path above
 * one, `orphaned` when that is no team's, `found` for a topic the cron proposed
 * (src/topicdrafts.js): how many threads and customers the last map that matched it counted,
 * never which; `review` for a draft its knowledge base's agent reviewed (src/topicreviews.js
 * `reviewedTopics`): where it stands, what it changed and its commit, and its closing sentences.
 */
async function allAreas(env) {
  const [found, reviewed] = await Promise.all([foundTopics(env), reviewedTopics(env)]);
  const { results } = await env.DB.prepare(`SELECT a.team, a.id, a.name, a.what, a.enabled, a.path,
      a.changed_by, a.changed_at, a.status, a.parent, a.depth, a.confirmed_by, a.confirmed_at,
      a.confirmed_via, (SELECT p.name FROM people p WHERE p.email = a.confirmed_by) AS confirmed_name
    FROM areas a ORDER BY a.id, a.team = ? DESC, a.team`).bind(ADMIN_TEAM).all();
  const paths = new Set((results || []).map((r) => r.id));
  const reviewOf = (key) => {
    const r = reviewed.get(key);
    if (!r) {
      return null;
    }
    const { found: moved, ...review } = r;
    return { review, moved };
  };
  return (results || []).map((r) => ({
    team: r.team,
    id: r.id,
    name: r.name,
    what: r.what,
    enabled: Boolean(r.enabled),
    path: r.path,
    by: r.changed_by || null,
    at: r.changed_at || null,
    status: r.status || CONFIRMED,
    parent: r.parent || null,
    depth: r.depth || 1,
    ...(r.parent && !paths.has(r.parent) ? { orphaned: true } : {}),
    ...(r.confirmed_by || r.confirmed_at ? {
      confirmed: {
        by: r.confirmed_by,
        at: r.confirmed_at,
        via: r.confirmed_via,
        ...(r.confirmed_name ? { name: r.confirmed_name } : {}),
      },
    } : {}),
    // A draft the agent moved has the cron's counts where it went.
    ...(found.get(`${r.team}\u0000${r.id}`) || reviewOf(`${r.team}\u0000${r.id}`)?.moved
      ? { found: found.get(`${r.team}\u0000${r.id}`) || reviewOf(`${r.team}\u0000${r.id}`).moved }
      : {}),
    ...(reviewOf(`${r.team}\u0000${r.id}`) ? { review: reviewOf(`${r.team}\u0000${r.id}`).review } : {}),
  }));
}

/**
 * The merges across knowledge bases half done, for the Topics page: open (`topic_merges`) and
 * the merged file deleted (its first write landed, or its path is no longer in its team's tree),
 * each with how many threads and follows are still under the old path, counted, never which.
 */
export async function openMerges(env) {
  const { results } = await env.DB.prepare(`SELECT m.team, m.path, m.into_team, m.into_path, m.name,
      m.at, m.deleted_at,
      (SELECT COUNT(*) FROM thread_areas t WHERE t.area = m.path) AS threads,
      (SELECT COUNT(*) FROM person_follows_by f WHERE f.kind = 'area' AND f.target = m.path)
        + (SELECT COUNT(*) FROM team_follows_by f WHERE f.kind = 'area' AND f.target = m.path) AS follows
    FROM topic_merges m WHERE m.done_at IS NULL AND (m.deleted_at IS NOT NULL
      OR NOT EXISTS (SELECT 1 FROM areas a WHERE a.team = m.team AND a.id = m.path))
    ORDER BY m.at`).all().catch(() => ({ results: [] }));
  return (results || []).map((r) => ({
    team: r.team,
    id: r.path,
    intoTeam: r.into_team,
    into: r.into_path,
    name: r.name,
    at: r.at,
    threads: Number(r.threads) || 0,
    follows: Number(r.follows) || 0,
  }));
}

/**
 * What the sidebar of the Topics page sorts the products by (ui/topicnav.js), from the catalog
 * (src/catalog.js, tech_stack): which technologies are Adobe's (`adobe`: the portal's, or one
 * under adobe/), the layer of each (`layer`, src/stack.js: the admin team's file first, then
 * the other teams'), and the layers in their order, with their names (`layers`). An id from
 * before a move (tech_moves) is as the technology it is now, as labels may still name it.
 */
export async function topicCatalog(env) {
  const [{ results: rows }, { results: moved }] = await Promise.all([
    env.DB.prepare('SELECT tech, layer, portal FROM tech_stack ORDER BY team = ? DESC, team')
      .bind(ADMIN_TEAM).all(),
    env.DB.prepare('SELECT old, tech FROM tech_moves').all().catch(() => ({ results: [] })),
  ]);
  const layer = techLayers(rows);
  const adobe = new Set((rows || []).filter((r) => r.portal || String(r.tech).startsWith(`${ADOBE}/`))
    .map((r) => r.tech));
  for (const m of moved || []) {
    if (!layer[m.old] && layer[m.tech]) {
      layer[m.old] = layer[m.tech];
    }
    if (adobe.has(m.tech)) {
      adobe.add(m.old);
    }
  }
  return { adobe: [...adobe].sort(), layer, layers: LAYERS.map(({ id, name }) => ({ id, name })) };
}

/** GET /api/topics. `follows` is the viewer's, as GET /api/follows answers it. */
export async function topicsPage(env, me, follows) {
  const [
    latest, areas, teams, names, memberships, icons, clusters, rebuild, coverage, picks, catalog,
  ] = await Promise.all([
    latestTopicMap(env), allAreas(env), areaTeams(env, me),
    env.DB.prepare('SELECT slug, name FROM teams ORDER BY slug').all(),
    env.DB.prepare('SELECT person, team FROM team_members ORDER BY person, team').all(),
    iconMaps(env).catch(() => ({ tech: {}, product: {} })),
    clusterPaths(env).catch(() => ({})),
    rebuildState(env).catch(() => null),
    coverageOf(env),
    topicTeams(env),
    topicCatalog(env).catch(() => null),
  ]);
  // The map's threads by path (Clef's answers): the bubbles of the tree (src/topicpage.js).
  const tree = latest ? await topicTree(env, latest.map.threads.map((t) => t.key))
    .catch(() => null) : null;
  const members = {};
  for (const m of memberships.results || []) {
    (members[m.person] ||= []).push(m.team);
  }
  return json({
    latest,
    available: Boolean(env.CONTENT && env.AI),
    areas,
    // Every team's name: the map's people are grouped by theirs (ui/topicgraph.js).
    teams: Object.fromEntries((names.results || []).map((t) => [t.slug, t.name || t.slug])),
    // The teams each Adobe person is on now, so a person is in a team bubble only when on it.
    members,
    // The icons of the products (src/techicon.js): by technology, and by the product a group is.
    icons,
    // Which products are Adobe's and the layer of each (`topicCatalog`), for the sidebar; null
    // when it could not be read (the sidebar then lists them as the graph has them).
    catalog,
    follows,
    // The tree's paths and the map's threads in each; which file each kept map's clusters stand
    // for now, for the addresses of clusters from before (`topic:<n>`).
    tree,
    clusters,
    // What a Rebuild does now, and what the last reconcile came to (src/topicrebuild.js).
    rebuild,
    // Which team's knowledge base Clef would put each topic in, by path (src/topicteams.js).
    teamPicks: picks,
    // How much of each area its confirmed topics cover (src/topiccoverage.js): counts only.
    coverage,
    may: { areas: teams, rebuild: teams.length > 0 },
  });
}

/**
 * GET /api/topics/proposed: the page's New and proposed, as `me` may see it (src/topicpage.js),
 * with the changes the agent prepared (`prepared`, src/topicdecisions.js), and the merges across
 * knowledge bases half done (`merging`, `openMerges`), each with its `decision` (src/topicpage.js
 * `decisionOf`). `opts.prepared` stands in for the prepared changes (the UI preview's).
 */
export async function proposedPage(env, me, opts = {}) {
  // What the agent prepared for each proposal (src/topicdecisions.js), by its key, which
  // `decisionOf` takes; and those a person applied or dismissed, listed no more.
  const { prepared, decided } = opts.prepared ? { prepared: opts.prepared, decided: new Set() }
    : await preparedDecisions(env).catch(() => ({ prepared: new Map(), decided: new Set() }));
  const [proposed, teams, merging] = await Promise.all([
    proposedTopics(env, me, { prepared }), areaTeams(env, me), openMerges(env),
  ]);
  return json({
    ...proposed,
    ...(proposed.features
      ? { features: proposed.features.filter((f) => !decided.has(f.key)) } : {}),
    merging: merging.map((m) => ({ ...m, decision: decisionOf('half', m) })),
    may: { areas: teams },
  });
}

/**
 * POST /api/topics/balance/dismiss `{ key }`: a balance proposal dismissed (src/topicbalance.js
 * `dismissBalance`), for who may change the areas of every team with a file of its paths: no
 * map proposes it again.
 */
export async function dismissBalanceApi(env, me, body) {
  const teams = await areaTeams(env, me);
  if (!teams.length) {
    return json({ error: 'the admin team and team managers decide the taxonomy\'s proposals' }, 403);
  }
  const got = await dismissBalance(env, body?.key, me.email || me.name || 'someone', teams);
  return got.error ? json({ error: got.error }, got.status) : json(got);
}

/**
 * POST /api/topics: a Rebuild, for whoever may change areas. Once the newest reconciled map is
 * MIN_RECONCILE_GAP old it proposes topics: asked, and built, reconciled and split by a queue job
 * (src/topicrebuild.js), 202 with `rebuild`, which GET /api/topics/rebuild then follows. Else a
 * map only, built here as before, with `why` no topics are proposed and from when they are; a 409
 * while one that proposes topics is under way.
 */
export async function rebuildTopics(env, me, now = new Date()) {
  if (!(await areaTeams(env, me)).length) {
    return json({ error: 'the admin team and team managers build the topic map' }, 403);
  }
  if (!env.CONTENT || !env.AI) {
    return json({ error: 'a topic map needs the CONTENT index and Workers AI' }, 503);
  }
  const by = (me && me.name) || 'someone';
  const id = await askRebuild(env, by, now);
  if (id) {
    try {
      await sendTopicJob(env, { topicmap: id });
    } catch (e) {
      await unqueued(env, id, e);
      return json({ error: `could not queue the rebuild: ${e.message}` }, 503);
    }
    return json({ rebuild: await rebuildState(env, now) }, 202);
  }
  const state = await rebuildState(env, now);
  if (state.asked) {
    return json({ error: 'a rebuild that proposes topics is under way', rebuild: state }, 409);
  }
  const built = await buildTopicMap(env, { by });
  if (built.error) {
    return json({ error: built.error }, 400);
  }
  await assignPending(env);
  trendsCache.delete(underlying(env.DB));
  return json({
    latest: await latestTopicMap(env),
    available: true,
    rebuild: state,
    why: state.last ? `a map only: topics were proposed from a map at ${state.last.at}, and a`
      + ` rebuild proposes them again from ${state.next}` : 'a map only',
  });
}

/** GET /api/topics/rebuild: what a Rebuild does now, and what the last reconcile came to. */
export async function rebuildPage(env) {
  return json({ rebuild: await rebuildState(env) });
}

/**
 * The trends' data with the tree (src/topicpage.js): each path the threads are in, named and said
 * whether it counts (confirmed, on and under counted paths: what the chart shows unless drafts are
 * asked for), and the taxonomy's marks (`events`), each at its week.
 */
export async function withTree(env, body) {
  const [rows, events] = await Promise.all([
    treeRows(env), taxonomyEvents(env, `${body.weeks[0]}T00:00:00.000Z`).catch(() => []),
  ]);
  const week = (at) => {
    let w = -1;
    body.weeks.forEach((x, i) => {
      if (`${x}T00:00:00.000Z` <= at) {
        w = i;
      }
    });
    return w;
  };
  return {
    ...body,
    // An area a team's tree has as dismissed or retired counts no more; one of no team's tree
    // (a built-in area labels from before name) does.
    areas: (body.areas || []).map((a) => ({ ...a, counted: rows.get(a.id)?.counted ?? true })),
    paths: (body.paths || []).map((id) => {
      const r = rows.get(id);
      return r ? {
        id, name: r.name, parent: r.parent, depth: r.depth, status: r.status, counted: r.counted,
      } : {
        // A path no team's tree has now (removed, or moved and not relabeled): counted nowhere.
        id, name: id, parent: parentOf(id), depth: id.split('/').length, status: 'gone', counted: false,
      };
    }),
    events: events.map((e) => ({ ...e, week: week(e.at) })).filter((e) => e.week >= 0),
  };
}

/** /api/topics/trends…, for every internal user (src/api.js checks). */
export async function trendsApi(env, me, request, url) {
  const { pathname } = url;
  if (pathname === '/api/topics/trends/preview' && request.method === 'GET') {
    return linkPreview(url.searchParams.get('url'));
  }
  if (pathname === '/api/topics/trends' && request.method === 'GET') {
    const hit = trendsCache.get(underlying(env.DB));
    if (hit && Date.now() - hit.at < TRENDS_TTL_MS && url.searchParams.get('fresh') !== '1') {
      return json(hit.body);
    }
    const body = await withTree(env, await trendsData(env));
    trendsCache.set(underlying(env.DB), { at: Date.now(), body });
    return json(body);
  }
  if (request.method !== 'GET') {
    return json({ error: 'GET' }, 405);
  }
  if (pathname === '/api/topics/trends/match') {
    const found = await matchTerm(env, url.searchParams.get('term'));
    return found.error ? json({ error: found.error }, found.status || 400) : json(found);
  }
  if (pathname === '/api/topics/trends/threads') {
    return json({ threads: await trendThreads(env, (url.searchParams.get('ids') || '').split(',')) });
  }
  return json({ error: 'not found' }, 404);
}

const clean = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** `status` as a file says it, or undefined when it is none of STATUSES. */
const statusOf = (v) => (STATUSES.includes(String(v)) ? String(v) : undefined);

/**
 * POST, PUT or DELETE /api/areas: an area or a topic of a team's knowledge base, written as `me`.
 * A change of status to confirmed says who confirmed it (`confirmed: { by, at, via: page }`), and
 * one away from it drops that; only a draft is dismissed (a confirmed or a retired one is retired).
 * `from` holds a PUT to a file of that status as it is now (a draft's Confirm of New and proposed,
 * `from: draft`): one that is already what was asked is answered as it is, nothing written
 * (`already`), any other a 409.
 */
export async function changeArea(env, me, method, body) {
  const team = clean(body.team, 64);
  const id = clean(body.id, MAX_TOPIC_ID).toLowerCase();
  if (!(await areaTeams(env, me)).includes(team)) {
    return json({ error: 'the admin team changes every team\'s areas, a team\'s managers their team\'s' }, 403);
  }
  if (!isTopicId(id)) {
    return json({ error: 'an area\'s id is lower case letters, digits and -, at most 40; a topic\'s is its area\'s and its own, as cdn/purges, three at most' }, 400);
  }
  if (body.status !== undefined && !statusOf(body.status)) {
    return json({ error: `status is ${STATUSES.join(', ')}` }, 400);
  }
  if (body.from !== undefined && (method !== 'PUT' || !statusOf(body.from))) {
    return json({ error: `from is a PUT's, and ${STATUSES.join(', ')}` }, 400);
  }
  if (!env.ARTIFACTS) {
    return json({ error: 'knowledge bases are not configured' }, 503);
  }
  const repo = `kb-team-${team}`;
  const path = `${AREAS}/${id}.md`;
  const noun = typeOf(id) === AREA_TYPE ? 'area' : 'topic';
  const file = await readText(env, repo, path, { full: true }).catch(() => ({ error: 'unreadable' }));
  const exists = !file.error;
  const at = new Date().toISOString();
  const confirmation = (status, was) => (status === CONFIRMED && was !== CONFIRMED
    ? { by: me.email, at, via: 'page' } : undefined);
  let change;
  let what;
  if (method === 'POST') {
    if (exists) {
      return json({ error: `${team} has an ${noun} ${id} already: change it` }, 409);
    }
    const title = clean(body.title, 80);
    const question = clean(body.what, 500);
    if (!title || !question) {
      return json({ error: `an ${noun} has a title and what Clef is asked ("Is this thread about …?")` }, 400);
    }
    const status = statusOf(body.status) || CONFIRMED;
    change = {
      path,
      content: areaFile({
        title, what: question, status, type: typeOf(id),
      }),
      create: true,
    };
    what = `Add the ${noun} ${title}${parentOf(id) ? ` under ${parentOf(id)}` : ''}`;
  } else if (method === 'PUT' || method === 'DELETE') {
    if (!exists) {
      return json({ error: `${team} has no ${noun} ${id}` }, 404);
    }
    if (method === 'DELETE') {
      // Its topics go first: deleted with it, they would be orphans.
      const under = await env.DB.prepare('SELECT id FROM areas WHERE team = ? AND parent = ? ORDER BY id LIMIT 1')
        .bind(team, id).first();
      if (under) {
        return json({ error: `${id} has topics under it in ${team}'s knowledge base (${under.id}): delete or move them first` }, 409);
      }
      change = { path, delete: true, base: file.hash };
      what = `Delete the ${noun} ${id}`;
    } else {
      const fm = splitFrontmatter(file.text);
      const old = fm ? fm.yaml : '';
      const title = body.title === undefined ? scalar(old, 'title') : clean(body.title, 80);
      const question = body.what === undefined ? scalar(old, 'description') : clean(body.what, 500);
      const was = scalar(old, 'status') || CONFIRMED;
      const status = body.status === undefined ? was : statusOf(body.status);
      if (!title || !question) {
        return json({ error: `an ${noun} has a title and what Clef is asked` }, 400);
      }
      // Only from the status the page saw: a draft a follow confirmed meanwhile is confirmed
      // already (src/topicconfirm.js), one dismissed meanwhile stays so.
      if (body.from !== undefined && was !== body.from) {
        if (was === status) {
          return json({
            ok: true, commit: null, already: true, areas: await allAreas(env),
          });
        }
        return json({ error: `${id} is ${was} now, no longer ${body.from}` }, 409);
      }
      // Dismissed is a draft's: one a follow confirmed meanwhile (src/topicconfirm.js) is retired,
      // so whichever lands first wins, the other answered with what the file says now.
      if (status === 'dismissed' && was !== 'dismissed' && was !== 'draft') {
        return json({
          error: `${id} is ${was} now: only a draft is dismissed; retire it instead`,
        }, 409);
      }
      const fields = {
        title,
        description: question,
        ...(body.enabled === undefined ? {} : { enabled: body.enabled ? null : 'false' }),
        // Confirmed is what a file without a status is.
        status: status === CONFIRMED ? null : status,
        ...(confirmation(status, was) ? { confirmed: confirmation(status, was) } : {}),
        // A topic that is not confirmed names no confirmer.
        ...(status === CONFIRMED ? {} : { confirmed: null }),
      };
      change = { path, content: withAreaFields(file.text, fields), base: file.hash };
      what = `Change the ${noun} ${id}${status !== was ? ` (${status})` : ''}`;
    }
  } else {
    return json({ error: 'POST, PUT or DELETE' }, 405);
  }
  const res = await writeKnowledge(env, repo, [change], {
    message: `${what}\n\nOpspile-Editor: ${me.name || me.email}`,
    by: `human:${me.email}`,
    at,
    author: { name: me.name || me.email, email: me.email },
    logEntry: `**Update**: ${what} (${me.name || me.email})`,
    staff: true,
  });
  if (res.error || res.conflict) {
    return json({ error: res.error || res.conflict }, res.conflict ? 409 : 400);
  }
  return json({ ok: true, commit: res.commit || null, areas: await allAreas(env) });
}

/**
 * What a topic's file says of itself, as its row (src/areas.js parseArea), and its blob; or
 * `{ error }`, with `gone` only where the read said there is no such file (src/agent/repos.js
 * readText), not where it failed.
 */
async function fileOf(io, env, team, id) {
  const path = `${AREAS}/${id}.md`;
  const file = await Promise.resolve(io.read(env, `kb-team-${team}`, path))
    .catch((e) => ({ error: e.message }));
  if (!file || file.error) {
    const error = file?.error || 'unreadable';
    return { error, ...(/^no such file\b/.test(error) ? { gone: true } : {}) };
  }
  const row = parseArea(path, file.text);
  return row ? { ...file, path, row } : { error: `${path} is no topic` };
}

/**
 * The checks of a move or a merge of topic `id` of `team`'s knowledge base, as the viewer may: the
 * admin team any team's, a manager their team's; a topic (not an area), with no parts under it in
 * any team's tree (they would be left under a path that is gone). `{ error, status }` or null.
 */
async function movable(env, me, team, id) {
  if (!(await areaTeams(env, me)).includes(team)) {
    return { error: 'the admin team changes every team\'s topics, a team\'s managers their team\'s', status: 403 };
  }
  if (!isTopicId(id) || !parentOf(id)) {
    return { error: 'a topic (cdn/purges), not an area, is moved or merged', status: 400 };
  }
  const under = await env.DB.prepare('SELECT id FROM areas WHERE parent = ? ORDER BY id LIMIT 1')
    .bind(id).first();
  if (under) {
    return { error: `${id} has parts under it (${under.id}): move or merge them first`, status: 409 };
  }
  return null;
}

/**
 * After a move or a merge: what D1 keeps of the cron's draft by its path (its centre and counts,
 * `topic_centres`, Clef's check, `topic_checks`, and its review, `topic_reviews.now_path`) goes
 * where it went, as a review's move takes
 * it (src/agent/topicreview.js), so the reconcile matches it there; a merged one's is the topic's
 * it went into, and its own is let go. A centre the cron is removing stays the removal's.
 */
function carryStatements(db, team, from, to, { merged = false } = {}) {
  if (merged) {
    return [
      db.prepare('DELETE FROM topic_centres WHERE path = ? AND removing IS NULL AND removed_at IS NULL').bind(from),
      db.prepare('DELETE FROM topic_checks WHERE path = ?').bind(from),
    ];
  }
  return [
    db.prepare(`UPDATE topic_centres SET path = ?2 WHERE path = ?1 AND removing IS NULL
      AND removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM topic_centres c WHERE c.path = ?2)`).bind(from, to),
    db.prepare(`UPDATE topic_checks SET path = ?2 WHERE path = ?1
      AND NOT EXISTS (SELECT 1 FROM topic_checks c WHERE c.path = ?2)`).bind(from, to),
    // Its review, where it is now (as the review's own move records it), so the page still shows
    // what the agent did; the cron's write keeps its path, a record (`INBOX_WRITTEN` follows it).
    db.prepare(`UPDATE topic_reviews SET now_path = ?3 WHERE team = ?1
      AND COALESCE(now_path, path) = ?2`).bind(team, from, to),
  ];
}

/**
 * POST /api/areas/move `{ team, id, under }`: topic `id` of `team`'s knowledge base moved under the
 * area or topic `under` (any team's), keeping its name: one write, from the blob it read, that
 * deletes its file and creates it at `<under>/<its name>`, listing its paths in `moved_from`, so
 * the compile moves its follows and Clef's answers with it (src/areas.js topicRewrites,
 * TopicMoves.tla).
 * Another write between the read and this one is a 409, answered with what the files say now.
 */
export async function moveArea(env, me, body, io = KB_IO) {
  const team = clean(body.team, 64);
  const id = clean(body.id, MAX_TOPIC_ID).toLowerCase();
  const under = clean(body.under, MAX_TOPIC_ID).toLowerCase();
  const refused = await movable(env, me, team, id);
  if (refused) {
    return json({ error: refused.error }, refused.status);
  }
  const to = `${under}/${id.split('/').pop()}`;
  if (!isTopicId(under) || !isTopicId(to) || under === parentOf(id) || under === id
    || under.startsWith(`${id}/`)) {
    return json({ error: `${id} cannot go under ${under || 'nothing'}: under another area or topic, three levels at most` }, 400);
  }
  const [parent, taken] = await Promise.all([
    env.DB.prepare('SELECT id FROM areas WHERE id = ? LIMIT 1').bind(under).first(),
    env.DB.prepare('SELECT team FROM areas WHERE id = ? LIMIT 1').bind(to).first(),
  ]);
  if (!parent) {
    return json({ error: `no team's tree has ${under}` }, 400);
  }
  if (taken) {
    return json({ error: `${taken.team} has a topic ${to} already: merge into it instead` }, 409);
  }
  const file = await fileOf(io, env, team, id);
  if (file.error) {
    return json({ error: `${team} has no topic ${id}` }, 404);
  }
  const at = new Date().toISOString();
  const what = `Move the topic ${file.row.name} from ${parentOf(id)} under ${under}`;
  const res = await Promise.resolve(io.write(env, `kb-team-${team}`, [
    { path: file.path, delete: true, base: file.hash },
    {
      path: `${AREAS}/${to}.md`,
      content: withAreaFields(file.text, { moved_from: [...new Set([...file.row.moved, id])] }),
      create: true,
    },
  ], {
    message: `${what}\n\nOpspile-Editor: ${me.name || me.email}`,
    by: `human:${me.email}`,
    at,
    author: { name: me.name || me.email, email: me.email },
    logEntry: `**Update**: ${what} (${me.name || me.email})`,
    staff: true,
  })).catch((e) => ({ error: e.message }));
  if (res.error || res.conflict) {
    const status = res.conflict ? 409 : 400;
    return json({ error: res.error || res.conflict, areas: await allAreas(env) }, status);
  }
  await env.DB.batch(carryStatements(env.DB, team, id, to));
  console.log(JSON.stringify({
    route: 'topics', action: 'move', team, path: id, to, commit: res.commit || null,
  }));
  return json({
    ok: true, commit: res.commit || null, path: to, areas: await allAreas(env),
  });
}

/**
 * What a merge carries of the merged topic's confirmation into the one it goes into (`target`,
 * `merged`: their rows, src/areas.js parseArea), so that neither's is lost: the target keeps its
 * own stamp; a confirmed one without a stamp takes the merged one's, and a draft that a confirmed
 * topic goes into is confirmed by it, with its stamp (or, without one, the merge's), since its
 * followers are the draft's now and a follow of a draft confirms it (src/topicconfirm.js).
 * Fields for withAreaFields; none when there is nothing to carry.
 */
export function carriedConfirmation(target, merged, me, at) {
  if (target.status === 'draft' && merged.status === CONFIRMED) {
    return { status: null, confirmed: merged.confirmed || { by: me.email, at, via: 'page' } };
  }
  if (target.status === CONFIRMED && !target.confirmed && merged.confirmed) {
    return { confirmed: merged.confirmed };
  }
  return {};
}

/** A knowledge-base write's options, as `me` on the Topics page. */
const writeOptions = (me, what, at) => ({
  message: `${what}\n\nOpspile-Editor: ${me.name || me.email}`,
  by: `human:${me.email}`,
  at,
  author: { name: me.name || me.email, email: me.email },
  logEntry: `**Update**: ${what} (${me.name || me.email})`,
  staff: true,
});

const parsed = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

/**
 * SQL, `?1` the merged path and `?3` its team: the cross merge of it is open (`topic_merges`) and
 * no team's tree has the path (`areas`), as the statement runs.
 */
const MERGE_HOLDS = `NOT EXISTS (SELECT 1 FROM areas a WHERE a.id = ?1)
  AND EXISTS (SELECT 1 FROM topic_merges m WHERE m.team = ?3 AND m.path = ?1 AND m.done_at IS NULL)`;

/**
 * The last batch of a merge across knowledge bases, of `team`'s path `old` into `into`: what is
 * left under the old path (follows, Clef's answers) moved to `into`, its centre and check let go,
 * and the merge done, each only while `MERGE_HOLDS`. Mostly the target's compile moved them all
 * already (its rewrite holds once the old path is in no team's `areas`, src/areas.js
 * topicRewrites), and this moves nothing; it moves them where a compile of an older commit of the
 * merged topic's knowledge base put the path back while the target's compile ran, which then only
 * mapped the move (docs/models/TopicMerge.tla, `BrokenLate`). Moved once: the merge is done in the
 * same batch, and a follow of both topics is one follow.
 */
export function finishStatements(db, team, old, into, at) {
  const swap = (table, col, where = '1 = 1') => [
    db.prepare(`UPDATE OR IGNORE ${table} SET ${col} = ?2 WHERE ${where} AND ${col} = ?1 AND ${MERGE_HOLDS}`)
      .bind(old, into, team),
    db.prepare(`DELETE FROM ${table} WHERE ${where} AND ${col} = ?1 AND ${MERGE_HOLDS}`).bind(old, into, team),
  ];
  return [
    ...swap('person_follows_by', 'target', "kind = 'area'"),
    ...swap('team_follows_by', 'target', "kind = 'area'"),
    ...swap('thread_areas', 'area'),
    db.prepare(`DELETE FROM topic_centres WHERE path = ?1 AND removing IS NULL AND removed_at IS NULL
      AND ${MERGE_HOLDS}`).bind(old, into, team),
    db.prepare(`DELETE FROM topic_checks WHERE path = ?1 AND ${MERGE_HOLDS}`).bind(old, into, team),
    db.prepare(`UPDATE topic_merges SET done_at = ?4, deleted_at = COALESCE(deleted_at, ?4)
      WHERE team = ?3 AND path = ?1 AND ${MERGE_HOLDS}`).bind(old, into, team, at),
  ];
}

/**
 * A merge of `team`'s topic `id` into `intoTeam`'s `into`, beside it in another knowledge base,
 * as two writes, each from the blob it read (docs/models/TopicMerge.tla):
 *
 * 1. The merge's row (`topic_merges`), with what the second write needs of the merged file; then
 *    the merged file deleted from `team`'s knowledge base, and the row's `deleted_at` (no follow
 *    of the path from then, src/follows.js). Its compile takes the path out of `areas`.
 * 2. `into` written in `intoTeam`'s, the merged paths in its `moved_from` (and the confirmation,
 *    `carriedConfirmation`). Its compile's rewrite, which holds only while no team's `areas` has
 *    the old path, moves the follows and Clef's answers. In the other order the target's compile
 *    finds the old path still a topic and only maps the move, and the deletion's compile rewrites
 *    nothing: the follows are left on a path that is gone (`Broken`).
 * 3. `finishStatements`: what is left moved, and the merge done.
 *
 * Who may: who may write both knowledge bases (the admin team, or a manager of both teams). A
 * failure leaves a state that is safe and that the merge asked again finishes: after the first
 * write, the old path's threads and follows keep their rows until the second lands; once its
 * file is deleted the merge goes on from its row (a 202 while the first write's compile is
 * behind, the path still in `areas`: the cron compiles it, and the merge asked again then
 * finishes). The Topics page lists the open ones (`openMerges`).
 */
async function mergeAcross(env, me, {
  team, id, into, intoTeam,
}, io) {
  if (!(await areaTeams(env, me)).includes(intoTeam)) {
    return json({ error: 'a merge into another team\'s knowledge base writes both: the admin team, or a manager of both teams' }, 403);
  }
  const [from, target, open] = await Promise.all([
    fileOf(io, env, team, id),
    fileOf(io, env, intoTeam, into),
    env.DB.prepare('SELECT * FROM topic_merges WHERE team = ? AND path = ? AND done_at IS NULL')
      .bind(team, id).first(),
  ]);
  // A read that failed is no file gone: nothing is written, nor its row changed.
  const failed = [[from, team, id], [target, intoTeam, into]].find(([f]) => f.error && !f.gone);
  if (failed) {
    return json({ error: `could not read ${failed[1]}'s ${failed[2]} (${failed[0].error}): try again` }, 503);
  }
  if (target.error) {
    return json({ error: `${intoTeam} has no topic ${into}` }, 404);
  }
  if (!['draft', CONFIRMED].includes(target.row.status)) {
    return json({ error: `${into} is ${target.row.status}: merge into a draft or a confirmed topic` }, 409);
  }
  // One under way (its file deleted, by its row or as read) is finished where it was going.
  if (open && (open.deleted_at || from.error)
    && (open.into_team !== intoTeam || open.into_path !== into)) {
    return json({ error: `${id} is being merged into ${open.into_team}'s ${open.into_path}: merge it there to finish that first` }, 409);
  }
  const at = new Date().toISOString();
  const what = (name) => `Merge the topic ${name} (${id}, ${team}'s knowledge base) into ${target.row.name} (${into}, ${intoTeam}'s)`;
  let merged;
  const commits = [];
  if (!from.error) {
    // The compile's rewrite holds only while no team's tree has the old path: another team's file
    // of it would keep it there, and the move would only be mapped.
    const elsewhere = await env.DB.prepare('SELECT team FROM areas WHERE id = ? AND team != ? ORDER BY team LIMIT 1')
      .bind(id, team).first();
    if (elsewhere) {
      return json({ error: `${elsewhere.team}'s knowledge base has ${id} too: merge or delete that one first` }, 409);
    }
    merged = {
      name: from.row.name,
      status: from.row.status,
      confirmed: from.row.confirmed,
      moved: from.row.moved,
    };
    // A fresh merge, or one whose first write never landed (its file is here, as read): not one
    // another tab's first write landed for.
    await env.DB.prepare(`INSERT INTO topic_merges (team, path, into_team, into_path, name, status,
        confirmed, moved, by, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
      ON CONFLICT (team, path) DO UPDATE SET into_team = excluded.into_team,
        into_path = excluded.into_path, name = excluded.name, status = excluded.status,
        confirmed = excluded.confirmed, moved = excluded.moved, by = excluded.by, at = excluded.at,
        deleted_at = NULL, done_at = NULL
      WHERE topic_merges.deleted_at IS NULL OR topic_merges.done_at IS NOT NULL`)
      .bind(
        team,
        id,
        intoTeam,
        into,
        merged.name,
        merged.status,
        merged.confirmed ? JSON.stringify(merged.confirmed) : null,
        JSON.stringify(merged.moved),
        me.email,
        at,
      ).run();
    const first = await Promise.resolve(io.write(env, `kb-team-${team}`, [
      { path: from.path, delete: true, base: from.hash },
    ], writeOptions(me, `${what(merged.name)}: its file deleted, the first of two writes`, at)))
      .catch((e) => ({ error: e.message }));
    if (first.error || first.conflict) {
      const status = first.conflict ? 409 : 400;
      return json({ error: first.error || first.conflict, areas: await allAreas(env) }, status);
    }
    commits.push(first.commit || null);
    await env.DB.prepare(`UPDATE topic_merges SET deleted_at = ?3 WHERE team = ?1 AND path = ?2
      AND done_at IS NULL AND deleted_at IS NULL`).bind(team, id, at).run();
  } else if (!open) {
    return json({ error: `${team} has no topic ${id}` }, 404);
  } else {
    // Its file is gone: the merge goes on from its row.
    merged = {
      name: open.name,
      status: open.status,
      confirmed: parsed(open.confirmed, null),
      moved: parsed(open.moved, []),
    };
    await env.DB.prepare(`UPDATE topic_merges SET deleted_at = ?3 WHERE team = ?1 AND path = ?2
      AND done_at IS NULL AND deleted_at IS NULL`).bind(team, id, at).run();
  }
  const log = (state) => console.log(JSON.stringify({
    route: 'topics', action: 'merge', team, path: id, intoTeam, into, state, commits,
  }));
  if (!target.row.moved.includes(id)) {
    const moved = [...new Set([...target.row.moved, id, ...merged.moved])]
      .filter((p) => p !== into);
    const second = await Promise.resolve(io.write(env, `kb-team-${intoTeam}`, [{
      path: target.path,
      content: withAreaFields(target.text, {
        moved_from: moved, ...carriedConfirmation(target.row, merged, me, at),
      }),
      base: target.hash,
    }], writeOptions(me, `${what(merged.name)}: the second of two writes`, at)))
      .catch((e) => ({ error: e.message }));
    if (second.error || second.conflict) {
      log('half');
      return json({
        error: `Half merged: ${merged.name} is deleted from ${team}'s knowledge base, and ${target.row.name} of ${intoTeam}'s is not written yet (${second.error || second.conflict}). Its threads and follows keep their rows: merge it again to finish.`,
        half: true,
        areas: await allAreas(env),
      }, second.conflict ? 409 : 400);
    }
    commits.push(second.commit || null);
  }
  await env.DB.batch(finishStatements(env.DB, team, id, into, at));
  const done = await env.DB.prepare('SELECT done_at FROM topic_merges WHERE team = ? AND path = ?')
    .bind(team, id).first();
  if (!done?.done_at) {
    log('compiling');
    return json({
      ok: true,
      half: true,
      commit: commits.at(-1) || null,
      path: into,
      note: `Half merged: ${merged.name} is deleted and ${target.row.name} lists it, but D1 has not compiled ${team}'s knowledge base without it yet. Its threads and follows keep their rows: the cron compiles it, and merging it again then finishes.`,
      areas: await allAreas(env),
    }, 202);
  }
  log('done');
  return json({
    ok: true, commit: commits.at(-1) || null, path: into, areas: await allAreas(env),
  });
}

/**
 * POST /api/areas/merge `{ team, id, into, intoTeam? }`: topic `id` of `team`'s knowledge base
 * merged into topic `into` beside it (of the same parent). Of one knowledge base (`intoTeam` none
 * or `team`): one write, from the blobs it read, that deletes `id`'s file and lists its paths in
 * `into`'s `moved_from`, so the compile gives its follows and Clef's answers to `into` (a merge's
 * file lists both topics' paths, so its followers are both's). Into another team's knowledge
 * base: two writes (`mergeAcross`). `into` keeps its own question, and its confirmation, or takes
 * the merged one's (`carriedConfirmation`).
 */
export async function mergeArea(env, me, body, io = KB_IO) {
  const team = clean(body.team, 64);
  const id = clean(body.id, MAX_TOPIC_ID).toLowerCase();
  const into = clean(body.into, MAX_TOPIC_ID).toLowerCase();
  const intoTeam = body.intoTeam === undefined || body.intoTeam === null ? team
    : clean(body.intoTeam, 64);
  const refused = await movable(env, me, team, id);
  if (refused) {
    return json({ error: refused.error }, refused.status);
  }
  if (!isTopicId(into) || into === id || parentOf(into) !== parentOf(id)) {
    return json({ error: `${id} is merged into a topic beside it, under ${parentOf(id)}` }, 400);
  }
  if (intoTeam !== team) {
    return mergeAcross(env, me, {
      team, id, into, intoTeam,
    }, io);
  }
  const [from, target] = await Promise.all([
    fileOf(io, env, team, id), fileOf(io, env, team, into),
  ]);
  if (from.error) {
    return json({ error: `${team} has no topic ${id}` }, 404);
  }
  if (target.error) {
    return json({ error: `${team}'s knowledge base has no topic ${into}: name the knowledge base it is in (intoTeam)` }, 409);
  }
  if (!['draft', CONFIRMED].includes(target.row.status)) {
    return json({ error: `${into} is ${target.row.status}: merge into a draft or a confirmed topic` }, 409);
  }
  const at = new Date().toISOString();
  const what = `Merge the topic ${from.row.name} (${id}) into ${target.row.name} (${into})`;
  const moved = [...new Set([...target.row.moved, id, ...from.row.moved])]
    .filter((p) => p !== into);
  const res = await Promise.resolve(io.write(env, `kb-team-${team}`, [
    { path: from.path, delete: true, base: from.hash },
    {
      path: target.path,
      content: withAreaFields(target.text, {
        moved_from: moved, ...carriedConfirmation(target.row, from.row, me, at),
      }),
      base: target.hash,
    },
  ], writeOptions(me, what, at))).catch((e) => ({ error: e.message }));
  if (res.error || res.conflict) {
    const status = res.conflict ? 409 : 400;
    return json({ error: res.error || res.conflict, areas: await allAreas(env) }, status);
  }
  await env.DB.batch(carryStatements(env.DB, team, id, into, { merged: true }));
  console.log(JSON.stringify({
    route: 'topics', action: 'merge', team, path: id, into, commit: res.commit || null,
  }));
  return json({
    ok: true, commit: res.commit || null, path: into, areas: await allAreas(env),
  });
}

/** A topic's file as it says what it is: without `generated`, which every write stamps anew. */
const unstamped = (text) => withAreaFields(String(text || ''), { generated: null });

/**
 * POST /api/areas/transfer `{ team, id, to }`: topic `id` of `team`'s knowledge base moved to
 * `to`'s, at the same path (Move to <team>, where Clef would put it there: src/topicteams.js), for
 * who may change both teams' topics. A merge across knowledge bases of the path into itself, in
 * the merge's two writes and order and on its row (`mergeAcross`, `topic_merges`,
 * docs/models/TopicMerge.tla `Transfer`):
 *
 * 1. the row, with the whole file (`content`: the second write creates it, and it is gone after
 *    the first); then the file deleted from `team`'s knowledge base, from the blob read (a change
 *    since is a 409, and nothing moves), and `deleted_at`;
 * 2. the file created in `to`'s, only where it has none, as it was (its status, who confirmed it
 *    and `moved_from`; `generated` the person's). Where `to` has another file of the path by then
 *    (a 409), the file is written back where it was. Then the row is done.
 *
 * Deleting first keeps one file of the path at a time: written first, a delete refused by a change
 * in between would leave two, each team's channels asking its own. The path is the same, so its
 * follows and Clef's answers stay as they are, and nothing is left to move (no `finishStatements`);
 * between the two compiles it is no team's topic, and no follow of it is taken (src/follows.js)
 * until the row is done. A request that failed or died after the delete is finished by Move to
 * <team> asked again: the file gone, it goes on from the row (New and proposed lists it, half
 * moved, with the merges half done: `openMerges`).
 */
export async function transferArea(env, me, body, io = KB_IO) {
  const team = clean(body.team, 64);
  const id = clean(body.id, MAX_TOPIC_ID).toLowerCase();
  const to = clean(body.to, 64);
  const may = await areaTeams(env, me);
  if (!may.includes(team) || !may.includes(to)) {
    return json({ error: 'a topic moves to another team\'s knowledge base by who changes both teams\' topics: the admin team, or a manager of both' }, 403);
  }
  if (!isTopicId(id) || !parentOf(id) || team === to) {
    return json({ error: 'a topic (cdn/purges), not an area, moves to another team\'s knowledge base' }, 400);
  }
  const kb = await env.DB.prepare('SELECT 1 FROM knowledge_bases WHERE repo = ?').bind(`kb-team-${to}`).first();
  if (!kb) {
    return json({ error: `${to} has no knowledge base` }, 400);
  }
  const [from, there, open] = await Promise.all([
    fileOf(io, env, team, id),
    fileOf(io, env, to, id),
    env.DB.prepare('SELECT * FROM topic_merges WHERE team = ? AND path = ? AND done_at IS NULL')
      .bind(team, id).first(),
  ]);
  // A read that failed is no file gone (as mergeAcross): nothing is written, nor its row changed.
  // Taken for gone, the move would go on from its row and create the file in `to`'s while it is
  // still in `team`'s.
  const failed = [[from, team], [there, to]].find(([f]) => f.error && !f.gone);
  if (failed) {
    return json({ error: `could not read ${failed[1]}'s ${id} (${failed[0].error}): try again` }, 503);
  }
  // A merge of it, or a move to another team, under way (its file deleted): that one first.
  if (open && (open.deleted_at || from.error) && (open.into_team !== to || open.into_path !== id)) {
    return json({ error: `${id} is being ${open.into_path === id ? `moved to ${open.into_team}` : `merged into ${open.into_team}'s ${open.into_path}`}: finish that first` }, 409);
  }
  const at = new Date().toISOString();
  const what = `Move the topic ${id} from ${team}'s knowledge base to ${to}'s`;
  const log = (state) => console.log(JSON.stringify({
    route: 'topics', action: 'transfer', team, path: id, to, state,
  }));
  let content;
  if (!from.error) {
    if (!['draft', CONFIRMED].includes(from.row.status)) {
      return json({ error: `${id} is ${from.row.status}: only a draft or a confirmed topic moves` }, 409);
    }
    if (!there.error) {
      return json({ error: `${to}'s knowledge base has ${id} already` }, 409);
    }
    content = from.text;
    await env.DB.prepare(`INSERT INTO topic_merges (team, path, into_team, into_path, name, status,
        confirmed, moved, by, at, content) VALUES (?1, ?2, ?3, ?2, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
      ON CONFLICT (team, path) DO UPDATE SET into_team = excluded.into_team,
        into_path = excluded.into_path, name = excluded.name, status = excluded.status,
        confirmed = excluded.confirmed, moved = excluded.moved, by = excluded.by, at = excluded.at,
        content = excluded.content, deleted_at = NULL, done_at = NULL
      WHERE topic_merges.deleted_at IS NULL OR topic_merges.done_at IS NOT NULL`)
      .bind(
        team,
        id,
        to,
        from.row.name,
        from.row.status,
        from.row.confirmed ? JSON.stringify(from.row.confirmed) : null,
        JSON.stringify(from.row.moved),
        me.email,
        at,
        content,
      ).run();
    const first = await Promise.resolve(io.write(env, `kb-team-${team}`, [
      { path: from.path, delete: true, base: from.hash },
    ], writeOptions(me, `${what}: its file deleted, the first of two writes`, at)))
      .catch((e) => ({ error: e.message }));
    if (first.error || first.conflict) {
      log(first.conflict ? 'refused' : 'failed');
      const status = first.conflict ? 409 : 400;
      return json({ error: first.error || first.conflict, areas: await allAreas(env) }, status);
    }
  } else if (open?.content && open.into_team === to) {
    // Its file is gone: the move goes on from its row.
    content = open.content;
  } else {
    return json({ error: `${team} has no topic ${id}` }, 404);
  }
  await env.DB.prepare(`UPDATE topic_merges SET deleted_at = ?3 WHERE team = ?1 AND path = ?2
    AND done_at IS NULL AND deleted_at IS NULL`).bind(team, id, at).run();
  const done = () => env.DB.prepare(`UPDATE topic_merges SET done_at = ?3 WHERE team = ?1
    AND path = ?2 AND done_at IS NULL`).bind(team, id, at).run();
  // Created by a request before this one, which died before it was done: done.
  if (!there.error && unstamped(there.text) === unstamped(content)) {
    await done();
    log('done');
    return json({
      ok: true, commit: null, path: id, team: to, areas: await allAreas(env),
    });
  }
  const second = there.error ? await Promise.resolve(io.write(env, `kb-team-${to}`, [
    { path: `${AREAS}/${id}.md`, content, create: true },
  ], writeOptions(me, `${what}: the second of two writes`, at))).catch((e) => ({ error: e.message }))
    : { conflict: `${to}'s knowledge base has another file of ${id}` };
  if (second.commit) {
    await done();
    log('done');
    return json({
      ok: true, commit: second.commit, path: id, team: to, areas: await allAreas(env),
    });
  }
  if (second.conflict) {
    // Another file of the path there by now, someone else's (its create raced the delete): this
    // one goes back where it was. That leaves two files of the path, the one taxonomy's rule for
    // which is "Labels and facts" (each team's channels ask its own): two topics people wrote,
    // which nothing here may decide between. Left half moved instead, this one's file would be in
    // no knowledge base, its text on the row only; written over theirs, their change lost. The
    // answer says what is left to reconcile.
    const back = await Promise.resolve(io.write(env, `kb-team-${team}`, [
      { path: `${AREAS}/${id}.md`, content, create: true },
    ], writeOptions(me, `${what}: written back, ${to}'s has another file of it`, at)))
      .catch((e) => ({ error: e.message }));
    if (back.commit) {
      await done();
      log('restored');
      return json({
        error: `${to}'s knowledge base got another file of ${id} while it moved: it is back in ${team}'s, and both now have a file of ${id}. Merge one into the other, or delete one.`,
        twoFiles: true,
        areas: await allAreas(env),
      }, 409);
    }
  }
  log('half');
  return json({
    error: `Half moved: ${id} is deleted from ${team}'s knowledge base and not written to ${to}'s yet (${second.error || second.conflict}). Its threads and follows keep their rows: move it again to finish.`,
    half: true,
    areas: await allAreas(env),
  }, 502);
}
