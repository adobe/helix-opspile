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
 * - `adobe`: a conversation shared with no other org (src/lookup.js `slackShared`) where nobody
 *   outside Adobe ever wrote, as far as opspile knows: the full card;
 * - `unknown`: one Slack does not describe to the app (a direct message between people, a private
 *   channel it is not in): the brief card, as Teams' previews have it (src/card.js);
 * - `outside`: one Slack Connect shares, or where someone outside Adobe wrote: nothing.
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
import { slackToken } from './slackapps.js';

/** At most this many of a message's links unfurl (each is a card to look up and draw). */
export const MAX_UNFURLS = 5;

/** The people of a group direct message opspile looks up, at most (Slack's are nine). */
const MAX_DM_PEOPLE = 20;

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

/** Whether Slack account `user` is one of Adobe's people: staff, and a full member. */
async function adobes(env, tenant, user, slack) {
  const known = await identityOf(env, tenant, user);
  if (known && known.kind === 'person' && known.staff != null) {
    if (!Number(known.staff) || Number(known.guest)) {
      return false;
    }
    if (known.guest != null) {
      return true;
    }
  }
  const { user: u } = await slack('users.info', { user });
  return fullMember(u) && isStaffDomain(env, u.profile && u.profile.email);
}

/** What Slack answers about a conversation the app may not read: whoever is in it is unknown. */
const UNREADABLE = new Set(['channel_not_found', 'not_in_channel', 'missing_scope', 'method_not_supported_for_channel_type']);

/**
 * Who is in Slack conversation `channel`: `adobe` (Adobe's people only), `outside` (someone else
 * too) or `unknown` (Slack does not say). Throws where Slack did not answer (a failure is not an
 * answer: nothing unfurls).
 */
export async function audienceOf(env, tenant, channel, slack) {
  let c;
  try {
    ({ channel: c } = await slack('conversations.info', { channel }));
  } catch (e) {
    if (UNREADABLE.has(e.code)) {
      return 'unknown';
    }
    throw e;
  }
  if (!c || slackShared(c)) {
    return 'outside';
  }
  if (c.is_im || c.is_mpim) {
    const people = c.is_im ? [c.user]
      : ((await slack('conversations.members', { channel, limit: MAX_DM_PEOPLE })).members || []);
    if (!people.length || people.length >= MAX_DM_PEOPLE) {
      return 'outside';
    }
    const ours = await Promise.all(people.map((u) => adobes(env, tenant, u, slack)));
    return ours.every(Boolean) ? 'adobe' : 'outside';
  }
  // A channel of Adobe's org where someone outside Adobe wrote (a guest, a customer's channel
  // that is not Slack Connect): they would read the card.
  const outside = await env.DB.prepare(`SELECT 1 AS one FROM messages
    WHERE source = 'slack' AND tenant = ? AND channel_id = ? AND staff = 0 AND counted = 1
      AND COALESCE(author_kind, 'person') = 'person' LIMIT 1`).bind(tenant, channel).first();
  return outside ? 'outside' : 'adobe';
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
  const audience = await audienceOf(env, tenant, event.channel, slack);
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
