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

import { REFERER } from './agent/referer.js';
import { openOauth } from './agent/mcpoauth.js';
import { seal } from './post.js';

/**
 * The fields of an agents' MCP server as a page gives them, checked: a team's or a customer's
 * (src/mcpadmin.js) or a person's own (src/personaladmin.js). Header values and an OAuth client's
 * secret are sealed with TOKEN_KEY here, and never come back.
 */

const NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
// The thread an agent calls for is named in the Referer, by opspile (src/agent/referer.js).
const RESERVED = new Set(['host', 'content-length', 'content-type', 'accept', 'mcp-session-id',
  'mcp-protocol-version', 'connection', 'cookie', REFERER.toLowerCase()]);
const MAX_HEADERS = 10;
const MAX_VALUE = 4096;
const MAX_TEXT = 500;

export const clean = (v, n = MAX_TEXT) => String(v ?? '').trim().slice(0, n);

/** `{ name: value }` from the request: an object, or `[{ name, value }]`. */
export function headersFrom(input) {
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
export async function fieldsFrom(env, body, current) {
  const f = {
    name: body.name !== undefined ? clean(body.name, 32).toLowerCase() : current.name,
    url: body.url !== undefined ? clean(body.url) : current.url,
    description: body.description !== undefined
      ? (clean(body.description) || null) : (current.description ?? null),
    allow: body.allow !== undefined
      ? clean(body.allow, 4000).split(/[\s,]+/).filter(Boolean).join(', ') || null
      : (current.allow ?? null),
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
