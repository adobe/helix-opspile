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
import { inbox, searchInbox } from '../src/api.js';
import {
  PERSONAL_CHANNEL_DAYS, PERSONAL_DRAFTED_DAYS, inPersonalInbox, inPersonalView, mayPost, mayWork,
} from '../src/shares.js';
import { setMark } from '../src/standing.js';
import { indexMessage, recordMentions } from '../src/threads.js';
import { d1 } from './d1.js';

const DAY = 24 * 60 * 60 * 1000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const ME = {
  id: 2, email: 'dana@staff.example', name: 'Dana', teams: [],
};

// Channels of made-up customers: C-OLD last had Dana 120 days ago, C-NEW 10 days ago.
let n = 0;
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
    at,
    title: thread,
    path: `${thread}/`,
  }).then(() => `slack:E1:${channelId}:${thread}.${n}`);
};
const fresh = (teams = []) => d1({
  teams: [{ slug: 'helix', name: 'Helix' }],
  people: [{ id: 1, name: 'Sam' }, {
    id: 2, name: 'Dana', staff: 1, teams,
  }],
});
/**
 * Dana's post in `thread` at `at` was a draft she sent (src/drafted.js): a `sent` event of hers a
 * second after it, of a draft the agent (`agent`) wrote first, or Sam (`origin` 1) or she (2).
 */
const sent = (DB, thread, at, { origin = 3, agent = 1 } = {}) => DB.sqlite.prepare(`INSERT INTO
    draft_events (thread, draft, action, how, person, origin, origin_agent, at)
    VALUES (?, 'd', 'sent', 'me', 2, ?, ?, ?)`)
  .run(thread, origin, agent, new Date(Date.parse(at) + 1000).toISOString());
const listed = async (DB) => (await inbox({ DB }, ME, null, { personal: true })).threads
  .map((t) => t.thread).sort();

/** Dana last posted in `old` long ago, in `fresh` lately; Sam's threads fill both. */
async function seed(DB) {
  await say(DB, {
    thread: 'old-drive-by', channelId: 'C-OLD', person: 2, at: ago(120),
  });
  await say(DB, {
    thread: 'old-sam', channelId: 'C-OLD', person: 1, at: ago(5),
  });
  await say(DB, {
    thread: 'new-dana', channelId: 'C-NEW', person: 2, at: ago(10),
  });
  await say(DB, {
    thread: 'new-sam', channelId: 'C-NEW', person: 1, at: ago(3),
  });
}

describe('channels fade from the personal list', () => {
  it('keeps recent channels, and your own threads in old ones, but not their other threads', async () => {
    const DB = fresh();
    await seed(DB);
    assert.equal(PERSONAL_CHANNEL_DAYS, 90);
    assert.deepEqual(await listed(DB), ['new-dana', 'new-sam', 'old-drive-by']);
  });

  it('keeps a thread you were mentioned in, whenever, and brings the channel back with a new one', async () => {
    const DB = fresh();
    await seed(DB);
    const m = await say(DB, {
      thread: 'old-sam2', channelId: 'C-OLD', person: 1, at: ago(100),
    });
    await recordMentions(DB, { thread: 'old-sam2', message: m, at: ago(100) }, [{ person: 2, via: 'id' }]);
    assert.deepEqual(await listed(DB), ['new-dana', 'new-sam', 'old-drive-by', 'old-sam2']);
    // A fresh mention in another thread of the old channel: all of it is back.
    const k = await say(DB, {
      thread: 'old-sam3', channelId: 'C-OLD', person: 1, at: ago(2),
    });
    await recordMentions(DB, { thread: 'old-sam3', message: k, at: ago(2) }, [{ person: 2, via: 'id' }]);
    assert.deepEqual(await listed(DB), [
      'new-dana', 'new-sam', 'old-drive-by', 'old-sam', 'old-sam2', 'old-sam3',
    ]);
  });

  it('keeps what you follow in an old channel', async () => {
    const DB = fresh();
    await seed(DB);
    DB.sqlite.prepare('INSERT INTO person_follows (person, tech, added_at) VALUES (2, \'xw\', ?)')
      .run(ago(200));
    DB.sqlite.prepare('INSERT INTO thread_tech (thread, tech, p) VALUES (\'old-sam\', \'xw\', 1)').run();
    assert.deepEqual(await listed(DB), ['new-dana', 'new-sam', 'old-drive-by', 'old-sam']);
  });

  it('keeps the old channels of a customer you starred, and not those of one you did not', async () => {
    const DB = fresh();
    await seed(DB);
    await say(DB, {
      thread: 'other-drive-by', channelId: 'C-OTHER', org: 'other', person: 2, at: ago(150),
    });
    await say(DB, {
      thread: 'other-sam', channelId: 'C-OTHER', org: 'other', person: 1, at: ago(4),
    });
    assert.ok(!(await listed(DB)).includes('old-sam'));
    await setMark(DB, 2, { org: 'acme', mark: 'star' }, ago(1));
    const after = await listed(DB);
    assert.ok(after.includes('old-sam'));
    assert.ok(!after.includes('other-sam'));
    // A starred customer's channel you never posted in is not brought in.
    await say(DB, {
      thread: 'stranger', channelId: 'C-NEVER', person: 1, at: ago(1),
    });
    assert.ok(!(await listed(DB)).includes('stranger'));
  });

  it('still lets a muted customer off the list, old or recent', async () => {
    const DB = fresh();
    await seed(DB);
    await setMark(DB, 2, { org: 'acme', mark: 'mute' }, ago(1));
    assert.deepEqual(await listed(DB), []);
  });

  it('does not change who may work or post in the old channel, nor its personal view', async () => {
    const DB = fresh();
    await seed(DB);
    const env = { DB };
    const place = {
      source: 'slack', tenant: 'E1', channel_id: 'C-OLD', thread: 'old-sam',
    };
    assert.equal(await mayWork(env, ME)(['ops'], place), true);
    assert.equal(await mayPost(env, ME)(['ops'], place), true);
    const stranger = { id: 1, email: 'sam@staff.example', teams: [] };
    assert.equal(await mayWork(env, stranger)(['ops'], { ...place, channel_id: 'C-NEVER' }), false);
    const { results } = await DB.prepare(`SELECT t.thread FROM threads t
      WHERE ${inPersonalView('t', '?1')} ORDER BY t.thread`).bind(ME.id).all();
    assert.deepEqual(results.map((r) => r.thread), [
      'old-drive-by', 'new-dana', 'new-sam', 'old-sam',
    ].sort());
  });

  it('lists the whole of a re-threaded entry you posted in one old member of', async () => {
    const DB = fresh();
    await seed(DB);
    await say(DB, {
      thread: 'old-root', channelId: 'C-OLD', person: 1, at: ago(130),
    });
    await say(DB, {
      thread: 'old-mine', channelId: 'C-OLD', person: 2, at: ago(120),
    });
    await say(DB, {
      thread: 'old-reply', channelId: 'C-OLD', person: 1, at: ago(1),
    });
    DB.sqlite.prepare(`UPDATE threads SET logical_thread = 'old-root'
      WHERE thread IN ('old-root', 'old-mine', 'old-reply')`).run();
    const { threads } = await inbox({ DB }, ME, null, { personal: true });
    // One row for the entry, by its root: all three members, the latest reply's time.
    const rows = threads.filter((t) => /^old-/.test(t.thread) && t.thread !== 'old-drive-by'
      && t.thread !== 'old-sam');
    assert.deepEqual(rows.map((t) => [t.thread, t.messages]), [['old-root', 3]]);
    assert.ok(rows[0].last_at > ago(2) && rows[0].last_at < ago(0));
    assert.ok(!threads.some((t) => t.last_at === ago(120)));
    // Unread: her own post's mark is older than the reply, so no member is read up to it.
    const read = DB.sqlite.prepare(`SELECT MAX(read_at) AS at FROM watermarks
      WHERE person = 2 AND thread IN ('old-root', 'old-mine', 'old-reply')`).get().at;
    assert.ok(!read || read < rows[0].last_at);
    // And not counted as unread outside the personal view.
    assert.deepEqual((await inbox({ DB }, ME, null, { personal: true })).elsewhere || [], []);
  });

  it('counts an unread thread of a faded channel elsewhere, for the viewer\'s team', async () => {
    const DB = fresh(['helix']);
    await seed(DB);
    const me = { ...ME, teams: [{ slug: 'helix', name: 'Helix' }] };
    const { threads, elsewhere } = await inbox({ DB }, me, null, { personal: true });
    assert.ok(!threads.some((t) => t.thread === 'old-sam'));
    // Sam's unread thread of C-OLD is off the list, so the Helix inbox has it to read.
    assert.deepEqual(elsewhere.map((e) => [e.slug, e.unread]), [['helix', 1]]);
    // Once read, it is not.
    DB.sqlite.prepare(`INSERT INTO watermarks (person, thread, read_at, via, updated_at)
      VALUES (2, 'old-sam', ?1, 'open', ?1)`).run(ago(0));
    assert.deepEqual((await inbox({ DB }, me, null, { personal: true })).elsewhere, []);
  });

  it('still finds a faded channel\'s threads in personal search, as before it faded', async () => {
    const DB = fresh();
    await seed(DB);
    const found = await searchInbox({ DB }, ME, null, '#old', {
      personal: true, entity: 'channel:slack:E1:C-OLD',
    });
    assert.deepEqual(found.threads.map((t) => t.thread).sort(), ['old-drive-by', 'old-sam']);
    // A muted customer's are not, as before.
    await setMark(DB, 2, { org: 'acme', mark: 'mute' }, ago(1));
    assert.deepEqual((await searchInbox({ DB }, ME, null, '#old', {
      personal: true, entity: 'channel:slack:E1:C-OLD',
    })).threads, []);
  });

  it('is searched by index, each side of the OR, the accepted drafts too', async () => {
    const DB = fresh();
    const plan = DB.sqlite.prepare(`EXPLAIN QUERY PLAN SELECT t.thread FROM threads t
      WHERE ${inPersonalInbox('t', '?1')}`).all().map((r) => r.detail).join('\n');
    assert.doesNotMatch(plan, /SCAN t\b/);
    assert.match(plan, /MULTI-INDEX OR/);
    assert.match(plan, /messages_person_at/);
    assert.doesNotMatch(plan, /SCAN (messages|mentions)\b/);
    // The drafts: Dana's sent events, each tied to its message through the entry's threads.
    assert.match(plan, /SEARCH d USING INDEX draft_events_sent \(person=\? AND at>\?\)/);
    assert.match(plan, /SEARCH m USING INDEX messages_thread \(thread=\? AND at>\? AND at<\?\)/);
    assert.doesNotMatch(plan, /SCAN (d|m|n|c|x|draft_events|threads)\b/);
    assert.doesNotMatch(plan, /CORRELATED LIST SUBQUERY/);
  });
});

describe('an accepted draft keeps a channel in the personal list for half as long', () => {
  /**
   * Dana's posts in C-DRAFT (`[days ago, how]`: `agent` and `sam` drafts of theirs she sent,
   * `own` one she wrote the first version of and sent, `words` one of her own words, `mention`
   * a mention of her in Sam's thread there), and Sam's thread there 3 days ago: whether it is
   * listed.
   */
  const listedWith = async (posts) => {
    const DB = fresh();
    for (const [i, [days, how]] of posts.entries()) {
      const thread = `draft-${i}`;
      if (how === 'mention') {
        // eslint-disable-next-line no-await-in-loop
        const m = await say(DB, {
          thread, channelId: 'C-DRAFT', person: 1, at: ago(days),
        });
        // eslint-disable-next-line no-await-in-loop
        await recordMentions(DB, { thread, message: m, at: ago(days) }, [{ person: 2, via: 'id' }]);
      } else {
        // eslint-disable-next-line no-await-in-loop
        await say(DB, {
          thread, channelId: 'C-DRAFT', person: 2, at: ago(days),
        });
        if (how !== 'words') {
          sent(DB, thread, ago(days), {
            agent: how === 'agent' ? 1 : 0, origin: { agent: 3, sam: 1, own: 2 }[how],
          });
        }
      }
    }
    await say(DB, {
      thread: 'draft-sam', channelId: 'C-DRAFT', person: 1, at: ago(3),
    });
    const all = await listed(DB);
    // Her own threads stay, whatever their age, as their channel fades.
    assert.deepEqual(all.filter((t) => t !== 'draft-sam'), posts.map((_, i) => `draft-${i}`));
    return all.includes('draft-sam');
  };

  it('is 45 days after a draft of the agent\'s or a colleague\'s she sent', async () => {
    assert.equal(PERSONAL_DRAFTED_DAYS, 45);
    assert.equal(await listedWith([[30, 'agent']]), true);
    assert.equal(await listedWith([[60, 'agent']]), false);
    assert.equal(await listedWith([[60, 'sam']]), false);
    assert.equal(await listedWith([[60, 'agent'], [50, 'sam']]), false);
  });

  it('stays 90 days after a post of her own words, a draft of her own, or a mention', async () => {
    assert.equal(await listedWith([[60, 'words']]), true);
    assert.equal(await listedWith([[60, 'own']]), true);
    assert.equal(await listedWith([[60, 'mention']]), true);
    assert.equal(await listedWith([[100, 'words']]), false);
    // Her own words long ago, a draft lately: the draft's 45 days.
    assert.equal(await listedWith([[100, 'words'], [40, 'agent']]), true);
    assert.equal(await listedWith([[100, 'words'], [50, 'agent']]), false);
    // A draft lately, her own words within 90 days: those.
    assert.equal(await listedWith([[80, 'words'], [50, 'agent']]), true);
  });

  it('ties a draft to its message as her involvement does, by its `sent` event', async () => {
    // An event no message of hers ties to (sent long after it) leaves the post her own words.
    const DB = fresh();
    await say(DB, {
      thread: 'late', channelId: 'C-DRAFT', person: 2, at: ago(60),
    });
    sent(DB, 'late', new Date(Date.parse(ago(60)) + 10 * 60 * 1000).toISOString());
    // And one that ties to nothing at all does not take every other channel off the list.
    sent(DB, 'nowhere', ago(70));
    await say(DB, {
      thread: 'draft-sam', channelId: 'C-DRAFT', person: 1, at: ago(3),
    });
    assert.deepEqual(await listed(DB), ['draft-sam', 'late']);
  });
});
