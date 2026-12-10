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
import { readText } from './repos.js';

/*
 * git_read in pages (src/agent/tools.js). pi bounds what a tool gives the model, and what a
 * codemode script gets of a tool without an output schema, to 50 KB, keeping the beginning: a
 * long concept read that way lost its end, and a script that changed it and wrote it back with
 * kb_write deleted that end. So git_read cuts a long file itself, into pages of whole lines that
 * say how to read on, below pi's bound; and it has an output schema, so that a script gets its
 * own value, which pi does not bound: the whole file (up to SCRIPT_PAGE, paged beyond).
 *
 * A file that takes more than one page is cut into pages of about the same size, so no page is
 * small: one left unread is always far more than kb_write lets a change drop unsaid
 * (src/agent/shrink.js). Each line keeps its newline, so the pages of a file, joined, are the
 * file. A later page is read by the hash the first one gave, so all of them are of one version
 * even when a colleague writes the file in between, and the `base` of the write is that version's.
 * No Agents SDK imports: tests run it in Node.
 */

const enc = new TextEncoder();
const bytesOf = (s) => enc.encode(s).length;

/** What a page for the model holds at most: below pi's 50 KB and 2000 lines, with its notes. */
export const MODEL_PAGE = { maxBytes: 44 * 1024, maxLines: 1000 };
/** What a page for a script holds at most: a whole concept, and small enough to journal. */
export const SCRIPT_PAGE = { maxBytes: 512 * 1024, maxLines: Infinity };

/** What a codemode script gets of git_read. */
export const READ_RESULT = Type.Object({
  path: Type.String(),
  hash: Type.String({ description: 'The blob hash of this version: kb_write\'s `base`' }),
  text: Type.String({ description: 'Lines `from` to `to`, each with its newline: all of the file when `whole`' }),
  from: Type.Integer(),
  to: Type.Integer(),
  lines: Type.Integer({ description: 'How many lines the file has' }),
  whole: Type.Boolean({ description: 'Whether `text` is the whole file; when not, read on from `next` with the same `hash`' }),
  next: Type.Union([Type.Integer(), Type.Null()], { description: 'The `offset` of the rest, or null at the end of the file' }),
});

/** The lines of `text`, each with its newline; joined, they are `text`. */
export function linesOf(text) {
  return String(text).match(/[^\n]*\n|[^\n]+$/g) || [];
}

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;

/**
 * The page of `text` that starts at line `offset` (1 is the first): whole lines, at most
 * `limit`, `maxBytes` (UTF-8) and `maxLines` of them, and at least one. A line longer than
 * `maxBytes` alone is cut there (`cut`, its length `long`). When what is asked for takes more
 * than one page, the pages are of about the same size. `{ text, from, to, lines, whole, next }`,
 * `to` its last line and `next` the offset of the line after it (null at the end of the file),
 * or `{ error }` for an offset past the end.
 */
export function pageOf(text, {
  offset = 1, limit = Infinity, maxBytes, maxLines = Infinity,
} = {}) {
  const all = linesOf(text);
  const from = Math.max(1, Math.floor(Number(offset)) || 1);
  if (from > Math.max(all.length, 1)) {
    return { error: `has ${all.length} line${all.length === 1 ? '' : 's'}: offset ${from} is past its end` };
  }
  const asked = all.slice(from - 1, from - 1 + Math.max(1, Math.floor(Number(limit)) || Infinity));
  const sizes = asked.map(bytesOf);
  const total = sizes.reduce((a, b) => a + b, 0);
  const pages = Math.max(1, Math.ceil(total / maxBytes), Math.ceil(asked.length / maxLines));
  let n = 0;
  let bytes = 0;
  while (n < asked.length && (!n || (bytes + sizes[n] <= maxBytes && n < maxLines))) {
    bytes += sizes[n];
    n += 1;
    // Of a long file, its share of bytes and of lines; the limits above end it sooner.
    if (pages > 1 && bytes >= total / pages && n >= asked.length / pages) {
      break;
    }
  }
  let page = asked.slice(0, n).join('');
  let long = 0;
  if (bytes > maxBytes) {
    // One line longer than a page: its beginning, cut on a character.
    long = bytes;
    page = page.slice(0, enc.encodeInto(page, new Uint8Array(maxBytes)).read);
  }
  const to = from - 1 + n;
  return {
    text: page,
    from,
    to,
    lines: all.length,
    whole: from === 1 && to >= all.length && !long,
    next: to < all.length ? to + 1 : null,
    ...(long ? { cut: true, long } : {}),
  };
}

/**
 * git_read of file `path` of the Artifacts repo `artifact`, from line `offset` (at most `limit`
 * lines), of the version `hash` when given: `{ path, hash, model, script }`, its page for the
 * model (MODEL_PAGE) and for a script (SCRIPT_PAGE), or `{ error }`.
 */
export async function readPages(env, artifact, {
  path, offset, limit, hash,
}) {
  const res = await readText(env, artifact, path, { full: true, hash: hash || null });
  if (res.error) {
    return res;
  }
  const at = { offset, limit };
  const model = pageOf(res.text, { ...at, ...MODEL_PAGE });
  if (model.error) {
    return { error: `${res.path} ${model.error}` };
  }
  return {
    path: res.path, hash: res.hash, model, script: pageOf(res.text, { ...at, ...SCRIPT_PAGE }),
  };
}

/** git_read's value for a script (READ_RESULT): its page, whole lines, never cut by pi. */
export function scriptValue({ path, hash, script: p }) {
  return {
    path, hash, text: p.text, from: p.from, to: p.to, lines: p.lines, whole: p.whole, next: p.next,
  };
}

/**
 * What the model is told of git_read: the file's path, hash and text, as always when the page
 * is the whole file; otherwise which lines these are, and at the end how to read the rest.
 */
export function pageText({ path, hash, model: p }) {
  const head = `path: ${path}\nhash: ${hash}`;
  if (p.whole) {
    return `${head}\n\n${p.text}`;
  }
  const shown = p.cut
    ? `Line ${p.to} is ${kb(p.long)}, longer than a page: only its first ${kb(bytesOf(p.text))} is shown. Pages go on at the next line; a codemode script gets the whole line (git_read's \`text\`).`
    : `Lines ${p.from}-${p.to} of ${p.lines}${p.next ? '' : ', the end of the file'}.`;
  const rest = p.next
    ? ` Read the rest with git_read, offset ${p.next} and hash ${hash}, before you change the file: written back from a part, it loses the rest.`
    : '';
  return `${head}\nlines: ${p.from}-${p.to} of ${p.lines}\n\n${p.text}${p.text.endsWith('\n') ? '' : '\n'}[${shown}${rest}]`;
}
