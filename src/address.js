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

/*
 * The pages' addresses (README, "Addresses"). What a page shows is its path, from the largest to
 * the smallest: whose inbox (yours, or a team's), then the open thread's platform, its customer
 * and the thread itself; a team or a customer, then a section of its page and a file of its
 * knowledge base. What narrows it down, and what the Worker is asked for, is the query: the
 * filters, the search, whom an admin views the inbox as. What is open on the page and nothing
 * else needs is the fragment: where the open thread is scrolled to and the message in focus, the
 * new conversation being written, the groups opened on the map, a dialog.
 *
 *   /inbox/@me                                         your view (Personal)
 *   /inbox/@<team>                                     a team's inbox (no team is `me`)
 *   /inbox/@<view>/<platform>/<customer>/<thread>      a thread in it: its key's platform, its
 *                                                      customer (`-` where not known), the rest
 *                                                      of its key
 *       ?f.<card>=<value>|…&not.<card>=…&mentions=1    the filters (`filters=none`: none);
 *                                                      `mentions=1` is For you, `hand=1` Needs a
 *                                                      hand (Personal's pick; none: All recent)
 *       &unread=1&q=<search>&in=<name>&as=<person>
 *       #m=<message>&at=<message>                      the message in focus, the one at the top
 *       #compose  #tour  #notify=help  #talk           …, Talk's voice panel (`/talk` goes there)
 *       #connected-agents                              your connected agents (ui/menu.js)
 *   /inbox/admin/teams[/<team>[/<section>[/<file>]]]   Teams: a team, a section of its page
 *   /inbox/admin/customers[/<org>[/<section>[/…]]]     Customers, the same
 *   /inbox/admin/{teams,customers}/_review[/<queue>[/…]]   their Review, a queue, an entry
 *       #channel=<id>                                  the thread agents, at a channel
 *   /inbox/topics[/<node>]?team=…&tl=…&tq=…&hide=…&only=…&view=…&drafts=1&map=…#open=<group>…
 *                                                      a node: `tag:<area>`, `topic:<path>`
 *                                                      (`topicNode`), a cluster `topic:<n>` of
 *                                                      map `map` (`clusterOf`), `product:…`, …
 *   /inbox/cogs?range=…                                COGS
 *   /inbox/cogs/experiments[/<id>|/_models|/_metrics|/_impact]?org=…  its Experiments: the list,
 *                                                      one, the agents' models, the metrics, the
 *                                                      impact
 *   /inbox/portal[/waiting|/activity|/lobbies]         Portal, the admin team's: what waits, …
 *   /inbox/portal/apps/<host>  /inbox/portal/orgs/<channel>   an app, an organization's channel
 *   /channel/<channel>[/<thread>]#<message>            the customer portal (its own Worker)
 *
 * The addresses from before, all of the pages in the query (`/inbox?team=…&t=…&m=…`,
 * `/inbox/admin?tab=…`, `/inbox/kb?…`, `/inbox/topics?sel=…`, `/inbox/portal?view=…&id=…`, the
 * portal's `/?c=…&t=…`), are
 * redirected to these (`legacy`, `legacyPortal`); the pages read them too, where a link from
 * before is followed in them.
 *
 * Pure, without imports: the Worker routes and redirects with it (src/index.js,
 * src/portal/worker.js) and writes its links with it, and every page has it as the global
 * `Address` (`address.js`, src/ui-address.js bundled), whose addresses it writes and reads.
 */

/** What a thread key starts with: the platforms of src/platforms.js, and the requests. */
export const PLATFORMS = ['slack', 'teams', 'discord', 'portal', 'request'];

/**
 * Your view, `@me`; a team's is `@<team>`. No team slug starts with `@`, so nothing else under
 * /inbox is a view, and no team is `me` (`RESERVED_TEAMS`, which src/admin.js refuses).
 */
export const ME = 'me';
export const VIEW = '@';
export const RESERVED_TEAMS = [ME];

/** The customer of a thread whose customer is not known (yet): no org slug is `-`. */
export const UNKNOWN = '-';

/** The sections of a team's page and a customer's, in their addresses (none: the overview). */
export const SECTIONS = ['manage', 'agents', 'mcp', 'extraction', 'kb', 'history', 'vendors'];

/** The Review of Teams and of Customers (no slug starts with `_`), and its queues. */
export const REVIEW = '_review';
export const QUEUES = {
  teams: ['unassigned', 'suggested'],
  orgs: ['unassigned', 'duplicates', 'partners', 'domains'],
};

/** The pages of Teams and Customers, under /inbox/admin, by their tab in ui/admin.js. */
const ADMIN = '/inbox/admin';
const TAB_PATH = { teams: 'teams', orgs: 'customers' };
const PATH_TAB = { teams: 'teams', customers: 'orgs' };

/** The query of an inbox address that are its filters (ui/inbox.js `fromUrl`). */
export const hasFilters = (q) => [...q.keys()].some((k) => k.startsWith('f.') || k.startsWith('not.')
  || k === 'mentions' || k === 'hand' || k === 'filters');

// ---- writing --------------------------------------------------------------------------------

/** Encoded, but for what reads better as it is and means nothing else there. */
const encode = (s, keep) => encodeURIComponent(String(s))
  .replace(/%[0-9A-F]{2}/gi, (m) => (keep.includes(m.toUpperCase()) ? decodeURIComponent(m) : m));
// `:` and `@` mean nothing in a path segment (a thread key reads); in a query or a fragment
// `/`, `,` and `|` (which joins a card's values) neither.
const KEEP_SEGMENT = ['%3A', '%40'];
const KEEP_QUERY = ['%3A', '%40', '%2F', '%2C', '%7C'];

/** `value` as one segment of a path. */
export const segment = (value) => encode(value, KEEP_SEGMENT);

/** Entries of `params` (URLSearchParams, `[key, value]` pairs, or an object; `null` skipped). */
function entries(params) {
  if (!params) {
    return [];
  }
  const list = params instanceof URLSearchParams || Array.isArray(params)
    ? [...params] : Object.entries(params);
  return list.filter(([, v]) => v !== null && v !== undefined && v !== false);
}

/** A query (`?a=1&b=x|y`), or '' for none. */
export function query(params) {
  const s = entries(params)
    .map(([k, v]) => `${encode(k, KEEP_QUERY)}=${encode(v === true ? '1' : v, KEEP_QUERY)}`)
    .join('&');
  return s ? `?${s}` : '';
}

/** A fragment (`#m=1.2&compose`: a key without a value is a switch), or '' for none. */
export function fragment(params) {
  const s = entries(params)
    .map(([k, v]) => (v === '' || v === true ? encode(k, KEEP_QUERY)
      : `${encode(k, KEEP_QUERY)}=${encode(v, KEEP_QUERY)}`))
    .join('&');
  return s ? `#${s}` : '';
}

// ---- reading --------------------------------------------------------------------------------

const BASE = 'https://opspile.invalid';
/** `url` (absolute, or a path of this origin) as a URL, or null. */
function parse(url) {
  if (url instanceof URL) {
    return url;
  }
  try {
    return new URL(String(url ?? ''), BASE);
  } catch {
    return null;
  }
}
const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
/** The segments of a path, decoded, without the empty ones (`//`, a slash at the end). */
const segments = (pathname) => pathname.split('/').filter(Boolean).map(decode);
/** The fragment of `u` as URLSearchParams (`#compose` has `compose`, as ''). */
export const fragmentOf = (url) => new URLSearchParams((parse(url)?.hash || '').replace(/^#/, ''));
/** What `href` keeps of `u`: its path, query and fragment, and its origin where it has one. */
const sameOrigin = (u, href) => (u.origin === BASE ? href : `${u.origin}${href}`);

// ---- the inbox ------------------------------------------------------------------------------

/** `[platform, the rest]` of thread key `key`: `slack:E1:C1:1.2` is `['slack', 'E1:C1:1.2']`. */
function splitKey(key) {
  const k = String(key);
  const i = k.indexOf(':');
  return i > 0 && /^[a-z]+$/.test(k.slice(0, i)) ? [k.slice(0, i), k.slice(i + 1)] : [UNKNOWN, k];
}

/**
 * The path of the inbox: `team`'s (a slug; none: your view), with thread `thread` (its key) open
 * there, which is customer `org`'s (its slug; none where it is not known).
 */
export function inboxPath({ team = null, thread = null, org = null } = {}) {
  const view = `/inbox/${VIEW}${team ? segment(team) : ME}`;
  if (!thread) {
    return view;
  }
  const [platform, rest] = splitKey(thread);
  return `${view}/${segment(platform)}/${org ? segment(org) : UNKNOWN}/${segment(rest)}`;
}

/** An address of the inbox: `inboxPath`'s, with a query and a fragment. */
export function inboxHref({
  query: q = null, hash = null, ...where
} = {}) {
  return `${inboxPath(where)}${query(q)}${fragment(hash)}`;
}

/**
 * A thread's address, at one of its messages (`message`, its id) where given: in `team`'s inbox,
 * or your view. Nothing else of a view (its filters, a search): whoever opens it has their own.
 */
export function threadHref({
  team = null, thread, org = null, message = null, origin = '',
}) {
  return `${origin}${inboxHref({
    team, thread, org, hash: message ? { m: message } : null,
  })}`;
}

/**
 * Where `/talk` goes: your view with Talk's voice panel (ui/talk.js). Under /inbox, so the inbox's
 * Access application signs people in; `/talk` itself is outside it.
 */
export const TALK_PATH = '/talk';
export const talkHref = () => inboxHref({ hash: { talk: '' } });

/** Whether `pathname` is the inbox's page (`/inbox`, your view, a team's). */
export const isInbox = (pathname) => /^\/inbox\/?$/.test(pathname)
  || /^\/inbox\/(@|%40)[^/]+(\/|$)/.test(pathname);

/**
 * Where an address of the inbox from before goes now, or null for any other: the view (`team`,
 * `view=personal`, `sort=personal`) and the thread (`t`) in the path, `m`, `compose`, `tour` and
 * `notify` in the fragment, `filters=1` gone (`filters=none` where nothing else filters), the
 * rest of the query as it was.
 */
export function legacyInbox(url) {
  const u = parse(url);
  if (!u || !/^\/inbox\/?$/.test(u.pathname) || !u.search) {
    return null;
  }
  const q = u.searchParams;
  const personal = q.get('view') === 'personal' || ['personal', 'recent'].includes(q.get('sort'))
    || !q.get('team');
  const hash = fragmentOf(u);
  if (q.get('m')) {
    hash.set('m', q.get('m'));
  }
  if (q.get('compose') === '1') {
    hash.set('compose', '');
  }
  if (q.has('tour')) {
    hash.set('tour', '');
  }
  if (q.get('notify')) {
    hash.set('notify', q.get('notify'));
  }
  const moved = ['team', 'view', 'sort', 't', 'thread', 'm', 'compose', 'tour', 'notify', 'filters'];
  const rest = new URLSearchParams([...q].filter(([k]) => !moved.includes(k)));
  if (q.has('filters') && !hasFilters(rest)) {
    rest.set('filters', 'none');
  }
  return sameOrigin(u, inboxHref({
    team: personal ? null : q.get('team'),
    thread: q.get('t') || q.get('thread') || null,
    query: rest,
    hash,
  }));
}

/**
 * What an address of the inbox asks for (one from before too), or null for any other: `team`
 * (null: your view), `thread` (its key), its `platform` and `org` as the path names them (a view's
 * address cut short of the thread, `/inbox/@me/slack/acme`, asks for those filters), the `query`
 * and the `hash` (URLSearchParams).
 */
export function readInbox(url) {
  const was = parse(url);
  const moved = was && legacyInbox(was);
  const u = moved ? parse(moved) : was;
  if (!u || !isInbox(u.pathname)) {
    return null;
  }
  const [view = `${VIEW}${ME}`, platform = null, org = null, ...id] = segments(u.pathname).slice(1);
  const team = view.slice(VIEW.length) === ME ? null : view.slice(VIEW.length);
  const known = (s) => (s && s !== UNKNOWN ? s : null);
  const rest = id.join('/');
  return {
    team,
    platform: known(platform),
    org: known(org),
    thread: rest ? `${known(platform) ? `${platform}:` : ''}${rest}` : null,
    query: u.searchParams,
    hash: fragmentOf(u),
  };
}

// ---- Teams and Customers --------------------------------------------------------------------

/**
 * The path of Teams (`tab` `teams`) or Customers (`orgs`), at what is picked there (`sel`, as
 * ui/admin.js has it: a slug; `review:` and `review:<queue>`, its Review; `group:<prefix>`, a
 * suggested team; `pair:<a>:<b>`, two customers that may be one; `partner:<customer>:<partner>`,
 * a partner that may work for a customer), at a section of its page (`section`, of `SECTIONS`) and,
 * in its knowledge base, file `path`.
 */
export function adminPath({
  tab = 'teams', sel = null, section = null, path = null,
} = {}) {
  const page = `${ADMIN}/${TAB_PATH[tab] || TAB_PATH.teams}`;
  if (!sel) {
    return page;
  }
  const s = String(sel);
  const review = /^review:(.*)$/s.exec(s);
  if (review) {
    return `${page}/${REVIEW}${review[1] ? `/${segment(review[1])}` : ''}`;
  }
  const group = /^group:(.+)$/s.exec(s);
  if (group) {
    return `${page}/${REVIEW}/suggested/${segment(group[1])}`;
  }
  const two = /^(pair|partner):([^:]+):(.+)$/s.exec(s);
  if (two) {
    return `${page}/${REVIEW}/${two[1] === 'pair' ? 'duplicates' : 'partners'}/${segment(two[2])}/${segment(two[3])}`;
  }
  if (!section || section === 'overview') {
    return `${page}/${segment(s)}`;
  }
  const parts = section === 'kb' && path ? String(path).split('/').filter(Boolean) : [];
  const file = parts.map((x) => `/${segment(x)}`).join('');
  return `${page}/${segment(s)}/${segment(section)}${file}`;
}

/** An address of Teams or Customers: `adminPath`'s, with a query and a fragment. */
export function adminHref({
  query: q = null, hash = null, ...where
} = {}) {
  return `${adminPath(where)}${query(q)}${fragment(hash)}`;
}

/**
 * The page of a knowledge base (`kb-team-<slug>`, `kb-org-<slug>`, src/kb.js `repoName`), at
 * `section` and `path`, or Teams for any other.
 */
export function repoHref(repo, { section = null, path = null, ...rest } = {}) {
  const m = /^kb-(team|org)-([a-z0-9][a-z0-9-]*)$/.exec(String(repo || ''));
  return adminHref({
    tab: m && m[1] === 'org' ? 'orgs' : 'teams', sel: m ? m[2] : null, section, path, ...rest,
  });
}

/** Whether `pathname` is a page of Teams or Customers (`/inbox/admin` alone: Teams). */
export const isAdmin = (pathname) => /^\/inbox\/admin\/?$/.test(pathname)
  || /^\/inbox\/admin\/(teams|customers)(\/|$)/.test(pathname);

/** The admin team's request of the Requests page that was (`request=<id>`), as a thread. */
function requestHref(sel) {
  if (!sel) {
    return inboxHref({ team: 'admin' });
  }
  const kinds = [['member:', 'member'], ['portal:', 'portal'], ['orgmerge:', 'merge'], ['conflict:', 'tech'],
    ['ruleconflict:', 'rule'], ['bot:', 'bot'], ['account:', 'account']];
  const [prefix, kind] = kinds.find(([p]) => sel.startsWith(p)) || ['', 'channel'];
  return inboxHref({ team: 'admin', thread: `request:${kind}:${sel.slice(prefix.length)}` });
}

/** What only the addresses of Teams and Customers from before have in their query. */
const LEGACY_ADMIN = ['tab', 'team', 'org', 'repo', 'view', 'path', 'channel', 'request'];

/**
 * Where an address of Teams and Customers from before (`/inbox/admin?tab=…&team=…&org=…&view=…
 * &path=…`, and the knowledge-base editor's that was, `/inbox/kb?repo=…`) goes now, or null for
 * any other. The Requests page that was (`tab=requests`) is the admin team's inbox now.
 */
export function legacyAdmin(url) {
  const u = parse(url);
  const kb = u && /^\/inbox\/kb\/?$/.test(u.pathname);
  if (!u || !(kb || (/^\/inbox\/admin\/?$/.test(u.pathname)
    && LEGACY_ADMIN.some((k) => u.searchParams.has(k))))) {
    return null;
  }
  const q = u.searchParams;
  if (q.get('tab') === 'requests') {
    return sameOrigin(u, requestHref(q.get('request')));
  }
  let tab = q.get('tab');
  let sel = null;
  if (!tab) {
    // A knowledge base by its name, or the customer (and the team) on screen in the inbox: the
    // customer's page, as the editor these links opened had it where the customer had a
    // knowledge base. Its page is there whether it has one or not (its overview), so a customer
    // named goes there, though a team is named too.
    const repo = /^kb-(team|org)-([a-z0-9][a-z0-9-]*)$/.exec(q.get('repo') || '');
    if (repo) {
      tab = repo[1] === 'org' ? 'orgs' : 'teams';
      [, , sel] = repo;
    } else if (q.get('org')) {
      tab = 'orgs';
    }
  }
  if (tab !== 'orgs') {
    tab = 'teams';
  }
  sel = sel || q.get(tab === 'orgs' ? 'org' : 'team');
  const view = q.get('view');
  if (!sel && (view === 'review' || QUEUES[tab].includes(view))) {
    sel = `review:${view === 'review' ? '' : view}`;
  } else if (sel === '_unassigned') {
    sel = 'review:unassigned';
  } else if (tab === 'orgs' && sel === 'domains:') {
    sel = 'review:domains';
  }
  let section = SECTIONS.includes(view) ? view : null;
  if (view === 'vendors' && tab !== 'teams') {
    section = null;
  }
  if (view === 'file' || (!section && (q.get('repo') || q.get('path')))) {
    section = 'kb';
  }
  const moved = ['tab', 'team', 'org', 'repo', 'view', 'path', 'channel'];
  const hash = fragmentOf(u);
  if (q.get('channel')) {
    hash.set('channel', q.get('channel'));
  }
  return sameOrigin(u, adminHref({
    tab,
    sel,
    section: /^(review|group|pair|partner):/.test(String(sel)) ? null : section,
    path: q.get('path'),
    query: [...q].filter(([k]) => !moved.includes(k)),
    hash,
  }));
}

/**
 * What an address of Teams or Customers asks for (one from before too), or null for any other:
 * `tab` (`teams`, `orgs`), `sel` (as `adminPath` takes it), `section` (of `SECTIONS`, or another
 * word the page does not know; null: the overview), `path`, the `query` and the `hash`.
 */
export function readAdmin(url) {
  const was = parse(url);
  const moved = was && legacyAdmin(was);
  const u = moved ? parse(moved) : was;
  if (!u || !isAdmin(u.pathname)) {
    return null;
  }
  const [page = TAB_PATH.teams, first = null, ...rest] = segments(u.pathname).slice(2);
  let sel = first;
  let section = null;
  let path = null;
  if (first === REVIEW) {
    const [queue = '', ...more] = rest;
    if (queue === 'suggested' && more.length) {
      sel = `group:${more.join('/')}`;
    } else if (['duplicates', 'partners'].includes(queue) && more.length >= 2) {
      sel = `${queue === 'duplicates' ? 'pair' : 'partner'}:${more[0]}:${more[1]}`;
    } else {
      sel = `review:${queue}`;
    }
  } else if (first) {
    section = rest[0] || null;
    path = section === 'kb' && rest.length > 1 ? rest.slice(1).join('/') : null;
  }
  return {
    tab: PATH_TAB[page], sel, section, path, query: u.searchParams, hash: fragmentOf(u),
  };
}

// ---- Topics ---------------------------------------------------------------------------------

/** An address of Topics, at node `sel` (its id, `topic:…`, `product:tech:…`). */
export function topicsHref({ sel = null, query: q = null, hash = null } = {}) {
  return `/inbox/topics${sel ? `/${segment(sel)}` : ''}${query(q)}${fragment(hash)}`;
}

/**
 * The node of the Topics page that stands for topic path `path` (src/areas.js): an area's
 * (`cdn`) is `tag:cdn`, a topic's or a part's (`cdn/purges`) `topic:cdn/purges`, as `sel`,
 * `only`, `open` and the chart's terms (`tq`) name it, the same path every week.
 */
export function topicNode(path) {
  const p = String(path || '');
  return p.includes('/') ? `topic:${p}` : `tag:${p}`;
}

/**
 * The number of the topic map's cluster node `id` names (`topic:3`, as the page named its topics
 * before the tree, and names the clusters now, with `map=`), or null for a path's (`topic:cdn/x`).
 */
export function clusterOf(id) {
  const m = /^topic:(\d+)$/.exec(String(id || ''));
  return m ? Number(m[1]) : null;
}

/** Whether `pathname` is the Topics page. */
export const isTopics = (pathname) => /^\/inbox\/topics(\/|$)/.test(pathname);

/** Where an address of Topics from before (`?sel=…&open=…`) goes now, or null for any other. */
export function legacyTopics(url) {
  const u = parse(url);
  if (!u || !/^\/inbox\/topics\/?$/.test(u.pathname) || !(u.searchParams.has('sel') || u.searchParams.has('open'))) {
    return null;
  }
  const q = u.searchParams;
  const hash = fragmentOf(u);
  for (const id of q.getAll('open')) {
    hash.append('open', id);
  }
  return sameOrigin(u, topicsHref({
    sel: q.get('sel') || null,
    query: [...q].filter(([k]) => !['sel', 'open'].includes(k)),
    hash,
  }));
}

/** What an address of Topics asks for (one from before too), or null: `sel`, `query`, `hash`. */
export function readTopics(url) {
  const was = parse(url);
  const moved = was && legacyTopics(was);
  const u = moved ? parse(moved) : was;
  if (!u || !isTopics(u.pathname)) {
    return null;
  }
  const [, ...sel] = segments(u.pathname).slice(1);
  return { sel: sel.join('/') || null, query: u.searchParams, hash: fragmentOf(u) };
}

// ---- Portal, the admin team's page of the customer portal -------------------------------------

/** Its views without a subject, and those of one: an app (a host) or an organization's channel. */
export const PORTAL_VIEWS = ['waiting', 'activity', 'lobbies'];
const PORTAL_OF = { host: 'apps', org: 'orgs' };
const PORTAL_VIEW = { apps: 'host', orgs: 'org' };

/** An address of the Portal page: `view` (`overview`, `waiting`, …, `host`, `org`) and its `id`. */
export function portalAdminHref({
  view = 'overview', id = null, query: q = null, hash = null,
} = {}) {
  let path = '';
  if (PORTAL_OF[view] && id) {
    path = `/${PORTAL_OF[view]}/${segment(id)}`;
  } else if (PORTAL_VIEWS.includes(view)) {
    path = `/${view}`;
  }
  return `/inbox/portal${path}${query(q)}${fragment(hash)}`;
}

/** Whether `pathname` is the Portal page. */
export const isPortalAdmin = (pathname) => /^\/inbox\/portal(\/|$)/.test(pathname);

/** Where an address of the Portal page from before (`?view=…&id=…`) goes now, or null. */
export function legacyPortalAdmin(url) {
  const u = parse(url);
  if (!u || !/^\/inbox\/portal\/?$/.test(u.pathname) || !u.searchParams.has('view')) {
    return null;
  }
  const q = u.searchParams;
  return sameOrigin(u, portalAdminHref({
    view: q.get('view'),
    id: q.get('id') || null,
    query: [...q].filter(([k]) => !['view', 'id'].includes(k)),
    hash: fragmentOf(u),
  }));
}

/** What an address of the Portal page asks for (one from before too), or null: `view`, `id`. */
export function readPortalAdmin(url) {
  const was = parse(url);
  const moved = was && legacyPortalAdmin(was);
  const u = moved ? parse(moved) : was;
  if (!u || !isPortalAdmin(u.pathname)) {
    return null;
  }
  const [, kind = null, id = null] = segments(u.pathname).slice(1);
  if (PORTAL_VIEW[kind] && id) {
    return { view: PORTAL_VIEW[kind], id, query: u.searchParams };
  }
  return { view: PORTAL_VIEWS.includes(kind) ? kind : 'overview', id: null, query: u.searchParams };
}

// ---- the Experiments page --------------------------------------------------------------------

/**
 * The Experiments page's views beside the list and an experiment's: the agents' models
 * (src/lineups.js, src/modelhistory.js), the metrics' catalog, and how opspile gets cases moving
 * (src/impact.js).
 */
export const EXPERIMENT_VIEWS = ['_models', '_metrics', '_impact'];

/**
 * An address of the Experiments page (ui/experiments.js), under COGS: the list, an experiment
 * (`id`), or the metrics (`view: '_metrics'`), with the customers and teams picked (`query`).
 */
export function experimentsHref({ id = null, view = null, query: q = null } = {}) {
  let path = '';
  if (EXPERIMENT_VIEWS.includes(view)) {
    path = `/${view}`;
  } else if (id) {
    path = `/${segment(id)}`;
  }
  return `/inbox/cogs/experiments${path}${query(q)}`;
}

/** Whether `pathname` is the Experiments page. */
export const isExperiments = (pathname) => /^\/inbox\/cogs\/experiments(\/[^/]+)?\/?$/.test(pathname);

/** What an address of the Experiments page asks for, or null: `view`, `id`, `query`. */
export function readExperiments(url) {
  const u = parse(url);
  if (!u || !isExperiments(u.pathname)) {
    return null;
  }
  const [, , part = null] = segments(u.pathname).slice(1);
  if (EXPERIMENT_VIEWS.includes(part)) {
    return { view: part, id: null, query: u.searchParams };
  }
  return { view: part ? 'experiment' : 'list', id: part, query: u.searchParams };
}

// ---- the Worker -----------------------------------------------------------------------------

/**
 * The page of the inbox's Worker at `pathname`: `inbox`, `admin`, `topics`, `cogs`,
 * `experiments` (COGS' Experiments, ui/experiments.html), `portal` (the admin team's Portal page,
 * ui/portaladmin.html), or null.
 */
export function pageOf(pathname) {
  if (isInbox(pathname)) {
    return 'inbox';
  }
  if (isAdmin(pathname)) {
    return 'admin';
  }
  if (isTopics(pathname)) {
    return 'topics';
  }
  if (pathname === '/inbox/cogs') {
    return 'cogs';
  }
  if (isExperiments(pathname)) {
    return 'experiments';
  }
  if (isPortalAdmin(pathname)) {
    return 'portal';
  }
  return null;
}

/** Where an address of the inbox's pages from before goes now, or null for any other. */
export const legacy = (url) => legacyInbox(url) || legacyAdmin(url) || legacyTopics(url)
  || legacyPortalAdmin(url);

// ---- the customer portal --------------------------------------------------------------------

/** An address of the portal: a channel (its id), a thread of it (its root's id), at a message. */
export function portalHref({
  channel = null, thread = null, message = null, query: q = null, origin = '',
} = {}) {
  const path = channel ? `/channel/${segment(channel)}${thread ? `/${segment(thread)}` : ''}` : '/';
  return `${origin}${path}${query(q)}${message ? `#${message}` : ''}`;
}

/** Whether `pathname` is the portal's page. */
export const isPortal = (pathname) => pathname === '/' || /^\/channel\/[^/]+(\/[^/]+)?\/?$/.test(pathname);

/** Where an address of the portal from before (`/?c=<channel>&t=<thread>`) goes now, or null. */
export function legacyPortal(url) {
  const u = parse(url);
  if (!u || u.pathname !== '/' || !u.searchParams.get('c')) {
    return null;
  }
  const q = u.searchParams;
  return sameOrigin(u, `${portalHref({
    channel: q.get('c'), thread: q.get('t'), query: [...q].filter(([k]) => !['c', 't'].includes(k)),
  })}${u.hash}`);
}

/** What an address of the portal asks for (one from before too), or null: `channel`, `thread`. */
export function readPortal(url) {
  const was = parse(url);
  const moved = was && legacyPortal(was);
  const u = moved ? parse(moved) : was;
  if (!u || !isPortal(u.pathname)) {
    return null;
  }
  const [, channel = null, thread = null] = segments(u.pathname);
  return {
    channel, thread, query: u.searchParams, message: decode(u.hash.replace(/^#/, '')) || null,
  };
}

// ---- real user monitoring -------------------------------------------------------------------

/**
 * `pathname` with what names someone or something in it (a team, a customer, a thread, a file, a
 * channel) as a placeholder, `/inbox/@:team/slack/:customer/:thread`: what src/ui-rum.js
 * reports of the pages' own addresses. The rest of a path is as it is.
 */
export function route(pathname) {
  const p = segments(String(pathname || ''));
  const join = (parts) => `/${parts.join('/')}`;
  const thread = (rest) => [PLATFORMS.includes(rest[0]) ? rest[0] : ':platform', ':customer', ':thread']
    .slice(0, Math.min(rest.length, 3));
  const view = p[0] === 'inbox' && p[1]?.startsWith(VIEW) ? p[1].slice(VIEW.length) : null;
  if (view) {
    return join(['inbox', `${VIEW}${view === ME ? ME : ':team'}`, ...thread(p.slice(2))]);
  }
  const tab = p[0] === 'inbox' && p[1] === 'admin' && PATH_TAB[p[2]];
  if (tab && p[3] === REVIEW) {
    const queue = p[4] ? [QUEUES[tab].includes(p[4]) ? p[4] : ':queue'] : [];
    return join(['inbox', 'admin', p[2], REVIEW, ...queue, ...(p.length > 5 ? [':entry'] : [])]);
  }
  if (tab && p[3]) {
    const section = p[4] ? [SECTIONS.includes(p[4]) ? p[4] : ':section'] : [];
    return join(['inbox', 'admin', p[2], tab === 'teams' ? ':team' : ':customer', ...section, ...(p.length > 5 ? [':file'] : [])]);
  }
  if (p[0] === 'inbox' && p[1] === 'topics' && p[2]) {
    return '/inbox/topics/:node';
  }
  if (p[0] === 'inbox' && p[1] === 'portal' && PORTAL_VIEW[p[2]] && p[3]) {
    return `/inbox/portal/${p[2]}/${p[2] === 'apps' ? ':app' : ':channel'}`;
  }
  if (p[0] === 'channel' && p[1]) {
    return join(['channel', ':channel', ...(p[2] ? [':thread'] : [])]);
  }
  if (p[0] === 'api' && p[1] === 'org-icon' && p[2]) {
    return '/api/org-icon/:org/:hash';
  }
  if (p[0] === 'api' && p[1] === 'tech-icon' && p[2]) {
    return '/api/tech-icon/:team/:hash';
  }
  return String(pathname || '');
}
