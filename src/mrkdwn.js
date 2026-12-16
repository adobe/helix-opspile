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
 * Markdown to Slack mrkdwn, for the `text` of a message (src/post.js `slackText`). Mrkdwn is
 * markup of lines, and Slack shows a message's lines as they were typed, so its blocks are read
 * line by line: code fences as CommonMark has them (`codeLines`), headings, rules, bullets and
 * quotes. What is in a line is read into a syntax tree (src/mdast.js `readMarkdown`, its
 * blocks left out) and written from it, so code, links and their labels are nodes, never
 * text a pattern found in the markdown.
 */

import { codeLines, withoutPlaceholders } from './markdown.js';
import { readMarkdown } from './mdast.js';

/** What a line of markdown is not read for: its blocks, read by line; raw HTML is text. */
const BLOCKS = [
  'blockQuote', 'codeFenced', 'codeIndented', 'definition', 'headingAtx', 'htmlFlow', 'htmlText',
  'list', 'setextUnderline', 'thematicBreak',
];

/**
 * Stands for what a caller holds in the markdown until it is written (src/post.js `slackText`:
 * a mention), `HOLD` + its index + `HOLD`: markdown reads it as text.
 */
const HOLD = '\uE003';
const HELD = /\uE003(\d+)\uE003/g;

/**
 * Where `held[i]` goes in markdown for markdownToMrkdwn.
 *
 * @param {number} i
 */
export const holdAt = (i) => `${HOLD}${i}${HOLD}`;

/** `s` with what `held` holds in it as `as` writes it (`mrkdwn` or `label`). */
const unhold = (s, held, as) => s.replace(HELD, (_, i) => (held[Number(i)] ? held[Number(i)][as] : ''));

const slackEscape = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
// A link label in Slack ends at `|` or `>`; neither may stay in it.
const slackLabel = (s) => slackEscape(s.replace(/\|/g, '¦'));
const slackUrl = (s) => s.replace(/[\s<>|]/g, encodeURIComponent).replace(/&/g, '&amp;');

const WORD = /[\p{L}\p{N}]/u;
/** Whether the character before `i` in `s`, or the one at `i`, is a letter or a digit. */
const wordBefore = (s, i) => WORD.test([...s.slice(Math.max(0, i - 2), i)].pop() || '');
const wordAt = (s, i) => i < s.length && WORD.test(String.fromCodePoint(s.codePointAt(i)));
const MARKER = { strong: '*', emphasis: '_', delete: '~' };

/** The text a link's label shows: Slack takes no markup in one, so code, bold are their text. */
const labelText = (nodes) => nodes.map((n) => {
  if (n.type === 'image') {
    return n.alt || '';
  }
  if (n.type === 'break') {
    return ' ';
  }
  return n.children ? labelText(n.children) : n.value || '';
}).join('');

/**
 * Writes the phrasing of a line of markdown (`src`, read into `nodes`) as mrkdwn.
 *
 * @param {object[]} nodes
 * @param {{ src: string, held: { mrkdwn: string, label: string }[], heading?: boolean }} ctx
 *   `heading`: in a heading, which is bold as a whole
 */
function phrasing(nodes, ctx) {
  const { src, held, heading } = ctx;
  // Where a node is in the line: [start, end], or none for one GFM made of text (a web address).
  const at = (n) => (n.position ? [n.position.start.offset, n.position.end.offset] : null);
  const write = (n) => {
    switch (n.type) {
      case 'text':
        return unhold(slackEscape(heading ? n.value.replace(/\*/g, '') : n.value), held, 'mrkdwn');
      case 'inlineCode': {
        // Code shows what is in it as it was typed, spaces at its ends too (markdown takes one
        // off each); a backtick in it would end it.
        const raw = at(n) ? src.slice(...at(n)) : '';
        const ticks = /^`*/.exec(raw)[0].length;
        const value = ticks && raw.endsWith('`'.repeat(ticks)) ? raw.slice(ticks, -ticks) : n.value;
        return `\`${unhold(slackEscape(value.replace(/`/g, 'ˋ')), held, 'mrkdwn')}\``;
      }
      case 'strong':
      case 'emphasis':
      case 'delete': {
        if (n.type === 'strong' && heading) {
          return phrasing(n.children, ctx);
        }
        const [start, end] = at(n) || [];
        // Slack reads a span only between white space or punctuation (`2*3*4` is no
        // emphasis there): in a word, its markers stay as they were typed (in a heading, which
        // is bold, but `*`).
        if (at(n) && (wordBefore(src, start) || wordAt(src, end))) {
          const k = n.type === 'emphasis' ? 1 : /^(.)\1?/.exec(src.slice(start))[0].length;
          const mark = (s) => (heading ? s.replace(/\*/g, '') : s);
          const [open, close] = [src.slice(start, start + k), src.slice(end - k, end)].map(mark);
          return `${open}${phrasing(n.children, ctx)}${close}`;
        }
        // Bold outside italics, as Slack writes both.
        const [only] = n.children;
        if (n.type === 'emphasis' && n.children.length === 1 && only.type === 'strong' && !heading) {
          return `*_${phrasing(only.children, ctx)}_*`;
        }
        return `${MARKER[n.type]}${phrasing(n.children, ctx)}${MARKER[n.type]}`;
      }
      case 'link':
      case 'image': {
        // A web address in text (GFM's literal link, not `[…](…)` nor `<…>`) stays as it was
        // typed: Slack links it.
        if (n.type === 'link' && !(at(n) && '[<'.includes(src[at(n)[0]]))) {
          return phrasing(n.children, ctx);
        }
        const url = unhold(n.url, held, 'label');
        const shown = n.type === 'image' ? n.alt || '' : labelText(n.children);
        const label = unhold(shown, held, 'label');
        // Slack links only an address with a scheme: one without (`/inbox/…`, none) is its label.
        if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) {
          return slackEscape(label);
        }
        return label && label !== url
          ? `<${slackUrl(url)}|${slackLabel(label)}>` : `<${slackUrl(url)}>`;
      }
      case 'break':
        return ' ';
      default:
        return n.children ? phrasing(n.children, ctx)
          : unhold(slackEscape(String(n.value || '')), held, 'mrkdwn');
    }
  };
  return nodes.map(write).join('');
}

/** A line of markdown, without its block markers, as mrkdwn. */
function inline(line, held, heading = false) {
  if (!line) {
    return '';
  }
  const tree = readMarkdown(line, { tables: false, tasks: false, disable: BLOCKS });
  return tree.children.map((p) => phrasing(p.children || [], { src: line, held, heading })).join(' ');
}

/**
 * Markdown to Slack mrkdwn, for the `text` of a message: `**bold**` → `*bold*`, `*italic*` →
 * `_italic_`, `~~struck~~` → `~struck~`, `[label](url)` → `<url|label>`, headings in bold,
 * bullets as `•`; code stays code, and `&`, `<` and `>` are escaped everywhere else (a `>`
 * starting a line stays a quote). Slack takes no markup in a link's label (it is one style, in
 * the `rich_text` Slack makes of the text): code, bold and mentions there are their text. Tables
 * and the like are kept as text.
 *
 * @param {string} md
 * @param {{ mrkdwn: string, label: string }[]} [held] what each `holdAt(i)` in `md` stands for:
 *   its mrkdwn (a mention's `<@U…>`), and its text in a link, where Slack takes no token
 */
export function markdownToMrkdwn(md, held = []) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const code = codeLines(lines);
  lines.forEach((line, i) => {
    if (code[i] === 'open' || code[i] === 'close') {
      out.push('```');
    } else if (code[i] === 'code') {
      out.push(unhold(slackEscape(line), held, 'mrkdwn'));
    } else {
      let m = /^ {0,3}(?:[-*_][ \t]*){3,}$/.exec(line);
      if (m) {
        out.push('──────────');
      } else {
        m = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
        if (m) {
          out.push(`*${inline(m[1], held, true)}*`);
        } else {
          m = /^((?:[ \t]*>[ \t]?)*)([ \t]*)(?:([-*+])[ \t]+(?:\[([ xX])\][ \t]+)?)?(.*)$/.exec(line);
          const quote = m[1] ? '> ' : '';
          const task = { ' ': '☐ ', x: '☑ ', X: '☑ ' }[m[4]] || '';
          const bullet = m[3] ? `${m[2]}• ${task}` : m[2];
          out.push(`${quote}${bullet}${inline(m[5], held)}`);
        }
      }
    }
  });
  // A code block not closed ends with the text.
  if (code.length && ['open', 'code'].includes(code[code.length - 1])) {
    out.push('```');
  }
  return withoutPlaceholders(out.join('\n'), 'mrkdwn');
}
