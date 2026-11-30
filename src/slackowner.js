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

import { slackApi } from './lookup.js';
import { channelOf } from './slack.js';
import { slackApp, slackApps } from './slackapps.js';

/**
 * A channel shared between two Slack orgs (Slack Connect) has the same id in both, and reaches
 * the inbox through each org's app (src/slackapps.js), as two tenants. It is the older org's:
 * a younger app's events of a channel an older app is a member of are not filed, so each of
 * its threads is one inbox thread, under the older org's tenant. The oldest app's events are
 * always filed, and nothing changes while there is one app.
 *
 * Whether an app is in a channel is what `conversations.info` says (`is_member`), as that app,
 * kept a day in `slack_app_members` and in the isolate; an app that left is asked again then,
 * and the younger org's events of the channel are filed from then on.
 */

/** How long what Slack said of an app's membership holds. */
export const MEMBER_TTL_MS = 24 * 60 * 60 * 1000;

/** Slack saying it will answer later: the job is tried again, nothing is kept. */
const TRANSIENT = new Set([
  'ratelimited', 'internal_error', 'fatal_error', 'service_unavailable', 'request_timeout',
]);

const isolate = new Map();
const MAX_KEPT = 5000;

/** Forgets what the isolate keeps (tests). */
export function forgetMembers() {
  isolate.clear();
}

/**
 * The tenant and channel of a Slack pile-1 payload (an event, a backfilled or imported
 * message), and whether Slack said the channel is not shared with another org (`unshared`).
 */
export function slackPlace(payload) {
  if (!payload) {
    return null;
  }
  if (payload.type === 'backfill') {
    return { tenant: payload.tenant, channel: payload.channel, unshared: false };
  }
  return {
    tenant: payload.enterprise_id || payload.team_id,
    channel: channelOf(payload.event || {}),
    unshared: payload.is_ext_shared_channel === false,
  };
}

/** Whether `app` is a member of `channel`: kept, or asked and kept. */
async function isMember(env, app, channel, now, slack) {
  const k = `${app.key}\u0000${channel}`;
  const hit = isolate.get(k);
  if (hit && hit.at > now - MEMBER_TTL_MS) {
    return hit.member;
  }
  const row = await env.DB.prepare(`SELECT member, checked_at FROM slack_app_members
    WHERE app = ? AND channel_id = ?`).bind(app.key, channel).first();
  let member;
  let at = row ? Date.parse(row.checked_at) : 0;
  if (row && at > now - MEMBER_TTL_MS) {
    member = Boolean(row.member);
  } else {
    try {
      const { channel: c } = await slack('conversations.info', { channel }, app);
      member = Boolean(c && c.is_member);
    } catch (e) {
      if (TRANSIENT.has(e.code)) {
        throw e;
      }
      // Not found, not granted, no scope: not a channel this app reads.
      member = false;
    }
    at = now;
    await env.DB.prepare(`INSERT INTO slack_app_members (app, channel_id, member, checked_at)
        VALUES (?, ?, ?, ?)
      ON CONFLICT (app, channel_id) DO UPDATE SET member = excluded.member,
        checked_at = excluded.checked_at`)
      .bind(app.key, channel, member ? 1 : 0, new Date(now).toISOString()).run();
  }
  if (isolate.size >= MAX_KEPT) {
    isolate.delete(isolate.keys().next().value);
  }
  isolate.set(k, { member, at });
  return member;
}

/**
 * The key of the older Slack app whose org has the channel of a younger app's payload, the
 * oldest first, or null when it is the younger org's to file (always for the oldest app's,
 * and for a channel Slack says is not shared). Throws when Slack says to ask later.
 *
 * @param {object} env
 * @param {object} payload a Slack pile-1 payload
 * @param {{ now?: number, slack?: Function }} [options]
 */
export async function olderOwner(env, payload, {
  now = Date.now(), slack = (method, params, app) => slackApi(env, method, params, app),
} = {}) {
  const place = slackPlace(payload);
  if (!place || !place.channel || place.unshared) {
    return null;
  }
  const app = slackApp(env, place.tenant);
  if (!app.index) {
    return null;
  }
  for (const older of slackApps(env).slice(0, app.index).filter((a) => a.botToken)) {
    // eslint-disable-next-line no-await-in-loop
    if (await isMember(env, older, place.channel, now, slack)) {
      return older.key;
    }
  }
  return null;
}
