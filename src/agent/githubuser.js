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
  currentApp, GITHUB_API, installations, USER_CALLBACK_PATH,
} from '../github.js';
import { adobeOrgs } from '../githubrequests.js';
import { seal, unseal } from '../post.js';
import { insist, NotConnectedError } from './mcpoauth.js';

/**
 * A person's own GitHub account, connected through the opspile GitHub App of kind `write`
 * (src/github.js, `github_apps.kind`): a user access token (GitHub's "user-to-server" token of a
 * GitHub App), which can do what both the app and the person may, on the accounts the app is
 * installed on. It is the credential of their personal `github` server (src/agent/personal.js),
 * which a thread agent gets only by their grant, and calls only while it answers them in the
 * sidebar: it acts as them.
 *
 * - **Connecting** (their menu in the inbox, src/personaladmin.js): the browser goes to GitHub's
 *   authorization page with PKCE (S256) and a `state` whose hash finds the row again, and comes
 *   back to USER_CALLBACK_PATH, behind Access: only the person who started may finish, within
 *   ten minutes. Who they are at GitHub is asked once (`GET /user`).
 * - **Using it**: a token with less than five minutes left is refreshed, one refresh at a time
 *   across every agent (GitHub rotates refresh tokens: each is used once): whoever takes the lease
 *   (`refresh_lock`) refreshes, the others wait and read the result, as the FluffyJaws grant does
 *   (src/agent/fluffyjaws.js; docs/models/OAuthGrant.tla). A grant GitHub no longer accepts is
 *   dropped, with the reason, until they connect again. A grant of another app than the write
 *   app now (the admin team made a new one) is none: they connect again.
 * - **Disconnecting** deletes the row and revokes the authorization at GitHub.
 *
 * Everything but who, when and until when is sealed with TOKEN_KEY.
 */

export const GITHUB_USER_MCP_URL = 'https://api.githubcopilot.com/mcp/';
export const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
export const TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const NOT_CONNECTED = 'GitHub is not connected: connect your GitHub account in your menu of the inbox, under Thread Agent.';
const UA = 'helix-opspile';
const MIN_LIFE_MS = 5 * 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const LOCK_MS = 30_000;
const WAITS_MS = [150, 300, 600, 900, 1200, 1500, 2000, 2500];
const TIMEOUT_MS = 10_000;
// What GitHub says of a refresh token, a code or a client it will never take again.
const GONE = new Set(['bad_refresh_token', 'incorrect_client_credentials', 'invalid_grant',
  'unauthorized_client']);
const MAX_BACK = 1000;

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256 = async (s) => b64url(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const random = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const iso = (ms) => new Date(ms).toISOString();
const sleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});
const origin = (env) => String(env.PUBLIC_ORIGIN || '').replace(/\/+$/, '');
const redirectUri = (env) => `${origin(env)}${USER_CALLBACK_PATH}`;

/** A GitHub error, with its OAuth `code` (bad_refresh_token and so on). */
class GithubError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/**
 * The write app people connect with, with its client secret; null when there is none, or it
 * cannot sign people in (no client id or secret), or this deployment cannot keep a grant.
 */
export async function userApp(env) {
  if (!env.TOKEN_KEY || !env.PUBLIC_ORIGIN) {
    return null;
  }
  const app = await currentApp(env, 'write');
  return app && app.client_id && app.clientSecret ? app : null;
}

/** Why people cannot connect GitHub here, or null. */
export const userAppProblem = (app) => (app ? null
  : 'There is no GitHub App for people\'s own accounts yet: the admin team creates it, under the tools and MCP servers of a team (GitHub).');

/**
 * A request to GitHub's token endpoint: the token response, or a GithubError. GitHub answers
 * an error with 200 and `{ error }`, so the body decides, not the status.
 */
async function tokenRequest(app, params, fetchFn = globalThis.fetch) {
  const res = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': UA,
    },
    body: new URLSearchParams({
      client_id: app.client_id, client_secret: app.clientSecret, ...params,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new GithubError(`GitHub: ${body.error_description || body.error || `HTTP ${res.status}`}`, body.error);
  }
  return body;
}

/** A call of GitHub's REST API as the app's client (Basic): revoking. Quietly. */
async function asClient(app, method, path, body, fetchFn = globalThis.fetch) {
  await fetchFn(`${GITHUB_API}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': UA,
      'content-type': 'application/json',
      authorization: `Basic ${btoa(`${app.client_id}:${app.clientSecret}`)}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).then((r) => r.body?.cancel()).catch(() => {});
}

/** Revokes one access token at GitHub: what a refresh that lost got, a grant replaced. */
const revokeToken = (app, tokens, fetchFn) => (app && tokens && tokens.access_token
  ? asClient(app, 'DELETE', `/applications/${encodeURIComponent(app.client_id)}/token`, { access_token: tokens.access_token }, fetchFn)
  : Promise.resolve());

/** Revokes the person's whole authorization of the app at GitHub: disconnecting. */
const revokeAuthorization = (app, tokens, fetchFn) => (app && tokens && tokens.access_token
  ? asClient(app, 'DELETE', `/applications/${encodeURIComponent(app.client_id)}/grant`, { access_token: tokens.access_token }, fetchFn)
  : Promise.resolve());

/** Person `person`'s row; null before they started connecting. */
export const grantRow = (env, person) => env.DB.prepare('SELECT * FROM github_user_grants WHERE person = ?')
  .bind(Number(person)).first();

/**
 * What a person's row comes to: none → signing in → connected → rejected → signing in →
 * connected. Disconnecting goes back to none. A grant of another app than `app` (the write app
 * now), where given, is `stale`: as none, they connect again.
 */
export function grantState(row, app = null) {
  if (row && row.error) {
    return 'rejected';
  }
  if (row && row.tokens) {
    return app && Number(row.app_id) !== Number(app.id) ? 'stale' : 'connected';
  }
  return row && row.pending_state ? 'signing in' : 'none';
}

const kept = (t) => ({
  access_token: t.access_token,
  token_type: t.token_type || 'bearer',
  ...(t.refresh_token ? { refresh_token: t.refresh_token } : {}),
});
// A token without `expires_in` does not expire (the app does not expire user tokens).
const expiry = (t, now) => (t.expires_in ? iso(now + Number(t.expires_in) * 1000) : null);
const refreshExpiry = (t, now) => (t.refresh_token_expires_in
  ? iso(now + Number(t.refresh_token_expires_in) * 1000) : null);

/** The thread key to go back to, as given: a string of its own, never a URL. */
const cleanBack = (back) => {
  const s = String(back || '').trim();
  return s && s.length <= MAX_BACK && !/[\s/\\]/.test(s.slice(0, 1)) ? s : null;
};

/**
 * Starts connecting the GitHub account of `person` (an id), who comes back to `back` (a thread's
 * key, or none: their inbox): the URL of GitHub's authorization page. What the callback needs is
 * kept with their row, sealed.
 */
export async function beginConnect(env, person, { back = null, now = Date.now() } = {}) {
  const app = await userApp(env);
  if (!app) {
    throw new Error(userAppProblem(app));
  }
  const state = random(24);
  const verifier = random(32);
  const pending = await seal(env, JSON.stringify({
    person: Number(person), back: cleanBack(back), verifier, app: app.id, exp: now + PENDING_TTL_MS,
  }));
  await env.DB.prepare(`INSERT INTO github_user_grants (person, pending, pending_state)
    VALUES (?, ?, ?) ON CONFLICT (person) DO UPDATE SET pending = excluded.pending,
      pending_state = excluded.pending_state`)
    .bind(Number(person), pending, await sha256(state)).run();
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: app.client_id,
    redirect_uri: redirectUri(env),
    state,
    code_challenge: await sha256(verifier),
    code_challenge_method: 'S256',
  });
  return url.href;
}

/** The row whose sign-in `state` belongs to; null when there is none. */
export async function grantForState(env, state) {
  return state ? env.DB.prepare('SELECT * FROM github_user_grants WHERE pending_state = ?')
    .bind(await sha256(String(state))).first() : null;
}

const opened = async (env, sealed) => (sealed ? JSON.parse(await unseal(env, sealed)) : null);

/** Who the token is at GitHub: `{ login, id, name }`. */
async function whoAmI(token, fetchFn = globalThis.fetch) {
  const res = await fetchFn(`${GITHUB_API}/user`, {
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': UA,
      authorization: `Bearer ${token}`,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.login) {
    throw new GithubError(`GitHub did not say who you are: ${body.message || `HTTP ${res.status}`}`);
  }
  return { login: body.login, id: body.id || null, name: body.name || null };
}

/**
 * Finishes the sign-in that came back with `params` (`code`, or `error`): redeems the code and
 * keeps the tokens, for `person` (`{ id }`). Resolves to `{ back, login }`; throws with what to
 * tell them when it cannot (with `back`). The sign-in under way is used up either way. The
 * grant before is revoked once the new one is kept (the one the write replaced, read in the same
 * batch: a refresh may have stored another since), and the new one when the row is gone
 * (disconnected meanwhile).
 */
export async function finishConnect(env, row, person, params, options = {}) {
  const { fetch: fetchFn = globalThis.fetch, now = Date.now() } = options;
  const p = await opened(env, row.pending).catch(() => null) || {};
  await env.DB.prepare(`UPDATE github_user_grants SET pending = NULL, pending_state = NULL
    WHERE person = ?`).bind(row.person).run();
  const fail = (message) => Object.assign(new Error(message), { back: p.back || null });
  const mine = p.person === Number(person.id) && Number(row.person) === Number(person.id);
  if (!mine || !(p.exp > now)) {
    throw fail('this sign-in expired, or was started by someone else: connect again');
  }
  if (params.error) {
    throw fail(`GitHub did not grant access: ${params.error_description || params.error}`);
  }
  if (!params.code) {
    throw fail('GitHub sent no authorization code back');
  }
  const app = await userApp(env);
  if (!app || app.id !== p.app) {
    throw fail('the GitHub App changed meanwhile: connect again');
  }
  let t;
  let who;
  try {
    t = await tokenRequest(app, {
      code: String(params.code), redirect_uri: redirectUri(env), code_verifier: p.verifier,
    }, fetchFn);
    who = await whoAmI(t.access_token, fetchFn);
  } catch (e) {
    if (t) {
      await revokeToken(app, t, fetchFn);
    }
    throw fail(e.message);
  }
  const [was, wrote] = await env.DB.batch([
    env.DB.prepare('SELECT tokens, app_id FROM github_user_grants WHERE person = ?').bind(row.person),
    env.DB.prepare(`UPDATE github_user_grants SET app_id = ?, tokens = ?, login = ?, github_id = ?,
      name = ?, connected_at = ?, expires_at = ?, refresh_expires_at = ?, refreshed_at = ?,
      refresh_lock = NULL, error = NULL WHERE person = ?`).bind(
      app.id,
      await seal(env, JSON.stringify(kept(t))),
      who.login,
      who.id,
      who.name,
      iso(now),
      expiry(t, now),
      refreshExpiry(t, now),
      iso(now),
      row.person,
    ),
  ]);
  if (!wrote.meta.changes) {
    await revokeToken(app, kept(t), fetchFn);
    throw fail('GitHub was disconnected meanwhile: connect again');
  }
  const before = was.results && was.results[0];
  if (before && Number(before.app_id) === Number(app.id)) {
    await revokeToken(app, await opened(env, before.tokens).catch(() => null), fetchFn);
  }
  return { back: p.back || null, login: who.login };
}

/**
 * Disconnects `person`'s GitHub: forgets the grant, and revokes at GitHub the authorization of
 * what was forgotten (a refresh may store another token up to the moment it is).
 */
export async function disconnectUser(env, person, { fetch: fetchFn = globalThis.fetch } = {}) {
  const row = await env.DB.prepare(`DELETE FROM github_user_grants WHERE person = ?
    RETURNING tokens, app_id`).bind(Number(person)).first();
  const app = row && row.tokens ? await userApp(env).catch(() => null) : null;
  if (app && Number(row.app_id) === Number(app.id)) {
    await revokeAuthorization(app, await opened(env, row.tokens).catch(() => null), fetchFn);
  }
  return Boolean(row);
}

async function load(env, person, app) {
  const row = await grantRow(env, person);
  const state = grantState(row, app);
  const tokens = state === 'connected' ? await opened(env, row.tokens) : null;
  if (!tokens) {
    throw new NotConnectedError((row && row.error) || NOT_CONNECTED);
  }
  return {
    tokens,
    sealed: row.tokens,
    at: row.connected_at,
    expiresAt: row.expires_at ? Date.parse(row.expires_at) : null,
  };
}

const usable = (cur, rejected, now) => cur.tokens.access_token !== rejected
  && (!cur.expiresAt || cur.expiresAt - MIN_LIFE_MS > now);
const answer = (cur) => ({ token: cur.tokens.access_token, expiresAt: cur.expiresAt });

/** Drops grant `cur`, which GitHub no longer accepts (unless it changed meanwhile); throws why. */
async function drop(env, person, cur, why) {
  const { meta } = await env.DB.prepare(`UPDATE github_user_grants SET tokens = NULL, error = ?,
      expires_at = NULL WHERE person = ? AND tokens = ?`).bind(why, Number(person), cur.sealed).run();
  if (!meta.changes) {
    return null;
  }
  console.log(JSON.stringify({ route: 'agent', mcp: 'github user grant dropped' }));
  throw new NotConnectedError(why);
}

/**
 * Refreshes grant `cur`: the new token, or null when the grant changed meanwhile (a disconnect,
 * or connecting again); then the token just issued is revoked, unless it is the same grant,
 * refreshed by whoever took over a lease that ran out.
 */
async function refresh(env, person, app, cur, fetchFn) {
  if (!cur.tokens.refresh_token) {
    return drop(env, person, cur, 'the GitHub sign-in expired, and GitHub gave no refresh token: connect GitHub again');
  }
  let t;
  try {
    t = await tokenRequest(app, {
      grant_type: 'refresh_token', refresh_token: cur.tokens.refresh_token,
    }, fetchFn);
  } catch (e) {
    if (GONE.has(e.code)) {
      return drop(env, person, cur, `GitHub no longer accepts the sign-in (${e.code}): connect GitHub again`);
    }
    throw e;
  }
  const now = Date.now();
  const next = { ...cur.tokens, ...kept(t) };
  const expiresAt = expiry(t, now);
  const sealed = await seal(env, JSON.stringify(next));
  // Asked again if D1 fails it: if it ran after all, the grant is the same one, and kept.
  const { meta } = await insist(() => env.DB.prepare(`UPDATE github_user_grants SET tokens = ?,
      expires_at = ?, refresh_expires_at = COALESCE(?, refresh_expires_at), refreshed_at = ?,
      error = NULL WHERE person = ? AND tokens = ?`)
    .bind(sealed, expiresAt, refreshExpiry(t, now), iso(now), Number(person), cur.sealed).run());
  if (!meta.changes) {
    const row = await grantRow(env, person);
    if (!row || row.connected_at !== cur.at) {
      await revokeToken(app, next, fetchFn);
    }
    return null;
  }
  return { token: next.access_token, expiresAt: expiresAt ? Date.parse(expiresAt) : null };
}

/** Refreshes under the lease, if this caller gets it: the token, or null for the others. */
async function underLease(env, person, app, rejected, fetchFn) {
  const now = Date.now();
  const until = iso(now + LOCK_MS);
  const { meta } = await env.DB.prepare(`UPDATE github_user_grants SET refresh_lock = ?
    WHERE person = ? AND (refresh_lock IS NULL OR refresh_lock < ?)`)
    .bind(until, Number(person), iso(now)).run();
  if (!meta.changes) {
    return null;
  }
  try {
    // Someone may have refreshed between the caller's read and the lease.
    const again = await load(env, person, app);
    return usable(again, rejected, Date.now()) ? answer(again)
      : await refresh(env, person, app, again, fetchFn);
  } finally {
    await env.DB.prepare(`UPDATE github_user_grants SET refresh_lock = NULL
      WHERE person = ? AND refresh_lock = ?`).bind(Number(person), until).run().catch(() => {});
  }
}

/**
 * An access token of `person`'s GitHub grant, `{ token, expiresAt }`: the stored one, unless it
 * has less than five minutes left or is `rejected` (the one GitHub just refused); then
 * refreshed, one refresh at a time across every agent.
 */
export async function freshUserToken(env, person, options = {}) {
  const { rejected = null, fetch: fetchFn = globalThis.fetch } = options;
  const app = await userApp(env);
  if (!app) {
    throw new NotConnectedError(userAppProblem(app));
  }
  for (const wait of [...WAITS_MS, null]) {
    // eslint-disable-next-line no-await-in-loop
    const cur = await load(env, person, app);
    if (usable(cur, rejected, Date.now())) {
      return answer(cur);
    }
    // eslint-disable-next-line no-await-in-loop
    const got = await underLease(env, person, app, rejected, fetchFn);
    if (got) {
      return got;
    }
    if (wait === null) {
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(wait);
  }
  throw new Error('the GitHub sign-in is being refreshed by another agent: try again in a moment');
}

/**
 * The transport's AuthProvider for `person`'s GitHub: the token before each request, kept in
 * memory until it is about to expire; another one when GitHub answers 401.
 */
export function userAuthProvider(env, person, options = {}) {
  let current = null;
  return {
    async token() {
      if (!current || (current.expiresAt && current.expiresAt - MIN_LIFE_MS <= Date.now())) {
        current = await freshUserToken(env, person, options);
      }
      return current.token;
    },
    async onUnauthorized() {
      current = await freshUserToken(env, person, {
        ...options, rejected: current && current.token,
      });
    },
  };
}

/**
 * `person`'s GitHub as their menu shows it: whether they can connect it here (`available`, and
 * why not), where the write app is installed: of Adobe's own organizations (`accounts`, by
 * ADOBE_GITHUB_ORGS) by name, and the other accounts only counted (`others`): the app is public,
 * so a customer's organization may install it, and one customer's name is not for everyone who
 * signs in (empty and 0 when GitHub did not say); whether it is connected, as which account, since
 * when, and why it stopped working. Never a token.
 */
export async function githubUserView(env, person) {
  const app = await userApp(env).catch(() => null);
  const row = await grantRow(env, person).catch(() => null);
  const state = grantState(row, app);
  const connected = state === 'connected';
  const installed = app ? (await installations(env, app).catch(() => []))
    .filter((i) => !i.suspended).map((i) => i.account) : [];
  const ours = new Set(adobeOrgs(env));
  const accounts = installed.filter((a) => ours.has(String(a).toLowerCase()));
  return {
    available: Boolean(app),
    problem: userAppProblem(app),
    app: app ? { slug: app.slug, installUrl: `https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new` } : null,
    accounts,
    others: installed.length - accounts.length,
    connected,
    login: connected ? row.login : null,
    name: connected ? row.name : null,
    at: connected ? row.connected_at : null,
    error: state === 'stale' ? 'The GitHub App was replaced since you connected: connect again.'
      : (row && row.error) || null,
  };
}

/** Whether `person`'s GitHub is connected, as the write app is now. */
export async function githubUserConnected(env, person) {
  const app = await userApp(env).catch(() => null);
  return Boolean(app) && grantState(await grantRow(env, person), app) === 'connected';
}
