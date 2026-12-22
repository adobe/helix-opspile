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

import { DIMENSIONS, DO_GB, isStock } from '../src/cogs/prices.js';
import { HOUR_DAYS } from '../src/cogs/rollup.js';
import { AGENT_EMAIL } from '../src/draftevents.js';
import { armOfModel } from '../src/lineups.js';
import { PREVIEW_MODEL } from './dev-ui-fixtures.mjs';
import {
  assignedArm, CACHE, EXPERIMENTS, MODEL, PLAYBOOKS, PROMPT, QUIET, running, WRAPUP,
} from '../src/experiments.js';
import {
  COLUMNS, PASTS, periods, SNAPSHOT_KEY,
} from '../src/experimentpast.js';

/**
 * The COGS dashboard's made-up usage for `npm run ui:dev` (`/inbox/cogs`): 120 days of what the
 * rollup (src/cogs/rollup.js) would have written into `cogs_usage`, for the fake inbox's
 * customers and teams, from all three sources, so the dashboard shows what production would:
 * the agents' customers cost the most (Bedrock), the inbox's lists and the cron are shared, a
 * quiet weekend, storage that grows, and one model without a price. The last HOUR_DAYS days'
 * flow is in `cogs_hours` too, busiest in the European and American working hours, for the chart
 * of a week. The agents' customers' drafts of the last DRAFT_DAYS days (`draft_events`, as
 * src/draftevents.js records them): most sent, some edited first, some discarded or withdrawn,
 * a few posts of the agents' own, and a few drafts open. The agents' model use is split between
 * the arms of the cache experiment (CACHE_DAYS) and of the model experiment (the last
 * MODEL_DAYS, crossed with the playbooks, the prompt, the wrap-up and the quiet experiments'),
 * whose windows are moved there (src/experiments.js), with their agents' tool calls, a few more
 * of the short prompt's failing; every other agent thread is
 * new in the model window and pinned to its arm, and Sonnet's drafts are accepted a little less
 * often. What the agents did (`agent_actions`, src/agentactions.js), a little less where the
 * wrap-up experiment gives them no wrap-up, and how that experiment's arms stood each day. The
 * quiet experiment's turns of those days (`quiet_turns`, src/quiet.js): a third of the baseline's
 * in quiet channels, which its other arm lets pass, but a few sidebar messages. And the
 * experiments against their past (`seedPasts`, in the CHANNELS bucket, as src/experimentpast.js
 * builds it): the quiet one's arms' channels lopsided before the window, one unit carrying much of
 * an arm's cost.
 * Seeded, so every start shows the same numbers. Made-up data only.
 */

const DAYS = 120;
const DAY_MS = 86400000;
const AGENTS = new Set(['acme', 'hooli']);
/**
 * The experiments' windows in the preview, in days back from today: the cache experiment's
 * (14 to 8 days ago) and the model experiment's (the last MODEL_DAYS days, and on).
 */
const CACHE_DAYS = [8, 14];
const MODEL_DAYS = 5;

/** The experiments' windows moved to the preview's days (CACHE_DAYS, MODEL_DAYS). */
function placeExperiments(today) {
  const at = (days) => new Date(today + days * DAY_MS).toISOString().replace('.000', '');
  Object.assign(CACHE, { from: at(-CACHE_DAYS[1]), until: at(1 - CACHE_DAYS[0]) });
  Object.assign(MODEL, { from: at(1 - MODEL_DAYS), until: at(10) });
  Object.assign(PLAYBOOKS, { from: at(1 - MODEL_DAYS), until: at(10) });
  Object.assign(PROMPT, { from: at(1 - MODEL_DAYS), until: at(10) });
  Object.assign(WRAPUP, { from: at(1 - MODEL_DAYS), until: at(10) });
  Object.assign(QUIET, { from: at(1 - MODEL_DAYS), until: at(10) });
}

/**
 * The quiet experiment's turns in its window's days, for the agents' customers: what the agents
 * of each arm took, a third of them in quiet channels, which the `quiet` arm lets pass (but a
 * sidebar message), and what the model cost after them (`quiet_turns`, as src/quiet.js counts).
 * And how its arms' threads stood each day (`experiment_states`): a few more of `quiet`'s open.
 */
function seedQuietTurns(DB, rnd, today, pairs, now) {
  const insert = DB.sqlite.prepare(`INSERT INTO quiet_turns (day, arm, org, team, kind, quiet,
      taken, turns, usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (day, arm, org, team, kind, quiet, taken) DO UPDATE SET
      turns = turns + excluded.turns, usd = usd + excluded.usd`);
  const kinds = [['messages', 6, 0.016], ['assigned', 2, 0.014], ['idle', 3, 0.006],
    ['wakeup', 0.3, 0.012], ['sidebar', 0.4, 0.024]];
  for (let i = MODEL_DAYS - 1; i >= 0; i -= 1) {
    const day = new Date(today - i * DAY_MS).toISOString().slice(0, 10);
    for (const { org, team, n } of pairs.filter((p) => AGENTS.has(p.org))) {
      for (const arm of ['always', 'quiet']) {
        for (const [kind, per, usd] of kinds) {
          const all = Math.round(n * per * (0.6 + rnd() * 0.8));
          const inQuiet = Math.round(all * (kind === 'sidebar' ? 0.25 : 0.35));
          const pass = arm === 'quiet' && kind !== 'sidebar';
          insert.run(day, arm, org, team, kind, 0, 1, all - inQuiet, (all - inQuiet) * usd);
          insert.run(day, arm, org, team, kind, 1, pass ? 0 : 1, inQuiet, pass ? 0 : inQuiet * usd);
        }
      }
    }
  }
  const of = new Map();
  for (const t of DB.sqlite.prepare('SELECT org, team, channel_id FROM threads').all()
    .filter((x) => AGENTS.has(x.org))) {
    const k = [t.org, t.team, assignedArm(QUIET, t.channel_id).id].join('|');
    of.set(k, (of.get(k) || 0) + 1);
  }
  const state = DB.sqlite.prepare(`INSERT INTO experiment_states (experiment, arm, day, org, team,
      threads, open, waiting, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (let i = MODEL_DAYS - 1; i >= 0; i -= 1) {
    const d = today - i * DAY_MS;
    const grown = Math.min(1, (MODEL_DAYS - i) / 4);
    for (const { org, team } of pairs.filter((p) => AGENTS.has(p.org))) {
      for (const [arm, open, waiting] of [['always', 0.42, 0.12], ['quiet', 0.47, 0.15]]) {
        const n = Math.round((of.get([org, team, arm].join('|')) || 0) * grown);
        const at = new Date(Math.min(now, d + DAY_MS - 3600000)).toISOString();
        const day = new Date(d).toISOString().slice(0, 10);
        const [o, w] = [Math.round(n * open), Math.round(n * waiting)];
        state.run(QUIET.id, arm, day, org, team, n, o, w, at);
      }
    }
  }
}

/** The made-up units of each experiment's comparison with its past, for the preview. */
const PAST_UNITS = { channel: 48, thread: 160 };

/**
 * What the arm `arm` of an experiment does in its window, against the days before, in the preview:
 * factors of the cost, the turns, the failed tool calls, the replies and the knowledge filed.
 */
const PAST_EFFECTS = {
  playbooks: { clef: { usd: 0.94, replies: 1.05 } },
  memory: { sql: { usd: 1.06, replies: 1.08 } },
  prompt: { short: { usd: 0.82, errors: 1.7, replies: 0.97 } },
  wrapup: {
    none: {
      usd: 0.78, turns: 0.8, knowledge: 0.6, resolutions: 0.7, replies: 0.98,
    },
  },
  dream: { dream: { usd: 1.08, replies: 1.15 } },
};

/**
 * The experiments against their past, as src/experimentpast.js's cron would have built them, into
 * `bucket` (the fake CHANNELS) at SNAPSHOT_KEY: per experiment with `past` whose window has opened,
 * its made-up units (threads of the customers that have agents, some of them begun in the window
 * and some over before it; the customers themselves; channels), per period, the agents' turns,
 * cost, replies, tool calls and the action tools' calls, a little different in the window for the
 * other arm (PAST_EFFECTS). One thread of an arm carries much of its cost. The quiet experiment's
 * by whether the channel was quiet too: its arms fell lopsided, the `quiet` arm's channels costing
 * more before the window and one of them (its customer's only) much of its cost while quiet; in the
 * window the baseline goes on as before (fewer hours a day: the nights), the `quiet` arm takes a
 * few sidebar turns while quiet and a little more once a channel wakes, reading what it let pass.
 */
function seedPasts(bucket, rnd, pairs, now) {
  const agents = pairs.filter((p) => AGENTS.has(p.org));
  if (!bucket || !agents.length) {
    return;
  }
  const at = new Date(now).toISOString();
  const experiments = {};
  for (const x of PASTS.filter((e) => now >= Date.parse(e.from))) {
    const { past, window } = periods(x, now);
    const days = (p) => (Date.parse(p.until) - Date.parse(p.from)) / DAY_MS;
    const rows = [];
    const put = (unit, arm, { org, team }, inWindow, quiet, scale, turnUsd) => {
      const turns = Math.round(scale * (0.6 + rnd() * 0.8));
      const effect = (inWindow && PAST_EFFECTS[x.id]?.[arm]) || {};
      const f = (k) => effect[k] ?? 1;
      const calls = Math.round(turns * 4 * (0.7 + rnd() * 0.6));
      const replies = Math.round(turns * (quiet ? 0.02 : 0.12) * (0.5 + rnd()) * f('replies'));
      const row = {
        unit,
        arm,
        org,
        team,
        window: inWindow,
        quiet,
        turns: Math.round(turns * f('turns')),
        usd: turns * turnUsd * (0.7 + rnd() * 0.6) * f('usd'),
        replies,
        accepted: Math.round(replies * 0.7),
        calls,
        errors: Math.round(calls * 0.03 * (0.5 + rnd()) * f('errors')),
        knowledge: Math.round(turns * 0.08 * (0.5 + rnd()) * f('knowledge')),
        resolutions: Math.round(turns * 0.03 * (0.5 + rnd()) * f('resolutions')),
        followups: Math.round(turns * 0.05 * (0.5 + rnd())),
      };
      if (turns > 0) {
        rows.push(COLUMNS.map((c) => (typeof row[c] === 'boolean' ? Number(row[c]) : row[c])));
      }
    };
    if (x.unit === 'channel') {
      for (let i = 0; i < PAST_UNITS.channel; i += 1) {
        const channel = `C0PAST${String(i).padStart(3, '0')}`;
        const arm = assignedArm(x, channel).id;
        // The busiest channel of the `quiet` arm, a customer of its own.
        const big = arm === 'quiet' && i < 4 && !rows.some((r) => r[2] === 'umbrella');
        const who = big ? { ...agents[i % agents.length], org: 'umbrella' } : agents[i % agents.length];
        const load = (big ? 9 : 1) * (arm === 'quiet' ? 1.4 : 1) * (0.3 + rnd() * 1.4);
        for (const [inWindow, d] of [[false, days(past)], [true, days(window)]]) {
          const hours = inWindow ? 0.8 : 1;
          const quietLoad = !inWindow || arm === 'always' ? 1 : 0.06;
          const awakeLoad = inWindow && arm === 'quiet' ? 1.12 : 1;
          put(i, arm, who, inWindow, true, load * d * 1.1 * hours * quietLoad, 0.32);
          put(i, arm, who, inWindow, false, load * d * 2.2 * hours * awakeLoad, 0.36);
        }
      }
    } else {
      // A customer's units are the customers; a thread's, made-up threads of theirs.
      const units = x.unit === 'org'
        ? pairs.map((p, i) => ({ key: p.org, who: p, i }))
        : Array.from({ length: PAST_UNITS.thread }, (_, i) => ({
          key: `${x.id}-thread-${i}`, who: agents[i % agents.length], i,
        }));
      let big = new Set();
      for (const { key, who, i } of units) {
        const arm = assignedArm(x, key).id;
        // Threads: a third over before the window, a third begun in it. Customers: all in both.
        const when = x.unit === 'org' ? 2 : i % 3;
        // Turns a day: a customer's many threads, a thread's few.
        const load = (big.has(arm) ? 1 : 8) * (0.3 + rnd() * 1.4) * (x.unit === 'org' ? 24 : 2.5);
        big = new Set([...big, arm]);
        for (const [inWindow, d] of [[false, days(past)], [true, days(window)]]) {
          if (when === 2 || when === Number(inWindow)) {
            put(units.findIndex((u) => u.key === key), arm, who, inWindow, false, load * d, 0.34);
          }
        }
      }
    }
    experiments[x.id] = {
      at, past, window, teams: new Set(agents.map((p) => p.team)).size, failed: [], rows,
    };
  }
  bucket.put(SNAPSHOT_KEY, JSON.stringify({
    v: 1, at, columns: COLUMNS, experiments,
  }), { customMetadata: { at } });
}

/**
 * The agents' models over three phases (src/lineups.js), each from so many days ago to the next
 * one's: Astra beside Opus 5.5, Sonnet 5.6 too, then Opus 5.6 as the base with the old one kept in
 * the split. The threads the first model experiment left out are pinned to a phase's models, and
 * their agents use them: `part` how much of a customer's work a model does, `failing` the share of
 * its tool calls that fail, `sent` the share of its drafts sent, `commits` those to the knowledge
 * bases a thread.
 */
const US = {
  opus55: PREVIEW_MODEL, opus56: 'us.anthropic.claude-opus-5-6', sonnet56: 'us.anthropic.claude-sonnet-5-6', astra: 'us.openai.gpt-6.3-astra',
};
const WORK = {
  [US.opus55]: {
    part: 0.3, failing: 0.04, sent: 0.6, commits: 2,
  },
  [US.opus56]: {
    part: 0.26, failing: 0.03, sent: 0.68, commits: 2.4,
  },
  [US.sonnet56]: {
    part: 0.36, failing: 0.05, sent: 0.62, commits: 0.8,
  },
  [US.astra]: {
    part: 0.24, failing: 0.03, sent: 0.5, commits: 1.4,
  },
};
const LINEUPS = [
  { days: 21, models: [US.opus55, US.astra], why: 'Astra 6.3 beside Opus' },
  { days: 10, models: [US.opus55, US.sonnet56, US.astra], why: 'Sonnet 5.6 is out' },
  { days: 4, models: [US.opus56, US.opus55, US.sonnet56, US.astra], why: 'Opus 5.6 is the base; 5.5 stays to compare' },
];
const lineupsAt = (today) => LINEUPS.map((l, i) => ({
  version: i + 1,
  at: new Date(today - l.days * DAY_MS).toISOString(),
  base: l.models[0],
  models: l.models.map((model) => ({ arm: armOfModel(model), model })),
  why: l.why,
  by: 'dana@example.com',
}));

/** How long the agents' drafts have been counted, for the preview. */
const DRAFT_DAYS = 40;

/**
 * The agents' drafts of the last DRAFT_DAYS days, for their customers' threads, a few a day each:
 * what became of them, and some open now.
 */
function seedDrafts(DB, rnd, now) {
  DB.sqlite.prepare("INSERT OR IGNORE INTO people (email, name, staff) VALUES (?, 'opspile agent', 0)")
    .run(AGENT_EMAIL);
  const agent = DB.sqlite.prepare('SELECT id FROM people WHERE email = ?').get(AGENT_EMAIL).id;
  const person = DB.sqlite.prepare('SELECT id FROM people WHERE id != ? ORDER BY id LIMIT 1').get(agent)?.id
    ?? agent;
  const threads = DB.sqlite.prepare('SELECT thread, org, team FROM threads ORDER BY thread').all()
    .filter((t) => AGENTS.has(t.org));
  // Every other agent thread is new in the model experiment's window: pinned to its arm
  // (agent_arms, as src/agent/arms.js writes it), with drafts only from then on.
  const pinned = new Set(threads.filter((_, i) => i % 2 === 0).map((t) => t.thread));
  const pin = DB.sqlite.prepare(`INSERT OR IGNORE INTO agent_arms (name, experiment, arm, at)
    VALUES (?, ?, ?, ?)`);
  for (const key of pinned) {
    pin.run(key, MODEL.id, assignedArm(MODEL, key).id, MODEL.from);
  }
  const lineups = lineupsAt(Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`));
  threads.filter((t) => !pinned.has(t.thread)).forEach(({ thread }, i) => {
    const l = lineups[i % lineups.length];
    const run = { id: `models-${l.version}`, mixed: true, arms: l.models };
    pin.run(thread, run.id, assignedArm(run, thread).arm, l.at);
  });
  const insert = DB.sqlite.prepare(`INSERT INTO draft_events (thread, draft, version, action, how,
      person, by_agent, origin, origin_agent, changed, org, team, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`);
  // More of each phase's threads than the fake inbox has, so that its models can be told apart.
  const commit = DB.sqlite.prepare(`INSERT INTO agent_actions (agent, action, org, team, at)
    VALUES (?, 'kb_write', ?, ?, ?)`);
  lineups.forEach((l, i) => {
    const start = Date.parse(l.at);
    const ends = Date.parse(lineups[i + 1]?.at || new Date(now).toISOString());
    const run = { id: `models-${l.version}`, mixed: true, arms: l.models };
    for (let n = 0; n < 45 * l.models.length; n += 1) {
      const t = threads[n % threads.length];
      const key = `preview:${run.id}:${n}`;
      const { arm, model } = assignedArm(run, key);
      const when = () => new Date(start + rnd() * (ends - start) * 0.99).toISOString();
      pin.run(key, run.id, arm, l.at);
      for (let k = Math.floor(rnd() * 3); k >= 0; k -= 1) {
        const at = when();
        const end = rnd() < WORK[model].sent ? 'sent' : 'discarded';
        insert.run(key, at, at, 'saved', null, agent, 1, agent, null, t.org, t.team, at);
        insert.run(key, at, at, end, 'me', person, 0, agent, 0, t.org, t.team, at);
      }
      for (let k = Math.floor(rnd() * 2 * WORK[model].commits); k > 0; k -= 1) {
        commit.run(key, t.org, t.team, when());
      }
    }
  });
  for (let i = DRAFT_DAYS - 1; i >= 0; i -= 1) {
    for (const t of threads) {
      const n = Math.floor(rnd() * 3);
      for (let k = 0; k < n; k += 1) {
        const start = now - i * DAY_MS - rnd() * DAY_MS * 0.9;
        if (start > now || (pinned.has(t.thread) && !running(MODEL, start))) {
          // eslint-disable-next-line no-continue
          continue;
        }
        const draft = new Date(start).toISOString();
        const end = new Date(Math.min(now, start + rnd() * 6 * 3600000)).toISOString();
        insert.run(t.thread, draft, draft, 'saved', null, agent, 1, agent, null, t.org, t.team, draft);
        const sonnet = pinned.has(t.thread) && assignedArm(MODEL, t.thread).id === 'sonnet';
        const p = Math.min(0.99, rnd() + (sonnet ? 0.08 : 0));
        if (p < 0.45) {
          insert.run(t.thread, draft, draft, 'sent', 'me', person, 0, agent, 0, t.org, t.team, end);
        } else if (p < 0.68) {
          insert.run(t.thread, draft, draft, 'sent', rnd() < 0.3 ? 'app' : 'me', person, 0, agent, 0.05 + rnd() * 0.5, t.org, t.team, end);
        } else if (p < 0.82) {
          insert.run(t.thread, draft, draft, 'discarded', null, person, 0, agent, null, t.org, t.team, end);
        } else if (p < 0.93) {
          insert.run(t.thread, draft, draft, 'discarded', null, agent, 1, agent, null, t.org, t.team, end);
        }
      }
      if (rnd() < 0.15 && (!pinned.has(t.thread) || running(MODEL, now - i * DAY_MS))) {
        const at = new Date(Math.min(now, now - i * DAY_MS - rnd() * DAY_MS)).toISOString();
        insert.run(t.thread, '', null, 'posted', 'agent', agent, 1, agent, null, t.org, t.team, at);
      }
    }
  }
  const open = DB.sqlite.prepare(`INSERT OR IGNORE INTO drafts (thread, body, person, created_at,
      updated_at, origin, origin_body) VALUES (?, 'Looking into it.', ?, ?, ?, ?, 'Looking into it.')`);
  const at = new Date(now - 3600000).toISOString();
  threads.slice(0, 3).forEach((t) => open.run(t.thread, agent, at, at, agent));
}

/**
 * What the agents of their customers' threads did, the last DRAFT_DAYS days (`agent_actions`, as
 * src/agentactions.js records them): a commit to a knowledge base about every other day a thread,
 * a resolution or a label now and then, a follow-up or two; less of each where the wrap-up
 * experiment gives them none, a few more wake-ups of their own. And how the wrap-up experiment's
 * arms stood each day of its window (`experiment_states`, as src/experimentstates.js counts
 * them): more of `none`'s threads left open.
 */
function seedActions(DB, rnd, now) {
  const threads = DB.sqlite.prepare('SELECT thread, org, team FROM threads ORDER BY thread').all()
    .filter((t) => AGENTS.has(t.org));
  const insert = DB.sqlite.prepare(`INSERT INTO agent_actions (agent, action, repo, sha, files,
      org, team, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const act = (t, action, at, repo = null, files = null) => insert.run(
    t.thread,
    action,
    repo,
    repo ? Math.floor(rnd() * 2 ** 32).toString(16).padStart(8, '0').repeat(5) : null,
    files,
    t.org,
    t.team,
    new Date(at).toISOString(),
  );
  const FOLLOWUPS = ['ask_teammate', 'sidebar_followup', 'wakeup_after', 'wakeup_after_idle', 'request_membership'];
  for (let i = DRAFT_DAYS - 1; i >= 0; i -= 1) {
    for (const t of threads) {
      const at = Math.min(now, now - i * DAY_MS - rnd() * DAY_MS * 0.9);
      const none = running(WRAPUP, at) && assignedArm(WRAPUP, t.thread).id === 'none';
      if (rnd() < (none ? 0.32 : 0.5)) {
        const team = rnd() < 0.3;
        const repo = team ? `kb-team-${t.team}` : `kb-org-${t.org}`;
        const tool = !team && rnd() < 0.1 ? 'draw_stack' : 'kb_write';
        act(t, tool, at, repo, 1 + Math.floor(rnd() * 3));
      }
      if (rnd() < (none ? 0.12 : 0.25)) {
        act(t, 'resolve', at);
      }
      if (rnd() < 0.08) {
        act(t, 'label', at);
      }
      if (rnd() < (none ? 0.35 : 0.3)) {
        // Without the wrap-up, more of them are wake-ups of the agent's own.
        const pick = none && rnd() < 0.3 ? 'wakeup_after_idle' : FOLLOWUPS[Math.floor(rnd() * 5)];
        act(t, pick, at);
      }
    }
  }
  const state = DB.sqlite.prepare(`INSERT INTO experiment_states (experiment, arm, day, org, team,
      threads, open, waiting, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // The arm's threads of each customer and team, more of them each day of the window.
  const of = new Map();
  for (const t of threads) {
    const k = [t.org, t.team, assignedArm(WRAPUP, t.thread).id].join('|');
    of.set(k, (of.get(k) || 0) + 1);
  }
  for (let d = Date.parse(WRAPUP.from); d <= now && d < Date.parse(WRAPUP.until); d += DAY_MS) {
    const grown = Math.min(1, ((d - Date.parse(WRAPUP.from)) / DAY_MS + 1) / 4);
    for (const t of [...new Map(threads.map((x) => [`${x.org}|${x.team}`, x])).values()]) {
      for (const [arm, open, waiting] of [['daily', 0.42, 0.12], ['none', 0.55, 0.2]]) {
        const n = Math.round((of.get([t.org, t.team, arm].join('|')) || 0) * grown);
        const day = new Date(d).toISOString().slice(0, 10);
        const at = new Date(Math.min(now, d + DAY_MS - 3600000)).toISOString();
        const [o, w] = [Math.round(n * open), Math.round(n * waiting)];
        state.run(WRAPUP.id, arm, day, t.org, t.team, n, o, w, at);
      }
    }
  }
}

/** A seeded random number generator (Park and Miller's), for the same preview every time. */
function random(seed) {
  let a = seed;
  return () => {
    a = (a * 16807) % 2147483647;
    return (a - 1) / 2147483646;
  };
}

/** The flow of the last HOUR_DAYS days and today by the hour, up to the hour of `now`. */
function seedHours(DB, rnd, now, at) {
  const today = new Date(now).toISOString().slice(0, 10);
  const since = new Date(now - HOUR_DAYS * DAY_MS).toISOString().slice(0, 10);
  const rows = DB.sqlite.prepare(`SELECT * FROM cogs_usage
    WHERE day >= ? AND (source IN ('meter', 'account') OR service = 'clickhouse')
      AND service != 'volume'`).all(since)
    .filter((r) => !isStock(r.service, r.metric));
  const insert = DB.sqlite.prepare(`INSERT INTO cogs_hours (day, hour, source, service, metric, detail,
      org, team, quantity, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const shapes = new Map();
  const shape = (day) => {
    if (!shapes.has(day)) {
      const hours = day === today ? new Date(now).getUTCHours() + 1 : 24;
      const w = Array.from({ length: hours }, (_, h) => 0.15 + (h >= 7 && h <= 22 ? 1 : 0)
        + (h >= 13 && h <= 17 ? 0.6 : 0) + 0.3 * rnd());
      const sum = w.reduce((n, x) => n + x, 0);
      shapes.set(day, w.map((x) => x / sum));
    }
    return shapes.get(day);
  };
  for (const r of rows) {
    shape(r.day).forEach((part, hour) => insert.run(
      r.day,
      hour,
      r.source,
      r.service,
      r.metric,
      r.detail,
      r.org,
      r.team,
      r.quantity * part,
      at,
    ));
  }
}

/**
 * The experiments' register in the preview (src/experimentplans.js), as the Experiments page
 * shows it: the plans migration 0139 registered late, moved to the preview's windows
 * (`placeExperiments`), but the quiet experiment's, whose plan ends a day before its code does (a
 * deviation); the playbooks experiment pre-registered the day before its window, then amended;
 * the prompt experiment amended to read the impact metrics;
 * an experiment registered for next week that has no code yet; and an event in the windows.
 */
function seedRegister(DB, today) {
  const at = (days) => new Date(today + days * DAY_MS).toISOString();
  const plans = DB.sqlite.prepare('SELECT experiment, plan FROM experiment_plans WHERE version = 1').all();
  const put = DB.sqlite.prepare('UPDATE experiment_plans SET plan = ?, at = ?, why = ? WHERE experiment = ? AND version = 1');
  const add = DB.sqlite.prepare(`INSERT INTO experiment_plans (experiment, version, plan, why, at, by)
    VALUES (?, ?, ?, ?, ?, ?)`);
  for (const { experiment, plan } of plans) {
    const x = EXPERIMENTS.find((e) => e.id === experiment);
    const p = {
      ...JSON.parse(plan),
      from: new Date(x.from).toISOString(),
      until: new Date(x.until).toISOString(),
    };
    if (experiment === 'quiet') {
      p.until = new Date(Date.parse(x.until) - DAY_MS).toISOString();
    }
    if (experiment === 'playbooks') {
      put.run(
        JSON.stringify({ ...p, secondary: p.secondary.filter((m) => m !== 'followups_per_thread') }),
        new Date(Date.parse(x.from) - DAY_MS).toISOString(),
        null,
        experiment,
      );
      add.run(
        experiment,
        2,
        JSON.stringify(p),
        'Follow-ups too: the told playbooks ask colleagues less, maybe.',
        at(-1),
        'dana@example.com',
      );
    } else {
      put.run(JSON.stringify(p), at(0), 'Registered after its window opened, from src/experiments.js and docs/ARCHITECTURE.md.', experiment);
    }
  }
  const metrics = Object.fromEntries(DB.sqlite.prepare(`SELECT id, version, def FROM experiment_metrics
    ORDER BY id, version`).all().map((m) => [m.id, { ...JSON.parse(m.def), version: m.version }]));
  // The playbooks experiment amended again, to read its threads' outcomes beside its cost (the
  // hierarchy of metrics): exploratory, as they came after its window opened.
  const playbooks = JSON.parse(DB.sqlite.prepare(`SELECT plan FROM experiment_plans
    WHERE experiment = 'playbooks' AND version = 2`).get().plan);
  const outcomes = ['answered_day', 'resolved_week', 'engagement_share', 'engaged_replied_share'];
  // It means to find 12%: more than its window lets the cost per reply find, so it can be extended.
  add.run('playbooks', 3, JSON.stringify({
    ...playbooks,
    mde: 0.12,
    secondary: [...outcomes, ...playbooks.secondary],
    metrics: {
      ...playbooks.metrics,
      ...Object.fromEntries(outcomes.map((m) => [m, metrics[m]])),
    },
  }), 'The outcomes beside the cost: answered, resolved, and the engagement that leads there.', at(0), 'dana@example.com');
  // The prompt experiment amended to read how its cases moved too (src/impact.js, the impact
  // facts): exploratory, as they came after its window opened.
  const prompt = JSON.parse(DB.sqlite.prepare(`SELECT plan FROM experiment_plans
    WHERE experiment = 'prompt' AND version = 1`).get().plan);
  const impact = ['resolution_pace', 'resolved_week_of_reply', 'first_reply_pace', 'opspile_share'];
  add.run('prompt', 2, JSON.stringify({
    ...prompt,
    secondary: [...impact, ...prompt.secondary],
    metrics: { ...prompt.metrics, ...Object.fromEntries(impact.map((m) => [m, metrics[m]])) },
  }), 'How the cases moved beside the cost: resolution and first-reply pace, and opspile\'s use.', at(0), 'dana@example.com');
  // The wrap-up experiment extended for power in its plan, which the code does not have yet.
  const wrapup = JSON.parse(DB.sqlite.prepare(`SELECT plan FROM experiment_plans
    WHERE experiment = 'wrapup' AND version = 1`).get().plan);
  add.run('wrapup', 2, JSON.stringify({ ...wrapup, until: at(24) }), 'Extended for power: the cost per reply would find −45% by the end, and the plan means to find 20%.', at(0), 'dana@example.com');
  const lineup = DB.sqlite.prepare(`INSERT INTO model_lineups (version, at, base, models, why, by)
    VALUES (?, ?, ?, ?, ?, ?)`);
  for (const l of lineupsAt(today)) {
    lineup.run(l.version, l.at, l.base, JSON.stringify(l.models), l.why, l.by);
  }
  add.run('digest', 1, JSON.stringify({
    title: 'A morning digest of the threads waiting on the team',
    hypothesis: 'A digest of what waits each morning leaves fewer threads waiting on the team, at no more cost per reply.',
    from: at(7),
    until: at(21),
    unit: 'channel',
    arms: [{ id: 'off', label: 'No digest' }, { id: 'digest', label: 'A digest at 9:00' }],
    baseline: 'off',
    primary: 'waiting_share',
    secondary: ['open_share'],
    guardrails: [{ metric: 'cost_per_reply', margin: 0.1 }],
    mde: 0.15,
    decision: 'Ship where the share waiting on the team falls and the cost per reply rises by no more than 10%.',
    outcome: null,
    conclusion: '',
    metrics: Object.fromEntries(['waiting_share', 'open_share', 'cost_per_reply']
      .map((m) => [m, metrics[m]])),
  }), null, at(0), 'dana@example.com');
  DB.sqlite.prepare(`INSERT INTO experiment_events (at, title, note, created_at, by)
    VALUES (?, ?, ?, ?, ?)`).run(at(-2), 'A deploy: the agents read threads in pages of 50', 'Both arms of every experiment.', at(0), 'dana@example.com');
  // The metrics' review (src/metricreview.js): one that is another by definition, one that
  // measures what another does, and one long retired.
  const metric = DB.sqlite.prepare(`INSERT INTO experiment_metrics (id, version, def, at, by)
    VALUES (?, 1, ?, ?, ?)`);
  const def = (d) => JSON.stringify({
    description: '', type: 'ratio', better: 'lower', format: 'usd', scale: 1, ...d,
  });
  metric.run('spend_per_reply', def({ label: 'Spend per reply', num: 'bedrock_usd', den: 'replies' }), at(-3), 'dana@example.com');
  metric.run('cost_per_turn', def({ label: 'Cost per turn', num: 'bedrock_usd', den: 'turns' }), at(-2), 'dana@example.com');
  metric.run('calls_per_turn', def({
    label: 'Tool calls per turn', num: 'tool_calls', den: 'turns', format: 'number', retired: true,
  }), at(-9), 'dana@example.com');
}

export function seedCogs(DB, now = Date.now(), bucket = null) {
  const pairs = DB.sqlite.prepare(`SELECT org, team, COUNT(*) AS n FROM threads
    WHERE org != '_unassigned' GROUP BY org, team ORDER BY org, team`).all();
  if (!pairs.length) {
    return;
  }
  const rnd = random(4242);
  const insert = DB.sqlite.prepare(`INSERT INTO cogs_usage (day, source, service, metric, detail, org, team,
      quantity, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (day, source, service, metric, detail, org, team) DO UPDATE SET quantity = quantity + excluded.quantity`);
  const at = new Date(now).toISOString();
  const today = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`);
  placeExperiments(today);
  seedRegister(DB, today);
  DB.sqlite.exec('BEGIN');
  for (let i = DAYS - 1; i >= 0; i -= 1) {
    const ms = today - i * DAY_MS;
    const day = new Date(ms).toISOString().slice(0, 10);
    const weekday = new Date(ms).getUTCDay();
    // Weekends are quiet, the volume grows over the months, and today is not over yet.
    const load = (weekday === 0 || weekday === 6 ? 0.3 : 1) * (0.6 + 0.4 * ((DAYS - i) / DAYS))
      * (i === 0 ? (now - today) / DAY_MS : 1);
    const put = (source, service, metric, detail, org, team, q) => {
      if (q > 0) {
        insert.run(day, source, service, metric, detail, org, team, q, at);
      }
    };
    let all = 0;
    for (const { org, team, n } of pairs) {
      const messages = Math.round(n * 6 * load * (0.5 + rnd()));
      const threads = Math.round(messages / (2.5 + rnd() * 2));
      all += messages;
      put('d1', 'volume', 'messages', '', org, team, messages);
      put('d1', 'volume', 'threads', '', org, team, threads);
      put('meter', 'workers', 'requests', '', org, team, messages * 14);
      put('meter', 'd1', 'rows_read', '', org, team, messages * 3800);
      put('meter', 'd1', 'rows_written', '', org, team, messages * 45);
      put('meter', 'r2', 'class_a', 'raw', org, team, messages * 1.2);
      put('meter', 'r2', 'class_b', 'raw', org, team, messages * 2);
      put('meter', 'r2', 'class_a', 'channels', org, team, messages * 1.6);
      put('meter', 'r2', 'class_b', 'channels', org, team, messages * 22);
      put('meter', 'queues', 'operations', '', org, team, messages * 18);
      put('meter', 'workers_ai', 'input_tokens', '@cf/cloudflare/clef', org, team, messages * 2100);
      put('meter', 'workers_ai', 'input_tokens', '@cf/cloudflare/clairic', org, team, messages * 1500);
      put('meter', 'workers_ai', 'input_tokens', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', org, team, messages * 320);
      put('meter', 'workers_ai', 'output_tokens', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', org, team, messages * 9);
      put('meter', 'workers_ai', 'input_tokens', '@cf/baai/bge-base-en-v1.5', org, team, messages * 1100);
      put('meter', 'vectorize', 'queried_dims', 'roots', org, team, messages * 0.4 * DIMENSIONS);
      put('meter', 'ai_search', 'ingest_tokens', '', org, team, messages * 70);
      put('meter', 'ai_search', 'uploads', '', org, team, messages * 0.8);
      put('meter', 'ai_search', 'ingest_bytes', '', org, team, messages * 0.8 * 650);
      put('account', 'artifacts', 'operations', '', org, team, messages * 3);
      const opus = 'us.anthropic.claude-opus-5-5';
      const sonnet = 'us.anthropic.claude-sonnet-5-5';
      if (AGENTS.has(org) && i < MODEL_DAYS) {
        // The model experiment (src/experiments.js): half the work in each arm. Sonnet takes a
        // few more rounds for the same work, at half the price per token.
        // Crossed with the playbooks experiment's arms, whose told playbooks save a few rounds,
        // the prompt experiment's, whose short prompt reads far less and fails a little more,
        // the wrap-up experiment's, a third cheaper without the wrap-ups, and the quiet
        // experiment's, whose agents take no turns in a third of the channels.
        for (const [arm, model, part] of [['opus', opus, 0.5], ['sonnet', sonnet, 0.58]]) {
          for (const [told, share] of [['off', 0.5], ['clef', 0.46]]) {
            for (const [prompt, read, failing] of [['full', 52000, 0.04], ['short', 31000, 0.065]]) {
              for (const [wrapup, less] of [['daily', 0.5], ['none', 0.34]]) {
                for (const [rest, few] of [['always', 0.5], ['quiet', 0.36]]) {
                  const m = messages * part * share * 0.5 * less * 2 * few;
                  const arms = `#model=${arm}#playbooks=${told}#prompt=${prompt}#wrapup=${wrapup}`
                    + `#quiet=${rest}`;
                  const tag = `${model}${arms}`;
                  put('meter', 'bedrock', 'input_tokens', tag, org, team, m * 2400);
                  put('meter', 'bedrock', 'output_tokens', tag, org, team, m * 1300);
                  put('meter', 'bedrock', 'cache_read_tokens', tag, org, team, m * read);
                  put('meter', 'bedrock', 'cache_write_1h_tokens', tag, org, team, m * (read / 8.5));
                  put('meter', 'volume', 'tool_calls', arms, org, team, Math.round(m * 9));
                  put('meter', 'volume', 'tool_errors', arms, org, team, Math.round(m * 9 * failing));
                }
              }
            }
          }
        }
      } else if (AGENTS.has(org) && i >= CACHE_DAYS[0] && i <= CACHE_DAYS[1]) {
        // The cache experiment: half the work in each arm. The five-minute cache misses between
        // turns, so it writes more, at a lower price per token.
        for (const [arm, part] of [['long', 0.52], ['short', 0.48]]) {
          const m = messages * part;
          const tag = `${opus}#cache=${arm}`;
          put('meter', 'bedrock', 'input_tokens', tag, org, team, m * 2400);
          put('meter', 'bedrock', 'output_tokens', tag, org, team, m * 1300);
          if (arm === 'long') {
            put('meter', 'bedrock', 'cache_read_tokens', tag, org, team, m * 52000);
            put('meter', 'bedrock', 'cache_write_1h_tokens', tag, org, team, m * 6100);
          } else {
            put('meter', 'bedrock', 'cache_read_tokens', tag, org, team, m * 49500);
            put('meter', 'bedrock', 'cache_write_tokens', tag, org, team, m * 8600);
          }
        }
      } else if (AGENTS.has(org)) {
        put('meter', 'bedrock', 'input_tokens', opus, org, team, messages * 2400);
        put('meter', 'bedrock', 'output_tokens', opus, org, team, messages * 1300);
        put('meter', 'bedrock', 'cache_read_tokens', opus, org, team, messages * 52000);
        put('meter', 'bedrock', 'cache_write_1h_tokens', opus, org, team, messages * 6100);
      }
      const phase = LINEUPS.findLastIndex((l) => i <= l.days);
      if (AGENTS.has(org) && phase >= 0) {
        // The phase's pinned threads (Astra's price from the catalog, as COGS has none of its own).
        for (const model of LINEUPS[phase].models) {
          const { part, failing } = WORK[model];
          const m = messages * part;
          const arms = `#models-${phase + 1}=${armOfModel(model)}`;
          const tag = `${model}${arms}`;
          if (model === US.astra) {
            put('meter', 'bedrock', 'catalog_usd', tag, org, team, m * 0.035);
          }
          put('meter', 'bedrock', 'input_tokens', tag, org, team, m * 2400);
          put('meter', 'bedrock', 'output_tokens', tag, org, team, m * 1300);
          put('meter', 'bedrock', 'cache_read_tokens', tag, org, team, m * 52000);
          put('meter', 'volume', 'tool_calls', arms, org, team, Math.round(m * 9));
          put('meter', 'volume', 'tool_errors', arms, org, team, Math.round(m * 9 * failing));
        }
      }
      if (AGENTS.has(org)) {
        // The thread agents: Claude on Bedrock (above), their Durable Objects and their browser.
        put('meter', 'workers_ai', 'input_tokens', '@cf/cloudflare/clef', org, team, messages * 400);
        put('meter', 'browser_run', 'browser_ms', '', org, team, messages * 900 * rnd());
        put('account', 'durable_objects', 'requests', '', org, team, messages * 9);
        put('account', 'durable_objects', 'gb_s', '', org, team, messages * 140 * DO_GB);
      }
    }
    // Shared: the inbox's lists and live updates, the cron, search, the team rooms.
    put('meter', 'workers', 'requests', '', '', '', 9000 * load);
    put('meter', 'd1', 'rows_read', '', '', '', 4.2e6 * load);
    put('meter', 'd1', 'rows_written', '', '', '', 2400 * load);
    put('meter', 'r2', 'class_b', 'channels', '', '', 1800 * load);
    put('meter', 'ai_search', 'fulltext_queries', '', '', '', 40 * load);
    put('meter', 'workers_ai', 'input_tokens', '@cf/baai/bge-base-en-v1.5', '', '', 60 * 12 * load);
    put('meter', 'vectorize', 'queried_dims', 'content', '', '', 60 * DIMENSIONS * load);
    put('meter', 'analytics_engine', 'points', '', '', '', all * 9 + 3000 * load);
    // A model the price list does not know yet.
    if (i < 10) {
      put('meter', 'workers_ai', 'input_tokens', '@cf/cloudflare/clef-next', '', '', 4000 * load);
    }
    put('account', 'workers', 'cpu_ms', '', '', '', (all * 60 + 400000) * load);
    put('account', 'workers_logs', 'events', '', '', '', (all * 18 + 30000) * load);
    put('account', 'analytics_engine', 'queries', '', '', '', 72 * 6);
    for (const team of [...new Set(pairs.map((p) => p.team))]) {
      put('account', 'durable_objects', 'requests', '', '', team, 900 * load);
      put('account', 'durable_objects', 'gb_s', '', '', team, 40 * load);
    }
    put('d1', 'volume', 'days', '', '', '', 1);
    // ClickHouse Cloud's bill (the agents' memory), the last 31 days: shared, by part.
    if (i < 31) {
      put('d1', 'clickhouse', 'compute', 'memory', '', '', 2.4 * load + 0.6);
      put('d1', 'clickhouse', 'storage', 'memory', '', '', 0.02 * (31 - i));
      put('d1', 'clickhouse', 'backup', 'memory', '', '', 0.01 * (31 - i));
      put('d1', 'clickhouse', 'other', 'memory', '', '', 0.05 * load);
    }
    // Stock, measured once a day for the last 60: it grows.
    if (i < 60) {
      const grown = 1 + (60 - i) / 60;
      put('account', 'r2', 'stored_bytes', 'helix-opspile-raw', '', '', 0.06e9 * grown);
      put('account', 'r2', 'stored_bytes', 'helix-opspile-channels', '', '', 0.02e9 * grown);
      put('account', 'r2', 'stored_bytes', 'helix-opspile-files', '', '', 0.11e9 * grown);
      put('account', 'vectorize', 'stored_dims', 'helix-opspile-roots', '', '', 11000 * grown * DIMENSIONS);
      put('account', 'vectorize', 'stored_dims', 'helix-opspile-content', '', '', 3500 * grown * DIMENSIONS);
      put('d1', 'd1', 'stored_bytes', '', '', '', 32e6 * grown);
      put('d1', 'workers', 'subscription', '', '', '', 1);
      // Cloudflare Access: the seats grow, shared and the teams' alike.
      const seats = 38 + Math.round(24 * grown) - 24;
      const teams = [...new Set(pairs.map((p) => p.team))];
      for (const team of ['', ...teams]) {
        put('d1', 'zero_trust', 'seats', '', '', team, seats / (teams.length + 1));
      }
      for (const { org, team, n } of pairs) {
        put('d1', 'ai_search', 'stored_bytes', '', org, team, n * 4 * 650 * grown);
        if (AGENTS.has(org)) {
          put('d1', 'durable_objects', 'stored_bytes', '', org, team, n * 2.5e6 * grown);
        }
      }
    }
  }
  seedHours(DB, rnd, now, at);
  seedDrafts(DB, rnd, now);
  seedActions(DB, rnd, now);
  seedQuietTurns(DB, rnd, today, pairs, now);
  seedPasts(bucket, rnd, pairs, now);
  DB.sqlite.exec('COMMIT');
}
