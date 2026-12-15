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

import { domainOf } from './ids.js';
import {
  fileResponse, fileRow, pictureResponse, uploadFile,
} from './files.js';
import {
  declineAccess, enrollAccess, listAccess, reserveAccess,
} from './integration-requests.js';
import {
  listChannels, listHosts, setAudienceName, setAuto, setHostAuto,
} from './integration-auto.js';
import {
  listLog, listMembers, setChannelState, setHost, setMember,
} from './integration-admin.js';
import {
  addToThread, channelOf, declineLobby, deleteMessage, editMessage, ensureBot, ensureUser,
  openChannel, reactTo, resend, setAudience, setTyping, writeMessage,
} from './store.js';

export { consolidateAccess } from './consolidate.js';

/**
 * What the inbox does in the portal, as it calls Slack's API to post in Slack: the methods of
 * the `PortalPlatform` entrypoint (src/portal/worker.js), which only a Worker of the same
 * account can bind (the inbox's `PORTAL`). Each takes one object and answers `{ ok, … }` or
 * `{ error, status }`; none throws for what the caller got wrong.
 *
 * The inbox says who acts: `author: { email, name, avatar? }` for one of its people (they get
 * an account here, `staff`, by their mail address, with the picture the inbox knows of them),
 * or `{ bot: true, name }` for its app.
 * Nothing here checks who that is. The binding is the trust.
 *
 * What these write comes back to the inbox as events, like anybody's message.
 */

const fail = (error, status = 400) => ({ error, status });

/** The account of whoever the inbox acts as, made when first needed. */
async function actor(env, author, now) {
  if (author && author.bot) {
    return ensureBot(env, author.name, now);
  }
  if (!author || !domainOf(author.email)) {
    return null;
  }
  return ensureUser(env, {
    email: author.email, name: author.name, kind: 'staff', avatar: author.avatar,
  }, now);
}

async function place(env, { domain, channel }) {
  return channelOf(env, String(domain || '').toLowerCase(), channel);
}

/**
 * `{ domain, channel, root?, text, files?, author }`: posts in a thread of the channel, or
 * without `root` starts one, with the files `author` uploaded for it (`upload`).
 * `{ ok, id, root }`.
 */
export async function post(env, args = {}, now = Date.now()) {
  const channel = await place(env, args);
  if (!channel) {
    return fail('no such channel', 404);
  }
  const author = await actor(env, args.author, now);
  if (!author) {
    return fail('say who posts: author { email, name } or { bot, name }');
  }
  return writeMessage(env, channel, author, {
    root: args.root, text: args.text, files: args.files,
  }, now);
}

/**
 * `{ domain, channel, name, type, bytes, width?, height?, author }`: keeps a file for a
 * message `author` is about to post there. `{ ok, file: { id, … } }`.
 */
export async function upload(env, args = {}, now = Date.now()) {
  const channel = await place(env, args);
  if (!channel) {
    return fail('no such channel', 404);
  }
  const author = await actor(env, args.author, now);
  if (!author) {
    return fail('say who uploads: author { email, name } or { bot, name }');
  }
  return uploadFile(env, channel, author, args, now);
}

const gone = () => new Response('not found\n', { status: 404 });

/**
 * `{ domain, channel, id, range? }`: a file of that channel, as a response (the part `range`
 * asks for). The inbox names the channel of the thread it reads the file for, so a link to a
 * file of another channel opens nothing.
 */
export async function file(env, args = {}) {
  const row = await fileRow(env, String(args.domain || '').toLowerCase(), args.id, args.channel || '-');
  return row ? fileResponse(env, row, args.range) : gone();
}

/** `{ user }`: the picture account `user` uploaded, as a response; 404 without one. */
export async function avatar(env, args = {}) {
  const row = await env.DB.prepare('SELECT avatar_key FROM users WHERE id = ?')
    .bind(String(args.user || '')).first();
  return pictureResponse(env, row && row.avatar_key);
}

/** `{ domain }`: the logo the customer uploaded, as a response; 404 without one. */
export async function logo(env, args = {}) {
  const row = await env.DB.prepare('SELECT logo_key FROM lobbies WHERE domain = ?')
    .bind(String(args.domain || '').toLowerCase()).first();
  return pictureResponse(env, row && row.logo_key);
}

/**
 * `{ domain, channel, root, author }`: `author` is writing a reply in thread `root`, which the
 * thread's readers are shown for a few seconds. `{ ok }`.
 */
export async function typing(env, args = {}, now = Date.now()) {
  const channel = await place(env, args);
  if (!channel) {
    return fail('no such channel', 404);
  }
  const author = await actor(env, args.author, now);
  if (!author) {
    return fail('say who writes: author { email, name }');
  }
  return setTyping(env, channel, author, args.root, now);
}

/** `{ domain, channel, id, text, author }`: changes the text of a message `author` wrote. */
export async function edit(env, args = {}, now = Date.now()) {
  const channel = await place(env, args);
  if (!channel) {
    return fail('no such channel', 404);
  }
  const author = await actor(env, args.author, now);
  if (!author) {
    return fail('say who edits: author { email, name } or { bot, name }');
  }
  return editMessage(env, channel, author, { id: args.id, text: args.text }, now);
}

/** `{ domain, channel, id, author }`: deletes a message `author` wrote. */
export async function remove(env, args = {}, now = Date.now()) {
  const channel = await place(env, args);
  if (!channel) {
    return fail('no such channel', 404);
  }
  const author = await actor(env, args.author, now);
  if (!author) {
    return fail('say who deletes: author { email, name } or { bot, name }');
  }
  return deleteMessage(env, channel, author, { id: args.id }, now);
}

/** `{ domain, channel, id, emoji, removed?, author }`: a reaction on a message, or off it. */
export async function react(env, args = {}, now = Date.now()) {
  const channel = await place(env, args);
  if (!channel) {
    return fail('no such channel', 404);
  }
  const author = await actor(env, args.author, now);
  if (!author) {
    return fail('say who reacts: author { email, name } or { bot, name }');
  }
  return reactTo(env, channel, author, {
    id: args.id, emoji: args.emoji, removed: Boolean(args.removed),
  }, now);
}

/**
 * `{ domain, name, topic?, by: { email, name } }`: opens a channel for a lobby, which is
 * `open` from then on. `{ ok, channel: { id, name } }`.
 */
export async function open(env, args = {}, now = Date.now()) {
  return openChannel(env, String(args.domain || '').toLowerCase(), {
    name: args.name, topic: args.topic, by: args.by,
  }, now);
}

/** `{ domain, reason? }`: declines what a lobby asked for. */
export async function decline(env, args = {}, now = Date.now()) {
  return declineLobby(env, String(args.domain || '').toLowerCase(), { reason: args.reason }, now);
}

/** `{ domain, channel, root? }`: the events of a thread's messages (or a channel's) again. */
export async function again(env, args = {}, now = Date.now()) {
  const channel = await place(env, args);
  if (!channel) {
    return fail('no such channel', 404);
  }
  return resend(env, channel, args.root || null, now);
}

/**
 * The integration's access requests (src/portal/integration-requests.js), for the inbox's admin
 * team: `accessRequests({ id?, count? })` lists them, `reserveAccess({ id, customer, name, by })`
 * reserves a new tenant's channel, `enrollAccess({ id, name, by, enable? })` enrolls the person
 * (and enables the reserved channel), `declineAccess({ id, reason?, by })` declines.
 */
export const accessRequests = (env, args = {}) => listAccess(env, args);
export const reserve = (env, args = {}, now = Date.now()) => reserveAccess(env, args, now);
export const enroll = (env, args = {}, now = Date.now()) => enrollAccess(env, args, now);
export const declineRequest = (env, args = {}, now = Date.now()) => declineAccess(env, args, now);

/**
 * The channels of the integration's user-token hosts and their auto-approval
 * (src/portal/integration-auto.js): `accessChannels({ channel? })` lists them, `setAutoApprove({
 * channel, on?, tenants?, domains?, by })` turns it on or off and sets what else they catch.
 */
export const accessChannels = (env, args = {}, now = Date.now()) => listChannels(env, args, now);
export const autoApprove = (env, args = {}, now = Date.now()) => setAuto(env, args, now);
/**
 * A user-token host's own auto-approval of every organization (portal migration 0012):
 * `accessHosts({ host? })` lists the hosts, `setHostAutoApprove({ host, on, by })` turns it on
 * or off.
 */
export const accessHosts = (env, args = {}, now = Date.now()) => listHosts(env, args, now);
export const hostAutoApprove = (env, args = {}, now = Date.now()) => setHostAuto(env, args, now);
/** `{ channel, name, by }`: whom the channel's members are told its customer is. */
export const audienceName = (env, args = {}, now = Date.now()) => setAudienceName(env, args, now);

/**
 * The inbox's Portal page (src/portal/integration-admin.js): `setHostSettings({ host, product?,
 * audience?, suspended?, by })`, `setChannelEnabled({ channel, enabled, by })`, `accessMembers({
 * channel })`, `setMemberActive({ channel, actor, active, by })` and `accessLog({ host?,
 * channel?, before?, limit? })`, the record of every change (portal migration 0013).
 */
export const hostSettings = (env, args = {}, now = Date.now()) => setHost(env, args, now);
export const channelEnabled = (env, args = {}, now = Date.now()) => setChannelState(env, args, now);
export const accessMembers = (env, args = {}) => listMembers(env, args);
export const memberActive = (env, args = {}, now = Date.now()) => setMember(env, args, now);
export const accessLog = (env, args = {}) => listLog(env, args);

/**
 * Individual channels (portal migration 0008): `setChannelAudience({ channel, audience, by })`
 * sets who sees a channel's threads, `shared` or `individual`, a lobby's channel or an integration
 * mapping's (before its first message too); `addToThread({ domain, channel, root, account, by })`
 * adds a customer of the channel to a thread, which in an individual channel they then see.
 */
export const setChannelAudience = (env, args = {}, now = Date.now()) => setAudience(env, args, now);
export async function addThreadMember(env, args = {}, now = Date.now()) {
  const channel = await place(env, args);
  if (!channel) {
    return fail('no such channel', 404);
  }
  return addToThread(env, channel, { root: args.root, account: args.account, by: args.by }, now);
}
