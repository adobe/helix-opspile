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
 * Experiments on the thread agents: for a fixed window, each thread is in one arm, by a hash of
 * its agent's name salted with the experiment's id, so a thread stays in its arm and a new
 * experiment splits the threads afresh; in one by customer (`unit: 'org'`), by its customer's
 * slug instead, the threads and the knowledge-base agents of a customer together; in one by
 * channel (`unit: 'channel'`), by its channel's id, every thread of a channel together. Outside the
 * window no thread is in an arm. Knowledge-base agents (`kb:…`) are not threads and take no part
 * but in one by customer.
 *
 * What an agent in an arm uses is counted for COGS with the arm in the metric's detail
 * (`us.anthropic.claude-sonnet-5-5#model=sonnet`, `armTags`), so the dashboard can set the arms
 * side by side (src/cogs/report.js) and the prices still find the model (`untagged`). What an
 * experiment is judged by is its plan's metrics, in D1 (src/experimentplans.js, the Experiments
 * page, src/cogs/experiments.js); its `measure` is what its arms' tables count, and the primary
 * metric of an experiment without a plan: `prompt`, the cost per million prompt tokens (which
 * the arms do not change), `drafts`, the model's cost per accepted draft (src/draftevents.js),
 * or `replies`, its cost per reply (an accepted draft or a post of the agent's own), the drafts
 * and posts counted by the arm their thread is pinned to. A `pinned` experiment keeps each
 * thread in its arm from when its agent first starts in the window (src/agent/arms.js) until the
 * experiment is `released`, for good if it never is; the others put every thread in its arm for
 * the window only. Beside its measure, the dashboard counts what the agents of an arm did per
 * thread (src/agentactions.js: knowledge, resolutions, follow-ups), and for an experiment with
 * `states`, how its arms' threads stand, counted hourly (src/experimentstates.js): not resolved,
 * waiting on the team.
 *
 * An experiment with `past` is also set against its own past: a unit's arm is a function of its
 * key, so it has one for the days before the window too, and each arm is compared with its own
 * units' two weeks before it, the experiment judged by the one arm's change over the other's (a
 * difference in differences; src/experimentpast.js, src/cogs/report.js `pastOf`). That needs the
 * agents' memory (MEMORY_CLICKHOUSE_*) until an hour after its window closes.
 */

import { memoryEnabled } from './agent/memorydb.js';

/**
 * The prompt cache's retention: pi's `long` (one hour) against `short` (five minutes), from
 * midnight UTC for a week. Outside it, every agent asks for `long`.
 */
export const CACHE = {
  id: 'cache',
  title: 'Prompt cache: one hour or five minutes',
  from: '2026-11-07T00:00:00Z',
  until: '2026-11-14T00:00:00Z',
  measure: 'prompt',
  arms: [
    { id: 'long', label: '1-hour cache' },
    { id: 'short', label: '5-minute cache' },
  ],
  default: 'long',
};

/**
 * The agents' model: the deployed Opus (AGENT_MODEL) against Sonnet 5.5 at the same inference
 * profile (global or geo), judged by the cost per accepted draft. Only threads whose agent first
 * starts in the window take part, each pinned to its arm (src/agent/arms.js): no thread changed
 * model at the window's edges. Only where AGENT_MODEL is an Opus model. The pins held until
 * `released`: since then no arm changes a thread's model, nor tags its use, and every thread runs
 * AGENT_MODEL, Opus again (docs/ARCHITECTURE.md, "Thread agents").
 */
export const MODEL = {
  id: 'model',
  title: 'The agents\' model: Opus or Sonnet',
  from: '2026-11-17T00:00:00Z',
  until: '2026-12-01T00:00:00Z',
  measure: 'drafts',
  pinned: true,
  released: '2026-12-08T00:00:00Z',
  arms: [
    { id: 'opus', label: 'Opus 5.5' },
    { id: 'sonnet', label: 'Sonnet 5.5', model: 'claude-sonnet-5-5' },
  ],
  default: 'opus',
  applies: (env) => /(?:^|\.)anthropic\.claude-opus-/.test(String(env?.AGENT_MODEL || '')),
};

/**
 * Dreaming: once a customer's channels have been quiet for 8 hours, with no dream since their
 * latest message, the customer's knowledge-base agent reviews kb-org, merges what is duplicated,
 * moves what is misfiled and resolves what contradicts itself (src/dreams.js,
 * src/agent/dream.js); against customers whose knowledge base only grows. By customer, not by
 * thread (`unit: 'org'`): a dream changes what every thread of the customer reads. Judged by the
 * cost per accepted draft, the dreams' cost included (their knowledge-base agent's model use is
 * tagged with its customer's arm, as its threads' is).
 */
export const DREAM = {
  id: 'dream',
  title: 'Dreaming: consolidating a customer\'s knowledge base when it is quiet',
  from: '2026-11-18T15:00:00Z',
  // Extended from 2026-12-02 15:00: two weeks were too few customers to tell (−14%, 95% −62% to
  // +103%). Eight weeks halve the interval. The hours between the two were off for everyone.
  until: '2027-01-13T15:00:00Z',
  measure: 'drafts',
  unit: 'org',
  arms: [
    { id: 'off', label: 'Knowledge base as written' },
    { id: 'dream', label: 'Dreams after 8 quiet hours' },
  ],
  default: 'off',
  past: true,
};

/**
 * Compacting an idle thread (ended; on for every thread agent since, src/agent/idlecompact.js:
 * −41% per accepted draft, −49% on Opus and −5% on Sonnet, the acceptance the same): an agent
 * whose thread has been quiet for 65 minutes, past the
 * one-hour prompt cache, summarizes what it has done so far (src/agent/idlecompact.js), so that
 * its next turn reads a short context instead of writing the whole transcript to the cache
 * again; against agents that keep their whole transcript (pi compacts only near the model's
 * 1M-token window). Judged by the cost per accepted draft, the summaries' cost included. Not
 * pinned: threads that started before the window, which hold the long transcripts, take part.
 */
export const COMPACT = {
  id: 'compact',
  title: 'Compacting idle threads',
  from: '2026-11-18T15:00:00Z',
  until: '2026-12-02T15:00:00Z',
  measure: 'drafts',
  arms: [
    { id: 'off', label: 'Whole transcript' },
    { id: 'idle', label: 'Compacted after 65 min idle' },
  ],
  default: 'off',
  // FNV-1a's lowest bit is the parity of the name's odd characters, whatever the salt: split in
  // two by it, the arms would be the model experiment's, or their opposite. Mixed, they cross.
  mixed: true,
};

/**
 * Playbooks told: when new messages reach an agent, Clef is asked which playbooks of the
 * knowledge bases it writes (kb-team, kb-org or kb-person, a shared team's) the thread calls for,
 * and those it is sure of come with the messages, each once (src/agent/playbooks.js); against
 * agents that find a playbook only through the knowledge base's index. By thread, not pinned:
 * threads that started before the window take part. Judged by the cost per reply: per draft a
 * person sent, or post of the agent's own.
 */
export const PLAYBOOKS = {
  id: 'playbooks',
  title: 'Playbooks Clef finds relevant, told to the agent',
  from: '2026-12-03T00:00:00Z',
  until: '2026-12-17T00:00:00Z',
  measure: 'replies',
  arms: [
    { id: 'off', label: 'Playbooks from the index' },
    { id: 'clef', label: 'Relevant playbooks told' },
  ],
  default: 'off',
  past: true,
  mixed: true,
};

/**
 * Memory: the agent queries, with SQL, every step its team's agents took (`query_memory`,
 * src/agent/memory.js), in the memory database (src/agent/memorydb.js), which every agent writes
 * to, in an arm or not; against agents that have only what they are told and their other tools.
 * Every team takes part: no switch, the arm decides. By thread, not pinned: threads that started
 * before the window take part, and an agent gets the tool or loses it when it next starts with
 * its arm changed. Judged by the cost per reply. Only where the memory database is set up.
 */
export const MEMORY = {
  id: 'memory',
  title: 'Memory: SQL over the team\'s agents\' transcripts and traces',
  from: '2026-12-08T00:00:00Z',
  until: '2026-12-22T00:00:00Z',
  measure: 'replies',
  arms: [
    { id: 'off', label: 'What the agent is told' },
    { id: 'sql', label: 'query_memory over the team\'s log' },
  ],
  default: 'off',
  past: true,
  mixed: true,
  applies: memoryEnabled,
};

/**
 * A short system prompt: the thread agent's of at most 1000 tokens (src/agent/shortprompt.js: what
 * may not go wrong, and `guide`, which reads the rest of the full prompt on demand, by topic or by
 * tool), against the full one of about 20,000 tokens. The tools' schemas and the admin team's
 * instructions stay as they are in both. By thread, not pinned: threads that started before the
 * window take part, and an agent changes prompt when it is next told something with its arm
 * changed. Judged by the cost per reply, with the share of tool calls that fail beside it.
 */
export const PROMPT = {
  id: 'prompt',
  title: 'A system prompt of 1000 tokens, the rest on demand',
  from: '2026-12-09T00:00:00Z',
  until: '2026-12-23T00:00:00Z',
  measure: 'replies',
  arms: [
    { id: 'full', label: 'The full system prompt' },
    { id: 'short', label: '1000 tokens and guide' },
  ],
  default: 'full',
  past: true,
  mixed: true,
};

/**
 * The wrap-up: a day after the latest message the agent is woken once more, to file what was
 * learned, draw the stack again, resolve a settled thread and follow up on what was promised
 * (IDLE_PROMPT, src/agent/delivery.js); against agents woken only by messages and by the wake-ups
 * they set themselves (`wakeup_after`, `wakeup_after_idle`, which work in both arms), whose
 * prompt promises no wrap-up (src/agent/tools.js). The arm is read when the wrap-up's schedule
 * fires, not when it is armed: every schedule is armed as before, and the first one due after
 * the window is told again. By thread, not pinned. The cost per reply favours `none` by
 * construction (a wrap-up costs a turn and seldom drafts), so it is judged by that together with
 * what the wrap-up does: knowledge filed, threads resolved and labeled, follow-ups (agent_actions,
 * src/agentactions.js), and the threads left open or waiting on the team (`states`).
 */
export const WRAPUP = {
  id: 'wrapup',
  title: 'Idle check-ins: a wrap-up a day after the latest message, or none',
  from: '2026-12-09T00:00:00Z',
  until: '2026-12-23T00:00:00Z',
  measure: 'replies',
  arms: [
    { id: 'daily', label: 'Wrap-up a day after' },
    { id: 'none', label: 'No wrap-up' },
  ],
  default: 'daily',
  past: true,
  mixed: true,
  states: true,
};

/**
 * Quiet channels: in a channel where nobody who uses the inbox has posted for a week
 * (src/quiet.js), the thread agents take no turns of their own: no assignment, no new messages,
 * no wrap-up, wake-up, watch or link note. A sidebar message is still answered. Once someone who
 * uses the inbox posts there again, the agents that let messages pass are woken and read the
 * thread as it is. Against agents that work every channel they are on in. By channel
 * (`unit: 'channel'`): a channel's threads are in one arm, and its quiet is the channel's. Judged
 * by the cost per reply, with what the arms' agents did and how their threads stand beside it
 * (`states`), as the wrap-up experiment; the turns each arm took and let pass are counted too
 * (`quiet_turns`). A few channels carry most of the cost, and the arms' channels differed before
 * the window, so its comparison with its past (`past`) is split by whether the channel was quiet at
 * the hour, and its verdict is that comparison's.
 */
export const QUIET = {
  id: 'quiet',
  title: 'No agent in channels nobody in the inbox posted in for a week',
  from: '2026-12-09T00:00:00Z',
  until: '2026-12-23T00:00:00Z',
  measure: 'replies',
  unit: 'channel',
  arms: [
    { id: 'always', label: 'Agents in every channel' },
    { id: 'quiet', label: 'None after a week without the inbox' },
  ],
  default: 'always',
  past: true,
  mixed: true,
  states: true,
};

export const EXPERIMENTS = [
  CACHE, MODEL, DREAM, COMPACT, PLAYBOOKS, MEMORY, PROMPT, WRAPUP, QUIET,
];

/** An admin-scheduled model pin is good only during its window, on the same deployment. */
export const activePin = (env, pin, now) => pin?.experiment && pin.control === env.AGENT_MODEL
  && now < Date.parse(pin.until);

/** The experiments judged by the drafts and posts of their threads (src/cogs/report.js). */
export const BY_DRAFTS = new Set(['drafts', 'replies']);

const TAG = /#([a-z0-9_-]+)=([a-z0-9_-]+)/g;

/** FNV-1a, 32 bits: the same number for the same text everywhere. */
/* eslint-disable no-bitwise */
function fnv(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** murmur3's finalizer: every bit of `h` moves every bit of the result. */
function fmix(value) {
  let h = value;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}
/* eslint-enable no-bitwise */

/** Whether `now` is inside the experiment's window. */
export const running = (experiment, now = Date.now()) => now >= Date.parse(experiment.from)
  && now < Date.parse(experiment.until);

/** Whether a pinned experiment's pins still hold at `now`: until it is `released`, if ever. */
export const holding = (experiment, now = Date.now()) => !experiment.released
  || now < Date.parse(experiment.released);

/**
 * The arm the agent `name` is assigned to (`{ id, label }`), whenever it is asked, or null for
 * an agent that is not a thread's: what its drafts are counted by. For an experiment by customer
 * (`unit: 'org'`), `name` is the customer's slug.
 */
export function assignedArm(experiment, name) {
  if (!name || String(name).startsWith('kb:')) {
    return null;
  }
  const { arms } = experiment;
  const h = fnv(`${experiment.id}:${name}`);
  // The experiments before `mixed` keep the arms their threads were assigned.
  return arms[(experiment.mixed ? fmix(h) : h) % arms.length];
}

/**
 * The arm the agent `name` is in now (`{ id, label }`), or null: outside the window, for an
 * agent that is not a thread's, and where the experiment does not apply to `env`.
 */
export function armOf(experiment, name, now = Date.now(), env = undefined) {
  if (!running(experiment, now) || (experiment.applies && !experiment.applies(env))) {
    return null;
  }
  return assignedArm(experiment, name);
}

/** Whether the agent `name` has its memory now: in the memory experiment's `sql` arm. */
export const hasMemory = (name, env, now = Date.now()) => armOf(MEMORY, name, now, env)?.id === 'sql';

/** Whether the agent `name` has the short system prompt now: in the prompt experiment's arm. */
export const hasShortPrompt = (name, now = Date.now()) => armOf(PROMPT, name, now)?.id === 'short';

/**
 * Whether the agent `name` is woken a day after the latest message now: unless it is in the
 * wrap-up experiment's `none` arm, while it runs. Knowledge-base agents have no thread.
 */
export const wrapsUp = (name, env, now = Date.now()) => armOf(WRAPUP, name, now, env)?.id !== 'none';

/** The prompt cache retention the agent `name` asks for now: its arm's, or the default. */
export function cacheRetention(name, now = Date.now()) {
  const arm = armOf(CACHE, name, now);
  return arm ? arm.id : CACHE.default;
}

/**
 * The Bedrock model a thread pinned to the model experiment's `arm` (src/agent/arms.js) runs
 * instead of AGENT_MODEL at `now`, or null: the arm's, at AGENT_MODEL's inference profile, global
 * or geo (`global.anthropic.claude-opus-5-5` runs `global.anthropic.claude-sonnet-5-5`, `us.…`
 * runs `us.…`). A pin is only made where AGENT_MODEL was an Opus model (`applies`), and it held
 * whatever AGENT_MODEL was later, until the experiment was `released`: none since.
 */
export function armModel(env, arm, now = Date.now()) {
  const def = MODEL.arms.find((a) => a.id === arm);
  const geo = /^((?:[a-z]{2,6}\.)?anthropic\.)/.exec(String(env?.AGENT_MODEL || ''));
  return def && def.model && geo && holding(MODEL, now) ? `${geo[1]}${def.model}` : null;
}

/**
 * Who is in an experiment's arms: the agent `name`, or for one by customer its `org`, for one by
 * channel its `channel` (the channel's id).
 */
export function unitOf(experiment, { name, org, channel } = {}) {
  if (experiment.unit === 'org') {
    return org || null;
  }
  return experiment.unit === 'channel' ? channel || null : name;
}

/**
 * What the agent `name`'s model use is tagged with for COGS now: the arms it is in
 * (`#model=sonnet`), or ''. A pinned experiment's arm is the agent's pin (`pins`, by
 * experiment), whenever it is, until the experiment is `released`; the others' by the window, an
 * experiment by customer's by the agent's customer (`org`; a knowledge-base agent's too), one by
 * channel's by its thread's channel (`channel`, the id; a knowledge-base agent has none).
 */
export function armTags(
  name,
  now = Date.now(),
  env = undefined,
  pins = {},
  org = null,
  channel = null,
) {
  const pin = pins.model;
  const tag = activePin(env, pin, now) ? `#${pin.experiment}=${pin.arm}` : '';
  return tag + EXPERIMENTS.map((x) => {
    if (!x.pinned) {
      const unit = unitOf(x, { name, org, channel });
      return [x, unit ? armOf(x, unit, now, env)?.id : null];
    }
    return [x, (holding(x, now) && typeof pins[x.id] === 'string' && pins[x.id]) || null];
  }).filter(([, arm]) => arm).map(([x, arm]) => `#${x.id}=${arm}`).join('');
}

/** A metric's detail without its arms: the model, as priced. */
export const untagged = (detail) => String(detail || '').replace(TAG, '');

/** The experiments and arms in a metric's detail: `[{ experiment, arm, detail }]`. */
export function tagsOf(detail) {
  const plain = untagged(detail);
  return [...String(detail || '').matchAll(TAG)]
    .map((m) => ({ experiment: m[1], arm: m[2], detail: plain }));
}

/** The first experiment and arm in a metric's detail (`tagsOf`), or null. */
export const tagOf = (detail) => tagsOf(detail)[0] || null;
