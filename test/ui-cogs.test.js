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
 * The COGS chart's series by customer or team (ui/cogs.js, `seriesOf`): which have a colour of
 * their own, which are Shared and which Other. The page's own code, run in Node with what it needs
 * of the rest of the page stubbed.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SCRIPTS } from './ui.js';

const COGS = SCRIPTS['cogs.js'];
/** The Experiments page's script (ui/experiments.js), which has the experiments' tables. */
const EXPERIMENTS = SCRIPTS['experiments.js'];

/** The page's script (`js`) from the line starting with `from` up to `to`, run in Node. */
function piece(from, to, expose, globals = {}, js = COGS) {
  const a = js.indexOf(from);
  const b = js.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `${from} … ${to} not found`);
  // eslint-disable-next-line no-new-func
  return new Function(...Object.keys(globals), `${js.slice(a, b)}\nreturn { ${expose} };`)(
    ...Object.values(globals),
  );
}

const GROUPS = Array.from({ length: 10 }, (_, i) => `#c${i}`);
const esc = (s) => String(s ?? '');

/** `seriesOf` with `q` the page's filters. */
function seriesOf(q = {}) {
  const state = {
    q: {
      service: [], org: [], team: [], ...q,
    },
  };
  return piece('/** What `d` is by', '/**\n * Stacked bars', 'seriesOf', {
    state,
    esc,
    color: () => '#000',
    TM: { services: 'Services', orgs: 'Customers', teams: 'Teams' },
    GROUPS,
    OTHER: '(other)',
    GREY: '#888',
    SHARED_ORG: '(shared)',
    NO_TEAM: '(none)',
    orgName: (k) => `org ${k}`,
    teamName: (k) => `team ${k}`,
  }).seriesOf;
}

/** Customers c0 … c11, the first the biggest, all in the customer list. */
const ORGS = Array.from({ length: 12 }, (_, i) => ({ org: `c${i}`, name: `Customer ${i}`, flow: 12 - i }));

const answer = (by, groups, list = ORGS) => ({
  services: [],
  orgs: by === 'orgs' ? list : [],
  teams: by === 'teams' ? list.map(({ org, ...g }) => ({ ...g, team: org })) : [],
  chart: { by, unit: 'day', columns: [{ at: '2026-11-01', services: {}, groups }] },
});

describe('cogs: the chart by customer or team', () => {
  it('gives the biggest a colour each, the shared rows Shared and the rest Other', () => {
    const groups = { '': 10.5, '(other)': 1 };
    for (const g of ORGS.slice(0, 10)) {
      groups[g.org] = g.flow;
    }
    const { list, of, slots } = seriesOf()(answer('orgs', groups));
    assert.deepEqual(list.map((s) => s.series), ['g0', 'g1', 'shared', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8', 'g9', 'other']);
    assert.equal(list[0].name, 'Customer 0');
    assert.equal(list.at(-1).pick, '');
    assert.equal(slots.get('c9'), 9);
    assert.deepEqual(of({ groups: { c0: 1, x: 2, '(other)': 3 } }), { c0: 1, '(other)': 5 });
  });

  it('ranks what the chart has: a small customer picked is its own, not Other', () => {
    // Picked, c11 is the chart's one customer, though the list has it last of twelve.
    const { list, of } = seriesOf({ org: ['c11'] })(answer('orgs', { c11: 1 }));
    assert.deepEqual(list.map((s) => [s.id, s.name, s.series, s.on]), [['c11', 'Customer 11', 'g0', true]]);
    assert.deepEqual(of({ groups: { c11: 1 } }), { c11: 1 });
  });

  it('does the same for a team, and names one the list does not have', () => {
    const { list } = seriesOf({ team: ['c10'] })(answer('teams', { c10: 2, gone: 1 }));
    assert.deepEqual(list.map((s) => [s.id, s.name, s.series]), [
      ['c10', 'Customer 10', 'g0'], ['gone', 'team gone', 'g1'],
    ]);
  });
});

describe('cogs: the chart and the treemap move to a new answer', () => {
  const { flip } = piece('/** The keyframes that draw the rect', '/**\n * The old drawing', 'flip');

  it('draws the new rect where the old one was, and lets it go to where it is', () => {
    // A bar twice as tall as it was, its foot where it was: from half its height, at its foot.
    const [from, to] = flip({
      x: 10, y: 60, w: 20, h: 40,
    }, {
      x: 10, y: 20, w: 20, h: 80,
    });
    assert.equal(from.transform, 'translate(0px, 50px) scale(1, 0.5)');
    assert.equal(to.transform, 'none');
    // What is new grows from nothing at its foot.
    assert.equal(flip({
      x: 0, y: 100, w: 20, h: 0,
    }, {
      x: 0, y: 60, w: 20, h: 40,
    })[0].transform, 'translate(0px, 100px) scale(1, 0)');
  });

  it('leaves what has not moved alone, so an unchanged redraw animates nothing', () => {
    const box = {
      x: 1, y: 2, w: 3, h: 4,
    };
    assert.equal(flip(box, { ...box, y: 2.2 }), null);
  });

  it('keys the bars and the tiles by what they show, and moves none for less motion', () => {
    assert.match(COGS, /<g class="col" data-i="\$\{i\}" data-at="\$\{esc\(at\[i\]\.at\)\}">/);
    assert.match(COGS, /data-series="\$\{esc\(s\.series\)\}" data-k="\$\{esc\(s\.id\)\}"\/>/);
    assert.match(COGS, /function shapes\(\) \{\n {2}if \(REDUCED_MOTION\.matches/);
    assert.match(COGS, /function morph\(from\) \{\n {2}if \(!from \|\| REDUCED_MOTION\.matches/);
  });
});

describe('cogs: the big numbers\' trends', () => {
  const { trendBadge } = piece('/**\n * The big numbers\' trends', 'function kpis(d)', 'trendBadge', {
    esc,
    usd: (v) => `$${v.toFixed(2)}`,
    num: (v) => String(v),
  });
  const d = (key, t) => ({
    trends: {
      window: {
        from: '2026-10-27', to: '2026-11-01', prevFrom: '2026-10-20', prevTo: '2026-10-25',
      },
      [key]: t,
    },
  });
  const text = (html) => html.replace(/<[^>]+>/g, '').trim();

  it('shows a clear change with an arrow, red when a cost rises, green when it falls', () => {
    const up = trendBadge(d('flow', {
      was: 3, now: 3.6, change: 0.2, direction: 'up',
    }), 'flow');
    assert.match(up, /class="trend bad"/);
    assert.equal(text(up), '↑ 20%');
    assert.match(up, /title="Rising: \$3\.60 a day on 10-27 – 11-01, against \$3\.00 a day on 10-20 – 10-25/);
    const down = trendBadge(d('perMessage', {
      was: 0.1, now: 0.0955, change: -0.045, direction: 'down',
    }), 'perMessage');
    assert.match(down, /class="trend good"/);
    assert.equal(text(down), '↓ 4.5%');
  });

  it('shows acceptance by points, counts without a tone, and steady or nothing otherwise', () => {
    const acc = trendBadge(d('acceptance', {
      was: 0.5, now: 0.62, change: 0.24, direction: 'up',
    }), 'acceptance');
    assert.match(acc, /class="trend good"/);
    assert.equal(text(acc), '↑ 12 pts');
    assert.match(trendBadge(d('notSent', {
      was: 1, now: 2, change: 1, direction: 'up',
    }), 'notSent'), /class="trend neutral"/);
    const steady = trendBadge(d('stock', {
      was: 1, now: 1.01, change: 0.01, direction: 'steady',
    }), 'stock');
    assert.match(steady, /class="trend steady"/);
    assert.equal(text(steady), 'steady');
    assert.equal(trendBadge(d('stock', null), 'stock'), '');
    assert.equal(trendBadge({ trends: null }, 'flow'), '');
  });
});

describe('cogs: an experiment\'s arms', () => {
  const { pctChange } = piece('function pctChange', '\n/**', 'pctChange', {}, EXPERIMENTS);
  const { draftArms } = piece('function draftArms', '\n// ---- the address', 'draftArms', {
    esc,
    usd: (v) => (Number.isFinite(v) ? `$${v.toFixed(2)}` : '–'),
    num: (v) => (Number.isFinite(v) ? String(v) : '–'),
    pctChange,
  }, EXPERIMENTS);
  const drafts = {
    started: 2, sent: 1, edited: 0, discarded: 1, withdrawn: 0, posts: 1,
  };
  const count = (n, threads, more = {}) => ({
    count: n,
    perThread: threads ? n / threads : null,
    margin: n ? 1.96 / Math.sqrt(n) : null,
    vs: null,
    ...more,
  });
  const arm = (id, actions) => ({
    id,
    label: id,
    drafts,
    accepted: 1,
    acceptance: 0.5,
    usd: 4,
    perReply: 2,
    margin: 1.4,
    models: { opus: 4 },
    ...(actions ? { actions } : {}),
  });
  const x = (arms, more = {}) => ({
    id: 'wrapup', measure: 'replies', default: 'daily', from: '2026-12-09T00:00:00Z', arms, ...more,
  });
  /** The rows of the table after the drafts': each cell's lines. */
  const actionRows = (html) => html.split('<h3>What the agents did, per thread</h3>')[1]
    .split('<tr>').slice(2)
    .map((row) => [...row.matchAll(/<td class="n">([^<]*)((?:<div class="sub">[^<]*<\/div>)*)<\/td>/g)]
      .map((m) => [m[1], ...[...m[2].matchAll(/<div class="sub">([^<]*)<\/div>/g)].map((d) => d[1])]));

  it('shows what each arm\'s agents did per thread, against the baseline, and how its threads stood', () => {
    const html = draftArms(x([
      arm('daily', {
        threads: 100,
        knowledge: count(40, 100, { files: 70, writers: 25 }),
        resolutions: count(30, 100, { takenBack: 2, labels: 5 }),
        followups: count(20, 100, { by: { ask_teammate: 5, wakeup_after_idle: 15 } }),
        state: {
          day: '2026-12-22', threads: 100, open: 40, waiting: 10, openShare: 0.4, waitingShare: 0.1,
        },
      }),
      arm('none', {
        threads: 80,
        knowledge: count(20, 80, { files: 30, writers: 15, vs: -0.4 }),
        resolutions: count(8, 80, { takenBack: 0, labels: 1, vs: -0.67 }),
        followups: count(24, 80, { by: { wakeup_after_idle: 24 }, vs: 0.5 }),
        state: {
          day: '2026-12-22', threads: 80, open: 48, waiting: 16, openShare: 0.6, waitingShare: 0.2,
        },
      }),
    ]), () => '');
    assert.match(html, /<th class="n" title="[^"]*">Follow-ups<\/th><th class="n" title="[^"]*">Open<\/th><th class="n" title="[^"]*">Waiting on us<\/th><\/tr>/);
    const [daily, none] = actionRows(html);
    assert.deepEqual(daily, [
      ['100'],
      ['0.40', 'baseline, ± 31%', '40 commits, 70 files'],
      ['0.30', 'baseline, ± 36%', '30 resolved, 2 taken back, 5 labeled'],
      ['0.20', 'baseline, ± 44%', '5 asked, 0 sidebar, 0 wake-ups, 15 idle wake-ups, 0 membership'],
      ['40%', '40 of 100, 12-22'],
      ['10%', '10'],
    ]);
    assert.deepEqual(none.slice(1, 4).map((c) => c.slice(0, 2)), [
      ['0.25', '−40%, ± 44%'], ['0.10', '−67%, ± 69%'], ['0.30', '+50%, ± 40%'],
    ]);
    assert.match(html, /Read the cost per reply with these: an arm that does less pays less\.<\/p>$/);
    assert.doesNotMatch(html, /first recorded/);
  });

  it('shows the prompt experiment\'s tool errors and what its agents did on one card', () => {
    const did = (n, threads, vs = null) => ({
      threads,
      knowledge: count(n, threads, { files: n, writers: n, vs }),
      resolutions: count(n, threads, { takenBack: 0, labels: 0, vs }),
      followups: count(n, threads, { by: { wakeup_after: n }, vs }),
      state: null,
    });
    const errs = (a, calls, errors) => ({
      ...a, toolCalls: calls, toolErrors: errors, toolErrorRate: errors / calls,
    });
    const html = draftArms({
      id: 'prompt',
      measure: 'replies',
      default: 'full',
      from: '2026-12-09T00:00:00Z',
      arms: [
        errs({ ...arm('full', did(20, 40)), label: 'The full system prompt' }, 200, 8),
        errs({ ...arm('short', did(10, 40, -0.5)), label: '1000 tokens and guide' }, 100, 9),
      ],
    }, () => '');
    assert.match(html, />Tool errors<\/th>/);
    assert.match(html, /<td class="n">9\.0%<div class="sub">9 of 100<\/div><\/td>/);
    const [full, short] = actionRows(html);
    assert.deepEqual(full.slice(0, 2), [['40'], ['0.50', 'baseline, ± 44%', '20 commits, 20 files']]);
    assert.deepEqual(short.slice(1, 4).map((c) => c.slice(0, 2)), [
      ['0.25', '−50%, ± 62%'], ['0.25', '−50%, ± 62%'], ['0.25', '−50%, ± 62%'],
    ]);
    // No hourly counts for it: no Open or Waiting columns.
    assert.doesNotMatch(html, />Open</);
  });

  it('says from when the actions were counted, and has no table where none were', () => {
    const did = {
      threads: 2,
      knowledge: count(1, 2),
      resolutions: count(0, 2),
      followups: count(0, 2, { by: {} }),
      state: null,
    };
    const since = { actionsSince: '2026-12-10T08:00:00.000Z' };
    const late = draftArms(x([arm('daily', did), arm('none')], since), () => '');
    assert.match(late, /Counted from 2026-12-10, when the agents' actions were first recorded\./);
    // No counts of how the threads stood: no such columns. An arm without actions: dashes.
    assert.doesNotMatch(late, />Open</);
    assert.deepEqual(actionRows(late)[1], [['–'], ['–'], ['–'], ['–']]);
    const bare = draftArms(x([arm('daily'), arm('none')]), () => '');
    assert.doesNotMatch(bare, /What the agents did/);
  });
});

describe('the quiet experiment\'s card', () => {
  const { draftArms } = piece('/** The kinds of turns an arm let pass', '\n// ---- the address', 'draftArms', {
    esc,
    num: (v) => String(v),
    usd: (v) => (v === null || v === undefined ? '–' : `$${v.toFixed(2)}`),
    pctChange: (v) => String(v),
  }, EXPERIMENTS);
  const drafts = {
    started: 4, sent: 2, edited: 0, discarded: 1, withdrawn: 1, posts: 1,
  };
  const plain = (id) => ({
    id, label: id, drafts, accepted: 2, acceptance: 0.5, usd: 10, perReply: 10 / 3, margin: 1,
  });
  const arm = (id, turns) => ({ ...plain(id), turns });

  it('has the turns each arm took, let pass, and what those in quiet channels cost', () => {
    const html = draftArms({
      measure: 'replies',
      arms: [
        arm('always', {
          turns: 16, quiet: 6, passed: 0, usd: 6, quietUsd: 2, kinds: {},
        }),
        arm('quiet', {
          turns: 9,
          quiet: 1,
          passed: 5,
          usd: 3.5,
          quietUsd: 0.5,
          kinds: { idle: { passed: 5 }, messages: { passed: 0 } },
        }),
        arm('late', null),
      ],
    }, () => '');
    assert.match(html, /<th class="n"[^>]*>Turns<\/th><th class="n"[^>]*>Let pass<\/th><th class="n"[^>]*>In quiet channels<\/th>/);
    assert.match(html, />16<div class="sub">6 in quiet channels<\/div>/);
    assert.match(html, /title="5 wrap-ups">5<div class="sub">5 wrap-ups<\/div>/);
    assert.match(html, />\$2\.00<div class="sub">33% of \$6\.00<\/div>/);
    // An arm without counts has dashes; an experiment without any has no such columns.
    const late = html.split('<tr>').find((r) => r.startsWith('<td>late'));
    // Its three, and its tool errors (none counted).
    assert.equal((late.match(/<td class="n">–<\/td>/g) || []).length, 4);
    assert.doesNotMatch(draftArms({ measure: 'replies', arms: [plain('off')] }, () => ''), /Let pass/);
  });
});

describe('an experiment against its past', () => {
  const { draftArms } = piece('/** The kinds of turns an arm let pass', '\n// ---- the address', 'draftArms', {
    esc,
    num: (v) => String(v),
    usd: (v) => (v === null || v === undefined ? '–' : `$${v.toFixed(2)}`),
    pctChange: (v) => (v === null ? '–' : `${Math.round(v * 100)}%`),
    orgName: (slug) => `Customer ${slug}`,
  }, EXPERIMENTS);
  const drafts = {
    started: 4, sent: 2, edited: 0, discarded: 1, withdrawn: 1, posts: 1,
  };
  const plain = (id, more = {}) => ({
    id,
    label: id,
    drafts,
    accepted: 2,
    acceptance: 0.5,
    usd: 10,
    perReply: 10 / 3,
    margin: 1,
    ...more,
  });
  const period = (usd, turns, replies, more = {}) => ({
    units: 3,
    usd,
    turns,
    replies,
    accepted: replies,
    usdPerUnitDay: usd / 10,
    turnsPerUnitDay: turns / 10,
    perReply: replies ? usd / replies : null,
    perAccepted: replies ? usd / replies / 2 : null,
    errorRate: 0.05,
    perDay: { knowledge: 1.5, resolutions: 0.25, followups: 12 },
    largest: { org: 'big', share: 0.8 },
    largestOrg: { org: 'big', share: 0.85 },
    ...more,
  });
  const change = (c, lo = null, hi = null) => ({ change: c, lo, hi });
  const none = Object.fromEntries(['usd', 'turns', 'per', 'errors', 'knowledge', 'resolutions',
    'followups'].map((k) => [k, null]));
  const stratum = (ids, did) => ({
    arms: {
      [ids[0]]: {
        units: 4,
        past: period(10, 20, 2),
        window: period(5, 10, 1, { units: 2 }),
        change: {
          ...none, usd: change(-0.5, -0.7, -0.2), turns: change(-0.5), knowledge: change(-0.25),
        },
      },
      [ids[1]]: {
        units: 6,
        past: period(20, 40, 2),
        window: period(0, 0, 0, { largest: null, largestOrg: null }),
        change: { ...none, usd: change(-1), turns: change(-1) },
      },
    },
    did: { ...none, ...did },
    without: { ...none, usd: change(-0.4, -0.9, 0.3), turns: change(-0.3, -0.8, 0.5) },
    left: { [ids[0]]: { org: 'big', share: 0.8 }, [ids[1]]: { org: '', share: 0.3 } },
  });
  const pastOf = (unit, measure, ids, strata) => ({
    at: '2026-12-10T09:05:00.000Z',
    unit,
    measure,
    judged: strata.quiet ? 'quiet' : 'all',
    settled: false,
    stale: false,
    past: { from: '2026-11-25T00:00:00.000Z', until: '2026-12-09T00:00:00.000Z', days: 14 },
    window: { from: '2026-12-09T00:00:00.000Z', until: '2026-12-10T09:00:00.000Z', days: 1.375 },
    teams: 30,
    failed: 1,
    strata,
  });

  it('sets the quiet experiment\'s arms against their own past, by whether the channel was quiet, with who carried the cost', () => {
    const ids = ['always', 'quiet'];
    const past = pastOf('channel', 'replies', ids, {
      all: stratum(ids, {
        usd: change(-0.6, -0.8, -0.1),
        turns: change(-0.5, -0.9, 0.4),
        per: change(0.2, 0.1, 0.4),
        knowledge: change(-0.1, -0.5, 0.6),
      }),
      quiet: stratum(ids, { usd: change(-1), turns: change(-1) }),
      awake: stratum(ids, { usd: change(0.1, -0.3, 0.6), turns: change(0, -0.4, 0.5) }),
    });
    const html = draftArms({
      measure: 'replies',
      default: 'always',
      arms: [plain('always', {
        turns: {},
        actions: {
          state: {
            day: '2026-12-10', threads: 2, open: 1, waiting: 0, openShare: 0.5, waitingShare: 0,
          },
        },
      }), plain('quiet', { turns: {} })],
      past,
    }, () => '');
    const part = html.split('<h3>Against their own past')[1];
    assert.ok(part, 'no past');
    assert.match(part, /the window so far \(12-09 – 12-10\), the arms' channels the 14 days before/);
    assert.deepEqual([...part.matchAll(/<tr class="stratum"><th colspan="6" title="[^"]*">([^<]*)</g)].map((m) => m[1]), ['All their channels', 'While quiet', 'While awake']);
    // How many channels each arm has, in each period.
    assert.match(part, /<td>always<\/td>\s*<td class="n">4<div class="sub">3 before, 2 in it<\/div><\/td>/);
    // An arm's window, what it was, and the change with its interval.
    assert.match(part, /<td class="n">\$0\.50<div class="sub">was \$1\.00<\/div><div class="sub">-50% \(-70% to -20%\)<\/div><\/td>/);
    assert.match(part, /<td class="n">\$0\.00<div class="sub">was \$2\.00<\/div><div class="sub">-100%<\/div><\/td>/);
    assert.match(part, /<td class="n">5\.0%<div class="sub">was 5\.0%<\/div><div class="sub">–<\/div><\/td>/);
    // The quiet arm's change over the baseline's: green where its interval is below none.
    assert.match(part, /The difference<div class="sub">quiet: its change over the baseline's<\/div><\/td><td><\/td><td class="n"><span class="better">-60%<\/span><div class="sub">-80% to -10%<\/div><\/td><td class="n"><span>-50%<\/span>/);
    assert.match(part, /<span class="worse">20%<\/span><div class="sub">10% to 40%<\/div>/);
    assert.match(part, /<span>-100%<\/span><div class="sub">no interval<\/div>/);
    assert.match(part, /Without each arm's largest channel<div class="sub">always: Customer big, 80%; quiet: no customer, 30%<\/div>/);
    // What their tool calls did, a day.
    const calls = part.split('<h3>What their tool calls did')[1];
    assert.match(calls, /<td>always<\/td>\s*<td class="n">1\.50<div class="sub">was 1\.50<\/div><div class="sub">-25%<\/div><\/td>/);
    assert.match(calls, /<td class="n"><span>-10%<\/span><div class="sub">-50% to 60%<\/div><\/td>/);
    // Who carried the cost while quiet: the window's quiet arm has none.
    assert.match(part, /<h3>Who carried the cost while quiet <span class="sub">the largest channel and customer of each arm/);
    assert.match(part, /<td>always<\/td>\s*<td class="n">\$10\.00<\/td><td class="n">80%<div class="sub">Customer big<\/div><\/td><td class="n">85%<div class="sub">Customer big<\/div><\/td>/);
    assert.match(part, /<td class="n">\$0\.00<\/td><td class="n">–<\/td><td class="n">–<\/td><\/tr>/);
    assert.match(part, /Built 2026-12-10 09:05 UTC\. 1 of 30 teams' transcripts could not be read: their channels are short/);
    assert.match(part, /The days before have no turns let pass, no counts of what the agents did as above \(only the tool calls that stand for them\), no labels and no thread states: those/);
    assert.match(part, /Quiet is to the hour/);
    // Without it: nothing.
    assert.doesNotMatch(draftArms({ measure: 'replies', arms: [plain('always')] }, () => ''), /own past/);
  });

  it('sets an experiment by thread against its threads\' past, with no strata', () => {
    const ids = ['daily', 'none'];
    const html = draftArms({
      measure: 'replies',
      default: 'daily',
      arms: [plain('daily'), plain('none')],
      past: pastOf('thread', 'replies', ids, { all: stratum(ids, { per: change(-0.3, -0.6, 0.2) }) }),
    }, () => '');
    const part = html.split('<h3>Against their own past')[1];
    assert.match(part, /the arms' threads the 14 days before/);
    assert.doesNotMatch(part, /class="stratum"/);
    assert.match(part, />Threads<\/th><th class="n"[^>]*>Cost a thread a day<\/th><th class="n"[^>]*>Turns a thread a day<\/th><th class="n"[^>]*>Tool errors<\/th><th class="n"[^>]*>Per reply<\/th>/);
    assert.match(part, /Without each arm's largest thread/);
    assert.match(part, /<h3>Who carried the cost <span class="sub">the largest thread and customer of each arm/);
    assert.match(part, /The days before have no counts of what the agents did as above \(only the tool calls that stand for them\) and no labels: those/);
    assert.doesNotMatch(part, /Quiet is to the hour/);
  });

  it('judges one by customer per accepted draft, its largest unit its largest customer', () => {
    const ids = ['off', 'dream'];
    const html = draftArms({
      measure: 'drafts',
      default: 'off',
      arms: [plain('off'), plain('dream')],
      past: pastOf('org', 'drafts', ids, { all: stratum(ids, {}) }),
    }, () => '');
    const part = html.split('<h3>Against their own past')[1];
    assert.match(part, />Customers<\/th>/);
    assert.match(part, /title="The cost per accepted draft[^"]*">Per accepted draft<\/th>/);
    assert.match(part, /<td class="n">\$2\.50<div class="sub">was \$2\.50<\/div>/);
    assert.match(part, /Largest customer<\/th><th class="n"[^>]*>In the window<\/th><th class="n"[^>]*>Largest customer<\/th><\/tr>/);
    assert.match(part, /<td>off<\/td>\s*<td class="n">\$10\.00<\/td><td class="n">80%<div class="sub">Customer big<\/div><\/td><td class="n">\$5\.00<\/td>/);
  });

  it('says why there is none, or why it is not built again', () => {
    const card = (past) => draftArms({ measure: 'replies', arms: [plain('off')], past }, () => '');
    assert.match(card({ missing: 'memory' }), /Not set against its past: that comparison reads the agents' transcripts in their memory \(MEMORY_CLICKHOUSE_\*\), which is not set up/);
    assert.match(card({ missing: 'building' }), /built within the hour/);
    const ids = ['off', 'clef'];
    const stale = { ...pastOf('thread', 'replies', ids, { all: stratum(ids, {}) }), stale: true };
    assert.match(card(stale), /not set up any more: this is the last build/);
    assert.doesNotMatch(card({ ...stale, stale: false }), /not set up any more/);
  });
});
