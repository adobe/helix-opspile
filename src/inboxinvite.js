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

import { isStaffDomain } from './lookup.js';

/**
 * Inviting someone to the inbox: an Adobe person who does not use it gets an "Invite" on both
 * their cards (ui/person.js `Person.invite`: the inbox's profile card, src/person.js, and a
 * member's card on their team's overview, src/teamprofile.js). It opens a Slack DM with them, in
 * a new tab, and copies a message to paste there (Slack has no way to fill one in).
 *
 * Someone uses the inbox once it kept something of theirs (USES_INBOX): a thread they opened there
 * (`watermarks.via = 'open'`, as src/quiet.js has it), a post from it (`app_posts`), their
 * settings, a platform account they linked (`user_tokens`) or an MCP client they signed in
 * (`oauth_tokens`). The DM is the address Slack opens one at (`slackDm`), from their Slack account,
 * in an org the viewer is in too where they have one. No mail address leaves here.
 */

/** SQL: whether the person `person` (SQL of their id) uses the inbox. */
export const USES_INBOX = (person) => `(EXISTS (SELECT 1 FROM watermarks w
      WHERE w.person = ${person} AND w.via = 'open')
    OR EXISTS (SELECT 1 FROM app_posts a WHERE a.person = ${person})
    OR EXISTS (SELECT 1 FROM person_settings s WHERE s.person = ${person})
    OR EXISTS (SELECT 1 FROM user_tokens u WHERE u.person = ${person})
    OR EXISTS (SELECT 1 FROM oauth_tokens o WHERE o.person = ${person}))`;

const SLACK_USER = /^[UW][A-Z0-9]+$/;
const SLACK_TEAM = /^T[A-Z0-9]+$/;

/**
 * The address that opens a Slack DM with `user` (Slack's `app_redirect`), in workspace `team`
 * where it is one (`T…`): an Enterprise Grid org's id (`E…`) is none, and Slack picks then.
 * Null for an id that is no Slack user's.
 */
export function slackDm(user, team = null) {
  if (!SLACK_USER.test(String(user || ''))) {
    return null;
  }
  const q = new URLSearchParams({ channel: user });
  if (SLACK_TEAM.test(String(team || ''))) {
    q.set('team', team);
  }
  return `https://slack.com/app_redirect?${q}`;
}

/**
 * Of the people `ids`, those `me` may invite: Adobe's who do not use the inbox and have a Slack
 * account, none of them `me`. A Map of id to `{ slack }`, the DM's address. Nobody while viewing as
 * someone else, whose invitations they are not.
 */
export async function invitable(env, me, ids) {
  const wanted = [...new Set((ids || []).map(Number).filter(Boolean))];
  if (!me || me.readonly || !wanted.length) {
    return new Map();
  }
  // Their Slack accounts, an org's the viewer is in too first, then a member's before a guest's,
  // the newest first; the viewer's workspace there, which the DM opens in. Where neither has one
  // (an Enterprise Grid org's app sees `user_team` as the org's `E…` id), the workspace most of
  // the org's channels live in, where the people reading the inbox are (src/lookup.js
  // `homeTeam`): without one Slack picks a workspace of another org, which has no such user.
  const { results } = await env.DB.prepare(`SELECT p.id, p.email, p.staff, i.user_id, i.home,
      i.tenant, (SELECT v.home FROM identities v JOIN people vp ON vp.id = v.person
        WHERE v.source = 'slack' AND v.tenant = i.tenant AND v.kind = 'person'
          AND (vp.id = ?2 OR vp.email = ?3)
        ORDER BY v.fetched_at DESC LIMIT 1) AS mine,
      (SELECT c.group_id FROM channels c WHERE c.source = 'slack' AND c.tenant = i.tenant
        AND c.group_id LIKE 'T%' GROUP BY c.group_id
        ORDER BY count(*) DESC, c.group_id LIMIT 1) AS main
    FROM people p JOIN identities i ON i.person = p.id AND i.source = 'slack' AND i.kind = 'person'
    WHERE p.id IN (SELECT value FROM json_each(?1)) AND NOT ${USES_INBOX('p.id')}
    ORDER BY p.id, mine IS NULL, COALESCE(i.guest, 0), i.fetched_at DESC`)
    .bind(JSON.stringify(wanted), me.id ?? null, me.email ?? null).all();
  const out = new Map();
  for (const r of results || []) {
    const self = r.id === me.id || (me.email && String(r.email || '').toLowerCase()
      === String(me.email).toLowerCase());
    const team = [r.mine, r.home, r.main, r.tenant].find((t) => SLACK_TEAM.test(String(t || '')));
    const slack = slackDm(r.user_id, team);
    if (slack && !out.has(r.id) && !self && (r.staff || isStaffDomain(env, r.email))) {
      out.set(r.id, { slack });
    }
  }
  return out;
}
