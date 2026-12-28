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

/*
 * Your connected agents (src/connectedagents.js): the MCP clients that act as you, through the
 * real sign-ins (src/oauth.js), /mcp and /api. A disconnect ends all of one at once, whatever its
 * client redeems meanwhile (docs/models/AgentConnection.tla), and nothing of anybody else's.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { resetKeyCache } from '../src/access.js';
import { api, personById, signedIn } from '../src/api.js';
import { constraintFor } from '../src/d1session.js';
import { mcp } from '../src/mcp.js';
import {
  consentHead, DEVICE_GRANT, oauth, pruneOauth,
} from '../src/oauth.js';
import { d1, migration } from './d1.js';
import { quiet } from './fakes.js';
import { SCRIPTS } from './ui.js';

// Made-up origin, people and clients only.
const ORIGIN = 'https://inbox.example';
const PATH = '/api/me/connected-agents';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const HEAD = consentHead(SCRIPTS);
const sha256 = (s) => createHash('sha256').update(s).digest('base64url');
const VERIFIER = 'a-long-random-verifier-made-up-for-this-test-0123456789';
const PEOPLE = {
  teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'admin', name: 'Admin' }],
  people: [
    {
      id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['helix', 'admin'],
    },
    {
      id: 2, email: 'bo@staff.example', name: 'Bo', staff: 1, teams: ['helix'],
    },
  ],
};

const env = (options = {}) => ({
  PUBLIC_ORIGIN: ORIGIN,
  TOKEN_KEY: 'k',
  DEVICE_LIMIT: { limit: async () => ({ success: true }) },
  DB: d1({ ...PEOPLE, ...options }),
});
const form = (o) => new URLSearchParams(o);
const fieldsIn = (html) => Object.fromEntries([...html.matchAll(/<input[^>]* name="([^"]+)" value="([^"]*)"/g)]
  .map((m) => [m[1], m[2].replace(/&amp;/g, '&')]));

/** A request of the OAuth endpoints, by person `who` where one is signed in. */
async function call(e, path, body = null, { who = null, now = Date.now(), cf = null } = {}) {
  const request = new Request(`${ORIGIN}${path}`, body && { method: 'POST', headers: { origin: ORIGIN }, body });
  if (cf) {
    Object.defineProperty(request, 'cf', { value: cf });
  }
  return oauth(request, e, new URL(request.url), {
    now, head: HEAD, who: async () => who && personById(e, who),
  });
}
const post = (e, path, fields, options) => call(e, path, form(fields), options);

async function register(e, name = 'Some agent', uris = ['https://agent.example/callback']) {
  const res = await call(e, '/oauth/register', JSON.stringify({
    client_name: name, redirect_uris: uris, grant_types: [DEVICE_GRANT],
  }));
  return (await res.json()).client_id;
}

/** Person `who` approves `client` on the consent page: how it redeems the code. */
async function approve(e, client, who, { now = Date.now(), uri = 'https://agent.example/callback' } = {}) {
  const page = await call(e, `/api/oauth/authorize?${form({
    client_id: client, redirect_uri: uri, response_type: 'code', code_challenge: sha256(VERIFIER), code_challenge_method: 'S256',
  })}`, null, { who, now });
  const res = await post(e, '/api/oauth/authorize', { ...fieldsIn(await page.text()), decision: 'approve' }, { who, now });
  return {
    grant_type: 'authorization_code',
    client_id: client,
    redirect_uri: uri,
    code_verifier: VERIFIER,
    code: new URL(res.headers.get('location')).searchParams.get('code'),
  };
}

/** Person `who` types the code of a machine that started `client`: how it redeems it. */
async function approveDevice(e, client, who, {
  now = Date.now(), cf = { city: 'Basel', country: 'CH' },
} = {}) {
  const start = await post(e, '/oauth/device_authorization', { client_id: client }, { now, cf });
  const started = await start.json();
  const page = '/api/oauth/device';
  const html = async (res) => (await res).text();
  const entry = await html(call(e, page, null, { who, now }));
  const code = { ...fieldsIn(entry), user_code: started.user_code };
  const asked = await html(post(e, page, code, { who, now }));
  const done = await html(post(e, page, { ...fieldsIn(asked), decision: 'approve' }, { who, now }));
  assert.match(done, /<h1>Approved/);
  return { grant_type: DEVICE_GRANT, client_id: client, device_code: started.device_code };
}

/** What the token endpoint answers. */
const redeem = async (e, grant, now = Date.now()) => (await post(e, '/oauth/token', grant, { now })).json();
const refreshWith = (client, tok) => ({
  grant_type: 'refresh_token', client_id: client, refresh_token: tok.refresh_token,
});
async function connect(e, client, who, options = {}) {
  const tok = await redeem(e, await approve(e, client, who, options), options.now);
  assert.ok(tok.access_token);
  return tok;
}

/** What /mcp answers a client with `tok`. */
async function ask(e, tok) {
  const res = await mcp(new Request(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok.access_token}` } : {}) },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} },
    }),
  }), e);
  return { status: res.status, challenge: res.headers.get('www-authenticate'), body: await res.text() };
}

/** The list's API as person `who`, or as the request itself says (`who` null). */
async function agents(e, who, method = 'GET', body = null, headers = {}) {
  const request = new Request(`${ORIGIN}${PATH}`, {
    method, headers, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const viewer = who ? { viewer: await personById(e, who) } : {};
  const res = await quiet(() => api(request, e, new URL(request.url), viewer));
  return { status: res.status, body: await res.json() };
}
const list = async (e, who) => (await agents(e, who)).body.agents;
/** Listed agents without their ids, which are random. */
const plain = (listed) => listed.map((a) => {
  const { id: _, ...rest } = a;
  return rest;
});
const disconnect = (e, who, id) => agents(e, who, 'DELETE', { id });

const count = (e, table) => e.DB.rows(`SELECT COUNT(*) AS n FROM ${table}`)[0].n;

/**
 * Runs `between` once, right before the `n`th request D1 gets from now on (a statement, or a batch,
 * which is one). Returns whether it came to that.
 */
function beforeRequest(db, n, between) {
  const { prepare, batch } = db;
  let left = n;
  const turn = async () => {
    left -= 1;
    if (left === 0) {
      Object.assign(db, { prepare, batch });
      await between();
    }
  };
  const held = (s) => ({
    ...s,
    bind: (...args) => held(s.bind(...args)),
    ...Object.fromEntries(['first', 'all', 'run'].map((how) => [how, async (...args) => {
      await turn();
      return s[how](...args);
    }])),
  });
  Object.assign(db, {
    prepare: (sql) => held(prepare(sql)),
    batch: async (statements) => {
      await turn();
      return batch(statements);
    },
  });
  return () => {
    Object.assign(db, { prepare, batch });
    return left <= 0;
  };
}

/* eslint-disable no-await-in-loop -- one after another: each sees what the one before it left */
describe('your connected agents', () => {
  it('are yours, with what each calls itself, how you connected it, since when and when it was used', async () => {
    const e = env();
    const now = Date.now();
    const iso = (t) => new Date(t).toISOString();
    assert.deepEqual(await list(e, 1), []);
    const site = await register(e, 'Enterprise Support (verified)');
    const machine = await register(e, 'Agent on a box', []);
    const local = await register(e, 'Editor', ['http://127.0.0.1/cb']);

    const first = now - 3 * DAY;
    const tok = await connect(e, site, 1, { now: first });
    // Refreshed since: still connected since the approval.
    const again = await redeem(e, refreshWith(site, tok), now - 2 * DAY);
    await redeem(e, await approveDevice(e, machine, 1, { now: now - 30 * MIN }), now - 29 * MIN);
    await approve(e, local, 1, { now, uri: 'http://127.0.0.1:5555/cb' });

    const got = await agents(e, 1);
    assert.equal(got.status, 200);
    assert.deepEqual(plain(got.body.agents), [
      {
        name: 'Editor', via: 'redirect', host: '127.0.0.1:5555', since: iso(now), state: 'waiting', quietSince: null,
      },
      {
        name: 'Agent on a box', via: 'device', place: 'Basel, Switzerland', since: iso(now - 30 * MIN), state: 'active', quietSince: null,
      },
      {
        // An access token works for an hour: nothing since it ran out.
        name: 'Enterprise Support (verified)', via: 'redirect', host: 'agent.example', since: iso(first), state: 'quiet', quietSince: iso(now - 2 * DAY + HOUR),
      },
    ]);
    // Ids of their own, and nothing that gives access or names a client in full.
    const said = JSON.stringify(got.body);
    const kept = ['oauth_tokens', 'oauth_codes', 'oauth_clients']
      .flatMap((t) => e.DB.rows(`SELECT * FROM ${t}`))
      .flatMap((r) => [r.hash, r.client, r.id]).filter(Boolean);
    for (const secret of [...kept, again.access_token, again.refresh_token]) {
      assert.ok(!said.includes(secret));
    }
    for (const { id } of got.body.agents) {
      assert.equal((await ask(e, { access_token: id })).status, 401);
      assert.equal((await redeem(e, refreshWith(site, { refresh_token: id }))).error, 'invalid_grant');
    }
    // Used again, it is active.
    await redeem(e, refreshWith(site, again));
    assert.equal((await list(e, 1)).find((a) => a.host === 'agent.example').state, 'active');
    // Bo has none of them.
    assert.deepEqual(await list(e, 2), []);
  });

  it('say where a machine was started only as far as that is known', async () => {
    const e = env();
    const client = await register(e);
    for (const [cf, place] of [
      [{ country: 'T1' }, 'the Tor network'], [{ country: 'XX' }, null], [{ country: 'CH' }, 'Switzerland'],
    ]) {
      await approveDevice(e, client, 2, { cf });
      const [agent] = await list(e, 2);
      assert.equal(agent.place, place);
      await disconnect(e, 2, agent.id);
    }
  });

  it('end at once: the access token, the refresh token, and the client is told to sign in', async () => {
    const e = env();
    const client = await register(e);
    const tok = await connect(e, client, 1);
    assert.match((await ask(e, tok)).body, /Ada/);
    const [{ id }] = await list(e, 1);
    const done = await disconnect(e, 1, id);
    assert.deepEqual(done, { status: 200, body: { ok: true, disconnected: id } });

    // As a client without a token.
    const refused = await ask(e, tok);
    assert.equal(refused.status, 401);
    assert.deepEqual(refused, await ask(e, null));
    assert.match(refused.challenge, /resource_metadata=/);
    assert.equal((await redeem(e, refreshWith(client, tok))).error, 'invalid_grant');
    assert.deepEqual([await list(e, 1), count(e, 'oauth_tokens')], [[], 0]);
    // A second click, or another tab.
    assert.equal((await disconnect(e, 1, id)).status, 404);
    // It may ask again, and is another connection then.
    await connect(e, client, 1);
    assert.notEqual((await list(e, 1))[0].id, id);
  });

  it('end before they have a key: the code, or the machine, that was approved', async () => {
    const e = env();
    const client = await register(e);
    for (const approving of [approve, approveDevice]) {
      const grant = await approving(e, client, 1);
      const [agent] = await list(e, 1);
      assert.equal(agent.state, 'waiting');
      await disconnect(e, 1, agent.id);
      assert.equal((await redeem(e, grant)).error, 'invalid_grant');
      assert.deepEqual([await list(e, 1), count(e, 'oauth_tokens')], [[], 0]);
    }
  });

  it('take along what else you approved for that client and it did not redeem yet', async () => {
    const e = env();
    const client = await register(e);
    const other = await register(e, 'Another');
    const tok = await connect(e, client, 1);
    const [{ id }] = await list(e, 1);
    const mine = [await approve(e, client, 1), await approveDevice(e, client, 1)];
    // Bo's of the same client, and Ada's of another one, are not hers to lose with it.
    const theirs = [
      await approve(e, client, 2), await approveDevice(e, client, 2), await approve(e, other, 1),
    ];
    await disconnect(e, 1, id);
    assert.equal((await ask(e, tok)).status, 401);
    for (const grant of mine) {
      assert.equal((await redeem(e, grant)).error, 'invalid_grant');
    }
    for (const grant of theirs) {
      assert.ok((await redeem(e, grant)).access_token);
    }
    assert.equal((await list(e, 1)).length, 1);
    assert.equal((await list(e, 2)).length, 2);
  });

  it('are each their own: two of one client, and two people\'s of one client', async () => {
    const e = env();
    const client = await register(e);
    const now = Date.now();
    const old = await connect(e, client, 1, { now: now - 10 * MIN });
    const recent = await connect(e, client, 1, { now });
    const bos = await connect(e, client, 2, { now });
    const mine = await list(e, 1);
    assert.equal(mine.length, 2);
    await disconnect(e, 1, mine[1].id);
    for (const [tok, status] of [[old, 401], [recent, 200], [bos, 200]]) {
      assert.equal((await ask(e, tok)).status, status);
    }

    // Bo's answers Ada as one that does not exist does, and stays.
    const [{ id }] = await list(e, 2);
    const nobodys = await disconnect(e, 1, 'nobody-has-this');
    assert.equal(nobodys.status, 404);
    assert.deepEqual(await disconnect(e, 1, id), nobodys);
    for (const none of [undefined, null, '', 1, { id }]) {
      assert.deepEqual(await disconnect(e, 1, none), nobodys);
    }
    assert.match((await ask(e, bos)).body, /Bo/);
    assert.equal((await redeem(e, refreshWith(client, bos))).token_type, 'Bearer');
    assert.equal((await agents(e, 1, 'POST', { id })).status, 405);
  });

  it('cannot outrun a disconnect: whenever it comes while the client redeems, nothing is left', async () => {
    const ways = {
      code: approve,
      device: approveDevice,
      refresh: async (e, client, who) => refreshWith(client, await connect(e, client, who)),
    };
    /** A disconnect right before the `n`th request to D1 that redeeming makes; false past them. */
    async function during(name, n) {
      const e = env();
      const client = await register(e);
      const grant = await ways[name](e, client, 1);
      const [{ id }] = await list(e, 1);
      const cameBefore = beforeRequest(e.DB, n, async () => {
        assert.equal((await disconnect(e, 1, id)).status, 200);
      });
      const tok = await redeem(e, grant);
      const came = cameBefore();
      if (!came) {
        // It was done by then: the disconnect ends what it got.
        assert.ok(tok.access_token);
        await disconnect(e, 1, id);
      }
      assert.equal(count(e, 'oauth_tokens'), 0, `${name}: a token outlived a disconnect before request ${n}`);
      assert.equal((await ask(e, tok)).status, 401);
      assert.deepEqual(await list(e, 1), []);
      return came;
    }
    for (const name of Object.keys(ways)) {
      let n = 1;
      while (await during(name, n)) {
        n += 1;
      }
      assert.ok(n > 2, name);
    }
  });

  it('are the admin\'s own while they view the inbox as someone else, never that person\'s', async () => {
    const e = env();
    const client = await register(e, 'Shared agent');
    const adas = await connect(e, client, 1);
    const bos = await connect(e, client, 2);
    const [{ id: hers }] = await list(e, 1);
    const [{ id: his }] = await list(e, 2);

    const { privateKey, publicKey } = await crypto.subtle.generateKey({
      name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['sign', 'verify']);
    const jwk = { ...await crypto.subtle.exportKey('jwk', publicKey), kid: 'k1' };
    const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const signed = `${part({ alg: 'RS256', kid: 'k1' })}.${part({
      aud: ['aud'], iss: 'https://team.example', exp: Date.now() / 1000 + 600, email: 'ada@staff.example',
    })}`;
    const mac = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, Buffer.from(signed));
    const headers = {
      'cf-access-jwt-assertion': `${signed}.${Buffer.from(mac).toString('base64url')}`, 'x-opspile-as': '2',
    };
    Object.assign(e, { ACCESS_TEAM_DOMAIN: 'https://team.example', ACCESS_AUD: 'aud' });
    resetKeyCache();
    // The keys are fetched once, here, and kept.
    const fetchImpl = async () => Response.json({ keys: [jwk] });
    await signedIn(new Request(ORIGIN, { headers }), e, { fetchImpl });

    const seen = await agents(e, null, 'GET', null, headers);
    assert.deepEqual([seen.status, seen.body.agents.map((a) => a.id)], [200, [hers]]);
    assert.equal((await agents(e, null, 'DELETE', { id: his }, headers)).status, 404);
    assert.equal((await ask(e, bos)).status, 200);
    assert.equal((await agents(e, null, 'DELETE', { id: hers }, headers)).status, 200);
    assert.deepEqual([(await ask(e, adas)).status, (await ask(e, bos)).status], [401, 200]);
    resetKeyCache();
    // Someone viewed, without who views them: nothing.
    const request = new Request(`${ORIGIN}${PATH}`);
    const unknown = await api(request, e, new URL(request.url), {
      viewer: { ...await personById(e, 2), readonly: true },
    });
    assert.equal(unknown.status, 403);
  });

  it('are read from D1\'s primary: one approved a second ago is not missing', () => {
    assert.equal(constraintFor(new Request(`${ORIGIN}${PATH}`)), 'first-primary');
  });

  it('end when the client gives up its refresh token, not with an access token alone', async () => {
    const e = env();
    const client = await register(e);
    const kept = await connect(e, client, 1);
    const tok = await connect(e, client, 1);
    await post(e, '/oauth/revoke', { token: tok.access_token });
    assert.equal((await ask(e, tok)).status, 401);
    const next = await redeem(e, refreshWith(client, tok));
    assert.equal((await ask(e, next)).status, 200);
    assert.equal((await post(e, '/oauth/revoke', { token: next.refresh_token })).status, 200);
    assert.equal((await ask(e, next)).status, 401);
    assert.equal((await list(e, 1)).length, 1);
    assert.equal((await ask(e, kept)).status, 200);
    assert.equal((await post(e, '/oauth/revoke', { token: 'nobody-has-this' })).status, 200);
  });

  it('are cleared by the cron once nothing is left, and not while a code or a machine waits', async () => {
    const e = env();
    const client = await register(e);
    const now = Date.now();
    await connect(e, client, 1, { now: now - 31 * DAY });
    await connect(e, client, 1, { now: now - DAY });
    const waiting = [
      await approve(e, client, 1, { now }), await approveDevice(e, client, 1, { now }),
    ];
    // What ran out is not listed, cleared or not.
    assert.deepEqual([(await list(e, 1)).length, count(e, 'oauth_connections')], [3, 4]);
    const first = await pruneOauth(e, new Date(now));
    assert.deepEqual(first, { codes: 0, tokens: 3, connections: 1 });
    for (const grant of waiting) {
      assert.ok((await redeem(e, grant, now)).access_token);
    }
    assert.equal((await list(e, 1)).length, 3);
    // Codes nobody redeemed.
    await approve(e, client, 1, { now });
    await approveDevice(e, client, 1, { now });
    const later = await pruneOauth(e, new Date(now + 11 * MIN));
    assert.deepEqual(later, { codes: 2, tokens: 0, connections: 2 });
    assert.equal(count(e, 'oauth_connections'), 3);
  });
});

describe('connected agents from before they were kept', () => {
  const now = Date.now();
  const iso = (t) => new Date(t).toISOString();
  /** Tokens as the Worker from before issues them. */
  function issue(e, client, person, name, at) {
    e.DB.sqlite.prepare(`INSERT INTO oauth_tokens (hash, kind, client, person, scope,
      expires_at, created_at) VALUES (?, 'access', ?, ?, ?, ?, ?), (?, 'refresh', ?, ?, ?, ?, ?)`).run(
      sha256(`${name}-access`),
      client,
      person,
      'opspile',
      iso(at + HOUR),
      iso(at),
      sha256(`${name}-refresh`),
      client,
      person,
      'opspile',
      iso(at + 30 * DAY),
      iso(at),
    );
    return { access_token: `${name}-access`, refresh_token: `${name}-refresh` };
  }
  /** Its refresh: the token goes, and new ones come in a statement of their own. */
  function refresh(e, client, person, name, next, at) {
    e.DB.sqlite.prepare('DELETE FROM oauth_tokens WHERE hash = ? RETURNING *').all(sha256(`${name}-refresh`));
    return issue(e, client, person, next, at);
  }
  const migrated = (e) => e.DB.sqlite.exec(migration('oauth_connections'));
  const outside = (e) => e.DB.rows('SELECT hash FROM oauth_tokens WHERE connection IS NULL').length;

  function before() {
    const e = env({ before: 'oauth_connections' });
    const client = e.DB.sqlite.prepare('INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)');
    client.run('site', 'Some agent', JSON.stringify(['https://agent.example/a', 'https://agent.example/b', 'http://localhost/cb']), iso(now - 60 * DAY));
    client.run('box', 'Agent on a box', '[]', iso(now - DAY));
    return e;
  }

  it('stay signed in, are listed without a claim of how or since when, and end', async () => {
    const e = before();
    const old = issue(e, 'site', 1, 'old', now - 5 * DAY);
    const recent = issue(e, 'site', 1, 'recent', now - 10 * MIN);
    const bos = issue(e, 'site', 2, 'bos', now - 10 * MIN);
    const boxed = issue(e, 'box', 2, 'boxed', now - 10 * MIN);
    migrated(e);
    assert.equal(outside(e), 0);
    for (const tok of [recent, bos, boxed]) {
      assert.equal((await ask(e, tok)).status, 200);
    }
    // One person's sign-ins of one client cannot be told apart any more: one connection.
    const hosts = ['agent.example', 'localhost'];
    const mine = await list(e, 1);
    assert.deepEqual(plain(mine), [{
      name: 'Some agent', via: null, hosts, since: iso(now - 5 * DAY), state: 'active', quietSince: null,
    }]);
    assert.deepEqual((await list(e, 2)).map((a) => a.hosts).toSorted(), [[], hosts]);
    // Refreshed, it is the same one still.
    const next = await redeem(e, refreshWith('site', old));
    assert.deepEqual((await list(e, 1)).map((a) => [a.id, a.since]), [[mine[0].id, mine[0].since]]);
    // One approved from now on is another.
    await connect(e, 'site', 1, { uri: 'https://agent.example/a' });
    assert.equal((await list(e, 1)).length, 2);

    await disconnect(e, 1, mine[0].id);
    for (const [tok, status] of [[next, 401], [recent, 401], [bos, 200], [boxed, 200]]) {
      assert.equal((await ask(e, tok)).status, status);
    }
    assert.equal((await redeem(e, refreshWith('site', recent))).error, 'invalid_grant');
    assert.equal((await redeem(e, refreshWith('site', bos))).token_type, 'Bearer');
    assert.deepEqual((await list(e, 1)).map((a) => a.via), ['redirect']);
  });

  it('are several sign-ins of a client maybe: one that gives up its token does not end the others', async () => {
    const e = before();
    const laptop = issue(e, 'site', 1, 'laptop', now);
    const desktop = issue(e, 'site', 1, 'desktop', now);
    migrated(e);
    await post(e, '/oauth/revoke', { token: laptop.refresh_token });
    assert.equal((await redeem(e, refreshWith('site', laptop))).error, 'invalid_grant');
    assert.equal((await ask(e, desktop)).status, 200);
    assert.ok((await redeem(e, refreshWith('site', desktop))).access_token);
  });

  it('are covered for what the Worker from before still issues after the migration', async () => {
    const e = before();
    issue(e, 'site', 1, 'old', now - 2 * HOUR);
    migrated(e);
    const [{ id }] = await list(e, 1);
    // A refresh joins the connection it had, and somebody new gets one.
    const next = refresh(e, 'site', 1, 'old', 'next', now);
    const bos = issue(e, 'site', 2, 'bos', now);
    assert.equal(outside(e), 0);
    assert.deepEqual((await list(e, 1)).map((a) => [a.id, a.since, a.state]), [[id, iso(now - 2 * HOUR), 'active']]);
    assert.deepEqual((await list(e, 2)).map((a) => [a.via, a.since]), [[null, iso(now)]]);
    await disconnect(e, 1, id);
    assert.deepEqual([(await ask(e, next)).status, (await ask(e, bos)).status], [401, 200]);
    // Cleared by then, as nothing was left of it: a new one.
    await pruneOauth(e, new Date(now));
    refresh(e, 'site', 1, 'next', 'last', now);
    assert.equal(outside(e), 0);
    assert.equal((await list(e, 1)).length, 1);
  });

  it('are covered for a code or a machine the Worker from before approved', async () => {
    const e = before();
    const code = (name) => e.DB.sqlite.prepare(`INSERT INTO oauth_codes (hash, client, person,
      redirect_uri, challenge, scope, expires_at) VALUES (?, 'site', 1, 'https://agent.example/a', ?, 'opspile', ?)`)
      .run(sha256(name), sha256(VERIFIER), iso(now + 5 * MIN));
    const device = (name) => e.DB.sqlite.prepare(`INSERT INTO oauth_devices (hash, user_hash, client,
      scope, created_at, expires_at, approved, person) VALUES (?, ?, 'box', 'opspile', ?, ?, 1, 2)`)
      .run(sha256(name), name, iso(now), iso(now + 10 * MIN));
    const coded = (name) => ({
      grant_type: 'authorization_code', client_id: 'site', redirect_uri: 'https://agent.example/a', code_verifier: VERIFIER, code: name,
    });
    code('one');
    device('machine');
    migrated(e);
    code('two');
    assert.ok((await redeem(e, coded('one'))).access_token);
    assert.ok((await redeem(e, { grant_type: DEVICE_GRANT, client_id: 'box', device_code: 'machine' })).access_token);
    assert.equal(outside(e), 0);
    const [mine] = await list(e, 1);
    assert.equal((await list(e, 2)).length, 1);
    // Not redeemed yet, it ends with the client's other one.
    await disconnect(e, 1, mine.id);
    assert.equal((await redeem(e, coded('two'))).error, 'invalid_grant');
  });
});
