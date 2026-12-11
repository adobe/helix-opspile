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
 * The connectors' parsers (src/signals.js): what an Atlassian Statuspage's
 * `/api/v2/incidents.json`, status.adobe.com and an RSS or Atom feed say, as signal items
 * `{ ref, grp?, at, ends_at, kind, service, title, body, url }`. Text only: HTML in a feed is
 * taken down to its words (the inbox stores and shows text, never a feed's HTML). Pure, so that
 * they run in Node.
 */

export const BODY = 2000;
const TITLE = 300;
const MAX_ITEMS = 200;

const iso = (at) => {
  const ms = Date.parse(String(at ?? '').trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

/** `&amp;`, `&#39;`, `&#x27;` and the like, decoded. */
export function decode(s) {
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** An HTML fragment's words: no tags, scripts or styles, entities decoded, one line. */
export function textOf(html) {
  // A feed's escaped HTML (Atom's `type="html"`) is decoded first, its tags taken out after.
  return decode(decode(String(html ?? ''))
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(?:p|div|li|h\d)>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// ---- Statuspage ------------------------------------------------------------------------------

/** A Statuspage's incidents (`/api/v2/incidents.json`) as items, the latest update as body. */
export function statuspageItems(data) {
  const list = data && Array.isArray(data.incidents) ? data.incidents : [];
  return list.slice(0, MAX_ITEMS).map((x) => {
    const updates = Array.isArray(x.incident_updates) ? x.incident_updates : [];
    const latest = updates[0] || {};
    const at = iso(x.started_at || x.created_at);
    return at && x.id ? {
      ref: clip(x.id, 200),
      at,
      ends_at: iso(x.resolved_at),
      kind: 'incident',
      service: clip((Array.isArray(x.components) ? x.components : []).map((c) => c && c.name)
        .filter(Boolean).join(', '), 200),
      title: clip(x.name, TITLE),
      body: clip(`${[x.impact && `impact ${x.impact}`, x.status].filter(Boolean).join(', ')}${latest.body ? `: ${latest.body}` : ''}`, BODY),
      url: clip(x.shortlink || '', 500),
    } : null;
  }).filter(Boolean);
}

// ---- Adobe Status ----------------------------------------------------------------------------

/** Where status.adobe.com's pages read their events (one document, every product's). */
export const ADOBE_STATUS_EVENTS = 'https://data.status.adobe.com/adobestatus/StatusEvents';
const ADOBE_STATUS = 'https://status.adobe.com';
/** status.adobe.com's clouds, by the slug of its `/cloud/<slug>` pages (its own config's). */
const ADOBE_CLOUDS = {
  creative_cloud: '503459',
  document_cloud: '503457',
  cx_enterprise: '503461',
  experience_cloud: '503461',
  cloud_services: '503458',
  experience_platform: '503460',
};
/** An incident's severities, least first: its title takes the worst it had. */
const SEVERITY = ['None', 'Potential', 'Trivial', 'Minor', 'Major', 'Critical'];
const NOT_A_PAGE = 'not a page of status.adobe.com: give a product\'s (/products/<id>), a cloud\'s'
  + ' (/cloud/<name>) or the whole page';
const ENDED = new Set(['Closed', 'Dismissed', 'Resolved', 'Completed', 'Cancelled', 'Canceled']);

/**
 * Whether `url` is a page of status.adobe.com, and which of its events it shows: `{ product }`
 * (`/products/<id>`), `{ cloud }` (`/cloud/<slug>`), `{}` (the whole page), `{ error }` (a cloud
 * it does not have); null for another site. A locale (`/en/products/…`) is no matter.
 */
export function adobeStatusPage(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/^(?:www\.)?status\.adobe\.com$/i.test(u.hostname)) {
    return null;
  }
  const parts = u.pathname.split('/').filter(Boolean);
  const at = parts[0] === 'products' || parts[0] === 'cloud' ? 0 : 1;
  const [what, id] = [parts[at], parts[at + 1]];
  if (what === 'products' && /^\d+$/.test(id || '')) {
    return { product: id };
  }
  if (what === 'cloud' && id) {
    return ADOBE_CLOUDS[id.toLowerCase()] ? { cloud: ADOBE_CLOUDS[id.toLowerCase()] }
      : { error: `status.adobe.com has no cloud ${clip(id, 40)}` };
  }
  return parts.length > (at ? 1 : 0) ? { error: NOT_A_PAGE } : {};
}

const unix = (t) => (Number(t) > 0 ? new Date(Number(t) * 1000).toISOString() : null);
/** The names of `ids` in `o` (an event's `offerings`, `environments`), each once. */
const named = (o, ids) => [...new Set([...ids].map((id) => o && o[id] && o[id].name)
  .filter(Boolean))];
const worst = (list) => list.reduce((a, b) => (SEVERITY.indexOf(b) > SEVERITY.indexOf(a) ? b : a), '');
const lower = (x) => String(x || '').toLowerCase();

/** Whether product `pid` of event `ev` is one page `page` shows. */
function shows(page, ev, pid) {
  if (page.product && String(pid) !== page.product) {
    return false;
  }
  return !page.cloud || Object.values(ev.clouds || {}).some((c) => String(c.id) === page.cloud
    && (c.cloudProducts || []).map(String).includes(String(pid)));
}

/** Event `ev`'s product `p` (of `kind` incident or maintenance) as an item, or null. */
function adobeItem(kind, ev, p, say) {
  const time = (h) => Number(h.messageTime || h.statusTime || 0);
  const history = Object.values(p.history || {}).sort((a, b) => time(b) - time(a));
  const latest = history[0] || {};
  const incident = kind === 'incident';
  const at = incident ? unix(p.startedOn) || unix(latest.statusTime)
    : unix(ev.startedOn) || unix(ev.scheduledDate);
  if (!at) {
    return null;
  }
  const written = history.filter((h) => h.messageType && h.messageType !== 'Canned');
  const said = [...written, ...history].map((h) => textOf(say(h.messageToken))).find(Boolean);
  const of = (f) => new Set(history.flatMap((h) => f(h) || []).map(String));
  const offerings = named(ev.offerings, of((h) => h.serviceImpact
    && h.serviceImpact.productOfferings));
  const where = [...of((h) => h.locationImpact && h.locationImpact.serviceRegions),
    ...named(ev.environments, of((h) => h.locationImpact && h.locationImpact.serviceEnvironments))];
  const status = latest.status || ev.status || '';
  const ended = incident ? unix(p.endedOn) : unix(ev.completedOn);
  const impact = latest.operationsImpact !== 'None' ? lower(latest.operationsImpact) : '';
  const what = incident
    ? `${[lower(worst(history.map((h) => h.severity))), impact].filter(Boolean).join(' ') || 'an'} issue`
    : `${lower(ev.type) || 'planned'} maintenance`;
  const state = [status, incident && latest.customerImpact && `customer impact ${lower(latest.customerImpact)}`];
  return {
    ref: clip(`${ev.id}:${p.id}`, 200),
    grp: clip(ev.id, 200),
    at,
    ends_at: ended || (ENDED.has(status) ? unix(latest.statusTime || latest.messageTime) : null),
    kind,
    service: clip([p.name, ...offerings].join(', '), 200),
    title: clip(`${p.name}: ${what}${offerings.length ? ` (${offerings.join(', ')})` : ''}`, TITLE),
    body: clip(`${state.filter(Boolean).join(', ')}${said ? `: ${said}` : ''}${where.length
      ? ` Where: ${where.join('; ')}.` : ''}`, BODY),
    url: `${ADOBE_STATUS}/products/${encodeURIComponent(p.id)}/${encodeURIComponent(ev.id)}`,
  };
}

/**
 * status.adobe.com's events (`ADOBE_STATUS_EVENTS`: incidents and maintenance, every product's)
 * as items, those of `page` (`adobeStatusPage`) only: one per event and product (`ref`
 * `<event>:<product>`, `grp` the event), newest first. Its body is its status and what Adobe last
 * wrote of it (the newest written message, else the newest canned one), in English, with the
 * regions and environments (clusters) its updates name for that product; its title the worst
 * severity it had.
 */
export function adobeStatusItems(data, page = {}) {
  const groups = [
    ['incident', data && data.incidentEvent, 'incidents'],
    ['maintenance', data && data.maintenanceEvent, 'maintenance'],
  ];
  const out = groups.flatMap(([kind, group, key]) => {
    const en = (group && group.messages && group.messages.en) || {};
    const say = (token) => (token && en[token] && en[token].textMessage) || '';
    return Object.values((group && group[key]) || {}).filter((ev) => ev && ev.id)
      .flatMap((ev) => Object.values(ev.products || {})
        .filter((p) => p && shows(page, ev, p.id))
        .map((p) => adobeItem(kind, ev, p, say)));
  }).filter(Boolean);
  const order = (a, b) => (a.at === b.at ? a.ref.localeCompare(b.ref) : b.at.localeCompare(a.at));
  return out.sort(order).slice(0, MAX_ITEMS);
}

// ---- RSS and Atom ----------------------------------------------------------------------------

/** The inner text of the first `<tag>` of `xml` (CDATA unwrapped), or ''. */
function inner(xml, tag) {
  const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}\\s*>`, 'i').exec(xml);
  if (!m) {
    return '';
  }
  return m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
}

/** An attribute of the first `<tag …>` matching `filter` (`rel="alternate"`), or ''. */
function attr(xml, tag, name) {
  const tags = xml.match(new RegExp(`<${tag}\\b[^>]*>`, 'gi')) || [];
  const pick = tags.find((t) => !/\brel\s*=\s*["'](?!alternate)/i.test(t)) || tags[0];
  const m = pick && new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(pick);
  return m ? decode(m[2] ?? m[3]) : '';
}

/**
 * An RSS 2.0 or Atom feed's entries as items: `ref` its guid or id (else its link, else its
 * title and time), `at` when it was published (else updated).
 */
export function feedItems(xml) {
  const text = String(xml || '').replace(/<!--[\s\S]*?-->/g, '');
  const atom = /<feed\b/i.test(text) && !/<rss\b/i.test(text);
  const blocks = text.match(atom ? /<entry\b[\s\S]*?<\/entry\s*>/gi : /<item\b[\s\S]*?<\/item\s*>/gi) || [];
  return blocks.slice(0, MAX_ITEMS).map((b) => {
    const title = textOf(inner(b, 'title'));
    const url = atom ? attr(b, 'link', 'href') : decode(textOf(inner(b, 'link')));
    const at = iso(atom ? inner(b, 'published') || inner(b, 'updated')
      : inner(b, 'pubDate') || inner(b, 'dc:date'));
    const id = textOf(inner(b, atom ? 'id' : 'guid'));
    const body = textOf(atom ? inner(b, 'content') || inner(b, 'summary')
      : inner(b, 'description') || inner(b, 'content:encoded'));
    const ref = id || url || (title && at ? `${title}@${at}` : '');
    return ref && at ? {
      ref: clip(ref, 200),
      at,
      ends_at: null,
      kind: 'post',
      service: textOf(inner(b, 'category')).slice(0, 200),
      title: clip(title, TITLE),
      body: clip(body, BODY),
      url: clip(/^https?:\/\//i.test(url) ? url : '', 500),
    } : null;
  }).filter(Boolean);
}
