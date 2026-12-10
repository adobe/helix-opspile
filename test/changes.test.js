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
import { afterEach, describe, it } from 'node:test';
import {
  aemstatusRows, changesAround, changesTable, fastlyRows, feedSources, queryChanges, readQuery,
  recentChanges, windowOf,
} from '../src/changes.js';

// Made-up services, incidents and events only.
const NOW = new Date('2026-12-10T12:00:00.000Z');
const CH = {
  CHANGES_CLICKHOUSE_URL: 'https://ch.example:8443/',
  CHANGES_CLICKHOUSE_USER: 'reader',
  CHANGES_CLICKHOUSE_PASSWORD: 'secret',
  CHANGES_CLICKHOUSE_DATABASE: 'logs',
};
const STATUS = [
  {
    code: 'AEM-one', name: 'Publishing slow', message: 'Publishing was slow.', startTime: '2026-12-08T10:00:00Z', endTime: '2026-12-08T11:00:00Z', impactedService: 'publishing',
  },
  {
    code: 'AEM-old', name: 'Long ago', message: 'Old.', startTime: '2026-10-01T10:00:00Z', endTime: '2026-10-01T11:00:00Z', impactedService: 'delivery',
  },
];
const EVENTS = [
  {
    id: 'e1',
    attributes: {
      event_type: 'tls.activation.update', created_at: '2026-12-09T15:41:43Z', description: 'TLS activation updated', metadata: { tls_hostname: '*.example.page' },
    },
  },
  { id: 'e2', attributes: { event_type: 'user.login', created_at: '2026-12-09T16:00:00Z', description: 'login' } },
];

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A fetch that answers the status page, Fastly and ClickHouse, and keeps what it was asked. */
function fakeFetch({
  status = STATUS, fastly = EVENTS, ch = [], failing = [],
} = {}) {
  const asked = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    asked.push({ url: u, init });
    const fail = failing.find((f) => u.includes(f));
    if (fail) {
      return new Response('down', { status: 503 });
    }
    if (u.includes('/incidents/index.json')) {
      return Response.json(status);
    }
    if (u.startsWith('https://api.fastly.com/events')) {
      return Response.json({ data: fastly });
    }
    if (u.startsWith(CH.CHANGES_CLICKHOUSE_URL)) {
      const meta = ch.length ? Object.keys(ch[0]).map((name) => ({ name })) : [];
      return Response.json({ data: ch, meta });
    }
    return new Response('?', { status: 404 });
  };
  return asked;
}

describe('the change feed', () => {
  it('has the backends that are set up: the status page by default, ClickHouse and Fastly with their settings', () => {
    assert.deepEqual(feedSources({}), ['aemstatus']);
    assert.deepEqual(feedSources({ AEMSTATUS_ORIGIN: 'off' }), []);
    assert.deepEqual(feedSources({ ...CH, FASTLY_EVENTS_TOKEN: 't', FASTLY_CUSTOMER_ID: 'c' }), ['clickhouse', 'aemstatus', 'fastly']);
  });

  it('reads a window of at most 60 days, the last 7 by default', () => {
    assert.deepEqual(windowOf({}, NOW), { since: '2026-12-03T12:00:00.000Z', until: NOW.toISOString() });
    const long = windowOf({ since: '2026-01-01T00:00:00Z' }, NOW);
    assert.equal(long.since, '2026-10-11T12:00:00.000Z');
  });

  it('shapes the status page\'s incidents and Fastly\'s events as changes, those that overlap the window', () => {
    const w = { since: '2026-12-01T00:00:00.000Z', until: NOW.toISOString() };
    const rows = aemstatusRows(STATUS, w);
    assert.deepEqual(rows.map((r) => r.ref), ['AEM-one']);
    assert.match(rows[0].url, /details\.html\?incident=AEM-one$/);
    // Only the kinds worth a change: a login is none.
    assert.deepEqual(fastlyRows(EVENTS).map((r) => r.kind), ['tls.activation.update']);
  });

  it('lists the changes newest first, and names a backend that failed instead of saying nothing changed', async () => {
    fakeFetch({ failing: ['api.fastly.com'] });
    const res = await recentChanges({ FASTLY_EVENTS_TOKEN: 't', FASTLY_CUSTOMER_ID: 'c' }, {}, NOW);
    assert.deepEqual(res.changes.map((c) => c.ref), ['AEM-one']);
    assert.deepEqual(res.errors.map((e) => e.source), ['fastly']);
    const narrowed = await recentChanges({}, { query: 'nothing like it' }, NOW);
    assert.equal(narrowed.changes.length, 0);
  });

  it('runs one SELECT only, nothing that writes or reaches elsewhere', () => {
    assert.equal(readQuery('SELECT * FROM changes').sql, 'SELECT * FROM changes');
    assert.equal(readQuery("SELECT 'a;b' FROM changes;").sql, "SELECT 'a;b' FROM changes");
    assert.ok(readQuery('SELECT 1; DROP TABLE x').error);
    assert.ok(readQuery('INSERT INTO x SELECT 1').error);
    assert.ok(readQuery("SELECT * FROM url('https://elsewhere.example/', JSONEachRow)").error);
    assert.ok(readQuery("SELECT * FROM s3('bucket')").error);
    assert.ok(readQuery('').error);
    // Its own SETTINGS would lift the feed's limits.
    assert.ok(readQuery('SELECT * FROM changes SETTINGS max_result_rows = 0').error);
    assert.ok(readQuery('SELECT * FROM changes settings\n  max_execution_time=600').error);
    for (const q of ['SELECT * FROM changes SETTINGS `max_result_rows` = 0',
      'SELECT * FROM changes SETTINGS "max_execution_time" = 600',
      'SELECT * FROM changes SETTINGS/**/max_result_rows=0',
      'SELECT * FROM changes SETTINGS max_result_rows/**/=0',
      'SELECT * FROM changes SETTINGS -- a comment\n max_result_rows = 0',
      // A comment's start in a quoted name, or a quote in a comment, hides nothing.
      'SELECT 1 AS "x#" FROM changes SETTINGS max_execution_time = 600',
      'SELECT 1 AS `x--` FROM changes SETTINGS max_result_rows = 0',
      "SELECT 1 AS 'a#b' FROM changes SETTINGS max_result_rows = 0",
      'SELECT 1 /* " */ FROM changes SETTINGS max_result_rows = 0',
      'SELECT * FROM url/**/(\'https://elsewhere.example/\', JSONEachRow)',
      // A quote in a heredoc literal, or one left open.
      "SELECT $$'$$ AS a FROM changes SETTINGS max_result_rows = 0",
      "SELECT $t$'$t$ AS a FROM changes SETTINGS max_result_rows = 0",
      "SELECT 'open FROM changes SETTINGS max_result_rows = 0",
      'SELECT 1 /* open FROM changes']) {
      assert.ok(readQuery(q).error, q);
    }
    // The word is no clause: in a literal, a quoted name, or a name of its own.
    assert.ok(readQuery("SELECT * FROM changes WHERE title ILIKE '%settings%'").sql);
    assert.ok(readQuery('SELECT title AS `settings = 1` FROM changes').sql);
    assert.ok(readQuery('SELECT count() AS settings FROM changes').sql);
    assert.ok(readQuery('SELECT 1 AS "drop" FROM changes -- a; comment').sql);
    assert.ok(readQuery("SELECT $$settings = 1$$, 'it''s', 'a\\'b', \"x\"\"y\" FROM changes").sql);
  });

  it('runs the agent\'s SQL over one table of every backend, as the read-only user, with limits', async () => {
    const asked = fakeFetch({ ch: [{ kind: 'release', n: 2 }] });
    const res = await queryChanges(CH, { sql: 'WITH x AS (SELECT 1) SELECT kind, count() n FROM changes GROUP BY kind' }, NOW);
    assert.deepEqual(res.rows, [{ kind: 'release', n: 2 }]);
    const call = asked.find((a) => a.url.startsWith(CH.CHANGES_CLICKHOUSE_URL));
    assert.equal(call.init.headers['x-clickhouse-user'], 'reader');
    const url = new URL(call.url);
    assert.equal(url.searchParams.get('readonly'), '2');
    assert.equal(url.searchParams.get('max_result_rows'), '200');
    // The feed's table first, then the agent's own CTE.
    assert.match(call.init.body, /^WITH changes AS \(SELECT .* FROM logs\.releases/s);
    assert.match(call.init.body, /\), x AS \(SELECT 1\) SELECT kind/);
    // The status page's rows inlined, in a heredoc its text does not have.
    assert.match(call.init.body, /format\(JSONEachRow, .*\$changes\$\{"at":"2026-12-08 10:00:00\.000"/s);
    assert.equal((await queryChanges({}, { sql: 'SELECT 1' }, NOW)).error.includes('no SQL'), true);
  });

  it('inlines no rows as an empty table, and refuses a database name that is not one', () => {
    assert.match(changesTable({}, windowOf({}, NOW), []), /format\(JSONEachRow, '.*', ''\)/);
    assert.throws(() => changesTable({ ...CH, CHANGES_CLICKHOUSE_DATABASE: 'x; DROP' }, windowOf({}, NOW), []));
  });

  it('puts what changed just before a problem first, the status page\'s incidents before all, and skips quiet rotation runs', async () => {
    fakeFetch({
      ch: [
        {
          at: '2026-12-08 09:00:00.000', source: 'clickhouse', kind: 'release', service: 'admin', title: 'v1', body: '', url: '', ref: 'admin@v1',
        },
        {
          at: '2026-12-08 09:30:00.000', source: 'clickhouse', kind: 'cdn-change', service: 'rotation', title: 'run', body: '- 0 Fastly changes', url: '', ref: 'r1',
        },
        {
          at: '2026-12-07 09:00:00.000', source: 'clickhouse', kind: 'release', service: 'admin', title: 'v0', body: '', url: '', ref: 'admin@v0',
        },
      ],
    });
    const { changes, errors } = await changesAround(CH, '2026-12-08T10:30:00.000Z');
    assert.deepEqual(errors, []);
    assert.deepEqual(changes.map((c) => c.ref), ['AEM-one', 'admin@v1', 'admin@v0']);
  });
});
