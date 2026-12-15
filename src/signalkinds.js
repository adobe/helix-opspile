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
  ADOBE_STATUS_EVENTS, adobeStatusItems, adobeStatusPage, feedItems, statuspageItems,
} from './signalfeeds.js';

/** What a site with no Statuspage API answers there (not a throttle or a timeout: 429, 408). */
const NO_API = new Set([403, 404, 405, 410]);
const TIMEOUT_MS = 10000;
const MAX_BODY = 2 * 1024 * 1024;
/** status.adobe.com's one document of every product's events is larger (8 MB or so). */
const MAX_ADOBE_BODY = 24 * 1024 * 1024;

/**
 * Whether `url` may be polled: https, a name (no address, no localhost or internal name). The
 * Worker reaches no private network, and this keeps the feeds to the public web anyway.
 */
export function feedUrl(url) {
  let u;
  try {
    u = new URL(String(url || '').trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (u.protocol !== 'https:' || u.username || u.password || !host.includes('.')
    || /^[\d.]+$/.test(host) || host.includes(':') || /(^|\.)(localhost|local|internal|lan|home|corp)$/.test(host)) {
    return null;
  }
  u.hash = '';
  return u.href;
}

/** Keep the same deadline through redirects and the final body; bound bytes, not code units. */
async function timed(url, init, max) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    let next = feedUrl(url);
    for (let redirects = 0; next && redirects <= 4; redirects += 1) {
      // Workers follow redirects to arbitrary hosts unless each hop is checked here.
      // eslint-disable-next-line no-await-in-loop
      const res = await fetch(next, { ...init, signal: ctl.signal, redirect: 'manual' });
      const location = res.headers.get('location');
      if (location && [301, 302, 303, 307, 308].includes(res.status)) {
        res.body?.cancel().catch(() => {});
        next = feedUrl(new URL(location, next).href);
      } else {
        if (!res.ok || !res.body) {
          return { res, text: '' };
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let bytes = 0;
        let text = '';
        for (;;) {
          // eslint-disable-next-line no-await-in-loop
          const { done, value } = await reader.read();
          if (done) {
            return { res, text: text + decoder.decode() };
          }
          bytes += value.byteLength;
          if (bytes > max) {
            reader.cancel().catch(() => {});
            throw new Error('the feed is too large');
          }
          text += decoder.decode(value, { stream: true });
        }
      }
    }
    throw new Error('Invalid or excessive feed redirects');
  } finally {
    clearTimeout(timer);
  }
}

/** A fetch of `url` as a connector's: its validators sent, `{ unchanged }` on a 304. */
async function fetchFeed(src, url, accept, { max = MAX_BODY, reason } = {}) {
  const headers = {
    accept,
    'user-agent': 'opspile-signals (+https://github.com/adobe/helix-opspile)',
  };
  if (src.etag) {
    headers['if-none-match'] = src.etag;
  }
  if (src.modified) {
    headers['if-modified-since'] = src.modified;
  }
  const { res, text } = await timed(url, { headers }, max);
  if (res.status === 304) {
    return { unchanged: true };
  }
  if (!res.ok) {
    throw new Error(reason?.(res.status) || `HTTP ${res.status}`);
  }
  return { text, etag: res.headers.get('etag'), modified: res.headers.get('last-modified') };
}

/**
 * status.adobe.com's events: one document, every product's, which each of its sources asks for
 * with its own validators. The first full answer of a cron run (`memo`, by `pollSignals`, which
 * polls one source at a time) is every later one's of that run, so it is read once a run at most.
 */
async function adobeEvents(src, memo) {
  if (memo && memo.has(ADOBE_STATUS_EVENTS)) {
    return memo.get(ADOBE_STATUS_EVENTS);
  }
  const r = await fetchFeed(src, ADOBE_STATUS_EVENTS, 'application/json', { max: MAX_ADOBE_BODY });
  if (r.unchanged) {
    return r;
  }
  let data;
  try {
    data = JSON.parse(r.text);
  } catch {
    throw new Error('status.adobe.com answered no JSON');
  }
  if (!data || !data.incidentEvent) {
    throw new Error('status.adobe.com answered no events');
  }
  const got = { data, etag: r.etag, modified: r.modified };
  if (memo) {
    memo.set(ADOBE_STATUS_EVENTS, got);
  }
  return got;
}

async function pollStatuspage(src, memo) {
  const adobe = adobeStatusPage(src.url);
  if (adobe) {
    const got = await adobeEvents(src, memo);
    return got.unchanged ? got : {
      items: adobeStatusItems(got.data, adobe),
      etag: got.etag,
      modified: got.modified,
    };
  }
  const base = src.url.replace(/\/+$/, '');
  const got = await fetchFeed(src, `${base}/api/v2/incidents.json`, 'application/json', {
    reason: (status) => NO_API.has(status)
      && `not a Statuspage (HTTP ${status} at /api/v2/incidents.json): add its RSS or Atom feed instead`,
  });
  if (got.unchanged) {
    return got;
  }
  let data;
  try {
    data = JSON.parse(got.text);
  } catch {
    throw new Error('not a Statuspage: no JSON at /api/v2/incidents.json');
  }
  if (!Array.isArray(data?.incidents)) {
    throw new Error('not a Statuspage: no incidents at /api/v2/incidents.json');
  }
  return { ...got, items: statuspageItems(data) };
}

/** Skip a single leading XML doctype as opaque text. Its internal subset and quoted literals
 * can contain `>` or even complete items. Never load a DTD or interpret entity declarations. */
function feedRoot(xml) {
  const root = xml.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->/g, '').trim();
  if (!/^<!DOCTYPE\s/.test(root)) {
    return root;
  }
  let quote = '';
  let subset = false;
  for (let i = 9; i < root.length; i += 1) {
    const c = root[i];
    if (quote) {
      if (c === quote) {
        quote = '';
      }
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '[') {
      subset = true;
    } else if (c === ']') {
      subset = false;
    } else if (c === '>' && !subset) {
      return root.slice(i + 1).trimStart();
    }
  }
  return '';
}

async function pollRss(src) {
  const got = await fetchFeed(src, src.url, 'application/rss+xml, application/atom+xml, application/xml, text/xml');
  if (got.unchanged) {
    return got;
  }
  const root = feedRoot(got.text);
  if (!/^<(rss|feed|rdf:RDF)\b[^>]*>[\s\S]*<\/\1\s*>$/i.test(root)) {
    throw new Error('not an RSS or Atom feed');
  }
  return { ...got, items: feedItems(root) };
}

/**
 * The extension point for public feeds. A kind can reject an otherwise public URL (return a
 * reason); its poll returns { unchanged: true } or { items, etag, modified }, throwing on failure.
 * Channels are NOT feeds: they need a scope and access to messages, never a KB declaration.
 */
export const FEED_KINDS = Object.freeze({
  statuspage: {
    label: 'Statuspage',
    hint: 'An Atlassian Statuspage\'s address (https://www.githubstatus.com), or a page of status.adobe.com: a product\'s (https://status.adobe.com/products/<id>), a cloud\'s, or the whole one. A status page that is no Statuspage often has an RSS feed instead.',
    validate: (url) => adobeStatusPage(url)?.error,
    poll: pollStatuspage,
  },
  rss: {
    label: 'RSS or Atom feed',
    hint: 'The feed\'s own address, e.g. https://www.fastlystatus.com/rss or …/history.atom.',
    poll: pollRss,
  },
});

/** Only display data for the source picker. Channel access is separate from public feeds. */
export const SOURCE_KINDS = {
  channel: { label: 'Alert channel', hint: 'One of its own channels: its bots\' messages, or every one.' },
  ...Object.fromEntries(Object.entries(FEED_KINDS)
    .map(([key, { label, hint }]) => [key, { label, hint }])),
};

/** The same identity and checks for a KB reference, a manual source and a poll. No network. */
export function feedDefinition({ kind, url }, kinds = FEED_KINDS) {
  if (typeof kind !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(kind)
    || kind === 'channel' || !Object.hasOwn(kinds, kind)) {
    return { error: `Unknown feed kind. Use ${Object.keys(kinds).join(', ')}.` };
  }
  const href = typeof url === 'string' && feedUrl(url);
  if (!href) {
    return { error: 'Give the feed\'s https address (a public host name).' };
  }
  const why = kinds[kind].validate?.(href);
  return why ? { error: `${why[0].toUpperCase()}${why.slice(1)}.` } : { kind, url: href };
}

export async function pollFeed(src, memo = null, kinds = FEED_KINDS) {
  const feed = feedDefinition(src, kinds);
  if (feed.error) {
    throw new Error(feed.error);
  }
  const got = await kinds[feed.kind].poll({ ...src, url: feed.url }, memo);
  if (got.unchanged) {
    return got;
  }
  return {
    items: got.items.map((x) => ({ ...x, grp: x.grp || x.ref })),
    etag: got.etag,
    modified: got.modified,
  };
}
