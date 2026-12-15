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
import { api } from '../src/api.js';
import { syncCatalogs } from '../src/catalogsync.js';
import { changeFollow } from '../src/following.js';
import { uncountedTopics } from '../src/areas.js';
import {
  confirmFollowedDrafts, confirmTopic, KB_IO, RUN_MS, unfollowedDrafts,
} from '../src/topicconfirm.js';
import { d1 } from './d1.js';
import { gitServer, hasGit } from './git-server.js';

// Made-up people and teams only.
const ADMIN = {
  id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['admin'],
};
const LEAD = {
  id: 2, email: 'lee@staff.example', name: 'Lee', staff: 1, teams: ['edge'],
};
const MEMBER = {
  id: 3, email: 'mo@staff.example', name: 'Mo', staff: 1, teams: ['edge'],
};
// Staff on no team: may follow, and may write no knowledge base.
const LONER = {
  id: 4, email: 'lou@staff.example', name: 'Lou', staff: 1, teams: [],
};
const as = (p, role = 'member') => ({ ...p, teams: p.teams.map((slug) => ({ slug, role })) });

async function call(e, me, method, path, body) {
  const url = new URL(`https://opspile.example${path}`);
  const request = new Request(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  const res = await api(request, e, url, { viewer: me });
  return { status: res.status, body: await res.json() };
}

const DRAFT = (title, what) => `---\ntype: Topic\ntitle: ${title}\ndescription: ${what}\nstatus: draft\n---\n\nWhat threads of this topic are about.\n`;

/** Two teams' knowledge bases: the admin team's area cdn, and Edge's drafts under it. */
async function world(srv, drafts = ['purges']) {
  const DB = d1({
    teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge' }],
    people: [ADMIN, LEAD, MEMBER, LONER],
  });
  DB.sqlite.exec(`UPDATE team_members SET role = 'manager' WHERE person = ${LEAD.id}`);
  for (const t of ['admin', 'edge']) {
    srv.create(`kb-team-${t}`);
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
      VALUES ('kb-team-${t}', 'team', '${t}', 'r', '2026-11-20T00:00:00Z')`);
  }
  const e = { DB, ARTIFACTS: srv.artifacts, STAFF_DOMAINS: 'staff.example' };
  srv.commitElsewhere('kb-team-admin', 'areas/cdn.md', '---\ntype: Area\ntitle: CDN\ndescription: caching and delivery\n---\n\nAbout.\n');
  for (const d of drafts) {
    srv.commitElsewhere('kb-team-edge', `areas/cdn/${d}.md`, DRAFT(d, `the topic ${d}`));
  }
  await syncCatalogs(e);
  return e;
}

const statusIn = (e, id) => e.DB.sqlite.prepare('SELECT status, confirmed_by, confirmed_via FROM areas WHERE id = ?').get(id);
const confirms = async (srv, repo) => (await (await srv.artifacts.get(repo)).log({ limit: 50 }))
  .filter((c) => c.message.startsWith('Confirm the topic'));
const follows = (e, target) => e.DB.sqlite.prepare(`SELECT person AS who FROM person_follows_by
  WHERE kind = 'area' AND target = ? UNION ALL SELECT team FROM team_follows_by
  WHERE kind = 'area' AND target = ? ORDER BY 1`).all(target, target).map((r) => String(r.who));

describe('a follow confirms a draft topic', { skip: !hasGit() && 'git is not installed' }, () => {
  it('writes the file as whoever followed, who need not write that knowledge base; an unfollow undoes nothing', async () => {
    const srv = await gitServer();
    try {
      const e = await world(srv);
      assert.ok((await uncountedTopics(e)).has('cdn/purges'));
      // A member of Edge, who changes none of its areas, follows Edge's draft.
      let r = await call(e, as(MEMBER), 'PUT', '/api/follows', { kind: 'area', target: 'cdn/purges' });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.me.area, ['cdn/purges']);
      assert.equal(r.body.confirmed.status, 'confirmed');
      assert.equal(r.body.confirmed.by, MEMBER.email);
      assert.equal(r.body.confirmed.via, 'follow');
      const file = srv.show('kb-team-edge', 'areas/cdn/purges.md');
      assert.match(file, /\nstatus: confirmed\n/);
      assert.match(file, /\nconfirmed: \{ by: mo@staff\.example, at: [^,]+, via: follow \}\n/);
      const [commit] = await confirms(srv, 'kb-team-edge');
      assert.equal(commit.author.name, 'Mo');
      assert.match(commit.message, /^Confirm the topic purges \(cdn\/purges\), followed by Mo$/);
      // Compiled with it: confirmed in D1, in follows' catches from now on, on the page by name.
      assert.deepEqual({ ...statusIn(e, 'cdn/purges') }, { status: 'confirmed', confirmed_by: MEMBER.email, confirmed_via: 'follow' });
      assert.ok(!(await uncountedTopics(e)).has('cdn/purges'));
      r = await call(e, as(MEMBER), 'GET', '/api/topics');
      assert.equal(r.body.areas.find((a) => a.id === 'cdn/purges').confirmed.name, 'Mo');
      // Unfollowed, it stays confirmed.
      r = await call(e, as(MEMBER), 'PUT', '/api/follows', { kind: 'area', target: 'cdn/purges', follow: false });
      assert.equal(r.status, 200);
      assert.equal(r.body.confirmed, undefined);
      assert.match(srv.show('kb-team-edge', 'areas/cdn/purges.md'), /\nstatus: confirmed\n/);
      assert.equal(statusIn(e, 'cdn/purges').status, 'confirmed');
      // A team's follow of a confirmed topic writes nothing.
      const head = srv.head('kb-team-edge');
      r = await call(e, as(LEAD, 'manager'), 'PUT', '/api/follows', { kind: 'area', target: 'cdn/purges', team: 'edge' });
      assert.equal(r.status, 200);
      assert.equal(r.body.confirmed, undefined);
      assert.equal(srv.head('kb-team-edge'), head);
    } finally {
      await srv.close();
    }
  });

  it('a team\'s follow confirms one as who followed for it, in the file the taxonomy picks', async () => {
    const srv = await gitServer();
    try {
      const e = await world(srv);
      // The admin team's file of the same path, a draft too: the one the taxonomy picks.
      srv.commitElsewhere('kb-team-admin', 'areas/cdn/purges.md', DRAFT('Purges', 'purging a cache'));
      await syncCatalogs(e);
      const r = await call(e, as(ADMIN), 'PUT', '/api/follows', { kind: 'area', target: 'cdn/purges', team: 'edge' });
      assert.equal(r.status, 200);
      assert.equal(r.body.confirmed.team, 'admin');
      assert.match(srv.show('kb-team-admin', 'areas/cdn/purges.md'), /confirmed: \{ by: ada@staff\.example, at: [^,]+, via: follow \}/);
      assert.match(srv.show('kb-team-edge', 'areas/cdn/purges.md'), /status: draft/);
      assert.match((await confirms(srv, 'kb-team-admin'))[0].message, /followed by Ada for edge$/);
    } finally {
      await srv.close();
    }
  });

  it('keeps the follow when the write fails (409, unreachable), and the cron confirms it', async () => {
    const srv = await gitServer();
    try {
      const e = await world(srv, ['purges', 'rules']);
      // A 409: someone changes the file between the read and the write (still a draft).
      const racing = {
        read: async (env, repo, path) => {
          const got = await KB_IO.read(env, repo, path);
          srv.commitElsewhere(repo, path, DRAFT('purges', 'purging a CDN cache, renamed'));
          return got;
        },
        write: KB_IO.write,
      };
      const confirm = (env, path, who) => confirmTopic(env, path, who, racing);
      let r = await changeFollow(e, as(LONER), { kind: 'area', target: 'cdn/purges' }, { confirm });
      assert.equal(r.ok, true);
      assert.deepEqual(r.confirmed, {
        path: 'cdn/purges', team: 'edge', status: 'draft', pending: true,
      });
      assert.deepEqual(follows(e, 'cdn/purges'), [String(LONER.id)]);
      // Followed and not confirmed: it catches nothing yet.
      assert.ok((await uncountedTopics(e)).has('cdn/purges'));
      // The knowledge base unreachable.
      const down = {
        read: async () => {
          throw new Error('unreachable');
        },
        write: KB_IO.write,
      };
      r = await changeFollow(e, as(MEMBER), { kind: 'area', target: 'cdn/rules' }, {
        confirm: (env, path, who) => confirmTopic(env, path, who, down),
      });
      assert.equal(r.confirmed.pending, true);
      assert.deepEqual(follows(e, 'cdn/rules'), [String(MEMBER.id)]);
      // A compile in between (the outside commit) keeps both follows.
      await syncCatalogs(e);
      assert.equal(statusIn(e, 'cdn/purges').status, 'draft');
      // The cron confirms each, as its first follower, and a run after it finds nothing.
      assert.deepEqual(await confirmFollowedDrafts(e), { confirmed: ['cdn/purges', 'cdn/rules'], pending: [], waiting: 0 });
      assert.match(srv.show('kb-team-edge', 'areas/cdn/purges.md'), /description: purging a CDN cache, renamed\nstatus: confirmed\nconfirmed: \{ by: lou@staff\.example, at: [^,]+, via: follow \}/);
      assert.match(srv.show('kb-team-edge', 'areas/cdn/rules.md'), /by: mo@staff\.example/);
      assert.equal(statusIn(e, 'cdn/purges').status, 'confirmed');
      assert.deepEqual(await confirmFollowedDrafts(e), { confirmed: [], pending: [], waiting: 0 });
      assert.equal((await confirms(srv, 'kb-team-edge')).length, 2);
    } finally {
      await srv.close();
    }
  });

  it('two tabs following at once make one confirmation commit', async () => {
    const srv = await gitServer();
    try {
      const e = await world(srv);
      const tab = () => call(e, as(MEMBER), 'PUT', '/api/follows', { kind: 'area', target: 'cdn/purges' });
      const cron = () => confirmFollowedDrafts(e);
      const [a, b] = await Promise.all([tab(), tab(), cron()]);
      assert.equal(a.body.confirmed.status, 'confirmed');
      assert.equal(b.body.confirmed.status, 'confirmed');
      assert.equal((await confirms(srv, 'kb-team-edge')).length, 1);
      assert.deepEqual(follows(e, 'cdn/purges'), [String(MEMBER.id)]);
    } finally {
      await srv.close();
    }
  });

  it('the first write to land wins between a follow and a dismissal', async () => {
    const srv = await gitServer();
    try {
      const e = await world(srv, ['purges', 'maybe']);
      // Dismissed first (pushed, D1 not compiled yet): the follow is kept, and writes nothing.
      srv.commitElsewhere('kb-team-edge', 'areas/cdn/maybe.md', DRAFT('maybe', 'maybe').replace('draft', 'dismissed'));
      const head = srv.head('kb-team-edge');
      let r = await call(e, as(MEMBER), 'PUT', '/api/follows', { kind: 'area', target: 'cdn/maybe' });
      assert.equal(r.status, 200);
      assert.equal(r.body.confirmed.status, 'dismissed');
      assert.equal(srv.head('kb-team-edge'), head);
      // Compiled, the cron leaves it be, and nobody follows it again.
      await syncCatalogs(e);
      assert.deepEqual(await confirmFollowedDrafts(e), { confirmed: [], pending: [], waiting: 0 });
      assert.equal((await call(e, as(LONER), 'PUT', '/api/follows', { kind: 'area', target: 'cdn/maybe' })).status, 400);
      // Confirmed first: a dismissal of it is refused (it is retired instead).
      r = await call(e, as(MEMBER), 'PUT', '/api/follows', { kind: 'area', target: 'cdn/purges' });
      assert.equal(r.body.confirmed.status, 'confirmed');
      r = await call(e, as(LEAD, 'manager'), 'PUT', '/api/areas', { team: 'edge', id: 'cdn/purges', status: 'dismissed' });
      assert.equal(r.status, 409);
      assert.match(r.body.error, /retire it/);
      assert.equal((await call(e, as(LEAD, 'manager'), 'PUT', '/api/areas', {
        team: 'edge', id: 'cdn/purges', status: 'retired',
      })).status, 200);
      // Retired: no follow, and the follow before it kept.
      assert.equal((await call(e, as(LONER), 'PUT', '/api/follows', { kind: 'area', target: 'cdn/purges' })).status, 400);
      assert.deepEqual(follows(e, 'cdn/purges'), [String(MEMBER.id)]);
    } finally {
      await srv.close();
    }
  });
});

describe('the cron\'s sweep of the followed drafts', () => {
  it('takes turns, so drafts whose write keeps failing do not starve the others', async () => {
    const e = { DB: d1({ teams: [{ slug: 'edge', name: 'Edge' }], people: [MEMBER] }), ARTIFACTS: {} };
    const paths = ['cdn/a', 'cdn/b', 'cdn/c', 'cdn/d', 'cdn/e'];
    for (const p of paths) {
      e.DB.sqlite.exec(`INSERT INTO areas (team, id, name, what, path, status, parent, depth)
        VALUES ('edge', '${p}', '${p}', '${p}', 'areas/${p}.md', 'draft', 'cdn', 2);
        INSERT INTO person_follows_by (person, kind, target, added_at)
          VALUES (${MEMBER.id}, 'area', '${p}', '2026-12-01T00:00:00Z')`);
    }
    // The first two by id never take the write (their knowledge base refuses it); the others do,
    // and are compiled confirmed at once.
    const stuck = ['areas/cdn/a.md', 'areas/cdn/b.md'];
    const tried = [];
    const io = {
      read: async (env, repo, path) => {
        tried.push(path);
        return { hash: 'h', text: DRAFT('x', 'x') };
      },
      write: async (env, repo, [c]) => {
        if (stuck.includes(c.path)) {
          return { error: 'refused' };
        }
        e.DB.sqlite.prepare("UPDATE areas SET status = 'confirmed' WHERE path = ?").run(c.path);
        return { commit: 'c' };
      },
    };
    const run = (turn) => confirmFollowedDrafts(e, { limit: 2, io, now: turn * RUN_MS + 1000 });
    // Without turns, every run would take a and b: these runs take the next two each time.
    assert.deepEqual(await run(0), { confirmed: [], pending: ['cdn/a', 'cdn/b'], waiting: 3 });
    assert.deepEqual(await run(1), { confirmed: ['cdn/c', 'cdn/d'], pending: [], waiting: 3 });
    // Two stuck ones and e left: the next turn goes on from there, and e is confirmed.
    assert.deepEqual(await run(2), { confirmed: ['cdn/e'], pending: ['cdn/b'], waiting: 1 });
    assert.deepEqual(new Set(tried), new Set(paths.map((p) => `areas/${p}.md`)));
    // The stuck ones stay followed drafts, asked again run after run.
    assert.deepEqual((await run(3)).pending.sort(), ['cdn/a', 'cdn/b']);
  });
});

describe('the cron removes no draft somebody follows', () => {
  it('names the drafts nobody follows, by the path itself', async () => {
    const e = { DB: d1({ teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge' }], people: [MEMBER] }) };
    e.DB.sqlite.exec(`INSERT INTO areas (team, id, name, what, path, status, parent, depth) VALUES
      ('admin', 'cdn', 'CDN', 'CDN', 'areas/cdn.md', 'confirmed', NULL, 1),
      ('edge', 'cdn/mine', 'A', 'a', 'areas/cdn/mine.md', 'draft', 'cdn', 2),
      ('edge', 'cdn/team', 'B', 'b', 'areas/cdn/team.md', 'draft', 'cdn', 2),
      ('edge', 'cdn/under', 'C', 'c', 'areas/cdn/under.md', 'draft', 'cdn', 2),
      ('edge', 'cdn/none', 'D', 'd', 'areas/cdn/none.md', 'draft', 'cdn', 2);
      INSERT INTO person_follows_by (person, kind, target, added_at) VALUES
        (${MEMBER.id}, 'area', 'cdn/mine', 'x'), (${MEMBER.id}, 'area', 'cdn', 'x');
      INSERT INTO team_follows_by (team, kind, target, added_at) VALUES ('edge', 'area', 'cdn/team', 'x')`);
    // A follow of the area above keeps no draft; a confirmed topic is no draft to remove.
    assert.deepEqual([...await unfollowedDrafts(e, ['cdn', 'cdn/mine', 'cdn/team', 'cdn/under', 'cdn/none', 'nope'])].sort(), ['cdn/none', 'cdn/under']);
    e.DB.sqlite.exec("DELETE FROM person_follows_by WHERE target = 'cdn/mine'");
    assert.deepEqual([...await unfollowedDrafts(e, ['cdn/mine'])], ['cdn/mine']);
  });
});
