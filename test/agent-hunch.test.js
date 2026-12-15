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
  HUNCH_GUIDE, hunchNote, TELLS_AN_HOUR, tellThreadAgent, toldByAgent,
} from '../src/agent/hunch.js';
import { d1 } from './d1.js';

// Made-up customers, a made-up vendor, channels and words only.
const AT = new Date(Date.now() - 86400 * 1000).toISOString();
const HUB = 'slack:E1:CV:1.1';
const ACME = 'slack:E1:CA:1.2';
const GLOBEX = 'slack:E1:CB:1.3';
const INITECH = 'slack:E1:CC:1.4';
const OUT = 'slack:E1:CD:1.5';

function world() {
  const DB = d1({ teams: [{ slug: 'helix', name: 'Helix ops' }, { slug: 'other', name: 'Other ops' }] });
  const sql = DB.sqlite;
  const told = [];
  for (const [slug, name, type] of [['vendo', 'Vendo CDN', 'vendor'], ['acme', 'Acme Corp', 'customer'],
    ['globex', 'Globex', 'customer'], ['initech', 'Initech', 'customer'], ['hooli', 'Hooli', 'customer']]) {
    sql.prepare('INSERT INTO orgs (slug, name, type, updated_at) VALUES (?, ?, ?, ?)').run(slug, name, type, AT);
  }
  for (const [key, org, team] of [[HUB, 'vendo', 'helix'], [ACME, 'acme', 'helix'], [GLOBEX, 'globex', 'helix'],
    [INITECH, 'initech', 'other'], [OUT, 'hooli', 'helix']]) {
    const [, , channel, root] = key.split(':');
    sql.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, channel_name,
        title, path, root_at, last_at, any_at, messages, updated_at)
      VALUES (?, 'slack', 'E1', ?, ?, ?, ?, 'channel', ?, ?, ?, ?, ?, ?, 1, ?)`)
      .run(key, channel, root, org, team, `ch-${org}`, `${org} sees requests hang`, `channels/${org}/${team}/x/${root}/`, AT, AT, AT, AT);
  }
  sql.exec("INSERT INTO agent_teams (team, enabled, changed_by, changed_at) VALUES ('helix', 1, 'test', '2026-01-01'), ('other', 1, 'test', '2026-01-01')");
  sql.prepare(`INSERT INTO hunches (id, via, status, p, asked_members, central, first_at, last_at, orgs,
      created_at, updated_at) VALUES ('h_1', 'burst', 'open', 0.8, 4, ?, ?, ?, 3, ?, ?)`).run(ACME, AT, AT, AT, AT);
  for (const [entry, org, hub] of [[HUB, 'vendo', 1], [ACME, 'acme', 0], [GLOBEX, 'globex', 0], [INITECH, 'initech', 0]]) {
    sql.prepare(`INSERT INTO hunch_threads (hunch, entry, org, hub, score, p, asked_at, added_at)
      VALUES ('h_1', ?, ?, ?, 0.5, 0.8, ?, ?)`).run(entry, org, hub, AT, AT);
  }
  return {
    DB,
    told,
    AGENT_BASE_URL: 'http://model.example',
    AGENT_MODEL: 'made-up',
    BEDROCK_API_KEY: 'made-up',
    AGENTS: {
      idFromName: (name) => name,
      get: (name) => ({
        // eslint-disable-next-line no-underscore-dangle
        __unsafe_ensureInitialized: async () => {},
        toldByAgent: async (msg) => {
          told.push({ name, ...msg });
        },
      }),
    },
  };
}

const hub = () => ({
  agent: HUB,
  t: {
    key: HUB, threads: [HUB], team: 'helix', org: 'vendo',
  },
});

describe('a hub\'s agent tells the agents of its hunch\'s threads', () => {
  it('tells a thread of a hunch its thread is a hub of, and keeps what it said', async () => {
    const e = world();
    const res = await tellThreadAgent(e, hub(), { thread: ACME, text: 'It is a regional network problem; ask for the egress IP.' });
    assert.equal(res.ok, true);
    assert.deepEqual(e.told.map((x) => [x.name, x.hunch, x.from]), [[ACME, 'h_1', 'hub']]);
    assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_tells WHERE to_entry = ?').get(ACME).n, 1);
  });

  it('never tells a thread outside its hunches, nor from a thread that is no hub', async () => {
    const e = world();
    assert.match((await tellThreadAgent(e, hub(), { thread: OUT, text: 'x' })).error, /no hub of a hunch that thread is in/);
    const member = {
      agent: ACME,
      t: {
        key: ACME, threads: [ACME], team: 'helix', org: 'acme',
      },
    };
    assert.match((await tellThreadAgent(e, member, { thread: GLOBEX, text: 'x' })).error, /Only the agent of a hub/);
    assert.equal(e.told.length, 0);
  });

  it('refuses a message that names another of the hunch\'s customers, but not the thread\'s own', async () => {
    const e = world();
    assert.match((await tellThreadAgent(e, hub(), { thread: ACME, text: 'Globex has it too.' })).error, /names another/);
    assert.match((await tellThreadAgent(e, hub(), { thread: ACME, text: 'as at initech' })).error, /names another/);
    assert.equal((await tellThreadAgent(e, hub(), { thread: ACME, text: 'Acme Corp should retry.' })).ok, true);
  });

  it('tells no more than so many an hour', async () => {
    const e = world();
    for (let i = 0; i < TELLS_AN_HOUR; i += 1) {
      e.DB.sqlite.prepare('INSERT INTO agent_tells (id, from_agent, to_entry, text, at) VALUES (?, ?, ?, ?, ?)')
        .run(`t${i}`, HUB, ACME, 'x', new Date().toISOString());
    }
    assert.match((await tellThreadAgent(e, hub(), { thread: ACME, text: 'once more' })).error, /at most/i);
  });

  it('tells for a person on a knowledge base\'s team only, a thread of its team\'s inbox', async () => {
    const e = world();
    const kb = (write) => ({
      agent: 'kb:helix:', t: { key: null, team: 'helix', org: null }, person: 'Ada', kb: { team: 'helix', org: null, write },
    });
    assert.match((await tellThreadAgent(e, kb(false), { thread: ACME, text: 'x' })).error, /person on this knowledge base's team/);
    assert.match((await tellThreadAgent(e, kb(true), { thread: INITECH, text: 'x' })).error, /this team's inbox/);
    assert.equal((await tellThreadAgent(e, kb(true), { thread: OUT, text: 'Check the region.' })).ok, true);
    assert.equal(e.told.at(-1).from, 'kb');
  });

  it('refuses where the other thread has no agent', async () => {
    const e = world();
    e.DB.sqlite.exec("UPDATE agent_teams SET enabled = 0 WHERE team = 'helix'");
    assert.match((await tellThreadAgent(e, hub(), { thread: ACME, text: 'x' })).error, /has no agent/);
  });
});

describe('what a thread agent hears of its hunch', () => {
  it('names the threads it may read, counts the others, and says the guide', async () => {
    const e = world();
    const note = await hunchNote(e, {
      key: ACME, threads: [ACME], team: 'helix', org: 'acme', channelId: 'CA', source: 'slack', tenant: 'E1',
    });
    assert.match(note, /Hunch h_1 \(open\): 4 threads of 3 customers/);
    // Its own channel's threads only, without org_threads or any_thread: the others are counted.
    assert.match(note, /3 more in channels you may not read/);
    assert.doesNotMatch(note, /Globex|Initech/);
    assert.ok(note.endsWith(HUNCH_GUIDE));
  });

  it('never names a fact that only threads it may not read name', async () => {
    const e = world();
    e.DB.sqlite.prepare('UPDATE hunches SET facts = ? WHERE id = \'h_1\'').run(JSON.stringify([
      {
        field: 'url', value: 'https://secret.example/only-theirs', w: 0.9, entries: [GLOBEX, INITECH],
      },
      {
        field: 'ip', value: '203.0.113.7', w: 0.8, entries: [ACME, GLOBEX],
      },
    ]));
    const note = await hunchNote(e, {
      key: ACME, threads: [ACME], team: 'helix', org: 'acme', channelId: 'CA', source: 'slack', tenant: 'E1',
    });
    assert.doesNotMatch(note, /secret\.example/);
    assert.match(note, /ip 203\.0\.113\.7/, 'a fact its own thread names is named');
  });

  it('hears what another agent told it as a colleague\'s note', async () => {
    const e = world();
    const submitted = [];
    const agent = {
      env: e,
      target: async () => ({
        key: ACME, threads: [ACME], team: 'helix', org: 'acme',
      }),
      syncTools: async () => {},
      syncMcp: async () => {},
      harness: { submit: async (input, opts) => submitted.push({ input, opts }) },
    };
    await toldByAgent(agent, {
      id: 'tell_1', text: 'It is fixed now.', hunch: 'h_1', from: 'hub',
    });
    assert.match(submitted[0].input, /tells you:\n\nIt is fixed now\./);
    assert.match(submitted[0].input, /Never post it as it is/);
    assert.equal(submitted[0].opts.operationId, 'told:tell_1');
  });
});
