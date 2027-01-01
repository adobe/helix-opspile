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
import { beforeEach, describe, it } from 'node:test';
import { clearFollowModel } from '../src/followmodels.js';
import { channelsBy, repliedBy, trendAt } from '../src/followsignals.js';
import { forgetTrends, NAMED, suggestFollows } from '../src/followsuggest.js';
import { mailDomains } from '../src/orgmerge.js';
import { orgMailDomains } from '../src/orgpartners.js';
import { forgetPartnerDomains } from '../src/partners.js';
import { d1 } from './d1.js';

// What the suggestions of what to follow read of D1, and that they say what the tables say: an
// inbox of odd cases, each answer worked out from its rows too. Made-up orgs, people and channels.

const NOW = Date.parse('2026-12-01T12:00:00Z');
const ago = (days) => new Date(NOW - days * 86400000).toISOString();
const INTERNAL = { id: 1, teams: ['helix'], staff: 1 };
const OUTSIDE = { id: 1, teams: [], email: 'guest@org2.example' };

/** Numbers that look random and are the same in every run. */
function dice(seed) {
  let x = seed;
  return (n) => {
    x = (x * 48271) % 2147483647;
    return Math.floor((x / 2147483647) * n);
  };
}

/**
 * Orgs with and without a row, a name and an icon, of every type, one merged, two with confirmed
 * partners, and `bulk`, which has most threads, nearly all alerts nobody answered; groups across
 * channels and orgs; posts not counted, deleted, and of nobody known; threads at the windows'
 * edges.
 */
function inbox(seed) {
  const roll = dice(seed);
  const pick = (list) => list[roll(list.length)];
  const DB = d1({
    teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix' }],
    people: Array.from({ length: 8 }, (_, i) => ({
      id: i + 1, email: `p${i + 1}@staff.example`, name: `P ${i + 1}`, staff: 1,
    })),
  });
  const add = (table, row) => DB.sqlite.prepare(`INSERT OR IGNORE INTO ${table}
    (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`)
    .run(...Object.values(row));
  const orgs = ['bulk', '_unassigned', 'norow', 'merged', ...Array.from({ length: 9 }, (_, i) => `org${i}`)];
  const types = ['customer', 'customer', 'customer', 'customer', 'partner', 'customer', 'internal', 'public', 'vendor'];
  types.forEach((type, i) => add('orgs', {
    slug: `org${i}`,
    name: [null, 'Same', 'Same', `Org ${i}`][i % 4],
    type,
    icon: [null, '', null, null, null, 'icon5.example'][i] ?? null,
    updated_at: ago(0),
  }));
  add('org_merges', { slug: 'merged', into_slug: 'org1', merged_at: ago(9) });
  add('org_partners', { customer: 'org0', partner: 'org4', confirmed_at: ago(9) });
  add('org_partners', { customer: 'bulk', partner: 'org4', confirmed_at: ago(9) });
  // The cron's counts, of this hour: without them every message is read for the partners' domains.
  add('domain_counts_snapshot', { id: 1, at: Date.now() });
  add('partner_domains', { domain: 'org4.example', org: 'org4' });
  for (let i = 0; i < 9; i += 1) {
    add('tech_stack', {
      team: 'admin', tech: `tech${i}`, name: i % 4 ? `Tech ${i}` : 'Tie', description: 'x',
    });
  }
  for (let i = 0; i < 6; i += 1) {
    add('areas', {
      team: 'admin', id: `area${i}`, name: `Area ${i}`, what: 'x', path: 'x', status: i ? 'confirmed' : 'draft',
    });
    add('areas', {
      team: 'admin', id: `area${i}/sub`, name: 'Sub', what: 'x', path: 'x', depth: 2, parent: `area${i}`,
    });
  }
  const account = (i) => ({ source: i % 4 ? 'slack' : 'teams', tenant: 'E1', user_id: `U${i}` });
  for (let i = 0; i < 40; i += 1) {
    const own = [`u${i}@org${i % 9}.example`, `U${i}@ORG${i % 9}.EXAMPLE`, `u${i}@org4.example`,
      `u${i}@gmail.com`, `u${i}@staff.example`, null, 'no address'][roll(7)];
    add('identities', {
      ...account(i), kind: 'person', email: own, person: i < 8 ? i + 1 : null, fetched_at: ago(0),
    });
  }
  const channels = Array.from({ length: 15 }, (_, i) => ({
    // Two platforms may give a channel the same id.
    source: i % 3 ? 'slack' : 'teams', tenant: 'E1', channel_id: `C${i % 13}`, org: orgs[i % 13],
  }));
  const keys = [];
  for (let i = 0; i < 260; i += 1) {
    const { org, ...c } = roll(2) ? channels[0] : pick(channels);
    const kind = org === 'bulk' && roll(9) ? 'alert' : pick(['channel', 'channel', 'channel', 'alert', 'ignore']);
    const thread = `${c.source}:E1:${c.channel_id}:${i}`;
    const posts = Array.from({ length: roll(org === 'bulk' ? 3 : 6) }, (_, k) => {
      const u = roll(40);
      return {
        ...c,
        id: `${i}.${k}`,
        thread,
        at: ago(pick([1, 9, 29.9, 30, 30.1, 45, 60, 60.1, 100, 180, 180.1, 300, -1]) + k / 1000),
        person: u < 8 ? u + 1 : null,
        staff: u < 8 ? 1 : 0,
        counted: roll(6) ? 1 : 0,
        deleted: roll(8) ? 0 : 1,
        author_key: roll(12) ? Object.values(account(u)).join(':') : null,
      };
    });
    posts.forEach((m) => add('messages', m));
    // As src/threads.js `indexMessage` derives them.
    const last = (list) => list.map((m) => m.at).sort().at(-1) ?? null;
    add('threads', {
      thread,
      ...c,
      root_id: String(i),
      org: roll(9) ? org : pick(orgs),
      team: 'helix',
      kind,
      path: 'x',
      root_at: roll(4) ? last(posts.slice(0, 1)) : null,
      last_at: last(posts.filter((m) => m.counted && !m.deleted)),
      any_at: last(posts.filter((m) => !m.deleted)),
      updated_at: ago(0),
      logical_thread: keys.length && !roll(4) ? pick(keys) : null,
    });
    keys.push(thread);
    for (let k = roll(4); k > 0; k -= 1) {
      add('thread_tech', { thread, tech: `tech${roll(10)}`, p: 1 });
      add('thread_areas', { thread, area: pick([`area${roll(7)}`, `area${roll(6)}/sub`]), p: 1 });
    }
    if (!roll(9)) {
      add('mentions', {
        thread, message: 'x', person: 1, at: ago(2), via: 'x',
      });
    }
  }
  return { DB, SIGNIN_DOMAINS: 'staff.example', STAFF_DOMAINS: 'staff.example' };
}

/** The tables' rows, and what the tests ask of them: every statement's condition, in JavaScript. */
function tables({ DB }) {
  const threads = DB.rows('SELECT * FROM threads').map((t) => ({
    ...t, entry: t.logical_thread || t.thread, place: `${t.source}:${t.channel_id}`,
  }));
  const messages = DB.rows('SELECT * FROM messages')
    .map((m) => ({ ...m, place: `${m.source}:${m.channel_id}` }));
  const counted = new Set(DB.rows('SELECT id FROM areas WHERE status = \'confirmed\' AND depth = 1')
    .map((a) => a.id));
  // A path no tree has counts too: labels from before.
  counted.add('area6');
  const tags = { tech: new Map(), area: new Map() };
  DB.rows('SELECT thread, tech AS id FROM thread_tech')
    .forEach((r) => tags.tech.set(r.thread, [...(tags.tech.get(r.thread) || []), r.id]));
  DB.rows('SELECT thread, area AS id FROM thread_areas').filter((r) => counted.has(r.id))
    .forEach((r) => tags.area.set(r.thread, [...(tags.area.get(r.thread) || []), r.id]));
  const org = (t) => (t.org.startsWith('_') ? [] : [t.org]);
  return {
    threads,
    messages,
    talk: threads.filter((t) => t.kind === 'channel'),
    tagsOf: (kind, t) => (kind === 'org' ? org(t) : tags[kind].get(t.thread) || []),
    orgs: new Map(DB.rows('SELECT * FROM orgs').map((o) => [o.slug, o])),
  };
}

/** How many entries each tag of `kind` has in `list` (`[{ t, k }]`), by id. */
function countOf(w, kind, list) {
  const by = new Map();
  for (const { t, k } of list) {
    for (const id of w.tagsOf(kind, t)) {
      by.set(id, (by.get(id) || new Set()).add(k));
    }
  }
  return Object.fromEntries([...by].map(([id, set]) => [id, set.size]).sort());
}
const plain = (map) => Object.fromEntries([...map].sort());

/** `env` whose D1 keeps each statement it is asked, with its binds, in `asked`. */
function watched(env) {
  const asked = [];
  const wrap = (sql, s, binds = []) => ({
    bind: (...b) => wrap(sql, s.bind(...b), b),
    all: () => {
      asked.push({ sql, binds });
      return s.all();
    },
    first: (...c) => {
      asked.push({ sql, binds });
      return s.first(...c);
    },
  });
  return { env: { ...env, DB: { prepare: (sql) => wrap(sql, env.DB.prepare(sql)) } }, asked };
}

describe('what to follow, suggested: what it reads', () => {
  beforeEach(() => {
    forgetTrends();
    forgetPartnerDomains();
    clearFollowModel();
  });

  for (const seed of [1, 2, 3]) {
    it(`counts replies, channels and trends as the rows say (inbox ${seed})`, async () => {
      const env = inbox(seed);
      const w = tables(env);
      const [from, to] = [ago(180), ago(0)];
      const people = [1, 2, 3];
      const [replied, channels, trend] = await Promise.all([
        repliedBy(env, people, from, to), channelsBy(env, people, from, to), trendAt(env, to, 30),
      ]);
      for (const p of people) {
        const posts = w.messages.filter((m) => m.person === p && m.at >= from && m.at < to
          && m.counted && !m.deleted);
        const entries = new Set(w.talk.filter((t) => posts.some((m) => m.thread === t.thread))
          .map((t) => t.entry));
        const inThem = [...entries].flatMap((k) => w.talk
          .filter((t) => t.thread === k || t.logical_thread === k).map((t) => ({ t, k })));
        const places = new Set(posts.map((m) => m.place));
        const around = w.talk.filter((t) => places.has(t.place) && t.last_at >= from
          && (t.root_at || t.last_at) < to).map((t) => ({ t, k: t.entry }));
        assert.ok(inThem.length && around.length);
        for (const kind of ['tech', 'area', 'org']) {
          assert.deepEqual(plain(replied.get(p)[kind]), countOf(w, kind, inThem));
          assert.deepEqual(plain(channels.get(p)[kind]), countOf(w, kind, around));
        }
      }
      const span = (a, b) => w.talk.filter((t) => t.last_at && t.last_at >= ago(a)
        && t.last_at < ago(b)).map((t) => ({ t, k: t.entry }));
      for (const kind of ['tech', 'area']) {
        const recent = countOf(w, kind, span(30, 0));
        const before = countOf(w, kind, span(60, 30));
        const ids = [...new Set([...Object.keys(recent), ...Object.keys(before)])];
        assert.deepEqual(plain(trend[kind]), plain(ids
          .map((id) => [id, { recent: recent[id] || 0, before: before[id] || 0 }])));
      }
    });

    it(`names the customers and their icons as the rows say, to each viewer their own (inbox ${seed})`, async () => {
      const env = inbox(seed);
      const w = tables(env);
      const mine = new Set([...w.messages.filter((m) => m.person === 1).map((m) => m.place),
        ...env.DB.rows(`SELECT t.source || ':' || t.channel_id AS place FROM mentions n
          JOIN threads t ON t.thread = n.thread WHERE n.person = 1`).map((r) => r.place)]);
      let named = 0;
      let favicons = 0;
      for (const me of [INTERNAL, OUTSIDE]) {
        for (const q of ['', 'tech', 'org', 'bulk']) {
          forgetTrends();
          // eslint-disable-next-line no-await-in-loop
          const s = await suggestFollows(env, me, { q, now: NOW });
          for (const kind of ['tech', 'area']) {
            for (const x of s[kind]) {
              const at = w.talk.filter((t) => t.last_at >= ago(30)
                && w.tagsOf(kind, t).includes(x.id) && !t.org.startsWith('_')
                && (w.orgs.get(t.org)?.type || 'customer') === 'customer');
              const by = Object.groupBy(at, (t) => t.org);
              const size = (o) => new Set(by[o].map((t) => t.entry)).size;
              const seen = Object.keys(by)
                .filter((o) => me === INTERNAL || by[o].some((t) => mine.has(t.place)))
                .sort((a, b) => size(b) - size(a) || a.localeCompare(b)).slice(0, NAMED);
              assert.deepEqual(x.customers.map((c) => c.id), seen);
              assert.equal(x.customerCount, Object.keys(by).length);
              named += seen.length;
            }
          }
          for (const c of [...s.org, ...[...s.tech, ...s.area].flatMap((x) => x.customers)]) {
            const own = w.orgs.get(c.id);
            // As one org's page asks for it, from all of its threads.
            // eslint-disable-next-line no-await-in-loop
            const [usual] = (await orgMailDomains(env, c.id)).get(c.id) || [];
            assert.equal(c.name, (own && own.name) || c.id);
            assert.equal(c.icon, (own && own.icon) || usual || null);
            favicons += usual && !(own && own.icon) ? 1 : 0;
          }
        }
      }
      assert.ok(named > 20 && favicons > 20);
    });

    it(`finds the mail domains of a list of orgs as each one's own (inbox ${seed})`, async () => {
      const env = inbox(seed);
      const slugs = ['bulk', 'org0', 'org1', 'norow', 'merged', 'org1', null, 'nobody'];
      const each = new Map();
      for (const slug of new Set(slugs.filter(Boolean))) {
        // eslint-disable-next-line no-await-in-loop
        (await mailDomains(env, slug)).forEach((list, org) => each.set(org, list));
      }
      assert.ok(each.get('bulk').length > 1);
      assert.deepEqual(plain(await mailDomains(env, slugs)), plain(each));
      assert.equal((await mailDomains(env, [null])).size, 0);
    });
  }

  it('asks for mail domains once, of the customers it shows without an icon', async () => {
    const { env, asked } = watched(inbox(1));
    const s = await suggestFollows(env, INTERNAL, { now: NOW });
    const domains = asked.filter((a) => /JOIN identities i ON i\.source/.test(a.sql));
    assert.equal(domains.length, 1);
    const shown = [...s.org, ...[...s.tech, ...s.area].flatMap((x) => x.customers)]
      .map((c) => c.id);
    const of = JSON.parse(domains[0].binds[0]);
    assert.deepEqual(of.filter((slug) => !shown.includes(slug)), []);
    assert.equal(new Set(of).size, of.length);
    assert.ok(!of.includes('org5'), 'org5 has an icon');
  });

  it('reads no alert nobody answered, no thread of every time, and none three times', async () => {
    const e = inbox(1);
    const { env, asked } = watched(e);
    for (const me of [INTERNAL, OUTSIDE]) {
      forgetTrends();
      // eslint-disable-next-line no-await-in-loop
      await suggestFollows(env, me, { now: NOW });
    }
    const plan = [...new Set(asked.map((a) => a.sql))]
      .flatMap((sql) => e.DB.rows(`EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail));
    for (const by of [
      // The conversations of a time, and those of a channel since then, all of it in the index.
      /^SEARCH t USING COVERING INDEX threads_talk \(last_at>/,
      /^SEARCH t USING COVERING INDEX threads_channel_talk \(channel_id=\? AND source=\? AND last_at>/,
      // A customer's threads a person wrote in, and who outside Adobe did.
      /^SEARCH t USING INDEX threads_org_said \(org=/,
      /^SEARCH m USING INDEX messages_thread_outside \(thread=/,
    ]) {
      assert.ok(plan.some((d) => by.test(d)), String(by));
    }
    // No customer's every thread, and no tag's (`g`): `SCAN t` is the statement's own rows, and
    // `m` of a few teams' members.
    assert.deepEqual(plan.filter((d) => /INDEX threads_org \(|^SCAN (m|g|x|o|threads|messages)\b|^SCAN t USING/.test(d)
      && !/team_members/.test(d)), []);
    // The signals: who replied where, whose channels, with whom, and what is talked about.
    const first = asked.slice(0, asked.findIndex((a) => /FROM orgs/.test(a.sql)));
    assert.equal(first.filter((a) => /\bJOIN thread_tech g\b/.test(a.sql)).length, 3);
    assert.equal(first.filter((a) => /m\.person IN .* m\.at >= /.test(a.sql)).length, 3);
  });
});
