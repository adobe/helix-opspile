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

import { catches } from './follows.js';
import { announceRequest } from './requestkeys.js';

/**
 * What a follow catches (docs/ARCHITECTURE.md, "What a follow catches"; migration 0150). A
 * follow of a technology or an area catches what Clef says, so a catalog change and a relabel move
 * it with nobody told: one team's follow of a product went from a few threads to over a hundred
 * after a product of its own was split out of another's description, and the other's lost a
 * fifth. And a deleted or renamed area file (without `moved_from`) leaves its follows pointing at
 * nothing.
 *
 * So once a day the cron counts, for every technology and area a team or a person follows, the
 * conversations it catches that began in the last WINDOW_WEEKS (by `catches`, the predicate the
 * inbox uses), and keeps the snapshot (`follow_snapshots`, `follow_counts`), the KEPT newest. A
 * target that went up or down by more than SHARE of what it caught at the previous snapshot, and
 * by MIN_MOVED threads at least, has `moved`; one no team has any more (a technology in no
 * team's `tech_stack` and mapped by no `tech_moves`, an area in no team's `areas`) is `gone`.
 * Each team that follows one is told in its inbox, a thread for its managers (`follow_reports`,
 * src/requestthreads.js kind `follow`), with the counts and the likely cause: a compile of a
 * team's catalog or areas since (a new `catalog_commit`), a relabel (RELABEL_SHARE of the
 * window's conversations labeled again with no message since). A person's own follows show it in
 * their menu's Following (`personNotes`). A report names the product or the area, never a
 * thread or a customer; a follow is never ended for them.
 *
 * A failed count writes no snapshot (a failure is not zero), and a snapshot is written in one
 * batch: all its counts or none. The reports are filed from the snapshot as stored, keyed by the
 * day, so two cron runs at once file each once; the snapshot's `reported_at` is written after
 * them, so a run that died between files them on the next, on whatever day it runs: each run
 * reports every snapshot not reported yet first. docs/models/FollowCounts.tla.
 */

const DAY_MS = 86400_000;
/** The window a count is of: the conversations begun in the last 26 weeks. */
export const WINDOW_WEEKS = 26;
/** The snapshots kept: a week's, and the one before. */
export const KEPT = 8;
/** A move is more than this share of what the target caught before … */
export const SHARE = 0.1;
/** … and of at least this many threads. */
export const MIN_MOVED = 5;
/** A relabel: at least this share of the window's conversations labeled again, no message since. */
export const RELABEL_SHARE = 0.1;
/** How long a person's menu shows a move of what they follow. */
export const SHOWN_DAYS = 7;
/** Who ends a report that nobody ended by hand: the cron. */
export const CRON_BY = 'opspile';
/** The kinds of follow counted. A customer's follow is moved by neither a compile nor a relabel. */
export const KINDS = ['tech', 'area'];
/** The most targets one statement counts. */
const CHUNK = 50;

const dayOf = (d) => new Date(d).toISOString().slice(0, 10);
const keyOf = (kind, target) => `${kind}:${target}`;

async function rows(env, sql, ...args) {
  const { results } = await env.DB.prepare(sql).bind(...args).all();
  return results || [];
}

/** Every technology and area a team or a person follows: `{ tech: [id], area: [id] }`. */
export async function followedTargets(env) {
  const list = await rows(env, `SELECT 'tech' AS kind, tech AS target FROM team_follows
    UNION SELECT 'tech', tech FROM person_follows
    UNION SELECT 'area', target FROM team_follows_by WHERE kind = 'area'
    UNION SELECT 'area', target FROM person_follows_by WHERE kind = 'area'`);
  const out = { tech: [], area: [] };
  for (const r of list) {
    out[r.kind].push(r.target);
  }
  return { tech: out.tech.sort(), area: out.area.sort() };
}

/**
 * The conversations each of `targets` (ids of `kind`) catches that began at `since` or later
 * (ISO): `Map<id, n>`, an inbox entry once however many of its threads match. Throws when D1
 * does: a failure is no count.
 */
export async function countTargets(env, kind, targets, since) {
  const out = new Map();
  for (let i = 0; i < targets.length; i += CHUNK) {
    // eslint-disable-next-line no-await-in-loop
    const list = await rows(env, `SELECT j.value AS target,
        (SELECT COUNT(DISTINCT COALESCE(e.logical_thread, e.thread)) FROM threads e
          WHERE ${catches(kind, 'e', 'j.value')} AND e.kind = 'channel' AND e.root_at >= ?1) AS n
      FROM json_each(?2) j`, since, JSON.stringify(targets.slice(i, i + CHUNK)));
    list.forEach((r) => out.set(r.target, Number(r.n) || 0));
  }
  return out;
}

/**
 * Which of `targets` (ids of `kind`) no team has: a technology in no team's `tech_stack` that no
 * `tech_moves` maps, an area in no team's `areas` (none while no team has written any: the
 * inbox's built-in ones are asked then, src/areas.js). A Set of ids.
 */
export async function goneTargets(env, kind, targets) {
  if (!targets.length) {
    return new Set();
  }
  const sql = kind === 'tech'
    ? `SELECT j.value AS id FROM json_each(?1) j
      WHERE NOT EXISTS (SELECT 1 FROM tech_stack s WHERE s.tech = j.value)
        AND NOT EXISTS (SELECT 1 FROM tech_moves m WHERE m.old = j.value)`
    : `SELECT j.value AS id FROM json_each(?1) j WHERE EXISTS (SELECT 1 FROM areas)
        AND NOT EXISTS (SELECT 1 FROM areas a WHERE a.id = j.value)`;
  return new Set((await rows(env, sql, JSON.stringify(targets))).map((r) => r.id));
}

/**
 * The window's conversations (`total`), and those of them labeled again at `prevAt` or later with
 * no message since (`relabeled`, a relabel's; 0 without a previous snapshot).
 */
async function windowStats(env, since, prevAt) {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN l.labeled_at >= ?2 AND x.any_at < ?2 THEN 1 ELSE 0 END), 0) AS relabeled
    FROM threads x LEFT JOIN labels l ON l.thread = x.thread
    WHERE x.kind = 'channel' AND x.root_at >= ?1`).bind(since, prevAt || '9999').first();
  return { total: Number(row?.total) || 0, relabeled: Number(row?.relabeled) || 0 };
}

/** The commit each team's catalog and areas were compiled from: `{ team: commit }`, by team. */
async function catalogCommits(env) {
  const list = await rows(env, `SELECT slug, catalog_commit FROM knowledge_bases
    WHERE kind = 'team' ORDER BY slug`);
  return Object.fromEntries(list.map((r) => [r.slug, r.catalog_commit || null]));
}

/** The snapshot of `day`, or null. */
const snapshotOf = (env, day) => env.DB.prepare('SELECT * FROM follow_snapshots WHERE day = ?')
  .bind(day).first();

/** The newest snapshot before `day`, or null. */
const previousOf = (env, day) => env.DB.prepare(`SELECT * FROM follow_snapshots WHERE day < ?
  ORDER BY day DESC LIMIT 1`).bind(day).first();

/**
 * Counts every followed target at `now` and stores the snapshot of its day, in one batch: the
 * day's row and every count, or (D1 failing on any read) nothing. A snapshot of that day stored
 * meanwhile stays as it is (`INSERT OR IGNORE`).
 */
export async function takeSnapshot(env, now = new Date()) {
  const day = dayOf(now);
  const since = new Date(now.getTime() - WINDOW_WEEKS * 7 * DAY_MS).toISOString();
  const [targets, prev, catalog] = await Promise.all([
    followedTargets(env), previousOf(env, day), catalogCommits(env),
  ]);
  const counts = [];
  for (const kind of KINDS) {
    // eslint-disable-next-line no-await-in-loop
    const [n, gone] = await Promise.all([
      countTargets(env, kind, targets[kind], since),
      goneTargets(env, kind, targets[kind]),
    ]);
    for (const target of targets[kind]) {
      counts.push({
        kind, target, threads: n.get(target) || 0, gone: gone.has(target) ? 1 : 0,
      });
    }
  }
  const stats = await windowStats(env, since, prev && prev.at);
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO follow_snapshots (day, at, since, total, relabeled,
        catalog) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(day, now.toISOString(), since, stats.total, stats.relabeled, JSON.stringify(catalog)),
    env.DB.prepare(`INSERT OR IGNORE INTO follow_counts (day, kind, target, threads, gone)
      SELECT ?1, json_extract(value, '$.kind'), json_extract(value, '$.target'),
        json_extract(value, '$.threads'), json_extract(value, '$.gone') FROM json_each(?2)
      WHERE EXISTS (SELECT 1 FROM follow_snapshots WHERE day = ?1 AND at = ?3)`)
      .bind(day, JSON.stringify(counts), now.toISOString()),
  ]);
  return { day, targets: counts.length };
}

/**
 * The moves between two snapshots' counts (`before`, `after`: `Map<'kind:target', { threads,
 * gone }>`): `[{ kind, target, before, after }]`, each target both have and neither says is
 * gone, that went up or down by more than SHARE of `before` and by MIN_MOVED at least.
 */
export function movesOf(before, after) {
  const out = [];
  for (const [key, a] of after) {
    const b = before.get(key);
    const d = b ? Math.abs(a.threads - b.threads) : 0;
    if (b && !a.gone && !b.gone && d >= MIN_MOVED && d > SHARE * b.threads) {
      const at = key.indexOf(':');
      out.push({
        kind: key.slice(0, at), target: key.slice(at + 1), before: b.threads, after: a.threads,
      });
    }
  }
  return out.sort((x, y) => Math.abs(y.after - y.before) - Math.abs(x.after - x.before)
    || x.target.localeCompare(y.target));
}

const parse = (s, fallback) => {
  try {
    return JSON.parse(s || '');
  } catch {
    return fallback;
  }
};

/**
 * What changed between snapshot `prev` and `snap` that moves what follows catch, or null: the
 * teams whose catalog or areas were compiled from another commit (`catalog`), and a relabel
 * (`relabeled` of the `total` conversations of the window, at RELABEL_SHARE of them or more).
 */
export function causeOf(prev, snap) {
  const was = parse(prev && prev.catalog, {});
  const is = parse(snap.catalog, {});
  const catalog = [...new Set([...Object.keys(was), ...Object.keys(is)])]
    .filter((t) => (was[t] || null) !== (is[t] || null)).sort();
  const relabel = snap.total > 0 && snap.relabeled > 0
    && snap.relabeled >= RELABEL_SHARE * snap.total;
  if (!catalog.length && !relabel) {
    return null;
  }
  return {
    ...(catalog.length ? { catalog } : {}),
    ...(relabel ? { relabeled: snap.relabeled, total: snap.total } : {}),
  };
}

/** A snapshot's counts: `Map<'kind:target', { threads, gone }>`. */
async function countsOf(env, day) {
  const list = await rows(env, 'SELECT kind, target, threads, gone FROM follow_counts WHERE day = ?', day);
  return new Map(list.map((r) => [keyOf(r.kind, r.target), { threads: r.threads, gone: r.gone }]));
}

/** SQL: the team of report row `r` (a table's name or alias) follows its target still. */
const stillFollowed = (r) => `((${r}.kind = 'tech' AND EXISTS (SELECT 1 FROM team_follows f
      WHERE f.team = ${r}.team AND f.tech = ${r}.target))
    OR (${r}.kind = 'area' AND EXISTS (SELECT 1 FROM team_follows_by f
      WHERE f.team = ${r}.team AND f.kind = 'area' AND f.target = ${r}.target)))`;

/**
 * Where each id moved, followed to its end (a file moved twice): `{ tech: { [old]: id }, area: {
 * [old]: path } }`, from the compiles' `tech_moves` and `topic_moves`, the admin team's first
 * where two teams say otherwise (as src/catalog.js `techMoves`).
 */
async function movesNow(env) {
  const [tech, area] = await Promise.all([
    rows(env, "SELECT old, tech AS id FROM tech_moves ORDER BY team = 'admin', team DESC"),
    rows(env, "SELECT old, topic AS id FROM topic_moves ORDER BY team = 'admin', team DESC"),
  ]);
  const ends = (list) => {
    const map = {};
    list.forEach((m) => {
      map[m.old] = m.id;
    });
    const end = (id) => {
      let cur = id;
      for (let i = 0; i < 8 && map[cur] && map[cur] !== cur; i += 1) {
        cur = map[cur];
      }
      return cur;
    };
    return Object.fromEntries(Object.keys(map).map((k) => [k, end(k)]));
  };
  return { tech: ends(tech), area: ends(area) };
}

/**
 * The statements that end the open or kept reports whose team no longer follows their target but
 * follows where it moved (`movesNow`): `moved`, with `moved_to`, each only while it is open or
 * kept and the team follows the new id when the batch runs, so a manager's decision meanwhile, or
 * an unfollow, stands. They go before the statement that ends the others as `unfollowed`.
 */
async function movedStatements(env, at) {
  const left = await rows(env, `SELECT id, team, kind, target FROM follow_reports
    WHERE status IN ('open', 'kept') AND NOT ${stillFollowed('follow_reports')}`);
  if (!left.length) {
    return [];
  }
  const moves = await movesNow(env);
  return left.filter((r) => moves[r.kind]?.[r.target] && moves[r.kind][r.target] !== r.target)
    .map((r) => env.DB.prepare(`UPDATE follow_reports SET status = 'moved', moved_to = ?1,
        decided_by = ?2, decided_at = ?3 WHERE id = ?4 AND status IN ('open', 'kept')
        AND ((kind = 'tech' AND EXISTS (SELECT 1 FROM team_follows f
            WHERE f.team = follow_reports.team AND f.tech = ?1))
          OR (kind = 'area' AND EXISTS (SELECT 1 FROM team_follows_by f
            WHERE f.team = follow_reports.team AND f.kind = 'area' AND f.target = ?1)))`)
      .bind(moves[r.kind][r.target], CRON_BY, at, r.id));
}

/**
 * The teams that followed each of `targets` (`[{ kind, target }]`) before `at` (ISO; all of them
 * without): `Map<'kind:target', [team]>`.
 */
async function followingTeams(env, targets, at = null) {
  const by = new Map();
  for (const kind of KINDS) {
    const ids = targets.filter((t) => t.kind === kind).map((t) => t.target);
    if (ids.length) {
      // eslint-disable-next-line no-await-in-loop
      const list = await rows(
        env,
        kind === 'tech'
          ? `SELECT team, tech AS target FROM team_follows
          WHERE tech IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR added_at <= ?2)`
          : `SELECT team, target FROM team_follows_by WHERE kind = 'area'
          AND target IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR added_at <= ?2)`,
        JSON.stringify(ids),
        at,
      );
      for (const r of list) {
        const k = keyOf(kind, r.target);
        by.set(k, [...(by.get(k) || []), r.team].sort());
      }
    }
  }
  return by;
}

/** How many people follow each of `targets`: `Map<'kind:target', n>`. */
async function followingPeople(env, targets) {
  const list = await rows(
    env,
    `SELECT 'tech' AS kind, tech AS target, COUNT(*) AS n
      FROM person_follows WHERE tech IN (SELECT value FROM json_each(?1)) GROUP BY tech
    UNION ALL SELECT 'area', target, COUNT(*) FROM person_follows_by WHERE kind = 'area'
      AND target IN (SELECT value FROM json_each(?2)) GROUP BY target`,
    JSON.stringify(targets.filter((t) => t.kind === 'tech').map((t) => t.target)),
    JSON.stringify(targets.filter((t) => t.kind === 'area').map((t) => t.target)),
  );
  return new Map(list.map((r) => [keyOf(r.kind, r.target), r.n]));
}

/**
 * Files the reports of snapshot `day` as stored (never a run's own counts): for each team that
 * followed a target that moved since the previous snapshot (and followed it then), a `moved`
 * report; for each team that follows one that is gone, a `gone` report, unless one is open or
 * kept; then ends those whose follow the compile moved to another id (`moved`, saying where:
 * `tech_moves`, `topic_moves`), those whose follow ended (`unfollowed`) and the gone ones whose
 * target is back (`back`); then writes the snapshot's `reported_at`. Each insert is keyed
 * (migration 0150), so two runs at once file each once. Logs each move and each gone target
 * (`route: 'follows'`).
 */
export async function reportSnapshot(env, day, now = new Date()) {
  const snap = await snapshotOf(env, day);
  if (!snap) {
    return { reported: 0 };
  }
  const prev = await previousOf(env, day);
  const [after, before] = await Promise.all([
    countsOf(env, day), prev ? countsOf(env, prev.day) : new Map(),
  ]);
  const moves = prev ? movesOf(before, after) : [];
  const gone = [...after].filter(([, c]) => c.gone).map(([k]) => {
    const at = k.indexOf(':');
    return { kind: k.slice(0, at), target: k.slice(at + 1) };
  });
  const cause = prev ? causeOf(prev, snap) : null;
  const [movedTeams, goneTeams, people] = await Promise.all([
    followingTeams(env, moves, prev && prev.at),
    followingTeams(env, gone),
    followingPeople(env, [...moves, ...gone]),
  ]);
  const at = now.toISOString();
  const said = cause ? JSON.stringify(cause) : null;
  const inserts = [];
  const filed = [];
  for (const m of moves) {
    const teams = movedTeams.get(keyOf(m.kind, m.target)) || [];
    console.log(JSON.stringify({
      route: 'follows',
      moved: {
        kind: m.kind, target: m.target, before: m.before, after: m.after, since: prev.day, day,
      },
      teams,
      people: people.get(keyOf(m.kind, m.target)) || 0,
      cause,
    }));
    for (const team of teams) {
      filed.push(team);
      inserts.push(env.DB.prepare(`INSERT OR IGNORE INTO follow_reports (team, kind, target, what,
          day, since_day, before, after, cause, created_at)
        VALUES (?, ?, ?, 'moved', ?, ?, ?, ?, ?, ?)`)
        .bind(team, m.kind, m.target, day, prev.day, m.before, m.after, said, at));
    }
  }
  for (const g of gone) {
    const teams = goneTeams.get(keyOf(g.kind, g.target)) || [];
    console.log(JSON.stringify({
      route: 'follows',
      gone: { kind: g.kind, target: g.target, day },
      teams,
      people: people.get(keyOf(g.kind, g.target)) || 0,
    }));
    for (const team of teams) {
      filed.push(team);
      inserts.push(env.DB.prepare(`INSERT OR IGNORE INTO follow_reports (team, kind, target, what,
          day, created_at) VALUES (?, ?, ?, 'gone', ?, ?)`).bind(team, g.kind, g.target, day, at));
    }
  }
  const moved = await movedStatements(env, at);
  const results = await env.DB.batch([
    ...inserts,
    // A follow the compile moved to another id ends its reports as moved, saying where.
    ...moved,
    // A follow that ended elsewhere ends its reports: nobody is told of what they do not follow.
    env.DB.prepare(`UPDATE follow_reports SET status = 'unfollowed', decided_by = ?1,
        decided_at = ?2 WHERE status IN ('open', 'kept') AND NOT ${stillFollowed('follow_reports')}`)
      .bind(CRON_BY, at),
    // A gone target that a team has again, by this snapshot.
    env.DB.prepare(`UPDATE follow_reports SET status = 'back', decided_by = ?1, decided_at = ?2
      WHERE what = 'gone' AND status IN ('open', 'kept') AND EXISTS (SELECT 1 FROM follow_counts c
        WHERE c.day = ?3 AND c.kind = follow_reports.kind AND c.target = follow_reports.target
          AND c.gone = 0)`)
      .bind(CRON_BY, at, day),
    env.DB.prepare(`UPDATE follow_snapshots SET reported_at = ?, failed_at = NULL, error = NULL
      WHERE day = ? AND reported_at IS NULL`).bind(at, day),
  ]);
  const changed = (r) => Number(r?.meta?.changes || 0);
  const reported = results.slice(0, inserts.length).reduce((n, r) => n + changed(r), 0);
  const ended = results.slice(inserts.length, inserts.length + moved.length + 2)
    .reduce((n, r) => n + changed(r), 0);
  if (reported || ended) {
    await announceRequest(env, 'follow', null, { teams: [...new Set(filed)] });
  }
  return {
    moved: moves.length, gone: gone.length, reported, ended,
  };
}

/**
 * Reports snapshot `day` (`reportSnapshot`), and when that fails keeps the failure on the snapshot
 * (`failed_at`, `error`): it stays unreported, so every run tries it again, but the error is
 * logged once a day per snapshot, not every twenty minutes. The write that keeps it is the
 * condition (`failed_at` of an earlier day, or none), so two runs at once log it once. The report
 * (`{ moved, … }`), or `{ failed: true }`.
 */
async function tryReport(env, day, now) {
  try {
    return await reportSnapshot(env, day, now);
  } catch (e) {
    const at = now.toISOString();
    let first = true;
    try {
      const { meta } = await env.DB.prepare(`UPDATE follow_snapshots SET failed_at = ?1, error = ?2
        WHERE day = ?3 AND reported_at IS NULL
          AND (failed_at IS NULL OR substr(failed_at, 1, 10) < substr(?1, 1, 10))`)
        .bind(at, String(e.message).slice(0, 500), day).run();
      first = Boolean(meta.changes);
    } catch {
      // D1 cannot say whether it was logged today: log it.
    }
    if (first) {
      console.error(JSON.stringify({
        route: 'follows', report: 'error', day, error: e.message,
      }));
    }
    return { failed: true };
  }
}

/**
 * Cron: first every snapshot stored but not reported, whatever its day (a run that died after
 * its snapshot, or reports that failed until the day was over), oldest first, so none is passed
 * over (docs/STATE-MACHINES.md, rule 1); then, once a day, the snapshot of what follows catch
 * (`takeSnapshot`) and its reports (`reportSnapshot`). A day whose reports fail is left for the
 * next run (`tryReport`, which logs it once a day) and does not hold up the others, today's
 * snapshot or the pruning. Then the KEPT newest snapshots are kept, and every one not reported
 * yet besides.
 */
export async function sweepFollowCounts(env, now = new Date()) {
  if (!env.DB) {
    return { skipped: 'no database' };
  }
  const day = dayOf(now);
  const pending = await rows(env, `SELECT day FROM follow_snapshots
    WHERE reported_at IS NULL AND day <= ? ORDER BY day`, day);
  const out = {
    day, moved: 0, gone: 0, reported: 0, ended: 0,
  };
  const failed = [];
  const add = (d, r) => {
    if (r.failed) {
      failed.push(d);
    }
    ['moved', 'gone', 'reported', 'ended'].forEach((k) => {
      out[k] += Number(r[k]) || 0;
    });
  };
  for (const p of pending) {
    // eslint-disable-next-line no-await-in-loop
    add(p.day, await tryReport(env, p.day, now));
  }
  const had = await snapshotOf(env, day);
  if (had && !pending.length) {
    return { fresh: day };
  }
  if (!had) {
    out.targets = (await takeSnapshot(env, now)).targets;
    add(day, await tryReport(env, day, now));
  }
  if (pending.length) {
    out.pending = pending.map((p) => p.day);
  }
  if (failed.length) {
    out.failed = failed;
  }
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM follow_snapshots WHERE reported_at IS NOT NULL AND day NOT IN
      (SELECT day FROM follow_snapshots ORDER BY day DESC LIMIT ${KEPT})`),
    env.DB.prepare('DELETE FROM follow_counts WHERE day NOT IN (SELECT day FROM follow_snapshots)'),
  ]);
  return out;
}

// ---- what a person sees of their own follows -----------------------------------------------

/**
 * What the snapshots say of what person `person` follows themselves: `{ 'kind:id': { before,
 * after, since, day } }` for the latest move of each within SHOWN_DAYS of `now`, and `{ 'kind:id':
 * { gone: true } }` for one gone by the newest snapshot. For their menu's Following
 * (src/following.js `followState`); {} when D1 cannot say (it is shown without).
 */
export async function personNotes(env, person, now = new Date()) {
  try {
    const list = await rows(env, `WITH f AS (SELECT 'tech' AS kind, tech AS target FROM person_follows
        WHERE person = ?1 UNION SELECT 'area', target FROM person_follows_by
        WHERE person = ?1 AND kind = 'area')
      SELECT c.day, c.kind, c.target, c.threads, c.gone FROM follow_counts c
        JOIN f ON f.kind = c.kind AND f.target = c.target
      ORDER BY c.day`, person);
    const days = [...new Set(list.map((r) => r.day))];
    const by = new Map(days.map((d) => [d, new Map()]));
    list.forEach((r) => by.get(r.day).set(keyOf(r.kind, r.target), r));
    const out = {};
    const from = dayOf(now.getTime() - SHOWN_DAYS * DAY_MS);
    for (let i = 1; i < days.length; i += 1) {
      if (days[i] >= from) {
        for (const m of movesOf(by.get(days[i - 1]), by.get(days[i]))) {
          out[keyOf(m.kind, m.target)] = {
            before: m.before, after: m.after, since: days[i - 1], day: days[i],
          };
        }
      }
    }
    const newest = by.get(days[days.length - 1]);
    for (const [k, c] of newest || []) {
      if (c.gone) {
        out[k] = { gone: true, day: c.day };
      }
    }
    return out;
  } catch (e) {
    console.error(JSON.stringify({ route: 'follows', notes: 'error', error: e.message }));
    return {};
  }
}

// ---- the reports, as threads of the teams' inboxes -----------------------------------------

/**
 * SQL: report `r` is routed to a team of `?1` (a JSON array of slugs), or with `?2` to the admin
 * team: the admin team's own, and those of a team without a manager to look at them (as a tool
 * request is routed, src/toolrequests.js).
 */
const ROUTED_TO = `(r.team IN (SELECT value FROM json_each(?1))
  OR (?2 = 1 AND (r.team = 'admin' OR NOT EXISTS (SELECT 1 FROM team_members x
    WHERE x.team = r.team AND x.role = 'manager'))))`;

/** A report as the request threads take it, with its target's name and its team's. */
function reportShape(r) {
  return {
    id: r.id,
    team: r.team,
    teamName: r.team_name || r.team,
    toAdmin: Boolean(r.to_admin),
    kind: r.kind,
    target: r.target,
    name: r.name || null,
    what: r.what,
    day: r.day,
    since: r.since_day || null,
    before: r.before,
    after: r.after,
    cause: parse(r.cause, null),
    causeTeams: r.cause_teams ? parse(r.cause_teams, {}) : {},
    status: r.status,
    movedTo: r.moved_to || null,
    movedName: r.moved_name || null,
    decidedBy: r.decided_by && r.decided_by !== CRON_BY ? { email: r.decided_by } : null,
    decidedAt: r.decided_at || null,
    createdAt: r.created_at,
  };
}

/**
 * SQL: the reports `r`, with their target's name (their team's own, else the admin team's), their
 * team's, the names of the teams of their cause, and whether the admin team has them.
 */
const SHAPED = `SELECT r.*, t.name AS team_name,
    CASE r.kind WHEN 'tech' THEN (SELECT s.name FROM tech_stack s WHERE s.tech = r.target
      ORDER BY s.team = r.team DESC, s.team = 'admin' DESC, s.team LIMIT 1)
    ELSE (SELECT a.name FROM areas a WHERE a.id = r.target
      ORDER BY a.team = r.team DESC, a.team = 'admin' DESC, a.team LIMIT 1) END AS name,
    CASE r.kind WHEN 'tech' THEN (SELECT s.name FROM tech_stack s WHERE s.tech = r.moved_to
      ORDER BY s.team = r.team DESC, s.team = 'admin' DESC, s.team LIMIT 1)
    ELSE (SELECT a.name FROM areas a WHERE a.id = r.moved_to
      ORDER BY a.team = r.team DESC, a.team = 'admin' DESC, a.team LIMIT 1) END AS moved_name,
    (SELECT json_group_object(x.slug, x.name) FROM teams x
      WHERE x.slug IN (SELECT value FROM json_each(json_extract(r.cause, '$.catalog')))) AS cause_teams,
    (r.team = 'admin' OR NOT EXISTS (SELECT 1 FROM team_members m
      WHERE m.team = r.team AND m.role = 'manager')) AS to_admin
  FROM follow_reports r LEFT JOIN teams t ON t.slug = r.team`;

/**
 * The reports routed to the managers of `teams` (slugs) and, with `admin`, to the admin team
 * (`ROUTED_TO`): the open ones, then the latest `limit` in all, newest first.
 */
export async function routedReports(env, { teams = [], admin = false, limit = 100 } = {}) {
  const list = [...new Set((teams || []).filter((x) => x && x !== 'admin'))];
  if (!env.DB || (!list.length && !admin)) {
    return [];
  }
  return (await rows(
    env,
    `${SHAPED} WHERE ${ROUTED_TO}
    ORDER BY r.status = 'open' DESC, r.created_at DESC, r.id DESC LIMIT ?3`,
    JSON.stringify(list),
    admin ? 1 : 0,
    limit,
  )).map(reportShape);
}

/** Report `id`, shaped (`reportShape`), or null. */
export async function reportOf(env, id) {
  const row = await env.DB.prepare(`${SHAPED} WHERE r.id = ?`).bind(Number(id) || 0).first();
  return row ? reportShape(row) : null;
}

/**
 * How many reports are open for the managers of `teams` and, with `admin`, for the admin team
 * (`ROUTED_TO`), and the team of the newest: `{ open, team }`, as src/toolrequests.js
 * `routedOpen` counts the tool requests.
 */
export async function reportsOpen(env, { teams = [], admin = false } = {}) {
  const list = [...new Set((teams || []).filter((x) => x && x !== 'admin'))];
  if (!env.DB || (!list.length && !admin)) {
    return { open: 0, team: null };
  }
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n, (SELECT r.team FROM follow_reports r
      WHERE ${ROUTED_TO} AND r.status = 'open' ORDER BY r.created_at DESC LIMIT 1) AS team
    FROM follow_reports r WHERE ${ROUTED_TO} AND r.status = 'open'`)
    .bind(JSON.stringify(list), admin ? 1 : 0).first();
  return { open: (row && row.n) || 0, team: (row && row.team) || null };
}

/**
 * Ends report `id` as `me` with `status` (`seen` of a move, `kept` of a gone one, `unfollowed`),
 * if it is still where it may be ended from. `{ ok }`, or `{ error, status }`.
 */
export async function endReport(env, me, id, status) {
  const from = {
    seen: "what = 'moved' AND status = 'open'",
    kept: "what = 'gone' AND status = 'open'",
    unfollowed: "status IN ('open', 'kept')",
  }[status];
  if (!from) {
    return { error: 'no such decision', status: 400 };
  }
  const { meta } = await env.DB.prepare(`UPDATE follow_reports SET status = ?, decided_by = ?,
      decided_at = ? WHERE id = ? AND ${from}`)
    .bind(status, String(me.email || me.id), new Date().toISOString(), Number(id)).run();
  if (!meta.changes) {
    return { error: 'it is not open any more: looked at, or ended meanwhile', status: 409 };
  }
  console.log(JSON.stringify({
    route: 'follows', report: status, id: Number(id), by: me.id,
  }));
  return { ok: true };
}
