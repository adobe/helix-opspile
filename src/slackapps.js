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
 * The Slack apps opspile runs as: one per Slack org (an Enterprise Grid org, or a workspace on
 * its own), each installed there as an internal app, so it keeps Slack's rate limits for
 * internal apps (docs/ARCHITECTURE.md, "Slack orgs"). Oldest first:
 *
 * - the first is the one opspile began with, from `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`,
 *   `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_ADMIN_TOKEN` and `SLACK_JOIN_TEAMS`. Its
 *   events come to `/slack/events`, and it is the app of every tenant no other app names;
 * - then those `SLACK_APPS` lists (a JSON array of plain ids, oldest first:
 *   `[{ "name", "tenants", "clientId", "joinTeams", "admin" }]`), each with the secrets
 *   `SLACK_<NAME>_BOT_TOKEN`, `SLACK_<NAME>_SIGNING_SECRET`, `SLACK_<NAME>_CLIENT_SECRET` and,
 *   optionally (`admin: true` has the deploy check it is there), `SLACK_<NAME>_ADMIN_TOKEN`.
 *   Its events come to `/slack/events/<name>`.
 *
 * A tenant is what the inbox keys Slack by (`enterprise_id || team_id` of an event): the
 * Enterprise Grid org's id, or a workspace's. Pure: no I/O, so the Worker and the deploy's
 * config read the same list.
 */

/** What an app's name may be: it is part of a URL and of its secrets' names. */
export const APP_NAME = /^[a-z][a-z0-9]{0,19}$/;

const list = (v) => (Array.isArray(v) ? v : String(v || '').split(','))
  .map((s) => String(s).trim()).filter(Boolean);

/**
 * The other apps' plain ids as `SLACK_APPS` has them, checked: `[{ name, tenants, clientId,
 * joinTeams, admin }]`. Throws on a list that is not one, so a deploy with it fails.
 */
export function otherApps(value) {
  if (!value || !String(value).trim()) {
    return [];
  }
  const parsed = JSON.parse(String(value));
  if (!Array.isArray(parsed)) {
    throw new Error('SLACK_APPS is not a JSON array');
  }
  const seen = new Set();
  return parsed.map((a) => {
    const name = String((a && a.name) || '');
    if (!APP_NAME.test(name) || seen.has(name)) {
      throw new Error(`SLACK_APPS: "${name}" is no app name, or a second one`);
    }
    seen.add(name);
    const tenants = list(a.tenants);
    if (!tenants.length) {
      throw new Error(`SLACK_APPS: ${name} names no tenants`);
    }
    return {
      name,
      tenants,
      clientId: String(a.clientId || ''),
      joinTeams: list(a.joinTeams),
      admin: a.admin === true,
    };
  });
}

/** The names of an app's secrets: `SLACK_<NAME>_BOT_TOKEN`, … */
export function secretNames(name) {
  const p = `SLACK_${name.toUpperCase()}_`;
  return {
    botToken: `${p}BOT_TOKEN`,
    signingSecret: `${p}SIGNING_SECRET`,
    clientSecret: `${p}CLIENT_SECRET`,
    adminToken: `${p}ADMIN_TOKEN`,
  };
}

const parsedApps = new Map();

/**
 * Every app, oldest first: `{ name, key, index, tenants, botToken, signingSecret, clientId,
 * clientSecret, adminToken, joinTeams }`. The first app's `name` is '' and its `key` `slack`;
 * another's `key` is `slack:<name>`, which is also the `platform` of the people's tokens for it
 * (`user_tokens`). A `SLACK_APPS` that does not parse leaves the first app alone (and logs).
 */
export function slackApps(env) {
  const raw = String(env.SLACK_APPS || '');
  if (!parsedApps.has(raw)) {
    try {
      parsedApps.set(raw, otherApps(raw));
    } catch (e) {
      console.error(JSON.stringify({ route: 'slack', apps: 'error', error: e.message }));
      parsedApps.set(raw, []);
    }
  }
  const first = {
    name: '',
    key: 'slack',
    index: 0,
    tenants: list(env.SLACK_TENANTS),
    botToken: env.SLACK_BOT_TOKEN || '',
    signingSecret: env.SLACK_SIGNING_SECRET || '',
    clientId: env.SLACK_CLIENT_ID || '',
    clientSecret: env.SLACK_CLIENT_SECRET || '',
    adminToken: env.SLACK_ADMIN_TOKEN || '',
    joinTeams: list(env.SLACK_JOIN_TEAMS),
  };
  return [first, ...parsedApps.get(raw).map((a, i) => {
    const s = secretNames(a.name);
    return {
      ...a,
      key: `slack:${a.name}`,
      index: i + 1,
      botToken: env[s.botToken] || '',
      signingSecret: env[s.signingSecret] || '',
      clientSecret: env[s.clientSecret] || '',
      adminToken: env[s.adminToken] || '',
    };
  })];
}

/** The app of a Slack tenant: the one that names it, else the first. */
export function slackApp(env, tenant) {
  const apps = slackApps(env);
  return (tenant && apps.slice(1).find((a) => a.tenants.includes(tenant))) || apps[0];
}

/** The app by its name ('' or none: the first), or null. */
export function slackAppNamed(env, name) {
  return slackApps(env).find((a) => a.name === String(name || '')) || null;
}

/** The app by its `key` (`slack`, `slack:<name>`), or null. */
export function slackAppKeyed(env, key) {
  return slackApps(env).find((a) => a.key === key) || null;
}

/**
 * The app to call Slack as: `who` is an app already, or a tenant (none: the first app).
 */
export const appFor = (env, who) => (who && typeof who === 'object' ? who : slackApp(env, who));

/** The bot token to call Slack with for a tenant (or an app), '' when that app has none. */
export const slackToken = (env, who) => appFor(env, who).botToken;

/** Whether any Slack app's bot is set up here. */
export const slackOn = (env) => slackApps(env).some((a) => a.botToken);

/** Whether a tenant's app is the first: the one the services bound to Slack belong to. */
export const firstApp = (env, tenant) => slackApp(env, tenant).index === 0;

/** The tenant of an inbox thread key (`slack:<tenant>:<channel>:<ts>`), or ''. */
export function tenantOfKey(key) {
  const [source, tenant] = String(key || '').split(':');
  return source === 'slack' ? tenant || '' : '';
}

/**
 * The account a person posts with as themselves on `source`, the `platform` of their token
 * (`user_tokens`): the platform, or on Slack the key of the tenant's app, since an account is
 * an org's.
 */
export const accountKey = (env, source, tenant) => (source === 'slack'
  ? slackApp(env, tenant).key : source);

/** The platform of an account key (`slack:<name>` is `slack`). */
export const platformOfAccount = (key) => String(key || '').split(':')[0];
