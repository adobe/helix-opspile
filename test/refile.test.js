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

/**
 * The traces of docs/models/Refile.tla, against the code: a channel's threads end up filed where
 * the rules say last, their rows and their files in the same folder, whatever ran in between.
 */

import assert from 'node:assert/strict';
import {
  afterEach, beforeEach, describe, it,
} from 'node:test';
import { api } from '../src/api.js';
import { loadRules, resetSlackDomains } from '../src/lookup.js';
import { consume } from '../src/normalizer.js';
import {
  enqueueMoves, followMessage, plan, refile,
} from '../src/refile.js';
import { d1 } from './d1.js';
import { fakeBucket, quiet } from './fakes.js';

// Made-up people, channels, ids and slugs only.
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: [{ slug: 'admin' }],
};
const RULES = [
  {
    id: 1, target: 'org', priority: 100, source: null, field: 'name', pattern: '^aem-(.+)$', value: '$1',
  },
  {
    id: 2, target: 'team', priority: 100, source: null, field: 'name', pattern: '^aem-', value: 'helix',
  },
];
const TEAMS = [
  { slug: 'admin', name: 'Admin' }, { slug: 'helix', name: 'Helix' }, { slug: 'edge', name: 'Edge' },
];
const HELIX = 'channels/acme/helix/slack-C0TEST1/';
const EDGE = 'channels/acme/edge/slack-C0TEST1/';

function env() {
  const queued = [];
  const e = {
    queued,
    RAW: fakeBucket(),
    CHANNELS: fakeBucket(),
    DB: d1({
      rules: RULES,
      teams: TEAMS,
      people: [{
        id: ADA.id, email: ADA.email, name: ADA.name, staff: 1, teams: ['admin'],
      }],
    }),
    NORMALIZE: { send: async (body) => queued.push(body) },
    SLACK_BOT_TOKEN: 'xoxb-made-up',
    STAFF_DOMAINS: 'staff.example',
  };
  e.DB.sqlite.prepare(`INSERT INTO channels (source, tenant, channel_id, name, fetched_at, domain)
    VALUES ('slack', 'E1', 'C0TEST1', 'aem-acme', ?, 'example-support')`).run(new Date().toISOString());
  return e;
}

/** Thread `root` of the channel, filed under helix, with `files` messages. */
function thread(e, root, files = 1) {
  const path = `${HELIX}${root}/`;
  e.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
      kind, channel_name, path, root_at, last_at, any_at, messages, updated_at)
    VALUES (?, 'slack', 'E1', 'C0TEST1', ?, 'acme', 'helix', 'channel', 'aem-acme', ?,
      '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z', ?,
      '2026-10-22T00:00:00Z')`).run(`slack:E1:C0TEST1:${root}`, root, path, files);
  for (let i = 0; i < files; i += 1) {
    e.CHANNELS.objects.set(`${path}${root}.${String(i).padStart(3, '0')}.md`, {
      body: `---\nid: "${i}"\n---\nmessage ${i}`, options: {},
    });
  }
}

const assignEdge = (e) => e.DB.sqlite.prepare(`INSERT INTO rules
  (id, target, priority, source, field, pattern, value, note)
  VALUES (3, 'team', 10, NULL, 'channel_id', '^C0TEST1$', 'edge', 'manual assignment')`).run();
const undo = (e) => e.DB.sqlite.prepare('DELETE FROM rules WHERE id = 3').run();

const rows = (e) => e.DB.sqlite.prepare('SELECT thread, team, path FROM threads ORDER BY thread')
  .all().map((r) => ({ ...r }));
const files = (e) => [...e.CHANNELS.objects.keys()].filter((k) => k.startsWith('channels/')).sort();
const job = (e) => ({
  source: 'slack', tenant: 'E1', channelId: 'C0TEST1', threads: rows(e).map((t) => [t.thread, t.path]),
});

/** What the rules change queues, as `applyRules` queues it (src/admin.js). */
async function change(e) {
  await enqueueMoves(e, await plan(e, await loadRules(e)));
}

/** Runs the queued `refile` jobs until none is left, as the queue would. */
async function drain(e) {
  for (let n = 0; e.queued.some((b) => b.refile); n += 1) {
    assert.ok(n < 50, 'the jobs come to an end');
    const jobs = e.queued.splice(0).filter((b) => b.refile);
    for (const b of jobs) {
      // eslint-disable-next-line no-await-in-loop
      await quiet(() => refile(e, b.refile));
    }
  }
}

/** Every thread's row says the team `team`, and every file is in the folder its row names. */
function filedUnder(e, team) {
  const all = rows(e);
  assert.deepEqual([...new Set(all.map((t) => t.team))], [team]);
  for (const f of files(e)) {
    assert.ok(all.some((t) => f.startsWith(t.path)), `${f} is in its thread's folder`);
  }
}

/** No thread's row has folders on record still: the jobs moved them, and took them away. */
function settled(e) {
  assert.deepEqual(e.DB.rows('SELECT thread, refile_from FROM threads WHERE refile_from IS NOT NULL'), []);
}

/** Holds the bucket's next listing (a job's move) until `release` is called. */
function hold(e) {
  const { list } = e.CHANNELS;
  let release;
  let held;
  const holding = new Promise((resolve) => {
    held = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  e.CHANNELS.list = async (...args) => {
    e.CHANNELS.list = list;
    held();
    await gate;
    return list.apply(e.CHANNELS, args);
  };
  return { holding, release };
}

describe('re-filing a channel (docs/models/Refile.tla)', () => {
  it('files it where the rules say last when a change is undone while its job moves it', async () => {
    const e = env();
    thread(e, '1.1', 2);
    assignEdge(e);
    const { holding, release } = hold(e);
    const first = quiet(() => refile(e, job(e)));
    // It has read the rules (edge), and moves the thread's files.
    await holding;
    // The assignment is undone: the rows still say helix, so its plan finds nothing to move.
    undo(e);
    assert.deepEqual(await plan(e, await loadRules(e)), []);
    release();
    await first;
    await drain(e);
    filedUnder(e, 'helix');
  });

  it('plans an undone change once it is saved, after the job that read the rules before', async () => {
    const e = env();
    thread(e, '1.1', 2);
    const call = async (method, body) => {
      const url = new URL('https://opspile.example/api/admin/assign');
      const res = await api(new Request(url, { method, body: JSON.stringify(body) }), e, url, {
        viewer: ADA,
      });
      assert.equal(res.status, 200);
    };
    await quiet(() => call('POST', {
      target: 'team', channelId: 'C0TEST1', value: 'edge', move: true,
    }));
    assert.equal(e.queued.filter((b) => b.refile).length, 1);
    // The undo is saved while that job runs: it reads the rules before the change is saved and
    // writes its rows after the plan of the undo read them.
    const { prepare } = e.DB;
    e.DB.prepare = (sql) => {
      const s = prepare(sql);
      return !sql.startsWith('DELETE FROM rules') ? s : {
        bind: (...args) => ({
          run: async () => {
            await drain(e);
            return s.bind(...args).run();
          },
        }),
      };
    };
    await quiet(() => call('DELETE', { target: 'team', channelId: 'C0TEST1' }));
    e.DB.prepare = prepare;
    await drain(e);
    filedUnder(e, 'helix');
  });

  it('moves back what a job moved before its budget ran out, when the rules change before the rest', async () => {
    const e = env();
    // More files than a job moves (MAX_OBJECTS).
    thread(e, '1.1', 301);
    assignEdge(e);
    const r = await quiet(() => refile(e, job(e)));
    assert.equal(r.objects, 300);
    assert.ok(files(e).filter((f) => f.startsWith(EDGE)).length === 300);
    // Undone before the rest moves: its row still says helix, so there is nothing to plan.
    undo(e);
    assert.deepEqual(await plan(e, await loadRules(e)), []);
    await drain(e);
    filedUnder(e, 'helix');
    assert.equal(files(e).length, 301);
  });

  it('moves back what a job moved before it failed, when the rules change before its retry', async () => {
    const e = env();
    thread(e, '1.1', 2);
    assignEdge(e);
    // D1 fails at the row, after the files moved.
    const { prepare } = e.DB;
    e.DB.prepare = (sql) => {
      if (sql.startsWith('UPDATE threads SET org')) {
        e.DB.prepare = prepare;
        throw new Error('D1 DB is overloaded');
      }
      return prepare(sql);
    };
    const queued = job(e);
    await assert.rejects(quiet(() => refile(e, queued)), /overloaded/);
    assert.ok(files(e).every((f) => f.startsWith(EDGE)));
    undo(e);
    // The queue delivers the job again, as it was queued.
    e.queued.push({ refile: queued });
    await drain(e);
    filedUnder(e, 'helix');
  });

  it('moves back what a job moved before its isolate went away, when the rules change before its retry', async () => {
    const e = env();
    thread(e, '1.1', 2);
    assignEdge(e);
    // The isolate goes away while it moves the folder: the first file moved, the second not yet.
    const { head } = e.CHANNELS;
    let seen = 0;
    e.CHANNELS.head = (key) => {
      seen += 1;
      return seen === 2 ? new Promise(() => {}) : head.call(e.CHANNELS, key);
    };
    const queued = job(e);
    refile(e, queued);
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    e.CHANNELS.head = head;
    assert.deepEqual(files(e), [`${EDGE}1.1/1.1.000.md`, `${HELIX}1.1/1.1.001.md`]);
    undo(e);
    // Its lease runs out, and the queue delivers the job again, as it was queued.
    e.DB.sqlite.prepare("UPDATE channels SET refile_until = '2000-01-01T00:00:00Z'").run();
    e.queued.push({ refile: queued });
    await drain(e);
    filedUnder(e, 'helix');
    assert.equal(files(e).length, 2);
    settled(e);
  });

  it('moves back what a job left half moved, when the queue refused what it left', async () => {
    const e = env();
    thread(e, '1.1', 301);
    assignEdge(e);
    const { send } = e.NORMALIZE;
    e.NORMALIZE.send = async () => {
      e.NORMALIZE.send = send;
      throw new Error('queue refused');
    };
    const queued = job(e);
    await assert.rejects(quiet(() => refile(e, queued)), /refused/);
    assert.equal(files(e).filter((f) => f.startsWith(EDGE)).length, 300);
    undo(e);
    // Delivered again as it was queued: it names the folder the files were in, not where they are.
    e.queued.push({ refile: queued });
    await drain(e);
    filedUnder(e, 'helix');
    assert.equal(files(e).length, 301);
    settled(e);
  });

  it('forgets the folders on record of a channel D1 does not know, so its next message queues nothing', async () => {
    const e = env();
    thread(e, '1.1', 1);
    const id = 'slack:E1:C0TEST1:1.1';
    // A move on record that no job will make: the channel's row is gone.
    e.DB.sqlite.prepare('UPDATE threads SET refile_from = ? WHERE thread = ?')
      .run(JSON.stringify([`${EDGE}1.1/`]), id);
    e.DB.sqlite.prepare('DELETE FROM channels').run();
    const at = {
      source: 'slack', tenant: 'E1', channelId: 'C0TEST1', thread: id,
    };
    const message = async () => {
      const { refile_from: listed } = e.DB.rows('SELECT refile_from FROM threads WHERE thread = ?', id)[0];
      await quiet(() => followMessage(e, at, {
        cls: { org: 'acme', team: 'helix', kind: 'channel' },
        folder: `${HELIX}1.1/`,
        before: `${HELIX}1.1/`,
        strays: listed ? JSON.parse(listed) : [],
      }));
    };
    await message();
    assert.equal(e.queued.filter((b) => b.refile).length, 1);
    const r = await quiet(() => refile(e, e.queued.pop().refile));
    assert.equal(r.reason, 'unknown channel');
    settled(e);
    await message();
    assert.deepEqual(e.queued.filter((b) => b.refile), []);
  });

  describe('a lease D1 does not take back (FixHandover)', () => {
    const lease = (e) => e.DB.rows('SELECT refile_by, refile_until FROM channels')[0];
    /** D1 turns away the release (and with `also`, the statement that starts so) once each. */
    function overloaded(e, also = null) {
      const { prepare } = e.DB;
      const failing = new Set(['UPDATE channels SET refile_by = NULL', also].filter(Boolean));
      e.DB.prepare = (sql) => {
        const hit = [...failing].find((s) => sql.startsWith(s));
        if (hit) {
          failing.delete(hit);
          throw new Error('D1 DB is overloaded');
        }
        return prepare(sql);
      };
    }

    it('hands it to the job again when a step and its release fail, and that job takes it', async () => {
      const e = env();
      thread(e, '1.1', 2);
      assignEdge(e);
      overloaded(e, 'UPDATE threads SET org');
      const r = await quiet(() => refile(e, job(e)));
      assert.equal(r.result, 'handed over');
      assert.ok(r.overloaded);
      const held = lease(e);
      assert.ok(held.refile_by && held.refile_until > new Date().toISOString());
      const handed = e.queued.filter((b) => b.refile && b.refile.lease);
      assert.equal(handed.length, 1);
      assert.equal(handed[0].refile.lease, held.refile_by);
      // A job that does not carry it waits.
      e.queued.splice(0);
      assert.equal((await quiet(() => refile(e, job(e)))).result, 'waiting');
      // The job it went with takes it before it runs out, and gives it back.
      e.queued.splice(0, Infinity, ...handed);
      await drain(e);
      filedUnder(e, 'edge');
      assert.equal(lease(e).refile_by, null);
      settled(e);
    });

    it('hands it to the job of what it left, even with nothing left, when only the release fails', async () => {
      const e = env();
      thread(e, '1.1', 2);
      assignEdge(e);
      overloaded(e);
      const r = await quiet(() => refile(e, job(e)));
      assert.equal(r.handed, true);
      filedUnder(e, 'edge');
      assert.deepEqual(e.queued.map((b) => b.refile.threads), [[]]);
      assert.equal(e.queued[0].refile.lease, lease(e).refile_by);
      await drain(e);
      assert.equal(lease(e).refile_by, null);
    });

    it('waits as any job with a lease that ran out and went to another', async () => {
      const e = env();
      thread(e, '1.1', 2);
      assignEdge(e);
      const until = new Date(Date.now() + 60000).toISOString();
      e.DB.sqlite.prepare("UPDATE channels SET refile_by = 'another', refile_until = ?").run(until);
      const r = await quiet(() => refile(e, { ...job(e), lease: 'gone' }));
      assert.equal(r.result, 'waiting');
      assert.equal(lease(e).refile_by, 'another');
      assert.deepEqual(e.queued, [{ refile: job(e) }]);
    });
  });

  describe('a message its batch filed with the rules from before a change', () => {
    const realFetch = globalThis.fetch;
    let during = async () => {};
    beforeEach(() => {
      resetSlackDomains();
      globalThis.fetch = async (url) => {
        const u = new URL(url);
        if (u.pathname === '/api/users.info') {
          const user = u.searchParams.get('user');
          // Looked up while the batch files the second message: by then its rules are old.
          if (user === 'U2') {
            await during();
          }
          return Response.json({
            ok: true,
            user: {
              id: user, name: user, real_name: user, profile: { email: `${user}@staff.example` }, team_id: 'T1',
            },
          });
        }
        if (u.pathname === '/api/conversations.replies') {
          return Response.json({ ok: true, messages: [] });
        }
        throw new Error(`unexpected ${url}`);
      };
    });
    afterEach(() => {
      globalThis.fetch = realFetch;
      during = async () => {};
    });

    const KEY = (ts) => `slack/E1/C0TEST1/2026/10/22/${ts}-a.json`;
    const message = (ts, user, extra = {}) => ({
      type: 'event_callback',
      enterprise_id: 'E1',
      team_id: 'T1',
      event_id: `Ev${ts}`,
      event: {
        type: 'message', channel: 'C0TEST1', user, ts, text: `message ${ts}`, ...extra,
      },
    });
    /** As `ingest`, but a job that fails is delivered again, as the queue does. */
    async function ingestAgain(e, objects) {
      let messages = Object.entries(objects).map(([key, body]) => {
        e.RAW.objects.set(key, { body: JSON.stringify(body), options: {} });
        return key;
      });
      for (let n = 0; messages.length; n += 1) {
        assert.ok(n < 5, 'the jobs come to an end');
        const again = [];
        const batch = messages.map((key) => ({
          body: { key },
          ack() {},
          retry() {
            again.push(key);
          },
        }));
        // eslint-disable-next-line no-await-in-loop
        await quiet(() => consume({ messages: batch }, e));
        messages = again;
      }
    }

    async function ingest(e, objects) {
      const messages = Object.entries(objects).map(([key, body]) => {
        e.RAW.objects.set(key, { body: JSON.stringify(body), options: {} });
        return {
          body: { key },
          ack() {},
          retry() {
            assert.fail(`${key} failed`);
          },
        };
      });
      await quiet(() => consume({ messages }, e));
    }

    /**
     * A batch whose second message, a reply in 1.1, is filed once the channel moved to edge (and,
     * with `undone`, the assignment was taken back again, its moves not planned yet).
     */
    async function staleBatch(e, undone = false, overloaded = false, refused = false) {
      await ingest(e, { [KEY('1.1')]: message('1.1', 'U1') });
      assert.deepEqual(rows(e).map((t) => t.team), ['helix']);
      during = async () => {
        during = async () => {};
        assignEdge(e);
        await change(e);
        await drain(e);
        filedUnder(e, 'edge');
        if (undone) {
          undo(e);
        }
        if (refused) {
          // The queue refuses the reply's check its job (or its isolate goes away before it).
          const { send } = e.NORMALIZE;
          e.NORMALIZE.send = async (body) => {
            if (!body.refile) {
              return send(body);
            }
            e.NORMALIZE.send = send;
            throw new Error('queue refused');
          };
        }
        if (overloaded) {
          // The reply's check after it is filed: D1 turns its first read away.
          const { prepare } = e.DB;
          e.DB.prepare = (sql) => {
            if (sql !== 'SELECT * FROM rules') {
              return prepare(sql);
            }
            e.DB.prepare = prepare;
            return {
              bind() {
                return this;
              },
              all: async () => {
                throw new Error('D1 DB is overloaded');
              },
            };
          };
        }
      };
      await (overloaded || refused ? ingestAgain : ingest)(e, {
        [KEY('2.1')]: message('2.1', 'U1'),
        [KEY('1.2')]: message('1.2', 'U2', { thread_ts: '1.1' }),
      });
    }

    it('files its thread where the rules say now', async () => {
      const e = env();
      await staleBatch(e);
      await drain(e);
      filedUnder(e, 'edge');
      assert.deepEqual(files(e), [
        `${EDGE}1.1/1.1.md`, `${EDGE}1.1/1.2.md`, `${EDGE}2.1/2.1.md`,
      ]);
    });

    it('moves the files its thread had back where its row points, the change undone', async () => {
      const e = env();
      await staleBatch(e, true);
      // The undo's plan: the reply's row says helix again, the other thread's still edge.
      await change(e);
      await drain(e);
      filedUnder(e, 'helix');
      assert.deepEqual(files(e), [
        `${HELIX}1.1/1.1.md`, `${HELIX}1.1/1.2.md`, `${HELIX}2.1/2.1.md`,
      ]);
    });

    it('queues its thread all the same when the check after it fails', async () => {
      const e = env();
      await staleBatch(e, true, true);
      // Delivered again, the reply would find its own row: only the spare job knows the folder.
      await change(e);
      await drain(e);
      filedUnder(e, 'helix');
      assert.deepEqual(files(e), [
        `${HELIX}1.1/1.1.md`, `${HELIX}1.1/1.2.md`, `${HELIX}2.1/2.1.md`,
      ]);
    });

    it('queues its thread from the folder its row named, when the queue refused its check the job', async () => {
      const e = env();
      await staleBatch(e, true, false, true);
      // Delivered again, the reply finds its own row: only threads.refile_from knows the folder.
      await change(e);
      await drain(e);
      filedUnder(e, 'helix');
      assert.deepEqual(files(e), [
        `${HELIX}1.1/1.1.md`, `${HELIX}1.1/1.2.md`, `${HELIX}2.1/2.1.md`,
      ]);
      settled(e);
    });
  });
});
