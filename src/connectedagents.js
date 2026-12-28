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
 * Your connected agents: the agents outside the inbox (MCP clients of `/mcp`) that a person let
 * act as them, which they see and disconnect in their menu (ui/menu.js, **Your connected
 * agents**). Not the MCP servers the inbox's own thread agents call for them (src/personaladmin.js,
 * **Your tools for agents**).
 *
 * Each is a row of `oauth_connections`, which src/oauth.js makes when they approve, and which the
 * code, the device sign-in and the tokens of that approval belong to (docs/ARCHITECTURE.md,
 * "Connected agents"; docs/models/AgentConnection.tla).
 */

import { inboxHref } from './address.js';
import { json } from './http.js';

/** How long an access token lives, in seconds. */
export const ACCESS_TTL = 60 * 60;

/** The address that opens the list, in the inbox. */
export const CONNECTED_AGENTS = inboxHref({ hash: { 'connected-agents': '' } });

const iso = (t) => new Date(t).toISOString();

/** Where a sign-in was started, in words; null where that is not known. */
export function placeOf({ city, country }) {
  if (country === 'T1') {
    return 'the Tor network';
  }
  let name = null;
  try {
    name = country && country !== 'XX' ? new Intl.DisplayNames(['en'], { type: 'region' }).of(country) : null;
  } catch {
    name = country;
  }
  return [city, name].filter(Boolean).join(', ') || null;
}

/** The hosts a client registered to send its keys to. */
const hostsOf = (uris) => [...new Set(JSON.parse(uris).map((u) => new URL(u).host))];

/**
 * A connection as its person sees it: what the client calls itself, and what the inbox knows.
 *
 * When it was last used is what its tokens say, without a write for each request. A client gets a
 * new access token at least every hour it works, and none works for longer. So with one in the last
 * hour it was `active` then, and else it did nothing since that token ran out (`quietSince`).
 */
function shownConnection(row, now) {
  const until = row.issued_at && Date.parse(row.issued_at) + ACCESS_TTL * 1000;
  const quiet = until && until <= now;
  return {
    id: row.id,
    name: row.name,
    // redirect (its key went to `host`), device (a code typed, started from `place`), or null: from
    // before connections were kept, so only the hosts its client registered are known.
    via: row.via,
    ...(row.via === 'redirect' ? { host: row.host } : {}),
    ...(row.via === 'device' ? { place: placeOf(row) } : {}),
    ...(row.via ? {} : { hosts: hostsOf(row.redirect_uris) }),
    // The approval; without `via`, then or earlier.
    since: row.created_at,
    // `waiting`: approved, and its key not fetched yet.
    state: (!until && 'waiting') || (quiet ? 'quiet' : 'active'),
    quietSince: quiet ? iso(until) : null,
  };
}

/** `person`'s connections that still work, the latest used first. */
async function listConnections(env, person, now) {
  const at = iso(now);
  const live = (table) => `EXISTS (SELECT 1 FROM ${table} x WHERE x.connection = c.id AND x.expires_at > ?)`;
  const { results } = await env.DB.prepare(`SELECT c.id, c.via, c.host, c.city, c.country,
      c.created_at, o.name, o.redirect_uris,
      (SELECT MAX(t.created_at) FROM oauth_tokens t WHERE t.connection = c.id) AS issued_at
    FROM oauth_connections c JOIN oauth_clients o ON o.id = c.client
    WHERE c.person = ?
      AND (${live('oauth_tokens')} OR ${live('oauth_codes')} OR ${live('oauth_devices')})
    ORDER BY COALESCE(issued_at, c.created_at) DESC, c.id`).bind(person, at, at, at).all();
  return results.map((row) => shownConnection(row, now));
}

/**
 * Ends `person`'s connection `id`: its tokens go with its row, the access tokens too. So does
 * whatever else they approved for that client and it has not redeemed yet, as a second approval may
 * be the one they mean to take back. False where they have no such connection.
 */
async function endConnection(env, person, id) {
  const pending = (table, which = 'TRUE') => env.DB.prepare(`DELETE FROM ${table}
    WHERE ${which} AND person = ? AND client = (SELECT client FROM oauth_connections
      WHERE id = ? AND person = ?)`).bind(person, id, person);
  const [, , ended] = await env.DB.batch([
    pending('oauth_codes'),
    pending('oauth_devices', 'approved = 1'),
    env.DB.prepare('DELETE FROM oauth_connections WHERE id = ? AND person = ? RETURNING id')
      .bind(id, person),
  ]);
  return ended.results.length > 0;
}

/**
 * `/api/me/connected-agents`, null for another path: `GET` lists the agents that act as the person
 * signed in, `DELETE { id }` disconnects one. Always their own: while an admin views the inbox as
 * someone else, `me` is that person, and the admin's stay the ones listed and ended.
 */
export async function connectedAgents(request, env, url, me, now = Date.now()) {
  if (url.pathname !== '/api/me/connected-agents') {
    return null;
  }
  const person = me.readonly ? me.viewer?.id : me.id;
  if (!person) {
    return json({ error: 'read-only while viewing as someone else' }, 403);
  }
  if (request.method === 'GET') {
    return json({ agents: await listConnections(env, person, now) });
  }
  if (request.method !== 'DELETE') {
    return json({ error: 'GET or DELETE' }, 405);
  }
  const { id } = await request.json().catch(() => null) || {};
  if (!await endConnection(env, person, String(id || ''))) {
    return json({ error: 'You have no such connected agent.' }, 404);
  }
  console.log(JSON.stringify({ route: 'me', agent: 'disconnected', by: person }));
  return json({ ok: true, disconnected: id });
}
