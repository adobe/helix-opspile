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

/*
 * No tool result cut by pi. pi keeps the first 50 KB (and 2000 lines) of what a tool gives the
 * model, and of what a codemode script gets of a tool without an output schema, with only a
 * warning: a long result lost its end, and with it whatever note said how to read on. A tool
 * with an output schema gives a script its own value, which pi does not cut.
 *
 * So every agent tool without a schema of its own is given one here (`fitTools`): a string,
 * which is what the declaration in the `codemode` section said all along, so a script gets the
 * same value as before, now whole (up to SCRIPT_TEXT, cut beyond with a note). And a text longer
 * than pi's bound is cut here for the model, below it, at a line, with a note on what was left
 * out and how to get it: `more`, the tool's own way (a narrower query, a subdirectory), and a
 * codemode script. The beginning is kept: the best matches, the latest threads or the first rows,
 * as each tool lists them.
 *
 * A tool with a value of its own (read_thread, git_read, search_knowledge, the MCP tools, pi's
 * bash) is left as it is; read_file and raw_message page by themselves (`partOf`), below pi's
 * bound. No Agents SDK imports: tests run it in Node.
 */

const enc = new TextEncoder();

/** UTF-8 bytes of `s`, as pi counts them. */
export const bytesOf = (s) => enc.encode(s).length;

/**
 * pi's bound on a tool's text (pi-durable's DEFAULT_MAX_BYTES and DEFAULT_MAX_LINES): longer,
 * pi keeps its beginning, for the model and for a script of a tool without an output schema.
 */
export const PI_BOUND = { maxBytes: 50 * 1024, maxLines: 2000 };
/** What a text for the model holds at most: below pi's bound, with room for a note. */
export const MODEL_TEXT = { maxBytes: 44 * 1024, maxLines: 1000 };
/** What a script's text holds at most: a whole result, and small enough to journal. */
export const SCRIPT_TEXT = { maxBytes: 512 * 1024, maxLines: Infinity };
/** A part of a long text a tool pages by characters (read_file, raw_message), at most. */
export const PART_BYTES = 40 * 1024;
/** A text tool's value for a script: its text, as the `codemode` section declares it. */
export const TEXT_RESULT = Type.String();

/** The lines of `text`, each with its newline; joined, they are `text`. */
export function linesOf(text) {
  return String(text).match(/[^\n]*\n|[^\n]+$/g) || [];
}

/** How many lines pi counts in `text`: a last newline ends a line, it does not start one. */
function lineCount(text) {
  let n = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    n += 1;
  }
  return n + (text && !text.endsWith('\n') ? 1 : 0);
}

/** Whether `text` is within `bound` (`{ maxBytes, maxLines }`). */
export function within(text, { maxBytes, maxLines = Infinity }) {
  const s = String(text);
  // Short enough that neither can be over: no need to count.
  if (s.length * 3 <= maxBytes && s.length <= maxLines) {
    return true;
  }
  return lineCount(s) <= maxLines && bytesOf(s) <= maxBytes;
}

export const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;

/**
 * The first whole lines of `text` that fit `maxBytes` and `maxLines`, and at least part of one: a
 * first line longer than all of it alone is cut on a character (`long`, its bytes). `{ text,
 * shown, lines, bytes, total, long? }`: the kept text, how many lines it has of how many, and its
 * bytes of how many.
 */
export function fitLines(text, { maxBytes, maxLines = Infinity }) {
  const all = linesOf(text);
  const sizes = all.map(bytesOf);
  const total = sizes.reduce((a, b) => a + b, 0);
  let n = 0;
  let bytes = 0;
  while (n < all.length && n < maxLines && bytes + sizes[n] <= maxBytes) {
    bytes += sizes[n];
    n += 1;
  }
  if (!n && all.length) {
    const part = all[0].slice(0, enc.encodeInto(all[0], new Uint8Array(maxBytes)).read);
    return {
      text: part, shown: 0, lines: all.length, bytes: bytesOf(part), total, long: sizes[0],
    };
  }
  return {
    text: all.slice(0, n).join(''), shown: n, lines: all.length, bytes, total,
  };
}

/** The note on what `cut` (fitLines') left out, and how to get it. */
function cutNote(cut, { more = '', script = 'A codemode script gets all of it, as this tool\'s value.' }) {
  const left = cut.lines - cut.shown;
  const tell = [more, script].filter(Boolean).join(' ');
  if (cut.long) {
    return `[Cut here: line 1 is ${kb(cut.long)}, longer than you are shown: only its first ${kb(cut.bytes)} is. ${tell}]`;
  }
  return `[Cut here: ${left} line${left === 1 ? '' : 's'} more (${kb(cut.total - cut.bytes)} of ${kb(cut.total)}) ${left === 1 ? 'is' : 'are'} not shown. ${tell}]`;
}

/** `kept` with `note` after it, on a line of its own. */
const withNote = (kept, note) => `${kept}${!kept || kept.endsWith('\n') ? '' : '\n'}${note}`;

/**
 * What the model reads of `text`: all of it, when pi's bound holds it; else its first lines that
 * fit MODEL_TEXT, with a note on what was left out, `more` (how to get it with the tool) and
 * `script` (that a script gets it).
 */
export function modelText(text, { more = '', script } = {}) {
  const s = String(text);
  if (within(s, PI_BOUND)) {
    return s;
  }
  const cut = fitLines(s, MODEL_TEXT);
  return withNote(cut.text, cutNote(cut, { more, script }));
}

/**
 * What a codemode script gets of `text`: all of it, up to SCRIPT_TEXT; beyond, its first lines
 * that fit it, with a note.
 */
export function scriptText(text, { more = '' } = {}) {
  const s = String(text);
  if (within(s, SCRIPT_TEXT)) {
    return s;
  }
  const cut = fitLines(s, SCRIPT_TEXT);
  return withNote(cut.text, cutNote(cut, { more, script: `A script gets ${kb(SCRIPT_TEXT.maxBytes)} of a tool's text at most.` }));
}

/**
 * A text tool's result, as the model reads it and as a script gets it: `result` (`{ output }`,
 * as a tool returns it) with `structuredOutput`, the whole text (scriptText), and its text items
 * as one, cut to fit (modelText), images kept. An error, or a result with a value of its own, as
 * it is: a script gets an error's text as the error's message, as before.
 */
export function fitResult(result, { more = '' } = {}) {
  if (!result || !Array.isArray(result.output) || result.isError
    || result.structuredOutput !== undefined) {
    return result;
  }
  const texts = result.output.filter((c) => c && c.type === 'text');
  // As code mode joins them for a script, and as pi counts them for the model.
  const script = scriptText(texts.map((c) => c.text).join('\n'), { more });
  const whole = texts.map((c) => c.text).join('');
  const model = modelText(whole, {
    more,
    script: script.length < whole.length
      ? `A codemode script gets its first ${kb(SCRIPT_TEXT.maxBytes)}, as this tool's value.` : undefined,
  });
  if (model === whole) {
    return { ...result, structuredOutput: script };
  }
  const output = result.output.flatMap((c) => {
    if (c === texts[0]) {
      return [{ ...c, text: model }];
    }
    return c && c.type === 'text' ? [] : [c];
  });
  return { ...result, output, structuredOutput: script };
}

/**
 * `tools`, each that declares no output schema with TEXT_RESULT for one and its results fitted
 * (fitResult), with `how[name]`: `{ more }`. A tool that has a schema is left as it is: its value
 * is its own, and so is fitting its text for the model.
 */
export function fitTools(tools, how = {}) {
  return tools.map((tool) => {
    if (tool.structuredOutputSchema) {
      return tool;
    }
    const options = how[tool.name] || {};
    return {
      ...tool,
      structuredOutputSchema: TEXT_RESULT,
      execute: async (...args) => fitResult(await tool.execute(...args), options),
    };
  });
}

/**
 * The part of `text` from character `from` (clamped to it), at most `maxChars` characters and
 * `maxBytes` UTF-8 bytes, so that the tool's answer fits pi's bound in any script: where it was
 * cut, it ends after a newline when one is in its second half, so a part holds whole lines.
 * `{ text, from, next }`: `next` where the rest starts, or null at the end.
 */
export function partOf(text, from, { maxChars, maxBytes = PART_BYTES }) {
  const s = String(text);
  const start = Math.min(Math.max(0, Math.floor(Number(from) || 0)), s.length);
  let part = s.slice(start, start + maxChars);
  const fit = enc.encodeInto(part, new Uint8Array(maxBytes)).read;
  if (fit < part.length) {
    part = part.slice(0, fit);
  }
  if (start + part.length < s.length) {
    const nl = part.lastIndexOf('\n');
    if (nl >= part.length / 2) {
      part = part.slice(0, nl + 1);
    }
  }
  const next = start + part.length;
  return { text: part, from: start, next: next < s.length ? next : null };
}
