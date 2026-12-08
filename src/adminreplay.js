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
 * An `@admin-bot add …` that Teams never delivered to admin-bot, filed all the same.
 *
 * Teams hands a channel message to a bot only when it mentions the bot (`<at id="0">` in the body
 * and an `application` entry in `mentions`). A command whose `@admin-bot` is not one is text: a
 * mention pasted from another message comes back as bold text (`<strong>@admin-bot</strong>`),
 * and one typed without picking the suggestion as plain text. admin-bot never sees it, and nobody
 * is told. opspile reads every message of the channels it ingests, so it catches those and files
 * them as admin-bot would have, through teams-admin-agent's `MembershipRequests` entrypoint
 * (`TEAMS_ADMIN`, as src/agent/membership.js does for the thread agents): an approval card in the
 * admins' Slack channel, and admin-bot's answer in the Teams thread.
 *
 * Mechanical, no model: the message must start with the bot's name (`TEAMS_ADMIN_BOT`, default
 * `admin-bot`), then `add`, `invite` or `remove`, then the addresses and nothing but a few filler
 * words (`adminCommand`). The bot must be one of the message's Teams team (`bot_teams`), and the
 * message must not mention it. A message is filed at most once (`admin_replays`, keyed by its
 * Teams id): its claim is written before it is filed, so a redelivery, a replay or an edit finds
 * it and files nothing. docs/ARCHITECTURE.md, "Mentions"; docs/STATE-MACHINES.md, "Replayed
 * admin-bot command"; docs/models/AdminReplay.tla.
 */

import { fromHtml } from 'hast-util-from-html';
import { MAX_PEOPLE } from './agent/membership.js';

/** The name people address admin-bot by, unless `TEAMS_ADMIN_BOT` says another. */
export const DEFAULT_ADMIN_BOT = 'admin-bot';

/** What the request says asked for it, on admin-bot's approval card. */
export const REPLAY_VIA = 'opspile-replay';

const EMAIL = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const VERB = /^[\s:,]*(add|invite|remove)(?=$|[\s:,])/i;
// What may stand beside the addresses for the command to be read as one: separators and these.
const FILLER = new Set(['and', 'also', 'please', 'pls', 'plz', 'to', 'from', 'the', 'this', 'team',
  'channel', 'thanks', 'thank', 'you', 'as', 'a', 'guest', 'guests', 'member', 'members']);
const BLOCK = new Set(['p', 'div', 'br', 'li', 'ul', 'ol', 'tr', 'td', 'th', 'table', 'blockquote',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre']);

/** The bot's name as people write it after the @, from the deployment's vars. */
export const adminBotName = (env) => String((env && env.TEAMS_ADMIN_BOT) || DEFAULT_ADMIN_BOT)
  .trim().replace(/^@/, '');

/**
 * The text of a Teams message body (HTML) in reading order, as runs `{ text, bold, at }`: `bold`
 * inside `<strong>` or `<b>`, `at` inside a real mention (`<at>`). A mail link is its address, as
 * Teams writes a typed one, whatever its text says; a block element is a space.
 */
function runsOf(html) {
  const runs = [];
  const walk = (node, bold, at) => {
    if (node.type === 'text') {
      runs.push({ text: node.value.replace(/\u00a0/g, ' '), bold, at });
      return;
    }
    if (node.type !== 'element' && node.type !== 'root') {
      return;
    }
    const tag = node.tagName;
    const href = tag === 'a' && String((node.properties && node.properties.href) || '');
    if (href && /^mailto:/i.test(href)) {
      const address = decodeURIComponent(href.slice(7).split('?')[0]);
      runs.push({ text: ` ${address} `, bold, at });
      return;
    }
    if (BLOCK.has(tag)) {
      runs.push({ text: ' ', bold, at });
    }
    for (const c of node.children || []) {
      walk(c, bold || tag === 'strong' || tag === 'b', at || tag === 'at');
    }
    if (BLOCK.has(tag)) {
      runs.push({ text: ' ', bold, at });
    }
  };
  walk(fromHtml(String(html), { fragment: true }), false, false);
  return runs;
}

/**
 * The admin-bot command message `text` (`format`: Teams' `html` or `text`) starts with,
 * unmentioned: `{ action, emails, form }` (`form`: `bold` or `text`, how the `@name` was
 * written), `{ error }` when it starts with one that does not read cleanly (no address, too many,
 * other words), or null when it is no command to the bot `name`, or its name is a real mention
 * (Teams delivered it).
 */
export function adminCommand(text, format = 'html', name = DEFAULT_ADMIN_BOT) {
  if (!text || !name) {
    return null;
  }
  const runs = format === 'html' ? runsOf(text) : [{ text: String(text), bold: false, at: false }];
  const first = runs.find((r) => r.text.trim());
  if (!first || first.at) {
    return null;
  }
  const all = runs.map((r) => r.text).join('').replace(/\s+/g, ' ').trim();
  const head = `@${name}`;
  if (all.slice(0, head.length).toLowerCase() !== head.toLowerCase()
    || /[\w.-]/.test(all.charAt(head.length))) {
    return null;
  }
  const verb = VERB.exec(all.slice(head.length));
  if (!verb) {
    return null;
  }
  const action = verb[1].toLowerCase() === 'remove' ? 'remove' : 'add';
  const rest = all.slice(head.length + verb[0].length);
  const emails = [...new Set((rest.match(EMAIL) || []).map((e) => e.toLowerCase()))];
  const form = first.bold ? 'bold' : 'text';
  if (!emails.length) {
    return { error: 'no email address', action, form };
  }
  if (emails.length > MAX_PEOPLE) {
    return { error: `more than ${MAX_PEOPLE} people`, action, form };
  }
  const others = rest.replace(EMAIL, ' ').split(/[\s,;:.!&+/()<>"'-]+/)
    .filter((w) => w && !FILLER.has(w.toLowerCase()));
  if (others.length) {
    return { error: 'other words besides the addresses', action, form };
  }
  return { action, emails, form };
}

/**
 * The bot named `name` among the bots of Teams team `groupId` (`bot_teams`, by the name people
 * mention it by or its own): its user id, or null when none is, or more than one.
 */
async function adminBotOf(env, tenant, groupId, name) {
  const { results } = await env.DB.prepare(`SELECT DISTINCT i.user_id FROM identities i
      JOIN bot_teams b ON b.source = i.source AND b.tenant = i.tenant AND b.bot_id = i.user_id
    WHERE i.source = 'teams' AND i.tenant = ? AND b.group_id = ? AND i.kind = 'bot'
      AND (lower(i.handle) = lower(?) OR lower(i.name) = lower(?))`)
    .bind(tenant, groupId, name, name).all();
  return results && results.length === 1 ? results[0].user_id : null;
}

/** Whether the bot wrote in the message's platform thread since it was posted. */
async function answered(env, message, botId) {
  const row = await env.DB.prepare(`SELECT 1 AS yes FROM messages
    WHERE source = 'teams' AND tenant = ? AND thread = ? AND author_key = ? AND at >= ?
      AND deleted = 0 LIMIT 1`)
    .bind(message.tenant, message.thread, `teams:${message.tenant}:${botId}`, message.at).first();
  return Boolean(row);
}

/** The author as admin-bot's card names them: `{ name, email, aadObjectId }`. */
async function requesterOf(env, message) {
  const ref = message.authorRef || {};
  const row = await env.DB.prepare(`SELECT COALESCE(p.name, i.name) AS name,
      COALESCE(p.email, i.email) AS email
    FROM identities i LEFT JOIN people p ON p.id = i.person
    WHERE i.source = 'teams' AND i.tenant = ? AND i.user_id = ?`)
    .bind(message.tenant, ref.userId).first();
  return {
    name: (row && row.name) || ref.name || null,
    email: (row && row.email) || null,
    aadObjectId: ref.userId,
  };
}

/**
 * Claims message `id` for filing: true when this call wrote the claim, false when it was there
 * (filed or being filed already, by another delivery, a replay or an edit of it).
 */
export async function claimReplay(env, row) {
  const out = await env.DB.prepare(`INSERT INTO admin_replays (source, tenant, message_id,
      thread, action, emails, requester, status, claimed_at)
    VALUES ('teams', ?, ?, ?, ?, ?, ?, 'claimed', ?)
    ON CONFLICT (source, tenant, message_id) DO NOTHING`)
    .bind(
      row.tenant,
      row.id,
      row.thread,
      row.action,
      JSON.stringify(row.emails),
      row.requester || null,
      new Date().toISOString(),
    ).run();
  return Boolean(out && out.meta && out.meta.changes);
}

/** What came of a claimed filing: `filed`, `refused` (admin-bot said why) or `unknown`. */
async function settleReplay(env, message, status, detail) {
  await env.DB.prepare(`UPDATE admin_replays SET status = ?, detail = ?, done_at = ?
    WHERE source = 'teams' AND tenant = ? AND message_id = ? AND status = 'claimed'`)
    .bind(
      status,
      detail ? JSON.stringify(detail).slice(0, 2000) : null,
      new Date().toISOString(),
      message.tenant,
      message.id,
    ).run();
}

/**
 * Files the admin-bot command message `message` (as src/normalize.js gives it, filed by the
 * normalizer as `author`) starts with, when Teams did not deliver it to the bot. `imported` and
 * `fresh` as the normalizer has them: an imported, replayed or old message files nothing, for the
 * person who wrote it has long given up on it or asked again.
 *
 * Resolves to null for every message that is no command, else to what was done, for the log:
 * `{ filed, … }` or `{ skipped: reason }`. Throws only before anything was claimed (D1), so the
 * queue's retry asks again; what fails after the claim is recorded, never retried.
 */
export async function replayAdminCommand(env, message, { author, imported = false, fresh = true }) {
  if (message.source !== 'teams' || !env.TEAMS_ADMIN || imported || !fresh
    || !author || author.kind !== 'person' || !(message.authorRef && message.authorRef.userId)
    || !message.groupId || !message.channelId
    || (message.format !== 'html' && message.format !== 'text')) {
    return null;
  }
  const name = adminBotName(env);
  const cmd = adminCommand(message.text, message.format, name);
  if (!cmd) {
    return null;
  }
  const base = { id: message.id, form: cmd.form, action: cmd.action };
  if (cmd.error) {
    return { ...base, skipped: cmd.error };
  }
  const mentions = message.botMentions || [];
  if (mentions.some((b) => String(b.name || '').toLowerCase() === name.toLowerCase())) {
    return { ...base, skipped: 'mentioned' };
  }
  const botId = await adminBotOf(env, message.tenant, message.groupId, name);
  if (!botId) {
    return { ...base, skipped: 'bot not in this team' };
  }
  if (mentions.some((b) => b.id === botId)) {
    return { ...base, skipped: 'mentioned' };
  }
  if (await answered(env, message, botId)) {
    return { ...base, skipped: 'answered' };
  }
  const requester = await requesterOf(env, message);
  const claimed = await claimReplay(env, {
    tenant: message.tenant,
    id: message.id,
    thread: message.thread,
    action: cmd.action,
    emails: cmd.emails,
    requester: `teams:${message.tenant}:${requester.aadObjectId}`,
  });
  if (!claimed) {
    return { ...base, skipped: 'filed already' };
  }
  let out;
  try {
    out = await env.TEAMS_ADMIN.submit({
      action: cmd.action,
      emails: cmd.emails,
      teamId: message.groupId,
      // admin-bot answers in the message's thread, as it does a mention.
      conversationId: `${message.channelId};messageid=${message.rootId || message.id}`,
      requester,
      via: REPLAY_VIA,
      message: `${requester.name || 'Someone'} wrote "@${name} ${cmd.action} ${cmd.emails.join(', ')}" in Teams without mentioning ${name}, so Teams never delivered it; opspile filed it for them.`,
    });
  } catch (e) {
    // Whether admin-bot filed it is not known: it is not asked again, which could file it twice.
    await settleReplay(env, message, 'unknown', { error: e.message }).catch(() => {});
    console.error(JSON.stringify({
      route: 'admin-replay', id: message.id, thread: message.thread, error: e.message,
    }));
    return { ...base, skipped: 'unknown', error: e.message };
  }
  const ok = Boolean(out && out.ok);
  const result = ok
    ? {
      ...base,
      filed: (out.created || []).length,
      skippedPeople: (out.skipped || []).length,
      failed: (out.failed || []).length,
      replied: Boolean(out.replied),
    }
    : { ...base, skipped: 'refused', error: (out && out.error) || 'no answer' };
  await settleReplay(env, message, ok ? 'filed' : 'refused', ok ? {
    created: (out.created || []).map((c) => c.email),
    skipped: out.skipped || [],
    failed: out.failed || [],
    replied: Boolean(out.replied),
  } : { error: result.error }).catch(() => {});
  console.log(JSON.stringify({ route: 'admin-replay', thread: message.thread, ...result }));
  return result;
}
