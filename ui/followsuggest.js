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
 * What to follow, as the global `FollowSuggest`: the products, topics and customers GET
 * /api/follows/suggest suggests (src/followsuggest.js, ranked by the follow model), each as a
 * card with its Follow button (ui/follow.js, the same as everywhere), why in a few words, the
 * customers at work in it and the colleagues who follow it; and a search box that finds any of
 * them by name. ui/inbox.js shows it where an empty personal view would be, and ui/follow.js in a
 * dialog from your menu's Following and from the Following filter of the personal view.
 *
 * `mount(box, { load, intro })` draws it into `box`: `load(q)` answers what the endpoint does
 * (`q` empty for the suggestions). `kind` is `tech` (a product), `area` (a topic) or `org` (a
 * customer), as PUT /api/follows takes them. A product's `icon` is its catalog's
 * (`/api/tech-icon/…`, src/techicon.js), a customer's a domain or an image's address.
 *
 * Seen: the suggestions a mount has shown are kept in localStorage (SEEN_KEY), so that the
 * Following filter's mark (`unseen`) says only when there is something new to look at.
 */
globalThis.FollowSuggest = (() => {
  const KINDS = [['tech', 'Products'], ['area', 'Topics'], ['org', 'Customers']];
  const WAIT_MS = 200;
  const SEEN_KEY = 'opspile.followseen';
  const SEEN_MAX = 200;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
  const and = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0] || '');
  const COLORS = 8;
  const hueOf = (name) => {
    let h = 0;
    for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return h % COLORS;
  };
  const initials = (name) => String(name || '?').split(/[\s,]+/).filter(Boolean)
    .map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  // A customer's icon is a domain (its favicon, from the Worker) or an image's https address.
  const iconSrc = (icon) => (/^https:\/\//.test(icon) ? icon : `/api/favicon?domain=${encodeURIComponent(icon)}`);
  /** A face: the picture (or icon) over the initials, which show where it does not load. */
  const face = (name, src, cls = '') => `<span class="av fs-av${cls ? ` ${cls}` : ''}" data-hue="${hueOf(name)}" aria-hidden="true">${esc(initials(name).slice(0, cls.includes('sq') ? 1 : 2))}${src ? `<img src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-fs-img>` : ''}</span>`;

  /** Talked about more than before: at least 3 threads lately, half again as many as before. */
  const rising = (x) => (x.recent || 0) >= 3 && x.before > 0 && x.recent > 1.5 * x.before;

  /** Why it is suggested, in a few words, by the signal the model says most for (`why`). */
  function why(kind, x) {
    const n = (v) => `${v} ${v === 1 ? 'thread' : 'threads'}`;
    switch (x.why) {
      case 'replied': return `You replied in ${n(x.replied)}`;
      case 'channels': return 'Busy in your channels';
      case 'similar': return 'Like what you work on';
      case 'peers': return 'Your colleagues follow it';
      case 'team': return 'Your team follows it';
      default:
        if (x.replied) return `You replied in ${n(x.replied)}`;
        if (x.mine) return 'Busy in your channels';
        return kind === 'org' ? '' : `Trending${rising(x) ? ', rising' : ''}`;
    }
  }
  const WHY_ICON = {
    replied: 'reply', channels: 'chat', similar: 'spark', peers: 'people', team: 'people', trending: 'trend',
  };

  // Muting is the customer's page's and its column's: here one picks what to follow.
  const button = (kind, x) => Follow.button({ kind, id: x.id, name: x.name }, { mute: false });

  /** Up to three customers' logos, the rest as a number; each named in its tooltip. */
  function customers(x) {
    const list = x.customers || [];
    const more = Math.max(0, (x.customerCount || 0) - list.length);
    if (!list.length && !more) return '';
    const names = list.map((c) => c.name);
    const say = `Active lately at ${and([...names, ...(more ? [`${more} more`] : [])])}`;
    return `<span class="fs-at" title="${esc(say)}" aria-label="${esc(say)}"><span class="fs-lbl">At</span><span class="fs-stack">${list.map((c) => face(c.name, c.icon ? iconSrc(c.icon) : '', 'sq')).join('')}</span>${more ? `<span class="fs-more">+${more}</span>` : ''}</span>`;
  }

  /** The colleagues who follow it, as faces, and the teams. */
  function followers(x) {
    const list = x.followers || [];
    const more = Math.max(0, (x.followerCount || 0) - list.length);
    const teams = x.teams || [];
    if (!list.length && !more && !teams.length) return '';
    const people = list.map((p) => p.name);
    const who = [...people, ...(more ? [`${more} ${people.length ? 'more' : (more === 1 ? 'colleague' : 'colleagues')}`] : []), ...teams];
    const say = `Followed by ${and(who)}`;
    const count = more ? `<span class="fs-more">+${more}</span>` : '';
    const team = teams.length ? `<span class="fs-team">${esc(teams.length === 1 ? teams[0] : `${teams.length} teams`)}</span>` : '';
    return `<span class="fs-by" title="${esc(say)}" aria-label="${esc(say)}"><span class="fs-lbl">Followed by</span>${list.length ? `<span class="fs-stack">${list.map((p) => face(p.name, p.avatar, 'round')).join('')}</span>` : ''}${count}${team}</span>`;
  }

  function cardHtml(kind, x) {
    const what = why(kind, x);
    const product = kind === 'tech' && x.product && x.product !== x.name ? `<span class="fs-of">${esc(x.product)}</span>` : '';
    // A product's icon is its catalog's (src/techicon.js), an address of the inbox's own.
    const own = kind === 'tech' && /^\/api\/tech-icon\//.test(x.icon || '') ? x.icon : '';
    let icon = face(x.name, '', `sq big k-${kind}`);
    if (kind === 'org') icon = face(x.name, x.icon ? iconSrc(x.icon) : '', 'sq big');
    else if (own) icon = face(x.name, own, `sq big logo k-${kind}`);
    const reason = what ? `<span class="fs-why" data-why="${esc(WHY_ICON[x.why] || 'trend')}">${esc(what)}</span>` : '';
    const facts = [customers(x), followers(x)].filter(Boolean).join('');
    return `<li class="fs-card">${icon}<span class="fs-name"><span class="fs-nm">${esc(x.name)}</span>${product}</span>${button(kind, x)}${reason || facts ? `<span class="fs-facts">${reason}${facts}</span>` : ''}</li>`;
  }

  /** The lists of `data`, a section a kind; or a line saying there is nothing. */
  function html(data) {
    const parts = KINDS.filter(([kind]) => data[kind]?.length).map(([kind, title]) => `<section class="fs-kind"><h3>${title}</h3>
      <ul>${data[kind].map((x) => cardHtml(kind, x)).join('')}</ul></section>`);
    if (parts.length) return parts.join('');
    return data.q ? `<p class="fs-note">No product, topic or customer is called “${esc(data.q)}”.</p>`
      : '<p class="fs-note">Nothing to suggest yet: search for a product, topic or customer.</p>';
  }

  // ---- what was seen --------------------------------------------------------------------------

  const keyOf = (kind, x) => `${kind}:${x.id}`;
  const readSeen = () => {
    try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || '[]')); } catch { return new Set(); }
  };
  /** The suggestions of `data` worth a mark: on a signal of yours (not only trending), not seen. */
  function unseen(data) {
    if (!data || data.q) return [];
    const seen = readSeen();
    return KINDS.flatMap(([kind]) => (data[kind] || []).filter((x) => x.why && x.why !== 'trending' && !seen.has(keyOf(kind, x))).map((x) => keyOf(kind, x)));
  }
  /** Keeps the suggestions of `data` as seen, and says so (`opspile-followseen`, on window). */
  function markSeen(data) {
    if (!data || data.q) return;
    const seen = [...readSeen()];
    const add = KINDS.flatMap(([kind]) => (data[kind] || []).map((x) => keyOf(kind, x))).filter((k) => !seen.includes(k));
    if (!add.length) return;
    try { localStorage.setItem(SEEN_KEY, JSON.stringify([...seen, ...add].slice(-SEEN_MAX))); } catch { /* storage is off */ }
    dispatchEvent(new Event('opspile-followseen'));
  }

  function mount(box, { load, intro = '' }) {
    box.classList.add('fs');
    box.innerHTML = `${intro}<label class="fld fs-find"><span>Find a product, topic or customer</span>
      <span class="s2-search"><input type="search" autocomplete="off" spellcheck="false" enterkeyhint="search"></span></label>
      <div class="fs-list" aria-live="polite"><p class="fs-note">Finding suggestions…</p></div>`;
    const input = box.querySelector('input');
    const list = box.querySelector('.fs-list');
    // A picture that does not load leaves the initials under it.
    list.addEventListener('error', (e) => { if (e.target.matches?.('img[data-fs-img]')) e.target.remove(); }, true);
    let seq = 0;
    let timer = 0;
    async function draw(q) {
      seq += 1;
      const mine = seq;
      const data = await load(q).catch(() => null);
      if (mine !== seq) return;
      list.innerHTML = data ? html(data) : '<p class="fs-note">Could not get suggestions. Try again in a moment.</p>';
      if (data && !q) markSeen(data);
    }
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => draw(input.value.trim()), WAIT_MS);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && input.value) { e.preventDefault(); e.stopPropagation(); input.value = ''; draw(''); }
    });
    draw('');
    return { focus: () => input.focus(), refresh: () => draw(input.value.trim()) };
  }

  return {
    mount, html, why, rising, unseen, markSeen,
  };
})();
