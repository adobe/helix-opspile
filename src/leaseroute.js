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

import { leaseOrigin } from './agent/leasepolicy.js';

const PATH = /^\/lease\/([a-f0-9]{64})\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/;
const PROTOCOL = 'slicc-worker-lease-v1';
const refused = () => new Response(null, { status: 403 });

/** Public ingress only for a native broker's request-specific WebSocket. A DO id/nonce is
 * an address, not permission. No SDK headers, staff cookies, shell or HTTP/RPC dispatcher.
 */
export async function leaseUpgrade(request, env) {
  const url = new URL(request.url);
  const path = PATH.exec(url.pathname);
  const cert = request.headers.get('slicc-lease-certificate');
  if (!path || !env.AGENTS || request.url !== leaseOrigin(env) + url.pathname
    || request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket'
    || request.headers.get('sec-websocket-protocol') !== PROTOCOL || !cert
    || cert.length > 2731 || !/^[-_A-Za-z0-9]+$/.test(cert)) {
    return refused();
  }
  try {
    const { success } = await env.LEASE_LIMIT.limit({ key: path[1] });
    if (!success) {
      return new Response(null, { status: 429 });
    }
    const id = env.AGENTS.idFromString(path[1]); // rejects ids outside this namespace
    return await env.AGENTS.get(id).fetch(new Request(request.url, {
      headers: {
        upgrade: 'websocket', 'sec-websocket-protocol': PROTOCOL, 'slicc-lease-certificate': cert,
      },
    }));
  } catch {
    return refused();
  }
}
