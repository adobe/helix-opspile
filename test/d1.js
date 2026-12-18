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

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { listMigrations, migrationSql, nameOf } from '../scripts/migrationfiles.mjs';

export const MIGRATIONS = new URL('../migrations/', import.meta.url);

/** The customer portal's own database (portal/migrations): `d1({ migrations: PORTAL })`. */
export const PORTAL = new URL('../portal/migrations/', import.meta.url);

/** The signals database (signals/migrations): `d1({ migrations: SIGNALS })`. */
export const SIGNALS = new URL('../signals/migrations/', import.meta.url);

/**
 * The SQL of one migration, by its name without its number (`migration('tool_defaults')`), so
 * a test that runs it again does not name a number that may change before it merges.
 */
export const migration = (name, dir = MIGRATIONS) => migrationSql(name, dir);

/**
 * A D1-shaped wrapper around an in-memory SQLite database with the real migrations
 * applied, so tests run the same SQL as production.
 */
export function d1({
  rules = [], people = [], teams = [], migrations = MIGRATIONS, before,
} = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  // D1's limits, where this Node can set them: a longer LIKE pattern fails there, "too complex",
  // and a compound SELECT of more than five terms, "too many terms in compound SELECT".
  if (db.limits) {
    db.limits.likePatternLength = 50;
    db.limits.compoundSelect = 5;
  }
  // In the order `cf d1 migrations apply` runs them (scripts/migrationfiles.mjs).
  // `before`: only those before the one of that name (to test that one on the data before it).
  const files = listMigrations(migrations);
  const end = before === undefined ? files.length : files.findIndex((f) => nameOf(f) === before);
  if (end < 0) {
    throw new Error(`no migration named ${before}`);
  }
  for (const file of files.slice(0, end)) {
    db.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  const insert = (table, row) => {
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(...cols.map((c) => row[c]));
  };
  teams.forEach((t) => insert('teams', t));
  people.forEach(({ teams: memberOf = [], ...p }) => {
    insert('people', p);
    memberOf.forEach((team) => insert('team_members', { team, person: p.id }));
  });
  rules.forEach((r) => insert('rules', r));

  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a.map((v) => (v === undefined ? null : v))),
    async first(column) {
      const row = db.prepare(sql).get(...args);
      if (!row) {
        return null;
      }
      // As D1's: one column's value, when asked for one, and an error for one it does not have.
      if (column === undefined) {
        return { ...row };
      }
      if (!(column in row)) {
        throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
      }
      return row[column];
    },
    async all() {
      return { results: db.prepare(sql).all(...args).map((r) => ({ ...r })) };
    },
    async run() { return this.execute(); },
    execute() {
      const prepared = db.prepare(sql);
      // As D1's, a read's rows come along too (`batch` gives each statement's that way).
      if (prepared.columns().length) {
        const results = prepared.all(...args).map((r) => ({ ...r }));
        return { results, success: true, meta: { changes: 0, rows_read: results.length } };
      }
      const { changes, lastInsertRowid } = prepared.run(...args);
      return {
        results: [],
        success: true,
        meta: { changes: Number(changes), last_row_id: Number(lastInsertRowid) },
      };
    },
  });
  return {
    sqlite: db,
    prepare: (sql) => stmt(sql),
    async batch(statements) {
      // D1 executes the batch in one transaction. No interleaved reads or partial writes.
      db.exec('BEGIN');
      try {
        const out = statements.map((s) => s.execute());
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    rows: (sql, ...args) => db.prepare(sql).all(...args).map((r) => ({ ...r })),
  };
}

/**
 * Makes D1 turn away, as overloaded, the first write of `db` whose SQL matches `pattern`. Returns
 * what undoes it, which says whether D1 did.
 */
export function overloadOnce(db, pattern) {
  const { prepare } = db;
  let left = 1;
  Object.assign(db, {
    prepare: (sql) => {
      const s = prepare(sql);
      return !pattern.test(sql) ? s : {
        ...s,
        bind: (...args) => {
          const b = s.bind(...args);
          return {
            ...b,
            async run() {
              if (left > 0) {
                left -= 1;
                throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');
              }
              return b.run();
            },
          };
        },
      };
    },
  });
  return () => {
    Object.assign(db, { prepare });
    return left === 0;
  };
}
