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

/*
 * What a follow catches (src/followcounts.js): the daily count of each followed technology and
 * area, the teams told when it moved or its target is gone, a failed count that writes nothing,
 * two runs at once that tell once, and the reports as threads of the teams' managers' inboxes.
 * docs/models/FollowCounts.tla.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  causeOf, KEPT, movesOf, personNotes, reportSnapshot, sweepFollowCounts, takeSnapshot,
} from '../src/followcounts.js';
import { compileAreas } from '../src/areas.js';
import { compileCatalog, storeCatalog } from '../src/catalog.js';
import { followState } from '../src/following.js';
import { requestEntries, requestThread, resolveRequest } from '../src/requestthreads.js';
import { openAsked } from '../src/waiting.js';
import { d1 } from './d1.js';

// Made-up teams, people, products, topics and threads only.
const person = (id, name, teams) => ({
  id, email: `${name.toLowerCase()}@staff.example`, name, staff: 1, teams,
});
const ADA = person(1, 'Ada', ['sites']);
const BO = person(2, 'Bo', ['sites']);
const CY = person(3, 'Cy', ['admin']);
const DEE = person(4, 'Dee', ['loose']);
const viewer = (p, role = 'member') => ({
  id: p.id, email: p.email, name: p.name, teams: p.teams.map((slug) => ({ slug, role })),
});
const DAY = 86400_000;
const T0 = new Date('2026-12-09T06:00:00Z');
const T1 = new Date(T0.getTime() + DAY);
const T2 = new Date(T0.getTime() + 2 * DAY);
const iso = (d) => d.toISOString();

/** The logs of `fn`, parsed, with console silenced meanwhile. */
async function logsOf(fn) {
  const { log, warn, error } = console;
  const out = [];
  console.log = (s) => out.push(JSON.parse(s));
  console.warn = () => {};
  console.error = () => {};
  try {
    await fn();
  } finally {
    Object.assign(console, { log, warn, error });
  }
  return out;
}

/** What `fn` answers, with console silenced meanwhile. */
async function hush(fn) {
  let out;
  await logsOf(async () => {
    out = await fn();
  });
  return out;
}

function world() {
  const DB = d1({
    teams: [
      { slug: 'admin', name: 'Admin' }, { slug: 'sites', name: 'Sites ops' },
      { slug: 'loose', name: 'Loose team' },
    ],
    people: [ADA, BO, CY, DEE],
  });
  const db = DB.sqlite;
  db.exec(`UPDATE team_members SET role = 'manager' WHERE person = ${ADA.id}`);
  db.exec(`INSERT INTO tech_stack (team, tech, name, description, path) VALUES
    ('sites', 'vendor/deploy', 'Deploy tool', 'the deploy tool', 'products/vendor/deploy.md'),
    ('sites', 'vendor/cloud', 'Cloud service', 'the cloud service', 'products/vendor/cloud.md'),
    ('admin', 'vendor/cloud', 'Cloud', 'the cloud service', 'products/vendor/cloud.md')`);
  db.exec(`INSERT INTO areas (team, id, name, what, enabled, path) VALUES
    ('sites', 'caching', 'Caching', 'caching', 1, 'areas/caching.md')`);
  db.exec(`INSERT INTO knowledge_bases (repo, kind, slug, created_at, catalog_commit) VALUES
    ('kb-team-sites', 'team', 'sites', 't', 'c1'), ('kb-team-admin', 'team', 'admin', 't', 'a1')`);
  const at = iso(new Date(T0.getTime() - 30 * DAY));
  // Sites ops follows the deploy tool, the cloud service and a topic, from before; Loose team (no
  // manager) a product no catalog has any more; Bo the deploy tool, and a topic that is gone.
  db.exec(`INSERT INTO team_follows (team, tech, added_by, added_at) VALUES
    ('sites', 'vendor/deploy', 'ada@staff.example', '${at}'),
    ('sites', 'vendor/cloud', 'ada@staff.example', '${at}'),
    ('loose', 'vendor/retired', 'dee@staff.example', '${at}')`);
  db.exec(`INSERT INTO team_follows_by (team, kind, target, added_by, added_at) VALUES
    ('sites', 'area', 'caching', 'ada@staff.example', '${at}')`);
  db.exec(`INSERT INTO person_follows (person, tech, added_at) VALUES (${BO.id}, 'vendor/deploy', '${at}')`);
  db.exec(`INSERT INTO person_follows_by (person, kind, target, added_at) VALUES
    (${BO.id}, 'area', 'old-topic', '${at}')`);
  return { DB, ROOMS: null, STAFF_DOMAINS: 'staff.example' };
}

let seq = 0;
/** `n` conversations begun `daysAgo` before `now`, each showing `tech` or in `area`. */
function threads(env, n, {
  tech = null, area = null, daysAgo = 10, now = T0,
} = {}) {
  const root = iso(new Date(now.getTime() - daysAgo * DAY));
  for (let i = 0; i < n; i += 1) {
    seq += 1;
    const key = `slack:E1:C1:${seq}.1`;
    env.DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org,
        team, kind, path, root_at, last_at, any_at, messages, updated_at)
      VALUES (?, 'slack', 'E1', 'C1', ?, 'acme', 'sites', 'channel', 'p/', ?, ?, ?, 1, ?)`)
      .run(key, `${seq}.1`, root, root, root, root);
    env.DB.sqlite.prepare(`INSERT INTO labels (thread, labeled_through, model, labeled_at)
      VALUES (?, ?, 'm', ?)`).run(key, root, root);
    if (tech) {
      env.DB.sqlite.prepare('INSERT INTO thread_tech (thread, tech, p) VALUES (?, ?, 0.9)').run(key, tech);
    }
    if (area) {
      env.DB.sqlite.prepare('INSERT INTO thread_areas (thread, area, p) VALUES (?, ?, 0.9)').run(key, area);
    }
  }
}

const reports = (env) => env.DB.sqlite.prepare(`SELECT team, kind, target, what, day, before,
  after, status, cause FROM follow_reports ORDER BY team, kind, target, day`).all().map((r) => ({ ...r }));

describe('what a follow catches', () => {
  it('moves: more than a tenth and at least five threads, either way', () => {
    const m = (b, a) => movesOf(new Map([['tech:x', { threads: b, gone: 0 }]]), new Map([['tech:x', { threads: a, gone: 0 }]]));
    assert.deepEqual(m(6, 130), [{
      kind: 'tech', target: 'x', before: 6, after: 130,
    }]);
    assert.equal(m(100, 80).length, 1);
    assert.equal(m(100, 108).length, 0, 'under a tenth');
    assert.equal(m(10, 14).length, 0, 'fewer than five threads');
    assert.equal(m(0, 5).length, 1, 'from none');
    assert.equal(movesOf(new Map(), new Map([['tech:x', { threads: 9, gone: 0 }]])).length, 0, 'not counted before');
  });

  it('cause: a compile of a catalog, a relabel', () => {
    const prev = { catalog: '{"sites":"c1","admin":"a1"}' };
    assert.equal(causeOf(prev, { catalog: '{"sites":"c1","admin":"a1"}', total: 100, relabeled: 3 }), null);
    assert.deepEqual(causeOf(prev, { catalog: '{"sites":"c2","admin":"a1"}', total: 100, relabeled: 40 }), {
      catalog: ['sites'], relabeled: 40, total: 100,
    });
  });

  it('counts daily, tells the teams that followed it of a move, with the likely cause', async () => {
    const env = world();
    threads(env, 6, { tech: 'vendor/deploy' });
    threads(env, 40, { tech: 'vendor/cloud' });
    threads(env, 20, { area: 'caching' });
    // Older than the window: not counted.
    threads(env, 9, { tech: 'vendor/deploy', daysAgo: 200 });
    const first = await logsOf(() => sweepFollowCounts(env, T0));
    assert.deepEqual(env.DB.sqlite.prepare('SELECT kind, target, threads, gone FROM follow_counts ORDER BY kind, target').all().map((r) => ({ ...r })), [
      {
        kind: 'area', target: 'caching', threads: 20, gone: 0,
      },
      {
        kind: 'area', target: 'old-topic', threads: 0, gone: 1,
      },
      {
        kind: 'tech', target: 'vendor/cloud', threads: 40, gone: 0,
      },
      {
        kind: 'tech', target: 'vendor/deploy', threads: 6, gone: 0,
      },
      {
        kind: 'tech', target: 'vendor/retired', threads: 0, gone: 1,
      },
    ]);
    // No day before: no move, but the gone ones are told (Loose team), and logged (Bo's topic).
    assert.deepEqual(reports(env).map((r) => [r.team, r.target, r.what]), [['loose', 'vendor/retired', 'gone']]);
    assert.ok(first.some((l) => l.route === 'follows' && l.gone?.target === 'old-topic' && l.people === 1));

    // The next day the deploy tool is split out of the cloud service and the threads relabeled.
    env.DB.sqlite.exec(`UPDATE knowledge_bases SET catalog_commit = 'c2' WHERE slug = 'sites';
      UPDATE labels SET labeled_at = '${iso(new Date(T1.getTime() - 3600_000))}';
      DELETE FROM thread_tech WHERE tech = 'vendor/cloud' AND rowid IN (SELECT rowid FROM thread_tech
        WHERE tech = 'vendor/cloud' LIMIT 10)`);
    threads(env, 120, { tech: 'vendor/deploy', now: T1 });
    const logs = await logsOf(() => sweepFollowCounts(env, T1));
    const moved = reports(env).filter((r) => r.what === 'moved');
    assert.deepEqual(moved.map((r) => [r.team, r.target, r.before, r.after]), [
      ['sites', 'vendor/cloud', 40, 30],
      ['sites', 'vendor/deploy', 6, 126],
    ]);
    const cause = JSON.parse(moved[0].cause);
    assert.deepEqual(cause.catalog, ['sites']);
    assert.ok(cause.relabeled >= 0.1 * cause.total, 'a relabel');
    // Bo follows it too: logged with the teams, no report of his own.
    const line = logs.find((l) => l.moved?.target === 'vendor/deploy');
    assert.deepEqual([line.teams, line.people], [['sites'], 1]);

    // Again the same day: nothing new.
    assert.deepEqual(await logsOf(() => sweepFollowCounts(env, new Date(T1.getTime() + 3600_000)))
      .then(() => reports(env).length), 3);
  });

  it('a failed count writes no snapshot, and the next run counts', async () => {
    const env = world();
    threads(env, 8, { tech: 'vendor/deploy' });
    const real = env.DB.prepare.bind(env.DB);
    const failing = {
      ...env,
      DB: {
        ...env.DB,
        prepare: (sql) => {
          if (/COUNT\(DISTINCT COALESCE/.test(sql)) {
            throw new Error('D1_ERROR: overloaded');
          }
          return real(sql);
        },
        batch: env.DB.batch.bind(env.DB),
      },
    };
    await assert.rejects(() => sweepFollowCounts(failing, T0), /overloaded/);
    assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM follow_snapshots').get().n, 0);
    assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM follow_counts').get().n, 0);
    await logsOf(() => sweepFollowCounts(env, T0));
    assert.equal(env.DB.sqlite.prepare("SELECT threads FROM follow_counts WHERE target = 'vendor/deploy'").get().threads, 8);
  });

  it('two runs at once store one snapshot and tell once', async () => {
    const env = world();
    threads(env, 10, { tech: 'vendor/deploy' });
    await logsOf(() => sweepFollowCounts(env, T0));
    threads(env, 30, { tech: 'vendor/deploy', now: T1 });
    // Two runs of the next day at once, a moment apart: each counts, one snapshot is stored.
    await logsOf(() => Promise.all([
      takeSnapshot(env, T1), takeSnapshot(env, new Date(T1.getTime() + 1000)),
    ]));
    assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM follow_snapshots').get().n, 2);
    // The second's counts differ (a thread more): the stored ones are the first run's alone.
    threads(env, 1, { tech: 'vendor/deploy', now: T1 });
    await logsOf(() => Promise.all([reportSnapshot(env, '2026-12-10', T1), reportSnapshot(env, '2026-12-10', T1)]));
    assert.deepEqual(reports(env).filter((r) => r.what === 'moved').map((r) => [r.target, r.before, r.after]), [['vendor/deploy', 10, 40]]);
  });

  it('a run that died before its reports leaves them for the next', async () => {
    const env = world();
    threads(env, 10, { tech: 'vendor/deploy' });
    await logsOf(() => sweepFollowCounts(env, T0));
    threads(env, 30, { tech: 'vendor/deploy', now: T1 });
    await logsOf(() => takeSnapshot(env, T1));
    assert.equal(reports(env).filter((r) => r.what === 'moved').length, 0);
    await logsOf(() => sweepFollowCounts(env, new Date(T1.getTime() + 1200_000)));
    assert.equal(reports(env).filter((r) => r.what === 'moved').length, 1);
  });

  it('a snapshot left unreported is reported on a later day, before that day\'s own', async () => {
    const env = world();
    threads(env, 10, { tech: 'vendor/deploy' });
    await logsOf(() => sweepFollowCounts(env, T0));
    threads(env, 30, { tech: 'vendor/deploy', now: T1 });
    // The run of the 10th stores its snapshot and dies; every run of that day fails to report it.
    await logsOf(() => takeSnapshot(env, T1));
    threads(env, 60, { tech: 'vendor/deploy', now: T2 });
    const out = await hush(() => sweepFollowCounts(env, T2));
    assert.deepEqual(out.pending, ['2026-12-10']);
    assert.deepEqual(reports(env).filter((r) => r.what === 'moved').map((r) => [r.day, r.before, r.after]), [
      ['2026-12-10', 10, 40],
      ['2026-12-11', 40, 100],
    ]);
    assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM follow_snapshots WHERE reported_at IS NULL').get().n, 0);
  });

  it('a day whose reports keep failing is logged once a day, tried every run, and holds up nothing', async () => {
    const env = world();
    threads(env, 10, { tech: 'vendor/deploy' });
    await logsOf(() => sweepFollowCounts(env, T0));
    threads(env, 30, { tech: 'vendor/deploy', now: T1 });
    await logsOf(() => takeSnapshot(env, T1));
    // The 10th's reports fail, every time (a batch D1 turns away); the other days' do not.
    const bad = { on: true };
    const real = env.DB.prepare.bind(env.DB);
    const failing = {
      ...env,
      DB: {
        ...env.DB,
        prepare: (sql) => {
          const st = real(sql);
          return /SET reported_at/.test(sql) ? {
            ...st,
            bind: (...a) => {
              if (bad.on && a[1] === '2026-12-10') {
                throw new Error('D1_ERROR: too complex');
              }
              return st.bind(...a);
            },
          } : st;
        },
        batch: env.DB.batch.bind(env.DB),
      },
    };
    const errors = [];
    const run = async (at) => {
      const { log, error } = console;
      console.log = () => {};
      console.error = (x) => errors.push(JSON.parse(x));
      try {
        return await sweepFollowCounts(failing, at);
      } finally {
        Object.assign(console, { log, error });
      }
    };
    // Three runs of the 11th: today's snapshot is taken and reported all the same, the 10th is
    // tried each time, and its error is logged once.
    const first = await run(T2);
    assert.deepEqual(first.failed, ['2026-12-10']);
    await run(new Date(T2.getTime() + 1200_000));
    await run(new Date(T2.getTime() + 2400_000));
    assert.deepEqual(errors.map((e) => [e.route, e.report, e.day]), [['follows', 'error', '2026-12-10']]);
    const snaps = () => env.DB.sqlite.prepare('SELECT day, reported_at IS NOT NULL AS done, error FROM follow_snapshots ORDER BY day')
      .all().map((r) => [r.day, r.done, r.error]);
    assert.deepEqual(snaps(), [
      ['2026-12-09', 1, null], ['2026-12-10', 0, 'D1_ERROR: too complex'], ['2026-12-11', 1, null],
    ]);
    // The next day it is logged again, once.
    await run(new Date(T2.getTime() + DAY));
    assert.equal(errors.length, 2);
    // Once D1 takes it, it is reported and its error cleared.
    bad.on = false;
    await run(new Date(T2.getTime() + DAY + 1200_000));
    assert.deepEqual(snaps()[1], ['2026-12-10', 1, null]);
    assert.ok(reports(env).some((r) => r.what === 'moved' && r.day === '2026-12-10'));
  });

  it('a gone follow is told once, kept stays quiet, and is back when a team has it again', async () => {
    const env = world();
    await logsOf(() => sweepFollowCounts(env, T0));
    const gone = () => env.DB.sqlite.prepare("SELECT id, status FROM follow_reports WHERE what = 'gone'").all().map((r) => ({ ...r }));
    assert.deepEqual(gone().map((r) => r.status), ['open']);
    // Cy of the admin team has it: Loose team has no manager.
    const key = `request:follow:${gone()[0].id}`;
    const res = await hush(() => resolveRequest(env, viewer(CY), { key, action: 'keep' }));
    assert.equal(res.status, 200);
    await logsOf(() => sweepFollowCounts(env, T1));
    assert.deepEqual(gone().map((r) => r.status), ['kept'], 'not told again');
    env.DB.sqlite.exec(`INSERT INTO tech_stack (team, tech, name, description, path) VALUES
      ('loose', 'vendor/retired', 'Retired', 'it', 'products/vendor/retired.md')`);
    await logsOf(() => sweepFollowCounts(env, T2));
    assert.deepEqual(gone().map((r) => r.status), ['back']);
    // Never unfollowed for them.
    assert.ok(env.DB.sqlite.prepare("SELECT 1 FROM team_follows WHERE team = 'loose'").get());
  });

  it('keeps the newest snapshots', async () => {
    const env = world();
    for (let i = 0; i < KEPT + 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await logsOf(() => sweepFollowCounts(env, new Date(T0.getTime() + i * DAY)));
    }
    assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM follow_snapshots').get().n, KEPT);
    assert.equal(env.DB.sqlite.prepare('SELECT COUNT(DISTINCT day) AS n FROM follow_counts').get().n, KEPT);
  });

  it('is a thread of the team managers\' inboxes, counted, and Unfollow ends the follow', async () => {
    const env = world();
    threads(env, 6, { tech: 'vendor/deploy' });
    await logsOf(() => sweepFollowCounts(env, T0));
    threads(env, 60, { tech: 'vendor/deploy', now: T1 });
    await logsOf(() => sweepFollowCounts(env, T1));
    const mine = (await requestEntries(env, viewer(ADA, 'manager'), { mine: true })).threads;
    const t = mine.find((x) => x.thread.startsWith('request:follow:'));
    assert.equal(t.title, 'Deploy tool: 6 → 66 threads');
    assert.equal(t.team, 'sites');
    assert.equal(t.request.open, true);
    assert.equal((await openAsked(env, viewer(ADA, 'manager'))).open, 1);
    // Bo is on the team, not its manager; Dee's team is another.
    assert.equal((await requestEntries(env, viewer(BO), { mine: true })).threads
      .filter((x) => x.thread.startsWith('request:follow:')).length, 0);
    assert.equal(await requestThread(env, viewer(DEE, 'manager'), t.thread), null);
    const thread = await requestThread(env, viewer(ADA, 'manager'), t.thread);
    const { body } = thread.messages[0];
    assert.match(body, /\*\*Deploy tool\*\*, a product Sites ops follows, catches \*\*66 threads\*\*/);
    assert.match(body, /no catalog or areas were compiled again, and no relabel/);
    assert.doesNotMatch(body, /acme/i, 'no customer');
    assert.deepEqual(thread.request.actions.map((a) => a.id), ['seen', 'unfollow']);
    const res = await hush(() => resolveRequest(env, viewer(ADA, 'manager'), { key: t.thread, action: 'unfollow' }));
    assert.equal(res.status, 200);
    assert.equal(env.DB.sqlite.prepare("SELECT 1 FROM team_follows WHERE team = 'sites' AND tech = 'vendor/deploy'").get(), undefined);
    assert.equal((await openAsked(env, viewer(ADA, 'manager'))).open, 0);
  });

  it('a follow ended elsewhere ends its report', async () => {
    const env = world();
    threads(env, 6, { tech: 'vendor/deploy' });
    await logsOf(() => sweepFollowCounts(env, T0));
    threads(env, 60, { tech: 'vendor/deploy', now: T1 });
    await logsOf(() => sweepFollowCounts(env, T1));
    env.DB.sqlite.exec("DELETE FROM team_follows WHERE tech = 'vendor/deploy'");
    await logsOf(() => sweepFollowCounts(env, T2));
    assert.deepEqual(reports(env).filter((r) => r.what === 'moved').map((r) => r.status), ['unfollowed']);
  });

  it('a gone target that moved ends its report as moved, where to, not unfollowed', async () => {
    const env = world();
    env.DB.sqlite.exec(`INSERT INTO team_follows_by (team, kind, target, added_by, added_at)
      VALUES ('loose', 'area', 'seo-old', 'dee@staff.example', '2026-11-01T00:00:00Z')`);
    await logsOf(() => sweepFollowCounts(env, T0));
    const gone = () => env.DB.sqlite.prepare(`SELECT id, kind, target, status, moved_to FROM follow_reports
      WHERE team = 'loose' ORDER BY kind, target`).all().map((r) => ({ ...r }));
    assert.deepEqual(gone().map((r) => [r.kind, r.target, r.status]), [
      ['area', 'seo-old', 'open'], ['tech', 'vendor/retired', 'open'],
    ]);
    // Loose team writes the area and the product again, each listing the id it had: the compile
    // rewrites the follows to the new ids (topic_moves, tech_moves).
    const file = (type, title, old) => `---\ntype: ${type}\ntitle: ${title}\ndescription: ${title}\nmoved_from: [${old}]\n---\n\nIt.\n`;
    await logsOf(() => storeCatalog(env, { team: 'loose', repo: 'kb-team-loose', commit: 'l1' }, {
      ...compileCatalog([{ path: 'products/vendor/renewed.md', text: file('Product', 'Renewed', 'vendor/retired') }]),
      areas: compileAreas([{ path: 'areas/search.md', text: file('Area', 'Search', 'seo-old') }]),
    }));
    assert.ok(env.DB.sqlite.prepare("SELECT 1 FROM team_follows_by WHERE team = 'loose' AND target = 'search'").get());
    await logsOf(() => sweepFollowCounts(env, T1));
    assert.deepEqual(gone().map((r) => [r.target, r.status, r.moved_to]), [
      ['seo-old', 'moved', 'search'], ['vendor/retired', 'moved', 'vendor/renewed'],
    ]);
    // Its thread says where it went, for the admin team (Loose team has no manager).
    const t = await requestThread(env, viewer(CY), `request:follow:${gone()[0].id}`);
    assert.equal(t.request.status, 'moved');
    assert.match(t.messages.at(-1).body, /\*\*Moved\*\*.*\*\*Search\*\*/);
    assert.deepEqual(t.request.actions, []);
  });

  it('a person sees it in their menu\'s Following', async (t) => {
    const env = world();
    threads(env, 6, { tech: 'vendor/deploy' });
    await logsOf(() => sweepFollowCounts(env, T0));
    threads(env, 60, { tech: 'vendor/deploy', now: T1 });
    await logsOf(() => sweepFollowCounts(env, T1));
    assert.deepEqual(await personNotes(env, BO.id, T1), {
      'tech:vendor/deploy': {
        before: 6, after: 66, since: '2026-12-09', day: '2026-12-10',
      },
      'area:old-topic': { gone: true, day: '2026-12-10' },
    });
    // A week on, the move is no longer shown; the gone topic is.
    assert.deepEqual(Object.keys(await personNotes(env, BO.id, new Date(T1.getTime() + 8 * DAY))), ['area:old-topic']);
    // As of T1: the menu reads the notes of today, and the move shows for a week only.
    t.mock.timers.enable({ apis: ['Date'], now: T1 });
    assert.deepEqual(Object.keys((await followState(env, viewer(BO))).moved).sort(), ['area:old-topic', 'tech:vendor/deploy']);
  });
});
