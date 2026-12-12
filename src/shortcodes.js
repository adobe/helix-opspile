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
  EMOJI_ALIASES, EMOJI_KEYWORDS, SKIN_TONES, SLACK_EMOJI,
} from './emoji.js';
import { emojiLookup, squash } from './emojinames.js';
import { CLEF, CLEF_MODEL } from './label.js';
import { appFor, slackApps } from './slackapps.js';

/**
 * `:shortcodes:` in a reply, as the platform it goes to wants them, before it is posted:
 *
 * - a name Slack knows stays; another platform's name or spelling becomes Slack's
 *   (`:facepalm:` is `:face_palm:`, `:thumbs-up:` is `:thumbsup:`; src/emojinames.js)
 * - a custom emoji of the workspace (one somebody reacted with, or on Slack one of
 *   `emoji.list`) stays as it is
 * - for any other name, Clef picks the closest emoji from a short list of candidates
 *   (`:completed:` is ✅), or none; then the name stays as typed. On Slack only once its
 *   custom emoji are known: until then the name could be one of them.
 *
 * Slack gets `:name:`, Teams and Discord the character. Code and addresses are left alone.
 *
 * The inbox shows what `emoji.list` says too (`workspaceEmoji`): a custom emoji as its image,
 * and for a name without one the emoji Clef picks, marked as close only (`closestEmoji`).
 */

// Clef is asked about at most this many names per reply, each once per isolate.
export const MAX_ASK = 3;
export const CLEF_TIMEOUT_MS = 2500;
export const SUGGEST_TIMEOUT_MS = 4000;
export const MIN_CLEF = 0.5;
const MAX_SIMILAR = 8;
const MAX_CANDIDATES = 16;
const CACHE_MAX = 500;
const CUSTOM_TTL_MS = 10 * 60 * 1000;
// Slack's emoji.list again after a failure (no `emoji:read`, Slack down) after this long.
const LIST_RETRY_MS = 60 * 1000;
const LIST_TIMEOUT_MS = 2000;

/**
 * Emoji people mean most in a reply; always candidates, after the names that look alike.
 */
export const COMMON = [
  'white_check_mark', 'heavy_check_mark', 'x', '+1', '-1', 'eyes', 'pray', 'tada', 'rocket',
  'heart', 'joy', 'face_palm', 'thinking_face', 'warning', 'fire', 'wave',
];

/** A `:name:`, with an optional `::skin-tone-N`, not inside a word, a time or a URL. */
const CODE = /(?<![\p{L}\p{N}]):([a-z0-9_+-]{1,60}(?:::skin-tone-[2-6])?):(?![\p{L}\p{N}])/gu;
/** A fence's line, after `>` quote markers and indentation: ``` or ~~~, or longer. */
const FENCE = /^(?:[ \t]*>)*[ \t]*(`{3,}|~{3,})(.*?)\r?\n?$/;
/**
 * What a text block's inline scan stops at: an escaped character, a run of backticks, an
 * autolink, a link's destination, a bare address (`https://…`, `www.…`).
 */
const INLINE = /\\[\s\S]|`+|<[a-z][a-z0-9+.-]{1,31}:[^\s<>]*>|\]\((?:<[^<>\n]*>|(?:[^\s()\\]|\\.|\((?:[^\s()\\]|\\.)*\))*)|(?<![\p{L}\p{N}+.-])(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]*/giu;

/** `chunks` (`{ s, code }`) as alternating parts: text first, code at odd indices. */
function alternate(chunks) {
  const parts = [''];
  for (const { s, code } of chunks) {
    if (s) {
      if ((parts.length % 2 === 0) === code) {
        parts[parts.length - 1] += s;
      } else {
        parts.push(s);
      }
    }
  }
  return parts;
}

/** A text block's code spans and addresses (code) and the rest (not), as chunks. */
function inline(text, out) {
  let at = 0;
  INLINE.lastIndex = 0;
  for (let m = INLINE.exec(text); m; m = INLINE.exec(text)) {
    const [s] = m;
    let end = m.index + s.length;
    if (s[0] === '\\') {
      // eslint-disable-next-line no-continue
      continue;
    }
    if (s[0] === '`') {
      // A span ends at the next run of as many backticks, within the paragraph.
      const close = new RegExp(`(?<!\`)\`{${s.length}}(?!\`)`, 'g');
      close.lastIndex = end;
      const c = close.exec(text);
      if (!c || /\n[ \t]*\n/.test(text.slice(end, c.index))) {
        // eslint-disable-next-line no-continue
        continue;
      }
      end = c.index + s.length;
      INLINE.lastIndex = end;
    }
    out.push(
      { s: text.slice(at, m.index), code: false },
      { s: text.slice(m.index, end), code: true },
    );
    at = end;
  }
  out.push({ s: text.slice(at), code: false });
}

/**
 * `text` (Markdown) in parts, those at odd indices left alone: CommonMark's fenced code
 * (``` or ~~~ of any length, to a closing fence at least as long or the end), code spans
 * (a run of backticks to the next run of as many), autolinks, link destinations and bare
 * addresses.
 */
export function codeParts(text) {
  const chunks = [];
  let block = '';
  let fence = null;
  for (const line of String(text).split(/(?<=\n)/)) {
    const m = FENCE.exec(line);
    if (fence) {
      chunks.push({ s: line, code: true });
      if (m && !m[2].trim() && m[1][0] === fence[0] && m[1].length >= fence.length) {
        fence = null;
      }
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      inline(block, chunks);
      block = '';
      [, fence] = m;
      chunks.push({ s: line, code: true });
    } else {
      block += line;
    }
  }
  inline(block, chunks);
  return alternate(chunks);
}

const lookup = emojiLookup(SLACK_EMOJI, EMOJI_ALIASES, SKIN_TONES);

/** The character of a Slack name, with its skin tone. */
export function emojiChar(name) {
  const [base, tone] = String(name).split('::skin-tone-');
  const c = SLACK_EMOJI[base];
  if (!c || !tone || !SKIN_TONES.includes(base)) {
    return c;
  }
  const [first, ...rest] = [...c];
  if (rest[0] === '\uFE0F') {
    rest.shift();
  }
  return [first, String.fromCodePoint(0x1f3fb + Number(tone) - 2), ...rest].join('');
}

// Slack's name of each emoji character, without variation selectors: the first name wins.
let charNames = null;
const bare = (c) => c.replace(/\uFE0F/g, '');

/**
 * Slack's name of an emoji as someone writes it: a name in any platform's spelling, with or
 * without colons (`:thumbs-up:` is `+1`), or the character itself (👍, 👍🏽 is
 * `+1::skin-tone-4`). Undefined for anything Slack has no standard emoji for.
 */
export function slackEmojiName(emoji) {
  const e = String(emoji || '').trim();
  // eslint-disable-next-line no-control-regex
  if (!/[^\x00-\x7f]/.test(e)) {
    return lookup(e.replace(/^:(.*):$/, '$1'));
  }
  if (!charNames) {
    charNames = new Map();
    for (const [name, c] of Object.entries(SLACK_EMOJI)) {
      if (!charNames.has(bare(c))) {
        charNames.set(bare(c), name);
      }
    }
  }
  const tone = /[\u{1F3FB}-\u{1F3FF}]/u.exec(e);
  const name = charNames.get(bare(e.replace(/[\u{1F3FB}-\u{1F3FF}]/u, '')));
  if (!name || !tone) {
    return name;
  }
  return SKIN_TONES.includes(name)
    ? `${name}::skin-tone-${tone[0].codePointAt(0) - 0x1f3fb + 2}` : name;
}

// Names to compare a typed name with, and words, per emoji (its Slack name).
let index = null;
function emojiIndex() {
  if (!index) {
    const other = new Map();
    for (const [a, to] of Object.entries(EMOJI_ALIASES)) {
      other.set(to, [...(other.get(to) || []), a]);
    }
    index = Object.entries(EMOJI_KEYWORDS).map(([name, keywords]) => ({
      name,
      names: [name, ...(other.get(name) || [])].map(squash),
      words: new Set([name, ...(other.get(name) || []), keywords].join(' ')
        .toLowerCase().split(/[^\p{L}\p{N}+]+/u).filter((w) => w.length > 1)),
    }));
  }
  return index;
}

function bigrams(s) {
  const out = new Map();
  for (let i = 0; i < s.length - 1; i += 1) {
    const b = s.slice(i, i + 2);
    out.set(b, (out.get(b) || 0) + 1);
  }
  return out;
}

/** Dice's coefficient of two strings' letter pairs: 1 for the same, 0 for nothing alike. */
export function similarity(a, b) {
  if (a === b) {
    return 1;
  }
  const x = bigrams(a);
  const y = bigrams(b);
  let both = 0;
  for (const [k, n] of x) {
    both += Math.min(n, y.get(k) || 0);
  }
  const total = Math.max(0, a.length - 1) + Math.max(0, b.length - 1);
  return total ? (2 * both) / total : 0;
}

/** A typed word and a keyword: the same, or one the other's stem (`complete`, `completed`). */
function wordMatch(w, k) {
  if (w === k) {
    return 1;
  }
  let i = 0;
  while (i < w.length && i < k.length && w[i] === k[i]) {
    i += 1;
  }
  return i >= 4 && i >= 0.75 * Math.min(w.length, k.length) ? 0.8 : 0;
}

/**
 * Emoji `code` (a name nobody has) may stand for: the most alike by name or keyword, then
 * COMMON, at most MAX_CANDIDATES Slack names.
 */
export function candidates(code) {
  const typed = squash(code);
  const words = [...new Set([typed, ...code.toLowerCase().split(/[_-]+/)])]
    .filter((w) => w.length > 1);
  const scored = emojiIndex().map((e) => {
    let score = Math.max(...e.names.map((n) => similarity(typed, n)));
    for (const w of words) {
      for (const k of e.words) {
        score = Math.max(score, 0.9 * wordMatch(w, k));
      }
    }
    return { name: e.name, score };
  }).filter((e) => e.score >= 0.35).sort((a, b) => b.score - a.score)
    .slice(0, MAX_SIMILAR)
    .map((e) => e.name);
  return [...new Set([...scored, ...COMMON])].slice(0, MAX_CANDIDATES);
}

// Clef's answers by typed name: a Slack name, or null for none.
const answers = new Map();
// Clef's rankings for the composer's suggestions, by what was typed.
const rankings = new Map();
// Custom emoji by workspace (`<source>:<tenant>`): `{ names, at }`.
const customs = new Map();
// Slack's `emoji.list` by app (its `key`, src/slackapps.js): `{ list, at }`, `list` null
// while Slack does not say.
const slackLists = new Map();

/** Forgets what Clef said and which custom emoji there are (for tests). */
export function forget() {
  answers.clear();
  rankings.clear();
  customs.clear();
  slackLists.clear();
}

function remember(code, name, cache = answers) {
  if (cache.size >= CACHE_MAX) {
    cache.delete(cache.keys().next().value);
  }
  cache.set(code, name);
  return name;
}

/** The choices of a Clef question over `list` (Slack names): `e<i>` for `list[i]`. */
function emojiCriteria(list) {
  const criteria = {};
  list.forEach((name, i) => {
    criteria[`e${i}`] = `${emojiChar(name)} :${name}: (${EMOJI_KEYWORDS[name] || name})`;
  });
  return criteria;
}

/** `run()`, or null once `timeoutMs` passed. */
async function inTime(run, timeoutMs) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Clef: the emoji `code` stands for, as a Slack name from `list`, or null when it is none of
 * them, Clef is not sure enough, or does not answer in time.
 */
export async function askClef(env, code, list, timeoutMs = CLEF_TIMEOUT_MS) {
  if (answers.has(code)) {
    return answers.get(code);
  }
  const criteria = {
    none: 'None of these emoji: the name means something else',
    ...emojiCriteria(list),
  };
  try {
    const res = await inTime(() => env.AI.run(CLEF, {
      model: CLEF_MODEL,
      state: `A person wrote the emoji shortcode :${code}: in a chat message, but no emoji has`
        + ' that name.',
      questions: {
        emoji: {
          type: 'choice',
          instructions: `Which emoji did the person mean with :${code}:?`,
          criteria,
        },
      },
    }), timeoutMs);
    if (!res) {
      // Too slow this time: not remembered, so a later reply asks again.
      return null;
    }
    const a = res.answers && res.answers.emoji;
    const p = a && ((a.probabilities && a.probabilities[a.choice]) ?? a.confidence ?? 0);
    const i = a && /^e(\d+)$/.exec(a.choice || '');
    return remember(code, i && p >= MIN_CLEF ? list[Number(i[1])] : null);
  } catch (e) {
    console.log(JSON.stringify({ route: 'shortcodes', error: String(e && e.message) }));
    return null;
  }
}

// Rankings are the same for everyone: kept in the data center's cache (the Cache API) for a
// day too, so other isolates, and other people typing the same, do not ask Clef again.
const RANKING_TTL_S = 24 * 60 * 60;
const rankingUrl = (q) => `https://opspile.invalid/emoji-ranking/v1?q=${encodeURIComponent(q)}`;
const colo = () => (typeof caches !== 'undefined' && caches.default) || null;

async function cachedRanking(q) {
  try {
    const hit = await colo()?.match(rankingUrl(q));
    const ranked = hit && await hit.json();
    return Array.isArray(ranked) ? ranked : null;
  } catch {
    return null;
  }
}

function keepRanking(q, ranked, waitUntil) {
  const cache = colo();
  if (!cache || !ranked.length) {
    return;
  }
  const put = cache.put(rankingUrl(q), new Response(JSON.stringify(ranked), {
    headers: { 'content-type': 'application/json', 'cache-control': `max-age=${RANKING_TTL_S}` },
  })).catch(() => {});
  if (waitUntil) {
    waitUntil(put);
  }
}

/**
 * The composer's emoji suggestions for `typed`, what follows a `:` being typed: the
 * `candidates` of it, as Slack names, most likely first by Clef's probabilities, all of them
 * (no threshold: the composer fills its list with them after the names that have `typed`
 * in them). Empty when Clef fails or takes longer than `timeoutMs`; rankings are remembered,
 * in the isolate and in the data center's cache (kept there in `waitUntil`, where given).
 */
export async function rankEmoji(env, typed, timeoutMs = SUGGEST_TIMEOUT_MS, { waitUntil } = {}) {
  const q = String(typed || '').toLowerCase().replace(/^:+|:+$/g, '').slice(0, 60);
  if (!env.AI || q.length < 2 || !/[a-z]/.test(q)) {
    return [];
  }
  if (rankings.has(q)) {
    return rankings.get(q);
  }
  const cached = await cachedRanking(q);
  if (cached) {
    return remember(q, cached, rankings);
  }
  const list = candidates(q);
  try {
    const res = await inTime(() => env.AI.run(CLEF, {
      model: CLEF_MODEL,
      state: `A person is typing an emoji shortcode in a chat message and has typed :${q} so`
        + ' far; they have not finished the name, and may not know its exact spelling.',
      questions: {
        emoji: {
          type: 'choice',
          instructions: `Which emoji is the person most likely looking for with :${q}?`,
          criteria: emojiCriteria(list),
        },
      },
    }), timeoutMs);
    const a = res && res.answers && res.answers.emoji;
    if (!a) {
      return [];
    }
    const p = a.probabilities || { [a.choice]: a.confidence ?? 1 };
    const ranked = list.map((name, i) => ({ name, p: Number(p[`e${i}`]) || 0 }))
      .sort((x, y) => y.p - x.p) // stable: candidates' order where Clef is unsure
      .map((e) => e.name);
    keepRanking(q, ranked, waitUntil);
    return remember(q, ranked, rankings);
  } catch (e) {
    console.log(JSON.stringify({ route: 'emoji', error: String(e && e.message) }));
    return [];
  }
}

/**
 * What `emoji.list` answers (name → image address, or `alias:<name>`): `names`, all of them;
 * `images`, the address of each, aliases followed; `aliases`, those of a standard emoji, as
 * its Slack name.
 */
function readList(emoji) {
  const images = {};
  const aliases = {};
  const has = (n) => Object.hasOwn(emoji, n);
  for (const name of Object.keys(emoji)) {
    let to = name;
    const seen = new Set();
    while (has(to) && String(emoji[to]).startsWith('alias:') && !seen.has(to)) {
      seen.add(to);
      to = String(emoji[to]).slice('alias:'.length);
    }
    if (!has(to)) {
      const standard = lookup(to);
      if (standard) {
        aliases[name] = standard;
      }
    } else if (String(emoji[to]).startsWith('https://')) {
      images[name] = emoji[to];
    }
  }
  return { names: Object.keys(emoji), images, aliases };
}

/**
 * The custom emoji of the Slack org of a tenant's app (`emoji.list` with its bot token, bot
 * scope `emoji:read`; `readList`; `who` a tenant or an app, none: the first), or null when
 * Slack does not say; remembered, a failure for less long. Every Slack thread opspile has of
 * that app is in that workspace (or org), but a Slack Connect channel's other side has emoji
 * of its own that this does not list.
 */
async function slackEmoji(env, who) {
  const app = appFor(env, who);
  if (!app.botToken) {
    return null;
  }
  const kept = slackLists.get(app.key);
  if (kept && Date.now() - kept.at < (kept.list ? CUSTOM_TTL_MS : LIST_RETRY_MS)) {
    return kept.list;
  }
  let list = null;
  try {
    const data = await inTime(async () => {
      const res = await fetch('https://slack.com/api/emoji.list', {
        headers: { authorization: `Bearer ${app.botToken}` },
      });
      return res.json();
    }, LIST_TIMEOUT_MS);
    if (!data || !data.ok || !data.emoji || typeof data.emoji !== 'object') {
      throw new Error(`slack emoji.list: ${data ? data.error : 'timeout'}`);
    }
    list = readList(data.emoji);
  } catch (e) {
    console.log(JSON.stringify({ route: 'shortcodes', error: String(e && e.message) }));
  }
  slackLists.set(app.key, { list, at: Date.now() });
  return list;
}

/**
 * The custom emoji of every Slack org, as one list (`readList`'s): a name two orgs have is the
 * oldest app's. Null when no org's list came; a list that did not come is left out.
 */
async function allSlackEmoji(env) {
  const lists = (await Promise.all(slackApps(env).filter((a) => a.botToken)
    .map((a) => slackEmoji(env, a)))).filter(Boolean);
  if (lists.length < 2) {
    return lists[0] || null;
  }
  const out = { names: [], images: {}, aliases: {} };
  for (const l of [...lists].reverse()) {
    Object.assign(out.images, l.images);
    Object.assign(out.aliases, l.aliases);
  }
  out.names = [...new Set(lists.flatMap((l) => l.names))];
  return out;
}

/**
 * For the inbox, Slack's custom emoji, every org's (`allSlackEmoji`): `images` (name →
 * address), `aliases` (name → the Slack name of the standard emoji it stands for), and
 * `complete`, whether Slack said.
 */
export async function workspaceEmoji(env) {
  const list = await allSlackEmoji(env);
  return {
    images: list ? list.images : {}, aliases: list ? list.aliases : {}, complete: Boolean(list),
  };
}

/**
 * For the inbox, emoji for `names` that have neither a character nor an image: name → the
 * Slack name Clef picks, without those it does not. At most MAX_ASK names; only once Slack's
 * list is known, since a name may be on it.
 */
export async function closestEmoji(env, names) {
  const list = await allSlackEmoji(env);
  if (!env.AI || !list) {
    return {};
  }
  const own = new Set(list.names);
  const ask = [...new Set(names)]
    .filter((c) => /^[a-z0-9_+-]{2,60}$/.test(c) && /[a-z]/.test(c) && !own.has(c) && !lookup(c))
    .slice(0, MAX_ASK);
  const found = await Promise.all(ask.map((code) => askClef(env, code, candidates(code))));
  return Object.fromEntries(ask.map((code, i) => [code, found[i]]).filter(([, name]) => name));
}

/**
 * The workspace's own emoji: `{ names, all }`. `names` are those opspile has seen, the names
 * people reacted with that are not standard ones (Slack stores the name, Discord `:name:`),
 * and on Slack those of `emoji.list`; `all` whether that is all of them (Slack's list came).
 */
async function customEmoji(env, source, tenant) {
  const k = `${source}:${tenant}`;
  const hit = customs.get(k);
  if (hit && Date.now() - hit.at < (hit.all || source !== 'slack' ? CUSTOM_TTL_MS : LIST_RETRY_MS)) {
    return hit;
  }
  const names = new Set();
  const [listed] = await Promise.all([
    source === 'slack' ? slackEmoji(env, tenant) : null,
    (async () => {
      try {
        const { results } = await env.DB.prepare(`SELECT DISTINCT emoji FROM reactions
          WHERE thread >= ? AND thread < ? LIMIT 5000`).bind(`${k}:`, `${k};`).all();
        for (const r of results || []) {
          names.add(String(r.emoji).replace(/^:|:$/g, '').split('::skin-tone-')[0]);
        }
      } catch {
        // None known.
      }
    })(),
  ]);
  for (const name of listed ? listed.names : []) {
    names.add(name);
  }
  const own = { names, all: Boolean(listed), at: Date.now() };
  customs.set(k, own);
  return own;
}

/**
 * `text` (Markdown) with its emoji names as `source` (slack, teams, discord) shows them:
 * `{ text, changed }`, `changed` a list of `{ from, to }` (typed name, Slack name). `tenant`
 * is the workspace, whose custom emoji count as known. With `clef: false`, names nobody has
 * stay as they are; `timeoutMs` is how long Clef may take.
 */
export async function resolveShortcodes(env, text, {
  source, tenant, clef = true, timeoutMs = CLEF_TIMEOUT_MS,
} = {}) {
  const body = String(text || '');
  const parts = codeParts(body);
  const typed = new Set();
  parts.forEach((p, i) => {
    if (i % 2 === 0) {
      for (const m of p.matchAll(CODE)) {
        typed.add(m[1]);
      }
    }
  });
  if (!typed.size) {
    return { text: body, changed: [] };
  }
  // Typed name → Slack name, or null to leave it.
  const to = new Map();
  const unknown = [];
  for (const code of typed) {
    const name = lookup(code);
    if (name) {
      to.set(code, name);
    } else {
      unknown.push(code);
    }
  }
  // On Slack, a name nobody has may be a custom emoji nobody reacted with: Clef may replace
  // it only once the workspace's own emoji are all known.
  let guess = source !== 'slack';
  if (unknown.length && tenant) {
    const own = await customEmoji(env, source, tenant);
    guess = guess || own.all;
    unknown.splice(0, unknown.length, ...unknown.filter((c) => {
      if (own.names.has(c.split('::skin-tone-')[0])) {
        to.set(c, null);
        return false;
      }
      return true;
    }));
  }
  // Clef only for what looks like a name: letters, more than one character.
  const ask = clef && guess && env.AI
    ? unknown.filter((c) => /[a-z]/.test(c) && c.length > 1) : [];
  await Promise.all(ask.slice(0, MAX_ASK).map(async (code) => {
    const name = await askClef(env, code, candidates(code), timeoutMs);
    if (name) {
      to.set(code, name);
    }
  }));
  const changed = [];
  const out = parts.map((p, i) => (i % 2 ? p : p.replace(CODE, (m, code) => {
    const name = to.get(code);
    if (!name) {
      return m;
    }
    const c = emojiChar(name);
    const now = source === 'slack' || !c ? `:${name}:` : c;
    if (now !== m) {
      changed.push({ from: code, to: name });
    }
    return now;
  }))).join('');
  return { text: out, changed };
}
