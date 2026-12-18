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

/*
 * The search box's names (src/searchnames.js): every customer, partner and vendor, channel and
 * person, asked for once (GET /api/search/names, which the browser keeps a while) and matched
 * here as you type, so that they are suggested at once, before the search answers and without
 * asking the Worker anything. ui/inbox.js draws them under the search box; one picked searches
 * for its threads (GET /api/search `in=`), from D1's indexes alone.
 *
 * - `load(get)`: the names, prepared to be matched, or null when they cannot be had (asked again
 *   once they are AGAIN_MS old, EMPTY_MS while there are none, the last ones answered meanwhile);
 * - `match(names, q, { scope })`: those that what is typed names, best first, at most MAX: each
 *   word typed is the start of a word of the name ("acm co" finds "ACME Corp"), or the name has
 *   it, spaces and punctuation aside ("acmecorp"), a channel by its group too (a Teams team's
 *   name: "acme" for its Main channel), the names of the inboxes of `scope` (team slugs) first,
 *   then the busiest;
 * - `fold(s)`: `s` as it is matched, without case or accents.
 */
globalThis.SearchNames = (() => {
  const MAX = 8;
  /** The names are asked for again after this long (the Worker's own are an hour old at most). */
  const AGAIN_MS = 10 * 60 * 1000;
  /** Or after this long while there are none (before the Worker's first build). */
  const EMPTY_MS = 60 * 1000;
  /** What a kind adds, all else being equal: a customer before its channel, people last. */
  const KIND = {
    org: 6, channel: 3, person: 4, account: 0,
  };
  /** A Teams team's default channel, which every team has: named by its team. */
  const DEFAULT_CHANNEL = /^(main|general)$/i;

  const fold = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const wordsOf = (s) => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const compact = (s) => wordsOf(s).join('');

  /** The answer of GET /api/search/names, ready to be matched. */
  function prepare(data) {
    const teams = Array.isArray(data?.teams) ? data.teams : [];
    const names = (Array.isArray(data?.names) ? data.names : [])
      .filter((n) => n && n.k && n.id && n.name)
      .map((n) => {
        // A customer is found by its slug too ("acme-corp" for "ACME Corporation").
        const also = n.k === 'org' && fold(n.id) !== fold(n.name) ? wordsOf(n.id) : [];
        // A channel by its group too, as its title has it (ui/inbox.js `channelTitle`): a Teams
        // channel as `acme Releases`, a team's default channel (Main, General) as the team alone.
        const group = n.k === 'channel' ? String(n.group || '').trim() : '';
        const forms = [n.name];
        if (group) {
          forms.push(`${group} ${n.name}`);
          if (DEFAULT_CHANNEL.test(String(n.name).trim())) forms.push(group);
        }
        return {
          ...n,
          words: [...(group ? wordsOf(group) : []), ...wordsOf(n.name), ...also],
          forms: forms.map((f) => ({ folded: fold(f).replace(/\s+/g, ' ').trim(), flat: compact(f) })),
          teamSet: new Set(n.teams || []),
        };
      });
    const orgs = new Map(names.filter((n) => n.k === 'org').map((n) => [n.id, n]));
    return {
      at: data?.at || null, teams, names, orgs,
    };
  }

  let asked = null; // { at, promise, last }
  /** The names (`prepare`d), asked for once and again after AGAIN_MS; null when they fail. */
  function load(get, now = Date.now()) {
    const wait = asked?.last && !asked.last.names.length ? EMPTY_MS : AGAIN_MS;
    if (asked && now - asked.at < wait) return asked.promise;
    const was = asked;
    const promise = get('/api/search/names').then(prepare).catch(() => was?.last || null);
    asked = { at: now, promise, last: was?.last || null };
    promise.then((p) => { if (p && asked?.promise === promise) asked.last = p; });
    // Until the new ones are here, the last ones answer.
    return was?.last ? Promise.resolve(was.last) : promise;
  }

  /**
   * How well `q` (its words, `qw`, and without spaces, `qc`) names `n`: 0 not at all, 100 its
   * very name.
   */
  function quality(n, qf, qw, qc) {
    if (n.forms.some((f) => f.folded === qf || f.flat === qc)) return 100;
    if (n.forms.some((f) => f.folded.startsWith(qf))) return 80;
    if (qw.every((w) => n.words.some((x) => x.startsWith(w)))) {
      return n.words[0]?.startsWith(qw[0]) ? 65 : 60;
    }
    if (qc.length >= 3 && n.forms.some((f) => f.flat.includes(qc))) return 30;
    return 0;
  }

  /** The names `q` names, best first, at most `limit`, those of the `scope` inboxes first. */
  function match(prepared, q, { scope = [], limit = MAX } = {}) {
    if (!prepared) return [];
    const qf = fold(q).replace(/\s+/g, ' ').trim();
    const qw = wordsOf(q);
    const qc = qw.join('');
    if (qc.length < 2) return [];
    const here = new Set((scope || []).map((s) => prepared.teams.indexOf(s)).filter((i) => i >= 0));
    const found = [];
    for (const n of prepared.names) {
      const how = quality(n, qf, qw, qc);
      if (how) {
        const inScope = [...n.teamSet].some((i) => here.has(i));
        found.push({
          n,
          score: how + (inScope ? 20 : 0) + KIND[n.k] + Math.min(15, Math.log2(1 + (n.n || 0)) * 3)
            - (n.archived ? 10 : 0),
          inScope,
        });
      }
    }
    return found.sort((a, b) => b.score - a.score || String(b.n.at || '').localeCompare(String(a.n.at || ''))
      || a.n.name.localeCompare(b.n.name))
      .slice(0, limit).map((f) => ({ ...f.n, inScope: f.inScope }));
  }

  /** What `in=` says for name `n`. */
  const ref = (n) => `${n.k}:${n.id}`;

  /** Forgets the names (tests). */
  const reset = () => { asked = null; };

  return {
    MAX, fold, prepare, load, match, ref, reset,
  };
})();
