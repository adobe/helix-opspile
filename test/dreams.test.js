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

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import {
  createRegistry, defineExtension, defineTool, Harness, MemoryStorage,
} from '@earendil-works/pi-durable';
import {
  dueDreams, MAX_DREAM_MS, QUIET_MS, runDreams, STARTS_PER_RUN, sweepDreams,
} from '../src/dreams.js';
import { experimentDrafts } from '../src/cogs/report.js';
import {
  armOf, armTags, assignedArm, DREAM, unitOf,
} from '../src/experiments.js';
import {
  dream, dreamOf, dreamPin, dreamPrompt, dreamsOf, dreamState, pinOf,
} from '../src/agent/dream.js';
import { d1 } from './d1.js';

// Made-up customer slugs and channel ids only.
const slugs = Array.from({ length: 400 }, (_, i) => `acme-${i}`);
const NOW = Date.parse('2026-11-25T12:00:00Z');
const DREAMING = slugs.filter((s) => armOf(DREAM, s, NOW).id === 'dream');
const AWAKE = slugs.filter((s) => armOf(DREAM, s, NOW).id === 'off');
const ENV = {
  AGENT_MODEL: 'made-up',
  AGENT_BASE_URL: 'https://made-up.example',
  BEDROCK_API_KEY: 'made-up',
};
const iso = (ms) => new Date(ms).toISOString();
const HOUR = 3600000;
const ctx = BACKGROUND_CONTEXT;
const MODEL_REF = { provider: 'faux', modelId: 'faux-model' };

/** The knowledge-base agents, as the Worker reaches them, answering with `answers`. */
function fakeAgents(answers = {}) {
  const calls = [];
  return {
    calls,
    idFromName: (name) => name,
    get: (name) => ({
      // eslint-disable-next-line no-underscore-dangle
      __unsafe_ensureInitialized: async () => {},
      dream: async (note) => {
        calls.push([name, 'dream', note]);
        return answers.dream ? answers.dream(note) : { ok: true, accepted: true };
      },
      dreamState: async (q) => {
        calls.push([name, 'dreamState', q]);
        return answers.dreamState ? answers.dreamState(q) : { state: 'running' };
      },
    }),
  };
}

/** A customer with a channel quiet since `at` (ms), its kb-org with `entries` concepts. */
function customer(DB, org, at, { entries = 12, channel = `C-${org}`, on = true } = {}) {
  DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      kind, path, last_at, any_at, updated_at)
    VALUES (?, 'slack', 'E1', ?, '1', ?, 'helix', 'channel', 'p', ?, ?, ?)`)
    .run(`slack:E1:${channel}:1`, channel, org, iso(at), iso(at), iso(at));
  DB.sqlite.prepare(`INSERT INTO knowledge_bases (repo, kind, slug, created_at, entries)
    VALUES (?, 'org', ?, ?, ?) ON CONFLICT DO NOTHING`).run(`kb-org-${org}`, org, iso(at), entries);
  if (on) {
    DB.sqlite.prepare(`INSERT INTO agent_channels (channel_id, enabled, changed_by, changed_at)
      VALUES (?, 1, 'Bo', ?) ON CONFLICT DO NOTHING`).run(channel, iso(at));
  }
}

const envOf = (DB, agents = fakeAgents()) => ({ ...ENV, DB, AGENTS: agents });

describe('the dream experiment', () => {
  it('splits the customers, not the threads, and tags their agents\' use with the arm', () => {
    assert.ok(Math.abs(DREAMING.length - AWAKE.length) < 60, `${DREAMING.length} ${AWAKE.length}`);
    assert.equal(unitOf(DREAM, { name: 'slack:E1:C1:1', org: 'acme-1' }), 'acme-1');
    const org = DREAMING[0];
    assert.match(armTags('slack:E1:C1:1', NOW, ENV, {}, org), /#dream=dream/);
    assert.match(armTags(`kb:helix:${org}`, NOW, ENV, {}, org), /#dream=dream/);
    assert.match(armTags('slack:E1:C1:1', NOW, ENV, {}, AWAKE[0]), /#dream=off/);
    assert.doesNotMatch(armTags('slack:E1:C1:1', NOW, ENV), /dream/);
    assert.doesNotMatch(armTags('slack:E1:C1:1', Date.parse(DREAM.until), ENV, {}, org), /dream/);
  });

  it('counts a customer\'s drafts in its arm', async () => {
    const DB = d1();
    const draft = iso(NOW);
    for (const [org, action] of [[DREAMING[0], 'saved'], [DREAMING[0], 'sent'], [AWAKE[0], 'saved']]) {
      DB.sqlite.prepare(`INSERT INTO draft_events (thread, draft, version, action, by_agent, origin_agent,
          org, team, at) VALUES (?, ?, ?, ?, 0, 1, ?, 'helix', ?)`)
        .run(`slack:E1:C-${org}:1`, draft, draft, action, org, draft);
    }
    const drafts = await experimentDrafts({ DB }, { from: '2026-11-25', to: '2026-11-25' });
    assert.equal(drafts.dream.dream.started, 1);
    assert.equal(drafts.dream.dream.sent, 1);
    assert.equal(drafts.dream.off.started, 1);
    assert.equal(assignedArm(DREAM, DREAMING[0]).id, 'dream');
  });
});

describe('dreams', () => {
  it('is due for a quiet customer in the arm, with a knowledge base and an agent', async () => {
    const DB = d1();
    const [quiet, busy, small, off, old] = DREAMING;
    customer(DB, quiet, NOW - QUIET_MS - HOUR);
    customer(DB, busy, NOW - HOUR);
    customer(DB, small, NOW - QUIET_MS - HOUR, { entries: 2 });
    customer(DB, off, NOW - QUIET_MS - HOUR, { on: false });
    customer(DB, old, NOW - 30 * 24 * HOUR);
    customer(DB, AWAKE[0], NOW - QUIET_MS - HOUR);
    assert.deepEqual(await dueDreams({ ...ENV, DB }, NOW), [{
      org: quiet, team: 'helix', quietSince: iso(NOW - QUIET_MS - HOUR), entries: 12,
    }]);
  });

  it('starts once per quiet spell, asks the customer\'s knowledge-base agent, and spreads them out', async () => {
    const DB = d1();
    const quiet = DREAMING.slice(0, STARTS_PER_RUN + 1);
    quiet.forEach((org, i) => customer(DB, org, NOW - QUIET_MS - (i + 1) * HOUR));
    const agents = fakeAgents();
    assert.deepEqual(await runDreams(envOf(DB, agents), NOW), {
      open: 0, ended: 0, submitted: 0, started: STARTS_PER_RUN,
    });
    const asked = quiet.slice(-STARTS_PER_RUN).reverse().map((org) => [`kb:helix:${org}`, 'dream']);
    assert.deepEqual(agents.calls.map(([name, what]) => [name, what]), asked);
    const rows = DB.rows('SELECT org, submitted_at, entries_before FROM kb_dreams ORDER BY id');
    assert.ok(rows.every((r) => r.submitted_at && r.entries_before === 12));
    // The next run asks the open ones and starts the last.
    const later = NOW + 20 * 60000;
    assert.equal((await runDreams(envOf(DB, agents), later)).started, 1);
    assert.equal(DB.rows('SELECT org FROM kb_dreams').length, STARTS_PER_RUN + 1);
    // No new message: no new dream, also once they ended.
    DB.sqlite.exec(`UPDATE kb_dreams SET ended_at = '${iso(later)}', outcome = 'done'`);
    assert.equal((await runDreams(envOf(DB, agents), later + HOUR)).started, 0);
    // A message, and eight quiet hours after it: the next dream.
    DB.sqlite.prepare('UPDATE threads SET last_at = ?, any_at = ? WHERE org = ?')
      .run(iso(later + HOUR), iso(later + HOUR), quiet[0]);
    assert.equal((await runDreams(envOf(DB, agents), later + 2 * HOUR + QUIET_MS)).started, 1);
  });

  it('ends a dream that settled, asks again one not taken, and gives up after a while', async () => {
    const DB = d1();
    const [a, b, c] = DREAMING;
    // Started in this order, the longest quiet first: dreams 1, 2 and 3.
    [a, b, c].forEach((org, i) => customer(DB, org, NOW - QUIET_MS - (3 - i) * HOUR));
    let refuse = true;
    const agents = fakeAgents({
      dream: ({ id }) => (refuse && id === 2 ? { error: 'missing AGENT_MODEL' } : { ok: true }),
      dreamState: ({ id }) => (id === 1
        ? { state: 'settled', status: 'done', note: 'Merged two.' } : { state: 'running' }),
    });
    await runDreams(envOf(DB, agents), NOW);
    const taken = 'SELECT id, submitted_at IS NOT NULL AS taken, error FROM kb_dreams ORDER BY id';
    assert.deepEqual(DB.rows(taken), [
      { id: 1, taken: 1, error: null },
      { id: 2, taken: 0, error: 'missing AGENT_MODEL' },
      { id: 3, taken: 1, error: null },
    ]);
    refuse = false;
    DB.sqlite.exec(`UPDATE knowledge_bases SET entries = 9 WHERE slug = '${a}'`);
    assert.deepEqual(await sweepDreams(envOf(DB, agents), NOW + 20 * 60000), {
      open: 2, ended: 1, submitted: 1,
    });
    const ended = 'SELECT id, outcome, note, entries_after, error FROM kb_dreams WHERE ended_at IS NOT NULL';
    assert.deepEqual(DB.rows(ended), [
      {
        id: 1, outcome: 'done', note: 'Merged two.', entries_after: 9, error: null,
      },
    ]);
    assert.deepEqual(await sweepDreams(envOf(DB, agents), NOW + MAX_DREAM_MS + 1), {
      open: 0, ended: 2, submitted: 0,
    });
    assert.deepEqual(DB.rows('SELECT outcome FROM kb_dreams ORDER BY id').map((r) => r.outcome), [
      'done', 'timeout', 'timeout',
    ]);
  });

  it('does nothing without agents', async () => {
    assert.deepEqual(await runDreams({ DB: d1() }, NOW), { skipped: 'agents off' });
  });
});

/** A knowledge-base agent as far as dreams go: its storage, and pi (faux) behind its harness. */
async function kbAgent(name = 'kb:helix:acme-1', { env = ENV } = {}) {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const kept = new Map();
  const hold = {};
  let pi;
  const agent = {
    name,
    env,
    kept,
    faux,
    hold,
    submitted: [],
    ctx: {
      storage: {
        get: async (k) => kept.get(k),
        put: async (k, v) => {
          kept.set(k, v);
        },
        delete: async (k) => kept.delete(k),
      },
    },
    syncTools: async () => {},
    syncMcp: async () => {},
    // agents/harness/pi's, as far as dreams use it.
    harness: {
      pi: async () => pi,
      sessions: {
        async create({ init } = {}) {
          const c = await pi.createConversation({
            ownership: { kind: 'ownerless' }, agent: { model: MODEL_REF }, ...(init ? { init } : {}),
          }, ctx);
          return { id: String(c.id) };
        },
      },
      async submit(input, options) {
        agent.submitted.push([input, options]);
        const c = await pi.conversation(Number(options.session), ctx);
        const known = await pi.commit(
          (tx) => tx.submissionByRequest(c.id, options.operationId),
          ctx,
        );
        await c.submit({
          type: 'input', content: input, requestId: options.operationId, whenBusy: options.whenBusy,
        }, ctx);
        return { accepted: !known };
      },
    },
  };
  const tools = defineExtension({
    name: 'test-kb',
    tools: [defineTool({
      name: 'kb_write',
      description: 'Writes a knowledge base',
      parameters: { type: 'object', properties: { kb: { type: 'string' } } },
      async execute(args, api) {
        const dreamt = await dreamOf(agent, api.conversationId);
        const pin = await pinOf(agent, api.conversationId, async () => null);
        return { output: [{ type: 'text', text: `wrote ${args.kb} (dream ${dreamt}, pin ${pin})` }] };
      },
    }), defineTool({
      name: 'wait',
      description: 'Holds the run',
      parameters: { type: 'object', properties: {} },
      async execute() {
        await hold.until;
        return { output: [{ type: 'text', text: 'held' }] };
      },
    })],
  });
  const registry = createRegistry();
  registry.install(tools);
  registry.install(dreamsOf(agent).extension);
  pi = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  agent.close = () => pi.close(ctx);
  return agent;
}

const call = (name, args) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });

/** Where dream `id` of `agent` stands, once it settled. */
async function settledState(agent, id) {
  for (let i = 0; i < 400; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const s = await dreamState(agent, { id });
    if (s.state === 'settled') {
      return s;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error(`dream ${id} did not settle`);
}

/** The tool results of conversation `session`. */
async function resultsOf(agent, session) {
  const c = await (await agent.harness.pi()).conversation(Number(session), ctx);
  return (await c.context(ctx)).entries.filter((e) => e.kind === 'pi.tool-result')
    .map((e) => e.model[0].content.map((x) => x.text).join(''));
}

describe('a knowledge-base agent dreaming', () => {
  it('is told the OKF dream, in the tools and layout of its knowledge bases', () => {
    // pi-durable-extras' okfDreamPrompt, with kb_write, git_ls, git_grep and git_read, and LAYOUT's
    // rules (src/agent/okf.js).
    assert.equal(dreamPrompt('2026-11-25'), "It is 2026-11-25, and nothing has been posted in this customer's channels for eight hours: time to dream. Review kb-org, the customer's knowledge base, and make it a more concise picture of what we know, without losing anything that is known. It is an Open Knowledge Format (OKF) bundle: one concept per markdown file, its frontmatter's `type` required, `index.md` and `log.md` reserved. kb-org is the only knowledge base you can write here; nobody waits for an answer.\n\n1. Orient: read its index.md, and list every concept (git_ls kb-org, recursive).\n2. Look for overlap: concepts about the same thing (a site, an issue, a person, a decision) under different names or in different directories; facts repeated across concepts; concepts that contradict each other; concepts outside the directory of their type; and people with more than one Contact. git_grep finds a name across concepts; read the candidates before you change them (git_read).\n3. Consolidate: merge each set of duplicates into one concept, at the path its type belongs to, and delete the others. Keep every `sources` entry, footnote and alias of what you merge, give the merged concept its `type`, and fix the links that pointed at what moved: git_grep for its path finds them. Where concepts disagree, keep what the newest dated source says and note the older claim as superseded, with its date; where you cannot tell which is right, keep both, each with its footnote, and add `> CONFLICT <date>: <what disagrees>` to each concept involved. Turn relative dates (\"last week\") into dates where the source shows when it was said. Split a concept that is about unrelated things.\n4. Prune: say once what a concept says twice; leave out nothing that is said once.\n5. Check: link each orphan, a concept no other concept links to (git_grep finds its path in no other concept), from the concepts it belongs with, or merge it into one. Leave a concept past its `stale_after` as it is, and name it when you end. kb_write refuses a concept that is not well-formed, and says why: fix it and write it again.\n\nNever change `verified`, least of all a `human:` one, nor a raw source, nor anything under `references/`. Do not add anything that is not in the knowledge bases already, and look nothing up elsewhere. Write with kb_write, with `base` for each file you change or delete: one kb_write per merge or move (up to 20 files each), the merged concept and the ones it replaces together, its message saying what was merged into what. Give `shorten: true` with a change that leaves much less of its file on purpose (a concept condensed, or split into others), or kb_write refuses it. kb_write writes index.md and log.md, and stamps `generated`, for you. Leave stack.md and systemprompt.md alone. If kb-org is concise already, change nothing. End with one to three sentences of plain text: what you merged, moved and deleted, which concepts you marked CONFLICT, and which are stale.");
  });

  it('dreams in a session of its own, pinned to kb-org, the same one when asked again', async () => {
    const agent = await kbAgent();
    const now = new Date('2026-11-25T12:00:00Z');
    agent.faux.setResponses([
      call('kb_write', { kb: 'team' }), call('kb_write', { kb: 'org' }), fauxAssistantMessage('Merged two contacts.'),
    ]);
    assert.deepEqual(await dream(agent, { id: 7, now }), { ok: true, accepted: true });
    assert.deepEqual(await settledState(agent, 7), { state: 'settled', status: 'done', note: 'Merged two contacts.' });
    assert.deepEqual(await dream(agent, { id: 7, now }), { ok: true, accepted: false });
    // Submitted once: asked again, it is the same dream.
    assert.equal(agent.submitted.length, 1);
    const [[input, options]] = agent.submitted;
    assert.equal(input, dreamPrompt('2026-11-25'));
    assert.deepEqual(options, { operationId: 'dream:7', session: options.session, whenBusy: 'followUp' });
    const [refused, written] = await resultsOf(agent, options.session);
    assert.match(refused, /Tool call blocked: This dream goes to kb-org only: kb-team cannot be written here\. Nothing was written\./);
    assert.equal(written, 'wrote org (dream 7, pin org)');
    assert.equal(await dreamOf(agent, options.session), '7');
    assert.equal(await dreamOf(agent, '1'), null);
    assert.equal(await dreamOf(agent, null), null);
    // A seed's pin first; a thread's agent has no dreams to ask.
    assert.equal(await pinOf(agent, options.session, async () => 'team'), 'team');
    assert.equal(await pinOf({ ...agent, name: 'slack:E1:C1:1' }, options.session, async () => null), null);
    assert.equal(await dreamOf({ ...agent, name: 'slack:E1:C1:1' }, options.session), null);
    // Nothing written in its storage: the dream is pi's.
    assert.deepEqual([...agent.kept.keys()], []);
    await agent.close();
  });

  it('is only a knowledge-base agent\'s, with a model', async () => {
    const thread = await kbAgent('slack:E1:C1:1');
    assert.match((await dream(thread, { id: 1 })).error, /knowledge-base agent/);
    assert.deepEqual(await dream(thread, {}), { error: 'no dream' });
    const agent = await kbAgent('kb:helix:acme-1', { env: {} });
    assert.match((await dream(agent, { id: 1 })).error, /missing/);
    await thread.close();
    await agent.close();
  });

  it('says where a dream stands', async () => {
    const agent = await kbAgent();
    assert.deepEqual(await dreamState(agent, { id: 7 }), { state: 'unknown' });
    assert.deepEqual(await dreamState(agent, {}), { state: 'unknown' });
    let release;
    agent.hold.until = new Promise((resolve) => {
      release = resolve;
    });
    agent.faux.setResponses([call('wait', {}), fauxAssistantMessage('Held.')]);
    await dream(agent, { id: 7 });
    // eslint-disable-next-line no-await-in-loop
    for (let i = 0; i < 400 && (await dreamState(agent, { id: 7 })).state !== 'running'; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
    }
    assert.deepEqual(await dreamState(agent, { id: 7 }), { state: 'running' });
    release();
    assert.deepEqual(await settledState(agent, 7), { state: 'settled', status: 'done', note: 'Held.' });
    // A dream the model cannot answer settles unanswered, with pi's reason.
    agent.faux.setResponses([fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'refused' })]);
    await dream(agent, { id: 8 });
    const failed = await settledState(agent, 8);
    assert.equal(failed.status, 'unanswered');
    assert.equal(typeof failed.reason, 'string');
    assert.equal(failed.note, null);
    await agent.close();
  });

  it('goes on with a dream started before, in the session it had', async () => {
    const agent = await kbAgent();
    const pi = await agent.harness.pi();
    // As the code before kept it: the pin and the pointers in storage, nothing in pi's doc.
    const { id: session } = await agent.harness.sessions.create();
    agent.kept.set(`seed-pin:${session}`, 'org');
    agent.kept.set(`dream-of:${session}`, '9');
    agent.kept.set('dream-session:9', session);
    agent.faux.setResponses([fauxAssistantMessage('Merged the purge pages.')]);
    const c = await pi.conversation(Number(session), ctx);
    await (await c.submit({ type: 'input', content: dreamPrompt('2026-11-24'), requestId: 'dream:9' }, ctx)).wait(ctx);
    let commits = 0;
    const commit = pi.commit.bind(pi);
    pi.commit = (...args) => {
      commits += 1;
      return commit(...args);
    };
    assert.deepEqual(await dreamState(agent, { id: 9 }), { state: 'settled', status: 'done', note: 'Merged the purge pages.' });
    // Recorded once: its pointer is gone, and asked again it reads, and records nothing.
    assert.equal(agent.kept.get('dream-session:9'), undefined);
    assert.equal(agent.kept.get(`dream-of:${session}`), '9');
    const before = commits;
    assert.equal((await dreamState(agent, { id: 9 })).state, 'settled');
    assert.equal(commits - before, 1);
    assert.deepEqual(await dream(agent, { id: 9 }), { ok: true, accepted: false });
    assert.equal(agent.submitted.length, 0);
    assert.equal(await dreamOf(agent, session), '9');
    // One whose prompt never went in is started there now.
    const { id: other } = await agent.harness.sessions.create();
    agent.kept.set('dream-session:10', other);
    const now = new Date('2026-11-25T12:00:00Z');
    assert.deepEqual(await dreamState(agent, { id: 10, now }), { state: 'unknown' });
    agent.faux.setResponses([fauxAssistantMessage('Nothing to merge.')]);
    assert.deepEqual(await dream(agent, { id: 10, now }), { ok: true, accepted: true });
    assert.deepEqual(agent.submitted.map(([text, o]) => [text, o.session]), [[dreamPrompt('2026-11-25'), other]]);
    assert.equal((await settledState(agent, 10)).note, 'Nothing to merge.');
    assert.equal(await dreamOf(agent, other), '10');
    await agent.close();
  });

  it('refuses kb_write to anything but kb-org, and lets everything else run', () => {
    assert.equal(dreamPin({ name: 'kb_write', arguments: { kb: 'org' } }), true);
    assert.equal(dreamPin({ name: 'kb_write', arguments: { kb: 'kb-org' } }), true);
    assert.match(dreamPin({ name: 'kb_write', arguments: { kb: 'kb-team-other' } }), /kb-team-other cannot be written here/);
    assert.match(dreamPin({ name: 'kb_write', arguments: {} }), /kb-org only: that cannot be written here/);
    assert.match(dreamPin({ name: 'kb_write' }), /that cannot be written/);
    assert.equal(dreamPin({ name: 'git_read', arguments: { repo: 'kb-team' } }), true);
  });
});
