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

import { ADMIN_TEAM } from './roles.js';
import { listIntegrationChannels, listIntegrationRequests } from './integrationrequests.js';
import { listPortalRequests } from './portalrequests.js';
import { portalBound, portalCall } from './portalsource.js';

/**
 * The Portal page (ui/portaladmin.js, /inbox/portal), the admin team's: everything of the
 * customer portal in one place. Its hosts (the apps that embed it, src/portal/integration-auto.js
 * `listHosts`), their organizations' channels with their members and settings, the access
 * requests waiting, the standalone portal's lobbies, and the record of every change of them
 * (portal migration 0013). The reads are `GET /api/admin/portal` (all of it but the members and
 * the older record), `portal/members` and `portal/log`; the writes `PUT portal/host`,
 * `portal/channel` and `portal/member` here, and the existing `portal/integration/*` (approve,
 * decline, auto, host-auto, audience, audience-name) in src/admin.js, which routes them all and
 * keeps them the admin team's.
 *
 * Nothing here reads the portal's database: every call is the `PortalPlatform` entrypoint's
 * (`portalCall`). The lobbies are the inbox's own rows (src/portalrequests.js).
 */

const clean = (v, n = 200) => String(v ?? '').trim().slice(0, n);
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});
const refused = (res) => json(
  { error: res.error || 'the portal did not answer' },
  res.status && res.status < 500 ? res.status : 502,
);
const actor = (me) => ({ email: me.email || String(me.id), name: me.name || null });

/** The record's entries of the overview: the latest ones. */
const LOG_FIRST = 60;

/**
 * The names of the teams and customers the channels are filed under, by slug: an app's
 * organizations', the requests', and the standalone portal's lobbies' with a channel.
 */
async function names(env, channels, requests, lobbies = []) {
  const orgs = [...new Set([
    ...channels.map((c) => c.route && c.route.org),
    ...requests.map((r) => r.mapping && r.mapping.route && r.mapping.route.org),
    ...lobbies.map((l) => l.channel && l.channel.org),
  ].filter(Boolean))];
  const [teams, known] = await Promise.all([
    env.DB.prepare('SELECT slug, name FROM teams ORDER BY name').all(),
    orgs.length ? env.DB.prepare(`SELECT slug, name FROM orgs
      WHERE slug IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(orgs)).all()
      : { results: [] },
  ]);
  return {
    teams: (teams.results || []).map((t) => ({ slug: t.slug, name: t.name || t.slug })),
    orgs: Object.fromEntries((known.results || []).map((o) => [o.slug, o.name || o.slug])),
  };
}

/**
 * GET /api/admin/portal: the page's first read. `{ portalBound, hosts, channels, requests,
 * lobbies, log, cursor, teams, orgs, admin }`: the hosts with their settings, every host's
 * channels (an assertion host's too) with where the inbox files them, the access requests (the
 * waiting first), the standalone portal's lobbies, the latest of the record (`cursor` for more),
 * the teams to file a channel under, the customers' names, and the admin team's slug. Without the
 * portal bound, the lobbies only.
 */
export async function portalOverview(env) {
  const lobbies = await listPortalRequests(env, { limit: 200 });
  if (!portalBound(env)) {
    const { teams, orgs } = await names(env, [], [], lobbies);
    return json({
      portalBound: false,
      hosts: [],
      channels: [],
      requests: [],
      lobbies,
      log: [],
      cursor: null,
      teams,
      orgs,
      admin: ADMIN_TEAM,
    });
  }
  const [hosts, channels, requests, log] = await Promise.all([
    portalCall(env, 'accessHosts', {}),
    listIntegrationChannels(env, { every: true }),
    listIntegrationRequests(env, { limit: 100 }),
    portalCall(env, 'accessLog', { limit: LOG_FIRST }),
  ]);
  if (hosts.error) {
    return refused(hosts);
  }
  const named = await names(env, channels, requests, lobbies);
  return json({
    portalBound: true,
    hosts: hosts.hosts || [],
    channels,
    requests,
    lobbies,
    log: log.entries || [],
    cursor: log.cursor || null,
    ...named,
    admin: ADMIN_TEAM,
  });
}

/** GET /api/admin/portal/members?channel=: a channel's members, revoked ones too. */
export async function portalMembers(env, channel) {
  const res = await portalCall(env, 'accessMembers', { channel: clean(channel, 20) });
  return res.error ? refused(res) : json({ members: res.members || [] });
}

/**
 * GET /api/admin/portal/log?host=&channel=&before=: the record of the integration's changes,
 * the latest first, of one host or channel or all; `before` the last page's `cursor`.
 */
export async function portalLog(env, { host, channel, before }) {
  const res = await portalCall(env, 'accessLog', {
    host: clean(host, 80) || undefined,
    channel: clean(channel, 20) || undefined,
    before: clean(before, 40) || undefined,
    limit: 100,
  });
  if (res.error) {
    return refused(res);
  }
  return json({ entries: res.entries || [], cursor: res.cursor || null });
}

/**
 * PUT /api/admin/portal/host `{ host, product?, audience?, suspended? }`: a host's own settings:
 * what its channels are named after, the audience a new organization's channel gets, and whether
 * it is suspended (none of its calls admitted). `{ ok, host }`.
 */
export async function setPortalHost(env, me, body) {
  const res = await portalCall(env, 'setHostSettings', {
    host: clean(body.host, 80),
    ...(body.product !== undefined ? { product: clean(body.product, 40) } : {}),
    ...(body.audience !== undefined ? { audience: clean(body.audience, 20) } : {}),
    ...(body.suspended !== undefined ? { suspended: body.suspended === true } : {}),
    by: actor(me),
  });
  if (res.error) {
    return refused(res);
  }
  console.log(JSON.stringify({ route: 'admin', portal: 'host', by: me.id }));
  return json({ ok: true, host: res.host });
}

/**
 * PUT /api/admin/portal/channel `{ channel, enabled }`: suspends an organization's channel, or
 * resumes one that was enabled before. `{ ok, channel }`.
 */
export async function setPortalChannel(env, me, body) {
  if (typeof body.enabled !== 'boolean') {
    return json({ error: 'say whether it is enabled: enabled true or false' }, 400);
  }
  const res = await portalCall(env, 'setChannelEnabled', {
    channel: clean(body.channel, 20), enabled: body.enabled, by: actor(me),
  });
  if (res.error) {
    return refused(res);
  }
  console.log(JSON.stringify({
    route: 'admin', portal: 'channel', by: me.id, enabled: body.enabled,
  }));
  const [channel] = (await listIntegrationChannels(env, { every: true }))
    .filter((c) => c.channel === res.channel.channel);
  return json({ ok: true, channel: channel || res.channel });
}

/**
 * PUT /api/admin/portal/member `{ channel, actor, active }`: revokes a member of an
 * organization's channel, or restores one. `{ ok, member }`.
 */
export async function setPortalMember(env, me, body) {
  if (typeof body.active !== 'boolean') {
    return json({ error: 'say whether they are a member: active true or false' }, 400);
  }
  const res = await portalCall(env, 'setMemberActive', {
    channel: clean(body.channel, 20),
    actor: clean(body.actor, 40),
    active: body.active,
    by: actor(me),
  });
  if (res.error) {
    return refused(res);
  }
  console.log(JSON.stringify({
    route: 'admin', portal: 'member', by: me.id, active: body.active,
  }));
  return json({ ok: true, member: res.member });
}
