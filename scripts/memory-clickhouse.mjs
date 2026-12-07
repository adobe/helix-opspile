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
 *     Creates the database and its tables, the writer, a settings profile, and for each team a
 *     user that reads only its team's rows. Teams: --teams, else every team of the inbox
 *     (`cf d1 query`, production's database). Run it again for a new team: it changes nothing
 *     that is there.
 *   npm run memory:setup -- --check <team>
 *     What the team's user sees: its rows, and nothing else (another team's, system tables).
 *   npm run memory:backfill -- <inbox origin> [--agent <name>]
 *     Writes every agent's transcript so far (the agents with a finished turn, agent_turns),
 *     a page at a time, through POST /diag/agent/memory (DIAG_TOKEN from the env file).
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
  DATABASE, MAX_QUERY_BYTES, MAX_QUERY_ROWS, QUERY_SECONDS, READER_PROFILE, TABLES, WRITER,
  queryAs, teamPassword, teamUser,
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

function inboxTeams() {
  const db = JSON.parse(execFileSync('npx', ['cf', 'd1', 'list', '--name', 'helix-opspile'], { encoding: 'utf8' }))
    .find((d) => d.name === 'helix-opspile');
  const out = JSON.parse(execFileSync('npx', ['cf', 'd1', 'query', db.uuid, '--sql',
    'SELECT slug FROM teams ORDER BY slug'], { encoding: 'utf8' }));
  const rows = (out[0] || out.result?.[0] || {}).results || [];
  return rows.map((r) => r.slug);
}

async function setup() {
  const e = env();
  const teams = flag('--teams') ? flag('--teams').split(',').map((t) => t.trim()).filter(Boolean)
    : inboxTeams();
  await admin(e, `CREATE DATABASE IF NOT EXISTS ${DATABASE}`);
  for (const ddl of Object.values(TABLES)) {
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
  for (const team of teams) {
    const user = teamUser(team);
    // eslint-disable-next-line no-await-in-loop
    const password = await teamPassword(e.MEMORY_CLICKHOUSE_TEAM_KEY, team);
    // eslint-disable-next-line no-await-in-loop
    await admin(e, `CREATE USER IF NOT EXISTS ${user} IDENTIFIED WITH sha256_password BY ${quote(password)} SETTINGS PROFILE ${READER_PROFILE}`);
    // eslint-disable-next-line no-await-in-loop
    await admin(e, `ALTER USER ${user} IDENTIFIED WITH sha256_password BY ${quote(password)} SETTINGS PROFILE ${READER_PROFILE}`);
    // eslint-disable-next-line no-await-in-loop
    await admin(e, `GRANT SELECT ON ${DATABASE}.entries TO ${user}`);
    // eslint-disable-next-line no-await-in-loop
    await admin(e, `GRANT SELECT ON ${DATABASE}.spans TO ${user}`);
    // eslint-disable-next-line no-await-in-loop
    await admin(e, `CREATE ROW POLICY OR REPLACE ${user} ON ${DATABASE}.entries, ${DATABASE}.spans
      FOR SELECT USING has(teams, ${quote(team)}) TO ${user}`);
  }
  console.log(`memory: ${DATABASE} with entries and spans, ${WRITER}, and ${teams.length} team users`);
}

/** What a team's user sees: its counts, and that it reads nothing else. */
async function check(team) {
  const e = env();
  const ask = async (sql) => {
    const r = await queryAs(e, team, sql);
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

async function backfill(origin) {
  const e = env();
  if (!e.DIAG_TOKEN) {
    throw new Error(`DIAG_TOKEN is not in ${envFile}`);
  }
  let names = flag('--agent') ? [flag('--agent')] : null;
  if (!names) {
    const db = JSON.parse(execFileSync('npx', ['cf', 'd1', 'list', '--name', 'helix-opspile'], { encoding: 'utf8' }))
      .find((d) => d.name === 'helix-opspile');
    const out = JSON.parse(execFileSync('npx', ['cf', 'd1', 'query', db.uuid, '--sql',
      'SELECT thread FROM agent_turns ORDER BY ended_at DESC'], { encoding: 'utf8' }));
    names = ((out[0] || out.result?.[0] || {}).results || []).map((r) => r.thread);
  }
  let total = 0;
  for (const [i, name] of names.entries()) {
    let cursor = null;
    let written = 0;
    do {
      // eslint-disable-next-line no-await-in-loop
      const res = await fetch(`${origin}/diag/agent/memory?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { 'x-opspile-diag': e.DIAG_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ cursor, limit: 1000 }),
      });
      // eslint-disable-next-line no-await-in-loop
      const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (body.error) {
        console.log(`${i + 1}/${names.length} failed: ${body.error.slice(0, 200)}`);
        break;
      }
      written += body.entries;
      ({ cursor } = body);
    } while (cursor);
    total += written;
    console.log(`${i + 1}/${names.length} ${written} entries`);
  }
  console.log(`memory: ${total} entries of ${names.length} agents`);
}

const [command] = args;
if (command === 'backfill') {
  await backfill(args[1]);
} else if (flag('--check')) {
  await check(flag('--check'));
} else {
  await setup();
}
