#!/usr/bin/env node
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

/**
 * The bar for asking a colleague (src/agent/question.js `barOf`, src/questions.js `missOdds`),
 * measured on a D1 database through the `cf` CLI, reading only, and printing only counts and
 * shares, never a name, an address or a word of a question:
 *
 *   node scripts/question-bar-measure.mjs --database <D1 id> [--profile <cf profile>]
 *     [--days 30] [--clef --bucket <the channels bucket>]
 *
 * It reads the agents' questions, and copies how each ended (not what it asked, nor whom: each
 * address becomes a number) into an in-memory database with the migrations (test/d1.js), where
 * `missOdds` runs as at ask time, as of each question's asking: what the person's earlier ones
 * said then. It prints the outcomes per person, and how well the odds of a miss foretold the
 * questions that ended since, for a few half-lives and priors (log loss, against everyone's share
 * alone). With `--clef`, Clef is asked how much each question of the last `--days` needed its
 * person (`needState`, `needQuestion`), on its thread's messages up to its asking, read from the
 * bucket (every message, as the screening for prompt injection is not run here), and it prints
 * the share of those questions a bar would have refused, for a few floors and tops, overall and
 * for the people least likely to answer. Every statement that is not a SELECT is refused, not
 * sent: nothing is written anywhere.
 */

import { execFile, execFileSync } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';
import { d1 } from '../test/d1.js';
import { CLEF, CLEF_MODEL } from '../src/label.js';
import {
  BAR_MAX, barOf, FLOOR_MISS, needQuestion, needState,
} from '../src/agent/question.js';
import { entryMessages } from '../src/agent/deliver.js';
import {
  BASE_MISS, HALF_LIFE_DAYS, missOdds, PRIOR,
} from '../src/questions.js';

const { values: args } = parseArgs({
  options: {
    database: { type: 'string' },
    profile: { type: 'string' },
    days: { type: 'string', default: '30' },
    clef: { type: 'boolean', default: false },
    bucket: { type: 'string' },
    // Another Clef than the Worker's, to compare (`clef`).
    model: { type: 'string' },
  },
});
if (!args.database || (args.clef && !args.bucket)) {
  console.error('usage: node scripts/question-bar-measure.mjs --database <D1 id>'
    + ' [--profile <profile>] [--days 30] [--clef --bucket <bucket>]');
  process.exit(2);
}
const profile = args.profile ? ['--profile', args.profile] : [];
const run = promisify(execFile);
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();

function query(sql, params) {
  if (!/^\s*(SELECT|WITH)\b/i.test(sql)) {
    return { results: [], meta: { changes: 0 } };
  }
  const out = execFileSync('cf', [...profile, 'd1', 'query', args.database, '--body', JSON.stringify({ sql, params })], {
    encoding: 'utf8', maxBuffer: 1024 * 1024 * 512,
  });
  return { results: JSON.parse(out)[0].results || [], meta: { changes: 0 } };
}

/** D1, read-only, over the CLI. */
const DB = {
  prepare(sql) {
    const stmt = {
      args: [],
      bind(...a) {
        stmt.args = a;
        return stmt;
      },
      async all() {
        return query(sql, stmt.args);
      },
      async first() {
        return query(sql, stmt.args).results[0] || null;
      },
      async run() {
        return query(sql, stmt.args);
      },
    };
    return stmt;
  },
  async batch(list) {
    return Promise.all(list.map((s) => s.all()));
  },
};
const cfJson = async (list) => JSON.parse((await run('cf', [...profile, ...list], {
  encoding: 'utf8', maxBuffer: 1024 * 1024 * 64,
})).stdout);
const CHANNELS = {
  async put() {
    return null;
  },
  async list({ prefix }) {
    const objects = await cfJson(['r2', 'objects', 'list', '--bucket-name', args.bucket, '--prefix', prefix]);
    return { objects: objects.map((o) => ({ key: o.key, etag: o.etag })), truncated: false };
  },
  async get(key) {
    try {
      const { stdout } = await run('cf', [...profile, 'r2', 'objects', 'get', key, '--bucket-name', args.bucket], {
        encoding: 'utf8', maxBuffer: 1024 * 1024 * 64,
      });
      return { text: async () => stdout };
    } catch {
      return null;
    }
  },
};

/** Runs `fn` on each of `items`, `n` at a time, in their order. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      // eslint-disable-next-line no-await-in-loop
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

const share = (n, of) => (of ? `${Math.round((100 * n) / of)}% (${n} of ${of})` : '-');
const round = (x) => Math.round(x * 100) / 100;
const quantiles = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const at = (q) => (s.length ? round(s[Math.min(s.length - 1, Math.floor(q * s.length))]) : null);
  return {
    n: s.length, min: at(0), p25: at(0.25), median: at(0.5), p75: at(0.75), max: at(1),
  };
};

// ---- how the questions ended ------------------------------------------------------------------

const rows = query(`SELECT id, thread, email, name, purpose, why, items, status, asked_at, deadline,
    decided_at FROM questions WHERE asked_by IS NULL ORDER BY asked_at`).results;
// Each address a number, in the order first asked: nothing of whom leaves this process.
const numbers = new Map();
for (const r of rows) {
  if (!numbers.has(r.email)) {
    numbers.set(r.email, `p${numbers.size + 1}@measure.example`);
  }
}
const ended = (r, at) => {
  if (r.decided_at && r.decided_at <= at) {
    return r.status;
  }
  return r.deadline <= at ? 'expired' : 'waiting';
};
const nowIso = NOW.toISOString();
const outcomes = {};
for (const r of rows) {
  outcomes[ended(r, nowIso)] = (outcomes[ended(r, nowIso)] || 0) + 1;
}
const byPurpose = rows.reduce((m, r) => ({ ...m, [r.purpose]: (m[r.purpose] || 0) + 1 }), {});
const perPerson = new Map();
for (const r of rows) {
  const p = perPerson.get(r.email) || { asked: 0, decided: 0, answered: 0 };
  const e = ended(r, nowIso);
  p.asked += 1;
  p.decided += e === 'waiting' ? 0 : 1;
  p.answered += e === 'answered' ? 1 : 0;
  perPerson.set(r.email, p);
}
// People by how many of their questions ended, and how many of those they answered.
const grid = {};
for (const p of perPerson.values()) {
  const k = `${p.decided} ended, ${p.answered} answered`;
  grid[k] = (grid[k] || 0) + 1;
}

// A copy of how each ended, under the numbers, for `missOdds` as of any time.
const local = d1();
const insert = local.sqlite.prepare(`INSERT INTO questions (id, thread, team, email, purpose, why,
    items, status, asked_at, deadline, decided_at) VALUES (?, ?, 't', ?, ?, '', '[]', ?, ?, ?, ?)`);
rows.forEach((r, i) => insert.run(
  `q${i}`,
  `t${i}`,
  numbers.get(r.email),
  r.purpose,
  r.status,
  r.asked_at,
  r.deadline,
  r.decided_at,
));
const localEnv = { DB: local };

/** The odds of a miss of each question's person, as of its asking. */
async function oddsAtAsking(tune) {
  return Promise.all(rows.map(async (r) => {
    const email = numbers.get(r.email);
    const m = await missOdds(localEnv, { emails: [email] }, new Date(r.asked_at), tune);
    return m.get(email);
  }));
}

// How well the odds foretold the questions that ended: log loss, lower is better.
const scored = rows.map((r, i) => ({ r, i, e: ended(r, nowIso) })).filter((x) => x.e !== 'waiting');
const miss = (e) => ({ answered: 0, passed: 0.5 }[e] ?? 1);
const loss = (pairs) => {
  const eps = 1e-6;
  return round(1000 * (pairs.reduce((s, [p, y]) => s - (y * Math.log(Math.max(eps, p))
    + (1 - y) * Math.log(Math.max(eps, 1 - p))), 0) / pairs.length)) / 1000;
};
const fits = {};
for (const halfLife of [7, 14, 30, 60, 90]) {
  for (const prior of [1, 2, 4, 8, 16]) {
    // eslint-disable-next-line no-await-in-loop
    const odds = await oddsAtAsking({ halfLife, prior });
    fits[`halfLife ${halfLife}, prior ${prior}`] = loss(scored.map((x) => [odds[x.i].odds, miss(x.e)]));
  }
}
// Everyone's share alone, as of each asking (a new person's odds), and one number for all.
const everyone = await Promise.all(rows.map(async (r) => (await missOdds(localEnv, {
  emails: ['nobody@measure.example'],
}, new Date(r.asked_at))).get('nobody@measure.example')));
fits['everyone\'s share alone'] = loss(scored.map((x) => [everyone[x.i].odds, miss(x.e)]));
fits['BASE_MISS alone'] = loss(scored.map((x) => [BASE_MISS, miss(x.e)]));

const odds = await oddsAtAsking();
const since = new Date(NOW.getTime() - Number(args.days) * DAY).toISOString();
const recent = rows.map((r, i) => ({ r, odds: odds[i] })).filter((x) => x.r.asked_at >= since);
const report = {
  questions: rows.length,
  people: perPerson.size,
  outcomes,
  byPurpose,
  people_by_outcomes: grid,
  odds_now: quantiles([...(await missOdds(localEnv, { emails: [...numbers.values()] }, NOW))
    .values()].map((x) => x.odds)),
  odds_at_asking: quantiles(recent.map((x) => x.odds.odds)),
  log_loss: fits,
  constants: {
    HALF_LIFE_DAYS, PRIOR, FLOOR_MISS, BAR_MAX,
  },
};

// ---- how much each needed its person, and what a bar would have refused -----------------------

if (args.clef) {
  const asked = recent.filter((x) => x.r.purpose !== 'fact');
  const needs = await pool(asked, 4, async ({ r }) => {
    const entry = await entryMessages({ DB, CHANNELS }, r.thread).catch(() => null);
    if (!entry) {
      return null;
    }
    const messages = entry.messages.filter((m) => String(m.at) <= r.asked_at);
    const items = JSON.parse(r.items || '[]');
    const state = needState({
      channel_name: entry.channelName,
      channel_id: entry.channelId,
      source: entry.source,
      org: entry.org,
      root_at: 1,
    }, messages, {
      name: r.name || 'a colleague', purpose: r.purpose, why: r.why, items,
    });
    const res = await cfJson(['ai', 'run', args.model ? `@cf/cloudflare/${args.model}` : CLEF, '--body', JSON.stringify({
      model: args.model || CLEF_MODEL, state, questions: needQuestion(r.purpose),
    })]).catch(() => null);
    const p = Number(res && res.answers && res.answers.need && res.answers.need.noul);
    return Number.isFinite(p) ? p : null;
  });
  const measured = asked.map((x, i) => ({ ...x, need: needs[i] })).filter((x) => x.need !== null);
  const least = [...measured].sort((a, b) => b.odds.odds - a.odds.odds)
    .slice(0, Math.ceil(measured.length / 4));
  const refusedBy = (tune) => (list) => {
    const n = list.filter((x) => x.need < barOf(x.odds.odds, tune)).length;
    return share(n, list.length);
  };
  const bars = {};
  for (const floor of [0.55, 0.6, 0.65, 0.7, 0.75]) {
    for (const max of [0.8, 0.9]) {
      const refused = refusedBy({ floor, max });
      bars[`floor ${floor}, top ${max}`] = {
        all: refused(measured),
        least_likely_quarter: refused(least),
        above_floor: refused(measured.filter((x) => x.odds.odds > floor)),
        asked_above_floor: share(
          measured.filter((x) => x.odds.odds > floor).length,
          measured.length,
        ),
      };
    }
  }
  const byOutcome = {};
  for (const x of measured) {
    const e = ended(x.r, nowIso);
    (byOutcome[e] = byOutcome[e] || []).push(x.need);
  }
  report.clef = {
    asked: asked.length,
    answered: measured.length,
    need: quantiles(measured.map((x) => x.need)),
    need_by_purpose: Object.fromEntries(['reply', 'runbook'].map((p) => [p, quantiles(measured
      .filter((x) => x.r.purpose === p).map((x) => x.need))])),
    need_by_outcome: Object.fromEntries(Object.entries(byOutcome)
      .map(([k, v]) => [k, quantiles(v)])),
    least_likely_quarter_odds: quantiles(least.map((x) => x.odds.odds)),
    refused: bars,
    facts_refused_by_purpose: share(recent.filter((x) => x.r.purpose === 'fact').length, recent.length),
  };
}

console.log(JSON.stringify(report, null, 2));
