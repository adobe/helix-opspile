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

// The agents ask no bot any more: `ask_bot` and `read_bot_conversation` (the switchable tool
// `ask_bots`) are gone from every agent, a thread's and a knowledge base's sidebar conversation
// alike, and from their prompts. The switches migration 0130 stored for every team, and any grant
// of it, stay in D1 and give nothing.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentSystemMessage } from '@earendil-works/pi-ai/utils/transcript';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import {
  AGENT_TOOLS, isAgentTool, nextTools, toolGrantsFor, toolSwitches,
} from '../src/agent/agenttools.js';
import { codemodeExtension } from '../src/agent/mcp.js';
import { shortPromptExtension, TOOL_TOPICS } from '../src/agent/shortprompt.js';
import {
  agentToolsExtension, kbChatExtension, opspileExtension, staffExtension,
} from '../src/agent/tools.js';
import { kbAdmin } from '../src/kbadmin.js';
import { d1 } from './d1.js';
import { fakeRepo, quiet } from './fakes.js';

// Made-up teams, customers, people, ids and tokens only.
const THREAD = 'slack:E1:C1:1792584000.000100';
const GONE = ['ask_bot', 'read_bot_conversation'];
/** What the prompt said of them: their names, the switch's, and its section's words. */
const SAID = /\bask_bots?\b|\bread_bot_conversation\b|may ask these bots|Opspile may message it/;
const BO = {
  id: 2, email: 'bo@staff.example', name: 'Bo', staff: 1, teams: [{ slug: 'helix', role: 'manager' }],
};

function inboxEnv() {
  const DB = d1({
    people: [{ ...BO, teams: ['helix'] }],
    teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'edge', name: 'Edge' }],
  });
  DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, created_at) VALUES
      ('kb-team-helix', 'team', 'helix', '2026-10-01'), ('kb-org-acme', 'org', 'acme', '2026-10-01');
    INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, channel_name,
        path, any_at, updated_at)
      VALUES ('${THREAD}', 'slack', 'E1', 'C1', '1792584000.000100', 'acme', 'helix', 'channel',
        'aem-acme', 'channels/x/', '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z');
    -- What migration 0130 wrote for every team, and what a team may have switched since: kept.
    INSERT INTO agent_tool_switches (tool, scope, target, enabled, changed_by, changed_at) VALUES
      ('ask_bots', 'team', 'helix', 1, 'migration 0130', '2026-12-07T00:00:00Z'),
      ('ask_bots', 'team', 'edge', 1, 'migration 0130', '2026-12-07T00:00:00Z'),
      ('ask_bots', 'channel', 'C1', 1, 'Bo', '2026-12-08T00:00:00Z');
    -- And a grant of it to the thread, as its sidebar gave one, still running.
    INSERT INTO tool_requests (id, thread, kind, name, title, reason, status, created_at, deadline,
        decided_by, decided_at, expires_at)
      VALUES ('r1', '${THREAD}', 'tool', 'ask_bots', 'Ask Adobe''s bots', 'To ask a bot', 'granted',
        '2026-12-08T00:00:00Z', '2099-01-01T00:00:00Z', 2, '2026-12-08T00:00:00Z',
        '2099-01-01T00:00:00Z');`);
  return {
    DB,
    ARTIFACTS: {
      async get(name) {
        const repos = { 'kb-team-helix': { 'index.md': '# Knowledge base\n', 'systemprompt.md': 'Sign drafts as the Helix team.' } };
        if (!repos[name]) {
          const e = new Error('not found');
          e.code = 'NOT_FOUND';
          throw e;
        }
        return fakeRepo(repos[name]);
      },
    },
    AGENT_MODEL: 'faux-model',
    SLACK_BOT_TOKEN: 'xoxb-made-up',
    LOADER: {},
  };
}

const TARGET = {
  key: THREAD,
  team: 'helix',
  org: 'acme',
  orgName: 'Acme',
  orgType: 'customer',
  threads: [THREAD],
  channelId: 'C1',
  channelName: 'aem-acme',
  source: 'slack',
  permalink: 'https://example.slack.com/archives/C1/p1792584000000100',
};
const KB_TARGET = {
  key: null, team: 'helix', org: null, threads: [],
};
const CHAT = {
  chat: 'kc_00000000-0000-4000-8000-000000000001', kb: 'team', repo: 'kb-team-helix', by: 'Bo', write: true,
};

/**
 * One turn of an agent installed as ThreadAgent installs it (a knowledge base's with its sidebar's
 * extension, in a conversation of the page), with the switchable tools `tools`, in the prompt
 * experiment's arm `short`: the system prompt's sections and the tools it was offered, and what
 * each `calls` (`[tool, args]`) answered.
 */
async function turn({
  e, target, tools, short = false, calls = [],
}) {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const kb = !target.key;
  const ctx = {
    env: e,
    name: kb ? 'kb:helix:' : target.key,
    hasThread: !kb,
    target: async () => target,
    verdicts: async () => new Map(),
    shell: async () => ({ image: 'slicc', tools: 'bash, curl, jq', commands: ['jq'] }),
    ...(kb ? { chatOf: async () => CHAT } : {}),
  };
  const sandbox = new CodemodeSandbox();
  registry.install(opspileExtension(ctx));
  if (kb) {
    registry.install(kbChatExtension(ctx));
  }
  registry.install(agentToolsExtension(ctx, tools));
  registry.install(codemodeExtension(sandbox));
  registry.install(staffExtension(ctx));
  registry.install(shortPromptExtension({ short }));
  const context = BACKGROUND_CONTEXT;
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  const root = await harness.root(context, { agent: { model: { provider: 'faux', modelId: 'faux-model' } } });
  const seen = { results: [] };
  const ask = (i) => (c) => {
    if (i === 0) {
      const system = getCurrentSystemMessage(c.messages);
      seen.sections = system.sections;
      seen.tools = system.toolsAdded;
    } else {
      const last = c.messages[c.messages.length - 1];
      seen.results.push({ text: last.content.map((x) => x.text).join(''), error: Boolean(last.isError) });
    }
    return i < calls.length
      ? fauxAssistantMessage(fauxToolCall(...calls[i]), { stopReason: 'toolUse' })
      : fauxAssistantMessage('done');
  };
  faux.setResponses(Array.from({ length: calls.length + 1 }, (_, i) => ask(i)));
  const sub = await root.submit({ type: 'input', content: 'New message' }, context);
  assert.equal((await sub.wait(context)).status, 'done');
  await harness.close(context);
  await sandbox.close();
  return seen;
}

/** That `seen` (a turn's) offers neither tool and its prompt says nothing of them. */
function asksNoBot(seen, what) {
  const names = seen.tools.map((t) => t.name);
  assert.ok(names.length > 10, `${what}: ${names}`);
  assert.deepEqual(names.filter((n) => GONE.includes(n)), [], what);
  assert.equal(seen.sections.bots, undefined, what);
  for (const [key, text] of Object.entries(seen.sections)) {
    assert.doesNotMatch(text, SAID, `${what}: section ${key}`);
  }
  for (const t of seen.tools) {
    assert.doesNotMatch(t.description, SAID, `${what}: tool ${t.name}`);
  }
}

describe('Adobe\'s bots, which the agents no longer ask', () => {
  it('are no tool of a thread\'s agent, nor in its prompt, with every switch on and ask_bots too', async () => {
    const e = inboxEnv();
    const every = [...AGENT_TOOLS.map((t) => t.tool), 'ask_bots'];
    for (const short of [false, true]) {
      // eslint-disable-next-line no-await-in-loop
      const seen = await turn({
        e, target: TARGET, tools: every, short, calls: short ? [['guide', {}], ['guide', { topic: 'ask_bot' }]] : [],
      });
      asksNoBot(seen, short ? 'short' : 'full');
      if (short) {
        const [list, gone] = seen.results;
        assert.doesNotMatch(list.text, SAID);
        assert.equal(gone.error, true);
        assert.match(gone.text, /^No topic "ask_bot"/);
      }
    }
    assert.deepEqual(GONE.filter((n) => TOOL_TOPICS[n]), []);
  });

  it('are no tool of a knowledge base\'s sidebar conversation, nor in what it is told', async () => {
    const e = inboxEnv();
    const { tools } = await toolGrantsFor(e, KB_TARGET);
    assert.deepEqual(tools, ['computer', 'extraction_rules']);
    const seen = await turn({ e, target: KB_TARGET, tools: [...tools, 'ask_bots'] });
    assert.match(seen.sections['kb-chat'], /This conversation is on the page of kb-team-helix/);
    assert.match(seen.sections['kb-chat'], /the web \(web_search\) and your computer \(bash\)\./);
    asksNoBot(seen, 'kb-chat');
  });

  it('leave the switches and grants stored for them harmless: no tool, no switch, no count', async () => {
    const e = inboxEnv();
    assert.equal(isAgentTool('ask_bots'), false);
    // A thread whose team and channel had it on, and a grant of it: nothing of it.
    assert.deepEqual(await toolGrantsFor(e, TARGET), { tools: [], granted: [] });
    assert.equal((await toolSwitches(e, TARGET)).has('ask_bots'), false);
    // A customer's knowledge base, with teams that had it on.
    assert.deepEqual((await toolGrantsFor(e, {
      key: null, team: null, org: 'acme', owners: ['helix', 'edge'],
    })).tools, ['computer']);
    // An agent that still has it among its tools (a failed read keeps what it had) installs
    // nothing of it.
    const kept = await nextTools(e, async () => {
      throw new Error('D1 overloaded');
    }, { tools: ['ask_bots', 'resolve'], granted: [] });
    assert.deepEqual(kept.tools, ['ask_bots', 'resolve']);
    const ext = agentToolsExtension({
      env: e,
      name: THREAD,
      hasThread: true,
      target: async () => TARGET,
      verdicts: async () => new Map(),
    }, kept.tools);
    assert.deepEqual(ext.tools.map((t) => t.name), ['resolve_thread']);
    assert.deepEqual(ext.sections.map((s) => s.key), ['resolving']);
    // The knowledge base's page neither lists it nor switches it, and counts none.
    const call = async (method, path, body) => {
      const url = new URL(`http://localhost${path}`);
      const res = await quiet(() => kbAdmin(new Request(url, {
        method,
        ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
      }), e, url, BO));
      return { status: res.status, body: await res.json() };
    };
    const listed = await call('GET', '/api/kb/tools?repo=kb-team-helix');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.tools.filter((t) => t.tool === 'ask_bots'
      || t.names.some((n) => GONE.includes(n))), []);
    const put = await call('PUT', '/api/kb/tools', { tool: 'ask_bots', team: 'helix', enabled: false });
    assert.equal(put.status, 400);
    assert.equal(put.body.error, 'no such tool');
    const bases = await call('GET', '/api/kb');
    assert.deepEqual(bases.body.bases.map((b) => [b.repo, b.tools]), [['kb-team-helix', 0], ['kb-org-acme', 0]]);
    // What is stored stays as it was: a later migration may drop it.
    assert.deepEqual(e.DB.rows('SELECT scope, target, enabled FROM agent_tool_switches WHERE tool = \'ask_bots\' ORDER BY scope, target'), [
      { scope: 'channel', target: 'C1', enabled: 1 },
      { scope: 'team', target: 'edge', enabled: 1 },
      { scope: 'team', target: 'helix', enabled: 1 },
    ]);
  });
});
