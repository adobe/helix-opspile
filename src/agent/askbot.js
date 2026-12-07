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

import { slackApi, slackShared } from '../lookup.js';
import { slackMarkdown, slackText } from '../post.js';
import { slackToken } from '../slackapps.js';
import { agentEnabled } from './enabled.js';
import {
  slackAttachmentsToMarkdown, slackBlocksToMarkdown, slackLabels, slackToMarkdown,
} from '../slackmd.js';

/**
 * A thread agent asking one of Adobe's Slack bots (its `ask_bot` tool, `ask_bots` in
 * src/agent/agenttools.js): one the admin team said it may message, in the Slack channel it named
 * (`identities.askable`, `ask_channel`, src/ourbots.js). Slack lets no bot write to another one
 * directly (`cannot_dm_bot`), so the agent posts as the opspile app in that channel: a new
 * question at the top, mentioning the bot, a follow-up in its Slack thread. Each conversation is a
 * row of `bot_asks`, the asking agent's.
 *
 * The bot's answer is what it posts in that Slack thread after the question. An LLM bot answers
 * at once with a placeholder, which it edits into the answer later, or with a status line it keeps
 * changing ("I am checking Jira.") until it replaces it with the answer; so the tool parks between
 * reads of the thread (pi-durable's sleep), holding no request, and returns once the answer has
 * stopped changing (`settle`), or when the wait is over with what there is.
 */

/** How often the thread is read, and how long an answer is left unchanged before it counts. */
export const TIMING = {
  /** Between two reads of the Slack thread. */
  poll: 4000,
  /** An answer unchanged this long is the bot's answer. */
  quiet: 10000,
  /**
   * A reply posted this soon after the question, and not edited since, is a placeholder, which
   * the bot edits into its answer: it counts once edited or followed by another one.
   */
  placeholder: 5000,
};

/**
 * A reply the tool saw change this many times, and no longer than STATUS_MAX characters (of its
 * Markdown), is a status line, however long it then stays unchanged: a bot that edits its
 * placeholder into its answer changes it once; one at work changes its status line every few
 * seconds, and pauses longer than TIMING.quiet only once the tool has seen it change.
 */
export const STATUS_CHANGES = 2;

/** The longest a status line is, in characters: a longer reply is an answer being written. */
export const STATUS_MAX = 600;

/** How long `ask_bot` waits for the answer, in seconds. */
export const WAIT = { min: 10, max: 300, default: 200 };

/** The longest question, in characters. */
export const MAX_QUESTION = 4000;

/** The most of a bot's answer the agent reads, in characters; read_bot_conversation reads all. */
export const MAX_ANSWER = 12000;

/** How many of its conversations read_bot_conversation lists. */
export const MAX_LISTED = 10;

/** A Slack bot the agents may ask, from its `identities` row. */
const botRow = (r) => ({
  key: `${r.source}:${r.tenant}:${r.user_id}`,
  tenant: r.tenant,
  userId: r.user_id,
  name: r.display_name || r.name || r.handle || r.user_id,
  handle: r.handle || null,
  channel: r.ask_channel,
  channelName: r.channel_name || null,
  about: r.ask_about || null,
});

/** The Slack bots the agents may ask: Adobe's, said so in their review, with a channel. */
export async function askableBots(env) {
  const { results } = await env.DB.prepare(`SELECT i.source, i.tenant, i.user_id, i.name, i.handle,
      i.display_name, i.ask_channel, i.ask_about,
      (SELECT c.name FROM channels c WHERE c.source = i.source AND c.tenant = i.tenant
        AND c.channel_id = i.ask_channel) AS channel_name
    FROM identities i WHERE i.kind = 'bot' AND i.source = 'slack' AND i.askable = 1 AND i.ours = 1
      AND i.ask_channel IS NOT NULL`).all();
  return (results || []).map(botRow)
    .sort((a, b) => a.name.localeCompare(b.name));
}

const norm = (s) => String(s || '').trim().replace(/^@/, '').toLowerCase();

/** The bot of `bots` that `ref` names: its key, its user id, its name or its handle. */
export function findBot(bots, ref) {
  const n = norm(ref);
  if (!n) {
    return null;
  }
  return bots.find((b) => [b.key, b.userId].some((x) => norm(x) === n))
    || bots.find((b) => [b.name, b.handle].some((x) => x && norm(x) === n))
    || null;
}

/** The bots, as the agent is told them. */
export function botsText(bots) {
  return bots.map((b) => {
    const where = b.channelName ? ` (in #${b.channelName})` : '';
    const about = b.about ? `\n  ${b.about.replace(/\s*\n\s*/g, '\n  ')}` : '';
    return `- **${b.name}**${b.handle && b.handle !== b.name ? ` (@${b.handle})` : ''}${where}${about}`;
  }).join('\n');
}

/** Slack's answer to POST `method`, as the app of `tenant`; `{ ok: false, error }` for none. */
async function slackPost(env, tenant, method, payload) {
  const token = slackToken(env, tenant);
  if (!token) {
    return { ok: false, error: 'not_set_up' };
  }
  try {
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(payload),
    });
    return await res.json().catch(() => ({ ok: false, error: `status ${res.status}`, unsure: true }));
  } catch (e) {
    return { ok: false, error: String(e.message || e), unsure: true };
  }
}

/** What a Slack error means to the agent. */
export function slackError(error) {
  const why = {
    not_set_up: 'the opspile Slack app is not set up for that Slack org',
    channel_not_found: 'the opspile app no longer sees the bot\'s channel: tell the admin team',
    not_in_channel: 'the opspile app is no longer in the bot\'s channel: tell the admin team',
    is_archived: 'the bot\'s channel is archived: tell the admin team',
    thread_not_found: 'that conversation is gone from Slack',
    msg_too_long: 'the question is too long for Slack',
    ratelimited: 'Slack is rate-limiting the app: try again in a minute',
  };
  return why[error] || `Slack: ${error}`;
}

/**
 * Posts `message` to `bot` as the opspile app: a new question at the top of its channel, which
 * mentions it, or a follow-up in the conversation `root`, which mentions it only when `mention`.
 * `{ ts, permalink }`, or `{ error }`; `unsure` when Slack may have taken it all the same.
 */
export async function postQuestion(env, bot, { message, root = null, mention = false }) {
  // Checked when the admin team named it, and again now: a channel shared with another org since
  // would have its people read the question.
  let c;
  try {
    ({ channel: c } = await slackApi(env, 'conversations.info', { channel: bot.channel }, bot.tenant));
  } catch (e) {
    return { error: slackError(e.code || e.message) };
  }
  if (c.is_archived) {
    return { error: slackError('is_archived') };
  }
  if (slackShared(c)) {
    return { error: 'the bot\'s channel is shared outside Adobe now: tell the admin team' };
  }
  // Every message there pokes its thread's agent where agents are on, bots' too: the question
  // would start an agent that may ask again, and again.
  if (await agentEnabled(env, bot.channel)) {
    return { error: 'thread agents are on in the bot\'s channel: tell the admin team' };
  }
  const at = !root || mention ? `<@${bot.userId}> ` : '';
  const data = await slackPost(env, bot.tenant, 'chat.postMessage', {
    channel: bot.channel,
    ...(root ? { thread_ts: root } : {}),
    // `text` in mrkdwn, which the bot reads, and the Markdown as a block, which Slack shows.
    text: `${at}${slackText(message)}`,
    blocks: [{ type: 'markdown', text: `${at}${slackMarkdown(message)}` }],
    unfurl_links: false,
    unfurl_media: false,
  });
  if (!data.ok) {
    return { error: slackError(data.error), ...(data.unsure ? { unsure: true } : {}) };
  }
  let permalink = null;
  try {
    ({ permalink } = await slackApi(env, 'chat.getPermalink', {
      channel: bot.channel, message_ts: data.ts,
    }, bot.tenant));
  } catch {
    // A link is a nicety: the conversation is there without one.
  }
  return { ts: data.ts, permalink };
}

/** Records a question in the conversation `root`: a new row, or one more of its questions. */
export async function recordAsk(env, {
  agent, team, bot, root, now = new Date().toISOString(),
}) {
  await env.DB.prepare(`INSERT INTO bot_asks (agent, root, bot, channel, team, asked_at, last_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (agent, root) DO UPDATE SET last_at = excluded.last_at, asks = bot_asks.asks + 1`)
    .bind(agent, root, bot.key, bot.channel, team || null, now, now).run();
}

/** The conversation `root` of `agent`, or null: only its own may be followed up and read. */
export async function conversationOf(env, agent, root) {
  return env.DB.prepare('SELECT * FROM bot_asks WHERE agent = ? AND root = ?')
    .bind(agent, String(root || '').trim()).first();
}

/** The latest conversations of `agent`, newest first. */
export async function conversationsOf(env, agent, limit = MAX_LISTED) {
  const { results } = await env.DB.prepare(`SELECT * FROM bot_asks WHERE agent = ?
    ORDER BY last_at DESC LIMIT ?`).bind(agent, limit).all();
  return results || [];
}

/**
 * The messages of the Slack thread `root` in `channel` after `after` (a Slack ts; null: all,
 * the question too), as the app of `tenant`. Throws Slack's error.
 */
export async function readReplies(env, tenant, channel, root, after = null) {
  const out = [];
  let cursor = '';
  for (let page = 0; page < 10; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const data = await slackApi(env, 'conversations.replies', {
      channel,
      ts: root,
      limit: 200,
      ...(after ? { oldest: after, inclusive: 'false' } : {}),
      ...(cursor ? { cursor } : {}),
    }, tenant);
    out.push(...(data.messages || []));
    cursor = data.response_metadata && data.response_metadata.next_cursor;
    if (!cursor || !data.has_more) {
      break;
    }
  }
  // Slack names the thread's first message whatever `oldest` says.
  return out.filter((m) => !after || Number(m.ts) > Number(after));
}

/** A Slack message's text as Markdown: its blocks, its mrkdwn, and its attachments. */
export function messageMarkdown(m) {
  const names = slackLabels(m.text);
  const body = slackBlocksToMarkdown(m.blocks, names) || slackToMarkdown(m.text || '', names);
  const more = slackAttachmentsToMarkdown(m.attachments, names);
  return [body, more].filter(Boolean).join('\n\n');
}

/** What tells one state of the bot's replies from the next: their times, edits and lengths. */
export const signature = (replies) => replies
  .map((m) => `${m.ts}/${(m.edited && m.edited.ts) || ''}/${messageMarkdown(m).length}`).join(',');

/**
 * How often the tool has seen each of the bot's `replies` change, from what it saw before
 * (`edits`, the last read's): `{ [ts]: [changes, its last edit's ts] }`. A reply first seen edited
 * has changed once; edits between two reads count as one.
 */
export function changesSeen(replies, edits = {}) {
  const out = {};
  for (const m of replies) {
    const at = (m.edited && m.edited.ts) || null;
    const [n, last] = (edits && edits[m.ts]) || [0, null];
    out[m.ts] = [at && at !== last ? n + 1 : n, at || last];
  }
  return out;
}

/**
 * Whether the bot answered the question posted at `after` (a Slack ts), from its `replies` after
 * it and the state the last read saw: `{ sig, since, edits }` (the replies' signature, since when
 * it has not changed, ms, and how often each reply was seen to change, `changesSeen`). Returns
 * `{ done: 'answered' | 'partial' | 'silent' }` at the end, `working: true` with a `partial` that
 * is only placeholders or status lines, else `{ sig, since, edits }` for the next read. `partial`:
 * the wait is over while it may still be answering.
 */
export function settle({
  replies, after, sig = null, since = null, edits = null, now, deadline,
}) {
  const next = signature(replies);
  const quietSince = next === sig && since !== null ? since : now;
  const asked = Number(after) * 1000;
  const seen = changesSeen(replies, edits);
  // A placeholder: posted right after the question and not edited since. A status line: seen
  // changing again and again, and short.
  const working = (m) => (!m.edited && Number(m.ts) * 1000 - asked < TIMING.placeholder)
    || (seen[m.ts][0] >= STATUS_CHANGES && messageMarkdown(m).length <= STATUS_MAX);
  const provisional = replies.length > 0 && replies.every(working);
  if (replies.length && !provisional && now - quietSince >= TIMING.quiet) {
    return { done: 'answered' };
  }
  if (now >= deadline) {
    return replies.length ? { done: 'partial', ...(provisional ? { working: true } : {}) }
      : { done: 'silent' };
  }
  return { sig: next, since: quietSince, edits: seen };
}

/** The wait `ask_bot` was asked for, in ms, within bounds. */
export function waitMs(wait) {
  const s = wait === null || wait === undefined || !Number.isFinite(Number(wait))
    ? WAIT.default : Number(wait);
  return 1000 * Math.min(WAIT.max, Math.max(WAIT.min, s));
}

/** Slack's errors that keep the tool waiting: it may answer on the next read. */
export const TRANSIENT = new Set([
  'ratelimited', 'internal_error', 'fatal_error', 'service_unavailable', 'request_timeout',
]);

/**
 * The bot's messages in a conversation as messages the agent reads (src/agent/deliver.js
 * `formatMessage`): authored by the bot, screened by Clef as any bot's. The id names the edit,
 * so an answer edited after it was screened is screened again.
 */
export function asMessages(bot, channel, replies) {
  return replies.map((m) => ({
    id: `slack-bot:${channel}:${m.ts}${m.edited ? `@${m.edited.ts}` : ''}`,
    at: new Date(Number(m.ts) * 1000).toISOString(),
    author: { kind: 'bot', name: bot.name, staff: true },
    body: messageMarkdown(m),
  }));
}
