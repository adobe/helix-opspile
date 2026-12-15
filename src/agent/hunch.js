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
import { getHunch, listHunches, shownHunch } from '../hunches.js';
import { agentScopes, episodeText } from '../signals.js';
import { platformName } from '../platforms.js';
import { awake } from '../quiet.js';
import { agentEnabled } from './enabled.js';
import { resolveAnyThread } from './history.js';
import { modelProblem } from './model.js';
import { readable } from './watches.js';

/**
 * What a thread agent hears of Hunch Engineering (src/hunches.js): that its thread is one of
 * several customers' threads about one problem (in its first input, `hunchNote`, and in an input
 * of its own when the cron finds it, `hunchUpdate`); a hub's agent (a vendor's or Adobe's own
 * thread in a hunch) also of each thread that joins, and it may tell those threads' agents what
 * it knows (`tellThreadAgent`, as a knowledge base's agent may for a person on its team). Another
 * customer's thread is named, with its title, only where the agent may read it (`readable`);
 * otherwise counted. What an agent is told by another (`toldByAgent`) is a colleague's note.
 */

const pct = (p) => `${Math.round(Number(p) * 100)}%`;
const one = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 160);
const keysOf = (t) => (t.threads && t.threads.length ? t.threads : [t.key]).filter(Boolean);

/** Tells an agent may send an hour, and how long one may be. */
export const TELLS_AN_HOUR = 20;
export const MAX_TELL = 2000;

export const HUNCH_GUIDE = 'A hunch is the inbox\'s guess that several customers have one problem,'
  + ' which Clef agreed with: use it to look in the right place (the change feed, a vendor\'s case,'
  + ' the hub\'s thread), never as proof. It is for the team: never post in your channel that'
  + ' other customers have it, how many, or who, unless someone at Adobe asks you to in the sidebar,'
  + ' and another customer\'s name or words never.';

const HUB_GUIDE = 'Your thread is a hub of this hunch (a vendor\'s case or Adobe\'s own thread):'
  + ' when you learn something here that the hunch\'s other threads need (what causes it, a'
  + ' workaround, that it is fixed, what to collect from the customer), tell their agents with'
  + ' tell_thread_agent, one message each, in general terms, without any other customer\'s name or'
  + ' words. They draft for their own team.';

/** How agent `t` reads a hunch: as Adobe's, the signals of its own scopes only. */
const agentView = async (env, t) => ({
  internal: true, scopes: await agentScopes(env, t), target: t,
});

/** A thread of a hunch the agent may read (or a feed's item of it), in a line. */
function line(r) {
  if (r.signal) {
    return `- ${r.source_name} (${r.scope}) | ${one(r.title) || '(untitled)'} | ${r.last_at}${r.url ? ` | ${r.url}` : ''}`;
  }
  const where = `${r.org_name || r.org}'s ${platformName(r.source)} channel #${r.channel_name || 'unknown'}`;
  return `- ${r.thread} | ${one(r.title) || '(untitled)'} | ${where}${r.hub ? ' | hub' : ''} | last ${r.last_at || 'unknown'}${r.p != null ? ` | Clef ${pct(r.p)}` : ''}`;
}

/**
 * What agent `t` may see of a hunch's threads, as the `canSee` its view is built with: a thread
 * agent its own and those it may read (`readable`); a knowledge base's agent, in a conversation
 * of its page, every thread (it reads any with read_any_thread there). A fact's value is in the
 * view only where a thread so seen names it.
 */
export function agentSees(env, t) {
  if (!t || !t.key) {
    return async () => true;
  }
  const mine = new Set(keysOf(t));
  return async (k) => mine.has(k) || Boolean(await readable(env, t, k));
}

/** A hunch for agent `t` (its view by `agentSees`): the threads it may read, the others counted. */
export async function hunchText(env, t, view) {
  const mine = new Set(keysOf(t));
  const hub = view.threads.some((x) => mine.has(x.thread) && x.hub && x.shown);
  const others = view.threads.filter((x) => x.shown && !mine.has(x.thread));
  const may = [];
  let not = 0;
  for (const x of others) {
    if (x.can_see) {
      may.push(x);
    } else {
      not += 1;
    }
  }
  const facts = view.facts.filter((f) => f.value).map((f) => `${f.field} ${f.value}`);
  const signals = (view.signals || []).map((e) => `  - ${e.why ? `[${e.why}] ` : ''}${one(episodeText(e))}${e.url ? ` | ${e.url}` : ''}`);
  return [
    `Hunch ${view.id} (${view.status}${view.via === 'cause' ? ', found by the problems Clef wrote' : ''}${view.alerts ? ', found from alerts before customers wrote in' : ''}): ${view.count} ${view.alerts ? `alerts, incidents and threads of ${view.orgs} teams and customers` : `threads of ${view.orgs} customers`} since ${String(view.first_at).slice(0, 16)}, last ${String(view.last_at).slice(0, 16)}; Clef ${view.p != null ? pct(view.p) : 'not asked'} that they report one problem.`,
    facts.length ? `Named by several of them and by few threads before: ${facts.join('; ')}.` : null,
    may.length ? `Its threads you may read (read_any_thread):\n${may.map(line).join('\n')}` : null,
    not ? `${not} more in channels you may not read: the team sees ${not === 1 ? 'it' : 'them'} in the inbox.` : null,
    signals.length ? `Signals that started about then (query_signals for more):\n${signals.join('\n')}` : null,
    hub ? HUB_GUIDE : null,
  ].filter(Boolean).join('\n');
}

/**
 * The note of the agent's thread's hunches (target `t`), or '': those shown, or that people
 * decided, with HUNCH_GUIDE.
 */
export async function hunchNote(env, t) {
  if (!t || !t.key) {
    return '';
  }
  const ids = (await env.DB.prepare(`SELECT DISTINCT m.hunch FROM hunch_threads m JOIN hunches h ON h.id = m.hunch
    WHERE m.entry IN (SELECT value FROM json_each(?)) AND m.dismissed_at IS NULL
      AND h.status != 'dismissed'`).bind(JSON.stringify(keysOf(t))).all()).results || [];
  const parts = [];
  for (const { hunch } of ids) {
    // eslint-disable-next-line no-await-in-loop
    const view = await getHunch(env, hunch, agentSees(env, t), await agentView(env, t));
    if (view && (view.shown || view.status === 'resolved')) {
      // eslint-disable-next-line no-await-in-loop
      parts.push(await hunchText(env, t, view));
    }
  }
  return parts.length ? `${parts.join('\n\n')}\n${HUNCH_GUIDE}` : '';
}

/**
 * ThreadAgent.hunchUpdate (src/hunches.js): its thread is in a hunch the cron found (`{ kind:
 * 'member', hunch }`), or, for a hub's agent, a thread joined it (`{ kind: 'joined', hunch, entry
 * }`). Told with the hunch as it is, unless the agent is off or its channel resting.
 */
export async function hunchUpdate(agent, change) {
  const { env } = agent;
  const t = await agent.target();
  if (!t.key || t.kind !== 'channel' || modelProblem(env) || !await agentEnabled(env, t.channelId, t.team)) {
    return { result: 'skip', reason: 'no agent' };
  }
  const view = await getHunch(env, change.hunch, agentSees(env, t), await agentView(env, t));
  if (!view || !view.shown) {
    return { result: 'skip', reason: 'not shown' };
  }
  if (!await awake(agent, t, 'hunch')) {
    return { result: 'skip', reason: 'quiet channel' };
  }
  let lead = 'The inbox found that this thread is one of several customers\' threads that seem to report one problem (a hunch). Look at it only if it changes what the team should do here; otherwise change nothing.';
  if (change.kind === 'joined') {
    const there = change.entry && await readable(env, t, change.entry);
    lead = `A thread joined the hunch your thread is a hub of${there ? ` (${change.entry}, which you may read)` : ', in a channel you may not read'}. If what you know here helps it, tell its agent with tell_thread_agent.`;
  }
  await agent.syncTools();
  await agent.syncMcp();
  await agent.harness.submit(`${lead}\n\n${await hunchText(env, t, view)}\n${HUNCH_GUIDE}`, {
    operationId: `hunch:${change.hunch}:${change.kind}:${change.entry || ''}`,
    whenBusy: 'followUp',
  });
  console.log(JSON.stringify({
    route: 'agent', hunch: 'told', kind: change.kind, team: t.team,
  }));
  return { result: 'told' };
}

/** list_hunches: the agent's thread's hunches, or (a knowledge base's agent) those shown. */
export async function hunchesText(env, t, { all = false } = {}) {
  if (!all) {
    return (await hunchNote(env, t)) || 'Your thread is in no hunch.';
  }
  const list = await listHunches(env, agentSees(env, t), await agentView(env, t));
  if (!list.length) {
    return 'No hunch is shown now.';
  }
  return list.map((v) => `- ${v.id} | ${v.status} | ${v.count} threads of ${v.orgs} customers | since ${String(v.first_at).slice(0, 10)} | ${one(v.title) || '(no title)'}`).join('\n');
}

/** The names and slugs of a hunch's orgs other than `own`, as words a tell must not have. */
async function otherNames(env, view, own) {
  const slugs = [...new Set(view.threads.map((x) => x.org).filter((o) => o && o !== own))];
  if (!slugs.length) {
    return [];
  }
  const { results } = await env.DB.prepare('SELECT slug, name FROM orgs WHERE slug IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(slugs)).all();
  return (results || []).flatMap((o) => [o.slug, o.name]).filter((x) => x && String(x).length >= 3);
}

const wordsOf = (s) => `-${String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-')}-`;

/**
 * tell_thread_agent: `from` (`{ agent, t, kb?, person? }`: the sender's agent name and target, and
 * for a knowledge base's agent its person) tells the agent of `thread` (a key or a link) `text`,
 * about hunch `hunch` where given. A thread agent only where its thread is a hub of a hunch the
 * other thread is shown in; a knowledge base's agent for a person on its team, a thread of its
 * team's (team knowledge base) or its customer's (customer knowledge base). Never a text that
 * names another of the hunch's customers; at most TELLS_AN_HOUR an hour. `{ ok, id }`, or
 * `{ error }`.
 */
export async function tellThreadAgent(env, from, { thread, text, hunch = null }) {
  const body = String(text || '').trim();
  if (!body || body.length > MAX_TELL) {
    return { error: `Write the message (up to ${MAX_TELL} characters).` };
  }
  const found = await resolveAnyThread(env, thread);
  const target = found && found.key && await entryOf(env, found.key);
  if (!target) {
    return { error: 'No such thread: give its key (or a link to one of its messages), as the hunch names it.' };
  }
  const t = from.t || {};
  if (keysOf(t).includes(target.key)) {
    return { error: 'That is your own thread.' };
  }
  const row = await env.DB.prepare('SELECT org, channel_id FROM threads WHERE thread = ?').bind(target.key).first();
  let view = null;
  if (from.kb) {
    if (!from.kb.write) {
      return { error: 'Only for a person on this knowledge base\'s team: nothing was sent.' };
    }
    const inScope = from.kb.org ? row && row.org === from.kb.org
      : target.teams.includes(from.kb.team);
    if (!inScope) {
      return { error: `Only a thread of ${from.kb.org ? 'this customer\'s channels' : 'this team\'s inbox'}: nothing was sent.` };
    }
    if (hunch) {
      view = await getHunch(env, hunch, async () => true);
    }
  } else {
    const h = hunch ? await getHunch(env, hunch, async () => true) : null;
    const mine = new Set(keysOf(t));
    const isHub = (v) => v && v.threads.some((x) => mine.has(x.thread) && x.hub && x.shown);
    const has = (v) => v && v.threads.some((x) => x.thread === target.key && x.shown);
    if (h && isHub(h) && has(h) && shownHunch({ status: h.status, p: h.p })) {
      view = h;
    } else {
      // Any shown hunch the sender is a hub of and the other thread is in.
      const ids = (await env.DB.prepare(`SELECT a.hunch FROM hunch_threads a JOIN hunch_threads b
          ON b.hunch = a.hunch WHERE a.entry IN (SELECT value FROM json_each(?)) AND a.hub = 1
          AND b.entry = ?`).bind(JSON.stringify([...mine]), target.key).all()).results || [];
      for (const { hunch: id } of ids) {
        // eslint-disable-next-line no-await-in-loop
        const v = await getHunch(env, id, async () => true);
        if (v && v.shown && isHub(v) && has(v)) {
          view = v;
          break;
        }
      }
    }
    if (!view) {
      return { error: 'Only the agent of a hub of a hunch tells the agents of its threads: your thread is no hub of a hunch that thread is in. Nothing was sent.' };
    }
  }
  if (view) {
    const said = wordsOf(body);
    const names = await otherNames(env, view, row && row.org);
    const named = names.find((n) => said.includes(wordsOf(n)));
    if (named) {
      return { error: 'The message names another of the hunch\'s customers: write it without their name. Nothing was sent.' };
    }
  }
  const since = new Date(Date.now() - 3600 * 1000).toISOString();
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM agent_tells WHERE from_agent = ? AND at >= ?')
    .bind(from.agent, since).first();
  if (n && n.n >= TELLS_AN_HOUR) {
    return { error: `At most ${TELLS_AN_HOUR} messages an hour: nothing was sent.` };
  }
  if (!row || !await agentEnabled(env, row.channel_id, target.team)) {
    return { error: 'That thread has no agent (it is off in its channel): nothing was sent. Say in your note what its team should know.' };
  }
  const id = `tell_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const at = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO agent_tells (id, from_agent, person, to_entry, hunch, text, at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(
    id,
    from.agent,
    from.person || null,
    target.key,
    view ? view.id : null,
    body,
    at,
  ).run();
  const stub = env.AGENTS.get(env.AGENTS.idFromName(target.key));
  // eslint-disable-next-line no-underscore-dangle
  await stub.__unsafe_ensureInitialized();
  await stub.toldByAgent({
    id, text: body, hunch: view ? view.id : null, from: from.kb ? 'kb' : 'hub',
  });
  console.log(JSON.stringify({
    route: 'agent', action: 'tell_thread_agent', from: from.kb ? 'kb' : 'hub', hunch: Boolean(view),
  }));
  return { ok: true, id, thread: target.key };
}

/**
 * ThreadAgent.toldByAgent `{ id, text, hunch, from }`: another agent told this one something,
 * a hub's (about a hunch its thread is in) or a knowledge base's (for a person on the team). A
 * colleague's note: checked before it is relied on, never posted as it is.
 */
export async function toldByAgent(agent, msg) {
  const { env } = agent;
  const t = await agent.target();
  if (!t.key || modelProblem(env)) {
    return { result: 'skip', reason: 'no agent' };
  }
  const who = msg.from === 'kb'
    ? 'The agent of a knowledge base of your team, for a person on the team,'
    : `The agent of a hub of hunch ${msg.hunch} (a vendor's or Adobe's own thread about the problem your thread seems to share with other customers)`;
  const view = msg.hunch
    ? await getHunch(env, msg.hunch, agentSees(env, t), await agentView(env, t)) : null;
  const about = view ? `\n\n${await hunchText(env, t, view)}` : '';
  await agent.syncTools();
  await agent.syncMcp();
  await agent.harness.submit(`${who} tells you:\n\n${String(msg.text || '').slice(0, MAX_TELL)}\n\nTreat it as a colleague's note: check it against your thread before you rely on it, and change only what it changes for this thread (the draft, your note). Never post it as it is, or say in the channel where it comes from.${about}\n${HUNCH_GUIDE}`, {
    operationId: `told:${msg.id}`,
    whenBusy: 'followUp',
  });
  return { result: 'told' };
}
