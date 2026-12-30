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

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { resetKeyCache } from '../src/access.js';
import { personById, signedIn, viewer } from '../src/api.js';
import { mcp, PROTOCOL } from '../src/mcp.js';
import {
  bearerPerson, CONSENT_STYLES, consentHead, DEVICE_GRANT, oauth, pruneOauth, redirectAllowed,
  redirectMatches,
} from '../src/oauth.js';
import { spectrumTokens } from '../src/page.js';
import { d1 } from './d1.js';
import { SCRIPTS } from './ui.js';

// Made-up origin, people and clients only.
const ORIGIN = 'https://inbox.example';
const NOW = Date.now();
const env = () => ({
  PUBLIC_ORIGIN: ORIGIN,
  TOKEN_KEY: 'k',
  DB: d1({
    teams: [{ slug: 'helix', name: 'Helix' }],
    people: [{
      id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['helix'],
    }],
  }),
});
const b64url = (b) => b.toString('base64url');
const VERIFIER = 'a-long-random-verifier-made-up-for-this-test-0123456789';
const CHALLENGE = b64url(createHash('sha256').update(VERIFIER).digest());

const HEAD = consentHead(SCRIPTS);
async function call(e, path, init = {}, { who = async () => null, now = NOW } = {}) {
  const request = new Request(`${ORIGIN}${path}`, init);
  return oauth(request, e, new URL(request.url), { now, who, head: HEAD });
}
const form = (o) => new URLSearchParams(o);
const ada = (e) => async () => personById(e, 1);

async function registered(e, uri = 'https://agent.example/callback') {
  const res = await call(e, '/oauth/register', {
    method: 'POST', body: JSON.stringify({ client_name: 'Some agent', redirect_uris: [uri] }),
  });
  assert.equal(res.status, 201);
  return (await res.json()).client_id;
}

async function approve(e, client, uri = 'https://agent.example/callback') {
  const q = form({
    client_id: client, redirect_uri: uri, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 'xyz',
  });
  // The public endpoint moves the request into the consent page's path: it survives a
  // sign-in that drops the query string.
  const start = await call(e, `/oauth/authorize?${q}`);
  assert.equal(start.status, 302);
  const consent = new URL(start.headers.get('location'));
  assert.match(consent.pathname, /^\/api\/oauth\/consent\//);
  assert.equal(consent.search, '');
  const page = await call(e, consent.pathname, {}, { who: ada(e) });
  const html = await page.text();
  assert.equal(page.status, 200);
  const fields = Object.fromEntries([...html.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2].replace(/&amp;/g, '&')]));
  const res = await call(e, '/api/oauth/authorize', {
    method: 'POST', headers: { origin: ORIGIN }, body: form({ ...fields, decision: 'approve' }),
  }, { who: ada(e) });
  return { html, res };
}

describe('oauth for mcp clients', () => {
  it('forgets codes and tokens that ran out, and only those', async () => {
    const e = env();
    const client = await registered(e);
    const at = (ms) => new Date(NOW + ms).toISOString();
    const token = e.DB.sqlite.prepare(`INSERT INTO oauth_tokens (hash, kind, client, person,
      expires_at, created_at) VALUES (?, 'access', ?, 1, ?, ?)`);
    token.run('gone', client, at(-1000), at(-2000));
    token.run('good', client, at(1000), at(-2000));
    const code = e.DB.sqlite.prepare(`INSERT INTO oauth_codes (hash, client, person, redirect_uri,
      challenge, expires_at) VALUES (?, ?, 1, 'https://agent.example/callback', 'c', ?)`);
    code.run('gone', client, at(-1000));
    code.run('good', client, at(1000));
    assert.deepEqual(await pruneOauth(e, new Date(NOW)), { codes: 1, tokens: 1, connections: 0 });
    assert.deepEqual(e.DB.rows('SELECT hash FROM oauth_tokens').map((r) => r.hash), ['good']);
    assert.deepEqual(e.DB.rows('SELECT hash FROM oauth_codes').map((r) => r.hash), ['good']);
  });

  it('lets any https or local redirect URI register, nothing else', () => {
    assert.ok(redirectAllowed('https://anything.example/cb'));
    assert.ok(redirectAllowed('http://localhost:3000/cb'));
    assert.ok(redirectAllowed('http://127.0.0.1/cb'));
    assert.ok(!redirectAllowed('http://agent.example/cb'));
    assert.ok(!redirectAllowed('https://agent.example/cb#x'));
    assert.ok(!redirectAllowed(['javascript', 'alert(1)'].join(':')));
    assert.ok(redirectMatches('http://127.0.0.1/cb', 'http://127.0.0.1:5555/cb'));
    assert.ok(!redirectMatches('https://agent.example/cb', 'https://agent.example/other'));
  });

  it('publishes discovery documents', async () => {
    const e = env();
    const pr = await (await call(e, '/.well-known/oauth-protected-resource/mcp')).json();
    assert.deepEqual([pr.resource, pr.authorization_servers], [`${ORIGIN}/mcp`, [ORIGIN]]);
    const as = await (await call(e, '/.well-known/oauth-authorization-server')).json();
    assert.equal(as.registration_endpoint, `${ORIGIN}/oauth/register`);
    assert.equal(as.authorization_endpoint, `${ORIGIN}/oauth/authorize`);
    assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  });

  it('looks as every page does: Spectrum 2\'s stylesheets inlined, none of its own, its fonts allowed', async () => {
    const e = env();
    const client = await registered(e);
    const url = `/api/oauth/authorize?${form({
      client_id: client, redirect_uri: 'https://agent.example/callback', response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256',
    })}`;
    const page = await call(e, url, {}, { who: ada(e) });
    const html = await page.text();
    assert.match(html, /^<!doctype html>\n<html lang="en" class="spectrum consent">/);
    const at = (f) => html.indexOf(SCRIPTS[f]);
    const tokens = html.indexOf(spectrumTokens(CONSENT_STYLES.map((f) => SCRIPTS[f]).join('\n')));
    assert.ok(at('spectrum-fonts.css') > 0 && tokens > at('spectrum-fonts.css'));
    assert.ok(at('spectrum.css') > tokens && at('spectrum-consent.css') > at('spectrum.css'));
    assert.ok(at('spectrum-consent.css') < html.indexOf('</head>'));
    // Nothing styled but by those: no <style> or style="" of the page's own, no stylesheet left
    // to fetch.
    assert.equal(html.match(/<style>/g).length, 4);
    assert.doesNotMatch(html, /style="|<link rel="stylesheet"|<script/);
    assert.doesNotMatch(html.slice(html.indexOf('</head>')), /<style/);
    // The accent Button approves, the secondary one declines.
    assert.match(html, /<button class="primary" name="decision" value="approve">Approve<\/button>/);
    assert.match(html, /<button class="danger" name="decision" value="deny">Deny<\/button>/);
    // Adobe Fonts' typefaces load, and nothing else does.
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /^default-src 'none'; style-src 'unsafe-inline'; font-src https:\/\/use\.typekit\.net; img-src 'self';/);
    const fonts = [...SCRIPTS['spectrum-fonts.css'].matchAll(/url\('([^']+)'\)/g)].map((m) => new URL(m[1]).origin);
    assert.deepEqual([...new Set(fonts)], ['https://use.typekit.net']);
    // Without its head the page is not served unstyled.
    const request = new Request(`${ORIGIN}${url}`);
    await assert.rejects(oauth(request, e, new URL(request.url), { who: ada(e) }), /no head for the consent page/);
  });

  it('shows the callback host, issues a code, a token that works on /mcp, and rotates refresh', async () => {
    const e = env();
    const client = await registered(e);
    const { html, res } = await approve(e, client);
    assert.match(html, /<div class="host">agent\.example<\/div>/);
    // The approval's redirect to the client must be allowed by the page's CSP.
    const page = await call(e, `/api/oauth/authorize?${form({
      client_id: client, redirect_uri: 'https://agent.example/callback', response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256',
    })}`, {}, { who: ada(e) });
    assert.match(page.headers.get('content-security-policy'), /form-action 'self' https:\/\/agent\.example;/);
    assert.match(html, /Some agent/);
    assert.equal(res.status, 302);
    const back = new URL(res.headers.get('location'));
    assert.equal(back.origin + back.pathname, 'https://agent.example/callback');
    assert.equal(back.searchParams.get('state'), 'xyz');
    const code = back.searchParams.get('code');

    const bad = await call(e, '/oauth/token', {
      method: 'POST',
      body: form({
        grant_type: 'authorization_code', client_id: client, code, redirect_uri: 'https://agent.example/callback', code_verifier: 'wrong',
      }),
    });
    assert.equal(bad.status, 400);
    // The failed try used the code up.
    const again = await call(e, '/oauth/token', {
      method: 'POST',
      body: form({
        grant_type: 'authorization_code', client_id: client, code, redirect_uri: 'https://agent.example/callback', code_verifier: VERIFIER,
      }),
    });
    assert.equal((await again.json()).error, 'invalid_grant');

    const { res: res2 } = await approve(e, client);
    const code2 = new URL(res2.headers.get('location')).searchParams.get('code');
    const tok = await (await call(e, '/oauth/token', {
      method: 'POST',
      body: form({
        grant_type: 'authorization_code', client_id: client, code: code2, redirect_uri: 'https://agent.example/callback', code_verifier: VERIFIER,
      }),
    })).json();
    assert.equal(tok.token_type, 'Bearer');
    const bearer = new Request(`${ORIGIN}/mcp`, { headers: { authorization: `Bearer ${tok.access_token}` } });
    assert.equal(await bearerPerson(bearer, e, NOW), 1);
    assert.equal(await bearerPerson(bearer, e, NOW + 2 * 3600 * 1000), null);

    const rpc = await mcp(new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', 'mcp-protocol-version': PROTOCOL, 'mcp-method': 'tools/call', 'mcp-name': 'whoami',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'whoami',
          arguments: {},
          _meta: { 'io.modelcontextprotocol/protocolVersion': PROTOCOL, 'io.modelcontextprotocol/clientCapabilities': {} },
        },
      }),
    }), e);
    assert.equal(rpc.status, 200);
    assert.match(JSON.stringify(await rpc.json()), /Ada/);

    const refreshed = await (await call(e, '/oauth/token', {
      method: 'POST', body: form({ grant_type: 'refresh_token', client_id: client, refresh_token: tok.refresh_token }),
    })).json();
    assert.ok(refreshed.access_token);
    const reused = await call(e, '/oauth/token', {
      method: 'POST', body: form({ grant_type: 'refresh_token', client_id: client, refresh_token: tok.refresh_token }),
    });
    assert.equal(reused.status, 400);
  });

  it('refuses unknown redirect URIs, no PKCE, cross-site approval and strangers', async () => {
    const e = env();
    const client = await registered(e);
    const q = (o) => `/api/oauth/authorize?${form({
      client_id: client, redirect_uri: 'https://agent.example/callback', response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256', ...o,
    })}`;
    assert.equal((await call(e, q({ redirect_uri: 'https://evil.example/cb' }), {}, { who: ada(e) })).status, 400);
    const plain = await call(e, q({ code_challenge_method: 'plain' }), {}, { who: ada(e) });
    assert.equal(new URL(plain.headers.get('location')).searchParams.get('error'), 'invalid_request');
    const stranger = await call(e, q({}), {}, { who: async () => null });
    assert.equal(new URL(stranger.headers.get('location')).searchParams.get('error'), 'access_denied');
    const page = await (await call(e, q({}), {}, { who: ada(e) })).text();
    const fields = Object.fromEntries([...page.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const cross = await call(e, '/api/oauth/authorize', {
      method: 'POST', headers: { origin: 'https://evil.example' }, body: form({ ...fields, decision: 'approve' }),
    }, { who: ada(e) });
    assert.equal(cross.status, 400);
  });

  it('refuses a tampered or expired consent path, and a consent page that lost its query', async () => {
    const e = env();
    const client = await registered(e);
    const q = form({
      client_id: client, redirect_uri: 'https://agent.example/callback', response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256',
    });
    const path = new URL((await call(e, `/oauth/authorize?${q}`)).headers.get('location')).pathname;
    const [data, mac] = path.split('/').pop().split('.');
    const forged = `/api/oauth/consent/${data.slice(0, -2)}AA.${mac}`;
    assert.equal((await call(e, forged, {}, { who: ada(e) })).status, 400);
    const later = await call(e, path, {}, { who: ada(e), now: NOW + 11 * 60 * 1000 });
    assert.equal(later.status, 400);
    assert.match(await (await call(e, '/api/oauth/authorize', {}, { who: ada(e) })).text(), /lost its parameters/);
    assert.equal((await call(e, `/oauth/authorize?${form({ client_id: 'nope', redirect_uri: 'https://agent.example/callback' })}`)).status, 400);
  });

  it('answers /mcp without a token with the challenge pointing at our metadata', async () => {
    const res = await mcp(new Request(`${ORIGIN}/mcp`, { method: 'POST', body: '{}' }), env());
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate'), /resource_metadata="https:\/\/inbox\.example\/\.well-known\/oauth-protected-resource"/);
  });
});

/* eslint-disable no-await-in-loop -- one after another: each sees what the one before it left */
describe('oauth while D1 is overloaded', () => {
  const BUSY = 'D1_ERROR: D1 DB is overloaded. Requests queued for too long.';
  const CALLBACK = 'https://agent.example/callback';
  /** Makes D1 fail all it is asked with `message`, until the function returned is called. */
  const failing = (e, message = BUSY) => {
    const { prepare, batch } = e.DB;
    const fail = async () => {
      throw new Error(message);
    };
    const stmt = { first: fail, all: fail, run: fail };
    Object.assign(e.DB, { prepare: () => ({ ...stmt, bind: () => stmt }), batch: fail });
    return () => Object.assign(e.DB, { prepare, batch });
  };
  const refresh = (e, client, token) => call(e, '/oauth/token', {
    method: 'POST',
    body: form({ grant_type: 'refresh_token', client_id: client, refresh_token: token }),
  });
  /** A client signed in: its id and tokens. */
  async function signedInClient(e) {
    const client = await registered(e);
    const { res } = await approve(e, client);
    const code = new URL(res.headers.get('location')).searchParams.get('code');
    const tokens = await (await call(e, '/oauth/token', {
      method: 'POST',
      body: form({
        grant_type: 'authorization_code', client_id: client, code, redirect_uri: CALLBACK, code_verifier: VERIFIER,
      }),
    })).json();
    return { client, tokens };
  }

  it('answers what a client calls with a 503 to retry, an OAuth error with CORS', async () => {
    const e = { ...env(), DEVICE_LIMIT: { limit: async () => ({ success: true }) } };
    const { client, tokens } = await signedInClient(e);
    failing(e);
    const all = [
      await refresh(e, client, tokens.refresh_token),
      await call(e, '/oauth/revoke', { method: 'POST', body: form({ token: tokens.refresh_token }) }),
      await call(e, '/oauth/device_authorization', { method: 'POST', body: form({ client_id: client }) }),
      await call(e, '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [CALLBACK] }) }),
    ];
    for (const res of all) {
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('retry-after'), '2');
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal((await res.json()).error, 'temporarily_unavailable');
    }
  });

  it('answers the pages with a 503 too, and the form sent again still approves', async () => {
    const e = env();
    const client = await registered(e);
    const q = form({
      client_id: client, redirect_uri: CALLBACK, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256',
    });
    const start = await call(e, `/oauth/authorize?${q}`);
    const consent = new URL(start.headers.get('location')).pathname;
    const html = await (await call(e, consent, {}, { who: ada(e) })).text();
    const fields = Object.fromEntries([...html.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const answer = () => call(e, '/api/oauth/authorize', {
      method: 'POST', headers: { origin: ORIGIN }, body: form({ ...fields, decision: 'approve' }),
    }, { who: async () => ({ id: 1, name: 'Ada' }) });
    const heal = failing(e);
    for (const res of [await call(e, `/oauth/authorize?${q}`), await call(e, consent), await answer()]) {
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('retry-after'), '2');
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    }
    heal();
    assert.equal((await answer()).status, 302);
  });

  it('leaves a refresh token turned away good for the next try, once', async () => {
    const e = env();
    const { client, tokens } = await signedInClient(e);
    const before = e.DB.rows('SELECT hash FROM oauth_tokens ORDER BY hash');
    // The client is found, and D1 turns the redemption away: at once, or in the middle of the
    // batch, which is one transaction.
    const { batch } = e.DB;
    const half = (statements) => batch([statements[0], {
      execute() {
        throw new Error(BUSY);
      },
    }]);
    const whole = async () => {
      throw new Error(BUSY);
    };
    for (const turned of [whole, half]) {
      e.DB.batch = turned;
      assert.equal((await refresh(e, client, tokens.refresh_token)).status, 503);
      assert.deepEqual(e.DB.rows('SELECT hash FROM oauth_tokens ORDER BY hash'), before);
    }
    e.DB.batch = batch;
    const again = await refresh(e, client, tokens.refresh_token);
    assert.equal(again.status, 200);
    const next = await again.json();
    assert.equal((await refresh(e, client, tokens.refresh_token)).status, 400);
    assert.equal((await refresh(e, client, next.refresh_token)).status, 200);
  });

  it('leaves every other error of D1 a 500, the Worker\'s', async () => {
    const e = env();
    const { client, tokens } = await signedInClient(e);
    failing(e, 'D1_ERROR: no such column: nope');
    await assert.rejects(refresh(e, client, tokens.refresh_token), /no such column/);
  });
});

describe('the device flow, for clients without a browser', () => {
  const MIN = 60 * 1000;
  const PAGE = '/api/oauth/device';
  const LETTERS = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;

  /** As Cloudflare's: every ask counts, and those over the limit of a minute are refused. */
  const limiter = (limit = 10) => {
    const asked = new Map();
    return {
      asked,
      async limit({ key }) {
        asked.set(key, (asked.get(key) || 0) + 1);
        return { success: asked.get(key) <= limit };
      },
    };
  };
  const deviceEnv = () => ({
    PUBLIC_ORIGIN: ORIGIN,
    TOKEN_KEY: 'k',
    DEVICE_LIMIT: limiter(),
    DB: d1({
      teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'admin', name: 'Admin' }],
      people: [
        {
          id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['helix', 'admin'],
        },
        {
          id: 2, email: 'bo@staff.example', name: 'Bo', staff: 1, teams: ['helix'],
        },
      ],
    }),
  });
  const is = (e, id) => ({ who: async () => personById(e, id) });
  const devices = (e) => e.DB.rows('SELECT * FROM oauth_devices');
  const tokens = (e) => e.DB.rows('SELECT * FROM oauth_tokens');

  async function register(e, body = {}) {
    const res = await call(e, '/oauth/register', {
      method: 'POST', body: JSON.stringify({ client_name: 'Some agent', grant_types: [DEVICE_GRANT], ...body }),
    });
    return { status: res.status, body: await res.json() };
  }

  /** A machine starts signing in, from `ip` and `cf`, as Cloudflare says. */
  async function start(e, client, {
    now = NOW, ip = '192.0.2.1', cf = { city: 'Basel', country: 'CH' }, fields = {},
  } = {}) {
    const request = new Request(`${ORIGIN}/oauth/device_authorization`, {
      method: 'POST', headers: { 'cf-connecting-ip': ip }, body: form({ client_id: client, ...fields }),
    });
    Object.defineProperty(request, 'cf', { value: cf });
    const res = await oauth(request, e, new URL(request.url), { now });
    return { status: res.status, headers: res.headers, ...await res.json() };
  }

  const fieldsIn = (html) => Object.fromEntries([...html.matchAll(/<input[^>]* name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  async function post(e, person, fields, { now = NOW, origin = ORIGIN } = {}) {
    const res = await call(e, PAGE, { method: 'POST', headers: { origin }, body: form(fields) }, { ...is(e, person), now });
    return { status: res.status, headers: res.headers, html: await res.text() };
  }
  /** Types `code` into the page, as `person`: the question about it, or the page again. */
  async function type(e, person, code, options = {}) {
    const page = await call(e, PAGE, {}, { ...is(e, person), now: options.now || NOW });
    return post(e, person, { ...fieldsIn(await page.text()), user_code: code }, options);
  }
  const decide = (e, person, asked, decision, options) => post(e, person, {
    ...fieldsIn(asked.html), decision,
  }, options);
  async function settle(e, person, code, decision, options) {
    const asked = await type(e, person, code, options);
    assert.equal(asked.status, 200, asked.html);
    return decide(e, person, asked, decision, options);
  }

  async function poll(e, client, code, { now = NOW, json = false } = {}) {
    const fields = { grant_type: DEVICE_GRANT, client_id: client, device_code: code };
    const res = await call(e, '/oauth/token', {
      method: 'POST',
      ...(json ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(fields) } : { body: form(fields) }),
    }, { now });
    return { status: res.status, ...await res.json() };
  }
  async function begun(options) {
    const e = deviceEnv();
    const { body: { client_id: client } } = await register(e);
    return { e, client, ...await start(e, client, options) };
  }

  /**
   * A race: the batches of `db` with a statement that matches `pattern` wait until `n` of them do,
   * so each request has read what it goes by before the first of them writes.
   */
  function race(db, pattern, n) {
    const { prepare, batch } = db;
    let waiting = 0;
    let go;
    const all = new Promise((resolve) => {
      go = resolve;
    });
    Object.assign(db, {
      prepare: (sql) => {
        const s = prepare(sql);
        return { ...s, sql, bind: (...args) => ({ ...s.bind(...args), sql }) };
      },
      batch: async (statements) => {
        if (statements.some(({ sql }) => pattern.test(sql))) {
          waiting += 1;
          if (waiting === n) {
            go();
          }
          await all;
        }
        return batch(statements);
      },
    });
  }

  it('is in the discovery document, and off where nothing limits guessing', async () => {
    const e = deviceEnv();
    const meta = await (await call(e, '/.well-known/oauth-authorization-server')).json();
    assert.equal(meta.device_authorization_endpoint, `${ORIGIN}/oauth/device_authorization`);
    assert.deepEqual(meta.grant_types_supported, ['authorization_code', 'refresh_token', DEVICE_GRANT]);
    const { body: { client_id: client } } = await register(e);

    delete e.DEVICE_LIMIT;
    const off = await (await call(e, '/.well-known/oauth-authorization-server')).json();
    assert.equal(off.device_authorization_endpoint, undefined);
    assert.deepEqual(off.grant_types_supported, ['authorization_code', 'refresh_token']);
    assert.equal((await register(e)).status, 400);
    assert.equal((await poll(e, client, 'x')).error, 'unsupported_grant_type');
    const body = form({ client_id: client });
    for (const [path, init] of [
      ['/oauth/device_authorization', { method: 'POST', body }], ['/oauth/device', {}],
      [PAGE, {}], [PAGE, { method: 'POST', body }],
    ]) {
      assert.equal(await call(e, path, init, is(e, 1)), null, path);
    }
  });

  it('registers a client without redirect URIs only for it, which never gets a code', async () => {
    const e = deviceEnv();
    for (const grants of [undefined, [], ['authorization_code'], ['refresh_token'], DEVICE_GRANT]) {
      const none = await register(e, { grant_types: grants });
      assert.deepEqual([none.status, none.body.error], [400, 'invalid_redirect_uri'], String(grants));
    }
    assert.equal((await register(e, { redirect_uris: ['http://agent.example/cb'] })).status, 400);
    // What it asked for beyond that, it does not get.
    const { status, body } = await register(e, { grant_types: ['authorization_code', DEVICE_GRANT] });
    assert.equal(status, 201);
    assert.deepEqual([body.redirect_uris, body.grant_types, body.response_types], [[], ['refresh_token', DEVICE_GRANT], []]);
    const both = await register(e, { redirect_uris: ['https://agent.example/callback'], grant_types: undefined });
    assert.deepEqual([both.body.grant_types, both.body.response_types], [['authorization_code', 'refresh_token', DEVICE_GRANT], ['code']]);

    const q = {
      client_id: body.client_id, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256',
    };
    for (const uri of [undefined, '', 'https://agent.example/callback', 'http://localhost/cb']) {
      const params = { ...q, ...(uri === undefined ? {} : { redirect_uri: uri }) };
      const asked = form(params);
      assert.equal((await call(e, `/oauth/authorize?${asked}`)).status, 400);
      assert.equal((await call(e, `/api/oauth/authorize?${asked}`, {}, is(e, 1))).status, 400);
      assert.equal((await call(e, '/api/oauth/authorize', {
        method: 'POST', headers: { origin: ORIGIN }, body: form({ ...params, decision: 'approve' }),
      }, is(e, 1))).status, 400);
    }
    const token = await call(e, '/oauth/token', { method: 'POST', body: form({ grant_type: 'authorization_code', client_id: body.client_id, code: 'x' }) });
    assert.equal((await token.json()).error, 'invalid_grant');
  });

  it('starts with two codes, and keeps only their hashes', async () => {
    const { e, client, ...res } = await begun({ fields: { scope: 'opspile', resource: `${ORIGIN}/mcp` } });
    assert.equal(res.status, 200);
    assert.match(res.user_code, LETTERS);
    assert.ok(res.device_code.length >= 43);
    assert.deepEqual([res.verification_uri, res.expires_in, res.interval], [`${ORIGIN}/oauth/device`, 600, 5]);
    // A link that brings its code would need one click of a victim.
    assert.equal(res.verification_uri_complete, undefined);
    const [row] = devices(e);
    assert.deepEqual([row.client, row.city, row.country, row.resource], [client, 'Basel', 'CH', `${ORIGIN}/mcp`]);
    const kept = JSON.stringify(row).toUpperCase();
    const typed = res.user_code.replace('-', '');
    const sha = (x) => b64url(createHash('sha256').update(x).digest()).toUpperCase();
    for (const secret of [
      res.device_code.toUpperCase(), res.user_code, typed, sha(typed), sha(res.user_code),
    ]) {
      assert.ok(!kept.includes(secret), 'neither a code nor a bare hash of the short one');
    }
    // Every start has codes of its own.
    assert.notEqual((await start(e, client)).user_code, res.user_code);

    const json = await call(e, '/oauth/device_authorization', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_id: client }),
    });
    assert.match((await json.json()).user_code, LETTERS);
    assert.equal(json.headers.get('access-control-allow-origin'), '*');
    assert.equal(json.headers.get('cache-control'), 'no-store');
    assert.equal((await call(e, '/oauth/device_authorization', { method: 'OPTIONS' })).status, 204);
    const unknown = await start(e, 'nobody');
    assert.deepEqual([unknown.status, unknown.error], [401, 'invalid_client']);
  });

  it('limits the starts of an address, and of an IPv6 network as one', async () => {
    const e = deviceEnv();
    const { body: { client_id: client } } = await register(e);
    for (let i = 0; i < 10; i += 1) {
      assert.equal((await start(e, client)).status, 200);
    }
    const over = await start(e, client);
    assert.deepEqual([over.status, over.error, over.headers.get('retry-after')], [429, 'slow_down', '60']);
    assert.equal(devices(e).length, 10);
    assert.equal((await start(e, client, { ip: '192.0.2.2' })).status, 200);
    e.DEVICE_LIMIT.asked.clear();
    for (const ip of [
      '2001:db8:0:7::1', '2001:db8:0:7:aaaa:bbbb:cccc:dddd', '2001:db8:0:8::1', '2001:db8::1',
    ]) {
      await start(e, client, { ip });
    }
    assert.deepEqual([...e.DEVICE_LIMIT.asked], [['start:2001:db8:0:7', 2], ['start:2001:db8:0:8', 1], ['start:2001:db8:0:0', 1]]);
  });

  it('leads from the short address to the page, which takes no code from a link', async () => {
    const { e, user_code: code } = await begun();
    const res = await call(e, `/oauth/device?user_code=${code}`);
    assert.deepEqual([res.status, res.headers.get('location')], [302, `${ORIGIN}${PAGE}`]);
    const page = await call(e, `${PAGE}?user_code=${code}`, {}, is(e, 1));
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.ok(!html.includes(code));
    assert.match(html, /<input id="code"[^>]* name="user_code"/);
    assert.match(html, /If somebody sent you a code, stop here/);
  });

  it('signs a machine in: the code typed, who asks shown, approved, polled, used and refreshed', async () => {
    const { e, client, ...started } = await begun();
    assert.equal((await poll(e, client, started.device_code)).error, 'authorization_pending');
    // Typed as people type.
    const now = NOW + 2 * MIN;
    const asked = await type(e, 1, ` ${started.user_code.replace('-', '').toLowerCase()} `, { now });
    assert.equal(asked.status, 200);
    assert.match(asked.html, /Whoever started this sign-in gets to read the inbox of your teams, and to reply, react and\s+resolve as <b>Ada<\/b>/);
    assert.match(asked.html, /Approve only if you started it yourself, just now, on a machine you control\./);
    assert.match(asked.html, /Never approve a code somebody sent you/);
    assert.ok(asked.html.includes(`2 minutes ago (${new Date(NOW).toISOString().slice(11, 16)} UTC)`));
    assert.match(asked.html, /Basel, Switzerland/);
    assert.match(asked.html, /<dt>Calls itself<\/dt><dd><q><bdi>Some agent<\/bdi><\/q>/);
    assert.match(asked.html, /nobody checked that name/);
    assert.ok(asked.html.includes(started.user_code));
    // Shown is not approved.
    assert.equal((await poll(e, client, started.device_code, { now })).error, 'authorization_pending');

    const done = await decide(e, 1, asked, 'approve', { now });
    assert.deepEqual([done.status, /<h1>Approved<\/h1>/.test(done.html)], [200, true]);
    // It can be undone, and the way there is a plain link: the page has no script.
    assert.match(done.html, /It can be undone: <a href="\/inbox\/@me#connected-agents">Your connected agents<\/a>/);
    const tok = await poll(e, client, started.device_code, { now, json: true });
    assert.deepEqual([tok.status, tok.token_type, tok.expires_in, tok.scope], [200, 'Bearer', 3600, 'opspile']);
    assert.deepEqual(devices(e), []);
    const used = await poll(e, client, started.device_code, { now });
    assert.deepEqual([used.status, used.error], [400, 'invalid_grant']);

    const rpc = await mcp(new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} },
      }),
    }), e);
    assert.match(JSON.stringify(await rpc.json()), /Ada/);
    const refreshed = await call(e, '/oauth/token', {
      method: 'POST', body: form({ grant_type: 'refresh_token', client_id: client, refresh_token: tok.refresh_token }),
    });
    assert.ok((await refreshed.json()).access_token);
  });

  it('works for a client with redirect URIs too', async () => {
    const e = deviceEnv();
    const client = await registered(e);
    const started = await start(e, client);
    await settle(e, 1, started.user_code, 'approve');
    assert.ok((await poll(e, client, started.device_code)).access_token);
  });

  it('says where a sign-in came from only as far as it knows', async () => {
    const e = deviceEnv();
    const { body: { client_id: client } } = await register(e);
    for (const [cf, place] of [
      [{ country: 'T1' }, 'the Tor network'], [{ country: 'XX' }, 'unknown'], [null, 'unknown'],
      [{ country: 'CH' }, 'Switzerland'], [{ country: '??', city: '<b>' }, '&lt;b&gt;, ??'],
    ]) {
      const { user_code: code } = await start(e, client, { cf });
      assert.ok((await type(e, 1, code)).html.includes(`<dt>From (roughly)</dt><dd>${place}</dd>`), place);
    }
  });

  it('has a poll wait, and writes nothing for one too soon', async () => {
    const { e, client, device_code: code } = await begun();
    const at = (s) => poll(e, client, code, { now: NOW + s * 1000 });
    const polled = () => devices(e)[0].polled_at;
    assert.deepEqual([(await at(0)).status, (await at(5)).error], [400, 'authorization_pending']);
    const last = polled();
    assert.equal((await at(6)).error, 'slow_down');
    assert.equal((await at(8)).error, 'slow_down');
    assert.equal(polled(), last);
    assert.equal((await at(10)).error, 'authorization_pending');
    assert.notEqual(polled(), last);
    assert.equal((await poll(e, client, 'nobody-has-this')).error, 'invalid_grant');
    assert.equal((await poll(e, client, undefined)).error, 'invalid_grant');
  });

  it('gives nothing when it was denied, and says so', async () => {
    const { e, client, ...started } = await begun();
    const done = await settle(e, 1, started.user_code, 'deny');
    assert.match(done.html, /<h1>Denied<\/h1>/);
    const res = await poll(e, client, started.device_code);
    assert.deepEqual([res.status, res.error], [400, 'access_denied']);
    // Nor does approving it after all.
    assert.equal((await type(e, 1, started.user_code)).status, 400);
    assert.equal((await poll(e, client, started.device_code)).error, 'access_denied');
    assert.deepEqual(tokens(e), []);
  });

  it('gives nothing once it ran out, approved or not', async () => {
    const { e, client, ...started } = await begun();
    const late = { now: NOW + 10 * MIN };
    assert.equal((await poll(e, client, started.device_code, late)).error, 'expired_token');
    // The question was shown in time, and answered late.
    const asked = await type(e, 1, started.user_code, { now: NOW + 9 * MIN });
    const gone = await decide(e, 1, asked, 'approve', late);
    assert.deepEqual([gone.status, /This code no longer works/.test(gone.html)], [410, true]);
    assert.equal((await type(e, 1, started.user_code, late)).status, 400);
    // Approved in time, and polled late.
    assert.match((await decide(e, 1, asked, 'approve', { now: NOW + 9 * MIN })).html, /<h1>Approved/);
    assert.equal((await poll(e, client, started.device_code, late)).error, 'expired_token');
    assert.deepEqual(tokens(e), []);
  });

  it('gives another client nothing, and leaves the sign-in to its own', async () => {
    const { e, client, ...started } = await begun();
    const { body: { client_id: other } } = await register(e, { client_name: 'Another' });
    assert.equal((await poll(e, other, started.device_code)).error, 'invalid_grant');
    await settle(e, 1, started.user_code, 'approve');
    assert.equal((await poll(e, other, started.device_code)).error, 'invalid_grant');
    assert.deepEqual(tokens(e), []);
    assert.ok((await poll(e, client, started.device_code)).access_token);
  });

  it('is redeemed once when polls race', async () => {
    const { e, client, ...started } = await begun();
    await settle(e, 1, started.user_code, 'approve');
    race(e.DB, /^DELETE FROM oauth_devices/, 3);
    const res = await Promise.all([1, 2, 3].map(() => poll(e, client, started.device_code)));
    assert.equal(res.filter((r) => r.access_token).length, 1);
    assert.deepEqual(res.filter((r) => !r.access_token).map((r) => r.error), ['invalid_grant', 'invalid_grant']);
    assert.equal(tokens(e).length, 2, 'one access and one refresh token');
  });

  it('is decided once, by one person, when answers race', async () => {
    const DECIDES = /^UPDATE oauth_devices SET approved/;
    for (const answers of [['approve', 'deny'], ['deny', 'approve'], ['approve', 'approve']]) {
      const { e, client, ...started } = await begun();
      const asked = [await type(e, 1, started.user_code), await type(e, 2, started.user_code)];
      race(e.DB, DECIDES, 2);
      const said = await Promise.all(asked.map((a, i) => decide(e, i + 1, a, answers[i])));
      // Whoever came first decided, and the other is told that it was not them.
      const first = said.findIndex((r) => r.status === 200);
      assert.deepEqual(said.map((r) => r.status).toSorted(), [200, 410], answers.join());
      assert.match(said[first].html, answers[first] === 'deny' ? /<h1>Denied/ : /<h1>Approved/);
      const res = await poll(e, client, started.device_code);
      assert.equal(res.error, answers[first] === 'deny' ? 'access_denied' : undefined);
      assert.deepEqual([...new Set(tokens(e).map((t) => t.person))], answers[first] === 'deny' ? [] : [first + 1]);
    }
    // One person's double click says what they decided; their second mind comes too late.
    const { e, client, ...started } = await begun();
    const asked = await type(e, 1, started.user_code);
    race(e.DB, DECIDES, 2);
    const twice = await Promise.all([decide(e, 1, asked, 'approve'), decide(e, 1, asked, 'approve')]);
    const deny = await decide(e, 1, asked, 'deny');
    for (const r of [...twice, deny]) {
      assert.match(r.html, /<h1>Approved<\/h1>/);
    }
    assert.ok((await poll(e, client, started.device_code)).access_token);
  });

  it('limits the codes a person tries, the right one after them too', async () => {
    const { e, user_code: code } = await begun();
    const wrong = await type(e, 2, 'BBBB-BBBB');
    assert.equal(wrong.status, 400);
    assert.match(wrong.html, /No sign-in is waiting for this code/);
    for (let i = 0; i < 9; i += 1) {
      await type(e, 2, 'BBBB-BBBB');
    }
    const over = await type(e, 2, code);
    assert.deepEqual([over.status, over.headers.get('retry-after')], [429, '60']);
    assert.match(over.html, /Too many codes/);
    assert.doesNotMatch(over.html, /Some agent/);
    // Each has their own.
    assert.equal((await type(e, 1, code)).status, 200);
  });

  it('takes an answer only from its own page, for this person and this code', async () => {
    const { e, client, ...started } = await begun();
    const other = await start(e, client);
    const asked = await type(e, 1, started.user_code);
    const fields = { ...fieldsIn(asked.html), decision: 'approve' };
    const entry = fieldsIn(await (await call(e, PAGE, {}, is(e, 1))).text());
    const refused = [
      await post(e, 1, fields, { origin: 'https://evil.example' }),
      await post(e, 2, fields),
      await post(e, 1, { ...fields, user_code: other.user_code }),
      await post(e, 1, { ...fields, nonce: entry.nonce }),
      await post(e, 1, { ...fields, nonce: '' }),
      await post(e, 1, fields, { now: NOW + 11 * MIN }),
      // Nor is the question shown for a code another site posts: the person types it.
      await post(e, 1, { ...entry, user_code: started.user_code }, { origin: 'https://evil.example' }),
      await post(e, 1, { user_code: started.user_code }),
      await post(e, 1, {}),
    ];
    for (const [i, r] of refused.entries()) {
      assert.equal(r.status, 400, `case ${i}`);
      assert.doesNotMatch(r.html, /Some agent|<h1>Approved/, `case ${i}`);
    }
    assert.deepEqual(devices(e).map((d) => d.approved), [null, null]);
    // Someone on no ops team sees nothing.
    const stranger = await call(e, PAGE, {}, { who: async () => null });
    assert.equal(stranger.status, 403);
    assert.equal((await call(e, PAGE, { method: 'POST', headers: { origin: ORIGIN }, body: form(fields) }, { who: async () => null })).status, 403);
  });

  it('has the consent page\'s rules: its styles, no script, its CSP, and a client\'s name as text', async () => {
    const e = deviceEnv();
    const { body: { client_id: client } } = await register(e, { client_name: '</q><script>alert(1)</script>' });
    const { user_code: code } = await start(e, client);
    const asked = await type(e, 1, code);
    const entry = await call(e, PAGE, {}, is(e, 1));
    const done = await decide(e, 1, asked, 'approve');
    const pages = [asked, { html: await entry.text(), headers: entry.headers }, done];
    for (const { html, headers } of pages) {
      assert.ok(html.startsWith(HEAD));
      assert.doesNotMatch(html, /<script|style="/);
      assert.equal(headers.get('content-security-policy'), 'default-src \'none\'; style-src \'unsafe-inline\'; font-src https://use.typekit.net; img-src \'self\'; form-action \'self\'; frame-ancestors \'none\'');
      assert.deepEqual([headers.get('x-frame-options'), headers.get('cache-control')], ['DENY', 'no-store']);
    }
    assert.match(asked.html, /&lt;script&gt;/);
    assert.match(asked.html, /<button class="primary" name="decision" value="approve">Approve<\/button>/);
    assert.match(asked.html, /<button class="danger" name="decision" value="deny">Deny<\/button>/);
  });

  it('gives an admin who views as someone else their own token, never that person\'s', async () => {
    const { e, client, ...started } = await begun();
    const { privateKey, publicKey } = await crypto.subtle.generateKey({
      name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['sign', 'verify']);
    const jwk = { ...await crypto.subtle.exportKey('jwk', publicKey), kid: 'k1' };
    const part = (o) => b64url(Buffer.from(JSON.stringify(o)));
    const signed = `${part({ alg: 'RS256', kid: 'k1' })}.${part({
      aud: ['aud'], iss: 'https://team.example', exp: NOW / 1000 + 600, email: 'ada@staff.example',
    })}`;
    const jwt = `${signed}.${b64url(Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, Buffer.from(signed))))}`;
    Object.assign(e, { ACCESS_TEAM_DOMAIN: 'https://team.example', ACCESS_AUD: 'aud' });
    resetKeyCache();
    const options = { now: NOW, fetchImpl: async () => Response.json({ keys: [jwk] }) };
    const headers = { 'cf-access-jwt-assertion': jwt, 'x-opspile-as': '2', origin: ORIGIN };
    const as = async (who, body) => {
      const res = await call(e, `${PAGE}?as=2`, { headers, ...(body ? { method: 'POST', body: form(body) } : {}) }, { who });
      return { status: res.status, html: await res.text() };
    };
    // What the Worker gives it (src/index.js): Ada, who is signed in, and not Bo, whom she views.
    const mine = (r) => signedIn(r, e, options);
    const entry = await as(mine);
    const asked = await as(mine, { ...fieldsIn(entry.html), user_code: started.user_code });
    assert.match(asked.html, /resolve as <b>Ada<\/b>/);
    // The viewed person, were `who` ever to say them, approves nothing.
    const viewed = (r) => viewer(r, e, options);
    assert.equal((await viewed(new Request(`${ORIGIN}${PAGE}`, { headers }))).id, 2);
    assert.equal((await as(viewed)).status, 403);
    assert.equal((await as(viewed, { ...fieldsIn(asked.html), decision: 'approve' })).status, 403);
    assert.equal(devices(e)[0].approved, null);

    assert.match((await as(mine, { ...fieldsIn(asked.html), decision: 'approve' })).html, /<h1>Approved/);
    assert.ok((await poll(e, client, started.device_code)).access_token);
    assert.deepEqual([...new Set(tokens(e).map((t) => t.person))], [1]);
    resetKeyCache();
  });

  it('logs nothing', async (t) => {
    const said = ['log', 'info', 'warn', 'error', 'debug'].map((m) => t.mock.method(console, m, () => {}));
    const { e, client, ...started } = await begun();
    await type(e, 1, 'BBBB-BBBB');
    await poll(e, client, started.device_code);
    await settle(e, 1, started.user_code, 'approve');
    await poll(e, client, 'nobody-has-this');
    await poll(e, client, started.device_code);
    assert.deepEqual(said.map((m) => m.mock.callCount()), [0, 0, 0, 0, 0]);
  });

  it('is forgotten by the cron once it ran out', async () => {
    const { e, client, ...started } = await begun();
    await start(e, client, { now: NOW + MIN });
    const pruned = await pruneOauth(e, new Date(NOW + 10 * MIN + 1));
    assert.deepEqual(pruned, { codes: 1, tokens: 0, connections: 0 });
    assert.equal(devices(e).length, 1);
    assert.equal((await poll(e, client, started.device_code, { now: NOW + 11 * MIN })).error, 'invalid_grant');
  });
});
