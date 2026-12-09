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
import { draftedHours, halveDrafted, TIE_SECONDS } from '../src/drafted.js';
import { d1 } from './d1.js';

const at = (s) => new Date(Date.parse('2026-06-30T10:00:00Z') + s * 1000).toISOString();
const sort = (rows) => rows.map((r) => ({ ...r }))
  .sort((a, b) => `${a.org}${a.hour}`.localeCompare(`${b.org}${b.hour}`));

/**
 * Dana (1) and Sam (2); the agent (3). ACME's thread `a:1` and its continuation `a:2` (one entry,
 * `a:1`), Globex's `g:1`.
 */
function setup() {
  const db = d1({
    people: [{ id: 1, name: 'Dana' }, { id: 2, name: 'Sam' },
      { id: 3, name: 'Agent', email: 'agent@opspile.invalid' }],
  });
  const thread = (key, org, logical = null) => db.sqlite.prepare(`INSERT INTO threads (thread,
    source, tenant, channel_id, root_id, team, org, kind, path, updated_at, logical_thread)
    VALUES (?, 'slack', 'T', ?, '1', 'edge', ?, 'channel', ?, ?, ?)`)
    .run(key, `C-${org}`, org, `${org}/${key}`, at(0), logical);
  thread('a:1', 'acme');
  thread('a:2', 'acme', 'a:1');
  thread('g:1', 'globex');
  let id = 0;
  const message = (key, person, s, deleted = 0) => {
    id += 1;
    db.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, person,
      deleted) VALUES ('slack', 'T', ?, ?, ?, ?, ?, ?)`)
      .run(`C-${key[0]}`, String(id), key, at(s), person, deleted);
    return String(id);
  };
  const app = (key, person, s) => {
    id += 1;
    db.sqlite.prepare(`INSERT INTO app_posts (source, tenant, channel_id, id, thread, person, at)
      VALUES ('slack', 'T', ?, ?, ?, ?, ?)`).run(`C-${key[0]}`, String(id), key, person, at(s));
  };
  const event = (entry, s, more = {}) => {
    const e = {
      action: 'sent', how: 'me', person: 1, origin: 3, origin_agent: 1, ...more,
    };
    db.sqlite.prepare(`INSERT INTO draft_events (thread, draft, action, how, person, origin,
      origin_agent, org, at) VALUES (?, 'd', ?, ?, ?, ?, ?, '', ?)`)
      .run(entry, e.action, e.how, e.person, e.origin, e.origin_agent, at(s));
  };
  return {
    db, message, app, event,
  };
}

describe('draftedHours', () => {
  it('ties an accepted draft to your latest message in its entry just before it was sent', async () => {
    const {
      db, message, event,
    } = setup();
    message('a:1', 1, -30);
    // In the entry's continuation, a second before its event: this one.
    message('a:2', 1, -1);
    event('a:1', 0);
    // Someone else's message in between is not yours.
    message('g:1', 1, 100);
    message('g:1', 2, 101);
    event('g:1', 101.5);
    assert.deepEqual(sort(await draftedHours(db, 1, at(-3600))), [
      {
        org: 'acme', hour: '2026-06-30T09', n: 1,
      },
      {
        org: 'globex', hour: '2026-06-30T10', n: 1,
      },
    ]);
  });

  it('counts the agent\'s drafts and a colleague\'s, not your own, nor what was not sent', async () => {
    const {
      db, message, event,
    } = setup();
    message('a:1', 1, 10);
    event('a:1', 11, { origin: 1, origin_agent: 0 });
    message('a:1', 1, 20);
    event('a:1', 21, { action: 'discarded' });
    message('a:1', 1, 30);
    event('a:1', 31, { how: 'agent' });
    message('a:1', 1, 40);
    event('a:1', 41, { origin: 2, origin_agent: 0 });
    // Your colleague's event is theirs.
    message('a:1', 1, 50);
    event('a:1', 51, { person: 2, origin: 3 });
    assert.deepEqual(sort(await draftedHours(db, 1, at(-3600))), [
      {
        org: 'acme', hour: '2026-06-30T10', n: 1,
      },
    ]);
  });

  it('ties nothing too long before, deleted, or before `since`, and a message once', async () => {
    const {
      db, message, event,
    } = setup();
    message('a:1', 1, 0);
    event('a:1', TIE_SECONDS + 1);
    // The draft's message, deleted since: not the one before it either.
    message('a:1', 1, 190);
    message('a:1', 1, 200, 1);
    event('a:1', 201);
    message('g:1', 1, 300);
    event('g:1', 301);
    event('g:1', 302);
    assert.deepEqual(sort(await draftedHours(db, 1, at(-3600))), [
      {
        org: 'globex', hour: '2026-06-30T10', n: 1,
      },
    ]);
    assert.deepEqual(await draftedHours(db, 1, at(400)), []);
  });

  it('leaves out a draft sent as the app: the bot\'s message, not yours', async () => {
    const {
      db, message, app, event,
    } = setup();
    message('a:1', 1, 0);
    app('a:2', 1, 0.5);
    event('a:1', 1, { how: 'app' });
    assert.deepEqual(await draftedHours(db, 1, at(-3600)), []);
  });
});

describe('halveDrafted', () => {
  it('halves an hour whose messages were all accepted drafts, and keeps a zeroed one 0', () => {
    const posted = [
      {
        org: 'a', hour: '2026-06-30T09', n: 2, w: 1,
      },
      {
        org: 'a', hour: '2026-06-30T10', n: 3, w: 1,
      },
      {
        org: 'b', hour: '2026-06-30T10', n: 1, w: 0,
      },
      {
        org: 'c', hour: '2026-06-30T10', n: 1, w: 1,
      },
    ];
    const drafted = [
      { org: 'a', hour: '2026-06-30T09', n: 2 },
      { org: 'a', hour: '2026-06-30T10', n: 1 },
      { org: 'b', hour: '2026-06-30T10', n: 1 },
    ];
    assert.deepEqual(halveDrafted(posted, drafted).map((r) => r.w), [0.5, 1, 0, 1]);
    assert.deepEqual(halveDrafted(posted, []), posted);
  });
});
