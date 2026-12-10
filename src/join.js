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
import { isStaffDomain } from './lookup.js';
import { learnMembers, target } from './post.js';
import { inChannelMembers, teamsOf } from './shares.js';
import { MAX_MEMBERS_LISTED } from './suggest.js';

/**
 * Request to join: a colleague who opens a Teams thread of a team they are not in asks to be
 * added to it from the inbox. Teams lets a person post only in a team they are in, and opspile
 * adds nobody to a Teams team itself (it has no Graph permission to), so the reply box shows
 * Request to join in place of Send, and the request goes to admin-bot (teams-admin-agent,
 * `TEAMS_ADMIN`), whose admins approve it in their Slack channel, as an `@admin-bot add` does.
 *
 * The request is `quiet`: admin-bot answers nobody in Teams, neither now nor once it is reviewed,
 * since its answer in the thread would show the customer who asks to join. The inbox says it
 * instead, and learns that it went through from Teams' own notice that the person was added
 * (src/membernotices.js), which writes them into `channel_members`; the page asks again a while
 * (`GET /api/join`) and gives Send back.
 *
 * Only staff (who alone post as themselves, src/post.js) ask, and only for themselves, by the
 * mail address they signed in with: this puts no customer anywhere.
 *
 * opspile keeps no state of a request: admin-bot has it. A second request for someone it has not
 * decided on yet makes a second approval card, so the page disables the button once asked.
 */

/**
 * Whether the viewer `me` is in the Teams team of thread or channel `place` (src/post.js
 * `target`): 'in', 'out', or null when nobody can tell. Out only where the team's members are
 * listed in full: a list of a standard channel of the team (a private or shared channel's people
 * are not the team's) that came back, and was not cut at `MAX_MEMBERS_LISTED`. In whenever the
 * list or a notice has their mail address (src/shares.js `inChannelMembers`), or an account
 * linked to them (`identities.person`). Not for Slack,
 * where the post adds the person to the channel itself (src/invite.js `inviteAuthor`).
 */
export async function teamMembership(env, me, place) {
  if (!me || !me.email || !place || place.source !== 'teams') {
    return null;
  }
  if (await inChannelMembers(env, me, place)) {
    return 'in';
  }
  const r = await env.DB.prepare(`WITH here AS (SELECT tenant, group_id, membership, shared
      FROM channels WHERE source = 'teams' AND tenant = ?1 AND channel_id = ?2)
    SELECT h.group_id, h.membership, h.shared, EXISTS (SELECT 1 FROM identities i
        JOIN channel_members m ON m.source = i.source AND m.tenant = i.tenant
          AND m.user_id = i.user_id
        JOIN channels c ON c.source = m.source AND c.tenant = m.tenant
          AND c.channel_id = m.channel_id
        WHERE i.source = 'teams' AND i.tenant = h.tenant AND i.person = ?3
          AND c.group_id = h.group_id AND c.membership = 'standard') AS linked,
      (SELECT MAX(listed) FROM (
        SELECT (SELECT COUNT(*) FROM channel_members m WHERE m.source = 'teams'
          AND m.tenant = c.tenant AND m.channel_id = c.channel_id) AS listed
        FROM channels c WHERE c.source = 'teams' AND c.tenant = h.tenant
          AND c.group_id = h.group_id AND c.membership = 'standard' AND c.shared = 0
          AND c.members_at IS NOT NULL AND c.members_error IS NULL)) AS listed
    FROM here h`).bind(String(place.tenant), String(place.channel_id), me.id ?? null).first();
  if (r && r.linked) {
    return 'in';
  }
  if (!r || !r.group_id || r.membership !== 'standard' || r.shared) {
    return null;
  }
  return r.listed > 0 && r.listed < MAX_MEMBERS_LISTED ? 'out' : null;
}

/**
 * What the thread view (src/api.js `thread`) says of the viewer's Teams team: `{ team_join:
 * 'out' }` when they are known not to be in it and admin-bot is bound, so the reply box offers
 * Request to join, else nothing. A team whose members were never listed is listed in the
 * background (`learnMembers`, through `waitUntil`), so the next look can tell.
 */
export async function joinFields(env, me, place, { waitUntil = null } = {}) {
  if (!env.TEAMS_ADMIN || !place || place.source !== 'teams' || !me || !me.staff || me.readonly) {
    return {};
  }
  const state = await teamMembership(env, me, place);
  if (state === null && waitUntil) {
    waitUntil(learnMembers(env, place).catch((e) => console.warn(JSON.stringify({
      route: 'join', members: 'teams', error: e.message,
    }))));
  }
  return state === 'out' ? { team_join: 'out' } : {};
}

// While the page waits for an approval, the team is listed again at most this often: Teams'
// notice of the addition usually says it within seconds, and a listing catches the rest.
const RELIST_MS = 5 * 60 * 1000;

/**
 * GET /api/join?thread=: whether the viewer is in the thread's Teams team now, `{ member:
 * 'in' | 'out' | null }` (`teamMembership`), after listing the team again where that is over
 * `RELIST_MS` old. The page asks while it waits for a request to be approved. 404 for a thread
 * the viewer may not work (`inTeam`).
 */
export async function joinState(env, me, key, inTeam, { learn = {} } = {}) {
  const t = key ? await target(env, key) : null;
  if (!t || !await inTeam(await teamsOf(env, t), t)) {
    return json({ error: 'not found' }, 404);
  }
  let member = await teamMembership(env, me, t);
  if (member !== 'in' && t.source === 'teams') {
    const learned = await learnMembers(env, t, { ...learn, maxAge: RELIST_MS })
      .catch((e) => ({ error: e.message }));
    if (learned.members !== undefined) {
      member = await teamMembership(env, me, t);
    }
  }
  return json({ member });
}

/**
 * POST /api/join `{ thread }`: asks admin-bot to add the signed-in colleague to the thread's
 * Teams team, quietly. `{ ok, requested }` once an approval card is up, `{ ok, member: true }`
 * when admin-bot finds them in the team already; 502 with admin-bot's reason when it refused or
 * failed, 409 where there is no admin-bot or no Teams team. Staff only, in their teams.
 *
 * Admin-bot reads the team's members from Graph as it answers, so its "already a member" is
 * newer than opspile's list, which then says they are out still: the team is listed again at
 * once (`learnMembers`, `learn` its dependencies in tests), so the thread no longer says
 * `team_join: 'out'` on a reload or in another tab. The page believes admin-bot meanwhile, and
 * where the listing fails or still misses them (another mail address on the account, say).
 */
export async function requestJoin(env, me, body, inTeam, { learn = {} } = {}) {
  const key = body && body.thread;
  const t = key ? await target(env, key) : null;
  if (!t || !await inTeam(await teamsOf(env, t), t)) {
    return json({ error: 'not found' }, 404);
  }
  if (!me || me.readonly || !me.email || !isStaffDomain(env, me.email)) {
    return json({ error: 'only staff can ask to join' }, 403);
  }
  if (t.source !== 'teams') {
    return json({ error: 'only a Teams team is joined by request' }, 400);
  }
  if (!env.TEAMS_ADMIN) {
    return json({ error: 'admin-bot is not bound here: ask the admins in Teams' }, 409);
  }
  if (!t.group_id) {
    return json({ error: 'the Teams team of this channel is not known yet' }, 409);
  }
  const email = me.email.toLowerCase();
  const account = await env.DB.prepare(`SELECT user_id FROM identities
    WHERE source = 'teams' AND tenant = ? AND person = ? AND kind = 'person' LIMIT 1`)
    .bind(t.tenant, me.id).first();
  let out;
  try {
    out = await env.TEAMS_ADMIN.submit({
      action: 'add',
      emails: [email],
      teamId: t.group_id,
      conversationId: t.root_id ? `${t.channel_id};messageid=${t.root_id}` : t.channel_id,
      requester: {
        name: me.name || null, email, aadObjectId: account ? account.user_id : undefined,
      },
      via: 'opspile',
      quiet: true,
      message: `${me.name || email} asked to join from opspile's inbox, to answer a thread there.`,
    });
  } catch (e) {
    console.error(JSON.stringify({ route: 'join', error: e.message }));
    return json({ error: 'admin-bot did not answer: try again' }, 502);
  }
  if (!out || !out.ok) {
    return json({ error: `admin-bot refused it: ${(out && out.error) || 'no answer'}` }, 502);
  }
  const failed = (out.failed || [])[0];
  if (failed) {
    return json({ error: `admin-bot could not file it: ${failed.error}` }, 502);
  }
  if ((out.skipped || []).includes(email)) {
    const listed = await learnMembers(env, t, { ...learn, maxAge: 0 })
      .catch((e) => ({ error: e.message }));
    if (listed.error) {
      console.warn(JSON.stringify({ route: 'join', members: 'teams', error: listed.error }));
    }
    return json({ ok: true, member: true });
  }
  console.log(JSON.stringify({ route: 'join', requested: (out.created || []).length }));
  return json({ ok: true, requested: true });
}
