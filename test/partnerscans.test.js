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
import { api } from '../src/api.js';
import { pacedDatabase, QUIET_MS, WINDOW_MS } from '../src/d1pace.js';
import { scanDatabase } from '../src/d1session.js';
import { orgDomain } from '../src/favicons.js';
import { facts, forgetFacts, mailDomains } from '../src/orgmerge.js';
import {
  forgetEvidence, PAIRS_MAX_MS, PAIRS_STALE_MS, refreshPartners, sweepPartners,
} from '../src/orgpartners.js';
import { forgetPartnerDomains, refreshDomainCounts } from '../src/partners.js';
import { UNASSIGNED } from '../src/rules.js';
import { d1 } from './d1.js';
import { quiet } from './fakes.js';

// The scans behind the partner pairs and the duplicate customers: what they find, how they are
// spread, and how often. Made-up orgs, people and channels only.

const STAFF = 'staff.example';
const BUSY = 'D1_ERROR: D1 DB is overloaded. Too many resources consumed.';
const BOOKMARK = '00000085-0000024d-00000001-0123456789abcdef';
const MINUTE = 60000;
const HOUR = 60 * MINUTE;

/** Numbers that look random and are the same in every run. */
function dice(seed) {
  let x = seed;
  return (n) => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return Math.floor((x / 2147483648) * n);
  };
}

/**
 * An inbox of orgs of every type, merged and unassigned ones, whose people write from their own,
 * a partner's, free, staff and no mail domains, in capitals too, in channels of several orgs,
 * archived and unknown ones.
 */
function inbox(seed = 1) {
  const DB = d1({
    teams: [{ slug: 'admin', name: 'Admin' }],
    people: [{
      id: 1, email: `ada@${STAFF}`, name: 'Ada', staff: 1, teams: ['admin'],
    }],
  });
  const roll = dice(seed);
  const add = (table, row) => DB.sqlite.prepare(`INSERT OR IGNORE INTO ${table}
    (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`)
    .run(...Object.values(row));
  const at = (i) => new Date(Date.parse('2026-08-01') + i * 3 * HOUR).toISOString();
  const types = ['customer', 'customer', 'customer', 'partner', 'vendor', 'internal', 'public'];
  const orgs = Array.from({ length: 14 }, (_, i) => `org${i}`);
  // The last two have threads and no row.
  orgs.slice(0, 12).forEach((slug, i) => add('orgs', {
    slug, name: i % 3 ? `Org ${i}` : null, type: types[i % types.length], updated_at: at(0),
  }));
  add('orgs', { slug: 'quiet', type: 'partner', updated_at: at(0) });
  add('org_merges', { slug: 'org11', into_slug: 'org0', merged_at: at(0) });
  const channels = Array.from({ length: 30 }, (_, i) => ({
    source: i % 5 ? 'slack' : 'teams', tenant: i % 7 ? 'E1' : 'E2', channel_id: `C${i}`,
  }));
  channels.forEach((c, i) => i % 9 !== 8 && add('channels', {
    ...c,
    name: `aem-${orgs[i % 14]}`,
    group_id: `G${i % 6}`,
    connected: i % 4 ? JSON.stringify([`T${i % 5}`]) : 'not json',
    topic: i % 3 ? null : 'Sites',
    archived_at: i % 10 === 3 ? at(1) : null,
    fetched_at: at(0),
  }));
  const people = Array.from({ length: 60 }, (_, i) => {
    const c = { source: i % 6 ? 'slack' : 'teams', tenant: i % 8 ? 'E1' : 'E2', user_id: `U${i}` };
    const own = `org${i % 12}.example`;
    const mail = [`p${i}@${own}`, `P${i}@${own.toUpperCase()}`, `p${i}@org3.example`,
      `p${i}@gmail.com`, `p${i}@${STAFF}`, null, 'no address'][roll(7)];
    add('identities', {
      ...c, kind: i % 11 ? 'person' : 'bot', email: mail, staff: i % 13 ? 0 : 1, fetched_at: at(0),
    });
    return { ...c, mail };
  });
  for (let i = 0; i < 260; i += 1) {
    const c = channels[roll(30)];
    const thread = `${c.source}:${c.tenant}:${c.channel_id}:${i}`;
    // A channel's threads may be of several orgs: a re-filing under way.
    const usual = Number(c.channel_id.slice(1)) + (roll(5) ? 0 : 3);
    const org = roll(12) ? orgs[usual % 14] : UNASSIGNED;
    add('threads', {
      thread,
      ...c,
      root_id: String(i),
      org,
      team: 'helix',
      kind: roll(3) ? 'channel' : 'alerts',
      path: `channels/${org}/${i}/`,
      last_at: roll(3) ? at(roll(900)) : null,
      any_at: roll(8) ? at(roll(900)) : null,
      updated_at: at(0),
    });
    for (let k = roll(5); k >= 0; k -= 1) {
      const p = people[roll(60)];
      add('messages', {
        ...c,
        id: `${i}.${k}`,
        thread,
        at: at(roll(900)),
        staff: roll(6) ? 0 : 1,
        counted: roll(6) ? 1 : 0,
        deleted: roll(9) ? 0 : 1,
        author_key: roll(20) ? `${p.source}:${p.tenant}:${p.user_id}` : null,
      });
    }
    add('facts', {
      thread, source: 'rule', field: 'site', value: `own${roll(9)}/www`,
    });
    add('facts', {
      thread, source: 'rule', field: 'ticket', value: `ACME-${roll(200)}`,
    });
  }
  for (let i = 0; i < 240; i += 1) {
    const c = channels[roll(30)];
    const p = people[roll(60)];
    add('channel_members', { ...c, user_id: p.user_id, email: roll(6) ? p.mail : null });
  }
  return { DB, STAFF_DOMAINS: STAFF, PUBLIC_ORIGIN: 'https://inbox.example' };
}

/** The queries as they were, a scan each (until December 2026), and what was made of them. */
function before({ DB, ...env }) {
  const co = 'SELECT DISTINCT source, tenant, channel_id, org FROM threads WHERE org != ?';
  const posts = `FROM messages m JOIN threads t ON t.thread = m.thread
    JOIN identities i ON i.source || ':' || i.tenant || ':' || i.user_id = +m.author_key
    WHERE m.staff = 0 AND m.deleted = 0 AND m.counted = 1 AND i.email LIKE '%_@_%'`;
  const domain = "LOWER(SUBSTR(i.email, INSTR(i.email, '@') + 1)) AS domain";
  const om = `WITH co AS (${co}), om AS (SELECT DISTINCT co.org,
        COALESCE(LOWER(m.email), m.source || ':' || m.tenant || ':' || m.user_id) AS who
      FROM channel_members m JOIN co ON co.source = m.source AND co.tenant = m.tenant
        AND co.channel_id = m.channel_id
      WHERE m.email IS NULL OR LOWER(SUBSTR(m.email, INSTR(m.email, '@') + 1)) != '${STAFF}'),
    own AS (SELECT who FROM om GROUP BY who HAVING COUNT(*) <= 6)`;
  return {
    orgs: DB.rows(`SELECT s.slug, o.name, COALESCE(o.type, 'customer') AS type, o.icon
      FROM (SELECT slug FROM orgs UNION SELECT DISTINCT org FROM threads
        UNION SELECT slug FROM knowledge_bases WHERE kind = 'org') s
      LEFT JOIN orgs o ON o.slug = s.slug
      WHERE s.slug != ? AND s.slug NOT IN (SELECT slug FROM org_merges)`, UNASSIGNED),
    counts: DB.rows(`SELECT org, COUNT(*) AS threads, MAX(COALESCE(last_at, any_at)) AS latest
      FROM threads GROUP BY org`),
    channels: DB.rows(`SELECT c.source, c.tenant, c.channel_id, c.topic, t.org, COUNT(*) AS threads
      FROM threads t JOIN channels c ON c.source = t.source AND c.tenant = t.tenant
        AND c.channel_id = t.channel_id
      WHERE c.archived_at IS NULL AND t.org != ?
      GROUP BY c.source, c.tenant, c.channel_id, t.org ORDER BY threads DESC`, UNASSIGNED),
    mail: DB.rows(`SELECT t.org, ${domain}, COUNT(DISTINCT m.thread || ' ' || m.author_key) AS n
      ${posts} GROUP BY t.org, domain ORDER BY t.org, n DESC, domain`)
      .filter((r) => orgDomain(env, r.domain)),
    posters: DB.rows(`SELECT t.org, ${domain}, COUNT(DISTINCT m.thread) AS threads,
        COUNT(DISTINCT m.author_key) AS people, MIN(m.at) AS first, MAX(m.at) AS last
      ${posts} AND t.org != ? GROUP BY t.org, domain`, UNASSIGNED)
      .filter((r) => orgDomain(env, r.domain)),
    members: DB.rows(`WITH co AS (${co})
      SELECT co.org, LOWER(SUBSTR(m.email, INSTR(m.email, '@') + 1)) AS domain,
        COUNT(DISTINCT LOWER(m.email)) AS people
      FROM channel_members m JOIN co ON co.source = m.source AND co.tenant = m.tenant
        AND co.channel_id = m.channel_id
      WHERE m.email LIKE '%_@_%' GROUP BY co.org, domain`, UNASSIGNED),
    sizes: DB.rows(`${om} SELECT org, COUNT(*) AS n FROM om WHERE who IN (SELECT who FROM own)
      GROUP BY org`, UNASSIGNED),
    shared: DB.rows(`${om} SELECT a.org AS a, b.org AS b, COUNT(*) AS n FROM om a
      JOIN om b ON b.who = a.who AND a.org < b.org
      WHERE a.who IN (SELECT who FROM own) GROUP BY a.org, b.org`, UNASSIGNED),
  };
}

/** `list` as a map of lists by `key`. */
const grouped = (list, key, value) => {
  const by = new Map();
  for (const r of list) {
    by.set(r[key], [...(by.get(r[key]) || []), value(r)]);
  }
  return by;
};
const sorted = (map) => new Map([...map].sort(([a], [b]) => (a < b ? -1 : 1)));

beforeEach(() => {
  forgetFacts();
  forgetEvidence();
  forgetPartnerDomains();
});

describe('the scans of messages and threads, one of each', () => {
  it('find what a scan for every question found, in the same order', async () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const e = inbox(seed);
      const was = before(e);
      // Something of everything, or it would show nothing.
      for (const [name, list] of Object.entries(was)) {
        assert.ok(list.length > 3, `${name} of ${seed}`);
      }
      forgetFacts();
      // eslint-disable-next-line no-await-in-loop
      const f = await facts(e);
      const mail = grouped(was.mail, 'org', (r) => r.domain);
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(sorted(await mailDomains(e)), mail);
      const counts = new Map(was.counts.map((r) => [r.org, r]));
      const channels = grouped(
        was.channels,
        'org',
        (c) => [c.source, c.tenant, c.channel_id, c.topic, c.threads],
      );
      const channelOf = (c) => [c.source, c.tenant, c.channelId, c.topic, c.threads];
      assert.deepEqual([...f.orgs.values()].map((o) => ({
        ...o, channels: o.channels.map(channelOf),
      })), was.orgs.map((o) => ({
        ...o,
        channels: channels.get(o.slug) || [],
        domains: (mail.get(o.slug) || []).slice(0, 3),
        threads: counts.get(o.slug)?.threads || 0,
        latest: counts.get(o.slug)?.latest || null,
      })));
      const n = new Map(was.mail.map((r) => [`${r.org} ${r.domain}`, r.n]));
      assert.deepEqual(
        f.posted.filter((r) => r.org !== UNASSIGNED),
        was.posters.map((r) => ({ ...r, n: n.get(`${r.org} ${r.domain}`) })),
      );
      const members = grouped(was.members, 'org', (r) => [r.domain, r.people]);
      assert.deepEqual(new Map([...f.memberDomains].map(([org, m]) => [org, [...m]])), members);
      assert.deepEqual(f.members.size, new Map(was.sizes.map((r) => [r.org, r.n])));
      assert.deepEqual(f.members.shared, new Map(was.shared.map((r) => [`${r.a}:${r.b}`, r.n])));
    }
  });

  it('are one of the messages and one of the threads for a run of the partner pairs', async () => {
    const e = inbox();
    const asked = [];
    const { prepare } = e.DB;
    e.DB.prepare = (sql) => {
      asked.push(sql);
      return prepare(sql);
    };
    await refreshPartners(e);
    const all = (pattern) => asked.filter((sql) => pattern.test(sql)).length;
    assert.equal(all(/FROM messages m JOIN threads t[^?]*GROUP BY t\.org, domain$/), 1);
    assert.equal(all(/FROM threads (NOT INDEXED )?(WHERE org != \?\d\)|GROUP BY)|DISTINCT org FROM threads/), 1);
    assert.equal(all(/channel_members/), 1);
  });
});

/**
 * `db` on a clock of its own: every read takes `ms(sql)` of D1's time, and says so as D1 does.
 * `ran` is what ran and when, `most` how many at once.
 */
function timed(db, ms) {
  let now = 0;
  const w = { ran: [], most: 0, clock: () => now };
  w.pause = async (n) => {
    now += n;
  };
  let open = 0;
  const statement = (sql, s) => ({
    ...s,
    bind: (...args) => statement(sql, s.bind(...args)),
    all: async () => {
      open += 1;
      w.most = Math.max(w.most, open);
      const start = now;
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      now += ms(sql);
      open -= 1;
      const r = await s.all();
      w.ran.push({ sql, start, end: now });
      return { ...r, meta: { duration: ms(sql) } };
    },
  });
  w.db = { ...db, prepare: (sql) => statement(sql, db.prepare(sql)) };
  return w;
}

/** The most D1 time any ten seconds hold of `ran`. */
const busiest = (ran) => Math.max(...ran.map(({ end }) => ran.reduce((n, r) => n
  + Math.max(0, Math.min(r.end, end) - Math.max(r.start, end - WINDOW_MS)), 0)));

describe('a job whose scans add up', () => {
  const plain = { prepare: (sql) => ({ sql, all: async () => ({ results: [{ sql }] }) }) };

  it('sends one at a time, the next once the window has room', async () => {
    const cost = { big: 1400, small: 100 };
    const w = timed(plain, (sql) => cost[sql]);
    const { db, stats } = pacedDatabase(w.db, { clock: w.clock, pause: w.pause });
    const list = ['small', 'small', 'big', 'small', 'big', 'big'];
    const answers = await Promise.all(list.map((sql) => db.prepare(sql).all()));
    assert.deepEqual(answers.map((r) => r.results[0].sql), list);
    assert.equal(w.most, 1);
    assert.deepEqual(w.ran.map((r) => r.start), [0, 100, 200, 11600, 11700, 23100]);
    assert.ok(busiest(w.ran) <= cost.big + QUIET_MS);
    assert.deepEqual(stats, {
      queries: 6, ms: 4500, max: 1400, replica: 0,
    });
  });

  it('sends nothing more once one failed', async () => {
    let sent = 0;
    const { db } = pacedDatabase({
      prepare: () => ({
        all: async () => {
          sent += 1;
          throw new Error(BUSY);
        },
      }),
    });
    const all = await Promise.allSettled([1, 2, 3].map(() => db.prepare('SELECT 1').all()));
    assert.ok(all.every((r) => r.status === 'rejected' && r.reason.message === BUSY));
    assert.equal(sent, 1);
  });

  it('is the partner pairs: no two scans at once, a second and a half in any ten, done in 80 s', async () => {
    const e = inbox();
    // The domains' counts are there, as `domainCounts` leaves them (src/partners.js).
    await refreshDomainCounts(e);
    // As the scans were measured in production, the merged ones as their costliest part.
    const w = timed(e.DB, (sql) => {
      if (/FROM messages m/.test(sql)) {
        return 1400;
      }
      if (/FROM threads NOT INDEXED/.test(sql)) {
        return 600;
      }
      return /channel_members|FROM facts|FROM threads t/.test(sql) ? 400 : 5;
    });
    const r = await refreshPartners({ ...e, DB: w.db }, {
      pace: { clock: w.clock, pause: w.pause },
    });
    assert.ok(r.pairs > 0);
    assert.equal(r.d1.max, 1400);
    const scans = w.ran.filter((x) => x.end - x.start > QUIET_MS);
    assert.equal(scans.length, 6);
    scans.forEach((s, i) => assert.ok(i === 0 || s.start >= scans[i - 1].end + WINDOW_MS));
    assert.ok(busiest(scans) <= 1500, String(busiest(scans)));
    assert.ok(w.clock() <= 80000, String(w.clock()));
  });

  it('reads a copy of the database for its scans, and decides and writes by the primary', async () => {
    const e = inbox();
    const sessions = [];
    const primary = [];
    const log = (list) => (sql) => {
      list.push(sql);
      return e.DB.prepare(sql);
    };
    const DB = {
      ...e.DB,
      prepare: log(primary),
      withSession: (constraint) => {
        const s = { constraint, asked: [], getBookmark: () => BOOKMARK };
        sessions.push(s);
        return Object.assign(s, { prepare: log(s.asked) });
      },
    };
    // Without read replication there is no copy to read.
    assert.equal(await scanDatabase({ DB }), DB);
    assert.equal(sessions.length, 0);
    await refreshPartners({ ...e, DB, D1_READ_REPLICAS: '1' });
    // At least as new as the primary was when the run began.
    assert.deepEqual(sessions.map((s) => s.constraint), [
      'first-primary', BOOKMARK,
    ]);
    const [, copy] = sessions;
    assert.ok(copy.asked.some((sql) => /FROM messages m/.test(sql)));
    assert.ok(copy.asked.every((sql) => !/INSERT|UPDATE|DELETE|org_partners/.test(sql)));
    assert.ok(primary.some((sql) => /SELECT \* FROM org_partners/.test(sql)));
    assert.ok(primary.some((sql) => /INSERT INTO org_partners/.test(sql)));
    assert.ok(primary.every((sql) => !/FROM messages m JOIN threads t ON|FROM threads NOT/.test(sql)
      || /COUNT\(DISTINCT LOWER\(i\.email\)\)/.test(sql)));
  });
});

describe('the partner pairs\' hour', () => {
  const at = (e) => e.DB.rows("SELECT at FROM profile_snapshots WHERE kind = 'partners'")[0]?.at;
  const T0 = Date.parse('2026-12-14T10:00:39Z');
  /** Makes D1 turn away every scan of the messages until the function returned is called. */
  const overload = (e) => {
    const { prepare } = e.DB;
    e.DB.prepare = (sql) => {
      if (/FROM messages m JOIN threads/.test(sql)) {
        throw new Error(BUSY);
      }
      return prepare(sql);
    };
    return () => Object.assign(e.DB, { prepare });
  };

  it('asks nothing while the list kept is young, and works again an hour after', async () => {
    const e = inbox();
    assert.ok((await sweepPartners(e, T0)).pairs > 0);
    assert.equal(at(e), T0);
    const heal = overload(e);
    for (const min of [20, 40]) {
      // eslint-disable-next-line no-await-in-loop
      const r = await sweepPartners(e, T0 + min * MINUTE);
      assert.deepEqual(r, { fresh: new Date(T0).toISOString() });
    }
    heal();
    assert.ok((await sweepPartners(e, T0 + HOUR)).pairs > 0);
    assert.equal(at(e), T0 + HOUR);
    // The tick an hour on finds it old enough, though the trigger came a little early.
    assert.ok(PAIRS_STALE_MS > 40 * MINUTE + 4 * MINUTE && PAIRS_STALE_MS < HOUR - 5 * MINUTE);
  });

  it('tries again on the next tick after a run that failed, not an hour later', async () => {
    const e = inbox();
    await sweepPartners(e, T0);
    const heal = overload(e);
    await assert.rejects(sweepPartners(e, T0 + HOUR), /overloaded/);
    assert.equal(at(e), T0);
    heal();
    assert.ok((await sweepPartners(e, T0 + HOUR + 20 * MINUTE)).pairs > 0);
    assert.equal(at(e), T0 + HOUR + 20 * MINUTE);
  });

  it('counts a run without the partner domains as none', async () => {
    const e = inbox();
    const { prepare } = e.DB;
    e.DB.prepare = (sql) => {
      if (/COUNT\(DISTINCT LOWER\(i\.email\)\)/.test(sql)) {
        throw new Error(BUSY);
      }
      return prepare(sql);
    };
    assert.deepEqual(await quiet(() => sweepPartners(e, T0)), { skipped: true });
    e.DB.prepare = prepare;
    forgetPartnerDomains();
    assert.ok((await sweepPartners(e, T0 + 20 * MINUTE)).pairs > 0);
  });

  it('keeps the page off the scans while the cron failed a few times, and only then', async () => {
    const e = inbox();
    const page = async () => {
      const url = new URL('https://inbox.example/api/admin/org-partners');
      const viewer = { id: 1, email: `ada@${STAFF}`, teams: [{ slug: 'admin' }] };
      return api(new Request(url), e, url, { viewer });
    };
    await sweepPartners(e, Date.now() - 3 * HOUR);
    const heal = overload(e);
    const res = await page();
    assert.equal(res.status, 200);
    assert.ok((await res.json()).pairs.length > 0);
    heal();
    e.DB.sqlite.prepare("UPDATE profile_snapshots SET at = ? WHERE kind = 'partners'")
      .run(Date.now() - PAIRS_MAX_MS - 1);
    assert.equal((await page()).status, 200);
    assert.ok(Date.now() - at(e) < MINUTE);
  });

  it('keeps a decision the admin team made while it ran', async () => {
    const e = inbox();
    await sweepPartners(e, T0);
    const [{ customer, partner }] = e.DB.rows('SELECT customer, partner FROM org_partners');
    // Decided during the last scan, and what paired them is gone: undecided, its row would go too.
    const { prepare } = e.DB;
    e.DB.prepare = (sql) => {
      if (/FROM facts f/.test(sql)) {
        e.DB.prepare = prepare;
        e.DB.sqlite.prepare(`UPDATE org_partners SET confirmed_by = 'ada', confirmed_at = '2026-12-14'
          WHERE customer = ? AND partner = ?`).run(customer, partner);
      }
      return prepare(sql);
    };
    e.DB.sqlite.exec('DELETE FROM messages; DELETE FROM channel_members; DELETE FROM channels');
    await sweepPartners(e, T0 + HOUR);
    const [row] = e.DB.rows(`SELECT confirmed_by FROM org_partners WHERE customer = ?
      AND partner = ?`, customer, partner);
    assert.deepEqual(row, { confirmed_by: 'ada' });
    const [stored] = e.DB.rows("SELECT numbers FROM profile_snapshots WHERE kind = 'partners'");
    assert.ok(JSON.parse(stored.numbers).pairs
      .find((x) => x.customer === customer && x.partner === partner).confirmed);
  });
});
