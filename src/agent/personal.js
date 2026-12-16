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

import { NAME } from '../personsql.js';
import { GITHUB_TOOLSETS } from './globals.js';
import {
  GITHUB_USER_MCP_URL, githubUserConnected, grantRow, NOT_CONNECTED as GITHUB_NOT_CONNECTED,
  userAuthProvider,
} from './githubuser.js';
import { NOT_CONNECTED, NotConnectedError, oauthAuthProvider } from './mcpoauth.js';
import { unseal } from '../post.js';

/**
 * Personal MCP servers: a person's own, which act as them. Two kinds:
 *
 * - **Their servers** (`person_mcp_servers`, migration 0167, maintained in their menu of the inbox,
 *   src/personaladmin.js): any MCP server, with request headers or an OAuth sign-in of theirs.
 *   Id `personal:<row id>`.
 * - **Their GitHub**: GitHub's MCP server, read and write, as their own GitHub account connected
 *   through the write GitHub App (src/agent/githubuser.js). Id `personal:github:<person id>`.
 *
 * Neither is ever on in a channel. A thread's agent gets one only by a grant of its owner: it asks
 * with request_tool while it answers their sidebar message (src/agent/toolrequest.js), and only
 * they grant it (`approvers` 'person:<id>', src/toolrequests.js), to that thread for a day. Even
 * then it is called only while the agent answers its owner's sidebar message: `AgentMcp.call`
 * (src/agent/mcp.js) asks who wrote the message the turn answers (the turn's input, read as the
 * script calls) and refuses the call in any other turn, a turn on the thread's messages, another
 * colleague's sidebar message or a message steered in, so that what customers or colleagues
 * write never makes it act as the owner. docs/models/PersonalServer.tla.
 *
 * A server of theirs is told the thread, in the Referer, as a team's is (src/agent/referer.js);
 * their GitHub is not, as the global one is not.
 */

export const PERSONAL = 'personal:';
export const APPROVER = 'person:';
const GITHUB_PREFIX = `${PERSONAL}github:`;

/** The id (and a tool request's name) of a person's server row. */
export const personalId = (row) => `${PERSONAL}${row}`;
/** The id of person `person`'s GitHub. */
export const githubId = (person) => `${GITHUB_PREFIX}${person}`;
/** Who decides the request of a personal server of person `person`: they alone. */
export const approverOf = (person) => `${APPROVER}${Number(person)}`;
/** Whether `id` is a personal server's (a catalog id, a tool request's name). */
export const isPersonal = (id) => String(id || '').startsWith(PERSONAL);
/** The person of approvers `a` ('person:<id>'), or null for any other. */
export function approverPerson(a) {
  const m = /^person:(\d+)$/.exec(String(a || ''));
  return m ? Number(m[1]) : null;
}

/** What a personal id is: `{ row }`, `{ github: person }`, or null. */
export function parsePersonal(id) {
  const s = String(id || '');
  let m = /^personal:github:(\d+)$/.exec(s);
  if (m) {
    return { github: Number(m[1]) };
  }
  m = /^personal:(\d+)$/.exec(s);
  return m ? { row: Number(m[1]) } : null;
}

/** `[a-z0-9_]`, lower case, as a script's namespace. */
const ident = (s) => String(s || '').replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_')
  .replace(/^_|_$/g, '')
  .toLowerCase();

/** How a person is named in a namespace: the start of their mail address, else their id. */
const handleOf = (p) => ident(String(p.email || '').split('@')[0]) || `p${p.id}`;

/** A server row's namespace name: `<name>_as_<handle>`. */
const rowName = (s) => `${ident(s.name)}_as_${handleOf({ id: s.person, email: s.email })}`;
/** Their GitHub's: `github_as_<login>`. */
const githubName = (login, person) => `github_as_${ident(login) || `p${person}`}`;

/** The personal servers granted to thread `key` at `now`: `Map<name, decided_at>`. */
async function grantedTo(env, key, now) {
  if (!key || !env.DB) {
    return new Map();
  }
  const { results } = await env.DB.prepare(`SELECT name, MAX(decided_at) AS at FROM tool_requests
    WHERE thread = ? AND kind = 'server' AND status = 'granted' AND expires_at > ?
      AND name LIKE 'personal:%' GROUP BY name`).bind(key, now.toISOString()).all();
  return new Map((results || []).map((r) => [r.name, r.at]));
}

/** A person's id, mail and name (NAME), or null. */
const personOf = (env, id) => env.DB.prepare(`SELECT p.id, p.email, ${NAME('p.id')} AS name
  FROM people p WHERE p.id = ?`).bind(Number(id)).first();

/**
 * The personal servers granted to thread `key` that work now, as serversFor
 * (src/agent/mcpclient.js) lists servers, without credentials: `{ id, scope: 'person',
 * slug: <owner id>, owner, ownerName, name, url: null, description, allow, updated_at }`. Their
 * GitHub only while it is connected.
 */
export async function personalServersFor(env, key, now = new Date()) {
  const granted = await grantedTo(env, key, now);
  if (!granted.size) {
    return [];
  }
  const rows = [...granted.keys()].map(parsePersonal).filter((x) => x && x.row);
  const githubs = [...granted.keys()].map(parsePersonal).filter((x) => x && x.github);
  const { results } = rows.length ? await env.DB.prepare(`SELECT s.id, s.person, s.name,
      s.description, s.allow, s.updated_at, p.email, ${NAME('p.id')} AS owner_name
    FROM person_mcp_servers s JOIN people p ON p.id = s.person
    WHERE s.enabled = 1 AND s.id IN (SELECT value FROM json_each(?)) ORDER BY s.name`)
    .bind(JSON.stringify(rows.map((x) => x.row))).all() : { results: [] };
  const out = (results || []).map((s) => ({
    id: personalId(s.id),
    scope: 'person',
    slug: String(s.person),
    owner: s.person,
    ownerName: s.owner_name || null,
    name: rowName(s),
    url: null,
    description: s.description || null,
    allow: s.allow || null,
    updated_at: `${s.updated_at}|${granted.get(personalId(s.id))}`,
  }));
  for (const { github } of githubs) {
    // eslint-disable-next-line no-await-in-loop
    const [row, who, connected] = await Promise.all([
      grantRow(env, github), personOf(env, github), githubUserConnected(env, github),
    ]);
    if (connected && row) {
      out.push({
        id: githubId(github),
        scope: 'person',
        slug: String(github),
        owner: github,
        ownerName: (who && who.name) || null,
        name: githubName(row.login, github),
        url: null,
        description: `GitHub's MCP server, read and write, as the GitHub account ${row.login}: code, issues, pull requests, Actions and discussions of what it and the opspile GitHub App for people's accounts may reach`,
        allow: null,
        updated_at: `${row.connected_at}|${granted.get(githubId(github))}`,
      });
    }
  }
  return out;
}

/** Whether personal server `id` is granted to thread `thread` at `now`. */
async function grantedNow(env, id, thread, now = new Date()) {
  return Boolean(thread) && Boolean(await env.DB.prepare(`SELECT 1 FROM tool_requests
    WHERE thread = ? AND kind = 'server' AND name = ? AND status = 'granted' AND expires_at > ?
    LIMIT 1`).bind(thread, String(id), now.toISOString()).first());
}

/**
 * Personal server `id` to connect to: `{ id, scope, slug, owner, name, url, headers,
 * authProvider?, referer }`, or null when it is gone, off, or not granted to `thread` (with
 * `anywhere`, the owner's own check in their menu: granted or not). `referer` says whether the
 * thread goes in its headers (a server row's; the caller adds it, as for a team's). Throws for
 * one whose sign-in is missing or stopped working.
 */
export async function personalConnection(env, id, {
  thread = null, fetch: fetchFn, anywhere = false,
} = {}) {
  const p = parsePersonal(id);
  if (!p || (!anywhere && !await grantedNow(env, id, thread))) {
    return null;
  }
  if (p.github) {
    if (!await githubUserConnected(env, p.github)) {
      const row = await grantRow(env, p.github).catch(() => null);
      throw new NotConnectedError((row && row.error) || GITHUB_NOT_CONNECTED);
    }
    const row = await grantRow(env, p.github);
    return {
      id,
      scope: 'person',
      slug: String(p.github),
      owner: p.github,
      name: githubName(row.login, p.github),
      url: GITHUB_USER_MCP_URL,
      headers: {
        'X-MCP-Toolsets': GITHUB_TOOLSETS,
        // Hides public issue content from people without push access, as the global one does:
        // text from strangers that nobody screened for prompt injection.
        'X-MCP-Lockdown': 'true',
      },
      authProvider: userAuthProvider(env, p.github, fetchFn ? { fetch: fetchFn } : {}),
      referer: false,
    };
  }
  const row = await env.DB.prepare(`SELECT s.*, p.email FROM person_mcp_servers s
    JOIN people p ON p.id = s.person WHERE s.id = ? AND (s.enabled = 1 OR ? = 1)`)
    .bind(p.row, anywhere ? 1 : 0).first();
  if (!row) {
    return null;
  }
  const base = {
    id,
    scope: 'person',
    slug: String(row.person),
    owner: row.person,
    name: rowName(row),
    url: row.url,
    referer: true,
  };
  if (row.auth === 'oauth') {
    if (!row.oauth_by || row.oauth_error) {
      throw new NotConnectedError(row.oauth_error || NOT_CONNECTED);
    }
    return {
      ...base,
      headers: {},
      authProvider: oauthAuthProvider(env, row.id, {
        table: 'person_mcp_servers', ...(fetchFn ? { fetch: fetchFn } : {}),
      }),
    };
  }
  return { ...base, headers: row.headers ? JSON.parse(await unseal(env, row.headers)) : {} };
}

/**
 * Who owns tool request name `name` of a personal server: `{ owner }`, `{ gone }` for a server
 * row that is no more, or null for a name that is no personal server's.
 */
export async function personalOwner(env, name) {
  const p = parsePersonal(name);
  if (!p) {
    return null;
  }
  if (p.github) {
    return { owner: p.github };
  }
  const row = await env.DB.prepare('SELECT person FROM person_mcp_servers WHERE id = ?')
    .bind(p.row).first();
  return row ? { owner: row.person } : { gone: true };
}

/**
 * Why personal server `name` cannot be granted now, for its owner to fix first, or null: their
 * GitHub not connected, a server of theirs switched off, or whose sign-in is missing.
 */
export async function personalGrantProblem(env, name) {
  const p = parsePersonal(name);
  if (!p) {
    return null;
  }
  if (p.github) {
    return await githubUserConnected(env, p.github) ? null
      : 'connect your GitHub account first: in your menu, under Thread Agent, Your tools for agents';
  }
  const row = await env.DB.prepare(`SELECT enabled, auth, oauth_by, oauth_error
    FROM person_mcp_servers WHERE id = ?`).bind(p.row).first();
  if (!row) {
    return 'that MCP server of yours was removed';
  }
  if (!row.enabled) {
    return 'that MCP server of yours is switched off: switch it on in your menu, under Thread Agent, Your tools for agents';
  }
  if (row.auth === 'oauth' && (!row.oauth_by || row.oauth_error)) {
    return 'sign in to that MCP server first: in your menu, under Thread Agent, Your tools for agents';
  }
  return null;
}

/**
 * What person `person` (the one the agent talks to in the sidebar) could grant the agent of their
 * own, as request_tool lists it (src/agent/toolrequest.js): their servers that are on, and their
 * GitHub where the write app is set up, connected or not. `{ id, kind, name, server, title,
 * about, whose, approvers, personName }`; `has` holds the ids the thread has now.
 */
export async function personalOffers(env, person, { has = new Set(), github = false } = {}) {
  if (!person) {
    return [];
  }
  const who = await personOf(env, person);
  if (!who) {
    return [];
  }
  const first = String(who.name || '').split(' ')[0] || 'their';
  const whose = `${who.name || 'the person you talk to'}'s own: it acts as them, and works only while you answer them in the sidebar`;
  const { results } = await env.DB.prepare(`SELECT id, name, description FROM person_mcp_servers
    WHERE person = ? AND enabled = 1 ORDER BY name`).bind(Number(person)).all();
  const out = (results || []).filter((s) => !has.has(personalId(s.id))).map((s) => ({
    id: `mcp:${personalId(s.id)}`,
    kind: 'server',
    name: personalId(s.id),
    server: rowName({ ...s, person, email: who.email }),
    title: `${first}'s MCP server ${s.name}`,
    about: s.description || null,
    whose,
    approvers: approverOf(person),
    personName: who.name || null,
  }));
  if (github && !has.has(githubId(person))) {
    const connected = await githubUserConnected(env, person);
    const row = connected ? await grantRow(env, person) : null;
    out.push({
      id: 'mcp:personal:github',
      kind: 'server',
      name: githubId(person),
      server: row ? githubName(row.login, person) : 'github_as_…',
      title: row ? `${first}'s GitHub (${row.login}), read and write` : `${first}'s GitHub, read and write`,
      about: 'GitHub\'s MCP server as their own GitHub account: read and write code, issues, pull requests and discussions, where they and the opspile GitHub App for people\'s accounts may.',
      // Said to the agent, never stored with the request: it changes once they connect.
      whose: connected ? whose : `${whose}; not connected yet: they connect their account as they grant it`,
      connected,
      approvers: approverOf(person),
      personName: who.name || null,
    });
  }
  return out;
}
