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
 * A post is not idempotent on the platforms, and a page that lost the answer cannot know whether
 * the post went out. So a reply carries a `key`, the same on every retry:
 *
 *   no row → claimed (the platform is being asked) → answered, or the row goes when refused
 *
 * A retry that finds the answer gets it, without posting. One that finds the row claimed cannot
 * know: the first request may still be running, or may have died after the platform took the
 * post. It is told so (`unknown`), and only the person can decide to send it again. A post
 * without a key is as it was. The MCP tool `post_as_user` keys each post anew, never retried:
 * its answer here is what lets the person delete it before it is back (src/edit.js).
 */

const MAX_KEY = 100;
export const POST_KEY_HOURS = 24;

const usable = (key) => typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY;

/**
 * Claims `key` for `me`. Resolves to null when the post may go ahead, else to the response of a
 * retry: the first answer, or that nobody knows.
 */
export async function claimPost(env, me, key) {
  if (!usable(key)) {
    return null;
  }
  const claimed = await env.DB.prepare(`INSERT INTO post_keys (person, key, at) VALUES (?, ?, ?)
    ON CONFLICT (person, key) DO NOTHING RETURNING key`)
    .bind(me.id, key, new Date().toISOString()).first();
  if (claimed) {
    return null;
  }
  const row = await env.DB.prepare('SELECT answer FROM post_keys WHERE person = ? AND key = ?')
    .bind(me.id, key).first();
  if (row && row.answer) {
    return json({ ...JSON.parse(row.answer), again: true });
  }
  return json({
    error: 'this reply may have gone out: the first try did not finish',
    unknown: true,
  }, 409);
}

/**
 * Records how the post of `key` ended: its ids, or nothing when it was refused, so that a retry
 * posts. An answer that says nobody knows (`unknown`: the connection to the platform dropped) is
 * not a refusal, and keeps the claim. Quietly: the post is done, and a retry then finds that
 * nobody knows.
 */
export async function settlePost(env, me, key, res) {
  if (!usable(key)) {
    return;
  }
  try {
    const {
      ok, platform, id, thread, files, unknown,
    } = await res.clone().json();
    if (unknown) {
      return;
    }
    if (!res.ok) {
      await env.DB.prepare('DELETE FROM post_keys WHERE person = ? AND key = ?')
        .bind(me.id, key).run();
      return;
    }
    await env.DB.prepare('UPDATE post_keys SET answer = ? WHERE person = ? AND key = ?')
      .bind(JSON.stringify({
        ok, platform, id, thread, files,
      }), me.id, key).run();
  } catch (e) {
    console.log(JSON.stringify({ route: 'post', action: 'key', error: e.message }));
  }
}

/**
 * Posts under `key` (POST /api/post and /api/post/app): claims it, posts with `send` (`post` or
 * `postApp`, src/post.js and src/postapp.js) if the claim is new, and records how it ended.
 * Resolves to `{ res, again }`: the answer, and whether it is a retry's (the first answer again,
 * or 409 nobody knows), which posted nothing. docs/models/ReplySend.tla is its model.
 */
export async function sendKeyed(env, me, key, send) {
  const again = await claimPost(env, me, key);
  if (again) {
    return { res: again, again: true };
  }
  const res = await send();
  await settlePost(env, me, key, res);
  return { res, again: false };
}

/** Cron: a retry comes within minutes, and these are of no use after a day. */
export async function prunePostKeys(env, now = new Date()) {
  const before = new Date(now.getTime() - POST_KEY_HOURS * 3600 * 1000).toISOString();
  const res = await env.DB.prepare('DELETE FROM post_keys WHERE at < ?').bind(before).run();
  return { deleted: res.meta.changes };
}

/**
 * One log line a post, how it ended: who, where (the inbox entry, or the channel and root), its
 * key, the status, the platform's message id or error, and how long it took. Never the text. A
 * reply that seems lost is traced from here: did the platform take it, and what did it call it.
 */
export async function logPost(me, body, files, res, { how, ms, again = false } = {}) {
  let answer = {};
  try {
    answer = await res.clone().json();
  } catch {
    // not JSON: the status says enough
  }
  console.log(JSON.stringify({
    route: 'post',
    action: 'sent',
    how,
    person: me.id,
    thread: body.thread || undefined,
    channel: body.thread ? undefined : body.channel,
    root: body.root === undefined ? undefined : String(body.root),
    key: usable(body.key) ? body.key : undefined,
    files: files.length || undefined,
    status: res.status,
    ok: res.ok,
    again: again || undefined,
    platform: answer.platform,
    id: answer.id || undefined,
    error: res.ok ? undefined : answer.error,
    unknown: answer.unknown || undefined,
    ms,
  }));
}
