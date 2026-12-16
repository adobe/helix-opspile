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
  afterBuilt, buildTopicMap, centered, claimReconcile, coveredBy, CRON_RETRY_MS, keyOrder, KEEP,
  kmeans,
  latestTopicMap, MIN_RECONCILE_GAP, MIN_THREADS, NAMER_ALL,
  areaTopics, shares, parseNames, productKey, productsOf, sweepTopicMap, techIndex, topicCount,
  topicFacts, TRY_JOB,
} from '../src/topicmap.js';
import { claimTry } from '../src/crontries.js';
import { factWeights } from '../src/factweights.js';
import { threadVectorId } from '../src/vectors.js';
import { d1 } from './d1.js';
import {
  ASK_MS, askRebuild, consumeTopics, endStaleRebuilds, rebuildState, reconcileThenSplit,
  runRebuild, runSplit, TURN_GRACE_MS,
} from '../src/topicrebuild.js';
import { storedMap } from '../src/topicsplit.js';

// Made-up people, customers, channels and titles only.
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['admin', 'helix'],
};
const BO = {
  id: 2, email: 'bo@staff.example', name: 'Bo', staff: 1, teams: ['helix'],
};
const CY = {
  id: 3, email: 'cy@acme.example', name: 'Cy', staff: 0, teams: [],
};
const asMe = (p) => ({ ...p, teams: p.teams.map((slug) => ({ slug })) });
const NOW = new Date('2026-11-04T12:00:00Z');

// Three things the threads are about, each a direction of its own, and a little of the others.
const GROUPS = [
  { words: 'cache purge stale', org: 'acme', staff: 1 },
  { words: 'sidekick login sso', org: 'globex', staff: 2 },
  { words: 'checkout cart order', org: 'acme', staff: 1 },
];
const near = (g, i) => Array.from({ length: 12 }, (_, d) => (d % 3 === g ? 1 : 0)
  + ((i * 7 + d * 3) % 5) / 25);

/** D1 with ten threads of each group, and the ones a map leaves out; CONTENT; Workers AI. */
async function setup({ perGroup = 10 } = {}) {
  const DB = d1({
    people: [ADA, BO, CY],
    teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix ops' }],
  });
  DB.sqlite.exec(`INSERT INTO orgs (slug, name, type, updated_at) VALUES
    ('acme', 'ACME', 'customer', '2026-10-01T00:00:00Z'), ('globex', 'Globex', 'partner', '2026-10-01T00:00:00Z')`);
  const vectors = new Map();
  const thread = async (key, {
    org = 'acme', kind = 'channel', messages = 4, embedded = 'h', label = null, topics = null, title = 'A thread',
    vector = null,
  } = {}) => {
    DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        title, path, root_at, last_at, any_at, messages, embedded, updated_at)
      VALUES (?, 'slack', 'E1', 'C1', ?, ?, 'helix', ?, ?, 'p/', '2026-10-20T00:00:00Z',
        '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z', ?, ?, '2026-10-21T00:00:00Z')`)
      .run(key, key, org, kind, title, messages, embedded);
    if (label || topics) {
      DB.sqlite.prepare(`INSERT INTO labels (thread, kind, labeled_through, model, labeled_at, topics)
        VALUES (?, ?, '2026-10-21T00:00:00Z', 'clef', '2026-10-21T00:00:00Z', ?)`).run(key, label, topics);
    }
    if (vector) {
      vectors.set(await threadVectorId(key), vector);
    }
  };
  const post = (key, id, person, staff) => DB.sqlite.prepare(`INSERT INTO messages (source, tenant,
      channel_id, id, thread, at, person, staff, counted) VALUES ('slack', 'E1', 'C1', ?, ?,
      '2026-10-20T00:00:00Z', ?, ?, 1)`).run(`${key}-${id}`, key, person, staff);
  for (const [g, group] of GROUPS.entries()) {
    for (let i = 0; i < perGroup; i += 1) {
      const key = `slack:E1:C1:${g}.${i}`;
      // eslint-disable-next-line no-await-in-loop
      await thread(key, {
        org: group.org,
        title: `${group.words} ${i}`,
        vector: near(g, i),
        // Each group in an area of its own, the checkout threads in none.
        topics: [JSON.stringify({ cdn: 0.93 }), JSON.stringify({ auth: 0.9 }), null][g],
        label: 'question',
      });
      if (g === 0) {
        // The cache threads: Clef says half are about Akamai, the other half show Fastly but are
        // not about it; GitHub, on a label that was never asked "about", counts as it shows.
        DB.sqlite.prepare("UPDATE labels SET about = '{}' WHERE thread = ?").run(key);
        DB.sqlite.prepare('INSERT INTO thread_tech (thread, tech, p, about) VALUES (?, ?, 0.9, ?)')
          .run(key, i % 2 ? 'akamai' : 'fastly', i % 2 ? 0.9 : null);
        if (i === 2) {
          DB.sqlite.prepare('UPDATE labels SET about = NULL WHERE thread = ?').run(key);
          DB.sqlite.prepare("INSERT INTO thread_tech (thread, tech, p) VALUES (?, 'github', 1)").run(key);
        }
      }
      post(key, 'a', group.staff, 1);
      post(key, 'b', group.staff, 1);
      post(key, 'c', CY.id, 0);
    }
  }
  // A customer's own person, who is no person of D1 (as none of them is in production): by
  // their account, named as it is; and a bot, who is nobody.
  DB.sqlite.exec(`INSERT INTO identities (source, tenant, user_id, kind, name, fetched_at)
    VALUES ('slack', 'E1', 'U9', 'person', 'Dee', '2026-10-01T00:00:00Z')`);
  for (const [author, kind] of [['slack:E1:U9', 'person'], ['slack:E1:B1', 'bot']]) {
    DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff,
        counted, author_key, author_kind) VALUES ('slack', 'E1', 'C1', ?, 'slack:E1:C1:0.1',
        '2026-10-20T00:00:00Z', 0, 1, ?, ?)`).run(`x-${author}`, author, kind);
  }
  // Left out: too short, a meeting, an alert, not vectorized, and one CONTENT does not have.
  await thread('slack:E1:C1:short', { messages: 2, vector: near(0, 1) });
  await thread('slack:E1:C1:meet', { label: 'meeting', vector: near(1, 1) });
  await thread('slack:E1:C1:alert', { kind: 'alert', vector: near(2, 1) });
  await thread('slack:E1:C1:novec', { embedded: null });
  await thread('slack:E1:C1:gone', {});
  const calls = { get: 0, ai: [], all: [] };
  return {
    DB,
    calls,
    CONTENT: {
      async getByIds(ids) {
        calls.get += 1;
        assert.ok(ids.length <= 20);
        return ids.filter((id) => vectors.has(id)).map((id) => ({ id, values: vectors.get(id) }));
      },
    },
    AI: {
      async run(model, { messages }) {
        assert.match(model, /llama/);
        const user = messages[1].content;
        if (messages[0].content === NAMER_ALL) {
          // Every topic at once: as the test says, else an answer that is no JSON.
          calls.all.push(user);
          return { response: calls.allAnswer ? calls.allAnswer(user) : 'Sorry, I cannot.' };
        }
        calls.ai.push(user);
        if (user.includes('sidekick')) {
          return { response: '1. "Sidekick sign-in"\nAuthors cannot sign in after an SSO change.' };
        }
        // The same name twice, and one with nothing to say: the map tells them apart.
        return { response: user.includes('cache') || user.includes('checkout') ? 'Storefront\nThe site.' : '' };
      },
    },
  };
}

describe('topic map: the posters of a thread', () => {
  it('lists them as an object of them lists its keys: ids rising, then the accounts', () => {
    const staff = new Map([['12', 1], ['3', 2]]);
    const others = new Map([['a:slack:E1:U9', 1], ['7', 1], ['3', 1]]);
    assert.deepEqual(keyOrder(staff, others), Object.keys({
      ...Object.fromEntries(staff), ...Object.fromEntries(others),
    }));
    assert.deepEqual(keyOrder(undefined, undefined), []);
  });
});

describe('topic map: clustering', () => {
  it('finds groups by cosine, the same ones from the same seed, and centres the vectors first', () => {
    const X = centered(GROUPS.flatMap((_, g) => Array.from({ length: 8 }, (__, i) => near(g, i))));
    X.forEach((v) => assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-6));
    const a = kmeans(X, 3, { seed: 7 });
    const b = kmeans(X, 3, { seed: 7 });
    assert.deepEqual(a.labels, b.labels);
    for (let g = 0; g < 3; g += 1) {
      assert.equal(new Set(a.labels.slice(g * 8, g * 8 + 8)).size, 1, `group ${g} is one cluster`);
    }
    assert.equal(new Set(a.labels).size, 3);
    assert.ok(a.sims.every((s) => s > 0.5));
  });

  it('makes about one topic per twelve threads, at most thirty', () => {
    assert.equal(topicCount(10), 2);
    assert.equal(topicCount(30), 3);
    assert.equal(topicCount(377), 30);
    assert.equal(topicCount(2000), 30);
  });
});

describe('topic map: products and the tech stack', () => {
  const TECH = [
    { tech: 'akamai', name: 'Akamai', description: 'Akamai as CDN' },
    {
      tech: 'consent', name: 'Consent manager', description: 'a consent manager such as OneTrust or Cookiebot', product: 'Consent',
    },
    { tech: 'analytics', name: 'Analytics', description: 'Adobe Analytics, Web SDK or Experience Platform data collection' },
    { tech: 'aso', name: 'Sites Optimizer', description: 'AEM Sites Optimizer' },
  ];
  const index = techIndex(TECH);

  it('finds the entry that names a product: its name, a name in its description, or a part', () => {
    assert.equal(productKey('AEM Sites Optimizer'), 'sites optimizer');
    assert.equal(productKey('Adobe  Web-SDK'), 'web sdk');
    assert.equal(coveredBy('Akamai', index), 'akamai');
    assert.equal(coveredBy('Akamai Property Manager', index), 'akamai');
    // Inside another name only where it is written as one; a word alone is no name.
    assert.equal(coveredBy('akamai property manager', index), null);
    assert.equal(coveredBy('manager', index), null);
    // An alias (migration 0057), with AEM kept where it is generic without it.
    assert.equal(coveredBy('EdgeWorkers', techIndex([{
      tech: 'akamai', name: 'Akamai', description: 'Akamai as CDN', aliases: 'EdgeWorkers, AEM Author',
    }])), 'akamai');
    assert.equal(coveredBy('AEM Author', techIndex([{
      tech: 'aemcs', name: 'AEM CS', description: 'x', aliases: 'AEM Author',
    }])), 'aemcs');
    assert.equal(coveredBy('DA author', techIndex([{
      tech: 'aemcs', name: 'AEM CS', description: 'x', aliases: 'AEM Author',
    }])), null);
    assert.equal(coveredBy('OneTrust', index), 'consent');
    assert.equal(coveredBy('Web SDK', index), 'analytics');
    assert.equal(coveredBy('AEM Sites Optimizer', index), 'aso');
    assert.equal(coveredBy('Google Tag Manager', index), null);
    assert.equal(coveredBy('', index), null);
  });

  it('names a covered product as its entry, a gap as most threads write it, and drops generic words', () => {
    const { of, products } = productsOf([
      { thread: 'a', value: 'OneTrust' }, { thread: 'a', value: 'Cookiebot' },
      { thread: 'a', value: 'Tealium' }, { thread: 'b', value: 'tealium' }, { thread: 'c', value: 'Tealium' },
      { thread: 'b', value: 'API' }, { thread: 'b', value: 'Slack' },
    ], TECH);
    assert.deepEqual(products, {
      'tech:consent': { name: 'Consent manager', tech: 'consent', product: 'Consent' },
      'new:tealium': { name: 'Tealium', tech: null, product: null },
    });
    assert.deepEqual(of.get('a'), ['tech:consent', 'new:tealium']);
    // A stored "Adobe Analytics" is the analytics entry's; "analytics" alone is a word.
    const adobe = productsOf(
      [{ thread: 'd', value: 'Adobe Analytics' }, { thread: 'd', value: 'analytics' }],
      [{ tech: 'analytics', name: 'Analytics', description: 'Adobe Analytics' }],
    );
    assert.deepEqual(adobe.of.get('d'), ['tech:analytics']);
    assert.deepEqual(of.get('b'), ['new:tealium']);
  });
});

describe('the tech stack after the product census (migration 0056)', () => {
  it('names what the threads were about, and keeps descriptions someone changed', async () => {
    const DB = d1();
    const rows = DB.sqlite.prepare("SELECT tech, name, description, product, changed_by FROM tech_stack WHERE team = 'admin'").all();
    const index = techIndex(rows);
    for (const [name, tech] of [['Admin Console', 'adobeims'], ['Edge Functions', 'edgefunctions'],
      ['Google Tag Manager', 'tagmanager'], ['Tealium', 'tagmanager'], ['Adobe Analytics', 'analytics'],
      ['Customer Journey Analytics', 'analytics'], ['Preflight', 'aso'], ['Bazaarvoice', 'reviews'],
      ['Content Fragments', 'aemcontent'], ['Workfront', 'workfront'], ['Dynamic Media', 'dm'],
      ['Claude', 'aiagents'], ['OpTel', 'rum'], ['CX Coworker', 'coworker'],
      ['Brand Concierge', 'brandconcierge'], ['Journey Optimizer', 'ajo'], ['Salesforce', 'crm']]) {
      assert.equal(coveredBy(name, index), tech, name);
    }
    assert.equal(rows.length, 59);
    // Every entry is part of a product: an Adobe product by the name on its list, or a category.
    assert.deepEqual(rows.filter((r) => !r.product).map((r) => r.tech), []);
    const of = Object.fromEntries(rows.map((r) => [r.tech, r.product]));
    assert.deepEqual(
      ['eds', 'da', 'ue', 'xw', 'aemcs', 'msm', 'edgefunctions'].map((t) => of[t]),
      Array(7).fill('Experience Manager Sites'),
    );
    assert.deepEqual(
      [of.dm, of.assets, of.coworker, of.brandconcierge, of.llmo, of.akamai],
      ['Experience Manager Assets', 'Experience Manager Assets', 'CX Enterprise Coworker',
        'Brand Concierge', 'Brand Visibility', 'CDN'],
    );
    assert.equal(rows.find((r) => r.tech === 'llmo').name, 'Brand Visibility');
    // Run on a tech stack as migration 0043 left it, but for one description changed on the
    // Agents page: that one stays, the others change.
    const before = d1();
    before.sqlite.exec(`UPDATE tech_stack SET description = 'our own words' WHERE tech = 'rum';
      UPDATE tech_stack SET description = 'Adobe Analytics, Web SDK or Experience Platform data collection',
        name = 'Analytics' WHERE tech = 'analytics';`);
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../migrations/0056_tech_census.sql', import.meta.url), 'utf8')
      .replace(/^ALTER TABLE.*$/m, '');
    before.sqlite.exec(sql);
    const get = (tech) => before.sqlite.prepare('SELECT name, description FROM tech_stack WHERE tech = ?').get(tech);
    assert.equal(get('rum').description, 'our own words');
    assert.match(get('analytics').description, /Customer Journey Analytics/);
    assert.equal(before.sqlite.prepare("SELECT COUNT(*) AS n FROM tech_stack WHERE team = 'admin'").get().n, 59);
  });
});

describe('the AEM Sidekick and Document Authoring (migration 0061)', () => {
  it('tells them apart, both features of Experience Manager Sites', async () => {
    const DB = d1();
    const rows = DB.sqlite.prepare("SELECT tech, name, description, aliases, product FROM tech_stack WHERE team = 'admin'").all();
    const index = techIndex(rows);
    for (const [name, tech] of [['Sidekick', 'sidekick'], ['AEM Sidekick', 'sidekick'],
      ['Sidekick Library', 'sidekick'], ['Dark Alley', 'da'], ['DA', 'da'], ['da.live', 'da'],
      ['Document Authoring', 'da'], ['Adobe Document Authoring', 'da'], ['Block Library', 'eds'],
      ['aem.live', 'eds'], ['Edge Delivery site', null]]) {
      assert.equal(coveredBy(name, index), tech, name);
    }
    const of = Object.fromEntries(rows.map((r) => [r.tech, r]));
    assert.equal(of.sidekick.product, 'Experience Manager Sites');
    assert.equal(of.sidekick.name, 'AEM Sidekick');
    assert.doesNotMatch(of.eds.aliases, /Sidekick/);
    assert.match(of.da.description, /Dark Alley/);
    // An alias or description changed on the Agents page stays.
    const before = d1();
    before.sqlite.exec(`DELETE FROM tech_stack WHERE tech = 'sidekick';
      UPDATE tech_stack SET aliases = 'our own' WHERE tech = 'eds';
      UPDATE tech_stack SET description = 'our own words' WHERE tech = 'da';`);
    const { readFileSync } = await import('node:fs');
    before.sqlite.exec(readFileSync(new URL('../migrations/0061_sidekick.sql', import.meta.url), 'utf8'));
    const get = (tech) => before.sqlite.prepare('SELECT aliases, description FROM tech_stack WHERE tech = ?').get(tech);
    assert.equal(get('eds').aliases, 'our own');
    assert.equal(get('da').description, 'our own words');
    assert.match(get('da').aliases, /Dark Alley/);
    assert.equal(get('sidekick').aliases.split(', ')[0], 'Sidekick');
  });
});

describe('topic map: building', () => {
  it('clusters the threads worth it, names the topics, and keeps who posted and for whom', async () => {
    const env = await setup();
    const built = await buildTopicMap(env, { now: NOW, by: 'Ada' });
    assert.equal(built.threads, 30);
    assert.equal(built.k, 3);
    const { map } = built;
    assert.deepEqual(map.topics.map((t) => t.size), [10, 10, 10]);
    // Found within their areas, the threads in none last.
    assert.deepEqual(map.topics.map((t) => t.area), ['cdn', 'auth', null]);
    assert.equal(map.version, 2);
    // Each topic is one group's threads, the most typical first.
    for (const topic of map.topics) {
      const own = map.threads.filter((t) => t.topic === topic.id);
      assert.equal(new Set(own.map((t) => t.title.split(' ')[0])).size, 1);
      assert.ok(own.every((t, i) => i === 0 || own[i - 1].sim >= t.sim));
    }
    const labels = map.topics.map((t) => t.label).sort();
    assert.deepEqual(labels, ['Sidekick sign-in', 'Storefront', 'Storefront (2)'].sort());
    const signIn = map.topics.find((t) => t.label === 'Sidekick sign-in');
    assert.equal(signIn.theme, 'Authors cannot sign in after an SSO change.');
    // The namer read the titles of the topic's threads.
    assert.ok(env.calls.ai.every((u) => u.startsWith('Threads, the most typical first:\n- ')));
    // Not the short, the meeting, the alert, the unvectorized, nor the one CONTENT lacks.
    assert.ok(!map.threads.some((t) => /short|meet|alert|novec|gone/.test(t.key)));
    // Everyone who posted: Adobe's people by the team they are on, the others by their customer.
    assert.deepEqual(map.people, {
      1: 'Ada', 2: 'Bo', 3: 'Cy', 'a:slack:E1:U9': 'Dee',
    });
    const one = map.threads.find((t) => t.key === 'slack:E1:C1:0.1');
    assert.deepEqual(one.staff, { 1: 2 });
    assert.deepEqual(one.customers, { 3: 1, 'a:slack:E1:U9': 1 });
    assert.deepEqual(map.peopleOf, {
      1: { staff: true, team: 'helix' },
      2: { staff: true, team: 'helix' },
      3: { staff: false, org: 'acme' },
      'a:slack:E1:U9': { staff: false, org: 'acme' },
    });
    // Each topic's place on the page (src/topicspace.js): the farthest 1 from the middle.
    assert.ok(map.topics.every((t) => t.at.length === 3));
    const far = Math.max(...map.topics.map((t) => Math.hypot(...t.at)));
    assert.equal(Math.round(far * 100) / 100, 1);
    assert.deepEqual(one.tags, ['cdn']);
    assert.deepEqual(map.threads.find((t) => t.key === 'slack:E1:C1:2.2').tags, []);
    assert.deepEqual(map.orgs, {
      acme: { name: 'ACME', type: 'customer' }, globex: { name: 'Globex', type: 'partner' },
    });
    assert.equal(map.tags.cdn, 'Caching and delivery');
    // The products: what Clef says a thread is about, or shows where it was not asked that.
    assert.deepEqual(map.products, {
      'tech:akamai': { name: 'Akamai', tech: 'akamai', product: 'CDN' },
      'tech:fastly': { name: 'Fastly', tech: 'fastly', product: 'CDN' },
      'tech:github': { name: 'GitHub', tech: 'github', product: 'Code hosting' },
    });
    assert.deepEqual(one.products, ['tech:akamai']);
    assert.deepEqual(map.threads.find((t) => t.key === 'slack:E1:C1:0.2').products.sort(), ['tech:fastly', 'tech:github']);
    assert.deepEqual(map.threads.find((t) => t.key === 'slack:E1:C1:0.4').products, []);
    assert.deepEqual(map.threads.find((t) => t.key === 'slack:E1:C1:1.2').products, []);
    assert.equal(map.built_by, 'Ada');

    const latest = await latestTopicMap(env);
    assert.equal(latest.id, built.id);
    assert.deepEqual(latest.map, map);
  });

  it('counts a customer\'s accounts of one mail address as one of them', async () => {
    const env = await setup();
    env.DB.sqlite.exec(`UPDATE identities SET email = 'Dee@acme.example' WHERE user_id = 'U9';
      INSERT INTO identities (source, tenant, user_id, kind, name, fetched_at, email)
        VALUES ('slack', 'E1', 'W9', 'person', 'Dee D', '2026-10-01T00:00:00Z', 'dee@acme.example');
      INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff, counted, author_key,
        author_kind) VALUES
        ('slack', 'E1', 'C1', 'w9a', 'slack:E1:C1:0.1', '2026-10-21T00:00:00Z', 0, 1, 'slack:E1:W9', 'person'),
        ('slack', 'E1', 'C1', 'w9b', 'slack:E1:C1:0.2', '2026-10-21T00:00:00Z', 0, 1, 'slack:E1:W9', 'person')`);
    const { map } = await buildTopicMap(env, { now: NOW, by: 'Ada' });
    assert.deepEqual(map.people, {
      1: 'Ada', 2: 'Bo', 3: 'Cy', 'a:slack:E1:U9': 'Dee',
    });
    assert.deepEqual(map.threads.find((t) => t.key === 'slack:E1:C1:0.1').customers, {
      3: 1, 'a:slack:E1:U9': 2,
    });
    assert.deepEqual(map.threads.find((t) => t.key === 'slack:E1:C1:0.2').customers, {
      3: 1, 'a:slack:E1:U9': 1,
    });
  });

  it('finds an area\'s topics, and dissolves one that is one customer\'s, team\'s or product\'s', () => {
    // Two directions in one area: one shared by three customers, the other one customer's.
    const X = [];
    const orgs = [];
    for (let i = 0; i < 24; i += 1) {
      X.push(Float32Array.from(near(i < 12 ? 0 : 1, i)));
      orgs.push(i < 12 ? ['acme', 'globex', 'initech'][i % 3] : 'hooli');
    }
    const unit = (v) => {
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    };
    const idx = X.map((_, i) => i);
    const vectors = X.map(unit);
    const kept = areaTopics(vectors, idx, { customer: orgs.map((o) => [o]) });
    // The one customer's topic went: its threads are in the one left.
    assert.equal(kept.length, 1);
    assert.equal(kept[0].members.length, 24);
    // Without the customers, both directions stay.
    assert.equal(areaTopics(vectors, idx, {}).length, 2);
    // Everywhere is no concentration: a team on every thread splits nothing.
    assert.equal(areaTopics(vectors, idx, { team: idx.map(() => ['helix']) }).length, 2);
    // An area that could not split says what it is concentrated on, if anything.
    assert.equal(kept[0].concentrated, null);
    // Against all the map's threads: a customer on a quarter of them, all of an area's, is; the
    // team on 70% of them, on all of an area's, is not (it is everywhere).
    const twelve = idx.slice(0, 12);
    const overall = shares({ customer: idx.map((i) => [i < 6 ? 'acme' : 'other']) }, idx);
    const one = areaTopics(vectors, twelve, { customer: idx.map(() => ['acme']) }, { overall });
    assert.deepEqual([one.length, one[0].concentrated], [1, 'customer:acme']);
    const team = idx.map(() => ['helix']);
    const everywhere = shares({ team: idx.map((i) => [i < 17 ? 'helix' : 'cdn']) }, idx);
    const [helix] = areaTopics(vectors, twelve, { team }, { overall: everywhere });
    assert.equal(helix.concentrated, null);
    // At most `max` topics.
    assert.equal(areaTopics(vectors, idx, {}, { max: 1 }).length, 1);
    // A thread with no customer is nobody's: no `customer:null`.
    const none = areaTopics(vectors, idx, { customer: idx.map((i) => (i < 12 ? [] : ['hooli'])) });
    assert.ok(none.every((t) => t.concentrated !== 'customer:null'));
  });

  it('names every topic in one call, from titles, concerns and products, and fixes what it misses', async () => {
    const env = await setup();
    // A good name, a vague one, and none for the third.
    env.calls.allAnswer = (user) => {
      const ids = [...user.matchAll(/^Topic (\d+)/gm)].map((m) => Number(m[1]));
      const of = (word) => ids.find((id) => new RegExp(`Topic ${id} [^]*?- ${word}`).test(user));
      return `Here: [{"id": ${of('cache')}, "name": "cache purge and stale pages", "theme": "Purges that do not take."},
        {"id": ${of('checkout')}, "name": "Implementation issues", "theme": "x"}]`;
    };
    const { map } = await buildTopicMap(env, { now: NOW });
    assert.equal(env.calls.all.length, 1);
    const [user] = env.calls.all;
    assert.match(user, /^Topic 0 \(10 titles shown\):\n- /);
    assert.match(user, /Concerns: Caching and delivery \(10\)/);
    assert.match(user, /Products: (?=.*Akamai \(CDN\) \(5\))(?=.*Fastly \(CDN\) \(1\))/);
    const topicOf = (word) => map.threads.find((t) => t.title.startsWith(word)).topic;
    const label = (word) => map.topics[topicOf(word)].label;
    // Its name, in sentence case; the vague one and the missing one named on their own.
    assert.equal(label('cache'), 'Cache purge and stale pages');
    assert.equal(label('sidekick'), 'Sidekick sign-in');
    assert.equal(label('checkout'), 'Storefront');
    assert.equal(env.calls.ai.length, 2);
    assert.equal(map.namer, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  });

  it('names and describes a topic with the docs and links its threads share', async () => {
    const env = await setup();
    const q = (sql, ...args) => env.DB.sqlite.prepare(sql).run(...args);
    const fact = (thread, field, value, source = 'rule') => q(`INSERT INTO facts (thread, source,
      field, value) VALUES (?, ?, ?, ?)`, thread, source, field, value);
    // Two of the cache threads are Globex's: the BYO CDN doc is two customers', as the rule and
    // as a link; a page of Acme's own is in its checkout threads only; a status in every thread.
    q("UPDATE threads SET org = 'globex' WHERE thread IN ('slack:E1:C1:0.0', 'slack:E1:C1:0.1')");
    for (let i = 0; i < 6; i += 1) {
      fact(`slack:E1:C1:0.${i}`, i % 2 ? 'doc' : 'url', i % 2 ? 'docs/byo-cdn-akamai-setup'
        : 'https://www.aem.live/docs/byo-cdn-akamai-setup#push');
      fact(`slack:E1:C1:2.${i}`, 'url', 'https://shop.acme.example/cart');
    }
    for (let g = 0; g < 3; g += 1) {
      for (let i = 0; i < 10; i += 1) {
        fact(`slack:E1:C1:${g}.${i}`, 'http_status', '404');
        fact(`slack:E1:C1:${g}.${i}`, 'site', `fake-org/site-${g}-${i}`);
      }
    }
    fact('slack:E1:C1:0.2', 'problem', 'The CDN keeps old pages', 'clairic');
    env.calls.allAnswer = () => '[]';
    const { map } = await buildTopicMap(env, { now: NOW });
    const cache = map.topics[map.threads.find((t) => t.title.startsWith('cache')).topic];
    assert.deepEqual(cache.facts, [{
      key: 'doc:docs/byo-cdn-akamai-setup',
      field: 'doc',
      label: 'docs/byo-cdn-akamai-setup',
      href: 'https://www.aem.live/docs/byo-cdn-akamai-setup',
      threads: 6,
      orgs: 2,
    }]);
    assert.ok(map.topics.filter((t) => t !== cache).every((t) => t.facts.length === 0));
    // The namer reads them, the topics without any too.
    assert.match(env.calls.all[0], /Docs and links: docs\/byo-cdn-akamai-setup \(6\)/);
    assert.match(env.calls.all[0], /Docs and links: none/);
  });

  it('picks a topic\'s facts by tf-idf, of two customers, more often in it than in all', () => {
    const rows = [];
    const members = [];
    for (let i = 0; i < 40; i += 1) {
      const org = `org${i % 4}`;
      const thread = `t${i}`;
      if (i < 10) {
        members.push({ thread, org });
      }
      // In the topic: a doc in 5 of its 10; a PR in 2 (two customers); a site of one customer in
      // 4. Everywhere: a config file in every other thread.
      if (i < 5) {
        rows.push({
          thread, org, field: 'doc', value: 'docs/limits',
        });
      }
      if (i === 0 || i === 1) {
        rows.push({
          thread, org, field: 'url', value: 'https://github.com/fake-org/x/pull/1',
        });
      }
      if (i < 10 && i % 4 === 0) {
        rows.push({
          thread, org, field: 'site', value: 'fake-org/own',
        });
      }
      if (i % 2) {
        rows.push({
          thread, org, field: 'config_file', value: 'cdn.yaml',
        });
      }
      rows.push({
        thread, org, field: 'doc', value: `docs/page-${i}`,
      });
    }
    const weighed = factWeights(rows, { threads: 40 });
    const got = topicFacts(members, weighed, 40);
    assert.deepEqual(got.map((f) => f.key), ['doc:docs/limits', 'url:github.com/fake-org/x/pull/1']);
    assert.equal(got[0].threads, 5);
    assert.equal(got[0].orgs, 4);
    assert.equal(topicFacts(members, weighed, 40, { max: 1 }).length, 1);
  });

  it('names with the agents\' model on Bedrock where agents are configured', async () => {
    const env = await setup();
    Object.assign(env, {
      AI_GATEWAY_ACCOUNT: 'acct', AGENT_GATEWAY: 'gw', AGENT_MODEL: 'us.anthropic.claude-test', BEDROCK_API_KEY: 'k',
    });
    const real = globalThis.fetch;
    const asked = [];
    const metered = [];
    env.meter = { add: (...a) => metered.push(a) };
    globalThis.fetch = async (url, init) => {
      asked.push({
        url: String(url), body: JSON.parse(init.body), auth: init.headers.authorization,
      });
      const ids = [...JSON.parse(init.body).messages[0].content.matchAll(/^Topic (\d+)/gm)].map((m) => m[1]);
      return Response.json({
        usage: { input_tokens: 900, output_tokens: 120 },
        content: [{ type: 'text', text: JSON.stringify(ids.map((id) => ({ id: Number(id), name: `Distinct topic ${id}`, theme: 't' }))) }],
      });
    };
    try {
      const { map } = await buildTopicMap(env, { now: NOW });
      assert.equal(asked.length, 1);
      assert.match(asked[0].url, /^https:\/\/gateway\.ai\.cloudflare\.com\/v1\/acct\/gw\/aws-bedrock\/bedrock-runtime\/[a-z0-9-]+\/anthropic\/v1\/messages$/);
      assert.equal(asked[0].body.model, 'us.anthropic.claude-test');
      assert.equal(asked[0].auth, 'Bearer k');
      assert.deepEqual(map.topics.map((t) => t.label).sort(), ['Distinct topic 0', 'Distinct topic 1', 'Distinct topic 2']);
      assert.equal(map.namer, 'us.anthropic.claude-test');
      assert.deepEqual(metered, [['bedrock', 'input_tokens', 'us.anthropic.claude-test', 900],
        ['bedrock', 'output_tokens', 'us.anthropic.claude-test', 120]]);
      assert.equal(env.calls.all.length + env.calls.ai.length, 0);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('reads the names: JSON in the answer, each once, not vague or too long', () => {
    const names = parseNames('ok [{"id":0,"name":"CDN purge"},{"id":0,"name":"Again"},{"id":1,"name":"cdn purge"},'
      + '{"id":2,"name":"Content delivery issues"},{"id":3,"name":"x"},{"id":9,"name":"Out of range"}] done', 4);
    assert.deepEqual(names.map((n) => n && n.label), ['CDN purge', null, null, null]);
    assert.deepEqual(parseNames('no json', 2), [null, null]);
  });

  it('drops a name the model garbled, and a mangled theme', () => {
    const names = parseNames(JSON.stringify([
      { id: 0, name: 'Kauf Rear Kauf stash Kauf', theme: 'Customers need purges to work.' },
      { id: 1, name: 'CDN purge\uFF5C', theme: 'Customers need purges to work.' },
      { id: 2, name: 'CDN purge and stale cache', theme: 'Customers need partic\uFFFDadier.' },
    ]), 3);
    assert.deepEqual(names, [null, null, { label: 'CDN purge and stale cache', theme: '' }]);
  });

  it('needs enough threads, and the index and Workers AI', async () => {
    const env = await setup({ perGroup: 5 });
    assert.match((await buildTopicMap(env)).error, new RegExp(`15 threads.*needs ${MIN_THREADS}`));
    assert.match((await buildTopicMap({ DB: env.DB })).error, /CONTENT index/);
    assert.equal(await latestTopicMap(env), null);
  });

  it('keeps the newest few', async () => {
    const env = await setup();
    for (let i = 0; i < KEEP + 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await buildTopicMap(env, { now: new Date(NOW.getTime() + i * 1000) });
    }
    const rows = env.DB.sqlite.prepare('SELECT built_at FROM topic_maps ORDER BY built_at').all();
    assert.equal(rows.length, KEEP);
    const newest = new Date(NOW.getTime() + (KEEP + 1) * 1000).toISOString();
    assert.equal(rows[KEEP - 1].built_at, newest);
  });

  it('is built by the cron once the newest reconciled map is a week old', async () => {
    const env = await setup();
    const after = async (e, built) => ({ map: built.id });
    assert.deepEqual(await sweepTopicMap({ DB: env.DB }, NOW), { skipped: 'no CONTENT index' });
    const first = await sweepTopicMap(env, NOW, { after });
    assert.equal(first.threads, 30);
    assert.deepEqual(first.topics, { map: first.built });
    const later = (days) => new Date(NOW.getTime() + days * 86400000);
    assert.deepEqual(await sweepTopicMap(env, later(6), { after }), { fresh: NOW.toISOString() });
    // A map that only shows, built since (a Rebuild inside the gap), holds the week off no more.
    await buildTopicMap(env, { now: later(6.5), by: 'Ada' });
    const due = await sweepTopicMap(env, later(7), { after });
    assert.equal(due.k, 3);
    assert.deepEqual(due.topics, { map: due.built });
  });

  it('builds again a few hours after a reconcile that failed, not every run', async () => {
    const env = await setup();
    const after = async () => ({ error: 'D1 overloaded' });
    const at = (ms) => new Date(NOW.getTime() + ms);
    const first = await sweepTopicMap(env, NOW, { after });
    assert.deepEqual(first.topics, { error: 'D1 overloaded' });
    const waiting = { waiting: NOW.toISOString() };
    assert.deepEqual(await sweepTopicMap(env, at(20 * 60000), { after }), waiting);
    assert.deepEqual(await sweepTopicMap(env, at(CRON_RETRY_MS - 1), { after }), waiting);
    // A Rebuild's map that only shows, built meanwhile, is none of the cron's: it counts not.
    await buildTopicMap(env, { now: at(60000), by: 'Ada' });
    const ok = async (e, b) => ({ map: b.id });
    const again = await sweepTopicMap(env, at(CRON_RETRY_MS), { after: ok });
    assert.deepEqual(again.topics, { map: again.built });
    const cron = env.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM topic_maps WHERE built_by = 'cron'");
    assert.equal(cron.get().n, 2);
  });

  it('waits CRON_RETRY_MS after a build that failed, and a failed try makes nothing fresh', async () => {
    const env = await setup();
    const at = (ms) => new Date(NOW.getTime() + ms);
    const after = async (e, b) => ({ map: b.id });
    // D1 overloaded half way through the reads: no map, and the try is taken.
    const { getByIds } = env.CONTENT;
    env.CONTENT.getByIds = async () => {
      throw new Error('D1 DB is overloaded');
    };
    await assert.rejects(sweepTopicMap(env, NOW, { after }), /overloaded/);
    env.CONTENT.getByIds = getByIds;
    assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM topic_maps').get().n, 0);
    assert.equal(await latestTopicMap(env), null);
    const waiting = { waiting: NOW.toISOString() };
    assert.deepEqual(await sweepTopicMap(env, at(20 * 60000), { after }), waiting);
    assert.deepEqual(await sweepTopicMap(env, at(CRON_RETRY_MS - 1), { after }), waiting);
    assert.equal(env.calls.get, 0);
    // A Rebuild neither waits for the cron's try nor takes it.
    const rebuild = await buildTopicMap(env, { now: at(60000), by: 'Ada' });
    assert.ok(rebuild.id);
    assert.deepEqual(await sweepTopicMap(env, at(CRON_RETRY_MS - 1), { after }), waiting);
    // A build that answers an error waits as long.
    const few = { ...env, CONTENT: { getByIds: async () => [] } };
    assert.match((await sweepTopicMap(few, at(CRON_RETRY_MS), { after })).error, /needs 24/);
    assert.deepEqual(
      await sweepTopicMap(env, at(2 * CRON_RETRY_MS - 1), { after }),
      { waiting: at(CRON_RETRY_MS).toISOString() },
    );
    const built = await sweepTopicMap(env, at(2 * CRON_RETRY_MS), { after });
    assert.deepEqual(built.topics, { map: built.built });
  });

  it('takes the try in one statement: two runs at once build one map', async () => {
    const env = await setup();
    const after = async (e, b) => ({ map: b.id });
    const [a, b] = await Promise.all([sweepTopicMap(env, NOW, { after }),
      sweepTopicMap(env, NOW, { after })]);
    assert.deepEqual([a, b].filter((r) => r.built).length, 1);
    assert.deepEqual([a, b].find((r) => !r.built), { waiting: 'another run' });
    assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM topic_maps').get().n, 1);
    // The claim itself: once a CRON_RETRY_MS, never twice in one.
    const later = new Date(NOW.getTime() + CRON_RETRY_MS);
    assert.equal(await claimTry(env, TRY_JOB, new Date(later.getTime() - 1), CRON_RETRY_MS), false);
    assert.equal(await claimTry(env, TRY_JOB, later, CRON_RETRY_MS), true);
    assert.equal(await claimTry(env, TRY_JOB, later, CRON_RETRY_MS), false);
    assert.equal(await claimTry(env, 'other', later, CRON_RETRY_MS), true);
  });

  it('reconciles one map a MIN_RECONCILE_GAP, and a failed reconcile gives its turn back', async () => {
    const env = await setup();
    const a = await buildTopicMap(env, { now: NOW });
    const b = await buildTopicMap(env, { now: NOW });
    const calls = [];
    const after = async (e, built) => {
      calls.push(built.id);
      return { map: built.id };
    };
    assert.deepEqual(await afterBuilt(env, a, after, NOW), { map: a.id });
    // The other map, or the same one again, inside the gap: no turn.
    assert.deepEqual(await afterBuilt(env, b, after, NOW), { reconciled: false });
    assert.deepEqual(await afterBuilt(env, a, after, NOW), { reconciled: false });
    const inside = new Date(NOW.getTime() + MIN_RECONCILE_GAP - 1);
    assert.equal(await claimReconcile(env, b.id, inside), false);
    assert.deepEqual(calls, [a.id]);
    // A day on, a reconcile that fails leaves the map unreconciled, and another may take its turn.
    const day = new Date(NOW.getTime() + MIN_RECONCILE_GAP + 1);
    assert.deepEqual(await afterBuilt(env, b, async () => ({ error: 'D1 overloaded' }), day), { error: 'D1 overloaded' });
    const of = (id) => env.DB.sqlite.prepare('SELECT reconciled_at FROM topic_maps WHERE id = ?').get(id).reconciled_at;
    assert.equal(of(b.id), null);
    assert.equal(of(a.id), NOW.toISOString());
    assert.equal(await claimReconcile(env, b.id, day), true);
  });

  it('keeps the newest reconciled map, however many were built since', async () => {
    const env = await setup();
    const first = await buildTopicMap(env, { now: NOW });
    assert.equal(await claimReconcile(env, first.id, NOW), true);
    for (let i = 1; i < KEEP + 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await buildTopicMap(env, { now: new Date(NOW.getTime() + i * 1000), by: 'Ada' });
    }
    const ids = env.DB.sqlite.prepare('SELECT id FROM topic_maps ORDER BY built_at').all().map((r) => r.id);
    assert.equal(ids.length, KEEP + 1);
    assert.equal(ids[0], first.id);
  });
});

describe('topic map: the admin API', () => {
  const call = async (env, me, method) => {
    const url = new URL('https://opspile.example/api/admin/topics');
    const res = await api(new Request(url, { method }), env, url, { viewer: asMe(me) });
    return { status: res.status, body: await res.json() };
  };

  it('shows the newest map, and builds one, for the admin team only', async () => {
    const env = await setup();
    assert.deepEqual((await call(env, ADA, 'GET')).body, { latest: null, available: true });
    const built = await call(env, ADA, 'POST');
    assert.equal(built.status, 200);
    assert.equal(built.body.latest.built_by, 'Ada');
    assert.equal(built.body.latest.map.threads.length, 30);
    assert.equal((await call(env, ADA, 'GET')).body.latest.id, built.body.latest.id);
    assert.equal((await call(env, BO, 'GET')).status, 403);
    assert.equal((await call({ ...env, CONTENT: undefined }, ADA, 'POST')).status, 503);
  });
});

describe('topic map: a Rebuild that proposes topics', () => {
  const call = async (env, me, method, path = '/api/topics') => {
    const url = new URL(`https://opspile.example${path}`);
    const res = await api(new Request(url, { method }), env, url, { viewer: asMe(me) });
    return { status: res.status, body: await res.json() };
  };
  const queued = async () => {
    const env = await setup();
    const sent = [];
    return {
      ...env, STAFF_DOMAINS: 'staff.example', NORMALIZE: { send: async (b) => sent.push(b) }, sent,
    };
  };
  const of = (env, id) => env.DB.sqlite.prepare('SELECT * FROM topic_maps WHERE id = ?').get(id);

  it('is asked and queued, built, reconciled and split by the job, and a map only within the gap', async () => {
    const env = await queued();
    const asked = await call(env, ADA, 'POST');
    assert.equal(asked.status, 202);
    assert.equal(asked.body.rebuild.asked.by, 'Ada');
    assert.equal(env.sent.length, 1);
    const id = env.sent[0].topicmap;
    // One at a time: the second waits for the first.
    assert.equal((await call(env, ADA, 'POST')).status, 409);
    assert.equal(env.sent.length, 1);
    const done = await runRebuild(env, id);
    assert.equal(done.reconciled, true);
    const map = of(env, done.map);
    assert.equal(map.built_by, 'Ada');
    assert.ok(map.reconciled_at);
    // The split, a job of its own: the Rebuild is open, and the page says so, until it is done.
    assert.deepEqual(env.sent[1], { topicsplit: done.map, rebuild: id });
    const splitting = (await call(env, BO, 'GET', '/api/topics/rebuild')).body.rebuild;
    assert.equal(splitting.last.state, 'splitting');
    assert.equal(splitting.asked.map, done.map);
    assert.equal((await runSplit(env, done.map, id)).split.split, 0);
    const state = (await call(env, BO, 'GET', '/api/topics/rebuild')).body.rebuild;
    assert.equal(state.asked, null);
    assert.equal(state.reconciles, false);
    assert.equal(state.last.map, done.map);
    assert.equal(state.last.state, 'done');
    assert.equal(typeof state.last.report.split.ms, 'number');
    assert.equal(typeof state.last.report.ms, 'number');
    // Delivered again, they build and split nothing.
    assert.equal((await runRebuild(env, id)).skipped, 'ended');
    assert.equal((await runSplit(env, done.map, id)).skipped, 'split');
    // Within the gap, a map only, which says why and from when; and no turn taken.
    const only = await call(env, ADA, 'POST');
    assert.equal(only.status, 200);
    assert.equal(only.body.latest.reconciled_at, null);
    assert.match(only.body.why, /^a map only: .* again from /);
    const next = new Date(Date.parse(map.reconciled_at) + MIN_RECONCILE_GAP).toISOString();
    assert.equal(only.body.rebuild.next, next);
    assert.equal(env.sent.length, 2);
    // Who may not change areas may not rebuild.
    assert.equal((await call(env, BO, 'POST')).status, 403);
  });

  it('builds no map of a Rebuild let go, and the cron takes no turn inside the gap', async () => {
    const env = await queued();
    const old = await askRebuild(env, 'Ada', new Date(Date.now() - ASK_MS - 1000));
    assert.equal((await runRebuild(env, old)).skipped, 'ended');
    assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM topic_maps').get().n, 0);
    // Let go, it is a failure the page shows, and another may be asked.
    const id = await askRebuild(env, 'Ada');
    assert.ok(id);
    assert.equal((await rebuildState(env)).failed.error, 'it did not finish');
    // The cron at once: it built its map as the job built its own, and the job took the turn.
    const cron = await buildTopicMap(env);
    const done = await runRebuild(env, id);
    assert.ok(of(env, done.map).reconciled_at);
    assert.deepEqual(await afterBuilt(env, cron, reconcileThenSplit), { reconciled: false });
    assert.equal(of(env, cron.id).reconciled_at, null);
    const fresh = await sweepTopicMap(env, new Date(), { after: reconcileThenSplit });
    assert.deepEqual(fresh, { fresh: of(env, done.map).reconciled_at });
  });

  const count = (env) => env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM topic_maps').get().n;
  const row = (env, id) => env.DB.sqlite.prepare('SELECT * FROM topic_rebuilds WHERE id = ?').get(id);

  it('delivered again after its reconcile, splits the map it built, and builds no second', async () => {
    const env = await queued();
    const id = await askRebuild(env, 'Ada');
    const done = await runRebuild(env, id);
    // Its invocation died before the split was queued, or it was queued and the job came again.
    const again = await runRebuild(env, id);
    assert.equal(again.map, done.map);
    assert.equal(typeof again.split.split, 'number');
    assert.equal(count(env), 1);
    assert.equal(row(env, id).error, null);
    assert.ok(row(env, id).done_at);
    assert.equal((await rebuildState(env)).last.state, 'done');
  });

  it('delivered again in its build or before its reconcile, ends with what stopped it', async () => {
    const env = await queued();
    const id = await askRebuild(env, 'Ada');
    // The build was taken, and the invocation died in it.
    env.DB.sqlite.prepare('UPDATE topic_rebuilds SET started_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
    assert.equal((await runRebuild(env, id)).error, 'the job stopped while it built the map');
    assert.equal(count(env), 0);
    // A map built and recorded, and the invocation died before its reconcile landed.
    env.DB.sqlite.exec('DELETE FROM topic_rebuilds');
    const next = await askRebuild(env, 'Ada');
    const built = await buildTopicMap(env, { by: 'Ada' });
    env.DB.sqlite.prepare('UPDATE topic_rebuilds SET started_at = ?, map = ? WHERE id = ?')
      .run(new Date().toISOString(), built.id, next);
    // Its turn was taken (claimReconcile) and the batch never landed: the turn is given back.
    assert.equal(await claimReconcile(env, built.id), true);
    const stopped = await runRebuild(env, next);
    assert.equal(stopped.error, `the job stopped before map ${built.id} was reconciled`);
    assert.equal(count(env), 1);
    assert.ok(row(env, next).done_at);
    assert.equal(of(env, built.id).reconciled_at, null);
    assert.equal((await rebuildState(env)).reconciles, true);
  });

  it('keeps a turn whose reconcile landed, and gives back one of a Rebuild let go', async () => {
    const env = await queued();
    const id = await askRebuild(env, 'Ada');
    const built = await buildTopicMap(env, { by: 'Ada' });
    env.DB.sqlite.prepare('UPDATE topic_rebuilds SET started_at = ?, map = ? WHERE id = ?')
      .run(new Date().toISOString(), built.id, id);
    assert.equal(await claimReconcile(env, built.id), true);
    // Let go after ASK_MS, with no reconcile: the cron gives the turn back as it ends it.
    const later = new Date(Date.now() + ASK_MS + 1000);
    assert.deepEqual(await endStaleRebuilds(env, later), { ended: 1, turns: 1 });
    assert.equal(of(env, built.id).reconciled_at, null);
    // One whose batch landed keeps it.
    env.DB.sqlite.exec('DELETE FROM topic_rebuilds');
    const next = await askRebuild(env, 'Ada');
    env.DB.sqlite.prepare('UPDATE topic_rebuilds SET started_at = ?, map = ? WHERE id = ?')
      .run(new Date().toISOString(), built.id, next);
    assert.equal(await claimReconcile(env, built.id), true);
    env.DB.sqlite.prepare('INSERT INTO topic_reconciles (map, at, report) VALUES (?, ?, ?)')
      .run(built.id, new Date().toISOString(), '{"clusters":1}');
    await endStaleRebuilds(env, later);
    assert.ok(of(env, built.id).reconciled_at);
  });

  it('says the split did not run when its job could not be queued or failed', async () => {
    const env = await queued();
    const id = await askRebuild(env, 'Ada');
    const down = async () => {
      throw new Error('queue down');
    };
    const res = await runRebuild({ ...env, NORMALIZE: { send: down } }, id);
    assert.equal(res.error, 'the split did not run: not queued: queue down');
    const state = await rebuildState(env);
    assert.equal(state.last.state, 'unsplit');
    assert.equal(state.last.report.split.error, 'not queued: queue down');
    assert.equal(state.asked, null);
  });

  it('queues its jobs on the topic map\'s own queue, which runs them alone', async () => {
    const env = await queued();
    const topics = [];
    const withQueue = { ...env, TOPICS: { send: async (b) => topics.push(b) } };
    assert.equal((await call(withQueue, ADA, 'POST')).status, 202);
    assert.equal(env.sent.length, 0);
    assert.equal(topics.length, 1);
    // Its consumer runs the job and acks it; the split's job goes on the same queue.
    const msg = (body) => {
      const m = { body, acked: false, retried: null };
      m.ack = () => {
        m.acked = true;
      };
      m.retry = (o) => {
        m.retried = o;
      };
      return m;
    };
    const first = msg(topics[0]);
    await consumeTopics({ queue: 'helix-opspile-topics', messages: [first] }, withQueue);
    assert.equal(first.acked, true);
    assert.equal(topics.length, 2);
    assert.ok(topics[1].topicsplit);
    const split = msg(topics[1]);
    await consumeTopics({ queue: 'helix-opspile-topics', messages: [split] }, withQueue);
    assert.equal(split.acked, true);
    assert.equal((await rebuildState(env)).last.state, 'done');
    // One that throws is delivered again a minute on.
    const broken = msg({ topicmap: 99 });
    const down = {
      prepare: () => {
        throw new Error('D1 down');
      },
    };
    await consumeTopics({ messages: [broken] }, { ...withQueue, DB: down });
    assert.deepEqual([broken.acked, broken.retried], [false, { delaySeconds: 60 }]);
  });

  it('ends the Rebuilds whose job never finished, as such', async () => {
    const env = await queued();
    const id = await askRebuild(env, 'Ada', new Date(Date.now() - ASK_MS - 1000));
    assert.deepEqual(await endStaleRebuilds(env), { ended: 1, turns: 0 });
    assert.equal(row(env, id).error, 'the job did not finish');
    assert.deepEqual(await endStaleRebuilds(env), { ended: 0, turns: 0 });
  });

  // The cron's run, which reaches its reconcile (its turn taken) and then never comes back: its
  // invocation died (CPU, memory, D1, a deploy), and no queue delivers it again.
  const dyingRun = (env, at, after) => {
    let reached;
    const claimed = new Promise((resolve) => {
      reached = resolve;
    });
    const run = sweepTopicMap(env, at, {
      after: async (e, b) => {
        reached();
        return after ? after(e, b) : new Promise(() => {});
      },
    });
    return { claimed, run };
  };
  const reports = (env, id) => env.DB.sqlite
    .prepare('SELECT COUNT(*) AS n FROM topic_reconciles WHERE map = ?').get(id).n;

  it('gives back the turn of a cron run that died before its reconcile, and the cron builds again', async () => {
    const env = await queued();
    const at = (ms) => new Date(NOW.getTime() + ms);
    const week = 7 * 86400000;
    const first = await sweepTopicMap(env, NOW, { after: reconcileThenSplit });
    assert.equal(reports(env, first.built), 1);
    // A week on, the cron's run takes its map's turn and dies before the batch lands.
    const { claimed } = dyingRun(env, at(week));
    await claimed;
    const dead = env.DB.sqlite.prepare('SELECT id FROM topic_maps ORDER BY id DESC LIMIT 1').get().id;
    assert.equal(of(env, dead).reconciled_at, at(week).toISOString());
    assert.equal(reports(env, dead), 0);
    // Held, the turn refuses a Rebuild for a day and has the cron count the week as reconciled.
    assert.equal((await rebuildState(env, at(week + 20 * 60000))).reconciles, false);
    assert.deepEqual(
      await sweepTopicMap(env, at(week + 20 * 60000), { after: reconcileThenSplit }),
      { fresh: at(week).toISOString() },
    );
    // The run may still land it until TURN_GRACE_MS; then the cron gives the turn back.
    const none = { ended: 0, turns: 0 };
    assert.deepEqual(await endStaleRebuilds(env, at(week + TURN_GRACE_MS - 1)), none);
    assert.equal(of(env, dead).reconciled_at, at(week).toISOString());
    assert.deepEqual(await endStaleRebuilds(env, at(week + TURN_GRACE_MS)), { ended: 0, turns: 1 });
    assert.equal(of(env, dead).reconciled_at, null);
    assert.equal(of(env, first.built).reconciled_at, NOW.toISOString());
    // The week is the previous reconcile's again: a Rebuild may propose topics, and the cron builds
    // once its try is CRON_RETRY_MS old, not before and not every run.
    const back = at(week + TURN_GRACE_MS);
    assert.equal((await rebuildState(env, back)).reconciles, true);
    const waiting = { waiting: at(week).toISOString() };
    assert.deepEqual(await sweepTopicMap(env, back, { after: reconcileThenSplit }), waiting);
    assert.deepEqual(
      await sweepTopicMap(env, at(week + CRON_RETRY_MS - 1), { after: reconcileThenSplit }),
      waiting,
    );
    const again = await sweepTopicMap(env, at(week + CRON_RETRY_MS), { after: reconcileThenSplit });
    assert.ok(again.built > dead);
    assert.equal(again.topics.split, 'queued');
    assert.equal(of(env, again.built).reconciled_at, at(week + CRON_RETRY_MS).toISOString());
    assert.equal(reports(env, again.built), 1);
    assert.deepEqual(await endStaleRebuilds(env, at(week + CRON_RETRY_MS + TURN_GRACE_MS)), none);
  });

  it('keeps the turn of a cron run whose reconcile landed late, its split not run yet', async () => {
    const env = await queued();
    let land;
    const gate = new Promise((resolve) => {
      land = resolve;
    });
    const { claimed, run } = dyingRun(env, NOW, async (e, b) => {
      await gate;
      return reconcileThenSplit(e, b);
    });
    await claimed;
    // The batch lands after the run took longer than usual, and before the sweep.
    land();
    const done = await run;
    assert.equal(done.topics.split, 'queued');
    assert.equal(reports(env, done.built), 1);
    const later = new Date(NOW.getTime() + TURN_GRACE_MS + 60000);
    assert.deepEqual(await endStaleRebuilds(env, later), { ended: 0, turns: 0 });
    assert.equal(of(env, done.built).reconciled_at, NOW.toISOString());
    // Not split (its job not run): the page says so, and the cron's week holds.
    assert.equal((await rebuildState(env, later)).last.state, 'unsplit');
    assert.deepEqual(
      await sweepTopicMap(env, later, { after: reconcileThenSplit }),
      { fresh: NOW.toISOString() },
    );
  });

  it('reads a map back as its build had it, for the split', async () => {
    const env = await setup();
    const built = await buildTopicMap(env, { by: 'Ada' });
    const back = await storedMap(env, built.id);
    assert.deepEqual([...back.parts.threads.keys()].sort(), [...built.parts.threads.keys()].sort());
    for (const [k, t] of built.parts.threads) {
      const b = back.parts.threads.get(k);
      assert.deepEqual([b.team, b.org, b.area], [t.team, t.org, t.area]);
      assert.ok(b.vector.every((x, d) => Math.abs(x - t.vector[d]) < 1e-6));
    }
    const shape = (parts) => parts.clusters.map((c) => [c.id, c.area, [...c.keys].sort()]);
    assert.deepEqual(shape(back.parts), shape(built.parts));
    assert.ok(back.parts.mean.every((x, d) => Math.abs(x - built.parts.mean[d]) < 1e-5));
  });
});
