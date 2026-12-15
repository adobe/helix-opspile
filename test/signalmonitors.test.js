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
import { api } from '../src/api.js';
import { opspileExtension } from '../src/agent/tools.js';
import { readText } from '../src/agent/repos.js';
import { conceptSignals, syncSignalRefs } from '../src/signalrefs.js';
import { GRACE_MS, MAX_MONITORS, reconcileMonitors } from '../src/signalmonitors.js';
import {
  addSource, listSources, pollSignals, querySignals, removeSource, setEnabled,
} from '../src/signals.js';
import { d1 } from './d1.js';
import { fakeRepo } from './fakes.js';
import { gitServer, hasGit } from './git-server.js';

const real = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = real;
});
const NOW = new Date('2026-11-21T12:00:00Z');
const later = (ms) => new Date(NOW.getTime() + ms);
const repo = 'kb-team-ops';
const path = 'product-areas/edge.md';
const url = 'https://status.example/feed';
const page = (monitor = true, feed = url) => `---
type: Product Area
title: Edge
signals:
  - kind: rss
    url: ${feed}
    monitor: ${monitor}
---

Delivery.
`;
const good = () => new Response(`<feed><entry><id>event</id><title>Example</title>
  <updated>${NOW.toISOString()}</updated></entry></feed>`, { headers: { etag: 'new' } });

function world(files = {}) {
  const DB = d1({
    teams: [{ slug: 'ops', name: 'Ops' }, { slug: 'admin', name: 'Admin' }],
    people: [{
      id: 1, name: 'Manager', email: 'manager@staff.example', teams: ['ops'],
    }],
  });
  DB.sqlite.exec(`UPDATE team_members SET role = 'manager' WHERE person = 1;
    INSERT INTO knowledge_bases (repo, kind, slug, created_at) VALUES
    ('kb-team-ops', 'team', 'ops', 'now'), ('kb-team-admin', 'team', 'admin', 'now')`);
  const SIGNALS = d1({ migrations: new URL('../signals/migrations/', import.meta.url) });
  return { DB, SIGNALS, ARTIFACTS: { get: async (name) => fakeRepo(files[name] || {}) } };
}

const view = (role) => ({ id: 1, teams: [{ slug: 'ops', role }], email: 'manager@staff.example' });
const manual = (env, scope) => addSource(env, view('manager'), { scope, kind: 'rss', url });
const run = async (e, now = NOW) => {
  await syncSignalRefs(e);
  return reconcileMonitors(e, now);
};

describe('explicit KB monitors', () => {
  it('checks actual edits, including deletes, and the KB chat author’s current role', { skip: !hasGit() }, async () => {
    const srv = await gitServer();
    try {
      srv.create(repo);
      const e = { ...world(), ARTIFACTS: srv.artifacts };
      const edit = (role, data, method = 'PUT') => {
        const u = new URL('https://inbox.example/api/kb/file');
        const body = JSON.stringify({ repo, path, ...data });
        return api(new Request(u, { method, body }), e, u, { viewer: view(role) });
      };
      assert.equal((await edit('member', { content: page(), monitorActor: { me: view('manager') } })).status, 403);
      const agent = (chat) => opspileExtension({
        env: e,
        name: 'kb:ops:',
        hasThread: false,
        target: async () => ({ team: 'ops' }),
        chatOf: async () => chat,
      }).tools.find((t) => t.name === 'kb_write');
      const write = async (chat) => (await agent(chat).execute({
        kb: 'team', changes: [{ path, content: page() }], message: 'Monitor delivery',
      }, { conversationId: 'test' })).output[0].text;
      const chat = {
        write: true, repo, person: 1, by: 'Manager',
      };
      assert.match(await write(null), /Only a signal manager/);
      assert.match(await write({ ...chat, repo: 'kb-team-admin' }), /Only a signal manager/);
      e.DB.sqlite.exec("UPDATE team_members SET role = 'member'");
      assert.match(await write(chat), /Only a signal manager/);
      e.DB.sqlite.exec("UPDATE team_members SET role = 'manager'");
      assert.match(await write(chat), /committed/);
      const saved = await readText(e, repo, path);
      const ordinary = await edit('member', { content: `${page()}More.\n`, base: saved.hash });
      assert.equal(ordinary.status, 200);
      const base = (await readText(e, repo, path)).hash;
      assert.equal((await edit('member', { content: page(false), base })).status, 403);
      assert.equal((await edit('member', {}, 'DELETE')).status, 403);
      assert.equal((await edit('manager', {}, 'DELETE')).status, 200);
    } finally {
      await srv.close();
    }
  });

  it('creates once per URL, preserves manager pause, retires after grace and revives with history', async () => {
    const second = 'product-areas/another.md';
    const files = { [repo]: { [path]: page(), [second]: page() } };
    const e = world(files);
    globalThis.fetch = good;
    assert.equal((await run(e)).created, 1);
    const [first] = await listSources(e);
    assert.deepEqual(first.paths, [second, path]);
    assert.equal((await pollSignals(e, NOW)).polled, 1);
    assert.equal((await removeSource(e, first.id)).status, 409);
    assert.ok((await setEnabled(e, first.id, false)).ok);
    delete files[repo][path];
    await run(e);
    assert.equal((await listSources(e))[0].enabled, false);
    files[repo][second] = page(false);
    await run(e);
    await run(e, later(GRACE_MS - 1));
    assert.equal((await listSources(e))[0].retired, false);
    files[repo][second] = '---\ntype: Product Area\nsignals: [';
    await run(e, later(GRACE_MS));
    assert.equal((await listSources(e))[0].retired, false, 'unknown is not gone');
    delete files[repo][second];
    await run(e, later(GRACE_MS + 1));
    assert.equal((await listSources(e))[0].retired, true);
    files[repo][path] = page();
    await run(e, later(GRACE_MS + 2));
    const [back] = await listSources(e);
    assert.equal(back.id, first.id);
    assert.equal(back.items, 1);
    assert.equal(back.enabled, false);
    assert.equal(back.retired, false);
    assert.ok((await setEnabled(e, first.id, true)).ok);
  });

  it('leaves references, competing scopes and manual feeds alone, including a global reference', async () => {
    const files = { [repo]: { [path]: page(false) }, 'kb-team-admin': { [path]: page(false) } };
    const e = world(files);
    let called = 0;
    globalThis.fetch = async () => {
      called += 1;
      return good();
    };
    await run(e);
    files[repo][path] = page();
    files['kb-team-admin'][path] = page();
    await run(e);
    assert.deepEqual(await listSources(e), []);
    await manual(e, 'team:ops');
    const before = await listSources(e);
    await run(e);
    delete files[repo][path];
    await run(e, later(GRACE_MS * 2));
    assert.deepEqual(await listSources(e), before);
    assert.equal(called, 0);
    assert.ok((await querySignals(e, { sql: 'SELECT * FROM main.monitor_run' })).error);
  });

  it('checks redirects, format and the current declaration and retries a failed probe', async () => {
    const files = { [repo]: { [path]: page() } };
    const e = world(files);
    assert.ok(conceptSignals('team', path, page(true, `${url}?token=hidden`)).error);
    assert.ok(conceptSignals('team', path, page('yes')).error);
    let called = 0;
    globalThis.fetch = async (_, init) => {
      called += 1;
      assert.equal(init.redirect, 'manual');
      return Response.redirect('https://127.0.0.1/');
    };
    assert.equal((await run(e)).invalid, 1);
    assert.equal(called, 1);
    globalThis.fetch = async () => new Response('<html><feed>no</feed></html>');
    assert.equal((await run(e)).invalid, 1);
    globalThis.fetch = async () => {
      files[repo][path] = page(false);
      await syncSignalRefs(e);
      return good();
    };
    assert.equal((await run(e)).skipped, 1);
    assert.deepEqual(await listSources(e), []);
    files[repo][path] = page();
    globalThis.fetch = good;
    assert.equal((await run(e)).created, 1);
  });

  it('fences a late probe after takeover, and rechecks scope and capacity on insertion', async () => {
    const e = world({ [repo]: { [path]: page() } });
    globalThis.fetch = async () => {
      assert.ok((await reconcileMonitors(e, NOW)).busy);
      e.SIGNALS.sqlite.exec("UPDATE monitor_run SET holder = 'next'");
      return good();
    };
    assert.equal((await run(e)).skipped, 1);
    assert.equal(e.SIGNALS.rows('SELECT holder FROM monitor_run')[0].holder, 'next');
    globalThis.fetch = async () => {
      await manual(e, 'org:shop');
      return good();
    };
    assert.equal((await run(e, later(360000))).skipped, 1);
    assert.deepEqual((await listSources(e)).map((s) => s.scope), ['org:shop']);
    e.SIGNALS.sqlite.exec('DELETE FROM sources');
    const insert = e.SIGNALS.sqlite.prepare(`INSERT INTO sources
      (id,scope,kind,name,url,created_at,updated_at,kb_paths) VALUES (?, 'team:ops','rss','X',?,'a','b','[]')`);
    for (let i = 0; i < MAX_MONITORS; i += 1) {
      insert.run(String(i), `${url}/${i}`);
    }
    globalThis.fetch = good;
    assert.equal((await run(e)).created, 0);
  });

  it('fetches a duplicated feed once per poll, not sharing a 304 with a new scope', async () => {
    const e = world();
    await manual(e, 'org:shop');
    await manual(e, 'team:ops');
    e.SIGNALS.sqlite.exec("UPDATE sources SET etag = 'old' WHERE scope = 'org:shop'");
    let calls = 0;
    globalThis.fetch = async (_, init) => {
      calls += 1;
      assert.equal(init.headers['if-none-match'], undefined);
      return good();
    };
    assert.equal((await pollSignals(e, NOW)).polled, 2);
    assert.equal(calls, 1);
    assert.deepEqual((await listSources(e)).map((x) => x.items), [1, 1]);
    globalThis.fetch = async (_, init) => {
      calls += 1;
      assert.equal(init.headers['if-none-match'], 'new');
      return new Response(null, { status: 304 });
    };
    assert.equal((await pollSignals(e, later(20 * 60000))).polled, 2);
    assert.equal(calls, 2);
  });
});
