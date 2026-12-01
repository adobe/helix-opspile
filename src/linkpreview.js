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

import { fromHtml } from 'hast-util-from-html';
import { toText } from 'hast-util-to-text';
import { json } from './http.js';

const MAX_BYTES = 256 * 1024;
const MAX_CACHE = 128;
const TTL = 60 * 60000;
const cache = new Map();

/** Only public HTTPS domain names, without credentials or nonstandard ports. */
export function previewUrl(value, base) {
  try {
    if (typeof value !== 'string' || value.length > 4096) {
      return null;
    }
    const u = new URL(value, base);
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (u.protocol !== 'https:' || u.username || u.password || u.port
      || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(host)
      || /(^|\.)(localhost|local|internal|lan|home|arpa|test|invalid|example|onion)$/.test(host)) {
      return null;
    }
    u.hash = '';
    return u.href;
  } catch {
    return null;
  }
}

/** Read at most MAX_BYTES, including responses without Content-Length. */
async function htmlOf(res) {
  const reader = res.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (length < MAX_BYTES) {
      // eslint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const part = value.subarray(0, MAX_BYTES - length);
      length += part.length;
      chunks.push(part);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

/** Metadata is text, never page HTML. Resolve relative images against the fetched page. */
export function pageMetadata(html, url) {
  const meta = new Map();
  let title = '';
  const visit = (node) => {
    if (node.tagName === 'title' && !title) {
      title = toText(node);
    }
    if (node.tagName === 'meta') {
      const p = node.properties;
      const name = String(p.property || p.name || '').toLowerCase();
      if (!meta.has(name) && p.content) {
        meta.set(name, String(p.content));
      }
    }
    node.children?.forEach(visit);
  };
  visit(fromHtml(html));
  const text = (value, max) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const image = meta.get('og:image') || meta.get('twitter:image');
  return {
    url,
    title: text(meta.get('og:title') || meta.get('twitter:title') || title, 300),
    description: text(meta.get('og:description') || meta.get('twitter:description')
      || meta.get('description'), 600),
    site: text(meta.get('og:site_name'), 100) || new URL(url).hostname,
    image: image ? previewUrl(image, url) : null,
  };
}

async function fetchMetadata(url, fetcher) {
  const signal = AbortSignal.timeout(5000);
  let target = url;
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    // No browser cookies, Worker secrets or inbound headers ever go to the page.
    // eslint-disable-next-line no-await-in-loop
    const res = await fetcher(target, {
      redirect: 'manual', signal, headers: { accept: 'text/html,application/xhtml+xml' },
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel(); // eslint-disable-line no-await-in-loop
      target = previewUrl(res.headers.get('location') || '', target);
      if (!target || redirects === 3) {
        throw new Error('cannot preview this redirect');
      }
    } else {
      if (!res.ok || !/^(text\/html|application\/xhtml\+xml)(;|$)/i.test(res.headers.get('content-type') || '')) {
        await res.body?.cancel(); // eslint-disable-line no-await-in-loop
        throw new Error('page did not return HTML');
      }
      // eslint-disable-next-line no-await-in-loop
      return pageMetadata(await htmlOf(res), target);
    }
  }
  throw new Error('too many redirects');
}

/** Public page metadata for the Topics page; successes live an hour, never in D1 or R2. */
export async function linkPreview(target, { fetcher = fetch } = {}) {
  const url = previewUrl(target);
  if (!url) {
    return json({ error: 'only public HTTPS pages can be previewed' }, 400);
  }
  let hit = cache.get(url);
  if (!hit || hit.until <= Date.now()) {
    hit = { until: Date.now() + TTL, promise: fetchMetadata(url, fetcher) };
    cache.delete(url);
    if (cache.size >= MAX_CACHE) {
      cache.delete(cache.keys().next().value);
    }
    cache.set(url, hit);
  }
  try {
    return json(await hit.promise);
  } catch {
    if (cache.get(url) === hit) {
      cache.delete(url);
    }
    return json({ error: 'Preview unavailable. Open the link to view the page.' }, 502);
  }
}
