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

/*
 * Who reacted to a message, as the thread view says (src/api.js, `threadReactions`): on every
 * platform, each reactor's name, their side (Adobe's, a customer's, a bot) and whether it is the
 * viewer; one with no known account is counted, not named.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { threadReactions } from '../src/api.js';
import { d1 } from './d1.js';

// Made-up ids and names only.
const ME = { id: 1, email: 'ada@staff.example', name: 'Ada Ops' };
const THREADS = {
  slack: 'slack:E1:C1:1.1',
  teams: 'teams:T:19:c:5',
  discord: 'discord:G1:D1:7',
  portal: 'portal:acme.example:P1:9',
};

function env() {
  const DB = d1({
    people: [
      {
        id: 1, email: 'ada@staff.example', name: 'Ada Ops', staff: 1,
      },
      {
        id: 2, email: 'bo@staff.example', name: 'Bo Support', staff: 1,
      },
      { id: 3, email: 'cy@acme.example', name: 'Cy Customer' },
    ],
  });
  const id = (source, tenant, user, row) => DB.sqlite.prepare(`INSERT INTO identities
    (source, tenant, user_id, kind, name, email, person, staff, display_name, avatar, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '2099-01-01T00:00:00Z')`).run(
    source,
    tenant,
    user,
    row.kind || 'person',
    row.name,
    row.email || null,
    row.person || null,
    row.staff ?? null,
    row.display || null,
  );
  id('slack', 'E1', 'U1', { name: 'ada', email: 'ada@staff.example', person: 1 });
  id('slack', 'E1', 'U2', { name: 'cy', email: 'cy@acme.example', person: 3 });
  id('teams', 'T', 'u-bo', { name: 'Support, Bo', email: 'bo@staff.example', person: 2 });
  id('teams', 'T', 'u-cy', { name: 'Cy at Acme' });
  id('discord', 'G1', 'd-9', { name: 'cy_builds' });
  id('discord', 'G1', 'd-bot', {
    kind: 'bot', name: 'helper', staff: 1, display: 'Ops Helper',
  });
  id('portal', 'acme.example', 'p-1', { name: 'Cy Customer', email: 'cy@acme.example' });
  const rx = (thread, message, emoji, user, at) => DB.sqlite.prepare(`INSERT INTO reactions
    (message, thread, emoji, user_key, at) VALUES (?, ?, ?, ?, ?)`).run(message, thread, emoji, user, at);
  rx(THREADS.slack, 'slack:E1:C1:1.2', '+1', 'slack:E1:U2', '2026-10-21T10:01:00Z');
  rx(THREADS.slack, 'slack:E1:C1:1.2', '+1', 'slack:E1:U1', '2026-10-21T10:02:00Z');
  // Someone the inbox has not looked up yet: counted, not named.
  rx(THREADS.slack, 'slack:E1:C1:1.2', '+1', 'slack:E1:U404', '2026-10-21T10:03:00Z');
  rx(THREADS.slack, 'slack:E1:C1:1.2', 'eyes', 'slack:E1:U1', '2026-10-21T10:04:00Z');
  rx(THREADS.teams, 'teams:T:19:c:6', 'like', 'teams:T:u-bo', '2026-10-21T10:01:00Z');
  rx(THREADS.teams, 'teams:T:19:c:6', 'like', 'teams:T:u-cy', '2026-10-21T10:02:00Z');
  rx(THREADS.discord, 'discord:G1:D1:8', '👍', 'discord:G1:d-9', '2026-10-21T10:01:00Z');
  rx(THREADS.discord, 'discord:G1:D1:8', '👍', 'discord:G1:d-bot', '2026-10-21T10:02:00Z');
  rx(THREADS.portal, 'portal:acme.example:P1:10', '🎉', 'portal:acme.example:p-1', '2026-10-21T10:01:00Z');
  return { DB, STAFF_DOMAINS: 'staff.example' };
}

const read = (e, ...threads) => threadReactions(e, ME, JSON.stringify(threads));

describe('who reacted, in the thread view', () => {
  it('names each reactor on Slack, oldest first, with their side and the viewer marked', async () => {
    const by = await read(env(), THREADS.slack);
    assert.deepEqual(by.get('slack:E1:C1:1.2'), [
      {
        emoji: '+1',
        count: 3,
        mine: true,
        names: ['Cy Customer', 'Ada Ops'],
        who: [{ name: 'Cy Customer', staff: false }, { name: 'Ada Ops', staff: true, me: true }],
      },
      {
        emoji: 'eyes', count: 1, mine: true, names: ['Ada Ops'], who: [{ name: 'Ada Ops', staff: true, me: true }],
      },
    ]);
  });

  it('names them on Teams, Discord and the portal too, a bot as a bot', async () => {
    const by = await read(env(), THREADS.teams, THREADS.discord, THREADS.portal);
    // A person's name over the account's ("Support, Bo"), and Adobe's by their mail domain.
    assert.deepEqual(by.get('teams:T:19:c:6'), [{
      emoji: 'like',
      count: 2,
      mine: false,
      names: ['Bo Support', 'Cy at Acme'],
      who: [{ name: 'Bo Support', staff: true }, { name: 'Cy at Acme', staff: false }],
    }]);
    // A bot by the name an admin gave it, Adobe's as an admin said.
    assert.deepEqual(by.get('discord:G1:D1:8')[0].who, [
      { name: 'cy_builds', staff: false }, { name: 'Ops Helper', staff: true, bot: true },
    ]);
    // A portal account's mail domain is the customer's: not Adobe's.
    assert.deepEqual(by.get('portal:acme.example:P1:10')[0].who, [{ name: 'Cy Customer', staff: false }]);
  });

  it('says only what the threads asked for have', async () => {
    const by = await read(env(), THREADS.teams);
    assert.deepEqual([...by.keys()], ['teams:T:19:c:6']);
    assert.equal((await read(env())).size, 0);
  });
});
