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

// The customer portal (src/portal/worker.js), a Worker of its own, deployed from this directory
// with the repository's packages: `npm run deploy:portal:test` (or `:prod`), which is
// `cf deploy --mode test` here. README, "Customer portal".
//
// This repo is public: the account comes from the bound `cf auth` profile (or
// CLOUDFLARE_ACCOUNT_ID), and the plain-text values from the environment, an uncommitted
// `portal/.env`, or the repository's `.env`. cf has no `keep_vars`, so a deploy without them
// would wipe them.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindings, defineConfig, triggers } from 'cf/config';
import {
  NAMES, portalDomains, portalServices, portalVars,
} from '../scripts/portal-settings.mjs';

const here = dirname(fileURLToPath(import.meta.url));
// The portal's own values first: a variable set stays as it is.
for (const file of [join(here, '.env'), join(here, '..', '.env')]) {
  if (existsSync(file)) process.loadEnvFile(file);
}

// The page's addresses, its markdown renderer and Spectrum 2's tokens (src/ui-address.bundle.js,
// src/ui-markdown.bundle.js, src/ui-spectrum.bundle.js, not committed), as the inbox's deploy
// builds them.
execFileSync(process.execPath, ['scripts/ui-markdown.mjs'], {
  cwd: join(here, '..'), stdio: ['ignore', 'ignore', 'inherit'],
});

// The vars, services and domains, from the environment (scripts/portal-settings.mjs, which
// CI's deploy checks against the deployed Worker's).
function vars(deployed: boolean, mode: string | undefined) {
  const values = portalVars(process.env, mode);
  const missing = values.filter((v) => v.required && !v.value).map((v) => v.from);
  if (deployed && missing.length) {
    throw new Error(`export ${missing.join(', ')} before deploying (see README "Customer portal")`);
  }
  return Object.fromEntries(values.filter((v) => v.value)
    .map((v) => [v.name, bindings.text(v.value as string)]));
}

// Without the inbox's Worker the portal stands alone and its events wait in its outbox: deploy
// it so before the inbox has the entrypoint.
function inbox() {
  const [{ value: worker }] = portalServices(process.env);
  return worker ? { OPSPILE: bindings.worker({ worker, exportName: 'PortalSource' }) } : {};
}

// Custom domains (their zone must be in the account). The workers.dev address stays on beside
// them.
const domains = () => portalDomains(process.env);

export default defineConfig(({ mode }) => {
  const deployed = Boolean(mode && NAMES[mode as keyof typeof NAMES]);
  const name = deployed ? NAMES[mode as keyof typeof NAMES] : 'helix-opspile-portal-dev';
  return {
    worker: {
      name,
      compatibilityDate: '2026-10-01',
      entrypoint: '../src/portal/worker.js',
      previewUrls: false,
      workersDev: true,
      ...(deployed && domains().length ? { domains: domains() } : {}),
      // Workers Logs; logs carry event metadata only, never message content.
      observability: { enabled: true },
      compatibilityFlags: ['nodejs_compat'],
      // What the inbox has not heard of yet goes out again, every other minute.
      triggers: deployed ? [triggers.scheduled({ schedule: '*/2 * * * *' })] : [],
      env: {
        ...vars(deployed, mode),
        ...inbox(),
        // The portal's own record (portal/migrations), of the Worker's name.
        DB: bindings.d1({ name }),
        // What its people upload: the files of messages, their pictures, customers' logos
        // (src/portal/files.js). `cf deploy` makes the bucket.
        FILES: bindings.r2({ name: `${name}-files` }),
      },
    },
  };
});
