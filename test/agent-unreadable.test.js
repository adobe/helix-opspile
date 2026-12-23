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

// What an agent is told of a knowledge base that cannot be read (src/agent/repos.js tryRead): not
// that it is empty, in its prompt and by its tools, and that nothing is written over it.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { writeKnowledge } from '../src/agent/kbwrite.js';
import { readText } from '../src/agent/repos.js';
import { opspileExtension } from '../src/agent/tools.js';
import { stackFile } from '../src/stack.js';
import { d1 } from './d1.js';
import { fakeRepo, quiet, unreadable } from './fakes.js';
import { gitServer, hasGit } from './git-server.js';

// Made-up teams, customers and systems only.
const DRAWING = {
  summary: 'ACME runs its site on Edge Delivery.',
  parts: [{ layer: 'site', name: 'Edge Delivery', tech: 'eds' }],
  flows: [],
};
const FILES = {
  'index.md': '# ACME\n\n- [www](sites/www.md) (Site)\n',
  'stack.md': stackFile(DRAWING),
};

const artifacts = (repos) => ({
  async get(name) {
    if (!repos[name]) {
      throw Object.assign(new Error('Repository not found.'), { code: 'NOT_FOUND', numericCode: 10200 });
    }
    return fakeRepo(repos[name]);
  },
});

/** The agent's extension over `ARTIFACTS`, its sections and tools by name. */
function agentOn(ARTIFACTS) {
  const env = { DB: d1({ teams: [{ slug: 'helix', name: 'Helix' }] }), ARTIFACTS, AGENT_MODEL: 'faux-model' };
  const ext = opspileExtension({
    env,
    hasThread: false,
    target: async () => ({
      key: null, team: 'helix', org: 'acme', orgName: 'ACME', threads: [],
    }),
    verdicts: async () => new Map(),
  });
  return {
    ext,
    env,
    section: (key) => ext.sections.find((s) => s.key === key).render({ conversationId: 'c' }),
    async call(name, args) {
      const res = await ext.tools.find((t) => t.name === name).execute(args, { conversationId: 'c' });
      return { text: res.output.map((o) => o.text).join(''), error: Boolean(res.isError) };
    },
  };
}

/** Runs `fn` with what it logs as an error kept: `[result, lines]`. */
async function logged(fn) {
  const lines = [];
  const { error } = console;
  console.error = (line) => lines.push(JSON.parse(line));
  try {
    return [await fn(), lines];
  } finally {
    console.error = error;
  }
}

const UNREAD = /could not be read just now\. That does not mean/i;

describe('the prompt of an agent whose knowledge base cannot be read', () => {
  it('says so of that knowledge base and its drawing, and logs each read once', async () => {
    const a = agentOn(unreadable(artifacts({
      'kb-team-helix': { 'index.md': '# Helix' }, 'kb-org-acme': FILES,
    }), ['kb-org-acme']));
    const line = {
      route: 'agent', kb: 'read', repo: 'kb-org-acme', error: 'An internal error occurred.',
    };
    const [knowledge, first] = await logged(() => a.section('knowledge'));
    assert.match(knowledge, /## kb-team: [^\n]*\n# Helix\n\n## kb-org: [^\n]*\n\(Could not be read just now\. That does not mean it is empty: do not write it anew/);
    assert.doesNotMatch(knowledge, /empty so far/);
    assert.deepEqual(first, [line]);
    const [stack, second] = await logged(() => a.section('stack-drawing'));
    assert.match(stack, /^kb-org's stack\.md could not be read just now\. That does not mean there is no drawing: do not draw it anew/);
    assert.doesNotMatch(stack, /no stack\.md yet/);
    assert.deepEqual(second, [line]);
  });

  it('says empty of an empty repository, one without the file and one that does not exist', async () => {
    for (const org of [{}, { 'notes.md': 'x' }, undefined]) {
      const a = agentOn(artifacts({ 'kb-team-helix': {}, ...(org ? { 'kb-org-acme': org } : {}) }));
      // eslint-disable-next-line no-await-in-loop
      const [said, lines] = await logged(async () => [await a.section('knowledge'), await a.section('stack-drawing')]);
      assert.match(said[0], /## kb-org: [^\n]*\n\(empty so far\)$/);
      assert.equal(said[1], 'kb-org has no stack.md yet.');
      assert.deepEqual(lines, []);
    }
  });

  it('has the knowledge base again with the first request after it is back', async () => {
    const working = artifacts({ 'kb-team-helix': {}, 'kb-org-acme': FILES });
    const a = agentOn(unreadable(working, ['kb-org-acme']));
    const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(a.ext);
    const storage = new MemoryStorage();
    const harness = await Harness.open(storage, { models, registry }, BACKGROUND_CONTEXT);
    const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: 'faux', modelId: 'faux-model' } } });
    // The sections in effect at a request: each system message patches those before it.
    const turn = async () => {
      let shown;
      faux.setResponses([(context) => {
        shown = Object.assign({}, ...context.messages.filter((m) => m.role === 'system').map((m) => m.sections));
        return fauxAssistantMessage('done');
      }]);
      const sub = await root.submit({ type: 'input', content: 'A message' }, BACKGROUND_CONTEXT);
      assert.equal((await sub.wait(BACKGROUND_CONTEXT)).status, 'done');
      return shown;
    };
    try {
      const during = await quiet(turn);
      assert.match(during.knowledge, UNREAD);
      assert.match(during['stack-drawing'], UNREAD);
      a.env.ARTIFACTS = working;
      const after = await turn();
      assert.match(after.knowledge, /\[www\]\(sites\/www\.md\)/);
      assert.match(after['stack-drawing'], /the base for draw_stack\): 1 parts/);
      assert.doesNotMatch(after.knowledge + after['stack-drawing'], UNREAD);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
});

describe('the git tools on a repository that cannot be read', () => {
  const CALLS = [
    ['git_ls', { repo: 'kb-org' }],
    ['git_read', { repo: 'kb-org', path: 'index.md' }],
    ['git_grep', { repo: 'kb-org', pattern: 'www' }],
    ['git_log', { repo: 'kb-org' }],
  ];

  it('name it, say that it is not known to be empty, and why', async () => {
    const a = agentOn(unreadable(artifacts({ 'kb-org-acme': FILES }), ['kb-org-acme']));
    for (const [name, args] of CALLS) {
      // eslint-disable-next-line no-await-in-loop
      const res = await quiet(() => a.call(name, args));
      assert.equal(res.error, true, name);
      assert.match(res.text, /^kb-org could not be read just now \(An internal error occurred\.\)\. This does not mean that it is empty/, name);
    }
  });

  it('say of one that does not exist that there is none yet', async () => {
    const a = agentOn(artifacts({}));
    for (const [name, args] of CALLS) {
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await a.call(name, args), { text: 'there is no repository kb-org yet', error: true }, name);
    }
  });

  it('do not take a failed read of a version for one that is gone', async () => {
    const hash = 'a'.repeat(40);
    const args = { repo: 'kb-org', path: 'index.md', hash };
    const gone = agentOn(artifacts({ 'kb-org-acme': FILES }));
    assert.match((await gone.call('git_read', args)).text, /^no version aaaaaaaaaaaa of index\.md/);
    const down = agentOn({
      get: async () => ({
        async readBlob() {
          throw new Error('An internal error occurred.');
        },
      }),
    });
    assert.match((await quiet(() => down.call('git_read', args))).text, /^kb-org could not be read just now/);
  });
});

describe('draw_stack when the drawing there is cannot be read', { skip: !hasGit() && 'git is not installed' }, () => {
  it('writes nothing, with a base or without', async () => {
    const srv = await gitServer();
    try {
      srv.create('kb-org-acme');
      const options = { message: 'm', by: 'opspile-agent/m', logEntry: 'e' };
      const env = { DB: d1(), ARTIFACTS: srv.artifacts };
      const content = stackFile({ ...DRAWING, notes: 'Ada asks about the CDN.' });
      await quiet(() => writeKnowledge(env, 'kb-org-acme', [{ path: 'stack.md', content }], options));
      const head = srv.head('kb-org-acme');
      const { hash } = await readText(env, 'kb-org-acme', 'stack.md');

      // The read fails once, so a write right after it would go through, without the notes.
      for (const base of [undefined, hash]) {
        const a = agentOn(unreadable(srv.artifacts, ['kb-org-acme'], 1));
        // eslint-disable-next-line no-await-in-loop
        const res = await quiet(() => a.call('draw_stack', { ...DRAWING, summary: 'Anew.', ...(base ? { base } : {}) }));
        assert.equal(res.error, true);
        assert.match(res.text, /kb-org could not be read just now .* Nothing was written\.$/);
        assert.equal(srv.head('kb-org-acme'), head);
      }

      // And the write itself creates no file over one that is there (draw_stack's, without a base).
      const over = await quiet(() => writeKnowledge(env, 'kb-org-acme', [{
        path: 'stack.md', content: stackFile(DRAWING), base: null, create: true,
      }], options));
      assert.match(over.conflict, /^stack\.md already exists/);
      assert.equal(srv.head('kb-org-acme'), head);
    } finally {
      await srv.close();
    }
  });
});
