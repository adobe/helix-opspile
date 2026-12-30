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
 * The OAuth 2.1 authorization server for MCP clients (`/mcp`).
 *
 * Any client may register itself (RFC 7591), with any https redirect URI (or a localhost /
 * loopback one): there is no list of allowed vendors. Instead the person decides: the
 * consent page, behind Cloudflare Access like the inbox, shows who asks and, in large
 * type, the host the grant is sent to. Codes are single-use, bound to the client, the
 * redirect URI and a PKCE S256 challenge, and live five minutes.
 *
 * A machine without a browser signs in with the device flow (RFC 8628): it shows a short code,
 * which the person types on a page behind Access (`devicePage`), and polls for its tokens. No
 * host names the asker there, so the page says what approving a stranger's code would do, and
 * when and roughly from where this one was started. On only where `DEVICE_LIMIT` is bound: it
 * keeps codes from being guessed.
 *
 * Tokens are random; D1 stores only their SHA-256. An access token lives an hour, a
 * refresh token 30 days and is rotated on use. A token is worth what its person is worth
 * now: the person and their teams are looked up on every request.
 *
 * Each approval makes a connection (`oauth_connections`), which its code or device sign-in and
 * then its tokens belong to, through every refresh. It is what a person sees in their list of
 * connected agents, and ends there (src/connectedagents.js): the row goes, and all of it with it.
 * What a client redeems and the tokens it gets for it change in one batch (`redeem`), so that no
 * disconnect comes between the two and misses both.
 */

import { ACCESS_TTL, CONNECTED_AGENTS, placeOf } from './connectedagents.js';
import { BUSY_RETRY_AFTER, overloaded } from './d1batch.js';
import { json, text } from './http.js';
import { assemble, spectrumColor } from './pagecore.js';

const CODE_TTL = 5 * 60;
const REFRESH_TTL = 30 * 24 * 60 * 60;
const MAX_URIS = 10;
export const SCOPE = 'opspile';

/** The device flow's grant type (RFC 8628). */
export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const DEVICE_TTL = 10 * 60;
const DEVICE_INTERVAL = 5;
// A user code is eight of these twenty letters (RFC 8628 6.1): 34 bits, no vowels, so no words,
// and nothing to mix up with a digit.
const USER_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
const USER_LENGTH = 8;

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s) => b64url(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const iso = (now, s) => new Date(now + s * 1000).toISOString();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const originOf = (request, env) => String(env.PUBLIC_ORIGIN || new URL(request.url).origin)
  .replace(/\/+$/, '');

const oauthError = (error, description, status = 400) => json({
  error, error_description: description,
}, status);

const cors = (res) => {
  res.headers.set('access-control-allow-origin', '*');
  res.headers.set('access-control-allow-headers', 'authorization, content-type, mcp-protocol-version');
  res.headers.set('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.headers.set('cache-control', 'no-store');
  return res;
};

/** A POST's fields, from JSON or a form. */
async function fieldsOf(request) {
  const type = request.headers.get('content-type') || '';
  return type.includes('json') ? await request.json().catch(() => null) || {}
    : Object.fromEntries(await request.formData().catch(() => new FormData()));
}

/** Whether machines without a browser may sign in: only where guessing is limited. */
const deviceOn = (env) => Boolean(env.DEVICE_LIMIT);

/** The grants a client with these redirect URIs has: without any, no authorization code. */
const grantsOf = (env, uris) => [
  ...(uris.length ? ['authorization_code'] : []),
  'refresh_token',
  ...(deviceOn(env) ? [DEVICE_GRANT] : []),
];

/**
 * Whether a client may register this redirect URI: https anywhere, or http on the user's
 * own machine (localhost, 127.0.0.1, [::1]); no fragments, no credentials.
 */
export function redirectAllowed(uri) {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) {
    return false;
  }
  if (u.protocol === 'https:') {
    return true;
  }
  return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
}

/** Loopback redirect URIs match on any port (RFC 8252 7.3); others exactly. */
export function redirectMatches(registered, given) {
  if (registered === given) {
    return true;
  }
  try {
    const a = new URL(registered);
    const b = new URL(given);
    const loop = ['localhost', '127.0.0.1', '[::1]'];
    return a.protocol === 'http:' && loop.includes(a.hostname) && a.hostname === b.hostname
      && a.pathname === b.pathname && a.search === b.search && b.protocol === 'http:';
  } catch {
    return false;
  }
}

function metadata(request, env) {
  const origin = originOf(request, env);
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    ...(deviceOn(env) ? { device_authorization_endpoint: `${origin}/oauth/device_authorization` } : {}),
    response_types_supported: ['code'],
    grant_types_supported: grantsOf(env, ['any']),
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [SCOPE],
  };
}

async function register(request, env, now) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return oauthError('invalid_client_metadata', 'expected a JSON object');
  }
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
  // None at all only for a client that asks for the device flow. No redirect URI matches it, so
  // the consent page is never shown for it, and it never gets a code.
  const deviceOnly = !uris.length && deviceOn(env)
    && Array.isArray(body.grant_types) && body.grant_types.includes(DEVICE_GRANT);
  if (!deviceOnly && (!uris.length || uris.length > MAX_URIS || !uris.every(redirectAllowed))) {
    return oauthError('invalid_redirect_uri', 'redirect_uris: 1 to 10 https URIs, or http on localhost');
  }
  const name = String(body.client_name || (deviceOnly ? 'Unnamed client' : new URL(uris[0]).host)).slice(0, 100);
  const id = random(18);
  await env.DB.prepare(`INSERT INTO oauth_clients (id, name, uri, redirect_uris, created_at)
    VALUES (?, ?, ?, ?, ?)`)
    .bind(
      id,
      name,
      body.client_uri ? String(body.client_uri).slice(0, 300) : null,
      JSON.stringify(uris),
      new Date(now).toISOString(),
    ).run();
  return json({
    client_id: id,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: grantsOf(env, uris),
    response_types: uris.length ? ['code'] : [],
    token_endpoint_auth_method: 'none',
  }, 201);
}

async function clientOf(env, id) {
  const c = id && await env.DB.prepare('SELECT * FROM oauth_clients WHERE id = ?').bind(id).first();
  return c ? { ...c, redirect_uris: JSON.parse(c.redirect_uris) } : null;
}

/**
 * The consent page's head, as a page of ui/ has it (README, "Spectrum 2"): Spectrum 2's
 * typefaces, the tokens its stylesheets use, what every page shares (ui/spectrum.css) and its
 * own look (ui/spectrum-consent.css), all inlined where they are named (src/pagecore.js). It
 * has no script: its CSP allows none.
 */
const HEAD = `<!doctype html>
<html lang="en" class="spectrum consent">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect an agent to Enterprise Support</title>
<link rel="icon" href="/favicon.ico">
<meta name="theme-color" content="${spectrumColor('spectrum-background-layer-1-color', 'dark').replace('rgba', 'rgb')}" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="${spectrumColor('spectrum-background-layer-1-color', 'light').replace('rgba', 'rgb')}" media="(prefers-color-scheme: light)">
<link rel="stylesheet" href="spectrum-fonts.css">
<link rel="stylesheet" href="spectrum-tokens.css">
<link rel="stylesheet" href="spectrum.css">
<link rel="stylesheet" href="spectrum-consent.css">
</head>
`;

/** The stylesheets of ui/ the consent page's head names. */
export const CONSENT_STYLES = ['spectrum-fonts.css', 'spectrum.css', 'spectrum-consent.css'];

/**
 * The consent page's head with its stylesheets inlined, built once where the Worker loads
 * (src/pages.js, `CONSENT_HEAD`) and given to `oauth` as `head`.
 *
 * @param {Record<string, string>} files ui/*.css by file name, `CONSENT_STYLES` at least
 */
export const consentHead = (files) => assemble(HEAD, files);

/**
 * A page about connecting a client. Its stylesheets are inline; its typefaces come from Adobe
 * Fonts (ui/spectrum-fonts.css). `formAction` is where its form may go.
 */
function pageResponse(head, main, { formAction = "'self'", status = 200, headers = {} } = {}) {
  if (typeof head !== 'string') {
    throw new Error('no head for the consent page (src/pages.js, CONSENT_HEAD)');
  }
  return new Response(`${head}<body><main>\n${main}\n</main></body></html>`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; font-src https://use.typekit.net; img-src 'self'; form-action ${formAction}; frame-ancestors 'none'`,
      'x-frame-options': 'DENY',
      ...headers,
    },
  });
}

function consentMain({
  client, redirect, person, params, nonce,
}) {
  const { host } = new URL(redirect);
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(host);
  const hidden = Object.entries(params)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  // The address the key goes to is the notice to check before approving; Approve is the accent
  // Button, Deny, which declines, the secondary (outline) one (ui/spectrum.css, `.danger`).
  return `<h1>Connect <q>${esc(client.name)}</q> to Enterprise Support?</h1>
<p>It will act as <b>${esc(person.name || person.email)}</b>: read the inbox of your teams, and
reply, react and resolve as you.</p>
<p>After you approve, the inbox sends the key to:</p>
<div class="host">${esc(host)}</div>
<p class="mute">${local ? 'That is a program on your own computer.' : 'Only approve if you know this site and started connecting it just now.'}
The client named itself; the address above is what counts.</p>
<form method="post" action="/api/oauth/authorize">${hidden}<input type="hidden" name="nonce" value="${esc(nonce)}">
<div class="row"><button class="primary" name="decision" value="approve">Approve</button>
<button class="danger" name="decision" value="deny">Deny</button></div></form>`;
}

/** The consent page's response. */
export function consentResponse({ head, ...page }) {
  // form-action also governs where the POST redirects: the client's callback.
  return pageResponse(head, consentMain(page), { formAction: `'self' ${new URL(page.redirect).origin}` });
}

const back = (redirect, params) => {
  const u = new URL(redirect);
  for (const [k, v] of Object.entries(params)) {
    if (v != null) {
      u.searchParams.set(k, v);
    }
  }
  return new Response(null, { status: 302, headers: { location: u.toString(), 'cache-control': 'no-store' } });
};

/**
 * GET/POST /api/oauth/authorize: behind Access, so the person is known. GET shows the
 * consent page; POST (same origin, with the page's nonce) issues the code.
 */
// The authorize request is carried through the sign-in in the path, not the query: Access
// returns to the path after a Slack (or Microsoft) login but drops the query string.
const CARRY_TTL = 10 * 60 * 1000;
const CONSENT = '/api/oauth/consent/';
const hmac = async (env, data, use = 'oauth-carry') => b64url(await crypto.subtle.sign(
  'HMAC',
  await crypto.subtle.importKey('raw', enc.encode(`${use}|${env.TOKEN_KEY || ''}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
  enc.encode(data),
));
async function carry(env, params, now) {
  const data = b64url(enc.encode(JSON.stringify({ ...params, exp: now + CARRY_TTL })));
  return `${data}.${await hmac(env, data)}`;
}
async function uncarry(env, carried, now) {
  const [data, mac] = String(carried || '').split('.');
  if (!data || !mac || mac !== await hmac(env, data)) {
    return null;
  }
  try {
    const bin = atob(data.replace(/-/g, '+').replace(/_/g, '/'));
    const p = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    return p.exp > now ? p : null;
  } catch {
    return null;
  }
}

/**
 * GET /oauth/authorize: public, so the client's parameters arrive intact. Checks the client
 * and redirect URI, then sends the browser to the consent page under /api (behind Access)
 * with the parameters signed into the path.
 */
async function startAuthorize(request, env, url, now) {
  const p = Object.fromEntries(url.searchParams);
  const client = await clientOf(env, p.client_id);
  const known = client && p.redirect_uri
    && client.redirect_uris.some((r) => redirectMatches(r, p.redirect_uri));
  if (!known) {
    return new Response('Unknown client or redirect URI.\n', { status: 400 });
  }
  const keep = [
    'client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method',
    'state', 'scope', 'resource',
  ];
  const params = Object.fromEntries(keep.filter((k) => p[k] != null).map((k) => [k, String(p[k])]));
  return new Response(null, {
    status: 302,
    headers: {
      location: `${originOf(request, env)}${CONSENT}${await carry(env, params, now)}`,
      'cache-control': 'no-store',
    },
  });
}

/**
 * A form's nonce ties its POST to the page it came from, for this person and what the page is
 * about: no cross-site approval, and none of anything they were not shown.
 */
const NONCE_TTL = 10 * 60 * 1000;
const nonceMac = (env, person, about, t) => sha256(`${env.TOKEN_KEY || ''}|${person.id}|${about}|${t}`);
const nonceFor = async (env, person, about, now) => `${now}.${await nonceMac(env, person, about, now)}`;

/** Whether a POST comes from our own page about `about`, shown to `person` in the last minutes. */
async function fromOurPage(request, env, person, about, nonce, now) {
  const [t, mac] = String(nonce || '').split('.');
  const fresh = Number(t) > now - NONCE_TTL && Number(t) <= now;
  return fresh && request.headers.get('origin') === originOf(request, env)
    && mac === await nonceMac(env, person, about, t);
}

async function authorize(request, env, url, now, who, head) {
  const form = request.method === 'POST' ? Object.fromEntries(await request.formData()) : null;
  let p = form || Object.fromEntries(url.searchParams);
  if (!form && url.pathname.startsWith(CONSENT)) {
    p = await uncarry(env, url.pathname.slice(CONSENT.length), now);
    if (!p) {
      return new Response('This sign-in link has expired. Start connecting again from your app.\n', { status: 400 });
    }
  } else if (!form && !url.searchParams.has('client_id')) {
    return new Response('The sign-in lost its parameters. Start connecting again from your app.\n', { status: 400 });
  }
  const client = await clientOf(env, p.client_id);
  // Without a known client and redirect URI, nothing may be sent anywhere.
  const known = client && p.redirect_uri
    && client.redirect_uris.some((r) => redirectMatches(r, p.redirect_uri));
  if (!known) {
    return new Response('Unknown client or redirect URI.\n', { status: 400 });
  }
  const redirect = p.redirect_uri;
  const fail = (error, description) => back(redirect, {
    error, error_description: description, state: p.state,
  });
  if (p.response_type !== 'code') {
    return fail('unsupported_response_type', 'only code');
  }
  if (!p.code_challenge || p.code_challenge_method !== 'S256') {
    return fail('invalid_request', 'PKCE with S256 is required');
  }
  const person = await who(request);
  if (!person) {
    return fail('access_denied', 'not a member of any ops team');
  }
  const params = {
    client_id: p.client_id,
    redirect_uri: redirect,
    response_type: 'code',
    code_challenge: p.code_challenge,
    code_challenge_method: 'S256',
    state: p.state || '',
    scope: p.scope || SCOPE,
    resource: p.resource || '',
  };
  if (!form) {
    const nonce = await nonceFor(env, person, p.client_id, now);
    return consentResponse({
      head, client, redirect, person, params, nonce,
    });
  }
  if (!await fromOurPage(request, env, person, p.client_id, form.nonce, now)) {
    return new Response('This approval page has expired. Start connecting again.\n', { status: 400 });
  }
  if (form.decision !== 'approve') {
    return fail('access_denied', 'the person declined');
  }
  const code = random();
  const connection = random(18);
  // The connection comes with the approval, not with the tokens: listed, and ended, from now on.
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO oauth_connections (id, client, person, via, host, created_at)
      VALUES (?, ?, ?, 'redirect', ?, ?)`)
      .bind(connection, client.id, person.id, new URL(redirect).host, iso(now, 0)),
    env.DB.prepare(`INSERT INTO oauth_codes (hash, client, person, redirect_uri, challenge,
        scope, resource, expires_at, connection) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        await sha256(code),
        client.id,
        person.id,
        redirect,
        p.code_challenge,
        params.scope,
        params.resource || null,
        iso(now, CODE_TTL),
        connection,
      ),
  ]);
  return back(redirect, { code, state: p.state, iss: originOf(request, env) });
}

/**
 * Redeems what a client shows (a code, a refresh token, a device code): the row of `table` that
 * `row` finds goes, whatever happens next, and where it `fits` too, a new access and refresh token
 * of its connection come. Both are `[condition, ...values]`.
 *
 * One batch, which D1 runs as one transaction. In two steps, a disconnect between them found
 * nothing to delete, and the tokens lived on; and a request that died there signed the client out.
 *
 * @returns {Promise<{ tokens: Response|null, taken: object|null }>} the answer with the tokens, and
 *   the row that went
 */
async function redeem(env, now, table, [row, ...rowValues], [fits, ...fitsValues] = ['TRUE']) {
  const access = random();
  const refresh = random();
  const [issued, { results: [taken = null] }] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO oauth_tokens (hash, kind, client, person, scope, expires_at,
        created_at, connection)
      SELECT new_hash, new_kind, client, person, scope, new_until, ?, connection
      FROM ${table}, (SELECT ? AS new_hash, 'access' AS new_kind, ? AS new_until
        UNION ALL SELECT ?, 'refresh', ?)
      WHERE ${row} AND ${fits} RETURNING kind`)
      .bind(
        iso(now, 0),
        await sha256(access),
        iso(now, ACCESS_TTL),
        await sha256(refresh),
        iso(now, REFRESH_TTL),
        ...rowValues,
        ...fitsValues,
      ),
    env.DB.prepare(`DELETE FROM ${table} WHERE ${row} RETURNING *`).bind(...rowValues),
  ]);
  const tokens = issued.results.length ? json({
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL,
    refresh_token: refresh,
    scope: taken.scope,
  }) : null;
  return { tokens, taken };
}

// The device flow (RFC 8628). Its page is under /api, behind Access; /oauth/device leads there.
const DEVICE = '/api/oauth/device';

/** A new user code, each letter as likely as the others. */
function newUserCode() {
  let code = '';
  while (code.length < USER_LENGTH) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1));
    // Past the last full round of the twenty letters, the first ones would come up more often.
    if (byte < 256 - (256 % USER_LETTERS.length)) {
      code += USER_LETTERS[byte % USER_LETTERS.length];
    }
  }
  return code;
}

/** A user code as it is shown: `WDJB-MJHT`. */
const shownCode = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;
/** What a person typed, as it was made: in capitals, without the dash or what they put for it. */
const typedCode = (typed) => String(typed ?? '').toUpperCase().replace(/[^A-Z]/g, '');
/** Keyed, as eight letters are few enough to try them all against a bare hash. */
const userHash = (env, code) => hmac(env, code, 'oauth-user-code');

/**
 * Whether `key` did something too often within the minute. The binding counts every ask, so it is
 * asked before the answer is known: a right code found after too many wrong ones is refused too.
 */
const tooOften = async (env, key) => !(await env.DEVICE_LIMIT.limit({ key })).success;

/** The address a request comes from, for the limit: an IPv6 one's /64, which one network has. */
function addressOf(request) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  if (!ip.includes(':')) {
    return ip;
  }
  const [head, tail = []] = ip.split('::').map((s) => s.split(':').filter(Boolean));
  const zeros = ip.includes('::') ? Array(Math.max(0, 8 - head.length - tail.length)).fill('0') : [];
  return [...head, ...zeros, ...tail].slice(0, 4).join(':');
}

/**
 * POST /oauth/device_authorization: a machine starts signing in. It gets the code it polls with,
 * and the one its person types; D1 gets their hashes.
 */
async function startDevice(request, env, now) {
  if (await tooOften(env, `start:${addressOf(request)}`)) {
    const res = oauthError('slow_down', 'too many sign-ins started from this address: wait a minute', 429);
    res.headers.set('retry-after', '60');
    return res;
  }
  const p = await fieldsOf(request);
  const client = await clientOf(env, p.client_id);
  if (!client) {
    return oauthError('invalid_client', 'unknown client', 401);
  }
  const device = random();
  const user = newUserCode();
  await env.DB.prepare(`INSERT INTO oauth_devices (hash, user_hash, client, scope, resource, city,
      country, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      await sha256(device),
      await userHash(env, user),
      client.id,
      String(p.scope || SCOPE).slice(0, 300),
      p.resource ? String(p.resource).slice(0, 300) : null,
      request.cf?.city || null,
      request.cf?.country || null,
      iso(now, 0),
      iso(now, DEVICE_TTL),
    ).run();
  // No verification_uri_complete, on purpose: with a link that brings its code, a victim would
  // only have to click. Typing the code is what makes them look where it came from.
  return json({
    device_code: device,
    user_code: shownCode(user),
    verification_uri: `${originOf(request, env)}/oauth/device`,
    expires_in: DEVICE_TTL,
    interval: DEVICE_INTERVAL,
  });
}

/** When it was started, in words: the page has no script to say it in the person's time zone. */
function startedAt({ created_at: at }, now) {
  const minutes = Math.floor((now - Date.parse(at)) / 60000);
  const ago = minutes < 1 ? 'less than a minute ago' : `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  return `${ago} (${at.slice(11, 16)} UTC)`;
}

/** What the device page says of a code it cannot take, under the field. */
const REFUSED = {
  wrong: 'No sign-in is waiting for this code. Check it on your machine, or start again there: a code works for ten minutes.',
  often: 'Too many codes. Wait a minute, then type the one your machine shows.',
  stale: 'This page was open for too long. Type the code again.',
};

/** The device page's steps: the code, the question, and how it ended. */
const DEVICE_STEPS = {
  enter: ({ person, nonce, error }) => `<h1>Connect a machine without a browser</h1>
<p>Type the code your machine shows. The program on it will act as <b>${esc(person.name || person.email)}</b>.</p>
<div class="notice"><p><b>Only for a machine of your own, which shows the code right now.</b></p>
<p>If somebody sent you a code, stop here: it would let them read the inbox and reply as you.</p></div>
<form method="post" action="${DEVICE}"><input type="hidden" name="nonce" value="${esc(nonce)}">
<label for="code">Code</label>
<input id="code" class="code" name="user_code" maxlength="20" required autofocus autocomplete="off" autocapitalize="characters" spellcheck="false" aria-describedby="help"${error ? ' aria-invalid="true"' : ''}>
<p class="help" id="help">${error ? esc(REFUSED[error]) : 'Eight letters. Capitals and the dash do not matter.'}</p>
<div class="row"><button class="primary">Continue</button></div></form>`,

  // Approve and Deny as on the consent page. There the host is the notice to check; here what
  // approving a stranger's code does.
  ask: ({
    person, nonce, code, asked, now,
  }) => `<h1>Let this machine act as you?</h1>
<p>Whoever started this sign-in gets to read the inbox of your teams, and to reply, react and
resolve as <b>${esc(person.name || person.email)}</b>.</p>
<div class="notice"><p><b>Approve only if you started it yourself, just now, on a machine you control.</b></p>
<p>Never approve a code somebody sent you, whoever they say they are: you would let them in as you.</p></div>
<dl><dt>Code</dt><dd class="code">${esc(shownCode(code))}</dd>
<dt>Started</dt><dd>${esc(startedAt(asked, now))}</dd>
<dt>From (roughly)</dt><dd>${esc(placeOf(asked) || 'unknown')}</dd>
<dt>Calls itself</dt><dd><q><bdi>${esc(asked.name)}</bdi></q></dd></dl>
<p class="mute">The place is that of its network: for a machine in a cloud, the data center.
The program named itself, and nobody checked that name.</p>
<form method="post" action="${DEVICE}"><input type="hidden" name="nonce" value="${esc(nonce)}"><input type="hidden" name="user_code" value="${esc(code)}">
<div class="row"><button class="primary" name="decision" value="approve">Approve</button>
<button class="danger" name="decision" value="deny">Deny</button></div></form>`,

  approved: ({ person }) => `<h1>Approved</h1>
<p>Your machine gets its key within a few seconds, and acts as <b>${esc(person.name || person.email)}</b> from then on.
You can close this page.</p>
<p>It can be undone: <a href="${esc(CONNECTED_AGENTS)}">Your connected agents</a>, in your menu of the inbox, lists it, and
<b>Disconnect</b> there ends its access at once.</p>`,

  denied: () => `<h1>Denied</h1>
<p>Nobody got access. You can close this page.</p>
<p class="mute">If somebody sent you the code, they may have tried to get in as you: tell the admin team.</p>`,

  gone: () => `<h1>This code no longer works</h1>
<p>It was approved or denied already, or its ten minutes are over. Start again on your machine: it
shows a new code.</p>`,
};

/** The device page's response, at `step` (`DEVICE_STEPS`). */
export function deviceResponse({
  head, step, status, headers, ...page
}) {
  return pageResponse(head, DEVICE_STEPS[step](page), { status, headers });
}

/**
 * Approves or denies the sign-in of `code`: once, by whoever comes first, while it lasts. An
 * approval makes its connection, in the same batch.
 */
async function decideDevice(env, person, hash, approved, now) {
  const open = 'user_hash = ? AND approved IS NULL AND expires_at > ?';
  const connection = approved ? random(18) : null;
  const decided = await env.DB.batch([
    ...(approved ? [env.DB.prepare(`INSERT INTO oauth_connections (id, client, person, via, city,
        country, created_at)
      SELECT ?, client, ?, 'device', city, country, ? FROM oauth_devices WHERE ${open}`)
      .bind(connection, person.id, iso(now, 0), hash, iso(now, 0))] : []),
    env.DB.prepare(`UPDATE oauth_devices SET approved = ?, person = ?, connection = ?
      WHERE ${open} RETURNING approved`)
      .bind(approved ? 1 : 0, person.id, connection, hash, iso(now, 0)),
  ]);
  const row = decided.at(-1).results[0]
    // Decided already, and by this person (a double click): what they decided then.
    || await env.DB.prepare('SELECT approved FROM oauth_devices WHERE user_hash = ? AND person = ?')
      .bind(hash, person.id).first();
  if (!row) {
    return 'gone';
  }
  return row.approved ? 'approved' : 'denied';
}

/**
 * GET/POST /api/oauth/device: behind Access, so the person is known. GET asks for the code, a
 * POST with one shows what waits for it, and a POST with a `decision` settles that. The code comes
 * only from the form, typed: never from the address, which would also be logged.
 */
async function devicePage(request, env, now, who, head) {
  const person = await who(request);
  // `who` is the signed-in person also while an admin views the inbox as someone else (src/api.js
  // `signedIn`). Were it ever the person viewed, they would get a token in their name.
  if (!person || person.readonly) {
    return new Response(person ? 'Not while viewing as someone else.\n' : 'Not a member of any ops team.\n', { status: 403 });
  }
  const enter = async (error, options) => deviceResponse({
    head, step: 'enter', person, error, nonce: await nonceFor(env, person, 'device', now), ...options,
  });
  if (request.method === 'GET') {
    return enter();
  }
  const form = Object.fromEntries(await request.formData().catch(() => new FormData()));
  const code = typedCode(form.user_code);
  const hash = await userHash(env, code);
  // The question's nonce is of its code, so only a person who was shown the question answers it.
  const about = form.decision ? `device|${hash}` : 'device';
  if (!await fromOurPage(request, env, person, about, form.nonce, now)) {
    return enter('stale', { status: 400 });
  }
  if (form.decision) {
    const step = await decideDevice(env, person, hash, form.decision === 'approve', now);
    return deviceResponse({
      head, step, person, status: step === 'gone' ? 410 : 200,
    });
  }
  if (await tooOften(env, `code:${person.id}`)) {
    return enter('often', { status: 429, headers: { 'retry-after': '60' } });
  }
  const asked = await env.DB.prepare(`SELECT d.city, d.country, d.created_at, c.name
    FROM oauth_devices d JOIN oauth_clients c ON c.id = d.client
    WHERE d.user_hash = ? AND d.approved IS NULL AND d.expires_at > ?`)
    .bind(hash, iso(now, 0)).first();
  if (!asked) {
    return enter('wrong', { status: 400 });
  }
  return deviceResponse({
    head, step: 'ask', person, code, asked, now, nonce: await nonceFor(env, person, `device|${hash}`, now),
  });
}

/** The token endpoint's answer to a poll with a device code. */
async function redeemDevice(env, client, code, now) {
  const hash = await sha256(String(code || ''));
  const row = await env.DB.prepare('SELECT client, approved, expires_at FROM oauth_devices WHERE hash = ?')
    .bind(hash).first();
  if (!row || row.client !== client.id) {
    return oauthError('invalid_grant', 'unknown or used device code');
  }
  if (row.expires_at <= iso(now, 0)) {
    return oauthError('expired_token', 'nobody approved it in time: start again');
  }
  if (row.approved === 0) {
    return oauthError('access_denied', 'the person declined');
  }
  if (row.approved) {
    // Single use: of two polls at once, one takes the row and gets the tokens. Nor are there any
    // once the person disconnected it.
    const { tokens } = await redeem(env, now, 'oauth_devices', [
      'hash = ? AND client = ? AND approved = 1 AND expires_at > ?', hash, client.id, iso(now, 0),
    ]);
    return tokens || oauthError('invalid_grant', 'unknown or used device code');
  }
  // One write at most, and none for a poll too soon after the last that was not: a client that
  // hammers costs reads. A second early is let through, as a client's sleep is never exact.
  const { meta } = await env.DB.prepare(`UPDATE oauth_devices SET polled_at = ?
    WHERE hash = ? AND (polled_at IS NULL OR polled_at <= ?)`)
    .bind(iso(now, 0), hash, iso(now, 1 - DEVICE_INTERVAL)).run();
  return meta.changes ? oauthError('authorization_pending', 'the person has not decided yet')
    : oauthError('slow_down', `poll every ${DEVICE_INTERVAL} seconds, and 5 more after this`);
}

async function token(request, env, now) {
  const p = await fieldsOf(request);
  const client = await clientOf(env, p.client_id);
  if (!client) {
    return oauthError('invalid_client', 'unknown client', 401);
  }
  if (p.grant_type === 'authorization_code') {
    const redirect = String(p.redirect_uri || '');
    const verified = p.code_verifier ? await sha256(String(p.code_verifier)) : null;
    // Single use: the code is gone whatever happens next.
    const { tokens, taken } = await redeem(
      env,
      now,
      'oauth_codes',
      ['hash = ?', await sha256(String(p.code || ''))],
      [
        'client = ? AND expires_at >= ? AND redirect_uri = ? AND challenge = ?',
        client.id, iso(now, 0), redirect, verified,
      ],
    );
    const known = taken && taken.client === client.id && taken.expires_at >= iso(now, 0)
      && taken.redirect_uri === redirect;
    return tokens || oauthError('invalid_grant', known ? 'PKCE verification failed' : 'unknown, used or expired code');
  }
  if (p.grant_type === 'refresh_token') {
    const { tokens } = await redeem(
      env,
      now,
      'oauth_tokens',
      ["hash = ? AND kind = 'refresh'", await sha256(String(p.refresh_token || ''))],
      ['client = ? AND expires_at >= ?', client.id, iso(now, 0)],
    );
    return tokens || oauthError('invalid_grant', 'unknown or expired refresh token');
  }
  if (p.grant_type === DEVICE_GRANT && deviceOn(env)) {
    return redeemDevice(env, client, p.device_code, now);
  }
  return oauthError('unsupported_grant_type', grantsOf(env, ['any']).join(' or '));
}

/**
 * POST /oauth/revoke (RFC 7009): a client gives a token up. With its refresh token it gives up the
 * connection, access tokens too; with an access token only that one, as it may go on with the
 * refresh token. A connection from before they were kept may be several sign-ins of the client
 * (migration oauth_connections): there only the token goes, so that one does not end the others.
 */
async function revoke(request, env) {
  const p = Object.fromEntries(await request.formData().catch(() => new FormData()));
  if (p.token) {
    const hash = await sha256(String(p.token));
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM oauth_connections WHERE via IS NOT NULL
        AND id = (SELECT connection FROM oauth_tokens WHERE hash = ? AND kind = 'refresh')`).bind(hash),
      env.DB.prepare('DELETE FROM oauth_tokens WHERE hash = ?').bind(hash),
    ]);
  }
  return new Response(null, { status: 200 });
}

/**
 * The person an MCP request's bearer token belongs to, or null.
 *
 * @returns {Promise<number|null>} person id
 */
export async function bearerPerson(request, env, now = Date.now()) {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '');
  if (!m) {
    return null;
  }
  const row = await env.DB.prepare(`SELECT person FROM oauth_tokens
    WHERE hash = ? AND kind = 'access' AND expires_at > ?`)
    .bind(await sha256(m[1]), iso(now, 0)).first();
  return row ? row.person : null;
}

/** The `WWW-Authenticate` challenge for `/mcp`. */
export const challenge = (request, env) => `Bearer resource_metadata="${originOf(request, env)}/.well-known/oauth-protected-resource"`;

/** The endpoints a client calls itself, from a browser too (`cors`); the others are pages. */
const PUBLIC_PATHS = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server', '/oauth/register', '/oauth/token', '/oauth/revoke',
  '/oauth/device_authorization'];

async function route(request, env, url, { now = Date.now(), who, head } = {}) {
  const { pathname } = url;
  if (PUBLIC_PATHS.includes(pathname) && request.method === 'OPTIONS') {
    return cors(new Response(null, { status: 204 }));
  }
  if (pathname.startsWith('/.well-known/oauth-protected-resource')) {
    const origin = originOf(request, env);
    return cors(json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
    }));
  }
  if (pathname === '/.well-known/oauth-authorization-server') {
    return cors(json(metadata(request, env)));
  }
  if (pathname === '/oauth/register' && request.method === 'POST') {
    return cors(await register(request, env, now));
  }
  if (pathname === '/oauth/token' && request.method === 'POST') {
    return cors(await token(request, env, now));
  }
  if (pathname === '/oauth/revoke' && request.method === 'POST') {
    return cors(await revoke(request, env));
  }
  if (deviceOn(env)) {
    if (pathname === '/oauth/device_authorization' && request.method === 'POST') {
      return cors(await startDevice(request, env, now));
    }
    if (pathname === '/oauth/device' && request.method === 'GET') {
      // Short enough to type, and public only to lead to the page behind Access. Nothing of the
      // query goes along: Access would drop it, and a code in a link is what the page is not for.
      return new Response(null, {
        status: 302,
        headers: { location: `${originOf(request, env)}${DEVICE}`, 'cache-control': 'no-store' },
      });
    }
    if (pathname === DEVICE && ['GET', 'POST'].includes(request.method)) {
      return devicePage(request, env, now, who, head);
    }
  }
  if (pathname === '/oauth/authorize' && request.method === 'GET') {
    return startAuthorize(request, env, url, now);
  }
  if (pathname.startsWith(CONSENT) && request.method === 'GET') {
    return authorize(request, env, url, now, who, head);
  }
  if (pathname === '/api/oauth/authorize' && ['GET', 'POST'].includes(request.method)) {
    return authorize(request, env, url, now, who, head);
  }
  return null;
}

/**
 * Routes the OAuth endpoints; null for any other path.
 *
 * When D1 turns a request away because it is overloaded, the answer is a 503 with `Retry-After`,
 * as for `/api/*`, and nothing the client showed is used up: each write here is one statement or
 * one batch (`redeem`), which D1 did not run. So the refresh token, code or form it sent works
 * when it sends it again; nothing here does that for it.
 *
 * @param {(request: Request) => Promise<object|null>} who the signed-in person (Access)
 * @param {string} head the consent page's head (`consentHead`)
 */
export async function oauth(request, env, url, options = {}) {
  try {
    return await route(request, env, url, options);
  } catch (e) {
    if (!overloaded(e)) {
      throw e;
    }
    // Not the consent page's whole path: it has the client's request in it.
    const path = url.pathname.startsWith(CONSENT) ? CONSENT : url.pathname;
    console.log(JSON.stringify({
      level: 'warn', route: 'oauth', path, overloaded: true,
    }));
    const busy = 'The inbox is busy: try again in a moment.';
    const res = PUBLIC_PATHS.includes(url.pathname)
      ? cors(oauthError('temporarily_unavailable', busy, 503)) : text(`${busy}\n`, 503);
    res.headers.set('cache-control', 'no-store');
    res.headers.set('retry-after', String(BUSY_RETRY_AFTER));
    return res;
  }
}

/**
 * Cron: codes (the device flow's too) and tokens that ran out. They can never be redeemed, and
 * only pile up. Then the connections with nothing left: no token, nor a code or an approved device
 * sign-in that may still become one.
 */
export async function pruneOauth(env, now = new Date()) {
  const at = now.toISOString();
  const codes = await env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').bind(at).run();
  const devices = await env.DB.prepare('DELETE FROM oauth_devices WHERE expires_at < ?').bind(at).run();
  const tokens = await env.DB.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').bind(at).run();
  const none = (table) => `NOT EXISTS (SELECT 1 FROM ${table} x WHERE x.connection = oauth_connections.id)`;
  const connections = await env.DB.prepare(`DELETE FROM oauth_connections
    WHERE ${none('oauth_tokens')} AND ${none('oauth_codes')} AND ${none('oauth_devices')}`).run();
  return {
    codes: codes.meta.changes + devices.meta.changes,
    tokens: tokens.meta.changes,
    connections: connections.meta.changes,
  };
}
