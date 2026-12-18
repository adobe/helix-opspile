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

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkMigrations, compareMigrations, DIRS, listMigrations, nameOf, newFileName, objectsOf,
  sharedObjects,
} from '../scripts/migrationfiles.mjs';

const NOW = new Date('2026-12-18T12:00:00Z');
const files = (o) => new Map(Object.entries(o)
  .map(([f, sql]) => [f, { hash: sql, sql: () => sql }]));
const check = (base, head) => checkMigrations({
  dir: 'migrations', base: files(base), head: files({ ...base, ...head }), now: NOW,
});

describe('migration files', () => {
  it('sorts as cf d1 migrations apply does: by number, then by name', () => {
    const sorted = ['20261218110000_b.sql', '0010_a.sql', '0002_b.sql', '0002_a.sql', 'x.sql']
      .sort(compareMigrations);
    assert.deepEqual(sorted, ['0002_a.sql', '0002_b.sql', '0010_a.sql', '20261218110000_b.sql', 'x.sql']);
  });

  it('names a new one by the UTC time it was made', () => {
    assert.equal(newFileName('Topic teams', NOW), '20261218120000_topic_teams.sql');
    assert.equal(nameOf('20261218120000_topic_teams.sql'), 'topic_teams');
    assert.equal(nameOf('0171_topic_teams.sql'), 'topic_teams');
    assert.throws(() => newFileName('…', NOW), /not a migration name/);
  });

  it('every migration here has a name of its own, which the tests find it by', () => {
    for (const dir of DIRS) {
      const names = listMigrations(dir).map(nameOf);
      assert.equal(new Set(names).size, names.length, dir);
    }
  });

  it('tells what a migration writes from what it reads, past comments and strings', () => {
    const { writes, reads } = objectsOf(`-- UPDATE not_this
      CREATE TABLE IF NOT EXISTS "a" (x TEXT DEFAULT 'DELETE FROM not_that');
      ALTER TABLE b ADD COLUMN y; /* DROP TABLE nor_this */
      INSERT OR IGNORE INTO c (x) SELECT x FROM d JOIN e ON 1
        ON CONFLICT (x) DO UPDATE SET x = excluded.x;
      UPDATE f SET x = 1; DELETE FROM g; DROP INDEX h;
      CREATE INDEX i ON j(x);
      CREATE TRIGGER k AFTER UPDATE OF x, y ON l BEGIN SELECT 1; END;`);
    assert.deepEqual([...writes].sort(), ['a', 'b', 'c', 'f', 'g', 'h', 'i', 'k', 'l']);
    assert.deepEqual([...reads].sort(), ['d', 'e', 'j']);
  });

  it('two indexes on one table, or two reads of it, are in either order alike', () => {
    assert.deepEqual(sharedObjects('CREATE INDEX a ON t(x);', 'CREATE INDEX b ON t(y);'), []);
    assert.deepEqual(sharedObjects('INSERT INTO a SELECT * FROM t;', 'INSERT INTO b SELECT * FROM t;'), []);
    assert.deepEqual(sharedObjects('CREATE INDEX a ON t(x);', 'ALTER TABLE t ADD COLUMN x;'), ['t']);
    assert.deepEqual(sharedObjects('UPDATE t SET x = 1;', 'INSERT INTO u SELECT * FROM t;'), ['t']);
  });
});

describe('checking migrations against the base branch', () => {
  const base = { '0001_one.sql': 'CREATE TABLE one (x);', '0002_two.sql': 'CREATE TABLE two (x);' };

  it('passes a new one named by its time, and duplicate numbers on the base', () => {
    assert.deepEqual(check({ ...base, '0002_also.sql': 'CREATE TABLE also (x);' }, {
      '20261218110000_three.sql': 'ALTER TABLE one ADD COLUMN y;',
    }), []);
  });

  it('refuses a merged one renamed, changed or gone', () => {
    const head = files({ '0001_one.sql': 'CREATE TABLE one (x, y);', '0003_two.sql': base['0002_two.sql'] });
    const problems = checkMigrations({
      dir: 'migrations', base: files(base), head, now: NOW,
    });
    assert.equal(problems.length, 2);
    assert.match(problems[0], /0001_one\.sql was changed/);
    assert.match(problems[1], /0002_two\.sql was renamed to 0003_two\.sql/);
    const gone = checkMigrations({
      dir: 'migrations', base: files(base), head: files({ '0001_one.sql': base['0001_one.sql'] }), now: NOW,
    });
    assert.match(gone[0], /0002_two\.sql is gone/);
  });

  it('refuses a new one numbered the old way, from the future, or with a name taken', () => {
    const problems = check(base, {
      '0003_three.sql': 'SELECT 1;',
      '20261220120000_four.sql': 'SELECT 1;',
      '20261218110000_two.sql': 'SELECT 1;',
      '20261218110000_five.sql': 'SELECT 1;',
      '20261218110001_five.sql': 'SELECT 1;',
      '20261340120000_six.sql': 'SELECT 1;',
    });
    assert.equal(problems.length, 5);
    assert.match(problems.join('\n'), /0003_three\.sql: a new migration is named .*--restamp migrations\/0003_three\.sql/);
    assert.match(problems.join('\n'), /20261220120000_four\.sql: its time is in the future/);
    assert.match(problems.join('\n'), /20261218110000_two\.sql: 0002_two\.sql has the name two already/);
    assert.match(problems.join('\n'), /20261218110001_five\.sql: 20261218110000_five\.sql has the same name/);
    assert.match(problems.join('\n'), /20261340120000_six\.sql: a new migration is named/);
  });

  it('refuses one that sorts before the base\'s newer ones only where both touch a table', () => {
    const newer = { ...base, '20261218100000_seed.sql': "INSERT INTO one (x) VALUES ('a');" };
    assert.deepEqual(check(newer, { '20261217090000_other.sql': 'CREATE TABLE other (x);' }), []);
    const problems = check(newer, { '20261217090000_more.sql': 'ALTER TABLE one ADD COLUMN y;' });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /20261217090000_more\.sql sorts before 20261218100000_seed\.sql.* touch one: .*--restamp/);
  });
});
