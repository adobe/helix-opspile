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

// helix-opspile ingest Worker, deployed with `cf deploy --mode prod|stage`.
//
// This repo is public: the account comes from the bound `cf auth` profile (or
// CLOUDFLARE_ACCOUNT_ID), and the plain-text ids come from the environment or an
// uncommitted `.env`. cf has no `keep_vars`, so a deploy without them would wipe them.
// Secrets are declared only by name; cf checks that they exist and keeps their values.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  bindings, defineConfig, exports as workerExports, triggers,
} from 'cf/config';
import { otherApps, secretNames } from './src/slackapps.js';

if (existsSync('.env')) process.loadEnvFile('.env');

// The pages' addresses, the inbox's markdown renderer, the knowledge-base editor, the code
// highlighter and the stack renderer, bundled for the browser (src/ui-address.bundle.js,
// src/ui-markdown.bundle.js, src/ui-editor.bundle.js, src/ui-highlight.bundle.js and
// src/ui-fmc.bundle.js, not committed), and Spectrum 2's tokens
// for the pages (src/ui-spectrum.bundle.js): built on every cf deploy and cf dev, so the pages
// match src/ui-*.js and the pinned micromark, CodeMirror, @pierre/highlights, Graphviz
// (@viz-js/viz) and tokens.
execFileSync(process.execPath, ['scripts/ui-markdown.mjs'], { stdio: ['ignore', 'ignore', 'inherit'] });

const NAMES: Record<string, string> = {
  prod: 'helix-opspile-prod',
  stage: 'helix-opspile-stage',
};

// PUBLIC_ORIGIN: this Worker's https origin, where Graph sends notifications.
// STAFF_DOMAINS: comma-separated mail domains whose people count as staff.
// ACCESS_TEAM_DOMAIN, ACCESS_AUD: the Cloudflare Access app in front of /inbox and /api.
// SLACK_CLIENT_ID: the Slack app's client id, for people connecting their Slack account.
// SLACK_JOIN_TEAMS (optional, below): comma-separated Slack workspace ids whose public channels
// the app joins by itself (src/autojoin.js).
const VARS = [
  'MS_CLIENT_ID', 'MS_TENANT_ID', 'PUBLIC_ORIGIN', 'STAFF_DOMAINS', 'ACCESS_TEAM_DOMAIN', 'ACCESS_AUD',
  'SLACK_CLIENT_ID',
] as const;

// Thread agents, optional: they run only when AGENT_MODEL is set, and only in channels where
// they are on (switched in the knowledge-base editor; AGENT_CHANNELS, comma-separated channel
// ids, is the default for channels nobody switched). AGENT_GATEWAY names the AI Gateway in front of Amazon Bedrock,
// in the account AI_GATEWAY_ACCOUNT (default: the Worker's); AGENT_REGION is the Bedrock
// region (default us-east-2). QUIET_EXEMPT, comma-separated channel ids or `<channel>/<bot user
// id>` pairs: threads the quiet experiment leaves out (src/quiet.js `exemptions`).
// The sign-in allow list (Cloudflare Access policy of the inbox) follows the ops teams when
// these are set, with the secret ACCESS_API_TOKEN (Access: Apps and Policies Write). With
// Access: Audit Logs Read too, the token counts the account's Access seats for COGS.
const ACCESS_SYNC_VARS = ['ACCESS_ACCOUNT_ID', 'ACCESS_APP_ID', 'ACCESS_POLICY_ID'] as const;
// No-team mode, optional: SIGNIN_DOMAINS, comma-separated mail domains whose people may sign in
// without being on an ops team (their personal view only); the allow list gets them as domains.
const SIGNIN_VARS = ['SIGNIN_DOMAINS'] as const;

// RETIRED_ORIGINS: comma-separated origins the Worker answered on before PUBLIC_ORIGIN; pages
// opened there are redirected, and Graph subscriptions still pointing there are removed.
const MOVE_VARS = ['RETIRED_ORIGINS'] as const;

// Other Slack orgs, optional (src/slackapps.js): SLACK_APPS, a JSON array of their apps, oldest
// first, `[{ "name", "tenants", "clientId", "joinTeams", "admin" }]`, each with the secrets
// SLACK_<NAME>_BOT_TOKEN, SLACK_<NAME>_SIGNING_SECRET and SLACK_<NAME>_CLIENT_SECRET (and
// SLACK_<NAME>_ADMIN_TOKEN, which `cf` checks for where `admin` is true). SLACK_TENANTS:
// the first app's tenants, which it is the app of anyway, unless another app names them.
const SLACK_VARS = ['SLACK_JOIN_TEAMS', 'SLACK_APPS', 'SLACK_TENANTS'] as const;

// The secrets of the other Slack orgs' apps; a SLACK_APPS that is no such list fails the deploy.
const slackAppSecrets = () => otherApps(process.env.SLACK_APPS).flatMap(({ name, admin }) => {
  const s = secretNames(name);
  return [s.botToken, s.signingSecret, s.clientSecret, ...(admin ? [s.adminToken] : [])];
});

// Stats, optional: KLICKHAUS_URL (klickhaus' origin; the header links its opspile.html) and
// KLICKHAUS_TEAMS (comma-separated ops team slugs whose members have klickhaus users). The
// header's Stats entry shows only with both, and only to members of those teams.
const STATS_VARS = ['KLICKHAUS_URL', 'KLICKHAUS_TEAMS'] as const;

// D1_READ_REPLICAS, optional: set (to 1) once the database's read replication is on; the rooms'
// events then carry the primary's bookmark (src/d1session.js).
const D1_VARS = ['D1_READ_REPLICAS'] as const;

// Discord, optional: DISCORD_GUILDS (comma-separated server ids) turns the poller on, with the
// secret DISCORD_BOT_TOKEN. DISCORD_STAFF_ROLES: role ids whose members count as staff;
// DISCORD_HISTORY_DAYS: how far back the first poll reads (default 30); DISCORD_POLL_SECONDS:
// how often it polls (default 60). DISCORD_CLIENT_ID
// and the secret DISCORD_CLIENT_SECRET let people connect their Discord account.
const DISCORD_VARS = [
  'DISCORD_GUILDS', 'DISCORD_STAFF_ROLES', 'DISCORD_HISTORY_DAYS', 'DISCORD_POLL_SECONDS',
  'DISCORD_CLIENT_ID',
] as const;

// The klickhaus export, optional: rows of every message in ClickHouse (src/clickhouse.js). It is
// off unless CLICKHOUSE_URL (the HTTP interface's https origin), CLICKHOUSE_DATABASE,
// CLICKHOUSE_USER and the secret CLICKHOUSE_PASSWORD are set.
const CLICKHOUSE_VARS = ['CLICKHOUSE_URL', 'CLICKHOUSE_DATABASE', 'CLICKHOUSE_USER'] as const;

// The agents' memory, an experiment (src/agent/memorydb.js): another ClickHouse service, which
// every agent writes its transcript and traces to and those with the `memory` tool query. Off
// unless MEMORY_CLICKHOUSE_URL (the HTTP interface's https origin) and the secrets
// MEMORY_CLICKHOUSE_PASSWORD (opspile_writer's) and MEMORY_CLICKHOUSE_TEAM_KEY are set.
const MEMORY_VARS = ['MEMORY_CLICKHOUSE_URL'] as const;

// ClickHouse Cloud's bill in COGS, optional (src/cogs/clickhousecloud.js): the organization, with
// the secrets CLICKHOUSE_CLOUD_KEY_ID and CLICKHOUSE_CLOUD_KEY_SECRET, an API key of it, and
// CLICKHOUSE_CLOUD_SERVICES, opspile's services in it (comma-separated ids; empty: all of them).
const CLICKHOUSE_CLOUD_VARS = ['CLICKHOUSE_CLOUD_ORG', 'CLICKHOUSE_CLOUD_SERVICES'] as const;

// TEAMS_APP_ID: the opspile Teams app's id in the org catalog, which turns the Teams bot on
// (agents' post_message in Teams threads; src/teamsbot.js). TEAMS_BOT_SERVICE_URL: the Bot
// Connector to post through, default the public cloud's.
// WEB_SEARCH_PROVIDER (webiq, ceramic, linkup or exa; default webiq where the secret
// WEBIQ_API_KEY is set, else ceramic) and WEB_SEARCH_GATEWAY (default AGENT_GATEWAY, for all but
// webiq): the agents' web_search (src/agent/websearch.js).
// BROWSER_RUN_ACCOUNT (default: the Worker's account): where the computers' browser runs, with
// BROWSER_RUN_TOKEN (src/agent/browser.js).
// FEEDBACK_REPO (`owner/name`), with the secret FEEDBACK_GITHUB_TOKEN: the repository the
// agents' send_feedback files its issues in (src/agent/feedback.js); off without both.
const AGENT_VARS = [
  'AGENT_MODEL', 'AGENT_CHANNELS', 'QUIET_EXEMPT', 'AGENT_GATEWAY', 'AGENT_REGION',
  'AI_GATEWAY_ACCOUNT', 'AGENT_ANTHROPIC_BETA', 'AGENT_BASE_URL', 'TEAMS_APP_ID', 'TEAMS_BOT_SERVICE_URL',
  'WEB_SEARCH_PROVIDER', 'WEB_SEARCH_GATEWAY', 'FEEDBACK_REPO', 'BROWSER_RUN_ACCOUNT',
] as const;

// Membership requests, optional (the agents' request_membership tool, src/agent/membership.js):
// service bindings to the admins' bots, Workers of the same account, named by
// TEAMS_ADMIN_WORKER (teams-admin-agent, admin-bot on Teams) and SLACK_AUTOMATION_WORKER (the
// slack-automation relay, AEM Ops Automation on Slack); each is bound only where it is named.
// Slack also needs MEMBERSHIP_SLACK_CHANNEL (the channel where requests are posted) and
// MEMBERSHIP_SLACK_BOT (the relay's bot user id, which the post mentions). TEAMS_ADMIN_BOT, the
// name admin-bot is mentioned by (default admin-bot), for unmentioned commands (src/adminreplay.js).
const MEMBERSHIP_VARS = ['MEMBERSHIP_SLACK_CHANNEL', 'MEMBERSHIP_SLACK_BOT', 'TEAMS_ADMIN_BOT'] as const;

// ADOBE_GITHUB_ORGS, optional: comma-separated GitHub logins of Adobe's own organizations. The
// admin team is asked to install the opspile GitHub App on one once enough threads name its
// repositories (src/githubrequests.js); never a customer's or a partner's. Off while empty.
const GITHUB_VARS = ['ADOBE_GITHUB_ORGS'] as const;

// The global fluffyjaws MCP server, optional (src/agent/fluffyjaws.js): FLUFFYJAWS_ISSUER, its
// Okta authorization server; FLUFFYJAWS_CLIENT_ID, opspile's public Okta client there, which a
// member of the admin team signs in with; or FLUFFYJAWS_SERVICE_CLIENT_ID and the secret
// FLUFFYJAWS_SERVICE_SECRET, a FluffyJaws service app, which wins.
const FLUFFYJAWS_VARS = [
  'FLUFFYJAWS_ISSUER', 'FLUFFYJAWS_CLIENT_ID', 'FLUFFYJAWS_SERVICE_CLIENT_ID',
] as const;

// The membership bindings, and SLACK_MCP: the `SlackMcp` entrypoint of the slack-automation
// relay (SLACK_AUTOMATION_WORKER), the global slack_channels MCP server (src/agent/slackmcp.js),
// off for every team and channel until the admin team turns it on.
function membershipBindings() {
  const bound = (binding: string, worker: string | undefined, exportName = 'MembershipRequests') => (
    worker ? { [binding]: bindings.worker({ worker, exportName }) } : {});
  return {
    ...bound('TEAMS_ADMIN', process.env.TEAMS_ADMIN_WORKER),
    ...bound('SLACK_AUTOMATION', process.env.SLACK_AUTOMATION_WORKER),
    ...bound('SLACK_MCP', process.env.SLACK_AUTOMATION_WORKER, 'SlackMcp'),
  };
}

// The customer portal, optional (src/portalsource.js): a service binding to its Worker
// (portal/cloudflare.config.ts, src/portal/worker.js), of the same account, named by
// PORTAL_WORKER (helix-opspile-portal, its `PortalPlatform` entrypoint).
// With it, the inbox posts, reacts and opens channels in the portal; the portal's events reach
// the inbox through the `PortalSource` entrypoint of src/index.js, bound or not.
function portalBinding() {
  const worker = process.env.PORTAL_WORKER;
  return worker ? { PORTAL: bindings.worker({ worker, exportName: 'PortalPlatform' }) } : {};
}

const SECRETS = [
  'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'MS_CLIENT_SECRET', 'DIAG_TOKEN', 'GRAPH_CLIENT_STATE',
  // Posting as the user: the Slack app's client secret, and the key that encrypts tokens.
  'SLACK_CLIENT_SECRET', 'TOKEN_KEY',
  // Thread agents: the Amazon Bedrock API key, and (AI_GATEWAY_TOKEN_REQUIRED=1) a token for
  // an authenticated AI Gateway. Required only where agents are on.
  ...(process.env.AGENT_MODEL ? ['BEDROCK_API_KEY'] : []),
  // The computers' browser (src/agent/browser.js, Browser Run over CDP): an account API token
  // with Browser Run Write only. Required only where agents are on.
  ...(process.env.AGENT_MODEL ? ['BROWSER_RUN_TOKEN'] : []),
  ...(process.env.AGENT_MODEL && process.env.AI_GATEWAY_TOKEN_REQUIRED ? ['AI_GATEWAY_TOKEN'] : []),
  // Slack: an org admin's token, which adds a colleague mentioned to the channel's workspace
  // when they are not in it (src/invite.js). Optional; SLACK_ADMIN_TOKEN_REQUIRED=1 at deploy
  // has `cf` check it exists.
  ...(process.env.SLACK_ADMIN_TOKEN_REQUIRED ? ['SLACK_ADMIN_TOKEN'] : []),
  // The other Slack orgs' apps (SLACK_APPS, above).
  ...slackAppSecrets(),
  // The agents' web_search on Microsoft Web IQ (src/agent/websearch.js). Optional: a repository
  // secret, which the deploy uploads with the version (.github/workflows/ci.yml); declared
  // where it is set at deploy, or WEB_SEARCH_PROVIDER=webiq has `cf` check it exists.
  ...(process.env.WEBIQ_API_KEY || process.env.WEB_SEARCH_PROVIDER === 'webiq'
    ? ['WEBIQ_API_KEY'] : []),
  // The agents' feedback (send_feedback): a fine-grained token with Issues: read and write on
  // FEEDBACK_REPO. A repository secret, uploaded with the version like WEBIQ_API_KEY; declared
  // where FEEDBACK_REPO is set.
  ...(process.env.FEEDBACK_REPO ? ['FEEDBACK_GITHUB_TOKEN'] : []),
  // Access sync: required only where it is configured.
  ...(process.env.ACCESS_APP_ID ? ['ACCESS_API_TOKEN'] : []),
  // Discord: the bot's token where the poller is on, the app's secret where people connect.
  ...(process.env.DISCORD_GUILDS ? ['DISCORD_BOT_TOKEN'] : []),
  ...(process.env.DISCORD_CLIENT_ID ? ['DISCORD_CLIENT_SECRET'] : []),
  // The klickhaus export's ClickHouse password, where it is on.
  ...(process.env.CLICKHOUSE_URL ? ['CLICKHOUSE_PASSWORD'] : []),
  // The memory experiment's writer password and team key, where it is on. Repository secrets,
  // uploaded with the version like WEBIQ_API_KEY.
  ...(process.env.MEMORY_CLICKHOUSE_URL
    ? ['MEMORY_CLICKHOUSE_PASSWORD', 'MEMORY_CLICKHOUSE_TEAM_KEY'] : []),
  // ClickHouse Cloud's API key, for its bill in COGS, where the organization is set. Repository
  // secrets, uploaded with the version as above.
  ...(process.env.CLICKHOUSE_CLOUD_ORG
    ? ['CLICKHOUSE_CLOUD_KEY_ID', 'CLICKHOUSE_CLOUD_KEY_SECRET'] : []),
  // Talk's xAI key (src/talk.js), optional: a repository secret, uploaded with the version
  // like WEBIQ_API_KEY; declared where it is set at deploy.
  ...(process.env.XAI_API_KEY ? ['XAI_API_KEY'] : []),
  // The FluffyJaws service app's client secret, where one is configured.
  ...(process.env.FLUFFYJAWS_SERVICE_CLIENT_ID ? ['FLUFFYJAWS_SERVICE_SECRET'] : []),
];

/** Per-environment resource names; `cf deploy` creates them if they are missing. */
function resources(mode: string | undefined) {
  const suffix = mode === 'prod' ? '' : `-${mode || 'dev'}`;
  return {
    // Opt-in; keep the namespace id operator-configured, not in this public checkout.
    ...(process.env.LEASE_RATE_NAMESPACE ? {
      LEASE_LIMIT: bindings.rateLimit({
        namespace: process.env.LEASE_RATE_NAMESPACE, simple: { limit: 12, period: 60 },
      }),
    } : {}),
    // The unfurlers' public previews (src/card.js), per address; opt-in in the same way.
    ...(process.env.PREVIEW_RATE_NAMESPACE ? {
      PREVIEW_LIMIT: bindings.rateLimit({
        namespace: process.env.PREVIEW_RATE_NAMESPACE, simple: { limit: 60, period: 60 },
      }),
    } : {}),
    // The device sign-in of MCP clients (src/oauth.js), opt-in the same way: the codes one person
    // types and the sign-ins one address starts, a minute. Off without it: codes could be guessed.
    ...(process.env.DEVICE_RATE_NAMESPACE ? {
      DEVICE_LIMIT: bindings.rateLimit({
        namespace: process.env.DEVICE_RATE_NAMESPACE, simple: { limit: 10, period: 60 },
      }),
    } : {}),
    RAW: bindings.r2({ name: `helix-opspile-raw${suffix}` }),
    CHANNELS: bindings.r2({ name: `helix-opspile-channels${suffix}` }),
    // Copies of the files attached to messages, for agents' computers (src/threadfiles.js).
    // Its lifecycle rule deletes them after 30 days; `cf deploy` does not set it: see README.
    FILES: bindings.r2({ name: `helix-opspile-files${suffix}` }),
    // The images of the agents' computers on the SLICC kernel (src/agent/image.js), which
    // `npm run computer:images` uploads after a deploy made the bucket.
    IMAGES: bindings.r2({ name: `helix-opspile-images${suffix}` }),
    NORMALIZE: bindings.queue({ name: `helix-opspile-normalize${suffix}` }),
    // The topic map's jobs (src/topicrebuild.js): a Rebuild's build and reconcile, and each map's
    // split, one at a time, each alone in its invocation (the build holds some 80 MB of 128).
    TOPICS: bindings.queue({ name: `helix-opspile-topics${suffix}` }),
    DB: bindings.d1({ name: `helix-opspile${suffix}` }),
    // Signals (src/signals.js): the teams' and customers' alert channels and feeds, apart from
    // the inbox's database (signals/migrations, applied by CI after the deploy creates it).
    SIGNALS: bindings.d1({ name: `helix-opspile-signals${suffix}` }),
    // Workers AI: Clef (thread labels) and Clairic (facts), and the agents' web_search (Web
    // Search API, through AI Gateway).
    AI: bindings.ai(),
    // Root messages, for re-threading. Created by hand (768 dimensions, cosine, metadata
    // indexes on `channel` and `at`); see README.
    VECTORS: bindings.vectorize({ name: `helix-opspile-roots${suffix}` }),
    // Every message a person posted in a channel thread, and every such thread as a whole
    // (src/vectors.js). Created by hand (768 dimensions, cosine, metadata indexes); see README.
    CONTENT: bindings.vectorize({ name: `helix-opspile-content${suffix}` }),
    // Full-text search: one item per message of a channel thread (src/fulltext.js), in an AI
    // Search instance with built-in storage. Created by hand (hybrid, custom metadata); see
    // README. AI Search does not run locally.
    SEARCH: bindings.aiSearch({ name: `helix-opspile-messages${suffix}`, dev: { remote: true } }),
    // Pile 3: one knowledge-base repo per org and per team (#12). Artifacts creates the
    // namespace with its first repo.
    ARTIFACTS: bindings.artifacts({ namespace: `helix-opspile${suffix}` }),
    // COGS (src/cogs/): what the Worker uses, counted where it happens, per customer and team.
    USAGE: bindings.analyticsEngineDataset({ name: `helix-opspile-usage${suffix}` }),
    // Cloudflare's analytics of the account, read by the COGS rollup without an API token.
    ANALYTICS: bindings.analytics(),
  };
}

/**
 * The names of the resources the COGS rollup asks Cloudflare's analytics about (names, not
 * ids): the Worker's script, its Analytics Engine dataset, buckets, indexes and Artifacts namespace.
 */
function cogsResources(mode: string | undefined, worker: string) {
  const suffix = mode === 'prod' ? '' : `-${mode || 'dev'}`;
  return JSON.stringify({
    worker,
    dataset: `helix-opspile-usage${suffix}`,
    artifacts: `helix-opspile${suffix}`,
    buckets: ['raw', 'channels', 'files', 'images'].map((b) => `helix-opspile-${b}${suffix}`),
    indexes: ['roots', 'content'].map((i) => `helix-opspile-${i}${suffix}`),
  });
}

function consumers(mode: string | undefined) {
  const suffix = mode === 'prod' ? '' : `-${mode}`;
  return [
    triggers.queue({
      name: `helix-opspile-normalize${suffix}`,
      maxBatchSize: 20,
      maxBatchTimeout: 5,
      // A backlog (an alert storm, an import) is worked off a few batches at a time: every job
      // writes to D1, and many at once overload it (docs/STATE-MACHINES.md, "Job pipeline").
      maxConcurrency: 5,
      maxRetries: 5,
      deadLetterQueue: `helix-opspile-normalize-dlq${suffix}`,
    }),
    // One message a batch and one batch at a time: a topic map's build shares its invocation,
    // and its isolate's 128 MB, with no other job of the queue. A job delivered again goes on
    // from its Rebuild's row (src/topicrebuild.js runRebuild); one that ran out of retries is
    // ended by the cron (endStaleRebuilds).
    triggers.queue({
      name: `helix-opspile-topics${suffix}`,
      maxBatchSize: 1,
      maxBatchTimeout: 1,
      maxConcurrency: 1,
      maxRetries: 3,
      retryDelay: 60,
    }),
  ];
}

function vars(deployed: boolean) {
  const missing = VARS.filter((name) => !process.env[name]);
  if (deployed && missing.length) {
    throw new Error(`export ${missing.join(', ')} before deploying (see README "Bindings")`);
  }
  // The gateway lives in the Worker's own account unless AI_GATEWAY_ACCOUNT says otherwise.
  const values: Record<string, string | undefined> = {
    ...process.env,
    AI_GATEWAY_ACCOUNT: process.env.AI_GATEWAY_ACCOUNT
      || (process.env.AGENT_MODEL ? process.env.CLOUDFLARE_ACCOUNT_ID : undefined),
    // The computers' browser (src/agent/browser.js) runs in the Worker's account too.
    BROWSER_RUN_ACCOUNT: process.env.BROWSER_RUN_ACCOUNT
      || (process.env.AGENT_MODEL ? process.env.CLOUDFLARE_ACCOUNT_ID : undefined),
  };
  return Object.fromEntries(
    [...VARS, ...AGENT_VARS, ...ACCESS_SYNC_VARS, ...SIGNIN_VARS, ...MOVE_VARS, ...SLACK_VARS,
      ...DISCORD_VARS, ...CLICKHOUSE_VARS, ...MEMORY_VARS, ...CLICKHOUSE_CLOUD_VARS,
      ...STATS_VARS, ...MEMBERSHIP_VARS, ...FLUFFYJAWS_VARS,
      ...D1_VARS, ...GITHUB_VARS]
      .filter((name) => values[name])
      .map((name) => [name, bindings.text(values[name] as string)]),
  );
}

// WORKER_DOMAINS: comma-separated custom domains for the deployed Worker (its zone must be in
// the account). The workers.dev address stays on beside them.
const domains = () => String(process.env.WORKER_DOMAINS || '').split(',')
  .map((d) => d.trim()).filter(Boolean);

export default defineConfig(({ mode }) => {
  const deployed = Boolean(mode && NAMES[mode]);
  const name = deployed ? NAMES[mode as string] : 'helix-opspile';
  return {
    worker: {
      name,
      compatibilityDate: '2026-10-01',
      entrypoint: 'src/index.js',
      previewUrls: false,
      workersDev: true,
      ...(deployed && domains().length ? { domains: domains() } : {}),
      // Workers Logs; logs carry event metadata only, never message content.
      observability: { enabled: true },
      // CPU per invocation, the Paid plan's most (default 30 s): every invocation, the queue's
      // consumers and the cron's runs too. A topic map's build takes some 15 s of CPU and its
      // reconcile a few more (src/topicrebuild.js), and a cron run (all its slot's jobs) up to 10 s
      // besides; at 30 s the first Rebuild's job was killed after its reconcile (exceededCpu).
      limits: { cpuMs: 300_000 },
      // Pi (thread agents) and isomorphic-git use Node's Buffer and friends.
      compatibilityFlags: ['nodejs_compat'],
      // Renews the Graph subscription, which lives at most 60 minutes (#5), and creates
      // missing team knowledge bases (#12).
      exports: {
        TeamRoom: workerExports.durableObject({ storage: 'sqlite' }),
        ThreadAgent: workerExports.durableObject({ storage: 'sqlite' }),
        DiscordPoller: workerExports.durableObject({ storage: 'sqlite' }),
        // The browser boxes of the first global browser server, replaced by Cloudflare's
        // hosted Browser Run MCP server: the class is gone, so is its namespace.
        BrowserBox: workerExports.durableObject({ state: 'deleted' }),
      },
      triggers: deployed
        // Every five minutes: each tick runs its slot's jobs (src/schedule.js), so that they do not
        // all start at once, as the twenty-minute trigger's did.
        ? [triggers.scheduled({ schedule: '*/5 * * * *' }), ...consumers(mode)]
        : [],
      env: {
        ...vars(deployed),
        ...resources(mode),
        ...membershipBindings(),
        ...portalBinding(),
        COGS_RESOURCES: bindings.text(cogsResources(mode, name)),
        // One Durable Object per ops team: live read state (#7).
        ROOMS: bindings.durableObject({ worker: name, exportName: 'TeamRoom' }),
        // One Durable Object per inbox entry: its thread agent.
        AGENTS: bindings.durableObject({ worker: name, exportName: 'ThreadAgent' }),
        // The Discord poller: one object reads the servers' new messages every minute.
        DISCORD: bindings.durableObject({ worker: name, exportName: 'DiscordPoller' }),
        // Dynamic Workers: the shells of the agents' computers (the `computer` tool).
        LOADER: bindings.workerLoader(),
        // The renderer Worker (graphviz/cloudflare.config.ts, src/graphviz/worker.js): Graphviz
        // on the server, for the diagrams of the knowledge bases (src/diagrams.js). Deployed
        // first; without it (cf dev), those do without.
        ...(deployed ? {
          GRAPHVIZ: bindings.worker({ worker: `helix-opspile-graphviz${mode === 'prod' ? '' : `-${mode}`}`, exportName: 'Graphviz' }),
        } : {}),
        ...Object.fromEntries(SECRETS.map((name) => [name, bindings.secret()])),
      },
    },
  };
});
