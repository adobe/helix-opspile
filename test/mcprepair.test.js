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
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { validateToolArguments } from '@earendil-works/pi-ai/utils/validation';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { GLOBAL_SERVERS, globalGuide, repairs } from '../src/agent/globals.js';
import { codemodeExtension, mcpExtensions, mcpTools } from '../src/agent/mcp.js';
import { repairArguments, signature } from '../src/agent/mcprepair.js';
import { d1 } from './d1.js';
import { quiet } from './fakes.js';

// Tools shaped as FluffyJaws declares them (their schemas, shortened); made-up arguments only.
const QUERIES = {
  type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', pattern: '\\S' },
};
const TOOLS = [
  {
    name: 'fluffyjaws_chat',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        fluffyPackSlug: { type: 'string' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high'] },
      },
      required: ['query'],
    },
  },
  {
    name: 'slack_search',
    inputSchema: { type: 'object', properties: { searchQueries: QUERIES }, required: ['searchQueries'] },
  },
  {
    name: 'internal_support_search',
    inputSchema: {
      type: 'object',
      properties: { searchQueries: QUERIES, limit: { type: ['integer', 'null'], minimum: 1, maximum: 50 } },
      required: ['searchQueries'],
    },
  },
  {
    name: 'search_fluffypack',
    inputSchema: {
      type: 'object',
      properties: {
        searchQueries: QUERIES, query: { type: 'string' }, fluffyPackSlug: { type: 'string' },
      },
    },
  },
  {
    name: 'dynamics_ticket_search',
    inputSchema: { type: 'object', properties: { incidentId: { type: 'string' } }, required: ['incidentId'] },
  },
  {
    name: 'fluffyjaws_investigation',
    inputSchema: { type: 'object', properties: { problemStatement: { type: 'string' } }, required: ['problemStatement'] },
  },
  {
    name: 'environment_search',
    inputSchema: {
      type: 'object',
      properties: { environmentId: { type: 'string' }, programId: { type: 'string' } },
      required: ['environmentId', 'programId'],
    },
  },
  {
    name: 'github_code_search',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, repo: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
];
const schemaOf = (tool) => TOOLS.find((t) => t.name === tool).inputSchema;
const fix = (tool, args, heard = []) => repairArguments(schemaOf(tool), args, `mcp__fluffyjaws__${tool}`, (f) => heard.push(...f));

describe('repairing the arguments of an MCP call', () => {
  it('takes the text under another name for the one the tool needs', () => {
    const heard = [];
    const args = { message: 'Who owns the CDN?', reasoningEffort: 'low' };
    assert.deepEqual(fix('fluffyjaws_chat', args, heard), { query: 'Who owns the CDN?', reasoningEffort: 'low' });
    assert.deepEqual(args, { message: 'Who owns the CDN?', reasoningEffort: 'low' }, 'the call is not changed');
    assert.deepEqual(heard, ['message → query']);
    assert.deepEqual(fix('slack_search', { query: 'purge on stage' }), { searchQueries: ['purge on stage'] });
    assert.deepEqual(fix('internal_support_search', { query: 'error 503', limit: 5 }), { searchQueries: ['error 503'], limit: 5 });
    assert.deepEqual(fix('dynamics_ticket_search', { query: 'E-000000001' }), { incidentId: 'E-000000001' });
    assert.deepEqual(fix('fluffyjaws_investigation', { query: 'pipeline fails' }), { problemStatement: 'pipeline fails' });
    assert.deepEqual(fix('fluffyjaws_chat', { searchQueries: ['a', 'b'] }), { query: 'a\nb' });
    assert.deepEqual(fix('slack_search', { queries: ['a', 'b'] }), { searchQueries: ['a', 'b'] });
    // Not declared where it is not allowed either: it goes under the right name.
    assert.deepEqual(fix('github_code_search', { search: 'repo:x foo' }), { query: 'repo:x foo' });
  });

  it('prefers a name like the missing one, then the likeliest of several texts', () => {
    assert.deepEqual(fix('environment_search', { environment_id: '2', program_id: 1 }), { environmentId: '2', programId: 1 });
    assert.deepEqual(fix('fluffyjaws_chat', { context: 'a page', question: 'why?' }), { context: 'a page', query: 'why?' });
    assert.deepEqual(fix('slack_search', { search_queries: ['x'], query: 'y' }), { searchQueries: ['x'], query: 'y' });
  });

  it('keeps the first items a list may have, without blank ones', () => {
    const heard = [];
    assert.deepEqual(
      fix('slack_search', { searchQueries: ['one', ' ', 'two', 'three', 'four', 'five'] }, heard),
      { searchQueries: ['one', 'two', 'three'] },
    );
    assert.deepEqual(heard, ['searchQueries: 3 of 6']);
    assert.deepEqual(fix('search_fluffypack', { query: 'q', fluffyPackSlug: 'p' }), { query: 'q', fluffyPackSlug: 'p' });
  });

  it('changes nothing in a call that is right, or not an object', () => {
    const heard = [];
    const args = { query: 'q', reasoningEffort: 'low' };
    assert.deepEqual(fix('fluffyjaws_chat', args, heard), args);
    assert.deepEqual(heard, []);
    assert.equal(fix('fluffyjaws_chat', 'q'), 'q');
    assert.equal(repairArguments(undefined, { a: 1 }, 'x').a, 1);
  });

  it('refuses a call that still lacks what the tool needs, saying how to call it', () => {
    assert.throws(() => fix('slack_search', {}), {
      message: 'mcp__fluffyjaws__slack_search needs searchQueries: it takes { searchQueries: string[] (1 to 3) }, and got nothing. Call it as tools.mcp__fluffyjaws__slack_search({ searchQueries: ["…"] }).',
    });
    assert.throws(() => fix('environment_search', { id: '2', program: '1' }), {
      message: /^mcp__fluffyjaws__environment_search needs environmentId and programId: it takes \{ environmentId: string, programId: string \}, and got \{ id, program \}\. Call it as tools\.mcp__fluffyjaws__environment_search\(\{ environmentId: "…", programId: "…" \}\)\.$/,
    });
    // Two texts, neither of a known name: which one is meant is not guessed.
    assert.throws(() => fix('dynamics_ticket_search', { case: 'E-1', note: 'x' }), /needs incidentId/);
    assert.throws(() => fix('dynamics_ticket_search', { query: ' ' }), /needs incidentId/);
    assert.equal(
      signature(schemaOf('fluffyjaws_chat')),
      '{ query: string, fluffyPackSlug?: string, reasoningEffort?: "low" | "medium" | "high" }',
    );
  });

  it('gives what Pi validates: a repaired call passes, one it cannot repair fails as before', () => {
    const tool = { name: 't', parameters: schemaOf('internal_support_search') };
    const args = fix('internal_support_search', { query: 'q', limit: '5' });
    assert.deepEqual(validateToolArguments(tool, { name: 't', arguments: args }), { searchQueries: ['q'], limit: 5 });
    const many = fix('internal_support_search', { searchQueries: ['a', 'b', 'c', 'd'] });
    assert.deepEqual(validateToolArguments(tool, { name: 't', arguments: many }).searchQueries, ['a', 'b', 'c']);
    const wrong = fix('internal_support_search', { query: 'q', limit: 99 });
    assert.throws(() => validateToolArguments(tool, { name: 't', arguments: wrong }), /limit: expected <= 50/);
  });
});

describe('FluffyJaws for every team', () => {
  it('is on for new teams, and its calls are repaired', () => {
    const fluffy = GLOBAL_SERVERS.find((g) => g.server === 'fluffyjaws');
    assert.equal(fluffy.newTeams, true);
    assert.deepEqual([repairs('fluffyjaws'), repairs('github'), repairs('nothing')], [true, false, false]);
  });

  it('is turned on for every team there is by migration 0131, and stays as it was where a team or a channel switched it', () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'edge', name: 'Edge' }, { slug: 'core', name: 'Core' }] });
    DB.sqlite.exec(`INSERT INTO mcp_global_switches (server, scope, target, enabled, changed_by, changed_at) VALUES
      ('fluffyjaws', 'team', 'edge', 0, 'Bo', '2026-11-20T00:00:00Z'),
      ('fluffyjaws', 'team', 'helix', 1, 'Ada', '2026-11-18T00:00:00Z'),
      ('fluffyjaws', 'channel', 'C1', 0, 'Bo', '2026-11-21T00:00:00Z'),
      ('github', 'team', 'core', 0, 'Cy', '2026-11-22T00:00:00Z')`);
    DB.sqlite.exec(readFileSync(new URL('../migrations/0131_fluffyjaws_for_every_team.sql', import.meta.url), 'utf8'));
    const rows = DB.sqlite.prepare(`SELECT server, scope, target, enabled, changed_by
      FROM mcp_global_switches ORDER BY server, scope, target`).all().map((r) => ({ ...r }));
    assert.deepEqual(rows, [
      {
        server: 'fluffyjaws', scope: 'channel', target: 'C1', enabled: 0, changed_by: 'Bo',
      },
      {
        server: 'fluffyjaws', scope: 'team', target: 'core', enabled: 1, changed_by: 'migration 0131',
      },
      {
        server: 'fluffyjaws', scope: 'team', target: 'edge', enabled: 0, changed_by: 'Bo',
      },
      {
        server: 'fluffyjaws', scope: 'team', target: 'helix', enabled: 1, changed_by: 'Ada',
      },
      {
        server: 'github', scope: 'team', target: 'core', enabled: 0, changed_by: 'Cy',
      },
    ]);
  });

  it('tells the agents the arguments of the tools they got wrong, and how long a script may take', () => {
    const guide = globalGuide('fluffyjaws', {}, 'fluffyjaws');
    assert.match(guide, /^mcp__fluffyjaws, how to call it:/);
    assert.match(guide, /take `\{ searchQueries: \["a full question", …\] \}`, one to three/);
    assert.match(guide, /dynamics_ticket_search `\{ incidentId: "E-…" \}`/);
    assert.match(guide, /fluffyjaws_chat `\{ query: "one specific question" \}`/);
    assert.match(guide, /fluffyjaws_investigation `\{ problemStatement: "…" \}`/);
    assert.match(guide, /give that script no `timeout_ms`/);
  });
});

describe('repaired calls from a codemode script', () => {
  /** A catalog of one global FluffyJaws, as an agent keeps it, and a call that records its args. */
  function fluffy(scope = 'global') {
    const calls = [];
    const catalog = {
      fingerprint: 'f',
      at: Date.now(),
      servers: [{
        id: scope === 'global' ? 'global:fluffyjaws' : '7',
        scope,
        slug: scope === 'global' ? 'fluffyjaws' : 'helix',
        name: 'fluffyjaws',
        ns: 'fluffyjaws',
        description: 'FluffyJaws, made up',
        instructions: null,
        guide: null,
        error: null,
        tools: TOOLS.map((t) => ({
          name: t.name, description: `${t.name}, made up`, inputSchema: t.inputSchema, readOnly: true,
        })),
      }],
    };
    const call = async (server, name, args) => {
      calls.push({ name, args });
      return { content: [{ type: 'text', text: `${name}: ${JSON.stringify(args)}` }] };
    };
    return { catalog, call, calls };
  }

  it('reach FluffyJaws as the tool takes them, and a call that cannot be repaired says how', async () => {
    const { catalog, call, calls } = fluffy();
    const sandbox = new CodemodeSandbox({ timeoutMs: 20_000 });
    const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(codemodeExtension(sandbox));
    mcpExtensions(catalog, call).forEach((x) => registry.install(x));
    const ctx = BACKGROUND_CONTEXT;
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
    const root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-model' } } });
    let result = '';
    const script = `
      const chat = await tools.mcp__fluffyjaws__fluffyjaws_chat({ message: 'Who owns the CDN?' });
      const slack = await tools.mcp__fluffyjaws__slack_search({ query: 'purge on stage' });
      const many = await tools.mcp__fluffyjaws__slack_search({ searchQueries: ['a', 'b', 'c', 'd', 'e'] });
      const ticket = await tools.mcp__fluffyjaws__dynamics_ticket_search({ query: 'E-000000001' });
      text([chat, slack, many, ticket].map((r) => r.content[0].text).join('\\n'));
      try {
        await tools.mcp__fluffyjaws__environment_search({ programId: '1' });
      } catch (e) {
        text('refused: ' + e.message);
      }`;
    faux.setResponses([
      () => fauxAssistantMessage(fauxToolCall('codemode', { code: script }), { stopReason: 'toolUse' }),
      (context) => {
        const last = context.messages[context.messages.length - 1];
        result = last.content.map((c) => c.text).join('');
        return fauxAssistantMessage('done');
      },
    ]);
    const settled = await quiet(async () => {
      const sub = await root.submit({ type: 'input', content: 'Look it up' }, ctx);
      return sub.wait(ctx);
    });
    assert.equal(settled.status, 'done', JSON.stringify(settled));
    await harness.close(ctx);
    await sandbox.close();

    assert.deepEqual(calls, [
      { name: 'fluffyjaws_chat', args: { query: 'Who owns the CDN?' } },
      { name: 'slack_search', args: { searchQueries: ['purge on stage'] } },
      { name: 'slack_search', args: { searchQueries: ['a', 'b', 'c'] } },
      { name: 'dynamics_ticket_search', args: { incidentId: 'E-000000001' } },
    ]);
    assert.match(result, /fluffyjaws_chat: \{"query":"Who owns the CDN\?"\}/);
    assert.match(result, /refused: mcp__fluffyjaws__environment_search needs environmentId: it takes \{ environmentId: string, programId: string \}, and got \{ programId \}\. Call it as tools\.mcp__fluffyjaws__environment_search\(\{ environmentId: "…" \}\)\./);
  });

  it('logs what it repaired, by name and never by value', async () => {
    const { catalog, call } = fluffy();
    const chat = mcpTools(catalog, call).find((t) => t.name === 'mcp__fluffyjaws__fluffyjaws_chat');
    const logged = [];
    const real = console.log;
    console.log = (line) => logged.push(line);
    try {
      assert.deepEqual(chat.prepareArguments({ message: 'a secret question' }), { query: 'a secret question' });
    } finally {
      console.log = real;
    }
    assert.deepEqual(logged.map((l) => JSON.parse(l)), [{
      route: 'agent', mcp: 'arguments repaired', server: 'fluffyjaws', tool: 'fluffyjaws_chat', fixes: ['message → query'],
    }]);
  });

  it('leaves a team\'s own server\'s calls as the agent wrote them', () => {
    const { catalog, call } = fluffy('team');
    assert.ok(mcpTools(catalog, call).every((t) => t.prepareArguments === undefined));
  });
});
