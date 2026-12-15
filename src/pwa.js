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

import { adminHref, inboxHref, isInbox } from './address.js';
import { ICON_EDGE } from './icons.js';

/**
 * The installable app: the web app manifest and a service worker. Both are public (outside
 * the Access application, which covers /inbox and /api): browsers fetch the manifest without
 * credentials. The worker caches nothing; it only answers a page load that fails because the
 * device is offline, with a page that says so.
 */

export const MANIFEST = {
  id: '/inbox',
  name: 'Enterprise Support',
  short_name: 'Support',
  description: 'The ops inbox for Slack, Microsoft Teams, Discord and the customer portal',
  start_url: inboxHref(),
  scope: '/',
  display: 'standalone',
  // Links to the inbox open in the app, where it is installed (Chromium on the desktop), in its
  // window if one is open: that window takes the address (ui/app.js, Launch), and the inbox
  // opens its thread there, at the message a message's link is for.
  handle_links: 'preferred',
  launch_handler: { client_mode: ['focus-existing', 'auto'] },
  // Spectrum 2's base background, dark (rgb 17, 17, 17), behind the app while it starts.
  background_color: '#111111',
  theme_color: ICON_EDGE,
  icons: [
    {
      src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any',
    },
    {
      src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any',
    },
    {
      src: '/icon-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable',
    },
  ],
  shortcuts: [
    { name: 'Inbox', url: inboxHref(), icons: [{ src: '/icon-192.png', sizes: '192x192' }] },
    { name: 'Teams', url: adminHref({ tab: 'teams' }), icons: [{ src: '/icon-192.png', sizes: '192x192' }] },
    { name: 'Customers', url: adminHref({ tab: 'orgs' }), icons: [{ src: '/icon-192.png', sizes: '192x192' }] },
  ],
};

// Offline, without the pages' stylesheets: Spectrum 2's colors, light and dark, as values
// (base background, neutral content, gray-100 and gray-300 for the button), in its typeface
// where the browser has it already.
const OFFLINE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Enterprise Support – Offline</title>
<style>:root{color-scheme:light dark}body{font:14px/1.5 adobe-clean-spectrum-vf,adobe-clean,system-ui,sans-serif;
background:#111111;color:#dbdbdb;display:grid;place-items:center;min-height:100vh;margin:0}
main{text-align:center;padding:24px}h1{font-size:22px;font-weight:800}
button{font:inherit;font-weight:700;margin-top:12px;padding:5px 14px;border-radius:16px;border:2px solid #393939;
background:#2c2c2c;color:inherit}
@media (prefers-color-scheme:light){body{background:#ffffff;color:#292929}
button{border-color:#dadada;background:#e9e9e9}}</style></head><body><main><h1>You are offline</h1>
<p>You need a connection to see the inbox.</p>
<button onclick="location.reload()">Try again</button></main></body></html>`;

/**
 * The service worker's source. Page loads go to the network; only a failed one is answered.
 * The inbox shows its notifications through it (ui/inbox.js); a click on one brings an open
 * inbox forward and has it open the thread (`opspile:open`, with the views that can show it: the
 * inbox keeps the view on screen if it is one of them), or opens the address the notification
 * was shown with (the view that inbox was on, when it could show the thread, else the closest).
 * Its button for the thread on its platform (`platform`, an agent's question's "Open in Slack")
 * opens that thread there instead.
 */
export const SERVICE_WORKER = `// opspile service worker: no cache, only an offline page, and notification clicks.
const OFFLINE = ${JSON.stringify(OFFLINE)};
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, {
    status: 503, headers: { 'content-type': 'text/html; charset=utf-8' },
  })));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const data = e.notification.data || {};
  // The button that opens the thread on its platform, in a window of its own.
  if (e.action === 'platform') {
    const there = String(data.platform || '');
    if (there.startsWith('https://')) e.waitUntil(self.clients.openWindow(there));
    return;
  }
  const url = new URL(data.url || '/inbox', self.location.origin);
  if (url.origin !== self.location.origin) return;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // The inbox's page, whatever view and thread it is at (src/address.js, isInbox).
    const inbox = ${isInbox};
    const inboxes = inbox(url.pathname) ? all.filter((c) => inbox(new URL(c.url).pathname)) : [];
    const win = inboxes.find((c) => c.focused) || inboxes[0];
    if (win) {
      await win.focus();
      win.postMessage({ type: 'opspile:open', url: url.href, views: data.views });
      return;
    }
    await self.clients.openWindow(url.href);
  })());
});
`;

/** GET /manifest.webmanifest and /sw.js, or null. */
export function pwa(request, pathname) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return null;
  }
  if (pathname === '/manifest.webmanifest') {
    return new Response(JSON.stringify(MANIFEST), {
      headers: { 'content-type': 'application/manifest+json', 'cache-control': 'public, max-age=3600' },
    });
  }
  if (pathname === '/sw.js') {
    return new Response(SERVICE_WORKER, {
      headers: {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-cache',
        'service-worker-allowed': '/',
      },
    });
  }
  return null;
}
