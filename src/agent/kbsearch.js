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

import { Type } from 'typebox';
import { basesOf, KB_RESULTS, searchBases } from '../kbsearch.js';
import { cleanQuery, queryVector, terms } from '../search.js';

/**
 * search_knowledge, the agents' search of their knowledge bases (src/agent/tools.js): the
 * concepts about a question or a few words, by meaning and by their words, as the inbox's
 * search finds them (src/kbsearch.js, over `kb_concepts` and their CONTENT vectors), for
 * git_read to read whole. It searches exactly the knowledge bases the agent may name
 * (`accessibleRepos`, src/agent/repos.js): its team's and its customer's, the other teams', and in
 * an individual channel the end user's (`kb-person`) instead of the customer's; never another
 * customer's, nor another end user's. GitHub repositories are not in it: git_grep reads those.
 * A concept written a moment ago is found by its words at once, by its meaning once the cron
 * made its vector (src/kbindex.js).
 */

/** How many concepts it answers at most, and by default. */
export const MAX_KNOWLEDGE_HITS = 20;
export const KNOWLEDGE_HITS = KB_RESULTS;

const nullable = (t) => Type.Union([t, Type.Null()]);

/**
 * What a codemode script gets, `{ query, searched, hits }`: `searched` the knowledge bases, by the
 * ids git_read takes, `matched` why a hit was found (`title`, `tags`, `description`, `text`: its
 * words, `topic`: its meaning). Without descriptions: the `codemode` section lists a tool's
 * declaration only while the cheapest tools fit (pi-durable's inline budget).
 */
export const KNOWLEDGE_RESULT = Type.Object({
  query: Type.String(),
  searched: Type.Array(Type.String()),
  hits: Type.Array(Type.Object({
    repo: Type.String(),
    path: Type.String(),
    title: Type.String(),
    type: nullable(Type.String()),
    description: nullable(Type.String()),
    snippet: nullable(Type.String()),
    matched: Type.Array(Type.String()),
    score: Type.Number(),
    writable: Type.Boolean(),
  })),
});

/**
 * The concepts about `query` in the knowledge bases of `repos` (accessibleRepos's, or one of
 * them), best first, at most `limit`: `{ query, searched, hits }` as KNOWLEDGE_RESULT, `repo` the
 * id the agent names it by; `{ error }` for a query without words.
 */
export async function searchKnowledge(env, repos, query, { limit = KNOWLEDGE_HITS } = {}) {
  const q = cleanQuery(query);
  if (!terms(q).length) {
    return { error: 'Say what you look for: a question, a sentence or a few words.' };
  }
  const kbs = (repos || []).filter((r) => r.kind === 'kb' && r.artifact);
  const byArtifact = new Map(kbs.map((r) => [r.artifact, r]));
  const searched = kbs.map((r) => r.id);
  if (!kbs.length) {
    return { query: q, searched, hits: [] };
  }
  const vector = queryVector(env, q);
  const bases = await basesOf(env, [...byArtifact.keys()]);
  const n = Math.max(1, Math.min(MAX_KNOWLEDGE_HITS, Number(limit) || KNOWLEDGE_HITS));
  const found = await searchBases(env, bases, q, { vector, limit: n });
  const hits = found.filter((h) => byArtifact.has(h.repo)).map((h) => ({
    repo: byArtifact.get(h.repo).id,
    path: h.path,
    title: h.title,
    type: h.type,
    description: h.description,
    snippet: h.snippet,
    matched: h.matched,
    score: h.score,
    writable: Boolean(byArtifact.get(h.repo).writable),
  }));
  return { query: q, searched, hits };
}

/** The knowledge bases searched, in a few words: the first ones by name, then how many more. */
function searchedText(searched) {
  const named = searched.slice(0, 3);
  const more = searched.length - named.length;
  return `${named.join(', ')}${more ? ` and ${more} other knowledge base${more === 1 ? '' : 's'}` : ''}`;
}

/** What the model reads of `searchKnowledge`'s answer. */
export function knowledgeText({ query, searched, hits }) {
  if (!searched.length) {
    return 'You have no knowledge base to search.';
  }
  if (!hits.length) {
    return `No concept about "${query}" in ${searchedText(searched)}. Try other words, or git_grep for an exact string.`;
  }
  const lines = [`${hits.length} concept${hits.length === 1 ? '' : 's'} about "${query}" in ${searchedText(searched)}, best first; git_read <repo> <path> reads one whole:`];
  hits.forEach((h, i) => {
    const what = [h.type, `matched ${h.matched.join(', ')}`].filter(Boolean).join('; ');
    lines.push('', `${i + 1}. ${h.repo} ${h.path}: ${h.title} (${what})`);
    if (h.description) {
      lines.push(`   ${h.description}`);
    }
    if (h.snippet) {
      lines.push(...h.snippet.split('\n').map((l) => `   | ${l}`.trimEnd()));
    }
  });
  return lines.join('\n');
}
