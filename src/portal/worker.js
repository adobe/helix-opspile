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
 * The customer portal: a Worker of its own (portal/cloudflare.config.ts), for customers who
 * can use neither Slack nor Teams with Adobe. They sign in with their work mail address
 * (Cloudflare Access, a one-time code), say what they use of Adobe's and ask for a channel;
 * once the inbox's admins have opened one, they write there and Adobe answers from the inbox.
 *
 * To the inbox the portal is a platform, as Slack is: what happens here reaches it as events
 * (`OPSPILE`, the inbox's `PortalSource` entrypoint; src/portal/events.js), and it posts,
 * reacts and opens channels here through `PortalPlatform` below (src/portal/platform.js).
 * Neither Worker reads the other's database. Docs: docs/ARCHITECTURE.md, "Customer portal".
 *
 * Keep everything that Node can test out of this file: it imports `cloudflare:workers`.
 */

import { WorkerEntrypoint } from 'cloudflare:workers';
import { accessEmail } from '../access.js';
import { isPortal, legacyPortal } from '../address.js';
import { json, text } from '../http.js';
import { ICONS } from '../icons.js';
import { PORTAL_PAGE as PAGE } from './pages.js';
import { api } from './api.js';
import { integration } from './integration.js';
import { BASE, pruneIntegration } from './integration-auth.js';
import { deliver, pruneEvents } from './events.js';
import { pruneFiles } from './files.js';
import {
  accessChannels, accessHosts, accessLog, accessMembers, accessRequests, addThreadMember, again,
  audienceName, autoApprove, avatar, channelEnabled, consolidateAccess, decline, declineRequest,
  edit, enroll, file,
  hostAutoApprove, hostSettings, logo, memberActive, open, post, react, remove, reserve,
  setChannelAudience, typing, upload,
} from './platform.js';
import { refreshTech, techStale } from './tech.js';

const iconBytes = new Map();
function icon(pathname) {
  const entry = ICONS[pathname];
  if (!entry) {
    return null;
  }
  if (!iconBytes.has(pathname)) {
    iconBytes.set(pathname, Uint8Array.from(atob(entry.base64), (c) => c.charCodeAt(0)));
  }
  return new Response(iconBytes.get(pathname), {
    headers: { 'content-type': entry.type, 'cache-control': 'public, max-age=86400' },
  });
}

const logged = (what) => (r) => console.log(JSON.stringify({ route: 'portal', [what]: r }));
const failed = (what) => (e) => console.error(JSON.stringify({
  route: 'portal', [what]: 'error', error: e.message,
}));

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (request.method === 'GET' || request.method === 'HEAD') {
      const iconResponse = icon(pathname);
      if (iconResponse) {
        return iconResponse;
      }
    }
    if (pathname.startsWith(`${BASE}/`)) {
      return integration(request, env, { waitUntil: (p) => ctx.waitUntil(p) });
    }
    if (pathname.startsWith('/api/')) {
      // Access signs people in; the Worker checks its token itself, so a request that got
      // around Access is nobody's.
      const email = await accessEmail(request, env).catch(() => null);
      try {
        return await api(request, env, url, { email, waitUntil: (p) => ctx.waitUntil(p) });
      } catch (e) {
        failed('api')(e);
        return json({ error: 'the portal failed; try again' }, 500);
      }
    }
    // A thread's address from before (`/?c=<channel>&t=<thread>`, src/address.js), as the
    // messages' permalinks in the inbox have it: the browser keeps the message, its fragment.
    const moved = pathname === '/' && legacyPortal(`${pathname}${url.search}`);
    if (moved) {
      return new Response(null, {
        status: 301, headers: { location: moved, 'cache-control': 'no-store' },
      });
    }
    // The page: the channels, one of them, a thread of it (`/channel/<channel>/<thread>`).
    if (isPortal(pathname)) {
      return new Response(PAGE, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
          'referrer-policy': 'same-origin',
          'x-frame-options': 'DENY',
        },
      });
    }
    return text('not found\n', 404);
  },

  /**
   * Cron: what the inbox has not heard of yet, its list of technologies when the portal's is an
   * hour old, and old events.
   */
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(deliver(env).then(logged('deliver')).catch(failed('deliver')));
    ctx.waitUntil(techStale(env).then((stale) => (stale ? refreshTech(env) : { result: 'fresh' }))
      .then(logged('tech')).catch(failed('tech')));
    ctx.waitUntil(pruneEvents(env).then(logged('prune')).catch(failed('prune')));
    ctx.waitUntil(pruneIntegration(env).catch(() => console.warn('portal integration: prune deferred')));
    ctx.waitUntil(pruneFiles(env).then(logged('files')).catch(failed('files')));
  },
};

/**
 * What the inbox does here (its `PORTAL` binding): src/portal/platform.js. What these write
 * goes back to the inbox as events, behind the answer.
 */
export class PortalPlatform extends WorkerEntrypoint {
  async #told(result) {
    const r = await result;
    this.ctx.waitUntil(deliver(this.env).catch(failed('deliver')));
    return r;
  }

  /** `{ domain, channel, root?, text, author }`: posts a message. */
  post(args) {
    return this.#told(post(this.env, args));
  }

  /** `{ domain, channel, root, author }`: someone at Adobe is writing a reply in a thread. */
  typing(args) {
    return typing(this.env, args);
  }

  /** `{ domain, channel, name, type, bytes, author }`: keeps a file for a message. */
  upload(args) {
    return upload(this.env, args);
  }

  /** `{ domain, channel, id, range? }`: a file of that channel, as a response. */
  file(args) {
    return file(this.env, args);
  }

  /** `{ user }`: the picture someone uploaded, as a response. */
  avatar(args) {
    return avatar(this.env, args);
  }

  /** `{ domain }`: a customer's logo, as a response. */
  logo(args) {
    return logo(this.env, args);
  }

  /** `{ domain, channel, id, text, author }`: changes a message its author wrote. */
  edit(args) {
    return this.#told(edit(this.env, args));
  }

  /** `{ domain, channel, id, author }`: deletes a message its author wrote. */
  remove(args) {
    return this.#told(remove(this.env, args));
  }

  /** `{ domain, channel, id, emoji, removed?, author }`: reacts to a message. */
  react(args) {
    return this.#told(react(this.env, args));
  }

  /** `{ domain, name, topic?, by }`: opens a channel for a lobby. */
  open(args) {
    return this.#told(open(this.env, args));
  }

  /** `{ domain, reason? }`: declines what a lobby asked for. */
  decline(args) {
    return this.#told(decline(this.env, args));
  }

  /** `{ domain, channel, root? }`: a thread's messages again, as events. */
  resend(args) {
    return this.#told(again(this.env, args));
  }

  /** `{ id?, count? }`: the integration's access requests (docs/PORTAL-INTEGRATION.md). */
  accessRequests(args) {
    return accessRequests(this.env, args);
  }

  /** `{ id, customer, name, by, audience?, auto? }`: reserves a request's new tenant's channel. */
  reserveAccess(args) {
    return reserve(this.env, args);
  }

  /** `{ id, name, by, enable?, auto? }`: enrolls a request's person, enables what was reserved. */
  enrollAccess(args) {
    return enroll(this.env, args);
  }

  /** Move a single empty auto-reservation into the person's exact verified-domain catch. */
  consolidateAccess(args) {
    return consolidateAccess(this.env, args);
  }

  /** `{ id, reason?, by }`: declines an access request. */
  declineAccess(args) {
    return declineRequest(this.env, args);
  }

  /** `{ channel? }`: the user-token hosts' channels, with their auto-approval and members. */
  accessChannels(args) {
    return accessChannels(this.env, args);
  }

  /** `{ channel, on?, tenants?, domains?, by }`: a channel's auto-approval. */
  setAutoApprove(args) {
    return autoApprove(this.env, args);
  }

  /** `{ host? }`: the user-token hosts, with their own auto-approval of every organization. */
  accessHosts(args) {
    return accessHosts(this.env, args);
  }

  /** `{ host, on, by }`: a user-token host's own auto-approval of every organization. */
  setHostAutoApprove(args) {
    return hostAutoApprove(this.env, args);
  }

  /** `{ host, product?, audience?, suspended?, by }`: a host's own settings (the Portal page). */
  setHostSettings(args) {
    return hostSettings(this.env, args);
  }

  /** `{ channel, enabled, by }`: suspends a channel, or resumes one enabled before. */
  setChannelEnabled(args) {
    return channelEnabled(this.env, args);
  }

  /** `{ channel }`: a channel's members, revoked ones too. */
  accessMembers(args) {
    return accessMembers(this.env, args);
  }

  /** `{ channel, actor, active, by }`: revokes a member, or restores one. */
  setMemberActive(args) {
    return memberActive(this.env, args);
  }

  /** `{ host?, channel?, before?, limit? }`: the record of the integration's changes. */
  accessLog(args) {
    return accessLog(this.env, args);
  }

  /** `{ channel, name, by }`: the customer's name a channel's members are told. */
  setAudienceName(args) {
    return this.#told(audienceName(this.env, args));
  }

  /** `{ channel, audience, by }`: who sees a channel's threads, `shared` or `individual`. */
  setAudience(args) {
    return this.#told(setChannelAudience(this.env, args));
  }

  /** `{ domain, channel, root, account, by }`: adds a customer of the channel to a thread. */
  addToThread(args) {
    return addThreadMember(this.env, args);
  }
}
