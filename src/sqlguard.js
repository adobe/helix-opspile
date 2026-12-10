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
 * Whether a query someone else wrote (an agent, a person over MCP) is one read of the tables it
 * may read, and no more: one SELECT (or WITH … SELECT), over the names `allowed` only, nothing
 * that writes, attaches, reads the schema or sets anything. src/signals.js runs what passes over
 * the signals database, inside its own CTEs, as a subquery with a LIMIT.
 *
 * The query is lexed left to right in one pass, by SQLite's own rules, so that none of its parts
 * hides another: string literals (`'…'`, a quote doubled within), quoted names (`"…"`, `` `…` ``,
 * `[…]`), comments (`--` to the end of the line, `/* … *\/`). No backslash escapes anything, and
 * there are no heredocs or `#` comments: SQLite has none, and a lexer that thought so would hide
 * code from these checks that SQLite runs. A part left unclosed refuses the query (SQLite would
 * not run it either), and so does a parameter (`?`, `:x`, `@x`, `$x`, `#x`). A string literal's
 * contents are checked as a name too: SQLite takes `FROM 'items'` for the table `items` where
 * only a name fits. This is the first of two walls: src/signals.js also shadows the base tables'
 * names with its views, so a name that got past it reads the asker's scopes only.
 */

const LEXEMES = /'(?:[^']|'')*'?|"(?:[^"]|"")*"?|`(?:[^`]|``)*`?|\[[^\]]*\]?|\/\*[\s\S]*?(?:\*\/|$)|--[^\n]*/g;
/** A parameter, which SQLite reads from what follows `?`, `:`, `@`, `$` and `#`. */
const PARAMETER = /[?:@$#]/;

/** Words that write, attach, set or read what the query is not given. */
const VERBS = /\b(?:insert|update|delete|upsert|merge|alter|drop|create|truncate|rename|optimize|kill|grant|revoke|attach|detach|pragma|vacuum|reindex|analyze|begin|commit|rollback|savepoint|release|into|outfile|system|load_extension)\b/i;
/** A SETTINGS clause (`SETTINGS name = value`), which would lift a database's limits. */
const SETTINGS = /\bsettings\s+(?:[a-z_][a-z0-9_]*|"_")\s*=/i;
/** Table functions that reach elsewhere (ClickHouse's), and SQLite's own schema. */
const REACH = /\b(?:url|s3|s3cluster|remote|remotesecure|file|mysql|postgresql|hdfs|executable|azureblobstorage|input|json_each|json_tree|pragma_\w+)\s*\(/i;

/** Whether lexeme `m` (of LEXEMES) is closed: a quoted part's quotes come in pairs. */
function closed(m) {
  if (m[0] === '[') {
    return m.endsWith(']');
  }
  if (m[0] === "'" || m[0] === '"' || m[0] === '`') {
    return m.length >= 2 && m.split(m[0]).length % 2 === 1;
  }
  return m[0] !== '/' || (m.length >= 4 && m.endsWith('*/'));
}

/** A quoted name's contents: `"a""b"` is `a"b`. */
const nameOf = (m) => (m[0] === '[' ? m.slice(1, -1)
  : m.slice(1, -1).split(m[0] + m[0]).join(m[0]));

/**
 * The code of `sql` (literals `''`, quoted names `"_"`, comments a space), the quoted names' and
 * the string literals' contents, and whether a part was left open: `{ code, names, literals,
 * open }`.
 */
export function lexSql(sql) {
  let open = false;
  const names = [];
  const literals = [];
  const code = String(sql ?? '').replace(LEXEMES, (m) => {
    open = open || !closed(m);
    if (m[0] === "'") {
      literals.push(m.slice(1, -1).split("''").join("'"));
      return "''";
    }
    if (m[0] === '"' || m[0] === '`' || m[0] === '[') {
      names.push(nameOf(m));
      return '"_"';
    }
    return ' ';
  });
  return {
    code, names, literals, open,
  };
}

/**
 * `sql` as one read over the names `allowed` (the CTEs it is given), or `{ error }`. `refused`
 * are names it may not use however it writes them (the tables under those CTEs, the schema's).
 */
export function readOnly(sql, { refused = [], max = 20000 } = {}) {
  const s = String(sql || '').trim().replace(/;\s*$/, '');
  if (!s) {
    return { error: 'Give a query: SELECT … FROM signals …' };
  }
  if (s.length > max) {
    return { error: 'The query is too long.' };
  }
  const {
    code, names, literals, open,
  } = lexSql(s);
  if (open) {
    return { error: 'A string, quoted name or comment is not closed.' };
  }
  if (PARAMETER.test(code)) {
    return { error: 'No parameters (?, :x, @x, $x, #x): write the values in.' };
  }
  if (code.includes(';')) {
    return { error: 'One query only.' };
  }
  if (!/^\s*(?:select|with)\b/i.test(code)) {
    return { error: 'Only a SELECT (or WITH … SELECT).' };
  }
  if (VERBS.test(code) || REACH.test(code) || SETTINGS.test(code)) {
    return { error: 'Only reading: nothing that writes, sets, attaches or reads elsewhere.' };
  }
  const tables = ['sqlite_\\w*', '_cf_\\w*', 'pragma_\\w*', ...refused.map((r) => r.replace(/\W/g, ''))];
  const no = new RegExp(`\\b(?:${tables.join('|')})\\b`, 'i');
  // A literal that is a name of theirs (`'items'`, `'main.items'`, `' sqlite_schema'`) is one.
  const whole = new RegExp(`^\\s*(?:(?:main|temp)\\s*\\.\\s*)?(?:${tables.join('|')})\\s*$`, 'i');
  if (no.test(code) || names.some((n) => no.test(n) || VERBS.test(n))
    || literals.some((l) => whole.test(l))) {
    return { error: 'Only the tables you are given.' };
  }
  return { sql: s };
}
