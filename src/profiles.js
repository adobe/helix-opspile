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

import { isStaffDomain } from './lookup.js';
import {
  customerDomains, customerOf, partnerDomains, partnerOf,
} from './partners.js';

export { partnerOf };

/**
 * Profile cards: what the inbox knows about an author, keyed by their identity
 * (`<source>:<tenant>:<user id>`, as `messages.author_key`). Everything comes from D1 (the
 * cached platform lookups, people, ops teams, partner domains), so a card costs no request:
 * the cards of a page's authors travel with the inbox and thread payloads.
 *
 * Who someone is to us:
 * - `adobe`: staff (a person marked staff in D1, or a mail domain in STAFF_DOMAINS)
 * - `partner`: their mail domain (or a parent domain) is a partner's (src/partners.js)
 * - `customer`: any other person
 * - `bot`: a bot account
 *
 * A customer's person whose mail domain is a customer's own (src/partners.js `customerDomains`)
 * has that customer as `customer` (`{ org, name }`): in a public channel, where people of many
 * orgs post, the card names whose they are, and calls the others the community.
 *
 * The card gets the mail domain; its full mail address (`email`) only with `emails`, which
 * /api/thread asks for a staff viewer: a thread's cards, never the inbox list's, which every row
 * of a page carries. The address is the account's person's where they have one (an account
 * without an address of its own, or with an old one), else the account's own; the mail domain,
 * and who someone is to us, stay the account's.
 */

const domainOf = (email) => (email && email.includes('@') ? email.split('@').pop().toLowerCase() : null);

/** `adobe`, `partner`, `customer` or `bot`. */
export function relationOf(env, { kind, staff, email }, partners) {
  if (kind === 'bot') {
    return 'bot';
  }
  if (staff || isStaffDomain(env, email)) {
    return 'adobe';
  }
  return partnerOf(domainOf(email), partners) ? 'partner' : 'customer';
}

const splitKey = (key) => {
  const [source, tenant, ...rest] = String(key).split(':');
  return [source, tenant, rest.join(':')];
};

/**
 * Cards for the given identity keys: `{ [key]: { name, avatar, platform, kind, title,
 * company, domain, relation, partner, customer, teams } }`, and `email` for a person with
 * `emails`: their person's mail address, else the account's, left out where neither has one.
 * Unknown keys are left out.
 */
export async function profiles(env, keys, lookup = null, { emails = false } = {}) {
  const wanted = [...new Set((keys || []).filter(Boolean))];
  if (!wanted.length) {
    return {};
  }
  // The partner domains do not depend on who is asked about: ask D1 for both at once.
  const domains = lookup || partnerDomains(env);
  const [{ results: rows }, partners, customers] = await Promise.all([
    env.DB.prepare(`WITH k AS (
      SELECT json_extract(value, '$[0]') AS s, json_extract(value, '$[1]') AS t,
        json_extract(value, '$[2]') AS u FROM json_each(?)),
      memberships AS (SELECT m.person, json_group_array(t.name ORDER BY t.name) AS teams
        FROM team_members m JOIN teams t ON t.slug = m.team GROUP BY m.person)
    SELECT i.source, i.tenant, i.user_id, i.kind, COALESCE(i.display_name, p.name, i.name) AS name,
      COALESCE(i.display_avatar, i.avatar) AS avatar,
      i.email, p.email AS person_email, i.title, i.company, COALESCE(m.teams, '[]') AS teams,
      MAX(COALESCE(p.staff, 0), COALESCE(i.staff, 0)) AS staff
    FROM k JOIN identities i ON i.source = k.s AND i.tenant = k.t AND i.user_id = k.u
    LEFT JOIN people p ON p.id = i.person LEFT JOIN memberships m ON m.person = i.person`)
      .bind(JSON.stringify(wanted.map(splitKey))).all(),
    domains,
    customerDomains(env, domains),
  ]);
  if (!rows || !rows.length) {
    return {};
  }
  return Object.fromEntries(rows.map((r) => {
    const domain = domainOf(r.email);
    // The address the card shows: the person's, else the account's.
    const address = [r.person_email, r.email].find(domainOf) || null;
    const relation = relationOf(env, r, partners);
    const partner = relation === 'partner' ? partnerOf(domain, partners) : null;
    const customer = relation === 'customer' ? customerOf(domain, customers) : null;
    return [`${r.source}:${r.tenant}:${r.user_id}`, {
      name: r.name || null,
      avatar: r.avatar || null,
      platform: r.source,
      kind: r.kind,
      title: r.title || null,
      company: r.company || null,
      domain,
      ...(emails && address && r.kind !== 'bot' ? { email: address } : {}),
      relation,
      partner: partner ? partner.name : null,
      customer: customer ? { org: customer.org, name: customer.name } : null,
      teams: JSON.parse(r.teams),
    }];
  }));
}

// Up to 400 names: each `@` may stand for a dozen (see mentionCandidates).
const MAX_MENTION_NAMES = 400;
// `@` and up to six words after it. The first starts with a letter; the rest may be anything
// but an `@` or markdown's `[]<>*` and backtick, for names such as "Ada Lovelace - Acme",
// "Ada (she/her)", "O’Brien" or "Lovelace, Ada" (Teams' `@Last, First`).
const AT_NAME = /(?:^|[^\p{L}\p{N}_@])@(\p{L}[^\s@[\]<>*`]*(?: [^\s@[\]<>*`]+){0,5})/gu;
// What follows a name in a sentence: "@Ada Lovelace, …", "@Ada Lovelace - Acme: …".
const AFTER = /[\s.,:;!?'"‘’“”_~–—-]+$/u;
// Everything that is not a letter or a digit at the end.
const AFTER_ALL = /[\s\p{P}\p{S}]+$/u;

/** `said` without what follows the name, nor a `)` it does not open: "(@Ada (she/her))." */
function nameIn(said) {
  let name = said.replace(AFTER, '');
  while (name.endsWith(')') && name.split('(').length < name.split(')').length) {
    name = name.slice(0, -1).replace(AFTER, '');
  }
  return name;
}

/**
 * The names each `@` in these texts may stand for, an array of them for each `@`, as
 * `{ name, words }` (how many words after the `@` it takes): one to six words, without the
 * punctuation that follows them (once with the brackets they close kept, once without any), and
 * `Last, First` turned round. Markdown code is not told apart: a name that matches nobody costs
 * nothing. Up to `MAX_MENTION_NAMES` names in all.
 */
export function mentionRuns(texts) {
  const runs = [];
  const seen = new Set();
  for (const text of texts) {
    for (const [, run] of String(text || '').matchAll(AT_NAME)) {
      const words = run.split(' ');
      const names = [];
      runs.push(names);
      for (let n = 1; n <= words.length; n += 1) {
        const said = words.slice(0, n).join(' ');
        for (const name of new Set([nameIn(said), said.replace(AFTER_ALL, '')])) {
          if (name) {
            const swapped = /^([^,]+), (\S+)$/.exec(name);
            for (const each of swapped ? [name, `${swapped[2]} ${swapped[1]}`] : [name]) {
              if (seen.size >= MAX_MENTION_NAMES && !seen.has(each)) {
                return runs;
              }
              seen.add(each);
              names.push({ name: each, words: n });
            }
          }
        }
      }
    }
  }
  return runs;
}

/** The names `@` mentions in these texts may stand for (`mentionRuns`), each once. */
export function mentionCandidates(texts) {
  return [...new Set(mentionRuns(texts).flat().map((c) => c.name))];
}

/**
 * Who the people the texts `@` mention are, by the name they go by: `kinds`, `{ [name]:
 * 'adobe'|'partner'|'customer'|'bot' }`, and `keys`, `{ [name]: identity key }`, their account
 * on the thread's platform, whose profile card a mention shows (`profiles`). A name is looked
 * up among the platform accounts of the thread's workspace (Slack) or tenant (Teams, Discord)
 * and among people, and among those the thread's messages mention (D1's `mentions`). A name
 * that stands for people of different kinds is left out of `kinds`, one that stands for more
 * than one person out of `keys`, as is everything else unknown. Emails stay here.
 *
 * @param {object} env bindings
 * @param {{ source: string, tenant: string, threads: string[] }} where the thread
 * @param {string[]} texts the messages' markdown
 */
export async function mentionedPeople(env, { source, tenant, threads }, texts) {
  const names = mentionCandidates(texts);
  if (!names.length) {
    return { kinds: {}, keys: {} };
  }
  const list = JSON.stringify(names);
  const [{ results: accounts }, { results: people }, partners] = await Promise.all([
    env.DB.prepare(`SELECT i.kind, COALESCE(p.name, i.name) AS name, i.name AS handle,
        COALESCE(p.email, i.email) AS email,
        MAX(COALESCE(p.staff, 0), COALESCE(i.staff, 0)) AS staff,
        i.person, i.source || ':' || i.tenant || ':' || i.user_id AS key
      FROM identities i LEFT JOIN people p ON p.id = i.person
      WHERE i.source = ? AND i.tenant = ? AND i.kind != 'system'
        AND i.name IN (SELECT value FROM json_each(?))`)
      .bind(source, tenant, list).all(),
    // A person's account on the thread's platform, if they have one there.
    env.DB.prepare(`WITH named AS (SELECT id, name, email, staff FROM people
        WHERE name IN (SELECT value FROM json_each(?))
        UNION SELECT p.id, p.name, p.email, p.staff
        FROM mentions n JOIN people p ON p.id = n.person
        WHERE n.thread IN (SELECT value FROM json_each(?)))
      SELECT 'person' AS kind, name, email, staff, id AS person,
        (SELECT i.source || ':' || i.tenant || ':' || i.user_id FROM identities i
          WHERE i.person = named.id AND i.source = ? AND i.tenant = ? AND i.kind != 'system'
          ORDER BY i.user_id LIMIT 1) AS key
      FROM named`)
      .bind(list, JSON.stringify(threads || []), source, tenant).all(),
    partnerDomains(env),
  ]);
  const kinds = new Map();
  // By name: the account and the person it is of; null where the name is of more than one.
  const keys = new Map();
  const same = (a, b) => a.key === b.key || (a.person != null && a.person === b.person);
  for (const r of [...(accounts || []), ...(people || [])]) {
    const relation = relationOf(env, r, partners);
    // The account's name only where it is not the person's, written differently.
    const handle = r.handle && r.handle.toLowerCase() !== String(r.name).toLowerCase()
      ? r.handle : null;
    for (const name of [r.name, handle].filter(Boolean)) {
      const seen = kinds.get(name);
      kinds.set(name, seen === undefined || seen === relation ? relation : null);
      const was = keys.get(name);
      const who = { key: r.key || null, person: r.person ?? null };
      if (was === undefined) {
        keys.set(name, who);
      } else if (was && !same(was, who)) {
        keys.set(name, null);
      } else if (was && !was.key) {
        keys.set(name, { ...was, key: who.key });
      }
    }
  }
  return {
    kinds: Object.fromEntries([...kinds].filter(([, relation]) => relation)),
    keys: Object.fromEntries([...keys].filter(([, who]) => who && who.key)
      .map(([name, who]) => [name, who.key])),
  };
}

/** `kinds` of `mentionedPeople`. */
export async function mentionKinds(env, where, texts) {
  return (await mentionedPeople(env, where, texts)).kinds;
}
