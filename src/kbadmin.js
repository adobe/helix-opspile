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
  agentChannels, agentStates, setAgent, setAgents, setTeamDefault, teamDefault, unsetAgents,
} from './agent/enabled.js';
import { isAgentTool } from './agent/agenttools.js';
import { isCanonicalPath, pathOwner, writeKnowledge } from './agent/kbwrite.js';
import {
  isEntry, scalar, splitFrontmatter, SYSTEM_PROMPT,
} from './agent/okf.js';
import {
  commitLog, countFiles, listFiles, readBlobs, readText,
} from './agent/repos.js';
import { json } from './http.js';
import { channelOwner, mcpAdmin } from './mcpadmin.js';
import {
  access, mayEdit, mayRead, mayWrite,
} from './kbaccess.js';
import { isAdmin, managesTeam } from './roles.js';
import { portalCall } from './portalsource.js';
import { toolAdmin } from './tooladmin.js';
import { extractionAdmin } from './extractadmin.js';
import { decideKbChatBash, kbChatView, talkInKbChat } from './agent/stub.js';
import { repoName } from './kb.js';
import { parseStack, STACK_PATH, stackView } from './stack.js';
import { resolveTech, techMoves } from './catalog.js';

/**
 * The agents' API (their sections of the Teams and Customers pages, ui/agent.js). The admin
 * team and team managers list the knowledge bases, list and read their files, and change them
 * as the signed-in person (team managers: those of their teams and of the customers their
 * teams own); the members of a team read its knowledge base and those of the customers it
 * owns, and see their agents, without changing them (src/kbaccess.js). Writes go through the
 * same path as the agents' (OKF checks, indexes and log by code, retry on a concurrent push),
 * are committed with the person as author and stamped `human:<email>`, and may also change
 * `systemprompt.md`, which agents cannot.
 */

const MAX_MESSAGE = 200;
/**
 * The entries (files and folders) the editor lists: more than an agent's listing, so that a
 * large knowledge base shows whole in its tree (ui/agent.js), which folds what is not open.
 */
const MAX_EDITOR_LIST = 2000;

async function knownRepo(env, repo) {
  if (!repo) {
    return null;
  }
  return env.DB.prepare('SELECT repo, kind, slug FROM knowledge_bases WHERE repo = ?')
    .bind(String(repo)).first();
}

/**
 * The team and the customer of each channel in `ids` (its kind-`channel` threads), as rows
 * `{ channel_id, team, org }`; a channel being re-filed has two for a while.
 */
async function homesOf(env, ids) {
  const list = [...new Set(ids)];
  const out = [];
  for (let i = 0; i < list.length; i += 90) {
    const part = list.slice(i, i + 90);
    // eslint-disable-next-line no-await-in-loop
    const { results } = await env.DB.prepare(`SELECT DISTINCT channel_id, team, org FROM threads
      WHERE channel_id IN (${part.map(() => '?').join(', ')}) AND kind = 'channel'`).bind(...part).all();
    out.push(...(results || []));
  }
  return out;
}

/** Counts `value`s once per key: `{ add(key, value), size(key) }`. */
function tally() {
  const sets = new Map();
  return {
    add(key, value) {
      if (!sets.has(key)) {
        sets.set(key, new Set());
      }
      sets.get(key).add(value);
    },
    size: (key) => (sets.has(key) ? sets.get(key).size : 0),
  };
}

/**
 * How many channels with an agent each knowledge base learns from, by `<kind>:<slug>`: those
 * switched on, those of AGENT_CHANNELS and those of the teams with agents by default that
 * nobody switched off. Only the teams with agents by default are read by team.
 */
async function agentCounts(env) {
  const [{ results: set }, { results: teams }] = await Promise.all([
    env.DB.prepare('SELECT channel_id, enabled FROM agent_channels').all(),
    env.DB.prepare('SELECT team FROM agent_teams WHERE enabled = 1').all(),
  ]);
  const explicit = new Map((set || []).map((r) => [r.channel_id, r.enabled === 1]));
  const deployment = agentChannels(env);
  const teamsOn = (teams || []).map((r) => r.team);
  const switchedOn = [...explicit].filter(([, on]) => on).map(([id]) => id);
  const rows = await homesOf(env, [...deployment, ...switchedOn]);
  for (let i = 0; i < teamsOn.length; i += 90) {
    const part = teamsOn.slice(i, i + 90);
    // eslint-disable-next-line no-await-in-loop
    const { results } = await env.DB.prepare(`SELECT DISTINCT channel_id, team, org FROM threads
      WHERE team IN (${part.map(() => '?').join(', ')}) AND kind = 'channel'`).bind(...part).all();
    rows.push(...(results || []));
  }
  const on = new Set(teamsOn);
  const counts = tally();
  for (const r of rows) {
    const enabled = explicit.has(r.channel_id) ? explicit.get(r.channel_id)
      : deployment.has(r.channel_id) || on.has(r.team);
    if (enabled) {
      counts.add(`team:${r.team}`, r.channel_id);
      counts.add(`org:${r.org}`, r.channel_id);
    }
  }
  return counts;
}

/**
 * How many tools and MCP servers the agents of each knowledge base's threads have turned on,
 * by `<kind>:<slug>`, as the editor's "Tools and MCP servers" counts them: the switchable
 * tools and the global servers on for the team or in any of its channels, and its own servers
 * on for it or in any of its channels. A switch of a tool that is none any more (`ask_bots`, whose
 * rows migration 0130 wrote for every team) counts for nothing, as the editor shows none.
 */
async function toolCounts(env) {
  const [{ results: servers }, { results: switches }] = await Promise.all([
    // On for the server, or in one of its channels.
    env.DB.prepare(`SELECT scope, slug, id FROM mcp_servers WHERE enabled = 1
      OR id IN (SELECT server_id FROM mcp_server_switches WHERE enabled = 1)`).all(),
    env.DB.prepare(`SELECT 'tool:' || tool AS name, scope, target FROM agent_tool_switches WHERE enabled = 1
      UNION ALL SELECT 'mcp:' || server, scope, target FROM mcp_global_switches WHERE enabled = 1`).all(),
  ]);
  const counts = tally();
  for (const r of servers || []) {
    counts.add(`${r.scope}:${r.slug}`, `server:${r.id}`);
  }
  const byChannel = new Map();
  const known = (r) => !r.name.startsWith('tool:') || isAgentTool(r.name.slice('tool:'.length));
  for (const r of (switches || []).filter(known)) {
    if (r.scope === 'team') {
      counts.add(`team:${r.target}`, r.name);
    } else {
      byChannel.set(r.target, [...(byChannel.get(r.target) || []), r.name]);
    }
  }
  for (const r of await homesOf(env, [...byChannel.keys()])) {
    for (const name of byChannel.get(r.channel_id)) {
      counts.add(`team:${r.team}`, name);
      counts.add(`org:${r.org}`, name);
    }
  }
  return counts;
}

/**
 * GET /api/kb: every knowledge base `me` may read, teams first, with the team's or customer's
 * name (a customer's display name, else its slug), its entries (null until counted), how many
 * channels with agents and tools it has, whether `me` may change it (`may`: its agents, tools,
 * servers and instructions) and whether they may write its files (`write`).
 */
async function listBases(env, me) {
  const [agents, tools, may, { results }] = await Promise.all([
    agentCounts(env),
    toolCounts(env),
    access(env, me),
    env.DB.prepare(`SELECT k.repo, k.kind, k.slug, k.created_at, k.entries,
        t.name AS team_name, o.name AS org_name
      FROM knowledge_bases k LEFT JOIN teams t ON k.kind = 'team' AND t.slug = k.slug
      LEFT JOIN orgs o ON k.kind = 'org' AND o.slug = k.slug
      -- A merged customer's is the one it was merged into now (src/orgmerge.js). An end user's
      -- (kind person, src/individual.js) is no team's or customer's page.
      WHERE k.kind IN ('team', 'org') AND NOT (k.kind = 'org' AND k.slug IN (SELECT slug FROM org_merges))
      ORDER BY CASE k.kind WHEN 'team' THEN 0 ELSE 1 END, k.slug`).all(),
  ]);
  return json({
    systemPrompt: SYSTEM_PROMPT,
    bases: (results || []).filter((r) => may.edit(r) || may.read(r)).map((r) => ({
      repo: r.repo,
      kind: r.kind,
      slug: r.slug,
      name: r.team_name || r.org_name || r.slug,
      created_at: r.created_at,
      entries: r.entries ?? null,
      agents: agents.size(`${r.kind}:${r.slug}`),
      tools: tools.size(`${r.kind}:${r.slug}`),
      may: may.edit(r),
      // Its files (but systemprompt.md): everyone on the team (src/kbaccess.js `mayWrite`).
      write: may.write(r),
    })),
  });
}

/** Records how many entries a knowledge base has, when it changed. */
async function recordEntries(env, repo, n) {
  await env.DB.prepare(`UPDATE knowledge_bases SET entries = ?1
    WHERE repo = ?2 AND (entries IS NULL OR entries != ?1)`).bind(n, repo).run();
}

/**
 * Cron: counts the entries of knowledge bases not counted yet (`knowledge_bases.entries` is
 * NULL), `limit` at a time; writes keep the count after that (src/agent/kbwrite.js).
 */
export async function countEntries(env, { limit = 60, parallel = 6 } = {}) {
  if (!env.ARTIFACTS) {
    return { counted: 0 };
  }
  const { results } = await env.DB.prepare(`SELECT repo FROM knowledge_bases
    WHERE entries IS NULL ORDER BY RANDOM() LIMIT ?`).bind(limit).all();
  const repos = (results || []).map((r) => r.repo);
  const count = async (repo) => {
    try {
      // The whole tree, not a listing: one is capped, and a short count would stay.
      await recordEntries(env, repo, (await countFiles(env, repo, isEntry)).count);
      return true;
    } catch (e) {
      console.error(JSON.stringify({
        route: 'cron', kb: 'count', repo, error: e.message,
      }));
      return false;
    }
  };
  const done = [];
  for (let i = 0; i < repos.length; i += parallel) {
    // eslint-disable-next-line no-await-in-loop
    done.push(...await Promise.all(repos.slice(i, i + parallel).map(count)));
  }
  const counted = done.filter(Boolean).length;
  return { counted, failed: repos.length - counted };
}

/** GET /api/kb/files?repo=: every file, and whether `systemprompt.md` exists. */
async function files(env, repo) {
  const res = await listFiles(env, repo, '', { recursive: true, limit: MAX_EDITOR_LIST });
  if (res.error) {
    return json({ error: res.error }, 404);
  }
  const list = (res.entries || []).filter((e) => e.type !== 'tree')
    .map((e) => ({ path: e.path, hash: e.hash }));
  if (!res.truncated) {
    await recordEntries(env, repo, list.filter((f) => isEntry(f.path)).length);
  }
  return json({
    repo,
    commit: res.commit || null,
    truncated: Boolean(res.truncated),
    files: list,
    hasSystemPrompt: list.some((f) => f.path === SYSTEM_PROMPT),
  });
}

const MAX_BLOBS = 50;
const BLOB_HASH = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * GET /api/kb/blobs?repo=&hashes=: files of the listing (`/api/kb/files`) by their hash, at most
 * MAX_BLOBS at once, `{ blobs: { [hash]: text } }`. A blob never changes, so the browser keeps
 * them; the editor fetches the files this way before they are opened.
 */
async function blobs(env, repo, param) {
  const hashes = [...new Set(String(param || '').split(',').filter((h) => BLOB_HASH.test(h)))];
  if (!hashes.length || hashes.length > MAX_BLOBS) {
    return json({ error: `between 1 and ${MAX_BLOBS} blob hashes` }, 400);
  }
  const res = json({ repo, blobs: await readBlobs(env, repo, hashes) });
  res.headers.set('cache-control', 'private, max-age=86400');
  return res;
}

/** PUT or DELETE /api/kb/file `{ repo, path, content?, base?, message? }`. */
async function change(env, me, body, remove) {
  const path = String(body.path || '').replace(/^\/+/, '');
  const message = String(body.message || '').split('\n')[0].trim().slice(0, MAX_MESSAGE)
    || `${remove ? 'Delete' : 'Update'} ${path}`;
  const base = typeof body.base === 'string' && body.base ? body.base : null;
  if (!remove && typeof body.content !== 'string') {
    return json({ error: 'content is required' }, 400);
  }
  // A new file (no `base`) must not exist yet, so nobody's file is overwritten unseen.
  const changes = [remove ? { path, delete: true, base }
    : {
      path, content: body.content, base, create: !base,
    }];
  const res = await writeKnowledge(env, body.repo, changes, {
    monitorActor: { me },
    message: `${message}\n\nOpspile-Editor: ${me.name || me.email}`,
    by: `human:${me.email}`,
    author: { name: me.name || me.email, email: me.email },
    logEntry: `**${remove ? 'Deletion' : 'Update'}**: ${message} (${me.name || me.email})`,
    staff: true,
  });
  if (res.error) {
    return json({ error: res.error }, res.status || 400);
  }
  if (res.conflict) {
    const current = await readText(env, body.repo, path, { full: true })
      .catch(() => ({ error: 'unreadable' }));
    return json({ error: res.conflict, current: current.error ? null : current }, 409);
  }
  if (res.unchanged) {
    return json({ ok: true, unchanged: true });
  }
  const now = remove ? null
    : await readText(env, body.repo, path, { full: true }).catch(() => null);
  const saved = now && !now.error ? now : null;
  // A stack drawing's Tech set from the catalog (src/stacktech.js): what was saved is not what
  // was typed, so the editor is told, with the saved text.
  const filled = res.filled?.length
    ? { filled: res.filled, content: saved ? saved.text : null } : {};
  return json({
    ok: true, commit: res.commit, hash: saved ? saved.hash : null, ...filled,
  });
}

// ---- thread agents ----------------------------------------------------------------------

/** Whether this deployment runs agents at all; a channel's switch counts only then. */
const agentsConfigured = (env) => Boolean(env.AGENTS && env.AGENT_MODEL);

/**
 * The portal apps of `rows`' portal channels (src/portal/integration-auto.js `listChannels`):
 * `{ of, apps, warning }`, `of` each channel's `{ app, orgName }` by its ID, `apps` each app
 * once (`host`, `product`; `may`, whether `me` opens it on the Portal page: the admin team and
 * the managers of the team it is delegated to; `delegated`, whether it is delegated to `team`,
 * the knowledge base's). A standalone portal's channels are of no app. When the portal does not
 * answer, nothing is grouped, `failed` is set and `warning` says so.
 */
async function portalApps(env, me, rows, team) {
  const none = { of: new Map(), apps: [], warning: null };
  if (!rows.some((r) => r.source === 'portal')) {
    return none;
  }
  const res = await portalCall(env, 'accessChannels', { every: true });
  if (!res.ok) {
    // The portal's own error stays in the log: members may read this page.
    console.error(JSON.stringify({
      route: 'kb', kb: 'portal-apps', error: res.error || 'no answer',
    }));
    return { ...none, failed: true, warning: 'Portal channels are not grouped by app: the portal did not answer.' };
  }
  const ids = new Set(rows.filter((r) => r.source === 'portal').map((r) => r.channel_id));
  const listed = res.channels || [];
  const of = new Map();
  const apps = new Map();
  for (const c of listed) {
    if (ids.has(c.channel)) {
      // The organization by the name its members are told (the admin team's, else its identity
      // provider's), as the inbox names the channel's group.
      of.set(c.channel, { app: c.host, orgName: c.shownName || null });
      apps.set(c.host, {
        host: c.host,
        product: c.product || null,
        may: c.hostTeam ? managesTeam(me, c.hostTeam) : isAdmin(me),
        delegated: Boolean(team && c.hostTeam === team),
      });
    }
  }
  // The portal lists at most 500 channels (`listChannels`): any of these past them stay
  // ungrouped. A row missing from a full list may be one (or a standalone portal's, in no list).
  const warning = listed.length >= 500 && [...ids].some((id) => !of.has(id))
    ? 'Some portal channels may not be grouped by app: the portal listed only its first 500.' : null;
  return { of, apps: [...apps.values()], warning };
}

/**
 * The channels whose threads knowledge base `base` learns from (a team's: the team's channels; a
 * customer's: theirs, in every team), newest first, each once: a channel being re-filed has
 * threads in two places for a while, and its latest place counts. Ignored channels are left out.
 * A channel with conversations and alerts (an alert bot's threads, src/alertbots.js, in a channel
 * the rules make a conversation) is a conversation channel, whichever posted last.
 */
async function channelRows(env, base) {
  const column = base.kind === 'team' ? 'team' : 'org';
  const { results } = await env.DB.prepare(`SELECT t.source, t.channel_id, t.team, t.org,
      CASE WHEN MAX(t.kind = 'channel') = 1 THEN 'channel' ELSE MAX(t.kind) END AS kind,
      MAX(t.channel_name) AS channel_name, c.name, c.group_name, COUNT(*) AS threads,
      MAX(COALESCE(t.last_at, t.any_at)) AS latest, tm.name AS team_name
    FROM threads t
      LEFT JOIN channels c ON c.source = t.source AND c.tenant = t.tenant
        AND c.channel_id = t.channel_id
      LEFT JOIN teams tm ON tm.slug = t.team
    WHERE t.${column} = ? AND t.kind != 'ignore'
    GROUP BY t.source, t.tenant, t.channel_id, t.team, t.org
    ORDER BY latest DESC`).bind(base.slug).all();
  const seen = new Set();
  return (results || []).filter((r) => !seen.has(r.channel_id) && seen.add(r.channel_id));
}

/**
 * GET /api/kb/channels?repo=: the channels whose threads this knowledge base learns from
 * (`channelRows`), each with its agent's state and whether `me` may switch it (the admin team,
 * and managers of the team that owns the channel). Alert channels have no agents.
 */
async function channels(env, me, base) {
  const rows = await channelRows(env, base);
  const [states, byDefault, portal] = await Promise.all([
    agentStates(env, rows.map((r) => r.channel_id), {
      // Alert channels have no agents: their team's default does not turn them on.
      teams: new Map(rows.filter((r) => r.kind === 'channel').map((r) => [r.channel_id, r.team])),
    }),
    base.kind === 'team' ? teamDefault(env, base.slug) : null,
    portalApps(env, me, rows, base.kind === 'team' ? base.slug : null),
  ]);
  return json({
    repo: base.repo,
    configured: agentsConfigured(env),
    // A team's knowledge base: whether the channels nobody switched have agents.
    teamDefault: base.kind === 'team' ? { ...byDefault, may: managesTeam(me, base.slug) } : null,
    // The portal apps whose organizations' channels are below (each channel's `app`).
    apps: portal.apps,
    ...(portal.warning ? { warning: portal.warning } : {}),
    channels: rows.map((r) => ({
      ...(portal.of.get(r.channel_id) || {}),
      source: r.source,
      channelId: r.channel_id,
      name: r.name || r.channel_name || null,
      groupName: r.group_name || null,
      team: r.team,
      teamName: r.team_name || r.team,
      org: r.org,
      kind: r.kind,
      threads: r.threads,
      latest: r.latest,
      agent: states.get(r.channel_id),
      may: r.kind === 'channel' && managesTeam(me, r.team),
    })),
  });
}

/**
 * PUT /api/kb/agent `{ channel, enabled }`: turns a channel's thread agent on or off. For the
 * admin team, and managers of the team that owns the channel (the team of its latest
 * thread). Running agents notice at their next message, or their wrap-up a day later.
 * `{ team, enabled }` sets the team's default instead: whether its channels that nobody
 * switched have agents (for the admin team and the team's managers).
 */
async function switchAgent(env, me, body) {
  const channel = String(body.channel || '');
  const team = String(body.team || '');
  if (typeof body.enabled !== 'boolean' || !(channel || team)) {
    return json({ error: 'give a channel or a team, and enabled: true or false' }, 400);
  }
  if (team) {
    const known = await env.DB.prepare('SELECT 1 FROM teams WHERE slug = ?').bind(team).first();
    if (!known || !managesTeam(me, team)) {
      return json({ error: 'no such team' }, 404);
    }
    const teamDefaults = await setTeamDefault(env, team, body.enabled, me.name || me.email);
    console.log(JSON.stringify({
      route: 'kb', action: 'agent', team, enabled: teamDefaults.enabled,
    }));
    return json({ ok: true, team, teamDefault: { ...teamDefaults, may: true } });
  }
  const owner = await channelOwner(env, channel);
  if (!owner || owner.kind === 'ignore' || !(isAdmin(me) || managesTeam(me, owner.team))) {
    return json({ error: 'no such channel' }, 404);
  }
  if (body.enabled && owner.kind !== 'channel') {
    return json({ error: 'alert channels have no thread agents' }, 400);
  }
  const agent = await setAgent(env, channel, body.enabled, me.name || me.email);
  console.log(JSON.stringify({
    route: 'kb', action: 'agent', channel, enabled: agent.enabled, team: owner.team,
  }));
  return json({ ok: true, channel, agent });
}

/**
 * PUT /api/kb/agent `{ repo, app, enabled }`: switches the thread agents of portal app `app`'s
 * channels (by its host ID) in knowledge base `repo` on or off, all at once, as their switches
 * would one by one. A channel already so is left alone, so one that follows its team's default
 * keeps following it. `{ repo, app, reset: true }` forgets who switched them instead: they all
 * follow their team's default again. Only the channels `me` may switch change (the admin team's;
 * the managers of a channel's team); the others are counted in `skipped`, never named. Alert
 * channels are no app's here, as they have no agents.
 */
async function switchApp(env, me, body) {
  const app = String(body.app || '');
  const reset = body.reset === true;
  if (!app || (reset ? body.enabled !== undefined : typeof body.enabled !== 'boolean')) {
    return json({ error: 'give an app, and enabled: true or false, or reset: true' }, 400);
  }
  const base = await knownRepo(env, String(body.repo || ''));
  if (!base || !await mayRead(env, me, base)) {
    return json({ error: 'no such knowledge base' }, 404);
  }
  const rows = (await channelRows(env, base))
    .filter((r) => r.source === 'portal' && r.kind === 'channel');
  const portal = await portalApps(env, me, rows, null);
  if (portal.failed) {
    return json({ error: 'The portal did not answer, so its app\'s channels are unknown. Try again.' }, 502);
  }
  const of = rows.filter((r) => portal.of.get(r.channel_id)?.app === app);
  if (!of.length) {
    return json({ error: 'no such app' }, 404);
  }
  const mine = of.filter((r) => managesTeam(me, r.team));
  if (!mine.length) {
    return json({ error: 'Only the admin team and the managers of these channels\' teams can switch them.' }, 403);
  }
  const states = await agentStates(env, mine.map((r) => r.channel_id), {
    teams: new Map(mine.map((r) => [r.channel_id, r.team])),
  });
  const todo = mine.map((r) => r.channel_id).filter((id) => (reset ? states.get(id).set
    : states.get(id).enabled !== body.enabled));
  if (reset) {
    await unsetAgents(env, todo);
  } else {
    await setAgents(env, todo, body.enabled, me.name || me.email);
  }
  const counts = {
    changed: todo.length, unchanged: mine.length - todo.length, skipped: of.length - mine.length,
  };
  console.log(JSON.stringify({
    route: 'kb', action: 'agent', repo: base.repo, app, ...(reset ? { reset } : { enabled: body.enabled }), ...counts,
  }));
  return json({ ok: true, app, ...counts });
}

/**
 * GET /api/kb/stack?org=: the customer's stack drawing (`stack.md` of its knowledge base,
 * src/stack.js) as the inbox draws it, `{ org, repo, path, hash, drawing, by, at, may }`;
 * `drawing` is null while it has none, `error` says why one cannot be drawn. For whoever may
 * read the knowledge base; anyone else, or a customer without one, gets a 404. `?team=` is a
 * team's, where someone drew one in its knowledge base (its overview shows it, ui/admin.js).
 */
async function stack(env, me, org, kind = 'org') {
  const repo = repoName(kind, String(org || ''));
  const base = repo && await knownRepo(env, repo);
  if (!base || !await mayRead(env, me, base)) {
    return json({ error: 'no such knowledge base' }, 404);
  }
  const out = {
    [kind === 'team' ? 'team' : 'org']: base.slug, repo, path: STACK_PATH, may: await mayEdit(env, me, base),
  };
  const file = env.ARTIFACTS ? await readText(env, repo, STACK_PATH, { full: true })
    .catch(() => ({ error: 'unreadable' })) : { error: 'knowledge bases are not configured' };
  if (file.error) {
    return json({ ...out, drawing: null });
  }
  const parsed = parseStack(file.text);
  if (!parsed.error) {
    // A part named by an id from before the catalog is the technology that id moved to.
    const moves = await techMoves(env);
    parsed.parts = parsed.parts.map((x) => ({ ...x, tech: resolveTech(x.tech, moves) }));
  }
  // `generated: { by: …, at: … }`, stamped by every write (src/agent/okf.js stampGenerated).
  const fm = splitFrontmatter(file.text);
  const stamp = /\{\s*by:\s*([^,}]+),\s*at:\s*([^}\s]+)\s*\}/.exec((fm && scalar(fm.yaml, 'generated')) || '');
  return json({
    ...out,
    hash: file.hash,
    by: stamp ? stamp[1].trim() : null,
    at: stamp ? stamp[2].trim() : null,
    ...(parsed.error ? { drawing: null, error: parsed.error } : { drawing: stackView(parsed) }),
  });
}

/** Routes `/api/kb*` (see src/kbaccess.js). Returns null for other paths. */
export async function kbAdmin(request, env, url, me) {
  if (url.pathname === '/api/kb' && request.method === 'GET') {
    return listBases(env, me);
  }
  if (url.pathname === '/api/kb/agent' && request.method === 'PUT') {
    const body = await request.json().catch(() => ({}));
    return body.app ? switchApp(env, me, body) : switchAgent(env, me, body);
  }
  // The agents' MCP servers of a knowledge base's team or customer (src/mcpadmin.js).
  const servers = await mcpAdmin(request, env, url, me);
  if (servers) {
    return servers;
  }
  // The agents' tools that are off until switched on (src/tooladmin.js).
  const tools = await toolAdmin(request, env, url, me);
  if (tools) {
    return tools;
  }
  // A team's extraction rules and tech stack (src/extractadmin.js).
  const extraction = await extractionAdmin(request, env, url, me);
  if (extraction) {
    return extraction;
  }
  if (url.pathname === '/api/kb/stack' && request.method === 'GET') {
    const team = url.searchParams.get('team');
    return team ? stack(env, me, team, 'team') : stack(env, me, url.searchParams.get('org'));
  }
  // The knowledge base's sidebar: whoever looks at it talks to its knowledge-base agent, which
  // changes it only for who may write it (src/kbchat.js).
  if ((url.pathname === '/api/kb/chat' && ['GET', 'POST'].includes(request.method))
    || (url.pathname === '/api/kb/chat/bash' && request.method === 'POST')) {
    const body = request.method === 'GET' ? {} : await request.json().catch(() => ({}));
    const repo = request.method === 'GET' ? url.searchParams.get('repo') : body.repo;
    const base = await knownRepo(env, repo);
    if (!base || !await mayRead(env, me, base)) {
      return json({ error: 'no such knowledge base' }, 404);
    }
    const write = await mayWrite(env, me, base);
    if (url.pathname === '/api/kb/chat/bash') {
      return write ? decideKbChatBash(env, me, base, body) : json({
        error: 'only the people on its team run commands on its agent\'s computer',
      }, 403);
    }
    if (request.method === 'GET') {
      return kbChatView(env, me, base, { chat: url.searchParams.get('chat'), write });
    }
    return talkInKbChat(env, me, base, body, { write });
  }
  if (url.pathname === '/api/kb/channels' && request.method === 'GET') {
    const base = await knownRepo(env, url.searchParams.get('repo'));
    return base && await mayRead(env, me, base) ? channels(env, me, base)
      : json({ error: 'no such knowledge base' }, 404);
  }
  if (!url.pathname.startsWith('/api/kb/')) {
    return null;
  }
  if (!env.ARTIFACTS) {
    return json({ error: 'knowledge bases are not configured' }, 503);
  }
  const body = request.method === 'GET' ? {} : await request.json().catch(() => ({}));
  const repo = request.method === 'GET' ? url.searchParams.get('repo') : body.repo;
  const base = await knownRepo(env, repo);
  if (!base || !await mayRead(env, me, base)) {
    return json({ error: 'no such knowledge base' }, 404);
  }
  // Its files are everyone's on the team (src/kbaccess.js `mayWrite`), but its instructions and
  // areas (`pathOwner`); a path is taken only as it is, so `./systemprompt.md` is not another file.
  const path = String(body.path || '').replace(/^\/+/, '');
  if (url.pathname === '/api/kb/file' && request.method !== 'GET' && !isCanonicalPath(path)) {
    return json({ error: 'give the file\'s path as it is, without ./, ../ or //' }, 400);
  }
  const content = url.pathname === '/api/kb/file' && pathOwner(path) === 'member';
  if (request.method !== 'GET' && !await (content ? mayWrite : mayEdit)(env, me, base)) {
    return json({
      error: content ? 'the people on its team change it'
        : 'the admin team and the managers of the teams it belongs to change it',
    }, 403);
  }
  if (url.pathname === '/api/kb/files' && request.method === 'GET') {
    return files(env, repo);
  }
  if (url.pathname === '/api/kb/blobs' && request.method === 'GET') {
    return blobs(env, repo, url.searchParams.get('hashes'));
  }
  if (url.pathname === '/api/kb/log' && request.method === 'GET') {
    return json({ repo, ...await commitLog(env, repo, 30) });
  }
  if (url.pathname === '/api/kb/file') {
    if (request.method === 'GET') {
      const res = await readText(env, repo, url.searchParams.get('path'), { full: true });
      return res.error ? json({ error: res.error }, 404) : json(res);
    }
    if (request.method === 'PUT' || request.method === 'DELETE') {
      return change(env, me, { ...body, repo }, request.method === 'DELETE');
    }
  }
  return json({ error: 'not found' }, 404);
}
