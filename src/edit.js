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

import { appPostCheck } from './postapp.js';
import { deleteAsApp, editAsApp } from './agent/posting.js';
import { parse } from './channels.js';
import { graphFetch, refusal, throttledRefusal } from './graphretry.js';
import { json } from './http.js';
import { isStaffDomain } from './lookup.js';
import {
  channelPlace, knownMentions, mentionsByName, personalToken, ROOT_ID, slackBlocks, slackText,
  slackWithBlocks, target, TEAMS_EDIT_SCOPE, teamsMessage, threadOf, withTypedBots,
} from './post.js';
import { portalAccount, portalAuthor, portalCall } from './portalsource.js';
import { mentionCandidates } from './profiles.js';
import { segment } from './raw.js';
import { teamsOf } from './shares.js';
import { resolveShortcodes } from './shortcodes.js';
import { accountKey } from './slackapps.js';

/**
 * Editing a sent message from the inbox, the way it was sent (src/post.js, src/postapp.js):
 *
 * - **as the person**, a message they posted, with their own token: Slack `chat.update`
 *   (user scope `chat:write`, which covers their own messages), Teams `PATCH` on the channel
 *   message or reply (delegated `ChannelMessage.ReadWrite`, see TEAMS_EDITS); in the customer
 *   portal, which changes a message for its author (src/portalsource.js). Discord lets only
 *   bots edit through its API: people edit there.
 * - **as the opspile app**, a message the person posted as the app (`app_posts`): Slack
 *   `chat.update` with the bot token, Teams the Bot Connector's update activity, Discord
 *   `PATCH` with the bot. Allowed where the app may post (the "Post messages" switch).
 *
 * Nothing is written here: the edited message comes back through the platform's events, like
 * every other edit, and the inbox shows the new text meanwhile.
 *
 * Deleting one (`remove`, POST /api/delete) goes the same ways: Slack `chat.delete`, Graph's
 * `softDelete` (the same `ChannelMessage.ReadWrite`), the portal's `remove`; as the app, also
 * the Bot Connector's delete activity and Discord's `DELETE`. It may come right after the post,
 * before the message is back: the post's answer, kept under its key (`post_keys`,
 * src/postkeys.js) or in `app_posts`, says whose it is then. The deletion comes back through the
 * platform's events too, and a deleted message stays deleted (src/channels.js).
 */

const MAX_TEXT = 8000;
const MAX_ID = 200;
const SLACK_RECONNECT = ['invalid_auth', 'token_revoked', 'not_authed', 'account_inactive', 'missing_scope'];
const SLACK_SAYS = {
  cant_update_message: 'Slack does not let you edit this message',
  edit_window_closed: 'the workspace no longer lets you edit this message',
  message_not_found: 'Slack no longer has this message',
};
const SLACK_DELETE_SAYS = {
  cant_delete_message: 'Slack does not let you delete this message',
  compliance_exports_prevent_deletion: 'the workspace keeps every message: Slack does not let you delete it',
};

const THREAD = `SELECT t.*, c.group_id FROM threads t LEFT JOIN channels c
  ON c.source = t.source AND c.tenant = t.tenant AND c.channel_id = t.channel_id`;

/** The message's markdown in pile 2, for the mentions it had; '' when it cannot be read. */
async function bodyOf(env, t, id) {
  const obj = env.CHANNELS && t.path ? await env.CHANNELS.get(`${t.path}${segment(id)}.md`) : null;
  const file = obj ? parse(await obj.text()) : null;
  return (file && file.body) || '';
}

/**
 * Whom the edited text mentions: the accounts picked in the inbox (`ids`, as for a reply), and
 * those the message mentioned before, by the `@Name` it showed them as.
 */
async function mentionsFor(env, t, id, ids) {
  const [picked, before] = await Promise.all([
    knownMentions(env, t, ids),
    bodyOf(env, t, id).then((body) => mentionsByName(env, t, mentionCandidates([body]))),
  ]);
  const seen = new Set(picked.map((m) => m.id));
  return [...picked, ...before.filter((m) => !seen.has(m.id))];
}

/**
 * The person's token on thread `t`'s platform, to change a message of theirs with (`verb`, `edit`
 * or `delete`): `{ tok, account }`, or `{ error, status, connect?, reconnect? }`. `authorKey` is
 * the message's author as the inbox has it; undefined while it is not back yet.
 */
async function senderToken(env, me, t, authorKey, verb) {
  // On Slack, the account of the thread's org (src/slackapps.js).
  const account = accountKey(env, t.source, t.tenant);
  const tok = await personalToken(env, me.id, account);
  const name = t.source === 'slack' ? 'Slack' : 'Microsoft';
  if (!tok) {
    return { error: `connect your ${name} account first`, status: 409, connect: account };
  }
  // Posted from the account connected now (a person may have connected another one since).
  if (authorKey !== undefined && authorKey !== `${t.source}:${t.tenant}:${tok.userId}`) {
    return { error: `this message was posted from another ${name} account`, status: 403 };
  }
  if (t.source !== 'teams') {
    return { tok, account };
  }
  if (!tok.scope.split(/[\s,]+/).some((s) => s.endsWith(TEAMS_EDIT_SCOPE))) {
    return env.TEAMS_EDITS
      ? {
        error: `connect Microsoft again to ${verb} (the inbox now asks for ChannelMessage.ReadWrite)`,
        status: 409,
        reconnect: 'teams',
      }
      : { error: `${verb === 'edit' ? 'editing' : 'deleting'} Teams messages is not set up here`, status: 409 };
  }
  if (!t.group_id) {
    return { error: 'the Teams team of this channel is not known yet', status: 409 };
  }
  return { tok, account };
}

/** Graph's channel message `id` of thread `t`: its first message, or a reply to it. */
function graphMessage(t, id) {
  const reply = id === t.root_id ? '' : `/replies/${encodeURIComponent(id)}`;
  return `https://graph.microsoft.com/v1.0/teams/${encodeURIComponent(t.group_id)}`
    + `/channels/${encodeURIComponent(t.channel_id)}/messages/${encodeURIComponent(t.root_id)}${reply}`;
}

/** What Graph's refusal `res` means for the person. */
async function graphRefused(res) {
  const throttled = throttledRefusal(res);
  if (throttled) {
    await res.body?.cancel();
    return throttled;
  }
  const data = await res.json().catch(() => ({}));
  return {
    error: `Teams: ${(data.error && data.error.code) || res.status}`,
    status: 502,
    connect: res.status === 401 ? 'teams' : undefined,
    reconnect: res.status === 403 ? 'teams' : undefined,
  };
}

/** The edit as the person, with their token. `{ ok }` or `{ error, status, connect? }`. */
async function editAsUser(env, me, t, msg, body, ids) {
  if (t.source === 'discord') {
    return { error: 'edit it in Discord: the inbox cannot edit there as you', status: 409 };
  }
  if (t.source === 'portal') {
    // The customer portal changes a message for its author, whom the inbox names.
    if (msg.author_key !== `${t.source}:${t.tenant}:${await portalAccount(me.email)}`) {
      return { error: 'this message was posted by someone else', status: 403 };
    }
    const res = await portalCall(env, 'edit', {
      domain: t.tenant,
      channel: t.channel_id,
      id: msg.id,
      text: body,
      author: await portalAuthor(env, me),
    });
    return res.ok ? { ok: true } : { error: `Portal: ${res.error}`, status: res.status === 409 ? 409 : 502 };
  }
  const { tok, account, ...refused } = await senderToken(env, me, t, msg.author_key ?? null, 'edit');
  if (!tok) {
    return refused;
  }
  const mentions = await withTypedBots(env, t, await mentionsFor(env, t, msg.id, ids), body);
  if (t.source === 'slack') {
    // As a reply goes: a table as a `markdown` block. Without blocks, the `text` replaces the
    // ones the message had.
    const data = await slackWithBlocks(tok.token, 'chat.update', {
      channel: t.channel_id, ts: msg.id, text: slackText(body, mentions),
    }, slackBlocks(body, mentions));
    if (!data.ok) {
      return {
        error: SLACK_SAYS[data.error] || `Slack: ${data.error || data.status}`,
        status: SLACK_SAYS[data.error] ? 409 : 502,
        connect: SLACK_RECONNECT.includes(data.error) ? account : undefined,
      };
    }
    return { ok: true };
  }
  // The same text twice is one edit: asked again while Teams throttles (src/graphretry.js).
  const res = await graphFetch(graphMessage(t, msg.id), {
    method: 'PATCH',
    headers: { authorization: `Bearer ${tok.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(teamsMessage(body, mentions)),
  }, { idempotent: true });
  return res.ok ? { ok: true } : graphRefused(res);
}

/**
 * The deletion as the person, with their token: `{ ok }` or `{ error, status, connect? }`.
 * `authorKey` as for `senderToken`.
 */
async function deleteAsUser(env, me, t, id, authorKey) {
  if (t.source === 'discord') {
    return { error: 'delete it in Discord: the inbox cannot delete there as you', status: 409 };
  }
  if (t.source === 'portal') {
    // The portal deletes a message for its author only, and says so.
    if (authorKey !== undefined
      && authorKey !== `${t.source}:${t.tenant}:${await portalAccount(me.email)}`) {
      return { error: 'this message was posted by someone else', status: 403 };
    }
    const res = await portalCall(env, 'remove', {
      domain: t.tenant, channel: t.channel_id, id, author: await portalAuthor(env, me),
    });
    return res.ok ? { ok: true }
      : { error: `Portal: ${res.error}`, status: [403, 404, 409].includes(res.status) ? res.status : 502 };
  }
  const { tok, account, ...refused } = await senderToken(env, me, t, authorKey, 'delete');
  if (!tok) {
    return refused;
  }
  if (t.source === 'slack') {
    const res = await fetch('https://slack.com/api/chat.delete', {
      method: 'POST',
      headers: { authorization: `Bearer ${tok.token}`, 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ channel: t.channel_id, ts: id }),
    });
    const data = await res.json().catch(() => ({ status: res.status }));
    // Gone already is what was asked for.
    if (!data.ok && data.error !== 'message_not_found') {
      return {
        error: SLACK_DELETE_SAYS[data.error] || `Slack: ${data.error || data.status}`,
        status: SLACK_DELETE_SAYS[data.error] ? 409 : 502,
        connect: SLACK_RECONNECT.includes(data.error) ? account : undefined,
      };
    }
    return { ok: true };
  }
  const res = await graphFetch(`${graphMessage(t, id)}/softDelete`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok.token}` },
  }, { idempotent: true });
  // Gone already (a deletion asked again) is what was asked for.
  return res.ok || res.status === 404 ? { ok: true } : graphRefused(res);
}

/**
 * POST /api/edit `{ thread, id, text, mentions? }`: replaces the text of message `id` in
 * platform thread `thread` (as /api/react names a message), as it was sent: as the signed-in
 * person if they posted it, as the opspile app if they posted it as the app. `mentions` are
 * account ids from /api/mentionable, as for /api/post; emoji `:names:` go as for a reply.
 */
export async function edit(env, me, request, inTeam) {
  const {
    thread: key, id, text, mentions: ids,
  } = request || {};
  const t = key && await env.DB.prepare(`${THREAD} WHERE t.thread = ?`).bind(String(key)).first();
  if (!t || !await inTeam(await teamsOf(env, t), t)) {
    return json({ error: 'not found' }, 404);
  }
  const msg = await env.DB.prepare(`SELECT id, person, author_key, permalink FROM messages
    WHERE thread = ? AND id = ? AND deleted = 0`).bind(t.thread, String(id || '')).first();
  if (!msg) {
    return json({ error: 'not found' }, 404);
  }
  if (!isStaffDomain(env, me.email)) {
    return json({ error: 'only staff can edit' }, 403);
  }
  const typed = String(text || '').trim();
  if (!typed || typed.length > MAX_TEXT) {
    return json({ error: 'write something (up to 8000 characters)' }, 400);
  }
  // Emoji names as the platform knows them, as for a reply (src/shortcodes.js).
  const { text: body } = await resolveShortcodes(env, typed, {
    source: t.source, tenant: t.tenant,
  });
  const app = await env.DB.prepare(`SELECT person FROM app_posts
    WHERE source = ? AND tenant = ? AND channel_id = ? AND id = ?`)
    .bind(t.source, t.tenant, t.channel_id, msg.id).first();
  let done;
  if (app && app.person === me.id) {
    // The app speaks in a channel only where it may post, also to correct itself.
    const check = await appPostCheck(env, t.thread);
    done = check.problem ? { error: check.problem, status: check.status }
      : await editAsApp(env, t, msg, body, await mentionsFor(env, t, msg.id, ids));
    if (done.error && !done.status) {
      done.status = /^too long/.test(done.error) ? 400 : 502;
    }
  } else if (msg.person === me.id) {
    done = await editAsUser(env, me, t, msg, body, ids);
  } else {
    return json({ error: 'you can only edit messages you sent' }, 403);
  }
  if (done.error) {
    return refusal('edit', done);
  }
  const as = app && app.person === me.id ? 'app' : 'user';
  console.log(JSON.stringify({
    route: 'edit', as, platform: t.source, team: t.team,
  }));
  return json({
    ok: true, platform: t.source, id: msg.id, as,
  });
}

/**
 * The platform thread POST /api/delete names: by inbox entry (`thread`), where a reply to the
 * entry goes (`target`); or by `channel` (as `channelPlace` reads it) and `root`, the platform's
 * id of the first message of a thread started from the inbox (without `root`, the message is
 * that first one), which the inbox may not have yet. Null for none. Only its channel counts for
 * a message the inbox has (`recorded`).
 */
async function locate(env, {
  thread: key, channel, root, id,
}) {
  if (key) {
    return target(env, String(key));
  }
  const place = await channelPlace(env, channel);
  const first = String(root ?? id);
  if (!place || !ROOT_ID[place.source]?.test(first)) {
    return null;
  }
  const thread = threadOf(place, first);
  return await env.DB.prepare(`${THREAD} WHERE t.thread = ?`).bind(thread).first()
    || { ...place, thread, root_id: first };
}

/** Message `id` of `t`'s channel as the inbox has it, and as posted as the app: `[msg, app]`. */
function recorded(env, t, id) {
  return Promise.all([
    env.DB.prepare(`SELECT id, thread, person, author_key, permalink, deleted FROM messages
      WHERE source = ? AND tenant = ? AND channel_id = ? AND id = ?`)
      .bind(t.source, t.tenant, t.channel_id, id).first(),
    env.DB.prepare(`SELECT thread, person FROM app_posts
      WHERE source = ? AND tenant = ? AND channel_id = ? AND id = ?`)
      .bind(t.source, t.tenant, t.channel_id, id).first(),
  ]);
}

/**
 * Whether `me` posted message `id` on `t`'s platform from the inbox in the last day, as the
 * answer kept under the post's key says (src/postkeys.js): what says so before the message is
 * back.
 */
async function postedHere(env, me, t, id) {
  return Boolean(await env.DB.prepare(`SELECT 1 AS yes FROM post_keys WHERE person = ?
    AND json_extract(answer, '$.id') = ? AND json_extract(answer, '$.platform') = ?`)
    .bind(me.id, id, t.source).first());
}

/**
 * POST /api/delete `{ thread, id }` or `{ channel, root?, id }` (`locate`): deletes message `id`
 * on its platform, as it was sent, as `edit` changes one: as the signed-in person if they posted
 * it, as the opspile app if they posted it as the app (also where the app may no longer post:
 * that takes nothing back). Also right after the post, before the message is back, which makes
 * it the inbox's undo of a send. A message already deleted is answered as deleted. The deletion
 * comes back through the platform's events.
 */
export async function remove(env, me, request, inTeam) {
  const id = String((request && request.id) || '');
  if (!id || id.length > MAX_ID) {
    return json({ error: 'name the message to delete' }, 400);
  }
  const named = await locate(env, { ...request, id });
  const [msg, app] = named ? await recorded(env, named, id) : [];
  // A message the inbox has is in a thread of its own: that one is asked who may see it, and
  // deleted in, whichever thread of the channel was named. Only one not back yet goes by the name.
  const at = (msg && msg.thread) || (app && app.thread);
  const t = at && at !== named.thread
    ? await env.DB.prepare(`${THREAD} WHERE t.thread = ?`).bind(at).first() : named;
  if (!t || !await inTeam(await teamsOf(env, t), t)) {
    return json({ error: 'not found' }, 404);
  }
  if (!isStaffDomain(env, me.email)) {
    return json({ error: 'only staff can delete' }, 403);
  }
  const as = app && app.person === me.id ? 'app' : 'user';
  // Before it is back (or its author is known), the post's own answer says whose it is.
  const mine = as === 'app' || (msg && msg.person === me.id)
    || (!app && !(msg && msg.person) && await postedHere(env, me, t, id));
  if (!mine) {
    return msg || app ? json({ error: 'you can only delete messages you sent' }, 403)
      : json({ error: 'not found' }, 404);
  }
  const answer = {
    ok: true, platform: t.source, thread: t.thread, id, as,
  };
  if (msg && msg.deleted) {
    return json(answer);
  }
  const done = as === 'app' ? await deleteAsApp(env, t, msg || { id })
    : await deleteAsUser(env, me, t, id, msg ? msg.author_key ?? null : undefined);
  if (done.error) {
    return refusal('delete', done);
  }
  console.log(JSON.stringify({
    route: 'delete', as, platform: t.source, team: t.team, back: Boolean(msg),
  }));
  return json(answer);
}
