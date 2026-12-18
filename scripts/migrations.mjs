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
 * The D1 migrations (README, "Migrations"; scripts/migrationfiles.mjs):
 *
 *   npm run migration -- <name> [--portal | --signals]   a new one, named by the time now
 *   npm run migration -- --restamp <file>                 one not merged yet, to the time now
 *   npm run migration -- --check [<base>]                 this checkout's against <base>
 *                                                         (origin/main), as CI does
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  checkMigrations, DIRS, listMigrations, nameOf, newFileName,
} from './migrationfiles.mjs';

const git = (...args) => execFileSync('git', args, {
  encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
});

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** The migrations of `dir` in commit `base`: file name to its blob's hash and SQL. */
function atBase(base, dir) {
  const files = new Map();
  git('ls-tree', '-r', base, '--', `${dir}/`).split('\n').filter(Boolean).forEach((line) => {
    const [meta, path] = line.split('\t');
    const file = basename(path);
    if (dirname(path) === dir && file.endsWith('.sql')) {
      files.set(file, { hash: meta.split(' ')[2], sql: () => git('show', `${base}:${path}`) });
    }
  });
  return files;
}

/** The migrations of `dir` in the working tree, hashed as git would store them. */
function atHead(dir) {
  const files = existsSync(dir) ? listMigrations(dir) : [];
  const hashes = files.length ? git('hash-object', '--', ...files.map((f) => join(dir, f))).trim().split('\n') : [];
  return new Map(files.map((f, i) => [f, {
    hash: hashes[i], sql: () => readFileSync(join(dir, f), 'utf8'),
  }]));
}

function check(base) {
  try {
    git('rev-parse', '--verify', '--quiet', `${base}^{commit}`);
  } catch {
    fail(`unknown base ${base}: fetch it first (git fetch origin main)`);
  }
  const problems = DIRS.flatMap((dir) => checkMigrations({
    dir, base: atBase(base, dir), head: atHead(dir),
  }));
  if (problems.length) {
    fail(problems.map((p) => `- ${p}`).join('\n'));
  }
  console.log(`migrations: none renamed or changed, the new ones in order (against ${base})`);
}

function restamp(path, base = 'origin/main') {
  if (!existsSync(path) || !DIRS.includes(dirname(path))) {
    fail(`not a migration: ${path}`);
  }
  try {
    git('cat-file', '-e', `${base}:${path}`);
    fail(`${path} is on ${base}: production ran it by that name, it keeps it`);
  } catch (e) {
    if (e.status === undefined) {
      throw e;
    }
  }
  const to = join(dirname(path), newFileName(nameOf(basename(path))));
  renameSync(path, to);
  console.log(`${path} → ${to}`);
}

function create(name, dir) {
  const file = join(dir, newFileName(name));
  if (listMigrations(dir).some((f) => nameOf(f) === nameOf(basename(file)))) {
    fail(`${dir} has a migration named ${nameOf(basename(file))} already`);
  }
  writeFileSync(file, `-- ${nameOf(basename(file))}: what it changes, and for which code (src/…).\n`);
  console.log(file);
}

const USAGE = 'usage: npm run migration -- <name> [--portal | --signals] | --restamp <file> | --check [<base>]';
const DIR_FLAGS = { '--portal': 'portal/migrations', '--signals': 'signals/migrations' };
const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith('--'));
const words = args.filter((a) => !a.startsWith('--'));
if (flags[0] === '--check' && words.length <= 1) {
  check(words[0] ?? 'origin/main');
} else if (flags[0] === '--restamp' && words.length === 1) {
  restamp(words[0]);
} else if (words.length === 1 && flags.length <= 1 && (!flags.length || DIR_FLAGS[flags[0]])) {
  create(words[0], DIR_FLAGS[flags[0]] ?? 'migrations');
} else {
  fail(USAGE);
}
