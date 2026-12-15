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
 * Tool requests for what another team has (src/agent/toolrequest.js, src/toolrequests.js): the
 * MCP servers of the teams on a thread, which its agent finds with request_tool and asks for,
 * routed to the managers of the team whose server it is (or the admin team), who alone grant it;
 * a customer's servers stay that customer's; and a grant gives the thread the server, and
 * switches nothing on. docs/models/ToolApproval.tla.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { api } from '../src/api.js';
import { serversFor, serverWithHeaders } from '../src/agent/mcpclient.js';
import { requestableFor, requestableText, requestTool } from '../src/agent/toolrequest.js';
import { requestEntries } from '../src/requestthreads.js';
import { toolRequestOf } from '../src/toolrequests.js';
import { openAsked } from '../src/waiting.js';
import { d1 } from './d1.js';
import { fakeBucket, quiet } from './fakes.js';

// Made-up people, teams, customers, channels and servers only.
const person = (id, name, teams) => ({
  id, email: `${name.toLowerCase()}@staff.example`, name, staff: 1, teams,
});
const viewer = (p, role = 'member') => ({
  id: p.id, email: p.email, name: p.name, teams: p.teams.map((slug) => ({ slug, role })),
});
// Ada works the thread (its team's); Bo manages Forms, whose server it is, and Cy is on Forms;
// Dee is on the admin team; Eve is on a team that has nothing to do with it.
const ADA = person(1, 'Ada', ['helix']);
const BO = person(2, 'Bo', ['forms']);
const EVE = person(3, 'Eve', ['other']);
const CY = person(4, 'Cy', ['forms']);
const DEE = person(5, 'Dee', ['admin']);
const THREAD = 'slack:E1:C1:1.1';
const SIDEBAR = 'sb_00000000-0000-4000-8000-000000000002';
const TARGET = {
  key: THREAD, team: 'helix', org: 'acme', channelId: 'C1', source: 'slack', tenant: 'E1', threads: [THREAD], follows: ['edge'],
};
const REASON = 'Ada asks whether the form submissions failing here are a known issue; the Forms team documents them in its docs server.';

function env() {
  const DB = d1({
    teams: [
      { slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix' },
      { slug: 'forms', name: 'Forms' }, { slug: 'edge', name: 'Edge' }, { slug: 'other', name: 'Other' },
    ],
    people: [ADA, BO, EVE, CY, DEE],
  });
  DB.sqlite.exec(`UPDATE team_members SET role = 'manager' WHERE person = ${BO.id}`);
  DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
    kind, channel_name, path, root_at, last_at, any_at, messages, updated_at, title) VALUES (?,
    'slack', 'E1', 'C1', '1.1', 'acme', 'helix', 'channel', 'aem-acme', 'p/1.1/',
    '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z', 1,
    '2026-10-21T10:00:00Z', 'Form submissions fail')`).run(THREAD);
  DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff,
    counted, author_key) VALUES ('slack', 'E1', 'C1', '1.1', ?, '2026-10-21T10:00:00Z', 0, 1,
    'slack:E1:U9')`).run(THREAD);
  DB.sqlite.prepare(`INSERT INTO sidebar_messages (id, thread, role, person, body, at)
    VALUES (?, ?, 'person', 1, 'Is this a known issue of the forms?', '2026-10-21T10:05:00Z')`).run(SIDEBAR, THREAD);
  // The channel is shared with Forms: its instructions apply to the thread (src/agent/staff.js).
  DB.sqlite.exec(`INSERT INTO channel_teams (source, channel_id, team, added_at)
    VALUES ('slack', 'C1', 'forms', 't')`);
  DB.sqlite.exec(`INSERT INTO mcp_servers (id, scope, slug, name, url, description, headers,
      header_names, enabled, updated_at) VALUES
    (1, 'team', 'helix', 'tickets', 'https://tickets.example/mcp', 'The tickets', NULL, NULL, 1, 't'),
    (10, 'team', 'forms', 'docs', 'https://docs.forms.example/mcp', 'The forms documentation and its known issues', NULL, 'X-Api-Key', 1, 't'),
    (11, 'team', 'forms', 'drafts', 'https://drafts.forms.example/mcp', 'Unpublished drafts', NULL, NULL, 0, 't'),
    (12, 'org', 'globex', 'crm', 'https://crm.globex.example/mcp', 'Globex accounts', NULL, NULL, 1, 't'),
    (13, 'org', 'acme', 'crm', 'https://crm.acme.example/mcp', 'ACME accounts', NULL, NULL, 0, 't'),
    (14, 'team', 'edge', 'cdn', 'https://cdn.edge.example/mcp', 'CDN logs', NULL, NULL, 1, 't'),
    (15, 'team', 'other', 'elsewhere', 'https://other.example/mcp', 'Not on this thread', NULL, NULL, 1, 't')`);
  const notified = [];
  const calls = [];
  return {
    notified,
    calls,
    DB,
    ROOMS: {
      idFromName: (n) => n,
      get: (team) => ({
        fetch: async (u, init) => {
          notified.push({ team, ...JSON.parse(init.body) });
          return new Response(null, { status: 204 });
        },
      }),
    },
    AGENTS: {
      idFromName: (name) => name,
      get: (name) => ({
        __unsafe_ensureInitialized: async () => {},
        sidebar: async (m) => {
          calls.push(['sidebar', name, m.by]);
          return { ok: true };
        },
        syncTools: async () => { calls.push(['syncTools', name]); },
        syncMcp: async () => { calls.push(['syncMcp', name]); },
      }),
    },
    CHANNELS: fakeBucket(),
    STAFF_DOMAINS: 'staff.example',
    SLACK_BOT_TOKEN: 'made-up',
    PUBLIC_ORIGIN: 'https://opspile.test',
    AGENT_CHANNELS: 'C1',
    AI_GATEWAY_ACCOUNT: 'acct',
    AGENT_GATEWAY: 'gw',
    AGENT_MODEL: 'm',
    BEDROCK_API_KEY: 'k',
  };
}

const ctxOf = (e, target = TARGET) => ({
  env: e,
  target: async () => target,
  sidebarMessage: async () => SIDEBAR,
});
const ask = (e, tool, target = TARGET) => quiet(() => requestTool(ctxOf(e, target), {
  tool, reason: REASON,
}));

const request = (e, who, method, path, body) => quiet(() => api(
  new Request(`https://opspile.test${path}`, method === 'GET' ? {} : { method, body: JSON.stringify(body) }),
  e,
  new URL(`https://opspile.test${path}`),
  { viewer: who },
));
const decide = (e, who, action, id) => request(e, who, 'POST', `/api/agent/tools/${action}`, { thread: THREAD, id });
/** Where the agent of thread THREAD may connect to server `id` now (src/agent/mcp.js does so). */
const connects = (e, id, key = THREAD) => serverWithHeaders(e, id, {
  channelId: 'C1', thread: key, team: 'helix', org: 'acme',
});

describe('another team\'s MCP server, for a thread its instructions apply to', () => {
  it('is listed: whose it is, what it gives and who grants it, and nothing of how to reach it', async () => {
    const e = env();
    e.DB.sqlite.exec('UPDATE mcp_servers SET headers = \'sealed-made-up\' WHERE id = 10');
    const list = await requestableFor(e, TARGET);
    const servers = list.filter((x) => x.kind === 'server').map((x) => [x.id, x.approvers]);
    // The thread's own customer's first, then the team its channel is shared with, then one
    // that follows what the thread shows; never another customer's, nor what is off everywhere
    // or a team's that is not on the thread.
    assert.deepEqual(servers, [['mcp:13', null], ['mcp:10', 'forms'], ['mcp:14', 'edge']]);
    const docs = list.find((x) => x.id === 'mcp:10');
    assert.equal(docs.about, 'The forms documentation and its known issues');
    assert.match(docs.whose, /^the ops team forms \(Forms\)'s, which your channel is shared with$/);
    const text = requestableText(list);
    assert.match(text, /- mcp:10: MCP server docs \(the ops team forms \(Forms\)'s, which your channel is shared with\)\. The forms documentation and its known issues\. Only the managers of the ops team forms \(Forms\), or the admin team grant it\./);
    assert.match(text, /- mcp:14: MCP server cdn \(the ops team edge \(Edge\)'s, which follows what your thread shows\)/);
    assert.doesNotMatch(text, /docs\.forms\.example|X-Api-Key|sealed|globex/i);
  });

  it('is asked for as a request routed to that team\'s managers, with the agent\'s reason', async () => {
    const e = env();
    const { request: r, error } = await ask(e, 'mcp:10');
    assert.equal(error, undefined);
    assert.deepEqual([r.status, r.kind, r.name, r.approvers], ['pending', 'server', '10', 'forms']);
    // The thread's inboxes hear of the sidebar; Forms' room and the admin team's of the request.
    const key = `request:tool:${r.id}`;
    assert.ok(e.notified.some((n) => n.team === 'forms' && n.type === 'request' && n.thread === key));
    assert.ok(e.notified.some((n) => n.team === 'helix' && n.type === 'sidebar'));

    // A thread of Bo's inbox, who manages Forms, with the reason and the thread's link; not of
    // Cy's, who is only on it, nor of the admin team's, as Forms has a manager to decide.
    const of = async (who, opts) => (await requestEntries(e, viewer(who, who === BO ? 'manager' : 'member'), opts))
      .threads.filter((t) => t.thread.startsWith('request:tool:'));
    const [mine] = await of(BO, { mine: true });
    assert.equal(mine.thread, key);
    assert.equal(mine.team, 'forms');
    assert.equal(mine.request.open, true);
    assert.deepEqual(await of(CY, { mine: true }), []);
    assert.deepEqual(await of(ADA, { mine: true }), []);
    assert.deepEqual(await of(DEE), []);
    assert.deepEqual(await openAsked(e, viewer(BO, 'manager')), { open: 1, team: 'forms' });
    assert.deepEqual(await openAsked(e, viewer(CY)), { open: 0, team: null });

    const res = await request(e, viewer(BO, 'manager'), 'GET', `/api/thread?thread=${encodeURIComponent(key)}`);
    assert.equal(res.status, 200);
    const shown = await res.json();
    const [{ body }] = shown.messages;
    assert.ok(body.includes(REASON), body);
    assert.match(body, /^The agent of \[Form submissions fail\]\(\/inbox\/@helix\/slack\/-\/E1:C1:1\.1\), a thread of Helix's with acme, asks for \*\*MCP server docs\*\*, Forms' MCP server, in that thread, for Ada/);
    assert.match(body, /Who decides: the managers of the ops team forms \(Forms\), or the admin team/);
    assert.deepEqual(shown.request.actions.map((a) => a.id), ['grant', 'deny']);
    // Who works the thread only sees the card in its sidebar, and that it is not theirs.
    const nope = await request(e, viewer(ADA), 'GET', `/api/thread?thread=${encodeURIComponent(key)}`);
    assert.equal(nope.status, 404);
    const view = await request(e, viewer(ADA), 'GET', `/api/thread?thread=${encodeURIComponent(THREAD)}&team=helix`);
    const [card] = (await view.json()).tool_requests;
    assert.deepEqual([card.may_decide, card.deciders], [false, 'the managers of the ops team forms (Forms), or the admin team']);
  });

  it('is granted only by that team\'s managers or the admin team, not by who works the thread', async () => {
    const e = env();
    const { request: r } = await ask(e, 'mcp:10');
    // Ada works the thread, and so does Cy (Forms shares the channel): neither grants it.
    for (const who of [viewer(ADA), viewer(CY), viewer(EVE)]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await decide(e, who, 'grant', r.id);
      assert.equal(res.status, 403, who.name);
    }
    const refused = await (await decide(e, viewer(ADA), 'grant', r.id)).json();
    assert.match(refused.error, /only the managers of the ops team forms \(Forms\), or the admin team may grant it/);
    assert.equal((await toolRequestOf(e, r.id)).status, 'pending');
    assert.deepEqual((await serversFor(e, TARGET)).map((s) => s.id), [1]);
    assert.equal(await connects(e, 10), null, 'Forms has it on, for its own channels only');

    // Bo, who manages Forms, grants it: the thread's agent has it, and only that thread's.
    const granted = await decide(e, viewer(BO, 'manager'), 'grant', r.id);
    assert.equal(granted.status, 202);
    assert.deepEqual(e.calls, [['sidebar', THREAD, 'Bo']]);
    assert.deepEqual((await serversFor(e, TARGET)).map((s) => s.id), [1, 10]);
    assert.equal((await connects(e, 10)).name, 'docs');
    assert.equal(await connects(e, 10, 'slack:E1:C1:2.2'), null);
    // It switched nothing on: not in the thread's channel, not for Forms.
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM mcp_server_switches').get().n, 0);
    assert.equal(e.DB.sqlite.prepare('SELECT enabled FROM mcp_servers WHERE id = 10').get().enabled, 1);

    // Ending it early takes nothing from anyone: who works the thread may. Then the agent
    // connects to it no more, though Forms has it on.
    const ended = await decide(e, viewer(ADA), 'revoke', r.id);
    assert.equal(ended.status, 200);
    assert.deepEqual((await serversFor(e, TARGET)).map((s) => s.id), [1]);
    assert.equal(await connects(e, 10), null);

    // The admin team may grant one too, from the request's thread of the inbox.
    const { request: drafts } = await ask(e, 'mcp:drafts');
    assert.equal(drafts.approvers, 'forms');
    const key = `request:tool:${drafts.id}`;
    const resolved = await request(e, viewer(DEE), 'POST', '/api/requests/resolve', { key, action: 'grant' });
    assert.equal(resolved.status, 200);
    assert.equal((await toolRequestOf(e, drafts.id)).status, 'granted');
  });

  it('stays the owner\'s when the thread is refiled under another team after it was asked', async () => {
    const e = env();
    // Asked while the thread was Forms' own: anyone who may work it decided then.
    const forms = { ...TARGET, team: 'forms' };
    e.DB.sqlite.exec(`UPDATE threads SET team = 'forms' WHERE thread = '${THREAD}'`);
    const { request: r } = await ask(e, 'mcp:11', forms);
    assert.equal(r.approvers, null);
    // Refiled under Helix: it is another team's server now, and Ada does not grant it.
    e.DB.sqlite.exec(`UPDATE threads SET team = 'helix' WHERE thread = '${THREAD}'`);
    assert.equal((await decide(e, viewer(ADA), 'grant', r.id)).status, 403);
    assert.equal((await decide(e, viewer(BO, 'manager'), 'grant', r.id)).status, 202);
  });
});

describe('a customer\'s MCP server', () => {
  it('never shows in, nor is granted to, another customer\'s thread', async () => {
    const e = env();
    assert.ok(!(await requestableFor(e, TARGET)).some((x) => x.id === 'mcp:12'));
    // Asked for by its id it is no server there is: nothing says it exists.
    const { error } = await ask(e, 'mcp:12');
    assert.match(error, /^mcp:12 is no tool or MCP server of this inbox you could have in this thread\./);
    assert.doesNotMatch(error, /globex/i);
    // By its name, the thread's own customer's of that name.
    const { request: own } = await ask(e, 'mcp:crm');
    assert.deepEqual([own.name, own.approvers], ['13', null]);
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM tool_requests WHERE name = \'12\'').get().n, 0);

    // A request for it that got there anyhow is granted by nobody, not the admin team, and a
    // grant of it gives the thread nothing.
    e.DB.sqlite.prepare(`INSERT INTO tool_requests (id, thread, sidebar, kind, name, title, reason,
      status, created_at, deadline) VALUES ('aaaaaaaaaaaa', ?, ?, 'server', '12', 'MCP server crm',
      'made up', 'pending', '2026-10-21T10:00:00Z', '2999-01-01T00:00:00Z')`).run(THREAD, SIDEBAR);
    const res = await decide(e, viewer(DEE), 'grant', 'aaaaaaaaaaaa');
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /nobody grants it to this thread: it is another customer's MCP server/);
    e.DB.sqlite.exec(`UPDATE tool_requests SET status = 'granted', expires_at = '2999-01-01T00:00:00Z'
      WHERE id = 'aaaaaaaaaaaa'`);
    assert.ok(!(await serversFor(e, TARGET)).some((s) => s.id === 12));
    assert.equal(await connects(e, 12), null);
  });
});

describe('what the agent cannot have', () => {
  it('says who can turn it on, and where', async () => {
    const e = env();
    const { error } = await ask(e, 'mcp:nope');
    assert.match(error, /^mcp:nope is no tool or MCP server of this inbox you could have in this thread\. A team's MCP servers are added and switched on by its managers, on the team's page in Teams, under Tools and MCP servers \(https:\/\/opspile\.test\/inbox\/admin\/teams\/helix\/mcp, for your team\); the admin team does that for every team/);
    assert.match(error, /Nothing was requested\.$/);
    // A global server only for Slack threads, asked for in a Teams thread: nobody can give it.
    const teams = { ...TARGET, source: 'teams', tenant: 'T1' };
    assert.match((await ask(e, 'mcp:global:slack_channels', teams)).error, /works on slack threads only.*nobody can give it to you here/);
    // Not set up here (no relay bound): the admin team sets it up.
    assert.match((await ask(e, 'mcp:global:slack_channels')).error, /not set up in this deployment.*the admin team sets it up/);
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM tool_requests').get().n, 0);
  });
});

describe('a global server only the admin team switches', () => {
  it('is listed where it is on elsewhere, and granted by the admin team only', async () => {
    const e = { ...env(), SLACK_MCP: { fetch: async () => new Response(null, { status: 404 }) } };
    assert.ok(!(await requestableFor(e, TARGET)).some((x) => x.id === 'mcp:global:slack_channels'));
    e.DB.sqlite.exec(`INSERT INTO mcp_global_switches (server, scope, target, enabled, changed_by,
      changed_at) VALUES ('slack_channels', 'team', 'forms', 1, 'Dee', 't')`);
    const item = (await requestableFor(e, TARGET)).find((x) => x.id === 'mcp:global:slack_channels');
    assert.deepEqual([item.approvers, item.whose], ['admin', 'opspile\'s global, on for the ops team forms']);
    const { request: r } = await ask(e, 'mcp:global:slack_channels');
    assert.equal(r.approvers, 'admin');
    // The admin team's request, not Forms' managers'; nor anyone's who works the thread.
    const [entry] = (await requestEntries(e, viewer(DEE))).threads.filter((t) => t.thread.startsWith('request:tool:'));
    assert.equal(entry.team, 'admin');
    for (const who of [viewer(ADA), viewer(BO, 'manager')]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await decide(e, who, 'grant', r.id)).status, 403, who.name);
    }
    assert.equal((await decide(e, viewer(DEE), 'grant', r.id)).status, 202);
    assert.ok((await serversFor(e, TARGET)).some((s) => s.id === 'global:slack_channels'));
  });
});
