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
 * An experiment's threads (those with a message in its window) and how its arms stand, counted
 * by the cron (src/experimentstates.js).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assignedArm, QUIET, WRAPUP } from '../src/experiments.js';
import {
  keepExperimentStates, STATE_EVERY_MS, windowThreads,
} from '../src/experimentstates.js';
import { d1 } from './d1.js';

// Made-up thread keys only.
const keys = Array.from({ length: 60 }, (_, i) => `slack:T0:C0:17000000${i}.000100`);
const DAILY = keys.filter((k) => assignedArm(WRAPUP, k).id === 'daily').slice(0, 4);
const NONE = keys.filter((k) => assignedArm(WRAPUP, k).id === 'none').slice(0, 2);
const NOW = Date.parse('2026-12-15T12:00:00Z');

function world() {
  const DB = d1({ teams: [{ slug: 'helix', name: 'Helix' }] });
  DB.sqlite.exec(`INSERT INTO orgs (slug, name, type, updated_at) VALUES
      ('acme', 'ACME', 'customer', '2026-10-20T09:00:00Z');
    INSERT INTO agent_channels (channel_id, enabled, changed_at) VALUES
      ('C0', 1, '2026-11-01T00:00:00Z'), ('C9', 0, '2026-11-01T00:00:00Z')`);
  /** A thread with messages at `ats`, the last by staff when `staff`. */
  const thread = (key, ats, { channel = 'C0', staff = 0 } = {}) => {
    DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org,
        team, kind, path, root_at, last_at, any_at, last_staff, updated_at)
      VALUES (?, 'slack', 'T0', ?, ?, 'acme', 'helix', 'channel', ?, ?, ?, ?, ?, ?)`)
      .run(key, channel, key, `p/${key}`, ats[0], ats.at(-1), ats.at(-1), staff, ats.at(-1));
    ats.forEach((at, i) => DB.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id,
        thread, at, counted, staff) VALUES ('slack', 'T0', ?, ?, ?, ?, 1, ?)`)
      .run(channel, `${key}:${i}`, key, at, i === ats.length - 1 ? staff : 0));
  };
  return { env: { DB, AGENTS: {}, AGENT_CHANNELS: '' }, thread };
}

describe('an experiment\'s threads', () => {
  it('are those with a message in the window, in a channel with an agent', async () => {
    const { env, thread } = world();
    thread(DAILY[0], ['2026-12-10T09:00:00.000Z']);
    // During the window and after it.
    thread(DAILY[1], ['2026-12-20T09:00:00.000Z', '2026-12-28T09:00:00.000Z']);
    // Before it and after it, none in it: its first and last message span the window, no more.
    thread(DAILY[2], ['2026-11-20T09:00:00.000Z', '2027-01-05T09:00:00.000Z']);
    // No agent in its channel.
    thread(DAILY[3], ['2026-12-10T09:00:00.000Z'], { channel: 'C9' });
    const rows = await windowThreads(env, '2026-12-09T00:00:00.000Z', '2026-12-23T00:00:00.000Z');
    assert.deepEqual(rows.map((r) => r.thread).sort(), [DAILY[0], DAILY[1]].sort());
    assert.equal(rows[0].org_type, 'customer');
    // The deployment's list counts as a switch, but a channel's own switch wins.
    const listed = await windowThreads({ ...env, AGENT_CHANNELS: 'C9' }, '2026-12-09T00:00:00.000Z', '2026-12-23T00:00:00.000Z');
    assert.equal(listed.length, 2);
  });
});

describe('how an experiment\'s arms stand', () => {
  it('counts each arm\'s threads open and waiting on the team, once an hour, in its window', async () => {
    const { env, thread } = world();
    // The customer spoke last: open, and waiting on us. Staff spoke last: open, waiting on nobody.
    thread(DAILY[0], ['2026-12-10T09:00:00.000Z']);
    thread(DAILY[1], ['2026-12-10T09:00:00.000Z'], { staff: 1 });
    // Resolved by its agent, after the customer's last message.
    thread(DAILY[2], ['2026-12-11T09:00:00.000Z']);
    env.DB.sqlite.exec(`INSERT INTO agent_labels (thread, question, value, at)
      VALUES ('${DAILY[2]}', 'resolved', 'yes', '2026-12-11T10:00:00.000Z')`);
    thread(NONE[0], ['2026-12-12T09:00:00.000Z']);
    // Before the window: not the arm's.
    thread(NONE[1], ['2026-12-01T09:00:00.000Z']);
    // The quiet experiment's too, by channel: all four are in C0.
    assert.deepEqual(await keepExperimentStates(env, NOW), { wrapup: 4, quiet: 4 });
    const rows = () => env.DB.rows(`SELECT arm, day, org, team, threads, open, waiting, at
      FROM experiment_states WHERE experiment = 'wrapup' ORDER BY arm`);
    assert.deepEqual(rows(), [
      {
        arm: 'daily', day: '2026-12-15', org: 'acme', team: 'helix', threads: 3, open: 2, waiting: 1, at: '2026-12-15T12:00:00.000Z',
      },
      {
        arm: 'none', day: '2026-12-15', org: 'acme', team: 'helix', threads: 1, open: 1, waiting: 1, at: '2026-12-15T12:00:00.000Z',
      },
    ]);
    // Within the hour: left as it is. After it: counted again, the day's rows replaced.
    env.DB.sqlite.exec(`INSERT INTO agent_labels (thread, question, value, at)
      VALUES ('${NONE[0]}', 'resolved', 'yes', '2026-12-15T12:10:00.000Z')`);
    assert.deepEqual(await keepExperimentStates(env, NOW + STATE_EVERY_MS - 1), { wrapup: 'fresh', quiet: 'fresh' });
    assert.equal(rows()[1].open, 1);
    await keepExperimentStates(env, NOW + STATE_EVERY_MS);
    assert.deepEqual(rows().map((r) => [r.arm, r.open, r.waiting]), [['daily', 2, 1], ['none', 0, 0]]);
    // A new day has rows of its own; the day before keeps how it ended.
    await keepExperimentStates(env, NOW + 86400000);
    assert.deepEqual(env.DB.rows(`SELECT day, COUNT(*) AS n FROM experiment_states WHERE experiment = 'wrapup'
      GROUP BY day ORDER BY day`), [
      { day: '2026-12-15', n: 2 }, { day: '2026-12-16', n: 2 },
    ]);
  });

  it('counts the quiet experiment\'s arms by channel, whatever their threads\' keys', async () => {
    const { env, thread } = world();
    const channels = Array.from({ length: 40 }, (_, i) => `C1${i}`);
    const always = channels.find((c) => assignedArm(QUIET, c).id === 'always');
    const quiet = channels.find((c) => assignedArm(QUIET, c).id === 'quiet');
    env.DB.sqlite.exec(`INSERT INTO agent_channels (channel_id, enabled, changed_at) VALUES
      ('${always}', 1, '2026-11-01T00:00:00Z'), ('${quiet}', 1, '2026-11-01T00:00:00Z')`);
    thread(DAILY[0], ['2026-12-10T09:00:00.000Z'], { channel: always });
    thread(NONE[0], ['2026-12-10T09:00:00.000Z'], { channel: always });
    thread(DAILY[1], ['2026-12-11T09:00:00.000Z'], { channel: quiet, staff: 1 });
    await keepExperimentStates(env, NOW);
    assert.deepEqual(env.DB.rows(`SELECT arm, threads, open, waiting FROM experiment_states
      WHERE experiment = 'quiet' ORDER BY arm`), [
      {
        arm: 'always', threads: 2, open: 2, waiting: 2,
      },
      {
        arm: 'quiet', threads: 1, open: 1, waiting: 0,
      },
    ]);
  });

  it('counts nothing outside the window, nor for an experiment that keeps none', async () => {
    const { env, thread } = world();
    thread(DAILY[0], ['2026-12-10T09:00:00.000Z']);
    assert.deepEqual(await keepExperimentStates(env, Date.parse(WRAPUP.until)), {});
    assert.deepEqual(await keepExperimentStates(env, Date.parse(WRAPUP.from) - 1), {});
    assert.deepEqual(env.DB.rows('SELECT * FROM experiment_states'), []);
  });
});
