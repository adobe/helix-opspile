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
import { agentToolsExtension } from '../src/agent/tools.js';
import { hunchText } from '../src/agent/hunch.js';
import { hunchesOf, hunchView, listHunches } from '../src/hunches.js';
import { agentScopes, recentSignals } from '../src/signals.js';
import { signalRelevance } from '../src/signalrelevance.js';
import { d1 } from './d1.js';

const key = 'slack:T:C:1';
const other = 'slack:T:D:1';
const target = { key, org: 'shop', team: 'ops' };
const stamp = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
const url = (id) => `https://status.example/${id}`;
const ref = (id, path) => ({ path, kind: 'rss', url: url(id) });

function world() {
  const DB = d1({ teams: [{ slug: 'ops', name: 'Ops' }, { slug: 'admin', name: 'Admin' }] });
  const SIGNALS = d1({ migrations: new URL('../signals/migrations/', import.meta.url) });
  const sql = DB.sqlite;
  for (const [thread, org, channel] of [[key, 'shop', 'C'], [other, 'other', 'D']]) {
    sql.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
      path, root_at, last_at, any_at, messages, updated_at)
      VALUES (?, 'slack','T',?,'1',?,'ops','channel','a',?,?,?,1,?)`)
      .run(thread, channel, org, stamp(15), stamp(2), stamp(2), stamp(2));
  }
  const kb = (kind, slug, refs) => {
    const repo = `kb-${kind}-${slug}`;
    sql.prepare('INSERT INTO knowledge_bases (repo, kind, slug, created_at) VALUES (?,?,?,?)')
      .run(repo, kind, slug, stamp(1));
    sql.prepare(`INSERT INTO kb_signal_index (repo, version, checked_at, head, refs)
      VALUES (?,1,?,'head',?)`).run(repo, stamp(1), JSON.stringify(refs));
  };
  kb('team', 'admin', [ref('edge', 'products/vendor/edge.md'), ref('cloud', 'products/vendor/cloud.md'),
    ref('restricted', 'products/vendor/edge.md')]);
  kb('team', 'ops', [ref('topic', 'product-areas/delivery.md'), ref('othertech', 'products/vendor/other.md')]);
  kb('org', 'shop', [ref('site', 'sites/main.md')]);
  kb('org', 'other', [ref('unrelated', 'sites/main.md')]);
  sql.prepare(`INSERT INTO kb_concepts (repo,path,hash,title,aliases)
    VALUES ('kb-org-shop','sites/main.md','blob','Main site','www.example.org, main.example.org')`).run();
  sql.prepare(`INSERT INTO thread_tech (thread,tech,p) VALUES (?, 'vendor/edge/cache',1),
    (?, 'vendor/other',1)`).run(key, other);
  sql.prepare('INSERT INTO thread_areas (thread,area,p) VALUES (?, \'delivery/purges\',1)').run(key);
  sql.prepare(`INSERT INTO facts (thread,source,field,value) VALUES (?, 'rule','url','https://www.example.org/news'),
    (?, 'rule','site','vendor/main')`).run(key, other);
  sql.exec(`INSERT INTO tech_moves (team, old, tech) VALUES ('ops','oldcloud','vendor/cloud');
    INSERT INTO org_stacks (org,parts,updated_at) VALUES
      ('shop','[{"name":"internal detail","tech":"oldcloud"}]','now')`);
  const ids = ['restricted', 'unrelated', 'othertech', 'noise', 'cloud', 'topic', 'edge', 'site'];
  for (const [i, id] of ids.entries()) {
    const scope = id === 'restricted' ? 'org:other' : 'team:admin';
    SIGNALS.sqlite.prepare(`INSERT INTO sources (id,scope,kind,name,url,created_at,updated_at)
      VALUES (?,?,'rss',?,?,?,?)`).run(id, scope, id, url(id), stamp(30), stamp(30));
    SIGNALS.sqlite.prepare(`INSERT INTO items (source,ref,grp,at,kind,title,seen_at)
      VALUES (?,'event','event',?,'post',?,?)`).run(id, stamp(5 + i), `Update ${id}`, stamp(1));
  }
  return { DB, SIGNALS };
}

function hunch() {
  const event = (source, scope = 'team:admin') => ({
    source, source_kind: 'rss', source_name: source, scope, kind: 'post', start: stamp(5), title: `Update ${source}`,
  });
  return {
    id: 'h_example',
    status: 'confirmed',
    orgs: 2,
    first_at: stamp(10),
    last_at: stamp(2),
    members: [{ entry: key, p: 1 }, { entry: other, p: 1 }],
    signals: JSON.stringify([event('restricted', 'org:other'), event('othertech'),
      ...Array.from({ length: 10 }, (_, i) => event(`news${i}`)), event('site'), event('edge')]),
  };
}

describe('which visible signals are relevant', () => {
  it('matches the site, a product through its feature, a topic and a moved stack technology', async () => {
    const e = world();
    const scopes = await agentScopes(e, target);
    const matches = await signalRelevance(e, { target, scopes });
    const read = (options) => recentSignals(e, { matches, scopes, ...options });
    const result = await read({ query: 'Update', limit: 4 });
    assert.deepEqual(result.rows.map((r) => [r.source_name, r.why]), [
      ['site', 'thread site'], ['edge', 'thread product'], ['topic', 'product area'], ['cloud', 'customer stack'],
    ]);
    assert.equal((await read({ query: 'update cloud', limit: 1 })).rows[0].source_name, 'cloud');
    assert.equal((await read({ query: 'no-match' })).rows.length, 0);
    assert.deepEqual([...matches.keys()].sort(), ['cloud', 'edge', 'site', 'topic']);
    matches.set('restricted', { score: 100, why: 'hidden' });
    assert.doesNotMatch(JSON.stringify(await read({})), /restricted|hidden|internal detail|main.example/);
    assert.equal((await recentSignals(e, { scopes, limit: 1 })).rows[0].source_name, 'unrelated');
  });

  it('promotes ongoing and overlapping events, not stale or future matches, before the limit', async () => {
    const e = world();
    const now = new Date();
    const set = (source, minutes, end, kind = 'incident') => {
      e.SIGNALS.sqlite.prepare('UPDATE items SET at=?, ends_at=?, kind=? WHERE source=?')
        .run(stamp(minutes), end == null ? null : stamp(end), kind, source);
    };
    set('site', 120, 16);
    set('edge', 90, 12);
    set('topic', -30, null, 'post');
    set('cloud', 180, null);
    const scopes = await agentScopes(e, target);
    const matches = await signalRelevance(e, { target, scopes });
    const read = (limit) => recentSignals(e, {
      matches, now, scopes, limit,
    });
    assert.deepEqual((await read(3)).rows.map((r) => r.source_name), ['edge', 'cloud', 'unrelated']);
    const { rows } = await read(20);
    assert.equal(rows.at(-1).source_name, 'topic');
    assert.deepEqual(rows.filter((r) => r.why).map((r) => r.why), ['thread product', 'customer stack']);
    assert.equal((await recentSignals(e, { now, scopes })).rows[0].source_name, 'topic');
    set('edge', 1, 0.5, 'maintenance');
    set('cloud', 1500, null, 'post');
    assert.equal((await read(1)).rows[0].source_name, 'edge'); // still in plain time order
    assert.equal((await read(20)).rows.some((r) => r.why), false);
    const kb = await signalRelevance(e, { target: { org: 'shop' }, scopes });
    const result = await recentSignals(e, { matches: kb, now, scopes });
    assert.equal(result.rows.some((r) => r.why), false);
  });

  it('does not join the gap between two windows for the same product', async () => {
    const e = world();
    e.DB.sqlite.prepare('UPDATE threads SET root_at=?, last_at=? WHERE thread=?')
      .run(stamp(120), stamp(90), other);
    e.DB.sqlite.prepare('UPDATE thread_tech SET tech=? WHERE thread=?').run('vendor/edge', other);
    const matches = await signalRelevance(e, { threads: [key, other] });
    const read = async (end) => {
      e.SIGNALS.sqlite.prepare('UPDATE items SET kind=?, at=?, ends_at=? WHERE source=?')
        .run('incident', stamp(80), stamp(end), 'edge');
      return (await recentSignals(e, { query: 'edge', matches })).rows[0].why;
    };
    assert.equal(await read(60), null);
    assert.equal(await read(10), 'thread product');
  });

  it('checks the window of matching visible evidence for hunches too', async () => {
    const e = world();
    const h = hunch();
    const events = JSON.parse(h.signals);
    const site = events.find((s) => s.source === 'site');
    const edge = events.find((s) => s.source === 'edge');
    Object.assign(site, { kind: 'incident', start: stamp(90), ends_at: stamp(16) });
    Object.assign(edge, { kind: 'incident', start: stamp(90), ends_at: stamp(14) });
    e.DB.sqlite.prepare('UPDATE threads SET root_at=? WHERE thread=?').run(stamp(120), other);
    const scopes = await agentScopes(e, target);
    const run = () => hunchView(e, { ...h, signals: JSON.stringify(events) }, () => true, {
      internal: true, scopes,
    });
    const view = await run();
    assert.equal(view.signals.find((s) => s.source === 'edge').why, 'thread product');
    assert.equal(view.signals.some((s) => s.source === 'site'), false);
    Object.assign(site, { start: stamp(-30), ends_at: null });
    assert.equal((await run()).signals.some((s) => s.source === 'site'), false);
    site.start = stamp(90);
    assert.equal((await run()).signals[0].source, 'site');
  });

  it('keeps agent SQL literal and adds a reason only to the default tool results', async () => {
    const env = world();
    const tool = agentToolsExtension({ env, hasThread: true, target: async () => target }, ['hunches'])
      .tools.find((t) => t.name === 'query_signals');
    const run = async (args) => (await tool.execute(args, {})).output[0].text;
    const normal = await run({});
    assert.match(normal, /thread product/);
    assert.ok(normal.indexOf('Update site') < normal.indexOf('Update noise'));
    assert.doesNotMatch(normal, /restricted|internal detail|www.example.org/);
    const sql = await run({ sql: 'SELECT title FROM signals ORDER BY at DESC LIMIT 1' });
    assert.match(sql, /Update unrelated/);
    assert.doesNotMatch(sql, /Update site|thread product|restricted/);
  });

  it('puts future posts last for agents even with no matches or a failed relevance read', async () => {
    const env = world();
    const scopes = await agentScopes(env, target);
    env.SIGNALS.sqlite.prepare('UPDATE items SET at=? WHERE source=?').run(stamp(-60), 'topic');
    const read = { scopes, query: 'Update', limit: 1 };
    // Plain recent reads (MCP) keep literal time order. Agent ordering applies before LIMIT.
    assert.equal((await recentSignals(env, read)).rows[0].source_name, 'topic');
    const result = await recentSignals(env, { ...read, matches: new Map() });
    assert.equal(result.rows[0].source_name, 'unrelated');
    const tool = agentToolsExtension({ env, hasThread: true, target: async () => target }, ['hunches'])
      .tools.find((t) => t.name === 'query_signals');
    const run = async (args) => (await tool.execute(args, {})).output[0].text;
    env.DB.sqlite.exec('DELETE FROM kb_signal_index');
    const check = (text) => {
      assert.ok(text.includes('Update topic'));
      assert.ok(text.indexOf('Update noise') >= 0 && text.indexOf('Update noise') < text.indexOf('Update topic'));
      assert.doesNotMatch(text, /restricted|thread product/);
    };
    check(await run({ query: 'Update' }));
    env.DB.sqlite.exec('DROP VIEW kb_signal_refs');
    check(await run({}));
    assert.match(await run({ sql: 'SELECT title FROM signals ORDER BY at DESC LIMIT 1' }), /Update topic/);
  });

  it('maps Product Areas to confirmed topics without relying on filenames or crossing scopes', async () => {
    const e = world();
    const db = e.DB.sqlite;
    const scopes = await agentScopes(e, target);
    const matches = () => signalRelevance(e, { target, scopes });
    const mapped = (id, name) => ({ ...ref(id, `product-areas/${name}.md`), topics: ['delivery'] });
    const set = db.prepare('UPDATE kb_signal_index SET refs=? WHERE repo=?');
    set.run(JSON.stringify([mapped('topic', 'service')]), 'kb-team-ops');
    set.run(JSON.stringify([mapped('unrelated', 'vendor')]), 'kb-org-other');
    db.exec(`INSERT INTO areas (team,id,name,what,path)
      VALUES ('ops','delivery','Delivery','Delivery issues','areas/delivery.md')`);
    const found = await matches();
    assert.equal(found.get('topic').why, 'product area');
    assert.equal(found.has('unrelated'), false);
    db.exec("UPDATE thread_areas SET area='delivery-x'");
    assert.equal((await matches()).has('topic'), false);
    db.exec("UPDATE thread_areas SET area='delivery'");
    assert.equal((await matches()).has('topic'), true);
    db.exec("UPDATE thread_areas SET area='delivery/purges'; UPDATE areas SET status='draft'");
    assert.equal((await matches()).has('topic'), false);
    db.exec("UPDATE areas SET status='confirmed', enabled=0");
    assert.equal((await matches()).has('topic'), false);
    const override = { ...mapped('topic', 'delivery'), topics: ['missing'] };
    set.run(JSON.stringify([override]), 'kb-team-ops');
    assert.equal((await matches()).has('topic'), false, 'no fallback to the page path');
  });

  it('does not use a different org, a similarly named topic, or an individual customer stack', async () => {
    const e = world();
    const scopes = await agentScopes(e, target);
    e.DB.sqlite.exec(`UPDATE thread_areas SET area = 'delivery-x/purges';
      UPDATE facts SET value = 'https://www.example.org.attacker.example' WHERE field = 'url'`);
    const matches = await signalRelevance(e, { target, scopes });
    assert.deepEqual([...matches.keys()].sort(), ['cloud', 'edge']);
    const cust = await signalRelevance(e, { target: { org: 'shop' }, scopes });
    assert.equal(cust.get('site').why, 'customer site');
    assert.equal(cust.get('cloud').why, 'customer stack');
    assert.equal(cust.has('unrelated'), false);
    const individual = { ...target, individual: true };
    assert.equal((await signalRelevance(e, { scopes, target: individual })).size, 0);
    e.DB.sqlite.exec(`INSERT INTO channel_audiences (source,tenant,channel_id,audience,seq,at)
      VALUES ('slack','T','C','individual',1,'now')`);
    assert.equal((await signalRelevance(e, { target, scopes })).size, 0);
  });

  it('ranks before the ten-item cutoff, after scope and member filtering, without storing a viewer’s order', async () => {
    const e = world();
    const h = hunch();
    const scopes = await agentScopes(e, target);
    const only = (k) => k === key;
    const view = await hunchView(e, h, only, { internal: true, scopes });
    assert.equal(view.signals.length, 10);
    assert.deepEqual(view.signals.slice(0, 2).map((s) => s.source), ['site', 'edge']);
    assert.equal(view.signals.find((s) => s.source === 'othertech').why, undefined);
    assert.equal(view.signals.some((s) => s.source === 'restricted'), false);
    assert.match(await hunchText(e, target, view), /\[thread site\]/);
    const all = await hunchView(e, h, () => true, { internal: true, scopes });
    assert.ok(all.signals.find((s) => s.source === 'othertech').why);
    const forAgent = await hunchView(e, h, () => true, { internal: true, scopes, target });
    assert.equal(forAgent.signals.find((s) => s.source === 'othertech').why, undefined);
    h.members[0].dismissed_at = stamp(1);
    const dismissed = await hunchView(e, h, only, { internal: true, scopes });
    assert.equal(dismissed.signals[0].source, 'othertech');
    assert.doesNotMatch(h.signals, /why/);
    assert.equal((await hunchView(e, h, only)).signals, undefined);
    const alerts = await hunchView(e, { ...h, alerts: 1 }, only, { internal: true, scopes });
    assert.equal(alerts.signals.length, 13);
    assert.equal(alerts.signals[0].source, 'othertech');
  });

  it('shares one relevance lookup per thread menu and skips dismissed members', async () => {
    const e = world();
    const h = hunch();
    const at = stamp(5);
    for (const id of ['one', 'two', 'three']) {
      e.DB.sqlite.prepare(`INSERT INTO hunches (id,via,status,p,asked_members,central,first_at,last_at,
        orgs,created_at,updated_at,signals) VALUES (?,'burst','open',1,1,?,?,?,1,?,?,?)`)
        .run(id, key, at, at, at, at, h.signals);
      e.DB.sqlite.prepare(`INSERT INTO hunch_threads (hunch,entry,org,hub,score,p,asked_at,added_at,dismissed_at)
        VALUES (?,?,'shop',0,1,1,?,?,?)`).run(id, key, at, at, id === 'three' ? at : null);
    }
    let reads = 0;
    const { prepare } = e.SIGNALS;
    e.SIGNALS.prepare = (sql) => {
      reads += 1;
      return prepare(sql);
    };
    const menu = await hunchesOf(e, [key], () => true, { internal: true });
    assert.equal(reads, 1);
    assert.equal(menu.filter((v) => v.signals[0].why === 'thread site').length, 2);
    assert.equal(menu.find((v) => v.id === 'three').signals[0].why, undefined);
    await hunchesOf(e, [key], () => false, { internal: true });
    assert.equal(reads, 1, 'no ranking reads when the entry is hidden');
  });

  it('ranks member-only hunches without reusing the anchor’s evidence or a hidden member', async () => {
    const e = world();
    const at = stamp(5);
    const merged = 'slack:T:C:2';
    e.DB.sqlite.prepare(`INSERT INTO threads (thread, logical_thread, source, tenant, channel_id,
      root_id, org, team, kind, path, root_at, last_at, any_at, messages, updated_at)
      VALUES (?,?,'slack','T','C','2','shop','ops','channel','b',?,?,?,1,?)`)
      .run(merged, key, at, at, at, at);
    e.DB.sqlite.prepare('INSERT INTO thread_tech (thread,tech,p) VALUES (?, \'vendor/other\',1)')
      .run(merged);
    for (const [id, member] of [['anchor', key], ['first', merged], ['second', merged]]) {
      e.DB.sqlite.prepare(`INSERT INTO hunches (id,via,status,p,asked_members,central,first_at,last_at,
        orgs,created_at,updated_at,signals) VALUES (?,'burst','open',1,1,?,?,?,1,?,?,?)`)
        .run(id, member, at, at, at, at, hunch().signals);
      e.DB.sqlite.prepare(`INSERT INTO hunch_threads (hunch,entry,org,hub,score,p,asked_at,added_at)
        VALUES (?,?,'shop',0,1,1,?,?)`).run(id, member, at, at);
    }
    let reads = 0;
    const { prepare } = e.SIGNALS;
    e.SIGNALS.prepare = (sql) => {
      reads += 1;
      return prepare(sql);
    };
    const menu = async (canSee) => {
      const views = await hunchesOf(e, [key, merged], canSee, { internal: true });
      return Object.fromEntries(views.map((v) => [v.id, v.signals[0].why]));
    };
    assert.deepEqual(await menu(() => true), {
      anchor: 'thread site', first: 'thread product', second: 'thread product',
    });
    assert.equal(reads, 2, 'one lookup per distinct visible member, not per hunch');
    assert.deepEqual(await menu((k) => k === key), {
      anchor: 'thread site', first: undefined, second: undefined,
    });
    assert.equal(reads, 3, 'the hidden member does not cause another lookup');
  });

  it('filters list results too and falls back to time order on ranking failures', async () => {
    const e = world();
    const h = hunch();
    const scopes = await agentScopes(e, target);
    e.DB.sqlite.prepare(`INSERT INTO hunches (id,via,status,p,asked_members,central,first_at,last_at,
      orgs,created_at,updated_at,signals) VALUES (?,'burst','open',1,1,?,?,?,1,?,?,?)`)
      .run(h.id, key, stamp(15), stamp(2), stamp(15), stamp(2), h.signals);
    e.DB.sqlite.prepare(`INSERT INTO hunch_threads (hunch,entry,org,hub,score,p,asked_at,added_at)
      VALUES (?,?,'shop',0,1,1,?,?)`).run(h.id, key, stamp(15), stamp(15));
    const [one] = await listHunches(e, () => true, { internal: true, scopes });
    assert.equal(one.signals.length, 10);
    assert.equal(one.signals[0].source, 'othertech');
    const down = {
      ...e,
      SIGNALS: {
        prepare: () => {
          throw new Error('offline');
        },
      },
    };
    const view = await hunchView(down, h, () => true, { internal: true, scopes });
    assert.deepEqual(view.signals, one.signals);
  });
});
