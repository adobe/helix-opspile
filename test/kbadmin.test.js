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
import { checkChanges } from '../src/agent/kbwrite.js';
import { asSystemPrompt, systemPromptBody } from '../src/agent/okf.js';
import { agentEnabled } from '../src/agent/enabled.js';
import { api } from '../src/api.js';
import { countEntries } from '../src/kbadmin.js';
import { channelOwner } from '../src/mcpadmin.js';
import { d1 } from './d1.js';
import { fakeRepo, quiet } from './fakes.js';
import { gitServer, hasGit } from './git-server.js';

// Made-up people and slugs only.
const ADMIN = {
  id: 1, email: 'ada@staff.example', name: 'Ada', teams: [{ slug: 'admin' }, { slug: 'helix' }],
};
const MEMBER = {
  id: 2, email: 'bo@staff.example', name: 'Bo', teams: [{ slug: 'helix' }],
};

function call(env, me, method, path, body) {
  const url = new URL(`https://opspile.example${path}`);
  const request = new Request(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  return api(request, env, url, { viewer: me });
}

describe('system prompts', () => {
  it('are concepts of their own type, and only staff write them', () => {
    const text = asSystemPrompt('Always sign as the team.');
    assert.match(text, /^---\ntype: System Prompt\n/);
    assert.equal(asSystemPrompt(text), text);
    assert.equal(systemPromptBody(text), 'Always sign as the team.');
    assert.equal(systemPromptBody('---\ntype: System Prompt\n---\n<!-- a note -->\n\nBe brief.\n'), 'Be brief.');
    const change = [{ path: 'systemprompt.md', content: 'x' }];
    assert.match(checkChanges(change), /maintained by the admin team/);
    assert.equal(checkChanges(change, { staff: true }), null);
    assert.match(checkChanges([{ path: 'systemprompt.md', content: 'x'.repeat(17 * 1024) }], { staff: true }), /at most 16 KB/);
    assert.equal(checkChanges([{ path: 'systemprompt.md', delete: true }], { staff: true }), null);
    // Only a path as it is: none that names a file another way, a delete neither.
    for (const path of ['./systemprompt.md', 'x/../systemprompt.md', 'a//b.md', '', 'a\\b.md']) {
      assert.match(checkChanges([{ path, delete: true }]), /without \.\/, \.\.\/ or \/\//, path);
    }
  });
});

describe('counting entries', () => {
  it('counts every entry of a knowledge base larger than a listing', async () => {
    // More entries than one listing holds (400), at the root and below, as in #178.
    const files = { 'index.md': 'i', 'log.md': 'l', 'systemprompt.md': 's' };
    for (let i = 0; i < 450; i += 1) {
      files[`e${String(i).padStart(3, '0')}.md`] = 'e';
    }
    for (let i = 0; i < 30; i += 1) {
      files[`deep/d${i}/x.md`] = 'x';
      files[`deep/d${i}/index.md`] = 'i';
    }
    const DB = d1();
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at) VALUES
      ('kb-org-big', 'org', 'big', 'r', '2026-10-22T00:00:00Z'),
      ('kb-org-empty', 'org', 'empty', 'r', '2026-10-22T00:00:00Z')`);
    const repos = { 'kb-org-big': files, 'kb-org-empty': {} };
    const env = { DB, ARTIFACTS: { get: async (name) => fakeRepo(repos[name]) } };
    assert.deepEqual(await countEntries(env), { counted: 2, failed: 0 });
    assert.deepEqual(DB.rows('SELECT repo, entries FROM knowledge_bases ORDER BY repo'), [
      { repo: 'kb-org-big', entries: 480 }, { repo: 'kb-org-empty', entries: 0 },
    ]);
  });

  it('leaves a knowledge base uncounted when it cannot be read', async () => {
    const DB = d1();
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at) VALUES
      ('kb-org-broken', 'org', 'broken', 'r', '2026-10-22T00:00:00Z')`);
    const repo = fakeRepo({ 'a/x.md': 'x' });
    repo.readTree = async () => {
      throw new Error('unavailable');
    };
    const env = { DB, ARTIFACTS: { get: async () => repo } };
    assert.deepEqual(await quiet(() => countEntries(env)), { counted: 0, failed: 1 });
    assert.equal(DB.rows('SELECT entries FROM knowledge_bases')[0].entries, null);
  });
});

describe('knowledge-base editor API', { skip: !hasGit() && 'git is not installed' }, () => {
  it('shows the members of every team every knowledge base, read-only', async () => {
    const srv = await gitServer();
    try {
      srv.create('kb-team-helix');
      srv.create('kb-org-acme');
      const DB = d1({ teams: [{ slug: 'helix', name: 'Helix ops' }, { slug: 'edge', name: 'Edge ops' }] });
      DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at) VALUES
        ('kb-org-acme', 'org', 'acme', 'r', '2026-10-22T00:00:00Z'),
        ('kb-team-helix', 'team', 'helix', 'r', '2026-10-22T00:00:00Z'),
        ('kb-team-edge', 'team', 'edge', 'r', '2026-10-22T00:00:00Z')`);
      const env = { DB, ARTIFACTS: srv.artifacts };
      const bases = await (await call(env, MEMBER, 'GET', '/api/kb')).json();
      // Every team's, as every thread agent reads them, and every customer's, whose page they see,
      // their teams owning it or not: written only where they are on its team.
      assert.deepEqual(bases.bases.map((b) => [b.repo, b.may, b.write]), [
        ['kb-team-edge', false, false], ['kb-team-helix', false, true], ['kb-org-acme', false, false],
      ]);
      // Adobe's people on no team read them all too, and write none; someone signed in who is not
      // Adobe's sees none.
      const nobody = {
        ...MEMBER, id: 3, staff: true, teams: [],
      };
      const theirs = await (await call(env, nobody, 'GET', '/api/kb')).json();
      assert.deepEqual(theirs.bases.map((b) => [b.repo, b.may, b.write]), [
        ['kb-team-edge', false, false], ['kb-team-helix', false, false], ['kb-org-acme', false, false],
      ]);
      assert.equal((await call(env, nobody, 'GET', '/api/kb/files?repo=kb-org-acme')).status, 200);
      assert.equal((await call(env, nobody, 'PUT', '/api/kb/file', { repo: 'kb-org-acme', path: 'a.md', content: 'x' })).status, 403);
      const outsider = {
        ...MEMBER, id: 4, email: 'x@partner.example', teams: [],
      };
      assert.deepEqual((await (await call(env, outsider, 'GET', '/api/kb')).json()).bases, []);
      assert.equal((await call(env, outsider, 'GET', '/api/kb/files?repo=kb-org-acme')).status, 404);
      // The editor draws their `.dot` files the same way (503: no renderer here, the page draws).
      assert.equal((await call(env, nobody, 'POST', '/api/diagram', { dot: 'digraph { a }' })).status, 503);
      assert.equal((await call(env, outsider, 'POST', '/api/diagram', { dot: 'digraph { a }' })).status, 403);
      assert.equal((await call(env, MEMBER, 'GET', '/api/kb/files?repo=kb-team-helix')).status, 200);
      assert.equal((await call(env, MEMBER, 'GET', '/api/kb/files?repo=kb-team-edge')).status, 200);
      assert.equal((await call(env, MEMBER, 'PUT', '/api/kb/file', { repo: 'kb-team-edge', path: 'a.md', content: 'x' })).status, 403);
      assert.equal((await call(env, MEMBER, 'GET', '/api/kb/channels?repo=kb-team-helix')).status, 200);
      assert.equal((await call(env, MEMBER, 'GET', '/api/kb/mcp?repo=kb-team-helix')).status, 200);
      assert.equal((await (await call(env, MEMBER, 'GET', '/api/kb/mcp?repo=kb-team-helix')).json()).may, false);
      // A member sees a server's URL bare: no user info, query or fragment, in its errors neither.
      const secret = 'https://u:p@s.example/mcp?token=t0ken#x';
      DB.sqlite.exec(`INSERT INTO mcp_servers (scope, slug, name, url, enabled, updated_at, check_error)
        VALUES ('team', 'helix', 'status', '${secret}', 1, 'x', 'HTTP 401 from ${secret}')`);
      const [seen] = (await (await call(env, MEMBER, 'GET', '/api/kb/mcp?repo=kb-team-helix')).json()).servers;
      assert.deepEqual([seen.url, seen.checkError], ['https://s.example/mcp', 'HTTP 401 from https://s.example/mcp']);
      const [managed] = (await (await call(env, ADMIN, 'GET', '/api/kb/mcp?repo=kb-team-helix')).json()).servers;
      assert.equal(managed.url, secret);
      assert.equal((await call(env, MEMBER, 'GET', '/api/kb/tools?repo=kb-team-helix')).status, 200);
      // A customer's their teams do not own: read, not written.
      for (const path of ['files', 'log', 'channels', 'mcp', 'tools']) {
        // eslint-disable-next-line no-await-in-loop
        assert.equal((await call(env, MEMBER, 'GET', `/api/kb/${path}?repo=kb-org-acme`)).status, 200, path);
      }
      assert.equal((await (await call(env, MEMBER, 'GET', '/api/kb/mcp?repo=kb-org-acme')).json()).may, false);
      assert.equal((await call(env, MEMBER, 'PUT', '/api/kb/file', { repo: 'kb-org-acme', path: 'a.md', content: 'x' })).status, 403);
      assert.equal((await call(env, MEMBER, 'POST', '/api/kb/mcp', { repo: 'kb-org-acme', name: 'x', url: 'https://x.example/mcp' })).status, 403);
      // Its files are theirs to write, as their team's: what is wrong here is the content.
      const own = await call(env, MEMBER, 'PUT', '/api/kb/file', { repo: 'kb-team-helix', path: 'a.md', content: 'x' });
      assert.equal(own.status, 400);
      // But its instructions and its areas, however their path is written: a path is taken as
      // it is, so `./systemprompt.md` is refused rather than checked as another file.
      for (const [method, path] of [['PUT', 'areas/cdn.md'], ['DELETE', 'areas/cdn.md'],
        ['DELETE', 'systemprompt.md']]) {
        // eslint-disable-next-line no-await-in-loop
        const r = await call(env, MEMBER, method, '/api/kb/file', { repo: 'kb-team-helix', path, content: 'x' });
        assert.equal(r.status, 403, `${method} ${path}`);
      }
      for (const path of ['./systemprompt.md', 'a/../systemprompt.md', 'areas//cdn.md', 'a\\b.md', '.']) {
        for (const method of ['PUT', 'DELETE']) {
          // eslint-disable-next-line no-await-in-loop
          const r = await call(env, MEMBER, method, '/api/kb/file', { repo: 'kb-team-helix', path, content: 'x' });
          assert.equal(r.status, 400, `${method} ${path}`);
        }
      }
      // Nothing else changes: its instructions, its agents, tools and servers.
      for (const [path, body] of [
        ['/api/kb/file', { repo: 'kb-team-helix', path: 'systemprompt.md', content: 'x' }],
        ['/api/kb/agent', { team: 'helix', enabled: true }],
        ['/api/kb/tools', { tool: 'computer', team: 'helix', enabled: true }],
        ['/api/kb/mcp', { repo: 'kb-team-helix', name: 'x', url: 'https://x.example/mcp' }],
      ]) {
        // eslint-disable-next-line no-await-in-loop
        assert.equal((await call(env, MEMBER, path === '/api/kb/mcp' ? 'POST' : 'PUT', path, body)).status, 403, path);
      }
      assert.equal((await (await call(env, MEMBER, 'GET', '/api/kb/log?repo=kb-team-helix')).json()).commits.length, 0);
    } finally {
      await srv.close();
    }
  });

  it('shows every team a customer\'s knowledge base, and lets the managers of those that own it change it', async () => {
    const srv = await gitServer();
    try {
      srv.create('kb-org-acme');
      srv.create('kb-org-initech');
      srv.create('kb-org-globex');
      const DB = d1({
        teams: [{ slug: 'helix', name: 'Helix ops' }, { slug: 'edge', name: 'Edge ops' }, { slug: 'cdn', name: 'CDN ops' }],
      });
      // acme: a channel filed under helix, shared with edge. initech: only an ignored channel
      // of helix's. globex: another team's.
      DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at) VALUES
          ('kb-org-acme', 'org', 'acme', 'r', '2026-10-22T00:00:00Z'),
          ('kb-org-initech', 'org', 'initech', 'r', '2026-10-22T00:00:00Z'),
          ('kb-org-globex', 'org', 'globex', 'r', '2026-10-22T00:00:00Z'),
          ('kb-team-helix', 'team', 'helix', 'r', '2026-10-22T00:00:00Z');
        INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, channel_name,
            path, last_at, any_at, updated_at) VALUES
          ('slack:E1:C1:1', 'slack', 'E1', 'C1', '1', 'acme', 'helix', 'channel', 'aem-acme', 'p', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z'),
          ('slack:E1:C2:1', 'slack', 'E1', 'C2', '1', 'initech', 'helix', 'ignore', 'initech-random', 'p', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z'),
          ('slack:E1:C3:1', 'slack', 'E1', 'C3', '1', 'globex', 'cdn', 'channel', 'globex-cdn', 'p', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z');
        INSERT INTO channel_teams (source, channel_id, team, added_at) VALUES ('slack', 'C1', 'edge', 'x');
        INSERT INTO mcp_servers (scope, slug, name, url, enabled, updated_at) VALUES
          ('org', 'acme', 'status', 'https://u:p@s.example/mcp?token=t0ken', 1, 'x')`);
      const env = { DB, ARTIFACTS: srv.artifacts };
      const EDGE = { ...MEMBER, teams: [{ slug: 'edge' }] };
      const HELIX_MANAGER = { ...MEMBER, teams: [{ slug: 'helix', role: 'manager' }] };
      const EDGE_MANAGER = { ...MEMBER, teams: [{ slug: 'edge', role: 'manager' }] };
      const CDN_MANAGER = { ...MEMBER, teams: [{ slug: 'cdn', role: 'manager' }] };
      const put = (me, path, content, base) => call(env, me, 'PUT', '/api/kb/file', {
        repo: 'kb-org-acme', path, content, base,
      });
      const concept = (title) => `---\ntype: Reference\ntitle: ${title}\n---\nBody\n`;
      // Everyone on a team reads every customer's ([repo, may, write]); only the teams that own
      // it write it (acme: helix and edge; initech: no one, its one channel ignored; globex: cdn).
      for (const [me, repos, may] of [
        [MEMBER, [['kb-team-helix', false, true], ['kb-org-acme', false, true], ['kb-org-globex', false, false], ['kb-org-initech', false, false]], false],
        [EDGE, [['kb-team-helix', false, false], ['kb-org-acme', false, true], ['kb-org-globex', false, false], ['kb-org-initech', false, false]], false],
        [HELIX_MANAGER, [['kb-team-helix', true, true], ['kb-org-acme', true, true], ['kb-org-globex', false, false], ['kb-org-initech', false, false]], true],
        [EDGE_MANAGER, [['kb-team-helix', false, false], ['kb-org-acme', true, true], ['kb-org-globex', false, false], ['kb-org-initech', false, false]], true],
        [CDN_MANAGER, [['kb-team-helix', false, false], ['kb-org-acme', false, false], ['kb-org-globex', true, true], ['kb-org-initech', false, false]], false],
      ]) {
        // eslint-disable-next-line no-await-in-loop
        const bases = await (await call(env, me, 'GET', '/api/kb')).json();
        assert.deepEqual(bases.bases.map((b) => [b.repo, b.may, b.write]), repos);
        for (const path of ['files', 'log', 'channels', 'mcp', 'tools']) {
          for (const repo of ['kb-org-acme', 'kb-org-initech', 'kb-org-globex']) {
            // eslint-disable-next-line no-await-in-loop
            assert.equal((await call(env, me, 'GET', `/api/kb/${path}?repo=${repo}`)).status, 200, `${path} ${repo}`);
          }
        }
        // eslint-disable-next-line no-await-in-loop
        const mcp = await (await call(env, me, 'GET', '/api/kb/mcp?repo=kb-org-acme')).json();
        assert.deepEqual([mcp.may, mcp.servers.map((s) => s.url)], [
          may, [may ? 'https://u:p@s.example/mcp?token=t0ken' : 'https://s.example/mcp'],
        ]);
      }

      // The members of its teams write its files, as themselves; its instructions and servers
      // are the managers'.
      for (const me of [MEMBER, EDGE]) {
        for (const [method, path, body] of [
          ['PUT', '/api/kb/file', { repo: 'kb-org-acme', path: 'systemprompt.md', content: 'Be brief.' }],
          ['POST', '/api/kb/mcp', { repo: 'kb-org-acme', name: 'x', url: 'https://x.example/mcp' }],
        ]) {
          // eslint-disable-next-line no-await-in-loop
          assert.equal((await call(env, me, method, path, body)).status, 403, `${method} ${path}`);
        }
      }
      const member = await put(EDGE, 'notes/member.md', concept('A member\'s'));
      assert.equal(member.status, 200);
      assert.equal((await call(env, MEMBER, 'DELETE', '/api/kb/file', {
        repo: 'kb-org-acme', path: 'notes/member.md', base: (await member.json()).hash,
      })).status, 200);
      // The managers of helix (acme's channel is filed under it) and of edge (shared with it)
      // change it, as themselves.
      let res = await put(HELIX_MANAGER, 'sites/www.md', concept('www'));
      assert.equal(res.status, 200);
      res = await put(EDGE_MANAGER, 'sites/www.md', concept('www, again'), (await res.json()).hash);
      assert.equal(res.status, 200);
      res = await call(env, EDGE_MANAGER, 'DELETE', '/api/kb/file', {
        repo: 'kb-org-acme', path: 'sites/www.md', base: (await res.json()).hash,
      });
      assert.equal(res.status, 200);
      const { commits } = await (await call(env, HELIX_MANAGER, 'GET', '/api/kb/log?repo=kb-org-acme')).json();
      assert.deepEqual(commits.map((c) => [c.message, c.author]), [
        ['Delete sites/www.md', 'Bo'], ['Update sites/www.md', 'Bo'], ['Update sites/www.md', 'Bo'],
        ['Delete notes/member.md', 'Bo'], ['Update notes/member.md', 'Bo'],
      ]);
      // Not the managers of a team that does not own the customer, nor through an ignored channel:
      // they read it, and change nothing.
      assert.equal((await put(CDN_MANAGER, 'a.md', concept('A'))).status, 403);
      assert.equal((await call(env, HELIX_MANAGER, 'PUT', '/api/kb/file', {
        repo: 'kb-org-initech', path: 'a.md', content: concept('A'),
      })).status, 403);
      const server = DB.rows("SELECT id FROM mcp_servers WHERE slug = 'acme'")[0].id;
      assert.equal((await call(env, CDN_MANAGER, 'DELETE', '/api/kb/mcp', { id: server })).status, 404);

      // Once the channel is no longer shared with edge, edge no longer owns acme.
      DB.sqlite.exec('DELETE FROM channel_teams');
      const acme = (await (await call(env, EDGE, 'GET', '/api/kb')).json()).bases.find((b) => b.repo === 'kb-org-acme');
      assert.deepEqual([acme.may, acme.write], [false, false]);
      assert.equal((await call(env, EDGE, 'GET', '/api/kb/files?repo=kb-org-acme')).status, 200);
      assert.equal((await put(EDGE, 'a.md', concept('A'))).status, 403);
      assert.equal((await put(EDGE_MANAGER, 'a.md', concept('A'))).status, 403);
      assert.equal((await call(env, EDGE_MANAGER, 'DELETE', '/api/kb/mcp', { id: server })).status, 404);
      // helix's manager still does: deleting the server works.
      assert.equal((await call(env, HELIX_MANAGER, 'DELETE', '/api/kb/mcp', { id: server })).status, 200);
    } finally {
      await srv.close();
    }
  });

  it('lists knowledge bases and files, reads, creates, edits and deletes as the person', async () => {
    const srv = await gitServer();
    try {
      srv.create('kb-team-helix');
      srv.create('kb-org-acme');
      const DB = d1({ teams: [{ slug: 'helix', name: 'Helix ops' }, { slug: 'admin', name: 'Admin' }] });
      DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at) VALUES
        ('kb-org-acme', 'org', 'acme', 'r', '2026-10-22T00:00:00Z'),
        ('kb-team-helix', 'team', 'helix', 'r', '2026-10-22T00:00:00Z')`);
      const env = { DB, ARTIFACTS: srv.artifacts };

      const bases = await (await call(env, ADMIN, 'GET', '/api/kb')).json();
      assert.deepEqual(bases.bases.map((b) => [b.repo, b.name]), [['kb-team-helix', 'Helix ops'], ['kb-org-acme', 'acme']]);
      assert.equal((await call(env, ADMIN, 'GET', '/api/kb/files?repo=kb-team-other')).status, 404);

      let files = await (await call(env, ADMIN, 'GET', '/api/kb/files?repo=kb-team-helix')).json();
      assert.deepEqual([files.files, files.hasSystemPrompt], [[], false]);

      // Create the system prompt; plain text gets its frontmatter.
      let res = await call(env, ADMIN, 'PUT', '/api/kb/file', {
        repo: 'kb-team-helix', path: 'systemprompt.md', content: 'Sign as the team.', message: 'Add agent instructions',
      });
      assert.equal(res.status, 200);
      const created = await res.json();
      assert.equal(created.commit, srv.head('kb-team-helix'));
      files = await (await call(env, ADMIN, 'GET', '/api/kb/files?repo=kb-team-helix')).json();
      assert.deepEqual(files.files.map((f) => f.path), ['index.md', 'log.md', 'systemprompt.md']);
      assert.equal(files.hasSystemPrompt, true);
      const file = await (await call(env, ADMIN, 'GET', '/api/kb/file?repo=kb-team-helix&path=systemprompt.md')).json();
      assert.match(file.text, /type: System Prompt[\s\S]*generated: \{ by: human:ada@staff\.example, at: [^}]+\}[\s\S]*Sign as the team\./);
      assert.equal(file.hash, created.hash);
      // The listing's hashes read its files at once, as the editor fetches them ahead; a hash
      // the repo does not have is left out, and the Artifacts calls show in Server-Timing.
      const missing = '0'.repeat(40);
      const hashes = [...files.files.map((f) => f.hash), missing].join(',');
      res = await call(env, ADMIN, 'GET', `/api/kb/blobs?repo=kb-team-helix&hashes=${hashes}`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('server-timing'), /artifacts;dur=[\d.]+;desc="\d+ calls in \d+ rounds"/);
      const read = (await res.json()).blobs;
      assert.deepEqual(Object.keys(read).sort(), files.files.map((f) => f.hash).sort());
      assert.equal(read[file.hash], file.text);
      assert.equal((await call(env, ADMIN, 'GET', '/api/kb/blobs?repo=kb-team-helix&hashes=nope')).status, 400);
      assert.equal((await call(env, ADMIN, 'GET', `/api/kb/blobs?repo=kb-team-other&hashes=${missing}`)).status, 404);
      assert.match(srv.show('kb-team-helix', 'log.md'), /\*\*Update\*\*: Add agent instructions \(Ada\)/);

      // Creating it again, or saving from an old version, is a conflict that returns the file.
      res = await call(env, ADMIN, 'PUT', '/api/kb/file', { repo: 'kb-team-helix', path: 'systemprompt.md', content: 'x' });
      assert.equal(res.status, 409);
      assert.equal((await res.json()).current.hash, file.hash);
      res = await call(env, ADMIN, 'PUT', '/api/kb/file', {
        repo: 'kb-team-helix', path: 'systemprompt.md', content: file.text.replace('team.', 'ops team.'), base: file.hash,
      });
      assert.equal(res.status, 200);
      res = await call(env, ADMIN, 'PUT', '/api/kb/file', {
        repo: 'kb-team-helix', path: 'systemprompt.md', content: 'y', base: file.hash,
      });
      assert.equal(res.status, 409);

      // Concepts are checked like the agents' writes; generated files are refused.
      res = await call(env, ADMIN, 'PUT', '/api/kb/file', { repo: 'kb-team-helix', path: 'notes/x.md', content: 'no frontmatter' });
      assert.equal(res.status, 400);
      res = await call(env, ADMIN, 'PUT', '/api/kb/file', { repo: 'kb-team-helix', path: 'index.md', content: '---\ntype: X\n---\n' });
      assert.match((await res.json()).error, /automatically/);
      res = await call(env, ADMIN, 'PUT', '/api/kb/file', {
        repo: 'kb-team-helix', path: 'notes/x.md', content: '---\ntype: Reference\ntitle: X\n---\nBody\n',
      });
      const concept = await res.json();
      assert.equal(res.status, 200);
      // Each write counts the entries: not the index, the log or the system prompt.
      const entries = () => DB.rows("SELECT entries FROM knowledge_bases WHERE repo = 'kb-team-helix'")[0].entries;
      assert.equal(entries(), 1);
      // The search's row of it, kept by the write (src/kbindex.js); none of the system prompt.
      assert.deepEqual(DB.rows('SELECT repo, path, hash, type, title, body, embedded FROM kb_concepts'), [{
        repo: 'kb-team-helix', path: 'notes/x.md', hash: concept.hash, type: 'Reference', title: 'X', body: 'Body', embedded: null,
      }]);
      DB.sqlite.exec('UPDATE knowledge_bases SET entries = NULL');
      assert.deepEqual(await countEntries(env), { counted: 2, failed: 0 });
      assert.deepEqual(DB.rows('SELECT repo, entries FROM knowledge_bases ORDER BY repo'), [
        { repo: 'kb-org-acme', entries: 0 }, { repo: 'kb-team-helix', entries: 1 },
      ]);
      res = await call(env, ADMIN, 'DELETE', '/api/kb/file', { repo: 'kb-team-helix', path: 'notes/x.md', base: concept.hash });
      assert.equal(res.status, 200);
      assert.deepEqual(srv.files('kb-team-helix'), ['index.md', 'log.md', 'systemprompt.md']);
      assert.equal(entries(), 0);
      assert.deepEqual(DB.rows('SELECT path FROM kb_concepts'), []);

      const { commits } = await (await call(env, ADMIN, 'GET', '/api/kb/log?repo=kb-team-helix')).json();
      assert.deepEqual(commits.map((c) => c.message), ['Delete notes/x.md', 'Update notes/x.md', 'Update systemprompt.md', 'Add agent instructions']);
      assert.ok(commits.every((c) => c.author === 'Ada'));

      // Viewing as someone else is read-only.
      res = await call(env, { ...ADMIN, readonly: true }, 'PUT', '/api/kb/file', { repo: 'kb-team-helix', path: 'a.md', content: 'x' });
      assert.equal(res.status, 403);
    } finally {
      await srv.close();
    }
  });
});

describe('thread agents in the knowledge-base editor', () => {
  it('show each channel\'s thread agent, and let its team\'s managers switch it', async () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix ops' }, { slug: 'edge', name: 'Edge ops' }, { slug: 'admin', name: 'Admin' }] });
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at) VALUES
        ('kb-org-acme', 'org', 'acme', 'r', '2026-10-22T00:00:00Z'),
        ('kb-team-helix', 'team', 'helix', 'r', '2026-10-22T00:00:00Z'),
        ('kb-team-edge', 'team', 'edge', 'r', '2026-10-22T00:00:00Z');
      INSERT INTO channels (source, tenant, channel_id, name, fetched_at) VALUES
        ('slack', 'E1', 'C1', 'aem-acme', '2026-10-22T00:00:00Z');
      INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, channel_name,
          path, last_at, any_at, updated_at) VALUES
        ('slack:E1:C1:1', 'slack', 'E1', 'C1', '1', 'acme', 'helix', 'channel', 'aem-acme', 'p', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z'),
        ('slack:E1:C1:2', 'slack', 'E1', 'C1', '2', 'acme', 'helix', 'channel', 'aem-acme', 'p', '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z'),
        ('slack:E1:C2:1', 'slack', 'E1', 'C2', '1', 'acme', 'edge', 'channel', 'acme-edge', 'p', '2026-10-20T00:00:00Z', '2026-10-20T00:00:00Z', '2026-10-20T00:00:00Z'),
        ('slack:E1:C3:1', 'slack', 'E1', 'C3', '1', 'acme', 'helix', 'alert', 'acme-alerts', 'p', '2026-10-19T00:00:00Z', '2026-10-19T00:00:00Z', '2026-10-19T00:00:00Z'),
        ('slack:E1:C4:1', 'slack', 'E1', 'C4', '1', 'acme', 'helix', 'ignore', 'acme-random', 'p', '2026-10-19T00:00:00Z', '2026-10-19T00:00:00Z', '2026-10-19T00:00:00Z')`);
    const env = {
      DB, AGENTS: {}, AGENT_MODEL: 'm', AGENT_CHANNELS: 'C2',
    };
    const MANAGER = { ...MEMBER, teams: [{ slug: 'helix', role: 'manager' }] };
    const quietly = async (fn) => {
      const { log } = console;
      console.log = () => {};
      try {
        return await fn();
      } finally {
        console.log = log;
      }
    };

    // The customer's knowledge base, for the admin team: its channels in every team.
    let res = await (await call(env, ADMIN, 'GET', '/api/kb/channels?repo=kb-org-acme')).json();
    assert.equal(res.configured, true);
    const summary = (c) => [
      c.channelId, c.name, c.teamName, c.kind, c.threads, c.agent.enabled, c.may,
    ];
    assert.deepEqual(res.channels.map(summary), [
      ['C1', 'aem-acme', 'Helix ops', 'channel', 2, false, true],
      ['C2', 'acme-edge', 'Edge ops', 'channel', 1, true, true],
      ['C3', 'acme-alerts', 'Helix ops', 'alert', 1, false, false],
    ]);
    assert.equal(res.channels[1].agent.set, false);
    let bases = await (await call(env, ADMIN, 'GET', '/api/kb')).json();
    assert.deepEqual(bases.bases.map((b) => [b.repo, b.agents]), [['kb-team-edge', 1], ['kb-team-helix', 0], ['kb-org-acme', 1]]);

    // A manager of helix sees helix's channels, and switches its agents; acme's channels too,
    // since helix owns acme, but switches only helix's there.
    res = await (await call(env, MANAGER, 'GET', '/api/kb/channels?repo=kb-org-acme')).json();
    assert.deepEqual(res.channels.map((c) => [c.channelId, c.may]), [['C1', true], ['C2', false], ['C3', false]]);
    res = await (await call(env, MANAGER, 'GET', '/api/kb/channels?repo=kb-team-helix')).json();
    assert.deepEqual(res.channels.map((c) => [c.channelId, c.may]), [['C1', true], ['C3', false]]);
    res = await quietly(() => call(env, MANAGER, 'PUT', '/api/kb/agent', { channel: 'C1', enabled: true }));
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).agent, {
      enabled: true, set: true, by: 'Bo', at: DB.rows('SELECT changed_at FROM agent_channels')[0].changed_at, via: null,
    });
    bases = await (await call(env, ADMIN, 'GET', '/api/kb')).json();
    assert.deepEqual(bases.bases.map((b) => [b.repo, b.agents]), [['kb-team-edge', 1], ['kb-team-helix', 1], ['kb-org-acme', 2]]);
    res = await quietly(() => call(env, MANAGER, 'PUT', '/api/kb/agent', { channel: 'C1', enabled: false }));
    assert.equal((await res.json()).agent.enabled, false);
    res = await (await call(env, MANAGER, 'GET', '/api/kb/channels?repo=kb-team-helix')).json();
    assert.deepEqual(res.channels[0].agent.enabled, false);
    assert.equal(res.channels[0].agent.by, 'Bo');

    // Not another team's channel, not an alert or ignored channel, not someone else's view.
    assert.equal((await call(env, MANAGER, 'PUT', '/api/kb/agent', { channel: 'C2', enabled: false })).status, 404);
    assert.equal((await call(env, MANAGER, 'PUT', '/api/kb/agent', { channel: 'C3', enabled: true })).status, 400);
    assert.equal((await call(env, MANAGER, 'PUT', '/api/kb/agent', { channel: 'C4', enabled: true })).status, 404);
    assert.equal((await call(env, MANAGER, 'PUT', '/api/kb/agent', { channel: 'C1', enabled: 'yes' })).status, 400);
    assert.equal((await call(env, MEMBER, 'PUT', '/api/kb/agent', { channel: 'C1', enabled: true })).status, 403);
    assert.equal((await call(env, { ...MANAGER, readonly: true }, 'PUT', '/api/kb/agent', { channel: 'C1', enabled: true })).status, 403);

    // The admin team switches any channel, the default one off too.
    res = await quietly(() => call(env, ADMIN, 'PUT', '/api/kb/agent', { channel: 'C2', enabled: false }));
    assert.equal(res.status, 200);
    res = await (await call(env, ADMIN, 'GET', '/api/kb/channels?repo=kb-team-edge')).json();
    assert.deepEqual(res.channels.map((c) => [c.channelId, c.agent.enabled, c.agent.set]), [['C2', false, true]]);

    // A team's default: its channels nobody switched have agents, the switched ones keep theirs.
    res = await (await call(env, MANAGER, 'GET', '/api/kb/channels?repo=kb-team-helix')).json();
    assert.deepEqual(res.teamDefault, {
      enabled: false, by: null, at: null, may: true,
    });
    assert.equal((await (await call(env, ADMIN, 'GET', '/api/kb/channels?repo=kb-org-acme')).json()).teamDefault, null);
    DB.sqlite.exec(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        channel_name, path, last_at, any_at, updated_at) VALUES
      ('slack:E1:C5:1', 'slack', 'E1', 'C5', '1', 'initech', 'helix', 'channel', 'aem-initech', 'p',
        '2026-10-23T00:00:00Z', '2026-10-23T00:00:00Z', '2026-10-23T00:00:00Z')`);
    assert.equal((await call(env, MANAGER, 'PUT', '/api/kb/agent', { team: 'edge', enabled: true })).status, 404);
    assert.equal((await call(env, MANAGER, 'PUT', '/api/kb/agent', { team: 'helix', enabled: 'yes' })).status, 400);
    res = await quietly(() => call(env, MANAGER, 'PUT', '/api/kb/agent', { team: 'helix', enabled: true }));
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).teamDefault.enabled, true);
    res = await (await call(env, MANAGER, 'GET', '/api/kb/channels?repo=kb-team-helix')).json();
    assert.equal(res.teamDefault.by, 'Bo');
    assert.deepEqual(res.channels.map((c) => [c.channelId, c.agent.enabled, c.agent.via]), [
      ['C5', true, 'team'], ['C1', false, null], ['C3', false, null],
    ]);
    assert.equal(await agentEnabled(env, 'C5', 'helix'), true);
    assert.equal(await agentEnabled(env, 'C5'), true);
    assert.equal(await agentEnabled(env, 'C1', 'helix'), false);
    bases = await (await call(env, ADMIN, 'GET', '/api/kb')).json();
    assert.deepEqual(bases.bases.map((b) => [b.repo, b.agents]), [['kb-team-edge', 0], ['kb-team-helix', 1], ['kb-org-acme', 0]]);
    await quietly(() => call(env, MANAGER, 'PUT', '/api/kb/agent', { team: 'helix', enabled: false }));
    assert.equal(await agentEnabled(env, 'C5', 'helix'), false);

    // A channel with conversations and an alert bot's threads is a conversation channel, also
    // while the bot's thread is the latest: listed with its agent's switch, and switched.
    DB.sqlite.exec(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        channel_name, path, last_at, any_at, updated_at) VALUES
      ('slack:E1:C6:1', 'slack', 'E1', 'C6', '1', 'adobe', 'helix', 'channel', 'helix-ops', 'p',
        '2026-10-24T00:00:00Z', '2026-10-24T00:00:00Z', '2026-10-24T00:00:00Z'),
      ('slack:E1:C6:2', 'slack', 'E1', 'C6', '2', 'adobe', 'helix', 'alert', 'helix-ops', 'p',
        '2026-10-25T00:00:00Z', '2026-10-25T00:00:00Z', '2026-10-25T00:00:00Z'),
      ('slack:E1:C6:3', 'slack', 'E1', 'C6', '3', 'adobe', 'helix', 'alert', 'helix-ops', 'p',
        '2026-10-26T00:00:00Z', '2026-10-26T00:00:00Z', '2026-10-26T00:00:00Z')`);
    res = await (await call(env, MANAGER, 'GET', '/api/kb/channels?repo=kb-team-helix')).json();
    assert.deepEqual(res.channels.filter((c) => c.channelId === 'C6').map((c) => [c.kind, c.threads, c.may]), [
      ['channel', 3, true],
    ]);
    assert.deepEqual(await channelOwner(env, 'C6'), { team: 'helix', org: 'adobe', kind: 'channel' });
    assert.deepEqual(await channelOwner(env, 'C3'), { team: 'helix', org: 'acme', kind: 'alert' });
    res = await quietly(() => call(env, MANAGER, 'PUT', '/api/kb/agent', { channel: 'C6', enabled: true }));
    assert.equal(res.status, 200);
    assert.equal(await agentEnabled(env, 'C6', 'helix'), true);
  });

  it('group a portal app\'s organizations\' channels under the app, for those who see them', async () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix ops' }, { slug: 'edge', name: 'Edge ops' }, { slug: 'admin', name: 'Admin' }] });
    const thread = (channel, n, team, at) => `('portal:${channel}.embed.invalid:${channel}:${n}', 'portal', '${channel}.embed.invalid',
      '${channel}', '${n}', 'acme', '${team}', 'channel', 'ch-${channel}', 'p', '${at}', '${at}', '${at}')`;
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at) VALUES
        ('kb-team-helix', 'team', 'helix', 'r', '2026-10-22T00:00:00Z');
      INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, channel_name,
          path, last_at, any_at, updated_at) VALUES
        ('slack:E1:C1:1', 'slack', 'E1', 'C1', '1', 'acme', 'helix', 'channel', 'aem-acme', 'p', '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z'),
        ${thread('p1', 1, 'helix', '2026-10-23T00:00:00Z')}, ${thread('p2', 1, 'helix', '2026-10-21T00:00:00Z')},
        ${thread('p3', 1, 'helix', '2026-10-20T00:00:00Z')}, ${thread('p4', 1, 'helix', '2026-10-19T00:00:00Z')},
        ${thread('p9', 1, 'edge', '2026-10-24T00:00:00Z')}`);
    // The portal's channels: two organizations of one customer on an app delegated to helix, one
    // on an app of nobody's, one of a standalone portal (none), and another team's on a third app.
    // Each is named as `listChannels` shows it: the admin team's name, else the provider's.
    const app = (channel, host, hostTeam, name, orgName, audienceName = null) => ({
      channel,
      host,
      hostTeam,
      product: host,
      name,
      orgName,
      audienceName,
      shownName: audienceName || orgName,
    });
    const listed = [
      app('p1', 'panel', 'helix', 'panel-acme', 'Acme Corp'),
      app('p2', 'panel', 'helix', 'panel-acme-2', 'Acme Corp - Labs (Stage)', 'Acme Labs'),
      app('p3', 'console', null, 'console-acme', null, 'Acme'),
      app('p9', 'secret', 'edge', 'secret-acme', 'Acme Corp'),
    ];
    let accessChannels = async (a) => (a.every ? { ok: true, channels: listed } : { error: 'one channel', status: 400 });
    const env = {
      DB, AGENTS: {}, AGENT_MODEL: 'm', PORTAL: { accessChannels: (a) => accessChannels(a) },
    };
    const MANAGER = { ...MEMBER, teams: [{ slug: 'helix', role: 'manager' }] };
    const read = async (me) => (await call(env, me, 'GET', '/api/kb/channels?repo=kb-team-helix')).json();

    let res = await read(ADMIN);
    assert.deepEqual(res.channels.map((c) => [c.channelId, c.app ?? null, c.orgName ?? null]), [
      ['p1', 'panel', 'Acme Corp'], ['C1', null, null], ['p2', 'panel', 'Acme Labs'],
      ['p3', 'console', 'Acme'], ['p4', null, null],
    ]);
    // Only the apps of the channels here: not another team's app.
    assert.deepEqual(res.apps, [
      {
        host: 'panel', product: 'panel', may: true, delegated: true,
      },
      {
        host: 'console', product: 'console', may: true, delegated: false,
      },
    ]);
    assert.equal(res.warning, undefined);
    // The Portal page opens to the managers of the team an app is delegated to, else to the
    // admin team.
    res = await read(MANAGER);
    assert.deepEqual(res.apps.map((a) => [a.host, a.may]), [['panel', true], ['console', false]]);
    res = await read(MEMBER);
    assert.deepEqual(res.apps.map((a) => [a.host, a.may]), [['panel', false], ['console', false]]);

    // A full list (500) warns only when a channel here is missing from it: p4, of a standalone
    // portal, could be one past the first 500.
    listed.push(...Array.from({ length: 496 }, (_, i) => app(`x${i}`, 'other', null, `other-${i}`, null)));
    res = await read(ADMIN);
    assert.equal(res.warning, 'Some portal channels may not be grouped by app: the portal listed only its first 500.');
    DB.sqlite.exec('DELETE FROM threads WHERE channel_id = \'p4\'');
    res = await read(ADMIN);
    assert.equal(res.warning, undefined);

    // A portal that does not answer: the channels are all there, ungrouped, and the page says so,
    // without the portal's own error, which only the log gets.
    accessChannels = async () => {
      throw new Error('down');
    };
    const logged = [];
    const { error } = console;
    console.error = (line) => logged.push(line);
    try {
      res = await read(ADMIN);
    } finally {
      console.error = error;
    }
    assert.deepEqual(res.channels.map((c) => [c.channelId, c.app ?? null]), [
      ['p1', null], ['C1', null], ['p2', null], ['p3', null],
    ]);
    assert.deepEqual(res.apps, []);
    assert.equal(res.warning, 'Portal channels are not grouped by app: the portal did not answer.');
    assert.match(logged.join('\n'), /portal-apps.*down/);
    // Without portal channels, the portal is not asked.
    accessChannels = async () => assert.fail('asked the portal');
    DB.sqlite.exec('DELETE FROM threads WHERE source = \'portal\'');
    res = await read(ADMIN);
    assert.deepEqual([res.apps, res.warning], [[], undefined]);
  });

  it('switch a portal app\'s organizations together, only those the caller may switch', async () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix ops' }, { slug: 'edge', name: 'Edge ops' }, { slug: 'admin', name: 'Admin' }] });
    const thread = (channel, team, kind = 'channel') => `('portal:t:${channel}:1', 'portal', 't', '${channel}', '1', 'acme',
      '${team}', '${kind}', 'ch-${channel}', 'p', '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z')`;
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at) VALUES
        ('kb-org-acme', 'org', 'acme', 'r', '2026-10-22T00:00:00Z'),
        ('kb-team-helix', 'team', 'helix', 'r', '2026-10-22T00:00:00Z');
      INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, channel_name,
          path, last_at, any_at, updated_at) VALUES
        ('slack:E1:C1:1', 'slack', 'E1', 'C1', '1', 'acme', 'helix', 'channel', 'aem-acme', 'p', '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z'),
        ${thread('p1', 'helix')}, ${thread('p2', 'helix')}, ${thread('p3', 'helix')},
        ${thread('p5', 'edge')}, ${thread('p6', 'helix', 'alert')}`);
    // App `panel`: two organizations of helix, one re-filed to edge, and an alert channel; p3 is
    // of another app.
    const listed = [['p1', 'panel'], ['p2', 'panel'], ['p3', 'console'], ['p5', 'panel'], ['p6', 'panel']]
      .map(([channel, host]) => ({
        channel, host, hostTeam: 'helix', product: host, name: `${host}-${channel}`, shownName: 'Acme',
      }));
    let accessChannels = async () => ({ ok: true, channels: listed });
    const env = {
      DB, AGENTS: {}, AGENT_MODEL: 'm', PORTAL: { accessChannels: (a) => accessChannels(a) },
    };
    const MANAGER = { ...MEMBER, teams: [{ slug: 'helix', role: 'manager' }] };
    const EDGE = {
      id: 3, email: 'cy@staff.example', name: 'Cy', teams: [{ slug: 'edge', role: 'manager' }],
    };
    const logged = [];
    const put = async (me, body) => {
      const { log } = console;
      console.log = (line) => logged.push(line);
      try {
        const res = await call(env, me, 'PUT', '/api/kb/agent', body);
        return [res.status, await res.json()];
      } finally {
        console.log = log;
      }
    };
    const rows = () => DB.rows('SELECT channel_id, enabled, changed_by FROM agent_channels ORDER BY channel_id')
      .map((r) => [r.channel_id, r.enabled, r.changed_by]);
    const counts = ([status, b]) => [status, b.changed, b.unchanged, b.skipped];

    // A team's knowledge base: the app's organizations there, not another app's, not alerts.
    assert.deepEqual(counts(await put(MANAGER, { repo: 'kb-team-helix', app: 'panel', enabled: true })), [200, 2, 0, 0]);
    assert.deepEqual(rows(), [['p1', 1, 'Bo'], ['p2', 1, 'Bo']]);
    assert.match(logged.join('\n'), /"app":"panel","enabled":true,"changed":2/);
    // Already so: nothing written.
    assert.deepEqual(counts(await put(MANAGER, { repo: 'kb-team-helix', app: 'panel', enabled: true })), [200, 0, 2, 0]);

    // A customer's knowledge base, in every team: a manager switches only their team's, and the
    // others are counted, not named.
    let [status, body] = await put(MANAGER, { repo: 'kb-org-acme', app: 'panel', enabled: false });
    assert.deepEqual([status, body], [200, {
      ok: true, app: 'panel', changed: 2, unchanged: 0, skipped: 1,
    }]);
    assert.deepEqual(rows(), [['p1', 0, 'Bo'], ['p2', 0, 'Bo']]);
    assert.deepEqual(counts(await put(EDGE, { repo: 'kb-org-acme', app: 'panel', enabled: true })), [200, 1, 0, 2]);
    assert.deepEqual(rows(), [['p1', 0, 'Bo'], ['p2', 0, 'Bo'], ['p5', 1, 'Cy']]);
    // Another team's manager switches none of a team's.
    [status, body] = await put(EDGE, { repo: 'kb-team-helix', app: 'panel', enabled: true });
    assert.equal(status, 403);
    assert.deepEqual(rows(), [['p1', 0, 'Bo'], ['p2', 0, 'Bo'], ['p5', 1, 'Cy']]);

    // Reset: they follow their team's default again; channels nobody switched are left alone.
    await put(MANAGER, { team: 'helix', enabled: true });
    assert.deepEqual(counts(await put(MANAGER, { repo: 'kb-team-helix', app: 'panel', reset: true })), [200, 2, 0, 0]);
    assert.deepEqual(rows(), [['p5', 1, 'Cy']]);
    const res = await (await call(env, MANAGER, 'GET', '/api/kb/channels?repo=kb-team-helix')).json();
    assert.deepEqual(res.channels.filter((c) => c.app === 'panel').map((c) => [c.channelId, c.agent.enabled, c.agent.via]), [
      ['p1', true, 'team'], ['p2', true, 'team'], ['p6', false, null],
    ]);
    assert.deepEqual(counts(await put(MANAGER, { repo: 'kb-team-helix', app: 'panel', reset: true })), [200, 0, 2, 0]);
    // On by the team's default already: turning them all on keeps them following it.
    assert.deepEqual(counts(await put(MANAGER, { repo: 'kb-team-helix', app: 'panel', enabled: true })), [200, 0, 2, 0]);
    assert.deepEqual(rows(), [['p5', 1, 'Cy']]);

    // Not without a valid ask, an app here, a knowledge base, or a manager's role.
    assert.equal((await put(MANAGER, { repo: 'kb-team-helix', app: 'panel', enabled: 'yes' }))[0], 400);
    const both = {
      repo: 'kb-team-helix', app: 'panel', reset: true, enabled: true,
    };
    assert.equal((await put(MANAGER, both))[0], 400);
    assert.equal((await put(MANAGER, { repo: 'kb-team-helix', app: 'nope', enabled: true }))[0], 404);
    assert.equal((await put(MANAGER, { repo: 'kb-team-nope', app: 'panel', enabled: true }))[0], 404);
    assert.equal((await put(MEMBER, { repo: 'kb-team-helix', app: 'panel', enabled: true }))[0], 403);

    // A portal that does not answer: the app's channels are unknown, so nothing changes.
    accessChannels = async () => ({ error: 'down' });
    const { error } = console;
    console.error = () => {};
    try {
      [status, body] = await put(MANAGER, { repo: 'kb-team-helix', app: 'panel', enabled: false });
    } finally {
      console.error = error;
    }
    assert.equal(status, 502);
    assert.doesNotMatch(body.error, /down/);
    assert.deepEqual(rows(), [['p5', 1, 'Cy']]);
  });

  it('list the knowledge bases with their entries and the tools turned on', async () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix ops' }, { slug: 'admin', name: 'Admin' }] });
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at, entries) VALUES
        ('kb-org-acme', 'org', 'acme', 'r', '2026-10-22T00:00:00Z', 3),
        ('kb-org-initech', 'org', 'initech', 'r', '2026-10-22T00:00:00Z', NULL),
        ('kb-team-helix', 'team', 'helix', 'r', '2026-10-22T00:00:00Z', 0);
      INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, channel_name,
          path, last_at, any_at, updated_at) VALUES
        ('slack:E1:C1:1', 'slack', 'E1', 'C1', '1', 'acme', 'helix', 'channel', 'aem-acme', 'p', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z'),
        ('slack:E1:C2:1', 'slack', 'E1', 'C2', '1', 'initech', 'helix', 'channel', 'aem-initech', 'p', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z', '2026-10-21T00:00:00Z');
      INSERT INTO agent_tool_switches (tool, scope, target, enabled, changed_at) VALUES
        ('computer', 'team', 'helix', 1, 'x'), ('post_message', 'channel', 'C2', 1, 'x'),
        ('computer', 'channel', 'C2', 1, 'x'), ('post_message', 'channel', 'C1', 0, 'x'),
        -- A tool that is none any more (migration 0130's, for every team): it counts for nothing.
        ('ask_bots', 'team', 'helix', 1, 'x'), ('ask_bots', 'channel', 'C1', 1, 'x');
      INSERT INTO mcp_global_switches (server, scope, target, enabled, changed_at) VALUES
        ('browser', 'channel', 'C1', 1, 'x');
      INSERT INTO mcp_servers (scope, slug, name, url, enabled, updated_at) VALUES
        ('org', 'acme', 'status', 'https://s.example/mcp', 0, 'x'),
        ('org', 'initech', 'docs', 'https://d.example/mcp', 1, 'x')`);
    const bases = await (await call({ DB }, ADMIN, 'GET', '/api/kb')).json();
    assert.deepEqual(bases.bases.map((b) => [b.repo, b.entries, b.tools]), [
      ['kb-team-helix', 0, 3], ['kb-org-acme', 3, 1], ['kb-org-initech', null, 3],
    ]);
  });
});
