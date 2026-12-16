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
 * What the converters of message bodies to markdown share (Teams HTML is src/html.js, Slack
 * src/slackmd.js, Discord src/discordmd.js; src/mdast.js writes their trees; markdown to Slack
 * mrkdwn is src/mrkdwn.js), and quotes.
 */

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/**
 * A URL as a markdown link destination. CommonMark ends a destination at a space or an
 * unbalanced parenthesis, and what reads links in messages takes them without `<…>`: those
 * are percent-encoded.
 */
export function mdUrl(url) {
  const s = String(url || '');
  let depth = 0;
  const balanced = [...s].every((c) => {
    depth += { '(': 1, ')': -1 }[c] || 0;
    return depth >= 0;
  }) && depth === 0;
  return s.replace(balanced ? /[\s<>]/g : /[\s<>()]/g, (c) => ({ '(': '%28', ')': '%29' }[c]
    || encodeURIComponent(c)));
}

/**
 * A channel named in a message: `#name`, or `#C…` (a Slack channel id, where Slack sent no
 * name), not inside a word, a URL (`/#…`), an entity (`&#39;`) or `##`. Names are what the
 * platforms allow: letters, digits, `-`, `_` and `.`, not ending in `-` or `.` (`#general.`
 * ends a sentence). src/channelrefs.js resolves them.
 */
export const CHANNEL_REF = /(^|[^\p{L}\p{N}_&/#])#([\p{L}\p{N}](?:[\p{L}\p{N}_.-]*[\p{L}\p{N}_])?)/gu;

/** A markdown link: brackets in the label are escaped, the URL is a safe destination. */
/** Width × height as an image title, so the inbox can reserve the space before it loads. */
export const sizeTitle = (w, h) => {
  const W = Math.round(Number(w));
  const H = Math.round(Number(h));
  return W > 0 && H > 0 && W < 100000 && H < 100000 ? `${W}x${H}` : null;
};

export const mdLink = (label, url, image = false, size = null) => `${image ? '!' : ''}[${String(label).replace(/[[\]\\]/g, '\\$&')}](${mdUrl(url)}${image && size ? ` "${size}"` : ''})`;

/**
 * The title of the link a quoted message starts with (quoteMarkdown): the inbox shows such a
 * quote as a card of the message, not as text someone quoted by hand.
 */
export const QUOTE_TITLE = 'Quoted message';

/** A quote's first line: `> [author](link "Quoted message, <ISO time>")`. */
export const QUOTE_HEAD = /^> \[((?:\\.|[^\]\\\n])*)\]\((\S+) "Quoted message(?:, ([^"\n]*))?"\)[ \t]*$/;

/**
 * Where the fenced code blocks of markdown lines are, as CommonMark has them: for each line,
 * `'open'` or `'close'` (its fence opens or closes one), `'code'` (it is inside one) or null.
 * A fence is three or more backticks or tildes, indented up to three spaces; a backtick
 * fence's info string has no backtick (`` ```x``` `` is code in a line, not a fence), and a
 * closing fence is the same character, at least as long, with nothing after it. A block not
 * closed runs to the end.
 *
 * @param {string[]} lines
 * @param {(line: string) => string} [strip] the part of a line to read (without a quote's `>`)
 */
export function codeLines(lines, strip = (l) => l) {
  let fence = null;
  return lines.map((line) => {
    const l = strip(line);
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(l);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
        fence = null;
        return 'close';
      }
      return 'code';
    }
    const open = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(l);
    if (open) {
      fence = open[1] || open[2];
      return 'open';
    }
    return null;
  });
}

/**
 * A quote ends where its `>` lines do, as in Slack and Teams: a line without one after them is
 * the reply, not CommonMark's lazy continuation of the quote. Code fences stay as they are.
 */
export const unlazy = (src) => {
  const lines = src.split('\n');
  const code = codeLines(lines);
  let quoted = false;
  return lines.flatMap((line, i) => {
    if (code[i]) {
      quoted = false;
      return [line];
    }
    const out = quoted && line.trim() && !/^ {0,3}>/.test(line) ? ['', line] : [line];
    quoted = /^ {0,3}>/.test(line);
    return out;
  }).join('\n');
};

/**
 * A message that a message quotes (Slack: one forwarded, or the preview under a link to it), as
 * a markdown quote: its author, linked to it (the title says it is a quote, and when it was
 * posted), a blank line, then its text, itself markdown.
 *
 * @param {{ author?: string, url: string, at?: string, text?: string }} quote
 */
export function quoteMarkdown({
  author, url, at, text,
}) {
  const label = String(author || 'Message').replace(/\s+/g, ' ').replace(/[[\]\\]/g, '\\$&');
  const when = at && !/["\n]/.test(at) ? `, ${at}` : '';
  const head = `[${label}](${mdUrl(url)} "${QUOTE_TITLE}${when}")`;
  const body = String(text || '').trim();
  return [head, ...(body ? ['', ...body.split('\n')] : [])]
    .map((l) => (l ? `> ${l}` : '>')).join('\n');
}

/** Calls `fn(head, lines)` for each quote of a message (quoteMarkdown); the rest stays. */
function eachQuote(body, fn) {
  const lines = String(body || '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const head = QUOTE_HEAD.exec(lines[i]);
    if (head) {
      let j = i + 1;
      while (j < lines.length && /^>/.test(lines[j]) && !QUOTE_HEAD.test(lines[j])) {
        j += 1;
      }
      out.push(...fn(head, lines.slice(i + 1, j)));
      i = j - 1;
    } else {
      out.push(lines[i]);
    }
  }
  return out.join('\n');
}

/**
 * A message's body without the messages it quotes: what its author wrote, for mentions, the
 * vectors of what people talk about, and editing it.
 */
export function withoutQuotes(body) {
  return eachQuote(body, () => []).replace(/\n{3,}/g, '\n\n').trim();
}

/** A message's body with each quote's first line as `> <author> wrote:`, for plain text. */
export function quotesAsText(body) {
  return eachQuote(body, (head, rest) => [
    `> ${head[1].replace(/\\(.)/g, '$1')} wrote:`,
    ...rest.filter((l, k) => k > 0 || l.trim() !== '>'),
  ]);
}

/**
 * The private-use characters opspile's converters hold things with while they work
 * (U+E000 to U+E01F: src/mrkdwn.js, src/slackmd.js, src/discordmd.js, src/ui-markdown.js,
 * src/post.js): none may be left in what they write, nor reach a message posted. Other
 * private-use characters (an icon font's, Apple's logo) are what someone typed.
 */
const PLACEHOLDERS = /[\uE000-\uE01F]/g;

/**
 * `s` without placeholders (PLACEHOLDERS). With `where`, `s` is what a converter wrote, and one
 * left in it is the converter's bug: logged as `where` (without the text).
 *
 * @param {string} s
 * @param {string} [where]
 */
export function withoutPlaceholders(s, where = '') {
  const text = String(s ?? '');
  const out = text.replace(PLACEHOLDERS, '');
  if (where && out.length !== text.length) {
    console.warn(JSON.stringify({ placeholders: where, count: text.length - out.length }));
  }
  return out;
}
