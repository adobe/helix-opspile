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
 * Portal: everything of the customer portal in one place, for the admin team (src/portaladmin.js,
 * docs/PORTAL-INTEGRATION.md "The Portal page"); and for the managers of a team an app is
 * delegated to, that app's (`apps` of the page's data, `scoped`): its settings but whom it is
 * delegated to, its organizations and members, its requests and its history, and no lobby. The sidebar (ui/sidenav.js) has what waits (the
 * access requests of the apps that embed the portal, the standalone portal's lobbies asking for a
 * channel), the apps (the integration's hosts), each with a chevron that opens its organizations'
 * channels under it (as Topics' tree), named for the customer the inbox files them under
 * (Customers), the lobbies, and the activity, the record of every change (portal migration 0013).
 * A channel's customer and team link to their pages in Customers and Teams, whose channel tables
 * link a portal channel back here. What is picked is the page's
 * address (`view`, `id`), which the header brings back as it was left.
 *
 * - An app: how it signs its people in, its settings (the product its channels are named after,
 *   the audience a new organization's channel gets, auto-approving every organization,
 *   suspending it), its organizations, its requests and its history.
 * - An organization: its channel's facts, who sees its threads, the name its people are told,
 *   its auto-approval, its members (revoke, restore), suspending it, and its history.
 * - Waiting: each access request with its approval, where who sees the new channel's threads is a
 *   choice made, not a box left unticked, as the app's default; the lobbies open in the inbox.
 *
 * Every change goes to the API at once and the page reads it all again (`load`); what may not be
 * taken back lightly (suspending, revoking) asks first.
 */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const VIEWS = ['overview', 'waiting', 'host', 'org', 'lobbies', 'activity'];
const state = {
  me: null,
  data: null,
  error: '',
  q: { view: 'overview', id: '' },
  filter: '',
  // A channel's members, and the record of a host, a channel or all, as loaded: by key.
  members: new Map(),
  logs: new Map(),
  // The request whose decline is being written, and the apps' and channels' forms being edited.
  declining: null,
  // The organization whose app the sidebar opened last, so that it opens it once.
  revealed: null,
};

// ---- talking to the API ---------------------------------------------------------------------

async function api(method, path, body) {
  // Through ui/app.js's fetch: it keeps the D1 bookmark, waits out an overloaded D1 once, and
  // says "Sign in again" when Access's session ended (it follows no redirect itself).
  const res = await fetch(`/api/admin/${path}`, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `${res.status}`);
  return out;
}

let toastTimer = 0;
/** Says what happened, for a while, in a Toast at the bottom (neutral, or `negative`). */
function toast(text, negative = false) {
  const t = $('toast');
  t.textContent = text;
  t.classList.toggle('negative', negative);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, negative ? 8000 : 4000);
}

/** Runs a change (`fn`), says `done` or what went wrong, and reads the page again. */
async function change(fn, done) {
  try {
    const out = await fn();
    toast(typeof done === 'function' ? done(out) : done);
  } catch (e) {
    toast(e.message, true);
  }
  state.members.clear();
  state.logs.clear();
  await load();
}

/** Asks before what is not taken back lightly: a Dialog, its action a negative Button. */
function ask(title, text, ok) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'pa-ask';
    d.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2><p>${esc(text)}</p>
      <div class="pa-actions"><button value="no" class="pa-cancel">Cancel</button><button value="yes" class="danger">${esc(ok)}</button></div></form>`;
    document.body.append(d);
    d.addEventListener('close', () => { resolve(d.returnValue === 'yes'); Dialog.remove(d); }, { once: true });
    d.showModal();
  });
}

// ---- the address --------------------------------------------------------------------------

function fromUrl() {
  // Its own (src/address.js `portalAdminHref`), or one from before (`?view=…&id=…`), as the Worker
  // would have sent it on.
  const r = Address.readPortalAdmin(location.href) || { view: 'overview', id: null };
  state.q = { view: VIEWS.includes(r.view) ? r.view : 'overview', id: r.id || '' };
}
function toUrl({ push = true } = {}) {
  const url = Address.portalAdminHref({ view: state.q.view, id: state.q.id || null });
  if (url !== `${location.pathname}${location.search}`) history[push ? 'pushState' : 'replaceState'](null, '', url);
}
function go(view, id = '') {
  state.q = { view, id };
  state.declining = null;
  toUrl();
  render();
  $('page').scrollTop = 0;
}
const href = (view, id = '') => Address.portalAdminHref({ view, id: id || null });

// ---- what the data says -------------------------------------------------------------------

const hosts = () => state.data?.hosts || [];
const channels = () => state.data?.channels || [];
const requests = () => state.data?.requests || [];
const lobbies = () => state.data?.lobbies || [];
const pending = () => requests().filter((r) => r.status === 'pending');
const openLobbies = () => lobbies().filter((l) => l.status === 'open');
const hostOf = (id) => hosts().find((h) => h.host === id) || null;
const channelOf = (id) => channels().find((c) => c.channel === id) || null;
const teamName = (slug) => (state.data?.teams || []).find((t) => t.slug === slug)?.name || slug || '';
const orgName = (slug) => state.data?.orgs?.[slug] || slug || '';
/** The page of a team's managers: the apps delegated to their team only, not the admin team's. */
const scoped = () => Boolean(state.data?.apps);
/** The teams an app may be delegated to: every one but the admin team, whose they all are. */
const delegable = () => (state.data?.teams || []).filter((t) => t.slug !== state.data?.admin);
// Where a channel is filed in the inbox: its customer's and its team's pages in Customers and
// Teams (ui/admin.js), so the portal's organizations and the inbox's customers are told apart.
const customerHref = (slug) => Address.adminHref({ tab: 'orgs', sel: slug });
const teamHref = (slug) => Address.adminHref({ tab: 'teams', sel: slug });
const customerLink = (slug) => `<a href="${esc(customerHref(slug))}">${esc(orgName(slug))}</a>`;
const teamLink = (slug) => `<a href="${esc(teamHref(slug))}">${esc(teamName(slug))}</a>`;
/** A channel's customer, as the inbox names it, else the name its people are told. */
const customerOf = (c) => (c.route?.org ? orgName(c.route.org) : '');

const when = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, {
    month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), hour: '2-digit', minute: '2-digit',
  });
};
const time = (iso) => (iso ? `<time datetime="${esc(iso)}" title="${esc(new Date(iso).toLocaleString())}">${esc(when(iso))}</time>` : '');
const tag = (text, cls = '') => `<span class="tag${cls ? ` ${cls}` : ''}">${esc(text)}</span>`;
const audienceTag = (a) => (a === 'individual' ? tag('Individual', 'individual') : tag('Shared', 'shared'));
const stateOf = (c) => {
  if (c.hostSuspended) return tag('App suspended', 'off');
  if (c.enabled) return tag('Enabled', 'on');
  if (c.resumable) return tag('Not finished', 'open');
  return tag(c.enabledAt ? 'Suspended' : 'Not enabled', 'off');
};
/** The inbox's threads of a channel: a search in it (src/searchentity.js, `in=`). */
const inboxOf = (c) => Address.inboxHref({
  team: c.route?.team || state.data?.admin || 'admin',
  query: { q: `#${c.name}`, in: `channel:portal:${c.channel}.embed.invalid:${c.channel}` },
});
const requestThread = (kind, id) => Address.inboxHref({ team: state.data?.admin || 'admin', thread: `request:${kind}:${id}` });
const actorOf = (by, none = 'An operator') => (by ? esc(by) : none);

// ---- the record, in words --------------------------------------------------------------------

const VIA = (via) => {
  if (!via || via === 'tenant') return 'their organization';
  const at = via.indexOf(':');
  return via.startsWith('domain:') ? `the mail domain ${via.slice(at + 1)}` : `the organization ID ${via.slice(at + 1)}`;
};
const catchText = (v) => {
  const at = String(v || '').indexOf(':');
  const kind = v.slice(0, at);
  return `${kind === 'domain' ? 'the mail domain' : 'the organization ID'} <code>${esc(v.slice(at + 1))}</code>`;
};

/** An entry of the record as a sentence: who did what, to what. */
function sentence(e, { here = '' } = {}) {
  const ch = e.channel && e.channel !== here
    ? ` <a href="${href('org', e.channel)}" data-go="org" data-id="${esc(e.channel)}">#${esc(e.channelName || e.channel)}</a>` : '';
  const chOf = ch ? ` of${ch}` : '';
  const app = !here && e.host ? ` <a href="${href('host', e.host)}" data-go="host" data-id="${esc(e.host)}">${esc(e.host)}</a>` : '';
  const by = `<b>${actorOf(e.by)}</b>`;
  const who = `<b>${esc(e.who || 'someone')}</b>`;
  const was = e.was && e.was !== e.value ? ` <span class="sub">(was ${esc(e.was)})</span>` : '';
  const onOff = e.value === 'on';
  switch (e.what) {
    case 'host.added': return `App${app} registered, ${esc(e.detail === 'assertion' ? 'signing its own assertions' : 'forwarding its users\' tokens')}`;
    case 'host.auto': return `${by} turned auto-approval of every organization of${app || ' the app'} <b>${onOff ? 'on' : 'off'}</b>`;
    case 'host.product': return `${by} set the product of${app || ' the app'} to <code>${esc(e.value || 'none')}</code>${was}`;
    case 'host.audience': return `${by} set the default audience of${app || ' the app'}'s new organizations to <b>${esc(e.value)}</b>${was}`;
    case 'host.suspended': return `${by} <b>${onOff ? 'suspended' : 'resumed'}</b>${app || ' the app'}`;
    case 'host.scopes': return `${by} changed the scopes of${app || ' the app'} to <code>${esc(e.value)}</code>`;
    case 'host.team': return e.value
      ? `${by} delegated${app || ' the app'} to <b>${esc(teamName(e.value))}</b>${e.was ? ` <span class="sub">(was ${esc(teamName(e.was))})</span>` : ''}`
      : `${by} took${app || ' the app'} back to the admin team${e.was ? ` <span class="sub">(was ${esc(teamName(e.was))})</span>` : ''}`;
    case 'host.keys': return `${by} changed the signing keys of${app || ' the app'} to <code>${esc(e.value || 'none')}</code>`;
    case 'channel.reserved': return `${e.by ? by : '<b>An operator</b>'} made${ch || ' the channel'}${app ? ` on${app}` : ''} for ${esc(e.who || e.detail || 'an organization')}`;
    case 'channel.enabled': return onOff ? `${e.by ? by : '<b>An operator</b>'} <b>enabled</b>${ch || ' the channel'}` : `${by} <b>suspended</b>${ch || ' the channel'}`;
    case 'channel.auto': return `${by} turned auto-approval${chOf} <b>${onOff ? 'on' : 'off'}</b>`;
    case 'channel.shown': return e.value ? `${by} named the customer${chOf} “${esc(e.value)}”${e.was ? ` <span class="sub">(was “${esc(e.was)}”)</span>` : ''}` : `${by} gave the customer${chOf} the identity provider's name back`;
    case 'channel.audience': return `${by} made${ch || ' the channel'} <b>${esc(e.value)}</b>${was}`;
    case 'channel.consolidated': return `${by} moved the access request from empty #${esc(e.value)} to${ch || ' this channel'}`;
    case 'channel.catch': return `${by} let ${catchText(e.value)} into${ch || ' the channel'}`;
    case 'channel.uncatch': return `${by} took ${catchText(e.value)} off${ch || ' the channel'}`;
    case 'member.added': return e.value === 'auto'
      ? `${who} was <b>auto-approved</b> into${ch || ' the channel'} by ${esc(VIA(e.detail))}, a rule of ${actorOf(e.by, 'an admin')}`
      : `${e.by ? by : '<b>An operator</b>'} enrolled ${who} in${ch || ' the channel'}`;
    case 'member.active': return `${by} <b>${onOff ? 'restored' : 'revoked'}</b> ${who}${chOf}`;
    case 'request.asked': return `${who}${e.detail ? ` (${esc(e.detail)})` : ''} asked for access${app ? ` to${app}` : ''}`;
    case 'request.pending': return `${who} asked for access again${app ? ` to${app}` : ''}`;
    case 'request.approved': return e.value === 'auto' ? `${who}'s request was <b>auto-approved</b>${ch ? ` into${ch}` : ''}` : `${by} <b>approved</b> ${who}${ch ? ` into${ch}` : ''}`;
    case 'request.declined': return `${by} <b>declined</b> ${who}${e.detail ? `: “${esc(e.detail)}”` : ''}`;
    default: return `${esc(e.what)} ${esc(e.value || '')}`;
  }
}

/** The record of `key` (`all`, `host:<id>`, `channel:<id>`): loaded once, older on request. */
function logOf(key) {
  if (key === 'all' && !state.logs.has('all') && state.data) {
    state.logs.set('all', { entries: state.data.log || [], cursor: state.data.cursor, loading: false });
  }
  if (!state.logs.has(key)) {
    state.logs.set(key, { entries: [], cursor: null, loading: true });
    moreLog(key, true);
  }
  return state.logs.get(key);
}
async function moreLog(key, first = false) {
  const log = state.logs.get(key);
  log.loading = true;
  const [kind, id] = key.split(/:(.*)/s);
  const p = new URLSearchParams();
  if (kind === 'host') p.set('host', id);
  if (kind === 'channel') p.set('channel', id);
  if (!first && log.cursor) p.set('before', log.cursor);
  try {
    const out = await api('GET', `portal/log?${p}`);
    log.entries = first ? out.entries : [...log.entries, ...out.entries];
    log.cursor = out.cursor;
  } catch (e) {
    log.error = e.message;
  }
  log.loading = false;
  render();
}
function recordCard(key, { here = '', heading = 'History', limit = Infinity } = {}) {
  const log = logOf(key);
  const shown = log.entries.slice(0, limit);
  const rows = shown.map((e) => `<li><span class="pa-when">${time(e.at)}</span><span class="pa-what">${sentence(e, { here })}</span></li>`).join('');
  const more = limit === Infinity && log.cursor
    ? `<button class="link" data-more="${esc(key)}"${log.loading ? ' disabled' : ''}>Show older</button>` : '';
  const empty = log.loading ? '<p class="sub">Loading…</p>' : '<p class="sub">Nothing recorded yet.</p>';
  return `<section class="card"><h2>${esc(heading)}</h2>${log.error ? `<p class="pa-err">${esc(log.error)}</p>` : ''}${rows ? `<ol class="pa-log">${rows}</ol>` : empty}${more}</section>`;
}

// ---- the sidebar ----------------------------------------------------------------------------

function renderNav() {
  if (!state.data) {
    $('navList').innerHTML = `<div class="navempty">${esc(state.error || 'Loading…')}</div>`;
    $('navFoot').innerHTML = '';
    return;
  }
  const f = state.filter.toLowerCase();
  const hit = (...xs) => !f || xs.some((x) => String(x || '').toLowerCase().includes(f));
  const mode = SideNav.sortOf('portal') === 'name' ? 'name' : 'activity';
  const on = (view, id = '') => state.q.view === view && (state.q.id || '') === id;
  const waits = pending().length + openLobbies().length;
  // Each app with its organizations' channels under it, each named for the customer the inbox
  // files it under (Customers), its channel's name after it.
  // A tree, as Topics' sidebar (ui/topics.js): each app a row with a chevron that opens or folds
  // its organizations' channels under it, each named for the customer the inbox files it under
  // (Customers), its channel's name after it. An app is open when you opened it (kept in the
  // browser, SideNav.isOpen; opening one of its organizations opens it), or while the filter
  // finds one of its organizations.
  const item = ({
    sel, depth = 0, fold = null, lead, label = '', labelHtml = null, title = '', count = '', countTitle = '', cls = '',
  }) => {
    const [view, id = ''] = sel.split(/:(.*)/s);
    const here = on(view, id);
    const chev = fold
      ? `<button class="chev" data-fold="${esc(fold.key)}" aria-expanded="${fold.open}" aria-label="${fold.open ? 'Fold' : 'Open'} ${esc(label)}"></button>`
      : '<span class="chev none" aria-hidden="true"></span>';
    return `<li class="navrow d${depth}${here ? ' on' : ''}${cls ? ` ${cls}` : ''}">${chev}<button class="pick" data-sel="${esc(sel)}"${title ? ` title="${esc(title)}"` : ''}${here ? ' aria-current="page"' : ''}>
      ${lead}<span class="nm">${labelHtml ?? esc(label)}</span>${count !== '' ? `<span class="n"${countTitle ? ` title="${esc(countTitle)}"` : ''}>${esc(count)}</span>` : ''}</button></li>`;
  };
  const orgRow = (c, depth = 1) => {
    const customer = customerOf(c);
    return item({
      sel: `org:${c.channel}`,
      depth,
      lead: SideNav.tile(customer || c.shownName || c.name),
      label: customer || `#${c.name}`,
      labelHtml: customer ? `${esc(customer)} <i>#${esc(c.name)}</i>` : `#${esc(c.name)} <i>no customer</i>`,
      count: c.members,
      countTitle: plural(c.members, 'member'),
      title: `#${c.name}: ${customer ? `customer ${customer}` : 'filed under no customer'}${c.route?.team ? `, team ${teamName(c.route.team)}` : ''}; ${c.orgName || c.tenant} signs in on ${c.host}; ${c.audience}${c.enabled ? '' : ', not enabled'}`,
      cls: c.enabled && !c.hostSuspended ? '' : 'pa-off',
    });
  };
  const channelHit = (c) => hit(
    c.name,
    c.host,
    c.shownName,
    c.orgName,
    c.tenant,
    c.customer,
    customerOf(c),
    c.route?.org,
    teamName(c.route?.team),
  );
  const rankOrgs = (cs) => SideNav.rank(cs, mode, {
    activity: (c) => c.members, latest: (c) => c.approvedAt || c.enabledAt, name: (c) => customerOf(c) || c.name,
  });
  const orgsOf = (host) => channels().filter((c) => c.host === host);
  const appRows = SideNav.rank(hosts().filter((h) => hit(h.host, h.product) || orgsOf(h.host).some(channelHit)), mode, {
    activity: (h) => h.members, name: (h) => h.host,
  }).map((h) => {
    const all = orgsOf(h.host);
    // The filter shows the organizations it finds, or all of an app it finds by its name.
    const shown = f && !hit(h.host, h.product) ? all.filter(channelHit) : all;
    const key = `portal:${h.host}`;
    // An organization opened (a link, the address) opens its app once; folded, it stays so.
    if (state.q.view === 'org' && state.revealed !== state.q.id && all.some((c) => c.channel === state.q.id)) {
      state.revealed = state.q.id;
      SideNav.setOpen(key, true);
    }
    const open = SideNav.isOpen(key) || (Boolean(f) && shown.some(channelHit));
    return item({
      sel: `host:${h.host}`,
      fold: all.length ? { key, open } : null,
      lead: SideNav.tile(h.host),
      label: h.host,
      count: h.channels,
      countTitle: plural(h.channels, 'organization'),
      title: `${h.product ? `${h.product}, ` : ''}${h.mode === 'assertion' ? 'signs its own assertions' : 'forwards its users\' tokens'}${h.suspended ? ', suspended' : ''}`,
      cls: h.suspended ? 'pa-off' : '',
    }) + (open ? rankOrgs(shown).map((c) => orgRow(c)).join('') : '');
  }).join('');
  // A channel of an app the portal did not list (it answered without it): on its own.
  const known = new Set(hosts().map((h) => h.host));
  const strays = rankOrgs(channels().filter((c) => !known.has(c.host) && channelHit(c)));
  $('navList').innerHTML = [
    SideNav.todo({
      sel: 'waiting', on: on('waiting'), label: 'Waiting', count: waits, title: scoped() ? 'Access requests to your team\'s apps' : 'Access requests and lobbies that wait for the admin team',
    }),
    SideNav.todo({ sel: 'overview', on: on('overview'), label: 'Overview' }),
    SideNav.todo({ sel: 'activity', on: on('activity'), label: 'Activity', title: 'Every change of the portal\'s settings, the latest first' }),
    SideNav.head('Apps'),
    appRows ? `<ul class="navtree">${appRows}</ul>` : `<div class="navempty">${f && hosts().length ? 'None matches.' : 'No app embeds the portal.'}</div>`,
    strays.length ? `${SideNav.head('Other organizations')}<ul class="navtree">${strays.map((c) => orgRow(c, 0)).join('')}</ul>` : '',
    // The standalone portal is the admin team's.
    ...(scoped() ? [] : [
      SideNav.head('Standalone portal'),
      `<ul class="navtree">${item({
        sel: 'lobbies', lead: SideNav.tile('L'), label: 'Lobbies', count: lobbies().length, title: 'Companies that signed in to the portal with their mail address',
      })}</ul>`,
    ]),
  ].join('');
  $('navFoot').innerHTML = SideNav.foot('portal');
  SideNav.wire($('nav'), renderNav);
  for (const b of $('navList').querySelectorAll('[data-fold]')) {
    b.onclick = () => {
      SideNav.setOpen(b.dataset.fold, b.getAttribute('aria-expanded') !== 'true');
      renderNav();
      $('navList').querySelector(`[data-fold="${CSS.escape(b.dataset.fold)}"]`)?.focus();
    };
  }
  for (const b of $('navList').querySelectorAll('[data-sel]')) {
    b.onclick = () => {
      const [view, id = ''] = b.dataset.sel.split(/:(.*)/s);
      go(view, id);
    };
  }
}

// ---- the views ------------------------------------------------------------------------------

const dl = (rows) => `<dl class="pa-facts">${rows.filter(Boolean).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`;
const radios = (name, value, options) => `<div class="pa-radios" role="radiogroup">${options.map((o) => `<label class="pa-radio"><input type="radio" name="${esc(name)}" value="${esc(o.value)}"${o.value === value ? ' checked' : ''}><span><b>${esc(o.label)}</b>${o.hint ? `<span class="sub">${esc(o.hint)}</span>` : ''}</span></label>`).join('')}</div>`;
const AUDIENCE = [
  { value: 'shared', label: 'Shared', hint: 'Everyone of the organization sees every thread of the channel.' },
  { value: 'individual', label: 'Individual', hint: 'Each person sees only the threads they started, wrote in or were added to.' },
];
const title = (text, sub = '', tags = '') => `<div class="pa-title"><h1>${esc(text)}</h1>${tags ? `<div class="pa-tags">${tags}</div>` : ''}</div>${sub ? `<p class="pa-sub">${sub}</p>` : ''}`;

function overview() {
  const hs = hosts();
  const cs = channels();
  const members = cs.reduce((n, c) => n + (c.members || 0), 0);
  const kpi = (n, label, view) => `<a class="pa-kpi" href="${href(view)}" data-go="${view}"><b>${esc(n)}</b><span>${esc(label)}</span></a>`;
  const waits = pending().length + openLobbies().length;
  const intro = scoped()
    ? `The apps of the customer portal delegated to ${esc([...new Set(hs.map((h) => teamName(h.team)))].join(' and '))}: their organizations and people, and every change of them. Their managers change them here, as the admin team does.`
    : 'The customer portal: the apps that embed it, their organizations and people, the standalone portal\'s lobbies, and every change of them.';
  return `${title('Portal', intro)}
    ${state.data.portalBound ? '' : '<p class="pa-err">The customer portal is not connected to this inbox (PORTAL_WORKER): only the lobbies show.</p>'}
    <div class="pa-kpis">
      ${kpi(waits, waits === 1 ? 'waits' : 'wait', 'waiting')}
      ${kpi(hs.length, hs.length === 1 ? 'app' : 'apps', hs[0] ? 'host' : 'overview')}
      ${kpi(cs.filter((c) => c.enabled).length, 'organizations enabled', 'overview')}
      ${kpi(members, members === 1 ? 'member' : 'members', 'overview')}
      ${scoped() ? '' : kpi(lobbies().length, 'lobbies', 'lobbies')}
    </div>
    <section class="card"><h2>Apps</h2>${hostTable(hs)}</section>
    ${recordCard('all', { heading: 'Latest changes', limit: 12 })}
    <p><a href="${href('activity')}" data-go="activity">All activity</a></p>`;
}

function hostTable(hs) {
  if (!hs.length) return '<p class="sub">No app embeds the portal yet: an operator registers one (docs/PORTAL-INTEGRATION.md, "Operator setup").</p>';
  return `<div class="pa-scroll"><table><thead><tr><th>App</th><th>Managed by</th><th>Sign-in</th><th>New organizations</th><th class="n">Organizations</th><th class="n">Members</th><th class="n">Waiting</th></tr></thead><tbody>${hs.map((h) => `<tr>
    <td><a href="${href('host', h.host)}" data-go="host" data-id="${esc(h.host)}"><b>${esc(h.host)}</b></a>${h.product ? ` <span class="sub">${esc(h.product)}</span>` : ''}${h.suspended ? ` ${tag('Suspended', 'off')}` : ''}</td>
    <td>${h.team ? esc(teamName(h.team)) : '<span class="sub">The admin team</span>'}</td>
    <td>${h.mode === 'assertion' ? 'Its own assertions' : esc([h.provider?.provider, h.provider?.environment].filter(Boolean).join(' ') || 'User tokens')}</td>
    <td>${audienceTag(h.defaultAudience)} ${h.autoApprove ? tag('Auto-approved', 'on') : tag('By request')}</td>
    <td class="n">${esc(h.channels)}</td><td class="n">${esc(h.members)}</td><td class="n">${esc(h.pending || '')}</td></tr>`).join('')}</tbody></table></div>`;
}

function channelTable(cs) {
  if (!cs.length) return '<p class="sub">No organization yet.</p>';
  return `<div class="pa-scroll"><table><thead><tr><th>Channel</th><th>Customer</th><th>Team</th><th>Signs in as</th><th>Who sees threads</th><th>Auto-approval</th><th class="n">Members</th><th>Status</th></tr></thead><tbody>${cs.map((c) => `<tr>
    <td><a href="${href('org', c.channel)}" data-go="org" data-id="${esc(c.channel)}"><b>#${esc(c.name)}</b></a></td>
    <td>${c.route?.org ? customerLink(c.route.org) : '<span class="pa-err">none</span>'}</td>
    <td>${c.route?.team ? teamLink(c.route.team) : '<span class="sub">none</span>'}</td>
    <td>${esc(c.orgName || '')}<div class="sub"><code>${esc(c.tenant)}</code></div></td>
    <td>${audienceTag(c.audience)}</td>
    <td>${c.autoApprove ? tag('On', 'on') : tag('Off')}</td>
    <td class="n">${esc(c.members)}</td><td>${stateOf(c)}</td></tr>`).join('')}</tbody></table></div>`;
}

function hostView(h) {
  if (!h) return `${title('No such app')}<p class="sub">It may have been removed. <a href="${href('overview')}" data-go="overview">Back to the overview</a></p>`;
  const user = h.mode === 'user-token';
  const cs = channels().filter((c) => c.host === h.host);
  const rs = pending().filter((r) => r.host === h.host);
  const signIn = user ? dl([
    ['Sign-in', 'Its users\' own tokens, which the portal checks with their identity provider'],
    ['Provider', esc([h.provider?.provider, h.provider?.environment].filter(Boolean).join(', ') || '—')],
    h.provider?.issuer && ['Issuer', `<code>${esc(h.provider.issuer)}</code>`],
    h.provider?.clientIds?.length && ['Client IDs', h.provider.clientIds.map((x) => `<code>${esc(x)}</code>`).join(' ')],
    ['Scopes', h.scopes.map((s) => `<code>${esc(s)}</code>`).join(' ') || '<span class="pa-err">none: it is admitted to nothing</span>'],
  ]) : dl([
    ['Sign-in', 'Assertions its backend signs for its users; it enrolls them by hand'],
    ['Issuer', `<code>${esc(h.issuer || '—')}</code>`],
    ['Keys', h.keys.map((k) => `<code>${esc(k)}</code>`).join(' ') || 'none'],
    ['Scopes', h.scopes.map((s) => `<code>${esc(s)}</code>`).join(' ') || '<span class="pa-err">none: it is admitted to nothing</span>'],
  ]);
  return `${title(h.host, `${h.product ? `Its channels are named <code>#${esc(h.product)}-…</code>. ` : ''}${plural(h.channels, 'organization')}, ${plural(h.members, 'member')}.`, `${h.suspended ? tag('Suspended', 'off') : tag('Admitted', 'on')}${h.autoApprove ? ` ${tag('Auto-approves every organization', 'on')}` : ''}`)}
    <section class="card"><h2>New organizations</h2>
      <form class="pa-form" data-form="host" data-host="${esc(h.host)}">
        <label class="fld"><span>Product, what its channels are named after</span><input name="product" value="${esc(h.product || '')}" maxlength="30" autocomplete="off"></label>
        <fieldset class="pa-group"><legend>Who sees a new organization's threads, unless an approval says otherwise</legend>${radios('audience', h.defaultAudience, AUDIENCE)}</fieldset>
        ${user ? `<label class="pa-check"><input type="checkbox" name="auto"${h.autoApprove ? ' checked' : ''}><span><b>Approve every organization that signs in</b><span class="sub">Its first person is enrolled at once, its channel filed under ${h.team ? esc(teamName(h.team)) : 'the team of the product'} and auto-approving the organization's next members (at most ${esc(h.autoHourly)} new organizations an hour; ${esc(h.autoLastHour || 0)} in the last).${h.autoBy ? ` Last set by ${esc(h.autoBy)} ${esc(when(h.autoAt))}.` : ''}</span></span></label>` : ''}
        <div class="pa-actions"><button class="primary" type="submit">Save</button>${h.settingsBy ? `<span class="sub">Last changed by ${esc(h.settingsBy)} ${time(h.settingsAt)}</span>` : ''}</div>
      </form>
    </section>
    ${teamCard(h)}
    <section class="card"><h2>Sign-in</h2>${signIn}<p class="hint">Registered by an operator, with its public keys or its identity provider and its Access service token: none of it is changed here.</p></section>
    <section class="card"><h2>Organizations</h2>${channelTable(cs)}</section>
    ${rs.length ? `<section class="card"><h2>Waiting</h2><ul class="pa-list">${rs.map((r) => `<li><a href="${href('waiting')}" data-go="waiting">${esc(r.name || r.email || 'Someone')}</a> <span class="sub">${esc(r.orgName || r.tenant || '')}, ${time(r.requestedAt)}</span></li>`).join('')}</ul></section>` : ''}
    <section class="card"><h2>${h.suspended ? 'Suspended' : 'Suspend'}</h2>
      <p class="hint">${h.suspended ? 'None of its calls is admitted, and none is recorded as an access request. Its scopes, organizations and members stay as they were.' : 'Admits none of its calls from then on, whoever makes them, and records none as an access request. Its scopes, organizations and members stay, and resuming brings them back.'}</p>
      <div class="pa-actions">${h.suspended ? `<button data-host-suspend="${esc(h.host)}" data-on="0">Resume ${esc(h.host)}</button>` : `<button class="danger" data-host-suspend="${esc(h.host)}" data-on="1">Suspend ${esc(h.host)}</button>`}</div>
    </section>
    ${recordCard(`host:${h.host}`)}`;
}

/**
 * Whom the app is delegated to: a team whose managers change it here too, as the admin team does,
 * and under which its new organizations' channels are filed. The admin team picks it; the team's
 * managers see it.
 */
function teamCard(h) {
  const what = 'Its managers change the app\'s settings, its organizations and members here, and decide its access requests; its new organizations\' channels are filed under it. The admin team keeps all of it, and only it delegates.';
  if (scoped()) {
    return `<section class="card"><h2>Managed by</h2>${dl([['Team', `<a href="${esc(Address.adminHref({ tab: 'teams', sel: h.team }))}">${esc(teamName(h.team))}</a>`]])}
      <p class="hint">The admin team delegated ${esc(h.host)} to ${esc(teamName(h.team))}. ${what}</p></section>`;
  }
  const teams = delegable();
  const gone = h.team && !teams.some((t) => t.slug === h.team);
  return `<section class="card"><h2>Managed by</h2>
    <form class="pa-form" data-form="team" data-host="${esc(h.host)}">
      <label class="fld"><span>The team it is delegated to</span><select name="team">
        <option value=""${h.team ? '' : ' selected'}>None: the admin team's alone</option>
        ${gone ? `<option value="${esc(h.team)}" selected>${esc(h.team)} (no such team)</option>` : ''}
        ${teams.map((t) => `<option value="${esc(t.slug)}"${t.slug === h.team ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}
      </select></label>
      <p class="hint">${what}</p>
      <div class="pa-actions"><button class="primary" type="submit">Save</button></div>
    </form>
  </section>`;
}

function membersOf(c) {
  if (!state.members.has(c.channel)) {
    state.members.set(c.channel, null);
    api('GET', `portal/members?channel=${encodeURIComponent(c.channel)}`)
      .then((out) => { state.members.set(c.channel, out.members); render(); })
      .catch((e) => { state.members.set(c.channel, { error: e.message }); render(); });
  }
  const ms = state.members.get(c.channel);
  if (!ms) return '<p class="sub">Loading…</p>';
  if (ms.error) return `<p class="pa-err">${esc(ms.error)}</p>`;
  if (!ms.length) return '<p class="sub">Nobody yet.</p>';
  return `<div class="pa-scroll"><table><thead><tr><th>Person</th><th>How</th><th>Since</th><th>Status</th><th></th></tr></thead><tbody>${ms.map((m) => `<tr class="${m.active ? '' : 'left'}">
    <td><b>${esc(m.name || 'Customer')}</b>${m.email || m.seenEmail ? `<div class="sub">${esc(m.email || m.seenEmail)}</div>` : ''}</td>
    <td>${m.auto ? `Auto-approved by ${esc(VIA(m.via))}` : `${m.approvedBy ? `Approved by ${esc(m.approvedBy)}` : 'Enrolled by an operator'}${m.via !== 'tenant' ? `, by ${esc(VIA(m.via))}` : ''}`}</td>
    <td class="nw">${time(m.approvedAt)}</td>
    <td>${m.active ? tag('Member', 'on') : `${tag('Revoked', 'off')}${m.activeBy ? `<div class="sub">by ${esc(m.activeBy)} ${time(m.activeAt)}</div>` : ''}`}</td>
    <td><button class="link" data-member="${esc(m.actor)}" data-channel="${esc(c.channel)}" data-name="${esc(m.name || 'Customer')}" data-on="${m.active ? 0 : 1}">${m.active ? 'Revoke' : 'Restore'}</button></td></tr>`).join('')}</tbody></table></div>`;
}

function orgView(c) {
  if (!c) return `${title('No such organization')}<p class="sub"><a href="${href('overview')}" data-go="overview">Back to the overview</a></p>`;
  const h = hostOf(c.host);
  const user = c.mode === 'user-token';
  const route = c.route || {};
  const request = !scoped() && c.autoReserved && requests().find((r) => r.channel === c.channel);
  const facts = dl([
    ['App', `<a href="${href('host', c.host)}" data-go="host" data-id="${esc(c.host)}">${esc(c.host)}</a>${c.product ? ` <span class="sub">${esc(c.product)}</span>` : ''}`],
    ['Customer', route.org ? `${customerLink(route.org)} <span class="sub">in Customers, where its threads are filed</span>` : '<span class="pa-err">none: no rule files it under a customer, so its threads land unassigned</span>'],
    ['Team', route.team ? `${teamLink(route.team)} <span class="sub">works its threads</span>` : '<span class="pa-err">none: its threads land in the admin team\'s inbox</span>'],
    ['Signs in as', `${esc(c.orgName || 'its name was not readable')} <code>${esc(c.tenant)}</code> <span class="sub">the organization of the app's identity provider</span>`],
    ['Made', c.approvedBy ? `approved by ${esc(c.approvedBy)} ${time(c.approvedAt)}${c.autoReserved ? ', by the app\'s own auto-approval' : ''}` : 'by an operator'],
    ['Channel', `<code>${esc(c.channel)}</code> · <a href="${esc(inboxOf(c))}">Its threads in the inbox</a>`],
    ...(request ? [['Access', `<a href="${esc(requestThread('integration', request.id))}">Review the access request</a>`]] : []),
  ]);
  const shown = c.audienceName || '';
  const filed = route.org ? `The channel of ${customerLink(route.org)}${route.team ? `, worked by ${teamLink(route.team)},` : ''}` : `${esc(c.shownName || c.orgName || c.tenant)}'s channel, filed under no customer,`;
  return `${title(`#${c.name}`, `${filed} on <a href="${href('host', c.host)}" data-go="host" data-id="${esc(c.host)}">${esc(c.host)}</a>: ${plural(c.members, 'member')}${c.revoked ? `, ${c.revoked} revoked` : ''}.`, `${stateOf(c)} ${audienceTag(c.audience)}${c.autoApprove ? ` ${tag('Auto-approving', 'on')}` : ''}`)}
    <section class="card"><h2>Facts</h2>${facts}</section>
    <section class="card"><h2>Who sees its threads</h2>
      <form class="pa-form" data-form="audience" data-channel="${esc(c.channel)}">
        ${radios('audience', c.audience, AUDIENCE)}
        <p class="hint">Switching moves no thread: each stays its people's, and Adobe's people see them all either way. An individual channel's thread agents learn about each person into a knowledge base of their own.${c.audienceBy ? ` Last set by ${esc(c.audienceBy)} ${esc(when(c.audienceAt))}.` : ' Nobody set it: shared, as every channel starts.'}</p>
        <div class="pa-actions"><button class="primary" type="submit">Save</button></div>
      </form>
    </section>
    <section class="card"><h2>Its people are told it is</h2>
      <form class="pa-form" data-form="shown" data-channel="${esc(c.channel)}">
        <label class="fld"><span>The customer's name, as its people know it</span><input name="name" value="${esc(shown)}" maxlength="120" autocomplete="off"></label>
        <p class="hint">What the app says when it says who can read a shared channel ("Everyone at ${esc(c.shownName || 'Acme')} who uses Support, and Adobe Support"). Empty: ${c.orgName ? `the identity provider's, ${esc(c.orgName)}` : 'none, and the app says it in general words'}.</p>
        <div class="pa-actions"><button class="primary" type="submit">Save</button></div>
      </form>
    </section>
    ${user ? `<section class="card"><h2>Auto-approval</h2>
      <form class="pa-form" data-form="auto" data-channel="${esc(c.channel)}">
        <label class="pa-check"><input type="checkbox" name="on"${c.autoApprove ? ' checked' : ''}><span><b>Enroll the organization's next people on their first call</b><span class="sub">At most ${esc(c.autoHourly)} an hour (${esc(c.autoLastHour || 0)} in the last); beyond, they wait as a request. ${plural(c.autoMembers || 0, 'member')} so far.${c.autoBy ? ` Last set by ${esc(c.autoBy)} ${esc(when(c.autoAt))}.` : ''}</span></span></label>
        <label class="fld"><span>Also these organization IDs, one a line</span><textarea name="tenants" rows="2">${esc((c.tenants || []).map((x) => x.value).join('\n'))}</textarea></label>
        <label class="fld"><span>And whoever has a verified address at these mail domains, one a line</span><textarea name="domains" rows="2">${esc((c.domains || []).map((x) => x.value).join('\n'))}</textarea></label>
        <div class="pa-actions"><button class="primary" type="submit">Save</button></div>
      </form>
    </section>` : ''}
    <section class="card"><h2>Members</h2>${membersOf(c)}</section>
    <section class="card"><h2>${c.enabled ? 'Suspend' : 'Status'}</h2>
      ${(() => {
    if (h?.suspended) return '<p class="hint">Its app is suspended: nobody of it is admitted, whatever this channel says.</p>';
    if (c.enabled) return `<p class="hint">Admits none of its people from then on. Its members, threads and settings stay, and resuming it lets them in again.</p><div class="pa-actions"><button class="danger" data-channel-state="${esc(c.channel)}" data-on="0">Suspend #${esc(c.name)}</button></div>`;
    if (c.enabledAt) return `<p class="hint">Suspended${c.stateBy ? ` by ${esc(c.stateBy)} ${esc(when(c.stateAt))}` : ''}: nobody of it is admitted.</p><div class="pa-actions"><button data-channel-state="${esc(c.channel)}" data-on="1">Resume #${esc(c.name)}</button></div>`;
    return '<p class="hint">Never enabled: approving its access request files it in the inbox and enables it.</p>';
  })()}
    </section>
    ${recordCard(`channel:${c.channel}`, { here: c.channel })}`;
}

function requestCard(r) {
  const m = r.mapping;
  const into = m && m.enabled;
  const h = hostOf(r.host);
  const person = r.name || r.email || 'Someone';
  const org = r.orgName || r.tenant || (r.email ? r.email.split('@')[1] : 'no organization');
  // A team's managers file a new organization under their app's team, and nowhere else.
  const teams = scoped() ? delegable().filter((t) => t.slug === r.hostTeam) : delegable();
  const team = (m && m.route && m.route.team) || r.suggest?.team || teams[0]?.slug || '';
  let off = '';
  if (!state.data.portalBound) off = 'The customer portal is not connected to this inbox.';
  else if (m && !m.enabled && !m.resumable) off = 'This organization\'s channel is suspended, or was set up by hand: resume it on its page first.';
  else if (!into && !teams.length) off = 'There is no team to file its channel under.';
  const audience = (m && m.audience) || r.hostAudience || h?.defaultAudience || 'shared';
  const where = m
    ? `<a href="${href('org', m.channel)}" data-go="org" data-id="${esc(m.channel)}">#${esc(m.name)}</a> ${audienceTag(m.audience)}${m.enabled ? '' : ' (not enabled)'}${m.via ? `, which lists ${esc(VIA(m.via))}` : ''}`
    : 'New organization for this app: approving makes its channel';
  const fields = into ? `
      <label class="fld"><span>Their name, as the channel shows it</span><input name="person" required maxlength="120" value="${esc(r.suggest?.person || '')}"></label>
      ${m.autoApprove ? '' : '<label class="pa-check"><input type="checkbox" name="auto"><span><b>Auto-approve the organization\'s next people</b></span></label>'}` : `
      <div class="pa-row">
        <label class="fld grow"><span>Channel name</span><input name="name" ${m ? 'readonly' : 'required'} maxlength="80" value="${esc(m ? m.name : r.suggest?.name || '')}"></label>
        <label class="fld grow"><span>Customer${r.suggest?.known ? `: ${esc(r.suggest.orgName || r.suggest.org)}` : ' (new)'}</span><input name="org" required maxlength="63" value="${esc((m && m.route && m.route.org) || r.suggest?.org || '')}"></label>
        <label class="fld grow"><span>Team</span><select name="team"${scoped() ? ' disabled' : ''}>${teams.map((t) => `<option value="${esc(t.slug)}"${t.slug === team ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>
      </div>
      <label class="fld"><span>Their name, as the channel shows it</span><input name="person" required maxlength="120" value="${esc(r.suggest?.person || '')}"></label>
      <fieldset class="pa-group"><legend>Who sees its threads</legend>${radios(`audience-${r.id}`, audience, AUDIENCE)}</fieldset>
      <label class="pa-check"><input type="checkbox" name="auto"><span><b>Auto-approve the organization's next people</b><span class="sub">On their first call, at most 30 an hour.</span></span></label>`;
  const declining = state.declining === r.id;
  return `<article class="pa-req">
    <h3>${esc(person)} <span class="sub">(${esc(org)})</span> asks for ${esc(r.product || r.host)}</h3>
    ${dl([
    ['App', `<a href="${href('host', r.host)}" data-go="host" data-id="${esc(r.host)}">${esc(r.host)}</a>`],
    ['Organization', r.tenant ? `${esc(r.orgName || 'its name was not readable')} <code>${esc(r.tenant)}</code>` : 'none: a personal profile'],
    ['Person', `${esc(person)}${r.email ? `, ${esc(r.email)} (verified)` : ', no verified mail address'}`],
    ['Asked', `${time(r.requestedAt)}${r.attempts > 1 ? `, ${plural(r.attempts, 'call')} since` : ''}`],
    ['Lands in', where],
  ])}
    ${off ? `<p class="pa-err">${esc(off)}</p>` : `<form class="pa-form" data-form="approve" data-id="${esc(r.id)}" data-into="${into ? 1 : 0}">${fields}
      <div class="pa-actions"><button class="primary" type="submit">${into ? `Add to #${esc(m.name)}` : (m ? `Finish #${esc(m.name)}` : 'Approve')}</button><button type="button" class="danger" data-decline="${esc(r.id)}">Decline</button></div>
    </form>`}
    ${declining ? `<form class="pa-form pa-decline" data-form="decline" data-id="${esc(r.id)}">
      <label class="fld"><span>Reason, which ${esc(person)} is shown (optional)</span><input name="reason" maxlength="500"></label>
      <div class="pa-actions"><button class="danger" type="submit">Decline ${esc(person)}</button><button type="button" data-decline-cancel>Cancel</button></div></form>` : ''}
    ${scoped() ? '' : `<p class="sub"><a href="${esc(requestThread('integration', r.id))}">Its thread in the admin team's inbox</a></p>`}
  </article>`;
}

function waitingView() {
  const rs = pending();
  const ls = openLobbies();
  const decided = requests().filter((r) => r.status !== 'pending').slice(0, 20);
  const sub = scoped()
    ? 'What your team decides, as the admin team does: people asking for access through its apps.'
    : 'What the admin team decides: people asking for access through an app, and companies asking for a channel in the standalone portal.';
  return `${title('Waiting', sub)}
    <section class="card"><h2>Access requests</h2>${rs.map(requestCard).join('') || '<p class="sub">Nobody waits for access.</p>'}</section>
    ${scoped() ? '' : `<section class="card"><h2>Lobbies asking for a channel</h2>${ls.length ? lobbyTable(ls) : '<p class="sub">No lobby waits.</p>'}</section>`}
    ${decided.length ? `<section class="card"><h2>Decided lately</h2><div class="pa-scroll"><table><thead><tr><th>Person</th><th>App</th><th>Decision</th><th>By</th><th>When</th></tr></thead><tbody>${decided.map((r) => `<tr>
      <td><b>${esc(r.name || r.email || 'Someone')}</b><div class="sub">${esc(r.orgName || r.tenant || '')}</div></td>
      <td>${esc(r.host)}</td>
      <td>${r.status === 'approved' ? tag('Approved', 'on') : tag('Declined', 'off')}${r.channel && channelOf(r.channel) ? ` <a href="${href('org', r.channel)}" data-go="org" data-id="${esc(r.channel)}">#${esc(channelOf(r.channel).name)}</a>` : ''}${r.reason ? `<div class="sub">“${esc(r.reason)}”</div>` : ''}</td>
      <td>${esc(r.decidedBy?.name || r.decidedBy?.email || '')}</td><td class="nw">${time(r.decidedAt)}</td></tr>`).join('')}</tbody></table></div></section>` : ''}`;
}

function lobbyTable(ls) {
  return `<div class="pa-scroll"><table><thead><tr><th>Company</th><th>Uses</th><th class="n">People</th><th>Asked</th><th>Status</th><th></th></tr></thead><tbody>${ls.map((l) => `<tr>
    <td><b>${esc(l.company || l.domain)}</b><div class="sub">${esc(l.domain)}</div></td>
    <td>${(l.tech || []).map((t) => tag(t.name)).join(' ')}</td>
    <td class="n">${esc((l.members || []).length)}</td>
    <td class="nw">${esc(l.requestedBy?.name || l.requestedBy?.email || '')}<div class="sub">${time(typeof l.requestedAt === 'number' ? new Date(l.requestedAt * 1000).toISOString() : l.requestedAt)}</div></td>
    <td>${{ open: tag('Waiting', 'open'), opened: tag('Has a channel', 'on'), declined: tag('Declined', 'off') }[l.status] || tag(l.status)}${l.channel ? `<div class="sub">${l.channel.org ? `${customerLink(l.channel.org)}, ` : ''}${l.channel.team ? teamLink(l.channel.team) : 'no team'}</div>` : ''}</td>
    <td><a href="${esc(requestThread('portal', l.id))}">${l.status === 'open' ? 'Decide in the inbox' : 'Its thread'}</a></td></tr>`).join('')}</tbody></table></div>`;
}

function lobbiesView() {
  return `${title('Lobbies', 'Companies whose people signed in to the standalone portal with their work mail address and asked for a channel. They are opened or declined in the admin team\'s inbox, where the welcome message is written.')}
    <section class="card">${lobbies().length ? lobbyTable(lobbies()) : '<p class="sub">No lobby yet.</p>'}</section>`;
}

function activityView() {
  return `${title('Activity', 'Every change of the portal\'s apps, organizations and members, and every access request asked and decided, the latest first, whoever made it: the inbox, the portal\'s auto-approval, or an operator\'s SQL.')}
    ${recordCard('all', { heading: 'All changes' })}`;
}

/** The forms someone typed in since they were drawn: drawn again, they keep it. */
const dirty = new Set();
const formKey = (f) => f.dataset.form + (f.dataset.id || f.dataset.channel || f.dataset.host || '');

function render() {
  renderNav();
  const page = $('page');
  if (!state.data) {
    page.innerHTML = `<div class="empty">${esc(state.error || 'Loading…')}</div>`;
    return;
  }
  const { view, id } = state.q;
  const html = {
    overview,
    waiting: waitingView,
    host: () => hostView(hostOf(id) || (!id && hosts()[0]) || null),
    org: () => orgView(channelOf(id)),
    lobbies: () => (scoped() ? overview() : lobbiesView()),
    activity: activityView,
  }[view]();
  // Keeps what is being typed in a form that is drawn again (a record that loaded meanwhile).
  const typed = [...page.querySelectorAll('form[data-form]')]
    .filter((f) => dirty.has(formKey(f))).map((f) => [formKey(f), new FormData(f)]);
  const focus = page.contains(document.activeElement) ? document.activeElement.name : null;
  page.innerHTML = `<div class="pa-body">${html}</div>`;
  for (const [key, data] of typed) {
    const f = [...page.querySelectorAll('form[data-form]')].find((x) => formKey(x) === key);
    if (!f) continue;
    for (const el of f.elements) {
      if (!el.name) continue;
      if (el.type === 'checkbox') el.checked = data.has(el.name);
      else if (el.type === 'radio') el.checked = data.get(el.name) === el.value;
      else if (data.has(el.name)) el.value = data.get(el.name);
    }
    if (focus) f.elements[focus]?.focus?.();
  }
}

// ---- what the page does ------------------------------------------------------------------------

function wire() {
  $('find').addEventListener('input', (e) => { state.filter = e.target.value.trim(); renderNav(); });
  const page = $('page');
  page.addEventListener('input', (e) => { const f = e.target.closest('form[data-form]'); if (f) dirty.add(formKey(f)); });
  page.addEventListener('click', async (e) => {
    const a = e.target.closest('a[data-go]');
    if (a && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      go(a.dataset.go, a.dataset.id || '');
      return;
    }
    const more = e.target.closest('[data-more]');
    if (more) { moreLog(more.dataset.more); render(); return; }
    const dec = e.target.closest('[data-decline]');
    if (dec) { state.declining = Number(dec.dataset.decline); render(); page.querySelector('.pa-decline input')?.focus(); return; }
    if (e.target.closest('[data-decline-cancel]')) { state.declining = null; render(); return; }
    const hs = e.target.closest('[data-host-suspend]');
    if (hs) {
      const on = hs.dataset.on === '1';
      const host = hs.dataset.hostSuspend;
      if (on && !await ask(`Suspend ${host}?`, `No call of ${host} is admitted from then on, whoever makes it, until it is resumed. Its organizations and members stay.`, 'Suspend')) return;
      await change(() => api('PUT', 'portal/host', { host, suspended: on }), `${host} is ${on ? 'suspended' : 'admitted again'}.`);
      return;
    }
    const cs = e.target.closest('[data-channel-state]');
    if (cs) {
      const on = cs.dataset.on === '1';
      const c = channelOf(cs.dataset.channelState);
      if (!on && !await ask(`Suspend #${c.name}?`, `None of its ${plural(c.members, 'member')} is admitted from then on, until it is resumed. Its members, threads and settings stay.`, 'Suspend')) return;
      await change(() => api('PUT', 'portal/channel', { channel: c.channel, enabled: on }), `#${c.name} is ${on ? 'enabled again' : 'suspended'}.`);
      return;
    }
    const mb = e.target.closest('[data-member]');
    if (mb) {
      const on = mb.dataset.on === '1';
      const { name } = mb.dataset;
      if (!on && !await ask(`Revoke ${name}?`, `${name} is admitted to the channel no more, from their next call. Their threads and their name stay; restoring them brings them back.`, 'Revoke')) return;
      await change(() => api('PUT', 'portal/member', { channel: mb.dataset.channel, actor: mb.dataset.member, active: on }), `${name} is ${on ? 'a member again' : 'revoked'}.`);
    }
  });
  page.addEventListener('submit', async (e) => {
    const f = e.target.closest('form[data-form]');
    if (!f) return;
    e.preventDefault();
    const v = Object.fromEntries(new FormData(f));
    const button = f.querySelector('button[type="submit"]');
    if (button) button.disabled = true;
    dirty.delete(formKey(f));
    const { channel } = f.dataset;
    const c = channel ? channelOf(channel) : null;
    switch (f.dataset.form) {
      case 'host': {
        const { host } = f.dataset;
        const h = hostOf(host);
        await change(async () => {
          await api('PUT', 'portal/host', { host, product: v.product || '', audience: v.audience });
          const auto = v.auto === 'on';
          if (h.mode === 'user-token' && auto !== h.autoApprove) await api('PUT', 'portal/integration/host-auto', { host, on: auto });
        }, `${host} is saved.`);
        break;
      }
      case 'team': {
        const { host } = f.dataset;
        await change(() => api('PUT', 'portal/host', { host, team: v.team || '' }), v.team ? `${host} is delegated to ${teamName(v.team)}.` : `${host} is the admin team's alone.`);
        break;
      }
      case 'audience':
        await change(() => api('PUT', 'portal/integration/audience', { channel, audience: v.audience }), `#${c.name} is ${v.audience}.`);
        break;
      case 'shown':
        await change(() => api('PUT', 'portal/integration/audience-name', { channel, name: v.name || '' }), (out) => `Its people are told it is ${out.channel?.shownName || 'shared, in general words'}.`);
        break;
      case 'auto':
        await change(() => api('PUT', 'portal/integration/auto', {
          channel, on: v.on === 'on', tenants: v.tenants || '', domains: v.domains || '',
        }), `Auto-approval of #${c.name} is ${v.on === 'on' ? 'on' : 'off'}.`);
        break;
      case 'approve': {
        const id = Number(f.dataset.id);
        const into = f.dataset.into === '1';
        await change(() => api('POST', 'portal/integration/approve', {
          id,
          person: v.person,
          auto: v.auto === 'on',
          ...(into ? {} : {
            name: v.name, org: v.org, team: v.team, audience: v[`audience-${id}`] === 'individual' ? 'individual' : 'shared',
          }),
        }), (out) => `${v.person} is enrolled in #${out.channel?.name || ''}${out.channel && !out.channel.existing ? `, ${out.channel.audience}` : ''}.`);
        break;
      }
      case 'decline': {
        const id = Number(f.dataset.id);
        state.declining = null;
        await change(() => api('POST', 'portal/integration/decline', { id, reason: v.reason || undefined }), 'Declined.');
        break;
      }
      default:
    }
  });
  addEventListener('popstate', () => { fromUrl(); render(); });
  addEventListener('opspile:signedin', () => load());
}

async function load() {
  try {
    state.data = await api('GET', 'portal');
    state.error = '';
  } catch (e) {
    state.error = `The portal's settings did not load: ${e.message}`;
  }
  render();
}

// ---- start --------------------------------------------------------------------------------

(async () => {
  const res = await fetch('/api/me', { credentials: 'same-origin' }).catch(() => null);
  const me = res && res.ok ? await res.json().catch(() => null) : null;
  if (!me) {
    $('page').innerHTML = '<div class="empty">Not signed in.</div>';
    return;
  }
  state.me = me;
  Header.user(me, Header.role(me));
  Header.init(me);
  if (!me.admin && !me.portalApps?.length) {
    $('page').innerHTML = `<div class="empty">The portal's settings are the admin team's, and an app's the managers' of the team it is delegated to. <a href="${esc(Header.href('inbox'))}">Back to the inbox</a></div>`;
    $('navList').innerHTML = '';
    return;
  }
  fromUrl();
  toUrl({ push: false });
  wire();
  render();
  load();
})();
