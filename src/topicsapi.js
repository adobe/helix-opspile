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
 */

import { readText } from './agent/repos.js';
import { writeKnowledge } from './agent/kbwrite.js';
import {
  AREA_TYPE, areaFile, AREAS, CONFIRMED, isTopicId, MAX_TOPIC_ID, parentOf, STATUSES, typeOf,
  withAreaFields,
} from './areas.js';
import { scalar, splitFrontmatter } from './agent/okf.js';
import { json } from './http.js';
import { underlying } from './d1batch.js';
import { linkPreview } from './linkpreview.js';
import { ADMIN_TEAM, isAdmin, managedTeams } from './roles.js';
import { buildTopicMap, latestTopicMap } from './topicmap.js';
import { foundTopics } from './topicdrafts.js';
import { reviewedTopics } from './topicreviews.js';
import { iconMaps } from './techicon.js';
import {
  assignPending, matchTerm, trendsData, trendThreads,
} from './trends.js';

/**
 * How long GET /api/topics/trends is kept, per database (the binding, not the wrappers each
 * request puts it in, src/d1batch.js `underlying`): it reads every thread of a year.
 */
export const TRENDS_TTL_MS = 5 * 60000;
const trendsCache = new WeakMap();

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

/** GET /api/topics. `follows` is the viewer's, as GET /api/follows answers it. */
export async function topicsPage(env, me, follows) {
  const [latest, areas, teams, names, memberships, icons] = await Promise.all([
    latestTopicMap(env), allAreas(env), areaTeams(env, me),
    env.DB.prepare('SELECT slug, name FROM teams ORDER BY slug').all(),
    env.DB.prepare('SELECT person, team FROM team_members ORDER BY person, team').all(),
    iconMaps(env).catch(() => ({ tech: {}, product: {} })),
  ]);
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
    follows,
    may: { areas: teams, rebuild: teams.length > 0 },
  });
}

/** POST /api/topics: a map now, for whoever may change areas. */
export async function rebuildTopics(env, me) {
  if (!(await areaTeams(env, me)).length) {
    return json({ error: 'the admin team and team managers build the topic map' }, 403);
  }
  const built = await buildTopicMap(env, { by: (me && me.name) || 'someone' });
  if (built.error) {
    return json({ error: built.error }, env.CONTENT && env.AI ? 400 : 503);
  }
  await assignPending(env);
  trendsCache.delete(underlying(env.DB));
  return json({ latest: await latestTopicMap(env), available: true });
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
    const body = await trendsData(env);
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
