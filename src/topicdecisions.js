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

import { modelProblem } from './agent/model.js';
import { agentStub } from './agent/stub.js';
import { mayWrite } from './kbaccess.js';
import { withAreaFields } from './areas.js';
import { parseEntry, withMovedFrom } from './catalog.js';
import { json } from './http.js';
import { KB_IO } from './topicconfirm.js';
import { jaccard, MATCH } from './topicdrafts.js';
import { slugOf } from './agent/topicdecision.js';

/*
 * Decisions the cron prepares (docs/ARCHITECTURE.md, "Topic maps", New and proposed;
 * docs/STATE-MACHINES.md, "Topic decisions"; docs/models/TopicDecision.tla). The proposals of the
 * Topics page that a person decides on (the catalog's: one product's cluster and a technology's
 * part; the balance engine's merges and splits of areas) are each handed to the agent of the
 * knowledge base they are about, in a session of its own that reads and writes nothing
 * (src/agent/topicdecision.js), which answers with a summary and a change. The change is kept here
 * for a person: the page shows it beside the proposal (`decision.prepared`, through
 * `preparedDecisions`), and a person applies or dismisses it (`decideProposal`). Nothing is
 * applied by itself.
 *
 * A row of `topic_decisions` is each time the agent is asked, written before it is asked, in one
 * statement with the check that its proposal's subject has no open row and no row newer than what
 * the run read: so two runs at once ask once. A proposal is the same from map to map while its
 * kind, subject and basis are and its threads are at MATCH (a catalog proposal's: the reconcile's
 * test of a cluster seen before), and the row of the same proposal is its prepared change. One
 * that changed (its threads moved, the catalog entry it is about was changed) has none, and is
 * asked again. A failure (no answer, a session that settled without one, a timeout) is never a
 * change: the proposal is asked again RETRY_MS after it.
 */

/** Decisions started a cron run (every twenty minutes) at most. */
export const DECISIONS_PER_RUN = 2;
/** A decision open this long ends as `timeout`, whatever the agent still does. */
export const MAX_DECISION_MS = 2 * 60 * 60 * 1000;
/** A proposal whose last decision failed is asked again this long after it. */
export const RETRY_MS = 6 * 60 * 60 * 1000;
/** An apply's claim held this long is taken to have died, and may be taken again. */
export const CLAIM_MS = 10 * 60 * 1000;
/** The threads a balance proposal's row keeps of its paths, for the agent to read. */
const BALANCE_THREADS = 200;

/** The catalog's kinds of `topic_candidates` (src/topicpage.js CATALOG_KINDS). */
export const CATALOG_KINDS = ['product', 'feature'];

const iso = (ms) => new Date(ms).toISOString();
const parse = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

// ---- the proposals ------------------------------------------------------------------------

/**
 * The catalog's proposals, as New and proposed lists them (src/topicpage.js `proposedTopics`):
 * those of the newest map that proposed any. Each `{ kind, key, subject, basis, threads, match,
 * team, customers, input }`: `team` the first team whose catalog has the technology (the admin
 * team's first), whose agent is asked, or null (none: nobody is asked); `basis` what the agent
 * reads of the catalog that a person may change: the entry's description and the ids under its
 * Product.
 */
export async function catalogProposals(env) {
  const { results: rows } = await env.DB.prepare(`SELECT map, cluster, kind, target, threads,
      customers FROM topic_candidates WHERE kind IN (SELECT value FROM json_each(?1))
      AND state = 'proposed' AND map = (SELECT MAX(map) FROM topic_candidates
        WHERE kind IN (SELECT value FROM json_each(?1)) AND state = 'proposed')
    ORDER BY customers DESC, cluster`).bind(JSON.stringify(CATALOG_KINDS)).all()
    .catch(() => ({ results: [] }));
  const ids = [...new Set((rows || []).map((c) => String(c.target || '').replace(/^tech:/, '')))];
  if (!ids.length) {
    return [];
  }
  const products = [...new Set(ids.map((id) => id.split('/').slice(0, 2).join('/')))];
  const [{ results: techs }, { results: under }] = await Promise.all([
    env.DB.prepare(`SELECT team, tech, name, description, product, path FROM tech_stack
      WHERE tech IN (SELECT value FROM json_each(?)) ORDER BY team = 'admin' DESC, team`)
      .bind(JSON.stringify(ids)).all(),
    env.DB.prepare(`SELECT DISTINCT p.value AS product, s.tech FROM json_each(?) p
      JOIN tech_stack s ON s.tech = p.value OR substr(s.tech, 1, length(p.value) + 1) = p.value || '/'
      ORDER BY s.tech`).bind(JSON.stringify(products)).all(),
  ]);
  const tech = new Map();
  for (const t of techs || []) {
    const had = tech.get(t.tech) || { ...t, teams: [] };
    if (t.path) {
      had.teams.push(t.team);
    }
    tech.set(t.tech, had);
  }
  return (rows || []).map((c) => {
    const id = String(c.target || '').replace(/^tech:/, '');
    const t = tech.get(id) || {
      name: id, description: '', product: null, teams: [],
    };
    const product = id.split('/').slice(0, 2).join('/');
    const threads = parse(c.threads, []);
    return {
      kind: c.kind,
      key: `${c.kind}:${c.map}:${c.cluster}`,
      subject: `tech:${id}`,
      basis: JSON.stringify({
        description: t.description || '',
        under: (under || []).filter((u) => u.product === product).map((u) => u.tech),
      }),
      threads,
      match: 'threads',
      team: t.teams[0] || null,
      customers: Number(c.customers) || 0,
      input: {
        kind: c.kind,
        tech: id,
        name: t.name || id,
        ...(t.product ? { product: t.product } : {}),
        threads: threads.length,
        customers: Number(c.customers) || 0,
      },
    };
  });
}

/**
 * The balance engine's proposals (src/topicbalance.js, `topic_balance`): those of its newest map
 * still `proposed`. Their key is the same from map to map, and what they propose (the paths, how
 * many parts) is their basis; their threads (a split's parts', then those Clef put in their
 * paths) are for the agent to read.
 * None while the table is not there.
 */
export async function balanceProposals(env) {
  const { results } = await env.DB.prepare(`SELECT * FROM topic_balance WHERE state = 'proposed'
      AND map = (SELECT MAX(map) FROM topic_balance)`).all().catch(() => ({ results: [] }));
  const out = [];
  for (const b of results || []) {
    const from = parse(b.from_paths, []);
    // A split's parts are their threads (`keys`, new every map) and counts, not named yet: what
    // the agent reads, and how many there are is what it is asked about.
    const parts = parse(b.parts, []).filter((x) => x && typeof x === 'object');
    const partKeys = parts.flatMap((x) => (Array.isArray(x.keys) ? x.keys : []));
    const paths = [...new Set([...from, b.into_path, b.path].filter(Boolean))];
    // eslint-disable-next-line no-await-in-loop
    const [{ results: keys }, owner] = await Promise.all([
      env.DB.prepare(`SELECT thread FROM thread_areas WHERE area IN (SELECT value FROM json_each(?))
        ORDER BY p DESC, thread LIMIT ?`).bind(JSON.stringify(paths), BALANCE_THREADS).all(),
      env.DB.prepare(`SELECT team FROM areas WHERE id IN (SELECT value FROM json_each(?))
        ORDER BY team = 'admin' DESC, team LIMIT 1`).bind(JSON.stringify(paths)).first(),
    ]);
    out.push({
      kind: 'balance',
      key: b.key,
      subject: b.key,
      basis: JSON.stringify({
        from, into: b.into_path || null, path: b.path || null, parts: parts.length,
      }),
      threads: [...new Set([...partKeys, ...(keys || []).map((k) => k.thread)])]
        .slice(0, BALANCE_THREADS),
      match: 'basis',
      team: owner?.team || null,
      customers: Number(b.customers) || 0,
      input: {
        kind: 'balance',
        move: b.kind,
        ...(b.level ? { level: b.level } : {}),
        ...(from.length ? { from } : {}),
        ...(b.into_path ? { into: b.into_path } : {}),
        ...(b.path ? { path: b.path } : {}),
        ...(parts.length ? {
          parts: parts.map((x) => ({
            threads: Number(x.threads) || 0, customers: Number(x.customers) || 0,
          })),
        } : {}),
        threads: Number(b.threads) || 0,
        customers: Number(b.customers) || 0,
        ...(b.why ? { why: String(b.why).slice(0, 300) } : {}),
      },
    });
  }
  return out;
}

/** Where the proposals come from: a new kind's source goes here, its prompt in KINDS. */
export const SOURCES = [catalogProposals, balanceProposals];

/** Every proposal of every source now. */
export async function allProposals(env, sources = SOURCES) {
  return (await Promise.all(sources.map((s) => s(env).catch(() => [])))).flat();
}

/** Whether decision row `row` is of proposal `p`: the same kind, subject, basis and threads. */
export function sameProposal(row, p) {
  return row.kind === p.kind && row.subject === p.subject && row.basis === p.basis
    && (p.match !== 'threads' || jaccard(parse(row.threads, []), p.threads) >= MATCH);
}

/** The rows of `proposals`' subjects, the newest first. */
async function rowsOf(env, proposals) {
  if (!proposals.length) {
    return [];
  }
  const subjects = JSON.stringify([...new Set(proposals.map((p) => p.subject))]);
  const kinds = new Set(proposals.map((p) => p.kind));
  const { results } = await env.DB.prepare(`SELECT id, kind, proposal, subject, basis, threads,
      team, started_at, submitted_at, ended_at, outcome, summary, change, deciding, decision,
      decided_at FROM topic_decisions
    WHERE subject IN (SELECT value FROM json_each(?)) ORDER BY id DESC`).bind(subjects).all();
  return (results || []).filter((r) => kinds.has(r.kind));
}

const FAILED = ['unanswered', 'timeout'];

/**
 * Of `proposals` and their subjects' `rows`, those due a decision at `now`, those never asked
 * first, then those whose decisions failed fewest times, then by customers: one with a team, no
 * row of its own done or decided, no open row of its subject (one at a time), and its last
 * failure RETRY_MS ago or more. Each with `seen`, its subject's newest row's id (0: none).
 */
export function dueDecisions(proposals, rows, now = Date.now()) {
  const out = [];
  for (const p of proposals) {
    const subject = rows.filter((r) => r.kind === p.kind && r.subject === p.subject);
    const mine = subject.filter((r) => sameProposal(r, p));
    const failed = mine.filter((r) => FAILED.includes(r.outcome));
    const last = failed.map((r) => Date.parse(r.ended_at)).sort((a, b) => b - a)[0];
    if (p.team && !subject.some((r) => !r.ended_at)
      && !mine.some((r) => r.outcome === 'done' || r.decision)
      && !(last && now - last < RETRY_MS)) {
      out.push({ ...p, seen: subject[0]?.id || 0, fails: failed.length });
    }
  }
  return out.sort((a, b) => a.fails - b.fails || b.customers - a.customers
    || a.key.localeCompare(b.key));
}

// ---- the cron -----------------------------------------------------------------------------

/** Hands decision `row` to its agent; `submitted_at` once it took it, else the error, kept open. */
async function submit(env, row, now) {
  const res = await (await agentStub(env, `kb:${row.team}:`)).topicDecision({
    id: row.id, team: row.team, input: parse(row.input, {}),
  }).catch((e) => ({ error: e.message }));
  if (!res || res.error) {
    await env.DB.prepare('UPDATE topic_decisions SET error = ? WHERE id = ? AND ended_at IS NULL')
      .bind(String(res?.error || 'no answer').slice(0, 500), row.id).run();
    return false;
  }
  await env.DB.prepare(`UPDATE topic_decisions SET submitted_at = COALESCE(submitted_at, ?),
      error = NULL WHERE id = ? AND ended_at IS NULL`).bind(iso(now), row.id).run();
  return true;
}

/** Ends decision `row` with `outcome` (a failure: no change), once, while it is open. */
async function end(env, row, now, outcome) {
  await env.DB.prepare(`UPDATE topic_decisions SET ended_at = ?, outcome = ?
    WHERE id = ? AND ended_at IS NULL`).bind(iso(now), outcome, row.id).run();
}

/**
 * The sweep of the open decisions: each open MAX_DECISION_MS ended as `timeout`; each unsubmitted
 * one asked again; each submitted one asked where it stands, and one whose session settled without
 * an answer (prepare_decision ends the row itself) ended as `unanswered`.
 */
export async function sweepDecisions(env, now = Date.now()) {
  const { results } = await env.DB.prepare(`SELECT id, team, input, started_at, submitted_at
    FROM topic_decisions WHERE ended_at IS NULL ORDER BY started_at, id LIMIT 20`).all();
  const counts = { open: 0, ended: 0, submitted: 0 };
  for (const row of results || []) {
    if (now - Date.parse(row.started_at) > MAX_DECISION_MS) {
      // eslint-disable-next-line no-await-in-loop
      await end(env, row, now, 'timeout');
      counts.ended += 1;
      // eslint-disable-next-line no-continue
      continue;
    }
    let state = { state: 'unknown' };
    if (row.submitted_at) {
      // eslint-disable-next-line no-await-in-loop
      state = await (await agentStub(env, `kb:${row.team}:`)).topicDecisionState({ id: row.id })
        .catch((e) => ({ state: 'error', error: e.message }));
    }
    if (state.state === 'settled') {
      // Its answer, had it given one, ended the row already: this one is a failure.
      // eslint-disable-next-line no-await-in-loop
      await end(env, row, now, 'unanswered');
      counts.ended += 1;
    } else if (state.state === 'unknown') {
      // eslint-disable-next-line no-await-in-loop
      counts.submitted += await submit(env, row, now) ? 1 : 0;
      counts.open += 1;
    } else {
      counts.open += 1;
    }
  }
  return counts;
}

/**
 * Starts the decision of proposal `p` (one of dueDecisions'): its row, in one statement with the
 * check that its subject has no open row and none newer than `p.seen`, what the run read, so two
 * runs at once start one, and none starts again what another just did. The row, or null.
 */
export async function startDecision(env, p, now = Date.now()) {
  return env.DB.prepare(`INSERT OR IGNORE INTO topic_decisions (kind, proposal, subject, basis,
      threads, input, team, started_at)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
    WHERE NOT EXISTS (SELECT 1 FROM topic_decisions WHERE kind = ?1 AND subject = ?3
      AND (ended_at IS NULL OR id > ?9))
    RETURNING id, team, input`).bind(
    p.kind,
    p.key,
    p.subject,
    p.basis,
    JSON.stringify(p.threads || []),
    JSON.stringify(p.input),
    p.team,
    iso(now),
    p.seen || 0,
  ).first();
}

/**
 * The cron's decisions (`kbDecisions`): the sweep, then up to DECISIONS_PER_RUN started of the
 * proposals due one.
 */
export async function runDecisions(env, now = Date.now(), sources = SOURCES) {
  if (!env.DB || !env.AGENTS || !env.AGENT_MODEL || modelProblem(env)) {
    return { skipped: 'agents off' };
  }
  const swept = await sweepDecisions(env, now);
  const proposals = await allProposals(env, sources);
  const due = dueDecisions(proposals, await rowsOf(env, proposals), now);
  let started = 0;
  for (const p of due) {
    if (started >= DECISIONS_PER_RUN) {
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    const row = await startDecision(env, p, now);
    if (row) {
      // eslint-disable-next-line no-await-in-loop
      await submit(env, row, now);
      started += 1;
    }
  }
  return {
    ...swept, proposals: proposals.length, due: due.length, started,
  };
}

// ---- the Topics page ----------------------------------------------------------------------

/** The page's prepared change of row `r` (the decisions contract's `decision.prepared`). */
const preparedOf = (r) => ({
  at: r.ended_at,
  by: `agent:${r.team}`,
  summary: r.summary,
  change: parse(r.change, null),
  commit: null,
});

/**
 * What the agent prepared for the proposals now (`proposals`, else every source's): `{ prepared,
 * decided }`, `prepared` a Map of each proposal's key to its newest done row's prepared change, of
 * the same proposal (sameProposal: one that changed since has none), as src/topicpage.js
 * `decisionOf` takes it; `decided` the keys of the proposals a person applied or dismissed here
 * (or is applying), which New and proposed lists no more.
 */
export async function preparedDecisions(env, proposals = null) {
  const list = proposals || await allProposals(env);
  const rows = await rowsOf(env, list).catch(() => []);
  const prepared = new Map();
  const decided = new Set();
  for (const p of list) {
    const mine = rows.filter((r) => sameProposal(r, p));
    if (mine.some((r) => r.decision || r.deciding)) {
      decided.add(p.key);
    }
    const done = mine.find((r) => r.outcome === 'done' && r.summary && r.change);
    if (done && preparedOf(done).change?.kind) {
      prepared.set(p.key, preparedOf(done));
    }
  }
  return { prepared, decided };
}

// ---- a person's apply or dismiss ----------------------------------------------------------

const quotedFile = (type, title, description, body) => withAreaFields(`---\ntype: ${type}\n---\n\n${body}\n`, { title, description });

/**
 * The writes that apply catalog change `change` of `team`'s knowledge base, read through `io`:
 * `{ changes, what }`, or `{ error, status }`. A Feature is created under its Product, which keeps
 * being asked (`asked: true`) where it had no Feature before (a first Feature makes a Product a
 * group that is not asked, src/catalog.js `compileCatalog`); a Product of its own is its Feature's
 * file moved (deleted, and created with its id in `moved_from`, so the compile moves what D1 keeps
 * of it), asked too, and its Features created under it. Every file it creates must not be there
 * (`create`) and every file it changes is the blob it read (`base`): a change that landed already,
 * or a person's edit in between, is a conflict, never written twice or over.
 */
export async function catalogWrites(env, team, change, io = KB_IO) {
  const repo = `kb-team-${team}`;
  const read = async (path) => {
    const f = await Promise.resolve(io.read(env, repo, path)).catch((e) => ({ error: e.message }));
    return f && !f.error ? { ...f, entry: parseEntry(path, f.text) } : null;
  };
  const note = 'Added from a decision prepared on the Topics page.';
  if (change.kind === 'feature') {
    const id = `${change.of}/${slugOf(change.name)}`;
    const product = await read(`products/${change.of}.md`);
    if (!product || product.entry?.type !== 'Product') {
      return { error: `${team}'s catalog has no Product ${change.of}`, status: 409 };
    }
    const { results: under } = await env.DB.prepare(`SELECT tech FROM tech_stack WHERE team = ?
      AND substr(tech, 1, length(?2) + 1) = ?2 || '/' LIMIT 1`).bind(team, change.of).all();
    const changes = [{
      path: `products/${id}.md`, content: quotedFile('Feature', change.name, change.description, note), create: true,
    }];
    if (!(under || []).length && product.entry.asked !== true) {
      changes.push({ path: product.path || `products/${change.of}.md`, content: withAreaFields(product.text, { asked: true }), base: product.hash });
    }
    return { changes, what: `Add the Feature ${change.name} to ${product.entry.title}` };
  }
  if (change.kind === 'product') {
    const from = change.moved_from;
    const id = `${from.split('/')[0]}/${slugOf(change.name)}`;
    const old = await read(`products/${from}.md`);
    if (!old || old.entry?.type !== 'Feature') {
      return { error: `${team}'s catalog has no Feature ${from}`, status: 409 };
    }
    const content = withMovedFrom(withAreaFields(old.text, {
      type: 'Product',
      title: change.name,
      description: change.description,
      ...((change.entries || []).length ? { asked: true } : {}),
    }), [from]);
    return {
      changes: [
        { path: `products/${from}.md`, delete: true, base: old.hash },
        { path: `products/${id}.md`, content, create: true },
        ...(change.entries || []).map((e) => ({
          path: `products/${id}/${slugOf(e.name)}.md`, content: quotedFile('Feature', e.name, e.description, note), create: true,
        })),
      ],
      what: `Make ${old.entry.title} a Product of its own, ${change.name}`,
    };
  }
  if (change.kind === 'keep') {
    return { error: 'a keep is not applied: dismiss it', status: 400 };
  }
  return { error: `a ${change.kind} is applied with the page's own actions`, status: 400 };
}

/**
 * Takes decision `row`'s claim for catalog proposal `key` (`<kind>:<map>:<cluster>`), in one
 * statement: nobody decided it or holds it (but a claim that died, CLAIM_MS old), and no newer map
 * proposes the catalog's changes, so the proposal read before is still the one the page shows.
 */
async function claim(env, row, key, now) {
  const mine = `${iso(now)} ${crypto.randomUUID()}`;
  const map = Number(String(key).split(':')[1]) || 0;
  const res = await env.DB.prepare(`UPDATE topic_decisions SET deciding = ?1 WHERE id = ?2
      AND decision IS NULL AND (deciding IS NULL OR deciding < ?3)
      AND NOT EXISTS (SELECT 1 FROM topic_candidates WHERE map > ?4 AND state = 'proposed'
        AND kind IN (SELECT value FROM json_each(?5)))`)
    .bind(mine, row.id, iso(now - CLAIM_MS), map, JSON.stringify(CATALOG_KINDS)).run();
  return res?.meta?.changes ? mine : null;
}

/**
 * POST /api/topics/decisions `{ key, at, action }`: a person applies (`apply`) or dismisses
 * (`dismiss`) the change prepared for catalog proposal `key`, as it was prepared at `at` (what
 * the page showed: a change prepared again since is a 409, with the new one). For whoever may
 * write the catalog's knowledge base (src/kbaccess.js `mayWrite`, as its editor). An apply is
 * one write of that knowledge base (catalogWrites), under a claim taken in one statement, so two
 * tabs at once apply once; a dismissal keeps the proposal off the page while it is the same one.
 */
export async function decideProposal(env, me, body, io = KB_IO, now = Date.now()) {
  if (me.readonly) {
    return json({ error: 'read-only while viewing as someone else' }, 403);
  }
  const action = String(body?.action || '');
  if (!['apply', 'dismiss'].includes(action)) {
    return json({ error: 'action is apply or dismiss' }, 400);
  }
  const proposals = (await catalogProposals(env)).filter((p) => p.key === String(body?.key || ''));
  if (!proposals.length) {
    return json({ error: 'the Topics page proposes that no more: a newer map has its own' }, 404);
  }
  const rows = await rowsOf(env, proposals);
  const p = proposals[0];
  const row = rows.find((r) => sameProposal(r, p) && r.outcome === 'done' && r.summary && r.change);
  if (!row) {
    return json({ error: 'nothing is prepared for it yet' }, 409);
  }
  if (row.ended_at !== String(body?.at || '')) {
    return json({ error: 'the agent prepared it again since: read the new one', prepared: preparedOf(row) }, 409);
  }
  if (!await mayWrite(env, me, { kind: 'team', slug: row.team })) {
    return json({ error: `the people of ${row.team} and the admin team change its catalog` }, 403);
  }
  const change = parse(row.change, {});
  const plan = action === 'apply' ? await catalogWrites(env, row.team, change, io) : null;
  if (plan?.error) {
    return json({ error: plan.error }, plan.status || 400);
  }
  const held = await claim(env, row, p.key, now);
  if (!held) {
    return json({ error: 'it is decided already, being applied, or a newer map proposes it again' }, 409);
  }
  const done = (decision, commit = null) => env.DB.prepare(`UPDATE topic_decisions SET
      decision = ?, decided_by = ?, decided_at = ?, decided_commit = ? WHERE id = ? AND deciding = ?`)
    .bind(decision, me.email, iso(now), commit, row.id, held).run();
  if (action === 'dismiss') {
    await done('dismissed');
    return json({ ok: true, key: p.key, decision: 'dismissed' });
  }
  const res = await Promise.resolve(io.write(env, `kb-team-${row.team}`, plan.changes, {
    message: `${plan.what}\n\nAs the agent prepared it: ${row.summary}\n\nOpspile-Editor: ${me.name || me.email}\nOpspile-Topic-Decision: ${row.id}`,
    by: `human:${me.email}`,
    at: iso(now),
    author: { name: me.name || me.email, email: me.email },
    logEntry: `**Update**: ${plan.what} (${me.name || me.email})`,
  })).catch((e) => ({ error: e.message }));
  if (!res || res.error || res.conflict) {
    // Nothing landed: the claim goes, and the person may try again.
    await env.DB.prepare(`UPDATE topic_decisions SET deciding = NULL WHERE id = ? AND deciding = ?
      AND decision IS NULL`).bind(row.id, held).run();
    return json({ error: res?.conflict || res?.error || 'not written' }, res?.conflict ? 409 : 400);
  }
  await done('applied', res.commit || null);
  return json({
    ok: true, key: p.key, decision: 'applied', commit: res.commit || null,
  });
}
