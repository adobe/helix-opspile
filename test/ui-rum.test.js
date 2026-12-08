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

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { rumEnhancer } from '../scripts/ui-markdown.mjs';
import { inboxPage, page } from '../src/page.js';
import { PORTAL_FILES, portalPage } from '../src/portal/page.js';
import BUNDLE from '../src/ui-rum.bundle.js';
import {
  clean, cleanPing, cleanUrl, cleanValue, guard, guardBeacon, start,
} from '../src/ui-rum.js';
import { PAGES, SCRIPTS } from './ui.js';

// Made-up hosts and names only.
const ORIGIN = 'https://inbox.example';

describe('real user monitoring', () => {
  it('keeps the path of the page\'s own URLs, never their query or hash', () => {
    assert.equal(cleanUrl(`${ORIGIN}/inbox?thread=slack:C1:1.2&org=acme#m3`, ORIGIN), `${ORIGIN}/inbox`);
    assert.equal(cleanUrl(`${ORIGIN}/api/customers/profile?org=acme`, ORIGIN), `${ORIGIN}/api/customers/profile`);
  });

  it('names no team, customer, thread or file a path names (src/address.js)', () => {
    assert.equal(cleanUrl(`${ORIGIN}/inbox/team/edge/slack/acme/E1:C1:1.2?f.customer=acme#m=3`, ORIGIN), `${ORIGIN}/inbox/team/:team/slack/:customer/:thread`);
    assert.equal(cleanUrl(`${ORIGIN}/inbox/customers/acme/kb/contacts/ada.md`, ORIGIN), `${ORIGIN}/inbox/customers/:customer/kb/:file`);
    assert.equal(cleanUrl(`${ORIGIN}/channel/ch1/r1#m2`, ORIGIN), `${ORIGIN}/channel/:channel/:thread`);
    assert.equal(cleanValue(`render@${ORIGIN}/inbox/me/slack/acme/E1:C1:1.2:1204:17`, ORIGIN), `render@${ORIGIN}/inbox/me/slack/:customer/:thread:1204:17`);
  });

  it('sends the page\'s own address in every ping as it cleans it, which RUM writes itself', () => {
    const ping = JSON.stringify({ weight: 10, referer: `${ORIGIN}/inbox/team/edge/slack/acme/E1:C1:1.2`, checkpoint: 'top' });
    assert.deepEqual(JSON.parse(cleanPing(ping, ORIGIN)), { weight: 10, referer: `${ORIGIN}/inbox/team/:team/slack/:customer/:thread`, checkpoint: 'top' });
    assert.equal(cleanPing('not json', ORIGIN), 'not json');
    assert.equal(cleanPing('{"checkpoint":"x"}', ORIGIN), '{"checkpoint":"x"}');
    // Through navigator.sendBeacon: RUM's pings only, as they are sent.
    const sent = [];
    const win = {
      navigator: {
        sendBeacon: (url, body) => {
          sent.push([url, body]);
          return true;
        },
      },
    };
    guardBeacon(win, ORIGIN);
    assert.equal(win.navigator.sendBeacon('https://rum.hlx.page/.rum/10', ping), true);
    const blob = { size: 3 };
    win.navigator.sendBeacon(`${ORIGIN}/.rum/10`, blob);
    win.navigator.sendBeacon(`${ORIGIN}/api/x`, ping);
    assert.equal(JSON.parse(sent[0][1]).referer, `${ORIGIN}/inbox/team/:team/slack/:customer/:thread`);
    assert.equal(sent[1][1], blob);
    assert.equal(sent[2][1], ping);
    // No beacons: nothing to guard.
    assert.doesNotThrow(() => guardBeacon({}, ORIGIN));
  });

  it('names a link elsewhere by its platform, or not at all', () => {
    assert.equal(cleanUrl('https://acme.slack.com/archives/C1/p123', ORIGIN), 'https://slack.com');
    assert.equal(cleanUrl('https://teams.microsoft.com/l/message/19:x/1?tenantId=t', ORIGIN), 'https://microsoft.com');
    assert.equal(cleanUrl('https://acme.sharepoint.com/sites/x/doc.docx', ORIGIN), 'https://sharepoint.com');
    assert.equal(cleanUrl('https://github.com/acme/site/issues/12', ORIGIN), 'https://github.com');
    assert.equal(cleanUrl('https://experienceleague.adobe.com/docs/x', ORIGIN), 'https://adobe.com');
    assert.equal(cleanUrl('https://www.acme.example/products/secret', ORIGIN), 'external');
    assert.equal(cleanUrl('https://notslack.com/x', ORIGIN), 'external');
    assert.equal(cleanUrl('https://inbox.example.evil/inbox', ORIGIN), 'external');
    assert.equal(cleanUrl('http://localhost:8787/inbox?x=1', 'http://localhost:8787'), 'http://localhost:8787/inbox');
  });

  it('keeps only the scheme of what is no web address', () => {
    assert.equal(cleanUrl('mailto:ada@acme.example', ORIGIN), 'mailto:');
    assert.equal(cleanUrl(`blob:${ORIGIN}/4a1c`, ORIGIN), 'blob:');
    assert.equal(cleanUrl('data:image/png;base64,AAAA', ORIGIN), 'data:');
    assert.equal(cleanUrl('#thread a', ORIGIN), null);
  });

  it('cleans sources and targets: URLs, stack frames, an element\'s text', () => {
    assert.equal(cleanValue('https://acme.example/x?y', ORIGIN), 'external');
    assert.equal(cleanValue('tel:+15550100', ORIGIN), 'tel:');
    assert.equal(cleanValue('main #thread button.send', ORIGIN), 'main #thread button.send');
    assert.equal(cleanValue('"Acme Corp "', ORIGIN), 'text');
    assert.equal(cleanValue('""', ORIGIN), 'text');
    assert.equal(
      cleanValue(`render@${ORIGIN}/inbox?org=acme&thread=x:1204:17`, ORIGIN),
      `render@${ORIGIN}/inbox:1204:17`,
    );
    assert.equal(cleanValue(`${ORIGIN}/inbox?org=acme:88:3`, ORIGIN), `${ORIGIN}/inbox:88:3`);
    assert.equal(
      cleanValue('TypeError: failed to fetch https://acme.example/a/b?c=d', ORIGIN),
      'TypeError: failed to fetch external',
    );
    assert.equal(cleanValue(1234, ORIGIN), 1234);
    assert.equal(cleanValue(undefined, ORIGIN), undefined);
  });

  it('cleans a checkpoint\'s source and target, and keeps the rest', () => {
    const data = { source: `${ORIGIN}/api/inbox?team=a`, target: 312, cwv: { LCP: 900 } };
    assert.deepEqual(clean(data, ORIGIN), { source: `${ORIGIN}/api/inbox`, target: 312, cwv: { LCP: 900 } });
    assert.equal(data.source, `${ORIGIN}/api/inbox?team=a`, 'not changed in place');
    assert.deepEqual(clean({ checkpoint: 'x' }, ORIGIN), { checkpoint: 'x' });
    assert.equal(clean(undefined, ORIGIN), undefined);
  });

  it('cleans what is queued and what the enhancer sends once it takes over', () => {
    const queued = [];
    const rum = { collector: (...args) => queued.push(args) };
    guard(rum, ORIGIN);
    rum.collector('click', { source: '"Acme"', target: 'https://acme.example/x' }, 5);
    assert.deepEqual(queued, [['click', { source: 'text', target: 'external' }, 5]]);
    const sent = [];
    rum.collector = (...args) => sent.push(args); // the enhancer's trackCheckpoint
    rum.collector('loadresource', { source: `${ORIGIN}/api/thread?thread=t`, target: 40 }, 9);
    assert.deepEqual(sent, [['loadresource', { source: `${ORIGIN}/api/thread`, target: 40 }, 9]]);
    assert.equal(queued.length, 1);
  });

  it('stays off on this computer unless asked for, and never throws', () => {
    const local = { location: { hostname: 'localhost', origin: 'http://localhost:8787', search: '' } };
    assert.equal(start(local), false);
    assert.equal(local.SAMPLE_PAGEVIEWS_AT_RATE, undefined);
    assert.equal(start({}), false);
  });

  it('is on every page, the inbox\'s and the portal\'s, last', () => {
    const served = {
      'inbox.html': inboxPage(PAGES['inbox.html'], SCRIPTS),
      'portal.html': portalPage(PAGES['portal.html'], Object.fromEntries(PORTAL_FILES.map((f) => [f, SCRIPTS[f]]))),
    };
    for (const name of Object.keys(PAGES)) {
      assert.match(PAGES[name], /<script src="app\.js"><\/script>\n.*\n<script src="rum\.js"><\/script>\n<\/body>/, name);
      const html = served[name] || page(PAGES[name], SCRIPTS);
      assert.ok(html.includes(`<script>\n${BUNDLE}</script>`), name);
    }
  });

  it('loads the enhancer of the devDependency, with its hash', async () => {
    const { version, integrity } = await rumEnhancer();
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(version, pkg.devDependencies['@adobe/helix-rum-enhancer']);
    // The enhancer publishes its own hash; ours is of the file rum.hlx.page serves.
    const sri = new URL('../node_modules/@adobe/helix-rum-enhancer/src/index.sri', import.meta.url);
    const published = readFileSync(sri, 'utf8');
    assert.equal(integrity, published.trim());
    assert.ok(BUNDLE.includes(JSON.stringify(version)), version);
    assert.ok(BUNDLE.includes(JSON.stringify(integrity)), integrity);
  });
});
