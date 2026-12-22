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

import {
  AGENT_EMAIL, ENTRY_ROW, entryFields, entryOf,
} from '../drafts.js';
import { chatRequests, requestOf } from '../bashrequests.js';
import { json } from '../http.js';
import { isAdmin, managesTeam } from '../roles.js';
import { ensureKnowledgeBase, repoName } from '../kb.js';
import { notifyRoom } from '../notify.js';
import {
  addSidebarMessage, MAX_SIDEBAR, seeSidebar, sidebarId,
} from '../sidebar.js';
import {
  decidersText, denyToolRequest, grantToolRequest, isPersonApprovers, mayApprove, revokeToolRequest,
  toolRequestOf,
} from '../toolrequests.js';
import { announceRequest } from '../requestkeys.js';
import { NAME } from '../personsql.js';
import { approversNow, denyText, grantText } from './toolrequest.js';
import { approverPerson, personalGrantProblem } from './personal.js';
import { releaseText } from './withheld.js';
import {
  addChatMessage, chatAgentName, chatId, chatMessageId, chatMessages, chatsOf, dropChatMessage,
  isChatOf, latestChat, MAX_CHAT, waiting,
} from '../kbchat.js';
import { switchedOn } from './enabled.js';
import { leasePolicy } from './leasepolicy.js';
import {
  browserRequestOf, connectBrowserRequest, denyBrowserRequest, openBrowserRequest,
  revokeBrowserRequest,
} from '../browserrequests.js';
import { browserChanged, deniedText } from './browserrequest.js';
import { liveTurn } from './kept.js';

/**
 * Reaching thread agents from the Worker: the queue pokes them, the inbox API seeds them and
 * asks how they are. No Agents SDK import here, so these paths stay testable in Node.
 */

export const AGENT_DELAY_SECONDS = 15;
const MAX_SEED = 8000;
const KBS = ['team', 'org'];

/** The started agent named `name` (an inbox entry key, or `kb:<team>:<org>`). */
export async function agentStub(env, name) {
  const stub = env.AGENTS.get(env.AGENTS.idFromName(name));
  // What the SDK's getAgentByName does: wait for the agent's startup before calling it.
  // eslint-disable-next-line no-underscore-dangle
  await stub.__unsafe_ensureInitialized();
  return stub;
}

/** Denies browser request `r` of an anchor thread `me` may work, and tells its agent. */
async function denyBrowser(env, me, r, working) {
  const entry = await entryOf(env, r.thread);
  if (entry?.key !== r.thread || !await working(entry.teams, entry)) {
    return json({ error: 'Not found.' }, 404);
  }
  if (!await denyBrowserRequest(env, r.id, me.id)) {
    return json({ error: 'This browser request is no longer open.' }, 409);
  }
  const agent = await agentStub(env, r.thread);
  const text = deniedText(r);
  const message = await addSidebarMessage(env, r.thread, {
    id: sidebarId(), person: me.id, name: me.name, text,
  });
  const res = await agent.sidebar({ id: message.id, by: me.name || me.email || 'staff', text })
    .catch((e) => ({ error: e.message }));
  if (res.error) {
    await env.DB.prepare('DELETE FROM sidebar_messages WHERE id = ?').bind(message.id).run();
  }
  await browserChanged(env, r.thread);
  return json({ request: await browserRequestOf(env, r.id), ...(res.error ? {} : { message }) });
}

/**
 * Whether `me` may end browser request `r`'s running lease in the inbox (End now): whose browser
 * it is, or one of the admin team, as themselves.
 */
export const mayEndBrowser = (me, r) => Boolean(me?.id && me.staff && !me.readonly
  && (r?.operator?.id === me.id || (Array.isArray(me.teams) && isAdmin(me))));

/**
 * End now on browser request `id` of `thread`, by `me` (`mayEndBrowser`; anyone else is told
 * there is none): its running lease ends, recorded first, with who ended it and its audit row
 * (`revokeBrowserRequest`), then the thread agent's lease of it (ThreadAgent.stopBrowser), as a
 * revoke in the terminal ends it. Were the agent not told, its next command is refused anyway,
 * as the request is no longer open, and its next recheck ends the lease.
 */
async function revokeBrowser(env, me, thread, id) {
  const r = typeof id === 'string' && id ? await browserRequestOf(env, id) : null;
  if (!r || r.thread !== thread || !mayEndBrowser(me, r)) {
    return json({ error: 'Not found.' }, 404);
  }
  if (!await revokeBrowserRequest(env, r.id, me.id)) {
    return json({
      error: 'This browser session is not running any more.',
      request: await browserRequestOf(env, r.id),
    }, 409);
  }
  if (env.AGENTS) {
    await agentStub(env, thread).then((agent) => agent.stopBrowser(r.id)).catch((e) => {
      console.log(JSON.stringify({ route: 'agent', lease: 'stop', error: e?.message }));
    });
  }
  await browserChanged(env, thread);
  return json({ request: await browserRequestOf(env, r.id) });
}

/** POST /api/agent/lease: an authenticated staff decision for one anchor thread. Read policy
 * before checking who may work that assignment: the DO compares the same generation before
 * installing anything. Never accept staff, holder identity, endpoint or policy from the body.
 */
export async function staffLease(env, me, body, working) {
  if (!me?.staff || me.readonly || !me.id) {
    return json({ error: 'Staff only.' }, 403);
  }
  const {
    thread, action, session, fingerprint, request: asked,
  } = body || {};
  if (!['enroll', 'status', 'link', 'end', 'deny', 'revoke'].includes(action)
    || typeof thread !== 'string' || !thread || thread.length > 1024 || thread.startsWith('kb:')) {
    return json({ error: 'Expected a thread and a browser session action.' }, 400);
  }
  // End now on a running lease: its operator's, or the admin team's (`mayEndBrowser`).
  if (action === 'revoke') {
    return revokeBrowser(env, me, thread, asked);
  }
  // Enrolling and denying are for the thread's open browser request: the agent asks first. One
  // still reading after its object lost the lease is settled first (ThreadAgent.settleBrowser).
  let open = ['enroll', 'deny'].includes(action) ? await openBrowserRequest(env, thread) : null;
  if (open?.status === 'reading' && env.AGENTS) {
    await (await agentStub(env, thread)).settleBrowser().catch(() => {});
    open = await openBrowserRequest(env, thread);
  }
  if (['enroll', 'deny'].includes(action) && (!open || open.id !== asked || open.status !== 'pending')) {
    return json({ error: 'This browser request is no longer open.' }, 409);
  }
  if (action === 'deny') {
    return denyBrowser(env, me, open, working);
  }
  const allowed = async () => {
    const policy = await leasePolicy(env, thread);
    const entry = policy && await entryOf(env, thread);
    return entry?.key === thread && entry.team === policy.team && await working(entry.teams, entry)
      ? policy : null;
  };
  let policy = await allowed();
  if (policy && !policy.assignment && action === 'enroll') {
    // Lazily version this assignment, not this session. No per-thread writes on a deployment
    // without leases. A recreated thread starts untracked and cannot inherit the old version.
    await env.DB.prepare(`UPDATE threads SET lease_assignment = lower(hex(randomblob(16)))
      WHERE thread = ? AND lease_assignment IS NULL`).bind(thread).run();
    policy = await allowed();
  }
  if (!policy || (action === 'enroll' && !policy.assignment)) {
    return json({ error: 'Not found.' }, 404);
  }
  const agent = await agentStub(env, thread);
  const { status, ...result } = await agent.staffLease(me.id, {
    action, session, fingerprint, version: policy.version,
  });
  if (action === 'enroll' && result.session && await connectBrowserRequest(env, open.id, me.id)) {
    await browserChanged(env, thread);
  }
  const res = json(result, status || 200);
  res.headers.set('cache-control', 'no-store');
  return res;
}

/**
 * Queue job `{ agent: thread }`: the thread's agent reads what is new. With `retry`, the queue
 * will deliver this job again, so a failed injection check throws instead of telling the agent
 * that the messages are withheld.
 */
export async function pokeAgent(env, thread, { retry = false } = {}) {
  if (!env.AGENTS) {
    return { result: 'skip', reason: 'no AGENTS binding' };
  }
  const entry = await entryOf(env, thread);
  if (!entry) {
    return { result: 'skip', reason: 'unknown thread' };
  }
  const agent = await agentStub(env, entry.key);
  return { agent: entry.key, ...await agent.deliver({ retry }) };
}

/**
 * Thread `key`'s entry (`entryOf`, without its members' keys), whose knowledge bases its agent
 * has, whether it has one, and what its agent last kept as doing (`live`, its `agent_live` row,
 * or null), in one round trip: the inbox asks for this whenever a thread opens (GET /api/agent),
 * and it took five in a row.
 */
async function threadTarget(env, key) {
  if (!key) {
    return null;
  }
  const row = await env.DB.prepare(`${ENTRY_ROW}, a.team AS a_team, a.org AS a_org,
      a.kind AS a_kind, a.channel_id AS a_channel,
      (SELECT enabled FROM agent_channels WHERE channel_id = a.channel_id) AS channel,
      (SELECT enabled FROM agent_teams WHERE team = a.team) AS on_team,
      l.turn AS live_turn, l.at AS live_at
    FROM t LEFT JOIN threads a ON a.thread = t.k LEFT JOIN agent_live l ON l.thread = t.k`)
    .bind(String(key)).first();
  if (!row) {
    return null;
  }
  const anchor = row.a_kind != null;
  return {
    entry: entryFields(row),
    // Whose knowledge bases its agent has: as ThreadAgent.target reads them.
    team: anchor ? row.a_team : null,
    org: anchor ? row.a_org : null,
    enabled: anchor && row.a_kind === 'channel'
      && switchedOn(env, row.a_channel, { channel: row.channel, team: row.on_team }),
    live: row.live_at ? { turn: row.live_turn, at: row.live_at } : null,
  };
}

/**
 * The answer to someone who sees thread entry `entry` but may not work it, and asked to `what`
 * (a 403, which names the team the thread is filed under): a thread that moved to another team
 * is not "not found" to them, as they still see it.
 */
async function notTheirs(env, entry, what) {
  const row = entry.team
    ? await env.DB.prepare('SELECT name FROM teams WHERE slug = ?').bind(entry.team).first() : null;
  const owner = (row && row.name) || entry.team;
  return json({
    error: owner ? `the thread is filed under ${owner}, and only its team may ${what}`
      : `only the thread's team may ${what}`,
  }, 403);
}

/**
 * POST /api/agent/seed `{ thread, text }` or `{ team, org, text }`: shares knowledge with the
 * thread's agent, or with the knowledge-base agent of a team and customer, which files it in
 * the knowledge bases. Only members of the team; a team's own knowledge base alone (`kb: 'team'`,
 * no customer) also whoever may change it, the admin team and the team's managers.
 *
 * `kb` (`team` or `org`, on either form) chooses the knowledge base, and the agent cannot write
 * the other one (src/agent/seed.js). `{ team, kb: 'team', text }` needs no customer. Only the
 * chosen knowledge base is created when it is missing.
 */
export async function seedAgent(env, me, body, inTeam) {
  const text = String((body && body.text) || '').trim();
  if (!text || text.length > MAX_SEED) {
    return json({ error: `write what the agent should know (up to ${MAX_SEED} characters)` }, 400);
  }
  const kb = body.kb ?? null;
  if (kb !== null && !KBS.includes(kb)) {
    return json({ error: 'kb is "team" or "org"' }, 400);
  }
  if (me.readonly) {
    return json({ error: 'read-only while viewing as someone else' }, 403);
  }
  if (!env.AGENTS) {
    return json({ error: 'agents are not configured' }, 503);
  }
  let name;
  if (body.thread) {
    const t = await threadTarget(env, body.thread);
    if (!t || !await inTeam(t.entry.teams, t.entry)) {
      return json({ error: 'not found' }, 404);
    }
    if (!t.enabled) {
      return json({ error: 'this thread has no agent' }, 409);
    }
    if (kb) {
      // Only ever the thread's own: naming another team or customer is a mistake, not a target.
      if ((body.team && body.team !== t.team) || (body.org && body.org !== t.org)) {
        return json({ error: 'kb goes to the thread\'s own team and customer' }, 400);
      }
      if (!repoName(kb, t[kb])) {
        return json({ error: `this thread has no ${kb === 'org' ? 'customer' : 'team'} knowledge base` }, 400);
      }
      await ensureKnowledgeBase(env, kb, t[kb]);
    }
    name = t.entry.key;
  } else {
    const team = String(body.team || '');
    const org = String(body.org || '');
    if (kb === 'org' && !org) {
      return json({ error: 'kb "org" needs a customer slug' }, 400);
    }
    const orgFits = org ? repoName('org', org) : kb === 'team';
    // A team's own knowledge base alone: also whoever may change it (the admin team, the team's
    // managers), on the team or not, as they may in the editor (src/kbaccess.js).
    const manages = kb === 'team' && !org && Array.isArray(me.teams) && managesTeam(me, team)
      && Boolean(await env.DB.prepare('SELECT 1 FROM teams WHERE slug = ?').bind(team).first());
    if (!repoName('team', team) || !orgFits || !(manages || await inTeam(team))) {
      return json({ error: 'give a thread, or one of your teams and a customer slug (only kb "team" goes without one)' }, 400);
    }
    name = `kb:${team}:${org}`;
    // A customer that has no channel yet has no knowledge base yet either.
    if (kb) {
      await ensureKnowledgeBase(env, kb, kb === 'team' ? team : org);
    } else {
      await ensureKnowledgeBase(env, 'team', team);
      await ensureKnowledgeBase(env, 'org', org);
    }
  }
  const agent = await agentStub(env, name);
  const by = me.name || me.email || 'staff';
  const res = await agent.seed(kb ? { by, text, kb } : { by, text });
  return json(res, res.error ? 503 : 202);
}

/**
 * POST /api/agent/sidebar `{ thread, text }`: a person on the team talks to the thread's agent in
 * the inbox's sidebar (src/sidebar.js). The message goes into the thread's sidebar and into the
 * agent's conversation, and nowhere else: never to the platform. The agent answers it when it is
 * done with what it is doing; the inboxes of the thread's teams hear of both. Only who may see
 * the thread (`maySee`, src/shares.js: every internal user, who may work it, and who talked in
 * its sidebar before), `canSee`. Answers 202 with the message.
 */
export async function talkToAgent(env, me, body, canSee) {
  const text = String((body && body.text) || '').trim();
  if (!text || text.length > MAX_SIDEBAR) {
    return json({ error: `write what to ask the agent (up to ${MAX_SIDEBAR} characters)` }, 400);
  }
  if (me.readonly) {
    return json({ error: 'read-only while viewing as someone else' }, 403);
  }
  if (!env.AGENTS) {
    return json({ error: 'agents are not configured' }, 503);
  }
  const t = await threadTarget(env, body.thread);
  if (!t || !await canSee(t.entry.teams, t.entry)) {
    return json({ error: 'not found' }, 404);
  }
  if (!t.enabled) {
    return json({ error: 'this thread has no agent' }, 409);
  }
  const by = me.name || me.email || 'staff';
  // Written first: the agent's answer is kept only for a message the thread has.
  const message = await addSidebarMessage(env, t.entry.key, {
    id: sidebarId(), person: me.id, name: me.name, text,
  });
  const agent = await agentStub(env, t.entry.key);
  const res = await agent.sidebar({ id: message.id, by, text })
    .catch((e) => ({ error: e.message }));
  if (res.error) {
    await env.DB.prepare('DELETE FROM sidebar_messages WHERE id = ?').bind(message.id).run();
    return json({ error: res.error }, 503);
  }
  await notifyRoom(env, t.entry.teams, { type: 'sidebar', thread: t.entry.key });
  return json({ message }, 202);
}

/**
 * What the reminder routes check first: that `me` may use the sidebar of `thread` (`canSee`, as
 * talkToAgent) and that it has an agent. `{ t }` (src/agent/stub.js threadTarget), or `{ res }`,
 * the answer to give.
 */
async function reminderTarget(env, me, thread, canSee, { write }) {
  if (write && me.readonly) {
    return { res: json({ error: 'read-only while viewing as someone else' }, 403) };
  }
  if (!env.AGENTS) {
    return { res: json({ error: 'agents are not configured' }, 503) };
  }
  const t = await threadTarget(env, thread);
  if (!t || !await canSee(t.entry.teams, t.entry)) {
    return { res: json({ error: 'not found' }, 404) };
  }
  if (!t.enabled) {
    return { res: json({ error: 'this thread has no agent' }, 409) };
  }
  return { t };
}

/**
 * POST /api/agent/remind `{ thread, after, note? }`: `me` asks to be reminded if nobody posts in
 * the thread for `after` (a duration, 30m, 4h, 2d, at most 7 days). The thread's agent keeps it as
 * a wake-up (src/agent/wakeups.js `setReminder`), so nothing is stored in D1; once due, it writes
 * their message to the thread's sidebar and answers it there, whatever the quiet experiment says.
 * Only who may use the sidebar (`canSee`). Answers 201 with `{ reminder }`.
 */
export async function setThreadReminder(env, me, body, canSee) {
  const { t, res } = await reminderTarget(env, me, body && body.thread, canSee, { write: true });
  if (res) {
    return res;
  }
  const agent = await agentStub(env, t.entry.key);
  const out = await agent.remind({
    person: me.id,
    name: me.name || me.email || 'staff',
    after: body.after,
    note: body.note,
  }).catch((e) => ({ error: e.message }));
  return out.error ? json({ error: out.error }, 400) : json({ reminder: out.reminder }, 201);
}

/** GET /api/agent/remind?thread=: the reminders `me` has waiting in it, soonest first. */
export async function threadReminders(env, me, thread, canSee) {
  const { t, res } = await reminderTarget(env, me, thread, canSee, { write: false });
  if (res) {
    return res;
  }
  const agent = await agentStub(env, t.entry.key);
  const reminders = await agent.reminders({ person: me.id }).catch(() => null);
  return reminders ? json({ reminders }) : json({ error: 'could not read the reminders' }, 503);
}

/** POST /api/agent/remind/cancel `{ thread, id }`: cancels one of `me`'s own. Answers 204. */
export async function cancelThreadReminder(env, me, body, canSee) {
  const { t, res } = await reminderTarget(env, me, body && body.thread, canSee, { write: true });
  if (res) {
    return res;
  }
  const agent = await agentStub(env, t.entry.key);
  const out = await agent.cancelReminder({ id: String(body.id || ''), person: me.id })
    .catch((e) => ({ error: e.message }));
  return out.error ? json({ error: out.error }, 404) : new Response(null, { status: 204 });
}

/**
 * GET /api/kb/chat?repo=&chat=: the conversation of `me` in the sidebar of knowledge base `base`
 * (`{ repo, kind, slug }`, src/kbchat.js), for whoever may read it (the caller checked): `chat`,
 * the one they ask for or the one they talked in last (null before the first), its `messages`,
 * the commands its agent asked them to run there (`bash`, src/bashrequests.js), their earlier
 * conversations (`chats`), whether they may talk there (`may`: this deployment has agents, and
 * they are not viewing as someone else) and have it changed (`write`, src/kbaccess.js
 * `mayWrite`), and, while the latest message waits for its answer, what the agent is doing
 * (`working`, asked of the agent, which keeps the answers it finished first). Only their own: a
 * conversation of anyone else is none.
 */
export async function kbChatView(env, me, base, { chat = null, write = false } = {}) {
  const talks = Boolean(env.AGENTS && !me.readonly);
  const out = {
    repo: base.repo,
    may: talks,
    write: Boolean(talks && write),
    chat: null,
    messages: [],
    bash: [],
    chats: [],
    working: null,
  };
  if (!talks || !me.id) {
    return json(out);
  }
  const asked = chat && await isChatOf(env, base.repo, me.id, chat) ? chat : null;
  const [current, chats] = await Promise.all([
    asked || latestChat(env, base.repo, me.id),
    chatsOf(env, base.repo, me.id),
  ]);
  let messages = await chatMessages(env, base.repo, me.id, current);
  let working = null;
  if (waiting(messages)) {
    const state = await agentStub(env, chatAgentName(base))
      .then((agent) => agent.chatState({ chat: current }))
      .catch((e) => ({ working: 'Working', error: e.message }));
    working = state.working || null;
    // An answer the agent kept as it was asked.
    messages = await chatMessages(env, base.repo, me.id, current);
    if (!waiting(messages)) {
      working = null;
    }
  }
  return json({
    ...out, chat: current, messages, bash: await chatRequests(env, current), chats, working,
  });
}

/**
 * POST /api/kb/chat/bash `{ repo, chat, id, run, env? }`: `me` runs (`run: true`, with the values
 * it asks for, `env`) or denies a command the knowledge-base agent of `base` asked for in their
 * conversation `chat` (request_bash, src/agent/bashrequest.js). Only their own conversation, and
 * only who may write the knowledge base (the caller checked). Answers as the inbox's does:
 * `202` (ran) or `200` (denied) with the request.
 */
export async function decideKbChatBash(env, me, base, body = {}) {
  if (!env.AGENTS) {
    return json({ error: 'agents are not configured' }, 503);
  }
  if (me.readonly) {
    return json({ error: 'read-only while viewing as someone else' }, 403);
  }
  const name = chatAgentName(base);
  const request = await requestOf(env, body.id);
  if (!request || !request.chat || request.chat !== body.chat || request.thread !== name
    || !await isChatOf(env, base.repo, me.id, body.chat)) {
    return json({ error: 'not found' }, 404);
  }
  const by = { id: me.id, name: me.name || me.email || 'staff' };
  const agent = await agentStub(env, name);
  const run = body.run === true;
  const res = run
    ? await agent.runBash({ id: request.id, values: body.env || {}, by })
    : await agent.denyBash({ id: request.id, by });
  const { status, ...rest } = res;
  return json(rest, status || (run ? 202 : 200));
}

/**
 * POST /api/kb/chat `{ repo, text, chat?, fresh? }`: `me` talks to the knowledge-base agent of
 * `base` in its sidebar (src/kbchat.js), in their conversation `chat`, else the one they talked
 * in last, or a new one (`fresh`, or their first). The message goes into the conversation and
 * into the agent's session of it, and nowhere else. Whoever may read the knowledge base (the
 * caller checked); `write`, whether they may have it changed (src/kbaccess.js `mayWrite`), which
 * the agent is told with the message. Answers 202 with the conversation and the message.
 */
export async function talkInKbChat(env, me, base, body, { write = false } = {}) {
  const text = String((body && body.text) || '').trim();
  if (!text || text.length > MAX_CHAT) {
    return json({ error: `write what to ask the agent (up to ${MAX_CHAT} characters)` }, 400);
  }
  if (me.readonly) {
    return json({ error: 'read-only while viewing as someone else' }, 403);
  }
  if (!env.AGENTS) {
    return json({ error: 'agents are not configured' }, 503);
  }
  let chat = null;
  if (body.fresh) {
    chat = chatId();
  } else if (body.chat) {
    if (!await isChatOf(env, base.repo, me.id, body.chat)) {
      return json({ error: 'no such conversation' }, 404);
    }
    chat = body.chat;
  } else {
    chat = (await latestChat(env, base.repo, me.id)) || chatId();
  }
  const by = me.name || me.email || 'staff';
  // Written first: the agent's answer is kept only for a message the conversation has.
  const message = await addChatMessage(env, {
    id: chatMessageId(), repo: base.repo, chat, person: me.id, text,
  });
  const res = await agentStub(env, chatAgentName(base)).then((agent) => agent.chat({
    id: message.id,
    chat,
    by,
    person: me.id,
    write: Boolean(write),
    text,
    kb: base.kind,
    repo: base.repo,
  })).catch((e) => ({ error: e.message }));
  if (res.error) {
    await dropChatMessage(env, message.id);
    return json({ error: res.error }, 503);
  }
  return json({ chat, message }, 202);
}

/**
 * POST /api/agent/sidebar/seen `{ thread, ids }`: the person was shown the agent's answers `ids`
 * to them in the sidebar of thread `thread` (src/sidebar.js, seeSidebar), so the inbox marks it
 * no more. Their other inboxes hear of it (`sidebar-seen`, with the person), and only they act on
 * it. Only who may talk in it (`canSee`, as talkToAgent). Answers 204.
 */
export async function sawSidebar(env, me, body, canSee) {
  const ids = body && body.ids;
  if (!Array.isArray(ids) || !ids.length) {
    return json({ error: 'name the answers seen' }, 400);
  }
  const t = await threadTarget(env, body.thread);
  if (!t || !await canSee(t.entry.teams, t.entry)) {
    return json({ error: 'not found' }, 404);
  }
  if (await seeSidebar(env, me.id, ids)) {
    await notifyRoom(env, t.entry.teams, { type: 'sidebar-seen', thread: t.entry.key, person: me.id });
  }
  return new Response(null, { status: 204 });
}

/**
 * Queue job `{ retitle: thread }`, after a label that left the thread wanting a title (src/label.js
 * `titleThread`; docs/STATE-MACHINES.md, "Thread title"): its entry's agent is asked for one
 * (`ThreadAgent.retitle`, src/agent/retitle.js), once per mark (`title_wanted`), and the label is
 * marked asked (`title_asked`) only once the agent took it, and only while it still wants it, so a
 * job that dies before is asked again by its retry (the harness takes the operation once). Not when
 * it is asked already, no longer wants one, or its entry has the agent's title; and not where the
 * entry has no agent: it stays wanting one, and keeps the title it had or shows its first words,
 * until a draft Clef accepts, or a label once there is an agent.
 */
export async function askForTitle(env, key, now = new Date()) {
  const label = await env.DB.prepare(`SELECT title_wanted, title_asked FROM labels
    WHERE thread = ?`).bind(String(key)).first();
  if (!label || !label.title_wanted || label.title_asked) {
    return { result: 'skip', reason: 'no title wanted' };
  }
  const t = env.AGENTS ? await threadTarget(env, key) : null;
  if (!t || !t.enabled) {
    return { result: 'skip', reason: 'no agent' };
  }
  const entry = await env.DB.prepare('SELECT title_by FROM labels WHERE thread = ?')
    .bind(t.entry.key).first();
  if (entry && entry.title_by === 'agent') {
    return { result: 'skip', reason: 'the agent titled it' };
  }
  const agent = await agentStub(env, t.entry.key);
  const r = await agent.retitle({ thread: String(key), wanted: label.title_wanted });
  if (r && r.result === 'told') {
    await env.DB.prepare(`UPDATE labels SET title_asked = ? WHERE thread = ? AND title_wanted = ?
      AND title_asked IS NULL`).bind(now.toISOString(), String(key), label.title_wanted).run();
  }
  return { agent: t.entry.key, ...r };
}

/**
 * After DELETE /api/draft (`result`: what discardDraft answered): when the draft a person
 * discarded was the agent's, the thread's agent hears who discarded it and what it said, so it
 * learns which drafts are not wanted. A draft a person saved last, or one a reply used up, is
 * not the agent's business.
 */
export async function tellDiscarded(env, me, key, result) {
  const draft = result && result.discarded && result.draft;
  if (!env.AGENTS || !draft) {
    return { result: 'skip', reason: 'nothing discarded' };
  }
  const saver = await env.DB.prepare('SELECT email FROM people WHERE id = ?')
    .bind(draft.by && draft.by.id).first();
  if (!saver || saver.email !== AGENT_EMAIL) {
    return { result: 'skip', reason: 'not the agent\'s draft' };
  }
  const t = await threadTarget(env, key);
  if (!t || !t.enabled) {
    return { result: 'skip', reason: 'no agent' };
  }
  const agent = await agentStub(env, t.entry.key);
  return agent.discarded({
    by: me.name || me.email || 'staff', body: draft.body, version: draft.updated_at,
  });
}

/**
 * Run, on a script request (src/agent/scriptrequest.js): the agent's object runs the script,
 * and each tool it calls comes back here, over RPC (`call`), to run as `me`, with their
 * permissions: `inboxTools(env, me)` (src/mcp.js, `inboxCall`), only the tools the request
 * names. The object answers once the script has ended, so this does too, with 200.
 */
async function runScriptAs(env, me, request, by, inboxTools) {
  if (!inboxTools) {
    return json({ error: 'scripts are not configured' }, 503);
  }
  const asMe = inboxTools(env, me);
  const call = async (name, args) => (request.tools.includes(name)
    ? asMe(name, args) : { error: `${name} is not one of the tools this script may call` });
  const agent = await agentStub(env, request.thread);
  const { status, ...rest } = await agent.runScript({ id: request.id, by, call });
  return json(rest, status || 200);
}

/**
 * POST /api/bash/run `{ thread, id, env }` and POST /api/bash/deny `{ thread, id }`: a person
 * runs, with the values they filled in for its variables (`env`: `{ NAME: value }`), or denies
 * a command the thread's agent asked for (src/agent/bashrequest.js). Only who may work the
 * thread. The agent that asked decides the rest, in its own object: whether the request can
 * still be run, and the run itself, on its computer; `run` answers 202 once the command has
 * started, and the inbox hears how it ended through the team's room. The values go to the
 * agent's object and from there to the shell, and are neither kept nor logged. Who only sees
 * the thread (`seeing`, `maySee`) is told whose it is, with a 403. A script request runs as the
 * person who clicks (`runScriptAs`), with the inbox's tools `inboxTools` gives.
 */
export async function decideBash(env, me, body, inTeam, { run, seeing = null, inboxTools = null }) {
  if (!env.AGENTS) {
    return json({ error: 'agents are not configured' }, 503);
  }
  const entry = await entryOf(env, body && body.thread);
  if (!entry || !await inTeam(entry.teams, entry)) {
    return entry && seeing && await seeing(entry.teams, entry)
      ? notTheirs(env, entry, 'run the commands its agent asks for')
      : json({ error: 'not found' }, 404);
  }
  const request = await requestOf(env, body.id);
  // Of this entry: one of its member threads asked (a thread folded into a group since).
  if (!request || !entry.keys.includes(request.thread)) {
    return json({ error: 'not found' }, 404);
  }
  const by = { id: me.id, name: me.name || me.email || 'staff' };
  if (run && request.kind === 'codemode') {
    return runScriptAs(env, me, request, by, inboxTools);
  }
  const agent = await agentStub(env, request.thread);
  const res = run
    ? await agent.runBash({ id: request.id, values: body.env || {}, by })
    : await agent.denyBash({ id: request.id, by });
  const { status, ...rest } = res;
  return json(rest, status || (run ? 202 : 200));
}

/** Why tool request `r` can no longer be decided as asked. */
function toolDecided(r) {
  const by = (p) => (p && p.name) || 'Someone';
  return {
    granted: `${by(r.by)} granted it already`,
    denied: `${by(r.by)} denied it already`,
    revoked: `${by(r.revoked_by)} ended it already`,
    expired: 'Nobody decided before its deadline: the agent can ask again',
    ended: 'Its day is over: the agent can ask again',
    pending: 'It was not granted yet',
  }[r.status] || 'It was decided already';
}

/**
 * POST /api/agent/tools/grant, …/deny and …/revoke `{ thread, id }`: a person decides on a tool
 * the thread's agent asked for in its sidebar (src/agent/toolrequest.js), or ends a grant. Who
 * decides is the request's (`approversNow`, asked again now): anyone who may work the thread;
 * for another team's MCP server that team's managers and the admin team, who need only see the
 * thread; for a global server only the admin team switches, the admin team; for a personal
 * server (src/agent/personal.js) its owner alone, once it works (their GitHub connected, their
 * server signed in: `personalGrantProblem`), who need only see the thread. Only they grant it;
 * a denial or an early end takes nothing away from anyone, so whoever may work the thread may
 * too. Another customer's server is granted by nobody. A grant or a denial is said to the agent
 * in the sidebar, as the person's sidebar message (`grantText`, `denyText`), and the agent
 * answers it there; it has a granted tool from that message on, as its tools are read before
 * each one. Ended early, the agent goes without it from its next message. Answers with the
 * request, and the sidebar message when there is one. Who only sees the thread (`seeing`,
 * `maySee`) and does not decide it is told whose it is, with a 403.
 */
export async function decideTool(env, me, body, inTeam, action, { seeing = null } = {}) {
  if (me.readonly) {
    return json({ error: 'read-only while viewing as someone else' }, 403);
  }
  if (!env.AGENTS) {
    return json({ error: 'agents are not configured' }, 503);
  }
  const t = await threadTarget(env, body && body.thread);
  const works = Boolean(t) && await inTeam(t.entry.teams, t.entry);
  if (!t || !(works || (seeing && await seeing(t.entry.teams, t.entry)))) {
    return json({ error: 'not found' }, 404);
  }
  const request = await toolRequestOf(env, body.id);
  // The agent that asked is the one that gets it: the entry's.
  const rule = request && request.thread === t.entry.key
    ? await approversNow(env, request, { team: t.entry.team, org: t.org }) : null;
  if (!rule) {
    return works ? json({ error: 'not found' }, 404)
      : notTheirs(env, t.entry, 'decide on the tools its agent asks for');
  }
  if (action === 'grant' && rule.never) {
    return json({ error: `nobody grants it to this thread: ${rule.never}`, request }, 403);
  }
  const approves = rule.approvers ? mayApprove(me, rule.approvers) : works;
  if (!works && !approves) {
    return notTheirs(env, t.entry, 'decide on the tools its agent asks for');
  }
  if (action === 'grant' && !approves) {
    const person = approverPerson(rule.approvers);
    let named = null;
    if (person) {
      named = await env.DB.prepare(`SELECT ${NAME('p.id')} AS name FROM people p WHERE p.id = ?`)
        .bind(person).first();
    } else if (rule.approvers !== 'admin') {
      named = await env.DB.prepare('SELECT name FROM teams WHERE slug = ?').bind(rule.approvers).first();
    }
    return json({
      error: `only ${decidersText(rule.approvers, named && named.name)} may grant it: it is theirs${person ? ', and acts as them' : ''}`,
      request,
    }, 403);
  }
  // A personal server is granted once it works: their GitHub connected, their server signed in.
  const problem = action === 'grant' ? await personalGrantProblem(env, request.name) : null;
  if (problem) {
    return json({ error: `not granted yet: ${problem}`, request, connect: /GitHub/.test(problem) }, 409);
  }
  if (action !== 'revoke' && !t.enabled) {
    return json({ error: 'this thread has no agent', request }, 409);
  }
  const by = me.name || me.email || 'staff';
  const change = {
    grant: grantToolRequest, deny: denyToolRequest, revoke: revokeToolRequest,
  }[action];
  if (!await change(env, request.id, me.id)) {
    const now = await toolRequestOf(env, request.id);
    return json({ error: toolDecided(now), request: now }, 409);
  }
  const decided = await toolRequestOf(env, request.id);
  console.log(JSON.stringify({
    route: 'agent', action: `tool_${action}`, id: request.id, kind: request.kind, name: request.name,
  }));
  // The inboxes of the thread's teams, and the thread of who decides it (src/requestthreads.js).
  const told = async () => {
    await notifyRoom(env, t.entry.teams, { type: 'sidebar', thread: t.entry.key });
    const routed = decided.approvers || rule.approvers;
    // A personal server's request is no thread of anyone's inbox: its owner decides it here.
    if (routed && !isPersonApprovers(routed)) {
      await announceRequest(env, 'tool', decided.id, { teams: routed === 'admin' ? [] : [routed] });
    }
  };
  const agent = await agentStub(env, t.entry.key);
  if (action === 'revoke') {
    // At once where the agent is at work; else at its next message, which reads them anyway.
    await Promise.all([agent.syncTools(), agent.syncMcp()]).catch(() => {});
    await told();
    return json({ request: decided });
  }
  const text = action === 'grant' ? grantText(decided) : denyText(decided);
  const message = await addSidebarMessage(env, t.entry.key, {
    id: sidebarId(), person: me.id, name: me.name, text,
  });
  const res = await agent.sidebar({ id: message.id, by, text })
    .catch((e) => ({ error: e.message }));
  if (res.error) {
    // Decided all the same: the agent has a granted tool at its next message.
    await env.DB.prepare('DELETE FROM sidebar_messages WHERE id = ?').bind(message.id).run();
    await told();
    return json({ request: decided, error: `the agent was not told: ${res.error}` });
  }
  await told();
  return json({ request: decided, message }, 202);
}

/**
 * POST /api/agent/release `{ thread, message, edited }`: a person lets the thread's agent read
 * message `message` as they were shown it (`edited`, its edit's time, or none as posted), which
 * its check withheld as a possible prompt injection (src/agent/withheld.js). Only who may work
 * the thread: it is a decision to trust a message, as a tool grant is. The release is of that
 * version only: the agent's verdict and the `agent_withheld` row must be of it, and an edit after
 * it is checked again. The agent keeps the verdict as passed, with who let it; `agent_withheld`
 * says who and when, for the inbox; and the agent is told in the sidebar, as the person's
 * sidebar message (`releaseText`, which never quotes the message: a sidebar message is trusted),
 * and answers it there. Answers with `released` (`{ by, at }`) and the sidebar message; a
 * message edited since the person saw it, with a 409. Who only sees the thread (`seeing`) is
 * told whose it is, with a 403.
 */
export async function releaseMessage(env, me, body, inTeam, { seeing = null } = {}) {
  if (me.readonly) {
    return json({ error: 'read-only while viewing as someone else' }, 403);
  }
  if (!env.AGENTS) {
    return json({ error: 'agents are not configured' }, 503);
  }
  const t = await threadTarget(env, body && body.thread);
  if (!t || !await inTeam(t.entry.teams, t.entry)) {
    return t && seeing && await seeing(t.entry.teams, t.entry)
      ? notTheirs(env, t.entry, 'release a withheld message')
      : json({ error: 'not found' }, 404);
  }
  if (!t.enabled) {
    return json({ error: 'this thread has no agent' }, 409);
  }
  const id = String((body && body.message) || '');
  const edited = (body && body.edited) || null;
  // Of the entry's threads only: the agent keeps verdicts of other threads it read too.
  const row = id && await env.DB.prepare(`SELECT * FROM agent_withheld WHERE message = ?
      AND thread IN (SELECT thread FROM threads WHERE thread = ? OR logical_thread = ?)`)
    .bind(id, t.entry.key, t.entry.key).first();
  if (!row) {
    return json({ error: 'the agent does not withhold this message' }, 404);
  }
  const changed = () => json({ error: 'the message was edited since: the agent checks it again' }, 409);
  if ((row.edited || null) !== edited) {
    return changed();
  }
  const by = me.name || me.email || 'staff';
  const agent = await agentStub(env, t.entry.key);
  const done = await agent.release({ id, by, edited }).catch((e) => ({ error: e.message }));
  if (done.error === 'edited since') {
    return changed();
  }
  if (done.error) {
    return json({ error: done.error }, done.error === 'not withheld' ? 409 : 503);
  }
  const claimed = await env.DB.prepare(`UPDATE agent_withheld
      SET released_by = ?, released_by_name = ?, released_at = ?
    WHERE thread = ? AND message = ? AND released_at IS NULL AND edited IS ?`)
    .bind(me.id || null, by, done.released.at, row.thread, id, edited).run();
  const released = { by: done.released.by, at: done.released.at };
  if (!claimed.meta || !claimed.meta.changes) {
    // Someone let it already: the agent was told then. Or the row is of a later version now,
    // or gone (an edit the agent checked since): this release is of a version the message no
    // longer has.
    const now = await env.DB.prepare('SELECT released_by_name, released_at, edited FROM agent_withheld WHERE thread = ? AND message = ?')
      .bind(row.thread, id).first();
    if (!now || (now.edited || null) !== edited) {
      return changed();
    }
    const then = now.released_at && { by: now.released_by_name, at: now.released_at };
    return json({ released: then || released });
  }
  console.log(JSON.stringify({
    route: 'agent', action: 'release', thread: t.entry.key, message: id, p: row.p,
  }));
  const text = releaseText(id, row.p);
  const message = await addSidebarMessage(env, t.entry.key, {
    id: sidebarId(), person: me.id, name: me.name, text,
  });
  const res = await agent.sidebar({ id: message.id, by, text })
    .catch((e) => ({ error: e.message }));
  if (res.error) {
    // Released all the same: the agent reads it the next time it reads the thread.
    await env.DB.prepare('DELETE FROM sidebar_messages WHERE id = ?').bind(message.id).run();
    await notifyRoom(env, t.entry.teams, { type: 'sidebar', thread: t.entry.key });
    return json({ released, error: `the agent was not told: ${res.error}` });
  }
  await notifyRoom(env, t.entry.teams, { type: 'sidebar', thread: t.entry.key });
  return json({ released, message }, 202);
}

/**
 * GET /api/agent?thread=…: whether the thread has an agent, and what it is doing (`turn`), as the
 * agent last kept it in D1 (`agent_live`, src/agent/kept.js): the agent's object is not started
 * for it. Only an agent that has kept none, or one whose turn has worked for longer than a run
 * takes without a word (its object stopped half way), is asked itself, which keeps it again.
 */
export async function agentStatus(env, key, canSee, { now = Date.now() } = {}) {
  const t = await threadTarget(env, key);
  if (!t || !await canSee(t.entry.teams, t.entry)) {
    return json({ error: 'not found' }, 404);
  }
  if (!t.enabled || !env.AGENTS) {
    return json({ enabled: false });
  }
  const turn = liveTurn(t.live, now);
  if (turn !== undefined) {
    return json({ enabled: true, turn });
  }
  // One call to the agent's object, not two: `status` waits for the agent's startup itself
  // (agentStub's first call). In `Server-Timing` as `agent`.
  const agent = env.AGENTS.get(env.AGENTS.idFromName(t.entry.key));
  const ask = () => agent.status();
  return json({ enabled: true, ...await (env.timing ? env.timing.time('agent', ask) : ask()) });
}

/**
 * The trace of a thread's agent (src/agent/trace.js), for the admin team: `{ enabled: false }`
 * when its channel has no agent (an agent is not started just to be looked at), else
 * `{ enabled: true, status, steps, earlier, usage }`. Null for an unknown thread.
 */
export async function agentTrace(env, key, options = {}) {
  const t = await threadTarget(env, key);
  if (!t) {
    return null;
  }
  if (!t.enabled || !env.AGENTS) {
    return { enabled: false };
  }
  const agent = await agentStub(env, t.entry.key);
  return { enabled: true, ...await agent.trace(options) };
}
