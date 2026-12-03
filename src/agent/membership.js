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

import { target as replyTarget } from '../post.js';
import { firstApp } from '../slackapps.js';
import { resolveChannel } from './channelfind.js';
import { entryMessages } from './deliver.js';
import { resolveAnyThread } from './history.js';
import { mentionIds } from './rawmessage.js';

/**
 * A thread agent's `request_membership` tool: it asks the admins to add people to the thread's
 * channel, or remove them, where a person asked for it in the thread. opspile adds nobody
 * itself, and the request waits for an admin (or, on Slack, the person who asked) as it would
 * if a person had asked the admins' bot. Each platform's bot ignores what other bots post, so
 * the agent reaches it through a service binding to its Worker, on the same Cloudflare account:
 *
 * - Teams: `TEAMS_ADMIN`, the `MembershipRequests` entrypoint of teams-admin-agent (admin-bot).
 *   It files the request as an `@admin-bot add …` would: an approval card in the admins' Slack
 *   channel, and admin-bot's answer in the Teams thread, now and once it is reviewed.
 * - Slack: `SLACK_AUTOMATION`, the `MembershipRequests` entrypoint of the slack-automation relay
 *   (AEM Ops Automation). The agent posts the request in the channel where people ask for it
 *   (`MEMBERSHIP_SLACK_CHANNEL`, #general), mentioning the relay's bot user
 *   (`MEMBERSHIP_SLACK_BOT`), so people see it, and hands that message to the relay, which
 *   threads its confirmations under it.
 *
 * The channel is the agent's own, or, with `channel`, another one it may read (`any_thread`,
 * `org_threads`) whose team turned `membership` on too, for someone at Adobe only. A sidebar
 * message's author may ask too (without a message of the thread): the bot answers in the channel
 * the people go to, never in the sidebar.
 */

export const MAX_PEOPLE = 10;
const EMAIL = /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/**
 * A name as plain Slack text: escaped, and without an @, which the relay would read as an address.
 */
const plain = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/@/g, ' at ');

/**
 * Whether requests can be made on a platform in this deployment. On Slack, through the first
 * app's bot (`SLACK_BOT_TOKEN`): the relay and its channel are that org's.
 */
export const membershipOn = {
  teams: (env) => Boolean(env.TEAMS_ADMIN),
  slack: (env) => Boolean(env.SLACK_AUTOMATION && env.SLACK_BOT_TOKEN
    && env.MEMBERSHIP_SLACK_CHANNEL && env.MEMBERSHIP_SLACK_BOT),
  discord: () => false,
};

/**
 * Who wrote message `id` of the agent's entry: `{ name, email, userId }`, their platform user id
 * when opspile knows it, or null when no such message is there. `threads` are the entry's
 * platform threads as the agent last read them; the roots folded into it since (src/rethread.js)
 * count too, so a message the agent was just told of is found though its list is older.
 * The email and user id are the person's (opspile's people, staff and those in a team), else the
 * author's platform account's: most customers are no person of opspile's, and the admins who
 * approve want to see who asked, by address, as when a person asks the admins' bot.
 */
async function askedBy(env, t, key, threads, id) {
  const m = await env.DB.prepare(`SELECT m.author, m.person, m.staff, p.name, p.email,
      i.user_id AS author_id, i.kind AS author_kind, i.name AS author_name,
      i.email AS author_email
    FROM messages m
      LEFT JOIN people p ON p.id = m.person
      LEFT JOIN identities i ON i.source || ':' || i.tenant || ':' || i.user_id = +m.author_key
    WHERE m.source = ? AND m.tenant = ? AND m.id = ? AND m.deleted = 0
      AND (m.thread IN (SELECT value FROM json_each(?))
        OR m.thread IN (SELECT thread FROM threads WHERE logical_thread = ?))`)
    .bind(t.source, t.tenant, String(id || ''), JSON.stringify(threads), key).first();
  if (!m) {
    return null;
  }
  const account = m.author_id && m.author_kind !== 'bot' ? m.author_id : null;
  const who = !account && m.person && await env.DB.prepare(`SELECT user_id FROM identities
    WHERE source = ? AND tenant = ? AND person = ? AND kind != 'bot' LIMIT 1`)
    .bind(t.source, t.tenant, m.person).first();
  return {
    name: m.name || m.author || m.author_name || null,
    email: m.email || (account && m.author_email) || null,
    userId: account || (who ? who.user_id : null),
    person: m.person || null,
    staff: Boolean(m.staff),
  };
}

/**
 * The account of person `person` on the platform and tenant of `place`, other than a bot's, or
 * null: the requester as the bot of that platform knows them, when they asked on another.
 */
async function accountOn(env, place, person) {
  if (!person) {
    return null;
  }
  const row = await env.DB.prepare(`SELECT user_id FROM identities
    WHERE source = ? AND tenant = ? AND person = ? AND kind != 'bot' LIMIT 1`)
    .bind(place.source, place.tenant, person).first();
  return row ? row.user_id : null;
}

/** Whether two places (`source`, `tenant`, `channel_id`) are the same channel. */
const sameChannel = (a, b) => a.source === b.source && String(a.tenant) === String(b.tenant)
  && String(a.channel_id) === String(b.channel_id);

/**
 * The channel `ref` names, where the agent may read (`reach`: `{ org }`, null anywhere):
 * a thread's key or a link to one of its messages (the bot answers in that thread), or a
 * channel's id from find_channels or a link to it (the bot answers in the channel). `{ place }`
 * as src/post.js `target` gives one (`source`, `tenant`, `channel_id`, `root_id`, `group_id`,
 * `team`, `org`; no `root_id` for a channel), or `{ error }`. Another customer's, where the agent
 * reads its own customer's only, is none, and the error says no more than for one not there.
 */
async function placeOf(env, ref, reach) {
  const thread = await resolveAnyThread(env, ref, { org: reach.org });
  const t = !thread.error && await replyTarget(env, thread.key);
  if (t) {
    return { place: t };
  }
  const found = await resolveChannel(env, ref);
  if (found.error || (reach.org && found.channel.org !== reach.org)) {
    return {
      error: `no channel ${reach.org ? 'of your customer ' : ''}has that id or link; find_channels finds them`,
    };
  }
  const c = found.channel;
  const group = c.source === 'teams' ? await env.DB.prepare(`SELECT group_id FROM channels
    WHERE source = ? AND tenant = ? AND channel_id = ?`).bind(c.source, c.tenant, c.channel_id)
    .first() : null;
  return {
    place: {
      source: c.source,
      tenant: c.tenant,
      channel_id: c.channel_id,
      root_id: null,
      group_id: group ? group.group_id : null,
      team: c.team,
      org: c.org,
      name: c.group_name || c.name,
    },
  };
}

/**
 * The platform id of a message as the agent may give it: as read_thread prints it, after
 * "message" (a Slack `ts`, a Teams message id), or with that word, as get_thread's `key|id`, or
 * as a link to it (a Slack permalink or its `p…` part, a Teams message link).
 */
export function messageIdOf(raw) {
  let s = String(raw || '').trim().replace(/^message\s+/i, '');
  if (s.includes('|')) {
    s = s.slice(s.lastIndexOf('|') + 1).trim();
  }
  const slack = /(?:^|\/)p(\d{10})(\d{6})(?:[?#].*)?$/.exec(s);
  if (slack) {
    return `${slack[1]}.${slack[2]}`;
  }
  const teams = /\/l\/message\/[^/]+\/(\d+)/.exec(s);
  return teams ? teams[1] : s;
}

/** The ids of the latest messages of the entry, as `askedBy` finds them, for an example. */
async function latestIds(env, t, key, threads) {
  const { results } = await env.DB.prepare(`SELECT id FROM messages
    WHERE source = ? AND tenant = ? AND deleted = 0
      AND (thread IN (SELECT value FROM json_each(?))
        OR thread IN (SELECT thread FROM threads WHERE logical_thread = ?))
    ORDER BY at DESC LIMIT 3`).bind(t.source, t.tenant, JSON.stringify(threads), key).all();
  return (results || []).map((r) => r.id);
}

/**
 * The addresses given, lower case and once each, or `{ error }`. None is an error unless the
 * people are named otherwise too (`others`, by user id).
 */
function addresses(emails, others = 0) {
  const list = [...new Set([].concat(emails || []).map((e) => String(e).trim().toLowerCase())
    .filter(Boolean))];
  if (!list.length && !others) {
    return { error: 'give the email address of each person, or the user id of each one the message that asked mentions' };
  }
  const bad = list.filter((e) => !EMAIL.test(e));
  if (bad.length) {
    return { error: `not an email address: ${bad.join(', ')}` };
  }
  if (list.length + others > MAX_PEOPLE) {
    return { error: `at most ${MAX_PEOPLE} people at a time` };
  }
  return { list };
}

/**
 * The accounts message `id` of the agent's entry `key` mentions (`@Name` picked on the
 * platform), as it was sent: `[{ userId, name, email }]`, people only. A customer's guest is
 * in none of opspile's people, and mentioned only so, often.
 */
async function mentionedIn(env, t, key, id) {
  const entry = await entryMessages(env, key);
  const m = entry && entry.messages.find((x) => String(x.id) === String(id));
  const ids = m ? await mentionIds(env, m) : [];
  if (!ids.length) {
    return [];
  }
  const { results } = await env.DB.prepare(`SELECT i.user_id, i.kind, COALESCE(p.name, i.name) AS name,
      COALESCE(i.email, p.email) AS email
    FROM identities i LEFT JOIN people p ON p.id = i.person
    WHERE i.source = ? AND i.tenant = ? AND i.user_id IN (SELECT value FROM json_each(?))`)
    .bind(t.source, t.tenant, JSON.stringify(ids)).all();
  // People only: a bot (a Slack bot user's `U…` id is a row of kind `bot`), or an account the
  // normalizer could not look up, is nobody to add.
  return (results || []).filter((r) => r.kind === 'person').map((r) => ({
    userId: r.user_id, name: r.name || null, email: r.email || null,
  }));
}

/**
 * The people of `users` (user ids) whom message `id` mentions, or `{ error }`: a request names
 * only who the message that asked names.
 */
async function mentionedPeople(env, t, key, id, users) {
  const mentioned = await mentionedIn(env, t, key, id);
  const by = new Map(mentioned.map((a) => [a.userId, a]));
  const bad = users.filter((u) => !by.has(u));
  if (bad.length) {
    const people = [...by.values()].map((a) => `${a.name || 'someone'} (user id ${a.userId})`);
    return {
      error: `message ${id} does not mention ${bad.join(', ')}${people.length
        ? `; it mentions ${people.join(', ')}`
        : ': it mentions nobody, so give each person\'s email address as the thread writes it'}`,
    };
  }
  return { people: users.map((u) => by.get(u)) };
}

/** On Teams: admin-bot files it, through teams-admin-agent's entrypoint. */
async function onTeams(env, t, {
  action, emails, asker, account, message,
}) {
  if (!t.group_id) {
    return { error: 'the Teams team of this channel is not known yet' };
  }
  const out = await env.TEAMS_ADMIN.submit({
    action,
    emails,
    teamId: t.group_id,
    // In the thread, or, for a channel named without one, in the channel.
    conversationId: t.root_id ? `${t.channel_id};messageid=${t.root_id}` : t.channel_id,
    requester: { name: asker.name, email: asker.email, aadObjectId: account },
    via: 'opspile',
    message,
  });
  if (!out || !out.ok) {
    return { error: `admin-bot refused it: ${(out && out.error) || 'no answer'}` };
  }
  return {
    ok: true,
    platform: 'teams',
    requested: out.created.map((c) => c.email),
    skipped: out.skipped,
    failed: out.failed,
    answered: out.replied,
  };
}

/** On Slack: a post in #general for AEM Ops Automation, which the relay then handles. */
async function onSlack(env, t, {
  action, emails, users = [], asker, account, permalink, sidebar,
}) {
  const verb = action === 'remove' ? 'remove' : 'add';
  const where = action === 'remove' ? 'from' : 'to';
  // Only the relay's bot and the people to add are mentioned: the relay reads every other <@…>
  // as a person to add too.
  const people = [...users.map((u) => `<@${u}>`), ...emails].join(', ');
  const text = `<@${env.MEMBERSHIP_SLACK_BOT}> please ${verb} ${people} ${where} <#${t.channel_id}>,`
    + ` for ${plain(asker.name || 'someone in the thread')}`
    + `${permalink ? ` (<${permalink}|${sidebar ? 'about this thread' : 'asked here'}>)` : ''}.`
    + ' Posted by the opspile agent.';
  const res = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
      'content-type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      channel: env.MEMBERSHIP_SLACK_CHANNEL, text, unfurl_links: false, unfurl_media: false,
    }),
  });
  const posted = await res.json().catch(() => ({}));
  if (!posted.ok) {
    return { error: `Slack: ${posted.error || res.status}` };
  }
  // The post is out: from here on, a failure says so, so the agent does not post it again.
  const out = await env.SLACK_AUTOMATION.submit({
    channel: env.MEMBERSHIP_SLACK_CHANNEL,
    ts: posted.ts,
    text,
    requester: account && /^[UW][A-Z0-9]+$/.test(account) ? account : null,
    via: 'opspile',
  }).catch((e) => ({ ok: false, error: e.message }));
  if (!out || !out.ok) {
    return {
      error: `AEM Ops Automation refused it: ${(out && out.error) || 'no answer'}`, ts: posted.ts,
    };
  }
  return {
    ok: true,
    platform: 'slack',
    ts: posted.ts,
    // The relay threads two kinds of buttons: one per guest to add (`userId`), and, for addresses
    // with no account here, one offer of guest invitations per group (`invite`: the addresses;
    // `adminOnly` when no invite rule approves them, so only an admin may send them).
    confirmations: (out.posted || []).filter((p) => !p.invite).length,
    invites: (out.posted || []).filter((p) => p.invite)
      .map((p) => ({ emails: [].concat(p.invite), adminOnly: Boolean(p.adminOnly) })),
    notes: out.notes || [],
    skipped: out.skipped || null,
    requesterConfirms: Boolean(out.requester),
  };
}

/**
 * Asks for people to be added to the channel of inbox entry `target` (the agent's), or removed:
 * `args` is `{ action, emails, users, message, channel }`, `message` the id of the message of the
 * thread that asked, `users` the user ids of people it mentions (on the platform: a customer's
 * guest is often only named so), `channel` another channel to ask for instead (`placeOf`).
 * `opts`:
 *
 * - `sidebar`: the author of the sidebar message that asked (`sidebarAuthor`: `{ id, email,
 *   name }`), instead of a message of the thread; then nobody is named by mention.
 * - `reach`: where the agent may read (`readScope`: `{ org }`, null nowhere else), which bounds
 *   `channel`.
 * - `open(place)`: whether `membership` is on in that channel (its own switch or its team's).
 *
 * Only someone at Adobe asks for another channel: a customer of one channel names nobody for
 * another's. Resolves to what the platform's admin bot made of it, or `{ error }`.
 */
export async function requestMembership(env, target, args, {
  sidebar = null, reach = null, open = async () => false,
} = {}) {
  const action = args.action === 'remove' ? 'remove' : 'add';
  const users = [...new Set([].concat(args.users || []).map((u) => String(u).trim())
    .filter(Boolean))];
  if (sidebar && users.length) {
    return { error: 'in the sidebar, give each person\'s email address: `users` are for people a message of the thread mentions' };
  }
  const people = addresses(args.emails, users.length);
  if (people.error) {
    return people;
  }
  const here = target.key && await replyTarget(env, target.key);
  if (!here) {
    return { error: 'the thread is not known' };
  }
  let place = here;
  if (args.channel) {
    if (!reach) {
      return { error: 'you may ask for your own channel only here: leave `channel` out' };
    }
    const found = await placeOf(env, args.channel, reach);
    if (found.error) {
      return found;
    }
    place = found.place;
  }
  const elsewhere = !sameChannel(place, here);
  if (!membershipOn[place.source] || !membershipOn[place.source](env)) {
    return { error: `membership requests are not set up for ${place.source} here` };
  }
  if (place.source === 'slack' && !firstApp(env, place.tenant)) {
    // AEM Ops Automation manages the first Slack org's workspaces only (src/slackapps.js).
    return { error: 'membership requests are not set up for this Slack org here: AEM Ops Automation manages another one' };
  }
  if (elsewhere && !(await open(place))) {
    return { error: `request_membership is not turned on in that channel: its team${place.team ? ` (${place.team})` : ''} has to turn it on there first` };
  }
  const threads = target.threads && target.threads.length ? target.threads : [target.key];
  const id = sidebar ? null : messageIdOf(args.message);
  const asker = sidebar
    ? {
      name: sidebar.name || null,
      email: sidebar.email,
      userId: null,
      person: sidebar.id,
      staff: true,
    }
    : await askedBy(env, here, target.key, threads, id);
  if (!asker) {
    const latest = await latestIds(env, here, target.key, threads).catch(() => []);
    return {
      error: `${id ? `no message ${id} is in your thread` : 'no message was given'}: give the id of the message in your thread that asked for it, as read_thread shows it after "message"${latest.length ? ` (its latest: ${latest.join(', ')})` : ''}`,
    };
  }
  if (elsewhere && !asker.staff) {
    return { error: 'only someone at Adobe may ask for people to be added to another channel, or removed: this message\'s author is not' };
  }
  const named = users.length
    ? await mentionedPeople(env, here, target.key, id, users) : { people: [] };
  if (named.error) {
    return named;
  }
  // A mentioned account's user id names them to the relay in the same Slack org only; elsewhere,
  // and to admin-bot, which takes addresses only, they go as the address the platform has.
  const byId = place.source === 'slack' && here.source === 'slack'
    && String(here.tenant) === String(place.tenant);
  let emails = people.list;
  if (!byId) {
    const none = named.people.filter((p) => !p.email);
    if (none.length) {
      return { error: `the inbox has no email address of ${none.map((p) => p.name || p.userId).join(', ')}: give it as the thread writes it` };
    }
    emails = [...new Set([...emails, ...named.people.map((p) => p.email.toLowerCase())])];
  }
  // The requester as the bot's platform knows them: their account where they asked, or, on
  // another platform or org, the account of the same person there.
  const account = here.source === place.source && String(here.tenant) === String(place.tenant)
    && asker.userId ? asker.userId : await accountOn(env, place, asker.person);
  const message = `${asker.name || 'Someone'} asked ${sidebar ? 'in the inbox' : 'in the thread'}: ${action} ${emails.join(', ')}`;
  let out;
  try {
    out = place.source === 'teams'
      ? await onTeams(env, place, {
        action, emails, asker, account, message,
      })
      : await onSlack(env, place, {
        action,
        emails,
        users: byId ? named.people.map((p) => p.userId) : [],
        asker,
        account,
        permalink: target.permalink,
        sidebar: Boolean(sidebar),
      });
  } catch (e) {
    return { error: e.message, unknown: true };
  }
  if (out.error) {
    return out;
  }
  return {
    ...out,
    sidebar: Boolean(sidebar),
    // Where the bot answers, for the agent: its thread, another thread, or another channel.
    where: (!elsewhere && 'thread') || (place.root_id ? 'other-thread' : 'other-channel'),
  };
}

/** Where the bot answered, for `requestedNote`. */
const ANSWERED = {
  thread: 'in the thread',
  'other-thread': 'in the thread you named, in the other channel',
  'other-channel': 'in the other channel, as a new post',
};

/** What the agent is told about a request it made. */
export function requestedNote(r) {
  const where = ANSWERED[r.where] || ANSWERED.thread;
  if (r.platform === 'teams') {
    const parts = [];
    if (r.requested.length) {
      parts.push(`admin-bot filed ${r.requested.join(', ')} for the admins' approval`);
    }
    if (r.skipped.length) {
      parts.push(`skipped ${r.skipped.join(', ')} (already as asked)`);
    }
    if (r.failed.length) {
      parts.push(`failed for ${r.failed.map((f) => `${f.email} (${f.error})`).join(', ')}`);
    }
    const tell = r.sidebar ? ' Tell the person who asked, in your answer, what was requested and that it waits for the admins\' approval.' : '';
    return `${parts.join('; ') || 'nothing to request'}.${r.answered ? ` admin-bot answered ${where}.` : ` admin-bot could not answer ${where} (it may not be installed in that team): say so in your note.`}${tell}`;
  }
  const channel = r.where === 'thread' ? 'this channel' : 'that channel';
  const notes = r.notes.length ? ` Its notes: ${r.notes.join(' ')}` : '';
  const invites = (r.invites || []).map((i) => (i.adminOnly
    ? ` AEM Ops Automation offered to send guest invitations to ${i.emails.join(', ')}, which no invite rule approves on its own, so an admin has to click it.`
    : ` AEM Ops Automation offered to send guest invitations to ${i.emails.join(', ')}, which ${r.requesterConfirms ? 'the person who asked, ' : ''}an admin or any full member (not a guest) of ${channel} can click.`)).join('');
  const tell = r.sidebar
    ? ' The person who asked may not see #general: tell them in your answer what was asked, what it waits for, and what its notes say they have to do.'
    : ' The people in your thread do not see #general: tell them in your reply what was asked, what it waits for, and what its notes say they have to do.';
  if (r.skipped && !r.confirmations && !invites) {
    return `Posted in #general (message ${r.ts}); AEM Ops Automation did nothing with it (${r.skipped}).${notes}${tell}`;
  }
  const asked = r.confirmations || !invites
    ? ` AEM Ops Automation asked for ${r.confirmations} confirmation(s) there, which ${r.requesterConfirms ? 'the person who asked or an admin' : 'an admin'} has to click.`
    : '';
  return `Posted in #general (message ${r.ts});${asked}${invites}${notes}${tell}`;
}
