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
import { afterEach, describe, it } from 'node:test';
import { checkChanges, writeKnowledge } from '../src/agent/kbwrite.js';
import { isEntry, isProductIcon } from '../src/agent/okf.js';
import { kbChatExtension } from '../src/agent/tools.js';
import { compileCatalog, storeCatalog } from '../src/catalog.js';
import { syncCatalogs } from '../src/catalogsync.js';
import { followable } from '../src/follows.js';
import { encodePng } from '../src/ico.js';
import { blobHash } from '../src/orgicon.js';
import {
  iconFor, iconMaps, iconSource, productIdOf, techIcons, techIconUrl, withIcons,
} from '../src/techicon.js';
import { vocab } from '../src/label.js';
import {
  findProductIcons, productDomains, techIconResponse,
} from '../src/techiconfile.js';
import { manifestIcons, manifestUrl, pageIcons } from '../src/favicons.js';
import { TOOLS } from '../src/mcp-tools.js';
import { d1 } from './d1.js';
import { fakeRepo, quiet } from './fakes.js';
import { gitServer, hasGit } from './git-server.js';

// Made-up teams, people and products only.
const ADA = { id: 1, email: 'ada@staff.example', name: 'Ada' };
const png = (v = 200) => encodePng({ width: 2, height: 2, rgba: new Uint8Array(16).fill(v) });
const enc = (s) => new TextEncoder().encode(s);
const SVG = enc('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const H = (c) => c.repeat(40);

const concept = (fields) => `---\n${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n\nWhat it is.\n`;
const CATALOG = {
  'products/acme.md': concept({ type: 'Vendor', title: 'Acme' }),
  'products/acme/rockets.md': concept({ type: 'Product', title: 'Rockets', description: 'Acme Rockets' }),
  'products/acme/rockets/boosters.md': concept({ type: 'Feature', title: 'Boosters', description: 'Acme rocket boosters' }),
  'products/acme/rockets/fins.md': concept({ type: 'Feature', title: 'Fins', description: 'Acme rocket fins' }),
  'products/acme/anvils.md': concept({ type: 'Product', title: 'Anvils', description: 'Acme anvils' }),
  'products/categories/cdn.md': concept({ type: 'Category', title: 'CDN', description: 'a CDN' }),
};
const files = (map = CATALOG) => Object.entries(map).map(([path, text]) => ({ path, text }));

describe('a product\'s icon: its file', () => {
  it('is a picture beside a concept of a team\'s catalog, and no entry', async () => {
    const bytes = await png();
    for (const p of ['products/acme.png', 'products/acme/rockets.webp', 'products/acme/rockets/fins.jpg', 'products/categories/cdn.gif']) {
      assert.equal(isProductIcon(p), true, p);
      assert.equal(isEntry(p), false, p);
    }
    for (const p of ['products/acme.svg', 'products/a/b/c/d.png', 'icon.png', 'issues/acme.png', 'products/acme.md']) {
      assert.equal(isProductIcon(p), false, p);
    }
    assert.equal(checkChanges([{ path: 'products/acme/rockets.png', bytes }], { kind: 'team' }), null);
    assert.match(checkChanges([{ path: 'products/acme/rockets.png', bytes }], { kind: 'org' }), /only a team's knowledge base has a catalog/);
    assert.match(checkChanges([{ path: 'products/acme/rockets.jpg', bytes }], { kind: 'team' }), /not the JPG picture it is named for/);
    assert.match(checkChanges([{ path: 'products/acme/rockets.png', bytes: SVG }], { kind: 'team' }), /not the PNG picture/);
    // As text (an agent's kb_write, the editor): refused, whoever writes it.
    assert.match(checkChanges([{ path: 'products/acme.png', content: 'x' }], { kind: 'team', staff: true }), /product_icon/);
    assert.equal(checkChanges([{ path: 'products/acme.png', delete: true }], { kind: 'team' }), null);
  });

  it('compiles with the catalog: one per concept, none beside nothing', () => {
    const icons = [
      { path: 'products/acme.png', hash: H('a') },
      { path: 'products/acme/rockets.gif', hash: H('b') },
      { path: 'products/acme/rockets.png', hash: H('c') },
      { path: 'products/acme/missing.png', hash: H('d') },
      { path: 'products/categories/cdn.webp', hash: H('e') },
    ];
    // The vendor's and the grouping product's, which are no rows, too; a PNG before a GIF.
    assert.deepEqual(compileCatalog(files(), icons).icons, [
      { tech: 'acme', hash: H('a') },
      { tech: 'acme/rockets', hash: H('c') },
      { tech: 'categories/cdn', hash: H('e') },
    ]);
    assert.deepEqual(compileCatalog(files()).icons, []);
  });

  it('shows its own, else its product\'s, else its vendor\'s, the admin team\'s first', async () => {
    const DB = d1({ teams: [{ slug: 'rockets', name: 'Rockets' }, { slug: 'admin', name: 'Admin' }] });
    const env = { DB };
    await storeCatalog(env, { team: 'rockets', repo: 'kb-team-rockets' }, compileCatalog(files(), [
      { path: 'products/acme.png', hash: H('a') },
      { path: 'products/acme/rockets.png', hash: H('b') },
      { path: 'products/categories/cdn.png', hash: H('c') },
    ]));
    await storeCatalog(env, { team: 'admin', repo: 'kb-team-admin' }, compileCatalog(files({
      'products/acme.md': CATALOG['products/acme.md'],
      'products/acme/anvils.md': CATALOG['products/acme/anvils.md'],
    }), [{ path: 'products/acme.png', hash: H('f') }]));
    const icons = await techIcons(env);
    assert.equal(iconFor('acme/rockets/fins', icons), techIconUrl('rockets', H('b')));
    assert.equal(iconSource('acme/rockets/fins', icons), 'acme/rockets');
    // Two teams' icons of the vendor: the admin team's.
    assert.equal(iconFor('acme/anvils', icons), techIconUrl('admin', H('f')));
    assert.equal(iconFor('categories/cdn', icons), techIconUrl('rockets', H('c')));
    assert.equal(iconFor('categories/waf', icons), null);
    assert.equal(iconFor('eds', icons), null);
    const by = Object.fromEntries((await followable(env)).map((t) => [t.tech, t.icon]));
    assert.equal(by['acme/rockets/boosters'], `/api/tech-icon/rockets/${H('b')}`);
    assert.equal(by['acme/anvils'], `/api/tech-icon/admin/${H('f')}`);
    // Compiled again without them, they are gone.
    await storeCatalog(env, { team: 'rockets', repo: 'kb-team-rockets' }, compileCatalog(files()));
    assert.equal(iconFor('acme/rockets/fins', await techIcons(env)), techIconUrl('admin', H('f')));
  });

  it('is what every page shows a technology and a product with, moved ids too', async () => {
    const DB = d1({ teams: [{ slug: 'rockets', name: 'Rockets' }] });
    const env = { DB };
    assert.deepEqual(await iconMaps(env), { tech: {}, product: {} });
    await storeCatalog(env, { team: 'rockets', repo: 'kb-team-rockets' }, compileCatalog(files({
      ...CATALOG,
      'products/acme/rockets/fins.md': concept({
        type: 'Feature', title: 'Fins', description: 'Acme rocket fins', moved_from: '[fins]',
      }),
    }), [
      { path: 'products/acme.png', hash: H('a') },
      { path: 'products/acme/rockets.png', hash: H('b') },
    ]));
    const maps = await iconMaps(env);
    assert.equal(maps.tech['acme/rockets/fins'], techIconUrl('rockets', H('b')));
    assert.equal(maps.tech.fins, techIconUrl('rockets', H('b')));
    assert.equal(maps.tech['acme/anvils'], techIconUrl('rockets', H('a')));
    assert.equal(maps.tech['categories/cdn'], undefined);
    // By the names tech_stack groups them under: a feature's product, another company's vendor.
    assert.equal(maps.product.Rockets, techIconUrl('rockets', H('b')));
    assert.equal(maps.product.Acme, techIconUrl('rockets', H('a')));
    assert.deepEqual(
      ['acme/rockets/fins', 'acme/anvils', 'adobe/target', 'categories/cdn']
        .map((tech, i) => productIdOf({ tech, kind: ['Feature', 'Product', 'Product', 'Category'][i] })),
      ['acme/rockets', 'acme', 'adobe/target', 'categories/cdn'],
    );
    assert.equal((await vocab(env)).icons['acme/rockets/boosters'], techIconUrl('rockets', H('b')));
    assert.deepEqual(withIcons([{ tech: 'acme/anvils' }, { tech: null }, { tech: 'eds' }], maps)
      .map((t) => t.icon), [techIconUrl('rockets', H('a')), null, null]);
  });

  it('is compiled by the cron from the listing, as the rest of the catalog', async () => {
    const DB = d1({ teams: [{ slug: 'rockets', name: 'Rockets' }] });
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
      VALUES ('kb-team-rockets', 'team', 'rockets', 'r', '2026-11-19T00:00:00Z')`);
    const repo = { ...CATALOG, 'products/acme/rockets.png': 'a picture' };
    const env = { DB, ARTIFACTS: { get: async () => fakeRepo(repo) } };
    assert.deepEqual(await syncCatalogs(env), { compiled: ['rockets'], failed: 0 });
    assert.deepEqual(DB.rows('SELECT team, tech FROM tech_icons'), [{ team: 'rockets', tech: 'acme/rockets' }]);
  });

  it('is served only while it is an icon of the team\'s catalog, as what its bytes are', async () => {
    const bytes = await png();
    const hash = await blobHash(bytes);
    const DB = d1({ teams: [{ slug: 'rockets', name: 'Rockets' }] });
    DB.sqlite.prepare("INSERT INTO tech_icons (team, tech, hash) VALUES ('rockets', 'acme', ?), ('rockets', 'acme/anvils', ?)")
      .run(hash, H('b'));
    const blobs = new Map([[hash, bytes], [H('b'), SVG], [H('c'), bytes]]);
    const asked = [];
    const env = {
      DB,
      ARTIFACTS: {
        get: async (name) => {
          asked.push(name);
          return { readBlob: async (h) => (blobs.has(h) ? new Blob([blobs.get(h)]) : null) };
        },
      },
    };
    const res = await techIconResponse(env, 'rockets', hash, { cache: null });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'");
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
    assert.deepEqual(asked, ['kb-team-rockets']);
    // Kept in the data center's cache, it is none there too once the catalog has it no more.
    const kept = new Map();
    const cache = {
      match: async (k) => kept.get(k)?.clone() || null,
      put: async (k, r) => { kept.set(k, r); },
    };
    assert.equal((await techIconResponse(env, 'rockets', hash, { cache })).status, 200);
    assert.equal(kept.size, 1);
    DB.sqlite.prepare("DELETE FROM tech_icons WHERE tech = 'acme'").run();
    assert.equal((await techIconResponse(env, 'rockets', hash, { cache })).status, 404);
    DB.sqlite.prepare("INSERT INTO tech_icons (team, tech, hash) VALUES ('rockets', 'acme', ?)").run(hash);
    // An SVG, a picture that is no icon of the catalog, another team's, or no slug: none.
    for (const [team, h] of [['rockets', H('b')], ['rockets', H('c')], ['other', hash], ['../x', hash]]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await techIconResponse(env, team, h, { cache: null })).status, 404, `${team} ${h}`);
    }
  });
});

describe('a product\'s icon: found on its websites', () => {
  it('reads the icons of a page\'s web app manifest, the largest first', () => {
    const base = new URL('https://www.acme.example/');
    const html = '<link rel="icon" href="/favicon.ico"><link rel="apple-touch-icon" href="/touch.png"><link rel="manifest" href="/app.webmanifest">';
    assert.equal(manifestUrl(html, base), 'https://www.acme.example/app.webmanifest');
    assert.equal(manifestUrl('<link rel="icon" href="/a.png">', base), null);
    const more = manifestIcons({
      icons: [{ src: 'icons/512.png', sizes: '512x512' }, { src: '/logo.svg', type: 'image/svg+xml' }, { src: 'http://x.example/a.png', sizes: '64x64' }],
    }, new URL('https://www.acme.example/app.webmanifest'));
    assert.deepEqual(more, [{ url: 'https://www.acme.example/icons/512.png', size: 512 }, { url: 'https://www.acme.example/logo.svg', size: -1 }]);
    assert.deepEqual(pageIcons(html, base, more), [
      'https://www.acme.example/icons/512.png', 'https://www.acme.example/touch.png',
      'https://www.acme.example/favicon.ico', 'https://www.acme.example/logo.svg',
    ]);
  });

  it('guesses the vendor\'s site from the catalog id, after those given', () => {
    assert.deepEqual(productDomains('acme/rockets/fins'), ['acme.com']);
    assert.deepEqual(productDomains('acme/rockets', ['https://www.rockets.example/x', 'nope']), ['rockets.example', 'acme.com']);
    assert.deepEqual(productDomains('categories/cdn'), []);
  });

  it('lists every icon the sites have, measured, the biggest first, once each and no SVG', async () => {
    const rgba = new Uint8Array(512 * 512 * 4).fill(9);
    const big = await encodePng({ width: 512, height: 512, rgba });
    const small = await png();
    const pages = {
      'https://acme.example/': '<link rel="manifest" href="/m.json"><link rel="icon" href="/logo.svg"><link rel="apple-touch-icon" href="/touch.png">',
      'https://acme.example/m.json': JSON.stringify({ icons: [{ src: '/512.png', sizes: '512x512' }] }),
      'https://acme.example/512.png': big,
      'https://acme.example/touch.png': small,
      'https://acme.example/logo.svg': SVG,
      'https://www.google.com/s2/favicons?domain=acme.example&sz=256': small,
    };
    const real = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const body = pages[String(url?.url || url)];
      const html = typeof body === 'string' && body.startsWith('<');
      return body ? new Response(body, { status: 200, headers: { 'content-type': html ? 'text/html' : 'application/octet-stream' } })
        : new Response('no', { status: 404 });
    };
    try {
      const found = await findProductIcons(['acme.example']);
      // The touch icon is the same picture as Google's favicon: once.
      assert.deepEqual(found.map((c) => [c.icon, c.width]), [
        ['https://acme.example/512.png', 512], ['acme.example', 2],
      ]);
      assert.equal(found[1].from, 'Google\'s favicon of acme.example');
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('a product\'s icon: the team\'s knowledge-base agent', { skip: !hasGit() && 'git is not installed' }, () => {
  let srv = null;
  let restore = null;
  afterEach(async () => {
    restore?.();
    restore = null;
    await srv?.close();
    srv = null;
  });

  /** Answers fetches of `pages` (`{ [url]: bytes }`), 404 for the rest, the git server as it is. */
  function stubFetch(pages) {
    const asked = [];
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url?.url || url).startsWith('http://127.0.0.1:')) {
        return real(url, init);
      }
      asked.push(String(url));
      const body = pages[String(url)];
      return body ? new Response(body, { status: 200 }) : new Response('no', { status: 404 });
    };
    restore = () => {
      globalThis.fetch = real;
    };
    return asked;
  }

  /** The Rockets team's agent (`kb:rockets:`), in Ada's conversation (on the team) and Bo's. */
  async function setup() {
    srv = await gitServer();
    srv.create('kb-team-rockets');
    const DB = d1({ people: [ADA], teams: [{ slug: 'rockets', name: 'Rockets' }] });
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
      VALUES ('kb-team-rockets', 'team', 'rockets', 'r', '2026-11-19T00:00:00Z')`);
    const env = { DB, ARTIFACTS: srv.artifacts, AGENT_MODEL: 'faux-model' };
    await quiet(() => writeKnowledge(env, 'kb-team-rockets', Object.entries(CATALOG)
      .map(([path, content]) => ({ path, content })), {
      message: 'Seed', by: 'human:ada@staff.example', logEntry: '**Creation**: seed', staff: true,
    }));
    const chats = {
      'chat-ada': {
        chat: 'kc_00000000-0000-4000-8000-000000000001', kb: 'team', repo: 'kb-team-rockets', by: 'Ada', person: 1, write: true,
      },
      'chat-bo': {
        chat: 'kc_00000000-0000-4000-8000-000000000002', kb: 'team', repo: 'kb-team-rockets', by: 'Bo', person: 2, write: false,
      },
    };
    const ext = kbChatExtension({
      env,
      name: 'kb:rockets:',
      hasThread: false,
      target: async () => ({
        key: null, team: 'rockets', org: null, threads: [], owners: [],
      }),
      verdicts: async () => new Map(),
      chatOf: async (session) => chats[session] || null,
    });
    const call = async (args, conversationId) => {
      const res = await quiet(() => ext.tools.find((t) => t.name === 'product_icon').execute(args, { conversationId }));
      return { text: res.output.map((o) => o.text).join(''), error: Boolean(res.isError) };
    };
    return { env, ext, call };
  }

  it('is a team\'s agent\'s, in its page\'s conversations only, and set only for someone on the team', async () => {
    const { ext, call } = await setup();
    assert.ok(!ext.tools.some((t) => t.name === 'customer_icon'));
    assert.match((await call({ action: 'show' }, 'seed-1')).text, /only for a conversation on the knowledge base's page/);
    const customer = kbChatExtension({
      env: {}, name: 'kb::acme', hasThread: false, target: async () => ({}), chatOf: async () => null,
    });
    assert.ok(!customer.tools.some((t) => t.name === 'product_icon'));
    const asked = stubFetch({});
    const head = srv.head('kb-team-rockets');
    for (const args of [{ action: 'set', tech: 'acme/rockets', icon: 'acme.example' }, { action: 'remove', tech: 'acme/rockets' }]) {
      // eslint-disable-next-line no-await-in-loop
      const refused = await call(args, 'chat-bo');
      assert.equal(refused.error, true);
      assert.match(refused.text, /not on this knowledge base's team/);
    }
    assert.deepEqual(asked, []);
    assert.equal(srv.head('kb-team-rockets'), head);
    // The guide says it is there, and refused to who is not on the team.
    assert.match(await ext.sections[0].render({ conversationId: 'chat-ada' }), /have icons, which the inbox shows beside their names .*: product_icon/);
    assert.match(await ext.sections[0].render({ conversationId: 'chat-bo' }), /product_icon's set and remove, bash/);
    // Someone who may only read is told which have one.
    assert.match((await call({ action: 'show' }, 'chat-bo')).text, /- acme\/rockets: no icon; the inbox shows its initial/);
  });

  it('is set with the MCP server\'s set_tech_icon, as you, by those who may write the team\'s', async () => {
    const { env } = await setup();
    const run = (me, args) => quiet(() => TOOLS.find((t) => t.name === 'set_tech_icon').run(env, me, args));
    const data = Buffer.from(await png()).toString('base64');
    const ada = { ...ADA, teams: [{ slug: 'rockets', name: 'Rockets' }] };
    const bo = {
      id: 2, email: 'bo@staff.example', name: 'Bo', teams: [{ slug: 'other', name: 'Other' }],
    };
    assert.match((await run(bo, { tech: 'acme', team: 'rockets', data })).error, /Only the people on rockets/);
    assert.match((await run(bo, { tech: 'acme', data })).error, /No team's catalog you may write has acme/);
    assert.match((await run({ ...ada, readonly: true }, { tech: 'acme', data })).error, /Read-only/);
    // Without a team, the one whose catalog has it: the vendor's file, which is no row.
    const set = await run(ada, { tech: 'acme', data, message: 'The vendor\'s logo' });
    assert.deepEqual([set.data.team, set.data.path], ['rockets', 'products/acme.png']);
    assert.match(srv.show('kb-team-rockets', 'log.md'), /\*\*Update\*\*: The vendor's logo \(Ada\)/);
    const by = Object.fromEntries((await followable(env)).map((t) => [t.tech, t.icon]));
    assert.match(by['acme/anvils'], /^\/api\/tech-icon\/rockets\/[0-9a-f]{40}$/);
    assert.deepEqual((await run(ada, { tech: 'acme', remove: true })).data.removed, ['products/acme.png']);
    assert.match((await run(ada, { tech: 'acme', data: Buffer.from(SVG).toString('base64') })).error, /SVG can run scripts/);
  });

  it('sets an icon beside the concept, which the compile keeps and the inbox shows, and removes it', async () => {
    const { env, call } = await setup();
    const bytes = await png();
    const hash = await blobHash(bytes);
    stubFetch({ 'https://acme.example/logo.png': bytes, 'https://acme.example/logo.svg': SVG });
    const set = await call({
      action: 'set', tech: 'acme/rockets', icon: 'https://acme.example/logo.png', message: 'Their logo',
    }, 'chat-ada');
    assert.equal(set.error, false, set.text);
    assert.match(set.text, /^committed [0-9a-f]{12} to kb-team: products\/acme\/rockets\.png, from https:\/\/acme\.example\/logo\.png/);
    assert.ok(srv.files('kb-team-rockets').includes('products/acme/rockets.png'));
    assert.match(srv.show('kb-team-rockets', 'log.md'), /\*\*Update\*\*: Their logo \(asked by Ada on the knowledge base's page\)/);
    assert.deepEqual(env.DB.rows('SELECT tech, hash FROM tech_icons'), [{ tech: 'acme/rockets', hash }]);
    const by = Object.fromEntries((await followable(env)).map((t) => [t.tech, t.icon]));
    assert.equal(by['acme/rockets/fins'], `/api/tech-icon/rockets/${hash}`);
    assert.equal(by['acme/anvils'], null);
    const served = await techIconResponse(env, 'rockets', hash, { cache: null });
    assert.equal(served.status, 200);
    const shown = (await call({ action: 'show' }, 'chat-ada')).text;
    assert.match(shown, /- acme\/rockets: its own icon, products\/acme\/rockets\.png/);
    assert.match(shown, /- acme\/rockets\/fins: no icon of its own; shows acme\/rockets's/);
    assert.match((await call({ action: 'set', tech: 'acme/rockets', icon: 'https://acme.example/logo.png' }, 'chat-ada')).text, /is the icon of acme\/rockets already/);
    // An SVG, or a concept the catalog does not have: nothing changes.
    const head = srv.head('kb-team-rockets');
    assert.match((await call({ action: 'set', tech: 'acme/rockets', icon: 'https://acme.example/logo.svg' }, 'chat-ada')).text, /SVG can run scripts/);
    assert.match((await call({ action: 'set', tech: 'acme/sleds', icon: 'https://acme.example/logo.png' }, 'chat-ada')).text, /products\/acme\/sleds\.md is no concept of kb-team-rockets/);
    assert.equal(srv.head('kb-team-rockets'), head);
    const removed = await call({ action: 'remove', tech: 'acme/rockets' }, 'chat-ada');
    assert.match(removed.text, /^committed [0-9a-f]{12} to kb-team: deleted products\/acme\/rockets\.png\./);
    assert.deepEqual(env.DB.rows('SELECT tech FROM tech_icons'), []);
    assert.equal((await techIconResponse(env, 'rockets', hash, { cache: null })).status, 404);
  });
});
