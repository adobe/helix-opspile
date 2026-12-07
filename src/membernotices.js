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

import { teamsEventType, teamsUser } from './normalize.js';

/**
 * Who was added to a Teams team or left it, from the notices Teams posts in the team
 * (`membersAddedEventMessageDetail` and its kin), written into `channel_members` before the next
 * listing of the team's members (src/suggest.js `refreshMembers`) shows it. So someone brought
 * into a customer's team to answer a thread can work it from the inbox within seconds
 * (src/shares.js `inChannelMembers`), not only after the next listing, which can be a week away.
 * A team none of whose standard channels was ever listed has no rows to write the change into: a
 * notice that someone was added lists it at once instead, in a job of its own
 * (`takeMemberNotice`, src/suggest.js `listNoticedTeam`).
 * docs/STATE-MACHINES.md, "Channel member list"; docs/models/ChannelMembers.tla.
 *
 * Each user's latest notice in each team is kept (`member_notices`, migration 0129). A notice and
 * a listing each leave a channel's members the same way, whichever is written last: the listing
 * that began at `members_from`, with the notices posted no earlier than `NOTICE_GRACE_MS` before
 * that laid over it. Graph lists a change a while after its notice, so the notices in that window
 * take precedence over the list. An older notice does not: the listing is newer than it, and also
 * shows changes that no notice announced. A notice delivered again, late or out of order changes
 * nothing that a newer one said.
 *
 * Teams only: a Slack `channel_join` mentions whoever joined, which puts the channel in their
 * personal view, and nothing lists Discord's or the portal's members.
 */

/** How long after a notice a listing may still not show what it said. */
export const NOTICE_GRACE_MS = 5 * 60 * 1000;

const ADDED = {
  membersAdded: 1, membersJoined: 1, membersDeleted: 0, membersLeft: 0,
};

/** The most users a notice is taken for. */
const MAX_USERS = 50;

/**
 * What a Teams message says about its team's members: `{ added, users, at }` (`users` as
 * `{ id, displayName, tenantId }`; `at` when it was posted, ISO), or null when it says nothing.
 */
export function memberNotice(message) {
  if (!message || message.source !== 'teams' || message.format !== 'teams-event') {
    return null;
  }
  const type = teamsEventType(message.event);
  const at = Date.parse(message.at);
  const members = (message.event && message.event.members) || [];
  const users = [...new Map(members.map(teamsUser).filter((u) => u && u.id)
    .map((u) => [String(u.id), u])).values()].slice(0, MAX_USERS);
  if (!Object.hasOwn(ADDED, type) || !Number.isFinite(at) || !users.length) {
    return null;
  }
  return { added: ADDED[type], users, at: new Date(at).toISOString() };
}

/** How long after a notice of someone added it still asks for its team to be listed. */
export const LIST_WITHIN_MS = 24 * 60 * 60 * 1000;

/**
 * Whether Teams message `message` asks for its team's members to be listed now (src/suggest.js
 * `listNoticedTeam`, which lists them only if the team was never listed): a notice that someone
 * was added, posted no more than `LIST_WITHIN_MS` before `now` (ms), so that a replay or a
 * catch-up of old notices asks Graph nothing. A notice that someone left asks nothing: a team
 * never listed has no rows to take them out of.
 */
export function asksListing(message, now = Date.now()) {
  const notice = memberNotice(message);
  return Boolean(notice && notice.added && now - Date.parse(notice.at) < LIST_WITHIN_MS);
}

/** `strftime` modifier: `NOTICE_GRACE_MS` before a time. */
const GRACE = `-${NOTICE_GRACE_MS / 1000} seconds`;

// User ?3's latest notice in the team, if it is no older than GRACE (?4) before the listing that
// channel c holds.
const NOTICED = `channels c JOIN member_notices n ON n.source = c.source AND n.tenant = c.tenant
    AND n.group_id = c.group_id AND n.user_id = ?3
    AND n.at >= strftime('%Y-%m-%dT%H:%M:%fZ', c.members_from, ?4)`;
// The listed standard channels of team ?2 in tenant ?1: a private or shared channel's members are
// its own, not the team's.
const LISTED = `c.source = 'teams' AND c.tenant = ?1 AND c.group_id = ?2
    AND c.membership = 'standard' AND c.members_from IS NOT NULL`;

/**
 * Records a Teams notice of channel `channel` (src/lookup.js `getChannel`) that its team's members
 * changed, and writes the change into the team's listed standard channels; one batch, which a
 * redelivery runs again without changing anything. Only a notice of a standard channel is taken: a
 * private or shared channel's is about that channel's own members. `processKey` looks the channel
 * up again for a notice (src/normalizer.js), so its kind is known unless that lookup failed, and a
 * notice of a channel of no known kind is not taken either. Returns how many users it named.
 * Their accounts, which say whose they are (src/shares.js `inChannelMembers`), are looked up as the
 * notice is written into the thread (src/normalizer.js `teamsEventMarkdown`); a member's row has
 * their mail address if their account had it already.
 */
export async function recordMemberNotice(env, message, channel) {
  const notice = memberNotice(message);
  const group = channel && channel.groupId;
  if (!notice || !group || channel.membership !== 'standard') {
    return 0;
  }
  const stmts = [];
  for (const u of notice.users) {
    const args = [message.tenant, group, String(u.id)];
    stmts.push(
      env.DB.prepare(`INSERT INTO member_notices (source, tenant, group_id, user_id, added, at)
        VALUES ('teams', ?1, ?2, ?3, ?4, ?5)
        ON CONFLICT (source, tenant, group_id, user_id) DO UPDATE
          SET added = excluded.added, at = excluded.at WHERE excluded.at > member_notices.at`)
        .bind(...args, notice.added, notice.at),
      // The latest notice, not this one: an older one delivered late writes what the newer said.
      env.DB.prepare(`DELETE FROM channel_members WHERE source = 'teams' AND tenant = ?1
        AND user_id = ?3 AND channel_id IN (
          SELECT c.channel_id FROM ${NOTICED} WHERE ${LISTED} AND n.added = 0)`)
        .bind(...args, GRACE),
      env.DB.prepare(`INSERT OR IGNORE INTO channel_members
          (source, tenant, channel_id, user_id, email, name)
        SELECT c.source, c.tenant, c.channel_id, n.user_id, i.email, i.name FROM ${NOTICED}
          LEFT JOIN identities i ON i.source = n.source AND i.tenant = n.tenant
            AND i.user_id = n.user_id
        WHERE ${LISTED} AND n.added = 1`)
        .bind(...args, GRACE),
    );
  }
  await env.DB.batch(stmts);
  return notice.users.length;
}

/**
 * A Teams message `message` of channel `channel` as processKey takes it (src/normalizer.js):
 * its notice of who was added or left recorded (`recordMemberNotice`), and if it asks for its team
 * to be listed (`asksListing`; not an imported one's), a `{ members }` job sent that lists it if
 * none of its standard channels was ever listed (src/suggest.js `listNoticedTeam`). The notice is
 * stored first, so the listing lays it over what Graph lists. A message delivered again sends the
 * job again, which finds the team listed. Returns how many users the notice named.
 */
export async function takeMemberNotice(env, message, channel, {
  imported = false, now = Date.now(),
} = {}) {
  const taken = await recordMemberNotice(env, message, channel);
  if (taken && !imported && asksListing(message, now)) {
    await env.NORMALIZE.send({ members: { tenant: message.tenant, channelId: message.channelId } });
  }
  return taken;
}

/**
 * What a listing of channel `ch` (a `channels` row) that began at `now` (ms) adds after it writes
 * the members it listed, in the same batch: the notices of its team posted no earlier than
 * `NOTICE_GRACE_MS` before that, which the list may not show yet. Nothing for a channel but a
 * Teams team's standard one (a private or shared channel's members are not its team's).
 */
export function overlayNotices(env, ch, now) {
  if (ch.source !== 'teams' || !ch.group_id || ch.membership !== 'standard') {
    return [];
  }
  const since = new Date(now - NOTICE_GRACE_MS).toISOString();
  const args = [ch.tenant, ch.group_id, ch.channel_id, since];
  return [
    env.DB.prepare(`DELETE FROM channel_members
      WHERE source = 'teams' AND tenant = ?1 AND channel_id = ?3 AND user_id IN (
        SELECT user_id FROM member_notices
        WHERE source = 'teams' AND tenant = ?1 AND group_id = ?2 AND added = 0 AND at >= ?4)`)
      .bind(...args),
    env.DB.prepare(`INSERT OR IGNORE INTO channel_members
        (source, tenant, channel_id, user_id, email, name)
      SELECT n.source, n.tenant, ?3, n.user_id, i.email, i.name FROM member_notices n
        LEFT JOIN identities i ON i.source = n.source AND i.tenant = n.tenant
          AND i.user_id = n.user_id
      WHERE n.source = 'teams' AND n.tenant = ?1 AND n.group_id = ?2 AND n.added = 1
        AND n.at >= ?4`)
      .bind(...args),
  ];
}
