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

import { inboxHref } from './address.js';
import { probe, serverWithHeaders } from './agent/mcpclient.js';
import {
  beginSignIn, disconnect, finishSignIn, grantState, openOauth, resetOauth,
} from './agent/mcpoauth.js';
import {
  beginConnect, disconnectUser, finishConnect, githubUserView, grantForState,
} from './agent/githubuser.js';
import { personalId } from './agent/personal.js';
import { json, text } from './http.js';
import { fieldsFrom } from './mcpfields.js';

/**
 * A person's own tools for the thread agents (src/agent/personal.js), in their menu of the inbox
 * (ui/inbox.js, Thread Agent: Your tools for agents). Only they see and change them; viewing as
 * someone else shows nothing and changes nothing.
 *
 * - `GET /api/me/mcp`: their MCP servers (header names, never values), their GitHub
 *   (src/agent/githubuser.js `githubUserView`), and how many threads have each granted now;
 * - `POST /api/me/mcp { name, url, description?, auth?, headers?, oauth?, allow?, enabled? }`
 *   adds one, `PUT { id, … }` changes it, `DELETE { id }` removes it (src/mcpfields.js checks the
 *   fields, as for a team's);
 * - `POST /api/me/mcp/check { id }` connects and lists its tools, as an agent would;
 * - `POST /api/me/mcp/oauth/start { id, thread? }`: where to sign in; the browser comes back to
 *   the agents' callback (src/mcpadmin.js), which hands a person's own server to
 *   `personalCallback`; `POST /api/me/mcp/oauth/disconnect { id }` revokes and forgets it;
 * - `GET /api/me/github/start?thread=`: off to GitHub to connect their account through the write
 *   GitHub App, back to `GET /api/me/github/callback`, then to the thread they came from;
 *   `POST /api/me/github/disconnect` revokes and forgets it.
 *
 * Agents get none of it until the person grants one to a thread (src/agent/toolrequest.js).
 */

const TABLE = 'person_mcp_servers';
const bad = (error) => json({ error }, 400);
const parse = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};
const iso = () => new Date().toISOString();
const byLabel = (me) => me.email || String(me.id);

/** Where a person goes back to: the thread `back` (a key) in their view, else their inbox. */
const backTo = (back, hash) => new Response(null, {
  status: 302,
  headers: {
    location: inboxHref({ thread: back || null, hash }),
    'cache-control': 'no-store',
  },
});

/** How many threads have person server `id` granted now. */
async function grantCounts(env, ids) {
  if (!ids.length) {
    return new Map();
  }
  const { results } = await env.DB.prepare(`SELECT name, COUNT(DISTINCT thread) AS n
    FROM tool_requests WHERE kind = 'server' AND status = 'granted' AND expires_at > ?
      AND name IN (SELECT value FROM json_each(?)) GROUP BY name`)
    .bind(iso(), JSON.stringify(ids)).all();
  return new Map((results || []).map((r) => [r.name, r.n]));
}

/** A row as its owner sees it: no header values, no tokens, no client secret. */
async function shown(env, row, granted = 0) {
  const oauth = row.auth === 'oauth' ? await openOauth(env, row.oauth).catch(() => ({})) : null;
  const config = (oauth && oauth.config) || {};
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    description: row.description,
    headerNames: row.header_names ? row.header_names.split(',') : [],
    auth: row.auth || 'headers',
    oauth: oauth && {
      connected: grantState(row) === 'connected',
      at: row.oauth_at || null,
      expiresAt: row.oauth_expires_at || null,
      error: row.oauth_error || null,
      issuer: (oauth.server && oauth.server.metadata && oauth.server.metadata.issuer) || null,
      clientId: config.clientId || null,
      clientSecret: Boolean(config.clientSecret),
      scope: config.scope || null,
    },
    allow: row.allow || '',
    enabled: Boolean(row.enabled),
    tools: parse(row.tools, []),
    checkedAt: row.checked_at,
    checkError: row.check_error,
    updatedAt: row.updated_at,
    granted,
  };
}

/** Person `me`'s server `id`, or null: nobody else's, whatever id they give. */
const mine = (env, me, id) => env.DB.prepare(`SELECT * FROM ${TABLE} WHERE id = ? AND person = ?`)
  .bind(Number(id), me.id).first();

/** Its own row, by id, and shown. */
async function shownById(env, me, id) {
  const row = await mine(env, me, id);
  const counts = await grantCounts(env, [personalId(id)]);
  return row && shown(env, row, counts.get(personalId(id)) || 0);
}

const connected = (row) => row.auth !== 'oauth' || grantState(row) === 'connected';

/** Connects to its own server `id` and lists its tools, as an agent would; kept with the row. */
async function check(env, me, id) {
  const row = await mine(env, me, id);
  if (!row) {
    return {};
  }
  if (!connected(row)) {
    await env.DB.prepare(`UPDATE ${TABLE} SET tools = NULL, checked_at = NULL, check_error = NULL
      WHERE id = ?`).bind(row.id).run();
    return {};
  }
  const server = await serverWithHeaders(env, personalId(row.id), { anywhere: true })
    .catch((e) => ({ error: e.message }));
  let res;
  if (!server) {
    res = { error: 'not available' };
  } else if (server.error) {
    res = server;
  } else {
    res = await probe(server);
  }
  const tools = (res.tools || []).map((t) => ({
    name: t.name,
    description: String(t.description || t.title || '').split('\n')[0].slice(0, 300),
    readOnly: Boolean(t.annotations && t.annotations.readOnlyHint),
  }));
  await env.DB.prepare(`UPDATE ${TABLE} SET tools = ?, checked_at = ?, check_error = ?
    WHERE id = ?`).bind(
    res.error ? null : JSON.stringify(tools),
    iso(),
    res.error ? String(res.error).slice(0, 500) : null,
    row.id,
  ).run();
  return { server: res.server || null };
}

async function list(env, me) {
  if (me.readonly) {
    return json({ readonly: true, servers: [], github: null });
  }
  const { results } = await env.DB.prepare(`SELECT * FROM ${TABLE} WHERE person = ? ORDER BY name`)
    .bind(me.id).all();
  const rows = results || [];
  const counts = await grantCounts(env, rows.map((r) => personalId(r.id)));
  const github = await githubUserView(env, me.id);
  const githubGrants = await grantCounts(env, [`personal:github:${me.id}`]);
  return json({
    servers: await Promise.all(rows.map((r) => shown(env, r, counts.get(personalId(r.id)) || 0))),
    github: { ...github, granted: githubGrants.get(`personal:github:${me.id}`) || 0 },
    oauth: Boolean(env.TOKEN_KEY && env.PUBLIC_ORIGIN),
  });
}

/**
 * How a new server signs in when the request does not say: OAuth, where this deployment can keep
 * a grant and no headers came with it; else request headers.
 */
function defaultAuth(env, body) {
  const headers = body.headers && Object.keys(body.headers).length;
  return body.auth === undefined && !headers && env.TOKEN_KEY && env.PUBLIC_ORIGIN
    ? 'oauth' : body.auth;
}

async function create(env, me, body) {
  const auth = defaultAuth(env, body);
  const { fields, error } = await fieldsFrom(env, {
    headers: {}, ...body, ...(auth ? { auth } : {}),
  }, {});
  if (error) {
    return bad(error);
  }
  if (await env.DB.prepare(`SELECT 1 FROM ${TABLE} WHERE person = ? AND name = ?`)
    .bind(me.id, fields.name).first()) {
    return json({ error: `you have a server named ${fields.name} already` }, 409);
  }
  const row = await env.DB.prepare(`INSERT INTO ${TABLE} (person, name, url, description, headers,
      header_names, allow, enabled, auth, oauth, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).bind(
    me.id,
    fields.name,
    fields.url,
    fields.description,
    fields.headers ?? null,
    fields.header_names ?? null,
    fields.allow,
    fields.enabled,
    fields.auth,
    fields.oauth ?? null,
    byLabel(me),
    iso(),
  ).first();
  const checked = await check(env, me, row.id);
  console.log(JSON.stringify({
    route: 'me', mcp: 'added', id: row.id, auth: fields.auth, by: me.id,
  }));
  return json({ ok: true, ...checked, server: await shownById(env, me, row.id) });
}

async function update(env, me, body) {
  const current = await mine(env, me, body.id);
  if (!current) {
    return json({ error: 'no such server' }, 404);
  }
  const { fields, error } = await fieldsFrom(env, body, current);
  if (error) {
    return bad(error);
  }
  if (fields.name !== current.name && await env.DB.prepare(`SELECT 1 FROM ${TABLE}
    WHERE person = ? AND name = ?`).bind(me.id, fields.name).first()) {
    return json({ error: `you have a server named ${fields.name} already` }, 409);
  }
  const headers = 'headers' in fields;
  await env.DB.prepare(`UPDATE ${TABLE} SET name = ?, url = ?, description = ?, allow = ?,
      enabled = ?, auth = ?, headers = CASE WHEN ? THEN ? ELSE headers END,
      header_names = CASE WHEN ? THEN ? ELSE header_names END, updated_by = ?, updated_at = ?
    WHERE id = ? AND person = ?`).bind(
    fields.name,
    fields.url,
    fields.description,
    fields.allow,
    fields.enabled,
    fields.auth,
    headers ? 1 : 0,
    fields.headers ?? null,
    headers ? 1 : 0,
    fields.header_names ?? null,
    byLabel(me),
    iso(),
    current.id,
    me.id,
  ).run();
  if (fields.oauthReset) {
    // The grant is of no use any more: forgotten, then revoked where the server can.
    await resetOauth(env, current.id, fields.oauth, { table: TABLE });
  }
  const again = fields.enabled && (headers || fields.oauthReset || fields.url !== current.url
    || !current.enabled);
  const checked = again ? await check(env, me, current.id) : {};
  return json({ ok: true, ...checked, server: await shownById(env, me, current.id) });
}

async function remove(env, me, body) {
  const current = await mine(env, me, body.id);
  if (!current) {
    return json({ error: 'no such server' }, 404);
  }
  if (current.auth === 'oauth' && current.oauth_by) {
    await disconnect(env, { ...current, table: TABLE }, byLabel(me)).catch(() => {});
  }
  // Its grants end with it: the agents find no server of that id (src/agent/personal.js).
  await env.DB.prepare(`DELETE FROM ${TABLE} WHERE id = ? AND person = ?`).bind(current.id, me.id).run();
  return json({ ok: true, deleted: current.id });
}

async function recheck(env, me, body) {
  if (!await mine(env, me, body.id)) {
    return json({ error: 'no such server' }, 404);
  }
  const checked = await check(env, me, body.id);
  return json({ ok: true, ...checked, server: await shownById(env, me, body.id) });
}

async function oauthStart(env, me, body) {
  const current = await mine(env, me, body.id);
  if (!current) {
    return json({ error: 'no such server' }, 404);
  }
  if (current.auth !== 'oauth') {
    return bad(`${current.name} sends request headers; it has no OAuth sign-in`);
  }
  try {
    const authorizationUrl = await beginSignIn(env, { ...current, table: TABLE }, me.id, {
      back: body.thread ? String(body.thread) : null,
    });
    console.log(JSON.stringify({
      route: 'me', mcp: 'oauth start', id: current.id, by: me.id,
    }));
    return json({ ok: true, authorizationUrl });
  } catch (e) {
    return json({ error: `${current.name}: ${e.message}` }, 502);
  }
}

/**
 * The sign-in of person server `row` came back (the agents' callback, src/mcpadmin.js): for its
 * owner only. Keeps the grant, lists the tools, and goes back to where they started it.
 */
export async function personalCallback(env, me, url, row) {
  if (me.readonly || Number(row.person) !== Number(me.id)) {
    return text('This sign-in expired or was not started here. Connect the server again from your menu, under Thread Agent.\n', 400);
  }
  let back = null;
  try {
    const params = Object.fromEntries(url.searchParams);
    ({ back } = await finishSignIn(env, row, { id: me.id, label: byLabel(me) }, params));
  } catch (e) {
    console.log(JSON.stringify({
      route: 'me', mcp: 'oauth failed', id: row.id, error: String(e.message).slice(0, 200),
    }));
    return backTo(null, { tools: 'error', error: `${row.name}: ${e.message}`.slice(0, 300) });
  }
  await check(env, me, row.id);
  console.log(JSON.stringify({
    route: 'me', mcp: 'oauth connected', id: row.id, by: me.id,
  }));
  return backTo(back, { tools: 'connected', server: row.name });
}

async function oauthDisconnect(env, me, body) {
  const current = await mine(env, me, body.id);
  if (!current || current.auth !== 'oauth') {
    return json({ error: 'no such server' }, 404);
  }
  await disconnect(env, { ...current, table: TABLE }, byLabel(me));
  return json({ ok: true, server: await shownById(env, me, current.id) });
}

// ---- their GitHub ------------------------------------------------------------------------

async function githubStart(env, me, url) {
  if (me.readonly) {
    return text('Read-only while viewing as someone else.\n', 403);
  }
  try {
    const to = await beginConnect(env, me.id, { back: url.searchParams.get('thread') });
    console.log(JSON.stringify({ route: 'me', github: 'connect start', by: me.id }));
    return new Response(null, { status: 302, headers: { location: to, 'cache-control': 'no-store' } });
  } catch (e) {
    return backTo(url.searchParams.get('thread'), { tools: 'error', error: e.message.slice(0, 300) });
  }
}

async function githubCallback(env, me, url) {
  const row = await grantForState(env, url.searchParams.get('state'));
  if (!row || me.readonly || Number(row.person) !== Number(me.id)) {
    return text('This sign-in expired or was not started here. Connect GitHub again from your menu, under Thread Agent.\n', 400);
  }
  try {
    const params = Object.fromEntries(url.searchParams);
    const { back, login } = await finishConnect(env, row, { id: me.id }, params);
    console.log(JSON.stringify({ route: 'me', github: 'connected', by: me.id }));
    return backTo(back, { tools: 'github', login });
  } catch (e) {
    console.log(JSON.stringify({
      route: 'me', github: 'connect failed', error: String(e.message).slice(0, 200),
    }));
    return backTo(e.back, { tools: 'error', error: `GitHub: ${e.message}`.slice(0, 300) });
  }
}

async function githubDisconnect(env, me) {
  await disconnectUser(env, me.id);
  console.log(JSON.stringify({ route: 'me', github: 'disconnected', by: me.id }));
  return json({ ok: true, github: await githubUserView(env, me.id) });
}

/** Routes `/api/me/mcp*` and `/api/me/github/*`; null for other paths. */
export async function personalAdmin(request, env, url, me) {
  if (url.pathname !== '/api/me/mcp' && !url.pathname.startsWith('/api/me/mcp/')
    && !url.pathname.startsWith('/api/me/github/')) {
    return null;
  }
  if (me.readonly && request.method !== 'GET') {
    return json({ error: 'read-only while viewing as someone else' }, 403);
  }
  const body = request.method === 'GET' ? {} : await request.json().catch(() => ({}));
  switch (`${request.method} ${url.pathname}`) {
    case 'GET /api/me/mcp': return list(env, me);
    case 'POST /api/me/mcp': return create(env, me, body);
    case 'PUT /api/me/mcp': return update(env, me, body);
    case 'DELETE /api/me/mcp': return remove(env, me, body);
    case 'POST /api/me/mcp/check': return recheck(env, me, body);
    case 'POST /api/me/mcp/oauth/start': return oauthStart(env, me, body);
    case 'POST /api/me/mcp/oauth/disconnect': return oauthDisconnect(env, me, body);
    case 'GET /api/me/github/start': return githubStart(env, me, url);
    case 'GET /api/me/github/callback': return githubCallback(env, me, url);
    case 'POST /api/me/github/disconnect': return githubDisconnect(env, me);
    default: return json({ error: 'not found' }, 404);
  }
}
