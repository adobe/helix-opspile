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

import { syncInstalledBots } from './bots.js';
import { graphClient, graphToken } from './graph.js';
import { slackApi } from './lookup.js';
import { slackApps } from './slackapps.js';
import { ensureSubscription } from './subscription.js';

async function countTeams(graph) {
  let count = 0;
  let next = '/teams?$select=id&$top=999';
  while (next) {
    // eslint-disable-next-line no-await-in-loop
    const res = await graph(next);
    // eslint-disable-next-line no-await-in-loop
    const data = await res.json();
    if (!res.ok) {
      return { status: res.status, error: data.error && data.error.message };
    }
    count += (data.value || []).length;
    next = data['@odata.nextLink'] || null;
  }
  return { count };
}

/**
 * Creates a short-lived tenant-wide channel-message subscription and deletes it again.
 * Proves the app may subscribe to /teams/getAllMessages and that Graph can validate the
 * notification URLs.
 */
async function probeSubscription(graph, origin) {
  const res = await graph('/subscriptions', {
    method: 'POST',
    body: JSON.stringify({
      changeType: 'created,updated,deleted',
      // ?probe=1 keeps the probe from looking like the real subscription (ensureSubscription).
      notificationUrl: `${origin}/teams/notify?probe=1`,
      lifecycleNotificationUrl: `${origin}/teams/lifecycle?probe=1`,
      resource: '/teams/getAllMessages',
      expirationDateTime: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      clientState: crypto.randomUUID(),
    }),
  });
  const data = await res.json().catch(() => ({}));
  const result = {
    status: res.status,
    id: data.id,
    expires: data.expirationDateTime,
    error: data.error && `${data.error.code}: ${data.error.message}`,
  };
  if (data.id) {
    const del = await graph(`/subscriptions/${data.id}`, { method: 'DELETE' });
    result.deleted = del.status;
  }
  return result;
}

/**
 * GET /diag/teams — checks the Microsoft side end to end without exposing a token:
 * the granted application roles, how many teams the app can see, and (with `?sub=1`)
 * whether a /teams/getAllMessages subscription can be created. `?ensure=1` runs the cron's
 * ensureSubscription now and returns what it did, and `?bots=1` the cron's syncInstalledBots.
 */
export async function diagTeams(url, env) {
  const { token, roles, expiresIn } = await graphToken(env);
  const graph = graphClient(token);
  const out = { token: { ok: true, roles, expiresIn } };
  out.teams = await countTeams(graph);
  if (url.searchParams.get('sub') === '1') {
    out.subscription = await probeSubscription(graph, url.origin);
  }
  if (url.searchParams.get('ensure') === '1') {
    out.ensure = await ensureSubscription(env, { graph });
  }
  if (url.searchParams.get('bots') === '1') {
    out.bots = await syncInstalledBots(env, { graph }).catch((e) => ({ error: e.message }));
  }
  return out;
}

/**
 * GET /diag/slack — every Slack app (src/slackapps.js), oldest first, without a token: its
 * events path, the tenants it is the app of, which of its credentials are set, and what
 * `auth.test` says its bot token is (the org's and workspace's ids, which are what to list as
 * its `tenants`), or why it failed.
 */
export async function diagSlack(env) {
  const apps = await Promise.all(slackApps(env).map(async (a) => {
    let bot = null;
    if (a.botToken) {
      try {
        const t = await slackApi(env, 'auth.test', {}, a);
        bot = {
          ok: true,
          enterprise: t.enterprise_id || null,
          team: t.team_id || null,
          user: t.user_id || null,
        };
      } catch (e) {
        bot = { ok: false, error: e.code || e.message };
      }
    }
    // The first app is the app of every tenant no other names, its own listed or not.
    const tenants = a.index || a.tenants.length ? a.tenants : 'every other';
    return {
      name: a.name || null,
      key: a.key,
      events: a.name ? `/slack/events/${a.name}` : '/slack/events',
      tenants,
      set: {
        botToken: Boolean(a.botToken),
        signingSecret: Boolean(a.signingSecret),
        clientId: Boolean(a.clientId),
        clientSecret: Boolean(a.clientSecret),
        adminToken: Boolean(a.adminToken),
      },
      joinTeams: a.joinTeams.length,
      bot,
    };
  }));
  return { apps };
}
