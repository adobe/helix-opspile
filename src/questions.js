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

/**
 * Questions a thread agent asks a person on its thread's teams (migration 0104): what only a
 * person can tell, for a reply or a runbook the team needs now (a fact alone is refused,
 * src/agent/question.js), one to three questions with the agent's best guess at each, so that most
 * can be answered by confirming it.
 * The agent asks with `ask_teammate` (src/agent/question.js); the person sees the question as a
 * thread of their inbox (src/requestthreads.js, kind `question`), as the admin team sees its
 * requests, and answers it, passes it to someone who knows, or says they do not know. The agent is
 * told, as an input of its own. A question nobody answered within `DEADLINE_MS` is expired: read
 * off the clock, and written only when the agent asks the same person again.
 *
 * An admin asks a colleague the same way from a request of the admin team's inbox ("Ask a
 * colleague", src/requestthreads.js): the question's `thread` is then the request's key, `asked_by`
 * the admin (migration 0117), and the answer goes into the request's decision log, not to an agent.
 *
 * The person may also just reply in the question's thread, in their own words: while it waits for
 * them, that closes it as their answer, or as their "I don't know" when Clef says the reply
 * declines (`replyClosing`), their words its note either way.
 *
 * This module keeps the rows.
 */

import { CLEF } from './label.js';
import { NAME } from './personsql.js';

/** What a question may be for: an agent's only a reply or a runbook, an admin's a fact. */
export const PURPOSES = ['runbook', 'reply', 'fact'];
export const MAX_ITEMS = 3;
export const MAX_CHOICES = 4;
export const MAX_TEXT = 300;
export const MAX_GUESS = 200;
export const MAX_CHOICE = 120;
export const MAX_WHY = 500;
/** What the person adds; a reply typed in the question's thread is kept whole (its box's limit). */
export const MAX_NOTE = 4000;
/** How many of a thread's questions may wait at a time, each for another person. */
export const MAX_OPEN = 2;
/** How long a question waits for its answer. */
export const DEADLINE_MS = 3 * 24 * 60 * 60 * 1000;
const LIMIT = 100;

/**
 * How likely a person is to leave an agent's question to them without an answer (`missOdds`), for
 * the bar the agent's next question to them must clear (src/agent/question.js `barOf`): the share
 * of their agent questions that ended without one, each weighing half as much every
 * HALF_LIFE_DAYS since it was asked, and smoothed toward everyone's share with PRIOR questions'
 * worth of it, so that one or two of theirs do not decide it and a new person has everyone's.
 * Everyone's starts from BASE_MISS, with PRIOR questions' worth too, before there are any. A
 * question that still waits does not count; one asked more than six half-lives ago weighs too
 * little to read. Measured on production in docs/ARCHITECTURE.md, "Questions".
 */
export const HALF_LIFE_DAYS = 30;
export const PRIOR = 4;
export const BASE_MISS = 0.75;

/**
 * SQL: how much of a miss an agent's question that no longer waits at `?2` was. Answered, none;
 * passed on, half (it declines the question, but names whom to ask: the agent learns where the
 * answer is, and the person did answer the inbox); "don't know", expired (by `status`, or open
 * past its deadline) and any other ending, a whole one. Decided after `?2` is still waiting then,
 * for a measurement as of an earlier time (scripts/question-bar-measure.mjs).
 */
const MISS = `CASE WHEN decided_at IS NULL OR decided_at > ?2 THEN 1
    WHEN status = 'answered' THEN 0 WHEN status = 'passed' THEN 0.5 ELSE 1 END`;

/** SQL: whose odds are asked for, by `?1`: lowercase addresses, or people's ids. */
const WHO = {
  emails: 'SELECT value AS key, LOWER(value) AS email FROM json_each(?1)',
  people: `SELECT p.id AS key, LOWER(p.email) AS email FROM people p
    WHERE p.id IN (SELECT value FROM json_each(?1)) AND p.email IS NOT NULL`,
};

/**
 * How likely each of `emails` (or of `people`, by id) is to leave an agent's question without an
 * answer at `now`: a map of each to `{ odds, asked }`, `asked` the questions of theirs that
 * counted. One read of the agent questions of the last six half-lives, which the partial index of
 * migration 0149 covers; everyone's share comes with it. `halfLife` and `prior` are for measuring
 * others (scripts/question-bar-measure.mjs).
 */
export async function missOdds(env, { emails = null, people = null }, now = new Date(), {
  halfLife = HALF_LIFE_DAYS, prior = PRIOR,
} = {}) {
  const list = (people || emails || []).filter((x) => x !== null && x !== undefined && x !== '');
  if (!list.length) {
    return new Map();
  }
  const at = now.toISOString();
  const { results } = await env.DB.prepare(`WITH q AS (SELECT email,
        exp(-0.6931471805599453 * (julianday(?2) - julianday(asked_at)) / ?3) AS w, ${MISS} AS miss
      FROM questions WHERE asked_by IS NULL AND asked_at >= ?4 AND asked_at < ?2
        AND (decided_at <= ?2 OR deadline <= ?2)),
    everyone AS (SELECT TOTAL(w) AS w, TOTAL(w * miss) AS miss FROM q),
    who AS (${people ? WHO.people : WHO.emails})
    SELECT who.key, everyone.w AS allW, everyone.miss AS allMiss, TOTAL(q.w) AS ownW,
      TOTAL(q.w * q.miss) AS ownMiss, COUNT(q.email) AS asked
    FROM who CROSS JOIN everyone LEFT JOIN q ON q.email = who.email GROUP BY who.key`)
    .bind(
      JSON.stringify(people ? list : list.map((e) => String(e).toLowerCase())),
      at,
      halfLife,
      new Date(now.getTime() - 6 * halfLife * 24 * 60 * 60 * 1000).toISOString(),
    ).all();
  const out = new Map();
  for (const r of results || []) {
    const everyone = (r.allMiss + prior * BASE_MISS) / (r.allW + prior);
    out.set(r.key, { odds: (r.ownMiss + prior * everyone) / (r.ownW + prior), asked: r.asked });
  }
  return out;
}

const clean = (v, n) => String(v ?? '').trim().slice(0, n);
const parse = (s, fallback) => {
  try {
    return JSON.parse(s || '') ?? fallback;
  } catch {
    return fallback;
  }
};

/** Where question `r` stands at `now`: an open one past its deadline has expired. */
function statusAt(r, now) {
  return r.status === 'open' && Date.parse(r.deadline) <= now.getTime() ? 'expired' : r.status;
}

/** A row as the API answers it. */
function shape(r, now = new Date()) {
  return {
    id: r.id,
    thread: r.thread,
    team: r.team,
    title: r.title || null,
    person: { email: r.email, name: r.name || null },
    purpose: r.purpose,
    why: r.why,
    items: parse(r.items, []),
    sidebar: r.sidebar || null,
    askedFor: r.asked_for_name || null,
    status: statusAt(r, now),
    askedAt: r.asked_at,
    deadline: r.deadline,
    answers: parse(r.answers, []),
    note: r.note || null,
    passedTo: r.passed_to || null,
    decidedAt: r.decided_at || null,
    toldAt: r.told_at || null,
    // An admin's, from a request of the admin team's inbox (its `thread` the request's key).
    askedBy: r.asked_by ? { email: r.asked_by, name: r.asked_by_name || null } : null,
  };
}

// Whom the agent answered when it asked: the sidebar message's author, as their card names them.
const SELECT = `SELECT q.*, (SELECT ${NAME('p.id')} FROM sidebar_messages s
    JOIN people p ON p.id = s.person WHERE s.id = q.sidebar) AS asked_for_name FROM questions q`;

/**
 * The agent's questions as it gives them, cleaned: `{ items }`, or `{ error }`. Each has its
 * `text`, and may have a `guess` and up to MAX_CHOICES `choices` (the guess among them, first).
 */
export function cleanItems(input) {
  const list = Array.isArray(input) ? input : [];
  if (!list.length || list.length > MAX_ITEMS) {
    return { error: `ask one to ${MAX_ITEMS} questions at a time` };
  }
  const items = [];
  for (const x of list) {
    const text = clean(x && x.text, MAX_TEXT);
    if (!text) {
      return { error: 'every question needs its text' };
    }
    const guess = clean(x.guess, MAX_GUESS);
    const choices = [...new Set([guess, ...(Array.isArray(x.choices) ? x.choices : [])]
      .map((c) => clean(c, MAX_CHOICE)).filter(Boolean))];
    if (choices.length > MAX_CHOICES) {
      return { error: `give at most ${MAX_CHOICES} choices for a question, your guess among them` };
    }
    items.push({ text, ...(guess ? { guess } : {}), ...(choices.length ? { choices } : {}) });
  }
  return { items };
}

/** Question `id`, shaped, or null. */
export async function getQuestion(env, id, now = new Date()) {
  const r = await env.DB.prepare(`${SELECT} WHERE q.id = ?`).bind(String(id || '')).first();
  return r ? shape(r, now) : null;
}

/** The questions asked of `email`, latest first: every open one, and the latest decided. */
export async function listQuestions(env, { email, limit = LIMIT }, now = new Date()) {
  const { results } = await env.DB.prepare(`${SELECT} WHERE q.email = ?
    ORDER BY q.status = 'open' DESC, q.asked_at DESC LIMIT ?`)
    .bind(String(email || '').toLowerCase(), limit).all();
  return (results || []).map((r) => shape(r, now));
}

/** The questions asked from thread `thread`, latest first. */
export async function questionsOf(env, thread, now = new Date()) {
  const { results } = await env.DB.prepare(`${SELECT} WHERE q.thread = ? ORDER BY q.asked_at DESC`)
    .bind(thread).all();
  return (results || []).map((r) => shape(r, now));
}

/**
 * The questions that wait for `email` now, for the number on Inbox (ui/header.js): `{ open,
 * team }`, the team being the one the latest is filed under (where a click on the number goes).
 */
export async function openQuestions(env, email, now = new Date()) {
  if (!email) {
    return { open: 0, team: null };
  }
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n, (SELECT team FROM questions WHERE email = ?1
      AND status = 'open' AND deadline > ?2 ORDER BY asked_at DESC LIMIT 1) AS team
    FROM questions WHERE email = ?1 AND status = 'open' AND deadline > ?2`)
    .bind(String(email).toLowerCase(), now.toISOString()).first();
  return { open: (r && r.n) || 0, team: (r && r.team) || null };
}

/** What createQuestion and `mayAsk` answer when a question waits for the person already. */
const waitsAlready = (row, email, now) => ({
  error: `question ${row.id} waits for ${row.name || email} already`, question: shape(row, now),
});
const FULL = { error: `${MAX_OPEN} of your questions wait for an answer already` };

/**
 * Whether thread `thread`'s agent may ask `email` now, as createQuestion would answer, reading
 * only: null, or `{ error, question? }`. For a check that costs more to run first (the bar,
 * src/agent/question.js); createQuestion checks again as it writes.
 */
export async function mayAsk(env, thread, email, now = new Date()) {
  const at = now.toISOString();
  const mail = String(email).toLowerCase();
  const [waiting, open] = await Promise.all([
    env.DB.prepare(`${SELECT} WHERE q.thread = ? AND q.email = ? AND q.status = 'open'
      AND q.deadline > ?`).bind(thread, mail, at).first(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM questions WHERE thread = ? AND status = 'open'
      AND deadline > ?`).bind(thread, at).first(),
  ]);
  if (waiting) {
    return waitsAlready(waiting, mail, now);
  }
  return open && open.n >= MAX_OPEN ? { ...FULL } : null;
}

/**
 * Stores a question of thread `thread`'s agent for `person` (`{ email, name }`): `{ question }`,
 * or `{ error, question? }` (the one waiting for them already). An open one of theirs that expired
 * is closed as expired first, so the new one takes its place.
 */
export async function createQuestion(env, id, {
  thread, team, title, person, purpose, why, items, sidebar = null, askedBy = null,
}, now = new Date()) {
  const email = String(person.email).toLowerCase();
  const at = now.toISOString();
  await env.DB.prepare(`UPDATE questions SET status = 'expired' WHERE thread = ? AND email = ?
    AND status = 'open' AND deadline <= ?`).bind(thread, email, at).run();
  const waiting = await env.DB.prepare(`${SELECT} WHERE q.thread = ? AND q.email = ?
    AND q.status = 'open'`).bind(thread, email).first();
  if (waiting) {
    return waitsAlready(waiting, email, now);
  }
  const open = await env.DB.prepare(`SELECT COUNT(*) AS n FROM questions WHERE thread = ?
    AND status = 'open' AND deadline > ?`).bind(thread, at).first();
  if (open && open.n >= MAX_OPEN) {
    return { ...FULL };
  }
  await env.DB.prepare(`INSERT INTO questions (id, thread, team, title, email, name, purpose, why,
      items, sidebar, asked_at, deadline, asked_by, asked_by_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      id,
      thread,
      team,
      title || null,
      email,
      person.name || null,
      purpose,
      why,
      JSON.stringify(items),
      sidebar,
      at,
      new Date(now.getTime() + DEADLINE_MS).toISOString(),
      askedBy ? String(askedBy.email || '').toLowerCase() || null : null,
      askedBy ? askedBy.name || null : null,
    ).run();
  return { question: await getQuestion(env, id, now) };
}

/** How a question closes as the person closed it: `status`, `answers`, `note`, `passedTo`. */
export function closing({
  status, answers = [], note = '', passedTo = '',
}) {
  return {
    status, answers, note: clean(note, MAX_NOTE) || null, passedTo: clean(passedTo, 200) || null,
  };
}

/**
 * Whether question `q` was answered in the person's own words, a reply typed in its thread
 * (`replyClosing`), not item by item: answered with a note, and none of its answers picks or says
 * anything, which the Answer form refuses.
 */
export const inOwnWords = (q) => q.status === 'answered' && Boolean(q.note)
  && !(q.answers || []).some((a) => a && (a.pick || a.text));

/**
 * Clef's question whether a reply the person typed in question `q`'s thread declines it
 * (`replyClosing`): they do not know, someone else should be asked, or they do not want to be
 * asked, without telling what was asked. One call per typed reply, which is rare.
 */
export const DECLINE_QUESTION = {
  declines: {
    type: 'noul',
    instructions: 'Does the colleague\'s reply decline the questions instead of answering them:'
      + ' they say they do not know, that someone else should be asked, or that they do not want'
      + ' to be asked, without telling what was asked?',
  },
};
/** Clef's p from which a typed reply declines; below it, or without an answer, it answers. */
export const DECLINE_P = 0.5;
/** How long Clef may take: the person waits for their reply to be sent. */
const DECLINE_TIMEOUT_MS = 10000;

/** What Clef is shown of a reply `text` to question `q` (`DECLINE_QUESTION`). */
export function replyState(q, text) {
  const who = q.askedBy ? 'Someone of Adobe\'s admin team' : 'An AI agent that helps Adobe\'s support team';
  const asks = q.items.map((x, i) => `${i + 1}. ${x.text}${x.guess ? ` (its guess: ${x.guess})` : ''}`)
    .join('\n');
  return `${who} asked an Adobe colleague, in their inbox.`
    + `\nWhy it asks: ${q.why}\nIts questions:\n${asks}\n\n---\nTheir reply, in their own words:`
    + `\n${text}`;
}

/** Clef's p that reply `text` declines question `q`, or null: no answer (a failure, a timeout). */
export async function declinesOf(env, q, text) {
  if (!env.AI) {
    return null;
  }
  let timer;
  try {
    const res = await Promise.race([
      env.AI.run(CLEF, { model: 'clef', state: replyState(q, text), questions: DECLINE_QUESTION }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), DECLINE_TIMEOUT_MS);
      }),
    ]);
    const p = Number(res && res.answers && res.answers.declines && res.answers.declines.noul);
    return Number.isFinite(p) ? p : null;
  } catch (e) {
    console.warn(JSON.stringify({ route: 'questions', reply: 'declines', error: e.message }));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How a reply `text` the person typed in question `q`'s thread closes it (`closing`'s input): as
 * "I don't know" (`unknown`) when Clef says it declines, else as their answer in their own words
 * (`inOwnWords`), since they did reply; without Clef's answer too. Their words are its note either
 * way. A decline counts as a miss for the bar as a "don't know" does (`missOdds`).
 */
export async function replyClosing(env, q, text) {
  const p = await declinesOf(env, q, text);
  return {
    status: p !== null && p >= DECLINE_P ? 'unknown' : 'answered', answers: [], note: text, passedTo: '',
  };
}

/**
 * The statement that closes question `id` as `shut` (`closing`) at `at` (ISO), if it still waits;
 * `told` says in it that whoever asked was told, when the telling goes in one batch with it.
 */
export function closeStatement(env, id, shut, at, { told = false } = {}) {
  const c = closing(shut);
  return env.DB.prepare(`UPDATE questions SET status = ?, answers = ?, note = ?,
      passed_to = ?, decided_at = ?, told_at = ? WHERE id = ? AND status = 'open' AND deadline > ?`)
    .bind(c.status, JSON.stringify(c.answers), c.note, c.passedTo, at, told ? at : null, id, at);
}

/**
 * Closes question `id` as `status` (answered, passed or unknown), if it still waits: `answers`,
 * `note` and `passedTo` as the person gave them. Whether it closed it: of two answers, one wins.
 */
export async function closeQuestion(env, id, shut, now = new Date()) {
  const res = await closeStatement(env, id, shut, now.toISOString()).run();
  return Boolean(res && res.meta && res.meta.changes);
}

/** The agent was told how question `id` ended. */
export async function markTold(env, id, now = new Date()) {
  await env.DB.prepare('UPDATE questions SET told_at = ? WHERE id = ? AND told_at IS NULL')
    .bind(now.toISOString(), id).run();
}
