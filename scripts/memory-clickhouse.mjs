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
 * The memory experiment's ClickHouse service (src/agent/memorydb.js), from a person's machine,
 * with the service's admin user, which the Worker never has:
 *
 *   npm run memory:setup -- [--teams a,b] [--env .env.clickhouse]
 *     Creates the database and its tables, the writer (which makes the users of new teams), a
 *     settings profile, and for each team a user that reads only its team's rows. Teams: --teams,
 *     else every team of the inbox (`cf d1 query`, production's database). Running it again
 *     changes nothing that is there.
 *   npm run memory:setup -- --check <team>[/<org>]
 *     What the team's user (or its user of one customer) sees: its rows, and nothing else
 *     (another team's, system tables).
 *   npm run memory:backfill -- [--agent <name>] [--parallel 6] [--skip 0 | --only 12,40]
 *     [--cf-profile <profile>]
 *     Writes every agent's transcript so far (the agents with a finished turn, agent_turns, from
 *     `cf d1 query`), a page at a time: the inbox answers each page's rows
 *     (GET /api/admin/agent-memory, for the admin team, through the Cloudflare Access session
 *     `npm run ui:session -- <inbox origin>` copied), and this inserts them as the writer.
 *
 * The env file (git ignores it) has CLICKHOUSE_URL, CLICKHOUSE_USER and CLICKHOUSE_PASSWORD, the
 * admin's. The writer's password (MEMORY_CLICKHOUSE_PASSWORD) and the team key
 * (MEMORY_CLICKHOUSE_TEAM_KEY) are made and added to it the first time, and never printed; set
 * them as the Worker's secrets from it (README, "Memory experiment").
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import {
  ADDED, DATABASE, MAX_QUERY_BYTES, MAX_QUERY_ROWS, QUERY_SECONDS, READER_PROFILE, TABLES, WRITER,
  insertRows, queryAs, teamPassword, teamStatements,
} from '../src/agent/memorydb.js';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const envFile = flag('--env') || '.env.clickhouse';

function readEnv() {
  const out = {};
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) {
      out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  return out;
}

/** The env file, with the writer's password and the team key made if they are not in it. */
function env() {
  let e = readEnv();
  for (const name of ['MEMORY_CLICKHOUSE_PASSWORD', 'MEMORY_CLICKHOUSE_TEAM_KEY']) {
    if (!e[name]) {
      appendFileSync(envFile, `${name}=${randomBytes(32).toString('base64url')}\n`);
    }
  }
  e = readEnv();
  return { ...e, MEMORY_CLICKHOUSE_URL: e.MEMORY_CLICKHOUSE_URL || e.CLICKHOUSE_URL };
}

/** One statement as the admin. */
async function admin(e, sql) {
  const res = await fetch(e.CLICKHOUSE_URL, {
    method: 'POST',
    headers: { 'x-clickhouse-user': e.CLICKHOUSE_USER, 'x-clickhouse-key': e.CLICKHOUSE_PASSWORD },
    body: sql,
  });
  const text = await res.text();
  if (!res.ok) {
    // Never the statement: it can carry a password.
    throw new Error(`${sql.split(/\s+/).slice(0, 3).join(' ')} …: ${text.slice(0, 500)}`);
  }
  return text;
}

const quote = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** Rows of production's D1 (`cf d1 query`, with --cf-profile if given). */
function d1Rows(sql) {
  const profile = flag('--cf-profile') ? ['--profile', flag('--cf-profile')] : [];
  const cf = (...a) => JSON.parse(execFileSync('npx', ['cf', ...profile, ...a], { encoding: 'utf8' }));
  const db = cf('d1', 'list', '--name', 'helix-opspile').find((d) => d.name === 'helix-opspile');
  const out = cf('d1', 'query', db.uuid, '--sql', sql);
  return (out[0] || out.result?.[0] || {}).results || [];
}

const inboxTeams = () => d1Rows('SELECT slug FROM teams ORDER BY slug').map((r) => r.slug);

async function setup() {
  const e = env();
  const teams = flag('--teams') ? flag('--teams').split(',').map((t) => t.trim()).filter(Boolean)
    : inboxTeams();
  await admin(e, `CREATE DATABASE IF NOT EXISTS ${DATABASE}`);
  for (const ddl of [...Object.values(TABLES), ...ADDED]) {
    // eslint-disable-next-line no-await-in-loop
    await admin(e, ddl);
  }
  await admin(e, `CREATE USER IF NOT EXISTS ${WRITER} IDENTIFIED WITH sha256_password BY ${quote(e.MEMORY_CLICKHOUSE_PASSWORD)}`);
  await admin(e, `ALTER USER ${WRITER} IDENTIFIED WITH sha256_password BY ${quote(e.MEMORY_CLICKHOUSE_PASSWORD)}`);
  await admin(e, `GRANT INSERT ON ${DATABASE}.entries TO ${WRITER}`);
  await admin(e, `GRANT INSERT ON ${DATABASE}.spans TO ${WRITER}`);
  // What a team's query may cost, and that it may change none of it.
  await admin(e, `CREATE SETTINGS PROFILE OR REPLACE ${READER_PROFILE} SETTINGS
    max_execution_time = ${QUERY_SECONDS} CONST,
    max_result_rows = ${MAX_QUERY_ROWS} CONST,
    max_result_bytes = ${MAX_QUERY_BYTES * 4} CONST,
    result_overflow_mode = 'break' CONST,
    max_memory_usage = 4000000000 CONST,
    max_rows_to_read = 200000000 CONST,
    readonly = 2 CONST`);
  // The writer makes the users of teams made later (src/admin.js), or missing when their agent
  // first queries: users named opspile_team_* only, with SELECT of the two tables only.
  await admin(e, `GRANT CREATE USER, ALTER USER ON opspile_team_* TO ${WRITER}`);
  await admin(e, `GRANT CREATE ROW POLICY, ALTER ROW POLICY, DROP ROW POLICY ON ${DATABASE}.* TO ${WRITER}`);
  await admin(e, `GRANT SELECT ON ${DATABASE}.entries TO ${WRITER} WITH GRANT OPTION`);
  await admin(e, `GRANT SELECT ON ${DATABASE}.spans TO ${WRITER} WITH GRANT OPTION`);
  for (const team of teams) {
    // eslint-disable-next-line no-await-in-loop
    const password = await teamPassword(e.MEMORY_CLICKHOUSE_TEAM_KEY, team);
    for (const sql of teamStatements(team, password)) {
      // eslint-disable-next-line no-await-in-loop
      await admin(e, sql);
    }
  }
  console.log(`memory: ${DATABASE} with entries and spans, ${WRITER}, and ${teams.length} team users`);
}

/** What a team's user sees: its counts, and that it reads nothing else. */
async function check(arg) {
  const e = env();
  // `<team>`, or `<team>/<org>` for its rows of one customer.
  const [team, org] = arg.split('/');
  const scope = org ? { team, org } : team;
  const ask = async (sql) => {
    const r = await queryAs(e, scope, sql);
    return `${r.ok ? 'ok    ' : 'denied'} ${sql}\n${r.ok ? r.text.trim().split('\n').slice(0, 5).map((l) => `       ${l}`)
      .join('\n') : `       ${r.text.split('\n')[0].slice(0, 160)}`}`;
  };
  for (const sql of [
    'SELECT count() FROM entries',
    'SELECT count() FROM spans',
    'SELECT groupUniqArrayArray(teams) FROM entries',
    `SELECT count() FROM entries WHERE NOT has(teams, ${quote(team)})`,
    'SELECT count() FROM system.query_log',
    'SELECT name FROM system.users',
    'SELECT count() FROM system.processes',
    'INSERT INTO entries (agent) VALUES (\'x\')',
    'SELECT 1 SETTINGS max_result_rows = 100000',
  ]) {
    // eslint-disable-next-line no-await-in-loop
    console.log(await ask(sql));
  }
}

/** The inbox's Access session, as `npm run ui:session` copied it. */
function session() {
  try {
    return JSON.parse(readFileSync('.dev-ui-session.json', 'utf8'));
  } catch {
    throw new Error('no .dev-ui-session.json: npm run ui:session -- <inbox origin> first');
  }
}

async function backfill() {
  const e = env();
  const { origin, cookie } = session();
  const names = flag('--agent') ? [flag('--agent')]
    : d1Rows('SELECT thread FROM agent_turns ORDER BY ended_at DESC').map((r) => r.thread);
  // A few agents at a time (--parallel, default 6), from --skip on: each page wakes its agent.
  const parallel = Math.max(1, Number(flag('--parallel')) || 6);
  // --only 12,40: those agents only (as a run numbered them), such as the ones that failed.
  const only = flag('--only') ? flag('--only').split(',').map((n) => Number(n) - 1) : null;
  let next = Math.max(0, Number(flag('--skip')) || 0);
  let total = 0;
  let failed = 0;
  const page = async (url) => {
    const res = await fetch(url, { headers: { cookie }, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      throw new Error('the Access session ended: npm run ui:session -- <inbox origin> again');
    }
    return res.json().catch(() => ({ error: `HTTP ${res.status}`, again: res.status >= 500 }));
  };
  // A page that fails (the network, a 5xx, a busy D1) is asked again, three times, a while apart.
  const patient = async (url) => {
    let body;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
          setTimeout(resolve, 2000 * 2 ** attempt);
        });
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        body = await page(url);
      } catch (err) {
        if (/Access session/.test(err.message)) {
          throw err;
        }
        body = { error: err.message, again: true };
      }
      if (!body.error || !(body.again || /busy/.test(body.error))) {
        return body;
      }
    }
    return body;
  };
  const one = async (i) => {
    const name = names[i];
    let cursor = null;
    let written = 0;
    do {
      const url = new URL('/api/admin/agent-memory', origin);
      url.searchParams.set('name', name);
      if (cursor) {
        url.searchParams.set('cursor', JSON.stringify(cursor));
      }
      // eslint-disable-next-line no-await-in-loop
      const body = await patient(url);
      if (body.error) {
        failed += 1;
        console.log(`${i + 1}/${names.length} failed: ${String(body.error).slice(0, 200)}`);
        return;
      }
      if (body.rows.length) {
        // eslint-disable-next-line no-await-in-loop
        await insertRows(e, 'entries', body.rows);
      }
      written += body.rows.length;
      ({ cursor } = body);
    } while (cursor);
    total += written;
    console.log(`${i + 1}/${names.length} ${written} entries`);
  };
  const order = only || names.map((_, i) => i);
  next = only ? 0 : next;
  const worker = async () => {
    while (next < order.length) {
      const i = order[next];
      next += 1;
      // eslint-disable-next-line no-await-in-loop
      await one(i);
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  console.log(`memory: ${total} entries of ${names.length} agents, ${failed} failed`);
}

const [command] = args;
if (command === 'backfill') {
  await backfill();
} else if (flag('--check')) {
  await check(flag('--check'));
} else {
  await setup();
}
