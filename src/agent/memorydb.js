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
 * The agents' memory database, an experiment: everything the thread agents did, in ClickHouse,
 * which they query with SQL (`query_memory`, src/agent/memory.js). Not the klickhaus export
 * (src/clickhouse.js, `CLICKHOUSE_*`): another service, its own bindings (`MEMORY_CLICKHOUSE_*`).
 *
 * Two tables in the `opspile` database, both ReplacingMergeTree, so a row written twice (a
 * backfill, a commit published again) is one row:
 * - `entries`: every entry of every agent's transcript (src/agent/memorylog.js), as pi commits
 *   it: what the agent was told, thought, said and called, and what its tools answered.
 * - `spans`: the agents' traces (`piTracing` of agents/observability/pi): runs (`invoke_agent`),
 *   model requests (`chat`) and tool calls (`execute_tool`), with timings, tokens, cost, the tool
 *   calls' arguments and results, and errors; not the messages, which `entries` has once.
 *
 * Every row names the teams it belongs to (`teams`) and its customer (`org`). The Worker writes as
 * `opspile_writer`, which may only insert, and create team users; an agent reads as its scope's
 * user, which may only read those two tables, through a row policy that shows it its scope's rows:
 * in an internal channel its team's, `opspile_team_<team>`; in a customer's channel its team's of
 * that customer only, `opspile_team_<team>.<org>`, so that what one customer said never reaches
 * another's channel; in an individual channel none (`memoryScope`, src/agent/agenttools.js). A
 * team user's password is derived from MEMORY_CLICKHOUSE_TEAM_KEY (`teamPassword`), so the Worker
 * needs no secret per team. A team's user is made when the team is (src/admin.js), and any scope's
 * by its agent's first query when it is missing (`provisionTeam`), as the writer: ClickHouse lets
 * it create and change users named `opspile_team_*` only, and grant them only SELECT of the two
 * tables. `npm run memory:setup` (scripts/memory-clickhouse.mjs) creates the tables, the writer,
 * the profile and every team's user with the service's admin user, which the Worker never has.
 *
 * Off unless MEMORY_CLICKHOUSE_URL, MEMORY_CLICKHOUSE_PASSWORD and MEMORY_CLICKHOUSE_TEAM_KEY are
 * set. Nothing an agent does waits for it, and a failed write is dropped.
 */

export const DATABASE = 'opspile';
export const WRITER = 'opspile_writer';
export const READER_PROFILE = 'opspile_team_reader';

/** Rows per INSERT. */
const MAX_ROWS = 2000;
/** How long a query of an agent may run, and how much it may answer. */
export const QUERY_SECONDS = 20;
export const MAX_QUERY_ROWS = 500;
export const MAX_QUERY_BYTES = 64 * 1024;

export const memoryEnabled = (env) => Boolean(env && env.MEMORY_CLICKHOUSE_URL
  && env.MEMORY_CLICKHOUSE_PASSWORD && env.MEMORY_CLICKHOUSE_TEAM_KEY);

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Whose rows a query reads: a team's (`'edge'` or `{ team }`), the whole team's, from an internal
 * channel; or a team's of one customer (`{ team, org }`), from that customer's channel
 * (`memoryScope` in src/agent/agenttools.js).
 */
const scopeOf = (scope) => (typeof scope === 'string' ? { team: scope } : scope || {});

/**
 * A scope's ClickHouse user: `opspile_team_<team>`, the slug's `-` as `_`, for a team, and
 * `opspile_team_<team>.<org>` for its rows of one customer (no slug has a `.`).
 */
export function teamUser(scope) {
  const { team, org } = scopeOf(scope);
  if (!SLUG.test(String(team || ''))) {
    throw new Error(`not a team slug: ${String(team || '').slice(0, 40)}`);
  }
  if (org !== undefined && org !== null && !SLUG.test(String(org))) {
    throw new Error(`not a customer slug: ${String(org).slice(0, 40)}`);
  }
  return `opspile_team_${team.replace(/-/g, '_')}${org ? `.${org}` : ''}`;
}

/**
 * A scope user's password: HMAC-SHA256 of its user name with the team key, in hex, and `Aa!`,
 * which ClickHouse Cloud's password rules ask for (an upper case letter, a special character).
 */
export async function teamPassword(key, scope) {
  const k = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(teamUser(scope)));
  return `${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('')}Aa!`;
}

/** Why ClickHouse refused, without what it quotes of the data: its error code and name. */
export function refusal(status, text) {
  const code = /Code: (\d+)/.exec(text || '');
  const name = /\(([A-Z_]+)\)/.exec(text || '');
  return `ClickHouse ${status}${code ? ` code ${code[1]}` : ''}${name ? ` ${name[1]}` : ''}`;
}

/**
 * POSTs `rows` as JSONEachRow into `opspile.<table>`, as the writer: an async insert, which
 * ClickHouse batches with the others, answered once it is stored, so a refused row is known.
 */
export async function insertRows(env, table, rows, { fetch: fetchFn = fetch } = {}) {
  const url = new URL(env.MEMORY_CLICKHOUSE_URL);
  url.searchParams.set('query', `INSERT INTO ${DATABASE}.${table} FORMAT JSONEachRow`);
  url.searchParams.set('async_insert', '1');
  url.searchParams.set('wait_for_async_insert', '1');
  url.searchParams.set('date_time_input_format', 'best_effort');
  url.searchParams.set('input_format_skip_unknown_fields', '1');
  for (let i = 0; i < rows.length; i += MAX_ROWS) {
    // eslint-disable-next-line no-await-in-loop
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-ndjson',
        'x-clickhouse-user': WRITER,
        'x-clickhouse-key': env.MEMORY_CLICKHOUSE_PASSWORD,
      },
      body: `${rows.slice(i, i + MAX_ROWS).map((r) => JSON.stringify(r)).join('\n')}\n`,
    });
    if (!res.ok) {
      // eslint-disable-next-line no-await-in-loop
      throw new Error(refusal(res.status, await res.text().catch(() => '')));
    }
  }
}

/**
 * Runs one SELECT of an agent as its scope's user (`teamUser`): `{ ok, text, truncated }`
 * (tab-separated, with the column names), or `{ ok: false, text }` with ClickHouse's error, which
 * quotes only the query the agent wrote. The user may only read, and only its scope's rows; the
 * limits are the profile's too, and these settings cannot widen them.
 */
export async function queryAs(env, scope, sql, { fetch: fetchFn = fetch, signal } = {}) {
  const url = new URL(env.MEMORY_CLICKHOUSE_URL);
  url.searchParams.set('default_format', 'TabSeparatedWithNames');
  url.searchParams.set('database', DATABASE);
  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-clickhouse-user': teamUser(scope),
      'x-clickhouse-key': await teamPassword(env.MEMORY_CLICKHOUSE_TEAM_KEY, scope),
    },
    body: sql,
    signal,
  });
  const text = await res.text();
  if (!res.ok) {
    return { ok: false, text: text.slice(0, 2000).trim() || refusal(res.status, '') };
  }
  const truncated = text.length > MAX_QUERY_BYTES;
  return { ok: true, text: truncated ? text.slice(0, MAX_QUERY_BYTES) : text, truncated };
}

/**
 * What makes a scope's user, with `password`: the user under the reader profile, SELECT of the
 * two tables, and the row policy that shows it its scope's rows (its team's; of one customer, its
 * team's thread agents' of that customer). Each changes nothing that is there already but the
 * password and the policy, which it puts as they should be.
 */
export function teamStatements(scope, password) {
  const { team, org } = scopeOf(scope);
  const user = `\`${teamUser(scope)}\``;
  // Of one customer, never a knowledge-base agent's rows: those agents read every thread, every
  // customer's, and what they found would reach that customer's channel. Nor an individual
  // channel's, whose end user's threads nobody else in the customer's channels sees.
  const customer = org ? ` AND org = '${org}' AND NOT startsWith(agent, 'kb:') AND NOT individual` : '';
  const rows = `has(teams, '${team}')${customer}`;
  const pw = `'${password.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  return [
    `CREATE USER IF NOT EXISTS ${user} IDENTIFIED WITH sha256_password BY ${pw} SETTINGS PROFILE ${READER_PROFILE}`,
    `ALTER USER ${user} IDENTIFIED WITH sha256_password BY ${pw} SETTINGS PROFILE ${READER_PROFILE}`,
    `GRANT SELECT ON ${DATABASE}.entries TO ${user}`,
    `GRANT SELECT ON ${DATABASE}.spans TO ${user}`,
    `CREATE ROW POLICY OR REPLACE ${user} ON ${DATABASE}.entries, ${DATABASE}.spans FOR SELECT USING ${rows} TO ${user}`,
  ];
}

/**
 * Makes a scope's ClickHouse user, as the writer (`teamStatements`). Throws with ClickHouse's
 * error code, never the statement, which has the password.
 */
export async function provisionTeam(env, scope, { fetch: fetchFn = fetch } = {}) {
  const password = await teamPassword(env.MEMORY_CLICKHOUSE_TEAM_KEY, scope);
  for (const sql of teamStatements(scope, password)) {
    // eslint-disable-next-line no-await-in-loop
    const res = await fetchFn(new URL(env.MEMORY_CLICKHOUSE_URL), {
      method: 'POST',
      headers: {
        'x-clickhouse-user': WRITER,
        'x-clickhouse-key': env.MEMORY_CLICKHOUSE_PASSWORD,
      },
      body: sql,
    });
    if (!res.ok) {
      // eslint-disable-next-line no-await-in-loop
      throw new Error(refusal(res.status, await res.text().catch(() => '')));
    }
  }
}

/** Whether ClickHouse's answer says the user is not there, or its password is not this one. */
export const noSuchUser = (text) => /Code: (516|192)\b/.test(String(text || ''));

/** Columns added since the tables were first made, for `memory:setup` to add where missing. */
export const ADDED = [
  `ALTER TABLE ${DATABASE}.entries ADD COLUMN IF NOT EXISTS individual Bool AFTER team`,
  `ALTER TABLE ${DATABASE}.spans ADD COLUMN IF NOT EXISTS individual Bool AFTER team`,
];

/**
 * The tables, as the agents are told them (src/agent/memory.js) and `memory:setup` creates them.
 * Change both together: a column the agents are told of must exist.
 */
export const TABLES = {
  entries: `CREATE TABLE IF NOT EXISTS ${DATABASE}.entries (
  agent String COMMENT 'The agent: its thread (an inbox entry key), or kb:<team>:<org> for a knowledge base''s agent',
  conversation_id UInt64 COMMENT 'pi''s conversation in the agent: the thread, a sidebar chat, a dream',
  entry_id UInt64 COMMENT 'The entry, in commit order within the agent',
  at DateTime64(3, 'UTC') COMMENT 'When the message was made (its timestamp), else when the entry was written down',
  kind LowCardinality(String) COMMENT 'pi.user (what the agent was told), pi.assistant (a model answer: text, thinking, tool calls), pi.tool-result, pi.system (the system prompt, when it changed), pi.reset, pi.compaction, or another',
  role LowCardinality(String) COMMENT 'user, assistant, toolResult, system, or empty',
  text String COMMENT 'The message''s text: the input, the answer, the tool''s result',
  thinking String COMMENT 'The model''s reasoning, where it shows it',
  tool_calls Array(Tuple(id String, name String, arguments String)) COMMENT 'An answer''s tool calls, the arguments as JSON',
  tool_call_id String COMMENT 'A tool result''s call',
  tool_name LowCardinality(String) COMMENT 'A tool result''s tool',
  is_error Bool COMMENT 'A tool result that is an error, or an answer that failed',
  nested_calls String COMMENT 'The calls a tool made to other tools (a codemode script''s), as JSON',
  model LowCardinality(String),
  stop_reason LowCardinality(String),
  input_tokens UInt32,
  output_tokens UInt32,
  cache_read_tokens UInt32,
  cache_write_tokens UInt32,
  cost Float64 COMMENT 'USD, of a model answer',
  duration_ms UInt32 COMMENT 'A tool result''s execution time',
  raw String COMMENT 'The whole entry as JSON (its messages and data), images left out',
  team LowCardinality(String) COMMENT 'The agent''s team',
  individual Bool COMMENT 'An individual channel''s (a portal end user''s own threads)',
  teams Array(LowCardinality(String)) COMMENT 'The teams whose row it is',
  org LowCardinality(String) COMMENT 'The thread''s customer (org slug)',
  thread String COMMENT 'The thread''s key',
  channel String COMMENT 'The thread''s channel id',
  source LowCardinality(String) COMMENT 'slack, teams, discord, portal',
  inserted_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(inserted_at)
ORDER BY (team, agent, conversation_id, entry_id)`,
  spans: `CREATE TABLE IF NOT EXISTS ${DATABASE}.spans (
  trace_id String,
  span_id String,
  parent_span_id String,
  name LowCardinality(String) COMMENT 'invoke_agent <agent> (a run), chat <model> (a model request), execute_tool <tool> (a tool call)',
  operation LowCardinality(String) COMMENT 'gen_ai.operation.name: invoke_agent, chat, execute_tool',
  start DateTime64(6, 'UTC'),
  end DateTime64(6, 'UTC'),
  duration_ms Float64,
  status LowCardinality(String) COMMENT 'ok, error, or unset',
  status_message String,
  attributes Map(LowCardinality(String), String) COMMENT 'OpenTelemetry GenAI attributes: gen_ai.request.model, gen_ai.usage.input_tokens, gen_ai.tool.name, gen_ai.tool.call.arguments, gen_ai.tool.call.result, error.type, pi.*',
  agent String COMMENT 'The agent (as entries.agent)',
  conversation String COMMENT 'gen_ai.conversation.id',
  team LowCardinality(String),
  individual Bool,
  teams Array(LowCardinality(String)),
  org LowCardinality(String),
  thread String,
  inserted_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(inserted_at)
PARTITION BY toYYYYMM(start)
ORDER BY (team, agent, trace_id, span_id)`,
};
