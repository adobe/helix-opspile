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

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  backoffMs, graphFetch, refusal, retryAfterMs, throttledRefusal,
} from '../src/graphretry.js';

const URL = 'https://graph.microsoft.com/v1.0/teams/g-1/channels/19%3Ac/messages/5/setReaction';

/** A Graph that answers `answers` in turn (status, or [status, Retry-After]), and what it saw. */
function graph(answers) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const a = [].concat(answers[Math.min(calls.length, answers.length) - 1]);
    return new Response(a[0] === 204 ? null : JSON.stringify({ error: { code: 'TooManyRequests' } }), {
      status: a[0], headers: a[1] === undefined ? {} : { 'retry-after': String(a[1]) },
    });
  };
  return { calls, fetch };
}

/** A clock that only moves when graphFetch sleeps, and the sleeps it saw. */
function fake(random = 0.5) {
  const slept = [];
  let t = 1_000_000;
  return {
    slept,
    sleep: async (ms) => {
      slept.push(ms);
      t += ms;
    },
    now: () => t,
    random: () => random,
  };
}

describe('Microsoft\'s throttling, asked again', () => {
  it('reads Retry-After as seconds or as a date, and nothing else', () => {
    const at = (v) => retryAfterMs(new Response(null, { headers: v ? { 'retry-after': v } : {} }), 0);
    assert.equal(at('3'), 3000);
    assert.equal(at('0.5'), 500);
    assert.equal(retryAfterMs(new Response(null, { headers: { 'retry-after': new Date(9000).toUTCString() } }), 1000), 8000);
    assert.equal(at(null), null);
    assert.equal(at('soon'), null);
  });

  it('backs off by half a doubling ceiling and a jitter of up to the other half', () => {
    const o = { baseMs: 500, capMs: 4000 };
    const tries = (random) => [1, 2, 3, 4, 5].map((n) => backoffMs(n, o, () => random));
    assert.deepEqual(tries(0), [250, 500, 1000, 2000, 2000]);
    assert.deepEqual(tries(1), [500, 1000, 2000, 4000, 4000]);
  });

  it('waits for Retry-After and the backoff on top before it asks again, then has the answer', async () => {
    const g = graph([[429, 2], [429, 1], 204]);
    const c = fake(0);
    const res = await graphFetch(URL, { method: 'POST', body: '{}' }, {
      ...c, fetch: g.fetch, idempotent: true,
    });
    assert.equal(res.status, 204);
    assert.equal(g.calls.length, 3);
    // Retry-After, then at least half of the ceiling (500 ms, then 1 s).
    assert.deepEqual(c.slept, [2000 + 250, 1000 + 500]);
    assert.equal(g.calls[2].init.body, '{}');
  });

  it('stops after its tries, and when the next wait would go past its budget, without waiting', async () => {
    let g = graph([429]);
    let c = fake(1);
    let res = await graphFetch(URL, { method: 'POST' }, {
      ...c, fetch: g.fetch, tries: 3, budgetMs: 60000,
    });
    assert.equal(res.status, 429);
    assert.equal(g.calls.length, 3);
    assert.equal(c.slept.length, 2);

    // Teams asks for a minute: the person is told so at once.
    g = graph([[429, 60]]);
    c = fake();
    res = await graphFetch(URL, { method: 'POST' }, { ...c, fetch: g.fetch });
    assert.equal(g.calls.length, 1);
    assert.deepEqual(c.slept, []);
    const r = throttledRefusal(res, c.now());
    assert.deepEqual(r.throttled, { platform: 'teams', status: 429, retryAfter: 60 });
    assert.equal(r.status, 429);
    assert.match(r.error, /rate limiting.*try again in 60 s/);
  });

  it('asks a 503 again only for what does the same twice', async () => {
    let g = graph([503, 201]);
    let res = await graphFetch(URL, { method: 'POST', body: '{}' }, { ...fake(), fetch: g.fetch });
    assert.equal(res.status, 503);
    assert.equal(g.calls.length, 1);
    g = graph([503, 200]);
    res = await graphFetch(URL, {}, { ...fake(), fetch: g.fetch });
    assert.equal(res.status, 200);
    // A PUT that renames on a conflict makes a second file.
    g = graph([503, 200]);
    res = await graphFetch(URL, { method: 'PUT' }, { ...fake(), fetch: g.fetch, idempotent: false });
    assert.equal(g.calls.length, 1);
    // A 429 did nothing, whatever the method.
    g = graph([429, 201]);
    res = await graphFetch(URL, { method: 'POST', body: '{}' }, { ...fake(), fetch: g.fetch });
    assert.equal(res.status, 201);
  });

  it('never sends a stream twice', async () => {
    const g = graph([429, 204]);
    const body = new ReadableStream({ start: (s) => s.close() });
    const res = await graphFetch(URL, { method: 'PUT', body }, { ...fake(), fetch: g.fetch });
    assert.equal(res.status, 429);
    assert.equal(g.calls.length, 1);
  });

  it('answers the inbox 429 with Retry-After, and a Teams 503 as 502 (503 is D1 busy to the page)', async () => {
    const g = graph([429]);
    const c = fake();
    const res = await graphFetch(URL, { method: 'POST' }, { ...c, fetch: g.fetch, tries: 1 });
    const answer = refusal('react', throttledRefusal(res, c.now()));
    assert.equal(answer.status, 429);
    // No Retry-After from Teams: the next backoff's.
    assert.equal(answer.headers.get('retry-after'), '1');
    const data = await answer.json();
    assert.deepEqual(data.throttled, { platform: 'teams', status: 429, retryAfter: 1 });
    const down = throttledRefusal(new Response(null, { status: 503, headers: { 'retry-after': '5' } }));
    assert.equal(refusal('edit', down).status, 502);
    assert.equal(throttledRefusal(new Response(null, { status: 403 })), null);
  });
});
