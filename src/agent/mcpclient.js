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
  Client, SdkError, SdkErrorCode, StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/client/validators/cf-worker';
import { unseal } from '../post.js';
import { globalConnection, globalServersFor } from './globals.js';
import { NOT_CONNECTED, oauthAuthProvider } from './mcpoauth.js';
import { isPersonal, personalConnection, personalServersFor } from './personal.js';
import { REFERER, threadReferer } from './referer.js';

/**
 * The MCP servers configured for a team or an org (`mcp_servers`, migration 0023), and the
 * global ones turned on for the team or the channel (src/agent/globals.js), and talking to
 * them: Streamable HTTP with the official client, request headers (credentials) from D1,
 * sealed with TOKEN_KEY, or an OAuth grant someone connected (src/agent/mcpoauth.js). Used by
 * the thread agents (src/agent/mcp.js) and by the knowledge-base editor's check
 * (src/mcpadmin.js).
 *
 * A call from a thread's agent tells a server of `mcp_servers` which thread it is for: the
 * runtime sets `Referer: <the thread's address in the inbox>` (src/agent/referer.js) last, over
 * the headers the team configured (a copy of theirs is dropped), never from what the model gives,
 * so a server can keep each thread to its own data. Not to global servers, nor in the editor's
 * check or from a knowledge-base agent, which work for no thread.
 *
 * No standing connection: the client's GET stream for server-sent notifications is answered
 * with 405 (no stream) right here, so a Durable Object with a client is not kept awake by it.
 */

export const CLIENT_INFO = { name: 'opspile-agent', version: '1.0.0' };

/**
 * `headers` (a server's own) with REFERER set to thread `thread`'s address (threadReferer), or
 * without one for no thread: a configured one in any case is dropped, as fetch would join it to
 * ours. Throws when the thread cannot be named (no PUBLIC_ORIGIN, or a key that is not one), so
 * the call fails rather than go without it.
 */
export function withThread(env, headers, thread, server) {
  const own = Object.fromEntries(Object.entries(headers || {})
    .filter(([name]) => name.toLowerCase() !== REFERER.toLowerCase()));
  if (!thread) {
    return own;
  }
  let referer;
  try {
    referer = threadReferer(env, thread);
  } catch (e) {
    throw new Error(`not calling ${server || 'the MCP server'}: ${e.message}`);
  }
  return { ...own, [REFERER]: referer };
}

export const MAX_TOOLS = 200;
const CONNECT_TIMEOUT_MS = 15_000;
// How long a tool call may go without a word from its server (a progress notification is one),
// and how long it may take at all: less than a codemode script's 5 minutes (SCRIPT_TIMEOUT_MS in
// src/agent/agent.js), so that a call too slow ends with its own error, not the script's.
export const CALL_TIMEOUT_MS = 120_000;
export const MAX_CALL_MS = 280_000;

// A server granted to thread ?n (src/toolrequests.js), until ?n+1, on top of its switches.
const GRANTED = (n) => `EXISTS (SELECT 1 FROM tool_requests g WHERE g.thread = ?${n}
  AND g.kind = 'server' AND g.name = CAST(s.id AS TEXT) AND g.status = 'granted'
  AND g.expires_at > ?${n + 1})`;

/**
 * The servers of a team and an org on in channel `channelId` (its own switch, else the server's)
 * or granted to the thread `key` in its sidebar (src/toolrequests.js), team first, then the org's,
 * then another team's granted to the thread (only a grant gives one: its own switches are for its
 * team's channels), then the global servers on for the team or the channel (and for its platform,
 * `source`), or granted, then the personal servers granted to the thread by their owners
 * (src/agent/personal.js: never on by a switch); without their headers. Never another org's.
 */
export async function serversFor(env, {
  team, org, channelId, source, key,
}) {
  const { results } = await env.DB.prepare(`SELECT s.id, s.scope, s.slug, s.name, s.url,
      s.description, s.allow, s.updated_at FROM mcp_servers s
      LEFT JOIN mcp_server_switches w ON w.server_id = s.id AND w.channel = ?1
    WHERE (((s.scope = 'team' AND s.slug = ?2) OR (s.scope = 'org' AND s.slug = ?3))
        AND (COALESCE(w.enabled, s.enabled) = 1 OR ${GRANTED(4)}))
      OR (s.scope = 'team' AND s.slug != ?2 AND ${GRANTED(4)})
    ORDER BY CASE WHEN s.scope = 'team' AND s.slug = ?2 THEN 0 WHEN s.scope = 'org' THEN 1
      ELSE 2 END, s.name`)
    .bind(channelId || '', team || '', org || '', key || '', new Date().toISOString()).all();
  return [...(results || []), ...await globalServersFor(env, {
    team, channelId, source, key,
  }), ...await personalServersFor(env, key)];
}

/**
 * One server with its request headers, unsealed, or for an OAuth server the `authProvider`
 * that gives the transport its tokens; null when it is gone or off: for the agent of thread
 * `thread`, filed under `team` and `org`, a server of theirs on in its channel `channelId` (its
 * own switch, else the server's), or one granted to the thread (another team's only so: its
 * switches are for its own team's channels), never another org's; with `anywhere` (the editor's
 * check), one on in any channel. Throws for an OAuth server nobody connected, or whose grant
 * stopped working. With `thread`, and not `anywhere`, its headers end with REFERER, the
 * thread's address (withThread), another team's server granted to the thread included. A personal
 * server (`personal:…`, src/agent/personal.js) only where it is granted to `thread` (`anywhere`:
 * its owner's own check), with the thread's address for one of their server rows.
 */
export async function serverWithHeaders(env, id, {
  fetch: fetchFn, channelId, thread, team, org, anywhere = false,
} = {}) {
  if (String(id).startsWith('global:')) {
    return globalConnection(env, id);
  }
  if (isPersonal(id)) {
    const p = await personalConnection(env, id, { thread, fetch: fetchFn, anywhere });
    if (!p) {
      return null;
    }
    const { referer, ...server } = p;
    const from = anywhere ? null : thread;
    return referer ? { ...server, headers: withThread(env, server.headers, from, server.name) }
      : server;
  }
  const row = await env.DB.prepare(`SELECT id, scope, slug, name, url, headers, auth, oauth_by,
      oauth_error, updated_at FROM mcp_servers s WHERE id = ?1
      AND ((((s.scope = 'team' AND s.slug = ?6) OR (s.scope = 'org' AND s.slug = ?7))
        AND COALESCE((SELECT w.enabled FROM mcp_server_switches w WHERE w.server_id = s.id
          AND w.channel = ?2), s.enabled) = 1)
      OR (?3 = 1 AND (s.enabled = 1 OR EXISTS (SELECT 1 FROM mcp_server_switches w
        WHERE w.server_id = s.id AND w.enabled = 1)))
      OR ${GRANTED(4)})
      AND (?3 = 1 OR s.scope = 'team' OR s.slug = ?7)`)
    .bind(
      id,
      channelId || '',
      anywhere ? 1 : 0,
      thread || '',
      new Date().toISOString(),
      team || '',
      org || '',
    ).first();
  if (!row) {
    return null;
  }
  const from = anywhere ? null : thread;
  if (row.auth === 'oauth') {
    if (!row.oauth_by || row.oauth_error) {
      throw new Error(row.oauth_error || NOT_CONNECTED);
    }
    return {
      ...row,
      headers: withThread(env, {}, from, row.name),
      authProvider: oauthAuthProvider(env, row.id, fetchFn ? { fetch: fetchFn } : {}),
    };
  }
  const own = row.headers ? JSON.parse(await unseal(env, row.headers)) : {};
  return { ...row, headers: withThread(env, own, from, row.name) };
}

/** The tool names a server's `allow` lets agents call; null for all of them. */
export function allowList(allow) {
  const names = String(allow || '').split(/[\s,]+/).filter(Boolean);
  return names.length ? new Set(names) : null;
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000} s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** fetch for the transport: no standing GET stream, everything else as is. */
function noStream(fetchFn) {
  return (url, init = {}) => {
    if (String(init.method || 'GET').toUpperCase() === 'GET') {
      return Promise.resolve(new Response(null, { status: 405 }));
    }
    return fetchFn(url, init);
  };
}

/**
 * A connected client for `{ url, headers, authProvider?, fetch? }`. A server's own `fetch` wins
 * over the one given: only a global server's connection has one (src/agent/globals.js), to reach
 * it through a service binding; a row of `mcp_servers` never does.
 */
export async function connect(server, { fetch: fetchFn = globalThis.fetch } = {}) {
  const client = new Client(CLIENT_INFO, {
    jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
  });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    fetch: noStream(server.fetch || fetchFn),
    requestInit: { headers: server.headers || {} },
    ...(server.authProvider ? { authProvider: server.authProvider } : {}),
  });
  await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, `connecting to ${server.name || server.url}`);
  return client;
}

/** Every tool of a connected server, up to MAX_TOOLS. */
export async function listTools(client) {
  const tools = [];
  let cursor;
  do {
    // eslint-disable-next-line no-await-in-loop
    const page = await withTimeout(client.listTools(cursor ? { cursor } : {}), CONNECT_TIMEOUT_MS, 'listing tools');
    tools.push(...(page.tools || []));
    cursor = page.nextCursor;
  } while (cursor && tools.length < MAX_TOOLS);
  return tools.slice(0, MAX_TOOLS);
}

/**
 * Connects, lists the tools and disconnects: `{ tools, instructions, server }` (the server's
 * name and version as it reports them), or `{ error }`.
 */
export async function probe(server, options = {}) {
  let client;
  try {
    client = await connect(server, options);
    const tools = await listTools(client);
    const version = client.getServerVersion() || {};
    return {
      tools,
      instructions: client.getInstructions() || null,
      server: { name: version.name || null, version: version.version || null },
    };
  } catch (e) {
    return { error: e.message || String(e) };
  } finally {
    await client?.close().catch(() => {});
  }
}

/** A call's timeout as what it is: opspile stopped waiting, the server did not refuse. */
function timedOut(e, name) {
  if (!(e instanceof SdkError) || e.code !== SdkErrorCode.RequestTimeout || !e.data) {
    return e;
  }
  const { timeout, maxTotalTimeout } = e.data;
  const what = maxTotalTimeout
    ? `${name} was still working after ${Math.round(maxTotalTimeout / 1000)} s`
    : `${name} sent nothing for ${Math.round(timeout / 1000)} s`;
  return new Error(`${what}, so opspile stopped waiting and cancelled it: that is opspile's limit for one call, not the server's`, { cause: e });
}

/**
 * Calls one tool on a connected client. It may go `timeoutMs` without a word from the server,
 * and take `maxMs` at most: the request carries a progress token, so each progress notification
 * the server sends about it gives it `timeoutMs` again, but a timer of its own ends it `maxMs`
 * after it began, whatever the server said. Both cancel it at the server
 * (docs/models/McpCall.tla). Not the SDK's `maxTotalTimeout`: it is looked at only when progress
 * comes, and then fails the call without telling the server.
 */
export async function callTool(client, name, args, signal, {
  timeoutMs = CALL_TIMEOUT_MS, maxMs = MAX_CALL_MS,
} = {}) {
  const max = Math.max(timeoutMs, maxMs);
  const stop = new AbortController();
  const forward = () => stop.abort(signal.reason);
  if (signal?.aborted) {
    forward();
  } else {
    signal?.addEventListener('abort', forward, { once: true });
  }
  const deadline = setTimeout(() => stop.abort(new SdkError(
    SdkErrorCode.RequestTimeout,
    'Maximum total timeout exceeded',
    { maxTotalTimeout: max },
  )), max);
  try {
    return await client.callTool({ name, arguments: args || {} }, {
      signal: stop.signal,
      timeout: timeoutMs,
      onprogress: () => {},
      resetTimeoutOnProgress: true,
    });
  } catch (e) {
    throw timedOut(e, name);
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', forward);
  }
}
