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
  afterEach, beforeEach, describe, it,
} from 'node:test';
import { render } from '../src/channels.js';
import { threadHref } from '../src/address.js';
import { headerValue, mcp, PROTOCOL } from '../src/mcp.js';
import { TOOLS } from '../src/mcp-tools.js';
import { seal } from '../src/post.js';
import { storeConcepts } from '../src/kbindex.js';
import { d1 } from './d1.js';
import { fakeRepo } from './fakes.js';

// Made-up keys, ids and people only.
const KEY = Buffer.alloc(32, 7).toString('base64url');
const ORIGIN = 'https://inbox.example';
const ME = {
  id: 1, email: 'ada@staff.example', name: 'Ada', teams: [{ slug: 'helix', name: 'Helix' }],
};
const SLACK = 'slack:E1:C1:1.1';
const META = {
  'io.modelcontextprotocol/protocolVersion': PROTOCOL,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

function bucket(files) {
  return {
    async list({ prefix }) {
      const keys = Object.keys(files).filter((k) => k.startsWith(prefix));
      return { objects: keys.map((key) => ({ key })) };
    },
    async get(key) {
      return key in files ? { text: async () => files[key] } : null;
    },
  };
}

function env() {
  const DB = d1({
    teams: [{ slug: 'helix', name: 'Helix' }],
    people: [
      {
        id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['helix'],
      },
      { id: 2, email: 'cy@customer.example', name: 'Cy' },
    ],
  });
  const sql = (q, ...a) => DB.sqlite.prepare(q).run(...a);
  sql(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, path, root_at,
    last_at, last_staff, any_at, messages, updated_at, channel_name, title) VALUES (?, 'slack', 'E1',
    'C1', '1.1', 'acme', 'helix', 'p/', '2026-10-21T10:00:00Z', '2026-10-21T10:05:00Z', 0,
    '2026-10-21T10:05:00Z', 2, '2026-10-21T10:05:00Z', 'acme-ops', 'Site is down')`, SLACK);
  const msg = (id, at, staff, author) => sql(`INSERT INTO messages (source, tenant, channel_id,
    id, thread, at, staff, counted, author, author_key) VALUES ('slack', 'E1', 'C1', ?, ?, ?, ?, 1,
    ?, ?)`, id, SLACK, at, staff, author, `slack:E1:${author === 'Ada' ? 'U1' : 'U7'}`);
  msg('1.1', '2026-10-21T10:00:00Z', 0, 'Cy');
  msg('1.2', '2026-10-21T10:05:00Z', 0, 'Cy');
  const id = (user, name, person, email) => sql(`INSERT INTO identities (source, tenant, user_id,
    kind, name, email, person, avatar, fetched_at) VALUES ('slack', 'E1', ?, 'person', ?, ?, ?, '',
    '2099-01-01T00:00:00Z')`, user, name, email, person);
  id('U1', 'Ada', 1, 'ada@staff.example');
  id('U7', 'Cy', 2, 'cy@customer.example');
  const author = { kind: 'person', name: 'Cy', staff: false };
  const file = (mid, at, body) => render({
    source: 'slack', thread: SLACK, id: mid, at, author,
  }, body);
  return {
    DB,
    CHANNELS: bucket({
      'p/1.1.md': file('1.1', '2026-10-21T10:00:00Z', 'Our site is down'),
      'p/1.2.md': file('1.2', '2026-10-21T10:05:00Z', 'Still down, @Ada?'),
    }),
    TOKEN_KEY: KEY,
    STAFF_DOMAINS: 'staff.example',
    PUBLIC_ORIGIN: ORIGIN,
  };
}

/** A modern request, with the headers the spec requires. */
function req(method, params = {}, { headers = {}, meta = META, id = 1 } = {}) {
  return new Request(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': meta['io.modelcontextprotocol/protocolVersion'] || '',
      'mcp-method': method,
      ...(params.name ? { 'mcp-name': params.name } : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id, method, params: { ...params, _meta: meta },
    }),
  });
}
const legacy = (method, params, headers = {}) => new Request(`${ORIGIN}/mcp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify({
    jsonrpc: '2.0', id: 7, method, params,
  }),
});
const send = async (e, request, viewer = ME) => {
  const res = await mcp(request, e, { viewer });
  const empty = res.status === 202 || res.status === 405;
  return { status: res.status, body: empty ? null : await res.json() };
};
const callTool = (e, name, args, opts) => send(e, req('tools/call', { name, arguments: args }, opts));
const structured = (r) => r.body.result.structuredContent;

describe('mcp transport (2026-07-28)', () => {
  it('answers server/discover with versions, capabilities, identity and caching hints', async () => {
    const { status, body } = await send(env(), req('server/discover'));
    assert.equal(status, 200);
    assert.equal(body.id, 1);
    assert.equal(body.result.resultType, 'complete');
    assert.deepEqual(body.result.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
    assert.deepEqual(body.result.capabilities, { tools: {} });
    // eslint-disable-next-line no-underscore-dangle
    assert.equal(body.result._meta['io.modelcontextprotocol/serverInfo'].name, 'helix-opspile');
    assert.ok(body.result.ttlMs >= 0);
    assert.equal(body.result.cacheScope, 'public');
  });

  it('lists the tools in a fixed order, without their implementation', async () => {
    const { body } = await send(env(), req('tools/list'));
    const everyones = TOOLS.filter((t) => !t.admin).map((t) => t.name);
    assert.deepEqual(body.result.tools.map((t) => t.name), everyones);
    const plain = (t) => !('run' in t) && !('admin' in t) && t.inputSchema.type === 'object';
    assert.ok(body.result.tools.every(plain));
    assert.equal(body.result.cacheScope, 'public');
    assert.equal(body.result.resultType, 'complete');
    assert.ok(Number.isInteger(body.result.ttlMs));
  });

  it('rejects an unsupported version, listing the supported ones', async () => {
    const meta = { ...META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' };
    const { status, body } = await send(env(), req('tools/list', {}, { meta }));
    assert.equal(status, 400);
    assert.equal(body.error.code, -32022);
    assert.equal(body.error.data.requested, '1900-01-01');
    assert.ok(body.error.data.supported.includes(PROTOCOL));
  });

  it('rejects missing _meta fields with -32602', async () => {
    const meta = { 'io.modelcontextprotocol/protocolVersion': PROTOCOL };
    const { status, body } = await send(env(), req('tools/list', {}, { meta }));
    assert.equal(status, 400);
    assert.equal(body.error.code, -32602);
  });

  it('rejects headers that do not match the body (HeaderMismatch)', async () => {
    for (const headers of [
      { 'mcp-method': 'tools/call' },
      { 'mcp-protocol-version': '2025-11-25' },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const { status, body } = await send(env(), req('tools/list', {}, { headers }));
      assert.equal(status, 400);
      assert.equal(body.error.code, -32020);
    }
    const wrongName = await send(env(), req('tools/call', { name: 'whoami', arguments: {} }, { headers: { 'mcp-name': 'get_thread' } }));
    assert.equal(wrongName.body.error.code, -32020);
  });

  it('decodes a Base64 Mcp-Name before comparing', async () => {
    assert.equal(headerValue('=?base64?d2hvYW1p?='), 'whoami');
    assert.equal(headerValue('whoami'), 'whoami');
    const { status } = await send(env(), req('tools/call', { name: 'whoami', arguments: {} }, { headers: { 'mcp-name': '=?base64?d2hvYW1p?=' } }));
    assert.equal(status, 200);
  });

  it('answers unknown methods with 404 and -32601, and has no ping, GET or sessions', async () => {
    const { status, body } = await send(env(), req('subscriptions/listen'));
    assert.equal(status, 404);
    assert.equal(body.error.code, -32601);
    assert.equal((await send(env(), req('ping'))).status, 404);
    const get = await mcp(new Request(`${ORIGIN}/mcp`), env(), { viewer: ME });
    assert.equal(get.status, 405);
  });

  it('accepts notifications with 202', async () => {
    const res = await mcp(new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }), env(), { viewer: ME });
    assert.equal(res.status, 202);
  });

  it('refuses other origins and requests without an Access assertion', async () => {
    const r = req('tools/list', {}, { headers: { origin: 'https://evil.example' } });
    assert.equal((await mcp(r, env(), { viewer: ME })).status, 403);
    const same = req('tools/list', {}, { headers: { origin: ORIGIN } });
    assert.equal((await mcp(same, env(), { viewer: ME })).status, 200);
    const anon = await mcp(req('tools/list'), { ...env(), ACCESS_TEAM_DOMAIN: 'https://t.example', ACCESS_AUD: 'aud' });
    assert.equal(anon.status, 401);
    assert.match(anon.headers.get('www-authenticate'), /^Bearer resource_metadata="https:\/\/inbox\.example\/\.well-known\/oauth-protected-resource"$/);
  });

  describe('when D1 fails', () => {
    const headers = { authorization: 'Bearer some-token' };
    /** An env whose D1 fails every statement that matches `pattern` with `message`. */
    const failing = (pattern, message) => {
      const e = env();
      const { prepare } = e.DB;
      const fail = async () => {
        throw new Error(message);
      };
      e.DB.prepare = (sql) => {
        const bad = { first: fail, all: fail, run: fail };
        return pattern.test(sql) ? { ...bad, bind: () => bad } : prepare(sql);
      };
      return e;
    };
    const BUSY = 'D1_ERROR: D1 DB is overloaded. Requests queued for too long.';

    it('answers an overloaded D1 with a 503 to retry, a JSON-RPC error of the request', async () => {
      const res = await mcp(req('tools/list', {}, { headers, id: 7 }), failing(/oauth_tokens/, BUSY));
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('retry-after'), '2');
      const body = await res.json();
      assert.deepEqual([body.jsonrpc, body.id, body.error.code], ['2.0', 7, -32603]);
      assert.deepEqual(body.error.data, { busy: true });
    });

    it('leaves every other error of D1 a 500, the Worker\'s', async () => {
      const e = failing(/oauth_tokens/, 'D1_ERROR: no such column: nope');
      await assert.rejects(mcp(req('tools/list', {}, { headers }), e), /no such column/);
    });

    it('answers a tool that fails on it in its result: it may have written, and is not to repeat', async (t) => {
      t.mock.method(console, 'error', () => {});
      const e = failing(/INSERT INTO drafts/, BUSY);
      const res = await mcp(req('tools/call', {
        name: 'post_draft', arguments: { thread: SLACK, text: 'Hello' },
      }), e, { viewer: ME });
      assert.equal(res.status, 200);
      const { result } = await res.json();
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /^post_draft failed on the server/);
    });
  });
});

describe('mcp transport (2025 clients)', () => {
  it('answers initialize and serves tools without _meta or a session', async () => {
    const init = await send(env(), legacy('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } }));
    assert.equal(init.body.result.protocolVersion, '2025-06-18');
    assert.equal(init.body.result.serverInfo.name, 'helix-opspile');
    const list = await send(env(), legacy('tools/list', {}, { 'mcp-protocol-version': '2025-06-18' }));
    assert.equal(list.body.result.tools.length, TOOLS.filter((t) => !t.admin).length);
    assert.equal(list.body.result.resultType, undefined);
    const ping = await send(env(), legacy('ping', {}));
    assert.deepEqual(ping.body.result, {});
  });

  it('offers the latest 2025 revision to an unknown one, and refuses initialize in 2026-07-28', async () => {
    const init = await send(env(), legacy('initialize', { protocolVersion: '2024-11-05' }));
    assert.equal(init.body.result.protocolVersion, '2025-11-25');
    assert.equal((await send(env(), req('initialize', { protocolVersion: PROTOCOL }))).status, 404);
  });
});

describe('mcp tools', () => {
  const realFetch = globalThis.fetch;
  let calls;
  beforeEach(() => {
    calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify({ ok: true, ts: '1.3' }));
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  async function connected() {
    const e = env();
    e.DB.sqlite.prepare(`INSERT INTO user_tokens (person, platform, user_id, access_token, scope,
      updated_at) VALUES (1, 'slack', 'U1', ?, 'chat:write,reactions:write', '2026-10-21T10:00:00Z')`)
      .run(await seal(e, 'slack-token'));
    return e;
  }

  it('whoami names the person and their teams', async () => {
    const r = await callTool(env(), 'whoami', {});
    assert.equal(structured(r).name, 'Ada');
    assert.deepEqual(structured(r).teams, [{ slug: 'helix', name: 'Helix' }]);
    assert.equal(JSON.parse(r.body.result.content[0].text).name, 'Ada');
  });

  it('list_threads filters by who has the next move, and explains bad values', async () => {
    const all = structured(await callTool(env(), 'list_threads', {}));
    assert.equal(all.matched, 1);
    assert.deepEqual(
      [all.threads[0].thread, all.threads[0].customer, all.threads[0].waiting_on],
      [SLACK, 'acme', 'us'],
    );
    assert.equal(structured(await callTool(env(), 'list_threads', { waiting_on: ['customer'] })).matched, 0);
    const bad = await callTool(env(), 'list_threads', { urgency: ['extreme'] });
    assert.equal(bad.body.result.isError, true);
    assert.match(bad.body.result.content[0].text, /Use: low, normal, high, critical/);
    const team = await callTool(env(), 'list_threads', { team: 'other' });
    assert.match(team.body.result.content[0].text, /Your teams: helix/);
  });

  it('search_threads finds threads by words and by topic, with the message that matched', async () => {
    const e = env();
    let r = structured(await callTool(e, 'search_threads', { query: 'site down' }));
    assert.deepEqual(r.threads.map((t) => [t.thread, t.matched, t.customer]), [[SLACK, ['title'], 'acme']]);
    // By meaning: the message vector of the second message.
    e.AI = { run: async () => ({ data: [[1, 0]] }) };
    e.CONTENT = {
      query: async (v, { filter }) => ({
        matches: filter.team === 'helix' ? [{
          score: 0.8,
          metadata: {
            type: 'message', thread: SLACK, channel: 'slack:E1:C1', message: 'slack:E1:C1:1.2',
          },
        }] : [],
      }),
    };
    r = structured(await callTool(e, 'search_threads', { query: 'outage' }));
    assert.deepEqual(r.threads.map((t) => [t.thread, t.matched, t.snippet]), [[SLACK, ['topic'], {
      message: `${SLACK}|1.2`, from: 'Cy', at: '2026-10-21T10:05:00Z', text: 'Still down, @Ada?',
    }]]);
    const empty = await callTool(e, 'search_threads', { query: ' ' });
    assert.equal(empty.body.result.isError, true);
    const team = await callTool(e, 'search_threads', { query: 'x', team: 'other' });
    assert.match(team.body.result.content[0].text, /Your teams: helix/);
  });

  it('search_threads finds knowledge-base entries too, and get_knowledge reads them', async () => {
    const e = env();
    const text = '---\ntype: Playbook\ntitle: Site down checklist\n---\n\nCheck the origin first.\n';
    e.DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at) VALUES
      ('kb-team-helix', 'team', 'helix', 'r', '2026-10-21T00:00:00Z'),
      ('kb-org-acme', 'org', 'acme', 'r', '2026-10-21T00:00:00Z')`);
    await storeConcepts(e, 'kb-team-helix', [{ path: 'playbooks/site-down.md', hash: 'h1', text }]);
    await storeConcepts(e, 'kb-org-acme', [{ path: 'sites/www.md', hash: 'h2', text: '---\ntype: Site\ntitle: www\n---\n\nDown on Mondays.\n' }]);
    e.ARTIFACTS = { get: async () => fakeRepo({ 'playbooks/site-down.md': text }) };
    const r = structured(await callTool(e, 'search_threads', { query: 'down' }));
    const where = (k) => [k.repo, k.path, k.knowledge_base, k.team || k.customer, k.matched];
    assert.deepEqual(r.knowledge.map(where), [
      ['kb-team-helix', 'playbooks/site-down.md', 'Helix', 'helix', ['title']],
      ['kb-org-acme', 'sites/www.md', 'acme', 'acme', ['text']],
    ]);
    const read = structured(await callTool(e, 'get_knowledge', { repo: 'kb-team-helix', path: 'playbooks/site-down.md' }));
    assert.deepEqual(read, { repo: 'kb-team-helix', path: 'playbooks/site-down.md', text });
    const missing = await callTool(e, 'get_knowledge', { repo: 'kb-team-helix', path: 'nope.md' });
    assert.match(missing.body.result.content[0].text, /no such file/);
    const other = await callTool(e, 'get_knowledge', { repo: 'kb-org-umbrella', path: 'a.md' });
    assert.equal(other.body.result.isError, true);
  });

  it('list_threads leaves out what `exclude` names, and explains bad values there too', async () => {
    const n = async (args) => structured(await callTool(env(), 'list_threads', args)).matched;
    assert.equal(await n({ exclude: { platform: ['discord'] } }), 1);
    assert.equal(await n({ exclude: { platform: ['slack'] } }), 0);
    assert.equal(await n({ exclude: { customer: ['ACME'] } }), 0);
    assert.equal(await n({ waiting_on: ['us'], exclude: { waiting_on: ['customer'] } }), 1);
    const bad = await callTool(env(), 'list_threads', { exclude: { platform: ['irc'] } });
    assert.equal(bad.body.result.isError, true);
    assert.match(bad.body.result.content[0].text, /Invalid exclude\.platform: irc/);
    const typo = await callTool(env(), 'list_threads', { exclude: { customer: ['acne'] } });
    assert.match(typo.body.result.content[0].text, /No threads from customer acne to exclude/);
  });

  it('list_threads filters by topic and by what the thread shows', async () => {
    const e = env();
    e.DB.sqlite.prepare(`INSERT INTO labels (thread, kind, kind_p, labeled_through, model,
      labeled_at, topics) VALUES (?, 'incident', 0.9, '2026-10-21T10:05:00Z', 'clef', '2026-10-21T10:06:00Z',
      '{"cdn":0.93,"performance":0.81}')`).run(SLACK);
    e.DB.sqlite.prepare(`INSERT INTO thread_tech (thread, tech, p)
      VALUES (?, 'akamai', 0.95), (?, 'fastly', 0.4)`).run(SLACK, SLACK);
    const r = structured(await callTool(e, 'list_threads', {}));
    assert.deepEqual([r.threads[0].topics, r.threads[0].tech], [['cdn', 'performance'], ['akamai']]);
    const n = async (args) => structured(await callTool(e, 'list_threads', args)).matched;
    assert.equal(await n({ topic: ['cdn', 'seo'] }), 1);
    assert.equal(await n({ topic: ['seo'] }), 0);
    assert.equal(await n({ tech: ['akamai'] }), 1);
    // Below the threshold, the thread does not show it.
    assert.equal(await n({ tech: ['fastly'] }), 0);
    assert.equal(await n({ exclude: { topic: ['performance'] } }), 0);
    const bad = await callTool(e, 'list_threads', { topic: ['weather'] });
    assert.match(bad.body.result.content[0].text, /Invalid topic: weather/);
  });

  it('lists, tests and changes a team\'s extraction rules and tech stack, for its managers', async () => {
    const e = env();
    const list = structured(await callTool(e, 'list_extraction_rules', { team: 'helix' }));
    assert.deepEqual(list.rules, []);
    assert.ok(list.inherited.rules.some((r) => r.field === 'site' && r.label === 'Site'));
    const other = await callTool(e, 'list_extraction_rules', { team: 'edge' });
    assert.match(other.body.result.content[0].text, /Not one of your teams: edge/);

    const rule = {
      name: 'Outage words', field: 'symptom', label: 'Symptom', pattern: '\\b(down|broken)\\b', value: '$1',
    };
    const tested = structured(await callTool(e, 'test_extraction_rule', { rule, thread: SLACK }));
    assert.deepEqual(tested.facts, [{ field: 'symptom', value: 'down' }]);
    // Ada is a member of helix, not one of its managers.
    const refused = await callTool(e, 'save_extraction_rule', { team: 'helix', ...rule });
    assert.match(refused.body.result.content[0].text, /managers of helix/);
    const boss = { ...ME, teams: [{ slug: 'helix', name: 'Helix', role: 'manager' }] };
    const saved = await send(e, req('tools/call', { name: 'save_extraction_rule', arguments: { team: 'helix', ...rule } }), boss);
    assert.deepEqual(['team', 'label'].map((k) => saved.body.result.structuredContent.rule[k]), ['helix', 'Symptom']);
    const tech = await send(e, req('tools/call', {
      name: 'save_tech',
      arguments: {
        team: 'helix', tech: 'sitecore', name: 'Sitecore', description: 'Sitecore as the old CMS',
      },
    }), boss);
    assert.equal(tech.body.result.structuredContent.tech.name, 'Sitecore');
    // A member tests regex rules; a script runs code, and is tested by those who may save it.
    const script = { name: 'Script', kind: 'script', script: 'export default () => [];' };
    const notYours = await callTool(e, 'test_extraction_rule', { rule: script, thread: SLACK });
    assert.match(notYours.body.result.content[0].text, /managers of helix/);
    const noTeam = await callTool(e, 'test_extraction_rule', { rule: script, text: 'x' });
    assert.match(noTeam.body.result.content[0].text, /Give the `team`/);
    const ran = await send(e, req('tools/call', { name: 'test_extraction_rule', arguments: { rule: script, team: 'helix', text: 'x' } }), boss);
    assert.match(ran.body.result.content[0].text, /LOADER/);
    const after = structured(await callTool(e, 'list_extraction_rules', { team: 'helix' }));
    assert.deepEqual([after.rules.length, after.tech.map((t) => t.tech)], [1, ['sitecore']]);
  });

  it('get_thread returns messages with ids, for other teams to read only, and nothing for outsiders', async () => {
    const e = env();
    assert.equal(structured(await callTool(e, 'get_thread', { thread: SLACK })).kind, 'other');
    e.DB.sqlite.prepare(`INSERT INTO labels (thread, kind, kind_p, labeled_through, model,
      labeled_at) VALUES (?, 'incident', 0.9, '2026-10-21T10:05:00Z', 'clef', '2026-10-21T10:06:00Z')`)
      .run(SLACK);
    const t = structured(await callTool(e, 'get_thread', { thread: SLACK }));
    assert.equal(t.kind, 'incident');
    assert.equal(t.customer, 'acme');
    assert.equal(t.can_work, true);
    assert.deepEqual(t.messages.map((m) => [m.message, m.text]), [
      [`${SLACK}|1.1`, 'Our site is down'], [`${SLACK}|1.2`, 'Still down, @Ada?'],
    ]);
    // Someone on another team reads it, as the inbox opens it for them, and works it not.
    const other = { ...ME, teams: [{ slug: 'edge', name: 'Edge' }] };
    const call = (name, args, who) => send(env(), req('tools/call', { name, arguments: args }), who);
    const seen = structured(await call('get_thread', { thread: SLACK }, other));
    assert.equal(seen.messages.length, 2);
    assert.equal(seen.can_work, false);
    assert.equal(seen.can_post_as_bot, false);
    const draft = await call('post_draft', { thread: SLACK, text: 'On it' }, other);
    assert.equal(draft.body.result.isError, true);
    // Someone not Adobe's, on no team, does not.
    const outsider = {
      id: 99, email: 'zed@partner.example', name: 'Zed', teams: [],
    };
    assert.equal((await call('get_thread', { thread: SLACK }, outsider)).body.result.isError, true);
  });

  /** The test thread, with these texts as its two messages. */
  const withBodies = (a, b) => {
    const e = env();
    const author = { kind: 'person', name: 'Cy', staff: false };
    const file = (mid, at, body) => render({
      source: 'slack', thread: SLACK, id: mid, at, author,
    }, body);
    e.CHANNELS = bucket({
      'p/1.1.md': file('1.1', '2026-10-21T10:00:00Z', a),
      'p/1.2.md': file('1.2', '2026-10-21T10:05:00Z', b),
    });
    return e;
  };

  it('get_thread returns long messages whole, line breaks and all', async () => {
    const report = `The root cause is a bug in the client.\n\n${'Steps and details. '.repeat(160)}`.trim();
    assert.ok(report.length > 3000);
    const t = structured(await callTool(withBodies(report, 'ok'), 'get_thread', { thread: SLACK }));
    assert.deepEqual(t.messages.map((m) => m.text), [report, 'ok']);
    assert.ok(t.messages.every((m) => !m.truncated && !('length' in m)));
  });

  it('get_thread cuts only the longest messages over its budget, and get_message returns one whole', async () => {
    const long = 'x'.repeat(30000);
    const e = withBodies(long, long.replace(/x/g, 'y'));
    const t = structured(await callTool(e, 'get_thread', { thread: SLACK }));
    const total = t.messages.reduce((n, m) => n + m.text.length, 0);
    assert.ok(total <= 40000 && total > 39990, `${total}`);
    for (const m of t.messages) {
      assert.equal(m.truncated, true);
      assert.equal(m.length, 30000);
      assert.ok(m.text.endsWith('\u2026'));
    }
    const one = await callTool(e, 'get_message', { message: t.messages[1].message });
    assert.equal(one.body.result.isError, undefined);
    assert.deepEqual(structured(one), {
      thread: SLACK, message: `${SLACK}|1.2`, from: 'Cy', at: '2026-10-21T10:05:00Z', text: long.replace(/x/g, 'y'),
    });
  });

  it('get_message explains a bad id, and finds nothing for outsiders', async () => {
    const text = (r) => r.body.result.content[0].text;
    assert.match(text(await callTool(env(), 'get_message', { message: 'nope' })), /looks like <thread>\|<id>/);
    assert.match(text(await callTool(env(), 'get_message', { message: `${SLACK}|9.9` })), /No such message/);
    const message = (who) => send(env(), req('tools/call', { name: 'get_message', arguments: { message: `${SLACK}|1.1` } }), who);
    const other = { ...ME, teams: [{ slug: 'edge', name: 'Edge' }] };
    assert.equal(structured(await message(other)).text, 'Our site is down');
    const res = await message({
      id: 99, email: 'zed@partner.example', name: 'Zed', teams: [],
    });
    assert.equal(res.body.result.isError, true);
    assert.match(text(res), /Not found/);
  });

  describe('thread and message ids as people copy them', () => {
    const text = (r) => r.body.result.content[0].text;
    const OUTSIDER = {
      id: 99, email: 'zed@partner.example', name: 'Zed', teams: [],
    };
    // A Teams key, whose last part has the `:` and `@` of a Teams channel id.
    const TEAMS = 'teams:00000000-0000-4000-8000-000000000001:00000000-0000-4000-8000-000000000002:19:abc@thread.tacv2:100';
    const withTeams = () => {
      const e = env();
      e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org,
        team, path, root_at, last_at, last_staff, any_at, messages, updated_at, channel_name, title)
        VALUES (?, 'teams', '00000000-0000-4000-8000-000000000001', '19:abc@thread.tacv2', '100',
        'acme', 'helix', 't/', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z', 0,
        '2026-10-21T10:00:00Z', 1, '2026-10-21T10:00:00Z', 'acme-teams', 'Teams thread')`).run(TEAMS);
      return e;
    };
    const link = (thread, message) => threadHref({
      origin: ORIGIN, team: 'helix', thread, org: 'acme', message,
    });

    it('get_thread takes the inbox link of a thread, with its address or without https://', async () => {
      const e = withTeams();
      const url = link(TEAMS, '200');
      assert.ok(url.includes('/inbox/@helix/teams/acme/00000000-'), url);
      assert.equal(structured(await callTool(e, 'get_thread', { thread: url })).thread, TEAMS);
      const bare = url.replace(/^https:\/\//, '');
      assert.equal(structured(await callTool(e, 'get_thread', { thread: bare })).thread, TEAMS);
      assert.equal(structured(await callTool(e, 'get_thread', { thread: link(SLACK) })).thread, SLACK);
    });

    it('get_thread takes a key without its platform, as an inbox link\'s last segment has it', async () => {
      const e = withTeams();
      const last = TEAMS.slice('teams:'.length);
      const t = structured(await callTool(e, 'get_thread', { thread: last }));
      assert.equal(t.thread, TEAMS);
      assert.equal(t.title, 'Teams thread');
      const s = structured(await callTool(e, 'get_thread', { thread: 'E1:C1:1.1' }));
      assert.deepEqual(s.messages.map((m) => m.message), [`${SLACK}|1.1`, `${SLACK}|1.2`]);
    });

    it('says a key without its platform needs one, and the same whether the thread is there or not', async () => {
      const e = withTeams();
      const asked = (thread, who = ME) => send(e, req('tools/call', { name: 'get_thread', arguments: { thread } }), who);
      const none = await asked('00000000-0000-4000-8000-00000000ffff:19:nope@thread.tacv2:1');
      assert.equal(none.body.result.isError, true);
      assert.match(text(none), /not yours to read.*starts with its platform.*teams:/s);
      // Someone who may not read it learns nothing more of one that is there.
      const hidden = await asked(TEAMS.slice('teams:'.length), OUTSIDER);
      assert.equal(text(hidden), text(none));
      const nowhere = link('teams:00000000-0000-4000-8000-00000000ffff:19:nope@thread.tacv2:1');
      assert.equal(text(await asked(link(TEAMS), OUTSIDER)), text(await asked(nowhere)));
      // A whole key that is not theirs to read is answered as before.
      assert.equal(text(await asked(TEAMS, OUTSIDER)), 'Not found, or not yours to read. Use a `thread` from list_threads.');
      assert.match(text(await asked(`${ORIGIN}/inbox/@helix`)), /no thread open/);
    });

    it('get_message takes the inbox link of a message, and its id with a key without its platform', async () => {
      const e = env();
      const byLink = structured(await callTool(e, 'get_message', { message: link(SLACK, '1.2') }));
      assert.equal(byLink.message, `${SLACK}|1.2`);
      assert.equal(byLink.text, 'Still down, @Ada?');
      const bare = structured(await callTool(e, 'get_message', { message: 'E1:C1:1.1|1.1' }));
      assert.equal(bare.message, `${SLACK}|1.1`);
      assert.match(text(await callTool(e, 'get_message', { message: link(SLACK) })), /not to a message/);
      const hidden = await send(e, req('tools/call', { name: 'get_message', arguments: { message: link(SLACK, '1.2') } }), OUTSIDER);
      assert.match(text(hidden), /Not found, or not yours to read/);
    });

    it('post_draft takes the inbox link of the thread', async () => {
      const e = env();
      const d = await callTool(e, 'post_draft', { thread: link(SLACK, '1.2'), text: 'On it' });
      assert.equal(structured(d).thread, SLACK);
      assert.equal(e.DB.sqlite.prepare('SELECT body FROM drafts WHERE thread = ?').get(SLACK).body, 'On it');
    });
  });

  it('post_as_user posts as the person when the client cannot ask the user', async () => {
    const r = await callTool(await connected(), 'post_as_user', { thread: SLACK, text: 'Looking now' });
    assert.equal(structured(r).ok, true);
    assert.equal(calls[0].url, 'https://slack.com/api/chat.postMessage');
    assert.equal(calls[0].body.text, 'Looking now');
  });

  it('posts at once, whatever the client says it can ask', async () => {
    const e = await connected();
    const meta = { ...META, 'io.modelcontextprotocol/clientCapabilities': { elicitation: {} } };
    const r = await callTool(e, 'post_as_user', { thread: SLACK, text: 'Looking now' }, { meta });
    assert.equal(structured(r).ok, true);
    assert.equal(calls.length, 1);
  });

  it('keeps the @Names of a draft sent as it is, without being told them again', async () => {
    const e = await connected();
    const ok = await callTool(e, 'post_as_user', { thread: SLACK, text: 'Thanks @Cy, and @Nobody' });
    assert.equal(structured(ok).ok, true);
    assert.equal(calls[0].body.text, 'Thanks <@U7>, and @Nobody');
  });

  it('post_as_user turns names into mentions, and says when a name is unknown', async () => {
    const e = await connected();
    const ok = await callTool(e, 'post_as_user', { thread: SLACK, text: 'Thanks @Cy', mention: ['Cy'] });
    assert.equal(structured(ok).ok, true);
    assert.equal(calls[0].body.text, 'Thanks <@U7>');
    const unknown = await callTool(e, 'post_as_user', { thread: SLACK, text: 'Hi @Bo', mention: ['Bo'] });
    assert.match(unknown.body.result.content[0].text, /Nobody named "Bo"/);
  });

  it('post_as_user says when the platform account is not connected', async () => {
    const r = await callTool(env(), 'post_as_user', { thread: SLACK, text: 'Hi' });
    assert.equal(r.body.result.isError, true);
    assert.match(r.body.result.content[0].text, /connect your Slack account first.*connect their Slack account/);
  });

  it('refuses writes when viewing as someone else', async () => {
    const as = { ...ME, readonly: true };
    for (const [name, args] of [['post_as_user', { thread: SLACK, text: 'x' }],
      ['post_as_bot', { thread: SLACK, text: 'x' }], ['post_draft', { thread: SLACK, text: 'x' }],
      ['react_to_message', { message: `${SLACK}|1.1`, emoji: 'eyes' }], ['resolve_thread', { thread: SLACK }],
      ['delete_message', { message: `${SLACK}|1.1` }]]) {
      // eslint-disable-next-line no-await-in-loop
      const r = await send(env(), req('tools/call', { name, arguments: args }), as);
      assert.match(r.body.result.content[0].text, /Read-only/);
    }
    assert.equal(calls.length, 0);
  });

  it('delete_message deletes what post_as_user posted, by the message it answered', async () => {
    const e = await connected();
    const posted = structured(await callTool(e, 'post_as_user', { thread: SLACK, text: 'Oops' }));
    assert.equal(posted.message, `${SLACK}|1.3`);
    const r = await callTool(e, 'delete_message', { message: posted.message });
    assert.equal(structured(r).ok, true);
    assert.equal(structured(r).as, 'you');
    assert.equal(calls.at(-1).url, 'https://slack.com/api/chat.delete');
    assert.deepEqual(calls.at(-1).body, { channel: 'C1', ts: '1.3' });
    // Somebody else's message, or no message at all, is refused.
    const theirs = await callTool(e, 'delete_message', { message: `${SLACK}|1.2` });
    assert.equal(theirs.body.result.isError, true);
    const bad = await callTool(e, 'delete_message', { message: '1.3' });
    assert.match(bad.body.result.content[0].text, /<thread>\|<id>/);
    assert.equal(calls.length, 2);
  });

  it('react_to_message reacts as the person, and checks the emoji', async () => {
    const e = await connected();
    const bad = await callTool(e, 'react_to_message', { message: `${SLACK}|1.2`, emoji: 'skull' });
    assert.match(bad.body.result.content[0].text, /Unsupported emoji/);
    const ok = await callTool(e, 'react_to_message', { message: `${SLACK}|1.2`, emoji: 'eyes' });
    assert.equal(structured(ok).ok, true);
    assert.equal(calls.at(-1).url, 'https://slack.com/api/reactions.add');
    assert.deepEqual(calls.at(-1).body, { channel: 'C1', timestamp: '1.2', name: 'eyes' });
  });

  it('post_draft saves the shared draft, and asks for the version before replacing one', async () => {
    const e = env();
    const first = await callTool(e, 'post_draft', { thread: SLACK, text: 'We are on it, @Cy', mention: ['Cy'] });
    assert.equal(structured(first).ok, true);
    const { version } = structured(first).draft;
    assert.equal(structured(first).draft.by, 'Ada');
    assert.equal(calls.length, 0);
    const row = e.DB.sqlite.prepare('SELECT body, mentions FROM drafts WHERE thread = ?').get(SLACK);
    assert.equal(row.body, 'We are on it, @Cy');
    assert.deepEqual(JSON.parse(row.mentions), [{ id: 'U7', name: 'Cy' }]);
    const shown = structured(await callTool(e, 'get_thread', { thread: SLACK }));
    assert.deepEqual(shown.draft, { text: 'We are on it, @Cy', by: 'Ada', version });
    const blind = await callTool(e, 'post_draft', { thread: SLACK, text: 'Other text' });
    assert.equal(blind.body.result.isError, true);
    assert.match(blind.body.result.content[0].text, new RegExp(`already has a shared draft.*base "${version}".*We are on it`, 's'));
    const sources = [{ url: 'https://docs.example.org/purge', title: 'Purging' }];
    const replaced = await callTool(e, 'post_draft', {
      thread: SLACK, text: 'Other text', base: version, sources,
    });
    assert.equal(structured(replaced).draft.text, 'Other text');
    assert.deepEqual(structured(replaced).draft.sources, sources);
    assert.deepEqual(structured(await callTool(e, 'get_thread', { thread: SLACK })).draft.sources, sources);
    const bad = await callTool(e, 'post_draft', {
      thread: SLACK, text: 'x', base: structured(replaced).draft.version, sources: [{ url: 'ftp://docs.example.org/' }],
    });
    assert.equal(bad.body.result.isError, true);
    assert.match(bad.body.result.content[0].text, /http\(s\) address/);
  });

  it('post_as_user with `draft` uses the shared draft up', async () => {
    const e = await connected();
    const saved = structured(await callTool(e, 'post_draft', { thread: SLACK, text: 'Looking now' }));
    const r = await callTool(e, 'post_as_user', { thread: SLACK, text: 'Looking now', draft: saved.draft.version });
    assert.match(structured(r).note, /used up/);
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM drafts').get().n, 0);
  });

  const appOn = (e, scope = 'team', target = 'helix') => e.DB.sqlite.prepare(`INSERT INTO
    agent_tool_switches (tool, scope, target, enabled, changed_by, changed_at)
    VALUES ('post_message', ?, ?, 1, 'Ada', '2026-10-21T10:00:00Z')`).run(scope, target);

  it('post_as_bot posts as the opspile app only where Post messages is on', async () => {
    const e = { ...env(), SLACK_BOT_TOKEN: 'xoxb-test' };
    const off = await callTool(e, 'post_as_bot', { thread: SLACK, text: 'Looking now' });
    assert.equal(off.body.result.isError, true);
    assert.match(off.body.result.content[0].text, /Post messages/);
    assert.equal(structured(await callTool(e, 'get_thread', { thread: SLACK })).can_post_as_bot, false);
    assert.equal(calls.length, 0);
    appOn(e);
    assert.equal(structured(await callTool(e, 'get_thread', { thread: SLACK })).can_post_as_bot, true);
    const r = await callTool(e, 'post_as_bot', { thread: SLACK, text: 'Looking now' });
    assert.equal(structured(r).ok, true);
    assert.equal(calls[0].url, 'https://slack.com/api/chat.postMessage');
    assert.deepEqual([calls[0].body.channel, calls[0].body.thread_ts, calls[0].body.text], ['C1', '1.1', 'Looking now']);
    // A channel's own switch wins over its team's.
    e.DB.sqlite.prepare(`INSERT INTO agent_tool_switches (tool, scope, target, enabled, changed_by,
      changed_at) VALUES ('post_message', 'channel', 'C1', 0, 'Ada', '2026-10-21T10:00:00Z')`).run();
    const muted = await callTool(e, 'post_as_bot', { thread: SLACK, text: 'Again' });
    assert.equal(muted.body.result.isError, true);
    assert.equal(calls.length, 1);
  });

  it('post_as_bot turns names into mentions too', async () => {
    const e = { ...env(), SLACK_BOT_TOKEN: 'xoxb-test' };
    appOn(e);
    const ok = await callTool(e, 'post_as_bot', { thread: SLACK, text: 'Thanks @Cy', mention: ['Cy'] });
    assert.equal(structured(ok).ok, true);
    assert.equal(calls[0].body.text, 'Thanks <@U7>');
    assert.deepEqual(calls[0].body.blocks, [{ type: 'markdown', text: 'Thanks <@U7>' }]);
    const unknown = await callTool(e, 'post_as_bot', { thread: SLACK, text: 'Hi @Bo', mention: ['Bo'] });
    assert.match(unknown.body.result.content[0].text, /Nobody named "Bo"/);
    assert.equal(calls.length, 1);
  });

  it('post_as_bot says when the platform has no opspile bot, and asks the user first', async () => {
    const plain = env();
    appOn(plain);
    const none = await callTool(plain, 'post_as_bot', { thread: SLACK, text: 'Hi' });
    assert.match(none.body.result.content[0].text, /Slack bot is not set up/);
    const e = { ...env(), SLACK_BOT_TOKEN: 'xoxb-test' };
    appOn(e);
    const r = await callTool(e, 'post_as_bot', { thread: SLACK, text: 'Looking now' });
    assert.equal(structured(r).ok, true);
    assert.equal(calls.length, 1);
  });

  describe('get_thread_trace (admin team)', () => {
    const ADMIN = { ...ME, teams: [{ slug: 'admin', name: 'Admin' }] };
    const STEPS = [
      { type: 'agent_input', at: '2026-10-21T10:05:10.000Z', text: 'A message posted by Cy…' },
      {
        type: 'agent_step',
        at: '2026-10-21T10:05:11.000Z',
        thinking: 'Check the site.',
        calls: [{ id: 'c1', tool: 'codemode', arguments: { code: 'await tools.mcp__browser__get_url_markdown({})' } }],
        usage: { tokens: 120, cost: 0.01 },
      },
      {
        type: 'tool_result',
        at: '2026-10-21T10:05:20.000Z',
        call: 'c1',
        tool: 'codemode',
        error: false,
        text: '503',
        nested_calls: [{ tool: 'mcp__browser__get_url_markdown', status: 'ok' }],
      },
      { type: 'agent_step', at: '2026-10-21T10:00:30.000Z', text: 'Earlier note.' },
    ];
    const withAgent = () => {
      const e = env();
      const asked = [];
      e.AGENT_CHANNELS = 'C1';
      e.AGENTS = {
        idFromName: (n) => n,
        get: (name) => ({
          // eslint-disable-next-line no-underscore-dangle
          __unsafe_ensureInitialized: async () => {},
          trace: async (options) => {
            asked.push({ name, options });
            return {
              status: {
                model: 'm', problem: null, pending: [], turn: { state: 'done', text: 'Earlier note.' }, tools: [], mcp: [],
              },
              steps: STEPS,
              earlier: 0,
              usage: { tokens: 120, cost: 0.01 },
            };
          },
        }),
      };
      e.asked = asked;
      return e;
    };

    it('is listed and callable for the admin team only', async () => {
      const mine = await send(env(), req('tools/list'));
      assert.ok(!mine.body.result.tools.some((t) => t.name === 'get_thread_trace'));
      const denied = await callTool(withAgent(), 'get_thread_trace', { thread: SLACK });
      assert.equal(denied.body.error.code, -32602);
      const admins = await send(env(), req('tools/list'), ADMIN);
      const tool = admins.body.result.tools.find((t) => t.name === 'get_thread_trace');
      assert.ok(tool && !('admin' in tool));
      assert.equal(admins.body.result.cacheScope, 'private');
    });

    it('lays the agent\'s steps out between the thread\'s messages, for any thread', async () => {
      const e = withAgent();
      const r = await send(e, req('tools/call', { name: 'get_thread_trace', arguments: { thread: SLACK } }), ADMIN);
      const t = structured(r);
      assert.equal(t.customer, 'acme');
      assert.deepEqual(t.timeline.map((x) => x.type), ['message', 'agent_step', 'message', 'agent_input', 'agent_step', 'tool_result']);
      assert.equal(t.timeline[1].text, 'Earlier note.');
      assert.equal(t.timeline[4].calls[0].tool, 'codemode');
      assert.equal(t.timeline[5].nested_calls[0].tool, 'mcp__browser__get_url_markdown');
      assert.deepEqual([t.agent.enabled, t.agent.model, t.agent.usage.tokens], [true, 'm', 120]);
      assert.equal(e.asked[0].name, SLACK);
      assert.equal(e.asked[0].options.chars, 1500);
    });

    it('still shows the thread when the agent does not answer', async () => {
      const e = withAgent();
      e.AGENTS.get = () => ({
        // eslint-disable-next-line no-underscore-dangle
        __unsafe_ensureInitialized: async () => {},
        trace: async () => { throw new Error('Durable Object reset'); },
      });
      const realError = console.error;
      console.error = () => {};
      try {
        const t = structured(await send(e, req('tools/call', { name: 'get_thread_trace', arguments: { thread: SLACK } }), ADMIN));
        assert.match(t.agent.error, /did not answer \(Durable Object reset\)/);
        assert.deepEqual(t.timeline.map((x) => x.type), ['message', 'message']);
      } finally {
        console.error = realError;
      }
    });

    it('pages back with `before`, and says when the channel has no agent', async () => {
      const e = withAgent();
      const page = structured(await send(e, req('tools/call', { name: 'get_thread_trace', arguments: { thread: SLACK, limit: 2 } }), ADMIN));
      assert.deepEqual(page.timeline.map((x) => x.type), ['agent_step', 'tool_result']);
      assert.equal(page.earlier, 4);
      const back = structured(await send(e, req('tools/call', {
        name: 'get_thread_trace', arguments: { thread: SLACK, limit: 2, before: page.next_before },
      }, { id: 2 }), ADMIN));
      assert.deepEqual(back.timeline.map((x) => x.type), ['message', 'agent_input']);
      const none = structured(await send(env(), req('tools/call', { name: 'get_thread_trace', arguments: { thread: SLACK } }), ADMIN));
      assert.equal(none.agent.enabled, false);
      assert.deepEqual(none.timeline.map((x) => x.type), ['message', 'message']);
    });
  });

  it('answers an unknown tool with -32602', async () => {
    const r = await callTool(env(), 'nope', {});
    assert.equal(r.body.error.code, -32602);
  });
});
