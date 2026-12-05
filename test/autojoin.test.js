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
  IMPORT_DAYS, IMPORT_EVERY_SECONDS, joinOnEvent, joinPublicChannels, joinTeams, LOOKUP_FAILED,
  RETRY_MS,
} from '../src/autojoin.js';
import { runImport } from '../src/history.js';
import { slackApps } from '../src/slackapps.js';
import { d1 } from './d1.js';
import { fakeBucket } from './fakes.js';

// Made-up ids and names only.
const NOW = Date.UTC(2026, 9, 28, 12, 0, 0);
const ch = (id, name, more = {}) => ({
  id, name, is_member: false, created: Number(id.replace(/\D/g, '')), ...more,
});

/**
 * A fake Slack Web API: channels by team, two pages each; `info` answers conversations.info by
 * channel id; joins answered from `refuse`.
 */
function fakeSlack(byTeam, refuse = {}, info = {}) {
  const calls = [];
  const slack = async (method, params) => {
    calls.push([method, params]);
    if (method === 'auth.test') {
      return { ok: true, enterprise_id: 'E1', team_id: 'T1' };
    }
    if (method === 'conversations.info') {
      if (!info[params.channel]) {
        throw new Error('slack conversations.info: channel_not_found');
      }
      return { ok: true, channel: info[params.channel] };
    }
    if (method === 'conversations.list') {
      assert.equal(params.types, 'public_channel');
      const list = byTeam[params.team_id] || [];
      const half = Math.ceil(list.length / 2);
      return params.cursor
        ? { ok: true, channels: list.slice(half) }
        : { ok: true, channels: list.slice(0, half), response_metadata: { next_cursor: half < list.length ? 'p2' : '' } };
    }
    assert.equal(method, 'conversations.join');
    if (refuse[params.channel]) {
      throw new Error(`slack conversations.join: ${refuse[params.channel]}`);
    }
    return { ok: true };
  };
  return { slack, calls, joins: () => calls.filter(([m]) => m === 'conversations.join').map(([, p]) => p.channel) };
}

function env(more = {}) {
  const e = {
    queued: [],
    DB: d1({
      rules: [{
        id: 1, target: 'kind', priority: 10, field: 'name', pattern: '^random$', value: 'ignore',
      }, {
        id: 2, target: 'kind', priority: 10, field: 'channel_id', pattern: '^C7$', value: 'ignore',
      }, {
        id: 3, target: 'kind', priority: 10, field: 'connected', pattern: '^TX$', value: 'ignore',
      }],
    }),
    SLACK_BOT_TOKEN: 'xoxb-test',
    SLACK_JOIN_TEAMS: 'T1, T2',
    ...more,
  };
  e.NORMALIZE = more.NORMALIZE || {
    send: async (body, options) => e.queued.push({ body, options }),
  };
  return e;
}

/** A lookup as getChannel's: writes the channel's row, unless the channel is in `gone`. */
const fakeLookup = (e, gone = []) => async (tenant, channelId) => {
  if (gone.includes(channelId)) {
    return { name: null };
  }
  e.DB.sqlite.prepare(`INSERT INTO channels (source, tenant, channel_id, name, group_id, fetched_at)
    VALUES ('slack', ?, ?, ?, 'T1', '2026-10-28T12:00:00.000Z') ON CONFLICT DO NOTHING`)
    .run(tenant, channelId, `name-${channelId}`);
  return { name: `name-${channelId}` };
};

/** joinPublicChannels, with the channels looked up by `fakeLookup`. */
const join = (e, options = {}) => joinPublicChannels(e, { lookup: fakeLookup(e), ...options });

const imports = (e) => e.queued.map((q) => q.body.import.channelId);
const importRows = (e) => e.DB.sqlite.prepare(
  'SELECT channel_id, tenant, since, run, pages FROM history_imports ORDER BY channel_id',
).all().map((r) => ({ ...r }));

describe('joinTeams', () => {
  it('reads the comma-separated workspace ids', () => {
    assert.deepEqual(joinTeams({ SLACK_JOIN_TEAMS: ' T1,,T2 ' }), ['T1', 'T2']);
    assert.deepEqual(joinTeams({}), []);
  });
});

describe('joinPublicChannels', () => {
  it('is off without SLACK_JOIN_TEAMS', async () => {
    const { slack, calls } = fakeSlack({});
    assert.deepEqual(await join(env({ SLACK_JOIN_TEAMS: '' }), { slack }), { off: true });
    assert.equal(calls.length, 0);
  });

  it('joins the public channels it is not in, oldest first, across workspaces and pages', async () => {
    const { slack, joins } = fakeSlack({
      T1: [ch('C3', 'aem-acme'), ch('C1', 'aem-beta', { is_member: true }), ch('C2', 'random'), ch('C5', 'aso-gamma'),
        ch('C7', 'aem-eta'), ch('C6', 'aem-zeta', { context_team_id: 'T1', connected_team_ids: ['T1', 'TX'] })],
      T2: [ch('C4', 'commerce-delta'), ch('C8', 'aem-theta', { context_team_id: 'T2', shared_team_ids: ['T2', 'TY'] })],
    });
    const r = await join(env(), { slack, now: NOW });
    // C1 already in; C2 (name), C7 (id) and C6 (Slack Connect team) ignored by the rules
    assert.deepEqual(joins(), ['C3', 'C5', 'C4', 'C8']);
    assert.deepEqual(r, {
      teams: 2, missing: 4, refused: 0, joined: 4, failed: {}, left: 0, unimported: 5, imports: 5,
    });
  });

  it('joins as each Slack org\'s app the workspaces it names', async () => {
    const { slack, calls } = fakeSlack({ T1: [ch('C1', 'a')], T5: [ch('C5', 'e')] });
    const as = [];
    const r = await join(env({
      SLACK_JOIN_TEAMS: 'T1',
      SLACK_APPS: JSON.stringify([{ name: 'corp', tenants: ['E2'], joinTeams: ['T5'] }]),
      SLACK_CORP_BOT_TOKEN: 'xoxb-corp',
    }), {
      slack: (method, params, app) => {
        as.push([method, params.team_id || params.channel, app.key]);
        return slack(method, params);
      },
      now: NOW,
    });
    assert.deepEqual(as, [
      ['conversations.list', 'T1', 'slack'], ['conversations.join', 'C1', 'slack'],
      ['auth.test', undefined, 'slack'],
      ['conversations.list', 'T5', 'slack:corp'], ['conversations.join', 'C5', 'slack:corp'],
      ['auth.test', undefined, 'slack:corp'],
    ]);
    assert.equal(r.joined, 2);
    assert.equal(r.apps, 2);
    assert.equal(r.imports, 2);
    assert.equal(calls.length, 6);
  });

  it('stops at the limit and at a rate limit', async () => {
    const list = [ch('C1', 'a'), ch('C2', 'b'), ch('C3', 'c'), ch('C4', 'd')];
    const limited = fakeSlack({ T1: list });
    assert.equal((await join(env(), { slack: limited.slack, limit: 2 })).left, 2);
    assert.deepEqual(limited.joins(), ['C1', 'C2']);

    const rated = fakeSlack({ T1: list }, { C2: 'ratelimited' });
    const r = await join(env(), { slack: rated.slack, now: NOW });
    assert.deepEqual(rated.joins(), ['C1', 'C2']);
    assert.deepEqual(r.failed, { ratelimited: 1 });
    assert.equal(r.left, 2);
  });

  it('remembers channels Slack refuses for a week, and forgets them once joined', async () => {
    const e = env();
    const list = [ch('C1', 'a'), ch('C2', 'b')];
    const first = fakeSlack({ T1: list }, { C1: 'app_cannot_join_channel', C2: 'internal_error' });
    const r = await join(e, { slack: first.slack, now: NOW });
    assert.deepEqual(r.failed, { app_cannot_join_channel: 1, internal_error: 1 });
    assert.deepEqual(e.DB.sqlite.prepare('SELECT channel_id, error FROM slack_joins').all()
      .map((x) => ({ ...x })), [{ channel_id: 'C1', error: 'app_cannot_join_channel' }]);

    const second = fakeSlack({ T1: list });
    const r2 = await join(e, { slack: second.slack, now: NOW + 1000 });
    assert.deepEqual(second.joins(), ['C2']); // C1 waits, the transient error does not
    assert.equal(r2.refused, 1);

    const third = fakeSlack({ T1: list });
    await join(e, { slack: third.slack, now: NOW + RETRY_MS + 1000 });
    assert.deepEqual(third.joins(), ['C1', 'C2']);
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) n FROM slack_joins').get().n, 0);
  });
});

describe('joinPublicChannels: the history of the channels the app is in', () => {
  const list = () => ({
    T1: [ch('C1', 'a', { is_member: true }), ch('C2', 'b', { is_member: true }), ch('C3', 'c'),
      ch('C4', 'random', { is_member: true }), ch('C5', 'e', { is_member: true })],
  });

  it('looks up each channel never imported and starts its import, oldest first, spread out', async () => {
    const e = env({ SLACK_JOIN_TEAMS: 'T1' });
    // C5 was imported before; C2 the inbox knows (its row stays as it is).
    e.DB.sqlite.exec(`INSERT INTO history_imports (source, tenant, channel_id, since, run, updated_at)
      VALUES ('slack', 'E1', 'C5', '2026-04-21T00:00:00.000Z', '2026-11-21T00:00:00.000Z', '2026-11-21T00:00:00.000Z');
      INSERT INTO channels (source, tenant, channel_id, name, group_id, fetched_at)
      VALUES ('slack', 'E1', 'C2', 'b', 'T1', '2026-10-01T00:00:00.000Z')`);
    const looked = [];
    const lookup = fakeLookup(e);
    const { slack } = fakeSlack(list());
    const r = await joinPublicChannels(e, {
      slack, now: NOW, lookup: (tenant, id) => looked.push(id) && lookup(tenant, id),
    });
    // C3 joined now; C4 ignored by the rules; C5 imported before.
    assert.equal(r.joined, 1);
    assert.equal(r.unimported, 3);
    assert.equal(r.imports, 3);
    assert.deepEqual(looked, ['C1', 'C3']);
    assert.deepEqual(imports(e), ['C1', 'C2', 'C3']);
    const run = new Date(NOW).toISOString();
    // As far back as the import before went, the same for each.
    assert.deepEqual(e.queued[0].body, {
      import: {
        source: 'slack', tenant: 'E1', channelId: 'C1', since: '2026-04-21T00:00:00.000Z', run,
      },
    });
    assert.deepEqual(
      e.queued.map((q) => q.options.delaySeconds),
      [0, 1, 2].map((i) => i * IMPORT_EVERY_SECONDS),
    );
    assert.deepEqual(importRows(e).map((x) => x.channel_id), ['C1', 'C2', 'C3', 'C5']);
    assert.equal(e.DB.sqlite.prepare("SELECT name FROM channels WHERE channel_id = 'C2'").get().name, 'b');
  });

  it('goes back IMPORT_DAYS when nothing was imported before, and starts each import once', async () => {
    const e = env({ SLACK_JOIN_TEAMS: 'T1' });
    const first = await join(e, { slack: fakeSlack(list()).slack, now: NOW, importLimit: 2 });
    assert.equal(first.imports, 2);
    const since = new Date(NOW - IMPORT_DAYS * 86400000).toISOString();
    assert.equal(e.queued[0].body.import.since, since);
    // The next run, before the queue delivered a job: the rest only, from the same day.
    const second = await join(e, { slack: fakeSlack(list()).slack, now: NOW + 1000 });
    assert.equal(second.unimported, 2);
    assert.equal(second.imports, 2);
    assert.deepEqual(imports(e), ['C1', 'C2', 'C3', 'C5']);
    assert.equal(new Set(importRows(e).map((x) => x.since)).size, 1);
    const third = await join(e, { slack: fakeSlack(list()).slack, now: NOW + 2000 });
    assert.equal(third.unimported, 0);
    assert.equal(e.queued.length, 4);
  });

  it('starts one import of a channel when two runs go at once', async () => {
    const e = env({ SLACK_JOIN_TEAMS: 'T1' });
    const one = { T1: [ch('C1', 'a', { is_member: true })] };
    const [a, b] = await Promise.all([
      join(e, { slack: fakeSlack(one).slack, now: NOW }),
      join(e, { slack: fakeSlack(one).slack, now: NOW + 1 }),
    ]);
    assert.equal(a.imports + b.imports, 1);
    assert.deepEqual(imports(e), ['C1']);
    assert.equal(importRows(e).length, 1);
  });

  it('takes the claim back when the job is not sent', async () => {
    let fail = true;
    const e = env({
      SLACK_JOIN_TEAMS: 'T1',
      NORMALIZE: {
        send: async (body) => {
          if (fail) {
            throw new Error('queue: unavailable');
          }
          e.queued.push({ body });
        },
      },
    });
    const two = { T1: [ch('C1', 'a', { is_member: true }), ch('C2', 'b', { is_member: true })] };
    const r = await join(e, { slack: fakeSlack(two).slack, now: NOW });
    assert.equal(r.imports, 0);
    assert.deepEqual(r.importFailed, { unavailable: 2 });
    assert.deepEqual(importRows(e), []);
    fail = false;
    const again = await join(e, { slack: fakeSlack(two).slack, now: NOW + 1000 });
    assert.equal(again.imports, 2);
    assert.deepEqual(imports(e), ['C1', 'C2']);
  });

  it('keeps the claim of a job sent all the same, once its first page moved, even part of it', async () => {
    for (const moved of ['skip = 1', 'pages = 1', "cursor = 'c2'"]) {
      const e = env({
        SLACK_JOIN_TEAMS: 'T1',
        NORMALIZE: {
          // The job went out, and its page ran, before the send said it failed (a timeout).
          send: async () => {
            e.DB.sqlite.exec(`UPDATE history_imports SET ${moved}`);
            throw new Error('queue: timeout');
          },
        },
      });
      // eslint-disable-next-line no-await-in-loop
      await join(e, { slack: fakeSlack({ T1: [ch('C1', 'a', { is_member: true })] }).slack, now: NOW });
      assert.equal(importRows(e).length, 1, moved);
    }
  });

  describe('a send that throws after the job went out, and its first page ran', () => {
    const realFetch = globalThis.fetch;
    const LATER = new Date(NOW + 1000);
    const one = () => fakeSlack({ T1: [ch('C1', 'a', { is_member: true })] }).slack;
    const row = (e) => e.DB.sqlite.prepare('SELECT * FROM history_imports').get();
    afterEach(() => {
      globalThis.fetch = realFetch;
    });

    /**
     * Slack's history of the channel, for its import: `roots` threads of ten messages each, on one
     * page, so that a first page stops at its budget (300 objects) after thirty of them.
     */
    const history = (roots) => async (url) => {
      const u = new URL(url);
      const base = Date.parse('2026-10-01T00:00:00Z') / 1000;
      if (u.pathname === '/api/conversations.history') {
        return Response.json({
          ok: true,
          messages: Array.from({ length: roots }, (_, i) => ({
            user: 'U2', ts: `${base - i * 60}.000000`, text: `q${i}`, reply_count: 9,
          })),
        });
      }
      assert.equal(u.pathname, '/api/conversations.replies');
      const root = u.searchParams.get('ts').split('.')[0];
      return Response.json({
        ok: true,
        messages: Array.from({ length: 10 }, (_, i) => ({ user: 'U2', ts: `${root}.00000${i}`, thread_ts: `${root}.000000` })),
      });
    };

    /**
     * An env whose queue hands the import's job, the first one sent, to `send` (which throws), and
     * keeps the next pages' jobs; `sendBatch` is the normalizer's, which a page stores through.
     */
    function importEnv(send, sendBatch = async () => {}) {
      let first = true;
      const e = env({
        SLACK_JOIN_TEAMS: 'T1',
        RAW: fakeBucket(),
        NORMALIZE: {
          send: async (body, options) => {
            if (first) {
              first = false;
              return send(e, body);
            }
            return e.queued.push({ body, options });
          },
          sendBatch,
        },
      });
      return e;
    }

    it('keeps the claim once that page stopped part of the way, at its budget', async () => {
      globalThis.fetch = history(40);
      const e = importEnv(async (x, body) => {
        await runImport(x, body.import, { now: LATER });
        throw new Error('queue: timeout');
      });
      const r = await join(e, { slack: one(), now: NOW });
      assert.deepEqual(r.importFailed, { timeout: 1 });
      // As the page left it: no page done yet, no cursor, thirty roots of it.
      const left = row(e);
      assert.deepEqual([left.pages, left.cursor, left.skip, left.done_at], [0, null, 30, null]);
      const [next] = e.queued.map((q) => q.body.import);
      assert.equal(next.skip, 30);
      const rest = await runImport(e, next, { now: LATER });
      assert.deepEqual([rest.result, rest.threads, rest.done], ['imported', 10, true]);
      assert.ok(row(e).done_at);
    });

    it('keeps the claim while that page is still under way', async () => {
      globalThis.fetch = history(3);
      let storing;
      const stored = new Promise((resolve) => {
        storing = resolve;
      });
      let release;
      const held = new Promise((resolve) => {
        release = resolve;
      });
      let page;
      const e = importEnv(async (x, body) => {
        page = runImport(x, body.import, { now: LATER });
        // The page read the channel and stores its threads; it has not moved the row yet.
        await Promise.race([stored, page]);
        throw new Error('queue: timeout');
      }, async () => {
        storing();
        await held;
      });
      const r = await join(e, { slack: one(), now: NOW });
      assert.deepEqual(r.importFailed, { timeout: 1 });
      release();
      assert.equal((await page).done, true);
      const done = row(e);
      assert.ok(done, 'the row of the import whose threads were stored');
      assert.deepEqual([done.run, done.pages, done.threads], [new Date(NOW).toISOString(), 1, 3]);
      assert.ok(done.done_at);
    });

    it('takes the claim back while the job has not begun, and the job writes it again', async () => {
      globalThis.fetch = history(3);
      const e = importEnv(async (x, body) => {
        x.queued.push({ body });
        throw new Error('queue: timeout');
      });
      await join(e, { slack: one(), now: NOW });
      assert.deepEqual(importRows(e), []);
      const r = await runImport(e, e.queued[0].body.import, { now: LATER });
      assert.deepEqual([r.result, r.threads, r.done], ['imported', 3, true]);
      assert.equal(row(e).run, new Date(NOW).toISOString());
      assert.ok(row(e).done_at);
    });
  });

  it('tries a channel Slack would not describe again a week later, not on every run', async () => {
    const e = env({ SLACK_JOIN_TEAMS: 'T1' });
    const two = () => fakeSlack({
      T1: [ch('C1', 'a', { is_member: true }), ch('C2', 'b', { is_member: true })],
    }).slack;
    const r = await joinPublicChannels(e, {
      slack: two(), now: NOW, importLimit: 1, lookup: fakeLookup(e, ['C1']),
    });
    assert.deepEqual(r.importFailed, { 'no channel': 1 });
    const failed = e.DB.sqlite.prepare("SELECT error, done_at FROM history_imports WHERE channel_id = 'C1'").get();
    assert.equal(failed.error, LOOKUP_FAILED);
    assert.ok(failed.done_at);
    // The next run goes on to C2, not to C1 again.
    const next = await joinPublicChannels(e, {
      slack: two(), now: NOW + 1000, importLimit: 1, lookup: fakeLookup(e, ['C1']),
    });
    assert.equal(next.imports, 1);
    assert.deepEqual(imports(e), ['C2']);
    const later = await join(e, { slack: two(), now: NOW + RETRY_MS + 1000 });
    assert.equal(later.imports, 1);
    assert.deepEqual(imports(e), ['C2', 'C1']);
  });

  it('counts a failed auth.test and keeps the joins', async () => {
    const e = env({ SLACK_JOIN_TEAMS: 'T1' });
    const { slack, joins } = fakeSlack({ T1: [ch('C1', 'a')] });
    const r = await join(e, {
      slack: async (method, params) => {
        if (method === 'auth.test') {
          throw new Error('slack auth.test: invalid_auth');
        }
        return slack(method, params);
      },
      now: NOW,
    });
    assert.deepEqual(joins(), ['C1']);
    assert.equal(r.joined, 1);
    assert.deepEqual(r.importFailed, { invalid_auth: 1 });
  });

  it('hands the import a row its first page goes on from', async () => {
    const e = env({ SLACK_JOIN_TEAMS: 'T1', RAW: {} });
    await join(e, { slack: fakeSlack({ T1: [ch('C1', 'a', { is_member: true })] }).slack, now: NOW });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ ok: true, messages: [] });
    try {
      const r = await runImport(e, e.queued[0].body.import, { now: new Date(NOW + 60000) });
      assert.equal(r.result, 'imported');
      assert.equal(r.done, true);
    } finally {
      globalThis.fetch = realFetch;
    }
    const row = e.DB.sqlite.prepare('SELECT run, pages, done_at FROM history_imports').get();
    assert.equal(row.run, new Date(NOW).toISOString());
    assert.equal(row.pages, 1);
    assert.ok(row.done_at);
  });
});

describe('joinOnEvent', () => {
  const created = (team, channel) => ({ team_id: team, event: { type: 'channel_created', channel } });
  const unarchived = (team, id) => ({ team_id: team, event: { type: 'channel_unarchive', channel: id } });
  const info = {
    C9: ch('C9', 'aem-acme', { context_team_id: 'T1' }),
    C8: ch('C8', 'aem-beta', { context_team_id: 'T2' }),
    C7: ch('C7', 'aem-eta', { context_team_id: 'T1' }),
    C6: ch('C6', 'random', { context_team_id: 'T1' }),
    C5: ch('C5', 'aem-zeta', { context_team_id: 'T1', connected_team_ids: ['TX'] }),
    C4: ch('C4', 'aem-delta', { context_team_id: 'T3' }),
    C3: ch('C3', 'aem-gamma', { context_team_id: 'T1', is_private: true }),
  };

  it('joins a channel created in one of the workspaces', async () => {
    const { slack, joins } = fakeSlack({}, {}, info);
    const r = await joinOnEvent(env(), created('T1', { id: 'C9', name: 'aem-acme' }), { slack });
    assert.deepEqual(r, { joined: 'C9' });
    assert.deepEqual(joins(), ['C9']);
  });

  it('joins only what the workspaces of the app that had the event name', async () => {
    const { slack, joins } = fakeSlack({}, {}, info);
    const e = env({
      SLACK_JOIN_TEAMS: 'T2',
      SLACK_APPS: JSON.stringify([{ name: 'corp', tenants: ['E2'], joinTeams: ['T1'] }]),
      SLACK_CORP_BOT_TOKEN: 'xoxb-corp',
    });
    const [first, corp] = slackApps(e);
    assert.equal(await joinOnEvent(e, created('T1', { id: 'C9' }), { slack, app: first }), null);
    assert.deepEqual(await joinOnEvent(e, created('T1', { id: 'C9' }), { slack, app: corp }), { joined: 'C9' });
    assert.deepEqual(joins(), ['C9']);
  });

  it('joins an unarchived channel, looked up by its id', async () => {
    const { slack, joins } = fakeSlack({}, {}, info);
    await joinOnEvent(env(), unarchived('T2', 'C8'), { slack });
    assert.deepEqual(joins(), ['C8']);
  });

  it('applies the ignore rules to unarchived channels too: id, name, Slack Connect team', async () => {
    const { slack, joins } = fakeSlack({}, {}, info);
    for (const id of ['C7', 'C6', 'C5']) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await joinOnEvent(env(), unarchived('T1', id), { slack }), null);
    }
    const r = await joinOnEvent(env(), created('T1', { id: 'C6', name: 'random' }), { slack });
    assert.equal(r, null);
    assert.deepEqual(joins(), []);
  });

  it('leaves other workspaces, private channels and other events alone', async () => {
    const { slack, joins, calls } = fakeSlack({}, {}, info);
    const other = await joinOnEvent(env(), created('T1', { id: 'C4', name: 'aem-delta' }), { slack });
    assert.equal(other, null);
    assert.equal(await joinOnEvent(env(), unarchived('T1', 'C3'), { slack }), null);
    assert.deepEqual(joins(), []);
    const before = calls.length;
    const message = { team_id: 'T1', event: { type: 'message', channel: 'C9' } };
    assert.equal(await joinOnEvent(env(), message, { slack }), null);
    const off = env({ SLACK_JOIN_TEAMS: '' });
    assert.equal(await joinOnEvent(off, unarchived('T1', 'C9'), { slack }), null);
    assert.equal(calls.length, before);
  });

  it('reports a refusal without throwing', async () => {
    const { slack } = fakeSlack({}, { C9: 'missing_scope' }, info);
    const { warn } = console;
    console.warn = () => {};
    try {
      const r = await joinOnEvent(env(), created('T1', { id: 'C9', name: 'x' }), { slack });
      assert.match(r.error, /missing_scope/);
    } finally {
      console.warn = warn;
    }
  });
});
