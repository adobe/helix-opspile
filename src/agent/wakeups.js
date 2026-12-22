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

import { entryOf } from '../drafts.js';
import { personById } from '../inboxperson.js';
import { notifyRoom } from '../notify.js';
import { awake } from '../quiet.js';
import { maySee } from '../shares.js';
import { addSidebarMessage, sidebarId } from '../sidebar.js';
import { agentEnabled } from './enabled.js';
import { orLater } from './later.js';
import { modelProblem } from './model.js';
import { talk } from './sidebar.js';

/**
 * The wake-ups a thread agent sets itself (`wakeup_after`, `wakeup_after_idle`): a message to
 * itself, given back to it as an input of its own once due. `after` is due at a time, whatever
 * happens in the thread; `idle` once nothing has been posted for a while, counted from when it
 * was set and again from every message after it, the agent's own posts too (`rearmIdle`, at
 * the same points as the wrap-up). Each wakes it once.
 *
 * `agent` is the ThreadAgent (its `env`, `ctx.storage`, `schedule`, `cancelSchedule`, `target`,
 * `syncTools`, `syncMcp` and `harness`); these functions are its `setWakeup`, `wakeupDue` and
 * what delivery calls, kept here so they run in Node tests. The ones waiting are `wakeups` in
 * its storage: `[{ id, kind, message, set, due, seconds?, mark?, schedule }]`.
 *
 * A person sets one too (`setReminder`: "remind me if nobody posts here for 2d"), an `idle` one
 * with `person` and `name` and the id of the sidebar message it will be (`sidebar`). Once due, that
 * message is written to the thread's sidebar as theirs and the agent is told it, as it is any
 * sidebar message, so its answer reaches them there. These are not the agent's: it neither sees
 * nor counts them in its MAX_WAKEUPS.
 */

export const MAX_WAKEUPS = 5;
export const MAX_WAKEUP_MESSAGE = 1000;
/** Reminders one person may have waiting in one thread, and the length of their note. */
export const MAX_REMINDERS = 3;
export const MAX_REMINDER_NOTE = 500;
const MINUTE = 60;
export const MIN_WAKEUP_SECONDS = MINUTE;
export const MAX_WAKEUP_SECONDS = 7 * 24 * 60 * MINUTE;
const UNITS = {
  m: MINUTE, min: MINUTE, h: 60 * MINUTE, d: 24 * 60 * MINUTE,
};
const KEY = 'wakeups';

/** `seconds` in the largest unit that has no remainder: 90m, 4h, 2d. */
export function spanText(seconds) {
  const [unit, size] = [['d', UNITS.d], ['h', UNITS.h], ['m', UNITS.m]]
    .find(([, s]) => seconds % s === 0) || ['m', UNITS.m];
  return `${Math.round(seconds / size)}${unit}`;
}

/**
 * How long from `now` a wake-up is: `{ seconds }` for `input`, a duration (`30m`, `4h`, `2d`),
 * or with `time` an ISO 8601 time too; or `{ error }`. At least a minute, at most 7 days.
 */
export function parseAfter(input, now = new Date(), { time = false } = {}) {
  const text = String(input === undefined || input === null ? '' : input).trim();
  const span = /^(\d{1,5})\s*(m|min|h|d)$/i.exec(text);
  let seconds = span ? Number(span[1]) * UNITS[span[2].toLowerCase()] : NaN;
  if (!span && time && /^\d{4}-\d\d-\d\dT/.test(text)) {
    seconds = Math.ceil((Date.parse(text) - now.getTime()) / 1000);
  }
  if (!Number.isFinite(seconds)) {
    return {
      error: time
        ? 'give `after` as a duration from now (30m, 4h, 2d) or an ISO 8601 time'
        : 'give `after` as a duration (30m, 4h, 2d)',
    };
  }
  if (seconds < MIN_WAKEUP_SECONDS) {
    return { error: `a wake-up has to be at least a minute from now (it is ${now.toISOString()})` };
  }
  if (seconds > MAX_WAKEUP_SECONDS) {
    return { error: 'a wake-up can be at most 7 days from now' };
  }
  return { seconds };
}

const listOf = async (agent) => (await agent.ctx.storage.get(KEY)) || [];

const save = (agent, list) => (list.length
  ? agent.ctx.storage.put(KEY, list) : agent.ctx.storage.delete(KEY));

/** A wake-up in one line, for the agent. */
export function wakeupLine(w) {
  const when = w.kind === 'idle'
    ? `after ${spanText(w.seconds)} without a message (due ${w.due} unless one comes)`
    : `at ${w.due}`;
  return `- ${w.id}, ${when}: ${w.message.replace(/\s+/g, ' ').slice(0, 120)}`;
}

/**
 * `wakeup_after` (`kind` 'after') and `wakeup_after_idle` ('idle'): stores the wake-up and arms
 * its schedule. Resolves to `{ wakeup, others }` (the ones that were waiting already) or
 * `{ error }`.
 */
export async function setWakeup(agent, kind, args, now = new Date()) {
  const t = await agent.target();
  if (!t.key) {
    return { error: 'You have no thread to wake up in.' };
  }
  const message = String((args && args.message) || '').trim();
  if (!message) {
    return { error: 'Give the message you want to be woken with. Nothing was set.' };
  }
  if (message.length > MAX_WAKEUP_MESSAGE) {
    return { error: `The message is ${message.length} characters; at most ${MAX_WAKEUP_MESSAGE}. Nothing was set.` };
  }
  const after = parseAfter(args && args.after, now, { time: kind === 'after' });
  if (after.error) {
    return { error: `${after.error}. Nothing was set.` };
  }
  const all = await listOf(agent);
  const others = all.filter((w) => !w.person);
  if (others.length >= MAX_WAKEUPS) {
    return {
      error: `${MAX_WAKEUPS} of your wake-ups are waiting already, so nothing was set:\n${others.map(wakeupLine).join('\n')}`,
    };
  }
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  const due = new Date(now.getTime() + after.seconds * 1000).toISOString();
  const wakeup = {
    id, kind, message, set: now.toISOString(), due,
  };
  if (kind === 'idle') {
    wakeup.seconds = after.seconds;
    wakeup.mark = (await agent.ctx.storage.get('mark')) || null;
    wakeup.schedule = (await agent.schedule(after.seconds, 'wakeupDue', { id, mark: wakeup.mark })).id;
  } else {
    wakeup.schedule = (await agent.schedule(new Date(due), 'wakeupDue', { id })).id;
  }
  await save(agent, [...all, wakeup]);
  console.log(JSON.stringify({
    route: 'agent', wakeup: 'set', kind, seconds: after.seconds, team: t.team,
  }));
  return { wakeup, others };
}

/** A reminder as the inbox shows it: when it is set, due unless a post comes, and its note. */
const reminderOf = (w) => ({
  id: w.id, seconds: w.seconds, set: w.set, due: w.due, note: w.message,
});

/**
 * A reminder of `person` (`name`), the one signed in: `after` (a duration, 30m, 4h, 2d) without a
 * post in the thread, counted again from every post. Its `note` is kept for the message it
 * becomes. Resolves to `{ reminder }` (see `reminderOf`) or `{ error }`.
 */
export async function setReminder(agent, {
  person, name, after, note,
}, now = new Date()) {
  const t = await agent.target();
  if (!t.key) {
    return { error: 'This thread has no agent to remind you.' };
  }
  const text = String(note || '').trim();
  if (text.length > MAX_REMINDER_NOTE) {
    return { error: `The note is ${text.length} characters; at most ${MAX_REMINDER_NOTE}.` };
  }
  const span = parseAfter(after, now);
  if (span.error) {
    return { error: span.error };
  }
  const all = await listOf(agent);
  if (all.filter((w) => w.person === person).length >= MAX_REMINDERS) {
    return { error: `You have ${MAX_REMINDERS} reminders waiting in this thread: cancel one first.` };
  }
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  const mark = (await agent.ctx.storage.get('mark')) || null;
  const w = {
    id,
    kind: 'idle',
    message: text,
    set: now.toISOString(),
    due: new Date(now.getTime() + span.seconds * 1000).toISOString(),
    seconds: span.seconds,
    mark,
    person,
    name: name || 'staff',
    sidebar: sidebarId(),
  };
  w.schedule = (await agent.schedule(span.seconds, 'wakeupDue', { id, mark })).id;
  await save(agent, [...all, w]);
  console.log(JSON.stringify({
    route: 'agent', reminder: 'set', seconds: span.seconds, team: t.team,
  }));
  return { reminder: reminderOf(w) };
}

/** `person`'s reminders waiting in this thread, soonest first. */
export async function listReminders(agent, { person }) {
  return (await listOf(agent)).filter((w) => w.person === person)
    .sort((a, b) => a.due.localeCompare(b.due)).map(reminderOf);
}

/** Cancels `person`'s reminder `id`: nobody else's. `{ ok }`, or `{ error }` where it is gone. */
export async function cancelReminder(agent, { id, person }) {
  const w = (await listOf(agent)).find((x) => x.id === id && x.person === person);
  if (!w) {
    return { error: 'That reminder is not waiting any more.' };
  }
  await agent.cancelSchedule(w.schedule).catch(() => false);
  await save(agent, (await listOf(agent)).filter((x) => x.id !== w.id));
  return { ok: true };
}

/**
 * A message after `mark`, the agent's own too: the idle wake-ups count from it again. Armed
 * before the mark moves, as the wrap-up is (src/agent/delivery.js).
 */
export async function rearmIdle(agent, mark, now = new Date()) {
  const list = await listOf(agent);
  if (!list.some((w) => w.kind === 'idle' && w.mark !== mark)) {
    return;
  }
  const next = [];
  for (const w of list) {
    if (w.kind !== 'idle' || w.mark === mark) {
      next.push(w);
    } else {
      // eslint-disable-next-line no-await-in-loop
      await agent.cancelSchedule(w.schedule).catch(() => false);
      // eslint-disable-next-line no-await-in-loop
      const s = await agent.schedule(w.seconds, 'wakeupDue', { id: w.id, mark });
      next.push({
        ...w, mark, schedule: s.id, due: new Date(now.getTime() + w.seconds * 1000).toISOString(),
      });
    }
  }
  await save(agent, next);
}

/** What the agent is told when wake-up `w` is due. */
export function wakeupText(w) {
  const how = w.kind === 'idle'
    ? `with wakeup_after_idle at ${w.set}: nothing has been posted in the thread for ${spanText(w.seconds)}`
    : `with wakeup_after at ${w.set}, for ${w.due}`;
  return `A wake-up you set yourself is due (wake-up ${w.id}, set ${how}). Your message to yourself:`
    + `\n<wakeup>\n${w.message}\n</wakeup>\n\nLook at the thread as it is now. If what the message`
    + ' asks still needs doing, do it; if it was done or overtaken meanwhile, change nothing and'
    + ' say so in your note.';
}

/** What the person's reminder says in the sidebar, as their message. */
export function reminderText(w) {
  return `Reminder I asked for: nobody has posted in this thread for ${spanText(w.seconds)}.`
    + `${w.message ? ` My note: ${w.message}` : ''}\n\nWhere does it stand, and what should a`
    + ' follow-up say? Draft it if it fits.';
}

/**
 * A person's reminder is due: it becomes their message in the thread's sidebar, which the agent
 * answers as it does any, so the answer is shown to them. Not held back by the quiet experiment:
 * they asked for it. Written once (`sidebar` is its id, kept from when it was set): one that a
 * failure after the write finds again is told, not written twice. It leaves the list once told.
 *
 * Whether they may still use the sidebar is asked again before the write (`maySee`, as when they
 * set it): not so any more, it is dropped unsaid. Never after it, as having talked in the sidebar
 * lets them see it. A lookup that fails throws, so it is asked again, not dropped.
 */
async function tellReminder(agent, t, w, drop) {
  const { env } = agent;
  const text = reminderText(w);
  const written = await env.DB.prepare('SELECT 1 AS found FROM sidebar_messages WHERE id = ?')
    .bind(w.sidebar).first();
  let entry = null;
  if (!written) {
    const [me, place] = await Promise.all([personById(env, w.person), entryOf(env, t.key)]);
    if (!me || !place || !await maySee(env, me)(place.teams, place)) {
      await drop();
      return { result: 'skip', reason: 'no access' };
    }
    entry = place;
    await addSidebarMessage(env, t.key, {
      id: w.sidebar, person: w.person, name: w.name, text,
    });
  }
  const res = await talk(agent, { id: w.sidebar, by: w.name, text });
  if (res.error) {
    throw new Error(res.error);
  }
  await drop();
  entry = entry || await entryOf(env, t.key).catch(() => null);
  if (entry) {
    await notifyRoom(env, entry.teams, { type: 'sidebar', thread: entry.key });
  }
  console.log(JSON.stringify({ route: 'agent', reminder: 'due', team: t.team }));
  return { result: 'told' };
}

/** wakeupDue, once: it may throw. */
async function tellDue(agent, payload) {
  const list = await listOf(agent);
  const w = payload && list.find((x) => x.id === payload.id);
  if (!w || (w.kind === 'idle' && payload.mark !== w.mark)) {
    return { result: 'skip', reason: 'not this one' };
  }
  // The list as it is then: another may have been set, or this one counted again, meanwhile.
  const drop = async () => save(agent, (await listOf(agent)).filter((x) => x.id !== w.id));
  const { env } = agent;
  const t = await agent.target();
  if (!t.key || modelProblem(env) || !await agentEnabled(env, t.channelId, t.team)) {
    await drop();
    return { result: 'skip', reason: 'no agent' };
  }
  if (w.sidebar) {
    return tellReminder(agent, t, w, drop);
  }
  // Resting in a quiet channel (src/quiet.js): it is dropped, as one of an agent turned off.
  if (!await awake(agent, t, 'wakeup')) {
    await drop();
    return { result: 'skip', reason: 'quiet channel' };
  }
  await agent.syncTools();
  await agent.syncMcp();
  await agent.harness.submit(wakeupText(w), { operationId: `wakeup:${w.id}`, whenBusy: 'followUp' });
  await drop();
  console.log(JSON.stringify({
    route: 'agent', wakeup: 'due', kind: w.kind, team: t.team,
  }));
  return { result: 'told' };
}

/**
 * ThreadAgent.wakeupDue, the schedule callback: tells the agent its message, once, unless the
 * wake-up is gone, an idle one was counted again from a later message, or the agent was turned
 * off since (then it is dropped). It leaves the list once the agent was told: a failure before
 * finds it there when the callback is armed again (`orLater`, src/agent/later.js), and the harness
 * takes the operation `wakeup:<id>` once.
 */
export function wakeupDue(agent, payload) {
  return orLater(agent, 'wakeupDue', payload, () => tellDue(agent, payload));
}
