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
import {
  auc, FEATURES, fitFollows, heldOut, inputsOf, oddsOf, PRIOR, reasonOf, usable,
} from '../src/followmodel.js';
import {
  buildFollowModel, clearFollowModel, followExamples, followModel, sweepFollowModel,
} from '../src/followmodels.js';
import { meaningOf, signalsOf } from '../src/followsignals.js';
import {
  DISCOVER, forgetTrends, SUGGEST, suggestFollows, suggestionsOf,
} from '../src/followsuggest.js';
import { messageVectorId, threadVectorId } from '../src/vectors.js';
import { d1 } from './d1.js';

// Made-up people, teams, channels and customers only.
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-01T12:00:00Z');
const ago = (days) => new Date(NOW - days * DAY).toISOString();
const key = (channel, root) => `slack:E1:${channel}:${root}`;

describe('the follow model', () => {
  it('turns counts into inputs, and the prior ranks replies over channels over trending', () => {
    assert.equal(inputsOf('tech', {}).length, FEATURES.length);
    assert.deepEqual(inputsOf('org', { team: 1 }).slice(4), [1, 0, 0, 1]);
    const replied = oddsOf(PRIOR, inputsOf('tech', { replied: 2 }));
    const channels = oddsOf(PRIOR, inputsOf('tech', { channels: 2 }));
    const trending = oddsOf(PRIOR, inputsOf('tech', { trend: 5 }));
    assert.ok(replied > channels && channels > trending);
    assert.equal(reasonOf(PRIOR, 'tech', { replied: 2, channels: 1 }), 'replied');
    assert.equal(reasonOf(PRIOR, 'area', { meaning: 0.6 }), 'similar');
    assert.equal(reasonOf(PRIOR, 'area', { peers: 0.5 }), 'peers');
    assert.equal(reasonOf(PRIOR, 'area', { trend: 4 }), 'trending');
  });

  it('measures a ranking by its area under the curve, ties counted half', () => {
    assert.equal(auc([0.9, 0.8, 0.1], [1, 1, 0]), 1);
    assert.equal(auc([0.1, 0.8, 0.9], [1, 0, 0]), 0);
    assert.equal(auc([0.5, 0.5], [1, 0]), 0.5);
    assert.equal(auc([0.5], [1]), null);
  });

  it('learns which signal says most, tests itself on the people it holds out, and keeps to its features', () => {
    // Made-up examples: whoever is near by meaning works on it; replies say nothing here.
    const examples = [];
    for (let person = 1; person <= 60; person += 1) {
      for (let i = 0; i < 6; i += 1) {
        const y = (person + i) % 3 === 0 ? 1 : 0;
        examples.push({
          person,
          kind: 'tech',
          x: inputsOf('tech', { meaning: y ? 0.5 + (i % 2) * 0.2 : 0.1 * (i % 2), replied: i % 2 }),
          y,
        });
      }
    }
    assert.ok(examples.some((e) => heldOut(e.person)) && examples.some((e) => !heldOut(e.person)));
    const m = fitFollows(examples, { now: NOW });
    assert.equal(m.examples, examples.length);
    assert.equal(m.people, 60);
    assert.equal(m.tested.auc, 1);
    const meaning = FEATURES.indexOf('meaning') + 1;
    const replied = FEATURES.indexOf('replied') + 1;
    assert.ok(m.w[meaning] > Math.abs(m.w[replied]));
    assert.equal(usable(m), m);
    // Too few of either label: no model, and the prior serves.
    assert.equal(fitFollows(examples.slice(0, 10)), null);
    assert.equal(usable(null), PRIOR);
    assert.equal(usable({ ...m, features: ['replied'] }), PRIOR);
  });
});

/** A D1 of made-up threads: three channels, Adobe people 1 to 4, a customer's person 9. */
function world() {
  const DB = d1({
    teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'ew', name: 'EW' }],
    people: [
      {
        id: 1, email: 'ada@staff.example', name: 'Ada Ops', staff: 1, teams: ['helix'],
      },
      {
        id: 2, email: 'bo@staff.example', name: 'Bo Ops', staff: 1, teams: ['helix'],
      },
      {
        id: 3, email: 'cy@staff.example', name: 'Cy Ops', staff: 1, teams: ['ew'],
      },
      {
        id: 4, email: 'di@elsewhere.example', name: 'Di Gone', staff: 1,
      },
      {
        id: 5, email: 'solo@partner.example', name: 'Solo', staff: 0,
      },
      {
        id: 9, email: 'cu@acme.example', name: 'Cu Stomer', staff: 0,
      },
    ],
  });
  const db = DB.sqlite;
  db.exec(`INSERT INTO areas (team, id, name, what, path, enabled) VALUES
    ('admin', 'seo', 'SEO', 'SEO', 'areas/seo.md', 1)`);
  db.exec(`INSERT INTO orgs (slug, name, type, updated_at) VALUES ('acme', 'ACME', 'customer', 'x'),
    ('globex', 'Globex', 'customer', 'x'), ('initech', 'Initech', 'customer', 'x'),
    ('adobe', 'Us', 'internal', 'x')`);
  const thread = (channel, root, org, at, tech = []) => {
    db.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        path, root_at, last_at, any_at, messages, updated_at)
      VALUES (?, 'slack', 'E1', ?, ?, ?, 'helix', 'channel', ?, ?, ?, ?, 1, ?)`)
      .run(key(channel, root), channel, root, org, `p/${channel}/${root}/`, at, at, at, at);
    for (const t of tech) {
      db.prepare('INSERT INTO thread_tech (thread, tech, p) VALUES (?, ?, 0.9)').run(key(channel, root), t);
    }
  };
  let n = 0;
  const post = (channel, root, person, at, staff = 1) => {
    n += 1;
    db.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff, counted,
        deleted, person, embedded) VALUES ('slack', 'E1', ?, ?, ?, ?, ?, 1, 0, ?, 'h')`)
      .run(channel, `m${n}`, key(channel, root), at, staff, person);
    return `slack:E1:${channel}:m${n}`;
  };
  return {
    env: { DB, SIGNIN_DOMAINS: 'staff.example' }, db, thread, post,
  };
}

describe('the follow signals', () => {
  it('counts replies, channels, colleagues\' follows and team follows, per person', async () => {
    const w = world();
    w.thread('C1', '1', 'acme', ago(10), ['da']);
    w.thread('C1', '2', 'acme', ago(9), ['xw']);
    w.thread('C2', '3', 'globex', ago(8), ['fastly']);
    w.post('C1', '1', 1, ago(10));
    w.post('C1', '1', 2, ago(10));
    w.post('C2', '3', 2, ago(8));
    w.db.prepare('INSERT INTO person_follows (person, tech, added_at) VALUES (2, ?, ?)').run('fastly', ago(1));
    w.db.prepare('INSERT INTO team_follows (team, tech, added_at) VALUES (?, ?, ?)').run('helix', 'xw', ago(1));
    const { signals, peers } = await signalsOf(w.env, [1, 2], ago(30), ago(0), { vectors: [] });
    const ada = signals.get(1);
    assert.deepEqual(ada.tech.get('da'), {
      replied: 1, channels: 1, meaning: 0, peers: 0, team: 0,
    });
    // C1's other thread is in her channel, and her team follows its product.
    assert.deepEqual([ada.tech.get('xw').channels, ada.tech.get('xw').team], [1, 1]);
    // Bo, whom she posts with, follows cdn: all of her colleagues' weight.
    assert.equal(ada.tech.get('fastly').peers, 1);
    assert.deepEqual(peers.get(1), [{ id: 2, n: 1 }]);
    assert.equal(ada.org.get('acme').replied, 1);
    assert.equal(signals.get(2).org.get('globex').replied, 1);
  });

  it('finds what is like someone\'s work by meaning, of threads they were not in, and fails quietly', async () => {
    const w = world();
    w.thread('C1', '1', 'acme', ago(10), ['da']);
    w.thread('C3', '5', 'initech', ago(6), ['fastly']);
    w.thread('C3', '6', 'initech', ago(5), ['xw']);
    const mine = w.post('C1', '1', 1, ago(10));
    const vectors = new Map([[await messageVectorId(mine), { values: [1, 0] }]]);
    const asked = [];
    const CONTENT = {
      getByIds: async (ids) => ids.map((id) => vectors.get(id)).filter(Boolean),
      query: async (v, opts) => {
        asked.push(opts);
        return {
          matches: [
            { score: 0.9, metadata: { thread: key('C1', '1') } },
            { score: 0.85, metadata: { thread: key('C3', '5') } },
            { score: 0.75, metadata: { thread: key('C3', '6') } },
            { score: 0.2, metadata: { thread: 'far' } },
          ],
        };
      },
    };
    const near = await meaningOf({ ...w.env, CONTENT }, 1, ago(30), ago(0));
    // Her own thread does not count; the closest other one counts most.
    assert.equal(near.tech.get('da'), undefined);
    assert.ok(near.tech.get('fastly') > near.tech.get('xw'));
    assert.equal(Math.round((near.tech.get('fastly') + near.tech.get('xw')) * 1000), 1000);
    assert.equal(near.org.get('initech'), 1);
    assert.deepEqual(asked[0].filter, { type: 'thread', at: { $lt: Math.floor(NOW / 1000) } });
    // Without the index, or when it fails: nothing, never an error.
    assert.equal((await meaningOf(w.env, 1, ago(30), ago(0))).tech.size, 0);
    const down = async () => {
      throw new Error('down');
    };
    const broken = { getByIds: down, query: async () => ({}) };
    // A failure is no answer: null, not "nothing is like it".
    assert.equal(await meaningOf({ ...w.env, CONTENT: broken }, 1, ago(30), ago(0)), null);
    assert.ok(await threadVectorId('x'));
  });

  it('reads a person\'s replies and channels by index', () => {
    const w = world();
    const plan = (sql) => w.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('[1]', ago(30), ago(0))
      .map((r) => r.detail).join('\n');
    const replied = plan(`WITH e AS (
        SELECT DISTINCT m.person AS p, COALESCE(x.logical_thread, x.thread) AS k FROM messages m
          JOIN threads x ON x.thread = m.thread
        WHERE m.person IN (SELECT value FROM json_each(?1)) AND m.at >= ?2 AND m.at < ?3
          AND m.counted = 1 AND m.deleted = 0 AND x.kind = 'channel')
      SELECT e.p, g.tech, COUNT(DISTINCT e.k) FROM e
        JOIN threads t ON t.thread = e.k OR t.logical_thread = e.k
        JOIN thread_tech g ON g.thread = t.thread WHERE t.kind = 'channel' GROUP BY e.p, g.tech`);
    assert.match(replied, /messages_person_at/);
    assert.doesNotMatch(replied, /SCAN (m|messages|t|x|threads)\b/);
    const channels = plan(`WITH c AS (
        SELECT DISTINCT m.person AS p, m.source, m.channel_id FROM messages m
        WHERE m.person IN (SELECT value FROM json_each(?1)) AND m.at >= ?2 AND m.at < ?3
          AND m.counted = 1 AND m.deleted = 0)
      SELECT c.p, g.tech, COUNT(DISTINCT COALESCE(t.logical_thread, t.thread)) FROM c
        JOIN threads t ON t.channel_id = c.channel_id AND t.source = c.source
        JOIN thread_tech g ON g.thread = t.thread
      WHERE t.kind = 'channel' AND t.last_at >= ?2 AND COALESCE(t.root_at, t.last_at) < ?3
      GROUP BY c.p, g.tech`);
    assert.match(channels, /messages_person_at/);
    assert.doesNotMatch(channels, /SCAN (m|messages|t|threads)\b/);
  });
});

describe('the follow model, fit and kept', () => {
  /**
   * Ada and Bo work on da before the cut and after; Cy on xw before, and on da after. Each
   * replied more than five times before the cut, and once after.
   */
  function history() {
    const w = world();
    w.thread('C1', '1', 'acme', ago(60), ['da']);
    w.thread('C2', '2', 'globex', ago(60), ['xw']);
    w.thread('C1', '3', 'acme', ago(10), ['da']);
    for (let i = 0; i < 6; i += 1) {
      w.post('C1', '1', 1, ago(60 - i));
      w.post('C1', '1', 2, ago(60 - i));
      w.post('C2', '2', 3, ago(60 - i));
    }
    w.post('C1', '3', 1, ago(10));
    w.post('C1', '3', 2, ago(10));
    w.post('C1', '3', 3, ago(10));
    // A customer's posts never make anyone a training person.
    for (let i = 0; i < 8; i += 1) {
      w.post('C1', '1', 9, ago(50 - i), 0);
    }
    return w;
  }

  it('learns from the people who replied before the cut and after, each candidate a yes when they replied in it since', async () => {
    const w = history();
    const examples = await followExamples(w.env, NOW);
    const people = [...new Set(examples.map((e) => e.person))].sort();
    assert.deepEqual(people, [1, 2, 3]);
    const of = (p, kind, id) => examples
      .find((e) => e.person === p && e.kind === kind && e.id === id);
    assert.equal(of(1, 'tech', 'da').y, 1);
    assert.equal(of(3, 'tech', 'xw').y, 0);
    // Trending at the cut, so a candidate for everyone: da, which Cy took up after it.
    assert.equal(of(3, 'tech', 'da').y, 1);
    assert.equal(of(3, 'tech', 'da').x[FEATURES.indexOf('replied')], 0);
  });

  it('keeps no fit when a meaning lookup fails, so the next cron run fits again', async () => {
    const w = history();
    const down = async () => {
      throw new Error('down');
    };
    const CONTENT = { getByIds: down, query: down };
    await assert.rejects(buildFollowModel({ ...w.env, CONTENT }, NOW), /meaning lookup failed/);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM follow_models').get().n, 0);
    await assert.rejects(sweepFollowModel({ ...w.env, CONTENT }, NOW), /meaning lookup failed/);
    // The suggestions take it as a signal less, and answer.
    forgetTrends();
    const s = await suggestFollows({ ...w.env, CONTENT }, { id: 1, teams: ['helix'], staff: 1 }, { now: NOW });
    assert.ok(s.tech.length > 0);
    // Without the index there is nothing to fail: meaning says nothing, and it fits.
    await buildFollowModel(w.env, NOW);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM follow_models').get().n, 1);
  });

  it('keeps a fit in D1 once a day, too little as null, and the suggestions read the prior then', async () => {
    const w = history();
    clearFollowModel();
    const built = await buildFollowModel(w.env, NOW);
    assert.equal(built.examples > 0, true);
    const row = w.db.prepare('SELECT examples, positives, model FROM follow_models').get();
    assert.equal(row.model, 'null');
    assert.equal(await followModel(w.env, NOW), PRIOR);
    assert.deepEqual(await sweepFollowModel(w.env, NOW + 60 * 1000), { fresh: built.built });
    await sweepFollowModel(w.env, NOW + 2 * DAY);
    await sweepFollowModel(w.env, NOW + 4 * DAY);
    await sweepFollowModel(w.env, NOW + 6 * DAY);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM follow_models').get().n, 3);
    // A kept model is read, and kept in the isolate for an hour.
    const kept = {
      ...PRIOR, prior: false, features: FEATURES, at: 'x',
    };
    w.db.prepare(`INSERT INTO follow_models (built_at, examples, positives, model)
      VALUES (?, 1, 1, ?)`).run(new Date(NOW + 7 * DAY).toISOString(), JSON.stringify(kept));
    assert.equal(await followModel(w.env, NOW + 30 * 60 * 1000), PRIOR);
    clearFollowModel();
    assert.equal((await followModel(w.env, NOW + 7 * DAY)).at, 'x');
    // D1 that fails is no model: the prior, and asked again next time.
    clearFollowModel();
    const failing = {
      DB: {
        prepare: () => {
          throw new Error('down');
        },
      },
    };
    assert.equal(await followModel(failing), PRIOR);
  });
});

describe('follow suggestions, ranked', () => {
  it('keeps places for what is new to you, beside what you replied in, and says why', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'n1', 'n2', 'n3'];
    const counts = (id) => (id.startsWith('n') ? {
      replied: 0, channels: 0, meaning: id === 'n1' ? 0.3 : 0, peers: id === 'n2' ? 0.4 : 0.1, team: 0,
    } : {
      replied: 3, channels: 5, meaning: 0, peers: 0, team: 0,
    });
    const out = suggestionsOf({
      techs: ids.map((id) => ({ tech: id, name: id.toUpperCase() })),
      areaList: [],
      teams: new Map(),
      trend: { tech: new Map(), area: new Map() },
      signals: {
        tech: new Map(ids.map((id) => [id, counts(id)])), area: new Map(), org: new Map(),
      },
      followed: ['a'],
      followedBy: {},
      orgs: [],
      names: new Map(),
    });
    assert.equal(out.tech.length, SUGGEST.tech);
    const fresh = out.tech.filter((x) => x.id.startsWith('n'));
    assert.equal(fresh.length, DISCOVER);
    assert.deepEqual(fresh.map((x) => [x.id, x.why]), [['n1', 'similar'], ['n2', 'peers']]);
    assert.ok(out.tech.every((x) => x.id !== 'a'));
    assert.equal(out.tech[0].why, 'replied');
    assert.equal(out.model, 'prior');
    // Best odds first.
    const scores = out.tech.map((x) => x.score);
    assert.deepEqual(scores, [...scores].sort((x, y) => y - x));
  });
});

describe('follow suggestions, who sees what', () => {
  /** Ada posts in C1 (acme); da is also busy at initech and globex, in channels she is not in. */
  function busy() {
    const w = world();
    w.thread('C1', '1', 'acme', ago(5), ['da']);
    w.thread('C2', '2', 'globex', ago(4), ['da']);
    w.thread('C3', '3', 'initech', ago(3), ['da']);
    w.thread('C3', '4', 'initech', ago(2), ['da']);
    w.thread('C4', '5', 'adobe', ago(2), ['da']);
    w.post('C1', '1', 1, ago(5));
    w.post('C1', '1', 5, ago(5), 0);
    for (const [p, t] of [[2, 'da'], [3, 'da'], [4, 'da']]) {
      w.db.prepare('INSERT INTO person_follows (person, tech, added_at) VALUES (?, ?, ?)').run(p, t, ago(p));
    }
    w.db.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, person, avatar,
        fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('slack', 'E1', 'U2', 'person', 'Bo Ops', 2, 'https://img.example/bo.png', ago(1));
    return w;
  }

  it('names the customers at work in it and the colleagues who follow it, to an internal viewer', async () => {
    const w = busy();
    forgetTrends();
    clearFollowModel();
    const s = await suggestFollows(w.env, { id: 1, teams: ['helix'], staff: 1 }, { now: NOW });
    const da = s.tech.find((t) => t.id === 'da');
    // Busiest first, Adobe's own left out; all of them counted.
    assert.deepEqual(da.customers.map((c) => c.id), ['initech', 'acme', 'globex']);
    assert.equal(da.customerCount, 3);
    // Colleagues who may still sign in, the latest follow first: not Di, whose domain is not one.
    assert.deepEqual(da.followers.map((f) => [f.id, f.name]), [[2, 'Bo Ops'], [3, 'Cy Ops']]);
    assert.equal(da.followers[0].avatar, 'https://img.example/bo.png');
    assert.equal(da.followerCount, 2);
    assert.equal(typeof da.score, 'number');
    assert.doesNotMatch(JSON.stringify(s), /slack:E1|"thread"|C1|C2|C3/);
  });

  it('names only the customers of their own channels, and nobody, to someone who is not internal', async () => {
    const w = busy();
    forgetTrends();
    clearFollowModel();
    w.post('C1', '1', 5, ago(4), 0);
    const s = await suggestFollows(w.env, { id: 5, teams: [], email: 'solo@partner.example' }, { now: NOW });
    const da = s.tech.find((t) => t.id === 'da');
    assert.deepEqual(da.customers.map((c) => c.id), ['acme']);
    assert.equal(da.customerCount, 3);
    assert.deepEqual(da.followers, []);
    assert.equal(da.followerCount, 2);
    assert.doesNotMatch(JSON.stringify(s), /initech|globex|Bo Ops|Cy Ops/i);
  });
});
