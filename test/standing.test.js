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
import { inbox } from '../src/api.js';
import {
  customerStanding, involvementOf, mutedOf, regularsOf, setMark, standingOf, withStarred,
} from '../src/standing.js';
import { indexMessage, recordMentions } from '../src/threads.js';
import { d1 } from './d1.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-06-30T12:00:00Z');
const ago = (days) => new Date(NOW - days * DAY).toISOString();

const hour = (at) => at.slice(0, 13);
/** `n` posting hours of customer `org`, one every `every` hours from `days` ago back. */
const hours = (org, n, days, every = 1) => Array.from({ length: n }, (_, i) => ({
  org, hour: hour(new Date(NOW - days * DAY - i * every * 60 * 60 * 1000).toISOString()), w: 1,
}));

describe('involvementOf', () => {
  it('counts posting hours, each halved every two weeks of its age', () => {
    const s = involvementOf([...hours('a', 1, 0), ...hours('b', 1, 14), ...hours('c', 4, 28)], NOW);
    assert.equal(s.get('a'), 1);
    assert.equal(s.get('b'), 0.5);
    // Four hours four weeks ago weigh about as much as one now.
    assert.ok(s.get('c') > 0.99 && s.get('c') < 1);
  });

  it('weighs an hour by its w, and leaves out what weighs nothing or is past 90 days', () => {
    const s = involvementOf([
      { org: 'a', hour: hour(ago(0)), w: 0.5 }, { org: 'b', hour: hour(ago(0)), w: 0 },
      ...hours('c', 5, 91), { org: null, hour: hour(ago(0)), w: 1 },
    ], NOW);
    assert.deepEqual([...s.keys()], ['a']);
    assert.ok(s.get('a') > 0.48 && s.get('a') <= 0.5);
  });
});

describe('regularsOf', () => {
  it('takes those with about three posting hours this week, most involved first', () => {
    assert.deepEqual(regularsOf(involvementOf([
      // Every day of the last two weeks; four hours yesterday; seven a fortnight ago.
      ...hours('a', 14, 0, 24), ...hours('b', 4, 1), ...hours('c', 7, 14),
      // Drive-by posts, and a busy afternoon two months ago.
      ...hours('d', 2, 0), ...hours('e', 1, 3), ...hours('f', 30, 60),
    ], NOW)), ['a', 'b', 'c']);
  });

  it('takes no single afternoon beside the customers you work in', () => {
    assert.deepEqual(regularsOf(involvementOf([...hours('a', 10, 0, 24), ...hours('b', 2, 0)], NOW)), ['a']);
  });

  it('lowers the bar for someone who posts little, but not below one and a half hours', () => {
    const light = involvementOf([...hours('a', 4, 0), ...hours('b', 2, 0), ...hours('c', 1, 0)], NOW);
    assert.deepEqual(regularsOf(light), ['a', 'b']);
    assert.deepEqual(regularsOf({ a: 1.2, b: 0.5 }), []);
    // Next to a busy one, the bar is the usual one.
    assert.deepEqual(regularsOf({ a: 40, b: 2.5, c: 3 }), ['a', 'c']);
  });

  it('has none without posting hours', () => {
    assert.deepEqual(regularsOf(new Map()), []);
    assert.deepEqual(regularsOf({ a: 0 }), []);
    assert.deepEqual(regularsOf(null), []);
  });
});

describe('standingOf', () => {
  it('is active where you posted or were mentioned in two weeks', () => {
    const s = standingOf([
      ...hours('a', 5, 1),
      ...hours('b', 5, 20),
      ...hours('c', 1, 3),
      { ...hours('e', 1, 1)[0], w: 0, seen: 0 },
    ], ['d', null], NOW);
    assert.deepEqual(s.regular, ['a']);
    assert.deepEqual(s.active, ['a', 'c', 'd']);
    assert.deepEqual(Object.keys(s.score), ['a', 'b', 'c']);
    assert.equal(s.score.c, 0.86);
  });
});

describe('withStarred', () => {
  it('adds what you starred to your regulars, after those of your messages', () => {
    const s = { regular: ['b', 'a'], active: ['a'] };
    assert.deepEqual(withStarred(s, ['d', 'a', 'c', 'd', null]), {
      regular: ['b', 'a', 'c', 'd'], active: ['a'], starred: ['a', 'c', 'd'],
    });
    assert.deepEqual(withStarred(s, []), { ...s, starred: [] });
  });
});

describe('customerStanding', () => {
  it('counts your messages of the last 90 days by customer, and your mentions of two weeks', async () => {
    const db = d1({ people: [{ id: 1, name: 'Dana' }, { id: 2, name: 'Sam' }] });
    const thread = (key, org) => db.sqlite.prepare(`INSERT INTO threads (thread, source, tenant,
      channel_id, root_id, team, org, kind, path, updated_at)
      VALUES (?, 'slack', 'T', ?, '1', 'edge', ?, 'channel', ?, ?)`)
      .run(key, `C-${org}`, org, `${org}/${key}`, ago(0));
    let id = 0;
    const message = (key, person, at, deleted = 0) => {
      id += 1;
      db.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, person,
        deleted) VALUES ('slack', 'T', ?, ?, ?, ?, ?, ?)`)
        .run(`C-${key.split(':')[0]}`, String(id), key, at, person, deleted);
    };
    thread('a:1', 'a');
    thread('b:1', 'b');
    thread('c:1', 'c');
    thread('d:1', 'd');
    for (let i = 0; i < 9; i += 1) {
      message('a:1', 1, ago(2 + i / 24));
    }
    // Deleted, someone else's, or too old: not counted.
    for (let i = 0; i < 20; i += 1) {
      message('b:1', 1, ago(2), 1);
    }
    for (let i = 0; i < 20; i += 1) {
      message('b:1', 2, ago(2));
    }
    for (let i = 0; i < 20; i += 1) {
      message('c:1', 1, ago(120));
    }
    message('b:1', 1, ago(30));
    message('c:1', 1, ago(30));
    db.sqlite.prepare(`INSERT INTO mentions (thread, message, person, at, via)
      VALUES ('d:1', 'm', 1, ?, 'id'), ('c:1', 'n', 1, ?, 'id')`).run(ago(5), ago(40));
    const s = await customerStanding(db, 1, NOW);
    assert.deepEqual(s, {
      regular: ['a'], active: ['a', 'd'], score: { a: 8.08, b: 0.23, c: 0.23 }, starred: [],
    });
  });

  it('counts an hour of only accepted drafts for half', async () => {
    const db = d1({ people: [{ id: 1, name: 'Dana' }, { id: 3, name: 'Agent' }] });
    db.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, team, org,
      kind, path, updated_at) VALUES ('a:1', 'slack', 'T', 'CA', '1', 'edge', 'a', 'channel', 'a/',
      ?), ('b:1', 'slack', 'T', 'CB', '1', 'edge', 'b', 'channel', 'b/', ?)`).run(ago(0), ago(0));
    const post = (id, thread, at) => db.sqlite.prepare(`INSERT INTO messages (source, tenant,
      channel_id, id, thread, at, person) VALUES ('slack', 'T', ?, ?, ?, ?, 1)`)
      .run(thread === 'a:1' ? 'CA' : 'CB', id, thread, at);
    const sent = (thread, at) => db.sqlite.prepare(`INSERT INTO draft_events (thread, draft, action,
      how, person, origin, origin_agent, at) VALUES (?, 'd', 'sent', 'me', 1, 3, 1, ?)`)
      .run(thread, at);
    // The same hour in each: in `a` only the agent's draft she sent, in `b` that and her own.
    const at = '2026-06-30T11:10:00.000Z';
    const later = '2026-06-30T11:20:00.000Z';
    post('1', 'a:1', at);
    sent('a:1', '2026-06-30T11:10:00.500Z');
    post('2', 'b:1', at);
    sent('b:1', '2026-06-30T11:10:00.500Z');
    post('3', 'b:1', later);
    const s = await customerStanding(db, 1, NOW);
    assert.equal(s.score.a, 0.5);
    assert.equal(s.score.b, 1);
  });
});

describe('customer marks', () => {
  /** Dana (1) posts in `a`'s channel in 9 hours two days ago; a mention in `c`. */
  async function marked() {
    const db = d1({ people: [{ id: 1, name: 'Dana' }] });
    db.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, team, org,
      kind, path, updated_at) VALUES ('a:1', 'slack', 'T', 'CA', '1', 'edge', 'a', 'channel', 'a/',
      ?), ('c:1', 'slack', 'T', 'CC', '1', 'edge', 'c', 'channel', 'c/', ?)`).run(ago(0), ago(0));
    for (let i = 0; i < 9; i += 1) {
      db.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, person)
        VALUES ('slack', 'T', 'CA', ?, 'a:1', ?, 1)`).run(String(i), ago(2 + i / 24));
    }
    db.sqlite.prepare(`INSERT INTO mentions (thread, message, person, at, via)
      VALUES ('c:1', 'm', 1, ?, 'id')`).run(ago(3));
    return db;
  }

  it('leaves out of your regulars what you posted before you took a customer out of them', async () => {
    const db = await marked();
    assert.deepEqual((await customerStanding(db, 1, NOW)).regular, ['a']);
    assert.deepEqual(await setMark(db, 1, { org: 'a', mark: 'unstar' }, ago(1)), { was: null, starred: null });
    const s = await customerStanding(db, 1, NOW);
    // Still active: you posted there lately.
    assert.deepEqual(s, {
      regular: [], active: ['a', 'c'], score: {}, starred: [],
    });
    // Undone, the row goes.
    assert.deepEqual(await setMark(db, 1, { org: 'a', mark: 'unstar', at: null }, ago(0)), { was: ago(1), starred: null });
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM customer_marks').get().n, 0);
    assert.deepEqual((await customerStanding(db, 1, NOW)).regular, ['a']);
  });

  it('leaves out what came before you muted a customer, for regulars and for being active', async () => {
    const db = await marked();
    await setMark(db, 1, { org: 'a', mark: 'mute' }, ago(1));
    await setMark(db, 1, { org: 'c', mark: 'mute' }, ago(1));
    assert.deepEqual(await customerStanding(db, 1, NOW), {
      regular: [], active: [], score: {}, starred: [],
    });
  });

  it('makes what you starred a regular, active or not, until you unstar it', async () => {
    const db = await marked();
    // `c` has no message of yours, `z` neither a message nor a mention.
    assert.deepEqual(await setMark(db, 1, { org: 'c', mark: 'star' }, ago(1)), { was: null });
    await setMark(db, 1, { org: 'z', mark: 'star' }, ago(1));
    assert.deepEqual(await customerStanding(db, 1, NOW), {
      regular: ['a', 'c', 'z'], active: ['a', 'c'], score: { a: 8.08 }, starred: ['c', 'z'],
    });
    // Unstarring a starred regular takes it out of your regulars: the star goes, and so do its
    // messages so far.
    assert.deepEqual(await setMark(db, 1, { org: 'a', mark: 'star' }, ago(1)), { was: null });
    assert.deepEqual(await setMark(db, 1, { org: 'a', mark: 'unstar' }, ago(0.5)), { was: null, starred: ago(1) });
    assert.deepEqual((await customerStanding(db, 1, NOW)).regular, ['c', 'z']);
    const row = db.sqlite.prepare('SELECT * FROM customer_marks WHERE org = ?').get('a');
    assert.deepEqual([row.starred_at, row.unstarred_at], [null, ago(0.5)]);
    // Its undo puts back both: the star, and no unstar.
    await setMark(db, 1, {
      org: 'a', mark: 'unstar', at: null, starred: ago(1),
    }, ago(0));
    assert.deepEqual(await customerStanding(db, 1, NOW), {
      regular: ['a', 'c', 'z'], active: ['a', 'c'], score: { a: 8.08 }, starred: ['a', 'c', 'z'],
    });
    // An undo of a star leaves no row behind.
    assert.deepEqual(await setMark(db, 1, { org: 'z', mark: 'star', at: null }, ago(0)), { was: ago(1) });
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM customer_marks WHERE org = ?').get('z').n, 0);
    // An undo of an unstar that names no star leaves the star as it is.
    await setMark(db, 1, { org: 'c', mark: 'unstar', at: null }, ago(0));
    assert.deepEqual((await customerStanding(db, 1, NOW)).starred, ['a', 'c']);
  });

  it('only takes the star off a customer that is a regular by it alone', async () => {
    // Besides `a` (the bar is three posting hours), three hours in `j`'s channel five days ago:
    // not yet a regular by them.
    const db = await marked();
    db.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, team, org,
      kind, path, updated_at) VALUES ('j:1', 'slack', 'T', 'CJ', '1', 'edge', 'j', 'channel', 'j/',
      ?)`).run(ago(0));
    const post = (id, at) => db.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id,
      id, thread, at, person) VALUES ('slack', 'T', 'CJ', ?, 'j:1', ?, 1)`).run(id, at);
    for (let i = 0; i < 3; i += 1) {
      post(`j${i}`, ago(5 + i / 24));
    }
    const standing = () => customerStanding(db, 1, NOW);
    assert.deepEqual([(await standing()).regular, (await standing()).score.j], [['a'], 2.34]);
    await setMark(db, 1, { org: 'j', mark: 'star' }, ago(1));
    assert.deepEqual((await standing()).regular, ['a', 'j']);
    assert.deepEqual(await setMark(db, 1, { org: 'j', mark: 'unstar' }, ago(0.5)), { was: null, starred: ago(1) });
    assert.deepEqual((await standing()).regular, ['a']);
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM customer_marks').get().n, 0);
    // Its hours keep counting: one more makes it a regular, as it would have before the star.
    // Had the unstar discounted them, that hour alone would be far from the bar.
    post('j3', ago(0.25));
    assert.deepEqual([(await standing()).regular, (await standing()).score.j], [['a', 'j'], 3.33]);
    // Undone, it is starred again.
    await setMark(db, 1, {
      org: 'j', mark: 'unstar', at: null, starred: ago(1),
    }, ago(0));
    assert.deepEqual((await standing()).starred, ['j']);
  });

  it('leaves a star when you mute the customer, and its threads leave the list all the same', async () => {
    const db = await marked();
    await setMark(db, 1, { org: 'c', mark: 'star' }, ago(2));
    await setMark(db, 1, { org: 'c', mark: 'mute' }, ago(1));
    assert.deepEqual(await mutedOf(db, 1), ['c']);
    await setMark(db, 1, { org: 'c', mark: 'mute', at: null }, ago(0));
    assert.deepEqual((await customerStanding(db, 1, NOW)).starred, ['c']);
  });

  it('takes a mark of star, unstar or mute, and a time before now to undo it', async () => {
    const db = d1({ people: [{ id: 1, name: 'Dana' }] });
    assert.equal((await setMark(db, 1, { org: 'a', mark: 'pin' })).status, 400);
    assert.equal((await setMark(db, 1, { org: 'a', mark: 'toString' })).status, 400);
    assert.equal((await setMark(db, 1, {
      org: 'a', mark: 'unstar', at: null, starred: 'later',
    })).status, 400);
    assert.equal((await setMark(db, 1, { org: '', mark: 'mute' })).status, 400);
    assert.equal((await setMark(db, 1, { org: 'a', mark: 'mute', at: 'later' })).status, 400);
    assert.equal((await setMark(db, 1, { org: 'a', mark: 'mute', at: '2999-01-01T00:00:00Z' })).status, 400);
  });
});

describe('a muted customer in the personal view', () => {
  const me = {
    id: 2, email: 'dana@staff.example', name: 'Dana', teams: [],
  };
  let n = 0;
  // Yesterday, so that the channels stay within the personal list's window (PERSONAL_CHANNEL_DAYS).
  const day = new Date(Date.now() - DAY).toISOString().slice(0, 10);
  const minute = (m) => `${day}T10:${String(m).padStart(2, '0')}:00.000Z`;
  const say = (DB, {
    thread, channelId, org = 'acme', person = null, at,
  }) => {
    n += 1;
    return indexMessage(DB, {
      source: 'slack',
      tenant: 'E1',
      channelId,
      org,
      team: 'helix',
      kind: 'channel',
      counted: true,
      staff: Boolean(person),
      person,
      rootId: thread,
      id: `${thread}.${n}`,
      thread,
      at: minute(at),
      title: thread,
      path: `${thread}/`,
    }).then(() => `slack:E1:${channelId}:${thread}.${n}`);
  };
  const listed = async (DB) => (await inbox({ DB }, me, null, { personal: true })).threads
    .map((t) => t.thread).sort();

  it('leaves it until you post in one of its threads again, then all of it is back', async () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix' }], people: [{ id: 1, name: 'Sam' }, { id: 2, name: 'Dana', staff: 1 }] });
    await say(DB, {
      thread: 'a1', channelId: 'C1', person: 2, at: 1,
    });
    await say(DB, {
      thread: 'b1', channelId: 'C2', person: 2, at: 2,
    });
    await say(DB, {
      thread: 'o1', channelId: 'C3', org: 'other', person: 2, at: 3,
    });
    assert.deepEqual(await listed(DB), ['a1', 'b1', 'o1']);
    await setMark(DB, 2, { org: 'acme', mark: 'mute' }, minute(10));
    assert.deepEqual(await listed(DB), ['o1']);
    assert.deepEqual(await mutedOf(DB, 2), ['acme']);
    // Someone else posting does not bring it back, nor does a mention of you: you did not act.
    await say(DB, {
      thread: 'a2', channelId: 'C1', person: 1, at: 11,
    });
    const m = await say(DB, {
      thread: 'b2', channelId: 'C2', person: 1, at: 12,
    });
    await recordMentions(DB, { thread: 'b2', message: m, at: minute(13) }, [{ person: 2, via: 'id' }]);
    assert.deepEqual(await listed(DB), ['o1']);
    // Posting in C1 lifts the mute: every channel of the customer is back.
    await say(DB, {
      thread: 'a3', channelId: 'C1', person: 2, at: 14,
    });
    assert.deepEqual(await listed(DB), ['a1', 'a2', 'a3', 'b1', 'b2', 'o1']);
    assert.deepEqual(await mutedOf(DB, 2), []);
  });

  it('leaves what you follow of it out too, whatever its activity, until you act on it', async () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix' }], people: [{ id: 1, name: 'Sam' }, { id: 2, name: 'Dana', staff: 1 }] });
    DB.sqlite.prepare(`INSERT INTO person_follows (person, tech, added_at)
      VALUES (2, 'xw', ?)`).run(minute(0));
    await say(DB, {
      thread: 'f1', channelId: 'C1', person: 1, at: 1,
    });
    await say(DB, {
      thread: 'f2', channelId: 'C1', person: 1, at: 2,
    });
    for (const t of ['f1', 'f2']) {
      DB.sqlite.prepare('INSERT INTO thread_tech (thread, tech, p) VALUES (?, \'xw\', 1)').run(t);
    }
    assert.deepEqual(await listed(DB), ['f1', 'f2']);
    await setMark(DB, 2, { org: 'acme', mark: 'mute' }, minute(10));
    assert.deepEqual(await listed(DB), []);
    await say(DB, {
      thread: 'f2', channelId: 'C1', person: 1, at: 11,
    });
    assert.deepEqual(await listed(DB), []);
    await say(DB, {
      thread: 'f2', channelId: 'C1', person: 2, at: 12,
    });
    assert.deepEqual(await listed(DB), ['f1', 'f2']);
  });
});
