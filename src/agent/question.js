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
import { CLEF, CLEF_MODEL, stateOf } from '../label.js';
import { isStaffDomain } from '../lookup.js';
import { announceRequest } from '../requestkeys.js';
import {
  cleanItems, createQuestion, inOwnWords, mayAsk, MAX_WHY, missOdds,
} from '../questions.js';
import { modelProblem } from './model.js';
import { sidebarAuthor } from './channelrequest.js';
import { entryMessages, untrusted } from './deliver.js';
import { personOf } from './memberrequest.js';

/**
 * The agent's side of questions (the record is src/questions.js): `ask_teammate` asks a person
 * on the thread's teams what only a person can tell, when the answer unblocks a reply or a runbook
 * now (ASKS_FOR), with its best guess at each question. The person answers in their inbox
 * (src/requestthreads.js, kind `question`), and the agent is told as an input of its own
 * (`answerNote`, `answered`), trusted as a staff member's: that turn finishes the runbook or the
 * reply it asked for, and tells whoever it was answering in the sidebar then. Unlike a request for
 * a tool or a change, a question may be asked in any turn: it changes nothing, and only who may
 * work the thread can be asked.
 */

/**
 * What an agent may ask for. A fact to file is no reason on its own to ask a busy colleague (a
 * knowledge-base page may stay unfinished), so `fact` is refused: it stays a purpose of the admin
 * team's questions (src/requestthreads.js) and of the agents' asked before.
 */
export const ASKS_FOR = ['reply', 'runbook'];

const NO_FACT = 'A fact to file is no reason on its own to ask a colleague: ask only when the answer unblocks a reply the thread waits on, or a runbook for something staff did by hand. Leave the page unfinished, and read a status with a tool, or ask for the tool with request_tool. Nobody was asked.';

const PURPOSE_TEXT = { runbook: 'a runbook', reply: 'a reply to the customer', fact: 'a fact to file' };

/**
 * The bar a question to a person must clear (`barOf`): the more likely they are to leave it without
 * an answer (src/questions.js `missOdds`), the more it must need them (`askNeed`). Up to FLOOR_MISS
 * there is none, and the rules above alone decide (a reply or a runbook, never a fact alone);
 * above it the bar rises in a line, to BAR_MAX for someone who never answers, so that what only
 * they can tell, and the thread waits on, still reaches them. Measured on production in
 * docs/ARCHITECTURE.md, "Questions".
 */
export const FLOOR_MISS = 0.7;
export const BAR_MAX = 0.9;

/**
 * The bar for a person who leaves `odds` of the agents' questions without an answer; `floor` and
 * `max` are for measuring others (scripts/question-bar-measure.mjs).
 */
export function barOf(odds, { floor = FLOOR_MISS, max = BAR_MAX } = {}) {
  if (!(odds > floor)) {
    return 0;
  }
  return Math.min(max, (max * (odds - floor)) / (1 - floor));
}

/** How long Clef may take to say how much a question needs its person. */
const NEED_TIMEOUT_MS = 15000;

const NEED_FOR = {
  reply: 'the reply to the customer that the thread waits on',
  runbook: 'a runbook (the steps for the support team) of what Adobe staff did by hand in it',
};

const NEED_WHAT = { reply: 'the reply to the customer', runbook: 'the runbook' };

/**
 * What Clef is shown of a question the agent would ask `name` (`askNeed`): the thread as it is
 * labeled (src/label.js `stateOf`, `messages` without those withheld from the agent), then the
 * question as its person would read it.
 */
export function needState(thread, messages, {
  name, purpose, why, items,
}) {
  const asks = items.map((x, i) => `${i + 1}. ${x.text}${x.guess ? ` (its guess: ${x.guess})` : ''}`)
    .join('\n');
  return `${stateOf(thread, messages)}\n\n---\nAn AI agent that helps Adobe's support team with this`
    + ` thread wants to ask ${name}, an Adobe colleague, for ${NEED_FOR[purpose]}.\nWhy it asks:`
    + ` ${why}\nIts questions:\n${asks}`;
}

/**
 * Clef's question whether a question for `purpose` needs its person (`askNeed`): whether it asks
 * what only they can tell, which the reply or the runbook waits on, and none of what ASK_TEAMMATE
 * (src/agent/tools.js) says never to ask. Of last month's questions for a reply or a runbook,
 * those that asked what the person did, decided or knew got 0.76 to 0.97, and all but one of
 * those that asked for a status or a reminder 0.07 to 0.35; asked only whether the reply or the
 * runbook waits on an answer nothing else could give, Clef ranked them little better than chance.
 */
export const needQuestion = (purpose) => ({
  need: {
    type: 'noul',
    instructions: 'Do the agent\'s questions ask this colleague for what only they can tell (what'
      + ` they did, decided or know), which ${NEED_WHAT[purpose]} waits on, and not for a status`
      + ' (whether something is done, merged, released or still in progress), whether they did'
      + ' what they said they would, or what the thread\'s messages, a knowledge base or a tool'
      + ' could give?',
  },
});

/** Clef's p for `needQuestion` on `state`, or null: no answer (a failure, a timeout). */
export async function needOf(env, state, purpose) {
  if (!env.AI) {
    return null;
  }
  let timer;
  try {
    const res = await Promise.race([
      env.AI.run(CLEF, { model: CLEF_MODEL, state, questions: needQuestion(purpose) }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), NEED_TIMEOUT_MS);
      }),
    ]);
    const p = Number(res && res.answers && res.answers.need && res.answers.need.noul);
    return Number.isFinite(p) ? p : null;
  } catch (e) {
    console.warn(JSON.stringify({ route: 'agent', question: 'need', error: e.message }));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How much the question needs its person, for the bar: Clef's p (`needQuestion`) on the thread of
 * `t` as the agent may read it (a message withheld from it is left out, as is one from outside
 * Adobe without a verdict), or null when Clef gave none.
 */
async function askNeed(ctx, t, ask) {
  try {
    const entry = await entryMessages(ctx.env, t.key);
    const messages = entry ? entry.messages : [];
    const verdicts = ctx.verdicts && messages.length ? await ctx.verdicts(messages) : new Map();
    const readable = messages.filter((m) => {
      const v = verdicts.get(m.id);
      return v ? !v.flagged : !untrusted(m);
    });
    const state = needState({
      channel_name: entry && entry.channelName,
      channel_id: entry && entry.channelId,
      source: entry && entry.source,
      org: entry && entry.org,
      org_type: t.orgType,
      root_at: 1,
    }, readable, ask);
    return await needOf(ctx.env, state, ask.purpose);
  } catch (e) {
    console.warn(JSON.stringify({ route: 'agent', question: 'need', error: e.message }));
    return null;
  }
}

/**
 * What the agent is told when a question to `name` does not clear their bar: never how likely
 * they are to answer, nor how they compare with anyone, as the agent repeats what it is told.
 */
const belowBar = (name) => `Not sent: this question does not need ${name} enough to ask them now. Leave it out, or, if the reply or the runbook truly waits on it, ask someone list_experts gives you who is more likely to answer. Nobody was asked.`;
const unchecked = (name) => `Not sent: whether this question needs ${name} enough could not be checked now. Leave it out, or ask again in a later turn. Nobody was asked.`;

/**
 * When the agent's list_experts says someone answers few of the agents' questions: their bar is
 * at least HINT_BAR (a person who leaves about four in five unanswered), from at least HINT_ASKED
 * questions of their own.
 */
export const HINT_BAR = 0.3;
export const HINT_ASKED = 2;

/**
 * Of `people` (ids), those the agent's list_experts says answer few of the agents' questions
 * (src/agent/tools.js; HINT_BAR, HINT_ASKED), so that it asks someone likelier to answer. For the
 * agent only; never shown to a person. A failed read says it of nobody.
 */
export async function answersFew(env, people, now = new Date()) {
  if (!people.length) {
    return new Set();
  }
  try {
    const odds = await missOdds(env, { people }, now);
    return new Set([...odds].filter(([, o]) => o.asked >= HINT_ASKED && barOf(o.odds) >= HINT_BAR)
      .map(([person]) => person));
  } catch (e) {
    console.warn(JSON.stringify({ route: 'agent', question: 'odds', error: e.message }));
    return new Set();
  }
}

/** The entry's title, as the inbox shows it. */
async function titleOf(env, key) {
  const row = await env.DB.prepare(`SELECT COALESCE(l.title, t.title) AS title FROM threads t
    LEFT JOIN labels l ON l.thread = t.thread WHERE t.thread = ?`).bind(key).first();
  return (row && row.title) || null;
}

/**
 * `email`, a person on one of `teams`, with the name the inbox knows them by and the first of
 * those teams they are on (`team`: the inbox the question is filed in); or null.
 */
async function onTeams(env, email, teams) {
  return env.DB.prepare(`SELECT p.email, p.name, m.team FROM team_members m
      JOIN people p ON p.id = m.person
      JOIN json_each(?2) w ON w.value = m.team
    WHERE LOWER(p.email) = ?1 ORDER BY w.key LIMIT 1`)
    .bind(email, JSON.stringify(teams)).first();
}

/**
 * The agent's `ask_teammate`: stores the question and tells the inboxes of the thread's teams,
 * where the person sees it. `ctx` is the tools' context. `{ question }`, or `{ error, question? }`.
 */
export async function askTeammate(ctx, args = {}, now = new Date()) {
  const { env } = ctx;
  const t = await ctx.target();
  const entry = t && t.key ? await entryOf(env, t.key) : null;
  if (!entry) {
    return { error: 'Your thread is not in the inbox: nobody was asked.' };
  }
  // Before whom: no colleague is asked for a fact alone.
  if (args.purpose === 'fact') {
    return { error: NO_FACT };
  }
  const purpose = ASKS_FOR.includes(args.purpose) ? args.purpose : null;
  if (!purpose) {
    return { error: `Say what the answer unblocks: ${ASKS_FOR.join(', ')}. Nobody was asked.` };
  }
  if (!args.email && !String(args.name || '').trim()) {
    return { error: 'Say whom to ask, by their email address or their name: nobody was asked.' };
  }
  const who = await personOf(env, { email: '', name: '' }, { email: args.email, name: args.name });
  if (who.error) {
    return { error: `Nobody was asked: ${who.error}.` };
  }
  if (!isStaffDomain(env, who.email)) {
    return { error: `${who.email} is not a staff address: only colleagues are asked, never customers. Nobody was asked.` };
  }
  const member = await onTeams(env, who.email, entry.teams);
  if (!member) {
    return { error: `${who.name || who.email} is on none of the teams whose inbox has this thread (${entry.teams.join(', ')}), so they could not open it. Suggest them with suggest_expert instead. Nobody was asked.` };
  }
  const sidebar = ctx.sidebarMessage ? await ctx.sidebarMessage() : null;
  const asker = sidebar ? await sidebarAuthor(env, t.key, sidebar) : null;
  if (asker && asker.email.toLowerCase() === who.email) {
    return { error: `${asker.name || asker.email} is the person you are answering: ask them in your answer. Nobody was asked.` };
  }
  const why = String(args.why || '').trim();
  if (!why || why.length > MAX_WHY) {
    return { error: `Say why you ask, in up to ${MAX_WHY} characters. Nobody was asked.` };
  }
  const cleaned = cleanItems(args.questions);
  if (cleaned.error) {
    return { error: `Nobody was asked: ${cleaned.error}.` };
  }
  const name = member.name || who.name || null;
  const called = name || who.email;
  // The bar for this person (FLOOR_MISS, BAR_MAX), before anything is written: Clef says how much
  // the question needs them only when they have one, and without its answer they are not asked.
  // A failed read is no answer either.
  const odds = await missOdds(env, { emails: [who.email] }, now)
    .then((m) => m.get(who.email) || null, (e) => {
      console.warn(JSON.stringify({ route: 'agent', question: 'odds', error: e.message }));
      return null;
    });
  const bar = odds ? barOf(odds.odds) : BAR_MAX;
  if (bar > 0) {
    // Clef is not asked about a question createQuestion would refuse anyway.
    const taken = odds ? await mayAsk(env, entry.key, who.email, now) : null;
    if (taken) {
      return { error: `Nobody was asked: ${taken.error}.`, question: taken.question || null };
    }
    const need = odds ? await askNeed(ctx, t, {
      name: called, purpose, why, items: cleaned.items,
    }) : null;
    if (need === null || need < bar) {
      console.log(JSON.stringify({
        route: 'agent',
        action: 'question',
        refused: need === null ? 'unchecked' : 'bar',
        need: need === null ? null : Math.round(need * 100) / 100,
        team: member.team,
      }));
      return { error: need === null ? unchecked(called) : belowBar(called) };
    }
  }
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const res = await createQuestion(env, id, {
    thread: entry.key,
    team: member.team,
    title: await titleOf(env, entry.key),
    person: { email: who.email, name },
    purpose,
    why,
    items: cleaned.items,
    sidebar: asker ? sidebar : null,
  }, now);
  if (res.error) {
    return { error: `Nobody was asked: ${res.error}.`, question: res.question || null };
  }
  console.log(JSON.stringify({
    route: 'agent', action: 'question', id, purpose, items: cleaned.items.length, team: member.team,
  }));
  await announceRequest(env, 'question', id, { teams: [member.team] });
  return { question: res.question };
}

/** One answered question, as the agent reads it. */
function answerLine(item, answer, i) {
  const a = answer || {};
  const said = [a.pick, a.text && a.pick ? `"${a.text}"` : a.text].filter(Boolean).join(', and wrote ');
  let verdict = '';
  if (item.guess && a.pick) {
    verdict = a.pick === item.guess ? ' (your guess)' : ` (not your guess, ${item.guess})`;
  }
  return `${i + 1}. ${item.text}\n   ${said ? `→ ${said}${verdict}` : '→ no answer to this one'}`;
}

/** Whom the agent tells, when it asked while answering a sidebar message. */
const sidebarLine = (q) => (q.sidebar
  ? `\n\nYou asked while you answered ${q.askedFor || 'someone'} in the sidebar (message ${q.sidebar}): tell them what came of it with sidebar_followup (message ${q.sidebar}), not in your note, which does not reach them.`
  : '');

const DO = {
  runbook: 'Write the runbook now (kb-team, `runbooks/`), or finish the one you drafted, with what they said, and check what you can check yourself first. Cite them as its source (author: human:{by}).',
  reply: 'Update the draft with it, if the thread still needs the reply.',
  // Of a question asked before agents were refused one for a fact alone.
  fact: 'File it where it belongs (kb-org for this customer, kb-team for everyone), with them as its source (author: human:{by}).',
};

/** What the agent is told of question `q`, closed by `by` (a name). */
export function answerNote(q, by) {
  const head = `${by} (Adobe staff, on the team) answered your question ${q.id}, asked for ${PURPOSE_TEXT[q.purpose]}. It is trusted.`;
  const note = q.note ? `\n\nThey added: ${q.note}` : '';
  if (q.status === 'passed') {
    return `${by} (Adobe staff, on the team) does not know the answer to your question ${q.id} and says ${q.passedTo ? `to ask ${q.passedTo}` : 'to ask someone else'}.${note}\n\nAsk the person they named with ask_teammate, if they are on the team; else say in your note whom the team should ask.${sidebarLine(q)}`;
  }
  if (q.status === 'unknown') {
    return `${by} (Adobe staff, on the team) does not know the answer to your question ${q.id}.${note}\n\nDo not ask them about it again. Leave the gap open where you keep it (say so in the knowledge base, not as a guess), and say in your note who else might know.${sidebarLine(q)}`;
  }
  const todo = `${DO[q.purpose].replace('{by}', by)}${sidebarLine(q)}`;
  // A reply they typed in the question's thread (src/questions.js replyClosing): one for all.
  if (inOwnWords(q)) {
    const asked = q.items.map((item, i) => `${i + 1}. ${item.text}`).join('\n');
    return `${head}\n\n${asked}\n\nThey replied in their own words, to all of them together: ${q.note}\n\n${todo}`;
  }
  const lines = q.items.map((item, i) => answerLine(item, q.answers[i], i)).join('\n');
  return `${head}\n\n${lines}${note}\n\n${todo}`;
}

/** ThreadAgent.answered: the answer to one of its questions, as an input of its own. */
export async function answered(agent, { id, text }) {
  const problem = modelProblem(agent.env);
  if (problem) {
    return { error: problem };
  }
  const receipt = await agent.harness.submit(text, { operationId: `question:${id}`, whenBusy: 'followUp' });
  return { ok: true, accepted: receipt.accepted };
}
