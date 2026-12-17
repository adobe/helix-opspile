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

import { adminHref } from '../address.js';
import { entryOf } from '../drafts.js';
import { notifyRoom } from '../notify.js';
import { announceRequest } from '../requestkeys.js';
import {
  cleanReason, decidersText, GRANT_MS, insertToolRequest, isPersonApprovers, MAX_OPEN,
  openRequestFor, pendingCount, teamLabel,
} from '../toolrequests.js';
import { sidebarAuthor } from './channelrequest.js';
import { userApp } from './githubuser.js';
import {
  approverOf, isPersonal, parsePersonal, personalOffers, personalOwner,
} from './personal.js';
import {
  AGENT_TOOLS, agentTool, onPlatform, platformsOf, toolProblem, toolsFor,
} from './agenttools.js';
import {
  forSource, GLOBAL_SERVERS, globalServer, instancesOf,
} from './globals.js';
import { serversFor } from './mcpclient.js';

/**
 * The agent's side of tool requests (the record is src/toolrequests.js): while it answers a
 * sidebar message, `request_tool` lists what its thread could have and does not, and asks for
 * one of them with a reason. Whoever decides it grants or denies it in the sidebar
 * (`decideTool`, src/agent/stub.js), and the agent hears of it as a sidebar message of theirs
 * (`grantText`, `denyText`), so it goes on in the sidebar.
 *
 * What it lists (`requestableFor`), most relevant first, without a URL, a header or a secret:
 * - the switchable tools (src/agent/agenttools.js) that are off in its channel and work in this
 *   deployment and on its platform, but for the `internal` ones;
 * - the MCP servers of its team and its customer that are off in its channel;
 * - the MCP servers of the other teams whose instructions apply to the thread (src/agent/staff.js:
 *   the teams its channel is shared with, then those that follow what it shows), that are on in
 *   one of their channels: at most MAX_OTHERS;
 * - the global servers (src/agent/globals.js) that are off and have an instance, and those only
 *   the admin team switches (`admins`) where they are on in another channel or team;
 * - the personal servers of the person it talks to (src/agent/personal.js): theirs, and their
 *   GitHub where people can connect one, which only they grant, and which work only while the
 *   agent answers them in the sidebar. Never another person's.
 *
 * It may also ask for what it found elsewhere, by id or name (`askable`): any team's MCP server,
 * or a global one only the admin team switches. Never another customer's server: one customer's
 * is for its own threads only, and asking for one is asking for a server there is none of. What
 * it cannot have at all is said, with who could turn it on and where.
 *
 * Who decides (`approvers`, migration 0146): anyone who may work the thread, for a tool, for a
 * server of the thread's own team or customer and for a global one its team's managers switch
 * (its credentials are opspile's, and another team's switch is for that team's channels only);
 * for another team's server, which carries that team's sealed headers, that team's managers and
 * the admin team, who manage it (src/mcpadmin.js); for a global server only the admin team
 * switches, the admin team; for a personal server, its owner alone (`person:<id>`), in the
 * sidebar alone. A request of a team's managers or the admin team is also a thread of their inbox
 * (src/requestthreads.js, kind `tool`). A grant is the thread's, for every turn of its agent, for
 * GRANT_MS (a personal server's for its owner's sidebar turns only): it turns nothing on in any
 * channel, neither the thread's nor the server's team's.
 */

const HOURS = GRANT_MS / (60 * 60 * 1000);
/** Other teams' servers the list names at most: the rest is asked for by id. */
export const MAX_OTHERS = 6;

/** `[a-z0-9_]`, lower case: a server's name as a script's namespace has it (src/agent/mcp.js). */
const ident = (s) => String(s || '').replace(/[^A-Za-z0-9_]/g, '_').toLowerCase();

/** `a`, `a and b`, `a, b and c`. */
const listed = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/** The page of a team where its MCP servers and tools are switched: Tools and MCP servers. */
const teamPage = (env, slug) => `${String(env.PUBLIC_ORIGIN || '').replace(/\/+$/, '')}${adminHref({ tab: 'teams', sel: slug, section: 'mcp' })}`;

/** The global servers on somewhere: by server, the teams it is on for and its channels. */
async function globalsOn(env) {
  const { results } = await env.DB.prepare(`SELECT server, scope, target FROM mcp_global_switches
    WHERE enabled = 1 ORDER BY server, scope, target`).all();
  const out = new Map();
  for (const r of results || []) {
    const on = out.get(r.server) || { teams: [], channels: 0 };
    if (r.scope === 'team') {
      on.teams.push(r.target);
    } else {
      on.channels += 1;
    }
    out.set(r.server, on);
  }
  return out;
}

/** Where a global server is on, as the list says it: "on for the ops teams a and b". */
function whereOn(on) {
  if (!on) {
    return null;
  }
  const teams = on.teams.length > 3 ? [...on.teams.slice(0, 3), `${on.teams.length - 3} more`] : on.teams;
  const parts = [
    teams.length ? `the ops ${on.teams.length === 1 ? 'team' : 'teams'} ${listed(teams)}` : '',
    on.channels ? `${on.channels} ${on.channels === 1 ? 'channel' : 'channels'}` : '',
  ].filter(Boolean);
  return parts.length ? `on for ${parts.join(' and in ')}` : null;
}

/**
 * The MCP servers of the other teams whose instructions apply to target `t` (src/agent/staff.js,
 * src/agent/repos.js otherTeamKbs: its channel is shared with them, or they follow what it shows),
 * that are on in one of their channels: the shared ones first. Their names and descriptions only.
 */
async function applyingServers(env, t) {
  const { results } = await env.DB.prepare(`SELECT s.id, s.slug, s.name, s.description,
      m.name AS team_name, c.team IS NOT NULL AS shared
    FROM mcp_servers s JOIN teams m ON m.slug = s.slug
    LEFT JOIN channel_teams c ON c.team = s.slug AND c.source = ?1 AND c.channel_id = ?2
    WHERE s.scope = 'team' AND s.slug != ?3
      AND (c.team IS NOT NULL OR s.slug IN (SELECT value FROM json_each(?4)))
      AND (s.enabled = 1 OR EXISTS (SELECT 1 FROM mcp_server_switches w
        WHERE w.server_id = s.id AND w.enabled = 1))
    ORDER BY shared DESC, s.slug, s.name`)
    .bind(t.source || '', String(t.channelId || ''), t.team || '', JSON.stringify(t.follows || []))
    .all();
  return results || [];
}

/** The item of another team's server `s` (`{ id, slug, name, description, team_name }`). */
const otherItem = (s, why = null) => ({
  id: `mcp:${s.id}`,
  kind: 'server',
  name: String(s.id),
  server: s.name,
  title: `MCP server ${s.name}`,
  about: s.description || null,
  whose: `${teamLabel(s.slug, s.team_name)}'s${why ? `, ${why}` : ''}`,
  approvers: s.slug,
  teamName: s.team_name || null,
});

/** The item of global server `g`, decided by `approvers`, on where `on` says. */
const globalItem = (g, on, approvers) => ({
  id: `mcp:global:${g.server}`,
  kind: 'server',
  name: `global:${g.server}`,
  server: g.server,
  title: `MCP server ${g.title}`,
  about: g.description,
  whose: ['opspile\'s global', whereOn(on)].filter(Boolean).join(', '),
  approvers,
});

/** Whether global server `g` has an instance: one without (no token, no app) gives nothing. */
const usable = (env, g) => instancesOf(env, g.server).then((r) => r.instances.length > 0)
  .catch(() => false);

/** The id a server of serversFor has in the thread: a global one's by its key. */
const heldId = (s) => (s.scope === 'global' ? `global:${s.slug}` : String(s.id));

/**
 * What target `t` (the agent's) could be granted, most relevant first: `[{ id, kind, name, title,
 * about, whose?, approvers }]`, `id` being what the agent names it by (`web_search`, `mcp:12`,
 * `mcp:global:github`, `mcp:personal:3`), `approvers` who decides it (null, a team's slug,
 * 'admin', 'person:<id>'). `person` is who the agent talks to in the sidebar: their own servers
 * are listed too, for them to grant.
 */
export async function requestableFor(env, t, { person = null } = {}) {
  if (!t || !t.key || !env.DB) {
    return [];
  }
  const [tools, servers, { results }, others, on] = await Promise.all([
    toolsFor(env, t),
    serversFor(env, t),
    env.DB.prepare(`SELECT id, scope, slug, name, description FROM mcp_servers
      WHERE (scope = 'team' AND slug = ?) OR (scope = 'org' AND slug = ?)
      ORDER BY scope = 'team' DESC, name`).bind(t.team || '', t.org || '').all(),
    applyingServers(env, t),
    globalsOn(env),
  ]);
  const have = new Set(tools);
  const has = new Set(servers.map(heldId));
  const out = AGENT_TOOLS
    .filter((x) => !x.internal && !have.has(x.tool) && !toolProblem(env, x.tool)
      && onPlatform(env, x.tool, t.source))
    .map((x) => ({
      id: x.tool, kind: 'tool', name: x.tool, title: x.title, about: x.description, approvers: null,
    }));
  for (const s of (results || []).filter((r) => !has.has(String(r.id)))) {
    out.push({
      id: `mcp:${s.id}`,
      kind: 'server',
      name: String(s.id),
      server: s.name,
      title: `MCP server ${s.name}`,
      about: s.description || null,
      whose: s.scope === 'team' ? `the ops team ${s.slug}'s` : `the customer ${s.slug}'s`,
      approvers: null,
    });
  }
  // The person's own, next to the thread's: for them to grant, as they asked.
  out.push(...await personalOffers(env, person, {
    has, github: Boolean(await userApp(env).catch(() => null)),
  }));
  for (const s of others.filter((r) => !has.has(String(r.id))).slice(0, MAX_OTHERS)) {
    out.push(otherItem(s, s.shared ? 'which your channel is shared with' : 'which follows what your thread shows'));
  }
  // Those a team's managers switch, then those only the admin team does, where they are on.
  const globals = GLOBAL_SERVERS.filter((g) => forSource(g, t.source, env, t.tenant)
    && !has.has(`global:${g.server}`) && (!g.admins || on.has(g.server)))
    .sort((a, b) => Number(Boolean(a.admins)) - Number(Boolean(b.admins)));
  const working = await Promise.all(globals.map((g) => usable(env, g)));
  globals.forEach((g, i) => {
    if (working[i]) {
      out.push(globalItem(g, on.get(g.server), g.admins ? 'admin' : null));
    }
  });
  return out;
}

/** `requestableFor`'s answer as the agent reads it. */
export function requestableText(list) {
  const any = 'You can also ask for a server you found elsewhere (another team\'s knowledge base, say), by its id or name: mcp:<id>, mcp:<name>, mcp:global:<name>; who decides is said then. A personal server (mcp:personal:…) acts as the colleague it is of: only theirs, the one you talk to, are listed and may be asked for, only they grant it, and it works only while you answer them in the sidebar.';
  if (!list.length) {
    return `There is nothing listed you could ask for here: you have every tool and MCP server that works in this thread and that the teams on it use. ${any}`;
  }
  const lines = list.map((x) => {
    const line = `- ${x.id}: ${x.title}${x.whose ? ` (${x.whose})` : ''}${x.about ? `. ${x.about}` : ''}`;
    return x.approvers
      ? `${line.replace(/[.\s]*$/, '.')} Only ${decidersText(x.approvers, x.teamName)} grant it.` : line;
  });
  return `What you can ask for with request_tool (\`tool\`: the name before the colon). A person on the team grants it to this thread for ${HOURS} hours, or denies it; where a line says who grants it, only they do, and it waits in their inbox too:\n${lines.join('\n')}\n${any}`;
}

/** The answer for what is no tool or server the agent could have here: who could add one. */
function unknownText(env, wanted, t, list) {
  const page = t.team ? ` (${teamPage(env, t.team)}, for your team)` : '';
  const names = list.map((x) => x.id).join(', ');
  return `${wanted || 'That'} is no tool or MCP server of this inbox you could have in this thread. A team's MCP servers are added and switched on by its managers, on the team's page in Teams, under Tools and MCP servers${page}; the admin team does that for every team, sets up the global servers and switches the ones only it may. Tell the person you talk to what you would need it for, so they can ask them.${names ? ` What you can ask for: ${names}.` : ''} Nothing was requested.`;
}

/** The answer for a tool the agent cannot ask for, which it names: why, and who could. */
function toolAnswer(env, x, t, tools) {
  if (tools.includes(x.tool)) {
    return `You have ${x.title} (${x.tool}) already in this thread. Nothing was requested.`;
  }
  if (x.internal) {
    return `${x.title} (${x.tool}) is the admin team's to turn on, for one internal channel, on the team's page in Teams under Tools and MCP servers${t.team ? ` (${teamPage(env, t.team)})` : ''}: it is never granted to a thread. Nothing was requested.`;
  }
  const problem = toolProblem(env, x.tool);
  if (problem) {
    return `${x.title} (${x.tool}) does not work in this deployment: ${problem} The admin team sets that up. Nothing was requested.`;
  }
  const platforms = platformsOf(env, x.tool) || [];
  return `${x.title} (${x.tool}) works on ${listed(platforms)} threads only, and this one is on ${t.source}. Nothing was requested.`;
}

/** The answer for a global server the agent cannot ask for: why, and who could. */
async function globalAnswer(env, g, t, has) {
  if (has.has(`global:${g.server}`)) {
    return { error: `You have the MCP server ${g.title} already in this thread: mcp__${g.server}, from a script. Nothing was requested.` };
  }
  if (!forSource(g, t.source, env, t.tenant)) {
    const where = g.platforms && !g.platforms.includes(t.source)
      ? `works on ${listed(g.platforms)} threads only` : 'works in the first Slack organization\'s threads only';
    return { error: `The MCP server ${g.title} ${where}, and this thread is not one: nobody can give it to you here. Nothing was requested.` };
  }
  let found;
  try {
    found = await instancesOf(env, g.server);
  } catch (e) {
    // Not knowing is no answer: it may well be set up.
    return { error: `Whether the MCP server ${g.title} is set up here could not be checked (${e.message}). Nothing was requested: try again in a while.` };
  }
  const { instances, problem } = found;
  if (!instances.length) {
    return { error: `The MCP server ${g.title} is not set up in this deployment${problem ? ` (${problem})` : ''}: the admin team sets it up, on a team's page in Teams under Tools and MCP servers. Nothing was requested.` };
  }
  return { item: globalItem(g, (await globalsOn(env)).get(g.server), g.admins ? 'admin' : null) };
}

/** The answer for a server of `mcp_servers` (`s`) the agent names: an item, or why not. */
async function serverAnswer(env, s, t, has) {
  if (s.scope === 'org' && s.slug !== t.org) {
    // Another customer's: as if there were none. One customer's never reaches another's thread.
    return null;
  }
  if (has.has(String(s.id))) {
    return { error: `You have the MCP server ${s.name} (mcp:${s.id}) already in this thread. Nothing was requested.` };
  }
  if (s.scope === 'org' || s.slug === t.team) {
    // The thread's own, off in its channel: `requestableFor` lists it.
    return {
      item: {
        id: `mcp:${s.id}`,
        kind: 'server',
        name: String(s.id),
        server: s.name,
        title: `MCP server ${s.name}`,
        about: s.description || null,
        whose: s.scope === 'team' ? `the ops team ${s.slug}'s` : `the customer ${s.slug}'s`,
        approvers: null,
      },
    };
  }
  const team = await env.DB.prepare('SELECT name FROM teams WHERE slug = ?').bind(s.slug).first();
  return { item: otherItem({ ...s, team_name: team ? team.name : null }) };
}

/**
 * The answer for a personal server the agent names (`ref`: `personal:…`, or a namespace of one,
 * `<name>_as_<handle>`) that the list does not hold: none, or not of the person it talks to.
 */
function personalAnswer(ref, list, has, person) {
  const found = list.find((x) => x.id === `mcp:${ref}` || x.server === ref
    || (ref === 'personal:github' && x.id === 'mcp:personal:github'));
  if (found) {
    return { item: found };
  }
  const full = ref === 'personal:github' && person ? `personal:github:${person}` : ref;
  if (has.has(full)) {
    return { error: `You have the personal MCP server ${ref} already in this thread: it works while you answer its owner in the sidebar. Nothing was requested.` };
  }
  if (!person) {
    return { error: 'A personal MCP server is asked for only for the person you talk to in the sidebar, who alone grants it. Nothing was requested.' };
  }
  const github = ref === 'personal:github' || /^github_as_/.test(ref) || /^personal:github:/.test(ref);
  return {
    error: github
      ? 'There is no GitHub of the person you talk to that you could ask for here: the admin team has not set up the GitHub App for people\'s own accounts, or you named someone else\'s. Only the personal servers of the person you talk to are asked for, and only they grant them. Nothing was requested.'
      : `${ref} is no personal MCP server of the person you talk to (switched off, removed, or someone else's): only theirs are asked for, and only they grant them. They add their own in their menu of the inbox, under Thread Agent. Nothing was requested.`,
  };
}

/** What the agent named, without the forms it may come in: `mcp:…`, `mcp__<ns>`, `<name>`. */
function refOf(wanted) {
  const ns = /^mcp__([A-Za-z0-9_]+?)(?:__\w+)?$/.exec(wanted);
  if (ns) {
    return ns[1];
  }
  return wanted.replace(/^mcp:/, '');
}

/**
 * What the agent of target `t` may ask for by `wanted`, as it named it: `{ item }` (of
 * `requestableFor`'s `list`, or found elsewhere in the inbox) or `{ error }`, which says why not,
 * and who could give it, and where. `person`: who it talks to, whose personal servers it may ask
 * for (the list holds them).
 */
export async function askable(env, t, wanted, list, { person = null } = {}) {
  const listedItem = list.find((x) => x.id === wanted);
  if (listedItem) {
    return { item: listedItem };
  }
  const ref = refOf(wanted);
  if (isPersonal(ref) || /_as_\w+$/.test(ref)) {
    const has = new Set((await serversFor(env, t)).map(heldId));
    return personalAnswer(ref, list, has, person);
  }
  const tool = agentTool(ref);
  if (tool) {
    const found = list.find((x) => x.id === tool.tool);
    return found ? { item: found } : { error: toolAnswer(env, tool, t, await toolsFor(env, t)) };
  }
  const has = new Set((await serversFor(env, t)).map(heldId));
  // A global server, by its key (`global:github`, `fluffyjaws`) or an instance's name
  // (`github_<account>`).
  const gkey = ref.replace(/^global:/, '').replace(/^(github)_\w+$/, '$1');
  const g = globalServer(gkey);
  if (g) {
    const found = list.find((x) => x.id === `mcp:global:${g.server}`);
    return found ? { item: found } : globalAnswer(env, g, t, has);
  }
  const { results } = await env.DB.prepare(`SELECT id, scope, slug, name, description
    FROM mcp_servers WHERE scope = 'team' OR (scope = 'org' AND slug = ?) ORDER BY id`)
    .bind(t.org || '').all();
  const rows = results || [];
  const byId = /^\d+$/.test(ref) ? rows.filter((s) => String(s.id) === ref) : [];
  const named = byId.length ? byId : rows.filter((s) => ident(s.name) === ident(ref));
  // Of several of one name: the thread's own, else one the list names.
  const pick = named.length > 1
    ? named.filter((s) => (s.scope === 'org' || s.slug === t.team)
      || list.some((x) => x.id === `mcp:${s.id}`)) : named;
  if (pick.length === 1) {
    const found = list.find((x) => x.id === `mcp:${pick[0].id}`);
    const answer = found ? { item: found } : await serverAnswer(env, pick[0], t, has);
    if (answer) {
      return answer;
    }
  } else if (named.length > 1) {
    const ids = named.map((s) => `mcp:${s.id} (${s.scope === 'team' ? `the ops team ${s.slug}'s` : `the customer ${s.slug}'s`})`);
    return { error: `Several MCP servers are called ${ref}: ${listed(ids)}. Ask for one by its id. Nothing was requested.` };
  }
  return { error: unknownText(env, wanted, t, list) };
}

/** Tells the inboxes of the thread's teams that its sidebar changed, and who decides `request`. */
async function announce(env, thread, request) {
  const entry = await entryOf(env, thread).catch(() => null);
  if (entry) {
    await notifyRoom(env, entry.teams, { type: 'sidebar', thread: entry.key });
  }
  if (request && request.approvers && !isPersonApprovers(request.approvers)) {
    // A thread of their inbox (src/requestthreads.js): the team's room, and the admin team's.
    const teams = request.approvers === 'admin' ? [] : [request.approvers];
    await announceRequest(env, 'tool', request.id, { teams });
  }
}

/** What the agent is told when request `r` of the tool it asks for is open already. */
const askedAlready = (r) => (r.status === 'granted'
  ? `Tool request ${r.id} for ${r.title} is granted already, until ${r.expires_at}: you have it from the next message. Nothing was requested.`
  : `Tool request ${r.id} for ${r.title} waits for a person already, until ${r.deadline}. Nothing was requested: say in your answer that it waits.`);

/**
 * The agent's `request_tool` with a `tool`: stores the request, for the sidebar message it
 * answers, and tells the team's inboxes, and those of who decides it. `ctx` is the tools'
 * context (`env`, `target`, `sidebarMessage`). Resolves to `{ request, item }` or
 * `{ error, request? }`.
 */
export async function requestTool(ctx, args, now = new Date()) {
  const { env } = ctx;
  const t = await ctx.target();
  const sidebar = ctx.sidebarMessage ? await ctx.sidebarMessage() : null;
  if (!t.key || !sidebar) {
    return { error: 'Only while you answer a sidebar message, for the person you talk to there: nothing was requested. Say in your note what you would need, and why.' };
  }
  const wanted = String((args && args.tool) || '').trim();
  // Whose own servers it may ask for: the author of the message it answers, and nobody's else.
  const asker = await sidebarAuthor(env, t.key, sidebar).catch(() => null);
  const person = asker ? asker.id : null;
  const list = await requestableFor(env, t, { person });
  const found = await askable(env, t, wanted, list, { person });
  if (found.error) {
    return { error: found.error };
  }
  const { item } = found;
  const reason = cleanReason(args.reason);
  if (reason.error) {
    return { error: `${reason.error}. Nothing was requested.` };
  }
  const open = await openRequestFor(env, t.key, item, now);
  if (open) {
    return { error: askedAlready(open), request: open };
  }
  if (await pendingCount(env, t.key, now) >= MAX_OPEN) {
    return { error: `${MAX_OPEN} of your tool requests wait for a person already. Nothing was requested.` };
  }
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const request = await insertToolRequest(env, id, t.key, {
    sidebar,
    kind: item.kind,
    name: item.name,
    title: item.title,
    about: item.about,
    reason: reason.reason,
    approvers: item.approvers,
  }, now);
  if (!request) {
    // Another call asked for it as this one did.
    const other = await openRequestFor(env, t.key, item, now);
    return other ? { error: askedAlready(other), request: other }
      : { error: `Another request for ${item.title} was asked at the same time. Nothing was requested.` };
  }
  console.log(JSON.stringify({
    route: 'agent',
    action: 'tool_request',
    id,
    kind: item.kind,
    name: item.name,
    team: t.team,
    ...(item.approvers ? { approvers: item.approvers } : {}),
  }));
  await announce(env, t.key, request);
  return { request, item };
}

/** What the agent is told of request `r` it made, for `item` (`requestTool`'s). */
export function requestedText(r, item = {}) {
  if (isPersonApprovers(r.approvers)) {
    const who = item.personName || 'the person you talk to';
    return `requested (tool request ${r.id}): ${r.title}. Only ${who} may grant it, as it is theirs and acts as them: it shows in the sidebar under your answer, until ${r.deadline}. Once granted it works in this thread only while you answer ${who}'s sidebar messages. Nothing changed yet: say in your answer what you asked for and why, that they grant it under your answer${item.connected === false ? ' (connecting their GitHub account first)' : ''}, and do not wait for it in this turn.`;
  }
  if (!r.approvers) {
    return `requested (tool request ${r.id}): ${r.title}. It shows in the sidebar under your answer, for anyone on the team to grant or deny, until ${r.deadline}. Nothing changed yet: say so in your answer, with what you need it for, and do not wait for it in this turn.`;
  }
  const who = decidersText(r.approvers, item.teamName);
  const page = r.approvers !== 'admin' && item.approvers ? ' They manage it on their team\'s page in Teams, under Tools and MCP servers.' : '';
  return `requested (tool request ${r.id}): ${r.title}${item.whose ? `, ${item.whose}` : ''}. Only ${who} may grant it, as it is theirs: it waits in their inbox and in the sidebar under your answer, until ${r.deadline}.${page} Nothing changed yet: say in your answer what you asked for, that ${who} decide, and why you need it; do not wait for it in this turn.`;
}

/**
 * Who decides tool request `r` of the thread filed under `team` and `org` now: `{ approvers }`,
 * those the request names, or the server's owner where it is not the thread's team (any more):
 * the stricter, so a thread refiled under another team since does not make its server the
 * thread's own; a global server only the admin team switches, the admin team, whatever was
 * stored. `{ never }`, with why, for another customer's server, which no thread here may have.
 */
export async function approversNow(env, r, { team, org }) {
  if (r.kind !== 'server') {
    return { approvers: r.approvers || null };
  }
  if (isPersonal(r.name)) {
    // A personal server's owner alone, whatever was stored: it acts as them.
    const o = await personalOwner(env, r.name);
    return o && o.owner ? { approvers: approverOf(o.owner) }
      : { never: 'that personal MCP server was removed' };
  }
  const g = /^global:(.+)$/.exec(r.name);
  if (g) {
    const def = globalServer(g[1]);
    return { approvers: def && def.admins ? 'admin' : r.approvers || null };
  }
  const s = await env.DB.prepare('SELECT scope, slug FROM mcp_servers WHERE id = ?')
    .bind(Number(r.name)).first();
  if (s && s.scope === 'org' && s.slug !== org) {
    return { never: 'it is another customer\'s MCP server, for that customer\'s threads only' };
  }
  if (s && s.scope === 'team' && s.slug !== team) {
    return { approvers: s.slug };
  }
  return { approvers: r.approvers || null };
}

/**
 * What the person who granted request `r` says to the agent in the sidebar, as a sidebar
 * message of theirs (src/agent/stub.js `decideTool`); also what the sidebar shows them say.
 */
export const grantText = (r) => (parsePersonal(r.name)
  ? `Granted: you have **${r.title}** in this thread for the next ${HOURS} hours (tool request ${r.id}). It is mine and acts as me: use it only while you answer my sidebar messages, for what I ask; opspile refuses it in any other turn. Go on with what you needed it for.`
  : `Granted: you have **${r.title}** in this thread for the next ${HOURS} hours (tool request ${r.id}), in every turn, not only in the sidebar.${r.kind === 'tool' && r.name === 'post_message' ? ' Since I granted it, you may also post and react right here, while you answer my sidebar messages, what I ask you to.' : ''} Go on with what you needed it for.`);

/** What the person who denied request `r` says to the agent in the sidebar. */
export const denyText = (r) => `Denied: you do not get **${r.title}** (tool request ${r.id}). Go on without it.`;
