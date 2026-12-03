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

// What the portal's Worker is deployed with, from the environment: its config
// (portal/cloudflare.config.ts) binds it, and CI's deploy (scripts/deploy-portal.mjs) checks
// that it drops nothing the deployed Worker has. README, "Customer portal".

/** A mode's Worker, whose name its D1 database and R2 bucket share. */
export const NAMES = {
  prod: 'helix-opspile-portal',
  test: 'helix-opspile-portal-test',
};

/**
 * The portal's plain-text vars, each with what it is exported as at deploy, and its value in
 * `env` (undefined when not set). A deployed mode's `PORTAL_NAME` defaults to the mode.
 *
 * PORTAL_DOMAINS: comma-separated mail domains whose people may use the portal. Nobody else
 * gets past its API, whatever Access lets in.
 * PORTAL_ACCESS_AUD: the audience tag of the Cloudflare Access application in front of the
 * portal (one-time codes by mail), in the Zero Trust organization PORTAL_ACCESS_TEAM_DOMAIN
 * (default: ACCESS_TEAM_DOMAIN, the inbox's).
 * PORTAL_INTEGRATION_AUD (optional): the service-only integration's Access audience.
 * PORTAL_ORIGIN (optional): the portal's own https origin, for the links to its messages.
 * PORTAL_NAME (optional): what its events are keyed under in the inbox's pile 1 (default: the
 * mode), so that two portals feeding one inbox stay apart.
 */
export function portalVars(env, mode) {
  const deployed = Boolean(mode && NAMES[mode]);
  return [
    {
      name: 'PORTAL_DOMAINS', from: 'PORTAL_DOMAINS', value: env.PORTAL_DOMAINS, required: true,
    },
    {
      name: 'ACCESS_TEAM_DOMAIN',
      from: 'PORTAL_ACCESS_TEAM_DOMAIN',
      value: env.PORTAL_ACCESS_TEAM_DOMAIN || env.ACCESS_TEAM_DOMAIN,
      required: true,
    },
    {
      name: 'ACCESS_AUD', from: 'PORTAL_ACCESS_AUD', value: env.PORTAL_ACCESS_AUD, required: true,
    },
    { name: 'PORTAL_INTEGRATION_AUD', from: 'PORTAL_INTEGRATION_AUD', value: env.PORTAL_INTEGRATION_AUD },
    { name: 'PUBLIC_ORIGIN', from: 'PORTAL_ORIGIN', value: env.PORTAL_ORIGIN },
    {
      name: 'PORTAL_NAME',
      from: 'PORTAL_NAME',
      value: env.PORTAL_NAME || (deployed ? mode : undefined),
    },
  ].map((v) => ({ ...v, value: v.value || undefined }));
}

/**
 * The portal's service bindings. PORTAL_OPSPILE_WORKER (optional): the inbox's Worker
 * (helix-opspile-prod), of the same account. With it the portal is bound to the inbox's
 * `PortalSource` entrypoint (src/portalentry.js): its events reach the inbox, and it lists the
 * inbox's technologies. Without it the portal stands alone and its events wait in its outbox.
 */
export function portalServices(env) {
  return [{ name: 'OPSPILE', from: 'PORTAL_OPSPILE_WORKER', value: env.PORTAL_OPSPILE_WORKER || undefined }];
}

/** PORTAL_WORKER_DOMAINS (optional): comma-separated custom domains of the portal. */
export function portalDomains(env) {
  return String(env.PORTAL_WORKER_DOMAINS || '').split(',').map((d) => d.trim()).filter(Boolean);
}

/**
 * What deploying with `env` would drop of a deployed Worker's `bindings` (`{ type, name }`, as
 * the API lists a version's): the names of its plain-text vars and services that `env` sets no
 * value for. A deploy replaces every binding (cf has no `keep_vars`), so these would be gone.
 */
export function droppedBindings(bindings, env, mode) {
  const set = new Set([...portalVars(env, mode), ...portalServices(env)]
    .filter((b) => b.value).map((b) => b.name));
  const all = new Map([...portalVars(env, mode), ...portalServices(env)].map((b) => [b.name, b]));
  return (bindings || [])
    .filter((b) => (b.type === 'plain_text' || b.type === 'service') && !set.has(b.name))
    .map((b) => ({ name: b.name, from: all.get(b.name)?.from || null }));
}
