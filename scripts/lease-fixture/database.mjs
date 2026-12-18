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

import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { listMigrations } from '../migrationfiles.mjs';

/** A temporary *local* D1 with the inbox schema; no production binding, model or credentials. */
export async function fixtureConfig(dir, base) {
  const config = { ...base };
  config.vars = {
    ...base.vars,
    AGENT_CHANNELS: 'one',
    AGENT_MODEL: 'fixture',
    AGENT_BASE_URL: 'https://model.invalid',
    BEDROCK_API_KEY: 'fixture',
  };
  config.d1_databases = [{
    binding: 'DB',
    database_name: 'lease-fixture',
    database_id: crypto.randomUUID(),
  }];
  const path = join(dir, 'wrangler.json');
  await writeFile(path, JSON.stringify(config));
  const args = ['--local', '--config', path, '--persist-to', dir];
  const wrangler = resolve('node_modules/.bin/wrangler');
  // Apply the production SQL in order, on an empty local database, in one CLI invocation.
  const migrations = listMigrations('migrations');
  const sql = await Promise.all(migrations.map((f) => readFile(join('migrations', f), 'utf8')));
  sql.push(await readFile('scripts/lease-fixture/seed.sql', 'utf8'));
  const seed = join(dir, 'seed.sql');
  await writeFile(seed, sql.join('\n'));
  execFileSync(wrangler, ['d1', 'execute', 'DB', ...args, '--file', seed], {
    timeout: 90000, stdio: ['ignore', 'ignore', 'inherit'],
  });
  return path;
}
