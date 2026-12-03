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

// CI's deploy of the customer portal (.github/workflows/ci.yml; README, "Customer portal"): the
// Worker that PORTAL_WORKER names (the inbox's binding of it, so the inbox and CI deploy the
// same one), its migrations first (portal/migrations, to the D1 database of its name), then the
// Worker, with the vars of the environment (scripts/portal-settings.mjs).
//
// Skipped, with a notice, while PORTAL_WORKER or PORTAL_DOMAINS is not set: a repository not
// set up to deploy its portal deploys its inbox as before. cf has no `keep_vars`, so before
// anything it refuses a deploy that would drop a var or a service the deployed Worker has, and
// names the variable to set; only names are printed, never a value.
//
//   node scripts/deploy-portal.mjs [--message <text>] [--dry-run]
//
// --dry-run checks, and finds the database, but applies and deploys nothing.

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { droppedBindings, NAMES } from './portal-settings.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const message = args.includes('--message') ? args[args.indexOf('--message') + 1] : undefined;

// CF_PROFILE (optional): the `cf auth` profile to use, to run it from a laptop; CI has a token.
const profile = process.env.CF_PROFILE ? ['--profile', process.env.CF_PROFILE] : [];
const cf = (...a) => execFileSync('npx', ['cf', ...profile, ...a], {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024,
});
const json = (...a) => JSON.parse(cf(...a));

function notice(text) {
  console.log(`::notice::${text}`);
}

function fail(text) {
  console.log(`::error::${text}`);
  process.exit(1);
}

const worker = process.env.PORTAL_WORKER;
if (!worker) {
  notice('PORTAL_WORKER is not set: the portal is not deployed');
  process.exit(0);
}
const mode = Object.keys(NAMES).find((m) => NAMES[m] === worker);
if (!mode) {
  fail(`PORTAL_WORKER names none of the portal's Workers (${Object.values(NAMES).join(', ')})`);
}
if (!process.env.PORTAL_DOMAINS) {
  notice(`PORTAL_DOMAINS is not set: ${worker} is not deployed (README, "Customer portal")`);
  process.exit(0);
}

// What the deployed Worker has, that this deploy would drop.
const listed = json('workers', 'deployments', 'list', '--worker', worker, '--per-page', '1');
const [current] = listed.deployments || listed.result?.deployments || [];
if (current) {
  const [{ version_id: version }] = [...current.versions]
    .sort((a, b) => b.percentage - a.percentage);
  const got = json('workers', 'versions', 'get', version, '--worker-id', worker);
  const dropped = droppedBindings((got.result || got).bindings, process.env, mode);
  if (dropped.length) {
    fail(`deploying ${worker} would drop ${dropped.map((d) => d.name).join(', ')}: set ${
      dropped.map((d) => d.from || d.name).join(', ')} as repository secrets (README, "Customer portal")`);
  }
}

const dbs = json('d1', 'list', '--name', worker);
const db = (Array.isArray(dbs) ? dbs : dbs.result || []).find((d) => d.name === worker);
if (!db) {
  fail(`database ${worker} not found`);
}
if (dry) {
  console.log(`would apply portal/migrations to ${worker} and deploy it (mode ${mode})`);
  process.exit(0);
}
execFileSync('npx', ['cf', ...profile, 'd1', 'migrations', 'apply', db.uuid, '--dir', 'portal/migrations'], {
  cwd: root, stdio: 'inherit',
});
execFileSync('npm', ['run', `deploy:portal:${mode}`, '--', ...(message ? ['--message', message] : [])], {
  cwd: root, stdio: 'inherit',
});
