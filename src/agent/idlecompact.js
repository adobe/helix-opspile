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

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { compactOnIdle } from '@ai-ecoverse/pi-durable-extras/compact-on-idle';
import { armOf, COMPACT } from '../experiments.js';
import { modelProblem } from './model.js';

/*
 * Compacting an idle thread (on for every thread agent since the compaction experiment,
 * src/experiments.js, ended): a thread agent whose conversation has been quiet for 65 minutes has
 * pi summarize its transcript (pi-durable's manual compaction: the older entries become one
 * summary, the latest ~20k tokens stay as they are), so its next turn starts from a short context.
 * 65 minutes, because the agents ask for the one-hour prompt cache: before that, the next turn
 * would read the whole transcript from the cache for a tenth of the input price, and a summary
 * would only cost.
 *
 * The mechanics are @ai-ecoverse/pi-durable-extras' `compactOnIdle`, driven from the agent's own
 * schedule (its external mode, `arm` and `fire`): quiet is measured from the newest model message
 * of the thread's conversation (its session doc `pi-durable-extras.compact-on-idle` keeps what it
 * has seen), and a quiet stretch is claimed in pi's commit before it compacts, so it compacts once.
 * The policy is opspile's: which agents (`compacting`), not while the model is unusable, nor while
 * the thread has work pending, 65 minutes, 100k tokens, COMPACT_INSTRUCTIONS.
 *
 * `agent` is the ThreadAgent (its `name`, `env`, `ctx.storage`, `schedule`, `cancelSchedule` and
 * `harness`); these functions are its `armCompact` and `compactIdle`, kept here so they run in
 * Node tests. The schedule is `compact-idle` in its storage: `{ schedule, token, due, set }`, the
 * schedule's payload naming the token, so only the latest fires. A key and schedule of the code
 * before (`{ schedule, token, set }`, no `due`) fire as one of these.
 */

export const COMPACT_IDLE_SECONDS = 65 * 60;
// Below this a summary costs more than it saves: the summary reads the context once at the input
// price, and keeps ~20k tokens besides.
export const COMPACT_MIN_TOKENS = 100_000;
// How long a compaction is waited for, in its schedule callback: summaries take a minute or two;
// one still running after this is placed when it is done, unwatched.
export const COMPACT_WAIT_MS = 10 * 60 * 1000;
const KEY = 'compact-idle';
// The thread's conversation, pi's root, and the harness's name for it (ROOT_SESSION).
const ROOT = ROOT_CONVERSATION_ID;
const ROOT_SESSION = String(ROOT_CONVERSATION_ID);
// What `compactOnIdle` says, in this file's words (the log line's).
const SKIPPED = { disabled: 'off', busy: 'busy', small: 'small' };

/** What the summary keeps, in place of pi's focus on a coding session. */
export const COMPACT_INSTRUCTIONS = 'This is a support thread between a customer and Adobe\'s team,'
  + ' worked by you, the thread\'s agent; not a coding session. Keep: what the customer asked and'
  + ' what is still open; what the team or you told the customer or promised, and when; where the'
  + ' draft stands; what you wrote to the knowledge bases (repository and path) and drew; the'
  + ' wake-ups you set and the follow-ups owed; the people involved, by name, with their role;'
  + ' message ids, permalinks, URLs, ticket numbers, versions and error messages exactly, as'
  + ' given. What read_thread shows again in full (the messages themselves) needs no more than a'
  + ' line each.';

/**
 * Whether the agent `name` compacts when idle now: every thread agent, since the experiment
 * (2026-11-18 to 2026-12-02) found it cheaper at the same acceptance; inside its window, only
 * its `idle` arm, as it ran. Knowledge-base agents never.
 */
export function compacting(name, env, now = Date.now()) {
  if (!name || String(name).startsWith('kb:')) {
    return false;
  }
  const arm = armOf(COMPACT, name, now, env);
  return arm ? arm.id === 'idle' : now >= Date.parse(COMPACT.until);
}

/** The agent's compaction on idle at `now`, reporting its outcome to `report`. */
function idleCompaction(agent, now, report) {
  return compactOnIdle({
    enabled: () => compacting(agent.name, agent.env, now) && !modelProblem(agent.env),
    idleMs: COMPACT_IDLE_SECONDS * 1000,
    minTokens: COMPACT_MIN_TOKENS,
    instructions: COMPACT_INSTRUCTIONS,
    onOutcome: report,
    now: () => now,
  });
}

/**
 * Sets the agent's schedule for `due` (ms), in place of the one it had. The due times `arm` and
 * `fire` give only move on, so one kept for the same time or later is newer than `due` (read before
 * a later message), and stays. To the second after: the schedule keeps whole seconds, and one a
 * second early would only find it early.
 */
async function scheduleAt(agent, due, now) {
  const { storage } = agent.ctx;
  const previous = await storage.get(KEY);
  if (previous && previous.due >= due) {
    return;
  }
  if (previous) {
    await agent.cancelSchedule(previous.schedule).catch(() => false);
  }
  const token = `${due}`;
  const s = await agent.schedule(new Date(Math.ceil(due / 1000) * 1000), 'compactIdle', { token });
  await storage.put(KEY, {
    schedule: s.id, token, due, set: new Date(now).toISOString(),
  });
}

/**
 * A turn of the agent ended: compact once its conversation has been quiet for
 * COMPACT_IDLE_SECONDS, from its newest model message, unless another one comes first (which waits
 * again from itself). Only where `compacting`.
 */
export async function armCompact(agent, now = Date.now()) {
  if (!compacting(agent.name, agent.env, now)) {
    return;
  }
  const pi = await agent.harness.pi();
  const due = await idleCompaction(agent, now).arm(pi, ROOT, BACKGROUND_CONTEXT);
  if (due !== undefined) {
    await scheduleAt(agent, due, now);
  }
}

/**
 * How compaction `id` ended: its outcome's status (`completed`, `failed: …`), or `running` when
 * it took longer than COMPACT_WAIT_MS.
 */
async function settled(pi, id) {
  let timer;
  const task = await Promise.race([
    pi.waitForTask(id, BACKGROUND_CONTEXT),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), COMPACT_WAIT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  const outcome = task && task.state && task.state.outcome;
  if (!outcome) {
    return 'running';
  }
  const error = outcome.error && String(outcome.error.message || outcome.error).slice(0, 200);
  return error ? `${outcome.status}: ${error}` : outcome.status;
}

/**
 * Schedule callback: the thread's conversation has been quiet for COMPACT_IDLE_SECONDS, or should
 * have been. Compacts once per quiet stretch, when the agent still compacts (`compacting`),
 * nothing waits for it, and its context holds COMPACT_MIN_TOKENS, and waits for the summary a
 * while: `{ compacted, tokens }`, or `{ skipped }`. Early (a message since), it waits again.
 */
export async function compactIdle(agent, payload, now = Date.now()) {
  const { storage } = agent.ctx;
  const kept = await storage.get(KEY);
  if (!kept || !payload || payload.token !== kept.token) {
    return { skipped: 'superseded' };
  }
  await storage.delete(KEY);
  if (!compacting(agent.name, agent.env, now) || modelProblem(agent.env)) {
    return { skipped: 'off' };
  }
  // The thread's work waiting, or running (also parked on a tool): its turn's end arms it again.
  // Not another session's (a seed's), whose end may come before that work has settled.
  const pending = await agent.harness.pending({ session: ROOT_SESSION });
  if (pending.some((p) => p.status !== 'parked')) {
    return { skipped: 'busy' };
  }
  const pi = await agent.harness.pi();
  let outcome;
  const fired = await idleCompaction(agent, now, (o) => {
    outcome = o;
  }).fire(pi, ROOT, BACKGROUND_CONTEXT);
  if (fired.status === 'early') {
    await scheduleAt(agent, fired.due, now);
    return { skipped: 'early', due: new Date(fired.due).toISOString() };
  }
  if (!outcome) {
    // `stopped`: no conversation; else this quiet stretch was compacted, or skipped, before.
    return { skipped: fired.status === 'stopped' ? 'stopped' : 'again' };
  }
  if (outcome.status === 'skipped') {
    const { reason, tokens } = outcome;
    return { skipped: SKIPPED[reason], ...(reason === 'small' ? { tokens } : {}) };
  }
  return { compacted: await settled(pi, outcome.taskId), tokens: outcome.tokens };
}
