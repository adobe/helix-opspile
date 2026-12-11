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

import { SYSTEM_PROMPT } from './agent/okf.js';
import { json } from './http.js';
import { loadRules } from './lookup.js';
import { mergeKnowledge } from './orgmerge.js';
import { plan } from './refile.js';
import { ADMIN_TEAM } from './roles.js';
import { UNASSIGNED } from './rules.js';

/**
 * Merging two ops teams: the admin team folds team `from` into team `into`
 * (`POST /api/admin/team-merge`, the Merge card of a team's Manage section; docs/ARCHITECTURE.md,
 * "Merging teams"). `from` is gone afterwards, and what it was moves to `into`:
 *
 * - its channels: every rule that files a channel under it or shares one with it (targets `team`
 *   and `follow`) names `into` now, so the merge is a rule change (src/admin.js `applyRules`): its
 *   channels' threads move as any rule change moves them (src/refile.js), and the follow rules'
 *   shares follow (src/followrules.js). A channel something else still files under `from` (a rule
 *   that names the team from the match, `$1`) or that the inbox has no row of would be left with
 *   no team: the merge refuses then (`left`), as deleting a team with threads does;
 * - its members, managers staying managers (everyone, where `into` is self-managed), and the
 *   channels shared with it by hand, the technologies and areas it follows and the people
 *   dismissed from its suggestions (`MOVED`, `UNION`);
 * - its agents' MCP servers, secrets, repositories and extraction rules, and its requests (of
 *   channels, people, portal lobbies) and the agents' questions, where `into` has none of the same
 *   (a server or secret of a name `into` uses is deleted with `from`, `GONE`);
 * - its knowledge base's entries `into`'s has not (src/orgmerge.js `mergeKnowledge`), and its
 *   system prompt where `into` has none. Its catalog and areas are compiled from those files
 *   into `into`'s; `from`'s rows of them go, and so does what its agents had switched on: `into`
 *   keeps its own. Its knowledge base stays as it was, with what was not copied (`kept`).
 *
 * The team's row goes in the same batch as the rest, as `DELETE /api/admin/teams` deletes one.
 * There is no undo: its members and settings are `into`'s now.
 */

/** The team-scoped rows that go to `into`, where it has none the same: `[table, column, where]`. */
export const MOVED = [
  ['mcp_servers', 'slug', "scope = 'team'"],
  ['agent_secrets', 'slug', "scope = 'team'"],
  ['agent_repos', 'slug', "scope = 'team'"],
  ['extraction_rules', 'team', '1 = 1'],
  ['channel_requests', 'team', '1 = 1'],
  ['member_requests', 'team', '1 = 1'],
  ['portal_requests', 'team', '1 = 1'],
  ['questions', 'team', '1 = 1'],
  ['knowledge_bases', 'owner_team', '1 = 1'],
  // Its catalog's rows written in D1 rather than from a file (src/extract.js).
  ['tech_stack', 'team', 'path IS NULL'],
];

/** Of `from`'s, what `into` gets besides its own (both are kept once): `[table, key columns]`. */
const UNION = [
  ['team_follows', 'tech, added_by, added_at'],
  ['team_follows_by', 'kind, target, added_by, added_at'],
  ['member_suggestion_dismissals', 'email, why, dismissed_by, dismissed_at'],
];

/** What `from` had of its own that goes with it, after MOVED: `into` keeps its own of each. */
const GONE = [
  ['agent_teams', 'team', '1 = 1'],
  ['agent_tool_switches', 'target', "scope = 'team'"],
  ['agent_tool_options', 'team', '1 = 1'],
  ['mcp_global_switches', 'target', "scope = 'team'"],
  ['lease_policy_versions', 'target', "scope = 'team'"],
  ['tech_stack', 'team', '1 = 1'],
  ['tech_moves', 'team', '1 = 1'],
  ['tech_icons', 'team', '1 = 1'],
  ['areas', 'team', '1 = 1'],
  ['topic_moves', 'team', '1 = 1'],
  ['profile_snapshots', 'slug', "kind = 'team'"],
  // What MOVED left behind, a name `into` has already: it goes with the team, credentials and
  // all, so that a team made later with its slug does not get them back.
  ['agent_repos', 'slug', "scope = 'team'"],
  ['mcp_servers', 'slug', "scope = 'team'"],
  ['agent_secrets', 'slug', "scope = 'team'"],
  ['extraction_rules', 'team', '1 = 1'],
];

const clean = (v, n = 200) => String(v ?? '').trim().slice(0, n);
const bad = (error) => json({ error }, 400);
const channelKey = (c) => `${c.source}\u0000${c.tenant}\u0000${c.channelId ?? c.channel_id}`;

/** The rules with every one that files a channel under `from`, or shares one with it, `into`'s. */
export function rewritten(rules, from, into) {
  return rules.map((r) => (['team', 'follow'].includes(r.target) && r.value === from
    ? { ...r, value: into } : r));
}

/** How many of each table of MOVED `from` has: `{ mcp_servers: 2, … }`, the empty ones left out. */
async function movedCounts(env, from) {
  const found = await Promise.all(MOVED.map(([table, col, where]) => env.DB
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where} AND ${col} = ?`).bind(from).first()));
  return Object.fromEntries(MOVED.map(([table], i) => [table, found[i].n]).filter(([, n]) => n));
}

/**
 * The merge's numbers, which its dry run shows: `from`'s members (who are new on `into`, and its
 * managers), its rules and the knowledge base's entries.
 */
async function counts(env, from, into) {
  const [members, rules, kb, moved] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n,
        SUM(NOT EXISTS (SELECT 1 FROM team_members o WHERE o.team = ?2 AND o.person = m.person)) AS new,
        SUM(m.role = 'manager') AS managers
      FROM team_members m WHERE m.team = ?1`).bind(from, into).first(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM rules WHERE target IN (\'team\', \'follow\') AND value = ?')
      .bind(from).first(),
    env.DB.prepare('SELECT entries FROM knowledge_bases WHERE kind = \'team\' AND slug = ?').bind(from).first(),
    movedCounts(env, from),
  ]);
  return {
    members: { all: members.n || 0, new: members.new || 0, managers: members.managers || 0 },
    rules: rules.n || 0,
    kb: { entries: kb ? kb.entries || 0 : 0 },
    moved,
  };
}

/**
 * The channels with threads of `from` that `moves` (a plan under the rewritten rules) does not
 * take away from it: `[{ source, tenant, channelId, name, threads }]`. Something else files them
 * under `from`, or the inbox has no row of them; none, for a merge. (A channel the rules file
 * under a third team already, whose threads have not moved yet, moves there with the merge.)
 */
async function leftBehind(env, from, moves) {
  const moving = new Set(moves.filter((m) => m.to.team !== from).map((m) => channelKey(m.channel)));
  const { results } = await env.DB.prepare(`SELECT source, tenant, channel_id, MAX(channel_name) AS name,
      COUNT(*) AS threads FROM threads WHERE team = ? GROUP BY source, tenant, channel_id`)
    .bind(from).all();
  return (results || []).filter((r) => !moving.has(channelKey(r))).map((r) => ({
    source: r.source, tenant: r.tenant, channelId: r.channel_id, name: r.name, threads: r.threads,
  }));
}

/**
 * The statements of the merge, in one batch: see the top of this file. Each holds only while
 * `into` has its row (`HOLDS`): a merge into a team another merge took away meanwhile changes
 * nothing, and `mergeTeams` says so.
 */
const HOLDS = 'EXISTS (SELECT 1 FROM teams WHERE slug = ?2)';
function statements(env, me, from, into) {
  const db = env.DB;
  const by = String(me.email || me.id);
  const at = new Date().toISOString();
  const both = (sql) => db.prepare(sql).bind(from, into);
  return [
    db.prepare(`UPDATE rules SET value = ?2, updated_by = ?3, updated_at = ?4
      WHERE target IN ('team', 'follow') AND value = ?1 AND ${HOLDS}`).bind(from, into, by, at),
    // Its members, managers as managers; everyone where `into` is self-managed.
    both(`INSERT INTO team_members (team, person, role)
      SELECT ?2, m.person, CASE WHEN t.self_managed THEN 'manager' ELSE m.role END
      FROM team_members m JOIN teams t ON t.slug = ?2 WHERE m.team = ?1
      ON CONFLICT (team, person) DO UPDATE SET role = CASE WHEN excluded.role = 'manager'
        THEN 'manager' ELSE team_members.role END`),
    // Its shares by hand, but of the channels it is filed under, which go to `into` (no team
    // shares its own channel); the follow rules' shares are theirs (`syncFollowRules`).
    both(`INSERT OR IGNORE INTO channel_teams (source, channel_id, team, added_by, added_at)
      SELECT s.source, s.channel_id, ?2, s.added_by, s.added_at FROM channel_teams s
      WHERE s.team = ?1 AND s.added_by NOT LIKE 'rule:%' AND ${HOLDS}
        AND NOT EXISTS (SELECT 1 FROM threads h WHERE h.source = s.source
          AND h.channel_id = s.channel_id AND h.team IN (?1, ?2))`),
    ...UNION.map(([table, cols]) => both(`INSERT OR IGNORE INTO ${table} (team, ${cols})
      SELECT ?2, ${cols} FROM ${table} WHERE team = ?1 AND ${HOLDS}`)),
    ...MOVED.map(([table, col, where]) => both(`UPDATE OR IGNORE ${table} SET ${col} = ?2
      WHERE ${where} AND ${col} = ?1 AND ${HOLDS}`)),
    ...GONE.map(([table, col, where]) => both(`DELETE FROM ${table}
      WHERE ${where} AND ${col} = ?1 AND ${HOLDS}`)),
    // The rest of it (its members, shares, follows, its open requests that `into` had too) goes
    // with its row (ON DELETE CASCADE).
    both(`DELETE FROM teams WHERE slug = ?1 AND ${HOLDS}`),
  ];
}

/** Thrown by the merge's write when `into` was gone by then: nothing was changed. */
class Gone extends Error {}

/**
 * POST /api/admin/team-merge `{ from, into, dryRun? }`: the admin team merges team `from` into
 * `into` (see the top of this file). `dryRun` answers with the channels it would re-file
 * (`moves`), what else would move (`members`, `rules`, `moved`: rows by table, `kb`: the entries of
 * `from`'s knowledge base) and what it would leave behind (`left`, refused); applied, with the
 * same and the knowledge base's copy (`kb: { copied, kept }`). `applyRules` is src/admin.js's.
 */
export async function mergeTeams(env, me, body, { applyRules }) {
  const from = clean(body.from);
  const into = clean(body.into);
  if (!from || !into || from === into) {
    return bad('give two different teams, from and into');
  }
  if ([from, into].includes(ADMIN_TEAM) || [from, into].includes(UNASSIGNED)) {
    return bad('the admin team and Unassigned are no team to merge');
  }
  const { results: teams } = await env.DB.prepare('SELECT slug, name FROM teams WHERE slug IN (?, ?)')
    .bind(from, into).all();
  const named = new Map((teams || []).map((t) => [t.slug, t.name]));
  const missing = [from, into].find((s) => !named.has(s));
  if (missing) {
    return json({ error: `there is no team ${missing}` }, 404);
  }
  const next = rewritten(await loadRules(env), from, into);
  // Every channel with threads of `from`, wherever the rules file it: none stays with no team.
  const only = (m) => m.from.some((f) => f.team === from);
  const [moves, numbers] = await Promise.all([plan(env, next), counts(env, from, into)]);
  const left = await leftBehind(env, from, moves);
  const extra = {
    merge: { from, into, names: { [from]: named.get(from), [into]: named.get(into) } },
    ...numbers,
    left,
  };
  if (left.length) {
    return json({
      error: `${left.length} ${left.length === 1 ? 'channel' : 'channels'} of ${named.get(from)} would stay with no team (${left.slice(0, 3).map((c) => c.name || c.channelId).join(', ')}): a rule that names the team from the match ($1) files them, or the inbox has no row of them. Move them first.`,
      ...extra,
    }, 409);
  }
  const res = await applyRules(env, me, {
    next,
    dryRun: body.dryRun,
    extra,
    only,
    write: async () => {
      await env.DB.batch(statements(env, me, from, into));
      if (await env.DB.prepare('SELECT 1 FROM teams WHERE slug = ?').bind(from).first()) {
        throw new Gone(`${named.get(into)} is gone: it was merged or deleted meanwhile`);
      }
      console.log(JSON.stringify({
        route: 'teammerge', merged: true, by: me.id,
      }));
      return {};
    },
  }).catch((e) => {
    if (e instanceof Gone) {
      return json({ error: e.message }, 409);
    }
    throw e;
  });
  if (body.dryRun || !res.ok) {
    return res;
  }
  const done = await res.json();
  const copied = await mergeKnowledge(env, me, from, into, { kind: 'team', also: [SYSTEM_PROMPT] })
    .catch((e) => {
      console.error(JSON.stringify({ route: 'teammerge', kb: 'failed', error: e.message }));
      return { copied: 0, kept: [], error: e.message };
    });
  return json({ ...done, kb: { ...done.kb, ...copied } });
}
