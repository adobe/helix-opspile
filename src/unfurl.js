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

/**
 * Slack unfurls of links to the inbox's threads (docs/ARCHITECTURE.md, "Link previews"): Slack
 * sends the opspile app a `link_shared` event for a message with a link to PUBLIC_ORIGIN (its
 * App unfurl domain), and the app answers with `chat.unfurl`: a thread's full card
 * (src/card.js) and a line under it, which everyone in the conversation sees.
 *
 * A link unfurls only when someone who may see the thread shared it (src/shares.js `maySee`,
 * never a guest), after it is sent (never in the composer, where Slack does not say where it goes,
 * and in an Enterprise Grid org does not ask at all), and as what the conversation's audience may
 * read (`audienceOf`):
 *
 * - `adobe`: a conversation shared with no other org (src/lookup.js `slackShared`) whose every
 *   member (besides apps) is Adobe's, by D1's word or Slack's: the full card;
 * - `unknown`: one Slack does not describe to the app (a direct message between people, a private
 *   channel it is not in), or too large to know every member of: the brief card, as Teams'
 *   previews have it (src/card.js);
 * - `outside`: one Slack Connect shares, or with a member outside Adobe (a guest too, who never
 *   wrote): nothing.
 *
 * Nothing is stored: a failure is logged, and the link stays a link.
 */

import { readInbox } from './address.js';
import {
  briefOf, cardFacts, cardPng, cardUrl, unfurlBlocks,
} from './card.js';
import { admitted, personWhere } from './inboxperson.js';
import { isStaffDomain, slackApi, slackShared } from './lookup.js';
import { maySee, teamsOf } from './shares.js';
import { personalToken } from './post.js';
import { accountKey, slackToken } from './slackapps.js';

/** At most this many of a message's links unfurl (each is a card to look up and draw). */
export const MAX_UNFURLS = 5;

/**
 * The members of a conversation opspile reads, at most: one with more is too large to know every
 * member of, and gets the brief card. Of those, at most MAX_LOOKUPS that D1 does not know yet are
 * looked up in Slack (users.info), else the brief card too.
 */
export const MAX_MEMBERS = 300;
export const MAX_LOOKUPS = 40;

const sameOrigin = (url, origin) => {
  try {
    return Boolean(origin) && new URL(url).origin === new URL(origin).origin;
  } catch {
    return false;
  }
};

/** The identity opspile keeps of a Slack account, or null. */
const identityOf = (env, tenant, user) => env.DB.prepare(`SELECT person, kind, staff, guest, email
  FROM identities WHERE source = 'slack' AND tenant = ? AND user_id = ?`).bind(tenant, user).first();

/** Whether Slack says account `u` (users.info's) is a full member: no guest, bot or stranger. */
const fullMember = (u) => Boolean(u) && !u.deleted && !u.is_bot && !u.is_restricted
  && !u.is_ultra_restricted && !u.is_stranger && u.id !== 'USLACKBOT';

/**
 * Who shared the link, as the inbox knows them (with their teams), where they may use it: a full
 * member of the org, a person of D1 by their account or its mail address. Null for anyone else.
 */
export async function sharerOf(env, tenant, user, slack) {
  if (!user) {
    return null;
  }
  const known = await identityOf(env, tenant, user);
  if (known && (Number(known.guest) || known.kind === 'bot')) {
    return null;
  }
  let person = known && known.person ? await personWhere(env, 'id', known.person) : null;
  if (!person) {
    const { user: u } = await slack('users.info', { user });
    if (!fullMember(u)) {
      return null;
    }
    const email = String((u.profile && u.profile.email) || '').toLowerCase();
    person = email ? await personWhere(env, 'email', email) : null;
  }
  return admitted(env, person) ? person : null;
}

/**
 * Who Slack account `u` (users.info's) is to a card: `bot` (an app, Slackbot), `gone`
 * (deactivated), `adobe` (a full member with a mail address of STAFF_DOMAINS) or `outside`.
 */
function kindOf(env, u) {
  if (!u) {
    return 'outside';
  }
  if (u.is_bot || u.id === 'USLACKBOT') {
    return 'bot';
  }
  if (u.deleted) {
    return 'gone';
  }
  return fullMember(u) && isStaffDomain(env, u.profile && u.profile.email) ? 'adobe' : 'outside';
}

/**
 * Who each of Slack accounts `users` is (`kindOf`), D1's word first (a person it knows as staff,
 * and not a guest, or as someone else; a bot), Slack's for the rest. Null where more than
 * MAX_LOOKUPS are not known: too many to ask Slack about.
 */
async function kindsOf(env, tenant, users, slack) {
  const { results } = await env.DB.prepare(`SELECT user_id, kind, staff, guest FROM identities
    WHERE source = 'slack' AND tenant = ? AND user_id IN (SELECT value FROM json_each(?))`)
    .bind(tenant, JSON.stringify(users)).all();
  const known = new Map((results || []).map((r) => [r.user_id, r]));
  const word = (r) => {
    if (!r) {
      return null;
    }
    if (r.kind === 'bot') {
      return 'bot';
    }
    if (r.kind !== 'person' || r.staff == null || r.guest == null) {
      return null;
    }
    return Number(r.staff) && !Number(r.guest) ? 'adobe' : 'outside';
  };
  const ask = users.filter((u) => !word(known.get(u)));
  if (ask.length > MAX_LOOKUPS) {
    return null;
  }
  const asked = await Promise.all(ask.map(async (user) => {
    const { user: u } = await slack('users.info', { user });
    return [user, kindOf(env, u)];
  }));
  const told = new Map(asked);
  return users.map((u) => word(known.get(u)) || told.get(u));
}

/** The members of Slack conversation `channel`, every page of them; null past MAX_MEMBERS. */
async function membersOf(channel, slack) {
  const out = [];
  let cursor = '';
  do {
    // eslint-disable-next-line no-await-in-loop
    const r = await slack('conversations.members', { channel, limit: 200, ...(cursor ? { cursor } : {}) });
    out.push(...(r.members || []));
    if (out.length > MAX_MEMBERS) {
      return null;
    }
    cursor = (r.response_metadata && r.response_metadata.next_cursor) || '';
  } while (cursor);
  return out;
}

/** What Slack answers about a conversation the app may not read: whoever is in it is unknown. */
const UNREADABLE = new Set(['channel_not_found', 'not_in_channel', 'missing_scope', 'method_not_supported_for_channel_type']);

/**
 * Who is in Slack conversation `channel` (a channel, or a direct message of one or several
 * people): `adobe` (Adobe's people only, besides apps), `outside` (someone else too: a guest who
 * never wrote as well) or `unknown` (Slack does not say, or it is too large to know). Every member
 * counts, not only who wrote. Throws where Slack did not answer (a failure is not an answer:
 * nothing unfurls).
 *
 * The app reads no direct message between people. `asSharer` is Slack as the person who shared
 * the link (`sharerSlack`), who is in it: what the app may not read, it asks them for, who is in
 * the conversation only.
 */
export async function audienceOf(env, tenant, channel, slack, { asSharer = null } = {}) {
  const unreadable = (e) => {
    if (UNREADABLE.has(e.code)) {
      return 'unknown';
    }
    throw e;
  };
  // Which of the two reads the conversation: the app, else the person who shared the link.
  let reader = slack;
  let c;
  try {
    ({ channel: c } = await slack('conversations.info', { channel }));
  } catch (e) {
    if (!asSharer || !UNREADABLE.has(e.code)) {
      return unreadable(e);
    }
    try {
      ({ channel: c } = await asSharer('conversations.info', { channel }));
      reader = asSharer;
    } catch {
      // Whatever their account answers (revoked, expired, refused, busy) says nothing about who
      // is in it: the app's answer stands.
      return 'unknown';
    }
  }
  if (!c || slackShared(c)) {
    return 'outside';
  }
  // Someone outside Adobe wrote there (a customer's channel that is not Slack Connect): no need
  // to ask Slack who else is in it.
  const wrote = !c.is_im && await env.DB.prepare(`SELECT 1 AS one FROM messages
    WHERE source = 'slack' AND tenant = ? AND channel_id = ? AND staff = 0 AND counted = 1
      AND COALESCE(author_kind, 'person') = 'person' LIMIT 1`).bind(tenant, channel).first();
  if (wrote) {
    return 'outside';
  }
  let people;
  try {
    people = c.is_im ? [c.user] : await membersOf(channel, reader);
  } catch (e) {
    return reader === asSharer ? 'unknown' : unreadable(e);
  }
  if (!people || !people.length) {
    return 'unknown';
  }
  const kinds = await kindsOf(env, tenant, people, slack);
  if (!kinds) {
    return 'unknown';
  }
  if (kinds.includes('outside')) {
    return 'outside';
  }
  return kinds.includes('adobe') ? 'adobe' : 'unknown';
}

/**
 * Slack as person `person` (one of the inbox, by their connected account in the app's org), for
 * reading who is in a conversation: `(method, params)`, as `slackApi`'s. Null where they connected
 * none, or one without `im:read` and `mpim:read`, which a direct message's members take.
 */
export async function sharerSlack(env, person, tenant, { fetch = globalThis.fetch } = {}) {
  const t = await personalToken(env, person.id, accountKey(env, 'slack', tenant)).catch(() => null);
  const scopes = String((t && t.scope) || '').split(/[,\s]+/);
  if (!t || !scopes.includes('im:read') || !scopes.includes('mpim:read')) {
    return null;
  }
  return async (method, params) => {
    const res = await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, {
      headers: { authorization: `Bearer ${t.token}` },
    });
    const data = await res.json();
    if (!data.ok) {
      throw Object.assign(new Error(`slack ${method}: ${data.error}`), { code: data.error });
    }
    return data;
  };
}

/**
 * The opspile app's answer to a `link_shared` event callback `payload` (of app `app`, src/
 * slackapps.js): its unfurls of the links to threads, posted with `chat.unfurl`. Null for any
 * other payload; `{ skipped }` (why) or `{ unfurled }` (how many) for one. `css` is the card's
 * (src/cardstyle.js): with it, each card is drawn first, so that Slack finds it at once.
 */
export async function unfurlOnEvent(env, payload, {
  app = null, css = '', fetch = globalThis.fetch, cache, waitUntil = null,
} = {}) {
  const event = payload && payload.type === 'event_callback' && payload.event;
  if (!event || event.type !== 'link_shared') {
    return null;
  }
  if (event.source === 'composer' || !/^[CDG][A-Z0-9]+$/.test(event.channel || '') || !event.message_ts) {
    return { skipped: 'composer' };
  }
  const origin = String(env.PUBLIC_ORIGIN || '');
  const links = [];
  for (const { url } of (Array.isArray(event.links) ? event.links : [])) {
    const read = typeof url === 'string' && sameOrigin(url, origin) && readInbox(url);
    if (read && read.thread && !links.some((l) => l.url === url)) {
      links.push({ url, thread: read.thread });
    }
  }
  if (!links.length) {
    return { skipped: 'no thread' };
  }
  const tenant = payload.enterprise_id || payload.team_id;
  const who = app || tenant;
  const slack = (method, params) => slackApi(env, method, params, who);
  const sharer = await sharerOf(env, tenant, event.user, slack);
  if (!sharer) {
    return { skipped: 'sharer' };
  }
  // As the person who shared it, asked for only where the app may not read the conversation.
  let theirs;
  const asSharer = async (method, params) => {
    if (theirs === undefined) {
      theirs = await sharerSlack(env, sharer, tenant, { fetch });
    }
    if (!theirs) {
      throw Object.assign(new Error('no account of theirs to ask with'), { code: 'not_in_channel' });
    }
    return theirs(method, params);
  };
  const audience = await audienceOf(env, tenant, event.channel, slack, { asSharer });
  if (audience === 'outside') {
    return { skipped: audience };
  }
  const level = audience === 'adobe' ? 'full' : 'brief';
  const unfurls = {};
  for (const { url, thread } of links.slice(0, MAX_UNFURLS)) {
    // eslint-disable-next-line no-await-in-loop
    const full = await cardFacts(env, thread);
    // eslint-disable-next-line no-await-in-loop
    if (full && await maySee(env, sharer)(await teamsOf(env, full.place), full.place)) {
      const f = level === 'full' ? full : briefOf(full);
      let image = null;
      try {
        if (css) {
          // eslint-disable-next-line no-await-in-loop
          await cardPng(env, f, level, css, { fetch, cache, waitUntil });
        }
        // eslint-disable-next-line no-await-in-loop
        image = await cardUrl(env, f.thread, level);
      } catch (e) {
        console.warn(JSON.stringify({ route: 'unfurl', card: 'error', error: e.message }));
      }
      unfurls[url] = { blocks: unfurlBlocks(f, { url, image, level }) };
    }
  }
  if (!Object.keys(unfurls).length) {
    return { skipped: 'unseen' };
  }
  const res = await fetch('https://slack.com/api/chat.unfurl', {
    method: 'POST',
    headers: { authorization: `Bearer ${slackToken(env, who)}`, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ channel: event.channel, ts: event.message_ts, unfurls }),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    throw Object.assign(new Error(`slack chat.unfurl: ${data.error || res.status}`), { code: data.error });
  }
  return { unfurled: Object.keys(unfurls).length, level };
}
