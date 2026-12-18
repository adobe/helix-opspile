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
 * Who used opspile, and when, and how they posted (migration 0172; src/impact.js reads them):
 *
 * - `signins`: a day someone used opspile, once per person, UTC day and way in. `web`: a page
 *   loaded (its `/api/me`) or something done there (any request that is not a GET), not the
 *   polls of a tab left open; `mcp`: a tool called from an MCP client. What counts as "using
 *   opspile" on the Impact view is a day with one.
 * - `person_posts`: a post sent from opspile, from the inbox or an MCP client, as the person or as
 *   the opspile app, by the platform's message id. A person's message without one was written
 *   in Slack or Teams itself.
 *
 * Both are kept quietly: writing them never fails what the person did. An isolate remembers the
 * days it wrote, so a person's requests write their day once (another isolate's write of the same
 * row is ignored: INSERT OR IGNORE on its key).
 */

/** The days written by this isolate: `${person}|${day}|${via}`. */
const written = new Set();
let writtenDay = '';

/** Forgets what this isolate wrote (tests). */
export function resetUsage() {
  written.clear();
  writtenDay = '';
}

/** The ways in a sign-in day is kept for. */
export const SIGNIN_VIA = ['web', 'mcp'];

/**
 * Keeps that `person` (an id) used opspile on the UTC day of `now` by `via`. Resolves once it is
 * written (or need not be); never rejects.
 */
export async function noteSignin(env, person, via, now = Date.now()) {
  const id = Number(person);
  if (!env || !env.DB || !Number.isInteger(id) || id <= 0 || !SIGNIN_VIA.includes(via)) {
    return;
  }
  const at = new Date(now).toISOString();
  const day = at.slice(0, 10);
  if (day !== writtenDay) {
    written.clear();
    writtenDay = day;
  }
  const key = `${id}|${day}|${via}`;
  if (written.has(key)) {
    return;
  }
  written.add(key);
  try {
    await env.DB.prepare(`INSERT OR IGNORE INTO signins (person, day, via, at)
      VALUES (?, ?, ?, ?)`).bind(id, day, via, at).run();
  } catch (e) {
    // Asked again by its next request.
    written.delete(key);
    console.log(JSON.stringify({ route: 'usage', signin: 'failed', error: e.message }));
  }
}

/** Whether a web request is one a person made: a page's `/api/me`, or an action (not a GET). */
export const isSignin = (request, url) => !['GET', 'HEAD'].includes(request.method)
  || url.pathname === '/api/me';

/**
 * Keeps a post `me` sent from opspile (`via`: inbox, mcp; `how`: me, app), from the post's answer
 * `res` (a Response whose JSON has the platform's message `id`), in inbox entry `thread` (null for
 * a post in a channel). Never rejects.
 */
export async function notePost(env, me, { via, how, thread = null }, res, now = Date.now()) {
  try {
    if (!me || !me.id || me.readonly || !res || !res.ok) {
      return;
    }
    const answer = await res.clone().json();
    if (!answer || !answer.id) {
      return;
    }
    await env.DB.prepare(`INSERT OR IGNORE INTO person_posts (person, id, thread, via, how, at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(
        me.id,
        String(answer.id),
        thread || answer.thread || null,
        via,
        how,
        new Date(now).toISOString(),
      )
      .run();
  } catch (e) {
    console.log(JSON.stringify({ route: 'usage', post: 'failed', error: e.message }));
  }
}
