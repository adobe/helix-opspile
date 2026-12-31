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
import { dueDreams } from '../src/dreams.js';
import { sweepLabels } from '../src/label.js';
import { derivedDomains, forgetPartnerDomains, refreshDomainCounts } from '../src/partners.js';
import { UNASSIGNED } from '../src/rules.js';
import { SWEEP, sweepVectors } from '../src/vectors.js';
import { d1 } from './d1.js';

// Three cron queries that read every thread or message until December 2026, and now read what they
// need by an index (the migration scan_indexes): they find what they found. A fourth, the labels'
// sweep, by an index there was. Made-up data only.

const NOW = Date.parse('2026-12-30T12:05:00Z');
const HOUR = 3600000;
const iso = (ms) => new Date(ms).toISOString();

/** The queries as they were. */
const OLD = {
  dreams: `WITH latest AS (
      SELECT org, MAX(MAX(COALESCE(any_at, ''), COALESCE(last_at, ''))) AS at
      FROM threads WHERE kind = 'channel' AND org != '' GROUP BY org)
    SELECT l.org, l.at, k.entries FROM latest l
      JOIN knowledge_bases k ON k.kind = 'org' AND k.slug = l.org
    WHERE l.at <= ? AND l.at >= ? AND k.entries >= ?
      AND NOT EXISTS (SELECT 1 FROM kb_dreams d WHERE d.org = l.org
        AND (d.started_at >= l.at OR d.ended_at IS NULL))
    ORDER BY l.at`,
  // It said nothing of threads of the same moment, which SQLite gave in the order of their rows.
  vectors: `SELECT thread FROM threads
    WHERE (kind = 'channel' AND last_at IS NOT NULL AND any_at < ?1 AND imported = 0
      AND ((?3 AND (vectorized_through IS NULL OR vectorized_through != any_at))
        OR (?4 AND (indexed_through IS NULL OR indexed_through != any_at))))
      OR (?3 AND kind != 'channel' AND embedded IS NOT NULL)
    ORDER BY any_at DESC, rowid LIMIT ?2`,
  domains: `SELECT t.org, COALESCE(o.type, 'customer') AS type,
      o.name, LOWER(SUBSTR(i.email, INSTR(i.email, '@') + 1)) AS domain,
      COUNT(DISTINCT LOWER(i.email)) AS people, COUNT(DISTINCT m.thread) AS threads
    FROM messages m JOIN threads t ON t.thread = m.thread
    JOIN identities i ON i.source || ':' || i.tenant || ':' || i.user_id = +m.author_key
    LEFT JOIN orgs o ON o.slug = t.org
    WHERE m.staff = 0 AND m.deleted = 0 AND m.counted = 1 AND i.email LIKE '%_@_%'
      AND COALESCE(i.kind, 'person') = 'person' AND COALESCE(i.staff, 0) = 0
      AND COALESCE(o.type, 'customer') IN ('customer', 'partner')
      AND t.org != ?1 AND t.org NOT IN (SELECT slug FROM org_merges)
    GROUP BY t.org, domain`,
  // Nor did this one of threads of the same moment.
  labels: `SELECT t.thread FROM threads t
    LEFT JOIN labels l ON l.thread = t.thread
    WHERE t.kind = 'channel' AND t.last_at >= ? AND t.last_at < ? AND t.imported = 0
      AND (l.thread IS NULL OR l.labeled_through < t.last_at)
      AND EXISTS (SELECT 1 FROM messages m WHERE m.thread = t.thread AND m.deleted = 0)
      AND NOT EXISTS (SELECT 1 FROM dead_jobs d WHERE d.job = 'label:' || t.thread AND d.at > ?)
    ORDER BY t.last_at DESC, t.rowid LIMIT ?`,
};

/** The new queries, by what only they say. */
const NEW = {
  dreams: /WITH latest AS/,
  vectors: /^SELECT thread FROM threads/,
  domains: /WITH writers AS/,
  labels: /filed\(team\) AS/,
};

/** Numbers that look random and are the same in every run. */
function dice(seed) {
  let x = seed;
  return (n) => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return Math.floor((x / 2147483648) * n);
  };
}

/**
 * An inbox of `n` threads: of customers, partners, vendors, merged orgs, one without a row and the
 * unassigned; conversations, alerts and ignored ones, the import's too; of few moments, so that
 * many share one, or of none; behind on their vectors, their items, both or neither. Their
 * messages are of people outside and of staff, bots, accounts nobody knows and none, some deleted;
 * a few threads say that no person posted though one did, and a few messages have no thread.
 */
function inbox(seed, n = 500) {
  const DB = d1();
  const roll = dice(seed);
  const pick = (list) => list[roll(list.length)];
  const add = (table, row) => DB.sqlite.prepare(`INSERT INTO ${table}
    (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`)
    .run(...Object.values(row));
  const at = iso(NOW);
  const orgs = Array.from({ length: 40 }, (_, i) => `org${i}`);
  const types = ['customer', 'partner', 'customer', 'vendor', 'customer', 'internal', 'public'];
  orgs.slice(0, 36).forEach((slug, i) => add('orgs', {
    slug, name: i % 3 ? `Org ${i}` : null, type: types[i % 7], updated_at: at,
  }));
  ['org2', 'org39'].forEach((slug) => add('org_merges', { slug, into_slug: 'org0', merged_at: at }));
  orgs.slice(1).forEach((slug, i) => add('knowledge_bases', {
    repo: `kb-org-${slug}`,
    kind: i % 9 ? 'org' : 'team',
    slug,
    created_at: at,
    entries: [null, 4, 5, 60, 7][i % 5],
  }));
  add('knowledge_bases', {
    repo: 'kb-org-', kind: 'org', slug: '', created_at: at, entries: 9,
  });
  // Of eight days, a moment every twelve hours.
  const moment = () => iso(NOW - roll(17) * 12 * HOUR);
  for (let i = 0; i < 12; i += 1) {
    add('kb_dreams', {
      org: pick(orgs),
      team: 'helix',
      quiet_since: at,
      started_at: moment(),
      ended_at: roll(3) ? at : null,
    });
  }
  const people = Array.from({ length: 50 }, (_, i) => {
    const own = `org${i % 20}.example`;
    add('identities', {
      source: 'slack',
      tenant: 'E1',
      user_id: `U${i}`,
      kind: i % 11 ? 'person' : 'bot',
      // Two accounts of one address, in capitals too; free mail; none; one that is no address.
      email: [`p${i % 30}@${own}`, `P${i % 30}@${own.toUpperCase()}`, `p${i}@org1.example`,
        `p${i}@gmail.com`, null, 'no address', '@org3.example'][roll(7)],
      staff: [null, 0, 0, 1][roll(4)],
      fetched_at: at,
    });
    return `slack:E1:U${i}`;
  });
  for (let i = 0; i < n; i += 1) {
    const org = roll(12) ? pick(orgs) : pick([UNASSIGNED, '']);
    // The odd ones are quieter, or no customer would be quiet for long.
    const quiet = Number(org.slice(3)) % 2;
    const time = () => (quiet ? iso(NOW - (1 + roll(20)) * 12 * HOUR) : moment());
    const any = roll(9) ? time() : null;
    const through = () => pick([any, any, any, null, iso(NOW - 99 * HOUR)]);
    const thread = `slack:E1:C${i % 25}:${i}`;
    add('threads', {
      thread,
      source: 'slack',
      tenant: 'E1',
      channel_id: `C${i % 25}`,
      root_id: String(i),
      org,
      team: 'helix',
      kind: pick(['channel', 'channel', 'channel', 'alert', 'ignore']),
      path: `channels/${i}/`,
      last_at: roll(4) ? time() : null,
      any_at: any,
      imported: roll(5) ? 0 : 1,
      vectorized_through: through(),
      indexed_through: through(),
      embedded: roll(2) ? 'hash' : null,
      updated_at: at,
    });
    for (let k = roll(5); k > 0; k -= 1) {
      add('messages', {
        source: 'slack',
        tenant: 'E1',
        channel_id: `C${i % 25}`,
        id: `${i}.${k}`,
        thread: roll(30) ? thread : 'slack:E1:C1:gone',
        at: moment(),
        staff: roll(6) ? 0 : 1,
        counted: roll(6) ? 1 : 0,
        deleted: roll(9) ? 0 : 1,
        author_key: roll(12) ? pick(people) : pick([null, 'slack:E1:nobody']),
      });
    }
  }
  return DB;
}

/**
 * An inbox of `n` threads for the labels' sweep at NOW: of a few teams, one of them without a name
 * and none with a row of its own; last posted in at one of a few `moments`, so that many
 * share one, the two ends of the sweep's window and a millisecond either side among them, or never;
 * labeled up to that moment, before it, after it, up to '' or not at all; conversations, alerts
 * and ignored ones, the import's too; with messages, only deleted ones or none; and some with a
 * dead job, of their label or another's, within the day, a day old to the millisecond, or older.
 */
function unlabeled(seed, n = 600) {
  const DB = d1();
  const roll = dice(seed);
  const pick = (list) => list[roll(list.length)];
  const DAY = 24 * HOUR;
  const [first, end] = [NOW - 14 * DAY, NOW - HOUR];
  const moments = [first - DAY, first - 1, first, first + 1, end - 1, end, end + 1, NOW,
    ...Array.from({ length: 12 }, (_, i) => end - (i + 1) * DAY)];
  const run = (sql, ...args) => DB.sqlite.prepare(sql).run(...args);
  for (let i = 0; i < n; i += 1) {
    const thread = `slack:E1:C1:${i}`;
    const last = roll(9) ? pick(moments) : null;
    run(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, path,
        last_at, any_at, imported, updated_at)
      VALUES (?, 'slack', 'E1', 'C1', ?, 'org1', ?, ?, 'p', ?, ?, ?, ?)`, thread, String(i), pick(['', 'admin', 'helix', 'Helix', 'zeta', 'team é']), pick(['channel', 'channel', 'channel', 'channel', 'alert', 'ignore']), last && iso(last), iso(last || NOW), roll(8) ? 0 : 1, iso(NOW));
    const through = pick([undefined, null, last, last, last && last - 1, last && last - DAY,
      last && last + 1]);
    if (through !== undefined) {
      run(`INSERT INTO labels (thread, labeled_through, model, labeled_at)
        VALUES (?, ?, 'clef', ?)`, thread, through ? iso(through) : '', iso(NOW));
    }
    const deleted = pick([[0], [0], [0, 1], [1, 0, 0], [1], [1, 1], []]);
    deleted.forEach((d, k) => run(`INSERT INTO messages (source, tenant, channel_id, id, thread, at,
        deleted) VALUES ('slack', 'E1', 'C1', ?, ?, ?, ?)`, `${i}.${k}`, thread, iso(last || NOW), d));
    if (!roll(4)) {
      run('INSERT INTO dead_jobs (job, body, error, at) VALUES (?, \'{}\', \'down\', ?)', `${pick(['label', 'label', 'rethread'])}:${thread}`, iso(NOW - DAY + pick([-DAY, -1, 0, 1, HOUR])));
    }
  }
  return DB;
}

/** What `fn` asks `DB` that `pattern` matches: `[{ sql, args, results }]`. */
async function asked(DB, pattern, fn) {
  const list = [];
  const watch = (sql, s, args = []) => ({
    ...s,
    bind: (...a) => watch(sql, s.bind(...a), a),
    all: async () => {
      const r = await s.all();
      list.push({ sql, args, results: r.results });
      return r;
    },
  });
  await fn({
    ...DB,
    prepare: (sql) => (pattern.test(sql) ? watch(sql, DB.prepare(sql)) : DB.prepare(sql)),
  });
  return list;
}

const queue = () => {
  const queued = [];
  return {
    queued,
    send: async (body) => queued.push(body.label),
    sendBatch: async (l) => queued.push(...l.map((j) => j.body.vectorize)),
  };
};
const VECTORS = { CONTENT: {}, AI: {} };
const SEARCH = { SEARCH: {} };
const FRESH = { fresh: true };
const seeds = [1, 2, 3, 4, 5, 6];
// Some made-up inboxes, and one with nothing in it.
const inboxes = () => [...seeds.map((seed) => inbox(seed)), d1()];

describe('the cron\'s queries that read every thread and message', () => {
  it('find the customers due a dream they found, in their order', async () => {
    let [found, ties] = [0, 0];
    for (const DB of inboxes()) {
      // eslint-disable-next-line no-await-in-loop
      const [now] = await asked(DB, NEW.dreams, (db) => dueDreams({ DB: db }, NOW));
      assert.deepEqual(now.results, DB.rows(OLD.dreams, ...now.args));
      found += now.results.length;
      ties += now.results.length - new Set(now.results.map((r) => r.at)).size;
    }
    assert.ok(found > 20 && ties > 5, `${found} ${ties}`);
  });

  it('queue the threads behind they queued, as many, whatever is bound', async () => {
    let [full, alerts] = [0, 0];
    for (const DB of inboxes()) {
      for (const bound of [{ ...VECTORS, ...SEARCH }, VECTORS, SEARCH]) {
        // Of a few hours too: fewer than a run takes, those re-filed since among them.
        for (const now of [NOW + 10 * 60000, NOW - 7 * 24 * HOUR]) {
          const NORMALIZE = queue();
          // eslint-disable-next-line no-await-in-loop
          await sweepVectors({ DB, NORMALIZE, ...bound }, new Date(now));
          const old = DB.rows(
            OLD.vectors,
            iso(now - 5 * 60000),
            SWEEP,
            Number(Boolean(bound.CONTENT)),
            Number(Boolean(bound.SEARCH)),
          ).map((r) => r.thread);
          assert.deepEqual(NORMALIZE.queued, old);
          full += old.length === SWEEP ? 1 : 0;
          alerts += DB.rows(`SELECT 1 FROM threads WHERE kind != 'channel'
            AND thread IN (SELECT value FROM json_each(?))`, JSON.stringify(old)).length;
        }
      }
    }
    assert.ok(full > 5 && alerts > 20, `${full} ${alerts}`);
  });

  it('count the people and threads of each org\'s mail domains as they did', async () => {
    let [found, unsaid] = [0, 0];
    for (const DB of inboxes()) {
      const old = DB.rows(OLD.domains, UNASSIGNED);
      // eslint-disable-next-line no-await-in-loop
      await refreshDomainCounts({ DB }, NOW);
      assert.deepEqual(DB.rows('SELECT * FROM domain_counts ORDER BY org, domain'), old);
      // And as a request without the cron's counts reads them, in the same order.
      forgetPartnerDomains();
      // eslint-disable-next-line no-await-in-loop
      const [live] = await asked(DB, NEW.domains, (db) => derivedDomains({ DB: db }, FRESH));
      assert.deepEqual(live.results, old);
      found += old.length;
      unsaid += DB.rows(`SELECT DISTINCT t.thread FROM threads t JOIN messages m ON m.thread = t.thread
        WHERE t.last_at IS NULL AND m.counted = 1 AND m.deleted = 0 AND m.staff = 0`).length;
    }
    forgetPartnerDomains();
    assert.ok(found > 100 && unsaid > 20, `${found} ${unsaid}`);
  });

  it('send out the threads whose label is behind that they sent, in their order', async () => {
    let [full, few, ties] = [0, 0, 0];
    // A big inbox has more than a run takes, a small one fewer.
    for (const DB of [...seeds.map((seed) => unlabeled(seed)),
      ...seeds.map((seed) => unlabeled(seed, 100)), d1()]) {
      const NORMALIZE = queue();
      // eslint-disable-next-line no-await-in-loop
      const [now] = await asked(DB, NEW.labels, (db) => sweepLabels({
        DB: db, NORMALIZE, AI: {},
      }, new Date(NOW)));
      const old = DB.rows(OLD.labels, ...now.args).map((r) => r.thread);
      assert.deepEqual(NORMALIZE.queued, old);
      const limit = now.args.at(-1);
      full += old.length === limit ? 1 : 0;
      few += old.length > 0 && old.length < limit ? 1 : 0;
      // The last it takes and the first it leaves are of the same moment.
      const next = DB.rows(OLD.labels, ...now.args.slice(0, -1), limit + 1);
      const at = (r) => DB.rows('SELECT last_at FROM threads WHERE thread = ?', r.thread)[0].last_at;
      ties += next.length > limit && at(next[limit]) === at(next[limit - 1]) ? 1 : 0;
    }
    assert.ok(full > 3 && few > 3 && ties > 3, `${full} ${few} ${ties}`);
  });

  it('read an index each, never the threads or the messages themselves', async () => {
    const DB = inbox(1, 20);
    const planOf = async (pattern, fn) => {
      const list = [];
      await fn({
        ...DB,
        prepare: (sql) => {
          if (pattern.test(sql)) {
            list.push(sql);
          }
          return DB.prepare(sql);
        },
      });
      assert.equal(list.length, 1);
      const numbers = (list[0].match(/\?\d/g) || []).map((p) => Number(p.slice(1)));
      const args = Array(Math.max(0, ...numbers) || list[0].split('?').length - 1).fill(1);
      return DB.rows(`EXPLAIN QUERY PLAN ${list[0]}`, ...args).map((r) => r.detail)
        .filter((d) => /^(SCAN|SEARCH) (t|n|m|threads|messages)\b/.test(d));
    };
    assert.deepEqual(await planOf(NEW.dreams, (db) => dueDreams({ DB: db }, NOW)), [
      'SEARCH t USING INDEX threads_org_active (org=?)',
    ]);
    assert.deepEqual(await planOf(NEW.vectors, (db) => sweepVectors({
      DB: db, NORMALIZE: queue(), ...VECTORS, ...SEARCH,
    }, new Date(NOW))), ['SCAN threads USING INDEX threads_behind']);
    assert.deepEqual(await planOf(NEW.domains, (db) => refreshDomainCounts({ DB: db }, NOW)), [
      'SCAN messages USING INDEX messages_outside',
      'SEARCH m USING INDEX messages_outside (author_key=?)',
      'SEARCH threads USING INDEX threads_said (thread=?)',
      // Only for a thread that says no person posted in it.
      'SEARCH threads USING INDEX sqlite_autoindex_threads_1 (thread=?)',
    ]);
    const labels = await planOf(NEW.labels, (db) => sweepLabels({
      DB: db, NORMALIZE: queue(), AI: {},
    }, new Date(NOW)));
    assert.deepEqual(labels.filter((d) => !/^SEARCH m\b/.test(d)), [
      // The teams that threads are filed under, one search each.
      'SEARCH threads USING COVERING INDEX threads_team',
      'SEARCH n USING COVERING INDEX threads_team (team>?)',
      // And each one's threads of the window.
      'SEARCH t USING INDEX threads_team (team=? AND last_at>? AND last_at<?)',
    ]);
  });

  it('leave every other query its plan: their indexes are only for them', () => {
    const DB = d1();
    const plan = (sql) => DB.rows(`EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail).join('\n');
    // As the portal's status reads the last days' messages: by their time, not channel by channel.
    assert.match(plan(`SELECT x.at FROM messages x JOIN threads t ON t.thread = x.thread
      WHERE x.at >= '2026-12-01' AND x.counted = 1 AND x.deleted = 0 AND t.kind = 'channel'`), /^SEARCH x USING INDEX messages_at/);
    const own = /threads_org_active|threads_behind|messages_outside|threads_said/;
    for (const sql of [
      "SELECT thread FROM threads WHERE org = 'org1' AND kind = 'channel'",
      "SELECT title FROM threads WHERE kind = 'channel' AND last_at IS NOT NULL",
      "SELECT title FROM messages WHERE author_key = 'slack:E1:U1' AND staff = 0 AND deleted = 0 AND counted = 1",
    ]) {
      assert.doesNotMatch(plan(sql), own);
    }
  });

  it('cost an alert no write: it is in none of their indexes', () => {
    const DB = inbox(1);
    const { sqlite } = DB;
    const entries = () => ['threads_org_active', 'threads_behind', 'threads_said'].map((name) => {
      const { sql } = sqlite.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name);
      return sqlite.prepare(`SELECT COUNT(*) AS n FROM threads WHERE ${sql.slice(sql.indexOf('WHERE ') + 6)}`).get().n;
    });
    const was = entries();
    assert.ok(was.every((n) => n > 20), String(was));
    sqlite.exec(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
      path, any_at, updated_at) VALUES ('slack:E1:C1:new', 'slack', 'E1', 'C1', 'new', 'org1', 'helix',
      'alert', 'p', '${iso(NOW)}', '${iso(NOW)}')`);
    assert.deepEqual(entries(), was);
  });
});
