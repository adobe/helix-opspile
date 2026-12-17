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

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/**
 * The threads' reply boxes, by inbox entry: `{ text, from, base }` (boxState). Every change of one
 * is kept in localStorage a moment later (`keepComposer`), so that what was typed and not sent
 * outlives the page. The text of a box changed in place goes through `keepComposer` too.
 */
class Composers extends Map {
  set(key, c) {
    super.set(key, c);
    keepComposer(key);
    return this;
  }

  delete(key) {
    const had = super.delete(key);
    keepComposer(key);
    return had;
  }
}
const state = {
  me: null, team: null, data: null, open: null, compose: null, awaiting: null, sockets: [], live: 0,
  sel: { type: new Set(['conversation']) },
  // Facet values excluded, as klickhaus's negative filters: by facet id, like `sel`.
  not: {},
  order: [], prevKeys: null, shownIds: null, sending: [], sort: 'team', unread: false, show: 'recent', scores: new Map(),
  // The thread list on screen, while it stays the same list (see syncList).
  list: newList(),
  // The simple personal view's customer column: the places it holds while you read (columnPlace).
  column: null,
  cache: new Map(), profiles: new Map(), experts: new Map(), expertsAt: new Map(), expertsOpen: null, headOpen: null, composers: new Composers(), attachments: new Map(), filtering: false,
  // The thread agents' latest turns, by inbox entry: { turn, latest, timer }.
  agents: new Map(),
  // Search (GET /api/search): the query, its words, the answer, and which request is current;
  // `entity`, the name picked among the search box's suggestions (`in=`, ui/searchnames.js), whose
  // threads it is, `q` then being the name it shows.
  search: {
    q: '', words: [], data: null, loading: false, error: null, seq: 0, kbAll: false, entity: null,
  },
  // The message a search hit opens the thread at: { key, id }.
  jump: null,
  // The message being edited in place: { id: '<thread>|<message id>', key, text, as }.
  editing: null,
  // Your reply ↑ asked to edit while it was on its way (`editLast`), opened to edit once it is
  // back from the platform (`openThread`): { key, id: its `state.sending` id, until }.
  editArriving: null,
  // Edits saved and not back from the platform yet, by message: { body, sentAt, saving }.
  edits: new Map(),
  // Messages deleted here (`takeBack`, `deleteNow`), by message: when. They show deleted until the
  // platform says so too.
  deleting: new Map(),
  // Reactions made here and not back from the platform yet, shown as made (`openThread`): by
  // message and emoji, { id, name, remove, at, done }, `done` once the platform took them.
  reacting: new Map(),
};

// The thread list's design explorations (`?design=a|b|c`) are over: A is the list. A choice one
// of them left in this browser is let go.
try { localStorage.removeItem('opspile.design'); } catch { /* storage is off */ }

// ---------------------------------------------------------------- helpers
async function get(path) {
  const res = await fetch(path, { credentials: 'same-origin', headers: state.as ? { 'x-opspile-as': String(state.as) } : {} });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw Object.assign(new Error(body.error || res.status), { status: res.status, busy: Boolean(body.busy) });
  }
  return res.json();
}
/**
 * A failed read that asking again may mend: D1 busy (503, after ui/app.js asked once more), the
 * Worker failing (5xx, 429), or the network (fetch's TypeError). Not a 4xx (gone, not allowed),
 * a sign-in that expired, or an answer that was no JSON.
 */
const transient = (e) => !e.signedOut && (e.status ? e.status === 429 || e.status >= 500 : e instanceof TypeError);
// Dates and times: one formatter each, made once (toLocale*String builds one per call, and a
// long thread asks for hundreds), and each day's label once.
const formatter = (opts) => {
  let f = null; // made when first used: making one takes a while
  return (d) => {
    if (Number.isNaN(d.getTime())) return 'Invalid Date';
    f = f || new Intl.DateTimeFormat(undefined, opts);
    return f.format(d);
  };
};
const SHORT_DATE = formatter({ day: 'numeric', month: 'short' });
const YEAR_DATE = formatter({ day: 'numeric', month: 'short', year: 'numeric' });
const CLOCK = formatter({ hour: 'numeric', minute: '2-digit' });
const LONG_DAY = formatter({ weekday: 'long', month: 'long', day: 'numeric' });
const LONG_YEAR_DAY = formatter({
  weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
});
const WHOLE_TIME = formatter({
  weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
});
const days = new Map();
function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return SHORT_DATE(new Date(iso));
}
const clock = (iso) => CLOCK(new Date(iso));
/** The name of `d`'s day, where it has one: 'Today', 'Yesterday', or ''. */
function nearDay(d, now = new Date()) {
  const day = d.toDateString();
  if (day === now.toDateString()) return 'Today';
  // The day before on the calendar, which is not always 24 hours ago.
  const before = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return day === before.toDateString() ? 'Yesterday' : '';
}
/** The day a message is of, as the feed's divider says it: with its year when that is another. */
function dayLabel(iso, now = new Date()) {
  const d = new Date(iso);
  const near = nearDay(d, now);
  if (near) return near;
  const day = `${d.toDateString()} in ${now.getFullYear()}`;
  if (!days.has(day)) days.set(day, (d.getFullYear() === now.getFullYear() ? LONG_DAY : LONG_YEAR_DAY)(d));
  return days.get(day);
}
/**
 * When a message was posted, with its day: the time alone today, and the day with it before
 * that ("Yesterday at 11:43", "Nov 10 at 11:43", "Nov 10, 2025 at 11:43"), as in Slack. Only
 * the thread's latest message says it so (`timeTag`).
 */
function timeLabel(iso, now = new Date()) {
  const d = new Date(iso);
  const near = nearDay(d, now);
  if (near === 'Today' || Number.isNaN(d.getTime())) return CLOCK(d);
  return `${near || (d.getFullYear() === now.getFullYear() ? SHORT_DATE : YEAR_DATE)(d)} at ${CLOCK(d)}`;
}
/**
 * A message's time in its header: the time of day, as the day is in the divider above, which
 * stays on top of the thread. `dated` is the thread's latest message, which says its day too
 * (`timeLabel`): how long ago the thread was last heard of is what one opens it to see.
 * Pointing at either shows the whole of it: the weekday, the date, the time to the second and
 * its time zone.
 */
const timeTag = (iso, dated = false) => `<time datetime="${esc(iso)}" title="${esc(WHOLE_TIME(new Date(iso)))}">${esc(dated ? timeLabel(iso) : clock(iso))}</time>`;
// `portal` is the customer portal (src/portalsource.js): a platform of the inbox's own.
// A request of the admin team's (see "the admin team's requests") is the inbox's own.
const PLATFORM = {
  slack: 'Slack', teams: 'Teams', discord: 'Discord', portal: 'Portal', request: 'Inbox',
};
const platform = (t) => PLATFORM[t.source] || 'Teams';
// The account a person connects for a platform.
const accountOf = (p) => {
  const on = String(p).split(':')[0];
  return on === 'teams' ? 'Microsoft' : PLATFORM[on] || on;
};
// The account one replies with as oneself in a thread, a channel or a message: its platform's,
// and on Slack its org's, since each Slack org has an app of its own (`slack:<name>`, which
// `/api/me` keys `connected`, `react`, `edit` and `attach` by for the tenants of
// `slack_accounts`; src/slackapps.js). `x` has `source`, and `tenant` or a key that says it.
const tenantOf = (x) => x?.tenant || String(x?.ref || x?.thread || '').split(':')[1] || '';
const accountFor = (x) => (x?.source === 'slack' && state.me?.slack_accounts?.[tenantOf(x)]) || x?.source;
// Which account to connect: in another Slack org than the first, that org's.
const accountName = (account) => `${accountOf(account)} account${String(account).includes(':') ? ' in this Slack org' : ''}`;
// Where an account is connected: `/api/auth/<platform>/start`, with the Slack app's name.
const authStart = (account, files = false) => {
  const [on, app] = String(account).split(':');
  const q = new URLSearchParams({ ...(app ? { app } : {}), ...(files ? { files: '1' } : {}) });
  return `/api/auth/${on}/start${q.size ? `?${q}` : ''}`;
};
const lastOf = (t) => (t.kind === 'alert' ? t.any_at : t.last_at);
// When the list places a thread and says it was active: its last post by a person, else (only
// bots or apps posted) its last message at all, as the inbox API orders it. Never null: a
// thread without a time would sort above every date ("null" > "2026-…").
const activityOf = (t) => String(lastOf(t) || t.any_at || '');
// A domain's favicon comes from the Worker (GET /api/favicon, src/favicons.js): one address per
// domain, which the browser keeps for a week. An https URL (an org's own icon) is as it is.
// A product's icon is an address of the inbox's own (src/techicon.js): as it is too.
const favicon = (domain) => (/^https:\/\/|^\/api\/tech-icon\//.test(domain) ? domain
  : `/api/favicon?domain=${encodeURIComponent(domain)}`);
// The favicons that did not load (Google has none, or it failed), until they are asked again:
// their stand-in is drawn instead, not a broken image each time their place is drawn anew.
const FAV_RETRY_MS = 10 * 60 * 1000;
const favFailed = new Map();
/**
 * A favicon (`favicon(domain)`), as `img[data-fav]`: not lazy, as the icons are small and
 * mostly on screen, and the same domain is one address. `fallback` stands in its place where
 * there is no domain or its image does not load (wireFavicons); re-rendered, it keeps its
 * image (keepFavicons).
 */
function favImg(domain, { cls = '', title = '', alt = '', fallback = '' } = {}) {
  if (!domain) return fallback;
  const src = favicon(domain);
  if (favFailed.get(src) > Date.now()) return fallback;
  return `<img${cls ? ` class="${cls}"` : ''} src="${esc(src)}" alt="${esc(alt)}"${title ? ` title="${esc(title)}"` : ''} data-fav${fallback ? ` data-fb="${esc(fallback)}"` : ''}>`;
}
// A favicon that failed: from the Worker it is never an image without a size (src/favicons.js
// passes on no SVG), so one that is complete without one is broken, also where it failed
// while out of the page (no error event reached the page then).
const favBroken = (img) => img.complete && !img.naturalWidth && img.getAttribute('src').startsWith('/api/favicon');
/** A favicon that does not load gives way to its stand-in, and is not asked again for a while. */
function failFavicon(img) {
  favFailed.set(img.getAttribute('src'), Date.now() + FAV_RETRY_MS);
  if (img.parentNode) img.replaceWith(document.createRange().createContextualFragment(img.dataset.fb || ''));
}
function wireFavicons() {
  addEventListener('error', (e) => { if (e.target.matches?.('img[data-fav]')) failFavicon(e.target); }, true);
}
/**
 * Favicons kept through a re-render: each `img[data-fav]` of `next` (a node or nodes, in the
 * page) gives way to one of `prev` (what it replaced, out of the page now) with the same
 * address, which keeps its image; a new one would be fetched and drawn anew, a flash on every
 * click. Called in the same task as the replacement, before the page is drawn. A broken one
 * gives way to its stand-in instead; `prev` may be null, to mend `next` only (a row back in
 * the page).
 */
function keepFavicons(prev, next) {
  const all = (x) => [x].flat().filter(Boolean).flatMap((n) => (n.querySelectorAll ? [...n.querySelectorAll('img[data-fav]')] : []));
  const pool = new Map();
  for (const img of all(prev)) {
    if (favBroken(img)) { favFailed.set(img.getAttribute('src'), Date.now() + FAV_RETRY_MS); continue; }
    const k = img.getAttribute('src');
    if (!pool.has(k)) pool.set(k, []);
    pool.get(k).push(img);
  }
  for (const img of all(next)) {
    const k = img.getAttribute('src');
    const old = pool.get(k)?.pop();
    if (old) {
      for (const a of [...old.attributes]) if (!img.hasAttribute(a.name)) old.removeAttribute(a.name);
      for (const a of [...img.attributes]) if (a.name !== 'src' && old.getAttribute(a.name) !== a.value) old.setAttribute(a.name, a.value);
      img.replaceWith(old);
    } else if ((!prev && favBroken(img)) || favFailed.get(k) > Date.now()) failFavicon(img);
  }
}
/** `el.innerHTML = html`, keeping the favicons that stay (keepFavicons). */
function setHtml(el, html) {
  const was = document.createDocumentFragment();
  was.append(...el.childNodes);
  el.innerHTML = html;
  keepFavicons(was, el);
}
// An org as the admin team set it up (in Customers): its name and icon, else the slug and
// the favicon of the customer's usual mail domain. `favicon()` takes either.
const orgName = (t) => t.org_name || t.org;
const orgIcon = (t) => t.org_icon || t.customerDomain || null;
const ORG_TYPE = {
  partner: 'Partner', vendor: 'Vendor', internal: 'Internal', public: 'Public',
};
const backlink = (t, label) => (t.permalink
  ? `<a class="back" href="${esc(t.permalink)}" target="_blank" rel="noopener" title="Open in ${platform(t)}">${esc(label || `↗ ${platform(t)}`)}</a>` : '');

const COLORS = ['#c2410c', '#0f766e', '#7c3aed', '#be185d', '#1d4ed8', '#4d7c0f', '#a16207', '#0e7490'];
/** A name's hue, as its index in COLORS (`data-hue`, which the Spectrum 2 look colors by). */
function hueOf(name) { let h = 0; for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % COLORS.length; }
const hue = (name) => COLORS[hueOf(name)];
const initials = (name) => String(name || '?').replace(/\(.*?\)/g, '').split(/[\s,]+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
// Initials underneath, the picture on top: while a picture loads (or when Gravatar has
// none and answers 404), the initials show instead of a blank.
// With a profile key the avatar opens the person's card (`tab`: also by keyboard) instead of
// a plain title tooltip.
function avatar(name, url, cls = '', { key = null, tab = false } = {}) {
  const img = url ? `<img src="${esc(url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : '';
  const who = key
    ? ` data-p="${esc(key)}" role="button" aria-label="${esc(name)}"${tab ? ' tabindex="0"' : ''}`
    : ` title="${esc(name)}"`;
  return `<span class="av ${cls}" data-hue="${hueOf(name)}" style="background:${hue(name)}"${who}>${esc(initials(name))}${img}</span>`;
}

// ---------------------------------------------------------------- profile cards
// Cards come with the inbox and thread payloads (`profiles`, keyed by platform account), so
// hovering costs no request. People without one (no account in D1) get a card from what the
// message says about them. A thread's cards have a person's full mail address for staff
// (`email`, src/profiles.js: their person's, else the account's), the list's only the domain: a
// card keeps the address it learnt.
function mergeProfiles(cards) {
  for (const [k, v] of Object.entries(cards || {})) {
    const was = state.profiles.get(k);
    state.profiles.set(k, was?.email && !v.email && was.domain === v.domain ? { ...v, email: was.email } : v);
  }
}
function profileKey(key, { name, staff, kind, domain, avatar: url, platform: source } = {}) {
  const k = key || `local:${kind || 'person'}:${staff ? 1 : 0}:${domain || ''}:${name}`;
  if (!state.profiles.has(k)) {
    state.profiles.set(k, {
      name, avatar: url || null, platform: source || null, kind: kind || 'person', domain: domain || null,
      relation: kind === 'bot' ? 'bot' : (staff ? 'adobe' : 'customer'), teams: [], local: true,
    });
  }
  return k;
}
const RELATION_LABEL = {
  adobe: 'Adobe', partner: 'Partner', customer: 'Customer', community: 'Community', bot: 'Bot',
};
const RELATION_HINT = {
  adobe: 'Adobe staff',
  partner: 'Works for an Adobe partner',
  customer: 'Not Adobe staff or a known partner',
  community: 'In a public channel, of no known customer or partner',
  bot: 'An app or integration',
};
/**
 * Who someone is in a thread: their card's relation, except in a public channel (an org of type
 * `public`, where people of many orgs post), where a customer's person is the customer's they
 * are by their mail domain (`customer`, src/profiles.js), and anyone else outside Adobe and its
 * partners is the community.
 */
const relationIn = (p, ctx) => {
  const rel = p.relation || 'customer';
  return rel === 'customer' && ctx.type === 'public' && !p.customer ? 'community' : rel;
};

/** The thread a name or avatar belongs to: its row in the list, or the open thread. */
function cardContext(el) {
  const key = el.closest('.t')?.dataset.thread || state.open;
  const t = state.data?.threads.find((x) => x.thread === key) || {};
  const th = state.cache.get(key)?.data?.thread || {};
  return {
    thread: key || null, slug: t.org || th.org || null, org: orgName(t.org ? t : th), icon: orgIcon(t.org ? t : th), customerDomain: t.customerDomain || null, channel: t.channel_name || th.channel_name,
    type: t.org_type || th.org_type || null,
  };
}

// ---------------------------------------------------------------- people in the knowledge bases
// The card of someone on a thread also says who they are in its knowledge bases: the
// description of their Contact (`contacts/<first-last>.md`, docs/ARCHITECTURE.md "Layout") in
// its customer's and its teams', which the inbox asks for when the card first shows
// (GET /api/person), once per thread and person. A click on their picture asks the thread's
// agent about them in the sidebar.
const kbPeople = new Map();
const kbPersonKey = (thread, key) => `${thread}\u0000${key}`;
/** Who `p` (profile key `key`) is in the knowledge bases of `thread`: a promise, kept. */
function kbPerson(thread, key, p) {
  const k = kbPersonKey(thread, key);
  if (!kbPeople.has(k)) {
    const q = new URLSearchParams({ thread });
    if (!p.local) q.set('p', key);
    q.set('name', p.name || '');
    const asked = get(`/api/person?${q}`).then((r) => ({ entries: r.entries || [], person: r.person || null }), () => ({ failed: true }));
    kbPeople.set(k, { pending: true, asked });
    asked.then((r) => kbPeople.set(k, r));
  }
  return kbPeople.get(k);
}
/** A file of a knowledge base, in its team's or customer's page (src/address.js `repoHref`). */
const kbFileHref = (repo, path) => Address.repoHref(repo, { section: 'kb', path });
/** A team's page in Teams, and a node of the Topics page (src/address.js). */
const teamHref = (team) => Address.adminHref({ tab: 'teams', sel: team });
const topicHref = (id) => Address.topicsHref({ sel: id });
const contactHref = (e) => kbFileHref(e.repo, e.path);
/** The card's knowledge-base part: their Contacts' descriptions, or that there is none yet. */
function cardKb(found) {
  if (!found || found.failed) return '';
  if (found.pending) return '<div class="kb pending">Looking in the knowledge bases…</div>';
  if (!found.entries.length) return found.person?.profiles.length ? '' : '<div class="kb none">Not in the knowledge bases yet.</div>';
  return `<div class="kb">${found.entries.map((e) => `<div class="kb-entry">
      <p>${esc(e.description || e.title || 'No summary yet.')}${e.stale ? ' <span class="kb-stale">(may be out of date)</span>' : ''}</p>
      <a href="${esc(contactHref(e))}" target="_blank" rel="noopener" title="${esc(`${e.path} in ${e.repo}`)}">${esc(e.name)} knowledge base</a></div>`).join('')}</div>`;
}
/** Whether the card's person may be asked about in thread `key`'s sidebar (an open one: its agent). */
function mayAskAbout(key, p) {
  if (!key || p.kind === 'bot' || !p.name || state.data?.me?.readonly) return false;
  return state.cache.get(key)?.data ? canSide(key) : true;
}
/** Asks the agent of thread `key` about `name` in its sidebar, opening the thread first. */
async function askAbout(key, name) {
  hideCard();
  if (state.open !== key) {
    recordPick(key);
    await openThread(key);
  }
  if (state.open !== key || !canSide(key)) return;
  await enterSide(key);
  // Asked beside what you typed in the sidebar's box, which stays as it was.
  askSide(key, `What should I know about ${name}?`);
}

/**
 * An Adobe person's part of the card, as their card on their team's overview has it
 * (ui/person.js): their profile on their teams, how often they post, what sets them apart (each a
 * link to it on the Topics page) and the customers they post for the most.
 */
function cardPerson(person) {
  if (!person) return '';
  const profile = Person.profile(person.profiles.map((x) => ({ ...x, href: kbFileHref(x.repo, x.path) })));
  const w = person.work;
  if (!w) return profile ? `<div class="ps-part">${profile}</div>` : '';
  const ctx = {
    topicHref,
    orgHref,
    orgName: (slug, name) => name || slug,
    orgIcon: (slug, icon) => (icon ? favImg(icon) : ''),
  };
  // A few of each: the card is small; their team's overview has the rest.
  const { knows, keys } = Person.work(w, ctx, { most: 3, more: true });
  return `<div class="ps-part">${profile}${w.messages ? Person.freq(person.name, w, w.weeks) : ''}${knows}${keys}</div>`;
}

/**
 * For an Adobe person who does not use the inbox, the card's invitation to it (ui/person.js
 * `Person.invite`): a Slack DM with them, and a message about their busiest team's threads.
 */
function cardInvite(person) {
  if (!person?.invite?.slack) return '';
  const w = person.work;
  const team = w && person.teams.find((t) => t.slug === w.team);
  const text = Person.inviteText({
    name: person.name,
    team,
    threads: w?.threads || 0,
    weeks: w?.weeks || 0,
    customers: (w?.customers || []).map((c) => c.name),
    origin: location.origin,
  });
  return Person.invite({ slack: person.invite.slack, name: person.name, text });
}

/**
 * Where an Adobe person's part will be while the knowledge bases are asked: as tall as it about
 * is, so that the card does not grow under the pointer, or jump above the name, once it comes.
 */
const CARD_WAIT = '<div class="ps-part ps-wait" aria-hidden="true"><span class="ps-w-act"></span><span></span><span></span></div>';

function cardHtml(p, ctx, found, key = null) {
  // An Adobe person as their team's overview shows them: the best of their accounts' name,
  // picture and title, their teams with their role, once the knowledge bases' answer is here.
  const person = found?.person || null;
  const name = person?.name || p.name;
  const title = person?.title || p.title;
  const role = [title, p.company].filter(Boolean).join(', ');
  const rel = relationIn(p, ctx);
  let label = RELATION_LABEL[rel];
  if (rel === 'partner' && p.partner) label = `Partner: ${p.partner}`;
  else if (rel === 'customer' && ctx.type === 'public' && p.customer) label = `Customer: ${p.customer.name}`;
  const where = PLATFORM[p.platform] ? `${PLATFORM[p.platform]} account` : '';
  const rows = [];
  const ico = (d) => favImg(d);
  // The address may be the person's, at another domain than the account's (src/profiles.js).
  if (p.email) rows.push(['Mail', `${ico(p.email.split('@').pop().toLowerCase())}<a href="mailto:${esc(p.email)}">${esc(p.email)}</a><button type="button" class="pc-copy" data-copy-mail="${esc(p.email)}" title="Copy the mail address">Copy</button>`]);
  else if (p.domain) rows.push(['Mail', `${ico(p.domain)}${esc(p.domain)}`]);
  if (person?.teams.length) {
    const team = (t) => `<a href="${esc(teamHref(t.slug))}" title="Open in Teams">${esc(t.name)}</a>${t.role === 'manager' ? ' <span class="tag">Manager</span>' : ''}`;
    rows.push(['Ops teams', `<span class="teams">${person.teams.map(team).join(', ')}</span>`]);
  } else if (p.teams?.length) rows.push(['Ops teams', esc(p.teams.join(', '))]);
  if (ctx.org) {
    const org = cardOrg(ctx.slug) ? `<a href="${esc(orgHref(ctx.slug))}" title="Open in Customers">${esc(ctx.org)}</a>` : esc(ctx.org);
    rows.push(['Channel', `${ico(ctx.icon)}${org}${ctx.channel ? `, ${esc(ctx.channel)}` : ''}`]);
  }
  // A customer from another domain than the channel's customer may be a partner nobody listed;
  // a public channel has no customer of its own.
  const other = rel === 'customer' && ctx.type !== 'public' && p.domain && ctx.customerDomain && p.domain !== ctx.customerDomain;
  // Someone the inbox knows (a person of D1), but not you: followed, the threads they post in
  // are in your personal view (ui/follow.js). A customer's person, of no person of D1, by their
  // account (the card's key), once it is known that they are none.
  let follow = '';
  if (person?.id) follow = person.id !== state.me?.id ? Follow.button({ kind: 'person', id: person.id, name }) : '';
  else if (key && p.kind !== 'bot' && rel !== 'adobe' && !p.local && found && !found.pending) follow = Follow.button({ kind: 'account', id: key, name });
  return `<div class="top">${avatar(name || '?', p.avatar || person?.avatar)}<div>
      <div class="nm">${esc(name || 'unknown')}</div>${role ? `<div class="ttl">${esc(role)}</div>` : ''}</div></div>
    <div class="chips"><span class="rel ${esc(rel)}" title="${esc(RELATION_HINT[rel] || '')}">${esc(label)}</span>
      ${where ? `<span class="tag">${where}</span>` : ''}${follow}</div>
    ${rows.length ? `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>` : ''}
    ${other ? `<div class="note">Not the usual customer domain in this channel (${esc(ctx.customerDomain)}).</div>` : ''}
    ${p.local ? '<div class="note">No account details known yet.</div>' : ''}
    ${found?.pending && rel === 'adobe' ? CARD_WAIT : cardPerson(person)}
    ${cardKb(found)}
    ${cardInvite(person)}
    ${mayAskAbout(ctx.thread, p) ? `<button type="button" class="ask-about" data-ask-about title="Ask the agent in the sidebar. Nothing is posted.">${SIDE_ICON}What should I know about ${esc(p.name)}?</button>` : ''}`;
}

// ---------------------------------------------------------------- customer cards
// A customer's card, on its icon and its name where the inbox shows them (`data-org`): the
// thread's icon in its header, the customer in a row, in the filters and over its threads in the
// list, and the badge of its people's pictures. It is the person's card (`#pcard`), shown and
// hidden the same way: first what the inbox has of the customer, then the numbers of its overview
// in Customers (GET /api/customers/profile, src/orgprofile.js), asked when the card first shows
// and kept a while. It leads to that overview, and picks the customer in the filters.
const ORG_FRESH_MS = 5 * 60 * 1000;
const orgCards = new Map();
/** Whether `org` is a customer of its own: not the threads filed under none yet (`_unassigned`). */
const cardOrg = (org) => Boolean(org) && !String(org).startsWith('_');
/** The customer's overview in Customers (ui/admin.js reads `org`). */
const orgHref = (org) => Address.adminHref({ tab: 'orgs', sel: org });
/** `data-org` on the first element of `html`, and an empty title, so no tooltip covers the card. */
const withOrg = (html, org) => (cardOrg(org) && html ? html.replace(/^<(\w+)/, `<$1 data-org="${esc(org)}" title=""`) : html);
/** What GET /api/customers/profile says of `org`: `{ pending, asked }`, then `{ p }` or `{ failed }`. */
function orgOverview(org, now = Date.now()) {
  const hit = orgCards.get(org);
  if (hit && (hit.pending || now - hit.at < ORG_FRESH_MS)) return hit;
  const asked = get(`/api/customers/profile?${new URLSearchParams({ org })}`).then((p) => ({ p }), () => ({ failed: true }));
  const entry = { pending: true, asked, at: now };
  orgCards.set(org, entry);
  asked.then((r) => { if (orgCards.get(org) === entry) orgCards.set(org, { ...r, at: Date.now() }); });
  return entry;
}
/** The customers of the icons on the list (a domain the admin team set), kept while it is the same. */
const orgDomains = { threads: null, by: new Map() };
/**
 * The customer whose people write from `domain`: that of thread `key` (by its usual domain or its
 * icon), else one on the list whose icon it is. Another thread's usual domain may be a partner's.
 */
function orgOfDomain(domain, key) {
  const d = String(domain || '').toLowerCase();
  if (!d) return null;
  const own = [state.data?.threads.find((x) => x.thread === key), state.cache.get(key)?.data?.thread];
  const mine = own.find((x) => cardOrg(x?.org) && [x.customerDomain, x.org_icon].some((v) => String(v || '').toLowerCase() === d));
  if (mine) return mine.org;
  const threads = state.data?.threads || [];
  if (orgDomains.threads !== threads) {
    orgDomains.threads = threads;
    orgDomains.by = new Map();
    for (const t of threads) {
      if (!cardOrg(t.org)) continue;
      const k = String(t.org_icon || '').toLowerCase();
      if (k && !/^https:/.test(k) && !orgDomains.by.has(k)) orgDomains.by.set(k, t.org);
    }
  }
  return orgDomains.by.get(d) || null;
}
/**
 * What the inbox has of `org` at once: its name, icon and type, and of its threads on the list
 * how many there are, wait on Adobe, are unread, and the latest one's time. `extra` is a thread
 * of it that may not be on the list (the one open).
 */
function orgLocal(org, extra = null) {
  const ts = (state.data?.threads || []).filter((t) => t.org === org);
  const all = extra?.org === org ? [extra, ...ts] : ts;
  const like = all.find((t) => orgIcon(t)) || all[0] || {};
  return {
    name: all.length ? orgName(like) : null,
    icon: orgIcon(like),
    type: like.org_type || null,
    threads: ts.length,
    us: ts.filter((t) => waitingOn(t) === 'Us').length,
    unread: ts.filter((t) => t.unread).length,
    latest: ts.map(activityOf).sort().pop() || null,
  };
}
/** A wait in minutes, in words, as a customer's overview says it (ui/overview.js `wait`). */
function waitWords(min) {
  if (min === null || min === undefined) return null;
  if (min < 60) return `${Math.max(1, Math.round(min))} min`;
  const h = min / 60;
  if (h < 48) return `${h < 10 ? h.toFixed(1).replace(/\.0$/, '') : Math.round(h)} h`;
  return `${Math.round(h / 24)} days`;
}
const ORG_REL = {
  customer: ['customer', 'Customer'], partner: ['partner', 'Partner'], vendor: ['vendor', 'Vendor'], internal: ['adobe', 'Internal'], public: ['community', 'Public'],
};
/** The part of the card from its overview: how much it says, how soon it is answered, who and what. */
function orgCardOverview(name, found) {
  if (!found || found.failed) return '';
  if (found.pending) return '<div class="kb pending">Loading\u2026</div>';
  const { p } = found;
  const messages = (p.activity?.messages || []).reduce((s, v) => s + v, 0);
  const last = (p.channels || []).map((c) => c.last).filter(Boolean).sort().pop() || null;
  const freq = messages ? Person.freq(name, {
    messages, threads: p.threadCount || 0, weekly: p.activity.messages, last,
  }, p.weeks?.length || p.activity.messages.length) : '';
  const rows = [];
  const a = p.answers || {};
  const wait = waitWords(a.median);
  if (wait) rows.push([a.by === 'them' ? 'Answers' : 'Answered', `${a.by === 'them' ? 'Adobe in' : 'by Adobe in'} ${esc(wait)}, typically`]);
  const people = (p.people || []).slice(0, 5);
  if (people.length) {
    const more = (p.peopleCount || 0) - people.length;
    rows.push(['People', `<span class="oc-faces">${people.map((x) => Person.face(x.name, x.avatar, { cls: 'small', attrs: ` role="img" aria-label="${esc(x.name)}" title="${esc([x.name, x.title].filter(Boolean).join(', '))}"` })).join('')}${more > 0 ? `<span class="oc-more">+${more}</span>` : ''}</span>`]);
  }
  const teams = (p.teams || []).slice(0, 3);
  if (teams.length) rows.push(['Teams', `<span class="teams">${teams.map((t) => `<a href="${esc(teamHref(t.slug))}" title="Open in Teams">${esc(t.name)}</a>`).join(', ')}</span>`]);
  const list = rows.length ? `<dl class="oc-rows">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>` : '';
  // What its threads are about and show, as a person's card has theirs: each to the Topics page.
  const areas = (p.areas || []).slice(0, 3);
  const tech = (p.tech || []).filter((t) => t.threads).slice(0, 3);
  const knows = [
    areas.length ? `<dt>Topics</dt><dd>${areas.map((x) => Person.chip(x.name, x.threads, { href: topicHref(`tag:${x.id}`) })).join('')}</dd>` : '',
    tech.length ? `<dt>Products</dt><dd>${tech.map((t) => Person.chip(t.name, t.threads, { cls: 'tech', href: topicHref(`product:tech:${t.tech}`) })).join('')}</dd>` : '',
  ].join('');
  const parts = `${freq}${list}${knows ? `<dl class="ps-knows">${knows}</dl>` : ''}`;
  return parts ? `<div class="ps-part">${parts}</div>` : '';
}
/**
 * A customer's card: its icon and name, its type, its threads on the list and where this one is,
 * then its overview's part (orgCardOverview), and the way to its overview and to its threads.
 * `ctx` is cardContext's; `open` the thread's link on its platform, from the header's icon.
 */
function orgCardHtml(org, local, found, ctx = {}, open = null) {
  const o = found?.p?.org || {};
  const name = o.name || local.name || org;
  const icon = local.icon || o.icon || o.domain;
  const [rel, label] = ORG_REL[o.type || local.type] || ORG_REL.customer;
  const channels = found?.p ? found.p.channelCount || 0 : null;
  const sub = [channels ? Person.plural(channels, 'channel') : '', o.domain || ''].filter(Boolean).join(', ');
  const rows = [];
  if (local.threads) {
    const parts = [Person.plural(local.threads, 'thread'), local.us ? `${local.us} waiting on us` : '', local.unread ? `${local.unread} unread` : ''];
    rows.push(['Here', esc(parts.filter(Boolean).join(', '))]);
  }
  if (ctx.slug === org && ctx.channel) {
    const there = open ? ` <a href="${esc(open.href)}" target="_blank" rel="noopener">Open in ${esc(open.platform)}</a>` : '';
    rows.push(['Channel', `${esc(ctx.channel)}${there}`]);
  }
  if (local.latest) rows.push(['Active', esc(Person.ago(local.latest))]);
  const only = state.sel.customer?.size === 1 && state.sel.customer.has(org);
  return `<div class="top"><span class="logo oc-logo">${tile(name)}${icon ? favImg(icon) : ''}</span><div>
      <div class="nm">${esc(name)}</div>${sub ? `<div class="ttl">${esc(sub)}</div>` : ''}</div></div>
    <div class="chips"><span class="rel ${rel}">${label}</span>${Follow.button({ kind: 'org', id: org, name })}</div>
    ${rows.length ? `<dl class="oc-here">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>` : ''}
    ${orgCardOverview(name, found)}
    <div class="oc-acts"><a class="oc-act primary" href="${esc(orgHref(org))}">Open profile</a><button type="button" class="oc-act" data-org-only="${only ? '' : esc(org)}">${only ? 'All customers' : `Only ${esc(name)}`}</button></div>`;
}
/**
 * Copies the person card's mail address (`button`'s), and says so on the button for a moment;
 * so too when the browser refuses. The card stays open.
 */
async function copyMail(button) {
  let said = 'Copied ✓';
  try {
    await navigator.clipboard.writeText(button.dataset.copyMail);
  } catch {
    said = 'Could not copy';
  }
  button.textContent = said;
  setTimeout(() => { if (button.isConnected) button.textContent = 'Copy'; }, 1500);
}
/** Picks only `org` in the filters, or (empty) all customers again. */
function onlyOrg(org) {
  hideCard();
  if (org) {
    state.sel.customer = new Set([org]);
    state.not.customer?.delete(org);
    if (!state.not.customer?.size) delete state.not.customer;
  } else delete state.sel.customer;
  render();
  toUrl();
}

const card = { el: null, target: null, showTimer: 0, hideTimer: 0, pointer: 'mouse' };

// The floating panels that are not popovers (`.s2-float`, ui/spectrum.css) fade in as their
// `hidden` goes and out as it comes back, as the stylesheet says; these are what it cannot say.
/** Once panel `el` has faded out, `then` (empty it, take it off the page), unless it is back. */
function afterFade(el, then) {
  el.__fade = (el.__fade || 0) + 1;
  const fade = el.__fade;
  const done = () => { if (el.hidden && el.__fade === fade) then(); };
  Promise.all(el.getAnimations().map((a) => a.finished)).then(done, done);
}
/** Shows panel `el`, drawn again while it was open, where it was: it does not arrive again. */
function stayShown(el) {
  el.classList.add('s2-still');
  el.hidden = false;
  getComputedStyle(el).getPropertyValue('opacity');
  el.classList.remove('s2-still');
}
/** The panels drawn open in `node` (the suggestions' dropdown) that were open in `was` stay. */
function keepShown(was, node) {
  if (!was || !node) return;
  const open = new Set([...was.querySelectorAll('.s2-float:not([hidden])')].map((el) => el.className));
  for (const el of node.querySelectorAll('.s2-float:not([hidden])')) if (open.has(el.className)) stayShown(el);
}
/**
 * The size of panel `el` as it will be shown, laid out unseen while it is hidden; `done(size)`
 * places it (`.s2-up` when it opens above), and it is shown from there.
 */
function measureFloat(el, done) {
  if (!el.hidden) { done({ w: el.offsetWidth, h: el.offsetHeight }); return; }
  el.classList.add('s2-measure');
  done({ w: el.offsetWidth, h: el.offsetHeight });
  // Where it settles from is the way it opens, known only now.
  getComputedStyle(el).getPropertyValue('translate');
  el.classList.remove('s2-measure');
  el.hidden = false;
}
function cardEl() {
  if (card.el) return card.el;
  const el = document.createElement('div');
  el.id = 'pcard';
  el.className = 'pcard s2-float';
  el.setAttribute('role', 'tooltip');
  el.hidden = true;
  el.addEventListener('pointerenter', () => clearTimeout(card.hideTimer));
  el.addEventListener('pointerleave', (e) => { if (e.pointerType !== 'touch') hideCardSoon(); });
  document.body.append(el);
  card.el = el;
  return el;
}
function showCard(target) {
  clearTimeout(card.showTimer);
  clearTimeout(card.hideTimer);
  drawCard(target);
}
/** Fills the card for `target` and places it; again when its knowledge-base part comes. */
function drawCard(target) {
  const { org } = target.dataset;
  const p = org ? null : state.profiles.get(target.dataset.p);
  if ((!org && !p) || !target.isConnected) return;
  const el = cardEl();
  if (card.target && card.target !== target) card.target.removeAttribute('aria-describedby');
  const ctx = cardContext(target);
  let html;
  if (org) {
    const found = orgOverview(org);
    if (found.pending) found.asked.then(() => { if (card.target === target && !el.hidden) drawCard(target); });
    const open = target.closest('#pane .ph') && target.matches('a[href]') ? { href: target.href, platform: platform(state.cache.get(ctx.thread)?.data?.thread || {}) } : null;
    html = orgCardHtml(org, orgLocal(org, state.cache.get(ctx.thread)?.data?.thread), found, ctx, open);
  } else {
    const found = ctx.thread && p.kind !== 'bot' ? kbPerson(ctx.thread, target.dataset.p, p) : null;
    if (found?.pending) found.asked.then(() => { if (card.target === target && !el.hidden) drawCard(target); });
    html = cardHtml(p, ctx, found, target.dataset.p);
  }
  el.classList.toggle('ocard', Boolean(org));
  setHtml(el, html);
  card.target = target;
  target.setAttribute('aria-describedby', 'pcard');
  // Below the name or avatar, or above it when there is no room; always on screen. A customer's
  // in the filters is beside its card, which stays out (a rail's) while its card shows.
  const r = target.getBoundingClientRect();
  const filter = target.closest('#filters .card');
  const main = document.querySelector('main');
  if (filter && main?.classList.contains('rail') && !main.classList.contains('railopen')) {
    main.classList.add('railopen');
    card.rail = true;
  }
  measureFloat(el, ({ w, h }) => {
    if (filter) {
      el.classList.remove('s2-up');
      el.style.top = `${Math.max(8, Math.min(r.top - 12, window.innerHeight - h - 8))}px`;
      // The row's right edge: a rail's rows keep their full width while it slides out.
      const right = Math.max(filter.getBoundingClientRect().right, target.closest('.fr')?.getBoundingClientRect().right || 0);
      el.style.left = `${Math.max(8, Math.min(right + 6, window.innerWidth - w - 8))}px`;
      return;
    }
    let top = r.bottom + 6;
    const up = top + h > window.innerHeight - 8;
    if (up) top = Math.max(8, r.top - h - 6);
    el.classList.toggle('s2-up', up);
    el.style.top = `${top}px`;
    el.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
  });
}
function hideCard() {
  clearTimeout(card.showTimer);
  clearTimeout(card.hideTimer);
  if (card.rail) document.querySelector('main')?.classList.remove('railopen');
  card.rail = false;
  if (card.el) card.el.hidden = true;
  card.target?.removeAttribute('aria-describedby');
  card.target = null;
}
function hideCardSoon() {
  clearTimeout(card.hideTimer);
  card.hideTimer = setTimeout(hideCard, 160);
}
/** After a re-render: a card whose name or avatar is gone goes too. */
function cardGone() {
  if (card.target && (!card.target.isConnected || card.target.closest?.('.leaving'))) hideCard();
  reactionTipGone();
}

/** What a card shows on: a person's name or picture, a customer's icon or name. */
const CARD_ON = '[data-p], [data-org]';
function wireCards() {
  const hovering = (e) => e.pointerType === 'mouse' || e.pointerType === 'pen';
  document.addEventListener('pointerdown', (e) => { card.pointer = e.pointerType; }, true);
  document.addEventListener('pointerover', (e) => {
    if (!hovering(e)) return;
    const t = e.target.closest(CARD_ON);
    if (t) {
      clearTimeout(card.hideTimer);
      if (card.target === t) return;
      clearTimeout(card.showTimer);
      // Quick when moving from one person to the next, a pause before the first.
      card.showTimer = setTimeout(() => showCard(t), card.target ? 60 : 350);
    }
  });
  document.addEventListener('pointerout', (e) => {
    if (!hovering(e)) return;
    const t = e.target.closest(CARD_ON);
    if (!t || (e.relatedTarget && t.contains(e.relatedTarget))) return;
    clearTimeout(card.showTimer);
    if (card.target) hideCardSoon();
  });
  // A tap shows the card (and does not open the thread underneath); a tap elsewhere hides it.
  // A click on someone's picture, or on the card's question, asks the agent about them.
  document.addEventListener('click', (e) => {
    const ask = e.target.closest('#pcard [data-ask-about]');
    if (ask && card.target) {
      e.preventDefault();
      const ctx = cardContext(card.target);
      askAbout(ctx.thread, state.profiles.get(card.target.dataset.p)?.name);
      return;
    }
    const only = e.target.closest('#pcard [data-org-only]');
    if (only) {
      e.preventDefault();
      onlyOrg(only.dataset.orgOnly);
      return;
    }
    const mail = e.target.closest('#pcard [data-copy-mail]');
    if (mail) {
      e.preventDefault();
      copyMail(mail);
      return;
    }
    const t = e.target.closest(CARD_ON);
    const face = t?.matches('.av[data-p]') && card.pointer !== 'touch' && !t.closest('.t[data-hit]') && state.profiles.get(t.dataset.p);
    if (face && mayAskAbout(cardContext(t).thread, face)) {
      e.preventDefault();
      e.stopPropagation();
      askAbout(cardContext(t).thread, face.name);
      return;
    }
    // A tap on a customer's icon in the filters still picks it, and its link in the header opens it.
    const taps = t && !(t.dataset.org && t.closest('.fr, a[href]'));
    if (taps && card.pointer === 'touch') {
      e.preventDefault();
      e.stopPropagation();
      if (card.target === t) hideCard(); else showCard(t);
      return;
    }
    if (card.target && !e.target.closest('#pcard') && t !== card.target) hideCard();
  }, true);
  document.addEventListener('focusin', (e) => {
    const t = e.target.closest?.(CARD_ON);
    if (t && t.matches(':focus-visible')) showCard(t);
  });
  document.addEventListener('focusout', (e) => {
    if (card.target && e.target === card.target && !card.el.contains(e.relatedTarget)) hideCard();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && card.target) { e.preventDefault(); hideCard(); return; }
    // Enter on a link or a button of its own (the header's icon, a filter) does what it does.
    const t = e.target.closest?.('[data-p], [data-org][role="button"]');
    if (t && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      if (card.target === t) hideCard(); else showCard(t);
    }
  });
  // Native scrolling moves the name away from a fixed card: let the card go.
  document.addEventListener('scroll', (e) => { if (card.target && !card.el.contains(e.target)) hideCard(); }, true);
  window.addEventListener('resize', hideCard);
}

// Emoji names to characters: Slack's standard names, filled in from src/emoji.js where the page
// is served (src/page.js), then Teams reaction types and names workspaces give their own
// emoji. Other platforms' names and spellings of them (`facepalm`, `thumbs-up`) are found too
// (src/emojinames.js). A workspace's own emoji are images (see `ownEmoji`); anything else is
// shown by name.
const SLACK_EMOJI = /* SLACK_EMOJI */ { names: {}, skin: [] };
const EMOJI = Object.assign(Object.create(null), {
  like: '👍', heart: '❤️', laugh: '😆', surprised: '😮', sad: '😢', angry: '😠', facepalm: '🤦', rofl: '🤣',
  ack: '✅', done: '✅', yes: '✅', no: '❌', thank_you: '🙏', thanks: '🙏',
  // Used by the reaction bar; also in Slack's table, here so dev and tests show them too.
  white_check_mark: '✅', heavy_check_mark: '✔️', eyes: '👀', pray: '🙏', '+1': '👍', thumbsup: '👍',
  grinning: '😀', rocket: '🚀', ring_buoy: '🛟', joy: '😂', open_mouth: '😮', tada: '🎉',
}, SLACK_EMOJI.names);
const SKIN_TONES = new Set(SLACK_EMOJI.skin);
const emojiCanonical = Markdown.emojiLookup(EMOJI, SLACK_EMOJI.aliases || {}, SKIN_TONES);
// `wave::skin-tone-3`: the tone modifier goes after the first code point, in place of a VS16.
function emojiByName(name) {
  const [base, tone] = String(emojiCanonical(name) || '').split('::skin-tone-');
  const c = EMOJI[base];
  if (!c || !tone) return c;
  const [first, ...rest] = [...c];
  if (rest[0] === '\uFE0F') rest.shift();
  return [first, String.fromCodePoint(0x1f3fb + Number(tone) - 2), ...rest].join('');
}
// A name, without the colons a Discord custom reaction is stored with.
const emojiBare = (name) => String(name).replace(/^:|:$/g, '');
const emoji = (name) => {
  const bare = emojiBare(name);
  return emojiByName(bare) || (/^\p{Extended_Pictographic}/u.test(bare) ? bare : `:${bare}:`);
};
// `:name:` in text, with an optional `::skin-tone-N`.
// A `:name:` on its own, not in a word, a time or an address (`EMOJI_CODE`, src/ui-markdown.js).
const EMOJI_CODE = /(?<![\p{L}\p{N}]):([a-z0-9_+-]+(?:::skin-tone-[2-6])?):(?![\p{L}\p{N}])/gu;
// Slack's custom emoji (GET /api/emoji/custom, src/shortcodes.js): `images` by name, `aliases`
// of a standard emoji, `complete` once Slack said. `closest`: names with neither, the emoji
// Clef picks (GET /api/emoji/closest). `names` and `alike`: the composer's tables, with them.
// `version` changes with any of this, so what shows them is rendered again.
const ownEmoji = {
  images: new Map(),
  aliases: new Map(),
  complete: false,
  closest: new Map(),
  names: SLACK_EMOJI.names,
  alike: SLACK_EMOJI.aliases || {},
  version: 0,
};
// Names asked about in a page's life, and how many a request takes (MAX_ASK, src/shortcodes.js).
const CLOSEST_MAX = 40;
const CLOSEST_BATCH = 3;
const closestAsked = new Set();
const closestWaiting = [];
let closestBusy = false;

/** Shows the workspace's emoji where they are named: the thread list and the open thread. */
function showOwnEmoji() {
  ownEmoji.version += 1;
  render();
  if (state.open) openThread(state.open, { live: true, cached: true });
}

async function askClosest() {
  if (closestBusy) return;
  closestBusy = true;
  while (closestWaiting.length) {
    const names = closestWaiting.splice(0, CLOSEST_BATCH);
    try {
      // eslint-disable-next-line no-await-in-loop
      const found = Object.entries((await get(`/api/emoji/closest?names=${encodeURIComponent(names.join(','))}`)).emoji || {});
      for (const [name, near] of found) ownEmoji.closest.set(name, near);
      if (found.length) showOwnEmoji();
    } catch { /* they stay names */ }
  }
  closestBusy = false;
}

/** A name with neither a character nor an image: Clef may know a close one. */
function wantClosest(name) {
  if (!ownEmoji.complete || name.length < 2 || !/[a-z]/.test(name)) return;
  if (closestAsked.has(name) || closestAsked.size >= CLOSEST_MAX) return;
  closestAsked.add(name);
  closestWaiting.push(name);
  setTimeout(askClosest, 300);
}

async function loadOwnEmoji() {
  try {
    const { images = {}, aliases = {}, complete } = await get('/api/emoji/custom');
    Object.assign(ownEmoji, {
      images: new Map(Object.entries(images)),
      aliases: new Map(Object.entries(aliases)),
      complete: Boolean(complete),
      names: { ...SLACK_EMOJI.names, ...images },
      alike: { ...SLACK_EMOJI.aliases, ...aliases },
    });
    showOwnEmoji();
  } catch { /* they stay names */ }
}

/**
 * An emoji name as HTML: its image, its character, or the emoji Clef finds closest, marked as
 * such; undefined for a name there is none of, which asks Clef for its closest (only names on
 * their own come here, `EMOJI_CODE`). `slack: false` for a reaction of another
 * platform: Teams stores `like`, which a Slack workspace may have an emoji of its own for.
 */
function emojiHtml(name, { slack = true } = {}) {
  const bare = emojiBare(name);
  const [base] = bare.split('::skin-tone-');
  const src = slack && ownEmoji.images.get(base);
  if (src) return `<img class="emoji" src="${esc(src)}" alt=":${esc(base)}:" title=":${esc(base)}:" loading="lazy">`;
  const c = emojiByName((slack && ownEmoji.aliases.get(base)) || bare);
  if (c) return esc(c);
  if (/^\p{Extended_Pictographic}/u.test(bare)) return esc(bare);
  const near = ownEmoji.closest.get(base);
  if (near) return `<span class="emoji-near" title=":${esc(base)}: (closest match)">${esc(emojiByName(near))}</span>`;
  wantClosest(base);
  return undefined;
}
/** A reaction, or a suggestion, as HTML: as `emojiHtml`, or its name. */
const emojiChip = (name, source = 'slack') => emojiHtml(name, { slack: source === 'slack' }) || esc(emoji(name));
// Reactions by Slack name (the server turns them into Teams emoji). The quick ones show on
// hovering a message, like in Slack; some of them steer the inbox (see SIGNAL_HINT).
const QUICK = ['white_check_mark', 'eyes', 'pray', '+1', 'grinning', 'rocket', 'ring_buoy'];
const PICKER = [...QUICK, 'heavy_check_mark', 'heart', 'joy', 'open_mouth', 'tada'];
const SIGNAL_HINT = {
  white_check_mark: 'resolve',
  heavy_check_mark: 'resolve',
  eyes: 'I\'m on it',
  pray: 'thanks, nothing pending',
  ring_buoy: 'ask the team for help',
};

// Markdown: micromark, with chat's line breaks, mentions and emoji (src/ui-markdown.js, put
// into the page as `Markdown`). Images from Slack and Teams go through the inbox's media
// proxy, which adds the platform's credentials.
// Full names of people the open thread may mention, so "@Ada Lovelace" shows as one mention,
// and who they are (Adobe, partner, customer, bot), so mentions of people outside Adobe stand
// out. Teams mentions some people as "@Last, First": that form is known too.
// A mention shows the person's profile card, as their avatar does: their account's (`keys`, a
// name to a profile key: the thread's authors, then the accounts the server found for the
// names), else one from who the name says they are.
let mentionNames = null;
let mentionKinds = new Map();
let mentionKeys = new Map();
const mentionKindOf = (name) => mentionKinds.get(String(name).toLowerCase());
const nameForms = (name) => {
  const parts = String(name).trim().split(/\s+/);
  return parts.length < 2 ? [name] : [name, `${parts[parts.length - 1]}, ${parts[0]}`];
};
/** The profile key of the card a mention of `name` shows, or undefined: none. */
function mentionKeyOf(name) {
  const key = mentionKeys.get(String(name).toLowerCase());
  if (key) return key;
  const kind = mentionKindOf(name);
  if (!kind) return undefined;
  const k = profileKey(null, { name, staff: kind === 'adobe', kind: kind === 'bot' ? 'bot' : 'person' });
  const p = state.profiles.get(k);
  if (p.local) p.relation = kind;
  return k;
}
// Each distinct set of names gets a short id, for the cache of rendered messages below.
let mentionSet = '';
const mentionSets = new Map();
function setMentionNames(names, kinds = new Map(), keys = new Map()) {
  mentionNames = Markdown.mentionPattern(names);
  mentionKinds = new Map();
  for (const [name, kind] of kinds) {
    for (const f of nameForms(name)) {
      const k = f.toLowerCase();
      // A name that stands for people of different kinds says nothing.
      mentionKinds.set(k, mentionKinds.has(k) && mentionKinds.get(k) !== kind ? undefined : kind);
    }
  }
  mentionKeys = new Map();
  for (const [name, key] of keys) {
    for (const f of nameForms(name)) {
      const k = f.toLowerCase();
      if (!mentionKeys.has(k)) mentionKeys.set(k, key);
    }
  }
  const source = `${mentionNames ? mentionNames.source : ''}\u0000${[...mentionKinds].join(';')}\u0000${[...mentionKeys].join(';')}`;
  if (!mentionSets.has(source)) mentionSets.set(source, String(mentionSets.size));
  mentionSet = mentionSets.get(source);
}
// Channels the open thread's messages name (`#name`, or the `#C…` id Slack sent without the
// name; src/channelrefs.js): links to where their threads are, in the view on screen if it
// has them, with the channel's customer picked, else to the channel on its platform.
let channelRefs = new Map();
let channelSet = '';
const channelSets = new Map();
function channelLink(c) {
  // The customer's threads only, nothing else filtered.
  const query = c.org ? { 'f.customer': c.org } : { filters: 'none' };
  const name = c.name ? `#${c.name}` : 'The channel';
  const inPersonal = c.personal && (personal() || !c.teams.length);
  const team = !inPersonal && (c.teams.includes(state.team) ? state.team : c.teams[0]);
  const where = c.org ? `${customerName(c.org)} in ` : '';
  if (inPersonal) return { name: c.name, href: Address.inboxHref({ query }), inbox: true, title: `${name}: ${where}Personal` };
  if (team) return { name: c.name, href: Address.inboxHref({ team, query }), inbox: true, title: `${name}: ${where}${viewName(team)}` };
  return c.url ? { name: c.name, href: c.url, title: `Open ${name} in ${platform(c)}` } : undefined;
}
function setChannelRefs(list) {
  channelRefs = new Map();
  for (const c of list || []) {
    const link = channelLink(c);
    if (!link) continue;
    channelRefs.set(c.id, link);
    if (c.name && !channelRefs.has(c.name.toLowerCase())) channelRefs.set(c.name.toLowerCase(), link);
  }
  const source = JSON.stringify([...channelRefs]);
  if (!channelSets.has(source)) channelSets.set(source, String(channelSets.size));
  channelSet = channelSets.get(source);
}
const channelOf = (token) => channelRefs.get(token) || channelRefs.get(token.toLowerCase());
// Channels that links in the open thread's messages are to, on any platform (a Teams channel's
// in a Slack message; src/channelurl.js): as above, keyed by `source:id`. One in none of the
// viewer's inboxes keeps its link to the platform.
let channelUrls = new Map();
function setChannelLinks(list) {
  channelUrls = new Map();
  for (const c of list || []) {
    // Not in the viewer's inbox: the link keeps its own address, whatever `url` says.
    const link = channelLink({ ...c, url: c.url || '#' });
    channelUrls.set(`${c.source}:${c.id}`, link.inbox ? link : { ...link, href: undefined });
  }
  const source = `${JSON.stringify([...channelRefs])}\u0000${JSON.stringify([...channelUrls])}`;
  if (!channelSets.has(source)) channelSets.set(source, String(channelSets.size));
  channelSet = channelSets.get(source);
}
const channelUrlOf = (href) => channelUrls.get(Markdown.channelUrlKey(href));
// Slack message permalinks the open thread names (src/slacklinks.js): a card, and a way to
// open the thread here. Keyed by `channel:id`, so the workspace host does not matter.
let slackLinks = new Map();
let slackSet = '';
const slackSets = new Map();
/** Thread `thread` (customer `org`'s, where known) in the view on screen, with its filters. */
function pileHref(thread, org = orgOfThread(thread)) {
  return Address.inboxHref({
    team: personal() ? null : state.team, thread, org, query: viewQuery(),
  });
}
function setSlackLinks(list) {
  slackLinks = new Map();
  for (const link of list || []) slackLinks.set(`${link.channel}:${link.id}`, link);
  const source = JSON.stringify(list || []);
  if (!slackSets.has(source)) slackSets.set(source, String(slackSets.size));
  slackSet = slackSets.get(source);
}
const attrText = (s) => String(s).replace(/&(amp|lt|gt|quot|#39|#x27);/g, (_, e) => ({
  amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'",
}[e]));
function slackOf(url) {
  const key = Markdown.slackMessageKey(url);
  const hit = key && slackLinks.get(key);
  if (!hit) return undefined;
  const authorKey = hit.authorKey || (hit.author ? profileKey(null, { name: hit.author, platform: 'slack' }) : '');
  return { ...hit, authorKey, href: pileHref(hit.thread) };
}
const slackMenu = { el: null };
function closeSlackChoice() { if (slackMenu.el) slackMenu.el.hidden = true; }
/** A Slack permalink the inbox knows: offer this thread, or Slack. */
function openSlackChoice(a) {
  if (!slackMenu.el) {
    const el = document.createElement('div');
    el.className = 'linkpick s2-float';
    el.setAttribute('role', 'menu');
    el.hidden = true;
    document.body.append(el);
    slackMenu.el = el;
  }
  const el = slackMenu.el;
  el.innerHTML = `<a role="menuitem" href="${esc(a.dataset.pile)}" data-thread="${esc(a.dataset.thread)}">Open in Opspile</a>`
    + `<a role="menuitem" href="${esc(a.getAttribute('href'))}" target="_blank" rel="noopener">Open in Slack</a>`;
  el.hidden = false;
  const r = a.getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  el.style.top = `${Math.max(8, Math.min(r.bottom + 6, window.innerHeight - h - 8))}px`;
  el.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
}
/** Letters and digits only, lowercased: `Acme Corp` and `acme-corp` are the same name. */
const bareName = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/**
 * A customer portal channel's customer, when it says more than the channel's name: a customer's
 * second channel is only numbered (`aem-acme-2`), so its organization tells it apart (as
 * src/platforms.js `portalGroup`).
 */
const portalGroup = (source, name, group) => (source === 'portal' && group
  && bareName(group) !== bareName(name) ? String(group).trim() : '');
/**
 * A channel's name as people know it: on Teams with its team first (`acme › Releases`), and a
 * team's default channel (Main, General before Teams renamed it) as the team alone, since every
 * team has one; on the customer portal with its customer's organization first (`Acme Inc. ›
 * aem-acme-2`); elsewhere its name.
 */
const channelTitle = (source, name, group) => {
  const org = portalGroup(source, name, group);
  if (org) return `${org} › ${name}`;
  if (source !== 'teams' || !group) return name;
  return /^(main|general)$/i.test(String(name || '').trim()) ? group : `${group} › ${name}`;
};
/** A title with the channel ids in it (`#C…`) as the channels' names. */
const channelNames = (s) => String(s || '').replace(Markdown.CHANNEL_REF, (m, before, token) => {
  const c = channelRefs.get(token);
  return c && c.name ? `${before}#${c.name}` : m;
});
/** A channel link in a message (`a[data-inbox]`): the inbox, with its filters, in this tab. */
function openInbox(href) {
  flushPlace();
  // The thread closes first: loading the other view must not write it into the new address.
  state.open = null;
  history.pushState(null, '', Address.legacyInbox(href) || href);
  window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
}
/** A pasted Opspile, Teams or Slack message URL, or null for anything else. */
function pastedThreadLink(text) {
  let url;
  try {
    url = new URL(String(text || '').trim());
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  // An address of the inbox, of any deployment, and one from before (src/address.js).
  const inbox = Address.readInbox(url);
  if (inbox) return inbox.thread ? { thread: inbox.thread, message: inbox.hash.get('m') } : null;
  const teams = url.hostname === 'teams.microsoft.com'
    && /^\/l\/message\/[^/]+\/\d+/.test(url.pathname);
  const slack = url.hostname.endsWith('.slack.com')
    && /^\/archives\/[^/]+\/p\d{16}/.test(url.pathname);
  return teams || slack ? { ref: url.href } : null;
}
let pastedLinkSequence = 0;
/** Pasting a link opens its thread, except in another text box (including the composer). */
function wirePastedLinks() {
  document.addEventListener('paste', async (e) => {
    const target = e.target;
    const search = target === $('q');
    if (!search && target.closest?.('input, textarea, [contenteditable="true"], [role="textbox"]')) return;
    const text = e.clipboardData?.getData('text/plain')?.trim();
    const link = pastedThreadLink(text);
    if (!link) return;
    e.preventDefault();
    const sequence = ++pastedLinkSequence;
    if (link.thread) {
      clearSearch();
      if (link.message) openMessage(link.thread, link.message, { linked: true });
      else openThread(link.thread);
      return;
    }
    if (search) {
      target.value = text;
      runSearch(text);
    }
    let res;
    try {
      res = await request('POST', '/api/thread/resolve', { ref: text });
    } catch (error) {
      if (sequence === pastedLinkSequence) toast(`Could not open that link: ${error.message}.`);
      return;
    }
    if (sequence !== pastedLinkSequence) return;
    if (res.ok) {
      clearSearch();
      openThread(res.data.thread);
    } else if (res.status !== 404) {
      toast(res.data.error || `Could not open that link (${res.status}).`);
    }
  });
}
// Slack, Teams and Discord images come through the Worker, with the app's credentials; a Teams
// image with its thread, so the Worker serves its copy from pile 1 (SharePoint files only so).
const MEDIA = /^https:\/\/(files\.slack\.com\/|graph\.microsoft\.com\/|[a-z0-9-]+\.sharepoint\.com\/|(cdn\.discordapp\.com|media\.discordapp\.net)\/attachments\/)/i;
// A file of the customer portal (src/portal/ids.js `portalFileRef`): the portal's own address,
// which only its customers open. The inbox shows it through the Worker, for its thread.
const PORTAL_FILE = /^https:\/\/[^/?#\s]+\/api\/file\/f[0-9a-z]{16}\/[^/?#\s]+$/;
const portalFile = (u, thread) => /^portal:/.test(thread || '') && PORTAL_FILE.test(u);
// A Slack image says its thread only where there is more than one Slack org: the Worker reads it
// as that org's app then (src/slackapps.js), and checks that the thread is the viewer's to see.
const withThread = (thread) => /^(teams|portal):/.test(thread)
  || (/^slack:/.test(thread) && Object.keys(state.me?.slack_accounts || {}).length > 0);
const proxied = (u, thread) => (MEDIA.test(u) || portalFile(u, thread) ? `/api/media?u=${encodeURIComponent(u)}${thread && withThread(thread) ? `&t=${encodeURIComponent(thread)}` : ''}` : u);
// Rendered once per text and set of known names: opening a thread again, or a live update,
// renders only the messages that are new or changed.
const rendered = new Map();
const RENDERED_MAX = 4000;
// Code blocks are highlighted (src/ui-highlight.js, served at /inbox/highlight.js) once the
// highlighter has loaded: it loads with the first code block shown, which is plain text until
// then. A load that fails is tried again with a code block a minute later.
const HIGHLIGHTER = '/inbox/highlight.js';
const HIGHLIGHT_RETRY_MS = 60_000;
const highlighter = { module: null, loading: false, failedAt: 0 };
function highlightCode(code, lang) {
  if (highlighter.module) return highlighter.module.highlight(code, lang);
  if (!highlighter.loading && Date.now() - highlighter.failedAt > HIGHLIGHT_RETRY_MS) {
    highlighter.loading = true;
    import(HIGHLIGHTER).then((module) => {
      highlighter.module = module;
      render();
      if (state.open) openThread(state.open, { live: true, cached: true });
    }, () => {
      highlighter.failedAt = Date.now();
    }).finally(() => { highlighter.loading = false; });
  }
  return null;
}
// `thread`: the message's own, for its images.
function md(src, thread = '') {
  const lit = highlighter.module ? 1 : 0;
  const k = `${ownEmoji.version}\u0000${lit}\u0000${mentionSet}\u0000${channelSet}\u0000${slackSet}\u0000${thread}\u0000${src}`;
  let html = rendered.get(k);
  if (html === undefined) {
    const proxy = (u) => proxied(u, thread);
    // A message's video and audio files play in the page, through the Worker (src/fileview.js).
    const fileUrl = (u, what) => (thread ? `/api/file/${what}?t=${encodeURIComponent(thread)}&u=${encodeURIComponent(u)}` : undefined);
    html = Markdown.render(src, {
      mentions: mentionNames, emoji: (name) => emojiHtml(name), proxy, kindOf: mentionKindOf, person: mentionKeyOf, channel: channelOf, channelUrl: channelUrlOf, fileUrl, slack: slackOf, highlight: highlightCode,
    }).replace(/data-quote-author="([^"]*)"/g, (_, name) => {
      const key = profileKey(null, { name: attrText(name), platform: 'slack' });
      return `data-p="${esc(key)}"`;
    }).replace(/<a class="(file-name|file-go)" href="([^"]*)"/g, (tag, cls, href) => {
      // A file of the customer portal opens through the Worker (GET /api/file/open): its own
      // address is the portal's, which the inbox's people cannot open. `data-link` keeps it,
      // for the preview.
      const link = attrText(href);
      return portalFile(link, thread) ? `<a class="${cls}" data-link="${href}" href="${esc(fileUrl(link, 'open'))}"` : tag;
    });
    if (rendered.size >= RENDERED_MAX) rendered.delete(rendered.keys().next().value);
  } else {
    rendered.delete(k);
  }
  rendered.set(k, html);
  return html;
}

// ---------------------------------------------------------------- facets
// Status: red = nobody at Adobe has seen it, or you were mentioned; yellow = a teammate was
// mentioned, or nobody on the team has seen it; green = only you have not; none = caught up.
const URGENCY = ['low', 'normal', 'high', 'critical'];
// None and low are one bucket.
const urgencyOf = (t) => (t.label && t.label.urgency != null ? URGENCY[Math.min(3, Math.round(t.label.urgency))] : 'low');
// What a filter's value or a thread's kind and urgency is: a Spectrum 2 workflow icon each, by
// name (`.wf-<name>`, a mask in ui/spectrum-inbox.css, in the color of the text around it).
// Emoji are for what people put on messages. Critical and high are the same icon wherever
// they show: as an urgency, as the status that is that urgency unseen, and on a thread's row.
// `ringed`: a kind's icon smaller, inside an outline of its own shape (scripts/wf-rings.mjs).
const wf = (name, ringed) => `<span class="wf wf-${name}${ringed ? ' ringed' : ''}" aria-hidden="true"></span>`;
const KIND_ICON = {
  incident: 'cloud-error',
  security: 'lock',
  question: 'help',
  request: 'hand',
  access: 'key',
  people: 'community',
  meeting: 'calendar',
  alert: 'bell',
  other: 'comment',
};
const URGENCY_ICON = {
  critical: 'alert-diamond', high: 'alert-triangle', normal: 'dash', low: 'chevron-down',
};
// Every filter row has an icon, so the folded filter column (the rail) still tells them apart.
const STATUS_ICON = {
  critical: 'alert-diamond',
  hot: 'alert-triangle',
  you: 'user',
  waiting: 'clock-pending',
  silent: 'volume-off',
  team: 'user-group',
  quiet: 'more',
};
const RESOLVED_ICON = { open: 'circle', resolved: 'checkmark-circle', '(none)': 'cancel' };
const DRAFT_ICON = { mine: 'edit', team: 'user-edit', none: 'edit-no' };
const WAITING_ICON = {
  Us: 'call-center', Customer: 'clock', Vendor: 'clock', Nobody: 'pause-circle',
};
const TYPE_ICON = { conversation: 'chat', alert: 'bell', request: 'hand' };
const PLATFORM_SITE = { Slack: 'slack.com', Teams: 'teams.microsoft.com', Discord: 'discord.com', Portal: 'adobe.com' };
// What a thread is: a conversation, an alert, or a request: one of the admin team's (in its inbox
// only), or a question a thread agent asks you (in each of your inboxes), which the number on
// Inbox in the header opens (ui/header.js, `REQUESTS`).
const typeOf = (t) => {
  if (isRequestKey(t.thread)) return 'request';
  return t.kind === 'alert' ? 'alert' : 'conversation';
};
const kindOf = (t) => (t.kind === 'alert' ? 'alert' : (t.label?.label_kind && t.label.label_kind !== 'other' ? t.label.label_kind : 'other'));
// A staff ✅ on the root decides (until a customer writes again), else Clef does.
const resolvedOf = (t) => t.resolution?.verdict
  || (t.label?.resolved_p == null ? null : (t.label.resolved_p >= 0.5 ? 'resolved' : 'open'));
const checked = (t) => t.resolution?.verdict === 'resolved';
const resolvedP = (t) => (t.resolution?.verdict ? Number(checked(t)) : (t.label?.resolved_p ?? 0));
const viewerId = () => state.data?.me?.id ?? state.me.id;
const teamIds = () => {
  if (pass?.team) return pass.team;
  const ids = new Set(Object.values(state.data?.teams || {}).flatMap((x) => x.members));
  if (pass) pass.team = ids;
  return ids;
};
// A render pass (the filter cards and the list together): each thread's status and facet
// values are worked out once in it, not once per facet card and again per row. Nothing
// changes a thread during a pass; the next pass starts afresh.
let pass = null;
function inPass(fn) {
  if (pass) return fn();
  pass = { status: new WeakMap(), values: new Map(), team: null };
  try { return fn(); } finally { pass = null; }
}
/**
 * Us, Customer, Vendor, Nobody. The API works it out (`waitingOn` in src/threads.js): Clef's
 * label, except that a thread where Adobe posted last never waits on us, and without a label, a
 * thread waits on us when the customer posted last. Vendor is a vendor's thread that waits on
 * the vendor (Adobe is its customer there), or a customer's that waits on a third party.
 */
const waitingOn = (t) => {
  const n = t.waiting_on;
  if (n === 'us') return 'Us';
  if (n === 'customer') return 'Customer';
  if (n === 'vendor') return 'Vendor';
  return 'Nobody';
};
const WAITING_HINT = {
  Us: 'Adobe has the next move',
  Customer: 'The customer has the next move',
  Vendor: 'A vendor, partner or agency has the next move',
  Nobody: 'Nothing is pending',
};

// How long a thread may wait before it turns yellow, by urgency.
const MIN = 60000;
const WAIT_US = { critical: 15 * MIN, high: 60 * MIN, normal: 180 * MIN, low: 180 * MIN };
const WAIT_THEM = { critical: 30 * MIN, high: 60 * MIN, normal: 1440 * MIN, low: 1440 * MIN };
// The urgencies whose clock stops on weekends (see waitedFor); critical and high run on.
const WEEKDAYS_ONLY = new Set(['normal', 'low']);

/**
 * How long from `from` to `to` (both ms) a thread has waited, without Saturdays and Sundays in
 * the viewer's time zone: a normal question asked on Friday afternoon has not waited all
 * weekend on Monday morning. Each weekend from the one `from` is in is taken off as far as it
 * overlaps; local midnights (`setDate`), so a change to or from summer time counts right.
 */
function waitedFor(from, to) {
  if (!(to > from)) return 0;
  let age = to - from;
  const sat = new Date(from);
  sat.setHours(0, 0, 0, 0);
  sat.setDate(sat.getDate() - ((sat.getDay() + 1) % 7));
  while (sat.getTime() < to) {
    const mon = new Date(sat);
    mon.setDate(mon.getDate() + 2);
    age -= Math.max(0, Math.min(to, mon.getTime()) - Math.max(from, sat.getTime()));
    sat.setDate(sat.getDate() + 7);
  }
  return age;
}

/**
 * The status pile a thread is in, most pressing first:
 * - critical: critical urgency and nobody at Adobe has seen it (dark red)
 * - hot: high urgency and nobody at Adobe has seen it (red)
 * - you: you are in it (posted or mentioned), and the last word is not Adobe's, or it
 *   mentions you (blue)
 * - waiting: waits on us longer than its urgency allows (yellow); never when Adobe posted last;
 *   weekends do not count for normal and low urgency (waitedFor)
 * - silent: waits on the customer or vendor longer than its urgency allows (purple)
 * - team: your team is in it, you were not mentioned, all is well (green)
 * - quiet: everything else (grey), and the threads of the history import (src/history.js)
 */
/**
 * What the steering reactions say, for the viewer: `mine` 👀 by the viewer (on it),
 * `others` 👀 by someone else at Adobe since the customer last wrote (someone is on it),
 * `help` 🛟 by someone else at Adobe (they ask the team to look).
 */
function signals(t) {
  const me = viewerId();
  const list = (t.signals || []).filter((x) => x.staff);
  const since = (x) => t.last_staff === 1 || !t.last_at || (x.at && x.at >= t.last_at);
  return {
    mine: list.some((x) => x.signal === 'seen' && x.person === me),
    others: list.some((x) => x.signal === 'seen' && x.person !== me && since(x)),
    help: list.some((x) => x.signal === 'help' && x.person !== me),
  };
}

function statusOf(t) {
  if (!pass) return computeStatus(t);
  if (!pass.status.has(t)) pass.status.set(t, computeStatus(t));
  return pass.status.get(t);
}
/**
 * Whether thread `t` has waited past `limit` (ms) at `now` since its last activity: on the wall
 * clock, and on the working-day clock where weekends stop it (WEEKDAYS_ONLY, in the viewer's time
 * zone, see waitedFor).
 */
function waitedPast(t, now, limit) {
  const since = Date.parse(lastOf(t)) || now;
  return now - since > limit
    && (!WEEKDAYS_ONLY.has(urgencyOf(t)) || waitedFor(since, now) > limit);
}
/**
 * Whether `t` has waited on us longer than its urgency allows (WAIT_US): the rule of the Waiting
 * too long pile (computeStatus) and of Needs a hand (`handKeeps`), in one place. Whether it
 * waits on us at all is for the caller.
 */
const overdueOnUs = (t, now = Date.now()) => waitedPast(t, now, WAIT_US[urgencyOf(t)]);
function computeStatus(t) {
  // From the history import: over before the inbox began, nobody waits on it.
  if (t.imported) return 'quiet';
  const me = viewerId();
  const u = urgencyOf(t);
  const alert = t.kind === 'alert';
  const sig = signals(t);
  if (!alert && t.unseenByAdobe && u === 'critical') return 'critical';
  if (!alert && t.unseenByAdobe && u === 'high') return 'hot';
  // 🛟: a colleague asks for eyes on it.
  if (!alert && sig.help && !checked(t)) return 'you';
  // 👀 by a colleague: they are on it, so it is theirs, unless it mentions you.
  if (!alert && sig.others && !sig.mine && !t.mentionedMe) return 'team';
  const mine = (t.posters || []).includes(me) || (t.mentioned || []).some((m) => m.person === me)
    || sig.mine;
  // Resolved with ✅ by staff: nobody is waiting, whoever spoke last.
  if (!alert && mine && !checked(t) && (t.last_staff === 0 || t.mentionedMe)) return 'you';
  const now = Date.now();
  const on = waitingOn(t);
  if (!alert && !checked(t) && on === 'Us' && overdueOnUs(t, now)) return 'waiting';
  if (!alert && !checked(t) && (on === 'Customer' || on === 'Vendor')
    && waitedPast(t, now, WAIT_THEM[u])) return 'silent';
  const team = teamIds();
  if ((t.posters || []).some((p) => team.has(p)) && !t.mentionedMe) return 'team';
  return 'quiet';
}
const STATUS_ORDER = ['critical', 'hot', 'you', 'waiting', 'silent', 'team', 'quiet'];
const STATUS_LABEL = {
  critical: 'Critical, unseen', hot: 'Hot, unseen', you: 'You', waiting: 'Waiting too long', silent: 'They went silent', team: 'Team on it', quiet: 'Everything else',
};
const STATUS_HINT = {
  critical: 'Critical and unseen by Adobe',
  hot: 'High urgency and unseen by Adobe',
  you: 'Needs your reply',
  waiting: 'Waiting on Adobe too long',
  silent: 'Waiting on the customer or a vendor too long',
  team: 'Your team is on it',
  quiet: 'Everything else',
};

/** What a thread's status means for it: a vendor's silence is the vendor's to break. */
const statusHint = (t, status) => (status === 'silent' && waitingOn(t) === 'Vendor'
  ? 'Waiting on the vendor too long'
  : STATUS_HINT[status]);

/** Who a thread involves, from the viewer's point of view. */
function involvement(t) {
  const me = viewerId();
  const out = [];
  const people = [...(t.posters || []), ...(t.mentioned || []).map((m) => m.person)];
  if (people.includes(me)) out.push('me');
  for (const [slug, team] of Object.entries(state.data?.teams || {})) {
    if (people.some((p) => team.members.includes(p))) out.push(`team:${slug}`);
  }
  for (const p of state.coPeople || []) if (people.includes(p)) out.push(`person:${p}`);
  return out.length ? out : null;
}
/** The ten people the viewer shares the most threads with. */
function coParticipants() {
  const me = viewerId();
  const n = new Map();
  for (const t of state.data?.threads || []) {
    const people = new Set([...(t.posters || []), ...(t.mentioned || []).map((m) => m.person)]);
    if (!people.has(me)) continue;
    for (const p of people) if (p !== me) n.set(p, (n.get(p) || 0) + 1);
  }
  return [...n].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([p]) => p);
}
const involvesLabel = (v) => {
  if (v === 'me') return 'Me';
  if (v.startsWith('team:')) return state.data?.teams?.[v.slice(5)]?.name || v.slice(5);
  if (v.startsWith('person:')) return state.data?.people?.[v.slice(7)]?.name || v;
  return v;
};

// A thread carries at most one draft, shared with the team: saved last by you, or by a colleague.
const draftState = (t) => (t.draft ? (t.draft.by?.id === viewerId() ? 'mine' : 'team') : 'none');
const DRAFT_LABEL = { mine: 'By you', team: 'By a colleague', none: 'No draft' };
const DRAFT_HINT = {
  mine: 'Draft saved by you',
  team: 'Draft saved by a colleague',
  none: 'No draft',
};
const draftBy = (d) => (d.by?.id === viewerId() ? 'you' : (d.by?.name || 'a colleague'));

// Who someone in a thread is, to the viewer: on one of their teams, elsewhere at Adobe, or a
// partner (by mail domain), else as the orgs they post in say (vendor, partner, customer).
const PERSON_KINDS = ['member', 'customer', 'partner', 'vendor', 'adobe'];
function personKind(id) {
  const same = (x) => String(x) === String(id);
  if (Object.values(state.data?.teams || {}).some((x) => x.members.some(same))) return 'member';
  const p = state.data?.people?.[id];
  if (p?.staff || p?.relation === 'adobe') return 'adobe';
  if (p?.relation === 'partner') return 'partner';
  const n = {};
  for (const t of state.data?.threads || []) {
    if ((t.posters || []).some(same)) n[t.org_type] = (n[t.org_type] || 0) + 1;
  }
  const top = Object.entries(n).sort((x, y) => y[1] - x[1])[0]?.[0];
  return top === 'vendor' || top === 'partner' ? top : 'customer';
}
/** A filter row's icon for a name without one: its initial on its colour, as avatars have. */
const tile = (name) => `<span class="ico av" data-hue="${hueOf(name)}" style="background:${hue(name)}" aria-hidden="true">${esc(initials(name).slice(0, 1))}</span>`;
/** Involves: you and the people as their avatars (round), your teams as tiles. */
function involvesFace(v) {
  if (v.startsWith('team:')) return tile(involvesLabel(v));
  const name = v === 'me' ? state.me?.name || involvesLabel(v) : involvesLabel(v);
  const p = (state.data?.threads || []).flatMap((t) => t.participants || []).find((x) => x.name === name && x.avatar);
  return avatar(name, p?.avatar, 'ico round').replace(/ title="[^"]*"/, ' aria-hidden="true"');
}
const involvesColor = (v) => {
  if (v === 'me') return 'c-me';
  if (v.startsWith('team:')) return 'c-team';
  return `c-${personKind(v.slice(7))}`;
};
// Orgs by the type the admin team set (customer unless set); "other" for threads not filed
// under an org yet (`_unassigned`). Not guessed from who posted: a customer's new
// conversation that only Adobe has written in yet is still the customer's.
const ORG_GROUPS = ['partner', 'vendor', 'customer', 'public', 'internal', 'other'];
const ORG_GROUP_LABEL = {
  partner: 'Partners', vendor: 'Vendors', customer: 'Customers', public: 'Public', internal: 'Internal', other: 'Other',
};
function orgGroup(org) {
  if (!org || org.startsWith('_')) return 'other';
  const type = (state.data?.threads || []).find((x) => x.org === org)?.org_type;
  return ORG_GROUPS.includes(type) && type !== 'other' ? type : 'customer';
}
const ORG_COLOR = {
  partner: 'c-partner', vendor: 'c-vendor', customer: 'c-customer', public: 'c-public', internal: 'c-none', other: 'c-none',
};
const URGENCY_COLOR = {
  critical: 'c-red', high: 'c-gold', normal: 'c-blue', low: 'c-none',
};
const KIND_COLOR = {
  incident: 'c-orange', security: 'c-gold', question: 'c-red', request: 'c-pink', access: 'c-brown', people: 'c-green', meeting: 'c-blue', alert: 'c-crimson', other: 'c-none',
};
// The names of tech stack and topic ids, as the API sends them (src/label.js vocab).
const vocabName = (kind, v) => state.data?.vocab?.[kind]?.[v] || v;
// A technology's icon (its catalog's, its product's or its vendor's, src/techicon.js), or none.
const techIcon = (v, data = state.data) => data?.vocab?.icons?.[v] || null;
/** A technology's face: its icon over its initial, which shows where it has none or it fails. */
const techFace = (v, cls = 'ico tkico') => {
  const fb = tile(vocabName('tech', v));
  return techIcon(v) ? favImg(techIcon(v), { cls, fallback: fb }) : fb;
};
// A thread's channel's tech stack, and what the thread is about (both multi-valued).
const techOf = (t) => t.tech || [];
const topicsOf = (t) => t.label?.topics || [];
const colorOf = (map) => (v) => map[v] || 'c-none';

/*
 * Following, the personal view's card of what you follow (ui/follow.js `Follow.state()`): each
 * product, topic, customer, person and thread you follow is a value (`<kind>:<id>`), and a thread
 * has the values of what it matches: a product it shows, a topic Clef put it in, its customer,
 * someone who posted in it, or the thread itself. A thread that came into Personal another way
 * (your channels, a mention) has none. Every follow is a row, with no thread too.
 */
const FOLLOW_KINDS = ['tech', 'area', 'org', 'person', 'account', 'thread'];
function myFollows() {
  const me = Follow.state()?.me;
  return me ? FOLLOW_KINDS.flatMap((k) => (me[k] || []).map((id) => `${k}:${id}`)) : [];
}
function followKeys(t) {
  const me = Follow.state()?.me;
  if (!me) return [];
  const has = (k) => new Set((me[k] || []).map(String));
  const out = [];
  const tech = has('tech');
  for (const x of techOf(t)) if (tech.has(String(x))) out.push(`tech:${x}`);
  const area = has('area');
  for (const x of topicsOf(t)) if (area.has(String(x))) out.push(`area:${x}`);
  if (t.org && has('org').has(String(t.org))) out.push(`org:${t.org}`);
  const person = has('person');
  for (const p of new Set(t.posters || [])) if (person.has(String(p))) out.push(`person:${p}`);
  const account = has('account');
  for (const p of t.participants || []) if (p.key && account.has(p.key)) out.push(`account:${p.key}`);
  const thread = has('thread');
  for (const k of [t.thread, ...(t.members || []).map((m) => m.thread)]) if (thread.has(k)) { out.push(`thread:${t.thread}`); break; }
  return [...new Set(out)];
}
const followSplit = (v) => { const i = String(v).indexOf(':'); return [v.slice(0, i), v.slice(i + 1)]; };
function followLabel(v) {
  const [kind, id] = followSplit(v);
  if (kind === 'thread') return state.data?.threads.find((t) => t.thread === id)?.title || Follow.name(kind, id) || 'A thread';
  return Follow.name(kind, id) || id;
}
const FOLLOW_NOUN = {
  tech: 'Product', area: 'Topic', org: 'Customer', person: 'Person', account: 'Person', thread: 'Thread',
};
function followFace(v) {
  const [kind, id] = followSplit(v);
  if (kind === 'org') {
    const t = (state.data?.threads || []).find((x) => x.org === id && orgIcon(x));
    const fb = tile(followLabel(v));
    return t ? favImg(orgIcon(t), { cls: 'ico', fallback: fb }) : fb;
  }
  if (kind === 'person' || kind === 'account') return avatar(followLabel(v), null, 'ico round').replace(/ title="[^"]*"/, ' aria-hidden="true"');
  if (kind === 'tech' && techIcon(id)) return favImg(techIcon(id), { cls: 'ico tkico', fallback: tile(followLabel(v)) });
  return tile(followLabel(v));
}
function followColor(v) {
  return { tech: 'c-blue', area: 'c-green', org: 'c-customer', thread: 'c-none' }[followSplit(v)[0]] || 'c-team';
}

// The cards in this order. A facet with `into` is shown in that facet's card, below its own
// rows, and still filters on its own (both must match).
const customerName = (v) => { const t = [...listed(), ...(state.data?.threads || [])].find((x) => x.org === v); return t ? orgName(t) : v; };
const FACETS = [
  { id: 'status', title: 'Status', value: statusOf, order: STATUS_ORDER, label: STATUS_LABEL, hint: STATUS_HINT,
    glyph: (v) => STATUS_ICON[v], color: (v) => `c-${v}` },
  { id: 'urgency', title: 'Urgency', value: urgencyOf, order: ['critical', 'high', 'normal', 'low'],
    glyph: (v) => URGENCY_ICON[v], color: colorOf(URGENCY_COLOR) },
  { id: 'resolved', title: 'Resolved', value: resolvedOf, order: ['open', 'resolved'],
    label: { open: 'Unresolved', resolved: 'Resolved' }, glyph: (v) => RESOLVED_ICON[v],
    color: colorOf({ open: 'c-red', resolved: 'c-green' }) },
  { id: 'draft', into: 'resolved', title: 'Draft', value: draftState, order: ['mine', 'team', 'none'], label: DRAFT_LABEL, hint: DRAFT_HINT,
    glyph: (v) => DRAFT_ICON[v], color: colorOf({ mine: 'c-blue', team: 'c-blue' }) },
  { id: 'customer', title: 'Customer', value: (t) => t.org, icon: (v, ts) => { const t = ts.find((x) => x.org === v && orgIcon(x)); return t && orgIcon(t); },
    labelFn: customerName, limit: 12, face: (v) => tile(customerName(v)),
    group: orgGroup, groups: ORG_GROUPS, groupLabel: ORG_GROUP_LABEL, color: (v) => ORG_COLOR[orgGroup(v)] },
  { id: 'kind', title: 'Kind', value: kindOf, glyph: (v) => KIND_ICON[v], color: colorOf(KIND_COLOR),
    order: ['incident', 'security', 'question', 'request', 'access', 'people', 'meeting', 'alert', 'other'] },
  { id: 'topic', title: 'Topic', value: topicsOf, multi: true, labelFn: (v) => vocabName('topics', v), limit: 12,
    face: (v) => tile(vocabName('topics', v)) },
  { id: 'tech', title: 'Tech stack', value: techOf, multi: true, labelFn: (v) => vocabName('tech', v), limit: 12,
    face: (v) => techFace(v) },
  { id: 'next', title: 'Waiting on', value: waitingOn, order: ['Us', 'Customer', 'Vendor', 'Nobody'], hint: WAITING_HINT,
    glyph: (v) => WAITING_ICON[v], color: colorOf({ Us: 'c-red', Customer: 'c-silent', Vendor: 'c-silent' }) },
  { id: 'involves', title: 'Involves', value: involvement, multi: true, labelFn: involvesLabel, color: involvesColor,
    face: involvesFace,
    order: () => ['me', ...Object.keys(state.data?.teams || {}).map((s) => `team:${s}`),
      ...(state.coPeople || []).map((p) => `person:${p}`)
        .sort((x, y) => PERSON_KINDS.indexOf(personKind(x.slice(7))) - PERSON_KINDS.indexOf(personKind(y.slice(7))))] },
  { id: 'type', title: 'Type', value: typeOf, order: ['conversation', 'alert', 'request'],
    label: { conversation: 'Conversations', alert: 'Alerts', request: 'Requests' }, glyph: (v) => TYPE_ICON[v],
    color: colorOf({ conversation: 'c-blue', alert: 'c-crimson', request: 'c-pink' }) },
  { id: 'platform', title: 'Platform', value: platform, order: ['Slack', 'Teams', 'Discord', 'Portal'],
    icon: (v) => PLATFORM_SITE[v],
    color: colorOf({ Slack: 'c-slack', Teams: 'c-msteams', Discord: 'c-discord', Portal: 'c-portal' }) },
  // The personal view's only (`personal`): what you follow, yourself.
  { id: 'follow', title: 'Following', value: followKeys, multi: true, personal: true, labelFn: followLabel,
    limit: 12, order: myFollows, face: followFace, color: followColor,
    hintOf: (v) => `${FOLLOW_NOUN[followSplit(v)[0]] || 'Following'}: ${followLabel(v)}` },
];
// The views: the inbox of one of the viewer's teams (`state.team`), or the personal view
// (`state.sort` is 'personal'), the threads of the channels they posted or were mentioned in,
// whichever team they are filed under. The personal view (latest activity first) has its Show
// and Following cards (showsCard, simpleFollows), then the customer and platform cards only, and
// picks one customer at a time; it shows conversations, not alerts. A team's view has every card
// but Following (yours, not the team's). Each view has filters of its own ("filters per view", below), and those
// on the cards a view does not show (the expert view's, in the simple one) do not apply in it.
const PERSONAL_FACETS = ['follow', 'customer', 'platform'].map((id) => FACETS.find((f) => f.id === id)).filter(Boolean);
const TEAM_FACETS = FACETS.filter((f) => !f.personal);
const personal = () => state.sort === 'personal';
/*
 * The personal view is simple unless you turn the expert view on (the user menu, the `expert`
 * setting): the expert view is the personal view as it was, with every card and each thread's
 * status, people and reactions. The simple one filters by what it shows, what you follow and
 * customer only (SIMPLE_FACETS), and `main.simple` is set while it is on screen (see syncRail).
 */
const expertOn = () => state.settings?.expert === true;
const simple = () => personal() && !expertOn();
const SIMPLE_FACETS = FACETS.filter((f) => f.id === 'customer' || f.id === 'follow');
/** Which inbox is on screen (or `data` is of): a team's slug, or `~personal`. */
const scopeKey = () => (personal() ? '~personal' : state.team);
const scopeOf = (data) => (data.personal ? '~personal' : data.team);
const viewFacets = () => {
  if (!personal()) return TEAM_FACETS;
  return simple() ? SIMPLE_FACETS : PERSONAL_FACETS;
};
const single = (id) => personal() && id === 'customer';
/*
 * The personal view's pick (`state.show`: 'you', 'recent' or 'hand'; its Show card, showsCard):
 * For you (`mentions=1` in the address), All recent (none), or Needs a hand (`hand=1`, see
 * `handKeeps`). For you keeps what the red badges count, as Slack's do: the threads that mention
 * you and the threads you are in (you posted or were mentioned in them, src/threads.js
 * inboxReadFacts), read or not (a mention you have read, too: `mentioned` has everyone ever
 * mentioned in the thread, `posters` everyone who posted), and any other thread the badge counts
 * (youCount: a question asked of you); with unread only, the unread ones of them, so a badge is
 * never over a list without the threads it counts. Team views do not have it (their Involves card
 * has "me"), so it filters nothing there. The pick last made is kept for the next visit
 * (PERSONAL_SHOW_KEY); without one it is All recent.
 */
const whichShow = () => (personal() ? state.show : 'recent');
const mentionsOn = () => whichShow() === 'you';
// Only over the personal view's own data: for a moment after a switch back, `state.data` is still
// a team's (loadInbox has not ended), and Needs a hand's rows must not be drawn over it.
const handOn = () => whichShow() === 'hand' && Boolean(state.data) && scopeOf(state.data) === '~personal';
const namesMe = (t) => Boolean(t.mentionedMe || t.unreadMentions > 0)
  || (t.mentioned || []).some((m) => m.person === viewerId());
const forYou = (t) => namesMe(t) || (t.posters || []).includes(viewerId()) || youCount(t) > 0;
/** Into the personal view: one customer stays picked, the open thread's if it is one of them. */
function onePick() {
  const set = state.sel.customer;
  if (!personal() || !set || set.size < 2) return;
  const open = state.open && state.data?.threads.find((t) => t.thread === state.open);
  state.sel.customer = new Set([open && set.has(open.org) ? open.org : [...set][0]]);
}
const facetValues = (f, t) => {
  const v = f.value(t);
  if (f.multi) return v && v.length ? v : ['(none)'];
  return [v ?? '(none)'];
};
function valuesOf(f, t) {
  if (!pass) return facetValues(f, t);
  let byThread = pass.values.get(f.id);
  if (!byThread) pass.values.set(f.id, (byThread = new WeakMap()));
  if (!byThread.has(t)) byThread.set(t, facetValues(f, t));
  return byThread.get(t);
}
// Unread only keeps every thread the list has shown since it was opened (see syncList), so a
// row does not vanish when you, or you elsewhere, read it.
// `except` leaves one filter out: a facet's id, or `show` (the Show card counts what it would keep).
const passes = (t, except) => (!state.unread || keptUnread(t))
  && (!personal() || t.kind !== 'alert')
  && (except === 'show' || !mentionsOn() || forYou(t))
  && (except === 'show' || !handOn() || handKeeps(t))
  && viewFacets().every((f) => f.id === except || facetPasses(f, t));
/**
 * Whether `t` passes facet `f`, as in klickhaus: one of its values is picked (when any are),
 * and none of them is excluded. Picked values of a facet are OR'd, excluded ones AND'd.
 */
function facetPasses(f, t) {
  const picked = state.sel[f.id];
  const excluded = state.not[f.id];
  if (!picked?.size && !excluded?.size) return true;
  const vs = valuesOf(f, t);
  return (!picked?.size || vs.some((v) => picked.has(v)))
    && (!excluded?.size || !vs.some((v) => excluded.has(v)));
}
/** Filter values set on facet `id`, picked and excluded. */
const filterCount = (id) => (state.sel[id]?.size || 0) + (state.not[id]?.size || 0);
/**
 * A click on a facet row: plain, it picks the value or drops it; with `exclude` (Shift, or the
 * row's ≠ button), it excludes the value or stops excluding it. A value is picked or excluded,
 * never both, and a plain click on an excluded one just stops excluding it.
 */
function toggleFilter(id, v, exclude) {
  const picked = state.sel[id];
  const excluded = state.not[id];
  const was = excluded?.has(v) ? 'not' : (picked?.has(v) ? 'sel' : null);
  picked?.delete(v);
  excluded?.delete(v);
  if (exclude && was !== 'not') (state.not[id] ||= new Set()).add(v);
  else if (!exclude && !was) {
    if (single(id)) state.sel[id] = new Set([v]);
    else (state.sel[id] ||= new Set()).add(v);
  }
  for (const sets of [state.sel, state.not]) if (!sets[id]?.size) delete sets[id];
}
/** A facet row's ≠ button: it excludes the row's value, or stops excluding it (`out`). */
const notButton = (out) => `<button class="not" type="button" data-not aria-pressed="${out}" title="${out ? 'Stop excluding' : 'Exclude (or Shift-click the row)'}" aria-label="${out ? 'Stop excluding' : 'Exclude'}">≠</button>`;

/**
 * A facet row's bar. Its length is the count; except on the status card itself, it is
 * split into the statuses of the threads behind it, as klickhaus splits status codes.
 */
function bar(f, v, n, max, m, color) {
  const width = `${Math.max(2, Math.round((n / max) * 100))}%`;
  if (f.id === 'status' || !m || !n) return `<span class="bar ${color}" style="width:${width}"></span>`;
  const seg = STATUS_ORDER.filter((k) => m[k])
    .map((k) => `<i class="c-${k}" style="flex:${m[k]}" title="${m[k]} ${esc(STATUS_LABEL[k])}"></i>`).join('');
  return `<span class="bar stack" style="width:${width}">${seg}</span>`;
}

/**
 * A facet row's label: a name for a customer or someone involved, not their slug or id. It is
 * also the row's tooltip, all the folded filter column shows of it, unless the facet has a hint.
 */
const rowLabel = (f, v) => (f.labelFn && f.labelFn(v)) || (f.label && f.label[v]) || v;

function facetRows(f) {
  const all = listed();
  const pool = all.filter((t) => passes(t, f.id));
  // Unread only keeps the threads the list has shown, read ones too (keptUnread). A row of them
  // stays where it is (`held`, its order) while you read, as the list's rows do, but its count
  // is of what is unread still: it goes down as you step through them, not on the next reload.
  const held = new Map();
  const counts = new Map();
  const mix = new Map(); // value -> { red, yellow, green, none }
  const unread = new Set(); // values with threads the viewer has not read
  // Value -> what waits for you there (viewCount), over the whole view (badgePool): a card's add
  // up to the view's number. Not on a card of several values a thread (topics), nor a card's
  // second part (Draft, under Resolved): those would count a thread twice.
  const mentions = new Map();
  if (!f.multi && !f.into) {
    for (const t of badgePool()) {
      for (const v of valuesOf(f, t)) mentions.set(v, (mentions.get(v) || 0) + viewCount(t));
    }
  }
  for (const t of pool) {
    const counted = !state.unread || unreadNow(t);
    for (const v of valuesOf(f, t)) {
      held.set(v, (held.get(v) || 0) + 1);
      if (!counted) continue;
      counts.set(v, (counts.get(v) || 0) + 1);
      if (t.unread) unread.add(v);
      const m = mix.get(v) || {};
      m[statusOf(t)] = (m[statusOf(t)] || 0) + 1;
      mix.set(v, m);
    }
  }
  if (f.multi) held.delete('(none)');
  // A value with something for you is there, whatever the filters (its badge adds up).
  for (const v of mentions.keys()) if (!held.has(v)) held.set(v, 0);
  for (const v of state.sel[f.id] || []) if (!held.has(v)) held.set(v, 0);
  for (const v of state.not[f.id] || []) if (!held.has(v)) held.set(v, 0);
  let rows = [...held];
  const order = typeof f.order === 'function' ? f.order() : f.order;
  if (f.multi) for (const v of order || []) if (!held.has(v)) held.set(v, 0);
  rows.sort((a, b) => (order ? (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99) : b[1] - a[1]));
  const on = state.sel[f.id] || new Set();
  const off = state.not[f.id] || new Set();
  // Past the limit, the values picked or excluded stay, so they can be clicked off again.
  if (f.limit) rows = rows.filter(([v], i) => i < f.limit || on.has(v) || off.has(v) || mentions.has(v));
  if (f.group) rows.sort((a, b) => f.groups.indexOf(f.group(a[0])) - f.groups.indexOf(f.group(b[0])));
  rows = rows.map(([v]) => [v, counts.get(v) || 0]);
  const max = Math.max(1, ...rows.map((r) => r[1]));
  let group = null;
  return rows.map(([v, n]) => {
    const color = f.color ? f.color(v) : 'c-accent';
    const ic = f.icon && f.icon(v, all);
    const em = f.glyph && f.glyph(v);
    const face = !ic && !em && f.face && f.face(v);
    const g = f.group && f.group(v);
    const head = g && g !== group ? `<div class="fg">${esc(f.groupLabel[g])}</div>` : '';
    group = g;
    const out = off.has(v);
    const label = rowLabel(f, v);
    return `${head}<div class="fr ${on.has(v) ? 'on' : ''}${out ? 'off' : ''}" data-f="${f.id}" data-v="${esc(v)}" title="${esc((f.hintOf && f.hintOf(v)) || (f.hint && f.hint[v]) || label)}${out ? ' (excluded)' : ''}">
      <span class="ind ${v === '(none)' ? 'c-none' : color}"></span>
      ${f.id === 'customer' ? withOrg(ic ? favImg(ic, { cls: 'ico', fallback: withOrg(tile(customerName(v)), v) }) : face, v) || '<span></span>' : (ic ? favImg(ic, { cls: 'ico', fallback: '<span></span>' }) : (face || (em ? `<span class="ico wf wf-${em}" aria-hidden="true"></span>` : '<span></span>')))}
      <span class="lw"><span class="lab${v === '(none)' ? ' dim' : ''}${unread.has(v) ? ' new' : ''}"${unread.has(v) ? ' aria-description="unread threads"' : ''}>${esc(label)}</span>${mentionBadge(mentions.get(v))}</span>
      ${notButton(out)}
      <span class="n">${n}</span>
      ${bar(f, v, n, max, mix.get(v), color)}</div>`;
  }).join('') || '<div class="fr"><span></span><span></span><span class="lab dim">nothing</span></div>';
}

/** How many messages for the viewer they have not read (youCount), as Slack's badge shows it. */
const mentionBadge = (n) => (n ? `<b class="men" title="${esc(youTitle(n))}">${n > 99 ? '99+' : n}</b>` : '');

const cardFacets = (id) => viewFacets().filter((f) => f.id === id || f.into === id);

/*
 * The simple personal view: a column of customers beside the list, and the list by customer
 * until one is picked. Its one mark is red: the badge counts the messages for you that you have
 * not read (youCount: those that mention you, and what is new in the threads you are in),
 * beside a customer, and the threads it counts are marked in the
 * same red. Unread is bold. GROUPS says how the list by customer goes:
 * - `fold`: what a customer shows of its threads: 'three' (its unread ones, and its latest up
 *   to three), 'all', or 'new' (its unread ones; customers with none are named at the end);
 * - `mark`: a thread the badge counts has a red 'dot' before its title, or the red 'badge';
 * - `headBadge`: whether a customer's heading carries the badge too;
 * - `sticky`: whether the heading stays at the top while its threads scroll under it.
 */
const GROUPS = {
  fold: 'all', mark: 'badge', headBadge: false, sticky: true,
};
/** The red badge's tooltip: `n` messages for you (youCount). */
const youTitle = (n, t = null) => {
  if (t && isQuestionKey(t.thread)) return `Waits for you: ${AGENT_NAME} has a question for you`;
  if (t && isToolKey(t.thread) && t.team !== 'admin') return `Waits for you: ${AGENT_NAME} asks for your team's MCP server, which only its managers grant`;
  if (t && isRequestKey(t.thread)) return 'Waits for you: a request for the admin team, until it is decided';
  return `Waits for you: ${n} unread ${n === 1 ? 'message' : 'messages'} for you, mentions and replies (a person's or a bot's) in threads you are in`;
};
const youBadge = (n) => (n ? `<b class="men" title="${esc(youTitle(n))}">${n > 99 ? '99+' : n}</b>` : '');
/**
 * What the red badge counts of a thread you have not read, as Slack's does: the messages that
 * mention you, and in a thread you posted or were mentioned in, the others' since
 * (`unreadForYou`, src/threads.js unreadInYours); at least one while it mentions you.
 */
const youCount = (t) => {
  // A request that waits for you (a question an agent asked you, the admin team's request in its
  // inbox) is one, read or not, until it is answered: Inbox in the header counts it so too.
  if (isPersonalRequest(t)) return t.request?.open && (personal() || t.team === state.team) ? 1 : 0;
  if (isRequestKey(t.thread)) return t.request?.open && adminRequests() ? 1 : 0;
  return t.unread ? Math.max(t.unreadForYou || 0, mentionsMe(t) ? (t.unreadMentions || 1) : 0) : 0;
};
/**
 * What of thread `t` the view on screen counts in its filters' red badges, which add up to its
 * number in the switch (viewWaits): in Personal what waits for you (youCount); in the admin
 * team's inbox an open request, one; elsewhere nothing, as what is yours there is Personal's.
 */
const viewCount = (t) => {
  if (personal()) return t.kind === 'alert' ? 0 : youCount(t);
  return isRequestKey(t.thread) && !isPersonalRequest(t) ? youCount(t) : 0;
};
/**
 * The threads the filters' red badges count: every thread of the view, whatever the filters,
 * unread only or a search, so that every card's add up to the view's number. None in a search.
 */
const badgePool = () => (searching() ? [] : (state.data?.threads || []).filter((t) => viewCount(t) > 0));
/** The purple badge, but on a question asked of you: that one waits for you, the red badge. */
const sideMark = (t) => (isQuestionKey(t.thread) ? '' : sideBadge(sideCount(t), t));
/**
 * The purple badge: the agent's answers to you in a thread's sidebar that you have not seen
 * (`sideNew`, src/sidebar.js unseenAnswers), less those this page has shown you since (seeSide).
 * Read or not, the thread has them: a question asked in the sidebar and left is not forgotten.
 * A question the agent asks you (see "the admin team's requests") has it too, until you answer.
 */
const sideSeen = new Set();
const sideCount = (t) => (t.sideNew || []).filter((id) => !sideSeen.has(id)).length;
const sideTitle = (n, t = null) => (t && isQuestionKey(t.thread)
  ? `${AGENT_NAME} has a question for you`
  : `${n} new ${n === 1 ? 'answer' : 'answers'} from ${AGENT_NAME} to you in the sidebar`);
const sideBadge = (n, t = null) => (n ? `<b class="sidebadge" title="${esc(sideTitle(n, t))}" aria-label="${esc(sideTitle(n, t))}">${SIDE_ICON}${n > 99 ? '99+' : n}</b>` : '');
/**
 * A customer's logo: its icon (the admin team's, else its mail domain's favicon) over its
 * initial on its colour, which shows where there is no icon or it does not load (wireFavicons).
 */
function logo(org, ts, partners = []) {
  const t = ts.find((x) => x.org === org && orgIcon(x));
  return withOrg(`<span class="logo">${tile(customerName(org))}${t ? favImg(orgIcon(t)) : ''}${partnerMarks(partners)}</span>`, org);
}
/**
 * The partners whose people post in `ts` (`linked.with`, src/threadlinks.js), once each in the
 * order they first come: the threads a heading shows, so a partner is on it only while it is
 * at work in one of them.
 */
function partnersIn(ts) {
  const by = new Map();
  for (const t of ts) {
    for (const o of t.linked?.with || []) if (o.role !== 'customer' && !by.has(o.slug)) by.set(o.slug, o);
  }
  return [...by.values()];
}
/**
 * The partners' logos, small on a customer's lower corner: two at most, the rest in its title.
 * `where`: the threads they post in, a heading's or a row's.
 */
function partnerMarks(partners, where = 'these threads') {
  if (!partners.length) return '';
  const name = (o) => o.name || o.slug;
  const say = `With ${partners.map(name).join(', ')}: ${partners.length === 1 ? 'the partner\'s' : 'partners\''} people post in ${where}`;
  const marks = partners.slice(0, 2).map((o) => `<span class="pm">${favImg(o.icon, { fallback: tile(name(o)) }) || tile(name(o))}</span>`).join('');
  return `<span class="pms" role="img" aria-label="${esc(say)}" title="${esc(say)}">${marks}</span>`;
}
/**
 * The customers' order in the column, by block (`c.at.block`, see blockOf and columnPlace): the
 * customers you starred, whatever they have unread; then those with unread threads (or something
 * that waits for you, youCount); then your regulars by posting hours; then the others; then the
 * inactive ones; then the excluded ones. Within a block by your involvement with them
 * (`standing.score`, src/standing.js: how much you posted there lately, most first), and by name
 * where it is the same (all are 0 before the inbox has said). `c.name` is looked up once per
 * customer, not in every comparison. A customer goes by its place (`c.at`, see columnPlace), not
 * by what it has unread, nor its score, this instant.
 */
const byName = new Intl.Collator(undefined, { sensitivity: 'base' });
/**
 * What a customer is to you, from the first page of the personal view (`standing`,
 * src/standing.js, and each star's answer): 'starred', one you starred (active or not);
 * 'regular', one you have posted in often lately (active or not: a regular keeps it through a
 * lull of two weeks); 'inactive', where you have neither posted nor been mentioned in two weeks;
 * 'other'. All are 'other' while the inbox has not said.
 */
function standingWith(v) {
  const s = state.data?.standing;
  if (!s) return 'other';
  if (s.starred?.includes(v)) return 'starred';
  if (s.regular?.includes(v)) return 'regular';
  return s.active?.includes(v) ? 'other' : 'inactive';
}
/** A customer's row by what it is to you (standingWith): its class and what its tooltip adds. */
const STANDINGS = {
  starred: { cls: 'regular', title: 'Starred: one of your regulars, first in the column' },
  regular: { cls: 'regular', title: 'Regular: you have posted here often lately' },
  other: { cls: '', title: '' },
  inactive: { cls: 'quiet', title: 'Inactive for two weeks' },
};
/**
 * The column's blocks, in its order: a line goes between two of them (`.cut`), but for the
 * excluded ones. Starred, then unread, then regulars, the others, the inactive ones, and the
 * excluded ones at the end.
 */
const BLOCK = {
  starred: 0, unread: 1, regular: 2, other: 3, inactive: 4, out: 5,
};
/**
 * The block of customer `v` with the column's facts `c` (its `out`, `unread` and `you`, see
 * simpleCustomers): excluded, starred, unread, or by what it is to you (standingWith).
 */
function blockOf(v, c) {
  if (c.out) return BLOCK.out;
  const standing = standingWith(v);
  if (standing === 'starred') return BLOCK.starred;
  if (c.unread || c.you > 0) return BLOCK.unread;
  return BLOCK[standing];
}
/**
 * A customer's mark in the column (markCustomer): a regular's star (one you starred, or one by
 * your posting hours), filled, which takes it out of your regulars, and on the others, shown on
 * hover, a star's outline, which puts it among them, and the mute, which takes it out of your
 * inbox.
 */
const markButton = (standing) => {
  const regular = standing === 'starred' || standing === 'regular';
  if (!state.data?.standing || state.as) return regular ? wf('star-filled') : '';
  return regular
    ? `<button class="mk star" type="button" data-mark="unstar" aria-pressed="true" title="Regular. Click to remove from your regulars" aria-label="Regular">${wf('star-filled')}</button>`
    : `<span class="fmk"><button class="mk star" type="button" data-mark="star" aria-pressed="false" title="Add to your regulars" aria-label="Regular">${wf('star')}</button><button class="mk mute" type="button" data-mark="mute" title="Mute until you post or are mentioned here" aria-label="Mute">${wf('volume-off')}</button></span>`;
};
/** Your involvement with customer `v` (`standing.score`), 0 while the inbox has not said. */
const scoreOf = (v) => Number(state.data?.standing?.score?.[v]) || 0;
const columnOrder = ([, a], [, b]) => a.at.block - b.at.block
  || b.at.score - a.at.score || byName.compare(a.name, b.name);
/**
 * The column stays put while you read (`state.column`) with the pointer on it: reading the last
 * unread thread of a customer took its badge and its bold away, and moved it down under the
 * pointer. A customer's place (`{ block, score }`) is the highest it has had since the pointer
 * came onto the column (pointerOnColumn): its block the first it has been in (blockOf), its score
 * (scoreOf) the highest. What comes in, a star or a post of yours moves it up at once; what you
 * read, an unstar, or a score that falls as its messages age moves it down only once the pointer
 * has left the column, or the inbox has been away for `AWAY_MS` (forgetColumn), or in a new column
 * (another view, the expert view, viewing as someone, a reload). With the pointer elsewhere,
 * nothing is held but the open thread's customer's place: the column is in its order as it is now,
 * so that the customers you read from the list do not stay above your regulars all day
 * (adobe/helix-opspile-feedback#10). Its badge and bold are what it has now. An excluded customer
 * goes to the end at once, as you asked, and starts afresh when it is let back in.
 */
function columnPlace(v, c, open) {
  const as = state.data?.as || null;
  if (state.column?.as !== as) state.column = { as, held: new Map() };
  const { held } = state.column;
  const now = { block: blockOf(v, c), score: scoreOf(v) };
  if (c.out || (!columnPointer.on && v !== open)) {
    if (c.out) held.delete(v);
    else held.set(v, now);
    return now;
  }
  const was = held.get(v);
  if (!was) held.set(v, now);
  else if (now.block < was.block) held.set(v, { ...now, score: Math.max(now.score, was.score) });
  else if (now.score > was.score) held.set(v, { ...was, score: now.score });
  return held.get(v);
}
/** The open thread's customer, or null. */
const openCustomer = () => (state.open && state.data?.threads.find((t) => t.thread === state.open)?.org) || null;
/**
 * Whether the pointer is on the filter column (`#filters`: a mouse over it, or the last touch in
 * it), as pointerOnColumn last heard. Off until it says otherwise.
 */
const columnPointer = { on: false };
/**
 * The pointer came onto the column (`on`), or left it: from then on the column holds its places,
 * or lets go of them (forgetColumn). Whether it let go of any, so that the column renders again.
 */
function pointerOnColumn(on) {
  if (columnPointer.on === on) return false;
  columnPointer.on = on;
  return !on && forgetColumn();
}
/**
 * After a while away (`AWAY_MS`), or once the pointer has left the column (pointerOnColumn): the
 * column lets go of the places it held, so the customers you read go down; the open thread's
 * customer stays where it is. Whether it held others to let go of.
 */
function forgetColumn() {
  const held = state.column?.held;
  if (!held?.size) return false;
  const open = openCustomer();
  const kept = open && held.get(open);
  if (kept && held.size === 1) return false;
  held.clear();
  if (kept) held.set(open, kept);
  return true;
}
/**
 * The simple personal view's only card: its customers, by logo and name, bold while they have
 * unread threads, with the red badge. "All customers" first, picked while no customer is; a
 * click on it drops the pick and what is excluded. The customers go by `columnOrder`. A row's ≠
 * (or a Shift-click) excludes its customer, as on the expert view's cards (see toggleFilter):
 * it stays in the column, struck through, without its badge and whether or not it has threads,
 * so a click brings it back, and "All customers" does not count it.
 */
function simpleCustomers() {
  const all = listed().filter((t) => passes(t, 'customer'));
  const on = state.sel.customer || new Set();
  const off = state.not.customer || new Set();
  const by = new Map();
  for (const v of off) by.set(v, { unread: false, you: 0, out: true });
  for (const t of all) {
    const c = by.get(t.org) || { unread: false, you: 0 };
    if (!c.out) c.unread ||= Boolean(t.unread);
    by.set(t.org, c);
  }
  // What waits for you, by customer, over the whole view (badgePool), an excluded customer's too
  // (For you leaves none out: it keeps what the badge counts): the column adds up to Personal's
  // number.
  for (const t of badgePool()) {
    const c = by.get(t.org) || { unread: Boolean(t.unread), you: 0 };
    c.you += viewCount(t);
    by.set(t.org, c);
  }
  for (const v of on) if (!by.has(v)) by.set(v, { unread: false, you: 0 });
  const open = openCustomer();
  for (const [v, c] of by) {
    c.name = customerName(v);
    c.at = columnPlace(v, c, open);
    c.standing = standingWith(v);
  }
  // A line goes between two blocks: where a customer's differs from the one above. The excluded
  // ones, struck through, need none.
  let above = null;
  const rows = [...by].sort(columnOrder).map(([v, c]) => {
    const { cls, title } = c.out ? STANDINGS.other : STANDINGS[c.standing];
    const cut = above && !c.out && above.at.block !== c.at.block;
    above = c;
    const why = c.out ? ' (excluded)' : (title && `. ${title}`);
    return `<div class="fr${on.has(v) ? ' on' : ''}${c.out ? ' off' : ''}${cls ? ` ${cls}` : ''}${cut ? ' cut' : ''}" data-f="customer" data-v="${esc(v)}" title="${esc(c.name)}${esc(why)}">
      ${logo(v, all)}<span class="lab${c.unread ? ' new' : ''}">${esc(c.name)}</span>${notButton(Boolean(c.out))}${c.out ? '' : markButton(c.standing)}${youBadge(c.you)}</div>`;
  }).join('');
  const you = [...by.values()].reduce((n, c) => n + c.you, 0);
  return `<div class="card simple" data-f="customer"><h3>Customers</h3>
    <div class="fr all${on.size ? '' : ' on'}" data-clear="1"><span class="logo"></span><span class="lab">All customers</span>${youBadge(you)}</div>${rows}</div>`;
}

// ---------------------------------------------------------------- Show and Following
/*
 * The personal view's own cards, above its customers (and, in the expert view, above its other
 * cards): Show, which of its picks is on (whichShow: For you, Needs a hand or All recent; one at a
 * time, kept for the next visit, pickShow), and Following, what you follow (the `follow` facet),
 * whose title has the mark of new suggestions of what to follow (suggestMark).
 */
const SHOWS = [
  ['you', 'For you', 'Mentions of you, threads you are in, and questions for you', 'user'],
  ['hand', 'Needs a hand', 'No Adobe answer yet, in what you follow', 'hand'],
  ['recent', 'All recent', 'Every thread of your personal view, latest activity first', 'clock'],
];
function showsCard() {
  const pool = listed().filter((t) => passes(t, 'show'));
  const known = hand.keys.size > 0;
  const of = {
    you: pool.filter(forYou), hand: known ? pool.filter(handKeeps) : [], recent: pool,
  };
  const n = { you: of.you.length, hand: known ? of.hand.length : null, recent: of.recent.length };
  // The red badge: what waits for you, whatever the filters (as the customers' add up to it).
  const waits = badgePool().reduce((k, t) => k + viewCount(t), 0);
  const max = Math.max(1, n.recent);
  const rows = SHOWS.map(([id, name, say, icon]) => {
    const on = whichShow() === id;
    const bold = of[id].some((t) => t.unread) ? ' new' : '';
    const badge = id === 'you' ? youBadge(waits) : '';
    const head = `<div class="fr${on ? ' on' : ''}" role="radio" aria-checked="${on}" data-show="${id}" title="${esc(say)}">`;
    if (simple()) return `${head}<span class="logo sh"><span class="wf wf-${icon}" aria-hidden="true"></span></span><span class="lab${bold}">${esc(name)}</span>${badge}</div>`;
    const count = n[id] === null ? '' : String(n[id]);
    const meter = n[id] === null ? '<span></span>' : `<span class="bar c-accent" style="width:${Math.max(2, Math.round((n[id] / max) * 100))}%"></span>`;
    return `${head}<span class="ind c-accent"></span><span class="ico wf wf-${icon}" aria-hidden="true"></span><span class="lw"><span class="lab${bold}">${esc(name)}</span>${badge}</span><span class="n">${count}</span>${meter}</div>`;
  });
  return `<div class="card show${simple() ? ' simple' : ''}" data-f="show" role="radiogroup" aria-label="Personal shows"><h3>Show</h3>${rows.join('')}</div>`;
}
/** Find something to follow, as a row: where you follow nothing yet. */
const findRow = () => (Follow.ready() ? '<div class="fr all" data-fsugg><span class="logo"></span><span class="lab dim">Follow products, topics and customers</span></div>' : '');
/**
 * The simple view's Following: each follow by its picture and name, bold with unread threads,
 * with the red badge of what waits for you there; a click filters by it (several at once), ≠
 * leaves it out. The first FOLLOWS_SHOWN, then the rest behind "N more".
 */
const FOLLOWS_SHOWN = 8;
function simpleFollows() {
  const all = listed().filter((t) => passes(t, 'follow'));
  const on = state.sel.follow || new Set();
  const off = state.not.follow || new Set();
  const by = new Map(myFollows().map((v) => [v, { unread: false, you: 0 }]));
  for (const v of [...on, ...off]) if (!by.has(v)) by.set(v, { unread: false, you: 0 });
  for (const t of all) for (const v of followKeys(t)) { const c = by.get(v); if (c) c.unread ||= Boolean(t.unread); }
  for (const t of badgePool()) for (const v of followKeys(t)) { const c = by.get(v); if (c) c.you += viewCount(t); }
  const order = [...by].map(([v, c]) => [v, { ...c, name: followLabel(v) }])
    .sort(([a, x], [b, y]) => FOLLOW_KINDS.indexOf(followSplit(a)[0]) - FOLLOW_KINDS.indexOf(followSplit(b)[0]) || byName.compare(x.name, y.name));
  const open = state.followsOpen || order.length <= FOLLOWS_SHOWN + 1;
  const rows = order.filter(([v], i) => open || i < FOLLOWS_SHOWN || on.has(v) || off.has(v)).map(([v, c]) => {
    const out = off.has(v);
    return `<div class="fr${on.has(v) ? ' on' : ''}${out ? ' off' : ''}" data-f="follow" data-v="${esc(v)}" title="${esc(`${FOLLOW_NOUN[followSplit(v)[0]]}: ${c.name}${out ? ' (excluded)' : ''}`)}">
      <span class="logo">${followFace(v)}</span><span class="lab${c.unread ? ' new' : ''}">${esc(c.name)}</span>${notButton(out)}${out ? '' : youBadge(c.you)}</div>`;
  });
  const more = open ? '' : `<div class="fr all" data-follows-more><span class="logo"></span><span class="lab dim">${order.length - FOLLOWS_SHOWN} more</span></div>`;
  const clear = on.size || off.size ? '<span class="clear" data-clear="1">Clear</span>' : '';
  return `<div class="card simple follows${clear ? ' active' : ''}" data-f="follow"><h3>Following${clear}${suggestMark()}</h3>${rows.join('') || findRow()}${more}</div>`;
}

/*
 * What to follow, suggested (GET /api/follows/suggest, src/followsuggest.js): asked once the
 * personal view is on screen, again after a follow changes and every SUGGEST_EVERY; never while
 * viewing as someone (the suggestions are the viewer's). The mark on Following counts those on a
 * signal of yours that no suggestions list has shown you yet (FollowSuggest.unseen). A failed ask
 * keeps the last answer, or none (no mark, never a wrong one), and is not asked again before
 * `retryAt`: SUGGEST_RETRY, doubling with each failure in a row up to SUGGEST_EVERY, as every
 * render asks. A forced ask (a follow changed) while one is out is made once that one is back:
 * the answer on its way was read before the change.
 */
const SUGGEST_EVERY = 30 * 60 * 1000;
const SUGGEST_RETRY = 30 * 1000;
const suggested = {
  data: null, at: 0, busy: false, again: false, fails: 0, retryAt: 0,
};
async function loadSuggested(force = false) {
  if (state.as || !personal() || !Follow.ready()) return;
  if (suggested.busy) {
    if (force) suggested.again = true;
    return;
  }
  const now = Date.now();
  if (!force && (suggested.retryAt > now || (suggested.at && now - suggested.at < SUGGEST_EVERY))) return;
  suggested.busy = true;
  let ok = false;
  try {
    suggested.data = await get('/api/follows/suggest');
    suggested.at = Date.now();
    suggested.fails = 0;
    suggested.retryAt = 0;
    ok = true;
  } catch {
    // The last answer stays; the next ask waits.
    suggested.fails += 1;
    suggested.retryAt = Date.now() + Math.min(SUGGEST_EVERY, SUGGEST_RETRY * 2 ** (suggested.fails - 1));
  } finally {
    suggested.busy = false;
  }
  if (suggested.again) {
    suggested.again = false;
    loadSuggested(true);
  } else if (ok && personal()) renderFilters();
}
/** The mark of new suggestions on Following's title, a button that opens them (Follow.suggest). */
function suggestMark() {
  if (state.as || !Follow.ready()) return '';
  const n = FollowSuggest.unseen(suggested.data).length;
  const say = n ? `${n} new ${n === 1 ? 'suggestion' : 'suggestions'} of what to follow, picked for you` : 'Find something to follow';
  return `<button type="button" class="fsugg${n ? ' new' : ''}" data-fsugg title="${esc(say)}" aria-label="${esc(say)}">${n ? `<span class="dot" aria-hidden="true"></span>${n} new` : 'Find more'}</button>`;
}

function renderFilters() { inPass(filterCards); keepFiltersAt(); }
function filterCards() {
  syncList();
  offViewSoon();
  if (personal()) loadSuggested();
  if (simple()) {
    const html = `${showsCard()}${simpleFollows()}${simpleCustomers()}`;
    const box = $('facets');
    if (box.__html !== html) { setHtml(box, html); box.__html = html; }
    return;
  }
  // The column holds its places only while it is on screen (columnPlace).
  state.column = null;
  $('facets').__html = undefined;
  const cards = viewFacets().filter((f) => !f.into).map((f) => {
    const parts = cardFacets(f.id);
    const on = parts.some((x) => filterCount(x.id));
    const rows = f.id === 'follow' && !myFollows().length && !on ? findRow() : null;
    return `<div class="card${on ? ' active' : ''}" data-f="${f.id}"><h3>${esc(f.title)}${on ? '<span class="clear" data-clear="1">Clear</span>' : ''}${f.id === 'follow' ? suggestMark() : ''}</h3>
      ${rows ?? parts.map((x) => `${x === f ? '' : `<div class="fg">${esc(x.title)}</div>`}${facetRows(x)}`).join('')}</div>`;
  });
  if (personal()) cards.unshift(showsCard());
  // Only the cards whose counts or selection changed are rebuilt. They are in `#facets`, which
  // flows them into as many columns as the filters' width has room for (ui/spectrum-inbox.css).
  // Their counts' column is as wide as the most any value can have: every thread listed.
  const box = $('facets');
  const digits = String(String(listed().length).length);
  if (box.style.getPropertyValue('--fr-digits') !== digits) box.style.setProperty('--fr-digits', digits);
  const old = [...box.children];
  if (old.length !== cards.length || old.some((c) => c.__html === undefined)) {
    setHtml(box, cards.join(''));
    [...box.children].forEach((c, i) => { c.__html = cards[i]; });
    pinColumns();
    return;
  }
  cards.forEach((html, i) => {
    if (old[i].__html === html) return;
    const node = toNode(html);
    node.__html = html;
    old[i].replaceWith(node);
    keepFavicons(old[i], node);
  });
  pinColumns();
}

// ---------------------------------------------------------------- the filters' columns
/*
 * Where the filters flow into columns (ui/spectrum-inbox.css, "Wide screens"), the browser
 * balances them anew on every change: a card a few rows longer than it was (the older pages
 * coming in after a reload, a new thread) moves a whole card into the next column, and every
 * card after it with it. So the page says where each column starts (`.card.cb`, a forced column
 * break): at the cuts that balance the cards best (bestCuts), unless the cuts it has are no more
 * than COLUMN_SLACK rows taller than those. While the inbox loads its older pages, it keeps the
 * cuts it has: the ones it had when it was last loaded, kept per inbox, number of columns and
 * cards in localStorage (`opspile.facetcols`), so that a reload starts as it ended.
 */
const FACET_COLS_KEY = 'opspile.facetcols';
const COLUMN_SLACK = 4;
/** How tall the tallest column is, with `heights` cut into columns before each index of `cuts`. */
function tallest(heights, cuts) {
  let most = 0;
  [0, ...cuts].forEach((from, i) => {
    const to = i < cuts.length ? cuts[i] : heights.length;
    most = Math.max(most, heights.slice(from, to).reduce((a, b) => a + b, 0));
  });
  return most;
}
/** The cuts of `heights` into `n` columns (or one per card, if fewer) that make the tallest least. */
function bestCuts(heights, n) {
  const k = Math.min(n, heights.length) - 1;
  let best = null;
  let bestH = Infinity;
  const walk = (cuts, from) => {
    if (cuts.length === k) {
      const h = tallest(heights, cuts);
      if (h < bestH) { best = cuts; bestH = h; }
      return;
    }
    for (let i = from; i <= heights.length - (k - cuts.length); i += 1) walk([...cuts, i], i + 1);
  };
  walk([], 1);
  return best || [];
}
/**
 * The cuts to use for cards `heights` in `n` columns: `had` (the cuts there were) if it still
 * fits them and `keep` says so, or if it makes the tallest column no more than `slack` taller
 * than the best cuts do; the best cuts otherwise.
 */
function pickCuts(heights, n, had, { keep = false, slack = 0 } = {}) {
  const best = bestCuts(heights, n);
  const fits = Array.isArray(had) && had.length === best.length
    && had.every((c, i) => Number.isInteger(c) && c > (i ? had[i - 1] : 0) && c < heights.length);
  if (fits && (keep || tallest(heights, had) <= tallest(heights, best) + slack)) return had;
  return best;
}
const storedFacetCols = () => { try { return JSON.parse(localStorage.getItem(FACET_COLS_KEY) || '{}'); } catch { return {}; } };
let facetCols = { key: null, cuts: null };
/** Sets where each column of filters starts (`.cb`), as pickCuts says, where they are columns. */
function pinColumns() {
  const box = $('facets');
  const cards = [...box.children];
  const cs = getComputedStyle(box);
  const width = parseFloat(cs.columnWidth);
  let n = 1;
  if (cs.display === 'block' && width > 0) {
    const gap = parseFloat(cs.columnGap) || 0;
    const inner = box.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    n = Math.max(1, Math.floor((inner + gap) / (width + gap)));
  }
  let cuts = [];
  if (n > 1 && cards.length > 1) {
    // A card's gap below it is one row (--fr-h): every card's is the same.
    const rowH = parseFloat(getComputedStyle(cards[0]).marginBottom) || 0;
    const heights = cards.map((c) => c.offsetHeight + rowH);
    const key = `${scopeKey()}|${n}|${cards.map((c) => c.dataset.f).join(',')}`;
    const stored = storedFacetCols();
    const had = facetCols.key === key ? facetCols.cuts : stored[key];
    const loading = !state.data || Boolean(state.data.page?.next && state.data.threads.length < BACKFILL);
    cuts = pickCuts(heights, n, had, { keep: loading, slack: COLUMN_SLACK * rowH });
    facetCols = { key, cuts };
    if (!loading && String(stored[key]) !== String(cuts)) {
      try { localStorage.setItem(FACET_COLS_KEY, JSON.stringify({ ...stored, [key]: cuts })); } catch { /* storage is off */ }
    }
  }
  cards.forEach((c, i) => { if (c.classList.contains('cb') !== cuts.includes(i)) c.classList.toggle('cb'); });
}
/** A wider or narrower filter column may hold another number of columns: cut them again. */
function wirePinColumns() {
  let was = null;
  new ResizeObserver(() => {
    const w = $('facets').clientWidth;
    if (w === was) return;
    was = w;
    if (!simple()) pinColumns();
  }).observe($('facets'));
}

// ---------------------------------------------------------------- filters out of view
/*
 * Filters set where the filter column does not show them: the column scrolls without a
 * scrollbar, so a customer picked at the bottom of it filters the list with nothing on screen to
 * say so. A hint at the column's top or bottom edge (`#offview-up`, `#offview-down`, sticky over
 * the cards, ui/spectrum-inbox.css) names what is set out of view that way, picked or excluded: a
 * click on it scrolls the column to the nearest of them, its × clears them. A row is out of view
 * when less than half of it shows. Folded to the rail, the hint is its arrow and how many (it
 * slides out with the cards); on a touch screen a tap on it slides the rail out, too. The hints
 * take no room (they hang off empty boxes), so showing one moves nothing under it.
 */
/** The rows `rows` ({ top, bottom }, as on screen) above `top` and below `bottom`. */
function offView(rows, top, bottom) {
  const up = [];
  const down = [];
  for (const r of rows) {
    const mid = (r.top + r.bottom) / 2;
    if (mid < top) up.push(r);
    else if (mid > bottom) down.push(r);
  }
  return { up, down };
}
/**
 * What a filter row ({ f, v, out }) says in a hint: "Customer: ACME", "Kind ≠ Alert". A value
 * starts with a capital, as on its card, but a customer's name is its own.
 */
function offViewSay(r) {
  const f = FACETS.find((x) => x.id === r.f);
  const label = String((f ? rowLabel(f, r.v) : r.v) || '');
  return { title: f?.title || r.f, label: r.f === 'customer' || !label ? label : cap(label), out: r.out };
}
/**
 * A hint's content for the filters `list`, out of view `dir` ('up' or 'down'): the nearest
 * named, the others counted. Empty without any.
 */
function offViewHtml(list, dir) {
  if (!list.length) return '';
  const says = list.map(offViewSay);
  const near = dir === 'up' ? says[says.length - 1] : says[0];
  const where = dir === 'up' ? 'above' : 'below';
  const n = list.length;
  const lines = says.map((s) => `${s.title}${s.out ? ' ≠ ' : ': '}${s.label}`);
  const what = `${n} ${n === 1 ? 'filter' : 'filters'} set ${where}, out of view`;
  return `<button type="button" class="ov-go" data-ov-go title="${esc(`${what}:\n${lines.join('\n')}\nClick to show`)}" aria-label="${esc(`${what}: ${lines.join(', ')}. Show`)}">`
    + `<span class="s2-chevron${dir === 'up' ? ' up' : ''}" aria-hidden="true"></span><span class="ov-n" aria-hidden="true">${n}</span>`
    + `<span class="ov-say" aria-hidden="true"><b>${esc(near.title)}${near.out ? '</b> ≠ ' : ':</b> '}<span class="${near.out ? 'ov-out' : ''}">${esc(near.label)}</span></span>`
    + `${n > 1 ? `<span class="ov-more" aria-hidden="true">+${n - 1}</span>` : ''}</button>`
    + `<button type="button" class="ov-x" data-ov-clear title="${esc(n === 1 ? 'Clear this filter' : `Clear these ${n} filters`)}" aria-label="${esc(n === 1 ? 'Clear this filter' : `Clear these ${n} filters`)}"><span class="s2-cross" aria-hidden="true"></span></button>`;
}
/** The filter rows set (picked or excluded), where they are on screen. */
function setRows() {
  return [...$('facets').querySelectorAll('.fr[data-v]:is(.on, .off)')].map((el) => {
    const r = el.getBoundingClientRect();
    return {
      el, f: el.dataset.f, v: el.dataset.v, out: el.classList.contains('off'), top: r.top, bottom: r.bottom,
    };
  });
}
const offViewLists = { up: [], down: [] };
function syncOffView() {
  const box = $('filters');
  const edge = box.getBoundingClientRect();
  const lists = offView(setRows(), edge.top, edge.bottom);
  for (const dir of ['up', 'down']) {
    offViewLists[dir] = lists[dir];
    const el = $(`offview-${dir}`);
    const html = offViewHtml(lists[dir], dir);
    if (el.__html === html) continue;
    el.__html = html;
    el.innerHTML = html;
    el.classList.toggle('on', Boolean(html));
  }
}
let offViewFrame = 0;
function offViewSoon() {
  if (offViewFrame) return;
  offViewFrame = requestAnimationFrame(() => { offViewFrame = 0; syncOffView(); });
}
/** Scrolls the filter column so that filter row `el` is in the middle of it. */
function showFilterRow(el) {
  const box = $('filters');
  const r = el.getBoundingClientRect();
  const edge = box.getBoundingClientRect();
  const top = box.scrollTop + r.top - edge.top - (edge.height - r.height) / 2;
  box.scrollTo({ top: Math.max(0, top), behavior: REDUCED_MOTION.matches ? 'auto' : 'smooth' });
}
function wireOffView() {
  const box = $('filters');
  box.addEventListener('scroll', offViewSoon, { passive: true });
  new ResizeObserver(offViewSoon).observe(box);
  new ResizeObserver(offViewSoon).observe($('facets'));
  const click = (dir, e) => {
    syncOffView();
    const list = offViewLists[dir];
    if (!list.length) return;
    if (e.target.closest('[data-ov-clear]')) {
      for (const r of list) toggleFilter(r.f, r.v, r.out);
      render();
      toUrl();
      return;
    }
    if (!e.target.closest('[data-ov-go]')) return;
    const main = document.querySelector('main');
    if (main.classList.contains('rail') && lastPointer !== 'mouse') main.classList.add('railopen');
    showFilterRow((dir === 'up' ? list[list.length - 1] : list[0]).el);
  };
  $('offview-up').addEventListener('click', (e) => click('up', e));
  $('offview-down').addEventListener('click', (e) => click('down', e));
}
// ---------------------------------------------------------------- thread list
// `:name:` to the emoji, for titles (the body renderer does the same).
const emojify = (text) => esc(text).replace(EMOJI_CODE, (m, n) => emojiHtml(n) || m);
/** Text without what platforms rewrite: emoji (characters or :codes:), markup, spacing. */
// eslint-disable-next-line no-misleading-character-class -- the joiner on its own, too
const looseText = (text) => String(text || '').replace(EMOJI_CODE, '').replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\uFE0F\u200D]/gu, '')
  .replace(/<@[^>]+>|@\S+/g, '').replace(/[*_~`>]/g, '').replace(/\s+/g, ' ')
  .trim();

const ourMove = (t) => t.waiting_on === 'us';

/** A thread's kind and, when it is critical or high, its urgency. */
function kindMarks(t) {
  const u = urgencyOf(t);
  return { u: u === 'critical' || u === 'high' ? u : null, k: kindOf(t) };
}
/** The reactions people left in the thread, the most given first. */
function moods(t) {
  const rx = (t.reactions || []).map((r) => ({ ...r, html: emojiHtml(r.emoji, { slack: t.source === 'slack' }) }))
    .filter((r) => r.html).sort((a, b) => b.count - a.count).slice(0, 5);
  const out = rx.map((r) => `<span class="em" title="${esc(`${r.emoji} × ${r.count}`)}">${r.html}</span>`);
  return out.length ? `<span class="moods">${out.join('')}</span>` : '';
}

// What a row sets apart, in its classes: resolved, something unread for you (the red badge's,
// youCount), critical or hot.
const isResolved = (t) => checked(t) || resolvedOf(t) === 'resolved';
const mentionsMe = (t) => t.unread && (t.unreadMentions > 0 || t.mentionedMe);
function flags(t) {
  const status = statusOf(t);
  let out = '';
  if (isResolved(t)) out += ' resolved';
  if (youCount(t)) out += ' mention';
  if (sideCount(t)) out += ' sidenew';
  if (status === 'critical' || status === 'hot') out += ' urgent';
  return out;
}
const titleHtml = (t, hit) => `${t.root_known ? '' : '↳ '}${hit ? marked(t.title || '(no text)', state.search.words) : emojify(t.title || '(no text)')}`;
/**
 * A row's status mark, a stack of Spectrum workflow icons (emoji are for what people put on
 * messages). In front, the thread's kind in the status's color; while the team has not read
 * the thread, smaller, inside an outline of its own shape (`.ringed`, scripts/wf-rings.mjs).
 * Behind it, as many as apply: the urgency (critical or high), a draft (resolved or not: it waits
 * to be sent or discarded), resolved, and our move. They peek out at rest (ui/spectrum-inbox.css,
 * `.mk`) and spread out under the pointer, each with its tooltip.
 */
function statusMark(t, status) {
  const { u, k } = kindMarks(t);
  const behind = [];
  if (u) behind.push({ cls: u, say: `${cap(u)} urgency`, icon: URGENCY_ICON[u] });
  if (t.draft) {
    behind.push({
      cls: 'draft', icon: 'edit', say: 'Draft', hint: `Draft by ${draftBy(t.draft)}, ${ago(t.draft.updated_at)}: ${t.draft.preview}`,
    });
  }
  if (isResolved(t)) behind.push({ cls: 'ok', say: 'Resolved', icon: 'checkmark-circle' });
  if (ourMove(t)) behind.push({ cls: 'us', say: 'Our move', icon: 'call-center' });
  const front = `${cap(k)}${t.unread ? ', unread' : ''}: ${statusHint(t, status)}`;
  const say = [front, ...behind.map((x) => x.say)].join(', ');
  const chips = behind.map((x) => `<span class="mi ${x.cls}" title="${esc(x.hint || x.say)}">${wf(x.icon)}</span>`).join('');
  return `<span class="mks"><span class="mk" role="img" aria-label="${esc(say)}"><span class="mi k s-${status}${t.unread ? ' ring' : ''}" title="${esc(front)}">${wf(KIND_ICON[k] || KIND_ICON.other, t.unread)}</span>${chips}</span></span>`;
}
const rowOpen = (t, hit, cls) => `<div class="t ${t.unread ? 'unread' : ''} ${state.open === t.thread ? 'sel' : ''} ${!hit && state.prevKeys && !state.prevKeys.has(t.thread) ? 'enter' : ''}${hit && !plainHit(hit) ? ' hit' : ''}${flags(t)}${cls}" data-thread="${esc(t.thread)}"${hit ? ` data-hit="1"${hit.snippet ? ` data-msg="${esc(hit.snippet.message)}"` : ''}` : ''}>`;

/** One customer picked in the filters: every row is theirs, so the rows leave it out. */
const oneCustomer = () => state.sel.customer?.size === 1;

/**
 * What a thread is linked with across a partner and its customers (src/threadlinks.js): on a
 * partner's thread the customers it is about, on a customer's the partners whose people post in
 * it, on a public one the customers and partners whose people do, as `{ label, title }` for its
 * row and its header; null where it has neither.
 */
function linkedLabel(linked, { partners = true } = {}) {
  const about = linked?.about || [];
  const withs = (linked?.with || []).filter((o) => partners || o.role === 'customer');
  const name = (o) => o.name || o.slug;
  const more = (list) => (list.length > 1 ? ` +${list.length - 1}` : '');
  if (about.length) {
    return {
      label: `About ${name(about[0])}${more(about)}`,
      title: `A partner's thread about ${about.map(name).join(', ')}`,
    };
  }
  if (withs.length) {
    const of = (role) => withs.filter((o) => (o.role === 'customer') === (role === 'customer')).map(name);
    const said = [of('partner').length ? `the partner ${of('partner').join(', ')}` : '',
      of('customer').length ? `the customer ${of('customer').join(', ')}` : ''].filter(Boolean);
    return {
      label: `With ${name(withs[0])}${more(withs)}`,
      title: `People of ${said.join(' and of ')} post in this thread`,
    };
  }
  return null;
}
/**
 * A row's tag of what its thread is linked with: "About Acme", "With Agency". Where the row or
 * its heading shows the customer's logo the partners are not named: their logos are on it
 * (`partnersIn`, `custIcon`).
 */
const linkedTag = (t, { partners = true } = {}) => {
  const l = linkedLabel(t.linked, { partners });
  return l ? `<span class="lkd" title="${esc(l.title)}">${esc(l.label)}</span>` : '';
};

/**
 * A row's customer's icon, with the logos of the partners whose people post in its thread on
 * its corner (partnerMarks); without them, its favicon alone, or nothing where it has none.
 */
function custIcon(t) {
  const partners = partnersIn([t]);
  if (!partners.length) return favImg(orgIcon(t));
  const own = tile(orgName(t) || '?');
  return `<span class="logo cl">${favImg(orgIcon(t), { fallback: own }) || own}${partnerMarks(partners, 'this thread')}</span>`;
}
/** A row's customer, which shows its card (by keyboard too); a click opens the thread. */
const custChip = (t, inner) => (cardOrg(t.org)
  ? `<span class="cust" data-org="${esc(t.org)}" role="button" tabindex="0" aria-label="${esc([orgName(t), ...partnersIn([t]).map((o) => `with ${o.name || o.slug}`)].join(', '))}">${inner}</span>`
  : `<span class="cust">${inner}</span>`);
/**
 * A thread's row: unread rows are white and read ones tinted. The customer is left out when
 * the filters pick one; the second line says "Y replies, X mentions" and, as far as there is
 * room before the reactions, the latest reply, as Messages does.
 */
function row(t, hit = null) {
  if (simple()) return simpleRow(t, hit);
  const status = statusOf(t);
  const faces = (t.participants || []).map((p) => avatar(p.name || '?', p.avatar, '', {
    key: profileKey(p.key, { ...p, platform: t.source }), tab: true,
  })).join('');
  const replies = Math.max(0, (t.messages || 1) - 1);
  const n = t.occurrences || (t.members || []).length;
  let count = '';
  if (n > 1) count = `${n}×`;
  else if (replies) count = `${replies} ${replies === 1 ? 'reply' : 'replies'}`;
  // The red badge's count: mentions of you, or with replies in a thread of yours, what is new.
  const m = youCount(t);
  const only = m && mentionsMe(t) && m <= (t.unreadMentions || 1);
  let what = `${m} new`;
  if (only) what = `${m} ${m === 1 ? 'mention' : 'mentions'}`;
  // A request: it waits for you until it is answered, read or not.
  if (isRequestKey(t.thread)) what = 'waits for you';
  const mentions = m ? `<b class="men" title="${esc(isRequestKey(t.thread) ? youTitle(m, t) : only ? 'Unread mentions of you' : youTitle(m))}">${count ? ', ' : ''}${what}</b>` : '';
  // The latest reply: the inbox sends it (see `preview`). Not for a thread without replies (its
  // latest message is its title) or a search result (it shows the message that matched).
  const p = replies && (!hit || plainHit(hit)) ? preview(t) : null;
  const said = p?.text ? `<span class="snip" title="${esc(`${p.who}: ${p.text}`)}">${p.who ? `${esc(p.who.split(' ')[0])}: ` : ''}${emojify(p.text)}</span>` : '';
  const cust = oneCustomer() ? '' : custChip(t, `${custIcon(t)}${esc(orgName(t))}`);
  return `${rowOpen(t, hit, `${oneCustomer() ? ' nocust' : ''}${handClass(t, hit)}`)}
    <div class="l1">${statusMark(t, status)}
      <span class="title">${titleHtml(t, hit)}</span>
      <span class="when" title="${esc(activityOf(t))}">${ago(activityOf(t))}</span></div>
    <div class="l2">${cust}${linkedTag(t, { partners: !cust })}
      <span class="faces">${faces}</span>
      ${count || mentions ? `<span class="replies${replies && n <= 1 ? ' re' : ''}">${count}${mentions}</span>` : ''}${said}
      <span class="tags">${sideMark(t)}${moods(t)}</span>
    </div>${hit ? hitLine(hit) : handLine(t)}</div>`;
}

/**
 * The list by customer: the simple personal view, but for a search. With a customer picked
 * it is that customer's heading over all of its threads, and the heading leads back.
 */
const grouped = () => simple() && !searching() && !handOn();
/**
 * A thread's row in the simple personal view: its title (bold while unread) and how long ago,
 * then the latest reply, and the red mark (GROUPS.mark) when it has something for you. The
 * customer is its heading, or picked; only a search result names it. No status, drafts, people,
 * counts or reactions: the expert view has them.
 */
function simpleRow(t, hit = null) {
  const n = youCount(t);
  const p = (!hit || plainHit(hit)) && Math.max(0, (t.messages || 1) - 1) ? preview(t) : null;
  const said = p?.text ? `<span class="snip" title="${esc(`${p.who}: ${p.text}`)}">${p.who ? `${esc(p.who.split(' ')[0])}: ` : ''}${emojify(p.text)}</span>` : '<span class="snip"></span>';
  const cust = (hit || handOn()) && !oneCustomer() ? custChip(t, esc(orgName(t))) : '';
  const dot = GROUPS.mark === 'dot' ? `<span class="you"${n ? ` title="${esc(youTitle(n))}"` : ''}></span>` : '';
  return `${rowOpen(t, hit, ` simple${dot ? ' dotted' : ''}${handClass(t, hit)}`)}
    <div class="l1">${dot}<span class="title">${titleHtml(t, hit)}</span>
      <span class="when" title="${esc(activityOf(t))}">${ago(activityOf(t))}</span></div>
    <div class="l2">${cust}${linkedTag(t, { partners: !grouped() })}${said}${sideMark(t)}${GROUPS.mark === 'badge' ? youBadge(n) : ''}</div>${hit ? hitLine(hit) : handLine(t)}</div>`;
}
/**
 * The list by customer (`shown` in the view's order, latest activity first): each customer
 * where its latest thread is, its heading, the threads it shows (GROUPS.fold), and how many
 * more it has. A thread shown once stays while the list lasts, read or not, as the list keeps
 * its rows. With fold 'new', the customers with nothing new are named at the end instead.
 */
function groupPlan(shown) {
  const L = state.list;
  L.grouped ||= new Set();
  const by = new Map();
  for (const t of shown) {
    if (!by.has(t.org)) by.set(t.org, []);
    by.get(t.org).push(t);
  }
  const plan = [];
  const quiet = [];
  for (const [org, ts] of by) {
    const stays = (t) => t.unread || sideCount(t) > 0 || L.grouped.has(t.thread) || t.thread === state.open;
    let rows = ts;
    if (GROUPS.fold !== 'all' && !oneCustomer()) {
      const kept = new Set(ts.filter(stays));
      if (GROUPS.fold === 'three') for (const t of ts) if (kept.size < 3) kept.add(t);
      rows = ts.filter((t) => kept.has(t));
    }
    if (!rows.length) { quiet.push(org); continue; }
    for (const t of rows) L.grouped.add(t.thread);
    plan.push({
      head: org, you: ts.reduce((n, t) => n + youCount(t), 0), unread: ts.some((t) => t.unread), picked: oneCustomer(), partners: partnersIn(rows),
    });
    for (const t of rows) plan.push({ t });
    if (ts.length > rows.length) plan.push({ more: org, n: ts.length - rows.length });
  }
  if (quiet.length) plan.push({ quiet, alone: !plan.length });
  return plan;
}
/** A customer's heading, its "N more", and the customers with nothing new. */
function groupHtml(x) {
  if (x.quiet) {
    const names = x.quiet.map((v) => `<button type="button" class="linkish" data-group="${esc(v)}">${esc(customerName(v))}</button>`);
    const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
    return `<div class="grp-quiet">${x.alone ? 'Nothing new. ' : ''}Nothing new from ${list}.</div>`;
  }
  if (x.more) {
    return `<button type="button" class="grp-more" data-group="${esc(x.more)}">${x.n} more from ${esc(customerName(x.more))}</button>`;
  }
  const name = customerName(x.head);
  const back = x.picked ? `<button type="button" class="back" data-group="${esc(x.head)}" title="Back to all customers">All customers</button>` : '';
  const keys = stackLine(x.head);
  const stack = keys.length
    ? `<button type="button" class="stk-line" data-stack="${esc(x.head)}" aria-haspopup="dialog" title="${esc(`${name}'s tech stack: ${keys.join(', ')}. Show the drawing`)}">${keys.map((k) => `<span>${esc(k)}</span>`).join('')}</button>`
    : '';
  return `<div class="grp${x.unread ? ' new' : ''}${GROUPS.sticky ? ' sticky' : ''}${keys.length ? ' stacked' : ''}" data-group="${esc(x.head)}"><button type="button" class="gn" data-group="${esc(x.head)}" title="${x.picked ? 'Back to all customers' : `Only ${esc(name)}`}">${logo(x.head, listed(), x.partners)}<span class="nm">${esc(name)}</span>${GROUPS.headBadge ? youBadge(x.you) : ''}</button>${stack}${back}</div>`;
}

/*
 * A customer's tech stack: the parts of its stack drawing (`stacks`, src/orgstacks.js), each in
 * its layer (`vocab.stack`, src/stack.js). Under the customer's heading, the first part of each
 * layer, top to bottom, is its stack at a glance; a click on it shows the drawing from the
 * customer's knowledge base (GET /api/kb/stack, ui/stack.js, as an FMC block diagram). A customer
 * without a drawing has none: Clef's answers are the threads', not the customer's.
 */
/** The customer's parts, in the drawing's order: `[{ tech, name, layer }]`. */
function orgStack(org) {
  return (state.data?.stacks?.[org] || []).map((t) => ({ tech: t.tech, name: t.name, layer: t.layer }));
}
/** The names of the key parts of a customer's stack: each layer's likeliest, but Other's. */
function stackLine(org, parts = orgStack(org)) {
  const by = new Map();
  for (const t of parts) if (t.layer && t.layer !== 'other' && !by.has(t.layer)) by.set(t.layer, t.name);
  return (state.data?.vocab?.stack || []).map((l) => by.get(l.id)).filter(Boolean);
}
/** Pages of the inbox, merged: a customer's drawing is the same on each, the later's kept. */
function mergeStacks(a = {}, b = {}) {
  return { ...(a || {}), ...(b || {}) };
}
const STACK_FRESH_MS = 60 * 1000;
const stackPop = {
  el: null, org: null, anchor: null, stop: null, asked: new Map(),
};
/** GET /api/kb/stack for a customer, kept for a minute; null when it cannot be read. */
function stackOf(org) {
  const hit = stackPop.asked.get(org);
  if (hit && Date.now() - hit.at < STACK_FRESH_MS) return hit.p;
  const p = get(`/api/kb/stack?org=${encodeURIComponent(org)}`).catch(() => null);
  stackPop.asked.set(org, { at: Date.now(), p });
  return p;
}
function stackPopEl() {
  if (stackPop.el) return stackPop.el;
  const el = document.createElement('section');
  el.className = 'stkpop s2-float';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); hideStack(true); } });
  el.addEventListener('click', (e) => { if (e.target.closest('[data-stack-close]')) hideStack(true); });
  document.addEventListener('pointerdown', (e) => {
    if (!el.hidden && !el.contains(e.target) && !e.target.closest('[data-stack]')) hideStack();
  }, true);
  addEventListener('resize', () => hideStack());
  document.body.append(el);
  stackPop.el = el;
  return el;
}
function hideStack(refocus = false) {
  const el = stackPop.el;
  if (!el || el.hidden) return;
  el.hidden = true;
  if (stackPop.stop) stackPop.stop();
  stackPop.stop = null;
  stackPop.anchor?.setAttribute('aria-expanded', 'false');
  if (refocus && stackPop.anchor?.isConnected) stackPop.anchor.focus();
  stackPop.org = null;
}
/** Under `anchor` (or above it, where there is no room), on screen; as wide as it may be. */
function placeStack(el, anchor) {
  const r = anchor.getBoundingClientRect();
  measureFloat(el, ({ w, h }) => {
    let top = r.bottom + 6;
    const up = top + h > window.innerHeight - 8 && r.top - h - 6 > 8;
    // Too tall for either side: as low as it fits, over its button if need be (it scrolls).
    if (up) top = r.top - h - 6;
    else if (top + h > window.innerHeight - 8) top = Math.max(8, window.innerHeight - h - 8);
    el.classList.toggle('s2-up', up);
    // On screen even when its button is not (scrolled away while the drawing loaded).
    el.style.top = `${Math.min(Math.max(8, top), Math.max(8, window.innerHeight - h - 8))}px`;
    el.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
  });
}
/** The drawing's frame: who drew it and when, and where to change it. */
function stackFoot(res) {
  if (!res) return '<span>Only the customer\'s ops teams can see this.</span>';
  const edit = kbFileHref(res.repo, res.path);
  if (!res.drawing) {
    const why = res.error ? `The drawing in the knowledge base cannot be drawn: ${esc(res.error)}.` : 'No drawing yet.';
    return `<span>${why}</span>${res.hash ? `<a href="${esc(edit)}">Fix in the knowledge base</a>` : ''}`;
  }
  const who = /^human:/.test(res.by || '') ? res.by.slice(6) : 'a thread agent';
  const since = res.at ? ago(res.at) : '';
  let when = '';
  if (since === 'now') when = ' just now';
  else if (/^\d+[mhd]$/.test(since)) when = ` ${since} ago`;
  else if (since) when = ` on ${since}`;
  return `<span>Drawn by ${esc(who)}${esc(when)}.</span><a href="${esc(edit)}">${res.may ? 'Edit in the knowledge base' : 'Open in the knowledge base'}</a>`;
}
/** Shows the customer's stack under `anchor`; a second click on the same one closes it. */
async function showStack(org, anchor) {
  const el = stackPopEl();
  if (!el.hidden && stackPop.org === org && stackPop.anchor === anchor) { hideStack(); return; }
  hideStack();
  stackPop.org = org;
  stackPop.anchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  const name = customerName(org);
  el.setAttribute('aria-label', `${name}'s tech stack`);
  const head = `<div class="stk-head"><h3>${esc(name)}'s tech stack</h3><button type="button" class="stk-x" data-stack-close title="Close (Esc)" aria-label="Close"><span class="s2-cross" aria-hidden="true"></span></button></div>`;
  const draw = (res, waiting = false) => {
    if (stackPop.stop) stackPop.stop();
    stackPop.stop = null;
    if (!res?.drawing) {
      // No drawing (or not here yet): no guess at the customer's stack.
      el.innerHTML = `${head}<div class="stk-foot">${waiting ? '<span>Loading the drawing…</span>' : stackFoot(res)}</div>`;
      el.classList.add('guess');
      placeStack(el, anchor);
      return;
    }
    const view = res.drawing;
    el.innerHTML = `${head}${Stack.html(view, { md: (s) => md(s) })}<div class="stk-foot">${stackFoot(res)}</div>`;
    el.classList.remove('guess');
    placeStack(el, anchor);
    // The diagram replaces the list of parts once the renderer has drawn it (ui/stack.js).
    stackPop.stop = Stack.wire(el, view, {
      md: (s) => md(s), title: name, drawn: () => { if (!el.hidden) placeStack(el, anchor); },
    });
  };
  const asked = stackOf(org);
  const pending = stackPop.asked.get(org);
  if (!pending?.done) draw(null, true);
  const res = await asked;
  if (pending) pending.done = true;
  if (stackPop.org !== org || stackPop.anchor !== anchor) return;
  draw(res);
  el.querySelector('[data-stack-close]')?.focus({ preventScroll: true });
}

/** A fenced code block, as src/threads.js `previewOf` reads one. */
const CODE_BLOCK = /```(?:[\w+-]*\n)?([\s\S]*?)(?:```|$)/g;
/** Markdown as one line of plain text, for a preview: a message that is only code, its code. */
const plain = (text) => {
  const s = String(text || '');
  return s.replace(EMOJI_CODE, (m, n) => emojiByName(n) || m)
    .replace(CODE_BLOCK, s.replace(CODE_BLOCK, '').trim() ? ' [code] ' : ' $1 ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' [image] ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<([^|>]+)\|([^>]+)>/g, '$2')
    .replace(/^\s*(?:[-*+]|\d+\.|>|#+|\|)\s*/gm, '')
    .replace(/[*_~`|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
};
/**
 * A row's preview: the thread's latest message as the inbox sends it (`last_text`, from
 * `threads`), else from the thread cache (a thread the cron has not filled in yet, see
 * src/previews.js).
 */
function preview(t) {
  // A bot's reply after it (an agent's post_message) is what is new: it, not what it answers.
  if (t.bot_reply?.text) return { who: t.bot_reply.who || '', text: plain(t.bot_reply.text).slice(0, 220) };
  if (t.last_text) return { who: t.last_author || '', text: plain(t.last_text).slice(0, 220) };
  const ms = (state.cache.get(t.thread)?.data?.messages || [])
    .filter((m) => m.author?.kind !== 'system' && !m.deletedAt && !m.pending);
  const m = ms[ms.length - 1];
  return m ? { who: m.author?.name || '', text: plain(m.body).slice(0, 220) } : null;
}

// ---------------------------------------------------------------- search
// The search box over the list: what it finds (GET /api/search, every platform at once) takes
// the list's place, best match first, each row with the message that matched. The filter
// cards count and filter the results; clearing the search brings the inbox back as it was.
const searching = () => Boolean(state.search.q);
/** A search result's entry: the inbox's own (kept current by live updates), else the search's. */
const searchEntry = (key) => state.data?.threads.find((t) => t.thread === key)
  || state.search.data?.threads.find((t) => t.thread === key);
/** The entries the list and the filter cards are about: the search results, or the inbox. */
function listed() {
  if (!searching()) return state.data?.threads || [];
  return (state.search.data?.hits || []).map((h) => searchEntry(h.thread)).filter(Boolean);
}
const reEscape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** `text`, escaped, with the query's words marked. */
function marked(text, words) {
  const ws = (words || []).filter(Boolean).map(reEscape);
  if (!ws.length) return emojify(text);
  return String(text).split(new RegExp(`(${ws.join('|')})`, 'gi'))
    .map((part, i) => (i % 2 ? `<mark>${emojify(part)}</mark>` : emojify(part))).join('');
}
/** A picked name's result without a message of its own: drawn as the inbox draws its row. */
const plainHit = (hit) => Boolean(hit && !hit.snippet && !hit.fact && ['org', 'channel', 'person', 'account'].includes(hit.matched?.[0]));
const MATCHED = { title: 'Title', place: 'Channel or customer', fact: 'Facts', text: 'Words in a message', topic: 'About this' };
/** A result's third line: the message that matched, else the fact, else why it matched. */
function hitLine(hit) {
  if (plainHit(hit)) return '';
  const words = state.search.words;
  if (hit.snippet) {
    const s = hit.snippet;
    return `<div class="l3" title="${esc(s.text)}">${s.author ? `<b>${esc(s.author)}</b> ` : ''}${marked(s.text, words)}</div>`;
  }
  if (hit.fact) {
    // What the rule that writes the field calls it (or Clairic's name for it): src/label.js vocab.
    return `<div class="l3"><span class="tag">${esc(vocabName('facts', hit.fact.field))}</span> ${marked(hit.fact.value, words)}</div>`;
  }
  return `<div class="l3 dim">${esc(hit.matched.map((m) => MATCHED[m] || m).join(', '))} matches</div>`;
}

/** How many knowledge-base entries a search shows before "N more". */
const KB_SHOWN = 3;
/** `html`'s text, not its tags or entities, with the query's words marked. */
function markHtml(html, words) {
  const ws = (words || []).filter(Boolean).map(reEscape);
  if (!ws.length) return html;
  const re = new RegExp(`(${ws.join('|')})`, 'gi');
  return html.split(/(<[^>]*>|&[#\w]+;)/).map((part, i) => (i % 2 ? part : part.replace(re, '<mark>$1</mark>'))).join('');
}
const kbRendered = new Map();
/**
 * An entry's excerpt or description, markdown as the messages' renderer makes it, inside the
 * entry's link: its links are text (a link in a link is none), and it has no images.
 */
function kbMd(src) {
  let html = kbRendered.get(src);
  if (html === undefined) {
    html = Markdown.render(src, { emoji: (name) => emojiHtml(name) })
      .replace(/<a\b[^>]*>/g, '<span class="ln">').replace(/<\/a>/g, '</span>')
      .replace(/<img\b[^>]*>/g, '');
    if (kbRendered.size >= 200) kbRendered.delete(kbRendered.keys().next().value);
    kbRendered.set(src, html);
  }
  return html;
}
/**
 * The knowledge bases' part of a search (`kb` of GET /api/search): the entries about it, above
 * the threads, each a link to it in the editor of its team's or customer's page, with the
 * markdown around the words (`snippet`), else its description, rendered. The filters are the
 * threads': they leave these be.
 */
function kbSection(kb, words) {
  if (!kb.length) return '';
  const all = state.search.kbAll || kb.length <= KB_SHOWN + 1;
  const rows = (all ? kb : kb.slice(0, KB_SHOWN)).map((k) => {
    const line = k.snippet || k.description || '';
    return `<a class="kbhit" href="${esc(kbFileHref(k.repo, k.path))}">
      <span class="l1"><span class="title">${marked(k.title, words)}</span>${k.type ? `<span class="tag">${esc(k.type)}</span>` : ''}</span>
      <span class="l2">${esc(k.name)} <span class="path">${esc(k.path)}</span></span>
      ${line ? `<div class="l3 md">${markHtml(kbMd(line), words)}</div>` : ''}</a>`;
  }).join('');
  const more = all ? '' : `<button type="button" class="kbmore" data-kbmore>${kb.length - KB_SHOWN} more in the knowledge bases</button>`;
  return `<section class="kbhits" aria-label="Knowledge base"><h3>Knowledge base <span class="n">${kb.length}</span></h3>${rows}${more}</section>`;
}

/** Asks for `q` (after a pause in typing, or at once), and shows the answer when it is the latest. */
let searchTimer = null;
function searchSoon(q, wait = 250) {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => runSearch(q), wait);
}
/**
 * Searches for `q`, and puts it in the address; `asked` when the address asked for it (Back or
 * Forward), which is then left as it is: the rest of the page is not yet what that entry says,
 * and writing it would put the thread you went back from into the entry you went back to.
 */
async function runSearch(q, { asked = false, entity = null } = {}) {
  clearTimeout(searchTimer);
  const query = String(q || '').replace(/\s+/g, ' ').trim();
  const picked = query ? entity || null : null;
  // The same question as the one on screen, or on its way, is not asked again.
  if (query === state.search.q && picked === state.search.entity && (state.search.loading || (state.search.data?.scope === scopeKey() && !state.search.error))) return;
  const seq = ++state.search.seq;
  if (query !== state.search.q) state.search.kbAll = false;
  state.search.q = query;
  state.search.entity = picked;
  if ($('q') && $('q').value.trim() !== query) $('q').value = query;
  if (!asked) toUrl(false);
  if (!query) { Object.assign(state.search, { words: [], data: null, loading: false, error: null }); render(); return; }
  state.search.loading = true;
  state.search.error = null;
  render();
  try {
    const scope = scopeKey();
    const data = await get(`/api/search?${personal() ? 'view=personal' : `team=${encodeURIComponent(state.team)}`}&q=${encodeURIComponent(query)}${picked ? `&in=${encodeURIComponent(picked)}` : ''}`);
    if (seq !== state.search.seq) return;
    data.scope = scope;
    mergeProfiles(data.profiles);
    if (state.data) state.data.people = { ...(data.people || {}), ...(state.data.people || {}) };
    Object.assign(state.search, { data, words: data.words || [], loading: false });
  } catch (e) {
    if (seq !== state.search.seq) return;
    Object.assign(state.search, { data: null, loading: false, error: e.message });
  }
  render();
}
function clearSearch() {
  closeNames();
  if ($('q')) $('q').value = '';
  runSearch('');
}

/*
 * The search box's names (ui/searchnames.js): the customers, channels and people what is typed
 * names, under the box at once, from the names the page asked for once. One picked (Enter, a
 * click) searches for its threads (`in=`), from D1's indexes alone; Enter on nothing picked
 * searches for the words, as before. While names are suggested the words wait for a longer pause
 * (NAMED_WAIT), so that typing a name does not search for each of its beginnings.
 */
const NAMED_WAIT = 1000;
const qnames = { data: null, list: [], i: -1, for: '' };
const NAME_KIND = { org: 'Customer', channel: 'Channel', person: 'Adobe', account: 'Person' };
/** What a picked name searches for, as the count of its results says it: "of ACME", "in #x". */
const NAME_SAID = { org: 'of', channel: 'in', person: 'with', account: 'with' };
function loadNames() {
  return SearchNames.load(get).then((d) => { qnames.data = d; return d; });
}
/** Where a channel or a customer's person is, after its name: its customer (and Teams team). */
function nameHint(n) {
  const org = n.org && qnames.data?.orgs.get(n.org);
  if (n.k === 'channel') return [org?.name, n.group, n.archived ? 'archived' : ''].filter(Boolean).join(', ');
  return n.k === 'account' ? org?.name || '' : '';
}
/**
 * What a name is, for a screen reader only: its icon's shape says it on screen (a platform's logo
 * for a channel, a rounded square for a customer, a circle for a person).
 */
const nameKind = (n) => (n.k === 'org' ? ORG_TYPE[n.type] || NAME_KIND.org : NAME_KIND[n.k]);
function nameIcon(n) {
  if (n.k === 'org') return favImg(n.icon, { fallback: tile(n.name) }) || tile(n.name);
  if (n.k === 'channel') return channelIcon({ source: n.src });
  return avatar(n.name, null, 'ico round').replace(/ title="[^"]*"/, ' aria-hidden="true"');
}
function renderNames() {
  const input = $('q');
  const ul = $('q-names');
  if (!input || !ul) return;
  const open = qnames.list.length > 0;
  ul.hidden = !open;
  input.setAttribute('aria-expanded', String(open));
  if (!open) { input.removeAttribute('aria-activedescendant'); return; }
  const words = qnames.for.split(/\s+/).filter((w) => w.length > 1);
  setHtml(ul, qnames.list.map((n, i) => `<li role="option" id="qn-${i}" data-i="${i}" class="${i === qnames.i ? 'on' : ''}" aria-selected="${i === qnames.i}" aria-label="${esc([n.name, nameHint(n), nameKind(n)].filter(Boolean).join(', '))}">${nameIcon(n)}<span class="nm">${marked(n.name, words)}</span>${nameHint(n) ? `<span class="hint">${esc(nameHint(n))}</span>` : ''}</li>`).join(''));
  if (qnames.i >= 0) input.setAttribute('aria-activedescendant', `qn-${qnames.i}`);
  else input.removeAttribute('aria-activedescendant');
}
/** Suggests the names `text` names; whether there are any (yet: they may still be on their way). */
function suggestNames(text) {
  qnames.for = text;
  if (!qnames.data) {
    loadNames().then(() => { if (qnames.data && qnames.for === text && document.activeElement === $('q')) suggestNames(text); });
    return false;
  }
  qnames.list = text.trim() ? SearchNames.match(qnames.data, text, { scope: screenTeams() }) : [];
  qnames.i = -1;
  renderNames();
  return qnames.list.length > 0;
}
function closeNames() {
  if (!qnames.list.length) return;
  qnames.list = [];
  qnames.i = -1;
  renderNames();
}
/** Searches for the threads of name `n`, its name in the box. */
function pickName(n) {
  closeNames();
  if ($('q')) $('q').value = n.name;
  runSearch(n.name, { entity: SearchNames.ref(n) });
}
/** The kind of name the search on screen is for, as NAME_KIND has them; null for words. */
const searchedKind = () => (state.search.entity ? state.search.entity.slice(0, state.search.entity.indexOf(':')) : null);
/** The results, as rows: built anew when they change, the rest kept. */
function searchRows(box) {
  const { data, loading, error, q } = state.search;
  const all = data?.hits || [];
  const hits = all.filter((h) => { const t = searchEntry(h.thread); return t && passes(t); });
  const on = viewFacets().reduce((n, f) => n + filterCount(f.id), 0) + (state.unread ? 1 : 0) + (whichShow() !== 'recent' ? 1 : 0);
  const filt = filtButton(on);
  let said = 'Searching…';
  if (!loading && error) said = 'Search failed';
  else if (!loading && data) said = `${hits.length}${hits.length < all.length ? ` of ${all.length}` : ''} ${all.length === 1 ? 'result' : 'results'}`;
  // A name's: "12 threads of ACME".
  const kind = searchedKind();
  if (kind && !loading && !error && data) said = `${hits.length}${hits.length < all.length ? ` of ${all.length}` : ''} ${all.length === 1 ? 'thread' : 'threads'} ${NAME_SAID[kind] || 'of'} ${q}`;
  const kb = data?.kb || [];
  // And the knowledge bases' entries (kbSection), above them.
  if (!loading && kb.length) said += `, ${kb.length} ${kb.length === 1 ? 'entry' : 'entries'}`;
  // The view switch stays: a search is of the view on screen, a team's or the personal one.
  const ctl = `<span class="lead">${filt}<span class="found" aria-live="polite">${esc(said)}</span><button class="clearq" data-clearq title="Clear search (Esc)">Clear</button></span><span class="sort">${viewSwitch()}</span>`;
  const head = box.querySelector('.ctl');
  if (head.__html !== ctl) { head.innerHTML = ctl; head.__html = ctl; }
  const list = box.querySelector('.rows');
  // The inbox skips rewriting an empty list when the message matches. A search paints this
  // same list, so that memory no longer describes what is on screen.
  list.__empty = '';
  const made = state.hitNodes || (state.hitNodes = new Map());
  const nodes = hits.map((h) => {
    const html = row(searchEntry(h.thread), h).trim();
    let node = made.get(h.thread);
    if (!node || node.__html !== html) {
      node = toNode(html);
      node.__html = html;
      made.set(h.thread, node);
    }
    preload.observe(node);
    return node;
  });
  for (const c of list.children) if (!nodes.includes(c)) preload.unobserve(c);
  const emptyHtml = () => {
    if (loading && !data) return '<div class="empty">Searching…</div>';
    if (error) return `<div class="empty">${esc(error)}</div>`;
    if (all.length) return `<div class="empty">${all.length} ${all.length === 1 ? 'result is' : 'results are'} hidden by the filters. <button class="linkish" data-unfilter>Show all</button></div>`;
    if (data && kind) {
      const org = kind === 'org' ? state.search.entity.slice(4) : null;
      return `<div class="empty">No threads ${NAME_SAID[kind] || 'of'} ${esc(q)} in this inbox.${org ? ` <a class="linkish" href="${esc(orgHref(org))}">Open ${esc(q)} in Customers</a>` : ''}</div>`;
    }
    return data ? `<div class="empty">${kb.length ? 'No threads' : 'Nothing'} found for “${esc(q)}”.</div>` : '';
  };
  const empty = nodes.length ? '' : emptyHtml();
  // The knowledge bases' entries head the list, the same node while they stay the same.
  const kbHtml = kbSection(kb, state.search.words);
  if (!kbHtml) state.kbNode = null;
  else if (state.kbNode?.__html !== kbHtml) state.kbNode = Object.assign(toNode(kbHtml), { __html: kbHtml });
  if (nodes.length || state.kbNode) list.replaceChildren(...(state.kbNode ? [state.kbNode] : []), ...nodes, ...(empty ? [toNode(empty)] : []));
  else list.innerHTML = empty;
  list.classList.toggle('stale', Boolean(loading && data));
  list.__list = null;
  const keep = new Set(hits.map((h) => h.thread));
  for (const k of made.keys()) if (!keep.has(k)) made.delete(k);
  cardGone();
  state.order = hits.map((h) => h.thread);
}
/** Where the thread scrolls to for message `el`: a little below its top, and below its header
 * where that lies over it (on a phone, wireHeadAway). */
const messageTop = (scroller, el) => Math.max(0, el.offsetTop - scroller.offsetTop
  - parseFloat(getComputedStyle(scroller).paddingTop || 0) - 80);
/** Scrolls the thread to message `el`, a little below its top. */
const scrollToMessage = (scroller, el) => { scroller.scrollTop = messageTop(scroller, el); };
/**
 * The message marked for a moment (markFound), which stays marked where the thread is drawn
 * again meanwhile (remark): `found`, the one a search was for, or `linked`, a link's (`?m=`).
 */
const mark = {
  id: null, cls: '', at: 0, until: 0, timer: 0, els: new Set(),
};
// A link's message is marked for longer: it fades over 3 s (ui/spectrum-inbox.css, `.linked`).
const MARK_MS = { found: 2400, linked: 3200 };
function unmark() {
  for (const n of mark.els) n.classList.remove(mark.cls);
  mark.els.clear();
  mark.id = null;
}
/** Marks message `el` for a moment: the one a search or (`linked`) a link was for. */
function markFound(el, { linked = false } = {}) {
  const cls = linked ? 'linked' : 'found';
  clearTimeout(mark.timer);
  unmark();
  el.querySelector('.bubble')?.style.removeProperty('animation-delay');
  const now = performance.now();
  Object.assign(mark, {
    id: el.dataset.id || null, cls, at: now, until: now + MARK_MS[cls],
  });
  el.classList.add(cls);
  mark.els.add(el);
  mark.timer = setTimeout(unmark, MARK_MS[cls]);
}
/** The marked message, drawn anew in `root`: marked still, its fade going on where it was. */
function remark(root) {
  if (!mark.id || performance.now() >= mark.until) return;
  const el = root.querySelector(`.msg[data-id="${CSS.escape(mark.id)}"]`);
  if (!el || el.classList.contains(mark.cls)) return;
  el.classList.add(mark.cls);
  mark.els.add(el);
  el.querySelector('.bubble')?.style.setProperty('animation-delay', `${Math.round(mark.at - performance.now())}ms`);
}
/**
 * Keeps message `id` where the thread was scrolled to for it while what is above it settles (its
 * images come in, the workspace's emoji), for a few seconds, or until the reader scrolls.
 */
function holdAt(scroller, id, ms = 3000) {
  const feed = scroller.querySelector(':scope > .feed');
  if (!feed || typeof ResizeObserver !== 'function') return;
  const ways = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
  let timer = 0;
  const ro = new ResizeObserver(() => {
    const el = scroller.querySelector(`.msg[data-id="${CSS.escape(id)}"]`);
    if (el) scrollToMessage(scroller, el);
  });
  const stop = () => {
    ro.disconnect();
    clearTimeout(timer);
    for (const w of ways) scroller.removeEventListener(w, stop);
  };
  for (const w of ways) scroller.addEventListener(w, stop, { passive: true });
  ro.observe(feed);
  timer = setTimeout(stop, ms);
}
/**
 * Shows message `id` of thread `thread`: where it is if the open thread has it, else opens its
 * thread at it. `linked`: a link's (`#m=`, messageHref), which says so where it is gone, and is
 * the message in focus then (see "where the thread is read").
 */
function openMessage(thread, id, { linked = false } = {}) {
  const scroller = $('pane').querySelector(':scope > .scroller');
  // Of the open entry: any member's message of that id; of another thread, that thread's own.
  const el = scroller && $('pane').__key === state.open
    && messageEl(scroller, thread === state.open ? id : `${thread}|${id}`);
  if (el) {
    scroller.scrollTo({ top: messageTop(scroller, el), behavior: 'smooth' });
    markFound(el, { linked });
    if (linked) { Object.assign(threadPlace, { key: state.open, m: ownId(el.dataset.id) }); settleUrl(); }
    return;
  }
  state.jump = {
    key: thread, id, linked, keep: linked,
  };
  openThread(thread);
}

// ---------------------------------------------------------------- where the thread is read
/*
 * Where the open thread is scrolled to, and the message in focus, are in the address's fragment
 * (README, "Addresses"), kept as the reader moves (`replaceState`, once the scrolling or the
 * moving between messages stops: Safari refuses more than 100 in 10 s): an address copied from
 * the browser opens the thread for whoever it is sent to where it was read, and Back and Forward
 * find a thread where it was left. Leaving the thread (another one, the list, the new
 * conversation, another view, another page) notes a place still to be noted first, into the
 * entry left (`flushPlace`); Back and Forward cannot, as the entry has changed by then
 * (`cancelPlace`). docs/STATE-MACHINES.md, "Where the thread is read"; docs/models/ThreadPlace.tla. `#at=<message>` is the message at the top
 * of the view, none at the thread's end (where a thread opens anyway); `#m=<message>` the message
 * in focus (↑ and ↓ on the messages, a link's), as long as it is in view. A page opened at them
 * opens the thread there, the message in focus marked (`state.jump`, `keep`). A message is named
 * by its own id, without its thread's key: the members of a re-threaded group are of one channel,
 * whose ids are unique in it, and the address names the group's first thread.
 */
/** The open thread's place: its key, the message in focus (`m`), the one at the top (`at`). */
const threadPlace = { key: null, m: null, at: null };
// The thread's messages: people's, and the lines a request's decisions are.
const FEED_ITEM = ':is(.msg, .sys)';
const FEED_MSG = `${FEED_ITEM}[data-id]`;
/** A message's own id: of its `data-id` (`<thread>|<id>`), or the id as it is. */
const ownId = (id) => {
  const s = String(id ?? '');
  return s.includes('|') ? s.slice(s.indexOf('|') + 1) : s;
};
/** Message `id` in the thread drawn in `root`: by `<thread>|<id>`, or by its own id in any member. */
function messageEl(root, id) {
  if (!root || !id) return null;
  const s = String(id);
  return root.querySelector(`${FEED_ITEM}[data-id="${CSS.escape(s)}"]`)
    || (s.includes('|') ? null : root.querySelector(`${FEED_ITEM}[data-id$="${CSS.escape(`|${s}`)}"]`));
}
/** The message at the top of `scroller`'s view (where it opens again), or null at its end. */
function topMessage(scroller) {
  if (nearBottom(scroller)) return null;
  const pad = parseFloat(getComputedStyle(scroller).paddingTop || 0);
  // As messageTop has it: the place scrollToMessage puts a message at.
  const line = scroller.scrollTop + scroller.offsetTop + pad + 80 + 2;
  let top = null;
  for (const el of scroller.querySelectorAll(FEED_MSG)) {
    if (!el.getClientRects().length) continue;
    if (el.offsetTop > line) break;
    top = el;
  }
  return top || scroller.querySelector(FEED_MSG);
}
const shownIn = (scroller, el) => {
  const r = el.getBoundingClientRect();
  const v = scroller.getBoundingClientRect();
  return r.bottom > v.top && r.top < v.bottom;
};
/** The open thread's place, in the address, as `scroller` shows it now. */
function notePlace(scroller) {
  const key = state.open;
  const pane = $('pane');
  // Not while it opens at the place the address asked for: that place is the address's still.
  if (!key || state.compose || pane.__key !== key || scroller.parentElement !== pane || state.jump?.key === key) return;
  if (threadPlace.key !== key) Object.assign(threadPlace, { key, m: null, at: null });
  const top = topMessage(scroller);
  threadPlace.at = top ? ownId(top.dataset.id) : null;
  const focus = threadPlace.m && messageEl(scroller, threadPlace.m);
  if (!focus || !shownIn(scroller, focus)) threadPlace.m = null;
  settleUrl();
}
let placeTimer = 0;
/** The scroller whose place is still to be noted, or null. */
let placeDue = null;
/** The thread scrolled (or the focus moved in it): its place noted once that stops. */
function placeSoon(scroller) {
  clearTimeout(placeTimer);
  placeDue = scroller;
  placeTimer = setTimeout(() => {
    placeDue = null;
    notePlace(scroller);
  }, 250);
}
/** A place still to be noted, noted now, into the entry on screen: before the thread is left. */
function flushPlace() {
  if (!placeDue) return;
  const scroller = placeDue;
  clearTimeout(placeTimer);
  placeDue = null;
  notePlace(scroller);
}
/** A place still to be noted, not: the entry on screen is another one already (Back, Forward). */
function cancelPlace() {
  clearTimeout(placeTimer);
  placeDue = null;
}
/** The fragment of the open thread's place: `m` and `at` (`at` left out where it is `m`). */
function placeHash() {
  if (!state.open || threadPlace.key !== state.open) return null;
  return { m: threadPlace.m, at: threadPlace.at && threadPlace.at !== threadPlace.m ? threadPlace.at : null };
}
/**
 * Where a thread just drawn (`key`, in `scroller`) opens: at the place its address or a link
 * asked for (`state.jump`: `at` at the top, `id` the message in focus, marked), else at `first`
 * (the first unread message), else at its end. A page opened at a thread draws it twice, as the
 * workspace's emoji come (`live`) and as it is opened, in either order: the one that opens it
 * uses the jump up, so both are there.
 */
function placeOpened(scroller, key, first, { live = false } = {}) {
  const jump = state.jump?.key === key ? state.jump : null;
  if (!live) state.jump = null;
  const found = jump?.id ? messageEl(scroller, jump.id) : null;
  const top = jump?.at ? messageEl(scroller, jump.at) : null;
  const el = top || found || first;
  if (el) scrollToMessage(scroller, el);
  else scroller.scrollTop = scroller.scrollHeight;
  const again = found && mark.id === found.dataset.id && performance.now() < mark.until;
  if (found && !again) markFound(found, { linked: jump.linked });
  // A place asked for, which the thread may still grow above (its images): kept in view.
  const held = top || (found && (jump.linked || jump.keep) ? found : null);
  if (held && scroller.__held !== held.dataset.id) { scroller.__held = held.dataset.id; holdAt(scroller, held.dataset.id); }
  if (jump?.linked && jump.id && !found && !live) toast('The message the link is for is not in this thread anymore.');
  // Where it opened, in the address: a thread placed where it already was (at its first message)
  // fires no scroll event to say so (docs/models/ThreadPlace.tla, `Settled`).
  placeSoon(scroller);
}
/** The open thread at a place its address asks for now (Back, Forward, the fragment changed). */
function showPlace(key, { m = null, at = null } = {}) {
  const scroller = $('pane').querySelector(':scope > .scroller');
  if (!scroller || $('pane').__key !== key) return;
  const top = at && messageEl(scroller, at);
  const focus = m && messageEl(scroller, m);
  const el = top || focus;
  if (el) scroller.scrollTo({ top: messageTop(scroller, el), behavior: REDUCED_MOTION.matches ? 'auto' : 'smooth' });
  else if (!at && !m) scroller.scrollTo({ top: scroller.scrollHeight });
  if (focus) markFound(focus);
}

/** Opens a result at the message that matched. */
function openHit(key) {
  const el = document.querySelector(`#threads .t[data-thread="${CSS.escape(key)}"][data-msg]`);
  state.jump = el ? { key, id: el.dataset.msg } : null;
  openThread(key);
}

// Team order: what needs me most, first. The status piles come first (STATUS_WEIGHT); within
// a pile, the model of ui/rank.js says what needs the team most (learned from Clef's
// judgements of production threads, `npm run rank`), and how close a thread is to me adds to
// it: mentioned me > I posted > mentioned the team > the team posted, 🛟 by a colleague raises
// it, 👀 by a colleague lowers it. Without a model, classicScore: recency always counts; a
// thread that waits on us counts more the longer it waits, the more urgent and unresolved it
// is, and the closer to me; resolved weighs on all of it.
// Neighbouring piles are at least 0.5 apart (× 100: 50), and baseScore stays within ±24, so a
// thread never leaves its pile: keep both so when a pile is added or moved.
const STATUS_WEIGHT = {
  critical: 6, hot: 5, you: 4, waiting: 3, silent: 2, team: 1.5, quiet: 1,
};
const PILE_CLAMP = 24;
function smartScore(t) {
  return STATUS_WEIGHT[statusOf(t)] * 100 + baseScore(t);
}
/** How close a thread is to the viewer, as a factor (1: only the team's). */
function closeness(t) {
  const me = viewerId();
  const team = teamIds();
  let near = 1;
  if ((t.mentioned || []).some((m) => m.person === me) || t.mentionedMe) near = 3;
  else if ((t.posters || []).includes(me) || signals(t).mine) near = 2;
  else if ((t.mentioned || []).some((m) => team.has(m.person))) near = 1.5;
  else if ((t.posters || []).some((p) => team.has(p))) near = 1.2;
  const sig = signals(t);
  // 👀 by a colleague lowers it for you; 🛟 by a colleague raises it.
  return near * (sig.others && !sig.mine ? 0.5 : 1) * (sig.help ? 2 : 1);
}
/** Within a pile: the model's log-odds and the viewer's closeness, kept inside the pile. */
function baseScore(t) {
  const team = Rank.model ? Rank.score(t) : null;
  if (team === null) return classicScore(t);
  return Math.max(-PILE_CLAMP, Math.min(PILE_CLAMP, team + Math.log(closeness(t))));
}
function classicScore(t) {
  const now = Date.now();
  const last = Date.parse(lastOf(t) || t.any_at || 0) || 0;
  const ageH = Math.max(0, (now - last) / 3600000);
  const recency = Math.exp(-ageH / 48);
  const urgency = 1 + (t.label?.urgency ?? 0.5);
  const open = 1 - 0.9 * resolvedP(t);
  const waiting = t.waiting_on === 'us' ? 1 + Math.log2(1 + ageH / 2) : 0.3;
  const unseen = t.unseenByAdobe ? 1.5 : 1;
  const alert = t.kind === 'alert' ? 0.3 : 1;
  return alert * open * (2 * recency + urgency * waiting * unseen * closeness(t));
}

/**
 * The team order learns from what people open (`npm run rank`, src/rankevents.js): a thread
 * clicked in the list wins over the others on screen then. Sent with each of them: its place
 * in the list, its status pile and what ui/rank.js makes of it now, so the training sees what
 * the list showed (and compares threads within a pile, as the model orders them).
 * Not while viewing as someone else, searching, or clicking the thread already open.
 */
function recordPick(key) {
  if (state.as || searching() || !state.data || key === state.open) return;
  const list = $('threads').getBoundingClientRect();
  const top = Math.max(0, list.top);
  const bottom = Math.min(innerHeight, list.bottom);
  const byKey = new Map(state.data.threads.map((t) => [t.thread, t]));
  const shown = [];
  for (const node of $('threads').querySelectorAll('.t[data-thread]:not(.leaving)')) {
    const r = node.getBoundingClientRect();
    const t = byKey.get(node.dataset.thread);
    if (t && r.height && r.bottom > top && r.top < bottom && shown.length < 40) {
      const f = Rank.features(t);
      for (const k of Object.keys(f)) f[k] = Math.round(f[k] * 1000) / 1000;
      shown.push({ thread: t.thread, pos: state.order.indexOf(t.thread), status: statusOf(t), features: f });
    }
  }
  if (shown.length < 2 || !shown.some((x) => x.thread === key)) return;
  fetch('/api/rank/pick', {
    method: 'POST',
    credentials: 'same-origin',
    keepalive: true,
    body: JSON.stringify({ view: personal() ? 'personal' : state.team, clicked: key, shown, model: Rank.model?.trained || 'classic' }),
  }).catch(() => {});
}

const tpl = document.createElement('template');
const toNode = (html) => { tpl.innerHTML = html.trim(); return tpl.content.firstElementChild; };

// Threads in view are fetched ahead, so opening one is instant.
const preload = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) prefetch(e.target.dataset.thread);
}, { root: $('threads'), rootMargin: '200px' });

const FUNNEL = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M2 4h12M4.5 8h7M7 12h2"/></svg>';
const COMPOSE = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M7.5 2.8H3.6a1.1 1.1 0 0 0-1.1 1.1v8.5a1.1 1.1 0 0 0 1.1 1.1h8.5a1.1 1.1 0 0 0 1.1-1.1V8.5"/><path d="M12 1.9a1.2 1.2 0 0 1 1.7 1.7L8 9.3l-2.3.6.6-2.3z"/></svg>';
const SLIDERS = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 4.5h6M11 4.5h3M2 11.5h2M7 11.5h7"/><circle cx="9.5" cy="4.5" r="1.5"/><circle cx="5.5" cy="11.5" r="1.5"/></svg>';

function renderThreads() { inPass(threadRows); }

/**
 * The Filters button of narrower screens, with how many filters are set. In the simple
 * personal view it opens the customers, and carries the red badge of them all but the
 * excluded ones.
 */
function filtButton(on) {
  if (!simple()) return `<button class="filt" data-filters aria-controls="filters" aria-expanded="${state.filtering}" title="Show the filters">${SLIDERS}<span class="word">Filters</span>${on ? `<b>${on}</b>` : ''}</button>`;
  const you = badgePool().reduce((n, t) => n + viewCount(t), 0);
  return `<button class="filt" data-filters aria-controls="filters" aria-expanded="${state.filtering}" title="Show the customers">${SLIDERS}<span class="word">Customers</span>${youBadge(you)}</button>`;
}

/*
 * The thread list stays put while it is the same list: the same view, filters and unread only
 * (`listKey`). Reading a thread changes its score, its status and whether it is unread; none of
 * that moves or hides a row you have seen, and new threads do not push the rows you look at
 * away. While the list lasts:
 * - every thread it has shown stays in it (`held`), read or not, whatever its filters say now:
 *   unread only is "unread when the list was opened", and what came in since; until the inbox has
 *   been away for a while (`forgetRead`), when the read ones but the open thread go;
 * - the rows you have seen (in view, or scrolled past: `seen`) keep their order; the rows below
 *   them are sorted as the view sorts, as older pages come in behind them;
 * - threads that come in (`arrived`: activity since the list was opened, and not in it yet) are
 *   added at the end of a team's list, its queue, and at the top of the personal view, latest
 *   activity first. There, a thread further down that you have not seen comes up to the top
 *   too when it has activity. In a team's list, a critical or hot one (nobody at Adobe has
 *   seen it) comes in right below the rows you have seen instead, not at the end.
 * A new list (another view or filter, unread only on or off, or a click on the view already
 * shown) is sorted afresh. The thread open then (`open`) stays in it when read, if it passes
 * the new filters.
 */
function newList(key = null, open = null) {
  return {
    key, open, fresh: true, order: [], held: new Set(), seen: new Set(), arrived: new Set(), since: '',
  };
}
/**
 * Whether `t` is unread only's now: unread, or with an answer in its sidebar you have not seen
 * (the purple badge). What the filter cards count in unread only (facetRows).
 */
const unreadNow = (t) => t.unread || sideCount(t) > 0;
/**
 * Whether unread only keeps `t`: unread now, shown by the list already, or open when the list was
 * opened.
 */
const keptUnread = (t) => unreadNow(t) || state.list.held.has(t.thread) || t.thread === state.list.open;
const setsKey = (o) => Object.entries(o).filter(([, s]) => s?.size).map(([id, s]) => [id, [...s].sort()])
  .sort((a, b) => a[0].localeCompare(b[0]));
const listKey = () => JSON.stringify([scopeOf(state.data), state.data.as || null, state.unread,
  whichShow(), setsKey(state.sel), setsKey(state.not)]);
/** A new list, when what the list is of changed. */
function syncList() {
  if (!state.data) return;
  const key = listKey();
  if (state.list.key === key) return;
  state.list = newList(key, state.open);
  state.list.since = state.data.threads.reduce((m, t) => (activityOf(t) > m ? activityOf(t) : m), '');
}
/** A thread the list shows: one it has shown already (not an alert in the personal view), or one that passes. */
const onList = (t) => (state.list.held.has(t.thread) && (!personal() || t.kind !== 'alert')
  && (!handOn() || hand.keys.has(t.thread))) || passes(t);
/** The view's order: latest activity first (personal), or what needs me most (a team). */
function viewSort(ts) {
  if (handOn()) return handSort(ts);
  if (personal()) return ts.sort((a, b) => activityOf(b).localeCompare(activityOf(a)));
  // Scores are computed when the inbox loads, not when you read a thread.
  return ts.sort((a, b) => (state.scores.get(b.thread) ?? smartScore(b)) - (state.scores.get(a.thread) ?? smartScore(a)));
}
/** The threads of the list (`sorted`, in the view's order), in the order the list shows them. */
function placeRows(sorted) {
  const L = state.list;
  const prev = L.order;
  let out = sorted;
  if (!L.fresh) {
    const placed = new Set(L.order);
    const unseen = sorted.filter((t) => !L.seen.has(t.thread));
    for (const t of unseen) {
      if ((personal() || !placed.has(t.thread)) && activityOf(t) > L.since) L.arrived.add(t.thread);
    }
    const by = new Map(sorted.map((t) => [t.thread, t]));
    const pinned = L.order.filter((k) => L.seen.has(k) && by.has(k)).map((k) => by.get(k));
    const come = unseen.filter((t) => L.arrived.has(t.thread));
    const rest = unseen.filter((t) => !L.arrived.has(t.thread));
    const urgent = (t) => ['critical', 'hot'].includes(statusOf(t));
    out = personal() ? [...come, ...pinned, ...rest]
      : [...pinned, ...come.filter(urgent), ...rest, ...come.filter((t) => !urgent(t))];
  }
  L.fresh = false;
  L.order = out.map((t) => t.thread);
  // Needs a hand: a seen row that left (Not for me) keeps its place in the order, so its Undo
  // brings it back there. Unseen ones come back by score.
  if (handOn()) {
    const live = new Set(L.order);
    const keys = [...L.order];
    let at = 0;
    for (const k of prev) {
      if (live.has(k)) at = keys.indexOf(k) + 1;
      else if (L.seen.has(k)) keys.splice(at++, 0, k);
    }
    L.order = keys;
  }
  for (const k of L.order) L.held.add(k);
  return out;
}
/**
 * Unread only, after a while away (`AWAY_MS`): the list lets go of the threads it kept because it
 * had shown them, and that are read now. The open thread stays. Whether something changed.
 */
function forgetRead() {
  const L = state.list;
  if (!state.unread || !state.data || !L) return false;
  let gone = false;
  for (const t of state.data.threads) {
    if (t.unread || t.thread === state.open || !L.held.has(t.thread)) continue;
    for (const s of [L.held, L.seen, L.arrived, L.grouped]) s?.delete(t.thread);
    gone = true;
  }
  if (L.open !== state.open) { gone ||= Boolean(L.open); L.open = state.open; }
  return gone;
}
/** The rows in view, and the ones above them, are seen: they keep their order from now on. */
function noteSeen() {
  const box = $('threads');
  const rows = box.querySelector('.rows')?.children;
  if (!rows?.length || searching() || !box.clientHeight) return;
  const bottom = Math.min(box.getBoundingClientRect().bottom, window.innerHeight);
  let lo = 0;
  let hi = rows.length - 1;
  let last = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].getBoundingClientRect().top < bottom) { last = mid; lo = mid + 1; } else hi = mid - 1;
  }
  for (let i = 0; i <= last; i += 1) if (rows[i].dataset.thread && !rows[i].__leave) state.list.seen.add(rows[i].dataset.thread);
}
let seenFrame = 0;
const seenSoon = () => { if (!seenFrame) seenFrame = requestAnimationFrame(() => { seenFrame = 0; noteSeen(); }); };
/** The personal view (the default), then each of the viewer's teams: one switch, the active one highlighted. */
function viewSwitch() {
  const mine = personal();
  const views = [{
    slug: '', name: 'Personal', on: mine,
  }, ...(state.teams || []).map((t) => ({
    slug: t.slug, name: t.name, on: !mine && t.slug === state.team,
  }))];
  // What Personal shows (For you, Needs a hand, All recent) is its Show filter's (showsCard).
  const seg = (v) => `<button role="radio" aria-checked="${v.on}" data-view="${esc(v.slug)}"><span class="vn">${esc(v.name)}</span>${v.on ? '' : viewBadge(v.slug)}</button>`;
  return `<span class="order" role="radiogroup" aria-label="Inbox">${views.map(seg).join('')}</span>`;
}
/**
 * What waits for you in a view, its red number in the switch (not on the view on screen: its
 * filters say it). Each thing that waits is in one view, so the views add up to Inbox's number in
 * the header (ui/header.js): Personal has the messages for you, wherever their threads are filed,
 * and the questions agents asked you; the admin team's inbox its requests; a team's, nothing of
 * its own. A view's filters add up to it (viewCount).
 */
function viewWaits(slug) {
  if (state.as || !globalThis.Header?.counts) return 0;
  const c = Header.counts();
  if (!slug) return c.you + c.questions;
  return slug === 'admin' && state.me?.admin ? c.admin : 0;
}
function viewBadge(slug) {
  const n = viewWaits(slug);
  if (!n) return '';
  const said = slug
    ? `${n} ${n === 1 ? 'request waits' : 'requests wait'} for the admin team: show them`
    : `${n} ${n === 1 ? 'waits' : 'wait'} for you here: messages for you, and questions`;
  return `<b class="men" data-waits="${esc(slug)}" title="${esc(said)}" aria-label="${esc(said)}">${n > 99 ? '99+' : n}</b>`;
}
/**
 * The view switch on a phone scrolls sideways when its views do not fit (see the styles): the
 * picked one is scrolled into it, without moving the list or the page.
 */
function showView(head) {
  const order = head.querySelector('.order');
  const on = order?.querySelector('[aria-checked="true"]');
  if (!on || order.scrollWidth <= order.clientWidth) return;
  const { left, right } = on.getBoundingClientRect();
  const box = order.getBoundingClientRect();
  if (left < box.left) order.scrollLeft += left - box.left;
  else if (right > box.right) order.scrollLeft += right - box.right;
}
const LOUPE = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg>';
/** The list's heading, made once: the search box (kept, as you type in it), then the controls. */
function listHead(box) {
  if (box.querySelector('.rows')) return;
  box.innerHTML = `<div class="count"><label class="find">${LOUPE}<input id="q" type="search" role="combobox" aria-autocomplete="list" aria-controls="q-names" aria-expanded="false" aria-label="Search threads on Slack, Teams and Discord" aria-keyshortcuts="/" autocomplete="off" spellcheck="false" enterkeyhint="search"><kbd>/</kbd><ul class="qnames s2-float" id="q-names" role="listbox" aria-label="Customers, channels and people" hidden></ul></label><div class="ctl"></div></div><div class="rows"></div>`;
  // How tall the heading is, for what sticks under it (the customers' headings, GROUPS.sticky).
  const head = box.querySelector('.count');
  new ResizeObserver(() => box.style.setProperty('--list-head', `${head.offsetHeight}px`)).observe(head);
  const input = $('q');
  input.value = state.search.q;
  input.addEventListener('input', () => searchSoon(input.value, suggestNames(input.value) ? NAMED_WAIT : 250));
  // The names are asked for when the box is first used; its text, unless a name's, suggests them.
  input.addEventListener('focus', () => { if (state.search.entity || !input.value.trim()) loadNames(); else suggestNames(input.value); });
  input.addEventListener('blur', closeNames);
  input.addEventListener('keydown', (e) => {
    const n = qnames.list.length;
    if (n && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.altKey) {
      // Through the names, and back to what is typed past either end.
      e.preventDefault();
      if (e.key === 'ArrowDown') qnames.i = qnames.i + 1 < n ? qnames.i + 1 : -1;
      else qnames.i = qnames.i < 0 ? n - 1 : qnames.i - 1;
      renderNames();
      $(`qn-${qnames.i}`)?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      if (n && qnames.i >= 0) pickName(qnames.list[qnames.i]);
      else {
        closeNames();
        runSearch(input.value, { entity: input.value.trim() === state.search.q ? state.search.entity : null });
      }
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (n) closeNames();
      else if (input.value || searching()) clearSearch();
      else input.blur();
    }
    if (e.key === 'ArrowDown' && !e.altKey && state.order.length) { e.preventDefault(); input.blur(); (searching() ? openHit : openThread)(state.order[0]); }
  });
  const list = $('q-names');
  // A press keeps the focus in the box, so the list is still there for the click.
  list.addEventListener('mousedown', (e) => e.preventDefault());
  list.addEventListener('click', (e) => {
    const li = e.target.closest('li[data-i]');
    if (li) { e.preventDefault(); pickName(qnames.list[Number(li.dataset.i)]); }
  });
}
/** Teams that still have unread threads: fewest members first, the admin team last. */
function orderElsewhere(teams) {
  const admin = (t) => t.slug === 'admin';
  return [...(teams || [])].filter((t) => t.unread > 0).sort((a, b) => {
    if (admin(a) !== admin(b)) return admin(a) ? 1 : -1;
    return a.members - b.members || String(a.name).localeCompare(b.name);
  });
}
/** "N more unread thread(s) for your NAME team". `name` is already escaped when it is HTML. */
function elsewhereBit(t, name) {
  const word = t.unread === 1 ? 'thread' : 'threads';
  return `${t.unread} more unread ${word} for your ${name} team`;
}
/**
 * The line under the personal unread list once every page of it is loaded.
 * One team names that team; several go smallest first, the admin team last.
 */
function endSentence(teams, nameOf = (t) => t.name) {
  const rows = orderElsewhere(teams);
  const lead = "You've reached the end.";
  if (!rows.length) return lead;
  const bits = rows.map((t) => elsewhereBit(t, nameOf(t)));
  const verb = rows[0].unread === 1 ? 'is' : 'are';
  const tail = bits[bits.length - 1];
  const body = bits.length === 1 ? tail
    : `${bits.slice(0, -1).join(', ')}${bits.length > 2 ? ',' : ''} and ${tail}`;
  return `${lead} But there ${verb} ${body}.`;
}
function endHtml(teams) {
  const name = (t) => {
    const label = `<button type="button" class="linkish" data-view="${esc(t.slug)}">`;
    return `${label}${esc(t.name)}</button>`;
  };
  return `<div class="end" role="status">${endSentence(teams, name)}</div>`;
}
/**
 * The end line counts every unread thread, alerts included. A team's type filter would hide
 * those alerts, so following a team name there opens the team without it (`allKinds`, which
 * switchView applies to the filters of the team it opens).
 */
const endTeam = (view) => Boolean(view.closest('.end'));
function allKinds() {
  delete state.sel.type;
  delete state.not.type;
}
/** Shown once the personal unread list has nowhere left to scroll, and no facet is filtering it. */
/**
 * An empty personal view, before any filter or search: what comes into it, and what to follow
 * (ui/followsuggest.js), instead of "Nothing matches these filters". Someone on no ops team
 * starts here.
 */
function gettingStarted() {
  if (!personal() || searching() || whichShow() !== 'recent' || !Follow.ready()) return '';
  if ((state.data?.threads || []).length || state.data?.page?.next) return '';
  if (viewFacets().some((f) => filterCount(f.id))) return '';
  const teams = (state.teams || []).length;
  const why = teams ? '' : ' You are not on an ops team, so following is how threads come here.';
  return `<div class="getstarted"><h2>Follow what you work on</h2>
    <p>Personal shows the threads you post in, are mentioned in, or follow.${why}</p>
    <div class="fs-mount"></div>
    <button type="button" class="primary gs-done" hidden>Show their threads</button></div>`;
}

function endNote() {
  if (!personal() || !state.unread || searching() || state.data?.page?.next) return '';
  if (whichShow() !== 'recent' || viewFacets().some((f) => filterCount(f.id))) return '';
  return endHtml(state.data?.elsewhere);
}

/*
 * The rows move while the list changes under them, as long as it is the same list (`state.list`):
 * a row that moves slides from where it was to where it goes (FLIP), one that leaves folds away
 * before it goes, the rows below coming up as it does, and one that comes into view from
 * elsewhere (or back) fades in. Only rows on screen, before and after: one that comes from off
 * screen or goes there is simply there. A new list (another view or filter, unread only), a
 * search, a page in the background and reduced motion change at once.
 * A leaving row is out of `state.order`, inert and `.leaving`; it stays in `state.rowNodes`, as
 * any row a filter hid, and is taken back if its thread shows again before it is gone.
 */
let rowTiming = null;
/** `--row-move`, `--row-leave` and `--row-in` (ui/spectrum-inbox.css), as WAAPI timings. */
function rowTimings() {
  if (rowTiming) return rowTiming;
  const css = getComputedStyle($('threads'));
  const timing = (name) => {
    const m = /^([\d.]+)(m?s)\s+(.+)$/.exec(css.getPropertyValue(name).trim());
    return m && { duration: Number(m[1]) * (m[2] === 's' ? 1000 : 1), easing: m[3] };
  };
  const t = { move: timing('--row-move'), leave: timing('--row-leave'), in: timing('--row-in') };
  if (t.move && t.leave && t.in) rowTiming = t;
  return t.move && t.leave && t.in ? t : null;
}
/** The part of the list on screen: the scroller, within the window. */
function rowBand(box) {
  const r = box.getBoundingClientRect();
  return { top: Math.max(0, r.top), bottom: Math.min(innerHeight, r.bottom) };
}
/**
 * Where the children of `list` on screen (`band`) are drawn: their tops, by node. A sticky
 * heading is where it sticks, so its group's heading above the band is one of them too.
 */
function rowTops(list, band) {
  const kids = list.children;
  const tops = new Map();
  const rect = (i) => {
    const k = kids[i].classList.contains('sticky') && kids[i + 1] ? i + 1 : i;
    return kids[k].getBoundingClientRect();
  };
  let lo = 0;
  let hi = kids.length - 1;
  let first = kids.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rect(mid).bottom > band.top) { first = mid; hi = mid - 1; } else lo = mid + 1;
  }
  const from = Math.max(0, first - 1);
  let head = from - 1;
  while (head >= 0 && kids[head].classList.contains('t')) head -= 1;
  const stuck = head >= 0 && kids[head].classList.contains('sticky') && kids[head].getBoundingClientRect();
  if (stuck && stuck.bottom > band.top && stuck.top < band.bottom) tops.set(kids[head], stuck.top);
  for (let i = from; i < kids.length; i += 1) {
    const r = kids[i].getBoundingClientRect();
    if (r.top >= band.bottom) break;
    if (r.height && r.bottom > band.top) tops.set(kids[i], r.top);
  }
  return tops;
}
/** Runs `fn` once `anim` is over, or a little after it should be (a page in the background draws no frames). */
function afterAnim(anim, fn) {
  let done = false;
  const once = () => { if (!done) { done = true; fn(); } };
  anim.finished.then(once, once);
  setTimeout(once, anim.effect.getComputedTiming().endTime + 100);
}
/** Row `node` folds away, then goes. It is out of reach meanwhile. */
function leaveRow(node, timing) {
  if (node.__leave) return;
  preload.unobserve(node);
  node.classList.add('leaving');
  node.inert = true;
  node.__flip?.cancel();
  const anim = node.animate([
    { height: 0, paddingTop: 0, borderBottomWidth: 0, opacity: 0 },
  ], { ...timing, fill: 'forwards' });
  node.__leave = anim;
  afterAnim(anim, () => {
    if (node.__leave !== anim) return;
    stopLeave(node);
    node.remove();
  });
}
/** Row `node` stays after all (its thread shows again), or goes at once. */
function stopLeave(node) {
  if (!node.__leave) return;
  const anim = node.__leave;
  node.__leave = null;
  anim.cancel();
  node.classList.remove('leaving');
  node.inert = false;
}
/** The rows on screen now slide from where they were (`before`), or fade in if they were not on screen. */
function moveRows(list, before, band, timing) {
  for (const [n, now] of rowTops(list, band)) {
    if (n.__leave) continue;
    const was = before.get(n);
    if (was === undefined) {
      if (n.classList.contains('t') && !n.classList.contains('enter') && !n.__fade) {
        const fade = n.animate([{ opacity: 0 }, { opacity: 1 }], timing.in);
        n.__fade = fade;
        afterAnim(fade, () => { if (n.__fade === fade) n.__fade = null; });
      }
      continue;
    }
    // A slide still under way to where the row is now goes on; else it starts from where it is drawn.
    if (n.__flip && n.__flipAt === n.offsetTop) continue;
    let top = now;
    if (n.__flip) { n.__flip.cancel(); n.__flip = null; top = n.getBoundingClientRect().top; }
    const dy = was - top;
    if (Math.abs(dy) < 2) continue;
    const flip = n.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], timing.move);
    n.__flip = flip;
    n.__flipAt = n.offsetTop;
    afterAnim(flip, () => { if (n.__flip === flip) n.__flip = null; });
  }
}

function threadRows() {
  const box = $('threads');
  if (!state.data) return;
  listHead(box);
  syncList();
  if (searching()) { searchRows(box); return; }
  const listedRows = placeRows(viewSort(state.data.threads.filter(onList)));
  const plan = grouped() ? groupPlan(listedRows) : null;
  const shown = plan ? plan.filter((x) => x.t).map((x) => x.t) : listedRows;
  const unread = `<button class="unread" data-unread aria-pressed="${state.unread}" title="${state.unread ? 'Showing unread threads only' : 'Show unread threads only'}" aria-label="Unread only">${FUNNEL}</button>`;
  const sorter = viewSwitch();
  // Narrower screens keep the filter cards in a drawer, opened from here (see the styles).
  const on = viewFacets().reduce((n, f) => n + filterCount(f.id), 0) + (whichShow() !== 'recent' ? 1 : 0);
  const filt = filtButton(on);
  // Filters (narrow screens) and unread only on the left, the view switch on the right.
  // The bell: notifications for this view, with its filters (not while viewing as someone).
  const rung = bellOn();
  const bell = state.as ? '' : `<button class="bell" data-bell aria-pressed="${rung}" title="${rung ? 'Stop notifications for this view' : 'Notify me of new messages in this view'}" aria-label="Notifications for this view">${BELL}</button>`;
  // Start a thread (not while viewing as someone: that is read-only).
  const post = state.as ? '' : `<button class="newpost" data-compose aria-pressed="${Boolean(state.compose)}" title="Start a new thread" aria-label="Start a new thread">${COMPOSE}</button>`;
  const count = `<span class="lead">${filt}${unread}${bell}${post}</span><span class="sort">${sorter}</span>`;
  const head = box.querySelector('.ctl');
  if (head.__html !== count) { head.innerHTML = count; head.__html = count; showView(head); }
  // Patch the list instead of rebuilding it: unchanged rows keep their DOM (and images),
  // also rows a filter hid for a while, which are kept aside for when they show again.
  const list = box.querySelector('.rows');
  const existing = state.rowNodes || (state.rowNodes = new Map());
  for (const c of list.children) if (c.dataset.thread && !c.dataset.hit && !c.__leave) existing.set(c.dataset.thread, c);
  list.classList.remove('stale');
  // The rows move (moveRows) while it is the same list, from where they are on screen now.
  const timing = list.__list === state.list && !REDUCED_MOTION.matches && !hidden() ? rowTimings() : null;
  const band = timing && list.children.length ? rowBand(box) : null;
  const before = band ? rowTops(list, band) : null;
  const nodes = shown.map((t) => {
    const html = row(t);
    // Selection, read state and the status dot change on a click; only the first line is
    // updated then, so the second line (avatars, favicon) keeps its DOM and does not flicker.
    const cls = /^<div class="([^"]*)"/.exec(html.trim())[1];
    const body = html.trim().replace(/^<div class="[^"]*"/, '<div');
    const old = existing.get(t.thread);
    const l2 = /<div class="l2">[\s\S]*$/.exec(body)[0];
    if (old && (old.__body === body || old.__l2 === l2)) {
      stopLeave(old);
      old.className = cls.replace(/\benter\b/, '').trim();
      if (old.__body !== body) {
        old.querySelector('.l1').outerHTML = /<div class="l1">[\s\S]*?<\/div>/.exec(body)[0];
        old.__body = body;
      }
      if (!old.isConnected) { preload.observe(old); keepFavicons(null, old); }
      return old;
    }
    return {
      html, body, l2, thread: t.thread, old,
    };
  });
  // Rows and headings drawn anew, each with what it replaces: their favicons stay (keepFavicons).
  const redrawn = [];
  // New rows are parsed together, in one go.
  const fresh = nodes.map((n, i) => i).filter((i) => !(nodes[i] instanceof Element));
  if (fresh.length) {
    tpl.innerHTML = fresh.map((i) => nodes[i].html.trim()).join('');
    const made = [...tpl.content.children];
    for (const [k, i] of fresh.entries()) {
      const n = nodes[i];
      const node = made.length === fresh.length ? made[k] : toNode(n.html);
      node.__body = n.body;
      node.__l2 = n.l2;
      preload.observe(node);
      if (n.old) redrawn.push([n.old, node]);
      existing.set(n.thread, node);
      nodes[i] = node;
    }
  }
  // The customers' headings, between their threads (the list by customer).
  if (plan) {
    const heads = state.groupNodes || (state.groupNodes = new Map());
    const byThread = new Map(nodes.map((n) => [n.dataset.thread, n]));
    const seq = plan.map((x) => {
      if (x.t) return byThread.get(x.t.thread);
      let key = `head:${x.head}`;
      if (x.more) key = `more:${x.more}`;
      else if (x.quiet) key = 'quiet';
      const html = groupHtml(x);
      let node = heads.get(key);
      if (!node || node.__html !== html) {
        const was = node;
        node = toNode(html);
        node.__html = html;
        heads.set(key, node);
        if (was) redrawn.push([was, node]);
      }
      return node;
    });
    nodes.splice(0, nodes.length, ...seq);
  }
  const keep = new Set(nodes);
  const note = endNote();
  if (!nodes.length) {
    for (const c of list.children) preload.unobserve(c);
    const said = mentionsOn() ? '<div class="empty">Nothing here mentions you or has you in it. <button type="button" class="linkish" data-foryou="0">Show all recent</button></div>' : '';
    const empty = handOn() ? handEmpty() : mentionsOn() ? `${said}${note}`
      : (note || gettingStarted() || '<div class="empty">Nothing matches these filters.</div>');
    if (list.__empty !== empty) {
      list.innerHTML = empty;
      list.__empty = empty;
      const mount = list.querySelector('.getstarted:not(.handfind) .fs-mount');
      if (mount) Follow.mountSuggest(mount);
      const done = list.querySelector('.getstarted .gs-done');
      if (done) done.onclick = () => loadInbox();
    }
  } else {
    list.__empty = '';
    // A row on screen whose thread the list no longer shows folds away where it is: after the
    // row it came after. One whose thread is shown anew (`fresh`) moves from where it was.
    const showing = new Set(shown.map((t) => t.thread));
    const leaving = new Map();
    let prev = null;
    [...list.children].forEach((c) => {
      if (keep.has(c)) { prev = c; return; }
      if (c.classList.contains('older') || c.classList.contains('end') || c.classList.contains('handerr')) return;
      const key = c.classList.contains('t') && !c.dataset.hit ? c.dataset.thread : null;
      if (before?.has(c) && key && !showing.has(key)) {
        leaveRow(c, timing.leave);
        leaving.set(prev, [...(leaving.get(prev) || []), c]);
        return;
      }
      if (before?.has(c) && key && existing.get(key) !== c) before.set(existing.get(key), before.get(c));
      stopLeave(c);
      preload.unobserve(c);
      c.remove();
    });
    const seq = leaving.size ? [...(leaving.get(null) || [])] : nodes;
    if (leaving.size) for (const n of nodes) seq.push(n, ...(leaving.get(n) || []));
    seq.forEach((n, i) => { if (list.children[i] !== n) list.insertBefore(n, list.children[i] || null); });
    for (const [was, node] of redrawn) if (!was.isConnected && node.isConnected) keepFavicons(was, node);
    if (before) moveRows(list, before, band, timing);
  }
  // The end of the list: older threads, while there are any.
  let older = list.querySelector(':scope > .older');
  const more = state.data.page?.next;
  const label = paging ? 'Loading older threads…' : 'Load older threads';
  if (more) {
    if (!older) older = toNode('<button class="older" data-older></button>');
    if (older.textContent !== label) older.textContent = label;
    older.disabled = Boolean(paging);
    if (list.lastElementChild !== older) list.append(older);
  } else if (older) older.remove();
  // The end of the personal unread list: what the other teams still have.
  let foot = list.querySelector(':scope > .end');
  if (note && nodes.length) {
    if (!foot || foot.__html !== note) {
      const next = toNode(note);
      next.__html = note;
      if (foot) foot.replaceWith(next);
      foot = next;
    }
    if (list.lastElementChild !== foot) list.append(foot);
  } else if (foot && !note) foot.remove();
  // Needs a hand, a load failed while rows are shown: they stay, with a note and a retry.
  let herr = list.querySelector(':scope > .handerr');
  if (handOn() && hand.failed && nodes.length) {
    const html = `<div class="empty handerr" role="alert">${handNote()}</div>`;
    if (!herr || herr.__html !== html) {
      const next = toNode(html);
      next.__html = html;
      if (herr) herr.replaceWith(next);
      herr = next;
    }
    if (list.lastElementChild !== herr) list.append(herr);
  } else if (herr) herr.remove();
  // Rows of threads that are no longer in the inbox are let go.
  const known = new Set(state.data.threads.map((t) => t.thread));
  for (const k of existing.keys()) if (!known.has(k)) existing.delete(k);
  cardGone();
  state.order = shown.map((t) => t.thread);
  state.prevKeys = known;
  list.__list = state.list;
  noteSeen();
}
function render() { syncRail(); inPass(() => { renderFilters(); renderThreads(); }); tellHeader(); syncHand(); }
/**
 * What waits for you in the threads this page has loaded, for Inbox in the header (ui/header.js
 * `waiting`): fresher than its GET /api/waiting. Told when it changes only.
 */
let toldHeader = '';
function tellHeader() {
  if (state.as || !state.data?.threads || !globalThis.Header?.waiting) return;
  const known = {};
  for (const t of state.data.threads) {
    if (isRequestKey(t.thread) || t.kind === 'alert') continue;
    for (const m of t.members || []) known[m.thread] = { n: 0, entry: t.thread };
    known[t.thread] = {
      n: youCount(t), team: t.team || null, org: t.org || null, entry: t.thread,
    };
  }
  const said = `${personal()}${JSON.stringify(known)}`;
  if (said === toldHeader) return;
  toldHeader = said;
  // Personal has every thread with something for you: what it has loaded is what waits. A team's
  // inbox only says what changed of those.
  Header.waiting(known, { update: !personal() });
  fillWaiting();
}
// ---------------------------------------------------------------- needs a hand
/*
 * Needs a hand (the personal view's third pick, `hand=1`; src/hand.js, docs/ARCHITECTURE.md):
 * GET /api/inbox?view=hand answers the personal view's own entries that wait on us in what the
 * viewer follows, each with `hand` ({ reasons, staff, send, connect? }). The entries the inbox
 * has not loaded (older than its pages) are merged into it as fillWaiting does, so the rows,
 * the facets and the scores are the list's own; `hand.keys` says which of them are Needs a
 * hand's, and the page keeps those that are overdue (`handKeeps`: the server's candidates are
 * loose). Loaded when the pick is made or shown on load (`syncHand`, from `render`) and again
 * once a minute while it is on screen; a failure is its own state with a retry, never an empty
 * list. "Not for me" is POST /api/hand/dismiss, its Undo DELETE.
 */
const HAND_EVERY = 60000;
const hand = {
  status: 'idle', error: '', failed: false, keys: new Map(), as: null, gen: 0, busy: new Set(), timer: 0,
};
/** Whether Needs a hand keeps `t`: one it listed, that is overdue now. */
const handKeeps = (t) => hand.keys.has(t.thread) && overdueOnUs(t, Date.now());
/** Needs a hand's order: team rank and closeness, highest first. */
const handSort = (ts) => ts.sort((a, b) => baseScore(b) - baseScore(a));
/** The list is asked again at the next render (a follow changed, say). */
function handStale() {
  hand.gen += 1;
  if (hand.status !== 'idle') hand.status = 'idle';
}
/** Loads, when Needs a hand is on screen and the list is not loaded; forgets it when it is not. */
function syncHand() {
  if ((state.as || null) !== hand.as) { hand.as = state.as || null; hand.keys = new Map(); handStale(); }
  // Only the personal view's own data is asked about (not a team's, while it is being left).
  if (!handOn() || !state.data || scopeOf(state.data) !== '~personal') {
    if (hand.status !== 'loading') hand.status = 'idle';
    clearInterval(hand.timer);
    hand.timer = 0;
    return;
  }
  if (!hand.timer) {
    hand.timer = setInterval(() => { if (handOn() && !hidden() && state.data && scopeOf(state.data) === '~personal') loadHand(true); }, HAND_EVERY);
  }
  if (hand.status === 'idle') loadHand();
}
/**
 * What a thread row holds for the viewer alone: read marks, which `markRead` and `seeRead` set
 * here before the server has them. A refresh of an entry never takes these from the answer.
 */
const LOCAL_READ = new Set([
  'unread', 'unseen', 'mentionedMe', 'unreadMentions', 'unreadForYou', 'attention', 'readers',
  'unseenByAdobe',
]);
/**
 * Brings an entry the inbox already holds up to date from the hand's answer `next`: what decides
 * overdue, waiting and rank (timestamps, label, waiting_on, signals, resolution, members and
 * counts) is the answer's, the viewer's read marks stay (unless the entry has newer activity than
 * the page knew, then the server's say so). The row stays where it is: scores are not recomputed.
 */
function refreshEntry(t, next) {
  const newer = String(memberLast(next) || '') > String(memberLast(t) || '');
  for (const [k, v] of Object.entries(next)) {
    if (k === 'hand' || (!newer && LOCAL_READ.has(k))) continue;
    t[k] = v;
  }
}
/** Asks for the list: `quiet` keeps what is shown while it does, and keeps it when it fails. */
async function loadHand(quiet = false) {
  if (hand.status === 'loading') return;
  hand.gen += 1;
  const gen = hand.gen;
  const scope = scopeOf(state.data);
  if (!quiet) hand.keys = new Map();
  hand.status = 'loading';
  if (!quiet) render();
  let p = null;
  try {
    p = await get('/api/inbox?view=hand');
  } catch (e) {
    if (gen !== hand.gen) return;
    // Rows already shown stay (`ok`) with a note; with none the page says the error.
    hand.status = quiet ? 'ok' : 'error';
    hand.failed = true;
    hand.error = e.message || 'failed';
    render();
    return;
  }
  // Superseded (a dismissal, a follow, another view): a newer ask follows from render.
  if (gen !== hand.gen || !state.data || scopeOf(state.data) !== scope || !handOn()) {
    if (gen === hand.gen) {
      hand.status = 'idle';
      syncHand();
    }
    return;
  }
  const threads = p.threads || [];
  const have = new Set(state.data.threads.flatMap((t) => [t.thread, ...(t.members || []).map((m) => m.thread)]));
  const added = threads.filter((t) => !have.has(t.thread));
  if (added.length) {
    state.data.threads.push(...added);
    keepReads(added);
    mergeProfiles(p.profiles);
    state.data.people = { ...(state.data.people || {}), ...(p.people || {}) };
    state.coPeople = coParticipants();
    inPass(() => { for (const t of added) state.scores.set(t.thread, smartScore(t)); });
  }
  // The entries already in the inbox answer with their own `hand` too, and with fresher facts
  // than an older entry's (not on the first page, which reloads replace) holds: take those.
  const refreshed = [];
  for (const t of threads) {
    const mine = state.data.threads.find((x) => x.thread === t.thread);
    if (mine) refreshed.push(mine);
    if (mine) refreshEntry(mine, t);
  }
  // A read made while the request was out (`readsSent`) is newer than the answer's unread: only
  // activity past it stays unread, as for the entries added above.
  keepReads(refreshed);
  // `help`: a colleague's 🛟, as the answer's own entry says it (the inbox's copy may be older).
  hand.keys = new Map(threads.map((t) => [t.thread, { ...t.hand, help: signals(t).help }]));
  hand.status = 'ok';
  hand.failed = false;
  hand.error = '';
  render();
}
/** "Because you follow A, B and C": what of what they follow matched. */
function handBecause(h) {
  const names = [...new Set((h.reasons || []).map((r) => (r.kind === 'thread' ? 'this thread' : r.name || r.target)))];
  if (!names.length) return '';
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  return `Because you follow ${esc(list)}`;
}
/** The class of a row that has the extras of Needs a hand (a third line). */
const handClass = (t, hit) => (!hit && handOn() && hand.keys.has(t.thread) ? ' handy' : '');
/** The extras of a row in Needs a hand: why it is here, who answered, and Not for me. */
function handLine(t) {
  const h = handOn() && hand.keys.get(t.thread);
  if (!h) return '';
  const because = handBecause(h);
  const bits = [];
  if (h.staff > 0) bits.push(`<span class="hs">${h.staff} Adobe ${h.staff === 1 ? 'reply' : 'replies'}</span>`);
  if (h.help) bits.push('<span class="hs" title="A colleague asked for help here">🛟 noted</span>');
  if (h.connect) {
    const on = t.source === 'teams' ? 'Teams' : 'Slack';
    bits.push(`<a class="hs hc" href="${esc(authStart(accountFor(t)))}" title="Your ${on} account is not connected, so you cannot reply as yourself">Connect ${on} to reply</a>`);
  }
  const no = state.as ? '' : `<button type="button" class="hno" data-handno="${esc(t.thread)}" title="Take this off your Needs a hand list">Not for me</button>`;
  return `<div class="hand"><span class="hb">${because}</span>${bits.join('')}${no}</div>`;
}
/**
 * Who a mutation's answer may change the list for: the viewer, whom they view as, and the scope.
 * Taken when it starts; the answer's local effect applies only where it still holds (the server's
 * write stays, and the next load shows it).
 */
const handWho = () => `${viewerId()}|${state.as || ''}|${state.data ? scopeOf(state.data) : ''}`;
/** Not for me: the row leaves at once, and an Undo brings it back; a refusal keeps it. */
async function dismissHand(key) {
  const info = hand.keys.get(key);
  if (state.as || !info || hand.busy.has(key)) return;
  const who = handWho();
  hand.busy.add(key);
  const res = await request('POST', '/api/hand/dismiss', { thread: key })
    .catch((e) => ({ ok: false, data: { error: e.message } }));
  hand.busy.delete(key);
  if (!res.ok) {
    toast(`Could not take it off the list: ${res.data?.error || res.status}`);
    return;
  }
  hand.gen += 1;
  if (hand.status === 'loading') hand.status = 'idle';
  if (who !== handWho()) {
    // Another viewer or scope is on screen: its list is not this row's to remove. Asked anew.
    handStale();
    render();
    return;
  }
  hand.keys.delete(key);
  render();
  toast('Taken off your Needs a hand list.', { label: 'Undo', run: () => undoHand(key, info, who) }, { ms: UNDO_MS });
}
/** `who`: the identity of the dismissal this undoes (`handWho`); the row returns only there. */
async function undoHand(key, info, who = handWho()) {
  // Not while a dismissal of the entry (or this undo) is out: the answer would bring back a row
  // that was taken off since.
  if (hand.busy.has(key)) return;
  hand.busy.add(key);
  const res = await request('DELETE', '/api/hand/dismiss', { thread: key })
    .catch((e) => ({ ok: false, data: { error: e.message } }));
  hand.busy.delete(key);
  if (!res.ok) {
    toast(`Could not bring it back: ${res.data?.error || res.status}`);
    return;
  }
  hand.gen += 1;
  if (hand.status === 'loading') hand.status = 'idle';
  if (who !== handWho()) {
    handStale();
    render();
    return;
  }
  hand.keys.set(key, info);
  render();
}
/** A failed load, said with its retry (the page's error state, and the note over rows). */
const handNote = () => `Could not load what needs a hand${hand.error ? ` (${esc(hand.error)})` : ''}. <button type="button" class="linkish" data-handretry>Try again</button>`;
/** What the list says when no row is shown in Needs a hand (a failure is not "nothing"). */
function handEmpty() {
  if (hand.status !== 'loading' && (hand.failed || hand.status === 'error')) {
    return `<div class="empty" role="alert">${handNote()}</div>`;
  }
  if (hand.status !== 'ok') return '<div class="empty" role="status">Looking for what needs a hand…</div>';
  const find = Follow.ready() ? ' <button type="button" class="linkish" data-handfind>Find something to follow</button>' : '';
  return `<div class="empty">Nothing in what you follow needs a hand right now.${find}</div><div class="getstarted handfind" hidden><div class="fs-mount"></div></div>`;
}

/**
 * The threads with something for you that Personal has not loaded (older than its pages, say),
 * asked for by entry, so that its filters add up to its number; those it does not have are not
 * yours to see there, and are not counted. Each is asked once a page.
 */
const askedWaiting = new Set();
let fillingWaiting = null;
function fillWaiting() {
  if (!personal() || state.as || fillingWaiting || !state.data || !globalThis.Header?.waitingEntries) return;
  const have = new Set(state.data.threads.flatMap((t) => [t.thread, ...(t.members || []).map((m) => m.thread)]));
  const missing = Header.waitingEntries().filter((k) => !have.has(k) && !askedWaiting.has(k)).slice(0, 50);
  if (!missing.length) return;
  for (const k of missing) askedWaiting.add(k);
  const scope = scopeOf(state.data);
  fillingWaiting = get(`/api/inbox?view=personal&${missing.map((k) => `g=${encodeURIComponent(k)}`).join('&')}`)
    .then((p) => {
      if (!state.data || scopeOf(state.data) !== scope) return;
      const keys = new Set(state.data.threads.map((t) => t.thread));
      const added = (p.threads || []).filter((t) => !keys.has(t.thread));
      const got = new Set(added.flatMap((t) => [t.thread, ...(t.members || []).map((m) => m.thread)]));
      if (added.length) {
        state.data.threads.push(...added);
        keepReads(added);
        mergeProfiles(p.profiles);
        state.data.people = { ...(state.data.people || {}), ...(p.people || {}) };
        inPass(() => { for (const t of added) state.scores.set(t.thread, smartScore(t)); });
      }
      Header.forget(missing.filter((k) => !got.has(k) && !have.has(k)));
      render();
    })
    .catch(() => {})
    .finally(() => { fillingWaiting = null; });
}

// ---------------------------------------------------------------- messages
// Discord lets only bots react through its API: reactions there are made in Discord.
const canReact = (m) => !state.data?.me?.readonly && !m.pending && !m.deletedAt && m.author?.kind !== 'system'
  && m.source !== 'discord' && m.source !== 'request';

/**
 * Whether the viewer may edit a message from here (the server says how, `m.editable`): as
 * themselves with a token that may (`me.edit`; Discord lets people edit only in Discord), or
 * as the opspile app, which posted it for them.
 */
const canEdit = (m) => !state.data?.me?.readonly && !m.pending && !m.deletedAt
  && (m.editable === 'app' || (m.editable === 'user' && Boolean(state.me?.edit?.[accountFor(m)])));

/** Whether the open thread's Resolve button takes a resolution back: yours, or only its agent's. */
const undoable = (r) => r?.state === 'resolved' && (r.mine || r.agent);

/**
 * The Resolve button: resolve, or take your ✅ (or the agent's resolution, in the inbox only) off
 * again.
 */
function resolveButton(thread, r) {
  if (state.data?.me?.readonly) return '';
  const agent = r?.state === 'resolved' && r.agent && !r.mine;
  // Without the first message there is nothing to put the ✅ on; the agent's needs none.
  if (!agent && (!thread.root_at || (thread.kind === 'alert' && !r) || thread.source === 'discord')) return '';
  const mine = undoable(r);
  const undo = agent ? 'Resolved by the agent, reopen' : 'Resolved, undo';
  const title = agent ? 'Reopen' : 'Undo resolve';
  return `<button class="resolve" id="resolve" aria-pressed="${Boolean(mine)}" aria-keyshortcuts="e" data-mine="${mine ? '1' : ''}" data-undo="${esc(undo)}" title="${mine ? title : 'Resolve'} (e)">${mine ? undo : 'Resolve'}</button>`;
}

/** Whether `m` goes on from `prev`: same author, same post and day, within five minutes. */
const continues = (prev, m) => Boolean(prev) && m.author?.kind !== 'system' && prev.author?.kind !== 'system'
  && prev.author?.name === m.author?.name && prev.author?.kind === m.author?.kind && prev.thread === m.thread
  && Date.parse(m.at) - Date.parse(prev.at) < 5 * 60 * 1000 && dayLabel(prev.at) === dayLabel(m.at);

// A run of one author's messages: the name above the first, the avatar beside the last
// (`followed`: the next message goes on from this one).
/** The profile key of message `m`'s author: their card, on their avatar, name and mentions. */
function authorCardKey(m) {
  const a = m.author || {};
  return profileKey(m.authorKey, {
    name: a.name, staff: a.staff, kind: a.kind, domain: a.org, avatar: m.avatar, platform: m.source,
  });
}
/** The badge of a customer's person: their mail domain's icon, its customer's card where it has one. */
function authorBadge(domain, key) {
  const org = orgOfDomain(domain, key);
  return org ? withOrg(favImg(domain, { cls: 'badge-ico' }), org) : favImg(domain, { cls: 'badge-ico', title: domain });
}
// ---------------------------------------------------------------- who reacted
// A reaction's chip names who left it, as Slack's and Teams' do: a tooltip on pointing at it or
// focusing it, the people oldest first, each said to be Adobe's, a customer's or a bot. Those
// without an account the inbox knows yet are counted, not named.
const reactorSide = (w) => (w.bot ? 'bot' : (w.staff ? 'adobe' : 'customer'));
const SIDE_LABEL = { adobe: 'Adobe', customer: 'Customer', bot: 'Bot' };
/** Who left reaction `r`, as words: "You, Priya Nair and 2 more". */
function reactorNames(r) {
  const who = r.who || (r.names || []).map((name) => ({ name }));
  const names = who.map((w) => (w.me ? 'You' : w.name));
  const more = Math.max(0, (r.count || 0) - names.length);
  if (more) names.push(`${more} ${names.length ? 'more' : (more === 1 ? 'person' : 'people')}`);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('');
}
/** The chip's accessible name: the emoji, who left it and what a click does (`how`). */
function reactionLabel(r, how) {
  return `${emoji(r.emoji)} ${r.count}: ${reactorNames(r)}${how ? `. ${how}` : ''}`;
}
/** The tooltip of reaction `r` (of a message of `source`), as HTML: who left it, and `how`. */
function reactionTip(r, source, how) {
  const who = r.who || (r.names || []).map((name) => ({ name }));
  const bare = emojiBare(r.emoji);
  const said = /^\p{Extended_Pictographic}/u.test(bare) ? '' : ` <span class="nm">:${esc(bare)}:</span>`;
  const rows = who.map((w) => {
    const side = reactorSide(w);
    return `<li><span class="who">${esc(w.me ? 'You' : w.name)}</span><span class="side ${side}">${SIDE_LABEL[side]}</span></li>`;
  }).join('');
  const more = Math.max(0, (r.count || 0) - who.length);
  const rest = more ? `<p class="more">${who.length ? `and ${more} more` : `${more} ${more === 1 ? 'person' : 'people'}`}</p>` : '';
  return `<div class="em">${emojiChip(r.emoji, source)}${said}</div>${rows ? `<ul>${rows}</ul>` : ''}${rest}${how ? `<p class="how">${esc(how)}</p>` : ''}`;
}

const rxTip = { el: null, target: null, timer: null };
function rxTipEl() {
  if (rxTip.el) return rxTip.el;
  const el = document.createElement('div');
  el.id = 'rxtip';
  el.className = 'rxtip s2-float';
  el.setAttribute('role', 'tooltip');
  el.hidden = true;
  document.body.append(el);
  rxTip.el = el;
  return el;
}
/** Shows who left the reaction of `chip`, above it, or below where there is no room. */
function showReactionTip(chip) {
  clearTimeout(rxTip.timer);
  if (!chip.isConnected || !chip.dataset.tip) return;
  const el = rxTipEl();
  setHtml(el, chip.dataset.tip);
  rxTip.target = chip;
  const r = chip.getBoundingClientRect();
  measureFloat(el, ({ w, h }) => {
    let top = r.top - h - 6;
    const up = top >= 8;
    if (!up) top = Math.min(r.bottom + 6, window.innerHeight - h - 8);
    el.classList.toggle('s2-up', up);
    el.style.top = `${top}px`;
    el.style.left = `${Math.max(8, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 8))}px`;
  });
}
function hideReactionTip() {
  clearTimeout(rxTip.timer);
  if (rxTip.el) rxTip.el.hidden = true;
  rxTip.target = null;
}
/** After a re-render: the tooltip of a chip that is gone goes too. */
function reactionTipGone() { if (rxTip.target && !rxTip.target.isConnected) hideReactionTip(); }
const RX_CHIP = '.rx button[data-tip]';
function wireReactionTips() {
  const hovering = (e) => e.pointerType === 'mouse' || e.pointerType === 'pen';
  document.addEventListener('pointerover', (e) => {
    if (!hovering(e)) return;
    const chip = e.target.closest?.(RX_CHIP);
    if (!chip || chip === rxTip.target) return;
    clearTimeout(rxTip.timer);
    // Quick from one chip to the next, a short rest before the first.
    rxTip.timer = setTimeout(() => showReactionTip(chip), rxTip.target ? 0 : 250);
  });
  document.addEventListener('pointerout', (e) => {
    if (!hovering(e)) return;
    const chip = e.target.closest?.(RX_CHIP);
    if (!chip || (e.relatedTarget && chip.contains(e.relatedTarget))) return;
    clearTimeout(rxTip.timer);
    if (rxTip.target === chip) hideReactionTip();
  });
  document.addEventListener('focusin', (e) => {
    const chip = e.target.closest?.(RX_CHIP);
    if (chip && chip.matches(':focus-visible')) showReactionTip(chip);
  });
  document.addEventListener('focusout', (e) => { if (rxTip.target && e.target === rxTip.target) hideReactionTip(); });
  // A tap on a chip that does nothing on a click (your own message's) shows who left it.
  document.addEventListener('click', (e) => {
    const chip = e.target.closest?.(RX_CHIP);
    if (chip?.getAttribute('aria-disabled') === 'true') {
      if (rxTip.target !== chip) showReactionTip(chip);
    } else if (rxTip.target) hideReactionTip();
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && rxTip.target) hideReactionTip(); });
  document.addEventListener('scroll', hideReactionTip, true);
  window.addEventListener('resize', hideReactionTip);
}

// A message's ⋮ (its menu): three dots, drawn, so every system shows the same.
const KEBAB = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><circle cx="8" cy="3" r="1.5"/><circle cx="8" cy="8" r="1.5"/><circle cx="8" cy="13" r="1.5"/></svg>';
function message(m, prev, fresh, followed = false, dated = false) {
  const a = m.author || {};
  const id = `${m.thread}|${m.id}`;
  const enter = fresh ? 'enter' : '';
  if (a.kind === 'system') return `<div class="sys ${enter}" data-id="${esc(id)}">${md(m.body, m.thread)} ${timeTag(m.at)}</div>`;
  const adobe = Boolean(a.staff);
  // Yours (blue), or a colleague's (grey, like the customer's), as in iMessage. A reply being
  // sent as the bot looks like the bot's.
  const own = Boolean(m.mine || (m.pending && !m.app));
  const cont = continues(prev, m);
  const key = authorCardKey(m);
  const who = `<b data-p="${esc(key)}" role="button" tabindex="0">${esc(a.name || 'unknown')}</b>${a.kind === 'bot' && !m.unnamed ? ' bot' : ''} ${timeTag(m.at, dated)}`;
  const face = `<span class="face">${avatar(a.name || '?', m.avatar, '', { key })}${!adobe && a.org ? authorBadge(a.org, m.thread) : ''}</span>`;
  // Reactions, on the bubble's bottom edge: who reacted shows on pointing at one or focusing it
  // (wireReactionTips); a click adds yours, or takes it off again. On your own message a click
  // only takes yours off: a +1 on what others agreed with would be you agreeing with yourself,
  // by a slip. The quick reactions still add one, on purpose.
  const can = canReact(m);
  const rx = (m.reactions || []).map((r) => {
    const toggles = can && (r.mine || !m.mine);
    let how = '';
    if (toggles) how = r.mine ? 'Click to remove yours' : 'Click to add yours';
    // The count once more than one has left it: a single one is just the emoji.
    const chip = `${emojiChip(r.emoji, m.source)}${r.count > 1 ? ` ${r.count}` : ''}`;
    const attrs = `class="${r.mine ? 'mine' : ''}" data-emoji="${esc(r.emoji)}" data-mine="${r.mine ? '1' : ''}" data-tip="${esc(reactionTip(r, m.source, how))}" aria-label="${esc(reactionLabel(r, how))}"`;
    return toggles ? `<button ${attrs} aria-pressed="${Boolean(r.mine)}">${chip}</button>`
      : `<button ${attrs} aria-disabled="true">${chip}</button>`;
  }).join('');
  const editing = state.editing?.id === id;
  // Your own messages: ✎ edits them in place, as they were sent (as you, or as the app).
  const pen = canEdit(m) && !editing
    ? `<button class="edit" data-edit="1" title="${m.editable === 'app' ? 'Edit, as the bot' : 'Edit your message'}" aria-label="Edit">✎</button>` : '';
  const picks = can ? `${QUICK.map((n) => {
    const mine = (m.reactions || []).some((r) => r.mine && emoji(r.emoji) === emoji(n));
    return `<button data-pick="${n}" aria-pressed="${mine}" title="${esc(`${emoji(n)} ${SIGNAL_HINT[n] || `:${n}:`}${mine ? '. Click to remove yours' : ''}`)}">${emoji(n)}</button>`;
  }).join('')}<button class="more" data-picker="1" aria-haspopup="true" aria-expanded="false" title="More reactions">☺</button>` : '';
  // ⋮, last: the message's menu (its links, openMessageMenu), on every message that has come in,
  // also where one may not react.
  const acts = m.pending || m.source === 'request' ? '' : `<button class="acts" data-acts="1" aria-haspopup="menu" aria-expanded="false" title="More actions (m)" aria-label="More actions">${KEBAB}</button>`;
  // The quick reactions are the bubble's: pointing at the bubble shows them, beside the header
  // (or above it, where the line has no room), never over the name or the time, which have
  // their own (the profile card, the whole date).
  const quick = !editing && (can || pen || acts) ? `<div class="quick-at"><div class="quick" role="toolbar" aria-label="${can ? 'React, as you' : 'Message actions'}">${pen}${picks}${acts}</div></div>` : '';
  // The editor's text is set when it is shown (wireEditor), so typing does not change the HTML.
  const bubble = editing
    ? `<div class="bubble editing"><ul class="mentions s2-float s2-up" id="edit-mention-list" role="listbox" hidden></ul><textarea class="editbox" rows="1" role="combobox" aria-autocomplete="list" aria-controls="edit-mention-list" aria-expanded="false" aria-label="Edit the message"></textarea>
      <div class="edithint">${m.editable === 'app' ? 'As the bot ' : ''}<button data-edit-save="1">Save</button> <button data-edit-cancel="1">Cancel</button></div></div>`
    : `<div class="bubble">${m.deletedAt ? 'This message was deleted.' : md(m.body, m.thread)}${m.pending && m.files?.length ? pendingFiles(m.files) : ''}</div>`;
  const notes = [m.saving ? 'saving…' : '', m.editedAt && !m.pending ? '(edited)' : '',
    m.translatedFrom ? `<span class="trnote" title="Machine-translated from ${esc(languageName(m.translatedFrom))}">translated</span>` : ''].filter(Boolean).join(' ');
  return `<div class="msg ${adobe ? 'adobe' : ''} ${own ? 'mine' : ''} ${cont ? 'cont' : ''} ${followed ? 'followed' : ''} ${m.deletedAt ? 'deleted' : ''} ${m.pending ? 'pending' : ''} ${editing ? 'editing' : ''} ${enter}" data-id="${esc(id)}">
    ${face}
    <div class="col"><div class="head"><div class="who">${who}</div>${quick}</div>
      ${bubble}
      ${rx ? `<div class="rx">${rx}</div>` : ''}
      ${notes ? `<div class="meta"${m.editedAt ? ` title="Edited ${esc(new Date(m.editedAt).toLocaleString())}"` : ''}>${notes}</div>` : ''}${m.pending ? sendState(m) : undoLine(m.thread, !m.deletedAt && m.id)}${withheldLine(m)}
    </div></div>`;
}

/**
 * Under a message the thread's agent was not shown, as a possible prompt injection (`withheld`,
 * src/agent/withheld.js): that it was not, and Release for who may work the thread; or who
 * released it. Clef's p is in the tooltip only.
 */
function withheldLine(m) {
  const w = m.withheld;
  if (!w || m.pending) return '';
  const tip = `title="Possible prompt injection, p=${Number(w.p).toFixed(2)}"`;
  if (w.released) {
    const by = w.released.by ? ` by ${esc(w.released.by)}` : '';
    return `<div class="withheld released" role="note"><span ${tip}>Released${by}, ${timeTag(w.released.at)}.</span></div>`;
  }
  const can = canSide(state.open) && canWork(state.open) && !releasing.has(`${m.thread}|${m.id}`);
  return `<div class="withheld" role="note"><span ${tip}>Prompt injection, withheld.</span>${can ? ' <button data-release="1">Release?</button>' : ''}</div>`;
}

// ---------------------------------------------------------------- translation
// A thread Clef reads in another language than this browser's (`model.language`, as sure as
// TRANSLATE_MIN) shows translated into the browser's (GET /api/translate, src/translate.js), unless
// you turned translation off, or off for that language (your settings: `translate`, `noTranslate`;
// the user menu lists them). A bar above the messages says so, shows them as written again (for
// this thread, while the page is open), or stops translating that language. A translation is of
// a message's version (`for`): an edit shows as written until it is translated too.
const TRANSLATE_MIN = 0.8;
// How often a thread asks for the rest when one answer left some (`more`), and after a failure.
const TRANSLATE_ROUNDS = 10;
const TRANSLATE_RETRY_MS = 60 * 1000;
const LANGUAGE_NAMES = new Intl.DisplayNames(['en'], { type: 'language' });
const translations = new Map();

/** This browser's language, its primary subtag: what threads are translated into. */
const readerLanguage = () => String(navigator.language || 'en').toLowerCase().split(/[-_]/)[0];

/** A language's name, as the inbox says it ("Japanese"); `other` is "another language". */
function languageName(code) {
  if (code === 'other') return 'another language';
  try { return LANGUAGE_NAMES.of(code) || code; } catch { return code; }
}

/** The language thread data `data` is to be translated from, or null: where you read it as written. */
function translateFrom(data) {
  const m = data?.model;
  const lang = m?.language && Number(m.language_p) >= TRANSLATE_MIN ? m.language : null;
  const s = state.settings;
  if (!lang || !s || s.translate === false || lang === readerLanguage()) return null;
  return (s.noTranslate || []).includes(lang) ? null : lang;
}

/**
 * Thread `key`'s translation, as far as it is here (`{ from, to, items, loading, failedAt,
 * original }`), or null where it is not translated; asks for what it lacks of `messages`.
 */
function translationOf(key, data) {
  const from = translateFrom(data);
  if (!from) return null;
  const to = readerLanguage();
  let tr = translations.get(key);
  if (!tr || tr.to !== to) {
    tr = { from, to, items: new Map(), loading: false, failedAt: 0, original: false };
    translations.set(key, tr);
  }
  tr.from = from;
  const wanted = (data.messages || []).some((m) => !m.deletedAt && m.author?.kind !== 'system'
    && tr.items.get(`${m.thread}|${m.id}`)?.for !== (m.editedAt || m.at));
  if (wanted && !tr.loading && !tr.original && Date.now() - tr.failedAt > TRANSLATE_RETRY_MS) loadTranslation(key, tr);
  return tr;
}

async function loadTranslation(key, tr) {
  tr.loading = true;
  try {
    for (let i = 0; i < TRANSLATE_ROUNDS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await get(`/api/translate?thread=${encodeURIComponent(key)}&to=${encodeURIComponent(tr.to)}`);
      for (const [id, item] of Object.entries(r.messages || {})) tr.items.set(id, item);
      if (r.failed) tr.failedAt = Date.now();
      repaint(key);
      if (!r.more || r.failed) break;
    }
  } catch {
    tr.failedAt = Date.now();
  } finally {
    tr.loading = false;
  }
  repaint(key);
}

/** Message `m` as it shows: translated, where thread translation `tr` has it for its version. */
function translated(m, tr) {
  if (!tr || tr.original || m.pending || m.deletedAt) return m;
  const item = tr.items.get(`${m.thread}|${m.id}`);
  if (!item || typeof item.text !== 'string' || item.for !== (m.editedAt || m.at)) return m;
  return { ...m, body: item.text, translatedFrom: tr.from };
}

/** The bar above the messages of a translated thread, or ''. */
function translationBar(tr, shown) {
  if (!tr) return '';
  const from = languageName(tr.from);
  const to = languageName(tr.to);
  const never = `<button class="linkish" data-tr="never">Don't translate ${esc(from)}</button>`;
  if (tr.original) {
    return `<div class="sys translated">Shown as written, in ${esc(from)}. <button class="linkish" data-tr="translate">Translate into ${esc(to)}</button></div>`;
  }
  const count = shown.filter((m) => m.translatedFrom).length;
  if (!count) {
    if (tr.loading) return `<div class="sys translated" aria-live="polite">Translating from ${esc(from)} into ${esc(to)}…</div>`;
    if (tr.failedAt) return `<div class="sys translated">Could not translate this thread from ${esc(from)}. <button class="linkish" data-tr="retry">Try again</button></div>`;
    return '';
  }
  return `<div class="sys translated" title="Machine translation">Translated from ${esc(from)} into ${esc(to)}${tr.loading ? '…' : ''}. <button class="linkish" data-tr="original">Show as written</button> ${never}</div>`;
}

/** A click on the bar's buttons. */
function translationAct(key, act) {
  const tr = translations.get(key);
  if (!tr) return;
  if (act === 'original' || act === 'translate') { tr.original = act === 'original'; repaint(key); return; }
  if (act === 'retry') { tr.failedAt = 0; repaint(key); return; }
  if (act === 'never') {
    const from = tr.from;
    saveSettings({ noTranslate: [...new Set([...(state.settings.noTranslate || []), from])] })
      .then((ok) => { if (ok) toast(`Threads in ${languageName(from)} show as written.`); });
  }
}

// A thread's draft shows a translation under it (`draftLine`), whatever Clef reads the thread in:
// an agent writes the draft in the customer's language, and a thread they started in one and went
// on in another (or a colleague's) is labelled neither as sure as TRANSLATE_MIN (GET
// /api/draft/translation, src/translate.js `translateDraft`). The draft is sent as written; the
// translation is only to read it. Asked once per version of the draft (`for`), it shows only for
// that version, and nothing shows while it is asked, where the draft is in your language, in one
// you read as written, or with translation off.
const draftTranslations = new Map();

/** Draft `d` of thread `key` translated (`{ from, text }`), or null; asks for what it lacks. */
function draftTranslationOf(key, d) {
  const s = state.settings;
  if (!d || !s || s.translate === false) return null;
  const to = readerLanguage();
  let tr = draftTranslations.get(key);
  if (!tr || tr.to !== to || tr.for !== d.updated_at) {
    tr = { to, for: d.updated_at, item: null, loading: false, failedAt: 0 };
    draftTranslations.set(key, tr);
  }
  if (!tr.item && !tr.loading && Date.now() - tr.failedAt > TRANSLATE_RETRY_MS) loadDraftTranslation(key, tr);
  const it = tr.item;
  if (typeof it?.text !== 'string' || !it.from || it.from === to || (s.noTranslate || []).includes(it.from)) return null;
  return it;
}

async function loadDraftTranslation(key, tr) {
  tr.loading = true;
  try {
    const r = await get(`/api/draft/translation?thread=${encodeURIComponent(key)}&to=${encodeURIComponent(tr.to)}`);
    // Of another version (the draft changed, or went), it is not this one's: asked again later.
    if (r.draft?.for === tr.for) tr.item = r.draft; else tr.failedAt = Date.now();
  } catch {
    tr.failedAt = Date.now();
  } finally {
    tr.loading = false;
  }
  if (draftTranslations.get(key) === tr && tr.item?.text) renderDraftBar(key);
}

/** The user menu's translation section: the switch, and the languages you read as written. */
function renderTranslate() {
  const box = $('translateBox');
  box.hidden = Boolean(state.as) || !state.settings;
  if (box.hidden) return;
  const s = state.settings;
  $('translateOn').setAttribute('aria-checked', String(s.translate !== false));
  $('translateLabel').textContent = `Translate threads into ${languageName(readerLanguage())}`;
  $('translateList').innerHTML = (s.noTranslate || []).map((l) => `<div class="bell"><span>${esc(`As written: ${languageName(l)}`)}</span><button type="button" data-retranslate="${esc(l)}" title="Translate threads in ${esc(languageName(l))} again" aria-label="Translate threads in ${esc(languageName(l))} again">✕</button></div>`).join('');
  $('translateHint').textContent = s.translate === false ? 'Every thread shows as it was written.'
    : 'Threads in other languages are machine-translated, and a draft shows its translation under it.';
}
function wireTranslate() {
  $('translateOn').onclick = () => saveSettings({ translate: state.settings.translate === false });
  $('translateList').onclick = (e) => {
    const x = e.target.closest('[data-retranslate]');
    if (x) saveSettings({ noTranslate: (state.settings.noTranslate || []).filter((l) => l !== x.dataset.retranslate) });
  };
  renderTranslate();
}

// ---------------------------------------------------------------- the thread agent
// Its latest turn, under the last message (GET /api/agent): what it is doing while it works,
// its note for the team once done: its thinking. A finished one comes with the thread
// (`agent_turn`, keptAgentTurn), so it shows with the messages. Asked when a thread opens or changes, and
// every few seconds while it works, or while a new message waits for it to start. Not where
// you hide it (your settings: `traces`, and `channelTraces` by channel, which wins): there it is
// asked all the same, for the sidebar's tab, which wiggles as the agent does something
// (agentDid), and for the sidebar, which shows it working on an answer. Its
// avatar opens the sidebar, a conversation with it (below); its name opens the agent settings
// of the thread's team, at the thread's channel.
const AGENT_NAME = 'Thread Agent';
const AGENT_POLL_MS = 4000;
const AGENT_WAIT_MS = 2 * 60 * 1000;
const AGENT_FAILS = 5;

/** The open thread's row (its channel, its team), from the thread as it was fetched. */
const threadRow = (key) => state.cache.get(key)?.data?.thread || null;

/** Whether you see the agent's thinking in a channel: its own setting, else yours everywhere. */
function tracesShown(channel) {
  const own = state.settings?.channelTraces?.[channel];
  return typeof own === 'boolean' ? own : state.settings?.traces === true;
}

/** The thread agents of the thread's team, at its channel (its page in Teams, ui/agent.js). */
function agentHref(key) {
  const t = threadRow(key);
  const team = t?.team || (!personal() && state.team) || null;
  if (!team) return null;
  return Address.adminHref({
    tab: 'teams', sel: team, section: 'agents', hash: t?.channel_id ? { channel: t.channel_id } : null,
  });
}

// The agent at work: a highlight going round its bubble's border and down its trail (the halo,
// ui/spectrum-inbox.css).
const HALO = '<span class="halo" aria-hidden="true"><i></i></span>';

/**
 * Keeps the halo turning where it was when its bubble is rebuilt (the agent says what it is
 * doing next): the halo's way around it, down the trail and back counts from the page's start,
 * not from the bubble's.
 */
function keepHaloTurning(root) {
  root.querySelectorAll('.msg.agent .bubble').forEach((bubble) => {
    // With the subtree, the trail's circles (its ::before and ::after) too.
    bubble.getAnimations?.({ subtree: true }).forEach((a) => { a.startTime = 0; });
  });
}

function agentItem(key) {
  const { turn, latest } = state.agents.get(key) || {};
  if (!turn) return '';
  if (!tracesShown(threadRow(key)?.channel_id)) return '';
  // A note is about the thread as it was: someone posted since (or is sending), it is gone.
  if (turn.state !== 'working' && latest && latest > (turn.endedAt || turn.startedAt)) return '';
  const body = turn.state === 'working' ? `${HALO}${esc(turn.text)}…` : md(turn.text);
  const label = turn.state === 'working' ? 'The thread agent is working' : 'The thread agent\'s latest note';
  const href = agentHref(key);
  const team = threadRow(key)?.team;
  const teamName = state.teams?.find((t) => t.slug === team)?.name || team;
  const tip = `${AGENT_NAME}'s settings${teamName ? ` in ${teamName}` : ''}`;
  const face = sideFace(key);
  const name = href ? `<a href="${esc(href)}" title="${esc(tip)}" tabindex="-1"><b>${AGENT_NAME}</b></a>` : `<b>${AGENT_NAME}</b>`;
  return `<div class="msg adobe agent ${turn.state === 'done' ? '' : turn.state}" aria-label="${label}"${turn.state === 'working' ? ' aria-live="polite"' : ''}>
    ${face}
    <div class="col"><div class="who">${name}</div><div class="bubble">${body}</div></div></div>`;
}

/** Puts the agent's turn into the open feed (or takes it out), without rebuilding the rest. */
function placeAgent(key) {
  const feed = state.open === key && $('pane').querySelector(':scope > .scroller > .feed');
  if (!feed) return;
  const html = agentItem(key);
  const old = feed.querySelector(':scope > .msg.agent');
  if ((old ? old.__html : '') === html) return;
  const scroller = feed.parentElement;
  const near = nearBottom(scroller);
  if (!html) { old.remove(); return; }
  const node = toNode(html);
  node.__html = html;
  // Above what was said in the sidebar since the thread's latest message (openThread).
  const tail = feed.lastElementChild?.matches('.sidechat') ? feed.lastElementChild : null;
  if (old) old.replaceWith(node); else feed.insertBefore(node, tail);
  keepHaloTurning(node);
  if (near) scroller.scrollTop = scroller.scrollHeight;
}

/**
 * The agent's latest finished turn, as the thread came with it (`agent_turn`, kept in D1 when a
 * turn ends): shown with the messages, not a moment after them. What the agent itself said
 * (loadAgent) wins when it is about a later turn, or about this one while it still worked.
 */
function keptAgentTurn(key, turn) {
  if (!turn) return;
  const known = state.agents.get(key);
  const was = known?.turn;
  if (was && (was.startedAt > turn.startedAt || (was.startedAt === turn.startedAt && was.state !== 'working'))) return;
  if (known) known.turn = turn;
  else state.agents.set(key, { turn, latest: null, timer: null });
}

/** Asks the thread's agent how its latest turn went; keeps asking while it works. */
async function loadAgent(key, { latest = null } = {}) {
  const known = state.agents.get(key);
  clearTimeout(known?.timer);
  // Not while the tab is in the background: asked again once it is shown (visibilitychange).
  const askAgain = (entry) => {
    entry.timer = setTimeout(() => {
      if (state.open !== key) return;
      if (hidden()) entry.due = true;
      else loadAgent(key);
    }, AGENT_POLL_MS);
  };
  let res;
  try {
    res = await get(`/api/agent?thread=${encodeURIComponent(key)}`);
  } catch {
    // A blip: the turn on screen may be over by now, so it is not left at that. After a few, the
    // spinner goes, since it no longer says anything.
    const entry = known || { turn: null, latest };
    entry.failed = (entry.failed || 0) + 1;
    state.agents.set(key, entry);
    // Working, or a message it may not have picked up yet: as when the request answers.
    const last = latest || entry.latest;
    if (entry.turn?.state !== 'working' && !(last && Date.now() - Date.parse(last) < AGENT_WAIT_MS)) return;
    if (entry.failed < AGENT_FAILS) askAgain(entry);
    else if (entry.turn?.state === 'working') { entry.turn = null; placeAgent(key); }
    return;
  }
  const said = res.enabled ? res.turn || null : null;
  // A turn on a sidebar message is the sidebar's (sideGroup): the note under the thread stays
  // the one before it.
  const turn = said?.sidebar ? known?.turn || null : said;
  const sidebar = said?.sidebar ? said : known?.side || null;
  const last = [latest, known?.latest].filter(Boolean).sort().pop() || null;
  const entry = {
    turn, side: sidebar, asked: known?.asked || null, latest: last, timer: null,
  };
  state.agents.set(key, entry);
  placeAgent(key);
  agentDid(key, res.enabled ? said : null);
  if (JSON.stringify(sidebar) !== JSON.stringify(known?.side || null)) showSide(key);
  // Working, or a message newer than its turn that it has not picked up yet (it waits a few
  // seconds for more), or a sidebar message it has not answered yet: ask again, while the
  // thread stays open.
  const fresh = (at) => at && Date.now() - Date.parse(at) < AGENT_WAIT_MS;
  const waiting = res.enabled && last && (!turn || turn.startedAt < last) && fresh(last);
  const answered = sidebar && sidebar.state !== 'working' && sidebar.sidebar === entry.asked?.id;
  const asked = res.enabled && entry.asked && !answered && fresh(entry.asked.at);
  if (said?.state === 'working' || waiting || asked) askAgain(entry);
}

// ---------------------------------------------------------------- the thread's header
// Line 1: the customer's icon with the platform's on it, which opens the thread on the platform
// (a group of folded posts: a list of them, each to open), the title, and the channel where
// the line has room for it. Line 2: two dropdowns, each named by what matters most for the
// thread: its tech stack and the links found in it, then whom the thread's agent suggests.
const HEAD_POSTS = 12; // the posts a group's list shows: its first and the latest
// Hosts that documentation and code live on: a link there is a reference, not the customer's
// page (a site's own host, `main--site--org.aem.live`, has `--` in it).
const REFERENCE_HOST = /(?:^|\.)(?:aem\.live|github\.com|adobe\.com)$/;
// The fields of facts that are ids, named as the API names them (`vocab.facts`).
const ID_FIELDS = ['ticket', 'cve', 'case'];
const LINK_GROUPS = {
  mentioned: 'Mentioned in the thread', site: 'Site', reference: 'References', id: 'Tickets and ids',
};

const urlHost = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };
/** A URL as the header shows it: without the scheme and a trailing slash. */
const shortUrl = (u) => String(u).replace(/^https?:\/\//i, '').replace(/\/$/, '');
const decoded = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
/**
 * A link as its line in the list shows it, in two parts: `lead`, the host and the path up to its
 * last segment, which is cut off first where the line has no room, and `tail`, that segment
 * (with the query and fragment), which names the page and so is kept. Decoded (`%20` a space).
 */
function urlParts(href) {
  let u;
  try { u = new URL(href); } catch { return { lead: shortUrl(href), tail: '' }; }
  const path = decoded(u.pathname).trim().replace(/\/$/, '');
  const cut = path.lastIndexOf('/');
  const rest = decoded(`${u.search}${u.hash}`);
  if (cut < 0) return { lead: u.hostname, tail: rest ? `/${rest}` : '' };
  return { lead: u.hostname + path.slice(0, cut), tail: path.slice(cut) + rest };
}
/**
 * What makes two links one: the scheme, the host's case, encoding and a trailing slash (or a
 * space, or the full stop of a sentence) do not. A link Clairic cut off (`…` at its end) is the
 * start of one, `{ key, cut }`.
 */
function linkKey(href) {
  let s = decoded(String(href).trim()).replace(/^https?:\/\//i, '');
  const cut = /(?:…|\.\.\.)$/.test(s);
  if (cut) s = s.replace(/(?:…|\.\.\.)$/, '');
  s = s.replace(/[\s.,;:!?]+$/, '').replace(/\/+$/, '');
  const slash = s.search(/[/?#]/);
  const key = slash < 0 ? s.toLowerCase() : s.slice(0, slash).toLowerCase() + s.slice(slash);
  return { key, cut };
}
/** A fact's value as a URL: Clairic may leave out the scheme (`site.com/page`); else null. */
function asUrl(v) {
  const s = String(v || '').trim();
  if (/^https?:\/\/\S+$/i.test(s)) return s;
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#]\S*)?$/i.test(s) ? `https://${s}` : null;
}

/**
 * The links of a thread's facts, the most relevant first: the pages mentioned in it (the one
 * Clairic says is affected first), then each Edge Delivery site's production URL, then links to
 * documentation and code, then tickets, CVEs and support cases, each named by `names` (the
 * labels of the fields, `vocab.facts`; else the field). `{ group, href, host, text, note }`,
 * each once: a link that only differs in how it is written, or that Clairic cut off where the
 * whole of it is there too, is left out.
 */
function headLinks(facts = [], names = {}) {
  const out = [];
  const seen = new Set();
  const add = (group, href, text, note = '') => {
    const k = href ? linkKey(href).key : text.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push({
      group, href, host: href ? urlHost(href) : '', text, note,
    });
  };
  const found = [...facts.filter((f) => f.field === 'affected_url'), ...facts.filter((f) => f.field === 'url')]
    .map((f) => ({ href: asUrl(f.value), affected: f.field === 'affected_url' }))
    .filter((u) => u.href);
  const whole = found.map((u) => linkKey(u.href)).filter((k) => !k.cut).map((k) => k.key);
  const urls = found.filter((u) => {
    const { key, cut } = linkKey(u.href);
    return !cut || !whole.some((w) => w.startsWith(key));
  });
  const reference = (u) => {
    const host = urlHost(u);
    return !host.includes('--') && REFERENCE_HOST.test(host);
  };
  for (const u of urls) if (!reference(u.href)) add('mentioned', u.href, shortUrl(u.href), u.affected ? 'Affected page' : '');
  for (const f of facts.filter((x) => x.field === 'site')) {
    const [org, site] = String(f.value).split('/');
    if (org && site) add('site', `https://main--${site}--${org}.aem.live/`, `main--${site}--${org}.aem.live`, 'Production');
  }
  for (const u of urls) if (reference(u.href)) add('reference', u.href, shortUrl(u.href));
  for (const field of ID_FIELDS) {
    for (const f of facts.filter((x) => x.field === field)) {
      add('id', field === 'cve' ? `https://www.cve.org/CVERecord?id=${encodeURIComponent(f.value)}` : null, f.value, names[field] || field);
    }
  }
  return out;
}

/**
 * The thread's tech stack, from what the thread view says: what the thread shows (`thread_tech`),
 * likeliest first, then the rest of the channel's (`tech`), then Clef's topics of the thread.
 * The label is what the thread shows, else its first topic, else the channel's likeliest: the
 * channel's are the customer's, and a thread that shows none of them is not about them.
 */
function headTech(data) {
  const name = (kind, id) => data.vocab?.[kind]?.[id] || id;
  const here = (data.thread_tech || []).map((t) => ({ id: t.tech, name: name('tech', t.tech), p: t.p }));
  // The channel's technologies, from before a customer's stack was its drawing's: none now.
  const also = [];
  const topics = (data.topics || []).map((id) => ({ id, name: name('topics', id) }));
  const first = here[0] || topics[0] || also[0];
  return {
    here, also, topics, label: first ? first.name : '', count: here.length + also.length + topics.length,
  };
}

/** The posts a group's list shows: the first and the latest, and how many are left out. */
function headPosts(members) {
  if (members.length <= HEAD_POSTS) return { posts: members, skipped: 0 };
  return { posts: [members[0], ...members.slice(-(HEAD_POSTS - 1))], skipped: members.length - HEAD_POSTS };
}

const pct = (p) => `${Math.round(p * 100)}%`;
/** A dropdown of the header: its button (or `main`, a link with the button beside it) and list. */
function headMenu(name, { button, main = '', label, list }) {
  const toggle = main
    ? `${main}<button class="more" data-hm-toggle="${name}" aria-haspopup="true" aria-expanded="false" aria-label="${esc(label)}" title="${esc(label)}"><span class="s2-chevron" aria-hidden="true"></span></button>`
    : `<button class="hmb" data-hm-toggle="${name}" aria-haspopup="true" aria-expanded="false" title="${esc(label)}">${button}<span class="chev s2-chevron" aria-hidden="true"></span></button>`;
  return `<div class="hm${main ? ' split' : ''}" data-hm="${name}">${toggle}<div class="hmpop s2-float" role="group" aria-label="${esc(label)}" hidden>${list}</div></div>`;
}

const hmSection = (title, rows) => (rows.length ? `<div class="hms"><div class="hmh">${esc(title)}</div>${rows.join('')}</div>` : '');

/**
 * Sets your mark `kind` on customer `org` (POST /api/standing, src/standing.js, or with `at` its
 * undo, an unstar's with `starred` too): `star` puts it among your regulars, whatever your messages
 * say; `unstar` takes a regular out of them, its star and its messages so far no longer counted
 * toward them; `mute` is the customer's Mute (ui/follow.js, as on its page), your own: its threads
 * leave your personal view until you post in one of them, or follow it (`afterMute`).
 */
async function markCustomer(org, kind, at, starred) {
  if (state.as || !personal()) return;
  const name = customerName(org);
  if (kind === 'mute') {
    Follow.mute('org', org, name);
    return;
  }
  const undo = at !== undefined;
  const res = await request('POST', '/api/standing', {
    org, mark: kind, ...(undo ? { at } : {}), ...(undo && starred !== undefined ? { starred } : {}),
  })
    .catch((e) => ({ ok: false, data: { error: e.message } }));
  if (!res.ok) {
    toast(`Could not change ${name}: ${res.data?.error || res.status}`);
    return;
  }
  if (state.data) state.data.standing = res.data.standing;
  render();
  if (undo) return;
  const said = kind === 'star' ? `${name} is one of your regulars now.` : `${name} is no longer one of your regulars.`;
  toast(said, { label: 'Undo', run: () => markCustomer(org, kind, res.data.was, res.data.starred) });
}

/**
 * A customer muted, or no more (ui/follow.js): muted, its threads leave the list at once, and the
 * inbox loads again with the older pages it had (the view lists fewer channels, so what they hold
 * of the others is still so); unmuted, without them (they lack the customer's threads), the
 * filter column kept where it was scrolled.
 */
function afterMute(org, on) {
  if (!state.data || !personal()) return;
  if (on) {
    state.data.threads = state.data.threads.filter((t) => t.org !== org);
    state.sel.customer?.delete(org);
    if (!state.sel.customer?.size) delete state.sel.customer;
    toUrl();
    render();
  }
  loadInbox(null, { fresh: !on }).catch(() => {});
}

/**
 * What a change of what you or a team of yours follows does to the inbox on screen: the personal
 * view loads again after one of yours (`afterFollow`), a team's inbox after its own.
 */
function followChanged(change) {
  if (change.mute !== undefined) { afterMute(change.id, change.mute); return; }
  if (!change.team) afterFollow();
  else if (!personal() && state.team === change.team) reloadSoon();
}

/**
 * After a follow changed, the personal view loads again; but not from under the getting started
 * panel, where one follows a few at once: it offers to show their threads instead.
 */
function afterFollow() {
  if (!personal()) return;
  handStale();
  loadSuggested(true);
  const done = document.querySelector('#threads .getstarted .gs-done');
  if (done) done.hidden = false; else reloadSoon();
}

function techMenu(data) {
  const { here, also, topics, label, count } = headTech(data);
  if (!count) return '';
  // Each with its Follow (ui/follow.js), as everywhere a product or a topic is shown.
  // Each with its icon where its catalog has one (src/techicon.js).
  // Where one has an icon, the others keep its place, so their names line up.
  const blank = '<span class="fav" aria-hidden="true"></span>';
  const icons = [...here, ...also].some((t) => techIcon(t.id, data));
  const techLogo = (t) => (techIcon(t.id, data) ? favImg(techIcon(t.id, data), { cls: 'fav tkico', fallback: blank }) : '');
  const item = (t) => `<div class="hmi${icons ? ' tk' : ''}">${icons ? techLogo(t) || blank : ''}<span>${esc(t.name)}</span>${t.p != null ? `<small>${pct(t.p)}</small>` : ''}${Follow.button({ kind: 'tech', id: t.id, name: t.name })}</div>`;
  const topic = (t) => `<div class="hmi"><span>${esc(t.name)}</span>${Follow.button({ kind: 'area', id: t.id, name: t.name })}</div>`;
  const customer = orgName(data.thread) && !String(orgName(data.thread)).startsWith('_') ? orgName(data.thread) : 'the customer';
  const org = data.thread.org && !String(data.thread.org).startsWith('_') ? data.thread.org : null;
  // The customer's whole stack, drawn (showStack): its own button beside this one where it has a
  // drawing (stackButton); else here, which says there is none yet.
  const drawing = org && !headStack(data).length ? `<div class="hms"><button type="button" class="hmi stk-open" data-stack="${esc(org)}"><span>${esc(customer)}'s stack drawing</span></button></div>` : '';
  // Where its whole stack and what it asks about are: its overview in Customers.
  const profile = org ? `<div class="hms"><a class="hmi foot" href="${esc(orgHref(org))}"><span>${esc(customer)}'s profile</span><small>Customers</small></a></div>` : '';
  const list = hmSection('In this thread', here.map(item))
    + hmSection(here.length ? `Also used by ${customer}` : `Used by ${customer}`, also.map(item))
    + hmSection('Topics of the thread', topics.map(topic)) + drawing + profile;
  const more = count > 1 ? `<span class="n">+${count - 1}</span>` : '';
  // The pill's first technology with its icon, as in the list.
  const pill = here[0] && label === here[0].name ? techLogo(here[0]) : '';
  return headMenu('tech', { button: `${pill}<span class="lb">${esc(label)}</span>${more}`, label: 'Tech stack and topics', list });
}

/** The parts of the thread's customer's stack drawing: the thread view's, else the list's. */
function headStack(data) {
  const org = data.thread?.org;
  if (!org || String(org).startsWith('_')) return [];
  return data.stack?.length ? data.stack : orgStack(org);
}

/**
 * The header's button to the customer's stack drawing (showStack), where it has one: in a team's
 * inbox, whose list is not by customer, the thread is the way to it. Its tooltip names the key
 * parts, as the customer's heading in the personal view's list does (stackLine).
 */
function stackButton(data) {
  const parts = headStack(data);
  if (!parts.length) return '';
  const { org } = data.thread;
  const name = customerName(org);
  const keys = stackLine(org, parts);
  const title = `${name}'s tech stack${keys.length ? `: ${keys.join(', ')}` : ''}. Show the drawing`;
  return `<div class="hm stk"><button type="button" class="hmb" data-stack="${esc(org)}" aria-haspopup="dialog" aria-expanded="false" title="${esc(title)}"><span class="wf wf-layers" aria-hidden="true"></span><span class="lb">Stack drawing</span></button></div>`;
}

/** A link's favicon (Google's, as the customers' icons are), for the header's links. */
const linkIcon = (l) => favImg(l.host, { cls: 'fav', fallback: '<span class="fav"></span>' });

/**
 * The links dropdown: the pill names the first link's host (its whole address is the tooltip),
 * the list has a line for each, its favicon, then the address, cut in the middle where it is long.
 */
function linksMenu(facts, names) {
  const links = headLinks(facts, names);
  if (!links.length) return '';
  const text = (l) => {
    // An id is named as it is (a CVE's link is to its record).
    if (!l.href || l.group === 'id') return `<span class="url"><span class="path">${esc(l.text)}</span></span>`;
    const { lead, tail } = urlParts(l.href);
    return `<span class="url"><span class="path">${esc(lead)}</span>${tail ? `<span class="page">${esc(tail)}</span>` : ''}</span>`;
  };
  const note = (l) => (l.note ? `<small>${esc(l.note)}</small>` : '');
  const item = (l) => (l.href
    ? `<a class="hmi link" href="${esc(l.href)}" target="_blank" rel="noopener noreferrer" title="${esc(l.href)}">${linkIcon(l)}${text(l)}${note(l)}</a>`
    : `<div class="hmi link" title="${esc(l.text)}">${linkIcon(l)}${text(l)}${note(l)}</div>`);
  const list = Object.entries(LINK_GROUPS).map(([g, title]) => hmSection(title, links.filter((l) => l.group === g).map(item))).join('');
  const [top] = links;
  const more = links.length > 1 ? `<span class="n">+${links.length - 1}</span>` : '';
  const label = links.length > 1 ? `All ${links.length} links and ids in the thread` : 'About this link';
  const name = top.group === 'id' ? top.text : top.host || top.text;
  const main = top.href
    ? `<a class="top" href="${esc(top.href)}" target="_blank" rel="noopener noreferrer" title="${esc(top.href)}${top.note ? ` (${esc(top.note)})` : ''}">${linkIcon(top)}<span class="lb">${esc(name)}</span>${more}</a>`
    : '';
  return headMenu('links', {
    main, button: `<span class="lb">${esc(name)}</span>${more}`, label, list,
  });
}

const VIA_LABEL = {
  facts: 'its sites or links', channel: 'its channel\'s name', text: 'its text', clef: 'Clef', posters: 'who posted',
};
/**
 * The header's dropdown of the thread's links (src/threadlinks.js): the customers a partner's
 * thread is about, the partners in a customer's, and the threads possibly about the same issue in
 * their channels, each with how sure the inbox is and a button that says it is wrong. A thread the
 * viewer may not see is named by its customer, team and channel only.
 */
function linkedMenu(data, key) {
  const linked = data.linked || {};
  const related = data.related || [];
  const tag = linkedLabel(linked);
  if (!tag && !related.length) return '';
  const orgRow = (o, role) => {
    const via = (o.via || []).map((v) => VIA_LABEL[v] || v).join(', ');
    const how = [via, role === 'about' && o.p != null ? pct(o.p) : ''].filter(Boolean).join(', ');
    const no = role === 'about' ? `Not about ${o.name || o.slug}` : `Not ${o.name || o.slug}'s`;
    return `<div class="hmi lkorg">${favImg(o.icon, { cls: 'fav', fallback: '<span class="fav"></span>' })}<span>${esc(o.name || o.slug)}</span>${how ? `<small>${esc(how)}</small>` : ''}`
      + `<button type="button" class="lkx" data-unlink="${role}" data-org="${esc(o.slug)}" data-key="${esc(key)}" title="${esc(no)}" aria-label="${esc(no)}"><span class="s2-cross" aria-hidden="true"></span></button></div>`;
  };
  const relRow = (r) => {
    const where = [r.org_name || r.org, r.channel_name ? `#${r.channel_name}` : platform(r)].filter(Boolean).join(' · ');
    // The specific facts both name (src/factweights.js): their values where the viewer sees it.
    const n = (r.shared || []).length;
    const facts = (r.via || []).includes('facts') && n
      ? (n === 1 ? `both name ${r.shared[0].value || 'a specific fact'}` : `${n} specific facts in common`) : '';
    const sure = [(r.via || []).includes('owner') && 'same repository owner', facts,
      r.p != null ? `Clef ${pct(r.p)}` : `${pct(r.score)} alike`].filter(Boolean).join(', ');
    const when = r.last_at ? ago(r.last_at) : '';
    const meta = `<small>${esc([where, when, sure].filter(Boolean).join(' · '))}</small>`;
    const no = 'Not the same issue';
    const x = `<button type="button" class="lkx" data-unlink="related" data-other="${esc(r.thread)}" data-key="${esc(key)}" title="${no}" aria-label="${no}"><span class="s2-cross" aria-hidden="true"></span></button>`;
    const body = r.can_see
      ? `<a class="lkt" href="${esc(pileHref(r.thread, r.org))}" data-thread="${esc(r.thread)}"><span>${emojify(channelNames(r.title) || '(no text)')}</span>${meta}</a>`
      : `<span class="lkt"><span>A thread in ${esc(r.team)}'s inbox</span>${meta}</span>`;
    return `<div class="hmi lkrel">${favImg(r.org_icon, { cls: 'fav', fallback: '<span class="fav"></span>' })}${body}${x}</div>`;
  };
  const list = hmSection('About', (linked.about || []).map((o) => orgRow(o, 'about')))
    + hmSection('With', (linked.with || []).map((o) => orgRow(o, o.role === 'customer' ? 'customer' : 'partner')))
    + hmSection('Possibly the same issue', related.map(relRow));
  const n = tag && related.length ? `<span class="n">· ${related.length} related</span>` : '';
  const label = tag ? tag.label : `${related.length} possibly related`;
  return headMenu('linked', {
    button: `<span class="wf wf-community" aria-hidden="true"></span><span class="lb">${esc(label)}</span>${n}`,
    label: tag ? `${tag.title}${related.length ? `, and ${related.length} possibly about the same issue` : ''}` : `${related.length} possibly about the same issue`,
    list,
  });
}

const HUNCH_STATUS = {
  open: 'Possible', confirmed: 'Confirmed', dismissed: 'Not one problem', resolved: 'Resolved',
};
/**
 * The header's dropdown of the thread's hunches (src/hunches.js): several customers' threads
 * about one problem. Each with how sure Clef is, its threads (one the viewer may not see by its
 * team only, and counted), the facts that are news among them, what changed just before it
 * started, and what the team can do: confirm, dismiss or resolve it, take a thread out, draft one
 * update to every thread of it they work, and resolve those once it is over.
 */
function hunchMenu(data, key) {
  const list = (data.hunches || []).filter((h) => h.shown || h.status !== 'open');
  if (!list.length) return '';
  const [top] = list;
  const one = (h) => {
    const status = HUNCH_STATUS[h.status] || h.status;
    const sure = h.p != null ? `Clef ${pct(h.p)}` : '';
    const what = h.alerts ? `${h.count} alerts and threads of ${h.orgs} teams and customers` : `${h.count} threads of ${h.orgs} customers`;
    const head = `<div class="hmi hunch-head"><span>${esc(what)}</span><small>${esc([status, sure, h.first_at ? `since ${ago(h.first_at)}` : ''].filter(Boolean).join(' · '))}</small></div>`;
    const acts = state.as ? '' : `<div class="hmi hunch-acts">${['confirmed', 'dismissed', 'resolved', 'open']
      .filter((s) => s !== h.status && !(s === 'open' && h.status === 'open'))
      .map((s) => `<button type="button" class="linkish" data-hunch-status="${s}" data-hunch="${esc(h.id)}" data-version="${esc(h.version)}" data-key="${esc(key)}">${esc({
        confirmed: 'Confirm', dismissed: 'Not one problem', resolved: 'Resolved', open: 'Open again',
      }[s])}</button>`).join('')}</div>`;
    const memberRow = (t) => {
      // A feed's item (a status page's incident, a post): its link, to who sees its scope.
      if (t.signal) {
        const meta = `<small>${esc([t.can_see ? t.source_name : 'A signal', t.dismissed ? 'taken out' : '', t.last_at ? ago(t.last_at) : ''].filter(Boolean).join(' · '))}</small>`;
        const label = `<span>${esc(t.can_see ? t.title || '(no title)' : 'Another team\'s or customer\'s feed')}</span>${meta}`;
        const body = t.can_see && t.url ? `<a class="lkt" href="${esc(t.url)}" target="_blank" rel="noopener noreferrer">${label}</a>` : `<span class="lkt">${label}</span>`;
        return `<div class="hmi lkrel"><span class="fav"></span>${body}</div>`;
      }
      const where = t.can_see ? [t.org_name || t.org, t.channel_name ? `#${t.channel_name}` : platform(t)].filter(Boolean).join(' · ') : `${t.team}'s inbox`;
      const meta = `<small>${esc([where, t.alert ? `${t.count} alerts` : '', t.hub && !t.alert ? 'hub' : '', t.dismissed ? 'taken out' : '', t.last_at ? ago(t.last_at) : ''].filter(Boolean).join(' · '))}</small>`;
      const no = t.dismissed ? 'Part of it after all' : 'Not part of it';
      const x = state.as || t.thread === key ? '' : `<button type="button" class="lkx" data-hunch-thread="${esc(t.thread)}" data-hunch="${esc(h.id)}" data-undo="${t.dismissed ? '1' : ''}" data-key="${esc(key)}" title="${esc(no)}" aria-label="${esc(no)}"><span class="s2-cross" aria-hidden="true"></span></button>`;
      const body = t.can_see
        ? `<a class="lkt" href="${esc(pileHref(t.thread, t.org))}" data-thread="${esc(t.thread)}"><span>${emojify(channelNames(t.title) || '(no text)')}</span>${meta}</a>`
        : `<span class="lkt"><span>A thread in ${esc(t.team)}'s inbox</span>${meta}</span>`;
      return `<div class="hmi lkrel">${favImg(t.org_icon, { cls: 'fav', fallback: '<span class="fav"></span>' })}${body}${x}</div>`;
    };
    const shown = h.threads.filter((t) => t.shown || t.dismissed);
    const facts = (h.facts || []).filter((f) => f.value).map((f) => `<div class="hmi"><span>${esc(f.value)}</span><small>${esc(f.field)}</small></div>`);
    // The signals that started about then (src/signals.js): an alert thread's burst, an incident.
    const signalRow = (e) => {
      const said = e.source_kind === 'channel' ? `${e.count} alerts${e.usual != null ? `, usually ${e.usual}` : ''}` : e.kind || e.source_kind;
      const meta = `<small>${esc(`${e.source_name} · ${said} · ${ago(e.start)}`)}</small>`;
      return e.url
        ? `<a class="hmi link" href="${esc(e.url)}" target="_blank" rel="noopener noreferrer"><span>${esc(e.title || '(no title)')}</span>${meta}</a>`
        : `<div class="hmi"><span>${esc(e.title || '(no title)')}</span>${meta}</div>`;
    };
    const about = h.alerts ? [] : (h.signals || []).map(signalRow);
    const update = state.as || h.status === 'dismissed' ? [] : [`<div class="hmi hunch-update"><label class="fld"><span>One update for every thread of it you work, without any customer's name</span><textarea rows="3" data-hunch-text="${esc(h.id)}"></textarea></label><button type="button" class="linkish" data-hunch-drafts="${esc(h.id)}" data-key="${esc(key)}">Draft it in each</button></div>`,
      ...(h.status === 'resolved' ? [`<div class="hmi hunch-acts"><button type="button" class="linkish" data-hunch-close="${esc(h.id)}" data-key="${esc(key)}">Resolve the threads of it you work</button></div>`] : [])];
    return hmSection(list.length > 1 ? `Hunch ${h.id}` : 'Hunch', [head, acts].filter(Boolean))
      + hmSection('Its threads', shown.map(memberRow))
      + hmSection('News among them', facts)
      + hmSection('Signals about then', about)
      + hmSection('Update them', update);
  };
  const n = top.orgs ? `<span class="n">· ${top.orgs} ${top.alerts ? 'feeds' : 'customers'}</span>` : '';
  const name = `${top.status === 'resolved' ? 'Resolved ' : ''}${top.alerts ? 'alert hunch' : 'hunch'}`;
  return headMenu('hunch', {
    button: `<span class="wf wf-layers" aria-hidden="true"></span><span class="lb">${esc(name[0].toUpperCase() + name.slice(1))}</span>${n}`,
    label: `Part of ${list.length === 1 ? 'a hunch' : `${list.length} hunches`}: ${top.count} ${top.alerts ? 'alerts and threads of' : 'threads of'} ${top.orgs} ${top.alerts ? 'teams and customers' : 'customers'} that seem to report one problem`,
    list: list.map(one).join(''),
  });
}

/**
 * What a button of the hunch dropdown does (POST /api/hunch, /api/hunch/thread,
 * /api/hunch/drafts, then /api/resolve for each thread it may work): the thread shows again with
 * what the inbox has now.
 */
async function hunchAction(el) {
  const key = el.dataset.key;
  const id = el.dataset.hunch || el.dataset.hunchDrafts || el.dataset.hunchClose;
  let res;
  if (el.dataset.hunchStatus) {
    res = await request('POST', '/api/hunch', { id, status: el.dataset.hunchStatus, version: el.dataset.version });
  } else if (el.dataset.hunchThread) {
    res = await request('POST', '/api/hunch/thread', { id, thread: el.dataset.hunchThread, undo: Boolean(el.dataset.undo) });
  } else if (el.dataset.hunchDrafts) {
    const text = document.querySelector(`[data-hunch-text="${CSS.escape(id)}"]`)?.value.trim();
    if (!text) { toast('Write the update first.'); return; }
    res = await request('POST', '/api/hunch/drafts', { id, text });
    if (res.ok) toast(`Drafted in ${res.data.drafted.length} ${res.data.drafted.length === 1 ? 'thread' : 'threads'}${res.data.kept.length ? `; ${res.data.kept.length} had a draft already, kept` : ''}.`);
  } else if (el.dataset.hunchClose) {
    const found = await request('POST', '/api/hunch/workable', { id });
    const threads = found.ok ? found.data.threads : [];
    let done = 0;
    for (const t of threads) {
      // eslint-disable-next-line no-await-in-loop
      const r = await request('POST', '/api/resolve', { thread: t }).catch(() => ({ ok: false }));
      if (r.ok) done += 1;
    }
    res = found;
    if (found.ok) toast(`Resolved ${done} of ${threads.length} ${threads.length === 1 ? 'thread' : 'threads'}.`);
  }
  if (!res || !res.ok) {
    toast(`Could not change it: ${res?.data?.error || res?.status || 'no answer'}`);
    return;
  }
  closeHeadMenus();
  openThread(key, { live: true });
}

/**
 * Says a link of the open thread is wrong (POST /api/thread/about/dismiss, /related/dismiss), or
 * with `undo` that it is not: the header leaves it out at once, a toast undoes it.
 */
async function unlink(el, undo = false) {
  const key = el.dataset.key;
  const kind = el.dataset.unlink;
  const body = kind === 'related'
    ? { thread: key, other: el.dataset.other, ...(undo ? { undo: true } : {}) }
    : { thread: key, org: el.dataset.org, role: kind, ...(undo ? { undo: true } : {}) };
  const res = await request('POST', `/api/thread/${kind === 'related' ? 'related' : 'about'}/dismiss`, body)
    .catch((e) => ({ ok: false, data: { error: e.message } }));
  if (!res.ok) {
    toast(`Could not change it: ${res.data?.error || res.status}`);
    return;
  }
  const hit = state.cache.get(key);
  const data = hit?.data || hit;
  if (!undo && data) {
    if (kind === 'related') data.related = (data.related || []).filter((r) => r.thread !== el.dataset.other);
    else if (data.linked) {
      const list = kind === 'about' ? 'about' : 'with';
      data.linked[list] = (data.linked[list] || []).filter((o) => o.slug !== el.dataset.org);
    }
  }
  const entry = (state.data?.threads || []).find((t) => t.thread === key);
  if (!undo && entry?.linked && kind !== 'related') {
    const list = kind === 'about' ? 'about' : 'with';
    entry.linked[list] = entry.linked[list].filter((o) => o.slug !== el.dataset.org);
  }
  if (undo) openThread(key, { live: true });
  else {
    closeHeadMenus();
    repaint(key);
    render();
    const what = kind === 'related' ? 'Not the same issue.' : 'Taken off this thread.';
    const again = { dataset: { ...el.dataset } };
    toast(what, { label: 'Undo', run: () => unlink(again, true) });
  }
}

/**
 * Line 1's icon: the customer's (else their initials), the platform's on it. It opens the
 * thread on the platform; a group of folded posts lists them instead, each to open.
 */
function headSource(thread, members, entry) {
  const name = orgName(thread) || '';
  const type = ORG_TYPE[thread.org_type];
  const icon = orgIcon({ ...entry, ...thread });
  const face = favImg(icon, { cls: 'org', fallback: avatar(name || '?', null, 'org') });
  const p = platform(thread);
  const badge = favImg(PLATFORM_SITE[p], { cls: 'plat' });
  const who = [name, type].filter(Boolean).join(', ');
  const linked = members.filter((m) => m.permalink);
  if (members.length > 1 && linked.length > 1) {
    const { posts, skipped } = headPosts(members);
    const rows = posts.map((m, i) => {
      const when = m.root_at ? `${SHORT_DATE(new Date(m.root_at))}, ${clock(m.root_at)}` : '';
      const text = `<span>${emojify(channelNames(m.title) || '(no text)')}</span><small>${esc(when)}</small>`;
      const gap = skipped && i === 1 ? `<div class="hmnote">${skipped.toLocaleString()} more ${skipped === 1 ? 'post' : 'posts'} in between</div>` : '';
      return gap + (m.permalink
        ? `<a class="hmi member" href="${esc(m.permalink)}" target="_blank" rel="noopener" title="Open in ${p}">${text}</a>`
        : `<div class="hmi member">${text}</div>`);
    });
    const label = `${members.length.toLocaleString()} posts folded into one thread: open one in ${p}`;
    return `<div class="hm" data-hm="posts"><button class="src" data-hm-toggle="posts" aria-haspopup="true" aria-expanded="false" aria-label="${esc(label)}" title="${esc(`${who ? `${who}: ` : ''}${members.length.toLocaleString()} posts folded into one thread`)}">${face}${badge}</button>`
      + `<div class="hmpop s2-float" role="group" aria-label="${esc(label)}" hidden><div class="hms"><div class="hmh">${members.length.toLocaleString()} posts folded into one thread</div>${rows.join('')}</div></div></div>`;
  }
  const link = thread.permalink || linked[0]?.permalink;
  const title = `${who ? `${who}: ` : ''}${link ? `Open in ${p}` : p}`;
  // A customer's icon shows its card (which says where it opens) instead of a tooltip.
  const org = cardOrg(thread.org) ? ` data-org="${esc(thread.org)}"` : '';
  const tip = org ? '' : ` title="${esc(title)}"`;
  return link
    ? `<a class="src" href="${esc(link)}" target="_blank" rel="noopener"${tip}${org} aria-label="${esc(title)}">${face}${badge}</a>`
    : `<span class="src"${tip}${org}${org ? ` tabindex="0" aria-label="${esc(title)}"` : ''}>${face}${badge}</span>`;
}

// The dropdown open in the header, `{ key, name }`: it stays open while the thread updates, and
// one drawn again with the header (`shownHeadMenu` was open already) does not arrive again.
let shownHeadMenu = null;
function syncHeadMenus() {
  const open = state.headOpen?.key === state.open ? state.headOpen.name : null;
  const shown = open && `${state.open}\n${open}`;
  for (const el of document.querySelectorAll('#pane > .ph [data-hm]')) {
    const on = el.dataset.hm === open;
    const pop = el.querySelector('.hmpop');
    el.classList.toggle('open', on);
    if (on && pop.hidden && shown === shownHeadMenu) stayShown(pop);
    else pop.hidden = !on;
    if (on) placeHeadMenu(pop);
    el.querySelector('[data-hm-toggle]')?.setAttribute('aria-expanded', String(on));
  }
  shownHeadMenu = shown;
}
/** A dropdown that would leave the pane at its right opens leftward, from its button's end. */
function placeHeadMenu(pop) {
  pop.classList.remove('end');
  const pane = pop.closest('#pane');
  if (pane && pop.getBoundingClientRect().right > pane.getBoundingClientRect().right) pop.classList.add('end');
}
function closeHeadMenus(focus = false) {
  const name = state.headOpen?.name;
  if (!name) return;
  state.headOpen = null;
  syncHeadMenus();
  if (focus) document.querySelector(`#pane > .ph [data-hm-toggle="${CSS.escape(name)}"]`)?.focus();
}
function toggleHeadMenu(name) {
  const was = state.headOpen?.key === state.open && state.headOpen.name === name;
  closeHeadMenus();
  if (state.expertsOpen) closeExperts(state.expertsOpen);
  if (!was) {
    state.headOpen = { key: state.open, name };
    syncHeadMenus();
    // The first of its links, not one at its foot (the customer's profile under the tech stack).
    document.querySelector(`#pane > .ph [data-hm="${CSS.escape(name)}"] .hmpop a.hmi:not(.foot)`)?.focus();
  }
}
/** Arrow keys move through an open dropdown's links. */
function headMenuKey(e) {
  if (!state.headOpen || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return false;
  const rows = [...document.querySelectorAll('#pane > .ph [data-hm].open .hmpop a.hmi')];
  if (!rows.length) return false;
  e.preventDefault();
  const i = rows.indexOf(document.activeElement);
  rows[(i + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length]?.focus();
  return true;
}

/**
 * Line 1's text beside the icon: the title, the channel it is in under it, so where a thread is
 * shows with what it is about at any width. Each is one line, as tall as the icon together; one too
 * long ends in an ellipsis, the whole of it in the tooltip.
 */
function headWhat(title, chan) {
  const text = channelNames(title) || '(no text)';
  const sub = chan ? `<span class="chan" title="${esc(`Channel: ${chan}`)}">${esc(chan)}</span>` : '';
  return `<div class="what"><h2 title="${esc(text)}">${emojify(text)}</h2>${sub}</div>`;
}

// ---------------------------------------------------------------- the sidebar
// A conversation with the thread's agent, in the inbox only (POST /api/agent/sidebar,
// src/sidebar.js): what you say there goes into the agent's conversation and the thread's
// history, and never to Slack, Teams or Discord; the agent answers there, and cannot post,
// react or ask the admin bots while it does. You enter it by the agent's icon: its avatar on
// its note, the button with it beside the reply box, Continue on an earlier sidebar
// conversation, or `a`. Each conversation in the sidebar is one line between the thread's messages
// where it was last talked in ("Lena Berg and you had a sidebar conversation with Thread Agent"),
// for everyone who sees the thread in the inbox: whoever joins it, and whatever the thread says
// meanwhile, until a long pause (sideConversations). Where the conversation itself shows depends
// on the room:
// - beside the thread, where the screen is wide enough (`side.wide`, syncSideRoom): a panel
//   (`#side`, placeSidePanel) with every conversation of the thread and a box of its own, so
//   the thread keeps its reply box. A line in the thread opens the panel at its conversation.
// - in the thread, on a narrower one: a line unfolds its conversation where it is, and the
//   reply box turns into the sidebar's, in purple, saying where it goes; the conversation you
//   are in stays open under the thread.
// Both are left by ✕ (and Esc, and opening another thread).
const side = {
  // The thread whose sidebar you are in, or null.
  key: null,
  // Conversations unfolded in the thread, by their first message's id.
  open: new Set(),
  // Messages on their way: { thread, id, body, at, by, role, pending }.
  sending: [],
  // What was typed in each thread's sidebar box and not sent.
  typed: new Map(),
  // Whether the conversation has room beside the thread (syncSideRoom).
  wide: false,
  // The conversation the panel shows next, by its first message's id: the line that was picked.
  at: null,
  // The line the panel is joined to, by its conversation's first message's id: the one that was
  // picked to open it, or since; null when it was opened otherwise (moveSide, drawJoin).
  joined: null,
  // Whether the panel moves as it comes or goes now: while you enter or leave the sidebar.
  motion: false,
  // The id of the message just asked in the panel: its conversation's line is joined to the panel
  // (placeSidePanel, joinLine).
  asked: null,
  // Whether the line joined to the panel is still to come out of it (joinLine, drawJoin).
  emerging: false,
  // The open thread's conversations as it was last drawn, `{ key, runs }`: what the tab shows,
  // seen once it is in front again (seeSide).
  runs: null,
  // Whether the panel is being pulled by its tab now: it is where the tab is (pullSide).
  pulling: false,
};
const SIDE_ICON = '<svg class="bubble-ico" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><path d="M3 2.5h10a1.5 1.5 0 0 1 1.5 1.5v5.5A1.5 1.5 0 0 1 13 11H8l-3.2 2.6V11H3a1.5 1.5 0 0 1-1.5-1.5V4A1.5 1.5 0 0 1 3 2.5z"/></svg>';
const SIDE_HINT = `Ask ${AGENT_NAME} in the sidebar (A)`;

/** Whether the open thread `key` has an agent to talk to, and you may. */
const canSide = (key) => Boolean(state.cache.get(key)?.data?.agent) && !state.data?.me?.readonly;

/**
 * Whether you may work thread `key` (`can_work`, src/api.js): reply, draft, and decide on what its
 * agent asks for. Not so, you only see it (a thread of a team you are not on), and talk to its
 * agent.
 */
const canWork = (key) => state.cache.get(key)?.data?.can_work !== false;

/**
 * Whether you may reply in thread `key` as yourself (`can_post`, src/api.js): where you work it,
 * but in the customer portal not by a follow of yours alone.
 */
const canPost = (key) => state.cache.get(key)?.data?.can_post !== false;

/** Why you cannot talk to the agent of thread `key` in its sidebar, or null when you can. */
function sideOff(key) {
  if (canSide(key)) return null;
  if (state.data?.me?.readonly) return `${AGENT_NAME} is not available while viewing as someone else.`;
  return `${AGENT_NAME} is off in this channel.`;
}

/** Who sees thread `key`'s sidebar, said under its name: your team, or its team and you. */
const sideAudience = (key, where) => `${canWork(key) ? 'Only your team sees this.' : 'Only the thread\'s team and you see this.'} Nothing goes to ${where}.`;

/** What a card the agent asked for says to someone who may not work the thread: whose it is. */
const onlyTeam = (what) => `Only the thread's team can ${what}.`;

/** Whether thread `key` is in sidebar mode in the thread itself: its reply box is the sidebar's. */
const sideInline = (key) => !side.wide && side.key === key && canSide(key);

/** Whether the sidebar of thread `key` shows in the panel beside it. */
const sidePaneled = (key) => Boolean(key) && side.wide && side.key === key;

/** The agent's avatar on its note: it opens the sidebar, where you may talk to it. */
function sideFace(key) {
  const face = avatar(AGENT_NAME, '/icon-192.png');
  if (!canSide(key) || side.key === key) return `<span class="face">${face}</span>`;
  return `<button class="face" type="button" data-side-enter title="${esc(SIDE_HINT)}" aria-label="${esc(SIDE_HINT)}">${face}${SIDE_ICON}</button>`;
}

/** The button with the agent's icon beside the reply box. */
const sideButton = (key) => (canSide(key)
  ? `<button class="attach sidebtn" type="button" data-side-enter title="${esc(SIDE_HINT)}" aria-label="${esc(SIDE_HINT)}">${avatar(AGENT_NAME, '/icon-192.png')}${SIDE_ICON}</button>` : '');

/** Someone's avatar, as the thread's messages show it. */
function faceOf(name) {
  for (const hit of state.cache.values()) {
    const m = (hit.data?.messages || []).find((x) => x.author?.name === name && x.avatar);
    if (m) return m.avatar;
  }
  return null;
}

/**
 * The sidebar messages of entry `key`, oldest first: the thread's, the ones on their way, and
 * the agent's answer while only the agent has said it (the thread brings it when it is kept).
 */
function sideList(key) {
  const data = state.cache.get(key)?.data;
  const list = [...(data?.sidebar || [])];
  const ids = new Set(list.map((m) => m.id));
  for (const m of side.sending) if (m.thread === key && !ids.has(m.id)) list.push(m);
  const t = state.agents.get(key)?.side;
  if (t && t.state !== 'working' && list.some((m) => m.id === t.sidebar) && !list.some((m) => m.reply_to === t.sidebar)) {
    list.push({
      id: `${t.sidebar}:answer`, role: 'agent', body: t.text, state: t.state, reply_to: t.sidebar, at: t.endedAt || t.startedAt,
    });
  }
  return list.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

// A pause this long between two sidebar messages, with the thread's messages in it, ends a
// conversation: the next one is a line of its own.
const SIDE_PAUSE = 4 * 60 * 60 * 1000;

/**
 * The sidebar's conversations (`sidebar`, oldest first) between the thread's messages, whose
 * times are `ats` in order: `{ run, last, trailing, at }`, oldest first, each shown before the
 * thread's message `at` (after them all: `trailing`), the one after its latest message. A
 * conversation is everyone's who talks to the agent there, so it goes on past the thread's
 * messages: one person starts it, another joins. It ends only where the thread's messages come
 * between, with a long pause (SIDE_PAUSE) before the next person's message, or before the agent's
 * follow-up (src/sidebar.js addSidebarFollowup), which it tells on a line of its own. The agent's
 * answer goes with what it answers. `last`: the one with the latest message.
 */
function sideConversations(sidebar, ats) {
  // Before which of the thread's messages each sidebar message comes, as they are walked.
  const before = [];
  let si = 0;
  ats.forEach((at, i) => {
    while (si < sidebar.length && sidebar[si].at < at) { before.push(i); si += 1; }
  });
  while (before.length < sidebar.length) before.push(ats.length);
  const convs = [];
  sidebar.forEach((m, i) => {
    const conv = convs.at(-1);
    const between = i > 0 && before[i] > before[i - 1];
    const paused = Date.parse(m.at) - Date.parse(sidebar[i - 1]?.at) > SIDE_PAUSE;
    const followup = m.role === 'agent' && String(m.id).includes(':followup:');
    const asked = m.role === 'agent' && !followup;
    if (conv && (!between || asked || (m.role === 'person' && !paused))) conv.run.push(m);
    else convs.push({ run: [m] });
    convs.at(-1).at = before[i];
  });
  return convs.map((c, i) => ({
    run: c.run, last: i === convs.length - 1, trailing: c.at === ats.length, at: c.at,
  }));
}

/** "Lena Berg", "You", "Lena Berg and you": who talked to the agent in `run`. */
function sidePeople(run) {
  const people = new Map();
  for (const m of run) if (m.role === 'person') people.set(m.by?.id ?? m.by?.name, m.by);
  const names = [...people.values()].map((p) => (p?.id === state.me.id ? 'you' : p?.name || 'Someone'));
  names.sort((a, b) => (a === 'you') - (b === 'you'));
  const text = names.length > 2 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join(' and ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "you", "Lena Berg": whom the agent's messages `run` answer, by the sidebar's earlier messages. */
function sideTo(key, run) {
  const ids = [...new Set(run.map((m) => m.to))];
  const names = ids.map((id) => (id === state.me?.id ? 'you'
    : sideList(key).find((m) => m.role === 'person' && m.by?.id === id)?.by?.name || 'someone'));
  return names.join(' and ');
}

/** One message of a sidebar conversation: yours and colleagues' on the right, the agent's left. */
function sideMessage(key, m) {
  if (m.role === 'agent') {
    return `<div class="sm agent ${m.state === 'failed' ? 'failed' : ''}" data-sm="${esc(m.id)}"><span class="face">${avatar(AGENT_NAME, '/icon-192.png')}</span>
      <div class="col"><div class="who"><b>${AGENT_NAME}</b> ${timeTag(m.at)}</div><div class="bubble">${md(m.body, key)}</div></div></div>`;
  }
  const name = m.by?.name || 'Someone';
  return `<div class="sm person ${m.by?.id === state.me.id ? 'mine' : ''} ${m.pending ? 'pending' : ''}" data-sm="${esc(m.id)}"><span class="face">${avatar(name, faceOf(name))}</span>
    <div class="col"><div class="who"><b>${esc(name)}</b> ${m.pending ? 'sending…' : timeTag(m.at)}</div><div class="bubble">${md(m.body, key)}</div></div></div>`;
}

/** Whether the agent is seen working on its answer in `run` (`last`: the thread's latest run). */
function sideWorking(key, run, last) {
  const t = state.agents.get(key)?.side;
  return Boolean(last && t?.state === 'working' && !run.some((m) => m.reply_to === t.sidebar));
}

// ---------------------------------------------------------------- tool requests
// While it answers a sidebar message, the agent may ask for a tool or an MCP server its channel
// does not have (`request_tool`, src/agent/toolrequest.js). Each request is a card in the
// conversation, under the agent's answer to the message it was asked in (under that message
// while the answer is still to come): what it asks for, why, and Grant and Deny for whoever may
// talk to the agent. A grant is the thread's for a day (src/toolrequests.js), and ends early by
// End now. Granting or denying says so to the agent, as your sidebar message, which it answers.
// Another team's MCP server is granted only by its managers or the admin team (`deciders`, and
// `may_decide` whether that is you): the card says so to the rest, and it waits in their inbox
// too (a request thread, kind `tool`). Who works the thread may still deny it or end it early.
// A personal MCP server (the person's own, and their GitHub: src/agent/personal.js) acts as the
// person it is of: only they grant it, here alone, and the card says so to the rest. Their own
// GitHub not connected yet, they get Connect GitHub instead of Grant (`connect`), which comes back.
const toolBusy = new Set();
const TOOL_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 2.2a3.3 3.3 0 0 0-3.9 4.3L2.3 10.6a1.4 1.4 0 0 0 2 2l4.1-4.1a3.3 3.3 0 0 0 4.3-3.9l-2 2-1.8-.5-.5-1.8z"/></svg>';

/** How tool request `r` stands, once it is not waiting: a few words. */
function toolState(r) {
  const who = (p) => (p?.id === viewerId() ? 'you' : (p?.name || 'a colleague'));
  if (r.status === 'granted') return `Granted by ${who(r.by)}, ${timeLeft(r.expires_at)} left`;
  if (r.status === 'ended') return `Granted by ${who(r.by)}, ended ${ago(r.expires_at)}`;
  if (r.status === 'revoked') return `Granted by ${who(r.by)}, ended early by ${who(r.revoked_by)}`;
  if (r.status === 'denied') return `Denied by ${who(r.by)}`;
  return 'Expired: nobody decided';
}

/**
 * A tool request's card. Waiting, and you may decide: Grant and Deny, disabled while it is busy.
 * One only others grant (`deciders`): Deny for who works the thread, and whose it is to grant.
 */
function toolCard(key, r) {
  const works = canSide(key) && canWork(key);
  // Granted only by `deciders` where it names them (`may_decide`: you are one), else by who works it.
  const grants = canSide(key) && (r.deciders ? Boolean(r.may_decide) : works);
  // Denying it or ending it early takes nothing from anyone: who works the thread, or decides it.
  const ends = works || grants;
  // Shown, but not yours to decide: the thread is another team's now.
  const others = canSide(key) && !ends;
  const off = toolBusy.has(r.id) ? ' disabled' : '';
  const head = `<div class="tq-head">${TOOL_ICON}<span><b>${AGENT_NAME}</b> asks for <b>${esc(r.title)}</b></span></div>`;
  const about = r.about ? `<p class="tq-about">${esc(r.about)}</p>` : '';
  let foot;
  if (r.status === 'pending') {
    const note = `<span class="tq-note" title="Expires ${esc(new Date(r.deadline).toLocaleString())}">For one day in this thread. Open for ${timeLeft(r.deadline)}</span>`;
    const asPerson = /^person:/.test(r.approvers || '');
    const why = asPerson ? 'it acts as them, only while the agent answers them here' : 'it is theirs. It waits in their inbox';
    const whose = r.deciders && !grants ? `<span class="tq-note tq-whose">Only ${esc(r.deciders)} can grant it: ${why}.</span>` : '';
    const grant = r.connect ? `<a class="act" href="${esc(r.connect)}" title="Then come back here to grant it">Connect GitHub</a>`
      : `<button type="button" class="grant" data-tool-act="grant"${off}>Grant for a day</button>`;
    const buttons = `${ends ? `<button type="button" class="deny" data-tool-act="deny"${off}>Deny</button>` : ''}${grants ? grant : ''}`;
    const acts = buttons ? `<span class="acts">${buttons}</span>`
      : (others && `<span class="tq-note">${esc(onlyTeam('grant it'))}</span>`) || '';
    foot = `${note}${whose}${acts}`;
  } else {
    const end = r.status === 'granted' && ends ? `<button type="button" class="end" data-tool-act="revoke"${off}>End now</button>` : '';
    foot = `<span class="tq-st">${esc(toolState(r))}</span>${end}`;
  }
  return `<div class="tq ${esc(r.status)}" data-tool-request="${esc(r.id)}">${head}<p class="tq-why">${esc(r.reason)}</p>${about}<div class="tq-foot">${foot}</div></div>`;
}

/**
 * The cards of the tool requests asked in answer to sidebar message `m` of `run`: under the
 * agent's answer, or under the message itself while there is none yet.
 */
function toolCards(key, run, m) {
  const list = state.cache.get(key)?.data?.tool_requests || [];
  if (!list.length) return [];
  let asked = null;
  if (m.role === 'agent') asked = m.reply_to;
  else if (!run.some((x) => x.reply_to === m.id)) asked = m.id;
  return asked ? list.filter((r) => r.sidebar === asked).map((r) => toolCard(key, r)) : [];
}

/** Grant, Deny or End now on tool request `id` of thread `key`. */
async function decideToolRequest(key, id, act) {
  if (!key || toolBusy.has(id)) return;
  toolBusy.add(id);
  showSide(key);
  const res = await request('POST', `/api/agent/tools/${act}`, { thread: key, id }).catch((e) => ({ ok: false, data: { error: e.message } }));
  toolBusy.delete(id);
  const data = state.cache.get(key)?.data;
  const r = res.data?.request;
  if (data && r) data.tool_requests = (data.tool_requests || []).map((x) => (x.id === r.id ? r : x));
  // What you said to the agent by it, which it answers in the sidebar.
  const said = res.ok && res.data.message;
  if (data && said && !(data.sidebar || []).some((m) => m.id === said.id)) {
    data.sidebar = [...(data.sidebar || []), said];
    const entry = state.agents.get(key) || { turn: null, latest: null, timer: null };
    entry.asked = { id: said.id, at: said.at };
    state.agents.set(key, entry);
  }
  showSide(key);
  if (said) loadAgent(key);
  if (res.data?.connect) toast(`${res.data.error}.`, { label: 'Connect GitHub', href: `/api/me/github/start?${new URLSearchParams({ thread: key })}` });
  else if (!res.ok || res.data?.error) toast(`${res.data?.error || `The inbox answered ${res.status}`}.`);
}

// A page the agent asked to read in the browser of whoever works the thread (request_browser,
// src/browserrequests.js): a card under its answer, with every site and scope it asked for, a
// line each in the terminal's words (`BROWSER_CAN`), so whoever connects sees what they would
// grant. Connect my browser enrolls the viewer's native terminal (POST /api/agent/lease), and the
// card walks them through the steps of its console (`BROWSER_STEPS`), saying for each whether
// they act in the terminal or here; native slicc approves each lease in the terminal, all of it
// or less, and the card follows it: what was granted, and the time left, which the terminal may
// extend. While the viewer's terminal connects or is linked, the card asks how it stands every
// two seconds (`browserWatch`). Command, fingerprints and session are the operator's alone,
// never stored. The card says each change of the grant in short form (`browserHistory`, its
// audit rows), and End now ends a running lease for its operator and the admin team
// (`may_end`: POST /api/agent/lease `revoke`).
const BROWSER_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M1.5 5.5h13"/></svg>';
const SLICC_LINK = '<a href="https://get.sliccy.ai" target="_blank" rel="noopener noreferrer">slicc</a>';
// By thread: the viewer's enrollment (`view`, as the Worker answers it), for which request, an
// error, whether the command was copied, and whether a terminal went away (`gone`).
const browserLive = new Map();
const browserBusy = new Set();
const browserPolls = new Map();
// By request: the broker fingerprint typed so far, kept across drawing the card again.
const browserTyped = new Map();

const mmss = (ms) => {
  const t = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};
const browserTime = (s) => (s % 60 ? `${s} s` : `${s / 60} min`);
const clockTime = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const browserChip = (tone, text, until, label) => `<span class="bq-chip ${tone}"${until ? ` data-browser-until="${esc(String(until))}" data-browser-label="${esc(label)}"` : ''}>${esc(text)}</span>`;
const whose = (p) => (p?.id === viewerId() ? 'your' : `${p?.name || 'a colleague'}'s`);

// What each scope of a lease lets the agent do, in the order and the words of native's console
// (`slicc lease listen`, 1.92.1), which shows the same rows for approval: read is always granted.
const BROWSER_CAN = [
  ['read', 'read', 'Open pages and read what they show.'],
  ['interact', 'interact', 'Click, type and fill in forms.'],
  ['eval', 'eval', 'Run its own JavaScript in the page.'],
  ['storage', 'storage', 'Read cookies and site storage.'],
];
/** Scopes `list` in their order, read first. */
const browserCan = (list) => BROWSER_CAN.map(([c]) => c).filter((c) => c === 'read' || (Array.isArray(list) && list.includes(c)));
/** The sites of request `r`: `sites`, or `allow` alone. */
const browserSites = (r) => (Array.isArray(r.sites) && r.sites.length ? r.sites : [r.allow]);
/** The sites of job view `view` (`scopes`, or `scope` alone) as URLs. */
const viewSites = (view) => (Array.isArray(view.scopes) ? view.scopes : [view.scope]).map((x) => x?.url).filter(Boolean);

/**
 * What a lease may do: each site, `rest` (its time), and each scope with a line in plain words.
 * With `asked` (the request's `{ sites, can }`), a lease that runs: what it asked for and was not
 * granted shows as such.
 */
function browserScope(sites, can, rest, asked) {
  const off = (url) => `<code class="off" title="Asked for, not granted">${esc(url)}</code>`;
  const missing = asked ? asked.sites.filter((url) => !sites.includes(url)) : [];
  const list = `<div class="bq-sites">${sites.map((url) => `<code>${esc(url)}</code>`).join('')}${missing.map(off).join('')}<span>${esc(rest)}</span></div>`;
  const rows = BROWSER_CAN.filter(([c]) => can.includes(c) || asked?.can.includes(c))
    .map(([c, name, does]) => (can.includes(c)
      ? `<li><b>${name}</b><span>${does}</span></li>`
      : `<li class="off"><b>${name}</b><span>Asked for, not granted.</span></li>`)).join('');
  return `<div class="bq-scope">${list}<ul class="bq-can">${rows}</ul></div>`;
}

/** The sites and scopes of an audit row `g` of a grant, as `kind url` and scope words. */
const grantItems = (g) => [...(g?.sites || []).map((x) => `${x.kind} ${x.url}`), ...browserCan(g?.can)];
/** The items of `a` not in `b`, as the card says them: a site's URL, a scope's word. */
const grantMore = (a, b) => grantItems(a).filter((x) => !grantItems(b).includes(x)).map((x) => x.replace(/^\S+ /, ''));

/**
 * How browser request `r`'s lease ended, in an audit row `g` of its grant: who ended it in the
 * inbox, the agent itself, its time, a change past the request, or the terminal.
 */
function grantEnd(g, name) {
  if (g.reason === 'E_REVOKED' && g.ended_by) return `ended by ${name(g.ended_by)}`;
  return {
    E_STOPPED: 'stopped by the agent', E_EXPIRED: 'expired', E_WIDENED: 'ended: widened past the request',
  }[g.reason] || 'ended';
}

/**
 * Request `r`'s grant in short form, each change of it with its time, from its audit rows
 * (`history`): `Ada granted read, interact · 10:02; added eval · 10:15; ended · 10:31`. Empty
 * before anyone granted it.
 */
function browserHistory(r) {
  const name = (p, first) => (p?.id === viewerId() ? (first ? 'You' : 'you') : (p?.name || (first ? 'A colleague' : 'a colleague')));
  let was = null;
  const parts = (Array.isArray(r.history) ? r.history : []).map((g) => {
    const more = grantMore(g, was);
    const less = grantMore(was, g);
    const now = browserCan(g.can).join(', ');
    const text = {
      approved: () => `${name(g.operator, true)} granted ${now}`,
      widened: () => (more.length ? `added ${more.join(', ')}` : `changed to ${now}`),
      expanded: () => (more.length ? `added ${more.join(', ')}, as the agent asked` : `changed to ${now}`),
      narrowed: () => (less.length ? `took ${less.join(', ')} away` : `changed to ${now}`),
      changed: () => `changed to ${now}`,
      extended: () => `extended to ${clockTime(g.expires_at)}`,
      shortened: () => `shortened to ${clockTime(g.expires_at)}`,
      ended: () => grantEnd(g, name),
    }[g.change]?.() || g.change;
    if (g.change !== 'ended') was = g;
    return `${esc(text)} · ${esc(clockTime(g.at))}`;
  });
  return parts.join('; ');
}

/** A request that ended, as one line, with its grant's history where it had one. */
function browserLine(r) {
  const by = (p) => (p?.id === viewerId() ? 'you' : (p?.name || 'a colleague'));
  const more = browserSites(r).length - 1;
  const text = {
    done: r.outcome === 'E_WIDENED' ? `ended: ${whose(r.operator)} terminal widened the lease past the request`
      : `${browserCan(r.can).length > 1 ? 'used' : 'read'} in ${whose(r.operator)} browser`,
    denied: r.outcome === 'terminal' ? `denied in ${whose(r.operator)} terminal` : `denied by ${by(r.by)}`,
    refused: 'refused: the lease was wider than asked',
    expired: r.connected_at ? 'expired: no lease was started' : 'expired: nobody connected',
    withdrawn: 'withdrawn: browser sessions are off here now',
  }[r.status] || r.status;
  const history = browserHistory(r);
  return `<div class="bq-line${history ? ' has-history' : ''}" data-browser-request="${esc(r.id)}">${BROWSER_ICON}<code>${esc(r.allow)}</code><span>${more > 0 ? `+${more} · ` : ''}${esc(text)}</span>${history ? `<span class="bq-history">${history}</span>` : ''}</div>`;
}

// The steps of native's console (`slicc lease listen` 1.92.1 or later; the slicc-cli README's
// "The waiting terminal's console"), in its order and words, which its title line shows as
// `Browser ─ Link ─ Trust ─ Request ─ Access`: the browser is chosen in the terminal, the card
// links it, the terminal trusts the thread and approves each request, then the agent has access.
const BROWSER_STEPS = ['Browser', 'Link', 'Trust', 'Request', 'Access'];
const SLICC_NATIVE = '1.92.1';
/** The console's steps as its line does, step `at` (0 to 4) the one it is on. */
const browserFlow = (at) => `<ol class="bq-flow" aria-label="Steps">${BROWSER_STEPS.map((name, i) => {
  const st = (i < at && 'done') || (i === at && 'now') || 'later';
  return `<li class="${st}"${st === 'now' ? ' aria-current="step"' : ''}><span aria-hidden="true">${{ done: '✓', now: '●', later: '○' }[st]}</span>${name}</li>`;
}).join('')}</ol>`;
/** What to do now, and where: in the viewer's terminal, or here, on the card. */
const browserDo = (here, title, detail = '') => `<div class="bq-do"><div class="bq-where">${here ? 'Here' : 'In your terminal'}</div><div class="bq-t">${title}</div>${detail ? `<div class="bq-d">${detail}</div>` : ''}</div>`;

/** Browser request `r`'s card in thread `key`. */
function browserCard(key, r) {
  if (!['pending', 'reading'].includes(r.status)) return browserLine(r);
  // As staffLease allows it: staff who may work the thread, not viewing as someone else.
  const works = canSide(key) && canWork(key) && Boolean(state.cache.get(key)?.data?.may_connect);
  const live = browserLive.get(key)?.request === r.id ? browserLive.get(key) : {};
  const mine = r.operator ? r.operator.id === viewerId() : Boolean(live.view);
  const { view } = live;
  const off = browserBusy.has(key) ? ' disabled' : '';
  const btn = (act, label, cls = '') => `<button type="button"${cls ? ` class="${cls}"` : ''} data-browser-act="${act}"${off}>${label}</button>`;
  const deny = works && r.status === 'pending' ? btn('deny', 'Deny') : '';
  const shell = (tone, title, chip, body, note, acts) => `<div class="tq bq ${tone}" data-browser-request="${esc(r.id)}"><div class="tq-head">${BROWSER_ICON}<span>${title}</span>${chip}</div>${body}${live.error ? `<p class="bq-bad">${esc(live.error)}</p>` : ''}<div class="tq-foot"><span class="tq-note">${note}</span>${acts ? `<span class="acts">${acts}</span>` : ''}</div></div>`;
  const asked = { sites: browserSites(r), can: browserCan(r.can) };
  const reads = asked.can.length === 1;
  const asks = `<b>${AGENT_NAME}</b> asks to ${reads ? 'read a page in' : 'use'} ${mine || !r.operator ? 'your' : 'a'} browser`;
  const scope = browserScope(asked.sites, asked.can, `up to ${browserTime(r.ttl_seconds)}`);
  const why = `<p class="tq-why">${esc(r.reason)}</p>`;
  // Running: so in D1, or the viewer's job is active already. The viewer's own job says what
  // native granted and until when (the terminal may extend it), else D1 does, as it last heard.
  const active = mine && view?.phase === 'active' && view.expires ? view : null;
  const until = active ? active.expires : (r.status === 'reading' && Date.parse(r.expires_at)) || null;
  if (until) {
    let granted = r.granted ? { sites: r.granted.sites.map((x) => x.url), can: browserCan(r.granted.can) } : asked;
    if (active) granted = { sites: viewSites(active), can: browserCan(active.can) };
    const only = granted.can.length === 1;
    let note = `In ${esc(whose(r.operator))} browser. Only they, or the admin team, can end it.`;
    if (mine) note = `${only ? 'Navigation and visible text only. No clicks or forms.' : 'Only what is granted here.'} In your terminal, <kbd>e</kbd> or <kbd>E</kbd> adds time, <kbd>s</kbd> changes access, <kbd>y</kbd> or <kbd>n</kbd> answers when the agent asks for more, and <kbd>r</kbd> <kbd>r</kbd> ends it.`;
    else if (r.may_end) note = `In ${esc(whose(r.operator))} browser. You can end it, as the admin team.`;
    const when = r.approved_at ? `approved ${clockTime(r.approved_at)} · until ${clockTime(until)}` : `until ${clockTime(until)}`;
    const title = `<b>${AGENT_NAME}</b> is ${only ? 'reading in' : 'using'} ${mine ? 'your' : 'a'} browser`;
    // The terminal's word for this step, as its console says it.
    const chip = browserChip('positive', `Active · ${mmss(until - Date.now())} left`, until, 'Active');
    // End now: its operator's or the admin team's, recorded with who ended it (`revoke`); the
    // operator's own enrollment ends it too, while the inbox has not recorded it running yet.
    let end = '';
    if (r.may_end) end = btn('revoke', 'End now', 'end');
    else if (mine && view?.session) end = btn('end', 'End now', 'end');
    const history = browserHistory(r);
    setTimeout(browserTick, 0);
    const flow = active && view.session ? browserFlow(4) : '';
    return shell('reading', title, chip, `${flow}${browserScope(granted.sites, granted.can, when, asked)}${history ? `<p class="bq-history">${history}</p>` : ''}`, note, end);
  }
  if (r.operator && !mine) {
    const name = r.operator.name || 'A colleague';
    return shell('pending', asks, browserChip('info', r.connected_at ? `${name}'s terminal is linked` : `${name} is connecting`), scope + why, 'Only they see the steps.', deny);
  }
  const cancel = btn('end', 'Cancel', 'quiet');
  // The viewer's own terminal, a step of its console at a time (`BROWSER_STEPS`): the chip says
  // whose move it is, in the console's words (your turn, waiting, active), and each step where.
  if (mine && view?.session && !view.pinned) {
    // Browser and Link: the terminal chooses the browser first, then shows the broker
    // fingerprint and checks every few seconds until the card links it; nothing to press there.
    const copied = Boolean(live.copied);
    const left = live.since ? ` · ${mmss(live.since + 5 * 60000 - Date.now())} to link` : '';
    const typed = browserTyped.get(r.id) || '';
    const command = `<div class="bq-cmd"><code>${esc(view.command)}</code>${btn('copy', copied ? 'Copied' : 'Copy', copied ? '' : 'grant')}</div>`;
    const field = `<div class="bq-field"><input data-browser-fp aria-label="Broker fingerprint" autocomplete="off" spellcheck="false" maxlength="64" value="${esc(typed)}"${off}>${btn('link', 'Link terminal', copied ? 'grant' : '')}</div>`;
    const steps = `${browserFlow(copied ? 1 : 0)}
      ${browserDo(false, 'Run this, then choose the browser in the terminal', `With ${SLICC_LINK} ${SLICC_NATIVE} or later. Leave it running.${command}`)}
      ${browserDo(true, 'Paste the broker fingerprint it shows, and choose Link terminal', `<kbd>y</kbd> copies it there. The terminal says YOUR AGENT while it waits for this card, and moves on by itself once linked: nothing else to press there.${field}`)}`;
    const again = live.error ? btn('restart', 'Start over', 'grant') : '';
    return shell('pending', 'Connect your browser', browserChip('notice', `Your turn${left}`), steps, 'With <code>--plain</code> or <code>--headless</code>, type CONNECT in the terminal once linked.', `${cancel}${again}`);
  }
  if (mine && view?.session && view.phase === 'connecting') {
    const steps = `${browserFlow(2)}${browserDo(false, 'Is this the thread you linked?', `Press <kbd>o</kbd> only if the requester fingerprint it shows is exactly <code class="bq-fp">${esc(view.fingerprint)}</code>, or <kbd>r</kbd> to also remember it. <kbd>d</kbd> disconnects. A remembered thread skips this. Trusting it approves nothing.`)}`;
    return shell('pending', 'Connect your browser', browserChip('notice', 'Your turn · in your terminal'), steps, 'Updates when your terminal answers.', cancel);
  }
  if (mine && view?.session && view.phase === 'pending') {
    // What the agent's lease asks for, as the terminal shows it for approval.
    const sites = viewSites(view);
    const offer = sites.length ? browserScope(sites, browserCan(view.can), browserTime(view.ttlSeconds)) : scope;
    return shell('pending', asks, browserChip('notice', 'Your turn · in your terminal'), browserFlow(3) + offer, 'Your terminal shows the same sites, scopes and time: <kbd>space</kbd> leaves one out, <kbd>a</kbd> approves the rest, <kbd>d</kbd> denies. Nothing is read until you approve it there.', deny);
  }
  if (mine && view?.session) {
    return shell('pending', asks, browserChip('info', 'Waiting for the agent'), browserFlow(3) + scope + why, `Nothing to do yet: the agent starts the lease, then you approve it in your terminal. Open for ${timeLeft(r.deadline)}.`, `${deny}${btn('end', 'Disconnect', 'quiet')}`);
  }
  // Asked: nobody connects yet, or the viewer's terminal went away.
  const { gone } = live;
  const connectBtn = works ? btn('enroll', gone ? 'Connect again' : 'Connect my browser', 'grant') : '';
  let note = gone ? 'Nothing was read. To go on, choose Connect again and run the new command.' : `Open for ${timeLeft(r.deadline)}. Nothing is read until you approve it in your terminal.`;
  if (!works && canSide(key)) note = canWork(key) ? 'Only staff who work this thread, as themselves, can connect a browser.' : onlyTeam('connect a browser');
  else if (!works) note = '';
  return shell('pending', asks, gone ? browserChip('negative', 'Terminal disconnected') : browserChip('info', 'Asked'), scope + why, esc(note), `${deny}${connectBtn}`);
}

/** The cards of the browser requests asked in answer to sidebar message `m` of `run`. */
function browserCards(key, run, m) {
  const list = state.cache.get(key)?.data?.browser_requests || [];
  if (!list.length) return [];
  let asked = null;
  if (m.role === 'agent') asked = m.reply_to;
  else if (!run.some((x) => x.reply_to === m.id)) asked = m.id;
  const mine = asked ? list.filter((r) => r.sidebar === asked) : [];
  // The viewer's enrollment after a reload: asked once, then followed.
  for (const r of mine) {
    if (r.operator?.id === viewerId() && ['pending', 'reading'].includes(r.status) && !browserLive.has(key)) {
      browserLive.set(key, { request: r.id });
      setTimeout(() => browserAct(key, r.id, 'status', { quiet: true }), 0);
    }
  }
  return mine.map((r) => browserCard(key, r));
}

/** Asks again in two seconds how the viewer's enrollment for an open request stands. */
function browserWatch(key) {
  clearTimeout(browserPolls.get(key));
  browserPolls.delete(key);
  const live = browserLive.get(key);
  const r = (state.cache.get(key)?.data?.browser_requests || []).find((x) => x.id === live?.request);
  if (!live?.view || !r || !['pending', 'reading'].includes(r.status)) return;
  browserPolls.set(key, setTimeout(() => {
    browserPolls.delete(key);
    if (document.visibilityState === 'visible') browserAct(key, r.id, 'status', { quiet: true });
    else browserWatch(key);
  }, 2000));
}

/** Action `action` of the card of request `id` of thread `key` (POST /api/agent/lease). */
async function browserAct(key, id, action, { quiet = false } = {}) {
  if (!key || (browserBusy.has(key) && !quiet)) return;
  const live = browserLive.get(key)?.request === id ? browserLive.get(key) : { request: id };
  const fingerprint = action === 'link' ? (browserTyped.get(id) || '').trim() : undefined;
  if (!quiet) { browserBusy.add(key); showSide(key); }
  const res = await request('POST', '/api/agent/lease', {
    thread: key, action, request: id, session: live.view?.session, ...(fingerprint === undefined ? {} : { fingerprint }),
  }).catch(() => null);
  if (!quiet) browserBusy.delete(key);
  const before = JSON.stringify(browserLive.get(key) || null);
  const next = { ...live, error: null };
  const data = state.cache.get(key)?.data;
  if (res?.ok && action === 'deny') {
    browserLive.delete(key);
    const r = res.data?.request;
    if (data && r) data.browser_requests = (data.browser_requests || []).map((x) => (x.id === r.id ? r : x));
    const said = res.data?.message;
    if (data && said && !(data.sidebar || []).some((m) => m.id === said.id)) {
      data.sidebar = [...(data.sidebar || []), said];
      const entry = state.agents.get(key) || { turn: null, latest: null, timer: null };
      entry.asked = { id: said.id, at: said.at };
      state.agents.set(key, entry);
      loadAgent(key);
    }
  } else if (action === 'revoke' && (res?.ok || res?.status === 409)) {
    // Ended (or ended already): the request as it is now. Its lease, and the viewer's own
    // enrollment where it was theirs, ended with it.
    const r = res.data?.request;
    if (data && r) data.browser_requests = (data.browser_requests || []).map((x) => (x.id === r.id ? r : x));
    browserLive.set(key, { request: id });
    if (!res.ok) toast(`${res.data?.error || 'This browser session is not running any more.'}`);
  } else if (res?.ok && action === 'end') {
    browserLive.set(key, { request: id });
    // Its lease ends with the enrollment: done at once, as the Worker records it.
    if (data) data.browser_requests = (data.browser_requests || []).map((x) => (x.id === id && x.status === 'reading' ? { ...x, status: 'done', expires_at: new Date().toISOString() } : x));
  } else if (res?.ok) {
    const view = res.data || {};
    if (view.session) {
      Object.assign(next, { view, gone: false }, action === 'enroll' ? { since: Date.now(), copied: false } : {});
    } else {
      Object.assign(next, { view: null, gone: Boolean(live.view) });
    }
    browserLive.set(key, next);
  } else if (res?.status === 404 && action !== 'deny' && action !== 'revoke') {
    browserLive.set(key, { ...next, view: null, gone: Boolean(live.view) });
  } else if (res?.status === 503 || res?.data?.busy) {
    // Transient: the next check tries again.
    browserLive.set(key, { ...next, error: quiet ? live.error : `${res?.data?.error || 'The inbox is busy.'} Trying again…` });
  } else {
    browserLive.set(key, { ...next, error: res?.data?.error || 'Could not reach the inbox.' });
  }
  if (!quiet || JSON.stringify(browserLive.get(key) || null) !== before) showSide(key);
  browserWatch(key);
}

/** A button of a browser request's card in thread `key`. */
async function browserClick(key, el) {
  const id = el.closest('[data-browser-request]')?.dataset.browserRequest;
  const act = el.dataset.browserAct;
  if (!id) return;
  if (act === 'copy') {
    const live = browserLive.get(key);
    navigator.clipboard.writeText(live?.view?.command || '').then(() => {
      live.copied = true;
      showSide(key);
    }, () => toast('Could not copy: select the command instead.'));
    return;
  }
  if (act === 'restart') {
    await browserAct(key, id, 'end');
    await browserAct(key, id, 'enroll');
    return;
  }
  await browserAct(key, id, act);
}

/** The fingerprint typed into a card, kept when the card is drawn again. */
function browserTyping(e) {
  const input = e.target.closest?.('[data-browser-fp]');
  if (input) browserTyped.set(input.closest('[data-browser-request]').dataset.browserRequest, input.value);
}

/** A reading's time left, each second, while a card shows one. */
let browserTicker = null;
function browserTick() {
  if (browserTicker) return;
  browserTicker = setInterval(() => {
    const shown = document.querySelectorAll('[data-browser-until]');
    for (const el of shown) el.textContent = `${el.dataset.browserLabel || 'Active'} · ${mmss(Number(el.dataset.browserUntil) - Date.now())} left`;
    if (!shown.length) { clearInterval(browserTicker); browserTicker = null; }
  }, 1000);
}

// Messages being released (`${thread}|${id}`), their button gone meanwhile.
const releasing = new Set();

/**
 * Lets the open thread's agent read message `id` (`${thread}|${id}`), which it withholds as a
 * possible prompt injection (POST /api/agent/release), once you confirm: the agent is told in the
 * sidebar, as your message, and answers there.
 */
async function releaseWithheld(id) {
  const key = state.open;
  const m = (state.cache.get(key)?.data?.messages || []).find((x) => `${x.thread}|${x.id}` === id);
  if (!key || !m?.withheld || m.withheld.released || releasing.has(id)) return;
  const yes = await confirmInPage(`Release this message to ${AGENT_NAME}?`, m.body, null, 'Release');
  if (!yes) return;
  releasing.add(id);
  repaint(key);
  // The version you were shown: a release is of that text only (an edit is checked again).
  const res = await request('POST', '/api/agent/release', { thread: key, message: m.id, edited: m.editedAt || null }).catch((e) => ({ ok: false, data: { error: e.message } }));
  releasing.delete(id);
  const data = state.cache.get(key)?.data;
  const released = res.ok && res.data?.released;
  if (data && released) {
    data.messages = data.messages.map((x) => (`${x.thread}|${x.id}` === id ? { ...x, withheld: { ...x.withheld, released } } : x));
  }
  // What you said to the agent by it, which it answers in the sidebar.
  const said = res.ok && res.data.message;
  if (data && said && !(data.sidebar || []).some((x) => x.id === said.id)) {
    data.sidebar = [...(data.sidebar || []), said];
    const entry = state.agents.get(key) || { turn: null, latest: null, timer: null };
    entry.asked = { id: said.id, at: said.at };
    state.agents.set(key, entry);
  }
  repaint(key);
  if (said) { loadAgent(key); enterSide(key); }
  if (!res.ok || res.data?.error) toast(`${res.data?.error || `The inbox answered ${res.status}`}.`);
}

/**
 * What a run of sidebar messages shows, one element each: its messages, each with the tools, the
 * commands and the scripts the agent asked for in answer to it, then the agent working on its answer, or that it answers once
 * it is done (`last`: the thread's latest run).
 */
function sideRun(key, run, last) {
  const working = sideWorking(key, run, last);
  const waiting = last && !working && run.at(-1).role === 'person' && !run.at(-1).failed;
  const doing = working ? [`<div class="sm agent working" aria-live="polite"><span class="face">${avatar(AGENT_NAME, '/icon-192.png')}</span>
    <div class="col"><div class="who"><b>${AGENT_NAME}</b></div><div class="bubble"><span class="spin" aria-hidden="true"></span>${esc(state.agents.get(key).side.text)}…</div></div></div>`] : [];
  const queued = waiting ? [`<div class="sc-wait">${AGENT_NAME} answers when it finishes the current task.</div>`] : [];
  return [...run.flatMap((m) => [sideMessage(key, m), ...toolCards(key, run, m), ...browserCards(key, run, m), ...bashSideCards(key, run, m)]), ...doing, ...queued];
}

/**
 * A run of sidebar messages in the feed: one line that says who talked to the agent. It
 * unfolds the run where it is, or, on a wide screen, shows it in the panel beside the thread.
 * `last`: the thread's latest run, where the agent is seen working on an answer; `trailing`:
 * after the thread's latest message too, so that the sidebar goes on with it.
 */
function sideGroup(key, run, { last, trailing }) {
  if (!run.length) {
    // Sidebar mode, with nothing said since the thread's latest message: where it will show.
    return `<div class="sidechat open live blank"><div class="sc-body"><div class="sc-wait">${SIDE_ICON}Only your team sees this conversation. It is never posted.</div></div></div>`;
  }
  const id = run[0].id;
  const paneled = sidePaneled(key);
  const joined = paneled && side.joined === id;
  const live = trailing && sideInline(key);
  const open = !side.wide && (live || side.open.has(id));
  const working = sideWorking(key, run, last);
  const n = run.length;
  const who = sidePeople(run);
  const people = [...new Map(run.filter((m) => m.role === 'person').map((m) => [m.by?.name, m.by])).values()].slice(0, 2);
  const faces = `${people.map((p) => avatar(p?.name || '?', faceOf(p?.name))).join('')}${avatar(AGENT_NAME, '/icon-192.png')}`;
  // Only the agent's follow-ups (src/sidebar.js addSidebarFollowup), after the thread moved on.
  const followup = !working && run.every((m) => m.role === 'agent');
  let what = working ? `${esc(who)} ${who === 'You' ? 'are' : 'is'} in a sidebar conversation with <b>${AGENT_NAME}</b>`
    : `${esc(who)} had a sidebar conversation with <b>${AGENT_NAME}</b>`;
  if (followup) what = `<b>${AGENT_NAME}</b> followed up with ${esc(sideTo(key, run))} in the sidebar`;
  const meta = `${n} ${n === 1 ? 'message' : 'messages'}, ${clock(run.at(-1).at)}, not posted`;
  // Folded, with an answer to you in it that you have not seen: the list's purple badge here too.
  const fresh = open || paneled ? 0 : run.filter(unseenByMe).length;
  const badge = fresh ? `<b class="sidebadge" title="${esc(sideTitle(fresh))}">New</b>` : '';
  // Not to be continued (you view as someone else, its agent is off): why, where the button was.
  const off = live ? null : sideOff(key);
  let more = '';
  if (!live) {
    more = off ? `<div class="sc-foot"><span class="sc-wait">${esc(off)}</span></div>`
      : `<div class="sc-foot"><button type="button" class="sc-continue" data-side-enter>${SIDE_ICON}Continue in the sidebar</button></div>`;
  }
  const body = open ? `<div class="sc-body">${sideRun(key, run, last).join('')}${more}</div>` : '';
  // What the line opens: its run under it, or the panel, which has every run.
  const shows = side.wide ? `aria-expanded="${paneled}" aria-controls="side"` : `aria-expanded="${open}"`;
  return `<div class="sidechat ${open ? 'open' : ''} ${live ? 'live' : ''} ${paneled ? 'paneled' : ''} ${working ? 'working' : ''}${fresh ? ' fresh' : ''}${joined ? ' joined' : ''}${joined && side.emerging ? ' emerging' : ''}" data-side="${esc(id)}">
    <button type="button" class="sc-head" data-side-toggle="${esc(id)}" ${shows}${live ? ' aria-disabled="true"' : ''}>
      <span class="faces">${faces}</span><span class="sc-what">${what}</span><span class="sc-meta">${badge}${working ? '<span class="spin" aria-hidden="true"></span>' : ''}${esc(meta)}${live ? '' : '<span class="chev s2-chevron right" aria-hidden="true"></span>'}</span>
    </button>${body}</div>`;
}

/**
 * Whether conversation `where` (`{ run, trailing }`, as openThread found it) of thread `key`
 * shows now: in the panel beside the thread, or unfolded in it.
 */
const sideRunShown = (key, { run, trailing }) => sidePaneled(key)
  || (!side.wide && (side.open.has(run[0].id) || (trailing && sideInline(key))));

/** The conversation of the open thread `key` that has sidebar message `id`, as last drawn. */
function sideRunOf(key, id) {
  const runs = side.runs?.key === key ? side.runs.runs : [];
  return (id && runs.find(({ run }) => run.some((m) => m.id === id))) || null;
}

/** Whether `m` is the agent's answer to you that you have not seen (the purple badge). */
const unseenByMe = (m) => m.role === 'agent' && m.unseen && m.to === state.me?.id && !sideSeen.has(m.id);

/**
 * Where you left off in sidebar conversation `run`, as ids of its messages: `from`, the last
 * thing you said before the first of the agent's answers to you that you have not seen (or the
 * last thing you said, all of them seen), else that answer; `unseen`, that answer. Both null in a
 * conversation you neither talked in nor have an answer waiting in.
 */
function sideResume(run) {
  const i = run.findIndex(unseenByMe);
  const before = i < 0 ? run : run.slice(0, i);
  const said = before.findLast((m) => m.role === 'person' && m.by?.id === state.me?.id);
  const unseen = i < 0 ? null : run[i].id;
  return { from: said?.id ?? unseen, unseen };
}

/**
 * You have seen the answers to you in the sidebar conversations of the open thread `key` that
 * show now (`runs`, as openThread found them): all of them in the panel beside the thread, the
 * unfolded ones in it. Only on screen, and not while you view as someone else. The list's purple
 * badge goes at once; the API keeps it (POST /api/agent/sidebar/seen), and your other tabs hear.
 */
function seeSide(key, runs) {
  if (hidden() || state.as || state.data?.me?.readonly) return;
  const ids = runs.filter((where) => sideRunShown(key, where)).flatMap(({ run }) => run.filter(unseenByMe).map((m) => m.id));
  if (!ids.length) return;
  for (const id of ids) sideSeen.add(id);
  request('POST', '/api/agent/sidebar/seen', { thread: key, ids }).then((res) => {
    if (!res.ok) throw new Error(res.status);
  }).catch(() => {
    // Not kept: the badge comes back, to be seen again.
    for (const id of ids) sideSeen.delete(id);
    render();
  });
  render();
}

/** The reply box in sidebar mode: to the agent, in purple, saying where it goes, with ✕ Exit. */
function sideComposer(key, thread) {
  const where = PLATFORM[thread.source] || 'the channel';
  return `<div class="composer sidebar" role="group" aria-label="Sidebar with ${AGENT_NAME}">
    <div class="side-bar"><span class="face">${avatar(AGENT_NAME, '/icon-192.png')}${SIDE_ICON}</span>
      <span class="side-what"><b>Sidebar with ${AGENT_NAME}</b><small>${esc(sideAudience(key, where))}</small></span>
      <button type="button" class="side-exit" data-side-exit title="Exit sidebar (Esc)">✕ Exit sidebar</button></div>
    <textarea id="side-reply" rows="1" aria-label="Message to ${AGENT_NAME}, not posted"></textarea>
    <button class="send ask" id="side-send" type="button">Ask</button>${LINES}</div>`;
}

/** The panel's top: whom you talk to and who sees it, with ✕ to close it. */
function sidePanelHead(key, thread) {
  const where = PLATFORM[thread.source] || 'the channel';
  return `<div class="sp-head"><span class="face">${avatar(AGENT_NAME, '/icon-192.png')}${SIDE_ICON}</span>
    <span class="side-what"><b>Sidebar with ${AGENT_NAME}</b><small>${esc(sideAudience(key, where))}</small></span>
    <button type="button" class="sp-close" data-side-exit title="Close the sidebar (Esc)" aria-label="Close the sidebar"><span class="s2-cross" aria-hidden="true"></span></button></div>`;
}

/**
 * The panel's feed, one element each: every sidebar conversation of the thread, oldest first,
 * each under when it started (`runs`: `{ run, last }`, as openThread found them between the
 * thread's messages).
 */
function sidePanelItems(key, runs) {
  if (!runs.length) {
    return [{ html: `<div class="sc-wait blank">${SIDE_ICON}Only your team sees this conversation. It is never posted.</div>` }];
  }
  return runs.flatMap(({ run, last }) => [
    `<div class="sp-when" data-run="${esc(run[0].id)}"><span>${esc(`${dayLabel(run[0].at)}, ${clock(run[0].at)}`)}</span></div>`,
    ...sideRun(key, run, last),
  ]).map((html) => ({ html }));
}

/** The panel's own box, to the agent: the thread keeps its reply box. */
function sidePanelBox(key) {
  // Not yours to ask now: why, where the box was.
  const off = sideOff(key);
  if (off) return `<div class="composer sidebar off" role="note"><p class="side-off">${esc(off)}</p></div>`;
  return `<div class="composer sidebar" role="group" aria-label="Message to ${AGENT_NAME}">
    <textarea id="side-reply" rows="1" aria-label="Message to ${AGENT_NAME}, not posted"></textarea>
    <button class="send ask" id="side-send" type="button">Ask</button></div>`;
}

/** The panel goes, with what it showed. Into the line it is joined to, or out to the edge, as
 * you leave the sidebar (`side.motion`) and the thread stays open; out to the edge, quicker
 * (--side-leave), as another thread opens or the thread closes; at once otherwise. */
function hideSidePanel() {
  const panel = $('side');
  if (!panel || panel.hidden) return;
  const away = panel.__key !== state.open;
  // Going already, it goes on: the thread is shown again as it does. Left for another thread
  // while it went back into its line, it slides out from where it is, quicker.
  if (sideMotion.raf && sideMotion.to === 0 && !(away && !sideMotion.leaving)) return;
  if (away && !REDUCED_MOTION.matches) {
    // The line it was joined to is the thread's that goes: the panel slides, joined to none.
    side.joined = null;
    bridgeStill();
    // Nothing in it is for the thread that opens: its box is not that thread's (wireSide).
    panel.inert = true;
    sideMotion.mode = 'slide';
    moveSide(0, { animate: true, leave: true });
    return;
  }
  if (!away && side.motion) {
    moveSide(0, { animate: true });
    return;
  }
  goneSidePanel();
}

/** The panel gone now, and its motion with it. */
function goneSidePanel() {
  const panel = $('side');
  const main = panel.parentElement;
  cancelAnimationFrame(sideMotion.raf);
  Object.assign(sideMotion, {
    p: 0, to: 0, raf: 0, leaving: false,
  });
  panel.hidden = true;
  panel.inert = false;
  panel.replaceChildren();
  panel.__key = null;
  panel.style.removeProperty('--side-in');
  main.style.removeProperty('--side-open');
  main.classList.remove('siding', 'side-sliding', 'side-veiled');
  side.joined = null;
  bridgeStill();
  $('side-join').hidden = true;
}

// ---------------------------------------------------------------- the panel's motion
// The panel comes out of the line that was picked (`side.joined`), and goes back into it: the
// line reaches across to the content area's edge as the thread gives up the panel's room, then
// the panel grows from it up and down to the column's height, and what is in it fades in.
// Without that line in sight it slides in from the edge instead. Open, the line stays joined to
// it. `p` goes from 0 (gone) to 1 (open) in --side-motion; `mode` is 'join' or 'slide', picked
// as it sets out from either end. In spectrum-inbox.css, "How it comes and goes". `leaving`:
// it slides out quicker (--side-leave) now, as another thread opens.
const sideMotion = {
  p: 0, to: 0, raf: 0, mode: 'slide', leaving: false,
};
// A line joined to the panel while it is open (joinLine): once it is in sight, it comes out of the
// panel, right to left, then the inner corners round off. `p` from 0 to 1, 1 when it is not moving;
// `waiting` until the line is in sight, all of it.
const sideBridge = { p: 1, raf: 0, waiting: false };
/** The bridge from the line to the panel at rest, all there. */
function bridgeStill() {
  cancelAnimationFrame(sideBridge.raf);
  Object.assign(sideBridge, { p: 1, raf: 0, waiting: false });
  side.emerging = false;
  for (const el of document.querySelectorAll('#pane .sidechat.emerging')) {
    el.classList.remove('emerging');
    el.style.removeProperty('clip-path');
  }
}
// Where the line is all out of the panel, and the corners where it meets it start to round.
const BRIDGE_ACROSS = 0.7;
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2);
const lerp = (a, b, t) => a + (b - a) * t;
// Where the phases of a join end: the line across, the panel grown, its content in.
const JOIN_ACROSS = 0.45;
const JOIN_GROWN = 0.85;

/** The line of conversation `run` in the thread, and the thread's scroller, or null. */
function sideLine(run) {
  const scroller = $('pane').querySelector(':scope > .scroller');
  const el = run && scroller?.querySelector(`.sidechat[data-side="${CSS.escape(run)}"]`);
  return el ? { el, scroller } : null;
}

/** Whether the line of conversation `run` is in sight in the thread, all of it. */
function sideLineInSight(run) {
  const line = sideLine(run);
  if (!line) return false;
  const l = line.el.getBoundingClientRect();
  const s = line.scroller.getBoundingClientRect();
  return l.height > 0 && l.top >= s.top && l.bottom <= s.bottom;
}

/**
 * The panel's motion towards `to` (0 or 1): over --side-motion if `animate`, else at once; over
 * --side-leave, sliding, if `leave` (another thread opens).
 */
function moveSide(to, { animate, leave = false }) {
  const m = sideMotion;
  cancelAnimationFrame(m.raf);
  m.raf = 0;
  m.to = to;
  m.leaving = leave;
  const main = document.querySelector('main');
  // Setting out from either end: from the joined line where it is in sight.
  if (leave) m.mode = 'slide';
  else if (m.p === 0 || m.p === 1) m.mode = sideLineInSight(side.joined) ? 'join' : 'slide';
  else if (m.mode === 'join' && !sideLine(side.joined)) m.mode = 'slide';
  const ms = parseFloat(getComputedStyle(main).getPropertyValue(leave ? '--side-leave' : '--side-motion')) || 0;
  const dur = animate && !REDUCED_MOTION.matches ? ms * Math.abs(to - m.p) : 0;
  if (!dur) {
    m.p = to;
    if (to === 0) goneSidePanel();
    else drawSide();
    return;
  }
  const from = m.p;
  const t0 = performance.now();
  const step = (now) => {
    const k = clamp01((now - t0) / dur);
    m.p = lerp(from, to, k);
    drawSide();
    if (k < 1) m.raf = requestAnimationFrame(step);
    else {
      m.raf = 0;
      if (to === 0) goneSidePanel();
    }
  };
  m.raf = requestAnimationFrame(step);
}

/** The panel and its room where its motion is now, and the line joined to it. */
function drawSide() {
  const { p, mode } = sideMotion;
  const main = document.querySelector('main');
  const panel = $('side');
  const join = mode === 'join';
  const open = join ? easeInOut(clamp01(p / JOIN_ACROSS)) : easeInOut(p);
  const veiled = join && p < JOIN_GROWN;
  if (p === 1) {
    main.style.removeProperty('--side-open');
    panel.style.removeProperty('--side-in');
  } else {
    main.style.setProperty('--side-open', open.toFixed(4));
    panel.style.setProperty('--side-in', (join ? clamp01((p - JOIN_GROWN) / (1 - JOIN_GROWN)) : 1).toFixed(4));
  }
  main.classList.toggle('side-sliding', !join && p < 1);
  main.classList.toggle('side-veiled', veiled);
  drawJoin();
}

/**
 * The line joined to the panel (`#side-join`, an outline over the two): while the panel grows
 * from it, the line and the panel as one shape; open, the bridge from the line to the panel,
 * with a rounded inner corner on either side, and the panel's edge open where the line meets
 * it. Only the part of the bridge where the thread scrolls shows, as only that of the line does.
 */
function drawJoin() {
  const box = $('side-join');
  const panel = $('side');
  const { p, mode } = sideMotion;
  if (sideBridge.waiting && p === 1 && sideLineInSight(side.joined)) bridgeAcross();
  const line = !panel.hidden && p > 0 && (mode === 'join' || p === 1) && sideLine(side.joined);
  const l = line && line.el.getBoundingClientRect();
  const s = line && sideScrolls(line.scroller);
  if (!line || !l.height || l.bottom <= s.top || l.top >= s.bottom) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const main = document.querySelector('main').getBoundingClientRect();
  const pane = $('pane').getBoundingClientRect();
  const sp = panel.getBoundingClientRect();
  const path = box.querySelector('path');
  const css = getComputedStyle(line.el);
  const bw = parseFloat(getComputedStyle(path).strokeWidth) || parseFloat(css.borderTopWidth) || 2;
  const r = parseFloat(css.borderTopRightRadius) || 0;
  // Its box: the thread's column and the panel's, in which everything below is measured.
  const ox = pane.left;
  const oy = Math.min(pane.top, sp.top);
  const w = sp.right - ox;
  const h = Math.max(pane.bottom, sp.bottom) - oy;
  Object.assign(box.style, {
    left: `${ox - main.left}px`, top: `${oy - main.top}px`, width: `${w}px`, height: `${h}px`,
  });
  const f = (x) => x.toFixed(2);
  // The outline runs on the middle of the line's border, and of the panel's.
  const x0 = l.right - ox - r;
  const lt = l.top - oy + bw / 2;
  const lb = l.bottom - oy - bw / 2;
  const jx = sp.left - ox + bw / 2;
  const far = w + bw * 2;
  // Where the line meets the panel: the part of it in sight, with an inner corner only where
  // there is room for one in sight too.
  const t = (l.top >= s.top ? l.top + bw / 2 : s.top) - oy;
  const b = (l.bottom <= s.bottom ? l.bottom - bw / 2 : s.bottom) - oy;
  const roomT = Math.max(0, l.top - s.top);
  const roomB = Math.max(0, s.bottom - l.bottom);
  let d;
  const across = mode === 'join' && p < JOIN_ACROSS ? easeInOut(p / JOIN_ACROSS) : null;
  // Joined while the panel is open: the line comes out of the panel, its left edge going from
  // the panel's to its own (the line itself `emerging` until then, shown only where it is out).
  const emerge = across === null && sideBridge.p < BRIDGE_ACROSS
    ? easeInOut(sideBridge.p / BRIDGE_ACROSS) : null;
  side.emerging = emerge !== null;
  line.el.classList.toggle('emerging', emerge !== null);
  if (emerge === null) line.el.style.removeProperty('clip-path');
  if (across !== null) {
    // The line reaching across, its right corners squaring as they get to the content's edge.
    const rr = Math.max(0, lerp(r - bw / 2, 0, across));
    const xe = lerp(l.right - ox - bw / 2, far, across);
    d = `M${f(x0)},${f(lt)}L${f(xe - rr)},${f(lt)}A${f(rr)},${f(rr)} 0 0 1 ${f(xe)},${f(lt + rr)}`
      + `L${f(xe)},${f(lb - rr)}A${f(rr)},${f(rr)} 0 0 1 ${f(xe - rr)},${f(lb)}L${f(x0)},${f(lb)}`;
  } else {
    // The panel grown from the line, or all grown: one outline, open at the line's left, which
    // the line draws itself. Its top and bottom reach past the box, which clips them.
    const grown = mode === 'join' && p < JOIN_GROWN ? easeInOut((p - JOIN_ACROSS) / (JOIN_GROWN - JOIN_ACROSS)) : 1;
    const pt = lerp(t, -bw * 2, grown);
    const pb = lerp(b, h + bw * 2, grown);
    // Joined while it was open, the inner corners round off once the line has reached it.
    const round = sideBridge.p < 1 ? easeInOut(clamp01((sideBridge.p - BRIDGE_ACROSS) / (1 - BRIDGE_ACROSS))) : 1;
    const ft = Math.min(r, t - pt, roomT) * round;
    const fb = Math.min(r, pb - b, roomB) * round;
    // Coming out of the panel, the line's left edge is drawn here too, with its corners.
    const xe = emerge === null ? x0 : lerp(jx, l.left - ox + bw / 2, emerge);
    const rr = emerge === null ? 0 : Math.max(0, Math.min(r - bw / 2, (jx - xe) / 2, (lb - lt) / 2));
    d = `M${f(xe + rr)},${f(lt)}L${f(jx - ft)},${f(lt)}L${f(jx - ft)},${f(t)}A${f(ft)},${f(ft)} 0 0 0 ${f(jx)},${f(t - ft)}`
      + `L${f(jx)},${f(pt)}L${f(far)},${f(pt)}L${f(far)},${f(pb)}L${f(jx)},${f(pb)}`
      + `L${f(jx)},${f(b + fb)}A${f(fb)},${f(fb)} 0 0 0 ${f(jx - fb)},${f(b)}L${f(jx - fb)},${f(lb)}L${f(xe + rr)},${f(lb)}`;
    if (emerge !== null) {
      d += `A${f(rr)},${f(rr)} 0 0 1 ${f(xe)},${f(lb - rr)}L${f(xe)},${f(lt + rr)}A${f(rr)},${f(rr)} 0 0 1 ${f(xe + rr)},${f(lt)}Z`;
      line.el.style.setProperty('clip-path', `inset(0px 0px 0px ${f(Math.max(0, xe + ox - l.left + rr))}px)`);
    }
  }
  path.setAttribute('d', d);
  // In the thread's column only where it scrolls; in the panel's, all of it while the panel is
  // veiled, and its edge once it shows.
  const [inThread, inPanel] = box.querySelectorAll('rect');
  const px = sp.left - ox;
  const shows = mode !== 'join' || p >= JOIN_GROWN;
  const set = (el, x, y, width, height) => {
    el.setAttribute('x', f(x)); el.setAttribute('y', f(y));
    el.setAttribute('width', f(Math.max(0, width))); el.setAttribute('height', f(Math.max(0, height)));
  };
  set(inThread, 0, s.top - oy, px, s.bottom - s.top);
  set(inPanel, px, 0, shows ? bw : w - px, h);
}

/** Where the thread scrolls in sight: its scroller, under the day's divider stuck at its top. */
function sideScrolls(scroller) {
  const r = scroller.getBoundingClientRect();
  let top = r.top;
  for (const el of scroller.querySelectorAll('.day')) {
    const d = el.getBoundingClientRect();
    if (d.top <= r.top + 1 && d.bottom > top) top = d.bottom;
  }
  return { top, bottom: r.bottom };
}

/**
 * The panel, open, joined to the line of conversation `run` instead of the one it was joined to,
 * or none: you started a conversation in it, whose line showed in the thread. The line comes out
 * of the panel (`sideBridge`) once it is in sight: the thread scrolls to it, as it does to what
 * is new, or you do. Until then it is hidden (`emerging`, sideGroup).
 */
function joinLine(run) {
  side.joined = run;
  for (const el of $('pane').querySelectorAll('.sidechat.joined')) el.classList.remove('joined');
  bridgeStill();
  sideLine(run)?.el.classList.add('joined', ...(REDUCED_MOTION.matches ? [] : ['emerging']));
  if (!REDUCED_MOTION.matches) {
    Object.assign(sideBridge, { p: 0, waiting: true });
    side.emerging = true;
  }
  drawJoin();
}

/** The line, in sight now, coming out of the panel, over --side-motion. */
function bridgeAcross() {
  sideBridge.waiting = false;
  const dur = parseFloat(getComputedStyle(document.querySelector('main')).getPropertyValue('--side-motion')) || 0;
  const t0 = performance.now();
  const step = (now) => {
    sideBridge.p = dur ? clamp01((now - t0) / dur) : 1;
    drawJoin();
    sideBridge.raf = sideBridge.p < 1 ? requestAnimationFrame(step) : 0;
  };
  sideBridge.raf = requestAnimationFrame(step);
}

let joinFrame = 0;
/** The joined line again, once a frame at most: the thread scrolled, or something moved it. */
function queueJoin() {
  if (joinFrame || sideMotion.raf || sideBridge.raf) return;
  joinFrame = requestAnimationFrame(() => { joinFrame = 0; drawJoin(); });
}

/**
 * The panel beside the open thread `key` while you are in its sidebar on a wide screen: its
 * top, the thread's sidebar conversations and its box. Shown again, it is patched as the thread
 * is (renderPane), so the box keeps what is typed in it and the focus. As it opens, and as a
 * line is picked in the thread (`side.at`), it goes to where you left off in that conversation
 * (the latest one, opened from no line; sideResume): what you said last, with the answers you
 * have not seen under it. Else to the start of the picked conversation, or its latest message;
 * after that it stays at its latest message while you are there.
 */
function placeSidePanel(key, thread, runs) {
  const panel = $('side');
  if (!sidePaneled(key)) { hideSidePanel(); return; }
  if (panel.__key !== key) {
    panel.innerHTML = '<div class="scroller"><div class="sc-body"></div></div>';
    panel.__key = key;
    // Not yet where you left off: once it has a conversation to show.
    panel.__placed = false;
  }
  // Coming, or back while it was going: it moves as you enter the sidebar, else it is there.
  const coming = panel.hidden || sideMotion.to === 0;
  if (panel.hidden && !side.pulling) {
    sideMotion.p = 0;
    sideMotion.to = 0;
    document.querySelector('main').style.setProperty('--side-open', '0');
    panel.style.setProperty('--side-in', '0');
    panel.parentElement.classList.add('side-veiled');
  }
  panel.hidden = false;
  panel.inert = false;
  panel.parentElement.classList.add('siding');
  const scroller = panel.querySelector(':scope > .scroller');
  const atEnd = !scroller.firstElementChild.childElementCount || nearBottom(scroller);
  const part = (el, html, put) => {
    if ((el ? el.__html : '') === html) return;
    if (html) put(htmlNode(html)); else el.remove();
  };
  const head = panel.querySelector(':scope > .sp-head');
  part(head, sidePanelHead(key, thread), (node) => (head ? head.replaceWith(node) : panel.prepend(node)));
  patchItems(scroller.firstElementChild, sidePanelItems(key, runs));
  const box = panel.querySelector(':scope > .composer');
  part(box, sidePanelBox(key), (node) => (box ? box.replaceWith(node) : panel.append(node)));
  const picked = side.at && scroller.querySelector(`[data-run="${CSS.escape(side.at)}"]`);
  const pickedRun = picked && runs.find(({ run }) => run[0].id === side.at)?.run;
  side.at = null;
  const resumeRun = pickedRun || (!panel.__placed && runs.at(-1)?.run);
  if (runs.length) panel.__placed = true;
  const resumed = resumeRun && resumeAt(scroller, resumeRun);
  if (picked) {
    if (!resumed) scroller.scrollTop += picked.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    markFound(picked);
  } else if (!resumed && atEnd) scroller.scrollTop = scroller.scrollHeight;
  // What was just asked here: the panel is joined to its conversation's line, a new one too.
  const asked = side.asked && runs.find(({ run }) => run.some((m) => m.id === side.asked));
  side.asked = null;
  // Pulled out by its tab, it is where the tab is (pullSide).
  if (coming && side.pulling) drawSide();
  else if (coming) moveSide(1, { animate: side.motion });
  else if (asked && asked.run[0].id !== side.joined) joinLine(asked.run[0].id);
  else drawJoin();
}

/**
 * The panel's `scroller` at where you left off in its conversation `run` (sideResume): what you
 * said last at its top, or when it started if that is its first message; the answer you have
 * not seen at the top instead where it would start in the lower half. Whether there was such a
 * place.
 */
function resumeAt(scroller, run) {
  const { from, unseen } = sideResume(run);
  const at = (id) => (id ? scroller.querySelector(`[data-sm="${CSS.escape(id)}"]`) : null);
  const el = from === run[0].id ? scroller.querySelector(`[data-run="${CSS.escape(from)}"]`) : at(from);
  if (!el) return false;
  const top = scroller.getBoundingClientRect().top;
  const y = (node) => scroller.scrollTop + node.getBoundingClientRect().top - top;
  let to = y(el);
  const answer = at(unseen);
  if (answer && y(answer) > to + scroller.clientHeight / 2) to = y(answer);
  scroller.scrollTop = to;
  return true;
}

/** The open thread again, from what is known, with the sidebar as it stands now. */
function showSide(key) {
  return state.open === key && state.cache.get(key) ? openThread(key, { live: true, cached: true }) : null;
}

/**
 * Into the sidebar of the open thread `key`, its box focused. On a wide screen that is the
 * panel, at the conversation `at` (its first message's id) if one was picked, and anyone who
 * sees the thread may read there what was said, also where they cannot talk to the agent.
 */
async function enterSide(key = state.open, { at = null } = {}) {
  if (!key || !(canSide(key) || (side.wide && sideList(key).length))) return;
  const was = side.key;
  side.key = key;
  side.at = at;
  // The panel is joined to the line that opened it, or that was picked since; opened otherwise,
  // to none.
  if (at) { side.joined = at; bridgeStill(); } else if (was !== key) side.joined = null;
  side.motion = true;
  const shown = was !== key || at ? showSide(key) : null;
  side.motion = false;
  await shown;
  const box = $('side-reply');
  if (side.wide) {
    // The thread stays where it is: the conversation is beside it.
    (box || $('side').querySelector('[data-side-exit]'))?.focus({ preventScroll: true });
    return;
  }
  box?.focus();
  const scroller = $('pane').querySelector(':scope > .scroller');
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
}

/** Back to replying in the thread; what was typed in the sidebar stays for next time. */
function exitSide({ focus = true } = {}) {
  const key = side.key;
  if (!key) return;
  side.key = null;
  if (state.open === key) {
    side.motion = true;
    showSide(key);
    side.motion = false;
    if (focus) $('reply')?.focus();
  }
}

/** Wires the sidebar's box: Enter asks, Shift+Enter is a new line, Esc exits. */
function wireSide(key) {
  const box = $('side-reply');
  // The panel going as another thread opens has its thread's box, not this one's.
  if (!box || box.closest('[inert]')) return;
  box.value = side.typed.get(key) || '';
  growReply(box);
  box.oninput = () => { side.typed.set(key, box.value); growReply(box); };
  box.onkeydown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); exitSide(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !TOUCH_ONLY.matches) { e.preventDefault(); askSide(key); }
  };
  $('side-send').onclick = (e) => { e.preventDefault(); askSide(key); };
}

/**
 * Sends what is in the sidebar's box to the thread's agent: shown at once, and the agent asked
 * how it is doing until it has answered. A message the inbox did not take goes back into the box.
 */
async function askSide(key, said = null) {
  const box = $('side-reply');
  // `said`: a question asked for you (askAbout); what is typed in the box stays there.
  const text = (said ?? box?.value ?? '').trim();
  if (!text) return;
  if (said === null) {
    box.value = '';
    growReply(box);
    side.typed.delete(key);
  }
  const p = {
    thread: key, id: `pending-${crypto.randomUUID()}`, role: 'person', by: { id: state.me.id, name: state.me.name }, body: text, at: new Date().toISOString(), pending: true,
  };
  side.sending.push(p);
  if (sidePaneled(key)) side.asked = p.id;
  showSide(key);
  // What you just said, in the panel too, wherever it was scrolled to.
  const scroller = sidePaneled(key) && $('side').querySelector(':scope > .scroller');
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
  const res = await request('POST', '/api/agent/sidebar', { thread: key, text }).catch((e) => ({ ok: false, data: { error: e.message } }));
  side.sending = side.sending.filter((x) => x !== p);
  // The line joined to the panel, by its first message's id: what was on its way has its own now.
  if (side.joined === p.id) side.joined = res.ok ? res.data.message.id : null;
  if (!res.ok) {
    if (!side.typed.get(key)) side.typed.set(key, text);
    if (state.open === key && side.key === key && !$('side-reply')?.value) { $('side-reply').value = text; growReply($('side-reply')); }
    toast(`Could not send to ${AGENT_NAME}: ${res.data.error || `the inbox answered ${res.status}`}.`);
    showSide(key);
    return;
  }
  const sent = res.data.message;
  const data = state.cache.get(key)?.data;
  if (data && !(data.sidebar || []).some((m) => m.id === sent.id)) data.sidebar = [...(data.sidebar || []), sent];
  const entry = state.agents.get(key) || { turn: null, latest: null, timer: null };
  entry.asked = { id: sent.id, at: sent.at };
  state.agents.set(key, entry);
  showSide(key);
  loadAgent(key);
}

// ---------------------------------------------------------------- the agent's suggestions
// Bottom right of the thread's header: a colleague the thread agent suggested pulling in
// (`suggest_expert`) and its reason (GET /api/experts?suggested=1, src/experts.js), with more in
// a dropdown when it suggested several. Picking one mentions them in the reply box, as picking
// them after @ does; what is sent stays the person's to write. The expert finder's own ranking
// is not shown (docs/ARCHITECTURE.md, "Expert finder"): only whom an agent picked, for a reason.

function expertsHtml(key) {
  const list = state.experts.get(key);
  if (!list?.length) return '<div class="experts" id="experts" hidden></div>';
  const open = state.expertsOpen === key;
  const top = list[0];
  const more = list.length > 1 ? `<button class="more" data-experts-more aria-haspopup="listbox" aria-expanded="${open}" aria-label="More colleagues the agent suggests" title="More colleagues the agent suggests"><span class="s2-chevron" aria-hidden="true"></span></button>` : '';
  const rows = open ? `<ul class="expertlist s2-float" role="listbox" aria-label="Colleagues the agent suggests">${list.map((e, i) => `<li role="option" aria-selected="false"><button data-expert="${i}">${avatar(e.name, e.avatar)}<span><b>${esc(e.name)}</b><small>${esc(e.reasons.join(', '))}</small></span></button></li>`).join('')}</ul>` : '';
  return `<div class="experts" id="experts"><button class="top" data-expert="0" title="${esc(top.reasons.join(', '))}">${avatar(top.name, top.avatar)}<span>${esc(`Agent suggests ${top.name}`)}</span></button>${more}${rows}</div>`;
}

/** Puts the suggestions on screen without touching the rest of the header. */
function placeExperts(key) {
  if (state.open !== key) return;
  const was = $('experts');
  const list = was?.querySelector('.expertlist:not([hidden])');
  if (list && state.expertsOpen !== key) {
    // Closed: the dropdown fades out before the suggestions are drawn again without it.
    list.hidden = true;
    was.querySelector('[data-experts-more]')?.setAttribute('aria-expanded', 'false');
    afterFade(list, () => { if ($('experts') === was) placeExperts(key); });
    return;
  }
  const node = toNode(expertsHtml(key));
  const more = document.activeElement?.matches?.('#experts .more');
  was?.replaceWith(node);
  keepShown(was, node);
  if (more) node.querySelector('.more')?.focus();
  wireExperts(key);
}

/** Asks for the thread's suggestions, again only once there is something new in it. */
async function loadExperts(key) {
  if (state.expertsOpen && state.expertsOpen !== key) state.expertsOpen = null;
  wireExperts(key);
  if (state.experts.has(key) && state.expertsAt.get(key) === threadRow(key)?.last_at) return;
  let res;
  try {
    res = await get(`/api/experts?thread=${encodeURIComponent(key)}&suggested=1`);
  } catch {
    return; // the header works without it
  }
  const same = JSON.stringify(state.experts.get(key)) === JSON.stringify(res.experts);
  state.experts.set(key, res.experts);
  state.expertsAt.set(key, threadRow(key)?.last_at);
  if (!same) placeExperts(key);
}

/** Writes @Name into the reply box, where the caret is, and remembers the account. */
function pullExpert(key, e) {
  const box = $('reply');
  if (!box) {
    toast('There is no reply box here to mention them in.');
    return;
  }
  const at = document.activeElement === box ? box.selectionStart : box.value.length;
  const before = box.value.slice(0, at);
  const insert = `${before && !/\s$/.test(before) ? ' ' : ''}@${e.name} `;
  if (!mentionsIn(key, box.value).some((m) => m.id === e.id)) {
    box.value = before + insert + box.value.slice(at);
    box.setSelectionRange(at + insert.length, at + insert.length);
    if (!mention.picked.has(key)) mention.picked.set(key, new Map());
    mention.picked.get(key).set(e.name, e);
    mention.names.add(e.name);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  }
  box.focus();
}

function closeExperts(key, focus = false) {
  if (state.expertsOpen !== key) return;
  state.expertsOpen = null;
  placeExperts(key);
  if (focus) document.querySelector('#experts .more')?.focus();
}

function wireExperts(key) {
  const el = $('experts');
  if (!el) return;
  el.onclick = (e) => {
    const pick = e.target.closest('[data-expert]');
    if (e.target.closest('[data-experts-more]')) {
      state.expertsOpen = state.expertsOpen === key ? null : key;
      placeExperts(key);
      const rows = document.querySelectorAll('#experts .expertlist:not([hidden]) [data-expert]');
      (rows[1] || rows[0])?.focus();
    } else if (pick) {
      const expert = state.experts.get(key)?.[Number(pick.dataset.expert)];
      state.expertsOpen = null;
      placeExperts(key);
      if (expert) pullExpert(key, expert);
    }
  };
  el.onkeydown = (e) => {
    if (state.expertsOpen !== key) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeExperts(key, true); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const rows = [...el.querySelectorAll('.expertlist:not([hidden]) [data-expert]')];
    const i = rows.indexOf(document.activeElement);
    rows[(i + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length]?.focus();
  };
}

/**
 * The line of the thread's shared draft (filled by renderDraftBar), under the reply box: the
 * box grows upwards as it shows the draft, so the line stays under the pointer.
 */
const DRAFT_LINE = '<div class="draftbar" id="draftbar" hidden></div>';
/**
 * The commands the thread's agent asks a person to run (filled by renderBashBar): between the
 * reply box and the draft's line, which stays at the pane's bottom edge.
 */
const BASH_LINE = '<div class="bashbar" id="bashbar" hidden></div>';
/**
 * Both, under the reply box. On a phone they would leave the thread a few lines of the screen,
 * so there they are in a drawer (filled and opened by renderLines, below): its tab, one line
 * under the reply box that says what is in it, and the sheet it opens from the bottom edge.
 * On a wider screen the tab is not shown and the drawer is no box at all: the lines are the
 * reply box's own, as before.
 */
const LINES = `<button type="button" class="linestab" id="linestab" aria-controls="linesdrawer" aria-expanded="false" hidden></button>
  <div class="linesdrawer" id="linesdrawer"><div class="sheet" tabindex="-1"><div class="lineshead"><b id="lines-title"></b><button type="button" class="linesclose" data-lines="close" aria-label="Close" title="Close">✕</button></div>${BASH_LINE}${DRAFT_LINE}</div></div>`;

// Only a touch screen, no pointer that hovers (phones): no Shift+Enter on the on-screen
// keyboard, so Enter starts a new line there and Send sends, as in the Slack and Teams apps.
const TOUCH_ONLY = matchMedia('(any-hover: none)');

function composer(thread, resolve = '', key = thread.thread) {
  if (state.data?.me?.readonly) return `<div class="composer"><span class="connect">Viewing as ${esc(state.data.me.name)}: read-only.</span>${LINES}</div>`;
  const p = thread.source;
  // The agent's icon: the sidebar, where you talk to it instead of the channel.
  const agent = sideButton(key);
  // Seen, not worked (an admin's, or a sidebar you talked in before it moved): the sidebar only.
  if (!canWork(key)) return `<div class="composer">${agent}<span class="connect">Only the thread's team can reply.${canSide(key) ? ` You can ask ${AGENT_NAME} in the sidebar.` : ''}</span>${LINES}</div>`;
  if (!canPost(key)) return `<div class="composer">${agent}<span class="connect">Only the thread's team can reply in the customer portal.${canSide(key) ? ` You can ask ${AGENT_NAME} in the sidebar.` : ''}</span>${LINES}</div>`;
  if (p === 'discord') {
    // Discord lets only bots post through its API, and opspile posts as the person or not at
    // all: the reply is written in Discord. Connecting the account makes its posts count as yours.
    const link = state.me.connectable?.discord && !state.me.connected?.discord
      ? ' <a href="/api/auth/discord/start">Connect your Discord account</a> so the inbox knows which posts are yours.' : '';
    return `<div class="composer">${agent}<span class="connect">Replies to Discord are written in Discord: ${backlink(thread, 'reply in Discord ↗')}.${link}</span>${LINES}</div>`;
  }
  if (!state.me.connected?.[accountFor(thread)]) {
    // Nobody connects an account for the customer portal: its Worker is bound to the inbox, or not.
    const how = p === 'portal' ? 'The customer portal is not connected.'
      : `To reply as yourself, <a href="${esc(authStart(accountFor(thread)))}">connect your ${accountName(accountFor(thread))}</a>.`;
    return `<div class="composer">${agent}<span class="connect">${how}</span>${LINES}</div>`;
  }
  return `<div class="composer"><ul class="mentions s2-float s2-up" id="mention-list" role="listbox" hidden></ul>
    <div class="tray" id="tray" hidden></div>${attachButton(thread)}${agent}
    <textarea id="reply" rows="1" role="combobox" aria-label="Reply in thread" aria-autocomplete="list" aria-controls="mention-list" aria-expanded="false"></textarea>
    <span class="sendwrap"><span class="hold s2-float s2-up" id="hold" hidden><button class="savedraft" id="savedraft" title="Save as the team's draft (⌘S)">Save draft</button>${resolve}</span>${sendButton(key)}</span>${LINES}</div>`;
}

// ---------------------------------------------------------------- request to join
// Teams takes no post of yours in a team you are not in, and opspile adds nobody to one itself
// (src/join.js): there, the reply box's Send is Request to join, which asks admin-bot to add
// you, quietly (nothing shows in the thread). The thread says you are out (`team_join`), or
// Teams refused a post of yours (`join` on the answer, `joinable`). Once asked, the button
// waits, and the page asks every `JOIN_POLL_MS` whether you are in (GET /api/join): Send comes
// back then. Only this page knows it asked: a reload, or another tab, may ask again.
const JOIN_POLL_MS = 30 * 1000;
const JOIN_POLL_FOR_MS = 60 * 60 * 1000;
// The threads whose post Teams refused, where admin-bot could add you.
const joinable = new Set();
// The threads you asked to join from: 'asking', then 'asked'.
const joins = new Map();
// The threads whose team admin-bot or GET /api/join said you are in: Send stays, whatever the
// thread fetched since says from a member list that may not show it yet (`joinedTeam`). A
// post Teams refuses again takes it back (`deliver`).
const joinedTeams = new Set();

/** Whether the reply box of thread `key` offers Request to join instead of Send. */
const joinOut = (key) => !joinedTeams.has(key)
  && (state.cache.get(key)?.data?.team_join === 'out' || joinable.has(key));

/** The reply box's Send, or Request to join where you are not in the Teams team. */
function sendButton(key) {
  if (!joinOut(key)) return '<button class="send" id="send">Send</button>';
  const j = joins.get(key);
  let label = 'Request to join';
  if (j === 'asking') label = 'Asking…';
  else if (j === 'asked') label = 'Join requested';
  const title = j === 'asked' ? 'Waiting for an admin to approve it: Send comes back once you are in the team'
    : 'You are not in this Teams team, so Teams takes no reply of yours: ask admin-bot to add you';
  return `<button class="send join" id="send"${j ? ' disabled' : ''} title="${title}">${label}</button>`;
}

/**
 * The reply box's button of thread `key` and its failed replies, drawn again. The button stays
 * the node it is, with what `wireSendButton` and `wireHoldMenu` gave it.
 */
function drawTeamJoin(key) {
  const btn = state.open === key && $('send');
  if (btn) {
    const t = document.createElement('template');
    t.innerHTML = sendButton(key);
    const next = t.content.firstElementChild;
    btn.className = next.className;
    btn.disabled = next.disabled;
    btn.title = next.title;
    btn.textContent = next.textContent;
  }
  showSending(key);
}

/** The reply box's button: Send, or Request to join, as the thread stands when it is clicked. */
function wireSendButton(key, thread) {
  $('send').onclick = (e) => {
    e.preventDefault();
    if (sendHold.held) return;
    if (joinOut(key)) askJoin(key);
    else send(key, thread);
  };
}

/** You are in thread `key`'s Teams team now: Send is back, and `saying` says why. */
function joinedTeam(key, saying) {
  joins.delete(key);
  joinable.delete(key);
  joinedTeams.add(key);
  const data = state.cache.get(key)?.data;
  if (data) delete data.team_join;
  for (const p of state.sending) if (p.thread === key) p.join = false;
  if (state.open === key) openThread(key, { live: true });
  else showSending(key);
  toast(saying);
}

/** Asks admin-bot to add you to thread `key`'s Teams team (POST /api/join). */
async function askJoin(key) {
  if (joins.has(key)) return;
  joins.set(key, 'asking');
  drawTeamJoin(key);
  const res = await request('POST', '/api/join', { thread: key }).catch(() => null);
  if (!res?.ok) {
    joins.delete(key);
    drawTeamJoin(key);
    if (res) refusal(res);
    else toast('Could not reach the inbox: try again.');
    return;
  }
  if (res.data.member) {
    joinedTeam(key, 'admin-bot says you are in this Teams team already: send again.');
    return;
  }
  joins.set(key, 'asked');
  drawTeamJoin(key);
  toast('Asked admin-bot to add you to this Teams team. Send comes back here once an admin approves it.');
  pollJoin(key, Date.now() + JOIN_POLL_FOR_MS);
}

/** Asks every `JOIN_POLL_MS` until `until` whether you are in thread `key`'s team now. */
function pollJoin(key, until) {
  setTimeout(async () => {
    if (joins.get(key) !== 'asked') return;
    const r = await get(`/api/join?thread=${encodeURIComponent(key)}`).catch(() => null);
    if (r?.member === 'in') { joinedTeam(key, 'You are in the Teams team now: Send is back.'); return; }
    if (Date.now() < until) pollJoin(key, until);
    else { joins.delete(key); drawTeamJoin(key); }
  }, JOIN_POLL_MS);
}

const nearBottom = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 80;

/** Resolves once the next frame has been painted (at once in a hidden tab, which paints none). */
const afterPaint = () => new Promise((resolve) => {
  if (document.visibilityState !== 'visible') { resolve(); return; }
  requestAnimationFrame(() => setTimeout(resolve, 0));
  setTimeout(resolve, 100);
});

/** An element made from `html`, which it remembers: it is made again only once that changes. */
function htmlNode(html) {
  const node = toNode(html);
  node.__html = html;
  return node;
}

/**
 * The children of `feed` become `items` (`{ html, enter }`), by their HTML: unchanged ones stay
 * as they are, new and changed ones are built, and marked as arriving where `enter` says so.
 */
function patchItems(feed, items) {
  const spare = new Map();
  for (const n of feed.children) {
    if (!spare.has(n.__html)) spare.set(n.__html, []);
    spare.get(n.__html).push(n);
  }
  const made = [];
  const nodes = items.map((item) => {
    let node = spare.get(item.html)?.shift();
    if (!node) { node = htmlNode(item.html); made.push(node); }
    if (item.enter && !node.isConnected) node.classList.add('enter');
    return node;
  });
  const keep = new Set(nodes);
  const gone = [...feed.children].filter((n) => !keep.has(n));
  for (const n of gone) n.remove();
  nodes.forEach((n, i) => { if (feed.children[i] !== n) feed.insertBefore(n, feed.children[i] || null); });
  if (made.length && gone.length) keepFavicons(gone, made);
}

/**
 * Shows a thread in the pane: header, feed, reply box. Showing the same thread
 * again (a live update, a reaction, a refresh) patches it: only the parts and messages whose
 * HTML changed are rebuilt, so the rest keeps its DOM (images, the reply box and its focus,
 * the scroll position), and an unchanged thread costs next to nothing.
 */
function renderPane(pane, key, {
  head, items, reply, patch,
}) {
  const feed = patch && pane.__key === key && pane.querySelector(':scope > .scroller > .feed');
  if (!feed) {
    // Another thread: its favicons that the last one had too (the customer's, the platform's)
    // stay as they were drawn.
    const was = [...pane.children];
    pane.innerHTML = `${head}<div class="scroller"><div class="feed">${items.map((i) => i.html).join('')}</div></div>${reply}`;
    pane.__key = key;
    const [ph, scroller, box] = pane.children;
    ph.__html = head;
    box.__html = reply;
    const nodes = [...scroller.lastElementChild.children];
    if (nodes.length === items.length) nodes.forEach((n, i) => { n.__html = items[i].html; if (items[i].enter) n.classList.add('enter'); });
    keepFavicons(was, [...pane.children]);
    keepHaloTurning(scroller);
    return;
  }
  const ph = pane.querySelector(':scope > .ph');
  if (ph.__html !== head) {
    const node = htmlNode(head);
    ph.replaceWith(node);
    keepFavicons(ph, node);
    keepShown(ph, node);
  }
  patchItems(feed, items);
  keepHaloTurning(feed);
  const box = pane.querySelector(':scope > .composer');
  if (!box || box.__html !== reply) {
    const node = htmlNode(reply);
    if (box) box.replaceWith(node); else pane.append(node);
  }
}

/**
 * The open thread, when fetching it failed in a way asking again may mend (`transient`): asked
 * again after 1, 2, 4… s (30 s at most, and up to a second at random, so the tabs D1 turned away
 * together do not come back together), for as long as it stays open. What it showed stays.
 */
const refetch = { key: null, n: 0, timer: 0 };
function refetchLater(key) {
  if (refetch.key !== key) Object.assign(refetch, { key, n: 0 });
  clearTimeout(refetch.timer);
  const wait = Math.min(30000, 1000 * 2 ** refetch.n) + Math.random() * 1000;
  refetch.n += 1;
  refetch.timer = setTimeout(() => { if (state.open === key) openThread(key, { live: true }); }, wait);
}
/** Fetched, or another thread opened: the thread's retries are over. */
function refetchDone(key) {
  if (refetch.key !== key) return;
  clearTimeout(refetch.timer);
  Object.assign(refetch, { key: null, n: 0, timer: 0 });
}
/**
 * Fetching the open thread `key` into `pane` failed with `e`. What the pane shows of that thread
 * (the preload's copy, the last fetch) stays while it is asked again (`transient`), or until
 * signing in again: a failed refresh does not clear what was read. Anything else, or with
 * nothing of it on screen, the pane says what failed. Returns `kept` or `shown`.
 */
function fetchFailed(pane, key, e) {
  const again = transient(e);
  if (again) refetchLater(key);
  if (pane.__key === key && (again || e.signedOut)) return 'kept';
  pane.innerHTML = `<div class="empty">${esc(e.busy ? 'The inbox is busy: trying again in a moment…' : e.message)}</div>`;
  pane.__key = null;
  return 'shown';
}

/**
 * The calls of openThread that opened a thread (`switching`), counted: a call begun before the
 * latest of them draws nothing, though its thread is the one open again (Back before it was
 * fetched): the latest draws it, at its place (docs/models/ThreadPlace.tla, `OpensAsked`).
 */
let openings = 0;
async function openThread(key, { live = false, cached = false, push = true } = {}) {
  const switching = state.open !== key;
  // The thread left: where it was read, into its entry first.
  if (switching) flushPlace();
  const opening = switching ? ++openings : openings;
  const superseded = () => opening !== openings;
  // Opened from the list, not from another thread: the entry before this one shows the list.
  const fromList = !state.open;
  state.open = key;
  Object.assign(state, { compose: null, awaiting: null });
  // The sidebar is the thread's you entered it in: another one opens to reply in.
  if (switching && side.key !== key) side.key = null;
  syncReading();
  if (switching) { prefetchAround(key); closeMessageMenu(); refetchDone(refetch.key); }
  // Another thread than a search's or a link's: not at its message later.
  if (switching && state.jump && state.jump.key !== key) state.jump = null;
  // Its place: the one its address or a link asked for, else none yet (it opens where it does).
  if (switching) {
    const asked = state.jump?.key === key && state.jump.keep ? state.jump : null;
    Object.assign(threadPlace, { key, m: asked?.id ? ownId(asked.id) : null, at: asked?.at || null });
  }
  if (switching) toUrl(push, push && fromList ? { list: true } : null);
  renderThreads();
  const pane = $('pane');
  const prevScroller = pane.querySelector('.scroller');
  // Scrolling down to what is new still (`__follow`, below) counts as at the bottom.
  const following = prevScroller?.__follow > performance.now();
  const wasNear = prevScroller ? nearBottom(prevScroller) || following : true;
  const keepTop = prevScroller ? prevScroller.scrollTop : 0;
  const keepHeight = prevScroller ? prevScroller.scrollHeight : 0;
  if (switching) hideSource();
  const typed = $('reply')?.value;
  const focused = document.activeElement === $('reply');
  const caret = focused ? [$('reply').selectionStart, $('reply').selectionEnd] : null;
  if (!live && !state.cache.get(key)) { pane.innerHTML = '<div class="empty">Loading…</div>'; pane.__key = null; }
  let data;
  const hit = (!live || cached) && state.cache.get(key);
  try {
    // A thread being fetched ahead is waited for, not fetched a second time.
    const ahead = !hit && !live && inflight.get(key);
    data = hit ? hit.data : ((ahead && await ahead) || await get(threadUrl(key)));
  } catch (e) {
    // Another thread is open by now: this one's failure is not shown over it.
    if (state.open === key) fetchFailed(pane, key, e);
    return;
  }
  if (!hit) refetchDone(key);
  // Opened from the cache: let the selected row paint first, then render the thread (the
  // click or key press is answered in one frame, not after the whole thread is built).
  if (hit && switching) {
    await afterPaint();
    if (state.open !== key) return;
  }
  state.cache.set(key, { data, at: hit ? hit.at : Date.now() });
  // A member of a folded group (a root re-threaded after it was opened, or a link to it): its
  // group is the inbox entry, so open that instead of showing the member on its own.
  const entryKey = data.thread?.thread;
  if (entryKey && entryKey !== key) {
    state.cache.delete(key);
    state.cache.set(entryKey, { data, at: hit ? hit.at : Date.now() });
    if (state.open !== key) return;
    // What was typed or is being sent there belongs to the entry now.
    if (state.composers.has(key) && !state.composers.has(entryKey)) state.composers.set(entryKey, state.composers.get(key));
    state.composers.delete(key);
    for (const p of state.sending) if (p.thread === key) p.thread = entryKey;
    state.open = entryKey;
    // A link to a message of the member: the entry opens at it.
    if (state.jump?.key === key) state.jump.key = entryKey;
    if (threadPlace.key === key) threadPlace.key = entryKey;
    toUrl(false);
    // The group has messages the member did not: shown as opened, not as new arrivals.
    await openThread(entryKey, { cached: true });
    return;
  }
  mergeProfiles(data.profiles);
  // Its customer is known now: in the address too.
  if (state.open === key) settleUrl();
  // Shown from the preload: fetch the current state behind it.
  if (hit && !cached && Date.now() - hit.at > 5000) setTimeout(() => { if (state.open === key) openThread(key, { live: true }); }, 0);
  // One of the admin team's requests: its own thread view (see "the admin team's requests").
  if (data.request) {
    if (state.open !== key || superseded()) return;
    drawRequest(key, data, {
      live, switching, prevScroller, keepTop, keepHeight, wasNear,
    });
    return;
  }
  const { thread, members = [], messages, watermarks, facts, resolution } = data;
  if (state.open !== key || superseded()) return;
  const group = members.length > 1;
  const t = searchEntry(key) || {};
  // Where I was: the last time I had read any member of this entry.
  const myRead = watermarks.filter((w) => w.person === state.me.id).map((w) => w.read_at).sort().pop() || null;
  const ids = new Set(messages.map((m) => `${m.thread}|${m.id}`));
  // Replies I sent that have not arrived yet: a reply has arrived once a message has the id
  // the platform gave it, or (no id) my text, compared loosely, because the platform rewrites
  // it (emoji as :shortcodes:, Slack's *bold* and _italics_, mentions). One still on its way,
  // or that failed, stays; one the platform took and named stays until its message is here (it
  // says it is not back yet after `sendLate`; a day at most), and one it did not name (Slack's
  // uploads), which cannot be told from another, for `sendLate`. One nobody knows about stays
  // until it arrives, which settles it, or the person decides. They are kept in localStorage
  // meanwhile (`saveSending`), so a reload does not lose them.
  const settled = new Set();
  let arrived = null;
  state.sending = state.sending.filter((p) => {
    if (sendingStays(p)) return true;
    if (p.status !== 'unknown' && sendLate(p) && (!p.postedId || Date.now() - p.sentAt >= SEND_KEEP_MS)) return false;
    if (p.thread !== key) return true;
    // An earlier message with the same words ("Thanks") is not this one.
    const since = p.status === 'unknown' ? Date.parse(p.at) - SEND_CLOCK_MS : 0;
    const m = messages.find((x) => (p.postedId ? String(x.id) === String(p.postedId)
      : x.author?.name === p.author.name && Date.parse(x.at) >= since
        && looseText(p.files?.length ? withoutAttachments(x.body) : x.body) === looseText(p.body)));
    if (m) settled.add(`${m.thread}|${m.id}`);
    if (m && state.editArriving?.id === p.id) arrived = m;
    return !m;
  });
  saveSending();
  // Arrivals come up into view, but not a reply taking the place of its bubble, which looks
  // the same, nor that bubble again when it changes (its bar is through, or it failed).
  const fresh = (m) => (m.pending ? m.fresh : live && state.shownIds
    && !state.shownIds.has(`${m.thread}|${m.id}`) && !settled.has(`${m.thread}|${m.id}`));
  // Edits saved here and not back from the platform yet show their new text, until a message
  // has it (compared loosely, as replies are), is edited after it, or a minute has passed.
  for (const [id, e] of state.edits) {
    const m = messages.find((x) => `${x.thread}|${x.id}` === id);
    if (!m) { if (Date.now() - e.sentAt > 60000) state.edits.delete(id); continue; }
    if (Date.now() - e.sentAt > 60000 || (!e.saving && (looseText(m.body) === looseText(e.body)
      || (m.editedAt && Date.parse(m.editedAt) >= e.sentAt - 2000)))) state.edits.delete(id);
  }
  // Deleted here: as deleted, until the thread has it deleted too, or five minutes have passed
  // (a deletion the platform never sent).
  for (const [id, at] of state.deleting) {
    const m = messages.find((x) => `${x.thread}|${x.id}` === id);
    if (m?.deletedAt || Date.now() - at > DELETING_MS) state.deleting.delete(id);
  }
  // Reactions made here show as made until the thread has them too (once the platform took
  // them), the platform refused them, or a minute has passed.
  for (const [k, r] of state.reacting) {
    const m = messages.find((x) => `${x.thread}|${x.id}` === r.id);
    const has = (m?.reactions || []).some((x) => x.mine && emoji(x.emoji) === emoji(r.name));
    if (Date.now() - r.at > 60000 || (r.done && m && has === !r.remove)) state.reacting.delete(k);
  }
  const withEdit = (m) => {
    const id = `${m.thread}|${m.id}`;
    if (state.deleting.has(id) && !m.deletedAt) {
      return { ...m, deletedAt: new Date(state.deleting.get(id)).toISOString(), reactions: [] };
    }
    const e = state.edits.get(id);
    const made = [...state.reacting.values()].filter((r) => r.id === id);
    const reactions = made.reduce((list, r) => withReaction(list, r.name, r.remove, state.me?.name), m.reactions);
    const n = made.length ? { ...m, reactions } : m;
    return e ? { ...n, body: e.body, editedAt: new Date(e.sentAt).toISOString(), saving: e.saving } : n;
  };
  // One being taken back whose message is here shows as that message only.
  const sending = state.sending.filter((p) => p.thread === key && !(p.undoing && ids.has(`${key}|${p.postedId}`)));
  const tr = translationOf(key, data);
  const shown = [...messages.map((m) => translated(withEdit(m), tr)), ...sending.map((p) => ({ ...p, pending: true, fresh: !p.shown }))];
  for (const p of sending) p.shown = true;
  // Who they are: the server's answer for the names the messages mention, then what the
  // thread's authors, the inbox's people, the picked mentions and the replies being sent say.
  const kinds = new Map(Object.entries(data.mentioned || {}));
  const known = (name, kind) => { if (name && kind && !kinds.has(name)) kinds.set(name, kind); };
  // Whose cards the mentions show: the authors', then the accounts the server found.
  const keys = new Map();
  for (const m of shown) {
    const a = m.author || {};
    if (a.kind === 'system') continue;
    known(a.name, state.profiles.get(m.authorKey)?.relation || (a.kind === 'bot' ? 'bot' : (a.staff ? 'adobe' : 'customer')));
    if (a.name && !keys.has(a.name)) keys.set(a.name, authorCardKey(m));
  }
  for (const [name, k] of Object.entries(data.mention_keys || {})) {
    if (!keys.has(name) && state.profiles.has(k)) keys.set(name, k);
  }
  for (const p of Object.values(state.data?.people || {})) known(p.name, p.relation || (p.staff ? 'adobe' : null));
  for (const p of mention.picked.get(key)?.values() || []) known(p.name, pickedKind(p));
  for (const p of sending) for (const [name, kind] of Object.entries(p.kinds || {})) known(name, kind);
  setChannelRefs(data.channels);
  setChannelLinks(data.channel_links);
  setSlackLinks(data.links);
  setMentionNames([
    ...shown.map((m) => m.author?.name),
    ...Object.values(state.data?.people || {}).map((p) => p.name),
    ...mention.names,
    ...kinds.keys(),
  ], kinds, keys);
  // The feed, one element per item; `enter` marks the messages that just arrived.
  const items = thread.root_at ? [] : [{ html: '<div class="sys">Earlier messages were posted before the inbox started listening.</div>' }];
  const trBar = translationBar(tr, shown);
  if (trBar) items.unshift({ html: trBar });
  // A very large group shows some of its posts only (the server's MAX_READ_MEMBERS): where
  // posts are left out, and how many, is said before the next post that is shown.
  const gaps = new Map();
  let gap = 0;
  for (const m of members) {
    if (m.left_out) gap += 1;
    else if (gap) { gaps.set(m.thread, gap); gap = 0; }
  }
  const leftOut = (n) => ({ html: `<div class="sys">${n.toLocaleString()} ${n === 1 ? 'post' : 'posts'} in between ${n === 1 ? 'is' : 'are'} not shown.</div>` });
  // System notices (a meeting started, someone joined) are not replies.
  const replies = messages.slice(1).filter((m) => m.author?.kind !== 'system').length;
  let prev = null;
  let day = null;
  // A message's markup waits for the next one: the avatar goes beside the last of a run.
  let last = null;
  let headed = null;
  // The sidebar's conversations, each where it was last talked in, folded (sideGroup); the panel
  // beside the thread has them all (placeSidePanel).
  const runs = sideConversations(sideList(key), shown.map((m) => m.at));
  let ci = 0;
  const sideUntil = (i) => {
    let any = false;
    while (ci < runs.length && runs[ci].at === i) {
      items.push({ html: sideGroup(key, runs[ci].run, runs[ci]) });
      ci += 1;
      any = true;
    }
    // After the thread's latest message (and the agent's note), in sidebar mode in the thread
    // with nothing said yet: the place where the conversation will show.
    if (!any && i === shown.length && sideInline(key)) {
      items.push({ html: sideGroup(key, [], { last: true, trailing: true }) });
      any = true;
    }
    if (any) prev = null;
  };
  shown.forEach((m, i) => {
    sideUntil(i);
    if (gaps.has(m.thread) && (!i || m.thread !== shown[i - 1].thread)) { items.push(leftOut(gaps.get(m.thread))); gaps.delete(m.thread); }
    if (dayLabel(m.at) !== day) { day = dayLabel(m.at); items.push({ html: `<div class="day"><span>${esc(day)}</span></div>` }); prev = null; }
    if (group && prev && prev.thread !== m.thread) { items.push({ html: `<div class="post"><span>new post ${timeTag(m.at)}</span></div>` }); prev = null; }
    if (!group && i === 1 && thread.root_at && replies) { items.push({ html: `<div class="divider">${replies} ${replies === 1 ? 'reply' : 'replies'}</div>` }); prev = null; }
    if (last && continues(prev, m)) { last.followed = true; last.item.html = message(last.m, last.prev, false, true); }
    const item = { html: message(m, prev, false), enter: fresh(m) };
    items.push(item);
    last = { item, m, prev };
    // The latest message with a header: the first of the last run of one author's.
    if (m.author?.kind !== 'system' && !continues(prev, m)) headed = last;
    prev = m;
  });
  // It says its day with its time (timeTag): the others have the day's divider.
  if (headed) headed.item.html = message(headed.m, headed.prev, false, Boolean(headed.followed), true);
  if (gap) items.push({ html: `<div class="sys">${gap.toLocaleString()} later ${gap === 1 ? 'post is' : 'posts are'} not shown.</div>` });
  // The newest message, counting the ones being sent: newer than the agent's note hides it.
  const latest = shown.reduce((at, m) => (m.at > at ? m.at : at), '') || null;
  keptAgentTurn(key, data.agent_turn);
  const agent = state.agents.get(key);
  if (agent) agent.latest = latest;
  const agentHtml = agentItem(key);
  if (agentHtml) items.push({ html: agentHtml });
  // What was said in the sidebar since the thread's latest message: below the agent's note.
  sideUntil(shown.length);
  // Line 1: where it is and what it is about; line 2: its tech stack, links and whom the agent
  // suggests.
  const chan = thread.channel_name ? channelTitle(thread.source, thread.channel_name, thread.channel_group) : '';
  const lead = `<div class="lead">${headSource(thread, members, t)}${headWhat(thread.title, chan)}</div>`;
  // The thread's own Follow (ui/follow.js), at the right: followed, it stays in your personal
  // view. A conversation you may work only: the personal view has no alert.
  const follow = thread.kind !== 'alert' && data.can_work !== false
    ? Follow.button({ kind: 'thread', id: key, name: thread.title || 'this thread' }) : '';
  const head = `<div class="ph"><button class="close" data-close title="Back to the threads" aria-label="Back to the threads">${BACK}</button>
      <div class="l1">${lead}${follow ? `<span class="ph-follow">${follow}</span>` : ''}</div>
      <div class="l2">${techMenu(data)}${stackButton(data)}${linksMenu(facts, data.vocab?.facts)}${linkedMenu(data, key)}${hunchMenu(data, key)}${expertsHtml(key)}</div></div>`;
  const reply = sideInline(key) ? sideComposer(key, thread)
    : composer(thread, resolveButton(thread, resolution), key);
  // Drawn meanwhile by another call (a page opened at a thread draws it twice at once, as it
  // opens and as the workspace's emoji come; Back draws it anew while a room's update is
  // fetched): a live one keeps it where that one put it, not where the pane was when it began
  // (docs/models/ThreadPlace.tla, `OpensAsked`).
  const drawn = pane.__key === key ? pane.querySelector(':scope > .scroller') : null;
  const late = live && !switching && drawn && drawn !== prevScroller ? drawn : null;
  const lateTop = late ? late.scrollTop : 0;
  renderPane(pane, key, {
    head, items, reply, patch: !switching,
  });
  placeSidePanel(key, thread, runs);
  side.runs = { key, runs };
  syncSideTab();
  seeSide(key, runs);
  syncHeadMenus();
  restorePreviews(pane);
  state.shownIds = ids;
  cardGone();
  loadAgent(key, { latest });
  loadExperts(key);
  const scroller = pane.querySelector('.scroller');
  // Shown for the first time (a fresh page, where the first render is a live one, for the
  // workspace's emoji): placed where it opens, not scrolled down from the top.
  if (late) scroller.scrollTop = lateTop;
  else if (live && !switching && prevScroller && scroller === prevScroller) {
    // New messages scroll up into view if I was at the bottom; otherwise stay put. Nothing new
    // (the same thread again, as the workspace's emoji arrive): it stays where it was, also
    // when that was the first unread message, a little above the bottom.
    // Shown again while it scrolls there (what you asked in the sidebar, then its answer), it
    // goes on to the bottom, not back to where it set out from.
    if (!following) scroller.scrollTop = keepTop;
    if (wasNear && (scroller.scrollHeight > keepHeight || following)) {
      scroller.__follow = performance.now() + 1000;
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
    }
  } else {
    // Opened at its place, from its address or a link, or from a search result at the message
    // that matched, marked for a moment; else at the first message after where I was.
    const firstUnread = myRead && messages.find((m) => m.at > myRead && m.author?.name !== state.me.name);
    placeOpened(scroller, key, firstUnread && messageEl(scroller, `${firstUnread.thread}|${firstUnread.id}`), { live });
  }
  remark(scroller);
  wireEditor(key);
  // The message in focus, drawn again (a live update): in focus again.
  if (msgFocus.key === key && (!document.activeElement || document.activeElement === document.body)) {
    const el = scroller.querySelector(`.msg[data-id="${CSS.escape(msgFocus.id)}"]`);
    if (el) focusMessage(el, false);
  }
  const box = $('reply');
  if (box) {
    const c = composerFor(key, data.draft);
    box.value = c.text;
    if (focused && !switching) { box.focus(); if (typed === c.text) box.setSelectionRange(...caret); }
    const grow = () => growReply(box);
    box.oninput = () => {
      // Saving, loading or discarding replaces the thread's composer state: update the current one.
      const now = state.composers.get(key);
      if (now) { now.text = box.value; keepComposer(key); } else state.composers.set(key, { text: box.value, from: '', base: null });
      grow(); suggest(key); renderDraftBar(key); tellTyping(key, box.value);
    };
    box.onclick = () => suggest(key);
    box.onblur = () => setTimeout(closeMentions, 150);
    grow();
    box.onkeydown = (e) => {
      if (mentionKey(e, key)) return;
      // ↑ or ⌘↑ (Ctrl+↑) in the empty box: your last message, to edit (see editLast).
      if (e.key === 'ArrowUp' && !box.value && !e.shiftKey && !e.altKey && !(e.metaKey && e.ctrlKey) && editLast(key)) { e.preventDefault(); return; }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !TOUCH_ONLY.matches) { e.preventDefault(); send(key, thread); }
      if (e.key === 's' && (e.metaKey || e.ctrlKey) && !e.altKey) { e.preventDefault(); saveDraft(key, box.value, undefined, { fromBox: true }); }
    };
    wireSendButton(key, thread);
    wireHoldMenu(key, thread);
    wireAttach(key, thread);
  }
  wireSide(key);
  renderDraftBar(key);
  renderBashBar(key);
  readPane(scroller, key, data, switching || !live, wasNear);
  if (arrived) editArrived(key, arrived);
}

// ---------------------------------------------------------------- the admin team's requests
// What waits for the admin team (a channel a team asked for, a person to add to a team, a
// customer in the portal, a merge of customers, a bot or a staff account nobody said whose it
// is, a conflict between technologies or team rules) is a thread of its inbox (GET /api/requests,
// src/requestthreads.js), keyed `request:<kind>:<id>`; decided ones stay, resolved. Its thread is
// the request, what the admin team writes about it (its decision log: POST /api/requests/note)
// and what was decided; the card under it has what can be decided now (POST
// /api/requests/resolve), each with what it does, its fields and, where it can be tried, what it
// would change. Nothing there is posted anywhere, and no agent, draft or reaction is theirs.
// A question a thread agent asks you (src/questions.js, kind `question`) is a request too, but
// yours: in the personal view and in the inbox of the team its thread is filed under, and its
// card answers it instead of deciding (the agent is told).
const isRequestKey = (key) => typeof key === 'string' && key.startsWith('request:');
const isQuestionKey = (key) => typeof key === 'string' && key.startsWith('request:question:');
// A thread agent's request for another team's MCP server (src/toolrequests.js, kind `tool`): its
// managers', in the personal view and the team's inbox, as a question is yours; one the admin
// team decides (its `team`) is one of its requests.
const isToolKey = (key) => typeof key === 'string' && key.startsWith('request:tool:');
// What a team's follow catches moved, or its target is gone (src/followcounts.js, kind
// `follow`): its managers', routed as a tool request is.
const isFollowKey = (key) => typeof key === 'string' && key.startsWith('request:follow:');
/** Whether request entry `t` is yours, not the admin team's: a question, a team's tool request or report. */
const isPersonalRequest = (t) => isQuestionKey(t.thread) || ((isToolKey(t.thread) || isFollowKey(t.thread)) && t.team !== 'admin');
/** Whether the inbox on screen is the admin team's, for one of its members: it has every request. */
const adminRequests = () => !personal() && state.team === 'admin' && Boolean(state.me?.admin);
/** Whether the inbox on screen has requests: the admin team's, or the questions asked of you. */
const requestsShown = () => !state.as && Boolean(state.me);
/** Whether request entry `t` belongs in the inbox on screen. */
const requestHere = (t) => adminRequests() || (isPersonalRequest(t) && (personal() || t.team === state.team));
// The requests as entries, loaded with the inbox, again once a room says one changed, else at
// most every REQUESTS_FRESH_MS; `mine` is whether they are only your questions (an inbox that is
// not the admin team's).
const rqList = {
  entries: [], at: 0, loading: null, mine: null,
};
const REQUESTS_FRESH_MS = 5 * 60 * 1000;
/** The requests' entries, loaded again when they are stale (`force`: whatever their age). */
function loadRequests({ force = false } = {}) {
  const mine = !adminRequests();
  if (rqList.mine !== mine) Object.assign(rqList, { at: 0, loading: null, mine });
  if (!force && rqList.loading) return rqList.loading;
  if (!force && Date.now() - rqList.at < REQUESTS_FRESH_MS) return Promise.resolve(rqList.entries);
  const asked = get(mine ? '/api/requests?mine=1' : '/api/requests').then((r) => {
    if (rqList.mine !== mine) return rqList.entries;
    rqList.entries = r.threads || [];
    rqList.at = Date.now();
    // What waits, on Inbox in the header: in the admin team's inbox every request, else your
    // questions (the admin team's requests stay as the header counted them).
    const waiting = rqList.entries.filter((t) => t.request?.open);
    // Yours, counted with your questions (src/waiting.js openAsked): a team's tool request too.
    const questions = waiting.filter(isPersonalRequest);
    Header.setCounts({
      ...(mine ? {} : { admin: waiting.length - questions.length }), questions: questions.length, team: questions[0]?.team || null,
    });
    return rqList.entries;
  }).catch(() => rqList.entries).finally(() => { if (rqList.loading === asked) rqList.loading = null; });
  rqList.loading = asked;
  return asked;
}
/** What the room said of the requests: their entries are stale, and a changed one's thread. */
function heardRequest(ev) {
  if (ev.type !== 'request') return;
  rqList.at = 0;
  if (ev.thread && ev.thread !== state.open) state.cache.delete(ev.thread);
  reloadSoon(ev.thread || 'request:');
}

// The decision card's state, for the open request: the action whose form is open, what was typed
// in its fields, its dry run, and the answer to the last decision.
const rq = {
  key: null, open: null, values: {}, preview: {}, busy: false, error: null, noting: false,
};
const RQ_LABEL = {
  asked: 'Waiting for your answer', answered: 'Answered', passed: 'Passed on', unknown: 'Did not know', expired: 'Expired',
  pending: 'Waiting for a decision', granted: 'Granted', denied: 'Denied', revoked: 'Ended early',
  review: 'To look at', seen: 'Seen', unfollowed: 'Unfollowed', back: 'Back', moved: 'Moved',
  waiting: 'Waiting for the admin team', confirmed: 'Confirmed', declined: 'Declined', withdrawn: 'Withdrawn', opened: 'Opened', merged: 'Merged', ended: 'Ended', dismissed: 'Not partners', adobe: 'Adobe\'s', external: 'External', linked: 'Linked', kept: 'Kept as it is', gone: 'Settled', mentioned: 'Mentioned only',
};

/** One field of an action's form. */
function rqField(a, f) {
  const id = `rq-${a.id}-${f.name}`.replace(/[^\w-]/g, '_');
  const name = `data-rq-field="${esc(f.name)}"`;
  if (f.type === 'check') return `<label class="rq-check"><input type="checkbox" id="${id}" ${name}${f.value ? ' checked' : ''}> <span>${esc(f.label)}</span></label>`;
  if (f.type === 'checks') {
    return `<fieldset class="rq-checks"><legend>${esc(f.label)}</legend>${(f.options || []).map((o) => `<label class="rq-check"><input type="checkbox" ${name} value="${esc(o.value)}"${(f.value || []).includes(o.value) ? ' checked' : ''}> <span>${esc(o.label)}</span></label>`).join('')}</fieldset>`;
  }
  const input = {
    select: () => `<select id="${id}" ${name}>${(f.options || []).map((o) => `<option value="${esc(o.value)}"${o.value === f.value ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`,
    textarea: () => `<textarea id="${id}" ${name} rows="${Number(f.rows) || 4}"${f.max ? ` maxlength="${f.max}"` : ''}>${esc(f.value || '')}</textarea>`,
    // A day, as a partner request's since and until take it.
    date: () => `<input id="${id}" ${name} type="date" value="${esc(f.value || '')}"${f.required ? ' required' : ''}>`,
  }[f.type];
  const control = input ? input() : `<input id="${id}" ${name} type="${f.type === 'email' ? 'email' : 'text'}" value="${esc(f.value || '')}"${f.max ? ` maxlength="${f.max}"` : ''}${f.required ? ' required' : ''} autocomplete="off">`;
  // An optional day can be left out, though it comes filled in (a request's since): a date input
  // has no way of its own to be emptied again.
  if (f.type === 'date' && !f.required) {
    return `<div class="rq-date"><label class="fld" for="${id}"><span>${esc(f.label)}</span>${control}</label><button type="button" class="link" data-rq-clear="${id}"${f.value ? '' : ' disabled'}>Clear</button></div>`;
  }
  return `<label class="fld" for="${id}"><span>${esc(f.label)}</span>${control}</label>`;
}

/** An action's form: what it does, its dry run, its fields, and the button that does it. */
function rqForm(a) {
  const p = rq.preview[a.id];
  let tried = '';
  if (a.preview) {
    if (!p || p.loading) tried = '<div class="rq-preview sub">Checking…</div>';
    else tried = p.error ? `<div class="rq-preview err">${esc(p.error)}</div>` : `<div class="rq-preview">${md(p.text)}</div>`;
  }
  const ready = !a.preview || (p && !p.loading && !p.error);
  return `<form class="rq-form" data-rq-form="${esc(a.id)}">
    ${a.ask ? `<b class="rq-ask">${esc(a.ask)}</b>` : ''}${a.hint ? `<div class="rq-hint">${md(a.hint)}</div>` : ''}${tried}
    ${(a.fields || []).map((f) => rqField(a, f)).join('')}
    ${rq.error ? `<div class="rq-err" role="alert">${esc(rq.error)}</div>` : ''}
    <div class="rq-go"><button type="button" class="link" data-rq-cancel>Cancel</button><button type="submit" class="rq-do ${a.tone === 'negative' ? 'danger' : 'primary'}"${ready && !rq.busy ? '' : ' disabled'}>${esc(a.label)}</button></div></form>`;
}

/** The card under the request's thread: where it stands, and what can be decided now. */
function rqCard(key, req) {
  const acts = req.actions || [];
  const st = `<span class="rq-st ${req.open ? 'open' : 'done'}">${esc(RQ_LABEL[req.status] || req.status)}</span>`;
  const question = req.kind === 'question';
  const none = 'Closed.';
  if (!acts.length) return `<div class="rq" data-request="${esc(key)}"><div class="rq-head"><b>${esc(req.kindName)}</b>${st}</div><p class="rq-none">${none}</p></div>`;
  const open = acts.find((a) => a.id === rq.open);
  const head = question ? 'Answer the agent' : (req.open ? 'Decide' : 'Change the decision');
  const buttons = acts.map((a) => `<button type="button" class="rq-act" data-rq-act="${esc(a.id)}" aria-expanded="${a === open}" aria-pressed="${Boolean(a.pressed)}"${a.off ? ` disabled title="${esc(a.off)}"` : ''}${rq.busy ? ' disabled' : ''}>${esc(a.label)}</button>`).join('');
  const off = acts.filter((a) => a.off).map((a) => `<p class="rq-off">${esc(a.label)}: ${esc(a.off)}</p>`).join('');
  return `<div class="rq" data-request="${esc(key)}"><div class="rq-head"><b>${head}</b>${st}</div>
    <div class="rq-acts">${buttons}</div>${off}${open ? rqForm(open) : ''}</div>`;
}

/**
 * The reply box's place: the decision log's box (a question's: notes of yours). While a question
 * waits for you, what you write there is your answer, in your own words: it closes the question,
 * as your answer, or as your "I don't know" when it declines (src/requestthreads.js `reply`).
 */
function rqComposer(key, req) {
  if (state.data?.me?.readonly) return `<div class="composer"><span class="connect">Viewing as ${esc(state.data.me.name)}: read-only.</span></div>`;
  if (isQuestionKey(key) && req?.open) {
    return `<div class="composer rqbox"><label class="rq-lbl" for="rqnote">Or answer in your own words: it closes the question, as your answer, or as your "I don't know"</label><textarea id="rqnote" rows="1"></textarea><button class="send" id="rqsend"${rq.noting ? ' disabled' : ''}>Send</button></div>`;
  }
  const what = {
    question: 'Your notes: only you see them, and the agent does not',
    tool: 'Decision log: what you write here, only who decides it sees, and the agent does not',
    follow: 'Notes: what you write here, only the team\'s managers and the admin team see',
  }[isQuestionKey(key) ? 'question' : (isToolKey(key) && 'tool') || (isFollowKey(key) && 'follow')] || 'Decision log: what you write here, only the admin team sees';
  return `<div class="composer rqbox"><label class="rq-lbl" for="rqnote">${what}</label><textarea id="rqnote" rows="1"></textarea><button class="send" id="rqsend"${rq.noting ? ' disabled' : ''}>Add</button></div>`;
}

/**
 * A request's icon, line 1 of its header. That of an agent's question from a thread on Slack,
 * Teams or Discord (`req.origin`, src/requestthreads.js `originOf`) opens the thread there, with
 * the platform's badge on it, as a thread's own icon does (headSource).
 */
function rqSource(req) {
  const icon = wf(KIND_ICON.request);
  const p = req.origin && PLATFORM[req.origin.source];
  if (!p || !/^https:\/\//.test(req.origin.permalink || '')) return `<span class="src rqsrc" title="${esc(req.kindName)}">${icon}</span>`;
  const title = `Open the thread it comes from in ${p}`;
  return `<a class="src rqsrc" href="${esc(req.origin.permalink)}" target="_blank" rel="noopener" title="${esc(title)}" aria-label="${esc(title)}">${icon}${favImg(PLATFORM_SITE[p], { cls: 'plat' })}</a>`;
}

/**
 * Shows request `key`'s thread in the pane (see openThread, whose `view` it gets: how the pane
 * was before): the request and its log as messages, the decision card, the log's box.
 */
function drawRequest(key, data, view) {
  if (rq.key !== key) Object.assign(rq, {
    key, open: null, values: {}, preview: {}, error: null, busy: false,
  });
  const { thread, messages, request: req } = data;
  const pane = $('pane');
  const items = [];
  let prev = null;
  let day = null;
  messages.forEach((m) => {
    if (dayLabel(m.at) !== day) { day = dayLabel(m.at); items.push({ html: `<div class="day"><span>${esc(day)}</span></div>` }); prev = null; }
    // A decision is a line, its words and its time on one.
    const html = message(m, prev, false, false, !prev).replace(/^<div class="sys /, '<div class="sys rqsys ');
    items.push({ html, enter: view.live && state.shownIds && !state.shownIds.has(`${m.thread}|${m.id}`) });
    prev = m;
  });
  items.push({ html: rqCard(key, req) });
  const lead = `<div class="lead">${rqSource(req)}${headWhat(thread.title, req.kindName)}</div>`;
  const head = `<div class="ph"><button class="close" data-close title="Back to the threads" aria-label="Back to the threads">${BACK}</button>
      <div class="l1">${lead}</div><div class="l2"></div></div>`;
  renderPane(pane, key, {
    head, items, reply: rqComposer(key, req), patch: !view.switching,
  });
  placeSidePanel(key, thread, []);
  syncSideTab();
  state.shownIds = new Set(messages.map((m) => `${m.thread}|${m.id}`));
  cardGone();
  const scroller = pane.querySelector('.scroller');
  if (view.live && !view.switching && view.prevScroller) {
    scroller.scrollTop = view.keepTop;
    if (view.wasNear && scroller.scrollHeight > view.keepHeight) scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
  } else {
    // Where it was read up to: the first message after it, else the end (the decision card).
    const myRead = data.watermarks.filter((w) => w.person === state.me.id).map((w) => w.read_at).sort().pop() || null;
    const first = myRead && messages.find((m) => m.at > myRead && !m.mine);
    placeOpened(scroller, key, first && messageEl(scroller, `${first.thread}|${first.id}`), { live: view.live });
  }
  wireRequest(key, data);
  const t = searchEntry(key);
  if (t && (view.switching || !view.live)) markRead(t);
}

/** The pane's request again, from what is known, with the card as it stands now. */
function redrawRequest(key) {
  if (state.open === key && state.cache.get(key)) openThread(key, { live: true, cached: true });
}

/** What the open action's fields say now, as the server takes them. */
function rqValues(form, a) {
  const out = {};
  for (const f of a.fields || []) {
    const els = [...form.querySelectorAll(`[data-rq-field="${CSS.escape(f.name)}"]`)];
    if (f.type === 'checks') out[f.name] = els.filter((x) => x.checked).map((x) => x.value);
    else if (f.type === 'check') out[f.name] = Boolean(els[0]?.checked);
    else out[f.name] = els[0]?.value ?? '';
  }
  return out;
}

/** Puts what was typed back into the form, drawn anew. */
function rqRestore(form, a) {
  const kept = rq.values[a.id];
  if (!kept) return;
  for (const f of a.fields || []) {
    const els = [...form.querySelectorAll(`[data-rq-field="${CSS.escape(f.name)}"]`)];
    if (!(f.name in kept)) continue;
    if (f.type === 'checks') for (const x of els) x.checked = kept[f.name].includes(x.value);
    else if (f.type === 'check') { if (els[0]) els[0].checked = kept[f.name]; } else if (els[0]) els[0].value = kept[f.name];
  }
}

/** Asks what the open action would do with the values it has (a dry run), and shows it. */
async function rqTry(key, a, values) {
  rq.tries = (rq.tries || 0) + 1;
  const seq = rq.tries;
  rq.preview[a.id] = { loading: true };
  const res = await fetch('/api/requests/resolve', {
    method: 'POST', credentials: 'same-origin', redirect: 'manual', body: JSON.stringify({ key, action: a.id, values, dryRun: true }),
  }).then(async (r) => ({ ok: r.ok, body: await r.json().catch(() => ({})) })).catch((e) => ({ ok: false, body: { error: e.message } }));
  if (seq !== rq.tries || rq.key !== key) return;
  rq.preview[a.id] = res.ok ? { text: res.body.preview || '' } : { error: res.body.error || 'Preview failed.' };
  redrawRequest(key);
}

/** Decides request `key` by action `a`, with `values`; the thread shows what came of it. */
async function rqDecide(key, a, values) {
  rq.busy = true;
  rq.error = null;
  redrawRequest(key);
  const res = await fetch('/api/requests/resolve', {
    method: 'POST', credentials: 'same-origin', redirect: 'manual', body: JSON.stringify({ key, action: a.id, values }),
  }).then(async (r) => ({ ok: r.ok, body: await r.json().catch(() => ({})) })).catch((e) => ({ ok: false, body: { error: e.message } }));
  rq.busy = false;
  if (rq.key !== key) return;
  if (res.body.thread) state.cache.set(key, { data: res.body.thread, at: Date.now() });
  if (res.ok) {
    Object.assign(rq, { open: null, values: {}, preview: {} });
    toast(plain(res.body.done || 'Done.'));
  } else {
    rq.error = res.body.error || 'Something went wrong. Try again.';
  }
  rqList.at = 0;
  redrawRequest(key);
  loadInbox();
}

/** Writes the log box's text into request `key`'s decision log. */
async function rqNote(key) {
  const box = $('rqnote');
  const text = box?.value.trim();
  if (!text || rq.noting) return;
  rq.noting = true;
  $('rqsend').disabled = true;
  const res = await fetch('/api/requests/note', {
    method: 'POST', credentials: 'same-origin', redirect: 'manual', body: JSON.stringify({ key, text }),
  }).then(async (r) => ({ ok: r.ok, body: await r.json().catch(() => ({})) })).catch((e) => ({ ok: false, body: { error: e.message } }));
  rq.noting = false;
  // The box is kept as it is drawn (its HTML has not changed): free again.
  if ($('rqsend')) $('rqsend').disabled = false;
  if (!res.ok) {
    toast(`Not saved: ${res.body.error || 'something went wrong'}.`);
    return;
  }
  state.composers.delete(key);
  if ($('rqnote') && state.open === key) $('rqnote').value = '';
  state.cache.set(key, { data: res.body.thread, at: Date.now() });
  // A question's answer, typed: what came of it, as its buttons say.
  if (res.body.done) {
    Object.assign(rq, { open: null, values: {}, preview: {} });
    toast(plain(res.body.done));
  }
  rqList.at = 0;
  redrawRequest(key);
  loadInbox();
}

/** The decision card's and the log box's controls. */
function wireRequest(key, data) {
  const pane = $('pane');
  const box = pane.querySelector('.rq');
  const acts = data.request.actions || [];
  for (const b of box?.querySelectorAll('[data-rq-act]') || []) {
    const a = acts.find((x) => x.id === b.dataset.rqAct);
    b.onclick = () => {
      rq.error = null;
      // Nothing to say, fill in or try first: done at once.
      if (!a.fields?.length && !a.hint && !a.ask && !a.preview) { rqDecide(key, a, {}); return; }
      rq.open = rq.open === a.id ? null : a.id;
      redrawRequest(key);
      if (rq.open && a.preview && !rq.preview[a.id]) rqTry(key, a, rqValues(pane.querySelector('.rq-form'), a));
      pane.querySelector('.rq-form input, .rq-form textarea, .rq-form select, .rq-form .rq-do')?.focus({ preventScroll: true });
      pane.querySelector('.rq')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    };
  }
  const form = box?.querySelector('.rq-form');
  const a = form && acts.find((x) => x.id === form.dataset.rqForm);
  if (form && a) {
    rqRestore(form, a);
    const clears = [...form.querySelectorAll('[data-rq-clear]')];
    const canClear = () => { for (const b of clears) b.disabled = !$(b.dataset.rqClear)?.value; };
    canClear();
    for (const b of clears) {
      b.onclick = (e) => {
        e.preventDefault();
        const el = $(b.dataset.rqClear);
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.focus();
      };
    }
    form.oninput = (e) => {
      canClear();
      const was = rq.values[a.id] || {};
      const now = rqValues(form, a);
      // A field that follows another (the welcome names the team) changes with it, until written by hand.
      for (const f of a.fields || []) {
        if (!f.by) continue;
        const el = form.querySelector(`[data-rq-field="${CSS.escape(f.name)}"]`);
        if (e.target === el) el.dataset.touched = '1';
        else if (e.target.dataset.rqField === f.by.field && !el.dataset.touched && f.by.values[now[f.by.field]] !== undefined) {
          el.value = f.by.values[now[f.by.field]];
          now[f.name] = el.value;
        }
      }
      rq.values[a.id] = now;
      // What it would do depends on what is checked (a follow): tried again.
      if (a.preview && (a.fields || []).some((f) => f.type === 'check' && was[f.name] !== now[f.name])) rqTry(key, a, now);
    };
    form.onchange = form.oninput;
    form.querySelector('[data-rq-cancel]').onclick = () => { Object.assign(rq, { open: null, error: null }); redrawRequest(key); };
    form.onsubmit = (e) => {
      e.preventDefault();
      if (rq.busy) return;
      const values = rqValues(form, a);
      rq.values[a.id] = values;
      rqDecide(key, a, values);
    };
  }
  const note = $('rqnote');
  if (!note) return;
  const kept = state.composers.get(key)?.text || '';
  if (note.value !== kept && document.activeElement !== note) note.value = kept;
  growReply(note);
  note.oninput = () => { state.composers.set(key, { text: note.value, from: '', base: null }); growReply(note); };
  note.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !TOUCH_ONLY.matches) { e.preventDefault(); rqNote(key); }
  };
  $('rqsend').onclick = (e) => { e.preventDefault(); rqNote(key); };
}

// Keeping the pointer on Send for a second (or pressing it for a second on touch) shows
// more ways to send above it: Save draft (the text as the thread's draft), and Resolve (with
// text, it sends the reply first).
const sendHold = { timer: null, hide: null, held: false };
function wireHoldMenu(key, thread) {
  const wrap = document.querySelector('.sendwrap');
  const menu = $('hold');
  const btn = $('resolve');
  const save = $('savedraft');
  if (!wrap || !menu) return;
  const label = () => {
    const text = $('reply')?.value.trim();
    const d = state.cache.get(key)?.data?.draft;
    save.hidden = !text;
    save.textContent = d ? 'Update draft' : 'Save draft';
    if (!btn) return;
    if (btn.dataset.mine) btn.textContent = btn.dataset.undo;
    else btn.textContent = text ? 'Send and resolve' : 'Resolve';
  };
  const show = () => { label(); menu.hidden = save.hidden && !btn; };
  const hide = () => { menu.hidden = true; };
  $('send').onpointerenter = (e) => {
    if (e.pointerType === 'touch') return;
    clearTimeout(sendHold.hide);
    clearTimeout(sendHold.timer);
    sendHold.timer = setTimeout(show, 1000);
  };
  $('send').onpointerdown = (e) => {
    sendHold.held = false;
    if (e.pointerType !== 'touch') return;
    clearTimeout(sendHold.timer);
    sendHold.timer = setTimeout(() => { sendHold.held = true; show(); }, 1000);
  };
  $('send').onpointerup = () => clearTimeout(sendHold.timer);
  $('send').onpointercancel = () => clearTimeout(sendHold.timer);
  // A long press on touch would open the context menu instead.
  $('send').oncontextmenu = (e) => e.preventDefault();
  wrap.onpointerenter = () => clearTimeout(sendHold.hide);
  wrap.onpointerleave = (e) => {
    // A finger leaves as it lifts: the menu it held open stays until a tap elsewhere.
    if (e.pointerType === 'touch') return;
    clearTimeout(sendHold.timer);
    sendHold.hide = setTimeout(hide, 500);
  };
  save.onclick = () => { hide(); saveDraft(key, $('reply')?.value || '', undefined, { fromBox: true }); };
  if (!btn) return;
  btn.onclick = async () => {
    hide();
    if (!btn.dataset.mine && ($('reply')?.value.trim() || state.attachments.get(key)?.length) && !(await send(key, thread))) return;
    toggleResolve();
  };
}

// ---------------------------------------------------------------- drafts
// A thread carries at most one draft, which everyone on the team that owns the channel sees
// and may change, send or discard. It waits on its own line under the reply box, not in it:
// the reply box is yours, and a draft never replaces what you typed. Resting the pointer on
// the line, or moving the keyboard focus into it, shows the draft in the box, in place, and
// gives the box back as it was when the pointer or focus leaves. Clicking the line (tapping
// it, on touch) takes the draft into the box to edit, after anything you had typed there. The
// line also sends the draft as it is: as you, or as the opspile app where the channel lets it
// post. Each thread remembers what you typed in it and did not save, in this browser
// (`saveComposers`), until it is sent or emptied. A box
// that took the draft in (`base`, its version) and still holds it unchanged follows it as
// colleagues change or discard it.
/**
 * What a reply box holds, from its `{ text, from, base }`: `empty`, `own` text, the `draft` it took
 * in and has not changed, or a draft it has `diverged` from. Only `draft` follows the draft.
 */
function boxState(c) {
  if (c?.base && c.text === c.from) return 'draft';
  if (!c || !c.text.trim()) return 'empty';
  return c.base ? 'diverged' : 'own';
}

/** The composer state of a thread: its text, and the draft version it took in. */
function composerFor(key, draft) {
  let c = state.composers.get(key);
  if (boxState(c) === 'draft' && c.base !== draft?.updated_at) {
    // It holds the draft unchanged, and the draft changed or went: it follows.
    if (!draft) mention.picked.delete(key);
    c = draft ? takeDraft(key, draft, '') : { text: '', from: '', base: null };
    state.composers.set(key, c);
  }
  if (!c) {
    c = { text: '', from: '', base: null };
    state.composers.set(key, c);
  }
  return c;
}

/** `text` with draft `d` in it: the draft alone in an empty box, else after what is there. */
const withDraft = (text, d) => (text.trim() && text !== d.body ? `${text.trimEnd()}\n\n${d.body}` : d.body);

/** The composer state once draft `d` is taken into `text`; its mentions come along. */
function takeDraft(key, d, text) {
  pickMentions(key, d.mentions);
  return { text: withDraft(text, d), from: d.body, base: d.updated_at };
}

/** A draft's mentions (`list`), as picked in the reply box of thread `key`. */
function pickMentions(key, list) {
  if (!list?.length) return;
  if (!mention.picked.has(key)) mention.picked.set(key, new Map());
  for (const m of list) {
    mention.picked.get(key).set(m.name, m);
    mention.names.add(m.name);
  }
}

/** The composer took this version of the draft in (and was not emptied since). */
const tookDraft = (c, d) => Boolean(c && d && c.base === d.updated_at && c.text.trim());

function growReply(box) {
  box.style.height = 'auto';
  const max = parseFloat(getComputedStyle(box).maxHeight) || 180;
  box.style.height = `${Math.min(max, box.scrollHeight)}px`;
}

// The reply box's rows that come and go: the tray of files over it, and the lines under it (the
// draft's, the command cards). One that shows within the open thread grows into its place, and
// one that goes folds away, faster, so that the reply box slides instead of jumping. A row of the
// reply box's (a flex box that wraps) takes its gap at once, however low it is: that gap is made
// up for, until the row is all there, on the row after it (its top margin), else on the reply
// box's padding at that edge. What is there as a thread opens is there at once, and those who ask
// the browser for less motion get none.

/** The rows' motion `in` or `out`, as the stylesheet says (--fold-in, --fold-out). */
function foldTiming(el, dir) {
  const s = getComputedStyle(el);
  return {
    duration: parseFloat(s.getPropertyValue(`--fold-${dir}`)) || 0,
    easing: s.getPropertyValue(`--fold-${dir}-ease`).trim() || 'ease',
  };
}

/**
 * Shows (`show`) or hides row `el` of the reply box, once `apply` changed what it holds; `done`
 * runs once it is hidden (it holds what it held while it folds away, inert). With `animate` (a
 * change within the thread) it grows or folds, from where it is if it is on its way; with
 * `resize` too, it slides to its new height when it stays. `edge` is the reply box's edge it is
 * next to when no row follows it: `top` for the tray, the first row.
 */
function foldRow(el, show, {
  animate = false, resize = true, edge = 'bottom', apply, done,
} = {}) {
  const box = el.closest('.composer');
  // How far it is there: 0 hidden, 1 all there, between while it grows or folds.
  const k0 = el.hidden ? 0 : Number(el.__fold ? getComputedStyle(el).opacity : 1);
  const from = el.hidden ? 0 : el.getBoundingClientRect().height;
  for (const a of el.__fold || []) a.cancel();
  el.__fold = null;
  el.classList.remove('folding');
  apply?.();
  el.hidden = false;
  const k1 = show ? 1 : 0;
  const to = show ? el.getBoundingClientRect().height : 0;
  if (!animate || REDUCED_MOTION.matches || !box || !el.getClientRects().length
    || (show && k0 === 1 && !resize) || (k0 === k1 && Math.abs(from - to) < 1)) {
    el.hidden = !show;
    el.inert = false;
    if (!show) done?.();
    return;
  }
  el.inert = !show;
  const s = getComputedStyle(el);
  const pad = [parseFloat(s.paddingTop) || 0, parseFloat(s.paddingBottom) || 0];
  const at = (k, h) => ({
    height: `${h}px`, paddingTop: `${pad[0] * k}px`, paddingBottom: `${pad[1] * k}px`, opacity: k,
  });
  // It leaves faster than it comes; staying, it slides to its new height as it would come.
  const timing = { ...foldTiming(el, show ? 'in' : 'out'), fill: 'forwards' };
  const anims = [el.animate([at(k0, from), at(k1, to)], timing)];
  const gap = parseFloat(getComputedStyle(box).rowGap) || 0;
  if (gap && k0 !== k1) {
    let next = edge === 'top' ? null : el.nextElementSibling;
    while (next && !next.getClientRects().length) next = next.nextElementSibling;
    const [target, prop] = next ? [next, 'marginTop'] : [box, edge === 'top' ? 'paddingTop' : 'paddingBottom'];
    // A padding is never below 0, so it is not added to: it is set, from what it is at rest.
    const base = next ? 0 : parseFloat(getComputedStyle(box)[prop]) || 0;
    const off = (k) => `${next ? -gap * (1 - k) : Math.max(0, base - gap * (1 - k))}px`;
    anims.push(target.animate([{ [prop]: off(k0) }, { [prop]: off(k1) }], { ...timing, composite: next ? 'add' : 'replace' }));
  }
  el.__fold = anims;
  el.classList.add('folding');
  settled(anims[0], () => {
    // Another change took over from this one.
    if (el.__fold !== anims) return;
    el.__fold = null;
    el.classList.remove('folding');
    el.inert = false;
    if (!show) { el.hidden = true; done?.(); }
    for (const a of anims) a.cancel();
  });
}

// Threads whose draft line shows all of the draft ("View draft"), not only how it starts.
const draftOpen = new Set();

// The sources of a draft: what an agent says the draft rests on, as links on the draft's line.
// Only the inbox has them; a reply never does. Resting the pointer on one, or moving the
// keyboard focus to it, shows the page beside the draft, to check one against the other: in a
// frame where the site allows that, else as Markdown (GET /api/draft/source says which). A Slack
// or Teams message is the card a link to it in a thread is (`view: 'message'`), its time opening
// it here, and the popover only as tall as that. It stays while the pointer is on it. Clicking a source opens it in a new tab, also on touch.
// The popover hangs off the page, not the line, so a live update leaves its frame alone.
const SOURCE_DELAY = 180;
const SOURCE_GRACE = 300;
const SOURCE_SIDE_BY_SIDE = 860; // the pane's width from which a source fits beside the draft
const sourcePop = {
  el: null, key: null, url: null, message: null, timer: 0,
};
const sourceViews = new Map(); // `thread\0url` -> the promise of how to show it

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };
const sourceLink = (u, label, cls = '', attrs = '') => `<a${cls ? ` class="${cls}"` : ''} href="${esc(u)}" target="_blank" rel="noopener noreferrer"${attrs}>${label}</a>`;

/** The line of a draft's sources, or nothing. */
function sourcesLine(d, thread = '') {
  const files = draftFilesLine(d, thread);
  if (!d.sources?.length) return files ? `<span class="srcs">${files}</span>` : '';
  const links = d.sources.map((s, i) => sourceLink(s.url, esc(s.title || hostOf(s.url)), 'src', ` data-source="${i}" title="${esc(s.url)}"`));
  return `<span class="srcs">${files}<span class="lb" title="Not sent to the customer">Sources</span>${links.join('')}</span>`;
}

// The draft's pictures (src/draftfiles.js), such as a screenshot the agent took: they go with it
// when it is sent, as you or as the bot, and into the tray when you take it into the reply box.
const draftFileUrl = (thread, f) => `/api/draft/file?thread=${encodeURIComponent(thread)}&id=${encodeURIComponent(f.id)}`;

/** The draft's pictures on its line: each opens in a new tab. */
function draftFilesLine(d, thread) {
  if (!d.files?.length || !thread) return '';
  const pics = d.files.map((f) => `<a class="dfile" href="${esc(draftFileUrl(thread, f))}" target="_blank" rel="noopener" title="${esc(`${f.name}, ${fileSize(f.size)}`)}"><img src="${esc(draftFileUrl(thread, f))}" alt="${esc(f.name)}" loading="lazy"></a>`);
  return `<span class="lb" title="Sent to the customer with the draft">Attachments</span>${pics.join('')}`;
}

/** The draft's pictures as files, to send or put in the tray; null when one could not be had. */
async function draftFiles(key, d) {
  if (!d?.files?.length) return [];
  try {
    return await Promise.all(d.files.map(async (f) => {
      const res = await fetch(draftFileUrl(key, f), { credentials: 'same-origin', redirect: 'manual' });
      if (!res.ok) throw new Error(res.status === 404 ? `${f.name} expired (draft files are kept for 30 days)` : `${f.name} could not be loaded (${res.status})`);
      return new File([await res.blob()], f.name, { type: f.type });
    }));
  } catch (e) {
    toast(`Nothing was sent: ${e.message}.`);
    return null;
  }
}

function sourceView(key, url) {
  const k = `${key}\u0000${url}`;
  if (!sourceViews.has(k)) {
    sourceViews.set(k, get(`/api/draft/source?thread=${encodeURIComponent(key)}&url=${encodeURIComponent(url)}`)
      .catch(() => ({ view: 'none', url, reason: 'The page could not be looked at.' })));
  }
  return sourceViews.get(k);
}

// A Teams message link (src/messagelinks.js); Slack's are `Markdown.slackMessageKey`'s.
const TEAMS_MESSAGE = /^https:\/\/(?:[a-z0-9-]+\.)*teams\.(?:microsoft\.com|cloud\.microsoft)\/l\/message\//i;
/** A link to a Slack or Teams message: the Worker answers it with the message, not a page. */
const chatLink = (u) => Boolean(Markdown.slackMessageKey(u)) || TEAMS_MESSAGE.test(u);

/** A cited message as a link to it in a thread shows it (src/ui-markdown.js). */
function messageSource(m) {
  const authorKey = m.authorKey || (m.author ? profileKey(null, { name: m.author, platform: m.source || 'slack' }) : '');
  return Markdown.quoteCardFromHit({ ...m, authorKey, href: pileHref(m.thread) });
}

function sourceBody(v) {
  if (v.view === 'message') return `<div class="bubble">${messageSource(v.message)}</div>`;
  if (v.view === 'frame') {
    // No top navigation, no forms, no cookies of the viewer's: an agent picked this page, and
    // what agents read is written by strangers. The header above it says whose page it is.
    return `<iframe src="${esc(v.url)}" title="The source" sandbox="allow-scripts allow-same-origin allow-popups" credentialless referrerpolicy="no-referrer"></iframe>`;
  }
  if (v.view === 'markdown') return `<div class="bubble">${md(v.text)}</div>`;
  return `<p class="none">${esc(v.reason || 'This page cannot be shown here.')} ${sourceLink(v.url, 'Open in a new tab')}.</p>`;
}

/** The popover, under the page's body; made when first used. */
function sourcePopEl() {
  if (sourcePop.el) return sourcePop.el;
  const el = document.createElement('section');
  el.className = 'srcpop s2-float s2-up';
  el.hidden = true;
  el.setAttribute('aria-label', 'Source of the draft');
  el.addEventListener('pointerenter', () => clearTimeout(sourcePop.timer));
  el.addEventListener('pointerleave', leaveSource);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); hideSource(); }
  });
  // A cited message's time: the message, here (another thread opens at it).
  el.addEventListener('click', (e) => {
    const m = sourcePop.message;
    if (!m || !e.target.closest('a[data-thread]') || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return;
    e.preventDefault();
    hideSource();
    openMessage(m.thread, m.id);
  });
  addEventListener('resize', hideSource);
  document.body.append(el);
  sourcePop.el = el;
  return el;
}

/**
 * Over the pane: its right half above the draft's line, in a narrow one above the reply box.
 * Down to the pane's top, or (`fit`, a message) as tall as what it shows, up to there.
 */
function placeSource(el, under, wide, fit = false) {
  const pane = $('pane').getBoundingClientRect();
  const top = pane.top + 8;
  const bottom = under.getBoundingClientRect().top - 6;
  el.style.left = `${wide ? pane.left + pane.width / 2 : pane.left + 8}px`;
  el.style.right = `${innerWidth - pane.right + 12}px`;
  el.style.top = fit ? 'auto' : `${top}px`;
  el.style.maxHeight = fit ? `${Math.max(0, bottom - top)}px` : '';
  el.style.bottom = `${innerHeight - bottom}px`;
}

async function showSource(key, i) {
  clearTimeout(sourcePop.timer);
  const s = state.cache.get(key)?.data?.draft?.sources?.[i];
  const line = $('draftbar');
  if (!s || !line || state.open !== key || sourcePop.url === s.url) return;
  const el = sourcePopEl();
  Object.assign(sourcePop, { key, url: s.url, message: null });
  el.innerHTML = `<div class="head"><b>${esc(s.title || hostOf(s.url))}</b><span class="host">${esc(hostOf(s.url))}</span>
    <span class="only">Only your team sees this</span>${sourceLink(s.url, 'Open ↗')}</div>
    ${s.quote ? `<blockquote class="bubble">${md(s.quote)}</blockquote>` : ''}<div class="view"><p class="none">Loading…</p></div>`;
  el.hidden = false;
  const composerEl = line.closest('.composer');
  const wide = $('pane').getBoundingClientRect().width >= SOURCE_SIDE_BY_SIDE;
  composerEl.classList.toggle('checking', wide);
  const box = $('reply');
  if (box) growReply(box);
  placeSource(el, wide ? line : composerEl, wide, chatLink(s.url));
  const v = await sourceView(key, s.url);
  if (sourcePop.url !== s.url) return;
  sourcePop.message = v.view === 'message' ? v.message : null;
  el.querySelector('.view').innerHTML = sourceBody(v);
}

function hideSource() {
  clearTimeout(sourcePop.timer);
  if (!sourcePop.url) return;
  Object.assign(sourcePop, { key: null, url: null, message: null });
  const { el } = sourcePop;
  el.hidden = true;
  afterFade(el, () => { el.innerHTML = ''; });
  const box = $('reply');
  $('draftbar')?.closest('.composer')?.classList.remove('checking');
  if (box) growReply(box);
}

function leaveSource() {
  clearTimeout(sourcePop.timer);
  if (sourcePop.url) sourcePop.timer = setTimeout(hideSource, SOURCE_GRACE);
}

function wireSources(el) {
  el.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const a = e.target.closest('[data-source]');
    if (!a) { leaveSource(); return; }
    clearTimeout(sourcePop.timer);
    sourcePop.timer = setTimeout(() => showSource(el.__key, Number(a.dataset.source)), SOURCE_DELAY);
  });
  el.addEventListener('pointerleave', leaveSource);
  el.addEventListener('focusin', (e) => {
    if (e.target.matches('[data-source]:focus-visible')) showSource(el.__key, Number(e.target.dataset.source));
  });
  el.addEventListener('focusout', (e) => {
    if (!sourcePop.el?.contains(e.relatedTarget)) leaveSource();
  });
}

// The thread whose draft line the pointer opened (in `draftOpen`), once it rested there for
// HOVER_DELAY_MS (`timer`); it closes as the pointer leaves. The line grows upwards from the
// pane's bottom edge, so it stays under the pointer; the delay keeps one passing by from opening it.
const HOVER_DELAY_MS = 300;
const draftPeek = { key: null, timer: 0 };

/**
 * The draft as the line shows it, as the thread will once it is sent: Markdown, rendered as a
 * message is (`md`, with the images of thread `thread`). Viewed (`open`), all of it; closed, how
 * it starts, on one line (`.line`: its line breaks are spaces, and the stylesheet runs its blocks
 * on and leaves out images).
 */
const viewedDraft = (d, thread, open = true) => {
  const html = md(d.body, thread);
  // Closed, a line break (`<br>`, from a single newline) is a space: Chrome gives a `<br>` no
  // pseudo-elements, so the stylesheet cannot turn it into one, and the line would break.
  return `<div class="tx md bubble${open ? '' : ' line'}">${open ? html : html.replace(/<br\s*\/?>/g, ' ')}</div>`;
};

/**
 * The draft's translation (`tr`, from `draftTranslationOf`) under its text, as the text shows:
 * all of it, or how it starts. Not `.tx`: a part selected in it is never what is sent.
 */
const translatedDraft = (tr, thread, open = true) => {
  const html = md(tr.text, thread);
  const to = readerLanguage();
  const title = `Machine-translated from ${languageName(tr.from)} into ${languageName(to)}. The draft is sent as written, in ${languageName(tr.from)}.`;
  return `<div class="tl${open ? '' : ' line'}" lang="${esc(to)}"><span class="lb" title="${esc(title)}">Translation</span><div class="md bubble${open ? '' : ' line'}">${open ? html : html.replace(/<br\s*\/?>/g, ' ')}</div></div>`;
};

// The draft line's icons, drawn as the page's others are (16 by 16, a 1.5 stroke).
const ICON = (paths) => `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
const DRAFT_ICONS = {
  draft: ICON('<path d="M9.2 1.8H4.3a1 1 0 0 0-1 1v10.4a1 1 0 0 0 1 1h7.4a1 1 0 0 0 1-1V5.3z"/><path d="M9.2 1.8v3.5h3.5M5.6 8.5h4.8M5.6 11h3"/>'),
  view: ICON('<path d="M1.5 8S3.9 3.5 8 3.5 14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>'),
  pin: ICON('<path d="M5.5 1.8h5M6.3 1.8v4.4L3.8 9h8.4L9.7 6.2V1.8M8 9v5.2"/>'),
  hide: ICON('<path d="M6.4 3.7A6.6 6.6 0 0 1 8 3.5c4.1 0 6.5 4.5 6.5 4.5a11 11 0 0 1-1.7 2.3M4.3 4.9A10.6 10.6 0 0 0 1.5 8S3.9 12.5 8 12.5a6.4 6.4 0 0 0 3.5-1"/><path d="M6.6 6.6a2 2 0 0 0 2.8 2.8M2 2l12 12"/>'),
  edit: ICON('<path d="M10.9 2.3a1.5 1.5 0 0 1 2.1 2.1L5.6 11.8l-2.9.8.8-2.9z"/><path d="M9.6 3.6l2.1 2.1M8.5 13.7h5"/>'),
  add: ICON('<path d="M2.5 3.5h9M2.5 7h9M2.5 10.5h5M12 9.5v4.5M9.8 11.8h4.4"/>'),
  discard: ICON('<path d="M2.5 4.3h11M6.2 4.3V2.6h3.6v1.7M3.9 4.3l.6 8.8a1 1 0 0 0 1 .9h5a1 1 0 0 0 1-.9l.6-8.8M6.6 7v4.3M9.4 7v4.3"/>'),
  me: ICON('<path d="M14.2 1.8L7 9M14.2 1.8L9.6 14.2 7 9 1.8 6.4z"/>'),
  bot: ICON('<rect x="2.5" y="5" width="11" height="8.5" rx="2.2"/><path d="M8 5V2.4M5.8 8.6v1.2M10.2 8.6v1.2M1 9v1.8M15 9v1.8"/>'),
};
// What the draft line's buttons say with a part of the draft selected (`markPart`).
const DRAFT_PART = {
  add: ['Add selection to reply', 'Add the selected part of the draft to your reply'],
  edit: ['Edit selection', 'Put the selected part of the draft in the reply box'],
  bot: ['Send selection as bot', 'Post the selected part as the bot and discard the rest'],
  me: ['Send selection as me', 'Post the selected part as you and discard the rest'],
};
const draftPartLabels = (k) => ` data-part="${DRAFT_PART[k][0]}" data-part-title="${DRAFT_PART[k][1]}"`;
/** A quiet, icon-only button of the draft line: what it does is its label (and tooltip). */
const draftTool = (act, icon, label, title, more = '') => `<button class="ico ${act}" data-draft="${act}" aria-label="${label}" title="${title}"${more}>${DRAFT_ICONS[icon]}</button>`;

/**
 * The draft line's markup: who saved draft `d` and when, how it starts, or all of it once
 * viewed (`open`), and, at the bottom, what to do with it. Its tools are icons: View draft (opens and closes
 * it; open only while the pointer rests on it, `peek`, it is Keep draft open instead), `editable` (taking it into the reply box: Edit, or Add to reply after your `own` text)
 * and `discard`. Sending it is labelled, the person's own Send as me last: `asBot` and `asMe`.
 * With a part of the draft selected, Edit and the sends take that part (`DRAFT_PART`).
 * `note` says where the draft stands; `thread` is the draft's, for the images it shows;
 * `translation` its translation into your language, under it (`draftTranslationOf`).
 */
function draftLine(d, {
  thread = '', open = false, peek = false, own = false, note = '', editable = false, asMe = false, asBot = false, discard = false,
  translation = null,
} = {}) {
  const view = ` aria-expanded="${open}" aria-controls="draft-text"`;
  let tools;
  if (open && peek) tools = [draftTool('view', 'pin', 'Keep draft open', 'Keep draft open', `${view} aria-pressed="false"`)];
  else if (open) tools = [draftTool('view', 'hide', 'Hide draft', 'Hide draft', view)];
  else tools = [draftTool('view', 'view', 'View draft', 'View the whole draft', view)];
  if (editable) {
    tools.push(own
      ? draftTool('edit', 'add', 'Add to reply', 'Add the draft to your reply', draftPartLabels('add'))
      : draftTool('edit', 'edit', 'Edit', 'Edit: put the draft in the reply box', draftPartLabels('edit')));
  }
  if (discard) tools.push(draftTool('discard', 'discard', 'Discard', 'Discard: throw the draft away, for everyone on the team'));
  const sends = [];
  if (asBot) sends.push(`<button data-draft="bot" class="asbot" title="Post as the bot"${draftPartLabels('bot')}>${DRAFT_ICONS.bot}<span>Send as bot</span></button>`);
  if (asMe) sends.push(`<button data-draft="me" class="asme" title="Post as you"${draftPartLabels('me')}>${DRAFT_ICONS.me}<span>Send as me</span></button>`);
  const lang = translation ? `, in ${esc(languageName(translation.from))}` : '';
  return `<div class="dl"><div class="head"><span class="pen">${DRAFT_ICONS.draft}Draft</span><span class="by">by ${esc(draftBy(d))}, ${ago(d.updated_at)}${lang}${note}</span></div>
      <div class="pv" id="draft-text">${viewedDraft(d, thread, open)}${translation ? translatedDraft(translation, thread, open) : ''}</div>${sourcesLine(d, thread)}
      <span class="tools">${tools.join('')}</span>${sends.length ? `<span class="sends">${sends.join('')}</span>` : ''}</div>`;
}

/**
 * The thread's draft as its line shows it. A draft on its way (its reply shows in the feed,
 * sending) is not offered again; it comes back if the reply fails.
 */
function lineDraft(key) {
  const d = state.cache.get(key)?.data?.draft;
  const going = d && state.sending.some((p) => p.thread === key && p.base === d.updated_at && p.status !== 'failed');
  return going ? null : d;
}

/** The draft line: who saved the draft, when, how it starts (or all of it), and what to do. */
function renderDraftBar(key, force = false) {
  const el = $('draftbar');
  if (!el || state.open !== key) return;
  // The line the pointer opened is another thread's, or a new line not under the pointer.
  if (draftPeek.key && (draftPeek.key !== key || (el.__html === undefined && !el.matches(':hover')))) {
    draftOpen.delete(draftPeek.key);
    draftPeek.key = null;
  }
  const data = state.cache.get(key)?.data;
  const d = lineDraft(key);
  const box = $('reply');
  const readonly = state.data?.me?.readonly;
  const c = state.composers.get(key);
  const translation = d ? draftTranslationOf(key, d) : null;
  let html = '';
  if (d) {
    const took = box && tookDraft(c, d);
    let note = '';
    if (took) note = c.text === d.body ? ', in the reply box' : ', in the reply box, edited';
    else if (c?.base && box && c.text.trim()) note = ', changed since you copied it';
    html = draftLine(d, {
      thread: key,
      open: draftOpen.has(key),
      peek: draftPeek.key === key,
      own: Boolean(box && !took && c?.text.trim()),
      note,
      editable: Boolean(box && !took && !readonly),
      asMe: Boolean(box && !readonly && !joinOut(key)),
      asBot: Boolean(data.can_post_as_bot),
      discard: !readonly,
      translation,
    });
  }
  if (force || el.__html !== html) {
    // A change in the open thread's line grows or folds it; a line that comes with the thread
    // is there at once. On a phone the line is in the drawer, and the drawer is what moves.
    const animate = el.__html !== undefined && el.__key === key && !LINES_DRAWER.matches;
    // Opening or closing the draft grows or shrinks its text (`resizeDraft`), not the line.
    const was = el.__key === key && !el.hidden ? el.querySelector('.pv') : null;
    const from = was && {
      height: was.getBoundingClientRect().height, open: el.classList.contains('open'), kids: [...was.children], top: was.scrollTop,
    };
    // A translation that came (or went), the draft open or closed as it was: the line slides.
    const tl = translation ? `${d.updated_at}|${translation.text}` : '';
    const slide = Boolean(from && d) && from.open === draftOpen.has(key) && (el.__tl || '') !== tl;
    el.__html = html;
    el.__tl = tl;
    foldRow(el, Boolean(d), {
      animate,
      // Opening and closing the draft (View draft, the pointer resting on it) is not this.
      resize: slide,
      apply: () => {
        if (!d) return;
        el.innerHTML = html;
        el.classList.toggle('open', draftOpen.has(key));
      },
      done: () => {
        el.innerHTML = '';
        el.classList.toggle('open', draftOpen.has(key));
      },
    });
    if (from && d && !el.__fold) resizeDraft(el, from);
  }
  if (sourcePop.url && !d?.sources?.some((s) => s.url === sourcePop.url)) hideSource();
  el.__key = key;
  if (!el.__wired) wireDraftBar(el);
  renderLines(key);
}

/**
 * The draft line, opened or closed (`from`: how its text was, re-rendered), grows to all of the
 * draft or shrinks back to its line instead of jumping: opening, it settles (ease-out), and it
 * closes faster (ease-in), with all of the draft shown as it goes; the timings are the
 * stylesheet's (`--draft-open`, `--draft-close`). A line re-rendered as it moves goes on from
 * where it is; one re-rendered otherwise (a live update) does not move. Its bottom edge stays, so
 * opening only grows the line around a pointer on it.
 */
function resizeDraft(el, from) {
  const pv = el.querySelector('.pv');
  const open = el.classList.contains('open');
  const moving = el.__resize?.playState === 'running';
  el.__resize?.cancel();
  el.__resize = null;
  if (!pv || (open === from.open && !moving) || REDUCED_MOTION.matches) return;
  const to = pv.getBoundingClientRect().height;
  if (Math.abs(to - from.height) < 1) return;
  const css = getComputedStyle(el);
  const timing = (name) => ({
    duration: parseFloat(css.getPropertyValue(`--draft-${name}`)) || 0,
    easing: css.getPropertyValue(`--draft-${name}-ease`).trim() || 'ease',
  });
  const line = [...pv.children];
  // Closing, the line keeps showing all of the draft (and its translation), scrolled as it was,
  // until it is one line.
  const shut = !open && from.kids?.[0] && !from.kids[0].classList.contains('line');
  if (shut) {
    pv.replaceChildren(...from.kids);
    pv.scrollTop = from.top;
  }
  pv.classList.add('resizing');
  const anim = pv.animate([{ height: `${from.height}px` }, { height: `${to}px` }], timing(open ? 'open' : 'close'));
  el.__resize = anim;
  settled(anim, () => {
    if (el.__resize !== anim) return;
    el.__resize = null;
    pv.classList.remove('resizing');
    if (shut && pv.firstElementChild === from.kids[0]) pv.replaceChildren(...line);
  });
}

/**
 * What the draft line answers: clicks and Escape, and the pointer resting on it. View draft opens
 * all of the draft, the same with a mouse and on touch, and it stays open (in the thread, the
 * sidebar, wherever the pointer goes) until Hide draft or Escape; a mouse resting on the line
 * for HOVER_DELAY_MS opens it too, until it leaves (`draftPeek`), and the button then keeps it
 * open: Keep draft open, which was Hide draft and closed what the pointer had just opened.
 * Opening grows the line upwards, so it stays under the pointer instead of leaving it, closing
 * and opening again, over and over; its buttons are at its bottom, so they stay where they were.
 * Text selected in it keeps a line the pointer opened open, as View draft does: closing it (or
 * opening it) draws the text again, and the selection would go with it, nothing left to copy. A
 * drag that selects often goes past the line's edge. With a part of its text selected, Edit and
 * the sends take that part (`draftPart`); double-clicking the text edits all of it, as Edit does.
 */
function wireDraftBar(el) {
  el.__wired = true;
  wireSources(el);
  const selected = () => {
    const sel = getSelection();
    return Boolean(sel && !sel.isCollapsed && (el.contains(sel.anchorNode) || el.contains(sel.focusNode)));
  };
  const unpeek = () => {
    clearTimeout(draftPeek.timer);
    if (!draftPeek.key) return;
    // Selecting in it, the line stays open until Hide draft or Escape, as if View draft opened it.
    if (selected()) { draftPeek.key = null; return; }
    draftOpen.delete(draftPeek.key);
    draftPeek.key = null;
    renderDraftBar(el.__key);
  };
  el.addEventListener('pointerenter', (e) => {
    if (e.pointerType === 'touch' || TOUCH_ONLY.matches) return;
    const key = el.__key;
    clearTimeout(draftPeek.timer);
    draftPeek.timer = setTimeout(() => {
      if (el.__key !== key || state.open !== key || draftOpen.has(key) || !el.matches(':hover') || selected()) return;
      draftPeek.key = key;
      draftOpen.add(key);
      renderDraftBar(key);
    }, HOVER_DELAY_MS);
  });
  el.addEventListener('pointerleave', unpeek);
  el.addEventListener('click', (e) => {
    const key = el.__key;
    const b = e.target.closest('[data-draft]');
    if (!b || b.disabled) return;
    const act = b.dataset.draft;
    if (act === 'view') {
      // It does what it says: opened by the pointer, it is Keep draft open, which keeps it open.
      clearTimeout(draftPeek.timer);
      const peeked = draftPeek.key === key;
      draftPeek.key = null;
      if (peeked) draftOpen.add(key);
      else if (draftOpen.has(key)) draftOpen.delete(key);
      else draftOpen.add(key);
      renderDraftBar(key);
      el.querySelector('.view')?.focus();
      return;
    }
    const part = act === 'discard' ? null : draftPart(el, lineDraft(key));
    if (act === 'edit') {
      if (part) adoptPart(key, part); else adoptDraft(key);
    } else if (act === 'discard') discardDraft(key);
    else sendDraft(key, act === 'bot', part);
  });
  el.addEventListener('dblclick', (e) => {
    // Not in the translation: what goes into the box is the draft as written.
    if (!e.target.closest('.pv') || e.target.closest('a, button, .tl') || !el.querySelector('[data-draft="edit"]:not(:disabled)')) return;
    // The double click selected a word: it is all of the draft that goes into the box.
    getSelection()?.removeAllRanges();
    adoptDraft(el.__key);
  });
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !(sourcePop.url || draftOpen.has(el.__key))) return;
    e.preventDefault();
    if (sourcePop.url) { hideSource(); return; }
    draftOpen.delete(el.__key);
    draftPeek.key = null;
    renderDraftBar(el.__key);
    el.querySelector('.view')?.focus();
  });
}

/** Takes the draft into the reply box, to edit: after what you typed, if anything. */
function adoptDraft(key) {
  const d = state.cache.get(key)?.data?.draft;
  const box = $('reply');
  if (!d || !box || state.open !== key) return;
  const c = takeDraft(key, d, box.value);
  state.composers.set(key, c);
  box.value = c.text;
  box.dispatchEvent(new Event('input'));
  box.focus();
  box.setSelectionRange(c.text.length, c.text.length);
  box.scrollTop = box.scrollHeight;
  trayDraftFiles(key, d);
}

/**
 * The draft's pictures into the tray, as files you attached: they go with the reply. Each knows
 * the draft's file it is (`draftFile`), so one already there is not added again, and a save from
 * the box keeps on the draft only those still in the tray (`trayedDraftFiles`).
 */
async function trayDraftFiles(key, d) {
  const there = new Set((state.attachments.get(key) || []).map((a) => a.file.draftFile).filter(Boolean));
  const wanted = (d.files || []).filter((f) => !there.has(f.id));
  (state.trayed ||= new Map()).set(key, d.updated_at);
  if (!wanted.length) return;
  const files = await draftFiles(key, { ...d, files: wanted });
  const thread = state.cache.get(key)?.data?.thread;
  if (!files?.length || !thread) return;
  files.forEach((file, i) => { file.draftFile = wanted[i].id; });
  addFiles(key, thread, files);
}

/** The ids of the draft's files in the box's tray, once the box took the draft's in; else undefined. */
function trayedDraftFiles(key) {
  if (!state.trayed?.has(key)) return undefined;
  return (state.attachments.get(key) || []).map((a) => a.file.draftFile).filter(Boolean);
}

/**
 * Sends the draft as it is, as you or as the opspile app: that uses it up. Sending a `part` of
 * it (`draftPart`) uses it up too: the rest goes.
 */
async function sendDraft(key, asApp, part = null) {
  const data = state.cache.get(key)?.data;
  const d = data?.draft;
  if (!d) return;
  const out = part ? { body: part.body, mentions: part.mentions, updated_at: d.updated_at } : { ...d };
  $('draftbar')?.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  if (part) getSelection()?.removeAllRanges();
  // Its pictures go with it, a part of it too, if the channel takes them.
  const files = await draftFiles(key, d);
  if (!files) {
    renderDraftBar(key, true);
    return;
  }
  if (files.length) {
    const rule = asApp ? (state.me.attach?.app?.[data.thread?.source] || NO_RULE) : attachRule(data.thread);
    const problem = attachProblem(rule, files);
    if (problem) {
      attachRefused(rule, `Nothing was sent: ${problem}`);
      renderDraftBar(key, true);
      return;
    }
    out.attached = files.map((file) => ({ file, url: URL.createObjectURL(file) }));
  }
  if (asApp) {
    const sendIt = async (again = false) => {
      const sent = await sendAsApp(key, out.body, out.updated_at, { mentions: out.mentions || [], files, again });
      if (sent.unsure) toast(`May have been sent: ${sent.error}.`, { label: 'Send again', run: () => sendIt(true) });
      else if (sent.error) toast(`Nothing was sent: ${sent.error}.`);
      // Sent: its bubble says so, with Undo (`undoLine`); the toast says only who was invited.
      else if (sent.invited || sent.missed) toast(['Sent as the bot.', sent.invited].filter(Boolean).join(' '), null, { stay: sent.missed });
    };
    await sendIt();
  } else {
    await send(key, data.thread, out);
  }
  renderDraftBar(key, true);
}

/**
 * Where the selection in the draft line `el` starts and ends in the draft's text (`text`, as the
 * page shows it, without tags), or null: nothing of the text is selected, or all of it.
 */
function draftSelection(el) {
  const tx = el.querySelector('.pv .tx');
  const sel = getSelection();
  if (!tx || !sel || sel.isCollapsed || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  if (!r.intersectsNode(tx)) return null;
  const all = document.createRange();
  all.selectNodeContents(tx);
  const text = all.toString();
  const at = (node, offset) => {
    const before = document.createRange();
    before.setStart(tx, 0);
    before.setEnd(node, offset);
    return before.toString().length;
  };
  const from = r.compareBoundaryPoints(Range.START_TO_START, all) <= 0 ? 0 : at(r.startContainer, r.startOffset);
  const to = r.compareBoundaryPoints(Range.END_TO_END, all) >= 0 ? text.length : at(r.endContainer, r.endOffset);
  const flat = (t) => t.replace(/\s+/g, ' ').trim();
  const picked = flat(text.slice(from, to));
  return picked && picked !== flat(text) ? { text, start: from, end: to } : null;
}

/**
 * The part of draft `d` selected in its line `el`, as Markdown (`Markdown.pick`: its links, code
 * and mentions kept), and the draft's mentions that are in it; null when there is none.
 */
function draftPart(el, d) {
  const at = d && draftSelection(el);
  const body = at && Markdown.pick(d.body, at.text, at.start, at.end);
  if (!body || body === d.body.trim()) return null;
  return { body, mentions: (d.mentions || []).filter((m) => namedIn(body, m.name)) };
}

/** The draft line's buttons say what they do: with a part of the draft selected (`part`), or all. */
function markPart(el, part) {
  el.classList.toggle('part', part);
  for (const b of el.querySelectorAll('[data-part]')) {
    b.__whole ??= { label: b.getAttribute('aria-label'), title: b.title, text: b.querySelector('span')?.textContent };
    const span = b.querySelector('span');
    if (span) span.textContent = part ? b.dataset.part : b.__whole.text;
    if (b.__whole.label) b.setAttribute('aria-label', part ? b.dataset.part : b.__whole.label);
    b.title = part ? b.dataset.partTitle : b.__whole.title;
  }
}
document.addEventListener('selectionchange', () => {
  const el = $('draftbar');
  if (el?.__key) markPart(el, Boolean(lineDraft(el.__key) && draftSelection(el)));
});

/**
 * Takes a part of the draft into the reply box, after what you typed: the draft taken in and
 * cut down to it, so that sending it uses the draft up, as sending the part from the line does.
 */
function adoptPart(key, part) {
  const d = state.cache.get(key)?.data?.draft;
  const box = $('reply');
  if (!d || !box || state.open !== key) return;
  pickMentions(key, part.mentions);
  const text = box.value.trim() ? `${box.value.trimEnd()}\n\n${part.body}` : part.body;
  state.composers.set(key, { text, from: d.body, base: d.updated_at });
  getSelection()?.removeAllRanges();
  box.value = text;
  box.dispatchEvent(new Event('input'));
  box.focus();
  box.setSelectionRange(text.length, text.length);
  box.scrollTop = box.scrollHeight;
  trayDraftFiles(key, d);
}

/** The draft as the inbox list shows it, without fetching the inbox again. */
function setRowDraft(key, d) {
  const t = state.data?.threads.find((x) => x.thread === key);
  if (!t) return;
  t.draft = d ? { by: d.by, updated_at: d.updated_at, preview: d.body.length > 140 ? `${d.body.slice(0, 139)}…` : d.body } : null;
  render();
}
function setCachedDraft(key, d) {
  const hit = state.cache.get(key);
  if (hit) hit.data = { ...hit.data, draft: d };
  setRowDraft(key, d);
  renderDraftBar(key);
}

/**
 * Saves `text` as the thread's draft; `base` is the version it replaces (by default, the one the
 * reply box took in). Saved from the reply box (`fromBox`), the box holds the draft it saved.
 * `sources` replaces the draft's; left out, they stay.
 */
async function saveDraft(key, text, base, { fromBox = false, sources } = {}) {
  if (state.data?.me?.readonly || !text.trim()) return { error: 'nothing to save' };
  const c = state.composers.get(key) || { text, from: '', base: null };
  // From the box that took the draft's pictures in: those still in its tray stay on the draft.
  const files = fromBox ? trayedDraftFiles(key) : undefined;
  const res = await request('PUT', '/api/draft', {
    thread: key, text, mentions: mentionsIn(key, text), sources, base: base === undefined ? c.base : base, ...(files ? { files } : {}),
  });
  if (res.status === 409 && res.data.draft) {
    // A colleague saved (or changed) it meanwhile: show theirs, and offer to overwrite it.
    setCachedDraft(key, res.data.draft);
    toast(`${res.data.error}.`, { label: 'Overwrite', run: () => saveDraft(key, text, res.data.draft.updated_at, { fromBox, sources }) });
    return { error: res.data.error, conflict: res.data.draft };
  }
  if (res.status === 409 && res.data.conflict) {
    // Gone meanwhile: saving what you wrote is your call, and then it is a new draft.
    setCachedDraft(key, null);
    toast(`${res.data.error}.`, { label: 'Save anyway', run: () => saveDraft(key, text, null, { fromBox, sources }) });
    return { error: res.data.error, gone: true };
  }
  if (!res.ok) {
    const error = res.data.error || `could not save the draft (${res.status})`;
    toast(error);
    return { error };
  }
  const d = res.data.draft;
  // What the box holds now (it may have changed while saving) stays; the draft is the base.
  // Saved from elsewhere (the page's agent), the box is left alone.
  const now = state.composers.get(key);
  if (fromBox) state.composers.set(key, { text: now ? now.text : text, from: text, base: d.updated_at });
  const box = fromBox && state.open === key && $('reply');
  if (box && box.value !== state.composers.get(key).text) {
    box.value = state.composers.get(key).text;
    box.dispatchEvent(new Event('input'));
  }
  setCachedDraft(key, d);
  // In the personal view: the team it is filed under.
  const slug = personal() ? state.data?.threads.find((t) => t.thread === key)?.team : state.team;
  const team = state.data?.teams?.[slug]?.name || 'the team';
  toast(`Draft saved for ${team}.`);
  return { ok: true, draft: d };
}

async function discardDraft(key) {
  const d = state.cache.get(key)?.data?.draft;
  if (!d || state.data?.me?.readonly) return;
  const res = await request('DELETE', '/api/draft', { thread: key, base: d.updated_at });
  if (res.status === 409 && res.data.draft) {
    setCachedDraft(key, res.data.draft);
    toast(`${res.data.error}. The draft is unchanged.`);
    return;
  }
  if (!res.ok) { toast(res.data.error || `could not discard the draft (${res.status})`); return; }
  const c = state.composers.get(key);
  const held = boxState(c) === 'draft';
  // An untouched composer empties with it; your own text stays.
  if (c && c.text === c.from) {
    state.composers.set(key, { text: '', from: '', base: null });
    mention.picked.delete(key);
    if (state.open === key && $('reply')) { $('reply').value = ''; $('reply').dispatchEvent(new Event('input')); }
  } else if (c) {
    c.base = null;
    keepComposer(key);
  }
  setCachedDraft(key, null);
  toast('Draft discarded.', {
    label: 'Undo',
    run: () => {
      // A reply box that held it (and was not written in since) gets it back too.
      const refill = held && !state.composers.get(key)?.text.trim();
      if (refill) state.composers.delete(key);
      saveDraft(key, d.body, null, { fromBox: refill, sources: d.sources });
    },
  });
}

// ---------------------------------------------------------------- command requests
// The thread's agent can ask a person to run a command on its computer (its request_bash,
// src/agent/bashrequest.js): what needs a credential it does not have, or a person's go-ahead.
// Or a script to run as themselves (its request_codemode, src/agent/scriptrequest.js, `kind:
// 'codemode'`): one that calls the inbox's tools it names with the person's permissions, to read
// what the agent cannot (another channel's thread), shown with the tools it calls and Run as me.
// Each request is a card between the reply box and the draft's line: the command, the agent's
// reason, a field for every variable it asked for, and Run and Deny. What is filled in goes to
// the Worker with Run, for that one run; the agent is told what the command printed, never a
// value. A request that ended stays for an hour, on one line, saying how; of several, only the
// latest shows, with the earlier ones a click away, so that an agent that tries a few times does
// not fill the pane with what it tried.
// A request the agent made while it answered a sidebar message (`sidebar`) is part of that
// conversation: while the conversation shows (in the panel beside the thread, or unfolded in it)
// its cards are there, under the agent's answer (`bashSideCards`), and not in the bar; while it
// does not, the bar has them, saying so, with a link that opens the conversation.

// What a person fills in can be remembered on this device, by variable name: encrypted
// (AES-GCM) in localStorage, with a key made here that cannot be exported, kept in IndexedDB.
// The storage alone gives no value away; a value that no longer decrypts is forgotten.
const VAULT = 'opspile.bash.env';
const VAULT_DB = 'opspile-vault';
const vault = { values: new Map(), loaded: null };
const idbDone = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
async function vaultKey(create = false) {
  const open = indexedDB.open(VAULT_DB, 1);
  open.onupgradeneeded = () => open.result.createObjectStore('keys');
  const db = await idbDone(open);
  const stored = () => idbDone(db.transaction('keys').objectStore('keys').get('env'));
  try {
    const found = await stored();
    if (found || !create) return found || null;
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    // Another tab may have made one meanwhile: the first one stored is everyone's.
    await idbDone(db.transaction('keys', 'readwrite').objectStore('keys').add(key, 'env')).catch(() => {});
    return await stored();
  } finally {
    db.close();
  }
}
const vaultStored = () => { try { return JSON.parse(localStorage.getItem(VAULT) || '{}'); } catch { return {}; } };
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
// A value is sealed with its variable's name, so one cannot be put in another's place.
const vaultSeal = (name, iv) => ({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(name) });
/** The remembered values, decrypted once a page: `vault.values`, by variable name. */
function vaultLoad() {
  vault.loaded ??= (async () => {
    const stored = vaultStored();
    const key = Object.keys(stored).length ? await vaultKey() : null;
    const opened = await Promise.all(Object.entries(key ? stored : {}).map(async ([name, sealed]) => {
      try {
        const bytes = await crypto.subtle.decrypt(vaultSeal(name, unb64(sealed.iv)), key, unb64(sealed.value));
        return [name, new TextDecoder().decode(bytes)];
      } catch {
        // Sealed with a key that is gone.
        return null;
      }
    }));
    // In the order they are stored, whichever was decrypted first.
    for (const [name, value] of opened.filter(Boolean)) vault.values.set(name, value);
  })().catch(() => {});
  return vault.loaded;
}
/** Remembers `values` (`{ NAME: value }`) on this device, each under its variable's name. */
async function vaultKeep(values) {
  const key = await vaultKey(true);
  const sealed = await Promise.all(Object.entries(values).map(async ([name, value]) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt(vaultSeal(name, iv), key, new TextEncoder().encode(value));
    return [name, { iv: b64(iv), value: b64(bytes) }];
  }));
  // Read again: another tab may have remembered something meanwhile.
  localStorage.setItem(VAULT, JSON.stringify({ ...vaultStored(), ...Object.fromEntries(sealed) }));
  for (const [name, value] of Object.entries(values)) vault.values.set(name, value);
}
function vaultForget(name) {
  const stored = vaultStored();
  delete stored[name];
  vault.values.delete(name);
  try { localStorage.setItem(VAULT, JSON.stringify(stored)); } catch { /* storage is off */ }
}

// What is typed into a request's fields and not sent yet, by request id (`{ NAME: value }`, and
// `remember`): in this tab only, so a card drawn again keeps it. The requests being sent.
const bashTyped = new Map();
const bashBusy = new Set();
// The threads whose earlier requests, those that ended before the latest one, are shown.
const bashEarlier = new Set();

const BASH_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.6"/><path d="M4.6 6.3l2 1.7-2 1.7M8.4 9.9h3"/></svg>';
const SCRIPT_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.2 4L1.8 8l3.4 4M10.8 4l3.4 4-3.4 4M9.2 2.8L6.8 13.2"/></svg>';
const isScript = (r) => r.kind === 'codemode';
/** What a request is called in a few words: a command, or a script. */
const askNoun = (list) => {
  if (list.every(isScript)) return 'script';
  return list.some(isScript) ? 'request' : 'command';
};
/** How long from now until `iso`: "under a minute", "25m", "23h", "3d". */
function timeLeft(iso, now = Date.now()) {
  const s = (Date.parse(iso) - now) / 1000;
  if (s < 60) return 'under a minute';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
/**
 * How a request that is no longer waiting stands: `text` in a few words (`bad`: not as it was
 * meant to go: a nonzero exit, a timeout, a failure), `rest` who decided and when, `hint` the
 * tooltip.
 */
function bashState(r) {
  const who = r.by?.id === viewerId() ? 'you' : (r.by?.name || 'a colleague');
  const by = `, by ${who}, ${ago(r.finished_at)}`;
  if (isScript(r)) return scriptState(r, who, by);
  const told = 'The agent was told what the command printed.';
  if (r.status === 'running') return { text: `Running, started by ${who}`, hint: 'The agent gets the output.' };
  if (r.status === 'done') return { text: `Ran, exit code ${r.exit_code}`, rest: by, bad: r.exit_code !== 0, hint: told };
  if (r.status === 'timeout') return { text: `Timed out after ${r.timeout} s`, rest: by, bad: true, hint: told };
  if (r.status === 'failed') return { text: `Failed: ${r.error || 'the computer failed'}`, rest: by, bad: true, hint: 'The agent was told.' };
  if (r.status === 'denied') return { text: `Denied by ${who}`, rest: `, ${ago(r.finished_at)}`, hint: 'It did not run. The agent was told.' };
  return { text: `Expired at ${clock(r.deadline)}`, hint: 'It did not run. The agent was told.' };
}
/** How a script request that is no longer waiting stands, as bashState says it of a command. */
function scriptState(r, who, by) {
  const told = 'The agent was told what the script output.';
  if (r.status === 'running') return { text: `Running as ${who}`, hint: 'The agent gets the output.' };
  if (r.status === 'done' && r.error) return { text: `Ran, and threw: ${r.error}`, rest: by, bad: true, hint: told };
  if (r.status === 'done') return { text: 'Ran', rest: by, hint: told };
  if (r.status === 'timeout') return { text: `Timed out after ${r.timeout} s`, rest: by, bad: true, hint: told };
  if (r.status === 'failed') return { text: `Failed: ${r.error || 'the sandbox failed'}`, rest: by, bad: true, hint: 'The agent was told.' };
  if (r.status === 'denied') return { text: `Denied by ${who}`, rest: `, ${ago(r.finished_at)}`, hint: 'It did not run. The agent was told.' };
  return { text: `Expired at ${clock(r.deadline)}`, hint: 'It did not run. The agent was told.' };
}

/** The inbox's tools a script calls as whoever runs it, as a row of their names. */
const scriptTools = (r) => `<div class="tools"><span class="ds">Calls as ${r.status === 'pending' ? 'you' : 'them'}, reading what ${r.status === 'pending' ? 'you' : 'they'} may read:</span>${r.tools.map((t) => `<code>${esc(t)}</code>`).join('')}</div>`;

/**
 * A request's card. Waiting, and `decide` (the viewer may run it): a form with a field for each
 * variable (`kept`: the names a remembered value fills), Run and Deny, disabled while `busy`.
 * Otherwise how it stands, with the command on one line; `earlier`, on the latest request that
 * ended: how many ended before it, behind a button that shows them (`all`: they are shown).
 * Every card has the request's id, which is how the agent names it in its notes.
 */
function bashCard(r, {
  decide = false, busy = false, kept = [], earlier = 0, all = false, why = null, side: run = null,
} = {}) {
  const script = isScript(r);
  const head = (line) => `<div class="head"><span class="what">${script ? `${SCRIPT_ICON}Script` : `${BASH_ICON}Command`}</span><code class="id" title="Request id">${esc(r.id)}</code><span class="by">${line}</span></div>`;
  if (r.status !== 'pending') {
    const spin = r.status === 'running' ? '<i class="spin"></i>' : '';
    const {
      text, rest = '', bad, hint,
    } = bashState(r);
    const more = earlier ? `<button type="button" class="more" data-bash="earlier" aria-expanded="${all}" title="${all ? 'Show only the latest' : 'Show earlier requests from the last hour'}">${all ? 'Hide earlier' : `${earlier} earlier`}</button>` : '';
    return `<div class="br ${esc(r.status)}" data-id="${esc(r.id)}">${head(`${spin}<span class="st${bad ? ' bad' : ''}" title="${esc(hint)}">${esc(text)}</span>${esc(rest)}`)}<pre class="cmd"><code>${esc(r.command)}</code></pre>${more}</div>`;
  }
  // To be read before it is run: highlighted as the shell command or the script it is, once
  // that has loaded.
  const lit = highlightCode(r.command, script ? 'javascript' : 'bash');
  const command = `<pre class="cmd${lit ? ' hl' : ''}"><code>${lit ?? esc(r.command)}</code></pre>${script ? scriptTools(r) : ''}`;
  // In the bar, asked in a sidebar conversation that does not show: a link that opens it.
  const where = run ? ` <button type="button" class="toside" data-side-toggle="${esc(run)}" title="Show in the sidebar">in the sidebar</button>` : '';
  const asked = `the agent asks${where}, ${ago(r.created_at)}, <span title="Expires ${esc(new Date(r.deadline).toLocaleString())}">open for ${timeLeft(r.deadline)}</span>`;
  const reason = `<p class="why">${esc(r.reason)}</p>`;
  // `why` you may not run it, when it is not that you view as someone else: under the command.
  const whyNot = why ? `<div class="foot"><span class="note">${esc(why)}</span></div>` : '';
  if (!decide) return `<div class="br pending" data-id="${esc(r.id)}">${head(asked)}${reason}${command}${whyNot}</div>`;
  const off = busy ? ' disabled' : '';
  if (script) {
    const note = `Runs as you, for up to ${r.timeout} s. The agent gets the output.`;
    const hint = 'The script reads the inbox with your access. Read it before you run it.';
    const spin = busy ? '<i class="spin"></i>' : '';
    return `<form class="br pending" data-id="${esc(r.id)}" autocomplete="off">${head(asked)}${reason}${command}
      <div class="foot"><span class="note" title="${esc(hint)}">${note}</span><span class="acts"><button type="button" class="deny" data-bash="deny"${off}>Deny</button><button type="submit" class="run" data-bash="run"${off}>${spin}Run as me</button></span></div></form>`;
  }
  const vars = r.env.map((v) => {
    const has = kept.includes(v.name);
    const forget = has ? `<button type="button" class="forget" data-bash="forget" data-name="${esc(v.name)}" title="Forget the value of ${esc(v.name)} remembered on this device"${off}>Forget</button>` : '';
    return `<label class="var"><span class="nm"><code>$${esc(v.name)}</code>${has ? '<span class="kept">remembered</span>' : ''}${forget}</span>${v.description ? `<span class="ds">${esc(v.description)}</span>` : ''}
      <input type="password" name="${esc(v.name)}" required autocomplete="off" spellcheck="false" data-1p-ignore data-lpignore="true"${off}></label>`;
  });
  const remember = vars.length ? `<label class="keep" title="Stored encrypted in this browser and filled in next time"><input type="checkbox" name="remember"${off}>Remember on this device, encrypted</label>` : '';
  const note = `Runs on the agent's computer, for up to ${r.timeout} s. ${vars.length ? 'The agent gets the output, never the values you enter.' : 'The agent gets the output.'}`;
  const hint = vars.length ? 'Values are used for this run only. The command can still store or send them: read it before you run it.' : '';
  return `<form class="br pending" data-id="${esc(r.id)}" autocomplete="off">${head(asked)}${reason}${command}${vars.length ? `<div class="vars">${vars.join('')}${remember}</div>` : ''}
      <div class="foot"><span class="note"${hint ? ` title="${esc(hint)}"` : ''}>${note}</span><span class="acts"><button type="button" class="deny" data-bash="deny"${off}>Deny</button><button type="submit" class="run" data-bash="run"${off}>Run</button></span></div></form>`;
}

/** What bashCard is told about the viewer of thread `key`, for each request. */
function bashOptions(key) {
  const readonly = Boolean(state.data?.me?.readonly);
  const decide = !readonly && canWork(key);
  const why = readonly || decide ? null : onlyTeam('run it');
  return (r) => ({
    decide, why, busy: bashBusy.has(r.id), kept: r.env.map((v) => v.name).filter((n) => vault.values.has(n)),
  });
}

/** Whether request `r` of thread `key` shows in the sidebar conversation it was asked in, now. */
function onSide(key, r) {
  const where = r.sidebar && sideRunOf(key, r.sidebar);
  return Boolean(where) && sideRunShown(key, where);
}

/** The requests of thread `key` that the bar under the reply box shows: those not in the sidebar. */
const barRequests = (key) => (state.cache.get(key)?.data?.bash_requests || []).filter((r) => !onSide(key, r));

/**
 * The cards of the requests the agent made in answer to sidebar message `m` of `run`, in one
 * box: under its answer, or under the message itself while there is none yet (as toolCards).
 */
function bashSideCards(key, run, m) {
  const list = state.cache.get(key)?.data?.bash_requests || [];
  let asked = null;
  if (m.role === 'agent') asked = m.reply_to;
  else if (!run.some((x) => x.reply_to === m.id)) asked = m.id;
  const mine = asked ? list.filter((r) => r.sidebar === asked) : [];
  if (!mine.length) return [];
  const options = bashOptions(key);
  const cards = mine.map((r) => bashCard(r, r.status === 'pending' || r.status === 'running' ? options(r) : {}));
  return [`<div class="bashbar sidebash" data-asked="${esc(asked)}">${cards.join('')}</div>`];
}

/**
 * The requests of thread `key` drawn again where they are: in the bar, and in the sidebar where
 * one of them shows there (the thread is drawn again from what is known, as for a tool request).
 */
function renderAsks(key) {
  const list = state.cache.get(key)?.data?.bash_requests || [];
  if (list.some((r) => onSide(key, r))) showSide(key); else renderBashBar(key);
}

/** What was typed into a request's fields, or is remembered, back in them: where it is not. */
function fillBashForm(form) {
  const typed = bashTyped.get(form.dataset.id) || {};
  const fields = [...form.querySelectorAll('.var input')];
  for (const input of fields) {
    const value = typed[input.name] ?? vault.values.get(input.name) ?? '';
    if (input.value !== value) input.value = value;
  }
  // Ticked as it was left, or because a remembered value is in it.
  const remember = form.elements.remember;
  const ticked = typed.remember ?? fields.some((i) => vault.values.has(i.name));
  if (remember && remember.checked !== ticked) remember.checked = ticked;
}

/**
 * The cards of a thread's requests (`list`, as the thread has them), as the bar shows them:
 * those that ended first, in one box, a line each, only the latest unless `all`; then those
 * that wait or run, each a card. `options(r)` is what bashCard is told about the viewer.
 */
function bashCards(list, { all = false, options = () => ({}) } = {}) {
  const open = list.filter((r) => r.status === 'pending' || r.status === 'running');
  const ended = (r) => String(r.finished_at || r.deadline);
  const past = list.filter((r) => !open.includes(r)).sort((x, y) => ended(x).localeCompare(ended(y)));
  const shown = all ? past : past.slice(-1);
  const lines = shown.map((r, i) => bashCard(r, i === shown.length - 1 ? { earlier: past.length - 1, all } : {}));
  return `${lines.length ? `<div class="hist">${lines.join('')}</div>` : ''}${open.map((r) => bashCard(r, options(r))).join('')}`;
}

/** The requests of the open thread, as cards; what was typed, or is remembered, is in the fields. */
function renderBashBar(key) {
  const el = $('bashbar');
  const hit = state.cache.get(key);
  // Not cached: the thread is being fetched again (its room said a request changed), and the
  // cards stay as they are until it is here.
  if (!el || !hit || state.open !== key) return;
  // The cards in the sidebar's conversations have what was typed in them too.
  for (const form of document.querySelectorAll('.sidebash form.br')) fillBashForm(form);
  const all = hit.data?.bash_requests || [];
  const list = barRequests(key);
  const options = bashOptions(key);
  const html = bashCards(list, {
    all: bashEarlier.has(key),
    options: (r) => ({ ...options(r), side: r.sidebar ? sideRunOf(key, r.sidebar)?.run[0].id : null }),
  });
  if (el.__html !== html) {
    // A change in the open thread's cards grows, folds or resizes them (on a phone they are in
    // the drawer, and the drawer is what moves); cards that come with the thread are there at once.
    const animate = el.__html !== undefined && el.__key === key && !LINES_DRAWER.matches;
    el.__html = html;
    foldRow(el, list.length > 0, {
      animate,
      apply: () => { if (list.length) el.innerHTML = html; },
      done: () => { el.innerHTML = ''; },
    });
    for (const form of el.querySelectorAll('form.br')) fillBashForm(form);
  }
  el.__key = key;
  if (!el.__wired) wireBashBar(el);
  // The remembered values are read once, the first time a card has a field for one.
  if (options({ env: [] }).decide && !vault.loaded && all.some((r) => r.status === 'pending' && r.env.length)) {
    vaultLoad().then(() => { if (vault.values.size) renderAsks(el.__key); });
  }
  renderLines(key);
}

// ---------------------------------------------------------------- the lines' drawer (phones)
// Not the filter drawer (DRAWER, below), which holds the filter rail on a narrow screen.
// On a phone the draft's line and the command cards are in a drawer of their own: under the reply box only
// its tab shows, one line that says what waits there (a command to decide on first, in the
// notice color), and a tap opens them as a sheet from the screen's bottom edge, over the
// thread. ✕, a tap beside the sheet and Escape close it; so does taking the draft into the
// reply box or sending it, which happen in the thread; and so does opening another thread.
// The stylesheet decides where this is a drawer (ui/spectrum-inbox.css, a phone's width or a
// short screen's height): on a larger screen the tab is not shown, and the lines are where they
// were.

// Where the stylesheet makes it a drawer, and the thread's header scroll away (wireHeadAway):
// a phone, and a screen with the list beside the thread too short for the lines under it (a
// foldable unfolded on its side): ui/spectrum-inbox.css, "Short screens". A screen that grows
// past that (a phone turned, a window widened) has no drawer left to be open.
const SHORT_OR_PHONE = '(max-width: 699px), (max-width: 1099px) and (max-height: 640px)';
const LINES_DRAWER = matchMedia(SHORT_OR_PHONE);
LINES_DRAWER.addEventListener('change', () => {
  if (LINES_DRAWER.matches) return;
  if (linesDrawer.key) setLines(linesDrawer.key, false);
  // No drawer: its lines are the reply box's, and none of them inert.
  const el = $('linesdrawer');
  if (el) el.inert = false;
});

// The thread whose drawer is open, or null.
const linesDrawer = { key: null };

/**
 * The tab's chips, for the requests and the draft the lines show: `[{ kind, icon, text }]`.
 * Of the commands it says what matters most: those to decide on (`ask`), else that one runs,
 * else how many ended.
 */
function linesChips(requests = [], draft = null) {
  const count = (status) => requests.filter((r) => r.status === status).length;
  const n = (k, what) => `${k} ${what}${k === 1 ? '' : 's'}`;
  const chips = [];
  const of = (status) => requests.filter((r) => r.status === status);
  const icon = (list) => (list.every(isScript) ? SCRIPT_ICON : BASH_ICON);
  if (count('pending')) chips.push({ kind: 'cmd ask', icon: icon(of('pending')), text: `${n(count('pending'), askNoun(of('pending')))} to decide` });
  else if (count('running')) chips.push({ kind: 'cmd', icon: icon(of('running')), text: `${n(count('running'), askNoun(of('running')))} running` });
  else if (requests.length) chips.push({ kind: 'cmd', icon: icon(requests), text: n(requests.length, `past ${askNoun(requests)}`) });
  if (draft) chips.push({ kind: 'draft', icon: DRAFT_ICONS.draft, text: `Draft by ${draftBy(draft)}` });
  return chips;
}
const LINES_CHEVRON = '<svg class="chev" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10l4-4 4 4"/></svg>';
const linesTab = (chips) => `${chips.map((c) => `<span class="chip ${c.kind}">${c.icon}<span>${esc(c.text)}</span></span>`).join('')}${LINES_CHEVRON}`;
/** What the sheet is called: what is in it. */
const linesTitle = (chips) => {
  const has = (kind) => chips.some((c) => c.kind.startsWith(kind));
  if (has('cmd') && has('draft')) return 'Commands and draft';
  return has('draft') ? 'Draft' : 'Commands';
};

/** The drawer's tab and whether it is open, from what the two lines show now. */
function renderLines(key) {
  const tab = $('linestab');
  const el = $('linesdrawer');
  const hit = state.cache.get(key);
  // Not cached: the thread is being fetched again, and the drawer stays as it is until then.
  if (!tab || !el || !hit || state.open !== key) return;
  const chips = linesChips(barRequests(key), lineDraft(key));
  // Another thread's, or nothing left in it: closed.
  if (linesDrawer.key !== key || !chips.length) linesDrawer.key = null;
  const open = linesDrawer.key === key;
  const html = linesTab(chips);
  if (tab.__html !== html) {
    tab.__html = html;
    tab.innerHTML = html;
    tab.hidden = !chips.length;
    $('lines-title').textContent = linesTitle(chips);
  }
  tab.setAttribute('aria-expanded', String(open));
  // Drawn again while open (the composer was replaced): it is there, it does not rise again.
  if (!open) el.classList.remove('still');
  else if (!el.__wired) el.classList.add('still');
  el.classList.toggle('open', open);
  // Closed, the sheet is still there while it drops away: out of Tab's reach, as of a tap. Only
  // where it is a drawer: on a wider screen these are the reply box's own lines.
  el.inert = !open && LINES_DRAWER.matches;
  // A modal dialog only while it is one: on a wider screen the drawer is no box.
  const sheet = el.firstElementChild;
  const dialog = { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'lines-title' };
  for (const [name, value] of Object.entries(dialog)) if (open) sheet.setAttribute(name, value); else sheet.removeAttribute(name);
  el.__key = key;
  if (!el.__wired) wireLines(tab, el);
}

/** Opens or closes the drawer of thread `key`; `back` puts the focus back on its tab. */
function setLines(key, open, { back = false } = {}) {
  linesDrawer.key = open ? key : null;
  renderLines(key);
  if (open) $('linesdrawer')?.firstElementChild.focus({ preventScroll: true });
  else if (back) $('linestab')?.focus({ preventScroll: true });
}

function wireLines(tab, el) {
  el.__wired = true;
  tab.addEventListener('click', () => setLines(el.__key, linesDrawer.key !== el.__key));
  el.addEventListener('click', (e) => {
    if (linesDrawer.key !== el.__key) return;
    // ✕, or a tap beside the sheet.
    if (e.target === el || e.target.closest('[data-lines="close"]')) { setLines(el.__key, false, { back: true }); return; }
    // Taking the draft into the reply box and sending it happen in the thread.
    if (e.target.closest('[data-draft="edit"], [data-draft="me"], [data-draft="bot"]')) setLines(el.__key, false);
    // So does showing the sidebar conversation a request was asked in.
    if (e.target.closest('[data-side-toggle]')) setLines(el.__key, false);
  });
  el.addEventListener('keydown', (e) => {
    if (linesDrawer.key !== el.__key) return;
    if (e.key === 'Tab') {
      // The open sheet is modal: Tab goes round in it, not on into the thread behind it.
      // What Tab stops at: also a person's chip in the draft, which is a `tabindex="0"`.
      const stops = [...el.querySelectorAll('button, input, textarea, select, a[href], [tabindex]:not([tabindex="-1"])')].filter((n) => !n.disabled && n.offsetParent);
      const at = document.activeElement;
      const to = e.shiftKey ? (at === stops[0] || !stops.includes(at)) && stops.at(-1) : at === stops.at(-1) && stops[0];
      if (to) { e.preventDefault(); to.focus(); }
      return;
    }
    // The draft's line takes Escape first, for what it has open.
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    setLines(el.__key, false, { back: true });
  });
}

function wireBashBar(el) {
  el.__wired = true;
  wireBash(el, () => el.__key);
}

/**
 * What is typed into the request cards under `root`, and their buttons, for thread `keyOf()`:
 * the bar's, and those in the sidebar's conversations (`sidebash`, in the thread and in the panel
 * beside it), which leave the bar's to the bar.
 */
function wireBash(root, keyOf, { side: inSide = false } = {}) {
  const idOf = (node) => node.closest('[data-id]')?.dataset.id;
  const ours = (node) => !inSide || Boolean(node.closest('.sidebash'));
  root.addEventListener('input', (e) => {
    const id = idOf(e.target);
    if (!ours(e.target) || !id || !e.target.name) return;
    const typed = bashTyped.get(id) || {};
    typed[e.target.name] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    bashTyped.set(id, typed);
  });
  root.addEventListener('submit', (e) => {
    if (!ours(e.target) || !e.target.matches('form.br')) return;
    e.preventDefault();
    runBash(keyOf(), idOf(e.target), e.target);
  });
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-bash]');
    if (!b || b.disabled || !ours(b)) return;
    const key = keyOf();
    if (b.dataset.bash === 'deny') denyBash(key, idOf(b));
    if (b.dataset.bash === 'earlier') {
      if (bashEarlier.has(key)) bashEarlier.delete(key); else bashEarlier.add(key);
      renderBashBar(key);
      root.querySelector('.more')?.focus();
    }
    if (b.dataset.bash === 'forget') {
      vaultForget(b.dataset.name);
      // The field is emptied with it, unless something else was typed there.
      for (const typed of bashTyped.values()) delete typed[b.dataset.name];
      const shown = $('bashbar');
      if (shown) shown.__html = undefined;
      renderAsks(key);
    }
  });
}

/** The request as the Worker answered it, in the cached thread. */
function setCachedBash(key, r) {
  const hit = state.cache.get(key);
  if (hit && r) hit.data = { ...hit.data, bash_requests: (hit.data.bash_requests || []).map((x) => (x.id === r.id ? r : x)) };
  renderAsks(key);
}

/**
 * Run: sends what is in the fields of `form` with the request; the agent's computer runs it. A
 * script runs as the viewer, and the inbox answers once it has ended.
 */
async function runBash(key, id, form) {
  const r = state.cache.get(key)?.data?.bash_requests?.find((x) => x.id === id);
  if (!r || bashBusy.has(id)) return;
  const what = isScript(r) ? 'script' : 'command';
  const values = Object.fromEntries(r.env.map((v) => [v.name, form.elements[v.name].value]));
  const remember = Boolean(form.elements.remember?.checked);
  bashBusy.add(id);
  renderAsks(key);
  const res = await request('POST', '/api/bash/run', { thread: key, id, env: values }).catch(() => null);
  bashBusy.delete(id);
  // No answer, or the Worker failed: that does not say the command did not start.
  if (!res || res.status >= 500) {
    renderAsks(key);
    toast(`No answer from the inbox. The ${what} may still be running.`);
    reloadSoon(key);
    return;
  }
  if (res.ok) {
    bashTyped.delete(id);
    if (remember && r.env.length) await vaultKeep(values).catch(() => toast('Could not remember the values on this device.'));
  }
  // The card says that it runs: a note on top of it would only be in its way.
  setCachedBash(key, res.data.request);
  if (!res.ok) toast(`Nothing ran: ${res.data.error || `the inbox answered ${res.status}`}.`);
}

/** Deny: the command does not run, and the agent is told who decided. */
async function denyBash(key, id) {
  if (bashBusy.has(id)) return;
  bashBusy.add(id);
  renderAsks(key);
  const res = await request('POST', '/api/bash/deny', { thread: key, id }).catch((e) => ({ ok: false, data: { error: e.message } }));
  bashBusy.delete(id);
  if (res.ok) bashTyped.delete(id);
  setCachedBash(key, res.data.request);
  if (!res.ok) toast(`${res.data.error || `The inbox answered ${res.status}`}.`);
}

// Sending, as in iMessage: a reply shows at once, as it will look once sent, with a thin bar
// under it that fills while the platform takes it (POST /api/post: 0.3 to 1.5 s). There is no
// real progress to show, so the bar eases towards 90%, completes once the platform has the
// message, and fades. The bubble stays until the message comes back through the platform's
// events, some ten seconds later, looking the same. A reply that failed says why, with Retry.
const SEND_FROM = 0.08;
const SEND_TO = 0.9;
const SEND_EASE_MS = 800;
const SEND_FINISH_MS = 250;
const SEND_FADE_MS = 300;
// How far this browser's clock and the platform's may be apart.
const SEND_CLOCK_MS = 60 * 1000;
// The Worker keeps a reply's key for a day (src/postkeys.js): after that, Retry could post twice.
const SEND_KEY_MS = 23 * 60 * 60 * 1000;
// How long a reply as the bot, which the platform took, waits to come back (its events take
// longer than a person's, now and then over a minute).
const SEND_APP_ARRIVE_MS = 3 * 60 * 1000;
// How long a reply as you, which the platform took, waits to come back before it says it is not
// back yet; and how long one it named is kept at most, waiting for its message.
const SEND_ARRIVE_MS = 60 * 1000;
const SEND_KEEP_MS = 24 * 60 * 60 * 1000;
/** Whether reply `p`, which the platform took, is late to come back. */
const sendLate = (p, now = Date.now()) => Boolean(p.sentAt) && now - p.sentAt >= (p.app ? SEND_APP_ARRIVE_MS : SEND_ARRIVE_MS);

/**
 * The bar of reply `p` at `now`: how full it is (0 to 1), how visible, and whether it is
 * gone. It starts filling when the request goes out (`startedAt`; replies to one thread go
 * out one by one), and completes from wherever it was when the platform took it (`doneAt`).
 */
function sendBar(p, now) {
  const eased = (ms) => SEND_FROM + (SEND_TO - SEND_FROM) * (1 - Math.exp(-Math.max(0, ms) / SEND_EASE_MS));
  const at = (t) => (p.startedAt ? eased(t - p.startedAt) : SEND_FROM);
  if (!p.doneAt) return { fill: at(now), opacity: 1, over: false };
  const from = at(p.doneAt);
  const t = now - p.doneAt;
  const k = Math.min(1, t / SEND_FINISH_MS);
  return {
    fill: from + (1 - from) * (1 - (1 - k) ** 2),
    opacity: 1 - Math.min(1, Math.max(0, (t - SEND_FINISH_MS) / SEND_FADE_MS)),
    over: t >= SEND_FINISH_MS + SEND_FADE_MS,
  };
}

/**
 * How a post that did not go well ended. `failed`: the platform or the Worker refused it, so it
 * did not go out. `unknown`: nobody can say. The answer was lost (no status, or an error page
 * instead of an answer), the Worker says the first try did not finish, or D1 was busy (503
 * `busy`, src/api.js), which may have been after the platform took it.
 */
const sendOutcome = (res) => (!res?.status || res.data?.unknown || res.data?.busy || (res.status >= 500 && !res.data?.error) ? 'unknown' : 'failed');

/** Whether only the person can decide to send reply `p` again: its key can no longer tell. */
const sendDecides = (p, now) => Boolean(p.asked) || now - Date.parse(p.at) >= SEND_KEY_MS;

/**
 * What goes under a reply being sent: the bar (the same markup from start to end, so the
 * feed keeps its node while the bar fills), why it failed, its Undo once it is through
 * (`undoLine`), or nothing.
 */
function sendState(p, now = Date.now()) {
  // Restored after the page was left: its files stayed with that page, so it cannot go again.
  const gone = p.filesLost ? '. The attachments were lost: copy the text and attach them again' : '';
  if (p.status === 'unknown') {
    const decide = sendDecides(p, now);
    return `<div class="unsent" role="alert"><span class="why">${decide ? 'May have been sent' : 'Not sure it was sent'}: ${esc(p.error)}${gone}</span>
      ${gone ? '' : `<button data-retry="${esc(p.id)}"${decide ? ' title="It may go out twice: check the thread on the platform first"' : ''}>${decide ? 'Send again' : 'Retry'}</button>`}<button data-unsend="${esc(p.id)}">Discard</button></div>`;
  }
  if (p.status === 'failed') {
    // Microsoft's "not now": Retry waits for when it said, counting down (`tickRetries`).
    const wait = p.retryAt > now ? Math.ceil((p.retryAt - now) / 1000) : 0;
    const why = p.throttled ? THROTTLED_WHY[p.throttled] || THROTTLED_WHY[429] : esc(p.error);
    const join = p.join && joinOut(p.thread)
      ? `<button data-join-thread="${esc(p.thread)}"${joins.has(p.thread) ? ' disabled' : ''}>${joins.get(p.thread) === 'asked' ? 'Join requested' : 'Request to join'}</button>` : '';
    return `<div class="unsent" role="alert"><span class="why">Not sent: ${why}${gone}</span>${join}
      ${gone ? '' : `<button data-retry="${esc(p.id)}"${wait ? ` data-retry-at="${p.retryAt}" disabled` : ''}>${wait ? `Retry in ${waitSaying(wait)}` : 'Retry'}</button>`}<button data-unsend="${esc(p.id)}">Discard</button></div>`;
  }
  if (p.postedId && sendLate(p, now)) {
    // The platform took it and named it: it is there, only not back in the inbox yet.
    return `<div class="unsent late" role="status"><span class="why">Sent. Waiting for ${esc(PLATFORM[p.source] || 'the platform')}</span>
      <button data-unsend="${esc(p.id)}">Hide</button></div>`;
  }
  if (p.status !== 'sending' && p.status !== 'sent') return undoLine(p.thread, p.postedId);
  return `<div class="sendbar" data-send="${esc(p.id)}" role="progressbar" aria-label="Sending" aria-valuemin="0" aria-valuemax="100"><i></i></div>`;
}

/** Why a reply Microsoft throttled did not go, by its status (src/graphretry.js). */
const THROTTLED_WHY = {
  429: 'Microsoft Teams is rate limiting the inbox (too many changes in a short time)',
  503: 'Microsoft Teams is unavailable for a moment',
};

/**
 * Counts the Retry of replies Microsoft throttled down to when it said to try again, once a
 * second, and lets it be pressed then; stops once none waits.
 */
let retryTicker = 0;
function tickRetries() {
  if (retryTicker) return;
  retryTicker = setInterval(() => {
    const now = Date.now();
    for (const b of document.querySelectorAll('button[data-retry-at]')) {
      const s = Math.ceil((Number(b.dataset.retryAt) - now) / 1000);
      if (s > 0) b.textContent = `Retry in ${waitSaying(s)}`;
      else {
        b.removeAttribute('data-retry-at');
        b.disabled = false;
        b.textContent = 'Retry';
      }
    }
    if (!state.sending.some((p) => p.retryAt > now)) {
      clearInterval(retryTicker);
      retryTicker = 0;
    }
  }, 1000);
}

const REDUCED_MOTION = matchMedia('(prefers-reduced-motion: reduce)');
// Replies to a thread go out in the order they were written: each waits for the one before.
const sendQueue = new Map();
let sendSeq = 0;
let sendFrame = 0;

/**
 * How the viewer's messages on `source` look (their name there, avatar and account), from
 * the latest one opspile has, this thread's first: a reply being sent looks the same.
 */
function ownLook(key, source) {
  const lists = [key, ...state.cache.keys()].map((k) => state.cache.get(k)?.data?.messages || []);
  for (const list of lists) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      if (m.mine && m.source === source && m.author?.kind === 'person' && !m.deletedAt) {
        return { author: m.author, avatar: m.avatar || null, authorKey: m.authorKey || null };
      }
    }
  }
  return { author: { kind: 'person', name: state.me.name, staff: true }, avatar: null, authorKey: null };
}

/**
 * How the bot's messages look where thread `key` is (its platform and workspace), from the
 * latest one the viewer posted as the bot that opspile has, this thread's first: a reply being
 * sent as the bot looks the same. Without one, it is "The bot" (`unnamed`).
 */
function appLook(key) {
  const place = String(key).split(':').slice(0, 2).join(':');
  const lists = [key, ...state.cache.keys()].map((k) => state.cache.get(k)?.data?.messages || []);
  for (const list of lists) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      if (m.editable === 'app' && String(m.thread).startsWith(`${place}:`) && !m.deletedAt) {
        return { author: m.author, avatar: m.avatar || null, authorKey: m.authorKey || null };
      }
    }
  }
  return {
    author: { kind: 'bot', name: 'The bot', staff: false }, avatar: null, authorKey: null, unnamed: true,
  };
}

/** Shows the thread's replies being sent as they are now, if it is open. */
function showSending(key) {
  saveSending();
  if (state.sending.some((p) => p.retryAt > Date.now())) tickRetries();
  if (state.open === key && state.cache.get(key)) openThread(key, { live: true, cached: true });
  else if (startedShown() && (key === STARTED || key === started.key)) renderStarted();
}

/** Fills the bars, one frame at a time, while any are on their way. */
function animateSending() {
  if (sendFrame || REDUCED_MOTION.matches) return;
  const frame = () => {
    sendFrame = 0;
    const now = Date.now();
    const through = new Set();
    let more = false;
    for (const p of state.sending) {
      if (p.status !== 'sending' && p.status !== 'sent') continue;
      const look = sendBar(p, now);
      if (look.over) {
        p.status = 'delivered';
        through.add(p.thread);
        continue;
      }
      more = true;
      for (const el of document.querySelectorAll(`.sendbar[data-send="${CSS.escape(p.id)}"]`)) {
        el.style.setProperty('--p', look.fill.toFixed(4));
        el.style.opacity = look.opacity.toFixed(3);
        el.setAttribute('aria-valuenow', String(Math.round(look.fill * 100)));
      }
    }
    for (const key of through) showSending(key);
    if (more) sendFrame = requestAnimationFrame(frame);
  };
  sendFrame = requestAnimationFrame(frame);
}

/** Posts reply `p` once the thread's replies before it are out. Resolves to whether it went. */
function postPending(p) {
  const key = p.thread;
  const run = (sendQueue.get(key) || Promise.resolve()).catch(() => {}).then(() => deliver(p));
  sendQueue.set(key, run);
  run.finally(() => { if (sendQueue.get(key) === run) sendQueue.delete(key); });
  return run;
}

/**
 * Posts reply `p`, as you (POST /api/post), or as the bot (`app`, POST /api/post/app: one a page
 * left behind, retried here), under its key. Resolves to whether it went.
 */
async function deliver(p) {
  Object.assign(p, {
    status: 'sending', startedAt: Date.now(), doneAt: null, error: null, retryAt: 0, throttled: 0,
  });
  saveSending();
  animateSending();
  let res = null;
  let data = {};
  try {
    // With files, as multipart (src/attach.js).
    // A reply in a thread started here before the inbox had it goes to the platform's thread.
    const where = p.root ? { channel: p.channel, root: p.root } : { thread: p.thread };
    res = await postWith(p.app ? '/api/post/app' : '/api/post', { ...where, text: p.body, mentions: p.mentions, key: p.key, ...(p.base ? { draft: p.base } : {}) }, p.uploads || []);
    data = res.data || {};
  } catch { /* offline, or the connection dropped */ }
  if (!res?.ok) {
    p.status = sendOutcome(res);
    // The Worker says the first try did not finish: only the person can decide to send it again.
    p.asked = Boolean(data.unknown);
    // Teams refused it, maybe as you are not in the team: the reply box offers Request to join.
    p.join = Boolean(data.join);
    if (p.join && (!joinable.has(p.thread) || joinedTeams.has(p.thread))) {
      joinedTeams.delete(p.thread);
      joinable.add(p.thread);
      if (state.open === p.thread) drawTeamJoin(p.thread);
    }
    p.error = data.error || (res?.status ? `could not send (${res.status})` : 'could not reach the inbox');
    if (data.throttled) {
      p.throttled = data.throttled.status;
      p.retryAt = Date.now() + Math.max(1, Number(data.throttled.retryAfter) || 1) * 1000;
      tickRetries();
    }
    state.sendError = p.error;
    if (data.connect) state.me.connected = { ...state.me.connected, [data.connect]: false };
    // The account may upload once it is connected again with file access.
    const again = data.files && (data.reconnect || data.connect);
    if (again) toast(p.error, { label: 'Connect again', href: authStart(again, true) });
    // Somewhere else by now: say so there.
    const here = state.open === p.thread || (startedShown() && started.key === p.thread);
    if (!here) toast(`A reply was not sent: ${p.error}`, { label: 'Show', run: () => openThread(p.thread) });
    // The reply box offers to connect the account.
    if (data.connect && state.open === p.thread) openThread(p.thread, { live: true });
    else showSending(p.thread);
    return false;
  }
  const now = Date.now();
  // The reply as sent: emoji names as the platform knows them (src/shortcodes.js), e.g. the
  // emoji Clef picked for a name nobody has.
  const reworded = typeof data.text === 'string' && data.text !== p.body;
  Object.assign(p, {
    body: reworded ? data.text : p.body, postedId: data.id || null, sentAt: now, doneAt: now, status: REDUCED_MOTION.matches ? 'delivered' : 'sent',
  });
  saveSending();
  // Sent by accident: taken back from under its bubble (`undoLine`), or from the toast where the
  // thread is not in view (its message's menu deletes it later too).
  const here = state.open === p.thread || (startedShown() && started.key === p.thread);
  const offered = offerUndo(p);
  const undo = offered && !here ? { label: 'Undo', run: offered } : null;
  // Not back by then: its bubble says so (or goes, if the platform did not name it).
  setTimeout(() => showSending(p.thread), (p.app ? SEND_APP_ARRIVE_MS : SEND_ARRIVE_MS) + 500);
  if (p.base && state.cache.get(p.thread)?.data?.draft?.updated_at === p.base) setCachedDraft(p.thread, null);
  const invited = invitedSaying(data);
  const remind = remindSaying(data);
  // The offer to let the agent post waits for what is said of the mentions to be dismissed.
  const offer = data.postingOffer ? () => offerPosting(p.thread, data.postingOffer) : null;
  if (invited || remind) {
    const stay = missedMention(data) || Boolean(offer);
    const acts = [...(remind ? remindActions(data, p.thread) : []), undo].filter(Boolean);
    toast([invited, remind].filter(Boolean).join(' '), acts.length ? acts : null, {
      stay, ...(offer ? { dismiss: { label: 'Dismiss', run: offer } } : {}), ms: undo ? UNDO_MS : 0,
    });
  } else if (offer) offer();
  else if (undo) toast(p.app ? 'Sent as the bot.' : 'Sent.', undo, { ms: UNDO_MS });
  if (p.status === 'delivered' || reworded) showSending(p.thread);
  if (p.status !== 'delivered') animateSending();
  return true;
}

/**
 * Sends the reply box as you, or the shared draft `draft` as it is (its line's "Send as me"),
 * which leaves the reply box alone unless it holds that draft.
 */
async function send(key, thread, draft = null) {
  if (joinOut(key)) {
    toast('You are not in this Teams team, so Teams takes no reply of yours: request to join it first.');
    return false;
  }
  const box = $('reply');
  const body = (draft ? draft.body : box.value).trim();
  // The files in the tray go with the reply box; a draft sent from its line takes its own.
  const attached = draft ? draft.attached || [] : state.attachments.get(key) || [];
  state.sendError = null;
  if (!body && !attached.length) return false;
  closeMentions();
  const mentions = draft ? (draft.mentions || []) : mentionsIn(key, body);
  // Who they are, while the picks are still here: the bubble keeps it until the reply arrives
  // (the thread's `mentioned` only knows the names its messages had when it was fetched).
  const picked = mention.picked.get(key);
  const kinds = Object.fromEntries(mentions.map((m) => [m.name, (picked?.has(m.name) && pickedKind(picked.get(m.name))) || mentionKindOf(m.name)]).filter(([, k]) => k));
  // Sent from the thread's draft: that uses it up (unless a colleague changed it since).
  const c = state.composers.get(key);
  const base = draft ? draft.updated_at : c?.base;
  // Shown at once, as it will look once sent; the box is free for the next one (a draft sent
  // from its line leaves the box alone, unless the box holds that draft).
  // The files go with it (`uploads`), and show in its bubble (`files`) until it arrives.
  const files = attached.map((a) => ({ name: a.file.name, type: a.file.type, url: a.url }));
  if (attached.length && !draft) {
    state.attachments.delete(key);
    renderTray(key);
  }
  if (!draft || (c?.base === base && c.text.trim() === body)) {
    box.value = '';
    growReply(box);
    state.composers.set(key, { text: '', from: '', base: null });
    mention.picked.delete(key);
    // The draft's pictures the box took in went with it from its line.
    if (draft && state.trayed?.has(key)) {
      state.attachments.delete(key);
      renderTray(key);
    }
  }
  // The box's tray no longer holds the draft's pictures: it sent them, or the draft went.
  state.trayed?.delete(key);
  sendSeq += 1;
  const p = {
    thread: key, body, mentions, kinds, base, files, uploads: attached.map((a) => a.file), at: new Date().toISOString(), id: `pending-${Date.now()}-${sendSeq}`, key: crypto.randomUUID(), source: thread.source, status: 'sending', ...ownLook(key, thread.source),
  };
  state.sending.push(p);
  showSending(key);
  return postPending(p);
}

/** Sends a reply that failed again. */
function retrySend(id) {
  const p = state.sending.find((x) => x.id === id);
  if (!p || p.filesLost || (p.status !== 'failed' && p.status !== 'unknown')) return;
  // Not before Microsoft said to try again (its button waits too, `sendState`).
  if (p.retryAt > Date.now()) return;
  // The same key, so a post that did go out is not posted again, unless the person decided to.
  Object.assign(p, {
    status: 'sending', startedAt: null, error: null, key: sendDecides(p, Date.now()) ? crypto.randomUUID() : p.key, asked: false,
  });
  showSending(p.thread);
  animateSending();
  postPending(p);
}

/**
 * Throws a reply that failed away, with a moment to take that back; or stops showing one that
 * was sent and is late to come back (it shows once it arrives).
 */
function discardSend(id) {
  const i = state.sending.findIndex((x) => x.id === id);
  if (i < 0) return;
  const late = state.sending[i].postedId && sendLate(state.sending[i]);
  if (!late && state.sending[i].status !== 'failed' && state.sending[i].status !== 'unknown') return;
  const [p] = state.sending.splice(i, 1);
  showSending(p.thread);
  toast(late ? 'Hidden. The reply was sent.' : 'Reply discarded.', { label: 'Undo', run: () => { state.sending.push(p); showSending(p.thread); } });
}

// ---------------------------------------------------------------- taking a send back
// What was sent by accident is taken back: the line under its bubble says it went, with Undo,
// for a few seconds (`UNDO_MS`, `undoLine`; the toast has it where the thread is not in view),
// and your message's menu has Delete as long as it is there. Either deletes
// it on its platform as it was sent (as you, or as the bot: POST /api/delete, src/edit.js), also
// before it is back, and Undo puts its text (and files) back where it was written. The message
// shows deleted at once (`state.deleting`), until the platform's own deletion arrives.
const UNDO_MS = 10000;
const DELETING_MS = 5 * 60 * 1000;
// A deletion without an answer, or with the Worker's busy or down, is asked again this often, a
// little later each time: a message deleted already is gone, as asked (src/edit.js).
const DELETE_TRIES = 3;
const DELETE_AGAIN_MS = 1500;
// The replies whose Undo is being asked here, by id: once each, also when a reload resumed one.
const takingBack = new Set();
// The replies just sent whose Undo is under their bubble, by the reply's own id (`pending-…`): the
// reply, until when, what the line says and what Undo does. Its message has it too once it is back
// in place of the bubble; a message is the reply's only in the reply's thread, with the id the
// platform gave it (another thread's, a channel's of another workspace, may have the same id).
// The first message of a thread posted from the composer has it the same way (`postNew`).
const undoOffers = new Map();

/**
 * Offers Undo under reply `p`, which the platform took, for `UNDO_MS`, where it can be taken
 * back (`can`, `unsendable` for a reply): what takes it back, once (for a toast where its thread
 * is not in view), or null when it is not offered. The line goes when the time is up. A reply
 * is taken back into its reply box (`takeBack`); a new thread's first message into the composer
 * (`run`, `unpost`), which the line says (`said`, `title`).
 */
function offerUndo(p, {
  can = unsendable(p), run = () => takeBack(p), said = p.app ? 'Sent as the bot' : 'Sent',
  title = 'Delete it, and put its text back in the reply box',
} = {}) {
  if (!can) return null;
  const until = Date.now() + UNDO_MS;
  const undo = () => {
    if (undoOffers.get(p.id)?.undo === undo) undoOffers.delete(p.id);
    run();
  };
  undoOffers.set(p.id, {
    p, until, said, title, undo,
  });
  setTimeout(() => {
    if (undoOffers.get(p.id)?.until !== until) return;
    undoOffers.delete(p.id);
    showSending(p.thread);
  }, UNDO_MS);
  return undo;
}

/** The offer of Undo for message `id` of thread `thread` (or a reply being sent there), or null. */
function undoOfferFor(thread, id) {
  if (!thread || !id) return null;
  const now = Date.now();
  for (const o of undoOffers.values()) {
    if (o.p.thread === thread && String(o.p.postedId) === String(id) && o.until > now && !o.p.undoing) return o;
  }
  return null;
}

/** The line under message `id` of `thread` (or a reply being sent) while its Undo is offered, or ''. */
function undoLine(thread, id) {
  const o = undoOfferFor(thread, id);
  if (!o) return '';
  return `<div class="unsent sent" role="status"><span class="why">${esc(o.said)}</span>
      <button data-undo-send="${esc(o.p.id)}" title="${esc(o.title)}">Undo</button></div>`;
}

/** The Undo of reply `id` (its own, `pending-…`) pressed, while it is offered: once, the line gone. */
function undoOffered(id) {
  const o = undoOffers.get(id);
  if (!o) return;
  o.undo();
  showSending(o.p.thread);
}

/**
 * POSTs /api/delete `body` until it has an answer that is not the Worker's 5xx, `DELETE_TRIES`
 * times at most: that answer (as `request`'s), or null when there was none.
 */
async function deleteSent(body) {
  for (let i = 0; i < DELETE_TRIES; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (i) await new Promise((done) => { setTimeout(done, DELETE_AGAIN_MS * i); });
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await request('POST', '/api/delete', body);
      if (res.status < 500) return res;
    } catch { /* no answer: it may have been deleted, or not */ }
  }
  return null;
}

/**
 * Whether reply `p`, which the platform took and named, can be taken back from here: as the bot,
 * or as you with a token that may (`/api/me`'s `edit`, as `canEdit`).
 */
const unsendable = (p) => Boolean(p.postedId) && !state.as && !state.data?.me?.readonly
  && (p.app || Boolean(state.me?.edit?.[accountFor(p)]));

/**
 * `text` (and `files`, `mentions`) back in the reply box of `key`, before what is written there
 * now, as when it was written: the box of the pane, focused, if it is that one.
 */
function backInBox(key, text, { files = [], mentions = [] } = {}) {
  const c = state.composers.get(key);
  const now = c?.text?.trim() ? `${text}\n\n${c.text.trimStart()}` : text;
  state.composers.set(key, c ? { ...c, text: now } : { text: now, from: '', base: null });
  pickMentions(key, mentions);
  if (files.length) {
    state.attachments.set(key, [...(state.attachments.get(key) || []), ...files.map((file) => {
      attachSeq += 1;
      return { id: `a${attachSeq}`, file, url: /^image\//.test(file.type) ? URL.createObjectURL(file) : null };
    })]);
    renderTray(key);
  }
  const box = inPane(key) && $('reply');
  if (!box) return;
  box.value = now;
  growReply(box);
  box.focus();
  box.setSelectionRange(text.length, text.length);
}

/**
 * Takes reply `p` back (its Undo, `offerUndo`): deletes its message, and its text goes back into the
 * thread's reply box (`backInBox`). Its bubble goes, or its message shows deleted. Until the
 * deletion is answered the reply stays (`undoing`), in localStorage too, so that its message
 * arriving, or arriving deleted, does not settle it and its text with it, and the next page asks
 * again (`restoreSending`). Without an answer its text goes back all the same, unsure
 * (docs/models/MessageDelete.tla).
 */
async function takeBack(p) {
  if (takingBack.has(p.id)) return;
  takingBack.add(p.id);
  p.undoing = true;
  if (!state.sending.some((x) => x.id === p.id)) state.sending.push(p);
  saveSending();
  // A reply in a thread started here may be in one the inbox does not have yet.
  const where = p.root ? { channel: p.channel, root: p.root } : { thread: p.thread };
  const res = await deleteSent({ ...where, id: p.postedId });
  takingBack.delete(p.id);
  if (res && !res.ok) {
    delete p.undoing;
    saveSending();
    showSending(p.thread);
    refusal(res);
    return;
  }
  state.sending = state.sending.filter((x) => x.id !== p.id);
  saveSending();
  if (res) state.deleting.set(`${res.data.thread}|${p.postedId}`, Date.now());
  // The box of the thread being started, while it is the one in the pane.
  const into = startedShown() && started.key === p.thread ? STARTED : p.thread;
  backInBox(into, p.body, { files: p.uploads || [], mentions: p.mentions });
  showSending(p.thread);
  const here = inPane(into);
  const show = here ? null : { label: 'Show', run: () => openThread(p.thread) };
  const box = here ? 'the reply box' : 'its thread\'s reply box';
  toast(res ? `Deleted. Its text is back in ${box}.`
    : `No answer: it may not be deleted. Its text is back in ${box}; look at the thread before you send it again.`, show);
}

/**
 * Takes thread `s`, started from the composer, back (the Undo under its first message, or the
 * toast's where it is not in view, `offerUndo`): deletes its first
 * message, and the composer has its text again, in that channel, with what its reply box held.
 * Not once you replied in it: those replies are on their way, and are deleted from their menus.
 */
async function unpost(s) {
  const { channel, p } = s;
  const replied = startedSending(s).some((x) => x !== p)
    || (state.cache.get(s.key)?.data?.messages || []).some((m) => m.id !== p.postedId && !m.deletedAt);
  if (replied) {
    toast('Not taken back: it has your replies now. Delete its messages from their menus.');
    return;
  }
  const res = await deleteSent({ channel: channel.ref, id: p.postedId });
  if (res && !res.ok) {
    refusal(res);
    return;
  }
  if (res) state.deleting.set(`${res.data.thread}|${p.postedId}`, Date.now());
  state.sending = state.sending.filter((x) => x !== p);
  saveSending();
  const here = (startedShown() && started === s) || (Boolean(s.key) && state.open === s.key);
  // What its reply box holds: the box of the thread being started, or of the thread once it came.
  const box = started === s ? STARTED : s.key;
  const meanwhile = box && state.composers.get(box)?.text?.trim();
  if (box) {
    state.composers.delete(box);
    mention.picked.delete(box);
  }
  if (started === s) {
    clearTimeout(s.timer);
    started = null;
  }
  if (state.awaiting === s.key) state.awaiting = null;
  const had = composerFor(NEW).text.trim();
  state.composers.set(NEW, { text: [p.body, meanwhile, had].filter(Boolean).join('\n\n'), from: '', base: null });
  pickMentions(NEW, p.mentions);
  const compose = async (push) => {
    await openCompose({ push });
    if (!state.compose) return;
    state.compose.channel = channel;
    renderCompose();
    $('reply')?.focus();
  };
  const said = res ? `Deleted from ${channel.name}.`
    : `No answer: it may not be deleted from ${channel.name}. Look there before you send it again.`;
  if (here) {
    await compose(false);
    toast(`${said} Its text is back here.`);
  } else {
    toast(`${said} Its text is back in a new thread.`, { label: 'Show', run: () => compose(true) });
  }
}

/** Asks before message `m` is deleted (`confirmInPage`): true, false, or null. */
const askDelete = (m, signal) => confirmInPage(`Delete this message for everyone in the channel?${m.editable === 'app' ? ' The bot posted it for you.' : ''}`, m.body, signal, 'Delete', true);

/**
 * Deletes message `id` of thread `key`, as it was sent: it shows deleted at once, and as it was
 * again if the platform refused. The answer of POST /api/delete, or `{ failed, error }`.
 */
async function deleteNow(key, id) {
  const m = messageOf(key, id);
  state.deleting.set(id, Date.now());
  repaint(key);
  const res = await write('/api/delete', { thread: m.thread, id: m.id }, {
    what: 'The message was not deleted',
    again: () => messageOf(key, id) && deleteNow(key, id),
  });
  if (res.failed) {
    state.deleting.delete(id);
    repaint(key);
  }
  return res;
}

/** Your message `id` in the open thread, deleted from its menu once you said so. */
async function deleteOwn(id) {
  const key = state.open;
  const m = messageOf(key, id);
  if (m && canEdit(m) && !state.deleting.has(id) && await askDelete(m)) await deleteNow(key, id);
}

// ---------------------------------------------------------------- replies kept until they arrive
// Replies being sent are kept in localStorage (per person, by id) until their message is back
// from the platform, they are discarded, or they expire, so that leaving the page (a reload,
// closing the tab, a crash) does not lose one: the next page shows it again. One that was on its
// way then says nobody knows whether it went out, with Retry under the same key (the Worker's
// `post_keys` answers a retry of a post that went out, src/postkeys.js), as the bot again if it
// was sent as the bot; one the platform took waits for its message, as here, and one being taken
// back (`undoing`) is taken back again. Files cannot be
// kept: a reply that had some and did not go out cannot be sent again, and says so. New threads
// (`started`, the composer) are not kept. Other tabs hear of changes (the `storage` event): what
// is gone there goes here, and a reply's new state is taken over.
const SENDING_STORE = 'opspile.sending';
const SENDING_FIELDS = ['thread', 'body', 'mentions', 'kinds', 'base', 'at', 'id', 'key', 'source', 'status', 'postedId', 'sentAt', 'error', 'asked', 'app', 'author', 'avatar', 'authorKey', 'unnamed', 'filesLost', 'undoing', 'retryAt', 'throttled'];
// The longest a reply that did not go out is kept: after that, nobody is going to send it.
const SENDING_MAX_MS = 7 * 24 * 60 * 60 * 1000;
// The ids of replies this page has had: one of them no longer here is gone from the store too.
const sendingKnown = new Set();

/** Whether reply `p` is kept: a reply in a thread the inbox has. */
const sendingKept = (p) => !p.started && p.thread !== STARTED && p.thread !== NEW;

/**
 * Whether reply `p` stays whatever its thread has: on its way, failed, or being taken back
 * (`takeBack`), which ends once the deletion is answered, not when its message arrives.
 */
function sendingStays(p) {
  return Boolean(p.undoing) || p.status === 'sending' || p.status === 'failed';
}

/** Reply `p` as it is kept: what it shows and how it went, without its files' bytes. */
function keptReply(p) {
  const o = Object.fromEntries(SENDING_FIELDS.filter((k) => p[k] !== undefined && p[k] !== null).map((k) => [k, p[k]]));
  // A reply as the bot shows none of its files while it goes (sendAsApp), but has them.
  o.files = (p.files?.length ? p.files : p.uploads || []).map((f) => ({ name: f.name, type: f.type }));
  return o;
}

/**
 * A kept reply `o` as a page that did not send it shows it, at `now`, or null when it is too old.
 * One that was on its way: nobody knows whether it went out. One the platform took waits for its
 * message. One that had files and did not go out cannot go again (`filesLost`).
 */
function restoredReply(o, now = Date.now()) {
  if (!o || !o.id || !o.thread || typeof o.body !== 'string') return null;
  const taken = o.status === 'sent' || o.status === 'delivered';
  if (taken ? now - (o.sentAt || 0) >= SEND_KEEP_MS : now - Date.parse(o.at) >= SENDING_MAX_MS) return null;
  const p = {
    ...o, files: o.files || [], uploads: [], startedAt: null, doneAt: taken ? o.sentAt : null, shown: true,
  };
  if (taken) p.status = 'delivered';
  else if (p.status === 'sending') Object.assign(p, { status: 'unknown', error: 'the page was left while it was being sent', asked: false });
  if (!taken && p.files.length) p.filesLost = true;
  return p;
}

const sendingStoreKey = () => (state.me && !state.as ? `${SENDING_STORE}.${state.me.id}` : null);
function storedSending() {
  try { return JSON.parse(localStorage.getItem(sendingStoreKey()) || '{}') || {}; } catch { return {}; }
}

/** Writes this page's replies being sent to the store, leaving other tabs' alone. */
function saveSending() {
  const name = sendingStoreKey();
  if (!name) return;
  const stored = storedSending();
  const here = new Set();
  for (const p of state.sending) {
    if (!sendingKept(p)) continue;
    here.add(p.id);
    sendingKnown.add(p.id);
    stored[p.id] = keptReply(p);
  }
  for (const id of [...sendingKnown]) {
    if (here.has(id)) continue;
    delete stored[id];
    sendingKnown.delete(id);
  }
  const now = Date.now();
  for (const [id, o] of Object.entries(stored)) if (!restoredReply(o, now)) delete stored[id];
  try {
    if (Object.keys(stored).length) localStorage.setItem(name, JSON.stringify(stored));
    else localStorage.removeItem(name);
  } catch { /* storage is off, or full: the replies live in this page only */ }
}

/** Shows the replies a page left behind (the page itself, before a reload), once signed in. */
function restoreSending() {
  if (!sendingStoreKey()) return;
  const now = Date.now();
  for (const o of Object.values(storedSending())) {
    if (state.sending.some((p) => p.id === o.id)) continue;
    const p = restoredReply(o, now);
    if (!p) continue;
    state.sending.push(p);
    sendingKnown.add(p.id);
    // Not late yet: its bubble says so when it is.
    const left = p.sentAt && (p.app ? SEND_APP_ARRIVE_MS : SEND_ARRIVE_MS) - (now - p.sentAt);
    if (left > 0) setTimeout(() => showSending(p.thread), left + 500);
  }
  saveSending();
  // An Undo the page left before it was answered: asked again (`takeBack`).
  for (const p of state.sending) if (p.undoing) takeBack(p);
}

/**
 * Another tab changed the store (its `storage` event `e`): a reply gone there (it arrived, or was
 * discarded) goes here too, and one that went on there (it was retried and went out, or is being
 * taken back) shows so here. One that went out here stays so: another tab's own try of it may
 * have failed since.
 */
function followSending(e) {
  if (!e.key || e.key !== sendingStoreKey()) return;
  let stored = {};
  try { stored = JSON.parse(e.newValue || '{}') || {}; } catch { return; }
  const changed = new Set();
  state.sending = state.sending.filter((p) => {
    if (!sendingKept(p) || !sendingKnown.has(p.id) || stored[p.id] || p.status === 'sending') return true;
    sendingKnown.delete(p.id);
    changed.add(p.thread);
    return false;
  });
  for (const p of state.sending) {
    const o = stored[p.id];
    if (!o || p.status === 'sending' || o.status === 'sending' || (o.status === p.status && o.postedId === p.postedId && Boolean(o.undoing) === Boolean(p.undoing))) continue;
    if ((p.status === 'sent' || p.status === 'delivered') && o.status !== 'sent' && o.status !== 'delivered') continue;
    const r = restoredReply(o);
    if (!r) continue;
    for (const k of ['status', 'postedId', 'sentAt', 'doneAt', 'error', 'asked', 'key', 'body', 'undoing']) p[k] = r[k];
    changed.add(p.thread);
  }
  for (const key of changed) if (state.open === key && state.cache.get(key)) openThread(key, { live: true, cached: true });
}
window.addEventListener('storage', followSending);

// Leaving the page (a reload, closing the tab, the browser's Back out of the inbox) while a
// reply is still on its way cuts the post off. A reply kept in localStorage comes back on the
// next page, unsure whether it went out; one with files (whose bytes are not kept), or a new
// thread, would be lost. The browser asks first, then and only then.
window.addEventListener('beforeunload', (e) => {
  const losing = state.sending.some((p) => p.status === 'sending' && (!sendingKept(p) || p.uploads?.length));
  if (!losing && !state.compose?.posting) return;
  e.preventDefault();
  e.returnValue = '';
});

// ---------------------------------------------------------------- reply boxes kept
// What was typed in a thread's reply box and not sent is kept in localStorage too (per person,
// by inbox entry: `opspile.composers.<person>`), so that a reload, a closed tab or a crash does
// not lose it: the next page puts it back in the box (`restoreComposers`). Only a box's own text
// is kept (boxState `own` or `diverged`), with the @-mentions picked in it; one that holds the
// draft unchanged has it from the draft, and an empty one (sent, discarded, cleared) leaves the
// store. Each tab writes only the boxes it changed, so tabs do not undo each other's. Kept for a
// week; not while viewing as somebody else, nor the new thread's composer.
const COMPOSER_STORE = 'opspile.composers';
const COMPOSER_KEEP_MS = 7 * 24 * 3600 * 1000;
const COMPOSER_SAVE_MS = 300;
const composerStoreKey = () => (state.me && !state.as ? `${COMPOSER_STORE}.${state.me.id}` : null);
const composersChanged = new Set();
let composersTimer = null;
const freshComposer = (o, now) => Boolean(o) && now - o.at < COMPOSER_KEEP_MS;

function storedComposers() {
  try { return JSON.parse(localStorage.getItem(composerStoreKey()) || '{}') || {}; } catch { return {}; }
}

/** Thread `key`'s reply box changed: it is written to the store a moment later. */
function keepComposer(key) {
  if (key === 'new' || key === 'started') return; // NEW, STARTED: the new thread's composer
  composersChanged.add(key);
  clearTimeout(composersTimer);
  composersTimer = setTimeout(saveComposers, COMPOSER_SAVE_MS);
}

/** What of thread `key`'s reply box is kept, or null when nothing is. */
function keptComposer(key) {
  const c = state.composers.get(key);
  const how = boxState(c);
  if (how !== 'own' && how !== 'diverged') return null;
  const picked = [...(mention.picked.get(key)?.values() || [])].filter((m) => c.text.includes(`@${m.name}`));
  return { text: c.text, from: c.from || '', base: c.base || null, mentions: picked, at: Date.now() };
}

/** Writes the reply boxes this page changed to the store, leaving the others alone. */
function saveComposers() {
  clearTimeout(composersTimer);
  composersTimer = null;
  const name = composerStoreKey();
  if (!name || !composersChanged.size) return;
  const stored = storedComposers();
  for (const key of composersChanged) {
    const kept = keptComposer(key);
    if (kept) stored[key] = kept; else delete stored[key];
  }
  composersChanged.clear();
  const now = Date.now();
  for (const [key, o] of Object.entries(stored)) if (!freshComposer(o, now)) delete stored[key];
  try {
    if (Object.keys(stored).length) localStorage.setItem(name, JSON.stringify(stored));
    else localStorage.removeItem(name);
  } catch { /* storage is off, or full: the text lives in this page only */ }
}

/** Puts back in their boxes what a page left typed and not sent, once signed in. */
function restoreComposers() {
  if (!composerStoreKey()) return;
  const now = Date.now();
  for (const [key, o] of Object.entries(storedComposers())) {
    if (state.composers.has(key) || !freshComposer(o, now) || typeof o.text !== 'string' || !o.text.trim()) continue;
    Map.prototype.set.call(state.composers, key, { text: o.text, from: o.from || '', base: o.base || null });
    pickMentions(key, Array.isArray(o.mentions) ? o.mentions : []);
  }
}

// Leaving the page, or putting it in the background, writes what is still waiting for its
// moment (`visibilitychange` bubbles from the document to the window).
window.addEventListener('pagehide', saveComposers);
window.addEventListener('visibilitychange', () => { if (document.hidden) saveComposers(); });

const appKeys = new Map();

/**
 * Posts `text` in the thread as the opspile app (POST /api/post/app), where the channel lets
 * the app post; `base` is the version of the shared draft it sends, which it uses up. Its
 * `@Name`s of the people picked in the reply box (or `mentions`: a draft's) are real
 * mentions, as when you send it. `again` sends it under a new key, knowing it may go out twice.
 * It shows at once, as a reply you send does; if it did not go out, its bubble goes again. It is
 * kept with its key (`saveSending`): restored after the page was left, its Retry goes as the bot
 * (`deliver`), under that key unless the person decides to send it again.
 * Resolves to `{ invited, missed }` (what `invitedSaying` says, or '', and `missedMention`;
 * its Undo is under its bubble, `offerUndo`), or to `{ error, unsure }`;
 * `unsure` when nobody knows whether it went out.
 */
async function sendAsApp(key, text, base, { mentions = mentionsIn(key, text), files = [], again = false } = {}) {
  // Sending the same thing again after a lost or refused answer is a retry. A key stays until
  // the post went out, so that nothing goes out twice without the person saying so (`again`).
  const once = JSON.stringify([key, text, files.map((f) => [f.name, f.size])]);
  if (again) appKeys.delete(once);
  if (!appKeys.has(once)) appKeys.set(once, crypto.randomUUID());
  sendSeq += 1;
  const kinds = Object.fromEntries(mentions.map((m) => [m.name, mentionKindOf(m.name)]).filter(([, k]) => k));
  // `base`: the draft it sends, whose line is not offered again while it goes (renderDraftBar).
  // Its key and files (`uploads`) go with it, for a page that restores it (`restoredReply`).
  const p = {
    thread: key, body: text.trim(), mentions, kinds, base, files: [], uploads: files, at: new Date().toISOString(), id: `pending-${Date.now()}-${sendSeq}`, key: appKeys.get(once), source: state.cache.get(key)?.data?.thread?.source || String(key).split(':')[0], status: 'sending', startedAt: Date.now(), doneAt: null, app: true, ...appLook(key),
  };
  state.sending.push(p);
  showSending(key);
  animateSending();
  const res = await postWith('/api/post/app', {
    thread: key, text, key: appKeys.get(once), ...(mentions.length ? { mentions } : {}), ...(base ? { draft: base } : {}),
  }, files).catch((e) => ({ ok: false, status: 0, data: { error: `could not send: ${e.message}` } }));
  // Kept when it did not go too: another tab may be retrying it under the key (`restoredReply`).
  if (res.ok) appKeys.delete(once);
  if (!res.ok) {
    // Not sent, or nobody knows: the caller says so, and the bubble goes.
    state.sending = state.sending.filter((x) => x !== p);
    showSending(key);
    return { error: res.data.error || `could not send (${res.status})`, unsure: sendOutcome(res) === 'unknown' };
  }
  const now = Date.now();
  // As sent: emoji names as the platform knows them (src/shortcodes.js).
  const reworded = typeof res.data.text === 'string' && res.data.text !== p.body;
  Object.assign(p, {
    body: reworded ? res.data.text : p.body, postedId: res.data.id || null, sentAt: now, doneAt: now, status: REDUCED_MOTION.matches ? 'delivered' : 'sent',
  });
  saveSending();
  setTimeout(() => showSending(key), SEND_APP_ARRIVE_MS + 500);
  if (p.status !== 'delivered') animateSending();
  const c = state.composers.get(key);
  if (c && c.text.trim() === text.trim()) {
    state.composers.set(key, { text: '', from: '', base: null });
    if (state.open === key && $('reply')) { $('reply').value = ''; $('reply').dispatchEvent(new Event('input')); }
  }
  if (base && state.cache.get(key)?.data?.draft?.updated_at === base) setCachedDraft(key, null);
  openThread(key, { live: true });
  // Sent by accident: Undo under its bubble (`undoLine`).
  offerUndo(p);
  return {
    invited: invitedSaying(res.data),
    missed: missedMention(res.data),
  };
}

// ---------------------------------------------------------------- new threads
// The ✎ button by the bell opens a composer in the pane, where a thread would be. It goes to the
// one channel the filters leave (`channelsInView`); with more than one, or none, the header
// has a search for one, and nothing can be posted until one is picked. Posting needs the same
// as a reply (POST /api/post, as yourself) and takes the same text, files and mentions, which
// wait under `NEW` as a thread's do under its key. The channel is picked anew each time; the
// text stays in this tab until it is posted. Posting shows the thread at once, as it will look,
// its message a bubble with the bar a reply has while the platform takes it. The thread then
// comes back through the platform's events (some ten seconds later, now and then a minute or
// more), and opens in its place once it is in the inbox: the team's room says so, and the page
// asks meanwhile. Replies can be sent in the meantime: they go out as soon as the platform has
// the thread (`sendStarted`).
const NEW = 'new';
const CHANNEL_MAX = 50;
const CHANNELS_FOR_MS = 5 * 60 * 1000;
// Asked after 2 s, then less often, up to every 8 s, for five minutes.
const ARRIVAL_FIRST_MS = 2000;
const ARRIVAL_MAX_MS = 8000;
const ARRIVAL_WAIT_MS = 5 * 60 * 1000;
let channelsAsked = null;

/** Whether thread or composer `key` is the one in the pane. */
const inPane = (key) => ((startedShown() && STARTED) || (state.compose ? NEW : state.open)) === key;

/**
 * The channels the viewer may start a thread in (GET /api/channels). The list asked last is
 * answered at once; once it is a few minutes old, it is asked again behind it.
 */
function postableChannels() {
  if (!channelsAsked) {
    const list = get('/api/channels').then((d) => d.channels);
    channelsAsked = { at: Date.now(), list };
    list.catch(() => { if (channelsAsked?.list === list) channelsAsked = null; });
  } else if (Date.now() - channelsAsked.at > CHANNELS_FOR_MS) {
    const asked = channelsAsked;
    asked.at = Date.now();
    get('/api/channels').then((d) => { if (channelsAsked === asked) asked.list = Promise.resolve(d.channels); })
      .catch(() => {});
  }
  return channelsAsked.list;
}

/**
 * The channels the view on screen is about: its team's (or those of the personal view) that
 * its customer and platform filters let through. Only those two say which channel: what the
 * other filters pick are threads, in any channel.
 */
function channelsInView(channels) {
  const lets = (id, v) => (!state.sel[id]?.size || state.sel[id].has(v)) && !state.not[id]?.has(v);
  return channels.filter((c) => (personal() ? c.personal : c.teams.includes(state.team))
    && lets('customer', c.org ?? '(none)') && lets('platform', PLATFORM[c.source]));
}

/** The channels found for what is typed (every word), those of the view on screen first. */
function channelOptions(channels, inView, q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const found = channels.filter((c) => {
    const text = [c.name, c.group, c.orgName].join(' ').toLowerCase();
    return words.every((w) => text.includes(w));
  });
  return [...found.filter((c) => inView.includes(c)), ...found.filter((c) => !inView.includes(c))];
}

const channelIcon = (c) => favImg(PLATFORM_SITE[PLATFORM[c.source]], { alt: PLATFORM[c.source], title: PLATFORM[c.source] });
/** Where a channel is, after its name: the customer, and on Teams the team it is in. */
const channelWhere = (c) => [c.orgName, c.group].filter(Boolean).map(esc).join(', ');

function composeHead({ channel }) {
  const close = `<button class="close" data-close title="Back to the threads" aria-label="Back to the threads">${BACK}</button>`;
  const shut = '<button class="linkish cancel" data-close title="Close (Esc). Your text is kept.">Cancel</button>';
  const where = channel
    ? `<div class="sub">${channelIcon(channel)}<b id="chan-name">${esc(channel.name)}</b>${channelWhere(channel) ? `, <span>${channelWhere(channel)}</span>` : ''} <button class="linkish" data-rechannel>Change</button></div>`
    : '<div class="chanpick"><label class="fld" for="chan-q"><span>Channel</span></label><input id="chan-q" type="search" role="combobox" aria-describedby="chan-hint" aria-autocomplete="list" aria-controls="chan-list" aria-expanded="false" autocomplete="off" spellcheck="false"><span class="hint" id="chan-hint">Search by its name or its customer.</span><ul class="chans s2-float" id="chan-list" role="listbox" aria-label="Channels" hidden></ul></div>';
  return `<div class="ph newthread">${close}<h2>New thread ${shut}</h2>${where}</div>`;
}

function composeFeed({ channel, error, unsure, lost }) {
  const said = channel ? `Your message starts a new thread in ${esc(channel.name)}, posted as you.` : 'Pick a channel above to post.';
  return `<div class="scroller"><div class="feed">${error ? `<div class="compose-error" role="alert">${unsure ? 'May have been posted' : (lost ? 'Not sure it was posted' : 'Not posted')}: ${esc(error)}</div>` : ''}<div class="empty">${said}</div></div></div>`;
}

function composeBox({ channel, posting, unsure }) {
  if (channel && channel.source === 'portal' && !state.me.connected?.portal) {
    return '<div class="composer"><span class="connect">The customer portal is not connected.</span></div>';
  }
  if (channel && !state.me.connected?.[accountFor(channel)]) {
    return `<div class="composer"><span class="connect">To post as yourself, <a href="${esc(authStart(accountFor(channel)))}">connect your ${accountName(accountFor(channel))}</a>.</span></div>`;
  }
  return `<div class="composer"><ul class="mentions s2-float s2-up" id="mention-list" role="listbox" hidden></ul>
    <div class="tray" id="tray" hidden></div>${channel ? attachButton(channel) : ''}
    <textarea id="reply" rows="1" role="combobox" aria-label="${channel ? `Message to ${esc(channel.name)}` : 'Message'}" aria-autocomplete="list" aria-controls="mention-list" aria-expanded="false"></textarea>
    <span class="sendwrap"><button class="send" id="send"${channel ? '' : ' title="Pick a channel first"'}${channel && !posting ? '' : ' disabled'}>${posting ? 'Posting…' : (unsure ? 'Post again' : 'Post')}</button></span></div>`;
}

/** Shows the options for what is typed in the header's search, `open` or closed. */
function renderChannels(open = true) {
  const c = state.compose;
  const input = $('chan-q');
  const ul = $('chan-list');
  if (!c || !input || !ul) return;
  ul.hidden = !open;
  input.setAttribute('aria-expanded', String(open));
  if (!open) { input.removeAttribute('aria-activedescendant'); return; }
  setHtml(ul, c.options.slice(0, CHANNEL_MAX).map((o, i) => `<li role="option" id="chan-${i}" data-i="${i}" class="${i === c.i ? 'on' : ''}" aria-selected="${i === c.i}">${channelIcon(o)}<span class="nm">${esc(o.name)}</span><span class="hint">${channelWhere(o)}</span></li>`).join('')
    || `<li class="none">${input.value.trim() ? 'No channel of yours matches.' : 'You have no channel to post in.'}</li>`);
  if (c.options.length) input.setAttribute('aria-activedescendant', `chan-${c.i}`);
  else input.removeAttribute('aria-activedescendant');
  ul.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
}

/** Picks channel `channel` (or none, to search again). Mentions are of one workspace or tenant. */
function setChannel(channel) {
  const c = state.compose;
  if (!c) return;
  if (channel?.ref !== c.channel?.ref) mention.picked.delete(NEW);
  Object.assign(c, { channel, error: null });
  renderCompose();
  (channel ? $('reply') : $('chan-q'))?.focus();
}

function wireChannels() {
  const c = state.compose;
  const input = $('chan-q');
  const ul = $('chan-list');
  if (!input) return;
  const find = () => {
    Object.assign(c, { i: 0, options: channelOptions(c.all, channelsInView(c.all), input.value) });
    renderChannels();
  };
  input.onfocus = find;
  input.onclick = () => { if (ul.hidden) find(); };
  input.oninput = find;
  input.onblur = () => renderChannels(false);
  input.onkeydown = (e) => {
    const n = Math.min(c.options.length, CHANNEL_MAX);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (ul.hidden) { find(); return; }
      if (n) c.i = (c.i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      renderChannels();
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      if (!ul.hidden && n) setChannel(c.options[c.i]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (!ul.hidden) renderChannels(false); else closeThread();
    }
  };
  // A press keeps the focus in the search, so the list is still there for the click.
  ul.onmousedown = (e) => e.preventDefault();
  ul.onclick = (e) => {
    const li = e.target.closest('li[data-i]');
    if (li) setChannel(c.options[Number(li.dataset.i)]);
  };
  find();
}

/** The composer, in the pane, as `state.compose` has it. */
function renderCompose() {
  const c = state.compose;
  const pane = $('pane');
  pane.innerHTML = `${composeHead(c)}${composeFeed(c)}${composeBox(c)}`;
  pane.__key = null;
  wireChannels();
  const box = $('reply');
  if (!box) return;
  box.value = composerFor(NEW).text;
  growReply(box);
  box.oninput = () => {
    composerFor(NEW).text = box.value;
    growReply(box);
    suggest(NEW);
  };
  box.onclick = () => suggest(NEW);
  box.onblur = () => setTimeout(closeMentions, 150);
  box.onkeydown = (e) => {
    if (mentionKey(e, NEW)) return;
    if (e.key === 'Escape') { e.preventDefault(); closeThread(); }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !TOUCH_ONLY.matches) { e.preventDefault(); postNew(); }
  };
  $('send').onclick = (e) => { e.preventDefault(); postNew(); };
  if (c.channel) wireAttach(NEW, c.channel);
}

/** Opens the composer. `push`: a new entry in the history, so Back leaves it. */
async function openCompose({ push = true } = {}) {
  const c = {
    channel: null, all: [], options: [], i: 0, posting: false, error: null,
  };
  flushPlace();
  Object.assign(state, { open: null, compose: c, awaiting: null });
  syncReading();
  toUrl(push, push ? { list: true } : null);
  renderThreads();
  hideSource();
  closeMentions();
  const pane = $('pane');
  pane.__key = null;
  pane.innerHTML = '<div class="empty">Loading channels…</div>';
  try {
    c.all = await postableChannels();
  } catch (e) {
    if (state.compose === c) pane.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    return;
  }
  if (state.compose !== c) return;
  const view = channelsInView(c.all);
  if (view.length === 1) [c.channel] = view;
  renderCompose();
  (c.channel ? $('reply') : $('chan-q'))?.focus();
}

/** A title for the thread as the inbox gives one at first (src/threads.js `titleOf`). */
function firstLine(text) {
  const line = String(text || '').split('\n').map((l) => l.replace(/^[#>\-*\s]+/, '').replace(/[*~`]/g, '')
    .replace(/(^|\s)_+|_+(?=\s|$)/g, '$1')
    .trim()).find(Boolean) || '';
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

// The thread being started, from Post until it is in the inbox: `{ channel, p, key, root, ready }`.
// `p` is its message, as a reply being sent is (`state.sending`); `key` its inbox entry and `root`
// the platform's id of the message, once the platform has it (`ready` resolves to the key then,
// or to null). Replies written meanwhile go out as soon as `root` is known, into the thread on
// the platform (POST /api/post with `channel` and `root`): nothing waits for the inbox.
let started = null;
/** Whether the pane shows the thread being started: while it is posted, and then awaited. */
const startedShown = () => Boolean(started) && !state.open
  && (started.key ? state.awaiting === started.key : Boolean(state.compose?.posting));
// The key its reply box and its replies have until the thread is in the inbox.
const STARTED = 'started';
/** The replies being sent of the thread being started, its first message first. */
const startedSending = (s) => state.sending.filter((p) => p === s.p || p.started === s);

/**
 * The thread being started, in the pane: its header as the thread's will be, its messages as
 * replies being sent look, and a reply box (`STARTED`) whose replies go out as soon as the
 * platform has the thread. Built again as it changes, keeping what is typed.
 */
function renderStarted() {
  const s = started;
  const pane = $('pane');
  const { channel, p } = s;
  const box = $('reply');
  const focused = box && document.activeElement === box;
  const caret = focused ? [box.selectionStart, box.selectionEnd] : null;
  // The customer's icon and name, as the thread's header will show them.
  const like = state.data?.threads.find((t) => t.org === channel.org && orgIcon(t)) || {};
  const source = headSource({
    ...like, org: channel.org, org_name: channel.orgName, source: channel.source, permalink: null,
  }, [], like);
  const head = `<div class="ph"><button class="close" data-close title="Back to the threads" aria-label="Back to the threads">${BACK}</button>
    <div class="l1"><div class="lead">${source}${headWhat(firstLine(p.body), channelTitle(channel.source, channel.name, channel.group))}</div></div></div>`;
  // As openThread lays a thread out: a run of one author's messages has the avatar by its last.
  const items = [`<div class="day"><span>${esc(dayLabel(p.at))}</span></div>`];
  let last = null;
  for (const x of startedSending(s)) {
    const m = { ...x, pending: true };
    if (last && continues(last.m, m)) items[last.i] = message(last.m, last.prev, last.fresh, true);
    last = {
      i: items.length, m, prev: last?.m || null, fresh: !x.shown,
    };
    items.push(message(m, last.prev, last.fresh));
    x.shown = true;
  }
  const note = s.note ? `<div class="sys">${esc(s.note)}</div>` : '';
  const feed = `<div class="scroller"><div class="feed">${items.join('')}${note}</div></div>`;
  // Slack names the files of a post, not its message: replies wait for the thread in the inbox.
  const can = s.root !== null;
  const reply = `<div class="composer"><ul class="mentions s2-float s2-up" id="mention-list" role="listbox" hidden></ul><button class="attach" type="button" aria-disabled="true" title="Attach files once the thread is posted">${PAPERCLIP}</button>
    <textarea id="reply" rows="1" role="combobox" aria-autocomplete="list" aria-label="Reply in thread" aria-controls="mention-list" aria-expanded="false"></textarea>
    <span class="sendwrap"><button class="send" id="send"${can ? '' : ' disabled title="Available once the thread is posted"'}>Send</button></span></div>`;
  const scroller = pane.querySelector('.scroller');
  const top = scroller && pane.__started === s ? scroller.scrollTop : null;
  pane.innerHTML = `${head}${feed}${reply}`;
  pane.__key = null;
  pane.__started = s;
  const now = pane.querySelector('.scroller');
  now.scrollTop = top === null || top + now.clientHeight >= now.scrollHeight - 80 ? now.scrollHeight : top;
  const box2 = $('reply');
  box2.value = state.composers.get(STARTED)?.text || '';
  growReply(box2);
  box2.oninput = () => {
    state.composers.set(STARTED, { text: box2.value, from: '', base: null });
    growReply(box2);
    suggest(STARTED);
  };
  box2.onclick = () => suggest(STARTED);
  box2.onblur = () => setTimeout(closeMentions, 150);
  box2.onkeydown = (e) => {
    if (mentionKey(e, STARTED)) return;
    if (e.key === 'Escape') { e.preventDefault(); closeThread(); }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !TOUCH_ONLY.matches) { e.preventDefault(); if (can) sendStarted(); }
  };
  $('send').onclick = (e) => { e.preventDefault(); if (can) sendStarted(); };
  if (focused) { box2.focus(); box2.setSelectionRange(...caret); }
}

/** Sends the reply box of the thread being started: shown at once, out once the thread is. */
function sendStarted() {
  const s = started;
  const box = $('reply');
  const body = box?.value.trim();
  if (!s || !body) return;
  closeMentions();
  const mentions = mentionsIn(STARTED, body);
  const picked = mention.picked.get(STARTED);
  const kinds = Object.fromEntries(mentions.map((m) => [m.name, (picked?.has(m.name) && pickedKind(picked.get(m.name))) || mentionKindOf(m.name)]).filter(([, k]) => k));
  box.value = '';
  growReply(box);
  state.composers.delete(STARTED);
  mention.picked.delete(STARTED);
  sendSeq += 1;
  const p = {
    thread: s.key || STARTED, body, mentions, kinds, files: [], uploads: [], at: new Date().toISOString(), id: `pending-${Date.now()}-${sendSeq}`, key: crypto.randomUUID(), source: s.channel.source, status: 'sending', started: s, channel: s.channel.ref, ...ownLook(STARTED, s.channel.source),
  };
  state.sending.push(p);
  renderStarted();
  animateSending();
  // In the order they were written, once the platform has the thread (`postNew` takes back
  // those it cannot send).
  s.ready.then((key) => {
    if (!key || !s.root || !state.sending.includes(p)) return;
    Object.assign(p, { thread: key, root: s.root });
    postPending(p);
  });
}

/**
 * Takes the replies of thread `s` that cannot go out back into a reply box (`into`), in the
 * order they were written, before what the box of the thread being started holds now.
 */
function takeBackReplies(s, into) {
  const replies = startedSending(s).filter((x) => x !== s.p);
  state.sending = state.sending.filter((x) => !replies.includes(x));
  const meanwhile = state.composers.get(STARTED)?.text?.trim();
  state.composers.delete(STARTED);
  mention.picked.delete(STARTED);
  const had = into === NEW ? composerFor(NEW).text.trim() : '';
  const text = [had, ...replies.map((x) => x.body), meanwhile].filter(Boolean).join('\n\n');
  if (text) state.composers.set(into, { text, from: '', base: null });
}

/**
 * Opens the thread being started once it is in the inbox, unless the pane moved on: when its
 * team's room says so (`now`), and asked a little less often each time meanwhile.
 */
function awaitStarted(key, { now = false, wait = ARRIVAL_FIRST_MS } = {}) {
  const s = started;
  if (!s || s.key !== key || state.awaiting !== key) return;
  clearTimeout(s.timer);
  s.timer = setTimeout(async () => {
    if (started !== s || state.awaiting !== key || s.asking) return;
    s.asking = true;
    const here = await get(threadUrl(key)).catch(() => null);
    s.asking = false;
    if (started !== s || state.awaiting !== key) return;
    if (!here) {
      if (Date.now() - s.since < ARRIVAL_WAIT_MS) {
        awaitStarted(key, { wait: Math.min(ARRIVAL_MAX_MS, wait + 1000) });
      } else {
        s.note = 'Posted.';
        renderStarted();
      }
      return;
    }
    // The reply box keeps what was written, and where; the thread takes the place of this one.
    const box = $('reply');
    const focused = box && document.activeElement === box;
    const caret = focused ? [box.selectionStart, box.selectionEnd] : null;
    if (state.composers.has(STARTED)) state.composers.set(key, state.composers.get(STARTED));
    if (mention.picked.has(STARTED)) mention.picked.set(key, mention.picked.get(STARTED));
    state.composers.delete(STARTED);
    mention.picked.delete(STARTED);
    closeMentions();
    started = null;
    state.cache.set(key, { data: here, at: Date.now() });
    await openThread(key);
    const reply = $('reply');
    if (focused && reply && state.open) {
      reply.focus({ preventScroll: true });
      if (reply.value === box.value) reply.setSelectionRange(...caret);
    }
  }, now ? 0 : wait);
}

/** Posts the composer's text and files, once a channel is picked. */
async function postNew() {
  const c = state.compose;
  const box = $('reply');
  if (!c || !box || c.posting) return;
  if (!c.channel) { $('chan-q')?.focus(); return; }
  const text = box.value.trim();
  const attached = state.attachments.get(NEW) || [];
  if (!text && !attached.length) return;
  // Picked before the channel changed, perhaps to a platform that takes less.
  const rule = attachRule(c.channel);
  const files = attached.map((a) => a.file);
  const problem = attachProblem(rule, files);
  if (problem) { attachRefused(rule, problem); return; }
  closeMentions();
  c.posting = true;
  c.error = null;
  const { channel } = c;
  const mentions = mentionsIn(NEW, text);
  const picked = mention.picked.get(NEW);
  const kinds = Object.fromEntries(mentions.map((m) => [m.name, (picked?.has(m.name) && pickedKind(picked.get(m.name))) || mentionKindOf(m.name)]).filter(([, k]) => k));
  // Posting the same thing again after a lost answer is a retry, under the same key. Something
  // else, or the same once the Worker could not tell and the button said so, is a new post.
  const posted = JSON.stringify([channel.ref, text, files.map((f) => [f.name, f.size])]);
  if (!c.try || c.try.posted !== posted || c.unsure) c.try = { posted, key: crypto.randomUUID() };
  // Shown at once, as the thread will look, its message as a reply being sent does.
  sendSeq += 1;
  const p = {
    thread: STARTED, body: text, mentions, kinds, files: attached.map((a) => ({ name: a.file.name, type: a.file.type, url: a.url })), at: new Date().toISOString(), id: `pending-${Date.now()}-${sendSeq}`, source: channel.source, status: 'sending', startedAt: Date.now(), doneAt: null, ...ownLook(STARTED, channel.source),
  };
  let ready;
  state.composers.delete(STARTED);
  mention.picked.delete(STARTED);
  started = {
    channel, p, key: null, root: undefined, note: null, since: Date.now(), ready: new Promise((r) => { ready = r; }),
  };
  const s = started;
  state.sending.push(p);
  renderStarted();
  $('reply')?.focus();
  animateSending();
  const res = await postWith('/api/post', {
    channel: channel.ref, text, mentions, key: c.try.key,
  }, files).catch(() => ({ ok: false, status: 0, data: {} }));
  c.posting = false;
  c.unsure = false;
  if (!res.ok) {
    state.sending = state.sending.filter((x) => x !== p);
    if (started === s) started = null;
    const { data } = res;
    if (sendOutcome(res) === 'failed') c.try = null;
    c.unsure = Boolean(data.unknown);
    // The answer was lost: posting again is a safe retry, but that it did not go out is not known.
    c.lost = sendOutcome(res) === 'unknown';
    c.error = data.error || (res.status ? `could not post (${res.status})` : 'could not reach the inbox');
    if (data.connect) state.me.connected = { ...state.me.connected, [data.connect]: false };
    const again = data.files && (data.reconnect || data.connect);
    if (again) toast(c.error, { label: 'Connect again', href: authStart(again, true) });
    // What was written in its thread meanwhile comes back after the text.
    takeBackReplies(s, NEW);
    ready(null);
    if (state.compose !== c) { toast(`Your new thread was not posted: ${c.error}`); return; }
    // Back to the composer, with the text and files, and why.
    renderCompose();
    $('reply')?.focus();
    return;
  }
  state.attachments.delete(NEW);
  state.composers.delete(NEW);
  mention.picked.delete(NEW);
  const now = Date.now();
  const key = res.data.thread || null;
  // The message as sent (emoji names as the platform knows them), under its thread.
  Object.assign(p, {
    thread: key || STARTED, body: typeof res.data.text === 'string' ? res.data.text : p.body, postedId: res.data.id || null, sentAt: now, doneAt: now, status: REDUCED_MOTION.matches ? 'delivered' : 'sent',
  });
  Object.assign(s, { key, root: key ? res.data.id : null });
  // No id to reply to: what was written for the thread waits in its reply box.
  if (!key) takeBackReplies(s, STARTED);
  for (const x of startedSending(s)) if (x !== p) x.thread = key;
  ready(key);
  const invited = invitedSaying(res.data);
  const remind = remindSaying(res.data);
  const said = [`Posted in ${channel.name}.`, invited, remind].filter(Boolean).join(' ');
  // Posted by accident: taken back, into the composer again, from under its first message as a
  // reply is (`undoLine`), or from the toast where the thread is not in view.
  const offered = offerUndo(p, {
    can: Boolean(p.postedId) && !state.as && !state.data?.me?.readonly && Boolean(state.me?.edit?.[accountFor(channel)]),
    run: () => unpost(s),
    said: 'Posted',
    title: 'Delete it, and put its text back in a new thread',
  });
  const reminds = remind ? remindActions(res.data, key, channel.ref.split(':')[0]) : [];
  const acts = (undo) => {
    const all = [...reminds, undo].filter(Boolean);
    return all.length ? all : null;
  };
  // Slack names the files of a post, not the message: it shows in the inbox when it arrives.
  if (!key) s.note = 'Posted.';
  // Somewhere else by now: that stays on screen, with Undo.
  const stay = (undo) => ({ stay: missedMention(res.data), ms: undo ? UNDO_MS : 0 });
  if (state.compose !== c) {
    const undo = offered && { label: 'Undo', run: offered };
    toast(said, acts(undo), stay(undo));
    return;
  }
  Object.assign(state, { compose: null, awaiting: key });
  syncReading();
  toUrl(false);
  renderThreads();
  // Here: its first message says it went, with Undo; the toast says who was invited or reminded.
  if ((TAKING_TURNS.matches && !key) || invited || remind) toast(said, acts(null), stay(null));
  renderStarted();
  animateSending();
  if (key) awaitStarted(key);
}

// ---------------------------------------------------------------- editing
// ✎ on one of your messages turns its bubble into an editor: Enter saves (as it was sent: as
// you, or as the opspile app), Escape cancels, @ suggests people as in the reply box. The new
// text shows at once, "(edited)", while the platform's own edit event is on its way.
const messageOf = (key, id) => (state.cache.get(key)?.data?.messages || []).find((x) => `${x.thread}|${x.id}` === id);
const repaint = (key) => { if (state.open === key) openThread(key, { live: true, cached: true }); };

function startEdit(id) {
  const key = state.open;
  const m = messageOf(key, id);
  if (!m || !canEdit(m)) return;
  closePicker();
  const pending = state.edits.get(id);
  state.editing = {
    // The text only: the files listed at its end are not part of it, and stay as they are.
    id, key, text: pending ? pending.body : ownText(m.body), as: m.editable, focus: true,
  };
  repaint(key);
}

function cancelEdit() {
  const ed = state.editing;
  if (!ed) return;
  state.editing = null;
  closeMentions();
  repaint(ed.key);
  // Back to where typing goes on.
  $('reply')?.focus({ preventScroll: true });
}

async function saveEdit() {
  const ed = state.editing;
  const m = ed && messageOf(ed.key, ed.id);
  if (!ed) return;
  const body = ed.text.trim();
  if (!body) { toast('The message is empty. Press Esc to cancel.'); return; }
  closeMentions();
  if (!m || body === ownText(m.body)) { cancelEdit(); return; }
  const at = ed.id.indexOf('|');
  const mentions = mentionsIn(ed.key, body);
  state.editing = null;
  state.edits.set(ed.id, { body, sentAt: Date.now(), saving: true });
  repaint(ed.key);
  // Throttled, it says when to save again; the editor is open again for that.
  const res = await write('/api/edit', {
    thread: ed.id.slice(0, at), id: ed.id.slice(at + 1), text: body, mentions,
  }, { what: 'Your edit was not saved' });
  if (res.failed) {
    // The message as it was, and the editor again with the text, to try again or cancel.
    state.edits.delete(ed.id);
    if (!state.editing) state.editing = { ...ed, text: body, focus: true };
  } else {
    const e = state.edits.get(ed.id);
    if (e) e.saving = false;
  }
  repaint(ed.key);
}

/** Fills and wires the editor once it is shown (again, after the message was rebuilt). */
function wireEditor(key) {
  const ed = state.editing;
  if (!ed || ed.key !== key) return;
  const box = $('pane').querySelector('.msg.editing .editbox');
  if (!box) { state.editing = null; return; }
  if (box.__wired) return;
  box.__wired = true;
  box.value = ed.text;
  const grow = () => { box.style.height = 'auto'; box.style.height = `${Math.min(320, box.scrollHeight)}px`; };
  grow();
  // Focused when it opens, or when a live update rebuilt it while it had the focus.
  const active = document.activeElement;
  if (ed.focus || !active || active === document.body || !active.isConnected) {
    ed.focus = false;
    box.focus({ preventScroll: true });
    const end = ed.caret ?? box.value.length;
    box.setSelectionRange(end, end);
    box.closest('.msg').scrollIntoView({ block: 'nearest' });
  }
  box.oninput = () => { ed.text = box.value; ed.caret = box.selectionStart; grow(); suggest(key); };
  box.onclick = () => suggest(key);
  box.onblur = () => setTimeout(closeMentions, 150);
  box.onkeydown = (e) => {
    if (mentionKey(e, key)) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelEdit(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !TOUCH_ONLY.matches) { e.preventDefault(); saveEdit(); }
  };
}

// ---------------------------------------------------------------- attachments
// Files go with a reply: the 📎 button, dropped on the thread, or pasted (screenshots). They
// wait in the tray above the reply box, per thread, until it is sent. What may go is the
// rule the Worker sends for each platform (GET /api/me `attach`, src/attach.js): Slack takes
// files once the account may upload, Teams inline images (and other files with access to the
// channel's files); the Worker checks again.
const PAPERCLIP = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 7.5l-5.3 5.3a3.2 3.2 0 0 1-4.5-4.5l5.6-5.6a2.1 2.1 0 0 1 3 3L6.7 11.3a1.1 1.1 0 0 1-1.5-1.5l4.9-4.9"/></svg>';
const MB = 1024 * 1024;
let attachSeq = 0;
const fileSize = (n) => (n >= MB ? `${(n / MB).toFixed(1).replace(/\.0$/, '')} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const NO_RULE = { count: 0, why: 'replies here cannot carry files' };
/** The rule for replying as yourself in `thread`. */
const attachRule = (thread) => (thread && state.me.attach?.[accountFor(thread)]) || NO_RULE;
const imageUnder = (rule, f) => (rule.types ? rule.types.includes(f.type) : /^image\//.test(f.type || ''));
/** Why `files` cannot go together under `rule`, or null (as src/attach.js checks them). */
function attachProblem(rule, files) {
  if (!files.length) return null;
  if (!rule.count) return `Cannot attach files here: ${rule.why}.`;
  if (files.length > rule.count) return `Up to ${rule.count} files per message.`;
  let total = 0;
  for (const f of files) {
    if (!imageUnder(rule, f) && !rule.other) return `Cannot attach ${f.name}: ${rule.why}.`;
    if (!f.size) return `${f.name} is empty.`;
    if (f.size > rule.file) return `${f.name} is ${fileSize(f.size)}: files here take up to ${fileSize(rule.file)}.`;
    total += f.size;
  }
  return total > rule.total ? `The files are ${fileSize(total)}. The limit is ${fileSize(rule.total)} per message.` : null;
}
/** What the 📎 button says it takes. */
function attachHint(rule) {
  if (!rule.count) return `Cannot attach files here: ${rule.why}`;
  const what = rule.other ? 'files' : 'images';
  return `Attach ${what}, or drop or paste them here (up to ${rule.count}, ${fileSize(rule.total)} in all)`;
}
const attachButton = (thread) => {
  const rule = attachRule(thread);
  const accept = rule.other || !rule.types ? '' : ` accept="${rule.types.join(',')}"`;
  return `<button class="attach" id="attach" type="button" aria-label="${esc(attachHint(rule))}" title="${esc(attachHint(rule))}"${rule.count ? '' : ' aria-disabled="true"'}>${PAPERCLIP}</button><input type="file" id="attach-input" multiple hidden${accept}>`;
};

/**
 * A pasted screenshot is called "image.png" by the browser: give it a name that says what
 * and when, as Slack does.
 */
function named(f) {
  if (f.name && !/^image\.(png|jpe?g|gif|webp)$/i.test(f.name)) return f;
  const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} at ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
  return Object.assign(new File([f], `Screenshot ${stamp}.${ext}`, { type: f.type, lastModified: f.lastModified }), f.draftFile ? { draftFile: f.draftFile } : {});
}

/** Explains why nothing can be attached, with a way to connect again where that helps. */
function attachRefused(rule, text) {
  toast(text, rule.reconnect ? { label: 'Connect again', href: authStart(rule.reconnect, true) } : null);
}

function showAttachError(key, text) {
  const tray = inPane(key) && $('tray');
  if (!tray) return;
  foldRow(tray, true, {
    animate: tray.__key === key,
    edge: 'top',
    apply: () => {
      tray.querySelector('.attach-error')?.remove();
      const el = document.createElement('div');
      el.className = 'attach-error';
      el.setAttribute('role', 'alert');
      el.textContent = text;
      tray.append(el);
    },
  });
}

/** Adds files to the thread's tray, if they may go with the ones already there. */
function addFiles(key, thread, list) {
  const files = [...list].filter((f) => f && typeof f.size === 'number').map(named);
  if (!files.length) return;
  const rule = attachRule(thread);
  const now = state.attachments.get(key) || [];
  const problem = attachProblem(rule, [...now.map((a) => a.file), ...files]);
  if (problem) {
    attachRefused(rule, problem);
    renderTray(key);
    if (now.length) showAttachError(key, problem);
    return;
  }
  state.attachments.set(key, [...now, ...files.map((file) => {
    attachSeq += 1;
    return { id: `a${attachSeq}`, file, url: /^image\//.test(file.type) ? URL.createObjectURL(file) : null };
  })]);
  renderTray(key);
  $('reply')?.focus();
}

function removeFile(key, id) {
  const list = state.attachments.get(key) || [];
  const gone = list.find((a) => a.id === id);
  if (gone?.url) URL.revokeObjectURL(gone.url);
  const rest = list.filter((a) => a.id !== id);
  if (rest.length) state.attachments.set(key, rest); else state.attachments.delete(key);
  renderTray(key);
}

const fileChip = (a) => `<div class="chip ${a.url ? 'img' : 'file'}" data-id="${a.id}" title="${esc(`${a.file.name}, ${fileSize(a.file.size)}`)}">
    ${a.url ? `<img src="${esc(a.url)}" alt="">` : `<span class="ico" aria-hidden="true">${esc((a.file.name.split('.').pop() || 'file').slice(0, 4).toUpperCase())}</span><span class="nm">${esc(a.file.name)}</span><span class="sz">${fileSize(a.file.size)}</span>`}
    <button type="button" class="x" data-rm="${a.id}" aria-label="Remove ${esc(a.file.name)}" title="Remove">×</button></div>`;

/**
 * The tray: the files waiting to go with the reply, each with an × to take it off. Within the
 * thread a file that comes fades in, one that goes fades out, and the others slide to their new
 * places; the tray grows and folds as a row of the reply box does (foldRow).
 */
function renderTray(key) {
  const tray = $('tray');
  if (!tray || !inPane(key)) return;
  tray.onclick = (e) => {
    const b = e.target.closest('[data-rm]');
    if (b) { removeFile(key, b.dataset.rm); $('reply')?.focus(); }
  };
  const list = state.attachments.get(key) || [];
  // A change in the tray of this thread, not a tray that comes with the thread.
  const animate = tray.__key === key;
  tray.__key = key;
  const chips = new Map([...tray.querySelectorAll(':scope > .chip:not(.gone)')].map((c) => [c.dataset.id, c]));
  const error = tray.querySelector(':scope > .attach-error');
  if (!error && [...chips.keys()].join() === list.map((a) => a.id).join()) return;
  const motion = animate && !REDUCED_MOTION.matches;
  const home = tray.getBoundingClientRect();
  const was = new Map([...chips].map(([id, c]) => [id, c.getBoundingClientRect()]));
  const ids = new Set(list.map((a) => a.id));
  const came = [];
  foldRow(tray, list.length > 0, {
    animate,
    edge: 'top',
    apply: () => {
      error?.remove();
      for (const [id, c] of chips) {
        if (ids.has(id)) continue;
        if (!motion) { c.remove(); continue; }
        // Where it was, out of the others' way, while it fades.
        const r = c.getBoundingClientRect();
        c.style.left = `${r.left - home.left}px`;
        c.style.top = `${r.top - home.top}px`;
        c.style.width = `${r.width}px`;
        c.classList.add('gone');
        c.inert = true;
        tray.append(c);
        settled(c.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.8)' }], { ...foldTiming(tray, 'out'), fill: 'forwards' }), () => c.remove());
      }
      list.forEach((a, i) => {
        let c = chips.get(a.id);
        if (!c) { c = toNode(fileChip(a)); came.push(c); }
        if (tray.children[i] !== c) tray.insertBefore(c, tray.children[i] || null);
      });
    },
    done: () => tray.querySelectorAll(':scope > .chip.gone').forEach((c) => c.remove()),
  });
  if (!motion) return;
  const timing = foldTiming(tray, 'in');
  for (const c of came) c.animate([{ opacity: 0, transform: 'scale(.8)' }, { opacity: 1, transform: 'none' }], timing);
  const now = tray.getBoundingClientRect();
  for (const [id, r] of was) {
    const c = chips.get(id);
    if (!ids.has(id)) continue;
    const n = c.getBoundingClientRect();
    const dx = (r.left - home.left) - (n.left - now.left);
    const dy = (r.top - home.top) - (n.top - now.top);
    if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) c.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0 0' }], timing);
  }
}

/** The files of a reply being sent, as the message will show them once it arrives. */
function pendingFiles(files) {
  const images = files.filter((f) => f.url).map((f) => `<img class="att" src="${esc(f.url)}" alt="${esc(f.name)}">`);
  const others = files.filter((f) => !f.url).map((f) => Markdown.fileCard({ name: esc(f.name), note: 'Sending…', preview: false }));
  return `${images.length > 1 ? `<div class="gallery">${images.join('')}</div>` : images.join('')}${others.length ? `<div class="files">${others.join('')}</div>` : ''}`;
}

/**
 * A message's body without the list of files ingestion puts at its end ("Attachments:", then
 * only images and links to files, src/normalize.js). Text of its own that starts a line with
 * "Attachments:" stays.
 */
const FILE_LINE = /^(!\[[^\]]*\]\([^)]*\)|- \[[^\]]*\]\([^)]*\)|- .*\(shared from another workspace; opspile cannot see it\))$/;
function withoutAttachments(body) {
  const text = String(body || '');
  const at = text.search(/(^|\n)[ \t]*Attachments:[ \t]*(\n|$)(?![\s\S]*\nAttachments:)/);
  if (at < 0) return text;
  const list = text.slice(at).replace(/^\n?[ \t]*Attachments:[ \t]*/, '').split('\n').map((l) => l.trim()).filter(Boolean);
  return list.length && list.every((l) => FILE_LINE.test(l)) ? text.slice(0, at) : text;
}
/** What the author of a message wrote: no files, nor the messages it quotes (they stay as they are). */
const ownText = (body) => Markdown.withoutQuotes(withoutAttachments(body)).trim();

/** The 📎 button, paste in the reply box. Dropping is wired once, on the pane (wireDrop). */
function wireAttach(key, thread) {
  const btn = $('attach');
  const input = $('attach-input');
  const box = $('reply');
  if (!btn || !input || !box) return;
  renderTray(key);
  btn.onclick = () => {
    const rule = attachRule(thread);
    if (!rule.count) { attachRefused(rule, `Cannot attach files here: ${rule.why}.`); return; }
    input.click();
  };
  input.onchange = () => { addFiles(key, thread, input.files); input.value = ''; };
  box.onpaste = (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) return;
    // Text that comes with files is their name (a file copied in the Finder), or the text
    // itself (a picture of it from a word processor): only the first is taken for the files.
    const text = e.clipboardData.getData('text/plain').trim();
    if (text && !files.some((f) => f.name === text || text.endsWith(f.name))) return;
    e.preventDefault();
    addFiles(key, thread, files);
  };
}

/**
 * Files dragged over the open thread: the pane shows where they go (or why they cannot), and
 * dropping them anywhere on it adds them to the reply.
 */
function wireDrop() {
  const pane = $('pane');
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  // The open thread, and what its reply may carry; without a reply box, why there is none.
  const target = () => {
    const key = state.compose ? NEW : state.open;
    const thread = state.compose ? state.compose.channel : key && state.cache.get(key)?.data?.thread;
    if (state.compose && !thread) return { key, thread, rule: { count: 0, why: 'pick a channel first' } };
    if (!thread) return null;
    let rule = attachRule(thread);
    if (!$('reply')) {
      let why = `connect your ${accountOf(thread.source)} account to ${state.compose ? 'post' : 'reply'} here first`;
      if (state.data?.me?.readonly) why = 'this inbox is read-only while you view it as someone else';
      else if (thread.source === 'discord') why = 'replies to Discord are written in Discord, where the inbox cannot post as you';
      rule = { count: 0, why };
    }
    return { key, thread, rule };
  };
  const hide = () => { depth = 0; pane.querySelector(':scope > .dropzone')?.remove(); pane.classList.remove('dropping'); };
  const show = ({ rule }) => {
    let zone = pane.querySelector(':scope > .dropzone');
    if (!zone) {
      zone = document.createElement('div');
      zone.className = 'dropzone';
      pane.append(zone);
    }
    zone.classList.toggle('refused', !rule.count);
    zone.innerHTML = `<div>${PAPERCLIP}<b>${rule.count ? `Drop to attach ${rule.other ? 'files' : 'images'}` : 'Cannot attach files here'}</b><span>${esc(rule.count ? `Up to ${rule.count} files, ${fileSize(rule.total)} in total.` : `${rule.why[0].toUpperCase()}${rule.why.slice(1)}.`)}</span></div>`;
    pane.classList.add('dropping');
  };
  pane.addEventListener('dragenter', (e) => {
    const t = hasFiles(e) && target();
    if (!t) return;
    e.preventDefault();
    depth += 1;
    if (depth === 1) show(t);
  });
  pane.addEventListener('dragover', (e) => {
    const t = hasFiles(e) && target();
    if (!t) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = t.rule.count ? 'copy' : 'none';
  });
  pane.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (!depth) hide();
  });
  pane.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    const t = target();
    hide();
    if (!t) return;
    e.preventDefault();
    if (!t.rule.count) { attachRefused(t.rule, `Cannot attach files here: ${t.rule.why}.`); return; }
    addFiles(t.key, t.thread, e.dataTransfer.files);
  });
  // Files dropped next to the pane would open in the tab, and the reply would be lost.
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => { if (hasFiles(e)) { e.preventDefault(); hide(); } });
}

/**
 * POSTs `payload` as the signed-in person, as JSON, or with `files` as multipart (the JSON as
 * `payload`, each file as `files`). `{ ok, status, data }`.
 */
async function postWith(path, payload, files = []) {
  if (!files.length) return request('POST', path, payload);
  const form = new FormData();
  form.append('payload', JSON.stringify(payload));
  for (const f of files) form.append('files', f, f.name);
  const headers = state.as ? { 'x-opspile-as': String(state.as) } : {};
  try {
    const res = await fetch(path, { method: 'POST', credentials: 'same-origin', headers, body: form });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
  } catch (e) {
    return { ok: false, status: 0, data: { error: `could not send: ${e.message}` } };
  }
}

// ---------------------------------------------------------------- mentions
// Typing @ suggests people opspile knows on the thread's platform (D1 accounts): customers in
// the thread first, then the Adobe people who know what it is about (`expert`), then the rest of
// the thread and the channel's members, and on Teams the bots of the thread's Teams team.
// What follows the @ matches the start of any word of the name, login or mail, in any case
// (src/mention-match.js).
// Picking one writes @Name and remembers the account, and the reply sends its id along, so
// the server turns @Name into a real Slack or Teams mention.
const mention = {
  kind: 'person', list: [], i: 0, from: -1, seq: 0, timer: null, waiting: null, pooled: null, picked: new Map(), names: new Set(),
};
// The box suggestions are for: the reply box, or the message being edited, whichever has the
// focus; the list of suggestions next to it.
/** What /api/mentionable is asked about: the thread, or the channel a new one goes to (none yet). */
function mentionScope(key) {
  if (key !== NEW && key !== STARTED) return `thread=${encodeURIComponent(key)}`;
  const c = key === STARTED ? started?.channel : state.compose?.channel;
  return c ? `channel=${encodeURIComponent(c.ref)}` : null;
}
const mentionBox = () => (document.activeElement?.classList?.contains('editbox') ? document.activeElement : $('reply'));
const mentionList = () => mentionBox()?.parentElement?.querySelector(':scope > ul.mentions') || null;
const MENTION_AT = /(?:^|[\s(])@([\p{L}\p{N}._'-]*(?: [\p{L}\p{N}._'-]*){0,2})$/u;

function mentionQuery(box, key) {
  if (box.selectionStart !== box.selectionEnd) return null;
  const m = MENTION_AT.exec(box.value.slice(0, box.selectionStart));
  if (!m || m[1].length > 40 || m[1].startsWith(' ')) return null;
  // Right after a picked mention: that one is done.
  if ([...(mention.picked.get(key)?.keys() || [])].some((name) => m[1].startsWith(`${name} `) || m[1] === name)) return null;
  return { q: m[1], from: box.selectionStart - m[1].length - 1 };
}

// Everything a thread's suggestions are picked from (`pool` of /api/mentionable, asked for
// with the first suggestions of a thread), by `mentionScope`: with it, what is typed after the
// @ is ranked here as the Worker ranks it (`Markdown.suggestMentions`, src/mention-match.js),
// at once, instead of asking the Worker for every letter. A pool older than POOL_FRESH_MS is
// still used, and asked for again in the background; so is one of a channel that just had a
// message (`stalePools`: it may be the admin bot's that someone was added, or the platform's
// notice of it), and the suggestions follow the new pool once it is here. A name the pool has
// nobody for asks the Worker, at once, when the pool is older than POOL_MISS_MS: someone may
// have just been added, whom the Worker looks up then (src/post.js `mentionable`).
// Kept by who is asking too (`state.as`): the experts leave the viewer out.
const mentionPools = new Map(); // viewer and scope -> { pool, at, asking }
const POOL_FRESH_MS = 2 * 60 * 1000;
const POOL_MISS_MS = 5 * 1000;
const POOLS_MAX = 20;
const poolKey = (where) => `${state.as || ''}|${where}`;
const keptPool = (where) => mentionPools.get(poolKey(where))?.pool;

/** The channel of a thread key (`source:tenant:[team:]channel:root`), as a channel's ref. */
function keyChannel(key) {
  const parts = String(key).split(':');
  return [parts[0], parts[1], ...parts.slice(parts[0] === 'teams' ? 3 : 2, -1)].join(':');
}
/** The channel a `mentionScope` is in, as a channel's ref. */
function scopeChannel(where) {
  const [kind, value] = where.split('=');
  const v = decodeURIComponent(value || '');
  return kind === 'thread' ? keyChannel(v) : v;
}

/** A message in `thread`: the kept pools of its channel are asked for again when next used. */
function stalePools(thread) {
  const channel = keyChannel(thread);
  for (const [k, p] of mentionPools) {
    if (p.pool && scopeChannel(k.slice(k.indexOf('|') + 1)) === channel) mentionPools.set(k, { ...p, at: 0 });
  }
}

/** Keeps the pool of `where` from an answer of /api/mentionable that has one. */
function keepPool(where, pool) {
  mentionPools.delete(poolKey(where));
  mentionPools.set(poolKey(where), { pool, at: Date.now(), asking: false });
  while (mentionPools.size > POOLS_MAX) mentionPools.delete(mentionPools.keys().next().value);
}

/**
 * Whether the next question about `where` should ask for its pool too (and that it does): when
 * it is older than `fresh`.
 */
function askPool(where, fresh = POOL_FRESH_MS) {
  const p = mentionPools.get(poolKey(where)) || {};
  if (p.asking || (p.pool && Date.now() - p.at < fresh)) return false;
  mentionPools.set(poolKey(where), { ...p, asking: true });
  return true;
}

async function askMentionable(where, q, pool) {
  try {
    const data = await get(`/api/mentionable?${where}&q=${encodeURIComponent(q)}${pool ? '&pool=1' : ''}`);
    if (data.pool) keepPool(where, data.pool);
    return data.people || [];
  } finally {
    const p = mentionPools.get(poolKey(where));
    if (pool && p?.asking) mentionPools.set(poolKey(where), { ...p, asking: false });
  }
}

function showPeople(key, hit, people) {
  // A space after a name that matches nobody ends the mention.
  if (!people.length && /\s/.test(hit.q)) { closeMentions(); return; }
  Object.assign(mention, { kind: 'person', list: people, i: 0, from: hit.from });
  renderMentions(key);
}

function suggest(key) {
  const box = mentionBox();
  clearTimeout(mention.timer);
  mention.waiting = null;
  mention.pooled = null;
  const em = box && emojiQuery(box);
  if (em) { suggestEmoji(key, em); return; }
  const hit = box && mentionQuery(box, key);
  const where = mentionScope(key);
  if (!hit || !where) { closeMentions(); return; }
  const seq = ++mention.seq;
  const kept = keptPool(where);
  if (kept) {
    const people = Markdown.suggestMentions(kept, hit.q);
    showPeople(key, hit, people);
    // Stale, or nobody for the name: asked again (for a name, the Worker looks for whom it may
    // not know yet), and what is typed by the time it is here is suggested from it.
    const missed = Boolean(!people.length && hit.q.trim());
    if (askPool(where, missed ? POOL_MISS_MS : POOL_FRESH_MS)) {
      askMentionable(where, missed ? hit.q : '', true).then(() => {
        if (mention.pooled === where && inPane(key) && mentionScope(key) === where) suggest(key);
      }, () => {});
    }
    if (mentionPools.get(poolKey(where))?.asking) mention.pooled = where;
    return;
  }
  mention.waiting = where;
  mention.timer = setTimeout(async () => {
    const pool = askPool(where);
    let people = [];
    try {
      people = await askMentionable(where, hit.q, pool);
    } catch { /* no suggestions */ }
    if (!inPane(key)) return;
    if (seq === mention.seq) {
      mention.waiting = null;
      showPeople(key, hit, people);
    } else if (pool && mention.waiting === where && keptPool(where)) {
      // More was typed while the pool came: what is waiting for the Worker is ranked here.
      suggest(key);
    }
  }, hit.q ? 120 : 0);
}

// Typing : and two more characters of a name suggests emoji, by Slack's names (which replies
// to every platform take, src/shortcodes.js): first those whose name (or another platform's
// name for them) has what was typed (src/emojinames.js `matchEmoji`), at once, in a Slack
// thread the workspace's own emoji too; then, until
// the list is full, those Clef thinks were meant (GET /api/emoji: its candidates by Clef's
// probability, no threshold), so `:celebr` finds 🥳 too. Picking one writes `:name: `; the
// reply goes out as the platform knows it.
const EMOJI_AT = /(?:^|[\s(]):([a-z0-9_+-]{2,40})$/i;
const EMOJI_MAX = 8;
// Clef's rankings by what was typed, as promises, so typing back and forth asks once.
const clefEmoji = new Map();

function emojiQuery(box) {
  if (box.selectionStart !== box.selectionEnd) return null;
  const m = EMOJI_AT.exec(box.value.slice(0, box.selectionStart));
  return m ? { q: m[1].toLowerCase(), from: box.selectionStart - m[1].length - 1 } : null;
}

function clefRanking(q) {
  if (!clefEmoji.has(q)) {
    if (clefEmoji.size >= 200) clefEmoji.delete(clefEmoji.keys().next().value);
    clefEmoji.set(q, get(`/api/emoji?q=${encodeURIComponent(q)}`).then((d) => d.emoji || [], () => {
      clefEmoji.delete(q);
      return [];
    }));
  }
  return clefEmoji.get(q);
}

function suggestEmoji(key, hit) {
  const slack = /^slack:/.test(key === NEW ? state.compose?.channel?.ref : (key === STARTED ? started?.channel?.ref : key));
  const found = Markdown.matchEmoji(slack ? ownEmoji.names : SLACK_EMOJI.names, slack ? ownEmoji.alike : SLACK_EMOJI.aliases || {}, hit.q, EMOJI_MAX)
    .map((name) => ({ emoji: name }));
  if (!found.length) closeMentions();
  const seq = ++mention.seq;
  Object.assign(mention, { kind: 'emoji', list: found, i: 0, from: hit.from });
  if (found.length) renderMentions(key);
  if (found.length >= EMOJI_MAX || !/[a-z]/.test(hit.q)) return;
  mention.timer = setTimeout(async () => {
    const ranked = await clefRanking(hit.q);
    if (seq !== mention.seq || !inPane(key)) return;
    // One line per emoji: Clef's that are not in the list yet, until it is full.
    const have = new Set(mention.list.map((e) => emojiByName(e.emoji)));
    const more = [];
    for (const name of ranked) {
      const c = emojiByName(name);
      if (more.length >= EMOJI_MAX - mention.list.length) break;
      if (c && !have.has(c)) { have.add(c); more.push({ emoji: name, clef: true }); }
    }
    if (!more.length) return;
    mention.list = [...mention.list, ...more];
    renderMentions(key);
  }, clefEmoji.has(hit.q) ? 0 : 200);
}

function renderMentions(key) {
  const ul = mentionList();
  const box = mentionBox();
  if (!ul || !box) return;
  if (!mention.list.length) { closeMentions(); return; }
  ul.setAttribute('aria-label', mention.kind === 'emoji' ? 'Emoji' : 'People to mention');
  ul.innerHTML = mention.list.map((p, i) => `<li role="option" id="mention-${i}" class="${i === mention.i ? 'on' : ''}" aria-selected="${i === mention.i}" data-i="${i}">
    ${p.emoji ? emojiOption(p) : `${avatar(p.name, p.avatar)}<span>${esc(p.name)}</span>${p.kind === 'bot' ? '<span class="hint">bot</span>' : p.here ? '<span class="hint">in thread</span>' : p.member ? '<span class="hint">in channel</span>' : p.outside ? '<span class="hint" title="Not a member of this Teams team: the mention would not reach them, so it goes as their email address">not in team</span>' : p.expert ? '<span class="hint" title="Has written about this topic">Adobe, related</span>' : p.staff ? '<span class="hint">Adobe</span>' : ''}`}</li>`).join('');
  ul.hidden = false;
  box.setAttribute('aria-expanded', 'true');
  box.setAttribute('aria-activedescendant', `mention-${mention.i}`);
  ul.onmousedown = (e) => e.preventDefault();
  ul.onclick = (e) => { const li = e.target.closest('li'); if (li) pickMention(key, Number(li.dataset.i)); };
}

/** An emoji suggestion: the emoji, its name, and whether Clef suggested it. */
const emojiOption = (p) => `<span class="glyph" aria-hidden="true">${emojiChip(p.emoji)}</span><span>:${esc(p.emoji)}:</span>${p.clef ? '<span class="hint">suggested</span>' : ''}`;

function closeMentions() {
  mention.list = [];
  mention.waiting = null;
  mention.pooled = null;
  mention.seq += 1;
  clearTimeout(mention.timer);
  for (const ul of document.querySelectorAll('#pane ul.mentions')) {
    ul.hidden = true;
    afterFade(ul, () => { ul.innerHTML = ''; });
  }
  for (const box of document.querySelectorAll('#reply, #pane .editbox')) {
    box.setAttribute('aria-expanded', 'false');
    box.removeAttribute('aria-activedescendant');
  }
}

/** Keys while suggestions show: arrows move, Enter or Tab picks, Escape closes. */
function mentionKey(e, key) {
  if (!mention.list.length || e.isComposing) return false;
  const n = mention.list.length;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    mention.i = (mention.i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
    renderMentions(key);
  } else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
    pickMention(key, mention.i);
  } else if (e.key === 'Escape') {
    closeMentions();
  } else {
    return false;
  }
  e.preventDefault();
  return true;
}

function pickMention(key, i) {
  const box = mentionBox();
  const p = mention.list[i];
  if (!box || !p) return;
  const insert = p.emoji ? `:${p.emoji}: ` : `@${p.name} `;
  box.value = box.value.slice(0, mention.from) + insert + box.value.slice(box.selectionStart);
  const at = mention.from + insert.length;
  box.focus();
  box.setSelectionRange(at, at);
  if (!p.emoji) {
    if (!mention.picked.has(key)) mention.picked.set(key, new Map());
    mention.picked.get(key).set(p.name, p);
    mention.names.add(p.name);
  }
  closeMentions();
  if (box.classList.contains('editbox') && state.editing) {
    Object.assign(state.editing, { text: box.value, caret: at });
  } else if (box.id === 'reply' && state.composers.get(key)) {
    // Set without an input event: the thread's box is told, and kept, here.
    state.composers.get(key).text = box.value;
    keepComposer(key);
  }
  box.style.height = 'auto';
  box.style.height = `${Math.min(box.classList.contains('editbox') ? 320 : 180, box.scrollHeight)}px`;
}

/** Who a picked account is, for its mention's class: a bot, or Adobe (the picker knows staff). */
const pickedKind = (p) => (p.kind === 'bot' ? 'bot' : (p.staff ? 'adobe' : null));

/** Whether `body` has an @Name of `name`. */
const namedIn = (body, name) => new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'u').test(body);

/** Accounts picked for this reply whose @Name is still in the text. */
function mentionsIn(key, body) {
  return [...(mention.picked.get(key)?.values() || [])]
    .filter((p) => namedIn(body, p.name))
    .map((p) => ({ id: p.id, name: p.name }));
}

/**
 * Why Slack would not add someone to the channel (an `uninvited` entry's `error`, src/invite.js),
 * as a sentence ending in what that means for the mention.
 */
const NOT_ADDED = {
  org_user_not_in_team: (who, are) => `${who} ${are} not in this channel's Slack workspace, so the bot could not add them to the channel: they will not see the mention.`,
  user_is_restricted: (who, are) => `${who} ${are} a Slack guest the bot cannot add to the channel: they may not see the mention.`,
  cant_invite: (who, are) => `${who} ${are} not in the channel, and Slack would not let the bot add them: they may not see the mention.`,
};

/**
 * What a post's answer says about who was not in the Slack channel (src/invite.js): you, when
 * the bot added you so the post could go, the colleagues it mentioned whom the bot added to it
 * (and to the workspace), and whom Slack would not let it add, or ''.
 */
function invitedSaying(data) {
  const names = (list) => list.map((p) => p.name || 'someone').join(', ');
  const joined = (data?.invited || []).filter((p) => p.workspace);
  const added = (data?.invited || []).filter((p) => !p.workspace);
  const why = (p) => (NOT_ADDED[p.error] ? p.error : 'cant_invite');
  const refused = [...new Set((data?.uninvited || []).map(why))].map((w) => {
    const list = data.uninvited.filter((p) => why(p) === w);
    return NOT_ADDED[w](names(list), list.length > 1 ? 'are' : 'is');
  });
  return [
    data?.joinedWorkspace ? 'The bot added you to the Slack workspace and channel, and sent your message.' : '',
    data?.joined && !data.joinedWorkspace ? 'The bot added you to the Slack channel and sent your message.' : '',
    added.length ? `Added ${names(added)} to the channel, so they see the mention.` : '',
    joined.length ? `Added ${names(joined)} to the Slack workspace and channel.` : '',
    ...refused,
    outsideSaying(data?.outside),
  ].filter(Boolean).join(' ');
}

/**
 * What a Teams post's answer says about the people it mentioned who are not in the Teams team
 * (`outside`, src/post.js `mentionedOutside`): those whose mention went as their mail address
 * (`asEmail`, src/post.js `mailOutside`) and those it does not reach, with what to ask
 * admin-bot, or ''.
 */
function outsideSaying(outside) {
  if (!outside?.length) return '';
  const names = (list) => list.map((p) => p.name || 'someone').join(', ');
  const are = (list) => (list.length > 1 ? 'are' : 'is');
  const mailed = outside.filter((p) => p.asEmail);
  const missed = outside.filter((p) => !p.asEmail);
  const mails = outside.map((p) => p.email).filter(Boolean);
  const ask = mails.length === outside.length
    ? `@admin-bot add ${mails.join(' ')}`
    : '@admin-bot add with their email address';
  return [
    mailed.length ? `${names(mailed)} ${are(mailed)} not in this Teams team, so the message has ${mailed.length > 1 ? 'their email addresses' : 'their email address'} instead of a mention.` : '',
    missed.length ? `${names(missed)} ${are(missed)} not in this Teams team, so the mention does not reach them.` : '',
    `To add them, ask ${ask}.`,
  ].filter(Boolean).join(' ');
}

/** Whether a post's answer says someone mentioned will not see it: worth more than a moment. */
const missedMention = (data) => Boolean(data?.uninvited?.length || data?.outside?.length
  || data?.reminders?.length);

/** "A", "A and B", "A, B and C". */
const andList = (items) => (items.length < 3 ? items.join(' and ')
  : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

/**
 * What a post's answer says of whom it mentions who may never see it (src/reminders.js): who and
 * why, and to send them a personal reminder. Null when there is nobody.
 */
function remindSaying(data) {
  const list = data?.reminders || [];
  if (!list.length) return null;
  const them = list.length > 1 ? 'them' : list[0].name;
  return `${andList(list.map((r) => `${r.name} ${r.said}`))}. Send ${them} a personal reminder with a link to your message.`;
}

/**
 * The links of the message a post's answer (`data`, its `id` and `permalink`) made in `thread`
 * (an inbox key, whose first part is the platform; null while the inbox has no key for it), to
 * copy for a personal reminder: on its platform, where it has one, and in the inbox.
 */
function remindActions(data, thread, source = thread?.split(':')[0]) {
  const where = PLATFORM[source];
  return [
    ...(data.permalink && where ? [{ label: `Copy ${where} URL`, copy: data.permalink }] : []),
    ...(thread ? [{ label: 'Copy Opspile URL', copy: messageHref({ thread, id: data.id }) }] : []),
  ];
}

/**
 * A short note at the bottom; `action` (or a list of them) adds a link (`href`), a button
 * (`run`) or a button that copies `copy` to the clipboard and says so, the note staying. With
 * `stay`, it stays until it is dismissed (or the next note), for what someone has to read and act
 * on; `dismiss` (`{ label, run }`) names its Dismiss button and what that does too. `ms`: how
 * long it stays otherwise (an Undo's, `UNDO_MS`). `title` heads the text, `tone` (`info`) is S2's
 * Toast variant with its icon, and `until` (a time) counts down to when to try again, its buttons
 * that run something waiting for it.
 */
function toast(text, action, {
  stay = false, dismiss = null, ms = 0, title = '', tone = '', until = 0,
} = {}) {
  document.querySelectorAll('.toast:not(.leaving)').forEach(toastOut);
  const el = document.createElement('div');
  el.className = tone ? `toast ${tone}` : 'toast';
  el.setAttribute('role', stay ? 'alert' : 'status');
  if (TOAST_ICON[tone]) el.insertAdjacentHTML('afterbegin', TOAST_ICON[tone]);
  // Its own box, so that on a narrow screen the buttons wrap under it, not it around them.
  const said = document.createElement('span');
  said.className = 'text';
  if (title) {
    const head = document.createElement('strong');
    head.className = 'title';
    head.textContent = title;
    const body = document.createElement('span');
    body.className = 'body';
    body.textContent = text;
    said.append(head, ' ', body);
  } else said.textContent = text;
  el.append(said);
  const runs = [];
  for (const act of [action].flat().filter(Boolean)) {
    const a = document.createElement(act.href ? 'a' : 'button');
    a.textContent = act.label;
    if (act.href) a.href = act.href;
    else if (act.copy) a.onclick = () => copyFromToast(a, act);
    else {
      a.onclick = () => { toastOut(el); act.run(); };
      runs.push(a);
    }
    el.append(a);
  }
  if (until) countDown(el, said, runs, until);
  if (stay) {
    const close = document.createElement('button');
    close.textContent = dismiss?.label || 'Dismiss';
    close.onclick = () => { toastOut(el); dismiss?.run?.(); };
    el.append(close);
  } else setTimeout(() => toastOut(el), ms || (action ? 8000 : 5000));
  document.body.append(el);
}

/** The icon of a toast's `tone`: S2's informative Toast has one; here a clock, as it is a wait. */
const TOAST_ICON = { info: ICON('<circle cx="8" cy="8" r="6.2"/><path d="M8 4.6V8l2.3 1.5"/>') };

/** `s` seconds, as a person reads a wait: "12 s", "2 min". */
const waitSaying = (s) => (s < 90 ? `${s} s` : `${Math.ceil(s / 60)} min`);

/**
 * Counts down to `until` in toast `el` (its text `said`): when you can try again, and then that
 * you can, its buttons `runs` disabled until then. It is not read out every second, only the
 * toast as it came; it stops once the toast is gone.
 */
function countDown(el, said, runs, until) {
  const when = document.createElement('span');
  when.className = 'when';
  when.setAttribute('aria-live', 'off');
  said.append(' ', when);
  let timer = 0;
  const tick = () => {
    const s = Math.ceil((until - Date.now()) / 1000);
    when.textContent = s > 0 ? `You can try again in ${waitSaying(s)}.` : 'You can try again now.';
    for (const b of runs) b.disabled = s > 0;
    if (timer && (s <= 0 || !el.isConnected)) clearInterval(timer);
  };
  tick();
  timer = setInterval(tick, 1000);
}

/**
 * Microsoft's "not now" for a change (`throttled`: `{ platform, status, retryAfter }`,
 * src/graphretry.js), as a note that stays: what was not done (`what`), that Microsoft Teams
 * limits how fast the inbox may change things (its 429) or did not answer (its 503), after the
 * inbox asked again, and when to try again, counted down; `again` is its Try again.
 */
function throttledToast(throttled, what, again) {
  const slow = throttled.status !== 503;
  const why = slow
    ? 'Teams takes only a few changes a second from one person or in one channel, and still said no when the inbox asked again.'
    : 'Teams did not answer, also when the inbox asked again.';
  toast(what ? `${what}. ${why}` : why, again ? { label: 'Try again', run: again } : null, {
    stay: true,
    tone: 'info',
    title: slow ? 'Microsoft Teams is rate limiting the inbox' : 'Microsoft Teams is unavailable for a moment',
    until: Date.now() + Math.max(1, Number(throttled.retryAfter) || 1) * 1000,
  });
}

/**
 * Copies a toast's link (`act.copy`), and says so on its button for a moment; so too when the
 * browser refuses, so the note and its other links stay.
 */
async function copyFromToast(button, act) {
  let said = 'Copied ✓';
  try {
    await navigator.clipboard.writeText(act.copy);
  } catch {
    said = 'Could not copy';
    button.title = 'The browser did not let the page write to the clipboard.';
  }
  button.textContent = said;
  setTimeout(() => { button.textContent = act.label; }, 1500);
}

/**
 * Lets a toast fade out (`.leaving`, faster than it came), then removes it. It is inert while it
 * goes, so its action cannot run twice; with less motion it has no transition and goes at once,
 * and in a page in the background, which draws no frames, a little after it should have.
 */
function toastOut(el) {
  if (el.classList.contains('leaving')) return;
  el.classList.add('leaving');
  el.inert = true;
  const going = el.getAnimations?.() || []; // after the style that starts them
  if (!going.length) { el.remove(); return; }
  const end = Math.max(...going.map((a) => a.effect.getComputedTiming().endTime));
  let done = false;
  const gone = () => { if (!done) { done = true; el.remove(); } };
  Promise.allSettled(going.map((a) => a.finished)).then(gone);
  setTimeout(gone, end + 100);
}

/**
 * Tells a customer portal's thread that you are writing a reply there (POST /api/typing), every
 * few seconds while you type: its customers see who writes. The other platforms take no such
 * word from an app, and someone you only look as writes nothing.
 */
const TYPING_MS = 4000;
let typingAt = 0;
function tellTyping(key, text) {
  if (!String(key).startsWith('portal:') || state.as || !text.trim() || Date.now() - typingAt < TYPING_MS) return;
  typingAt = Date.now();
  // eslint-disable-next-line no-use-before-define
  request('POST', '/api/typing', { thread: key }).catch(() => {});
}

// ---------------------------------------------------------------- reactions, resolving
/** Writes as the signed-in person; read-only views send who they view as, so it is refused. */
async function request(method, path, body) {
  const headers = { 'content-type': 'application/json', ...(state.as ? { 'x-opspile-as': String(state.as) } : {}) };
  const res = await fetch(path, { method, credentials: 'same-origin', headers, body: JSON.stringify(body) });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
}
/**
 * The refusal `res` (as `request`'s) of a write, shown as a toast, with Connect where it needs an
 * account: `{ error, failed }`. Microsoft's "not now" says what was not done (`what`), when to try
 * again, and offers to (`again`): `throttledToast`.
 */
function refusal(res, { what = '', again = null } = {}) {
  const { data } = res;
  if (data.throttled) {
    throttledToast(data.throttled, what, again);
    return { error: data.error, failed: true, throttled: data.throttled };
  }
  const p = data.connect || data.reconnect;
  if (data.connect) state.me.connected = { ...state.me.connected, [data.connect]: false };
  toast(data.error || `failed (${res.status})`, p ? { label: data.reconnect ? 'Connect again' : 'Connect', href: authStart(p) } : null);
  if (data.connect && state.open) openThread(state.open, { live: true });
  return { error: data.error || `failed (${res.status})`, failed: true };
}
/**
 * POSTs as the signed-in person. The response body, or `{ error }` (shown as a toast too; `how`
 * as `refusal`'s).
 */
async function write(path, body, how) {
  const res = await request('POST', path, body);
  return res.ok ? res.data : refusal(res, how);
}

/**
 * `reactions` (a message's, as the thread has them) with the viewer's `name` added, or taken
 * off (`remove`); `who` is the viewer's name among those who reacted.
 */
function withReaction(reactions, name, remove, who) {
  const glyph = emoji(name);
  const list = (reactions || []).map((r) => ({ ...r, names: [...(r.names || [])], who: [...(r.who || [])] }));
  const same = list.filter((r) => emoji(r.emoji) === glyph);
  const r = same.find((x) => x.mine) || same[0];
  if (remove) {
    if (!r?.mine) return list;
    Object.assign(r, {
      count: r.count - 1, mine: false, names: r.names.filter((n) => n !== who), who: r.who.filter((w) => !w.me),
    });
    return r.count > 0 ? list : list.filter((x) => x !== r);
  }
  if (r?.mine) return list;
  // Only Adobe's people react from here.
  const you = who ? [{ name: who, staff: true, me: true }] : [];
  if (r) Object.assign(r, { count: r.count + 1, mine: true, names: [...r.names, who].filter(Boolean), who: [...r.who, ...you] });
  else list.push({ emoji: name, count: 1, names: who ? [who] : [], who: you, mine: true });
  return list;
}

async function react(id, emojiName, remove) {
  const at = id.indexOf('|');
  const key = state.open;
  const k = `${id}\n${emoji(emojiName)}`;
  const made = {
    id, name: emojiName, remove: Boolean(remove), at: Date.now(), done: false,
  };
  state.reacting.set(k, made);
  showSending(key);
  const res = await write('/api/react', { thread: id.slice(0, at), id: id.slice(at + 1), emoji: emojiName, remove }, {
    what: `Your ${emoji(emojiName)} was not ${remove ? 'taken off' : 'added'}`,
    again: () => react(id, emojiName, remove),
  });
  const mine = state.reacting.get(k) === made;
  if (mine && res.failed) state.reacting.delete(k);
  else if (mine) made.done = true;
  if (res.failed) showSending(key);
  else reloadSoon(key);
  return res;
}

async function resolveThread(key, undo) {
  const btn = state.open === key && $('resolve');
  if (btn) { btn.disabled = true; btn.textContent = undo ? 'Reopening…' : 'Resolving…'; }
  const res = await write('/api/resolve', { thread: key, undo }, {
    what: undo ? 'Your ✅ was not taken off' : 'The thread was not resolved',
    again: () => resolveThread(key, undo),
  });
  if (res.failed) { if (btn) openThread(key, { live: true }); return res; }
  const again = { label: 'Undo', run: () => resolveThread(key, !undo) };
  if (undo && res.agent) toast('Open again: the agent\'s resolution is off.', { ...again, label: 'Resolve as you' });
  else toast(undo ? 'Your ✅ is off again.' : 'Resolved: ✅ on the first message, as you.', again);
  reloadSoon(key);
  return res;
}

function toggleResolve() {
  const key = state.open;
  if (!key || state.data?.me?.readonly || !$('resolve') || $('resolve').disabled) return;
  resolveThread(key, Boolean(undoable(state.cache.get(key)?.data?.resolution)));
}

/** The emoji picker open, not one fading out. */
const openedPicker = (within = document) => within.querySelector('.picker:not([hidden])');

function closePicker() {
  const p = openedPicker();
  if (!p) return;
  p.closest('.col')?.querySelector('[data-picker]')?.setAttribute('aria-expanded', 'false');
  p.hidden = true;
  afterFade(p, () => p.remove());
}

function openPicker(button) {
  const col = button.closest('.col');
  const open = openedPicker(col);
  closePicker();
  if (open) return;
  const picker = toNode(`<div class="picker s2-float s2-up" role="menu">${PICKER.map((n) => `<button role="menuitem" data-pick="${n}" title=":${n}:">${emoji(n)}</button>`).join('')}</div>`);
  col.append(picker);
  button.setAttribute('aria-expanded', 'true');
  picker.querySelector('button').focus();
}

// ---------------------------------------------------------------- a message's menu
// The ⋮ at the end of a message's quick reactions (or `m` on the message in focus): what else
// there is to do with it, as in Slack. Its links, to copy: the message on its platform
// (`permalink`, where it has one), and here, in the inbox (messageHref). One menu on the page,
// as a Slack link's choice (`.linkpick`), under the ⋮; a copy says so in it for a moment.
const msgMenu = {
  el: null, id: null, acts: [], timer: 0,
};

/**
 * The inbox's address of message `m`: its thread, at it (`m`, `state.jump`; the thread alone
 * without an `id`), in the view on screen. Nothing else of the view (its filters, a search, whom you view as): the one it is for
 * has their own. The thread is the message's own, not its group's: the Worker always reads the
 * messages of the thread asked for, also in a group too large to read them all
 * (MAX_READ_MEMBERS), and the inbox opens the group from it.
 */
function messageHref(m) {
  return Address.threadHref({
    origin: location.origin,
    team: !personal() && state.team ? state.team : null,
    thread: m.thread,
    org: orgOfThread(m.thread) || orgOfThread(state.open),
    message: m.id || null,
  });
}

/**
 * What message `m`'s menu offers, in its order: `{ label, url }`, the link it copies, and on your
 * own message `{ label, run }`, its Delete.
 */
function messageActions(m) {
  const where = PLATFORM[m.source];
  const id = `${m.thread}|${m.id}`;
  return [
    ...(m.permalink && where ? [{ label: `Copy ${where} URL`, url: m.permalink }] : []),
    { label: 'Copy Opspile URL', url: messageHref(m) },
    ...(canEdit(m) && !state.deleting.has(id) ? [{ label: 'Delete message', run: () => deleteOwn(id) }] : []),
  ];
}

/** The ⋮ the menu is open from, in the thread as it is drawn now. */
const menuButton = () => (msgMenu.id
  ? $('pane').querySelector(`.msg[data-id="${CSS.escape(msgMenu.id)}"] [data-acts]`) : null);

function closeMessageMenu({ focus = false } = {}) {
  clearTimeout(msgMenu.timer);
  if (!msgMenu.id) return;
  const button = menuButton();
  // Back to the ⋮ while it says the menu is open: a bar not pointed at is hidden, and takes no
  // focus, but for the bar whose menu is open or that has the focus.
  if (focus && button) {
    button.focus();
    // Still hidden (as it arrives): the message takes it, as the picker's ☺ does.
    if (document.activeElement !== button) focusMessage(button.closest('.msg'), false);
  }
  button?.setAttribute('aria-expanded', 'false');
  msgMenu.id = null;
  msgMenu.el.hidden = true;
}

/** Copies the link of item `i`, and says so in it; the menu goes a moment later. */
async function copyAction(i) {
  const a = msgMenu.acts[i];
  if (a?.run) {
    closeMessageMenu({ focus: true });
    a.run();
    return;
  }
  const item = msgMenu.el.querySelector(`[data-i="${i}"]`);
  if (!a || !item) return;
  try {
    await navigator.clipboard.writeText(a.url);
  } catch {
    closeMessageMenu({ focus: true });
    toast('Could not copy the link to the clipboard.');
    return;
  }
  item.textContent = 'Copied ✓';
  item.classList.add('done');
  $('msg-said').textContent = `Copied the ${a.label.replace(/^Copy /, '')}.`;
  clearTimeout(msgMenu.timer);
  msgMenu.timer = setTimeout(() => closeMessageMenu({ focus: true }), 900);
}

/** The menu's keys, as a menu's: ↑ ↓ Home End move, Esc and Tab close it; Enter is the item's. */
function messageMenuKey(e) {
  const items = [...msgMenu.el.querySelectorAll('[role="menuitem"]')];
  const i = items.indexOf(document.activeElement);
  const to = {
    ArrowDown: (i + 1) % items.length,
    ArrowUp: (i - 1 + items.length) % items.length,
    Home: 0,
    End: items.length - 1,
  }[e.key];
  if (to !== undefined) items[to]?.focus();
  else if (e.key === 'Escape' || e.key === 'Tab') closeMessageMenu({ focus: true });
  else return;
  e.preventDefault();
  e.stopPropagation();
}

/** Opens the menu of the message `button` (its ⋮) is in, or closes it again. */
function openMessageMenu(button) {
  const id = button.closest('.msg')?.dataset.id;
  const was = msgMenu.id;
  closeMessageMenu();
  const m = id && messageOf(state.open, id);
  if (!m || was === id) return;
  if (!msgMenu.el) {
    const el = document.createElement('div');
    el.className = 'linkpick msgacts s2-float';
    el.id = 'msg-actions';
    el.setAttribute('role', 'menu');
    el.setAttribute('aria-label', 'Message actions');
    el.hidden = true;
    el.addEventListener('keydown', messageMenuKey);
    el.addEventListener('click', (e) => {
      const item = e.target.closest('[data-i]');
      if (item) copyAction(Number(item.dataset.i));
    });
    // What a copy said, for a screen reader: a menu holds its items only.
    const said = document.createElement('div');
    said.className = 'said';
    said.id = 'msg-said';
    said.setAttribute('role', 'status');
    document.body.append(el, said);
    msgMenu.el = el;
  }
  const { el } = msgMenu;
  msgMenu.id = id;
  msgMenu.acts = messageActions(m);
  $('msg-said').textContent = '';
  el.innerHTML = msgMenu.acts.map((a, i) => `<button type="button" role="menuitem" tabindex="-1" data-i="${i}">${esc(a.label)}</button>`).join('');
  button.setAttribute('aria-expanded', 'true');
  button.setAttribute('aria-controls', 'msg-actions');
  // Under the ⋮, its right edge at the ⋮'s (it is the bar's last); above it where there is no room.
  el.hidden = false;
  const r = button.getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const up = r.bottom + 6 + h > window.innerHeight - 8;
  el.classList.toggle('s2-up', up);
  el.style.top = `${Math.max(8, up ? r.top - 6 - h : r.bottom + 6)}px`;
  el.style.left = `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))}px`;
  el.querySelector('button')?.focus({ preventScroll: true });
}

// ---------------------------------------------------------------- read state, live
/** A thread as seen from the open team's inbox (a shared channel is in several). */
const threadUrl = (key) => `/api/thread?thread=${encodeURIComponent(key)}${state.team && !personal() ? `&team=${encodeURIComponent(state.team)}` : ''}`;
/**
 * How far a thread is read once you have seen it: its latest message, a bot's too (an agent's
 * reply moves no `last_at`, which is people's only, but the red badge counts it for you).
 */
const memberLast = (m) => [m.last_at, m.any_at].filter(Boolean).sort().pop() || null;
/**
 * Whether your read `ev` (`{ thread, at }`, from a room) changes what this page shows: the
 * entry it is of is unread here, and the read reaches that thread's last message. The tab that
 * read it marked it read already (markRead); another tab or device has not.
 */
function readHere(ev) {
  const t = state.data?.threads.find((x) => x.thread === ev.thread
    || x.members?.some((m) => m.thread === ev.thread));
  if (!t?.unread) return false;
  const m = t.members?.find((x) => x.thread === ev.thread) || t;
  const at = memberLast(m);
  return Boolean(at) && ev.at >= at;
}
/** Read what this pane showed. The list and the pane can be a reply ahead of one another. */
function readPane(scroller, key, data, opening, following) {
  const read = () => {
    if (state.open !== key || hidden() || data.can_work === false) return;
    scroller.onscroll = null;
    markRead(searchEntry(key), data);
  };
  // A reply received while scrolled up (or away) is read once the reader reaches it.
  scroller.onscroll = () => { if (document.hasFocus() && nearBottom(scroller)) read(); };
  if (opening || (following && document.hasFocus())) read();
}

function markRead(t, { quiet = false, messages = null, watermarks = [] } = {}) {
  if (state.as || state.data?.me?.readonly) return;
  const members = t?.members || (t ? [t] : []);
  const through = new Map();
  if (messages) {
    for (const m of messages) {
      if (m.at > (through.get(m.thread) || '')) through.set(m.thread, m.at);
    }
  } else {
    // Reading a whole entry from the list, including a request's decision log.
    for (const m of members) {
      const at = memberLast(m);
      if (at) through.set(m.thread, at);
    }
  }
  const known = new Map(watermarks.filter((w) => w.person === state.me.id)
    .map((w) => [w.thread, w.read_at]));
  let sent = false;
  for (const [thread, at] of through) {
    const pending = readsSent.get(thread);
    if (known.get(thread) >= at || (pending?.until > Date.now() && pending.at >= at)) continue;
    const receipt = { at, until: Date.now() + READ_HOLD_MS };
    readsSent.set(thread, receipt);
    sendRead(thread, receipt);
    sent = true;
  }
  // A cached pane can also be older than the list. Leave newer or omitted members unread.
  if (!t || !through.size || !members.every((m) => !memberLast(m) || through.get(m.thread) >= memberLast(m))) return;
  if (!sent && !t.unread) return;
  globalThis.Header?.readHere?.([t.thread, ...through.keys()]);
  seeRead(t);
  if (!quiet) render();
}

function sendRead(thread, receipt) {
  const msg = { type: 'read', thread, at: receipt.at };
  const ws = !personal() && state.sockets.find((x) => x.team === state.team);
  if (ws?.readyState === 1 && !ws.probe) {
    try { ws.send(JSON.stringify(msg)); return; } catch { /* closed before the send */ }
  }
  const body = JSON.stringify({ ...msg, team: personal() ? undefined : state.team });
  // Advancing a watermark is idempotent. Retry a transient failure once, unless a newer
  // receipt took its place. A permanent failure lets the next open try immediately.
  const post = async (retry) => {
    try {
      const res = await fetch('/api/read', { method: 'POST', body, credentials: 'same-origin', keepalive: true });
      if (res.ok) return;
      throw Object.assign(new Error('Read failed'), { status: res.status });
    } catch (e) {
      if (readsSent.get(thread) !== receipt) return;
      if (retry && transient(e)) {
        setTimeout(() => { if (readsSent.get(thread) === receipt && !state.as) post(false); }, 1000);
      } else {
        readsSent.delete(thread);
      }
    }
  };
  post(true);
}
/**
 * Your reads this page sent, by platform thread, until the inbox has them. The room writes a read
 * to D1 a few seconds after it (FLUSH_MS, src/room.js), so an inbox loaded meanwhile (any live
 * update reloads it) still has the thread unread: kept as it came, the row turned bold again a
 * second after you read it. A read is held for a while only: one that never got through shows.
 */
const READ_HOLD_MS = 30 * 1000;
const readsSent = new Map();
/** Shows `t` read by you, as the server will once it has your read. */
function seeRead(t) {
  if (!t.readers.includes(state.me.id)) t.readers.push(state.me.id);
  Object.assign(t, {
    unread: false, unseen: false, mentionedMe: false, unreadMentions: 0, unreadForYou: 0,
  });
  if (lastOf(t)) t.unseenByAdobe = false;
  const applies = { 'mentioned-team': t.mentionedTeam.length > 0 };
  t.attention = applies['mentioned-team'] ? 'mentioned-team' : null;
}
/**
 * The entries of a fresh inbox page that your reads in flight (`readsSent`) have read: read,
 * unless something came in since (its end is past the read). Not for someone you view as.
 */
function keepReads(threads) {
  const now = Date.now();
  for (const [k, r] of readsSent) if (r.until < now) readsSent.delete(k);
  if (!readsSent.size || state.as) return;
  for (const t of threads) {
    if (!t.unread) continue;
    const ms = t.members || [t];
    const read = (m) => { const at = memberLast(m); return !at || readsSent.get(m.thread)?.at >= at; };
    if (ms.some((m) => readsSent.has(m.thread)) && ms.every(read)) seeRead(t);
  }
}
/**
 * A read a room announced. It says `read` at once and writes it to D1 a few seconds later
 * (FLUSH_MS, src/room.js), then says `reads`: an inbox reloaded on `read` still had the thread
 * unread (and its readers without the reader), so it reloads on `reads`. Your own read, from this
 * tab (already shown) or another tab or device: only a read that makes something here read
 * reloads, so another device's reads show here too.
 */
function heardRead(ev) {
  if (ev.type !== 'reads') return;
  for (const r of ev.reads || []) if (r.person !== state.me.id || readHere(r)) reloadSoon(r.thread);
}
// Live updates reload the inbox (and the open thread, when it changed) half a second after the
// room's announcement. A tab in the background does not: most inbox loads were tabs nobody was
// looking at, several per person, each reloading on every message. It keeps the threads that
// changed and catches up when it is shown again; only a bell on the inbox on screen keeps it
// reloading, because bells are checked on its reloads (checkBells).
let reload;
const changed = new Set();
// In `changed` when no thread in particular changed, so a tab in the background still catches up.
const GAP = 'gap';
const hidden = () => document.visibilityState === 'hidden';
const belled = () => notifying() && (state.settings?.bells || []).some((b) => b.view === scopeKey());
// An alert's message (the room says `alert`), when the inbox on screen lists no alerts (the type
// filter leaves them out, or the personal view, which has none): the reload waits up to this
// long, for whatever else comes, instead of half a second. Alerts are most of what the rooms
// announce, each reloaded the inbox's first page in every tab, and most tabs show none of them.
const ALERT_RELOAD_MS = 30000;
const TYPE_FACET = FACETS.find((f) => f.id === 'type');
const listsAlerts = () => !personal() && (!TYPE_FACET || facetPasses(TYPE_FACET, { kind: 'alert' }));
function reloadSoon(thread, { alert = false } = {}) {
  if (thread) changed.add(thread);
  if (hidden() && !belled()) {
    clearTimeout(reload);
    reload = null;
    return;
  }
  const unseen = alert && !listsAlerts() && !belled() && thread !== state.open;
  // A reload already on its way takes the alert along.
  if (unseen && reload) return;
  const wait = unseen ? ALERT_RELOAD_MS : 500;
  clearTimeout(reload);
  reload = setTimeout(reloadChanged, wait);
}
async function reloadChanged() {
  reload = null;
  const threads = new Set(changed);
  changed.clear();
  const touched = (key) => threads.has(key) || state.data?.threads.find((t) => t.thread === key)?.members?.some((m) => threads.has(m.thread));
  // The open thread itself changed: fetch it alongside the inbox, not after it.
  const early = state.open && threads.has(state.open) ? state.open : null;
  if (early) openThread(early, { live: true });
  // A request changed, or was read: the requests' entries are asked for again with the inbox.
  if ([...threads].some(isRequestKey)) rqList.at = 0;
  await loadInbox();
  if (state.open && state.open !== early && touched(state.open)) openThread(state.open, { live: true });
}
const STATUS_TICK_MS = 60 * 1000;
// A thread's status depends on the time too (waiting too long, they went silent), and nothing
// announces that: the list is looked at again every minute while it is on screen.
setInterval(() => { if (!hidden() && state.data) render(); }, STATUS_TICK_MS);
// Away from the inbox (its tab hidden, or another window in front) for AWAY_MS, unread only lets go
// of the threads read meanwhile (forgetRead), and the simple personal view's customers of the
// places they held (forgetColumn): not sooner, so a look at another window and back
// finds the list as it was. While away, so the list is short when you are back; and when you are,
// in case a timer in the background was late, and after the catch-up reload, for what was read
// elsewhere.
const AWAY_MS = 5 * 60 * 1000;
const away = { since: 0, timer: null };
const forgetSoon = () => { if ([forgetRead(), forgetColumn()].some(Boolean)) render(); };
/**
 * Left or back: the time away starts, or ends. Back, the sockets are asked whether they are still
 * there (probeSockets), and after AWAY_MS the inbox reloads, whatever the rooms said meanwhile:
 * a computer that slept, a frozen tab or a dropped network can lose what they announced without
 * the page hearing of it, and a tab on screen with nothing in `changed` otherwise shows what it
 * had when you left until something else changes.
 */
function awayOrBack() {
  if (hidden() || !document.hasFocus()) {
    if (!away.since) {
      away.since = Date.now();
      away.timer = setTimeout(forgetSoon, AWAY_MS);
    }
    return;
  }
  clearTimeout(away.timer);
  const { since } = away;
  away.since = 0;
  if (!since) return;
  probeSockets();
  if (Date.now() - since < AWAY_MS) return;
  forgetSoon();
  changed.add(GAP);
}
awayOrBack();
/**
 * The inbox is on screen again (shown, or its window focused): what changed meanwhile, then
 * after a long time away the read threads let go (forgetSoon), and the agent's turn if it was
 * due to be asked (and the thread's reload did not ask already).
 */
function cameBack() {
  const { since } = away;
  awayOrBack();
  if (hidden() || !state.data) return;
  // A live reply could already be on screen in a tab that was in the background.
  $('pane').querySelector(':scope > .scroller')?.onscroll?.();
  // What the sidebar showed while the tab was in the background: seen now.
  if (side.runs?.key === state.open) seeSide(state.open, side.runs.runs);
  const long = Boolean(since) && Date.now() - since >= AWAY_MS;
  const open = state.open;
  const agent = open && state.agents.get(open);
  const caught = changed.size && !reload ? reloadChanged() : null;
  if (long && caught) caught.then(forgetSoon);
  if (agent?.due) {
    Promise.resolve(caught).then(() => {
      if (state.open === open && state.agents.get(open) === agent) loadAgent(open);
    });
  }
}
// After the blur: focus gone into one of the page's frames (a source shown) is not away.
window.addEventListener('blur', () => setTimeout(awayOrBack));
window.addEventListener('focus', cameBack);
document.addEventListener('visibilitychange', () => {
  if (hidden()) awayOrBack();
  else cameBack();
});
// A tab the browser froze (in the background, to save energy) ran nothing meanwhile, and the
// network back after a drop may have taken the sockets with it.
document.addEventListener('resume', () => { probeSockets(); reloadSoon(GAP); });
window.addEventListener('online', probeSockets);
/** The teams of whoever the inbox is shown for (you, or the person you view as). */
async function loadWho() {
  const who = state.as ? await get('/api/me') : state.me;
  state.teams = who.teams;
  state.rooms = roomsOf(who);
  // What they and their teams follow and mute (src/following.js), every Follow button's
  // (ui/follow.js); viewing as someone shows theirs, unchanged, and none of the buttons.
  Follow.init({ me: who, readonly: Boolean(state.as) });
  Follow.set(who.follows || null);
  if (!who.teams.some((t) => t.slug === state.team)) state.team = who.teams[0]?.slug;
  renderUser();
}
/**
 * The toolbar's right end: you and the view on screen, and the menu behind them ("View as",
 * shortcuts, log out). Viewing as someone shows who, until left. The views are switched
 * above the thread list.
 */
function renderUser() {
  Header.user(state.me, personal() ? 'Personal' : state.teams?.find((t) => t.slug === state.team)?.name || '');
  const as = state.data?.me?.readonly ? state.data.me.name : null;
  $('viewing').hidden = !as;
  $('viewing').innerHTML = as ? `<span class="lbl">Viewing as</span><b>${esc(as)}</b><span class="x" aria-hidden="true"><span class="s2-cross"></span></span>` : '';
}

// The inbox comes in pages, newest activity first: the first page shows at once, older ones
// are fetched behind it (up to BACKFILL entries), and more on demand at the end of the list.
// Reloading the first page (live updates) keeps the older pages already here.
const BACKFILL = 1000;
// The older pages come 300 entries at a time (the API's most), the first 100: each page counts
// every entry of the inbox again to find where it starts (src/api.js `inbox`), so ten pages of
// 100 read twice the rows that one of 100 and three of 300 do.
const OLDER_PAGE = 300;
const inboxUrl = () => (personal() ? '/api/inbox?view=personal' : `/api/inbox?team=${encodeURIComponent(state.team)}`);
const pageUrl = (before) => `${inboxUrl()}${before ? `&before=${encodeURIComponent(before)}&limit=${OLDER_PAGE}` : ''}`;
/**
 * The threads `entries` have folded in: re-threaded roots, members of a group under another
 * key. Their own entries, loaded before the fold, are stale: kept, the row of such a stub
 * opens its group, and the selection jumps away from it.
 */
const foldedIn = (entries) => new Set(entries
  .flatMap((t) => (t.members || []).map((m) => m.thread).filter((k) => k !== t.thread)));
/** Takes the entries of the threads in `keys` (folded into a group) off the inbox. */
function dropEntries(keys) {
  if (!state.data || !keys.size) return;
  state.data.threads = state.data.threads.filter((t) => !keys.has(t.thread));
}
// Threads the room said were folded, by the group they went into, until that group's entry is
// in the inbox.
const folds = new Map();
/**
 * Folds the threads `keys` into the entry of `group`, as the room announced: their own entries
 * go, and the group's has them as members until a reload brings it as the server has it. While
 * the group is not in the inbox (on a page not loaded, or only once reloaded), its stubs stay:
 * else the conversation would leave the list until then.
 */
function foldInto(group, keys) {
  for (const k of keys) if (k !== group) folds.set(k, group);
  settleFolds();
}
/** The folds announced whose group is in the inbox now: done. */
function settleFolds() {
  if (!state.data || !folds.size) return;
  const byKey = new Map(state.data.threads.map((t) => [t.thread, t]));
  const gone = new Set();
  for (const [k, group] of folds) {
    const entry = byKey.get(group);
    if (!entry) continue;
    const members = entry.members || (entry.members = []);
    const stub = byKey.get(k);
    if (!members.some((m) => m.thread === k)) members.push({ thread: k, last_at: stub?.last_at || null, any_at: stub?.any_at || null });
    gone.add(k);
    folds.delete(k);
  }
  dropEntries(gone);
}
/**
 * Takes the threads `keys` out of the entry of `group`, as the room announced (they were split
 * back out of it): a fold of them still waiting is off, the group's cached copy is stale, and its
 * entry has them as members no more. Their own entries come with the reload.
 */
function splitFrom(group, keys) {
  for (const k of keys) folds.delete(k);
  for (const k of [group, ...keys]) if (k !== state.open) state.cache.delete(k);
  const entry = state.data?.threads.find((t) => t.thread === group);
  if (entry?.members) entry.members = entry.members.filter((m) => !keys.includes(m.thread));
}
/**
 * Where the filter column was scrolled, while a fresh inbox (loadInbox) has only its first page:
 * the column is shorter until the older pages are back, and the browser takes it to the top (a
 * customer unmuted from the middle of it). Each render takes it back there (keepFiltersAt), until
 * the pages are back or you scroll it yourself.
 */
let filtersAt = null;
let filtersLet = null;
function releaseFilters() {
  filtersAt = null;
  filtersLet?.abort();
  filtersLet = null;
}
function holdFilters() {
  releaseFilters();
  const box = $('filters');
  if (!box?.scrollTop) return null;
  filtersAt = box.scrollTop;
  filtersLet = new AbortController();
  for (const e of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    box.addEventListener(e, releaseFilters, { passive: true, signal: filtersLet.signal });
  }
  return filtersLet;
}
function keepFiltersAt() {
  const box = filtersAt !== null && $('filters');
  if (box && box.scrollTop !== filtersAt) box.scrollTop = filtersAt;
}
/**
 * What waits for you, asked again (ui/header.js, GET /api/waiting) when the inbox loads, at most
 * every WAITING_MS: Inbox's numbers are of every view, the one on screen only says what it has.
 */
const WAITING_MS = 30 * 1000;
let waitingAt = Date.now();
function waitingSoon() {
  if (state.as || Date.now() - waitingAt < WAITING_MS || !globalThis.Header?.loadWaiting) return;
  waitingAt = Date.now();
  Header.loadWaiting();
}
/**
 * Loads the inbox's first page, and keeps the older pages loaded but what it has folded since.
 * `fresh` keeps none of them: the view lists more channels now (a customer was unmuted), which
 * they lack; the filter column stays where it was scrolled while they load again (holdFilters).
 */
async function loadInbox(early = null, { fresh = false } = {}) {
  // The admin team's requests come along (see "the admin team's requests"), asked at once.
  const asked = requestsShown() ? loadRequests() : null;
  const ahead = early && await early;
  const first = ahead && scopeOf(ahead) === scopeKey() ? ahead : await get(pageUrl());
  const prev = !fresh && state.data && scopeOf(state.data) === scopeOf(first) && state.data.as === (state.as || null) ? state.data : null;
  first.as = state.as || null;
  first.page = first.page || { next: null };
  if (prev) {
    const keys = new Set(first.threads.map((t) => t.thread));
    // Older pages stay, but not the threads the first page has folded into a group since.
    const folded = foldedIn(first.threads);
    first.threads = [...first.threads,
      ...prev.threads.filter((t) => !keys.has(t.thread) && !folded.has(t.thread) && !isRequestKey(t.thread))];
    first.people = { ...prev.people, ...first.people };
    first.stacks = mergeStacks(prev.stacks, first.stacks);
    // The deepest page loaded so far is where the next one starts.
    if (prev.page?.deeper) first.page = { ...first.page, next: prev.page.next, deeper: true };
    // The first page is not the last one: keep the counts the last page brought.
    if (!first.elsewhere && prev.elsewhere) first.elsewhere = prev.elsewhere;
  }
  // The requests, as they are now: their entries, with the inbox's (an inbox switched away from
  // meanwhile has none).
  const entries = asked ? await asked : [];
  if (asked && requestsShown() && scopeOf(first) === scopeKey()) {
    const keys = new Set(first.threads.map((t) => t.thread));
    first.threads.push(...entries.filter((t) => requestHere(t) && !keys.has(t.thread)).map((t) => ({ ...t })));
  }
  state.data = first;
  waitingSoon();
  settleFolds();
  keepReads(first.threads);
  // Personal's rooms grow once you are in a channel of another team: listen there too.
  if (first.rooms && (first.rooms.length !== state.rooms?.length || !first.rooms.every((r) => state.rooms?.includes(r)))) {
    state.rooms = first.rooms;
    syncSockets();
  }
  if (!state.as) checkBells(scopeKey(), first);
  mergeProfiles(state.data.profiles);
  renderUser();
  state.coPeople = coParticipants();
  state.scores = inPass(() => new Map(state.data.threads.map((t) => [t.thread, smartScore(t)])));
  const held = fresh && holdFilters();
  render();
  const more = backfill();
  if (held) {
    Promise.resolve(more).finally(() => {
      if (filtersLet !== held) return;
      keepFiltersAt();
      releaseFilters();
    });
  }
}

/** Adds an older page to the inbox: new entries only, with their scores and profiles. */
function addPage(p) {
  const keys = new Set(state.data.threads.map((t) => t.thread));
  const added = p.threads.filter((t) => !keys.has(t.thread));
  dropEntries(foldedIn(added));
  state.data.threads.push(...added);
  settleFolds();
  keepReads(added);
  state.data.people = { ...(state.data.people || {}), ...(p.people || {}) };
  state.data.stacks = mergeStacks(state.data.stacks, p.stacks);
  state.data.page = { ...state.data.page, next: p.page?.next || null, deeper: true };
  if (p.elsewhere) state.data.elsewhere = p.elsewhere;
  mergeProfiles(p.profiles);
  inPass(() => { for (const t of added) state.scores.set(t.thread, smartScore(t)); });
  state.coPeople = coParticipants();
  render();
}

let paging = null;
/** Fetches older pages one after the other, while idle, until `limit` entries are here. */
function backfill(limit = BACKFILL) {
  if (paging || !state.data?.page?.next || state.data.threads.length >= limit) return paging;
  const { as } = state.data;
  const scope = scopeOf(state.data);
  const same = () => state.data && scopeOf(state.data) === scope && state.data.as === as;
  paging = (async () => {
    while (same() && state.data.page?.next
      && state.data.threads.length < limit) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => { if (window.requestIdleCallback) requestIdleCallback(r, { timeout: 1500 }); else setTimeout(r, 50); });
      // eslint-disable-next-line no-await-in-loop
      const p = await get(pageUrl(state.data.page.next)).catch(() => null);
      if (!p || !same()) break;
      addPage(p);
    }
  })().finally(() => { paging = null; if (state.data) renderThreads(); });
  return paging;
}
/** "Load older threads": one more page past what is here. */
function loadOlder() {
  backfill(state.data.threads.length + 1);
}
// Threads are fetched ahead, so opening one is instant: a queue, not a drop. A row that
// scrolls into view, the rows next to the open one and a row under the pointer all queue
// their thread; urgent ones (pointer, neighbours) go to the front. Six at a time.
const inflight = new Map(); // key -> the request, resolving with the thread or null
const queued = [];
const PREFETCH_AT_ONCE = 6;
// A fetched thread stays fresh for a minute, and for ten while its inbox entry says nothing
// happened in it (activity, messages, reactions, draft): rows that scroll into view again do not
// fetch their threads again (one person's tab fetched a thread 17 times in 40 minutes). Opening
// one fetches it again anyway, behind the copy (openThread).
const entrySig = (key) => {
  const t = searchEntry(key);
  return t ? [t.any_at, t.last_at, t.messages, (t.reactions || []).reduce((n, r) => n + r.count, 0), t.draft?.updated_at].join('|') : null;
};
const fresh = (key) => {
  const hit = state.cache.get(key);
  if (!hit) return false;
  const age = Date.now() - hit.at;
  return age < 60000 || (age < 600000 && hit.sig != null && hit.sig === entrySig(key));
};
function prefetch(key, { urgent = false } = {}) {
  if (!key || inflight.has(key) || fresh(key)) return;
  const at = queued.indexOf(key);
  if (at >= 0) { if (!urgent) return; queued.splice(at, 1); }
  if (urgent) queued.unshift(key); else queued.push(key);
  pump();
}
function pump() {
  while (inflight.size < PREFETCH_AT_ONCE && queued.length) {
    const key = queued.shift();
    if (inflight.has(key) || fresh(key)) continue;
    // What the entry said when it was asked for: a change after that makes the copy stale.
    const sig = entrySig(key);
    inflight.set(key, get(threadUrl(key))
      .then((data) => {
        if (!fresh(key)) state.cache.set(key, { data, at: Date.now(), sig });
        // A row whose preview the inbox did not send takes it from the copy (`preview`).
        if (!searchEntry(key)?.last_text) previewSoon();
        return data;
      })
      .catch(() => null) // opening it will try again
      .finally(() => { inflight.delete(key); pump(); }));
  }
}
/** The rows again once fetched threads give them their previews, one frame later. */
let previewFrame = 0;
function previewSoon() {
  if (!previewFrame) previewFrame = requestAnimationFrame(() => { previewFrame = 0; renderThreads(); });
}
/** The threads just before and after the open one (j / k), first in the queue. */
function prefetchAround(key) {
  const i = state.order.indexOf(key);
  if (i < 0) return;
  for (const k of [state.order[i + 2], state.order[i - 1], state.order[i + 1]]) prefetch(k, { urgent: true });
}
/**
 * The rooms someone's Personal listens to (GET /api/me's `rooms`): their teams', and those of
 * the teams the channels they posted or were mentioned in are filed under.
 */
const roomsOf = (who) => who.rooms || (who.teams || []).map((t) => t.slug);
/** The rooms of the inbox on screen: its team's, or for Personal its rooms. */
const screenTeams = () => (personal() ? state.rooms || [] : [state.team]).filter(Boolean);
/** One socket per team: the ones on screen, and the ones the notifications need (notifyTeams). */
const wantedTeams = () => [...new Set([...screenTeams(), ...notifyTeams()])]
  .filter((team) => !state.rooms || state.rooms.includes(team));
// Chrome doesn't expose the HTTP status of a failed handshake. After two misses, ask which
// rooms are still ours. Share the read across failed rooms; never apply an old view's reply.
let roomCheck = null;
function checkRooms(live) {
  if (roomCheck?.live === live && Date.now() < roomCheck.until) return roomCheck.promise;
  const as = state.as;
  const promise = get('/api/me').then((who) => {
    if (state.live === live && state.as === as) state.rooms = roomsOf(who);
  }).catch(() => {});
  roomCheck = { live, until: Date.now() + 60000, promise };
  return promise;
}
const socketDelay = (misses) => Math.round(Math.min(60000, 3000 * 2 ** Math.min(misses - 1, 5)) * (0.75 + Math.random() / 2));
/**
 * Live updates: the room of the team on screen, or for the personal view the rooms of all the
 * viewer's teams (every thread in it is in one of their inboxes, and announced there), and the
 * rooms the notifications listen to.
 */
function connect() {
  state.live += 1;
  for (const ws of state.sockets.splice(0)) ws.close();
  for (const team of wantedTeams()) listen(team, state.live);
}
/** Connects again only if the teams it needs changed (a bell on another team, say). */
function syncSockets() {
  const have = new Set(state.sockets.map((ws) => ws.team));
  const want = wantedTeams();
  if (want.length !== have.size || want.some((t) => !have.has(t))) connect();
}
/**
 * A socket is back: what the room announced meanwhile is gone, so everything may have changed.
 * Reloads the inbox and the open thread now, or a tab in the background when it is shown again.
 */
function caughtUp() {
  for (const k of state.cache.keys()) if (k !== state.open) state.cache.delete(k);
  // Once, when several rooms come back together.
  if (state.open && state.experts.delete(state.open)) loadExperts(state.open);
  reloadSoon(state.open || GAP);
}
/**
 * A socket can say it is open and be gone: after the computer slept, or the network changed,
 * nothing tells the browser until it sends, and the room's announcements are lost meanwhile.
 * Each open socket is asked (`ping`, which the room answers with `pong` without waking up:
 * src/room.js); one that does not answer within PROBE_MS is replaced by a new one, which catches
 * up (caughtUp). Asked again only once it has answered or been replaced.
 */
const PROBE_MS = 10 * 1000;
function probeSockets() {
  for (const ws of state.sockets) {
    if (ws.readyState !== 1 || ws.probe) continue;
    ws.probe = setTimeout(() => replaceSocket(ws), PROBE_MS);
    try {
      ws.send('ping');
    } catch {
      replaceSocket(ws);
    }
  }
}
/** Drops a socket that did not answer (its close would wait for a gone peer) and connects again. */
function replaceSocket(ws) {
  clearTimeout(ws.probe);
  const i = state.sockets.indexOf(ws);
  if (i < 0) return;
  state.sockets.splice(i, 1);
  ws.onmessage = null;
  ws.close();
  listen(ws.team, state.live, { again: true });
}
function listen(team, live, { again = false, misses = 0 } = {}) {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/live?team=${encodeURIComponent(team)}${state.as ? `&as=${state.as}` : ''}`);
  ws.team = team;
  state.sockets.push(ws);
  // Reconnecting is only shown when it takes a while (not for a view switch or a blip).
  let opened = false;
  ws.onopen = () => {
    opened = true;
    // A room only the notifications listen to says nothing about the inbox on screen.
    if (again && screenTeams().includes(team)) caughtUp();
    if (state.sockets.some((x) => x.readyState !== 1)) return;
    clearTimeout(state.offline); state.offline = null; $('offline').hidden = true;
  };
  ws.onclose = () => {
    clearTimeout(ws.probe);
    const i = state.sockets.indexOf(ws);
    if (i < 0) return;
    // The closed socket reserves this room while waiting (syncSockets must not bypass backoff).
    const failed = opened ? 1 : misses + 1;
    setTimeout(async () => {
      if (state.live !== live || !state.sockets.includes(ws)) return;
      if (failed >= 2) await checkRooms(live);
      if (state.live !== live || !state.sockets.includes(ws)) return;
      state.sockets.splice(state.sockets.indexOf(ws), 1);
      if (wantedTeams().includes(team)) listen(team, live, { again: true, misses: failed });
      else if (state.sockets.every((x) => x.readyState === 1)) {
        clearTimeout(state.offline); state.offline = null; $('offline').hidden = true;
      }
    }, socketDelay(failed));
    state.offline ??= setTimeout(() => {
      $('offline').hidden = false;
      // Signed out (Access answers with a redirect, which app.js shows), or offline?
      fetch('/api/me', { credentials: 'same-origin' }).catch(() => {});
    }, 5000);
  };
  ws.onmessage = (e) => {
    if (e.data === 'pong') { clearTimeout(ws.probe); ws.probe = null; return; }
    const ev = JSON.parse(e.data);
    // As new as what changed (src/notify.js): the reads it sets off see it.
    globalThis.D1Bookmark?.see(ev.bookmark);
    noteEvent(ev, team);
    // A message in a channel: someone may have joined it, whom its kept pools do not have.
    if (ev.type === 'thread' && ev.thread) stalePools(ev.thread);
    // The thread being started is in the inbox (in any room: it may be another team's channel).
    if (ev.type === 'thread' && ev.thread && ev.thread === state.awaiting) awaitStarted(ev.thread, { now: true });
    // A room only the notifications listen to: the inbox on screen is not its.
    if (!screenTeams().includes(team)) return;
    heardRead(ev);
    heardRequest(ev);
    // Threads folded into a group (re-threading): the open one, if it is among them, reopens as
    // its group; cached copies of them and of the group are out of date.
    if (ev.type === 'thread') {
      if (ev.folded) for (const k of [ev.thread, ...ev.folded]) if (k !== state.open) state.cache.delete(k);
      // The folded threads' own entries go once their group's is here: now, if it is (also on
      // an older page, which is not reloaded), else when a reload or a page brings it.
      if (ev.folded) foldInto(ev.thread, ev.folded);
      // Split back out of the group (a folded root that got replies of its own): the group's
      // cached copy and entry have them no more, and the reload lists them on their own.
      if (ev.split) splitFrom(ev.thread, ev.split);
      // Re-filed under another org or team (a rule change): cached copies say where they were.
      if (ev.moved) for (const k of ev.moved) if (k !== state.open) state.cache.delete(k);
      const open = ev.folded?.includes(state.open) || ev.moved?.includes(state.open);
      reloadSoon(open ? state.open : ev.thread, { alert: Boolean(ev.alert) && !open });
    }
    // A draft was saved or discarded (by anyone on the team, in any tab).
    if (ev.type === 'draft') { state.cache.delete(ev.thread); reloadSoon(ev.thread); }
    // The agent asked for a command, or one was run, denied or ended.
    // The open thread keeps what it shows until it is fetched again: its cards say what a
    // click just did, and the fetch replaces them.
    if (ev.type === 'bash') { if (ev.thread !== state.open) state.cache.delete(ev.thread); reloadSoon(ev.thread); }
    // Someone talked to the agent in the sidebar, or it answered there. The open thread keeps
    // what it shows until it is fetched again, as with `bash`: your own message arrives here
    // before the inbox answers its POST, which shows it as sent in the thread it has (askSide),
    // and a tab in the background does not fetch it again until it is shown.
    if (ev.type === 'sidebar') { if (ev.thread !== state.open) state.cache.delete(ev.thread); reloadSoon(ev.thread); }
    // You saw the agent's answers to you in a sidebar, here or in another tab: the purple badge goes.
    if (ev.type === 'sidebar-seen' && ev.person === state.me?.id) { if (ev.thread !== state.open) state.cache.delete(ev.thread); reloadSoon(ev.thread); }
    if (ev.type === 'experts') { state.experts.delete(ev.thread); if (state.open === ev.thread) loadExperts(ev.thread); }
  };
}

// ---------------------------------------------------------------- notifications
// This browser shows them while an inbox is open (a tab, or the installed app, in the background
// too), through the service worker, so that a click opens the thread (src/pwa.js). Three kinds,
// all settings of the person (GET/PUT /api/settings, in D1, so every device has them; the user
// menu changes them):
// - a message that mentions you, on unless turned off: the room's `thread` event names the
//   people a message just posted newly mentions (src/normalizer.js);
// - a message in a thread of yours (you posted in it, were mentioned in it or put 👀 on it), on
//   unless turned off: the same event names those people;
// - a bell on a view (a team's inbox, or Personal, with the filters set on it): a thread in it
//   gets a message you have not read. The view's filters are checked on the inbox of the team
//   whose room announced it: the one on screen, when it is that view, else its first page.
// Inboxes open in several tabs show one notification per thread (its tag). Nothing is shown
// while viewing as someone else.
const BELL = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path class="body" d="M4 11V7.2a4 4 0 0 1 8 0V11l1.2 1.5H2.8z"/><path d="M6.6 14.2a1.5 1.5 0 0 0 2.8 0" stroke-linecap="round"/></svg>';
const PERSONAL_VIEW = '~personal';
const canNotify = () => 'Notification' in window;
const allowed = () => canNotify() && Notification.permission === 'granted';
const notifying = () => !state.as && allowed();
/** The views this inbox watches: from loading the page or turning a bell on, later messages count. */
const watch = {
  since: new Date().toISOString(), known: new Map(), timers: new Map(), noted: new Set(),
};

/** The view on screen as a bell: its inbox, and the filters of the cards it shows. */
function currentBell() {
  const ids = new Set(viewFacets().map((f) => f.id));
  const pick = (sets) => Object.fromEntries(Object.entries(sets)
    .filter(([id, set]) => ids.has(id) && set.size).map(([id, set]) => [id, [...set].sort()]));
  return { view: scopeKey(), sel: pick(state.sel), not: pick(state.not) };
}
// As src/settings.js compares them.
const bellKey = (b) => JSON.stringify([b.view, Object.entries(b.sel || {}).sort(), Object.entries(b.not || {}).sort()]);
const bellOn = () => (state.settings?.bells || []).some((b) => bellKey(b) === bellKey(currentBell()));
const viewName = (view) => (view === PERSONAL_VIEW ? 'Personal' : state.teams?.find((t) => t.slug === view)?.name || view);
const valueLabel = (f, v) => (f && ((f.labelFn && f.labelFn(v)) || (f.label && f.label[v]))) || v;
/** A bell's name: the view, and its filters as the cards say them. */
function bellLabel(b) {
  const f = (id) => FACETS.find((x) => x.id === id);
  const parts = [
    ...Object.entries(b.sel).map(([id, vs]) => vs.map((v) => valueLabel(f(id), v)).join(' or ')),
    ...Object.entries(b.not).flatMap(([id, vs]) => vs.map((v) => `not ${valueLabel(f(id), v)}`)),
  ];
  return parts.length ? `${viewName(b.view)}: ${parts.join(', ')}` : viewName(b.view);
}
/** A bell's view as an address: the inbox with its filters. */
function bellHref(b) {
  const query = filterQuery(b.sel, b.not);
  return Address.inboxHref({ team: b.view === PERSONAL_VIEW ? null : b.view, query });
}

/**
 * Changes settings at once here, then on the server; back as they were if that fails. As
 * src/settings.js: `channelTraces` changes the channels it names (null: as everywhere again),
 * `postingDeclined` adds the channels it lists.
 */
async function saveSettings(patch) {
  const before = state.settings;
  const next = { ...before, ...patch };
  if (patch.channelTraces) {
    next.channelTraces = { ...before.channelTraces };
    for (const [id, on] of Object.entries(patch.channelTraces)) {
      if (on === null) delete next.channelTraces[id]; else next.channelTraces[id] = on;
    }
  }
  if (patch.postingDeclined) next.postingDeclined = [...new Set([...(before.postingDeclined || []), ...patch.postingDeclined])];
  state.settings = next;
  // The open thread translated, or as written, as they say now.
  const retranslate = 'translate' in patch || 'noTranslate' in patch;
  const shown = () => { renderNotify(); renderTraces(); renderExpert(); renderTranslate(); render(); if (retranslate && state.open) repaint(state.open); };
  shown(); syncSockets(); tracesChanged(before);
  const res = await request('PUT', '/api/settings', patch).catch((e) => ({ ok: false, data: { error: e.message } }));
  if (res.ok) { state.settings = res.data; shown(); return true; }
  const tried = state.settings;
  state.settings = before;
  shown(); syncSockets(); tracesChanged(tried);
  toast(`Could not save your settings: ${res.data.error || res.status}`);
  return false;
}

// ---------------------------------------------------------------- the agent's thinking
// Whether the thread agent's thinking shows under the threads (agentItem), in the user menu:
// everywhere, and in the open thread's channel, which wins. A team's thread agents (its page in
// Teams) have them too, by channel. Not while viewing as someone else.

/** The open thread's channel, as the menu names it. */
function channelLabel(t) {
  const name = t.channel_name || t.channel_id;
  if (t.source === 'teams') return channelTitle(t.source, name, t.channel_group);
  const org = portalGroup(t.source, name, t.channel_group);
  return org ? `${org} › #${name}` : `#${name}`;
}

function renderTraces() {
  const box = $('tracesBox');
  box.hidden = Boolean(state.as) || !state.settings;
  if (box.hidden) return;
  const all = state.settings.traces === true;
  $('tracesAll').setAttribute('aria-checked', String(all));
  const t = state.open && threadRow(state.open);
  $('tracesHere').hidden = !t?.channel_id;
  if (t?.channel_id) {
    const own = state.settings.channelTraces?.[t.channel_id];
    $('tracesChannelLabel').textContent = `In ${channelLabel(t)}`;
    $('tracesChannel').options[0].textContent = `Default (${all ? 'shown' : 'hidden'})`;
    $('tracesChannel').value = typeof own === 'boolean' ? (own ? 'on' : 'off') : '';
  }
  const set = Object.keys(state.settings.channelTraces || {}).length;
  $('tracesHint').textContent = `Only affects your inbox.${set
    ? ` ${set} channel${set === 1 ? ' overrides' : 's override'} this.` : ''}`;
}

/** The open thread's agent, after the settings changed from `before`: shown (asked again) or gone. */
function tracesChanged(before) {
  const key = state.open;
  const channel = key && threadRow(key)?.channel_id;
  if (!channel) return;
  const was = typeof before?.channelTraces?.[channel] === 'boolean' ? before.channelTraces[channel] : before?.traces === true;
  if (was === tracesShown(channel)) return;
  if (tracesShown(channel)) loadAgent(key); else placeAgent(key);
}

function wireTraces() {
  $('tracesAll').onclick = () => saveSettings({ traces: state.settings.traces !== true });
  $('tracesChannel').onchange = () => {
    const channel = state.open && threadRow(state.open)?.channel_id;
    if (!channel) return;
    const v = $('tracesChannel').value;
    saveSettings({ channelTraces: { [channel]: v === '' ? null : v === 'on' } });
  };
  // The open thread's channel, as the menu opens.
  $('menu').addEventListener('beforetoggle', (e) => { if (e.newState === 'open') renderTraces(); });
  renderTraces();
}

// ---------------------------------------------------------------- your tools for agents
// Your own MCP servers and your GitHub account (src/personaladmin.js, src/agent/personal.js), in
// your menu under Thread Agent. No agent has one on its own: a thread's agent asks you for one in
// its sidebar (request_tool), you grant it to that thread for a day on its card, and it calls it
// only while it answers you there, acting as you. Only you see them; not while viewing as someone.
// Connecting GitHub or signing in to a server leaves the page and comes back with `#tools=`: what
// happened is said, and the dialog opens again (TOOLS_ASKED).
const TOOLS_ASKED = Address.fragmentOf(location.href);
// `adding`: the form to add a server is open; `draft`: what it holds while it saves.
const myTools = {
  busy: false, data: null, note: null, adding: false, draft: null,
};

/** Where Connect GitHub goes: GitHub, then back to the thread open now. */
const githubStart = () => `/api/me/github/start${state.open ? `?${new URLSearchParams({ thread: state.open })}` : ''}`;
/** How many threads have one of your tools now, as a few words, or ''. */
const grantedIn = (n) => (n ? `in ${n} thread${n === 1 ? '' : 's'} now` : '');

/** One tool's row: its name and how it stands, what it is, its actions on the right. */
const toolRow = ({
  name, state: st, tone = '', about, errors = [], acts,
}) => `<div class="mt-row">
  <div class="mt-what"><div class="mt-name"><b>${esc(name)}</b>${st ? `<span class="mt-state${tone ? ` ${tone}` : ''}">${esc(st)}</span>` : ''}</div>
    ${about ? `<p class="hint">${about}</p>` : ''}${errors.map((x) => `<p class="hint err">${esc(x)}</p>`).join('')}</div>
  <div class="mt-acts">${acts}</div></div>`;

function myToolsGithub(g) {
  if (!g) return '';
  if (!g.available) return toolRow({ name: 'GitHub', state: 'not set up', about: esc(g.problem || 'Not set up in this inbox.'), acts: '' });
  const names = (g.accounts || []).map((a) => `<span class="mt-acct">${esc(a)}</span>`);
  if (g.others) names.push(`${g.others} other account${g.others === 1 ? '' : 's'}`);
  const where = names.length ? ` in ${andList(names)}` : '';
  const about = `Issues, comments and pull requests as you${where}, as far as your own access goes.`;
  if (!g.connected) {
    return toolRow({
      name: 'GitHub', state: 'not connected', about, errors: [g.error].filter(Boolean), acts: `<a class="btn primary" href="${esc(githubStart())}">Connect GitHub</a>`,
    });
  }
  return toolRow({
    name: 'GitHub',
    state: [`connected as ${g.login}`, grantedIn(g.granted)].filter(Boolean).join(', '),
    tone: 'ok',
    about,
    errors: [g.error].filter(Boolean),
    acts: `<a class="btn" href="${esc(githubStart())}">Reconnect</a><button type="button" data-mt="gh-off">Disconnect</button>`,
  });
}

function myToolsServer(s) {
  const signedOut = s.auth === 'oauth' && !s.oauth?.connected;
  let [st, tone] = ['not checked', ''];
  if (!s.enabled) st = 'off';
  else if (signedOut) [st, tone] = ['not signed in', 'warn'];
  else if (s.checkError) [st, tone] = ['unreachable', 'warn'];
  else if (s.checkedAt) [st, tone] = [`${s.tools.length} tool${s.tools.length === 1 ? '' : 's'}`, 'ok'];
  const sign = s.auth === 'oauth' && s.enabled
    ? `<button type="button" data-mt="sign" data-id="${esc(s.id)}"${signedOut ? ' class="primary"' : ''}>${signedOut ? 'Sign in' : 'Sign in again'}</button>${signedOut ? '' : `<button type="button" data-mt="signout" data-id="${esc(s.id)}">Sign out</button>`}` : '';
  const about = `<span class="mono">${esc(s.url)}</span>${s.description ? ` · ${esc(s.description)}` : ''}`;
  return toolRow({
    name: s.name,
    state: [st, grantedIn(s.granted)].filter(Boolean).join(', '),
    tone,
    about,
    errors: [s.enabled && s.checkError, s.oauth?.error].filter(Boolean),
    acts: `${sign}${s.enabled && !signedOut ? `<button type="button" data-mt="check" data-id="${esc(s.id)}">Check</button>` : ''}
      <button type="button" data-mt="toggle" data-id="${esc(s.id)}">${s.enabled ? 'Switch off' : 'Switch on'}</button>
      <button type="button" data-mt="remove" data-id="${esc(s.id)}">Remove</button>`,
  });
}

/** The form that adds a server: OAuth first, where this inbox can keep a sign-in. */
function myToolsForm(d) {
  const f = myTools.draft || {};
  const auth = f.auth || (d.oauth ? 'oauth' : 'headers');
  const off = myTools.busy ? ' disabled' : '';
  const hdr = auth === 'oauth' ? ' hidden' : '';
  return `<form class="mt-add" autocomplete="off">
    <label>Name<input name="name" required pattern="[a-z][a-z0-9_\\-]{0,31}" value="${esc(f.name || '')}"></label>
    <p class="hint">Lowercase letters, digits, - and _, such as tickets.</p>
    <label>URL<input name="url" type="url" required class="mono" value="${esc(f.url || '')}"></label>
    <p class="hint">The server's Streamable HTTP endpoint, often ending in /mcp.</p>
    <label>What it is for<input name="description" maxlength="500" value="${esc(f.description || '')}"></label>
    <label>Sign-in<select name="auth">${d.oauth ? `<option value="oauth"${auth === 'oauth' ? ' selected' : ''}>OAuth: you sign in at the server</option>` : ''}
      <option value="headers"${auth === 'headers' ? ' selected' : ''}>A request header: an API key or a token</option></select></label>
    <label class="mt-hdr"${hdr}>Header<input name="header" value="${esc(f.header || 'Authorization')}"></label>
    <label class="mt-hdr"${hdr}>Value<input name="value" type="password"></label>
    <p class="hint mt-hdr"${hdr}>Usually Bearer and the token. Kept encrypted, never shown again.</p>
    <div class="mt-acts mt-submit"><button type="button" data-mt="cancel"${off}>Cancel</button><button class="primary"${off}>${auth === 'oauth' ? 'Add and sign in' : 'Add'}</button></div></form>`;
}

function renderMyTools(dlg) {
  const body = dlg.querySelector('.mt-body');
  const d = myTools.data;
  const note = myTools.note ? `<p class="mt-note${myTools.note.err ? ' err' : ''}" role="status">${esc(myTools.note.text)}</p>` : '';
  if (!d) { body.innerHTML = `${note}<p class="hint">Loading…</p>`; return; }
  body.innerHTML = `${note}
    <p class="hint">An agent gets one of these only when it asks you in a thread's sidebar and you grant it, for that thread and a day. It then acts as you, only while it answers you. Only you see them.</p>
    <section>${myToolsGithub(d.github)}</section>
    <section><div class="mt-head"><h3>Your MCP servers</h3>${myTools.adding ? '' : '<button type="button" data-mt="add">Add a server</button>'}</div>
      ${d.servers.map(myToolsServer).join('')}${!d.servers.length && !myTools.adding ? '<p class="hint">None yet.</p>' : ''}
      ${myTools.adding ? myToolsForm(d) : ''}</section>`;
  const form = body.querySelector('.mt-add');
  if (!form) return;
  form.elements.auth.onchange = () => {
    const oauth = form.elements.auth.value === 'oauth';
    form.querySelectorAll('.mt-hdr').forEach((l) => { l.hidden = oauth; });
    form.querySelector('button.primary').textContent = oauth ? 'Add and sign in' : 'Add';
  };
  if (!myTools.draft) form.elements.name.focus();
}

async function loadMyTools(dlg, clear = true) {
  if (clear) myTools.data = null;
  renderMyTools(dlg);
  const res = await request('GET', '/api/me/mcp').catch(() => null);
  if (!dlg.isConnected) return;
  if (res?.ok) myTools.data = res.data;
  else myTools.note = { text: res?.data?.error || 'Could not load your tools.', err: true };
  renderMyTools(dlg);
}

async function myToolsCall(dlg, method, path, body, done) {
  if (myTools.busy) return null;
  myTools.busy = true;
  renderMyTools(dlg);
  const res = await request(method, path, body).catch((e) => ({ ok: false, data: { error: e.message } }));
  myTools.busy = false;
  if (!res.ok || res.data?.error) myTools.note = { text: res.data?.error || `The inbox answered ${res.status}`, err: true };
  else if (done) myTools.note = { text: done };
  if (res.ok) await loadMyTools(dlg, false);
  else renderMyTools(dlg);
  return res;
}

async function myToolsClick(dlg, e) {
  const el = e.target.closest('[data-mt]');
  if (!el || el.disabled) return;
  const act = el.dataset.mt;
  if (act === 'close') { dlg.close(); return; }
  if (act === 'add' || act === 'cancel') {
    myTools.adding = act === 'add';
    myTools.draft = null;
    myTools.note = null;
    renderMyTools(dlg);
    return;
  }
  const s = myTools.data?.servers.find((x) => String(x.id) === el.dataset.id);
  if (act === 'gh-off') {
    if (!await confirmInPage('Disconnect your GitHub account?', 'Agents lose it in every thread you granted it to, and GitHub forgets that you authorized the app.', null, 'Disconnect', true)) return;
    await myToolsCall(dlg, 'POST', '/api/me/github/disconnect', {}, 'GitHub is disconnected.');
  } else if (act === 'toggle' && s) {
    await myToolsCall(dlg, 'PUT', '/api/me/mcp', { id: s.id, enabled: !s.enabled }, `${s.name} is ${s.enabled ? 'off' : 'on'}.`);
  } else if (act === 'check' && s) {
    await myToolsCall(dlg, 'POST', '/api/me/mcp/check', { id: s.id }, `Checked ${s.name}.`);
  } else if (act === 'sign' && s) {
    const res = await myToolsCall(dlg, 'POST', '/api/me/mcp/oauth/start', { id: s.id, thread: state.open || null });
    if (res?.ok && res.data.authorizationUrl) location.href = res.data.authorizationUrl;
  } else if (act === 'signout' && s) {
    await myToolsCall(dlg, 'POST', '/api/me/mcp/oauth/disconnect', { id: s.id }, `Signed out of ${s.name}.`);
  } else if (act === 'remove' && s) {
    if (!await confirmInPage(`Remove ${s.name}?`, 'Agents lose it in every thread you granted it to.', null, 'Remove', true)) return;
    await myToolsCall(dlg, 'DELETE', '/api/me/mcp', { id: s.id }, `${s.name} is removed.`);
  }
}

async function myToolsSubmit(dlg, e) {
  const form = e.target.closest('.mt-add');
  if (!form) return;
  e.preventDefault();
  const f = form.elements;
  const body = {
    name: f.name.value.trim(), url: f.url.value.trim(), description: f.description.value.trim(), auth: f.auth.value,
  };
  if (body.auth !== 'oauth' && f.value.value.trim()) body.headers = [{ name: f.header.value.trim(), value: f.value.value }];
  // What was typed stays while it saves, and when it is refused.
  myTools.draft = { ...body, header: f.header.value };
  const res = await myToolsCall(dlg, 'POST', '/api/me/mcp', body, `Added ${body.name}.`);
  const added = res?.ok && !res.data?.error && res.data.server;
  if (!added) return;
  myTools.adding = false;
  myTools.draft = null;
  if (added.auth !== 'oauth') { renderMyTools(dlg); return; }
  // Signed in at once: agents can use it only then.
  const go = await myToolsCall(dlg, 'POST', '/api/me/mcp/oauth/start', { id: added.id, thread: state.open || null });
  if (go?.ok && go.data.authorizationUrl) location.href = go.data.authorizationUrl;
}

/** Opens your tools; `note` is what to say first (`{ text, err }`). */
function openMyTools(note = null) {
  if (state.as) return;
  $('menu')?.hidePopover?.();
  myTools.note = note;
  myTools.adding = false;
  myTools.draft = null;
  let dlg = document.querySelector('dialog.mytools[open]');
  if (!dlg) {
    dlg = toNode(`<dialog class="confirm mytools" aria-labelledby="mytools-title">
      <div class="top"><h2 id="mytools-title">Your tools for agents</h2><button type="button" class="close" data-mt="close" aria-label="Close" title="Close (Esc)"><span class="s2-cross" aria-hidden="true"></span></button></div>
      <div class="mt-body"></div></dialog>`);
    dlg.addEventListener('click', (e) => myToolsClick(dlg, e));
    dlg.addEventListener('submit', (e) => myToolsSubmit(dlg, e));
    dlg.addEventListener('close', () => Dialog.remove(dlg));
    document.body.append(dlg);
    dlg.showModal();
  }
  loadMyTools(dlg);
}

/** What the address said, back from GitHub or a server's sign-in (`#tools=`): said, and shown. */
function myToolsAsked() {
  const what = TOOLS_ASKED.get('tools');
  if (!what || state.as) return;
  if (what === 'github') openMyTools({ text: `GitHub is connected as ${TOOLS_ASKED.get('login') || 'you'}. Grant it on the agent's card when it asks.` });
  else if (what === 'connected') openMyTools({ text: `Signed in to ${TOOLS_ASKED.get('server') || 'your server'}.` });
  else if (what === 'error') openMyTools({ text: TOOLS_ASKED.get('error') || 'That did not work.', err: true });
}

function wireMyTools() {
  $('myTools').onclick = () => openMyTools();
  myToolsAsked();
}

/** The user menu's switch between the simple personal view and the expert view. */
function renderExpert() {
  $('expertBox').hidden = Boolean(state.as) || !state.settings;
  $('expertView').setAttribute('aria-checked', String(expertOn()));
}
function wireExpert() {
  $('expertView').onclick = () => saveSettings({ expert: !expertOn() });
  renderExpert();
}

// ---------------------------------------------------------------- the agent posting itself
// After the third of the agent's drafts you sent in a channel, the inbox asks whether it may post
// its replies there itself (`postingOffer` of POST /api/post, src/postoffer.js): only the team's
// managers and the admin team, where the channel's Post messages switch is off. Yes switches the
// channel on (PUT /api/kb/tools, as a team's tools do); Keep drafts is kept (`postingDeclined`), and
// the inbox does not ask there again. A note that went otherwise (the next one) asks next time.

function offerPosting(key, offer) {
  if (state.as || state.settings?.postingDeclined?.includes(offer.channel)) return;
  const t = threadRow(key);
  const where = t?.channel_id === offer.channel ? channelLabel(t) : 'this channel';
  toast(`You sent ${offer.sent} agent drafts in ${where}. Let the agent post replies there as the bot?`, {
    label: 'Allow posting', run: () => allowPosting(key, offer, where),
  }, { stay: true, dismiss: { label: 'Keep drafts', run: () => saveSettings({ postingDeclined: [offer.channel] }) } });
}

async function allowPosting(key, offer, where) {
  const res = await request('PUT', '/api/kb/tools', { tool: 'post_message', channel: offer.channel, enabled: true })
    .catch((e) => ({ ok: false, data: { error: e.message } }));
  if (!res.ok) { toast(`Could not let the agent post: ${res.data.error || res.status}`); return; }
  const href = agentHref(key);
  toast(`The agent now posts replies in ${where}.`, href ? { label: 'Agent settings', href } : null);
  if (state.open === key) openThread(key, { live: true });
}

/** Asks the browser to allow notifications (only on a click). True if they are allowed. */
async function askToNotify({ welcome = true } = {}) {
  if (!canNotify()) { toast('This browser does not show notifications.'); return false; }
  const before = Notification.permission;
  if (before === 'default') await Notification.requestPermission().catch(() => {});
  renderNotify();
  if (Notification.permission === 'denied') toast('Notifications are blocked for this site.', { label: 'How to allow them', run: () => openNotifyHelp('blocked') });
  const ok = Notification.permission === 'granted';
  // Just allowed: say so with one (and ask whether it showed).
  if (ok && before === 'default' && welcome) welcomeNote(true);
  return ok;
}

/** The bell above the list: on, for the view on screen with its filters, or off again. */
async function toggleBell() {
  if (state.as) return;
  const bell = currentBell();
  const bells = state.settings.bells || [];
  if (bellOn()) {
    if (await saveSettings({ bells: bells.filter((b) => bellKey(b) !== bellKey(bell)) })) toast(`No more notifications for ${bellLabel(bell)}.`);
    return;
  }
  if (bells.length >= 20) { toast('You can notify for up to 20 views. Turn one off in the menu first.'); return; }
  const unasked = canNotify() && Notification.permission === 'default';
  const ok = await askToNotify({ welcome: false });
  if (await saveSettings({ bells: [...bells, bell] })) {
    // Just allowed: the welcome's toast, which asks whether it showed, says it instead.
    if (ok && unasked && await welcomeNote(true)) return;
    toast(`${ok ? 'You get a notification' : 'Once this browser allows notifications, you get one'} when a thread in ${bellLabel(bell)} gets a new message.`);
  }
}

/** The notifications section of the user menu. */
function renderNotify() {
  const box = $('notifyBox');
  box.hidden = Boolean(state.as);
  if (box.hidden) return;
  const s = state.settings;
  $('notifyMentions').setAttribute('aria-checked', String(Boolean(s.mentions)));
  $('notifyThreads').setAttribute('aria-checked', String(Boolean(s.threads)));
  $('bells').innerHTML = (s.bells || []).map((b, i) => `<div class="bell">${BELL}<a href="${esc(bellHref(b))}" title="${esc(bellLabel(b))}">${esc(bellLabel(b))}</a><button type="button" data-unbell="${i}" title="Turn off notifications for this view" aria-label="Turn off notifications for ${esc(bellLabel(b))}">✕</button></div>`).join('');
  const perm = canNotify() ? Notification.permission : 'unsupported';
  const wanted = s.mentions || s.threads || s.bells?.length;
  $('notifyHint').textContent = {
    unsupported: 'This browser does not show notifications.',
    denied: 'Blocked. Allow notifications in this site\'s settings.',
    default: wanted ? 'Not allowed in this browser yet.' : '',
    granted: '',
  }[perm] || '';
  if (perm === 'granted') $('notifyHint').textContent = 'While the inbox is open.';
  $('notifyAllow').hidden = perm !== 'default';
  // The troubleshooter: a test once they are allowed, how to allow them while they are not.
  $('notifyTest').hidden = perm !== 'granted';
  $('notifyFix').hidden = !['denied', 'unsupported'].includes(perm);
  $('notifyFix').textContent = perm === 'denied' ? 'How to allow them again' : 'How to get them';
  $('notifySound').setAttribute('aria-checked', String(soundOn()));
}
function wireNotify() {
  // Allowed just now: the welcome once the switch is saved, as it may be the only one on.
  const toggle = (key) => async () => {
    const on = !state.settings[key];
    const unasked = on && canNotify() && Notification.permission === 'default';
    const ok = on && await askToNotify({ welcome: false });
    if (await saveSettings({ [key]: on }) && ok && unasked) welcomeNote(true);
  };
  $('notifyMentions').onclick = toggle('mentions');
  $('notifyThreads').onclick = toggle('threads');
  $('notifyAllow').onclick = () => askToNotify();
  $('notifyTest').onclick = () => sendTestNote();
  $('notifyFix').onclick = () => openNotifyHelp();
  $('notifySound').onclick = () => {
    localStorage.setItem(SOUND_KEY, soundOn() ? 'off' : 'on');
    renderNotify();
    unlockAudio();
    playChime();
  };
  for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, unlockAudio, { capture: true, passive: true });
  $('bells').onclick = (e) => {
    const x = e.target.closest('[data-unbell]');
    if (!x) return;
    const bells = [...state.settings.bells];
    bells.splice(Number(x.dataset.unbell), 1);
    saveSettings({ bells });
  };
  // A click on a notification, in an inbox already open: it opens the thread here.
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'opspile:open') openFromNote(e.data.url, e.data.views); });
    navigator.serviceWorker.startMessages?.();
  }
  // A link to the inbox opened in the installed app (ui/app.js, Launch): its thread here, at
  // its message, as a notification's click; the other pages' links load.
  Launch.take = (url) => {
    const u = new URL(url, location.href);
    if (u.origin !== location.origin || !Address.isInbox(u.pathname)) return false;
    openFromNote(u.href);
    return true;
  };
  renderNotify();
  // #notify=help opens the troubleshooter; #notify=seen is a click on its test (or the
  // welcome) when no inbox was open.
  if (NOTIFY_ASKED === 'seen') testSeen();
  else if (NOTIFY_ASKED) openNotifyHelp();
  else welcomeNote();
  // The tour asks first (wireTour); this asks once it is over, or on the next load.
  if (!tourDue()) askNotifyOnce();
}

/**
 * Mentions and your threads notify unless turned off, once the browser allows it: asked for
 * once, on a click.
 */
function askNotifyOnce() {
  if (!state.as && (state.settings.mentions || state.settings.threads) && canNotify()
    && Notification.permission === 'default' && !localStorage.getItem('opspile.notify.asked')) {
    localStorage.setItem('opspile.notify.asked', '1');
    toast('Get a notification when someone mentions you or writes in your threads?', { label: 'Allow', run: askToNotify });
  }
}

// ---------------------------------------------------------------- the tour
// Someone new is offered a tour of the inbox (ui/tour.js), once: a toast, after the inbox is on
// screen. Taking it, or No thanks, is kept (the `toured` setting), so it is not offered again on
// any device; your menu's Show me around, and /inbox/@me#tour, start it again. Not offered while
// viewing as someone, whose settings are not yours.

/** Whether the address asked for the tour (`#tour`), as the page was loaded. */
const TOUR_ASKED = Address.fragmentOf(location.href).has('tour');
const tourDue = () => !state.as && state.settings?.toured === false;
let touring = null;

/** The tour's stops, for the inbox on screen. */
function tourStops() {
  return Tour.steps({
    teams: (state.teams || []).length,
    simple: simple(),
    bell: !state.as,
    follow: Follow.ready(),
    empty: Boolean(document.querySelector('#threads .getstarted')),
    pages: [...document.querySelectorAll('#pages a[data-page]')].map((a) => a.dataset.page),
    key: keyLabel,
  });
}

function showAround() {
  if (touring || document.querySelector('dialog[open]')) return;
  $('menu')?.hidePopover?.();
  document.querySelectorAll('.toast:not(.leaving)').forEach(toastOut);
  if (tourDue()) saveSettings({ toured: true });
  touring = Tour.run(tourStops(), {
    onEnd: (how) => {
      touring = null;
      if (how === 'skip') toast('The tour is in your menu, under Show me around.');
      else askNotifyOnce();
    },
  });
}

function wireTour() {
  $('tourAgain').onclick = showAround;
  if (TOUR_ASKED) { showAround(); return; }
  // A toast already on screen (an account just connected) goes first: the tour asks next time.
  if (!tourDue() || document.querySelector('.toast:not(.leaving), dialog[open]')) return;
  toast('New here? Take a quick tour of the inbox.', { label: 'Show me around', run: showAround }, {
    stay: true, dismiss: { label: 'No thanks', run: () => saveSettings({ toured: true }) },
  });
}

/** The teams whose rooms the notifications need: all of yours for mentions, threads, Personal. */
function notifyTeams() {
  if (state.as || !state.settings) return [];
  const all = state.rooms || [];
  const bells = state.settings.bells || [];
  if (state.settings.mentions || state.settings.threads
    || bells.some((b) => b.view === PERSONAL_VIEW)) return all;
  return all.filter((slug) => bells.some((b) => b.view === slug));
}

const noteUrl = (scope, thread) => Address.threadHref({
  team: scope === PERSONAL_VIEW ? null : scope, thread, org: orgOfThread(thread),
});
const yourView = (v) => v === PERSONAL_VIEW || (state.teams || []).some((t) => t.slug === v);
/** Whether the inbox on screen has thread `key` (an entry, or a member of one) loaded. */
const loadedHere = (key) => (state.data?.threads || []).some((t) => (t.thread === key
  || t.members?.some((m) => m.thread === key)) && (!personal() || t.kind !== 'alert'));
/**
 * The view a notification opens its thread in. `views`: the views that can show it (`~personal`
 * or a team's slug), the closest first. The view on screen, with its filters, if it is one of
 * them or has the thread loaded: a click keeps you where you are. Else the first of them that
 * is yours; none: the view on screen still.
 */
function noteView(views, key) {
  const here = scopeKey();
  if ((views || []).includes(here) || loadedHere(key)) return here;
  return (views || []).find(yourView) || here;
}
/**
 * The notifications' sound: /notify.mp3 (src/sound.js), which the page plays, as browsers do
 * not play a notification's own (macOS plays Chrome's only now and then), so the notifications
 * themselves are silent. Per device (localStorage `opspile.notify.sound`), off unless turned on:
 * a chime that macOS cannot mute, as it can a notification's own sound, is for who asked for it.
 * Browsers only let a page play sound once it was clicked or typed in: the audio starts on the
 * first click, and a page not clicked since it was loaded stays silent. Inboxes open in several
 * tabs play it once (a lock held for a moment). A short tone, if the sound does not load.
 */
const SOUND_KEY = 'opspile.notify.sound';
const soundOn = () => localStorage.getItem(SOUND_KEY) === 'on';
let audio = null;
let chime = null;
function unlockAudio() {
  if (!audio && window.AudioContext) {
    audio = new AudioContext();
    chime = fetch('/notify.mp3', { redirect: 'error' })
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(r.status))))
      .then((b) => audio.decodeAudioData(b))
      .catch(() => null);
  }
  if (audio?.state === 'suspended') audio.resume().catch(() => {});
}
/** Two soft tones, a fifth apart: the sound when /notify.mp3 did not load. */
function fallbackTone(t) {
  [[880, 0], [1320, 0.12]].forEach(([f, d]) => {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = 'triangle';
    osc.frequency.value = f;
    gain.gain.setValueAtTime(0, t + d);
    gain.gain.linearRampToValueAtTime(0.4, t + d + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.001, t + d + 0.9);
    osc.connect(gain).connect(audio.destination);
    osc.start(t + d);
    osc.stop(t + d + 0.95);
  });
}
function playChime({ always = false } = {}) {
  if (!audio || !(always || soundOn())) return;
  const run = async () => {
    if (audio.state === 'suspended') await audio.resume().catch(() => {});
    const buffer = await chime;
    const t = audio.currentTime + 0.02;
    if (!buffer) { fallbackTone(t); return; }
    const src = audio.createBufferSource();
    src.buffer = buffer;
    src.connect(audio.destination);
    src.start(t);
  };
  if (!navigator.locks) { run(); return; }
  navigator.locks.request('opspile:chime', { ifAvailable: true }, async (lock) => {
    if (!lock) return;
    run();
    await new Promise((r) => { setTimeout(r, 1500); });
  }).catch(() => {});
}

// ---------------------------------------------------------------- the troubleshooter
// A page sees whether the browser allows notifications, not whether the system shows them: a
// Mac keeps a banner off (System Settings, a Focus) while Chrome says "granted". So the user
// menu sends a test, with the chime, and asks whether a banner showed; if not, the dialog walks
// through the system's settings (ui/notifyhelp.js says each step). While the browser blocks
// them, the menu says how to allow them again. The first time the browser allows them, and
// once on a device for a tab and once for the installed app, the inbox sends "Notifications are
// on" and asks with a toast whether it showed. Not while viewing as someone else.

/** Where a click on the test (or the welcome) goes: the inbox, which then knows it showed. */
const TEST_URL = Address.inboxHref({ hash: { notify: 'seen' } });
const WELCOMED_KEY = 'opspile.notify.welcomed';
// What the address asked of the troubleshooter (`#notify=`), as the page was loaded: the
// address is the view's (toUrl) once the inbox is on screen.
const NOTIFY_ASKED = Address.fragmentOf(location.href).get('notify');
const permission = () => (canNotify() ? Notification.permission : 'unsupported');

/**
 * Shows a notification through the service worker, so that a click on it opens `opts.data.url`
 * (src/pwa.js), else as the page's own. Throws if the browser does not take it.
 */
async function deliverNote(title, opts) {
  let refused = null;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) { await reg.showNotification(title, opts); return; }
  } catch (e) {
    refused = e; // no service worker, or it refused: a plain one, below
  }
  let n;
  try {
    // Buttons are the service worker's only: a page's own notification with them is refused.
    const own = { ...opts };
    delete own.actions;
    n = new Notification(title, own);
  } catch (e) {
    // Where only the service worker may show them (Android), its reason is the one to tell.
    throw refused || e;
  }
  n.onclick = () => { window.focus(); n.close(); openFromNote(opts.data.url, opts.data.views); };
}

/** The troubleshooter's dialog at step `name` (the browser's permission's, without). */
function openNotifyHelp(name, extra = {}) {
  if (state.as) return null;
  $('menu')?.hidePopover?.();
  let dlg = document.querySelector('dialog.notifyhelp[open]');
  if (!dlg) {
    dlg = toNode(`<dialog class="confirm notifyhelp" aria-labelledby="notifyhelp-title"><form method="dialog">
      <div class="top"><h2 id="notifyhelp-title"></h2><button class="close" aria-label="Close" title="Close (Esc)"><span class="s2-cross" aria-hidden="true"></span></button></div>
      <div class="nh-body"></div></form></dialog>`);
    dlg.addEventListener('click', (e) => {
      const act = e.target.closest('[data-nh]')?.dataset.nh;
      if (act) notifyHelpAct(dlg, act);
    });
    dlg.addEventListener('close', () => Dialog.remove(dlg));
    document.body.append(dlg);
    dlg.showModal();
  }
  showHelpStep(dlg, name || NotifyHelp.first(permission()), extra);
  return dlg;
}
function showHelpStep(dlg, name, extra = {}) {
  const { title, html } = NotifyHelp.step(name, { where: NotifyHelp.where(), origin: location.origin, ...extra });
  dlg.dataset.step = name;
  dlg.querySelector('h2').textContent = title;
  const body = dlg.querySelector('.nh-body');
  body.innerHTML = html;
  body.scrollTop = 0;
  body.querySelector('.apply .send')?.focus();
}
async function notifyHelpAct(dlg, act) {
  if (act === 'send') await sendTestNote();
  else if (act === 'yes') showHelpStep(dlg, 'works');
  else if (act === 'no') showHelpStep(dlg, 'hidden');
  else if (act === 'reload') location.reload();
  else if (act === 'allow') {
    // Allowed: the test is the welcome here.
    if (await askToNotify({ welcome: false })) await sendTestNote(); else showHelpStep(dlg, NotifyHelp.first(permission()));
  }
}

/**
 * The menu's test: a notification, as the inbox shows them, and the chime (even with "Play a
 * sound" off: hearing it, with no banner, says the system hid the banner). Then the dialog asks.
 */
async function sendTestNote() {
  if (state.as) return;
  if (!allowed()) { openNotifyHelp(); return; }
  unlockAudio();
  try {
    await deliverNote('Test notification', {
      body: 'If you see this, the inbox\'s notifications show on this device.',
      tag: 'opspile:test',
      renotify: true,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      silent: true,
      data: { url: TEST_URL },
    });
  } catch (e) {
    openNotifyHelp('failed', { error: e.message });
    return;
  }
  // A test says what the welcome would: none on this device's next load.
  markWelcomed();
  playChime({ always: true });
  openNotifyHelp('sent', { sound: Boolean(audio) });
}

/** A click on the test (or the welcome): it showed. */
function testSeen() {
  window.focus();
  const dlg = document.querySelector('dialog.notifyhelp[open]');
  if (dlg) showHelpStep(dlg, 'works');
  else if (!state.as) toast('That was the test: notifications show on this device.');
}

/** This device's inbox in a tab (`tab`) or as the installed app (`app`), for the welcome. */
const noteContext = () => (NotifyHelp.where().app ? 'app' : 'tab');
function welcomedIn() {
  try {
    const v = JSON.parse(localStorage.getItem(WELCOMED_KEY));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function markWelcomed() {
  const seen = welcomedIn();
  if (!seen.includes(noteContext())) localStorage.setItem(WELCOMED_KEY, JSON.stringify([...seen, noteContext()]));
}
/**
 * "Notifications are on", as Slack says it: `justAllowed` when the browser has just allowed them,
 * else once on this device in a tab and once as the installed app (which has the tab's
 * permission, so it never asks), and only while some notification is on. A page cannot tell
 * whether its banner showed, so a toast asks, and its button opens the troubleshooter. True if
 * it was sent.
 */
async function welcomeNote(justAllowed = false) {
  const s = state.settings;
  if (!notifying() || !(s?.mentions || s?.threads || s?.bells?.length)) return false;
  if (!justAllowed && welcomedIn().includes(noteContext())) return false;
  markWelcomed();
  try {
    await deliverNote('Notifications are on', {
      body: 'This is how the inbox tells you of new messages while it is open.',
      tag: 'opspile:welcome',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      silent: true,
      data: { url: TEST_URL },
    });
  } catch {
    return false;
  }
  playChime();
  toast('Notifications are on. Didn\'t see the test notification?', { label: 'Fix it', run: () => openNotifyHelp('hidden') }, { stay: true });
  return true;
}
/**
 * A notification's picture: the author's avatar, round, as the inbox shows it (initials on
 * their hue underneath, the picture on top), as a PNG data URL. A picture that does not allow
 * drawing (no CORS) is used as it is, square; none, or one that does not load: the initials.
 */
async function noteFace(name, url) {
  const S = 192;
  const load = (cors) => new Promise((resolve) => {
    const img = new Image();
    if (cors) img.crossOrigin = 'anonymous';
    img.referrerPolicy = 'no-referrer';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
  const pic = url ? await load(true) : null;
  if (url && !pic && await load(false)) return url;
  try {
    const c = document.createElement('canvas');
    c.width = S; c.height = S;
    const g = c.getContext('2d');
    g.beginPath(); g.arc(S / 2, S / 2, S / 2, 0, Math.PI * 2); g.clip();
    if (pic) {
      // Cover the circle, as object-fit: cover does.
      const k = Math.max(S / pic.naturalWidth, S / pic.naturalHeight);
      const w = pic.naturalWidth * k; const h = pic.naturalHeight * k;
      g.drawImage(pic, (S - w) / 2, (S - h) / 2, w, h);
    } else {
      g.fillStyle = hue(name);
      g.fillRect(0, 0, S, S);
      g.fillStyle = 'white';
      g.font = `600 ${S * 0.4}px adobe-clean, system-ui, sans-serif`;
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(initials(name), S / 2, S / 2 + S * 0.02);
    }
    return c.toDataURL('image/png');
  } catch {
    return '/icon-192.png';
  }
}
/**
 * Shows one, unless the thread is on screen in a focused window or this message was shown.
 * `author` and `avatar`: who wrote it, whose face is its picture. A newer message in a thread
 * replaces the thread's notification, and alerts again (`renotify`). `origin`: the thread an
 * agent's question comes from on its platform (`{ source, permalink }`), which a button of the
 * notification opens there ("Open in Slack", src/pwa.js), beside the click that opens it here.
 */
async function showNote({
  thread, at, title, body, views, author, avatar: face, origin = null,
}) {
  const id = `${thread}@${at}`;
  if (!notifying() || watch.noted.has(id)) return;
  if (document.hasFocus() && document.visibilityState === 'visible' && state.open === thread) return;
  watch.noted.add(id);
  // The address is the view on screen, when it can show the thread, else the closest: what a new
  // window opens. A click in an inbox open decides afresh, from `views` (openFromNote).
  const url = noteUrl(noteView(views, thread), thread);
  const there = origin && PLATFORM[origin.source] && /^https:\/\//.test(origin.permalink || '') ? origin : null;
  const opts = {
    body,
    tag: `opspile:${thread}`,
    renotify: true,
    icon: author ? await noteFace(author, face) : '/icon-192.png',
    badge: '/icon-192.png',
    timestamp: Date.parse(at) || Date.now(),
    silent: true,
    ...(there ? { actions: [{ action: 'platform', title: `Open in ${PLATFORM[there.source]}` }] } : {}),
    data: { url, views, ...(there ? { platform: there.permalink } : {}) },
  };
  playChime();
  await deliverNote(title, opts);
}
/**
 * A click on a notification, in this inbox: its thread, in the view on screen if that can show
 * it, else in the closest that can (noteView). `views`: as the notification was shown with; a
 * notification without them names one view, in its address.
 */
async function openFromNote(url, views) {
  // Its address (src/address.js; one from before too): the view, the thread and its message.
  const at = Address.readInbox(new URL(url, location.href));
  if (!at) return;
  if (at.hash.get('notify') === 'seen') { testSeen(); return; }
  const key = at.thread;
  const asked = at.team || PERSONAL_VIEW;
  const view = noteView(Array.isArray(views) ? views : [asked], key);
  if (!yourView(view)) return;
  window.focus();
  if (view !== scopeKey()) await switchView(view === PERSONAL_VIEW ? null : view);
  const msg = at.hash.get('m');
  if (key && msg) openMessage(key, msg, { linked: true });
  else if (key) openThread(key);
}

/** Text for a notification: emoji as characters, without markup, on one line, clipped. */
const clipNote = (s, n = 160) => {
  const v = String(s || '').replace(EMOJI_CODE, (m, name) => emojiByName(name) || m)
    .replace(/<@[^>]+>/g, '@…').replace(/[*_~`>#]/g, '').replace(/\s+/g, ' ').trim();
  return v.length > n ? `${v.slice(0, n - 1)}…` : v;
};
/**
 * A notification's text, the same for every kind: who wrote, for which customer (`title`), then
 * what they wrote, and in which thread (`body`).
 */
function noteText({
  author, org, text, thread,
}) {
  return {
    title: [author || 'Someone', org].filter(Boolean).join(', '),
    body: [text ? clipNote(text, 140) : 'New message', `↳ ${clipNote(thread || '(no text)', 70)}`].join('\n'),
  };
}
/** A message that mentions you, or else is in a thread of yours: who wrote what, in which thread. */
async function noteMessage(ev, team) {
  const me = state.me.id;
  const atMe = state.settings?.mentions && ev.mentions?.includes(me);
  const mine = state.settings?.threads && ev.involved?.includes(me);
  if (!(atMe || mine) || !notifying() || ev.by === me) return;
  const known = state.data?.threads.find((t) => t.thread === ev.thread || t.members?.some((m) => m.thread === ev.thread));
  let data = null;
  try { data = await get(`/api/thread?thread=${encodeURIComponent(ev.thread)}&team=${encodeURIComponent(team)}`); } catch { /* the title is enough */ }
  const msg = data?.messages?.findLast((m) => m.at === ev.at) || data?.messages?.at(-1);
  const th = data?.thread || known;
  const author = ev.author || msg?.author?.name;
  showNote({
    thread: known?.thread || ev.thread,
    at: ev.at,
    ...noteText({
      author: atMe ? `${author || 'Someone'} mentioned you` : author,
      org: th && orgName(th),
      text: msg?.body && plain(msg.body),
      thread: th?.title || 'a thread',
    }),
    author: author || '?',
    avatar: msg?.avatar || th?.participants?.find((p) => p.name === author)?.avatar,
    views: noteViews(th, [team, ...(data?.thread?.teams || [])]),
  });
}
/**
 * The views that can show thread `th` of a message that notified you, the closest first:
 * Personal, which has the threads you posted or were mentioned in but not alerts, then the
 * inboxes of yours among `teams` (the room's, and the others it is in: shared, followed). A room
 * that is not one of your teams' (you are on none): the thread is in Personal.
 */
function noteViews(th, teams) {
  const yours = [...new Set(teams)].filter((v) => v && v !== PERSONAL_VIEW && yourView(v));
  return th?.kind === 'alert' && yours.length ? yours : [PERSONAL_VIEW, ...yours];
}

/**
 * Whether thread `t` of inbox `data` is in bell `b`'s view. The facets work on the inbox on
 * screen (`state`): it is swapped for the bell's for the moment of the check, which is
 * synchronous, so nothing on screen sees it.
 */
function inBell(b, data, t) {
  const keys = ['data', 'sort', 'team', 'sel', 'not', 'unread', 'show', 'list', 'coPeople'];
  const saved = Object.fromEntries(keys.map((k) => [k, state[k]]));
  const savedPass = pass;
  const sets = (o) => Object.fromEntries(Object.entries(o).map(([id, vs]) => [id, new Set(vs)]));
  try {
    pass = null;
    Object.assign(state, {
      data,
      sort: b.view === PERSONAL_VIEW ? 'personal' : 'team',
      team: b.view === PERSONAL_VIEW ? state.team : b.view,
      sel: sets(b.sel),
      not: sets(b.not),
      unread: false,
      show: 'recent',
      list: newList(),
    });
    state.coPeople = coParticipants();
    return inPass(() => passes(t));
  } finally {
    Object.assign(state, saved);
    pass = savedPass;
  }
}
/**
 * An inbox (`scope`: a team's slug, or `~personal`) as it is now: its threads with a message
 * since it was last looked at (or since the page was loaded) that you have not read, and that
 * are in one of its bells' views, notify.
 */
function checkBells(scope, data) {
  const bells = (state.settings?.bells || []).filter((b) => b.view === scope);
  const known = watch.known.get(scope) || new Map();
  watch.known.set(scope, known);
  for (const t of data.threads || []) {
    const at = lastOf(t);
    const was = known.get(t.thread) || watch.since;
    if (at) known.set(t.thread, at > was ? at : was);
    if (!at || at <= was || !t.unread || !bells.length || state.as) continue;
    const b = bells.find((x) => inBell(x, data, t));
    if (!b) continue;
    const p = preview(t);
    const author = p?.who || t.last_author;
    showNote({
      thread: t.thread,
      at,
      ...noteText({
        author, org: orgName(t), text: p?.text, thread: t.title,
      }),
      author: author || orgName(t) || '?',
      avatar: (t.participants || []).find((x) => x.name === author)?.avatar,
      // The bell's view, then the inbox of the team it is filed under, if it is yours.
      views: [...new Set([scope, ...(t.team && yourView(t.team) ? [t.team] : [])])],
      // An agent's question: the thread it comes from, on its platform.
      origin: t.request?.origin || null,
    });
  }
}
/** A room announced activity: the bells on inboxes that are not on screen look again, soon. */
function bellsSoon(team) {
  if (state.as) return;
  const scopes = new Set((state.settings?.bells || []).map((b) => b.view)
    .filter((v) => v === team || (v === PERSONAL_VIEW && (state.rooms || []).includes(team))));
  for (const scope of scopes) {
    // The inbox on screen reloads on its own (reloadSoon), and is checked then.
    if (scope === scopeKey()) continue;
    clearTimeout(watch.timers.get(scope));
    watch.timers.set(scope, setTimeout(async () => {
      watch.timers.delete(scope);
      const url = scope === PERSONAL_VIEW ? '/api/inbox?view=personal' : `/api/inbox?team=${encodeURIComponent(scope)}`;
      const data = await get(url).catch(() => null);
      if (data && !state.as) checkBells(scope, data);
    }, 1500));
  }
}
/** Activity a room announced, for the notifications. */
function noteEvent(ev, team) {
  if (ev.type !== 'thread' || state.as) return;
  noteMessage(ev, team);
  bellsSoon(team);
}

/** Unread only, on or off: a new list (see syncList), which keeps the open thread. */
function setUnread(on) {
  state.unread = on;
}

// ---------------------------------------------------------------- filters per view
/*
 * Each view (a team's inbox, the personal view) has filters of its own, not those of the view
 * before it: switching views keeps the filters of the one left, by its scopeKey, and brings back
 * those of the one opened, as they were left in this tab (sessionStorage, so a reload keeps
 * them), or the default's (conversations only) for a view not opened yet. The address has the
 * filters of the view on screen (toUrl), so Back, a reload and a link with filters set them
 * (`filters=none`: none); an address without any (a thread's link, a notification's) brings back
 * the view's own. Mentions, the personal view's switch, is one of its filters; unread only is not
 * a filter of one view, and goes along.
 */
const VIEW_FILTERS_KEY = 'opspile.viewfilters';
const PERSONAL_SHOW_KEY = 'opspile.personalshow';
const lastShow = () => {
  try {
    const kept = localStorage.getItem(PERSONAL_SHOW_KEY);
    return ['you', 'recent', 'hand'].includes(kept) ? kept : 'recent';
  } catch { return 'recent'; }
};
const defaultFilters = () => ({ sel: { type: new Set(['conversation']) }, not: {}, show: lastShow() });
/** The personal view's pick (`show`: 'you', 'recent' or 'hand'), made by the viewer: kept for the next visit. */
function pickShow(show) {
  try { localStorage.setItem(PERSONAL_SHOW_KEY, show); } catch { /* storage is off */ }
  if (show === state.show) return;
  state.show = show;
  render();
  toUrl();
}
/** Switches to a view segment (a click, or a shortcut). */
function pickView(view) {
  if (view.getAttribute('aria-checked') === 'true') state.list.key = null;
  return switchView(view.dataset.view || null, { allKinds: endTeam(view) });
}
const storedFilters = () => {
  try { return JSON.parse(sessionStorage.getItem(VIEW_FILTERS_KEY) || '{}') || {}; } catch { return {}; }
};
const plainSets = (sets) => Object.fromEntries(Object.entries(sets || {})
  .filter(([, set]) => set?.size).map(([id, set]) => [id, [...set]]));
const toSets = (o) => Object.fromEntries(Object.entries(o || {})
  .filter(([, vs]) => Array.isArray(vs) && vs.length).map(([id, vs]) => [id, new Set(vs.map(String))]));
/** Keeps the filters on screen as those of view `scope` (scopeKey's), in this tab. */
function keepFilters(scope = scopeKey()) {
  if (!scope) return;
  const all = storedFilters();
  all[scope] = { sel: plainSets(state.sel), not: plainSets(state.not), show: state.show };
  try { sessionStorage.setItem(VIEW_FILTERS_KEY, JSON.stringify(all)); } catch { /* storage is off */ }
}
/** Puts the filters of the view on screen in place: as it was left, or the default's. */
function viewFiltersBack() {
  const kept = storedFilters()[scopeKey()];
  Object.assign(state, kept && typeof kept === 'object'
    ? { sel: toSets(kept.sel), not: toSets(kept.not), show: kept.show || (kept.mentions === true ? 'you' : 'recent') }
    : defaultFilters());
}

// ---------------------------------------------------------------- URL state
/*
 * The address (src/address.js; README, "Addresses"): the view and the thread open in it in the
 * path, `/inbox/@me` or `/inbox/@<team>`, then the thread's platform, its customer (`-` until
 * the inbox knows it: toUrl writes it in once it does) and the rest of its key; the filters, the
 * search and whom you view as in the query; in the fragment, where the open thread is read
 * (`#m=<message>&at=<message>`, see "where the thread is read") or the new conversation being
 * written (`#compose`). What the fragment asks for once (`#tour`, `#notify=`) is done as the page
 * opens it, and gone from the address then.
 */
/**
 * The customer of thread `key` (an entry, or a member of one), as the inbox knows it; else as the
 * address on screen names it for that thread (a link's, before the thread is loaded); else null.
 */
function orgOfThread(key) {
  if (!key) return null;
  const has = (t) => t.thread === key || t.members?.some((m) => m.thread === key);
  const t = (state.data?.threads || []).find(has) || (state.search.data?.threads || []).find(has)
    || state.cache.get(key)?.data?.thread;
  if (t?.org) return t.org;
  const here = Address.readInbox(location.href);
  return here?.thread === key ? here.org : null;
}
/** Filters `sel` and `not` (by card, values as a Set or a list) and mentions, as the query has them. */
function filterQuery(sel = {}, not = {}, show = 'recent') {
  const q = [];
  for (const [id, vs] of Object.entries(sel || {})) if (vs && [...vs].length) q.push([`f.${id}`, [...vs].join('|')]);
  for (const [id, vs] of Object.entries(not || {})) if (vs && [...vs].length) q.push([`not.${id}`, [...vs].join('|')]);
  if (show === 'you') q.push(['mentions', '1']);
  if (show === 'hand') q.push(['hand', '1']);
  return q.length ? q : [['filters', 'none']];
}
/** The query of the view on screen: its filters, unread only, whom you view as, the search. */
function viewQuery() {
  const q = filterQuery(state.sel, state.not, whichShow());
  if (state.unread) q.push(['unread', '1']);
  if (state.as) q.push(['as', String(state.as)]);
  if (state.search.q) q.push(['q', state.search.q]);
  if (state.search.q && state.search.entity) q.push(['in', state.search.entity]);
  return q;
}
/** The address of what is on screen. */
const screenHref = () => Address.inboxHref({
  team: personal() ? null : state.team,
  thread: state.open,
  org: orgOfThread(state.open),
  query: viewQuery(),
  hash: state.compose ? { compose: '' } : placeHash(),
});
const hereHref = () => `${location.pathname}${location.search}${location.hash}`;
/**
 * The address of what is on screen: a new entry in the history (`push`, with `entry` its state),
 * or in place of the one there, which keeps its state.
 */
function toUrl(push = true, entry = null) {
  keepFilters();
  const url = screenHref();
  if (url === hereHref()) return;
  if (push) history.pushState(entry, '', url);
  else history.replaceState(entry ?? history.state, '', url);
}
/**
 * The address again, as the inbox knows the open thread now (its customer, where it is read):
 * the same entry.
 */
function settleUrl() {
  const url = screenHref();
  if (url === hereHref()) return;
  // Only settling: one the browser refuses (too many at once) is made by the next.
  try { history.replaceState(history.state, '', url); } catch { /* the next one */ }
}
/** The customer on screen: the open thread's, else the one filtered on. */
function customerOnScreen() {
  const open = state.open && (state.data?.threads.find((t) => t.thread === state.open)
    || state.cache.get(state.open)?.data?.thread);
  const customers = state.sel.customer;
  return open ? open.org : (customers?.size === 1 ? [...customers][0] : null);
}
/** What the address asks for (src/address.js `readInbox`; one from before too). */
const atAddress = () => Address.readInbox(location.href)
  || Address.readInbox(Address.inboxHref());
function fromUrl() {
  const here = atAddress();
  const q = here.query;
  state.team = here.team || state.me.teams[0]?.slug;
  state.sort = here.team ? 'team' : 'personal';
  if (!Address.hasFilters(q)) viewFiltersBack();
  else {
    state.sel = {};
    state.not = {};
    for (const [k, v] of q) if (k.startsWith('f.') && v) state.sel[k.slice(2)] = new Set(v.split('|'));
    // Excluded wins over picked, should a hand-made URL have a value in both.
    for (const [k, v] of q) {
      if (!k.startsWith('not.') || !v) continue;
      const id = k.slice(4);
      state.not[id] = new Set(v.split('|'));
      for (const x of state.not[id]) state.sel[id]?.delete(x);
      if (!state.sel[id]?.size) delete state.sel[id];
    }
    state.show = q.get('hand') === '1' ? 'hand' : q.get('mentions') === '1' ? 'you' : 'recent';
  }
  // A view's address cut short of its thread (`/inbox/@me/slack/acme`): its platform and its
  // customer, filtered on.
  if (!here.thread && PLATFORM[here.platform] && here.platform !== 'request') {
    state.sel.platform = new Set([PLATFORM[here.platform]]);
    delete state.not.platform;
  }
  if (!here.thread && here.org) {
    state.sel.customer = new Set([here.org]);
    state.not.customer?.delete(here.org);
  }
  onePick();
  setUnread(q.get('unread') === '1');
  state.as = Number(q.get('as')) || null;
  return {
    open: here.thread,
    msg: here.hash.get('m'),
    top: here.hash.get('at'),
    compose: here.hash.has('compose') && !state.as,
    q: q.get('q') || '',
    entity: (q.get('q') && q.get('in')) || null,
  };
}

/**
 * A click on a link the inbox opens itself, in a message of the thread or of its sidebar: a
 * Slack link with several places to go, another thread, a channel's view of the inbox. Says
 * whether it was one; with a modifier key it is the browser's.
 */
function followLink(e) {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return false;
  const choice = e.target.closest('a[data-pile]');
  if (choice) { e.preventDefault(); openSlackChoice(choice); return true; }
  const jump = e.target.closest('a[data-thread]');
  if (jump) { e.preventDefault(); closeSlackChoice(); openThread(jump.dataset.thread); return true; }
  const inbox = e.target.closest('a[data-inbox]');
  if (inbox) { e.preventDefault(); openInbox(inbox.getAttribute('href')); return true; }
  return false;
}

// ---------------------------------------------------------------- narrow screens
// Under 700px the list and the open thread take turns (`main.reading` while one is open), and
// under 1100px the filter cards are in a drawer (`main.filtering` while it is open).
const BACK = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3L5 8l5 5"/></svg>';
const reading = () => Boolean(state.open || state.compose || state.awaiting);
// The pane sliding away (`emptyPane`): its turn, to tell a later one apart.
let paneLeave = 0;
const syncReading = () => {
  document.querySelector('main').classList.toggle('reading', reading());
  // Back in view before it was emptied: what opens there takes it over.
  if (reading() && $('pane').inert) { paneLeave += 1; $('pane').inert = false; }
  // The sidebar's panel is beside the thread it is about, and only there.
  if (!sidePaneled(state.open)) hideSidePanel();
  syncSideTab();
};
/** Back to the list: the browser's Back when the list is the entry before, so Forward reopens the thread. */
function closeThread() {
  state.expertsOpen = null;
  flushPlace();
  if (history.state?.list) { history.back(); return; }
  Object.assign(state, { open: null, compose: null, awaiting: null });
  side.key = null;
  closeMentions();
  syncReading();
  renderThreads();
  emptyPane();
  toUrl();
}
/**
 * "Pick a thread." in the pane, once nothing is open (after `syncReading`). On a phone the pane
 * slides away first (see the styles): until it is out it keeps what it showed, inert, as it
 * was (what renders into it renders the open thread's only, and there is none); with reduced
 * motion or `main.instant` there is no slide, and it is emptied at once. Something opened
 * again meanwhile takes the pane over (`syncReading`).
 */
function emptyPane() {
  const pane = $('pane');
  const turn = ++paneLeave;
  const empty = () => {
    if (turn !== paneLeave || reading()) return;
    pane.inert = false;
    pane.innerHTML = '<div class="empty pick">Pick a thread.</div>';
  };
  const slides = pane.getAnimations().filter((a) => a instanceof CSSTransition);
  if (!slides.length) { empty(); return; }
  pane.inert = true;
  // A slide cut short (the thread opened again, the screen grown past the phone's, `main.instant`)
  // ends it as well: opened again, `empty` leaves the pane to the thread.
  Promise.all(slides.map((a) => a.finished)).then(empty, empty);
}
function setFiltering(on) {
  state.filtering = on;
  document.querySelector('main').classList.toggle('filtering', on);
  renderThreads();
}

/*
 * The filter column folded to a rail (`main.rail`), between the drawer and room for all of it:
 * in every view, from 1100px up to the width of a 13" MacBook's screen (1440px on a Pro,
 * 1470px on an Air), so the full column only shows on bigger screens. Under 1100px it is the
 * drawer (phones, tablets upright). `<html data-rail="on|off">` overrides that (the width
 * controls of `npm run ui:dev` set it). The rail slides out under
 * the pointer; on a touch screen, a tap on it slides it out (`main.railopen`) instead of
 * filtering, and a tap beside it folds it again.
 */
const RAIL_BAND = matchMedia('(min-width: 1100px) and (max-width: 1470px)');
const WIDE = matchMedia('(min-width: 1100px)');
let lastPointer = 'mouse';
function syncRail() {
  const main = document.querySelector('main');
  const force = document.documentElement.dataset.rail;
  // The simple personal view has no rail: what it filters by is short enough to show whole.
  const on = !simple() && WIDE.matches && (force ? force === 'on' : RAIL_BAND.matches);
  main.classList.toggle('simple', simple());
  main.classList.toggle('rail', on);
  if (!on) main.classList.remove('railopen');
}
function wireRail() {
  const main = document.querySelector('main');
  for (const mq of [RAIL_BAND, WIDE]) mq.addEventListener('change', syncRail);
  window.addEventListener('resize', syncRail);
  addEventListener('pointerdown', (e) => { lastPointer = e.pointerType; }, { capture: true });
  // Before the filter cards' own click: a tap on the folded rail only slides it out.
  $('filters').addEventListener('click', (e) => {
    if (!main.classList.contains('rail') || main.classList.contains('railopen') || lastPointer === 'mouse') return;
    if (!e.target.closest('.card')) return;
    e.stopImmediatePropagation();
    main.classList.add('railopen');
  }, { capture: true });
  document.addEventListener('click', (e) => {
    if (main.classList.contains('railopen') && !e.target.closest('#filters')) main.classList.remove('railopen');
  }, { capture: true });
  syncRail();
}

// ---------------------------------------------------------------- the sidebar's room
// The sidebar's panel shows where the content area, from the list's left edge to its right, is
// this wide (px): the list at its least (380), 440 for the thread, more than a phone gives it,
// and the panel's least (360, `--side-w` in ui/spectrum-inbox.css, which shares the room out).
// Measured, not asked of the screen's width: the filters fold to a rail on some screens. From
// the list's edge, not the thread's, which moves as the panel shows. Under that the
// conversation is in the thread (sideGroup).
const SIDE_ROOM = 1180;
function sideRoom() {
  if (!WIDE.matches) return false;
  const main = document.querySelector('main');
  const right = main.getBoundingClientRect().right - parseFloat(getComputedStyle(main).paddingRight);
  return right - $('threads').getBoundingClientRect().left >= SIDE_ROOM;
}
/** The room changed (the window, the filter rail): the sidebar you are in moves to where it shows now. */
function syncSideRoom() {
  const wide = sideRoom();
  if (wide === side.wide) return;
  const typing = document.activeElement === $('side-reply');
  side.wide = wide;
  if (!showSide(state.open)) hideSidePanel();
  syncSideTab();
  if (typing) $('side-reply')?.focus();
}
function wireSideRoom() {
  const panel = $('side');
  // The thread's column changes with everything that takes room from it; the panel does not
  // change the room, only how it is shared.
  new ResizeObserver(syncSideRoom).observe($('pane'));
  syncSideRoom();
  // The line joined to the panel moves with the thread, and as the two change their size.
  const moved = new ResizeObserver(queueJoin);
  moved.observe(panel);
  moved.observe($('pane'));
  $('pane').addEventListener('scroll', queueJoin, { capture: true, passive: true });
  $('pane').addEventListener('load', queueJoin, true);
  // The requests the agent made in a conversation, under its answer there.
  wireBash(panel, () => panel.__key, { side: true });
  panel.addEventListener('input', browserTyping);
  panel.onclick = (e) => {
    if (e.target.closest('[data-side-exit]')) { exitSide(); return; }
    const tool = e.target.closest('[data-tool-act]');
    if (tool) { decideToolRequest(panel.__key, tool.closest('[data-tool-request]').dataset.toolRequest, tool.dataset.toolAct); return; }
    const browser = e.target.closest('[data-browser-act]');
    if (browser) { browserClick(panel.__key, browser); return; }
    followLink(e);
  };
  // The bridge from the joined line to the panel closes it, as the line does: the panel goes
  // back into the line. Not while it moves, when it is a shape on its way.
  $('side-join').onclick = (e) => {
    if (e.clientX >= panel.getBoundingClientRect().left) return;
    if (sideMotion.p === 1 && !sideMotion.raf && sidePaneled(state.open)) exitSide();
  };
  // Esc closes it from anywhere in it, as from its box (wireSide).
  panel.onkeydown = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); exitSide(); } };
}

// ---------------------------------------------------------------- the sidebar's tab
// A purple tab on the thread's right edge, where the panel comes from (`#side-tab`), for when the
// agent's note, whose avatar opens the sidebar, is hidden. A click opens the panel or closes it;
// pulled, the panel comes with it, out of the edge or back into it, and stays open or goes
// by where it is let go (or which way it was flicked). Open, the tab rides on the panel's edge.
// It wiggles when the thread's agent sets to work or is done (agentDid), and has a dot while an
// answer to you waits in the sidebar. Only where the panel has room beside the thread
// (`side.wide`); elsewhere the button beside the reply box is the way in.
// How far a press moves before it pulls instead of clicking, and how fast a flick is (px/ms).
const PULL_SLOP = 4;
const PULL_FLICK = 0.4;
// The open thread's agent, as the tab last knew it: `{ key, said }`, the turn's start and state.
const tabSaw = { key: null, said: undefined };

/** The tab, as the open thread and its sidebar stand now. */
function syncSideTab() {
  const tab = $('side-tab');
  const key = state.open;
  const shows = Boolean(key && side.wide && state.cache.get(key)) && (canSide(key) || sideList(key).length > 0);
  tab.hidden = !shows;
  if (!shows) return;
  const open = sidePaneled(key);
  const label = open ? 'Close the sidebar (Esc)' : SIDE_HINT;
  tab.title = label;
  tab.setAttribute('aria-label', label);
  tab.setAttribute('aria-expanded', String(open));
  const runs = side.runs?.key === key ? side.runs.runs : [];
  tab.classList.toggle('fresh', !open && runs.some(({ run }) => run.some(unseenByMe)));
}

/**
 * The open thread's agent said how its latest turn stands (`said`, loadAgent): if it set to work
 * since the tab last knew, or is done, the tab wiggles. Not for what it says while it works, and
 * not for the thread just opened, whose agent is where it was.
 */
function agentDid(key, said) {
  if (key !== state.open) return;
  const now = said ? `${said.startedAt}|${said.state === 'working' ? 'working' : 'done'}` : null;
  const was = tabSaw.key === key ? tabSaw.said : undefined;
  Object.assign(tabSaw, { key, said: now });
  if (was === undefined || was === now || !now) return;
  wiggleSideTab();
}

/** The tab wiggles, once (not where motion is reduced). */
function wiggleSideTab() {
  const tab = $('side-tab');
  if (tab.hidden || REDUCED_MOTION.matches || side.pulling) return;
  tab.classList.remove('wiggle');
  // Again from the start, also while it still wiggles.
  tab.getBoundingClientRect();
  tab.classList.add('wiggle');
}

/**
 * The panel pulled out to `room` (0 gone, 1 open), with the tab on its edge: where its motion is
 * at that room (drawSide eases it), so the tab stays under the pointer.
 */
function pullSide(room) {
  const y = clamp01(room);
  sideMotion.p = y < 0.5 ? Math.sqrt(y / 2) : 1 - Math.sqrt(2 * (1 - y)) / 2;
  drawSide();
}

/** A pull sets out: the panel stops where it was going, and comes, at the tab, if it was gone. */
function startPull(key) {
  cancelAnimationFrame(sideMotion.raf);
  bridgeStill();
  Object.assign(sideMotion, { raf: 0, to: 1, mode: 'slide' });
  side.pulling = true;
  if (side.key === key) return;
  Object.assign(side, { key, at: null, joined: null });
  if ($('side').hidden) sideMotion.p = 0;
  showSide(key);
}

/** Let go: the panel opens or goes, from where it is. */
function endPull(key, v) {
  side.pulling = false;
  if (state.open !== key || side.key !== key) return;
  const open = Math.abs(v) > PULL_FLICK ? v < 0 : sideMotion.p > 0.5;
  if (!open) { exitSide({ focus: false }); return; }
  moveSide(1, { animate: true });
  syncSideTab();
  $('side-reply')?.focus({ preventScroll: true });
}

function wireSideTab() {
  const tab = $('side-tab');
  tab.innerHTML = `${SIDE_ICON}<span class="dot" aria-hidden="true"></span>`;
  let pull = null;
  // A press that pulled is no click.
  let pulled = false;
  tab.onpointerdown = (e) => {
    if (e.button !== 0 || !state.open) return;
    pull = {
      id: e.pointerId, key: state.open, x: e.clientX, from: $('side').hidden ? 0 : easeInOut(sideMotion.p), moved: false, lx: e.clientX, lt: e.timeStamp, v: 0,
    };
    pulled = false;
    tab.setPointerCapture(e.pointerId);
  };
  tab.onpointermove = (e) => {
    if (!pull || e.pointerId !== pull.id) return;
    const dx = e.clientX - pull.x;
    if (!pull.moved) {
      if (Math.abs(dx) < PULL_SLOP) return;
      pull.moved = true;
      pulled = true;
      tab.classList.add('pulling');
      startPull(pull.key);
    }
    const dt = e.timeStamp - pull.lt;
    if (dt > 0) pull.v = (e.clientX - pull.lx) / dt;
    Object.assign(pull, { lx: e.clientX, lt: e.timeStamp });
    // The panel's width, the way the tab goes with it from one end to the other.
    const w = $('side').offsetWidth || GRIPS.side.least;
    pullSide(pull.from - dx / w);
  };
  const done = (e) => {
    if (!pull || e.pointerId !== pull.id) return;
    const {
      moved, key, v, lt,
    } = pull;
    pull = null;
    tab.classList.remove('pulling');
    // The click that follows a pull is not one; nor is the next, if none follows.
    setTimeout(() => { pulled = false; });
    // Resting a moment before letting go is no flick.
    if (moved) endPull(key, e.timeStamp - lt > 100 ? 0 : v);
  };
  tab.onpointerup = done;
  tab.onpointercancel = done;
  tab.onclick = () => {
    if (pulled) return;
    if (side.key === state.open) exitSide(); else enterSide();
  };
  tab.onanimationend = () => tab.classList.remove('wiggle');
}

// ---------------------------------------------------------------- the columns' widths
/*
 * Wide screens come in bands (ui/spectrum-inbox.css, "Wide screens"): from 2400px (a 2560px
 * ultrawide), 3200px (megawide, 3440px) and 4800px (hyperwide, 5120px) the filters flow into
 * more columns and the list takes a smaller share. The grips between the filters, the list, the
 * thread and the sidebar size them, by dragging or with the arrow keys (Shift: by more), and a
 * double click gives the column back to the band. The widths are kept per band in localStorage
 * (`opspile.columns`), so a laptop's screen and the ultrawide it is plugged into each keep their
 * own; the stylesheet keeps the thread from getting narrower than --pane-least either way.
 */
const BANDS = [['hyperwide', 4800], ['megawide', 3200], ['ultrawide', 2400], ['wide', 1100]]
  .map(([name, px]) => [name, matchMedia(`(min-width: ${px}px)`)]);
const COLUMNS_KEY = 'opspile.columns';
const COLUMN_STEP = 16;
// Each grip's column: the element whose width it sets, which way a drag grows it, its least.
const GRIPS = {
  filters: { grip: 'grip-filters', col: 'filters', grows: 1, least: 240 },
  list: { grip: 'grip-list', col: 'threads', grows: 1, least: 380 },
  side: { grip: 'grip-side', col: 'side', grows: -1, least: 360 },
};
// Under 1100px (the drawer, the phone) there are no grips and nothing is sized.
const bandOf = () => BANDS.find(([, mq]) => mq.matches)?.[0] || 'narrow';
const storedColumns = () => { try { return JSON.parse(localStorage.getItem(COLUMNS_KEY) || '{}'); } catch { return {}; } };
/** The band's widths, `{ filters, list, side }` in px, with `name` set to `width` (or unset: null). */
function keepColumn(name, width) {
  const all = storedColumns();
  const band = { ...all[bandOf()] };
  if (width == null) delete band[name]; else band[name] = Math.round(width);
  all[bandOf()] = band;
  try { localStorage.setItem(COLUMNS_KEY, JSON.stringify(all)); } catch { /* storage is off */ }
  return band;
}
/** Sizes the columns as `sizes` says (`main.sized-f`, `.sized-l`, `.sized-s`); the rest are the band's. */
function sizeColumns(asked = storedColumns()[bandOf()] || {}) {
  const sizes = bandOf() === 'narrow' ? {} : asked;
  const main = document.querySelector('main');
  for (const name of Object.keys(GRIPS)) {
    const w = sizes[name];
    main.classList.toggle(`sized-${name[0]}`, w > 0);
    if (w > 0) main.style.setProperty(`--user-${name}-w`, `${w}px`);
    else main.style.removeProperty(`--user-${name}-w`);
  }
}
/**
 * The most a column may be: the filters half the page, and no more than leaves the list its least
 * and the thread its own (and the sidebar's), the list what leaves the thread its least, the
 * sidebar half the thread's column. The stylesheet holds the same as the window shrinks.
 */
function mostColumn(name) {
  const main = document.querySelector('main').getBoundingClientRect();
  const pane = $('pane').getBoundingClientRect();
  const sideW = $('side').hidden ? 0 : $('side').getBoundingClientRect().width;
  if (name === 'filters') return Math.min(main.width / 2, main.width - GRIPS.list.least - 440 - sideW);
  if (name === 'side') return (pane.width + sideW) / 2;
  return $('threads').getBoundingClientRect().width + pane.width - 440;
}
const columnWidth = (name) => $(GRIPS[name].col).getBoundingClientRect().width;
/** The grips say how wide their columns are (`aria-valuenow`), for a screen reader. */
function syncGrips() {
  for (const [name, g] of Object.entries(GRIPS)) {
    const el = $(g.grip);
    if (!el) continue;
    el.setAttribute('aria-valuenow', String(Math.round(columnWidth(name))));
    el.setAttribute('aria-valuemin', String(g.least));
    el.setAttribute('aria-valuemax', String(Math.round(Math.max(g.least, mostColumn(name)))));
  }
}
function setColumn(name, width) {
  const w = Math.max(GRIPS[name].least, Math.min(width, mostColumn(name)));
  sizeColumns({ ...storedColumns()[bandOf()], [name]: w });
  return w;
}
function wireColumns() {
  const main = document.querySelector('main');
  for (const [name, g] of Object.entries(GRIPS)) {
    const el = $(g.grip);
    if (!el) continue;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      const from = { x: e.clientX, width: columnWidth(name) };
      let width = from.width;
      main.classList.add('resizing');
      el.classList.add('dragging');
      const follow = (m) => { width = setColumn(name, from.width + (m.clientX - from.x) * g.grows); };
      const end = () => {
        el.removeEventListener('pointermove', follow);
        main.classList.remove('resizing');
        el.classList.remove('dragging');
        if (Math.abs(width - from.width) >= 1) keepColumn(name, columnWidth(name));
        syncGrips();
      };
      el.addEventListener('pointermove', follow);
      el.addEventListener('lostpointercapture', end, { once: true });
    });
    el.addEventListener('dblclick', () => { sizeColumns(keepColumn(name, null)); syncGrips(); });
    el.addEventListener('keydown', (e) => {
      const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!by) return;
      e.preventDefault();
      setColumn(name, columnWidth(name) + by * g.grows * COLUMN_STEP * (e.shiftKey ? 4 : 1));
      keepColumn(name, columnWidth(name));
      syncGrips();
    });
  }
  const band = () => { sizeColumns(); syncGrips(); };
  for (const [, mq] of BANDS) mq.addEventListener('change', band);
  // Another tab of the inbox sized them.
  addEventListener('storage', (e) => { if (e.key === COLUMNS_KEY) band(); });
  new ResizeObserver(syncGrips).observe(main);
  band();
}

// The filter drawer's swipes: one to the right over the list pulls it in, one to the left over
// it (or over the dimmed page beside it) pushes it out. The drawer follows the finger; when it
// lifts, a flick goes the way it went, a slow drag to the nearer end. Safari keeps a swipe from
// the screen's very edge for Back while there is a page to go back to.
const DRAWER = matchMedia('(max-width: 1099px)');
const TAKING_TURNS = matchMedia('(max-width: 699px)');
/** Whether the drawer ends up open: `pull` 0 (shut) to 1 (open), `speed` in px/ms, right positive. */
const drawerOpens = (pull, speed) => (Math.abs(speed) > 0.3 ? speed > 0 : pull > 0.5);
/** A touch that moved `dx`, `dy` from where it started: a swipe for the drawer, or the page's scroll. */
const drawerSwipe = (dx, dy, open) => Math.abs(dx) > 1.5 * Math.abs(dy) && (dx > 0) !== open;
function wireDrawerSwipes() {
  const main = document.querySelector('main');
  let s = null;
  main.addEventListener('touchstart', (e) => {
    s = null;
    if (!DRAWER.matches || e.touches.length !== 1) return;
    // Open: the drawer or the dimmed page beside it (main's ::after). Shut: the list, when it is on screen.
    const where = state.filtering ? e.target === main || e.target.closest('#filters')
      : e.target.closest('#threads') && !(TAKING_TURNS.matches && state.open);
    if (!where) return;
    // The view switch scrolls sideways when its views do not fit: a swipe there scrolls it.
    const order = e.target.closest('.order');
    if (order && order.scrollWidth > order.clientWidth) return;
    const t = e.touches[0];
    s = {
      x: t.clientX, y: t.clientY, open: state.filtering, width: $('filters').offsetWidth || 1,
      swiping: null, pull: state.filtering ? 1 : 0, lastX: t.clientX, lastT: e.timeStamp, speed: 0,
    };
  }, { passive: true });
  main.addEventListener('touchmove', (e) => {
    if (!s || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - s.x;
    if (s.swiping === null) {
      if (Math.hypot(dx, t.clientY - s.y) < 10) return;
      s.swiping = drawerSwipe(dx, t.clientY - s.y, s.open);
      if (s.swiping) main.classList.add('dragging');
    }
    if (!s.swiping) return;
    e.preventDefault();
    const dt = e.timeStamp - s.lastT;
    if (dt > 0) s.speed = 0.6 * ((t.clientX - s.lastX) / dt) + 0.4 * s.speed;
    s.lastX = t.clientX;
    s.lastT = e.timeStamp;
    s.pull = Math.min(1, Math.max(0, (s.open ? 1 : 0) + dx / s.width));
    main.style.setProperty('--pull', String(s.pull));
  }, { passive: false });
  const end = (e) => {
    const swipe = s;
    s = null;
    if (!swipe?.swiping) return;
    // The lifted finger taps nothing (no thread opens under it).
    if (e.type === 'touchend' && e.cancelable) e.preventDefault();
    // A finger that stopped before it lifted is no flick.
    const speed = e.timeStamp - swipe.lastT > 100 ? 0 : swipe.speed;
    const open = e.type === 'touchend' ? drawerOpens(swipe.pull, speed) : swipe.open;
    main.classList.remove('dragging');
    main.style.removeProperty('--pull');
    if (open !== state.filtering) setFiltering(open);
  };
  main.addEventListener('touchend', end, { passive: false });
  main.addEventListener('touchcancel', end);
}

// Where the thread's header scrolls away: where the lines are a drawer (SHORT_OR_PHONE).
const HEAD_AWAY = matchMedia(SHORT_OR_PHONE);

// On a phone, and on a screen too short to spare it (a foldable unfolded on its side), the
// thread's header scrolls away with the thread, as if it were its top, and comes back as you
// scroll up again, as far as you do: it lies over the thread, which leaves it room at its top
// (`--ph-h`), and moves up by as much as the thread scrolled down (`--ph-off`).
// A thread opened, or opened at a message, shows its header; an open dropdown of the header
// keeps it where it is. Only a scroll you drive moves it (a finger, the wheel, a key, and the
// scroll they set going): not the page placing the thread as it opens, or keeping its bottom in
// view as the header's room is made or a message comes in.
/** How far the header is moved up (0 to `height`) after the thread scrolled down by `delta`. */
const headAway = (off, delta, height) => Math.min(height, Math.max(0, off + delta));
/** How long after your last touch, wheel, key or scroll a scroll of the thread is still yours. */
const HEAD_DRIVEN_MS = 150;
function wireHeadAway() {
  const pane = $('pane');
  const seen = new WeakMap();
  let head = null;
  let scroller = null;
  let off = 0;
  const place = () => pane.style.setProperty('--ph-off', `${off}px`);
  const size = new ResizeObserver(() => {
    if (!head?.isConnected) return;
    pane.style.setProperty('--ph-h', `${head.offsetHeight}px`);
    off = Math.min(off, head.offsetHeight);
    place();
  });
  // The pane's contents, replaced: another thread, or the same one's new header.
  new MutationObserver(() => {
    const ph = pane.querySelector(':scope > .ph');
    if (ph !== head) {
      if (head) size.unobserve(head);
      head = ph;
      if (head) size.observe(head);
    }
    const now = pane.querySelector(':scope > .scroller');
    if (now !== scroller) { scroller = now; off = 0; place(); }
  }).observe(pane, { childList: true });
  HEAD_AWAY.addEventListener('change', () => { off = 0; place(); });
  // Yours: while a finger is down, and for a moment after it, the wheel or a key; a scroll that
  // comes on the heels of one of yours (momentum) is yours too.
  let touching = false;
  let yours = 0;
  const drive = () => { yours = performance.now() + HEAD_DRIVEN_MS; };
  const opts = { capture: true, passive: true };
  const lift = () => { touching = false; drive(); };
  pane.addEventListener('touchstart', () => { touching = true; }, opts);
  for (const ev of ['touchend', 'touchcancel']) pane.addEventListener(ev, lift, opts);
  for (const ev of ['wheel', 'keydown']) pane.addEventListener(ev, drive, opts);
  pane.addEventListener('scroll', (e) => {
    const el = e.target;
    if (el !== scroller || !head) return;
    // iOS bounces past either end: the thread's top and bottom are where it is.
    const top = Math.min(el.scrollHeight - el.clientHeight, Math.max(0, el.scrollTop));
    // Its first scroll is where it was placed as it opened, by the page, not by you.
    const last = seen.has(el) ? seen.get(el) : top;
    seen.set(el, top);
    if (!touching && performance.now() > yours) return;
    drive();
    if (!HEAD_AWAY.matches || state.headOpen || state.expertsOpen) return;
    off = headAway(off, top - last, head.offsetHeight);
    place();
  }, true);
}

// ---------------------------------------------------------------- keyboard
// Slack's shortcuts where the inbox has the same thing (see SHORTCUTS, which ⌘/ shows), its
// own one-key ones (/, j, k, e, a) beside them. They are written for a Mac; elsewhere ⌘ is Ctrl
// and ⌥ Alt, and the sheet and your menu say so.
const MAC = /mac|iphone|ipad/i.test(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '');
// Chrome's own ⌘⇧M (switching people) comes first: there, as in Slack's web app, it is not ours.
const CHROME = /Chrome\//.test(globalThis.navigator?.userAgent || '');
/** A shortcut as this computer's keyboard names it: `⌘⇧K`, or `Ctrl+Shift+K`. */
const keyLabel = (s, mac = MAC) => (mac ? s : s.replace(/[⌘⌥⇧]/g, (c) => `${{ '⌘': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift' }[c]}+`).replace(/\+$/, ''));
/**
 * The shortcuts, by what they are for: what each does, then its keys, one or more ways to
 * press it (keys pressed one after the other are apart; `click` is the pointer's).
 */
const SHORTCUTS = [
  ['Move around', [
    ['Search, on every platform', '/', '⌘K'],
    ['Next / previous thread', 'j k', '⌥↓ ⌥↑'],
    ['Next / previous unread thread', '⌥⇧↓ ⌥⇧↑'],
    ['Back / forward', MAC ? '⌘[ ⌘]' : '⌥← ⌥→'],
    ['Next / previous part of the page', 'F6 ⇧F6', '⌘F6 ⌘⇧F6', ...(MAC ? ['⌃⌘→ ⌃⌘←'] : [])],
    ['Page down / up in the open thread', 'Space ⇧Space'],
    ['Leave the reply box (what you typed stays)', 'Esc'],
    ['These shortcuts', '⌘/', '?'],
  ]],
  ['Views', [
    ['Personal, then your teams, as they are listed', MAC ? '⌃1…9' : '⌘⇧1…9'],
    ['Unread threads only, or all again', '⌘⇧A'],
    ...(CHROME ? [] : [['For you (mentions and threads you are in) or All recent (your own view)', '⌘⇧M']]),
    ['Start a new thread', '⌘⇧K'],
    ['Exclude a filter value', '⇧ click'],
    ['Mark every thread in the list read', '⇧Esc'],
  ]],
  ['The open thread', [
    ['Resolve, or undo', 'e'],
    ['Ask the Thread Agent, in the sidebar', 'a'],
    ['Show or hide the sidebar', '⌘.'],
    ['React to the last message, or the one in focus', '⌘⇧\\'],
    ['Edit your last message (from an empty reply box)', '↑', '⌘↑'],
  ]],
  ['A message (↑ from an empty reply box, or F6)', [
    ['Previous / next message', '↑ ↓'],
    ['Edit (your own)', 'e'],
    ['React', 'r'],
    ['Message menu', 'm'],
    ['Back to the reply box', 'Esc'],
  ]],
  ['Writing', [
    ['Send / new line', 'Enter ⇧Enter'],
    ['Save the reply as the thread\'s draft', '⌘S'],
    ['Bold / italic', '⌘B ⌘I'],
    ['Strikethrough', '⌘⇧X'],
    ['Code / code block', '⌘⇧C ⌘⌥⇧C'],
    ['Link (or paste a link over the text)', '⌘⇧U'],
    ['Quote', '⌘⇧9'],
    ['Bulleted / numbered list', '⌘⇧8 ⌘⇧7'],
  ]],
];
const keysHtml = (ways) => ways.map((w) => w.split(' ')
  .map((k) => (k === 'click' ? 'click' : `<kbd>${esc(keyLabel(k))}</kbd>`)).join(' ')).join(' or ');
const sheetHtml = () => SHORTCUTS.map(([group, rows]) => `<section><h3>${esc(group)}</h3><dl class="keys">${rows
  .map(([what, ...ways]) => `<dt>${esc(what)}</dt><dd>${keysHtml(ways)}</dd>`).join('')}</dl></section>`).join('');

/** The sheet of every shortcut, as Slack's ⌘/ shows it; ⌘/ or ? again, or Escape, closes it. */
function toggleShortcuts() {
  const open = document.querySelector('dialog.keysheet[open]');
  if (open) { open.close(); return; }
  $('menu')?.hidePopover?.();
  const dlg = toNode(`<dialog class="keysheet" aria-labelledby="keysheet-title"><form method="dialog">
    <div class="top"><h2 id="keysheet-title">Keyboard shortcuts</h2><button class="close" aria-label="Close" title="Close (Esc)"><span class="s2-cross" aria-hidden="true"></span></button></div>
    <div class="groups">${sheetHtml()}</div></form></dialog>`);
  dlg.addEventListener('keydown', (e) => {
    if (e.key === '/' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); dlg.close(); }
    if (e.key === '?' && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); dlg.close(); }
  });
  dlg.addEventListener('close', () => Dialog.remove(dlg));
  document.body.append(dlg);
  dlg.showModal();
}

// Formatting in a text box, and a link pasted over words: ui/writing.js, which the customer
// portal's page has too.
const {
  formatText, formatKind, applyText, pasteLink,
} = Writing;

/** The text boxes formatting works in: replies, a new thread, an edit, the sidebar. */
const writable = (el) => el?.tagName === 'TEXTAREA' && Boolean(el.closest('#pane, #side'));

function wireFormatting() {
  document.addEventListener('focusin', (e) => {
    if (!e.target.matches?.('#pane .msg[data-id]')) Object.assign(msgFocus, { key: null, id: null });
  });
  // Your menu's shortcuts, as this keyboard names them.
  for (const k of document.querySelectorAll('#menu kbd')) k.textContent = keyLabel(k.textContent);
  $('keysAll')?.addEventListener('click', toggleShortcuts);
  document.addEventListener('keydown', (e) => {
    if (!writable(e.target) || e.isComposing) return;
    const kind = formatKind(e);
    if (!kind) return;
    e.preventDefault();
    const box = e.target;
    applyText(box, formatText(box.value, box.selectionStart, box.selectionEnd, kind));
  });
  // A link pasted over words makes them its label, as in Slack.
  document.addEventListener('paste', (e) => {
    if (!e.defaultPrevented && writable(e.target)) pasteLink(e);
  });
}

/** The next (`step` 1) or previous (-1) unread thread in the list, as Slack's ⌥⇧↓ and ⌥⇧↑. */
function moveUnread(step) {
  const i = state.order.indexOf(state.open);
  for (let j = (i < 0 && step < 0 ? state.order.length : i) + step; j >= 0 && j < state.order.length; j += step) {
    const key = state.order[j];
    if (key !== state.open && searchEntry(key)?.unread) {
      if (searching()) openHit(key); else openThread(key);
      document.querySelector(`#threads .t[data-thread="${CSS.escape(key)}"]:not(.leaving)`)?.scrollIntoView({ block: 'nearest' });
      return;
    }
  }
  toast(step > 0 ? 'No unread threads below this one.' : 'No unread threads above this one.');
}

/** Every thread in the list read, as Slack's ⇧Esc: the list as it is, its filters and all. */
function markAllRead() {
  if (state.as || state.data?.me?.readonly) return;
  const unread = state.order.map(searchEntry).filter((t) => t?.unread);
  if (!unread.length) { toast('Nothing unread in this list.'); return; }
  for (const t of unread) markRead(t, { quiet: true });
  render();
  toast(`Marked ${unread.length} ${unread.length === 1 ? 'thread' : 'threads'} read.`);
}

/** The open thread's messages one can move through, top to bottom. */
const paneMessages = () => [...($('pane').querySelector(':scope > .scroller')?.querySelectorAll('.msg[data-id]') || [])]
  .filter((m) => m.getClientRects().length);
/** The message in focus (the message itself, not a button in it), and where it goes back to. */
const msgFocus = { key: null, id: null };
const focusedMessage = () => {
  const a = document.activeElement;
  return a?.matches?.('#pane .msg[data-id]') ? a : null;
};
function focusMessage(el, scroll = true) {
  el.tabIndex = -1;
  el.focus({ preventScroll: true });
  Object.assign(msgFocus, { key: state.open, id: el.dataset.id });
  // The message in focus, in the address once the moving stops (see "where the thread is read").
  if (threadPlace.key !== state.open) Object.assign(threadPlace, { key: state.open, at: null });
  threadPlace.m = ownId(el.dataset.id);
  if (scroll) el.scrollIntoView({ block: 'nearest' });
  const scroller = el.closest('.scroller');
  if (scroller) placeSoon(scroller);
}

/**
 * Focus to the next (`step` 1) or previous (-1) part of the page that shows, as F6 in Slack: the
 * filters, the threads (where j and k go on), the open thread's messages (its last one), its reply
 * box, the sidebar's.
 */
function cycleSection(step) {
  const shows = (s) => s && !s.hidden && s.getClientRects().length && getComputedStyle(s).visibility !== 'hidden';
  const scroller = $('pane').querySelector(':scope > .scroller');
  const into = (el, sel) => () => {
    const to = (sel && el.querySelector(sel)) || el;
    if (to === el) el.tabIndex = -1;
    to.focus();
  };
  const parts = [
    { el: $('filters'), sel: 'button, [tabindex="0"]' },
    { el: $('threads') },
    { el: paneMessages().length ? scroller : null, go: () => focusMessage(paneMessages().at(-1)) },
    { el: $('pane'), sel: '#reply' },
    { el: $('side'), sel: '#side-reply' },
  ].filter((x) => shows(x.el));
  if (!parts.length) return;
  // The messages are in the pane: the first part that has the focus is where it is.
  const i = parts.findIndex((x) => x.el.contains(document.activeElement));
  const to = parts[(i + step + parts.length) % parts.length] || parts[0];
  (to.go || into(to.el, to.sel))();
}

/**
 * Keys on the message in focus, as Slack's: ↑ and ↓ move to the one before or after (↓ from the
 * last one is the reply box), e edits it (yours), r reacts, m opens its menu (its links), Esc
 * goes back to the reply box. Whether `e` was one.
 */
function messageKey(e) {
  const msg = focusedMessage();
  if (!msg || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return false;
  const run = (fn) => { e.preventDefault(); fn(); return true; };
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    const list = paneMessages();
    const next = list[list.indexOf(msg) + (e.key === 'ArrowDown' ? 1 : -1)];
    return run(() => {
      if (next) focusMessage(next);
      else if (e.key === 'ArrowDown') $('reply')?.focus();
    });
  }
  if (e.key === 'Escape') return run(() => $('reply')?.focus());
  if (e.key === 'e' && !e.shiftKey) {
    const m = messageOf(state.open, msg.dataset.id);
    return run(() => { if (m && canEdit(m)) startEdit(msg.dataset.id); });
  }
  if (e.key === 'r' && !e.shiftKey) {
    const button = msg.querySelector('[data-picker]');
    return run(() => { if (button) openPicker(button); });
  }
  // Its menu (its links): m, or the keyboard's menu key (⇧F10).
  if ((e.key === 'm' && !e.shiftKey) || e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
    const button = msg.querySelector('[data-acts]');
    return run(() => { if (button) openMessageMenu(button); });
  }
  return false;
}

// What Space presses, scrolls or types in itself: there it is not the thread's (see pageKey).
const OWN_SPACE = 'input, textarea, select, button, a[href], summary, img.att, [contenteditable]:not([contenteditable="false"]), [role="button"], [role^="menuitem"], [role="option"], [role="radio"], [role="checkbox"], [role="switch"], [role="tab"], [tabindex]:not([tabindex="-1"]), [popover], .s2-float, #side';

/**
 * Space and ⇧Space page down and up through the open thread, as they would a page, wherever the
 * focus is not on something Space is its own for: not the thread list's, whose scroller the
 * browser would pick after a click on a thread, and which j and k move through. Whether `e` was one.
 */
function pageKey(e) {
  if (e.key !== ' ' || e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return false;
  if (e.target !== document.body && e.target.closest?.(OWN_SPACE)) return false;
  const scroller = state.open && $('pane').querySelector(':scope > .scroller');
  if (!scroller?.getClientRects().length) return false;
  e.preventDefault();
  // A page less a little, as the browser's own Space: the last lines stay in sight.
  const step = Math.max(scroller.clientHeight * 0.875, scroller.clientHeight - 40);
  scroller.scrollBy({ top: e.shiftKey ? -step : step, behavior: e.repeat || REDUCED_MOTION.matches ? 'auto' : 'smooth' });
  return true;
}

/**
 * Esc leaves the thread's reply box, what was typed in it kept: j, k and Space are the thread's
 * again. Not when something took the Escape before (the suggestions, a new thread's box and that
 * of one being started, which close it). Whether `e` was one.
 */
function leaveReply(e) {
  if (e.key !== 'Escape' || e.target?.id !== 'reply' || e.defaultPrevented || e.isComposing) return false;
  e.preventDefault();
  e.target.blur();
  return true;
}

/** Slack's ⌘⇧\: the emoji picker of the message in focus, else of the last one may react to. */
function reactLast() {
  const buttons = $('pane').querySelectorAll('.msg [data-picker]');
  const button = focusedMessage()?.querySelector('[data-picker]') || buttons[buttons.length - 1];
  if (button) openPicker(button);
}

/**
 * ↑ in an empty reply box, as in Slack: your last message in the thread, to edit; without one
 * (or with ⌥), the last message, in focus. A reply of yours still on its way (sent here, not
 * back from the platform yet, some seconds) is the last one: it opens to edit once it is back,
 * since the platform has to have it first, and the one before it is not what was asked for. One
 * that did not go out (failed, or nobody knows) is the last one too: it is put in focus, with its
 * Retry and Discard, since it cannot be edited.
 */
function editLast(key, { focus = false } = {}) {
  const m = !focus && [...(state.cache.get(key)?.data?.messages || [])].reverse().find(canEdit);
  const newer = (p) => p.thread === key && (!m || Date.parse(p.at) >= Date.parse(m.at));
  const going = !focus && state.sending.filter((p) => newer(p)
    && ['sending', 'sent', 'delivered'].includes(p.status) && !sendLate(p)).at(-1);
  if (going) {
    // As the bot, it takes longer to come back (SEND_APP_ARRIVE_MS).
    state.editArriving = { key, id: going.id, until: Date.now() + (going.app ? SEND_APP_ARRIVE_MS : SEND_ARRIVE_MS) };
    toast('Your reply is being sent. Edit it once it arrives.');
    return true;
  }
  const unsent = !focus && state.sending.filter((p) => newer(p)
    && (p.status === 'failed' || p.status === 'unknown')).at(-1);
  const bubble = unsent && paneMessages().find((x) => x.dataset.id === `${unsent.thread}|${unsent.id}`);
  if (bubble) {
    focusMessage(bubble);
    return true;
  }
  if (!m) {
    const last = paneMessages().at(-1);
    if (last) focusMessage(last);
    return Boolean(last);
  }
  // The editor takes the focus: the reply box, drawn again with it, would take it back.
  $('reply')?.blur();
  startEdit(`${m.thread}|${m.id}`);
  return true;
}

/**
 * The reply ↑ asked to edit on its way (`editLast`), back as message `m`: to edit, unless
 * something else is going on by now (another thread, an edit, typing, or a minute later).
 */
function editArrived(key, m) {
  const ask = state.editArriving;
  state.editArriving = null;
  if (!ask || ask.key !== key || Date.now() > ask.until || state.open !== key || state.editing) return;
  const box = $('reply');
  const active = document.activeElement;
  if (box?.value || (active && active !== box && active !== document.body)) return;
  if (!canEdit(m)) return;
  // After the drawing that settled it, which is still running.
  setTimeout(() => {
    if (state.open !== key || state.editing || $('reply')?.value) return;
    $('reply')?.blur();
    startEdit(`${m.thread}|${m.id}`);
  });
}

/**
 * The shortcuts that work in text boxes too, as they do in Slack, and those with ⌘ or F6:
 * whether `e` was one.
 */
function globalKey(e) {
  if (e.defaultPrevented || document.querySelector('dialog[open]') || e.isComposing) return false;
  const field = /^(TEXTAREA|INPUT|SELECT)$/.test(e.target.tagName);
  const mod = (e.metaKey || e.ctrlKey) && !(e.metaKey && e.ctrlKey);
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const run = (fn) => { e.preventDefault(); fn(); return true; };
  // F6 is the browser's too (its address bar): ⌘F6, and ⌃⌘← ⌃⌘→ on a Mac, as Slack's web app.
  if (e.key === 'F6' && !e.altKey && !(e.metaKey && e.ctrlKey)) return run(() => cycleSection(e.shiftKey ? -1 : 1));
  if (MAC && e.metaKey && e.ctrlKey && !e.altKey && /^Arrow(Left|Right)$/.test(e.key)) {
    return run(() => cycleSection(e.key === 'ArrowRight' ? 1 : -1));
  }
  // The views, as Slack's ⌃1…: ⌃1 on a Mac, Ctrl+Shift+1 elsewhere (Ctrl+1 is the browser's).
  // Off a Mac, Ctrl+Shift+7…9 in a text box are its lists and quote (formatKind): not views there.
  const digit = /^Digit([1-9])$/.exec(e.code || '')?.[1];
  if (digit && !e.altKey && !e.metaKey && e.ctrlKey && e.shiftKey !== MAC && !(writable(e.target) && formatKind(e))) {
    const views = document.querySelectorAll('#threads .order [data-view]');
    const view = views[Number(digit) - 1];
    if (view) return run(() => pickView(view));
  }
  // ⌥↑ ⌥↓: from the thread's reply box too, which keeps what was typed; not from a new thread,
  // an edit or a menu.
  if (e.altKey && !mod && /^Arrow(Up|Down)$/.test(e.key)) {
    const here = !field || ['reply', 'side-reply', 'q'].includes(e.target.id);
    if (!here || state.compose || state.awaiting) return false;
    const step = e.key === 'ArrowDown' ? 1 : -1;
    return run(() => (e.shiftKey ? moveUnread(step) : move(step)));
  }
  if (!mod || e.altKey) return false;
  if (k === '/' && !e.shiftKey) return run(toggleShortcuts);
  if (k === 'k' && !e.shiftKey && $('q')) {
    return run(() => { if (TAKING_TURNS.matches && state.open) closeThread(); $('q').focus(); $('q').select(); });
  }
  if (k === 'k' && e.shiftKey && !state.as) return run(() => { if (!state.compose) openCompose(); });
  if (k === 'a' && e.shiftKey) return run(() => { setUnread(!state.unread); render(); toUrl(); });
  if (k === 'm' && e.shiftKey && personal() && !CHROME) return run(() => pickShow(mentionsOn() ? 'recent' : 'you'));
  if (k === '.' && !e.shiftKey && state.open) {
    return run(() => { if (side.key === state.open) exitSide(); else enterSide(); });
  }
  if (e.shiftKey && e.code === 'Backslash' && state.open) return run(reactLast);
  return false;
}

// ---------------------------------------------------------------- wiring
function move(step) {
  if (!state.order.length) return;
  const i = state.order.indexOf(state.open);
  const next = state.order[Math.max(0, Math.min(state.order.length - 1, i < 0 ? 0 : i + step))];
  if (next && next !== state.open) {
    if (searching()) openHit(next); else openThread(next);
    document.querySelector(`#threads .t[data-thread="${CSS.escape(next)}"]:not(.leaving)`)?.scrollIntoView({ block: 'nearest' });
  }
}

/**
 * Shows a team's inbox (`slug`), or the personal view (no slug), with its own filters (see
 * "filters per view"); `allKinds` drops its type filter (endTeam).
 */
async function switchView(slug, { allKinds: every = false } = {}) {
  flushPlace();
  const was = scopeKey();
  keepFilters(was);
  if (slug) state.team = slug;
  state.sort = slug ? 'team' : 'personal';
  if (scopeKey() !== was) viewFiltersBack();
  if (every) allKinds();
  onePick();
  if (scopeKey() === was) { render(); toUrl(); return; }
  Object.assign(state, { open: null, compose: null, awaiting: null, prevKeys: null });
  // A thread of a shared channel shows the read state of the team it is looked at from.
  state.cache.clear();
  syncReading();
  renderUser();
  render();
  emptyPane();
  toUrl(); await loadInbox(); connect();
  // The search goes on in the other view.
  if (searching()) { state.search.data = null; const { q, entity } = state.search; state.search.q = ''; runSearch(q, { entity }); }
}

async function start() {
  // The view is known from the address (personal, unless it names a team): its inbox is
  // fetched alongside /api/me instead of after it. Viewing as someone else waits, as their
  // teams decide.
  const asked = atAddress();
  const early = asked.query.get('as') ? null
    : get(asked.team ? `/api/inbox?team=${encodeURIComponent(asked.team)}` : '/api/inbox?view=personal').catch(() => null);
  try { state.me = await get('/api/me'); } catch (e) { $('threads').innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  state.teams = state.me.teams;
  state.rooms = roomsOf(state.me);
  state.settings = state.me.settings || {
    mentions: true, bells: [], traces: false, channelTraces: {}, postingDeclined: [],
  };
  const q = asked.query;
  if (q.get('connected')) toast(q.get('connected') === 'discord' ? 'Connected your Discord account: your posts there count as yours.'
    : `Connected your ${accountOf(q.get('connected'))} account. Replies are sent as you.`);
  if (q.get('connect_error')) toast(`Could not connect: ${q.get('connect_error')}`);
  const initial = fromUrl();
  state.search.q = initial.q;
  state.search.entity = initial.entity;
  // The thread the URL opens is open from the start: settling the URL keeps it, and opening it
  // adds no history entry (Back from here leaves the inbox, to where it came from).
  state.open = initial.open || null;
  // Where the address says the thread is read (a message's link, messageHref, has `m` only): it
  // opens there, the message in focus marked.
  if (initial.open) Object.assign(threadPlace, { key: initial.open, m: initial.msg, at: initial.top });
  if (initial.open && (initial.msg || initial.top)) {
    state.jump = {
      key: initial.open, id: initial.msg, at: initial.top, linked: Boolean(initial.msg), keep: true,
    };
  }
  syncReading();
  // Replies a page left behind, still on their way or not back yet (saveSending).
  restoreSending();
  // What a page left typed in reply boxes and not sent (saveComposers).
  restoreComposers();
  await loadWho();
  toUrl(false);
  $('filters').onclick = (e) => {
    const el = e.target.closest('.card');
    if (!el) return;
    const show = e.target.closest('[data-show]');
    if (show) { pickShow(show.dataset.show); return; }
    if (e.target.closest('[data-fsugg]')) { Follow.suggest(); return; }
    if (e.target.closest('[data-follows-more]')) { state.followsOpen = true; renderFilters(); return; }
    if (e.target.closest('[data-clear]')) {
      for (const f of cardFacets(el.dataset.f)) { delete state.sel[f.id]; delete state.not[f.id]; }
      render(); toUrl(); return;
    }
    const r = e.target.closest('.fr');
    if (!r || r.dataset.v === undefined) return;
    const markBtn = e.target.closest('[data-mark]');
    if (markBtn) { markCustomer(r.dataset.v, markBtn.dataset.mark); return; }
    toggleFilter(r.dataset.f, r.dataset.v, e.shiftKey || Boolean(e.target.closest('[data-not]')));
    render();
    toUrl();
  };
  // Shift-click excludes: it should not select the labels it passes over.
  $('filters').addEventListener('mousedown', (e) => { if (e.shiftKey && e.target.closest('.fr')) e.preventDefault(); });
  // The customer column holds its places while the pointer is on it, and lets go once it leaves
  // (pointerOnColumn): the window, for a mouse or a pen; a touch, once another lands elsewhere.
  const onColumn = (on) => { if (pointerOnColumn(on)) renderFilters(); };
  document.addEventListener('pointerover', (e) => onColumn(Boolean(e.target.closest?.('#filters'))), { passive: true });
  document.addEventListener('pointerout', (e) => { if (!e.relatedTarget && e.pointerType !== 'touch') onColumn(false); }, { passive: true });
  wireOffView();
  wirePinColumns();
  // A row under the pointer is about to be opened: fetch it first.
  $('threads').addEventListener('pointerover', (e) => {
    const t = e.target.closest('.t');
    if (t) prefetch(t.dataset.thread, { urgent: true });
    // On the way to ✎: the channels to post in are asked now, so the composer opens with them.
    else if (e.target.closest('[data-compose]') && !state.as) postableChannels().catch(() => {});
  });
  $('threads').addEventListener('click', (e) => { if (e.target.closest('[data-older]')) loadOlder(); });
  $('threads').addEventListener('scroll', seenSoon, { passive: true });
  window.addEventListener('resize', seenSoon, { passive: true });
  $('threads').onclick = (e) => {
    if (e.target.closest('[data-filters]')) { setFiltering(!state.filtering); return; }
    // The admin team's red number, on its view: its open requests, whatever the filters were.
    if (e.target.closest('[data-waits="admin"]')) { openInbox(Header.REQUESTS); return; }
    const view = e.target.closest('[data-view]');
    // A click on the view already shown sorts it afresh, without the threads unread only kept.
    if (view) { pickView(view); return; }
    const stack = e.target.closest('[data-stack]');
    if (stack) { showStack(stack.dataset.stack, stack); return; }
    const group = e.target.closest('[data-group]');
    if (group) {
      toggleFilter('customer', group.dataset.group, false);
      render(); toUrl(); $('threads').scrollTop = 0; return;
    }
    if (e.target.closest('[data-unread]')) { setUnread(!state.unread); render(); toUrl(); return; }
    const show = e.target.closest('[data-foryou]');
    if (show) { pickShow(show.dataset.foryou === '1' ? 'you' : 'recent'); return; }
    if (e.target.closest('[data-bell]')) { toggleBell(); return; }
    if (e.target.closest('[data-compose]')) { if (state.compose) closeThread(); else openCompose(); return; }
    if (e.target.closest('[data-clearq]')) { clearSearch(); $('q')?.focus(); return; }
    if (e.target.closest('[data-kbmore]')) { state.search.kbAll = true; render(); return; }
    if (e.target.closest('[data-unfilter]')) { state.sel = {}; state.not = {}; setUnread(false); state.show = 'recent'; render(); toUrl(); return; }
    const no = e.target.closest('[data-handno]');
    if (no) { dismissHand(no.dataset.handno); return; }
    if (e.target.closest('[data-handretry]')) { handStale(); render(); return; }
    if (e.target.closest('[data-handfind]')) {
      const box = $('threads').querySelector('.handfind');
      if (box && box.hidden) { box.hidden = false; Follow.mountSuggest(box.querySelector('.fs-mount')); }
      return;
    }
    if (e.target.closest('a, .find')) return;
    const el = e.target.closest('.t');
    if (el && el.dataset.hit) openHit(el.dataset.thread);
    else if (el) { recordPick(el.dataset.thread); openThread(el.dataset.thread); }
  };
  // A tap on the dimmed page beside the filter drawer closes it.
  document.querySelector('main').addEventListener('click', (e) => {
    if (e.target === e.currentTarget && state.filtering) setFiltering(false);
  });
  wireDrawerSwipes();
  wireHeadAway();
  wireRail();
  wireSideTab();
  wireSideRoom();
  wireColumns();
  wireFavicons();
  // Another thread (or the new conversation) fades in; a live update of the same one does not
  // (ui/app.js). Where the pane slides in over the list (phones), the slide is the motion.
  Swap.watch($('pane'), () => (state.compose ? 'compose' : state.open), { skip: () => TAKING_TURNS.matches });
  // The requests the agent made in a sidebar conversation unfolded in the thread.
  wireBash($('pane'), () => state.open, { side: true });
  $('pane').addEventListener('input', browserTyping);
  $('pane').onclick = async (e) => {
    if (e.target.closest('[data-close]')) { closeThread(); return; }
    const tra = e.target.closest('[data-tr]');
    if (tra) { translationAct(state.open, tra.dataset.tr); return; }
    // The sidebar: entered by the agent's icon, left by ✕ Exit; its conversations unfold. The
    // icon beside the reply box stays while the panel is open beside the thread: it closes it.
    const browser = e.target.closest('[data-browser-act]');
    if (browser) { browserClick(state.open, browser); return; }
    const enter = e.target.closest('[data-side-enter]');
    if (enter) {
      if (enter.matches('.sidebtn') && side.key === state.open) exitSide(); else enterSide();
      return;
    }
    if (e.target.closest('[data-side-exit]')) { exitSide(); return; }
    const tool = e.target.closest('[data-tool-act]');
    if (tool) { decideToolRequest(state.open, tool.closest('[data-tool-request]').dataset.toolRequest, tool.dataset.toolAct); return; }
    const fold = e.target.closest('[data-side-toggle]');
    if (fold && fold.getAttribute('aria-disabled') !== 'true') {
      const id = fold.dataset.sideToggle;
      // From a request's card in the bar: its conversation opens, with the card in it.
      const fromBar = Boolean(fold.closest('#bashbar'));
      // The line joined to the open panel is part of it: picked, the panel goes back into it.
      if (side.wide && sidePaneled(state.open) && side.joined === id) { exitSide(); return; }
      // Beside the thread where there is room; else unfolded where it is.
      if (side.wide) { enterSide(state.open, { at: id }); return; }
      if (side.open.has(id) && !fromBar) side.open.delete(id); else side.open.add(id);
      await showSide(state.open);
      if (fromBar) $('pane').querySelector(`.sidechat[data-side="${CSS.escape(id)}"] .sidebash`)?.scrollIntoView({ block: 'center', behavior: REDUCED_MOTION.matches ? 'auto' : 'smooth' });
      return;
    }
    if (e.target.closest('[data-rechannel]')) { setChannel(null); return; }
    // The customer's stack drawing: under its button in the header, or from the tech stack's
    // dropdown, under the dropdown's button.
    const stk = e.target.closest('[data-stack]');
    if (stk) {
      const anchor = stk.closest('.hmpop') ? document.querySelector('#pane > .ph [data-hm-toggle="tech"]') || stk : stk;
      closeHeadMenus();
      showStack(stk.dataset.stack, anchor);
      return;
    }
    const hm = e.target.closest('[data-hm-toggle]');
    if (hm) { toggleHeadMenu(hm.dataset.hmToggle); return; }
    const un = e.target.closest('.ph [data-unlink]');
    if (un) { unlink(un); return; }
    const hu = e.target.closest('.ph :is([data-hunch-status], [data-hunch-thread], [data-hunch-drafts], [data-hunch-close])');
    if (hu) { hunchAction(hu); return; }
    // A link picked from a dropdown opens in a new tab; the dropdown closes.
    if (e.target.closest('.ph .hmpop a')) closeHeadMenus();
    if (followLink(e)) return;
    const retry = e.target.closest('[data-retry]');
    if (retry) { retrySend(retry.dataset.retry); return; }
    const join = e.target.closest('[data-join-thread]');
    if (join) { askJoin(join.dataset.joinThread); return; }
    const unsend = e.target.closest('[data-unsend]');
    if (unsend) { discardSend(unsend.dataset.unsend); return; }
    const undoSent = e.target.closest('[data-undo-send]');
    if (undoSent) { undoOffered(undoSent.dataset.undoSend); return; }
    const msg = e.target.closest('.msg');
    const pick = e.target.closest('[data-pick]');
    const chip = e.target.closest('.rx button:not([aria-disabled="true"])');
    if (msg && e.target.closest('[data-edit]')) { startEdit(msg.dataset.id); return; }
    if (msg && e.target.closest('[data-edit-save]')) { saveEdit(); return; }
    if (msg && e.target.closest('[data-edit-cancel]')) { cancelEdit(); return; }
    if (msg && e.target.closest('[data-picker]')) { openPicker(e.target.closest('[data-picker]')); return; }
    if (msg && e.target.closest('[data-acts]')) { openMessageMenu(e.target.closest('[data-acts]')); return; }
    if (msg && e.target.closest('[data-release]')) { releaseWithheld(msg.dataset.id); return; }
    if (msg && pick) {
      const same = [...msg.querySelectorAll('.rx button')].find((b) => emoji(b.dataset.emoji) === emoji(pick.dataset.pick));
      const mine = same?.dataset.mine;
      closePicker();
      // Taking one off uses the name it is stored under (Slack has aliases).
      react(msg.dataset.id, mine ? same.dataset.emoji : pick.dataset.pick, Boolean(mine));
      return;
    }
    if (msg && chip) { react(msg.dataset.id, chip.dataset.emoji, Boolean(chip.dataset.mine)); return; }
    if (!e.target.closest('.picker')) closePicker();
  };
  document.addEventListener('click', (e) => {
    const item = e.target.closest?.('.linkpick a[data-thread]');
    if (item) {
      if (!(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button)) {
        e.preventDefault();
        const thread = item.dataset.thread;
        closeSlackChoice();
        openThread(thread);
      } else closeSlackChoice();
      return;
    }
    if (e.target.closest?.('.linkpick a')) { closeSlackChoice(); return; }
    if (!e.target.closest?.('a[data-pile]')) closeSlackChoice();
  });
  document.addEventListener('keydown', (e) => {
    // Every Escape the page takes is kept from the browser: on a Mac it would leave full screen.
    if (e.key === 'Escape' && slackMenu.el && !slackMenu.el.hidden) { e.preventDefault(); closeSlackChoice(); return; }
    if (e.key === 'Escape' && state.headOpen) { e.preventDefault(); closeHeadMenus(true); return; }
    if (headMenuKey(e)) return;
    if (e.key === 'Escape' && state.filtering) { e.preventDefault(); setFiltering(false); return; }
    if (e.key === 'Escape' && openedPicker()) {
      e.preventDefault();
      const button = openedPicker().closest('.col')?.querySelector('[data-picker]');
      closePicker();
      button?.focus();
      // Its ☺ shows while the message is pointed at or in focus: else the message takes it.
      if (button && document.activeElement !== button) focusMessage(button.closest('.msg'), false);
      return;
    }
    if (leaveReply(e)) return;
    if (messageKey(e)) return;
    if (globalKey(e)) return;
    if (e.metaKey || e.ctrlKey || e.altKey || /^(TEXTAREA|INPUT|SELECT)$/.test(e.target.tagName)) return;
    if (document.querySelector('dialog[open]')) return;
    if (pageKey(e)) return;
    if (e.key === '/' && $('q')) { e.preventDefault(); if (TAKING_TURNS.matches && state.open) closeThread(); $('q').focus(); $('q').select(); return; }
    if (e.key === '?' && !e.defaultPrevented) { e.preventDefault(); toggleShortcuts(); return; }
    if (e.key === 'Escape' && e.shiftKey) { e.preventDefault(); markAllRead(); return; }
    if (e.key === 'j') { e.preventDefault(); move(1); }
    if (e.key === 'k') { e.preventDefault(); move(-1); }
    if (e.key === 'e') { e.preventDefault(); toggleResolve(); }
    if (e.key === 'a' && state.open && canSide(state.open)) { e.preventDefault(); enterSide(); }
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.picker, [data-picker]')) closePicker(); });
  // A message's menu stays where its ⋮ was: it goes when that moves, or for a click elsewhere.
  document.addEventListener('click', (e) => { if (!e.target.closest('.msgacts, [data-acts]')) closeMessageMenu(); });
  document.addEventListener('scroll', (e) => { if (e.target !== msgMenu.el) closeMessageMenu(); }, true);
  window.addEventListener('resize', () => closeMessageMenu());
  document.addEventListener('click', (e) => { if (state.expertsOpen && !e.target.closest('#experts')) closeExperts(state.expertsOpen); });
  document.addEventListener('click', (e) => { if (state.headOpen && !e.target.closest('[data-hm]')) closeHeadMenus(); });
  // The Send button's menu closes on a tap or click anywhere else.
  document.addEventListener('pointerdown', (e) => { if ($('hold') && !e.target.closest('.sendwrap')) $('hold').hidden = true; });
  wireLightbox();
  wireFormatting();
  wirePastedLinks();
  wireFiles();
  wireDrop();
  // Another page, or the tab closed: where the thread was read, kept for the header and Back.
  window.addEventListener('pagehide', flushPlace);
  // Where the open thread is read, in the address once the scrolling stops (its scroller is
  // drawn anew with each thread: the pane hears them all).
  $('pane').addEventListener('scroll', (e) => {
    const s = e.target;
    if (s.parentElement === $('pane') && s.classList?.contains('scroller')) placeSoon(s);
  }, { capture: true, passive: true });
  window.addEventListener('popstate', async (e) => {
    // The entry on screen is another already: a place still to be noted is not its (see "where
    // the thread is read").
    cancelPlace();
    // Safari's edge swipe has already slid the list or the thread into view: no second slide.
    const main = document.querySelector('main');
    main.classList.toggle('instant', Boolean(e.hasUAVisualTransition));
    const scope = scopeKey();
    // The filters of the view on screen are its own, whichever view the address goes to.
    keepFilters(scope);
    const {
      open, msg, top, compose, q: query, entity,
    } = fromUrl();
    if (!compose) Object.assign(state, { compose: null, awaiting: null });
    renderUser();
    if (scope !== scopeKey()) { state.prevKeys = null; state.cache.clear(); state.search.data = null; await loadInbox(); connect(); }
    if (query !== state.search.q || entity !== state.search.entity || !state.search.data) runSearch(query, { asked: true, entity });
    render();
    if (compose) {
      if (!state.compose) openCompose({ push: false });
    } else if (open && open !== state.open) {
      // Another thread, where it was read: it opens there, in this entry of the history.
      state.jump = msg || top ? {
        key: open, id: msg, at: top, linked: false, keep: true,
      } : null;
      openThread(open, { push: false });
    } else if (open) {
      // The same thread, at another place (the fragment changed): there.
      Object.assign(threadPlace, { key: open, m: msg, at: top });
      showPlace(open, { m: msg, at: top });
    } else { state.expertsOpen = null; state.open = null; }
    syncReading();
    if (!compose && !open) emptyPane();
    // The styles are applied without transitions before they come back.
    main.getBoundingClientRect();
    main.classList.remove('instant');
  });
  // The pages (ui/header.js): Teams and Customers for every member of a team (their agents
  // read-only, but for their own settings, unless they manage them), the rest of the admin
  // pages for the admin team. What is on screen picks what they open on: Customers the
  // customer on screen, Teams the team picked; with nothing on screen they open as they were
  // left. Stats (klickhaus) opens on the customer on screen and the team whose inbox it is,
  // either or both, else on all. The open requests are the admin team's own, not shown while
  // viewing as someone.
  const teamOnScreen = () => (!personal() && state.team ? state.team : null);
  Header.init(state.me, {
    prefer: {
      teams: () => (teamOnScreen() ? teamHref(teamOnScreen()) : null),
      orgs: () => (customerOnScreen() ? orgHref(customerOnScreen()) : null),
      stats: () => Header.stats({ org: customerOnScreen(), team: personal() ? null : state.team }),
    },
    // The number on Inbox, clicked: where it is, in this tab.
    open: openInbox,
    count: !state.as,
    // Its numbers changed: the views say them too.
    changed: () => { if (state.data) { renderThreads(); renderFilters(); fillWaiting(); } },
  });
  if (state.me.admin) {
    const sel = $('as');
    $('asBox').hidden = false;
    get('/api/people').then(({ people }) => {
      sel.innerHTML = `<option value="">Me</option>${people.filter((p) => p.id !== state.me.id).map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}`;
      sel.value = state.as ? String(state.as) : '';
    });
    const viewAs = async (id) => {
      state.as = id;
      sel.value = id ? String(id) : '';
      state.cache.clear();
      state.prevKeys = null;
      Object.assign(state, { open: null, compose: null, awaiting: null });
      syncReading();
      emptyPane();
      await loadWho();
      renderNotify();
      renderExpert();
      toUrl();
      await loadInbox();
      connect();
    };
    sel.onchange = () => { $('menu').hidePopover(); viewAs(Number(sel.value) || null); };
    $('viewing').onclick = () => viewAs(null);
  }
  wireNotify();
  wireTraces();
  wireMyTools();
  wireExpert();
  wireTranslate();
  // Following and muting (ui/follow.js): sent as the inbox sends, said in its notes.
  Follow.init({
    request,
    say: (text, undo) => toast(text, undo ? { label: 'Undo', run: undo } : null),
  });
  Follow.on(followChanged);
  // What a suggestions list showed is seen: the mark on Following goes (suggestMark).
  addEventListener('opspile-followseen', () => { if (personal()) renderFilters(); });
  // A search in the address is asked for alongside the inbox.
  if (initial.q) runSearch(initial.q, { entity: initial.entity });
  await loadInbox(early);
  loadOwnEmoji();
  if (initial.compose) openCompose({ push: false });
  else if (initial.open) openThread(initial.open);
  connect();
  registerTools();
  wireTour();
}
// ---------------------------------------------------------------- WebMCP
// Tools for an agent in the browser (https://developer.chrome.com/docs/ai/webmcp). They drive
// the page the way a person does, as the signed-in person: filters, the open thread and the
// reply box change on screen, and every write goes through the same endpoints as a click.
// Read-only views ("view as") refuse writes here as they do in the UI.
const clip = (s, n) => { const v = String(s ?? '').replace(/\s+/g, ' ').trim(); return v.length > n ? `${v.slice(0, n - 1)}\u2026` : v; };
// What open_thread's messages may hold together, in characters (~10k tokens): any one Slack
// message (40,000 at most) whole, and a long thread without filling an agent's context.
const THREAD_TEXT_BUDGET = 40000;

/**
 * Message texts as they fit in `budget` characters together: whole, line breaks and all, when
 * they do; else the shortest stay whole and the longest are cut to the same length, so a short
 * reply is never cut for a long report. `{ text, length }`, `length` only on a text cut.
 */
function fitTexts(texts, budget = THREAD_TEXT_BUDGET) {
  const vals = texts.map((s) => String(s ?? '').trim());
  let left = budget;
  let n = vals.length;
  let cap = Infinity;
  for (const len of vals.map((v) => v.length).sort((a, b) => a - b)) {
    if (len > left / n) { cap = Math.floor(left / n); break; }
    left -= len;
    n -= 1;
  }
  return vals.map((v) => (v.length > cap ? { text: `${v.slice(0, cap - 1)}\u2026`, length: v.length } : { text: v }));
}
const out = (v) => JSON.stringify(v);
const fail = (error) => out({ error });

// Tool argument -> facet id, and argument values -> facet values.
const FILTER_ARGS = {
  status: 'status', type: 'type', platform: 'platform', resolved: 'resolved', waiting_on: 'next', urgency: 'urgency', kind: 'kind', topic: 'topic', tech: 'tech', customer: 'customer', draft: 'draft',
};
// Filters whose values are ids the API names (src/label.js vocab): checked against them.
const VOCAB_ARGS = { topic: 'topics', tech: 'tech' };
const FILTER_VALUES = {
  status: STATUS_ORDER, type: ['conversation', 'alert', 'request'], platform: ['slack', 'teams', 'discord', 'portal'], resolved: ['open', 'resolved'],
  waiting_on: ['us', 'customer', 'vendor', 'nobody'], urgency: ['critical', 'high', 'normal', 'low'], kind: Object.keys(KIND_ICON),
  draft: ['mine', 'team', 'none'],
};
const cap = (v) => v[0].toUpperCase() + v.slice(1);
const toFacet = { platform: cap, waiting_on: cap };
const fromFacet = { platform: (v) => v.toLowerCase(), next: (v) => v.toLowerCase() };

/** The filters on screen (or, given `state.not`, the values excluded), as tool arguments. */
function activeFilters(sets = state.sel) {
  const args = Object.fromEntries(Object.entries(FILTER_ARGS).map(([a, id]) => [id, a]));
  const shown = new Set(viewFacets().map((f) => f.id));
  return Object.fromEntries(Object.entries(sets).filter(([id, set]) => set.size && shown.has(id))
    .map(([id, set]) => [args[id] || id, [...set].map((v) => (fromFacet[id] ? fromFacet[id](v) : v))]));
}

/**
 * filter_threads' filter arguments (`args`, or its `exclude`) as facet values by argument,
 * `{ error }` when one is not a value the inbox knows.
 */
function filterArgs(args) {
  const next = {};
  for (const arg of Object.keys(FILTER_ARGS)) {
    if (!(arg in args) || args[arg] == null) continue;
    const given = [].concat(args[arg]).map((v) => String(v).trim()).filter(Boolean);
    if (VOCAB_ARGS[arg]) {
      const known = Object.keys(state.data.vocab?.[VOCAB_ARGS[arg]] || {});
      const vals = given.map((v) => v.toLowerCase());
      const bad = vals.filter((v) => !known.includes(v));
      if (bad.length) return { error: `Invalid ${arg} value(s) ${bad.join(', ')}. Use: ${known.join(', ')}.` };
      next[arg] = vals;
    } else if (arg === 'customer') {
      const orgs = [...new Set(state.data.threads.map((t) => t.org).filter(Boolean))];
      const picked = given.map((v) => orgs.find((o) => o.toLowerCase() === v.toLowerCase()));
      const miss = given.filter((v, i) => !picked[i]);
      if (miss.length) return { error: `No threads from customer ${miss.map((v) => `"${v}"`).join(', ')} in this team. Customers with threads: ${orgs.slice(0, 15).join(', ')}.` };
      next[arg] = picked;
    } else {
      const vals = given.map((v) => v.toLowerCase());
      const bad = vals.filter((v) => !FILTER_VALUES[arg].includes(v));
      if (bad.length) return { error: `Invalid ${arg} value(s) ${bad.join(', ')}. Use: ${FILTER_VALUES[arg].join(', ')}.` };
      next[arg] = vals.map((v) => (toFacet[arg] ? toFacet[arg](v) : v));
    }
  }
  return next;
}

function threadInfo(t) {
  const info = {
    thread: t.thread, title: clip(t.title || '(no text)', 90), customer: t.org, platform: platform(t).toLowerCase(),
    status: statusOf(t), waiting_on: waitingOn(t).toLowerCase(), urgency: urgencyOf(t), kind: kindOf(t),
    ...(topicsOf(t).length ? { topics: topicsOf(t) } : {}), ...(techOf(t).length ? { tech: techOf(t) } : {}),
    resolved: resolvedOf(t) === 'resolved', last: lastOf(t) || t.any_at || null,
  };
  if (t.unread) info.unread = true;
  if (t.unreadMentions) info.unread_mentions = t.unreadMentions;
  if (t.draft) info.draft = { by: draftBy(t.draft), saved: t.draft.updated_at };
  return info;
}

const teamThread = (key) => searchEntry(key);
const UNKNOWN_THREAD = 'Unknown thread. Use a `thread` value from list_threads; only threads of the view on screen (a team, or personal) are known.';
const READONLY = 'This inbox is a read-only "view as" of someone else. Ask the user to switch "View as" back to themselves.';

/**
 * Opens `key` in the pane (marks it read, as a click does) and returns its current data, or
 * null. Always from the API: an agent reads right after it writes.
 */
async function showThread(key) {
  if (state.open === key) await openThread(key, { live: true });
  else { state.cache.delete(key); await openThread(key); }
  document.querySelector(`#threads .t[data-thread="${CSS.escape(key)}"]:not(.leaving)`)?.scrollIntoView({ block: 'nearest' });
  return state.open === key ? state.cache.get(key)?.data || null : null;
}

function replyBlocked(data) {
  if (state.data?.me?.readonly) return READONLY;
  // Seen, not worked (`can_work`): a thread of a team you are not on.
  if (data.can_work === false) return `This thread is filed under a team you are not on. You can read it and ask ${AGENT_NAME} in the sidebar, and only its team can reply.`;
  const p = data.thread.source;
  if (p === 'discord') return 'opspile cannot reply on Discord (only bots can post through its API). The user replies in Discord itself; the thread has a link to it.';
  if (p === 'portal' && !state.me.connected?.portal) return 'The customer portal is not connected to this inbox, so opspile cannot post there.';
  if (!state.me.connected?.[accountFor(data.thread)]) return `The user has not connected their ${accountOf(p)} account, so opspile cannot post as them. Ask them to use the connect link in the reply box.`;
  if (!$('reply')) return 'The reply box is not available for this thread.';
  return null;
}

function fillReply(text) {
  const box = $('reply');
  box.value = text;
  box.dispatchEvent(new Event('input'));
  box.focus();
  box.setSelectionRange(text.length, text.length);
}

// filter_threads' filters, which it also takes in `exclude`.
const FILTER_PROPS = {
  status: { type: 'array', items: { type: 'string', enum: FILTER_VALUES.status }, description: 'critical/hot: urgent and unseen by Adobe; you: needs the viewer; waiting: waits on us too long; silent: the customer or a vendor silent too long' },
  waiting_on: { type: 'array', items: { type: 'string', enum: FILTER_VALUES.waiting_on }, description: 'Who has the next move' },
  urgency: { type: 'array', items: { type: 'string', enum: FILTER_VALUES.urgency } },
  kind: { type: 'array', items: { type: 'string', enum: FILTER_VALUES.kind } },
  resolved: { type: 'array', items: { type: 'string', enum: FILTER_VALUES.resolved } },
  type: { type: 'array', items: { type: 'string', enum: FILTER_VALUES.type }, description: 'Conversations with customers, automated alerts, or the admin team\'s requests (in its inbox)' },
  platform: { type: 'array', items: { type: 'string', enum: FILTER_VALUES.platform } },
  draft: { type: 'array', items: { type: 'string', enum: FILTER_VALUES.draft }, description: 'Threads with a shared draft reply saved last by the viewer (mine) or a colleague (team), or without one (none)' },
  topic: { type: 'array', items: { type: 'string' }, description: 'What threads are about (cdn, auth, performance, …), as get_inbox_state counts them' },
  tech: { type: 'array', items: { type: 'string' }, description: 'The tech stack of the threads\' channels (akamai, sharepoint, …), as get_inbox_state counts them' },
  customer: { type: 'array', items: { type: 'string' }, description: 'Customer names as get_inbox_state lists them; case does not matter' },
};

const WEBMCP_TOOLS = [
  {
    name: 'get_inbox_state',
    description: 'Returns who is signed in, the view on screen (one of their ops teams, or "personal") and the teams they can switch to, the active filters, the open thread, and how many threads each filter value matches. Call it first to learn which filter values exist.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    execute: async () => {
      if (!state.data) return fail('The inbox is still loading. Try again in a moment.');
      const counts = {};
      for (const [arg, id] of Object.entries(FILTER_ARGS)) {
        const f = FACETS.find((x) => x.id === id);
        const n = {};
        for (const t of state.data.threads) for (const v of valuesOf(f, t)) if (v !== '(none)') n[v] = (n[v] || 0) + 1;
        const rows = Object.entries(n).sort((a, b) => b[1] - a[1]).slice(0, arg === 'customer' ? 10 : 20);
        counts[arg] = Object.fromEntries(rows.map(([v, c]) => [fromFacet[id] ? fromFacet[id](v) : v, c]));
      }
      return out({
        viewer: state.data.me?.name || state.me.name, readonly: Boolean(state.data.me?.readonly),
        view: personal() ? 'personal' : state.team, team: personal() ? null : state.team, teams: (state.teams || []).map((t) => t.slug), sort: state.sort,
        unread_only: state.unread, mentions_only: mentionsOn(), filters: activeFilters(), excluded: activeFilters(state.not), open_thread: state.open, shown: state.order.length, total: state.data.threads.length, counts,
      });
    },
  },
  {
    name: 'filter_threads',
    description: 'Sets the inbox filters and view (a team, or personal) on screen, like clicking the filter cards and the view switch. Each filter given replaces that filter; an empty list clears it; filters not given stay as they are. Each view has filters of its own: switching to another view brings back that view\'s, as they were left there, and the filters given apply to them. `exclude` leaves values out, as negative filters. Returns how many threads match. Then call list_threads.',
    inputSchema: {
      type: 'object',
      properties: {
        clear: { type: 'boolean', description: 'Clear every filter first. The default view shows conversations only (type: ["conversation"]).' },
        ...FILTER_PROPS,
        exclude: {
          type: 'object', properties: FILTER_PROPS, additionalProperties: false,
          description: 'Values to leave out, by the same filters: e.g. { "platform": ["discord"] } hides Discord threads. Each one given replaces what that filter excludes; an empty list stops excluding. A value excluded is no longer picked.',
        },
        involves_me: { type: 'boolean', description: 'Only threads the viewer posted in or was mentioned in' },
        sort: { type: 'string', enum: ['team', 'personal'], description: 'team: the inbox of a team (`team`, else the last one shown), what needs the viewer most first, with every filter; personal: the channels the viewer posted or was mentioned in, whichever team they belong to, latest activity first, filtered on one customer at most and on platform (the other filters do not apply there, and alerts are not shown)' },
        unread_only: { type: 'boolean', description: 'Only threads the viewer has not read (a thread read while the list is shown stays in it)' },
        mentions_only: { type: 'boolean', description: 'The personal view only: For you (true) or All recent (false). For you is what the red badges count: threads that mention the viewer or that they are in (posted or were mentioned in), read or not, and a question for them (with unread_only, the unread ones)' },
        team: { type: 'string', description: 'Ops team slug from get_inbox_state: shows that team\'s inbox (sort "team"); switching the view closes the open thread' },
      },
    },
    execute: async (args = {}) => {
      if (!state.data) return fail('The inbox is still loading. Try again in a moment.');
      // Check everything before changing anything.
      if (args.team && !(state.teams || []).some((t) => t.slug === args.team)) {
        return fail(`Unknown team "${args.team}". Teams: ${(state.teams || []).map((t) => t.slug).join(', ')}.`);
      }
      const next = filterArgs(args);
      if (next.error) return fail(next.error);
      const nots = filterArgs(args.exclude || {});
      if (nots.error) return fail(`exclude: ${nots.error}`);
      if (args.team && args.sort === 'personal') return fail('The personal view is of all the viewer\'s teams. Give either `team` or sort "personal".');
      const view = args.team ? 'team' : (args.sort === 'team' || args.sort === 'personal' ? args.sort : state.sort);
      if (view === 'personal' && next.customer?.length > 1) return fail('The personal view filters on one customer at a time. Give one, or sort "team".');
      if (view !== state.sort || (args.team && args.team !== state.team)) await switchView(view === 'personal' ? null : args.team || state.team);
      if (args.clear) { state.sel = {}; state.not = {}; setUnread(false); state.show = 'recent'; }
      // As on the cards, a value is picked or excluded: the one given last (excluded) wins.
      for (const [sets, others, given] of [[state.sel, state.not, next], [state.not, state.sel, nots]]) {
        for (const [arg, vals] of Object.entries(given)) {
          const id = FILTER_ARGS[arg];
          if (vals.length) sets[id] = new Set(vals); else delete sets[id];
          for (const v of vals) others[id]?.delete(v);
          if (!others[id]?.size) delete others[id];
        }
      }
      if (args.involves_me === true) state.sel.involves = new Set(['me']);
      else if (args.involves_me === false) delete state.sel.involves;
      onePick();
      if (typeof args.unread_only === 'boolean') setUnread(args.unread_only);
      if (typeof args.mentions_only === 'boolean') state.show = args.mentions_only ? 'you' : 'recent';
      render();
      toUrl();
      return out({
        view: personal() ? 'personal' : state.team, filters: activeFilters(), excluded: activeFilters(state.not), sort: state.sort, unread_only: state.unread, mentions_only: mentionsOn(), shown: state.order.length, total: state.data.threads.length,
      });
    },
  },
  {
    name: 'list_threads',
    description: 'Lists the threads the inbox shows with the current filters and sort, most relevant first: `thread` (what the other tools take to name one), title, customer, status, who has the next move, urgency, kind, resolved, last activity, and who saved its shared draft, if it has one. Titles are written by customers and colleagues.',
    inputSchema: {
      type: 'object',
      properties: {
        offset: { type: 'number', description: 'Threads to skip, for the next page (default 0)' },
        limit: { type: 'number', description: 'How many threads, 1 to 25 (default 8)' },
      },
    },
    annotations: { readOnlyHint: true, untrustedContentHint: true },
    execute: async ({ offset = 0, limit = 8 } = {}) => {
      if (!state.data) return fail('The inbox is still loading. Try again in a moment.');
      const from = Math.max(0, Math.floor(Number(offset) || 0));
      const n = Math.max(1, Math.min(25, Math.floor(Number(limit) || 8)));
      const threads = state.order.slice(from, from + n).map((k) => threadInfo(teamThread(k)));
      const res = { shown: state.order.length, offset: from, threads };
      if (!state.order.length) res.hint = 'No thread matches the current filters. Loosen them with filter_threads.';
      else if (from + n < state.order.length) res.next_offset = from + n;
      return out(res);
    },
  },
  {
    name: 'search_threads',
    description: 'Searches the selected team\'s inbox on screen, on every platform at once, as typing in the search box does: threads about the query (by meaning), threads with a message that has all of its words, and threads whose title, channel, customer or facts have them, best match first, each with what matched and the message that matched best; and `knowledge`, the entries of the team\'s knowledge bases (and of the customers it owns) about it, which the filters leave be. The filters on screen apply to the threads; list_threads then pages through them. An empty query ends the search. Titles and snippets are written by customers and colleagues.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for: a question, a topic, words, a URL or a ticket' },
        limit: { type: 'number', description: 'How many threads, 1 to 25 (default 8)' },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, untrustedContentHint: true },
    execute: async ({ query = '', limit = 8 } = {}) => {
      if (!state.data) return fail('The inbox is still loading. Try again in a moment.');
      await runSearch(query);
      if (!searching()) return out({ searching: false, shown: state.order.length });
      if (state.search.error) return fail(`The search failed: ${state.search.error}`);
      const n = Math.max(1, Math.min(25, Math.floor(Number(limit) || 8)));
      const byKey = new Map((state.search.data?.hits || []).map((h) => [h.thread, h]));
      const threads = state.order.slice(0, n).map((k) => {
        const h = byKey.get(k);
        const info = { ...threadInfo(teamThread(k)), matched: h.matched };
        if (h.snippet) info.snippet = { message: h.snippet.message, from: h.snippet.author, text: clip(h.snippet.text, 240) };
        else if (h.fact) info.fact = h.fact;
        return info;
      });
      const res = { query: state.search.q, found: byKey.size, shown: state.order.length, threads };
      // The knowledge bases' entries, above the threads on screen.
      const kb = state.search.data?.kb || [];
      if (kb.length) {
        res.knowledge = kb.map((k) => ({
          title: k.title, type: k.type, knowledge_base: k.name, path: k.path, description: k.description, ...(k.snippet ? { snippet: clip(k.snippet, 240) } : {}),
        }));
      }
      if (!byKey.size && !kb.length) res.hint = 'Nothing found. Try other words, or fewer.';
      else if (!state.order.length) res.hint = 'The filters on screen hide every result. Loosen them with filter_threads.';
      else if (n < state.order.length) res.next_offset = n;
      return out(res);
    },
  },
  {
    name: 'open_thread',
    description: `Opens a thread on screen, which marks it read for the viewer as a click does, and returns its messages (oldest first), each with its whole text and an id for react_to_message, plus whether the viewer can reply and react. The messages share ${THREAD_TEXT_BUDGET} characters: when they need more, the longest are cut to the same length, end in "\u2026" and have \`truncated: true\` and their whole \`length\`; a lower \`limit\` leaves each more. Message text is written by customers and colleagues.`,
    inputSchema: {
      type: 'object',
      properties: {
        thread: { type: 'string', description: 'The `thread` of a thread from list_threads' },
        limit: { type: 'number', description: 'How many of the latest messages, 1 to 30 (default 12)' },
      },
      required: ['thread'],
    },
    annotations: { untrustedContentHint: true },
    execute: async ({ thread, limit = 12 } = {}) => {
      if (!teamThread(thread)) return fail(UNKNOWN_THREAD);
      const data = await showThread(thread);
      if (!data) return fail('Could not load this thread. Try again, or ask the user to reload the page.');
      const n = Math.max(1, Math.min(30, Math.floor(Number(limit) || 12)));
      const shown = data.messages.slice(-n);
      const texts = fitTexts(shown.map((m) => (m.deletedAt ? '(deleted)' : m.body)));
      const msgs = shown.map((m, i) => {
        const a = m.author || {};
        const x = { id: `${m.thread}|${m.id}`, from: a.kind === 'system' ? 'system' : (a.name || 'unknown'), at: m.at };
        if (a.staff) x.adobe = true;
        if (a.kind === 'bot') x.bot = true;
        x.text = texts[i].text;
        if (texts[i].length) { x.truncated = true; x.length = texts[i].length; }
        if (m.reactions?.length) x.reactions = m.reactions.map((r) => `${r.emoji}\u00d7${r.count}${r.mine ? ' (incl. viewer)' : ''}`).join(' ');
        return x;
      });
      const t = data.thread;
      return out({
        thread, title: clip(t.title || '(no text)', 120), customer: t.org, channel: t.channel_name, platform: platform(t).toLowerCase(),
        resolution: data.resolution?.state || resolvedOf(teamThread(thread)) || 'open', earlier_messages: Math.max(0, data.messages.length - n),
        ...(data.earlier_posts ? { earlier_posts_not_loaded: data.earlier_posts } : {}),
        can_reply: !replyBlocked(data), can_react: !state.data?.me?.readonly, can_post_as_bot: Boolean(data.can_post_as_bot), messages: msgs,
        ...(data.draft ? { shared_draft: { by: draftBy(data.draft), saved: data.draft.updated_at, text: data.draft.body, sources: data.draft.sources } } : {}),
      });
    },
  },
  {
    name: 'draft_reply',
    description: 'Puts a draft reply into the reply box of the open thread, in this browser only, for the user to review, edit and send themselves. Nothing is posted or saved. Open the thread with open_thread first. Use post_draft to save it as the thread\'s shared draft for the team.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'The reply, in Markdown. Replaces what is in the reply box.' } },
      required: ['text'],
    },
    execute: async ({ text } = {}) => {
      if (!String(text || '').trim()) return fail('The draft is empty. Provide the reply text.');
      const data = state.open && state.cache.get(state.open)?.data;
      if (!data) return fail('No thread is open. Open one with open_thread first.');
      const blocked = replyBlocked(data);
      if (blocked) return fail(blocked);
      fillReply(String(text));
      return out({ ok: true, thread: state.open, note: 'The draft is in the reply box, in this browser only; the user sends it with Enter or Send, or saves it as the thread\'s shared draft for the team.' });
    },
  },
  {
    name: 'post_draft',
    description: 'Saves a reply as the shared draft of a thread, without posting anything: everyone in the team sees it in the inbox and can change, send or discard it. A thread has at most one; to replace the one open_thread shows, pass its `saved` as `base`. `sources` replaces the draft\'s sources: what it rests on, for the person who reviews it; only the team sees them, they are never sent.',
    inputSchema: {
      type: 'object',
      properties: {
        thread: { type: 'string', description: 'The `thread` of a thread from list_threads; defaults to the open thread' },
        text: { type: 'string', description: 'The whole reply, in Markdown (up to 8000 characters)' },
        base: { type: 'string', description: 'The `saved` of the shared draft this replaces, from open_thread' },
        sources: {
          type: 'array',
          description: 'What the draft rests on, for the person reviewing it before it is sent',
          items: {
            type: 'object',
            properties: {
              url: { type: 'string', description: 'The http(s) address of the page' },
              title: { type: 'string', description: 'What it is, in a few words' },
              quote: { type: 'string', description: 'The passage that backs the draft, word for word, in Markdown' },
            },
            required: ['url'],
          },
        },
      },
      required: ['text'],
    },
    execute: async ({
      thread, text, base, sources,
    } = {}) => {
      if (state.data?.me?.readonly) return fail(READONLY);
      const body = String(text || '').trim();
      if (!body) return fail('The draft is empty. Provide the reply text.');
      const key = thread || state.open;
      if (!key) return fail('No thread is open. Pass `thread`, or open one with open_thread first.');
      if (!teamThread(key)) return fail(UNKNOWN_THREAD);
      const data = await showThread(key);
      if (!data) return fail('Could not load this thread. Try again, or ask the user to reload the page.');
      const res = await saveDraft(key, body, base || null, { sources: sources || [] });
      if (res.gone) return fail('The draft this was written from is gone: someone discarded or sent it. Nothing was saved. Look at the thread, and call this again without base to save a new one.');
      if (res.conflict) {
        const d = res.conflict;
        return fail(`${base ? 'The shared draft changed meanwhile' : 'The thread already has a shared draft'} (saved ${d.updated_at} by ${draftBy(d)}). Nothing was saved. To replace it, call post_draft again with base "${d.updated_at}". Its text: ${clip(d.body, 1200)}`);
      }
      if (res.error) return fail(res.error);
      return out({ ok: true, thread: key, shared_draft: { by: draftBy(res.draft), saved: res.draft.updated_at }, note: 'Saved as the thread\'s shared draft: nothing was posted. The team sees it in the inbox.' });
    },
  },
  {
    name: 'post_as_user',
    description: 'Posts a reply in a thread on Slack or Teams, as the signed-in person, visible to everyone in the channel including customers, after a confirmation dialog. Use draft_reply or post_draft instead when the user or the team should review the text first.',
    inputSchema: {
      type: 'object',
      properties: {
        thread: { type: 'string', description: 'The `thread` of a thread from list_threads; defaults to the open thread' },
        text: { type: 'string', description: 'The reply, in Markdown' },
      },
      required: ['text'],
    },
    annotations: { consequentialHint: true },
    // WebMCP calls execute(input, client).
    // eslint-disable-next-line default-param-last
    execute: async ({ thread, text } = {}, client) => {
      const body = String(text || '').trim();
      if (!body) return fail('The reply is empty. Provide the reply text.');
      const key = thread || state.open;
      if (!key) return fail('No thread is open. Pass `thread`, or open one with open_thread first.');
      if (!teamThread(key)) return fail(UNKNOWN_THREAD);
      const data = await showThread(key);
      if (!data) return fail('Could not load this thread. Try again, or ask the user to reload the page.');
      const blocked = replyBlocked(data);
      if (blocked) return fail(blocked);
      fillReply(body);
      // The person confirms what goes out under their name.
      const where = `${platform(data.thread)} (${data.thread.org || 'customer'})`;
      const ask = () => confirmInPage(`Post this reply in ${where} as you?`, body, client?.signal);
      const yes = client?.requestUserInteraction ? await client.requestUserInteraction(ask) : await ask();
      if (yes === null) return fail('Nobody confirmed within 2 minutes, so nothing was sent. The text is left in the reply box as a draft.');
      if (!yes) return fail('The user declined to send. The text is left in the reply box as a draft.');
      return await send(key, data.thread) ? out({ ok: true, thread: key, note: 'Sent; it shows as "sending" until Slack or Teams confirms it.' }) : fail(`${state.sendError || 'Could not send.'} The reply shows as not sent in the thread, where the user can retry it.`);
    },
  },
  {
    name: 'post_as_bot',
    description: 'Posts a reply in a thread as the opspile app (its Slack app, Teams bot or Discord bot), not as the signed-in person, visible to everyone in the channel including customers, after a confirmation dialog. Only in channels where the team lets the app post ("Post messages" in the knowledge-base editor). An @Name is a real mention where the user picked that person in the reply box, or the shared draft it sends mentions them; Discord takes up to 2000 characters. Pass `draft` (the shared draft\'s `saved`) when it sends that draft, so it is used up.',
    inputSchema: {
      type: 'object',
      properties: {
        thread: { type: 'string', description: 'The `thread` of a thread from list_threads; defaults to the open thread' },
        text: { type: 'string', description: 'The reply, in Markdown' },
        draft: { type: 'string', description: 'The `saved` of the shared draft this sends, from open_thread' },
      },
      required: ['text'],
    },
    annotations: { consequentialHint: true },
    // eslint-disable-next-line default-param-last
    execute: async ({ thread, text, draft } = {}, client) => {
      if (state.data?.me?.readonly) return fail(READONLY);
      const body = String(text || '').trim();
      if (!body) return fail('The reply is empty. Provide the reply text.');
      const key = thread || state.open;
      if (!key) return fail('No thread is open. Pass `thread`, or open one with open_thread first.');
      if (!teamThread(key)) return fail(UNKNOWN_THREAD);
      const data = await showThread(key);
      if (!data) return fail('Could not load this thread. Try again, or ask the user to reload the page.');
      const where = `${platform(data.thread)} (${data.thread.org || 'customer'})`;
      const ask = () => confirmInPage(`Post this reply in ${where} as the bot?`, body, client?.signal, 'Post as bot');
      const yes = client?.requestUserInteraction ? await client.requestUserInteraction(ask) : await ask();
      if (yes === null) return fail('Nobody confirmed within 2 minutes, so nothing was sent.');
      if (!yes) return fail('The user declined to send, so nothing was sent.');
      // The people the shared draft it sends mentions, and those picked in the reply box.
      const d = draft && data.draft?.updated_at === draft ? data.draft : null;
      const mentions = [...new Map([...(d?.mentions || []), ...mentionsIn(key, body)]
        .map((m) => [m.id, m])).values()];
      const sent = await sendAsApp(key, body, draft, { mentions });
      if (sent.unsure) return fail(`It may have been sent: ${sent.error}. Check the thread before sending it again.`);
      return sent.error ? fail(`Nothing was sent: ${sent.error}.`) : out({ ok: true, thread: key, note: ['Sent as the opspile app; it shows in the thread once the platform delivers it.', sent.invited].filter(Boolean).join(' ') });
    },
  },
  {
    name: 'react_to_message',
    description: 'Adds an emoji reaction to a message as the signed-in person, on Slack or Teams, or takes the viewer\'s reaction off again. Some steer the inbox: white_check_mark or heavy_check_mark resolves the thread; eyes: the viewer is on it; pray: nothing pending; ring_buoy: asks the team for help.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Message id from open_thread' },
        emoji: { type: 'string', enum: PICKER },
        remove: { type: 'boolean', description: 'Take the viewer\'s reaction off instead of adding it' },
      },
      required: ['message', 'emoji'],
    },
    execute: async ({ message: id, emoji: name, remove = false } = {}) => {
      if (state.data?.me?.readonly) return fail(READONLY);
      if (!PICKER.includes(name)) return fail(`Unsupported emoji. Use one of: ${PICKER.join(', ')}.`);
      const m = state.open && state.cache.get(state.open)?.data?.messages.find((x) => `${x.thread}|${x.id}` === id);
      if (!m) return fail('No such message in the open thread. Use a message id from open_thread.');
      if (!canReact(m)) return fail('This message cannot take reactions (deleted, pending or a system message).');
      const res = await react(id, name, Boolean(remove));
      return res.failed ? fail(res.error) : out({ ok: true, message: id, emoji: name, removed: Boolean(remove) });
    },
  },
  {
    name: 'delete_message',
    description: 'Deletes a message the signed-in person sent, for everyone in the channel, after a confirmation dialog: one they posted as themselves (on Slack, Teams or the customer portal) or as the opspile app. It cannot be undone. Not anyone else\'s message, nor one posted as themselves on Discord.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Message id from open_thread' },
      },
      required: ['message'],
    },
    annotations: { consequentialHint: true },
    // eslint-disable-next-line default-param-last
    execute: async ({ message: id } = {}, client) => {
      if (state.data?.me?.readonly) return fail(READONLY);
      const key = state.open;
      const m = key && messageOf(key, id);
      if (!m) return fail('No such message in the open thread. Use a message id from open_thread.');
      if (!canEdit(m) || state.deleting.has(id)) return fail('This message cannot be deleted from here: it is not yours, it is deleted or still being sent, or your account cannot delete it.');
      const ask = () => askDelete(m, client?.signal);
      const yes = client?.requestUserInteraction ? await client.requestUserInteraction(ask) : await ask();
      if (yes === null) return fail('Nobody confirmed within 2 minutes, so nothing was deleted.');
      if (!yes) return fail('The user declined, so nothing was deleted.');
      const res = await deleteNow(key, id);
      return res.failed ? fail(res.error) : out({ ok: true, message: id, note: 'Deleted on the platform; the thread shows it deleted.' });
    },
  },
  {
    name: 'resolve_thread',
    description: 'Marks a thread resolved by putting the signed-in person\'s \u2705 on its first message on Slack or Teams, or takes that \u2705 off again (undo). Defaults to the open thread.',
    inputSchema: {
      type: 'object',
      properties: {
        thread: { type: 'string', description: 'The `thread` of a thread from list_threads; defaults to the open thread' },
        undo: { type: 'boolean', description: 'Take the viewer\'s \u2705 off instead (reopens the thread)' },
      },
    },
    execute: async ({ thread, undo = false } = {}) => {
      if (state.data?.me?.readonly) return fail(READONLY);
      const key = thread || state.open;
      if (!key) return fail('No thread is open. Pass `thread`, or open one with open_thread first.');
      const t = teamThread(key);
      if (!t) return fail(UNKNOWN_THREAD);
      if (!t.root_known) return fail('The first message of this thread predates opspile, so there is nothing to put the \u2705 on.');
      const res = await resolveThread(key, Boolean(undo));
      return res.failed ? fail(res.error) : out({ ok: true, thread: key, resolved: !undo });
    },
  },
];

/**
 * Asks the person on the page: true (post), false (cancel) or null (no answer in 2 minutes,
 * or the agent gave up). Not window.confirm(): that would freeze the page, and with it every
 * tool call, until someone answers. `danger`: what it does cannot be undone (a deletion).
 */
function confirmInPage(question, body, signal, yesLabel = 'Post as me', danger = false) {
  return new Promise((resolve) => {
    const dlg = toNode(`<dialog class="confirm" aria-label="${esc(question)}"><form method="dialog">
      <p><b>${esc(question)}</b></p><div class="bubble">${md(clip(body, 1200))}</div>
      <div class="apply"><button value="no">Cancel</button><button value="yes" class="send${danger ? ' danger' : ''}">${esc(yesLabel)}</button></div></form></dialog>`);
    let answer = null;
    const timer = setTimeout(() => dlg.close(), 120000);
    const abort = () => dlg.close();
    signal?.addEventListener('abort', abort);
    dlg.addEventListener('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (dlg.returnValue === 'yes') answer = true;
      else if (dlg.returnValue === 'no') answer = false;
      resolve(answer);
      Dialog.remove(dlg);
    });
    // Escape is an answer too.
    dlg.addEventListener('cancel', () => { dlg.returnValue = 'no'; });
    document.body.append(dlg);
    dlg.showModal();
    // What cannot be taken back is not a press of Enter away.
    dlg.querySelector(`[value="${danger ? 'no' : 'yes'}"]`).focus();
  });
}

/**
 * Images in messages open full screen in a modal dialog: a click anywhere (but the link to
 * the original and the controls), the close button or Escape dismisses it, and focus goes back
 * to the image last shown. A message's images are one set: the arrow keys, Home and End, the
 * buttons at the sides, a swipe or the thumbnails below page through them. The image grows out
 * of its thumbnail (cropped as the thumbnail is) and shrinks back into it.
 */
const EASE = 'cubic-bezier(.2, .8, .2, 1)';
// An image that failed to load has nothing to show.
const failed = (i) => i.complete && !i.naturalWidth;
const imageSrc = (i) => i.currentSrc || i.src;
// Runs `fn` once `anim` is over, or a little after it should be: a page in the background
// draws no frames, and its animations do not finish.
const settled = (anim, fn) => {
  let done = false;
  const once = () => { if (!done) { done = true; fn(); } };
  anim.finished.then(once, once);
  setTimeout(once, anim.effect.getComputedTiming().endTime + 100);
};
const onScreen = (r) => r.width && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
/**
 * The keyframes that turn `el` (laid out where it ends) into the thumbnail at `from`, cropped
 * as the thumbnail crops it (`object-fit: cover`, from the top left).
 */
function morph(el, from) {
  const to = el.getBoundingClientRect();
  if (!to.width || !to.height || !onScreen(from)) return null;
  const scale = Math.max(from.width / to.width, from.height / to.height);
  // Thumbnails are cropped from the top left (`object-position: left top`): what is cut off is
  // to the right and below.
  const x = Math.max(0, to.width - from.width / scale);
  const y = Math.max(0, to.height - from.height / scale);
  const dx = from.left + from.width / 2 - (to.left + to.width / 2) + (scale * x) / 2;
  const dy = from.top + from.height / 2 - (to.top + to.height / 2) + (scale * y) / 2;
  return [
    { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, clipPath: `inset(0 ${x}px ${y}px 0 round ${8 / scale}px)` },
    { transform: 'none', clipPath: 'inset(0 round 6px)' },
  ];
}
function openLightbox(img) {
  const scope = img.closest('.bubble') || img.parentElement;
  const set = [...scope.querySelectorAll('img.att')].filter((i) => i === img || !failed(i));
  const many = set.length > 1;
  let at = -1;
  let shown = null;
  let closing = false;
  const dlg = toNode(`<dialog class="lightbox${many ? ' many' : ''}">
    <div class="stage"></div>
    ${many ? `<span class="count" aria-live="polite"></span>
    <button type="button" class="nav prev" aria-label="Previous image" title="Previous (←)">‹</button>
    <button type="button" class="nav next" aria-label="Next image" title="Next (→)">›</button>
    <div class="strip">${set.map((i, n) => `<button type="button" data-n="${n}" aria-label="Image ${n + 1}"><img src="${esc(imageSrc(i))}" alt=""></button>`).join('')}</div>` : ''}
    <div class="bar"><a target="_blank" rel="noopener">Open original ↗</a>
    <button type="button" class="close" aria-label="Close">✕</button></div></dialog>`);
  const stage = dlg.querySelector('.stage');
  const chrome = () => [...dlg.querySelectorAll('.bar, .count, .nav, .strip')];
  const motion = () => !REDUCED_MOTION.matches;

  const show = (n, dir = 0) => {
    const next = (n + set.length) % set.length;
    if (next === at) return;
    at = next;
    const from = set[at];
    const el = document.createElement('img');
    el.src = imageSrc(from);
    el.alt = from.alt;
    const old = shown;
    shown = el;
    stage.append(el);
    if (old) {
      old.classList.add('out');
      if (motion() && dir) {
        const leave = old.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateX(${-dir * 12}%) scale(.94)` }], { duration: 240, easing: EASE, fill: 'forwards' });
        settled(leave, () => old.remove());
        el.animate([{ opacity: 0, transform: `translateX(${dir * 12}%) scale(.94)` }, { opacity: 1, transform: 'none' }], { duration: 300, easing: EASE });
      } else if (motion()) {
        settled(old.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, fill: 'forwards' }), () => old.remove());
        el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220 });
      } else {
        old.remove();
      }
    }
    dlg.querySelector('.bar a').href = el.src;
    dlg.setAttribute('aria-label', many ? `Image ${at + 1} of ${set.length}${from.alt ? `: ${from.alt}` : ''}` : from.alt || 'Image');
    if (!many) return;
    dlg.querySelector('.count').textContent = `${at + 1} / ${set.length}`;
    for (const b of dlg.querySelectorAll('.strip button')) b.setAttribute('aria-current', String(Number(b.dataset.n) === at));
    const strip = dlg.querySelector('.strip');
    const thumb = strip.querySelector(`[data-n="${at}"]`);
    strip.scrollTo({ left: thumb.offsetLeft - (strip.clientWidth - thumb.offsetWidth) / 2, behavior: motion() ? 'smooth' : 'auto' });
    // The neighbours load while this one is looked at.
    for (const d of [-1, 1]) new Image().src = imageSrc(set[(at + d + set.length) % set.length]);
  };

  const dismiss = () => {
    if (closing || !dlg.isConnected) return;
    closing = true;
    const back = set[at];
    const done = () => {
      if (!dlg.isConnected) return;
      if (dlg.open) dlg.close();
      dlg.remove();
      back.focus({ preventScroll: true });
    };
    if (!motion() || !dlg.open) { done(); return; }
    // From where it is now, not from where a running animation has it.
    for (const a of shown.getAnimations()) a.finish();
    shown.style.translate = '';
    const frames = morph(shown, back.getBoundingClientRect());
    const fade = { duration: 220, easing: 'ease-in', fill: 'forwards' };
    for (const el of chrome()) el.animate([{ opacity: 1 }, { opacity: 0 }], { ...fade, duration: 150 });
    dlg.animate([{ opacity: 1 }, { opacity: 0 }], { ...fade, pseudoElement: '::backdrop' });
    const run = frames
      ? shown.animate([...frames].reverse(), { duration: 260, easing: EASE, fill: 'forwards' })
      : shown.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.96)' }], fade);
    settled(run, done);
  };

  // Swipes: the image follows the finger, and goes on to the next one past a threshold.
  let swipe = null;
  let swiped = false;
  stage.addEventListener('pointerdown', (e) => {
    if (!many || e.button !== 0 || closing) return;
    swipe = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0 };
  });
  stage.addEventListener('pointermove', (e) => {
    if (!swipe || e.pointerId !== swipe.id) return;
    swipe.dx = e.clientX - swipe.x;
    if (Math.abs(swipe.dx) > 8 && Math.abs(swipe.dx) > Math.abs(e.clientY - swipe.y)) {
      if (!stage.hasPointerCapture(e.pointerId)) stage.setPointerCapture(e.pointerId);
      shown.style.translate = `${swipe.dx}px 0`;
    }
  });
  const endSwipe = (e) => {
    if (!swipe || e.pointerId !== swipe.id) return;
    const { dx } = swipe;
    swipe = null;
    if (Math.abs(dx) <= 8) return;
    // The click that ends a swipe with a mouse does not dismiss (a finger's does not click).
    swiped = true;
    setTimeout(() => { swiped = false; });
    const el = shown;
    if (Math.abs(dx) > 60 && e.type === 'pointerup') {
      show(at + (dx < 0 ? 1 : -1), dx < 0 ? 1 : -1);
    } else {
      el.animate([{ translate: `${dx}px 0` }, { translate: '0 0' }], { duration: 200, easing: EASE });
      el.style.translate = '';
    }
  };
  stage.addEventListener('pointerup', endSwipe);
  stage.addEventListener('pointercancel', endSwipe);

  dlg.addEventListener('click', (e) => {
    if (swiped) { swiped = false; return; }
    if (e.target.closest('a, .count')) return;
    const nav = e.target.closest('.nav, .strip [data-n]');
    if (nav) {
      const n = nav.dataset.n == null ? at + (nav.classList.contains('next') ? 1 : -1) : Number(nav.dataset.n);
      show(n, Math.sign(n - at));
      return;
    }
    if (!e.target.closest('.strip')) dismiss();
  });
  dlg.addEventListener('keydown', (e) => {
    if (!many || closing || e.metaKey || e.ctrlKey || e.altKey) return;
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: set.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    show(to, Math.sign(to - at));
  });
  // Escape: tidy up right away instead of waiting for the close event.
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); dismiss(); });
  dlg.addEventListener('close', () => { if (!closing) { closing = true; dlg.remove(); set[at].focus({ preventScroll: true }); } });

  document.body.append(dlg);
  dlg.showModal();
  show(set.indexOf(img));
  dlg.querySelector('.close').focus();
  if (!motion()) return;
  const first = shown;
  const grow = () => {
    const frames = morph(first, img.getBoundingClientRect());
    if (frames) first.animate(frames, { duration: 340, easing: EASE });
    else first.animate([{ opacity: 0, transform: 'scale(.96)' }, { opacity: 1, transform: 'none' }], { duration: 240, easing: EASE });
  };
  // Its size is known once it decodes (at once, mostly: the thumbnail loaded it).
  if (first.complete && first.naturalWidth) {
    grow();
  } else {
    first.style.opacity = '0';
    first.decode().catch(() => {}).finally(() => { first.style.opacity = ''; if (!closing && first === shown) grow(); });
  }
  dlg.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: 'ease-out', pseudoElement: '::backdrop' });
  for (const el of chrome()) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, delay: 140, easing: 'ease-out', fill: 'backwards' });
}
// ---------------------------------------------------------------- file previews
// A CSV, TSV or text file's fileEl (fileCard, src/ui-markdown.js) has a Preview button: the file
// (GET /api/file, with the app's credentials) under the fileEl, as a table or as text
// (ui/table.js), and full screen from there. Each file is fetched once per page; a preview
// left open stays open when its message is drawn again (a reaction, an edit).
const fileTexts = new Map(); // `${thread}\u0000${link}` -> Promise<string>
const openPreviews = new Set(); // `${message data-id}\u0000${link}`
function fileText(thread, link) {
  const k = `${thread}\u0000${link}`;
  if (!fileTexts.has(k)) {
    const p = (async () => {
      const res = await fetch(`/api/file?t=${encodeURIComponent(thread)}&u=${encodeURIComponent(link)}`, {
        credentials: 'same-origin', headers: state.as ? { 'x-opspile-as': String(state.as) } : {},
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `could not load it (${res.status})`);
      return res.text();
    })();
    fileTexts.set(k, p);
    p.catch(() => fileTexts.delete(k));
  }
  return fileTexts.get(k);
}
/** The file a fileEl is of, and the message it is in. */
function cardFile(fileEl) {
  const a = fileEl.querySelector('a.file-name');
  const id = fileEl.closest('.msg[data-id]')?.dataset.id || '';
  return {
    id, thread: id.slice(0, id.lastIndexOf('|')), link: a?.dataset.link || a?.getAttribute('href') || '', href: a?.href || '',
    name: a?.textContent || '', home: fileEl.dataset.home || '', kind: fileEl.querySelector('[data-preview]')?.dataset.preview,
  };
}
function setPreviewButton(btn, open) {
  btn.setAttribute('aria-expanded', String(open));
  btn.textContent = open ? 'Hide' : 'Preview';
}
async function openPreview(fileEl) {
  const btn = fileEl.querySelector('[data-preview]');
  const f = cardFile(fileEl);
  if (!btn || !f.thread || !f.link) return;
  openPreviews.add(`${f.id}\u0000${f.link}`);
  const box = document.createElement('div');
  box.className = 'file-view';
  box.dataset.kind = f.kind;
  box.innerHTML = '<div class="fv-wait"><span class="spin" aria-hidden="true"></span>Loading the file…</div>';
  fileEl.after(box);
  setPreviewButton(btn, true);
  try {
    const text = await fileText(f.thread, f.link);
    if (!box.isConnected) return;
    Table.mount(box, {
      text, kind: f.kind, name: f.name, onExpand: (shown) => Table.open({ ...f, text, start: shown }),
    });
  } catch (e) {
    if (!box.isConnected) return;
    box.classList.add('failed');
    box.textContent = `Cannot show ${f.name}: ${e.message}`;
  }
  const scroller = box.closest('.scroller');
  if (scroller) {
    // As much of it in view as fits, without moving the fileEl out of it.
    const r = box.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    if (r.bottom > s.bottom) scroller.scrollBy({ top: Math.min(r.bottom - s.bottom + 12, fileEl.getBoundingClientRect().top - s.top - 12), behavior: REDUCED_MOTION.matches ? 'auto' : 'smooth' });
  }
}
function closePreview(fileEl, view) {
  const f = cardFile(fileEl);
  openPreviews.delete(`${f.id}\u0000${f.link}`);
  view.remove();
  setPreviewButton(fileEl.querySelector('[data-preview]'), false);
}
/** The previews that were open in messages drawn again. */
function restorePreviews(pane) {
  if (!openPreviews.size) return;
  for (const fileEl of pane.querySelectorAll('.file:has([data-preview="table"], [data-preview="text"])')) {
    const f = cardFile(fileEl);
    if (openPreviews.has(`${f.id}\u0000${f.link}`) && !fileEl.nextElementSibling?.classList.contains('file-view')) {
      openPreviews.delete(`${f.id}\u0000${f.link}`);
      openPreview(fileEl);
    }
  }
}
function wireFiles() {
  // Players (fileCard): a video takes the shape of what it shows once that is known; one plays
  // at a time; one the browser cannot play (or opspile cannot load) says so, and links to it.
  document.addEventListener('loadedmetadata', (e) => {
    const v = e.target;
    if (v.matches?.('video.file-player') && v.videoWidth && v.videoHeight) v.style.aspectRatio = `${v.videoWidth} / ${v.videoHeight}`;
  }, true);
  document.addEventListener('play', (e) => {
    if (!e.target.matches?.('.file-player')) return;
    for (const m of document.querySelectorAll('.file-player')) if (m !== e.target && !m.paused) m.pause();
  }, true);
  // A custom emoji Slack no longer has (or has replaced): its name, as before it loaded.
  document.addEventListener('error', (e) => {
    if (e.target.matches?.('img.emoji')) e.target.replaceWith(e.target.alt);
  }, true);
  document.addEventListener('error', (e) => {
    const m = e.target;
    if (!m.matches?.('.file-player') || !m.error) return;
    const fileEl = m.closest('.file');
    const sub = fileEl?.querySelector('.file-sub');
    fileEl?.classList.add('play-failed');
    if (sub) sub.textContent = `Cannot play here${fileEl.dataset.home ? `: open in ${fileEl.dataset.home}` : ''}`;
  }, true);
  document.addEventListener('click', (e) => {
    const btn = e.target.closest?.('.file [data-preview]');
    if (!btn) return;
    e.preventDefault();
    const fileEl = btn.closest('.file');
    const view = fileEl.nextElementSibling?.classList.contains('file-view') ? fileEl.nextElementSibling : null;
    if (view) closePreview(fileEl, view); else openPreview(fileEl);
  });
}

function wireLightbox() {
  const target = (e) => {
    const img = e.target.closest?.('img.att');
    // Nothing to show for an image that did not load.
    return img && img.naturalWidth ? img : null;
  };
  document.addEventListener('click', (e) => {
    const img = target(e);
    if (!img || e.button !== 0) return;
    e.preventDefault();
    openLightbox(img);
  });
  document.addEventListener('keydown', (e) => {
    // The arrow keys move between a gallery's thumbnails.
    const thumb = e.target.closest?.('.gallery > img.att');
    if (thumb && /^Arrow(Left|Right)$/.test(e.key)) {
      const next = e.key === 'ArrowRight' ? thumb.nextElementSibling : thumb.previousElementSibling;
      if (next) { e.preventDefault(); next.focus(); }
      return;
    }
    const img = target(e);
    if (!img || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    openLightbox(img);
  });
}

async function registerTools() {
  const mc = document.modelContext || navigator.modelContext;
  if (!mc?.registerTool) return;
  for (const tool of WEBMCP_TOOLS) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await mc.registerTool(tool);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn(`WebMCP: could not register ${tool.name}`, e);
    }
  }
}

wireCards();
wireReactionTips();
start();
// Signed in again (app.js): what could not be loaded is, and live updates start again.
window.addEventListener('opspile:signedin', () => {
  if (!state.me) {
    start();
    return;
  }
  if (state.open) openThread(state.open, { live: true });
  loadInbox().then(connect, () => {});
});
