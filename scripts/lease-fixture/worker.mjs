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

/** Loopback-only integration adapter, never a deployment entrypoint. Real ThreadAgent,
 * Workspace, requester and primary D1 policy. Only sign-in is synthetic: the staff mutation,
 * membership and assignment checks, public upgrade and guest/result gates are production's.
 */
import dev, { ComputerAgent as Computer } from '../dev-computer/worker.mjs';
import { personById } from '../../src/inboxperson.js';
import { mayWork } from '../../src/shares.js';
import { staffLease } from '../../src/agent/stub.js';
import { leaseUpgrade } from '../../src/leaseroute.js';
import { insertBrowserRequest, openBrowserRequest } from '../../src/browserrequests.js';
import { canOf, scopeOf, ttlOf } from '../../src/agent/browserscope.js';

export class ComputerAgent extends Computer {
  evictFixture() {
    this.ctx.abort('fixture object reset');
  }

  async syncTools() {
    this.tools = ['computer', 'local_browser'];
  }

  /** The notice that a terminal is linked, without a model to answer it. */
  async sidebar(note) {
    this.notices = [...(this.notices || []), note.id];
    return { ok: true };
  }
}

export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.origin !== 'http://127.0.0.1:18381') {
      return new Response(null, { status: 403 });
    }
    if (u.pathname.startsWith('/lease/')) {
      // The native test binary dials literal loopback HTTP. Production stays HTTPS only.
      return leaseUpgrade(new Request(env.PUBLIC_ORIGIN + u.pathname + u.search, request), env);
    }
    if (!env.COMPUTER_TOKEN || request.headers.get('x-opspile-computer-token') !== env.COMPUTER_TOKEN) {
      return new Response(null, { status: 403 });
    }
    if (u.pathname === '/fixture/session' && request.method === 'POST') {
      const data = await request.json();
      const thread = `dev:${u.searchParams.get('thread')}`;
      if (data.action === 'evict') {
        const agent = env.AGENTS.get(env.AGENTS.idFromName(thread));
        try {
          await agent.evictFixture();
        } catch {
          return Response.json({ interrupted: true }); // the test checks the new instance
        }
        return Response.json({ interrupted: false });
      }
      if (data.action === 'ask') {
        // What the agent's request_browser stores (src/agent/browserrequest.js), or the open one.
        await env.AGENTS.get(env.AGENTS.idFromName(thread)).settleBrowser();
        const open = await openBrowserRequest(env, thread);
        if (open) {
          return Response.json({ request: open.id, status: open.status });
        }
        const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
        const scope = scopeOf(data.allow);
        await insertBrowserRequest(env, id, thread, {
          allow: scope.url,
          scope_kind: scope.kind,
          can: canOf(data.can).can,
          ttl_seconds: ttlOf(data.for).seconds,
          reason: 'fixture',
        });
        return Response.json({ request: id, status: 'pending' });
      }
      if (data.action === 'refile') {
        await env.DB.prepare("UPDATE threads SET org='another' WHERE thread=?").bind(thread).run();
        return Response.json({ refiled: true });
      }
      if (data.action === 'withdraw') {
        await env.DB.prepare('DELETE FROM team_members WHERE person=1').run();
        return Response.json({ withdrawn: true });
      }
      if (data.action === 'restore') {
        await env.DB.prepare("INSERT INTO team_members (team, person) VALUES ('support', 1)").run();
        return Response.json({ restored: true });
      }
      const me = await personById(env, 1);
      return staffLease(env, me, { ...data, thread }, mayWork(env, me));
    }
    return dev.fetch(request, env);
  },
};
