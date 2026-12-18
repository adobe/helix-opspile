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
import { REALTIME_URL, SECRET_SECONDS, talkSession } from '../src/talk.js';
import { talkHref, TALK_PATH } from '../src/address.js';

const post = () => new Request('https://inbox.example/api/talk', { method: 'POST' });

describe('talk', () => {
  it('mints a short-lived client secret with the server key, which stays on the server', async () => {
    const asked = [];
    const fetch = async (url, init) => {
      asked.push({ url, init });
      return Response.json({ value: 'secret-abc', expires_at: 1700000000 });
    };
    const res = await talkSession(post(), { XAI_API_KEY: 'key-123' }, { fetch });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.deepEqual(body, {
      url: `${REALTIME_URL}?model=grok-voice-latest`, model: 'grok-voice-latest', token: 'secret-abc', expires_at: 1700000000,
    });
    assert.ok(!JSON.stringify(body).includes('key-123'));
    assert.equal(asked.length, 1);
    assert.equal(asked[0].init.headers.authorization, 'Bearer key-123');
    const asks = JSON.parse(asked[0].init.body);
    assert.deepEqual(asks, { expires_after: { seconds: SECRET_SECONDS } });
  });

  it('is off without a key, and POST only', async () => {
    const never = async () => assert.fail('no call');
    assert.equal((await talkSession(post(), {}, { fetch: never })).status, 404);
    const get = new Request('https://inbox.example/api/talk');
    assert.equal((await talkSession(get, { XAI_API_KEY: 'k' }, { fetch: never })).status, 405);
  });

  it('says when xAI refuses or does not answer, without its body', async () => {
    const refused = async () => Response.json({ error: 'bad key key-123' }, { status: 401 });
    const res = await talkSession(post(), { XAI_API_KEY: 'key-123' }, { fetch: refused });
    assert.equal(res.status, 502);
    assert.ok(!(await res.text()).includes('key-123'));
    const down = async () => {
      throw new TypeError('network');
    };
    assert.equal((await talkSession(post(), { XAI_API_KEY: 'k' }, { fetch: down })).status, 502);
  });

  it('/talk opens your view with the panel, under /inbox', () => {
    assert.equal(TALK_PATH, '/talk');
    assert.equal(talkHref(), '/inbox/@me#talk');
  });
});
