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
import { topicCatalog } from '../src/topicsapi.js';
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
const as = (p, role = 'member') => ({ ...p, teams: p.teams.map((slug) => ({ slug, role })) });

async function call(e, me, method, path, body) {
  const url = new URL(`https://opspile.example${path}`);
  const request = new Request(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  const res = await api(request, e, url, { viewer: me });
  return { status: res.status, body: await res.json() };
}

describe('the Topics page', { skip: !hasGit() && 'git is not installed' }, () => {
  it('is every member\'s; the admin team and team managers change the areas', async () => {
    const srv = await gitServer();
    try {
      const DB = d1({
        teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge' }],
        people: [ADMIN, LEAD, MEMBER],
      });
      DB.sqlite.exec(`UPDATE team_members SET role = 'manager' WHERE person = ${LEAD.id}`);
      for (const t of ['admin', 'edge']) {
        srv.create(`kb-team-${t}`);
        DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
          VALUES ('kb-team-${t}', 'team', '${t}', 'r', '2026-11-20T00:00:00Z')`);
      }
      const e = { DB, ARTIFACTS: srv.artifacts, STAFF_DOMAINS: 'staff.example' };
      // Someone on no ops team from SIGNIN_DOMAINS who is not staff does not.
      const outsider = {
        id: 9, email: 'x@partner.example', name: 'X', teams: [],
      };
      assert.equal((await call(e, outsider, 'GET', '/api/topics')).status, 403);
      // Staff on no team do, to find what to follow, and may change nothing.
      const insiders = [{ ...outsider, email: 'x@staff.example' }, { ...outsider, staff: true }];
      for (const seen of await Promise.all(insiders.map((p) => call(e, p, 'GET', '/api/topics')))) {
        assert.equal(seen.status, 200);
        assert.deepEqual(seen.body.may, { areas: [], rebuild: false });
      }
      assert.equal((await call(e, insiders[0], 'POST', '/api/topics')).status, 403);
      // A member sees it, and may change nothing.
      let r = await call(e, as(MEMBER), 'GET', '/api/topics');
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.may, { areas: [], rebuild: false });
      // Every team's name, the member's or not.
      assert.deepEqual(Object.keys(r.body.teams).sort(), ['admin', 'edge']);
      // And the teams each person is on.
      assert.deepEqual(r.body.members[MEMBER.id], ['edge']);
      assert.deepEqual(r.body.areas, []);
      assert.deepEqual(r.body.follows.me, {
        tech: [], org: [], person: [], area: [], account: [], thread: [],
      });
      assert.equal((await call(e, as(MEMBER), 'POST', '/api/areas', {
        team: 'edge', id: 'search', title: 'Site search', what: 'site search',
      })).status, 403);
      assert.equal((await call(e, as(MEMBER), 'POST', '/api/topics')).status, 403);
      // A manager: their team's.
      assert.deepEqual((await call(e, as(LEAD, 'manager'), 'GET', '/api/topics')).body.may.areas, ['edge']);
      assert.equal((await call(e, as(LEAD, 'manager'), 'POST', '/api/areas', {
        team: 'admin', id: 'search', title: 'Site search', what: 'site search',
      })).status, 403);
      r = await call(e, as(LEAD, 'manager'), 'POST', '/api/areas', {
        team: 'edge', id: 'search', title: 'Site search', what: 'site search: ranking and indexing',
      });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.areas.map((a) => [a.team, a.id, a.name, a.enabled]), [['edge', 'search', 'Site search', true]]);
      assert.match(srv.show('kb-team-edge', 'areas/search.md'), /generated: \{ by: human:lee@staff\.example/);
      assert.equal((await call(e, as(LEAD, 'manager'), 'POST', '/api/areas', {
        team: 'edge', id: 'search', title: 'Again', what: 'x',
      })).status, 409);
      // Renamed and turned off: its id stays.
      r = await call(e, as(LEAD, 'manager'), 'PUT', '/api/areas', {
        team: 'edge', id: 'search', title: 'Search', enabled: false,
      });
      assert.deepEqual(r.body.areas.map((a) => [a.id, a.name, a.what, a.enabled]), [['search', 'Search', 'site search: ranking and indexing', false]]);
      // The admin team: any team's.
      assert.deepEqual((await call(e, as(ADMIN), 'GET', '/api/topics')).body.may.areas, ['admin', 'edge']);
      r = await call(e, as(ADMIN), 'DELETE', '/api/areas', { team: 'edge', id: 'search' });
      assert.deepEqual(r.body.areas, []);
      assert.equal((await call(e, as(ADMIN), 'DELETE', '/api/areas', { team: 'edge', id: 'search' })).status, 404);
      assert.equal((await call(e, as(ADMIN), 'POST', '/api/areas', {
        team: 'edge', id: 'Bad Id', title: 'x', what: 'x',
      })).status, 400);
      // A topic map needs the index and Workers AI.
      assert.equal((await call(e, as(ADMIN), 'POST', '/api/topics')).status, 503);
    } finally {
      await srv.close();
    }
  });

  it('changes the topics under an area by path, and their status', async () => {
    const srv = await gitServer();
    try {
      const DB = d1({
        teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge' }],
        people: [ADMIN, LEAD, MEMBER],
      });
      DB.sqlite.exec(`UPDATE team_members SET role = 'manager' WHERE person = ${LEAD.id}`);
      for (const t of ['admin', 'edge']) {
        srv.create(`kb-team-${t}`);
        DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
          VALUES ('kb-team-${t}', 'team', '${t}', 'r', '2026-11-20T00:00:00Z')`);
      }
      const e = { DB, ARTIFACTS: srv.artifacts, STAFF_DOMAINS: 'staff.example' };
      const admin = as(ADMIN);
      assert.equal((await call(e, admin, 'POST', '/api/areas', {
        team: 'admin', id: 'cdn', title: 'Caching and delivery', what: 'caching and delivery',
      })).status, 200);
      // A team's topic under the admin team's area, a draft.
      let r = await call(e, as(LEAD, 'manager'), 'POST', '/api/areas', {
        team: 'edge', id: 'cdn/purges', title: 'Purges', what: 'purging a CDN cache', status: 'draft',
      });
      assert.equal(r.status, 200);
      assert.match(srv.show('kb-team-edge', 'areas/cdn/purges.md'), /^---\ntype: Topic\n[^]*status: draft\n/);
      const tree = (a) => [a.team, a.id, a.parent, a.status, a.orphaned || false];
      assert.deepEqual(r.body.areas.map(tree), [
        ['admin', 'cdn', null, 'confirmed', false], ['edge', 'cdn/purges', 'cdn', 'draft', false],
      ]);
      // One under no team's area is written, and shown as orphaned.
      r = await call(e, admin, 'POST', '/api/areas', {
        team: 'admin', id: 'seo/sitemaps', title: 'Sitemaps', what: 'sitemaps',
      });
      assert.equal(r.body.areas.find((a) => a.id === 'seo/sitemaps').orphaned, true);
      assert.equal((await call(e, admin, 'POST', '/api/areas', {
        team: 'admin', id: 'a/b/c/d', title: 'Deep', what: 'deep',
      })).status, 400);
      assert.equal((await call(e, admin, 'POST', '/api/areas', {
        team: 'admin', id: 'cdn/x', title: 'X', what: 'x', status: 'maybe',
      })).status, 400);
      // Confirmed on the page: who did, and the rest of the file as it was.
      srv.commitElsewhere('kb-team-edge', 'areas/cdn/purges.md', srv.show('kb-team-edge', 'areas/cdn/purges.md')
        .replace('status: draft', 'status: draft\nmoved_from: [cdn/stale]'));
      // A draft's Confirm holds only from the status the page saw (`from`).
      r = await call(e, as(LEAD, 'manager'), 'PUT', '/api/areas', {
        team: 'edge', id: 'cdn/purges', status: 'retired', from: 'confirmed',
      });
      assert.equal(r.status, 409);
      assert.match(r.body.error, /cdn\/purges is draft now, no longer confirmed/);
      assert.equal((await call(e, as(LEAD, 'manager'), 'PUT', '/api/areas', {
        team: 'edge', id: 'cdn/purges', status: 'confirmed', from: 'maybe',
      })).status, 400);
      r = await call(e, as(LEAD, 'manager'), 'PUT', '/api/areas', {
        team: 'edge', id: 'cdn/purges', status: 'confirmed', from: 'draft',
      });
      assert.equal(r.status, 200);
      assert.equal(r.body.already, undefined);
      const file = srv.show('kb-team-edge', 'areas/cdn/purges.md');
      assert.doesNotMatch(file, /status:/);
      assert.match(file, /moved_from: \[cdn\/stale\]/);
      assert.match(file, /confirmed: \{ by: lee@staff\.example, at: [^,]+, via: page \}/);
      assert.deepEqual(r.body.areas.find((a) => a.id === 'cdn/purges').confirmed.by, 'lee@staff.example');
      // Confirmed meanwhile (a follow, another tab): answered as it is, nothing written.
      r = await call(e, admin, 'PUT', '/api/areas', {
        team: 'edge', id: 'cdn/purges', status: 'confirmed', from: 'draft',
      });
      assert.equal(r.status, 200);
      assert.equal(r.body.already, true);
      assert.equal(r.body.commit, null);
      assert.equal(srv.show('kb-team-edge', 'areas/cdn/purges.md'), file);
      // Retired, it names no confirmer any more, in the file or the row.
      r = await call(e, as(LEAD, 'manager'), 'PUT', '/api/areas', {
        team: 'edge', id: 'cdn/purges', status: 'retired',
      });
      assert.equal(r.status, 200);
      assert.doesNotMatch(srv.show('kb-team-edge', 'areas/cdn/purges.md'), /confirmed:/);
      assert.match(srv.show('kb-team-edge', 'areas/cdn/purges.md'), /status: retired\n[^]*moved_from|moved_from[^]*status: retired/);
      assert.equal(r.body.areas.find((a) => a.id === 'cdn/purges').confirmed, undefined);
      // An area with topics under it in the same knowledge base is not deleted before them.
      assert.equal((await call(e, admin, 'POST', '/api/areas', {
        team: 'edge', id: 'cdn', title: 'CDN', what: 'CDN',
      })).status, 200);
      assert.equal((await call(e, admin, 'DELETE', '/api/areas', { team: 'edge', id: 'cdn' })).status, 409);
      assert.equal((await call(e, admin, 'DELETE', '/api/areas', { team: 'edge', id: 'cdn/purges' })).status, 200);
      assert.equal((await call(e, admin, 'DELETE', '/api/areas', { team: 'edge', id: 'cdn' })).status, 200);
    } finally {
      await srv.close();
    }
  });
});

describe('the sidebar\'s catalog (topicCatalog)', () => {
  it('says which products are Adobe\'s and the layer of each, an id from before as it is now', async () => {
    const DB = d1({ teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge' }] });
    DB.sqlite.exec(`DELETE FROM tech_stack;
      INSERT INTO tech_stack (team, tech, name, description, portal, layer) VALUES
        ('admin', 'adobe/sites/editor', 'Editor', 'x', 1, 'content'),
        ('admin', 'adobe/sites', 'Sites', 'x', 0, NULL),
        ('admin', 'cdn-one', 'CDN one', 'x', 0, NULL),
        ('edge', 'cdn-one', 'CDN one', 'x', 0, 'edge'),
        ('edge', 'git', 'Git host', 'x', 0, 'code'),
        ('admin', 'git', 'Git host', 'x', 0, 'other');
      INSERT INTO tech_moves (team, old, tech) VALUES ('admin', 'editor', 'adobe/sites/editor');`);
    const c = await topicCatalog({ DB });
    // The portal's, or one under adobe/; an old id as the one it moved to.
    assert.deepEqual(c.adobe, ['adobe/sites', 'adobe/sites/editor', 'editor']);
    // The admin team's layer first, else another team's.
    assert.deepEqual(c.layer, {
      'adobe/sites/editor': 'content', editor: 'content', 'cdn-one': 'edge', git: 'other',
    });
    assert.deepEqual(c.layers.map((l) => l.id), ['edge', 'site', 'content', 'code', 'commerce', 'martech', 'identity', 'other']);
    assert.equal(c.layers[4].name, 'Commerce and data');
  });
});
