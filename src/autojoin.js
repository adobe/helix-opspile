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

import {
  connectedTeams, getChannel, loadRules, slackApi,
} from './lookup.js';
import { classify } from './rules.js';
import { slackApps } from './slackapps.js';

/**
 * The Slack app joins every public channel of the workspaces in SLACK_JOIN_TEAMS
 * (comma-separated Slack team ids; another Slack org's app those of its `joinTeams`,
 * src/slackapps.js), so nobody has to invite it: a new channel as it is created, and the cron
 * catches every other one it is not in (created while this was off, unarchived, or left).
 * Needs the bot scope `channels:join`. Private channels still need an invite, and channels the
 * rules mark `ignore` are left alone.
 *
 * Being in a channel is not enough for the inbox to know it: a channel row (`channels`) is written
 * by the lookup of a message's channel, so a channel that has been quiet since the app joined is
 * nowhere, and neither is what was said there before. The same cron run therefore looks up each
 * public channel the app is in whose history was never imported (no `history_imports` row), which
 * writes its row, and starts its history import (src/history.js), as far back as the imports
 * before it went (docs/STATE-MACHINES.md, "Slack auto-join"; docs/models/JoinImport.tla).
 */

/** Joins per cron run: conversations.join is Tier 3 (50+ a minute). */
export const JOIN_PER_RUN = 40;

/** Channels looked up and their imports started per cron run: conversations.info is Tier 3. */
export const IMPORT_PER_RUN = 30;

/** How far back a channel's import goes when no import went anywhere before. */
export const IMPORT_DAYS = 90;

/** Seconds between the imports one run starts, so that a queue batch rarely holds two. */
export const IMPORT_EVERY_SECONDS = 20;

/**
 * The error of the ended `history_imports` row of a channel Slack would not describe: it keeps the
 * channel from the head of every run (they go oldest first) until it is RETRY_MS old.
 */
export const LOOKUP_FAILED = 'lookup failed';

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

/** The public channels of one workspace, oldest first. */
async function publicChannels(slack, team) {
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
    out.push(...(data.channels || []).filter((c) => !c.is_archived));
    cursor = data.response_metadata?.next_cursor || '';
  } while (cursor);
  return out.sort((a, b) => (a.created || 0) - (b.created || 0));
}

/** The ids among `ids` that have a row in `table` (source `slack`). */
async function withRow(env, table, ids) {
  if (!ids.length) {
    return new Set();
  }
  const { results } = await env.DB.prepare(`SELECT DISTINCT channel_id FROM ${table}
    WHERE source = 'slack' AND channel_id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(ids)).all();
  return new Set((results || []).map((r) => r.channel_id));
}

/** Where an import of a channel found now starts: where the earliest import of Slack did. */
async function importSince(env, now) {
  const row = await env.DB.prepare(`SELECT MIN(since) AS since FROM history_imports
    WHERE source = 'slack'`).first();
  return (row && row.since) || new Date(now - IMPORT_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * The import of a channel the app is in, claimed and sent: its `history_imports` row is written
 * first, only where there is none (so two runs at once, or a run before the queue delivered the
 * last one's job, start one import), then the job is sent. A send that fails takes its claim back,
 * so that the next run tries again, but only while nothing happened to it yet: a send can throw
 * after the job went out, and its first page be under way or done by then. So only while nothing
 * but the claim wrote the row (`updated_at = run`: src/history.js `begin` writes it as the first
 * page begins) and no page moved it, not even part of the first (`skip`). The job's first page
 * finds the row of its own `run` (`begin` replaces only an older one) and goes on from there, or,
 * where the claim was taken back before it began, writes it again.
 */
export async function startImport(env, job, delaySeconds) {
  const claimed = await env.DB.prepare(`INSERT INTO history_imports
      (source, tenant, channel_id, since, run, updated_at) VALUES ('slack', ?, ?, ?, ?, ?)
    ON CONFLICT (source, tenant, channel_id) DO NOTHING`)
    .bind(job.tenant, job.channelId, job.since, job.run, job.run).run();
  if (!claimed.meta || !claimed.meta.changes) {
    return false;
  }
  try {
    await env.NORMALIZE.send({ import: { source: 'slack', ...job } }, { delaySeconds });
  } catch (e) {
    await env.DB.prepare(`DELETE FROM history_imports WHERE source = 'slack' AND tenant = ?
        AND channel_id = ? AND run = ? AND updated_at = run AND pages = 0 AND cursor IS NULL
        AND skip = 0 AND done_at IS NULL`)
      .bind(job.tenant, job.channelId, job.run).run();
    throw e;
  }
  return true;
}

/**
 * The public channels `app` is in whose history the inbox never imported: each looked up (which
 * writes its `channels` row, where it has none) and its import started, oldest first, up to
 * `limit`. The tenant is what `auth.test` says the app's token is for (`enterprise_id ||
 * team_id`, as an event's). A channel Slack would not describe gets an ended row (LOOKUP_FAILED),
 * taken away again once it is RETRY_MS old, so that it is tried again then, not on every run.
 */
async function importJoined(env, as, channels, {
  limit, now, since, lookup,
}) {
  const out = { unimported: 0, imports: 0, failed: {} };
  await env.DB.prepare(`DELETE FROM history_imports WHERE source = 'slack' AND error = ?
    AND done_at < ?`).bind(LOOKUP_FAILED, new Date(now - RETRY_MS).toISOString()).run();
  const ids = channels.map((c) => c.id);
  const imported = await withRow(env, 'history_imports', ids);
  const todo = channels.filter((c) => !imported.has(c.id));
  out.unimported = todo.length;
  if (!todo.length || limit <= 0) {
    return out;
  }
  const auth = await as('auth.test', {});
  const tenant = auth.enterprise_id || auth.team_id;
  const known = await withRow(env, 'channels', todo.map((c) => c.id));
  const run = new Date(now).toISOString();
  const s = await since();
  for (const c of todo.slice(0, limit)) {
    try {
      // A row there already is left to the lookups of messages and the sweep (src/channelsweep.js),
      // which move threads when what the rules read changed.
      if (!known.has(c.id)) {
        // eslint-disable-next-line no-await-in-loop
        const looked = await lookup(tenant, c.id);
        if (!looked.name) {
          // eslint-disable-next-line no-await-in-loop
          await env.DB.prepare(`INSERT INTO history_imports
              (source, tenant, channel_id, since, run, updated_at, done_at, error)
            VALUES ('slack', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (source, tenant, channel_id) DO NOTHING`)
            .bind(tenant, c.id, s, run, run, run, LOOKUP_FAILED).run();
          throw new Error('lookup: no channel');
        }
      }
      // eslint-disable-next-line no-await-in-loop
      if (await startImport(env, {
        tenant, channelId: c.id, since: s, run,
      }, out.imports * IMPORT_EVERY_SECONDS)) {
        out.imports += 1;
      }
    } catch (e) {
      const code = String(e.message).split(': ').pop();
      out.failed[code] = (out.failed[code] || 0) + 1;
    }
  }
  return out;
}

/**
 * Cron: joins up to `limit` public channels each app is not in yet (rate limits are each app's
 * own). A rate limit ends the app's run (the next one goes on); other errors are counted by
 * Slack's error code. Then starts the history import of up to `importLimit` channels each app is
 * in (joined now or before) that were never imported. `slack(method, params, app)` calls Slack
 * as `app`; `lookup(tenant, channelId)` looks a channel up and writes its row (`getChannel`).
 *
 * @returns {Promise<object>} counts, for the log; never channel names
 */
export async function joinPublicChannels(env, {
  slack = (method, params, app) => slackApi(env, method, params, app),
  limit = JOIN_PER_RUN, importLimit = IMPORT_PER_RUN, now = Date.now(),
  lookup = (tenant, channelId) => getChannel(env, { source: 'slack', tenant, channelId }, now),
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
    teams: 0, missing: 0, refused: 0, joined: 0, failed: {}, left: 0, unimported: 0, imports: 0,
  };
  const importFailed = {};
  const joined = [];
  let since = null;
  const sinceOnce = async () => {
    since = since || await importSince(env, now);
    return since;
  };
  for (const app of apps) {
    const as = (method, params) => slack(method, params, app);
    const listed = [];
    for (const team of app.joinTeams) {
      // eslint-disable-next-line no-await-in-loop
      listed.push(...(await publicChannels(as, team)).filter((c) => !ignored(rules, c)));
    }
    const missing = listed.filter((c) => !c.is_member);
    const todo = missing.filter((c) => !refused.has(c.id));
    const inNow = new Set();
    let tried = 0;
    for (const channel of todo.slice(0, limit)) {
      tried += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        await as('conversations.join', { channel: channel.id });
        joined.push(channel.id);
        inNow.add(channel.id);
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
    // The channels the app is in now, oldest first; the imports' budget is shared by the apps.
    const members = listed.filter((c) => c.is_member || inNow.has(c.id));
    let imports;
    try {
      // eslint-disable-next-line no-await-in-loop
      imports = await importJoined(env, as, members, {
        limit: importLimit - out.imports, now, since: sinceOnce, lookup,
      });
    } catch (e) {
      // auth.test or D1: the joins stand, and the next run looks again.
      imports = { unimported: 0, imports: 0, failed: { [String(e.message).split(': ').pop()]: 1 } };
    }
    out.unimported += imports.unimported;
    out.imports += imports.imports;
    for (const [code, n] of Object.entries(imports.failed)) {
      importFailed[code] = (importFailed[code] || 0) + n;
    }
  }
  if (joined.length) {
    // Refused once, joined on a later try.
    await env.DB.prepare('DELETE FROM slack_joins WHERE channel_id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(joined)).run();
  }
  return {
    ...out,
    joined: joined.length,
    ...(Object.keys(importFailed).length ? { importFailed } : {}),
    ...(apps.length > 1 ? { apps: apps.length } : {}),
  };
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
