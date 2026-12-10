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
 * The change feed: what changed, and what broke, around a time, read from where it is kept and
 * never copied into opspile (Hunch Engineering, docs/ARCHITECTURE.md). Each backend answers for
 * a window of time with rows of one shape, a **change**:
 *
 *   `{ at, source, kind, service, title, body, url, ref }`
 *
 * `at` an ISO time, `source` the backend, `kind` what sort of change (a release, a CDN change,
 * an alert, an incident, a Fastly event's type), `service` what it is of (a repository, an
 * alert, a Fastly service, the status page's service), `ref` its id there.
 *
 * - **clickhouse** (CHANGES_CLICKHOUSE_*): klickhaus' `releases` (GitHub releases of the Edge
 *   Delivery services, and the certificate rotation's DNS, TLS and CDN runs; two weeks of them)
 *   and its `incidents` (the alerts that fired, with their alert's description), as a read-only
 *   user.
 * - **aemstatus**: the status page's incidents (`/incidents/index.json` of AEMSTATUS_ORIGIN,
 *   www.aemstatus.net by default), each with its start, end and postmortem. Public.
 * - **fastly** (FASTLY_EVENTS_TOKEN, FASTLY_CUSTOMER_ID): the Fastly account's event log, the
 *   TLS, version, purge and backend events, read-only.
 *
 * `recentChanges` merges what the backends say for a window; a backend that fails is named in
 * `errors` and leaves the others' rows (a failure is no "nothing changed"). `queryChanges` runs
 * an agent's SQL over all of them as one table, `changes`: in ClickHouse, the HTTP backends'
 * rows inlined (`format(JSONEachRow, …)`), as the read-only user, with limits.
 */

export const SOURCES = ['clickhouse', 'aemstatus', 'fastly'];
export const AEMSTATUS = 'https://www.aemstatus.net';
/** The window a query reads when it names none, and the longest it may. */
export const DEFAULT_DAYS = 7;
export const MAX_DAYS = 60;
/** Rows a backend gives for a window, a listing shows, an agent's query returns. */
const MAX_BACKEND = 2000;
export const MAX_LIST = 100;
export const MAX_ROWS = 200;
const BODY = 2000;
/** The most of a ClickHouse answer the Worker reads. */
const MAX_BODY = 4 * 1024 * 1024;
const TIMEOUT_MS = 10000;
const FASTLY_PAGES = 5;
/** The Fastly events worth a change: the account's TLS, its versions, purges and backends. */
const FASTLY_KINDS = /^(?:tls\.|version\.activate|version\.deactivate|service\.purge_all|backend\.|domain\.|service\.(?:create|delete))/;
const COLUMNS = 'at DateTime64(3, \\\'UTC\\\'), source String, kind String, service String, title String, body String, url String, ref String';

const DAY = 86400 * 1000;
/** ClickHouse's times have no zone, and are UTC: `2026-12-08 09:00:00.000`. */
const ZONELESS = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/;
const iso = (at) => {
  const s = String(at ?? '').trim();
  const ms = Date.parse(ZONELESS.test(s) ? `${s.replace(' ', 'T')}Z` : s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const clip = (s, n = BODY) => String(s ?? '').slice(0, n);

/** A row of the shape every backend gives, or null where it has no time. */
export function change(row) {
  const at = iso(row && row.at);
  if (!at) {
    return null;
  }
  return {
    at,
    source: clip(row.source, 40),
    kind: clip(row.kind, 80),
    service: clip(row.service, 200),
    title: clip(row.title, 300),
    body: clip(row.body),
    url: clip(row.url, 500),
    ref: clip(row.ref, 200),
  };
}

const clickhouseOn = (env) => Boolean(env.CHANGES_CLICKHOUSE_URL && env.CHANGES_CLICKHOUSE_USER
  && env.CHANGES_CLICKHOUSE_PASSWORD && env.CHANGES_CLICKHOUSE_DATABASE);
const fastlyOn = (env) => Boolean(env.FASTLY_EVENTS_TOKEN && env.FASTLY_CUSTOMER_ID);
const aemstatusOn = (env) => String(env.AEMSTATUS_ORIGIN ?? AEMSTATUS).trim() !== ''
  && String(env.AEMSTATUS_ORIGIN || '').trim().toLowerCase() !== 'off';

/** The backends set up in this deployment. */
export function feedSources(env) {
  const on = { clickhouse: clickhouseOn, aemstatus: aemstatusOn, fastly: fastlyOn };
  return SOURCES.filter((s) => on[s](env));
}

/** Whether agents may run SQL over the feed: only with ClickHouse, which runs it. */
export const sqlOn = (env) => clickhouseOn(env);

/** The window asked for, `{ since, until }` as ISO times, at most MAX_DAYS long. */
export function windowOf({ since = null, until = null, days = null } = {}, now = new Date()) {
  const end = iso(until) ? new Date(iso(until)) : now;
  const span = Math.max(1, Math.min(MAX_DAYS, Number(days) || DEFAULT_DAYS)) * DAY;
  let start = iso(since) ? new Date(iso(since)) : new Date(end.getTime() - span);
  if (end.getTime() - start.getTime() > MAX_DAYS * DAY) {
    start = new Date(end.getTime() - MAX_DAYS * DAY);
  }
  if (start > end) {
    start = new Date(end.getTime() - span);
  }
  return { since: start.toISOString(), until: end.toISOString() };
}

async function timed(url, init = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ---- clickhouse ------------------------------------------------------------------------------

const chTime = (at) => `parseDateTime64BestEffort('${iso(at)}', 3, 'UTC')`;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The SELECT of klickhaus' changes for a window, in the shape of a change: its releases and the
 * certificate rotation's runs, and the alerts that fired.
 */
export function clickhouseSelect(env, { since, until }) {
  const db = String(env.CHANGES_CLICKHOUSE_DATABASE || '');
  if (!IDENT.test(db)) {
    throw new Error('CHANGES_CLICKHOUSE_DATABASE is no database name');
  }
  const between = (col) => `${col} >= ${chTime(since)} AND ${col} < ${chTime(until)}`;
  return `SELECT toDateTime64(published, 3, 'UTC') AS at, 'clickhouse' AS source,
      if(repo = 'aem-certificate-rotation', 'cdn-change', if(repo = 'fastly-api', 'fastly-version', 'release')) AS kind,
      toString(repo) AS service, tag AS title, substring(body, 1, ${BODY}) AS body, url,
      concat(toString(repo), '@', tag) AS ref
    FROM ${db}.releases FINAL WHERE ${between('published')}
    UNION ALL
    SELECT toDateTime64(i.triggered_at, 3, 'UTC') AS at, 'clickhouse' AS source, 'alert' AS kind,
      i.alert_id AS service, coalesce(a.description, i.alert_id) AS title,
      substring(concat('status ', i.status, ', value ', toString(i.value), ', until ',
        toString(i.updated_at), '\n', coalesce(i.sample_log, '')), 1, ${BODY}) AS body,
      '' AS url, i.id AS ref
    FROM ${db}.incidents AS i LEFT JOIN ${db}.alerts AS a ON a.id = i.alert_id
    WHERE ${between('i.triggered_at')}`;
}

/** Runs `sql` as the feed's read-only ClickHouse user: `{ rows, meta }` (JSON), limited. */
async function clickhouse(env, sql, { rows = MAX_BACKEND } = {}) {
  const url = new URL(env.CHANGES_CLICKHOUSE_URL);
  url.searchParams.set('default_format', 'JSON');
  url.searchParams.set('readonly', '2');
  url.searchParams.set('max_execution_time', '10');
  url.searchParams.set('max_result_rows', String(rows));
  url.searchParams.set('result_overflow_mode', 'break');
  url.searchParams.set('max_query_size', '1048576');
  const res = await timed(url, {
    method: 'POST',
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-clickhouse-user': env.CHANGES_CLICKHOUSE_USER,
      'x-clickhouse-key': env.CHANGES_CLICKHOUSE_PASSWORD,
    },
    body: sql,
  });
  const body = await res.text();
  // However it got so big, an answer the Worker should not hold.
  if (body.length > MAX_BODY) {
    throw new Error(`ClickHouse answered more than ${MAX_BODY} characters: ask for fewer rows or columns.`);
  }
  if (!res.ok) {
    // ClickHouse's own message: what the agent wrote wrong, never a credential.
    throw new Error(`ClickHouse ${res.status}: ${body.replace(/\s+/g, ' ').slice(0, 300)}`);
  }
  const data = JSON.parse(body);
  return { rows: data.data || [], meta: data.meta || [] };
}

async function clickhouseChanges(env, w) {
  const { rows } = await clickhouse(env, `${clickhouseSelect(env, w)} ORDER BY at`);
  return rows;
}

// ---- aemstatus -------------------------------------------------------------------------------

/** The status page's incidents as changes: those that overlap the window. */
export function aemstatusRows(list, { since, until }, origin = AEMSTATUS) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    const start = iso(x && (x.startTime || x.detectionTime || x.incidentUpdated));
    const end = iso(x && x.endTime) || start;
    if (start && start < until && end >= since) {
      out.push({
        at: start,
        source: 'aemstatus',
        kind: 'incident',
        service: x.impactedService || '',
        title: x.name || x.code || '',
        body: [x.message, x.endTime ? `Ended ${x.endTime}.` : 'Not over yet.',
          x.errorRate ? `Error rate ${x.errorRate}.` : ''].filter(Boolean).join(' '),
        url: x.code ? `${origin}/details.html?incident=${encodeURIComponent(x.code)}` : origin,
        ref: x.code || '',
      });
    }
  }
  return out;
}

async function aemstatusChanges(env, w) {
  const origin = String(env.AEMSTATUS_ORIGIN || AEMSTATUS).replace(/\/+$/, '');
  const res = await timed(`${origin}/incidents/index.json`, { headers: { accept: 'application/json' } });
  if (!res.ok) {
    throw new Error(`aemstatus ${res.status}`);
  }
  return aemstatusRows(await res.json(), w, origin);
}

// ---- fastly ----------------------------------------------------------------------------------

/** Fastly's events as changes: the kinds worth one (`FASTLY_KINDS`). */
export function fastlyRows(events) {
  const out = [];
  for (const e of Array.isArray(events) ? events : []) {
    const a = (e && e.attributes) || {};
    if (FASTLY_KINDS.test(String(a.event_type || ''))) {
      out.push({
        at: a.created_at,
        source: 'fastly',
        kind: a.event_type,
        service: a.service_id || 'account',
        title: a.description || a.event_type,
        body: JSON.stringify(a.metadata || {}),
        url: '',
        ref: e.id || '',
      });
    }
  }
  return out;
}

async function fastlyChanges(env, { since, until }) {
  const out = [];
  for (let page = 1; page <= FASTLY_PAGES; page += 1) {
    const url = new URL('https://api.fastly.com/events');
    url.searchParams.set('filter[customer_id]', env.FASTLY_CUSTOMER_ID);
    url.searchParams.set('filter[created_at][gte]', since);
    url.searchParams.set('filter[created_at][lte]', until);
    url.searchParams.set('page[size]', '100');
    url.searchParams.set('page[number]', String(page));
    url.searchParams.set('sort', 'created_at');
    // eslint-disable-next-line no-await-in-loop
    const res = await timed(url, { headers: { 'fastly-key': env.FASTLY_EVENTS_TOKEN, accept: 'application/json' } });
    if (!res.ok) {
      throw new Error(`Fastly ${res.status}`);
    }
    // eslint-disable-next-line no-await-in-loop
    const { data = [] } = await res.json();
    out.push(...fastlyRows(data));
    if (data.length < 100) {
      break;
    }
  }
  return out;
}

const BACKENDS = {
  clickhouse: { on: clickhouseOn, read: clickhouseChanges },
  aemstatus: { on: aemstatusOn, read: aemstatusChanges },
  fastly: { on: fastlyOn, read: fastlyChanges },
};

/** What the backends `only` (all set up, by default) say for window `w`, as changes, and errors. */
async function gather(env, w, only = null) {
  const wanted = feedSources(env).filter((s) => !only || !only.length || only.includes(s));
  const errors = [];
  const lists = await Promise.all(wanted.map(async (s) => {
    try {
      return (await BACKENDS[s].read(env, w)).slice(0, MAX_BACKEND);
    } catch (e) {
      errors.push({ source: s, error: String(e.message || e).slice(0, 300) });
      return [];
    }
  }));
  return { rows: lists.flat().map(change).filter(Boolean), errors, sources: wanted };
}

const words = (s) => String(s || '').toLowerCase().split(/\s+/).filter(Boolean);

/**
 * The changes of a window, latest first: `{ since, until, sources, changes, errors, more }`.
 * `source` narrows them to some backends, `kind` to kinds that start with it, `query` to those
 * whose title, body, service or ref have all its words.
 */
export async function recentChanges(env, {
  since = null, until = null, days = null, source = null, kind = null, query = '', limit = MAX_LIST,
} = {}, now = new Date()) {
  const w = windowOf({ since, until, days }, now);
  const only = [].concat(source || []).map(String).filter(Boolean);
  const { rows, errors, sources } = await gather(env, w, only);
  const q = words(query);
  const k = String(kind || '').toLowerCase();
  const kept = rows.filter((r) => (!k || r.kind.toLowerCase().startsWith(k))
    && q.every((x) => `${r.title}\n${r.body}\n${r.service}\n${r.ref}`.toLowerCase().includes(x)))
    .sort((a, b) => b.at.localeCompare(a.at));
  const n = Math.max(1, Math.min(MAX_LIST, Number(limit) || MAX_LIST));
  return {
    ...w, sources, changes: kept.slice(0, n), errors, more: Math.max(0, kept.length - n),
  };
}

/**
 * What a query's lexer reads past (src/changes.js `readQuery`): heredoc literals (`$$…$$`,
 * `$tag$…$tag$`), string literals, quoted names, comments. One left unclosed matches to the end,
 * and the query is refused: ClickHouse would not run it either.
 */
const LEXEMES = /\$([A-Za-z_]\w*)?\$[\s\S]*?(?:\$\1\$|$)|'(?:[^'\\]|\\.|'')*'?|"(?:[^"\\]|\\.|"")*"?|`(?:[^`\\]|\\.|``)*`?|\/\*[\s\S]*?(?:\*\/|$)|--[^\n]*|#[^\n]*/g;

/** Whether lexeme `m` (of LEXEMES) is closed. */
function closed(m, tag) {
  if (m[0] === '$') {
    const end = `$${tag || ''}$`;
    return m.length >= end.length * 2 && m.endsWith(end);
  }
  if (m[0] === "'" || m[0] === '"' || m[0] === '`') {
    // Closed where it ends in its quote, not one escaped or doubled before the end.
    const inner = m.slice(1);
    const q = m[0];
    const rest = inner.replace(q === "'" ? /\\.|''/g : new RegExp(`\\\\.|${q === '`' ? '``' : '""'}`, 'g'), '');
    return m.length >= 2 && rest.endsWith(q) && rest.indexOf(q) === rest.length - 1;
  }
  return m[0] !== '/' || m.endsWith('*/');
}

/**
 * Whether `sql` is one read: a SELECT (or WITH … SELECT), no second statement. The read-only
 * user's grants and `readonly` keep it to reading; this keeps it to one query over the feed.
 */
export function readQuery(sql) {
  const s = String(sql || '').trim().replace(/;\s*$/, '');
  if (!s) {
    return { error: 'Give a query: SELECT … FROM changes …' };
  }
  if (s.length > 20000) {
    return { error: 'The query is too long.' };
  }
  // The query's code, lexed left to right in one pass, so that none of these hides another: a
  // string literal is '', a quoted name "_", a comment a space.
  let open = false;
  const code = s.replace(LEXEMES, (m, tag) => {
    open = open || !closed(m, tag);
    if (m[0] === "'" || m[0] === '$') {
      return "''";
    }
    return m[0] === '"' || m[0] === '`' ? '"_"' : ' ';
  });
  if (open) {
    return { error: 'A string, quoted name or comment is not closed.' };
  }
  // A semicolon in the code is a second statement.
  if (code.includes(';')) {
    return { error: 'One query only.' };
  }
  if (!/^\s*(?:select|with)\b/i.test(code)) {
    return { error: 'Only a SELECT (or WITH … SELECT) over `changes`.' };
  }
  // A query's own SETTINGS clause (`SETTINGS name = value`, the name quoted or not) would lift
  // the feed's limits (time, rows) for it: the clause, not the word. The read-only user's profile
  // constraints hold anyway.
  if (/\bsettings\s+(?:[a-z_][a-z0-9_]*|"_")\s*=/i.test(code)) {
    return { error: 'No SETTINGS: the feed\'s limits hold for every query.' };
  }
  if (/\b(?:into\s+outfile|system|insert|alter|drop|create|truncate|rename|optimize|kill|grant|revoke|attach|detach)\b/i.test(code)
    || /\b(?:url|s3|s3cluster|remote|remotesecure|file|mysql|postgresql|hdfs|executable|azureblobstorage|input)\s*\(/i.test(code)) {
    return { error: 'Only reading the change feed: no table functions that reach elsewhere, no writes.' };
  }
  return { sql: s };
}

/** A heredoc tag that `text` does not have. */
function heredoc(text) {
  for (let i = 0; ; i += 1) {
    const tag = `$changes${i || ''}$`;
    if (!text.includes(tag)) {
      return tag;
    }
  }
}

/**
 * The `changes` table for window `w`: ClickHouse's own changes and the HTTP backends' `rows`,
 * inlined, as a subquery.
 */
export function changesTable(env, w, rows) {
  const parts = [];
  if (clickhouseOn(env)) {
    parts.push(clickhouseSelect(env, w));
  }
  if (rows.length) {
    const data = rows.map((r) => JSON.stringify({ ...r, at: r.at.replace('T', ' ').replace('Z', '') })).join('\n');
    const tag = heredoc(data);
    parts.push(`SELECT * FROM format(JSONEachRow, '${COLUMNS}', ${tag}${data}${tag})`);
  }
  if (!parts.length) {
    parts.push(`SELECT * FROM format(JSONEachRow, '${COLUMNS}', '')`);
  }
  return parts.join('\nUNION ALL\n');
}

/**
 * An agent's (or a person's) SQL over the feed of a window, as one table `changes` (`at`,
 * `source`, `kind`, `service`, `title`, `body`, `url`, `ref`): `{ since, until, columns, rows,
 * errors }`, at most MAX_ROWS rows; `{ error }` for a query that is not one read, or that
 * ClickHouse refused. Only with ClickHouse (`sqlOn`).
 */
export async function queryChanges(env, {
  sql, since = null, until = null, days = null,
} = {}, now = new Date()) {
  if (!sqlOn(env)) {
    return { error: 'The change feed has no SQL here (CHANGES_CLICKHOUSE_* are not set): list changes instead.' };
  }
  const q = readQuery(sql);
  if (q.error) {
    return q;
  }
  const w = windowOf({ since, until, days }, now);
  const http = feedSources(env).filter((s) => s !== 'clickhouse');
  const { rows, errors } = await gather(env, w, http);
  const table = changesTable(env, w, rows);
  // Their CTEs after the feed's: `WITH changes AS (…), theirs AS (…) SELECT …`.
  const body = /^with\b/i.test(q.sql) ? `, ${q.sql.replace(/^with\b/i, '').trim()}` : ` ${q.sql}`;
  const full = `WITH changes AS (${table})${body}`;
  try {
    const res = await clickhouse(env, full, { rows: MAX_ROWS });
    return {
      ...w, columns: res.meta.map((m) => m.name), rows: res.rows.slice(0, MAX_ROWS), errors,
    };
  } catch (e) {
    return { error: String(e.message || e), errors };
  }
}

/** The changes of a window in lines, for an agent: newest first. */
export function changeLines(list) {
  return list.map((c) => `- ${c.at} | ${c.source}/${c.kind} | ${c.service} | ${c.title.replace(/\s+/g, ' ')}${c.url ? ` | ${c.url}` : ''}${c.body ? `\n  ${c.body.replace(/\s+/g, ' ').slice(0, 280)}` : ''}`).join('\n');
}

/**
 * The changes most worth a look before something started at `at` (ISO): from `before` hours
 * before it to `after` after, of every backend, those closest before it first; `{ changes,
 * errors }`. A backend that failed is in `errors`: no answer, not "nothing changed".
 */
export async function changesAround(env, at, { before = 72, after = 24, limit = 8 } = {}) {
  const t = Date.parse(at);
  if (!Number.isFinite(t) || !feedSources(env).length) {
    return { changes: [], errors: [] };
  }
  const w = {
    since: new Date(t - before * 3600 * 1000).toISOString(),
    until: new Date(t + after * 3600 * 1000).toISOString(),
  };
  const { rows, errors } = await gather(env, w);
  // The certificate rotation runs every half hour: only its runs that changed Fastly count.
  const worth = rows.filter((r) => r.kind !== 'cdn-change' || !/-\s*0 Fastly changes/.test(r.body));
  const distance = (r) => {
    const d = Date.parse(r.at) - t;
    // An incident of the status page, or one just before, comes first; after it, later.
    return (r.kind === 'incident' ? 0 : 1) * 1e13 + (d <= 0 ? -d : d * 4);
  };
  return {
    changes: worth.sort((a, b) => distance(a) - distance(b)).slice(0, limit)
      .map(({ body, ...r }) => ({ ...r, body: body.slice(0, 300) })),
    errors,
  };
}
