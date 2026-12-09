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

import { ADMIN_TEAM, isAdmin, managedTeams } from './roles.js';
import { listIntegrationChannels, listIntegrationRequests } from './integrationrequests.js';
import { listPortalRequests } from './portalrequests.js';
import { portalBound, portalCall } from './portalsource.js';

/**
 * The Portal page (ui/portaladmin.js, /inbox/portal), the admin team's: everything of the
 * customer portal in one place, and for the managers of a team an app is delegated to, that app's
 * (`portalScope`, `team` of a host, portal migration 0014). Its hosts (the apps that embed it,
 * src/portal/integration-auto.js `listHosts`), their organizations' channels with their members
 * and settings, the access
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
 * The Portal page's routes that the managers of the team an app is delegated to take too, for
 * that app only (`portalScope`): its settings but whom it is delegated to, its organizations'
 * settings and members, its access requests, and the record of them. Every other route of the page
 * (the standalone portal's lobbies, the hosts' and channels' lists of every app) stays the admin
 * team's.
 */
export const APP_ROUTES = ['GET portal', 'GET portal/members', 'GET portal/log', 'PUT portal/host',
  'PUT portal/channel', 'PUT portal/member', 'PUT portal/integration/host-auto',
  'PUT portal/integration/auto', 'PUT portal/integration/audience',
  'PUT portal/integration/audience-name', 'POST portal/integration/approve',
  'POST portal/integration/decline'];

const NOT_YOURS = 'for the admin team, and the managers of the team an app is delegated to';

/** The apps of `hosts` (the portal's `accessHosts`) delegated to a team `me` manages. */
const appsOf = (me, hosts) => {
  const teams = managedTeams(me);
  return (hosts || []).filter((h) => h.team && teams.includes(h.team)).map((h) => h.host);
};

/**
 * The apps delegated to a team `me` manages, by host ID: what the header shows the Portal page
 * for (`/api/me` `portalApps`). [] for someone who manages no team, or when the portal is not
 * bound or does not answer.
 */
export async function managedApps(env, me) {
  if (!managedTeams(me).length || !portalBound(env)) {
    return [];
  }
  const res = await portalCall(env, 'accessHosts', {});
  return res.error ? [] : appsOf(me, res.hosts);
}

/**
 * Whether `me` may take `route` of the Portal page, for what it names: `{ apps }`, the hosts it
 * may read and change (null: every one, the admin team's), or `{ error }`, the answer that says
 * no. The admin team takes every route. A manager of the team an app is delegated to takes
 * `APP_ROUTES` for it: a route whose host (`host`), channel (`channel`) and access request
 * (`id`) are each of an app of theirs, every one it names, and a read that names none of them
 * is of their apps only.
 * Delegating an app (`delegates`, a host's `team`) stays the admin team's. What is not theirs is
 * refused as what is not there would be, so neither says which.
 */
export async function portalScope(env, me, route, {
  host, channel, id, delegates = false,
} = {}) {
  if (isAdmin(me)) {
    return { apps: null };
  }
  const no = (error = NOT_YOURS) => ({ error: json({ error }, 403) });
  if (!APP_ROUTES.includes(route) || !managedTeams(me).length || !portalBound(env)) {
    return no();
  }
  if (delegates) {
    return no('only the admin team delegates an app to a team');
  }
  const hosts = await portalCall(env, 'accessHosts', {});
  if (hosts.error) {
    return { error: refused(hosts) };
  }
  const apps = appsOf(me, hosts.hosts);
  if (!apps.length) {
    return no();
  }
  // The hosts of everything the request names, each: a handler acts on its channel or request,
  // not on the host beside it, so naming a host of theirs vouches for nothing else.
  const of = [];
  if (clean(host, 80)) {
    of.push(clean(host, 80));
  }
  if (clean(channel, 20)) {
    const res = await portalCall(env, 'accessChannels', { channel: clean(channel, 20) });
    of.push(res.channel ? res.channel.host : '');
  }
  if (id !== undefined && id !== null && id !== '') {
    const res = /^\d{1,15}$/.test(clean(String(id), 20))
      ? await portalCall(env, 'accessRequests', { id: Number(id) }) : {};
    of.push(res.request ? res.request.host : '');
  }
  if (!of.length && !route.startsWith('GET ')) {
    return no();
  }
  if (of.some((h) => !apps.includes(h))) {
    return no('this app is not delegated to a team you manage');
  }
  return { apps };
}

/**
 * Moves the apps delegated to team `from` to team `into`, or takes them back to the admin team
 * (`into` empty): after `from` was merged into `into`, or deleted, so that a team made later with
 * its slug starts afresh. Best effort: an app left is one its managers no longer have. The number
 * of apps it moved.
 */
export async function moveApps(env, me, from, into = '') {
  if (!portalBound(env) || !from) {
    return 0;
  }
  const res = await portalCall(env, 'accessHosts', {});
  const moving = (res.hosts || []).filter((h) => h.team === from);
  for (const h of moving) {
    // eslint-disable-next-line no-await-in-loop
    await portalCall(env, 'setHostSettings', { host: h.host, team: into || '', by: actor(me) });
  }
  if (moving.length) {
    console.log(JSON.stringify({ route: 'admin', portal: 'apps moved', n: moving.length }));
  }
  return moving.length;
}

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
 * lobbies, log, cursor, teams, orgs, admin, apps }`: the hosts with their settings, every host's
 * channels (an assertion host's too) with where the inbox files them, the access requests (the
 * waiting first), the standalone portal's lobbies, the latest of the record (`cursor` for more),
 * the teams to file a channel under, the customers' names, and the admin team's slug. Without the
 * portal bound, the lobbies only. With `apps` (`portalScope`: a team's managers), of those hosts
 * only, and no lobby; `apps` says which, null for the admin team.
 */
export async function portalOverview(env, apps = null) {
  const lobbies = apps ? [] : await listPortalRequests(env, { limit: 200 });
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
      apps,
    });
  }
  const ours = (host) => !apps || apps.includes(host);
  const [hosts, channels, requests, log] = await Promise.all([
    portalCall(env, 'accessHosts', {}),
    listIntegrationChannels(env, { every: true }),
    listIntegrationRequests(env, { limit: 100 }),
    portalCall(env, 'accessLog', { limit: LOG_FIRST, ...(apps ? { hosts: apps } : {}) }),
  ]);
  if (hosts.error) {
    return refused(hosts);
  }
  const theirs = {
    channels: channels.filter((c) => ours(c.host)),
    requests: requests.filter((r) => ours(r.host)),
  };
  const named = await names(env, theirs.channels, theirs.requests, lobbies);
  return json({
    portalBound: true,
    hosts: (hosts.hosts || []).filter((h) => ours(h.host)),
    ...theirs,
    lobbies,
    log: log.entries || [],
    cursor: log.cursor || null,
    ...named,
    admin: ADMIN_TEAM,
    apps,
  });
}

/** GET /api/admin/portal/members?channel=: a channel's members, revoked ones too. */
export async function portalMembers(env, channel) {
  const res = await portalCall(env, 'accessMembers', { channel: clean(channel, 20) });
  return res.error ? refused(res) : json({ members: res.members || [] });
}

/**
 * GET /api/admin/portal/log?host=&channel=&before=: the record of the integration's changes,
 * the latest first, of one host or channel or all (with `apps`, `portalScope`'s, all of those);
 * `before` the last page's `cursor`.
 */
export async function portalLog(env, {
  host, channel, before, apps = null,
}) {
  const one = clean(host, 80) || clean(channel, 20);
  const res = await portalCall(env, 'accessLog', {
    host: clean(host, 80) || undefined,
    channel: clean(channel, 20) || undefined,
    before: clean(before, 40) || undefined,
    ...(apps && !one ? { hosts: apps } : {}),
    limit: 100,
  });
  if (res.error) {
    return refused(res);
  }
  return json({ entries: res.entries || [], cursor: res.cursor || null });
}

/**
 * PUT /api/admin/portal/host `{ host, product?, audience?, suspended?, team? }`: a host's own
 * settings: what its channels are named after, the audience a new organization's channel gets,
 * whether it is suspended (none of its calls admitted), and the team it is delegated to (empty:
 * none), whose managers then manage it here too, and under which its new organizations' channels
 * are filed. Only the admin team delegates (`portalScope`). `{ ok, host }`.
 */
export async function setPortalHost(env, me, body) {
  const team = body.team === undefined ? undefined : clean(body.team, 63).toLowerCase();
  if (team === ADMIN_TEAM) {
    return json({ error: 'every app is the admin team\'s already: delegate it to another team, or to none' }, 400);
  }
  if (team && !await env.DB.prepare('SELECT 1 FROM teams WHERE slug = ?').bind(team).first()) {
    return json({ error: 'no such team' }, 400);
  }
  const res = await portalCall(env, 'setHostSettings', {
    host: clean(body.host, 80),
    ...(body.product !== undefined ? { product: clean(body.product, 40) } : {}),
    ...(body.audience !== undefined ? { audience: clean(body.audience, 20) } : {}),
    ...(body.suspended !== undefined ? { suspended: body.suspended === true } : {}),
    ...(team !== undefined ? { team } : {}),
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
