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
 * Which team Clef puts each topic in (src/topicteams.js), against the knowledge base that holds
 * it, measured on a D1 database and its knowledge bases through the `cf` CLI, reading only: the
 * topics below the areas, the teams, what they follow and their catalogs (`cf d1 query`, SELECT
 * only: the database wrapper refuses anything else), their `systemprompt.md` (`cf artifacts …
 * files get`) and Clef (`cf ai run`), with the code's own functions. It prints paths, team slugs
 * and Clef's answers, never a thread, a title of one, a customer or a message.
 *
 *   node scripts/topic-team-measure.mjs <database id> --namespace <Artifacts namespace>
 *     [--profile <cf profile>] [--status confirmed] [--teams] [--markdown]
 *
 * `--teams` prints what each team is asked as ("Is this topic the work of …"), `--markdown` the
 * table as markdown.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CLEF } from '../src/label.js';
import {
  askTeams, majorityOf, pickTeam, stateOfTopic, teamQuestions, teamsToAsk,
} from '../src/topicteams.js';

const [db, ...rest] = process.argv.slice(2);
const opt = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : null);
if (!db || !opt('--namespace')) {
  console.error('usage: node scripts/topic-team-measure.mjs <database id> --namespace <namespace> [--profile <profile>] [--status confirmed] [--teams] [--markdown]');
  process.exit(2);
}
const profile = opt('--profile') ? ['--profile', opt('--profile')] : [];
const status = opt('--status') || 'confirmed';
const run = promisify(execFile);
const cf = async (args) => (await run('cf', [...profile, ...args], {
  encoding: 'utf8', maxBuffer: 1024 * 1024 * 64,
})).stdout;

/** D1 through `cf d1 query`, reading only. */
const DB = {
  prepare(sql) {
    if (!/^\s*(SELECT|WITH)\b/i.test(sql)) {
      throw new Error('read only');
    }
    let params = [];
    const all = async () => ({
      results: JSON.parse(await cf(['d1', 'query', db, '--body', JSON.stringify({ sql, params })]))[0].results || [],
    });
    const stmt = {
      bind(...p) {
        params = p;
        return stmt;
      },
      all,
      first: async () => (await all()).results[0] || null,
      run() {
        throw new Error('read only');
      },
    };
    return stmt;
  },
};

const io = {
  async read(env, repo, path) {
    try {
      const text = await cf(['artifacts', 'namespaces', 'repos', 'files', 'get', repo, '--namespace',
        opt('--namespace'), '--ref', 'main', '--path', path, '--text']);
      return { text };
    } catch (e) {
      return { error: /not found|404/i.test(e.message) ? `no such file: ${path}` : e.message };
    }
  },
};

const AI = {
  async run(model, input) {
    return JSON.parse(await cf(['ai', 'run', model === CLEF ? CLEF : model, '--body', JSON.stringify(input)]));
  },
};

const env = { DB, AI };
const asked = await teamsToAsk(env, io);
if (asked.failed) {
  console.error(asked.failed);
  process.exit(1);
}
const { teams } = asked;
if (rest.includes('--teams')) {
  const qs = teamQuestions(teams);
  for (const [k, q] of Object.entries(qs)) {
    console.log(`${k}\t${q.instructions}`);
  }
}
const { results: topics } = await DB.prepare(`SELECT team, id, name, what FROM areas
  WHERE depth > 1 AND status = ? ORDER BY id`).bind(status).all();
const rows = [];
for (const t of topics) {
  // eslint-disable-next-line no-await-in-loop
  const [prior, res] = await Promise.all([
    majorityOf(env, t.id),
    stateOfTopic(env, { path: t.id, name: t.name, what: t.what })
      .then((s) => askTeams(env, s, teams)),
  ]);
  const pick = res.failed ? null : pickTeam(res.ps, prior);
  rows.push({
    path: t.id,
    now: t.team,
    prior,
    prior_p: res.ps?.[prior],
    ...(pick || { failed: res.failed }),
  });
}
if (opt('--json')) {
  (await import('node:fs')).writeFileSync(opt('--json'), JSON.stringify(rows));
}
const fmt = (p) => (typeof p === 'number' ? p.toFixed(2) : '–');
if (rest.includes('--markdown')) {
  console.log('| Topic | Its knowledge base | Majority | Clef picks | p | Runner-up | p | Decided by |');
  console.log('|---|---|---|---|---|---|---|---|');
  for (const r of rows) {
    console.log(`| \`${r.path}\` | ${r.now} | ${r.prior || '–'} | ${r.failed ? `failed: ${r.failed}` : `${r.team === r.now ? '' : '**'}${r.team}${r.team === r.now ? '' : '**'}`} | ${fmt(r.p)} | ${r.runner || '–'} | ${fmt(r.runner_p)} | ${r.by || '–'} |`);
  }
} else {
  for (const r of rows) {
    console.log([r.path, r.now, r.prior, fmt(r.prior_p), r.team, fmt(r.p), r.runner, fmt(r.runner_p), r.by, r.failed || ''].join('\t'));
  }
}
const moved = rows.filter((r) => r.team && r.team !== r.now).length;
console.log(`\n${rows.length} topics, ${moved} that Clef puts in another team's knowledge base, ${rows.filter((r) => r.failed).length} failed`);
