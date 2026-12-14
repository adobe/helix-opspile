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
import {
  canOf, grantedCan, requestCan, sitesOf, spoken, ttlOf,
} from './browserscope.js';
import { leaseOrigin } from './leasepolicy.js';

/**
 * The agent's side of browser requests (the record is src/browserrequests.js): `request_browser`
 * asks, while it answers a sidebar message, to use the signed-in browser of whoever works the
 * thread, on up to eight sites, with the scopes it needs; the enrollment's events
 * (src/agent/threadlease.js) move the request on. The agent hears that a terminal is linked as a
 * sidebar message of whoever linked it (`connectedText`), and a denial as theirs (`deniedText`,
 * src/agent/stub.js).
 */

/** `s` as one word for a POSIX shell: an exact URL may have `&`, `;` or `'` in it. */
const word = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/** The sites of request `r`: `sites`, or `allow` alone. */
const sitesIn = (r) => (Array.isArray(r.sites) && r.sites.length ? r.sites : [r.allow]);

/** The scopes beyond read that request `r` asks for. */
const beyond = (r) => requestCan(r).filter((c) => c !== 'read');

/** `slicc lease start` for request `r`, as the agent is to run it: its sites, scopes and time. */
export const startCommand = (r) => {
  const more = beyond(r);
  return `slicc lease start ${sitesIn(r).map((url) => `--allow ${word(url)}`).join(' ')}${more.length ? ` --can ${more.join(',')}` : ''} --for ${r.ttl_seconds % 60 ? `${r.ttl_seconds}s` : `${r.ttl_seconds / 60}m`}`;
};

/** Request `r`'s sites and scopes in words: `https://a.example, https://b.example (read, eval)`. */
const asking = (r) => `${sitesIn(r).join(', ')}${beyond(r).length ? ` (${requestCan(r).join(', ')})` : ''}`;

/** What the agent is told when a terminal is linked for request `r`. */
export const connectedText = (r, name) => `${name || 'A colleague'} linked their browser for your browser request ${r.id}. Start the lease now: \`${startCommand(r)}\`, or narrower (fewer sites or scopes, one exact URL, less time). They approve it in their terminal, and may grant less: \`slicc lease status\` shows what you hold. Then read with \`slicc lease exec playwright-cli --lease <handle> goto <url>\` and \`snapshot\`${beyond(r).length ? ', and the commands of the scopes you hold' : ''}, and \`slicc lease stop\` when you have what you need.`;

/** What the agent is told when request `r` is denied in the inbox. */
export const deniedText = (r) => `Denied: no browser session for ${sitesIn(r).join(', ')} (browser request ${r.id}). Go on without it.`;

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
    // Approved, or its grant changed since (ThreadLease.sync): its end and what it holds, with
    // its audit row. False when it was not written (an End or a denial won, D1 failed): the
    // host admits no command of a grant until its row is written.
    async approved(id, job, expand) {
      const sites = Array.isArray(job.scopes) ? job.scopes : [job.scope];
      const ok = await approvedBrowserRequest(env, id, {
        expires: job.expires, sites, can: grantedCan(job), expand,
      });
      if (ok) {
        await changed();
      }
      return ok;
    },
    async ended(id, job) {
      if (await endedBrowserRequest(env, id, job.reason)) {
        await changed();
      }
    },
  };
}

/**
 * `request_browser`'s request, `args` `{ allow, can?, for, reason }` (`allow` a site or up to
 * eight, `can` the scopes; both as native takes them, `sitesOf` and `canOf`): `{ request,
 * linked }` (whether a terminal is linked already, by whom), or `{ error }`.
 * `ctx.browserLinked()` is the operator of a linked terminal of this thread, or null.
 */
export async function requestBrowser(ctx, args, now = new Date()) {
  const { env } = ctx;
  const t = await ctx.target();
  const sidebar = ctx.sidebarMessage ? await ctx.sidebarMessage() : null;
  if (!t.key || !sidebar) {
    return { error: 'Only while you answer a sidebar message, for the person you talk to there: nothing was requested.' };
  }
  const { sites, error: siteError } = sitesOf(args && args.allow);
  const { can, error: canError } = canOf(args && args.can);
  const ttl = ttlOf(args && args.for);
  const reason = cleanReason(args && args.reason);
  // As native's requester refuses a lease of the endpoint's own origin (E_SCOPE).
  const inbox = leaseOrigin(env);
  const own = sites?.find((site) => inbox && new URL(site.url).origin === inbox);
  const bad = siteError || (own && `${own.url} is the inbox itself, not a site to ask for`)
    || canError || ttl.error || reason.error;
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
    allow: sites[0].url,
    scope_kind: sites[0].kind,
    sites: sites.map((site) => site.url),
    can,
    ttl_seconds: ttl.seconds,
    reason: reason.reason,
  }, now);
  if (!request) {
    return { error: 'Another browser request was asked at the same time. Nothing was requested.' };
  }
  console.log(JSON.stringify({
    route: 'agent',
    action: 'browser_request',
    id,
    kind: sites[0].kind,
    sites: sites.length,
    can: can.join(','),
    ttl: ttl.seconds,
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
    return `requested (browser request ${r.id}): ${(p && p.name) || 'a colleague'} has a terminal linked already. Start the lease now: \`${startCommand(r)}\`, or narrower; they approve it in their terminal, and may grant less.`;
  }
  return `requested (browser request ${r.id}): ${asking(r)} for ${spoken(r.ttl_seconds)}, open for 30 minutes. The team sees it under your answer, every site and scope of it; whoever connects their browser links their terminal, and you are told in a sidebar message of theirs. Do not start a lease before that: end your turn, and say what you asked for and why.`;
}
