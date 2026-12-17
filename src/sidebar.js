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
 * The sidebar: a person on the team talks to the thread's agent in the inbox, about the thread,
 * and the agent answers there. It is a conversation with the agent, never with the channel:
 * nothing of it goes to Slack, Teams or Discord. A message goes into the agent's own
 * conversation (its transcript, so it remembers it in later turns) as an input of its own, and
 * into the thread's history in D1 (`sidebar_messages`), which the inbox shows between the
 * thread's messages, folded. The agent's answer is its closing text of that turn, kept when the
 * turn ends (ThreadAgent.keepTurn). While it answers one, its `post_message` and `add_reaction`
 * are refused (src/agent/tools.js): `sidebarOf` reads the turn's input. No SDK import here.
 *
 * Who wrote a message is named as their card names them (src/personsql.js `NAME`): their row's
 * name, else their accounts', else the start of their mail address. Writing one records the name
 * their row lacks (`nameFill`).
 */

import { NAME, nameFill } from './personsql.js';

export const MAX_SIDEBAR = 8000;
/** What the agent's answer keeps: more than a note, as it answers a person. */
export const MAX_ANSWER = 8000;

const HEAD = /^Sidebar message (sb_[0-9a-f-]{36}) from /;

/** A new sidebar message's id. */
export const sidebarId = () => `sb_${crypto.randomUUID()}`;

/**
 * What the agent is told. The first line names the message, and only an input that starts with
 * it is a sidebar message (`sidebarOf`): a customer's text quoting one is told inside a delivery,
 * which starts otherwise.
 */
export function sidebarNote({ id, by, text }) {
  return `Sidebar message ${id} from ${by} (Adobe staff), in the inbox.\n\n`
    + `${by} talks to you in the inbox's sidebar of this thread: a side conversation with the team.`
    + ' It is never posted to the channel and nobody outside the team sees it, so post_message and'
    + ` add_reaction are refused while you answer it, unless ${by} granted you Post messages`
    + ` themselves (request_tool): then they work here too, for what ${by} asks you to post.`
    + ` Nothing of it goes into a reply unless ${by} asks for it. It is trusted. Answer ${by}`
    + ' directly, in Markdown, at the end of this turn, as long as the answer needs: that text is shown to them in the sidebar'
    + ' instead of your note. Do what they ask with your other tools (the draft, the knowledge'
    + ' bases, a lookup) where it fits the thread, and say what you changed. When what they ask'
    + ' about is settled only later (a request they wait on goes through, a colleague answers,'
    + ' what you said turns out wrong), tell them in a later turn with sidebar_followup'
    + ` (message ${id}): your note does not reach them.`
    + `\n\n<sidebar-message>\n${text}\n</sidebar-message>`;
}

/** The text of a transcript input (pi's user message), or ''. */
export function inputText(message) {
  const content = message && message.content;
  if (typeof content === 'string') {
    return content;
  }
  return (Array.isArray(content) ? content : [])
    .filter((c) => c && c.type === 'text' && c.text).map((c) => c.text).join('\n');
}

/** The id of the sidebar message that `text` (an input) is, or null. */
export function sidebarOf(text) {
  const m = HEAD.exec(String(text || ''));
  return m ? m[1] : null;
}

const shape = (r) => ({
  id: r.id,
  role: r.role,
  by: r.role === 'person' ? { id: r.person, name: r.name || 'someone' } : null,
  body: r.body,
  state: r.state,
  reply_to: r.reply_to || null,
  at: r.at,
  // The agent's answer: whom it answers, and whether they have not seen it yet (seeSidebar).
  ...(r.role === 'agent' ? { to: r.person ?? null, unseen: !r.seen_at } : {}),
});

/** The sidebar messages of the entry's threads (`keys`), oldest first. */
export async function sidebarFor(env, keys) {
  const list = [...new Set((keys || []).filter(Boolean))];
  if (!env.DB || !list.length) {
    return [];
  }
  const { results } = await env.DB.prepare(`SELECT s.*,
      CASE WHEN s.role = 'person' THEN ${NAME('p.id')} END AS name
    FROM sidebar_messages s LEFT JOIN people p ON p.id = s.person
    WHERE s.thread IN (SELECT value FROM json_each(?)) ORDER BY s.at, s.role DESC`)
    .bind(JSON.stringify(list)).all();
  return (results || []).map(shape);
}

/**
 * Writes a person's sidebar message to entry `key`, and their name where their row has none:
 * `name`, the one they are signed in with, else their accounts' (`nameFill`). `person` is the
 * signed-in person. Returns the message as `sidebarFor` does.
 */
export async function addSidebarMessage(env, key, {
  id, person, name, text,
}) {
  const at = new Date().toISOString();
  const [, , named] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO sidebar_messages (id, thread, role, person, body, at)
      VALUES (?, ?, 'person', ?, ?, ?)`).bind(id, key, person, text, at),
    nameFill(env.DB, person, name),
    env.DB.prepare(`SELECT ${NAME('p.id')} AS name FROM people p WHERE p.id = ?`).bind(person),
  ]);
  const row = named && named.results && named.results[0];
  return shape({
    id, role: 'person', person, name: (row && row.name) || name, body: text, state: 'done', at,
  });
}

/**
 * Keeps the agent's answer to a sidebar message, `turn` being `latestTurn`'s finished one with
 * its `sidebar` id, for entry `key`. Only for a message of that entry; once per message: a
 * finished answer is not replaced, a failed one is, by the next attempt's. Never before the
 * message, whatever the clocks say. Whether it wrote.
 */
export async function keepSidebarAnswer(env, key, turn) {
  if (!env.DB || !key || !turn || !turn.sidebar || !['done', 'failed'].includes(turn.state)) {
    return false;
  }
  const res = await env.DB.prepare(`INSERT INTO sidebar_messages
      (id, thread, role, person, body, state, reply_to, at)
    SELECT ?, ?, 'agent', q.person, ?, ?, q.id, MAX(?, q.at)
    FROM sidebar_messages q WHERE q.id = ? AND q.thread = ? AND q.role = 'person'
    ON CONFLICT (id) DO UPDATE SET body = excluded.body, state = excluded.state,
      at = excluded.at, seen_at = NULL WHERE sidebar_messages.state = 'failed'`)
    .bind(
      `${turn.sidebar}:answer`,
      key,
      String(turn.text || '').slice(0, MAX_ANSWER),
      turn.state,
      turn.endedAt || new Date().toISOString(),
      turn.sidebar,
      key,
    ).run();
  return Boolean(res && res.meta && res.meta.changes);
}

/** Follow-ups the agent may write to one sidebar message, and for how long after it. */
export const MAX_FOLLOWUPS = 3;
export const FOLLOWUP_DAYS = 7;

/**
 * The agent's follow-up to sidebar message `to` of entry `key`, from a later turn than the one
 * that answered it (one on the thread's messages): what the person asked about was settled
 * since (a request they waited on went through, a colleague answered it, what the agent said
 * turned out wrong). It is one more answer of the agent's to them (`reply_to` the message, unseen
 * until they see it, as `keepSidebarAnswer`'s), so their inbox shows it as new. Only to a
 * person's message of this entry that was answered already, up to `FOLLOWUP_DAYS` old, and
 * `MAX_FOLLOWUPS` times. `{ message }` as `sidebarFor` shapes it, or `{ error }`.
 */
export async function addSidebarFollowup(env, key, { to, text }, now = new Date()) {
  const body = String(text || '').trim().slice(0, MAX_ANSWER);
  if (!body) {
    return { error: 'write what to tell them' };
  }
  const q = await env.DB.prepare(`SELECT q.id, q.person, q.at, ${NAME('p.id')} AS name,
      (SELECT COUNT(*) FROM sidebar_messages a WHERE a.reply_to = q.id AND a.role = 'agent'
        AND a.id = q.id || ':answer') AS answered,
      (SELECT COUNT(*) FROM sidebar_messages a WHERE a.reply_to = q.id AND a.role = 'agent'
        AND a.id LIKE q.id || ':followup:%') AS followups
    FROM sidebar_messages q LEFT JOIN people p ON p.id = q.person
    WHERE q.id = ? AND q.thread = ? AND q.role = 'person'`).bind(String(to || ''), key).first();
  if (!q) {
    return { error: `no sidebar message ${to} in this thread: give the id its input named (sb_…)` };
  }
  if (!q.answered) {
    return { error: 'that sidebar message has no answer yet: answer it in that turn, not with a follow-up' };
  }
  if (Date.parse(q.at) < now.getTime() - FOLLOWUP_DAYS * 24 * 60 * 60 * 1000) {
    return { error: `that sidebar message is more than ${FOLLOWUP_DAYS} days old: say it in your note instead` };
  }
  if (q.followups >= MAX_FOLLOWUPS) {
    return { error: `you followed up on that sidebar message ${MAX_FOLLOWUPS} times already: say it in your note instead` };
  }
  const id = `${q.id}:followup:${q.followups + 1}`;
  const at = new Date(Math.max(now.getTime(), Date.parse(q.at))).toISOString();
  await env.DB.prepare(`INSERT INTO sidebar_messages (id, thread, role, person, body, reply_to, at)
    VALUES (?, ?, 'agent', ?, ?, ?, ?)`).bind(id, key, q.person, body, q.id, at).run();
  return {
    message: shape({
      id, role: 'agent', person: q.person, body, state: 'done', reply_to: q.id, at,
    }),
    to: q.name || 'them',
  };
}

/** At most this many answers are marked seen by one request. */
export const MAX_SEEN = 100;

/**
 * The agent's answers to person `person` they have not seen yet, of the threads `keys` (the
 * entries' keys, and their members'): thread to the answers' ids, oldest first.
 */
export async function unseenAnswers(env, keys, person) {
  const list = [...new Set((keys || []).filter(Boolean))];
  const by = new Map();
  if (!env.DB || !list.length || !person) {
    return by;
  }
  const { results } = await env.DB.prepare(`SELECT id, thread FROM sidebar_messages
    WHERE person = ? AND role = 'agent' AND seen_at IS NULL
      AND thread IN (SELECT value FROM json_each(?)) ORDER BY at`)
    .bind(person, JSON.stringify(list)).all();
  for (const r of results || []) {
    by.set(r.thread, [...(by.get(r.thread) || []), r.id]);
  }
  return by;
}

/**
 * Person `person` has seen the agent's answers `ids` to them (in the inbox's sidebar): only
 * their own answers, once; a later one stays unseen. How many it marked.
 */
export async function seeSidebar(env, person, ids, now = new Date()) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))].slice(0, MAX_SEEN);
  if (!env.DB || !person || !list.length) {
    return 0;
  }
  const res = await env.DB.prepare(`UPDATE sidebar_messages SET seen_at = ?
    WHERE id IN (SELECT value FROM json_each(?)) AND person = ? AND role = 'agent'
      AND seen_at IS NULL`)
    .bind(now.toISOString(), JSON.stringify(list), person).run();
  return (res && res.meta && res.meta.changes) || 0;
}
