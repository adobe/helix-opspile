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

import { armOf, QUIET, running } from './experiments.js';

/*
 * Quiet channels: the quiet experiment (QUIET in src/experiments.js; docs/STATE-MACHINES.md,
 * "Quiet channel"; docs/models/QuietChannel.tla).
 *
 * Someone who uses the inbox is a person with a read the inbox kept: a thread they opened there
 * (`watermarks.via = 'open'`, src/room.js). Their post in a channel is a message of theirs there
 * (`messages.person`), or one they posted there from the inbox as the opspile app (`app_posts`). A
 * channel is quiet when nobody who uses the inbox posted in it for QUIET_DAYS. `inbox_posts` keeps
 * each channel's latest such post as it comes (`noteInboxPost`: the normalizer, and
 * src/postapp.js), so whether a channel is quiet is that time and the clock: it goes quiet by
 * itself, with nothing written, and wakes with the next post.
 *
 * In the experiment's `quiet` arm, the agent of a thread in a quiet channel takes no turn of its
 * own (`awake`): neither its assignment nor new messages, its wrap-up, a wake-up it set, a watch
 * or a link note. A sidebar message is a person's in the inbox, and is answered. An agent that let
 * messages pass leaves a row in `quiet_skips`, and the post that wakes the channel pokes it
 * (`wake`): it reads the thread as it is then, from its mark on (the whole thread, if it was never
 * told any of it). In both arms, the turns are counted by whether the channel was quiet, taken or
 * let pass (`quiet_turns`), and what the model cost since (`quietCost`), for the COGS dashboard.
 */

/** How long a channel stays awake after the latest post of someone who uses the inbox. */
export const QUIET_DAYS = 7;
const QUIET_MS = QUIET_DAYS * 24 * 60 * 60 * 1000;

/** The turns that are a person's in the inbox: taken whatever the channel, and counted. */
const ALWAYS = new Set(['sidebar']);
/** The turns on messages the agent has not seen: one let pass waits for the channel to wake. */
const WAITS = new Set(['assigned', 'messages']);
/** The most agents one post wakes (a queue batch); the others wait for their next message. */
const WAKE_MAX = 100;
/** As a message's own poke waits (AGENT_DELAY_SECONDS in src/agent/stub.js). */
const WAKE_DELAY_SECONDS = 15;

const iso = (ms) => new Date(ms).toISOString();
const dayOf = (ms) => iso(ms).slice(0, 10);

/**
 * The deployment's exceptions to the experiment (`QUIET_EXEMPT`, comma-separated): a channel id
 * (`C…`), all of whose threads are out of it, or a channel id and a bot's user id
 * (`C…/U…`), the threads that bot starts there. As a Map of channel id to `null` (all) or the
 * Set of those bots.
 */
export function exemptions(env) {
  const map = new Map();
  for (const entry of String((env && env.QUIET_EXEMPT) || '').split(',')) {
    const [channel, bot] = entry.trim().split('/').map((s) => s.trim());
    if (channel && !(map.has(channel) && map.get(channel) === null)) {
      map.set(channel, bot ? new Set([...(map.get(channel) || []), bot]) : null);
    }
  }
  return map;
}

/**
 * Whether thread `t` is out of the experiment (`exemptions`): its channel is, or the bot that
 * posted its root (the earliest message of its inbox entry, its group's root after a re-thread)
 * is, in that channel. The root is read only for a channel listed with bots.
 */
async function exempt(env, t) {
  const listed = exemptions(env);
  const channel = String(t.channelId);
  if (!listed.has(channel)) {
    return false;
  }
  const bots = listed.get(channel);
  if (!bots) {
    return true;
  }
  const root = await env.DB.prepare('SELECT author_key FROM messages WHERE thread = ? ORDER BY at LIMIT 1')
    .bind(t.key).first();
  const user = root && root.author_key ? String(root.author_key).split(':').pop() : '';
  return bots.has(user);
}

/**
 * Whether the posts are kept: until the experiment ends, from before it starts, so that it
 * starts with them (migration 0133 wrote the earlier ones).
 */
export const keeping = (now = Date.now()) => now < Date.parse(QUIET.until);

/** Whether a channel whose latest post by someone who uses the inbox was `at` is quiet `now`. */
export const isQuiet = (at, now = Date.now()) => !at || Date.parse(at) <= now - QUIET_MS;

/**
 * The agents that let messages pass in channel `channelId` (its `quiet_skips`), each poked: it
 * reads its thread as it is, and clears its row once it takes the turn (`awake`). A row stays
 * until then, so a poke that was lost is made again by the next post, or by its own job delivered
 * again (`noteInboxPost`), and one made twice is harmless. How many were poked.
 */
export async function wake(env, channelId) {
  const { results } = await env.DB.prepare(`SELECT thread FROM quiet_skips WHERE channel_id = ?
    ORDER BY at DESC LIMIT ${WAKE_MAX}`).bind(String(channelId)).all();
  const jobs = (results || []).map((r) => ({
    body: { agent: r.thread }, delaySeconds: WAKE_DELAY_SECONDS,
  }));
  if (!jobs.length || !env.NORMALIZE) {
    return 0;
  }
  if (env.NORMALIZE.sendBatch) {
    await env.NORMALIZE.sendBatch(jobs);
  } else {
    for (const j of jobs) {
      // eslint-disable-next-line no-await-in-loop
      await env.NORMALIZE.send(j.body, { delaySeconds: j.delaySeconds });
    }
  }
  return jobs.length;
}

/**
 * A post in channel `channelId` at `at` by `person` (a `people` id): the channel's latest by
 * someone who uses the inbox, when `person` is one, or `inbox` (posted from the inbox itself, as
 * the app), and later than the one kept; then the agents that let messages pass there are woken.
 * The post kept already (its `at` and `person`: the queue delivering its job again, after a wake
 * that failed) is written again, the same, and wakes them again: a poke is harmless to repeat,
 * since a row stays until its agent takes its turn. One statement, and a read when it was
 * written. Whether it was; a wake that fails throws, and the job is delivered again.
 */
export async function noteInboxPost(env, {
  channelId, person, at, inbox = false,
}, now = Date.now()) {
  if (!env.DB || !channelId || !person || !at || !keeping(now)) {
    return false;
  }
  // The SELECT has its WHERE, which SQLite needs to tell its upsert from a join.
  const res = await env.DB.prepare(`INSERT INTO inbox_posts (channel_id, at, person)
      SELECT ?1, ?2, ?3 WHERE ?4 = 1
        OR EXISTS (SELECT 1 FROM watermarks WHERE person = ?3 AND via = 'open')
    ON CONFLICT (channel_id) DO UPDATE SET at = excluded.at, person = excluded.person
      WHERE excluded.at > inbox_posts.at
        OR (excluded.at = inbox_posts.at AND excluded.person = inbox_posts.person)`)
    .bind(String(channelId), String(at), Number(person), inbox ? 1 : 0).run();
  if (!res.meta || !res.meta.changes) {
    return false;
  }
  await wake(env, channelId);
  return true;
}

/** Thread `key`'s channel as the gate reads it: quiet or not, and whether it let messages pass. */
async function stateOf(env, channel, key, now) {
  const row = await env.DB.prepare(`SELECT
      (SELECT at FROM inbox_posts WHERE channel_id = ?1) AS at,
      EXISTS (SELECT 1 FROM quiet_skips WHERE channel_id = ?1 AND thread = ?2) AS skipped`)
    .bind(channel, key).first();
  return { quiet: isQuiet(row && row.at, now), skipped: Boolean(row && row.skipped) };
}

/** One turn counted, taken or let pass. Never fails: it only counts. */
async function count(env, t, arm, kind, quiet, taken, now) {
  await env.DB.prepare(`INSERT INTO quiet_turns
      (day, arm, org, team, kind, quiet, taken, turns, usd) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0)
    ON CONFLICT (day, arm, org, team, kind, quiet, taken) DO UPDATE SET turns = turns + 1`)
    .bind(dayOf(now), arm, t.org || '', t.team || '', kind, quiet ? 1 : 0, taken ? 1 : 0).run()
    .catch(() => {});
}

/**
 * Whether the agent of thread `t` (its target: `key`, `channelId`, `org`, `team`) takes a turn of
 * `kind` now: `assigned` (its first messages), `messages`, `idle` (the wrap-up), `wakeup`,
 * `watch`, `related`, `retitle` (src/agent/retitle.js) or `sidebar`. Outside the quiet
 * experiment, always, with nothing read. In it, the channel is read (one D1 read) and the turn
 * counted. In its `quiet` arm, in a quiet channel, every kind but `sidebar` is let pass; one on
 * messages the agent has not seen (`assigned`, `messages`) writes its `quiet_skips` row first
 * and reads the channel again, which then decides:
 * a post that woke the channel before the row was written is seen by that read, and one after it
 * finds the row (`wake`; docs/models/QuietChannel.tla). A turn on messages that is taken clears
 * the row. The arm and what the channel was are kept for `quietCost`. A read or write that fails
 * is a turn taken, as without the experiment.
 *
 * A thread out of it (`exempt`: `QUIET_EXEMPT`) takes every turn, uncounted, as outside the
 * window; one on messages clears a row it left before it was listed.
 */
export async function awake(agent, t, kind, now = Date.now()) {
  const { env } = agent;
  const arm = t && t.key && t.channelId ? armOf(QUIET, String(t.channelId), now, env) : null;
  if (!arm || !env.DB) {
    return true;
  }
  const channel = String(t.channelId);
  try {
    if (await exempt(env, t)) {
      if (WAITS.has(kind)) {
        await env.DB.prepare('DELETE FROM quiet_skips WHERE channel_id = ? AND thread = ?')
          .bind(channel, t.key).run();
      }
      // Its model's cost is not added to a turn it was counted for before it was listed.
      if (agent.ctx && agent.ctx.storage) {
        await agent.ctx.storage.delete('quiet:turn');
      }
      return true;
    }
    let state = await stateOf(env, channel, t.key, now);
    let pass = arm.id === 'quiet' && state.quiet && !ALWAYS.has(kind);
    if (pass && WAITS.has(kind)) {
      await env.DB.prepare(`INSERT INTO quiet_skips (channel_id, thread, at) VALUES (?, ?, ?)
        ON CONFLICT (channel_id, thread) DO UPDATE SET at = excluded.at`)
        .bind(channel, t.key, iso(now)).run();
      state = await stateOf(env, channel, t.key, now);
      pass = state.quiet;
    }
    if (!pass && state.skipped && WAITS.has(kind)) {
      await env.DB.prepare('DELETE FROM quiet_skips WHERE channel_id = ? AND thread = ?')
        .bind(channel, t.key).run();
    }
    await count(env, t, arm.id, kind, state.quiet, !pass, now);
    if (!pass && agent.ctx && agent.ctx.storage) {
      await agent.ctx.storage.put('quiet:turn', {
        arm: arm.id, org: t.org || '', team: t.team || '', kind, quiet: state.quiet,
      });
    }
    if (pass) {
      console.log(JSON.stringify({
        route: 'agent', quiet: 'let pass', kind, team: t.team || null,
      }));
    }
    return !pass;
  } catch (e) {
    console.log(JSON.stringify({
      route: 'agent', quiet: 'failed', kind, error: e.message,
    }));
    return true;
  }
}

/**
 * What the agent's model cost since it was last metered (`usd`, as pi's catalog prices it), for
 * the turn it took last (`quiet:turn`, kept by `awake`): added to that turn's count of the day.
 * While the experiment runs only; never fails.
 */
export async function quietCost(agent, usd, now = Date.now()) {
  const { env } = agent;
  if (!(usd > 0) || !env.DB || !running(QUIET, now) || !agent.ctx || !agent.ctx.storage) {
    return;
  }
  try {
    const turn = await agent.ctx.storage.get('quiet:turn');
    if (!turn) {
      return;
    }
    await env.DB.prepare(`INSERT INTO quiet_turns
        (day, arm, org, team, kind, quiet, taken, turns, usd) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?)
      ON CONFLICT (day, arm, org, team, kind, quiet, taken) DO UPDATE SET usd = usd + excluded.usd`)
      .bind(dayOf(now), turn.arm, turn.org, turn.team, turn.kind, turn.quiet ? 1 : 0, usd).run();
  } catch {
    // Counting never fails the work.
  }
}
