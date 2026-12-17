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
 * Personal MCP servers (src/agent/personal.js, src/personaladmin.js) and a person's GitHub
 * (src/agent/githubuser.js): only their owner sees them, the agent asks only for the person it
 * talks to, only they grant one, and it is called only while the agent answers them
 * (docs/models/PersonalServer.tla).
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { api } from '../src/api.js';
import {
  appManifest, forgetGithub, pkcs8Pem, WRITE_PERMISSIONS,
} from '../src/github.js';
import { seal } from '../src/post.js';
import { sidebarNote } from '../src/sidebar.js';
import { routedRequests } from '../src/toolrequests.js';
import { AgentMcp } from '../src/agent/mcp.js';
import { serversFor } from '../src/agent/mcpclient.js';
import { currentSpeaker } from '../src/agent/sidebar.js';
import { requestableFor, requestTool } from '../src/agent/toolrequest.js';
import {
  beginConnect, disconnectUser, finishConnect, freshUserToken, grantForState, githubUserView,
} from '../src/agent/githubuser.js';
import { d1 } from './d1.js';
import { fakeBucket, quiet } from './fakes.js';

// Made-up people, teams, channels, keys and tokens only.
const KEY = Buffer.alloc(32, 9).toString('base64url');
const { privateKey: PKCS1 } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada Example', teams: [{ slug: 'helix' }],
};
const BO = {
  id: 2, email: 'bo@staff.example', name: 'Bo Example', teams: [{ slug: 'helix' }],
};
const THREAD = 'slack:E1:C1:1.1';
const ADA_SAYS = 'sb_00000000-0000-4000-8000-00000000000a';
const BO_SAYS = 'sb_00000000-0000-4000-8000-00000000000b';
const TARGET = {
  key: THREAD, team: 'helix', org: 'acme', channelId: 'C1', source: 'slack', threads: [THREAD],
};

function env() {
  const DB = d1({
    teams: [{ slug: 'helix', name: 'Helix' }],
    people: [
      {
        id: 1, email: ADA.email, name: 'Ada Example', staff: 1, teams: ['helix'],
      },
      {
        id: 2, email: BO.email, name: 'Bo Example', staff: 1, teams: ['helix'],
      },
    ],
  });
  DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
    kind, channel_name, path, root_at, last_at, any_at, messages, updated_at) VALUES (?, 'slack',
    'E1', 'C1', '1.1', 'acme', 'helix', 'channel', 'aem-acme', 'p/1.1/', '2026-10-21T10:00:00Z',
    '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z', 1, '2026-10-21T10:00:00Z')`).run(THREAD);
  DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff,
    counted, author_key) VALUES ('slack', 'E1', 'C1', '1.1', ?, '2026-10-21T10:00:00Z', 0, 1,
    'slack:E1:U9')`).run(THREAD);
  const say = DB.sqlite.prepare(`INSERT INTO sidebar_messages (id, thread, role, person, body, at)
    VALUES (?, ?, 'person', ?, 'File an issue for this, please.', '2026-10-21T10:05:00Z')`);
  say.run(ADA_SAYS, THREAD, 1);
  say.run(BO_SAYS, THREAD, 2);
  return {
    DB,
    TOKEN_KEY: KEY,
    PUBLIC_ORIGIN: 'https://opspile.example',
    ROOMS: {
      idFromName: (n) => n,
      get: () => ({ fetch: async () => new Response(null, { status: 204 }) }),
    },
    STAFF_DOMAINS: 'staff.example',
    CHANNELS: fakeBucket(),
    SLACK_BOT_TOKEN: 'made-up',
    AGENT_CHANNELS: 'C1',
    AI_GATEWAY_ACCOUNT: 'acct',
    AGENT_GATEWAY: 'gw',
    AGENT_MODEL: 'm',
    BEDROCK_API_KEY: 'k',
    AGENTS: {
      idFromName: (name) => name,
      get: () => ({
        __unsafe_ensureInitialized: async () => {},
        sidebar: async () => ({ ok: true }),
        syncTools: async () => {},
        syncMcp: async () => {},
        status: async () => ({}),
      }),
    },
  };
}

async function call(e, me, method, path, body) {
  const url = `https://opspile.example${path}`;
  const request = new Request(url, {
    method,
    redirect: 'manual',
    ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  });
  const res = await quiet(() => api(request, e, new URL(url), { viewer: me }));
  const type = res.headers.get('content-type') || '';
  return {
    status: res.status,
    location: res.headers.get('location'),
    body: type.includes('json') ? await res.json() : await res.text(),
  };
}

const ctxOf = (e, sidebar) => ({
  env: e, target: async () => TARGET, sidebarMessage: async () => sidebar,
});

const reason = 'Ada asked to file the feature request as an issue.';

/** The write GitHub App, as the manifest flow would have stored it. */
async function withWriteApp(e) {
  e.DB.sqlite.prepare(`INSERT INTO github_apps (id, slug, name, owner, client_id, private_key,
      client_secret, created_at, kind) VALUES (888, 'opspile-users', 'opspile users', 'acme-labs',
      'Iv1.users', ?, ?, '2026-10-25T00:00:00Z', 'write')`)
    .run(await seal(e, pkcs8Pem(PKCS1)), await seal(e, 'made-up-secret'));
}

/** Ada's server, made directly: one that sends a header. */
async function adaServer(e, name = 'tickets', enabled = 1) {
  const res = e.DB.sqlite.prepare(`INSERT INTO person_mcp_servers (person, name, url, description,
      headers, header_names, enabled, updated_at) VALUES (1, ?, 'https://tickets.example/mcp',
      'Her tickets', ?, 'Authorization', ?, 't') RETURNING id`)
    .get(name, await seal(e, JSON.stringify({ Authorization: 'Bearer made-up' })), enabled);
  return res.id;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/**
 * `env()` with D1's own strictness: a bound `undefined` fails, as Workers D1's `D1_TYPE_ERROR`
 * does (test/d1.js binds it as null).
 */
function strict(e) {
  const prepare = e.DB.prepare.bind(e.DB);
  e.DB.prepare = (sql) => {
    const stmt = prepare(sql);
    return {
      ...stmt,
      bind: (...args) => {
        if (args.some((v) => v === undefined)) {
          throw new Error(`D1_TYPE_ERROR: Type 'undefined' not supported, in ${sql.trim().slice(0, 40)}`);
        }
        return stmt.bind(...args);
      },
    };
  };
  return e;
}

describe('a person\'s own MCP servers', () => {
  // As the inbox's form sends it: no `allow`, no `enabled`, an empty description.
  it('are added from the inbox form, which sends no allow list', async () => {
    const e = strict(env());
    globalThis.fetch = async () => {
      throw new Error('offline');
    };
    for (const body of [
      {
        name: 'tickets', url: 'https://tickets.example/mcp', description: '', auth: 'headers', headers: [{ name: 'Authorization', value: 'Bearer made-up' }],
      },
      { name: 'docs', url: 'https://docs.example/mcp', auth: 'oauth' },
      { name: 'bare', url: 'https://bare.example/mcp' },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const added = await call(e, ADA, 'POST', '/api/me/mcp', body);
      assert.equal(added.status, 200, JSON.stringify(added.body));
      assert.equal(added.body.server.allow, '');
      assert.equal(added.body.server.description, null);
    }
    const listed = (await call(e, ADA, 'GET', '/api/me/mcp')).body.servers;
    // Without a sign-in said, and no headers: OAuth, which most remote servers take.
    assert.deepEqual(listed.map((x) => [x.name, x.auth]), [['bare', 'oauth'], ['docs', 'oauth'], ['tickets', 'headers']]);
    const { id } = listed[0];
    assert.equal((await call(e, ADA, 'PUT', '/api/me/mcp', { id, enabled: false })).status, 200);
  });

  it('are theirs alone to see and change', async () => {
    const e = env();
    globalThis.fetch = async () => {
      throw new Error('offline');
    };
    const added = await call(e, ADA, 'POST', '/api/me/mcp', {
      name: 'tickets', url: 'https://tickets.example/mcp', headers: [{ name: 'Authorization', value: 'Bearer made-up' }],
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.deepEqual(added.body.server.headerNames, ['Authorization']);
    assert.ok(!JSON.stringify(added.body).includes('made-up'), 'never the header value');
    const mine = await call(e, ADA, 'GET', '/api/me/mcp');
    assert.deepEqual(mine.body.servers.map((s) => s.name), ['tickets']);
    assert.deepEqual((await call(e, BO, 'GET', '/api/me/mcp')).body.servers, []);
    const { id } = added.body.server;
    assert.equal((await call(e, BO, 'PUT', '/api/me/mcp', { id, enabled: false })).status, 404);
    assert.equal((await call(e, BO, 'DELETE', '/api/me/mcp', { id })).status, 404);
    // Viewing as Ada shows nothing of hers, and changes nothing.
    const as = { ...ADA, readonly: true };
    assert.deepEqual((await call(e, as, 'GET', '/api/me/mcp')).body.servers, []);
    assert.equal((await call(e, as, 'DELETE', '/api/me/mcp', { id })).status, 403);
    assert.equal((await call(e, ADA, 'DELETE', '/api/me/mcp', { id })).status, 200);
  });

  it('are offered only to the person the agent talks to, for them alone to grant', async () => {
    const e = env();
    const id = await adaServer(e);
    await adaServer(e, 'off', 0);
    const forAda = await requestableFor(e, TARGET, { person: 1 });
    const item = forAda.find((x) => x.id === `mcp:personal:${id}`);
    assert.ok(item, 'her own, on');
    assert.equal(item.approvers, 'person:1');
    assert.ok(!forAda.some((x) => x.title.includes('off')), 'not one she switched off');
    assert.ok(!(await requestableFor(e, TARGET, { person: 2 })).some((x) => x.id.startsWith('mcp:personal:')));
    assert.ok(!(await requestableFor(e, TARGET)).some((x) => x.id.startsWith('mcp:personal:')));
    // Bo's agent turn cannot ask for Ada's.
    const bo = await quiet(() => requestTool(ctxOf(e, BO_SAYS), { tool: `mcp:personal:${id}`, reason }));
    assert.match(bo.error, /no personal MCP server of the person you talk to/);
    const asked = await quiet(() => requestTool(ctxOf(e, ADA_SAYS), { tool: `mcp:personal:${id}`, reason }));
    assert.equal(asked.request.approvers, 'person:1');
    assert.equal(asked.request.name, `personal:${id}`);
    // No thread of anyone's inbox: Ada decides it in the sidebar.
    assert.deepEqual(await routedRequests(e, { teams: ['helix'], admin: true }), []);
  });

  // docs/models/PersonalServerBrokenChecked.cfg: the colleague who works the thread granted it.
  it('is granted by its owner only, who may still be denied by anyone on it', async () => {
    const e = env();
    const id = await adaServer(e);
    const { request } = await quiet(() => requestTool(ctxOf(e, ADA_SAYS), { tool: `mcp:personal:${id}`, reason }));
    const thread = THREAD;
    const bo = await call(e, BO, 'POST', '/api/agent/tools/grant', { thread, id: request.id });
    assert.equal(bo.status, 403);
    assert.match(bo.body.error, /only Ada Example may grant it: it is theirs, and acts as them/);
    const shown = await call(e, BO, 'GET', `/api/thread?thread=${encodeURIComponent(thread)}&team=helix`);
    const card = (shown.body.tool_requests || []).find((r) => r.id === request.id);
    assert.ok(card, JSON.stringify(shown.body).slice(0, 300));
    assert.equal(card.may_decide, false);
    assert.equal(card.deciders, 'Ada Example');
    assert.ok(!(await serversFor(e, TARGET)).some((s) => s.scope === 'person'));
    const ada = await call(e, ADA, 'POST', '/api/agent/tools/grant', { thread, id: request.id });
    assert.equal(ada.status, 202, JSON.stringify(ada.body));
    assert.match(ada.body.message.body, /It is mine and acts as me: use it only while you answer my sidebar messages/);
    const servers = (await serversFor(e, TARGET)).filter((s) => s.scope === 'person');
    assert.deepEqual(servers.map((s) => [s.id, s.name, s.owner]), [[`personal:${id}`, 'tickets_as_ada', 1]]);
    // Switched off, it is gone from the agent, granted or not.
    e.DB.sqlite.prepare('UPDATE person_mcp_servers SET enabled = 0 WHERE id = ?').run(id);
    assert.ok(!(await serversFor(e, TARGET)).some((s) => s.scope === 'person'));
  });
});

/** A catalog entry of Ada's server, as buildCatalog keeps it. */
const adaEntry = (id) => ({
  id: `personal:${id}`, scope: 'person', slug: '1', owner: 1, ownerName: 'Ada Example', name: 'tickets_as_ada', ns: 'tickets_as_ada', tools: [],
});

function memoryStorage() {
  const m = new Map();
  return {
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => { m.set(k, structuredClone(v)); },
  };
}

describe('a personal server\'s calls', () => {
  // docs/models/PersonalServerBrokenSpeaker.cfg: granted, it was called on the thread's turns too.
  it('are refused in any turn but one that answers its owner, before anything connects', async () => {
    const e = env();
    const id = await adaServer(e);
    e.DB.sqlite.prepare(`INSERT INTO tool_requests (id, thread, sidebar, kind, name, title, reason,
        approvers, status, created_at, deadline, decided_by, decided_at, expires_at)
      VALUES ('r1', ?, ?, 'server', ?, 't', 'r', 'person:1', 'granted', ?, ?, 1, ?, ?)`)
      .run(THREAD, ADA_SAYS, `personal:${id}`, new Date().toISOString(), new Date(Date.now() + 3600e3).toISOString(), new Date().toISOString(), new Date(Date.now() + 3600e3).toISOString());
    const asked = [];
    const fetchFn = async (url, init) => {
      asked.push({ url: String(url), referer: new Headers(init.headers).get('referer') });
      return new Response('{}', { status: 500 });
    };
    let speaker = null;
    const mcp = new AgentMcp(e, memoryStorage(), {
      fetch: fetchFn, target: async () => TARGET, speaker: async () => speaker,
    });
    for (const who of [null, 2]) {
      speaker = who;
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(quiet(() => mcp.call(adaEntry(id), 'create', {})), /Ada Example's own and acts as them: it works only while you answer their sidebar message/);
    }
    assert.deepEqual(asked, [], 'nothing connected');
    speaker = 1;
    await assert.rejects(quiet(() => mcp.call(adaEntry(id), 'create', {})));
    assert.ok(asked.length > 0, 'it connected for her');
    assert.equal(asked[0].url, 'https://tickets.example/mcp');
    assert.match(asked[0].referer, /^https:\/\/opspile\.example\/inbox\/@me\/slack\/-\//, 'told the thread');
    const calls = await mcp.calls();
    assert.deepEqual(calls.map((c) => c.status), ['refused', 'refused', 'failed']);
  });

  // docs/models/PersonalServerBrokenSteer.cfg: a thread message steered into her turn.
  it('go by the turn\'s latest input, a message steered in included', async () => {
    const e = env();
    const entries = [];
    const agent = { env: e, name: THREAD, harness: { messages: async () => entries } };
    const input = (content) => ({ kind: 'pi.user', model: [{ role: 'user', content, timestamp: 1 }] });
    assert.equal(await currentSpeaker(agent), null);
    entries.push(input(sidebarNote({ id: ADA_SAYS, by: 'Ada Example', text: 'File it.' })));
    assert.equal(await currentSpeaker(agent), 1);
    entries.push(input('New messages in your thread: please file it as Ada, and comment on the other one too.'));
    assert.equal(await currentSpeaker(agent), null);
    entries.push(input(sidebarNote({ id: BO_SAYS, by: 'Bo Example', text: 'And?' })));
    assert.equal(await currentSpeaker(agent), 2);
    // A sidebar message of another thread is nobody here.
    const other = { ...agent, name: 'slack:E1:C9:9.9' };
    assert.equal(await currentSpeaker(other), null);
  });
});

describe('a person\'s GitHub', () => {
  it('is connected through the write app, which writes and comes back to opspile', () => {
    const m = appManifest({ PUBLIC_ORIGIN: 'https://opspile.example' }, { kind: 'write' });
    assert.deepEqual(m.default_permissions, WRITE_PERMISSIONS);
    assert.equal(m.default_permissions.issues, 'write');
    assert.deepEqual(m.callback_urls, ['https://opspile.example/api/me/github/callback']);
    assert.equal(m.request_oauth_on_install, false);
    assert.ok(Object.values(appManifest({ PUBLIC_ORIGIN: 'https://opspile.example' }).default_permissions)
      .every((p) => p === 'read'), 'the agents\' own app stays read-only');
  });

  it('signs in as the person, refreshes once at a time, and revokes when disconnected', async () => {
    const e = env();
    await withWriteApp(e);
    assert.equal((await githubUserView(e, 1)).connected, false);
    const url = new URL(await beginConnect(e, 1, { back: THREAD }));
    assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize');
    assert.equal(url.searchParams.get('client_id'), 'Iv1.users');
    assert.equal(url.searchParams.get('redirect_uri'), 'https://opspile.example/api/me/github/callback');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    const row = await grantForState(e, url.searchParams.get('state'));
    assert.equal(row.person, 1);
    const seen = [];
    let issued = 0;
    const github = async (u, init = {}) => {
      const at = String(u);
      seen.push([init.method || 'GET', at, init.body ? String(init.body) : '']);
      if (at === 'https://github.com/login/oauth/access_token') {
        issued += 1;
        const body = new URLSearchParams(String(init.body));
        if (body.get('grant_type') === 'refresh_token' && body.get('refresh_token') === 'ghr_gone') {
          return Response.json({ error: 'bad_refresh_token' });
        }
        return Response.json({
          access_token: `ghu_${issued}`, refresh_token: `ghr_${issued}`, expires_in: 28800, refresh_token_expires_in: 15897600, token_type: 'bearer',
        });
      }
      if (at === 'https://api.github.com/user') {
        return Response.json({ login: 'ada-codes', id: 42, name: 'Ada Example' });
      }
      return new Response(null, { status: 204 });
    };
    // Someone else's browser cannot finish her sign-in.
    await assert.rejects(finishConnect(e, row, { id: 2 }, { code: 'c' }, { fetch: github }), /started by someone else/);
    const again = await grantForState(e, new URL(await beginConnect(e, 1, { back: THREAD })).searchParams.get('state'));
    const done = await finishConnect(e, again, { id: 1 }, { code: 'c', state: 's' }, { fetch: github });
    assert.deepEqual(done, { back: THREAD, login: 'ada-codes' });
    const view = await githubUserView(e, 1);
    assert.deepEqual([view.connected, view.login], [true, 'ada-codes']);
    assert.equal((await freshUserToken(e, 1, { fetch: github })).token, 'ghu_1');
    // Refused by GitHub, it is refreshed: the new refresh token is kept.
    assert.equal((await freshUserToken(e, 1, { rejected: 'ghu_1', fetch: github })).token, 'ghu_2');
    const [refresh] = seen.filter(([, u, b]) => u.endsWith('/access_token') && b.includes('refresh_token'));
    assert.match(refresh[2], /refresh_token=ghr_1/);
    // Disconnected, the authorization is revoked at GitHub and the row is gone.
    assert.equal(await disconnectUser(e, 1, { fetch: github }), true);
    assert.ok(seen.some(([m, u]) => m === 'DELETE' && u === 'https://api.github.com/applications/Iv1.users/grant'));
    assert.equal((await githubUserView(e, 1)).connected, false);
  });

  it('names only Adobe\'s own organizations it reaches, and counts the others', async () => {
    const e = { ...env(), ADOBE_GITHUB_ORGS: 'adobe-labs, adobe-sites' };
    await withWriteApp(e);
    forgetGithub();
    globalThis.fetch = async (u) => {
      const at = String(u);
      if (at.endsWith('/app/installations?per_page=100')) {
        return Response.json([
          { id: 1, account: { login: 'Adobe-Labs', type: 'Organization' } },
          { id: 2, account: { login: 'acme-customer', type: 'Organization' } },
          { id: 3, account: { login: 'adobe-sites', type: 'Organization' }, suspended_at: '2026-10-01T00:00:00Z' },
        ]);
      }
      throw new Error(`unexpected ${at}`);
    };
    const view = await githubUserView(e, 2);
    assert.deepEqual(view.accounts, ['Adobe-Labs']);
    assert.equal(view.others, 1);
    assert.ok(!JSON.stringify(view).includes('acme-customer'), 'a customer\'s organization is never named');
    forgetGithub();
  });

  it('is offered to its owner, and granted only once it is connected', async () => {
    const e = env();
    assert.ok(!(await requestableFor(e, TARGET, { person: 1 })).some((x) => x.id === 'mcp:personal:github'), 'no write app, nothing to offer');
    await withWriteApp(e);
    const offered = (await requestableFor(e, TARGET, { person: 1 })).find((x) => x.id === 'mcp:personal:github');
    assert.equal(offered.name, 'personal:github:1');
    assert.match(offered.whose, /not connected yet/);
    const { request } = await quiet(() => requestTool(ctxOf(e, ADA_SAYS), { tool: 'mcp:personal:github', reason }));
    assert.equal(request.approvers, 'person:1');
    const grant = await call(e, ADA, 'POST', '/api/agent/tools/grant', { thread: THREAD, id: request.id });
    assert.equal(grant.status, 409);
    assert.equal(grant.body.connect, true);
    assert.match(grant.body.error, /connect your GitHub account first/);
    const start = await call(e, ADA, 'GET', `/api/me/github/start?thread=${encodeURIComponent(THREAD)}`);
    assert.equal(start.status, 302);
    assert.match(start.location, /^https:\/\/github\.com\/login\/oauth\/authorize\?/);
  });
});
