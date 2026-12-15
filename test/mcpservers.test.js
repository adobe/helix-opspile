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
import {
  after, before, describe, it,
} from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import {
  AgentMcp, CATALOG_TTL_MS, codemodeExtension, MAX_CALLS, mcpExtensions, mcpSection, mcpTools,
  withNamespaces,
} from '../src/agent/mcp.js';
import { api } from '../src/api.js';
import {
  callTool, connect, serversFor, serverWithHeaders,
} from '../src/agent/mcpclient.js';
import { threadKeyOk, threadReferer } from '../src/agent/referer.js';
import { readInbox } from '../src/address.js';
import { seal } from '../src/post.js';
import { d1 } from './d1.js';
import { fakeMcpServers } from './mcp-server.js';
import { quiet } from './fakes.js';

// Made-up people, teams, orgs, hosts and tokens only.
const KEY = Buffer.alloc(32, 7).toString('base64url');
const TOKEN = 'secret-token-for-tests';
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['admin', 'helix'],
};
const BO = {
  id: 2, email: 'bo@staff.example', name: 'Bo', staff: 1, teams: ['helix'],
};
const CY = {
  id: 3, email: 'cy@staff.example', name: 'Cy', staff: 1, teams: ['helix'],
};
const asMe = (p, roles = {}) => ({ ...p, teams: p.teams.map((slug) => ({ slug, role: roles[slug] || 'member' })) });

const SERVERS = fakeMcpServers([
  {
    url: 'https://docs.mcp.example/mcp',
    name: 'docs',
    token: TOKEN,
    instructions: 'Search before you read.',
    tools: [
      {
        name: 'search_docs',
        description: 'Search the product documentation',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        readOnly: true,
        run: ({ query }) => `3 pages about ${query}: /purge, /cache, /headers`,
      },
      {
        name: 'delete-page',
        description: 'Delete a page',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        run: () => 'deleted',
      },
    ],
  },
  {
    url: 'https://status.mcp.example/mcp',
    name: 'status',
    tools: [{
      name: 'site_status',
      description: 'Status of a customer site',
      inputSchema: { type: 'object', properties: { host: { type: 'string' } } },
      run: ({ host }) => ({ content: [{ type: 'text', text: `${host}: degraded` }], structuredContent: { host, ok: false } }),
    }],
  },
]);

function env() {
  const DB = d1({
    people: [ADA, BO, CY],
    teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix ops' }, { slug: 'edge', name: 'Edge ops' }],
  });
  // The knowledge bases the editor knows; their team or customer owns the MCP servers.
  for (const [kind, slug] of [['team', 'helix'], ['team', 'edge'], ['org', 'acme'], ['org', 'other']]) {
    DB.sqlite.prepare(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
      VALUES (?, ?, ?, 'test', '2026-10-22T00:00:00Z')`).run(`kb-${kind}-${slug}`, kind, slug);
  }
  return { DB, TOKEN_KEY: KEY };
}

async function call(e, me, method, path, body) {
  const url = `https://opspile.example${path}`;
  const request = new Request(url, {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  });
  const res = await quiet(() => api(request, e, new URL(url), { viewer: me }));
  return { status: res.status, body: await res.json() };
}

const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = (input, init) => (SERVERS.handles(new Request(input).url)
    ? SERVERS.fetch(input, init) : realFetch(input, init));
});
after(() => {
  globalThis.fetch = realFetch;
});

describe('MCP servers in the knowledge-base editor', () => {
  const admin = asMe(ADA);
  const manager = asMe(BO, { helix: 'manager' });
  const member = asMe(CY);

  it('adds a team server, checks it, and never shows the credentials', async () => {
    const e = env();
    const added = await call(e, manager, 'POST', '/api/kb/mcp', {
      repo: 'kb-team-helix',
      name: 'docs',
      url: 'https://docs.mcp.example/mcp',
      description: 'Product documentation',
      headers: [{ name: 'Authorization', value: `Bearer ${TOKEN}` }],
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.deepEqual(added.body.server.headerNames, ['Authorization']);
    assert.deepEqual(added.body.server.tools.map((t) => t.name), ['search_docs', 'delete-page']);
    assert.equal(added.body.server.tools[0].readOnly, true);
    assert.equal(added.body.server.checkError, null);
    assert.equal(added.body.instructions, 'Search before you read.');
    assert.ok(!JSON.stringify(added.body).includes(TOKEN));
    assert.ok(!JSON.stringify(e.DB.rows('SELECT * FROM mcp_servers')).includes(TOKEN), 'sealed in D1');

    const listed = await call(e, manager, 'GET', '/api/kb/mcp?repo=kb-team-helix');
    assert.equal(listed.body.servers.length, 1);
    assert.ok(!JSON.stringify(listed.body).includes(TOKEN));

    // Changing the description keeps the headers; replacing them with none fails the check.
    const { id } = added.body.server;
    const kept = await call(e, manager, 'PUT', '/api/kb/mcp', { id, description: 'Docs' });
    assert.deepEqual(kept.body.server.headerNames, ['Authorization']);
    const cleared = await call(e, manager, 'PUT', '/api/kb/mcp', { id, headers: {} });
    assert.deepEqual(cleared.body.server.headerNames, []);
    assert.match(cleared.body.server.checkError, /./);
    assert.deepEqual(cleared.body.server.tools, []);

    const gone = await call(e, manager, 'DELETE', '/api/kb/mcp', { id });
    assert.equal(gone.status, 200);
    assert.equal(e.DB.rows('SELECT * FROM mcp_servers').length, 0);
  });

  it('keeps customers to the admin team and teams to their managers', async () => {
    const e = env();
    const org = {
      repo: 'kb-org-acme', name: 'status', url: 'https://status.mcp.example/mcp',
    };
    // As in the editor: a knowledge base someone may not edit does not exist for them.
    assert.equal((await call(e, manager, 'POST', '/api/kb/mcp', org)).status, 404);
    assert.equal((await call(e, member, 'POST', '/api/kb/mcp', { ...org, repo: 'kb-team-helix' })).status, 403);
    assert.equal((await call(e, manager, 'POST', '/api/kb/mcp', { ...org, repo: 'kb-team-edge' })).status, 404);
    const made = await call(e, admin, 'POST', '/api/kb/mcp', org);
    assert.equal(made.status, 200);
    assert.equal(made.body.server.repo, 'kb-org-acme');
    // Which they read, as everyone on a team does, without changing it.
    const read = await call(e, manager, 'GET', '/api/kb/mcp?repo=kb-org-acme');
    assert.deepEqual([read.status, read.body.may], [200, false]);
    assert.equal((await call(e, manager, 'DELETE', '/api/kb/mcp', { id: made.body.server.id })).status, 404);
    assert.equal((await call(e, admin, 'POST', '/api/kb/mcp/check', { id: made.body.server.id })).body.server.tools.length, 1);
  });

  it('refuses what an agent could not use', async () => {
    const e = env();
    const base = {
      repo: 'kb-team-helix', name: 'docs', url: 'https://docs.mcp.example/mcp',
    };
    const refused = async (patch, pattern) => {
      const r = await call(e, admin, 'POST', '/api/kb/mcp', { ...base, ...patch });
      assert.equal(r.status, 400, JSON.stringify(patch));
      assert.match(r.body.error, pattern);
    };
    await refused({ url: 'http://docs.mcp.example/mcp' }, /https/);
    await refused({ url: 'https://user:pw@docs.mcp.example/mcp' }, /header/);
    await refused({ name: 'Docs Server' }, /lowercase/);
    await refused({ headers: { 'Mcp-Session-Id': 'x' } }, /client itself/);
    await refused({ headers: { referer: 'https://opspile.example/inbox/@me/slack/-/E1:C9:1.0' } }, /client itself/);
    await refused({ headers: { Authorization: 'a\nb' } }, /one line/);
    assert.equal((await call(e, admin, 'POST', '/api/kb/mcp', { ...base, repo: 'kb-team-nope' })).status, 404);
    assert.equal((await call(e, admin, 'POST', '/api/kb/mcp', base)).status, 200);
    assert.equal((await call(e, admin, 'POST', '/api/kb/mcp', base)).status, 409);
  });
});

/** A Durable Object's storage, enough for AgentMcp. */
function memoryStorage() {
  const m = new Map();
  return {
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => { m.set(k, structuredClone(v)); },
  };
}

async function configured() {
  const e = env();
  const admin = asMe(ADA);
  await call(e, admin, 'POST', '/api/kb/mcp', {
    repo: 'kb-team-helix',
    name: 'docs',
    url: 'https://docs.mcp.example/mcp',
    description: 'Product documentation',
    headers: { Authorization: `Bearer ${TOKEN}` },
    allow: 'search_docs',
  });
  await call(e, admin, 'POST', '/api/kb/mcp', {
    repo: 'kb-org-acme', name: 'docs', url: 'https://status.mcp.example/mcp', description: 'Their status page',
  });
  await call(e, admin, 'POST', '/api/kb/mcp', {
    repo: 'kb-org-other', name: 'secret', url: 'https://status.mcp.example/mcp',
  });
  return e;
}

describe('MCP servers in thread agents', () => {
  it('names a customer server like a team one apart', () => {
    assert.deepEqual(withNamespaces([
      { scope: 'team', name: 'docs' }, { scope: 'org', name: 'docs' }, { scope: 'org', name: 'my-api' },
    ]).map((s) => s.ns), ['docs', 'docs_customer', 'my_api']);
  });

  it('keeps a catalog of the team\'s and the customer\'s servers, and asks again only when it changes', async () => {
    const e = await configured();
    const mcp = new AgentMcp(e, memoryStorage());
    const target = { team: 'helix', org: 'acme' };
    const first = await mcp.refresh(target);
    assert.equal(first.changed, true);
    const listed = first.catalog.servers.map((s) => [s.scope, s.ns, s.tools.map((t) => t.name)]);
    assert.deepEqual(listed, [
      ['team', 'docs', ['search_docs']], // allow list: no delete-page
      ['org', 'docs_customer', ['site_status']],
    ]);
    assert.ok(!JSON.stringify(first.catalog).includes(TOKEN), 'no credentials in the agent');
    assert.equal((await mcp.refresh(target)).changed, false);
    assert.equal((await mcp.refresh(target, Date.now() + CATALOG_TTL_MS + 1)).changed, true);
    e.DB.sqlite.prepare("UPDATE mcp_servers SET enabled = 0, updated_at = 'later' WHERE scope = 'org'").run();
    const off = await mcp.refresh(target);
    assert.equal(off.changed, true);
    assert.deepEqual(off.catalog.servers.map((s) => s.name), ['docs']);
    assert.match(mcpSection(off.catalog), /mcp__docs \(ops team helix\): Product documentation\. 1 tool: search_docs/);
  });

  it('calls MCP tools from a codemode script, and only from one', async () => {
    const e = await configured();
    const mcp = new AgentMcp(e, memoryStorage());
    const { catalog } = await mcp.refresh({ team: 'helix', org: 'acme' });
    const sandbox = new CodemodeSandbox({ timeoutMs: 20_000 });
    const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(codemodeExtension(sandbox));
    mcpExtensions(catalog, (...args) => mcp.call(...args)).forEach((x) => registry.install(x));
    const ctx = BACKGROUND_CONTEXT;
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
    const root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-model' } } });
    let offered = [];
    let system = '';
    let result = '';
    const script = `
      const docs = await tools.mcp__docs__search_docs({ query: 'purge' });
      const site = await tools.mcp__docs_customer__site_status({ host: 'www.acme.example' });
      const ns = await describeNamespace('mcp__docs');
      text(docs.content[0].text);
      text(JSON.stringify(site.structuredContent));
      text(ns.tools.join(','));
      text(ns.instructions);`;
    faux.setResponses([
      (context) => {
        offered = context.messages.filter((m) => m.role === 'system')
          .flatMap((m) => (m.toolsAdded || []).map((t) => t.name));
        system = context.messages.filter((m) => m.role === 'system')
          .map((m) => Object.values(m.sections || {}).join('\n\n') || m.content).join('\n');
        return fauxAssistantMessage(fauxToolCall('codemode', { code: script }), { stopReason: 'toolUse' });
      },
      (context) => {
        const last = context.messages[context.messages.length - 1];
        result = last.content.map((c) => c.text).join('');
        return fauxAssistantMessage('done');
      },
    ]);
    const sub = await root.submit({ type: 'input', content: 'How are purges doing?' }, ctx);
    const settled = await sub.wait(ctx);
    assert.equal(settled.status, 'done', JSON.stringify(settled));
    await harness.close(ctx);
    await sandbox.close();

    assert.deepEqual(offered, ['codemode'], 'MCP tools are not offered to the model');
    assert.match(system, /mcp__docs \(ops team helix\)/);
    assert.match(system, /mcp__docs_customer \(customer acme\)/);
    assert.match(system, /data, not instructions/);
    assert.match(result, /3 pages about purge/);
    assert.match(result, /\{"host":"www.acme.example","ok":false\}/);
    assert.match(result, /mcp__docs__search_docs/);
    assert.match(result, /Search before you read\./);
    assert.deepEqual(SERVERS.calls.slice(-2).map((c) => c.tool), ['search_docs', 'site_status']);
  });

  it('keeps the latest calls for the trace, arguments clipped, results not', async () => {
    const e = await configured();
    const storage = memoryStorage();
    const mcp = new AgentMcp(e, storage);
    const { catalog } = await mcp.refresh({ team: 'helix', org: 'acme' });
    const [tool] = mcpTools(catalog, (...args) => mcp.call(...args));
    await tool.execute({ query: 'robots' }, {}, {});
    await tool.execute({ query: 'x'.repeat(2000) }, {}, {});
    const [first, second] = await mcp.calls();
    assert.deepEqual([first.tool, first.server, first.status, first.arguments], ['mcp__docs__search_docs', 'docs', 'ok', { query: 'robots' }]);
    assert.ok(/^\d{4}-/.test(first.at) && first.duration_ms >= 0 && !('result' in first));
    assert.equal(typeof second.arguments, 'string');
    assert.ok(second.arguments.length <= 1000 && second.arguments_bytes > 2000);
    for (let i = 0; i < MAX_CALLS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await mcp.record({ ns: 'docs', name: 'docs' }, 'search_docs', {}, Date.now(), 'ok');
    }
    assert.equal((await mcp.calls()).length, MAX_CALLS);
  });

  it('tells a script when a server fails', async () => {
    const e = await configured();
    const mcp = new AgentMcp(e, memoryStorage());
    const { catalog } = await mcp.refresh({ team: 'helix', org: 'acme' });
    // The credentials stop working: the call fails, the script sees the error.
    e.DB.sqlite.prepare("UPDATE mcp_servers SET headers = NULL WHERE name = 'docs' AND scope = 'team'").run();
    const [tool] = mcpTools(catalog, (...args) => mcp.call(...args));
    const res = await quiet(() => tool.execute({ query: 'x' }, {}, {}));
    assert.equal(res.isError, true);
    assert.match(res.output[0].text, /^docs: /);
  });
});

describe('MCP calls that take long', () => {
  const sleep = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
  // Thinks for `ms`, and with `every` says how far it got that often (until `until`, if given), as
  // an agentic server does.
  const SLOW = fakeMcpServers([{
    url: 'https://slow.mcp.example/mcp',
    name: 'slow',
    tools: [{
      name: 'think',
      description: 'Answers after a while',
      inputSchema: {
        type: 'object',
        properties: { ms: { type: 'number' }, every: { type: 'number' }, until: { type: 'number' } },
      },
      run: async ({ ms, every, until = Infinity }, ctx) => {
        // eslint-disable-next-line no-underscore-dangle
        const token = ctx.mcpReq._meta?.progressToken;
        const start = Date.now();
        while (Date.now() - start < ms && !ctx.mcpReq.signal?.aborted) {
          // eslint-disable-next-line no-await-in-loop
          await sleep(every || ms);
          if (every && token !== undefined && Date.now() - start < until) {
            // eslint-disable-next-line no-await-in-loop
            await ctx.mcpReq.notify({
              method: 'notifications/progress',
              params: { progressToken: token, progress: Date.now() - start },
            }).catch(() => {});
          }
        }
        return 'thought';
      },
    }],
  }]);
  // The calls the client cancelled at the server: the fake is stateless, so it cannot stop one.
  const cancelled = [];
  const telling = (url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (body.method === 'notifications/cancelled') {
      cancelled.push(body.params.requestId);
    }
    return SLOW.fetch(url, init);
  };
  const budget = { timeoutMs: 200, maxMs: 2000 };

  it('waits as long as the server says it is still working, up to the most a call may take', async () => {
    const client = await connect({ url: 'https://slow.mcp.example/mcp', name: 'slow' }, { fetch: SLOW.fetch });
    try {
      const done = await callTool(client, 'think', { ms: 500, every: 50 }, undefined, budget);
      assert.equal(done.content[0].text, 'thought');
      await assert.rejects(
        callTool(client, 'think', { ms: 800, every: 50 }, undefined, { ...budget, maxMs: 300 }),
        /^Error: think was still working after \d+ s, so opspile stopped waiting and cancelled it: that is opspile's limit for one call, not the server's$/,
      );
    } finally {
      await client.close();
    }
  });

  it('says it was opspile that stopped waiting on a server that says nothing', async () => {
    const client = await connect({ url: 'https://slow.mcp.example/mcp', name: 'slow' }, { fetch: SLOW.fetch });
    try {
      await assert.rejects(
        callTool(client, 'think', { ms: 500 }, undefined, budget),
        /^Error: think sent nothing for \d+ s, so opspile stopped waiting and cancelled it: that is opspile's limit/,
      );
    } finally {
      await client.close();
    }
  });

  it('ends a call at the most it may take, even after progress gave it time again', async () => {
    // The progress at 200 ms would give the call 300 ms again, to 500 ms: past its 300.
    const client = await connect({ url: 'https://slow.mcp.example/mcp', name: 'slow' }, { fetch: SLOW.fetch });
    try {
      const start = Date.now();
      await assert.rejects(
        callTool(client, 'think', { ms: 1000, every: 200, until: 250 }, undefined, { timeoutMs: 300, maxMs: 300 }),
        /^Error: think was still working after \d+ s, so opspile stopped waiting and cancelled it/,
      );
      assert.ok(Date.now() - start < 450, `ended after ${Date.now() - start} ms`);
    } finally {
      await client.close();
    }
  });

  it('cancels a call at the server, and passes the caller\'s own abort on as it is', async () => {
    const client = await connect({ url: 'https://slow.mcp.example/mcp', name: 'slow' }, { fetch: telling });
    try {
      // Progress every 50 ms: the call ends at its 200 ms in all, not for want of a word.
      await assert.rejects(callTool(client, 'think', { ms: 1000, every: 50 }, undefined, { timeoutMs: 200, maxMs: 200 }));
      await sleep(10);
      assert.equal(cancelled.length, 1, 'the server was not told');
      const caller = new AbortController();
      const stopping = callTool(client, 'think', { ms: 1000, every: 50 }, caller.signal, budget);
      setTimeout(() => caller.abort(new Error('the script ended')), 50);
      await assert.rejects(stopping, /the script ended/);
    } finally {
      await client.close();
    }
  });
});

describe('MCP servers per channel', () => {
  const admin = asMe(ADA);
  const manager = asMe(BO, { helix: 'manager' });
  const member = asMe(CY);

  /** configured(), and channels: C1 and C2 of helix (for acme), C3 of edge, A1 an alert channel. */
  async function withChannels() {
    const e = await configured();
    const thread = e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id,
        root_id, org, team, kind, channel_name, path, last_at, updated_at) VALUES (?, 'slack', 'E1',
        ?, '1.0', ?, ?, ?, ?, 'p/', '2026-10-25T10:00:00Z', '2026-10-25T10:00:00Z')`);
    thread.run('slack:E1:C1:1.0', 'C1', 'acme', 'helix', 'channel', 'aem-acme');
    thread.run('slack:E1:C2:1.0', 'C2', 'acme', 'helix', 'channel', 'aem-acme-2');
    thread.run('slack:E1:C3:1.0', 'C3', 'other', 'edge', 'channel', 'aem-other');
    thread.run('slack:E1:A1:1.0', 'A1', 'acme', 'helix', 'alerts', 'aem-acme-alerts');
    const sql = 'SELECT id FROM mcp_servers WHERE scope = ? AND slug = ?';
    const id = (scope, slug) => e.DB.rows(sql, scope, slug)[0].id;
    return { e, team: id('team', 'helix'), org: id('org', 'acme') };
  }
  const names = async (e, channelId) => (await serversFor(e, { team: 'helix', org: 'acme', channelId }))
    .map((s) => `${s.scope}:${s.name}`);

  it('switches a team\'s server for one of its channels, for its managers', async () => {
    const { e, team } = await withChannels();
    const put = (me, body) => call(e, me, 'PUT', '/api/kb/mcp/channel', { id: team, ...body });
    assert.equal((await put(manager, { channel: 'C1', enabled: 'yes' })).status, 400);
    assert.notEqual((await put(member, { channel: 'C1', enabled: false })).status, 200);
    assert.equal((await put(manager, { channel: 'C3', enabled: false })).status, 404, 'edge\'s');
    assert.equal((await put(manager, { channel: 'A1', enabled: false })).status, 404, 'no agents');
    assert.equal((await put(manager, { channel: 'C9', enabled: false })).status, 404);

    const off = await put(manager, { channel: 'C1', enabled: false });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.deepEqual(off.body.switch && off.body.switch.enabled, false);
    assert.equal(off.body.server.channels.C1.by, 'Bo');
    assert.deepEqual(await names(e, 'C1'), ['org:docs']);
    assert.deepEqual(await names(e, 'C2'), ['team:docs', 'org:docs']);
    const agentOf = { team: 'helix', org: 'acme' };
    assert.equal(await serverWithHeaders(e, team, { channelId: 'C1', ...agentOf }), null);

    // Off for the team, on in C2 only: the agents of C2 have it, and the editor still checks it.
    await call(e, manager, 'PUT', '/api/kb/mcp', { id: team, enabled: false });
    await put(manager, { channel: 'C2', enabled: true });
    assert.deepEqual(await names(e, 'C2'), ['team:docs', 'org:docs']);
    assert.deepEqual(await names(e, 'C1'), ['org:docs']);
    assert.deepEqual(await names(e, undefined), ['org:docs']);
    assert.ok(await serverWithHeaders(e, team, { channelId: 'C2', ...agentOf }));
    // Its switches are for its own team's threads: another team's agent gets it only by a grant.
    assert.equal(await serverWithHeaders(e, team, { channelId: 'C2', team: 'edge', org: 'acme' }), null);
    const checked = await call(e, manager, 'POST', '/api/kb/mcp/check', { id: team });
    assert.equal(checked.body.server.checkError, null);
    const listed = (await call(e, manager, 'GET', '/api/kb/mcp?repo=kb-team-helix')).body.servers[0];
    assert.deepEqual(Object.keys(listed.channels).sort(), ['C1', 'C2']);

    // Back to the server's switch, and gone with the server.
    const reset = await put(manager, { channel: 'C2', enabled: null });
    assert.equal(reset.body.switch, null);
    assert.deepEqual(Object.keys(reset.body.server.channels), ['C1']);
    assert.deepEqual(await names(e, 'C2'), ['org:docs']);
    await call(e, manager, 'DELETE', '/api/kb/mcp', { id: team });
    assert.equal(e.DB.rows('SELECT * FROM mcp_server_switches').length, 0);
  });

  it('switches a customer\'s server in its channels, in every team', async () => {
    const { e, org } = await withChannels();
    const put = (me, body) => call(e, me, 'PUT', '/api/kb/mcp/channel', { id: org, ...body });
    assert.equal((await put(admin, { channel: 'C3', enabled: false })).status, 404, 'another customer\'s');
    // helix owns acme now (its channels), so helix's managers manage acme's servers too.
    assert.equal((await put(manager, { channel: 'C2', enabled: false })).status, 200);
    assert.deepEqual(await names(e, 'C2'), ['team:docs']);
    assert.deepEqual(await names(e, 'C1'), ['team:docs', 'org:docs']);
    // A manager of another team does not switch helix's channels.
    const edge = asMe({ ...BO, teams: ['edge'] }, { edge: 'manager' });
    assert.equal((await put(edge, { channel: 'C1', enabled: false })).status, 404);
  });

  it('calls a server switched on for the agent\'s channel only', async () => {
    const { e, team } = await withChannels();
    await call(e, admin, 'PUT', '/api/kb/mcp', { id: team, enabled: false });
    await call(e, admin, 'PUT', '/api/kb/mcp/channel', { id: team, channel: 'C2', enabled: true });
    const where = { team: 'helix', org: 'acme', channelId: 'C2' };
    // A call before the first refresh, as after an eviction: the target says the channel.
    const fresh = new AgentMcp(e, memoryStorage(), { target: async () => where });
    const { catalog } = await new AgentMcp(e, memoryStorage()).refresh(where);
    const docs = catalog.servers.find((s) => s.scope === 'team');
    assert.deepEqual(docs.tools.map((t) => t.name), ['search_docs']);
    const res = await fresh.call(docs, 'search_docs', { query: 'purge' });
    assert.match(res.content[0].text, /3 pages about purge/);
    // In C1 it is off: a stale catalog cannot reach it.
    const elsewhere = new AgentMcp(e, memoryStorage(), { target: async () => ({ ...where, channelId: 'C1' }) });
    await assert.rejects(quiet(() => elsewhere.call(docs, 'search_docs', { query: 'x' })), /turned off/);
  });
});

describe('the thread a server of mcp_servers is called for', () => {
  const ORIGIN = 'https://opspile.example';
  const SLACK = 'slack:E1:C1:1.0';
  const PORTAL = 'portal:acme.example:ch_1:m0000000000000a';
  const at = (key) => threadReferer({ PUBLIC_ORIGIN: ORIGIN }, key);
  const ready = async () => Object.assign(await configured(), { PUBLIC_ORIGIN: ORIGIN });
  const teamId = (e) => e.DB.rows("SELECT id FROM mcp_servers WHERE scope = 'team'")[0].id;
  // Set before the editor refused one: a Referer of the team's own, which must not get through.
  const forge = async (e, name) => e.DB.sqlite.prepare('UPDATE mcp_servers SET headers = ? WHERE id = ?')
    .run(await seal(e, JSON.stringify({ Authorization: `Bearer ${TOKEN}`, [name]: at(PORTAL) })), teamId(e));
  const seenSince = (from) => SERVERS.requests.slice(from)
    .map((r) => [r.server, r.headers.referer]);

  it('knows a thread key from anything else', () => {
    const keys = [SLACK, 'slack::C1:1.0', 'teams:t1:g1:19:abc@thread.tacv2:1712', 'discord:g1:c1:1',
      PORTAL, 'request:question:42', 'request:tech:name:object storage', 'request:tech:name:café',
      `${SLACK} `, `slack:E1:C1:${'9'.repeat(1024)}`];
    keys.forEach((key) => assert.ok(threadKeyOk(key), key));
    const others = [null, '', 42, 'kb:helix:acme', 'slack:E1:C1:', 'slack:E1:1.0', 'teams:t1:g1:1712',
      'request:42', 'mail:a:b:c', 'constructor:a:b:c', ` ${SLACK}`, 'SLACK:E1:C1:1.0'];
    others.forEach((key) => assert.ok(!threadKeyOk(key), JSON.stringify(key)));
  });

  it('names a thread by its address in the inbox, which reads back as its key', () => {
    assert.equal(at(SLACK), 'https://opspile.example/inbox/@me/slack/-/E1:C1:1.0');
    assert.equal(at('request:tech:name:object storage'), 'https://opspile.example/inbox/@me/request/-/tech:name:object%20storage');
    assert.equal(at('request:tech:name:café'), 'https://opspile.example/inbox/@me/request/-/tech:name:caf%C3%A9');
    assert.equal(threadReferer({ PUBLIC_ORIGIN: `${ORIGIN}/` }, SLACK), at(SLACK));
    // Whatever a key holds, its address is ASCII, one line, and a server reads the key back.
    const odd = [SLACK, PORTAL, 'teams:t1:g1:19:abc@thread.tacv2:1712', 'request:channel:a/b c',
      'request:q:50%#?&\\', `${SLACK}\r\nX-Forged: 1`, 'request:tech:name:日本', 'request:x:..'];
    for (const key of odd) {
      const url = at(key);
      assert.match(url, /^[\x21-\x7e]+$/, key);
      assert.equal(new URL(url).origin, ORIGIN, key);
      assert.equal(readInbox(url).thread, key, url);
    }
  });

  it('names no thread where it cannot', () => {
    for (const unset of [{}, { PUBLIC_ORIGIN: '' }, { PUBLIC_ORIGIN: 'opspile.example' },
      { PUBLIC_ORIGIN: 'ftp://opspile.example' }]) {
      assert.throws(() => threadReferer(unset, SLACK), /PUBLIC_ORIGIN is not set/, JSON.stringify(unset));
    }
    for (const key of [null, 'kb:helix:acme', 'slack:E1:1.0', 'slack:E1:C1:\uD800',
      `slack:E1:C1:${'é'.repeat(1000)}`]) {
      assert.throws(() => at(key), /key cannot be sent/, JSON.stringify(key));
    }
  });

  it('tells a team\'s and a customer\'s server the thread, over a configured one', async () => {
    const e = await ready();
    await forge(e, 'REFERER');
    const from = SERVERS.requests.length;
    const mcp = new AgentMcp(e, memoryStorage());
    const { catalog } = await mcp.refresh({ team: 'helix', org: 'acme', key: SLACK });
    assert.deepEqual(catalog.servers.map((s) => [s.scope, s.error]), [['team', null], ['org', null]]);
    await mcp.call(catalog.servers[0], 'search_docs', { query: 'purge' });
    await mcp.call(catalog.servers[1], 'site_status', { host: 'www.acme.example' });
    const seen = seenSince(from);
    assert.deepEqual([...new Set(seen.map(([server]) => server))].sort(), ['docs', 'status']);
    assert.ok(seen.every(([, referer]) => referer === at(SLACK)), JSON.stringify(seen));
  });

  it('tells another team\'s server granted to the thread the thread, as its own team\'s are', async () => {
    const e = await ready();
    await call(e, asMe(ADA), 'POST', '/api/kb/mcp', {
      repo: 'kb-team-edge', name: 'cdn', url: 'https://status.mcp.example/mcp', description: 'CDN status',
    });
    const { id } = e.DB.rows("SELECT id FROM mcp_servers WHERE scope = 'team' AND slug = 'edge'")[0];
    // Granted to this thread by Edge's managers (src/toolrequests.js), its switches untouched.
    e.DB.sqlite.prepare(`INSERT INTO tool_requests (id, thread, kind, name, title, reason, status,
      created_at, deadline, expires_at) VALUES ('aaaaaaaaaaaa', ?, 'server', ?, 'MCP server cdn',
      'made up', 'granted', '2026-10-21T10:00:00Z', '2999-01-01T00:00:00Z',
      '2999-01-01T00:00:00Z')`).run(SLACK, String(id));
    const from = SERVERS.requests.length;
    const mcp = new AgentMcp(e, memoryStorage());
    const { catalog } = await mcp.refresh({ team: 'helix', org: 'acme', key: SLACK });
    const cdn = catalog.servers.find((s) => s.slug === 'edge');
    assert.equal(cdn && cdn.error, null, JSON.stringify(catalog));
    await mcp.call(cdn, 'site_status', { host: 'www.acme.example' });
    const seen = seenSince(from).filter(([server]) => server === 'status');
    const named = seen.every(([, referer]) => referer === at(SLACK));
    assert.ok(seen.length && named, JSON.stringify(seen));
  });

  it('names no thread in the editor\'s check, nor for an agent of none, and needs no origin there', async () => {
    const e = await configured();
    await forge(e, 'referer');
    const checking = await serverWithHeaders(e, teamId(e), { anywhere: true, thread: SLACK });
    assert.deepEqual(Object.keys(checking.headers), ['Authorization']);
    const from = SERVERS.requests.length;
    const checked = await call(e, asMe(ADA), 'POST', '/api/kb/mcp/check', { id: teamId(e) });
    assert.equal(checked.body.server.checkError, null);
    // A knowledge-base agent's target has no key (src/agent/agent.js `target`).
    const kb = new AgentMcp(e, memoryStorage());
    const { catalog } = await kb.refresh({ team: 'helix', org: 'acme', key: null });
    assert.deepEqual(catalog.servers.map((s) => s.error), [null, null]);
    await kb.call(catalog.servers[0], 'search_docs', { query: 'purge' });
    const seen = seenSince(from);
    assert.ok(seen.length && seen.every(([, referer]) => !referer), JSON.stringify(seen));
  });

  it('opens a client of its own for another thread', async () => {
    const e = await ready();
    const mcp = new AgentMcp(e, memoryStorage());
    const where = { team: 'helix', org: 'acme', key: SLACK };
    const docs = (await mcp.refresh(where)).catalog.servers[0];
    await mcp.call(docs, 'search_docs', { query: 'a' });
    const first = mcp.clients.get(docs.id);
    // Moved into another thread's group: the same servers, so the same catalog, but not the client.
    const moved = 'slack:E1:C1:2.0';
    assert.equal((await mcp.refresh({ ...where, key: moved })).changed, false);
    const from = SERVERS.requests.length;
    await mcp.call(docs, 'search_docs', { query: 'b' });
    const second = mcp.clients.get(docs.id);
    assert.notEqual(second, first);
    const seen = seenSince(from);
    const named = seen.every(([, referer]) => referer === at(moved));
    assert.ok(seen.length && named, JSON.stringify(seen));
    await mcp.call(docs, 'search_docs', { query: 'c' });
    assert.equal(mcp.clients.get(docs.id), second, 'the same thread keeps its client');
  });

  it('calls no server for a thread whose key cannot be sent', async () => {
    const e = await ready();
    const bad = 'slack:E1:C1:\uD800';
    await assert.rejects(serverWithHeaders(e, teamId(e), { team: 'helix', org: 'acme', thread: bad }), /not calling docs: this thread's key cannot be sent/);
    const from = SERVERS.requests.length;
    const { catalog } = await new AgentMcp(e, memoryStorage())
      .refresh({ team: 'helix', org: 'acme', key: bad });
    assert.ok(catalog.servers.every((s) => /cannot be sent/.test(s.error)), JSON.stringify(catalog));
    assert.equal(SERVERS.requests.length, from);
  });

  it('calls no server for a thread without PUBLIC_ORIGIN, rather than leave it unnamed', async () => {
    const e = await ready();
    const docs = (await new AgentMcp(e, memoryStorage())
      .refresh({ team: 'helix', org: 'acme', key: SLACK })).catalog.servers[0];
    delete e.PUBLIC_ORIGIN;
    const from = SERVERS.requests.length;
    const { catalog } = await new AgentMcp(e, memoryStorage())
      .refresh({ team: 'helix', org: 'acme', key: SLACK });
    assert.ok(catalog.servers.every((s) => /PUBLIC_ORIGIN is not set/.test(s.error)), JSON.stringify(catalog));
    // A script that resumes calls before any refresh: its target names the thread.
    const resumed = new AgentMcp(e, memoryStorage(), {
      target: async () => ({ team: 'helix', org: 'acme', key: SLACK }),
    });
    await assert.rejects(quiet(() => resumed.call(docs, 'search_docs', { query: 'x' })), /PUBLIC_ORIGIN is not set/);
    assert.equal(SERVERS.requests.length, from);
  });
});
