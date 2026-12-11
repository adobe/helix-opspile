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
 * Areas and their topics: what a thread is about, across kinds and products (caching and
 * delivery, SEO, sign-in), as people author them (docs/ARCHITECTURE.md, "Labels and facts").
 * A tree under `areas/` of a team's knowledge base, as the catalog is under `products/`:
 *
 *   areas/<area>.md                  Area   asked by Clef, as ever
 *   areas/<area>/<topic>.md          Topic  a topic of the area
 *   areas/<area>/<topic>/<part>.md   Topic  a part of a topic
 *
 * A topic's id is its path without `areas/` and `.md` (`cdn`, `cdn/purge-and-stale-cache`): an
 * area's is its file's name, as it always was. Its `title` is the name the inbox shows, its
 * `description` what Clef is asked ("Is this thread about <description>?"), `enabled: false` stops
 * asking it, and `status` is `draft`, `confirmed` (without one), `dismissed` or `retired`
 * (`confirmed: { by, at, via }` says who confirmed it). Clef asks the confirmed areas that are on
 * of every team's (`areasFor`), each id once, the admin team's first; a thread keeps those it
 * answers at TOPIC_MIN or above (`labels.topics`). Below them, Clef asks the topics of the areas
 * a thread is in, then the parts of its topics (`topicsFor`, src/label.js `askDown`: the channel's
 * team's own file of a path in its channels), kept in `labels.subtopics` and, those it is in, in
 * thread_areas by path. The files are the source and `areas` in D1 the compiled copy,
 * compiled with the team's catalog (src/catalog.js): on every write that touches them, and by
 * the cron. Every team's tree is one taxonomy, one path one topic: a team may put a topic under
 * another team's area, and one whose parent is no team's is compiled and reported as orphaned.
 *
 * A file that moved lists the paths it had in `moved_from` (a write that deletes a file and
 * creates one of its title adds them): the compile rewrites what D1 keeps under an old path once
 * (`topic_moves`), as the catalog's `tech_moves` does.
 *
 * Until a team has written any, the areas are the list the inbox started with (src/label.js
 * TOPICS), so labels go on as they were.
 */

import { scalar, splitFrontmatter, strings } from './agent/okf.js';

export const AREAS = 'areas';
export const AREA_TYPE = 'Area';
export const TOPIC_TYPE = 'Topic';
export const CONFIRMED = 'confirmed';
/** What a topic may be: a draft, confirmed (its file says none), dismissed or retired. */
export const STATUSES = ['draft', CONFIRMED, 'dismissed', 'retired'];
/** An area, its topics and their parts: three levels at most. */
export const MAX_DEPTH = 3;
const MAX_NAME = 80;
const MAX_WHAT = 500;
const SEGMENT = /^[a-z][a-z0-9-]{0,39}$/;
/** The longest path a topic has: three ids of at most 40 and the slashes between them. */
export const MAX_TOPIC_ID = 3 * 40 + 2;
const NOT_IDS = ['index', 'log'];

/** Whether `id` is a topic's path: one to three ids of lower case letters, digits and -. */
export const isTopicId = (id) => {
  const segs = String(id ?? '').split('/');
  return segs.length <= MAX_DEPTH && segs.every((s) => SEGMENT.test(s) && !NOT_IDS.includes(s));
};

/**
 * Whether `path` is an area's or a topic's file: `areas/<area>.md`, `areas/<area>/<topic>.md` or
 * `areas/<area>/<topic>/<part>.md` (not an index or the log).
 */
export const isArea = (path) => {
  const m = /^areas\/((?:[^/]+\/){0,2}([^/]+))\.md$/.exec(String(path || ''));
  return Boolean(m) && !NOT_IDS.includes(m[2]);
};

/** The id of an area's or a topic's file, its path without areas/ and .md, or null. */
export const areaId = (path) => (isArea(path) ? String(path).slice(AREAS.length + 1, -3) : null);

/** The path above topic `id`, or null for an area. */
export const parentOf = (id) => (String(id).includes('/') ? String(id).slice(0, String(id).lastIndexOf('/')) : null);

/** The type a file at topic path `id` is: an Area at the top, a Topic below. */
export const typeOf = (id) => (String(id).includes('/') ? TOPIC_TYPE : AREA_TYPE);

const off = (yaml) => /^(false|no|off)$/i.test(scalar(yaml, 'enabled') || '');

/** `{ by: a, at: b, via: c }`, a flow mapping of one line, as `{ by, at, via }`; null for none. */
function flowMap(value) {
  const m = /^\{(.*)\}$/.exec(String(value || '').trim());
  if (!m) {
    return null;
  }
  const out = {};
  for (const part of m[1].split(',')) {
    const kv = /^\s*([a-z_]+):\s*(.*?)\s*$/.exec(part);
    if (kv && kv[2]) {
      out[kv[1]] = kv[2].replace(/^(["'])(.*)\1$/, '$2');
    }
  }
  return out;
}

/** Why a file under areas/ of a team's knowledge base is not an area or a topic, or null. */
export function checkArea(path, content) {
  const p = String(path || '');
  if (!p.startsWith(`${AREAS}/`) || /(^|\/)(index|log)\.md$/.test(p)) {
    return null;
  }
  if (!isArea(p)) {
    return `${AREAS}/ holds an Area per file at ${AREAS}/<area>.md, its topics at ${AREAS}/<area>/<topic>.md and their parts at ${AREAS}/<area>/<topic>/<part>.md, three levels at most`;
  }
  const id = areaId(p);
  if (!isTopicId(id)) {
    return 'each name of an area\'s or a topic\'s path is its id: lower case letters, digits and -, at most 40 (not index or log)';
  }
  const fm = splitFrontmatter(content);
  const type = typeOf(id);
  if (!fm || scalar(fm.yaml, 'type') !== type) {
    return `${AREAS}/ holds areas and topics only: type ${AREA_TYPE} at ${AREAS}/<area>.md, type ${TOPIC_TYPE} below it`;
  }
  const title = scalar(fm.yaml, 'title');
  if (!title || title.length > MAX_NAME) {
    return `an area or a topic has a title, the name the inbox shows, of at most ${MAX_NAME} characters`;
  }
  const what = scalar(fm.yaml, 'description');
  if (!what || what.length > MAX_WHAT) {
    return `an area or a topic has a description of at most ${MAX_WHAT} characters: what Clef is asked, as in "Is this thread about <description>?"`;
  }
  const status = scalar(fm.yaml, 'status');
  if (status && !STATUSES.includes(status)) {
    return `status is ${STATUSES.join(', ')}, or none (confirmed)`;
  }
  const bad = strings(fm.yaml, 'moved_from').find((m) => !isTopicId(m));
  if (bad) {
    return `moved_from lists paths a topic had, such as cdn or cdn/purges (not ${bad})`;
  }
  return null;
}

/** An area's or a topic's file, read as its row of `areas` (`moved`: its paths before); or null. */
export function parseArea(path, text) {
  if (!isArea(path) || checkArea(path, String(text ?? ''))) {
    return null;
  }
  const { yaml } = splitFrontmatter(text);
  const id = areaId(path);
  const stamp = flowMap(scalar(yaml, 'generated'));
  const confirmed = flowMap(scalar(yaml, 'confirmed'));
  return {
    id,
    name: scalar(yaml, 'title'),
    what: scalar(yaml, 'description'),
    enabled: !off(yaml),
    path,
    status: scalar(yaml, 'status') || CONFIRMED,
    parent: parentOf(id),
    depth: id.split('/').length,
    // A person's edit is stamped `human:<email>`: the address is who changed it.
    by: stamp?.by ? stamp.by.replace(/^human:/, '') : null,
    at: stamp?.at || null,
    confirmed: confirmed && (confirmed.by || confirmed.at)
      ? { by: confirmed.by || null, at: confirmed.at || null, via: confirmed.via || null } : null,
    moved: [...new Set(strings(yaml, 'moved_from'))].filter((m) => m !== id),
  };
}

/** A team's area and topic files (`[{ path, text }]`) as rows of `areas`; others are left out. */
export function compileAreas(files) {
  const rows = [];
  for (const f of files || []) {
    const row = parseArea(f.path, f.text);
    if (row) {
      rows.push(row);
    }
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * What D1 keeps under topic path `old`, rewritten to `topic` for team `team`'s move: the
 * statements of one move, across every team's rows. The follows of it (a person's and a team's),
 * and the threads Clef put in it. Labels from before keep the path they were written with, and
 * are named through the moves (`areaNames`), as the catalog's are.
 *
 * Each statement holds only while the move is new (not in the team's `topic_moves` yet) and its
 * old path is no team's topic (`areas`), as the batch finds them when it runs, not as they were
 * read before it: a compile of an older commit may have run in between
 * (docs/models/TopicMoves.tla). So they go after the team's rows of `areas` and before its
 * `topic_moves`, in one batch.
 */
export function topicRewrites(db, team, old, topic) {
  const holds = `NOT EXISTS (SELECT 1 FROM topic_moves m
      WHERE m.team = ?3 AND m.old = ?1 AND m.topic = ?2)
    AND NOT EXISTS (SELECT 1 FROM areas l WHERE l.id = ?1)`;
  const swap = (table, col, where = '1 = 1') => [
    db.prepare(`UPDATE OR IGNORE ${table} SET ${col} = ?2 WHERE ${where} AND ${col} = ?1 AND ${holds}`)
      .bind(old, topic, team),
    db.prepare(`DELETE FROM ${table} WHERE ${where} AND ${col} = ?1 AND ${holds}`).bind(old, topic, team),
  ];
  return [
    ...swap('person_follows_by', 'target', "kind = 'area'"),
    ...swap('team_follows_by', 'target', "kind = 'area'"),
    ...swap('thread_areas', 'area'),
  ];
}

/**
 * The statements that make team `team`'s rows of `areas` and `topic_moves` what `rows` says, with
 * each move's rewrites between them (`topicRewrites`, which decide in the batch whether it is
 * new): `{ statements, moves: [{ old, topic, at, n }] }`, the move's `n` statements from `at`.
 * A move whose old path is one of the team's own topics is no move.
 */
export function areaStatements(db, team, rows, at) {
  const own = new Set(rows.map((r) => r.id));
  const moves = rows.flatMap((r) => (r.moved || []).map((old) => ({ old, topic: r.id })));
  const statements = [
    db.prepare('DELETE FROM areas WHERE team = ?').bind(team),
    ...rows.map((r) => db.prepare(`INSERT INTO areas (team, id, name, what, enabled, path,
        changed_by, changed_at, status, parent, depth, confirmed_by, confirmed_at, confirmed_via)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        team,
        r.id,
        r.name,
        r.what,
        r.enabled ? 1 : 0,
        r.path,
        r.by || null,
        r.at || at,
        r.status || CONFIRMED,
        r.parent ?? parentOf(r.id),
        r.depth || r.id.split('/').length,
        r.confirmed?.by || null,
        r.confirmed?.at || null,
        r.confirmed?.via || null,
      )),
  ];
  const out = [];
  for (const m of moves.filter((x) => !own.has(x.old))) {
    const each = topicRewrites(db, team, m.old, m.topic);
    out.push({ ...m, at: statements.length, n: each.length });
    statements.push(...each);
  }
  statements.push(
    db.prepare('DELETE FROM topic_moves WHERE team = ?').bind(team),
    ...moves.map((m) => db.prepare('INSERT OR IGNORE INTO topic_moves (team, old, topic) VALUES (?, ?, ?)')
      .bind(team, m.old, m.topic)),
  );
  return { statements, moves: out };
}

/**
 * What a compile of team `team`'s rows reports, logged, after its batch: its topics whose parent
 * is no team's (orphaned; compiled all the same), and the follows of paths that are no team's
 * topic now (a file deleted, not moved). Neither changes anything.
 */
export async function reportAreas(env, team, rows) {
  const { results: all } = await env.DB.prepare('SELECT DISTINCT id FROM areas').all();
  const paths = new Set([...(all || []).map((r) => r.id), ...rows.map((r) => r.id)]);
  const orphans = rows.filter((r) => r.parent && !paths.has(r.parent)).map((r) => r.id);
  if (orphans.length) {
    console.log(JSON.stringify({
      route: 'areas', action: 'orphans', team, topics: orphans,
    }));
  }
  if (!paths.size) {
    return;
  }
  const { results } = await env.DB.prepare(`SELECT target, COUNT(*) AS n FROM (
      SELECT target FROM person_follows_by WHERE kind = 'area'
      UNION ALL SELECT target FROM team_follows_by WHERE kind = 'area')
    WHERE target NOT IN (SELECT id FROM areas) GROUP BY target ORDER BY target`).all();
  if ((results || []).length) {
    console.log(JSON.stringify({
      route: 'areas', action: 'gone', team, follows: results.map((r) => ({ target: r.target, n: r.n })),
    }));
  }
}

/**
 * SQL: each path's row once, as the inbox reads it: the admin team's file of it, else the first
 * team's by name, one that is on before one that is off (as `areasFor` asks them). Its columns
 * are those of `areas`, and `n`.
 */
export const TOPIC_ROWS = `SELECT * FROM (SELECT a.*, ROW_NUMBER() OVER (PARTITION BY a.id
    ORDER BY a.enabled DESC, a.team = 'admin' DESC, a.team) AS n FROM areas a) WHERE n = 1`;

/**
 * SQL: the paths that are no topic to follow or filter by: a draft, a dismissed or a retired one
 * (`TOPIC_ROWS`' status). A path no team's tree has is not among them: labels from before name
 * the built-in areas.
 */
export const UNCOUNTED_TOPICS = `SELECT id FROM (${TOPIC_ROWS}) WHERE status != '${CONFIRMED}'`;

/** SQL: path `path` is topic path `target` or a path under it (a follow of it covers it). */
export const underTopic = (path, target) => `(${path} = ${target}
    OR substr(${path}, 1, length(${target}) + 1) = ${target} || '/')`;

/**
 * SQL: a thread_areas row's `path` is what a follow of `target` catches: the path, or one under
 * it, that counts (not `UNCOUNTED_TOPICS`). By index: the range is the paths that start with the
 * target (`/` and `0` are neighbours), `underTopic` keeps those that are it or under it.
 */
export const catchesTopic = (path, target) => `${path} >= ${target} AND ${path} < ${target} || '0'
    AND ${underTopic(path, target)} AND ${path} NOT IN (${UNCOUNTED_TOPICS})`;

/**
 * SQL: thread_areas row path `path` is an area's (the top of the tree) that counts: what the
 * customers' and teams' overviews and the follow suggestions count, as before there were topics
 * under the areas (a topic under one is its area's too, and would count its threads twice).
 */
export const countedArea = (path) => `instr(${path}, '/') = 0 AND ${path} NOT IN (${UNCOUNTED_TOPICS})`;

/**
 * SQL: thread_areas row path `path` is a topic's of the second level (`cdn/purges`, not a part)
 * that counts, under an area that does: what the customers' overviews list inside each area's row
 * (src/orgprofile.js), a part of the area's threads, which no total adds again.
 */
export const countedTopic = (path) => `instr(${path}, '/') > 0
    AND instr(substr(${path}, instr(${path}, '/') + 1), '/') = 0
    AND ${path} NOT IN (${UNCOUNTED_TOPICS})
    AND substr(${path}, 1, instr(${path}, '/') - 1) NOT IN (${UNCOUNTED_TOPICS})
    AND ${path} IN (SELECT id FROM areas)`;

/** The paths that are no topic to filter by (`UNCOUNTED_TOPICS`), as a Set. */
export async function uncountedTopics(env) {
  if (!env?.DB) {
    return new Set();
  }
  const { results } = await env.DB.prepare(UNCOUNTED_TOPICS).all().catch(() => ({ results: [] }));
  return new Set((results || []).map((r) => r.id));
}

/**
 * The areas Clef asks about, `[{ id, name, what }]`: every team's, each id once (the admin
 * team's, else the first team's by name, that is on), the confirmed areas only, not the topics
 * under them; in `order` (the ids in the order they were measured in, src/label.js TOPICS), the
 * others after them by id. `fallback` when no team has written any yet.
 */
export async function areasFor(env, { order = [], fallback = [] } = {}) {
  const { results } = await env.DB.prepare(`SELECT team, id, name, what, enabled, status, depth
    FROM areas ORDER BY id, team = 'admin' DESC, team`).all().catch(() => ({ results: [] }));
  if (!(results || []).length) {
    return fallback;
  }
  const by = new Map();
  for (const r of results) {
    if (r.enabled && !by.has(r.id)) {
      by.set(r.id, r);
    }
  }
  const rank = (id) => (order.includes(id) ? order.indexOf(id) : order.length);
  const asked = (r) => Number(r.depth || 1) === 1 && (r.status || CONFIRMED) === CONFIRMED;
  return [...by.values()].filter(asked)
    .map((r) => ({ id: r.id, name: r.name, what: r.what }))
    .sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
}

/** The statuses Clef asks a topic of: a draft's and a confirmed one's (src/label.js askDown). */
export const ASKED_STATUSES = ['draft', CONFIRMED];

/**
 * Every topic below the areas that is asked in some team's channels, as `topicsFor` picks them,
 * for the backfill's cron (src/topicbackfill.js): `[{ id, parent, ok, own }]`, `ok` whether its
 * row (`TOPIC_ROWS`) is asked, in the channels of a team with no file of it, `own` whether each
 * team's own file is asked in that team's channels (`{ team: 0 | 1 }`, the admin team's left out:
 * its channels are anyone's, as in `techFor`).
 */
export async function askedTopics(env) {
  const { results } = await env.DB.prepare(`SELECT team, id, parent, enabled, status FROM areas
    WHERE depth > 1 ORDER BY id, enabled DESC, team = 'admin' DESC, team`).all();
  const by = new Map();
  const asked = (r) => Boolean(r.enabled) && ASKED_STATUSES.includes(r.status || CONFIRMED);
  for (const r of results || []) {
    if (!by.has(r.id)) {
      by.set(r.id, {
        id: r.id, parent: r.parent || parentOf(r.id), ok: asked(r) ? 1 : 0, own: {},
      });
    }
    if (r.team !== 'admin') {
      by.get(r.id).own[r.team] = asked(r) ? 1 : 0;
    }
  }
  return [...by.values()].filter((t) => t.ok || Object.values(t.own).some(Boolean));
}

/**
 * The topics under the areas Clef asks about in the channels of team `team`, and their parts,
 * `[{ id, parent, depth, what, status }]`, by path. Of each path, `team`'s own file where it has
 * one (off, dismissed or retired, it is not asked there; the admin team's channels are anyone's,
 * as in src/extract.js `techFor`), elsewhere its row (`TOPIC_ROWS`: the admin team's, else the
 * first team's by name, one that is on first), when it is on and a draft or confirmed. `status`
 * is that file's: it puts its question in the confirmed topics' calls or in the drafts'
 * (src/label.js `askDown`). The areas are `areasFor`'s, asked as ever.
 */
export async function topicsFor(env, team) {
  const { results } = await env.DB.prepare(`SELECT team, id, parent, depth, what, enabled, status
    FROM areas WHERE depth > 1
    ORDER BY id, team = ?1 DESC, enabled DESC, team = 'admin' DESC, team`)
    .bind(team && team !== 'admin' ? team : '').all().catch(() => ({ results: [] }));
  const out = [];
  let last = null;
  for (const r of results || []) {
    if (r.id !== last) {
      last = r.id;
      if (r.enabled && ASKED_STATUSES.includes(r.status || CONFIRMED)) {
        out.push({
          id: r.id,
          parent: r.parent || parentOf(r.id),
          depth: Number(r.depth) || r.id.split('/').length,
          what: r.what,
          status: r.status || CONFIRMED,
        });
      }
    }
  }
  return out;
}

/**
 * The names of every area and topic any team has, by id (off ones too: labels from before name
 * them), and of the paths they had (`topic_moves`): an old path is named as the topic it is now.
 */
export async function areaNames(env, fallback = {}) {
  const [{ results }, { results: moved }] = await Promise.all([
    env.DB.prepare(`SELECT id, name FROM areas
      ORDER BY team = 'admin' DESC, team`).all().catch(() => ({ results: [] })),
    env.DB.prepare(`SELECT old, topic FROM topic_moves
      ORDER BY team = 'admin' DESC, team`).all().catch(() => ({ results: [] })),
  ]);
  if (!(results || []).length) {
    return fallback;
  }
  // The built-in names under the teams': an id a team has not written keeps its name on the
  // labels from before.
  const out = { ...fallback };
  const named = new Set();
  for (const r of results) {
    if (!named.has(r.id)) {
      out[r.id] = r.name;
      named.add(r.id);
    }
  }
  for (const m of moved || []) {
    if (!named.has(m.old) && named.has(m.topic)) {
      out[m.old] = out[m.topic];
      named.add(m.old);
    }
  }
  return out;
}

const quoted = (s) => (/^[\w ,.()'/-]+$/.test(s) && !/: /.test(s) ? s : JSON.stringify(s));

/**
 * An area's or a topic's file, as the Topics page and the bootstrap write it: an Area at the top
 * of the tree (`type`), a Topic below it; `status` only when it is not confirmed.
 */
export function areaFile({
  title, what, enabled = true, status = CONFIRMED, type = AREA_TYPE,
}, body = '') {
  return `---\ntype: ${type}\ntitle: ${quoted(title)}\ndescription: ${quoted(what)}\n${enabled ? '' : 'enabled: false\n'}${status && status !== CONFIRMED ? `status: ${status}\n` : ''}---\n\n${body || (type === AREA_TYPE ? 'What threads of this area are about.' : 'What threads of this topic are about.')}\n`;
}

/**
 * `content` (an area's or a topic's file) with `fields` set in its frontmatter (`title`,
 * `description`, `enabled`, `status`, `confirmed`, an object as a flow mapping, a list as a flow
 * list; null drops one)
 * and the rest kept as it is: its `moved_from` and anything else it says.
 */
export function withAreaFields(content, fields) {
  const fm = splitFrontmatter(content);
  if (!fm) {
    return content;
  }
  const keys = Object.keys(fields);
  const lines = fm.yaml.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const key = /^([a-z_]+):/.exec(lines[i])?.[1];
    if (key && keys.includes(key)) {
      // An indented block of its own goes with it.
      while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) {
        i += 1;
      }
    } else {
      out.push(lines[i]);
    }
  }
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) {
      // A flow list of one line, as `moved_from` is: none, no line.
      if (v.length) {
        out.push(`${k}: [${v.map(quoted).join(', ')}]`);
      }
    } else if (v && typeof v === 'object') {
      // A flow mapping of one line, as `generated` is.
      out.push(`${k}: { ${Object.entries(v).filter(([, x]) => x).map(([x, y]) => `${x}: ${y}`).join(', ')} }`);
    } else if (v !== null && v !== undefined) {
      out.push(`${k}: ${typeof v === 'string' ? quoted(v) : v}`);
    }
  }
  return `---\n${out.join('\n')}\n---\n${fm.body}`;
}

/**
 * The moves of one write of a team's knowledge base under areas/: each area or topic file it
 * deletes and one it creates of the same title, `[{ from, to, ids }]`: `to` keeps `from`'s path and
 * the paths it had (`ids`). An area may become a topic and a topic an area. As the catalog's
 * (src/catalog.js movesOf), nothing else pairs them.
 */
export async function areaMovesOf(changes, { old, present }) {
  const gone = [];
  const born = [];
  for (const c of changes) {
    if (!isArea(c.path)) {
      // eslint-disable-next-line no-continue
      continue;
    }
    if (c.delete) {
      // eslint-disable-next-line no-await-in-loop
      const e = parseArea(c.path, await old(c.path));
      if (e) {
        gone.push(e);
      }
    // eslint-disable-next-line no-await-in-loop
    } else if (!await present(c.path)) {
      const e = parseArea(c.path, String(c.content ?? ''));
      if (e) {
        born.push(e);
      }
    }
  }
  const pairs = [];
  for (const b of born) {
    const g = gone.find((x) => x.name.toLowerCase() === b.name.toLowerCase());
    if (g) {
      pairs.push({ from: g.path, to: b.path, ids: [g.id, ...g.moved] });
      gone.splice(gone.indexOf(g), 1);
    }
  }
  return pairs;
}
