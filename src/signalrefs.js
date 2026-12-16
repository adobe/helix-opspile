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

import { parseDocument } from 'yaml';
import { isTopicId } from './areas.js';
import { isEntry, scalar, splitFrontmatter } from './agent/okf.js';
import { readBlobs, treeFiles } from './agent/repos.js';
import { feedDefinition } from './signalkinds.js';
import { GLOBAL, mayManage } from './signals.js';
import { personById } from './inboxperson.js';

// The index records intent. Only the bounded monitor job can act on it.
export const signalPath = (path) => isEntry(path) && /^(products|product-areas|sites)\/.+\.md$/.test(path);
const BLOBS = 20;
const MAX_FEEDS = 20;
const MAX_TOPICS = 8;
const MAX_URL = 2048;

/** Only these OKF types can name a public feed. Never a portal end user's KB. */
function eligible(kind, path, type) {
  if (!signalPath(path) || !['team', 'org'].includes(kind)) {
    return false;
  }
  return (type === 'Product' && kind === 'team' && /^products\/(?!categories\/)[^/]+\/[^/]+\.md$/.test(path))
    || (type === 'Product Area' && path.startsWith('product-areas/'))
    || (type === 'Site' && kind === 'org' && path.startsWith('sites/'));
}

/** Parse the top-level field only. No inferred subscriptions from links or OKF `sources`. */
export function conceptSignals(kind, path, text, kinds) {
  const fm = splitFrontmatter(text);
  if (!fm && signalPath(path) && String(text).startsWith('---')) {
    return { error: 'incomplete frontmatter' };
  }
  if (!fm || !/^["']?(?:signals|signal_topics)["']?[ \t]*:/m.test(fm.yaml)) {
    return { refs: [] };
  }
  const type = scalar(fm.yaml, 'type');
  if (!eligible(kind, path, type)) {
    return { error: 'signals belong on a team Product, a Product Area or a customer Site only' };
  }
  let entries;
  let topics;
  try {
    const doc = parseDocument(fm.yaml, { logLevel: 'silent' });
    if (!doc.errors.length && !doc.warnings.length && doc.get('type') === type) {
      if (doc.has('signal_topics')) {
        topics = doc.get('signal_topics', true)?.toJS(doc, { maxAliasCount: 0 }) ?? null;
      }
      entries = doc.get('signals', true)?.toJS(doc, { maxAliasCount: 0 });
    }
  } catch {
    // No YAML excerpts in logs or diagnostics (descriptions, provenance and URLs may be private).
  }
  if (!Array.isArray(entries) || entries.length > MAX_FEEDS) {
    return { error: `signals must be a YAML list of at most ${MAX_FEEDS} feeds` };
  }
  if (topics !== undefined) {
    if (type !== 'Product Area' || !Array.isArray(topics) || !topics.length
      || topics.length > MAX_TOPICS || topics.some((id) => typeof id !== 'string' || !isTopicId(id))) {
      return { error: `signal_topics needs 1 to ${MAX_TOPICS} topic paths on a Product Area` };
    }
    topics = [...new Set(topics)];
  }
  const refs = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object'
      || Object.keys(entry).some((k) => !['kind', 'url', 'monitor'].includes(k))
      || (entry.monitor !== undefined && typeof entry.monitor !== 'boolean')) {
      return { error: 'give kind, url and optionally monitor: true or false' };
    }
    const feed = feedDefinition(entry, kinds);
    if (feed.error || feed.url.length > MAX_URL) {
      return { error: feed.error || 'signal URL too long' };
    }
    const key = `${feed.kind}:${feed.url}`;
    if (entry.monitor && new URL(feed.url).search) {
      return { error: 'monitor only public URLs without query parameters' };
    }
    if (!refs.has(key) || entry.monitor) {
      refs.set(key, {
        path, ...feed, ...(entry.monitor ? { monitor: true } : {}), ...(topics ? { topics } : {}),
      });
    }
  }
  return { refs: [...refs.values()] };
}

/** Check the effective monitored set against each fresh clone, including deletes, not just the
 * proposed text. Only a manager in the editor or in this KB's own conversation can change it. */
export async function monitorProblem(env, repo, changes, before, after, actor) {
  const kind = repo.startsWith('kb-team-') ? 'team' : 'org';
  const monitored = (path, text) => {
    const result = conceptSignals(kind, path, text);
    if (result.error) {
      return null;
    }
    const feeds = result.refs.filter((r) => r.monitor).map((r) => [r.kind, r.url]);
    return JSON.stringify(feeds.sort());
  };
  if (changes.every(({ path }, i) => monitored(path, before[i]) === monitored(path, after[i]))) {
    return null;
  }
  const base = actor && env.DB && await env.DB.prepare(
    'SELECT kind, slug FROM kb_signal_scopes WHERE repo = ?',
  ).bind(repo).first();
  const me = base && (actor.me || await personById(env, actor.person));
  if (!me || !await mayManage(env, me, `${base.kind}:${base.slug}`)) {
    return 'Only a signal manager in this knowledge base or its chat may change monitoring. Keep existing monitors and omit monitor on new references.';
  }
  return null;
}

/** All candidate files from one immutable tree. An unread blob is not a removed declaration. */
async function snapshot(env, kb) {
  const tree = await treeFiles(env, kb.repo, signalPath, kb.head);
  if (tree.unchanged) {
    return {};
  }
  const refs = [];
  for (let i = 0; i < tree.files.length; i += BLOBS) {
    const files = tree.files.slice(i, i + BLOBS);
    // eslint-disable-next-line no-await-in-loop
    const texts = await readBlobs(env, kb.repo, files.map((f) => f.hash));
    for (const { hash, path } of files) {
      if (texts[hash] == null) {
        return { problem: `unreadable file: ${path}` };
      }
      const found = conceptSignals(kb.kind, path, texts[hash]);
      if (found.error) {
        return { problem: `${path}: ${found.error}` };
      }
      refs.push(...found.refs);
    }
  }
  return { head: tree.commit || '', refs: JSON.stringify(refs) };
}

/** Read the version BEFORE the tree. Even checking an unchanged head advances it: an older
 * compiler must not undo a push followed by a revert. A failure leaves the snapshot intact. */
export async function indexSignalRefs(env, repo) {
  const kb = await env.DB.prepare(`SELECT k.repo, k.kind, i.head, COALESCE(i.version, 0) AS version
    FROM kb_signal_scopes k LEFT JOIN kb_signal_index i ON k.repo = i.repo WHERE k.repo = ?`)
    .bind(repo).first();
  if (!kb) {
    return 'skipped';
  }
  const { head, refs, problem } = await snapshot(env, kb).catch(() => ({ problem: 'could not read repository' }));
  const saved = await env.DB.prepare(`INSERT INTO kb_signal_index
      (repo, version, checked_at, head, refs, problem) VALUES (?1, 1, ?2, ?3, COALESCE(?4, '[]'), ?5)
    ON CONFLICT (repo) DO UPDATE SET version = version + 1, checked_at = excluded.checked_at,
      head = COALESCE(?3, head), refs = COALESCE(?4, refs), problem = excluded.problem
    WHERE version = ?6`).bind(
    repo,
    new Date().toISOString(),
    head ?? null,
    refs ?? null,
    problem ?? null,
    kb.version,
  ).run();
  if (!saved.meta.changes) {
    return 'superseded';
  }
  if (problem) {
    return 'failed';
  }
  return refs ? 'compiled' : 'unchanged';
}

/** After a push use the current head, not a possibly stale local clone. */
export async function signalWrite(env, repo, changes) {
  if (env.SIGNALS && env.DB && env.ARTIFACTS && !repo.startsWith('kb-person-')
    && changes.some((c) => signalPath(c.path))) {
    await indexSignalRefs(env, repo);
  }
}

/** Bounded round robin, including empty repositories (an external push can populate one).
 * Bootstrap teams and populated KBs first. Even a broken repo takes its turn at the back. */
export async function syncSignalRefs(env, { limit = 30, parallel = 4 } = {}) {
  if (!env.SIGNALS || !env.DB || !env.ARTIFACTS) {
    return { skipped: true };
  }
  const { results } = await env.DB.prepare(`SELECT k.repo FROM kb_signal_scopes k
    LEFT JOIN kb_signal_index i ON i.repo = k.repo
    ORDER BY i.checked_at, k.kind = 'team' DESC, k.entries > 0 DESC, k.repo LIMIT ?`).bind(limit).all();
  const counts = {
    compiled: 0, failed: 0, unchanged: 0, superseded: 0, skipped: 0,
  };
  for (let i = 0; i < results.length; i += parallel) {
    // eslint-disable-next-line no-await-in-loop
    const outcomes = await Promise.allSettled(results.slice(i, i + parallel)
      .map(({ repo }) => indexSignalRefs(env, repo)));
    for (const r of outcomes) {
      counts[r.status === 'fulfilled' ? r.value : 'failed'] += 1;
    }
  }
  return counts;
}

/** Compare the last complete snapshots to current configuration, including paused sources.
 * Admin only: even a count by URL can reveal another scope's subscription. */
export async function signalDiscovery(env) {
  const [[refs, issues, coverage], configured] = await Promise.all([
    env.DB.batch([
      env.DB.prepare('SELECT repo, scope, path, kind, url FROM kb_signal_refs ORDER BY scope, path, kind, url'),
      env.DB.prepare(`SELECT k.repo, i.problem FROM kb_signal_scopes k JOIN kb_signal_index i
        ON i.repo = k.repo WHERE i.problem IS NOT NULL ORDER BY k.repo`),
      env.DB.prepare(`SELECT COUNT(*) AS total, COUNT(i.head) AS indexed FROM kb_signal_scopes k
        LEFT JOIN kb_signal_index i ON i.repo = k.repo`),
    ]),
    env.SIGNALS.prepare('SELECT scope, kind, url FROM sources WHERE url IS NOT NULL').all(),
  ]);
  const key = (f) => `${f.kind}:${f.url}`;
  const sources = new Map();
  for (const row of configured.results) {
    if (!sources.has(key(row))) {
      sources.set(key(row), new Set());
    }
    sources.get(key(row)).add(row.scope);
  }
  const totals = {
    own: 0, global: 0, other: 0, missing: 0,
  };
  const feeds = new Set();
  const declared = new Set();
  const references = refs.results.map((ref) => {
    feeds.add(key(ref));
    const scopes = sources.get(key(ref));
    let match = 'missing';
    if (scopes?.has(ref.scope)) {
      declared.add(`${ref.scope}:${key(ref)}`);
      match = 'own';
    } else if (scopes) {
      match = scopes.has(GLOBAL) ? 'global' : 'other';
    }
    totals[match] += 1;
    return { ...ref, match };
  });
  return {
    ...coverage.results[0],
    issues: issues.results,
    totals,
    feeds: feeds.size,
    references,
    unreferenced: configured.results.filter((row) => !declared.has(`${row.scope}:${key(row)}`)),
  };
}
