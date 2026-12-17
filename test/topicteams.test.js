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

// Which team's knowledge base a topic belongs in (src/topicteams.js), and the move of one to
// another team's (src/topicsapi.js transferArea, docs/models/TopicMerge.tla `Transfer`). Made-up
// teams, customers, paths and text only.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { api } from '../src/api.js';
import { d1 } from './d1.js';
import { gitServer, hasGit } from './git-server.js';
import { syncCatalogs } from '../src/catalogsync.js';
import { packVectors } from '../src/trends.js';
import { KB_IO } from '../src/topicconfirm.js';
import { writeDrafts } from '../src/topicdrafts.js';
import {
  askTeams, decideTeam, decideTeams, firstSentence, pickTeam, promptWork, TEAM_MIN, TEAM_TIE,
  teamFor, teamQuestions, teamsToAsk, topicState, topicTeams, withoutCounts, workOf,
} from '../src/topicteams.js';

const NOW = new Date('2026-12-17T12:00:00.000Z');
const later = (ms) => new Date(NOW.getTime() + ms);

const PROMPT = (team, line) => `---
type: System Prompt
title: Agent instructions for the ops team ${team}
description: Appended to the system prompt of every thread agent that uses this knowledge base.
---

<!-- Written by hand. Comments like this one are not sent to the agents. -->

A line before the first heading.

### ${team} and its threads
${line} Agents of other teams get these instructions when their thread shows it.

### Read first
The index.
`;

describe('what a team does', () => {
  it('is the first sentence under the first heading of its system prompt, without its channels', () => {
    assert.equal(
      promptWork(PROMPT('Edge', 'Edge runs the CDN (purges, e.g. by key, and rules) in front of the sites: about 20 customer channels on Slack.')),
      'Edge runs the CDN (purges, e.g. by key, and rules) in front of the sites.',
    );
    // A colon that says what it does stays.
    assert.equal(
      promptWork(PROMPT('Shop', 'The shop team supports the checkout: carts, prices and orders.')),
      'The shop team supports the checkout: carts, prices and orders.',
    );
    // No heading: the first paragraph.
    assert.equal(promptWork('Edge runs the CDN for every site. Ask it.'), 'Edge runs the CDN for every site.');
    assert.equal(promptWork('---\ntype: System Prompt\n---\n\n'), null);
    assert.equal(firstSentence('It runs A (b. c) and D. Then more.'), 'It runs A (b. c) and D.');
    assert.equal(withoutCounts('It runs A: three quarters of the inbox.'), 'It runs A.');
  });

  it('falls back to what it follows, else its catalog, says which areas it follows, and names no customer', () => {
    const customers = ['Acme Corp'];
    assert.equal(
      workOf({ name: 'Edge', follows: ['Fastly', 'Managed CDN'], catalog: ['Other'] }, customers),
      'Edge supports Fastly and Managed CDN.',
    );
    assert.equal(
      workOf({ name: 'Edge', catalog: ['Fastly'], areas: ['Caching and delivery'] }, customers),
      'Edge supports Fastly. It follows threads about Caching and delivery.',
    );
    assert.equal(
      workOf({ name: 'Edge', prompt: PROMPT('Edge', 'Edge runs the CDN for Acme Corp and others.'), follows: ['Fastly'] }, customers),
      'Edge supports Fastly.',
    );
    assert.equal(workOf({ name: 'Quiet' }, customers), null);
  });

  it('is asked as "Is this topic the work of <team>: <what it does>?", of the topic and its area', () => {
    const q = teamQuestions([{ slug: 'edge', name: 'Edge', work: 'Edge runs the CDN.' }]);
    assert.deepEqual(Object.values(q), [{ type: 'noul', instructions: 'Is this topic the work of Edge: Edge runs the CDN?' }]);
    assert.match(
      topicState({ name: 'Purges', what: 'purging a cache' }, { name: 'CDN', what: 'caching' }),
      /Its area: CDN \(caching\)\.\nIts title: Purges\.\nIts threads are about purging a cache\.$/,
    );
  });
});

describe('the team picked', () => {
  it('is Clef\'s surest at TEAM_MIN, the majority on a tie and below it', () => {
    assert.deepEqual(pickTeam({ shop: 0.95, edge: 0.4 }, 'edge'), {
      team: 'shop', p: 0.95, runner: 'edge', runner_p: 0.4, by: 'clef',
    });
    assert.equal(pickTeam({ shop: 0.9, edge: 0.9 - TEAM_TIE }, 'edge').by, 'tie');
    assert.equal(pickTeam({ shop: 0.9, edge: 0.9 - TEAM_TIE - 0.01 }, 'edge').team, 'shop');
    assert.deepEqual(pickTeam({ shop: TEAM_MIN - 0.01, edge: 0.1 }, 'edge'), {
      team: 'edge', p: 0.1, runner: 'shop', runner_p: TEAM_MIN - 0.01, by: 'prior',
    });
    // No team described at all: the majority, with nothing asked.
    assert.deepEqual(pickTeam({}, 'edge'), {
      team: 'edge', p: null, runner: null, runner_p: null, by: 'prior',
    });
  });

  it('is no answer when a call fails or leaves a team out, and asks MAX_QUESTIONS a call', async () => {
    const teams = Array.from({ length: 30 }, (_, i) => ({ slug: `t${i}`, name: `T${i}`, work: 'does things' }));
    const calls = [];
    const env = (fail) => ({
      AI: {
        async run(model, input) {
          calls.push(Object.keys(input.questions).length);
          if (fail && calls.length === 2) {
            throw new Error('3040: capacity');
          }
          const keys = Object.keys(input.questions);
          return { answers: Object.fromEntries(keys.map((k) => [k, { noul: 0.2 }])) };
        },
      },
    });
    assert.equal(Object.keys((await askTeams(env(false), 's', teams)).ps).length, 30);
    assert.deepEqual(calls, [24, 6]);
    calls.length = 0;
    assert.match((await askTeams(env(true), 's', teams)).failed, /capacity/);
    const half = { AI: { run: async () => ({ answers: {} }) } };
    assert.deepEqual(await askTeams(half, 's', teams.slice(0, 2)), { failed: 'Clef left a team out' });
  });
});

// ---- D1 -----------------------------------------------------------------------------------

/** Teams edge and shop with knowledge bases, a topic of edge's, and Clef answering `clef(q)`. */
function world({ clef = () => 0.1, prompts = {} } = {}) {
  const DB = d1({ teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge ops' }, { slug: 'shop', name: 'Shop ops' }] });
  for (const t of ['admin', 'edge', 'shop']) {
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
      VALUES ('kb-team-${t}', 'team', '${t}', 'r', '2026-11-20T00:00:00Z')`);
  }
  DB.sqlite.exec(`INSERT INTO orgs (slug, name, type, updated_at) VALUES ('acme', 'Acme Corp', 'customer', '${NOW.toISOString()}')`);
  const add = (team, id, what, status = 'confirmed') => DB.sqlite.prepare(`INSERT INTO areas (team, id, name, what,
      enabled, path, changed_at, status, parent, depth) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`)
    .run(team, id, id, what, `areas/${id}.md`, NOW.toISOString(), status, id.includes('/') ? id.split('/')[0] : null, id.split('/').length);
  add('admin', 'checkout', 'buying on a site');
  add('edge', 'checkout/carts', 'carts that lose their items');
  add('edge', 'checkout/old', 'what it was', 'dismissed');
  const asked = [];
  const AI = {
    async run(model, input) {
      asked.push(input);
      const answers = {};
      for (const [k, q] of Object.entries(input.questions)) {
        const p = clef(q.instructions, input.state);
        if (p === null) {
          throw new Error('3040: capacity');
        }
        answers[k] = { type: 'noul', noul: p };
      }
      return { answers };
    },
  };
  const io = {
    read: async (env, repo, path) => {
      const team = repo.replace('kb-team-', '');
      if (prompts[team] instanceof Error) {
        return { error: prompts[team].message };
      }
      return prompts[team] ? { text: prompts[team], hash: 'h' } : { error: `no such file: ${path}` };
    },
  };
  return {
    e: { DB, AI }, io, asked, add,
  };
}

const SHOP = PROMPT('Shop ops', 'The shop team supports carts, prices and orders.');
const EDGE = PROMPT('Edge ops', 'Edge ops runs the CDN in front of the sites.');
const byWork = (q) => {
  if (/carts, prices/.test(q)) {
    return 0.93;
  }
  return /CDN/.test(q) ? 0.3 : 0.05;
};
const row = (e, path) => ({ ...e.DB.sqlite.prepare('SELECT * FROM topic_teams WHERE path = ?').get(path) });

describe('the decisions in D1', () => {
  it('describes the teams with knowledge bases, and a system prompt it could not read is no answer', async () => {
    const { e, io } = world({ prompts: { shop: SHOP } });
    e.DB.sqlite.exec('INSERT INTO tech_stack (team, tech, name, description, path) VALUES (\'edge\', \'fastly/cdn\', \'Fastly\', \'Fastly as CDN\', \'products/fastly/cdn.md\')');
    const got = await teamsToAsk(e, io);
    assert.deepEqual(got.teams.map((t) => [t.slug, t.work]), [
      ['edge', 'Edge ops supports Fastly.'],
      ['shop', 'The shop team supports carts, prices and orders.'],
    ]);
    const broken = world({ prompts: { shop: new Error('unreachable') } });
    assert.match((await teamsToAsk(broken.e, broken.io)).failed, /unreachable/);
  });

  it('keeps each decision by path and question, and a failure as tried only', async () => {
    let down = false;
    const { e, io } = world({
      clef: (q) => (down ? null : byWork(q)), prompts: { shop: SHOP, edge: EDGE },
    });
    const { teams } = await teamsToAsk(e, io);
    const topic = { path: 'checkout/carts', name: 'Carts', what: 'carts that lose their items' };
    const d = await decideTeam(e, topic, { prior: 'edge', teams, now: NOW });
    assert.deepEqual([d.team, d.p, d.runner, d.by], ['shop', 0.93, 'edge', 'clef']);
    assert.deepEqual({ ...row(e, 'checkout/carts'), decided_at: undefined }, {
      path: 'checkout/carts', what: topic.what, team: 'shop', p: 0.93, runner: 'edge', runner_p: 0.3, prior: 'edge', by: 'clef', decided_at: undefined, tried_at: NOW.toISOString(), error: null,
    });
    assert.deepEqual(Object.keys(await topicTeams(e)), ['checkout/carts']);
    // Clef down: the decision stays as it was, the try is kept.
    down = true;
    assert.match((await decideTeam(e, topic, { prior: 'edge', teams, now: later(1000) })).failed, /capacity/);
    assert.deepEqual([row(e, 'checkout/carts').team, row(e, 'checkout/carts').tried_at], ['shop', later(1000).toISOString()]);
    // The question changed: the page shows no decision of the old one.
    e.DB.sqlite.exec("UPDATE areas SET what = 'carts, now' WHERE id = 'checkout/carts'");
    assert.deepEqual(await topicTeams(e), {});
  });

  it('decides the confirmed topics and drafts in the cron, a few a run, the runs taking turns', async () => {
    let down = new Set();
    const { e, io, add } = world({
      clef: (q, state) => ([...down].some((d) => state.includes(d)) ? null : byWork(q)),
      prompts: { shop: SHOP, edge: EDGE },
    });
    add('edge', 'checkout/prices', 'prices that are wrong', 'draft');
    add('edge', 'checkout/gone', 'no longer', 'retired');
    // Most of the carts' threads are edge's.
    e.DB.sqlite.exec(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, path, root_at, last_at, any_at, messages, updated_at)
      VALUES ('k1', 'slack', 'E1', 'C1', 'k1', 'acme', 'edge', 'channel', 'p', '${NOW.toISOString()}', '${NOW.toISOString()}', '${NOW.toISOString()}', 1, '${NOW.toISOString()}')`);
    e.DB.sqlite.exec("INSERT INTO thread_areas (thread, area, p) VALUES ('k1', 'checkout/carts', 0.9)");
    down = new Set(['Carts']);
    e.DB.sqlite.exec("UPDATE areas SET name = 'Carts' WHERE id = 'checkout/carts'");
    assert.deepEqual(await decideTeams(e, { io, now: NOW, limit: 1 }), { decided: 0, failed: 1 });
    // The next run: the one never tried, before the one that failed.
    const ran = (now, limit) => decideTeams(e, { io, now, limit });
    assert.deepEqual(await ran(later(1), 1), { decided: 1, failed: 0 });
    assert.equal(row(e, 'checkout/prices').team, 'shop');
    down = new Set();
    assert.deepEqual(await ran(later(2), 5), { decided: 1, failed: 0 });
    assert.deepEqual([row(e, 'checkout/carts').team, row(e, 'checkout/carts').prior], ['shop', 'edge']);
    // Nothing due: none asked (a dismissed or retired one never), until a week has gone.
    assert.deepEqual(await decideTeams(e, { io, now: later(3) }), { decided: 0 });
    assert.equal(row(e, 'checkout/old').path, undefined);
    assert.deepEqual(await ran(later(8 * 86400000)), { decided: 2, failed: 0 });
  });
});

describe('the cron writes a draft to the team Clef picks', { skip: !hasGit() && 'git is not installed' }, () => {
  /** Teams edge and shop on a git server, the admin team's area, and edge's checked candidate. */
  async function drafts(clef) {
    const srv = await gitServer();
    const w = world({ clef });
    const e = { ...w.e, ARTIFACTS: srv.artifacts, STAFF_DOMAINS: 'staff.example' };
    for (const t of ['admin', 'edge', 'shop']) {
      srv.create(`kb-team-${t}`);
    }
    e.DB.sqlite.exec('DELETE FROM areas');
    srv.commitElsewhere('kb-team-admin', 'areas/checkout.md', '---\ntype: Area\ntitle: Checkout\ndescription: buying on a site\n---\n\nAbout.\n');
    srv.commitElsewhere('kb-team-shop', 'systemprompt.md', SHOP);
    srv.commitElsewhere('kb-team-edge', 'systemprompt.md', EDGE);
    await syncCatalogs(e);
    e.DB.sqlite.prepare(`INSERT INTO topic_maps (id, built_at, built_by, threads, k, map, reconciled_at)
      VALUES (7, ?1, 'cron', 0, 0, '{"threads":[]}', ?1)`).run(NOW.toISOString());
    e.DB.sqlite.prepare(`INSERT INTO topic_candidates (map, cluster, area, kind, team, threads, others,
        customers, centre, name, what, path, state, found_at)
      VALUES (7, 1, 'checkout', 'topic', 'edge', '["a1","a2"]', '[]', 3, ?, 'Lost carts',
        'carts that lose their items', 'checkout/lost-carts', 'checked', ?)`)
      .run(packVectors([new Float32Array(768).fill(0.1)]), NOW.toISOString());
    return { srv, e };
  }
  const state = (e) => ({ ...e.DB.sqlite.prepare('SELECT state, outcome FROM topic_candidates').get() });

  it('writes it to the knowledge base of the team Clef says it is the work of, not the majority\'s', async () => {
    const { srv, e } = await drafts(byWork);
    try {
      assert.deepEqual(await writeDrafts(e, 7, { now: NOW }), { written: 'checkout/lost-carts' });
      assert.match(srv.show('kb-team-shop', 'areas/checkout/lost-carts.md'), /status: draft/);
      assert.equal(srv.files('kb-team-edge').some((f) => f.startsWith('areas/')), false);
      assert.deepEqual([row(e, 'checkout/lost-carts').team, row(e, 'checkout/lost-carts').prior], ['shop', 'edge']);
      assert.equal(e.DB.sqlite.prepare('SELECT team FROM topic_writes').get().team, 'shop');
    } finally {
      await srv.close();
    }
  });

  it('leaves it unwritten while Clef does not answer, never in the majority\'s, WRITE_TRIES times', async () => {
    const { srv, e } = await drafts(() => null);
    try {
      const run = (i) => writeDrafts(e, 7, { now: later(i * 20 * 60000) });
      assert.deepEqual(await run(0), { undecided: 'checkout/lost-carts' });
      assert.deepEqual(state(e), { state: 'checked', outcome: 'no team: Clef did not answer (1 of 3)' });
      await run(1);
      await run(2);
      assert.deepEqual(state(e), { state: 'no', outcome: 'no team: Clef did not answer (3 of 3)' });
      for (const t of ['edge', 'shop']) {
        assert.equal(srv.files(`kb-team-${t}`).some((f) => f.startsWith('areas/')), false);
      }
    } finally {
      await srv.close();
    }
  });

  it('finishes a write a run left half way in the knowledge base it decided on', async () => {
    const { srv, e } = await drafts(byWork);
    try {
      const cand = { ...e.DB.sqlite.prepare('SELECT * FROM topic_candidates').get() };
      assert.equal((await teamFor(e, cand, { now: NOW })).team, 'shop');
      // Clef now says otherwise; the kept decision of the same question holds.
      e.AI.run = async () => {
        throw new Error('down');
      };
      assert.equal((await teamFor(e, cand, { now: NOW })).team, 'shop');
      assert.equal((await teamFor(e, { ...cand, what: 'another question' }, { io: KB_IO, now: NOW })), null);
    } finally {
      await srv.close();
    }
  });
});

// ---- the move to another team's knowledge base --------------------------------------------

const ADMIN = {
  id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: [{ slug: 'admin', role: 'member' }],
};
const LEAD = {
  id: 2, email: 'lee@staff.example', name: 'Lee', staff: 1, teams: [{ slug: 'edge', role: 'manager' }],
};
const TOPIC = '---\ntype: Topic\ntitle: Carts\ndescription: carts that lose their items\nmoved_from: [checkout/baskets]\nconfirmed: { by: lee@staff.example, at: 2026-12-01T00:00:00.000Z, via: follow }\n---\n\nCarts.\n';

async function call(e, me, path, body) {
  const url = new URL(`https://opspile.example${path}`);
  const res = await api(new Request(url, { method: 'POST', body: JSON.stringify(body) }), e, url, { viewer: me });
  return { status: res.status, body: await res.json() };
}

/** Teams edge and shop on a git server, edge's confirmed topic checkout/carts, compiled. */
async function kbs() {
  const srv = await gitServer();
  const DB = d1({
    teams: [{ slug: 'admin', name: 'Admin' }, { slug: 'edge', name: 'Edge ops' }, { slug: 'shop', name: 'Shop ops' }],
    people: [{ ...ADMIN, teams: ['admin'] }, { ...LEAD, teams: ['edge'] }],
  });
  DB.sqlite.exec(`UPDATE team_members SET role = 'manager' WHERE person = ${LEAD.id}`);
  for (const t of ['admin', 'edge', 'shop']) {
    srv.create(`kb-team-${t}`);
    DB.sqlite.exec(`INSERT INTO knowledge_bases (repo, kind, slug, remote, created_at)
      VALUES ('kb-team-${t}', 'team', '${t}', 'r', '2026-11-20T00:00:00Z')`);
  }
  const e = { DB, ARTIFACTS: srv.artifacts, STAFF_DOMAINS: 'staff.example' };
  srv.commitElsewhere('kb-team-admin', 'areas/checkout.md', '---\ntype: Area\ntitle: Checkout\ndescription: buying on a site\n---\n\nAbout.\n');
  srv.commitElsewhere('kb-team-edge', 'areas/checkout/carts.md', TOPIC);
  await syncCatalogs(e);
  return { srv, e };
}
const teamsOf = (e, id) => e.DB.sqlite.prepare('SELECT team FROM areas WHERE id = ? ORDER BY team').all(id).map((r) => r.team);
const rowOf = (e) => ({ ...e.DB.sqlite.prepare("SELECT into_path, deleted_at IS NOT NULL AS deleted, done_at IS NOT NULL AS done FROM topic_merges WHERE path = 'checkout/carts'").get() });
const transfer = (e, me = ADMIN) => {
  const url = new URL('https://opspile.example/api/areas/transfer');
  return api(new Request(url, { method: 'POST', body: JSON.stringify({ team: 'edge', id: 'checkout/carts', to: 'shop' }) }), e, url, { viewer: me })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
};

describe('a topic moved to another team\'s knowledge base', { skip: !hasGit() && 'git is not installed' }, () => {
  it('deletes its file, then creates it there as it was, for who changes both teams\' topics', async () => {
    const { srv, e } = await kbs();
    try {
      // Edge ops' manager is no manager of Shop ops.
      assert.equal((await transfer(e, LEAD)).status, 403);
      assert.equal((await call(e, ADMIN, '/api/areas/transfer', { team: 'admin', id: 'checkout', to: 'shop' })).status, 400);
      const r = await transfer(e);
      assert.equal(r.status, 200);
      assert.equal(r.body.team, 'shop');
      assert.equal(srv.files('kb-team-edge').includes('areas/checkout/carts.md'), false);
      const moved = srv.show('kb-team-shop', 'areas/checkout/carts.md');
      // Its status, who confirmed it and the paths it had stay; who changed it last is the person.
      assert.match(moved, /moved_from: \[checkout\/baskets\]/);
      assert.match(moved, /confirmed: \{ by: lee@staff\.example/);
      assert.match(moved, /generated: \{ by: human:ada@staff\.example/);
      assert.deepEqual(teamsOf(e, 'checkout/carts'), ['shop']);
      assert.deepEqual(rowOf(e), { into_path: 'checkout/carts', deleted: 1, done: 1 });
      // Done, the path is followable: its topic is the moved file.
      e.DB.sqlite.exec('INSERT INTO people (id, email, name, staff) VALUES (5, \'cy@staff.example\', \'Cy\', 1)');
      const { setPersonFollowBy } = await import('../src/follows.js');
      assert.equal((await setPersonFollowBy(e, {
        person: 5, kind: 'area', target: 'checkout/carts', follow: true,
      })).error, undefined);
      // Moved already: nothing of it is edge's any more.
      assert.equal((await transfer(e)).status, 404);
    } finally {
      await srv.close();
    }
  });

  it('moves nothing when its file changed since it was read, and writes it back where the other has one', async () => {
    const { srv, e } = await kbs();
    try {
      // A person's change between the read and the delete: a 409, and it stays where it was.
      const changing = {
        read: async (...args) => {
          const f = await KB_IO.read(...args);
          if (args[2] === 'areas/checkout/carts.md' && args[1] === 'kb-team-edge' && !changing.done) {
            changing.done = true;
            srv.commitElsewhere('kb-team-edge', 'areas/checkout/carts.md', TOPIC.replace('Carts.', 'Carts, changed.'));
          }
          return f;
        },
        write: KB_IO.write,
      };
      const { transferArea } = await import('../src/topicsapi.js');
      const refused = await transferArea(e, ADMIN, { team: 'edge', id: 'checkout/carts', to: 'shop' }, changing);
      assert.equal(refused.status, 409);
      assert.match(srv.show('kb-team-edge', 'areas/checkout/carts.md'), /changed/);
      assert.deepEqual(rowOf(e), { into_path: 'checkout/carts', deleted: 0, done: 0 });
      // Shop ops gets a file of the path between the read and the create: the file goes back.
      const racing = {
        read: KB_IO.read,
        write: async (env, repo, changes, o) => {
          if (repo === 'kb-team-shop' && !racing.done) {
            racing.done = true;
            srv.commitElsewhere('kb-team-shop', 'areas/checkout/carts.md', TOPIC.replace('Carts.', 'Theirs.'));
          }
          return KB_IO.write(env, repo, changes, o);
        },
      };
      const back = await transferArea(e, ADMIN, { team: 'edge', id: 'checkout/carts', to: 'shop' }, racing);
      assert.equal(back.status, 409);
      const said = await back.json();
      assert.match(said.error, /back in edge's, and both now have a file of checkout\/carts\. Merge one into the other, or delete one\./);
      assert.equal(said.twoFiles, true);
      assert.match(srv.show('kb-team-edge', 'areas/checkout/carts.md'), /changed/);
      assert.match(srv.show('kb-team-shop', 'areas/checkout/carts.md'), /Theirs/);
      assert.deepEqual(rowOf(e), { into_path: 'checkout/carts', deleted: 1, done: 1 });
    } finally {
      await srv.close();
    }
  });

  it('writes nothing when a knowledge base could not be read, half done or not: 503', async () => {
    const { srv, e } = await kbs();
    try {
      const { transferArea } = await import('../src/topicsapi.js');
      const down = (repo) => ({
        read: async (env, r, ...rest) => (r === repo ? { error: 'Artifacts unreachable' } : KB_IO.read(env, r, ...rest)),
        write: async () => assert.fail('nothing is written'),
      });
      for (const repo of ['kb-team-edge', 'kb-team-shop']) {
        // eslint-disable-next-line no-await-in-loop
        const r = await transferArea(e, ADMIN, { team: 'edge', id: 'checkout/carts', to: 'shop' }, down(repo));
        assert.equal(r.status, 503);
      }
      assert.equal(e.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM topic_merges').get().n, 0);
      // Half moved (its row open, its file deleted), and the source unreadable: not gone, so the
      // move does not go on from its row.
      const read = await KB_IO.read(e, 'kb-team-edge', 'areas/checkout/carts.md');
      e.DB.sqlite.prepare(`INSERT INTO topic_merges (team, path, into_team, into_path, name, status,
          moved, by, at, deleted_at, content) VALUES ('edge', 'checkout/carts', 'shop',
          'checkout/carts', 'Carts', 'confirmed', '[]', 'ada@staff.example', ?1, ?1, ?2)`)
        .run(NOW.toISOString(), read.text);
      const r = await transferArea(e, ADMIN, { team: 'edge', id: 'checkout/carts', to: 'shop' }, down('kb-team-edge'));
      assert.equal(r.status, 503);
      // Shop ops' knowledge base has no commit at all: nothing was written to it.
      assert.equal(srv.head('kb-team-shop'), null);
    } finally {
      await srv.close();
    }
  });

  it('half done, takes no follow of the path, is listed, and finishes when asked again', async () => {
    const { srv, e } = await kbs();
    try {
      // The second write fails: half moved.
      const failing = {
        read: KB_IO.read,
        write: async (env, repo, ...rest) => (repo === 'kb-team-shop' ? { error: 'unreachable' } : KB_IO.write(env, repo, ...rest)),
      };
      const { transferArea, openMerges } = await import('../src/topicsapi.js');
      const half = await transferArea(e, ADMIN, { team: 'edge', id: 'checkout/carts', to: 'shop' }, failing);
      assert.equal(half.status, 502);
      assert.equal((await half.json()).half, true);
      assert.deepEqual(teamsOf(e, 'checkout/carts'), []);
      assert.deepEqual((await openMerges(e)).map((m) => [m.id, m.into, m.intoTeam]), [['checkout/carts', 'checkout/carts', 'shop']]);
      e.DB.sqlite.exec('INSERT INTO people (id, email, name, staff) VALUES (5, \'cy@staff.example\', \'Cy\', 1)');
      const { setPersonFollowBy } = await import('../src/follows.js');
      assert.ok((await setPersonFollowBy(e, {
        person: 5, kind: 'area', target: 'checkout/carts', follow: true,
      })).error);
      // Asked again: it goes on from its row, and creates the file where it was going.
      assert.equal((await transfer(e)).status, 200);
      assert.deepEqual(teamsOf(e, 'checkout/carts'), ['shop']);
      assert.match(srv.show('kb-team-shop', 'areas/checkout/carts.md'), /confirmed: \{ by: lee/);
      assert.deepEqual(rowOf(e), { into_path: 'checkout/carts', deleted: 1, done: 1 });
      assert.deepEqual(await openMerges(e), []);
    } finally {
      await srv.close();
    }
  });

  it('is offered on the page where Clef would put a topic elsewhere', async () => {
    const { srv, e } = await kbs();
    try {
      e.DB.sqlite.exec(`INSERT INTO topic_teams (path, what, team, p, runner, runner_p, prior, by, decided_at, tried_at)
        VALUES ('checkout/carts', 'carts that lose their items', 'shop', 0.9, 'edge', 0.3, 'edge', 'clef', '${NOW.toISOString()}', '${NOW.toISOString()}')`);
      const url = new URL('https://opspile.example/api/topics');
      const res = await api(new Request(url), e, url, { viewer: ADMIN });
      const body = await res.json();
      assert.deepEqual(body.teamPicks['checkout/carts'], {
        team: 'shop', p: 0.9, runner: 'edge', runner_p: 0.3, prior: 'edge', by: 'clef', at: NOW.toISOString(),
      });
    } finally {
      await srv.close();
    }
  });
});
