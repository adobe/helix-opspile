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
 * changing ("I am checking Jira.") until it replaces it with the answer; a slow one posts its
 * placeholder later, and may leave it for minutes. So the tool parks between reads of the thread
 * (pi-durable's sleep), holding no request, and returns once the answer has stopped changing
 * (`settle`), or when the wait is over with what there is.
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
  /**
   * The first reply, alone, short and not edited, when it is no placeholder by its time or its
   * words (`atWork`): a slow bot's placeholder in words the tool does not know, or a short answer.
   * It counts once unchanged this long, and is said to be possibly no answer yet.
   */
  hold: 30000,
};

/**
 * A reply the tool saw change this many times, and no longer than STATUS_MAX characters (of its
 * Markdown), is a status line, however long it then stays unchanged: a bot that edits its
 * placeholder into its answer changes it once; one at work changes its status line every few
 * seconds, and pauses longer than TIMING.quiet only once the tool has seen it change.
 */
export const STATUS_CHANGES = 2;

/**
 * The longest a status line or a placeholder is, in characters (of its Markdown): a longer reply
 * is an answer being written.
 */
export const STATUS_MAX = 600;

/** What a bot at work says it is doing ("I am reading the logs", "Looking into it"). */
const DOING = 'thinking|working|looking|checking|searching|investigating|researching|reading'
  + '|reviewing|analy[sz]ing|processing|gathering|collecting|digging|pulling|fetching|querying'
  + '|consulting|scanning|going through|drafting|writing|preparing|putting together|generating'
  + '|compiling|figuring';

/** What a bot about to work says it will do ("Let me check", "I'll look into it"). */
const WILL = 'look|check|search|dig|think|investigate|research|find out|get back|review|pull'
  + '|fetch|query|figure|see';

/** A greeting or an acknowledgement a bot may start with ("Sure, …", "Got it."). */
const ACK = 'sure|ok|okay|got it|thanks|thank you|great question|hi|hello|hey';

/** A clause that is only a greeting or an acknowledgement. */
const ACK_ONLY = new RegExp(String.raw`^(?:${ACK})\b[^a-z]*$`, 'i');

/**
 * A clause of a bot at work, whole, after a greeting or an acknowledgement ("Sure, …"): in the
 * first person ("I am reading the logs", "Let me check"), as a heading with nothing after it
 * ("Thinking", "Looking into it"), or asking for time ("One moment", "Hang tight").
 */
const AT_WORK = new RegExp([
  String.raw`^(?:(?:${ACK})\b[^a-z]*)?`,
  String.raw`(?:(?:i am|i'm|we are|we're)\s+(?:still\s+|now\s+|currently\s+|just\s+)?(?:${DOING})\b`,
  String.raw`|(?:let me|let's|i'll|i will|we'll|we will)\s+(?:now\s+|quickly\s+|just\s+)?(?:${WILL})\b`,
  String.raw`|(?:${DOING})(?:\s+(?:on|into|up|through|over|about|for))?`,
  String.raw`(?:\s+(?:it|this|that|things|now|your (?:question|request|message)|the (?:question|request)))*`,
  String.raw`[^a-z]*$`,
  String.raw`|(?:one|just a|give me a) (?:moment|sec|second|minute|few)\b`,
  String.raw`|(?:hang on|hang tight|hold on|please wait|bear with me|stand by|on it)\b)`,
].join(''), 'i');

/** A clause that starts with what a bot at work does: with an ellipsis, it is at work. */
const DOING_FIRST = new RegExp(String.raw`^(?:(?:${ACK})\b[^a-z]*)?(?:${DOING})\b`, 'i');

/** A clause that only promises time, after one of a bot at work ("This may take a minute."). */
const TIME_ONLY = new RegExp([
  String.raw`^(?:(?:this|it|that)\s+(?:may|might|could|can|will)\s+take\s+(?:(?:a|an|some|a few|a couple of|\d+)\s+)?`,
  String.raw`(?:moment|minute|while|second|bit|little|few|couple|time)s?\b`,
  String.raw`|(?:i'll|i will|we'll|we will)\s+(?:be\s+(?:right\s+)?back|get back to you|update this)\b`,
  String.raw`|back\s+(?:shortly|soon|in\b)|almost\s+(?:there|done)\b`,
  String.raw`|(?:one|just a|give me a) (?:moment|sec|second|minute|few)\b`,
  String.raw`|(?:hang on|hang tight|hold on|please wait|bear with me|stand by)\b)`,
].join(''), 'i');

/** An hourglass, a spinner, a thinking face: the emoji of a bot at work. */
const BUSY_EMOJI = /:(?:hourglass(?:_flowing_sand)?|[\w-]*(?:loading|spinner|typing)[\w-]*|thinking_face):|[\u{23F3}\u{231B}\u{1F914}]/u;

/**
 * Whether `markdown`, a bot's reply, reads as the bot at work rather than as its answer: one line
 * with an hourglass or a spinner, or one whose first clause (after a greeting or an
 * acknowledgement; a colon, a semicolon, a dash or a new sentence ends a clause) is a bot at
 * work's (`AT_WORK`), or starts with what a bot at work does and ends in an ellipsis ("Searching
 * the docs…"), and whose others only promise time ("This may take a minute."): any other would
 * be the answer. Words only: `settle` asks it of a short reply the bot has not edited, never of
 * any other, and says so when it waited for nothing else (`unsure`).
 */
export function atWork(markdown) {
  const s = String(markdown || '').trim();
  if (!s || s.includes('\n')) {
    return false;
  }
  if (BUSY_EMOJI.test(s)) {
    return true;
  }
  const line = s.replace(/:[\w+'-]+:|\p{Extended_Pictographic}|\uFE0F|@[\w.-]+/gu, ' ')
    .replace(/[*_~`>#]/g, '').replace(/\u2019/g, '\'').replace(/\.{3,}/g, '\u2026')
    .replace(/\s+/g, ' ')
    .trim();
  const clauses = line.split(/[:;\u2013\u2014]|\s-\s|[.!?]\s+(?=\S)|(?<=\u2026)\s+(?=[A-Z])/)
    .map((c) => c.trim()).filter(Boolean);
  if (clauses.length > 1 && ACK_ONLY.test(clauses[0])) {
    clauses.shift();
  }
  const [c, ...rest] = clauses;
  return Boolean(c) && rest.every((r) => TIME_ONLY.test(r)) && (AT_WORK.test(c)
    || (c.endsWith('\u2026') && (DOING_FIRST.test(c) || !/[a-z]/i.test(c))));
}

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
 * it and the state the last read saw: `{ sig, since, edits, first }` (the replies' signature, since
 * when it has not changed, ms, how often each reply was seen to change, `changesSeen`, and the ts
 * of the first reply seen). Returns `{ done: 'answered' | 'partial' | 'silent' }` at the end,
 * `working: true` with a `partial` that is only placeholders or status lines, `unsure: true` with
 * one that may be the answer all the same (a placeholder only by its words, `atWork`) and with an
 * answer or a `partial` that may be a placeholder still (the first reply, alone, short and not
 * edited: TIMING.hold), else `{ sig, since, edits, first }` for the next read. `partial`: the wait
 * is over while it may still be answering.
 */
export function settle({
  replies, after, sig = null, since = null, edits = null, first = null, now, deadline,
}) {
  const next = signature(replies);
  const quietSince = next === sig && since !== null ? since : now;
  const asked = Number(after) * 1000;
  const seen = changesSeen(replies, edits);
  const firstSeen = first || (replies.length ? replies[0].ts : null);
  const text = new Map(replies.map((m) => [m.ts, messageMarkdown(m)]));
  const short = (m) => text.get(m.ts).length <= STATUS_MAX;
  // A placeholder: not edited since it was posted, right after the question. A status line: seen
  // changing again and again, and short. And a guess, a placeholder by its words: not edited,
  // short and in the words of a bot at work.
  const sure = (m) => (!m.edited && Number(m.ts) * 1000 - asked < TIMING.placeholder)
    || (seen[m.ts][0] >= STATUS_CHANGES && short(m));
  const worded = (m) => !m.edited && short(m) && atWork(text.get(m.ts));
  const provisional = replies.length > 0 && replies.every((m) => sure(m) || worded(m));
  // Neither, but alone, short, not edited, and the first the tool saw: a slow bot's placeholder in
  // words it does not know, or a short answer. It counts later.
  const [one] = replies;
  const held = !provisional && replies.length === 1 && one.ts === firstSeen && !one.edited
    && short(one);
  // Either is said to be unsure.
  const unsure = held || (provisional && !replies.every(sure));
  const flags = { ...(provisional ? { working: true } : {}), ...(unsure ? { unsure: true } : {}) };
  if (replies.length && !provisional
    && now - quietSince >= (held ? TIMING.hold : TIMING.quiet)) {
    return { done: 'answered', ...flags };
  }
  if (now >= deadline) {
    return replies.length ? { done: 'partial', ...flags } : { done: 'silent' };
  }
  return {
    sig: next, since: quietSince, edits: seen, first: firstSeen,
  };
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
