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
  FILES_SCOPE, checkFiles, hasScope, personRule, slackUnsure, slackUpload, teamsAttachments,
} from './attach.js';
import {
  CHANNEL_PEOPLE, kept, keptAccounts, placeArgs,
} from './accounts.js';
import { inboxHref } from './address.js';
import { DEFAULT_ADMIN_BOT, adminBotName } from './adminbot.js';
import { graphFetch, refusal, throttledRefusal } from './graphretry.js';
import { json } from './http.js';
import { messageKey, putRaw } from './raw.js';
import { inviteAuthor, invitedFields, inviteMentioned } from './invite.js';
import { getIdentity, isStaffDomain } from './lookup.js';
import { threadExperts } from './expertise.js';
import { suggestMentions } from './mention-match.js';
import { withoutPlaceholders } from './markdown.js';
import { holdAt, markdownToMrkdwn } from './mrkdwn.js';
import { commonMarkText, readMarkdown } from './mdast.js';
import { personNameKey } from './personname.js';
import { mentionCandidates, mentionRuns } from './profiles.js';
import {
  inPersonalView, personalChannels, sharesByChannel, teamsOf,
} from './shares.js';
import { MAX_MEMBERS_LISTED, refreshMembers } from './suggest.js';
import { MESSAGE_ID } from './portal/ids.js';
import {
  portalAuthor, portalBound, portalCall, portalUpload,
} from './portalsource.js';
import { resolveShortcodes } from './shortcodes.js';
import {
  accountKey, slackAppNamed, slackApps,
} from './slackapps.js';
import { messageHtml } from './ui-markdown.js';

/**
 * Replying from the inbox, as the person who writes, never as a bot. Each person connects
 * their own Slack and Microsoft accounts once (OAuth); the tokens are stored encrypted with
 * TOKEN_KEY and are only used to post the replies and reactions the person makes in the inbox.
 *
 * Slack: user scopes `chat:write` and `reactions:write`. Teams: delegated
 * `ChannelMessage.Send`, which covers replies and setReaction/unsetReaction on channel
 * messages (+ offline_access for a refresh token), redeemed server-side with the Entra app's
 * secret. Discord: `identify` only, to link the account to the person (see DISCORD_SCOPE).
 */

export const SLACK_SCOPE = 'chat:write,reactions:write';
// Discord: only who the person is (their user id), so their posts and reactions count as
// theirs. Discord lets only bots post through its API, so opspile does not reply there.
const DISCORD_SCOPE = 'identify';
const TEAMS_SCOPE = 'offline_access https://graph.microsoft.com/ChannelMessage.Send https://graph.microsoft.com/User.Read';
// Editing one's own Teams messages needs `ChannelMessage.ReadWrite`, which takes the tenant's
// admin consent; it is asked for once TEAMS_EDITS says the tenant has given it.
export const TEAMS_EDIT_SCOPE = 'ChannelMessage.ReadWrite';
// Attaching files asks for more, once, when the person first wants to (`?files=1`): Slack's
// `files:write`, and on Microsoft access to the channels' SharePoint files (images go inline
// without it). Tokens keep what was granted; a Microsoft token is refreshed with it.
const slackScope = (files) => (files ? `${SLACK_SCOPE},${FILES_SCOPE.slack}` : SLACK_SCOPE);
const teamsScope = (env, files = false) => [
  TEAMS_SCOPE,
  ...(env.TEAMS_EDITS ? [`https://graph.microsoft.com/${TEAMS_EDIT_SCOPE}`] : []),
  ...(files ? [`https://graph.microsoft.com/${FILES_SCOPE.teams}`] : []),
].join(' ');
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_TEXT = 8000;

const enc = new TextEncoder();
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function aesKey(env) {
  if (!env.TOKEN_KEY) {
    throw new Error('TOKEN_KEY is not set');
  }
  return crypto.subtle.importKey('raw', unb64u(env.TOKEN_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function seal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), enc.encode(text));
  return b64u([...iv, ...new Uint8Array(ct)]);
}

export async function unseal(env, sealed) {
  const bytes = unb64u(sealed);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.slice(0, 12) },
    await aesKey(env),
    bytes.slice(12),
  );
  return new TextDecoder().decode(pt);
}

async function hmac(env, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    unb64u(env.TOKEN_KEY),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return b64u(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

/**
 * OAuth state: who started the sign-in, for which platform, until when (and `f`: with file
 * access). Signed.
 */
export async function makeState(env, person, platform, now = Date.now(), extra = {}) {
  const claims = {
    p: person, pl: platform, exp: now + STATE_TTL_MS, ...extra,
  };
  const body = b64u(enc.encode(JSON.stringify(claims)));
  return `${body}.${await hmac(env, body)}`;
}

/** The claims of a state that is signed, the person's, for `platform` and fresh; else null. */
export async function stateClaims(env, state, person, platform, now = Date.now()) {
  const [body, sig] = String(state || '').split('.');
  if (!body || !sig || sig !== await hmac(env, body)) {
    return null;
  }
  const s = JSON.parse(new TextDecoder().decode(unb64u(body)));
  return s.p === person && s.pl === platform && s.exp > now ? s : null;
}

export async function checkState(env, state, person, platform, now = Date.now()) {
  return Boolean(await stateClaims(env, state, person, platform, now));
}

const origin = (env) => String(env.PUBLIC_ORIGIN || '').replace(/\/+$/, '');
const redirectUri = (env, platform) => `${origin(env)}/api/auth/${platform}/callback`;

async function saveToken(env, person, platform, t) {
  await env.DB.prepare(`INSERT INTO user_tokens (person, platform, user_id, access_token,
      refresh_token, expires_at, scope, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (person, platform) DO UPDATE SET user_id = excluded.user_id,
      access_token = excluded.access_token, refresh_token = excluded.refresh_token,
      expires_at = excluded.expires_at, scope = excluded.scope, updated_at = excluded.updated_at`)
    .bind(
      person,
      platform,
      t.userId,
      await seal(env, t.access),
      t.refresh ? await seal(env, t.refresh) : null,
      t.expiresIn ? new Date(Date.now() + (t.expiresIn - 60) * 1000).toISOString() : null,
      t.scope || null,
      new Date().toISOString(),
    )
    .run();
}

/**
 * The customer portal among a person's platforms, where its Worker is bound: nobody connects an
 * account for it, and the portal takes the inbox's word for who posts, reacts or edits.
 */
const portalOn = (env) => (portalBound(env) ? { portal: true } : {});

/**
 * What `has` says of the person's account in the org of each Slack app but the first, by its
 * key (`slack:<name>`, src/slackapps.js); the first's is `slack`, as before there were others.
 */
const otherSlack = (env, has) => Object.fromEntries(slackApps(env).slice(1)
  .map((a) => [a.key, has(a.key)]));

/**
 * For the inbox: the tenants of the Slack apps but the first, each with its app's key, which
 * `connected`, `react`, `edit` and `attach` of `/api/me` are keyed by for its threads (every
 * other tenant's are `slack`).
 */
export const slackAccounts = (env) => Object.fromEntries(slackApps(env).slice(1)
  .flatMap((a) => a.tenants.map((t) => [t, a.key])));

/**
 * Whether the person's tokens may react: Slack tokens from before `reactions:write` was
 * asked for may not (they need to connect again); `ChannelMessage.Send` already may.
 */
export async function reactable(env, person) {
  const { results } = await env.DB.prepare('SELECT platform, scope FROM user_tokens WHERE person = ?')
    .bind(person).all();
  const by = new Map((results || []).map((r) => [r.platform, String(r.scope || '')]));
  const slack = (k) => by.has(k) && by.get(k).split(/[\s,]+/).includes('reactions:write');
  return {
    slack: slack('slack'),
    ...otherSlack(env, slack),
    teams: by.has('teams'),
    discord: false,
    ...portalOn(env),
  };
}

const scopes = (scope) => String(scope || '').split(/[\s,]+/);

/**
 * Whether the person's tokens may edit their own messages: `true`, `'reconnect'` (the
 * deployment asks for the scope now, their token is from before), or false. Slack's
 * `chat:write` already may (`chat.update`); Teams needs `ChannelMessage.ReadWrite`
 * (TEAMS_EDITS); Discord lets only bots edit through its API.
 */
export async function editable(env, person) {
  const { results } = await env.DB.prepare('SELECT platform, scope FROM user_tokens WHERE person = ?')
    .bind(person).all();
  const by = new Map((results || []).map((r) => [r.platform, r.scope]));
  let teams = false;
  if (by.has('teams')) {
    if (scopes(by.get('teams')).some((s) => s.endsWith(TEAMS_EDIT_SCOPE))) {
      teams = true;
    } else if (env.TEAMS_EDITS) {
      teams = 'reconnect';
    }
  }
  return {
    slack: by.has('slack'),
    ...otherSlack(env, (k) => by.has(k)),
    teams,
    discord: false,
    ...portalOn(env),
  };
}

/**
 * What the person's replies may carry on each platform they connected (src/attach.js): the
 * rule for their token's scopes, e.g. none on Slack until they connect again with
 * `files:write`.
 */
export async function attachable(env, person) {
  const { results } = await env.DB.prepare('SELECT platform, scope FROM user_tokens WHERE person = ?')
    .bind(person).all();
  return {
    ...Object.fromEntries((results || []).filter((r) => r.platform !== 'discord')
      .map((r) => [r.platform, personRule(r.platform, r.scope)])),
    ...(portalBound(env) ? { portal: personRule('portal') } : {}),
  };
}

/**
 * Whether the inbox can send in a source's threads at all in this deployment, and how: `person`
 * (Slack and Teams, as the person through their connected account, which is per person: see
 * `connections`), `portal` (through the portal's Worker, where it is bound) or null (Discord
 * never, an unbound portal not at all).
 */
export function sendPath(env, source) {
  if (source === 'portal') {
    return portalBound(env) ? 'portal' : null;
  }
  return source === 'slack' || source === 'teams' ? 'person' : null;
}

export async function connections(env, person) {
  const { results } = await env.DB.prepare('SELECT platform FROM user_tokens WHERE person = ?')
    .bind(person).all();
  const set = new Set((results || []).map((r) => r.platform));
  return {
    slack: set.has('slack'),
    ...otherSlack(env, (k) => set.has(k)),
    teams: set.has('teams'),
    discord: set.has('discord'),
    ...portalOn(env),
  };
}

/**
 * GET /api/auth/<platform>/start: off to the platform's consent screen; `files` asks for file
 * uploads as well. On Slack, `app` names the Slack app (src/slackapps.js; none: the first) whose
 * org the account is of; every app returns to the same callback, which the state tells which.
 */
export async function startAuth(env, me, platform, { files = false, app: name = '' } = {}) {
  const app = platform === 'slack' ? slackAppNamed(env, name) : null;
  if (platform === 'slack' && (!app || !app.clientId)) {
    return json({ error: 'no such Slack app here' }, 404);
  }
  const state = await makeState(env, me.id, platform, Date.now(), {
    ...(files ? { f: 1 } : {}), ...(app && app.name ? { a: app.name } : {}),
  });
  let url;
  if (platform === 'slack') {
    url = new URL('https://slack.com/oauth/v2/authorize');
    url.search = new URLSearchParams({
      client_id: app.clientId,
      user_scope: slackScope(files),
      redirect_uri: redirectUri(env, 'slack'),
      state,
    });
  } else if (platform === 'discord') {
    url = new URL('https://discord.com/oauth2/authorize');
    url.search = new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID,
      response_type: 'code',
      redirect_uri: redirectUri(env, 'discord'),
      scope: DISCORD_SCOPE,
      prompt: 'none',
      state,
    });
  } else {
    url = new URL(`https://login.microsoftonline.com/${env.MS_TENANT_ID}/oauth2/v2.0/authorize`);
    url.search = new URLSearchParams({
      client_id: env.MS_CLIENT_ID,
      response_type: 'code',
      response_mode: 'query',
      redirect_uri: redirectUri(env, 'teams'),
      scope: teamsScope(env, files),
      login_hint: me.email,
      state,
    });
  }
  return Response.redirect(url.toString(), 302);
}

const sameEmail = (a, b) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

async function slackCallback(env, me, code, claims) {
  // The app the sign-in began with (the state says), whose org the account is of.
  const app = slackAppNamed(env, (claims && claims.a) || '');
  if (!app) {
    throw new Error('that Slack app is not set up here any more');
  }
  const res = await fetch('https://slack.com/api/oauth.v2.access', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: app.clientId,
      client_secret: app.clientSecret,
      code,
      redirect_uri: redirectUri(env, 'slack'),
    }),
  });
  const data = await res.json();
  const user = data.authed_user || {};
  if (!data.ok || !user.access_token) {
    throw new Error(`slack: ${data.error || 'no user token'}`);
  }
  const tenant = (data.enterprise && data.enterprise.id) || (data.team && data.team.id);
  const identity = await getIdentity(env, { source: 'slack', tenant, userId: user.id });
  // The account must be the signed-in person's: the same D1 person, or the same email.
  if (identity.person !== me.id && !sameEmail(identity.email, me.email)) {
    throw new Error('that Slack account belongs to someone else');
  }
  await saveToken(env, me.id, app.key, {
    userId: user.id,
    access: user.access_token,
    refresh: user.refresh_token,
    expiresIn: user.expires_in,
    scope: user.scope,
  });
}

async function msToken(env, params, scope = teamsScope(env)) {
  const res = await fetch(`https://login.microsoftonline.com/${env.MS_TENANT_ID}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: env.MS_CLIENT_ID,
      client_secret: env.MS_CLIENT_SECRET,
      scope,
      ...params,
    }),
  });
  const data = await res.json();
  if (!data.access_token) {
    throw new Error(`microsoft: ${data.error || res.status}`);
  }
  return data;
}

async function teamsCallback(env, me, code, claims) {
  const data = await msToken(env, {
    grant_type: 'authorization_code', code, redirect_uri: redirectUri(env, 'teams'),
  }, teamsScope(env, Boolean(claims && claims.f)));
  const select = 'id,mail,userPrincipalName,otherMails';
  const meRes = await graphFetch(`https://graph.microsoft.com/v1.0/me?$select=${select}`, {
    headers: { authorization: `Bearer ${data.access_token}` },
  });
  const who = await meRes.json();
  const emails = [who.mail, ...(who.otherMails || [])].filter(Boolean);
  const identity = await getIdentity(env, { source: 'teams', tenant: env.MS_TENANT_ID, userId: who.id });
  if (identity.person !== me.id && !emails.some((e) => sameEmail(e, me.email))) {
    throw new Error('that Microsoft account belongs to someone else');
  }
  await saveToken(env, me.id, 'teams', {
    userId: who.id,
    access: data.access_token,
    refresh: data.refresh_token,
    expiresIn: data.expires_in,
    scope: data.scope,
  });
}

/**
 * Links a Discord account to the person: its identity in every guild opspile reads, and the
 * messages it already posted (their author is now known to be this person).
 */
export async function linkDiscord(env, me, userId) {
  const guilds = String(env.DISCORD_GUILDS || '').split(',').map((g) => g.trim()).filter(Boolean);
  const taken = await env.DB.prepare(`SELECT person FROM identities WHERE source = 'discord'
    AND user_id = ? AND person IS NOT NULL AND person != ? LIMIT 1`).bind(userId, me.id).first();
  if (taken) {
    throw new Error('that Discord account belongs to someone else');
  }
  const person = await env.DB.prepare('SELECT staff FROM people WHERE id = ?').bind(me.id).first();
  for (const guild of guilds) {
    // A new row is stale at once, so the next lookup fills in the name and avatar.
    // eslint-disable-next-line no-await-in-loop
    await env.DB.prepare(`INSERT INTO identities (source, tenant, user_id, kind, person, fetched_at)
        VALUES ('discord', ?, ?, 'person', ?, ?)
      ON CONFLICT (source, tenant, user_id) DO UPDATE SET person = excluded.person`)
      .bind(guild, userId, me.id, new Date(0).toISOString()).run();
    // eslint-disable-next-line no-await-in-loop
    await env.DB.prepare(`UPDATE messages SET person = ?, staff = MAX(staff, ?)
      WHERE author_key = ?`).bind(me.id, person && person.staff ? 1 : 0, `discord:${guild}:${userId}`).run();
  }
}

async function discordCallback(env, me, code) {
  const res = await fetch('https://discord.com/api/v10/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID,
      client_secret: env.DISCORD_CLIENT_SECRET,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri(env, 'discord'),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.access_token) {
    throw new Error(`discord: ${data.error || res.status}`);
  }
  const who = await (await fetch('https://discord.com/api/v10/users/@me', {
    headers: { authorization: `Bearer ${data.access_token}` },
  })).json();
  if (!who || !who.id) {
    throw new Error('discord: no account');
  }
  await linkDiscord(env, me, who.id);
  await saveToken(env, me.id, 'discord', {
    userId: who.id,
    access: data.access_token,
    expiresIn: data.expires_in,
    scope: data.scope,
  });
}

const CALLBACK = { slack: slackCallback, teams: teamsCallback, discord: discordCallback };

/** GET /api/auth/<platform>/callback: store the token, back to the inbox. */
export async function finishAuth(env, me, platform, url) {
  const back = new URL(`${origin(env)}${inboxHref()}`);
  try {
    if (url.searchParams.get('error')) {
      throw new Error(url.searchParams.get('error_description') || url.searchParams.get('error'));
    }
    const claims = await stateClaims(env, url.searchParams.get('state'), me.id, platform);
    if (!claims) {
      throw new Error('sign-in expired, please try again');
    }
    const code = url.searchParams.get('code');
    await CALLBACK[platform](env, me, code, claims);
    back.searchParams.set('connected', platform);
  } catch (e) {
    back.searchParams.set('connect_error', e.message.slice(0, 200));
  }
  return Response.redirect(back.toString(), 302);
}

/**
 * The person's token for a platform, refreshed if it has expired: `{ token, userId, scope }`,
 * or null when they have not connected (or a Slack token expired, or the platform no longer
 * accepts a refresh token, which ends the connection). A failure that may pass throws.
 */
export async function personalToken(env, person, platform) {
  const row = await env.DB.prepare('SELECT * FROM user_tokens WHERE person = ? AND platform = ?')
    .bind(person, platform).first();
  if (!row) {
    return null;
  }
  if (!row.expires_at || Date.parse(row.expires_at) > Date.now()) {
    return { token: await unseal(env, row.access_token), userId: row.user_id, scope: row.scope || '' };
  }
  if (!row.refresh_token || platform !== 'teams') {
    return null;
  }
  const refresh = { grant_type: 'refresh_token', refresh_token: await unseal(env, row.refresh_token) };
  // Asking for the edit scope on refresh upgrades a token from before it; a token with access
  // to the channel files keeps it. Where the tenant (or the person) has not consented to
  // either after all, the token is refreshed without it, so replies keep working.
  const files = hasScope(row.scope, FILES_SCOPE.teams);
  const tries = [...new Set([
    teamsScope(env, files), teamsScope({}, files), teamsScope(env), TEAMS_SCOPE,
  ])];
  let data;
  for (const [i, scope] of tries.entries()) {
    try {
      // eslint-disable-next-line no-await-in-loop
      data = await msToken(env, refresh, scope);
      break;
    } catch (e) {
      // One scope may just be without consent: it takes every one of them refusing.
      if (i === tries.length - 1) {
        if (!/invalid_grant/.test(e.message)) {
          throw e;
        }
        // The sign-in is over: revoked, or too old. Not connected any more, so that the page
        // offers to connect again, unless someone did meanwhile.
        // eslint-disable-next-line no-await-in-loop
        await env.DB.prepare(`DELETE FROM user_tokens WHERE person = ? AND platform = ?
          AND updated_at = ?`).bind(person, platform, row.updated_at).run();
        return null;
      }
    }
  }
  await saveToken(env, person, platform, {
    userId: row.user_id,
    access: data.access_token,
    refresh: data.refresh_token || await unseal(env, row.refresh_token),
    expiresIn: data.expires_in,
    scope: data.scope,
  });
  return { token: data.access_token, userId: row.user_id, scope: data.scope || row.scope || '' };
}

const htmlEscape = (s) => s.replace(/[&<>"]/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
}[c]));
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const MAX_MENTIONS = 20;

/**
 * The reply split into text and mentions: every `@Name` of a mentioned account becomes a
 * mention part, longest names first so that "@Ada Lovelace" wins over "@Ada". A converter's
 * placeholders (src/markdown.js `withoutPlaceholders`) are no text of a reply: they go.
 *
 * @param {string} text
 * @param {{ id: string, name: string }[]} mentions
 * @returns {(string|{ id: string, name: string })[]}
 */
export function splitMentions(text, mentions) {
  const body = withoutPlaceholders(text);
  const named = mentions.filter((m) => m.name).sort((a, b) => b.name.length - a.name.length);
  if (!named.length) {
    return [body];
  }
  const re = new RegExp(`@(${named.map((m) => reEscape(m.name)).join('|')})(?![\\p{L}\\p{N}_])`, 'gu');
  const parts = [];
  let last = 0;
  for (const match of body.matchAll(re)) {
    parts.push(body.slice(last, match.index));
    parts.push(named.find((m) => m.name === match[1]));
    last = match.index + match[0].length;
  }
  parts.push(body.slice(last));
  return parts.filter((p) => p !== '');
}

/**
 * Slack `text` from a Markdown reply: in mrkdwn (src/mrkdwn.js), mentions as `<@U…>`, so
 * the person is notified; in a link's label, where Slack takes no mention, as `@Name`.
 */
export function slackText(body, mentions = []) {
  const held = [];
  const hold = (p) => holdAt(held.push({ mrkdwn: `<@${p.id}>`, label: `@${p.name}` }) - 1);
  const marked = splitMentions(body, mentions)
    .map((p) => (typeof p === 'string' ? p : hold(p)))
    .join('');
  return markdownToMrkdwn(marked, held);
}

/** `body` with each `@Name` of a mentioned account as `mark(account)` writes it. */
const markMentions = (body, mentions, mark) => splitMentions(body, mentions)
  .map((p) => (typeof p === 'string' ? p : mark(p))).join('');

/**
 * The Markdown of a Slack `markdown` block (posts as the opspile app): mentions as `<@U…>`,
 * which the block keeps as mentions.
 */
export const slackMarkdown = (body, mentions = []) => markMentions(body, mentions, (p) => `<@${p.id}>`);

/** Whether a markdown tree has a table anywhere (in a list item or a quote too). */
const hasTable = (node) => node.type === 'table' || (node.children || []).some(hasTable);

/**
 * The `blocks` of a person's Slack post or edit: a reply with a table is a `markdown` block,
 * which Slack renders itself, tables too, where mrkdwn has none (the `text` keeps its pipes);
 * any other reply has none, and its mrkdwn `text` is the message. Undefined for none.
 */
export function slackBlocks(body, mentions = []) {
  return hasTable(readMarkdown(body))
    ? [{ type: 'markdown', text: slackMarkdown(body, mentions) }] : undefined;
}

/** Slack refusing the blocks of a message, which it takes as text alone. */
export const SLACK_BLOCKS_REFUSED = [
  'invalid_blocks', 'invalid_blocks_format', 'msg_blocks_too_long', 'block_mismatch',
];

/**
 * Calls Slack `method` with `payload` and its `blocks` (src/post.js `slackBlocks`); when Slack
 * refuses those, which posts nothing, once more as `text` alone. Slack's answer, as JSON, or
 * `{ status }` when it gave none.
 */
export async function slackWithBlocks(token, method, payload, blocks) {
  const call = async (b) => {
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ ...payload, ...(b ? { blocks: b } : {}) }),
    });
    return res.json().catch(() => ({ status: res.status }));
  };
  const data = await call(blocks);
  if (blocks && !data.ok && SLACK_BLOCKS_REFUSED.includes(data.error)) {
    console.warn(JSON.stringify({ route: 'slack', method, blocks: data.error }));
    return call();
  }
  return data;
}

/**
 * A Discord message's `content` and `allowed_mentions` (the opspile bot's posts): mentions as
 * `<@id>`, and the mentioned people are the only ones it pings (not `@everyone`, nor a role).
 */
export function discordMessage(body, mentions = []) {
  const users = new Set();
  const content = markMentions(body, mentions.filter((m) => m.kind !== 'bot'), (p) => {
    users.add(p.id);
    return `<@${p.id}>`;
  });
  return { content, allowed_mentions: { parse: [], ...(users.size ? { users: [...users] } : {}) } };
}

/**
 * The opspile Teams bot's message `text` (Markdown) and `entities`: each mention an
 * `<at>Name</at>` with its `mention` entity, by the person's Entra object id, which the Bot
 * Framework takes. A bot stays its `@Name`: Teams gives no bot what another bot writes. It goes
 * as extended markdown (src/teamsbot.js), which follows CommonMark and reads `$…$` as math, so
 * each new line in a paragraph is made a line break and each `$` is escaped, to show what the
 * inbox shows (src/mdast.js `commonMarkText`).
 */
export function teamsBotMessage(body, mentions = []) {
  const entities = new Map();
  const text = markMentions(commonMarkText(body), mentions.filter((m) => m.kind !== 'bot'), (p) => {
    const at = `<at>${p.name}</at>`;
    entities.set(p.id, { type: 'mention', text: at, mentioned: { id: p.id, name: p.name } });
    return at;
  });
  return { text, ...(entities.size ? { entities: [...entities.values()] } : {}) };
}

/**
 * Teams message `body` (Markdown, as HTML: the Graph API takes no Markdown) and `mentions`:
 * each mention an `<at id>` with its entry, a person as `user`, a bot as `application` (which
 * the bot receives like a mention typed in Teams).
 */
export function teamsMessage(body, mentions = []) {
  const entries = [];
  const marked = splitMentions(body, mentions).map((p) => {
    if (typeof p === 'string') {
      return p;
    }
    const id = entries.length;
    entries.push({
      id,
      mentionText: p.name,
      mentioned: p.kind === 'bot'
        ? { application: { id: p.id, displayName: p.name, applicationIdentityType: 'bot' } }
        : { user: { id: p.id, displayName: p.name, userIdentityType: 'aadUser' } },
    });
    return `\uE003${id}\uE003`;
  }).join('');
  const content = withoutPlaceholders(messageHtml(marked).replace(/\uE003(\d+)\uE003/g, (_, id) => (
    `<at id="${id}">${htmlEscape(entries[id].mentionText)}</at>`
  )), 'teams');
  return { body: { contentType: 'html', content }, ...(entries.length ? { mentions: entries } : {}) };
}

export const NAME = 'COALESCE(p.name, i.name)';
export const ACCOUNTS = `FROM identities i LEFT JOIN people p ON p.id = i.person
  WHERE i.source = ? AND i.tenant = ? AND i.kind = 'person' AND ${NAME} IS NOT NULL`;
// Teams bots seen in the thread's Teams team, by the name people mention them by.
const BOT_NAME = 'COALESCE(i.handle, i.name)';
const BOTS = `FROM identities i JOIN bot_teams b ON b.source = i.source AND b.tenant = i.tenant
    AND b.bot_id = i.user_id
  WHERE i.source = 'teams' AND i.tenant = ? AND b.group_id = ? AND i.kind = 'bot'
    AND ${BOT_NAME} IS NOT NULL`;

/** The latest platform thread of an inbox entry: replies go there. */
export async function target(env, key) {
  const { results } = await env.DB.prepare(`SELECT t.*, c.group_id FROM threads t
    LEFT JOIN channels c ON c.source = t.source AND c.tenant = t.tenant AND c.channel_id = t.channel_id
    WHERE t.thread = ? OR t.logical_thread = ? ORDER BY t.any_at DESC LIMIT 1`).bind(key, key).all();
  return results && results[0];
}

/**
 * Before a reply to inbox entry `key` goes to `t`, its latest platform thread: when that is a
 * folded root's and not the entry's own, the inbox chose it, so the group's conversation goes on
 * there, and the root stays in its group from now on (`routed_at`, src/rethread.js). Written
 * before the post, so the reply cannot arrive first, and not undone when the post fails: a root
 * kept in its group is no harm, and a post whose fate is unknown may have gone out.
 */
export async function routeReply(env, key, t) {
  if (!key || !t || !t.thread || t.thread === key) {
    return;
  }
  await env.DB.prepare(`UPDATE threads SET routed_at = ?
    WHERE thread = ? AND logical_thread = ? AND routed_at IS NULL`)
    .bind(new Date().toISOString(), t.thread, key).run();
}

/**
 * A channel as `POST /api/post` and `GET /api/mentionable` name it, and `GET /api/channels`
 * lists it, `source:tenant:channelId`, for a thread that does not exist yet: where it would go,
 * with no `root_id`, so what is posted starts a thread. Only channels of conversations: nothing
 * is started in an alert channel or an ignored one. A Teams channel id has colons of its own.
 */
export async function channelPlace(env, ref) {
  const [source, tenant, ...id] = String(ref || '').split(':');
  if (!id.length) {
    return null;
  }
  return env.DB.prepare(`SELECT t.source, t.tenant, t.channel_id, t.team, c.group_id FROM threads t
    LEFT JOIN channels c ON c.source = t.source AND c.tenant = t.tenant AND c.channel_id = t.channel_id
    WHERE t.channel_id = ? AND t.source = ? AND t.tenant = ? AND t.kind = 'channel'
    ORDER BY t.any_at DESC LIMIT 1`).bind(id.join(':'), source, tenant).first();
}

// The id a platform gives the first message of a thread: a Slack `ts`, a Teams message id, a
// portal message id.
export const ROOT_ID = { slack: /^\d{1,12}\.\d{1,8}$/, teams: /^\d{1,20}$/, portal: MESSAGE_ID };

/**
 * The inbox entry a message `id` starts in channel `t`, as src/normalize.js will key it (the
 * entry shows up once the message has come back through the platform's events).
 */
export const threadOf = (t, id) => [t.source, t.tenant, ...(t.source === 'teams' ? [t.group_id] : []),
  t.channel_id, id].join(':');

/**
 * GET /api/channels: where the viewer may start a thread, latest activity first, as they may
 * work a thread (`mayWork`): the channels of their teams, those shared with their teams, and
 * those of their personal view (`personal`). Not every channel the platform lists them in, which
 * `mayWork` lets them answer in too: this list would be every channel they sit in. Not Discord,
 * where the inbox cannot post as them. `teams` are the inboxes a channel is in, so the page can
 * tell which ones a view shows.
 */
export async function postableChannels(env, me) {
  const [{ results }, { results: mine }, shares] = await Promise.all([
    env.DB.prepare(`SELECT t.source, t.tenant, t.channel_id, t.org, t.team, t.channel_name, c.name,
        c.group_name, o.name AS org_name, MAX(COALESCE(t.last_at, t.any_at)) AS latest
      FROM threads t
      LEFT JOIN channels c ON c.source = t.source AND c.tenant = t.tenant
        AND c.channel_id = t.channel_id
      LEFT JOIN orgs o ON o.slug = t.org
      WHERE t.kind = 'channel' AND t.source != 'discord'
        AND (t.team IN (SELECT value FROM json_each(?1))
          OR (t.source, t.channel_id) IN (SELECT source, channel_id FROM channel_teams
            WHERE team IN (SELECT value FROM json_each(?1)))
          OR (${inPersonalView('t', '?2')}))
      GROUP BY t.source, t.tenant, t.channel_id
      ORDER BY latest DESC`).bind(JSON.stringify((me.teams || []).map((t) => t.slug)), me.id).all(),
    env.DB.prepare(personalChannels('?1')).bind(me.id).all(),
    sharesByChannel(env),
  ]);
  const personal = new Set((mine || []).map((r) => `${r.source}:${r.channel_id}`));
  return json({
    channels: (results || []).map((r) => ({
      ref: `${r.source}:${r.tenant}:${r.channel_id}`,
      source: r.source,
      name: r.name || r.channel_name || r.channel_id,
      group: r.group_name || null,
      org: r.org,
      orgName: r.org_name || r.org,
      teams: [...new Set([r.team, ...(shares.get(`${r.source}:${r.channel_id}`) || [])])]
        .filter(Boolean),
      personal: personal.has(`${r.source}:${r.channel_id}`),
    })),
  });
}

/**
 * The accounts a reply mentions, as opspile knows them: only platform accounts already in
 * D1, in the thread's workspace or tenant, can be mentioned, and on Teams the bots seen in
 * the thread's Teams team. The name is D1's, so the text of a mention is the same `@Name`
 * the message shows when it comes back.
 */
export async function knownMentions(env, t, ids) {
  const asked = [...new Set((Array.isArray(ids) ? ids : [])
    .map((m) => String((m && m.id) || m || '')).filter(Boolean))].slice(0, MAX_MENTIONS);
  if (!asked.length) {
    return [];
  }
  // One account a person: a mention of another of theirs mentions the one for the thread.
  const reached = await keptAccounts(env, t, { ids: asked });
  const wanted = [...new Set(asked.map((id) => kept(reached, id)))];
  const { results } = await env.DB.prepare(`SELECT i.user_id AS id, ${NAME} AS name ${ACCOUNTS}
    AND i.user_id IN (SELECT value FROM json_each(?))`)
    .bind(t.source, t.tenant, JSON.stringify(wanted)).all();
  const people = (results || []).map((r) => ({ ...r, kind: 'person' }));
  if (t.source !== 'teams' || !t.group_id) {
    return people;
  }
  const { results: bots } = await env.DB.prepare(`SELECT i.user_id AS id, ${BOT_NAME} AS name
    ${BOTS} AND i.user_id IN (SELECT value FROM json_each(?))`)
    .bind(t.tenant, t.group_id, JSON.stringify(wanted)).all();
  return [...people, ...(bots || []).map((r) => ({ ...r, kind: 'bot' }))];
}

/**
 * `mentions` (picked in the inbox, from `knownMentions`) and the Teams bots of the thread's Teams
 * team that `text` names by `@Name` without them being picked. A bot acts only on a mention, so
 * a typed `@admin-bot add …` that went out as text did nothing, and nobody was told. A name that
 * stands for several bots of the team stays text. People stay as picked: a typed name of a
 * person is not made a mention of one.
 */
export async function withTypedBots(env, t, mentions, text) {
  const names = t.source === 'teams' && t.group_id ? mentionCandidates([text]) : [];
  if (!names.length) {
    return mentions;
  }
  const { results } = await env.DB.prepare(`SELECT i.user_id AS id, ${BOT_NAME} AS name ${BOTS}
    AND ${BOT_NAME} IN (SELECT value FROM json_each(?))`)
    .bind(t.tenant, t.group_id, JSON.stringify(names.slice(0, 400))).all();
  const byName = new Map();
  for (const r of results || []) {
    byName.set(r.name, [...(byName.get(r.name) || []).filter((b) => b.id !== r.id), r]);
  }
  const seen = new Set(mentions.map((m) => m.id));
  const typed = [...byName.values()].filter((list) => list.length === 1)
    .map(([b]) => ({ id: b.id, name: b.name, kind: 'bot' }))
    .filter((b) => !seen.has(b.id) && seen.add(b.id));
  return [...mentions, ...typed];
}

// Channel members are listed again when that is a week old (as for the channel suggestions),
// and up to this many members opspile has never seen are looked up each time. A name that
// matches nobody lists them again once this old: someone may have just been added (by the admin
// bots, say), who has never posted and is not in D1 yet.
const MEMBERS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MEMBERS_MISS_AGE_MS = 30 * 1000;
const MAX_MEMBER_LOOKUPS = 60;
const MEMBER_LOOKUPS_AT_ONCE = 4;
// Accounts of one workspace or tenant considered for a suggestion; far more than there are.
const MAX_ACCOUNTS = 5000;

/**
 * Lists the members of the thread's channel when that is a week old or was never done, and
 * looks up the members opspile has never seen (Slack lists ids only), so people who are in
 * the channel but never posted can be mentioned too. One request claims the listing (it
 * moves `members_at` first), so typing does not list the channel once per letter. `maxAge`
 * is how old the listing may be (a week; `MEMBERS_MISS_AGE_MS` for a name nobody matched).
 */
export async function learnMembers(env, t, {
  now = Date.now(), maxAge = MEMBERS_MAX_AGE_MS, ...deps
} = {}) {
  if (t.source !== 'slack' && t.source !== 'teams') {
    return { skipped: 'members are not listed here' };
  }
  const at = new Date(now).toISOString();
  const claim = await env.DB.prepare(`UPDATE channels SET members_at = ?
    WHERE source = ? AND tenant = ? AND channel_id = ? AND (members_at IS NULL OR members_at < ?)`)
    .bind(at, t.source, t.tenant, t.channel_id, new Date(now - maxAge).toISOString())
    .run();
  if (!claim.meta || !claim.meta.changes) {
    return { skipped: 'listed recently' };
  }
  const ch = await env.DB.prepare('SELECT * FROM channels WHERE source = ? AND tenant = ? AND channel_id = ?')
    .bind(t.source, t.tenant, t.channel_id).first();
  const listed = await refreshMembers(env, ch, deps, now);
  if (listed.error) {
    return listed;
  }
  const { results: unknown } = await env.DB.prepare(`SELECT cm.user_id FROM channel_members cm
    LEFT JOIN identities i ON i.source = cm.source AND i.tenant = cm.tenant AND i.user_id = cm.user_id
    WHERE cm.source = ? AND cm.tenant = ? AND cm.channel_id = ? AND i.user_id IS NULL LIMIT ?`)
    .bind(t.source, t.tenant, t.channel_id, MAX_MEMBER_LOOKUPS).all();
  const ids = (unknown || []).map((r) => r.user_id);
  const lookup = deps.getIdentity || getIdentity;
  for (let i = 0; i < ids.length; i += MEMBER_LOOKUPS_AT_ONCE) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(ids.slice(i, i + MEMBER_LOOKUPS_AT_ONCE).map((userId) => lookup(env, {
      source: t.source, tenant: t.tenant, userId,
    }, now).catch(() => null)));
  }
  return { members: listed.members, looked_up: ids.length };
}

const parseAliases = (s) => {
  try {
    const a = JSON.parse(s || '[]');
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
};

/** Of the accounts `ids`, those in the thread's channel (as `CHANNEL_PEOPLE` has it). */
async function inChannelOf(env, t, ids) {
  const { results } = await env.DB.prepare(`SELECT j.value AS id FROM json_each(?5) j
    WHERE j.value IN (${CHANNEL_PEOPLE})`)
    .bind(...placeArgs(t), JSON.stringify([...new Set(ids)])).all();
  return new Set((results || []).map((r) => r.id));
}

/**
 * Whether the members of a Teams thread's team are listed in full, so that someone not among
 * them (`CHANNEL_PEOPLE`) is known to be out of it: a list that came back, of a team that is no
 * shared channel's (whose people come from other teams too) and not cut at `MAX_MEMBERS_LISTED`.
 * Teams completes an @mention from the whole tenant, so a name that fills in says nothing of it.
 */
async function teamListed(env, t) {
  if (t.source !== 'teams') {
    return false;
  }
  const r = await env.DB.prepare(`SELECT c.members_at, c.members_error, c.shared,
      (SELECT COUNT(*) FROM channel_members m WHERE m.source = c.source AND m.tenant = c.tenant
        AND m.channel_id = c.channel_id) AS listed
    FROM channels c WHERE c.source = 'teams' AND c.tenant = ? AND c.channel_id = ?`)
    .bind(t.tenant, t.channel_id).first();
  return Boolean(r && r.members_at && !r.members_error && !r.shared
    && r.listed > 0 && r.listed < MAX_MEMBERS_LISTED);
}

/**
 * Of the people `mentions` (from `knownMentions`) of a Teams post, those not in the thread's
 * Teams team, as `{ id, name, email? }`: they get no notice of the mention and may not see the
 * thread until someone adds them (admin-bot). A list that says someone is out is listed again
 * first when it is over `MEMBERS_MISS_AGE_MS` old, so someone just added is not called out.
 * Empty where nobody can tell, and whatever fails: the mentions then go as they are.
 */
export async function mentionedOutside(env, t, mentions, learn = {}) {
  const people = (mentions || []).filter((m) => m.kind === 'person');
  if (t.source !== 'teams' || !people.length) {
    return [];
  }
  try {
    const out = async () => {
      if (!await teamListed(env, t)) {
        return [];
      }
      const inside = await inChannelOf(env, t, people.map((p) => p.id));
      return people.filter((p) => !inside.has(p.id));
    };
    let outside = await out();
    if (outside.length) {
      const learned = await learnMembers(env, t, { ...learn, maxAge: MEMBERS_MISS_AGE_MS });
      if (learned.members !== undefined) {
        outside = await out();
      }
    }
    if (!outside.length) {
      return [];
    }
    const { results } = await env.DB.prepare(`SELECT i.user_id AS id,
        COALESCE(i.email, p.email) AS email
      FROM identities i LEFT JOIN people p ON p.id = i.person
      WHERE i.source = ? AND i.tenant = ? AND i.user_id IN (SELECT value FROM json_each(?))`)
      .bind(t.source, t.tenant, JSON.stringify(outside.map((p) => p.id))).all();
    const mail = new Map((results || []).map((r) => [r.id, r.email]));
    return outside.map((p) => ({
      id: p.id, name: p.name, ...(mail.get(p.id) ? { email: mail.get(p.id) } : {}),
    }));
  } catch (e) {
    console.warn(JSON.stringify({ route: 'post', action: 'outside', error: e.message }));
    return [];
  }
}

// What follows the bot's `@name` in a command to add people (src/adminreplay.js reads them).
const ADD = /^[\s:,]+(add|invite)(?=$|[\s:,])/i;

/**
 * A Teams post's `text` and `mentions` with each mention of someone `outside` the Teams team
 * (`mentionedOutside`) whose mail address is known written as that address instead: the mention
 * would not reach them, and the address is what admin-bot takes, so `@admin-bot add @Name` asks
 * for them. Someone of no known address stays mentioned. `outside` is what the answer says of
 * them (`{ name, email?, asEmail? }`), without those written as their address in an
 * `@admin-bot add …` (the bot `bot`): that message asks for them, nothing to tell.
 */
export function mailOutside(text, mentions, outside, bot = DEFAULT_ADMIN_BOT) {
  const mail = new Map(outside.filter((p) => p.email).map((p) => [p.id, p.email]));
  const written = mail.size
    ? markMentions(text, mentions, (p) => (mail.has(p.id) ? mail.get(p.id) : `@${p.name}`))
    : text;
  const head = `@${bot}`.toLowerCase();
  const adding = written.trimStart().slice(0, head.length).toLowerCase() === head
    && ADD.test(written.trimStart().slice(head.length));
  return {
    text: written,
    mentions: mentions.filter((m) => m.kind !== 'person' || !mail.has(m.id)),
    outside: outside
      .filter((p) => !(mail.has(p.id) && adding))
      .map((p) => ({
        name: p.name,
        ...(p.email ? { email: p.email } : {}),
        ...(mail.has(p.id) ? { asEmail: true } : {}),
      })),
  };
}

/**
 * Accounts by the names a text mentions them by (`@Name`): agents write names and pick nobody
 * from a list, and an earlier version of a message, edited, keeps those it mentioned. A name
 * that stands for exactly one account of the thread's workspace or tenant (or one bot of its
 * Teams team), else none.
 *
 * A person's account is the one for the thread (src/accounts.js), and a name that stands for
 * several accounts of one person is that one mention. A name of several people (or bots) is
 * still one mention when only one of them is in the thread's channel (`CHANNEL_PEOPLE`; a
 * person with any account in it, as their account for the thread then is), or, of several in
 * it, only one posted in the thread: whom a reply names there. Different people of one name
 * otherwise stay text: nobody is guessed. With `strangers` false, someone outside Adobe who
 * is not in the channel is none either (an agent's names, `writtenMentions`): the mention would
 * call them into a channel that may be another customer's, and name them to it. The mention
 * keeps the name it was written with.
 *
 * A name of two words or more that is nobody's exactly is that of the people of the channel who
 * have it in another order or with a suffix (`personNameKey`): Teams tenants name people `Last,
 * First`, `Last First` or `First Last (Company)`, and an agent writes `@First Last`.
 *
 * Each `@` is the longest name it may stand for that is anyone's (`mentionRuns`): when that one
 * stays text, so do its first words, which another account may have ("@Ada Lovelace" of two
 * Adas Lovelace in the channel is no mention of a third, "Ada"). Mentions are by name, not by
 * place (`splitMentions`), so such a shorter name stays text at any other `@` as well.
 */
export async function mentionsByName(env, t, texts, { strangers = true } = {}) {
  const runs = mentionRuns(texts);
  const wanted = [...new Set(runs.flat().map((c) => c.name))].slice(0, 400);
  if (!wanted.length) {
    return [];
  }
  const key = t.logical_thread || t.thread || '';
  // The names as written, of two words or more, that may name someone of the channel by
  // another order or a suffix (`personNameKey`): `@Kai Moreau` of `Moreau, Kai (Acme)`.
  const loose = [...new Set(runs.flat().map((c) => c.name))]
    .filter((n) => personNameKey(n).includes(' ')
      && texts.some((x) => String(x || '').includes(`@${n}`)));
  const [
    { results }, { results: bots }, { results: posters }, { results: members },
  ] = await Promise.all([
    env.DB.prepare(`SELECT i.user_id AS id, ${NAME} AS name, i.person,
      MAX(COALESCE(p.staff, 0), COALESCE(i.staff, 0)) AS staff
      ${ACCOUNTS} AND ${NAME} IN (SELECT value FROM json_each(?))`)
      .bind(t.source, t.tenant, JSON.stringify(wanted)).all(),
    t.source === 'teams' && t.group_id
      ? env.DB.prepare(`SELECT i.user_id AS id, ${BOT_NAME} AS name ${BOTS}
        AND ${BOT_NAME} IN (SELECT value FROM json_each(?))`)
        .bind(t.tenant, t.group_id, JSON.stringify(wanted)).all()
      : { results: [] },
    key ? env.DB.prepare(`SELECT DISTINCT author_key FROM messages
      WHERE thread IN (SELECT thread FROM threads WHERE thread = ? OR logical_thread = ?)`)
      .bind(key, key).all() : { results: [] },
    loose.length ? env.DB.prepare(`SELECT i.user_id AS id, ${NAME} AS name, i.person,
        MAX(COALESCE(p.staff, 0), COALESCE(i.staff, 0)) AS staff
      FROM identities i LEFT JOIN people p ON p.id = i.person
      WHERE i.source = ?1 AND i.tenant = ?2 AND i.kind = 'person' AND ${NAME} IS NOT NULL
        AND i.user_id IN (${CHANNEL_PEOPLE})`).bind(...placeArgs(t)).all() : { results: [] },
  ]);
  const found = [
    ...(results || []).map((r) => ({ ...r, kind: 'person' })),
    ...(bots || []).map((r) => ({ ...r, kind: 'bot' })),
  ];
  const byName = new Map();
  const add = (name, a) => {
    const ids = byName.get(name) || new Map();
    if (!ids.has(a.id)) {
      ids.set(a.id, a);
    }
    byName.set(name, ids);
  };
  for (const a of found) {
    add(a.name, a);
  }
  // At an `@` whose longest name anyone has exactly is shorter, a longer written name is the
  // channel's people's of the same key. Exactly, it may be a colleague outside the channel,
  // whom another order does not make a customer in it; and `@Di Duck (she/her)` is no
  // second mention of hers as `@Di Duck`.
  const byKey = new Map();
  for (const r of members || []) {
    const k = personNameKey(r.name);
    byKey.set(k, [...(byKey.get(k) || []), { ...r, kind: 'person' }]);
  }
  const written = new Set(loose);
  for (const run of byKey.size ? runs : []) {
    const exact = Math.max(0, ...run.filter((c) => byName.has(c.name)).map((c) => c.words));
    for (const c of run.filter((x) => x.words > exact && written.has(x.name))) {
      for (const a of byKey.get(personNameKey(c.name)) || []) {
        add(c.name, a);
        found.push(a);
      }
    }
  }
  const people = found.filter((a) => a.kind === 'person').map((a) => a.id);
  const reached = await keptAccounts(env, t, { ids: people });
  const channel = people.length
    ? await inChannelOf(env, t, [...people, ...people.map((id) => kept(reached, id))])
    : new Set();
  const prefix = `${t.source}:${t.tenant}:`;
  const posted = new Set((posters || []).map((r) => String(r.author_key || ''))
    .filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)));
  // Who a name stands for: each person once, by their account for the thread, in the channel
  // or the thread when any of their accounts is, and Adobe's when any is.
  const whom = (ids) => {
    const out = new Map();
    for (const a of ids.values()) {
      const id = a.kind === 'person' ? kept(reached, a.id) : a.id;
      const was = out.get(`${a.kind}:${id}`);
      out.set(`${a.kind}:${id}`, {
        ...a,
        id,
        here: Boolean((was && was.here) || channel.has(a.id) || channel.has(id)),
        posted: Boolean((was && was.posted) || posted.has(a.id) || posted.has(id)),
        staff: Boolean((was && was.staff) || Number(a.staff)),
      });
    }
    return [...out.values()];
  };
  const one = (list) => (list.length === 1 ? list[0] : null);
  const pick = (ids) => {
    const accounts = whom(ids);
    const present = accounts.filter((a) => a.kind === 'bot' || a.here);
    const a = one(accounts) || one(present) || one(present.filter((p) => p.posted));
    return a && (strangers || a.kind === 'bot' || a.here || a.staff) ? a : null;
  };
  const picked = new Map([...byName].map(([name, ids]) => [name, pick(ids)]));
  // At each `@`, the longest name that is anyone's: when it stays text, its first words do.
  const blocked = new Set();
  for (const run of runs) {
    const matched = run.filter((c) => byName.has(c.name));
    const longest = Math.max(0, ...matched.map((c) => c.words));
    if (longest && !matched.some((c) => c.words === longest && picked.get(c.name))) {
      matched.filter((c) => c.words < longest).forEach((c) => blocked.add(c.name));
    }
  }
  return [...picked].filter(([name, a]) => a && !blocked.has(name))
    .map(([name, a]) => ({ id: a.id, name, kind: a.kind }));
}

/**
 * The accounts the `@Name`s of a text written for entry `key` stand for: agents write names and
 * pick nobody from a list, so this is what makes their `@Name`s mentions (see `mentionsByName`).
 * Nobody outside Adobe who is not in the channel: a person picks such a stranger knowingly, a
 * name an agent wrote may be anyone's.
 */
export async function writtenMentions(env, key, text) {
  if (!mentionRuns([text]).length) {
    return [];
  }
  const t = await target(env, key);
  return t ? mentionsByName(env, t, [text], { strangers: false }) : [];
}

/** Other names of an account, for the matching, without what its name already says. */
function otherNames(r) {
  const names = [r.account_name, ...parseAliases(r.aliases), String(r.email || '').split('@')[0]];
  return [...new Set(names.filter((n) => n && n !== r.name))];
}

/**
 * The pool a thread's suggestions come from, compact (the page keeps it, see `mentionable`):
 * accounts as `rankMentions` takes them, with only what is set.
 */
const poolAccount = (r) => ({
  id: r.id,
  name: r.name,
  ...(r.aliases.length ? { aliases: r.aliases } : {}),
  ...(r.avatar ? { avatar: r.avatar } : {}),
  ...(r.staff ? { staff: true } : {}),
  ...(r.here ? { here: true } : {}),
  ...(r.member ? { member: true } : {}),
  ...(r.outside ? { outside: true } : {}),
  ...(r.affinity > 0 ? { affinity: r.affinity } : {}),
});

/**
 * GET /api/mentionable?thread=…&q=… (or `channel=…`, as `channelPlace` reads it, for a thread
 * being started: no one is in it yet, and nobody knows what it is about): people to mention in
 * a reply, from the accounts in D1
 * for the thread's platform and workspace. Those who posted in the thread come first (people
 * outside Adobe before Adobe's), then the members of its channel (on Teams: of its team, or who
 * posted there), then, with `me` given, the other Adobe people who know what the thread is
 * about (`expert`: their messages anywhere are close to it, src/expertise.js), then everyone
 * else; within each, by that affinity, then by how well `q` matches (src/mention-match.js: the
 * start of any word of the name, the Slack login or display name, or the mail address, in any
 * case), staff first, by name. On Teams, the bots seen in the thread's Teams team are offered
 * as well, and a person is `outside` when the team's members are listed in full and they are not
 * among them (Teams completes a mention from the whole tenant, so the name filling in there says
 * nothing of whether the mention reaches them).
 *
 * With `pool`, the answer has everything these suggestions are picked from as well (`pool`:
 * `{ accounts, bots }`, src/mention-match.js `suggestMentions`), so the page suggests from it
 * for whatever is typed next instead of asking for every letter.
 *
 * The thread's place is read first; whether the viewer may work it, and all that the
 * suggestions need, are then read at once (D1 is a round trip away from the Worker).
 *
 * `waitUntil`, where given, lists the channel's members in the background (`learnMembers`)
 * when the suggestions open (an empty `q`: the @ was just typed), so they show up from then on.
 * A `q` that matches nobody lists them again, and waits for it, when that is more than
 * `MEMBERS_MISS_AGE_MS` old: someone just added to the channel (by the admin bots, say) may not
 * be in D1 yet. When it found members D1 did not know, the answer is asked again with them.
 * `learn` is what `learnMembers` is given besides (tests).
 * `me`, the viewer, is never anyone's expert: their own messages do not count.
 */
export async function mentionable(env, key, q, inTeam, opts = {}) {
  const {
    waitUntil, me, channel, pool = false, learn = {}, relisted = false,
  } = opts;
  const t = key ? await target(env, key) : await channelPlace(env, channel);
  if (!t) {
    return json({ error: 'not found' }, 404);
  }
  const allowed = teamsOf(env, t).then((teams) => inTeam(teams, t));
  const found = Promise.all([
    t.source === 'teams' && t.group_id
      ? env.DB.prepare(`SELECT i.user_id AS id, ${BOT_NAME} AS name, i.name AS posts_as,
          COALESCE(i.display_avatar, i.avatar) AS avatar ${BOTS} ORDER BY b.at DESC`).bind(t.tenant, t.group_id).all()
      : { results: [] },
    env.DB.prepare(`SELECT i.user_id AS id, i.person, ${NAME} AS name, i.name AS account_name,
        i.aliases, COALESCE(i.email, p.email) AS email, i.avatar,
        MAX(COALESCE(p.staff, 0), COALESCE(i.staff, 0)) AS staff
      ${ACCOUNTS} LIMIT ${MAX_ACCOUNTS}`).bind(t.source, t.tenant).all(),
    key ? env.DB.prepare(`SELECT DISTINCT author_key FROM messages
      WHERE thread IN (SELECT thread FROM threads WHERE thread = ? OR logical_thread = ?)`)
      .bind(key, key).all() : { results: [] },
    env.DB.prepare(CHANNEL_PEOPLE).bind(...placeArgs(t)).all(),
    me && key ? threadExperts(env, key, { me: me.id }) : null,
    keptAccounts(env, t),
    teamListed(env, t),
  ]);
  // Awaited below once the viewer may see it; not an unhandled rejection before that.
  found.catch(() => {});
  if (!await allowed) {
    return json({ error: 'not found' }, 404);
  }
  if (waitUntil && !String(q || '').trim()) {
    waitUntil(learnMembers(env, t).catch((e) => console.warn(JSON.stringify({
      route: 'mentionable', members: t.source, error: e.message,
    }))));
  }
  const [
    { results: botRows }, { results: accounts }, { results: posters }, { results: members },
    experts, reached, listed,
  ] = await found;
  const prefix = `${t.source}:${t.tenant}:`;
  const here = new Set((posters || []).map((r) => String(r.author_key || ''))
    .filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)));
  const inChannel = new Set((members || []).map((r) => r.user_id));
  // One suggestion a person: their account for the thread (src/accounts.js), with what all of
  // theirs have (in the thread or channel, their names, what they know), so neither shows twice
  // and a mention never goes to an account they do not look at.
  const byKept = new Map();
  for (const r of accounts || []) {
    const id = kept(reached, r.id);
    byKept.set(id, [...(byKept.get(id) || []), r]);
  }
  const affinity = (r, list) => {
    if (!experts || !list.some((a) => a.staff) || (me && r.person === me.id)) {
      return 0;
    }
    const authors = list.reduce((sum, a) => sum + (experts.authors.get(`${prefix}${a.id}`) || 0), 0);
    // A known person's messages are added up already, over all of their accounts.
    return Math.max(authors, (r.person !== null && experts.people.get(r.person)) || 0);
  };
  const all = {
    accounts: [...byKept].map(([id, list]) => {
      const r = list.find((a) => a.id === id) || list[0];
      return poolAccount({
        ...r,
        aliases: [...new Set(list.flatMap(otherNames).concat(list.map((a) => a.name)))]
          .filter((n) => n !== r.name),
        staff: list.some((a) => a.staff),
        here: list.some((a) => here.has(a.id)),
        member: list.some((a) => inChannel.has(a.id)),
        // On Teams, known not to be in its team: a mention would not reach them.
        outside: listed && !list.some((a) => inChannel.has(a.id)),
        affinity: affinity(r, list),
      });
    }),
    bots: (botRows || []).map((r) => ({
      id: r.id,
      name: r.name,
      ...(r.posts_as && r.posts_as !== r.name ? { aliases: [r.posts_as] } : {}),
      ...(r.avatar ? { avatar: r.avatar } : {}),
    })),
  };
  const people = suggestMentions(all, q);
  if (!people.length && String(q || '').trim() && !relisted) {
    const learned = await learnMembers(env, t, { ...learn, maxAge: MEMBERS_MISS_AGE_MS })
      .catch((e) => ({ error: e.message }));
    if (learned.error) {
      console.warn(JSON.stringify({ route: 'mentionable', members: t.source, error: learned.error }));
    }
    if (learned.looked_up) {
      return mentionable(env, key, q, inTeam, { ...opts, waitUntil: null, relisted: true });
    }
  }
  return json({
    platform: t.source,
    people,
    ...(pool ? { pool: all } : {}),
  });
}

/** Slack errors that a new connection (with file access: `files`) would fix. */
const SLACK_RECONNECT = ['invalid_auth', 'token_revoked', 'not_authed', 'missing_scope'];

/**
 * Keeps the Teams message a post made in pile 1, as Graph answered it, for the normalizer: the
 * reply is in the inbox at once, not only once its change notification is in (which Graph may
 * be slow to deliver, or retry for minutes). The notification's fetch comes later and keeps the
 * same version under the same key (`messageKey`), so the two merge. Quietly: the post went out
 * whatever happens here, and the notification still brings it.
 */
export async function keepTeamsPost(env, t, message) {
  if (!env.RAW || !env.NORMALIZE || !message || !message.id || !message.createdDateTime) {
    return null;
  }
  try {
    const stored = {
      ...message,
      channelIdentity: message.channelIdentity
        || { teamId: t.group_id, channelId: t.channel_id },
    };
    const key = messageKey(t.tenant, {
      teamId: t.group_id, channelId: t.channel_id, messageId: message.id,
    }, stored);
    await putRaw(env, key, JSON.stringify(stored), {
      source: 'teams', via: 'post', changeType: 'created',
    });
    return key;
  } catch (e) {
    console.warn(JSON.stringify({ route: 'post', action: 'keep', error: e.message }));
    return null;
  }
}

/**
 * POST /api/post `{ thread, text, mentions? }`, and `files` (src/attach.js): replies in the
 * thread as the signed-in person. `mentions` are account ids from /api/mentionable; each
 * `@Name` of one of them in the text becomes a real platform mention, so the person is
 * notified. On Slack, the Adobe people among them who are not in the channel are added to it
 * first (src/invite.js): `invited` in the answer, and `uninvited` whom Slack would not add.
 * When Slack refuses the post because the person is not in the channel, the opspile app adds
 * them and it goes again, once: `joined` in the answer (`joinedWorkspace` when they were added
 * to the channel's workspace too). On Teams, a mention of someone not in its Teams team
 * (`mentionedOutside`) would not reach them: it goes as their mail address where that is known
 * (`mailOutside`), so `@admin-bot add @Name` asks for them, and `outside` names them (`asEmail`
 * for those written as their address), with the address, for an `@admin-bot add`.
 * Emoji `:names:` go as the platform knows them (src/shortcodes.js); `text` in the answer is
 * the reply as sent. Files go with the text, in the same message. The reply then
 * arrives like any other message, through the platform's events; on Teams it is also kept as
 * Graph answered the post (`keepTeamsPost`, after the answer with `waitUntil`), so it does not
 * wait for its change notification.
 *
 * With `channel` (as `channelPlace` reads it) instead of `thread`, the message starts a thread
 * there, and the answer's `thread` is its inbox entry, where the platform names the message.
 * With `channel` and `root`, the id the platform gave such a message, it is a reply in that
 * thread, which the inbox may not have yet: it comes back through the platform's events.
 */
export async function post(env, me, request, inTeam, files = [], {
  waitUntil = null, learn = {},
} = {}) {
  const {
    thread: key, channel, text, mentions: ids, root,
  } = request || {};
  const body = String(text || '').trim();
  if ((!body && !files.length) || body.length > MAX_TEXT) {
    return json({ error: 'write something (up to 8000 characters)' }, 400);
  }
  const place = key ? await target(env, key) : await channelPlace(env, channel);
  if (!place || !await inTeam(await teamsOf(env, place), place)) {
    return json({ error: 'not found' }, 404);
  }
  if (!key && root !== undefined && !ROOT_ID[place.source]?.test(String(root))) {
    return json({ error: 'not a thread of this channel' }, 400);
  }
  // A reply in a thread started in the channel, before the inbox has it.
  const t = key || root === undefined ? place : { ...place, root_id: String(root) };
  if (!isStaffDomain(env, me.email)) {
    return json({ error: 'only staff can reply' }, 403);
  }
  if (t.source === 'discord') {
    return json({ error: 'reply in Discord: the inbox cannot post there as you' }, 409);
  }
  if (t.source === 'portal') {
    // The customer portal: nobody connects an account for it. The inbox says who posts, by
    // their mail address (src/portalsource.js), and the text goes as it is: markdown, in
    // which an `@Name` of someone in the channel is a mention there.
    const refused = checkFiles(personRule('portal'), files);
    if (refused) {
      return json({ error: refused }, 400);
    }
    const { text: sent } = await resolveShortcodes(env, body, {
      source: t.source, tenant: t.tenant,
    });
    await routeReply(env, key, t);
    const author = await portalAuthor(env, me);
    // The files first, then the message that carries them.
    const up = await portalUpload(env, t, files, author);
    if (up.error) {
      return json({ error: `Portal: ${up.error}` }, 502);
    }
    const res = await portalCall(env, 'post', {
      domain: t.tenant,
      channel: t.channel_id,
      root: t === place && !key ? undefined : t.root_id,
      text: sent,
      files: up.ids,
      author,
    });
    if (res.error) {
      return json({
        error: `Portal: ${res.error}`, unknown: res.unknown || undefined,
      }, res.status === 409 ? 409 : 502);
    }
    return json({
      ok: true,
      platform: 'portal',
      id: res.id,
      text: sent,
      ...(t === place && !key ? { thread: threadOf(t, res.id) } : {}),
    });
  }
  // On Slack, the account of the thread's org (src/slackapps.js): `slack`, `slack:<name>`.
  const account = accountKey(env, t.source, t.tenant);
  const { token, scope, userId } = await personalToken(env, me.id, account) || {};
  if (!token) {
    const name = t.source === 'slack' ? 'Slack' : 'Microsoft';
    return json({ error: `connect your ${name} account first`, connect: account }, 409);
  }
  const rule = personRule(account, scope);
  const refused = checkFiles(rule, files);
  if (refused) {
    // Connecting again with file access would let it through: say so.
    const again = Boolean(rule.reconnect)
      && !checkFiles(personRule(account, FILES_SCOPE[t.source]), files);
    return json({
      error: refused, ...(again ? { reconnect: account, files: true } : {}),
    }, again ? 409 : 400);
  }
  const mentions = await withTypedBots(env, t, await knownMentions(env, t, ids), body);
  const started = (id) => (t === place && !key ? { thread: threadOf(t, id) } : {});
  // Emoji names as the platform knows them (`:facepalm:` is Slack's `:face_palm:`).
  const { text: sent } = await resolveShortcodes(env, body, { source: t.source, tenant: t.tenant });
  if (t.source === 'teams' && !t.group_id) {
    return json({ error: 'the Teams team of this channel is not known yet' }, 409);
  }
  // A group's reply in a folded root's platform thread keeps that root in the group.
  await routeReply(env, key, t);
  if (t.source === 'slack') {
    // Colleagues mentioned who are not in the channel are added first, so the mention reaches
    // them (src/invite.js).
    const invitedSome = await inviteMentioned(env, t, mentions, { except: userId });
    const send = () => (files.length
      ? slackUpload(token, {
        channel: t.channel_id, threadTs: t.root_id, comment: sent && slackText(sent, mentions),
      }, files)
      // A table goes as a `markdown` block, which Slack renders (mrkdwn has no tables).
      : slackWithBlocks(token, 'chat.postMessage', {
        channel: t.channel_id, thread_ts: t.root_id, text: slackText(sent, mentions),
      }, slackBlocks(sent, mentions)));
    let data = await send();
    // Slack lets a person post only where they are in: the app adds them, and it goes again.
    let joined = null;
    if (data.error === 'not_in_channel') {
      joined = await inviteAuthor(env, t, { id: userId, name: me.name });
      if (joined?.invited.length) {
        data = await send();
      }
    }
    const invited = {
      ...invitedFields(invitedSome),
      ...(joined?.invited.length ? { joined: true } : {}),
      ...(joined?.invited[0]?.workspace ? { joinedWorkspace: true } : {}),
    };
    if (data.error === 'missing_scope' && files.length) {
      // A token from before files:write, or one it was taken from.
      return json({
        error: 'Slack: the inbox needs your permission to upload files: connect your Slack account again',
        reconnect: account,
        files: true,
      }, 409);
    }
    if (data.error === 'not_in_channel' && joined && !joined.invited.length) {
      // The app could not add them: Slack's reason, where it gave one.
      const why = joined.refused[0]?.error;
      return json({
        error: `Slack: not_in_channel, and the bot could not add you${why ? ` (${why})` : ''}: join the channel in Slack`,
      }, 502);
    }
    if (files.length) {
      if (data.error) {
        const connect = SLACK_RECONNECT.includes(data.error) ? account : undefined;
        // An answer that says nothing: the files may be in the thread (src/postkeys.js).
        return json({ error: `Slack: ${data.error}`, connect, unknown: data.unknown }, 502);
      }
      // Slack names the files, not the message, which arrives through the events.
      return json({
        ok: true, platform: 'slack', id: null, files: data.files, text: sent, ...invited,
      });
    }
    if (!data.ok) {
      const reconnect = SLACK_RECONNECT.includes(data.error);
      return json({
        error: `Slack: ${data.error || data.status}`,
        connect: reconnect ? account : undefined,
        // Slack failing on its side: nobody can say whether it took the post (`slackUnsure`).
        unknown: slackUnsure(data) || undefined,
      }, 502);
    }
    return json({
      ok: true, platform: 'slack', id: data.ts, text: sent, ...started(data.ts), ...invited,
    });
  }
  // Whom a mention would not reach (Teams completes them from the whole tenant): their mail
  // address goes in its place, which an `@admin-bot add` takes.
  const mailed = mailOutside(
    sent,
    mentions,
    await mentionedOutside(env, t, mentions, learn),
    adminBotName(env),
  );
  const message = teamsMessage(mailed.text, mailed.mentions);
  if (files.length) {
    const att = await teamsAttachments(token, t, files, rule);
    if (att.throttled) {
      return refusal('post', att);
    }
    if (att.error) {
      return json({
        error: att.error, ...(att.status === 409 ? { reconnect: 'teams', files: true } : {}),
      }, att.status || 502);
    }
    message.body.content = [message.body.content, att.html].filter(Boolean).join('<br>');
    if (att.hostedContents.length) {
      message.hostedContents = att.hostedContents;
    }
    if (att.attachments.length) {
      message.attachments = att.attachments;
    }
  }
  const path = `/teams/${encodeURIComponent(t.group_id)}/channels/${encodeURIComponent(t.channel_id)}`
    + `/messages${t === place && !key ? '' : `/${encodeURIComponent(t.root_id)}/replies`}`;
  // A 429 posted nothing: asked again while Teams throttles; a 503 is not, as nobody can say
  // whether it posted (src/graphretry.js).
  const res = await graphFetch(`https://graph.microsoft.com/v1.0${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(message),
  });
  const throttled = res.status === 429 && throttledRefusal(res);
  if (throttled) {
    await res.body?.cancel();
    return refusal('post', throttled);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return json({
      error: `Teams: ${(data.error && data.error.code) || res.status}`,
      connect: res.status === 401 ? 'teams' : undefined,
      // Teams refusing a person's post is mostly their not being in the team: the page offers
      // Request to join (src/join.js), which admin-bot answers "already a member" otherwise.
      join: (res.status === 403 && Boolean(env.TEAMS_ADMIN) && Boolean(t.group_id)) || undefined,
      // Graph failing on its side: nobody can say whether it took the post.
      unknown: res.status >= 500 || undefined,
    }, res.status === 413 ? 413 : 502);
  }
  // The message as Graph made it, kept now: it shows without waiting for its notification.
  const keeping = keepTeamsPost(env, t, data);
  if (waitUntil) {
    waitUntil(keeping);
  } else {
    await keeping;
  }
  return json({
    ok: true,
    platform: 'teams',
    id: data.id,
    text: mailed.text,
    ...started(data.id),
    ...(mailed.outside.length ? { outside: mailed.outside } : {}),
  });
}

/**
 * POST /api/typing `{ thread }`: the signed-in person is writing a reply in the thread. Only the
 * customer portal is told (src/portal/platform.js `typing`), which shows its customers who is
 * writing for a few seconds; Slack and Teams take no such word from an app. Staff only, in
 * their teams; 204 whether or not anyone was told.
 */
export async function typing(env, me, request, inTeam) {
  const key = request && request.thread;
  const t = key ? await target(env, key) : null;
  if (!t || !await inTeam(await teamsOf(env, t), t)) {
    return json({ error: 'not found' }, 404);
  }
  if (t.source === 'portal' && isStaffDomain(env, me.email) && portalBound(env)) {
    // Who writes, by their mail address: the portal keeps the picture it has of them.
    await portalCall(env, 'typing', {
      domain: t.tenant,
      channel: t.channel_id,
      root: t.root_id,
      author: { email: me.email, name: me.name || undefined },
    });
  }
  return new Response(null, { status: 204 });
}

/** DELETE /api/auth/<platform>: `platform` an account key (`slack:<name>`, src/slackapps.js). */
export async function disconnect(env, me, platform) {
  if (platform === 'discord') {
    // The link was the point of connecting; it goes with the token. One the admin team made
    // (src/accountlinks.js) is the admin team's to take back.
    await env.DB.prepare(`UPDATE identities SET person = NULL WHERE source = 'discord'
      AND person = ? AND linked_at IS NULL AND user_id IN (SELECT user_id FROM user_tokens
        WHERE person = ? AND platform = 'discord')`).bind(me.id, me.id).run();
  }
  await env.DB.prepare('DELETE FROM user_tokens WHERE person = ? AND platform = ?')
    .bind(me.id, platform).run();
  return json({ ok: true });
}
