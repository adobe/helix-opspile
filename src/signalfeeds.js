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
 * `/api/v2/incidents.json` and an RSS or Atom feed say, as signal items `{ ref, at, ends_at,
 * kind, service, title, body, url }`. Text only: HTML in a feed is taken down to its words (the
 * inbox stores and shows text, never a feed's HTML). Pure, so that they run in Node.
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
