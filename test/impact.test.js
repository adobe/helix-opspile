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
 * How opspile gets cases moving (src/impact.js, src/survival.js): times to an event with the
 * cases still waiting counted for as long as they waited, the groups a case falls in by what was
 * known when it is followed from, and the report over made-up customers, people and threads.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hazardRatio, kaplanMeier } from '../src/survival.js';
import {
  armImpact, caseSubjects, experimentImpact, FOLLOW_DAYS, followCases, impactReport, periodOf,
  ratioOf,
} from '../src/impact.js';
import { withImpact } from '../src/cogs/report.js';
import {
  armFacts, checkMetric, FACTS, metricValue,
} from '../src/experimentmetrics.js';
import { d1 } from './d1.js';

const H = 3600000;
const DAY = 24 * H;

/** A seeded random number, the same on every run. */
function random(seed) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % (2 ** 32);
    return s / 2 ** 32;
  };
}

describe('times to an event', () => {
  it('count a case still waiting for as long as it waited, and say no median before half', () => {
    const k = kaplanMeier([
      { t: 1, e: true }, { t: 2, e: false }, { t: 3, e: true }, { t: 4, e: false },
    ]);
    // 1 − (1 − 1/4)(1 − 1/2): the one at 3 h is one of two still waiting.
    assert.equal(k.within(3), 1 - 0.75 * 0.5);
    assert.equal(k.median, 3);
    const most = kaplanMeier([{ t: 1, e: true }, { t: 5, e: false }, { t: 6, e: false }]);
    assert.equal(most.median, null);
  });

  it('find the faster group faster, within an interval that grows with few customers', () => {
    const rnd = random(11);
    const subjects = [];
    for (let c = 0; c < 40; c += 1) {
      for (let i = 0; i < 12; i += 1) {
        const x = i % 2;
        const t = -Math.log(1 - rnd()) / (x ? 0.2 : 0.1);
        const stop = 5 + rnd() * 40;
        subjects.push({
          t: Math.min(t, stop), e: t <= stop, x, c,
        });
      }
    }
    const hr = hazardRatio(subjects);
    assert.ok(hr.ratio > 1.5 && hr.ratio < 2.6, `ratio ${hr.ratio}`);
    assert.ok(hr.lo > 1 && hr.hi > hr.ratio);
    // The same subjects in four customers: as sure of the ratio, far less of its interval.
    const few = hazardRatio(subjects.map((s) => ({ ...s, c: s.c % 5 })));
    assert.ok(few.hi - few.lo > 0);
    assert.equal(hazardRatio(subjects.slice(0, 8)), null);
  });

  it('give no answer, not "no change", where a group is too small', () => {
    const rows = [...Array(30)].map((_, i) => ({ x: i < 3 ? 1 : 0, c: i, y: i % 2 === 0 }));
    assert.equal(ratioOf(rows).effect, null);
    assert.equal(ratioOf(rows).verdict, 'none');
  });
});

/** A case as `followCases` gets it, with its messages and judgements. */
function oneCase({
  replyBy = 5, replyAt = 2, resolvedAt = null, urgency = [],
} = {}) {
  const start = Date.parse('2026-12-01T09:00:00Z');
  const at = (h) => new Date(start + h * H).toISOString();
  const cases = [{
    entry: 'slack:E1:C1:1.1',
    org: 'acme',
    team: 'edge',
    channel: 'C1',
    members: [{
      thread: 'slack:E1:C1:1.1', source: 'slack', tenant: 'E1', channel_id: 'C1', root_id: '1.1',
    }],
  }];
  const ev = {
    messages: [
      {
        thread: 'slack:E1:C1:1.1', at: at(0), staff: 0, person: 9,
      },
      {
        thread: 'slack:E1:C1:1.1', at: at(replyAt), staff: 1, person: replyBy,
      },
    ],
    appPosts: [],
    agentPosts: [],
    judged: [
      ...(resolvedAt === null ? [] : [{
        thread: 'slack:E1:C1:1.1', question: 'resolved', source: 'clef', who: '', through: at(resolvedAt), value: 0.8,
      }]),
      ...urgency.map(([h, v]) => ({
        thread: 'slack:E1:C1:1.1', question: 'urgency', source: 'clef', who: '', through: at(h), value: v,
      })),
    ],
    tools: [],
    pins: [],
    checkers: new Set(),
  };
  return { cases: followCases(cases, ev), start };
}

describe('a case, as followed', () => {
  it('is followed from Adobe\'s first reply, in the group its replier decides', () => {
    const { cases, start } = oneCase({ resolvedAt: 26 });
    const now = start + 20 * DAY;
    const s = caseSubjects(cases, (c) => (c.first.person === 5 ? 1 : 0), now);
    assert.equal(s.faster.length, 1);
    assert.equal(s.faster[0].x, 1);
    assert.equal(s.faster[0].e, true);
    assert.equal(s.faster[0].t, 24);
    assert.deepEqual(s.likely, [{ x: 1, c: 'acme', y: true }]);
  });

  it('leaves out a case resolved before anyone from Adobe replied', () => {
    const { cases, start } = oneCase({ replyAt: 5, resolvedAt: 1 });
    assert.equal(caseSubjects(cases, () => 1, start + 20 * DAY).faster.length, 0);
  });

  it('is still waiting where nothing resolved it yet, and calms when its urgency falls', () => {
    const { cases, start } = oneCase({ urgency: [[0, 2.7], [10, 1.2]] });
    const now = start + 3 * DAY;
    const s = caseSubjects(cases, () => 0, now);
    assert.equal(s.faster[0].e, false);
    assert.equal(s.faster[0].t, 70);
    assert.deepEqual(s.deescalate.map((r) => [r.t, r.e]), [[8, true]]);
    // Not a week since the reply: not counted for `likely` yet.
    assert.equal(s.likely.length, 0);
  });
});

describe('the Impact view\'s numbers', () => {
  it('takes the period from the address, a known length or two days', () => {
    const now = Date.parse('2026-12-18T10:00:00Z');
    assert.deepEqual(periodOf(new URL('https://x/?days=28'), now), { from: '2026-11-21', to: '2026-12-18', days: 28 });
    assert.equal(periodOf(new URL('https://x/?days=3'), now).days, 56);
    assert.deepEqual(periodOf(new URL('https://x/?from=2026-12-01&to=2026-12-07'), now), { from: '2026-12-01', to: '2026-12-07', days: null });
  });

  /**
   * Made-up cases of four customers, answered by two people: Ada on the days she used opspile
   * (even days), Ben never; Ada's cases are resolved a day after they began, Ben's in ten.
   */
  function seeded(now) {
    const DB = d1({
      people: [
        {
          id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1,
        },
        {
          id: 2, email: 'ben@staff.example', name: 'Ben', staff: 1,
        },
        { id: 9, email: 'cy@customer.example', name: 'Cy' },
      ],
    });
    const run = (sql, ...a) => DB.sqlite.prepare(sql).run(...a);
    const orgs = ['acme', 'globex', 'initech', 'umbrella', 'hooli', 'stark'];
    let n = 0;
    for (let d = 0; d < 40; d += 1) {
      for (let k = 0; k < 3; k += 1) {
        n += 1;
        const start = now - (45 - d) * DAY + k * H;
        const at = (h) => new Date(start + h * H).toISOString();
        const key = `slack:E1:C${n % 6}:${n}.1`;
        const person = (d + k) % 2 === 0 ? 1 : 2;
        run(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, path,
            root_at, last_at, any_at, updated_at) VALUES (?, 'slack', 'E1', ?, ?, ?, 'edge',
            'channel', 'p/', ?, ?, ?, ?)`, key, `C${n % 6}`, `${n}.1`, orgs[n % 6], at(0), at(1), at(1), at(1));
        run(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff, person, counted)
          VALUES ('slack', 'E1', ?, ?, ?, ?, 0, 9, 1)`, `C${n % 6}`, `${n}.1`, key, at(0));
        run(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff, person, counted)
          VALUES ('slack', 'E1', ?, ?, ?, ?, 1, ?, 1)`, `C${n % 6}`, `${n}.2`, key, at(person === 1 ? 0.5 : 2), person);
        run(`INSERT INTO judgements (thread, question, source, who, through, value, at)
          VALUES (?, 'resolved', 'clef', '', ?, 0.9, ?)`, key, at(person === 1 ? 24 : 240), at(person === 1 ? 24 : 240));
        if (person === 1) {
          run('INSERT OR IGNORE INTO signins (person, day, via, at) VALUES (1, ?, \'web\', ?)', at(0.5).slice(0, 10), at(0.5));
          run('INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at) VALUES (?, \'kb_write\', ?)', key, at(0.1));
        } else {
          run('INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at) VALUES (?, \'search_knowledge\', ?)', key, at(0.1));
        }
      }
    }
    return { DB, STAFF_DOMAINS: 'staff.example' };
  }

  it('answers each question for the cases worked with opspile against those without', async () => {
    const now = Date.parse('2026-12-18T10:00:00Z');
    const e = seeded(now);
    const r = await impactReport(e, new URL('https://x/api/admin/cogs/impact?days=56'), { now });
    const q = Object.fromEntries(r.questions.map((x) => [x.id, x]));
    assert.equal(r.usage.cases, 120);
    assert.equal(r.usage.answered, 120);
    assert.equal(q.faster.verdict, 'better');
    assert.ok(q.faster.effect.change > 1);
    assert.equal(q.faster.groups.with.median, 23.5);
    assert.equal(q.likely.groups.with.mean, 1);
    assert.equal(q.likely.groups.without.mean, 0);
    // Ada and Ben each answered on one kind of day only: no one to compare with themselves.
    assert.equal(q.response.effect, null);
    assert.equal(q.reach.effect, null);
    // The tool used early on Ada's cases: they moved sooner, as an association.
    const tool = r.drivers.tools.find((t) => t.tool === 'kb_write');
    assert.equal(tool.cases, 60);
    assert.equal(tool.effects.faster.verdict, 'better');
    // An experiment's arms are compared over the cases that began in its window.
    assert.ok(r.drivers.experiments.some((x) => x.id === 'dream' && x.cases > 0));
  });

  it('fails where D1 does, rather than answering with nothing', async () => {
    const refused = async () => {
      throw new Error('D1_ERROR: overloaded');
    };
    const statement = { all: refused, first: refused, run: refused };
    const e = { DB: { prepare: () => ({ ...statement, bind: () => statement }) } };
    await assert.rejects(impactReport(e, new URL('https://x/api/admin/cogs/impact'), { now: Date.now() }), /overloaded/);
  });
});

describe('the impact as an experiment\'s metrics', () => {
  it('counts an arm\'s cases: answered, worked with opspile, paces over their case-days', () => {
    const { cases, start } = oneCase({ resolvedAt: 26, urgency: [[0, 2.6], [8, 1]] });
    const counted = armImpact(cases, () => true, () => true, start + 20 * DAY);
    assert.deepEqual(counted, {
      answered: 1,
      worked: 1,
      followed: 1,
      resolved: 1,
      followed_days: 1,
      week_cases: 1,
      resolved_week: 1,
      escalated: 1,
      calmed: 1,
      escalated_days: 0.25,
      waiting: 1,
      replied: 1,
      waiting_days: 2 / 24,
    });
    assert.equal(armImpact(cases, () => false, () => true, start + 20 * DAY).answered, 0);
  });

  it('is read as the facts a metric is a ratio of, its pace as uncertain as its events', () => {
    const outcomes = withImpact({ prompt: { full: { answered: 3 } } }, {
      prompt: { full: { resolved: 4, followed_days: 8 } },
      'astra-63': { control: { resolved: 1, followed_days: 2 } },
    });
    assert.equal(outcomes.prompt.full.answered, 3);
    assert.deepEqual(Object.keys(outcomes['astra-63'].control), ['impact']);
    const facts = armFacts({ outcomes: outcomes.prompt.full });
    assert.equal(facts.impact_resolved, 4);
    const pace = { num: 'impact_resolved', den: 'impact_followed_days', type: 'ratio' };
    assert.deepEqual(metricValue(pace, facts), { value: 0.5, v: 0.25 });
    assert.equal(checkMetric({ id: 'resolution_pace', label: 'Pace', ...pace }).error, undefined);
  });

  it('gives each arm of an experiment its own cases, a vendor\'s none', async () => {
    const now = Date.parse('2026-12-18T10:00:00Z');
    const DB = d1({
      people: [{
        id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1,
      }],
    });
    const run = (sql, ...a) => DB.sqlite.prepare(sql).run(...a);
    run('INSERT INTO orgs (slug, name, type, updated_at) VALUES (\'initech\', \'Initech\', \'vendor\', \'2026-12-01\')');
    const x = {
      id: 'trial', from: '2026-12-01T00:00:00Z', until: '2026-12-15T00:00:00Z', arms: [{ id: 'a' }, { id: 'b' }], pinned: true,
    };
    ['acme', 'acme', 'initech'].forEach((org, i) => {
      const key = `slack:E1:C${i}:${i}.1`;
      const at = (h) => new Date(Date.parse('2026-12-05T09:00:00Z') + h * H).toISOString();
      run(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind, path,
          root_at, last_at, any_at, updated_at) VALUES (?, 'slack', 'E1', ?, ?, ?, 'edge', 'channel',
          'p/', ?, ?, ?, ?)`, key, `C${i}`, `${i}.1`, org, at(0), at(1), at(1), at(1));
      run(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff, person, counted)
        VALUES ('slack', 'E1', ?, ?, ?, ?, 0, NULL, 1)`, `C${i}`, `${i}.1`, key, at(0));
      run(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff, person, counted)
        VALUES ('slack', 'E1', ?, ?, ?, ?, 1, 1, 1)`, `C${i}`, `${i}.2`, key, at(1));
      run('INSERT INTO agent_arms (name, experiment, arm, at) VALUES (?, \'trial\', ?, ?)', key, i === 1 ? 'b' : 'a', at(0));
    });
    const impact = await experimentImpact({ DB }, { from: '2026-12-01', to: '2026-12-18' }, () => true, now, [x]);
    assert.equal(impact.trial.a.answered, 1, 'the vendor\'s case is not a customer\'s');
    assert.equal(impact.trial.b.answered, 1);
    assert.equal(impact.trial.a.worked, 0);
    // And not in the Impact view's cases either, as its posts are not.
    const r = await impactReport({ DB }, new URL('https://x/?from=2026-12-01&to=2026-12-18'), { now });
    assert.equal(r.usage.cases, 2);
  });
});

describe('the impact metrics\' finality', () => {
  it('counts nothing after the window\'s end and its follow-up, however late the reply', () => {
    // The customer writes on day 0, Adobe first replies on day 2, it is resolved on day 32: the
    // follow-up closes on day 30 (a window that ended on day 0, and 30 days).
    const start = Date.parse('2026-12-01T09:00:00Z');
    const { cases } = oneCase({ replyAt: 48, resolvedAt: 32 * 24 });
    const close = start + 30 * DAY;
    const at = (d) => armImpact(cases, () => true, () => true, start + d * DAY, close);
    const final = at(30);
    assert.deepEqual(at(31), final);
    assert.deepEqual(at(40), final);
    assert.equal(final.resolved, 0);
    assert.equal(final.followed_days, 28);
    assert.equal(final.week_cases, 1);
    // Without the cut, day 32 would have changed it.
    assert.equal(armImpact(cases, () => true, () => true, start + 32 * DAY).resolved, 1);
  });

  it('leaves out a case first answered after the follow-up closed', () => {
    const start = Date.parse('2026-12-01T09:00:00Z');
    const { cases } = oneCase({ replyAt: 31 * 24 });
    const counted = armImpact(cases, () => true, () => true, start + 40 * DAY, start + 30 * DAY);
    assert.equal(counted.answered, 0);
    assert.equal(counted.followed, 0);
    assert.equal(counted.waiting, 1);
    assert.equal(counted.replied, 0);
    assert.equal(counted.waiting_days, 30);
  });
});

describe('every impact fact', () => {
  it('says when it settles: the window\'s end and the follow-up', () => {
    const impact = Object.entries(FACTS).filter(([id]) => id.startsWith('impact_'));
    assert.ok(impact.length > 10);
    for (const [id, f] of impact) {
      assert.equal(f.horizon, FOLLOW_DAYS, id);
    }
  });
});
