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
import { isEntry } from '../src/agent/okf.js';
import { kbChatExtension } from '../src/agent/tools.js';
import { forgetIcons } from '../src/favicons.js';
import { encodePng } from '../src/ico.js';
import { mergeIcon } from '../src/orgmerge.js';
import {
  blobHash, checkIcon, fetchIcon, iconImage, iconUrl, isKbIcon, orgIconBefore, orgIconResponse,
  syncOrgIcon,
} from '../src/orgicon.js';
import { d1 } from './d1.js';
import { quiet, unreadable } from './fakes.js';
import { gitServer, hasGit } from './git-server.js';

// Made-up people, orgs and domains only.
const ORIGIN = 'https://inbox.example';
const ADA = { id: 1, email: 'ada@staff.example', name: 'Ada' };
const png = () => encodePng({ width: 2, height: 2, rgba: new Uint8Array(16).fill(200) });
const enc = (s) => new TextEncoder().encode(s);
const SVG = enc('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML = enc('<!doctype html><html><body><script>alert(1)</script></body></html>');

/**
 * Answers fetches by URL from `pages` (`{ [url]: bytes }`), 404 for the rest, and records them;
 * the test's git server (on localhost) is asked as it is.
 */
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
  const restore = () => {
    globalThis.fetch = real;
  };
  return { asked, restore };
}

const favicon = (domain) => `https://www.google.com/s2/favicons?domain=${domain}&sz=64`;

describe('the customer\'s icon: its picture', () => {
  it('keeps only PNG, JPEG, WebP and GIF pictures, an .ico as a PNG, never an SVG or a page', async () => {
    const ok = await iconImage(await png());
    assert.equal(ok.type, 'png');
    assert.equal(ok.path, 'icon.png');
    assert.match((await iconImage(SVG)).error, /SVG can run scripts in a browser/);
    assert.match((await iconImage(HTML)).error, /web page or markup, not a picture/);
    assert.match((await iconImage(enc('just text'))).error, /not a PNG, JPEG, WebP or GIF/);
    assert.match((await iconImage(new Uint8Array(300 * 1024).fill(0).map((x, i) => (i < 8 ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][i] : x)))).error, /at most 256 KB/);
    // An .ico whose one image is a PNG: kept as that PNG.
    const inner = await png();
    const ico = new Uint8Array(22 + inner.length);
    const v = new DataView(ico.buffer);
    v.setUint16(2, 1, true);
    v.setUint16(4, 1, true);
    ico[6] = 2;
    ico[7] = 2;
    v.setUint32(14, inner.length, true);
    v.setUint32(18, 22, true);
    ico.set(inner, 22);
    const fromIco = await iconImage(ico);
    assert.equal(fromIco.type, 'png');
    assert.deepEqual([...fromIco.bytes], [...inner]);
  });

  it('is written to a customer\'s knowledge base only as the picture its name says, and is no entry', async () => {
    const bytes = await png();
    assert.equal(checkChanges([{ path: 'icon.png', bytes }], { kind: 'org' }), null);
    assert.match(checkChanges([{ path: 'icon.png', bytes }], { kind: 'team' }), /only a customer's knowledge base has an icon/);
    assert.match(checkChanges([{ path: 'icon.jpg', bytes }], { kind: 'org' }), /not the JPG picture it is named for/);
    // As text (an agent's kb_write, the editor): refused, whoever writes it.
    assert.match(checkChanges([{ path: 'icon.png', content: 'x' }], { kind: 'org', staff: true }), /set with the knowledge base agent's customer_icon/);
    assert.match(checkChanges([{ path: 'icon.svg', content: '<svg/>' }], { kind: 'org', staff: true }), /end in \.md/);
    assert.match(checkChanges([{ path: 'sites/www.md', bytes }], { kind: 'org' }), /its pictures are the customer's icon/);
    assert.equal(checkChanges([{ path: 'icon.png', delete: true }], { kind: 'org' }), null);
    assert.equal(checkIcon('icon.png', SVG), 'not the PNG picture it is named for');
    assert.equal(isEntry('icon.png'), false);
    assert.equal(isEntry('sites/icon.png'), true);
  });

  it('is fetched as a favicon by its domain, or from an https address only', async () => {
    const bytes = await png();
    const f = stubFetch({ [favicon('acme.example')]: bytes });
    try {
      assert.deepEqual(await fetchIcon('https://acme.example/'), { bytes, from: 'the favicon of acme.example' });
      assert.match((await fetchIcon('nobody.example')).error, /Google knows no favicon of nobody\.example/);
      assert.match((await fetchIcon('http://acme.example/logo.png')).error, /only an https:\/\/ address/);
      assert.match((await fetchIcon('not an icon')).error, /give a domain/);
    } finally {
      f.restore();
    }
  });

  it('is served as what its bytes are, with nothing a browser may run, and only a picture', async () => {
    const bytes = await png();
    const hash = await blobHash(bytes);
    const blobs = new Map([[hash, bytes], ['a'.repeat(40), enc('---\ntype: Site\n---\n')], ['b'.repeat(40), SVG]]);
    const asked = [];
    const env = {
      ARTIFACTS: {
        get: async (name) => {
          asked.push(name);
          return { readBlob: async (h) => (blobs.has(h) ? new Blob([blobs.get(h)]) : null) };
        },
      },
    };
    const res = await orgIconResponse(env, 'acme', hash, { cache: null });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'");
    assert.match(res.headers.get('cache-control'), /immutable/);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
    assert.deepEqual(asked, ['kb-org-acme']);
    const again = await orgIconResponse(env, 'acme', hash, {
      cache: null, request: new Request('https://x.example', { headers: { 'if-none-match': `"${hash}"` } }),
    });
    assert.equal(again.status, 304);
    // A concept, an SVG, a blob it has not, or what is no slug and hash: no icon.
    for (const [slug, h] of [['acme', 'a'.repeat(40)], ['acme', 'b'.repeat(40)], ['acme', 'c'.repeat(40)], ['../x', hash], ['acme', 'nope']]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await orgIconResponse(env, slug, h, { cache: null })).status, 404, `${slug} ${h}`);
    }
  });

  it('is an address on the Worker\'s https origin only', () => {
    const hash = 'd'.repeat(40);
    assert.equal(iconUrl({ PUBLIC_ORIGIN: `${ORIGIN}/` }, 'acme', hash), `${ORIGIN}/api/org-icon/acme/${hash}`);
    assert.equal(iconUrl({ PUBLIC_ORIGIN: 'http://inbox.example' }, 'acme', hash), null);
    assert.equal(iconUrl({}, 'acme', hash), null);
    assert.equal(isKbIcon({ PUBLIC_ORIGIN: ORIGIN }, 'acme', `${ORIGIN}/api/org-icon/acme/${hash}`), true);
    assert.equal(isKbIcon({ PUBLIC_ORIGIN: ORIGIN }, 'acme', 'acme.example'), false);
  });
});

describe('the customer\'s icon: its knowledge-base agent', { skip: !hasGit() && 'git is not installed' }, () => {
  let srv = null;
  afterEach(async () => {
    forgetIcons();
    await srv?.close();
    srv = null;
  });

  /**
   * A customer's knowledge-base agent (`kb::acme`) in two conversations: Ada's, on its team, and
   * Bo's, on none.
   */
  async function setup() {
    srv = await gitServer();
    srv.create('kb-org-acme');
    const DB = d1({ people: [ADA] });
    const db = DB.sqlite;
    db.prepare(`INSERT INTO knowledge_bases (repo, kind, slug, created_at)
      VALUES ('kb-org-acme', 'org', 'acme', '2026-10-22T00:00:00Z')`).run();
    // ACME's channel: an agency's people post most there, one of ACME's own too.
    db.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        channel_name, path, root_at, last_at, any_at, messages, updated_at)
      VALUES ('slack:E1:C1:1.1', 'slack', 'E1', 'C1', '1.1', 'acme', 'helix', 'channel', 'aem-acme',
        'channels/acme/helix/slack-C1/1.1/', '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z',
        '2026-10-22T00:00:00Z', 3, '2026-10-22T00:00:00Z')`).run();
    [['U1', 'wile@acme.example'], ['U2', 'road@agency.example'], ['U3', 'bugs@agency.example']].forEach(([id, email]) => {
      db.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, email, fetched_at)
        VALUES ('slack', 'E1', ?, 'person', ?, ?, '2026-10-22T00:00:00Z')`).run(id, id, email);
      db.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff, counted,
          deleted, author_key) VALUES ('slack', 'E1', 'C1', ?, 'slack:E1:C1:1.1', '2026-10-22T00:00:00Z', 0, 1, 0, ?)`)
        .run(id, `slack:E1:${id}`);
    });
    const env = {
      DB, ARTIFACTS: srv.artifacts, PUBLIC_ORIGIN: ORIGIN, AGENT_MODEL: 'faux-model', STAFF_DOMAINS: 'staff.example',
    };
    const chats = {
      'chat-ada': {
        chat: 'kc_00000000-0000-4000-8000-000000000001', kb: 'org', repo: 'kb-org-acme', by: 'Ada', person: 1, write: true,
      },
      'chat-bo': {
        chat: 'kc_00000000-0000-4000-8000-000000000002', kb: 'org', repo: 'kb-org-acme', by: 'Bo', person: 2, write: false,
      },
    };
    const ext = kbChatExtension({
      env,
      name: 'kb::acme',
      hasThread: false,
      target: async () => ({
        key: null, team: null, org: 'acme', orgName: 'ACME', orgType: 'customer', threads: [], owners: [],
      }),
      verdicts: async () => new Map(),
      chatOf: async (session) => chats[session] || null,
    });
    const call = async (args, conversationId) => {
      const res = await quiet(() => ext.tools.find((t) => t.name === 'customer_icon').execute(args, { conversationId }));
      return { text: res.output.map((o) => o.text).join(''), error: Boolean(res.isError) };
    };
    const icon = () => db.prepare('SELECT icon FROM orgs WHERE slug = \'acme\'').get()?.icon ?? null;
    return {
      env, db, ext, call, icon,
    };
  }

  it('is a customer\'s agent\'s, in its page\'s conversations only, and only it says the icon', async () => {
    const { ext, call } = await setup();
    assert.ok(ext.tools.some((t) => t.name === 'customer_icon'));
    assert.match((await call({ action: 'show' }, 'seed-1')).text, /only for a conversation on the knowledge base's page/);
    // A team's knowledge-base agent has none.
    const team = kbChatExtension({
      env: {}, name: 'kb:helix:', hasThread: false, target: async () => ({}), chatOf: async () => null,
    });
    assert.ok(!team.tools.some((t) => t.name === 'customer_icon'));
    // What the guide tells it: the record it corrects, the icon among it.
    const guide = await ext.sections[0].render({ conversationId: 'chat-ada' });
    assert.match(guide, /correct the record/);
    assert.match(guide, /customer_icon: show says where it comes from/);
    assert.match(await ext.sections[0].render({ conversationId: 'chat-bo' }), /customer_icon's set and remove, bash/);
  });

  it('is set and removed only for someone on the knowledge base\'s team', async () => {
    const { call, icon } = await setup();
    const f = stubFetch({ [favicon('acme.example')]: await png() });
    try {
      for (const args of [{ action: 'set', icon: 'acme.example' }, { action: 'remove' }]) {
        // eslint-disable-next-line no-await-in-loop
        const refused = await call(args, 'chat-bo');
        assert.equal(refused.error, true);
        assert.match(refused.text, /not on this knowledge base's team/);
      }
      assert.deepEqual(f.asked, []);
      assert.equal(srv.head('kb-org-acme'), null);
      assert.equal(icon(), null);
      // Someone who may only read is still told where it comes from.
      assert.match((await call({ action: 'show' }, 'chat-bo')).text, /favicon of its usual mail domain, agency\.example/);
    } finally {
      f.restore();
    }
  });

  it('sets the customer\'s icon in its knowledge base, which the inbox shows, and logs it', async () => {
    const { env, call, icon } = await setup();
    const bytes = await png();
    const hash = await blobHash(bytes);
    const f = stubFetch({ [favicon('acme.example')]: bytes });
    try {
      const set = await call({ action: 'set', icon: 'acme.example', message: 'Their own logo, not the agency\'s' }, 'chat-ada');
      assert.equal(set.error, false, set.text);
      assert.match(set.text, /^committed [0-9a-f]{12} to kb-org: icon\.png \(1 KB\), from the favicon of acme\.example\. The inbox shows it/);
      // In the knowledge base, as any change: its commit and its log, which say who asked.
      assert.ok(srv.files('kb-org-acme').includes('icon.png'));
      assert.match(srv.show('kb-org-acme', 'log.md'), /\*\*Update\*\*: Their own logo, not the agency's \(asked by Ada on the knowledge base's page\)/);
      // The org's icon is its address on the Worker, which serves that picture.
      assert.equal(icon(), `${ORIGIN}/api/org-icon/acme/${hash}`);
      const served = await orgIconResponse(env, 'acme', hash, { cache: null });
      assert.equal(served.status, 200);
      assert.equal(served.headers.get('content-type'), 'image/png');
      assert.deepEqual(new Uint8Array(await served.arrayBuffer()), bytes);
      assert.match((await call({ action: 'show' }, 'chat-ada')).text, /its knowledge base's icon, icon\.png of kb-org/);
      assert.match((await call({ action: 'set', icon: 'acme.example' }, 'chat-ada')).text, /is the customer's icon already/);
      // Removed, the inbox shows its usual mail domain's favicon again.
      const removed = await call({ action: 'remove' }, 'chat-ada');
      assert.match(removed.text, /^committed [0-9a-f]{12} to kb-org: deleted icon\.png\.\nNo icon is set: .*favicon of its usual mail domain, agency\.example/);
      assert.ok(!srv.files('kb-org-acme').includes('icon.png'));
      assert.equal(icon(), null);
    } finally {
      f.restore();
    }
  });

  it('refuses an SVG or a page, and changes nothing', async () => {
    const { call, icon } = await setup();
    const f = stubFetch({ 'https://acme.example/logo.svg': SVG, 'https://acme.example/logo': HTML });
    try {
      const svg = await call({ action: 'set', icon: 'https://acme.example/logo.svg' }, 'chat-ada');
      assert.equal(svg.error, true);
      assert.match(svg.text, /SVG can run scripts in a browser.*Nothing was changed\./);
      const page = await call({ action: 'set', icon: 'https://acme.example/logo' }, 'chat-ada');
      assert.match(page.text, /web page or markup, not a picture\. Nothing was changed\./);
      assert.equal(srv.head('kb-org-acme'), null);
      assert.equal(icon(), null);
    } finally {
      f.restore();
    }
  });

  it('finds icons as the picker does, not on a confirmed partner\'s site, and skips its domain', async () => {
    const { env, db, call } = await setup();
    db.prepare(`INSERT INTO orgs (slug, name, type, updated_at)
      VALUES ('agency', 'Agency', 'partner', '2026-10-22T00:00:00Z')`).run();
    db.prepare(`INSERT INTO partner_domains (domain, name, org, updated_by, updated_at)
      VALUES ('agency.example', 'Agency', 'agency', 'ada@staff.example', '2026-10-22T00:00:00Z')`).run();
    db.prepare(`INSERT INTO org_partners (customer, partner, confirmed_by, confirmed_at)
      VALUES ('acme', 'agency', 'ada@staff.example', '2026-10-22T00:00:00Z')`).run();
    // Clef: every site is the customer's, no image a stock one.
    env.AI = {
      run: async (model, { questions }) => ({
        answers: Object.fromEntries(Object.keys(questions).map((k) => [k, { noul: k.startsWith('site') ? 0.9 : 0.05 }])),
      }),
    };
    const f = stubFetch({ [favicon('acme.example')]: await png(), [favicon('agency.example')]: await png() });
    try {
      const found = await call({ action: 'find' }, 'chat-ada');
      assert.match(found.text, /^Icons found, likeliest first[^\n]*\n1\. acme\.example \| the favicon of acme\.example \| Clef: 92% the customer's own/);
      assert.doesNotMatch(found.text, /agency\.example/);
      assert.ok(!f.asked.some((u) => u.includes('agency.example')));
      // Its usual mail domain is ACME's own now, which show says, and why.
      assert.match((await call({ action: 'show' }, 'chat-ada')).text, /favicon of its usual mail domain, acme\.example, .*\(its confirmed partners' domains left out: agency\.example\)/);
    } finally {
      f.restore();
    }
  });

  /** A write of the icon file as the agent's set or remove makes it, `orgs.icon` kept after it. */
  const writeIcon = (env, change) => writeKnowledge(env, 'kb-org-acme', [change], {
    message: 'icon', by: 'opspile-agent/test', logEntry: '**Update**: icon',
  });

  it('keeps the icon of the head, also for a write whose sync runs after a later one\'s (docs/models/OrgIcon.tla)', async () => {
    const { env, db, icon } = await setup();
    const bytes = await png();
    const hash = await blobHash(bytes);
    db.prepare(`INSERT INTO orgs (slug, icon, updated_at)
      VALUES ('acme', 'acme.example', '2026-10-22T00:00:00Z')`).run();
    // A sets the picture: its write reads the icon before it, and pushes.
    const a = await orgIconBefore(env, 'kb-org-acme');
    assert.deepEqual(a, { slug: 'acme', was: 'acme.example' });
    await writeIcon(env, { path: 'icon.png', bytes });
    assert.equal(icon(), `${ORIGIN}/api/org-icon/acme/${hash}`);
    // B removes it, pushed and kept after A's push; then A's sync runs, late: it keeps the head's.
    await writeIcon(env, { path: 'icon.png', delete: true });
    assert.equal(icon(), null);
    assert.equal(await quiet(() => syncOrgIcon(env, 'kb-org-acme', a)), null);
    assert.equal(icon(), null);
    // An icon the admin team set since A began stays theirs: A's sync neither replaces nor clears
    // it.
    await writeIcon(env, { path: 'icon.png', bytes });
    db.prepare('UPDATE orgs SET icon = \'agency.example\' WHERE slug = \'acme\'').run();
    assert.equal(await quiet(() => syncOrgIcon(env, 'kb-org-acme', a)), hash);
    assert.equal(icon(), 'agency.example');
    await writeIcon(env, { path: 'icon.png', delete: true });
    assert.equal(icon(), 'agency.example');
  });

  it('reads the head again while another write of the icon moves it', async () => {
    const { env, icon } = await setup();
    await writeIcon(env, { path: 'icon.png', bytes: await png() });
    const other = await encodePng({ width: 3, height: 3, rgba: new Uint8Array(36).fill(90) });
    // Another write pushes its picture between the sync's two reads of the head.
    const { get } = env.ARTIFACTS;
    let reads = 0;
    const moving = {
      ...env,
      ARTIFACTS: {
        get: async (name) => {
          reads += 1;
          if (reads === 2) {
            srv.commitElsewhere('kb-org-acme', 'icon.png', Buffer.from(other));
          }
          return get(name);
        },
      },
    };
    assert.equal(await quiet(() => syncOrgIcon(moving, 'kb-org-acme', { slug: 'acme', was: null })), await blobHash(other));
    assert.equal(icon(), `${ORIGIN}/api/org-icon/acme/${await blobHash(other)}`);
    assert.ok(reads >= 4);
  });

  it('is neither said to be gone nor changed while the knowledge base cannot be read', async () => {
    const { env, call, icon } = await setup();
    await writeIcon(env, { path: 'icon.jpg', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]) });
    const was = icon();
    const head = srv.head('kb-org-acme');
    env.ARTIFACTS = unreadable(env.ARTIFACTS, ['kb-org-acme'], 1);
    const shown = await call({ action: 'show' }, 'chat-ada');
    assert.equal(shown.error, true);
    assert.match(shown.text, /^kb-org could not be read just now \(An internal error occurred\.\)/);
    const f = stubFetch({ [favicon('acme.example')]: await png() });
    try {
      for (const args of [{ action: 'remove' }, { action: 'set', icon: 'acme.example' }]) {
        // The read fails once: a write right after it would go through.
        env.ARTIFACTS = unreadable(srv.artifacts, ['kb-org-acme'], 1);
        // eslint-disable-next-line no-await-in-loop
        const res = await call(args, 'chat-ada');
        assert.equal(res.error, true, args.action);
        assert.match(res.text, /kb-org could not be read just now .* Nothing was changed\.$/);
      }
    } finally {
      f.restore();
    }
    assert.equal(srv.head('kb-org-acme'), head);
    assert.equal(icon(), was);
  });

  it('moves with a merge where the org kept shows the merged one\'s', async () => {
    const { env, db, icon } = await setup();
    srv.create('kb-org-acme-old');
    db.prepare(`INSERT INTO knowledge_bases (repo, kind, slug, created_at)
      VALUES ('kb-org-acme-old', 'org', 'acme-old', '2026-10-22T00:00:00Z')`).run();
    const bytes = await png();
    const hash = await blobHash(bytes);
    await writeKnowledge(env, 'kb-org-acme-old', [{ path: 'icon.png', bytes }], {
      message: 'icon', by: 'opspile-agent/test', logEntry: '**Update**: icon',
    });
    // The merge filled ACME's icon in with the merged org's, an address of its knowledge base.
    db.prepare('INSERT INTO orgs (slug, icon, updated_at) VALUES (\'acme\', ?, \'2026-10-22T00:00:00Z\')')
      .run(`${ORIGIN}/api/org-icon/acme-old/${hash}`);
    // Not while ACME's knowledge base cannot be read: it may have an icon already.
    const down = { ...env, ARTIFACTS: unreadable(env.ARTIFACTS, ['kb-org-acme']) };
    let wrote = 0;
    const write = async () => {
      wrote += 1;
      return { commit: 'c' };
    };
    assert.deepEqual(await quiet(() => mergeIcon(down, ADA, 'acme-old', 'acme', { write })), { icon: false });
    assert.equal(wrote, 0);
    assert.deepEqual(await quiet(() => mergeIcon(env, ADA, 'acme-old', 'acme')), { icon: true });
    assert.ok(srv.files('kb-org-acme').includes('icon.png'));
    assert.match(srv.show('kb-org-acme', 'log.md'), /\*\*Merge\*\*: the customer's icon of kb-org-acme-old/);
    assert.equal(icon(), `${ORIGIN}/api/org-icon/acme/${hash}`);
    // Once there, or where ACME shows another icon, nothing more is copied.
    assert.deepEqual(await quiet(() => mergeIcon(env, ADA, 'acme-old', 'acme')), { icon: false });
  });
});
