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
  joinFields, joinState, requestJoin, teamMembership,
} from '../src/join.js';
import { d1 } from './d1.js';

// Made-up people, channels and teams only.
const RECENT = '2026-10-30T11:30:00.000Z';
const KEY = 'teams:X1:C1:100';
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada Lovelace', staff: true,
};
const BO = { userId: 'U-BO', email: 'bo@staff.example', name: 'Bo Diddley' };

/**
 * A Teams thread in channel C1 of team G1, whose members are `members`, listed (`at`) or not;
 * Ada has account U-ADA there. `TEAMS_ADMIN` records what it is asked and answers `answer`.
 */
function env({
  members = [BO], at = RECENT, error = null, membership = 'standard', shared = 0,
  answer = (input) => ({
    ok: true, created: input.emails.map((email) => ({ id: 1, email })), skipped: [], failed: [],
  }),
  bound = true,
} = {}) {
  const DB = d1({
    people: [{
      id: 1, email: ADA.email, name: ADA.name, staff: 1,
    }],
  });
  const db = DB.sqlite;
  db.prepare(`INSERT INTO channels (source, tenant, channel_id, name, group_id, shared, members_at,
      members_error, membership, fetched_at) VALUES ('teams', 'X1', 'C1', 'Main', 'G1', ?, ?, ?, ?, ?)`)
    .run(shared, at, error, membership, RECENT);
  db.prepare(`INSERT INTO identities (source, tenant, user_id, kind, person, fetched_at)
    VALUES ('teams', 'X1', 'U-ADA', 'person', 1, ?)`).run(RECENT);
  db.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, kind, team, org,
      path, root_at, last_at, any_at, updated_at)
    VALUES (?, 'teams', 'X1', 'C1', '100', 'channel', 'ops', 'acme', 'p', ?, ?, ?, ?)`)
    .run(KEY, RECENT, RECENT, RECENT, RECENT);
  for (const m of members) {
    db.prepare(`INSERT INTO channel_members (source, tenant, channel_id, user_id, email, name)
      VALUES ('teams', 'X1', 'C1', ?, ?, ?)`).run(m.userId, m.email, m.name);
  }
  const asked = [];
  return {
    DB,
    STAFF_DOMAINS: 'staff.example',
    asked,
    ...(bound ? {
      TEAMS_ADMIN: {
        submit: async (input) => {
          asked.push(input);
          return answer(input);
        },
      },
    } : {}),
  };
}

const PLACE = { source: 'teams', tenant: 'X1', channel_id: 'C1' };
const anyone = async () => true;
const nobody = async () => false;
const body = async (res) => ({ status: res.status, ...(await res.json()) });

describe('whether someone is in a Teams thread\'s team (src/join.js)', () => {
  it('is out only where the team is listed in full without them', async () => {
    assert.equal(await teamMembership(env(), ADA, PLACE), 'out');
    assert.equal(await teamMembership(env({ members: [BO, { ...BO, userId: 'U-ADA', email: null }] }), ADA, PLACE), 'in');
    // By mail address, from a notice or a listing of another account of theirs.
    assert.equal(await teamMembership(env({ members: [{ ...BO, userId: 'U-X', email: 'ADA@staff.example' }] }), ADA, PLACE), 'in');
  });

  it('cannot tell without a full list, or for a private, shared or unknown kind of channel', async () => {
    for (const e of [
      env({ at: null }), env({ error: 'graph members 403 Forbidden' }), env({ members: [] }),
      env({ membership: 'private' }), env({ membership: null }), env({ shared: 1 }),
    ]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await teamMembership(e, ADA, PLACE), null);
    }
    assert.equal(await teamMembership(env(), ADA, { ...PLACE, source: 'slack' }), null);
  });

  it('tells the thread view to offer Request to join, where admin-bot is bound', async () => {
    assert.deepEqual(await joinFields(env(), ADA, PLACE), { team_join: 'out' });
    assert.deepEqual(await joinFields(env({ bound: false }), ADA, PLACE), {});
    assert.deepEqual(await joinFields(env(), { ...ADA, staff: false }, PLACE), {});
    assert.deepEqual(await joinFields(env(), { ...ADA, readonly: true }, PLACE), {});
    // A team never listed is listed in the background, so the next look can tell.
    const later = [];
    const waitUntil = (p) => later.push(p);
    assert.deepEqual(await joinFields(env({ at: null }), ADA, PLACE, { waitUntil }), {});
    assert.equal(later.length, 1);
    await later[0];
  });
});

describe('POST /api/join (src/join.js)', () => {
  it('asks admin-bot quietly to add the signed-in colleague, by their own address', async () => {
    const e = env();
    assert.deepEqual(await body(await requestJoin(e, ADA, { thread: KEY }, anyone)), {
      status: 200, ok: true, requested: true,
    });
    assert.equal(e.asked.length, 1);
    const [input] = e.asked;
    assert.equal(input.action, 'add');
    assert.deepEqual(input.emails, [ADA.email]);
    assert.equal(input.teamId, 'G1');
    assert.equal(input.conversationId, 'C1;messageid=100');
    assert.equal(input.quiet, true);
    assert.equal(input.via, 'opspile');
    assert.deepEqual(input.requester, { name: ADA.name, email: ADA.email, aadObjectId: 'U-ADA' });
  });

  it('says when admin-bot finds them in the team already, and lists the team again', async () => {
    const e = env({
      answer: (input) => ({
        ok: true, created: [], skipped: input.emails, failed: [],
      }),
    });
    // The list from a moment ago misses Ada; Graph, as admin-bot read it, has her.
    assert.deepEqual(await joinFields(e, ADA, PLACE), { team_join: 'out' });
    let calls = 0;
    const graph = async () => {
      calls += 1;
      return new Response(JSON.stringify({
        value: [BO, { userId: 'U-ADA', email: ADA.email, displayName: ADA.name }],
      }));
    };
    const learn = { graph, getIdentity: async () => null };
    assert.deepEqual(await body(await requestJoin(e, ADA, { thread: KEY }, anyone, { learn })), {
      status: 200, ok: true, member: true,
    });
    assert.equal(calls, 1);
    assert.deepEqual(await joinFields(e, ADA, PLACE), {});
    // A listing that fails says nothing against admin-bot: the answer stands.
    const failing = async () => new Response('{}', { status: 503 });
    const res = await requestJoin(e, ADA, { thread: KEY }, anyone, {
      learn: { graph: failing },
    });
    assert.deepEqual(await body(res), { status: 200, ok: true, member: true });
  });

  it('passes on what admin-bot refused, and a failure, as no request', async () => {
    const refused = env({ answer: () => ({ ok: false, error: 'team G1 could not be read' }) });
    const r = await body(await requestJoin(refused, ADA, { thread: KEY }, anyone));
    assert.equal(r.status, 502);
    assert.match(r.error, /could not be read/);
    const failed = env({
      answer: (input) => ({
        ok: true, created: [], skipped: [], failed: [{ email: input.emails[0], error: 'Slack down' }],
      }),
    });
    assert.match((await body(await requestJoin(failed, ADA, { thread: KEY }, anyone))).error, /Slack down/);
    const thrown = env({
      answer: () => {
        throw new Error('binding gone');
      },
    });
    assert.equal((await requestJoin(thrown, ADA, { thread: KEY }, anyone)).status, 502);
  });

  it('asks for nobody but staff, in a thread they may work, with admin-bot bound', async () => {
    const e = env();
    const ask = async (me, inTeam = anyone, on = e) => {
      const res = await requestJoin(on, me, { thread: KEY }, inTeam);
      return res.status;
    };
    assert.equal(await ask(ADA, nobody), 404);
    assert.equal(await ask({ ...ADA, email: 'ada@customer.example' }), 403);
    assert.equal(await ask({ ...ADA, readonly: true }), 403);
    assert.equal(await ask(ADA, anyone, env({ bound: false })), 409);
    assert.equal(e.asked.length, 0);
  });
});

describe('GET /api/join (src/join.js)', () => {
  it('says whether they are in now, listing the team again where that is old', async () => {
    const e = env({ at: '2026-10-30T09:00:00.000Z' });
    let calls = 0;
    const graph = async () => {
      calls += 1;
      return new Response(JSON.stringify({
        value: [{ userId: 'U-ADA', email: ADA.email, displayName: ADA.name }],
      }));
    };
    const learn = {
      now: Date.parse('2026-10-30T12:00:00Z'), graph, getIdentity: async () => null,
    };
    assert.deepEqual(await body(await joinState(e, ADA, KEY, anyone, { learn })), {
      status: 200, member: 'in',
    });
    assert.equal(calls, 1);
    assert.equal((await joinState(e, ADA, KEY, nobody)).status, 404);
  });
});
