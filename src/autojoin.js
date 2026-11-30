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

import { connectedTeams, loadRules, slackApi } from './lookup.js';
import { classify } from './rules.js';
import { slackApps } from './slackapps.js';

/**
 * The Slack app joins every public channel of the workspaces in SLACK_JOIN_TEAMS
 * (comma-separated Slack team ids; another Slack org's app those of its `joinTeams`,
 * src/slackapps.js), so nobody has to invite it: a new channel as it is created, and the cron
 * catches every other one it is not in (created while this was off, unarchived, or left).
 * Needs the bot scope `channels:join`. Private channels still need an invite, and channels the
 * rules mark `ignore` are left alone.
 */

/** Joins per cron run: conversations.join is Tier 3 (50+ a minute). */
export const JOIN_PER_RUN = 40;

/** A channel Slack refused is tried again after this long. */
export const RETRY_MS = 7 * 24 * 60 * 60 * 1000;

/** Errors that say nothing about the channel: the next run tries it again. */
const TRANSIENT = new Set([
  'ratelimited', 'internal_error', 'fatal_error', 'service_unavailable', 'request_timeout',
]);

/** The workspaces whose public channels the first app joins; empty when this is off. */
export function joinTeams(env) {
  return String(env.SLACK_JOIN_TEAMS || '').split(',').map((t) => t.trim()).filter(Boolean);
}

/** The apps that join channels by themselves: those with a bot token and workspaces to join. */
const joining = (env) => slackApps(env).filter((a) => a.botToken && a.joinTeams.length);

/** Whether the rules mark a channel (a Slack conversation object) `ignore`. */
const ignored = (rules, c) => classify(rules, {
  source: 'slack', channelId: c.id, name: c.name, connected: connectedTeams(c),
}).kind === 'ignore';

/** The public channels of one workspace the app is not in, oldest first. */
async function notJoined(slack, team) {
  const out = [];
  let cursor = '';
  do {
    // eslint-disable-next-line no-await-in-loop
    const data = await slack('conversations.list', {
      team_id: team,
      types: 'public_channel',
      exclude_archived: 'true',
      limit: '1000',
      ...(cursor ? { cursor } : {}),
    });
    out.push(...(data.channels || []).filter((c) => !c.is_member && !c.is_archived));
    cursor = data.response_metadata?.next_cursor || '';
  } while (cursor);
  return out.sort((a, b) => (a.created || 0) - (b.created || 0));
}

/**
 * Cron: joins up to `limit` public channels each app is not in yet (rate limits are each app's
 * own). A rate limit ends the app's run (the next one goes on); other errors are counted by
 * Slack's error code. `slack(method, params, app)` calls Slack as `app`.
 *
 * @returns {Promise<object>} counts, for the log; never channel names
 */
export async function joinPublicChannels(env, {
  slack = (method, params, app) => slackApi(env, method, params, app),
  limit = JOIN_PER_RUN, now = Date.now(),
} = {}) {
  const apps = joining(env);
  if (!apps.length) {
    return { off: true };
  }
  const rules = await loadRules(env);
  const { results } = await env.DB.prepare('SELECT channel_id FROM slack_joins WHERE tried_at > ?')
    .bind(new Date(now - RETRY_MS).toISOString()).all();
  const refused = new Set((results || []).map((r) => r.channel_id));
  const out = {
    teams: 0, missing: 0, refused: 0, joined: 0, failed: {}, left: 0,
  };
  const joined = [];
  for (const app of apps) {
    const as = (method, params) => slack(method, params, app);
    const missing = [];
    for (const team of app.joinTeams) {
      // eslint-disable-next-line no-await-in-loop
      missing.push(...(await notJoined(as, team)).filter((c) => !ignored(rules, c)));
    }
    const todo = missing.filter((c) => !refused.has(c.id));
    let tried = 0;
    for (const channel of todo.slice(0, limit)) {
      tried += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        await as('conversations.join', { channel: channel.id });
        joined.push(channel.id);
      } catch (e) {
        const code = String(e.message).split(': ').pop();
        out.failed[code] = (out.failed[code] || 0) + 1;
        if (code === 'ratelimited') {
          break;
        }
        if (!TRANSIENT.has(code)) {
          // eslint-disable-next-line no-await-in-loop
          await env.DB.prepare(`INSERT INTO slack_joins (channel_id, error, tried_at) VALUES (?, ?, ?)
            ON CONFLICT (channel_id) DO UPDATE SET error = excluded.error, tried_at = excluded.tried_at`)
            .bind(channel.id, code, new Date(now).toISOString()).run();
        }
      }
    }
    out.teams += app.joinTeams.length;
    out.missing += missing.length;
    out.refused += missing.length - todo.length;
    out.left += todo.length - tried;
  }
  if (joined.length) {
    // Refused once, joined on a later try.
    await env.DB.prepare('DELETE FROM slack_joins WHERE channel_id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(joined)).run();
  }
  return { ...out, joined: joined.length, ...(apps.length > 1 ? { apps: apps.length } : {}) };
}

/**
 * Events: a public channel created (or unarchived) in one of the workspaces the app that
 * delivered the event joins (`app`, the first by default) is joined at once, so its first
 * thread is not missed. The events name the channel only partly (an unarchive just its id),
 * so the channel is looked up first and the same rules as on the cron decide. Errors are
 * logged; the cron tries again.
 */
export async function joinOnEvent(env, payload, {
  app = slackApps(env)[0],
  slack = (method, params) => slackApi(env, method, params, app),
} = {}) {
  const event = payload.event || {};
  if (!['channel_created', 'channel_unarchive'].includes(event.type)) {
    return null;
  }
  const id = typeof event.channel === 'string' ? event.channel : event.channel?.id;
  const teams = app.joinTeams;
  if (!id || !teams.length || !app.botToken) {
    return null;
  }
  try {
    const { channel: c } = await slack('conversations.info', { channel: id });
    const team = c.context_team_id || event.channel?.context_team_id || payload.team_id;
    if (!teams.includes(team) || c.is_private || c.is_archived || c.is_member
      || ignored(await loadRules(env), c)) {
      return null;
    }
    await slack('conversations.join', { channel: id });
    return { joined: id };
  } catch (e) {
    console.warn(JSON.stringify({ route: 'slack', join: id, error: e.message }));
    return { error: e.message };
  }
}
