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
import { api } from '../src/api.js';
import {
  agentSubject, fit, followed, MAX_POINTS, Meter, modelUsage, objectMeter,
} from '../src/cogs/meter.js';
import {
  bedrockModel, costOf, isStock, priceList, unitPrice,
} from '../src/cogs/prices.js';
import {
  allocate, CHART_GROUPS, chartUnit, cogsReport, columns, compare, estimateWindow, OTHER, period,
  ratioOf, trendWindows,
} from '../src/cogs/report.js';
import {
  accountRows, meterRows, replaceDay, replaceHours, resources, rollupCogs, seatRows, volumeRows,
} from '../src/cogs/rollup.js';
import { underlying } from '../src/d1batch.js';
import { AGENT_EMAIL } from '../src/drafts.js';
import {
  assignedArm, MODEL, PLAYBOOKS, PROMPT, QUIET, WRAPUP,
} from '../src/experiments.js';
import { jobSubject } from '../src/normalizer.js';
import { d1 } from './d1.js';

// Made-up customers, teams, people and resource names only.
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['admin'],
};
const BO = {
  id: 2, email: 'bo@staff.example', name: 'Bo', staff: 1, teams: ['helix'],
};
const asMe = (p) => ({ ...p, teams: p.teams.map((slug) => ({ slug })) });
const sleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

function usage() {
  const points = [];
  return { points, writeDataPoint: (p) => points.push(p) };
}

/** A D1 binding that answers with `meta`, as D1 does. */
function metaDb() {
  const stmt = {
    bind: () => stmt,
    all: async () => ({ results: [{ a: 1 }], meta: { rows_read: 7, rows_written: 0 } }),
    run: async () => ({ results: [], meta: { rows_read: 1, rows_written: 3 } }),
    first: async () => ({ org: 'acme', team: 'helix' }),
    raw: async () => [[1], [2]],
  };
  return {
    prepare: () => stmt,
    batch: async (stmts) => stmts.map(() => ({ meta: { rows_read: 2, rows_written: 2 } })),
  };
}

const points = (u) => Object.fromEntries(u.points.map((p) => [`${p.blobs[0]}/${p.blobs[1]}/${p.blobs[2]}@${p.blobs[3]}:${p.blobs[4]}`, p.doubles[0]]));

function thread(DB, key, org, team, rootAt) {
  DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      kind, channel_name, path, root_at, last_at, any_at, messages, updated_at)
    VALUES (?, 'slack', 'E1', 'C1', ?, ?, ?, 'channel', 'aem-x', 'p/', ?, ?, ?, 1, ?)`)
    .run(key, key, org, team, rootAt, rootAt, rootAt, rootAt);
}
function message(DB, key, id, at, item = null) {
  DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, counted, search_item)
    VALUES ('slack', 'E1', 'C1', ?, ?, ?, 1, ?)`).run(id, key, at, item);
}
/** A row of `cogs_usage`, and with `hour`, the same of `cogs_hours` too. */
function usageRow(DB, row) {
  if (row.hour !== undefined) {
    DB.sqlite.prepare(`INSERT INTO cogs_hours (day, hour, source, service, metric, detail, org, team,
        quantity, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-11-01T00:00:00Z')`).run(
      row.day,
      row.hour,
      row.source || 'meter',
      row.service,
      row.metric,
      row.detail || '',
      row.org || '',
      row.team || '',
      row.quantity,
    );
  }
  DB.sqlite.prepare(`INSERT INTO cogs_usage (day, source, service, metric, detail, org, team, quantity, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-11-01T00:00:00Z')`).run(
    row.day,
    row.source || 'meter',
    row.service,
    row.metric,
    row.detail || '',
    row.org || '',
    row.team || '',
    row.quantity,
  );
}

describe('cogs: prices', () => {
  it('prices flow per unit and stock per month', () => {
    close(costOf('workers', 'requests', '', 2e6), 0.6);
    close(costOf('r2', 'class_a', 'raw', 1e6), 4.5);
    close(costOf('r2', 'stored_bytes', 'helix-opspile-raw', 2e9), 0.03);
    close(costOf('ai_search', 'fulltext_queries', '', 1000), 0.10);
    close(costOf('browser_run', 'browser_ms', '', 3.6e6), 0.09);
    assert.equal(isStock('r2', 'stored_bytes'), true);
    assert.equal(isStock('r2', 'class_a'), false);
    assert.equal(costOf('nope', 'x', '', 5), 0);
    // Access: every seat at $7 a month, the first 50 too.
    close(costOf('zero_trust', 'seats', '', 60), 420);
    assert.equal(isStock('zero_trust', 'seats'), true);
  });

  it('prices models: Workers AI by id, Bedrock by the model behind the inference profile', () => {
    close(costOf('workers_ai', 'input_tokens', '@cf/cloudflare/clef', 1e6), 0.24);
    close(costOf('workers_ai', 'input_tokens', '@cf/cloudflare/clef-2', 1e6), 0.24);
    close(costOf('workers_ai', 'output_tokens', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 1e6), 2.253);
    assert.equal(unitPrice('workers_ai', 'input_tokens', '@cf/unknown/model'), null);
    assert.equal(bedrockModel('us.anthropic.claude-opus-5-5'), 'claude-opus-5-5');
    assert.equal(bedrockModel('anthropic.claude-opus-5-5-v1:0'), 'claude-opus-5-5');
    // An experiment's arm after the model is not part of it.
    assert.equal(bedrockModel('us.anthropic.claude-opus-5-5#cache=short'), 'claude-opus-5-5');
    assert.equal(bedrockModel('global.anthropic.claude-sonnet-5-5#model=sonnet'), 'claude-sonnet-5-5');
    close(costOf('bedrock', 'cache_write_tokens', 'us.anthropic.claude-opus-5-5#cache=short', 1e6), 5);
    close(costOf('bedrock', 'input_tokens', 'us.anthropic.claude-opus-5-5', 1e6), 4);
    close(costOf('bedrock', 'cache_write_1h_tokens', 'us.anthropic.claude-opus-5-5', 1e6), 8);
    // The catalog's cost counts only for a model not priced here.
    assert.equal(costOf('bedrock', 'catalog_usd', 'us.anthropic.claude-opus-5-5', 3), 0);
    assert.equal(costOf('bedrock', 'catalog_usd', 'us.anthropic.claude-next', 3), 3);
    const list = priceList();
    assert.ok(list.asOf);
    assert.ok(list.services.every((s) => s.url.startsWith('https://')));
    assert.ok(!list.services.find((s) => s.id === 'bedrock').metrics.some((m) => m.id === 'catalog_usd'));
  });
});

describe('cogs: meter', () => {
  it('leaves the environment alone without an Analytics Engine dataset', async () => {
    const env = { DB: metaDb() };
    const m = new Meter(env);
    assert.equal(m.env({ thread: 't' }), env);
    assert.deepEqual(await m.flush(), { points: 0 });
  });

  it('keeps the D1 binding under it, so what is kept by the database lasts across requests', () => {
    const binding = metaDb();
    const base = { DB: binding, USAGE: { writeDataPoint() {} } };
    const one = new Meter(base).env({ thread: 't' });
    const two = new Meter(base).env({});
    assert.notEqual(one.DB, binding, 'metered');
    assert.equal(underlying(one.DB), binding);
    assert.equal(underlying(two.DB), underlying(one.DB));
    // A request's session (src/d1session.js) too.
    const s = { prepare() {}, batch() {} };
    const replicated = { ...base, DB: { ...binding, withSession: () => s } };
    const session = new Meter(replicated).env({}).DB.withSession();
    assert.equal(underlying(session), s);
  });

  it('reaches AI Search over RPC, where every property is a method of the other side', async () => {
    // A Workers RPC stub: any property is a callable stub, `bind` and `apply` too, which the other
    // side does not have.
    const remote = { search: async () => ({ chunks: [] }), upload: async (n) => ({ id: `item-${n}` }), delete: async () => {} };
    const stub = (path = []) => new Proxy(() => {}, {
      get: (_, prop) => (typeof prop === 'symbol' ? undefined : stub([...path, prop])),
      apply: (_, __, args) => {
        const fn = remote[path[path.length - 1]];
        if (!fn || path.some((p) => ['bind', 'apply', 'call'].includes(p))) {
          throw new Error(`The RPC receiver does not implement the method "${path[path.length - 1]}".`);
        }
        return fn(...args);
      },
    });
    const m = new Meter({ USAGE: usage(), SEARCH: stub() }, { via: 'queue' });
    const env = m.env({ org: 'acme', team: 'helix' });
    assert.deepEqual(await env.SEARCH.items.upload('n', 'text', {}), { id: 'item-n' });
    await env.SEARCH.items.delete('i1');
    assert.deepEqual(await env.SEARCH.search({ query: 'q' }), { chunks: [] });
  });

  it('counts D1 rows, R2 operations, queue operations, Workers AI, Vectorize and AI Search', async () => {
    const USAGE = usage();
    const sent = [];
    const bucket = {
      get: async () => ({ text: async () => 'x' }),
      head: async () => null,
      put: async () => ({}),
      list: async () => ({ objects: [] }),
      delete: async () => {},
    };
    const base = {
      USAGE,
      DB: metaDb(),
      RAW: bucket,
      CHANNELS: bucket,
      NORMALIZE: { send: async (b) => sent.push(b), sendBatch: async (l) => sent.push(...l) },
      AI: {
        run: async (model) => (model.includes('clef') ? { answers: {}, usage: { prompt_tokens: 1200 } }
          : { data: [[0.1]] }),
        toMarkdown: async () => [{}],
      },
      VECTORS: { query: async () => ({ matches: [] }), upsert: async () => ({}) },
      SEARCH: {
        search: async () => ({ chunks: [] }),
        items: { upload: async () => ({ id: 'i1' }), delete: async () => {} },
      },
    };
    const m = new Meter(base, { via: 'queue' });
    const env = m.env({ org: 'acme', team: 'helix' });
    await env.DB.prepare('SELECT 1').bind(1).all();
    await env.DB.prepare('UPDATE x').run();
    await env.DB.prepare('SELECT 1').first();
    await env.DB.prepare('SELECT 1').raw();
    await env.DB.batch([env.DB.prepare('A'), env.DB.prepare('B')]);
    await env.RAW.get('k');
    await env.RAW.put('k', 'v');
    await env.CHANNELS.head('k');
    await env.CHANNELS.list({ prefix: 'p' });
    await env.CHANNELS.delete('k');
    await env.NORMALIZE.send({ label: 't' });
    await env.NORMALIZE.sendBatch([{ body: { a: 1 } }, { body: { b: 'x'.repeat(70000) } }]);
    await env.AI.run('@cf/cloudflare/clef', { model: 'clef', state: 's', questions: {} });
    await env.AI.run('@cf/baai/bge-base-en-v1.5', { text: ['abcdefgh', 'abcd'] });
    await env.AI.toMarkdown([{ name: 'a.pdf' }]);
    await env.VECTORS.query([0.1], { topK: 4 });
    await env.VECTORS.upsert([{ id: 'a' }, { id: 'b' }]);
    await env.SEARCH.search({ query: 'q', ai_search_options: { retrieval: { retrieval_type: 'keyword' } } });
    await env.SEARCH.items.upload('n', 'x'.repeat(400), {});
    await env.SEARCH.items.delete('i1');
    env.meter.add('workers', 'requests', '', 0.5);
    assert.equal(sent.length, 3);
    assert.deepEqual(await m.flush(), { points: 19 });
    const p = points(USAGE);
    assert.equal(p['d1/rows_read/@acme:helix'], 7 + 1 + 1 + 2 + 4);
    assert.equal(p['d1/rows_written/@acme:helix'], 3 + 4);
    assert.equal(p['r2/class_b/raw@acme:helix'], 1);
    assert.equal(p['r2/class_a/raw@acme:helix'], 1);
    assert.equal(p['r2/class_b/channels@acme:helix'], 1);
    assert.equal(p['r2/class_a/channels@acme:helix'], 1);
    // Three operations per 64 KB of each message.
    assert.equal(p['queues/operations/@acme:helix'], 3 + 3 + 6);
    assert.equal(p['workers_ai/input_tokens/@cf/cloudflare/clef@acme:helix'], 1200);
    assert.equal(p['workers_ai/input_tokens/@cf/baai/bge-base-en-v1.5@acme:helix'], 3);
    assert.equal(p['workers_ai/requests/@cf/baai/bge-base-en-v1.5@acme:helix'], 1);
    assert.equal(p['workers_ai/conversions/@acme:helix'], 1);
    assert.equal(p['vectorize/queried_dims/roots@acme:helix'], 768);
    assert.equal(p['vectorize/written_dims/roots@acme:helix'], 2 * 768);
    assert.equal(p['ai_search/fulltext_queries/@acme:helix'], 1);
    assert.equal(p['ai_search/ingest_tokens/@acme:helix'], 100);
    assert.equal(p['workers/requests/@acme:helix'], 0.5);
    // What the meter writes is counted too, as shared.
    assert.equal(p['analytics_engine/points/@:'], 20);
    assert.ok(USAGE.points.every((x) => x.blobs[5] === 'queue'));
    // Flushed once: a second flush writes nothing new.
    assert.deepEqual(await m.flush(), { points: 0 });
  });

  it('attributes work to the customer and team of its thread, or names them later', async () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix ops' }] });
    thread(DB, 'slack:E1:C1:1.1', 'acme', 'helix', '2026-11-01T10:00:00Z');
    const USAGE = usage();
    const m = new Meter({ USAGE, DB });
    m.env({ thread: 'slack:E1:C1:1.1' }).meter.add('workers', 'requests', '', 1);
    const later = m.env({});
    later.meter.add('workers', 'requests', '', 1);
    later.meter.attribute({ org: 'globex', team: '' });
    m.env({}).meter.add('workers', 'requests', '', 1);
    await m.flush();
    const p = points(USAGE);
    assert.equal(p['workers/requests/@acme:helix'], 1);
    assert.equal(p['workers/requests/@globex:'], 1);
    assert.equal(p['workers/requests/@:'], 1);
    assert.deepEqual(USAGE.points.find((x) => x.blobs[3] === 'acme').indexes, ['acme']);
  });

  it('keeps under Analytics Engine\'s points per invocation, folding details, then customers', () => {
    const many = Array.from({ length: 300 }, (_, i) => [[`o${i % 50}`, 't', 'workers_ai', 'input_tokens', `m${i}`].join('\u0000'), 1]);
    const folded = fit(many);
    assert.equal(folded.length, 50);
    assert.equal(folded.reduce((n, [, q]) => n + q, 0), 300);
    const wide = Array.from({ length: 300 }, (_, i) => [[`o${i}`, 't', 's', 'm', ''].join('\u0000'), 2]);
    assert.deepEqual(fit(wide), [[['', '', 's', 'm', ''].join('\u0000'), 600]]);
    assert.ok(fit(many).length <= MAX_POINTS);
  });

  it('meters a Durable Object as its own subject, and flushes it by itself', async () => {
    assert.deepEqual(agentSubject('kb:helix:acme'), { team: 'helix', org: 'acme' });
    assert.deepEqual(agentSubject('kb:helix:'), { team: 'helix', org: '' });
    assert.deepEqual(agentSubject('slack:E1:C1:1.1'), { thread: 'slack:E1:C1:1.1' });
    const USAGE = usage();
    const who = { name: null };
    const o = objectMeter({ USAGE, DB: metaDb() }, { via: 'agent', subject: () => agentSubject(who.name), delay: 5 });
    who.name = 'kb:helix:acme';
    await o.env.DB.prepare('UPDATE x').run();
    o.scope.add('bedrock', 'input_tokens', 'us.anthropic.claude-opus-5-5', 100);
    await sleep(30);
    const p = points(USAGE);
    assert.equal(p['bedrock/input_tokens/us.anthropic.claude-opus-5-5@acme:helix'], 100);
    assert.equal(p['d1/rows_written/@acme:helix'], 3);
    // It keeps counting after a flush.
    o.scope.add('browser_run', 'browser_ms', '', 50);
    await o.meter.flush();
    assert.equal(points(USAGE)['browser_run/browser_ms/@acme:helix'], 50);
  });

  it('counts an agent\'s model use from its ledger: only what is new, not what was before', () => {
    const u = (input, output, extra = {}) => ({
      input, output, cacheRead: 0, cacheWrite: 0, cost: { total: 0 }, ...extra,
    });
    const key = 'opspile-bedrock/us.anthropic.claude-opus-5-5';
    const first = modelUsage(undefined, { models: { [key]: u(5000, 100) }, tools: {} });
    assert.deepEqual(first.adds, []);
    const next = modelUsage(first.now, {
      models: { [key]: u(7000, 300, { cacheWrite: 900, cacheWrite1h: 600, cost: { total: 0.5 } }) },
      tools: { codemode: u(10, 5) },
    }, 'us.anthropic.claude-opus-5-5');
    assert.deepEqual(next.adds, [
      ['input_tokens', 'us.anthropic.claude-opus-5-5', 2000],
      ['output_tokens', 'us.anthropic.claude-opus-5-5', 200],
      ['cache_write_tokens', 'us.anthropic.claude-opus-5-5', 300],
      ['cache_write_1h_tokens', 'us.anthropic.claude-opus-5-5', 600],
      ['catalog_usd', 'us.anthropic.claude-opus-5-5', 0.5],
      ['input_tokens', 'us.anthropic.claude-opus-5-5', 10],
      ['output_tokens', 'us.anthropic.claude-opus-5-5', 5],
    ]);
    // An agent in an experiment's arm: the arm follows the model in every detail.
    const tagged = modelUsage(next.now, {
      models: { [key]: u(7100, 300, { cacheWrite: 900, cacheWrite1h: 600, cost: { total: 0.5 } }) },
      tools: { codemode: u(12, 5) },
    }, 'us.anthropic.claude-opus-5-5', '#cache=short');
    assert.deepEqual(tagged.adds, [
      ['input_tokens', 'us.anthropic.claude-opus-5-5#cache=short', 100],
      ['input_tokens', 'us.anthropic.claude-opus-5-5#cache=short', 2],
    ]);
    // A new session: its ledger starts again.
    const reset = modelUsage(next.now, { models: { [key]: u(40, 2) } });
    assert.deepEqual(reset.adds.slice(0, 2), [
      ['input_tokens', 'us.anthropic.claude-opus-5-5', 40],
      ['output_tokens', 'us.anthropic.claude-opus-5-5', 2],
    ]);
  });

  it('waits for the work an invocation left running', async () => {
    const seen = [];
    const ctx = followed({ waitUntil: (p) => seen.push(p) });
    let done = false;
    // Work that adds more work as it goes.
    ctx.waitUntil(sleep(5).then(() => {
      ctx.waitUntil(sleep(5).then(() => {
        done = true;
      }));
    }));
    await ctx.settled();
    assert.equal(done, true);
    assert.equal(seen.length, 2);
  });

  it('names the thread of a queue job', () => {
    assert.deepEqual(jobSubject({ label: 't1' }), { thread: 't1' });
    assert.deepEqual(jobSubject({ backfill: { thread: 't2' } }), { thread: 't2' });
    assert.deepEqual(jobSubject({ topics: 't5' }), { thread: 't5' });
    assert.deepEqual(jobSubject({ export: ['t3'] }), { thread: 't3' });
    assert.deepEqual(jobSubject({ export: ['t3', 't4'] }), {});
    assert.deepEqual(jobSubject({ key: 'slack/E1/C1/x.json' }), {});
  });
});

const RESOURCES = JSON.stringify({
  worker: 'ops-worker',
  dataset: 'ops-usage',
  artifacts: 'ops-kb',
  buckets: ['ops-raw', 'ops-channels'],
  indexes: ['ops-roots'],
});

/** Cloudflare's analytics, made up: answers by the dataset a query reads. */
function analytics(answers) {
  const asked = [];
  return {
    asked,
    query: async ({ query }) => {
      asked.push(query);
      const hit = Object.entries(answers).find(([from]) => query.includes(from));
      if (!hit) {
        throw new Error(`unexpected query: ${query.slice(0, 80)}`);
      }
      if (hit[1] instanceof Error) {
        throw hit[1];
      }
      return { data: hit[1] };
    },
  };
}

describe('cogs: rollup', () => {
  it('reads only resource names it may put into SQL', () => {
    const r = resources({ COGS_RESOURCES: JSON.stringify({ worker: "x'; DROP", buckets: ['ok-1', 'no way'] }) });
    assert.equal(r.worker, null);
    assert.deepEqual(r.buckets, ['ok-1']);
    assert.deepEqual(resources({}).indexes, []);
  });

  it('rolls up the meter, Cloudflare\'s analytics and D1, writing only what changed', async () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix ops' }] });
    thread(DB, 'slack:E1:C1:1.1', 'acme', 'helix', '2026-11-02T09:00:00Z');
    thread(DB, 'slack:E1:C1:2.1', 'globex', 'helix', '2026-11-01T09:00:00Z');
    message(DB, 'slack:E1:C1:1.1', '1.1', '2026-11-02T09:00:00Z', 'item-1');
    message(DB, 'slack:E1:C1:1.1', '1.2', '2026-11-02T10:00:00Z');
    message(DB, 'slack:E1:C1:2.1', '2.1', '2026-11-01T09:00:00Z', 'item-2');
    DB.sqlite.prepare(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
      VALUES ('kb-org-acme', 'org', 'acme', 'r', '2026-10-01T00:00:00Z')`).run();
    // End users' knowledge bases (src/individual.js): their channel's customer's and team's, or
    // nobody's before an agent said which; never a team named after the person.
    DB.sqlite.prepare(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at, owner_org,
      owner_team) VALUES ('kb-person-p1', 'person', 'p1', 'r', '2026-10-01T00:00:00Z', 'acme', 'helix'),
      ('kb-person-p2', 'person', 'p2', 'r', '2026-10-01T00:00:00Z', NULL, NULL)`).run();
    DB.sqlite.prepare(`INSERT INTO cogs_objects (name, org, team, bytes, at)
      VALUES ('slack:E1:C1:1.1', 'acme', 'helix', 4096, '2026-11-02T00:00:00Z')`).run();
    const ANALYTICS = analytics({
      'events.analyticsEngine."ops-usage"': [
        {
          day: '2026-11-02', service: 'workers_ai', metric: 'input_tokens', detail: '@cf/cloudflare/clef', org: 'acme', team: 'helix', quantity: 5000,
        },
        {
          day: '2026-11-02', service: 'workers', metric: 'requests', detail: '', org: '', team: '', quantity: 40,
        },
      ],
      'events.durableObjectsInvocations': [
        {
          name: 'slack:E1:C1:1.1', type: 'alarm', requests: 3, wall: 8e6,
        },
        // A room's WebSocket connections hibernate: requests, but no duration.
        {
          name: 'helix', type: 'http', requests: 2, wall: 9e9,
        },
        {
          name: 'helix', type: 'jsrpc', requests: 4, wall: 1e6,
        },
      ],
      'logs.workersLogs': [
        {
          log: 'cf-worker-event', type: 'fetch', events: 10, cpu: 250,
        },
        // A Durable Object's fetch is billed as its duration, not as the Worker's CPU time.
        {
          log: 'cf-worker-event', type: 'fetch', model: 'durableObject', events: 2, cpu: 7000,
        },
        {
          log: 'cf-worker-event', type: 'alarm', events: 5, cpu: 900,
        },
        {
          log: 'cf-worker', type: 'fetch', events: 20, cpu: 0,
        },
      ],
      'events.artifactsEventsByNamespaceAccount': [{ repo: 'kb-org-acme', n: 12 }, { repo: 'gh-x', n: 3 },
        { repo: 'kb-person-p1', n: 5 }, { repo: 'kb-person-p2', n: 2 }],
      'states.r2CombinedStorage': [{ bucket: 'ops-raw', payload: 1e9, meta: 1e6 }],
      'states.vectorizeStorage': [{ idx: 'ops-roots', vectors: 1000 }],
    });
    const env = { DB, ANALYTICS, COGS_RESOURCES: RESOURCES };
    const now = Date.parse('2026-11-02T12:00:00Z');
    const out = await rollupCogs(env, { now });
    assert.ok(Object.values(out).every((v) => typeof v === 'number'), JSON.stringify(out));
    const rows = DB.sqlite.prepare(`SELECT day, source, service, metric, detail, org, team, quantity
      FROM cogs_usage WHERE day = '2026-11-02' ORDER BY source, service, metric, org`).all().map((r) => ({ ...r }));
    const q = (source, service, metric, org = '', team = '', detail = null) => rows
      .filter((r) => r.source === source && r.service === service && r.metric === metric
        && r.org === org && r.team === team && (detail === null || r.detail === detail))
      .reduce((n, r) => n + r.quantity, 0);
    assert.equal(q('meter', 'workers_ai', 'input_tokens', 'acme', 'helix'), 5000);
    assert.equal(q('meter', 'workers', 'requests'), 40);
    assert.equal(q('account', 'durable_objects', 'requests', 'acme', 'helix'), 3);
    close(q('account', 'durable_objects', 'gb_s', 'acme', 'helix'), 8 * 0.128);
    assert.equal(q('account', 'durable_objects', 'requests', '', 'helix'), 6);
    close(q('account', 'durable_objects', 'gb_s', '', 'helix'), 1 * 0.128);
    assert.equal(q('account', 'workers', 'cpu_ms'), 250);
    assert.equal(q('account', 'workers_logs', 'events'), 37);
    assert.equal(q('account', 'artifacts', 'operations', 'acme'), 12);
    assert.equal(q('account', 'artifacts', 'operations', 'acme', 'helix'), 5);
    assert.equal(q('account', 'artifacts', 'operations'), 3 + 2);
    assert.ok(!rows.some((r) => /^p\d$/.test(r.team)));
    assert.equal(q('account', 'r2', 'stored_bytes', '', '', 'ops-raw'), 1e9 + 1e6);
    assert.equal(q('account', 'vectorize', 'stored_dims', '', '', 'ops-roots'), 768000);
    assert.equal(q('d1', 'volume', 'messages', 'acme', 'helix'), 2);
    assert.equal(q('d1', 'volume', 'threads', 'acme', 'helix'), 1);
    assert.equal(q('d1', 'workers', 'subscription'), 1);
    assert.equal(q('d1', 'durable_objects', 'stored_bytes', 'acme', 'helix'), 4096);
    // Indexed items at the average upload, or 800 bytes when nothing was measured.
    assert.equal(q('d1', 'ai_search', 'stored_bytes', 'acme', 'helix'), 800);
    assert.equal(q('d1', 'ai_search', 'stored_bytes', 'globex', 'helix'), 800);
    // Yesterday too, and nothing written twice when nothing changed.
    assert.equal(DB.sqlite.prepare(`SELECT quantity FROM cogs_usage WHERE day = '2026-11-01' AND source = 'd1'
      AND metric = 'messages' AND org = 'globex'`).get().quantity, 1);
    const again = await rollupCogs(env, { now });
    assert.equal(again['meter 2026-11-02'], 0);
    assert.equal(again['volume 2026-11-02'], 0);
    assert.equal(again['stored 2026-11-02'], undefined, 'storage is measured once a day');
  });

  it('counts the account\'s Access seats, every one, a holder\'s teams\' or shared', async () => {
    const DB = d1({
      teams: [{ slug: 'helix', name: 'Helix ops' }, { slug: 'admin', name: 'Admin' }],
      people: [{ ...ADA, teams: ['admin', 'helix'] }, BO],
    });
    const env = { DB, ACCESS_API_TOKEN: 't', ACCESS_ACCOUNT_ID: 'acc' };
    // 60 holders: Ada (on two teams), Bo (helix), 58 others; and one removed, without a seat.
    const users = [
      { email: 'ADA@staff.example', access_seat: true },
      { email: 'bo@staff.example', access_seat: false, gateway_seat: true },
      { email: 'gone@staff.example', access_seat: false, gateway_seat: false },
      ...Array.from({ length: 58 }, (_, i) => ({ email: `u${i}@x.example`, access_seat: true })),
    ];
    const asked = [];
    const fetchImpl = async (url, { headers }) => {
      asked.push(url);
      assert.equal(headers.authorization, 'Bearer t');
      const page = Number(new URL(url).searchParams.get('page'));
      const part = page === 1 ? users.slice(0, 1000) : [];
      return new Response(JSON.stringify({
        success: true, result: part, result_info: { page, total_pages: 1 },
      }));
    };
    const rows = await seatRows(env, '2026-11-02', { fetchImpl });
    assert.equal(asked.length, 1);
    assert.ok(asked[0].startsWith('https://api.cloudflare.com/client/v4/accounts/acc/access/users?per_page=1000&page=1'));
    const sum = (metric, team) => rows.filter((r) => r.metric === metric && r.team === team)
      .reduce((n, r) => n + r.quantity, 0);
    // 60 seats, every one counted: Ada's split over her two teams.
    close(sum('seats', 'admin'), 0.5);
    close(sum('seats', 'helix'), 0.5 + 1);
    close(sum('seats', ''), 58);
    assert.deepEqual([...new Set(rows.map((r) => r.metric))], ['seats']);
    assert.ok(rows.every((r) => r.service === 'zero_trust' && r.org === '' && r.day === '2026-11-02'));

    // Under 50 they count too; an API error is an error, and nothing is written.
    const answer = (body, status = 200) => async () => new Response(
      JSON.stringify(body),
      { status },
    );
    const few = await seatRows(env, '2026-11-02', {
      fetchImpl: answer({ success: true, result: users.slice(0, 3) }),
    });
    close(few.reduce((n, r) => n + r.quantity, 0), 2);
    await assert.rejects(seatRows(env, '2026-11-02', {
      fetchImpl: answer({ success: false, errors: [{ code: 10000 }] }, 403),
    }), /access users: 403/);
  });

  it('reads the seats once a day, and again after a failed read', async () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix ops' }], people: [BO] });
    const now = Date.parse('2026-11-02T12:00:00Z');
    let calls = 0;
    let fail = true;
    const fetchImpl = async () => {
      calls += 1;
      return fail
        ? new Response(JSON.stringify({ success: false, errors: [] }), { status: 403 })
        : new Response(JSON.stringify({ success: true, result: [{ email: 'bo@staff.example', access_seat: true }] }));
    };
    assert.equal((await rollupCogs({ DB }, { now, fetchImpl }))['seats 2026-11-02'], undefined, 'not configured');
    assert.equal(calls, 0);
    const env = { DB, ACCESS_API_TOKEN: 't', ACCESS_ACCOUNT_ID: 'acc' };
    assert.match((await rollupCogs(env, { now, fetchImpl }))['seats 2026-11-02'], /^error: access users: 403/);
    fail = false;
    assert.equal((await rollupCogs(env, { now, fetchImpl }))['seats 2026-11-02'], 1);
    assert.equal(DB.sqlite.prepare(`SELECT quantity FROM cogs_usage WHERE source = 'd1'
      AND service = 'zero_trust' AND metric = 'seats' AND team = 'helix'`).get().quantity, 1);
    assert.equal((await rollupCogs(env, { now, fetchImpl }))['seats 2026-11-02'], undefined);
    assert.equal(calls, 2);
  });

  it('rolls up the flow by the hour too, for a week, and lets older hours go', async () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix ops' }] });
    thread(DB, 'slack:E1:C1:1.1', 'acme', 'helix', '2026-11-02T09:00:00Z');
    const ANALYTICS = analytics({
      'events.analyticsEngine."ops-usage"': [
        {
          day: '2026-11-02', hour: 9, service: 'workers', metric: 'requests', detail: '', org: 'acme', team: 'helix', quantity: 30,
        },
        {
          day: '2026-11-02', hour: '10', service: 'workers', metric: 'requests', detail: '', org: 'acme', team: 'helix', quantity: 10,
        },
      ],
      'events.durableObjectsInvocations': [
        {
          hour: 9, name: 'slack:E1:C1:1.1', type: 'alarm', requests: 3, wall: 8e6,
        },
      ],
      'logs.workersLogs': [
        {
          hour: 11, log: 'cf-worker-event', type: 'fetch', events: 10, cpu: 250,
        },
      ],
      'events.artifactsEventsByNamespaceAccount': [{ hour: 9, repo: 'gh-x', n: 3 }],
      'states.r2CombinedStorage': [{ bucket: 'ops-raw', payload: 1e9, meta: 1e6 }],
      'states.vectorizeStorage': [{ idx: 'ops-roots', vectors: 1000 }],
    });
    usageRow(DB, {
      day: '2026-10-20', hour: 3, service: 'workers', metric: 'requests', quantity: 1,
    });
    const env = { DB, ANALYTICS, COGS_RESOURCES: RESOURCES };
    const now = Date.parse('2026-11-02T12:00:00Z');
    const out = await rollupCogs(env, { now });
    assert.ok(Object.values(out).every((v) => typeof v === 'number'), JSON.stringify(out));
    const hours = (day) => DB.sqlite.prepare(`SELECT hour, source, service, metric, org, quantity
      FROM cogs_hours WHERE day = ? ORDER BY hour, source, service, metric`).all(day)
      .map((r) => [r.hour, r.source, `${r.service}/${r.metric}`, r.org, r.quantity]);
    assert.deepEqual(hours('2026-11-02'), [
      [0, 'account', 'analytics_engine/queries', '', 4],
      [9, 'account', 'artifacts/operations', '', 3],
      [9, 'account', 'durable_objects/gb_s', 'acme', 8 * 0.128],
      [9, 'account', 'durable_objects/requests', 'acme', 3],
      [9, 'meter', 'workers/requests', 'acme', 30],
      [10, 'meter', 'workers/requests', 'acme', 10],
      [11, 'account', 'workers/cpu_ms', '', 250],
      [11, 'account', 'workers_logs/events', '', 10],
    ]);
    // The days added up are as before: the hours are the chart's only.
    assert.equal(DB.sqlite.prepare(`SELECT quantity FROM cogs_usage WHERE day = '2026-11-02'
      AND source = 'meter' AND service = 'workers'`).get().quantity, 40);
    assert.equal(ANALYTICS.asked.filter((q) => q.includes('r2CombinedStorage')).length, 2 + 3, 'storage by the day only');
    // Yesterday, and three of the days before it; the hours of before the week are gone.
    const days = DB.sqlite.prepare(`SELECT DISTINCT day FROM cogs_hours WHERE source = 'account'
      ORDER BY day DESC`).all().map((r) => r.day);
    assert.deepEqual(days, ['2026-11-02', '2026-11-01', '2026-10-31', '2026-10-30', '2026-10-29']);
    assert.equal(out['hours deleted'], 1);
    const again = await rollupCogs(env, { now });
    assert.equal(again['meter hours 2026-11-02'], 0);
    assert.equal(again['account hours 2026-11-02'], 0);
    assert.ok(again['account hours 2026-10-26'] > 0);
    assert.equal(again['account hours 2026-10-25'], undefined, 'a week back, no more');
    assert.equal(await replaceHours(env, '2026-11-02', 'meter', [], null, now), 2);
  });

  it('keeps what a failing query of Cloudflare\'s counts as it was, and writes the rest', async () => {
    const DB = d1();
    const env = {
      DB,
      COGS_RESOURCES: RESOURCES,
      ANALYTICS: analytics({
        'events.durableObjectsInvocations': new Error('rate limited'),
        'logs.workersLogs': [],
        'events.artifactsEventsByNamespaceAccount': [],
        'states.r2CombinedStorage': [],
        'states.vectorizeStorage': [],
      }),
    };
    const r = await accountRows(env, '2026-11-02');
    assert.deepEqual(r.errors, ['durable_objects: rate limited']);
    assert.ok(!r.services.includes('durable_objects'));
    usageRow(DB, {
      day: '2026-11-02', source: 'account', service: 'durable_objects', metric: 'gb_s', quantity: 5,
    });
    const out = await rollupCogs(env, { now: Date.parse('2026-11-02T12:00:00Z') });
    assert.match(out['account 2026-11-02'], /failed: durable_objects: rate limited/);
    assert.equal(DB.sqlite.prepare(`SELECT quantity FROM cogs_usage WHERE source = 'account'
      AND service = 'durable_objects' AND day = '2026-11-02'`).get().quantity, 5);
    assert.equal(await meterRows({ COGS_RESOURCES: '{}' }, '2026-11-02'), null);
  });

  it('backfills the latest days without rows of the source, a few a run', async () => {
    const DB = d1();
    // The d1 source has 10-31 and 10-29; another source's row does not fill 10-30.
    for (const [day, source] of [['2026-10-31', 'd1'], ['2026-10-29', 'd1'], ['2026-10-30', 'meter']]) {
      usageRow(DB, {
        day, source, service: 'volume', metric: 'messages', quantity: 1,
      });
    }
    const out = await rollupCogs({ DB }, { now: Date.parse('2026-11-02T12:00:00Z') });
    assert.deepEqual(Object.keys(out).filter((k) => k.startsWith('volume ')).sort(), [
      'volume 2026-10-27', 'volume 2026-10-28', 'volume 2026-10-30',
      'volume 2026-11-01', 'volume 2026-11-02',
    ]);
  });

  it('replaces a day: changed rows written, gone ones deleted, other services left alone', async () => {
    const DB = d1();
    const env = { DB };
    const day = '2026-11-02';
    const rows = [
      {
        service: 'volume', metric: 'messages', detail: '', org: 'acme', team: 'helix', quantity: 3,
      },
      {
        service: 'volume', metric: 'messages', detail: '', org: 'globex', team: 'helix', quantity: 1,
      },
    ];
    assert.equal(await replaceDay(env, day, 'd1', rows, ['volume']), 2);
    usageRow(DB, {
      day, source: 'd1', service: 'workers', metric: 'subscription', quantity: 1,
    });
    assert.equal(await replaceDay(env, day, 'd1', rows, ['volume']), 0);
    assert.equal(await replaceDay(env, day, 'd1', [{ ...rows[0], quantity: 4 }], ['volume']), 2);
    const left = DB.sqlite.prepare('SELECT service, org, quantity FROM cogs_usage ORDER BY service').all().map((r) => ({ ...r }));
    assert.deepEqual(left, [
      { service: 'volume', org: 'acme', quantity: 4 },
      { service: 'workers', org: '', quantity: 1 },
    ]);
  });

  it('counts the day\'s messages and new threads per customer and team', async () => {
    const DB = d1();
    thread(DB, 't1', 'acme', 'helix', '2026-11-02T01:00:00Z');
    thread(DB, 't0', 'acme', 'helix', '2026-10-30T01:00:00Z');
    message(DB, 't1', '1', '2026-11-02T01:00:00Z');
    message(DB, 't0', '2', '2026-11-02T23:59:59Z');
    message(DB, 't0', '3', '2026-11-03T00:00:00Z');
    const rows = await volumeRows({ DB }, '2026-11-02');
    const by = Object.fromEntries(rows.map((r) => [`${r.metric}@${r.org}`, r.quantity]));
    assert.deepEqual(by, { 'days@': 1, 'messages@acme': 2, 'threads@acme': 1 });
  });
});

describe('cogs: report', () => {
  /** Two days of usage; `counting`: every source counted since long before them. */
  function seeded({ counting = true } = {}) {
    const DB = d1({ teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix ops' }], people: [ADA, BO] });
    DB.sqlite.exec(`INSERT INTO orgs (slug, name, type, updated_at) VALUES
      ('acme', 'ACME Corporation', 'customer', '2026-10-20T09:00:00Z'),
      ('globex', 'Globex', 'vendor', '2026-10-20T09:00:00Z')`);
    for (const day of ['2026-11-01', '2026-11-02']) {
      usageRow(DB, {
        day, source: 'd1', service: 'volume', metric: 'messages', org: 'acme', team: 'helix', quantity: 30,
      });
      usageRow(DB, {
        day, source: 'd1', service: 'volume', metric: 'messages', org: 'globex', team: 'helix', quantity: 10,
      });
      usageRow(DB, {
        day, source: 'd1', service: 'volume', metric: 'threads', org: 'acme', team: 'helix', quantity: 3,
      });
      usageRow(DB, {
        day, source: 'd1', service: 'volume', metric: 'threads', org: 'globex', team: 'helix', quantity: 1,
      });
      // $4 of Opus input for acme, $1 of shared Workers requests (allocated 3:1).
      usageRow(DB, {
        day, hour: 9, service: 'bedrock', metric: 'input_tokens', detail: 'us.anthropic.claude-opus-5-5', org: 'acme', team: 'helix', quantity: 1e6,
      });
      usageRow(DB, {
        day, hour: 9, service: 'workers', metric: 'requests', quantity: 1e6 / 0.3,
      });
    }
    // Stock: 2 GB on one day, 4 GB on the other: 3 GB on average, $0.045 a month.
    usageRow(DB, {
      day: '2026-11-01', source: 'account', service: 'r2', metric: 'stored_bytes', detail: 'raw', quantity: 2e9,
    });
    usageRow(DB, {
      day: '2026-11-02', source: 'account', service: 'r2', metric: 'stored_bytes', detail: 'raw', quantity: 4e9,
    });
    usageRow(DB, {
      day: '2026-11-02', service: 'workers_ai', metric: 'input_tokens', detail: '@cf/someone/new', quantity: 10,
    });
    if (counting) {
      for (const source of ['meter', 'account', 'd1']) {
        usageRow(DB, {
          day: '2026-10-01', source, service: 'volume', metric: 'days', quantity: 1,
        });
      }
    }
    return { DB };
  }
  const url = (q) => new URL(`https://opspile.example/api/admin/cogs?experiments=arms&${q}`);
  const NOW = Date.parse('2026-11-02T12:00:00Z');
  /** The chart's columns by the day (hours added up), whatever its unit. */
  const daily = (r) => {
    const by = new Map();
    for (const c of r.chart.columns) {
      const day = c.at.slice(0, 10);
      if (!by.has(day)) {
        by.set(day, { services: {} });
      }
      const d = by.get(day);
      for (const [id, v] of Object.entries(c.services)) {
        d.services[id] = (d.services[id] || 0) + v;
      }
    }
    return [...by.values()];
  };

  it('reads a period, the last 30 days by default, at most 400', () => {
    assert.deepEqual(period(url(''), NOW), { from: '2026-10-04', to: '2026-11-02', days: 30 });
    assert.deepEqual(period(url('from=2026-11-02&to=2026-11-01'), NOW), { from: '2026-11-01', to: '2026-11-02', days: 2 });
    assert.equal(period(url('from=2020-01-01&to=2026-11-02'), NOW).days, 400);
  });

  it('costs the period: flow, per message and thread, stock a month, shared costs shared out', async () => {
    const env = seeded();
    const r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02'), { now: NOW });
    close(r.totals.flow, 2 * 4 + 2 * 1);
    assert.equal(r.totals.messages, 80);
    assert.equal(r.totals.threads, 8);
    close(r.totals.perMessage, 10 / 80);
    close(r.totals.perThread, 10 / 8);
    close(r.totals.stock, 0.045);
    assert.equal(r.services[0].id, 'bedrock');
    close(r.services[0].perMessage, 8 / 80);
    const acme = r.orgs.find((o) => o.org === 'acme');
    close(acme.flow, 8 + 2 * 0.75);
    close(acme.shared, 1.5);
    assert.equal(acme.name, 'ACME Corporation');
    close(acme.perThread, 9.5 / 6);
    assert.equal(r.orgs.find((o) => o.org === 'globex').type, 'vendor');
    assert.ok(!r.orgs.some((o) => o.org === '' && o.flow > 1e-9), 'nothing left shared');
    // A short period by the hour, from `cogs_hours` (none here), up to the hour of `now`.
    assert.equal(r.chart.unit, 'hour');
    assert.equal(r.chart.columns.length, 24 + 13);
    assert.equal(r.chart.columns[36].at, '2026-11-02T12:00:00Z');
    assert.equal(r.chart.columns[9].at, '2026-11-01T09:00:00Z');
    close(r.chart.columns[9].services.workers, 1);
    assert.deepEqual(r.chart.columns[10].services, {});
    assert.deepEqual(r.unpriced, ['workers_ai/input_tokens (@cf/someone/new)']);
    assert.deepEqual(r.since, { account: '2026-10-01', d1: '2026-10-01', meter: '2026-10-01' });
    // A month at the rate of the period so far: a day and a half.
    assert.deepEqual(r.estimate, { from: '2026-11-01', days: 1.5 });
    close(r.totals.flowMonthly, (10 / 1.5) * 30.44);
  });

  it('sets an experiment\'s arms side by side, per million prompt tokens', async () => {
    const env = seeded();
    const arm = (a, metric, quantity) => usageRow(env.DB, {
      day: '2026-11-02', service: 'bedrock', metric, detail: `us.anthropic.claude-opus-5-5#cache=${a}`, org: 'acme', team: 'helix', quantity,
    });
    // One hour: 1M prompt tokens, 0.8M read ($0.16) and 0.2M written at $8 ($1.60).
    arm('long', 'cache_read_tokens', 8e5);
    arm('long', 'cache_write_1h_tokens', 2e5);
    arm('long', 'output_tokens', 1e5);
    // Five minutes: 2M prompt tokens, 1.2M read ($0.24) and 0.8M written at $5 ($4).
    arm('short', 'cache_read_tokens', 1.2e6);
    arm('short', 'cache_write_tokens', 8e5);
    arm('short', 'output_tokens', 2e5);
    let r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02'), { now: NOW });
    assert.equal(r.experiments.length, 1);
    const [x] = r.experiments;
    assert.equal(x.id, 'cache');
    assert.equal(x.default, 'long');
    assert.deepEqual(x.arms.map((a) => a.id), ['long', 'short']);
    const [long, short] = x.arms;
    assert.equal(long.prompt, 1e6);
    close(long.hitRate, 0.8);
    close(long.perMPrompt, 1.76);
    close(long.usd, 1.76 + 2);
    assert.equal(long.vs, null);
    assert.equal(short.prompt, 2e6);
    close(short.perMPrompt, 4.24 / 2);
    close(short.vs, 2.12 / 1.76 - 1);
    assert.equal(short.output, 2e5);
    assert.equal(short.label, '5-minute cache');
    // Priced as the model: nothing unpriced, and the service table keeps the arms apart.
    assert.deepEqual(r.unpriced, ['workers_ai/input_tokens (@cf/someone/new)']);
    const bedrock = r.services.find((s) => s.id === 'bedrock');
    assert.ok(bedrock.metrics.some((m) => m.detail.endsWith('#cache=short') && m.price === 5));
    // Of what is selected: another customer has none.
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&org=globex'), { now: NOW });
    assert.deepEqual(r.experiments, []);
  });

  it('sets the model experiment\'s arms side by side, per accepted draft', async () => {
    const env = seeded();
    const LATER = Date.parse('2026-11-20T12:00:00Z');
    const keys = Array.from({ length: 40 }, (_, i) => `slack:T0:C0:17000000${i}.000100`);
    const opus = keys.filter((k) => assignedArm(MODEL, k).id === 'opus').slice(0, 2);
    const sonnet = keys.filter((k) => assignedArm(MODEL, k).id === 'sonnet').slice(0, 2);
    const AGENT = 91;
    env.DB.sqlite.prepare("INSERT INTO people (id, email, name, staff) VALUES (?, ?, 'opspile agent', 0)")
      .run(AGENT, AGENT_EMAIL);
    const ev = (key, draft, action, {
      by = 2, changed = null, version = draft, org = 'acme', at = draft,
    } = {}) => env.DB.sqlite.prepare(`INSERT INTO draft_events (thread, draft, version, action,
        person, by_agent, origin, origin_agent, changed, org, team, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'helix', ?)`)
      .run(key, draft, version, action, by, Number(by === AGENT), AGENT, changed, org, at);
    const early = '2026-11-18T10:00:00.000Z';
    // The threads' pins (src/agent/arms.js); one Sonnet thread of the arm's hash was not pinned
    // (it started before the window), so its drafts are no arm's.
    const pin = env.DB.sqlite.prepare("INSERT INTO agent_arms (name, experiment, arm, at) VALUES (?, 'model', ?, ?)");
    [...opus, ...sonnet].forEach((k) => pin.run(k, assignedArm(MODEL, k).id, '2026-11-17T01:00:00.000Z'));
    const unpinned = keys.filter((k) => assignedArm(MODEL, k).id === 'sonnet')[2];
    const d2 = '2026-11-18T11:00:00.000Z';
    // Opus: two drafts, both accepted (one edited, sent after the period's end too).
    ev(opus[0], early, 'saved', { by: AGENT });
    ev(opus[0], early, 'sent', { changed: 0 });
    ev(opus[1], d2, 'saved', { by: AGENT });
    ev(opus[1], d2, 'sent', { changed: 0.2, at: '2026-11-19T09:00:00.000Z' });
    // Sonnet: three drafts, one accepted, one discarded, one withdrawn, and a post.
    ev(sonnet[0], early, 'saved', { by: AGENT });
    ev(sonnet[0], early, 'sent', { changed: 0 });
    ev(sonnet[1], early, 'saved', { by: AGENT });
    ev(sonnet[1], early, 'discarded');
    ev(sonnet[1], d2, 'saved', { by: AGENT });
    ev(sonnet[1], d2, 'discarded', { by: AGENT });
    ev(sonnet[0], '', 'posted', { by: AGENT, version: null, at: d2 });
    // Not pinned: no arm's. Before the period: not counted.
    ev(unpinned, early, 'saved', { by: AGENT });
    ev(unpinned, early, 'sent', { changed: 0 });
    ev(sonnet[0], '2026-11-16T10:00:00.000Z', 'saved', { by: AGENT });
    ev(sonnet[0], '2026-11-16T10:00:00.000Z', 'sent', { changed: 0, at: early });
    // Opus: $4 (1M input). Sonnet: $1 (0.5M input at $2), and what fell back to Opus, $0.40.
    const row = (detail, quantity) => usageRow(env.DB, {
      day: '2026-11-18', service: 'bedrock', metric: 'input_tokens', detail, org: 'acme', team: 'helix', quantity,
    });
    row('us.anthropic.claude-opus-5-5#model=opus', 1e6);
    row('us.anthropic.claude-sonnet-5-5#model=sonnet', 5e5);
    row('us.anthropic.claude-opus-5-5#model=sonnet', 1e5);
    let r = await cogsReport(env, url('from=2026-11-17&to=2026-11-18'), { now: LATER });
    const x = r.experiments.find((e) => e.id === 'model');
    assert.equal(x.measure, 'drafts');
    const [o, s] = x.arms;
    assert.deepEqual([o.id, s.id], ['opus', 'sonnet']);
    // `changed`: how much of the sent drafts' text a person changed, added up.
    assert.deepEqual(o.drafts, {
      started: 2, sent: 1, edited: 1, discarded: 0, withdrawn: 0, posts: 0, changed: 0.2,
    });
    assert.deepEqual(s.drafts, {
      started: 3, sent: 1, edited: 0, discarded: 1, withdrawn: 1, posts: 1, changed: 0,
    });
    assert.equal(o.accepted, 2);
    assert.equal(o.acceptance, 1);
    close(o.perAccepted, 2);
    close(s.acceptance, 1 / 3);
    close(s.usd, 1.4);
    close(s.perAccepted, 1.4);
    close(s.vs, 1.4 / 2 - 1);
    assert.equal(o.vs, null);
    close(s.margin, 1.96);
    assert.deepEqual(Object.keys(s.models).sort(), ['us.anthropic.claude-opus-5-5', 'us.anthropic.claude-sonnet-5-5']);
    assert.deepEqual(r.unpriced, []);
    // Of what is selected: another customer's, none.
    r = await cogsReport(env, url('from=2026-11-17&to=2026-11-18&org=globex'), { now: LATER });
    assert.equal(r.experiments.find((e) => e.id === 'model'), undefined);
    // A period before the window has none of its drafts.
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02'), { now: NOW });
    assert.equal(r.experiments.find((e) => e.id === 'model'), undefined);
    // Nor one after it was released: a pinned thread runs AGENT_MODEL since, untagged.
    const since = new Date(Date.parse(MODEL.released) + 3600000).toISOString();
    ev(sonnet[0], since, 'saved', { by: AGENT });
    ev(sonnet[0], since, 'sent', { changed: 0 });
    const day = since.slice(0, 10);
    r = await cogsReport(env, url(`from=${day}&to=${day}`), { now: Date.parse(since) + 86400000 });
    assert.equal(r.experiments.find((e) => e.id === 'model'), undefined);
  });

  it('sets the playbooks experiment\'s arms side by side, per reply', async () => {
    const env = seeded();
    const LATER = Date.parse('2026-12-10T12:00:00Z');
    const keys = Array.from({ length: 40 }, (_, i) => `slack:T0:C0:17000000${i}.000100`);
    const off = keys.filter((k) => assignedArm(PLAYBOOKS, k).id === 'off').slice(0, 2);
    const told = keys.filter((k) => assignedArm(PLAYBOOKS, k).id === 'clef').slice(0, 2);
    const AGENT = 91;
    env.DB.sqlite.prepare("INSERT INTO people (id, email, name, staff) VALUES (?, ?, 'opspile agent', 0)")
      .run(AGENT, AGENT_EMAIL);
    const ev = (key, draft, action, {
      by = 2, changed = null, version = draft, at = draft,
    } = {}) => env.DB.sqlite.prepare(`INSERT INTO draft_events (thread, draft, version, action,
        person, by_agent, origin, origin_agent, changed, org, team, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 'acme', 'helix', ?)`)
      .run(key, draft, version, action, by, Number(by === AGENT), AGENT, changed, at);
    const d1t = '2026-12-04T10:00:00.000Z';
    const d2 = '2026-12-04T11:00:00.000Z';
    // Off: one accepted draft, one discarded. Told: one accepted, and two posts of its own.
    ev(off[0], d1t, 'saved', { by: AGENT });
    ev(off[0], d1t, 'sent', { changed: 0 });
    ev(off[1], d1t, 'saved', { by: AGENT });
    ev(off[1], d1t, 'discarded');
    ev(told[0], d1t, 'saved', { by: AGENT });
    ev(told[0], d1t, 'sent', { changed: 0.1 });
    ev(told[1], '', 'posted', { by: AGENT, version: null, at: d1t });
    ev(told[1], '', 'posted', { by: AGENT, version: null, at: d2 });
    // Before the window: no arm's.
    ev(told[0], '2026-12-02T10:00:00.000Z', 'saved', { by: AGENT });
    ev(told[0], '2026-12-02T10:00:00.000Z', 'sent', { changed: 0, at: d1t });
    const row = (detail, quantity) => usageRow(env.DB, {
      day: '2026-12-04', service: 'bedrock', metric: 'input_tokens', detail, org: 'acme', team: 'helix', quantity,
    });
    row('us.anthropic.claude-opus-5-5#playbooks=off', 5e5);
    row('us.anthropic.claude-opus-5-5#playbooks=clef', 1.5e6);
    const r = await cogsReport(env, url('from=2026-12-01&to=2026-12-05'), { now: LATER });
    const x = r.experiments.find((e) => e.id === 'playbooks');
    assert.equal(x.measure, 'replies');
    const [o, c] = x.arms;
    assert.deepEqual([o.id, c.id], ['off', 'clef']);
    assert.deepEqual([o.accepted, o.replies, c.accepted, c.replies], [1, 1, 1, 3]);
    close(o.perReply, 2);
    close(c.perReply, 2);
    close(c.perAccepted, 6);
    close(c.vs, 0);
    close(c.margin, 1.96 / Math.sqrt(3));
  });

  it('sets the share of failed tool calls beside each arm, and changes nothing else', async () => {
    const env = seeded();
    const before = await cogsReport(env, url('from=2026-11-01&to=2026-11-02'), { now: NOW });
    const row = (metric, detail, quantity, org = 'acme') => usageRow(env.DB, {
      day: '2026-11-02', service: 'volume', metric, detail, org, team: 'helix', quantity,
    });
    row('tool_calls', '#playbooks=off#prompt=full', 300);
    row('tool_errors', '#playbooks=off#prompt=full', 15);
    row('tool_calls', '#playbooks=clef#prompt=short', 200);
    row('tool_errors', '#playbooks=clef#prompt=short', 20);
    row('tool_calls', '#prompt=short', 100, 'globex');
    row('tool_errors', '#prompt=short', 10, 'globex');
    const r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02'), { now: NOW });
    const prompt = r.experiments.find((e) => e.id === 'prompt');
    assert.equal(prompt.measure, 'replies');
    const [full, short] = prompt.arms;
    assert.deepEqual([full.id, full.toolCalls, full.toolErrors], ['full', 300, 15]);
    assert.deepEqual([short.id, short.toolCalls, short.toolErrors], ['short', 300, 30]);
    close(full.toolErrorRate, 0.05);
    close(short.toolErrorRate, 0.1);
    const playbooks = r.experiments.find((e) => e.id === 'playbooks');
    assert.deepEqual(playbooks.arms.map((a) => [a.id, a.toolErrors, a.toolCalls]), [
      ['off', 15, 300], ['clef', 20, 200],
    ]);
    // Of the customer picked only.
    const acme = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&org=acme'), { now: NOW });
    const shortOf = (x) => x.experiments.find((e) => e.id === 'prompt').arms.find((a) => a.id === 'short');
    assert.equal(shortOf(acme).toolCalls, 200);
    // Counted, never priced: the costs and the volume are as they were.
    assert.deepEqual([r.totals, r.unpriced, r.services], [
      before.totals, before.unpriced, before.services,
    ]);
  });

  it('sets what the wrap-up experiment\'s arms did beside their cost, per thread', async () => {
    const env = seeded();
    const LATER = Date.parse('2026-12-20T12:00:00Z');
    const keys = Array.from({ length: 60 }, (_, i) => `slack:T0:C0:17000000${i}.000100`);
    const everyDay = keys.filter((k) => assignedArm(WRAPUP, k).id === 'daily').slice(0, 7);
    const none = keys.filter((k) => assignedArm(WRAPUP, k).id === 'none').slice(0, 2);
    const addThread = (key, channel, ...ats) => {
      env.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org,
          team, kind, path, root_at, any_at, updated_at)
        VALUES (?, 'slack', 'T0', ?, ?, 'acme', 'helix', 'channel', ?, ?, ?, ?)`)
        .run(key, channel, key, `p/${key}`, ats[0], ats.at(-1), ats.at(-1));
      ats.forEach((at, i) => env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant,
          channel_id, id, thread, at) VALUES ('slack', 'T0', ?, ?, ?, ?)`).run(channel, `${key}:${i}`, key, at));
    };
    // C0 has its agent switched on, C9 off; C7 has no switch, and its team's default is on.
    env.DB.sqlite.exec(`INSERT INTO agent_channels (channel_id, enabled, changed_at) VALUES
      ('C0', 1, '2026-11-01T00:00:00Z'), ('C9', 0, '2026-11-01T00:00:00Z');
      INSERT INTO agent_teams (team, enabled, changed_at) VALUES ('helix', 1, '2026-11-01T00:00:00Z')`);
    // The arms' threads, with a message in the window: five of the daily arm's, two of none's.
    [everyDay[0], everyDay[1], everyDay[2], ...none].forEach((k) => addThread(k, 'C0', '2026-12-10T09:00:00.000Z'));
    addThread(everyDay[3], 'C7', '2026-12-11T09:00:00.000Z');
    // Active in the window and after it: the arm's.
    addThread(everyDay[6], 'C0', '2026-12-15T09:00:00.000Z', '2026-12-28T09:00:00.000Z');
    // No agent there: not the arm's.
    addThread(everyDay[4], 'C9', '2026-12-12T09:00:00.000Z');
    // Active before the window and after it, but not in it: not the arm's either.
    addThread(everyDay[5], 'C0', '2026-11-20T09:00:00.000Z', '2027-01-05T09:00:00.000Z');
    const act = (agent, action, at, files = null) => env.DB.sqlite.prepare(`INSERT INTO agent_actions
        (agent, action, repo, files, org, team, at) VALUES (?, ?, ?, ?, 'acme', 'helix', ?)`)
      .run(agent, action, files === null ? null : 'kb-org-acme', files, at);
    // Before the window: in no arm's count, but the first action recorded.
    act(everyDay[5], 'kb_write', '2026-12-08T10:00:00.000Z', 1);
    act(everyDay[0], 'kb_write', '2026-12-10T10:00:00.000Z', 2);
    act(everyDay[0], 'kb_write', '2026-12-11T10:00:00.000Z', 1);
    act(everyDay[0], 'resolve', '2026-12-11T11:00:00.000Z');
    act(everyDay[0], 'label', '2026-12-11T11:00:00.000Z');
    act(everyDay[0], 'ask_teammate', '2026-12-12T10:00:00.000Z');
    act(everyDay[0], 'wakeup_after_idle', '2026-12-12T10:00:00.000Z');
    act(everyDay[1], 'draw_stack', '2026-12-11T11:00:00.000Z', 1);
    act(everyDay[1], 'resolve', '2026-12-12T11:00:00.000Z');
    act(everyDay[1], 'unresolve', '2026-12-13T11:00:00.000Z');
    // Its thread's channel has no agent now: what it did then still counts.
    act(everyDay[4], 'kb_write', '2026-12-12T11:00:00.000Z', 1);
    act(none[0], 'kb_write', '2026-12-10T12:00:00.000Z', 1);
    for (const followup of ['wakeup_after', 'wakeup_after_idle', 'sidebar_followup', 'request_membership']) {
      act(none[0], followup, '2026-12-11T12:00:00.000Z');
    }
    // A knowledge-base agent's: no thread's, so in no arm of an experiment by thread.
    act('kb:helix:acme', 'kb_write', '2026-12-10T13:00:00.000Z', 1);
    // The hourly counts: the period's latest day is how the arms stood.
    const state = (day, arm, threads, open, waiting, org = 'acme') => env.DB.sqlite.prepare(`INSERT
        INTO experiment_states (experiment, arm, day, org, team, threads, open, waiting, at)
      VALUES ('wrapup', ?, ?, ?, 'helix', ?, ?, ?, ?)`).run(arm, day, org, threads, open, waiting, `${day}T11:00:00.000Z`);
    state('2026-12-19', 'daily', 5, 4, 3);
    state('2026-12-20', 'daily', 5, 2, 1);
    state('2026-12-20', 'none', 2, 2, 2);
    state('2026-12-21', 'none', 2, 0, 0);
    const row = (detail, quantity) => usageRow(env.DB, {
      day: '2026-12-10', service: 'bedrock', metric: 'input_tokens', detail, org: 'acme', team: 'helix', quantity,
    });
    row('us.anthropic.claude-opus-5-5#wrapup=daily', 1e6);
    row('us.anthropic.claude-opus-5-5#wrapup=none', 6e5);
    const r = await cogsReport(env, url('from=2026-12-01&to=2026-12-20'), { now: LATER });
    const x = r.experiments.find((e) => e.id === 'wrapup');
    assert.equal(x.measure, 'replies');
    // Its window opened after the first action recorded: counted from the window, said nowhere.
    assert.equal(x.actionsSince, null);
    const [d, n] = x.arms;
    assert.deepEqual([d.id, n.id], ['daily', 'none']);
    assert.deepEqual([d.actions.threads, n.actions.threads], [5, 2]);
    const { knowledge: dk, resolutions: dr, followups: df } = d.actions;
    const { knowledge: nk, resolutions: nr, followups: nf } = n.actions;
    assert.deepEqual(
      [dk.count, dk.files, dk.writers, nk.count, nk.files, nk.writers],
      [4, 5, 3, 1, 1, 1],
    );
    assert.deepEqual([dr.count, dr.takenBack, dr.labels, nr.count], [2, 1, 1, 0]);
    assert.deepEqual(df.by, { ask_teammate: 1, wakeup_after_idle: 1 });
    assert.deepEqual([df.count, nf.count], [2, 4]);
    assert.deepEqual(nf.by, {
      wakeup_after: 1, wakeup_after_idle: 1, sidebar_followup: 1, request_membership: 1,
    });
    close(dk.perThread, 0.8);
    close(nk.perThread, 0.5);
    assert.equal(dk.vs, null);
    close(nk.vs, 0.5 / 0.8 - 1);
    close(nr.vs, -1);
    close(nf.vs, 2 / 0.4 - 1);
    close(dk.margin, 1.96 / 2);
    assert.equal(nr.margin, null);
    assert.deepEqual(d.actions.state, {
      day: '2026-12-20', at: '2026-12-20T11:00:00.000Z', threads: 5, open: 2, waiting: 1, openShare: 0.4, waitingShare: 0.2,
    });
    assert.equal(n.actions.state.openShare, 1);
    close(n.usd / d.usd, 0.6);
    // The playbooks experiment's too, but from the first action recorded, after its window opened;
    // it keeps no states.
    const p = r.experiments.find((e) => e.id === 'playbooks');
    assert.equal(p.actionsSince, '2026-12-08T10:00:00.000Z');
    assert.equal(p.arms.reduce((sum, a) => sum + a.actions.knowledge.count, 0), 6);
    assert.ok(p.arms.every((a) => a.actions.state === null));
    // Of what is selected: another customer did nothing.
    const other = await cogsReport(env, url('from=2026-12-01&to=2026-12-20&org=globex'), { now: LATER });
    assert.equal(other.experiments.find((e) => e.id === 'wrapup'), undefined);
  });

  it('sets what the prompt experiment\'s arms did beside their tool errors, per thread', async () => {
    const env = seeded();
    const LATER = Date.parse('2026-12-20T12:00:00Z');
    const keys = Array.from({ length: 60 }, (_, i) => `slack:T0:C0:17000000${i}.000100`);
    const full = keys.filter((k) => assignedArm(PROMPT, k).id === 'full').slice(0, 2);
    const short = keys.filter((k) => assignedArm(PROMPT, k).id === 'short').slice(0, 2);
    env.DB.sqlite.exec(`INSERT INTO agent_channels (channel_id, enabled, changed_at)
      VALUES ('C0', 1, '2026-11-01T00:00:00Z')`);
    for (const key of [...full, ...short]) {
      env.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org,
          team, kind, path, root_at, any_at, updated_at) VALUES (?, 'slack', 'T0', 'C0', ?, 'acme',
          'helix', 'channel', ?, '2026-12-12T09:00:00.000Z', '2026-12-12T09:00:00.000Z',
          '2026-12-12T09:00:00.000Z')`).run(key, key, `p/${key}`);
      // After the first action recorded, which the counts start from.
      env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at)
        VALUES ('slack', 'T0', 'C0', ?, ?, '2026-12-12T09:00:00.000Z')`).run(key, key);
    }
    const act = (agent, action, files = null) => env.DB.sqlite.prepare(`INSERT INTO agent_actions
        (agent, action, repo, files, org, team, at)
      VALUES (?, ?, ?, ?, 'acme', 'helix', '2026-12-11T10:00:00.000Z')`)
      .run(agent, action, files === null ? null : 'kb-org-acme', files);
    // The full prompt's agents filed, resolved and followed up; the short one's, half as much.
    act(full[0], 'kb_write', 2);
    act(full[1], 'kb_write', 1);
    act(full[0], 'resolve');
    act(full[1], 'resolve');
    act(full[0], 'ask_teammate');
    act(full[1], 'wakeup_after');
    act(short[0], 'kb_write', 1);
    act(short[0], 'resolve');
    act(short[1], 'wakeup_after_idle');
    const row = (service, metric, detail, quantity) => usageRow(env.DB, {
      day: '2026-12-10', service, metric, detail, org: 'acme', team: 'helix', quantity,
    });
    row('bedrock', 'input_tokens', 'us.anthropic.claude-opus-5-5#prompt=full', 1e6);
    row('bedrock', 'input_tokens', 'us.anthropic.claude-opus-5-5#prompt=short', 5e5);
    row('volume', 'tool_calls', '#prompt=full', 200);
    row('volume', 'tool_errors', '#prompt=full', 8);
    row('volume', 'tool_calls', '#prompt=short', 100);
    row('volume', 'tool_errors', '#prompt=short', 9);
    const r = await cogsReport(env, url('from=2026-12-01&to=2026-12-20'), { now: LATER });
    const x = r.experiments.find((e) => e.id === 'prompt');
    assert.equal(x.actionsSince, '2026-12-11T10:00:00.000Z');
    const [f, s] = x.arms;
    assert.deepEqual([f.id, s.id], ['full', 'short']);
    // Both beside the cost: the tool errors, and what the agents did.
    close(f.toolErrorRate, 0.04);
    close(s.toolErrorRate, 0.09);
    assert.deepEqual([f.actions.threads, s.actions.threads], [2, 2]);
    assert.deepEqual(
      [f.actions.knowledge.count, f.actions.resolutions.count, f.actions.followups.count],
      [2, 2, 2],
    );
    assert.deepEqual(
      [s.actions.knowledge.count, s.actions.resolutions.count, s.actions.followups.count],
      [1, 1, 1],
    );
    for (const k of ['knowledge', 'resolutions', 'followups']) {
      assert.equal(f.actions[k].vs, null);
      close(s.actions[k].vs, -0.5);
    }
    assert.deepEqual(s.actions.followups.by, { wakeup_after_idle: 1 });
    // It keeps no counts of how its threads stood: only the wrap-up experiment does.
    assert.ok(!PROMPT.states);
    assert.equal(f.actions.state, null);
    close(s.usd / f.usd, 0.5);
  });

  it('sets the quiet experiment\'s arms side by side by channel, with the turns each took and let pass', async () => {
    const env = seeded();
    const LATER = Date.parse('2026-12-20T12:00:00Z');
    const channels = Array.from({ length: 40 }, (_, i) => `C0Q${i}`);
    const always = channels.find((c) => assignedArm(QUIET, c).id === 'always');
    const quiet = channels.find((c) => assignedArm(QUIET, c).id === 'quiet');
    const AGENT = 91;
    env.DB.sqlite.prepare("INSERT INTO people (id, email, name, staff) VALUES (?, ?, 'opspile agent', 0)")
      .run(AGENT, AGENT_EMAIL);
    // Two threads a channel: their keys' arms are not the channel's.
    const keys = (c) => [`slack:T0:${c}:1700000001.000100`, `slack:T0:${c}:1700000002.000100`];
    const at = '2026-12-10T10:00:00.000Z';
    for (const c of [always, quiet]) {
      for (const k of keys(c)) {
        env.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org,
            team, channel_name, path, root_at, last_at, any_at, messages, updated_at)
          VALUES (?, 'slack', 'T0', ?, ?, 'acme', 'helix', 'Main', 'p/', ?, ?, ?, 1, ?)`)
          .run(k, c, k.split(':').at(-1), at, at, at, at);
        env.DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at)
          VALUES ('slack', 'T0', ?, ?, ?, ?)`).run(c, k.split(':').at(-1), k, at);
      }
    }
    // Their team has agents in its channels.
    env.DB.sqlite.exec(`INSERT INTO agent_teams (team, enabled, changed_at)
      VALUES ('helix', 1, '2026-11-01T00:00:00Z')`);
    // What their agents did: by the channel of the agent's thread; a knowledge base's is no arm's.
    const act = (agent, action) => env.DB.sqlite.prepare(`INSERT INTO agent_actions (agent, action,
        repo, files, org, team, at) VALUES (?, ?, NULL, NULL, 'acme', 'helix', ?)`).run(agent, action, at);
    act(keys(always)[0], 'resolve');
    act(keys(always)[1], 'resolve');
    act(keys(quiet)[1], 'ask_teammate');
    act('kb:helix:acme', 'resolve');
    env.DB.sqlite.prepare(`INSERT INTO experiment_states (experiment, arm, day, org, team, threads,
        open, waiting, at) VALUES ('quiet', ?, '2026-12-19', 'acme', 'helix', 2, ?, 0, ?)`)
      .run('quiet', 2, '2026-12-19T11:00:00.000Z');
    const ev = (key, draft, action, { by = 2, changed = null } = {}) => env.DB.sqlite.prepare(`INSERT
        INTO draft_events (thread, draft, version, action, person, by_agent, origin, origin_agent,
          changed, org, team, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 'acme', 'helix', ?)`)
      .run(key, draft, draft, action, by, Number(by === AGENT), AGENT, changed, draft);
    // Always: two accepted drafts, one in each thread. Quiet: one.
    ev(keys(always)[0], at, 'saved', { by: AGENT });
    ev(keys(always)[0], at, 'sent', { changed: 0 });
    ev(keys(always)[1], at, 'saved', { by: AGENT });
    ev(keys(always)[1], at, 'sent', { changed: 0 });
    ev(keys(quiet)[0], at, 'saved', { by: AGENT });
    ev(keys(quiet)[0], at, 'sent', { changed: 0 });
    const turn = (day, arm, kind, q, taken, n, usd) => env.DB.sqlite.prepare(`INSERT INTO
        quiet_turns (day, arm, org, team, kind, quiet, taken, turns, usd)
      VALUES (?, ?, 'acme', 'helix', ?, ?, ?, ?, ?)`).run(day, arm, kind, q, taken, n, usd);
    turn('2026-12-10', 'always', 'messages', 0, 1, 10, 4);
    turn('2026-12-10', 'always', 'idle', 1, 1, 6, 2);
    turn('2026-12-10', 'quiet', 'messages', 0, 1, 8, 3);
    turn('2026-12-10', 'quiet', 'idle', 1, 0, 5, 0);
    turn('2026-12-10', 'quiet', 'sidebar', 1, 1, 1, 0.5);
    // Before the window: not counted.
    turn('2026-12-08', 'quiet', 'idle', 1, 0, 50, 0);
    const row = (detail, quantity) => usageRow(env.DB, {
      day: '2026-12-10', service: 'bedrock', metric: 'input_tokens', detail, org: 'acme', team: 'helix', quantity,
    });
    row('us.anthropic.claude-sonnet-5-5#quiet=always', 2e6);
    row('us.anthropic.claude-sonnet-5-5#quiet=quiet', 1e6);
    const r = await cogsReport(env, url('from=2026-12-01&to=2026-12-20'), { now: LATER });
    const x = r.experiments.find((e) => e.id === 'quiet');
    assert.equal(x.unit, 'channel');
    const [a, q] = x.arms;
    assert.deepEqual([a.id, q.id], ['always', 'quiet']);
    assert.deepEqual([a.replies, q.replies], [2, 1]);
    assert.deepEqual(
      [a.turns.turns, a.turns.quiet, a.turns.passed, q.turns.turns, q.turns.quiet, q.turns.passed],
      [16, 6, 0, 9, 1, 5],
    );
    close(a.turns.quietUsd, 2);
    close(a.turns.usd, 6);
    close(q.turns.quietUsd, 0.5);
    assert.equal(q.turns.kinds.idle.passed, 5);
    // What the arms' agents did, per thread of the arm's channels, and how their threads stood.
    const did = (arm) => [arm.actions.threads, arm.actions.resolutions.count,
      arm.actions.followups.count];
    assert.deepEqual([did(a), did(q)], [[2, 2, 0], [2, 0, 1]]);
    assert.equal(q.actions.state.open, 2);
    // Another team's: none of these.
    const other = await cogsReport(env, url('from=2026-12-01&to=2026-12-20&team=edge'), { now: LATER });
    assert.equal(other.experiments.find((e) => e.id === 'quiet'), undefined);
  });

  it('filters by customer, team and service, after sharing out', async () => {
    const env = seeded();
    let r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&org=globex'), { now: NOW });
    close(r.totals.flow, 0.5);
    assert.equal(r.totals.messages, 20);
    // The chart is the customer's too: its share of the shared Workers requests.
    close(daily(r)[0].services.workers, 0.25);
    assert.equal(daily(r)[0].services.bedrock, undefined);
    close(r.totals.perMessage, 0.5 / 20);
    // The customer list stays whole, to pick another.
    assert.deepEqual(r.orgs.map((o) => o.org).sort(), ['acme', 'globex']);
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&service=workers'), { now: NOW });
    close(r.totals.flow, 2);
    assert.deepEqual(r.services.map((s) => s.id), ['workers']);
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&allocate=none'), { now: NOW });
    close(r.orgs.find((o) => o.org === '').flow, 2);
    close(r.orgs.find((o) => o.org === 'acme').flow, 8);
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&allocate=none&org=acme'), { now: NOW });
    close(daily(r)[1].services.bedrock, 4);
    assert.equal(daily(r)[1].services.workers, undefined);
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&team=helix'), { now: NOW });
    close(r.totals.flow, 10);
    close(daily(r)[1].services.workers, 1);
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&team=edge'), { now: NOW });
    assert.equal(r.totals.flow, 0);
    assert.equal(r.totals.perMessage, null);
  });

  it('estimates from the first whole day every source counted, to now', async () => {
    const since = { account: '2026-10-01', d1: '2026-10-01', meter: '2026-11-01' };
    const p = { from: '2026-10-04', to: '2026-11-02' };
    assert.deepEqual(estimateWindow(p, since, NOW), { from: '2026-11-02', days: 0.5 });
    assert.deepEqual(estimateWindow(p, {}, NOW), { from: '2026-10-04', days: 29.5 });
    assert.deepEqual(estimateWindow({ from: '2026-10-01', to: '2026-10-31' }, { meter: '2026-09-01' }, NOW), { from: '2026-10-01', days: 31 });
    assert.equal(estimateWindow({ from: '2026-10-01', to: '2026-11-01' }, since, NOW), null);
    // The meter started on the 1st: its first day is partial, so the estimates count the 2nd only.
    const env = seeded({ counting: false });
    let r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02'), { now: NOW });
    assert.deepEqual(r.estimate, { from: '2026-11-02', days: 0.5 });
    close(r.totals.flow, 10);
    assert.equal(r.totals.messages, 80);
    close(r.totals.flowMonthly, (5 / 0.5) * 30.44);
    close(r.totals.perMessage, 5 / 40);
    close(r.totals.perThread, 5 / 4);
    close(r.services.find((s) => s.id === 'bedrock').perMessage, 4 / 40);
    close(r.orgs.find((o) => o.org === 'acme').perThread, (4 + 0.75) / 3);
    r = await cogsReport(env, url('from=2026-10-30&to=2026-11-01'), { now: NOW });
    assert.equal(r.estimate, null);
    assert.equal(r.totals.flowMonthly, null);
    assert.equal(r.totals.perMessage, null);
    assert.equal(r.orgs.find((o) => o.org === 'acme').perMessage, null);
  });

  it('counts the agents\' drafts, and costs an accepted one', async () => {
    const env = seeded();
    const AGENT = 91;
    env.DB.sqlite.prepare("INSERT INTO people (id, email, name, staff) VALUES (?, ?, 'opspile agent', 0)")
      .run(AGENT, AGENT_EMAIL);
    const ev = (at, action, org, {
      by = 2, origin = AGENT, changed = null, version = 'v2', how = null,
    } = {}) => env.DB.sqlite.prepare(`INSERT INTO draft_events (thread, draft, version, action, how,
        person, by_agent, origin, origin_agent, changed, org, team, at)
      VALUES ('t', 'v1', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'helix', ?)`)
      .run(...[version, action, how, by, Number(by === AGENT), origin, Number(origin === AGENT),
        changed, org, at]);
    // Counting since long before the period.
    ev('2026-10-01T09:00:00.000Z', 'saved', 'acme', { by: AGENT, version: 'v1' });
    const at = '2026-11-01T10:00:00.000Z';
    ev(at, 'saved', 'acme', { by: AGENT, version: 'v1' });
    ev(at, 'saved', 'acme', { by: 1 });
    ev(at, 'sent', 'acme', { changed: 0, how: 'me' });
    ev(at, 'sent', 'acme', { changed: 0.3, how: 'app' });
    ev(at, 'discarded', 'globex');
    ev(at, 'discarded', 'acme', { by: AGENT });
    ev(at, 'posted', 'acme', { by: AGENT, how: 'agent' });
    // A person's own draft, sent, is not the agent's.
    ev(at, 'sent', 'acme', { origin: 1, changed: 0, how: 'me' });
    // One of the agent's drafts is still open.
    env.DB.sqlite.exec(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      path, updated_at) VALUES ('t', 'slack', 'E1', 'C1', '1.1', 'acme', 'helix', 'p/', '${at}')`);
    env.DB.sqlite.prepare(`INSERT INTO drafts (thread, body, person, created_at, updated_at, origin)
      VALUES ('t', 'Hi', ?, ?, ?, ?)`).run(AGENT, at, at, AGENT);
    let r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02'), { now: NOW });
    assert.deepEqual({ ...r.drafts, estimate: undefined }, {
      started: 1,
      sent: 1,
      edited: 1,
      discarded: 1,
      withdrawn: 1,
      agentPosts: 1,
      accepted: 2,
      decided: 4,
      acceptance: 0.5,
      open: 1,
      estimate: undefined,
    });
    close(r.totals.perAcceptedDraft, 10 / 2);
    close(r.totals.perAgentReply, 10 / 3);
    close(r.services.find((x) => x.id === 'bedrock').perAcceptedDraft, 8 / 2);
    const acme = r.orgs.find((o) => o.org === 'acme');
    assert.deepEqual([acme.accepted, acme.agentPosts], [2, 1]);
    close(acme.perAcceptedDraft, 9.5 / 2);
    assert.equal(r.orgs.find((o) => o.org === 'globex').perAcceptedDraft, null);
    assert.equal(r.since.drafts, '2026-10-01');
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&org=globex'), { now: NOW });
    assert.deepEqual([r.drafts.accepted, r.drafts.discarded, r.drafts.open], [0, 1, 0]);
    assert.equal(r.totals.perAcceptedDraft, null);
    // Counted from the first whole day of the drafts' events: none were accepted on the 2nd.
    env.DB.sqlite.exec("DELETE FROM draft_events WHERE at < '2026-11-01'");
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02'), { now: NOW });
    assert.deepEqual(r.drafts.estimate, { from: '2026-11-02', days: 0.5 });
    assert.equal(r.drafts.accepted, 2);
    assert.equal(r.totals.perAcceptedDraft, null);
    close(r.totals.perMessage, 10 / 80);
  });

  it('charts about as many columns whatever the period: by the hour, the day or the week', async () => {
    const at = (from, days) => chartUnit({ from, days }, NOW);
    assert.equal(at('2026-10-27', 7), 'hour');
    assert.equal(at('2026-10-26', 7), 'hour');
    assert.equal(at('2026-10-25', 7), 'day', 'older than the hours kept');
    assert.equal(at('2026-10-04', 30), 'day');
    assert.equal(at('2026-08-05', 90), 'week');
    const costs = new Map([['2026-10-31', { workers: 1 }], ['2026-11-01', { workers: 2, d1: 1 }], ['2026-11-02', { d1: 4 }]]);
    // Weeks from Monday, cut to the period.
    assert.deepEqual(columns('week', '2026-10-29', '2026-11-10', costs, NOW), [
      { at: '2026-10-29', until: '2026-11-01', services: { workers: 3, d1: 1 } },
      { at: '2026-11-02', until: '2026-11-08', services: { d1: 4 } },
      { at: '2026-11-09', until: '2026-11-10', services: {} },
    ]);
    const env = seeded();
    // The same days a month later: their hours are gone, so by the day.
    let r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02'), { now: NOW + 30 * 86400000 });
    assert.equal(r.chart.unit, 'day');
    assert.deepEqual(r.chart.columns.map((c) => c.at), ['2026-11-01', '2026-11-02']);
    close(r.chart.columns[1].services.workers, 1);
    close(r.chart.columns[1].services.bedrock, 4);
    r = await cogsReport(env, url('from=2026-08-01&to=2026-11-02'), { now: NOW });
    assert.equal(r.chart.unit, 'week');
    assert.equal(r.chart.columns.length, 15);
    assert.equal(r.chart.columns.at(-2).at, '2026-10-26');
    close(r.chart.columns.at(-2).services.bedrock, 4);
    close(r.chart.columns.at(-1).services.workers, 1);
    close(r.chart.columns.reduce((n, c) => n + (c.services.workers || 0), 0), 2);
  });

  it('charts by customer or team as well: what is picked\'s own and its share, the rest as other', async () => {
    const env = seeded();
    const sumOf = (r, k) => r.chart.columns.reduce((n, c) => n + (c.groups?.[k] || 0), 0);
    let r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&by=orgs'), { now: NOW });
    assert.equal(r.chart.by, 'orgs');
    // acme: $4 of Opus a day and 3/4 of $1 of shared Workers requests; globex the other 1/4.
    close(sumOf(r, 'acme'), 2 * 4.75);
    close(sumOf(r, 'globex'), 2 * 0.25);
    close(daily(r)[1].services.workers, 1);
    // The customers beyond the biggest are one series.
    for (let i = 0; i < CHART_GROUPS; i += 1) {
      usageRow(env.DB, {
        day: '2026-11-02', hour: 9, service: 'bedrock', metric: 'input_tokens', detail: 'us.anthropic.claude-opus-5-5', org: `big${i}`, team: 'helix', quantity: 3e6,
      });
    }
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&by=orgs'), { now: NOW });
    close(sumOf(r, OTHER), 9.5 + 0.5);
    assert.equal(sumOf(r, 'acme'), 0);
    close(sumOf(r, 'big0'), 12);
    // Picked, a customer is its own whatever its size; not shared out, the shared rows are Shared.
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&by=orgs&org=acme,(shared)&allocate=none'), { now: NOW });
    close(sumOf(r, 'acme'), 8);
    close(sumOf(r, ''), 2);
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&by=teams&allocate=none'), { now: NOW });
    close(sumOf(r, 'helix'), 8 + CHART_GROUPS * 12);
    close(sumOf(r, ''), 2);
    // By service, the columns have no groups.
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02&by=nonsense'), { now: NOW });
    assert.equal(r.chart.by, 'services');
    assert.ok(r.chart.columns.every((c) => !c.groups));
  });

  it('compares whole days with the same days a period earlier, a week each for a long one', () => {
    // A week with today: its six whole days, and the six a week before (weekdays meet theirs).
    const week = trendWindows({ from: '2026-10-27', to: '2026-11-02', days: 7 }, NOW);
    assert.deepEqual(
      [week.from, week.to, week.prevFrom, week.prevTo, week.days, week.size],
      ['2026-10-27', '2026-11-01', '2026-10-20', '2026-10-25', 6, 1],
    );
    assert.equal(week.slots.length, 12);
    // A past period: all of it, and the one before.
    const past = trendWindows({ from: '2026-10-25', to: '2026-10-31', days: 7 }, NOW);
    assert.deepEqual([past.to, past.prevFrom, past.prevTo], ['2026-10-31', '2026-10-18', '2026-10-24']);
    // 90 days: 89 whole ones, in weeks, the last of each window the 5 left.
    const long = trendWindows({ from: '2026-08-05', to: '2026-11-02', days: 90 }, NOW);
    assert.equal(long.size, 7);
    const lengths = long.slots.filter((s) => s.w === 1).map((s) => s.days);
    assert.deepEqual(lengths, [...Array(12).fill(7), 5]);
    assert.deepEqual(long.slots.at(-1), {
      w: 1, from: '2026-10-28', to: '2026-11-01', days: 5,
    });
    assert.equal(trendWindows({ from: '2026-10-31', to: '2026-11-02', days: 3 }, NOW), null, 'two whole days');
  });

  it('calls a change clear only beyond the days\' ups and downs', () => {
    const days = (...ys) => ys.map((y) => ({ y, x: 1 }));
    const of = (slots) => ratioOf(slots, (s) => s.y, (s) => s.x);
    assert.deepEqual(compare(of(days(2, 2, 2)), of(days(3, 3, 3))), {
      was: 2, now: 3, change: 0.5, direction: 'up',
    });
    assert.equal(compare(of(days(1, 3, 1, 3)), of(days(3, 1, 3, 2))).direction, 'steady');
    assert.equal(compare(of(days(10, 11, 9, 10, 11, 9)), of(days(8, 7, 8, 9, 7, 8))).direction, 'down');
    assert.equal(compare(of(days(2, 2, 2)), of(days(2, 2, 2))).direction, 'steady');
    assert.equal(compare(of(days(0, 0, 0)), of(days(0, 0, 0))), null);
    assert.equal(of([{ y: 1, x: 0 }, { y: 1, x: 0 }]), null);
  });

  it('shows each big number\'s trend against the period before, of what is selected', async () => {
    const env = seeded();
    const AGENT = 91;
    env.DB.sqlite.prepare("INSERT INTO people (id, email, name, staff) VALUES (?, ?, 'opspile agent', 0)")
      .run(AGENT, AGENT_EMAIL);
    const ev = (at, action, { by = 2, changed = null } = {}) => env.DB.sqlite.prepare(`INSERT INTO
        draft_events (thread, draft, version, action, person, by_agent, origin, origin_agent,
        changed, org, team, at) VALUES ('t', 'v1', 'v2', ?, ?, ?, ?, 1, ?, 'acme', 'helix', ?)`)
      .run(action, by, Number(by === AGENT), AGENT, changed, at);
    ev('2026-10-01T09:00:00.000Z', 'saved', { by: AGENT });
    // The week before (10-20 … 10-25): $2 of Opus a day; this one's (10-27 … 11-01): $4, as the
    // seeded 11-01. Workers' shared $1 a day, up and down. The day between counts for neither.
    const prev = ['20', '21', '22', '23', '24', '25'].map((d) => `2026-10-${d}`);
    const cur = ['27', '28', '29', '30', '31'].map((d) => `2026-10-${d}`);
    const workers = [0.5, 1.5, 0.5, 1.5, 0.5, 1.5, 1.5, 0.5, 1.5, 0.5, 1.5];
    [...prev, ...cur].forEach((day, i) => {
      for (const [org, messages, threads] of [['acme', 30, 3], ['globex', 10, 1]]) {
        usageRow(env.DB, {
          day, source: 'd1', service: 'volume', metric: 'messages', org, team: 'helix', quantity: messages,
        });
        usageRow(env.DB, {
          day, source: 'd1', service: 'volume', metric: 'threads', org, team: 'helix', quantity: threads,
        });
      }
      usageRow(env.DB, {
        day, service: 'bedrock', metric: 'input_tokens', detail: 'us.anthropic.claude-opus-5-5', org: 'acme', team: 'helix', quantity: i < 6 ? 5e5 : 1e6,
      });
      usageRow(env.DB, {
        day, service: 'workers', metric: 'requests', quantity: (workers[i] * 1e6) / 0.3,
      });
      usageRow(env.DB, {
        day, source: 'account', service: 'r2', metric: 'stored_bytes', detail: 'raw', quantity: 2e9,
      });
      // A draft sent and one discarded a day the week before, two sent a day this week.
      const at = `${day}T10:00:00.000Z`;
      ev(at, 'sent', { changed: 0 });
      ev(at, i < 6 ? 'discarded' : 'sent', { changed: 0.2 });
    });
    ev('2026-11-01T10:00:00.000Z', 'sent', { changed: 0 });
    ev('2026-11-01T10:00:00.000Z', 'sent', { changed: 0 });
    usageRow(env.DB, {
      day: '2026-10-26', service: 'bedrock', metric: 'input_tokens', detail: 'us.anthropic.claude-opus-5-5', org: 'acme', team: 'helix', quantity: 1e9,
    });
    let r = await cogsReport(env, url('from=2026-10-27&to=2026-11-02'), { now: NOW });
    assert.deepEqual(r.trends.window, {
      from: '2026-10-27', to: '2026-11-01', prevFrom: '2026-10-20', prevTo: '2026-10-25', days: 6, size: 1,
    });
    close(r.trends.flow.was, 3);
    close(r.trends.flow.now, 4 + 6.5 / 6);
    assert.equal(r.trends.flow.direction, 'up');
    close(r.trends.perMessage.was, 3 / 40);
    assert.equal(r.trends.perMessage.direction, 'up');
    assert.equal(r.trends.perThread.direction, 'up');
    // Stock: 2 GB a day in both (the seeded 11-01 too), so steady.
    close(r.trends.stock.was, 0.03);
    assert.equal(r.trends.stock.direction, 'steady');
    close(r.trends.allIn.was, 3 * 30.44 + 0.03);
    assert.equal(r.trends.allIn.direction, 'up');
    assert.deepEqual(r.trends.acceptance, {
      was: 0.5, now: 1, change: 1, direction: 'up',
    });
    assert.equal(r.trends.notSent.direction, 'down');
    assert.equal(r.trends.agentPosts, null, 'none in either');
    close(r.trends.perAcceptedDraft.was, 3);
    // Workers alone: a little more, well within their ups and downs.
    r = await cogsReport(env, url('from=2026-10-27&to=2026-11-02&service=workers'), { now: NOW });
    close(r.trends.flow.was, 1);
    assert.equal(r.trends.flow.direction, 'steady');
    // A customer: its share of the shared costs, by each window's messages.
    r = await cogsReport(env, url('from=2026-10-27&to=2026-11-02&org=globex'), { now: NOW });
    close(r.trends.flow.was, 0.25);
    assert.equal(r.trends.flow.direction, 'steady');
    close(r.trends.perMessage.was, 0.25 / 10);
    assert.equal(r.trends.acceptance, null, 'no drafts of its own');
    // Not before the earlier window: under three whole days, or before every source counted.
    r = await cogsReport(env, url('from=2026-11-01&to=2026-11-02'), { now: NOW });
    assert.equal(r.trends, null);
    env.DB.sqlite.exec("DELETE FROM cogs_usage WHERE day < '2026-10-20'");
    r = await cogsReport(env, url('from=2026-10-27&to=2026-11-02'), { now: NOW });
    assert.equal(r.trends.flow, undefined);
    assert.equal(r.trends.acceptance.direction, 'up');
  });

  it('shares a team\'s costs over its customers, and nobody\'s over everyone', () => {
    const rows = [
      {
        org: '', team: 'helix', quantity: 4, usd: 4,
      },
      {
        org: '', team: 'other', quantity: 1, usd: 1,
      },
    ];
    const out = allocate(rows, new Map([['acme|helix', 3], ['globex|helix', 1], ['x|edge', 10]]));
    assert.deepEqual(out.map((r) => [r.org, r.team, r.usd]), [['acme', 'helix', 3], ['globex', 'helix', 1], ['', 'other', 1]]);
  });

  it('is the admin team\'s', async () => {
    const env = seeded();
    const call = async (me, path) => {
      const u = new URL(`https://opspile.example${path}`);
      const res = await api(new Request(u), env, u, { viewer: asMe(me) });
      return { status: res.status, body: await res.json() };
    };
    const ok = await call(ADA, '/api/admin/cogs?from=2026-11-01&to=2026-11-02');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.totals.messages, 80);
    assert.equal((await call(BO, '/api/admin/cogs')).status, 403);
  });
});
