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
 * A thread's link preview (docs/ARCHITECTURE.md, "Link previews"): what Slack shows under a link
 * to it (src/unfurl.js) and what Teams' link preview service is told (`teamsPreview`), with a
 * picture of its key facts, the card, which Browser Run renders from a small page of its own
 * (ui/spectrum-card.css) and `/card/<token>.png` serves without a sign-in.
 *
 * A card comes at one of three levels, each with a token of its own, which names the level and is
 * signed with a key derived from TOKEN_KEY, so that no level's token ever shows another's card:
 *
 * - `full`, for Slack, where opspile knows who shared the link (someone who may see the thread)
 *   and where (a conversation nobody outside Adobe is in): its title, channel and who wrote last;
 * - `brief`, for Teams, whose preview service says neither: only what the link's address says
 *   already (the customer, the platform, the team) and what is no one's words or name (what it
 *   waits on, its kind and urgency, how many messages and people, when it last moved);
 * - `reduced`, for link unfurlers known by nothing but their user agent (`unfurlerPreview`): the
 *   customer's name and icon, the platform, how many messages and when the last one was. Anybody
 *   can send that user agent, and a thread's address is its platform's ids, which everyone in its
 *   channel has, customers too: this card is public. So it says nothing that opspile or Adobe
 *   makes of a thread, which the brief one does (its team, kind, urgency, whose turn it is, whether
 *   it is resolved), nor who wrote last. `reducedFacts` never reads any of it.
 *
 * Pure but for D1, Browser Run and the Cache API, which come in: tested in Node.
 */

import { h } from 'hastscript';
import { toHtml } from 'hast-util-to-html';
import { accessClaims } from './access.js';
import { readInbox } from './address.js';
import { browserAccount, browserConfigured } from './agent/browser.js';
import { techNames } from './extract.js';
import { DOMAIN, faviconProxy, sniff } from './favicons.js';
import { TECH_MIN } from './label.js';
import { orgMailDomains } from './orgpartners.js';
import { spectrumTokens } from './pagecore.js';
import { sha256 } from './raw.js';
import { isRequestKey, parseRequestKey } from './requestkeys.js';
import {
  isResolved, mergeFacts, resolution, resolutionFacts, signalFacts,
} from './resolve.js';
import { latestMember, waitingOn } from './threads.js';

export const LEVELS = ['full', 'brief', 'reduced'];

/** Where the cards are served: `/card/<token>.png`, outside Access. */
export const CARD_PATH = '/card/';

/** The card's page in CSS pixels, and the picture twice that (Open Graph's 1200 by 630). */
export const CARD_SIZE = { width: 600, height: 315, deviceScaleFactor: 2 };

/**
 * The address ranges Microsoft's link preview service (`SkypeUriPreview`) calls from: Teams'
 * (Microsoft 365's endpoints, "Skype for Business Online and Microsoft Teams"). The inbox's
 * Access application lets them through with a bypass policy of the same ranges (README, "Inbox
 * and Access"); the Worker checks them again, so that nobody else gets a preview page.
 */
export const TEAMS_PREVIEW_RANGES = ['52.112.0.0/14', '52.122.0.0/15'];

const API = 'https://api.cloudflare.com/client/v4/accounts';
const enc = new TextEncoder();
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function macKey(env) {
  if (!env || !env.TOKEN_KEY) {
    throw new Error('TOKEN_KEY is not set');
  }
  return crypto.subtle.importKey('raw', enc.encode(`card|${env.TOKEN_KEY}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

/**
 * How long a full card's token shows the card: it shows the thread as it is now, to whoever has
 * the address, so it is not forever. Slack keeps its own copy of the picture it unfurled.
 */
export const FULL_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The token of thread `thread`'s card at `level` (of LEVELS): its key, level and when it was made
 * (seconds), signed.
 */
export async function cardToken(env, thread, level, now = Date.now()) {
  if (!LEVELS.includes(level)) {
    throw new Error(`no card level ${level}`);
  }
  const body = b64u(enc.encode(JSON.stringify({ t: thread, l: level, i: Math.floor(now / 1000) })));
  const mac = await crypto.subtle.sign('HMAC', await macKey(env), enc.encode(body));
  return `${body}.${b64u(mac)}`;
}

/**
 * What a card's token is of, `{ thread, level }`, or null for one not signed here, and for a full
 * card's older than FULL_MAX_AGE_MS.
 */
export async function readCardToken(env, token, now = Date.now()) {
  const m = /^([\w-]{1,2000})\.([\w-]{43})$/.exec(String(token || ''));
  if (!m || !env || !env.TOKEN_KEY) {
    return null;
  }
  try {
    const ok = await crypto.subtle.verify('HMAC', await macKey(env), unb64u(m[2]), enc.encode(m[1]));
    if (!ok) {
      return null;
    }
    const { t, l, i } = JSON.parse(new TextDecoder().decode(unb64u(m[1])));
    if (typeof t !== 'string' || !LEVELS.includes(l) || !Number.isFinite(i)) {
      return null;
    }
    return l === 'full' && now - i * 1000 > FULL_MAX_AGE_MS ? null : { thread: t, level: l };
  } catch {
    return null;
  }
}

/** The address of thread `thread`'s card at `level`. */
export async function cardUrl(env, thread, level) {
  const origin = String(env.PUBLIC_ORIGIN || '').replace(/\/+$/, '');
  return `${origin}${CARD_PATH}${await cardToken(env, thread, level)}.png`;
}

// ---- what a card says -------------------------------------------------------------------------

const URGENCY = ['low', 'normal', 'high', 'critical'];
const PLATFORM = {
  slack: 'Slack', teams: 'Teams', discord: 'Discord', portal: 'Portal', request: 'Request',
};
const KIND = {
  incident: 'Incident',
  security: 'Security',
  question: 'Question',
  request: 'Request',
  access: 'Access',
  people: 'People',
  meeting: 'Meeting',
  alert: 'Alert',
  other: 'Other',
};
const URGENT = { critical: 'Critical', high: 'High urgency' };
const WAITING = {
  us: 'Waiting on Adobe',
  customer: 'Waiting on the customer',
  vendor: 'Waiting on the vendor',
};
/** What the card's headline calls a thread of a kind (`Open request`), where it has a word. */
const NOUN = {
  incident: 'incident',
  security: 'security issue',
  question: 'question',
  request: 'request',
  access: 'access request',
  meeting: 'meeting',
};

/** How many of the people who wrote in a thread the full card shows, the latest first. */
export const MAX_FACES = 5;

/** An org's icon as the card draws it: a domain (its favicon) or an https address, else null. */
const iconOf = (icon) => {
  const v = String(icon || '').trim();
  return DOMAIN.test(v) || /^https:\/\//.test(v) ? v : null;
};

/**
 * The icon of org `slug` (its `orgs` row `row`) as the inbox shows it: its `orgs.icon`, else the
 * favicon of its usual mail domain, its confirmed partners' left out (src/orgpartners.js
 * `orgMailDomains`), else null. Most customers have no `orgs.icon`.
 */
async function orgIconOf(env, slug, row) {
  const own = iconOf(row && row.icon);
  if (own || !slug) {
    return own;
  }
  const domains = await orgMailDomains(env, slug);
  return iconOf((domains.get(slug) || [])[0]);
}

/** A name's initials, for a face without a picture: `Pat Example` is `PE`. */
export function initialsOf(name) {
  const words = String(name || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/)
    .filter(Boolean);
  if (!words.length) {
    return '?';
  }
  const first = [...words[0]][0];
  const last = words.length > 1 ? [...words[words.length - 1]][0] : '';
  return `${first}${last}`.toUpperCase();
}

/** A thread's kind, as its label says (an alert channel's thread is an alert), or null. */
function kindOf(row, label) {
  if (row.kind === 'alert') {
    return 'alert';
  }
  return label && KIND[label.kind] ? label.kind : null;
}

/**
 * What the card of thread `key` (any member of a re-threaded group: the group's) says, at the
 * full level, or null where there is no such thread. `place` is the group's first thread, for
 * who may see it (src/shares.js `maySee`), and never shown.
 */
export async function cardFacts(env, key) {
  // The thread's group, as GET /api/thread reads it (src/api.js `thread`).
  const { results } = await env.DB.prepare(`SELECT * FROM threads
    WHERE thread = (SELECT COALESCE(logical_thread, thread) FROM threads WHERE thread = ?1)
      OR logical_thread = (SELECT COALESCE(logical_thread, thread) FROM threads WHERE thread = ?1)
    ORDER BY root_at`).bind(key).all();
  const rows = results || [];
  const own = rows.find((m) => m.thread === key);
  if (!own) {
    return null;
  }
  const anchor = rows.find((m) => m.thread === (own.logical_thread || key));
  const group = anchor ? rows : [own];
  const first = anchor || own;
  const keys = group.map((m) => m.thread);
  const list = JSON.stringify(keys);
  const latest = latestMember(group);
  const last = [...group].sort((a, b) => String(b.last_at || '').localeCompare(String(a.last_at || '')))[0];
  const [
    label, firstLabel, org, channel, people, resolved, signals, names, latestPost,
    { results: faces },
  ] = await Promise.all([
    env.DB.prepare('SELECT * FROM labels WHERE thread = ?').bind(latest.thread).first(),
    env.DB.prepare('SELECT title FROM labels WHERE thread = ?').bind(first.thread).first(),
    first.org ? env.DB.prepare('SELECT slug, name, type, icon FROM orgs WHERE slug = ?').bind(first.org).first() : null,
    env.DB.prepare(`SELECT name, group_name FROM channels
      WHERE source = ? AND tenant = ? AND channel_id = ?`).bind(first.source, first.tenant, first.channel_id).first(),
    // Everyone who wrote in it, its agent and bots too, as the inbox shows them; no platform
    // notice (a meeting that ended), which `threads.messages` does not count either.
    env.DB.prepare(`SELECT COUNT(DISTINCT author_key) AS n FROM messages
      WHERE thread IN (SELECT value FROM json_each(?)) AND deleted = 0
        AND COALESCE(author_kind, '') != 'system'`).bind(list).first(),
    resolutionFacts(env, keys),
    signalFacts(env, keys),
    techNames(env, first.team),
    // Its latest message, whoever wrote it (the agent's too), for when it last moved.
    env.DB.prepare(`SELECT author, staff, author_kind, at FROM messages
      WHERE thread IN (SELECT value FROM json_each(?)) AND deleted = 0
        AND COALESCE(author_kind, '') != 'system'
      ORDER BY at DESC LIMIT 1`).bind(list).first(),
    // Who wrote in it lately, with their pictures: the card's faces.
    env.DB.prepare(`SELECT m.author_key, MAX(m.at) AS at, MAX(m.staff) AS staff,
        COALESCE(i.display_avatar, i.avatar) AS avatar, COALESCE(i.display_name, i.name, m.author) AS name
      FROM messages m LEFT JOIN identities i ON i.source || ':' || i.tenant || ':' || i.user_id = +m.author_key
      WHERE m.thread IN (SELECT value FROM json_each(?)) AND m.deleted = 0
        AND m.author_key IS NOT NULL AND COALESCE(m.author_kind, '') != 'system'
      GROUP BY m.author_key ORDER BY at DESC LIMIT ?`).bind(list, MAX_FACES).all(),
  ]);
  const verdict = resolution(mergeFacts(keys.map((k) => resolved.get(k))), label, null);
  const waiting = waitingOn({
    kind: first.kind,
    last_staff: last.last_staff,
    imported: group.every((m) => Number(m.imported)) ? 1 : 0,
    last_at: last.last_at,
    any_at: last.any_at,
    signals: keys.flatMap((k) => signals.get(k) || []),
    label,
    org_type: (org && org.type) || 'customer',
  });
  let tech = {};
  try {
    tech = (label && label.tech && JSON.parse(label.tech)) || {};
  } catch {
    tech = {};
  }
  return {
    thread: first.thread,
    platform: first.source,
    team: first.team || null,
    org: first.org ? {
      slug: first.org, name: (org && org.name) || first.org, type: (org && org.type) || 'customer',
    } : null,
    channel: (channel && channel.name) || first.channel_name || null,
    group: (channel && channel.group_name) || null,
    title: (firstLabel && firstLabel.title) || (label && label.title) || first.title || null,
    kind: kindOf(first, label),
    urgency: label && label.urgency != null
      ? URGENCY[Math.max(0, Math.min(3, Math.round(label.urgency)))] : null,
    waiting,
    resolved: isResolved(verdict && verdict.verdict, label),
    messages: group.reduce((n, m) => n + (Number(m.messages) || 0), 0),
    people: (people && people.n) || 0,
    startedAt: first.root_at || null,
    lastAt: (latestPost && latestPost.at) || last.last_at || last.any_at || null,
    lastStaff: latestPost ? Boolean(Number(latestPost.staff)) : null,
    lastAuthor: (latestPost && latestPost.author) || null,
    // A bot nobody marked as Adobe's is no customer: the card says a bot.
    lastBot: Boolean(latestPost && latestPost.author_kind === 'bot' && !Number(latestPost.staff)),
    icon: await orgIconOf(env, first.org, org),
    faces: (faces || []).map((p) => ({
      avatar: /^https:\/\//.test(p.avatar || '') ? p.avatar : null,
      initials: initialsOf(p.name),
      adobe: Boolean(Number(p.staff)),
    })),
    tech: Object.entries(tech).filter(([, p]) => typeof p === 'number' && p >= TECH_MIN)
      .sort((a, b) => b[1] - a[1]).slice(0, 2)
      .map(([id]) => names[id] || id),
    place: {
      thread: first.thread,
      team: first.team,
      source: first.source,
      tenant: first.tenant,
      channel_id: first.channel_id,
      kind: first.kind,
    },
  };
}

/**
 * The brief card's facts of a full card's `f`: what the link's address says already, and nothing
 * anyone wrote or is called (no title, channel, author, technology).
 */
export function briefOf(f) {
  return {
    thread: f.thread,
    platform: f.platform,
    team: f.team,
    org: f.org,
    kind: f.kind,
    urgency: f.urgency,
    waiting: f.waiting,
    resolved: f.resolved,
    messages: f.messages,
    people: f.people,
    startedAt: f.startedAt,
    lastAt: f.lastAt,
    lastStaff: f.lastStaff,
    lastBot: f.lastBot,
    icon: f.icon,
  };
}

/**
 * The reduced card's facts, picked from `f`, which may be a full card's: these and no others, so
 * that a fact added to the full card is not on this one until it is added here.
 */
export const reducedOf = (f) => ({
  platform: f.platform,
  org: f.org ? { name: f.org.name } : null,
  icon: f.org ? f.icon : null,
  messages: f.messages,
  lastAt: f.lastAt,
});

/**
 * What the reduced card of thread `key` says, or null where there is no such thread, or nothing
 * left in it. It is of that thread alone, not of the group it was re-threaded into: which threads
 * belong together is opspile's word too.
 */
export async function reducedFacts(env, key) {
  const row = await env.DB.prepare(`SELECT t.source, t.org, o.name, o.icon,
      (SELECT COUNT(*) FROM messages WHERE thread = t.thread AND deleted = 0
        AND COALESCE(author_kind, '') != 'system') AS messages,
      (SELECT MAX(at) FROM messages WHERE thread = t.thread AND deleted = 0
        AND COALESCE(author_kind, '') != 'system') AS last_at
    FROM threads t LEFT JOIN orgs o ON o.slug = t.org WHERE t.thread = ?`).bind(key).first();
  if (!row || !row.messages) {
    return null;
  }
  // A channel no rule files yet has an internal slug (`_unassigned`): no customer.
  const org = row.org && !row.org.startsWith('_') ? row.org : null;
  return reducedOf({
    platform: row.source,
    org: org && { name: row.name || org },
    icon: org && await orgIconOf(env, org, row),
    messages: row.messages,
    lastAt: row.last_at,
  });
}

/** What the card of thread `key` at `level` says, or null where there is none. */
async function factsAt(env, key, level) {
  if (level === 'reduced') {
    return reducedFacts(env, key);
  }
  const full = await cardFacts(env, key);
  return full && level !== 'full' ? briefOf(full) : full;
}

/**
 * What a full or brief card's facts say of a thread: `{ id, text }`, who it waits on where it waits
 * on someone (`waitingOn`), else that it is open (Adobe wrote last, or everyone in it is Adobe's: a
 * turn is nobody's, but the thread is not done) or resolved. Never more than the inbox says. The
 * reduced card has no state, and must not be asked for one: `Open` would be a claim too.
 */
export function stateOf(f) {
  if (f.resolved) {
    return { id: 'resolved', text: 'Resolved' };
  }
  if (f.kind === 'alert') {
    return { id: 'alert', text: 'Alert' };
  }
  return WAITING[f.waiting] ? { id: f.waiting, text: WAITING[f.waiting] } : { id: 'open', text: 'Open' };
}

/**
 * The headline of a card without a title. The brief one's: who it waits on, else `Open request`,
 * `Resolved incident`. The reduced one's: `Acme Corp thread on Teams`.
 */
export function headlineOf(f, level = 'brief') {
  if (level === 'reduced') {
    const on = `on ${PLATFORM[f.platform] || f.platform}`;
    return f.org ? `${f.org.name} thread ${on}` : `Thread ${on}`;
  }
  const state = stateOf(f);
  const noun = NOUN[f.kind];
  return (state.id === 'open' || state.id === 'resolved') && noun ? `${state.text} ${noun}` : state.text;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A time as the card says it: `Dec 10, 14:25 UTC` (a picture is not where its reader is). */
export function cardTime(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) {
    return null;
  }
  const d = new Date(t);
  const month = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${month} ${d.getUTCDate()}, ${hh}:${mm} UTC`;
}

/** Who wrote last, as the card at `level` says it (the reduced one does not). */
function lastSide(f, level) {
  if (level === 'reduced') {
    return null;
  }
  if (f.lastStaff == null) {
    return level === 'full' ? f.lastAuthor || null : null;
  }
  const side = (f.lastBot && 'bot') || (f.lastStaff ? 'Adobe' : 'customer');
  if (level === 'full' && f.lastAuthor) {
    return `${f.lastAuthor} (${side})`;
  }
  return { bot: 'a bot', Adobe: 'Adobe', customer: 'the customer' }[side];
}

/**
 * The line under a card's badges: how many messages and people (not where the faces show them),
 * and who last wrote when. The reduced card's: how many messages, and when the last one was.
 */
export function factsLine(f, level, { people = true } = {}) {
  const who = lastSide(f, level);
  const when = cardTime(f.lastAt);
  const lastly = when && `last ${who ? `from ${who}, ` : ''}${when}`;
  return [
    plural(f.messages || 0, 'message'),
    people && level !== 'reduced' && plural(f.people || 0, 'participant'),
    lastly,
  ].filter(Boolean).join(' · ');
}

/**
 * Where a thread is, as the card at `level` names it: customer, platform, channel (the full card
 * only), team (not the reduced one).
 */
export function whereOf(f, level) {
  return [
    f.org && { cls: 'org', text: f.org.name },
    { cls: 'platform', text: PLATFORM[f.platform] || f.platform },
    level === 'full' && (f.group || f.channel)
      && { cls: 'channel', text: [f.group, f.channel].filter(Boolean).join(' › ') },
    level !== 'reduced' && f.team && { cls: 'team', text: `@${f.team}` },
  ].filter(Boolean);
}

/**
 * The card page's styles: Spectrum 2's fonts (ui/spectrum-fonts.css), the tokens the card's
 * stylesheet (ui/spectrum-card.css) uses, and that stylesheet (src/cardstyle.js reads them).
 */
export const cardCss = (fonts, card) => `${fonts}\n${spectrumTokens(card)}\n${card}`;

/**
 * The card's page, for Browser Run to take a picture of: `f` (cardFacts', briefOf's or reducedOf's)
 * at `level`, styled with `css` (src/cardstyle.js: the fonts, the Spectrum 2 tokens and
 * ui/spectrum-card.css). Every word is text of the tree, never markup. `images` are its pictures as
 * `data:` addresses (`cardImages`): the customer's icon and the faces', where there is one; without
 * them, the page names the pictures' addresses instead, which is what it is kept by.
 */
export function cardDocument(f, level, css, images = null) {
  // The reduced card has no state, so its page has no class of one either.
  const state = level === 'reduced' ? null : stateOf(f);
  const src = (url, got) => (images ? got : url);
  const icon = f.icon && src(f.icon, images && images.icon);
  const where = whereOf(f, level).flatMap((w, i) => [
    i > 0 && h('span.dot'),
    w.cls === 'org' && icon ? h('img.icon', { src: icon, alt: '' }) : null,
    h(`span.${w.cls}`, w.text),
  ]).filter(Boolean);
  const faces = level === 'full' ? (f.faces || []).map((p, i) => {
    const pic = p.avatar && src(p.avatar, images && images.faces && images.faces[i]);
    const cls = `span.face${p.adobe ? '.adobe' : ''}`;
    return pic ? h(cls, [h('img', { src: pic, alt: '' })]) : h(`${cls}.none`, p.initials);
  }) : [];
  const more = (f.people || 0) - faces.length;
  if (faces.length && more > 0) {
    faces.push(h('span.face.more', `+${more}`));
  }
  const titled = level === 'full' && f.title;
  const badges = state ? [
    titled && h('span.badge.state', state.text),
    // Its kind, unless the headline names it already (`Open request`).
    f.kind && f.kind !== 'alert' && (titled || headlineOf(f) === state.text)
      && h(`span.badge.k-${f.kind}`, KIND[f.kind]),
    URGENT[f.urgency] && h(`span.badge.u-${f.urgency}`, URGENT[f.urgency]),
    ...(level === 'full' ? (f.tech || []) : []).map((t) => h('span.badge.tech', t)),
  ].filter(Boolean) : [];
  const tree = h('html.spectrum', { lang: 'en' }, [
    h('head', [h('meta', { charset: 'utf-8' }), h('style', css || '')]),
    h('body', [
      h(state ? `main.card.s-${state.id}` : 'main.card', [
        h('p.where', where),
        titled ? h('h1.title', f.title) : h(state ? 'h1.title.state' : 'h1.title', headlineOf(f, level)),
        badges.length ? h('p.badges', badges) : null,
        h('p.foot', [
          faces.length ? h('span.faces', faces) : null,
          h('span.facts', factsLine(f, level, { people: !faces.length })),
        ].filter(Boolean)),
      ].filter(Boolean)),
    ]),
  ]);
  return `<!doctype html>\n${toHtml(tree)}`;
}

// ---- Slack ------------------------------------------------------------------------------------

/** Text for Slack's mrkdwn: its three entities escaped, so nothing in it is a link or mention. */
export const mrkdwn = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The blocks of a Slack unfurl of the link `url` to a thread of card facts `f` at `level` (the
 * full card's, or briefOf's): its card `image` (an address), which says what the thread is, and a
 * line under it with the link, what it waits on and when it last moved, in the reader's own time.
 * Without an image (Browser Run did not draw one), the title as the link and where it is, in text.
 */
export function unfurlBlocks(f, { url, image = null, level = 'full' }) {
  const state = stateOf(f);
  const named = `${(f.org && f.org.name) || 'A'} thread on ${PLATFORM[f.platform] || f.platform}`;
  const title = (level === 'full' && f.title) || named;
  const at = Math.floor(Date.parse(f.lastAt || '') / 1000);
  const when = Number.isFinite(at)
    ? ` · last message <!date^${at}^{date_short_pretty} at {time}|${mrkdwn(cardTime(f.lastAt))}>` : '';
  const line = `${mrkdwn(headlineOf(f))} · ${mrkdwn(plural(f.messages || 0, 'message'))}${when}`;
  const where = whereOf(f, level).map((w) => w.text);
  if (!image) {
    return [
      { type: 'section', text: { type: 'mrkdwn', text: clip(`*<${mrkdwn(url)}|${mrkdwn(title)}>*\n${mrkdwn(where.join(' · '))}`, 3000) } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: clip(line, 3000) }] },
    ];
  }
  return [
    { type: 'image', image_url: image, alt_text: clip(`${title}. ${where.join(', ')}. ${state.text}.`, 2000) },
    { type: 'context', elements: [{ type: 'mrkdwn', text: clip(`*<${mrkdwn(url)}|Open in opspile>* · ${line}`, 3000) }] },
  ];
}

// ---- Teams ------------------------------------------------------------------------------------

const ipv4 = (s) => {
  const parts = String(s || '').split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) < 256)) {
    return null;
  }
  return parts.reduce((n, p) => n * 256 + Number(p), 0);
};

/** Whether IPv4 address `ip` is in one of `ranges` (CIDR blocks). */
export function inRanges(ip, ranges) {
  const n = ipv4(ip);
  return n !== null && ranges.some((r) => {
    const [base, bits] = r.split('/');
    const size = 2 ** (32 - Number(bits));
    return Math.floor(n / size) === Math.floor(ipv4(base) / size);
  });
}

/**
 * What the unfurlers' page of a link to a request (src/requestkeys.js) is titled, by its kind, for
 * someone who has never seen the inbox. Fixed words: the page is public (`unfurlerPreview`).
 */
export const REQUEST_TITLES = {
  channel: 'Request: which team gets a channel?',
  member: 'Request: a new member for a team',
  portal: 'Request: a customer asks for a support channel',
  integration: 'Request: someone asks for access to support',
  embed: 'Request: who may join a support channel?',
  merge: 'Request: are two customers one company?',
  partner: 'Request: does one company work for another?',
  bot: 'Request: whose bot is this?',
  account: 'Request: whose staff account is this?',
  person: 'Request: are two accounts one person?',
  tech: 'Request: conflicting definitions of a technology',
  rule: 'Request: two teams\' rules match the same channels',
  question: 'Request: a question for a colleague',
  github: 'Request: connect a GitHub organization',
  tool: 'Request: an agent asks for a tool',
  follow: 'Request: something a team follows has changed',
};

/**
 * The preview page's title and description, of the card facts `f` at `level` (brief, reduced), or
 * of a request of kind `request`.
 */
function previewText(f, level, request) {
  if (REQUEST_TITLES[request]) {
    return { title: REQUEST_TITLES[request], description: 'A request in opspile, the ops inbox: sign in to read it.' };
  }
  if (!f) {
    return { title: 'opspile', description: 'The ops inbox: sign in to read it.' };
  }
  if (level === 'reduced') {
    return { title: headlineOf(f, level), description: factsLine(f, level) };
  }
  const title = [f.org && f.org.name, headlineOf(f)].filter(Boolean).join(': ');
  const description = [
    f.kind && f.kind !== 'alert' ? KIND[f.kind] : null,
    URGENT[f.urgency] || null,
    plural(f.messages || 0, 'message'),
    PLATFORM[f.platform] || f.platform,
    f.lastAt ? `last ${cardTime(f.lastAt)}` : null,
  ].filter(Boolean).join(' · ');
  return { title, description };
}

/**
 * The page a link preview service is given for an address of the inbox: its Open Graph tags, of
 * the card facts `f` at `level` (`brief` for Teams, `reduced` for the unfurlers known by their user
 * agent; no facts: the inbox's name only) with the card's `image`. `address` is the page's own, for
 * a page served at another one (`og:url`); `request` is the kind of the request it is of, which has
 * no facts.
 */
export function previewPage(f, {
  image = null, level = 'brief', address = null, request: kind = null,
} = {}) {
  const { title, description } = previewText(f, level, kind);
  const meta = (property, content) => h('meta', { property, content });
  const tree = h('html', { lang: 'en' }, [
    h('head', [
      h('meta', { charset: 'utf-8' }),
      h('meta', { name: 'robots', content: 'noindex' }),
      h('title', title),
      meta('og:site_name', 'opspile'),
      meta('og:type', 'website'),
      ...(address ? [meta('og:url', address)] : []),
      meta('og:title', title),
      meta('og:description', description),
      ...(image ? [
        meta('og:image', image),
        meta('og:image:type', 'image/png'),
        meta('og:image:width', String(CARD_SIZE.width * CARD_SIZE.deviceScaleFactor)),
        meta('og:image:height', String(CARD_SIZE.height * CARD_SIZE.deviceScaleFactor)),
        meta('og:image:alt', `${title}. ${description}`),
        h('meta', { name: 'twitter:card', content: 'summary_large_image' }),
      ] : []),
    ]),
    h('body'),
  ]);
  return `<!doctype html>\n${toHtml(tree)}`;
}

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex',
  'content-security-policy': "default-src 'none'",
};

/**
 * For a GET or HEAD of a page of the inbox by Teams' link preview service (an address of
 * TEAMS_PREVIEW_RANGES, without an Access sign-in), the preview page of what it shows: a thread's
 * brief card, or the inbox's name. Null for every other request, which gets the page.
 */
export async function teamsPreview(request, env, url, { access = accessClaims } = {}) {
  if (!['GET', 'HEAD'].includes(request.method)
    || !inRanges(request.headers.get('cf-connecting-ip'), TEAMS_PREVIEW_RANGES)
    || await access(request, env)) {
    return null;
  }
  const read = readInbox(url.href);
  const full = read && read.thread ? await cardFacts(env, read.thread) : null;
  const f = full && briefOf(full);
  const image = f ? await cardUrl(env, f.thread, 'brief') : null;
  console.log(JSON.stringify({ route: 'preview', via: 'teams', thread: Boolean(f) }));
  return new Response(request.method === 'HEAD' ? null : previewPage(f, { image }), { headers: PAGE_HEADERS });
}

// ---- unfurlers known by their user agent -------------------------------------------------------

/**
 * Where a page of the inbox is asked for by such an unfurler: `/preview/inbox/…`, outside the
 * Access application. A redirect rule of the zone, which runs before Access, sends their requests
 * of `/inbox/…` here (README, "Unfurlers' link previews"), as Access itself cannot look at a user
 * agent. A URL Rewrite rule would not do: Access decides on the address from before the rewrite.
 * Asked for directly it answers the same.
 */
export const PREVIEW_PATH = '/preview/';

/** What the user agent of bb's and DoubbleVision's Unfurl plugin contains. */
export const UNFURLER_AGENT = '(DoubbleVision Unfurler +https://github.com/trieloff/bb)';

/**
 * Whether the address that asks is over its limit (PREVIEW_LIMIT, optional). Without the binding,
 * or an answer of it, nobody is: what is here is public, and the limit only keeps it cheap.
 */
async function overLimit(request, env) {
  if (!env.PREVIEW_LIMIT) {
    return false;
  }
  try {
    const key = `preview:${request.headers.get('cf-connecting-ip') || ''}`;
    return !(await env.PREVIEW_LIMIT.limit({ key })).success;
  } catch (e) {
    console.warn(JSON.stringify({ route: 'preview', limit: 'error', error: e.message }));
    return false;
  }
}

/**
 * Every request under PREVIEW_PATH: the preview page of the inbox's address after it, a thread's
 * reduced card, whoever asks, signed in or not and from Teams' addresses too. Any other page, a
 * thread that is not there and one without a card answer alike, the inbox's name.
 *
 * Its `og:url` is the inbox's address of what was asked for, as a client may link its card to the
 * page's address, and `/preview/…` is a 404 in a browser. It is the request's own words, with
 * nothing looked up, so it does not tell a thread that is there from one that is not.
 *
 * A request of the admin inbox (`request:<kind>:<id>`) gets a page that says which kind it is, as
 * its address does, and nothing is looked up for it. Many of their ids are row numbers, which
 * anyone can count through: facts, or a page that differs where the request exists, would tell
 * strangers which customers have requests. So every id of a kind gets the same page, and a kind
 * there is none of the inbox's name.
 *
 * The user agent is no protection, anyone can send it: without it the answer is 404, so that
 * crawlers and people who try the path are less noise. What keeps a thread's facts from who should
 * not have them is that the reduced card has none.
 */
export async function unfurlerPreview(request, env, url) {
  const path = url.pathname.slice(PREVIEW_PATH.length - 1);
  if (!['GET', 'HEAD'].includes(request.method) || !/^\/inbox(\/|$)/.test(path)
    || !String(request.headers.get('user-agent') || '').includes(UNFURLER_AGENT)) {
    return new Response('not found\n', { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  if (await overLimit(request, env)) {
    return new Response('too many requests\n', {
      status: 429, headers: { 'cache-control': 'no-store', 'retry-after': '60' },
    });
  }
  const read = readInbox(`${url.origin}${path}${url.search}`);
  const thread = read && read.thread;
  const asked = parseRequestKey(thread);
  const f = thread && !isRequestKey(thread) ? await reducedFacts(env, thread) : null;
  // The token names the thread as the address did: whoever has it learns no other's.
  const image = f ? await cardUrl(env, thread, 'reduced') : null;
  const origin = String(env.PUBLIC_ORIGIN || '').replace(/\/+$/, '');
  const address = origin ? `${origin}${path}${url.search}` : null;
  console.log(JSON.stringify({ route: 'preview', via: 'unfurler', thread: Boolean(f) }));
  return new Response(request.method === 'HEAD' ? null : previewPage(f, {
    image, level: 'reduced', address, request: asked && asked.kind,
  }), { headers: PAGE_HEADERS });
}

// ---- the picture ------------------------------------------------------------------------------

/**
 * A PNG of the card page `html`, from Browser Run's screenshot (BROWSER_RUN_TOKEN, the account of
 * src/agent/browser.js), its browser time counted for COGS. Throws where it did not answer one.
 */
export async function renderCard(env, html, { fetch = globalThis.fetch } = {}) {
  if (!browserConfigured(env)) {
    throw new Error('Browser Run is not configured');
  }
  const res = await fetch(`${API}/${browserAccount(env)}/browser-run/screenshot`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.BROWSER_RUN_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      html,
      viewport: CARD_SIZE,
      gotoOptions: { waitUntil: 'networkidle0', timeout: 10000 },
      screenshotOptions: { type: 'png' },
    }),
  });
  const ms = Number(res.headers.get('x-browser-ms-used'));
  if (ms > 0) {
    env.meter?.add('browser_run', 'browser_ms', '', ms);
  }
  if (!res.ok || !String(res.headers.get('content-type') || '').startsWith('image/png')) {
    throw new Error(`Browser Run screenshot: ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

const MAX_PICTURE_BYTES = 256 * 1024;
const PICTURE_MS = 3000;

const dataUrl = (type, bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:${type};base64,${btoa(s)}`;
};

/**
 * A picture at https `url` as a `data:` address, or null: a raster image (PNG, JPEG, WebP, GIF, by
 * its bytes, never an SVG) of at most MAX_PICTURE_BYTES, there within PICTURE_MS. A Gravatar of
 * nobody answers 404: no picture, the initials.
 */
async function picture(url, fetch) {
  try {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(PICTURE_MS) });
    if (!res.ok || Number(res.headers.get('content-length')) > MAX_PICTURE_BYTES) {
      return null;
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const type = bytes.length <= MAX_PICTURE_BYTES && sniff(bytes);
    return ['png', 'jpeg', 'webp', 'gif'].includes(type) ? dataUrl(`image/${type}`, bytes) : null;
  } catch {
    return null;
  }
}

/**
 * The pictures of card facts `f` at `level`, as `data:` addresses for `cardDocument`: the
 * customer's icon (a domain's favicon, as `GET /api/favicon` has it, src/favicons.js) and, on the
 * full card, the faces'. Each is fetched here, so that Browser Run's page asks nobody for anything
 * and a picture that is gone is left out, not drawn broken.
 */
export async function cardImages(f, level, {
  fetch = globalThis.fetch, cache, waitUntil = null,
} = {}) {
  const icon = async () => {
    if (!f.icon) {
      return null;
    }
    if (!DOMAIN.test(f.icon)) {
      return picture(f.icon, fetch);
    }
    const res = await faviconProxy(f.icon, { cache, waitUntil, fetchImpl: fetch })
      .catch(() => null);
    return res && res.ok ? dataUrl(res.headers.get('content-type'), new Uint8Array(await res.arrayBuffer())) : null;
  };
  const faces = level === 'full' ? (f.faces || []) : [];
  const [got, ...pics] = await Promise.all([
    icon(), ...faces.map((p) => (p.avatar ? picture(p.avatar, fetch) : null)),
  ]);
  return { icon: got, faces: pics };
}

/**
 * The card of facts `f` at `level` as a PNG: the data center's copy of the same page (the Cache
 * API, by the page's hash with its pictures' addresses, so that a card is rendered once for as
 * long as nothing it says or shows changes), else Browser Run's of the page with its pictures
 * (`cardImages`), kept there. `cache` null keeps none.
 */
export async function cardPng(env, f, level, css, {
  fetch = globalThis.fetch,
  cache = globalThis.caches && globalThis.caches.default,
  waitUntil = null,
} = {}) {
  const named = cardDocument(f, level, css);
  const key = `${String(env.PUBLIC_ORIGIN || 'https://opspile.invalid').replace(/\/+$/, '')}/card-cache/${await sha256(named)}.png`;
  const kept = cache ? await cache.match(key) : null;
  if (kept) {
    return new Uint8Array(await kept.arrayBuffer());
  }
  const images = await cardImages(f, level, { fetch, cache, waitUntil });
  const png = await renderCard(env, cardDocument(f, level, css, images), { fetch });
  if (cache) {
    const put = cache.put(key, new Response(png, {
      headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' },
    })).catch(() => {});
    if (waitUntil) {
      waitUntil(put);
    } else {
      await put;
    }
  }
  return png;
}

/**
 * GET or HEAD `/card/<token>.png`: the card of the token's thread and level, as the thread is now.
 * Null for every other request. Public: the token is the secret, and says which card.
 */
export async function cardResponse(request, env, url, css, options = {}) {
  const m = /^\/card\/([\w.-]+)\.png$/.exec(url.pathname);
  if (!m || !['GET', 'HEAD'].includes(request.method)) {
    return null;
  }
  const notFound = () => new Response('not found\n', { status: 404, headers: { 'cache-control': 'no-store' } });
  const asked = await readCardToken(env, m[1]);
  const f = asked && await factsAt(env, asked.thread, asked.level);
  if (!f) {
    return notFound();
  }
  let png;
  try {
    png = await cardPng(env, f, asked.level, css, options);
  } catch (e) {
    console.warn(JSON.stringify({ route: 'card', error: e.message }));
    return new Response('the card could not be drawn\n', {
      status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '30' },
    });
  }
  return new Response(request.method === 'HEAD' ? null : png, {
    headers: {
      'content-type': 'image/png',
      // Slack's, Teams' and the unfurlers' image proxies keep it; what it says changes as the
      // thread does.
      'cache-control': 'public, max-age=300',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex',
    },
  });
}
