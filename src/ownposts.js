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

import { discordApi } from './discord.js';
import { MAX_AGE_MS, slackApi } from './lookup.js';
import { portalBotId } from './portal/ids.js';
import { PORTAL_BOT } from './portalsource.js';
import { slackToken } from './slackapps.js';

/**
 * The opspile app's own messages. What it posts (a thread agent's `post_message`, a person's
 * post as the app, a draft sent as the app: src/agent/posting.js) comes back through the
 * platform's events like anybody's message, by the app's account there:
 *
 * - Slack: the bot user of the tenant's app (`auth.test`'s `user_id`; `bot_id` for a message
 *   without a user), which `chat.postMessage` and file uploads with its bot token post as.
 * - Teams: the Bot Framework bot, which is the Entra app itself (`MS_CLIENT_ID`, the bot id of
 *   `from.application`).
 * - Discord: the bot user of `DISCORD_BOT_TOKEN` (the token's first part is its id, else
 *   `/users/@me`).
 * - The customer portal: the bot account the inbox posts under (`PORTAL_BOT`, by its name).
 *
 * Those are written by opspile, so they are never prompt injections: the thread agents read
 * them as they are, unchecked (src/agent/delivery.js `verdictsOf`), and the inbox never shows
 * them as withheld. Other bots, Adobe's too (src/ourbots.js), are not the app and stay
 * untrusted: this check goes by the accounts below, never by whose a bot is (`identities.ours`).
 * The same accounts are Adobe's by themselves, without an admin saying so: src/ourbots.js asks
 * here (`appAccounts`, `appAccountsSoon`) which they are.
 *
 * A message that a person posted as the app (`app_posts`) counts too, should the
 * platform's account not be known. An account that cannot be looked up (Slack down) is not an
 * answer: the message is checked as any bot's, and is known for the app's the next time.
 */

/** The app's accounts by `<source>:<tenant>`, per isolate, for a day: `{ ids, at }`. */
const accounts = new Map();

/** When `appAccountsSoon` last got no answer, by `<source>:<tenant>`, per isolate. */
const unanswered = new Map();

/** Forgets the accounts looked up (tests). */
export function resetAppAccounts() {
  accounts.clear();
  unanswered.clear();
}

/** The Discord bot's user id from its token (base64 of the id, then two more parts), or null. */
export function discordTokenUser(token) {
  const [head] = String(token || '').split('.');
  if (!head) {
    return null;
  }
  try {
    const b64 = head.replace(/-/g, '+').replace(/_/g, '/');
    const id = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    return /^\d{15,21}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** lookUp: the ids, or null when they could not be looked up. */
async function lookUp(env, source, tenant) {
  if (source === 'slack') {
    if (!slackToken(env, tenant)) {
      return [];
    }
    const me = await slackApi(env, 'auth.test', {}, tenant);
    return [me.user_id, me.bot_id].filter(Boolean);
  }
  if (source === 'teams') {
    return env.MS_CLIENT_ID ? [String(env.MS_CLIENT_ID)] : [];
  }
  if (source === 'discord') {
    if (!env.DISCORD_BOT_TOKEN) {
      return [];
    }
    const id = discordTokenUser(env.DISCORD_BOT_TOKEN);
    if (id) {
      return [id];
    }
    const me = await discordApi(env, '/users/@me');
    return me && me.id ? [String(me.id)] : null;
  }
  if (source === 'portal') {
    return [await portalBotId(PORTAL_BOT.name)];
  }
  return [];
}

/**
 * The user ids the opspile app posts with on `source` in `tenant`: empty where it has none there,
 * null where they could not be looked up (not kept: asked again next time).
 */
export async function appAccounts(env, source, tenant, now = Date.now()) {
  const key = `${source}:${tenant}`;
  const hit = accounts.get(key);
  if (hit && hit.at > now - MAX_AGE_MS) {
    return hit.ids;
  }
  try {
    const ids = await lookUp(env, source, tenant);
    if (ids) {
      accounts.set(key, { ids, at: now });
    }
    return ids;
  } catch (e) {
    console.log(JSON.stringify({
      route: 'ownposts', source, lookup: 'failed', error: String(e.message || e).slice(0, 200),
    }));
    return null;
  }
}

/** How long `appAccountsSoon` waits for the platform, and then leaves it alone. */
export const SOON_MS = 2000;
export const AGAIN_MS = 60 * 1000;

/**
 * `appAccounts` for what must not wait for a platform that is down (a message being normalized,
 * an admin's answer): null as well when it took longer than `waitMs`, and without asking for
 * AGAIN_MS after a null, so an outage costs a burst of bots' messages one wait, not one each.
 */
export async function appAccountsSoon(env, source, tenant, {
  now = Date.now(), waitMs = SOON_MS,
} = {}) {
  const key = `${source}:${tenant}`;
  if (!accounts.has(key) && (unanswered.get(key) || 0) > now - AGAIN_MS) {
    return null;
  }
  let timer;
  const ids = await Promise.race([appAccounts(env, source, tenant, now), new Promise((resolve) => {
    timer = setTimeout(resolve, waitMs, null);
  })]);
  clearTimeout(timer);
  if (ids) {
    unanswered.delete(key);
  } else {
    unanswered.set(key, now);
  }
  return ids;
}

/** `thread|id`, how ownPosts names a message. */
export const postKey = (m) => `${m.thread}|${m.id}`;

/** Whether a message's author can be the app at all: it is a bot's. */
const byBot = (m) => Boolean(m && m.author && m.author.kind === 'bot' && m.id);

/** The D1 statements of ownPosts at a time. */
const BATCH = 100;

/**
 * Which of `messages` (each `{ thread, id, author }`, as pile 2 has them) the opspile app posted,
 * as a Set of `postKey`s. `posted` are the ids of the messages the asking agent posted itself
 * (its `posted`). Only bots' messages are looked at; their accounts are D1's (`author_key`).
 * Never throws: a lookup that failed leaves the messages out, and they are checked as any bot's.
 */
export async function ownPosts(env, messages, { posted = [] } = {}) {
  const out = new Set();
  const bots = (messages || []).filter(byBot);
  if (!bots.length) {
    return out;
  }
  const mine = new Set((posted || []).map(String));
  bots.filter((m) => mine.has(String(m.id))).forEach((m) => out.add(postKey(m)));
  const rest = bots.filter((m) => !out.has(postKey(m)) && m.thread);
  if (!rest.length || !env.DB) {
    return out;
  }
  try {
    const rows = [];
    for (let i = 0; i < rest.length; i += BATCH) {
      const pairs = rest.slice(i, i + BATCH).map((m) => ({ t: m.thread, i: String(m.id) }));
      // eslint-disable-next-line no-await-in-loop
      const { results } = await env.DB.prepare(`SELECT m.thread, m.id, m.source, m.tenant,
          m.author_key, EXISTS (SELECT 1 FROM app_posts a WHERE a.source = m.source
            AND a.tenant = m.tenant AND a.channel_id = m.channel_id AND a.id = m.id) AS as_app
        FROM json_each(?) j JOIN messages m ON m.thread = json_extract(j.value, '$.t')
          AND m.id = json_extract(j.value, '$.i')`).bind(JSON.stringify(pairs)).all();
      rows.push(...(results || []));
    }
    const places = new Map();
    for (const r of rows) {
      if (r.as_app) {
        out.add(postKey(r));
      } else if (r.author_key) {
        const place = `${r.source}:${r.tenant}`;
        if (!places.has(place)) {
          places.set(place, appAccounts(env, r.source, r.tenant));
        }
        // eslint-disable-next-line no-await-in-loop
        const ids = await places.get(place);
        if ((ids || []).some((id) => r.author_key === `${place}:${id}`)) {
          out.add(postKey(r));
        }
      }
    }
  } catch (e) {
    console.log(JSON.stringify({
      route: 'ownposts', lookup: 'failed', error: String(e.message || e).slice(0, 200),
    }));
  }
  return out;
}
