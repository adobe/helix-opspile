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

// search_knowledge, the agents' search of the knowledge bases they may read
// (src/agent/kbsearch.js, src/kbsearch.js). Made-up teams, customers, people and texts only.

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { conceptVectorId, storeConcepts } from '../src/kbindex.js';
import { basesOf, cosine, PERSON_VECTORS } from '../src/kbsearch.js';
import { knowledgeText } from '../src/agent/kbsearch.js';
import { codemodeExtension } from '../src/agent/mcp.js';
import { opspileExtension } from '../src/agent/tools.js';
import { QUERY_PREFIX } from '../src/search.js';
import { d1 } from './d1.js';

const AT = '2026-10-22T10:00:00.000Z';
const THREAD = 'slack:E1:C1:1.1';

const concept = (type, title, body, more = '') => `---\ntype: ${type}\ntitle: ${title}\n${more}---\n\n${body}\n`;

// Helix is the agent's team, Shop a team its channel is shared with, Edge any other team; ACME
// the agent's customer, Umbrella another one; Ada and Bo two end users of an individual channel.
const FILES = {
  'kb-team-helix': {
    'playbooks/cdn-purge.md': concept('Playbook', 'CDN purge takes long', 'Check the TTL before you purge again.', 'description: What to check when a purge is slow.\n'),
  },
  'kb-team-shop': {
    'reference/checkout.md': concept('Reference', 'Checkout cache', 'Purge the checkout fragments by tag.'),
  },
  'kb-team-edge': {
    'playbooks/edge-purge.md': concept('Playbook', 'Purge at the edge', 'Edge only.'),
  },
  'kb-org-acme': {
    'sites/www.md': concept('Site', 'www', 'Goes live in March; purge the CDN after go-live.'),
  },
  'kb-org-umbrella': {
    'sites/www.md': concept('Site', 'Umbrella www', 'Umbrella purges by hand.'),
  },
  'kb-person-pada': {
    'projects/exports.md': concept('Project', 'Nightly exports', 'Ada purges the exports nightly.'),
  },
  'kb-person-pbo': {
    'projects/billing.md': concept('Project', 'Billing', 'Bo purges the billing records.'),
  },
};

/** What the index has: every concept's vector, the query's being [1, 0]. */
const unit = (score) => [score, Math.sqrt(1 - score * score)];
const SCORES = {
  'kb-team-helix|playbooks/cdn-purge.md': 0.82,
  'kb-team-shop|reference/checkout.md': 0.5,
  'kb-team-edge|playbooks/edge-purge.md': 0.55,
  'kb-org-acme|sites/www.md': 0.8,
  // More like the query than anything the agent may read: it never shows.
  'kb-org-umbrella|sites/www.md': 0.95,
  'kb-person-pada|projects/exports.md': 0.85,
  'kb-person-pbo|projects/billing.md': 0.97,
};

async function setup() {
  const DB = d1({
    teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'shop', name: 'Shop' }, { slug: 'edge', name: 'Edge' }],
  });
  DB.sqlite.exec(`INSERT INTO channel_teams (source, channel_id, team, added_at)
    VALUES ('slack', 'C1', 'shop', '${AT}'), ('portal', 'C1', 'shop', '${AT}')`);
  for (const [repo, files] of Object.entries(FILES)) {
    const [, kind, slug] = /^kb-(team|org|person)-(.+)$/.exec(repo);
    DB.sqlite.prepare(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
      VALUES (?, ?, ?, 'r', ?)`).run(repo, kind, slug, AT);
    // eslint-disable-next-line no-await-in-loop
    await storeConcepts({ DB }, repo, Object.entries(files).map(([path, text]) => ({ path, hash: `h-${path}`, text })));
  }
  DB.sqlite.exec("UPDATE kb_concepts SET embedded = 'e'");
  const vectors = new Map(await Promise.all(Object.entries(SCORES).map(async ([key, score]) => {
    const [repo, path] = key.split('|');
    const id = await conceptVectorId(repo, path);
    return [id, {
      id, values: unit(score), metadata: { type: 'kb', repo, path },
    }];
  })));
  const env = {
    DB,
    asked: [],
    filters: [],
    byId: [],
    AI: {
      async run(model, { text }) {
        env.asked.push(...text);
        return { data: text.map(() => [1, 0]) };
      },
    },
    // The worst index there could be: whatever the filter, every vector but the end users'
    // (which are under `person`, a number index) matches.
    CONTENT: {
      async query(vector, { filter }) {
        env.filters.push(filter);
        return {
          matches: [...vectors.values()].filter((v) => !v.metadata.repo.startsWith('kb-person-'))
            .map((v) => ({ id: v.id, score: cosine(vector, v.values), metadata: v.metadata })),
        };
      },
      async getByIds(ids) {
        env.byId.push(...ids);
        return ids.map((id) => vectors.get(id)).filter(Boolean);
      },
    },
  };
  return env;
}

const SHARED = {
  key: THREAD, team: 'helix', org: 'acme', source: 'slack', channelId: 'C1', follows: [], threads: [THREAD],
};
// Ada's thread in an individual channel of ACME's (src/individual.js).
const ADAS = {
  ...SHARED,
  source: 'portal',
  individual: {
    name: 'Ada Example', slug: 'pada', kb: 'kb-person-pada', accounts: [],
  },
};

/** search_knowledge of an agent of `target`: `{ text, value, error }`, or what it threw. */
function searcher(env, target) {
  const ext = opspileExtension({
    env, hasThread: true, target: async () => target, verdicts: async () => new Map(),
  });
  const tool = ext.tools.find((t) => t.name === 'search_knowledge');
  return async (args) => {
    try {
      const res = await tool.execute(args, { conversationId: 'c' });
      return {
        text: res.output.map((o) => o.text).join(''), value: res.structuredOutput, error: Boolean(res.isError),
      };
    } catch (e) {
      return { text: e.message, error: true, threw: true };
    }
  };
}

const found = (res) => res.value.hits.map((h) => `${h.repo} ${h.path}`);

describe('search_knowledge', () => {
  it('searches every knowledge base the agent reads, by their words, and no other customer\'s', async () => {
    const env = await setup();
    delete env.CONTENT;
    const search = searcher(env, SHARED);
    const res = await search({ query: 'purge' });
    assert.equal(res.error, false);
    assert.deepEqual(found(res).sort(), [
      'kb-org sites/www.md',
      'kb-team playbooks/cdn-purge.md',
      'kb-team-edge playbooks/edge-purge.md',
      'kb-team-shop reference/checkout.md',
    ]);
    assert.deepEqual(res.value.searched, ['kb-team', 'kb-org', 'kb-team-shop', 'kb-team-edge']);
    // It writes its own and the shared team's, and only reads the other team's.
    const writable = Object.fromEntries(res.value.hits.map((h) => [h.repo, h.writable]));
    assert.deepEqual(writable, {
      'kb-team': true, 'kb-org': true, 'kb-team-shop': true, 'kb-team-edge': false,
    });
    const best = res.value.hits[0];
    assert.deepEqual(best, {
      repo: 'kb-team',
      path: 'playbooks/cdn-purge.md',
      title: 'CDN purge takes long',
      type: 'Playbook',
      description: 'What to check when a purge is slow.',
      snippet: 'Check the TTL before you purge again.',
      matched: ['title', 'description', 'text'],
      score: 1.5,
      writable: true,
    });
    assert.ok(!/umbrella|kb-person/i.test(res.text), res.text);
    assert.match(res.text, /^4 concepts about "purge" in kb-team, kb-org, kb-team-shop and 1 other knowledge base, best first; git_read <repo> <path> reads one whole:\n\n1\. kb-team playbooks\/cdn-purge\.md: CDN purge takes long \(Playbook; matched title, description, text\)\n {3}What to check when a purge is slow\.\n {3}\| Check the TTL before you purge again\./);
  });

  it('finds them by meaning too, and drops what the index has of another customer', async () => {
    const env = await setup();
    const search = searcher(env, SHARED);
    // No concept has all of these words: only their meaning finds them.
    const res = await search({ query: 'who signs off on cache changes' });
    assert.deepEqual(env.asked, [`${QUERY_PREFIX}who signs off on cache changes`]);
    assert.deepEqual(res.value.hits.map((h) => [h.repo, h.path, h.matched, h.score]), [
      ['kb-team', 'playbooks/cdn-purge.md', ['topic'], 0.82],
      ['kb-org', 'sites/www.md', ['topic'], 0.8],
    ]);
    // The teams' at once, the agent's customer's; never another customer's.
    assert.deepEqual(env.filters, [
      { type: 'kb', team: { $in: ['helix', 'shop', 'edge'] } },
      { type: 'kb', org: 'acme' },
    ]);
    // No end user's knowledge base in a shared channel: none fetched by id.
    assert.deepEqual(env.byId, []);
  });

  it('searches the end user\'s knowledge base in an individual channel, never the customer\'s or another end user\'s', async () => {
    const env = await setup();
    const search = searcher(env, ADAS);
    let res = await search({ query: 'purge' });
    assert.deepEqual(res.value.searched, ['kb-team', 'kb-person', 'kb-team-shop', 'kb-team-edge']);
    assert.deepEqual(found(res).sort(), [
      'kb-person projects/exports.md',
      'kb-team playbooks/cdn-purge.md',
      'kb-team-edge playbooks/edge-purge.md',
      'kb-team-shop reference/checkout.md',
    ]);
    assert.ok(!/kb-org|billing|Umbrella/.test(res.text), res.text);
    // By meaning: Ada's concepts are fetched by id and compared; nobody else's.
    env.filters.length = 0;
    env.byId.length = 0;
    res = await search({ query: 'when do the exports run' });
    assert.deepEqual(res.value.hits.map((h) => [h.repo, h.path, h.matched, h.score]), [
      ['kb-person', 'projects/exports.md', ['topic'], 0.85],
      ['kb-team', 'playbooks/cdn-purge.md', ['topic'], 0.82],
    ]);
    assert.deepEqual(env.byId, [await conceptVectorId('kb-person-pada', 'projects/exports.md')]);
    assert.deepEqual(env.filters, [{ type: 'kb', team: { $in: ['helix', 'shop', 'edge'] } }]);
    // Asked for the customer's or another end user's by name, it knows neither.
    for (const repo of ['kb-org', 'kb-org-acme', 'kb-person-pbo', 'kb-org-umbrella']) {
      // eslint-disable-next-line no-await-in-loop
      res = await search({ query: 'purge', repo });
      assert.ok(res.threw, repo);
      assert.match(res.text, /^unknown repository/, repo);
    }
    // Before any end user wrote, there is no kb-person: the team's and the others' only.
    const nobody = {
      name: null, slug: null, kb: null, accounts: [],
    };
    res = await searcher(env, { ...ADAS, individual: nobody })({ query: 'purge' });
    assert.deepEqual(res.value.searched, ['kb-team', 'kb-team-shop', 'kb-team-edge']);
  });

  it('searches one knowledge base when asked, and only knowledge bases', async () => {
    const env = await setup();
    env.DB.sqlite.exec(`INSERT INTO agent_repos (url, scope, slug)
      VALUES ('https://github.com/example/site', 'org', 'acme')`);
    env.DB.sqlite.exec(`INSERT INTO repo_mirrors (url, repo, mirrored_at)
      VALUES ('https://github.com/example/site', 'gh-site', '${AT}')`);
    const search = searcher(env, SHARED);
    let res = await search({ query: 'purge', repo: 'kb-org' });
    assert.deepEqual(found(res), ['kb-org sites/www.md']);
    assert.deepEqual(res.value.searched, ['kb-org']);
    // By its own name too, as git_read takes it.
    res = await search({ query: 'purge', repo: 'kb-team-helix' });
    assert.deepEqual(found(res), ['kb-team playbooks/cdn-purge.md']);
    res = await search({ query: 'purge', repo: 'example/site' });
    assert.equal(res.error, true);
    assert.match(res.text, /^example\/site is no knowledge base: [^\n]*use git_grep in example\/site\.$/);
    res = await search({ query: 'purge', limit: 1 });
    assert.equal(res.value.hits.length, 1);
    res = await search({ query: ' ? ' });
    assert.deepEqual([res.error, res.text], [true, 'Say what you look for: a question, a sentence or a few words.']);
    // Nothing has its words, and nothing its meaning (an index without the concepts).
    delete env.CONTENT;
    res = await search({ query: 'nowhere-to-be-found' });
    assert.match(res.text, /^No concept about "nowhere-to-be-found" in kb-team, kb-org, kb-team-shop and 1 other knowledge base\. Try other words, or git_grep for an exact string\.$/);
  });

  it('is told the agent has no knowledge base, when it has none', () => {
    assert.equal(knowledgeText({ query: 'x', searched: [], hits: [] }), 'You have no knowledge base to search.');
  });

  it('gives a codemode script the hits, and the agent the guidance to search first', async () => {
    const env = await setup();
    const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const sandbox = new CodemodeSandbox();
    after(() => sandbox.close());
    registry.install(opspileExtension({
      env, hasThread: true, target: async () => SHARED, verdicts: async () => new Map(),
    }));
    registry.install(codemodeExtension(sandbox));
    const ctx = BACKGROUND_CONTEXT;
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
    const root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-model' } } });
    const code = `const r = await tools.search_knowledge({ query: 'purge', repo: 'kb-org' });
      text(r.hits.map((h) => h.repo + ' ' + h.path + ' ' + h.writable).join('\\n'));
      try {
        await tools.search_knowledge({ query: '?' });
      } catch (e) {
        text('refused: ' + e.message);
      }`;
    let system = '';
    let result = '';
    faux.setResponses([
      (context) => {
        system = context.messages.filter((m) => m.role === 'system')
          .map((m) => Object.values(m.sections || {}).join('\n\n') || m.content).join('\n');
        return fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' });
      },
      (context) => {
        result = context.messages.at(-1).content.map((c) => c.text).join('');
        return fauxAssistantMessage('done');
      },
    ]);
    const sub = await root.submit({ type: 'input', content: 'New message in the thread' }, ctx);
    assert.equal((await sub.wait(ctx)).status, 'done');
    await harness.close(ctx);
    assert.match(result, /kb-org sites\/www\.md true/);
    assert.match(result, /refused: Say what you look for/);
    assert.match(system, /- Look things up: the knowledge bases first, with search_knowledge, [^\n]*; git_grep is for an exact string/);
    assert.match(system, /<codemode>\nTools scripts can call[\s\S]*`search_knowledge`/);
  });
});

describe('knowledge search: the knowledge bases asked for', () => {
  it('are those that exist, in the order asked', async () => {
    const env = await setup();
    assert.deepEqual(await basesOf(env, ['kb-org-acme', 'kb-nope', 'kb-team-helix', 'kb-org-acme']), [
      {
        repo: 'kb-org-acme', kind: 'org', slug: 'acme', name: 'acme',
      },
      {
        repo: 'kb-team-helix', kind: 'team', slug: 'helix', name: 'helix',
      },
    ]);
    assert.deepEqual(await basesOf(env, []), []);
  });

  it('compares an end user\'s vectors as the index does, so many at most', () => {
    assert.equal(Math.round(cosine([1, 0], unit(0.85)) * 1000) / 1000, 0.85);
    assert.equal(cosine([0, 0], [1, 0]), 0);
    assert.ok(PERSON_VECTORS >= 20);
  });
});
