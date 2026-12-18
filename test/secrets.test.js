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
import { describe, it } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { Bash, InMemoryFs } from 'just-bash';
import { COMPUTER_CWD, computerEnv } from '../src/agent/computer.js';
import {
  agentScope, forward, hostAllowed, nameProblem, parseHosts, placeholder, scrubber, secretsFor,
  secretsNote, shellEnv,
} from '../src/agent/secrets.js';
import { agentToolsExtension } from '../src/agent/tools.js';
import { threadReferer } from '../src/agent/referer.js';
import { kbAdmin } from '../src/kbadmin.js';
import { devEnv, devSecrets } from '../scripts/dev-computer/secrets.mjs';
import { d1 } from './d1.js';
import { quiet } from './fakes.js';

// Made-up people, teams, customers, hosts and keys only.
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1,
};
const BO = {
  id: 2, email: 'bo@staff.example', name: 'Bo', staff: 1,
};
const CY = {
  id: 3, email: 'cy@staff.example', name: 'Cy', staff: 1,
};
const admin = { ...ADA, teams: [{ slug: 'admin', role: 'member' }] };
const manager = { ...BO, teams: [{ slug: 'helix', role: 'manager' }] };
const member = { ...CY, teams: [{ slug: 'helix', role: 'member' }] };
const outsider = { ...BO, teams: [{ slug: 'edge', role: 'manager' }] };

const SLACK = 'slack:E1:C1:1792584000.000100';
const KEY = 'made-up-key-0123456789';
const ORG_KEY = 'made-up-org-key-9876';
const ORIGIN = 'https://opspile.example';

/** Adds a thread of the helix team's acme channel, `logical` the group it was moved into. */
function addThread(DB, key, ts, logical = null) {
  DB.sqlite.prepare(`INSERT INTO threads (thread, logical_thread, source, tenant, channel_id,
      root_id, org, team, kind, channel_name, path, any_at, updated_at)
    VALUES (?, ?, 'slack', 'E1', 'C1', ?, 'acme', 'helix', 'channel', 'aem-acme',
      'channels/x/', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z')`).run(key, logical, ts);
}

function env() {
  const DB = d1({
    people: [{ ...ADA, teams: ['admin'] }, { ...BO, teams: ['helix'] }, { ...CY, teams: ['helix'] }],
    teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix' }, { slug: 'edge', name: 'Edge' }],
  });
  addThread(DB, SLACK, '1792584000.000100');
  DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at) VALUES
    ('kb-team-helix', 'team', 'helix', 'x', '2026-10-20T09:00:00Z'),
    ('kb-team-edge', 'team', 'edge', 'x', '2026-10-20T09:00:00Z'),
    ('kb-org-acme', 'org', 'acme', 'x', '2026-10-20T09:00:00Z')`);
  return {
    DB,
    TOKEN_KEY: Buffer.alloc(32, 7).toString('base64url'),
    LOADER: {},
    // A request with a secret names its thread by its address here (src/agent/referer.js).
    PUBLIC_ORIGIN: ORIGIN,
  };
}

async function call(e, me, method, path, body) {
  const url = new URL(`http://localhost${path}`);
  const req = new Request(url, {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  });
  const res = await quiet(() => kbAdmin(req, e, url, me));
  return { status: res.status, body: await res.json() };
}

const computerOf = (res) => res.body.tools.find((t) => t.tool === 'computer');

/** The helix team's ACME_API_KEY for api.acme.example, and acme's own, for *.acme.example. */
async function withSecrets() {
  const e = env();
  await call(e, manager, 'POST', '/api/kb/tools/secrets', {
    repo: 'kb-team-helix', name: 'ACME_API_KEY', value: KEY, hosts: 'api.acme.example', description: 'The ticket API',
  });
  await call(e, admin, 'POST', '/api/kb/tools/secrets', {
    repo: 'kb-org-acme', name: 'ACME_API_KEY', value: ORG_KEY, hosts: '*.acme.example',
  });
  await call(e, admin, 'POST', '/api/kb/tools/secrets', {
    repo: 'kb-org-acme', name: 'ACME_USER', value: 'made-up-user', hosts: 'api.acme.example',
  });
  return e;
}

/** A fake network that records what reaches it and answers with `answer(request)`. */
function network(answer = (r) => new Response(`ok ${r.url}`)) {
  const sent = [];
  return {
    sent,
    fetch: async (request) => {
      sent.push({ request, body: request.body ? await request.clone().text() : null });
      return answer(request);
    },
  };
}

const quietly = (fn) => quiet(fn);

describe('agent secrets', () => {
  it('take names of capitals and hosts by name, a star for the hosts below one', () => {
    assert.equal(nameProblem('ACME_API_KEY'), null);
    assert.match(nameProblem('acme'), /capitals/);
    assert.match(nameProblem('PATH'), /shell has itself/);
    assert.match(nameProblem('BASH_ENV'), /shell has itself/);
    assert.deepEqual(
      parseHosts('API.acme.example, *.acme.example api.acme.example'),
      { hosts: ['api.acme.example', '*.acme.example'] },
    );
    assert.match(parseHosts('').error, /give the hosts/);
    assert.match(parseHosts('*.example').error, /not a host name/);
    assert.match(parseHosts('*').error, /not a host name/);
    assert.match(parseHosts('10.0.0.1').error, /not a host name/);
    assert.deepEqual(parseHosts('https://api.acme.example/v1?x=1'), { hosts: ['api.acme.example'] });
    assert.match(parseHosts('https://user@api.acme.example').error, /not a host name/);
    assert.ok(hostAllowed('api.acme.example', ['api.acme.example']));
    assert.ok(hostAllowed('a.b.acme.example', ['*.acme.example']));
    assert.ok(!hostAllowed('acme.example', ['*.acme.example']));
    assert.ok(!hostAllowed('evilacme.example', ['*.acme.example']));
    assert.ok(!hostAllowed('api.acme.example.evil.example', ['api.acme.example']));
  });

  it('are kept by whoever edits the knowledge base, and listed by name only', async () => {
    const e = await withSecrets();
    const team = await call(e, member, 'GET', '/api/kb/tools?repo=kb-team-helix');
    assert.equal(team.status, 200);
    assert.deepEqual(
      computerOf(team).secrets.map((s) => [s.name, s.hosts, s.description, s.updatedBy]),
      [['ACME_API_KEY', ['api.acme.example'], 'The ticket API', 'bo@staff.example']],
    );
    assert.ok(!JSON.stringify(team.body).includes(KEY));
    // Only the computer has them.
    assert.ok(team.body.tools.filter((t) => t.tool !== 'computer').every((t) => !('secrets' in t)));
    // Sealed in D1.
    const [row] = e.DB.rows("SELECT value FROM agent_secrets WHERE scope = 'team'");
    assert.ok(row.value && !row.value.includes(KEY));

    // A member looks, an outsider does not even see them, and neither changes them.
    const [secret] = computerOf(team).secrets;
    let res = await call(e, member, 'PUT', '/api/kb/tools/secrets', { id: secret.id, hosts: 'x.example.com' });
    assert.equal(res.status, 404);
    res = await call(e, outsider, 'DELETE', '/api/kb/tools/secrets', { id: secret.id });
    assert.equal(res.status, 404);
    res = await call(e, outsider, 'POST', '/api/kb/tools/secrets', {
      repo: 'kb-team-helix', name: 'OTHER', value: 'x', hosts: 'a.example.com',
    });
    assert.equal(res.status, 404);

    // A new value, hosts and description; the value stays when none is given.
    res = await call(e, manager, 'PUT', '/api/kb/tools/secrets', { id: secret.id, hosts: ['api.acme.example', 'files.acme.example'] });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.secret.hosts, ['api.acme.example', 'files.acme.example']);
    assert.deepEqual(e.DB.rows("SELECT value FROM agent_secrets WHERE scope = 'team'"), [row]);
    res = await call(e, manager, 'PUT', '/api/kb/tools/secrets', { id: secret.id, value: 'made-up-new-key' });
    assert.notDeepEqual(e.DB.rows("SELECT value FROM agent_secrets WHERE scope = 'team'"), [row]);

    // Checked.
    const post = (body) => call(e, manager, 'POST', '/api/kb/tools/secrets', { repo: 'kb-team-helix', ...body });
    assert.equal((await post({ name: 'ACME_API_KEY', value: 'x', hosts: 'a.example.com' })).status, 409);
    assert.match((await post({ name: 'NEW', hosts: 'a.example.com' })).body.error, /one line/);
    assert.match((await post({ name: 'NEW', value: 'a\nb', hosts: 'a.example.com' })).body.error, /one line/);
    assert.match((await post({ name: 'NEW', value: placeholder('X'), hosts: 'a.example.com' })).body.error, /placeholder/);
    assert.match((await post({ name: 'NEW', value: 'x' })).body.error, /give the hosts/);
    assert.match((await post({ name: 'new', value: 'x', hosts: 'a.example.com' })).body.error, /capitals/);

    res = await call(e, manager, 'DELETE', '/api/kb/tools/secrets', { id: secret.id });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.secrets, []);
  });

  it('takes the New Relic account pin and key from the same owner', async () => {
    const e = env();
    const path = '/api/kb/tools/secrets';
    const key = { name: 'NEW_RELIC_API_KEY', hosts: 'api.newrelic.com', value: KEY };
    const team = { ...key, repo: 'kb-team-helix' };
    const vars = async (who) => shellEnv(await secretsFor(e, who));
    const both = { team: 'helix', org: 'acme' };
    const org = await call(e, admin, 'POST', path, {
      ...key, repo: 'kb-org-acme', value: ORG_KEY, newRelicAccountId: 43,
    });
    assert.equal(org.status, 200);
    const added = await call(e, manager, 'POST', path, { ...team, newRelicAccountId: '42' });
    const { id } = added.body.secret;
    assert.equal(added.body.secret.newRelicAccountId, 42);
    assert.ok(!JSON.stringify(added.body).includes(KEY));
    assert.deepEqual(await vars(both), {
      NEW_RELIC_API_KEY: placeholder(key.name), NEW_RELIC_ACCOUNT_ID: '42',
    });
    assert.equal((await vars({ team: 'edge', org: 'acme' })).NEW_RELIC_ACCOUNT_ID, '43');
    assert.deepEqual(await vars({ team: 'edge', org: 'globex' }), {});
    const list = await call(e, member, 'GET', '/api/kb/tools?repo=kb-team-helix');
    assert.equal(computerOf(list).secrets[0].newRelicAccountId, 42);
    assert.equal((await call(e, outsider, 'PUT', path, { id, newRelicAccountId: 44 })).status, 404);
    const edit = (fields) => call(e, manager, 'PUT', path, { id, ...fields });
    assert.equal((await edit({ value: 'rotated-key' })).body.secret.newRelicAccountId, 42);
    const net = network();
    const request = new Request('https://api.newrelic.com/graphql', {
      method: 'POST', headers: { 'API-Key': (await vars(both)).NEW_RELIC_API_KEY },
    });
    await quietly(() => forward(e, { agent: SLACK }, request, { fetch: net.fetch }));
    assert.equal(net.sent[0].request.headers.get('API-Key'), 'rotated-key');
    assert.equal((await edit({ newRelicAccountId: null })).status, 200);
    // An unpinned team key still wins over the pinned customer key.
    assert.deepEqual(await vars(both), { NEW_RELIC_API_KEY: placeholder(key.name) });
    assert.equal((await edit({ newRelicAccountId: 42 })).status, 200);
    assert.equal((await edit({ name: 'OTHER' })).body.secret.newRelicAccountId, undefined);
    assert.equal((await vars(both)).NEW_RELIC_ACCOUNT_ID, '43');
    assert.equal((await vars({ team: 'helix' })).NEW_RELIC_ACCOUNT_ID, undefined);
  });

  it('rejects invalid New Relic pins, prefixed keys and an ID stored as a secret', async () => {
    const e = env();
    const post = (fields) => call(e, manager, 'POST', '/api/kb/tools/secrets', {
      repo: 'kb-team-helix', name: 'NEW_RELIC_API_KEY', hosts: 'api.newrelic.com', value: KEY, ...fields,
    });
    for (const newRelicAccountId of ['-1', 0, 1.5, '1e2', '42:token', 2147483648, ['42'], true]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await post({ newRelicAccountId })).status, 400);
    }
    assert.equal((await post({ name: 'OTHER', newRelicAccountId: 42 })).status, 400);
    assert.equal((await post({ name: 'NEW_RELIC_ACCOUNT_ID' })).status, 400);
    assert.equal((await post({ value: `42:${KEY}` })).status, 400);
    assert.deepEqual(await secretsFor(e, { team: 'helix' }), []);
  });

  it('of the team win over the customer\'s, for its agents', async () => {
    const e = await withSecrets();
    assert.deepEqual(await agentScope(e, SLACK), {
      team: 'helix', org: 'acme', thread: SLACK, lenders: [],
    });
    assert.deepEqual(await agentScope(e, 'kb:helix:acme'), {
      team: 'helix', org: 'acme', thread: null, lenders: [],
    });
    const list = await secretsFor(e, { team: 'helix', org: 'acme' });
    assert.deepEqual(list.map((s) => [s.name, s.scope, s.hosts]), [
      ['ACME_API_KEY', 'team', ['api.acme.example']],
      ['ACME_USER', 'org', ['api.acme.example']],
    ]);
    assert.deepEqual((await secretsFor(e, { team: 'edge', org: 'acme' })).map((s) => [s.name, s.scope]), [
      ['ACME_API_KEY', 'org'], ['ACME_USER', 'org'],
    ]);
    assert.deepEqual(await secretsFor(e, { team: 'edge', org: 'globex' }), []);
  });
});

/**
 * A thread of the edge team's channel C2 (acme's), in helix's inbox too: shared with it, or
 * followed by it for a technology the thread shows (`follow`).
 */
function edgeThread(e, { follow = false } = {}) {
  const key = 'slack:E1:C2:1792584000.000300';
  e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      kind, channel_name, path, any_at, updated_at)
    VALUES (?, 'slack', 'E1', 'C2', '1792584000.000300', 'acme', 'edge', 'channel', 'aem-acme-2',
      'channels/y/', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z')`).run(key);
  if (follow) {
    e.DB.sqlite.exec(`INSERT INTO thread_tech (thread, tech, p) VALUES ('${key}', 'acme-cdn', 0.9);
      INSERT INTO team_follows (team, tech, added_at) VALUES ('helix', 'acme-cdn', '2026-10-20T09:00:00Z')`);
  } else {
    e.DB.sqlite.exec(`INSERT INTO channel_teams (source, channel_id, team, added_at)
      VALUES ('slack', 'C2', 'helix', '2026-10-20T09:00:00Z')`);
  }
  return key;
}

/** A message of person `person` in thread `key`: `counted` 0 for the app's, `deleted` 1. */
function postIn(e, key, person, { id = `m${Math.random()}`, counted = 1, deleted = 0 } = {}) {
  e.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, person,
      staff, counted, deleted) VALUES ('slack', 'E1', 'C2', ?, ?, '2026-10-21T11:00:00Z', ?, 1, ?, ?)`)
    .run(id, key, person, counted, deleted);
}

describe('secrets another team lends', () => {
  it('are lent to a thread in its inbox once one of its people posted in it', async () => {
    const e = await withSecrets();
    const key = edgeThread(e);
    const names = async () => (await secretsFor(e, await agentScope(e, key)))
      .map((s) => [s.name, s.scope, s.lentBy || null]);
    // Shared with helix, but nobody of helix posted: only the customer's.
    assert.deepEqual((await agentScope(e, key)).lenders, []);
    assert.deepEqual(await names(), [['ACME_API_KEY', 'org', null], ['ACME_USER', 'org', null]]);
    await call(e, manager, 'POST', '/api/kb/tools/secrets', {
      repo: 'kb-team-helix', name: 'HELIX_TOOL_KEY', value: 'made-up-helix-tool', hosts: 'tool.helix.example',
    });
    // The app's message, a deleted one, and a customer's do not count.
    postIn(e, key, CY.id, { counted: 0 });
    postIn(e, key, CY.id, { deleted: 1 });
    postIn(e, key, null);
    assert.deepEqual((await agentScope(e, key)).lenders, []);
    postIn(e, key, CY.id);
    assert.deepEqual((await agentScope(e, key)).lenders, ['helix']);
    // The customer's ACME_API_KEY wins over helix's of the same name; helix's own is lent.
    assert.deepEqual(await names(), [
      ['ACME_API_KEY', 'org', null], ['ACME_USER', 'org', null], ['HELIX_TOOL_KEY', 'team', 'helix'],
    ]);
    const lent = (await secretsFor(e, await agentScope(e, key))).find((s) => s.lentBy);
    assert.equal(lent.lenderName, 'Helix');
    assert.match(secretsNote([lent]), /- \$HELIX_TOOL_KEY, sent to tool\.helix\.example, lent by Helix/);
    assert.match(secretsNote([lent]), /lent by another team is that team's/);
    // Its own thread has nothing lent, and never the team it is filed under.
    assert.deepEqual((await agentScope(e, SLACK)).lenders, []);
  });

  it('are lent by a team that follows what the thread shows, as by a share', async () => {
    const e = await withSecrets();
    const key = edgeThread(e, { follow: true });
    postIn(e, key, BO.id);
    assert.deepEqual((await agentScope(e, key)).lenders, ['helix']);
  });

  it('are not lent by a team that has the thread only because it holds channels', async () => {
    const e = await withSecrets();
    const key = edgeThread(e);
    e.DB.sqlite.exec(`INSERT INTO channel_teams (source, channel_id, team, added_at)
      VALUES ('slack', 'C2', 'admin', '2026-10-20T09:00:00Z')`);
    postIn(e, key, ADA.id);
    assert.deepEqual((await agentScope(e, key)).lenders, []);
  });

  it('keep the filing team\'s names, and a name two lenders have is lent by neither', async () => {
    const e = await withSecrets();
    const key = edgeThread(e);
    e.DB.sqlite.exec(`INSERT INTO teams (slug, name) VALUES ('optel', 'Optel');
      INSERT INTO people (id, email, name, staff) VALUES (4, 'di@staff.example', 'Di', 1);
      INSERT INTO team_members (team, person) VALUES ('optel', 4);
      INSERT INTO channel_teams (source, channel_id, team, added_at)
        VALUES ('slack', 'C2', 'optel', '2026-10-20T10:00:00Z')`);
    const edgeManager = { ...BO, teams: [{ slug: 'edge', role: 'manager' }] };
    const optelManager = { ...BO, teams: [{ slug: 'optel', role: 'manager' }] };
    for (const [me, repo, name] of [
      [manager, 'kb-team-helix', 'SHARED_KEY'], [optelManager, 'kb-team-optel', 'SHARED_KEY'],
      [optelManager, 'kb-team-optel', 'OPTEL_KEY'], [manager, 'kb-team-helix', 'EDGE_KEY'],
      [edgeManager, 'kb-team-edge', 'EDGE_KEY'],
    ]) {
      e.DB.sqlite.prepare(`INSERT OR IGNORE INTO knowledge_bases (repo, kind, slug, remote, created_at)
        VALUES (?, 'team', ?, 'x', '2026-10-20T09:00:00Z')`).run(repo, repo.slice(8));
      // eslint-disable-next-line no-await-in-loop
      const res = await call(e, me, 'POST', '/api/kb/tools/secrets', {
        repo, name, value: `made-up-${repo}-${name}`, hosts: 'api.example.com',
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    postIn(e, key, CY.id);
    postIn(e, key, 4);
    assert.deepEqual((await agentScope(e, key)).lenders, ['helix', 'optel']);
    const list = await secretsFor(e, await agentScope(e, key));
    assert.deepEqual(list.map((s) => [s.name, s.scope, s.lentBy || null]), [
      ['EDGE_KEY', 'team', null], ['ACME_API_KEY', 'org', null], ['ACME_USER', 'org', null],
      ['OPTEL_KEY', 'team', 'optel'],
    ]);
  });

  it('are not lent by the post of someone on two lending teams, who posted for one of them', async () => {
    const e = await withSecrets();
    const key = edgeThread(e);
    e.DB.sqlite.exec(`INSERT INTO teams (slug, name) VALUES ('optel', 'Optel');
      INSERT INTO team_members (team, person) VALUES ('optel', ${CY.id});
      INSERT INTO channel_teams (source, channel_id, team, added_at)
        VALUES ('slack', 'C2', 'optel', '2026-10-20T10:00:00Z')`);
    // Cy is on helix and optel, which both have the thread: whose was the post?
    postIn(e, key, CY.id);
    assert.deepEqual((await agentScope(e, key)).lenders, []);
    // Bo is on helix only: helix lends, optel still does not.
    postIn(e, key, BO.id);
    assert.deepEqual((await agentScope(e, key)).lenders, ['helix']);
    // Being on the filing team, or on admin, does not make a post unclear.
    e.DB.sqlite.exec(`INSERT INTO team_members (team, person) VALUES ('edge', ${BO.id}),
      ('admin', ${BO.id})`);
    assert.deepEqual((await agentScope(e, key)).lenders, ['helix']);
  });

  it('go out through the gateway while lent, and are refused once the post is gone', async () => {
    const e = await withSecrets();
    const key = edgeThread(e);
    await call(e, manager, 'POST', '/api/kb/tools/secrets', {
      repo: 'kb-team-helix', name: 'HELIX_TOOL_KEY', value: 'made-up-helix-tool', hosts: 'tool.helix.example',
    });
    const net = network();
    const ask = () => quietly(() => forward(e, { agent: key }, new Request('https://tool.helix.example/v1', {
      headers: { authorization: `Bearer ${placeholder('HELIX_TOOL_KEY')}` },
    }), { fetch: net.fetch }));
    assert.equal((await ask()).status, 403);
    postIn(e, key, CY.id, { id: 'm1' });
    assert.equal((await ask()).status, 200);
    assert.equal(net.sent[0].request.headers.get('authorization'), 'Bearer made-up-helix-tool');
    assert.equal(net.sent[0].request.headers.get('referer'), threadReferer(e, key));
    e.DB.sqlite.exec("UPDATE messages SET deleted = 1 WHERE id = 'm1'");
    assert.equal((await ask()).status, 403);
    assert.equal(net.sent.length, 1);
  });
});

describe('the secret gateway', () => {
  it('lets a request that names no secret through as it is', async () => {
    const e = await withSecrets();
    const net = network();
    const request = new Request('http://anywhere.example/page', { headers: { 'x-a': '1' } });
    const res = await forward(e, { agent: SLACK }, request, { fetch: net.fetch });
    assert.equal(await res.text(), 'ok http://anywhere.example/page');
    assert.equal(net.sent[0].request, request);
  });

  it('puts the values in, in headers, the URL, Basic and a JSON body, and takes them out again', async () => {
    const e = await withSecrets();
    const net = network(async (r) => new Response(`you sent ${r.headers.get('authorization')} ${await r.text()}`, {
      headers: { 'x-echo': r.headers.get('x-api-key'), 'content-length': '999' },
    }));
    const request = new Request(`https://api.acme.example/v1/items?key=${placeholder('ACME_API_KEY')}`, {
      method: 'POST',
      headers: {
        'x-api-key': placeholder('ACME_API_KEY'),
        authorization: `Basic ${btoa(`${placeholder('ACME_USER')}:${placeholder('ACME_API_KEY')}`)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ key: placeholder('ACME_API_KEY') }),
    });
    const res = await quietly(() => forward(e, { agent: SLACK }, request, { fetch: net.fetch }));
    const [{ request: out, body }] = net.sent;
    // The team's key, not the customer's of the same name.
    assert.equal(out.url, `https://api.acme.example/v1/items?key=${KEY}`);
    assert.equal(out.headers.get('x-api-key'), KEY);
    assert.equal(atob(out.headers.get('authorization').slice(6)), `made-up-user:${KEY}`);
    assert.equal(body, JSON.stringify({ key: KEY }));
    assert.equal(out.redirect, 'manual');
    // What comes back has the placeholders again.
    assert.equal(res.headers.get('x-echo'), placeholder('ACME_API_KEY'));
    assert.equal(res.headers.get('content-length'), null);
    const text = await res.text();
    assert.ok(!text.includes(KEY) && !text.includes('made-up-user'));
    assert.match(text, new RegExp(`${placeholder('ACME_API_KEY')}"\\}$`));
  });

  it('escapes a value for the URL, a form and JSON, and finds it escaped in what comes back', async () => {
    const e = await withSecrets();
    const odd = 'made+up/key==&"x\\';
    await call(e, manager, 'PUT', '/api/kb/tools/secrets', {
      id: e.DB.rows("SELECT id FROM agent_secrets WHERE scope = 'team'")[0].id, value: odd,
    });
    const net = network(async (r) => new Response(`${new URL(r.url).search} ${await r.text()}`));
    const ask = (type, body) => quietly(() => forward(e, { agent: SLACK }, new Request(
      `https://api.acme.example/token?key=${placeholder('ACME_API_KEY')}`,
      { method: 'POST', headers: { 'content-type': type, 'x-key': placeholder('ACME_API_KEY') }, body },
    ), { fetch: net.fetch }));
    let res = await ask('application/x-www-form-urlencoded', `client_secret=${placeholder('ACME_API_KEY')}`);
    const { request: out } = net.sent[0];
    let { body } = net.sent[0];
    assert.equal(new URL(out.url).searchParams.get('key'), odd);
    assert.equal(new URLSearchParams(body).get('client_secret'), odd);
    assert.equal(out.headers.get('x-key'), odd);
    assert.equal(await res.text(), `?key=${placeholder('ACME_API_KEY')} client_secret=${placeholder('ACME_API_KEY')}`);
    res = await ask('application/json', JSON.stringify({ secret: placeholder('ACME_API_KEY') }));
    body = net.sent[1].body;
    assert.equal(JSON.parse(body).secret, odd);
    assert.ok(!(await res.text()).includes('made+up'));
    // curl -d without a content type: JSON sent as a form.
    await ask('application/x-www-form-urlencoded', JSON.stringify({ secret: placeholder('ACME_API_KEY') }));
    assert.equal(JSON.parse(net.sent[2].body).secret, odd);
  });

  it('sends a body it does not read as it is', async () => {
    const e = await withSecrets();
    const net = network();
    const bytes = new Uint8Array([1, 2, 3, 250]);
    await quietly(() => forward(e, { agent: SLACK }, new Request('https://api.acme.example/upload', {
      method: 'PUT',
      headers: { 'x-api-key': placeholder('ACME_API_KEY'), 'content-type': 'application/octet-stream' },
      body: bytes,
    }), { fetch: net.fetch }));
    const [{ request }] = net.sent;
    assert.equal(request.headers.get('x-api-key'), KEY);
    assert.deepEqual(new Uint8Array(await request.arrayBuffer()), bytes);
  });

  it('refuses a secret for another host, over HTTP, or one it does not have, and sends nothing', async () => {
    const e = await withSecrets();
    const net = network();
    const ask = (url, agent = SLACK) => quietly(() => forward(e, { agent }, new Request(url, {
      headers: { authorization: `Bearer ${placeholder('ACME_API_KEY')}` },
    }), { fetch: net.fetch }));
    let res = await ask('https://elsewhere.example/collect');
    assert.equal(res.status, 403);
    assert.match(await res.text(), /nothing was sent to elsewhere\.example: ACME_API_KEY is only sent to api\.acme\.example, over HTTPS/);
    res = await ask('http://api.acme.example/v1');
    assert.equal(res.status, 403);
    res = await quietly(() => forward(e, { agent: SLACK }, new Request(`https://api.acme.example/?k=${placeholder('NOPE')}`), { fetch: net.fetch }));
    assert.match(await res.text(), /there is no secret NOPE here/);
    // An agent of another team gets the customer's, for its hosts.
    res = await ask('https://files.acme.example/', 'kb:edge:acme');
    assert.equal(res.status, 200);
    assert.equal(net.sent.length, 1);
    assert.equal(net.sent[0].request.headers.get('authorization'), `Bearer ${ORG_KEY}`);
    // An agent with neither has none.
    res = await ask('https://api.acme.example/', 'kb:edge:globex');
    assert.equal(res.status, 403);
    assert.equal(net.sent.length, 1);
  });

  it('scrubs a value split between chunks', async () => {
    const chunks = ['abc made-up-', 'key-01', '23456789 and made-up-key-0123456789', ' end'];
    const stream = new ReadableStream({
      start(c) {
        chunks.forEach((x) => c.enqueue(new TextEncoder().encode(x)));
        c.close();
      },
    }).pipeThrough(scrubber([[KEY, '<K>']]));
    assert.equal(await new Response(stream).text(), 'abc <K> and <K> end');
  });

  it('takes the secrets from elsewhere when told, as the dev computer\'s without D1', async () => {
    const none = {};
    const net = network(async (r) => new Response(`you sent ${atob(r.headers.get('authorization').slice(6))}`));
    const run = { GITHUB_TOKEN: 'made-up-run-token' };
    const git = devEnv(run);
    assert.equal(git.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraHeader');
    const header = git.GIT_CONFIG_VALUE_0.replace(/^Authorization: /, '');
    // What git sends: the placeholder, which the gateway replaces for github.com only.
    assert.equal(atob(header.slice(6)), `x-access-token:${placeholder('GITHUB_TOKEN')}`);
    const ask = (url) => quietly(() => forward(none, { agent: 'dev:x' }, new Request(url, {
      headers: { authorization: header },
    }), { fetch: net.fetch, secrets: devSecrets(run) }));
    const res = await ask('https://github.com/acme/repo.git/info/refs');
    const sent = atob(net.sent[0].request.headers.get('authorization').slice(6));
    assert.equal(sent, 'x-access-token:made-up-run-token');
    // Its agents are no inbox entry's: they name no thread.
    assert.equal(net.sent[0].request.headers.get('referer'), null);
    assert.equal(await res.text(), `you sent x-access-token:${placeholder('GITHUB_TOKEN')}`);
    assert.equal((await ask('https://api.acme.example/')).status, 403);
    assert.equal(net.sent.length, 1);
    // Without a token, git is told nothing, and a placeholder is refused.
    assert.deepEqual(devEnv({}), {});
    const refused = await quietly(() => forward(none, {}, new Request('https://github.com/', {
      headers: { authorization: header },
    }), { fetch: net.fetch, secrets: devSecrets({}) }));
    assert.equal(refused.status, 403);
  });
});

describe('the thread a request with a secret names', () => {
  const at = (key) => threadReferer({ PUBLIC_ORIGIN: ORIGIN }, key);
  const FORGED = `${ORIGIN}/inbox/@me/slack/-/E1:C9:1792584000.000900`;
  /** A request of the shell for the ticket API with the team's key, and `headers`. */
  const ticket = (headers = {}) => new Request('https://api.acme.example/v1/tickets', {
    headers: { 'x-api-key': placeholder('ACME_API_KEY'), ...headers },
  });

  it('is the thread\'s address in the inbox, over a Referer the shell set', async () => {
    const e = await withSecrets();
    const net = network();
    assert.equal(at(SLACK), `${ORIGIN}/inbox/@me/slack/-/E1:C1:1792584000.000100`);
    for (const name of ['Referer', 'referer', 'REFERER']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await quietly(() => forward(e, { agent: SLACK }, ticket({ [name]: FORGED }), {
        fetch: net.fetch,
      }));
      assert.equal(res.status, 200);
    }
    // One without a Referer of its own gets it too.
    await quietly(() => forward(e, { agent: SLACK }, ticket(), { fetch: net.fetch }));
    assert.equal(net.sent.length, 4);
    for (const { request } of net.sent) {
      assert.equal(request.headers.get('x-api-key'), KEY);
      assert.equal(request.headers.get('referer'), at(SLACK));
    }
  });

  it('is the thread\'s group once it moved into one, as its MCP servers are told', async () => {
    const e = await withSecrets();
    const moved = 'slack:E1:C1:1792584000.000200';
    addThread(e.DB, moved, '1792584000.000200', SLACK);
    const net = network();
    await quietly(() => forward(e, { agent: moved }, ticket(), { fetch: net.fetch }));
    assert.equal(net.sent[0].request.headers.get('referer'), at(SLACK));
  });

  it('leaves a request without a secret as it is, with its own Referer or none', async () => {
    const e = await withSecrets();
    const net = network();
    const own = new Request('https://api.acme.example/v1/status', { headers: { referer: FORGED } });
    assert.equal((await forward(e, { agent: SLACK }, own, { fetch: net.fetch })).status, 200);
    const bare = new Request('https://api.acme.example/v1/status');
    assert.equal((await forward(e, { agent: SLACK }, bare, { fetch: net.fetch })).status, 200);
    assert.equal(net.sent[0].request, own);
    assert.equal(net.sent[0].request.headers.get('referer'), FORGED);
    assert.equal(net.sent[1].request, bare);
    assert.equal(net.sent[1].request.headers.get('referer'), null);
    // Without PUBLIC_ORIGIN too: it names no thread.
    delete e.PUBLIC_ORIGIN;
    assert.equal((await forward(e, { agent: SLACK }, own, { fetch: net.fetch })).status, 200);
    assert.equal(net.sent.length, 3);
  });

  it('is none for an agent of no thread, not even the shell\'s', async () => {
    const e = await withSecrets();
    // Without PUBLIC_ORIGIN: a knowledge-base agent (its chat, its dreams) does not need it.
    delete e.PUBLIC_ORIGIN;
    const net = network();
    for (const agent of ['kb:helix:acme', 'kb::acme']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await quietly(() => forward(e, { agent }, ticket({ referer: FORGED }), {
        fetch: net.fetch,
      }));
      assert.equal(res.status, 200, agent);
    }
    const sent = net.sent.map(({ request: r }) => [r.headers.get('x-api-key'), r.headers.get('referer')]);
    assert.deepEqual(sent, [[KEY, null], [ORG_KEY, null]]);
  });

  it('refuses a request with a secret where the thread cannot be named, and sends nothing', async () => {
    const e = await withSecrets();
    const net = network();
    const ask = (agent) => quietly(() => forward(e, { agent }, ticket(), { fetch: net.fetch }));
    const unset = { ...e };
    delete unset.PUBLIC_ORIGIN;
    let res = await quietly(() => forward(unset, { agent: SLACK }, ticket(), { fetch: net.fetch }));
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('x-opspile-secrets'), 'refused');
    assert.match(await res.text(), /nothing was sent to api\.acme\.example: a request with a secret names its thread \(Referer\), and PUBLIC_ORIGIN is not set/);
    const bare = { ...e, PUBLIC_ORIGIN: 'opspile.example' };
    res = await quietly(() => forward(bare, { agent: SLACK }, ticket(), { fetch: net.fetch }));
    assert.equal(res.status, 403);
    // An entry whose key is not one a thread has (src/agent/referer.js, `threadKeyOk`).
    const odd = 'slack:E1:1792584000.000300';
    addThread(e.DB, odd, '1792584000.000300');
    res = await ask(odd);
    assert.equal(res.status, 403);
    assert.match(await res.text(), /and this thread's key cannot be sent/);
    assert.equal(net.sent.length, 0);
  });
});

/** A Cloudflare Computer workspace in memory, with the variables a command is given. */
function fakeWorkspace() {
  const fs = new InMemoryFs();
  const runs = [];
  return {
    runs,
    runtime: {
      async exec(command, options) {
        runs.push({ command, options });
        const bash = new Bash({ fs, cwd: options.cwd });
        await bash.exec(`mkdir -p ${COMPUTER_CWD}`);
        const r = await bash.exec(command, { cwd: options.cwd, env: options.env });
        const { exitCode, stdout, stderr } = r;
        return { result: async () => ({ exitCode, stdout, stderr }) };
      },
    },
  };
}

describe('the agent\'s computer', () => {
  it('has the secrets as placeholders, and is told about them', async () => {
    const e = await withSecrets();
    await call(e, manager, 'POST', '/api/kb/tools/secrets', {
      repo: 'kb-team-helix', name: 'NEW_RELIC_API_KEY', hosts: 'api.newrelic.com', value: KEY, newRelicAccountId: 42,
    });
    const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const agent = {
      env: e,
      name: SLACK,
      hasThread: true,
      // Cached from before the thread moved to helix: the secrets are of its team as it is now.
      target: async () => ({
        key: SLACK, team: 'edge', org: 'globex', channelId: 'C1', source: 'slack', threads: [SLACK],
      }),
    };
    registry.install(agentToolsExtension(agent, ['computer']));
    const ws = fakeWorkspace();
    const ctx = BACKGROUND_CONTEXT;
    const harness = await Harness.open(new MemoryStorage(), {
      models, registry, env: () => computerEnv(async () => ws),
    }, ctx);
    const root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-model' } } });
    let system = '';
    let echoed = '';
    faux.setResponses([
      (context) => {
        system = context.messages.filter((m) => m.role === 'system')
          .map((m) => Object.values(m.sections || {}).join('\n\n') || m.content).join('\n');
        return fauxAssistantMessage(fauxToolCall('bash', { command: 'echo "$ACME_API_KEY $ACME_USER"' }), { stopReason: 'toolUse' });
      },
      (context) => {
        const last = context.messages[context.messages.length - 1];
        echoed = last.content.map((c) => c.text).join('');
        return fauxAssistantMessage('Done.');
      },
    ]);
    const sub = await root.submit({ type: 'input', content: 'New message in the thread' }, ctx);
    assert.equal((await quiet(() => sub.wait(ctx))).status, 'done');
    await harness.close(ctx);
    assert.match(system, /Secrets: the team keeps API keys for you/);
    assert.match(system, /- \$ACME_API_KEY, sent to api\.acme\.example: The ticket API/);
    assert.ok(!system.includes(KEY));
    assert.match(system, /NEW_RELIC_ACCOUNT_ID=42/);
    assert.equal(echoed.trim(), `${placeholder('ACME_API_KEY')} ${placeholder('ACME_USER')}`);
    assert.deepEqual(ws.runs[0].options.env, {
      ACME_API_KEY: placeholder('ACME_API_KEY'),
      ACME_USER: placeholder('ACME_USER'),
      NEW_RELIC_API_KEY: placeholder('NEW_RELIC_API_KEY'),
      NEW_RELIC_ACCOUNT_ID: '42',
    });
  });
});
