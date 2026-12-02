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
import { dueProfiles, refreshProfiles } from '../src/profilerefresh.js';
import { orgProfile } from '../src/orgprofile.js';
import { teamProfile } from '../src/teamprofile.js';
import { d1 } from './d1.js';

// Made-up teams, people and customers only.
const NOW = new Date('2026-11-25T12:00:00Z');
const H = 3600000;
const WEEK = '2026-11-23';
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada Ops', staff: 1, teams: ['edge'],
};

describe('the overviews the cron counts', () => {
  it('are those never counted, of an earlier week, active and an hour old, or a day old', () => {
    const at = (h) => NOW.getTime() - h * H;
    const due = dueProfiles({
      teams: ['edge', 'forms', 'fresh'],
      orgs: [
        { slug: 'acme', last: new Date(at(0.5)).toISOString() },
        { slug: 'globex', last: new Date(at(3)).toISOString() },
        { slug: 'initech', last: new Date(at(0.1)).toISOString() },
        { slug: 'hooli', last: null },
      ],
      stored: [
        {
          kind: 'team', slug: 'edge', at: at(2), week: WEEK,
        },
        {
          kind: 'team', slug: 'forms', at: at(1), week: '2026-11-16',
        },
        {
          kind: 'team', slug: 'fresh', at: at(0.2), week: WEEK,
        },
        // Active since it was counted, an hour ago: due.
        {
          kind: 'org', slug: 'acme', at: at(2), week: WEEK,
        },
        // Quiet since: not before a day.
        {
          kind: 'org', slug: 'globex', at: at(2), week: WEEK,
        },
        // Active, but counted a moment ago.
        {
          kind: 'org', slug: 'initech', at: at(0.3), week: WEEK,
        },
        // No thread in the window any more: once a day.
        {
          kind: 'org', slug: 'gone', at: at(24), week: WEEK,
        },
      ],
      now: NOW.getTime(),
      week: WEEK,
    });
    assert.deepEqual(due.map((d) => [d.kind, d.slug, d.why]), [
      ['org', 'hooli', 'new'],
      ['team', 'forms', 'week'],
      ['org', 'acme', 'active'],
      ['team', 'edge', 'active'],
      ['org', 'gone', 'day'],
    ]);
  });

  it('are counted and stored, and the pages read them', async () => {
    const DB = d1({
      teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge ops' }],
      people: [ADA],
    });
    const db = DB.sqlite;
    db.exec(`INSERT INTO orgs (slug, name, type, updated_at) VALUES ('acme', 'ACME', 'customer', '${NOW.toISOString()}');
      INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, path, root_at,
        last_at, any_at, messages, updated_at) VALUES ('t:1', 'slack', 'T', 'C1', 'r1', 'acme', 'edge',
        'channel', 'p/', '${new Date(NOW - 2 * H).toISOString()}', '${new Date(NOW - H).toISOString()}',
        '${new Date(NOW - H).toISOString()}', 1, '${NOW.toISOString()}');
      INSERT INTO messages (source, tenant, channel_id, id, thread, at, person, staff, counted, deleted,
        author_key) VALUES ('slack', 'T', 'C1', 'm1', 't:1', '${new Date(NOW - H).toISOString()}', 1, 1, 1, 0,
        'slack:T:U1')`);
    const e = { DB };
    const first = await refreshProfiles(e, { now: NOW });
    assert.deepEqual(first, {
      due: 3, counted: 3, gone: 0, failed: 0, left: 0,
    });
    assert.deepEqual(DB.rows('SELECT kind, slug FROM profile_snapshots ORDER BY 1, 2'), [
      { kind: 'org', slug: 'acme' }, { kind: 'team', slug: 'admin' }, { kind: 'team', slug: 'edge' },
    ]);
    // Nothing is due a moment later; the pages show what was stored.
    assert.equal((await refreshProfiles(e, { now: new Date(NOW.getTime() + 60000) })).due, 0);
    db.exec('DELETE FROM messages');
    const me = { ...ADA, teams: [{ slug: 'edge', role: 'member' }] };
    assert.equal((await teamProfile(e, me, 'edge', { now: NOW })).threadCount, 1);
    assert.equal((await orgProfile(e, me, 'acme', { now: NOW })).threadCount, 1);
    // A team gone loses its row; at most `most` a run, the rest left for the next.
    db.exec('DELETE FROM teams WHERE slug = \'admin\'');
    const later = await refreshProfiles(e, { now: new Date(NOW.getTime() + 2 * H), most: 1 });
    assert.deepEqual(later, {
      due: 2, counted: 0, gone: 1, failed: 0, left: 1,
    });
    assert.deepEqual(DB.rows('SELECT slug FROM profile_snapshots WHERE kind = \'team\''), [{ slug: 'edge' }]);
  });
});
