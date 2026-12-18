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
 * The D1 migrations' files (README, "Migrations"): their order, their names, the tables each
 * touches, and what a change may do to them (scripts/migrations.mjs `check`, in CI).
 *
 * `cf d1 migrations apply` records each migration it ran by its file name, and runs every file
 * whose name it has not recorded, in the order of `compareMigrations`. So a number two files
 * share is fine, a renamed file runs a second time, and a file that sorts before one production
 * ran already runs after it there, before it in a new database (the tests, ui:dev).
 */

import { readdirSync, readFileSync } from 'node:fs';

/** The three databases' migrations, relative to the repository. */
export const DIRS = ['migrations', 'portal/migrations', 'signals/migrations'];

/** A new migration's name: its UTC creation time, YYYYMMDDHHMMSS, and what it is for. */
export const NEW_NAME = /^(\d{14})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;

/** The names main had before timestamps (0001_ to 0171_ and so on): kept as they are. */
const OLD_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

const prefix = (file) => parseInt(file.split('_')[0], 10);

/** `cf d1 migrations apply`'s order: by the number before the first `_`, then by name. */
export function compareMigrations(a, b) {
  const x = prefix(a);
  const y = prefix(b);
  if (x !== y) {
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return x - y;
    }
    if (Number.isFinite(x)) {
      return -1;
    }
    if (Number.isFinite(y)) {
      return 1;
    }
  }
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/** A migration's name without its number: `topic_teams` for `0171_topic_teams.sql`. */
export const nameOf = (file) => file.replace(/^\d+_/, '').replace(/\.sql$/, '');

/** The `.sql` files of a directory (a path or a file: URL), in the order they are applied. */
export function listMigrations(dir) {
  return readdirSync(dir).filter((f) => f.endsWith('.sql')).sort(compareMigrations);
}

/**
 * The SQL of the migration named `name` (without its number) in `dir`, so a test that runs one
 * again keeps working when it is renumbered before it merges.
 */
export function migrationSql(name, dir) {
  const files = listMigrations(dir).filter((f) => nameOf(f) === name);
  if (files.length !== 1) {
    throw new Error(`${files.length} migrations named ${name} in ${dir}`);
  }
  return readFileSync(new URL(files[0], dir), 'utf8');
}

/** The file name for a new migration made at `at`. */
export function newFileName(name, at = new Date()) {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const file = `${at.toISOString().replace(/\D/g, '').slice(0, 14)}_${slug}.sql`;
  if (!NEW_NAME.test(file)) {
    throw new Error(`not a migration name: ${JSON.stringify(name)}`);
  }
  return file;
}

/** The time a new migration's name says it was made, or null for no valid one. */
function stampOf(file) {
  const m = NEW_NAME.exec(file);
  if (!m) {
    return null;
  }
  const [, s] = m;
  const at = new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12)}Z`);
  return Number.isNaN(at.getTime()) || newFileName('x', at).slice(0, 14) !== s ? null : at;
}

/** SQL without its comments and string literals, quoted identifiers unquoted, in lower case. */
function bare(sql) {
  let out = '';
  for (let i = 0; i < sql.length;) {
    const c = sql[i];
    if (c === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
    } else if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? sql.length : end + 2;
      out += ' ';
    } else if (c === "'") {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) {
        j += sql[j] === "'" ? 2 : 1;
      }
      i = j + 1;
      out += "''";
    } else if (c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c;
      const end = sql.indexOf(close, i + 1);
      out += sql.slice(i + 1, end < 0 ? sql.length : end);
      i = end < 0 ? sql.length : end + 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out.toLowerCase();
}

const NAME = '([a-z_][a-z0-9_$]*)';
const WRITES = [
  `\\bcreate\\s+(?:temp(?:orary)?\\s+)?(?:virtual\\s+)?(?:table|view)\\s+(?:if\\s+not\\s+exists\\s+)?${NAME}`,
  `\\b(?:alter|drop)\\s+(?:table|view|index|trigger)\\s+(?:if\\s+exists\\s+)?${NAME}`,
  `\\brename\\s+to\\s+${NAME}`,
  `\\bcreate\\s+(?:unique\\s+)?index\\s+(?:if\\s+not\\s+exists\\s+)?${NAME}`,
  `\\bcreate\\s+(?:temp(?:orary)?\\s+)?trigger\\s+(?:if\\s+not\\s+exists\\s+)?${NAME}`,
  `\\b(?:insert|replace)\\s+(?:or\\s+[a-z]+\\s+)?into\\s+${NAME}`,
  `\\bupdate\\s+(?:or\\s+[a-z]+\\s+)?${NAME}`,
  // A trigger's table: `AFTER UPDATE OF a, b ON t`.
  `\\b(?:insert|update|delete)\\s+(?:of\\s+[a-z0-9_$,\\s]+?\\s+)?on\\s+${NAME}`,
  `\\bdelete\\s+from\\s+${NAME}`,
].map((s) => new RegExp(s, 'g'));
const READS = [
  `\\b(?:from|join)\\s+${NAME}`,
  // An index's table: two indexes on one table are made in either order alike.
  `\\bcreate\\s+(?:unique\\s+)?index\\s+(?:if\\s+not\\s+exists\\s+)?[a-z0-9_$]+\\s+on\\s+${NAME}`,
].map((s) => new RegExp(s, 'g'));
// What these patterns catch that is no table: `DO UPDATE SET`, a trigger's `UPDATE OF a ON t`.
const KEYWORDS = new Set(['on', 'of', 'set', 'select', 'values', 'where']);

function matches(text, patterns) {
  const names = new Set();
  patterns.forEach((re) => {
    for (const m of text.matchAll(re)) {
      if (!KEYWORDS.has(m[1])) {
        names.add(m[1]);
      }
    }
  });
  return names;
}

/**
 * The tables, views, indexes and triggers a migration writes (creates, alters, drops, or
 * changes the rows of) and those it only reads. Approximate, by pattern, on the safe side: a
 * name too many only asks the author to restamp the file.
 */
export function objectsOf(sql) {
  const text = bare(sql);
  const writes = matches(text, WRITES);
  const reads = matches(text, READS);
  writes.forEach((n) => reads.delete(n));
  return { writes, reads };
}

/** What two migrations both touch, where at least one of them writes it: their order matters. */
export function sharedObjects(a, b) {
  const x = objectsOf(a);
  const y = objectsOf(b);
  const shared = new Set();
  x.writes.forEach((n) => (y.writes.has(n) || y.reads.has(n)) && shared.add(n));
  x.reads.forEach((n) => y.writes.has(n) && shared.add(n));
  return [...shared].sort();
}

/**
 * What is wrong with one directory's migrations here (`head`) against the branch it merges
 * into (`base`), each a Map of file name to an object with `hash` (to compare contents) and
 * `sql()` (read only when the order needs it). Returns the problems, as sentences.
 *
 * - A migration of `base` keeps its name and its content: production ran it by that name.
 * - A new one is named by its UTC creation time (`newFileName`), not later than `now` and a
 *   day, and by a name no other migration of the directory has (tests find them by it).
 * - A new one that sorts before migrations of `base` (an older branch's, merging after newer
 *   ones) runs after them in production and before them in a new database: it may not share a
 *   table with any of them that either writes.
 */
export function checkMigrations({
  dir, base, head, now = new Date(),
}) {
  const problems = [];
  const added = [...head.keys()].filter((f) => !base.has(f)).sort(compareMigrations);
  const named = (name, but) => [...head.keys()].filter((f) => f !== but && nameOf(f) === name);
  for (const [file, { hash }] of base) {
    const here = head.get(file);
    if (!here) {
      const [moved] = named(nameOf(file)).filter((f) => !base.has(f));
      problems.push(moved
        ? `${dir}/${file} was renamed to ${moved}: production ran it by its old name and would run it again. Keep its name.`
        : `${dir}/${file} is gone: production ran it. Bring it back (or merge the base branch).`);
    } else if (here.hash !== hash) {
      problems.push(`${dir}/${file} was changed: production ran it as it was, a new database would run it as it is. Undo the change and write a new migration.`);
    }
  }
  const older = [...base.keys()].sort(compareMigrations);
  const renamed = new Set([...base.keys()].filter((f) => !head.has(f)).map(nameOf));
  for (const file of added.filter((f) => !renamed.has(nameOf(f)))) {
    const at = stampOf(file);
    if (!at) {
      problems.push(`${dir}/${file}: a new migration is named <UTC time, YYYYMMDDHHMMSS>_<name>.sql (npm run migration -- ${OLD_NAME.test(file) ? `--restamp ${dir}/${file}` : '<name>'}).`);
    } else if (at - now > 24 * 3600e3) {
      problems.push(`${dir}/${file}: its time is in the future. Name it by the time it was made (npm run migration -- --restamp ${dir}/${file}).`);
    }
    const same = named(nameOf(file), file);
    if (same.some((f) => base.has(f))) {
      problems.push(`${dir}/${file}: ${same.find((f) => base.has(f))} has the name ${nameOf(file)} already. Pick another.`);
    } else if (same.some((f) => compareMigrations(f, file) < 0)) {
      problems.push(`${dir}/${file}: ${same[0]} has the same name. Pick another for one of them.`);
    }
    const later = older.filter((f) => compareMigrations(file, f) < 0);
    for (const other of later) {
      const shared = sharedObjects(head.get(file).sql(), base.get(other).sql());
      if (shared.length) {
        problems.push(`${dir}/${file} sorts before ${other}, which the base branch has already, and both touch ${shared.join(', ')}: production runs them in the other order than a new database. Restamp it: npm run migration -- --restamp ${dir}/${file}`);
      }
    }
  }
  return problems;
}
