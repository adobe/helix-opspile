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
 * Workspace, image, guest and host. Synthetic policy/identity substitutes for staff Access/D1;
 * Node tests cover that admission separately. The public upgrade is the production router's.
 */
import dev, { ComputerAgent as Computer } from '../dev-computer/worker.mjs';
import { leaseUpgrade } from '../../src/leaseroute.js';

export class ComputerAgent extends Computer {
  // eslint-disable-next-line class-methods-use-this
  async leasePolicy() {
    return { team: 'fixture', version: 'fixture', expires: Infinity };
  }

  async syncTools() {
    this.tools = ['computer', 'local_browser'];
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
      const agent = env.AGENTS.get(env.AGENTS.idFromName(`dev:${u.searchParams.get('thread')}`));
      // eslint-disable-next-line no-underscore-dangle
      await agent.__unsafe_ensureInitialized();
      return Response.json(await agent.staffLease(1, { ...data, version: 'fixture' }));
    }
    return dev.fetch(request, env);
  },
};
