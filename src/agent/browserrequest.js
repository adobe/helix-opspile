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
  approvedBrowserRequest, cleanReason, endedBrowserRequest, insertBrowserRequest,
  linkedBrowserRequest, openBrowserRequest, refuseBrowserRequest,
} from '../browserrequests.js';
import { entryOf } from '../drafts.js';
import { personById } from '../inboxperson.js';
import { notifyRoom } from '../notify.js';
import { addSidebarMessage, sidebarId } from '../sidebar.js';
import { scopeOf, spoken, ttlOf } from './browserscope.js';

/**
 * The agent's side of browser requests (the record is src/browserrequests.js): `request_browser`
 * asks, while it answers a sidebar message, to read a page in the signed-in browser of whoever
 * works the thread; the enrollment's events (src/agent/threadlease.js) move the request on. The
 * agent hears that a terminal is linked as a sidebar message of whoever linked it
 * (`connectedText`), and a denial as theirs (`deniedText`, src/agent/stub.js).
 */

/** `s` as one word for a POSIX shell: an exact URL may have `&`, `;` or `'` in it. */
const word = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/** `slicc lease start` for request `r`, as the agent is to run it: its very scope and time. */
export const startCommand = (r) => `slicc lease start --allow ${word(r.allow)} --for ${r.ttl_seconds % 60 ? `${r.ttl_seconds}s` : `${r.ttl_seconds / 60}m`}`;

/** What the agent is told when a terminal is linked for request `r`. */
export const connectedText = (r, name) => `${name || 'A colleague'} linked their browser for your browser request ${r.id}. Start the lease now: \`${startCommand(r)}\`, or narrower (one exact URL, less time). They approve it in their terminal. Then read with \`slicc lease exec playwright-cli --lease <handle> goto <url>\` and \`snapshot\`, and \`slicc lease stop\` when you have what you need.`;

/** What the agent is told when request `r` is denied in the inbox. */
export const deniedText = (r) => `Denied: no browser session for ${r.allow} (browser request ${r.id}). Go on without it.`;

/** The inboxes of `key`'s teams draw its sidebar again. */
export async function browserChanged(env, key) {
  const entry = await entryOf(env, key).catch(() => null);
  if (entry) {
    await notifyRoom(env, entry.teams, { type: 'sidebar', thread: entry.key });
  }
}

/**
 * The agent `agent` (a ThreadAgent: `env`, `name`, `sidebar`) is told `text` as a sidebar
 * message of person `id`, which it answers; none is kept when it cannot be told.
 */
export async function tellAgent(agent, id, text) {
  const { env } = agent;
  const p = await personById(env, id);
  const name = (p && p.name) || 'A colleague';
  const message = await addSidebarMessage(env, agent.name, {
    id: sidebarId(), person: id, name, text,
  });
  const res = await agent.sidebar({ id: message.id, by: name, text })
    .catch((e) => ({ error: e.message }));
  if (res && res.error) {
    await env.DB.prepare('DELETE FROM sidebar_messages WHERE id = ?').bind(message.id).run();
    throw new Error(res.error);
  }
}

/** The events of the enrollment of ThreadAgent `agent` (ThreadLease `events`). */
export function browserEvents(agent) {
  const { env } = agent;
  const changed = () => browserChanged(env, agent.name);
  return {
    // A terminal is linked and trusted: the open request is connected, once, and the agent told.
    // False when that failed: it is undone, and the next check of the enrollment tries again.
    async linked(s) {
      const r = await openBrowserRequest(env, agent.name);
      const now = new Date();
      if (r?.status !== 'pending' || r.connected_at
        || !await linkedBrowserRequest(env, r.id, s.operator, now)) {
        return true;
      }
      try {
        const p = await personById(env, s.operator);
        await tellAgent(agent, s.operator, connectedText(r, p && p.name));
      } catch (e) {
        await env.DB.prepare(`UPDATE browser_requests SET connected_at = NULL
          WHERE id = ? AND connected_at = ?`).bind(r.id, now.toISOString()).run();
        console.log(JSON.stringify({ route: 'agent', lease: 'linked', error: e.message }));
        return false;
      }
      await changed();
      return true;
    },
    async refused(r) {
      if (r && await refuseBrowserRequest(env, r.id)) {
        await changed();
      }
    },
    async approved(id, job) {
      if (await approvedBrowserRequest(env, id, job.expires)) {
        await changed();
      }
    },
    async ended(id, job) {
      if (await endedBrowserRequest(env, id, job.reason)) {
        await changed();
      }
    },
  };
}

/**
 * `request_browser`'s request, `args` `{ allow, for, reason }`: `{ request, linked }` (whether
 * a terminal is linked already, by whom), or `{ error }`. `ctx.browserLinked()` is the operator
 * of a linked terminal of this thread, or null.
 */
export async function requestBrowser(ctx, args, now = new Date()) {
  const { env } = ctx;
  const t = await ctx.target();
  const sidebar = ctx.sidebarMessage ? await ctx.sidebarMessage() : null;
  if (!t.key || !sidebar) {
    return { error: 'Only while you answer a sidebar message, for the person you talk to there: nothing was requested.' };
  }
  const scope = scopeOf(args && args.allow);
  const ttl = ttlOf(args && args.for);
  const reason = cleanReason(args && args.reason);
  const bad = scope.error || ttl.error || reason.error;
  if (bad) {
    return { error: `${bad}. Nothing was requested.` };
  }
  const open = await openBrowserRequest(env, t.key, now);
  if (open) {
    return { error: `Browser request ${open.id} for ${open.allow} is open already (${open.status}): use it, or wait until it ends. Nothing was requested.` };
  }
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const request = await insertBrowserRequest(env, id, t.key, {
    sidebar,
    allow: scope.url,
    scope_kind: scope.kind,
    ttl_seconds: ttl.seconds,
    reason: reason.reason,
  }, now);
  if (!request) {
    return { error: 'Another browser request was asked at the same time. Nothing was requested.' };
  }
  console.log(JSON.stringify({
    route: 'agent', action: 'browser_request', id, kind: scope.kind, ttl: ttl.seconds,
  }));
  const operator = ctx.browserLinked ? ctx.browserLinked() : null;
  const linked = operator && await linkedBrowserRequest(env, id, operator, now) ? operator : null;
  await browserChanged(env, t.key).catch(() => {});
  return { request, linked };
}

/** What request_browser answers for `res`. */
export async function requestedText(env, { request: r, linked }) {
  if (linked) {
    const p = await personById(env, linked);
    return `requested (browser request ${r.id}): ${(p && p.name) || 'a colleague'} has a terminal linked already. Start the lease now: \`${startCommand(r)}\`, or narrower; they approve it in their terminal.`;
  }
  return `requested (browser request ${r.id}): ${r.allow} for ${spoken(r.ttl_seconds)}, open for 30 minutes. The team sees it under your answer; whoever connects their browser links their terminal, and you are told in a sidebar message of theirs. Do not start a lease before that: end your turn, and say what you asked for and why.`;
}
