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
import {
  LIST_WITHIN_MS, memberNotice, recordMemberNotice, takeMemberNotice,
} from '../src/membernotices.js';
import { mayWork } from '../src/shares.js';
import { listNoticedTeam, refreshMembers } from '../src/suggest.js';
import { d1 } from './d1.js';

// Made-up people, teams and channels only.
const LISTED = '2026-10-30T09:00:00.000Z';
const T = (min) => new Date(Date.parse('2026-10-30T12:00:00Z') + min * 60000).toISOString();
const NEW = {
  id: 9, email: 'new@staff.example', name: 'New Hire', staff: 1,
};

/**
 * Team G1 has C1 and C2, standard and listed; CS, shared; CP, private; CU, not looked up since
 * `membership` was recorded; CN, never listed. G2 has CO. U-NEW is New Hire's account; it, U-OLD
 * and U-LATE have their mail address, so no notice asks Graph.
 */
function env() {
  const DB = d1({ people: [NEW] });
  DB.sqlite.exec(`INSERT INTO channels (source, tenant, channel_id, group_id, shared, membership,
      fetched_at, members_at, members_from) VALUES
    ('teams', 'X1', 'C1', 'G1', 0, 'standard', '${LISTED}', '${LISTED}', '${LISTED}'),
    ('teams', 'X1', 'C2', 'G1', 0, 'standard', '${LISTED}', '${LISTED}', '${LISTED}'),
    ('teams', 'X1', 'CS', 'G1', 1, 'shared', '${LISTED}', '${LISTED}', '${LISTED}'),
    ('teams', 'X1', 'CP', 'G1', 0, 'private', '${LISTED}', '${LISTED}', '${LISTED}'),
    ('teams', 'X1', 'CU', 'G1', 0, NULL, '${LISTED}', '${LISTED}', '${LISTED}'),
    ('teams', 'X1', 'CN', 'G1', 0, 'standard', '${LISTED}', NULL, NULL),
    ('teams', 'X1', 'CO', 'G2', 0, 'standard', '${LISTED}', '${LISTED}', '${LISTED}');
    INSERT INTO identities (source, tenant, user_id, kind, name, email, person, avatar, fetched_at)
    VALUES ('teams', 'X1', 'U-NEW', 'person', 'New Hire', '${NEW.email}', 9, '',
      '2099-01-01T00:00:00Z'),
    ('teams', 'X1', 'U-OLD', 'person', 'Old', 'old@staff.example', NULL, '', '2099-01-01T00:00:00Z'),
    ('teams', 'X1', 'U-LATE', 'person', 'Late', 'late@staff.example', NULL, '',
      '2099-01-01T00:00:00Z')`);
  return { DB };
}

const TEAM = { groupId: 'G1', membership: 'standard' };
const notice = (type, at, members = ['U-NEW']) => ({
  source: 'teams',
  tenant: 'X1',
  format: 'teams-event',
  at,
  event: {
    '@odata.type': `#microsoft.graph.${type}EventMessageDetail`,
    members: members.map((id) => ({ id, displayName: null, userIdentityType: 'aadUser' })),
  },
});
const members = (e, channel = null) => e.DB.rows(`SELECT channel_id, user_id, email
  FROM channel_members WHERE ?1 IS NULL OR channel_id = ?1 ORDER BY channel_id, user_id`, channel)
  .map((r) => [r.channel_id, r.user_id, r.email].filter(Boolean).join(' '));
const ME = { ...NEW, teams: [] };
const place = (channel) => ({ source: 'teams', tenant: 'X1', channel_id: channel });

/** Graph listing team G1 with `ids`, or failing with `status`. */
const graph = (ids, status = 200) => async () => new Response(JSON.stringify(status === 200
  ? { value: ids.map((userId) => ({ userId, email: null, displayName: null })) }
  : { error: { code: 'Forbidden' } }), { status });

describe('a Teams team\'s notices of who was added or left', () => {
  it('lets someone added work the team\'s threads at once, whichever order the notices come in', async () => {
    const e = env();
    assert.ok(!await mayWork(e, ME)([], place('C1')));
    assert.equal(await recordMemberNotice(e, notice('membersAdded', T(0)), TEAM), 1);
    // The team's listed standard channels: not its shared or private one, one not known to be
    // either, one never listed, or another team's.
    assert.deepEqual(members(e), [`C1 U-NEW ${NEW.email}`, `C2 U-NEW ${NEW.email}`]);
    assert.ok(await mayWork(e, ME)([], place('C1')));
    // Removed a minute later; the first notice delivered again, after that, adds nobody.
    await recordMemberNotice(e, notice('membersDeleted', T(1)), TEAM);
    assert.deepEqual(members(e), []);
    await recordMemberNotice(e, notice('membersAdded', T(0)), TEAM);
    assert.deepEqual(members(e), []);
    assert.ok(!await mayWork(e, ME)([], place('C1')));
    await recordMemberNotice(e, notice('membersJoined', T(2)), TEAM);
    assert.deepEqual(members(e), [`C1 U-NEW ${NEW.email}`, `C2 U-NEW ${NEW.email}`]);
  });

  it('takes no notice older than a channel\'s listing, nor one of a private or shared channel', async () => {
    const e = env();
    // C1 was listed ten minutes after the notice, which the list shows already, or not any more.
    e.DB.sqlite.exec(`UPDATE channels SET members_from = '${T(10)}' WHERE channel_id = 'C1'`);
    await recordMemberNotice(e, notice('membersAdded', T(0)), TEAM);
    assert.deepEqual(members(e), [`C2 U-NEW ${NEW.email}`]);
    // A private or shared channel's notice is about that channel alone, and one not known to be
    // standard may be; a call's is about nobody's being in.
    const other = notice('membersAdded', T(3), ['U-OTHER']);
    for (const membership of ['shared', 'private', null]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await recordMemberNotice(e, other, { groupId: 'G1', membership }), 0);
    }
    assert.equal(memberNotice(notice('callStarted', T(3))), null);
    assert.deepEqual(e.DB.rows('SELECT user_id FROM member_notices'), [{ user_id: 'U-NEW' }]);
  });

  it('lays the recent notices over a listing that does not show them yet', async () => {
    const e = env();
    const C1 = {
      source: 'teams', tenant: 'X1', channel_id: 'C1', group_id: 'G1', shared: 0, membership: 'standard',
    };
    // An hour ago U-OLD was added, and has left since without a notice; just now U-NEW was added
    // and U-GONE removed. Graph lists the team as it was a few minutes ago.
    await recordMemberNotice(e, notice('membersAdded', T(-60), ['U-OLD']), TEAM);
    await recordMemberNotice(e, notice('membersAdded', T(0)), TEAM);
    await recordMemberNotice(e, notice('membersDeleted', T(0), ['U-GONE']), TEAM);
    assert.deepEqual(
      await refreshMembers(e, C1, { graph: graph(['U-GONE', 'U-KEPT']) }, Date.parse(T(2))),
      { members: 2 },
    );
    assert.deepEqual(members(e, 'C1'), ['C1 U-KEPT', `C1 U-NEW ${NEW.email}`]);
    assert.equal(e.DB.rows("SELECT members_from FROM channels WHERE channel_id = 'C1'")[0]
      .members_from, T(2));
    // A listing that fails says nothing of who is in: a notice delivered late is still taken.
    await refreshMembers(e, C1, { graph: graph([], 403) }, Date.parse(T(20)));
    await recordMemberNotice(e, notice('membersAdded', T(1), ['U-LATE']), TEAM);
    assert.deepEqual(members(e, 'C1'), [
      'C1 U-KEPT', 'C1 U-LATE late@staff.example', `C1 U-NEW ${NEW.email}`,
    ]);
    // A private channel's listing is its team's too, but no notice is laid over it.
    await refreshMembers(e, { ...C1, channel_id: 'CP', membership: 'private' }, {
      graph: graph(['U-KEPT']),
    }, Date.parse(T(2)));
    assert.deepEqual(members(e, 'CP'), ['CP U-KEPT']);
  });
});

describe('a notice of someone added to a Teams team never listed', () => {
  /**
   * Team G3 has CA and CB, standard, and CQ, private, none of them ever listed; the notices come
   * in CA, its General channel. Jobs sent go to `queued`.
   */
  function never() {
    const e = env();
    e.DB.sqlite.exec(`INSERT INTO channels (source, tenant, channel_id, group_id, shared,
        membership, fetched_at) VALUES
      ('teams', 'X1', 'CA', 'G3', 0, 'standard', '${LISTED}'),
      ('teams', 'X1', 'CB', 'G3', 0, 'standard', '${LISTED}'),
      ('teams', 'X1', 'CQ', 'G3', 0, 'private', '${LISTED}')`);
    const queued = [];
    return { ...e, queued, NORMALIZE: { send: async (body) => queued.push(body) } };
  }
  const G3 = { groupId: 'G3', membership: 'standard' };
  const inCA = (type, at, ids) => ({ ...notice(type, at, ids), channelId: 'CA' });
  const JOB = { tenant: 'X1', channelId: 'CA' };
  const NOW = Date.parse(T(1));

  it('lists it at once, so whoever was added may work its threads before Graph lists them', async () => {
    const e = never();
    assert.equal(await takeMemberNotice(e, inCA('membersAdded', T(0)), G3, { now: NOW }), 1);
    // The notice has no listed channel to go into: it asks for the team to be listed.
    assert.deepEqual(members(e), []);
    assert.deepEqual(e.queued, [{ members: JOB }]);
    assert.ok(!await mayWork(e, ME)([], place('CB')));
    // The job lists CA: Graph does not show U-NEW yet, the notice stored before does.
    let lists = 0;
    const later = async (...args) => {
      lists += 1;
      return graph(['U-KEPT'])(...args);
    };
    assert.deepEqual(await listNoticedTeam(e, JOB, { graph: later }, NOW), {
      result: 'listed', members: 1,
    });
    assert.deepEqual(members(e), ['CA U-KEPT', `CA U-NEW ${NEW.email}`]);
    assert.ok(await mayWork(e, ME)([], place('CB')));
    assert.ok(!await mayWork(e, ME)([], place('CQ')));
    // The job delivered again, or another notice's, finds the team listed and asks Graph nothing.
    assert.deepEqual(await listNoticedTeam(e, JOB, { graph: later }, NOW + 1000), {
      result: 'skip', reason: 'the team was listed',
    });
    assert.deepEqual(await listNoticedTeam(e, { tenant: 'X1', channelId: 'CB' }, {
      graph: later,
    }, NOW + 1000), { result: 'skip', reason: 'the team was listed' });
    assert.equal(lists, 1);
  });

  it('asks nothing for a removal, an old or imported notice, or one of a private channel', async () => {
    const e = never();
    const added = inCA('membersAdded', T(0));
    await takeMemberNotice(e, inCA('membersDeleted', T(0)), G3, { now: NOW });
    await takeMemberNotice(e, added, G3, { now: Date.parse(T(0)) + LIST_WITHIN_MS });
    await takeMemberNotice(e, added, G3, { now: NOW, imported: true });
    await takeMemberNotice(e, added, { groupId: 'G3', membership: 'private' }, { now: NOW });
    assert.deepEqual(e.queued, []);
    // Nor does a private channel's job list it.
    assert.deepEqual(await listNoticedTeam(e, { tenant: 'X1', channelId: 'CQ' }, {
      graph: graph(['U-NEW']),
    }, NOW), { result: 'skip', reason: 'not a standard Teams channel' });
    assert.deepEqual(members(e), []);
  });

  it('lists it though a listing failed before, and has the queue ask again while Graph throttles', async () => {
    const e = never();
    await takeMemberNotice(e, inCA('membersAdded', T(0)), G3, { now: NOW });
    // A listing that failed (the cron's, a mention's) moved `members_at`, not `members_from`.
    const row = e.DB.rows("SELECT * FROM channels WHERE channel_id = 'CA'")[0];
    await refreshMembers(e, row, { graph: graph([], 403) }, Date.parse(T(-10)));
    // Throttled: the job throws, so the queue asks again later.
    await assert.rejects(listNoticedTeam(e, JOB, { graph: graph([], 429) }, NOW), /429/);
    // Refused: the job is done; the team's next notice asks again.
    assert.deepEqual(await listNoticedTeam(e, JOB, { graph: graph([], 403) }, NOW), {
      result: 'failed', error: 'graph members 403 Forbidden', status: 403,
    });
    assert.deepEqual(members(e), []);
    assert.deepEqual(await listNoticedTeam(e, JOB, { graph: graph(['U-KEPT']) }, NOW + 1000), {
      result: 'listed', members: 1,
    });
    assert.deepEqual(members(e), ['CA U-KEPT', `CA U-NEW ${NEW.email}`]);
  });
});
