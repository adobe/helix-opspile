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

import { WRAPUP, wrapsUp } from '../experiments.js';
import { internalChannel, toolSwitches } from './agenttools.js';
import { TYPICAL } from './draftlength.js';
import {
  agentEnabled, deliveryText, entryMessages, markOf, screen, untrusted,
} from './deliver.js';
import { orLater } from './later.js';
import { mentionedOutside } from './members.js';
import { modelProblem } from './model.js';
import { playbookPick } from './playbooks.js';
import { relatedNote } from './related.js';
import { rearmIdle } from './wakeups.js';
import { awake } from '../quiet.js';
import { ownPosts, postKey } from '../ownposts.js';
import { keepWithheld } from './withheld.js';

/** The verdict of a message the opspile app posted itself: read as it is, never checked. */
export const OWN = Object.freeze({ own: true, flagged: false });

/**
 * How a thread agent is told about messages. `agent` is the ThreadAgent (its `env`, `ctx`,
 * `schedule`, `cancelSchedule`, `target`, `syncTools`, `syncMcp`, `syncUploads` and `harness`);
 * these functions are its `verdicts`, `deliver`, `armIdle` and `idle`, kept here so they run in
 * Node tests.
 */

// A day after the latest message, once more: file what was learned.
export const IDLE_SECONDS = 24 * 60 * 60;

export const IDLE_PROMPT = 'Nothing has been posted in the thread for a day. Look at where it stands:'
  + ' if something worth remembering came out of it, put it into the knowledge bases, and if it'
  + ' showed anything about the customer\'s stack that their stack drawing lacks or has wrong,'
  + ' draw it again; if the'
  + ' team owes the customer an answer or a follow-up, make sure the draft has it; if someone'
  + ' said they would do something (add a person, send a fix, answer a question) and nothing'
  + ' shows it done, check (find_member, the thread) and follow up: do it yourself where your'
  + ' tools can, else say in your note what still waits (never remind them with ask_teammate);'
  + ' otherwise change nothing.';

/**
 * The version of a message a verdict is of: its latest edit's time, or null as it was posted. A
 * verdict kept without `edited` is of the message as posted. Versions are ISO times, so a later
 * edit's sorts after an earlier one's, and the message as posted ('') before them all.
 */
const versionOf = (m) => m.editedAt || null;

/** Whether verdict `v` is of a later version than message `m` as a read has it. */
const laterThan = (v, m) => Boolean(v) && (v.edited || '') > (versionOf(m) || '');

/**
 * Whether verdict `v` stands for message `m` as it is now: it is of this version. One a person
 * let the agent read (`released`) is too, of the version they were shown: what they found safe
 * was that text, so an edit after it is checked again, and withheld only if that check flags it.
 */
const standsFor = (v, m) => Boolean(v) && v.p !== null && v.p !== undefined
  && (v.edited || null) === versionOf(m);

/**
 * Clef verdicts for the untrusted ones among `messages`, by message id. A verdict is kept, so a
 * version of a message is checked once: an edit is checked again, a released message's too. A
 * check that failed is not a verdict: the message is withheld for now, and asked about again the
 * next time it is read. The opspile app's own posts (src/ownposts.js: the agent's, a person's as
 * the app, a draft sent as the app) are no prompt injections: never checked, their verdict
 * `OWN`, and what was kept of them before is forgotten (`keepWithheld`).
 */
export async function verdictsOf(agent, messages) {
  const out = new Map();
  const outside = messages.filter(untrusted);
  const own = await ownPosts(agent.env, outside, {
    posted: (await agent.ctx.storage.get('posted')) || [],
  });
  const mine = outside.filter((m) => own.has(postKey(m)));
  mine.forEach((m) => out.set(m.id, OWN));
  const checks = outside.filter((m) => !own.has(postKey(m)));
  for (let i = 0; i < checks.length; i += 100) {
    const batch = checks.slice(i, i + 100);
    // eslint-disable-next-line no-await-in-loop
    const stored = await agent.ctx.storage.get(batch.map((m) => `verdict:${m.id}`));
    for (const m of batch) {
      let v = stored.get(`verdict:${m.id}`);
      // Kept before this was so, or of a version before an edit: not this one's verdict.
      if (!standsFor(v, m)) {
        // eslint-disable-next-line no-await-in-loop
        v = await screen(agent.env, m);
        // Another read checked this version meanwhile, and someone may have let the agent read
        // it since (src/agent/withheld.js `release`): theirs stands. One that read a later
        // version kept its verdict: that one stays, and this read's is of the text it has.
        // eslint-disable-next-line no-await-in-loop
        const since = await agent.ctx.storage.get(`verdict:${m.id}`);
        if (standsFor(since, m)) {
          v = since;
        } else if (v.p !== null && !laterThan(since, m)) {
          v = versionOf(m) ? { ...v, edited: versionOf(m) } : v;
          // eslint-disable-next-line no-await-in-loop
          await agent.ctx.storage.put(`verdict:${m.id}`, v);
        }
        console.log(JSON.stringify({
          route: 'agent', check: 'injection', message: m.id, p: v.p, flagged: v.flagged,
        }));
      }
      out.set(m.id, v);
    }
  }
  // As stored now, not as this read has them: another read may have kept a later version's.
  await keepWithheld(agent, checks, mine);
  return out;
}

/**
 * Wakes the agent a day after message `mark`, unless another one comes first; and counts the
 * wake-ups it set with wakeup_after_idle from `mark` again (src/agent/wakeups.js).
 */
export async function armIdle(agent, mark) {
  await rearmIdle(agent, mark);
  const previous = await agent.ctx.storage.get('idle');
  if (previous) {
    await agent.cancelSchedule(previous).catch(() => false);
  }
  const s = await agent.schedule(IDLE_SECONDS, 'idle', { mark });
  await agent.ctx.storage.put('idle', s.id);
}

/** idle, once: it may throw. */
async function wrapUp(agent, payload) {
  const mark = await agent.ctx.storage.get('mark');
  if (!payload || payload.mark !== mark || modelProblem(agent.env)) {
    return;
  }
  // The wrap-up experiment's arm, as it is when the schedule fires (src/experiments.js WRAPUP):
  // in `none`, the day without messages ends unsaid, and the next message arms it again.
  if (!wrapsUp(agent.name, agent.env)) {
    console.log(JSON.stringify({ route: 'agent', wrapup: 'skipped', experiment: WRAPUP.id }));
    return;
  }
  // Turned off since, or resting in a quiet channel (src/quiet.js): no wrap-up either.
  const t = await agent.target();
  if (!t.key || !await agentEnabled(agent.env, t.channelId, t.team)
    || !await awake(agent, t, 'idle')) {
    return;
  }
  await agent.ctx.storage.delete('idle');
  await agent.syncTools();
  await agent.syncMcp();
  await agent.harness.submit(IDLE_PROMPT, { operationId: `idle:${mark}`, whenBusy: 'followUp' });
}

/**
 * Schedule callback: a day without messages. One whose D1 failed is armed again a while later
 * (`orLater`, src/agent/later.js), with its `mark`; the harness takes `idle:<mark>` once.
 */
export function idle(agent, payload) {
  return orLater(agent, 'idle', payload, () => wrapUp(agent, payload));
}

/** The versions of the edited ones among `messages`, by id: what `edits` keeps. */
const editsOf = (messages) => Object.fromEntries(messages.filter((m) => m.editedAt)
  .map((m) => [String(m.id), m.editedAt]));

/**
 * Whether a person edited message `m` since the agent was told it (`told`, its `edits`). A bot's
 * edits are not told: a bot's status line or placeholder is edited again and again.
 */
const editedSince = (m, told) => Boolean(m.editedAt) && Boolean(m.author)
  && m.author.kind === 'person' && m.editedAt > (told[String(m.id)] || '');

/**
 * How new messages join what the agent is doing: steered into a run, as the latest input of its
 * turn, except while a sidebar message is pending (src/agent/sidebar.js). Steered into its turn,
 * they would become the turn's input: posting would be allowed again with the sidebar question in
 * context, and its answer would be kept as the thread's note. Then they follow, as a run of their
 * own. A pending list that cannot be read counts as one with a sidebar message.
 */
export async function whenBusy(agent) {
  try {
    const pending = agent.harness.pending ? await agent.harness.pending() : [];
    return pending.some((p) => String(p.operationId || '').startsWith('sidebar:')) ? 'followUp' : 'steer';
  } catch {
    return 'followUp';
  }
}

/**
 * A task on first assignment only, not an instruction on every turn (sidebar, idle, all-clear).
 * Only a team's own internal Slack signal channel with posting explicitly enabled there. A team
 * default or a one-thread grant alone is not a request for unsolicited incident reports.
 */
async function assessment(agent, t, messages, verdicts) {
  const { env } = agent;
  if (t.source !== 'slack' || t.orgType !== 'internal' || t.individual || !env.SIGNALS
    || !messages.every((m) => {
      const v = verdicts.get(m.id);
      return m.author?.kind === 'bot' && v && !v.flagged && !v.own;
    })) {
    return '';
  }
  const age = Date.now() - Date.parse(messages[0].at);
  if (!(age >= 0 && age < 15 * 60 * 1000) || !(await agent.currentTools()).includes('post_message')) {
    return '';
  }
  const [source, internal, switches] = await Promise.all([
    env.SIGNALS.prepare(`SELECT 1 FROM sources WHERE scope = ? AND channel = ?
      AND kind = 'channel' AND enabled = 1`)
      .bind(`team:${t.team}`, `${t.source}:${t.tenant}:${t.channelId}`).first(),
    internalChannel(env, t.channelId, t.key),
    toolSwitches(env, t),
  ]);
  if (!source || !internal || !switches.get('post_message').channel?.enabled) {
    return '';
  }
  return '\n\nInternal incident triage: only for a fresh firing, not a release, routine notice or all-clear.'
    + ' Investigate now. Once independent telemetry adds useful evidence, post one brief assessment'
    + ` in this thread with post_message (at most ${TYPICAL[1]} characters), even if the cause is unknown.`
    + ' Name the evidence source, UTC window, scope, symptom and latest observed trend.'
    + ' Leave incident declarations and root cause to engineers. No speculation, identifiers, raw logs'
    + ' or customer details. Follow staff instructions. Immediately before posting, read_thread again;'
    + ' skip if cleared, already covered, or staff are handling it. If unverified or sensitive, do not post.';
}

async function tell(agent, { retry }) {
  const { env, ctx: { storage } } = agent;
  const problem = modelProblem(env);
  if (problem) {
    return { result: 'skip', reason: problem };
  }
  const t = await agent.target();
  if (!t.key || t.kind !== 'channel' || !await agentEnabled(env, t.channelId, t.team)) {
    return { result: 'skip', reason: 'no agent for this thread' };
  }
  const entry = await entryMessages(env, t.key);
  // A root folded into the entry since its target was read (src/rethread.js) is one of its
  // threads now: the tools' next look at the target reads it again, so they find its messages.
  if (entry && entry.threads.some((k) => !(t.threads || []).includes(k)) && agent.forgetTarget) {
    agent.forgetTarget();
  }
  const mark = await storage.get('mark');
  const all = entry ? entry.messages : [];
  const unseen = all.filter((m) => !mark || markOf(m) > mark);
  // Its own posts (post_message) come back as messages; it is not told about them.
  const own = new Set((await storage.get('posted')) || []);
  const fresh = unseen.filter((m) => !own.has(String(m.id)));
  // The version it was told of each message it was told, edited by then (`edits`). An agent
  // told before this was kept takes what its messages say now as what it was told, once.
  const kept = await storage.get('edits');
  const told = kept || (mark ? editsOf(all.filter((m) => markOf(m) <= mark)) : {});
  if (!kept && mark) {
    await storage.put('edits', told);
  }
  const edited = mark ? all.filter((m) => markOf(m) <= mark && editedSince(m, told)
    && !own.has(String(m.id))) : [];
  if (!unseen.length && !edited.length) {
    return { result: 'unchanged' };
  }
  const last = unseen.length ? markOf(unseen[unseen.length - 1]) : mark;
  if (!fresh.length && !edited.length) {
    // The wrap-up counts from the latest message, its own too, and looks for this mark. Armed
    // first: a retry finds nothing unseen once the mark has moved, and would not arm it again.
    await armIdle(agent, last);
    await storage.put('mark', last);
    return { result: 'unchanged', own: unseen.length };
  }
  // In a quiet channel of the quiet experiment's arm (src/quiet.js), the messages wait, unseen,
  // until someone who uses the inbox posts there and wakes the agent. So do the edits.
  if (!await awake(agent, t, mark ? 'messages' : 'assigned')) {
    return {
      result: 'skip',
      reason: 'quiet channel',
      messages: fresh.length,
      ...(edited.length ? { edited: edited.length } : {}),
    };
  }
  // An edit is checked again, as a new message is: a verdict is of one version (`verdictsOf`).
  const verdicts = await agent.verdicts([...fresh, ...edited]);
  // Before the mark moves past them: the queue asks again, a while later. With Clef's reason,
  // so that a rate limit backs off as the queue's rate limits do.
  const failed = [...verdicts.values()].find((v) => v.p === null);
  if (retry && failed) {
    throw new Error(`the injection check failed: ${failed.error}`);
  }
  const [outside, related, playbooks] = await Promise.all([
    mentionedOutside(
      env,
      entry,
      [...fresh, ...edited].filter((m) => !(verdicts.get(m.id) && verdicts.get(m.id).flagged)),
    ).catch((e) => {
      console.log(JSON.stringify({ route: 'agent', members: 'failed', error: e.message }));
      return null;
    }),
    // On first contact, what its thread is linked with across a partner and its customers.
    mark ? '' : relatedNote(env, t).catch((e) => {
      console.log(JSON.stringify({ route: 'agent', related: 'failed', error: e.message }));
      return '';
    }),
    // In the playbooks experiment's arm, the playbooks Clef finds it calls for (never fails).
    playbookPick(agent, t, entry, verdicts),
  ]);
  const input = deliveryText(entry, fresh, verdicts, {
    first: !mark, outside, related, playbooks: playbooks.text, edited,
  });
  await agent.syncTools();
  await agent.syncMcp();
  await agent.syncUploads(entry);
  const task = mark ? '' : await assessment(agent, t, all, verdicts).catch((e) => {
    if (retry) {
      throw e;
    }
    console.log(JSON.stringify({ route: 'agent', assessment: 'failed', error: e.message }));
    return '';
  });
  // The harness takes an operation id once: one told again after a failure (the mark or the
  // edits not kept) is the same one, and one with an edit more is not.
  const versions = edited.map((m) => `${m.id}@${m.editedAt}`).join(',');
  const receipt = await agent.harness.submit(input + task, {
    operationId: [
      ...(fresh.length ? [`messages:${last}`] : []), ...(edited.length ? [`edits:${versions}`] : []),
    ].join(';'),
    whenBusy: await whenBusy(agent),
  });
  await playbooks.keep();
  if (unseen.length) {
    await armIdle(agent, last);
  }
  // One write: the mark and the versions it was told move together.
  await storage.put({ mark: last, edits: { ...told, ...editsOf([...fresh, ...edited]) } });
  const flagged = [...verdicts.values()].filter((v) => v.flagged).length;
  return {
    result: 'delivered',
    messages: fresh.length,
    ...(edited.length ? { edited: edited.length } : {}),
    flagged,
    accepted: receipt.accepted,
  };
}

/**
 * Tells the agent about the messages it has not seen. One at a time: two pokes that overlap
 * would both read the same mark, and tell it the same messages twice. With `retry`, a failed
 * injection check throws, so that the queue tries again before the messages are told withheld.
 */
export function deliver(agent, { retry = false } = {}) {
  const run = (agent.delivering || Promise.resolve()).catch(() => {})
    .then(() => tell(agent, { retry }));
  // eslint-disable-next-line no-param-reassign
  agent.delivering = run;
  return run;
}
