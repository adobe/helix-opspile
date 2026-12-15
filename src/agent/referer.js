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

import { readInbox, threadHref } from '../address.js';

/*
 * The thread an agent sends a request out for, named in the request's standard `Referer`: the
 * thread's address in the inbox, absolute, the one a person would open, which the server reads
 * back with what src/address.js `readInbox` does (docs/ARCHITECTURE.md, "The calling thread").
 * The runtime sets it, never the model. The agents' MCP clients send it (src/agent/mcpclient.js),
 * and so do the requests of an agent's computer that carry a secret (`forward`,
 * src/agent/secrets.js); anything else an agent sends out for its thread can, from here. No
 * imports but the addresses, so that any caller can have it.
 */

export const REFERER = 'Referer';
// The longest Referer sent: servers take request headers of 8 KB and more.
const MAX_REFERER = 4096;
// The fewest `:`-separated parts of a thread key, by its source (docs/ARCHITECTURE.md "thread
// key"): inner parts may be empty or hold `:` themselves (a Teams channel id), the last never.
const KEY_PARTS = new Map([['slack', 4], ['teams', 5], ['discord', 4], ['portal', 4],
  ['request', 3]]);

/**
 * Whether `key` is a thread key: a source's prefix and at least as many parts as its keys have,
 * the last not empty. What the parts hold does not matter: the address encodes them.
 */
export function threadKeyOk(key) {
  if (typeof key !== 'string') {
    return false;
  }
  const parts = key.split(':');
  return parts.length >= (KEY_PARTS.get(parts[0]) || Infinity) && parts[parts.length - 1] !== '';
}

/** The origin of `PUBLIC_ORIGIN` (`https://host[:port]`), or '' when it is no http(s) URL. */
function publicOrigin(env) {
  try {
    const url = new URL(String(env.PUBLIC_ORIGIN || ''));
    return ['https:', 'http:'].includes(url.protocol) ? url.origin : '';
  } catch {
    return '';
  }
}

/**
 * The Referer of a request made for thread `threadKey`: its address in the inbox, from your
 * view, its customer unnamed (`threadHref`), `<PUBLIC_ORIGIN>/inbox/@me/<platform>/-/<the rest of
 * the key>`, percent-encoded, so ASCII whatever the key holds. Throws, so that nothing goes out
 * without it, where PUBLIC_ORIGIN is not set, for what is not a thread key, and for a key whose
 * address does not read back as it (`readInbox`) or is longer than MAX_REFERER.
 */
export function threadReferer(env, threadKey) {
  const origin = publicOrigin(env || {});
  if (!origin) {
    throw new Error('PUBLIC_ORIGIN is not set, so the thread cannot be named');
  }
  let url = null;
  try {
    url = threadKeyOk(threadKey) ? threadHref({ origin, thread: threadKey }) : null;
  } catch {
    // A key that cannot be encoded (a lone surrogate).
  }
  if (!url || url.length > MAX_REFERER || readInbox(url)?.thread !== threadKey) {
    throw new Error('this thread\'s key cannot be sent');
  }
  return url;
}
