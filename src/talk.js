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

/*
 * Talk (ui/talk.js): the inbox by voice, a demo. The browser talks to Grok Voice, xAI's
 * speech-to-speech model, directly over a WebSocket, and the model works the inbox through the
 * page's own WebMCP tools (ui/inbox.js), as the person signed in: what it calls runs in the page,
 * with the person's rights, and what posts asks them on screen first. The Worker only hands the
 * page a short-lived client secret for one connection (`POST /api/talk`), so the API key
 * (XAI_API_KEY) never reaches the browser. Off where the key is not set.
 *
 * https://docs.x.ai/developers/model-capabilities/audio/speech-to-speech
 */

import { json } from './http.js';

/** Where the page connects to, and the model. */
export const REALTIME_URL = 'wss://api.x.ai/v1/realtime';
export const TALK_MODEL = 'grok-voice-latest';
const SECRETS_URL = 'https://api.x.ai/v1/realtime/client_secrets';

/** How long the client secret may open a connection, in seconds; the session outlives it. */
export const SECRET_SECONDS = 60;

/** How long xAI may take to mint one, in milliseconds. */
const MINT_TIMEOUT = 8000;

const NO_STORE = { 'cache-control': 'no-store' };

/**
 * `POST /api/talk`: a client secret for one Grok Voice connection, `{ url, model, token,
 * expires_at }`, for whoever the API let in (`me`). 404 where Talk is off, 502 where xAI did not
 * mint one.
 *
 * @param {Request} request
 * @param {object} env
 * @param {{ fetch?: typeof fetch }} [deps]
 */
export async function talkSession(request, env, { fetch: send = fetch } = {}) {
  if (request.method !== 'POST') {
    return json({ error: 'POST only' }, 405);
  }
  if (!env.XAI_API_KEY) {
    return json({ error: 'Talk is not set up here (no XAI_API_KEY).' }, 404);
  }
  let res;
  try {
    res = await send(SECRETS_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.XAI_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expires_after: { seconds: SECRET_SECONDS } }),
      signal: AbortSignal.timeout(MINT_TIMEOUT),
    });
  } catch (e) {
    console.log(JSON.stringify({ route: 'talk', error: e.name || 'fetch' }));
    return json({ error: 'Grok Voice did not answer. Try again.' }, 502);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.value) {
    console.log(JSON.stringify({ route: 'talk', status: res.status }));
    return json({ error: `Grok Voice refused the session (${res.status}).` }, 502);
  }
  console.log(JSON.stringify({ route: 'talk', minted: true }));
  const r = json({
    url: `${REALTIME_URL}?model=${encodeURIComponent(TALK_MODEL)}`,
    model: TALK_MODEL,
    token: body.value,
    expires_at: body.expires_at ?? null,
  });
  for (const [k, v] of Object.entries(NO_STORE)) {
    r.headers.set(k, v);
  }
  return r;
}
