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
 * Which team's knowledge base a topic belongs in, as Clef decides it (docs/ARCHITECTURE.md,
 * "Labels and facts"; docs/STATE-MACHINES.md, "Topic teams"). The team most of a topic's threads
 * are filed under is not the answer: one team files most of the inbox's threads, so it would hold
 * every topic. Clef is asked instead, for each team, "Is this topic the work of <team>: <what it
 * does>?" (`teamQuestions`), on the topic's title, question and area (`topicState`), as it is
 * asked an area's or a technology's question of a thread:
 *
 * - what a team does (`workOf`) is the first sentence of its knowledge base's `systemprompt.md`,
 *   under its first heading ("<Team> and its threads"), without the channels it counts; else
 *   the technologies it follows, else its catalog's; and the areas and topics it follows. None
 *   that names a customer, and a team with none of them is asked nothing;
 * - the team Clef is surest of is picked when it is at TEAM_MIN or above (`pickTeam`); the
 *   majority is the tiebreak (within TEAM_TIE of the best) and the prior (no team at TEAM_MIN),
 *   and a team none was described is the prior's;
 * - a call that fails, or a knowledge base that could not be read, is no answer: nothing is
 *   decided, and the next run asks again (a draft is not written meanwhile, src/topicdrafts.js).
 *
 * Each decision is kept by path, with the question it was asked on (`topic_teams`): what the cron
 * writes a draft by (`teamFor`), what the Topics page shows beside a topic in another team's
 * knowledge base ("Clef would put this in …", and Move to it, src/topicsapi.js transferArea),
 * and what the knowledge-base agent's review is told. The confirmed topics and the drafts are
 * decided by the cron (`decideTeams`), TEAMS_PER_RUN a run, again when their question changed or
 * TEAM_DAYS after.
 * Nothing moves by itself.
 */

import { SYSTEM_PROMPT, systemPromptBody } from './agent/okf.js';
import { CONFIRMED, parentOf, TOPIC_ROWS } from './areas.js';
import { CLEF, CLEF_MODEL, MAX_QUESTIONS } from './label.js';
import { readMarkdown } from './mdast.js';
import { questionKeys } from './techid.js';
import { KB_IO } from './topicconfirm.js';
import { namesOne } from './topicnames.js';

/**
 * A team is picked at this answer or above; below it for every team, the majority stands. Of the
 * 24 confirmed topics of December 17, the teams whose descriptions name sign-in, CDN or SEO in
 * passing got 0.50 to 0.56 for topics that are another's; the team a topic is the work of, 0.68
 * and above.
 */
export const TEAM_MIN = 0.6;
/**
 * The majority wins a tie: an answer for it this near the best one's. Clef's answers of one
 * question move by some 0.03 from one call to the next, and a topic of two teams' work (a
 * product's feature on another's platform) has both near 0.9.
 */
export const TEAM_TIE = 0.1;
/** Float slack of the tie: 0.9 - 0.8 is a hair over 0.1. */
const EPSILON = 1e-9;
/** Topics decided a cron run. */
export const TEAMS_PER_RUN = 4;
/** A decision is asked again after this many days: what the teams say of themselves changes. */
export const TEAM_DAYS = 7;
/** The longest description of a team's work Clef is asked about, in characters. */
export const MAX_WORK = 400;
const DAY_MS = 86400000;

// ---- what a team does ---------------------------------------------------------------------

/** The text of mdast `node`, its words only. */
function textOf(node) {
  if (node.type === 'text' || node.type === 'inlineCode') {
    return node.value;
  }
  return (node.children || []).map(textOf).join('');
}

/** The first sentence of `text`: up to a full stop outside brackets that a capital follows. */
export function firstSentence(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === '(' || c === '[') {
      depth += 1;
    } else if ((c === ')' || c === ']') && depth) {
      depth -= 1;
    } else if (/[.!?]/.test(c) && !depth && /^ +["'(]?\p{Lu}/u.test(s.slice(i + 1))) {
      return s.slice(0, i + 1);
    }
  }
  return s;
}

/**
 * Sentence `s` without its last clause after a colon outside brackets where that counts the
 * team's channels or its share of the inbox ("…: about 25 customer channels on Slack"), which
 * says how big a team is, not what it does.
 */
export function withoutCounts(s) {
  let depth = 0;
  let colon = -1;
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '(' || s[i] === '[') {
      depth += 1;
    } else if ((s[i] === ')' || s[i] === ']') && depth) {
      depth -= 1;
    } else if (s[i] === ':' && !depth && s[i + 1] === ' ') {
      colon = i;
    }
  }
  if (colon > 0 && /\b(channels?|inbox)\b/i.test(s.slice(colon))) {
    return `${s.slice(0, colon)}.`;
  }
  return s;
}

/** `s` at most `n` characters, cut at a word. */
const cut = (s, n) => (s.length <= n ? s : `${s.slice(0, n).replace(/\s+\S*$/, '')}…`);

/**
 * What a team's `systemprompt.md` (`text`) says it does: the first sentence of the first
 * paragraph under its first heading (else of its first paragraph), without the channels it counts
 * (`withoutCounts`), at most MAX_WORK characters; null for none.
 */
export function promptWork(text) {
  const tree = readMarkdown(systemPromptBody(text));
  const nodes = tree.children || [];
  const heading = nodes.findIndex((n) => n.type === 'heading');
  const para = nodes.slice(heading + 1).find((n) => n.type === 'paragraph')
    || nodes.find((n) => n.type === 'paragraph');
  const s = para ? withoutCounts(firstSentence(textOf(para))) : '';
  return s.length >= 20 ? cut(s, MAX_WORK) : null;
}

const list = (names) => {
  const xs = [...new Set(names.filter(Boolean))];
  return xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}` : xs[0] || '';
};

/**
 * What team `t` does, as Clef is asked about it (`{ name, prompt, follows, catalog, areas }`:
 * its `systemprompt.md`'s text, the names of the technologies it follows and of its catalog's,
 * and of the areas and topics it follows): `promptWork`, else "<name> supports <what it follows,
 * else its catalog>", then "It follows threads about <its areas>"; null when there is nothing,
 * or all of it names one of `customers`.
 */
export function workOf(t, customers = []) {
  const clean = (s) => (s && !namesOne(s, customers) ? s : null);
  const own = clean(t.prompt ? promptWork(t.prompt) : null);
  const tech = clean(list(t.follows?.length ? t.follows : t.catalog || []));
  const first = own || (tech ? `${t.name} supports ${cut(tech, MAX_WORK)}.` : null);
  const areas = clean(list(t.areas || []));
  const out = [first, areas ? `It follows threads about ${areas}.` : null].filter(Boolean).join(' ');
  return out ? cut(out, MAX_WORK + 120) : null;
}

// ---- Clef ---------------------------------------------------------------------------------

/** What Clef reads of topic `t` (`{ name, what }`), under `area` (`{ name, what }`, or none). */
export const topicState = (t, area = null) => [
  'A topic of the support inbox of Adobe\'s enterprise customers: a group of their threads that one'
    + ' team works and keeps knowledge of.',
  area ? `Its area: ${area.name} (${area.what}).` : null,
  `Its title: ${t.name}.`,
  `Its threads are about ${t.what}.`,
].filter(Boolean).join('\n');

/** The Clef questions of `teams` (`[{ slug, name, work }]`), one each, by the hash of its slug. */
export function teamQuestions(teams) {
  const keys = questionKeys(teams.map((t) => t.slug));
  return Object.fromEntries(teams.map((t) => [`team.${keys[t.slug]}`, {
    type: 'noul',
    instructions: `Is this topic the work of ${t.name}: ${t.work.replace(/[.\s]+$/, '')}?`,
  }]));
}

/** Clef's answers of `teams` in `answers`, `{ slug: p }`; a team it left out has none. */
export function teamAnswers(teams, answers) {
  const keys = questionKeys(teams.map((t) => t.slug));
  const out = {};
  for (const t of teams) {
    const p = answers?.[`team.${keys[t.slug]}`]?.noul;
    if (typeof p === 'number' && Number.isFinite(p)) {
      out[t.slug] = Math.round(p * 1000) / 1000;
    }
  }
  return out;
}

/**
 * The team of answers `ps` (`{ slug: p }`), with `prior` the team most of the topic's threads are
 * filed under: the surest at TEAM_MIN or above (`by: 'clef'`), the prior where it is within
 * TEAM_TIE of it (`'tie'`), else the prior (`'prior'`, p its answer or null). `{ team, p, runner,
 * runner_p, by }`, the runner the next best other than the team picked.
 */
export function pickTeam(ps, prior) {
  const ranked = Object.entries(ps).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const [best] = ranked;
  const priorP = prior in ps ? ps[prior] : null;
  let team;
  let by;
  if (best && best[1] >= TEAM_MIN) {
    const near = priorP !== null && best[1] - priorP <= TEAM_TIE + EPSILON;
    const tie = Boolean(prior) && near && best[0] !== prior;
    team = tie ? prior : best[0];
    by = tie ? 'tie' : 'clef';
  } else {
    team = prior || best?.[0] || null;
    by = 'prior';
  }
  const runner = ranked.find(([slug]) => slug !== team) || null;
  return {
    team,
    p: team in ps ? ps[team] : null,
    runner: runner ? runner[0] : null,
    runner_p: runner ? runner[1] : null,
    by,
  };
}

/**
 * Clef's answers of `teams` on topic state `state`: `{ ps }`, or `{ failed }` when a call failed
 * or left a team out (a failure is no answer: nothing is decided on half of them). In calls of
 * MAX_QUESTIONS, all at once.
 */
export async function askTeams(env, state, teams) {
  if (!teams.length) {
    return { ps: {} };
  }
  if (!env.AI) {
    return { failed: 'no Workers AI' };
  }
  const calls = [];
  for (let i = 0; i < teams.length; i += MAX_QUESTIONS) {
    calls.push(teams.slice(i, i + MAX_QUESTIONS));
  }
  const settled = await Promise.allSettled(calls.map((group) => env.AI.run(CLEF, {
    model: CLEF_MODEL, state, questions: teamQuestions(group),
  })));
  const ps = {};
  for (let i = 0; i < calls.length; i += 1) {
    const s = settled[i];
    if (s.status === 'rejected') {
      return { failed: String(s.reason?.message || s.reason || 'failed').slice(0, 200) };
    }
    Object.assign(ps, teamAnswers(calls[i], s.value?.answers));
  }
  return teams.every((t) => t.slug in ps) ? { ps } : { failed: 'Clef left a team out' };
}

// ---- D1 and the knowledge bases -----------------------------------------------------------

/** A read that found no file (or no knowledge bases at all) is none; any other error a failure. */
const NONE = /^(no such file|knowledge bases are not configured)/;

/**
 * Every team with a knowledge base, as Clef is asked about it: `{ teams: [{ slug, name, work }] }`
 * (those with something to say, `workOf`, by slug), or `{ failed }` when a `systemprompt.md`
 * could not be read (it may have said what the team does). `io` reads the knowledge bases.
 */
export async function teamsToAsk(env, io = KB_IO) {
  const [{ results: teams }, { results: follows }, { results: catalog }, { results: areas },
    { results: orgs }] = await Promise.all([
    env.DB.prepare(`SELECT t.slug, t.name FROM teams t JOIN knowledge_bases k
      ON k.repo = 'kb-team-' || t.slug ORDER BY t.slug`).all(),
    env.DB.prepare(`SELECT f.team, (SELECT s.name FROM tech_stack s WHERE s.tech = f.tech
        ORDER BY s.team = f.team DESC, s.team = 'admin' DESC, s.team LIMIT 1) AS name
      FROM team_follows f ORDER BY f.team, f.tech`).all(),
    env.DB.prepare(`SELECT team, name FROM tech_stack WHERE path IS NOT NULL AND enabled = 1
      ORDER BY team, tech`).all(),
    env.DB.prepare(`SELECT f.team, (SELECT a.name FROM areas a WHERE a.id = f.target
        ORDER BY a.team = 'admin' DESC, a.team LIMIT 1) AS name
      FROM team_follows_by f WHERE f.kind = 'area' ORDER BY f.team, f.target`).all(),
    // Their names, not their slugs: a slug may be a word ("the"), a name is what a text says.
    env.DB.prepare("SELECT name FROM orgs WHERE COALESCE(type, 'customer') = 'customer'").all(),
  ]);
  const by = (rows) => {
    const m = new Map();
    for (const r of rows || []) {
      if (r.name) {
        m.set(r.team, [...(m.get(r.team) || []), r.name]);
      }
    }
    return m;
  };
  const [followed, own, inAreas] = [by(follows), by(catalog), by(areas)];
  const customers = (orgs || []).map((o) => o.name).filter(Boolean);
  const prompts = await Promise.all((teams || []).map(async (t) => {
    const f = await Promise.resolve(io.read(env, `kb-team-${t.slug}`, SYSTEM_PROMPT))
      .catch((e) => ({ error: e.message }));
    return f && !f.error ? { text: f.text } : { error: f?.error || 'unreadable' };
  }));
  const failed = prompts.find((f) => f.error && !NONE.test(f.error));
  if (failed) {
    return { failed: `${SYSTEM_PROMPT}: ${failed.error}` };
  }
  const out = (teams || []).map((t, i) => ({
    slug: t.slug,
    name: t.name || t.slug,
    work: workOf({
      name: t.name || t.slug,
      prompt: prompts[i].text || null,
      follows: followed.get(t.slug) || [],
      catalog: own.get(t.slug) || [],
      areas: inAreas.get(t.slug) || [],
    }, customers),
  })).filter((t) => t.work);
  return { teams: out };
}

/** The team most of the threads Clef put in `path` are filed under, or null. */
export async function majorityOf(env, path) {
  const row = await env.DB.prepare(`SELECT t.team, COUNT(*) AS n FROM thread_areas a
      JOIN threads t ON t.thread = a.thread WHERE a.area = ? AND t.team IS NOT NULL
    GROUP BY t.team ORDER BY n DESC, t.team LIMIT 1`).bind(path).first();
  return row?.team || null;
}

/** What Clef reads of topic `topic` (`topicState`), with the area or topic above it from D1. */
export async function stateOfTopic(env, topic) {
  const up = parentOf(topic.path);
  const area = up ? await env.DB.prepare(`SELECT name, what FROM (${TOPIC_ROWS}) WHERE id = ?`)
    .bind(up).first() : null;
  return topicState(topic, area);
}

/**
 * Decides topic `topic` (`{ path, name, what }`), the team most of its threads are filed under
 * `prior`, among `teams` (`teamsToAsk`'s): Clef asked (`askTeams`), the team picked (`pickTeam`),
 * and the decision kept by path with the question it was asked on (`topic_teams`). A failure
 * keeps only when it was tried (`tried_at`, so that the runs take turns) and its error, and the
 * decision it had: `{ failed }`. Else `{ path, team, p, runner, runner_p, prior, by }`.
 */
export async function decideTeam(env, topic, { prior = null, teams, now = new Date() }) {
  const at = now.toISOString();
  const asked = await askTeams(env, await stateOfTopic(env, topic), teams);
  if (asked.failed) {
    await env.DB.prepare(`INSERT INTO topic_teams (path, what, prior, tried_at, error)
        VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT (path) DO UPDATE SET tried_at = excluded.tried_at, error = excluded.error`)
      .bind(topic.path, topic.what, prior, at, asked.failed).run();
    console.log(JSON.stringify({
      route: 'topics', action: 'team', path: topic.path, outcome: 'failed', error: asked.failed,
    }));
    return { failed: asked.failed };
  }
  const pick = pickTeam(asked.ps, prior);
  if (!pick.team) {
    return { failed: 'no team to put it in' };
  }
  const { team, p, runner } = pick;
  const row = [topic.path, topic.what, team, p, runner, pick.runner_p, prior, pick.by];
  await env.DB.prepare(`INSERT OR REPLACE INTO topic_teams (path, what, team, p, runner, runner_p,
      prior, by, decided_at, tried_at, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
    .bind(...row, at, at).run();
  console.log(JSON.stringify({
    route: 'topics', action: 'team', path: topic.path, outcome: pick.by, team: pick.team, p: pick.p, runner: pick.runner, prior,
  }));
  return {
    path: topic.path, ...pick, prior,
  };
}

/** The decision kept of `path` for question `what`, or null (none, or of another question). */
async function keptTeam(env, path, what) {
  return env.DB.prepare(`SELECT path, team, p, runner, runner_p, prior, by FROM topic_teams
    WHERE path = ? AND what = ? AND team IS NOT NULL`).bind(path, what).first();
}

/**
 * The team candidate `row` (src/topicdrafts.js, `{ path, name, what, team }`, `team` the one most
 * of its threads are filed under) is written to: the decision kept of its path and question (a
 * write a run left half way is finished in the same knowledge base), else one decided now. Null
 * when Clef or a knowledge base did not answer: the draft waits.
 */
export async function teamFor(env, row, { io = KB_IO, now = new Date() } = {}) {
  const kept = await keptTeam(env, row.path, row.what);
  if (kept) {
    return kept;
  }
  const asked = await teamsToAsk(env, io);
  if (asked.failed) {
    return null;
  }
  const d = await decideTeam(env, row, { prior: row.team, teams: asked.teams, now });
  return d.failed ? null : d;
}

/**
 * Cron: TEAMS_PER_RUN of the confirmed topics and drafts below the areas (their files as the
 * inbox reads them, `TOPIC_ROWS`) decided (`decideTeam`): those never decided, or decided on
 * another question, or TEAM_DAYS ago; never tried first, then the one tried longest ago, so that
 * one whose call keeps failing takes no other's turn. `{ decided, failed }`.
 */
export async function decideTeams(env, {
  io = KB_IO, now = new Date(), limit = TEAMS_PER_RUN,
} = {}) {
  if (!env.DB) {
    return { skipped: 'no database' };
  }
  const old = new Date(now.getTime() - TEAM_DAYS * DAY_MS).toISOString();
  const { results } = await env.DB.prepare(`SELECT r.id AS path, r.name, r.what FROM (${TOPIC_ROWS}) r
      LEFT JOIN topic_teams d ON d.path = r.id
    WHERE r.depth > 1 AND r.status IN ('draft', '${CONFIRMED}')
      AND (d.path IS NULL OR d.team IS NULL OR d.what != r.what OR d.decided_at < ?1)
    ORDER BY d.tried_at IS NOT NULL, d.tried_at, r.id LIMIT ?2`).bind(old, limit).all();
  if (!(results || []).length) {
    return { decided: 0 };
  }
  const asked = await teamsToAsk(env, io);
  if (asked.failed) {
    // Every one of them waits, its turn taken.
    await env.DB.batch(results.map((t) => env.DB.prepare(`INSERT INTO topic_teams (path, what,
        tried_at, error) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT (path) DO UPDATE SET tried_at = excluded.tried_at, error = excluded.error`)
      .bind(t.path, t.what, now.toISOString(), asked.failed)));
    return { decided: 0, failed: results.length, error: asked.failed };
  }
  const out = { decided: 0, failed: 0 };
  for (const t of results) {
    // eslint-disable-next-line no-await-in-loop
    const prior = await majorityOf(env, t.path);
    // eslint-disable-next-line no-await-in-loop
    const d = await decideTeam(env, t, { prior, teams: asked.teams, now });
    out[d.failed ? 'failed' : 'decided'] += 1;
  }
  return out;
}

/**
 * The decisions the Topics page shows, of the current question of each path (`TOPIC_ROWS`):
 * `{ path: { team, p, runner, runner_p, prior, by, at } }`.
 */
export async function topicTeams(env) {
  const { results } = await env.DB.prepare(`SELECT d.path, d.team, d.p, d.runner, d.runner_p,
      d.prior, d.by, d.decided_at FROM topic_teams d JOIN (${TOPIC_ROWS}) r ON r.id = d.path
    WHERE d.team IS NOT NULL AND d.what = r.what`).all().catch(() => ({ results: [] }));
  return Object.fromEntries((results || []).map((r) => [r.path, {
    team: r.team,
    p: r.p,
    runner: r.runner,
    runner_p: r.runner_p,
    prior: r.prior,
    by: r.by,
    at: r.decided_at,
  }]));
}
