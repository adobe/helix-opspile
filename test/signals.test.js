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
import {
  afterEach, beforeEach, describe, it, mock,
} from 'node:test';
import {
  addSource, agentScopes, CHANNEL_BATCH, episodes, feedUrl, GLOBAL, leaseSource, listSources,
  mayManage, RUN_PAGES,
  pollFeed, pollSignals, pollSource, querySignals, recentSignals, scopeChannels, scopedViews,
  signalsAround,
} from '../src/signals.js';
import { due, TICK_MS } from '../src/schedule.js';
import { d1 } from './d1.js';
import { ADOBE_EVENTS } from './fixtures-adobestatus.js';

// Made-up teams, customers, channels, bots and feeds only.
const SIGNALS = new URL('../signals/migrations/', import.meta.url);
const NOW = new Date(Date.UTC(2026, 11, 10, 12));
const ago = (hours) => new Date(NOW.getTime() - hours * 3600 * 1000).toISOString();
const ALERTS = 'slack:E1:CAL:1.1';
const CHAT = 'slack:E1:CAL:1.2';
const OTHER = 'slack:E1:COT:2.1';
const MANAGER = {
  id: 1, email: 'ada@staff.example', teams: [{ slug: 'helix', role: 'manager' }],
};
const MEMBER = {
  id: 2, email: 'bo@staff.example', teams: [{ slug: 'helix', role: 'member' }],
};

function world() {
  const DB = d1({ teams: [{ slug: 'helix', name: 'Helix ops' }, { slug: 'edge', name: 'Edge ops' }] });
  const sql = DB.sqlite;
  const thread = (key, org, team, title, kind = 'channel') => {
    const [, , channel, root] = key.split(':');
    sql.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        channel_name, title, path, root_at, last_at, any_at, messages, updated_at)
      VALUES (?, 'slack', 'E1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`)
      .run(
        key,
        channel,
        root,
        org,
        team,
        kind,
        `${org}-alerts`,
        title,
        `channels/${org}/${team}/x/${root}/`,
        ago(200),
        ago(1),
        ago(1),
        ago(1),
      );
  };
  thread(ALERTS, 'acme', 'helix', 'Checkout fails', 'alert');
  thread(CHAT, 'acme', 'helix', 'Who looks at this?');
  thread(OTHER, 'globex', 'edge', 'Globex alert', 'alert');
  let n = 0;
  const message = (key, at, kind = 'bot', text = 'Checkout fails: 500') => {
    n += 1;
    const [, , channel] = key.split(':');
    sql.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff, counted,
        deleted, author_kind, preview, permalink) VALUES ('slack', 'E1', ?, ?, ?, ?, 0, ?, 0, ?, ?, ?)`)
      .run(
        channel,
        `m${String(n).padStart(4, '0')}`,
        key,
        at,
        kind === 'person' ? 1 : 0,
        kind,
        text,
        `https://chat.example/${n}`,
      );
  };
  return {
    DB, SIGNALS: d1({ migrations: SIGNALS }), message, sql,
  };
}

const realFetch = globalThis.fetch;
// The wall clock is a year past NOW in every test here: what a poll or a read takes in is of the
// time it is given (the cron's), so one that reads the clock instead fails them, whatever the
// day they run on.
beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: NOW.getTime() + 365 * 24 * 3600 * 1000 });
});
afterEach(() => {
  mock.timers.reset();
  globalThis.fetch = realFetch;
});

describe('who reads and changes which signals', () => {
  it('gives an agent its thread\'s team and customer, a knowledge base its team or customer, and the admin team\'s', async () => {
    const e = world();
    assert.deepEqual((await agentScopes(e, { key: ALERTS, team: 'helix', org: 'acme' })).sort(), [GLOBAL, 'org:acme', 'team:helix'].sort());
    // An individual channel's agent: its team's only.
    assert.deepEqual((await agentScopes(e, {
      key: ALERTS, team: 'helix', org: 'acme', individual: { accounts: [] },
    })).sort(), [GLOBAL, 'team:helix']);
    assert.deepEqual((await agentScopes(e, { key: null, team: 'helix', org: null })).sort(), ['org:acme', GLOBAL, 'team:helix'].sort());
    assert.deepEqual((await agentScopes(e, { key: null, team: null, org: 'globex' })).sort(), ['org:globex', GLOBAL, 'team:edge'].sort());
  });

  it('lets a team\'s managers change its signals and its customers\', and nobody else', async () => {
    const e = world();
    assert.equal(await mayManage(e, MANAGER, 'team:helix'), true);
    assert.equal(await mayManage(e, MANAGER, 'org:acme'), true, 'helix owns acme');
    assert.equal(await mayManage(e, MANAGER, 'org:globex'), false);
    assert.equal(await mayManage(e, MEMBER, 'team:helix'), false);
    assert.equal(await mayManage(e, { ...MANAGER, readonly: true }, 'team:helix'), false);
    assert.equal(await mayManage(e, { id: 9, teams: [{ slug: 'admin' }] }, 'org:globex'), true);
    assert.equal(await mayManage(e, MANAGER, 'nonsense'), false);
  });
});

describe('sources', () => {
  it('takes only a channel of the scope\'s own, and a public https address', async () => {
    const e = world();
    assert.deepEqual((await scopeChannels(e, 'org:acme')).map((c) => c.channel), ['slack:E1:CAL']);
    assert.equal((await addSource(e, MANAGER, { scope: 'org:acme', kind: 'channel', channel: 'slack:E1:COT' })).status, 400);
    const ok = await addSource(e, MANAGER, { scope: 'org:acme', kind: 'channel', channel: 'slack:E1:CAL' });
    assert.equal(ok.source.name, '#acme-alerts');
    assert.equal((await addSource(e, MANAGER, { scope: 'org:acme', kind: 'channel', channel: 'slack:E1:CAL' })).status, 409);
    for (const bad of ['http://status.example/', 'https://localhost/feed', 'https://10.0.0.1/feed',
      'https://status.internal/x', 'https://user:pw@status.example/', 'not a url']) {
      assert.equal(feedUrl(bad), null, bad);
    }
    assert.equal(feedUrl('https://status.example/history.atom#x'), 'https://status.example/history.atom');
    assert.equal((await addSource(e, MANAGER, { scope: 'team:helix', kind: 'rss', url: 'https://status.example/rss' })).source.name, 'status.example');
    assert.equal((await addSource(e, MANAGER, { scope: 'team:helix', kind: 'rss', url: 'http://status.example/rss' })).status, 400);
  });
});

describe('individual channels', () => {
  it('are no signal source, and one that became individual is read no more', async () => {
    const e = world();
    e.sql.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        channel_name, title, path, root_at, last_at, any_at, messages, updated_at)
      VALUES ('portal:T1:C9:1.1', 'portal', 'T1', 'C9', '1.1', 'acme', 'helix', 'channel', 'acme-portal',
        'A question', 'channels/acme/helix/portal-C9/1.1/', ?, ?, ?, 1, ?)`).run(ago(2), ago(1), ago(1), ago(1));
    const { source } = await addSource(e, MANAGER, { scope: 'org:acme', kind: 'channel', channel: 'portal:T1:C9' });
    assert.ok(source);
    e.sql.prepare(`INSERT INTO channel_audiences (source, tenant, channel_id, audience, seq, at)
      VALUES ('portal', 'T1', 'C9', 'individual', 1, ?)`).run(ago(1));
    assert.ok(!(await scopeChannels(e, 'org:acme')).some((c) => c.channel === 'portal:T1:C9'));
    assert.equal((await addSource(e, MANAGER, { scope: 'team:helix', kind: 'channel', channel: 'portal:T1:C9' })).status, 400);
    const r = await pollSignals(e, NOW);
    assert.equal(r.failed, 1);
    assert.match(e.SIGNALS.sqlite.prepare('SELECT error FROM sources WHERE id = ?').get(source.id).error, /individual/);
  });
});

describe('polling', () => {
  it('skips an RSS doctype without fetching its DTD or reading items in it', async () => {
    const source = { kind: 'rss', url: 'https://status.example/history.rss' };
    const item = (id) => `<item><guid>${id}</guid><pubDate>2026-01-01</pubDate></item>`;
    const rss = `<rss version="0.91"><channel>${item('real')}</channel></rss>`;
    const prolog = '<?xml version="1.0"?>\n<!-- status -->\n';
    for (const declaration of [
      '<!DOCTYPE rss PUBLIC "-//Example//DTD RSS 0.91//EN"\n "https://dtd.example/rss.dtd">',
      `<!DOCTYPE rss SYSTEM 'https://dtd.example/rss.dtd' [
         <!ENTITY decoy "${item('fake')}">
         <!ENTITY external SYSTEM "https://dtd.example/other">
       ]>`,
    ]) {
      const requests = [];
      globalThis.fetch = async (url) => {
        requests.push(url);
        return new Response(`${prolog}${declaration}\n${rss}`);
      };
      // eslint-disable-next-line no-await-in-loop
      const { items } = await pollFeed(source);
      assert.deepEqual(items.map((x) => x.ref), ['real']);
      assert.deepEqual(requests, [source.url]);
    }
    for (const bad of [`<!DOCTYPE html><html>${rss}</html>`, `<!DOCTYPE rss [${rss}`,
      `<!DOCTYPE rss><html>${rss}</html>`, `<!DOCTYPE rss SYSTEM "missing>${rss}`]) {
      globalThis.fetch = async () => new Response(bad);
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(pollFeed(source), /not an RSS/);
    }
  });

  it('dispatches RSS and Atom separately from Statuspage, keeping HTTP validators', async () => {
    const source = { kind: 'rss', url: 'https://status.example/history.atom', etag: 'v1' };
    globalThis.fetch = async (url, init) => {
      assert.equal(url, source.url);
      assert.match(init.headers.accept, /atom/);
      assert.equal(init.headers['if-none-match'], 'v1');
      return new Response(
        '<feed><entry><id>one</id><updated>2026-01-01T00:00:00Z</updated><title>Up</title></entry></feed>',
        { headers: { etag: 'v2' } },
      );
    };
    const r = await pollFeed(source);
    assert.equal(r.etag, 'v2');
    assert.equal(r.items[0].grp, 'one');
    globalThis.fetch = async () => new Response(null, { status: 304 });
    assert.deepEqual(await pollFeed(source), { unchanged: true });
    globalThis.fetch = async () => new Response('<html>not a feed</html>');
    await assert.rejects(pollFeed(source), /not an RSS/);
  });

  it('reads a channel\'s bots\' messages after its cursor, once each', async () => {
    const e = world();
    e.message(ALERTS, ago(3));
    e.message(CHAT, ago(2.5), 'person', 'I will look');
    e.message(CHAT, ago(2), 'bot', 'Checkout fails again');
    e.message(CHAT, ago(1.5), 'system', 'joined');
    const { source } = await addSource(e, MANAGER, { scope: 'org:acme', kind: 'channel', channel: 'slack:E1:CAL' });
    const r = await pollSignals(e, NOW);
    assert.equal(r.polled, 1);
    let rows = e.SIGNALS.sqlite.prepare('SELECT ref, grp, kind FROM items ORDER BY at').all().map((x) => ({ ...x }));
    assert.deepEqual(rows.map((x) => x.grp), [ALERTS, CHAT], 'the person\'s and the system\'s are left out');
    assert.deepEqual(rows.map((x) => x.kind), ['alert', 'alert']);
    e.message(ALERTS, ago(0.5));
    // Due again only after POLL_MS.
    assert.equal((await pollSignals(e, NOW)).due, 0);
    await pollSignals(e, new Date(NOW.getTime() + 16 * 60 * 1000));
    rows = e.SIGNALS.sqlite.prepare('SELECT ref FROM items').all();
    assert.equal(rows.length, 3);
    // With every message, the person's comes too, from the start.
    const all = await addSource(e, MANAGER, {
      scope: 'team:helix', kind: 'channel', channel: 'slack:E1:CAL', include: 'all',
    });
    await pollSource(e, { ...all.source, include: 'all' }, await leaseSource(e, all.source.id, NOW), NOW);
    assert.equal(e.SIGNALS.sqlite.prepare('SELECT COUNT(*) AS n FROM items WHERE source = ?').get(source.id).n, 3);
    assert.equal(e.SIGNALS.sqlite.prepare('SELECT COUNT(*) AS n FROM items WHERE source = ?').get(all.source.id).n, 4);
  });

  it('polls forty healthy sources per twenty minutes, at most twenty in a tick', async () => {
    const e = world();
    const insert = e.SIGNALS.sqlite.prepare(`INSERT INTO sources
      (id,scope,kind,name,url,created_at,updated_at) VALUES (?,'team:ops','rss','Feed',?,?,?)`);
    for (let i = 0; i < 40; i += 1) {
      insert.run(`feed${i}`, `https://status.example/${i}`, ago(1), ago(1));
    }
    const hits = new Map();
    globalThis.fetch = async (url) => {
      hits.set(url, (hits.get(url) || 0) + 1);
      return new Response('<rss><channel></channel></rss>');
    };
    const counts = [];
    for (let i = 0; i < 8; i += 1) {
      const scheduledTime = NOW.getTime() + i * TICK_MS;
      if (due({ scheduledTime }).light.includes('signals')) {
        // eslint-disable-next-line no-await-in-loop
        const result = await pollSignals(e, new Date(scheduledTime));
        counts.push(result.polled);
      }
      if (i === 3) {
        assert.equal(hits.size, 40, 'every source gets a turn in the first twenty minutes');
      }
    }
    assert.deepEqual(counts, [20, 20, 20, 20]);
    assert.ok([...hits.values()].every((n) => n === 2));
  });

  it('polls a feed under its lease, keeps its validators, and keeps what it had when it fails', async () => {
    const e = world();
    const { source } = await addSource(e, MANAGER, { scope: 'team:helix', kind: 'statuspage', url: 'https://status.example' });
    let answer = () => Response.json({
      incidents: [{
        id: 'i1', name: 'Errors', status: 'investigating', started_at: ago(1), incident_updates: [],
      }],
    }, { headers: { etag: '"v1"' } });
    const asked = [];
    globalThis.fetch = async (url, init) => {
      asked.push({ url: String(url), headers: init.headers });
      return answer();
    };
    const lease = await leaseSource(e, source.id, NOW);
    assert.ok(lease);
    assert.equal(await leaseSource(e, source.id, NOW), null, 'one poll at a time');
    await pollSource(e, await e.SIGNALS.prepare('SELECT * FROM sources WHERE id = ?').bind(source.id).first(), lease, NOW);
    assert.equal(asked[0].url, 'https://status.example/api/v2/incidents.json');
    let row = e.SIGNALS.sqlite.prepare('SELECT * FROM sources WHERE id = ?').get(source.id);
    assert.equal(row.etag, '"v1"');
    assert.equal(row.lease, null);
    // Unchanged: a 304, the validators sent and kept.
    answer = () => new Response(null, { status: 304 });
    const later = new Date(NOW.getTime() + 20 * 60 * 1000);
    await pollSignals(e, later);
    assert.equal(asked[1].headers['if-none-match'], '"v1"');
    // Failing: the error kept, the items and the validators too.
    answer = () => new Response('down', { status: 503 });
    const r = await pollSignals(e, new Date(later.getTime() + 20 * 60 * 1000));
    assert.equal(r.failed, 1);
    row = e.SIGNALS.sqlite.prepare('SELECT * FROM sources WHERE id = ?').get(source.id);
    assert.equal(row.error, 'HTTP 503');
    assert.equal(row.etag, '"v1"');
    assert.equal(e.SIGNALS.sqlite.prepare('SELECT COUNT(*) AS n FROM items').get().n, 1);
    // A poll that lost its lease writes nothing.
    await pollSource(e, row, 'not-mine', later);
    assert.equal(e.SIGNALS.sqlite.prepare('SELECT error FROM sources WHERE id = ?').get(source.id).error, 'HTTP 503');
    // Something that is no Statuspage is said so.
    answer = () => new Response('<html></html>');
    const l2 = await leaseSource(e, source.id, later);
    assert.match((await pollSource(e, row, l2, later)).error, /not a Statuspage/);
  });

  it('says a site with no Statuspage API is none, so its feed is added instead', async () => {
    const e = world();
    const { source } = await addSource(e, MANAGER, { scope: 'team:helix', kind: 'statuspage', url: 'https://status.example' });
    globalThis.fetch = async () => new Response('blocked', { status: 403 });
    await pollSignals(e, NOW);
    const error = () => e.SIGNALS.sqlite.prepare('SELECT error FROM sources WHERE id = ?').get(source.id).error;
    assert.match(error(), /not a Statuspage \(HTTP 403 .*RSS or Atom feed instead/);
    // A throttle is no answer that there is no API.
    globalThis.fetch = async () => new Response('slow down', { status: 429 });
    await pollSignals(e, new Date(NOW.getTime() + 20 * 60 * 1000));
    assert.equal(error(), 'HTTP 429');
  });

  it('reads status.adobe.com\'s pages from its one document, once a run', async () => {
    const e = world();
    assert.equal((await addSource(e, MANAGER, { scope: 'team:helix', kind: 'statuspage', url: 'https://status.adobe.com/cloud/nope' })).status, 400);
    const one = (await addSource(e, MANAGER, { scope: 'team:helix', kind: 'statuspage', url: 'https://status.adobe.com/products/11' })).source;
    const two = (await addSource(e, MANAGER, { scope: 'org:acme', kind: 'statuspage', url: 'https://status.adobe.com/products/22' })).source;
    const asked = [];
    globalThis.fetch = async (url, init) => {
      asked.push({ url: String(url), headers: init.headers });
      return Response.json(ADOBE_EVENTS, { headers: { etag: '"a1"' } });
    };
    assert.equal((await pollSignals(e, NOW)).polled, 2);
    assert.deepEqual(asked.map((x) => x.url), ['https://data.status.adobe.com/adobestatus/StatusEvents']);
    const refs = (id) => e.SIGNALS.sqlite.prepare('SELECT ref FROM items WHERE source = ? ORDER BY ref').all(id).map((x) => x.ref);
    assert.deepEqual(refs(one.id), ['100:11', 'CHG1:11']);
    assert.deepEqual(refs(two.id), ['100:22']);
    assert.equal(e.SIGNALS.sqlite.prepare('SELECT grp FROM items WHERE ref = ?').get('100:22').grp, '100');
    // The next run asks again, with each source's validators.
    globalThis.fetch = async (url, init) => {
      asked.push({ url: String(url), headers: init.headers });
      return new Response(null, { status: 304 });
    };
    const r = await pollSignals(e, new Date(NOW.getTime() + 20 * 60 * 1000));
    assert.equal(r.polled, 2);
    assert.deepEqual(asked.slice(1).map((x) => x.headers['if-none-match']), ['"a1"', '"a1"']);
  });

  it('finds a channel\'s active threads by index, not by reading every one of them', () => {
    const e = world();
    const plan = e.sql.prepare(`EXPLAIN QUERY PLAN SELECT t.thread FROM threads t
      LEFT JOIN labels l ON l.thread = t.thread
      WHERE t.channel_id = ?1 AND t.source = ?2 AND t.tenant = ?3 AND t.any_at >= ?4`)
      .all('CAL', 'slack', 'E1', ago(1)).map((r) => r.detail).join('\n');
    assert.match(plan, /threads_channel_any \(source=\? AND tenant=\? AND channel_id=\? AND any_at>\?\)/);
  });

  it('catches a channel up on more than a batch in one poll', async () => {
    const e = world();
    const n = CHANNEL_BATCH * 2 + 7;
    for (let i = 0; i < n; i += 1) {
      e.message(ALERTS, new Date(NOW.getTime() - 48 * 3600 * 1000 + i * 1000).toISOString());
    }
    const { source } = await addSource(e, MANAGER, { scope: 'org:acme', kind: 'channel', channel: 'slack:E1:CAL' });
    await pollSignals(e, NOW);
    assert.equal(e.SIGNALS.sqlite.prepare('SELECT COUNT(*) AS n FROM items WHERE source = ?').get(source.id).n, n);
    const { cursor } = e.SIGNALS.sqlite.prepare('SELECT cursor FROM sources WHERE id = ?').get(source.id);
    assert.match(cursor, new RegExp(`\\|m${String(n).padStart(4, '0')}$`));
  });

  it('shares a run\'s pages among the channels it polls, one each at least', async () => {
    const e = world();
    const n = CHANNEL_BATCH * RUN_PAGES + 3;
    for (let i = 0; i < n; i += 1) {
      e.message(ALERTS, new Date(NOW.getTime() - 48 * 3600 * 1000 + i * 1000).toISOString());
    }
    const a = (await addSource(e, MANAGER, { scope: 'org:acme', kind: 'channel', channel: 'slack:E1:CAL' })).source;
    const b = (await addSource(e, MANAGER, { scope: 'team:helix', kind: 'channel', channel: 'slack:E1:CAL' })).source;
    await pollSignals(e, NOW);
    const count = (id) => e.SIGNALS.sqlite.prepare('SELECT COUNT(*) AS n FROM items WHERE source = ?').get(id).n;
    // The first takes the run's pages, the second one page; the next runs go on from there.
    const both = () => [count(a.id), count(b.id)].sort((x, y) => y - x);
    assert.deepEqual(both(), [CHANNEL_BATCH * RUN_PAGES, CHANNEL_BATCH]);
    for (const run of [1, 2]) {
      // eslint-disable-next-line no-await-in-loop
      await pollSignals(e, new Date(NOW.getTime() + run * 20 * 60 * 1000));
    }
    assert.deepEqual(both(), [n, n]);
  });
});

describe('episodes', () => {
  async function fed(e, scope, channel, times) {
    const { source } = await addSource(e, MANAGER, { scope, kind: 'channel', channel });
    for (const [i, at] of times.entries()) {
      e.SIGNALS.sqlite.prepare(`INSERT INTO items (source, ref, grp, at, kind, title, seen_at)
        VALUES (?, ?, ?, ?, 'alert', 'Checkout fails', ?)`).run(source.id, `r${i}`, ALERTS, at, at);
    }
    return source;
  }

  it('finds an alert thread\'s burst, not its usual rate, and a feed\'s item as an event', async () => {
    const e = world();
    await fed(e, 'org:acme', 'slack:E1:CAL', [ago(5), ago(4), ago(3), ago(2)]);
    // Chatty: as many every six hours for two weeks.
    const chatty = Array.from({ length: 14 * 4 * 4 }, (_, i) => ago(6 + i * 1.5))
      .concat([ago(5), ago(3), ago(2), ago(1)]);
    await fed(e, 'team:helix', 'slack:E1:CAL', chatty);
    const { source } = await addSource(e, MANAGER, { scope: 'team:helix', kind: 'rss', url: 'https://status.example/rss' });
    e.SIGNALS.sqlite.prepare(`INSERT INTO items (source, ref, grp, at, kind, title, seen_at)
      VALUES (?, 'p1', 'p1', ?, 'post', 'Region degraded', ?)`).run(source.id, ago(2), ago(2));
    const list = await episodes(e, { now: NOW });
    assert.deepEqual(list.map((x) => [x.scope, x.source_kind, x.count]), [['org:acme', 'channel', 4], ['team:helix', 'rss', 1]]);
    assert.equal(list[0].start, ago(5));
    assert.equal(list[1].grp, `signal:${source.id}:p1`);
    // Scoped: another scope's are none of an agent's.
    assert.deepEqual((await episodes(e, { now: NOW, scopes: ['team:helix'] })).map((x) => x.scope), ['team:helix']);
    const around = await signalsAround(e, ago(1));
    assert.equal(around.error, null);
    assert.equal(around.signals.length, 2);
  });
});

describe('SQL over the signals', () => {
  it('reads only the scopes it is given, through its views', async () => {
    const e = world();
    const a = await addSource(e, MANAGER, { scope: 'org:acme', kind: 'rss', url: 'https://a.example/rss' });
    const g = await addSource(e, { id: 9, teams: [{ slug: 'admin' }] }, { scope: 'org:globex', kind: 'rss', url: 'https://g.example/rss' });
    for (const [s, title] of [[a.source.id, 'Acme post'], [g.source.id, 'Globex post']]) {
      e.SIGNALS.sqlite.prepare(`INSERT INTO items (source, ref, grp, at, kind, title, seen_at)
        VALUES (?, 'x', 'x', ?, 'post', ?, ?)`).run(s, ago(1), title, ago(1));
    }
    const mine = await querySignals(e, { sql: 'SELECT title, scope FROM signals ORDER BY title', scopes: ['org:acme'] });
    assert.deepEqual(mine.rows, [{ title: 'Acme post', scope: 'org:acme' }]);
    const sources = await querySignals(e, { sql: 'SELECT name FROM signal_sources', scopes: ['org:acme'] });
    assert.deepEqual(sources.rows, [{ name: 'a.example' }]);
    const everything = await querySignals(e, { sql: 'WITH n AS (SELECT COUNT(*) AS c FROM signals) SELECT c FROM n' });
    assert.deepEqual(everything.rows, [{ c: 2 }]);
    // However the base tables are named, another scope's rows are out of reach.
    for (const sql of ['SELECT * FROM items', "SELECT * FROM 'items'", "SELECT s.* FROM signals s JOIN 'sources' ON 1",
      "SELECT * FROM 'sqlite_master'", 'SELECT * FROM pragma_table_list']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await querySignals(e, { sql, scopes: ['org:acme'] });
      assert.match(res.error || '', /Only the tables/, sql);
    }
    // The second wall: whatever gets past the guard, by any of the reviewers' and these tries,
    // never returns another scope's rows (an error, or the asker's own).
    const tries = ["SELECT '\\', title FROM items --'\n WHERE 1", "SELECT '\\' AS pad, title FROM items /* ' */",
      "SELECT '\\', url FROM sources --'\n WHERE 1", "SELECT '\\', sql FROM sqlite_master --'\n WHERE 1",
      'SELECT title FROM [items]', 'SELECT title FROM `items`', 'SELECT title FROM "items"',
      'SELECT title FROM main.items', "SELECT title FROM main.'items'", 'SELECT url FROM sources',
      'WITH x AS (SELECT title FROM items) SELECT * FROM x', 'SELECT title FROM signals UNION SELECT title FROM items'];
    for (const sql of tries) {
      // eslint-disable-next-line no-await-in-loop
      const res = await querySignals(e, { sql, scopes: ['org:acme'] });
      const seen = JSON.stringify(res.rows || []);
      assert.ok(!/Globex|g\.example/.test(seen), `${sql}: ${seen}`);
    }
    // And with the guard taken away, the views alone keep them out (unqualified names).
    const raw = e.SIGNALS.sqlite.prepare(`WITH ${scopedViews(['org:acme'])} SELECT title FROM items UNION ALL SELECT url FROM sources`)
      .all(JSON.stringify(['org:acme'])).map((r) => r.title);
    assert.deepEqual(raw.sort(), ['Acme post', 'https://a.example/rss'].sort());
    assert.match((await querySignals(e, { sql: 'SELECT nope FROM signals', scopes: ['org:acme'] })).error, /^D1:/);
    assert.deepEqual((await recentSignals(e, { scopes: ['org:globex'], query: 'post', now: NOW })).rows.map((r) => r.title), ['Globex post']);
    assert.deepEqual((await listSources(e, ['org:acme'])).map((x) => x.items), [1]);
    assert.match((await querySignals({}, { sql: 'SELECT 1' })).error, /not set up/);
  });

  it('forgets what is older than KEEP_DAYS', async () => {
    const e = world();
    const { source } = await addSource(e, MANAGER, { scope: 'org:acme', kind: 'rss', url: 'https://a.example/rss' });
    e.SIGNALS.sqlite.prepare('INSERT INTO items (source, ref, grp, at, kind, seen_at) VALUES (?, \'old\', \'old\', ?, \'post\', ?)')
      .run(source.id, ago(24 * 91), ago(24 * 91));
    e.SIGNALS.sqlite.prepare('UPDATE sources SET enabled = 0').run();
    assert.equal((await pollSignals(e, NOW)).pruned, 1);
  });
});
