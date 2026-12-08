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

import { agentChannels } from './agent/enabled.js';
import {
  armOf, EXPERIMENTS, running, unitOf,
} from './experiments.js';
import { entriesOf } from './vendors.js';

/*
 * An experiment's threads, and how its arms stand. An arm's threads are those with a message in
 * the window (one of its messages' times in it, not a span of the thread's that overlaps it), in
 * a channel with an agent: which the arms do not change, so that what the agents did per thread
 * compares the arms however the threads fell (src/cogs/report.js `experimentActions`). For an
 * experiment that keeps its states (`states` in src/experiments.js), the cron counts once an hour,
 * while its window is open, how many of each arm's threads so far are not resolved and how many of
 * those wait on the team (`experiment_states`, migration 0132): the window's last count is how it
 * ended.
 */

/** How old the day's count of an experiment's arms is before the cron counts again. */
export const STATE_EVERY_MS = 60 * 60 * 1000;

/**
 * The threads with a message in [`since`, `until`) (ISO times), in a channel with an agent, as
 * src/agent/enabled.js `switchedOn` decides (its own switch, else the deployment's list, else its
 * team's default): rows of `threads` with what src/vendors.js `entriesOf` reads (and `org_type`).
 */
export async function windowThreads(env, since, until) {
  const { results } = await env.DB.prepare(`SELECT t.thread, t.org, t.team, t.channel_id, t.kind,
      t.title, t.last_staff, t.last_at, t.any_at, t.imported, o.type AS org_type
    FROM threads t
      LEFT JOIN agent_channels c ON c.channel_id = t.channel_id
      LEFT JOIN agent_teams a ON a.team = t.team
      LEFT JOIN orgs o ON o.slug = t.org
    WHERE t.kind = 'channel'
      AND t.thread IN (SELECT thread FROM messages WHERE at >= ? AND at < ? AND deleted = 0)
      AND COALESCE(c.enabled, CASE WHEN t.channel_id IN (SELECT value FROM json_each(?)) THEN 1 END,
        a.enabled, 0) = 1`)
    .bind(since, until, JSON.stringify([...agentChannels(env)])).all();
  return results || [];
}

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * How the arms of experiment `x` stand at `now`: rows `{ arm, org, team, threads, open, waiting }`
 * over its threads with a message since its window opened: `open` not resolved (src/resolve.js
 * `isResolved`), `waiting` open and waiting on the team (src/threads.js `waitingOn`).
 */
export async function armStates(env, x, now = Date.now()) {
  const since = new Date(Date.parse(x.from)).toISOString();
  const rows = await windowThreads(env, since, new Date(now).toISOString());
  const states = await entriesOf(env, rows);
  const out = new Map();
  for (const r of rows) {
    const unit = unitOf(x, { name: r.thread, org: r.org, channel: r.channel_id });
    const arm = unit && armOf(x, unit, now, env)?.id;
    if (arm) {
      const k = [arm, r.org || '', r.team || ''].join('\u0000');
      const c = out.get(k) || out.set(k, {
        arm, org: r.org || '', team: r.team || '', threads: 0, open: 0, waiting: 0,
      }).get(k);
      const s = states.get(r.thread);
      c.threads += 1;
      const open = !(s && s.resolved);
      c.open += open ? 1 : 0;
      // Of the open ones: a resolved thread whose customer spoke last waits on nobody.
      c.waiting += open && s && s.waiting === 'us' ? 1 : 0;
    }
  }
  return [...out.values()];
}

/**
 * The cron's count (src/index.js): for every running experiment that keeps its states, unless the
 * day's count is younger than STATE_EVERY_MS, how its arms stand, the day's rows replaced in one
 * batch. Two runs at once write the same day's rows, the later one's last.
 */
export async function keepExperimentStates(env, now = Date.now()) {
  const out = {};
  const day = dayOf(now);
  for (const x of EXPERIMENTS.filter((e) => e.states && running(e, now)
    && (!e.applies || e.applies(env)))) {
    // eslint-disable-next-line no-await-in-loop
    const last = await env.DB.prepare(`SELECT MAX(at) AS at FROM experiment_states
      WHERE experiment = ? AND day = ?`).bind(x.id, day).first('at');
    if (last && now - Date.parse(last) < STATE_EVERY_MS) {
      out[x.id] = 'fresh';
      // eslint-disable-next-line no-continue
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const rows = await armStates(env, x, now);
    const at = new Date(now).toISOString();
    // eslint-disable-next-line no-await-in-loop
    await env.DB.batch([
      env.DB.prepare('DELETE FROM experiment_states WHERE experiment = ? AND day = ?').bind(x.id, day),
      ...rows.map((r) => env.DB.prepare(`INSERT INTO experiment_states (experiment, arm, day, org,
          team, threads, open, waiting, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(x.id, r.arm, day, r.org, r.team, r.threads, r.open, r.waiting, at)),
    ]);
    out[x.id] = rows.reduce((n, r) => n + r.threads, 0);
  }
  return out;
}
