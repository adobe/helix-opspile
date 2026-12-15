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
  GLOBAL_SERVERS, globalConnection, globalServer, instancesOf, isGlobalServer, setGlobalSwitch,
  storedTools, storeTools, usableTools,
} from './agent/globals.js';
import { probe, serverWithHeaders } from './agent/mcpclient.js';
import { REFERER } from './agent/referer.js';
import {
  beginConnect, disconnectGrant, finishConnect, fluffyView, grantForState,
} from './agent/fluffyjaws.js';
import {
  beginSignIn, CALLBACK_PATH, disconnect, finishSignIn, grantState, openOauth, revokeGrant,
  serverForState,
} from './agent/mcpoauth.js';
import {
  appManifest, approveInstallation, createApp, currentApp, forgetGithub, installationsWithApprovals,
  manifestAction, shownApp,
} from './github.js';
import { repoHref } from './address.js';
import { closeInstalled } from './githubrequests.js';
import { json, text } from './http.js';
import { checkState, makeState, seal } from './post.js';
import { repoName } from './kb.js';
import { mayEdit, mayRead } from './kbaccess.js';
import { isAdmin, managesTeam } from './roles.js';

/**
 * The agents' API (ui/agent.js) for the MCP servers of the thread agents (migration 0023),
 * behind `/api/kb/mcp`. Next to the per-channel switch of the agents: a knowledge base's
 * servers are those of its team (`kb-team-*`) or its customer (`kb-org-*`), and the same
 * people manage them who edit it (the admin team; team managers for their teams).
 *
 * - `GET ?repo=`: the servers, with the names of their request headers but never the values;
 * - `POST { repo, name, url, description?, headers?, allow?, enabled? }` adds one,
 *   `PUT { id, … }` changes it (`headers` absent: kept; an object: replaces them all),
 *   `DELETE { id }` removes it;
 * - `POST /check { id }` connects and lists its tools, as an agent would. Adding or changing a
 *   server checks it too.
 * - `PUT /channel { id, channel, enabled }` switches it for one of the knowledge base's
 *   channels (`enabled: null` hands the channel back to the server's own switch), for whoever
 *   manages the server and the team that owns the channel. A server lists its switches as
 *   `channels`.
 *
 * Header values are sealed with TOKEN_KEY and only unsealed to talk to the server.
 *
 * A server can sign in with OAuth instead (`auth: 'oauth'`, optionally `oauth: { clientId,
 * clientSecret, scope }` for a client registered at the server; src/agent/mcpoauth.js):
 * `POST /oauth/start { id }` answers with the URL of the server's sign-in, which comes back to
 * `GET /oauth/callback`, keeps the grant and goes back to the editor;
 * `POST /oauth/disconnect { id }` revokes and forgets it. The agents act as whoever connected it.
 *
 * The global servers (src/agent/globals.js) come with the list, as `globals`: whether each is
 * available, what its last check found, and its switches for this knowledge base's team and
 * channels. `PUT /global { server, team | channel, enabled }` switches one (`enabled: null`
 * hands a channel back to its team's switch), for the admin team and the team's managers (one
 * marked `admins`, `may: false` for them, for the admin team only); `POST /global/check
 * { server }` connects and lists its tools again.
 *
 * FluffyJaws, for the admin team, when it signs in as a person (src/agent/fluffyjaws.js):
 * `POST /global/connect { server: 'fluffyjaws', repo }` answers with the URL of Okta's sign-in,
 * which comes back to the same `GET /oauth/callback`, keeps the grant and goes back to `repo`;
 * `POST /global/disconnect { server: 'fluffyjaws' }` revokes and forgets it. Every agent where
 * it is on then acts as that person, whom the list shows to everyone.
 *
 * The GitHub App of the github server, for the admin team: `POST /api/kb/github/manifest
 * { org?, name? }` is what the page posts to GitHub to create it, and GitHub sends the admin
 * back to `GET /api/kb/github/created`, which keeps the app and goes on to its installation.
 */

const NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
// The thread an agent calls for is named in the Referer, by opspile (src/agent/referer.js).
const RESERVED = new Set(['host', 'content-length', 'content-type', 'accept', 'mcp-session-id',
  'mcp-protocol-version', 'connection', 'cookie', REFERER.toLowerCase()]);
const MAX_HEADERS = 10;
const MAX_VALUE = 4096;
const MAX_TEXT = 500;
const NO_BASE = 'no such knowledge base';

const clean = (v, n = MAX_TEXT) => String(v ?? '').trim().slice(0, n);
const bad = (error) => json({ error }, 400);
const parse = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

const shownSwitch = (r) => r && { enabled: Boolean(r.enabled), by: r.changed_by, at: r.changed_at };

/** A row as the page sees it: no header values, no tokens, no client secret. */
async function shown(env, row) {
  const oauth = row.auth === 'oauth' ? await openOauth(env, row.oauth).catch(() => ({})) : null;
  const { results: switches } = await env.DB.prepare(`SELECT channel, enabled, changed_by,
      changed_at FROM mcp_server_switches WHERE server_id = ?`).bind(row.id).all();
  const config = (oauth && oauth.config) || {};
  return {
    id: row.id,
    repo: repoName(row.scope, row.slug),
    scope: row.scope,
    slug: row.slug,
    name: row.name,
    url: row.url,
    description: row.description,
    headerNames: row.header_names ? row.header_names.split(',') : [],
    auth: row.auth || 'headers',
    oauth: oauth && {
      connected: grantState(row) === 'connected',
      by: row.oauth_by || null,
      at: row.oauth_at || null,
      expiresAt: row.oauth_expires_at || null,
      refreshedAt: row.oauth_refreshed_at || null,
      error: row.oauth_error || null,
      issuer: (oauth.server && oauth.server.metadata && oauth.server.metadata.issuer) || null,
      clientId: config.clientId || null,
      clientSecret: Boolean(config.clientSecret),
      scope: config.scope || null,
    },
    allow: row.allow || '',
    enabled: Boolean(row.enabled),
    // The channels switched on their own: `{ <channel id>: { enabled, by, at } }`.
    channels: Object.fromEntries((switches || []).map((r) => [r.channel, shownSwitch(r)])),
    tools: parse(row.tools, []),
    checkedAt: row.checked_at,
    checkError: row.check_error,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

/** Whether `me` may manage the servers of `scope`/`slug`: whoever edits its knowledge base. */
const mayManage = (env, me, scope, slug) => mayEdit(env, me, { kind: scope, slug });

/**
 * The team or customer of a knowledge base `me` may edit, as `{ scope, slug }`; else null.
 * With `read`, of one `me` may look at (src/kbaccess.js): read-only, at bare URLs.
 */
export async function ownerOf(env, me, repo, { read = false } = {}) {
  const base = repo && await env.DB.prepare('SELECT kind, slug FROM knowledge_bases WHERE repo = ?')
    .bind(String(repo)).first();
  const may = base && await (read ? mayRead : mayEdit)(env, me, base);
  return may ? { scope: base.kind, slug: base.slug } : null;
}

/** `{ name: value }` from the request: an object, or `[{ name, value }]`. */
function headersFrom(input) {
  const entries = Array.isArray(input)
    ? input.map((h) => [h && h.name, h && h.value])
    : Object.entries(input || {});
  const out = {};
  for (const [rawName, rawValue] of entries) {
    const name = clean(rawName, 64);
    const value = String(rawValue ?? '').trim();
    if (name || value) {
      if (!HEADER.test(name)) {
        return { error: `${name || 'a header'} is not a header name (letters, digits and -)` };
      }
      if (RESERVED.has(name.toLowerCase())) {
        return { error: `the ${name} header is set by the MCP client itself` };
      }
      if (!value || value.length > MAX_VALUE || /[\r\n]/.test(value)) {
        return { error: `give ${name} a value of one line (at most ${MAX_VALUE} characters)` };
      }
      out[name] = value;
    }
  }
  if (Object.keys(out).length > MAX_HEADERS) {
    return { error: `at most ${MAX_HEADERS} headers` };
  }
  return { headers: out };
}

/** The OAuth client staff gave, if any, and the scope, from the request: `{ config }`. */
function oauthConfig(given, old) {
  const clientId = clean(given.clientId, 300);
  const secret = String(given.clientSecret ?? '').trim();
  if (secret.length > MAX_VALUE || /[\r\n]/.test(secret)) {
    return { error: `give the client secret on one line (at most ${MAX_VALUE} characters)` };
  }
  if (secret && !clientId) {
    return { error: 'a client secret goes with a client id' };
  }
  // No secret given keeps the one of the same client.
  const clientSecret = secret || (clientId && clientId === old.clientId ? old.clientSecret : '');
  const scope = clean(given.scope, 500).split(/\s+/).filter(Boolean).join(' ');
  return {
    config: {
      ...(clientId ? { clientId } : {}),
      ...(clientSecret ? { clientSecret } : {}),
      ...(scope ? { scope } : {}),
    },
  };
}

/**
 * The fields of a server that signs in with OAuth. It takes no headers. A new URL, a new
 * client or scope, or switching from headers forgets the grant: someone connects it again.
 */
async function oauthFields(env, body, current, f) {
  if (!env.TOKEN_KEY || !env.PUBLIC_ORIGIN) {
    return { error: 'TOKEN_KEY and PUBLIC_ORIGIN must be set for OAuth sign-ins' };
  }
  const was = current.auth === 'oauth' ? await openOauth(env, current.oauth).catch(() => ({})) : {};
  const old = was.config || {};
  let config = old;
  if (body.oauth !== undefined) {
    const c = oauthConfig(body.oauth || {}, old);
    if (c.error) {
      return c;
    }
    config = c.config;
  }
  const out = { ...f };
  if (current.auth !== 'oauth' || current.header_names) {
    out.headers = null;
    out.header_names = null;
  }
  if (current.auth !== 'oauth' || f.url !== current.url || JSON.stringify(config) !== JSON.stringify(old)) {
    // A client registered for the same URL can sign in again; one staff gave changes with it.
    const keep = current.auth === 'oauth' && f.url === current.url && !config.clientId
      && was.client && !was.client.given;
    out.oauth = await seal(env, JSON.stringify({
      config, ...(keep ? { client: was.client, clientIssuer: was.clientIssuer } : {}),
    }));
    out.oauthReset = true;
  }
  return { fields: out };
}

/** The fields of a server from the request, checked. */
async function fieldsFrom(env, body, current) {
  const f = {
    name: body.name !== undefined ? clean(body.name, 32).toLowerCase() : current.name,
    url: body.url !== undefined ? clean(body.url) : current.url,
    description: body.description !== undefined
      ? (clean(body.description) || null) : current.description,
    allow: body.allow !== undefined
      ? clean(body.allow, 4000).split(/[\s,]+/).filter(Boolean).join(', ') || null
      : current.allow,
    enabled: Number(body.enabled !== undefined ? Boolean(body.enabled) : (current.enabled ?? 1)),
  };
  if (!NAME.test(f.name || '')) {
    return { error: 'the name is lowercase letters, digits, - and _, starting with a letter, like docs' };
  }
  let url;
  try {
    url = new URL(f.url);
  } catch {
    return { error: 'give the server\'s https:// URL (its Streamable HTTP endpoint, often …/mcp)' };
  }
  if (url.protocol !== 'https:') {
    return { error: 'the URL must be https://' };
  }
  if (url.username || url.password) {
    return { error: 'put credentials in a header (e.g. Authorization), not in the URL' };
  }
  f.url = url.href;
  f.auth = body.auth !== undefined ? String(body.auth) : (current.auth || 'headers');
  if (!['headers', 'oauth'].includes(f.auth)) {
    return { error: 'auth is headers or oauth' };
  }
  if (f.auth === 'oauth') {
    return oauthFields(env, body, current, f);
  }
  if (current.auth === 'oauth') {
    // Back to headers: the grant goes.
    f.oauth = null;
    f.oauthReset = true;
  }
  if (body.headers !== undefined) {
    const h = headersFrom(body.headers);
    if (h.error) {
      return h;
    }
    const names = Object.keys(h.headers);
    if (names.length && !env.TOKEN_KEY) {
      return { error: 'TOKEN_KEY is not set, so headers cannot be stored' };
    }
    f.headers = names.length ? await seal(env, JSON.stringify(h.headers)) : null;
    f.header_names = names.join(',') || null;
  }
  return { fields: f };
}

/**
 * Forgets the grant of server `id` (its configuration stays in `oauth`, sealed), and revokes it
 * where the server can: the grant the write replaced, read in the same batch, since a refresh
 * may have stored another refresh token meanwhile.
 */
async function resetOauth(env, id, sealed) {
  const [before] = await env.DB.batch([
    env.DB.prepare('SELECT oauth, oauth_by FROM mcp_servers WHERE id = ?').bind(Number(id)),
    env.DB.prepare(`UPDATE mcp_servers SET oauth = ?, oauth_by = NULL, oauth_at = NULL,
      oauth_expires_at = NULL, oauth_refreshed_at = NULL, oauth_error = NULL, oauth_lock = NULL,
      oauth_pending = NULL, oauth_state = NULL WHERE id = ?`).bind(sealed, Number(id)),
  ]);
  const was = before.results && before.results[0];
  if (was && was.oauth_by) {
    await revokeGrant(env, was);
  }
}

const connected = (row) => row.auth !== 'oauth' || grantState(row) === 'connected';

async function byId(env, id) {
  return env.DB.prepare('SELECT * FROM mcp_servers WHERE id = ?').bind(Number(id)).first();
}

/**
 * Connects to the server and lists its tools; the result is stored with the row. An OAuth
 * server nobody connected has nothing to check: its row says why.
 */
async function check(env, id) {
  const row = await byId(env, id);
  if (row && !connected(row)) {
    await env.DB.prepare(`UPDATE mcp_servers SET tools = NULL, checked_at = NULL, check_error = NULL
      WHERE id = ?`).bind(Number(id)).run();
    return {};
  }
  // On for the server or for any channel: some agent may use it.
  const server = await serverWithHeaders(env, id, { anywhere: true })
    .catch((e) => ({ error: e.message }));
  let res;
  if (!server) {
    res = { error: 'turned off: agents do not use it' };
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
  await env.DB.prepare(`UPDATE mcp_servers SET tools = ?, checked_at = ?, check_error = ?
    WHERE id = ?`).bind(
    res.error ? null : JSON.stringify(tools),
    new Date().toISOString(),
    res.error ? String(res.error).slice(0, 500) : null,
    Number(id),
  ).run();
  return { server: res.server || null, instructions: res.instructions || null };
}

// ---- global servers ----------------------------------------------------------------------

const shownTools = (tools) => (tools || []).map((t) => ({
  name: t.name,
  description: String(t.description || t.title || '').split('\n')[0].slice(0, 300),
  readOnly: Boolean(t.annotations && t.annotations.readOnlyHint),
}));

/**
 * The global servers as the editor shows them for a knowledge base's team or customer: each
 * with its instances and their last check, the team's switch (a team's knowledge base only),
 * and the switches of the channels the knowledge base learns from. Everyone who sees them gets
 * the GitHub App's installation link, once there is an app; the admin team also gets where it
 * is installed, and whether each installation is allowed.
 */
async function globalsView(env, me, owner, only) {
  const column = owner.scope === 'team' ? 'team' : 'org';
  const { results } = await env.DB.prepare(`SELECT * FROM mcp_global_switches
    WHERE (scope = 'team' AND target = ?) OR (scope = 'channel' AND target IN
      (SELECT DISTINCT channel_id FROM threads WHERE ${column} = ?))`)
    .bind(owner.scope === 'team' ? owner.slug : '', owner.slug).all();
  const rows = results || [];
  const admin = isAdmin(me);
  return Promise.all(GLOBAL_SERVERS.filter((g) => !only || g.server === only).map(async (g) => {
    const { instances, problem } = await instancesOf(env, g.server);
    const checks = await Promise.all(instances
      .map((i) => storedTools(env, i.key).catch(() => null)));
    const view = {
      server: g.server,
      title: g.title,
      description: g.description,
      // Switched by the admin team only; listed for agents on these platforms only.
      admins: Boolean(g.admins),
      may: !g.admins || admin,
      platforms: g.platforms || null,
      available: instances.length > 0,
      problem,
      instances: instances.map((i, n) => ({
        key: i.key,
        name: i.name,
        account: i.account || null,
        tools: shownTools(usableTools(g.server, checks[n] && checks[n].tools)),
        checkedAt: (checks[n] && checks[n].checkedAt) || null,
        checkError: (checks[n] && checks[n].error) || null,
      })),
      team: owner.scope === 'team'
        ? shownSwitch(rows.find((r) => r.server === g.server && r.scope === 'team'))
          || { enabled: false }
        : null,
      channels: Object.fromEntries(rows.filter((r) => r.server === g.server && r.scope === 'channel')
        .map((r) => [r.target, shownSwitch(r)])),
    };
    if (g.server === 'fluffyjaws') {
      view.fluffyjaws = await fluffyView(env, { admin });
    }
    if (g.server === 'github') {
      const app = await currentApp(env).catch(() => null);
      if (admin) {
        view.github = {
          app: shownApp(app),
          installations: app ? await installationsWithApprovals(env, app).catch(() => []) : [],
          configured: Boolean(env.TOKEN_KEY && env.PUBLIC_ORIGIN),
        };
      } else if (app && await mayManage(env, me, owner.scope, owner.slug)) {
        // Team managers install it on their repositories; the admin team then allows that.
        const { slug, htmlUrl, installUrl } = shownApp(app);
        view.github = { app: { slug, htmlUrl, installUrl } };
      }
    }
    return view;
  }));
}

/**
 * The team a channel is filed under (its latest thread's), its customer and its kind; null if
 * unknown. Its kind is its latest thread's, but a conversation channel's where it has a
 * conversation in that team: an alert bot's latest thread (src/alertbots.js) leaves a channel
 * with conversations one, as GET /api/kb/channels lists it.
 */
export async function channelOwner(env, channel) {
  return env.DB.prepare(`SELECT t.team, t.org, CASE WHEN t.kind = 'alert' AND EXISTS (
      SELECT 1 FROM threads x WHERE x.channel_id = t.channel_id AND x.source = t.source
        AND x.team IS t.team AND x.kind = 'channel') THEN 'channel' ELSE t.kind END AS kind
    FROM threads t WHERE t.channel_id = ?
    ORDER BY COALESCE(t.last_at, t.any_at) DESC LIMIT 1`).bind(channel).first();
}

/**
 * PUT /api/kb/mcp/global `{ server, team | channel, enabled }`: turns a global server on or off
 * for a team, or for a channel (`enabled: null` lets the channel follow its team again). For
 * the admin team and the managers of the team (of the team that owns the channel); one marked
 * `admins` (slack_channels) for the admin team only.
 */
async function switchGlobal(env, me, body) {
  const server = String(body.server || '');
  if (!isGlobalServer(server)) {
    return bad('no such global server');
  }
  if (globalServer(server).admins && !isAdmin(me)) {
    return json({ error: 'only the admin team switches this server' }, 403);
  }
  const { enabled } = body;
  if (enabled !== null && typeof enabled !== 'boolean') {
    return bad('give enabled: true or false (or null, for a channel to follow its team)');
  }
  let scope;
  let target;
  let team;
  if (body.team) {
    scope = 'team';
    target = String(body.team);
    team = target;
    if (enabled === null) {
      return bad('a team\'s switch is on or off');
    }
    const known = await env.DB.prepare('SELECT 1 FROM teams WHERE slug = ?').bind(target).first();
    if (!known || !managesTeam(me, target)) {
      return json({ error: 'no such team' }, 404);
    }
  } else if (body.channel) {
    scope = 'channel';
    target = String(body.channel);
    const owner = await channelOwner(env, target);
    if (!owner || owner.kind === 'ignore' || !managesTeam(me, owner.team)) {
      return json({ error: 'no such channel' }, 404);
    }
    team = owner.team;
  } else {
    return bad('give a team or a channel');
  }
  const by = me.name || me.email || String(me.id);
  const sw = await setGlobalSwitch(env, {
    server, scope, target, enabled, by,
  });
  console.log(JSON.stringify({
    route: 'kb', mcp: 'global', server, scope, team, enabled, by: me.id,
  }));
  return json({
    ok: true,
    server,
    [scope]: target,
    switch: sw,
  });
}

/** Connects to each instance of a global server and keeps its tools: what each check found. */
async function checkInstances(env, instances) {
  return Promise.all(instances.map(async (i) => {
    const conn = await globalConnection(env, `global:${i.key}`)
      .catch((e) => ({ error: e.message }));
    let res;
    if (!conn) {
      res = { error: 'not available' };
    } else if (conn.error) {
      res = conn;
    } else {
      res = await probe(conn);
    }
    await storeTools(env, i.key, res);
    return {
      name: i.name,
      tools: (res.tools || []).length,
      error: res.error || null,
      server: res.server || null,
    };
  }));
}

/** POST /api/kb/mcp/global/check `{ server, repo? }`: connects to each instance, lists tools. */
async function checkGlobal(env, me, body) {
  const server = String(body.server || '');
  if (!isGlobalServer(server)) {
    return bad('no such global server');
  }
  const { instances, problem } = await instancesOf(env, server);
  if (!instances.length) {
    return json({ error: problem }, 409);
  }
  const checked = await checkInstances(env, instances);
  const owner = body.repo ? await ownerOf(env, me, body.repo) : null;
  console.log(JSON.stringify({
    route: 'kb',
    mcp: 'global check',
    server,
    instances: checked.length,
    errors: checked.filter((c) => c.error).length,
  }));
  return json({
    ok: true,
    checked,
    ...(owner ? { global: (await globalsView(env, me, owner, server))[0] } : {}),
  });
}

/**
 * Cron: checks the global servers whose last check is older than `maxAgeMs` (or that were
 * never checked), so that the tools agents get follow the servers' (GitHub's change). A check of
 * FluffyJaws refreshes its grant, so the refresh token is used at least once a day.
 */
export async function refreshGlobalTools(env, { now = Date.now(), maxAgeMs = 24 * 3600_000 } = {}) {
  const out = {};
  for (const g of GLOBAL_SERVERS) {
    // eslint-disable-next-line no-await-in-loop
    const { instances } = await instancesOf(env, g.server);
    // eslint-disable-next-line no-await-in-loop
    const stale = (await Promise.all(instances.map(async (i) => {
      const stored = await storedTools(env, i.key).catch(() => null);
      return !stored || stored.error || now - Date.parse(stored.checkedAt) > maxAgeMs ? i : null;
    }))).filter(Boolean);
    if (stale.length) {
      // eslint-disable-next-line no-await-in-loop
      const checked = await checkInstances(env, stale);
      out[g.server] = checked.map((c) => (c.error ? `${c.name}: ${c.error}` : `${c.name}: ${c.tools} tools`));
    }
  }
  return out;
}

// ---- FluffyJaws' sign-in -------------------------------------------------------------------

const FLUFFYJAWS_ONLY = 'only FluffyJaws is connected that way';

/** POST /api/kb/mcp/global/connect `{ server, repo }`: where to send the browser (admin team). */
async function connectGlobal(env, me, body) {
  if (body.server !== 'fluffyjaws') {
    return bad(FLUFFYJAWS_ONLY);
  }
  if (!isAdmin(me)) {
    return json({ error: 'the admin team connects FluffyJaws' }, 403);
  }
  const owner = body.repo ? await ownerOf(env, me, body.repo, { read: true }) : null;
  try {
    const repo = owner ? String(body.repo) : null;
    const authorizationUrl = await beginConnect(env, me.id, { repo });
    console.log(JSON.stringify({
      route: 'kb', mcp: 'global connect', server: body.server, by: me.id,
    }));
    return json({ ok: true, authorizationUrl });
  } catch (e) {
    return json({ error: e.message }, 409);
  }
}

/**
 * The callback of FluffyJaws' sign-in, `row` its grant: keeps the grant, checks the server, and
 * goes back to the knowledge base it was started from.
 */
async function globalCallback(env, me, url, row) {
  const back = (repo, q) => new Response(null, {
    status: 302,
    headers: {
      location: repoHref(repo, { section: 'mcp', query: q }),
      'cache-control': 'no-store',
    },
  });
  let repo;
  try {
    const person = { id: me.id, label: me.email || String(me.id) };
    repo = await finishConnect(env, row, person, Object.fromEntries(url.searchParams));
  } catch (e) {
    console.log(JSON.stringify({
      route: 'kb', mcp: 'global connect failed', server: row.server, error: String(e.message).slice(0, 200),
    }));
    return back(e.repo, { mcp_error: `FluffyJaws: ${e.message}` });
  }
  const { instances } = await instancesOf(env, row.server);
  await checkInstances(env, instances);
  console.log(JSON.stringify({
    route: 'kb', mcp: 'global connected', server: row.server, by: me.id,
  }));
  return back(repo, { mcp_global_connected: row.server });
}

/** POST /api/kb/mcp/global/disconnect `{ server, repo? }`: revokes and forgets (admin team). */
async function disconnectGlobal(env, me, body) {
  if (body.server !== 'fluffyjaws') {
    return bad(FLUFFYJAWS_ONLY);
  }
  if (!isAdmin(me)) {
    return json({ error: 'the admin team disconnects FluffyJaws' }, 403);
  }
  await disconnectGrant(env);
  console.log(JSON.stringify({
    route: 'kb', mcp: 'global disconnected', server: body.server, by: me.id,
  }));
  const owner = body.repo ? await ownerOf(env, me, body.repo, { read: true }) : null;
  return json({
    ok: true,
    ...(owner ? { global: (await globalsView(env, me, owner, body.server))[0] } : {}),
  });
}

// ---- the GitHub App ----------------------------------------------------------------------

/** POST /api/kb/github/manifest `{ org?, name? }`: where to post which manifest (admin team). */
async function githubManifest(env, me, body) {
  if (!isAdmin(me)) {
    return json({ error: 'the admin team creates the GitHub App' }, 403);
  }
  if (!env.TOKEN_KEY || !env.PUBLIC_ORIGIN) {
    return json({ error: 'TOKEN_KEY and PUBLIC_ORIGIN must be set first' }, 503);
  }
  const action = manifestAction(body.org, await makeState(env, me.id, 'github-app'));
  if (!action) {
    return bad('that is not a GitHub account name');
  }
  return json({ action, manifest: JSON.stringify(appManifest(env, { name: body.name })) });
}

/**
 * PUT /api/kb/github/installation `{ id, approved }`: allows an installation of the app, so
 * that agents read its repositories, or no longer allows it. For the admin team.
 */
async function githubInstallation(env, me, body) {
  if (!isAdmin(me)) {
    return json({ error: 'the admin team allows installations' }, 403);
  }
  if (typeof body.approved !== 'boolean' || !Number(body.id)) {
    return bad('give an installation id and approved: true or false');
  }
  const app = await currentApp(env);
  if (!app) {
    return json({ error: 'there is no GitHub App yet' }, 409);
  }
  forgetGithub();
  const by = me.email || String(me.id);
  const done = await approveInstallation(env, app, body.id, body.approved, by);
  if (!done) {
    return json({ error: 'the app has no such installation' }, 404);
  }
  if (body.approved) {
    // A request to install it there is settled (src/githubrequests.js).
    await closeInstalled(env, [done.account]);
  }
  console.log(JSON.stringify({
    route: 'kb',
    github: body.approved ? 'installation allowed' : 'installation revoked',
    installation: done.id,
    by: me.id,
  }));
  return json({ ok: true, installations: await installationsWithApprovals(env, app) });
}

/** GET /api/kb/github/created?code&state: GitHub created the app; keep it, then install it. */
async function githubCreated(env, me, url) {
  if (!isAdmin(me)) {
    return text('Only the admin team creates the GitHub App.\n', 403);
  }
  if (!await checkState(env, url.searchParams.get('state'), me.id, 'github-app')) {
    return text('This link expired or was not started here. Start again from the'
      + ' tools and MCP servers of a team.\n', 400);
  }
  try {
    const app = await createApp(env, url.searchParams.get('code'), me.email || String(me.id));
    forgetGithub();
    console.log(JSON.stringify({
      route: 'kb', github: 'app created', app: app.id, by: me.id,
    }));
    return new Response(null, {
      status: 302,
      headers: { location: `https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new` },
    });
  } catch (e) {
    return text(`GitHub did not create the app: ${e.message}\n`, 502);
  }
}

/**
 * A server's URL without what may carry a credential (user info, the query, the fragment), for
 * whoever only looks at it; null when it does not parse.
 */
export function bareUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return null;
  }
}

/**
 * A server as a member of its team sees it, read-only: its URL bare (see bareUrl), also where
 * an error repeats it.
 */
function readOnly(server) {
  const bare = bareUrl(server.url) || '';
  const mask = (s) => (s && server.url ? String(s).split(server.url).join(bare) : s);
  return {
    ...server,
    url: bare,
    checkError: mask(server.checkError),
    ...(server.oauth ? { oauth: { ...server.oauth, error: mask(server.oauth.error) } } : {}),
  };
}

async function list(env, me, repo) {
  const owner = await ownerOf(env, me, repo, { read: true });
  if (!owner) {
    return json({ error: NO_BASE }, 404);
  }
  // Asked together: /api/* sends the reads of one tick to D1 as one batch (src/d1batch.js).
  const [servers, may, globals] = await Promise.all([
    env.DB.prepare(`SELECT * FROM mcp_servers WHERE scope = ? AND slug = ?
      ORDER BY name`).bind(owner.scope, owner.slug).all()
      .then(({ results }) => Promise.all((results || []).map((r) => shown(env, r)))),
    mayManage(env, me, owner.scope, owner.slug),
    globalsView(env, me, owner),
  ]);
  return json({
    repo,
    // Whether `me` changes them; a member of the team only looks, at bare URLs.
    may,
    servers: may ? servers : servers.map(readOnly),
    globals,
  });
}

async function create(env, me, body) {
  const owner = await ownerOf(env, me, body.repo);
  if (!owner) {
    return json({ error: NO_BASE }, 404);
  }
  const { scope, slug } = owner;
  const { fields, error } = await fieldsFrom(env, { headers: {}, ...body }, {});
  if (error) {
    return bad(error);
  }
  if (await env.DB.prepare('SELECT 1 FROM mcp_servers WHERE scope = ? AND slug = ? AND name = ?')
    .bind(scope, slug, fields.name).first()) {
    return json({ error: `there is a server named ${fields.name} here already` }, 409);
  }
  const row = await env.DB.prepare(`INSERT INTO mcp_servers (scope, slug, name, url, description,
      headers, header_names, allow, enabled, auth, oauth, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).bind(
    scope,
    slug,
    fields.name,
    fields.url,
    fields.description,
    fields.headers ?? null,
    fields.header_names ?? null,
    fields.allow,
    fields.enabled,
    fields.auth,
    fields.oauth ?? null,
    me.email || String(me.id),
    new Date().toISOString(),
  ).first();
  const checked = await check(env, row.id);
  console.log(JSON.stringify({
    route: 'kb', mcp: 'added', id: row.id, scope, auth: fields.auth, by: me.id,
  }));
  return json({ ok: true, ...checked, server: await shown(env, await byId(env, row.id)) });
}

async function update(env, me, body) {
  const current = await byId(env, body.id);
  if (!current) {
    return json({ error: 'no such server' }, 404);
  }
  if (!await mayManage(env, me, current.scope, current.slug)) {
    return json({ error: 'no such server' }, 404);
  }
  const { fields, error } = await fieldsFrom(env, body, current);
  if (error) {
    return bad(error);
  }
  if (fields.name !== current.name && await env.DB.prepare(`SELECT 1 FROM mcp_servers
    WHERE scope = ? AND slug = ? AND name = ?`).bind(current.scope, current.slug, fields.name).first()) {
    return json({ error: `there is a server named ${fields.name} here already` }, 409);
  }
  const headers = 'headers' in fields;
  await env.DB.prepare(`UPDATE mcp_servers SET name = ?, url = ?, description = ?, allow = ?,
      enabled = ?, auth = ?, headers = CASE WHEN ? THEN ? ELSE headers END,
      header_names = CASE WHEN ? THEN ? ELSE header_names END, updated_by = ?, updated_at = ?
    WHERE id = ?`).bind(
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
    me.email || String(me.id),
    new Date().toISOString(),
    current.id,
  ).run();
  if (fields.oauthReset) {
    // The grant is of no use any more: forgotten, then revoked where the server can.
    await resetOauth(env, current.id, fields.oauth);
  }
  // Turning a server on or off, or a new URL or credentials, is worth checking again.
  const again = fields.enabled && (headers || fields.oauthReset || fields.url !== current.url
    || !current.enabled);
  const checked = again ? await check(env, current.id) : {};
  return json({ ok: true, ...checked, server: await shown(env, await byId(env, current.id)) });
}

async function remove(env, me, body) {
  const current = await byId(env, body.id);
  if (!current) {
    return json({ error: 'no such server' }, 404);
  }
  if (!await mayManage(env, me, current.scope, current.slug)) {
    return json({ error: 'no such server' }, 404);
  }
  if (current.auth === 'oauth' && current.oauth_by) {
    await disconnect(env, current, me.email || String(me.id)).catch(() => {});
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM mcp_server_switches WHERE server_id = ?').bind(current.id),
    env.DB.prepare('DELETE FROM mcp_servers WHERE id = ?').bind(current.id),
  ]);
  return json({ ok: true, deleted: current.id });
}

/**
 * PUT /api/kb/mcp/channel `{ id, channel, enabled }`: turns a server on or off in one channel
 * of its knowledge base (`enabled: null`: the channel follows the server's switch again), for
 * whoever manages the server and the team that owns the channel. A server nobody checked yet is
 * checked when it goes on.
 */
async function switchChannel(env, me, body) {
  const { enabled } = body;
  if (enabled !== null && typeof enabled !== 'boolean') {
    return bad('give enabled: true or false (or null, for the channel to follow the server)');
  }
  const current = await byId(env, body.id);
  if (!current || !await mayManage(env, me, current.scope, current.slug)) {
    return json({ error: 'no such server' }, 404);
  }
  const channel = String(body.channel || '');
  const owner = channel && await channelOwner(env, channel);
  // One of this knowledge base's channels (as GET /api/kb/channels lists them), with an agent.
  if (!owner || owner.kind !== 'channel' || !managesTeam(me, owner.team)
    || owner[current.scope === 'team' ? 'team' : 'org'] !== current.slug) {
    return json({ error: 'no such channel' }, 404);
  }
  const by = me.name || me.email || String(me.id);
  const at = new Date().toISOString();
  if (enabled === null) {
    await env.DB.prepare('DELETE FROM mcp_server_switches WHERE server_id = ? AND channel = ?')
      .bind(current.id, channel).run();
  } else {
    await env.DB.prepare(`INSERT INTO mcp_server_switches (server_id, channel, enabled,
        changed_by, changed_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (server_id, channel) DO UPDATE SET enabled = excluded.enabled,
        changed_by = excluded.changed_by, changed_at = excluded.changed_at`)
      .bind(current.id, channel, enabled ? 1 : 0, by, at).run();
  }
  const checked = enabled && !current.checked_at ? await check(env, current.id) : {};
  console.log(JSON.stringify({
    route: 'kb', mcp: 'channel', id: current.id, team: owner.team, enabled, by: me.id,
  }));
  return json({
    ok: true,
    ...checked,
    channel,
    switch: enabled === null ? null : { enabled, by, at },
    server: await shown(env, await byId(env, current.id)),
  });
}

async function recheck(env, me, body) {
  const current = await byId(env, body.id);
  if (!current) {
    return json({ error: 'no such server' }, 404);
  }
  if (!await mayManage(env, me, current.scope, current.slug)) {
    return json({ error: 'no such server' }, 404);
  }
  const checked = await check(env, current.id);
  return json({ ok: true, ...checked, server: await shown(env, await byId(env, current.id)) });
}

// ---- OAuth sign-ins ------------------------------------------------------------------------

/** A server `me` manages that signs in with OAuth, by id; else an error response. */
async function oauthServer(env, me, id) {
  const current = await byId(env, id);
  if (!current || !await mayManage(env, me, current.scope, current.slug)) {
    return { error: json({ error: 'no such server' }, 404) };
  }
  if (current.auth !== 'oauth') {
    return { error: bad(`${current.name} sends request headers; it has no OAuth sign-in`) };
  }
  return { current };
}

/** POST /api/kb/mcp/oauth/start `{ id }`: where to send the browser to sign in. */
async function oauthStart(env, me, body) {
  const { current, error } = await oauthServer(env, me, body.id);
  if (error) {
    return error;
  }
  try {
    const authorizationUrl = await beginSignIn(env, current, me.id);
    console.log(JSON.stringify({
      route: 'kb', mcp: 'oauth start', id: current.id, by: me.id,
    }));
    return json({ ok: true, authorizationUrl });
  } catch (e) {
    console.log(JSON.stringify({
      route: 'kb', mcp: 'oauth start failed', id: current.id, error: String(e.message).slice(0, 200),
    }));
    return json({ error: `${current.name}: ${e.message}` }, 502);
  }
}

/**
 * GET /api/kb/mcp/oauth/callback?code&state&iss (or ?error): the authorization server sent the
 * browser back. Keeps the grant, lists the tools, and goes back to the editor, saying how it went.
 */
async function oauthCallback(env, me, url) {
  const row = await serverForState(env, url.searchParams.get('state'));
  if (!row) {
    // The same callback finishes FluffyJaws' sign-in (the one redirect URI of its Okta client).
    const grant = await grantForState(env, url.searchParams.get('state'));
    if (grant && isAdmin(me)) {
      return globalCallback(env, me, url, grant);
    }
  }
  if (!row || !await mayManage(env, me, row.scope, row.slug)) {
    return text('This sign-in expired or was not started here. Connect the server again from the'
      + ' tools and MCP servers of its team or customer.\n', 400);
  }
  const back = (q) => new Response(null, {
    status: 302,
    headers: {
      location: repoHref(repoName(row.scope, row.slug), { section: 'mcp', query: q }),
      'cache-control': 'no-store',
    },
  });
  const by = me.email || String(me.id);
  try {
    await finishSignIn(env, row, { id: me.id, label: by }, Object.fromEntries(url.searchParams));
  } catch (e) {
    console.log(JSON.stringify({
      route: 'kb', mcp: 'oauth failed', id: row.id, error: String(e.message).slice(0, 200),
    }));
    return back({ mcp_error: `${row.name}: ${e.message}` });
  }
  await check(env, row.id);
  console.log(JSON.stringify({
    route: 'kb', mcp: 'oauth connected', id: row.id, by: me.id,
  }));
  return back({ mcp_connected: String(row.id) });
}

/** POST /api/kb/mcp/oauth/disconnect `{ id }`: revokes the grant where it can, and forgets it. */
async function oauthDisconnect(env, me, body) {
  const { current, error } = await oauthServer(env, me, body.id);
  if (error) {
    return error;
  }
  await disconnect(env, current, me.email || String(me.id));
  console.log(JSON.stringify({
    route: 'kb', mcp: 'oauth disconnected', id: current.id, by: me.id,
  }));
  return json({ ok: true, server: await shown(env, await byId(env, current.id)) });
}

/** Routes `/api/kb/mcp*` and `/api/kb/github/*`; null for other paths. */
export async function mcpAdmin(request, env, url, me) {
  if (url.pathname !== '/api/kb/mcp' && !url.pathname.startsWith('/api/kb/mcp/')
    && !url.pathname.startsWith('/api/kb/github/')) {
    return null;
  }
  const body = request.method === 'GET' ? {} : await request.json().catch(() => ({}));
  switch (`${request.method} ${url.pathname}`) {
    case 'PUT /api/kb/mcp/global': return switchGlobal(env, me, body);
    case 'POST /api/kb/mcp/global/check': return checkGlobal(env, me, body);
    case 'POST /api/kb/mcp/global/connect': return connectGlobal(env, me, body);
    case 'POST /api/kb/mcp/global/disconnect': return disconnectGlobal(env, me, body);
    case 'POST /api/kb/github/manifest': return githubManifest(env, me, body);
    case 'GET /api/kb/github/created': return githubCreated(env, me, url);
    case 'PUT /api/kb/github/installation': return githubInstallation(env, me, body);
    case 'GET /api/kb/mcp': return list(env, me, url.searchParams.get('repo'));
    case 'POST /api/kb/mcp': return create(env, me, body);
    case 'PUT /api/kb/mcp': return update(env, me, body);
    case 'DELETE /api/kb/mcp': return remove(env, me, body);
    case 'POST /api/kb/mcp/check': return recheck(env, me, body);
    case 'PUT /api/kb/mcp/channel': return switchChannel(env, me, body);
    case 'POST /api/kb/mcp/oauth/start': return oauthStart(env, me, body);
    case `GET ${CALLBACK_PATH}`: return oauthCallback(env, me, url);
    case 'POST /api/kb/mcp/oauth/disconnect': return oauthDisconnect(env, me, body);
    default: return json({ error: 'not found' }, 404);
  }
}
