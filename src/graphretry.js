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

import { json } from './http.js';

/**
 * Microsoft's "not now", asked again after a while: Graph (as the person or as the app) and the
 * Bot Connector answer 429 Too Many Requests when Teams throttles, and 503 Service Unavailable
 * for a moment of their own. docs/STATE-MACHINES.md, "Microsoft's throttling";
 * docs/models/GraphRetry.tla.
 *
 * Teams lets one account, and one channel, make about one change a second
 * (https://learn.microsoft.com/graph/throttling-limits#microsoft-teams-service-limits), and
 * resolving a thread writes two or three reactions in a row. A refused request goes again after
 * Microsoft's `Retry-After` and an exponential backoff with jitter on top, so that requests
 * refused together come back apart: `tries` times at most, and never past `budgetMs` of waiting
 * in all. What is still refused is answered at once, with how long to wait (`throttled`).
 *
 * A 429 means Microsoft did nothing, so any request goes again. A 503 may come after it did the
 * work: only a request that does the same the second time goes again then (`idempotent`, by its
 * method unless the caller knows better). A message posted is not one of those.
 */

/** A person waits for these: a click, a reply. */
export const INTERACTIVE = {
  tries: 4, budgetMs: 8000, baseMs: 500, capMs: 4000,
};

/** Queue jobs and the cron, which have minutes. */
export const BACKGROUND = {
  tries: 5, budgetMs: 30000, baseMs: 1000, capMs: 16000,
};

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

/** How graphFetch waits and draws its jitter; tests replace them. */
export const clock = {
  sleep: (ms) => new Promise((r) => {
    setTimeout(r, ms);
  }),
  random: Math.random,
};

/** What a refused response that was not asked again suggests waiting, without `Retry-After`. */
const advised = new WeakMap();

/** The `Retry-After` of `res` in ms (seconds, or an HTTP date); null without one. */
export function retryAfterMs(res, now = Date.now()) {
  const v = String(res.headers.get('retry-after') ?? '').trim();
  if (!v) {
    return null;
  }
  if (/^\d+(\.\d+)?$/.test(v)) {
    return Math.round(Number(v) * 1000);
  }
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/**
 * The backoff before retry `attempt` (1 for the first), "equal jitter": half of a ceiling that
 * doubles each time (up to `capMs`) for sure, the other half at random.
 */
export function backoffMs(attempt, { baseMs, capMs }, random = Math.random) {
  const ceiling = Math.min(capMs, baseMs * 2 ** (attempt - 1));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/** Whether a request answered `status` may go again: always on 429, on 503 if `idempotent`. */
export function retryable(status, idempotent) {
  return status === 429 || (status === 503 && idempotent);
}

/** `url` for the log: its host and the words of its path, every id `:id`, no query. */
function redacted(url) {
  try {
    const u = new URL(url);
    const path = u.pathname.split('/').map((s) => (!s || /^(v1\.0|beta|v3|\$value)$/.test(s)
      || /^[A-Za-z]{1,30}$/.test(s) ? s : ':id')).join('/');
    return `${u.host}${path}`;
  } catch {
    return ':url';
  }
}

/**
 * `fetch(url, init)`, asked again while Microsoft says not now: `Retry-After` and then
 * `backoffMs` between tries, `tries` at most, `budgetMs` of waiting at most (`INTERACTIVE` unless
 * `opts` says otherwise). Resolves to the last answer, refused or not. `idempotent` overrides the
 * method's say for a 503; `sleep`, `random`, `now` and `fetch` are for tests.
 */
export async function graphFetch(url, init = {}, opts = {}) {
  const {
    tries, budgetMs, baseMs, capMs,
  } = { ...INTERACTIVE, ...opts };
  const {
    sleep = clock.sleep, random = clock.random, now = Date.now,
  } = opts;
  const get = opts.fetch || ((u, i) => fetch(u, i));
  const method = String(init.method || 'GET').toUpperCase();
  const idempotent = opts.idempotent ?? SAFE.has(method);
  // A stream is read by the first try: nothing is left to send again.
  const again = !(init.body && typeof init.body.getReader === 'function');
  let attempt = 1;
  let waited = 0;
  let res = await get(url, init);
  while (again && retryable(res.status, idempotent)) {
    const after = retryAfterMs(res, now());
    // Never before Microsoft's Retry-After: the backoff comes on top of it.
    const ms = (after ?? 0) + backoffMs(attempt, { baseMs, capMs }, random);
    const last = attempt >= tries || waited + ms > budgetMs;
    console.log(JSON.stringify({
      route: 'graph',
      action: last ? 'refused' : 'retry',
      method,
      path: redacted(url),
      status: res.status,
      attempt,
      retryAfter: after ?? undefined,
      wait: last ? undefined : ms,
    }));
    if (last) {
      advised.set(res, after ?? ms);
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    await res.body?.cancel();
    // eslint-disable-next-line no-await-in-loop
    await sleep(ms);
    waited += ms;
    attempt += 1;
    // eslint-disable-next-line no-await-in-loop
    res = await get(url, init);
  }
  return res;
}

/**
 * What the inbox says of a refusal `res` that was Microsoft's not now: `{ error, status,
 * throttled }`, `throttled` being `{ platform, status, retryAfter }` (Microsoft's 429 or 503, and
 * the seconds to wait before trying again), or null for any other refusal. The inbox's answer is
 * 429 for a throttle and 502 for the rest, never 503 (that is D1 busy to the page, ui/app.js).
 */
export function throttledRefusal(res, now = Date.now()) {
  if (res.status !== 429 && res.status !== 503) {
    return null;
  }
  const ms = retryAfterMs(res, now) ?? advised.get(res) ?? INTERACTIVE.capMs;
  const retryAfter = Math.max(1, Math.ceil(ms / 1000));
  const throttled = { platform: 'teams', status: res.status, retryAfter };
  return res.status === 429 ? {
    error: `Microsoft Teams is rate limiting the inbox (too many requests): try again in ${retryAfter} s`,
    status: 429,
    throttled,
  } : {
    error: `Microsoft Teams is unavailable for a moment: try again in ${retryAfter} s`,
    status: 502,
    throttled,
  };
}

/**
 * The inbox's answer to a refusal `r` (`{ error, status, connect?, reconnect?, throttled? }`),
 * logged: a throttled one says when to try again in `Retry-After` too.
 */
export function refusal(route, r) {
  console.log(JSON.stringify({
    route, ok: false, status: r.status || 502, error: r.error, throttled: r.throttled,
  }));
  const res = json({
    error: r.error,
    connect: r.connect,
    reconnect: r.reconnect,
    ...(r.throttled ? { throttled: r.throttled } : {}),
  }, r.status || 502);
  if (r.throttled) {
    res.headers.set('retry-after', String(r.throttled.retryAfter));
  }
  return res;
}
