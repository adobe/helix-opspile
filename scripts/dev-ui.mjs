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

/**
 * Local, live-reloading preview of the inbox UI with fake data.
 *
 *   npm run ui:dev                 # http://localhost:8787/inbox
 *   PORT=9000 npm run ui:dev
 *   UI_SCHEME=light npm run ui:dev     # light (or dark) whatever the browser prefers
 *   node scripts/dev-ui.mjs --no-sim   # no simulated incoming messages
 *   node scripts/dev-ui.mjs --admin    # signed in as a member of the admin team
 *   node scripts/dev-ui.mjs --manager  # signed in as the manager of Edge ops, not an admin
 *   node scripts/dev-ui.mjs --member   # signed in as a member of her teams: their agents read-only
 *   node scripts/dev-ui.mjs --no-team  # signed in on no team (no-team mode): Personal only
 *   node scripts/dev-ui.mjs --new      # as --no-team, signed in for the first time: nothing yet
 *   node scripts/dev-ui.mjs --big      # a prod-sized inbox (some 250 threads, long ones too)
 *   node scripts/dev-ui.mjs --rebuild=map-only  # the Topics page's Rebuild builds a map only
 *                                               # (`reconciling`, `splitting`: one under way;
 *                                               # `unsplit`: its split did not run; default
 *                                               # `propose`; TOPIC_REBUILDS of dev-ui-fixtures.mjs)
 *   node scripts/dev-ui.mjs --latency=400  # every /api answer waits 400 ms, as production's do
 *   GRAPHVIZ_ORIGIN=http://localhost:8789 npm run ui:dev  # diagrams drawn by `npm run graphviz:dev`
 *   node scripts/dev-ui.mjs --send=4000    # a reply takes 4 s to send (default: 900 ms, as in
 *                                          # production), and arrives some 8 s after that
 *
 * `POST /__dev/signout` ends the sign-in, as Cloudflare Access's session ends: `/api/*` then
 * redirects to a sign-in page on another origin (127.0.0.1 for localhost), which signs in again.
 * `POST /__dev/busy?n=<count>&thread=<key>` has the next `count` (6 by default) `GET /api/thread`
 * (of `thread` only, if given) answer as an overloaded D1 makes the Worker answer (503,
 * `Retry-After`, src/api.js): the open thread stays on screen while the inbox asks again.
 * `&path=/api/kb/chat` (any GET path) has that path's reads answer so instead: the knowledge
 * base's sidebar says the inbox is busy while it asks again.
 * `POST /__dev/throttle?n=<count>&path=<path>&after=<s>` has the next `count` (1 by default)
 * writes to `path` (`/api/react` by default; `/api/resolve`, `/api/edit`, `/api/delete`,
 * `/api/post`) answer as the Worker does once Microsoft Teams still throttles after its retries
 * (429, `Retry-After` of `after` s, 8 by default, `throttled`; src/graphretry.js); `&status=503`
 * as when Teams is unavailable.
 *
 * For scripts/perf-ui.mjs, `POST /__dev/simulate?thread=<key>` posts a message into a thread
 * (a random one without `thread`) and sends the live update, as the simulation does; with
 * `&mention=1` the message mentions Dana, who gets a notification (once the browser allows it).
 * `GET /__dev/card?case=<name>[&level=brief|reduced]` is a thread's link preview card, the page
 * Browser Run takes the picture of (src/card.js; its cases are `cardCases` of
 * dev-ui-fixtures.mjs).
 * `GET /__dev/consent?case=<name>[&scheme=light|dark]` is the page that connects an agent
 * (src/oauth.js; its cases are `consentCases` of dev-ui-fixtures.mjs), and `GET /__dev/device`,
 * the same way, the one a machine without a browser signs in through (`deviceCases`).
 * `GET /__dev/connected-agents?case=<name>` gives Dana those agents (`connectedAgentCases` of
 * dev-ui-fixtures.mjs: `none`, `several`, `misleading`) and opens her list of them (ui/menu.js).
 * `GET /__dev/menu` lists every page of the inbox Worker, and `?case=<name>` opens one with your
 * menu open (ui/menu.js, the same on each; its cases are `menuCases` of dev-ui-fixtures.mjs):
 * the inbox with a thread open, Teams, Customers, Topics, and with `--admin` Portal, COGS and
 * its Experiments.
 * `GET /__dev/notify` has a button for each way the inbox notifies (the page's own, the service
 * worker's, a mention in the inbox) and opens the inbox's notification troubleshooter.
 * `POST /__dev/rethread?into=<key>&after=<ms>` starts a thread in the channel of `into` and
 * folds it into `into`'s group `after` ms later (30 s by default), as re-threading does.
 * `POST /__dev/terminal?step=<step>[&thread=<key>]` holds Dana's terminal for the open browser
 * request of `thread` (the first Dana may connect, by default) at a step of `slicc lease
 * listen`'s console: `browser`, `trust`, `waiting`, `request` or `access` (`terminalStep` of
 * dev-ui-fixtures.mjs), or `end` disconnects it, as Ctrl-C does. A card that follows a terminal
 * already shows it within two seconds; reload for one that does not. Link on a held card plays
 * the rest by itself, as without.
 *
 * What is shared with the Worker: the pages of ui/ and their scripts (ui/*.js), served from
 * disk on every request (the Worker imports the same files) as src/page.js puts them together,
 * and the pure helpers `readState`, `waitingOn`, `titleOf`, `previewOf`
 * (src/threads.js), `fold` (src/api.js) and `parse`, `render` (src/channels.js). What is
 * replaced: D1, R2, the TeamRoom Durable Object and Cloudflare Access, which are an in-memory store
 * (dev-ui-fixtures.mjs) and "signed in as Dana".
 *
 * With a production session (see scripts/dev-ui-session.mjs), `/api/*` is proxied to the
 * production Worker instead, read-only, and the page's banner says so.
 *
 * Saving a page or script under `ui/` reloads the page. `npm run ui:dev` runs this file under
 * `node --watch`, so saving anything under `scripts/` or `src/` restarts the server with
 * fresh fake data, and the page reloads once it is back.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, watch } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appRule, checkFiles, cleanName, personRule,
} from '../src/attach.js';
import { parse } from '../src/channels.js';
import { channelTokens, SLACK_CHANNEL_ID } from '../src/channelrefs.js';
import { channelUrlRefs } from '../src/channelurl.js';
import { CHANNEL_REF } from '../src/markdown.js';
import { ICONS } from '../src/icons.js';
import { SOUNDS } from '../src/sound.js';
import { pwa } from '../src/pwa.js';
import { CONNECTED_AGENTS } from '../src/connectedagents.js';
import { consentHead, consentResponse, deviceResponse } from '../src/oauth.js';
import { releaseText } from '../src/agent/withheld.js';
import {
  inboxHref, legacy as legacyAddress, pageOf, TALK_PATH, talkHref,
} from '../src/address.js';
import { talkSession } from '../src/talk.js';
import { cleanPick } from '../src/rankevents.js';
import { suggestMentions } from '../src/mention-match.js';
import {
  fmcScript, fromPreview, highlightScript, inboxPage as servedInbox, page as servedPage,
  threeScript,
} from '../src/page.js';
import {
  askClef, candidates, rankEmoji, resolveShortcodes,
} from '../src/shortcodes.js';
import { mentionCandidates, partnerOf, relationOf } from '../src/profiles.js';
import { isResolved, resolution, signalOf } from '../src/resolve.js';
import { HAND_DAYS, HAND_MAX, signalsOf } from '../src/hand.js';
import { IN_HAND } from '../src/experts.js';
import { throttledRefusal } from '../src/graphretry.js';
import { PERSONAL_CHANNEL_DAYS, PERSONAL_DRAFTED_DAYS, isInternal } from '../src/shares.js';
import { statsFor } from '../src/klickhaus.js';
import { vocab } from '../src/label.js';
import { snippet, terms } from '../src/search.js';
import { conceptOf } from '../src/kbindex.js';
import { bestHits, conceptHit } from '../src/kbsearch.js';
import { mergeSettings, withDefaults } from '../src/settings.js';
import { slackMessageRefs } from '../src/slackurl.js';
import { previewOf, readState, waitingOn } from '../src/threads.js';
import {
  fold, readMembers, threadTech,
} from '../src/api.js';
import { stackParts, storeOrgStack } from '../src/orgstacks.js';
import {
  REGULAR_DAYS, QUIET_DAYS, setMark, standingOf, withStarred,
} from '../src/standing.js';
import { halveDrafted } from '../src/drafted.js';
import { parseStack, STACK_PATH, stackView } from '../src/stack.js';
import { createAdmin, devFavicon } from './dev-ui-admin.mjs';
import { isRequestKey } from '../src/requestkeys.js';
import { openQuestions } from '../src/questions.js';
import { decidersText } from '../src/toolrequests.js';
import { openAsked } from '../src/waiting.js';
import { faviconProxy } from '../src/favicons.js';
import { orgIconResponse } from '../src/orgicon.js';
import { techIconResponse } from '../src/techiconfile.js';
import { createKnowledgeBases } from './dev-ui-kb.mjs';
import { compileCatalog, inCatalog, storeCatalog } from '../src/catalog.js';
import {
  areaFile, compileAreas, isArea, isTopicId, TOPIC_ROWS, typeOf, withAreaFields,
} from '../src/areas.js';
import {
  dismissBalanceApi, mergeArea, moveArea, proposedPage, topicsPage, transferArea, withTree,
} from '../src/topicsapi.js';
import { techInfo } from '../src/techinfo.js';
import { teamDirectory, teamProfile } from '../src/teamprofile.js';
import { teamVendors } from '../src/vendors.js';
import { orgDirectory, orgProfile } from '../src/orgprofile.js';
import { orgPartnerLinks } from '../src/orgpartners.js';
import { personCard } from '../src/person.js';
import { weeksTo } from '../src/trends.js';
import { latestTopicMap } from '../src/topicmap.js';
import { askRebuild, rebuildState } from '../src/topicrebuild.js';
import { seedTopicTree, trendPaths, trendsFixture } from './dev-ui-topics.mjs';
import { findPerson } from '../src/kbpeople.js';
import { pathOwner } from '../src/agent/kbwrite.js';
import { REVIEW_STAMP } from '../src/agent/topicreview.js';
import {
  AGENT, cardCases, connectedAgentCases, consentCases, createStore, deviceCases,
  DRAFT_TRANSLATIONS, kbChats,
  linkPreviewFixture, menuCases, OTHER_SLACK_TENANT, COLLEAGUE_FOLLOWS, LIKE_HER_WORK, STARRED,
  TOPIC_FOUND, TOPIC_REVIEWS, TOPIC_ANSWERS, TOPIC_PAGE, TOPIC_REBUILDS, TOPIC_REBUILD_REPORT,
  TOPIC_TEAMS,
  TOPIC_HALF_MOVE, TOPIC_PREPARED,
  TRANSLATIONS, terminalStep,
} from './dev-ui-fixtures.mjs';
import {
  briefOf, cardCss, cardDocument, cardImages, reducedOf,
} from '../src/card.js';
import { targetOf } from '../src/translate.js';
import { OFFER_AFTER } from '../src/postoffer.js';
import { followable, followsOfTeams } from '../src/follows.js';
import { changeFollow, followState } from '../src/following.js';
import { confirmTopic } from '../src/topicconfirm.js';
import { followOrg } from '../src/admin.js';
import { cleanQuery, suggestionsOf, TREND_DAYS } from '../src/followsuggest.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const uiDir = join(root, 'ui');
const PORT = Number(process.env.PORT) || 8787;
const SIMULATE = !process.argv.includes('--no-sim');
// Dana in the admin team: the inbox shows the switch to the knowledge-base editor and "View as"
// (read-only).
const ADMIN = process.argv.includes('--admin');
// Dana manages Edge ops and is in no admin team: what team managers see.
const MANAGER = process.argv.includes('--manager');
// Dana is a member of her teams, managing none: Agents read-only, but for her own settings.
const MEMBER = process.argv.includes('--member');
// Dana on no team, signed in from one of SIGNIN_DOMAINS (no-team mode): the personal view only,
// of every team's channels she posted or was mentioned in.
const NO_TEAM = process.argv.includes('--no-team') || process.argv.includes('--new');
// Dana on no team, and new: signed in for the first time, never posted or mentioned in a channel
// the inbox follows, so her personal view is empty.
const NEWCOMER = process.argv.includes('--new');
// What the Topics page's Rebuild does (TOPIC_REBUILDS of dev-ui-fixtures.mjs).
const REBUILD = process.argv.find((a) => a.startsWith('--rebuild='))?.slice(10) || 'propose';
const SIM_EVERY_MS = 25 * 1000;
// A new root is re-threaded this long after it arrives (src/rethread.js: 30 s).
const RETHREAD_MS = 30 * 1000;
const LATENCY_MS = Number(process.argv.find((a) => a.startsWith('--latency='))?.slice(10)) || 0;
// Sending a reply, as production's take: the platform takes it in about 900 ms (POST
// /api/post), and it comes back through the normalize queue some ten seconds later (half of
// them; one in ten takes 20 s or more, now and then over a minute: `--arrive=` to try that).
const SEND_MS = Number(process.argv.find((a) => a.startsWith('--send='))?.slice(7)) || 900;
const ARRIVE_MS = Number(process.argv.find((a) => a.startsWith('--arrive='))?.slice(9)) || 8000;
// Pages of the inbox, as the Worker serves them (`before` cursor, `page.next`).
const INBOX_PAGE = Number((process.argv.find((a) => a.startsWith('--page=')) || '').slice(7)) || 100;
// What the admin team would say about the fake orgs (src/api.js: customer unless set).
const ORG_TYPES = {
  initech: 'vendor', opspile: 'internal', agency: 'partner', public: 'public',
};
const ORG_NAMES = {
  acme: 'ACME', agency: 'Agency Co', public: 'Public', umbrella: 'Umbrella', hooli: 'Hooli', globex: 'Globex', stark: 'Stark', vandelay: 'Vandelay', aperture: 'Aperture',
};
const SESSION_FILE = join(root, '.dev-ui-session.json');
const VALIDATE_MS = 60 * 1000;

// Request to join (src/join.js): when Dana asked admin-bot for a Teams team, by channel, and how
// long its admins take to approve it here.
const joinAsked = new Map();
const JOIN_APPROVED_MS = 60 * 1000;
const joinedTeam = (ch) => joinAsked.has(ch.channelId)
  && Date.now() - joinAsked.get(ch.channelId) >= JOIN_APPROVED_MS;

const store = createStore(Date.now(), {
  big: process.argv.includes('--big'), admin: ADMIN,
});
if (NO_TEAM) {
  for (const t of store.teams) {
    t.members = t.members.filter((id) => id !== store.me.id);
  }
  store.me = { ...store.me, teams: [] };
}
const kb = await createKnowledgeBases();
const adminApi = createAdmin(store, {
  manager: MANAGER, member: MEMBER, noTeam: NO_TEAM, bases: kb.list(),
});
/** Compiles a team's catalog into the admin pages' D1, as a write of it does (src/catalog.js). */
const compileKb = async (repo) => {
  const b = kb.list().find((x) => x.repo === repo);
  if (b) {
    if (b.kind === 'team') {
      const where = { team: b.slug, repo };
      const files = await kb.catalog(repo);
      await storeCatalog(adminApi.env, where, {
        ...compileCatalog(files.filter((f) => inCatalog(f.path)), await kb.icons(repo)),
        areas: compileAreas(files.filter((f) => isArea(f.path))),
      });
    }
    // Its concepts, as src/kbindex.js keeps them: a team's and a customer's overview count them
    // by type.
    const db = adminApi.env.DB.sqlite;
    db.prepare('DELETE FROM kb_concepts WHERE repo = ?').run(repo);
    for (const f of await kb.files(repo)) {
      // eslint-disable-next-line no-await-in-loop
      const c = conceptOf(f.path, (await kb.read(repo, f.path)).text);
      if (c) {
        db.prepare(`INSERT INTO kb_concepts (repo, path, hash, type, title, description, tags, aliases, body)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(repo, f.path, f.hash, c.type, c.title, c.description, c.tags, c.aliases, c.body);
      }
    }
  }
};
for (const b of kb.list()) {
  // eslint-disable-next-line no-await-in-loop
  await compileKb(b.repo);
}
// The drafts the cron proposed (src/topicdrafts.js): what it recorded of them in D1.
for (const [team, path, threads, customers, at] of TOPIC_FOUND) {
  const db = adminApi.env.DB.sqlite;
  db.prepare(`INSERT INTO topic_writes (team, path, action, map, at, commit_id, done_at)
    VALUES (?, ?, 'draft', NULL, ?, NULL, ?)`).run(team, path, at, at);
  db.prepare(`INSERT INTO topic_centres (path, threads, customers, matched_at)
    VALUES (?, ?, ?, ?)`).run(path, threads, customers, at);
}
// Their reviews by the knowledge base's agent (src/topicreviews.js): the draft written as the
// cron writes it (`generated.by` the inbox's), and the agent's own commit through kbwrite's
// `review`, as a review's kb_write makes it; or the review still open.
for (const [team, path, review] of TOPIC_REVIEWS) {
  const repo = `kb-team-${team}`;
  const file = `areas/${path}.md`;
  const db = adminApi.env.DB.sqlite;
  const write = db.prepare('SELECT id, at FROM topic_writes WHERE team = ? AND path = ?').get(team, path);
  // eslint-disable-next-line no-await-in-loop
  const was = await kb.read(repo, file);
  // eslint-disable-next-line no-await-in-loop
  await kb.write(repo, [{ path: file, base: was.hash, content: was.text }], {
    message: `Propose the topic ${path}`, by: REVIEW_STAMP.stamp, at: write.at, logEntry: `**Update**: Propose the topic ${path}`,
  });
  let commit = null;
  if (review.what) {
    // eslint-disable-next-line no-await-in-loop
    const cron = await kb.read(repo, file);
    // eslint-disable-next-line no-await-in-loop
    const content = withAreaFields(cron.text, { description: review.what });
    // eslint-disable-next-line no-await-in-loop
    const res = await kb.write(repo, [{ path: file, base: cron.hash, content }], {
      message: 'Ask about the origin\'s redirects too: its threads loop between both',
      by: 'opspile-agent/dev',
      at: review.at,
      logEntry: '**Update**: Ask about the origin\'s redirects too (a review of the inbox\'s draft topic)',
      review: REVIEW_STAMP,
    });
    ({ commit } = res);
  }
  db.prepare(`INSERT INTO topic_reviews (write_id, team, repo, path, action, started_at,
      submitted_at, ended_at, outcome, note, agent_commit, changed)
    VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)`).run(
    write.id,
    team,
    repo,
    path,
    review.at,
    review.at,
    commit ? review.at : null,
    commit ? 'done' : null,
    review.note || null,
    commit,
    commit ? JSON.stringify(['question']) : null,
  );
  // eslint-disable-next-line no-await-in-loop
  await compileKb(repo);
}
// The purge topic's part the cron split off (src/topicsplit.js): its draft the inbox's, its write
// recorded as the split's; then the tree's answers and the rest of New and proposed
// (dev-ui-topics.mjs `seedTopicTree`).
{
  const { split } = TOPIC_PAGE;
  const repo = `kb-team-${split.team}`;
  const file = `areas/${split.part}.md`;
  const was = await kb.read(repo, file);
  await kb.write(repo, [{ path: file, base: was.hash, content: was.text }], {
    message: `Propose the topic ${split.part}`, by: REVIEW_STAMP.stamp, at: split.at, logEntry: `**Update**: Propose the topic ${split.part}`,
  });
  await compileKb(repo);
  const db = adminApi.env.DB.sqlite;
  db.prepare(`INSERT INTO topic_writes (team, path, action, map, at, commit_id, done_at, split)
    VALUES (?, ?, 'draft', NULL, ?, NULL, ?, ?)`).run(split.team, split.part, split.at, split.at, split.path);
  db.prepare(`INSERT INTO topic_centres (path, threads, customers, matched_at)
    VALUES (?, 18, 7, ?)`).run(split.part, split.at);
  // People's drafts, as they wrote them (New and proposed says whose).
  for (const [team, path, who] of [['edge', 'cdn/redirect-chains', 'priya@example.com'], ['edge', 'cdn/edge-rules', store.me.email]]) {
    const at = `kb-team-${team}`;
    // eslint-disable-next-line no-await-in-loop
    const f = await kb.read(at, `areas/${path}.md`);
    // eslint-disable-next-line no-await-in-loop
    await kb.write(at, [{ path: `areas/${path}.md`, base: f.hash, content: f.text }], {
      message: `Add the topic ${path}`, by: `human:${who}`, at: '2026-12-09T11:00:00.000Z', logEntry: `**Update**: Add the topic ${path}`,
    });
    // eslint-disable-next-line no-await-in-loop
    await compileKb(at);
  }
  seedTopicTree(adminApi.env.DB, { answers: TOPIC_ANSWERS, page: TOPIC_PAGE });
  // Clef's decisions of which team's knowledge base the topics go in (src/topicteams.js), of the
  // question each file has now.
  for (const [path, team, p, runner, runnerP, by] of TOPIC_TEAMS) {
    db.prepare(`INSERT OR REPLACE INTO topic_teams (path, what, team, p, runner, runner_p, prior,
        by, decided_at, tried_at)
      SELECT id, what, ?2, ?3, ?4, ?5, team, ?6, ?7, ?7 FROM areas WHERE id = ?1 LIMIT 1`)
      .run(path, team, p, runner, runnerP, by, '2026-12-16T10:00:00.000Z');
  }
  const h = TOPIC_HALF_MOVE;
  db.prepare(`INSERT INTO topic_merges (team, path, into_team, into_path, name, status, moved, by,
      at, deleted_at, content) VALUES (?1, ?2, ?3, ?2, ?4, 'confirmed', '[]', ?5, ?6, ?6, ?7)`)
    .run(h.team, h.path, h.to, h.name, store.me.email, h.at, h.content);
}
// The made-up map's reconcile, and a Rebuild under way (`--rebuild=`), as src/topicrebuild.js
// keeps them.
{
  const c = TOPIC_REBUILDS[REBUILD] || TOPIC_REBUILDS.propose;
  const db = adminApi.env.DB.sqlite;
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const { id } = db.prepare('SELECT id FROM topic_maps ORDER BY built_at DESC, id DESC LIMIT 1').get();
  db.prepare('UPDATE topic_maps SET reconciled_at = ?1, built_at = ?1 WHERE id = ?2')
    .run(ago(c.ago), id);
  if (c.report) {
    db.prepare('INSERT INTO topic_reconciles (map, at, report) VALUES (?, ?, ?)')
      .run(id, ago(c.ago), JSON.stringify(c.report));
  }
  if (c.asked) {
    db.prepare(`INSERT INTO topic_rebuilds (asked_by, asked_at, started_at, map)
      VALUES (?1, ?2, ?2, ?3)`).run(store.me.name, ago(c.asked), id);
  }
}
/** Each customer's stack, from its stack.md, as src/orgstacks.js keeps it in D1. */
const orgStacks = {};
const readOrgStack = async (repo) => {
  const b = kb.list().find((x) => x.repo === repo);
  if (b && b.kind === 'org') {
    const f = await kb.read(repo, STACK_PATH);
    const parts = stackParts(f.error ? null : f.text);
    if (parts.length) {
      orgStacks[b.slug] = parts;
    } else {
      delete orgStacks[b.slug];
    }
    // And in D1, where a customer's overview reads them (src/orgprofile.js).
    await storeOrgStack(adminApi.env, b.slug, f.error ? null : f.text);
  }
};
for (const b of kb.list()) {
  // eslint-disable-next-line no-await-in-loop
  await readOrgStack(b.repo);
}
// The names of tech stack and topic ids (src/label.js vocab), from the teams' configuration on
// the admin pages: read again on every request, so a change there shows on the next one.
let vocabNames = { tech: {}, topics: {} };
const ME = store.me.id;
// The agent's drafts Dana sent, by channel, as src/postoffer.js counts them: she sent all but
// one before, so the next of the agent's she sends asks whether it may post there itself, where
// she may switch it (--admin, or --manager in Edge ops) and it does not yet.
const agentDraftsSent = new Map();
const postingOfferFor = (entry) => {
  const channel = entry.ch.channelId;
  const sent = (agentDraftsSent.get(channel) ?? OFFER_AFTER - 1) + 1;
  agentDraftsSent.set(channel, sent);
  const may = ADMIN || (MANAGER && entry.row.team === 'edge');
  return may && !entry.ch.appPosting && sent >= OFFER_AFTER
    // eslint-disable-next-line no-use-before-define
    && !settings.postingDeclined.includes(channel)
    ? { postingOffer: { channel, team: entry.row.team, sent } } : {};
};
const sockets = new Map(); // team slug -> Set of WebSocket-ish sockets
// Dana's notification settings (src/settings.js): mentions and threads on, and bells on Edge ops'
// incidents, on Platform ops' and on her personal view, so the user menu lists a few (and is as
// long as someone's who uses them).
let settings = withDefaults(store.me, {
  bells: [
    { view: 'edge', sel: { type: ['conversation'], kind: ['incident'] } },
    { view: 'platform', sel: {} },
    { view: '~personal', sel: {} },
  ],
});
// What Dana follows and mutes, and what her teams follow (src/following.js): in the admin pages'
// D1, as production keeps them, and changed by the same code (PUT /api/follows). She follows
// Document Authoring, and a colleague; Edge ops follows a topic (`--manager` changes it).
const fdb = adminApi.env.DB.sqlite;
const followAt = new Date().toISOString();
if (!NO_TEAM) {
  fdb.prepare('INSERT OR IGNORE INTO person_follows (person, tech, added_at) VALUES (?, ?, ?)').run(ME, 'da', followAt);
  const colleague = [...store.people.values()].find((x) => x.id !== ME && x.staff);
  if (colleague) {
    fdb.prepare(`INSERT OR IGNORE INTO person_follows_by (person, kind, target, added_at)
      VALUES (?, 'person', ?, ?)`).run(ME, String(colleague.id), followAt);
  }
  // Her colleagues' follows, for the suggestions' "Your colleagues follow it" and their faces.
  for (const [id, tech] of COLLEAGUE_FOLLOWS) {
    if (store.people.get(id)?.staff) {
      fdb.prepare('INSERT OR IGNORE INTO person_follows (person, tech, added_at) VALUES (?, ?, ?)').run(id, tech, followAt);
    }
  }
  // A customer and a topic of her own, for the "Needs a hand" list's reasons.
  for (const [kind, target] of [['org', 'initech'], ['area', 'seo']]) {
    fdb.prepare(`INSERT OR IGNORE INTO person_follows_by (person, kind, target, added_at)
      VALUES (?, ?, ?, ?)`).run(ME, kind, target, followAt);
  }
  const area = fdb.prepare('SELECT id FROM areas WHERE enabled = 1 ORDER BY id LIMIT 1').get();
  if (area && store.teams.some((t) => t.slug === 'edge')) {
    fdb.prepare(`INSERT OR IGNORE INTO team_follows_by (team, kind, target, added_by, added_at)
      VALUES ('edge', 'area', ?, ?, ?)`).run(area.id, store.me.email, followAt);
  }
}
// The customers Dana starred (STARRED), as `setMark` keeps them.
for (const org of NEWCOMER ? [] : STARRED) {
  fdb.prepare(`INSERT OR IGNORE INTO customer_marks (person, org, starred_at)
    VALUES (?, ?, ?)`).run(ME, org, followAt);
}
/** The technologies Dana follows. */
const follows = () => fdb.prepare('SELECT tech FROM person_follows WHERE person = ? ORDER BY tech').all(ME)
  .map((r) => r.tech);
/** What Dana follows besides technologies (src/follows.js `person_follows_by`). */
const followsBy = () => {
  const out = {
    org: [], person: [], area: [], account: [], thread: [],
  };
  for (const r of fdb.prepare('SELECT kind, target FROM person_follows_by WHERE person = ?').all(ME)) {
    out[r.kind].push(r.kind === 'person' ? Number(r.target) : r.target);
  }
  return out;
};
// The Trends view's made-up data (dev-ui-topics.mjs), made when it is first asked for.
let trends = null;
/** Whether a request is the admin team's, as /api/me says (Dana is, on the admin pages). */
const adminFor = (req) => !MANAGER && !MEMBER && !NO_TEAM
  && (ADMIN || store.me.admin || /\/inbox\/(kb|admin|cogs|topics|portal)\b/.test(req?.headers.referer || ''));
/** Dana as src/following.js takes her: her teams, and their roles (and the admin team's). */
const followMe = (req) => ({
  id: ME,
  email: store.me.email,
  teams: [...store.me.teams.map((t) => ({ slug: t.slug, role: MANAGER && t.slug === 'edge' ? 'manager' : 'member' })),
    ...(adminFor(req) && !store.me.teams.some((t) => t.slug === 'admin') ? [{ slug: 'admin', role: 'member' }] : [])],
});
/**
 * GET /api/follows, as src/following.js answers it; the mutes as the fake data lifts them: by
 * what Dana posted in the fake threads (`mutedNow`), which the admin pages' D1 does not have.
 */
const followsNow = async (req) => ({
  ...await followState(adminApi.env, followMe(req)),
  // eslint-disable-next-line no-use-before-define
  muted: { org: mutedNow() },
});
const reloadClients = new Set();

/** Dana as src/topicsapi.js sees her: the admin team's, a manager or a member (`--member`). */
function topicsViewer() {
  // As /api/me on the admin pages: the admin team's, unless --manager or --member.
  const teams = store.me.teams.map((t) => ({ slug: t.slug, role: MANAGER ? 'manager' : 'member' }));
  if (!MANAGER && !MEMBER && !NO_TEAM) {
    teams.push({ slug: 'admin', role: 'member' });
  }
  return { ...store.me, teams };
}

/**
 * POST /api/topics in the preview: `[body, status]`. One that proposes topics is asked as
 * src/topicrebuild.js asks it, and its job is played a few seconds a step: the map (the made-up
 * one again) takes its turn, then its reconcile's report lands. A map only, the preview cannot
 * build: it has no CONTENT index.
 */
async function previewRebuild() {
  const { env } = adminApi;
  if (MEMBER) {
    return [{ error: 'the admin team and team managers build the topic map' }, 403];
  }
  const id = await askRebuild(env, store.me.name);
  if (!id) {
    const state = await rebuildState(env);
    return state.asked
      ? [{ error: 'a rebuild that proposes topics is under way', rebuild: state }, 409]
      : [{ error: 'the preview has no CONTENT index to build a map from', rebuild: state }, 503];
  }
  const db = env.DB.sqlite;
  const { id: map } = db.prepare('SELECT id FROM topic_maps ORDER BY built_at DESC, id DESC LIMIT 1').get();
  setTimeout(() => {
    db.prepare('UPDATE topic_rebuilds SET map = ? WHERE id = ?').run(map, id);
    db.prepare('DELETE FROM topic_reconciles WHERE map = ?').run(map);
    // The made-up map again, as the one the job built.
    db.prepare('UPDATE topic_maps SET reconciled_at = ?1, built_at = ?1 WHERE id = ?2')
      .run(new Date().toISOString(), map);
  }, 4000);
  // Reconciled: its report, without the split, which is a job of its own.
  setTimeout(() => {
    db.prepare('INSERT OR REPLACE INTO topic_reconciles (map, at, report) VALUES (?, ?, ?)')
      .run(map, new Date().toISOString(), JSON.stringify({
        ...TOPIC_REBUILD_REPORT, split: undefined,
      }));
  }, 12000);
  setTimeout(() => {
    const at = new Date().toISOString();
    db.prepare('INSERT OR REPLACE INTO topic_reconciles (map, at, report) VALUES (?, ?, ?)')
      .run(map, at, JSON.stringify(TOPIC_REBUILD_REPORT));
    db.prepare('UPDATE topic_rebuilds SET done_at = ? WHERE id = ?').run(at, id);
  }, 24000);
  return [{ rebuild: await rebuildState(env) }, 202];
}

/** POST, PUT or DELETE /api/areas in the preview: `[body, status]`, as src/topicsapi.js. */
async function previewArea(method, b) {
  if (MEMBER) {
    return [{ error: 'the admin team changes every team\'s areas, a team\'s managers their team\'s' }, 403];
  }
  const repo = `kb-team-${b.team}`;
  const id = String(b.id || '');
  const path = `areas/${id}.md`;
  if (!kb.has(repo)) {
    return [{ error: `no team ${b.team}` }, 400];
  }
  if (!isTopicId(id)) {
    return [{ error: 'an area\'s id is lower case letters, digits and -; a topic\'s its area\'s and its own' }, 400];
  }
  const now = await kb.read(repo, path);
  let change;
  if (method === 'DELETE') {
    // As src/topicsapi.js: its topics go first.
    const under = await adminApi.env.DB.prepare('SELECT id FROM areas WHERE team = ? AND parent = ? ORDER BY id LIMIT 1')
      .bind(b.team, id).first();
    if (under) {
      return [{ error: `${id} has topics under it in ${b.team}'s knowledge base (${under.id}): delete or move them first` }, 409];
    }
    change = { path, delete: true, base: now.hash };
  } else if (method === 'POST') {
    change = {
      path,
      content: areaFile({
        title: b.title, what: b.what, status: b.status, type: typeOf(id),
      }),
      create: true,
    };
  } else {
    // As src/topicsapi.js: only from the status the page saw, where it says (a draft's Confirm).
    const was = now.text?.match(/^status: (\w+)$/m)?.[1] || 'confirmed';
    if (b.from !== undefined && was !== b.from) {
      if (was === b.status) {
        const r = await topicsPage(adminApi.env, topicsViewer(), await followsNow());
        return [{
          ok: true, commit: null, already: true, areas: (await r.json()).areas,
        }, 200];
      }
      return [{ error: `${id} is ${was} now, no longer ${b.from}` }, 409];
    }
    // As src/topicsapi.js: the fields set, the rest of the file kept.
    const fields = {
      ...(b.title === undefined ? {} : { title: b.title }),
      ...(b.what === undefined ? {} : { description: b.what }),
      ...(b.enabled === undefined ? {} : { enabled: b.enabled ? null : 'false' }),
      ...(b.status === undefined ? {} : { status: b.status === 'confirmed' ? null : b.status }),
      // A topic that is not confirmed names no confirmer; one confirmed here, who did.
      ...(b.status === undefined || b.status === 'confirmed' ? {} : { confirmed: null }),
      ...(b.status === 'confirmed' && was !== 'confirmed'
        ? { confirmed: { by: store.me.email, at: new Date().toISOString(), via: 'page' } } : {}),
    };
    change = { path, base: now.hash, content: withAreaFields(now.text || '', fields) };
  }
  const w = await kb.write(repo, [change], {
    message: `Area ${path}`,
    by: `human:${store.me.email}`,
    at: new Date().toISOString(),
    logEntry: `**Update**: ${path}`,
    author: { name: store.me.name, email: store.me.email },
  });
  if (w.error || w.conflict) {
    return [{ error: w.error || w.conflict }, 400];
  }
  await compileKb(repo);
  const r = await topicsPage(adminApi.env, topicsViewer(), await followsNow());
  return [{ ok: true, areas: (await r.json()).areas }, 200];
}

// Which backend answers: the presence of a session file selects production, read-only.
let backendState = { mode: 'fake' };
let validation = { key: '', at: 0, ok: false };

/**
 * Reads the session file on every request. A session the production Worker does not accept
 * falls back to fake data, and the page says so.
 */
async function refreshBackend() {
  const session = await readFile(SESSION_FILE, 'utf8')
    .then((s) => JSON.parse(s))
    .catch(() => null);
  let next = { mode: 'fake' };
  if (session?.origin && session?.cookie) {
    const key = `${session.origin}|${session.cookie}`;
    if (validation.key !== key || Date.now() - validation.at > VALIDATE_MS) {
      const ok = await fetch(`${session.origin}/api/me`, {
        headers: { cookie: session.cookie, accept: 'application/json' },
        redirect: 'manual',
      }).then((r) => r.status === 200, () => false);
      validation = { key, at: Date.now(), ok };
    }
    next = validation.ok
      ? { mode: 'prod', origin: session.origin, cookie: session.cookie }
      : { mode: 'fake', expired: true };
  }
  if (next.mode !== backendState.mode || next.expired !== backendState.expired) {
    const names = { prod: 'production API (read-only)', fake: 'fake data' };
    const why = next.expired ? ' (the production session was not accepted)' : '';
    console.log(`[backend] ${names[next.mode]}${why}`);
  }
  backendState = next;
}

const json = (res, obj, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj, null, 2));
  return true;
};

const text = (res, body, status = 200) => {
  res.writeHead(status, { 'content-type': 'text/plain' });
  res.end(body);
  return true;
};

/** The channels of ME's personal view: those she posted or was mentioned in. */
function myChannels() {
  // A newcomer has posted nowhere and been mentioned nowhere yet.
  if (NEWCOMER) {
    return new Set();
  }
  const { name } = store.people.get(ME);
  const at = (e) => `${e.ch.source}:${e.ch.channelId}`;
  const mentioned = new Set(store.mentions.filter((m) => m.person === ME).map((m) => m.thread));
  return new Set([...store.threads.values()]
    .filter((e) => mentioned.has(e.key) || e.messages.some((m) => m.author.name === name))
    .map(at));
}

/**
 * As src/shares.js `inPersonalInbox`'s channels: those she posted in her own words or was
 * mentioned in during the last PERSONAL_CHANNEL_DAYS, or posted a draft she accepted in during
 * the last PERSONAL_DRAFTED_DAYS (`store.accepted`, src/drafted.js), and the entries she posted in
 * or was mentioned in at any time. The access (`myChannels`) stays every channel she ever posted
 * or was mentioned in.
 */
function listedChannels() {
  if (NEWCOMER) {
    return { recent: new Set(), own: new Set() };
  }
  const { name } = store.people.get(ME);
  const since = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const from = since(PERSONAL_CHANNEL_DAYS);
  const drafted = since(PERSONAL_DRAFTED_DAYS);
  const at = (e) => `${e.ch.source}:${e.ch.channelId}`;
  const mentioned = new Map();
  store.mentions.filter((m) => m.person === ME).forEach((m) => {
    mentioned.set(m.thread, [...(mentioned.get(m.thread) || []), m.at]);
  });
  const recent = new Set();
  const own = new Set();
  store.threads.forEach((e) => {
    const posts = e.messages.filter((m) => m.author.name === name);
    if (posts.length || mentioned.has(e.key)) {
      // The entry's key, as `inEntries` (src/follows.js): all of a re-threaded entry's members.
      own.add(e.row.logical_thread || e.key);
    }
    const words = posts.filter((m) => !store.accepted.has(`${e.key}|${m.id}`)).map((m) => m.at);
    if ([...words, ...(mentioned.get(e.key) || [])].some((a) => String(a) >= from)
      || posts.some((m) => String(m.at) >= drafted)) {
      recent.add(at(e));
    }
  });
  return { recent, own };
}

/** Dana's marks on customers (customer_marks, in the admin pages' D1): by org. */
const customerMarks = () => new Map(fdb.prepare(`SELECT org, unstarred_at, muted_at, starred_at
  FROM customer_marks
  WHERE person = ?`).all(ME).map((r) => [r.org, r]));
const mutedAt = (org) => customerMarks().get(org)?.muted_at || '';
/**
 * As src/standing.js `mutedOrgs`: the customers Dana muted and has not posted in since, in any
 * of their threads.
 */
function mutedNow() {
  const { name } = store.people.get(ME);
  return [...customerMarks().values()].filter((u) => u.muted_at && ![...store.threads.values()]
    .some((e) => e.row.org === u.org
      && e.messages.some((m) => m.author.name === name && m.at > u.muted_at)))
    .map((u) => u.org).sort();
}

const inTeam = (team) => store.teams.some((t) => t.slug === team && t.members.includes(ME));

/** What entry `e` shows and is about, as `thread_tech` and `thread_areas` would have it. */
function showsOf(e) {
  const label = store.labels.get(e.row.thread);
  return {
    // labels.tech is JSON, as the fixtures keep it.
    tech: label?.tech ? Object.keys(JSON.parse(label.tech)) : (e.ch.tech || []),
    areas: label?.topics || [],
  };
}
/**
 * Whether Dana follows entry `e` (src/follows.js): a technology it shows, its customer, an area
 * it is in. Conversations only.
 */
function followedByMe(e) {
  if (e.row.kind === 'alert' || e.row.kind === 'ignore') {
    return false;
  }
  const { tech, areas } = showsOf(e);
  const by = followsBy();
  return tech.some((t) => follows().includes(t)) || by.org.includes(e.row.org)
    || areas.some((a) => by.area.includes(a))
    || e.messages.some((m) => by.person.some((id) => store.people.get(id)?.name === m.author.name))
    // A thread she follows, and the threads of a customer's person she follows, by their account.
    || by.thread.includes(e.row.thread) || by.thread.includes(e.row.logical_thread)
    || e.messages.some((m) => by.account.some((k) => [...store.people.values()]
      .some((p) => p.name === m.author.name && k === `${e.ch.source}:T-FAKE:${p.key}`)));
}
/** As src/shares.js `mayPost`: her teams' channels, and those she posted or was mentioned in. */
const mayPost = (entry) => inTeam(entry.row.team)
  || myChannels().has(`${entry.ch.source}:${entry.ch.channelId}`);
/** As src/shares.js `mayWork`: and what she follows. */
const mayWork = (entry) => mayPost(entry) || followedByMe(entry);
/**
 * As src/shares.js `maySee`: every internal user (`isInternal`), whichever team the entry is filed
 * under, so Dana (staff, on a team or, with `--no-team`, on none) opens a thread of any team from
 * a link; who may work it (`mayWork`); and whoever talked in its sidebar before. They see it and
 * talk to its agent, no more: a thread she may not work opens read-only (`can_work: false`), and
 * replying, drafting and deciding on what its agent asks for are not hers there.
 */
const maySee = (entry) => isInternal(adminApi.env, store.me) || mayWork(entry)
  || (store.sidebars.get(entry.row.logical_thread || entry.row.thread) || [])
    .some((m) => m.role === 'person' && m.by?.id === ME);
/**
 * As src/toolrequests.js `mayApprove`: whether Dana decides a tool request routed to `approvers`
 * (another team's MCP server: its managers, and the admin team): with `--admin` all of them; with
 * `--manager` Edge ops', which she manages.
 */
const approves = (approvers) => {
  // A personal server's owner alone (src/agent/personal.js): Dana's own, whatever her role.
  if (/^person:/.test(approvers || '')) {
    return approvers === `person:${ME}`;
  }
  return Boolean(approvers) && !MEMBER && !NO_TEAM && (ADMIN || (MANAGER && approvers === 'edge'));
};
/** Who decides `approvers`, by name: a team's, or a person's. */
const decidersName = (approvers) => {
  const person = /^person:(\d+)$/.exec(approvers || '');
  if (person) {
    return [...store.people.values()].find((p) => p.id === Number(person[1]))?.name;
  }
  return store.teams.find((t) => t.slug === approvers)?.name;
};
// Dana's own tools for agents (src/personaladmin.js), as GET /api/me/mcp answers them here.
const myTools = {
  servers: [{
    id: 1,
    name: 'tickets',
    url: 'https://tickets.example/mcp',
    description: 'My ticket queue',
    headerNames: ['Authorization'],
    auth: 'headers',
    oauth: null,
    allow: '',
    enabled: true,
    tools: [{ name: 'list_tickets' }, { name: 'comment' }],
    checkedAt: new Date(Date.now() - 3600e3).toISOString(),
    checkError: null,
    updatedAt: new Date(Date.now() - 86400e3).toISOString(),
    granted: 1,
  }, {
    // Signed in with OAuth: Sign in again and Sign out.
    id: 2,
    name: 'wiki',
    url: 'https://wiki.example/mcp',
    description: 'The team wiki, as me',
    headerNames: [],
    auth: 'oauth',
    oauth: { connected: true, at: new Date(Date.now() - 2 * 86400e3).toISOString() },
    allow: '',
    enabled: true,
    tools: [{ name: 'search' }, { name: 'page' }, { name: 'comment' }],
    checkedAt: new Date(Date.now() - 7200e3).toISOString(),
    checkError: null,
    updatedAt: new Date(Date.now() - 2 * 86400e3).toISOString(),
    granted: 0,
  }],
  github: {
    available: true,
    problem: null,
    app: { slug: 'opspile-users', installUrl: 'https://github.com/apps/opspile-users/installations/new' },
    accounts: ['acme-labs', 'example-demos'],
    others: 1,
    connected: false,
    login: null,
    name: null,
    at: null,
    error: null,
    granted: 0,
  },
  oauth: true,
};
// The agents that act as Dana (src/connectedagents.js), as GET /api/me/connected-agents answers.
let connectedAgents = connectedAgentCases().several;
/** As src/api.js `shownToolRequests`: whether Dana decides each, and who does a routed one. */
const shownTools = (entry, list) => list.map((r) => ({
  ...r,
  may_decide: r.approvers ? approves(r.approvers) : mayWork(entry),
  deciders: r.approvers ? decidersText(r.approvers, decidersName(r.approvers)) : null,
  // Her own GitHub, not connected yet: Connect GitHub on its card.
  ...(r.name === `personal:github:${ME}` && r.status === 'pending' && !myTools.github.connected
    ? { connect: `/api/me/github/start?${new URLSearchParams({ thread: r.thread })}` } : {}),
}));
/**
 * As src/waiting.js `openAsked`: the questions thread agents asked Dana, and with `--manager` the
 * tool requests routed to Edge ops, which she manages.
 */
const askedOfDana = (email) => (MANAGER
  ? openAsked(adminApi.env, { email, teams: [{ slug: 'edge', role: 'manager' }] })
  : openQuestions(adminApi.env, email));
/** As src/agent/stub.js `notTheirs`: a 403 that names the team the thread is filed under. */
const notTheirs = (res, entry, what) => json(res, {
  error: `the thread is filed under ${store.teams.find((t) => t.slug === entry.row.team)?.name || entry.row.team}, and only its team may ${what}`,
}, 403);

// ---- reactions, as D1's `reactions` would hold them ---------------------------------------

// `${thread}|${message id}` -> [{ emoji, person, at }]. Every thank-you starts with a
// thumbs-up from a teammate; the oldest resolved-looking thread has a ✅ from one.
const reactions = new Map();
const PICKER_TEAMS = {
  thumbsup: '👍', heart: '❤️', joy: '😂', open_mouth: '😮', eyes: '👀', pray: '🙏', tada: '🎉', white_check_mark: '✅',
};
const CHECKS = new Set(['white_check_mark', '✅']);
// Threads their agent resolved, and when (src/agentlabels.js: in the inbox only, no ✅).
const agentResolved = new Map();
/**
 * Clef for the preview: the first candidate for an emoji name nobody has
 * (src/shortcodes.js), when its keywords have the name.
 */
const DEV_CLEF = {
  async run(model, { state, questions }) {
    const { criteria } = questions.emoji;
    if (!criteria.none) {
      // The composer's suggestions (rankEmoji): the candidates in their order, after a while.
      await new Promise((r) => {
        setTimeout(r, 500);
      });
      const keys = Object.keys(criteria);
      const probabilities = Object.fromEntries(keys.map((k, i) => [k, (keys.length - i) / 100]));
      return { answers: { emoji: { choice: 'e0', probabilities } } };
    }
    const code = (/:([^:]+):/.exec(state) || [])[1] || '';
    const e0 = questions.emoji.criteria.e0 || '';
    const choice = code && e0.includes(code) ? 'e0' : 'none';
    return { answers: { emoji: { choice, probabilities: { [choice]: 0.9 } } } };
  },
};
// The workspace's own emoji, as `emoji.list` gives it (GET /api/emoji/custom). `person` is one
// Slack has too, and in a local profile key (`local:person:…`); `53` is in a time (`09:53:22`).
const DEV_EMOJI = {
  53: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#7c3aed"/><text x="16" y="22" font-size="14" text-anchor="middle" fill="#fff">53</text></svg>')}`,
  person: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="#e8a33d"/><circle cx="16" cy="12" r="5" fill="#fff"/><path d="M7 26a9 9 0 0 1 18 0z" fill="#fff"/></svg>')}`,
  approved: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="#2eb67d"/><path d="M9 17l5 5 10-12" fill="none" stroke="#fff" stroke-width="4"/></svg>')}`,
};
const personNamed = (name) => [...store.people.values()].find((p) => p.name === name);
{
  const tom = personNamed('Tom Okafor');
  for (const entry of store.threads.values()) {
    for (const m of entry.messages) {
      if (/thank/i.test(m.body) && tom) {
        reactions.set(`${entry.key}|${m.id}`, [{ emoji: 'thumbsup', person: tom.id, at: m.at }]);
      }
    }
  }
  for (const entry of store.threads.values()) {
    // The big inbox (--big) comes with reactions of its own.
    for (const r of entry.reactionSeeds || []) {
      const who = [...store.people.values()].find((p) => p.key === r.by);
      const k = `${entry.key}|${r.id}`;
      const list = reactions.get(k) || [];
      reactions.set(k, [...list, { emoji: r.emoji, person: who.id, at: entry.row.any_at }]);
    }
  }
  const [done, byAgent] = [...store.threads.values()]
    .filter((e) => (store.labels.get(e.key)?.resolved_p ?? 0) >= 0.5 && e.row.root_at);
  if (done && tom) {
    reactions.set(`${done.key}|${done.row.root_id}`, [{ emoji: 'white_check_mark', person: tom.id, at: done.row.any_at }]);
  }
  // The next one its agent resolved: the ✅ button opens it again.
  if (byAgent) {
    agentResolved.set(byAgent.key, byAgent.row.any_at);
  }
}

// Shared drafts, one per thread, as src/drafts.js keeps them in D1 (the fixtures seed some).
const { drafts } = store;
const draftSummary = (d) => d && ({
  by: d.by,
  updated_at: d.updated_at,
  preview: d.body.length > 140 ? `${d.body.slice(0, 139)}…` : d.body,
});

function reactionsOn(key, id) {
  const out = [];
  for (const r of reactions.get(`${key}|${id}`) || []) {
    let e = out.find((x) => x.emoji === r.emoji);
    if (!e) {
      e = {
        emoji: r.emoji, count: 0, names: [], who: [], mine: false,
      };
      out.push(e);
    }
    // As src/api.js's `threadReactions`: each one's name, side and whether it is the viewer.
    const p = store.people.get(r.person);
    e.count += 1;
    if (p) {
      e.names.push(p.name);
      const me = r.person === ME ? { me: true } : {};
      e.who.push({ name: p.name, staff: Boolean(p.staff), ...me });
    }
    e.mine = e.mine || r.person === ME;
  }
  return out;
}

/** As src/resolve.js derives it from D1: staff ✅ on the root, the latest customer message. */
function resolutionOf(entry) {
  const checks = (reactions.get(`${entry.key}|${entry.row.root_id}`) || [])
    .filter((r) => CHECKS.has(r.emoji) && store.people.get(r.person)?.staff)
    .map((r) => ({ at: r.at, person: r.person, name: store.people.get(r.person).name }));
  if (agentResolved.has(entry.key)) {
    checks.push({
      at: agentResolved.get(entry.key), person: null, name: 'opspile agent', agent: true,
    });
  }
  const customerAt = entry.messages
    .filter((m) => m.author.kind === 'person' && !m.author.staff && !m.deletedAt)
    .map((m) => m.at).sort().pop() || null;
  return resolution({ checks, customerAt }, store.labels.get(entry.key) || null, ME);
}

function setReaction(entry, id, emoji, remove) {
  const k = `${entry.key}|${id}`;
  const list = (reactions.get(k) || []).filter((r) => !(r.emoji === emoji && r.person === ME));
  if (!remove) {
    list.push({ emoji, person: ME, at: new Date().toISOString() });
  }
  reactions.set(k, list);
}

// ---- live events -----------------------------------------------------------------------

function broadcast(team, event) {
  const data = JSON.stringify(event);
  for (const socket of sockets.get(team) || []) {
    socket.send(data);
  }
}

/** FLUSH_MS in src/room.js, which Node cannot import. */
const FLUSH_MS = 2000;

/**
 * ME's read, as a team's room has it (src/room.js): announced at once, written a while later,
 * then announced as written (`reads`). A page that reloads before then has the thread unread.
 */
function readInRoom(team, key, at) {
  broadcast(team, {
    type: 'read', person: ME, thread: key, at,
  });
  setTimeout(() => {
    store.read(ME, key, at);
    broadcast(team, { type: 'reads', reads: [{ person: ME, thread: key, at }] });
  }, FLUSH_MS);
}

// ---- API, the same shapes as src/api.js -----------------------------------------------

/** The members of a team, or of several (the personal view: all of ME's teams). */
function members(...teams) {
  return [...new Set(store.teams.filter((t) => teams.includes(t.slug)).flatMap((t) => t.members))]
    .map((id) => store.people.get(id))
    .map(({ id, name }) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** A person's identity key on a platform, like `messages.author_key`. */
const keyOf = (p, source) => `${source}:T-FAKE:${p ? p.key : 'bot'}`;

/** `/api/me`'s picture of the signed-in person (src/api.js `avatarOf`): a made-up face. */
const FACE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#8fb8de"/><circle cx="32" cy="25" r="12" fill="#f1d3b8"/><path d="M10 64c2-14 11-21 22-21s20 7 22 21z" fill="#35577d"/></svg>')}`;

/**
 * A made-up face for every other person (the rest show their initials, as people without a
 * picture do): FACE in a colour of their own, so avatars and notifications have pictures.
 */
const SHIRTS = ['#35577d', '#7d3557', '#357d4f', '#7d6a35', '#4f357d'];
function faceOf(p) {
  if (!p || p.id % 2) {
    return null;
  }
  const shirt = SHIRTS[p.id % SHIRTS.length];
  return FACE.replace(encodeURIComponent('#35577d'), encodeURIComponent(shirt));
}

/**
 * Profile cards for these identity keys, as src/profiles.js builds them from D1; with `emails`,
 * as /api/thread asks for staff, a person's full mail address too: their person's, so a Discord
 * account, which has no mail domain here as Discord shares no address, shows it as well.
 */
function profiles(keys, { emails = false } = {}) {
  const out = {};
  for (const k of new Set(keys.filter(Boolean))) {
    const [source, , who] = k.split(':');
    const p = [...store.people.values()].find((x) => x.key === who);
    const domain = p ? p.email.split('@').pop() : null;
    const partner = partnerOf(domain, store.partners);
    const relation = p && relationOf({}, { kind: 'person', staff: p.staff, email: p.email }, store.partners);
    // As src/partners.js `customerDomains`: a customer's person by their org's own domain.
    const customer = relation === 'customer' && p.org && ORG_TYPES[p.org] === undefined
      ? { org: p.org, name: ORG_NAMES[p.org] || p.org } : null;
    out[k] = p ? {
      name: p.name,
      avatar: faceOf(p),
      platform: source,
      kind: 'person',
      title: p.title || null,
      company: p.company || null,
      domain: source === 'discord' ? null : domain,
      ...(emails ? { email: p.email } : {}),
      relation,
      partner: partner ? partner.name : null,
      customer,
      teams: store.teams.filter((t) => t.members.includes(p.id)).map((t) => t.name),
    } : {
      name: 'Alertmanager', avatar: null, platform: source, kind: 'bot', relation: 'bot', teams: [],
    };
  }
  return out;
}

/** Thread participants and the customer's domain, the way src/api.js derives them. */
function people(entry) {
  const seen = new Map();
  for (const m of [...entry.messages].sort((a, b) => a.at.localeCompare(b.at))) {
    if (m.author.kind === 'person' && !m.deletedAt && !seen.has(m.author.name)) {
      seen.set(m.author.name, [...store.people.values()].find((p) => p.name === m.author.name));
    }
  }
  const domains = [...seen.values()].filter((p) => p && !p.staff).map((p) => p.email.split('@').pop());
  return {
    participants: [...seen].slice(0, 5).map(([name, p]) => ({
      name, staff: Boolean(p?.staff), avatar: faceOf(p), key: p ? keyOf(p, entry.ch.source) : null,
    })),
    customerDomain: domains[0] || null,
  };
}

/** The channels ME posted or was mentioned in, as `source:channelId`: the personal view's. */
/** Whether a person counts as in the channel of `entry`: listed there, or posted there. */
function channelMember(entry) {
  const posted = new Set([...store.threads.values()]
    .filter((t) => t.ch.channelId === entry.ch.channelId)
    .flatMap((t) => t.messages.map((m) => m.author && m.author.name)));
  const listed = new Set(entry.ch.members || []);
  return (p) => listed.has(p.key) || posted.has(p.name);
}

/**
 * As src/invite.js answers a Slack post: the Adobe people it mentions who are not in the
 * channel were added to it first (`invited`), but not those of another workspace of the org
 * (`elsewhere`, `uninvited`). They stay out here, so the case shows again.
 */
function invitedFor(entry, mentions) {
  if (!entry || entry.row.source !== 'slack') {
    return {};
  }
  const inChannel = channelMember(entry);
  const ids = new Set((mentions || []).map((m) => String(m.id || m)));
  const out = [...store.people.values(), ...store.members]
    .filter((p) => p.staff && p.id !== ME && ids.has(`slack-${p.key}`) && !inChannel(p));
  const invited = out.filter((p) => !p.elsewhere).map((p) => ({ id: `slack-${p.key}`, name: p.name }));
  const uninvited = out.filter((p) => p.elsewhere)
    .map((p) => ({ id: `slack-${p.key}`, name: p.name, error: 'org_user_not_in_team' }));
  return {
    ...(invited.length ? { invited } : {}), ...(uninvited.length ? { uninvited } : {}),
  };
}

/**
 * Whom a post in `entry` mentions who may never see it, as src/reminders.js says (fixtures:
 * `quiet`, days since their last post; `answers`, the mention model's odds), and the post's
 * link on its platform.
 */
function remindersFor(entry, mentions, id) {
  const ids = new Set((mentions || []).map((m) => String(m.id || m)));
  const source = entry ? entry.row.source : null;
  // The odds are for people not in the thread yet.
  const here = new Set((entry ? entry.messages : []).map((m) => m.author && m.author.name));
  const reminders = [...store.people.values()]
    .filter((p) => p.staff && p.id !== ME && ids.has(`${source}-${p.key}`)
      && (p.quiet || (p.answers && !here.has(p.name))))
    .map((p) => (p.quiet ? {
      id: `${source}-${p.key}`, name: p.name, why: 'quiet', said: `has not posted for ${Math.round(p.quiet / 7)} weeks`, days: p.quiet, odds: null,
    } : {
      id: `${source}-${p.key}`, name: p.name, why: 'unlikely', said: 'answers about a third of mentions', days: 1, odds: p.answers,
    }));
  if (!reminders.length) {
    return {};
  }
  const link = source === 'slack'
    ? `https://example.slack.com/archives/${entry.ch.channelId}/p${String(id).replace('.', '')}`
    : `https://teams.microsoft.com/l/message/${encodeURIComponent(entry.ch.channelId)}/${encodeURIComponent(id)}`;
  return { reminders, permalink: link };
}

/**
 * As src/post.js `mentionedOutside` and `mailOutside` answer a Teams post: the people it
 * mentions who are not in the Teams team, where its members are listed (`CHANNELS[…].members`),
 * and the text with those of a known address as that address. An `@admin-bot add` of them asks
 * for them: nothing to say of those.
 */
function outsideFor(entry, mentions, reply) {
  if (!entry || entry.row.source !== 'teams' || !entry.ch.members) {
    return { text: reply, outside: {} };
  }
  const inChannel = channelMember(entry);
  const ids = new Set((mentions || []).map((m) => String(m.id || m)));
  const found = [...store.people.values(), ...store.members]
    .filter((p) => ids.has(`teams-${p.key}`) && !inChannel(p));
  let written = reply;
  for (const p of found.filter((x) => x.email).sort((a, b) => b.name.length - a.name.length)) {
    written = written.split(`@${p.name}`).join(p.email);
  }
  const command = /^@admin-bot\s+(add|invite)\b/i.test(written);
  const outside = found
    .filter((p) => !(p.email && command))
    .map((p) => ({ name: p.name, ...(p.email ? { email: p.email, asEmail: true } : {}) }));
  return { text: written, outside: outside.length ? { outside } : {} };
}

/** The channels ME may start a thread in, latest activity first, as src/post.js lists them. */
function postable() {
  const mine = myChannels();
  const latest = (e) => e.row.last_at || e.row.any_at;
  const channels = new Map();
  [...store.threads.values()].sort((a, b) => String(latest(b)).localeCompare(String(latest(a))))
    .filter(({ ch }) => (ch.kind || 'channel') === 'channel' && ch.source !== 'discord'
      && (inTeam(ch.team) || mine.has(`${ch.source}:${ch.channelId}`)))
    .forEach(({ ch, row }) => channels.set(`${ch.source}:${row.tenant}:${ch.channelId}`, ch));
  return channels;
}

/** As src/channelrefs.js's nameChannelIds: Slack channel ids (`#C…`) as the channels' names. */
function nameIds(s) {
  if (!s) {
    return s;
  }
  const names = new Map([...store.threads.values()].map((e) => [e.ch.channelId, e.ch.name]));
  return String(s).replace(CHANNEL_REF, (m, before, token) => (SLACK_CHANNEL_ID.test(token)
    && names.has(token) ? `${before}#${names.get(token)}` : m));
}

/**
 * Unread threads in Dana's team inboxes that her personal view does not show, as
 * src/api.js's `unreadElsewhere`: alerts count, a channel she posted or was mentioned in
 * does not. The preview files each channel under one team.
 */
function elsewhereCounts() {
  const channels = myChannels();
  const mine = store.teams.filter((t) => t.members.includes(ME));
  const rows = [...store.threads.values()].map((e) => e.row).filter((r) => r.kind !== 'ignore');
  const unread = (r) => {
    const last = r.kind === 'alert' ? r.any_at : r.last_at;
    if (!last) {
      return false;
    }
    const mark = store.watermarks.get(`${ME}|${r.thread}`);
    return !(mark && mark.read_at >= last);
  };
  const inPersonal = (r) => r.kind !== 'alert' && channels.has(`${r.source}:${r.channel_id}`);
  return mine.map((t) => ({
    slug: t.slug,
    name: t.name,
    members: t.members.length,
    unread: rows.filter((r) => r.team === t.slug && unread(r) && !inPersonal(r)).length,
  })).filter((t) => t.unread > 0);
}

/** What the fake channel's threads show, likeliest first (thread_tech, in production). */
const channelTech = (entry) => (entry.ch.tech || [])
  .map((tech, i) => ({ tech, p: 0.95 - i * 0.05 }));

/**
 * As src/threads.js's `unreadInYours`: what the red badge counts, per thread, for the viewer:
 * unread messages that mention them, and in a thread they posted or were mentioned in (a
 * re-threaded group being one), the messages from someone else since they first were: people's
 * and bots' (the opspile app's reply), not system notices, nor what they posted as the app.
 */
function unreadInYours(rows) {
  const { name } = store.people.get(ME);
  const groupOf = (r) => r.logical_thread || r.thread;
  const live = (r) => store.threads.get(r.thread).messages.filter((m) => !m.deletedAt);
  const mentioned = (r) => store.mentions.filter((m) => m.thread === r.thread && m.person === ME)
    .map((m) => m.at);
  const since = new Map();
  for (const r of rows) {
    const ats = [...live(r).filter((m) => m.author.name === name).map((m) => m.at)]
      .concat(mentioned(r));
    for (const at of ats) {
      if (!since.has(groupOf(r)) || at < since.get(groupOf(r))) {
        since.set(groupOf(r), at);
      }
    }
  }
  // Someone else's: a person's, or a bot's but what the viewer posted as the opspile app.
  const fromOther = (r, m) => (m.author.kind === 'person' && m.author.name !== name)
    || (m.author.kind === 'bot' && !store.appPosts.has(`${r.thread}|${m.id}`));
  const out = new Map();
  for (const r of rows) {
    const from = since.get(groupOf(r));
    const read = store.watermarks.get(`${ME}|${r.thread}`)?.read_at;
    const mine = new Set(mentioned(r));
    const n = from ? live(r).filter((m) => m.at >= from && (!read || m.at > read)
      && (mine.has(m.at) || fromOther(r, m))).length : 0;
    if (n) {
      out.set(r.thread, n);
    }
  }
  return out;
}

/** As src/threads.js's `botReplies`: a bot's message after the last person's, for its row. */
function botReply(t) {
  const live = store.threads.get(t.thread).messages.filter((m) => !m.deletedAt)
    .sort((a, b) => a.at.localeCompare(b.at));
  const m = live[live.length - 1];
  return m && m.author.kind === 'bot' && m.at > (t.last_at || '')
    ? { bot_reply: { who: m.author.name, text: previewOf(m.body), at: m.at } } : {};
}

/** As src/waiting.js's `waitingThreads`: Dana's threads with messages for her, latest first. */
function waitingThreads() {
  const rows = [...store.threads.values()].map((e) => e.row)
    .filter((r) => r.kind !== 'alert' && r.kind !== 'ignore' && !r.imported);
  const counts = unreadInYours(rows);
  return rows.filter((r) => counts.get(r.thread))
    .sort((a, b) => String(b.any_at).localeCompare(String(a.any_at)))
    .map((r) => ({
      thread: r.thread,
      entry: r.logical_thread || r.thread,
      team: r.team,
      org: r.org,
      n: counts.get(r.thread),
    }));
}

/**
 * Dana's standing with the customers (src/standing.js): her posting hours of the last REGULAR_DAYS
 * by customer, and the customers of the mentions of her of the last QUIET_DAYS, with those she
 * starred.
 */
function standing() {
  const { name } = store.people.get(ME);
  const day = 24 * 60 * 60 * 1000;
  const since = new Date(Date.now() - REGULAR_DAYS * day).toISOString();
  const quiet = new Date(Date.now() - QUIET_DAYS * day).toISOString();
  const posted = new Map();
  const marks = customerMarks();
  for (const e of store.threads.values()) {
    for (const m of e.row.org ? e.messages : []) {
      const mark = marks.get(e.row.org) || {};
      if (m.author.name === name && !m.deletedAt && m.at >= since) {
        const hour = m.at.slice(0, 13);
        const r = posted.get(`${e.row.org} ${hour}`) || {
          org: e.row.org, hour, n: 0, w: 0, seen: 0,
        };
        r.n += 1;
        r.drafted = (r.drafted || 0) + (store.accepted.has(`${e.key}|${m.id}`) ? 1 : 0);
        r.w = Math.max(r.w, m.at > (mark.unstarred_at || '') && m.at > (mark.muted_at || '') ? 1 : 0);
        r.seen = Math.max(r.seen, m.at > (mark.muted_at || '') ? 1 : 0);
        posted.set(`${e.row.org} ${hour}`, r);
      }
    }
  }
  // The mentions of her of the last QUIET_DAYS, since she muted their customer if she did.
  const named = store.mentions.filter((m) => m.person === ME && m.at >= quiet)
    .map((m) => ({ at: m.at, org: store.threads.get(m.thread)?.row.org }))
    .filter((m) => m.org && m.at > mutedAt(m.org)).map((m) => m.org);
  // An hour of only drafts she accepted counts for half (src/drafted.js `halveDrafted`).
  const rows = [...posted.values()];
  const drafted = rows.map((r) => ({ org: r.org, hour: r.hour, n: r.drafted }));
  const starred = [...marks.values()].filter((u) => u.starred_at).map((u) => u.org);
  return withStarred(standingOf(halveDrafted(rows, drafted), named), starred);
}

/**
 * As src/threadlinks.js: the orgs the fixtures link threads `keys` with (`linkedOrgsOf`), and the
 * threads possibly about the same issue (`entryLinks`), those the viewer may not see unnamed.
 */
function linkedOf(keys) {
  const rows = store.threadOrgs.filter((r) => keys.includes(r.thread) && !r.dismissed);
  const shape = (r) => ({
    slug: r.org, name: r.name, icon: r.icon, role: r.role, p: r.p, via: r.via,
  });
  const about = rows.filter((r) => r.role === 'about').map(shape);
  const withs = rows.filter((r) => r.role !== 'about').map(shape);
  return about.length || withs.length ? { about, with: withs } : null;
}
function relatedOf(keys) {
  return store.threadLinks.filter((l) => !l.dismissed && (keys.includes(l.a) || keys.includes(l.b)))
    .map((l) => {
      const other = store.threads.get(keys.includes(l.a) ? l.b : l.a);
      if (!other) {
        return null;
      }
      const r = other.row;
      const seen = maySee(other);
      return {
        thread: r.thread,
        score: l.score,
        p: l.p,
        via: l.via || [],
        facts: l.facts ?? null,
        // The facts both name: their values only to who may see the other thread.
        shared: (l.shared || []).map((x) => (seen ? x : { field: x.field })),
        org: r.org,
        org_name: ORG_NAMES[r.org] || null,
        org_icon: { agency: 'agency.example', acme: 'acme.example' }[r.org] || null,
        org_type: ORG_TYPES[r.org] || 'customer',
        team: r.team,
        source: r.source,
        channel_name: r.channel_name,
        last_at: r.last_at,
        can_see: Boolean(seen),
        ...(seen ? {
          title: store.labels.get(r.thread)?.title || r.title, permalink: r.permalink,
        } : {}),
      };
    }).filter(Boolean);
}

/**
 * As src/hunches.js `hunchesOf`: the fixtures' hunches the threads `keys` are in, their threads
 * the viewer may not see counted, the facts' values only where a thread they may see names one.
 */
function hunchesOf(keys) {
  return (store.hunches || []).filter((h) => h.members.some((m) => keys.includes(m.entry)))
    .map((h) => {
      const seen = new Set();
      const episodeOf = new Map((h.signals || []).map((e) => [e.grp, e]));
      const threads = h.members.map((m) => {
        const other = store.threads.get(m.entry);
        const e = episodeOf.get(m.entry);
        if (!other && e) {
          return {
            thread: m.entry,
            signal: true,
            hub: true,
            score: m.score,
            p: m.p,
            shown: !m.dismissed && m.p >= 0.5,
            dismissed: Boolean(m.dismissed),
            team: null,
            org_type: 'signal',
            source: e.source_kind,
            last_at: e.start,
            can_see: true,
            title: e.title,
            source_name: e.source_name,
            scope: e.scope,
            url: e.url || null,
          };
        }
        if (!other) {
          return null;
        }
        const r = other.row;
        const may = Boolean(maySee(other));
        if (may) {
          seen.add(m.entry);
        }
        return {
          thread: m.entry,
          ...(e ? { alert: true, count: e.count, usual: e.usual } : {}),
          hub: m.hub,
          score: m.score,
          p: m.p,
          shown: !m.dismissed && m.p >= 0.5,
          dismissed: Boolean(m.dismissed),
          team: r.team,
          org_type: ORG_TYPES[r.org] || 'customer',
          source: r.source,
          last_at: r.last_at,
          can_see: may,
          ...(may ? {
            title: store.labels.get(r.thread)?.title || r.title,
            org: r.org,
            org_name: ORG_NAMES[r.org] || null,
            org_icon: null,
            channel_name: r.channel_name,
          } : {}),
        };
      }).filter(Boolean);
      const central = threads.find((t) => t.can_see && t.thread === h.central);
      return {
        id: h.id,
        via: h.via,
        alerts: Boolean(h.alerts),
        status: h.status,
        shown: h.status === 'confirmed' || (h.status === 'open' && h.p >= 0.5),
        p: h.p,
        first_at: h.first_at,
        last_at: h.last_at,
        orgs: h.orgs,
        title: central ? central.title : null,
        threads,
        count: threads.filter((t) => t.shown).length,
        unseen: threads.filter((t) => t.shown && !t.can_see).length,
        facts: h.facts.map((f) => (f.entries.some((e) => seen.has(e))
          ? { field: f.field, value: f.value, w: f.w } : { field: f.field, w: f.w })),
        // An alert hunch's signals are its threads; another's, what started about then.
        signals: h.alerts ? [] : h.signals,
        signals_at: h.signals_at,
        version: h.updated_at,
      };
    });
}

/** A team's inbox, or with `personal` (no team) the personal view, as src/api.js's `inbox`. */
function inbox(team, before = null, personal = false, only = null, limit = null, fade = true) {
  // `limit`, as the Worker takes it: 1 to 300, the page size without one.
  const size = Math.max(1, Math.min(300, Number(limit) || INBOX_PAGE));
  const latest = (r) => r.last_at || r.any_at || '';
  const mine = store.teams.filter((t) => t.members.includes(ME)).map((t) => t.slug);
  const channels = personal ? listedChannels() : null;
  const everywhere = personal ? myChannels() : null;
  const starred = personal ? new Set([...customerMarks().values()]
    .filter((u) => u.starred_at).map((u) => u.org)) : null;
  const muted = personal ? new Set(mutedNow()) : null;
  // Whichever team the channels are filed under; none of a customer she muted (src/shares.js
  // `inPersonalInbox`). Search (`fade` false) has every channel she was ever in, faded or not.
  const place = (r) => `${r.source}:${r.channel_id}`;
  const listed = (r) => (fade ? channels.recent.has(place(r)) || channels.own.has(r.thread)
    || channels.own.has(r.logical_thread) || (starred.has(r.org) && everywhere.has(place(r)))
    : everywhere.has(place(r)));
  const inScope = (r) => (personal
    ? r.kind !== 'alert' && !muted.has(r.org)
      && (listed(r) || followedByMe(store.threads.get(r.thread)))
    : r.team === team);
  // Paged by inbox entry, as src/api.js's: a re-threaded group counts once, by its latest member.
  const groupOf = (r) => r.logical_thread || r.thread;
  const entries = [...store.threads.values()]
    .map((e) => e.row)
    .filter((r) => inScope(r) && r.kind !== 'ignore' && (!only || only.has(groupOf(r))));
  const groups = [...Map.groupBy(entries, groupOf)]
    .map(([g, ms]) => ({ g, latest: ms.map(latest).sort().pop() }))
    .sort((a, b) => b.latest.localeCompare(a.latest) || b.g.localeCompare(a.g));
  const [at, key] = before ? String(before).split('|') : [null, null];
  const after = at === null ? groups
    : groups.filter((x) => x.latest < at || (x.latest === at && x.g < key));
  const pageGroups = only ? after : after.slice(0, size);
  const lastGroup = pageGroups[pageGroups.length - 1];
  const page = { next: after.length > size && lastGroup ? `${lastGroup.latest}|${lastGroup.g}` : null };
  const onPage = new Set(pageGroups.map((x) => x.g));
  const rows = entries.filter((r) => onPage.has(groupOf(r)))
    .map((r) => ({
      ...r, root_known: r.root_at !== null, org_type: ORG_TYPES[r.org] || 'customer',
    }));
  const scope = personal ? mine : [team];
  // The viewer's own marks and mentions count, on a team or not.
  const teamIds = new Set([ME, ...members(...scope).map((m) => m.id)]);
  const keys = new Set(rows.map((r) => r.thread));
  // As in src/api.js: the team's marks, plus every staff member's (for "unseen by Adobe").
  const marks = [...store.watermarks.values()]
    .filter((w) => keys.has(w.thread)
      && (teamIds.has(w.person) || store.people.get(w.person).staff))
    .map((w) => ({
      person: w.person,
      thread: w.thread,
      read_at: w.read_at,
      staff: store.people.get(w.person).staff ? 1 : 0,
      in_team: teamIds.has(w.person) ? 1 : 0,
    }));
  const mentions = store.mentions.filter((m) => keys.has(m.thread) && teamIds.has(m.person));
  const byName = new Map([...store.people.values()].map((p) => [p.name, p]));
  // A re-threaded group is one entry, as src/api.js folds it.
  const threads = fold(readState(rows, marks, mentions, ME, unreadInYours(rows))
    .map((t) => ({
      ...t,
      label: store.labels.get(t.thread) || null,
      tech: store.threads.get(t.thread).ch.tech || [],
      ...people(store.threads.get(t.thread)),
      posters: [...new Set(store.threads.get(t.thread).messages
        .map((m) => byName.get(m.author.name)?.id).filter(Boolean))],
      // A bot's reply after the last person's message (src/threads.js botReplies).
      ...botReply(t),
      mentioned: store.mentions.filter((m) => m.thread === t.thread)
        .map((m) => ({ person: m.person, staff: Boolean(store.people.get(m.person)?.staff) })),
      reactions: Object.values(store.threads.get(t.thread).messages
        .flatMap((m) => reactionsOn(t.thread, m.id))
        .reduce((acc, r) => ({
          ...acc, [r.emoji]: { emoji: r.emoji, count: (acc[r.emoji]?.count || 0) + r.count },
        }), {})),
      resolution: resolutionOf(store.threads.get(t.thread)),
      draft: draftSummary(drafts.get(t.thread)) || null,
    })))
    // As src/api.js: the agent's answers to the viewer in a sidebar they have not seen.
    .map((t) => {
      const sideNew = [t.thread, ...(t.members || []).map((m) => m.thread)]
        .flatMap((k) => store.sidebars.get(k) || [])
        .filter((m) => m.role === 'agent' && m.unseen && m.to === ME).map((m) => m.id);
      return sideNew.length ? { ...t, sideNew: [...new Set(sideNew)] } : t;
    })
    // src/api.js's `resolution` is made from these; here `resolutionOf` did it already.
    .map(({ resolutionFacts: _, ...t }) => ({
      ...t, waiting_on: waitingOn(t), title: nameIds(t.title), last_text: nameIds(t.last_text),
    }))
    // As src/api.js: what a thread is linked with across a partner and its customers.
    .map((t) => {
      const linked = linkedOf([t.thread, ...(t.members || []).map((m) => m.thread)]);
      return linked ? { ...t, linked } : t;
    });
  return {
    team: personal ? null : team,
    personal,
    me: { id: ME, name: store.people.get(ME).name, readonly: false },
    profiles: profiles(threads.flatMap((t) => t.participants.map((p) => p.key))),
    people: Object.fromEntries([...store.people.values()]
      .map((p) => [p.id, {
        name: p.name, staff: p.staff, relation: relationOf({}, p, store.partners),
      }])),
    teams: Object.fromEntries(store.teams.filter((t) => t.members.includes(ME))
      .map((t) => [t.slug, { name: t.name, members: t.members }])),
    members: members(...scope),
    vocab: vocabNames,
    // Each customer's stack, from its drawing (src/orgstacks.js).
    stacks: Object.fromEntries([...new Set(threads.map((t) => t.org))]
      .filter((org) => orgStacks[org]).map((org) => [org, orgStacks[org]])),
    threads,
    page,
    ...(personal && !only && !page.next ? { elsewhere: elsewhereCounts() } : {}),
    ...(personal && !only && !before ? { standing: standing() } : {}),
  };
}

// Entries Dana dismissed from "Needs a hand" (POST /api/hand/dismiss; src/hand.js): entry key to
// when. Kept in memory: a restart brings them back.
const handDismissed = new Map();

/** The keys of the entry `g` (a group's key, or a thread's): its members', and its own. */
const handMembers = (g) => [...new Set([g, ...[...store.threads.values()]
  .filter((e) => e.row.logical_thread === g).map((e) => e.key)])];

/** Which of Dana's follows entry `g`'s members match, as src/hand.js `matches` finds them. */
function handMatches(g) {
  const by = followsBy();
  const mine = follows();
  const out = new Map();
  const add = (kind, target) => out.set(`${kind}:${target}`, { kind, target: String(target) });
  for (const key of handMembers(g)) {
    const e = store.threads.get(key);
    const { tech, areas } = showsOf(e);
    tech.filter((t) => mine.includes(t)).forEach((t) => add('tech', t));
    if (by.org.includes(e.row.org)) {
      add('org', e.row.org);
    }
    areas.filter((a) => by.area.includes(a)).forEach((a) => add('area', a));
    for (const id of by.person) {
      if (e.messages.some((m) => store.people.get(id)?.name === m.author.name)) {
        add('person', id);
      }
    }
    if (by.thread.includes(e.row.thread)) {
      add('thread', e.row.thread);
    }
  }
  return [...out.values()];
}

/**
 * GET /api/inbox?view=hand as src/hand.js answers it: Dana's personal view's entries that wait on
 * us in what she follows, with `hand` (what matched, and how often Adobe answered). The overdue
 * threshold is the page's.
 */
async function handNow(req, as) {
  const since = Date.now() - HAND_DAYS * 24 * 60 * 60 * 1000;
  const groupOf = (r) => r.logical_thread || r.thread;
  const keys = new Set();
  for (const e of store.threads.values()) {
    const { row } = e;
    const active = Date.parse(row.last_at || row.any_at);
    if (!['alert', 'ignore'].includes(row.kind) && !row.imported && e.ch.source !== 'discord'
      && followedByMe(e) && active >= since
      && !handMembers(groupOf(row)).some((k) => handDismissed.has(k))) {
      keys.add(groupOf(row));
    }
  }
  const view = inbox(null, null, true, keys, 300);
  const names = (await followsNow(req)).names || {};
  const threads = [];
  for (const t of view.threads) {
    const group = handMembers(t.thread).map((k) => store.threads.get(k)).filter(Boolean);
    const signals = group.flatMap((e) => e.messages
      .flatMap((m) => reactions.get(`${e.key}|${m.id}`) || []))
      .map((r) => ({
        signal: signalOf(r.emoji),
        person: r.person,
        staff: Boolean(store.people.get(r.person)?.staff),
        at: r.at,
      }))
      .filter((x) => x.signal);
    const entry = { ...t, signals };
    const staff = group.reduce((n, e) => n + e.messages.filter((m) => m.author.kind === 'person'
      && m.author.staff && !m.deletedAt).length, 0);
    const sig = signalsOf(entry, as ? as.id : ME);
    const first = store.threads.get(t.thread);
    if (t.waiting_on === 'us' && !t.imported && !isResolved(t.resolution?.verdict, t.label)
      && !sig.others && (staff < IN_HAND || sig.help)
      && (first.ch.source === 'portal' ? mayPost(first) : mayWork(first))) {
      threads.push({
        ...t,
        signals,
        hand: {
          reasons: handMatches(t.thread)
            .map((r) => ({ ...r, name: names[`${r.kind}:${r.target}`] || r.target })),
          staff,
          send: first.ch.source === 'portal' ? 'portal' : 'person',
          // The made-up Dana has both accounts connected, except the other Slack org's.
          ...(first.ch.source === 'slack' && first.ch.tenant === OTHER_SLACK_TENANT
            ? { connect: true } : {}),
        },
      });
    }
  }
  return { ...view, threads: threads.slice(0, HAND_MAX) };
}

/**
 * GET /api/search, made up: words in the title, channel or customer as src/search.js finds
 * them, a message with every word as the full-text index would find it, some of them for what
 * the vectors would, the best message as the snippet.
 */
function search(team, q, personal = false) {
  const query = String(q || '').replace(/\s+/g, ' ').trim();
  const words = terms(query);
  const share = (s) => {
    const t = String(s || '').toLowerCase();
    return words.length ? words.filter((w) => t.includes(w)).length / words.length : 0;
  };
  const hits = [];
  // The channels of the personal view, of every team.
  const channels = myChannels();
  const inPersonal = (r) => channels.has(`${r.source}:${r.channel_id}`);
  const rows = [...store.threads.values()].map((e) => e.row)
    .filter((r) => (personal ? inPersonal(r) : r.team === team)
      && r.kind !== 'ignore' && words.length);
  for (const r of rows) {
    const title = share(r.title);
    const all = share(`${r.title} ${r.channel_name} ${r.org}`) === 1;
    const best = [...store.files.entries()]
      .filter(([path]) => path.startsWith(r.path))
      .map(([, body]) => parse(body))
      .filter((f) => f && f.meta.author?.kind !== 'system' && !f.meta.deletedAt)
      .map((f) => ({ f, score: share(f.body) }))
      .sort((a, b) => b.score - a.score)[0];
    const said = best && best.score === 1 ? 1 : 0;
    const topic = best && best.score > 0 && !said ? 0.6 + 0.2 * best.score : 0;
    const fact = (store.facts.get(r.thread) || []).find((x) => share(x.value) === 1);
    if (!all && !topic && !said && !fact) {
      // eslint-disable-next-line no-continue
      continue;
    }
    const score = topic + 0.7 * said + (all ? 0.8 * title + 0.5 * (1 - title) : 0)
      + (fact ? 0.4 : 0);
    hits.push({
      // A re-threaded group is one entry, under its first thread's key, as src/search.js finds it.
      thread: r.logical_thread || r.thread,
      score: Math.round(score * 1000) / 1000,
      matched: [all && title > 0 && 'title', all && title < 1 && 'place', fact && 'fact', said && 'text', topic && 'topic'].filter(Boolean),
      ...(fact ? { fact: { field: fact.field, value: fact.value } } : {}),
      ...(topic || said ? {
        snippet: {
          message: `${best.f.meta.thread}|${best.f.meta.id}`,
          author: best.f.meta.author.name,
          at: best.f.meta.at,
          text: snippet(best.f.body, words),
        },
      } : {}),
    });
  }
  hits.sort((a, b) => b.score - a.score);
  // The best hit of each entry.
  const firsts = hits.filter((h, i) => hits.findIndex((x) => x.thread === h.thread) === i);
  hits.splice(0, hits.length, ...firsts);
  const view = inbox(team, null, personal, new Set(hits.map((h) => h.thread)), null, false);
  const shown = new Set(view.threads.map((t) => t.thread));
  return {
    ...view, q: query, words, hits: hits.filter((h) => shown.has(h.thread)).slice(0, 30),
  };
}

/**
 * GET /api/search/names, made up from the fake threads as src/searchnames.js builds them from D1:
 * their customers, channels, Adobe's people and the customers' people, with their inboxes.
 */
function searchNamesOf() {
  const teams = store.teams.map((t) => t.slug).sort();
  const names = new Map();
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const add = (key, base, r) => {
    const n = names.get(key) || {
      ...base, n: 0, at: null, teams: new Set(),
    };
    n.teams.add(teams.indexOf(r.team));
    n.n += r.kind === 'channel' && r.last_at >= since ? 1 : 0;
    n.at = !n.at || r.last_at > n.at ? r.last_at : n.at;
    names.set(key, n);
  };
  const everyone = [...store.people.values()];
  const posters = (e, r) => {
    for (const m of e.messages) {
      const p = m.author?.kind === 'person' && everyone.find((x) => x.name === m.author.name);
      const account = p && `${r.source}:${r.tenant}:${p.key}`;
      if (p && p.staff) {
        add(`person:${p.id}`, { k: 'person', id: String(p.id), name: p.name }, r);
      } else if (p) {
        add(`account:${account}`, {
          k: 'account', id: account, name: p.name, src: r.source, ...(p.org ? { org: p.org } : {}),
        }, r);
      }
    }
  };
  for (const e of store.threads.values()) {
    const r = e.row;
    if (r.kind !== 'ignore') {
      if (r.org && r.org !== '_unassigned') {
        add(`org:${r.org}`, {
          k: 'org', id: r.org, name: ORG_NAMES[r.org] || r.org, type: ORG_TYPES[r.org] || 'customer',
        }, r);
      }
      const channel = `${r.source}:${r.tenant}:${r.channel_id}`;
      // Its group as channels.group_name has it: the Teams team, or a portal channel's customer.
      const group = e.ch?.teamId
        ? e.ch.groupName || store.teams.find((t) => t.slug === e.ch.team)?.name : e.ch?.groupName;
      add(`channel:${channel}`, {
        k: 'channel',
        id: channel,
        name: r.channel_name || r.channel_id,
        src: r.source,
        ...(r.org ? { org: r.org } : {}),
        ...(group ? { group } : {}),
      }, r);
      posters(e, r);
    }
  }
  return {
    v: 1,
    at: new Date().toISOString(),
    teams,
    names: [...names.values()].map((n) => ({
      ...n, at: n.at && n.at.slice(0, 10), teams: [...n.teams].filter((i) => i >= 0).sort(),
    })),
  };
}

/**
 * GET /api/search with `in=`, made up as src/searchentity.js finds them: the threads of a
 * customer, a channel, or a person's (by the name of their posts), latest first.
 */
function searchEntity(team, q, entity, personal = false) {
  const at = String(entity).indexOf(':');
  const kind = String(entity).slice(0, at);
  const id = String(entity).slice(at + 1);
  const person = kind === 'person' ? store.people.get(Number(id))
    : kind === 'account' && [...store.people.values()].find((p) => id.endsWith(`:${p.key}`));
  const channels = myChannels();
  const said = new Map();
  const inView = (r) => r.kind !== 'ignore'
    && (personal ? channels.has(`${r.source}:${r.channel_id}`) : r.team === team);
  const has = (e) => {
    const r = e.row;
    if (kind === 'org') {
      return r.org === id;
    }
    if (kind === 'channel') {
      return `${r.source}:${r.tenant}:${r.channel_id}` === id;
    }
    const theirs = e.messages.filter((m) => person && m.author?.name === person.name);
    said.set(r.thread, theirs[theirs.length - 1]);
    return theirs.length > 0;
  };
  const rows = [...store.threads.values()].filter((e) => inView(e.row) && has(e))
    .map((e) => e.row).sort((a, b) => String(b.last_at).localeCompare(String(a.last_at)));
  const hits = [...new Map(rows.map((r) => [r.logical_thread || r.thread, r])).entries()]
    .map(([key, r], i) => {
      const m = said.get(r.thread);
      return {
        thread: key,
        score: 1 - i / (rows.length + 1),
        matched: [kind],
        ...(m && m.body ? {
          snippet: {
            message: `${r.thread}|${m.id}`, author: null, at: m.at, text: snippet(m.body, []),
          },
        } : {}),
      };
    });
  const view = inbox(team, null, personal, new Set(hits.map((h) => h.thread)), null, false);
  const shown = new Set(view.threads.map((t) => t.thread));
  return {
    ...view,
    q,
    words: [],
    entity,
    hits: hits.filter((h) => shown.has(h.thread)).slice(0, 30),
    kb: [],
  };
}

/**
 * GET /api/search's `kb`, made up: the concepts of the fake knowledge bases of `teams` and of
 * the customers of their threads with every word somewhere, as src/kbsearch.js finds them by
 * their words (the preview has no vectors).
 */
async function searchKb(teams, q) {
  const words = terms(String(q || '').replace(/\s+/g, ' ').trim());
  const orgs = new Set([...store.threads.values()].map((e) => e.row)
    .filter((r) => teams.includes(r.team)).map((r) => r.org));
  const bases = words.length ? kb.list()
    .filter((b) => (b.kind === 'team' ? teams.includes(b.slug) : orgs.has(b.slug))) : [];
  const hits = [];
  for (const b of bases) {
    // eslint-disable-next-line no-await-in-loop
    for (const f of await kb.files(b.repo)) {
      // eslint-disable-next-line no-await-in-loop
      const c = conceptOf(f.path, (await kb.read(b.repo, f.path)).text);
      const hay = c && `${c.title} ${c.aliases || ''} ${c.type || ''} ${c.tags || ''} ${c.description || ''} ${c.body}`.toLowerCase();
      if (hay && words.every((w) => hay.includes(w))) {
        hits.push(conceptHit({ ...c, repo: b.repo, path: f.path }, b, words, { all: true }));
      }
    }
  }
  return bestHits(hits);
}

function editableOf(meta, source) {
  if (meta.deletedAt || meta.author.kind === 'system') {
    return null;
  }
  if (store.appPosts.has(`${meta.thread}|${meta.id}`)) {
    return 'app';
  }
  const mine = meta.author.kind === 'person' && meta.author.name === store.people.get(ME).name;
  return mine && source !== 'discord' ? 'user' : null;
}

/** As src/slacklinks.js: Slack permalinks in the texts, matched to messages in the store. */
function slackLinksFor(bodies) {
  const index = new Map();
  for (const entry of store.threads.values()) {
    if (entry.ch.source === 'slack') {
      for (const m of entry.messages.filter((msg) => !msg.deletedAt)) {
        const person = [...store.people.values()].find((p) => p.name === m.author.name);
        index.set(`${entry.ch.channelId}:${m.id}`, {
          channel: entry.ch.channelId,
          id: m.id,
          thread: entry.key,
          at: m.at,
          author: m.author.name || null,
          authorKey: m.author.kind === 'system' ? null : keyOf(person, entry.ch.source),
          preview: previewOf(m.body || ''),
        });
      }
    }
  }
  return slackMessageRefs(bodies).map((r) => index.get(`${r.channel}:${r.id}`)).filter(Boolean);
}

/** As src/channelrefs.js: the channels the texts name, and where the viewer finds them. */
function channelRefs(source, texts) {
  const { ids, names } = channelTokens(texts);
  const channels = new Map([...store.threads.values()].map((e) => [`${e.ch.source}:${e.ch.channelId}`, e.ch]));
  const mine = myChannels();
  const teams = store.teams.filter((t) => t.members.includes(ME)).map((t) => t.slug);
  return [...channels.values()]
    .filter((ch) => ch.source === source
      && (ids.includes(ch.channelId) || names.includes(ch.name.toLowerCase())))
    .map((ch) => ({
      id: ch.channelId,
      source,
      name: ch.name,
      org: ch.org,
      teams: teams.includes(ch.team) ? [ch.team] : [],
      personal: mine.has(`${ch.source}:${ch.channelId}`),
      url: source === 'slack' ? `https://slack.com/archives/${ch.channelId}` : null,
    }));
}

/** As src/channelrefs.js channelLinks: the channels links in the texts are to, any platform. */
function channelLinksFor(texts) {
  const channels = new Map([...store.threads.values()].map((e) => [`${e.ch.source}:${e.ch.channelId}`, e.ch]));
  const mine = myChannels();
  const teams = store.teams.filter((t) => t.members.includes(ME)).map((t) => t.slug);
  return channelUrlRefs(texts).map((r) => channels.get(`${r.source}:${r.channel}`)).filter(Boolean)
    .map((ch) => ({
      id: ch.channelId,
      source: ch.source,
      name: ch.name,
      org: ch.org,
      teams: teams.includes(ch.team) ? [ch.team] : [],
      personal: mine.has(`${ch.source}:${ch.channelId}`),
      url: null,
    }));
}

// The sidebar messages sent in this preview: the made-up agent answers those.
const sidebarLive = new Set();

// How long the made-up agent takes to answer in the sidebar, and what it says it is doing.
const SIDEBAR_STEPS = [
  [0, 'Reading your message'], [2500, 'Looking things up in the knowledge bases and repositories'], [5000, 'Reading the thread'],
];
const SIDEBAR_MS = 7000;

/** The made-up agent's answer to a sidebar message: about the thread, never posted. */
function sidebarAnswer(question) {
  const q = question.split('\n')[0].slice(0, 120);
  return `About “${q}”: as far as this thread goes, **it looks like the CDN, not the origin**.\n\n`
    + '- Preview answers 200 for the same paths, so the origin is fine\n'
    + '- The 503s started right after the 14:00 cache flush\n\n'
    + 'I left the draft as it is. Nothing of this went to the channel; say so if you want it in the draft.';
}

/**
 * The agent's turn on the latest sidebar message of `entry` (src/agent/turn.js), while it has
 * not answered it: working for a few seconds, then done, and its answer goes into the sidebar
 * (as ThreadAgent.keepTurn keeps it). Null when nothing waits.
 */
function sidebarTurn(entry) {
  const key = entry.row.thread;
  const list = store.sidebars.get(key) || [];
  const asked = [...list].reverse().find((m) => m.role === 'person');
  if (!asked || !sidebarLive.has(asked.id)) {
    return null;
  }
  const answered = list.find((m) => m.reply_to === asked.id);
  const t = Date.now() - Date.parse(asked.at);
  const turn = { sidebar: asked.id, startedAt: asked.at };
  if (!answered && t < SIDEBAR_MS) {
    const [, doing] = SIDEBAR_STEPS.filter(([at]) => t >= at).pop();
    return {
      ...turn, state: 'working', text: doing, endedAt: null,
    };
  }
  const endedAt = answered ? answered.at
    : new Date(Date.parse(asked.at) + SIDEBAR_MS).toISOString();
  const answer = answered ? answered.body : sidebarAnswer(asked.body);
  if (!answered) {
    list.push({
      id: `${asked.id}:answer`, role: 'agent', by: null, body: answer, state: 'done', reply_to: asked.id, at: endedAt, to: asked.by?.id ?? null, unseen: true,
    });
    broadcast(entry.row.team, { type: 'sidebar', thread: key });
  }
  return {
    ...turn, state: 'done', text: answer, endedAt,
  };
}

const AGENT_NOTE = 'www.acme.example answers 503 on /en/* and /de/*; preview is fine, so it is the CDN config from the 14:00 flush, not the origin.\n\n'
  + '- Updated the draft: asks Sam for one failing request id, links the purge docs\n'
  + '- Filed *cdn-503-after-config-change* in the ACME knowledge base';

// When GET /api/agent first asked about a thread, by entry.
const agentAsked = new WeakMap();

/**
 * The thread agent's latest turn (src/agent/turn.js), made up: undefined where the channel has
 * no agent (all but ACME's). In ACME's latest thread it works for a few seconds after the thread
 * is first asked about (`asked`: GET /api/agent), then leaves a note; in the others it finished
 * a minute after the thread's last message, and that turn is kept (src/agent/kept.js), so it
 * comes with the thread.
 */
function agentTurn(entry, { asked = false } = {}) {
  if (entry.row.channel_id !== 'C0ACMEAEM' && !entry.ch.agent) {
    return undefined;
  }
  // A sidebar message waits for its answer: the agent works on it, then answers.
  const side = sidebarTurn(entry);
  if (side) {
    return side;
  }
  const latest = [...store.threads.values()]
    .filter((e) => e.row.channel_id === entry.row.channel_id)
    .sort((a, b) => String(b.row.last_at).localeCompare(String(a.row.last_at)))[0];
  if (entry !== latest) {
    const end = Date.parse(entry.row.last_at) + 75000;
    return {
      state: 'done', startedAt: new Date(end - 55000).toISOString(), endedAt: new Date(end).toISOString(), text: AGENT_NOTE,
    };
  }
  if (asked && !agentAsked.has(entry)) {
    agentAsked.set(entry, Date.now());
  }
  const at = agentAsked.get(entry);
  if (!at) {
    return null;
  }
  const startedAt = new Date(at).toISOString();
  return Date.now() - at < 8000
    ? {
      state: 'working', text: 'Checking a web page', startedAt, endedAt: null,
    }
    : {
      state: 'done', startedAt, endedAt: new Date(at + 8000).toISOString(), text: AGENT_NOTE,
    };
}

/**
 * An inbox entry, as src/api.js's `thread`: the thread, or the group it was re-threaded into,
 * with every member's messages. A member's key opens its group: `thread.thread` is the entry's.
 */
const DEV_READ_MEMBERS = 8;

/**
 * As src/api.js `/api/thread/resolve`: the entry a thread key or a link to one of its messages
 * names (Slack, Teams, Discord: src/agent/history.js `resolveAnyThread`), where Dana may see it,
 * else null.
 */
function resolveRef(ref) {
  const s = String(ref || '').trim();
  let own = store.threads.get(s);
  if (!own) {
    let u;
    try {
      u = new URL(s);
    } catch {
      return null;
    }
    const slack = /\/archives\/([^/]+)\/p(\d{10})(\d{6})/.exec(u.pathname);
    const teams = /\/l\/message\/([^/]+)\/(\d+)/.exec(u.pathname);
    const discord = /\/channels\/[^/]+\/(\d+)\/(\d+)/.exec(u.pathname);
    let channel = null;
    let id = null;
    if (slack) {
      [, channel] = slack;
      id = `${slack[2]}.${slack[3]}`;
    } else if (teams) {
      channel = decodeURIComponent(teams[1]);
      [, , id] = teams;
    } else if (discord) {
      [, channel, id] = discord;
    }
    own = channel && [...store.threads.values()].find((e) => e.ch.channelId === channel
      && e.messages.some((m) => m.id === id));
  }
  const entry = own && store.threads.get(own.row.logical_thread || own.key);
  return entry && entry.ch.kind !== 'ignore' && maySee(entry) ? entry.row.thread : null;
}

function thread(asked) {
  const own = store.threads.get(asked);
  const entry = own && store.threads.get(own.row.logical_thread || asked);
  if (!entry || !maySee(entry)) {
    return null;
  }
  const key = entry.row.thread;
  const group = [...store.threads.values()]
    .filter((e) => e.row.thread === key || e.row.logical_thread === key)
    .sort((a, b) => String(a.row.root_at).localeCompare(String(b.row.root_at)));
  // As src/api.js: a very large group reads its latest posts only. The fixtures' storm of
  // alerts stands for thousands, so the preview reads fewer than the Worker does.
  const read = readMembers(group.map((e) => e.row), [key, asked], DEV_READ_MEMBERS);
  const paths = read.map((m) => m.path);
  const readSet = new Set(read.map((m) => m.thread));
  const teamIds = new Set(members(entry.row.team).map((m) => m.id));
  const messages = [...store.files.entries()]
    .filter(([path]) => paths.some((p) => path.startsWith(p)))
    .map(([, body]) => parse(body))
    .filter(Boolean)
    .map(({ meta, body }) => ({
      ...meta,
      body,
      // The bot an admin gave a picture (scripts/dev-ui-admin.mjs, seedBots), as src/api.js
      // shows it: Teams gives a bot's messages none.
      avatar: meta.author.kind === 'bot' && meta.author.name === 'Provisioning Agent' ? '/icon-192.png'
        : faceOf([...store.people.values()].find((p) => p.name === meta.author.name)),
      authorKey: meta.author.kind === 'system' ? null : keyOf(
        [...store.people.values()].find((p) => p.name === meta.author.name),
        entry.row.source,
      ),
      // As src/api.js: posted by the viewer (messages.person).
      mine: meta.author.kind === 'person' && meta.author.name === store.people.get(ME).name,
      // As src/api.js's editableAs: the viewer's own (not on Discord), or posted as the app.
      editable: editableOf(meta, entry.row.source),
      reactions: reactionsOn(meta.thread, meta.id),
      // As src/api.js: withheld from the thread's agent as a possible prompt injection.
      withheld: store.withheld.get(`${meta.thread}|${meta.id}`) || null,
    }))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const links = slackLinksFor(messages.filter((m) => !m.deletedAt).map((m) => m.body));
  const keys = new Set(group.map((e) => e.row.thread));
  const watermarks = [...store.watermarks.values()]
    .filter((w) => keys.has(w.thread) && teamIds.has(w.person))
    .map(({
      person, thread: t, read_at: readAt, via,
    }) => ({
      person, thread: t, read_at: readAt, via,
    }));
  // As src/api.js: the channel's group (channels.group_name), the Teams team it is in or a
  // customer portal channel's customer.
  const { ch } = entry;
  const teamName = ch.teamId
    ? ch.groupName || store.teams.find((t) => t.slug === ch.team)?.name : ch.groupName || null;
  const named = mentionCandidates(messages.map((m) => m.body))
    .map((name) => [name, [...store.people.values(), ...store.members]
      .find((p) => p.name === name)])
    .filter(([, p]) => p);
  // Channel members who never posted have no card here.
  const mentionKeys = Object.fromEntries(named
    .filter(([, p]) => [...store.people.values()].includes(p))
    .map(([name, p]) => [name, keyOf(p, entry.row.source)]));
  return {
    thread: { ...entry.row, channel_group: teamName || null },
    members: group.map(({ row: m }) => ({
      thread: m.thread,
      root_at: m.root_at,
      last_at: m.last_at,
      any_at: m.any_at,
      ...(group.length > 1 ? { title: m.title || null, permalink: m.permalink } : {}),
      ...(readSet.has(m.thread) ? {} : { left_out: true }),
    })),
    messages,
    earlier_posts: group.length - read.length,
    profiles: profiles([
      ...messages.map((m) => m.authorKey),
      ...links.map((l) => l.authorKey),
      ...Object.values(mentionKeys),
    ], { emails: true }),
    // As src/profiles.js's mentionedPeople: who the people the messages mention are, people and
    // the platform's accounts (a channel member who never posted) alike, and their accounts.
    mentioned: Object.fromEntries(named
      .map(([name, p]) => [name, relationOf({}, p, store.partners)])),
    mention_keys: mentionKeys,
    channels: channelRefs(entry.row.source, [...messages.map((m) => m.body), entry.row.title]),
    channel_links: channelLinksFor(messages.filter((m) => !m.deletedAt).map((m) => m.body)),
    links,
    linked: linkedOf(group.map(({ row: m }) => m.thread)) || { about: [], with: [] },
    related: relatedOf(group.map(({ row: m }) => m.thread)),
    hunches: hunchesOf(group.map(({ row: m }) => m.thread)),
    watermarks,
    label: store.labels.get(key) || null,
    model: store.labels.get(key) || null,
    tech: [],
    // As src/api.js: what the members' labels say the thread shows (labels.tech), else, in the
    // preview, what the fake channel lists.
    thread_tech: (() => {
      const shows = threadTech(group.map(({ row: m }) => ({
        thread: m.thread, tech: store.labels.get(m.thread)?.tech ?? null,
      })));
      return shows.length ? shows : channelTech(entry);
    })(),
    topics: store.labels.get(key)?.topics || [],
    // As src/api.js: the customer's stack drawing's parts (src/orgstacks.js).
    stack: orgStacks[entry.row.org] || [],
    vocab: vocabNames,
    facts: store.facts.get(key) || [],
    resolution: resolutionOf(entry),
    draft: drafts.get(key) || null,
    // As src/api.js: the commands the agent asked a person to run (src/bashrequests.js).
    bash_requests: store.bashRequests.get(key) || [],
    tool_requests: shownTools(entry, store.toolRequests.get(key) || []),
    // As src/api.js: the agent's latest finished turn, kept when it ended; one of the
    // sidebar's is not.
    agent_turn: (() => {
      const t = agentTurn(entry);
      return t && t.state !== 'working' && !t.sidebar ? t : null;
    })(),
    // As src/api.js: whether the thread has an agent, and what the sidebar said to it.
    agent: agentTurn(entry) !== undefined,
    // As src/api.js: what the agent asked to read in a person's browser, with its grant's
    // history, and whether Dana may end its running lease here (her own, or as the admin team).
    browser_requests: (store.browserRequests.get(key) || []).map((r) => ({
      ...r,
      may_end: r.status === 'reading' && (r.operator?.id === ME
        || (!MANAGER && !MEMBER && !NO_TEAM && (ADMIN || Boolean(store.me.admin)))),
    })),
    may_connect: mayWork(entry),
    // As src/api.js: whether Dana may work it, or only see it and talk to its agent.
    can_work: mayWork(entry),
    // As src/api.js: whether she replies in it as herself (not in the portal by a follow alone).
    can_post: mayWork(entry) && (entry.row.source !== 'portal' || mayPost(entry)),
    // As src/join.js: Dana is known not to be in the thread's Teams team.
    ...(ch?.notInTeam && mayWork(entry) && !joinedTeam(ch) ? { team_join: 'out' } : {}),
    sidebar: store.sidebars.get(key) || [],
  };
}

/**
 * GET /api/follows/suggest from the fake data, as src/followsuggest.js makes it from D1 and
 * Vectorize: Dana's signals (src/followsignals.js; where she replied, her channels, what her
 * colleagues follow, her teams' follows, and "like her work" made up from the products and topics
 * of the threads of other channels that share one with hers, as the preview has no vectors), what
 * every team's were about in the last TREND_DAYS (and the TREND_DAYS before), ranked by the
 * follow model's prior; with each, the customers at work in it lately and the colleagues who
 * follow it (with their faces).
 */
async function suggestNow(q) {
  const query = cleanQuery(q);
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const split = new Date(now - TREND_DAYS * day).toISOString();
  const from = new Date(now - 2 * TREND_DAYS * day).toISOString();
  const trend = { tech: new Map(), area: new Map() };
  const signals = { tech: new Map(), area: new Map(), org: new Map() };
  const bump = (kind, id, field, by = 1) => {
    const was = signals[kind].get(id) || {
      replied: 0, channels: 0, meaning: 0, peers: 0, team: 0,
    };
    signals[kind].set(id, { ...was, [field]: was[field] + by });
  };
  const add = (map, id, field) => {
    const was = map.get(id) || { recent: 0, before: 0 };
    map.set(id, { ...was, [field]: was[field] + 1 });
  };
  const mine = myChannels();
  const { name: me } = store.people.get(ME);
  // Conversations, one an entry (a re-threaded group as its first thread).
  const entries = [...store.threads.values()]
    .filter((e) => !['alert', 'ignore'].includes(e.row.kind) && !e.row.logical_thread);
  const customers = new Map();
  const theirs = new Set();
  for (const e of entries) {
    const at = e.row.last_at || e.row.any_at || '';
    const { tech, areas } = showsOf(e);
    if (at >= from) {
      const field = at >= split ? 'recent' : 'before';
      tech.forEach((t) => add(trend.tech, t, field));
      areas.forEach((a) => add(trend.area, a, field));
    }
    if (at >= split && e.row.org && !ORG_TYPES[e.row.org]) {
      for (const k of [...tech.map((t) => `tech:${t}`), ...areas.map((a) => `area:${a}`)]) {
        const by = customers.get(k) || new Map();
        by.set(e.row.org, (by.get(e.row.org) || 0) + 1);
        customers.set(k, by);
      }
    }
    const here = mine.has(`${e.ch.source}:${e.ch.channelId}`);
    if (here && e.messages.some((m) => m.author.name === me)) {
      tech.forEach((t) => bump('tech', t, 'replied'));
      areas.forEach((a) => bump('area', a, 'replied'));
      bump('org', e.row.org, 'replied');
      tech.forEach((t) => theirs.add(t));
    }
    if (here) {
      tech.forEach((t) => bump('tech', t, 'channels'));
      areas.forEach((a) => bump('area', a, 'channels'));
      bump('org', e.row.org, 'channels');
    }
  }
  // Like her work: what the other channels' threads that share a product with hers are about.
  const near = entries.filter((e) => !mine.has(`${e.ch.source}:${e.ch.channelId}`)
    && showsOf(e).tech.some((t) => theirs.has(t)));
  for (const e of near) {
    const { tech, areas } = showsOf(e);
    tech.filter((t) => !theirs.has(t)).forEach((t) => bump('tech', t, 'meaning', 1 / near.length));
    areas.forEach((a) => bump('area', a, 'meaning', 1 / near.length));
  }
  // The preview has no vectors: what it says is like her work, in channels she is not in.
  for (const [kind, id, share] of LIKE_HER_WORK) {
    bump(kind, id, 'meaning', share);
  }
  // Her colleagues' follows (those of the people she posts with), and the people who follow each.
  const followers = new Map();
  for (const r of fdb.prepare(`SELECT person, 'tech' AS kind, tech AS target, added_at FROM person_follows
    UNION ALL SELECT person, kind, target, added_at FROM person_follows_by WHERE kind IN ('area', 'org')
    ORDER BY added_at DESC`).all()) {
    const p = r.person !== ME && store.people.get(r.person);
    if (p) {
      const k = `${r.kind}:${r.target}`;
      const face = { id: p.id, name: p.name, avatar: faceOf(p) };
      followers.set(k, [...(followers.get(k) || []), face]);
      bump(r.kind, r.target, 'peers', 0.25);
    }
  }
  const teamFollows = await followsOfTeams(adminApi.env, store.teams.map((t) => t.slug));
  const teams = new Map();
  for (const [slug, list] of Object.entries(teamFollows)) {
    const name = store.teams.find((x) => x.slug === slug)?.name || slug;
    for (const t of list) {
      teams.set(t, [...(teams.get(t) || []), name]);
      if (store.me.teams.some((x) => (x.slug || x) === slug)) {
        bump('tech', t, 'team');
      }
    }
  }
  const areaTeams = new Map();
  for (const r of fdb.prepare(`SELECT f.target, COALESCE(t.name, f.team) AS name FROM team_follows_by f
    LEFT JOIN teams t ON t.slug = f.team WHERE f.kind = 'area' ORDER BY name`).all()) {
    areaTeams.set(r.target, [...(areaTeams.get(r.target) || []), r.name]);
  }
  const { results: areaRows } = await adminApi.env.DB
    .prepare(`SELECT id, name FROM (${TOPIC_ROWS}) WHERE enabled = 1 AND status = 'confirmed'`).all();
  const slugs = [...new Set([...store.threads.values()].map((e) => e.row.org).filter(Boolean))];
  const low = query.toLowerCase();
  const names = new Map(slugs.map((o) => [o, { name: ORG_NAMES[o] || o, icon: `${o}.example` }]));
  const out = suggestionsOf({
    query,
    techs: await followable(adminApi.env),
    areaList: areaRows || [],
    teams,
    areaTeams,
    trend,
    signals,
    followed: follows(),
    followedBy: followsBy(),
    orgs: (query ? slugs.filter((o) => o.includes(low))
      : [...signals.org].filter(([, c]) => c.replied || c.channels).map(([o]) => o))
      .filter((o) => !ORG_TYPES[o] && !o.startsWith('_')),
    names,
  });
  for (const kind of ['tech', 'area', 'org']) {
    out[kind] = out[kind].map((x) => {
      const by = customers.get(`${kind}:${x.id}`) || new Map();
      const f = followers.get(`${kind}:${x.id}`) || [];
      return {
        ...x,
        ...(kind === 'org' ? {} : {
          customers: [...by].sort((a, b) => b[1] - a[1]).slice(0, 3)
            .map(([o]) => ({ id: o, name: ORG_NAMES[o] || o, icon: `${o}.example` })),
          customerCount: by.size,
        }),
        followers: f.slice(0, 4),
        followerCount: f.length,
      };
    });
  }
  return out;
}

/**
 * The agent's prepared changes of the preview's catalog proposals (TOPIC_PREPARED), by their key
 * (src/topicpage.js `decisionKey`: `<kind>:<map>:<cluster>`, the cluster 910 + its index, as
 * dev-ui-topics.mjs writes them), and of its balance proposals, by theirs.
 */
async function previewPrepared(env) {
  const out = new Map();
  for (const [i, prepared] of TOPIC_PREPARED) {
    // A balance proposal's by its key, the same every map; a catalog proposal's by its cluster.
    // eslint-disable-next-line no-await-in-loop
    const c = typeof i === 'string' ? null : await env.DB.prepare(`SELECT kind, map, cluster
      FROM topic_candidates WHERE kind IN ('feature', 'product') AND state = 'proposed'
        AND cluster = ? ORDER BY map DESC LIMIT 1`).bind(910 + i).first();
    if (typeof i === 'string') {
      out.set(i, prepared);
    } else if (c) {
      out.set(`${c.kind}:${c.map}:${c.cluster}`, prepared);
    }
  }
  return out;
}
/** The prepared changes applied or dismissed in the preview, by key. */
const decidedKeys = new Set();

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

/** A post's body: JSON, or multipart with `payload` and `files`, as the Worker reads it. */
async function readPost(req) {
  const type = req.headers['content-type'] || '';
  if (!/^multipart\/form-data/i.test(type)) {
    return { body: await readJson(req), files: [] };
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const form = await new Request('http://localhost/', {
    method: 'POST', headers: { 'content-type': type }, body: Buffer.concat(chunks),
  }).formData();
  const files = await Promise.all(form.getAll('files').filter((f) => typeof f !== 'string').map(async (f) => {
    const bytes = new Uint8Array(await f.arrayBuffer());
    return {
      name: cleanName(f.name), type: f.type || 'application/octet-stream', size: bytes.length, bytes,
    };
  }));
  return { body: JSON.parse(String(form.get('payload') || '{}')), files };
}

/** Forwards a GET to production with the session cookie. Nothing is written there. */
async function proxyApi(req, res, url, b) {
  if (req.method !== 'GET') {
    // A read mark would show up for the whole team, so the preview does not send one.
    return json(res, { error: 'read-only: the local preview does not write to production' }, 403);
  }
  const upstream = await fetch(`${b.origin}${url.pathname}${url.search}`, {
    headers: { cookie: b.cookie, accept: 'application/json' },
    redirect: 'manual',
  });
  if (upstream.status >= 300 && upstream.status < 400) {
    return json(res, { error: 'production session expired: run npm run ui:session' }, 401);
  }
  res.writeHead(upstream.status, {
    'content-type': upstream.headers.get('content-type') || 'application/json',
  });
  res.end(Buffer.from(await upstream.arrayBuffer()));
  return true;
}

/**
 * The knowledge base's sidebar (ui/kbchat.js, GET and POST /api/kb/chat, POST /api/kb/chat/bash):
 * your conversations by knowledge base (the fixtures' `kbChats`, with a command the agent asks
 * you to run), answered a few seconds after you ask, with what the agent is doing meanwhile.
 */
const chats = new Map(Object.entries(kbChats()));
const CHAT_ANSWER_MS = 6000;
function kbChat(req, res, url, listing, body) {
  const list = chats.get(listing.repo) || [];
  chats.set(listing.repo, list);
  const write = listing.write ?? listing.may;
  if (url.pathname === '/api/kb/chat/bash') {
    const c = list.find((x) => x.chat === body.chat);
    const r = c && (c.bash || []).find((x) => x.id === body.id);
    if (!write) {
      return json(res, { error: 'only the people on its team run commands on its agent\'s computer' }, 403);
    }
    if (!r || r.status !== 'pending') {
      return json(res, { error: r ? 'It was decided already' : 'not found' }, r ? 409 : 404);
    }
    const at = new Date().toISOString();
    Object.assign(r, { status: body.run ? 'running' : 'denied', by: { id: store.me.id, name: store.me.name }, decided_at: at });
    // A line of yours, and a while later the agent's answer to it, as tellChat has it.
    const said = (line) => {
      const id = `sb_${crypto.randomUUID()}`;
      c.messages.push({
        id, role: 'person', state: 'done', reply_to: null, at: new Date().toISOString(), body: line,
      });
      setTimeout(() => c.messages.push({
        id: `${id}:answer`,
        role: 'agent',
        state: 'done',
        reply_to: id,
        at: new Date().toISOString(),
        body: body.run ? 'The active version is **42**, activated on 2026-11-20: after the October fix. I added that to `issues/cdn-purge-delay.md` as the newest source.'
          : 'Understood: I left it. Without the service\'s history I kept `issues/cdn-purge-delay.md` as it was.',
      }), CHAT_ANSWER_MS);
    };
    if (!body.run) {
      said(`Denied the command (request ${r.id}).`);
    } else {
      setTimeout(() => {
        Object.assign(r, { status: 'done', exit_code: 0, finished_at: new Date().toISOString() });
        said(`Ran the command (request ${r.id}); it exited with code 0.`);
      }, CHAT_ANSWER_MS / 2);
    }
    return json(res, { ok: true, request: r }, body.run ? 202 : 200);
  }
  const view = (c) => {
    const last = c && c.messages[c.messages.length - 1];
    const waits = Boolean(last && last.role === 'person');
    const out = {
      repo: listing.repo,
      may: listing.may && !MEMBER,
      write: Boolean(write),
      chat: c ? c.chat : null,
      messages: c ? c.messages : [],
      bash: c ? c.bash || [] : [],
      chats: list.map((x) => ({
        chat: x.chat,
        at: x.messages.at(-1).at,
        messages: x.messages.length,
        first: x.messages[0].body.slice(0, 200),
      })),
      working: null,
    };
    if (waits) {
      const late = Date.now() - Date.parse(last.at) > CHAT_ANSWER_MS / 2;
      out.working = late ? 'Reading another thread' : 'Reading your message';
    }
    return out;
  };
  if (req.method === 'GET') {
    const asked = url.searchParams.get('chat');
    return json(res, view(list.find((c) => c.chat === asked) || list[0] || null));
  }
  const asked = String(body.text || '').trim();
  if (!asked) {
    return json(res, { error: 'write what to ask the agent' }, 400);
  }
  const named = list.find((x) => x.chat === body.chat) || (body.chat ? null : list[0]);
  let c = body.fresh ? null : named;
  if (body.chat && !c) {
    return json(res, { error: 'no such conversation' }, 404);
  }
  if (!c) {
    c = { chat: `kc_${crypto.randomUUID()}`, messages: [] };
    list.unshift(c);
  } else {
    list.splice(list.indexOf(c), 1);
    list.unshift(c);
  }
  const message = {
    id: `sb_${crypto.randomUUID()}`,
    role: 'person',
    state: 'done',
    reply_to: null,
    at: new Date().toISOString(),
    body: asked,
  };
  c.messages.push(message);
  setTimeout(() => {
    c.messages.push({
      id: `${message.id}:answer`,
      role: 'agent',
      state: 'done',
      reply_to: message.id,
      at: new Date().toISOString(),
      body: 'This is the preview: no agent runs here. In production I would look this up in the'
        + ` knowledge bases and the inbox's threads, and change \`${listing.repo}\` if you asked me to.`,
    });
  }, CHAT_ANSWER_MS);
  return json(res, { chat: c.chat, message }, 202);
}

/** The fake `/api/kb*` (src/kbadmin.js), over the in-memory knowledge bases. */
async function kbApi(req, res, url) {
  // Who reads and who changes a knowledge base's files: as src/kbadmin.js lists them (a
  // manager changes their teams'; a member reads their teams' and their customers').
  const listed = async (repo) => {
    const list = await adminApi.kb({ method: 'GET' }, new URL('http://localhost/api/kb'), null);
    return (await list.json()).bases.find((b) => b.repo === repo);
  };
  const open = ['/api/kb/file', '/api/kb/chat', '/api/kb/chat/bash'].includes(url.pathname);
  if ((MEMBER || NO_TEAM) && req.method !== 'GET' && !open) {
    return json(res, { error: 'changing the agents is for the admin team and team managers' }, 403);
  }
  const body = req.method === 'GET' ? {} : await readJson(req);
  if (url.pathname === '/api/kb/chat' || url.pathname === '/api/kb/chat/bash') {
    const repo = req.method === 'GET' ? url.searchParams.get('repo') : body.repo;
    const listing = kb.has(repo) && await listed(repo);
    return listing ? kbChat(req, res, url, listing, body) : json(res, { error: 'no such knowledge base' }, 404);
  }
  // The list (with its agent counts), the channels and their agents, the agents' MCP servers
  // and their switchable tools, and the teams' extraction rules: src/kbadmin.js itself.
  if (['/api/kb', '/api/kb/channels', '/api/kb/agent', '/api/kb/tools', '/api/kb/tools/secrets']
    .includes(url.pathname)
    || url.pathname === '/api/kb/mcp' || url.pathname.startsWith('/api/kb/mcp/')
    || url.pathname === '/api/kb/extraction' || url.pathname.startsWith('/api/kb/extraction/')) {
    const r = await adminApi.kb(req, url, req.method === 'GET' ? null : body);
    // Back from an MCP server's OAuth sign-in: a redirect to the editor, or a page of text.
    if (r.status >= 300 && r.status < 400) {
      res.writeHead(r.status, { location: r.headers.get('location') }).end();
      return true;
    }
    if (!(r.headers.get('content-type') || '').includes('json')) {
      res.writeHead(r.status, { 'content-type': 'text/plain; charset=utf-8' }).end(await r.text());
      return true;
    }
    const out = await r.json();
    // "Post messages" switched for a channel: the fixtures' channel lets the app post, or not.
    if (url.pathname === '/api/kb/tools' && r.ok && body.tool === 'post_message' && body.channel) {
      for (const e of store.threads.values()) {
        if (e.ch.channelId === body.channel) {
          e.ch.appPosting = body.enabled === true;
        }
      }
    }
    if (url.pathname === '/api/kb') {
      const names = new Map(kb.list().map((b) => [b.repo, b.name]));
      out.bases = out.bases.map((b) => ({ ...b, name: names.get(b.repo) || b.name }));
    }
    return json(res, out, r.status);
  }
  // A customer's stack drawing, as src/kbadmin.js draws it.
  if (url.pathname === '/api/kb/stack') {
    const team = url.searchParams.get('team');
    const repo = team ? `kb-team-${team}` : `kb-org-${url.searchParams.get('org')}`;
    const listing = kb.has(repo) && await listed(repo);
    if (!listing) {
      return json(res, { error: 'no such knowledge base' }, 404);
    }
    const out = {
      [team ? 'team' : 'org']: listing.slug, repo, path: STACK_PATH, may: listing.may,
    };
    const file = await kb.read(repo, STACK_PATH);
    if (file.error) {
      return json(res, { ...out, drawing: null });
    }
    const parsed = parseStack(file.text);
    const stamp = /generated: \{ by: ([^,]+), at: ([^ }]+) \}/.exec(file.text);
    return json(res, {
      ...out,
      hash: file.hash,
      by: stamp ? stamp[1] : null,
      at: stamp ? stamp[2] : null,
      ...(parsed.error ? { drawing: null, error: parsed.error } : { drawing: stackView(parsed) }),
    });
  }
  const repo = req.method === 'GET' ? url.searchParams.get('repo') : body.repo;
  const listing = kb.has(repo) && await listed(repo);
  if (!listing) {
    return json(res, { error: 'no such knowledge base' }, 404);
  }
  // Its files, but systemprompt.md, are everyone's on the team (src/kbaccess.js `mayWrite`).
  const content = url.pathname === '/api/kb/file'
    && pathOwner(String(body.path || '').replace(/^\/+/, '')) === 'member';
  if (req.method !== 'GET' && !(content ? listing.write ?? listing.may : listing.may)) {
    return json(res, { error: content ? 'the people on its team change it' : 'the admin team and the managers of the teams it belongs to change it' }, 403);
  }
  if (url.pathname === '/api/kb/files') {
    const files = await kb.files(repo);
    return json(res, {
      repo, files, truncated: false, hasSystemPrompt: files.some((f) => f.path === 'systemprompt.md'),
    });
  }
  if (url.pathname === '/api/kb/log') {
    return json(res, { repo, commits: await kb.log(repo) });
  }
  if (url.pathname === '/api/kb/blobs') {
    const hashes = String(url.searchParams.get('hashes') || '').split(',').filter(Boolean);
    return json(res, { repo, blobs: await kb.blobs(repo, hashes) });
  }
  if (url.pathname === '/api/kb/file' && req.method === 'GET') {
    const r = await kb.read(repo, url.searchParams.get('path'));
    return json(res, r, r.error ? 404 : 200);
  }
  if (url.pathname === '/api/kb/file') {
    const remove = req.method === 'DELETE';
    const base = body.base || null;
    const change = remove ? { path: body.path, delete: true, base }
      : {
        path: body.path, content: body.content, base, create: !base,
      };
    const message = body.message || `${remove ? 'Delete' : 'Update'} ${body.path}`;
    const r = await kb.write(repo, [change], {
      message, by: `human:${store.me.email}`, at: new Date().toISOString(), logEntry: `**Update**: ${message} (${store.me.name})`, author: { name: store.me.name, email: store.me.email },
    });
    if (r.error) {
      return json(res, { error: r.error }, 400);
    }
    if (r.conflict) {
      const current = await kb.read(repo, body.path);
      return json(res, { error: r.conflict, current: current.error ? null : current }, 409);
    }
    if (inCatalog(body.path)) {
      await compileKb(repo);
    }
    if (body.path === STACK_PATH) {
      await readOrgStack(repo);
    }
    const now = remove ? null : await kb.read(repo, body.path);
    return json(res, {
      ok: true, commit: r.commit, unchanged: r.unchanged, hash: now && now.hash,
    });
  }
  return json(res, { error: 'not found' }, 404);
}

const teamsOf = (id) => store.teams.filter((t) => t.members.includes(id))
  .map(({ slug, name }) => ({ slug, name }));
/** `/api/me`'s Stats link for someone on `teams` (src/klickhaus.js), as a field to spread. */
const statsOf = (teams) => {
  const stats = statsFor(store.klickhaus, { teams });
  return stats ? { stats } : {};
};

/**
 * The preview's video: eight seconds of ffmpeg's moving test pattern, and its first
 * frame as a JPEG, made once; null without ffmpeg.
 */
let demo;
function demoClip() {
  if (demo !== undefined) {
    return demo;
  }
  const dir = mkdtempSync(join(tmpdir(), 'opspile-ui-'));
  const video = join(dir, 'clip.mp4');
  const poster = join(dir, 'poster.jpg');
  const made = spawnSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=8',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-b:v', '600k', video], { stdio: 'ignore' });
  const still = made.status === 0 && spawnSync('ffmpeg', ['-loglevel', 'error', '-i', video, '-frames:v', '1', '-q:v', '4', poster], { stdio: 'ignore' });
  demo = still && still.status === 0
    ? { video: readFileSync(video), poster: readFileSync(poster) } : null;
  return demo;
}

/**
 * With `--admin`, whom an admin looks at the inbox as (`x-opspile-as`, or `as=`), as in
 * src/api.js; null for Dana herself.
 */
function viewingAs(req, url) {
  const as = Number(req.headers['x-opspile-as'] || url.searchParams.get('as'));
  return ADMIN && as && as !== ME ? store.people.get(as) || null : null;
}

async function api(req, res, url) {
  if (backendState.mode === 'prod') {
    return proxyApi(req, res, url, backendState);
  }
  const team = url.searchParams.get('team');
  const as = viewingAs(req, url);
  // As src/api.js: looking as someone else is read-only.
  if (as && req.method !== 'GET') {
    return json(res, { error: 'read-only while viewing as someone else' }, 403);
  }
  // A diagram drawn by the renderer Worker (src/diagrams.js): `npm run graphviz:dev`'s, with
  // GRAPHVIZ_ORIGIN; without it, none here (503), and the page draws it itself.
  if (url.pathname === '/api/diagram' && req.method === 'POST') {
    if (!process.env.GRAPHVIZ_ORIGIN) {
      return json(res, { error: 'no renderer here' }, 503);
    }
    const body = await readJson(req);
    const drawn = await (await fetch(`${process.env.GRAPHVIZ_ORIGIN}/render`, {
      method: 'POST', body: JSON.stringify({ dot: body.dot, title: body.title }),
    })).json();
    return drawn.ok
      ? json(res, {
        svg: drawn.svg, width: drawn.width, height: drawn.height, ms: drawn.ms,
      })
      : json(res, { error: drawn.error }, 422);
  }
  if (url.pathname === '/api/kb' || url.pathname.startsWith('/api/kb/')) {
    return kbApi(req, res, url);
  }
  const icon = /^\/api\/org-icon\/([a-z0-9-]+)\/([0-9a-f]{40})$/.exec(url.pathname);
  if (icon) {
    // A customer's icon from its fake knowledge base (dev-ui-kb.mjs), as the Worker serves it
    // (src/orgicon.js): the same answer, from the same code.
    const bytes = await kb.bytes(`kb-org-${icon[1]}`, icon[2]);
    const readBlob = async () => (bytes ? new Blob([bytes]) : null);
    const fake = { ARTIFACTS: { get: async () => ({ readBlob }) } };
    const r = await orgIconResponse(fake, icon[1], icon[2], { cache: null });
    res.writeHead(r.status, Object.fromEntries(r.headers))
      .end(Buffer.from(await r.arrayBuffer()));
    return true;
  }
  const techIcon = /^\/api\/tech-icon\/([a-z0-9-]+)\/([0-9a-f]{40})$/.exec(url.pathname);
  if (techIcon) {
    // A product's icon from its team's fake knowledge base, as the Worker serves it
    // (src/techiconfile.js): the same answer, from the same code, with the catalog's D1.
    const bytes = await kb.bytes(`kb-team-${techIcon[1]}`, techIcon[2]);
    const readBlob = async () => (bytes ? new Blob([bytes]) : null);
    const fake = { DB: adminApi.env.DB, ARTIFACTS: { get: async () => ({ readBlob }) } };
    const r = await techIconResponse(fake, techIcon[1], techIcon[2], { cache: null });
    res.writeHead(r.status, Object.fromEntries(r.headers))
      .end(Buffer.from(await r.arrayBuffer()));
    return true;
  }
  if (url.pathname === '/api/favicon') {
    // The fake customers' favicons (dev-ui-admin.mjs), and the platforms' from Google through
    // the Worker's proxy (src/favicons.js).
    const d = url.searchParams.get('domain') || '';
    const r = /\.example$/.test(d) ? devFavicon(d) : await faviconProxy(d, { cache: null });
    const headers = Object.fromEntries(['content-type', 'cache-control', 'etag'].map((k) => [k, r.headers.get(k)]).filter(([, v]) => v));
    res.writeHead(r.status, headers).end(Buffer.from(await r.arrayBuffer()));
    return true;
  }
  // The admin team's requests, threads of its inbox (src/requestthreads.js), over the admin D1.
  if (url.pathname === '/api/requests' || url.pathname.startsWith('/api/requests/')
    || (url.pathname === '/api/thread' && isRequestKey(url.searchParams.get('thread')))) {
    const r = await adminApi.requests(req, url, req.method === 'GET' ? null : await readJson(req));
    return json(res, await r.json(), r.status);
  }
  if (url.pathname.startsWith('/api/admin/')) {
    const body = req.method === 'GET' ? null : await readJson(req);
    const r = await adminApi(req, url, body);
    // Images (an org's favicon): as they are.
    if (!(r.headers.get('content-type') || 'application/json').includes('json')) {
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'text/plain' })
        .end(Buffer.from(await r.arrayBuffer()));
      return true;
    }
    return json(res, await r.json(), r.status);
  }
  // What waits for Dana, on Inbox in the header (src/waiting.js): her threads with messages for
  // her she has not read, and the questions thread agents asked her.
  // Talk (src/talk.js): a real Grok Voice session where XAI_API_KEY is set for the preview,
  // else off, as the Worker without the key. The tools it calls work these fake data.
  if (url.pathname === '/api/talk') {
    const r = await talkSession(new Request('http://dev/api/talk', { method: req.method }), process.env);
    return json(res, await r.json(), r.status);
  }
  if (url.pathname === '/api/waiting') {
    if (as || NO_TEAM) {
      return json(res, { threads: [], questions: { open: 0, team: null } });
    }
    return json(res, {
      threads: waitingThreads(),
      questions: await askedOfDana(store.me.email),
    });
  }
  if (url.pathname === '/api/me' && as) {
    return json(res, {
      id: as.id,
      name: as.name,
      email: as.email,
      teams: teamsOf(as.id),
      admin: false,
      // Stats by the teams of whom is looked at, as src/api.js says.
      ...statsOf(teamsOf(as.id)),
      viewer: { id: ME, name: store.me.name },
      readonly: true,
      connected: {},
      react: {},
      follows: {
        me: {
          tech: [], area: [], org: [], person: [],
        },
        teams: {},
        muted: { org: [] },
        may: [],
        names: {},
        teamNames: {},
      },
    });
  }
  if (url.pathname === '/api/me') {
    const {
      id, name, email, teams, staff,
    } = store.me;
    // The questions thread agents asked Dana (src/questions.js), and with `--manager` the tool
    // requests routed to Edge ops (src/toolrequests.js), on Inbox.
    const questions = await askedOfDana(email);
    // Dana is not in the admin team (unless --admin), except on the admin pages (and COGS), so
    // they can be tried; with --no-team, never, as staff on no team see them (Inbox and Topics).
    const admin = !MANAGER && !MEMBER && !NO_TEAM
      && (ADMIN || store.me.admin || /\/inbox\/(kb|admin|cogs|topics|portal)\b/.test(req.headers.referer || ''));
    // Fake mode: both accounts count as connected, so the composer can be tried out.
    return json(res, {
      id,
      name,
      email,
      // Adobe's, on a team or not (src/api.js `personWhere`).
      staff: Boolean(staff),
      teams: MANAGER || MEMBER ? teams.map((t) => ({ ...t, role: MANAGER && t.slug === 'edge' ? 'manager' : 'member' })) : teams,
      admin,
      manages: MANAGER ? ['edge'] : [],
      // As src/api.js: the portal's apps delegated to a team Dana manages (src/portaladmin.js).
      ...(admin ? {} : {
        portalApps: MANAGER ? ((await adminApi.env.PORTAL.accessHosts({})).hosts || [])
          .filter((h) => h.team === 'edge').map((h) => h.host) : [],
      }),
      questions: NO_TEAM ? { open: 0, team: null } : questions,
      // The header's Stats link (src/klickhaus.js): Dana is in Edge ops, unless --no-team.
      ...statsOf(teams),
      avatar: FACE,
      // The person's teams and the teams of the personal view's channels (src/shares.js).
      rooms: [...new Set([...teams.map((t) => t.slug), ...[...store.threads.values()]
        .filter((e) => myChannels().has(`${e.ch.source}:${e.ch.channelId}`))
        .map((e) => e.row.team)])].sort(),
      // Not in the other Slack org (OTHER_SLACK_TENANT, with an app of its own), whose
      // threads ask for that account.
      connected: {
        slack: true, 'slack:other': false, teams: true, portal: true,
      },
      slack_accounts: { [OTHER_SLACK_TENANT]: 'slack:other' },
      react: {
        slack: true, 'slack:other': false, teams: true, portal: true,
      },
      edit: {
        slack: true, 'slack:other': false, teams: true, portal: true,
      },
      // Slack takes any file; Teams only images, as before the Microsoft account is connected
      // again with access to the channel files, so the explanation can be seen too.
      attach: {
        slack: personRule('slack', 'chat:write,files:write'),
        teams: personRule('teams', 'ChannelMessage.Send'),
        portal: personRule('portal'),
        app: Object.fromEntries(['slack', 'teams', 'discord', 'portal'].map((p) => [p, appRule(p)])),
      },
      settings,
      follows: await followsNow(req),
    });
  }
  // The Topics page's Trends (src/trends.js): the made-up half year of dev-ui-topics.mjs, with
  // its own answers to the words and phrases; there is no CONTENT index to build a map from.
  if (url.pathname.startsWith('/api/topics/trends')) {
    if (url.pathname === '/api/topics/trends/preview') {
      return json(res, linkPreviewFixture(url.searchParams.get('url')));
    }
    trends ||= trendsFixture(Date.now(), weeksTo(new Date()), {
      ...await latestTopicMap(adminApi.env), paths: trendPaths(TOPIC_ANSWERS),
    });
    if (req.method === 'POST') {
      return json(res, { error: 'the preview has no CONTENT index to find topics in' }, 503);
    }
    if (url.pathname === '/api/topics/trends/match') {
      return json(res, trends.match(url.searchParams.get('term')));
    }
    if (url.pathname === '/api/topics/trends/threads') {
      return json(res, { threads: trends.threads((url.searchParams.get('ids') || '').split(',')) });
    }
    // The tree's names and marks (src/topicsapi.js), over the admin pages' D1, as it is now.
    return json(res, await withTree(adminApi.env, trends.data));
  }
  // A team's overview (src/teamprofile.js), over the admin pages' D1: its half year of made-up
  // posts (dev-ui-team.mjs), as whoever the preview signs in as sees it.
  if (url.pathname === '/api/teams') {
    return json(res, { teams: await teamDirectory(adminApi.env) });
  }
  if (url.pathname === '/api/teams/profile') {
    const r = await teamProfile(adminApi.env, topicsViewer(), url.searchParams.get('team'));
    return json(res, r.error ? { error: r.error } : r, r.error ? r.status || 400 : 200);
  }
  // A team's vendors (src/vendors.js), the same way: Initech's half year (dev-ui-vendor.mjs).
  if (url.pathname === '/api/teams/vendors') {
    const r = await teamVendors(adminApi.env, topicsViewer(), url.searchParams.get('team'));
    return json(res, r.error ? { error: r.error } : r, r.error ? r.status || 400 : 200);
  }
  // A customer's overview (src/orgprofile.js), the same way: the customers' half year of
  // made-up posts (dev-ui-team.mjs, dev-ui-customer.mjs).
  if (url.pathname === '/api/customers') {
    return json(res, { orgs: await orgDirectory(adminApi.env) });
  }
  if (url.pathname === '/api/customers/profile') {
    const { status, ...r } = await orgProfile(adminApi.env, topicsViewer(), url.searchParams.get('org'));
    return json(res, r, r.error ? status || 400 : 200);
  }
  // Its partners, or the customers it works for (src/orgpartners.js).
  if (url.pathname === '/api/customers/partners') {
    const { status, ...r } = await orgPartnerLinks(adminApi.env, url.searchParams.get('org'));
    return json(res, r, r.error ? status || 400 : 200);
  }
  // What the Topics page's panel says of a product (src/techinfo.js), over the admin pages' D1:
  // the fake knowledge bases' catalogs and entries, rules, follows and customers' stacks.
  if (url.pathname === '/api/topics/tech') {
    return json(res, await techInfo(adminApi.env, topicsViewer(), {
      tech: url.searchParams.getAll('tech'), name: url.searchParams.get('name'),
    }));
  }
  // The Topics page (src/topicsapi.js), over the admin pages' D1: its map, the areas the fake
  // knowledge bases have, and Dana's follows; areas are written to the fake knowledge bases.
  if (url.pathname === '/api/topics') {
    if (req.method === 'POST') {
      return json(res, ...await previewRebuild());
    }
    const r = await topicsPage(adminApi.env, topicsViewer(), await followsNow(req));
    const body = await r.json();
    // As where maps are built: the Rebuild is offered.
    body.available = true;
    // The made-up map's people are on no team in the preview's D1: on the map's.
    for (const [p, who] of Object.entries(body.latest?.map?.peopleOf || {})) {
      if (who.team && !body.members[p]) {
        body.members[p] = [who.team];
      }
    }
    return json(res, body, r.status);
  }
  if (url.pathname === '/api/topics/rebuild') {
    return json(res, { rebuild: await rebuildState(adminApi.env) });
  }
  if (url.pathname === '/api/areas') {
    return json(res, ...await previewArea(req.method, await readJson(req)));
  }
  // New and proposed (src/topicpage.js), as Dana may see it, its Move under and Merge into, and
  // the Areas list's Move to <team> (src/topicteams.js),
  // written to the fake knowledge bases and compiled, as src/topicsapi.js does in the real ones.
  if (url.pathname === '/api/topics/proposed') {
    const prepared = await previewPrepared(adminApi.env);
    const r = await proposedPage(adminApi.env, topicsViewer(), { prepared });
    const body = await r.json();
    // A prepared change applied or dismissed in the preview is no proposal any more.
    const features = (body.features || []).filter((f) => !decidedKeys.has(f.key));
    return json(res, { ...body, features }, r.status);
  }
  // A balance proposal dismissed (src/topicsapi.js dismissBalanceApi), as Dana: kept, so the
  // preview's map proposes it no more.
  if (url.pathname === '/api/topics/balance/dismiss' && req.method === 'POST') {
    const r = await dismissBalanceApi(adminApi.env, topicsViewer(), await readJson(req));
    return json(res, await r.json(), r.status);
  }
  // A prepared change applied or dismissed (the prepared-decisions PR's endpoint), in the preview
  // only noted: the catalog is not written.
  if (url.pathname === '/api/topics/decisions' && req.method === 'POST') {
    const { key, action } = await readJson(req);
    if (MEMBER) {
      return json(res, { error: 'who may write the team\'s knowledge base applies its agent\'s change' }, 403);
    }
    decidedKeys.add(key);
    return json(res, { ok: true, key, decision: action === 'apply' ? 'applied' : 'dismissed' });
  }
  if (['/api/areas/move', '/api/areas/merge', '/api/areas/transfer'].includes(url.pathname)) {
    if (MEMBER) {
      return json(res, { error: 'the admin team changes every team\'s topics, a team\'s managers their team\'s' }, 403);
    }
    const io = {
      read: (_, repo, file) => kb.read(repo, file),
      write: async (_, repo, changes, options) => {
        const w = await kb.write(repo, changes, options);
        if (w.commit) {
          await compileKb(repo);
        }
        return w;
      },
    };
    const fn = {
      '/api/areas/move': moveArea, '/api/areas/merge': mergeArea, '/api/areas/transfer': transferArea,
    }[url.pathname];
    const r = await fn(adminApi.env, topicsViewer(), await readJson(req), io);
    return json(res, await r.json(), r.status);
  }
  if (url.pathname === '/api/follows/suggest') {
    return json(res, await suggestNow(url.searchParams.get('q')));
  }
  if (url.pathname === '/api/standing' && req.method === 'POST') {
    // As src/api.js, src/standing.js `setMark`: her star and mute on a customer, or their undo.
    const r = await setMark(adminApi.env.DB, ME, await readJson(req));
    return r.error ? json(res, { error: r.error }, r.status)
      : json(res, { ...r, standing: standing() });
  }
  if (url.pathname === '/api/follows') {
    // As src/api.js: what Dana follows and mutes, and her teams (src/following.js).
    if (req.method === 'PUT') {
      const body = await readJson(req);
      // A thread and a customer's account are the fake inbox's, not the admin pages' D1: checked
      // here (a thread she may work, an account of its people), then kept as src/follows.js does.
      if (['thread', 'account'].includes(body.kind) && !body.team && body.mute === undefined) {
        const target = String(body.target || '');
        const ok = body.kind === 'thread' ? Boolean(store.threads.get(target) && mayWork(store.threads.get(target)))
          : [...store.people.values()].some((p) => !p.staff && target.endsWith(`:T-FAKE:${p.key}`));
        if (body.follow === false) {
          fdb.prepare('DELETE FROM person_follows_by WHERE person = ? AND kind = ? AND target = ?').run(ME, body.kind, target);
        } else if (!ok) {
          return json(res, { error: `no such ${body.kind}` }, body.kind === 'thread' ? 404 : 400);
        } else {
          fdb.prepare(`INSERT OR IGNORE INTO person_follows_by (person, kind, target, added_at)
            VALUES (?, ?, ?, ?)`).run(ME, body.kind, target, new Date().toISOString());
        }
        return json(res, { ...await followsNow(req), changed: true });
      }
      // A draft topic followed is confirmed in the fake knowledge bases, as src/topicconfirm.js
      // does in the real ones, and compiled.
      const named = (who) => ({ ...who, name: who.name || store.me.name });
      const confirm = (env, path, who) => confirmTopic(env, path, named(who), {
        read: (_, repo, file) => kb.read(repo, file),
        write: async (_, repo, changes, options) => {
          const w = await kb.write(repo, changes, options);
          if (w.commit) {
            await compileKb(repo);
          }
          return w;
        },
      });
      const r = await changeFollow(adminApi.env, followMe(req), body, { followOrg, confirm });
      return r.error ? json(res, { error: r.error }, r.status || 400)
        : json(res, {
          ...await followsNow(req),
          changed: r.changed,
          ...(r.confirmed ? { confirmed: r.confirmed } : {}),
        });
    }
    return json(res, { ...await followsNow(req), tech: await followable(adminApi.env) });
  }
  // The agents that act as Dana (src/connectedagents.js).
  if (url.pathname === '/api/me/connected-agents') {
    if (req.method === 'GET') {
      return json(res, { agents: connectedAgents });
    }
    const { id } = await readJson(req);
    if (!connectedAgents.some((a) => a.id === id)) {
      return json(res, { error: 'You have no such connected agent.' }, 404);
    }
    connectedAgents = connectedAgents.filter((a) => a.id !== id);
    return json(res, { ok: true, disconnected: id });
  }
  // Dana's own tools for agents (src/personaladmin.js).
  if (url.pathname === '/api/me/mcp' && req.method === 'GET') {
    return json(res, as ? { readonly: true, servers: [], github: null } : myTools);
  }
  if (url.pathname === '/api/me/mcp' && ['POST', 'PUT', 'DELETE'].includes(req.method)) {
    const body = await readJson(req);
    if (req.method === 'POST') {
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(body.name || '')) {
        return json(res, { error: 'the name is lowercase letters, digits, - and _, starting with a letter, like docs' }, 400);
      }
      const server = {
        id: Math.max(0, ...myTools.servers.map((s) => s.id)) + 1,
        name: body.name,
        url: body.url,
        description: body.description || null,
        headerNames: (body.headers || []).map((h) => h.name),
        // As src/personaladmin.js: OAuth, unless it brings headers.
        auth: body.auth || (body.headers?.length ? 'headers' : 'oauth'),
        oauth: body.auth !== 'headers' && !body.headers?.length ? { connected: false } : null,
        allow: '',
        enabled: true,
        tools: [],
        checkedAt: null,
        checkError: body.headers?.length ? 'connecting to the server timed out after 15 s' : null,
        updatedAt: new Date().toISOString(),
        granted: 0,
      };
      myTools.servers.push(server);
      return json(res, { ok: true, server });
    }
    const server = myTools.servers.find((s) => s.id === Number(body.id));
    if (!server) {
      return json(res, { error: 'no such server' }, 404);
    }
    if (req.method === 'DELETE') {
      myTools.servers = myTools.servers.filter((s) => s !== server);
      return json(res, { ok: true, deleted: server.id });
    }
    if (typeof body.enabled === 'boolean') {
      server.enabled = body.enabled;
    }
    return json(res, { ok: true, server });
  }
  if (url.pathname === '/api/me/mcp/check' && req.method === 'POST') {
    const { id } = await readJson(req);
    const server = myTools.servers.find((s) => s.id === Number(id));
    if (!server) {
      return json(res, { error: 'no such server' }, 404);
    }
    server.checkedAt = new Date().toISOString();
    return json(res, { ok: true, server });
  }
  if (url.pathname === '/api/me/mcp/oauth/disconnect' && req.method === 'POST') {
    // As src/personaladmin.js: the grant revoked and forgotten; the server stays, signed out.
    const { id } = await readJson(req);
    const server = myTools.servers.find((s) => s.id === Number(id) && s.auth === 'oauth');
    if (!server) {
      return json(res, { error: 'no such server' }, 404);
    }
    Object.assign(server, { oauth: { connected: false }, tools: [], checkedAt: null });
    return json(res, { ok: true, server });
  }
  if (url.pathname === '/api/me/mcp/oauth/start' && req.method === 'POST') {
    // The server's sign-in, then back: signed in at once here.
    const body = await readJson(req);
    const server = myTools.servers.find((s) => s.id === Number(body.id));
    if (!server) {
      return json(res, { error: 'no such server' }, 404);
    }
    Object.assign(server, {
      oauth: { connected: true }, checkedAt: new Date().toISOString(), checkError: null, tools: [{ name: 'search' }],
    });
    return json(res, { ok: true, authorizationUrl: inboxHref({ thread: body.thread || null, hash: { tools: 'connected', server: server.name } }) });
  }
  if (url.pathname === '/api/me/github/start') {
    // GitHub's authorization page, then back to the thread: connected at once here.
    Object.assign(myTools.github, {
      connected: true, login: 'dana-example', name: store.me.name, at: new Date().toISOString(),
    });
    const back = inboxHref({ thread: url.searchParams.get('thread') || null, hash: { tools: 'github', login: 'dana-example' } });
    res.writeHead(302, { location: back }).end();
    return true;
  }
  if (url.pathname === '/api/me/github/disconnect' && req.method === 'POST') {
    Object.assign(myTools.github, {
      connected: false, login: null, name: null, at: null,
    });
    return json(res, { ok: true, github: myTools.github });
  }
  if (url.pathname === '/api/settings') {
    if (req.method === 'PUT') {
      const r = mergeSettings(store.me, settings, await readJson(req));
      if (r.error) {
        return json(res, { error: r.error }, 400);
      }
      ({ settings } = r);
    }
    return json(res, settings);
  }
  if (url.pathname === '/api/people' && ADMIN) {
    // Everyone in a team, for "View as".
    return json(res, {
      people: [...store.people.values()]
        .filter((p) => store.teams.some((t) => t.members.includes(p.id)))
        .map(({ id, name }) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
  }
  if (url.pathname === '/api/people') {
    // The fake user is not in the admin team, so "View as" answers as it does for her.
    return json(res, { error: 'viewing as someone is for the admin team' }, 403);
  }
  if (url.pathname === '/api/inbox' && url.searchParams.get('view') === 'hand') {
    const view = await handNow(req, as);
    return json(res, as ? { ...view, me: { id: as.id, name: as.name, readonly: true } } : view);
  }
  if (url.pathname === '/api/hand/dismiss') {
    // As src/hand.js: the entry's key, where she may work it; read-only while viewing as someone.
    if (as) {
      return json(res, { error: 'read-only while viewing as someone else' }, 403);
    }
    const body = await readJson(req);
    const entry = store.threads.get(String(body.thread || ''));
    if (req.method === 'POST') {
      if (!entry || !mayWork(entry)) {
        return json(res, { error: 'no such thread' }, 404);
      }
      const key = entry.row.logical_thread || entry.key;
      handDismissed.set(key, handDismissed.get(key) || new Date().toISOString());
      return json(res, { ok: true, thread: key });
    }
    if (req.method === 'DELETE') {
      const key = entry ? entry.row.logical_thread || entry.key : String(body.thread || '');
      handMembers(key).forEach((k) => handDismissed.delete(k));
      return json(res, { ok: true, thread: key });
    }
    return json(res, { error: 'POST or DELETE' }, 405);
  }
  if (url.pathname === '/api/inbox' && url.searchParams.get('view') === 'personal') {
    // `g`: those entries only, as src/api.js has them.
    const only = url.searchParams.getAll('g');
    const view = inbox(null, only.length ? null : url.searchParams.get('before'), true, only.length ? new Set(only) : null, url.searchParams.get('limit'));
    return json(res, as ? { ...view, me: { id: as.id, name: as.name, readonly: true } } : view);
  }
  if (url.pathname === '/api/inbox' && as) {
    // Dana's inbox of that team, marked as theirs: enough to try the read-only view.
    if (!teamsOf(as.id).some((t) => t.slug === team)) {
      return json(res, { error: 'not a member of this team' }, 403);
    }
    return json(res, { ...inbox(team, url.searchParams.get('before'), false, null, url.searchParams.get('limit')), me: { id: as.id, name: as.name, readonly: true } });
  }
  if (url.pathname === '/api/inbox') {
    if (!inTeam(team)) {
      return json(res, { error: 'not a member of this team' }, 403);
    }
    return json(res, inbox(team, url.searchParams.get('before'), false, null, url.searchParams.get('limit')));
  }
  if (url.pathname === '/api/search/names') {
    return json(res, searchNamesOf());
  }
  if (url.pathname === '/api/search' && url.searchParams.get('in')) {
    const personal = url.searchParams.get('view') === 'personal';
    if (!personal && !inTeam(team)) {
      return json(res, { error: 'not a member of this team' }, 403);
    }
    return json(res, searchEntity(team, url.searchParams.get('q'), url.searchParams.get('in'), personal));
  }
  if (url.pathname === '/api/search' && url.searchParams.get('view') === 'personal') {
    const mine = store.teams.filter((t) => t.members.includes(ME)).map((t) => t.slug);
    return json(res, {
      ...search(null, url.searchParams.get('q'), true), kb: await searchKb(mine, url.searchParams.get('q')),
    });
  }
  if (url.pathname === '/api/search') {
    if (!inTeam(team)) {
      return json(res, { error: 'not a member of this team' }, 403);
    }
    return json(res, {
      ...search(team, url.searchParams.get('q')), kb: await searchKb([team], url.searchParams.get('q')),
    });
  }
  if (url.pathname === '/api/thread/resolve' && req.method === 'POST') {
    const { ref } = await readJson(req);
    const found = resolveRef(ref);
    return found ? json(res, { thread: found }) : json(res, { error: 'not found' }, 404);
  }
  if (url.pathname === '/api/thread') {
    const result = thread(url.searchParams.get('thread'));
    // As src/api.js: where "Post messages" is on (the fixtures' `appPosting` channels), and
    // where she may post (`mayPost`): not in a thread she may only see.
    const entry = result && store.threads.get(result.thread.thread);
    return result ? json(res, { ...result, can_post_as_bot: Boolean(entry?.ch.appPosting && mayPost(entry)) }) : json(res, { error: 'not found' }, 404);
  }
  if (url.pathname === '/api/translate') {
    // As src/api.js `translation`, with a made-up model (the fixtures' TRANSLATIONS): a message
    // without Japanese is in the browser's language already. A moment's wait, so the bar's
    // "Translating…" shows.
    const result = thread(url.searchParams.get('thread'));
    if (!result) {
      return json(res, { error: 'not found' }, 404);
    }
    const to = targetOf(url.searchParams.get('to'));
    if (!to) {
      return json(res, { error: '`to` is a language, as en or de-CH' }, 400);
    }
    await new Promise((r) => {
      setTimeout(r, 700);
    });
    const messages = {};
    for (const m of result.messages.filter((x) => !x.deletedAt && x.author?.kind !== 'system')) {
      const ja = /[\u3040-\u30ff\u4e00-\u9fff]/.test(m.body);
      messages[`${m.thread}|${m.id}`] = {
        text: ja ? (TRANSLATIONS[m.body] || `(${to.name}) ${m.body}`) : null,
        for: m.editedAt || m.at,
      };
    }
    return json(res, {
      to: to.lang, messages, more: 0, failed: 0,
    });
  }
  if (url.pathname === '/api/draft/translation') {
    // As src/drafts.js `draftTranslation`, with a made-up model (the fixtures'
    // DRAFT_TRANSLATIONS): a draft without Chinese or Japanese is in the browser's language
    // already. A moment's wait, as the model takes.
    const key = url.searchParams.get('thread');
    if (!thread(key)) {
      return json(res, { error: 'not found' }, 404);
    }
    const to = targetOf(url.searchParams.get('to'));
    if (!to) {
      return json(res, { error: 'to must be a language' }, 400);
    }
    const d = drafts.get(key);
    if (!d) {
      return json(res, { to: to.lang, draft: null, failed: false });
    }
    await new Promise((r) => {
      setTimeout(r, 700);
    });
    let from = 'en';
    if (/[\u3040-\u30ff]/.test(d.body)) {
      from = 'ja';
    } else if (/[\u4e00-\u9fff]/.test(d.body)) {
      from = 'zh';
    }
    const made = DRAFT_TRANSLATIONS[d.body] || `(${to.name}) ${d.body}`;
    return json(res, {
      to: to.lang,
      draft: { for: d.updated_at, from, text: from === to.lang ? null : made },
      failed: false,
    });
  }
  if (url.pathname === '/api/media') {
    // Images of messages (src/api.js `media`), made up: a placeholder of the size the link
    // names. A SharePoint file comes only with its Teams thread, as the Worker serves it.
    const u = url.searchParams.get('u') || '';
    if (/\.sharepoint\.com\//.test(u) && !/^teams:/.test(url.searchParams.get('t') || '')) {
      return json(res, { error: 'opspile has no copy of this file' }, 404);
    }
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
    return res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720"><rect width="1280" height="720" fill="#e8eef7"/><rect x="40" y="40" width="1200" height="60" rx="8" fill="#c9d6ea"/><rect x="40" y="130" width="760" height="24" rx="6" fill="#b4c4de"/><rect x="40" y="170" width="980" height="24" rx="6" fill="#b4c4de"/><rect x="40" y="210" width="640" height="24" rx="6" fill="#b4c4de"/><text x="640" y="470" font-family="sans-serif" font-size="48" text-anchor="middle" fill="#5b6b85">${decodeURIComponent(u.split('/').pop()).replace(/[<>&]/g, '')}</text></svg>`);
  }
  if (url.pathname === '/api/file/stream' || url.pathname === '/api/file/poster') {
    // The fixtures' video (src/fileview.js streams the real ones): made with ffmpeg when it is
    // installed, in parts as the player asks for them; its first frame is the poster.
    const clip = demoClip();
    if (!clip || !thread(url.searchParams.get('t')) || !/\.slack\.com\/files\//.test(url.searchParams.get('u') || '')) {
      return json(res, { error: clip ? 'not a file of this thread' : 'no ffmpeg, no video in the preview' }, 404);
    }
    if (url.pathname === '/api/file/poster') {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      return res.end(clip.poster);
    }
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    const size = clip.video.length;
    if (!range) {
      res.writeHead(200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': size });
      return res.end(clip.video);
    }
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
    res.writeHead(206, {
      'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1,
    });
    return res.end(clip.video.subarray(start, end + 1));
  }
  // A file of the customer portal (src/fileview.js `openThreadFile`, `threadFile`): the portal
  // is not here, so a made-up log stands in for whatever its link names.
  const portalFile = /^portal:/.test(url.searchParams.get('t') || '')
    && /\/api\/file\/f[0-9a-z]{16}\/([^/]+)$/.exec(url.searchParams.get('u') || '');
  if ((url.pathname === '/api/file/open' || url.pathname === '/api/file') && portalFile) {
    const name = decodeURIComponent(portalFile[1]);
    res.writeHead(200, {
      'content-type': url.pathname === '/api/file' ? 'text/plain; charset=utf-8' : 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'x-file-name': encodeURIComponent(name),
      'x-file-type': 'text/plain',
      ...(url.pathname === '/api/file/open' ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } : {}),
    });
    return res.end('12:01:07 GET /press/2026-launch 200\n12:01:08 component-filters.json: no filter "press"\n12:01:08 canvas: 0 components\n');
  }
  if (url.pathname === '/api/file') {
    // A text file of a message (src/fileview.js): the fixtures' uploads, as text.
    const id = (/^\/__dev\/files\/([\w-]+)\//.exec(url.searchParams.get('u') || '') || [])[1];
    const f = id && store.uploads.get(id);
    if (!f || !thread(url.searchParams.get('t'))) {
      return json(res, { error: 'not a file of this thread' }, 404);
    }
    if (!/^text\/|json/.test(f.type) && !/\.har$/i.test(f.name)) {
      return json(res, { error: `cannot preview this kind of file (${f.type})` }, 415);
    }
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'x-file-name': encodeURIComponent(f.name), 'x-file-type': f.type,
    });
    return res.end(Buffer.from(f.bytes));
  }
  if (url.pathname === '/api/agent/lease' && req.method === 'POST') {
    // As src/agent/stub.js staffLease, for Dana's enrollment, which plays itself: once linked,
    // her terminal is trusted (4 s), the agent starts a lease (8 s) and she approves it (12 s).
    // The example command has no live endpoint; the submitted pin is never stored.
    const { thread: key, action, request: asked } = await readJson(req);
    const entry = store.threads.get(key);
    const list = store.browserRequests.get(key) || [];
    const r = list.find((x) => x.id === asked);
    if (!entry || !mayWork(entry) || !list.length) {
      return json(res, { error: 'Not found.' }, 404);
    }
    const at = () => new Date().toISOString();
    const lease = entry.previewLease;
    if (['enroll', 'deny'].includes(action) && (!r || r.status !== 'pending' || r.approved_at)) {
      return json(res, { error: 'This browser request is no longer open.' }, 409);
    }
    if (action === 'deny') {
      Object.assign(r, {
        status: 'denied', outcome: 'inbox', by: { id: ME, name: 'Dana Ops' }, ended_at: at(),
      });
      delete entry.previewLease;
      return json(res, { request: r });
    }
    if (action === 'revoke') {
      // As src/agent/stub.js revokeBrowser: End now on a running lease, Dana's own (or any, as
      // the admin team), with who ended it and its audit row.
      const admin = !MANAGER && !MEMBER && !NO_TEAM && (ADMIN || Boolean(store.me.admin));
      if (!r || (r.operator?.id !== ME && !admin)) {
        return json(res, { error: 'Not found.' }, 404);
      }
      if (r.status !== 'reading') {
        return json(res, { error: 'This browser session is not running any more.', request: r }, 409);
      }
      const held = r.history?.at(-1);
      Object.assign(r, {
        status: 'done', outcome: 'E_REVOKED', ended_at: at(), expires_at: at(), ended_by: { id: ME, name: 'Dana Ops' },
      });
      r.history = [...(r.history || []), {
        ...(held || {}), id: (r.history?.length || 0) + 1, change: 'ended', expires_at: at(), reason: 'E_REVOKED', ended_by: { id: ME, name: 'Dana Ops' }, at: at(),
      }];
      if (lease?.request === r.id) {
        delete entry.previewLease;
      }
      return json(res, { request: r });
    }
    if (action === 'end') {
      const open = list.find((x) => x.status === 'reading');
      if (open) {
        Object.assign(open, {
          status: 'done', outcome: 'E_REVOKED', ended_at: at(), expires_at: at(),
        });
      }
      delete entry.previewLease;
      return json(res, { phase: 'ended' });
    }
    if (action === 'enroll') {
      if (lease) {
        return json(res, { error: 'A terminal is already enrolled.' }, 409);
      }
      const session = crypto.randomUUID();
      const id = 'a'.repeat(64);
      entry.previewLease = {
        request: r.id,
        view: {
          phase: 'enrolled',
          session,
          pinned: false,
          fingerprint: 'a'.repeat(43),
          command: `slicc lease listen --endpoint https://inbox.example/lease/${id}/${session} --thread ${id}`,
        },
      };
      r.operator = { id: ME, name: 'Dana Ops' };
      return json(res, entry.previewLease.view);
    }
    if (!lease && action === 'status') {
      return json(res, { phase: 'none' });
    }
    if (!lease) {
      return json(res, { error: 'No such browser session.' }, 404);
    }
    // Held at a step (POST /__dev/terminal) until Link plays the rest.
    if (lease.hold && action !== 'link') {
      return json(res, lease.view);
    }
    delete lease.hold;
    if (action === 'link') {
      Object.assign(lease.view, { phase: 'connecting', pinned: true });
      lease.linked = Date.now();
    }
    const own = list.find((x) => x.id === lease.request);
    const since = lease.linked ? Date.now() - lease.linked : 0;
    if (own && lease.linked && own.status === 'pending') {
      if (since > 4000 && !own.connected_at) {
        own.connected_at = at();
      }
      const phase = (since > 12000 && 'active') || (since > 8000 && 'pending') || (since > 4000 && 'waiting') || 'connecting';
      // The agent's lease: one page of the request's first site, with the scopes it asked for;
      // Dana's terminal grants it all.
      const scope = { kind: 'exact', url: `${own.allow}/orders/4711` };
      const can = own.can || ['read'];
      if (phase === 'active' && !own.approved_at) {
        Object.assign(own, {
          status: 'reading', approved_at: at(), expires_at: new Date(Date.now() + 5 * 60000).toISOString(), granted: { sites: [scope], can },
        });
      }
      Object.assign(
        lease.view,
        { phase },
        phase === 'pending' || phase === 'active' ? {
          scope, scopes: [scope], can, ttlSeconds: 300,
        } : {},
        phase === 'active' ? { expires: Date.parse(own.expires_at) } : {},
      );
    } else if (own && own.status === 'reading') {
      Object.assign(lease.view, { phase: 'active', expires: Date.parse(own.expires_at) });
    } else if (lease.linked) {
      Object.assign(lease.view, { phase: 'waiting' });
    }
    return json(res, lease.view);
  }
  if (url.pathname === '/api/agent' && req.method === 'GET') {
    const entry = store.threads.get(url.searchParams.get('thread'));
    if (!entry || !inTeam(entry.row.team)) {
      return json(res, { error: 'not found' }, 404);
    }
    const turn = agentTurn(entry, { asked: true });
    return json(res, turn === undefined ? { enabled: false } : { enabled: true, turn });
  }
  if (url.pathname === '/api/emoji') {
    // As src/shortcodes.js ranks them, with a Clef that keeps the candidates' order.
    return json(res, { emoji: await rankEmoji({ AI: DEV_CLEF }, url.searchParams.get('q')) });
  }
  if (url.pathname === '/api/emoji/custom') {
    return json(res, { images: DEV_EMOJI, aliases: { ok_check: 'white_check_mark' }, complete: true });
  }
  if (url.pathname === '/api/emoji/closest') {
    const names = (url.searchParams.get('names') || '').split(',');
    const found = await Promise.all(names.map((n) => askClef({ AI: DEV_CLEF }, n, candidates(n))));
    return json(res, {
      emoji: Object.fromEntries(names.map((n, i) => [n, found[i]]).filter(([, e]) => e)),
    });
  }
  if (url.pathname === '/api/channels') {
    const mine = myChannels();
    return json(res, {
      channels: [...postable()].map(([ref, ch]) => ({
        ref,
        source: ch.source,
        name: ch.name,
        group: ch.teamId
          ? ch.groupName || store.teams.find((t) => t.slug === ch.team)?.name
          : ch.groupName || null,
        org: ch.org,
        orgName: ch.org,
        teams: [ch.team],
        personal: mine.has(`${ch.source}:${ch.channelId}`),
      })),
    });
  }
  if (url.pathname === '/api/mentionable') {
    // As D1 would answer (src/post.js): the accounts of the platform, ranked as the Worker
    // ranks them, those who posted in the thread first, then the channel's members. For a
    // thread being started (`channel`), nobody is in it, and nothing says what it is about.
    const starting = postable().get(url.searchParams.get('channel'));
    const entry = starting ? [...store.threads.values()].find((t) => t.ch === starting)
      : store.threads.get(url.searchParams.get('thread'));
    if (!entry || !inTeam(entry.row.team)) {
      return json(res, { error: 'not found' }, 404);
    }
    const here = new Set(starting ? []
      : thread(entry.row.thread).messages.map((m) => m.author && m.author.name));
    const inChannel = channelMember(entry);
    // A stand-in for the vectors (src/expertise.js): an Adobe person's affinity is how many of
    // this thread's longer words their messages anywhere have, the viewer's own aside.
    const wordsOf = (s) => new Set(String(s || '').toLowerCase().match(/[a-z]{5,}/g) || []);
    const about = wordsOf(starting ? ''
      : [entry.row.title, ...entry.messages.map((m) => m.body)].join(' '));
    const affinity = new Map();
    for (const t of store.threads.values()) {
      for (const m of t.messages) {
        const who = m.author && m.author.staff && m.author.name;
        if (who && who !== store.people.get(ME).name) {
          const shared = [...wordsOf(m.body)].filter((w) => about.has(w)).length;
          affinity.set(who, (affinity.get(who) || 0) + (shared >= 2 ? shared : 0));
        }
      }
    }
    const pool = {
      accounts: [...store.people.values(), ...store.members].map((p) => ({
        id: `${entry.row.source}-${p.key}`,
        name: p.name,
        aliases: [p.login, String(p.email || '').split('@')[0]].filter(Boolean),
        here: here.has(p.name),
        member: inChannel(p),
        outside: entry.row.source === 'teams' && Boolean(entry.ch.members) && !inChannel(p),
        staff: p.staff,
        affinity: p.staff ? affinity.get(p.name) || 0 : 0,
      })),
      bots: [],
    };
    return json(res, {
      platform: entry.row.source,
      people: suggestMentions(pool, url.searchParams.get('q')),
      ...(url.searchParams.has('pool') ? { pool } : {}),
    });
  }
  if (url.pathname === '/api/person') {
    // As src/kbpeople.js personInKb, over the fake knowledge bases: the person's Contact in the
    // thread's customer's and team's.
    const entry = store.threads.get(url.searchParams.get('thread'));
    if (!entry || !inTeam(entry.row.team)) {
      return json(res, { error: 'not found' }, 404);
    }
    const who = String(url.searchParams.get('p') || '').split(':')[2];
    const p = [...store.people.values()].find((x) => x.key === who);
    const names = new Map(kb.list().map((b) => [b.repo, b.name]));
    const kbs = [['org', entry.row.org], ['team', entry.row.team]]
      .map(([kind, slug]) => ({ kind, slug, repo: `kb-${kind}-${slug}` }))
      .filter((k) => names.has(k.repo)).map((k) => ({ ...k, name: names.get(k.repo) }));
    const reader = {
      list: async (repo) => (await kb.files(repo)).filter((f) => /^contacts\/[^/]+$/.test(f.path)),
      blobs: kb.blobs,
    };
    const found = await findPerson(reader, kbs, {
      email: p?.email, names: [p?.name, url.searchParams.get('name')].filter(Boolean),
    });
    // An Adobe person: as src/person.js, over the admin pages' D1 (src/kbpeople.js leaves their
    // profiles out of the thread's entries).
    const person = p?.staff ? await personCard(adminApi.env, topicsViewer(), p.id) : null;
    const shown = new Set((person?.profiles || []).map((x) => `${x.repo}|${x.path}`));
    return json(res, {
      entries: found.filter((x) => !shown.has(`${x.repo}|${x.path}`)),
      ...(person ? { person } : {}),
    });
  }
  if (url.pathname === '/api/experts') {
    // Stands in for src/experts.js with `suggested`, all the inbox asks: the thread agents'
    // suggestions. The thread about the old blog paths has two: one on the header's line, the
    // other in its dropdown.
    const entry = store.threads.get(url.searchParams.get('thread'));
    if (!entry || !inTeam(entry.row.team)) {
      return json(res, { error: 'not found' }, 404);
    }
    const { messages } = thread(entry.row.thread);
    const inThread = (name) => messages.some((m) => m.author?.name === name);
    const agent = /blog/i.test(messages[0]?.body || '') ? [{
      id: 'lena',
      name: 'Lena Berg',
      member: true,
      suggested: { at: new Date().toISOString() },
      reasons: ['Wrote the redirects for the last blog migration'],
    }, {
      id: 'tom',
      name: 'Tom Okafor',
      member: true,
      suggested: { at: new Date().toISOString() },
      reasons: ['Reviewed the redirect rules of the blog'],
    }] : [];
    const experts = agent.filter((e) => !inThread(e.name) && e.name !== store.people.get(ME)?.name)
      .map((e) => ({
        ...e, avatar: null, staff: true, kind: 'person', response: null,
      }));
    return json(res, { platform: entry.row.source, experts });
  }
  if (url.pathname === '/api/draft/file') {
    // As src/draftfiles.js: a picture of the thread's draft.
    const d = drafts.get(url.searchParams.get('thread'));
    const id = url.searchParams.get('id');
    const f = d && (d.files || []).some((x) => x.id === id) && store.uploads.get(id);
    if (!f) {
      return json(res, { error: 'not found' }, 404);
    }
    return res.writeHead(200, { 'content-type': f.type, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" }).end(Buffer.from(f.bytes));
  }
  if (url.pathname === '/api/draft/source') {
    // As src/sources.js would answer about each fixture's source; a Slack message as
    // src/messagelinks.js does, the message the store has.
    const u = url.searchParams.get('url');
    const [message] = slackLinksFor([u]);
    if (message) {
      return json(res, { view: 'message', url: u, message: { source: 'slack', ...message } });
    }
    return json(res, store.sourceViews.get(u) || { view: 'none', url: u, reason: 'The site answered 403: it may need a sign-in.' });
  }
  const bash = /^\/api\/bash\/(run|deny)$/.exec(url.pathname);
  if (bash && req.method === 'POST') {
    // As src/agent/bashrequest.js: run answers once the command has started; it ends a few
    // seconds later, and the room says so each time. The values are not kept, or printed. A
    // script (`kind: 'codemode'`) answers once it has ended.
    const { thread: key, id, env: values = {} } = await readJson(req);
    const entry = store.threads.get(key);
    if (entry && !inTeam(entry.row.team) && maySee(entry)) {
      return notTheirs(res, entry, 'run the commands its agent asks for');
    }
    const request = entry && inTeam(entry.row.team)
      && (store.bashRequests.get(key) || []).find((r) => r.id === id);
    if (!request) {
      return json(res, { error: 'not found' }, 404);
    }
    const me = store.people.get(ME);
    if (request.status !== 'pending') {
      return json(res, { error: `${request.by?.name || 'Someone'} ran it already`, request }, 409);
    }
    const missing = request.env.find((v) => !values[v.name]);
    if (bash[1] === 'run' && missing) {
      return json(res, { error: `fill in ${missing.name}` }, 400);
    }
    const at = new Date().toISOString();
    Object.assign(request, { by: { id: ME, name: me.name }, decided_at: at });
    if (bash[1] === 'deny') {
      Object.assign(request, { status: 'denied', finished_at: at });
    } else if (request.kind === 'codemode') {
      // As src/agent/stub.js: a script runs as you, and the answer comes once it has ended.
      request.status = 'running';
      broadcast(entry.row.team, { type: 'bash', thread: key });
      await new Promise((resolve) => {
        setTimeout(resolve, 3000);
      });
      Object.assign(request, { status: 'done', finished_at: new Date().toISOString() });
      console.log(`script ${id} on ${key}: ran`);
      broadcast(entry.row.team, { type: 'bash', thread: key });
      return json(res, { ok: true, request });
    } else {
      request.status = 'running';
      setTimeout(() => {
        Object.assign(request, { status: 'done', exit_code: 0, finished_at: new Date().toISOString() });
        broadcast(entry.row.team, { type: 'bash', thread: key });
      }, 4000);
    }
    console.log(`command ${id} on ${key}: ${bash[1]}`);
    broadcast(entry.row.team, { type: 'bash', thread: key });
    return json(res, { ok: true, request }, bash[1] === 'run' ? 202 : 200);
  }
  const tool = /^\/api\/agent\/tools\/(grant|deny|revoke)$/.exec(url.pathname);
  if (tool && req.method === 'POST') {
    // As src/agent/stub.js decideTool: a grant lasts a day; granting or denying says so to the
    // agent as your sidebar message, which the made-up agent answers.
    const { thread: key, id } = await readJson(req);
    const entry = store.threads.get(key);
    if (entry && !inTeam(entry.row.team) && maySee(entry)) {
      return notTheirs(res, entry, 'decide on the tools its agent asks for');
    }
    const request = entry && inTeam(entry.row.team)
      && (store.toolRequests.get(key) || []).find((r) => r.id === id);
    if (!request) {
      return json(res, { error: 'not found' }, 404);
    }
    // Another team's MCP server: only its managers or the admin team grant it; a personal one
    // its owner alone, once it works.
    if (tool[1] === 'grant' && request.approvers && !approves(request.approvers)) {
      return json(res, { error: `only ${decidersText(request.approvers, decidersName(request.approvers))} may grant it: it is theirs`, request }, 403);
    }
    if (tool[1] === 'grant' && request.name === `personal:github:${ME}` && !myTools.github.connected) {
      return json(res, { error: 'not granted yet: connect your GitHub account first', request, connect: true }, 409);
    }
    const me = store.people.get(ME);
    const at = new Date().toISOString();
    const from = tool[1] === 'revoke' ? 'granted' : 'pending';
    if (request.status !== from) {
      return json(res, { error: 'It was decided already', request }, 409);
    }
    if (tool[1] === 'revoke') {
      Object.assign(request, { status: 'revoked', revoked_by: { id: ME, name: me.name }, revoked_at: at });
      broadcast(entry.row.team, { type: 'sidebar', thread: key });
      return json(res, { request });
    }
    const granted = tool[1] === 'grant';
    Object.assign(request, {
      status: granted ? 'granted' : 'denied',
      by: { id: ME, name: me.name },
      decided_at: at,
      expires_at: granted ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() : null,
    });
    const message = {
      id: `sb_${crypto.randomUUID()}`,
      role: 'person',
      by: { id: ME, name: me.name },
      body: granted
        ? `Granted: you have **${request.title}** in this thread for the next 24 hours (tool request ${request.id}), in every turn, not only in the sidebar. Go on with what you needed it for.`
        : `Denied: you do not get **${request.title}** (tool request ${request.id}). Go on without it.`,
      state: 'done',
      reply_to: null,
      at,
    };
    if (!store.sidebars.has(key)) {
      store.sidebars.set(key, []);
    }
    store.sidebars.get(key).push(message);
    sidebarLive.add(message.id);
    console.log(`tool request ${id} on ${key}: ${tool[1]}`);
    broadcast(entry.row.team, { type: 'sidebar', thread: key });
    return json(res, { request, message }, 202);
  }
  if (url.pathname === '/api/agent/sidebar' && req.method === 'POST') {
    // As src/agent/stub.js talkToAgent: into the thread's sidebar and the agent's conversation,
    // never to the platform.
    const { thread: key, text: raw } = await readJson(req);
    const entry = store.threads.get(key);
    const said = String(raw || '').trim();
    if (!entry || !maySee(entry)) {
      return json(res, { error: 'not found' }, 404);
    }
    if (!said || said.length > 8000) {
      return json(res, { error: 'write what to ask the agent (up to 8000 characters)' }, 400);
    }
    if (agentTurn(entry) === undefined) {
      return json(res, { error: 'this thread has no agent' }, 409);
    }
    const me = store.people.get(ME);
    const message = {
      id: `sb_${crypto.randomUUID()}`, role: 'person', by: { id: ME, name: me.name }, body: said, state: 'done', reply_to: null, at: new Date().toISOString(),
    };
    if (!store.sidebars.has(key)) {
      store.sidebars.set(key, []);
    }
    store.sidebars.get(key).push(message);
    sidebarLive.add(message.id);
    console.log(`sidebar message on ${key} (not posted)`);
    broadcast(entry.row.team, { type: 'sidebar', thread: key });
    return json(res, { message }, 202);
  }
  if (url.pathname === '/api/agent/release' && req.method === 'POST') {
    // As src/agent/stub.js releaseMessage: the agent reads the message from now on, and is told so
    // in the sidebar, as the viewer's message, which never quotes it.
    const { thread: key, message: id } = await readJson(req);
    const entry = store.threads.get(key);
    if (!entry || !maySee(entry)) {
      return json(res, { error: 'not found' }, 404);
    }
    if (!mayWork(entry)) {
      return json(res, { error: 'only who may work the thread may let its agent read a withheld message' }, 403);
    }
    if (agentTurn(entry) === undefined) {
      return json(res, { error: 'this thread has no agent' }, 409);
    }
    const w = store.withheld.get(`${key}|${id}`);
    if (!w) {
      return json(res, { error: 'the agent does not withhold this message' }, 404);
    }
    if (w.released) {
      return json(res, { released: w.released });
    }
    const me = store.people.get(ME);
    w.released = { by: me.name, at: new Date().toISOString() };
    const message = {
      id: `sb_${crypto.randomUUID()}`, role: 'person', by: { id: ME, name: me.name }, body: releaseText(id, w.p), state: 'done', reply_to: null, at: w.released.at,
    };
    if (!store.sidebars.has(key)) {
      store.sidebars.set(key, []);
    }
    store.sidebars.get(key).push(message);
    sidebarLive.add(message.id);
    console.log(`released ${key}|${id} to its agent`);
    broadcast(entry.row.team, { type: 'sidebar', thread: key });
    return json(res, { released: w.released, message }, 202);
  }
  if (url.pathname === '/api/agent/remind' || url.pathname === '/api/agent/remind/cancel') {
    // As src/agent/stub.js: the reminders of the signed-in person, which the thread's agent keeps.
    const body = req.method === 'GET' ? { thread: url.searchParams.get('thread') } : await readJson(req);
    const entry = store.threads.get(body.thread);
    if (!entry || !maySee(entry)) {
      return json(res, { error: 'not found' }, 404);
    }
    if (agentTurn(entry) === undefined) {
      return json(res, { error: 'this thread has no agent' }, 409);
    }
    const list = store.reminders.get(body.thread) || [];
    if (req.method === 'GET') {
      return json(res, { reminders: list });
    }
    if (url.pathname.endsWith('/cancel')) {
      if (!list.some((r) => r.id === body.id)) {
        return json(res, { error: 'That reminder is not waiting any more.' }, 404);
      }
      store.reminders.set(body.thread, list.filter((r) => r.id !== body.id));
      res.writeHead(204).end();
      return true;
    }
    const span = /^(\d{1,5})(m|h|d)$/.exec(String(body.after || ''));
    const seconds = span ? Number(span[1]) * { m: 60, h: 3600, d: 86400 }[span[2]] : 0;
    if (seconds < 60 || seconds > 7 * 86400) {
      return json(res, { error: 'give `after` as a duration (30m, 4h, 2d), at most 7 days' }, 400);
    }
    if (list.length >= 3) {
      return json(res, { error: 'You have 3 reminders waiting in this thread: cancel one first.' }, 400);
    }
    const at = Date.now();
    const reminder = {
      id: `r${at}`,
      seconds,
      set: new Date(at).toISOString(),
      due: new Date(at + seconds * 1000).toISOString(),
      note: String(body.note || '').trim(),
    };
    store.reminders.set(body.thread, [...list, reminder]);
    return json(res, { reminder }, 201);
  }
  if (url.pathname === '/api/agent/sidebar/seen' && req.method === 'POST') {
    // As src/agent/stub.js sawSidebar: only the viewer's own answers, once.
    const { thread: key, ids } = await readJson(req);
    const entry = store.threads.get(key);
    if (!Array.isArray(ids) || !ids.length) {
      return json(res, { error: 'name the answers seen' }, 400);
    }
    if (!entry || !maySee(entry)) {
      return json(res, { error: 'not found' }, 404);
    }
    const seen = (store.sidebars.get(key) || [])
      .filter((m) => ids.includes(m.id) && m.role === 'agent' && m.to === ME && m.unseen);
    for (const m of seen) {
      m.unseen = false;
    }
    if (seen.length) {
      broadcast(entry.row.team, { type: 'sidebar-seen', thread: key, person: ME });
    }
    res.writeHead(204).end();
    return true;
  }
  if (url.pathname === '/api/draft' && (req.method === 'PUT' || req.method === 'DELETE')) {
    // As src/drafts.js: `base` is the version the text was written from.
    const {
      thread: key, text: body, mentions = [], sources, files: keep, base = null,
    } = await readJson(req);
    const entry = store.threads.get(key);
    if (!entry || !inTeam(entry.row.team)) {
      return json(res, { error: 'not found' }, 404);
    }
    const current = drafts.get(key);
    const conflict = () => json(res, {
      error: `${current.by.name} changed this draft meanwhile`, conflict: true, draft: current,
    }, 409);
    if (req.method === 'DELETE') {
      if (current && base && current.updated_at !== base) {
        return conflict();
      }
      drafts.delete(key);
      broadcast(entry.row.team, { type: 'draft', thread: key });
      return json(res, { ok: true, discarded: Boolean(current), draft: current || null });
    }
    if (!current && base) {
      return json(res, {
        error: 'This draft was discarded or sent meanwhile', conflict: true, draft: null,
      }, 409);
    }
    if (!String(body || '').trim()) {
      return json(res, { error: 'write something to save (up to 8000 characters)' }, 400);
    }
    if (current && current.updated_at !== base) {
      return conflict();
    }
    const at = new Date().toISOString();
    const me = store.people.get(ME);
    const draft = {
      thread: key,
      body,
      mentions,
      sources: sources ?? current?.sources ?? [],
      // As src/draftfiles.js: the ids it keeps, or all of them.
      files: (current?.files || []).filter((f) => !keep || keep.includes(f.id)),
      by: { id: ME, name: me.name },
      created_at: current ? current.created_at : at,
      updated_at: at,
    };
    drafts.set(key, draft);
    console.log(`draft saved on ${key}`);
    broadcast(entry.row.team, { type: 'draft', thread: key });
    return json(res, { ok: true, draft });
  }
  if ((url.pathname === '/api/post' || url.pathname === '/api/post/app') && req.method === 'POST') {
    // /api/post/app: as the opspile app (src/postapp.js), where the channel lets it.
    const app = url.pathname === '/api/post/app';
    // JSON, or multipart with files, as src/attach.js reads it.
    const { body: posted, files } = await readPost(req);
    const {
      thread: key, channel, text: reply, mentions = [], draft: base,
    } = posted;
    // A reply in a thread started here that the inbox does not have yet (src/post.js `root`):
    // the platform takes it, and it arrives after the thread does.
    if (channel && posted.root !== undefined && !app) {
      const ch = postable().get(channel);
      if (!ch || !String(reply || '').trim()) {
        return json(res, { error: 'not found' }, 404);
      }
      await new Promise((r) => {
        setTimeout(r, SEND_MS * (0.6 + Math.random() * 0.8));
      });
      const at = new Date();
      const { key: startedKey, id } = store.replyIn(ch, String(posted.root), at.getTime());
      const arrive = () => {
        if (!store.threads.get(startedKey)) {
          setTimeout(arrive, 500);
          return;
        }
        store.post(startedKey, 'dana', String(reply).trim(), at.toISOString(), id);
        broadcast(ch.team, { type: 'thread', thread: startedKey });
      };
      setTimeout(arrive, ARRIVE_MS);
      return json(res, {
        ok: true, platform: ch.source, id, text: String(reply).trim(),
      });
    }
    // A thread started in a channel (src/post.js `channelPlace`): it arrives like a reply.
    if (channel && !app) {
      const ch = postable().get(channel);
      if (!ch || (!String(reply || '').trim() && !files.length)) {
        return json(res, { error: 'not found' }, 404);
      }
      await new Promise((r) => {
        setTimeout(r, SEND_MS);
      });
      if (ch.rejects) {
        return json(res, { error: `Slack: ${ch.rejects}` }, 502);
      }
      const at = new Date();
      const started = store.startId(ch, at.getTime());
      setTimeout(() => {
        store.start(ch, started, 'dana', String(reply).trim(), at.toISOString());
        broadcast(ch.team, { type: 'thread', thread: started.key });
      }, ARRIVE_MS);
      return json(res, {
        ok: true,
        platform: ch.source,
        id: started.id,
        text: String(reply).trim(),
        thread: started.key,
        ...invitedFor([...store.threads.values()].find((t) => t.ch === ch), mentions),
        ...remindersFor([...store.threads.values()].find((t) => t.ch === ch), mentions, started.id),
      });
    }
    if (app && !store.threads.get(key)?.ch.appPosting) {
      return json(res, { error: 'the opspile app does not post in this channel: turn on "Post messages" for it or its team in the knowledge-base editor first' }, 409);
    }
    // The agent's draft it sends, for the offer to let it post (src/postoffer.js).
    const agentDraft = Boolean(base) && drafts.get(key)?.updated_at === base
      && drafts.get(key).by.id === AGENT.id;
    if (base && drafts.get(key)?.updated_at === base) {
      drafts.delete(key);
    }
    if (mentions.length) {
      console.log(`post mentions ${JSON.stringify(mentions)}`);
    }
    const entry = store.threads.get(key);
    if (!entry || !inTeam(entry.row.team) || (!String(reply || '').trim() && !files.length)) {
      return json(res, { error: 'not found' }, 404);
    }
    const rule = app ? appRule(entry.row.source)
      : personRule(entry.row.source, entry.row.source === 'slack' ? 'files:write' : '');
    const refused = checkFiles(rule, files);
    if (refused) {
      const again = rule.reconnect ? { reconnect: rule.reconnect, files: true } : {};
      return json(res, { error: refused, ...again }, 400);
    }
    if (files.length) {
      console.log(`post with ${files.length} file(s): ${files.map((f) => `${f.name} (${f.size} bytes)`).join(', ')}`);
    }
    await new Promise((r) => {
      setTimeout(r, SEND_MS * (0.6 + Math.random() * 0.8));
    });
    // A channel that turns replies away (fixtures: `rejects`), as Slack does an archived one.
    if (entry.ch.rejects && !app) {
      return json(res, { error: `Slack: ${entry.ch.rejects}` }, 502);
    }
    // As the real reply would: emoji names as the platform knows them (src/shortcodes.js,
    // with a stand-in for Clef), and it arrives a while later, like a platform event, with
    // the platform's id, and on Slack with emoji as :shortcodes: and _italics_ as Slack
    // writes them.
    const { text: resolved } = await resolveShortcodes({ AI: DEV_CLEF }, String(reply).trim(), {
      source: entry.row.source,
    });
    const { text: sent, outside } = app ? { text: resolved, outside: {} }
      : outsideFor(entry, mentions, resolved);
    const at = new Date();
    const id = store.newId(key, at.getTime());
    const arrived = entry.row.source === 'slack'
      ? sent.replace(/🤖/g, ':robot_face:').replace(/🥁/g, ':drum_with_drumsticks:')
        .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, '$1_$2_')
      : sent;
    // The files as the platform's message lists them, served by this preview.
    const attached = files.map((f) => {
      const href = store.upload(f.name, f.type, f.bytes);
      return /^image\//.test(f.type) ? `![${f.name}](${href})` : `- [${f.name}](${href})`;
    });
    const listed = attached.length ? `\n\nAttachments:\n${[
      attached.filter((a) => a.startsWith('!')).join('\n'),
      attached.filter((a) => a.startsWith('-')).join('\n'),
    ].filter(Boolean).join('\n\n')}` : '';
    setTimeout(() => {
      store.post(key, app ? 'app' : 'dana', `${arrived}${listed}`.trim(), at.toISOString(), id);
      broadcast(entry.row.team, { type: 'thread', thread: key });
    // As the bot, it comes back later still in production (now and then after a minute).
    }, app ? ARRIVE_MS * 1.5 : ARRIVE_MS);
    return json(res, {
      ok: true,
      platform: entry.row.source,
      id,
      text: sent,
      ...invitedFor(entry, mentions),
      ...remindersFor(entry, mentions, id),
      ...outside,
      ...(agentDraft ? postingOfferFor(entry) : {}),
    });
  }
  // As src/join.js: asking admin-bot to add Dana to a Teams team she is not in. Here the admins
  // approve it a minute later (`JOIN_APPROVED_MS`), and GET /api/join says she is in then.
  if (url.pathname === '/api/join') {
    const key = req.method === 'POST' ? (await readJson(req)).thread : url.searchParams.get('thread');
    const entry = store.threads.get(key);
    const ch = entry && entry.ch;
    if (!entry || !mayWork(entry)) {
      return json(res, { error: 'not found' }, 404);
    }
    if (req.method === 'POST') {
      if (ch.notInTeam) {
        joinAsked.set(ch.channelId, Date.now());
      }
      return json(res, ch.notInTeam ? { ok: true, requested: true } : { ok: true, member: true });
    }
    return json(res, { member: ch.notInTeam ? (joinedTeam(ch) && 'in') || 'out' : null });
  }
  // Writing a reply in a customer portal's thread: the portal is told, which is not here.
  if (url.pathname === '/api/typing' && req.method === 'POST') {
    res.writeHead(204).end();
    return true;
  }
  if (url.pathname === '/api/edit' && req.method === 'POST') {
    // As src/edit.js: the platform takes the edit, and its event brings it back a moment later.
    const { thread: key, id, text: changed } = await readJson(req);
    const entry = store.threads.get(key);
    const m = entry && inTeam(entry.row.team) && entry.messages.find((x) => x.id === id);
    const meta = m && { ...m, thread: key };
    const how = meta && editableOf(meta, entry.row.source);
    if (!how || !String(changed || '').trim()) {
      return json(res, { error: m ? 'you can only edit messages you sent' : 'not found' }, m ? 403 : 404);
    }
    console.log(`edit ${key}|${id} as ${how}`);
    setTimeout(() => {
      store.edit(key, id, String(changed).trim());
      broadcast(entry.row.team, { type: 'thread', thread: key });
    }, 1200);
    return json(res, {
      ok: true, platform: entry.row.source, id, as: how,
    });
  }
  if (url.pathname === '/api/delete' && req.method === 'POST') {
    // As src/edit.js `remove`: the platform deletes it, and its event says so a moment later;
    // one not back yet is known by its post's answer (here: the threads it may be in, mine).
    const asked = await readJson(req);
    const { id } = asked;
    const ch = asked.channel && postable().get(asked.channel);
    // A thread started here: its first message's (`id`), or the one a reply went into (`root`).
    const key = asked.thread || (ch && store.replyIn(ch, String(asked.root || id), 0).key);
    const entry = key && store.threads.get(key);
    const m = entry?.messages.find((x) => x.id === id);
    if (entry && !inTeam(entry.row.team)) {
      return json(res, { error: 'not found' }, 404);
    }
    const how = m ? editableOf({ ...m, thread: key }, entry.row.source) : 'user';
    if (!how && !m?.deletedAt) {
      return json(res, { error: 'you can only delete messages you sent' }, 403);
    }
    await new Promise((r) => {
      setTimeout(r, SEND_MS);
    });
    console.log(`delete ${key}|${id} as ${how || 'gone already'}`);
    setTimeout(() => {
      store.remove(key, id);
      if (entry) {
        broadcast(entry.row.team, { type: 'thread', thread: key });
      }
    }, 1200);
    return json(res, {
      ok: true, platform: (entry?.ch || ch).source, thread: key, id, as: how || 'user',
    });
  }
  if (url.pathname === '/api/react' && req.method === 'POST') {
    const {
      thread: key, id, emoji, remove,
    } = await readJson(req);
    const entry = store.threads.get(key);
    if (!entry || !inTeam(entry.row.team) || !entry.messages.some((m) => m.id === id) || !emoji) {
      return json(res, { error: 'not found' }, 404);
    }
    const native = entry.row.source === 'teams' ? PICKER_TEAMS[emoji] || emoji : emoji;
    // The platform takes a moment, as with a reply; the page shows the reaction meanwhile.
    await new Promise((r) => {
      setTimeout(r, SEND_MS);
    });
    setReaction(entry, id, native, remove);
    console.log(`react ${remove ? '-' : '+'}${native}`);
    broadcast(entry.row.team, { type: 'thread', thread: key });
    return json(res, { ok: true, emoji: native });
  }
  // As src/threadlinks.js `dismissAbout` and `dismissLink`: a link of the fixtures said wrong.
  const unlink = /^\/api\/thread\/(about|related)\/dismiss$/.exec(url.pathname);
  if (unlink && req.method === 'POST') {
    const body = await readJson(req);
    const entry = store.threads.get(body.thread);
    if (!entry || !inTeam(entry.row.team)) {
      return json(res, { error: 'not found' }, 404);
    }
    const found = unlink[1] === 'about'
      ? store.threadOrgs.find((r) => r.thread === body.thread && r.org === body.org
        && r.role === (body.role === 'partner' ? 'partner' : 'about'))
      : store.threadLinks.find((l) => [l.a, l.b].includes(body.thread)
        && [l.a, l.b].includes(body.other));
    if (!found) {
      return json(res, { error: 'not linked' }, 404);
    }
    found.dismissed = !body.undo;
    broadcast(entry.row.team, { type: 'thread', thread: body.thread });
    return json(res, { ok: true, thread: body.thread, dismissed: !body.undo });
  }
  // As src/api.js's /api/signals/…: the fixtures' signal sources of a team or a customer.
  if (url.pathname.startsWith('/api/signals/')) {
    const sources = store.signalSources || [];
    const body = req.method === 'POST' ? await readJson(req) : {};
    const scope = req.method === 'POST' ? (sources.find((x) => x.id === body.id)?.scope || body.scope) : url.searchParams.get('scope');
    const listed = () => sources.filter((x) => x.scope === scope);
    if (url.pathname === '/api/signals/channels') {
      const [kind, slug] = String(scope || '').split(':');
      const channels = [...new Map([...store.threads.values()].map((t) => t.row)
        .filter((r) => (kind === 'team' ? r.team : r.org) === slug)
        .map((r) => [`${r.source}:${r.tenant}:${r.channel_id}`, { channel: `${r.source}:${r.tenant}:${r.channel_id}`, name: r.channel_name || r.channel_id, platform: r.source }])).values()];
      return json(res, { channels });
    }
    if (url.pathname === '/api/signals/sources' && req.method === 'GET') {
      return json(res, { sources: listed(), may: true, kinds: store.signalKinds });
    }
    if (url.pathname === '/api/signals/sources' && req.method === 'POST') {
      if (body.kind !== 'channel' && !/^https:\/\/[^/]+\.[^/]+/.test(String(body.url || ''))) {
        return json(res, { error: 'Give the feed\'s https address (a public host name).' }, 400);
      }
      sources.push({
        id: `sig_fx_${sources.length + 1}`, scope: body.scope, kind: body.kind, name: body.name || body.url || body.channel, url: body.url || null, channel: body.channel || null, include: body.include || 'bots', enabled: true, created_by: 'dana@staff.example', polled_at: null, failed_at: null, error: null, items: 0, last_at: null,
      });
      return json(res, { ok: true, sources: listed() });
    }
    const x = sources.find((y) => y.id === body.id);
    if (!x) {
      return json(res, { error: 'not found' }, 404);
    }
    if (url.pathname === '/api/signals/sources/remove') {
      sources.splice(sources.indexOf(x), 1);
    } else {
      x.enabled = Boolean(body.enabled);
    }
    return json(res, { ok: true, sources: listed() });
  }
  // As src/api.js's /api/hunch…: the fixtures' hunches decided, a thread taken out, drafts.
  if (url.pathname.startsWith('/api/hunch') && req.method === 'POST') {
    const body = await readJson(req);
    const h = (store.hunches || []).find((x) => x.id === body.id);
    if (!h) {
      return json(res, { error: 'not found' }, 404);
    }
    const touched = () => {
      h.updated_at = new Date().toISOString();
      for (const m of h.members) {
        const entry = store.threads.get(m.entry);
        if (entry) {
          broadcast(entry.row.team, { type: 'thread', thread: m.entry });
        }
      }
    };
    const mine = h.members.filter((m) => !m.dismissed && m.p >= 0.5)
      .map((m) => m.entry).filter((k) => inTeam(store.threads.get(k)?.row.team));
    if (url.pathname === '/api/hunch') {
      if (body.version !== h.updated_at) {
        return json(res, { error: 'changed meanwhile: read it again' }, 409);
      }
      h.status = body.status;
      touched();
      return json(res, { ok: true, id: h.id, status: h.status });
    }
    if (url.pathname === '/api/hunch/thread') {
      const m = h.members.find((x) => x.entry === body.thread);
      if (!m) {
        return json(res, { error: 'not in this hunch' }, 404);
      }
      m.dismissed = !body.undo;
      touched();
      return json(res, { ok: true });
    }
    if (url.pathname === '/api/hunch/drafts') {
      console.log(`hunch drafts for ${mine.length} threads: ${String(body.text || '').slice(0, 60)}`);
      return json(res, { ok: true, drafted: mine, kept: [] });
    }
    if (url.pathname === '/api/hunch/workable') {
      return json(res, { ok: true, threads: mine });
    }
  }
  if (url.pathname === '/api/resolve' && req.method === 'POST') {
    const { thread: key, undo } = await readJson(req);
    const entry = store.threads.get(key);
    if (!entry || !inTeam(entry.row.team)) {
      return json(res, { error: 'not found' }, 404);
    }
    // The agent's resolution comes off with an undo, as src/react.js takes it off.
    if (undo && agentResolved.delete(key)) {
      console.log('resolve undo (the agent\'s)');
      broadcast(entry.row.team, { type: 'thread', thread: key });
      return json(res, { ok: true, resolved: false, agent: true });
    }
    if (!entry.row.root_at) {
      return json(res, { error: 'the first message of this thread is not known yet' }, 409);
    }
    const emoji = entry.row.source === 'teams' ? '✅' : 'white_check_mark';
    const mine = (reactions.get(`${key}|${entry.row.root_id}`) || [])
      .some((r) => r.person === ME && CHECKS.has(r.emoji));
    if (undo && !mine) {
      return json(res, { error: 'you have not resolved this thread; only whoever did can undo it' }, 409);
    }
    setReaction(entry, entry.row.root_id, emoji, true);
    if (!undo) {
      setReaction(entry, entry.row.root_id, emoji, false);
    }
    console.log(`resolve ${undo ? 'undo' : ''}`);
    broadcast(entry.row.team, { type: 'thread', thread: key });
    return json(res, { ok: true, resolved: !undo });
  }
  if (url.pathname === '/api/rank/pick' && req.method === 'POST') {
    // As production checks it (src/rankevents.js), then only said in the log.
    const pick = cleanPick(await readJson(req));
    console.log(pick.error ? `pick refused: ${pick.error}` : `pick ${pick.clicked} over ${pick.shown.length - 1} on screen`);
    return pick.error ? json(res, pick, 400) : res.writeHead(204).end();
  }
  if (url.pathname === '/api/read' && req.method === 'POST') {
    const { thread: key, at } = await readJson(req);
    if (isRequestKey(key)) {
      const r = await adminApi.requests(req, url, { thread: key, at });
      res.writeHead(r.status).end();
      return true;
    }
    const entry = store.threads.get(key);
    if (!entry || !inTeam(entry.row.team) || typeof at !== 'string') {
      return json(res, { error: 'not found' }, 404);
    }
    readInRoom(entry.row.team, key, at);
    res.writeHead(204).end();
    return true;
  }
  return false;
}

// ---- WebSocket (RFC 6455, text frames only, no dependencies) ---------------------------

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(data) {
  const payload = Buffer.from(data);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

/* The framing below is bit-level by nature. */
/* eslint-disable no-bitwise */
/** Splits complete frames off the buffer. Client frames are masked. */
function parseFrames(buf) {
  const frames = [];
  let off = 0;
  for (;;) {
    if (buf.length - off < 2) {
      break;
    }
    const opcode = buf[off] & 0x0f;
    const masked = (buf[off + 1] & 0x80) !== 0;
    let len = buf[off + 1] & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.length < p + 2) {
        break;
      }
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length < p + 8) {
        break;
      }
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    let mask = null;
    if (masked) {
      if (buf.length < p + 4) {
        break;
      }
      mask = buf.subarray(p, p + 4);
      p += 4;
    }
    if (buf.length < p + len) {
      break;
    }
    const payload = Buffer.from(buf.subarray(p, p + len));
    if (mask) {
      for (let i = 0; i < len; i += 1) {
        payload[i] ^= mask[i % 4];
      }
    }
    frames.push({ opcode, payload });
    off = p + len;
  }
  return { frames, rest: buf.subarray(off) };
}
/* eslint-enable no-bitwise */

function handleClientMessage(team, data) {
  let msg;
  try {
    msg = JSON.parse(data);
  } catch {
    return;
  }
  // A request's thread (src/requestthreads.js): its watermark is in the admin D1.
  if (msg.type === 'read' && isRequestKey(msg.thread) && typeof msg.at === 'string') {
    adminApi.requests({ method: 'POST' }, new URL('http://localhost/api/read'), { thread: msg.thread, at: msg.at })
      .then(() => broadcast(team, { type: 'reads', reads: [{ person: ME, thread: msg.thread, at: msg.at }] }));
  }
  if (msg.type === 'read' && store.threads.get(msg.thread)) {
    readInRoom(team, msg.thread, msg.at);
  }
}

/** Answers the handshake. Returns false, after refusing, when this is not a WebSocket request. */
function acceptUpgrade(req, socket) {
  if (req.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return false;
  }
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n'
    + `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  return true;
}

/** Calls `onText` for each text frame from the browser, and answers pings and closes. */
function readFrames(socket, onText) {
  let pending = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    const parsed = parseFrames(Buffer.concat([pending, chunk]));
    pending = parsed.rest;
    for (const f of parsed.frames) {
      if (f.opcode === 0x8) {
        socket.end();
      } else if (f.opcode === 0x9) {
        socket.write(Buffer.from([0x8a, f.payload.length, ...f.payload]));
      } else if (f.opcode === 0x1) {
        onText(f.payload.toString('utf8'));
      }
    }
  });
}

function fakeLive(req, socket, team) {
  if (!inTeam(team) || !acceptUpgrade(req, socket)) {
    return;
  }
  const conn = {
    send: (data) => socket.write(frame(data)),
  };
  if (!sockets.has(team)) {
    sockets.set(team, new Set());
  }
  sockets.get(team).add(conn);
  const drop = () => sockets.get(team)?.delete(conn);
  socket.on('close', drop);
  socket.on('error', drop);
  readFrames(socket, (data) => (data === 'ping' ? conn.send('pong') : handleClientMessage(team, data)));
}

/**
 * Relays the production team socket to the browser. Messages from the browser are dropped:
 * the preview never marks anything read in production.
 */
function relayLive(req, socket, team, b) {
  if (!acceptUpgrade(req, socket)) {
    return;
  }
  const upstream = new WebSocket(
    `${b.origin.replace(/^https/, 'wss')}/api/live?team=${encodeURIComponent(team)}`,
    { headers: { cookie: b.cookie } },
  );
  upstream.onmessage = (e) => socket.write(frame(String(e.data)));
  upstream.onopen = () => console.log(`[live] production socket open (${team})`);
  upstream.onerror = () => socket.end();
  upstream.onclose = (e) => {
    console.log(`[live] production socket closed (${e.code})`);
    socket.end();
  };
  socket.on('close', () => upstream.close());
  socket.on('error', () => upstream.close());
  // The room answers `ping` (src/room.js); here the relay does, as reads are not passed on.
  readFrames(socket, (data) => {
    if (data === 'ping') {
      socket.write(frame('pong'));
    }
  });
}

function upgrade(req, socket, url) {
  const team = url.searchParams.get('team');
  if (backendState.mode === 'prod') {
    relayLive(req, socket, team, backendState);
  } else {
    fakeLive(req, socket, team);
  }
}

// ---- live reload -----------------------------------------------------------------------

const RELOAD_CLIENT = `<script>(() => {
  const es = new EventSource('/__dev/reload');
  let lost = false;
  es.onerror = () => { lost = true; };
  es.onopen = () => { if (lost) location.reload(); };
  es.onmessage = () => location.reload();
})();</script>`;

// /__dev/menu?case= (see `menuPage`): the page it opens shows your menu open, once it knows who
// you are and has drawn what it loads.
const MENU_CLIENT = `<script>(() => {
  if (sessionStorage.getItem('opspile.dev.menu') !== '1') return;
  sessionStorage.removeItem('opspile.dev.menu');
  const open = () => {
    const menu = document.getElementById('menu');
    if (!menu || !document.getElementById('me')?.textContent) {
      setTimeout(open, 150);
      return;
    }
    setTimeout(() => menu.showPopover(), 1500);
  };
  open();
})();</script>`;

/**
 * GET /__dev/menu: every page's menu, a link to each (`menuCases`); with `?case=`, that page,
 * its menu open (MENU_CLIENT).
 */
function menuPage(url) {
  const cases = menuCases(store);
  const name = url.searchParams.get('case');
  if (name && !cases[name]) {
    return { status: 404, html: `no menu case ${name}: ${Object.keys(cases).join(', ')}\n` };
  }
  if (name) {
    const to = JSON.stringify(cases[name].href);
    return { status: 200, html: `<!doctype html><script>sessionStorage.setItem('opspile.dev.menu', '1'); location.replace(${to});</script>` };
  }
  const rows = Object.entries(cases).map(([id, c]) => `<li><a href="/__dev/menu?case=${id}">${c.label}</a>${c.admin && !ADMIN ? ' (the admin team\'s: run with --admin)' : ''}</li>`);
  return { status: 200, html: `<!doctype html><meta charset="utf-8"><title>Your menu, every page</title><h1>Your menu, on every page</h1><ul>${rows.join('')}</ul>` };
}

function banner() {
  const prod = backendState.mode === 'prod';
  const label = prod
    ? 'production API · read-only'
    : `fake data${backendState.expired ? ' · production session not accepted: npm run ui:session' : ''}`;
  const color = prod ? '#2e9e5b' : '#b4540a';
  return '<div id="dev-banner" style="position:fixed;left:8px;bottom:calc(8px + env(safe-area-inset-bottom));z-index:9999;'
    + `font:12px system-ui;padding:3px 8px;border-radius:6px;background:${color};color:#fff">`
    + `${label}</div>`;
}

/**
 * The pages' scripts and shared stylesheets, ui/*.js and ui/*.css, read again on every page
 * load (src/pages.js imports them).
 */
async function scripts() {
  const names = (await readdir(uiDir)).filter((f) => /\.(js|css)$/.test(f));
  return Object.fromEntries(await Promise.all(names.map(async (f) => [f, await readFile(join(uiDir, f), 'utf8')])));
}

/*
 * Controls for the filter rail (see syncRail in ui/inbox.js), in the inbox only: fold it or not,
 * its width and the open column's, and keep it slid out. Kept in localStorage.
 */
const RAIL_CLIENT = `<div id="dev-rail" style="position:fixed;right:8px;bottom:calc(8px + env(safe-area-inset-bottom));z-index:9999;
  font:12px system-ui;padding:6px 10px;border-radius:8px;background:#222a;color:#fff;backdrop-filter:blur(6px);
  display:grid;grid-template-columns:auto auto 3.5em;gap:3px 8px;align-items:center">
  <b style="grid-column:1/-1">Filter rail <span id="dev-rail-w" style="font-weight:400;opacity:.7"></span></b>
  <label for="dev-rail-mode">fold</label><select id="dev-rail-mode" style="font:inherit;padding:0 4px">
    <option value="">auto</option><option value="on">always</option><option value="off">never</option></select><span></span>
  <label for="dev-rail-rail">rail</label><input id="dev-rail-rail" type="range" min="36" max="140"><output></output>
  <label for="dev-rail-open">open</label><input id="dev-rail-open" type="range" min="200" max="380"><output></output>
  <label for="dev-rail-pin">slid out</label><input id="dev-rail-pin" type="checkbox" style="justify-self:start"><span></span>
</div><script>(() => {
  const KEY = 'dev-rail';
  const s = { mode: '', rail: 68, open: 270, pin: false, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
  const $ = (id) => document.getElementById('dev-rail-' + id);
  const apply = () => {
    const root = document.documentElement;
    if (s.mode) root.dataset.rail = s.mode; else delete root.dataset.rail;
    root.style.setProperty('--rail', s.rail + 'px');
    root.style.setProperty('--filters-w', s.open + 'px');
    $('rail').nextElementSibling.textContent = s.rail + 'px';
    $('open').nextElementSibling.textContent = s.open + 'px';
    dispatchEvent(new Event('resize'));
    document.querySelector('main')?.classList.toggle('railopen', s.pin);
    localStorage.setItem(KEY, JSON.stringify(s));
  };
  const width = () => { $('w').textContent = innerWidth + 'px wide'; };
  $('mode').value = s.mode; $('rail').value = s.rail; $('open').value = s.open; $('pin').checked = s.pin;
  $('mode').onchange = (e) => { s.mode = e.target.value; apply(); };
  $('rail').oninput = (e) => { s.rail = Number(e.target.value); apply(); };
  $('open').oninput = (e) => { s.open = Number(e.target.value); apply(); };
  $('pin').onchange = (e) => { s.pin = e.target.checked; apply(); };
  addEventListener('resize', width);
  width(); apply();
})();</script>`;

/**
 * A page in color scheme `scheme` (UI_SCHEME=light or dark), whatever the browser prefers (for
 * screenshots of both); in the browser's without one.
 */
function schemed(served, scheme = process.env.UI_SCHEME) {
  if (scheme !== 'light' && scheme !== 'dark') {
    return served;
  }
  const other = scheme === 'light' ? 'dark' : 'light';
  return served.replaceAll(`(prefers-color-scheme: ${scheme})`, 'all')
    .replaceAll(`(prefers-color-scheme: ${other})`, 'not all')
    .replace('</head>', `<style>:root { color-scheme: ${scheme} !important; }</style>\n</head>`);
}

/** ui/<name>.html as the Worker serves it, with the banner and live reload. */
async function uiPage(name) {
  const html = await readFile(join(uiDir, name), 'utf8');
  const served = schemed((name === 'inbox.html' ? servedInbox : servedPage)(html, await scripts()));
  const rail = name === 'inbox.html' ? RAIL_CLIENT : '';
  return served.replace('</body>', `${banner()}${rail}${MENU_CLIENT}${RELOAD_CLIENT}\n</body>`);
}

function reloadStream(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  res.write(': connected\n\n');
  reloadClients.add(res);
  req.on('close', () => reloadClients.delete(res));
}

function watchUi() {
  let timer;
  watch(uiDir, (event, file) => {
    if (file && !/\.(html|js|css)$/.test(file)) {
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      for (const res of reloadClients) {
        res.write('data: reload\n\n');
      }
      console.log(`[ui] ${file || 'ui/'} changed, reloading ${reloadClients.size} page(s)`);
    }, 100);
  });
}

// ---- simulated traffic -----------------------------------------------------------------

const LINES = [
  'Still seeing it on the second region too.',
  'Rolled back the change, watching the error rate now.',
  'Can we get an ETA on this? Our on-call is asking.',
  'Confirmed fixed on our side, thanks!',
  'Opened a ticket, linking it here.',
];

/**
 * A new message in a random conversation, or in `key` (POST /__dev/simulate?thread=). One in
 * five, and every one with `mention` (`&mention=1`), mentions Dana, who is notified of it, as
 * of any message in a thread of theirs.
 */
function simulate(key, mention = Math.random() < 0.2) {
  const live = [...store.threads.values()].filter((e) => e.row.kind === 'channel');
  const entry = store.threads.get(key) || live[Math.floor(Math.random() * live.length)];
  const teamMembers = members(entry.row.team).map((m) => store.people.get(m.id));
  // Customers of the thread's org answer sometimes, staff the rest of the time.
  const customers = [...store.people.values()].filter((p) => p.org === entry.row.org);
  const pool = customers.length && Math.random() < 0.5 ? customers : teamMembers;
  const others = pool.filter((p) => p.id !== ME);
  const sender = others[Math.floor(Math.random() * others.length)] || pool[0];
  const line = LINES[Math.floor(Math.random() * LINES.length)];
  const at = new Date().toISOString();
  const body = mention ? `@${store.me.name} ${line}` : line;
  store.post(entry.row.thread, sender.key, body, at);
  if (mention) {
    store.mentions.push({ thread: entry.row.thread, person: ME, at });
  }
  const byName = new Map([...store.people.values()].map((p) => [p.name, p.id]));
  const involved = [...new Set([
    ...entry.messages.map((m) => byName.get(m.author.name)),
    ...store.mentions.filter((m) => m.thread === entry.row.thread).map((m) => m.person),
  ])].filter(Boolean);
  // As src/normalizer.js announces it: whom the message newly mentions, whose thread it is, and
  // who wrote it.
  broadcast(entry.row.team, {
    type: 'thread',
    thread: entry.row.thread,
    mentions: mention ? [ME] : [],
    involved,
    by: sender.id,
    author: sender.name,
    at,
  });
  console.log(`[sim] ${sender.name} in ${entry.row.channel_name}`);
}

/**
 * Dana's terminal for the open browser request of thread `key` (the first one she may connect,
 * by default) held at `step` of the listen console (`terminalStep`), or disconnected (`end`):
 * `{ thread, view }`, or `{ error }`. POST /__dev/terminal?step=<step>&thread=<key>.
 */
let heldRequest = null;
function holdTerminal(step, key) {
  // The request held before, or one nobody connected yet (or Dana did).
  const open = (r) => r.id === heldRequest
    || (r.status === 'pending' && (!r.operator || r.operator.id === ME));
  const found = [...store.browserRequests].find(([k, list]) => (key ? k === key : list.some(open))
    && mayWork(store.threads.get(k)));
  const r = found && found[1].find(open);
  if (!r) {
    return { error: 'No open browser request Dana may connect.' };
  }
  heldRequest = r.id;
  const entry = store.threads.get(found[0]);
  if (step === 'end') {
    delete entry.previewLease;
    return { thread: found[0], view: { phase: 'none' } };
  }
  r.operator = { id: ME, name: 'Dana Ops' };
  const held = terminalStep(step, r, entry.previewLease?.view.session || crypto.randomUUID());
  if (!held) {
    return { error: 'Expected step browser, trust, waiting, request, access or end.' };
  }
  Object.assign(r, held.request);
  entry.previewLease = { request: r.id, view: held.view, hold: true };
  return { thread: found[0], view: held.view };
}

/**
 * A follow-up posted as a new root in the channel of `key` (a random conversation without
 * it), as src/rethread.js sees one: it arrives as a thread of its own, and `after` ms later
 * (30 s in production) is folded into `key`'s group, which the room announces with `folded`.
 * POST /__dev/rethread?into=<key>&after=<ms>; the simulation does it now and then.
 */
function rethread(key, after = RETHREAD_MS) {
  const live = [...store.threads.values()]
    .filter((e) => e.row.kind === 'channel' && e.row.last_at && !e.row.logical_thread);
  const into = store.threads.get(key) || live[Math.floor(Math.random() * live.length)];
  if (!into) {
    return null;
  }
  const { ch } = into;
  const customers = [...store.people.values()].filter((p) => p.org === into.row.org);
  const sender = customers[Math.floor(Math.random() * customers.length)]
    || store.people.get(members(into.row.team)[0].id);
  const at = new Date();
  const started = store.startId(ch, at.getTime());
  const line = LINES[Math.floor(Math.random() * LINES.length)];
  store.start(ch, started, sender.key, line, at.toISOString());
  broadcast(ch.team, {
    type: 'thread', thread: started.key, by: sender.id, author: sender.name, at: at.toISOString(),
  });
  console.log(`[sim] ${sender.name} started a thread in ${ch.name}, folded in ${after / 1000}s`);
  setTimeout(() => {
    const group = store.rethread(started.key, into.row.thread);
    if (group) {
      broadcast(ch.team, { type: 'thread', thread: group, folded: [started.key] });
      console.log(`[sim] folded ${started.key} into ${group}`);
    }
  }, after).unref();
  return started.key;
}

// ---- server ----------------------------------------------------------------------------

// Signed out (POST /__dev/signout): /api/* redirects to the sign-in page, as Access does.
let signedOut = false;
// Overloaded (POST /__dev/busy): the next thread reads answer 503, as src/api.js does.
let busyReads = 0;
let busyThread = null;
let busyPath = '/api/thread';
// Throttled (POST /__dev/throttle): the next writes to a path answer as Microsoft's "not now".
let throttle = { n: 0 };
const SIGNIN_HOST = `127.0.0.1:${PORT}`;
const SIGNIN_PAGE = (back) => `<!doctype html><meta charset="utf-8"><title>Sign in</title>
<body style="font:15px system-ui;display:grid;place-items:center;height:90vh">
<form method="post"><p>Cloudflare Access (preview)</p><input type="hidden" name="back" value="${back.replace(/"/g, '&quot;')}">
<button>Sign in</button></form></body>`;

const server = createServer(async (req, res) => {
  vocabNames = await vocab(adminApi.env);
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === '/__dev/source-page') {
      res.writeHead(200, { 'content-type': 'text/html' }).end(store.sourcePage);
      return;
    }
    if (url.pathname === '/__dev/signout' && req.method === 'POST') {
      signedOut = true;
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === '/__dev/busy' && req.method === 'POST') {
      busyReads = Number(url.searchParams.get('n')) || 6;
      busyThread = url.searchParams.get('thread');
      busyPath = url.searchParams.get('path') || '/api/thread';
      res.writeHead(204).end();
      return;
    }
    if (busyReads > 0 && url.pathname === busyPath && req.method === 'GET'
      && (!busyThread || url.searchParams.get('thread') === busyThread)) {
      busyReads -= 1;
      console.log(`[dev] busy: ${busyPath} answers 503 (${busyReads} more)`);
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' })
        .end(JSON.stringify({ error: 'The inbox is busy: try again in a moment.', busy: true }));
      return;
    }
    if (url.pathname === '/__dev/throttle' && req.method === 'POST') {
      throttle = {
        n: Number(url.searchParams.get('n')) || 1,
        path: url.searchParams.get('path') || '/api/react',
        after: url.searchParams.get('after') || '8',
        status: Number(url.searchParams.get('status')) === 503 ? 503 : 429,
      };
      res.writeHead(204).end();
      return;
    }
    if (throttle.n > 0 && url.pathname === throttle.path && req.method === 'POST') {
      throttle.n -= 1;
      console.log(`[dev] throttle: ${throttle.path} answers ${throttle.status} (${throttle.n} more)`);
      const r = throttledRefusal(new Response(null, {
        status: throttle.status, headers: { 'retry-after': throttle.after },
      }));
      res.writeHead(r.status, { 'content-type': 'application/json', 'retry-after': String(r.throttled.retryAfter) })
        .end(JSON.stringify({ error: r.error, throttled: r.throttled }));
      return;
    }
    if (url.pathname === '/__dev/access-login') {
      if (req.method === 'POST') {
        signedOut = false;
        const back = new URLSearchParams(await new Promise((r) => {
          let b = '';
          req.on('data', (c) => {
            b += c;
          }).on('end', () => r(b));
        })).get('back');
        res.writeHead(302, { location: `http://localhost:${PORT}${back?.startsWith('/') ? back : '/api/me'}` }).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(SIGNIN_PAGE(url.searchParams.get('redirect_url') || '/api/me'));
      return;
    }
    if (signedOut && url.pathname.startsWith('/api/')) {
      const back = encodeURIComponent(`${url.pathname}${url.search}`);
      res.writeHead(302, { location: `http://${SIGNIN_HOST}/__dev/access-login?redirect_url=${back}` }).end();
      return;
    }
    await refreshBackend();
    if (url.pathname === '/') {
      res.writeHead(302, { location: '/inbox' }).end();
      return;
    }
    // Talk (src/talk.js), as the Worker sends it on.
    if (url.pathname === TALK_PATH) {
      res.writeHead(302, { location: talkHref() }).end();
      return;
    }
    // The pages' addresses from before, as the Worker sends them on (src/address.js).
    const moved = url.pathname.startsWith('/inbox') && legacyAddress(`${url.pathname}${url.search}`);
    if (moved) {
      res.writeHead(301, { location: moved, 'cache-control': 'no-store' }).end();
      return;
    }
    // The pages, at every address of theirs, as the Worker serves them.
    const served = pageOf(url.pathname);
    if (served) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      // The Portal page is ui/portaladmin.html: ui/portal.html is the customer portal's own.
      res.end(await uiPage(`${served === 'portal' ? 'portaladmin' : served}.html`));
      return;
    }
    // Every page's menu, open (menuPage).
    if (url.pathname === '/__dev/menu') {
      const { status, html } = menuPage(url);
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }).end(html);
      return;
    }
    // Buttons that try every way the inbox notifies, and open its troubleshooter.
    if (url.pathname === '/__dev/notify') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(await readFile(join(dirname(fileURLToPath(import.meta.url)), 'dev-notify.html')));
      return;
    }
    // A thread's link preview card (src/card.js), the page Browser Run takes its picture of:
    // `?case=` one of `cardCases` (dev-ui-fixtures.mjs), `&level=brief` Teams' brief card,
    // `&level=reduced` the public one of the unfurlers known by their user agent. At
    // 600 by 315 CSS pixels, twice over, it is the picture they show.
    if (url.pathname === '/__dev/card') {
      const cases = cardCases();
      const name = url.searchParams.get('case') || 'incident';
      const pick = { brief: briefOf, reduced: reducedOf };
      const asked = url.searchParams.get('level');
      const level = Object.hasOwn(pick, asked || '') ? asked : 'full';
      if (!cases[name]) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end(`no card case ${name}: ${Object.keys(cases).join(', ')}\n`);
        return;
      }
      const css = cardCss(
        await readFile(join(uiDir, 'spectrum-fonts.css'), 'utf8'),
        await readFile(join(uiDir, 'spectrum-card.css'), 'utf8'),
      );
      const f = pick[level] ? pick[level](cases[name]) : cases[name];
      // Its pictures fetched as the Worker does, so the page is the one Browser Run is given.
      const images = await cardImages(f, level, { cache: null });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(cardDocument(f, level, css, images));
      return;
    }
    // The pages that connect an agent (src/oauth.js), with their headers, CSP too: `?case=` one of
    // `consentCases` or `deviceCases` (dev-ui-fixtures.mjs), `&scheme=light` or `dark` over
    // UI_SCHEME. Their buttons post to /api/oauth/…, which the preview does not have.
    if (url.pathname === '/__dev/consent' || url.pathname === '/__dev/device') {
      const device = url.pathname === '/__dev/device';
      const cases = device ? deviceCases() : consentCases();
      const name = url.searchParams.get('case') || (device ? 'enter' : 'remote');
      if (!cases[name]) {
        res.writeHead(404, { 'content-type': 'text/plain' })
          .end(`no case ${name}: ${Object.keys(cases).join(', ')}\n`);
        return;
      }
      const head = consentHead(await scripts());
      const page = (device ? deviceResponse : consentResponse)({
        ...cases[name], head, person: store.me,
      });
      const scheme = url.searchParams.get('scheme') || undefined;
      const html = schemed(await page.text(), scheme);
      res.writeHead(page.status, Object.fromEntries(page.headers)).end(html);
      return;
    }
    // Dana's list of connected agents, open, with those of the case.
    if (url.pathname === '/__dev/connected-agents') {
      const cases = connectedAgentCases();
      const name = url.searchParams.get('case') || 'several';
      if (!cases[name]) {
        res.writeHead(404, { 'content-type': 'text/plain' })
          .end(`no case ${name}: ${Object.keys(cases).join(', ')}\n`);
        return;
      }
      connectedAgents = cases[name];
      res.writeHead(302, { location: CONNECTED_AGENTS }).end();
      return;
    }
    // The FMC gallery: the guidelines' figures and the stacks, as the inbox draws them.
    if (url.pathname === '/__dev/fmc') {
      const { galleryPage } = await import(`./fmc-gallery.mjs?${Date.now()}`);
      const html = galleryPage(servedPage, await scripts());
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(html);
      return;
    }
    // The Spectrum 2 preview's addresses, as the Worker redirects them.
    const preview = fromPreview(url.pathname, url.search);
    if (preview) {
      res.writeHead(301, { location: preview }).end();
      return;
    }
    if (ICONS[url.pathname] || SOUNDS[url.pathname]) {
      const { type, base64 } = ICONS[url.pathname] || SOUNDS[url.pathname];
      res.writeHead(200, { 'content-type': type }).end(Buffer.from(base64, 'base64'));
      return;
    }
    // The code highlighter, as the Worker serves it.
    const asked = { method: req.method, headers: new Headers(req.headers) };
    const lit = highlightScript(asked, url.pathname) || fmcScript(asked, url.pathname)
      || threeScript(asked, url.pathname);
    if (lit) {
      res.writeHead(lit.status, Object.fromEntries(lit.headers)).end(await lit.text());
      return;
    }
    // The manifest and the service worker, as the Worker serves them.
    const app = pwa({ method: req.method }, url.pathname);
    if (app) {
      res.writeHead(app.status, Object.fromEntries(app.headers)).end(await app.text());
      return;
    }
    if (url.pathname === '/__dev/rethread' && req.method === 'POST') {
      const after = Number(url.searchParams.get('after') ?? NaN);
      const started = rethread(url.searchParams.get('into'), after >= 0 ? after : RETHREAD_MS);
      if (started) {
        json(res, { thread: started });
      } else {
        json(res, { error: 'no thread to fold into' }, 404);
      }
      return;
    }
    if (url.pathname === '/__dev/terminal' && req.method === 'POST') {
      const done = holdTerminal(url.searchParams.get('step'), url.searchParams.get('thread'));
      json(res, done, done.error ? 404 : 200);
      return;
    }
    if (url.pathname === '/__dev/simulate' && req.method === 'POST') {
      simulate(url.searchParams.get('thread'), url.searchParams.get('mention') === '1');
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === '/__dev/oauth/authorize' || url.pathname === '/__dev/okta/v1/authorize') {
      // The made-up wiki's sign-in, and FluffyJaws' Okta (scripts/dev-ui-admin.mjs): granted at
      // once.
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('code', 'preview-code');
      back.searchParams.set('state', url.searchParams.get('state') || '');
      back.searchParams.set('iss', 'https://wiki.mcp.example');
      res.writeHead(302, { location: back.href }).end();
      return;
    }
    // Files attached to messages: the fixtures' and what was sent with a reply.
    const upload = /^\/__dev\/files\/([\w-]+)/.exec(url.pathname);
    if (upload && store.uploads.has(upload[1])) {
      const f = store.uploads.get(upload[1]);
      res.writeHead(200, { 'content-type': f.type, 'x-content-type-options': 'nosniff' }).end(Buffer.from(f.bytes));
      return;
    }
    if (url.pathname === '/__dev/reload') {
      reloadStream(req, res);
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      if (LATENCY_MS) {
        await new Promise((r) => {
          setTimeout(r, LATENCY_MS);
        });
      }
      if (!(await api(req, res, url))) {
        json(res, { error: 'not found' }, 404);
      }
      return;
    }
    text(res, 'not found\n', 404);
  } catch (e) {
    console.error(e);
    json(res, { error: e.message }, 500);
  }
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/api/live' && !signedOut) {
    upgrade(req, socket, url);
  } else {
    socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
  }
});

watchUi();
if (SIMULATE) {
  setInterval(() => {
    if (backendState.mode === 'fake') {
      // Now and then a follow-up posted as a new root, which re-threading folds a while later.
      if (Math.random() < 0.15) {
        rethread();
      } else {
        simulate();
      }
    }
  }, SIM_EVERY_MS).unref();
}

await refreshBackend();
server.listen(PORT, () => {
  console.log(`opspile UI preview: http://localhost:${PORT}/inbox`);
  if (backendState.mode === 'fake') {
    console.log(`signed in as ${store.me.name}; ${SIMULATE ? `new messages every ${SIM_EVERY_MS / 1000}s` : 'no simulated messages'}`);
  }
});
