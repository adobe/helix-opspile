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
import {
  createRegistry, defineExtension, defineTool, Harness, MemoryStorage,
} from '@earendil-works/pi-durable';
import { piTracing } from 'agents/observability/pi';
import { Type } from 'typebox';
import {
  insertRows, memoryEnabled, provisionTeam, queryAs, TABLES, teamPassword, teamStatements, teamUser,
  WRITER,
} from '../src/agent/memorydb.js';
import {
  backfillEntries, entryRow, MemoryLog, spanRows,
} from '../src/agent/memorylog.js';
import { memoryTools } from '../src/agent/memory.js';
import { isAgentTool, memoryScope, toolsFor } from '../src/agent/agenttools.js';
import { d1 } from './d1.js';
import {
  armOf, hasMemory, MEMORY,
} from '../src/experiments.js';
import { quiet } from './fakes.js';
import { api } from '../src/api.js';

const ENV = {
  MEMORY_CLICKHOUSE_URL: 'https://memory.example:8443',
  MEMORY_CLICKHOUSE_PASSWORD: 'writer-secret',
  MEMORY_CLICKHOUSE_TEAM_KEY: 'team-key',
};
const META = {
  agent: 'slack|T1|C1|1.0', team: 'edge', teams: ['edge'], org: 'acme', thread: 'slack|T1|C1|1.0', channel: 'C1', source: 'slack',
};

/** A fetch that keeps what it was asked and answers `answer(request)`. */
function fakeFetch(answer = () => new Response('')) {
  const calls = [];
  const f = async (url, init) => {
    const call = {
      url: new URL(url), headers: new Headers(init.headers), body: init.body,
    };
    calls.push(call);
    return answer(call);
  };
  f.calls = calls;
  return f;
}
const rowsOf = (call) => call.body.trim().split('\n').map((l) => JSON.parse(l));

describe('agent memory', () => {
  it('is on only with its URL, the writer password and the team key', () => {
    assert.equal(memoryEnabled(ENV), true);
    for (const k of Object.keys(ENV)) {
      assert.equal(memoryEnabled({ ...ENV, [k]: '' }), false, k);
    }
    assert.equal(isAgentTool('memory'), false, 'no switch: the experiment decides');
  });

  it('names a team user per team, with a password only the team key gives', async () => {
    assert.equal(teamUser('edge'), 'opspile_team_edge');
    assert.equal(teamUser('wf-frame'), 'opspile_team_wf_frame');
    assert.throws(() => teamUser("edge'; DROP"), /not a team slug/);
    assert.throws(() => teamUser(''), /not a team slug/);
    const a = await teamPassword('k', 'edge');
    assert.equal(a, await teamPassword('k', 'edge'));
    assert.notEqual(a, await teamPassword('k', 'helix'));
    assert.notEqual(a, await teamPassword('other', 'edge'));
    assert.match(a, /^[0-9a-f]{64}Aa!$/);
    assert.equal(teamUser({ team: 'wf-frame', org: 'acme-corp' }), 'opspile_team_wf_frame.acme-corp');
    assert.equal(teamUser({ team: 'edge' }), 'opspile_team_edge');
    assert.throws(() => teamUser({ team: 'edge', org: "a' OR 1" }), /not a customer slug/);
    assert.throws(() => teamUser({ team: 'edge', org: '_unassigned' }), /not a customer slug/);
    assert.notEqual(await teamPassword('k', { team: 'edge', org: 'acme' }), a);
  });

  it('writes as the writer, and says why ClickHouse refused', async () => {
    const f = fakeFetch();
    await insertRows(ENV, 'entries', [{ a: 1 }, { a: 2 }], { fetch: f });
    const [call] = f.calls;
    assert.equal(call.url.searchParams.get('query'), 'INSERT INTO opspile.entries FORMAT JSONEachRow');
    assert.equal(call.url.searchParams.get('async_insert'), '1');
    assert.equal(call.url.searchParams.get('wait_for_async_insert'), '1');
    assert.equal(call.headers.get('x-clickhouse-user'), WRITER);
    assert.equal(call.headers.get('x-clickhouse-key'), 'writer-secret');
    assert.deepEqual(rowsOf(call), [{ a: 1 }, { a: 2 }]);
    const refused = fakeFetch(() => new Response('Code: 60. DB::Exception: Table x secret text (UNKNOWN_TABLE)', { status: 404 }));
    await assert.rejects(insertRows(ENV, 'entries', [{}], { fetch: refused }), (e) => e.message === 'ClickHouse 404 code 60 UNKNOWN_TABLE');
  });

  it('queries as the team user, and cuts a long answer', async () => {
    const f = fakeFetch(() => new Response(`n\n${'x'.repeat(70_000)}`));
    const res = await queryAs(ENV, 'edge', 'SELECT 1', { fetch: f });
    const [call] = f.calls;
    assert.equal(call.headers.get('x-clickhouse-user'), 'opspile_team_edge');
    assert.equal(call.headers.get('x-clickhouse-key'), await teamPassword('team-key', 'edge'));
    assert.equal(call.url.searchParams.get('database'), 'opspile');
    assert.equal(call.body, 'SELECT 1');
    assert.equal(res.ok, true);
    assert.equal(res.truncated, true);
    assert.equal(res.text.length, 64 * 1024);
    const denied = await queryAs(ENV, 'edge', 'SELECT * FROM system.users', {
      fetch: fakeFetch(() => new Response('Code: 497. DB::Exception: Not enough privileges. (ACCESS_DENIED)', { status: 403 })),
    });
    assert.deepEqual(denied, { ok: false, text: 'Code: 497. DB::Exception: Not enough privileges. (ACCESS_DENIED)' });
  });

  it('makes a row of each kind of entry, images left out', () => {
    const at = Date.parse('2026-12-07T10:00:00Z');
    const user = entryRow({
      id: 3,
      conversationId: 1,
      kind: 'pi.user',
      model: [{ role: 'user', content: [{ type: 'text', text: 'Purge is slow' }, { type: 'image', mimeType: 'image/png', data: 'A'.repeat(400) }], timestamp: at }],
    }, META);
    assert.deepEqual(
      [user.agent, user.conversation_id, user.entry_id, user.at, user.kind, user.role],
      [META.agent, 1, 3, '2026-12-07T10:00:00.000Z', 'pi.user', 'user'],
    );
    assert.equal(user.text, 'Purge is slow\n\n[image]');
    assert.ok(!user.raw.includes('AAAA') && user.raw.includes('"bytes":300'));
    assert.deepEqual(
      [user.team, user.teams, user.org, user.thread, user.channel, user.source],
      ['edge', ['edge'], 'acme', META.thread, 'C1', 'slack'],
    );

    const answer = entryRow({
      id: 4,
      conversationId: 1,
      kind: 'pi.assistant',
      model: [{
        role: 'assistant',
        model: 'claude',
        stopReason: 'toolUse',
        timestamp: at,
        usage: {
          input: 10, output: 5, cacheRead: 100, cacheWrite: 7, cost: { total: 0.25 },
        },
        content: [{ type: 'thinking', thinking: 'Look it up.' }, { type: 'text', text: 'Checking.' },
          {
            type: 'toolCall', id: 'c1', name: 'search_threads', arguments: { query: 'purge' },
          }],
      }],
    }, META);
    assert.equal(answer.text, 'Checking.');
    assert.equal(answer.thinking, 'Look it up.');
    assert.deepEqual(answer.tool_calls, [{ id: 'c1', name: 'search_threads', arguments: '{"query":"purge"}' }]);
    assert.deepEqual(
      [answer.input_tokens, answer.output_tokens, answer.cache_read_tokens,
        answer.cache_write_tokens, answer.cost, answer.model, answer.stop_reason],
      [10, 5, 100, 7, 0.25, 'claude', 'toolUse'],
    );

    const result = entryRow({
      id: 5,
      conversationId: 1,
      kind: 'pi.tool-result',
      model: [{
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'search_threads',
        isError: true,
        durationMs: 41.6,
        timestamp: at,
        content: [{ type: 'text', text: 'x'.repeat(300_000) }],
        nestedCalls: { a: 1 },
      }],
    }, META);
    assert.deepEqual(
      [result.tool_call_id, result.tool_name, result.is_error, result.duration_ms,
        result.nested_calls],
      ['c1', 'search_threads', true, 42, '{"a":1}'],
    );
    assert.ok(result.text.length < 200_100 && result.text.endsWith('[… cut]'));
    assert.ok(result.raw.length < 600_000);

    const reset = entryRow({ id: 6, conversationId: 2, kind: 'pi.reset' }, META, at);
    assert.deepEqual([reset.at, reset.role, reset.text], ['2026-12-07T10:00:00.000Z', '', '']);
  });

  it('makes a row of each span of an OTLP request', () => {
    const [row] = spanRows({
      resourceSpans: [{
        resource: { attributes: [] },
        scopeSpans: [{
          scope: { name: 'x' },
          spans: [{
            traceId: 't1',
            spanId: 's1',
            parentSpanId: 'p1',
            name: 'execute_tool search',
            kind: 1,
            startTimeUnixNano: '1796636460123456789',
            endTimeUnixNano: '1796636461123456789',
            status: { code: 2, message: 'boom' },
            attributes: [
              { key: 'gen_ai.operation.name', value: { stringValue: 'execute_tool' } },
              { key: 'gen_ai.usage.input_tokens', value: { intValue: '12' } },
              { key: 'pi.flag', value: { boolValue: true } },
              { key: 'list', value: { arrayValue: { values: [{ stringValue: 'a' }, { stringValue: 'b' }] } } },
              { key: 'gen_ai.conversation.id', value: { stringValue: 'conv' } },
            ],
          }],
        }],
      }],
    }, META);
    assert.deepEqual(
      [row.trace_id, row.span_id, row.parent_span_id, row.operation, row.start, row.end,
        row.duration_ms, row.status, row.status_message, row.conversation],
      ['t1', 's1', 'p1', 'execute_tool', '2026-12-07T09:41:00.123456Z', '2026-12-07T09:41:01.123456Z',
        1000, 'error', 'boom', 'conv'],
    );
    assert.deepEqual(row.attributes['gen_ai.usage.input_tokens'], '12');
    assert.equal(row.attributes['pi.flag'], 'true');
    assert.equal(row.attributes.list, '["a","b"]');
    assert.deepEqual([row.team, row.teams, row.agent], ['edge', ['edge'], META.agent]);
  });

  it('records a run: its entries from the commits, its spans from piTracing, together', async () => {
    const f = fakeFetch();
    const held = [];
    const log = new MemoryLog(ENV, async () => META, {
      fetch: f, delayMs: 5, waitUntil: (p) => held.push(p),
    });
    const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(defineExtension({
      name: 'x',
      tools: [defineTool({
        name: 'lookup',
        description: 'Looks up',
        parameters: Type.Object({ q: Type.String() }),
        async execute(args) {
          return { output: [{ type: 'text', text: `found ${args.q}` }] };
        },
      })],
    }));
    const ctx = BACKGROUND_CONTEXT;
    const tracing = piTracing({
      exporter: log, toolCalls: true, errors: true, agentId: META.agent,
    });
    const options = tracing.instrument({ models, registry });
    const harness = await Harness.open(new MemoryStorage(), options, ctx);
    tracing.observe(harness);
    harness.observeCommits({ advance: (p) => log.entries(p.changes), end: () => {} });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('lookup', { q: 'purge' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('It is the CDN.'),
    ]);
    const root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-model' } } });
    const sub = await root.submit({ type: 'input', content: 'Why is purge slow?' }, ctx);
    assert.equal((await sub.wait(ctx)).status, 'done');
    await tracing.flush();
    await Promise.all(held);
    await log.flush();

    const inserted = Object.fromEntries(f.calls.map((c) => [/INTO opspile\.(\w+)/.exec(c.url.searchParams.get('query'))[1], rowsOf(c)]));
    const kinds = inserted.entries.map((r) => r.kind);
    assert.ok(kinds.includes('pi.user') && kinds.includes('pi.assistant') && kinds.includes('pi.tool-result'), kinds.join());
    assert.ok(inserted.entries.some((r) => r.text === 'Why is purge slow?'));
    assert.ok(inserted.entries.some((r) => r.tool_name === 'lookup' && r.text === 'found purge'));
    assert.ok(inserted.entries.some((r) => r.text === 'It is the CDN.'));
    assert.ok(inserted.entries.every((r) => r.team === 'edge' && r.agent === META.agent));
    const ops = inserted.spans.map((s) => s.operation);
    assert.ok(ops.includes('invoke_agent') && ops.includes('chat') && ops.includes('execute_tool'), ops.join());
    const tool = inserted.spans.find((s) => s.operation === 'execute_tool');
    assert.match(tool.attributes['gen_ai.tool.call.arguments'], /purge/);
    assert.ok(!inserted.spans.some((s) => s.attributes['gen_ai.input.messages']), 'no messages in spans');

    // The backfill finds the same entries, a page at a time.
    let cursor = null;
    const pages = [];
    do {
      // eslint-disable-next-line no-await-in-loop
      const page = await backfillEntries(harness, ctx, { cursor, limit: 2 });
      pages.push(page.entries.map((e) => e.id));
      ({ cursor } = page);
    } while (cursor && pages.length < 20);
    const all = pages.flat();
    assert.ok(pages.length > 1 && pages.every((p) => p.length <= 2));
    assert.deepEqual(all, [...new Set(all)].sort((a, b) => a - b), 'each once, in order');
    assert.deepEqual(new Set(all), new Set(inserted.entries.map((r) => r.entry_id)));
    await harness.close(ctx);
  });

  it('writes nothing for an agent with no team, and drops a failed insert', async () => {
    const f = fakeFetch();
    const none = new MemoryLog(ENV, async () => null, { fetch: f, delayMs: 1 });
    none.entries([{ type: 'entry', value: { id: 1, conversationId: 1, kind: 'pi.user' } }]);
    assert.deepEqual(await none.flush(), { entries: 0, spans: 0 });
    assert.equal(f.calls.length, 0);
    const down = new MemoryLog(ENV, async () => META, {
      fetch: fakeFetch(() => new Response('Code: 516. (AUTHENTICATION_FAILED)', { status: 401 })), delayMs: 1,
    });
    down.entries([{ type: 'entry', value: { id: 1, conversationId: 1, kind: 'pi.user' } }, { type: 'task', value: {} }]);
    const logs = [];
    const { log } = console;
    console.log = (line) => logs.push(line);
    try {
      assert.deepEqual(await down.flush(), { entries: 0, spans: 0 });
    } finally {
      console.log = log;
    }
    assert.match(logs.join('\n'), /ClickHouse 401 code 516 AUTHENTICATION_FAILED/);
  });

  it('puts half the threads of every team in the sql arm, in its window, where it is set up', () => {
    const at = Date.parse(MEMORY.from) + 1000;
    const names = Array.from({ length: 400 }, (_, i) => `slack|T1|C${i}|1.0`);
    const sql = names.filter((n) => hasMemory(n, ENV, at)).length;
    assert.ok(sql > 160 && sql < 240, String(sql));
    assert.equal(names.filter((n) => hasMemory(n, {}, at)).length, 0, 'not set up: nobody');
    assert.equal(names.filter((n) => hasMemory(n, ENV, Date.parse(MEMORY.until))).length, 0);
    assert.equal(hasMemory('kb:edge:acme', ENV, at), false, 'not a knowledge base agent');
    assert.ok(names.every((n) => armOf(MEMORY, n, at, ENV)));
  });

  it('gives the sql arm\'s threads the memory, but never an individual channel\'s', async () => {
    const savedNow = Date.now;
    Date.now = () => Date.parse(MEMORY.from) + 1000;
    try {
      const e = { ...ENV, DB: d1() };
      const keys = Array.from({ length: 40 }, (_, i) => `slack|T1|C${i}|1.0`);
      const sql = keys.find((k) => hasMemory(k, ENV));
      const off = keys.find((k) => !hasMemory(k, ENV));
      const target = (key, more = {}) => ({
        key, team: 'edge', org: 'acme', channelId: 'C1', source: 'slack', ...more,
      });
      assert.deepEqual(await toolsFor(e, target(sql)), ['memory']);
      assert.deepEqual(await toolsFor(e, target(off)), []);
      assert.deepEqual(await toolsFor(e, target(sql, { individual: true })), []);
      assert.deepEqual(await toolsFor({ ...e, MEMORY_CLICKHOUSE_URL: '' }, target(sql)), []);
      // Granted some other way, it still refuses in an individual channel.
      const tool = memoryTools({
        env: ENV, name: sql, target: async () => target(sql, { individual: true }),
      }).tools[0];
      const res = await tool.execute({ sql: 'SELECT 1' }, {}, {});
      assert.equal(res.isError, true);
      assert.match(res.output[0].text, /individual channel/);
    } finally {
      Date.now = savedNow;
    }
  });

  it('scopes the memory as agents read threads: the team inside, the customer outside, none alone', async () => {
    const e = { ...ENV, DB: d1() };
    e.DB.sqlite.exec(`INSERT INTO orgs (slug, name, type, updated_at) VALUES ('adobe', 'Adobe', 'internal', 'now');
      INSERT INTO threads (thread, org, team, source, tenant, channel_id, root_id, path, updated_at)
        VALUES ('slack|T1|CI|1.0', 'adobe', 'edge', 'slack', 'T1', 'CI', '1.0', 'p', 'now');
      INSERT INTO channels (source, tenant, channel_id, shared, connected, fetched_at)
        VALUES ('slack', 'T1', 'CI', 0, '[]', 'now');`);
    const target = (more) => ({
      key: 'slack|T1|C1|1.0', team: 'edge', org: 'acme', channelId: 'C1', ...more,
    });
    assert.deepEqual(await memoryScope(e, target({ channelId: 'CI', org: 'adobe' })), { team: 'edge' });
    assert.deepEqual(await memoryScope(e, target()), { team: 'edge', org: 'acme' });
    assert.equal(await memoryScope(e, target({ individual: true })), null);
    assert.equal(await memoryScope(e, target({ org: '_unassigned' })), null);
    assert.equal(await memoryScope(e, target({ org: 'adobe' })), null, 'an internal org\'s shared channel');
    assert.equal(await memoryScope(e, target({ team: null })), null);
  });

  it('makes a team user as the writer, and says nothing of its password when refused', async () => {
    const pw = await teamPassword('team-key', 'wf-frame');
    const statements = teamStatements('wf-frame', pw);
    assert.equal(statements.length, 5);
    const org = teamStatements({ team: 'wf-frame', org: 'acme' }, pw);
    assert.match(org[0], /^CREATE USER IF NOT EXISTS `opspile_team_wf_frame\.acme`/);
    assert.match(org[4], /USING has\(teams, 'wf-frame'\) AND org = 'acme' AND NOT startsWith\(agent, 'kb:'\) AND NOT individual TO `opspile_team_wf_frame\.acme`$/);
    assert.ok(!statements[4].includes('kb:'), 'the team\'s own scope reads its knowledge-base agents too');
    assert.match(statements[0], /^CREATE USER IF NOT EXISTS `opspile_team_wf_frame` IDENTIFIED WITH sha256_password BY '[0-9a-f]{64}Aa!' SETTINGS PROFILE opspile_team_reader$/);
    assert.match(statements[4], /USING has\(teams, 'wf-frame'\) TO `opspile_team_wf_frame`$/);
    assert.equal(teamStatements('x', "a'b")[0].includes("BY 'a\\'b'"), true);
    const f = fakeFetch();
    await provisionTeam(ENV, 'wf-frame', { fetch: f });
    assert.deepEqual(f.calls.map((c) => c.body), statements);
    assert.ok(f.calls.every((c) => c.headers.get('x-clickhouse-user') === WRITER));
    const refused = fakeFetch(() => new Response(`Code: 497. ${pw} (ACCESS_DENIED)`, { status: 403 }));
    await assert.rejects(provisionTeam(ENV, 'wf-frame', { fetch: refused }), (e) => !e.message.includes(pw) && /497/.test(e.message));
  });

  it('gives a thread agent of the sql arm query_memory, as its team, and makes its user if missing', async () => {
    assert.deepEqual(memoryTools({ env: {} }), { sections: [], tools: [] });
    const seen = [];
    const saved = globalThis.fetch;
    const savedNow = Date.now;
    const name = Array.from({ length: 50 }, (_, i) => `slack|T1|C${i}|1.0`)
      .find((n) => hasMemory(n, ENV, Date.parse(MEMORY.from) + 1000));
    let missing = true;
    globalThis.fetch = async (url, init) => {
      seen.push(new Headers(init.headers).get('x-clickhouse-user'));
      if (missing && seen.length === 1) {
        return new Response('Code: 516. DB::Exception: opspile_team_edge: Authentication failed (AUTHENTICATION_FAILED)', { status: 516 });
      }
      missing = false;
      return new Response('n\n3\n');
    };
    Date.now = () => Date.parse(MEMORY.from) + 1000;
    try {
      const env = { ...ENV, DB: d1() };
      const ctx = {
        env,
        name,
        target: async () => ({
          key: name, team: 'edge', org: 'acme', channelId: 'C1',
        }),
      };
      const { sections, tools: [tool] } = memoryTools(ctx);
      assert.equal(tool.name, 'query_memory');
      const guide = await sections[0].render({});
      assert.ok(guide.includes(`agent = '${name}'`));
      assert.match(guide, /threads of this customer \(acme\)/);
      const result = await quiet(() => tool.execute({ sql: 'SELECT count() FROM entries' }, {}, {}));
      assert.deepEqual(result, { output: [{ type: 'text', text: 'n\n3\n' }], isError: false });
      const user = 'opspile_team_edge.acme';
      assert.deepEqual(seen, [user, ...Array(5).fill(WRITER), user]);
      const other = { ...ctx, name: 'kb:edge:' };
      assert.equal((await memoryTools(other).tools[0].execute({ sql: 'SELECT 1' }, {}, {})).isError, true);
      const noTeam = async () => ({ key: name, team: null });
      const alone = memoryTools({ ...ctx, target: noTeam }).tools[0];
      assert.equal((await alone.execute({ sql: 'SELECT 1' }, {}, {})).isError, true);
    } finally {
      globalThis.fetch = saved;
      Date.now = savedNow;
    }
  });

  it('tells the agents only of columns the tables have', () => {
    const columns = (ddl) => new Set([...ddl.matchAll(/^\s{2}([a-z_]+) [A-Z]/gm)].map((m) => m[1]));
    const entries = columns(TABLES.entries);
    const spans = columns(TABLES.spans);
    for (const c of ['agent', 'conversation_id', 'entry_id', 'at', 'kind', 'text', 'thinking', 'tool_calls', 'tool_name', 'is_error', 'nested_calls', 'raw', 'teams', 'org', 'thread', 'channel', 'source']) {
      assert.ok(entries.has(c), c);
    }
    for (const c of ['trace_id', 'name', 'operation', 'start', 'duration_ms', 'status', 'attributes', 'agent', 'teams']) {
      assert.ok(spans.has(c), c);
    }
    const row = entryRow({ id: 1, conversationId: 1, kind: 'pi.user' }, META);
    for (const k of Object.keys(row)) {
      assert.ok(entries.has(k), `entries has ${k}`);
    }
  });

  it('answers the backfill a page of an agent\'s rows, for the admin team only', async () => {
    const ADA = {
      id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['admin'],
    };
    const BO = {
      id: 2, email: 'bo@staff.example', name: 'Bo', staff: 1, teams: ['edge'],
    };
    const asked = [];
    const e = {
      ...ENV,
      DB: d1({ people: [ADA, BO], teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge' }] }),
      STAFF_DOMAINS: 'staff.example',
      AGENTS: {
        idFromName: (n) => n,
        get: (n) => ({
          // eslint-disable-next-line no-underscore-dangle
          __unsafe_ensureInitialized: async () => {},
          memoryRows: async (o) => {
            asked.push([n, o]);
            return { rows: [{ entry_id: 1 }], cursor: null };
          },
        }),
      },
    };
    const call = async (me, query) => {
      const url = new URL(`https://opspile.example/api/admin/agent-memory?${query}`);
      const viewer = { ...me, teams: me.teams.map((t) => ({ slug: t })) };
      const res = await quiet(() => api(new Request(url), e, url, { viewer }));
      return { status: res.status, body: await res.json() };
    };
    const cursor = encodeURIComponent(JSON.stringify({ conversation: 1, after: 5 }));
    const ok = await call(ADA, `name=a1&cursor=${cursor}`);
    assert.deepEqual(ok, { status: 200, body: { rows: [{ entry_id: 1 }], cursor: null } });
    assert.deepEqual(asked, [['a1', { cursor: { conversation: 1, after: 5 } }]]);
    assert.equal((await call(BO, 'name=a1')).status, 403);
    assert.equal((await call(ADA, 'name=a1&cursor=%7Bnope')).status, 400);
    assert.equal((await call(ADA, '')).status, 400);
  });
});
