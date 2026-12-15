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
 * Tools a thread agent asks for in its sidebar (src/toolrequests.js, src/agent/toolrequest.js):
 * what it may ask for, its request_tool, a person's Grant, Deny and End now, and what a grant
 * gives the agent: its switchable tools (toolsFor) and its MCP servers (serversFor).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { api } from '../src/api.js';
import { nextTools, toolGrantsFor, toolsFor } from '../src/agent/agenttools.js';
import { serversFor, serverWithHeaders } from '../src/agent/mcpclient.js';
import { requestableFor, requestableText, requestTool } from '../src/agent/toolrequest.js';
import { MAX_OPEN, toolRequestOf } from '../src/toolrequests.js';
import { d1 } from './d1.js';
import { fakeBucket, quiet } from './fakes.js';

// Made-up people, teams, channels and ids only.
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada', teams: [{ slug: 'helix' }],
};
const EVE = {
  id: 3, email: 'eve@staff.example', name: 'Eve', teams: [{ slug: 'other' }],
};
const THREAD = 'slack:E1:C1:1.1';
const SIDEBAR = 'sb_00000000-0000-4000-8000-000000000001';
const TARGET = {
  key: THREAD, team: 'helix', org: 'acme', channelId: 'C1', source: 'slack', threads: [THREAD],
};
/** What the thread's agent connects to a server as (src/agent/mcp.js). */
const AGENT_OF = {
  channelId: 'C1', thread: THREAD, team: 'helix', org: 'acme',
};

function env() {
  const DB = d1({
    teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'other', name: 'Other' }],
    people: [
      {
        id: 1, email: ADA.email, name: 'Ada', staff: 1, teams: ['helix'],
      },
      {
        id: 3, email: EVE.email, name: 'Eve', staff: 1, teams: ['other'],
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
  DB.sqlite.prepare(`INSERT INTO sidebar_messages (id, thread, role, person, body, at)
    VALUES (?, ?, 'person', 1, 'Can you look it up?', '2026-10-21T10:05:00Z')`).run(SIDEBAR, THREAD);
  // The team's servers: one on everywhere, one off (in every channel).
  DB.sqlite.exec(`INSERT INTO mcp_servers (id, scope, slug, name, url, description, enabled,
      updated_at) VALUES
    (1, 'team', 'helix', 'tickets', 'https://tickets.example/mcp', 'The tickets', 1, 't'),
    (2, 'team', 'helix', 'logs', 'https://logs.example/mcp', 'The logs', 0, 't'),
    (3, 'team', 'other', 'elsewhere', 'https://other.example/mcp', 'Not ours', 0, 't')`);
  const notified = [];
  return {
    DB,
    // An agent's thread is named to its team's servers by its address there (src/agent/referer.js).
    PUBLIC_ORIGIN: 'https://opspile.example',
    notified,
    ROOMS: {
      idFromName: (n) => n,
      get: (team) => ({
        fetch: async (u, init) => {
          notified.push({ team, ...JSON.parse(init.body) });
          return new Response(null, { status: 204 });
        },
      }),
    },
    CHANNELS: fakeBucket(),
    STAFF_DOMAINS: 'staff.example',
    SLACK_BOT_TOKEN: 'made-up',
    // The global fluffyjaws server, as a FluffyJaws service app: one agents may ask for.
    FLUFFYJAWS_ISSUER: 'https://okta.example/oauth2/made-up',
    FLUFFYJAWS_SERVICE_CLIENT_ID: 'made-up',
    FLUFFYJAWS_SERVICE_SECRET: 'made-up',
    AGENT_CHANNELS: 'C1',
    AI_GATEWAY_ACCOUNT: 'acct',
    AGENT_GATEWAY: 'gw',
    AGENT_MODEL: 'm',
    BEDROCK_API_KEY: 'k',
  };
}

/** The tools' context of the thread's agent, answering sidebar message `sidebar` (or none). */
const ctxOf = (e, sidebar = SIDEBAR) => ({
  env: e,
  target: async () => TARGET,
  sidebarMessage: async () => sidebar,
});

/** The agents' binding, as the Worker reaches a ThreadAgent: what it was asked, by method. */
function bound(e) {
  const calls = [];
  return {
    calls,
    env: {
      ...e,
      AGENTS: {
        idFromName: (name) => name,
        get: (name) => ({
          __unsafe_ensureInitialized: async () => {},
          sidebar: async (m) => {
            calls.push(['sidebar', name, m]);
            return { ok: true };
          },
          syncTools: async () => { calls.push(['syncTools', name]); },
          syncMcp: async () => { calls.push(['syncMcp', name]); },
        }),
      },
    },
  };
}

const call = (e, who, path, body) => quiet(() => api(
  new Request(`https://opspile.test${path}`, { method: 'POST', body: JSON.stringify(body) }),
  e,
  new URL(`https://opspile.test${path}`),
  { viewer: who },
));

const ask = (e, args, sidebar) => quiet(() => requestTool(ctxOf(e, sidebar), {
  reason: 'Ada asked for the logs of last night, which only this server has.',
  ...args,
}));

describe('what an agent may ask for', () => {
  it('is what its channel does not have, but the admin team\'s own', async () => {
    const e = env();
    const ids = (await requestableFor(e, TARGET)).map((x) => x.id);
    // Off, and working here: posting (a Slack bot), extraction rules, membership needs the
    // admin bots, the computer a Worker Loader, web search Workers AI; read any thread is the
    // admin team's, as is slack_channels. Resolving and labeling need nothing.
    assert.deepEqual(ids, ['post_message', 'extraction_rules', 'org_threads', 'resolve', 'label', 'hunches', 'mcp:2', 'mcp:global:fluffyjaws']);
    e.DB.sqlite.exec(`INSERT INTO agent_tool_switches (tool, scope, target, enabled, changed_by,
      changed_at) VALUES ('extraction_rules', 'team', 'helix', 1, 'Ada', 't')`);
    assert.ok(!(await requestableFor(e, TARGET)).some((x) => x.id === 'extraction_rules'));
    const text = requestableText(await requestableFor(e, TARGET));
    assert.match(text, /- mcp:2: MCP server logs \(the ops team helix's\)\. The logs/);
    assert.match(requestableText([]), /nothing listed you could ask for/);
  });

  it('asks only while it answers a sidebar message, once, and a few at a time', async () => {
    const e = env();
    assert.match((await ask(e, { tool: 'mcp:2' }, null)).error, /Only while you answer a sidebar message/);
    // The admin team's own, for internal channels: it says so, and asks for nothing.
    assert.match((await ask(e, { tool: 'any_thread' })).error, /admin team's to turn on, for one internal channel.*Nothing was requested/);
    assert.match((await ask(e, { tool: 'mcp:2', reason: '' })).error, /say why/);
    const { request } = await ask(e, { tool: 'mcp:2' });
    assert.equal(request.status, 'pending');
    assert.equal(request.sidebar, SIDEBAR);
    assert.deepEqual([request.kind, request.name, request.title], ['server', '2', 'MCP server logs']);
    assert.deepEqual(e.notified.map((n) => n.type), ['sidebar']);
    const again = await ask(e, { tool: 'mcp:2' });
    assert.match(again.error, new RegExp(`Tool request ${request.id} for MCP server logs waits for a person already`));
    for (const tool of ['post_message', 'extraction_rules', 'mcp:global:fluffyjaws']) {
      // eslint-disable-next-line no-await-in-loop
      assert.ok((await ask(e, { tool })).request);
    }
    e.DB.sqlite.exec(`INSERT INTO mcp_servers (id, scope, slug, name, url, enabled, updated_at)
      VALUES (4, 'org', 'acme', 'crm', 'https://crm.example/mcp', 0, 't')`);
    assert.ok((await ask(e, { tool: 'mcp:4' })).request);
    assert.match((await ask(e, { tool: 'mcp:1' })).error, /You have the MCP server tickets \(mcp:1\) already/);
    e.DB.sqlite.exec(`INSERT INTO mcp_servers (id, scope, slug, name, url, enabled, updated_at)
      VALUES (5, 'org', 'acme', 'erp', 'https://erp.example/mcp', 0, 't')`);
    assert.match((await ask(e, { tool: 'mcp:5' })).error, new RegExp(`${MAX_OPEN} of your tool requests wait`));
  });

  // docs/models/ToolGrantBrokenDuplicate.cfg: two request_tool calls of one codemode script
  // (nested calls run as they are made) both found none open, and both inserted.
  it('asks once for a tool when two calls ask for it at once', async () => {
    const { env: e } = bound(env());
    const args = { tool: 'extraction_rules', reason: 'Ada asked for the rules of this channel.' };
    const [one, two] = await quiet(() => Promise.all([
      requestTool(ctxOf(e), args),
      requestTool(ctxOf(e), args),
    ]));
    const rows = e.DB.sqlite.prepare('SELECT id FROM tool_requests').all();
    assert.equal(rows.length, 1);
    const [asked, told] = one.request && !one.error ? [one, two] : [two, one];
    assert.equal(asked.request.id, rows[0].id);
    assert.match(told.error, new RegExp(`Tool request ${rows[0].id} for Extraction rules waits for a person already`));
    assert.equal(told.request.id, rows[0].id);

    // So a person who ends the grant ends it: no second one keeps the tool.
    const body = { thread: THREAD, id: rows[0].id };
    await call(e, ADA, '/api/agent/tools/grant', body);
    assert.deepEqual(await toolsFor(e, TARGET), ['extraction_rules']);
    await call(e, ADA, '/api/agent/tools/revoke', body);
    assert.deepEqual(await toolsFor(e, TARGET), []);
  });
});

describe('a person decides on a tool request', () => {
  it('grants it: the agent has it in its thread for a day, and is told in the sidebar', async () => {
    const { env: e, calls } = bound(env());
    const { request: tool } = await ask(e, { tool: 'extraction_rules' });
    const { request: server } = await ask(e, { tool: 'mcp:2' });
    const { request: global } = await ask(e, { tool: 'mcp:global:fluffyjaws' });
    assert.deepEqual(await toolsFor(e, TARGET), []);
    assert.deepEqual((await serversFor(e, TARGET)).map((s) => s.id), [1]);
    assert.equal(await serverWithHeaders(e, 2, AGENT_OF), null);

    // Not on the thread's team, or only looking as someone: nothing. Someone who may not see
    // the thread finds no such request.
    const body = { thread: THREAD, id: tool.id };
    assert.equal((await call(e, EVE, '/api/agent/tools/grant', body)).status, 403);
    const out = {
      id: 9, email: 'out@partner.example', name: 'Out', teams: [],
    };
    assert.equal((await call(e, out, '/api/agent/tools/grant', body)).status, 404);
    assert.equal((await call(e, { ...ADA, readonly: true }, '/api/agent/tools/grant', body)).status, 403);
    assert.equal((await call(e, ADA, '/api/agent/tools/grant', { ...body, id: 'nope' })).status, 404);

    const res = await call(e, ADA, '/api/agent/tools/grant', body);
    assert.equal(res.status, 202);
    const { request, message } = await res.json();
    assert.equal(request.status, 'granted');
    assert.deepEqual(request.by, { id: 1, name: 'Ada' });
    assert.equal(Date.parse(request.expires_at) - Date.parse(request.decided_at), 24 * 3600 * 1000);
    assert.match(message.body, new RegExp(`^Granted: you have \\*\\*Extraction rules\\*\\* in this thread for the next 24 hours \\(tool request ${tool.id}\\)`));
    assert.deepEqual(calls, [['sidebar', THREAD, { id: message.id, by: 'Ada', text: message.body }]]);
    assert.ok(e.DB.sqlite.prepare('SELECT 1 FROM sidebar_messages WHERE id = ?').get(message.id));
    assert.deepEqual(await toolsFor(e, TARGET), ['extraction_rules']);
    // Only its own thread's agent.
    assert.deepEqual(await toolsFor(e, { ...TARGET, key: 'slack:E1:C1:2.2' }), []);
    // Granted once is all: a second click finds it decided.
    const twice = await call(e, ADA, '/api/agent/tools/grant', body);
    assert.equal(twice.status, 409);
    assert.match((await twice.json()).error, /Ada granted it already/);

    await call(e, ADA, '/api/agent/tools/grant', { thread: THREAD, id: server.id });
    await call(e, ADA, '/api/agent/tools/grant', { thread: THREAD, id: global.id });
    // The team's by name, then the global ones.
    assert.deepEqual((await serversFor(e, TARGET)).map((s) => s.id), [2, 1, 'global:fluffyjaws']);
    assert.equal((await serverWithHeaders(e, 2, AGENT_OF)).name, 'logs');
    assert.equal(await serverWithHeaders(e, 2, {
      channelId: 'C1', thread: 'slack:E1:C1:2.2', team: 'helix', org: 'acme',
    }), null);
    // Nothing more to ask for of those.
    const left = (await requestableFor(e, TARGET)).map((x) => x.id);
    assert.deepEqual(left, ['post_message', 'org_threads', 'resolve', 'label', 'hunches']);

    // A day later it is over, and the agent may ask again.
    e.DB.sqlite.exec('UPDATE tool_requests SET expires_at = \'2020-01-01T00:00:00.000Z\'');
    assert.deepEqual(await toolsFor(e, TARGET), []);
    assert.deepEqual((await serversFor(e, TARGET)).map((s) => s.id), [1]);
    assert.equal((await toolRequestOf(e, tool.id)).status, 'ended');
    assert.ok((await ask(e, { tool: 'extraction_rules' })).request);
  });

  it('denies it, or ends a grant early', async () => {
    const { env: e, calls } = bound(env());
    const { request: a } = await ask(e, { tool: 'extraction_rules' });
    const { request: b } = await ask(e, { tool: 'mcp:2' });
    const denied = await call(e, ADA, '/api/agent/tools/deny', { thread: THREAD, id: a.id });
    assert.equal(denied.status, 202);
    const d = await denied.json();
    assert.equal(d.request.status, 'denied');
    assert.match(d.message.body, /^Denied: you do not get \*\*Extraction rules\*\*/);
    assert.equal((await call(e, ADA, '/api/agent/tools/grant', { thread: THREAD, id: a.id })).status, 409);
    assert.deepEqual(await toolsFor(e, TARGET), []);

    // Only a grant can be ended, and only while it lasts.
    assert.equal((await call(e, ADA, '/api/agent/tools/revoke', { thread: THREAD, id: b.id })).status, 409);
    await call(e, ADA, '/api/agent/tools/grant', { thread: THREAD, id: b.id });
    calls.length = 0;
    const ended = await call(e, ADA, '/api/agent/tools/revoke', { thread: THREAD, id: b.id });
    assert.equal(ended.status, 200);
    const r = (await ended.json()).request;
    assert.equal(r.status, 'revoked');
    assert.deepEqual(r.revoked_by, { id: 1, name: 'Ada' });
    assert.deepEqual((await serversFor(e, TARGET)).map((s) => s.id), [1]);
    // The agent drops it at once, and is not told: it is no sidebar message.
    assert.deepEqual(calls.map(([m]) => m).sort(), ['syncMcp', 'syncTools']);

    // The inbox shows them with the thread, how each stands.
    const res = await quiet(() => api(
      new Request(`https://opspile.test/api/thread?thread=${encodeURIComponent(THREAD)}&team=helix`),
      e,
      new URL(`https://opspile.test/api/thread?thread=${encodeURIComponent(THREAD)}&team=helix`),
      { viewer: ADA },
    ));
    const shown = (await res.json()).tool_requests;
    // Both asked in the same millisecond: their order is their random ids'.
    assert.deepEqual(
      shown.map((x) => [x.id, x.status]).sort(),
      [[a.id, 'denied'], [b.id, 'revoked']].sort(),
    );
  });

  // docs/models/ToolGrant.tla: the agent's read of its tools before an input.
  it('is not kept by an agent whose read of its tools failed, as its switches are', async () => {
    const { env: e } = bound(env());
    e.DB.sqlite.exec(`INSERT INTO agent_tool_switches (tool, scope, target, enabled, changed_by,
      changed_at) VALUES ('label', 'team', 'helix', 1, 'Ada', '2026-10-21T10:00:00Z')`);
    const { request } = await ask(e, { tool: 'extraction_rules' });
    await call(e, ADA, '/api/agent/tools/grant', { thread: THREAD, id: request.id });
    const before = await toolGrantsFor(e, TARGET);
    assert.deepEqual(before, { tools: ['extraction_rules', 'label'], granted: ['extraction_rules'] });

    // Revoked, and D1 is overloaded as the next input reads them: the switch stays, the grant
    // does not.
    await call(e, ADA, '/api/agent/tools/revoke', { thread: THREAD, id: request.id });
    const overloaded = {
      ...e,
      DB: {
        prepare: () => {
          throw new Error('D1 DB is overloaded');
        },
      },
    };
    const failed = await nextTools(overloaded, async () => TARGET, before);
    assert.deepEqual([failed.tools, failed.granted, failed.error.message], [['label'], [], 'D1 DB is overloaded']);
    const lost = await nextTools(e, async () => {
      throw new Error('D1 DB is overloaded');
    }, before);
    assert.deepEqual([lost.tools, lost.target], [['label'], null]);
    // Read as it should be, it is what toolGrantsFor answers.
    const read = await nextTools(e, async () => TARGET, failed);
    assert.deepEqual([read.tools, read.granted, read.error, read.target], [['label'], [], null, TARGET]);
  });
});
