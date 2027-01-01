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

import {
  legacy as legacyAddress, pageOf, TALK_PATH, talkHref,
} from './address.js';
import { leaseUpgrade } from './leaseroute.js';
import { followed, Meter } from './cogs/meter.js';
import { rollupCogs } from './cogs/rollup.js';
import { syncAccessQuietly } from './accesssync.js';
import { clientDocumentResponse, keepOAuthAlive } from './agent/mcpoauth.js';
import { refreshMirrors } from './agent/repos.js';
import { sweepFeedback } from './agent/feedback.js';
import { agentStub } from './agent/stub.js';
import { pollWatches } from './watches.js';
import { api, signedIn } from './api.js';
import { syncInstalledBots } from './bots.js';
import { settleOwnBots } from './ourbots.js';
import { listDead, pruneDead, redrive } from './deadjobs.js';
import { sweepLabels } from './label.js';
import { queueTopicBackfills } from './topicbackfill.js';
import { sweepRethreads } from './rethread.js';
import { diagSlack, diagTeams } from './diag.js';
import { discordEnabled } from './discord.js';
import { runDreams } from './dreams.js';
import { keepExperimentStates } from './experimentstates.js';
import { json, text } from './http.js';
import {
  cardResponse, PREVIEW_PATH, teamsPreview, unfurlerPreview,
} from './card.js';
import { CARD_CSS } from './cardstyle.js';
import { ICONS } from './icons.js';
import { SOUNDS } from './sound.js';
import { pwa } from './pwa.js';
import { ensureTeamKnowledgeBases } from './kb.js';
import { countEntries } from './kbadmin.js';
import { syncConcepts } from './kbindex.js';
import { syncCatalogs } from './catalogsync.js';
import { confirmFollowedDrafts } from './topicconfirm.js';
import { syncOrgStacks } from './orgstacks.js';
import { inboxCall, mcp } from './mcp.js';
import { refreshGlobalTools } from './mcpadmin.js';
import { oauth, pruneOauth } from './oauth.js';
import { consume } from './normalizer.js';
import {
  fmcScript, fromPreview, highlightScript, threeScript,
} from './page.js';
import {
  ADMIN_PAGE, COGS_PAGE, CONSENT_HEAD, EXPERIMENTS_PAGE, INBOX_PAGE, PORTAL_ADMIN_PAGE, TOPICS_PAGE,
} from './pages.js';
import { slackEvents } from './slack.js';
import { joinPublicChannels } from './autojoin.js';
import { sweepChannels } from './channelsweep.js';
import { syncFollowRules } from './followrules.js';
import { ensureSubscription } from './subscription.js';
import { moved } from './moved.js';
import { classifyChannels } from './suggest.js';
import { sweepPartners } from './orgpartners.js';
import { refreshDomainCounts } from './partners.js';
import { refreshProfiles } from './profilerefresh.js';
import { syncGithubRequests } from './githubrequests.js';
import { sweepClaims } from './requests.js';
import { sweepMemberClaims } from './memberrequests.js';
import { teamsNotify } from './teams.js';
import { teamsBot } from './teamsbot.js';
import { sweepVectors } from './vectors.js';
import { sweepMentionModel } from './mentionmodels.js';
import { sweepFollowModel } from './followmodels.js';
import { sweepFollowCounts } from './followcounts.js';
import { sweepTopicMap } from './topicmap.js';
import { proposeTopics } from './topicdrafts.js';
import { decideTeams } from './topicteams.js';
import { runReviews } from './topicreviews.js';
import { runDecisions } from './topicdecisions.js';
import { consumeTopics, endStaleRebuilds, reconcileThenSplit } from './topicrebuild.js';
import { sweepSearchNames } from './searchnames.js';
import { sweepPasts } from './experimentpast.js';
import { sweepTrends } from './trends.js';
import { sweepPreviews } from './previews.js';
import { sweepExports } from './clickhouse.js';
import { sweepHunches } from './hunches.js';
import { pollSignals } from './signals.js';
import { syncSignalRefs } from './signalrefs.js';
import { reconcileMonitors } from './signalmonitors.js';
import { pruneRankEvents } from './rankevents.js';
import { pruneDraftUndo } from './draftevents.js';
import { sweepBackfills } from './backfill.js';
import { pruneExpertEvents } from './expertevents.js';
import { prunePostKeys } from './postkeys.js';
import { pruneTranslations } from './translate.js';
import { due, inTurn } from './schedule.js';
import { overloadWatch } from './d1pace.js';

/** The pages by what src/address.js `pageOf` says an address is. */
const PAGES = {
  inbox: INBOX_PAGE,
  admin: ADMIN_PAGE,
  cogs: COGS_PAGE,
  experiments: EXPERIMENTS_PAGE,
  topics: TOPICS_PAGE,
  portal: PORTAL_ADMIN_PAGE,
};

/** The one Discord poller object (src/poller.js). */
const poller = (env) => env.DISCORD.get(env.DISCORD.idFromName('poller'));

function authorizedDiag(request, env) {
  return Boolean(env.DIAG_TOKEN) && request.headers.get('x-opspile-diag') === env.DIAG_TOKEN;
}

/** The favicon, the touch icon and the notifications' sound, decoded once per isolate. */
const ASSETS = { ...ICONS, ...SOUNDS };
const iconBytes = new Map();
function icon(pathname) {
  const entry = ASSETS[pathname];
  if (!entry) {
    return null;
  }
  if (!iconBytes.has(pathname)) {
    iconBytes.set(pathname, Uint8Array.from(atob(entry.base64), (c) => c.charCodeAt(0)));
  }
  return new Response(iconBytes.get(pathname), {
    headers: { 'content-type': entry.type, 'cache-control': 'public, max-age=86400' },
  });
}

/**
 * The cron's jobs, by their names in src/schedule.js, each a function that starts it and logs
 * what it did; when each runs is the schedule's.
 */
function cronJobs(controller, env) {
  const now = controller.scheduledTime || Date.now();
  return {
    // The GitHub items thread agents watch (src/agent/watches.js).
    watches: () => pollWatches(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', watches: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', watches: 'error', error: e.message }))),
    // The search box's names (src/searchnames.js), once they are an hour old: two scans of D1, some
    // ten seconds apart.
    // The page reads them from R2, so that typing a name in the search asks D1 nothing.
    searchNames: () => sweepSearchNames(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', searchNames: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', searchNames: 'error', error: e.message }))),
    // The experiments against their past (src/experimentpast.js), once it is an hour old, while
    // a window is open and an hour after: every team's agents' memory, in pages, and three
    // reads of D1, for the dashboard.
    pasts: () => sweepPasts(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', pasts: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', pasts: 'error', error: e.message }))),
    // What the days cost so far, for the COGS dashboard (src/cogs/rollup.js).
    cogs: () => rollupCogs(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', cogs: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', cogs: 'error', error: e.message }))),
    subscription: () => ensureSubscription(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', cron: controller.cron, ...r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', error: e.message }))),
    kbTeams: () => ensureTeamKnowledgeBases(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', kb: 'teams', ...r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', kb: 'teams', error: e.message }))),
    kbEntries: () => countEntries(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', kb: 'entries', ...r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', kb: 'entries', error: e.message }))),
    // The knowledge bases' concepts the inbox's search has not read yet, and their vectors.
    kbSearch: () => syncConcepts(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', kb: 'search', ...r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', kb: 'search', error: e.message }))),
    // Compile before reconciling explicit monitors. A failed scan is never an empty KB.
    kbSignalRefs: () => syncSignalRefs(env)
      .then(async (r) => {
        const monitors = await reconcileMonitors(env);
        console.log(JSON.stringify({
          route: 'cron', kb: 'signalRefs', ...r, monitors,
        }));
      })
      .catch((e) => console.error(JSON.stringify({ route: 'cron', kb: 'signalRefs', error: e.message }))),
    // The customers' stack drawings the inbox's list by customer has not read yet.
    kbStacks: () => syncOrgStacks(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', kb: 'stacks', ...r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', kb: 'stacks', error: e.message }))),
    // The teams' catalogs of products whose knowledge base moved on without a compile.
    kbCatalog: () => syncCatalogs(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', kb: 'catalog', ...r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', kb: 'catalog', error: e.message }))),
    // The topic map's candidates named, checked and written as drafts, and the stale drafts
    // removed (src/topicdrafts.js).
    kbTopics: () => proposeTopics(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', kb: 'topics', ...r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', kb: 'topics', error: e.message }))),
    // The drafts the cron wrote, reviewed by their knowledge base's agent (src/topicreviews.js).
    // Its turns and the confirmations' count twenty-minute periods of the scheduled time, which
    // the slot's five minutes do not move to another (src/schedule.js).
    kbReviews: () => runReviews(env, now)
      .then((r) => console.log(JSON.stringify({ route: 'cron', kb: 'reviews', ...r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', kb: 'reviews', error: e.message }))),
    // The Topics page's proposals, each prepared by its knowledge base's agent for a person to
    // apply or dismiss (src/topicdecisions.js).
    kbDecisions: () => runDecisions(env, now)
      .then((r) => console.log(JSON.stringify({ route: 'cron', kb: 'decisions', ...r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', kb: 'decisions', error: e.message }))),
    // Which team's knowledge base Clef puts the topics in (src/topicteams.js).
    kbTopicTeams: () => decideTeams(env, { now: new Date(now) })
      .then((r) => console.log(JSON.stringify({ route: 'cron', kb: 'topicTeams', ...r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', kb: 'topicTeams', error: e.message }))),
    // The draft topics somebody follows whose confirmation was not written (src/topicconfirm.js).
    kbConfirm: () => confirmFollowedDrafts(env, { now })
      .then((r) => console.log(JSON.stringify({ route: 'cron', kb: 'confirm', ...r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', kb: 'confirm', error: e.message }))),
    // The sign-in allow list follows the teams, in case a change in D1 bypassed the admin pages.
    accessSync: () => syncAccessQuietly(env, 'cron'),
    mirrors: () => refreshMirrors(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', mirrors: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', mirrors: 'error', error: e.message }))),
    bots: () => syncInstalledBots(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', bots: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', bots: 'error', error: e.message }))),
    // The opspile app's own accounts, which are Adobe's without an admin saying so.
    ownBots: () => settleOwnBots(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', ownBots: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', ownBots: 'error', error: e.message }))),
    // The poller's own alarm keeps it polling; this starts it, and restarts a stopped one.
    discord: async () => {
      if (env.DISCORD && discordEnabled(env)) {
        await poller(env).fetch('https://poller/ensure').then((r) => r.json())
          .then((r) => console.log(JSON.stringify({ route: 'cron', discord: r.state })))
          .catch((e) => console.error(JSON.stringify({ route: 'cron', discord: 'error', error: e.message })));
      }
    },
    // OAuth grants of the agents' MCP servers that nobody used for a week: refreshed, so that
    // refresh tokens that expire unused stay alive.
    mcpOauth: () => keepOAuthAlive(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', mcpOauth: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', mcpOauth: 'error', error: e.message }))),
    // Customers quiet for eight hours consolidate their knowledge base, in the dream experiment.
    dreams: () => runDreams(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', dreams: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', dreams: 'error', error: e.message }))),
    // How the arms of the experiments that keep it stand, once an hour (src/experimentstates.js).
    experimentStates: () => keepExperimentStates(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', experimentStates: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', experimentStates: 'error', error: e.message }))),
    mcpGlobals: () => refreshGlobalTools(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', mcpGlobals: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', mcpGlobals: 'error', error: e.message }))),
    suggest: () => classifyChannels(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', suggest: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', suggest: 'error', error: e.message }))),
    // The org/domain counts cold inboxes read instead of grouping the entire message index.
    domainCounts: () => refreshDomainCounts(env)
      .then((built) => {
        if (built) {
          console.log(JSON.stringify({ route: 'cron', domainCounts: 'refreshed' }));
        }
      })
      .catch((e) => console.error(JSON.stringify({ route: 'cron', domainCounts: 'error', error: e.message }))),
    // Which customers each partner works for: candidates, Clef on a few (src/orgpartners.js), once
    // the list kept is an hour old. Its scans of D1 are spread over a minute or so.
    partners: () => sweepPartners(env, now)
      .then((r) => console.log(JSON.stringify({ route: 'cron', partners: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', partners: 'error', error: e.message }))),
    // The teams' and customers' overviews that are due, counted again and stored for their pages
    // (src/profilerefresh.js), spread over the tick and done before the next one; the partner
    // pairs' run keeps the admin team's list itself.
    profiles: () => refreshProfiles(env, { tick: now })
      .then((r) => console.log(JSON.stringify({ route: 'cron', profiles: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', profiles: 'error', error: e.message }))),
    // Adobe's GitHub organizations that threads name and the GitHub App does not read: a request
    // to the admin team each, closed once an installation there is allowed (src/githubrequests.js).
    githubRequests: () => syncGithubRequests(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', githubRequests: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', githubRequests: 'error', error: e.message }))),
    // Channel and membership requests claimed by a confirm that died half way, settled by what
    // happened (docs/models/ClaimThenAct.tla).
    claims: () => Promise.all([sweepClaims(env), sweepMemberClaims(env)])
      .then(([channels, members]) => console.log(JSON.stringify({ route: 'cron', claims: { channels, members } })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', claims: 'error', error: e.message }))),
    oauth: () => pruneOauth(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', oauth: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', oauth: 'error', error: e.message }))),
    slackJoin: () => joinPublicChannels(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', slackJoin: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', slackJoin: 'error', error: e.message }))),
    // The follow rules' shares (src/followrules.js), for the channels seen or renamed since.
    followRules: () => syncFollowRules(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', followRules: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', followRules: 'error', error: e.message }))),
    // Channels looked up a week ago, again: archived ones get no messages to say so.
    channels: () => sweepChannels(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', channels: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', channels: 'error', error: e.message }))),
    rethreads: () => sweepRethreads(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', rethreads: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', rethreads: 'error', error: e.message }))),
    labels: () => sweepLabels(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', labels: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', labels: 'error', error: e.message }))),
    // The topics' answers older threads lack (src/topicbackfill.js), a few a run, spaced out.
    topicBackfill: () => queueTopicBackfills(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', topicBackfill: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', topicBackfill: 'error', error: e.message }))),
    deadJobs: () => pruneDead(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', deadJobs: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', deadJobs: 'error', error: e.message }))),
    vectors: () => sweepVectors(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', vectors: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', vectors: 'error', error: e.message }))),
    // The expert finder's mention model (src/mentionmodels.js), once it is a day old.
    mentionModel: () => sweepMentionModel(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', mentionModel: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', mentionModel: 'error', error: e.message }))),
    // The follow suggestions' model (src/followmodels.js), once it is a day old.
    followModel: () => sweepFollowModel(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', followModel: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', followModel: 'error', error: e.message }))),
    // What each followed technology and area catches, once a day, and the teams told when that
    // moved or the target is gone (src/followcounts.js).
    followCounts: () => sweepFollowCounts(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', followCounts: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', followCounts: 'error', error: e.message }))),
    // The Topics page's map (src/topicmap.js), once the newest reconciled one is a week old,
    // reconciled with the topic files (src/topicdrafts.js) when it takes its turn, and split
    // (src/topicsplit.js) by a queue job of its own (src/topicrebuild.js): a Rebuild's reconcile
    // starts the week again.
    topicMap: () => sweepTopicMap(env, new Date(), { after: reconcileThenSplit })
      .then((r) => console.log(JSON.stringify({ route: 'cron', topicMap: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', topicMap: 'error', error: e.message }))),
    // The Rebuilds whose job died, ended as such, and the topic maps' turns whose run died
    // without a reconcile given back (src/topicrebuild.js).
    topicRebuilds: () => endStaleRebuilds(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', topicRebuilds: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', topicRebuilds: 'error', error: e.message }))),
    // The Topics page's trends (src/trends.js): the topics of the threads the newest topic map
    // does not have.
    trends: () => sweepTrends(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', trends: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', trends: 'error', error: e.message }))),
    previews: () => sweepPreviews(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', previews: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', previews: 'error', error: e.message }))),
    backfills: () => sweepBackfills(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', backfills: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', backfills: 'error', error: e.message }))),
    draftUndo: () => pruneDraftUndo(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', draftUndo: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', draftUndo: 'error', error: e.message }))),
    rankEvents: () => pruneRankEvents(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', rankEvents: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', rankEvents: 'error', error: e.message }))),
    postKeys: () => prunePostKeys(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', postKeys: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', postKeys: 'error', error: e.message }))),
    translations: () => pruneTranslations(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', translations: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', translations: 'error', error: e.message }))),
    expertEvents: () => pruneExpertEvents(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', expertEvents: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', expertEvents: 'error', error: e.message }))),
    // The agents' feedback that GitHub did not take when they gave it (src/agent/feedback.js).
    feedback: () => sweepFeedback(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', feedback: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', feedback: 'error', error: e.message }))),
    // The teams' and customers' signal sources that are due (src/signals.js): their alert
    // channels' new messages, their Statuspages and feeds.
    signals: () => pollSignals(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', signals: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', signals: 'error', error: e.message }))),
    // Hunch Engineering (src/hunches.js): several customers' threads about one problem, at most
    // once an hour, one run at a time.
    hunches: () => sweepHunches(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', hunches: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', hunches: 'error', error: e.message }))),
    // The klickhaus export (CLICKHOUSE_*): the threads that changed since, and the backfill.
    exports: () => sweepExports(env)
      .then((r) => console.log(JSON.stringify({ route: 'cron', exports: r })))
      .catch((e) => console.error(JSON.stringify({ route: 'cron', exports: 'error', error: e.message }))),
  };
}

/** The Worker's handlers, with `env` counted for COGS (the default export, below). */
const handlers = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname.startsWith('/lease/')) {
      return leaseUpgrade(request, env);
    }
    const redirect = moved(request, env, url);
    if (redirect) {
      return redirect;
    }

    if (request.method === 'POST' && pathname === '/slack/events') {
      return slackEvents(request, env, ctx, '', { cardCss: CARD_CSS });
    }
    if (request.method === 'POST' && pathname.startsWith('/slack/events/')) {
      // Another Slack org's app (src/slackapps.js): its events, verified with its own secret.
      return slackEvents(request, env, ctx, pathname.slice('/slack/events/'.length), { cardCss: CARD_CSS });
    }
    // A thread's link preview card (src/card.js): public, outside Access; its token says which.
    if (pathname.startsWith('/card/')) {
      return await cardResponse(request, env, url, CARD_CSS, {
        waitUntil: ctx && ((p) => ctx.waitUntil(p)),
      }) || text('not found\n', 404);
    }
    // A page's preview for the unfurlers known by their user agent (src/card.js), whom a redirect
    // rule of the zone sends here: public, outside Access, and nothing but previews.
    if (pathname.startsWith(PREVIEW_PATH)) {
      return unfurlerPreview(request, env, url);
    }
    if (request.method === 'POST' && (pathname === '/teams/notify' || pathname === '/teams/lifecycle')) {
      return teamsNotify(request, url, env, ctx);
    }
    if (request.method === 'POST' && pathname === '/teams/bot') {
      // The opspile bot's messaging endpoint (src/teamsbot.js): notification-only.
      return teamsBot();
    }
    if (pathname === '/diag/teams') {
      if (!authorizedDiag(request, env)) {
        return text('forbidden\n', 403);
      }
      try {
        return json(await diagTeams(url, env));
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }
    if (pathname === '/diag/slack') {
      // The Slack apps, one per Slack org (src/slackapps.js): what each is set up with.
      if (!authorizedDiag(request, env)) {
        return text('forbidden\n', 403);
      }
      return json(await diagSlack(env));
    }
    if (pathname === '/diag/dead') {
      // The queue jobs that used up their retries: GET lists them; POST `{ ids? }` sends them
      // out again, those of `ids` or the oldest.
      if (!authorizedDiag(request, env)) {
        return text('forbidden\n', 403);
      }
      if (request.method === 'POST') {
        const { ids = null } = await request.json().catch(() => ({}));
        return json(await redrive(env, { ids }));
      }
      return json(await listDead(env));
    }
    if (pathname === '/diag/discord') {
      // The Discord poller: GET says how the last poll went; POST polls now (and reads the
      // last day again for edits, deletions and reactions).
      if (!authorizedDiag(request, env) || !env.DISCORD) {
        return text('forbidden\n', 403);
      }
      return poller(env).fetch(`https://poller/${request.method === 'POST' ? 'poll' : 'status'}`);
    }
    if (pathname === '/diag/agent') {
      // One agent, by its name (an inbox entry key, or kb:<team>:<org>): GET says what it is
      // doing; POST `deliver` tells it about new messages, POST `{ text }` seeds it.
      if (!authorizedDiag(request, env) || !env.AGENTS || !url.searchParams.get('name')) {
        return text('forbidden\n', 403);
      }
      try {
        const agent = await agentStub(env, url.searchParams.get('name'));
        if (request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          return json(body.text ? await agent.seed({ by: 'diag', text: String(body.text) })
            : await agent.deliver());
        }
        return json(await agent.status());
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }
    if (pathname === '/mcp') {
      return mcp(request, env);
    }
    // opspile's client ID metadata document, for the authorization servers of the agents' MCP
    // servers: public, they fetch it.
    const clientDocument = clientDocumentResponse(request, env, url);
    if (clientDocument) {
      return clientDocument;
    }
    // OAuth for MCP clients: discovery, registration and tokens are public; the consent page
    // is under /api, behind Access.
    const oauthResponse = await oauth(request, env, url, {
      head: CONSENT_HEAD,
      who: (r) => signedIn(r, env),
    });
    if (oauthResponse) {
      return oauthResponse;
    }
    // The pages' addresses from before (src/address.js): all of a page in its query, and
    // Teams and Customers at /inbox/admin, the knowledge-base editor that was at /inbox/kb.
    // Moved for good, but not cached: a fix of where one goes takes at once.
    const before = (pathname === '/inbox' || pathname.startsWith('/inbox/'))
      && legacyAddress(`${pathname}${url.search}`);
    if (before) {
      return new Response(null, {
        status: 301, headers: { location: before, 'cache-control': 'no-store' },
      });
    }
    // The Spectrum 2 preview's addresses, from before it was every page's look.
    const preview = fromPreview(pathname, url.search);
    if (preview) {
      return Response.redirect(new URL(legacyAddress(preview) || preview, url.origin).href, 301);
    }
    // The pages, under /inbox, so the same Access application covers them (the API checks who
    // sees what): the inbox (your view, a team's, a thread in them), Teams and Customers (with
    // their agents), the customer portal's apps and organizations and what the inbox costs (the
    // admin team's), and the topic map.
    const served = PAGES[pageOf(pathname)];
    // Teams' link preview service, which the Access application lets through by its addresses:
    // a thread's brief card in Open Graph tags (src/card.js), not the page.
    const previewed = served && await teamsPreview(request, env, url);
    if (previewed) {
      return previewed;
    }
    if (served) {
      return new Response(served, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
      });
    }
    // The inbox's code highlighter, which it imports with the first code block it shows.
    const highlighter = highlightScript(request, pathname);
    if (highlighter) {
      return highlighter;
    }
    // The stack drawing's renderer, which it imports with the first stack it shows.
    const fmc = fmcScript(request, pathname);
    if (fmc) {
      return fmc;
    }
    // three.js, which the Topics page imports when it first draws its map.
    const three = threeScript(request, pathname);
    if (three) {
      return three;
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      const iconResponse = icon(pathname);
      if (iconResponse) {
        return iconResponse;
      }
      const appResponse = pwa(request, pathname);
      if (appResponse) {
        return appResponse;
      }
    }
    const apiResponse = await api(request, env, url, {
      waitUntil: ctx && ((p) => ctx.waitUntil(p)),
      // The inbox's tools, for a script an agent asked a person to run (src/agent/stub.js).
      inboxTools: inboxCall,
    });
    if (apiResponse) {
      return apiResponse;
    }
    // Talk (src/talk.js): the inbox by voice, signed in as the inbox is.
    if (pathname === TALK_PATH) {
      return new Response(null, { status: 302, headers: { location: talkHref() } });
    }
    if (pathname === '/') {
      // People open the bare address; the inbox is what they are after.
      return new Response(null, { status: 302, headers: { location: '/inbox' } });
    }
    return text('not found\n', 404);
  },

  /**
   * Cron, every five minutes: the jobs of the tick (src/schedule.js), what `cronJobs` above says
   * each one is. The light ones start at once, the heavy ones in turn, none while D1 turns
   * queries away: the jobs catch and log their own errors, so their database is watched for it.
   */
  async scheduled(controller, env, ctx) {
    const { slot, light, heavy } = due(controller);
    if (slot === null) {
      console.log(JSON.stringify({ route: 'cron', cron: controller.cron, skipped: 'not the schedule' }));
      return;
    }
    const d1 = overloadWatch(env.DB);
    const jobs = cronJobs(controller, { ...env, DB: d1.db });
    for (const name of light) {
      ctx.waitUntil(jobs[name]());
    }
    ctx.waitUntil(inTurn(heavy.map((name) => jobs[name]), { left: d1.left }));
  },
};

/**
 * COGS (src/cogs/meter.js): every request, its work after the answer (`waitUntil`) included, is
 * counted for the thread it names, if it names one; every queue job for its thread; a cron run as
 * shared work. Each is one Workers request.
 */
export default {
  async fetch(request, rawEnv, rawCtx) {
    const meter = new Meter(rawEnv, { via: 'fetch' });
    const env = meter.env({ thread: new URL(request.url).searchParams.get('thread') || null });
    env.meter?.add('workers', 'requests', '', 1);
    const ctx = followed(rawCtx);
    try {
      return await handlers.fetch(request, env, ctx);
    } finally {
      rawCtx?.waitUntil(ctx.settled().then(() => meter.flush()).catch(() => {}));
    }
  },

  /** NORMALIZE queue: pile 1 → pile 2 (#6); TOPICS: a topic map's jobs, one at a time. */
  async queue(batch, env) {
    const meter = new Meter(env, { via: 'queue' });
    try {
      if (/^helix-opspile-topics/.test(batch.queue || '')) {
        await consumeTopics(batch, meter.env({}));
      } else {
        await consume(batch, env, meter);
      }
    } finally {
      await meter.flush();
    }
  },

  async scheduled(controller, rawEnv, rawCtx) {
    const meter = new Meter(rawEnv, { via: 'cron' });
    const env = meter.env({});
    env.meter?.add('workers', 'requests', '', 1);
    const ctx = followed(rawCtx);
    await handlers.scheduled(controller, env, ctx);
    rawCtx?.waitUntil(ctx.settled().then(() => meter.flush()).catch(() => {}));
  },
};

export { TeamRoom } from './room.js';
export { ThreadAgent } from './agent/agent.js';
export { DiscordPoller } from './poller.js';
// Where the customer portal's events arrive (src/portalsource.js).
export { PortalSource } from './portalentry.js';
