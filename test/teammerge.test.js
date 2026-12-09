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
import { loadRules } from '../src/lookup.js';
import { consume } from '../src/normalizer.js';
import { mergeKnowledge } from '../src/orgmerge.js';
import { classify } from '../src/rules.js';
import { mergeTeams, rewritten } from '../src/teammerge.js';
import { d1 } from './d1.js';
import { fakeBucket, fakeRepo, quiet } from './fakes.js';

// Made-up people, teams, channels and slugs only.
const AT = '2026-10-22T00:00:00Z';
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['admin'],
};
const BO = {
  id: 2, email: 'bo@staff.example', name: 'Bo', staff: 1, teams: ['edge'],
};
const CY = {
  id: 3, email: 'cy@staff.example', name: 'Cy', staff: 1, teams: ['edge', 'platform'],
};
const DEE = {
  id: 4, email: 'dee@staff.example', name: 'Dee', staff: 1, teams: ['platform'],
};
const asMe = (p, role = 'member') => ({ ...p, teams: p.teams.map((slug) => ({ slug, role })) });
const RULES = [
  {
    id: 1, target: 'org', priority: 100, source: null, field: 'name', pattern: '^(?:edge|platform|tpl)-(.+)$', value: '$1',
  },
  {
    id: 2, target: 'team', priority: 100, source: null, field: 'name', pattern: '^edge-', value: 'edge',
  },
  {
    id: 3, target: 'team', priority: 100, source: null, field: 'name', pattern: '^platform-', value: 'platform',
  },
  {
    id: 4, target: 'follow', priority: 100, source: null, field: 'org', pattern: '^globex$', value: 'edge',
  },
];

function env() {
  const queued = [];
  const DB = d1({
    rules: RULES,
    people: [ADA, BO, CY, DEE],
    teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge ops' }, { slug: 'platform', name: 'Platform ops' }],
  });
  const CHANNELS = fakeBucket();
  const db = DB.sqlite;
  const channel = (id, name) => db.prepare(`INSERT INTO channels (source, tenant, channel_id, name,
    fetched_at) VALUES ('slack', 'E1', ?, ?, ?)`).run(id, name, AT);
  const thread = (id, root, org, team, name) => {
    const path = `channels/${org}/${team}/slack-${id}/${root}/`;
    db.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
        kind, channel_name, path, root_at, last_at, any_at, messages, updated_at)
      VALUES (?, 'slack', 'E1', ?, ?, ?, ?, 'channel', ?, ?, ?, ?, ?, 1, ?)`)
      .run(`slack:E1:${id}:${root}`, id, root, org, team, name, path, AT, AT, AT, AT);
    CHANNELS.objects.set(`${path}${root}.md`, { body: '---\nid: "1"\n---\nmessage', options: {} });
  };
  channel('C1', 'edge-acme');
  channel('C2', 'platform-globex');
  channel('C3', 'misc-chat');
  thread('C1', '1.1', 'acme', 'edge', 'edge-acme');
  thread('C2', '2.1', 'globex', 'platform', 'platform-globex');
  thread('C3', '3.1', '_unassigned', '_unassigned', 'misc-chat');
  db.exec(`UPDATE team_members SET role = 'manager' WHERE team = 'edge';
    -- Shared by hand: a channel of neither (it goes along), one of the team kept (it does not).
    INSERT INTO channel_teams (source, channel_id, team, added_by, added_at) VALUES
      ('slack', 'C3', 'edge', 'ada@staff.example', '${AT}'),
      ('slack', 'C2', 'edge', 'ada@staff.example', '${AT}');
    INSERT INTO team_follows (team, tech, added_by, added_at) VALUES
      ('edge', 'fastly', 'bo', '${AT}'), ('edge', 'eds', 'bo', '${AT}'), ('platform', 'fastly', 'dee', '${AT}');
    INSERT INTO mcp_servers (scope, slug, name, url, updated_at) VALUES
      ('team', 'edge', 'tracker', 'https://mcp.example/edge', '${AT}'),
      ('team', 'edge', 'wiki', 'https://mcp.example/wiki', '${AT}'),
      ('team', 'platform', 'tracker', 'https://mcp.example/platform', '${AT}');
    INSERT INTO agent_teams (team, enabled, changed_by, changed_at) VALUES ('edge', 1, 'ada', '${AT}'),
      ('platform', 0, 'ada', '${AT}');
    INSERT INTO tech_stack (team, tech, name, description, enabled, path, changed_at) VALUES
      ('edge', 'fastly', 'Fastly', 'The CDN', 1, 'products/fastly.md', '${AT}');`);
  return {
    queued, DB, CHANNELS, STAFF_DOMAINS: 'staff.example', NORMALIZE: { send: async (body) => queued.push(body) },
  };
}

async function call(e, me, method, path, body) {
  const url = new URL(`https://opspile.example${path}`);
  const request = new Request(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  const res = await api(request, e, url, { viewer: me });
  return { status: res.status, body: await res.json() };
}

async function drain(e) {
  while (e.queued.length) {
    const messages = e.queued.splice(0).map((body) => ({ body, ack() {}, retry() {} }));
    // eslint-disable-next-line no-await-in-loop
    await quiet(() => consume({ messages }, e));
  }
}

describe('merging teams', () => {
  it('points the rules of one team at the other', () => {
    const next = rewritten(RULES, 'edge', 'platform');
    assert.deepEqual(next.map((r) => r.value), ['$1', 'platform', 'platform', 'platform']);
    assert.equal(classify(next, { source: 'slack', name: 'edge-acme' }).team, 'platform');
  });

  it('is the admin team\'s, of two teams that are not the admin team', async () => {
    const e = env();
    const merge = { from: 'edge', into: 'platform', dryRun: true };
    assert.equal((await call(e, asMe(BO, 'manager'), 'POST', '/api/admin/team-merge', merge)).status, 403);
    const admin = asMe(ADA);
    assert.equal((await call(e, admin, 'POST', '/api/admin/team-merge', { ...merge, into: 'admin' })).status, 400);
    assert.equal((await call(e, admin, 'POST', '/api/admin/team-merge', { ...merge, into: 'edge' })).status, 400);
    assert.equal((await call(e, admin, 'POST', '/api/admin/team-merge', { ...merge, into: 'nope' })).status, 404);
  });

  it('moves one team\'s channels, people and setup to the other, and deletes it', async () => {
    const e = env();
    const admin = asMe(ADA);
    let r = await call(e, admin, 'POST', '/api/admin/team-merge', { from: 'edge', into: 'platform', dryRun: true });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.moves.map((m) => [m.channel.channelId, m.to.team]), [['C1', 'platform']]);
    assert.deepEqual(r.body.members, { all: 2, new: 1, managers: 2 });
    assert.equal(r.body.rules, 2);
    assert.deepEqual(r.body.moved, { mcp_servers: 2 });
    assert.deepEqual(r.body.left, []);
    assert.equal(e.DB.rows("SELECT slug FROM teams WHERE slug = 'edge'").length, 1, 'a dry run changes nothing');

    r = await call(e, admin, 'POST', '/api/admin/team-merge', { from: 'edge', into: 'platform' });
    assert.equal(r.status, 200);
    await drain(e);
    assert.deepEqual(e.DB.rows("SELECT team, path FROM threads WHERE channel_id = 'C1'"), [
      { team: 'platform', path: 'channels/acme/platform/slack-C1/1.1/' },
    ]);
    assert.deepEqual(e.DB.rows('SELECT slug FROM teams ORDER BY slug').map((t) => t.slug), ['admin', 'platform']);
    // Its managers manage the other team; who was on both keeps the higher role.
    assert.deepEqual(e.DB.rows("SELECT person, role FROM team_members WHERE team = 'platform' ORDER BY person"), [
      { person: 2, role: 'manager' }, { person: 3, role: 'manager' }, { person: 4, role: 'member' },
    ]);
    // Its rules name the other team; the follow rule shares Globex's channel no more (it is
    // filed under the team that follows it now), and a share by hand of a channel of neither goes
    // along.
    assert.deepEqual((await loadRules(e)).filter((x) => x.target !== 'org').map((x) => [x.id, x.value]), [
      [2, 'platform'], [3, 'platform'], [4, 'platform'],
    ]);
    assert.deepEqual(e.DB.rows('SELECT channel_id, team FROM channel_teams'), [{ channel_id: 'C3', team: 'platform' }]);
    assert.deepEqual(e.DB.rows("SELECT tech FROM team_follows WHERE team = 'platform' ORDER BY tech").map((x) => x.tech), ['eds', 'fastly']);
    // A server of a name the other has goes with the merged team; its own setup goes too.
    assert.deepEqual(e.DB.rows('SELECT slug, name, url FROM mcp_servers ORDER BY slug, name'), [
      { slug: 'platform', name: 'tracker', url: 'https://mcp.example/platform' },
      { slug: 'platform', name: 'wiki', url: 'https://mcp.example/wiki' },
    ]);
    assert.deepEqual(e.DB.rows('SELECT team, enabled FROM agent_teams'), [{ team: 'platform', enabled: 0 }]);
    assert.equal(e.DB.rows("SELECT * FROM tech_stack WHERE team = 'edge'").length, 0);
    assert.equal((await call(e, admin, 'POST', '/api/admin/team-merge', { from: 'edge', into: 'platform' })).status, 404);
  });

  it('refuses while something else would still file a channel under the team', async () => {
    const e = env();
    e.DB.sqlite.exec(`INSERT INTO rules (target, priority, source, field, pattern, value, updated_at)
        VALUES ('team', 50, NULL, 'name', '^tpl-(edge)', '$1', '${AT}');
      INSERT INTO channels (source, tenant, channel_id, name, fetched_at) VALUES ('slack', 'E1', 'C5', 'tpl-edge', '${AT}');
      INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, channel_name, path,
        root_at, last_at, any_at, messages, updated_at) VALUES ('slack:E1:C5:5.1', 'slack', 'E1', 'C5', '5.1',
        'edge', 'edge', 'channel', 'tpl-edge', 'channels/edge/edge/slack-C5/5.1/', '${AT}', '${AT}', '${AT}', 1, '${AT}')`);
    const r = await call(e, asMe(ADA), 'POST', '/api/admin/team-merge', { from: 'edge', into: 'platform', dryRun: true });
    assert.equal(r.status, 409);
    assert.deepEqual(r.body.left.map((c) => [c.channelId, c.threads]), [['C5', 1]]);
    assert.match(r.body.error, /tpl-edge/);
  });

  it('changes nothing when the team it goes into is gone by then (TeamMerge.tla)', async () => {
    const e = env();
    // Another merge takes Platform ops away between this one's check and its batch.
    const applyRules = async (env2, me, { write }) => {
      e.DB.sqlite.exec("DELETE FROM teams WHERE slug = 'platform'");
      await write();
      return new Response('{}');
    };
    const res = await mergeTeams(e, ADA, { from: 'edge', into: 'platform' }, { applyRules });
    assert.equal(res.status, 409);
    assert.deepEqual(e.DB.rows("SELECT person FROM team_members WHERE team = 'edge' ORDER BY person"), [
      { person: 2 }, { person: 3 },
    ]);
    assert.deepEqual(e.DB.rows("SELECT id FROM rules WHERE value = 'edge' ORDER BY id"), [{ id: 2 }, { id: 4 }]);
    assert.equal(e.DB.rows("SELECT slug FROM teams WHERE slug = 'edge'").length, 1);
  });

  it('copies the knowledge base, and its system prompt where the other has none', async () => {
    const DB = d1();
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at, entries) VALUES
      ('kb-team-edge', 'team', 'edge', 'r', '${AT}', 2), ('kb-team-platform', 'team', 'platform', 'r', '${AT}', 1)`);
    const repos = {
      'kb-team-edge': {
        'index.md': 'i', 'systemprompt.md': 'be brief', 'products/fastly.md': 'fastly', 'contacts/bo.md': 'theirs',
      },
      'kb-team-platform': { 'index.md': 'j', 'contacts/bo.md': 'ours' },
    };
    const writes = [];
    const e = { DB, ARTIFACTS: { get: async (name) => fakeRepo(repos[name]) } };
    const res = await mergeKnowledge(e, ADA, 'edge', 'platform', {
      kind: 'team',
      also: ['systemprompt.md'],
      write: async (env2, repo, changes, opts) => {
        writes.push([repo, changes.map((c) => c.path), opts.staff]);
        return { commit: 'c1' };
      },
    });
    assert.deepEqual(res, { copied: 2, kept: ['contacts/bo.md'] });
    assert.deepEqual(writes, [['kb-team-platform', ['systemprompt.md', 'products/fastly.md'], true]]);
  });
});
