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

// Decisions the cron prepares for the Topics page (docs/models/TopicDecision.tla). Made-up teams,
// customers, technologies, threads and text only.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import {
  createRegistry, defineExtension, defineTool, Harness, MemoryStorage,
} from '@earendil-works/pi-durable';
import { d1 } from './d1.js';
import {
  balanceProposals, catalogProposals, catalogWrites, decideProposal, DECISIONS_PER_RUN,
  dueDecisions, MAX_DECISION_MS, preparedDecisions, RETRY_MS, runDecisions, sameProposal,
  startDecision, sweepDecisions,
} from '../src/topicdecisions.js';
import {
  checkDecision, decisionOf, decisionPin, decisionPrompt, decisionReads, decisionsOf,
  proposalThreads, recordDecision, topicDecision, topicDecisionExtension, topicDecisionState,
} from '../src/agent/topicdecision.js';
import { parseEntry } from '../src/catalog.js';

const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const ENV = {
  AGENT_MODEL: 'made-up',
  AGENT_BASE_URL: 'https://made-up.example',
  BEDROCK_API_KEY: 'made-up',
};
const ctx = BACKGROUND_CONTEXT;

/** The knowledge-base agents, as the Worker reaches them, answering with `answers`. */
function fakeAgents(answers = {}) {
  const calls = [];
  return {
    calls,
    idFromName: (name) => name,
    get: (name) => ({
      // eslint-disable-next-line no-underscore-dangle
      __unsafe_ensureInitialized: async () => {},
      topicDecision: async (note) => {
        calls.push([name, 'topicDecision', note]);
        return answers.topicDecision ? answers.topicDecision(note) : { ok: true, accepted: true };
      },
      topicDecisionState: async (q) => {
        calls.push([name, 'topicDecisionState', q]);
        return answers.topicDecisionState ? answers.topicDecisionState(q) : { state: 'running' };
      },
    }),
  };
}

const envOf = (DB, agents = fakeAgents()) => ({ ...ENV, DB, AGENTS: agents });

/** A thread of a customer, in a channel (`C9` is an individual one). */
function thread(DB, key, { org = 'acme', channel = 'C1', title = `About ${key}` } = {}) {
  DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      kind, path, last_at, updated_at, title)
    VALUES (?, 'portal', 'T1', ?, '1', ?, 'edge', 'channel', 'p', ?, 'x', ?)`)
    .run(key, channel, org, iso(NOW), title);
}

/**
 * The catalog: edge's Product `vendorco/sites` with a Feature `vendorco/sites/delivery`, and the
 * threads of map 7's proposals (a part of the Feature, and a cluster all about the Product).
 */
function catalog(DB, { map = 7, keys = ['t1', 't2', 't3', 't4'], description = 'the delivery of sites' } = {}) {
  DB.sqlite.exec(`INSERT OR IGNORE INTO orgs (slug, name, updated_at) VALUES ('acme', 'Acme Rockets', 'x'), ('globex', 'Globex', 'x');
    INSERT OR IGNORE INTO channel_audiences (source, tenant, channel_id, audience, at) VALUES ('portal', 'T1', 'C9', 'individual', 'x')`);
  DB.sqlite.prepare(`INSERT OR REPLACE INTO tech_stack (team, tech, name, description, product, path, kind)
    VALUES ('edge', 'vendorco/sites', 'Sites', 'the sites product', NULL, 'products/vendorco/sites.md', 'Product'),
      ('edge', 'vendorco/sites/delivery', 'Delivery', ?, 'Sites', 'products/vendorco/sites/delivery.md', 'Feature')`)
    .run(description);
  for (const k of keys) {
    if (!DB.sqlite.prepare('SELECT 1 FROM threads WHERE thread = ?').get(k)) {
      thread(DB, k, { org: k === 't2' ? 'globex' : 'acme' });
    }
  }
  DB.sqlite.prepare(`INSERT INTO topic_candidates (map, cluster, area, kind, target, threads,
      customers, state, found_at) VALUES (?, 1, '', 'feature', 'vendorco/sites/delivery', ?, 2,
      'proposed', 'x'), (?, 2, 'code', 'product', 'tech:vendorco/sites', '["t1", "t2"]', 2, 'proposed', 'x')`)
    .run(map, JSON.stringify(keys), map);
}

const rows = (DB) => DB.sqlite.prepare(`SELECT id, kind, proposal, subject, outcome,
    submitted_at IS NOT NULL AS taken FROM topic_decisions ORDER BY id`).all().map((r) => ({ ...r }));

const FEATURE = {
  kind: 'feature', name: 'Cache rules', of: 'vendorco/sites', description: 'rules that decide what the delivery caches',
};

describe('the catalog\'s proposals', () => {
  it('are those of the newest map, each with its catalog team, basis and threads', async () => {
    const DB = d1();
    catalog(DB, { map: 6 });
    catalog(DB, { map: 7 });
    const ps = await catalogProposals({ DB });
    assert.deepEqual(ps.map((p) => [p.key, p.kind, p.subject, p.team]), [
      ['feature:7:1', 'feature', 'tech:vendorco/sites/delivery', 'edge'],
      ['product:7:2', 'product', 'tech:vendorco/sites', 'edge'],
    ]);
    assert.deepEqual(ps[0].input, {
      kind: 'feature', tech: 'vendorco/sites/delivery', name: 'Delivery', product: 'Sites', threads: 4, customers: 2,
    });
    assert.deepEqual(JSON.parse(ps[0].basis).under, ['vendorco/sites', 'vendorco/sites/delivery']);
  });

  it('has none of a technology no team\'s catalog has: nobody is asked', async () => {
    const DB = d1();
    DB.sqlite.exec(`INSERT INTO topic_candidates (map, cluster, area, kind, target, threads, customers, state, found_at)
      VALUES (7, 1, '', 'feature', 'othervendor/thing', '["t1"]', 2, 'proposed', 'x')`);
    const [p] = await catalogProposals({ DB });
    assert.equal(p.team, null);
    assert.deepEqual(dueDecisions([p], []), []);
  });
});

describe('the cron prepares them', () => {
  it('asks each proposal\'s agent once, a few a run, and one subject at a time', async () => {
    const DB = d1();
    catalog(DB);
    const agents = fakeAgents();
    const res = await runDecisions(envOf(DB, agents), NOW);
    assert.equal(res.started, DECISIONS_PER_RUN);
    const asked = agents.calls.map(([n, what, { input }]) => [n, what, input.kind, input.tech]);
    assert.deepEqual(asked, [
      ['kb:edge:', 'topicDecision', 'feature', 'vendorco/sites/delivery'],
      ['kb:edge:', 'topicDecision', 'product', 'vendorco/sites'],
    ]);
    assert.deepEqual(rows(DB).map((r) => [r.proposal, r.taken]), [['feature:7:1', 1], ['product:7:2', 1]]);
    // Open: the next run asks where they stand, and starts none again.
    const again = await runDecisions(envOf(DB, agents), NOW + 20 * 60000);
    assert.deepEqual([again.started, again.open], [0, 2]);
    assert.equal(rows(DB).length, 2);
  });

  it('writes one row of a proposal when two runs start it at once, or one after the other read', async () => {
    const DB = d1();
    catalog(DB);
    const [p] = await catalogProposals({ DB });
    const [due] = dueDecisions([p], []);
    const start = () => startDecision({ DB }, due, NOW);
    const [a, b] = await Promise.all([start(), start()]);
    assert.equal(Boolean(a) + Boolean(b), 1);
    // Ended since, and done: a run that read before it starts nothing.
    DB.sqlite.exec("UPDATE topic_decisions SET ended_at = 'x', outcome = 'done'");
    assert.equal(await startDecision({ DB }, due, NOW), null);
    assert.equal(rows(DB).length, 1);
  });

  it('asks one not taken again, ends one that settled without an answer or timed out, never as a change', async () => {
    const DB = d1();
    catalog(DB);
    let state = { state: 'running' };
    let take = false;
    const agents = fakeAgents({
      topicDecision: () => (take ? { ok: true, accepted: true } : { error: 'busy' }),
      topicDecisionState: () => state,
    });
    await runDecisions(envOf(DB, agents), NOW);
    assert.deepEqual(rows(DB).map((r) => r.taken), [0, 0]);
    assert.match(DB.sqlite.prepare('SELECT error FROM topic_decisions WHERE id = 1').get().error, /busy/);
    take = true;
    assert.equal((await sweepDecisions(envOf(DB, agents), NOW + 60000)).submitted, 2);
    state = { state: 'settled', status: 'done' };
    assert.equal((await sweepDecisions(envOf(DB, agents), NOW + 120000)).ended, 2);
    assert.deepEqual(rows(DB).map((r) => r.outcome), ['unanswered', 'unanswered']);
    assert.deepEqual(DB.sqlite.prepare('SELECT summary, change FROM topic_decisions').all().map((r) => ({ ...r })), [
      { summary: null, change: null }, { summary: null, change: null },
    ]);
    const ps = await catalogProposals({ DB });
    const env = envOf(DB, agents);
    assert.equal((await preparedDecisions(env, ps)).prepared.size, 0);
    // Asked again RETRY_MS after the failure, not before.
    assert.equal((await runDecisions(env, NOW + 120000 + RETRY_MS - 1)).started, 0);
    assert.equal((await runDecisions(env, NOW + 120000 + RETRY_MS)).started, 2);
    // One open too long ends as a timeout, whatever the agent does.
    state = { state: 'running' };
    const later = NOW + 120000 + RETRY_MS + MAX_DECISION_MS + 1;
    assert.equal((await sweepDecisions(env, later)).ended, 2);
    assert.deepEqual(rows(DB).slice(2).map((r) => r.outcome), ['timeout', 'timeout']);
  });

  it('does nothing without agents', async () => {
    assert.deepEqual(await runDecisions({ DB: d1() }, NOW), { skipped: 'agents off' });
  });
});

describe('what was prepared', () => {
  async function prepared(DB) {
    catalog(DB);
    await runDecisions(envOf(DB), NOW);
    const decision = { id: 1, input: { kind: 'feature', tech: 'vendorco/sites/delivery', product: 'Sites' } };
    const checked = await checkDecision({ DB }, decision, {
      summary: 'Add it as a Feature of Sites. Its threads are about cache rules.', change: FEATURE,
    });
    assert.equal(checked.error, undefined);
    assert.equal(await recordDecision({ DB }, decision, checked, new Date(NOW + 60000)), true);
    return checked;
  }

  it('is shown beside its proposal, and beside the next map\'s while it is the same one', async () => {
    const DB = d1();
    const checked = await prepared(DB);
    const env = envOf(DB);
    const { prepared: map } = await preparedDecisions(env);
    assert.deepEqual(map.get('feature:7:1'), {
      at: iso(NOW + 60000), by: 'agent:edge', summary: checked.summary, change: { ...FEATURE }, commit: null,
    });
    assert.equal(map.has('product:7:2'), false);
    // The next map proposes it again, nearly the same threads: the same prepared change.
    catalog(DB, { map: 8, keys: ['t1', 't2', 't3', 't5'] });
    assert.equal((await preparedDecisions(env)).prepared.get('feature:8:1').summary, checked.summary);
    // And it is not asked again (the product proposal, still open, holds its subject).
    assert.equal((await runDecisions(env, NOW + 20 * 60000)).started, 0);
  });

  it('goes stale when its proposal changes: its threads, or the catalog it read', async () => {
    const DB = d1();
    await prepared(DB);
    const env = envOf(DB);
    catalog(DB, { map: 8, keys: ['t6', 't7', 't8', 't1'] });
    assert.equal((await preparedDecisions(env)).prepared.has('feature:8:1'), false);
    const ps = await catalogProposals({ DB });
    assert.deepEqual(dueDecisions(ps, DB.sqlite.prepare('SELECT * FROM topic_decisions').all()).map((p) => p.key), ['feature:8:1']);
    // The same threads, but a person changed the entry since: stale too.
    const DB2 = d1();
    await prepared(DB2);
    catalog(DB2, { map: 8, description: 'the delivery of sites, and its edge' });
    assert.equal((await preparedDecisions(envOf(DB2))).prepared.has('feature:8:1'), false);
  });

  it('takes one answer, none after its row ended', async () => {
    const DB = d1();
    const checked = await prepared(DB);
    assert.equal(await recordDecision({ DB }, { id: 1, input: {} }, checked), false);
    DB.sqlite.exec("UPDATE topic_decisions SET ended_at = 'x', outcome = 'timeout' WHERE id = 2");
    assert.equal(await recordDecision({ DB }, { id: 2, input: {} }, checked), false);
  });

  it('refuses a customer\'s name, a thread\'s title, an address, too long a summary, a kind not of its proposal', async () => {
    const DB = d1();
    catalog(DB);
    await runDecisions(envOf(DB), NOW);
    DB.sqlite.exec("UPDATE threads SET title = 'pages stay stale after publish' WHERE thread = 't3'");
    const decision = { id: 1, input: { kind: 'feature', tech: 'vendorco/sites/delivery' } };
    const check = (summary, change = FEATURE) => checkDecision({ DB }, decision, {
      summary, change,
    });
    assert.match((await check('Acme Rockets needs this.')).error, /names a customer/);
    assert.match((await check('Add it.', { ...FEATURE, description: 'what globex asks about' })).error, /names a customer/);
    assert.match((await check('As in pages stay stale after publish.')).error, /quotes a thread's title/);
    assert.match((await check('See https://example.com/x.')).error, /address/);
    assert.match((await check('One. Two. Three. Four.')).error, /one to 3 plain sentences/);
    assert.match((await check('Merge them.', { kind: 'merge', from: 'cdn/a', into: 'cdn/b' })).error, /one of feature, product, keep/);
    assert.match((await check('Add it.', { ...FEATURE, of: 'vendorco/sites/delivery' })).error, /Product it is a Feature of/);
    assert.match((await check('Add it.', { ...FEATURE, name: 'Delivery' })).error, /in edge's catalog already/);
    assert.deepEqual((await check('Leave it.', { kind: 'keep', reason: 'It is the Feature itself.' })).change, { kind: 'keep', reason: 'It is the Feature itself.' });
    const product = await check('Make it a Product.', {
      kind: 'product', name: 'Delivery', description: 'the delivery network', moved_from: 'vendorco/sites/delivery', features: [{ name: 'Cache rules', description: 'its cache rules' }],
    });
    assert.deepEqual(product.change, {
      kind: 'product', name: 'Delivery', description: 'the delivery network', moved_from: 'vendorco/sites/delivery', features: ['Cache rules'], entries: [{ name: 'Cache rules', description: 'its cache rules' }],
    });
  });
});

describe('the session reads its proposal\'s threads only', () => {
  it('lists and reads those of its row, none of an individual channel', async () => {
    const DB = d1();
    catalog(DB, { keys: ['t1', 't2', 'solo'] });
    DB.sqlite.exec("UPDATE threads SET channel_id = 'C9' WHERE thread = 'solo'");
    thread(DB, 'other');
    await runDecisions(envOf(DB), NOW);
    const res = await proposalThreads({ DB }, 1);
    assert.deepEqual([res.total, res.threads.map((t) => [t.thread, t.org])], [3, [['t1', 'Acme Rockets'], ['t2', 'Globex']]]);
    assert.equal(await decisionReads({ DB }, { id: '1' }, 't1'), true);
    assert.equal(await decisionReads({ DB }, { id: '1' }, 'solo'), false);
    assert.equal(await decisionReads({ DB }, { id: '1' }, 'other'), false);
    const [list, prepare] = topicDecisionExtension({
      env: { DB }, decisionOf: async (s) => (s === 'd' ? { id: '1', input: { kind: 'feature', tech: 'vendorco/sites/delivery' } } : null),
    }).tools;
    assert.match((await list.execute({}, { conversationId: 'd' })).output[0].text, /^3 threads; the first 2[\s\S]*- t1 \| About t1 \| Acme Rockets/);
    assert.equal((await list.execute({}, { conversationId: 'x' })).isError, true);
    const bad = await prepare.execute({ summary: 'Add it.', change: { kind: 'merge' } }, { conversationId: 'd' });
    assert.equal(bad.isError, true);
    const ok = await prepare.execute({ summary: 'Add it.', change: FEATURE }, { conversationId: 'd' });
    assert.equal(ok.isError, undefined);
    assert.match((await prepare.execute({ summary: 'Add it.', change: FEATURE }, { conversationId: 'd' })).output[0].text, /answered or ended already/);
  });
});

/** A knowledge base in memory, as KB_IO reads and writes it. */
function memoryIo(files) {
  const writes = [];
  let n = 0;
  return {
    writes,
    files,
    read: (env, repo, path) => (files[path] ? { text: files[path], hash: `h-${path}-${files[path].length}` } : { error: `no such file ${path}` }),
    write: (env, repo, changes, options) => {
      for (const c of changes) {
        if (c.create && files[c.path]) {
          return { conflict: `${c.path} already exists` };
        }
        if (c.base && (!files[c.path] || c.base !== `h-${c.path}-${files[c.path].length}`)) {
          return { conflict: `${c.path} changed since` };
        }
      }
      writes.push({ repo, changes, options });
      for (const c of changes) {
        if (c.delete) {
          // eslint-disable-next-line no-param-reassign
          delete files[c.path];
        } else {
          // eslint-disable-next-line no-param-reassign
          files[c.path] = c.content;
        }
      }
      n += 1;
      return { commit: `c0ffee${n}` };
    },
  };
}

const SITES = '---\ntype: Product\ntitle: Sites\ndescription: the sites product\n---\n\nSites.\n';
const DELIVERY = '---\ntype: Feature\ntitle: Delivery\ndescription: the delivery of sites\naliases: [edge delivery]\n---\n\nDelivery.\n';
const member = {
  email: 'pat@example.com', name: 'Pat', teams: [{ slug: 'edge' }],
};

describe('a person applies or dismisses it', () => {
  async function ready(DB) {
    catalog(DB);
    await runDecisions(envOf(DB), NOW);
    const decision = { id: 1, input: { kind: 'feature', tech: 'vendorco/sites/delivery' } };
    const checked = await checkDecision({ DB }, decision, { summary: 'Add it as a Feature of Sites.', change: FEATURE });
    await recordDecision({ DB }, decision, checked, new Date(NOW + 60000));
  }
  const post = async (env, me, body, io) => {
    const res = await decideProposal(env, me, body, io, NOW + 120000);
    return { status: res.status, body: await res.json() };
  };

  it('applies a Feature under its Product in one write, which stays asked, once', async () => {
    const DB = d1();
    await ready(DB);
    const io = memoryIo({ 'products/vendorco/sites.md': SITES });
    const body = { key: 'feature:7:1', at: iso(NOW + 60000), action: 'apply' };
    // Not the catalog's team: refused.
    assert.equal((await post({ DB }, { email: 'sam@example.com', teams: [{ slug: 'other' }] }, body, io)).status, 403);
    // What the page showed, prepared again since: a 409 with the new one.
    const stale = await post({ DB }, member, { ...body, at: iso(NOW) }, io);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.prepared.at, iso(NOW + 60000));
    const apply = () => post({ DB }, member, body, io);
    const [a, b] = await Promise.all([apply(), apply()]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(io.writes.length, 1);
    const [{ changes, options }] = io.writes;
    assert.deepEqual(changes.map((c) => [c.path, Boolean(c.create), Boolean(c.base)]), [
      ['products/vendorco/sites/cache-rules.md', true, false],
    ]);
    // The Product had the Feature delivery under it already (tech_stack), so it is no first one.
    assert.equal(parseEntry(changes[0].path, changes[0].content).description, FEATURE.description);
    assert.match(options.message, /^Add the Feature Cache rules to Sites[\s\S]*Opspile-Topic-Decision: 1/);
    assert.equal(DB.sqlite.prepare('SELECT decision FROM topic_decisions WHERE id = 1').get().decision, 'applied');
    // Decided: New and proposed lists it no more.
    assert.equal((await preparedDecisions(envOf(DB))).decided.has('feature:7:1'), true);
  });

  it('keeps a Product asked when its first Feature is added, and makes a Feature a Product of its own', async () => {
    const DB = d1();
    DB.sqlite.exec("INSERT INTO tech_stack (team, tech, name, description, path, kind) VALUES ('edge', 'vendorco/forms', 'Forms', 'forms', 'products/vendorco/forms.md', 'Product')");
    const forms = await catalogWrites({ DB }, 'edge', { ...FEATURE, of: 'vendorco/forms' }, memoryIo({
      'products/vendorco/forms.md': SITES.replace('Sites', 'Forms'),
    }));
    assert.deepEqual(forms.changes.map((c) => c.path), ['products/vendorco/forms/cache-rules.md', 'products/vendorco/forms.md']);
    assert.equal(parseEntry(forms.changes[1].path, forms.changes[1].content).asked, true);
    const io = memoryIo({ 'products/vendorco/sites/delivery.md': DELIVERY });
    const own = await catalogWrites({ DB }, 'edge', {
      kind: 'product', name: 'Delivery network', description: 'the delivery network', moved_from: 'vendorco/sites/delivery', features: ['Cache rules'], entries: [{ name: 'Cache rules', description: 'its cache rules' }],
    }, io);
    assert.deepEqual(own.changes.map((c) => [c.path, c.delete ? 'delete' : 'create']), [
      ['products/vendorco/sites/delivery.md', 'delete'],
      ['products/vendorco/delivery-network.md', 'create'],
      ['products/vendorco/delivery-network/cache-rules.md', 'create'],
    ]);
    const made = parseEntry(own.changes[1].path, own.changes[1].content);
    assert.deepEqual([made.type, made.title, made.asked, made.moved, made.aliases], ['Product', 'Delivery network', true, ['vendorco/sites/delivery'], ['edge delivery']]);
    assert.match((await catalogWrites({ DB }, 'edge', { kind: 'merge', from: 'a/b', into: 'a/c' }, io)).error, /page's own actions/);
  });

  it('dismisses it, which keeps it off the page while it is the same proposal, and lets a failed write go', async () => {
    const DB = d1();
    await ready(DB);
    const body = { key: 'feature:7:1', at: iso(NOW + 60000) };
    // The Product is gone from the knowledge base: a 409, and nothing decided.
    const gone = await post({ DB }, member, { ...body, action: 'apply' }, memoryIo({}));
    assert.equal(gone.status, 409);
    // A write that lands nothing lets its claim go.
    const io = memoryIo({ 'products/vendorco/sites.md': SITES, 'products/vendorco/sites/cache-rules.md': 'x' });
    assert.equal((await post({ DB }, member, { ...body, action: 'apply' }, io)).status, 409);
    assert.equal(DB.sqlite.prepare('SELECT deciding FROM topic_decisions WHERE id = 1').get().deciding, null);
    assert.deepEqual((await post({ DB }, member, { ...body, action: 'dismiss' }, io)).body, { ok: true, key: 'feature:7:1', decision: 'dismissed' });
    catalog(DB, { map: 8 });
    assert.equal((await preparedDecisions(envOf(DB))).decided.has('feature:8:1'), true);
    assert.equal((await post({ DB }, member, { key: 'feature:7:1', at: 'x', action: 'apply' }, io)).status, 404);
    assert.equal((await post({ DB }, { ...member, readonly: true }, body, io)).status, 403);
  });

  it('applies no keep: it is dismissed instead', async () => {
    const DB = d1();
    catalog(DB);
    await runDecisions(envOf(DB), NOW);
    const decision = { id: 1, input: { kind: 'feature', tech: 'vendorco/sites/delivery' } };
    const checked = await checkDecision({ DB }, decision, {
      summary: 'Leave it as it is.', change: { kind: 'keep', reason: 'It is the Feature itself.' },
    });
    await recordDecision({ DB }, decision, checked, new Date(NOW + 60000));
    const io = memoryIo({ 'products/vendorco/sites.md': SITES });
    const body = { key: 'feature:7:1', at: iso(NOW + 60000) };
    const apply = await post({ DB }, member, { ...body, action: 'apply' }, io);
    assert.deepEqual([apply.status, apply.body.error], [400, 'a keep is not applied: dismiss it']);
    assert.equal(io.writes.length, 0);
    assert.equal(DB.sqlite.prepare('SELECT deciding FROM topic_decisions WHERE id = 1').get().deciding, null);
    assert.equal((await post({ DB }, member, { ...body, action: 'dismiss' }, io)).status, 200);
  });

  it('applies nothing when a newer map came between its reads and its claim', async () => {
    const DB = d1();
    await ready(DB);
    const io = memoryIo({ 'products/vendorco/sites.md': SITES });
    const { read } = io;
    io.read = (...args) => {
      DB.sqlite.exec(`INSERT OR IGNORE INTO topic_candidates (map, cluster, area, kind, target, threads, customers, state, found_at)
        VALUES (8, 1, '', 'feature', 'vendorco/sites/delivery', '["t9"]', 2, 'proposed', 'x')`);
      return read(...args);
    };
    const res = await post({ DB }, member, { key: 'feature:7:1', at: iso(NOW + 60000), action: 'apply' }, io);
    assert.equal(res.status, 409);
    assert.match(res.body.error, /newer map/);
    assert.equal(io.writes.length, 0);
  });
});

describe('the balance engine\'s proposals', () => {
  it('are taken by their key, the same from map to map, and what they propose', async () => {
    const DB = d1();
    assert.deepEqual(await balanceProposals({ DB }), []);
    // The table of migration `topic_balance` (src/topicbalance.js), its rows as balanceMap
    // writes them.
    DB.sqlite.exec(`INSERT INTO topic_balance (map, key, kind, level, depth, path, from_paths,
        into_path, parts, threads, customers, why, state, found_at)
      VALUES (3, 'balance:merge:cdn/a+cdn/b', 'merge', 'cdn', 2, 'cdn/b', '["cdn/a"]', 'cdn/b', NULL, 40, 5, 'two small topics', 'proposed', 'x'),
        (3, 'balance:split:seo', 'split', '', 1, 'seo', NULL, NULL, '[{"threads": 2, "customers": 2, "keys": ["t8", "t9"]}, {"threads": 1, "customers": 1, "keys": ["t7"]}]', 400, 30, NULL, 'proposed', 'x'),
        (2, 'balance:split:old', 'split', '', 1, 'old', NULL, NULL, '[]', 1, 1, NULL, 'proposed', 'x');
      INSERT INTO areas (team, id, name, what, enabled, path, parent, depth) VALUES ('edge', 'cdn/b', 'B', 'b', 1, 'areas/cdn/b.md', 'cdn', 2);
      INSERT INTO thread_areas (thread, area, p) VALUES ('t1', 'cdn/a', 0.9), ('t2', 'cdn/b', 0.8)`);
    const [p, split] = await balanceProposals({ DB });
    assert.deepEqual([split.key, split.threads, split.basis, split.input.parts], [
      'balance:split:seo', ['t8', 't9', 't7'], JSON.stringify({
        from: [], into: null, path: 'seo', parts: 2,
      }), [{ threads: 2, customers: 2 }, { threads: 1, customers: 1 }],
    ]);
    assert.match(decisionPrompt({ ...split.input, day: '2026-12-14' }), /splitting seo into 2 parts \(of 2 threads, 1 threads, not named yet/);
    assert.deepEqual([p.key, p.subject, p.team, p.threads, p.input.move, p.input.from], [
      'balance:merge:cdn/a+cdn/b', 'balance:merge:cdn/a+cdn/b', 'edge', ['t1', 't2'], 'merge', ['cdn/a'],
    ]);
    assert.equal(sameProposal({
      kind: 'balance', subject: p.subject, basis: p.basis, threads: '[]',
    }, p), true);
    assert.match(decisionPrompt({ ...p.input, day: '2026-12-14' }), /proposes merging cdn\/a into cdn\/b under cdn/);
  });
});

/** A team's knowledge-base agent as far as decisions go: its storage, and pi (faux) behind it. */
async function kbAgent(name = 'kb:edge:', { env = ENV } = {}) {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  let pi;
  const agent = {
    name,
    env,
    faux,
    submitted: [],
    syncTools: async () => {},
    syncMcp: async () => {},
    harness: {
      pi: async () => pi,
      sessions: {
        async create({ init } = {}) {
          const c = await pi.createConversation({
            ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-model' } }, ...(init ? { init } : {}),
          }, ctx);
          return { id: String(c.id) };
        },
      },
      async submit(input, options) {
        agent.submitted.push([input, options]);
        const c = await pi.conversation(Number(options.session), ctx);
        await c.submit({
          type: 'input', content: input, requestId: options.operationId, whenBusy: options.whenBusy,
        }, ctx);
        return { accepted: true };
      },
    },
  };
  const registry = createRegistry();
  registry.install(defineExtension({
    name: 'test-kb',
    tools: ['kb_write', 'git_read'].map((n) => defineTool({
      name: n,
      description: n,
      parameters: { type: 'object', properties: {} },
      async execute(args, api) {
        const d = await decisionOf(agent, api.conversationId);
        return { output: [{ type: 'text', text: `${n} ran (decision ${d && d.id})` }] };
      },
    })),
  }));
  registry.install(decisionsOf(agent).extension);
  pi = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  agent.close = () => pi.close(ctx);
  return agent;
}

const call = (name, args) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });

describe('a team\'s knowledge-base agent preparing', () => {
  it('is told what to read and how to answer', () => {
    const text = decisionPrompt({
      day: '2026-12-14', kind: 'feature', tech: 'vendorco/sites/delivery', name: 'Delivery', threads: 4, customers: 2,
    });
    assert.match(text, /^It is 2026-12-14\. The Topics page proposes a change to the catalog/);
    assert.match(text, /git_read kb-team products\/vendorco\/sites\/delivery\.md/);
    assert.match(text, /proposal_threads/);
    assert.match(text, /`feature`, `product`, `keep`/);
    assert.match(text, /Name no customer/);
  });

  it('prepares in a session of its own that writes nothing, the same one when asked again', async () => {
    const agent = await kbAgent();
    const now = new Date(NOW);
    agent.faux.setResponses([
      call('kb_write', { kb: 'team', changes: [{ path: 'products/x.md' }] }),
      call('git_read', {}),
      fauxAssistantMessage('Done.'),
    ]);
    const input = { kind: 'feature', tech: 'vendorco/sites/delivery', name: 'Delivery' };
    assert.deepEqual(await topicDecision(agent, {
      id: 4, team: 'edge', input, now,
    }), { ok: true, accepted: true });
    let s;
    for (let i = 0; i < 400 && s?.state !== 'settled'; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      s = await topicDecisionState(agent, { id: 4 });
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
    }
    assert.deepEqual(s, { state: 'settled', status: 'done' });
    assert.deepEqual(await topicDecision(agent, { id: 4, team: 'edge', input }), { ok: true, accepted: false });
    assert.equal(agent.submitted.length, 1);
    const [[, options]] = agent.submitted;
    const c = await (await agent.harness.pi()).conversation(Number(options.session), ctx);
    const results = (await c.context(ctx)).entries.filter((e) => e.kind === 'pi.tool-result')
      .map((e) => e.model[0].content.map((x) => x.text).join(''));
    assert.match(results[0], /kb_write cannot run while preparing a decision/);
    assert.equal(results[1], 'git_read ran (decision 4)');
    assert.deepEqual(await decisionOf(agent, options.session), {
      id: '4', input: { ...input, day: '2026-12-14', team: 'edge' },
    });
    assert.equal(await decisionOf({ ...agent, name: 'kb:edge:acme' }, options.session), null);
    await agent.close();
  });

  it('is only a team\'s knowledge-base agent\'s, with a model', async () => {
    const other = await kbAgent('kb:edge:acme');
    assert.match((await topicDecision(other, { id: 1, input: { kind: 'feature' } })).error, /team's knowledge-base agent/);
    assert.deepEqual(await topicDecision(other, {}), { error: 'no decision' });
    const off = await kbAgent('kb:edge:', { env: {} });
    assert.match((await topicDecision(off, { id: 1, input: { kind: 'feature' } })).error, /missing/);
    await other.close();
    await off.close();
  });

  it('pins the session to reading and prepare_decision', () => {
    assert.equal(decisionPin({ name: 'git_grep' }), true);
    assert.equal(decisionPin({ name: 'prepare_decision' }), true);
    assert.match(decisionPin({ name: 'kb_write' }), /kb_write cannot run while preparing a decision/);
    assert.match(decisionPin({ name: 'post_message' }), /cannot run/);
  });
});
