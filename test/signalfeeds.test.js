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
import { describe, it } from 'node:test';
import {
  adobeStatusItems, adobeStatusPage, decode, feedItems, statuspageItems, textOf,
} from '../src/signalfeeds.js';
import { ADOBE_EVENTS } from './fixtures-adobestatus.js';
import { readOnly } from '../src/sqlguard.js';

// Made-up status pages, feeds and incidents only.
const STATUSPAGE = {
  page: { id: 'p1' },
  incidents: [{
    id: 'inc1',
    name: 'Elevated errors in one region',
    status: 'investigating',
    impact: 'minor',
    started_at: '2026-12-10T10:00:00.000Z',
    resolved_at: null,
    shortlink: 'https://stspg.example/abc',
    components: [{ name: 'Delivery' }, { name: 'API' }],
    incident_updates: [{ body: 'We are looking into it.' }],
  }, { id: 'inc2', name: 'No time' }],
};
const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>Vendor status</title>
  <item><title>Degraded &amp; slow</title><link>https://status.example/i/1</link>
    <guid isPermaLink="false">i-1</guid><pubDate>Wed, 09 Dec 2026 15:00:00 GMT</pubDate>
    <description><![CDATA[<p>Requests <b>time out</b> in one region.</p><script>x()</script>]]></description></item>
  <item><title>No date</title><link>https://status.example/i/2</link></item>
</channel></rss>`;
const ATOM = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>History</title>
  <link href="https://status.example" rel="alternate"/>
  <entry><id>tag:status.example,2005:Incident/1</id><published>2026-12-08T09:00:00Z</published>
    <updated>2026-12-08T10:00:00Z</updated><link href="https://status.example/incidents/1" rel="alternate" type="text/html"/>
    <title>Maintenance in one city</title><content type="html">&lt;p&gt;Scheduled &amp;amp; done&lt;/p&gt;</content></entry>
</feed>`;

describe('the connectors\' parsers', () => {
  it('reads a Statuspage\'s incidents, the latest update as their body', () => {
    const [x, ...rest] = statuspageItems(STATUSPAGE);
    assert.equal(rest.length, 0, 'an incident without a time is none');
    assert.deepEqual(x, {
      ref: 'inc1',
      at: '2026-12-10T10:00:00.000Z',
      ends_at: null,
      kind: 'incident',
      service: 'Delivery, API',
      title: 'Elevated errors in one region',
      body: 'impact minor, investigating: We are looking into it.',
      url: 'https://stspg.example/abc',
    });
    assert.deepEqual(statuspageItems({}), []);
  });

  it('reads RSS and Atom, their HTML down to its words', () => {
    const [r, ...none] = feedItems(RSS);
    assert.equal(none.length, 0);
    assert.equal(r.ref, 'i-1');
    assert.equal(r.title, 'Degraded & slow');
    assert.equal(r.at, '2026-12-09T15:00:00.000Z');
    assert.equal(r.body, 'Requests time out in one region.');
    assert.equal(r.url, 'https://status.example/i/1');
    const [a] = feedItems(ATOM);
    assert.equal(a.ref, 'tag:status.example,2005:Incident/1');
    assert.equal(a.at, '2026-12-08T09:00:00.000Z', 'published, not updated');
    assert.equal(a.url, 'https://status.example/incidents/1');
    assert.equal(a.body, 'Scheduled & done');
    assert.equal(textOf('<a href="x">a</a>&nbsp;b &#39;c&#x27;'), 'a b \'c\'');
    assert.equal(decode('&unknown;'), '&unknown;');
  });
});

describe('status.adobe.com', () => {
  it('knows its pages: a product\'s, a cloud\'s, the whole one, in any locale', () => {
    assert.deepEqual(adobeStatusPage('https://status.adobe.com/products/11'), { product: '11' });
    assert.deepEqual(adobeStatusPage('https://status.adobe.com/en/products/11/100'), { product: '11' });
    assert.deepEqual(adobeStatusPage('https://status.adobe.com/cloud/experience_cloud'), { cloud: '503461' });
    assert.deepEqual(adobeStatusPage('https://status.adobe.com/cloud/cx_enterprise'), { cloud: '503461' });
    assert.deepEqual(adobeStatusPage('https://status.adobe.com/'), {});
    assert.deepEqual(adobeStatusPage('https://status.adobe.com/de'), {});
    assert.match(adobeStatusPage('https://status.adobe.com/cloud/nope').error, /no cloud nope/);
    assert.match(adobeStatusPage('https://status.adobe.com/help/x').error, /not a page/);
    assert.equal(adobeStatusPage('https://status.example/products/11'), null);
    assert.equal(adobeStatusPage('not a url'), null);
  });

  it('reads an event per product, what Adobe wrote over its canned words, in English', () => {
    const all = adobeStatusItems(ADOBE_EVENTS);
    assert.deepEqual(all.map((x) => x.ref), ['CHG1:11', '100:11', '100:22']);
    const [maint, eleven, twentyTwo] = all;
    assert.equal(eleven.grp, '100');
    assert.equal(eleven.kind, 'incident');
    assert.equal(eleven.at, '2026-12-10T08:00:00.000Z');
    // Closed with no end time: it ended when it was closed.
    assert.equal(eleven.ends_at, '2026-12-10T10:00:00.000Z');
    // The worst severity it had, not the one it was closed with.
    assert.equal(eleven.title, 'Product Eleven: major issue (Offering One)');
    assert.equal(eleven.service, 'Product Eleven, Offering One');
    assert.equal(eleven.body, 'Closed, customer impact none: Some customers may see errors publishing. Where: EMEA; Tier (Cloud - R1 - Cluster7 - Prod).');
    assert.equal(eleven.url, 'https://status.adobe.com/products/11/100');
    // Its own product's offerings and environments, not the other's.
    assert.equal(twentyTwo.title, 'Product Twenty-Two: minor performance issue (Offering Two)');
    assert.equal(twentyTwo.ends_at, null);
    assert.match(twentyTwo.body, /investigating an availability issue\. Where: Other \(R2\)\.$/);
    assert.equal(maint.kind, 'maintenance');
    assert.equal(maint.title, 'Product Eleven: planned maintenance');
    assert.equal(maint.at, '2026-12-10T20:00:00.000Z');
    assert.equal(maint.body, 'Scheduled: We will update a service.');
  });

  it('keeps a page\'s product or cloud only', () => {
    assert.deepEqual(adobeStatusItems(ADOBE_EVENTS, { product: '22' }).map((x) => x.ref), ['100:22']);
    assert.deepEqual(adobeStatusItems(ADOBE_EVENTS, { cloud: '2' }).map((x) => x.ref), ['100:22']);
    assert.deepEqual(adobeStatusItems(ADOBE_EVENTS, { cloud: '9' }), []);
    assert.deepEqual(adobeStatusItems(null), []);
    const empty = { incidentEvent: { incidents: { x: { products: {} } } } };
    assert.deepEqual(adobeStatusItems(empty), []);
  });
});

describe('a query someone else wrote', () => {
  const refused = ['items', 'sources'];
  const ok = (q) => assert.ok(readOnly(q, { refused }).sql, q);
  const no = (q) => assert.ok(readOnly(q, { refused }).error, q);

  it('is one SELECT over the views it is given', () => {
    ok('SELECT * FROM signals');
    ok("SELECT 'a;b', replace(title, 'x', 'y') FROM signals;");
    ok('WITH x AS (SELECT 1) SELECT * FROM x, signals');
    ok("SELECT * FROM signals WHERE title LIKE '%settings%' OR body LIKE '%drop table%'");
    ok('SELECT count() AS settings FROM signals -- a; comment');
    no('');
    no('SELECT 1; SELECT 2');
    no('PRAGMA table_info(items)');
    no('WITH x AS (SELECT 1) DELETE FROM sources');
    no('WITH x AS (SELECT 1) REPLACE INTO items VALUES (1)');
    no('SELECT * FROM signals SETTINGS max_result_rows = 0');
    no("ATTACH DATABASE 'x' AS y");
  });

  it('reads none of the tables under them, however it names them', () => {
    no('SELECT * FROM items');
    no('SELECT * FROM "items"');
    no('SELECT * FROM `sources`');
    no('SELECT * FROM [items]');
    no('SELECT * FROM sqlite_master');
    no('SELECT * FROM pragma_table_info(\'items\')');
    no("SELECT * FROM json_each('[1]')");
    no("SELECT * FROM url('https://elsewhere.example/', JSONEachRow)");
  });

  it('reads none of them in any form SQLite takes a name in, a string literal\'s too', () => {
    for (const t of ['items', 'sources', 'sqlite_master', 'sqlite_schema', 'pragma_table_list', '_cf_KV']) {
      for (const form of [t, `'${t}'`, `"${t}"`, `\`${t}\``, `[${t}]`, `main.${t}`, `main.'${t}'`, `'${t.toUpperCase()}'`]) {
        no(`SELECT * FROM ${form}`);
        no(`SELECT * FROM signals JOIN ${form} ON 1`);
      }
    }
    // The words as values are no names.
    ok("SELECT * FROM signals WHERE title = 'new items' OR body LIKE '%sources%'");
  });

  it('lets nothing hide the rest: comments, quotes, heredocs, what is left open', () => {
    no('SELECT 1 AS "x#" FROM items');
    no("SELECT $$'$$ AS a FROM items");
    no('SELECT 1 /* " */ FROM items');
    no("SELECT 'open FROM signals");
    no('SELECT 1 /* open FROM signals');
    no('SELECT "a""b FROM signals');
    ok("SELECT 'it''s', \"x\"\"y\", '\\' FROM signals");
    // No backslash escapes in SQLite: '\' is a whole string, and what follows is code.
    no("SELECT '\\', title FROM items --'\n WHERE 1");
    no("SELECT '\\' AS pad, body FROM items /* ' */");
    no("SELECT 'a\\'b' FROM signals");
    // Parameters: SQLite reads a name after them, which would hide it.
    for (const p of ['?', '?1', ':x', '@x', '$x', '#x']) {
      no(`SELECT ${p} FROM signals`);
    }
    ok("SELECT strftime('%H:%M', at) AS t, '#tag @me $5 ?' AS s FROM signals");
  });
});
