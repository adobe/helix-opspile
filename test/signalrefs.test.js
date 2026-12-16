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
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { api } from '../src/api.js';
import { checkChanges, writeKnowledge } from '../src/agent/kbwrite.js';
import { addSource, agentScopes, querySignals } from '../src/signals.js';
import { FEED_KINDS, pollFeed } from '../src/signalkinds.js';
import {
  conceptSignals, indexSignalRefs, signalDiscovery, syncSignalRefs,
} from '../src/signalrefs.js';
import { d1 } from './d1.js';
import { fakeRepo } from './fakes.js';
import { gitServer, hasGit } from './git-server.js';

const migrations = new URL('../signals/migrations/', import.meta.url);
const product = 'products/vendor/cdn.md';
const area = 'product-areas/publishing.md';
const site = 'sites/main.md';
const team = 'kb-team-ops';
const org = 'kb-org-shop';
const admin = 'kb-team-admin';
const page = (type, signals) => `---
type: ${type}
title: Example
description: An example
signals: ${signals}
---

No subscriptions from links in prose: https://elsewhere.example/feed
`;
const feed = (id) => `https://status.example/${id}`;
const rss = (id) => `[{kind: rss, url: "${feed(id)}"}]`;
const viewer = (slug) => ({
  id: 1, staff: true, email: 'ops@staff.example', teams: [{ slug }],
});

function world(repos) {
  const DB = d1({ teams: [{ slug: 'ops', name: 'Operations' }, { slug: 'admin', name: 'Admin' }] });
  const SIGNALS = d1({ migrations });
  for (const repo of Object.keys(repos)) {
    const [, kind, slug] = repo.split('-');
    DB.sqlite.prepare(`INSERT INTO knowledge_bases (repo, kind, slug, created_at)
      VALUES (?, ?, ?, '2026-01-01')`).run(repo, kind, slug);
  }
  return {
    DB, SIGNALS, ARTIFACTS: { get: async (repo) => fakeRepo(repos[repo]) }, STAFF_DOMAINS: 'staff.example',
  };
}

const refs = (env) => env.DB.rows('SELECT scope, path, kind, url FROM kb_signal_refs ORDER BY path, url');

describe('feed declarations', () => {
  it('reads only the frontmatter, normalizes and deduplicates per path and kind', () => {
    const text = page('Product', `
  - kind: rss
    url: "https://STATUS.EXAMPLE:443/one#updates"
  - { kind: rss, url: https://status.example/one }
  - kind: statuspage
    url: https://status.example/one`);
    assert.deepEqual(conceptSignals('team', product, text).refs, [
      { path: product, kind: 'rss', url: feed('one') },
      { path: product, kind: 'statuspage', url: feed('one') },
    ]);
    assert.deepEqual(conceptSignals('org', area, page('Product Area', '[]')).refs, []);
    const notes = `---\ntype: Site\nsources: ${rss(1)}\n---\nsignals: ${rss(2)}`;
    assert.deepEqual(conceptSignals('org', site, notes).refs, []);
  });

  it('rejects unsafe, malformed, unsupported and misplaced declarations before a push', () => {
    for (const invalid of [
      'rss', '[]\nsignals: []', '[null]', '[{kind: channel, url: https://x.example/}]',
      '[{kind: constructor, url: https://x.example/feed}]', '[{kind: rss, url: http://x.example/}]',
      '[{kind: rss, url: https://x.internal./}]', '[{kind: rss, url: https://127.0.0.1/}]',
      '[{kind: rss, url: https://user:pass@x.example/}]', '[{kind: rss, url: [https://x.example/]}]',
      '[{kind: statuspage, url: https://status.adobe.com/cloud/nope}]',
      '[{kind: rss, url: https://x.example/feed, scope: team:admin}]',
      '[{kind: rss, url: https://x.example/feed, kind: statuspage}]', '[*missing]', '[',
      '[{kind: rss, url: https://x.example/feed}, {kind: bad, url: https://x.example/feed}]',
    ]) {
      const changes = [{ path: site, content: page('Site', invalid) }];
      assert.ok(checkChanges(changes, { staff: true, kind: 'org' }), invalid);
      assert.ok(checkChanges(changes, { kind: 'org' }), invalid);
    }
    for (const [kind, path, type] of [
      ['person', site, 'Site'], ['org', product, 'Product'], ['team', site, 'Site'],
      ['team', product, 'Feature'], ['team', 'areas/help.md', 'Area'],
      ['org', 'reference/read.md', 'Product Area'], ['team', 'products/vendor.md', 'Product'],
    ]) {
      assert.ok(conceptSignals(kind, path, page(type, rss(1))).error);
    }
  });

  it('indexes explicit Product Area topics without multiplying or subscribing to feeds', async () => {
    const content = page('Product Area', `${rss(1)}\nsignal_topics: [cdn, assets/images, cdn]`);
    const e = world({ [org]: { [area]: content }, [team]: { [area]: page('Product Area', rss(2)) } });
    assert.equal((await syncSignalRefs(e)).compiled, 2);
    const rows = e.DB.rows('SELECT topics FROM kb_signal_refs ORDER BY scope');
    assert.deepEqual(rows.map((r) => JSON.parse(r.topics)), [['cdn', 'assets/images'], null]);
    assert.equal((await signalDiscovery(e)).totals.missing, 2);
    assert.equal(e.SIGNALS.rows('SELECT * FROM sources').length, 0);
    assert.deepEqual(conceptSignals('team', area, content).refs, [{
      path: area, kind: 'rss', url: feed(1), topics: ['cdn', 'assets/images'],
    }]);
  });

  it('rejects malformed mappings and mappings on other types before a push', () => {
    for (const ids of ['cdn', '[]', 'null', '[1]', '[{}]', '[a/b/c/d]', '[../name]', '[a, b, c, d, e, f, g, h, i]']) {
      const content = page('Product Area', `${rss(1)}\nsignal_topics: ${ids}`);
      assert.match(checkChanges([{ path: area, content }], { kind: 'team' }), /signal_topics/);
    }
    for (const [kind, path, type] of [['org', site, 'Site'], ['team', product, 'Product']]) {
      const content = page(type, `${rss(1)}\nsignal_topics: [cdn]`);
      assert.match(conceptSignals(kind, path, content).error, /signal_topics/);
    }
  });

  it('adds a connector without changing discovery, URL policy or poll dispatch', async () => {
    const kinds = {
      ...FEED_KINDS,
      releases: {
        label: 'Release notes',
        hint: 'The releases endpoint',
        validate: (url) => (url.endsWith('/releases') ? null : 'expected /releases'),
        poll: async (src) => ({ items: [{ ref: src.url }], etag: 'new' }),
      },
    };
    const text = page('Product', '[{kind: releases, url: https://status.example/releases}]');
    assert.ok(conceptSignals('team', product, text).error);
    const { refs: [ref] } = conceptSignals('team', product, text, kinds);
    assert.equal(ref.kind, 'releases');
    assert.match(conceptSignals('team', product, text.replace('/releases', '/bad'), kinds).error, /Expected/);
    assert.equal((await pollFeed(ref, null, kinds)).items[0].grp, ref.url);
    await assert.rejects(pollFeed({ ...ref, url: 'https://localhost/releases' }, null, kinds), /public/);
    await assert.rejects(pollFeed(ref), /Unknown feed kind/);
  });

  it('upgrades a populated signals DB without deleting items, leases or the uniqueness guard', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(readFileSync(new URL('0001_signals.sql', migrations), 'utf8'));
    db.exec(`INSERT INTO sources (id, scope, kind, name, url, enabled, created_at, updated_at,
        lease, leased_until, etag, modified, cursor, error)
      VALUES ('s', 'team:ops', 'rss', 'Feed', 'https://status.example/', 0, 'a', 'b',
        'held', 'until', 'tag', 'date', 'here', 'problem');
      INSERT INTO items (source, ref, grp, at, kind, seen_at) VALUES ('s','i','i','a','post','b')`);
    const rows = () => db.prepare(`SELECT s.*, i.kind AS item_kind, i.ref, i.grp, i.seen_at
      FROM sources s JOIN items i ON i.source = s.id`).all();
    const before = rows();
    db.exec(readFileSync(new URL('0002_connector_kinds.sql', migrations), 'utf8'));
    assert.deepEqual(rows(), before);
    const insert = db.prepare(`INSERT INTO sources (id, scope, kind, name, url, created_at, updated_at)
      VALUES ('b', 'team:ops', 'releases', 'New', ?, 'a', 'b')`);
    assert.throws(() => insert.run('https://status.example/'), /UNIQUE/);
    insert.run('https://status.example/releases');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    db.exec("DELETE FROM sources WHERE id = 's'");
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM items').get().n, 0);
    db.close();
  });
});

describe('discovering signal references without subscribing', () => {
  it('reports same scope, global, other and missing without changing visibility or polling', async () => {
    const e = world({
      [admin]: { [product]: page('Product', rss(1)) },
      [team]: { [area]: page('Product Area', rss(2)), [product]: page('Product', rss(1)) },
      [org]: { [site]: page('Site', rss(3)), [area]: page('Product Area', rss(4)) },
      'kb-person-private': { [site]: page('Site', rss('private')) },
      'kb-team-gone': { [product]: page('Product', rss('gone')) },
    });
    for (const [scope, id] of [['team:ops', 1], ['team:admin', 2], ['org:shop', 3]]) {
      // eslint-disable-next-line no-await-in-loop
      await addSource(e, viewer('admin'), { kind: 'rss', scope, url: feed(id) });
    }
    e.SIGNALS.sqlite.exec("UPDATE sources SET enabled = 0, etag = 'keep' WHERE scope = 'org:shop'");
    const before = e.SIGNALS.rows('SELECT * FROM sources');
    assert.equal((await syncSignalRefs(e)).compiled, 3);
    const list = new URL('https://inbox.example/api/signals/sources?scope=team:ops');
    const response = await api(new Request(list), e, list, { viewer: viewer('ops') });
    const { kinds } = await response.json();
    assert.deepEqual(Object.keys(kinds), ['channel', ...Object.keys(FEED_KINDS)]);
    for (const [kind, { label, hint }] of Object.entries(FEED_KINDS)) {
      assert.ok(label && hint);
      assert.deepEqual(kinds[kind], { label, hint });
    }
    const url = new URL('https://inbox.example/api/signals/discovery');
    const read = (me) => api(new Request(url), e, url, { viewer: me });
    assert.equal((await read(viewer('ops'))).status, 404);
    assert.equal((await read({
      ...viewer('ops'), staff: false, teams: [], email: 'x@other.example',
    })).status, 404);
    const r = await (await read(viewer('admin'))).json();
    assert.deepEqual(r.totals, {
      own: 2, global: 1, other: 1, missing: 1,
    });
    assert.equal(r.indexed, 3);
    assert.equal(r.total, 3);
    assert.equal(r.feeds, 4);
    assert.equal(r.references.length, 5);
    assert.equal(r.references.find((x) => x.match === 'other').scope, 'team:admin');
    assert.deepEqual(r.issues, []);
    // A team referencing a global feed is not a declaration in the global KB itself.
    assert.deepEqual(r.unreferenced, [{ scope: 'team:admin', kind: 'rss', url: feed(2) }]);
    assert.deepEqual(e.SIGNALS.rows('SELECT * FROM sources'), before);
    const scopes = await agentScopes(e, {
      key: 'thread', team: 'other', org: 'shop', individual: true,
    });
    const actual = await querySignals(e, { scopes, sql: 'SELECT url FROM signal_sources' });
    assert.deepEqual(actual.rows, [{ url: feed(2) }]);
    e.DB.sqlite.exec(`INSERT INTO org_merges (slug, into_slug, merged_at) VALUES ('shop','other','now');
      DELETE FROM teams WHERE slug='ops'`);
    assert.deepEqual(refs(e).map((x) => x.scope), ['team:admin']);
    assert.equal((await signalDiscovery(e)).unreferenced.length, 3);
  });

  it('keeps the last complete snapshot through failures, picks up external changes and deletions', async () => {
    const files = { [product]: page('Product', rss(1)) };
    const e = world({ [team]: files });
    const run = () => indexSignalRefs(e, team);
    assert.equal(await run(), 'compiled');
    const original = refs(e);
    const { get } = e.ARTIFACTS;
    const repo = await get(team);
    e.ARTIFACTS.get = async () => ({ ...repo, readTree: () => assert.fail('unchanged tree') });
    assert.equal(await run(), 'unchanged');
    files[area] = page('Product Area', rss(2));
    for (const issue of ['readBlob', 'readTree']) {
      e.ARTIFACTS.get = async () => ({ ...await get(team), [issue]: async () => null });
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await run(), 'failed');
      assert.deepEqual(refs(e), original);
    }
    e.ARTIFACTS.get = get;
    files[product] = '---\ntype: Product\nsignals: [';
    assert.equal(await run(), 'failed');
    assert.deepEqual(refs(e), original);
    files[product] = page('Product', '[{kind: invalid, url: https://secret.example/}]');
    assert.equal(await run(), 'failed');
    assert.deepEqual(refs(e), original);
    const report = await signalDiscovery(e);
    assert.match(report.issues[0].problem, /Unknown feed kind/);
    assert.doesNotMatch(JSON.stringify(report), /secret/);
    delete files[product];
    assert.equal(await run(), 'compiled');
    assert.deepEqual(refs(e).map((x) => x.url), [feed(2)]);
    delete files[area];
    assert.equal(await run(), 'compiled');
    assert.deepEqual(refs(e), []);
    assert.deepEqual((await signalDiscovery(e)).issues, []);
  });

  it('prevents a late scan from undoing a newer check, even after a revert to the indexed head', async () => {
    const files = { [product]: page('Product', rss(1)) };
    const e = world({ [team]: files });
    await indexSignalRefs(e, team);
    files[product] = page('Product', rss(2));
    const slow = fakeRepo(files);
    const resume = Promise.withResolvers();
    const started = Promise.withResolvers();
    const stale = {
      ...e,
      ARTIFACTS: {
        get: async () => ({
          ...slow,
          readBlob: async (hash) => {
            started.resolve();
            await resume.promise;
            return slow.readBlob(hash);
          },
        }),
      },
    };
    const pending = indexSignalRefs(stale, team);
    await started.promise;
    files[product] = page('Product', rss(1));
    assert.equal(await indexSignalRefs(e, team), 'unchanged');
    resume.resolve();
    assert.equal(await pending, 'superseded');
    assert.deepEqual(refs(e).map((x) => x.url), [feed(1)]);
  });

  it('rotates past broken and empty KBs and never treats a failed first read as indexed', async () => {
    const e = world({ [team]: {}, [org]: {} });
    const { get } = e.ARTIFACTS;
    e.ARTIFACTS.get = async (repo) => {
      if (repo === team) {
        throw new Error('offline');
      }
      return get(repo);
    };
    assert.equal((await syncSignalRefs(e, { limit: 1 })).failed, 1);
    assert.equal((await syncSignalRefs(e, { limit: 1 })).compiled, 1);
    const report = await signalDiscovery(e);
    assert.equal(report.indexed, 1);
    assert.equal(report.issues.length, 1);
    assert.deepEqual(await syncSignalRefs({ ...e, SIGNALS: null }), { skipped: true });
  });

  it('indexes a real KB push and removal immediately', { skip: !hasGit() }, async () => {
    const server = await gitServer();
    try {
      server.create(org);
      const e = { ...world({ [org]: {} }), ARTIFACTS: server.artifacts };
      const opts = { by: 'agent', message: 'Edit site', logEntry: 'Site' };
      const saved = await writeKnowledge(e, org, [{ path: site, content: page('Site', rss(1)) }], opts);
      assert.ok(saved.commit);
      assert.deepEqual(refs(e).map((x) => x.url), [feed(1)]);
      await writeKnowledge(e, org, [{ path: site, delete: true }], opts);
      assert.deepEqual(refs(e), []);
      assert.deepEqual(e.SIGNALS.rows('SELECT * FROM sources'), []);
    } finally {
      await server.close();
    }
  });
});
