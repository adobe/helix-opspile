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

import { adminHref } from './address.js';
import { pacedDatabase } from './d1pace.js';
import { scanDatabase } from './d1session.js';
import { isolateCache } from './isolatecache.js';
import { readStored, writeStored } from './profilesnapshots.js';
import {
  combined, factIndex, keyWeight, SPECIFIC, spreadOf,
} from './factweights.js';
import { json } from './http.js';
import { CLEF, CLEF_MODEL, threadMessages } from './label.js';
import { facts as orgFacts, mailDomains } from './orgmerge.js';
import { partnerDomainLookup, partnerDomains, withoutPartners } from './partners.js';
import {
  clefRequests, dateOf, latestActive, openRequestsByPair, pairRequests, requestFor, SETTLES,
  settleRequests,
} from './partnerrequests.js';
import { channelText, platformName } from './platforms.js';
import { isAdmin } from './roles.js';
import {
  byThread, factThreads, markSeen, md, messageHref, namedIn, PEOPLE, postedFrom,
  quoteLines, threadSection, threadsOf, whoCouldKnow, withQuotes,
} from './requestevidence.js';
import { UNASSIGNED } from './rules.js';

/**
 * Which customers each partner works for (migration 0110). A partner (an org of type
 * `partner`: an agency, a system integrator) works on the sites and projects of several
 * customers, in its own channels and in theirs, and nothing in the inbox said whose. The pairs
 * of a customer and a partner that may work together are found as duplicate customers are
 * (src/orgmerge.js):
 *
 * - candidates, from what the inbox knows of both (`partnerSignals`): the partner's people, by its
 *   usual mail domain, posting in the customer's threads (`posters`) or in its channels' members
 *   (`members`); the customer's people posting in the partner's threads (`guests`); the GitHub and
 *   aem.live owners the facts of both name, where few customers' threads name the owner
 *   (`owners`); the specific facts (src/factweights.js) the threads of both name, or that the
 *   customer's and another customer's name where the partner's people posted in both (`facts`, a
 *   hint that makes no candidate alone); the partner's knowledge base naming the customer's sites
 *   or name (`kb`); a Slack Connect or Teams team their channels share (`place`); and a channel
 *   whose name has both (`channel`, `<partner>-<customer>`);
 * - Clef, asked about each candidate with what it is shown of both: whether the partner works
 *   for the customer (`askPair`). Its answers are kept (`org_partners`), and asked again once
 *   what it would be shown changed, a few per list load and per cron run.
 *
 * The admin team decides a pair in its inbox, where each request to is a thread
 * (src/partnerrequests.js): a person's, an agent's, or Clef's, which every sync files where Clef
 * is unsure (`partnerWants`: a pair it is sure of counts as linked without one); or directly on
 * the pair's page, which anyone on an ops team reads (`orgPartners`); a pair confirmed may end
 * (`endPartner`: a former partner, until then), and every pair has the span of its partner's
 * posts in the customer's threads (`spanOf`). A candidate nobody decided that stops being one
 * goes. Everyone at Adobe reads an org's confirmed
 * and likely pairs (`partnersOf`, `customersOf`), with how many of each signal and no message
 * text. A merged org's decisions follow the merge (src/orgmerge.js `mergeOrgs`, `unmergeOrg`).
 */

/** From this probability on, Clef says the partner works for the customer: "likely". */
export const LIKELY = 0.5;
/**
 * Clef is unsure of a pair whose probability is in this band (inclusive): it asks the admin team
 * to decide one nobody decided (`partnerWants`). Above it, Clef is sure: the pair counts as
 * linked without anybody deciding it, as a likely one does. Below it, the pair is not linked.
 */
export const UNSURE_LOW = 0.35;
export const UNSURE_HIGH = 0.65;
/** What a pair's signals add up to before Clef is asked about it. */
export const CANDIDATE = 2;
/** Clef questions per list load and per cron run: the rest are asked the next time. */
const ASK_PER_LIST = 24;
const ASK_PARALLEL = 8;
const ASK_TIMEOUT_MS = 10000;
/**
 * An owner named in threads of more orgs than this (customers, vendors, Adobe's own; partners
 * are not counted) is nobody's own: Adobe's, a demo's.
 */
export const OWNER_SPREAD = 2;
/** A Slack or Teams team with channels of more orgs than this is a hub, not the two's. */
export const PLACE_SPREAD = 6;
/** Channels Clef is shown of each org, and the names a signal keeps. */
const SHOWN_CHANNELS = 8;
const SHOWN_NAMES = 5;
/** What the evidence is kept for in an isolate, as the duplicates' facts. */
const EVIDENCE_MS = 5 * 60 * 1000;
/** Of each knowledge-base entry, what is compared: its first characters. */
const KB_BODY = 4000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

const clean = (v, n = 200) => String(v ?? '').trim().slice(0, n);
const bad = (error) => json({ error }, 400);
const keyOf = (customer, partner) => `${customer}\n${partner}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctOf = (p) => `${Math.round(p * 100)}%`;

async function rows(env, sql, ...args) {
  const { results } = await env.DB.prepare(sql).bind(...args).all();
  return results || [];
}

// ---- owners ----------------------------------------------------------------------------------

/** A fact's field as `ownerOf` reads it: a URL Clairic found is a URL. */
const KEY_OF = { affected_url: 'url' };

/** GitHub paths that are not an owner. */
const NOT_OWNER = new Set(['orgs', 'users', 'settings', 'features', 'marketplace', 'apps', 'about',
  'login', 'enterprise', 'topics', 'collections', 'sponsors', 'search', 'notifications', 'pulls',
  'issues', 'explore', 'new', 'organizations']);
const OWNER = /^[a-z0-9][a-z0-9-]{0,38}$/;

/**
 * The GitHub or aem.live owner a fact names, lowercase, or null: a `site` or `repo` is
 * `<owner>/<repo>`, a `url` is `https://<branch>--<repo>--<owner>.aem.live/…` (or `.aem.page`,
 * `.hlx.*`), `https://github.com/<owner>/…`, or the admin API's `/<route>/<owner>/<repo>/…`.
 */
export function ownerOf(field, value) {
  const v = String(value || '').trim().toLowerCase();
  const ok = (o) => (o && OWNER.test(o) && !NOT_OWNER.has(o) ? o : null);
  if (field === 'site' || field === 'repo') {
    const m = v.match(/^([a-z0-9][a-z0-9-]*)\/[a-z0-9._-]+\/?$/);
    return m ? ok(m[1]) : null;
  }
  if (field !== 'url') {
    return null;
  }
  let u;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  const host = u.hostname;
  const site = host.match(/^([a-z0-9-]+)\.(?:aem|hlx)\.(?:live|page)$/);
  const labels = site ? site[1].split('--') : [];
  if (labels.length >= 2) {
    return ok(labels[labels.length - 1]);
  }
  const seg = u.pathname.split('/').filter(Boolean);
  if (host === 'github.com' || host === 'www.github.com') {
    return seg.length >= 2 ? ok(seg[0]) : null;
  }
  if (host === 'admin.hlx.page' || host === 'admin.aem.live') {
    return seg.length >= 3 ? ok(seg[1]) : null;
  }
  return null;
}

// ---- evidence --------------------------------------------------------------------------------

/**
 * What the signals compare, beyond the duplicates' facts (`orgFacts`: every org, its channels and
 * their places): who posts in each org's threads, by mail domain (`posters`: `Map<org,
 * [{ domain, threads, people, first, last }]>`, most people first, with their first and last
 * post), who is in each org's channels (`members`: `Map<org, Map<domain, people>>`), the owners
 * each org's facts name (`owners`: `Map<org, Map<owner, threads>>`), and the partners'
 * knowledge-base entries (`kb`: `Map<partner, [{ path, head, body }]>`: the path, title and
 * aliases, and the text, lowercase). The first two are the duplicates' facts' (`f`: its `posted`
 * and `memberDomains`): one scan of the messages, and one of the threads, for both.
 */
async function loadEvidence(env, f) {
  const [owned, kb] = await Promise.all([
    rows(env, `SELECT t.org, f.field, f.value, COUNT(DISTINCT f.thread) AS threads
      FROM facts f JOIN threads t ON t.thread = f.thread
      WHERE t.org != ?1 AND (f.field IN ('site', 'repo') OR (f.field = 'url' AND (f.value LIKE '%.aem.%'
        OR f.value LIKE '%.hlx.%' OR f.value LIKE '%github.com/%')))
      GROUP BY t.org, f.field, f.value`, UNASSIGNED),
    rows(env, `SELECT k.repo, k.path, k.title, k.aliases, SUBSTR(k.body, 1, ${KB_BODY}) AS body
      FROM kb_concepts k JOIN knowledge_bases b ON b.repo = k.repo
      JOIN orgs o ON o.slug = b.slug AND o.type = 'partner'
      WHERE b.kind = 'org'`),
  ]);
  const by = new Map();
  for (const r of f.posted) {
    if (r.org !== UNASSIGNED) {
      if (!by.has(r.org)) {
        by.set(r.org, []);
      }
      by.get(r.org).push({
        domain: r.domain, threads: r.threads, people: r.people, first: r.first, last: r.last,
      });
    }
  }
  for (const list of by.values()) {
    list.sort((x, y) => y.people - x.people || y.threads - x.threads
      || x.domain.localeCompare(y.domain));
  }
  const owners = new Map();
  for (const r of owned) {
    const o = ownerOf(r.field, r.value);
    if (o) {
      if (!owners.has(r.org)) {
        owners.set(r.org, new Map());
      }
      const m = owners.get(r.org);
      // A thread may name the owner in several facts: the most of any one is a floor.
      m.set(o, Math.max(m.get(o) || 0, r.threads));
    }
  }
  const entries = new Map();
  for (const r of kb) {
    const slug = String(r.repo).slice('kb-org-'.length);
    if (!entries.has(slug)) {
      entries.set(slug, []);
    }
    entries.get(slug).push({
      path: String(r.path).toLowerCase(),
      head: [r.path, r.title, r.aliases].filter(Boolean).join('\n').toLowerCase(),
      body: String(r.body || '').toLowerCase(),
    });
  }
  return {
    posters: by, members: f.memberDomains, owners, kb: entries,
  };
}

/**
 * The specific facts each org's threads name that the threads of another org name too
 * (src/factweights.js `factIndex`: of `SPECIFIC` weight or more, so of two to `COMMON_ORGS` orgs),
 * `facts`: `Map<org, Map<key, { field, value, w, entries: Set<entry>, orgs: Set<org> }>>`, `orgs`
 * every org whose threads name it; and the mail domains of
 * the people outside Adobe who posted in the threads that name them (`factPosters`, `Map<entry,
 * Set<domain>>`).
 */
async function loadFactEvidence(env, { fresh = false } = {}) {
  const index = await factIndex(env, { fresh });
  const facts = new Map();
  const entries = new Set();
  for (const [key, k] of index.keys) {
    const w = k.entries.size >= 2 && spreadOf(index, key).orgs.size >= 2
      ? keyWeight(index, key, k.base) : 0;
    if (w >= SPECIFIC) {
      for (const e of k.entries) {
        const { org } = index.entries.get(e);
        if (!facts.has(org)) {
          facts.set(org, new Map());
        }
        const m = facts.get(org);
        if (!m.has(key)) {
          m.set(key, {
            field: k.field, value: k.value, w, entries: new Set(), orgs: spreadOf(index, key).orgs,
          });
        }
        m.get(key).entries.add(e);
        entries.add(e);
      }
    }
  }
  const posted = entries.size ? await rows(env, `SELECT DISTINCT COALESCE(t.logical_thread, t.thread) AS entry,
      LOWER(SUBSTR(i.email, INSTR(i.email, '@') + 1)) AS domain
    FROM threads t JOIN messages m ON m.thread = t.thread
    JOIN identities i ON i.source || ':' || i.tenant || ':' || i.user_id = +m.author_key
    WHERE (t.thread IN (SELECT value FROM json_each(?1))
        OR t.logical_thread IN (SELECT value FROM json_each(?1)))
      AND m.staff = 0 AND m.deleted = 0 AND m.counted = 1 AND i.email LIKE '%_@_%'`, JSON.stringify([...entries])) : [];
  const factPosters = new Map();
  for (const r of posted) {
    if (!factPosters.has(r.entry)) {
      factPosters.set(r.entry, new Set());
    }
    factPosters.get(r.entry).add(r.domain);
  }
  return { facts, factPosters };
}

async function loadAll(env, f, { fresh = false } = {}) {
  const [ev, facts] = await Promise.all([
    loadEvidence(env, f), loadFactEvidence(env, { fresh }),
  ]);
  return { ...ev, ...facts };
}

const evidenceKept = isolateCache(EVIDENCE_MS);

/**
 * What the pairs are found from: `[f, ev]`, the duplicates' facts and the evidence
 * (`loadEvidence`, `loadFactEvidence`), kept as src/orgmerge.js keeps its facts.
 */
async function gathered(env, { fresh = false } = {}) {
  const f = await orgFacts(env, { fresh });
  return [f, await evidenceKept.get(env, (e) => loadAll(e, f, { fresh }), { fresh })];
}

/**
 * The pairs Clef gave no verdict on when a pair's page asked (`onePair`: a timeout, an error), by
 * `customer\npartner`, when: their pages do not ask again for `UNANSWERED_MS` in the isolate, so
 * a slow Clef does not slow every view; the next sync asks as ever.
 */
const UNANSWERED_MS = 5 * 60 * 1000;
const unanswered = new Map();

/** When Clef last gave no verdict on the pair (ms), within `UNANSWERED_MS`, or null. */
function unansweredAt(key, now = Date.now()) {
  const at = unanswered.get(key);
  if (at && now - at < UNANSWERED_MS) {
    return at;
  }
  unanswered.delete(key);
  return null;
}

/** Forgets the evidence kept, and the pairs Clef did not answer on (for tests). */
export function forgetEvidence() {
  evidenceKept.forget();
  unanswered.clear();
}

// ---- signals ---------------------------------------------------------------------------------

/** Letters and digits only, and the dash-separated parts of a name. */
const compact = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');
const parts = (s) => `-${String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-')}-`;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whether `text` has `word` as a word of its own (not part of a longer one). */
const hasWord = (text, word) => new RegExp(`(^|[^a-z0-9])${escape(word)}($|[^a-z0-9])`).test(text);

/** The partner whose people write from `domain` or a parent of it, or null (as `partnerOf`). */
export function domainPartner(domains, domain) {
  const labels = String(domain || '').toLowerCase().split('.');
  for (let i = 0; i < labels.length - 1; i += 1) {
    const d = labels.slice(i).join('.');
    if (domains.has(d)) {
      return domains.get(d);
    }
  }
  return null;
}

/**
 * Each org's usual mail domain: the one most of its people outside Adobe post from, of no other
 * org's partner domains (`partnerOf`, `domainPartner`'s): a partner's people may well outnumber the
 * customer's in its channel, and are not the customer's.
 */
function usualDomains(ev, partnerOf = new Map()) {
  const usual = new Map();
  for (const [slug, list] of ev.posters) {
    const own = list.find((r) => [null, slug].includes(domainPartner(partnerOf, r.domain)));
    if (own) {
      usual.set(slug, own.domain);
    }
  }
  return usual;
}

/** Each partner's usual mail domain as its partner's (`partnerMailDomains`'s shape), for tests. */
function postedDomains(orgs, ev) {
  const usual = usualDomains(ev);
  return new Map([...orgs.values()].filter((o) => o.type === 'partner' && usual.has(o.slug))
    .map((o) => [usual.get(o.slug), o.slug]));
}

/**
 * Whose people write from each partner domain, `{ domains: Map<domain, partner | null>, found }`:
 * the one place the `posters`, `guests` and `members` signals get them. From src/partners.js
 * `partnerDomainLookup` (`found` is its: false when no look for them succeeded yet), the
 * domains found and the admin team's rows over them, by the partner org each is of (`orgs`, not
 * merged); `null` is a domain that is no partner's (excluded), or of no partner org here, which
 * keeps its subdomains from counting as their parent's (`domainPartner`).
 */
export async function partnerMailDomains(env, orgs) {
  const { domains, found } = await partnerDomainLookup(env);
  const out = new Map();
  for (const [domain, d] of domains) {
    const org = d && d.org && orgs.get(d.org);
    out.set(domain, org && org.type === 'partner' ? org.slug : null);
  }
  return { domains: out, found };
}

/**
 * The specific facts that customers' threads name where one partner's people posted, in the
 * threads of two customers or more: `Map<customer\npartner, Map<key, { field, value, w, others
 * }>>`, `others` the other customers whose threads the partner's people brought it to. A
 * partner's people are those of its mail domains (`partnerOf`, `domainPartner`'s).
 */
function postedFactsOf(orgs, ev, partnerOf) {
  const out = new Map();
  const isCustomer = (slug) => (orgs.get(slug) || { type: 'customer' }).type === 'customer';
  // By value: the customers whose threads name it, and the partners whose people posted there.
  const byKey = new Map();
  for (const [slug, m] of ev.facts || new Map()) {
    if (isCustomer(slug)) {
      for (const [key, x] of m) {
        const partners = new Set();
        for (const e of x.entries) {
          for (const d of (ev.factPosters && ev.factPosters.get(e)) || []) {
            const p = domainPartner(partnerOf, d);
            if (p && p !== slug) {
              partners.add(p);
            }
          }
        }
        for (const p of partners) {
          if (!byKey.has(key)) {
            byKey.set(key, { x, by: new Map() });
          }
          const { by } = byKey.get(key);
          by.set(p, [...(by.get(p) || []), slug]);
        }
      }
    }
  }
  for (const [key, { x, by }] of byKey) {
    for (const [p, customers] of by) {
      if (customers.length >= 2) {
        for (const c of customers) {
          const k = keyOf(c, p);
          if (!out.has(k)) {
            out.set(k, new Map());
          }
          out.get(k).set(key, {
            field: x.field, value: x.value, w: x.w, others: customers.filter((o) => o !== c),
          });
        }
      }
    }
  }
  return out;
}

/**
 * What every pair is compared with, worked out once per list: each org's usual mail domain, whose
 * each partner domain is (`partnerMailDomains`, else each partner's usual one), how many orgs'
 * threads name each owner, and how many orgs have a channel in each place.
 */
export function contextOf(orgs, ev, domains = null) {
  const partnerOf = domains || postedDomains(orgs, ev);
  const usual = usualDomains(ev, partnerOf);
  // Each partner's own domains (not their subdomains), as Clef and the admin team are told.
  const partnerMail = new Map();
  for (const [d, slug] of partnerOf) {
    if (slug) {
      partnerMail.set(slug, [...(partnerMail.get(slug) || []), d].sort());
    }
  }
  // Partners name their customers' owners: the owners of Adobe and of demos are in the
  // threads of many customers, or of Adobe's own orgs.
  const ownerSpread = new Map();
  for (const [slug, m] of ev.owners) {
    if ((orgs.get(slug) || { type: 'customer' }).type !== 'partner') {
      for (const o of m.keys()) {
        ownerSpread.set(o, (ownerSpread.get(o) || 0) + 1);
      }
    }
  }
  const places = new Map();
  for (const o of orgs.values()) {
    for (const p of new Set((o.channels || []).flatMap((c) => c.places || []))) {
      places.set(p, (places.get(p) || 0) + 1);
    }
  }
  return {
    usual,
    partnerOf,
    partnerMail,
    ownerSpread,
    places,
    postedFacts: postedFactsOf(orgs, ev, partnerOf),
    typeOf: (slug) => (orgs.get(slug) || { type: 'customer' }).type,
  };
}

/** Of a list of names, the first few and how many more, as a signal says them. */
const listed = (names) => `${names.slice(0, SHOWN_NAMES).join(', ')}${names.length > SHOWN_NAMES ? ` and ${names.length - SHOWN_NAMES} more` : ''}`;

/**
 * The names of a customer the partner's knowledge base may use: its display name, and its slug
 * where it has more than one word (a slug of one word may be any word: a channel `aem-public`).
 */
function namesOf(o) {
  return [...new Set([o.name, o.slug.includes('-') ? o.slug : null].filter(Boolean)
    .map((n) => String(n).toLowerCase().trim()))].filter((n) => compact(n).length >= 5);
}

/** How much the partner's people posting in the customer's threads says. */
function postersWeight(threads, people) {
  if (threads >= 10 && people >= 2) {
    return 3;
  }
  return threads >= 3 || people >= 2 ? 2 : 1;
}

/** How much the partner's people in the customer's channels say. */
function membersWeight(n) {
  if (n >= 5) {
    return 2;
  }
  return n >= 2 ? 1.5 : 1;
}

/**
 * When the partner's people posted in the customer's threads, as the inbox has them (its history
 * is a floor): `{ first, last }`, ISO times, or nulls when they never did.
 */
export function spanOf(c, p, ev, ctx) {
  const its = (ev.posters.get(c.slug) || [])
    .filter((r) => domainPartner(ctx.partnerOf, r.domain) === p.slug);
  const firsts = its.map((r) => r.first).filter(Boolean).sort();
  const lasts = its.map((r) => r.last).filter(Boolean).sort();
  return { first: firsts[0] || null, last: lasts[lasts.length - 1] || null };
}

/**
 * Why partner `p` may work for customer `c` (both orgs of the duplicates' facts), each
 * `{ kind, weight, n, text, of }`: `n` is how many (threads, people, owners, entries, places,
 * channels), `text` says it, with names for the admin team, and `of` is what it found (the mail
 * domains, owners, knowledge-base paths, places or channels), which a request's evidence
 * (`partnerEvidence`) and Clef's quotes (`pairQuotes`) look the messages up by. `ev` is the
 * evidence, `ctx` `contextOf`'s.
 */
export function partnerSignals(c, p, ev, ctx) {
  const out = [];
  const its = (d) => domainPartner(ctx.partnerOf, d) === p.slug;
  const named = (list) => `${listed(list)}, the partner's mail ${list.length === 1 ? 'domain' : 'domains'}`;
  // The partner's people, from its mail domains, post in the customer's threads: people of each
  // domain are others, a thread may have several (the most of one is a floor).
  const posted = (ev.posters.get(c.slug) || []).filter((r) => its(r.domain));
  if (posted.length) {
    const threads = Math.max(...posted.map((r) => r.threads));
    const people = posted.reduce((n, r) => n + r.people, 0);
    out.push({
      kind: 'posters',
      weight: postersWeight(threads, people),
      n: threads,
      people,
      text: `${plural(people, 'person', 'people')} from ${named(posted.map((r) => r.domain))}, posted in ${plural(threads, 'thread')} of the customer's`,
      of: posted.map((r) => r.domain),
    });
  }
  // The customer's people, from its usual mail domain, post in the partner's threads.
  const home = ctx.usual.get(c.slug);
  const guest = home && !its(home)
    && (ev.posters.get(p.slug) || []).find((r) => r.domain === home);
  if (guest) {
    const { threads, people } = guest;
    out.push({
      kind: 'guests',
      weight: threads >= 3 || people >= 2 ? 2 : 1,
      n: threads,
      people,
      text: `${plural(people, 'person', 'people')} from ${home}, the customer's usual mail domain, posted in ${plural(threads, 'thread')} of the partner's`,
      of: [home],
    });
  }
  // The partner's people are in the customer's channels.
  const inChannels = [...(ev.members.get(c.slug) || new Map())].filter(([d]) => its(d));
  const members = inChannels.reduce((n, [, k]) => n + k, 0);
  if (members) {
    out.push({
      kind: 'members',
      weight: membersWeight(members),
      n: members,
      text: `${plural(members, 'person', 'people')} from ${listed(inChannels.map(([d]) => d))} ${members === 1 ? 'is' : 'are'} in the customer's channels`,
      of: inChannels.map(([d]) => d),
    });
  }
  // The same GitHub or aem.live owner in the facts of both, one only a few customers have.
  const mine = ev.owners.get(c.slug) || new Map();
  const shared = [...(ev.owners.get(p.slug) || new Map()).keys()]
    .filter((o) => mine.has(o) && (ctx.ownerSpread.get(o) || 0) <= OWNER_SPREAD).sort();
  if (shared.length) {
    // An owner only this customer's threads name says more than one two of them name.
    const only = shared.some((o) => (ctx.ownerSpread.get(o) || 0) <= 1);
    out.push({
      kind: 'owners',
      weight: (shared.length >= 2 ? 0.5 : 0) + (only ? 2.5 : 1.5),
      n: shared.length,
      text: `threads of both name the site owner${shared.length === 1 ? '' : 's'} ${listed(shared)}`,
      of: shared,
    });
  }
  // Specific facts (src/factweights.js: an AEM environment, a pull request, a site few others'
  // threads name) that the threads of both name; and those of the customer's threads that another
  // customer's threads name too, where the partner's people posted in both. Its own, they say
  // nothing of whose it is: a hint beside the others (`NOT_ALONE`).
  const mineFacts = (ev.facts && ev.facts.get(c.slug)) || new Map();
  const counted = new Set(shared);
  const byOwner = (x) => counted.has(ownerOf(KEY_OF[x.field] || x.field, x.value));
  const inBoth = [...((ev.facts && ev.facts.get(p.slug)) || new Map())]
    .filter(([k, x]) => mineFacts.has(k) && !byOwner(x));
  const brought = (ctx.postedFacts && ctx.postedFacts.get(keyOf(c.slug, p.slug))) || new Map();
  const carried = [...brought]
    .filter(([k, x]) => !inBoth.some(([b]) => b === k) && !byOwner(x));
  if (inBoth.length || carried.length) {
    const all = [...inBoth, ...carried];
    const sure = combined(all.map(([, x]) => x.w));
    const others = new Set(carried.flatMap(([, x]) => x.others));
    const values = (list) => listed(list.map(([, x]) => `${x.field} ${x.value}`));
    // Of those both name, the values no other customer's or partner's threads do: theirs alone.
    const typeOf = ctx.typeOf || (() => 'customer');
    const only = inBoth.filter(([, x]) => x.orgs && [...x.orgs]
      .every((o) => o === c.slug || o === p.slug || !['customer', 'partner'].includes(typeOf(o))));
    out.push({
      kind: 'facts',
      weight: all.length >= 2 || sure >= 0.9 ? 1.5 : 1,
      n: all.length,
      fields: [...new Set(all.map(([, x]) => x.field))].sort(),
      carried: carried.length,
      only: only.length,
      keys: all.map(([k]) => k).sort(),
      text: [
        inBoth.length ? `threads of both name ${plural(inBoth.length, 'specific fact')} few others' do (${values(inBoth)})` : null,
        carried.length ? `${plural(carried.length, 'specific fact')} of the customer's threads ${carried.length === 1 ? 'is' : 'are'} in the threads of ${plural(others.size, 'other customer')} too, where the partner's people posted in both (${values(carried)})` : null,
      ].filter(Boolean).join('; '),
    });
  }
  // The partner's knowledge base names the customer's sites, or the customer.
  const entries = ev.kb.get(p.slug) || [];
  if (entries.length) {
    const owners = [...mine.keys()].filter((o) => (ctx.ownerSpread.get(o) || 0) <= OWNER_SPREAD
      && o.length >= 3);
    const names = namesOf(c);
    // An entry about the customer: `sites/<slug>-….md`, `projects/<slug>.md`.
    const lead = (e) => {
      const m = e.path.match(/^(?:sites|customers?|projects)\/([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/);
      return Boolean(m) && c.slug.length >= 4 && `${m[1]}-`.startsWith(`${c.slug}-`);
    };
    // An owner in an entry's path, title or aliases, or as an owner in its text (`<owner>/<repo>`,
    // `--<owner>.aem.live`); a name in its path, title or aliases.
    const naming = entries.filter((e) => lead(e) || owners.some((o) => hasWord(e.head, o)
      || new RegExp(`(^|[^a-z0-9-])${escape(o)}/[a-z0-9]|--${escape(o)}\\.(aem|hlx)\\.`).test(e.body))
      || names.some((n) => hasWord(e.head, n)));
    if (naming.length) {
      // An entry of its own about the customer: `sites/<owner>.md`, `projects/<customer>.md`.
      const slugged = [...owners, ...names].map((t) => t.replace(/[^a-z0-9]+/g, '-'));
      const entry = naming.some((e) => lead(e) || (/^(sites|customers?|projects)\//.test(e.path)
        && slugged.some((t) => hasWord(e.path, t))));
      out.push({
        kind: 'kb',
        weight: entry ? 3 : 2,
        n: naming.length,
        text: `${plural(naming.length, 'entry', 'entries')} of the partner's knowledge base name${naming.length === 1 ? 's' : ''} the customer or its sites (${listed(naming.map((e) => e.path))})`,
        of: naming.map((e) => e.path),
      });
    }
  }
  // Channels of both with the same Slack Connect or Teams team, one few orgs share.
  const placesOf = (o) => new Set((o.channels || []).flatMap((x) => x.places || [])
    .filter((x) => !x.startsWith('portal:')));
  const pc = placesOf(c);
  const common = [...placesOf(p)]
    .filter((x) => pc.has(x) && (ctx.places.get(x) || 2) <= PLACE_SPREAD);
  if (common.length) {
    const others = Math.min(...common.map((x) => ctx.places.get(x) || 2)) - 2;
    const teams = common.some((x) => x.startsWith('teams:'));
    out.push({
      kind: 'place',
      weight: others > 2 ? 1 : 2,
      n: common.length,
      text: `channels of both are with the same ${teams ? 'Teams team' : 'Slack Connect team'}${others > 0 ? `, as are channels of ${plural(others, 'other org')}` : ''}`,
      of: common,
    });
  }
  // A channel named for both: `<partner>-<customer>`.
  const pn = [...new Set([p.slug, compact(p.name)].filter((x) => x && x.length >= 3))];
  const cn = [...new Set([c.slug, compact(c.name)].filter((x) => x && x.length >= 3))];
  const both = [...(p.channels || []), ...(c.channels || [])].filter((x) => {
    const n = parts(x.name || x.label);
    return pn.some((s) => n.includes(`-${s}-`)) && cn.some((s) => n.includes(`-${s}-`));
  }).map((x) => x.label);
  if (both.length) {
    out.push({
      kind: 'channel',
      weight: 3,
      n: both.length,
      text: `${both.length === 1 ? 'a channel is' : `${both.length} channels are`} named for both (${listed(both)})`,
      of: both,
    });
  }
  return out;
}

const scoreOf = (signals) => signals.reduce((n, s) => n + s.weight, 0);

/**
 * Signals that make no candidate alone, however much they weigh: a knowledge-base entry that
 * names a customer, a Slack Connect or Teams team both have (Clef found most such pairs unlikely),
 * the specific facts both name (a hint: a value two orgs share is no proof of who works for whom).
 */
const NOT_ALONE = new Set(['kb', 'place', 'facts']);
const enough = (signals) => scoreOf(signals) >= CANDIDATE
  && !(signals.length === 1 && NOT_ALONE.has(signals[0].kind));
/**
 * A hint, and no more: nothing pairs the two but specific facts their threads name, some of them
 * named by no other customer's or partner's threads (a site, an environment of theirs alone). It
 * is a candidate the admin team is asked about (`partnerWants`), never Clef: a pair Clef found
 * likely would count as partners on that alone.
 */
export const hintOnly = (signals) => signals.length === 1 && signals[0].kind === 'facts'
  && signals[0].only > 0;

/**
 * The pairs of a customer and a partner whose signals add up to `CANDIDATE`, and are more than a
 * `NOT_ALONE` signal, or are a hint (`hintOnly`, `hint`), strongest first: `[{ customer, partner,
 * signals, score, hint }]`. `f` is the duplicates' facts, `ev` the evidence, `ctx` `contextOf`'s
 * (of `f.orgs` and `ev` when none).
 */
export function partnerCandidates(f, ev, ctx = contextOf(f.orgs, ev)) {
  const all = [...f.orgs.values()];
  const partners = all.filter((o) => o.type === 'partner');
  const customers = all.filter((o) => o.type === 'customer');
  const out = [];
  for (const p of partners) {
    for (const c of customers) {
      const signals = partnerSignals(c, p, ev, ctx);
      const hint = !enough(signals) && hintOnly(signals);
      if (enough(signals) || hint) {
        out.push({
          customer: c.slug, partner: p.slug, signals, score: scoreOf(signals), hint,
        });
      }
    }
  }
  return out.sort((x, y) => y.score - x.score || x.customer.localeCompare(y.customer)
    || x.partner.localeCompare(y.partner));
}

// ---- Clef ------------------------------------------------------------------------------------

const INTRO = 'An ops inbox at Adobe files Slack, Teams and Discord channels under organizations:'
  + ' customers, partners, vendors, or Adobe itself. A partner is an agency or system integrator'
  + ' that builds, runs or supports websites and projects with Adobe for several customers, in'
  + ' its own channels and in the customers\'. A channel name is usually'
  + ' <product>-<organization> (aem-acme), sometimes <partner>-<customer>. Below are a customer C'
  + ' and a partner P, with what the inbox found that they share.';
export const QUESTION = 'Does partner P work for customer C: is P an agency, system integrator'
  + ' or other partner on C\'s websites or projects, rather than the two sharing these things by'
  + ' chance?';

/** A count as Clef is told it: one, a few, many. It is asked again when that changes. */
const about = (n) => {
  if (n <= 1) {
    return 'one';
  }
  return n < 10 ? 'a few' : 'many';
};

/** A signal as Clef is told it, without what grows with every thread. */
function said(s) {
  switch (s.kind) {
    case 'posters': return `${about(s.people)} of P's people posted in ${about(s.n)} of C's threads`;
    case 'guests': return `${about(s.people)} of C's people posted in ${about(s.n)} of P's threads`;
    case 'members': return `${about(s.n)} of P's people ${s.n === 1 ? 'is' : 'are'} in C's channels`;
    case 'facts': return `${about(s.n)} of the same specific facts (${(s.fields || []).join(', ')}) in`
      + ` threads of C's and ${s.carried ? 'of P\'s or of another customer\'s where P\'s people posted in both' : 'P\'s'}`;
    default: return s.text.replace(/\bthe customer\b/g, 'C').replace(/\bthe partner\b/g, 'P');
  }
}

/** An org as Clef is told about it. */
function describeOrg(letter, o, domain) {
  const bits = [`slug ${o.slug}`];
  if (o.name) {
    bits.push(`display name "${o.name}"`);
  }
  bits.push(o.type);
  const shown = (o.channels || []).slice(0, SHOWN_CHANNELS).map((c) => `${c.label} (${platformName(c.source)})`);
  const more = o.channels.length > SHOWN_CHANNELS ? ` and ${o.channels.length - SHOWN_CHANNELS} more` : '';
  const chans = shown.length ? ` Channels: ${shown.join(', ')}${more}.` : ' No channels.';
  const mail = domain ? ` Its people write from ${domain}.` : '';
  return `${letter}: ${bits.join(', ')}.${chans}${mail}`;
}

/**
 * C's other partners as Clef is told them: `others`, `[{ slug, name, signals, until }]`, those
 * the admin team confirmed (not Clef's likely ones, whose verdicts would move each other's), each
 * with how many of its people post in C's threads, and a former one until when. One of a few
 * posts beside a partner of many does other work, or none, rather than build the site.
 */
function othersOf(others) {
  if (!others.length) {
    return '';
  }
  const one = (o) => {
    const posted = (o.signals || []).find((s) => s.kind === 'posters');
    const what = posted
      ? `${about(posted.people)} of its people posted in ${about(posted.n)} of C's threads`
      : 'none of its people posted in C\'s threads';
    // A former partner, by the month it ended: a day more is no news.
    const until = o.until ? `, until ${o.until.slice(0, 7)}` : '';
    return `${o.name ? `"${o.name}"` : o.slug} (${what}${until})`;
  };
  return `\nC's partners the admin team confirmed: ${others.map(one).join('; ')}.`;
}

/** What Clef is shown of a pair, with C's other partners the admin team confirmed (`othersOf`). */
export function pairState(c, p, signals, ctx, others = []) {
  const shared = signals.length ? `\nFound: ${signals.map(said).join('; ')}.` : '';
  const mail = (ctx.partnerMail.get(p.slug) || []).join(', ') || ctx.usual.get(p.slug);
  return `${INTRO}\n${describeOrg('C', c, ctx.usual.get(c.slug))}\n${describeOrg('P', p, mail)}${shared}${othersOf(others)}`;
}

/** Each customer's partners the admin team confirmed, from rows of `org_partners`, by customer. */
function confirmedPartners(kept, orgs) {
  const by = new Map();
  for (const r of kept) {
    if (r.confirmed_at && !r.dismissed_at && orgs.has(r.customer) && orgs.has(r.partner)) {
      let signals = [];
      try {
        signals = JSON.parse(r.signals || '[]');
      } catch {
        // none
      }
      const o = orgs.get(r.partner);
      const list = by.get(r.customer) || [];
      by.set(r.customer, [...list, {
        slug: r.partner, name: o.name || null, signals, until: r.until || null,
      }]);
    }
  }
  for (const list of by.values()) {
    list.sort((a, b) => a.slug.localeCompare(b.slug));
  }
  return by;
}

async function fingerprintOf(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d).slice(0, 12)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Clef's probability for one `noul` question `name` (`instructions`) on `state`, or null. */
async function askNoul(env, state, name, instructions, wait = ASK_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), wait);
  });
  try {
    const res = await Promise.race([env.AI.run(CLEF, {
      model: CLEF_MODEL, state, questions: { [name]: { type: 'noul', instructions } },
    }), timeout]);
    // A timeout answers null, and Number(null) is 0: only a number Clef gave is a verdict.
    const p = res && res.answers && res.answers[name] && res.answers[name].noul;
    return typeof p === 'number' && Number.isFinite(p) ? p : null;
  } catch (e) {
    console.log(JSON.stringify({ route: 'orgpartners', clef: 'failed', error: String(e && e.message) }));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Clef's probability that the partner of `state` works for its customer, or null. */
async function askPair(env, state, wait = ASK_TIMEOUT_MS) {
  return askNoul(env, state, 'works', QUESTION, wait);
}

/** Runs `fn` on each of `items`, `n` at a time. */
async function pool(items, n, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => {
    while (queue.length) {
      // eslint-disable-next-line no-await-in-loop
      await fn(queue.shift());
    }
  }));
}

// ---- what their messages say ----------------------------------------------------------------

/** What a signal found (`of`), or none. */
const foundBy = (signals, kind) => ((signals || []).find((s) => s.kind === kind) || {}).of || [];
/** The names a message may call an org by: its display name, and its slug. */
const callable = (o) => [o.name, o.slug].filter(Boolean);

/**
 * The messages behind a pair's signals (`signals`, `partnerSignals`'s, of `c` and `p`, `ctx`
 * `contextOf`'s): the partner's people in the customer's threads (`posters`), the customer's in the
 * partner's (`guests`), the customer named in the partner's threads (`customer`) and the partner
 * in the customer's (`partner`). Each a list of messages (src/requestevidence.js).
 */
async function pairMessages(env, c, p, signals, ctx, { limit } = {}) {
  const domains = [...new Set([...foundBy(signals, 'posters'), ...(ctx.partnerMail.get(p.slug) || [])])];
  const home = ctx.usual.get(c.slug);
  const homeIsTheirs = home && domainPartner(ctx.partnerOf, home) === p.slug;
  const [posters, guests, customer, partner] = await Promise.all([
    postedFrom(env, { orgs: [c.slug], domains, limit }),
    home && !homeIsTheirs ? postedFrom(env, { orgs: [p.slug], domains: [home], limit }) : [],
    namedIn(env, { orgs: [p.slug], names: callable(c), limit }),
    namedIn(env, { orgs: [c.slug], names: callable(p), limit }),
  ]);
  return {
    posters, guests, customer, partner, domains, home,
  };
}

/**
 * What Clef is shown of the pair's messages beside the signals (`withQuotes`): short quotes of
 * the messages behind them, without who wrote them (src/requestevidence.js `quoteLines`). None
 * when they cannot be read: the verdict is asked on the signals alone then.
 */
export async function pairQuotes(env, c, p, signals, ctx) {
  try {
    const m = await pairMessages(env, c, p, signals, ctx, { limit: 60 });
    const its = (email) => Boolean(email) && domainPartner(ctx.partnerOf, String(email).split('@')[1]) === p.slug;
    const who = (x) => {
      if (x.staff) {
        return 'Adobe staff';
      }
      return its(x.email) ? 'one of P\'s people' : 'someone outside Adobe';
    };
    return quoteLines([
      { where: 'a thread of C', who: () => 'one of P\'s people', messages: m.posters },
      { where: 'a thread of P', who, messages: m.customer },
      { where: 'a thread of C', who, messages: m.partner.filter((x) => !its(x.email)) },
      { where: 'a thread of P', who: () => 'one of C\'s people', messages: m.guests },
    ]);
  } catch (e) {
    console.log(JSON.stringify({ route: 'orgpartners', quotes: 'failed', error: String(e && e.message) }));
    return [];
  }
}

/**
 * What links customer `customer` and partner `partner`, as the admin team's request of the pair
 * shows it (src/requestthreads.js): `{ sections, people }` of src/requestevidence.js, the threads
 * behind each signal and the messages in them, the partner's knowledge-base entries that name the
 * customer, the channels; and who at Adobe worked those threads. Null when either org is gone.
 */
export async function partnerEvidence(env, customer, partner, {
  names = true, people: who = true,
} = {}) {
  const [[f, ev], merges] = await Promise.all([
    gathered(env),
    rows(env, 'SELECT slug FROM org_merges'),
  ]);
  const merged = new Set(merges.map((r) => r.slug));
  const orgs = new Map([...f.orgs].filter(([slug]) => !merged.has(slug)));
  const c = orgs.get(customer);
  const p = orgs.get(partner);
  if (!c || !p) {
    return null;
  }
  const mail = await partnerMailDomains(env, orgs);
  const ctx = contextOf(orgs, ev, mail.found ? mail.domains : null);
  const signals = partnerSignals(c, p, ev, ctx);
  const owners = foundBy(signals, 'owners');
  const [m, owned] = await Promise.all([
    pairMessages(env, c, p, signals, ctx),
    factThreads(env, {
      orgs: [c.slug, p.slug],
      fields: ['site', 'repo', 'url'],
      like: owners,
      match: (field, value) => owners.includes(ownerOf(field, value)),
    }),
  ]);
  const C = md(c.name || c.slug);
  const P = md(p.name || p.slug);
  const its = (email) => Boolean(email) && domainPartner(ctx.partnerOf, String(email).split('@')[1]) === p.slug;
  const sections = [
    threadSection(`${P}'s people in ${C}'s threads${names && m.domains.length ? ` (${md(m.domains.join(', '))})` : ''}`, byThread(m.posters)),
    threadSection(`${C} named in ${P}'s threads`, byThread(m.customer)),
    threadSection(`${P} named in ${C}'s threads`, byThread(m.partner.filter((x) => !its(x.email)))),
    threadSection(`${C}'s people in ${P}'s threads${names && m.home ? ` (${md(m.home)})` : ''}`, byThread(m.guests)),
    threadSection('Threads that name the site owners of both', byThread(owned), {
      note: (x) => (names && x.thread.fact ? `names \`${String(x.thread.fact.value).replace(/`/g, '')}\`` : null),
    }),
  ];
  if (!names) {
    return { sections, people: [] };
  }
  const kb = foundBy(signals, 'kb');
  if (kb.length) {
    sections.push({
      head: `${P}'s knowledge base names ${C} or its sites`,
      items: kb.slice(0, 5).map((path) => ({
        text: path,
        href: adminHref({
          tab: 'orgs', sel: p.slug, section: 'kb', path,
        }),
      })),
      more: Math.max(0, kb.length - 5),
      threads: [],
    });
  }
  const places = new Set(foundBy(signals, 'place'));
  const together = [...c.channels, ...p.channels]
    .filter((x) => (x.places || []).some((y) => places.has(y)));
  const named = new Set(foundBy(signals, 'channel'));
  const channels = [
    ...together.map((x) => ({ text: x.label, note: `with the same ${(x.places || []).some((y) => places.has(y) && y.startsWith('teams:')) ? 'Teams team' : 'Slack Connect team'}` })),
    ...[...c.channels, ...p.channels].filter((x) => named.has(x.label))
      .map((x) => ({ text: x.label, note: 'named for both' })),
  ];
  if (channels.length) {
    sections.push({
      head: 'Channels', items: channels.slice(0, 5), more: Math.max(0, channels.length - 5), threads: [],
    });
  }
  const people = who ? await whoCouldKnow(env, threadsOf({ sections })) : [];
  return { sections, people };
}

/** An item of the evidence's lists as the pair's page shows it: a thread `seen` only if `seen`. */
function itemOf(x) {
  if (!x.thread) {
    return { text: x.text, href: x.href || null, note: x.note || null };
  }
  const t = x.thread;
  const m = x.message;
  const where = {
    org: t.org, team: t.team, source: t.source, channel: channelText(t), at: m.at, n: x.n,
  };
  if (!x.seen) {
    // Not theirs to read: whose, where and when only.
    return { ...where, seen: false };
  }
  return {
    ...where,
    seen: true,
    thread: t.thread,
    title: t.title ? String(t.title).replace(/\s+/g, ' ').trim().slice(0, 120) : null,
    href: messageHref(m),
    permalink: m.permalink && /^https:\/\//.test(m.permalink) ? m.permalink : null,
    author: m.author || null,
    staff: Boolean(m.staff),
    preview: m.preview ? String(m.preview).replace(/\s+/g, ' ').trim() : null,
    note: x.note || null,
  };
}

/**
 * GET /api/admin/org-partners/evidence?pair=<customer>:<partner>: the threads behind a pair's
 * signals, as its page lists them under "Why" (`partnerEvidence`, the same lists the admin
 * team's request of the pair shows): `{ sections: [{ head, items, more }], people }`, each item a
 * thread (`itemOf`) or, for the admin team, a knowledge-base entry or a channel. A thread the
 * viewer may not see (src/requestevidence.js `markSeen`) is named by its org, team, channel and
 * day only. Anyone on an ops team reads it as they read the pair (`orgPartners`), without what
 * names mail domains, site owners, entries or channels, and whoever could know is found in the
 * threads they may see only.
 */
export async function pairThreads(env, me, { pair = '' } = {}) {
  const admin = isAdmin(me);
  if (!admin && !(me && (me.teams || []).length)) {
    return json({ error: 'for the people on an ops team' }, 403);
  }
  const [customer, partner] = String(pair || '').split(':');
  if (!customer || !partner) {
    return json({ error: 'open one pair with ?pair=<customer>:<partner>' }, 400);
  }
  const ev = await partnerEvidence(env, customer, partner, { names: admin, people: admin });
  if (!ev) {
    return json({ error: 'no such pair of orgs (one may be merged)' }, 404);
  }
  await markSeen(env, me, ev);
  let { people } = ev;
  if (!admin) {
    const seen = ev.sections.flatMap((x) => x.items).filter((x) => x.seen)
      .map((x) => x.thread.thread);
    people = await whoCouldKnow(env, seen);
  }
  return json({
    sections: ev.sections.filter((x) => x.items.length).map((x) => ({
      head: x.head, items: x.items.map(itemOf), more: x.more,
    })),
    // Whoever reads it is no one to ask.
    people: people.filter((p) => !me || p.id !== me.id).slice(0, PEOPLE),
  });
}

// ---- the pairs kept --------------------------------------------------------------------------

/** A row of `org_partners` as the lists give it. */
function pairOf(r, c = null) {
  let signals = c ? c.signals : [];
  if (!c) {
    try {
      signals = JSON.parse(r.signals || '[]');
    } catch {
      signals = [];
    }
  }
  return {
    customer: r ? r.customer : c.customer,
    partner: r ? r.partner : c.partner,
    signals,
    score: c ? c.score : (r.score || 0),
    p: r && r.p !== null && r.p !== undefined ? r.p : null,
    checked: (r && r.checked_at) || null,
    stale: false,
    candidate: Boolean(c),
    hint: Boolean(c && c.hint),
    confirmed: r && r.confirmed_at ? { by: r.confirmed_by, at: r.confirmed_at } : null,
    dismissed: r && r.dismissed_at ? { by: r.dismissed_by, at: r.dismissed_at } : null,
    // The admin team's dates, and when its people posted in the customer's threads.
    since: (r && r.since) || null,
    until: (r && r.until) || null,
    ended: r && r.ended_at ? { by: r.ended_by, at: r.ended_at } : null,
    first: (r && r.first_at) || null,
    last: (r && r.last_at) || null,
    // Quiet since its last sign (`quietOf`); a thread's agent that saw the two still working
    // together (`seen`); Clef's word that the partnership ended, given while it was quiet since
    // `endedFor` (`endedP`).
    quiet: (r && r.quiet_since) || null,
    seen: r && r.seen_at ? { by: r.seen_by, at: r.seen_at } : null,
    endedP: r && r.ended_p !== null && r.ended_p !== undefined ? r.ended_p : null,
    endedFor: (r && r.ended_fingerprint) || null,
    endedChecked: (r && r.ended_checked_at) || null,
  };
}

const decided = (r) => Boolean(r && (r.confirmed_at || r.dismissed_at));

/** The day a thread's agent last saw the pair working together (`x.seen`, a time or `{ at }`). */
const seenDay = (x) => {
  const at = x && x.seen && (typeof x.seen === 'string' ? x.seen : x.seen.at);
  return at ? String(at).slice(0, 10) : null;
};

/**
 * How a pair stands, as the thread agents, the MCP server and the pages are told it: `{ status,
 * p, until }`. `status` is the admin team's word, `confirmed` (a partner of now), `former`
 * (confirmed and ended, until `until`) or `dismissed` (not partners); else Clef's on a pair
 * nobody decided: `sure` (`p` above `UNSURE_HIGH`), `likely` (from `LIKELY`, linked), `unsure` (in
 * the band below `LIKELY`, not linked), `unlikely`, or `unknown` (Clef has not said); `none`
 * where the inbox has no such pair. Over `confirmed`, `sure` and `likely`: `quiet`, a partner of
 * now whose people have not posted in the customer's threads since `quiet` (a day; `quietOf`),
 * which is no end (`confirmed` says whether the admin team confirmed it). `x` has the pair's
 * `confirmed`, `dismissed` (truthy for a decision), `until`, `p` and `quiet`, or is null.
 */
export function standingOf(x) {
  if (!x) {
    return { status: 'none', p: null, until: null };
  }
  const p = x.p ?? null;
  let status = 'unlikely';
  if (x.dismissed) {
    status = 'dismissed';
  } else if (x.confirmed && x.until) {
    status = 'former';
  } else if (x.quiet && (x.confirmed || (p !== null && p >= LIKELY))) {
    return {
      status: 'quiet',
      p,
      until: null,
      quiet: x.quiet,
      confirmed: Boolean(x.confirmed),
      ...(seenDay(x) ? { seen: seenDay(x) } : {}),
    };
  } else if (x.confirmed) {
    status = 'confirmed';
  } else if (p === null) {
    status = 'unknown';
  } else if (p > UNSURE_HIGH) {
    status = 'sure';
  } else if (p >= LIKELY) {
    status = 'likely';
  } else if (p >= UNSURE_LOW) {
    status = 'unsure';
  }
  return {
    status,
    p,
    until: (status === 'former' && x.until) || null,
    ...(seenDay(x) && ['confirmed', 'sure', 'likely'].includes(status) ? { seen: seenDay(x) } : {}),
  };
}

/** A pair's standing in words, without when it was seen at work (`standingWords`). */
function standingSaid(s) {
  const pc = s.p === null || s.p === undefined ? '' : ` (${pctOf(s.p)})`;
  switch (s.status) {
    case 'confirmed': return 'confirmed by the admin team';
    case 'former': return `a former partner, until ${s.until}, as the admin team said`;
    case 'dismissed': return 'not partners, as the admin team said';
    case 'sure': return `not decided; Clef is sure${pc}, so it counts as a partner`;
    case 'likely': return `not decided; likely, says Clef${pc}, though it is unsure`;
    case 'unsure': return `not decided and not linked; Clef is unsure${pc}`;
    case 'unlikely': return `not linked; unlikely, says Clef${pc}`;
    case 'unknown': return 'not decided, and Clef has not said yet';
    case 'quiet': return `${s.confirmed ? 'confirmed by the admin team' : `not decided; a partner as Clef says${pc}`}, but quiet: none of its people posted in the customer's threads since ${s.quiet}, which is no end`;
    default: return 'not linked: the inbox found nothing else that pairs them';
  }
}

/**
 * A pair's standing (`standingOf`) in words, as a thread agent is told it, with the day a thread's
 * agent last saw them working together (`seen`).
 */
export function standingWords(s) {
  const words = standingSaid(s);
  return s.seen ? `${words}; a thread's agent saw them working together on ${s.seen}` : words;
}

/**
 * How each of `pairs` (`[{ customer, partner }]`) stands (`standingOf`), from `org_partners`:
 * `Map<customer\npartner, standing>`.
 */
export async function pairStandings(env, pairs) {
  const list = pairs.filter((x) => x && x.customer && x.partner);
  if (!list.length) {
    return new Map();
  }
  const found = await rows(env, `SELECT x.customer, x.partner, x.confirmed_at, x.dismissed_at, x.until, x.p,
      x.quiet_since, x.seen_at
    FROM org_partners x JOIN (SELECT json_extract(value, '$[0]') AS c, json_extract(value, '$[1]') AS p
      FROM json_each(?1)) j ON x.customer = j.c AND x.partner = j.p`, JSON.stringify(list.map((x) => [x.customer, x.partner])));
  const by = new Map(found.map((r) => [keyOf(r.customer, r.partner), r]));
  return new Map(list.map((x) => {
    const r = by.get(keyOf(x.customer, x.partner));
    return [keyOf(x.customer, x.partner), standingOf(r ? {
      confirmed: r.confirmed_at,
      dismissed: r.dismissed_at,
      until: r.until,
      p: r.p,
      quiet: r.quiet_since,
      seen: r.seen_at,
    } : null)];
  }));
}

/**
 * Why Clef takes back its open requests that it no longer asks for (src/partnerrequests.js
 * `clefRequests`), by `customer\npartner\naction`: a `link` of a pair nobody decided that it is
 * sure of now, or finds unlikely; an `end` of a quiet pair it does not judge ended (`ENDED_P`), or
 * of one no longer quiet.
 */
function takenBack(pairs) {
  const why = new Map();
  for (const x of pairs) {
    const key = keyOf(x.customer, x.partner);
    if (!x.confirmed && !x.dismissed && x.p !== null && x.p !== undefined) {
      if (x.p > UNSURE_HIGH) {
        why.set(`${key}\nlink`, `Clef is sure of it, ${pctOf(x.p)}: it counts as a partner without a decision`);
      } else if (x.p < UNSURE_LOW) {
        why.set(`${key}\nlink`, `Clef finds it unlikely now, ${pctOf(x.p)}`);
      }
    }
    if (!x.dismissed && !x.until) {
      const judged = x.endedFor === x.quiet && x.endedP !== null ? `, ${pctOf(x.endedP)} that it ended` : '';
      const reason = x.quiet
        ? `Clef does not judge it ended${judged}: its people are only quiet since ${x.quiet}`
        : 'Its people are not quiet any more, or a thread showed them still working together';
      why.set(`${key}\nend`, reason);
      why.set(`${key}\nreview`, reason);
    }
  }
  return why;
}

/** A confirmed pair whose people posted nothing in the customer's threads for this long ended… */
export const LAPSED_DAYS = 90;
/** …while the customer's threads went on for at least this long after their last post. */
export const GOING_ON_DAYS = 30;
/** An ended pair whose people post this long after its end works for the customer again. */
export const AGAIN_DAYS = 14;
const DAY = 24 * 3600 * 1000;
const dayOf = (iso) => String(iso || '').slice(0, 10);
/** An `until` (a day or a month) as the last moment it covers. */
const endOf = (until) => Date.parse(until.length === 7 ? `${until}-28T23:59:59Z` : `${until}T23:59:59Z`);
/**
 * The last sign of the partner working for the customer (ms): its people's last post in the
 * customer's threads, or a thread's agent that saw them still working together (`seen`), the later.
 */
function lastSign(x) {
  return Math.max(Date.parse(x.last || '') || 0, Date.parse((x.seen && x.seen.at) || '') || 0);
}

/**
 * Whether the partner's people stopped posting in the customer's threads (`x.last`, the pair's
 * span) for `LAPSED_DAYS` while the customer's went on for `GOING_ON_DAYS` after, at `now` (ms).
 */
function lapsed(x, orgs, now) {
  const latest = Date.parse((orgs.get(x.customer) || {}).latest || '') || 0;
  const last = lastSign(x);
  return Boolean(last) && now - last > LAPSED_DAYS * DAY && latest - last > GOING_ON_DAYS * DAY;
}

/** Whether a pair counts as partners now: confirmed and not ended, or likely and not decided. */
const partnersNow = (x) => !x.dismissed && (x.confirmed
  ? !x.until : x.p !== null && x.p !== undefined && x.p >= LIKELY);

/**
 * Since when a pair is quiet (a day), or null: partners now (`partnersNow`) whose last sign
 * (`lastSign`) is `LAPSED_DAYS` old while the customer's threads went on (`lapsed`). Quiet is no
 * end: Clef asks to end it only when it judges it ended (`ENDED_P`), and a thread's agent that sees
 * the two still working together makes it not quiet (src/partnerrequests.js `markActive`).
 */
export function quietOf(x, orgs, now) {
  return partnersNow(x) && lapsed(x, orgs, now) ? dayOf(new Date(lastSign(x)).toISOString()) : null;
}

/** From this probability on, Clef judges a quiet partnership ended, and asks to end it. */
export const ENDED_P = 0.8;
/** Clef judges a quiet pair again after this long, or once it is quiet since another day. */
export const ENDED_RECHECK_DAYS = 7;
/** Quiet pairs Clef judges per sync. */
const ASK_ENDED = 4;
/** Of the partner's last posts, and of the customer's latest threads, how many Clef is shown. */
const ENDED_POSTS = 3;
const ENDED_THREADS = 6;

export const ENDED_QUESTION = 'Has partner P stopped working for customer C? Answer yes only where'
  + ' what is shown says it ended: another agency or partner took over, C or Adobe runs the site'
  + ' now, the project was finished or cancelled, P said goodbye. P\'s people only being quiet, or'
  + ' C\'s threads being about other things, is no end.';

/** Whether Clef judged the quiet pair ended, on what it is quiet since now. */
const judgedEnded = (x) => Boolean(x.quiet) && x.endedFor === x.quiet && x.endedP !== null
  && x.endedP >= ENDED_P;

/** Whether Clef is to judge the quiet pair (again): not on this quiet, or long ago. */
const toJudge = (x, now) => Boolean(x.quiet) && (x.confirmed || (x.p !== null && x.p > UNSURE_HIGH))
  && (x.endedFor !== x.quiet || !x.endedChecked
    || now - Date.parse(x.endedChecked) > ENDED_RECHECK_DAYS * DAY);

const clip = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * What Clef is shown to judge whether quiet partner `p` stopped working for customer `c`: both
 * orgs, the pair's span, the partner's last posts in the customer's threads, and the customer's
 * latest threads with their last messages (where someone may say another agency took over).
 */
async function endedState(env, c, p, x, ctx) {
  const last = x.last || new Date(lastSign(x)).toISOString();
  const from = new Date((Date.parse(last) || 0) - 60 * DAY).toISOString();
  const [posts, latest] = await Promise.all([
    rows(env, `SELECT m.thread, m.id, m.at, t.path, COALESCE(l.title, t.title) AS title,
        LOWER(SUBSTR(i.email, INSTR(i.email, '@') + 1)) AS domain
      FROM messages m JOIN threads t ON t.thread = m.thread LEFT JOIN labels l ON l.thread = t.thread
      JOIN identities i ON i.source || ':' || i.tenant || ':' || i.user_id = +m.author_key
      WHERE t.org = ?1 AND m.staff = 0 AND m.deleted = 0 AND m.at >= ?2 AND m.at <= ?3
        AND i.email LIKE '%_@_%'
      ORDER BY m.at DESC LIMIT 400`, c.slug, from, last),
    rows(env, `SELECT t.thread, t.path, t.last_at, COALESCE(l.title, t.title) AS title
      FROM threads t LEFT JOIN labels l ON l.thread = t.thread
      WHERE t.org = ?1 ORDER BY t.last_at DESC LIMIT ?2`, c.slug, ENDED_THREADS),
  ]);
  const theirs = posts.filter((r) => domainPartner(ctx.partnerOf, r.domain) === p.slug)
    .slice(0, ENDED_POSTS);
  const read = async (path) => (env.CHANNELS && path
    ? threadMessages(env, { path }).catch(() => []) : []);
  const lastPosts = await Promise.all(theirs.map(async (r) => {
    const m = (await read(r.path)).find((y) => String(y.id) === String(r.id));
    return `- [${dayOf(r.at)}] in "${clip(r.title, 120) || 'a thread'}": ${clip(m && m.body, 400) || '(no text)'}`;
  }));
  const recent = await Promise.all(latest.map(async (r) => {
    const msgs = (await read(r.path)).filter((m) => !m.deletedAt).slice(-2);
    const lines = msgs.map((m) => `  > [${dayOf(m.at)}] ${clip(m.body, 300)}`).join('\n');
    return `- "${clip(r.title, 120) || '(untitled)'}", last ${dayOf(r.last_at)}${lines ? `\n${lines}` : ''}`;
  }));
  const until = dayOf(((ctx && c.latest) || '').toString());
  return `${INTRO}\n${describeOrg('C', c, ctx.usual.get(c.slug))}\n${describeOrg('P', p, (ctx.partnerMail.get(p.slug) || []).join(', '))}`
    + `\nP ${x.confirmed ? 'was confirmed by the admin team as' : 'is, as the inbox finds,'} a partner of C.`
    + ` P's people posted in C's threads from ${dayOf(x.first) || 'unknown'} to ${dayOf(last)}; C's threads went on until ${until || 'unknown'}.`
    + `\nP's last posts in C's threads:\n${lastPosts.join('\n') || '- none the inbox has'}`
    + `\nC's latest threads:\n${recent.join('\n') || '- none'}`;
}

/** Kinds of signal that say the two work together, not only that they share something. */
const DIRECT = new Set(['posters', 'channel']);

/**
 * Why Clef's sureness of a pair is in doubt (`x.p` above `UNSURE_HIGH`), or null, narrowly:
 * `alone`, everything found is of one kind, and not one that says they work together (the
 * partner's people posting in the customer's threads, a channel named for both): a site owner
 * both name, the partner's people among the channel's members, the customer's in the partner's
 * threads. One coincidence may make Clef sure. A pair whose people went quiet is no conflict:
 * it is `quiet` (`quietOf`), and asked to end only when Clef judges it ended (`partnerWants`).
 */
export function conflictOf(x) {
  const kinds = new Set((x.signals || []).map((g) => g.kind));
  return kinds.size === 1 && !DIRECT.has([...kinds][0]) ? { kind: 'alone' } : null;
}

/**
 * What Clef asks the admin team to decide (src/partnerrequests.js `clefRequests`), from the
 * pairs as `sync` has them, `orgs` the facts' and `fingerprints` what Clef was shown of each
 * candidate (the quiet ones as `judgeQuiet` left them). Clef asks only where it is unsure, or its
 * sureness is in doubt; the pairs it is sure of count as linked without a decision, as the likely
 * ones always did:
 *
 * - a pair nobody decided whose `p` is in the unsure band (`UNSURE_LOW` to `UNSURE_HIGH`): a
 *   partner? (`link`, on what Clef was shown);
 * - one nobody decided that Clef is sure of while its signals conflict (`conflictOf`): a partner
 *   still? (`link`, on what Clef was shown);
 * - a quiet one (`quietOf`: confirmed, or one Clef is sure of) that Clef judges ended, from its
 *   last posts and the customer's latest threads (`endedP` at least `ENDED_P`, given on this
 *   quiet): a confirmed one, one no more? (`end`, until its last sign); one nobody decided, please
 *   look (`review`: ending it would confirm it too, the admin team's decision). Quiet alone asks
 *   nothing;
 * - an ended one whose people post again: one again? (`link`);
 * - a hint (`hintOnly`: nothing pairs them but specific facts of theirs alone), which Clef is not
 *   asked about: a partner? (`link`, on the values both name).
 */
export function partnerWants(pairs, orgs, fingerprints) {
  const wants = [];
  const name = (slug) => (orgs.get(slug) && orgs.get(slug).name) || slug;
  const poss = (slug) => (/s$/i.test(name(slug)) ? `${name(slug)}'` : `${name(slug)}'s`);
  for (const x of pairs) {
    const key = keyOf(x.customer, x.partner);
    const latest = Date.parse((orgs.get(x.customer) || {}).latest || '') || 0;
    const last = Date.parse(x.last || '') || 0;
    const open = !x.confirmed && !x.dismissed && x.candidate && x.p !== null
      && fingerprints.has(key);
    const found = (x.signals || []).map((g) => g.text).join('; ');
    const doubt = open && x.p > UNSURE_HIGH ? conflictOf(x) : null;
    if (x.hint && x.candidate && !x.confirmed && !x.dismissed && fingerprints.has(key)) {
      wants.push({
        customer: x.customer,
        partner: x.partner,
        action: 'link',
        since: null,
        note: `Only the facts their threads name pair ${name(x.partner)} and ${name(x.customer)}, a hint Clef is not asked about: ${found}. Nobody at Adobe sees them as partners unless you confirm it.`,
        fingerprint: fingerprints.get(key),
      });
    } else if (open && x.p >= UNSURE_LOW && x.p <= UNSURE_HIGH) {
      wants.push({
        customer: x.customer,
        partner: x.partner,
        action: 'link',
        since: x.first ? dayOf(x.first) : null,
        note: `Clef is unsure, ${pctOf(x.p)}, that ${name(x.partner)} works for ${name(x.customer)}: ${found}.`,
        fingerprint: fingerprints.get(key),
      });
    } else if (doubt && !x.quiet) {
      wants.push({
        customer: x.customer,
        partner: x.partner,
        action: 'link',
        since: x.first ? dayOf(x.first) : null,
        note: `Clef is sure, ${pctOf(x.p)}, that ${name(x.partner)} works for ${name(x.customer)}, from one kind of evidence alone: ${found}.`,
        fingerprint: fingerprints.get(key),
      });
    } else if (!x.dismissed && !x.until && judgedEnded(x) && (x.confirmed || x.p > UNSURE_HIGH)) {
      // Confirmed, an end; one nobody decided, a review: ending it would confirm it in the same
      // step, and that is the admin team's to decide.
      const judged = `Clef judges ${pctOf(x.endedP)} that ${name(x.partner)} stopped working for ${name(x.customer)}: nobody of it posted in ${poss(x.customer)} threads since ${x.quiet}, its threads went on until ${dayOf(new Date(latest).toISOString())}, and what they say reads as an end.`;
      wants.push(x.confirmed ? {
        customer: x.customer,
        partner: x.partner,
        action: 'end',
        until: x.quiet,
        note: judged,
        fingerprint: `end:${x.quiet}`,
      } : {
        customer: x.customer,
        partner: x.partner,
        action: 'review',
        note: `${judged} Nobody confirmed it: is it a former partner, or none?`,
        fingerprint: `ended:${x.quiet}`,
      });
    } else if (x.confirmed && x.until && last && last - endOf(x.until) > AGAIN_DAYS * DAY) {
      wants.push({
        customer: x.customer,
        partner: x.partner,
        action: 'link',
        since: null,
        note: `People of ${name(x.partner)} posted in ${poss(x.customer)} threads again, last on ${dayOf(x.last)}, after it was a partner until ${x.until}.`,
        fingerprint: `again:${x.until}`,
      });
    }
  }
  return wants;
}

/**
 * Brings each pair's quiet up to now (`quietOf`, `quiet_since`, written where it changed), and has
 * Clef judge whether the quiet ones it is to judge (`toJudge`) ended, `ASK_ENDED` a sync, from
 * what `endedState` shows it: its answer is kept with the day it was quiet since
 * (`ended_fingerprint`) and when (`ended_checked_at`), and none Clef did not give.
 */
async function judgeQuiet(env, pairs, orgs, ctx, { wait = ASK_TIMEOUT_MS, judging = true } = {}) {
  const nowMs = Date.now();
  const writes = [];
  for (const x of pairs) {
    const q = orgs.has(x.customer) ? quietOf(x, orgs, nowMs) : null;
    if (q !== x.quiet) {
      writes.push(env.DB.prepare('UPDATE org_partners SET quiet_since = ? WHERE customer = ? AND partner = ?')
        .bind(q, x.customer, x.partner));
      x.quiet = q;
    }
  }
  if (writes.length) {
    await env.DB.batch(writes);
  }
  const judge = judging ? pairs.filter((x) => toJudge(x, nowMs) && orgs.has(x.customer)
    && orgs.has(x.partner)).slice(0, ASK_ENDED) : [];
  await pool(judge, ASK_PARALLEL, async (x) => {
    const state = await endedState(env, orgs.get(x.customer), orgs.get(x.partner), x, ctx);
    const p = await askNoul(env, state, 'ended', ENDED_QUESTION, wait);
    if (p === null) {
      return;
    }
    const at = new Date().toISOString();
    Object.assign(x, { endedP: p, endedFor: x.quiet, endedChecked: at });
    await env.DB.prepare(`UPDATE org_partners SET ended_p = ?, ended_fingerprint = ?, ended_checked_at = ?
      WHERE customer = ? AND partner = ?`).bind(p, x.quiet, at, x.customer, x.partner).run();
  });
}

/**
 * Brings `org_partners` up to the candidates of now: a candidate's signals and score are
 * written where they changed; Clef is asked about the candidates nobody decided whose verdict is
 * missing or was given on other signals (`fingerprint`), `ask` of them, strongest first; and the
 * rows of pairs that are no candidate any more and that nobody decided go. Returns the pairs,
 * each `pairOf`, the candidates first, and how many Clef was not asked about yet (`unchecked`).
 *
 * Without the partner domains (`partnerMailDomains` not `found`: D1 failed or was slow for the
 * isolate's first look), the partners' people would be nobody's: pairs would stop being
 * candidates, their rows pruned and their fingerprints changed, every verdict lost for a slow
 * minute. So it writes, deletes and asks nothing then, and answers the rows as they are
 * (`skipped`). `wait` is how long Clef is waited for (tests wait less).
 *
 * Every pair's span (`spanOf`: the first and last post of the partner's people in the customer's
 * threads) is written where it changed, the decided pairs' too; and then Clef files what it asks
 * the admin team to decide (`partnerWants`, src/partnerrequests.js `clefRequests`), unless
 * `requests` is false.
 *
 * `scans` is the env the facts and the evidence are read with, where that is another than `env`
 * (the cron's, `refreshPartners`). Everything else, what it decides by and writes, is `env`'s.
 */
async function sync(env, {
  fresh = false, ask = ASK_PER_LIST, wait = ASK_TIMEOUT_MS, requests = true, scans = env,
} = {}) {
  const [f, ev] = await gathered(scans, { fresh });
  // Read once the scans are done, which the cron's takes its time for (`refreshPartners`): what is
  // decided and written below goes by the decisions of now.
  const [kept, merges] = await Promise.all([
    rows(env, 'SELECT * FROM org_partners'),
    rows(env, 'SELECT slug FROM org_merges'),
  ]);
  // The facts may be from before a merge.
  const merged = new Set(merges.map((r) => r.slug));
  const orgs = new Map([...f.orgs].filter(([slug]) => !merged.has(slug)));
  const mail = await partnerMailDomains(env, orgs);
  const ctx = contextOf(orgs, ev, mail.domains);
  if (!mail.found) {
    console.error(JSON.stringify({ route: 'orgpartners', skipped: 'no partner domains' }));
    const pairs = kept.filter((r) => !merged.has(r.customer) && !merged.has(r.partner))
      .map((r) => ({ ...pairOf(r), candidate: !decided(r) }));
    return {
      pairs, unchecked: 0, orgs, ctx, ev, skipped: true,
    };
  }
  const found = partnerCandidates({ ...f, orgs }, ev, ctx);
  const keptBy = new Map(kept.map((r) => [keyOf(r.customer, r.partner), r]));
  const confirmed = confirmedPartners(kept, orgs);
  // What Clef was shown of each candidate, for the requests it files (`partnerWants`).
  const fingerprints = new Map();
  const writes = [];
  const now = new Date().toISOString();
  const pairs = [];
  const asking = [];
  for (const c of found) {
    const row = keptBy.get(keyOf(c.customer, c.partner));
    const others = (confirmed.get(c.customer) || []).filter((o) => o.slug !== c.partner);
    const state = pairState(orgs.get(c.customer), orgs.get(c.partner), c.signals, ctx, others);
    // A hint is asked of the admin team on the values both name, never of Clef.
    // eslint-disable-next-line no-await-in-loop
    const fingerprint = c.hint ? `facts:${await fingerprintOf(c.signals[0].keys.join('\n'))}`
      // eslint-disable-next-line no-await-in-loop
      : await fingerprintOf(state);
    const signals = JSON.stringify(c.signals);
    const span = spanOf(orgs.get(c.customer), orgs.get(c.partner), ev, ctx);
    const moved = !row || row.first_at !== span.first || row.last_at !== span.last;
    if (!row || row.signals !== signals || row.score !== c.score || moved) {
      writes.push(env.DB.prepare(`INSERT INTO org_partners (customer, partner, score, signals, signals_at,
          first_at, last_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (customer, partner) DO UPDATE SET score = excluded.score,
          signals = excluded.signals, signals_at = excluded.signals_at, first_at = excluded.first_at,
          last_at = excluded.last_at`)
        .bind(c.customer, c.partner, c.score, signals, now, span.first, span.last));
    }
    fingerprints.set(keyOf(c.customer, c.partner), fingerprint);
    const pair = { ...pairOf(row, c), first: span.first, last: span.last };
    if (c.hint && row && row.p !== null && !decided(row)) {
      // Clef's verdict was on what pairs them no more: a hint stands on no verdict.
      writes.push(env.DB.prepare(`UPDATE org_partners SET p = NULL, fingerprint = NULL, checked_at = NULL
        WHERE customer = ? AND partner = ? AND confirmed_at IS NULL AND dismissed_at IS NULL`)
        .bind(c.customer, c.partner));
      Object.assign(pair, { p: null, checked: null });
    }
    pair.stale = Boolean(!c.hint && row && row.p !== null && row.fingerprint !== fingerprint);
    if (!c.hint && !decided(row) && (pair.p === null || pair.stale) && env.AI
      && asking.length < ask) {
      asking.push({
        pair, state, fingerprint, c,
      });
    }
    pairs.push(pair);
  }
  const live = new Set(found.map((c) => keyOf(c.customer, c.partner)));
  const gone = kept.filter((r) => !live.has(keyOf(r.customer, r.partner)) && !decided(r));
  for (const r of gone) {
    writes.push(env.DB.prepare('DELETE FROM org_partners WHERE customer = ? AND partner = ? AND confirmed_at IS NULL AND dismissed_at IS NULL')
      .bind(r.customer, r.partner));
  }
  // The decided pairs that are no candidate now, with the signals they had, and when the
  // partner's people posted in the customer's threads now (a former partner's stop).
  for (const r of kept.filter((x) => decided(x) && !live.has(keyOf(x.customer, x.partner)))) {
    if (orgs.has(r.customer) && orgs.has(r.partner)) {
      const span = spanOf(orgs.get(r.customer), orgs.get(r.partner), ev, ctx);
      if (r.first_at !== span.first || r.last_at !== span.last) {
        writes.push(env.DB.prepare(`UPDATE org_partners SET first_at = ?, last_at = ?
          WHERE customer = ? AND partner = ?`).bind(span.first, span.last, r.customer, r.partner));
      }
      pairs.push({ ...pairOf(r), first: span.first, last: span.last });
    }
  }
  if (writes.length) {
    await env.DB.batch(writes);
  }
  await pool(asking, ASK_PARALLEL, async ({
    pair, state, fingerprint, c,
  }) => {
    // What their messages say, beside the signals: not part of the fingerprint.
    const quotes = await pairQuotes(env, orgs.get(c.customer), orgs.get(c.partner), c.signals, ctx);
    const p = await askPair(env, withQuotes(state, quotes), wait);
    if (p === null) {
      return;
    }
    Object.assign(pair, { p, checked: now, stale: false });
    await env.DB.prepare(`UPDATE org_partners SET p = ?, fingerprint = ?, checked_at = ?
      WHERE customer = ? AND partner = ?`).bind(p, fingerprint, now, c.customer, c.partner).run();
  });
  const unchecked = pairs.filter((x) => x.candidate && !x.hint && !x.confirmed && !x.dismissed
    && (x.p === null || x.stale)).length;
  await judgeQuiet(env, pairs, orgs, ctx, { wait, judging: Boolean(env.AI) });
  // What Clef asks the admin team to decide now, in its inbox; best effort, as the list is.
  if (requests) {
    const wants = partnerWants(pairs, orgs, fingerprints);
    await clefRequests(env, wants, { why: takenBack(pairs) }).catch((e) => {
      console.error(JSON.stringify({ route: 'orgpartners', requests: 'failed', error: e.message }));
    });
  }
  return {
    pairs, unchecked, orgs, ctx, ev,
  };
}

// ---- the admin team's list -------------------------------------------------------------------

/**
 * An org as the review shows it: its mail domains are its own and those of no other org's
 * partner domains (a partner's people post in a customer's channels, and are not the customer's).
 */
const shownOrg = (o, ctx) => {
  const own = (d) => [null, o.slug].includes(domainPartner(ctx.partnerOf, d));
  const domains = (o.domains || []).filter(own);
  return {
    slug: o.slug,
    name: o.name || null,
    type: o.type,
    icon: o.icon || null,
    domain: ctx.usual.get(o.slug) || domains[0] || null,
    domains: [...new Set([...(ctx.partnerMail.get(o.slug) || []), ctx.usual.get(o.slug),
      ...domains].filter(Boolean))],
    channels: o.channels.length,
    threads: o.threads,
    latest: o.latest,
    channelNames: o.channels.slice(0, SHOWN_CHANNELS).map((c) => ({
      label: c.label, source: c.source, threads: c.threads,
    })),
  };
};

/**
 * The cron finds the pairs again once the list kept is this old: every hour, as the ticks it may
 * run in are twenty minutes apart, and the one an hour on is not to miss it by a few minutes.
 */
export const PAIRS_STALE_MS = 50 * 60000;
/**
 * How old the cron's list may be for the admin team's page. Past it, the page works the list out
 * itself, every scan of it at once: so only when the cron failed for hours, not once or twice. The
 * decisions and Clef's verdicts it shows are those of now whatever its age (`storedPairs`).
 */
export const PAIRS_MAX_MS = 6 * 3600000;
/** What a pair's row says of it now, over what the kept list says (`storedPairs`). */
const ROW_KEYS = ['p', 'checked', 'confirmed', 'dismissed', 'since', 'until', 'ended', 'quiet',
  'seen', 'endedP', 'endedFor', 'endedChecked'];

/**
 * Keeps the list `sync` found (`s`) for the admin team's page (src/profilesnapshots.js, kind
 * 'partners'): the pairs, the orgs as the review shows them, how many Clef has not looked at.
 */
async function keepPairs(env, s, now = Date.now()) {
  const shown = {};
  for (const x of s.pairs) {
    for (const slug of [x.customer, x.partner]) {
      const o = s.orgs.get(slug);
      if (o && !shown[slug]) {
        shown[slug] = shownOrg(o, s.ctx);
      }
    }
  }
  await writeStored(env, 'partners', 'all', {
    at: now,
    week: '',
    inputs: '',
    numbers: {
      pairs: s.pairs, shown, unchecked: s.unchecked, skipped: Boolean(s.skipped),
    },
  });
}

/**
 * The list the cron kept (`keepPairs`), younger than PAIRS_MAX_MS, with what each pair's row says
 * now (the admin team's decisions, Clef's verdicts since) and the pairs decided since that it did
 * not have; merged orgs left out. Null without one: the list is worked out (`sync`).
 */
async function storedPairs(env, now = Date.now()) {
  const [stored, kept, merges] = await Promise.all([
    readStored(env, 'partners', 'all'),
    rows(env, 'SELECT * FROM org_partners'),
    rows(env, 'SELECT slug FROM org_merges'),
  ]);
  if (!stored || now - stored.at >= PAIRS_MAX_MS || !Array.isArray(stored.numbers.pairs)) {
    return null;
  }
  const merged = new Set(merges.map((r) => r.slug));
  const keptBy = new Map(kept.map((r) => [keyOf(r.customer, r.partner), r]));
  const inList = new Set();
  const pairs = stored.numbers.pairs
    .filter((x) => !merged.has(x.customer) && !merged.has(x.partner))
    .map((x) => {
      inList.add(keyOf(x.customer, x.partner));
      const r = keptBy.get(keyOf(x.customer, x.partner));
      if (!r) {
        return x;
      }
      const row = pairOf(r, x.candidate ? x : null);
      const out = { ...x };
      for (const k of ROW_KEYS) {
        out[k] = row[k];
      }
      // Clef looked again since: its verdict is of now.
      out.stale = Boolean(x.stale && row.checked === x.checked);
      return out;
    });
  for (const r of kept.filter((x) => decided(x) && !inList.has(keyOf(x.customer, x.partner))
    && !merged.has(x.customer) && !merged.has(x.partner))) {
    pairs.push(pairOf(r));
  }
  const unchecked = pairs.filter((x) => x.candidate && !x.hint && !x.confirmed && !x.dismissed
    && (x.p === null || x.stale)).length;
  return {
    pairs, shown: stored.numbers.shown || {}, unchecked, skipped: Boolean(stored.numbers.skipped),
  };
}

/**
 * The pairs brought up to date, and Clef asked about a few (see `sync`); `{ skipped: true }` and
 * nothing written without the partner domains. `wait` as `sync`'s. The list is kept for the admin
 * team's page (`keepPairs`), as of `now`, when the run began.
 *
 * Its scans read a copy of the database where there is one (`scanDatabase`), one at a time and
 * with a pause after each (src/d1pace.js `pacedDatabase`, whose options `pace` is): sent at once,
 * they overloaded D1 for everyone. So a run takes a minute or so. `d1` says what they cost.
 */
export async function refreshPartners(env, { wait, now = Date.now(), pace = {} } = {}) {
  const scans = pacedDatabase(await scanDatabase(env), pace);
  const s = await sync(env, { fresh: true, wait, scans: { ...env, DB: scans.db } });
  const { pairs, unchecked, skipped } = s;
  // The admin team's list shows what was found here until the next run (`storedPairs`).
  await keepPairs(env, s, now).catch((e) => console.error(JSON.stringify({
    route: 'orgpartners', kept: 'failed', error: e.message,
  })));
  if (skipped) {
    return { skipped: true };
  }
  return {
    d1: { ...scans.stats, ms: Math.round(scans.stats.ms), max: Math.round(scans.stats.max) },
    pairs: pairs.length,
    likely: pairs.filter((x) => !x.dismissed && (x.confirmed || (x.p ?? 0) >= LIKELY)).length,
    unchecked,
  };
}

/**
 * The cron's, every twenty minutes: `refreshPartners`, once the list kept is PAIRS_STALE_MS old.
 * A run that failed kept none, and one without the partner domains (`skipped`) does not count, so
 * the next tick tries again. `{ fresh }`, when it was kept, where it is young still.
 */
export async function sweepPartners(env, now = Date.now(), options = {}) {
  const at = await env.DB.prepare(`SELECT at FROM profile_snapshots WHERE kind = 'partners'
    AND slug = 'all' AND json_extract(numbers, '$.skipped') IS NOT 1`).first('at');
  if (at && now - at < PAIRS_STALE_MS) {
    return { fresh: new Date(at).toISOString() };
  }
  return refreshPartners(env, { ...options, now });
}

/** Whether a pair is a likely one: confirmed, or Clef says so and nobody dismissed it. */
const likely = (x) => Boolean(x.confirmed) || (!x.dismissed && x.p !== null && x.p >= LIKELY);

/**
 * One pair, for its page (`orgPartners` with `pair`), read and nothing more: no `sync`, which
 * works out every pair, asks Clef about many and files and withdraws Clef's requests (the cron's
 * and the admin team's list load do). The pair's signals and span are worked out from the
 * evidence the isolate keeps (`evidence`, as the list's: an owner's or a place's spread is every
 * org's), its verdict is the one kept. Clef is asked only of a candidate nobody decided that has
 * no verdict yet, this pair alone, and its row written with the verdict, as `sync` would; a stale
 * verdict is shown as stale, for the next sync to ask again. Where Clef gives none (a timeout, an
 * error), the isolate keeps that for `UNANSWERED_MS` and the pair's pages do not ask again
 * meanwhile (`unanswered`: when it did not answer). Without the partner domains it is
 * the row as kept (`skipped`). `{ pairs: [pair], orgs, ctx, unchecked, skipped }`, or null where
 * either org is unknown or merged. `wait` as `sync`'s.
 */
async function onePair(env, customer, partner, { fresh = false, wait = ASK_TIMEOUT_MS } = {}) {
  if (!SLUG.test(String(customer)) || !SLUG.test(String(partner)) || customer === partner) {
    return null;
  }
  const [[f, ev], kept, merges] = await Promise.all([
    gathered(env, { fresh }),
    rows(env, 'SELECT * FROM org_partners WHERE customer = ?', customer),
    rows(env, 'SELECT slug FROM org_merges'),
  ]);
  const merged = new Set(merges.map((r) => r.slug));
  const orgs = new Map([...f.orgs].filter(([slug]) => !merged.has(slug)));
  const c = orgs.get(customer);
  const p = orgs.get(partner);
  if (!c || !p) {
    return null;
  }
  const row = kept.find((r) => r.partner === partner) || null;
  const mail = await partnerMailDomains(env, orgs);
  const ctx = contextOf(orgs, ev, mail.domains);
  if (!mail.found) {
    const x = row ? { ...pairOf(row), candidate: !decided(row) } : {
      ...pairOf(null, {
        customer, partner, signals: [], score: 0,
      }),
      candidate: false,
    };
    return {
      pairs: [x], orgs, ctx, unchecked: 0, skipped: true,
    };
  }
  const signals = partnerSignals(c, p, ev, ctx);
  const score = scoreOf(signals);
  const hint = !enough(signals) && hintOnly(signals);
  const candidate = enough(signals) || hint;
  const span = spanOf(c, p, ev, ctx);
  const x = {
    ...pairOf(row, {
      customer, partner, signals, score, hint,
    }),
    candidate,
    first: span.first,
    last: span.last,
  };
  if (hint && x.p !== null && !decided(row)) {
    // As `sync` clears it: a hint stands on no verdict of Clef's.
    Object.assign(x, { p: null, checked: null });
  }
  if (candidate && !hint && !decided(row)) {
    const others = (confirmedPartners(kept, orgs).get(customer) || [])
      .filter((o) => o.slug !== partner);
    const state = pairState(c, p, signals, ctx, others);
    const fingerprint = await fingerprintOf(state);
    x.stale = Boolean(row && row.p !== null && row.fingerprint !== fingerprint);
    const key = keyOf(customer, partner);
    const failed = unansweredAt(key);
    const asking = x.p === null && env.AI && !failed;
    const verdict = asking ? await askPair(env, state, wait) : null;
    if (asking && verdict === null) {
      for (const [k, at] of unanswered) {
        if (Date.now() - at >= UNANSWERED_MS) {
          unanswered.delete(k);
        }
      }
      unanswered.set(key, Date.now());
    }
    const since = unansweredAt(key);
    if (x.p === null && verdict === null && since) {
      // Shown as no verdict yet: Clef did not answer, and is not asked again for a while.
      x.unanswered = new Date(since).toISOString();
    }
    if (verdict !== null) {
      const now = new Date().toISOString();
      await env.DB.prepare(`INSERT INTO org_partners (customer, partner, score, signals, signals_at,
          first_at, last_at, p, fingerprint, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (customer, partner) DO UPDATE SET score = excluded.score,
          signals = excluded.signals, signals_at = excluded.signals_at,
          first_at = excluded.first_at, last_at = excluded.last_at, p = excluded.p,
          fingerprint = excluded.fingerprint, checked_at = excluded.checked_at
        WHERE org_partners.p IS NULL`)
        .bind(
          customer,
          partner,
          score,
          JSON.stringify(signals),
          now,
          span.first,
          span.last,
          verdict,
          fingerprint,
          now,
        )
        .run();
      Object.assign(x, { p: verdict, checked: now, stale: false });
    }
  }
  const waits = x.candidate && !x.hint && !x.confirmed && !x.dismissed
    && (x.p === null || x.stale);
  const unchecked = waits ? 1 : 0;
  return {
    pairs: [x], orgs, ctx, unchecked, skipped: false,
  };
}

/**
 * A signal as anyone on an ops team reads it on a pair's page: its kind and counts, without its
 * text (which names mail domains, site owners, knowledge-base entries and channels).
 */
const countsOf = (g) => ({
  kind: g.kind, n: g.n, ...(g.people !== undefined ? { people: g.people } : {}),
});

/**
 * GET /api/admin/org-partners[?pair=<customer>:<partner>][&fresh=1][&live=1]: the pairs of a
 * customer and a partner that may work together, each `{ customer, partner, signals, score, p,
 * standing, checked, stale, candidate, confirmed, dismissed, since, until, ended, first, last, open
 * }` (`standing`: `standingOf`'s; `open`: its requests that wait, `[{ id, action }]`), with the
 * orgs in `orgs`; the undecided likely ones first, then the rest by Clef's probability and the
 * signals, the decided last. `unchecked` counts the pairs Clef was not asked about yet. `pair`
 * answers that one pair, whatever its signals, and its requests (`requests`, src/partnerrequests.js
 * `pairRequests`). `skipped`: the partner domains could not be read, so these are the pairs as they
 * were kept (`sync`).
 *
 * The list is the admin team's: the one the cron kept (`storedPairs`, each pair as its row says
 * now), else, with `fresh` or `live` (the review's queue open, for Clef's next verdicts), a `sync`
 * (which files Clef's requests), kept for the next; one pair's page (`pair`,
 * `onePair`: read, Clef asked of that pair at most, no request filed or withdrawn) anyone's on an
 * ops team too (STAFF_ROUTES in src/admin.js), who read the evidence as counts only (`countsOf`),
 * the orgs without their mail domains, and the requests as `requestFor` gives them (no
 * fingerprint, no note but their own).
 * Only the admin team decides (`decidePartner`, `endPartner`).
 */
export async function orgPartners(env, me, { pair = '', fresh = false, live = false } = {}) {
  const admin = isAdmin(me);
  if (!admin && !(pair && me && (me.teams || []).length)) {
    return json({ error: pair ? 'for the people on an ops team' : 'for the admin team: open one pair with ?pair=' }, 403);
  }
  let s;
  if (pair) {
    const [customer, partner] = String(pair).split(':');
    s = await onePair(env, customer, partner, { fresh: admin && fresh });
    if (!s) {
      return json({ error: 'no such pair of orgs (one may be merged)' }, 404);
    }
  } else {
    // The list the cron kept, unless asked for a new one (`fresh`) or for Clef's next verdicts
    // (`live`, while the admin team has the review's queue open).
    s = fresh || live ? null : await storedPairs(env);
    if (!s) {
      s = await sync(env, { fresh });
      await keepPairs(env, s).catch((e) => console.error(JSON.stringify({
        route: 'orgpartners', kept: 'failed', error: e.message,
      })));
    }
  }
  let list = s.pairs;
  const rank = (x) => {
    if (x.confirmed || x.dismissed) {
      return 2;
    }
    return likely(x) ? 0 : 1;
  };
  list.sort((x, y) => rank(x) - rank(y) || ((y.p ?? -1) - (x.p ?? -1)) || y.score - x.score
    || x.customer.localeCompare(y.customer));
  // What waits for the admin team of each pair, in its inbox; of one pair, every request.
  const open = await openRequestsByPair(env);
  list = list.map((x) => ({
    ...x,
    ...(admin ? {} : { signals: x.signals.map(countsOf) }),
    standing: standingOf(x),
    open: open.get(keyOf(x.customer, x.partner)) || [],
  }));
  const requests = pair && list.length
    ? (await pairRequests(env, list[0].customer, list[0].partner)).map((r) => requestFor(me, r))
    : null;
  // Of one pair, the latest that a thread's agent saw them still working together (`active`):
  // when and who, for everyone who may see the pair; what it says and where, the admin team's.
  const active = pair && list.length
    ? await latestActive(env, list[0].customer, list[0].partner) : null;
  if (active) {
    list[0].active = admin ? active : { at: active.addedAt, addedBy: active.addedBy };
  }
  const orgs = {};
  for (const x of list) {
    for (const slug of [x.customer, x.partner]) {
      const o = s.shown ? null : s.orgs.get(slug);
      const shown = s.shown ? s.shown[slug] : o && shownOrg(o, s.ctx);
      orgs[slug] = shown ? { ...shown, ...(admin ? {} : { domain: null, domains: [] }) } : {
        slug,
        name: null,
        type: null,
        icon: null,
        domain: null,
        domains: [],
        channels: 0,
        threads: 0,
        latest: null,
        channelNames: [],
      };
    }
  }
  return json({
    pairs: list,
    orgs,
    unchecked: s.unchecked,
    likely: LIKELY,
    unsure: [UNSURE_LOW, UNSURE_HIGH],
    skipped: Boolean(s.skipped),
    ...(requests ? { requests } : {}),
  });
}

/**
 * POST /api/admin/org-partners/confirm and /dismiss `{ customer, partner, since?, undo? }`, for
 * the admin team: the partner works for the customer (from `since`, a day or a month, kept as it
 * was without one), or does not. Either replaces the other; confirming a former partner makes it a
 * partner again (its `until` cleared), and dismissing a pair clears its dates. `undo` takes it
 * back, and Clef's verdict is what is said of the pair again; a confirmation undone clears its
 * dates too (`since`, and an end: an ended pair undoes its end first, `endPartner`). The pair's
 * open requests it settles are closed with it (src/partnerrequests.js `settleRequests`): a
 * confirmation the `link` and `review` ones, a dismissal all (`SETTLES`); an undo opens none
 * again.
 */
export async function decidePartner(env, me, body, what) {
  const customer = clean(body.customer);
  const partner = clean(body.partner);
  if (!SLUG.test(customer) || !SLUG.test(partner) || customer === partner) {
    return bad('give two orgs, customer and partner');
  }
  const known = await env.DB.prepare(`SELECT
      (SELECT COUNT(*) FROM org_merges WHERE slug IN (?1, ?2)) AS merged,
      (SELECT 1 FROM orgs WHERE slug = ?1) AS c, (SELECT 1 FROM threads WHERE org = ?1 LIMIT 1) AS ct,
      (SELECT 1 FROM orgs WHERE slug = ?2) AS p, (SELECT 1 FROM threads WHERE org = ?2 LIMIT 1) AS pt`)
    .bind(customer, partner).first();
  if (!known || known.merged || !(known.c || known.ct) || !(known.p || known.pt)) {
    return json({ error: 'no such org, or it was merged' }, 404);
  }
  const since = what === 'confirm' && !body.undo ? dateOf(body.since) : null;
  if (since === undefined) {
    return bad('give since as 2026-10 or 2026-10-24');
  }
  const at = body.undo ? null : new Date().toISOString();
  const by = body.undo ? null : String(me.email || me.id);
  const [set, other] = what === 'confirm' ? ['confirmed', 'dismissed'] : ['dismissed', 'confirmed'];
  // An undo clears only its own; a decision replaces the other. Confirmed, a former partner is
  // one again; dismissed, the pair never was, and has no dates.
  let clear = body.undo ? '' : `, ${other}_by = NULL, ${other}_at = NULL`;
  if (body.undo && what === 'confirm') {
    // A confirmation undone takes its dates with it: an end is of a confirmed pair.
    clear = ', since = NULL, until = NULL, ended_by = NULL, ended_at = NULL';
  }
  if (!body.undo) {
    clear += what === 'confirm'
      ? ', since = COALESCE(excluded.since, org_partners.since), until = NULL, ended_by = NULL, ended_at = NULL'
      : ', since = NULL, until = NULL, ended_by = NULL, ended_at = NULL';
  }
  const decision = env.DB.prepare(`INSERT INTO org_partners (customer, partner, ${set}_by, ${set}_at, since)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (customer, partner) DO UPDATE SET ${set}_by = excluded.${set}_by,
      ${set}_at = excluded.${set}_at${clear}, merged_from = NULL, merged_new = NULL`)
    .bind(customer, partner, by, at, since);
  if (body.undo) {
    await decision.run();
  } else {
    // With the requests it settles, in one batch.
    await settleRequests(env, by, customer, partner, SETTLES[what], what === 'confirm' ? 'confirmed' : 'dismissed', decision);
  }
  const row = await env.DB.prepare('SELECT * FROM org_partners WHERE customer = ? AND partner = ?')
    .bind(customer, partner).first();
  console.log(JSON.stringify({
    route: 'orgpartners', [what]: !body.undo, by: me.id,
  }));
  return json({ ok: true, pair: pairOf(row) });
}

/**
 * POST /api/admin/org-partners/end `{ customer, partner, until, undo? }`, for the admin team: the
 * partner worked for the customer until `until` (a day or a month), a former partner: confirmed,
 * by whoever ends it when nobody confirmed it before, and not dismissed. The pair's open `end`
 * and `review` requests are closed with it. `undo` makes it a partner again, as it was confirmed.
 */
export async function endPartner(env, me, body) {
  const customer = clean(body.customer);
  const partner = clean(body.partner);
  if (!SLUG.test(customer) || !SLUG.test(partner) || customer === partner) {
    return bad('give two orgs, customer and partner');
  }
  const until = body.undo ? null : dateOf(body.until);
  if (!body.undo && !until) {
    return bad('give until, as 2026-10 or 2026-10-24');
  }
  const known = await env.DB.prepare(`SELECT
      (SELECT COUNT(*) FROM org_merges WHERE slug IN (?1, ?2)) AS merged,
      (SELECT 1 FROM orgs WHERE slug = ?1) AS c, (SELECT 1 FROM threads WHERE org = ?1 LIMIT 1) AS ct,
      (SELECT 1 FROM orgs WHERE slug = ?2) AS p`).bind(customer, partner).first();
  if (!known || known.merged || !(known.c || known.ct) || !known.p) {
    return json({ error: 'no such org, or it was merged' }, 404);
  }
  const by = String(me.email || me.id);
  const at = new Date().toISOString();
  if (body.undo) {
    await env.DB.prepare(`UPDATE org_partners SET until = NULL, ended_by = NULL, ended_at = NULL
      WHERE customer = ? AND partner = ?`).bind(customer, partner).run();
  } else {
    const decision = env.DB.prepare(`INSERT INTO org_partners (customer, partner, confirmed_by, confirmed_at,
        until, ended_by, ended_at) VALUES (?1, ?2, ?3, ?4, ?5, ?3, ?4)
      ON CONFLICT (customer, partner) DO UPDATE SET
        confirmed_by = COALESCE(org_partners.confirmed_by, excluded.confirmed_by),
        confirmed_at = COALESCE(org_partners.confirmed_at, excluded.confirmed_at),
        dismissed_by = NULL, dismissed_at = NULL, until = excluded.until,
        ended_by = excluded.ended_by, ended_at = excluded.ended_at, merged_from = NULL, merged_new = NULL`)
      .bind(customer, partner, by, at, until);
    await settleRequests(env, by, customer, partner, SETTLES.end, 'ended', decision);
  }
  const row = await env.DB.prepare('SELECT * FROM org_partners WHERE customer = ? AND partner = ?')
    .bind(customer, partner).first();
  console.log(JSON.stringify({
    route: 'orgpartners', ended: !body.undo, by: me.id,
  }));
  return json({ ok: true, pair: row ? pairOf(row) : null });
}

// ---- what everyone reads ---------------------------------------------------------------------

/**
 * The confirmed and likely pairs of an org, as everyone at Adobe reads them: `[{ slug, name,
 * type, icon, confirmed, current, since, until, last, quiet, p, score, signals: { <kind>: n } }]`
 * (`quiet`: the day since which a partner of now is quiet, `quietOf`), the
 * confirmed partners of now first, then the likely ones by Clef's probability, then the former
 * ones (`until`, the latest ended first). `since` is the admin team's, else the day the partner's
 * people first posted in the customer's threads as the inbox has them; `last` their last post. No
 * message text and no names beyond the orgs'. `side` is the column the org is in (`customer`),
 * the other is listed.
 */
async function linked(env, slug, side) {
  const other = side === 'customer' ? 'partner' : 'customer';
  const list = await rows(env, `SELECT x.${other} AS slug, o.name, o.type, o.icon, x.p, x.score,
      x.signals, x.confirmed_at, x.since, x.until, x.first_at, x.last_at, x.quiet_since
    FROM org_partners x LEFT JOIN orgs o ON o.slug = x.${other}
    WHERE x.${side} = ?1 AND x.dismissed_at IS NULL AND (x.confirmed_at IS NOT NULL OR x.p >= ?2)
      AND x.${other} NOT IN (SELECT slug FROM org_merges)
    ORDER BY CASE WHEN x.until IS NOT NULL THEN 2 WHEN x.confirmed_at IS NOT NULL THEN 0 ELSE 1 END,
      x.until DESC, x.p DESC, x.score DESC, x.${other}`, clean(slug), LIKELY);
  return list.map((r) => {
    let signals = [];
    try {
      signals = JSON.parse(r.signals || '[]');
    } catch {
      // none
    }
    return {
      slug: r.slug,
      name: r.name || null,
      type: r.type || 'customer',
      icon: r.icon || null,
      confirmed: Boolean(r.confirmed_at),
      current: !r.until,
      since: r.since || (r.first_at ? String(r.first_at).slice(0, 10) : null),
      until: r.until || null,
      last: r.last_at || null,
      // A partner of now whose people have not posted in the customer's threads since then.
      quiet: (!r.until && r.quiet_since) || null,
      p: r.p ?? null,
      score: r.score || 0,
      signals: Object.fromEntries(signals.map((s) => [s.kind, s.n])),
    };
  });
}

/** The partners that work for `customer`, confirmed or likely (see `linked`). */
export async function partnersOf(env, customer) {
  return linked(env, customer, 'customer');
}

/** The customers `partner` works for, confirmed or likely (see `linked`). */
export async function customersOf(env, partner) {
  return linked(env, partner, 'partner');
}

/**
 * The partners the admin team confirmed for each customer, of now and former ones (a former
 * partner's people are no more the customer's): `Map<customer, Set<partner>>`, of `customers`
 * (slugs) only when given; merged orgs left out. Their people's mail domains are not the
 * customer's usual one (`orgMailDomains`).
 */
export async function confirmedPairs(env, customers = null) {
  const only = customers ? [...new Set(customers.filter(Boolean))] : null;
  const out = new Map();
  if (only && !only.length) {
    return out;
  }
  const where = only ? 'AND customer IN (SELECT value FROM json_each(?1))' : '';
  const list = await rows(env, `SELECT customer, partner FROM org_partners
    WHERE confirmed_at IS NOT NULL AND dismissed_at IS NULL
      AND partner NOT IN (SELECT slug FROM org_merges) ${where}`, ...(only ? [JSON.stringify(only)] : []));
  for (const r of list) {
    if (!out.has(r.customer)) {
      out.set(r.customer, new Set());
    }
    out.get(r.customer).add(r.partner);
  }
  return out;
}

/**
 * The mail domains of the people outside Adobe who post in each org's threads (all orgs', `slug`'s,
 * or those of a list of slugs), most people first, as src/orgmerge.js `mailDomains`, without those
 * of the org's confirmed partners (src/partners.js `withoutPartners`): `Map<org, [domain]>`, whose
 * first is the org's usual mail domain, the favicon it is shown with when it has no icon.
 */
export async function orgMailDomains(env, slug = null) {
  if (Array.isArray(slug) && !slug.some(Boolean)) {
    return new Map();
  }
  const only = Array.isArray(slug) || !slug ? slug : [slug];
  const [domains, confirmed] = await Promise.all([
    mailDomains(env, slug),
    confirmedPairs(env, only),
  ]);
  if (!confirmed.size) {
    return domains;
  }
  const partners = await partnerDomains(env);
  for (const [org, list] of domains) {
    domains.set(org, withoutPartners(list, partners, confirmed.get(org)));
  }
  return domains;
}

/**
 * GET /api/customers/partners?org=<slug>: an org's partners and the customers it works for, for
 * everyone at Adobe (src/api.js checks who): `{ org, partners, customers }`.
 */
export async function orgPartnerLinks(env, org) {
  const slug = clean(org);
  if (!SLUG.test(slug)) {
    return { error: 'give an org', status: 400 };
  }
  const [partners, customers] = await Promise.all([partnersOf(env, slug), customersOf(env, slug)]);
  return { org: slug, partners, customers };
}
