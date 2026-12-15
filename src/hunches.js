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
  episodes, episodeText, signalsAround, signalsOn,
} from './signals.js';
import { rankHunchSignals } from './signalrelevance.js';
import { linkFact, SKIP_FIELDS } from './factweights.js';
import { CLEF, CLEF_MODEL } from './label.js';
import { EMBEDDING_MODEL } from './rethread.js';
import { describeEntry, HUB_TYPES, HUB_URGENCY } from './threadlinks.js';
import { threadVectorId } from './vectors.js';

/**
 * Hunch Engineering: problems that several customers have at once (docs/ARCHITECTURE.md).
 * Nothing else in the inbox compares two customers that do not work together by what their
 * threads say: the thread links compare a partner with its customers, and two customers only by
 * the rare facts both name (src/threadlinks.js). An outage seen from a region, a release that
 * broke something, a vendor's incident, reach many customers at once, each of whom reports it in
 * their own words, with nothing rare in common.
 *
 * The cron (`sweepHunches`, at most once an hour, one run at a time: `hunch_runs`):
 *
 * 1. **Burst.** The incidents and urgent threads of every customer's, partner's, vendor's and
 *    Adobe's own channel that started in the last BURST_DAYS (`candidates`), their thread vectors
 *    centred on their mean (bge's common part taken away, as the topic map does), and the facts
 *    that are news among them (`burstFacts`: named by more customers this week than their weeks
 *    before say, as a lift). Two threads of two orgs are linked where each is among the other's
 *    KNN nearest of another org and alike (EDGE_MIN), or where they name a fact that is news and
 *    are alike at all (FACT_EDGE_MIN). A group of linked threads of MIN_ORGS customers or more is
 *    a candidate (`cluster`).
 * 2. **Cause** (every CAUSE_EVERY_MS): the problems Clef wrote of the threads of CAUSE_DAYS
 *    (facts `problem`), embedded, grouped the same way: a change that broke something for
 *    customers one after another, over weeks.
 * 3. A candidate that is mostly a hunch already (OVERLAP of the smaller) adds its new threads to
 *    it, unless a person dismissed or resolved it: then nothing. Otherwise Clef is asked whether
 *    its threads report one problem (`GROUP_QUESTION`), ASK_GROUPS a run: a hunch is kept with its
 *    answer, and shown from HUNCH_P on. A thread that joins later is asked about on its own
 *    (`MEMBER_QUESTION`), ASK_MEMBERS a run. Clef not answering is no answer: nothing is stored,
 *    and the next run asks again.
 * 4. **Alerts** (src/signals.js): the episodes of the teams' and customers' alert channels and
 *    feeds that started in the last EPISODE_HOURS, close together (ALERT_GAP_HOURS), of
 *    ALERT_MIN_SCOPES scopes or more, are a group too (`alertGroups`), asked about with
 *    ALERT_QUESTION: an incident before any customer wrote in. Its threads are its channels'
 *    alert threads and `signal:<source>:<ref>` for a feed's item, and the customers' incidents
 *    that start after it, alike by meaning to its episodes, join it (`joinAlerts`), each asked
 *    about alone.
 * 5. The signals (src/signals.js) are read for what started in the days before a shown hunch
 *    started, once every backend answered.
 * 6. The agents of the threads of a shown hunch are told, once each (`told_at`, written after):
 *    a customer's that its thread is one of several customers' (counted, never named), the hubs'
 *    (a vendor's or Adobe's own thread) of each thread that joined, which they may read and whose
 *    agent they may tell what they know (src/agent/tell.js).
 *
 * People confirm, dismiss or resolve a hunch, and say a thread is not part of it; the cron keeps
 * what they said. docs/models/Hunch.tla checks the run's lease, that a dismissed or resolved
 * hunch never grows again, that a thread people took out stays out, and that Clef's failure is
 * asked again.
 */

export const BURST_DAYS = 7;
export const BASE_DAYS = 56;
export const CAUSE_DAYS = 45;
export const MIN_ORGS = 3;
export const KNN = 4;
/** Centred cosine (bge thread vectors): linked as each other's nearest, linked by a fact. */
export const EDGE_MIN = 0.3;
export const FACT_EDGE_MIN = 0.15;
export const CAUSE_EDGE_MIN = 0.4;
/** A fact's burst weight from which it links two threads, and below which it says nothing. */
export const BURST_EDGE = 0.6;
export const BURST_MIN = 0.3;
/** The lift (this week's customers a day over the weeks' before) that weighs 1. */
export const BURST_LIFT = 16;
export const HUNCH_P = 0.5;
export const MEMBER_P = 0.5;
export const OVERLAP = 0.5;
export const MAX_CANDIDATES = 400;
export const MAX_CAUSES = 300;
export const MAX_MEMBERS = 24;
export const ASK_GROUPS = 4;
export const ASK_MEMBERS = 8;
/** A hunch Clef said no to is asked again once it has this many more threads. */
export const REASK_GROWTH = 2;
export const RUN_EVERY_MS = 55 * 60 * 1000;
export const LEASE_MS = 15 * 60 * 1000;
export const CAUSE_EVERY_MS = 6 * 3600 * 1000;
/** The threads of a group Clef is shown, and of how many letters. */
const GROUP_SHOWN = 6;
const MEMBER_SHOWN = 4;
const ASK_TIMEOUT_MS = 15000;
const BATCH = 20;
const EMBED_BATCH = 50;
const KEPT_DAYS = 90;
const DAY = 86400 * 1000;
/** Facts that say how-to, not what broke: no burst of theirs links anything. */
const HOWTO = new Set(['doc', 'tool', 'config_file', 'header']);
/** Facts of few values: news among them is shown to Clef, but links nothing. */
const CATEGORICAL = new Set(['http_status', 'admin_api', 'error']);

/** Alert hunches: their episodes started within this of each other, in this many scopes. */
export const ALERT_GAP_HOURS = 3;
export const ALERT_MIN_SCOPES = 2;
export const MAX_EPISODES = 8;
/** Customers' incidents that start this long before an alert hunch, or after it, may join it. */
export const JOIN_BEFORE_HOURS = 2;
export const JOIN_DAYS = 2;
/** Without enough incidents to centre on, the raw bge similarity a joiner needs. */
export const RAW_JOIN = 0.82;
export const JOINS_A_RUN = 3;
const HOUR = 3600 * 1000;

export const ALERT_QUESTION = 'Do these alerts, status incidents and threads come from the same'
  + ' underlying problem: one outage, regression or change that set all of them off, rather than'
  + ' alerts that only fired at the same time?';
export const GROUP_QUESTION = 'Do these threads report the same underlying problem: one outage,'
  + ' one regression, or one change that broke something for all of them, rather than problems'
  + ' that are only of the same kind or about the same product?';
export const MEMBER_QUESTION = 'Is the last thread, X, about the same underlying problem as the'
  + ' threads before it: the same outage, regression or change, not only the same topic?';

async function rows(env, sql, ...args) {
  const { results } = await env.DB.prepare(sql).bind(...args).all();
  return results || [];
}

const iso = (ms) => new Date(ms).toISOString();
const parse = (s, fallback) => {
  try {
    return JSON.parse(s || '') ?? fallback;
  } catch {
    return fallback;
  }
};
const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) {
    s += a[i] * b[i];
  }
  return s;
};
const unit = (v) => {
  const n = Math.sqrt(dot(v, v)) || 1;
  return v.map((x) => x / n);
};

/** The vectors less their mean, of unit length again (bge's common part taken away). */
export function centred(vectors) {
  if (!vectors.length) {
    return [];
  }
  const d = vectors[0].length;
  const m = new Array(d).fill(0);
  for (const v of vectors) {
    for (let i = 0; i < d; i += 1) {
      m[i] += v[i] / vectors.length;
    }
  }
  return vectors.map((v) => unit(v.map((x, i) => x - m[i])));
}

// ---- what is looked at ------------------------------------------------------------------------

/**
 * The inbox entries of the channel threads that started since `since` (ISO), of every org but the
 * public ones and none (`_…`), not imported: `[{ entry, org, type, hub, team, first, last, title,
 * threads, embedded, incident }]`, `incident` where Clef said one, or urgent enough.
 */
export async function entriesSince(env, since) {
  const list = await rows(env, `SELECT COALESCE(t.logical_thread, t.thread) AS entry, t.thread,
      t.org, t.team, t.root_at, t.last_at, t.embedded, COALESCE(l.title, t.title) AS title,
      l.kind, l.urgency, COALESCE(o.type, 'customer') AS org_type
    FROM threads t LEFT JOIN labels l ON l.thread = t.thread LEFT JOIN orgs o ON o.slug = t.org
    WHERE t.kind = 'channel' AND SUBSTR(t.org, 1, 1) != '_' AND t.imported = 0
      AND t.root_at >= ? AND COALESCE(o.type, 'customer') != 'public'`, since);
  const by = new Map();
  for (const r of list) {
    if (!by.has(r.entry)) {
      by.set(r.entry, {
        entry: r.entry,
        org: r.org,
        type: r.org_type,
        hub: HUB_TYPES.has(r.org_type),
        team: r.team,
        first: r.root_at,
        last: r.last_at || r.root_at,
        title: r.title,
        threads: [],
        embedded: [],
        incident: false,
      });
    }
    const e = by.get(r.entry);
    // The entry's own row names its org, team and title.
    if (r.thread === r.entry) {
      Object.assign(e, {
        org: r.org, type: r.org_type, hub: HUB_TYPES.has(r.org_type), team: r.team, title: r.title,
      });
    }
    e.threads.push(r.thread);
    if (r.embedded) {
      e.embedded.push(r.thread);
    }
    if (r.root_at && r.root_at < e.first) {
      e.first = r.root_at;
    }
    if (r.last_at && r.last_at > e.last) {
      e.last = r.last_at;
    }
    e.incident = e.incident || r.kind === 'incident' || Number(r.urgency) >= HUB_URGENCY;
  }
  return [...by.values()];
}

/** The candidates of a burst: the incidents and urgent threads of the last BURST_DAYS. */
export async function candidates(env, now = new Date()) {
  const list = (await entriesSince(env, iso(now.getTime() - BURST_DAYS * DAY)))
    .filter((e) => e.incident);
  return list.sort((a, b) => b.first.localeCompare(a.first)).slice(0, MAX_CANDIDATES);
}

/** Each entry's thread vector (its threads' mean), where it has one: `Map<entry, vector>`. */
export async function vectorsOf(env, entries) {
  const out = new Map();
  if (!env.CONTENT || !entries.length) {
    return out;
  }
  const idOf = new Map();
  for (const e of entries) {
    for (const t of e.embedded) {
      // eslint-disable-next-line no-await-in-loop
      idOf.set(await threadVectorId(t), e.entry);
    }
  }
  const ids = [...idOf.keys()];
  const sums = new Map();
  for (let i = 0; i < ids.length; i += BATCH) {
    // eslint-disable-next-line no-await-in-loop
    const found = await env.CONTENT.getByIds(ids.slice(i, i + BATCH));
    for (const v of found || []) {
      const e = v && idOf.get(v.id);
      if (e && v.values && v.values.length) {
        const s = sums.get(e) || [];
        s.push([...v.values]);
        sums.set(e, s);
      }
    }
  }
  for (const [e, list] of sums) {
    out.set(e, unit(list[0].map((_, i) => list.reduce((n, v) => n + v[i], 0))));
  }
  return out;
}

/**
 * The facts that are news among `entries` (src/factweights.js keys): those that more orgs'
 * threads name this week (since `since`) than the weeks before say, by a lift (`BURST_LIFT` 1),
 * named by two orgs or more; weighed by their field's base as the links weigh it, under
 * BURST_MIN nothing. `{ keys: Map<key, { field, value, w, orgs, entries }>, of: Map<entry,
 * Set<key>> }`. `facts` are `{ entry, org, field, value, first }` of the window and the weeks
 * before it.
 */
export function burstFacts(facts, { since, base }) {
  const now = new Map();
  const before = new Map();
  const info = new Map();
  for (const f of facts) {
    if (!SKIP_FIELDS.has(f.field) && !HOWTO.has(f.field)) {
      const k = linkFact(f.field, f.value);
      if (k) {
        if (!info.has(k.key)) {
          info.set(k.key, {
            field: k.field, value: String(f.value).trim(), base: k.base, entries: new Set(),
          });
        }
        const inWindow = f.first >= since;
        const m = inWindow ? now : before;
        if (!m.has(k.key)) {
          m.set(k.key, new Set());
        }
        m.get(k.key).add(f.org);
        if (inWindow) {
          info.get(k.key).entries.add(f.entry);
        }
      }
    }
  }
  const windowDays = Math.max(1, (Date.parse(base.until) - Date.parse(since)) / DAY);
  const baseDays = Math.max(1, (Date.parse(since) - Date.parse(base.since)) / DAY);
  const keys = new Map();
  const of = new Map();
  for (const [key, orgs] of now) {
    if (orgs.size >= 2) {
      const lift = (orgs.size / windowDays) / (((before.get(key)?.size || 0) + 1) / baseDays);
      const burst = Math.max(0, Math.min(1, Math.log(lift) / Math.log(BURST_LIFT)));
      const x = info.get(key);
      const w = Math.round(burst * Math.min(1, x.base / 0.3) * 1000) / 1000;
      if (w >= BURST_MIN) {
        keys.set(key, {
          field: x.field, value: x.value, w, orgs: orgs.size, entries: x.entries,
        });
        for (const e of x.entries) {
          if (!of.has(e)) {
            of.set(e, new Set());
          }
          of.get(e).add(key);
        }
      }
    }
  }
  return { keys, of };
}

/** The facts of the threads that started since `since`, for `burstFacts`. */
async function factsSince(env, since) {
  return rows(env, `SELECT f.field, f.value, COALESCE(t.logical_thread, t.thread) AS entry, t.org,
      t.root_at AS first
    FROM facts f JOIN threads t ON t.thread = f.thread LEFT JOIN orgs o ON o.slug = t.org
    WHERE t.kind = 'channel' AND SUBSTR(t.org, 1, 1) != '_' AND t.root_at >= ?
      AND COALESCE(o.type, 'customer') NOT IN ('public', 'vendor', 'internal')`, since);
}

// ---- grouping ---------------------------------------------------------------------------------

/**
 * The groups of `items` (`[{ entry, org, hub, vector, keys? }]`, vectors centred) that may be one
 * problem: two items of two orgs are linked where each is among the other's `knn` nearest items
 * of another org and at least `edgeMin` alike, or where they share a key of `edgeKeys` and are at
 * least `factMin` alike; a group of linked items is kept where its threads are of `minOrgs`
 * customers or more (hubs are no customers), at most `maxMembers` of its most central.
 * `[{ members: [{ entry, org, hub, score }], orgs, central }]`, the biggest first; `score` an
 * item's mean similarity to the group's others.
 */
export function cluster(items, {
  knn = KNN, edgeMin = EDGE_MIN, factMin = FACT_EDGE_MIN, minOrgs = MIN_ORGS,
  maxMembers = MAX_MEMBERS, edgeKeys = new Set(),
} = {}) {
  const n = items.length;
  const sim = (i, j) => dot(items[i].vector, items[j].vector);
  const other = (i, j) => i !== j && (items[i].org !== items[j].org);
  const near = items.map((_, i) => {
    const list = [];
    for (let j = 0; j < n; j += 1) {
      if (other(i, j)) {
        list.push([j, sim(i, j)]);
      }
    }
    return new Set(list.sort((a, b) => b[1] - a[1]).slice(0, knn)
      .filter(([, s]) => s >= edgeMin).map(([j]) => j));
  });
  const parent = items.map((_, i) => i);
  const find = (x) => {
    let r = x;
    while (parent[r] !== r) {
      parent[r] = parent[parent[r]];
      r = parent[r];
    }
    return r;
  };
  const join = (a, b) => {
    parent[find(a)] = find(b);
  };
  for (let i = 0; i < n; i += 1) {
    for (const j of near[i]) {
      if (near[j].has(i)) {
        join(i, j);
      }
    }
  }
  if (edgeKeys.size) {
    const byKey = new Map();
    items.forEach((it, i) => {
      for (const k of it.keys || []) {
        if (edgeKeys.has(k)) {
          byKey.set(k, [...(byKey.get(k) || []), i]);
        }
      }
    });
    for (const list of byKey.values()) {
      for (let x = 0; x < list.length; x += 1) {
        for (let y = x + 1; y < list.length; y += 1) {
          if (other(list[x], list[y]) && sim(list[x], list[y]) >= factMin) {
            join(list[x], list[y]);
          }
        }
      }
    }
  }
  const groups = new Map();
  for (let i = 0; i < n; i += 1) {
    groups.set(find(i), [...(groups.get(find(i)) || []), i]);
  }
  const out = [];
  for (const g of groups.values()) {
    if (g.length >= 2) {
      const score = (i) => g.filter((j) => j !== i)
        .reduce((s, j) => s + sim(i, j), 0) / (g.length - 1);
      const kept = g.map((i) => ({ i, score: Math.round(score(i) * 1000) / 1000 }))
        .sort((a, b) => b.score - a.score).slice(0, maxMembers);
      const orgs = new Set(kept.filter((x) => !items[x.i].hub).map((x) => items[x.i].org));
      if (orgs.size >= minOrgs) {
        const members = kept.map((x) => ({
          entry: items[x.i].entry,
          org: items[x.i].org,
          hub: Boolean(items[x.i].hub),
          score: x.score,
        }));
        const central = members.find((m) => !m.hub) || members[0];
        out.push({ members, orgs: orgs.size, central: central.entry });
      }
    }
  }
  return out.sort((a, b) => b.orgs - a.orgs || b.members.length - a.members.length);
}

// ---- Clef -------------------------------------------------------------------------------------

async function timed(fn) {
  let timer;
  try {
    return await Promise.race([fn(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), ASK_TIMEOUT_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Clef's noul for `state` and `question`, or null: no answer (a failure, a timeout). */
async function askClef(env, state, question) {
  try {
    const res = await timed(() => env.AI.run(CLEF, {
      model: CLEF_MODEL, state, questions: { one: { type: 'noul', instructions: question } },
    }));
    const p = Number(res && res.answers && res.answers.one && res.answers.one.noul);
    return Number.isFinite(p) ? p : null;
  } catch (e) {
    console.warn(JSON.stringify({ route: 'hunches', clef: 'failed', error: e.message }));
    return null;
  }
}

const LETTERS = 'ABCDEFGH';

/** What Clef is shown of a group: its most central threads (a hub among them), the facts. */
export async function groupState(env, members, {
  facts = [], shown = GROUP_SHOWN, extra = null, described = new Map(), alerts = false,
} = {}) {
  // An alert thread or a feed's item by its episode (`described`), never by its messages: an
  // alert thread holds every firing of its alert, thousands of messages.
  const say = async (letter, entry) => (described.has(entry)
    ? `${alerts ? 'Signal' : 'Thread'} ${letter}: ${described.get(entry)}` : describeEntry(env, letter, entry));
  const hub = members.find((m) => m.hub);
  const picked = alerts ? members.slice(0, shown)
    : [...members.filter((m) => !m.hub).slice(0, hub ? shown - 1 : shown), ...(hub ? [hub] : [])];
  const told = (await Promise.all(picked.map((m, i) => say(LETTERS[i], m.entry)))).filter(Boolean);
  if (told.length < 2) {
    return null;
  }
  const orgs = new Set(members.filter((m) => !m.hub).map((m) => m.org)).size;
  const scopes = new Set(members.map((m) => m.scope || `org:${m.org}`)).size;
  const lead = alerts
    ? `Alerts, status incidents and threads of an ops inbox at Adobe, from the alert channels and feeds of ${scopes} teams and customers, which started within hours of each other.`
    : `Threads of an ops inbox at Adobe, in the channels of ${orgs} different customers`
      + `${hub ? ' and of a vendor of Adobe\'s or Adobe\'s own channel' : ''}, organizations that do not`
      + ' work together as far as the inbox knows, which started within days of each other.';
  const named = facts.length ? `\n\nSeveral of them name these, which threads of other weeks did not: ${facts
    .slice(0, 6).map((f) => `${f.field} ${f.value}`).join('; ')}.` : '';
  let last = '';
  if (extra) {
    last = `\n\n${await say('X', extra)}`;
    if (last.trim() === 'null') {
      return null;
    }
  }
  return `${lead}\n\n${told.join('\n\n')}${named}${last}`;
}

// ---- what is kept -----------------------------------------------------------------------------

/** The hunches of the last KEPT_DAYS with their threads: `[{ ...hunch, members: [...] }]`. */
export async function keptHunches(env, now = new Date()) {
  const since = iso(now.getTime() - KEPT_DAYS * DAY);
  const [list, members] = await Promise.all([
    rows(env, 'SELECT * FROM hunches WHERE last_at >= ?', since),
    rows(env, `SELECT m.* FROM hunch_threads m JOIN hunches h ON h.id = m.hunch
      WHERE h.last_at >= ?`, since),
  ]);
  const by = new Map(list.map((h) => [h.id, { ...h, members: [] }]));
  for (const m of members) {
    by.get(m.hunch)?.members.push(m);
  }
  return [...by.values()];
}

/** What an alert hunch's members are, by entry, from its episodes (`hunches.signals`). */
function describedOf(h) {
  const out = new Map();
  if (!Number(h.alerts)) {
    return out;
  }
  for (const e of parse(h.signals, [])) {
    if (e && e.grp && e.scope) {
      out.set(e.grp, episodeText(e));
    }
  }
  return out;
}

/** Whether a hunch is shown: a person confirmed it, or it is open and Clef said one problem. */
export const shownHunch = (h) => h.status === 'confirmed' || (h.status === 'open' && h.p != null && h.p >= HUNCH_P);
/** Whether a thread is shown in its hunch: nobody took it out, and Clef said it is part of it. */
export const shownMember = (m) => !m.dismissed_at && m.p != null && m.p >= MEMBER_P;
/** Whether the cron may add to a hunch: nobody dismissed or resolved it. */
export const growing = (h) => h.status === 'open' || h.status === 'confirmed';

/** The kept hunch most of `group` is in (OVERLAP of the smaller), or null. */
export function matchOf(group, hunches) {
  const mine = new Set(group.members.map((m) => m.entry));
  let best = null;
  for (const h of hunches) {
    const theirs = h.members.map((m) => m.entry);
    const both = theirs.filter((e) => mine.has(e)).length;
    const share = both / Math.max(1, Math.min(mine.size, theirs.length));
    if (both && share >= OVERLAP && (!best || share > best.share)) {
      best = { hunch: h, share };
    }
  }
  return best ? best.hunch : null;
}

const newId = () => `h_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

/**
 * The customers (hubs are none) of the threads a hunch shows; of an alert hunch, its scopes (a
 * team's alert channel counts, as a customer's feed does).
 */
const orgsShown = (members, alerts = false) => new Set(members
  .filter((m) => shownMember(m) && (alerts || !m.hub))
  .map((m) => (alerts ? m.scope || `org:${m.org}` : m.org))).size;

/**
 * Adds the threads of `group` that `h` lacks, only while it may grow (`growing`: a person's
 * dismissal or resolution, written meanwhile, wins), each unasked; a thread people took out is
 * there already and stays out. The number added.
 */
async function grow(env, h, group, entries, at) {
  const have = new Set(h.members.map((m) => m.entry));
  let added = 0;
  for (const m of group.members.filter((x) => !have.has(x.entry))) {
    // eslint-disable-next-line no-await-in-loop
    const res = await env.DB.prepare(`INSERT INTO hunch_threads (hunch, entry, org, hub, score, added_at,
        scope) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE EXISTS (SELECT 1 FROM hunches WHERE id = ?1
        AND status IN ('open', 'confirmed'))
      ON CONFLICT (hunch, entry) DO NOTHING`)
      .bind(h.id, m.entry, m.org, Number(m.hub), m.score, at, m.scope || null).run();
    if (res.meta && res.meta.changes) {
      added += 1;
      h.members.push({
        hunch: h.id,
        entry: m.entry,
        org: m.org,
        hub: Number(m.hub),
        score: m.score,
        p: null,
        added_at: at,
        scope: m.scope || null,
      });
    }
  }
  const last = group.members.map((m) => entries.get(m.entry)?.last).filter(Boolean).sort().pop();
  if (added || (last && last > h.last_at)) {
    await env.DB.prepare(`UPDATE hunches SET last_at = MAX(last_at, ?), orgs = ?, updated_at = ?
      WHERE id = ? AND status IN ('open', 'confirmed')`)
      .bind(last || h.last_at, orgsShown(h.members, Number(h.alerts)), at, h.id).run();
  }
  return added;
}

/** A new hunch of `group`, with Clef's answer `p` for all of its threads. */
async function create(env, group, {
  via, p, facts, entries, at, alerts = false, signals = null,
}) {
  const id = newId();
  const times = group.members.map((m) => entries.get(m.entry)).filter(Boolean);
  const first = times.map((e) => e.first).sort()[0] || at;
  const last = times.map((e) => e.last).sort().pop() || at;
  const members = group.members.map((m) => ({ ...m, p, dismissed_at: null }));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO hunches (id, via, status, p, asked_members, central, first_at, last_at,
        orgs, facts, created_at, updated_at, alerts, signals, signals_at)
        VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        id,
        via,
        p,
        group.members.length,
        group.central,
        first,
        last,
        orgsShown(members, alerts),
        facts.length ? JSON.stringify(facts) : null,
        at,
        at,
        alerts ? 1 : 0,
        signals ? JSON.stringify(signals) : null,
        signals ? at : null,
      ),
    ...group.members.map((m) => env.DB.prepare(`INSERT INTO hunch_threads (hunch, entry, org, hub, score,
        p, asked_at, added_at, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, m.entry, m.org, Number(m.hub), m.score, p, at, at, m.scope || null)),
  ]);
  return id;
}

/** The facts that are news among a group's threads, the weightiest first. */
function groupFacts(group, burst) {
  const mine = new Set(group.members.map((m) => m.entry));
  return [...burst.keys.entries()]
    .map(([key, x]) => ({
      key,
      field: x.field,
      value: x.value,
      w: x.w,
      entries: [...x.entries].filter((e) => mine.has(e)),
    }))
    .filter((x) => x.entries.length >= 2)
    .sort((a, b) => b.w - a.w)
    .slice(0, 8);
}

// ---- the run ----------------------------------------------------------------------------------

/**
 * Takes the run's lease: no run under way (`leased_until` past), and the last one finished
 * RUN_EVERY_MS ago or more. The run's id, or null when another has it or ran lately.
 */
export async function lease(env, now = new Date()) {
  const run = crypto.randomUUID();
  const at = now.toISOString();
  const res = await env.DB.prepare(`UPDATE hunch_runs SET run = ?1, leased_until = ?2, started_at = ?3
    WHERE id = 1 AND (leased_until IS NULL OR leased_until < ?3)
      AND (finished_at IS NULL OR finished_at < ?4)`)
    .bind(run, iso(now.getTime() + LEASE_MS), at, iso(now.getTime() - RUN_EVERY_MS)).run();
  return res.meta && res.meta.changes ? run : null;
}

/** Gives the lease back, as the run that has it only. */
async function release(env, run, result, { cause = false, now = new Date() } = {}) {
  await env.DB.prepare(`UPDATE hunch_runs SET leased_until = NULL, finished_at = ?1, result = ?2,
      cause_at = CASE WHEN ?3 THEN ?1 ELSE cause_at END WHERE id = 1 AND run = ?4`)
    .bind(now.toISOString(), JSON.stringify(result).slice(0, 2000), cause ? 1 : 0, run).run();
}

/** Whether the problems' pass is due. */
async function causeDue(env, now) {
  const r = await env.DB.prepare('SELECT cause_at FROM hunch_runs WHERE id = 1').first();
  return !r || !r.cause_at || Date.parse(r.cause_at) < now.getTime() - CAUSE_EVERY_MS;
}

/** The burst's groups: the candidates' centred vectors, linked by the facts that are news. */
async function burstGroups(env, now) {
  const list = await candidates(env, now);
  const vectors = await vectorsOf(env, list);
  const have = list.filter((e) => vectors.has(e.entry));
  if (have.length < MIN_ORGS) {
    return {
      groups: [],
      entries: new Map(list.map((e) => [e.entry, e])),
      burst: { keys: new Map(), of: new Map() },
    };
  }
  const since = iso(now.getTime() - BURST_DAYS * DAY);
  const base = {
    since: iso(now.getTime() - (BURST_DAYS + BASE_DAYS) * DAY), until: now.toISOString(),
  };
  const burst = burstFacts(await factsSince(env, base.since), { since, base });
  const X = centred(have.map((e) => vectors.get(e.entry)));
  const edgeKeys = new Set([...burst.keys]
    .filter(([, x]) => x.w >= BURST_EDGE && !CATEGORICAL.has(x.field))
    .map(([k]) => k));
  const groups = cluster(have.map((e, i) => ({
    entry: e.entry, org: e.org, hub: e.hub, vector: X[i], keys: burst.of.get(e.entry) || new Set(),
  })), { edgeKeys });
  return { groups, entries: new Map(list.map((e) => [e.entry, e])), burst };
}

/** The problems' groups: Clef's problems of CAUSE_DAYS, embedded, grouped the same way. */
async function causeGroups(env, now) {
  if (!env.AI) {
    return { groups: [], entries: new Map() };
  }
  const list = await entriesSince(env, iso(now.getTime() - CAUSE_DAYS * DAY));
  const problems = await rows(env, `SELECT COALESCE(t.logical_thread, t.thread) AS entry, f.value
    FROM facts f JOIN threads t ON t.thread = f.thread
    WHERE f.field = 'problem' AND t.kind = 'channel' AND t.root_at >= ?`, iso(now.getTime() - CAUSE_DAYS * DAY));
  const byEntry = new Map(list.map((e) => [e.entry, e]));
  const text = new Map();
  for (const p of problems) {
    if (byEntry.has(p.entry) && !text.has(p.entry) && String(p.value).trim().length >= 20) {
      text.set(p.entry, String(p.value).trim().slice(0, 500));
    }
  }
  const keys = [...text.keys()].slice(0, MAX_CAUSES);
  if (keys.length < MIN_ORGS) {
    return { groups: [], entries: byEntry };
  }
  const vectors = [];
  for (let i = 0; i < keys.length; i += EMBED_BATCH) {
    // eslint-disable-next-line no-await-in-loop
    const res = await env.AI.run(EMBEDDING_MODEL, {
      text: keys.slice(i, i + EMBED_BATCH).map((k) => text.get(k)),
    });
    vectors.push(...res.data);
  }
  const X = centred(vectors);
  const groups = cluster(keys.map((k, i) => ({
    entry: k, org: byEntry.get(k).org, hub: byEntry.get(k).hub, vector: X[i],
  })), { edgeMin: CAUSE_EDGE_MIN, knn: 3 });
  return { groups, entries: byEntry };
}

/**
 * What a run does with its groups (`via` burst or cause): each grows the hunch most of it is in,
 * unless people dismissed or resolved that one, or becomes one where Clef says it is one problem
 * (ASK_GROUPS a run; without an answer, nothing, and the next run asks again).
 */
async function settle(env, {
  groups, entries, burst = null, via, kept, budget, at, alerts = false,
}) {
  let created = 0;
  let added = 0;
  for (const g of groups) {
    const h = matchOf(g, kept);
    if (h) {
      if (growing(h)) {
        // eslint-disable-next-line no-await-in-loop
        added += await grow(env, h, g, entries, at);
      }
    } else if (budget.groups > 0 && env.AI) {
      // eslint-disable-next-line no-param-reassign
      budget.groups -= 1;
      const facts = burst ? groupFacts(g, burst) : [];
      const described = new Map((g.episodes || []).map((e) => [e.grp, episodeText(e)]));
      // eslint-disable-next-line no-await-in-loop
      const state = await groupState(env, g.members, { facts, described, alerts });
      // eslint-disable-next-line no-await-in-loop
      const p = state ? await askClef(env, state, alerts ? ALERT_QUESTION : GROUP_QUESTION) : null;
      if (p != null) {
        // eslint-disable-next-line no-await-in-loop
        const id = await create(env, g, {
          via, p, facts, entries, at, alerts, signals: g.episodes || null,
        });
        kept.push({
          id,
          status: 'open',
          p,
          alerts: alerts ? 1 : 0,
          signals: g.episodes ? JSON.stringify(g.episodes) : null,
          asked_members: g.members.length,
          members: g.members.map((m) => ({ ...m, p })),
          last_at: at,
        });
        created += 1;
      }
    }
  }
  return { created, added };
}

/**
 * Clef on the threads that joined a hunch after it was found (ASK_MEMBERS a run), and again on a
 * whole hunch it said no to once it has REASK_GROWTH more threads. An answer is kept; none leaves
 * the thread unasked, for the next run.
 */
async function askPending(env, kept, budget, at) {
  let asked = 0;
  for (const h of kept.filter(growing)) {
    const live = h.members.filter((m) => !m.dismissed_at);
    if (h.p != null && h.p < HUNCH_P && h.status === 'open' && budget.groups > 0
      && live.length >= (h.asked_members || 0) + REASK_GROWTH) {
      // eslint-disable-next-line no-param-reassign
      budget.groups -= 1;
      const alerts = Boolean(Number(h.alerts));
      // eslint-disable-next-line no-await-in-loop
      const state = await groupState(env, live.sort((a, b) => b.score - a.score), {
        described: describedOf(h), alerts,
      });
      // eslint-disable-next-line no-await-in-loop
      const p = state ? await askClef(env, state, alerts ? ALERT_QUESTION : GROUP_QUESTION) : null;
      if (p != null) {
        // eslint-disable-next-line no-await-in-loop
        await env.DB.batch([
          env.DB.prepare(`UPDATE hunches SET p = ?, asked_members = ?, updated_at = ? WHERE id = ?
            AND status = 'open'`).bind(p, live.length, at, h.id),
          env.DB.prepare(`UPDATE hunch_threads SET p = ?, asked_at = ? WHERE hunch = ? AND p IS NULL
            AND dismissed_at IS NULL`).bind(p, at, h.id),
        ]);
        h.p = p;
        live.forEach((m) => {
          if (m.p == null) {
            Object.assign(m, { p });
          }
        });
      }
    }
    if (shownHunch(h)) {
      const known = h.members.filter(shownMember).sort((a, b) => b.score - a.score)
        .slice(0, MEMBER_SHOWN);
      for (const m of h.members.filter((x) => x.p == null && !x.dismissed_at)) {
        if (budget.members <= 0 || known.length < 2) {
          break;
        }
        // eslint-disable-next-line no-param-reassign
        budget.members -= 1;
        // eslint-disable-next-line no-await-in-loop
        const state = await groupState(env, known, {
          shown: MEMBER_SHOWN,
          extra: m.entry,
          described: describedOf(h),
          alerts: Boolean(Number(h.alerts)),
        });
        // eslint-disable-next-line no-await-in-loop
        const p = state ? await askClef(env, state, MEMBER_QUESTION) : null;
        if (p != null) {
          // eslint-disable-next-line no-await-in-loop
          await env.DB.prepare(`UPDATE hunch_threads SET p = ?, asked_at = ? WHERE hunch = ?
            AND entry = ? AND p IS NULL`).bind(p, at, h.id, m.entry).run();
          m.p = p;
          asked += 1;
        }
      }
      // eslint-disable-next-line no-await-in-loop
      await env.DB.prepare('UPDATE hunches SET orgs = ? WHERE id = ? AND status IN (\'open\', \'confirmed\')')
        .bind(orgsShown(h.members, Number(h.alerts)), h.id).run();
    }
  }
  return asked;
}

/**
 * When hunch `h` started, as most of its threads say: the median of its members' starts (a
 * thread's first message, a feed item's time), not the earliest, which one stray old thread
 * would pull days back. `h.first_at` where none of them is known.
 */
export async function anchorOf(env, h) {
  const members = (h.members || []).filter((m) => !m.dismissed_at);
  const threads = members.map((m) => m.entry).filter((x) => !x.startsWith('signal:'));
  const items = members.map((m) => /^signal:([^:]+):(.+)$/.exec(m.entry)).filter(Boolean);
  const [a, b] = await Promise.all([
    threads.length ? rows(env, `SELECT root_at AS at FROM threads
      WHERE thread IN (SELECT value FROM json_each(?))`, JSON.stringify(threads)) : [],
    items.length && signalsOn(env) ? env.SIGNALS.prepare(`SELECT at FROM items
      WHERE source || ':' || ref IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(items.map((m) => `${m[1]}:${m[2]}`))).all()
      .then((r) => r.results || []) : [],
  ]);
  // By time, not by text: the two databases need not write their times alike.
  const starts = [...a, ...b].map((r) => Date.parse(r.at)).filter(Number.isFinite)
    .sort((x, y) => x - y);
  const mid = starts[Math.floor((starts.length - 1) / 2)];
  return starts.length ? new Date(mid).toISOString() : h.first_at;
}

/**
 * The signals of the days before each shown hunch started (`anchorOf`), once the signals
 * database answered.
 */
async function lookUpSignals(env, kept) {
  if (!signalsOn(env)) {
    return 0;
  }
  let read = 0;
  for (const h of kept.filter((x) => shownHunch(x) && !x.signals_at).slice(0, 5)) {
    // A start that could not be read is no start: the hunch is read again the next run.
    // eslint-disable-next-line no-await-in-loop
    const at = await anchorOf(env, h).catch(() => null);
    // Keep a bounded time-ordered pool. Which members a viewer can see is known only on read.
    // eslint-disable-next-line no-await-in-loop
    const { signals, error } = at ? await signalsAround(env, at, { limit: 50 }) : { error: 'no start' };
    if (!error) {
      // eslint-disable-next-line no-await-in-loop
      await env.DB.prepare('UPDATE hunches SET signals = ?, signals_at = ? WHERE id = ? AND signals_at IS NULL')
        .bind(JSON.stringify(signals), new Date().toISOString(), h.id).run();
      read += 1;
    }
  }
  return read;
}

/**
 * How many scopes `episodes` come from, counted only where they come from two origins or more:
 * a feed (`event`'s host: one status page however many scopes follow it, however many events it
 * posts) or an alert channel (its source, however many of its threads burst). One status page's
 * echoes (status.adobe.com filing one problem twice, on several products' pages) or one channel's
 * bursts are one origin, not two that agree; with another beside them, every scope that follows
 * either counts. 0 for one origin.
 */
export function independentScopes(list) {
  const origin = (e) => (e.event ? `feed|${e.event.split('|')[0]}` : `channel|${e.source}`);
  const origins = new Set(list.map(origin));
  return origins.size >= 2 ? new Set(list.map((e) => e.scope)).size : 0;
}

/**
 * The alert groups: the episodes of the last EPISODE_HOURS (src/signals.js `episodes`), those
 * that started within ALERT_GAP_HOURS of the one before together, of ALERT_MIN_SCOPES scopes or
 * more, the latest MAX_EPISODES of each. A channel's episode is its alert thread (the inbox
 * entry, its org's), a feed's item `signal:<source>:<ref>` (a hub of no customer).
 */
export async function alertGroups(env, now) {
  const list = await episodes(env, { now });
  if (!list.length) {
    return { groups: [], entries: new Map() };
  }
  const threads = list.filter((e) => e.source_kind === 'channel').map((e) => e.grp);
  const info = threads.length ? await rows(
    env,
    `SELECT t.thread, t.org, COALESCE(o.type, 'customer') AS org_type
    FROM threads t LEFT JOIN orgs o ON o.slug = t.org WHERE t.thread IN (SELECT value FROM json_each(?))`,
    JSON.stringify(threads),
  ) : [];
  const orgOf = new Map(info.map((r) => [r.thread, r]));
  const runs = [];
  for (const e of list) {
    const last = runs.at(-1);
    if (last && Date.parse(e.start) - Date.parse(last.at(-1).start) <= ALERT_GAP_HOURS * HOUR) {
      last.push(e);
    } else {
      runs.push([e]);
    }
  }
  const groups = [];
  const entries = new Map();
  for (const run of runs) {
    const kept = run.filter((e) => e.source_kind !== 'channel' || orgOf.has(e.grp)).slice(-MAX_EPISODES);
    if (independentScopes(kept) >= ALERT_MIN_SCOPES) {
      const members = kept.map((e) => {
        const r = orgOf.get(e.grp);
        return {
          entry: e.grp,
          org: r ? r.org : e.scope.split(':')[1],
          hub: r ? HUB_TYPES.has(r.org_type) : true,
          score: null,
          scope: e.scope,
        };
      });
      kept.forEach((e) => entries.set(e.grp, { first: e.start, last: e.start }));
      groups.push({
        members,
        orgs: new Set(kept.map((e) => e.scope)).size,
        central: members[0].entry,
        episodes: kept,
      });
    }
  }
  return { groups, entries };
}

/**
 * The customers' incidents that join each shown alert hunch of the last JOIN_DAYS, JOINS_A_RUN
 * hunches a run: those that started from JOIN_BEFORE_HOURS before it, alike by meaning to one of
 * its episodes (their thread vectors and the episodes' words, centred together, EDGE_MIN; with
 * too few to centre on, RAW_JOIN). Added unasked, for `askPending`. The number added.
 */
async function joinAlerts(env, kept, now, at) {
  const due = kept.filter((h) => Number(h.alerts) && growing(h) && shownHunch(h)
    && Date.parse(h.first_at) >= now.getTime() - JOIN_DAYS * DAY).slice(0, JOINS_A_RUN);
  if (!due.length || !env.AI) {
    return 0;
  }
  const list = await candidates(env, now);
  const vectors = await vectorsOf(env, list);
  let added = 0;
  for (const h of due) {
    const have = new Set(h.members.map((m) => m.entry));
    const near = list.filter((e) => vectors.has(e.entry) && !have.has(e.entry)
      && Date.parse(e.first) >= Date.parse(h.first_at) - JOIN_BEFORE_HOURS * HOUR);
    const texts = [...describedOf(h).values()];
    if (near.length && texts.length) {
      // eslint-disable-next-line no-await-in-loop
      const res = await env.AI.run(EMBEDDING_MODEL, { text: texts.slice(0, MAX_EPISODES) });
      const mine = res.data.map(unit);
      const theirs = near.map((e) => vectors.get(e.entry));
      const centre = theirs.length + mine.length >= 8;
      const X = centre ? centred([...theirs, ...mine]) : [...theirs, ...mine].map(unit);
      const min = centre ? EDGE_MIN : RAW_JOIN;
      const joiners = near.map((e, i) => ({
        e, score: Math.max(...mine.map((_, j) => dot(X[i], X[theirs.length + j]))),
      })).filter((x) => x.score >= min);
      if (joiners.length) {
        const group = {
          members: joiners.map(({ e, score }) => ({
            entry: e.entry, org: e.org, hub: e.hub, score: Math.round(score * 1000) / 1000, scope: `org:${e.org}`,
          })),
        };
        // eslint-disable-next-line no-await-in-loop
        added += await grow(env, h, group, new Map(near.map((e) => [e.entry, e])), at);
      }
    }
  }
  return added;
}

/**
 * The agents of the threads of each shown hunch that were not told yet (`told_at`): each thread's
 * that it is one of several customers', the hubs' of each thread that joined. `told_at` is
 * written once its own agent heard, after; a failure leaves it for the next run.
 */
async function tellAgents(env, kept, at) {
  if (!env.AGENTS) {
    return 0;
  }
  let told = 0;
  for (const h of kept.filter(shownHunch)) {
    // A feed's item has no agent: nobody to tell.
    const agentOf = (m) => !String(m.entry).startsWith('signal:');
    const fresh = h.members.filter((m) => shownMember(m) && !m.told_at && agentOf(m));
    const hubs = h.members.filter((m) => shownMember(m) && m.hub && agentOf(m));
    for (const m of fresh) {
      try {
        const stub = env.AGENTS.get(env.AGENTS.idFromName(m.entry));
        // eslint-disable-next-line no-underscore-dangle, no-await-in-loop
        await stub.__unsafe_ensureInitialized();
        // eslint-disable-next-line no-await-in-loop
        await stub.hunchUpdate({ hunch: h.id, kind: 'member' });
        for (const hub of hubs.filter((x) => x.entry !== m.entry)) {
          const hs = env.AGENTS.get(env.AGENTS.idFromName(hub.entry));
          // eslint-disable-next-line no-underscore-dangle, no-await-in-loop
          await hs.__unsafe_ensureInitialized();
          // eslint-disable-next-line no-await-in-loop
          await hs.hunchUpdate({ hunch: h.id, kind: 'joined', entry: m.entry });
        }
        // eslint-disable-next-line no-await-in-loop
        await env.DB.prepare('UPDATE hunch_threads SET told_at = ? WHERE hunch = ? AND entry = ? AND told_at IS NULL')
          .bind(at, h.id, m.entry).run();
        Object.assign(m, { told_at: at });
        told += 1;
      } catch (e) {
        console.warn(JSON.stringify({ route: 'hunches', tell: 'failed', error: e.message }));
      }
    }
  }
  return told;
}

/**
 * Cron: a run of Hunch Engineering, as the file's comment says, under the lease; nothing where
 * another run has it or one ran within RUN_EVERY_MS.
 */
export async function sweepHunches(env, now = new Date()) {
  if (!env.DB || !env.CONTENT) {
    return { result: 'off' };
  }
  const run = await lease(env, now);
  if (!run) {
    return { result: 'skip' };
  }
  const at = now.toISOString();
  const result = {
    result: 'ran', created: 0, added: 0, asked: 0, signals: 0, told: 0,
  };
  let cause = false;
  try {
    const kept = await keptHunches(env, now);
    const budget = { groups: ASK_GROUPS, members: ASK_MEMBERS };
    const b = await burstGroups(env, now);
    const s1 = await settle(env, {
      ...b, via: 'burst', kept, budget, at,
    });
    result.groups = b.groups.length;
    result.created += s1.created;
    result.added += s1.added;
    if (await causeDue(env, now)) {
      cause = true;
      const c = await causeGroups(env, now);
      const s2 = await settle(env, {
        ...c, via: 'cause', kept, budget, at,
      });
      result.causes = c.groups.length;
      result.created += s2.created;
      result.added += s2.added;
    }
    if (signalsOn(env)) {
      const a = await alertGroups(env, now);
      const s3 = await settle(env, {
        ...a, via: 'burst', kept, budget, at, alerts: true,
      });
      result.alerts = a.groups.length;
      result.created += s3.created;
      result.added += s3.added;
      result.added += await joinAlerts(env, await keptHunches(env, now), now, at);
    }
    // As written: what this run created and grew, and what people decided meanwhile.
    const fresh = await keptHunches(env, now);
    result.asked = await askPending(env, fresh, budget, at);
    result.signals = await lookUpSignals(env, fresh);
    result.told = await tellAgents(env, fresh, at);
  } catch (e) {
    result.result = 'error';
    result.error = e.message;
    cause = false;
  } finally {
    await release(env, run, result, { cause, now });
  }
  return result;
}

// ---- what people read and decide --------------------------------------------------------------

/**
 * A hunch as the viewer may see it (`canSee(key)`): its threads they may see named, with titles
 * and links, the others counted by team and kind of org only; its facts' values only where a
 * thread they may see names one; the change feed for Adobe's people only (`internal`).
 */
export async function hunchView(env, h, canSee, {
  internal = false, scopes = null, target = null, rank = true, entry = null,
} = {}) {
  const { members } = h;
  // The signals Adobe's people see, and an agent those of the scopes it reads.
  const seesScope = (scope) => internal && (!scopes || scopes.includes(scope));
  const visibleSignals = parse(h.signals, []).filter((e) => e && seesScope(e.scope));
  const episodeOf = new Map(parse(h.signals, []).filter((e) => e && e.grp).map((e) => [e.grp, e]));
  const keys = members.map((m) => m.entry);
  const info = keys.length ? await rows(env, `SELECT t.thread, t.org, t.team, t.source, t.channel_name,
      t.last_at, COALESCE(l.title, t.title) AS title, o.name AS org_name, o.icon AS org_icon,
      COALESCE(o.type, 'customer') AS org_type
    FROM threads t LEFT JOIN labels l ON l.thread = t.thread LEFT JOIN orgs o ON o.slug = t.org
    WHERE t.thread IN (SELECT value FROM json_each(?))`, JSON.stringify(keys)) : [];
  const byKey = new Map(info.map((r) => [r.thread, r]));
  const seen = new Set();
  const threads = [];
  for (const m of members.sort((a, b) => (b.score || 0) - (a.score || 0))) {
    const r = byKey.get(m.entry);
    const e = episodeOf.get(m.entry);
    if (!r && e) {
      // A feed's item: shown as its episode, to who sees its scope.
      const may = seesScope(e.scope);
      threads.push({
        thread: m.entry,
        signal: true,
        hub: true,
        score: m.score,
        p: m.p,
        shown: shownMember(m),
        dismissed: Boolean(m.dismissed_at),
        team: null,
        org_type: 'signal',
        source: e.source_kind,
        last_at: e.start,
        can_see: may,
        ...(may ? {
          title: e.title || null, source_name: e.source_name, scope: e.scope, url: e.url || null,
        } : {}),
      });
    }
    if (r) {
      // eslint-disable-next-line no-await-in-loop
      const may = Boolean(await canSee(m.entry));
      if (may) {
        seen.add(m.entry);
      }
      threads.push({
        thread: m.entry,
        ...(e ? { alert: true, count: e.count, usual: e.usual } : {}),
        hub: Boolean(m.hub),
        score: m.score,
        p: m.p,
        shown: shownMember(m),
        dismissed: Boolean(m.dismissed_at),
        team: r.team,
        org_type: r.org_type,
        source: r.source,
        last_at: r.last_at,
        can_see: may,
        ...(may ? {
          title: r.title || null,
          org: r.org,
          org_name: r.org_name || null,
          org_icon: r.org_icon || null,
          channel_name: r.channel_name || null,
        } : {}),
      });
    }
  }
  const central = threads.find((t) => t.can_see && t.thread === h.central)
    || threads.find((t) => t.can_see && t.shown && !t.hub) || threads.find((t) => t.can_see);
  const evidence = threads.filter((t) => t.shown && t.can_see && !t.hub && !t.signal);
  let signals = visibleSignals;
  if (!Number(h.alerts)) {
    signals = rank ? await rankHunchSignals(
      env,
      visibleSignals,
      evidence.map((t) => t.thread),
      scopes,
      target,
      entry,
    ) : visibleSignals.slice(0, 10);
  }
  const facts = parse(h.facts, []).map((f) => ((f.entries || []).some((e) => seen.has(e))
    ? { field: f.field, value: f.value, w: f.w } : { field: f.field, w: f.w }));
  return {
    id: h.id,
    via: h.via,
    alerts: Boolean(Number(h.alerts)),
    status: h.status,
    shown: shownHunch(h),
    p: h.p,
    first_at: h.first_at,
    last_at: h.last_at,
    orgs: h.orgs,
    title: central ? central.title : null,
    threads,
    count: threads.filter((t) => t.shown).length,
    unseen: threads.filter((t) => t.shown && !t.can_see).length,
    facts,
    // The signals, and what people wrote of it (a note may name any of its customers): Adobe's
    // people only (an agent: the signals of its scopes).
    ...(internal ? {
      signals,
      signals_at: h.signals_at || null,
      decided_by: h.decided_by || null,
      note: h.note || null,
    } : {}),
    decided_at: h.decided_at || null,
    version: h.updated_at,
  };
}

async function hunchRow(env, id) {
  const h = await env.DB.prepare('SELECT * FROM hunches WHERE id = ?').bind(String(id || '')).first();
  if (!h) {
    return null;
  }
  h.members = await rows(env, 'SELECT * FROM hunch_threads WHERE hunch = ?', h.id);
  return h;
}

/** The hunches of entry `keys` shown or decided by people, as the viewer sees them. */
export async function hunchesOf(env, keys, canSee, opts = {}) {
  if (!keys.length) {
    return [];
  }
  const ids = await rows(env, 'SELECT DISTINCT hunch FROM hunch_threads WHERE entry IN (SELECT value FROM json_each(?))', JSON.stringify(keys));
  // A hunch can predate a merge and name only a folded member. Prefer the anchor, but
  // share a ranking only between hunches using the same visible member of this entry.
  const entry = { keys, matches: new Map() };
  const out = [];
  for (const { hunch } of ids) {
    // eslint-disable-next-line no-await-in-loop
    const h = await hunchRow(env, hunch);
    if (h && (shownHunch(h) || h.status !== 'open')) {
      // eslint-disable-next-line no-await-in-loop
      out.push(await hunchView(env, h, canSee, { ...opts, entry }));
    }
  }
  return out;
}

/**
 * The hunches the viewer may see (at least one of its threads), newest activity first: `status`
 * `shown` (the default: open ones Clef said one problem of, and confirmed ones), or one of the
 * statuses; `since` an ISO time their last activity is after.
 */
export async function listHunches(env, canSee, {
  status = 'shown', since = null, limit = 20, internal = false, scopes = null,
} = {}) {
  const list = await rows(
    env,
    'SELECT * FROM hunches WHERE last_at >= ? ORDER BY last_at DESC LIMIT 200',
    since || iso(Date.now() - KEPT_DAYS * DAY),
  );
  const out = [];
  for (const h of list) {
    const want = status === 'shown' ? shownHunch(h) : (status === 'all' || h.status === status);
    if (want && out.length < limit) {
      // eslint-disable-next-line no-await-in-loop
      h.members = await rows(env, 'SELECT * FROM hunch_threads WHERE hunch = ?', h.id);
      // Keep list reads cheap; full views rank with the evidence their viewer can read.
      // eslint-disable-next-line no-await-in-loop
      const v = await hunchView(env, h, canSee, { internal, scopes, rank: false });
      if (v.threads.some((t) => t.can_see)) {
        out.push(v);
      }
    }
  }
  return out;
}

/** One hunch as the viewer sees it, or null where they may see none of its threads. */
export async function getHunch(env, id, canSee, opts = {}) {
  const h = await hunchRow(env, id);
  if (!h) {
    return null;
  }
  const v = await hunchView(env, h, canSee, opts);
  return v.threads.some((t) => t.can_see) ? v : null;
}

export const STATUSES = ['open', 'confirmed', 'dismissed', 'resolved'];

/**
 * A person's decision `{ id, status, version, note? }`: confirmed, dismissed, resolved, or open
 * again. Only from the version they read (`updated_at`): another write meanwhile is a conflict.
 * The caller checks that they are Adobe's and may see the hunch.
 */
export async function decideHunch(env, me, {
  id, status, version, note = null,
}) {
  if (!STATUSES.includes(status)) {
    return { error: `status is one of ${STATUSES.join(', ')}`, status: 400 };
  }
  const at = new Date().toISOString();
  const res = await env.DB.prepare(`UPDATE hunches SET status = ?, decided_by = ?, decided_at = ?,
      note = COALESCE(?, note), updated_at = ? WHERE id = ? AND updated_at = ?`)
    .bind(status, String(me.email || me.id), at, note ? String(note).slice(0, 500) : null, at, String(id || ''), String(version || ''))
    .run();
  if (!(res.meta && res.meta.changes)) {
    const h = await env.DB.prepare('SELECT id FROM hunches WHERE id = ?').bind(String(id || '')).first();
    return h ? { error: 'changed meanwhile: read it again', status: 409 } : { error: 'not found', status: 404 };
  }
  return {
    ok: true, id, status, version: at,
  };
}

/**
 * `{ id, thread, undo? }`: the thread is not part of the hunch (or, with `undo`, is after all).
 * The cron keeps it: the thread is never added again while the row says so.
 */
export async function dismissMember(env, me, { id, thread, undo = false }) {
  const by = undo ? null : String(me.email || me.id);
  const at = undo ? null : new Date().toISOString();
  const res = await env.DB.prepare(`UPDATE hunch_threads SET dismissed_by = ?, dismissed_at = ?
    WHERE hunch = ? AND entry = ?`).bind(by, at, String(id || ''), String(thread || '')).run();
  if (!(res.meta && res.meta.changes)) {
    return { error: 'not in this hunch', status: 404 };
  }
  const h = await hunchRow(env, id);
  if (h) {
    await env.DB.prepare('UPDATE hunches SET orgs = ?, updated_at = ? WHERE id = ?')
      .bind(orgsShown(h.members, Number(h.alerts)), new Date().toISOString(), h.id).run();
  }
  return {
    ok: true, id, thread, dismissed: !undo,
  };
}

/** The threads of a hunch the viewer may work (`mayWork(key)`) and that it shows: for fan-outs. */
export async function workableThreads(env, id, mayWork) {
  const h = await hunchRow(env, id);
  if (!h) {
    return null;
  }
  const out = [];
  for (const m of h.members.filter(shownMember)) {
    // eslint-disable-next-line no-await-in-loop
    if (await mayWork(m.entry)) {
      out.push(m.entry);
    }
  }
  return out;
}
