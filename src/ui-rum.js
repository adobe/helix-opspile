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
 * Real user monitoring of every page, the inbox's and the portal's (README, "Real user
 * monitoring"): Adobe's RUM, `@adobe/helix-rum-js`, which picks one page view in `RATE` and
 * loads the RUM enhancer for it from rum.hlx.page, pinned to the version and hash of the
 * `@adobe/helix-rum-enhancer` devDependency (`RUM_ENHANCER`, written in by
 * scripts/ui-markdown.mjs). The enhancer then reports the page's load, web vitals, errors,
 * clicks, the media it shows and the `/api` calls it makes.
 *
 * What it reports passes `clean` first, in the browser: what the pages show is customers'
 * (their names, their links, their messages), and none of it goes to RUM. A URL of the page's
 * own origin keeps its path only, with what names a team, a customer, a thread or a file in it
 * a placeholder (`/inbox/team/:team/slack/:customer/:thread`, src/address.js `route`; the
 * filters and the search are in the query), a link elsewhere is its platform's origin
 * (`PLATFORMS`) or `external`, and a click on an element that has nothing to name it by is
 * `text`, not the text it shows. The page's own address, which helix-rum-js and the enhancer
 * write into every ping themselves (`referer`), is cleaned the same way as the ping is sent
 * (`guardBeacon`).
 *
 * The page does not load this file: scripts/ui-markdown.mjs bundles it, with helix-rum-js, as
 * the global `RUM`, which src/page.js puts into the pages as `rum.js`.
 */

import { sampleRUM } from '@adobe/helix-rum-js';
import { route } from './address.js';

/** One page view in ten is reported (`?rum=on` reports every one, for a test). */
export const RATE = 'high';

/**
 * Hosts a link may name in what is reported, by their domain: the platforms the threads come
 * from, and Adobe's own. A link to any other is `external`.
 */
export const PLATFORMS = [
  'adobe.com', 'slack.com', 'microsoft.com', 'cloud.microsoft', 'office.com', 'sharepoint.com',
  'discord.com', 'github.com',
];

/** A URL in a text: a stack frame's, an error's. */
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`()<>]+/gi;

/** A stack frame's line and column at the end of its URL, after a path (not a port). */
const LINE = /^([a-z][a-z0-9+.-]*:\/\/[^/]+\/.*?)((?::\d+){1,2})$/is;

/** A value that is a URL, of any scheme the pages link to. */
const WHOLE_URL = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|sms|data|blob|javascript):)/i;

/**
 * A URL as it may be reported, or null for what is no URL: the path of one of the page's own
 * origin, the origin of a platform's, `external` for any other site, the scheme of anything
 * else (`mailto:`).
 *
 * @param {string} value
 * @param {string} origin the page's
 */
export function cleanUrl(value, origin) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol)) {
    return url.protocol;
  }
  if (url.origin === origin) {
    return `${url.origin}${route(url.pathname)}`;
  }
  const host = url.hostname.toLowerCase();
  const platform = PLATFORMS.find((d) => host === d || host.endsWith(`.${d}`));
  return platform ? `https://${platform}` : 'external';
}

/** A URL found in a value, as `cleanUrl` has it, with a stack frame's line and column kept. */
function cleanFound(found, origin) {
  const [, bare = found, line = ''] = LINE.exec(found) || [];
  const url = cleanUrl(bare, origin);
  return url === null ? found : `${url}${line}`;
}

/**
 * A checkpoint's source or target as it may be reported (see the top of this file).
 *
 * @param {unknown} value
 * @param {string} origin the page's
 */
export function cleanValue(value, origin) {
  if (typeof value !== 'string') {
    return value;
  }
  if (WHOLE_URL.test(value) && !/\s/.test(value)) {
    return cleanFound(value, origin);
  }
  // The enhancer names an element it has no selector for by its first ten characters, quoted.
  if (/^".*"$/s.test(value)) {
    return 'text';
  }
  return value.replace(URL_IN_TEXT, (found) => cleanFound(found, origin));
}

/** A checkpoint's data as it may be reported: its source and target cleaned. */
export function clean(data, origin) {
  if (!data || typeof data !== 'object') {
    return data;
  }
  const out = { ...data };
  for (const key of ['source', 'target']) {
    if (key in out) {
      out[key] = cleanValue(out[key], origin);
    }
  }
  return out;
}

/**
 * Makes everything reported through `rum` (`window.hlx.rum`) pass `clean`: its collector, which
 * helix-rum-js queues into until the enhancer sets its own, which then sends. Whatever sets
 * the collector sets what this calls.
 *
 * @param {{ collector: Function }} rum
 * @param {string} origin the page's
 */
export function guard(rum, origin) {
  let inner = rum.collector;
  const collector = (checkpoint, data, t) => inner(checkpoint, clean(data, origin), t);
  Object.defineProperty(rum, 'collector', {
    configurable: true,
    enumerable: true,
    get: () => collector,
    set: (fn) => {
      inner = fn;
    },
  });
}

/** A ping's body (JSON) with its `referer`, the page's address, as `cleanUrl` has it. */
export function cleanPing(body, origin) {
  try {
    const data = JSON.parse(body);
    if (!data || typeof data.referer !== 'string') {
      return body;
    }
    return JSON.stringify({ ...data, referer: cleanUrl(data.referer, origin) ?? 'text' });
  } catch {
    return body;
  }
}

/**
 * Makes every ping sent to RUM's collector (`navigator.sendBeacon` to a `.rum/` address, as
 * helix-rum-js and the enhancer send them) carry the page's address as `cleanUrl` has it: they
 * write it from `location` themselves, past `clean`. Nothing else of the page sends beacons.
 *
 * @param {Window} win
 * @param {string} origin the page's
 */
export function guardBeacon(win, origin) {
  const nav = win.navigator;
  const send = nav && typeof nav.sendBeacon === 'function' ? nav.sendBeacon.bind(nav) : null;
  if (!send) {
    return;
  }
  nav.sendBeacon = (url, body) => {
    let rum = false;
    try {
      rum = new URL(String(url), origin).pathname.includes('/.rum/');
    } catch {
      rum = false;
    }
    return send(url, rum && typeof body === 'string' ? cleanPing(body, origin) : body);
  };
}

/**
 * Starts RUM on the page in `win`, unless it is served from this computer (`npm run ui:dev`)
 * and not asked for with `?rum=`. Never throws: the page works without it.
 *
 * @param {Window} win
 * @param {{ version?: string, integrity?: string }} enhancer
 */
export function start(win, enhancer = {}) {
  try {
    const { hostname, origin, search } = win.location;
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(hostname);
    if (local && !new URLSearchParams(search).has('rum')) {
      return false;
    }
    // eslint-disable-next-line no-param-reassign
    win.SAMPLE_PAGEVIEWS_AT_RATE = win.SAMPLE_PAGEVIEWS_AT_RATE || RATE;
    sampleRUM.enhancerContext = {
      enhancerVersion: enhancer.version,
      enhancerHash: enhancer.integrity,
    };
    // Before the first ping, which sampleRUM sends at once.
    guardBeacon(win, origin);
    sampleRUM();
    const { rum } = win.hlx || {};
    if (!rum || !rum.isSelected) {
      return false;
    }
    guard(rum, origin);
    return true;
  } catch {
    return false;
  }
}

/* global RUM_ENHANCER */
if (globalThis.window && globalThis.document) {
  start(globalThis.window, typeof RUM_ENHANCER === 'object' ? RUM_ENHANCER : {});
}

export { sampleRUM };
