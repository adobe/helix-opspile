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

import { createBashTool } from '@earendil-works/pi-durable/tools';
import { Type } from 'typebox';
import {
  bytesOf, fitLines, kb, linesOf, PI_BOUND, within,
} from './fit.js';

/*
 * The computer's `bash` tool: pi's (createBashTool), with three changes the harness
 * leaderboard's trajectories argue for (Hugging Face's Oppi, a Pi plugin built from them:
 * https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har).
 *
 * - A default timeout (BASH_TIMEOUT). pi's has none, so a command that hangs (a curl without
 *   --max-time, a page that never loads) holds the turn. The description names it, and the
 *   error of a command it stopped says it was the default and how to ask for more.
 * - A long output keeps its beginning and its end: a third of what the model is shown from the
 *   start, the rest from the end, and between them a line that says how much was left out and
 *   in which file all of it is. pi keeps the end only, so the first error, a curl's headers or a
 *   JSON document's start were lost. The computer gives the beginning too where the Workspace
 *   saved the stream (`headOf`, src/agent/computer.js), as an omission before its end.
 * - The names other harnesses give the arguments (`cmd`, `script`; `timeoutSeconds`,
 *   `timeout_ms`), and a call without a command says what the tool takes, by name.
 *
 * No Agents SDK imports: tests run it in Node.
 */

/** How long a command runs, in seconds, when the call does not say. */
export const BASH_TIMEOUT = 300;

/** What the model is shown of a long output: pi's bound, with room for the note between. */
export const SHOWN = { maxBytes: PI_BOUND.maxBytes - 1024, maxLines: PI_BOUND.maxLines - 4 };

/** Of SHOWN, what the beginning gets at most; the end gets the rest. */
export const HEAD = {
  maxBytes: Math.floor(SHOWN.maxBytes / 3),
  maxLines: Math.floor(SHOWN.maxLines / 3),
};

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Newlines in `text`. */
function newlines(text) {
  let n = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    n += 1;
  }
  return n;
}

/**
 * The last whole lines of `text` that fit `maxBytes` and `maxLines`, and at least part of one:
 * a last line longer than all of it alone keeps its end, cut on a character.
 */
export function lastLines(text, { maxBytes, maxLines = Infinity }) {
  const all = linesOf(text);
  let n = 0;
  let bytes = 0;
  while (n < all.length && n < maxLines) {
    const size = bytesOf(all[all.length - 1 - n]);
    if (bytes + size > maxBytes) {
      break;
    }
    bytes += size;
    n += 1;
  }
  if (!n && all.length) {
    const b = enc.encode(all[all.length - 1]);
    let start = Math.max(0, b.length - maxBytes);
    // Not inside a character: UTF-8's continuation bytes are 10xxxxxx.
    // eslint-disable-next-line no-bitwise
    while (start < b.length && (b[start] & 0xc0) === 0x80) {
      start += 1;
    }
    const part = dec.decode(b.subarray(start));
    return { text: part, bytes: bytesOf(part) };
  }
  return { text: all.slice(all.length - n).join(''), bytes };
}

/**
 * What the model reads of a command's output, `pieces` as the environment gave them: texts in
 * order, and `{ skipped }` where it left some out (pi's ShellOutputSkip: `bytes`, `newlines`).
 * All of it when it fits pi's bound and nothing was left out; else its first lines (HEAD, up to the
 * first omission), a note, and its last lines (the rest of SHOWN, after the last omission).
 * `path` is the file the whole output is in. `{ text, truncated }`.
 */
export function headTail(pieces, { path } = {}) {
  const runs = [''];
  let gapBytes = 0;
  let gapLines = 0;
  for (const p of pieces) {
    if (typeof p === 'string') {
      runs[runs.length - 1] += p;
    } else if (p && p.skipped) {
      gapBytes += p.skipped.bytes || 0;
      gapLines += p.skipped.newlines || 0;
      runs.push('');
    }
  }
  // pi's bound, as the file of the whole is saved past it (`spill`).
  if (runs.length === 1 && within(runs[0], PI_BOUND)) {
    return { text: runs[0], truncated: false };
  }
  const head = fitLines(runs[0], HEAD);
  const rest = runs.length === 1 ? runs[0].slice(head.text.length) : runs[runs.length - 1];
  const tail = lastLines(rest, {
    maxBytes: SHOWN.maxBytes - head.bytes,
    maxLines: SHOWN.maxLines - newlines(head.text),
  });
  const total = runs.reduce((n, r) => n + bytesOf(r), 0) + gapBytes;
  const lines = runs.reduce((n, r) => n + newlines(r), 0) + gapLines;
  const leftBytes = Math.max(0, total - head.bytes - tail.bytes);
  const leftLines = Math.max(0, lines - newlines(head.text) - newlines(tail.text));
  const where = path
    ? `the whole output is in ${path}: read it with grep, sed -n or tail`
    : 'the whole output was not saved';
  const note = `[… ${leftLines} line${leftLines === 1 ? '' : 's'}, ${kb(leftBytes)}, left out here; ${where} …]\n`;
  const before = head.text && !head.text.endsWith('\n') ? `${head.text}\n` : head.text;
  return { text: `${before}${note}${tail.text}`, truncated: true };
}

/** What the tool takes, as an error of a call that does not fit says. */
const TAKES = `bash takes \`command\` (a string: the bash command to run) and \`timeout\` (optional: seconds, ${BASH_TIMEOUT} by default)`;

/** Other harnesses' names for `command`, and for `timeout` with what it is counted in. */
const COMMAND_ALIASES = ['cmd', 'script'];
const TIMEOUT_ALIASES = [
  ['timeoutSeconds', 1], ['timeout_seconds', 1], ['timeoutMs', 1000], ['timeout_ms', 1000],
];

/**
 * The call's arguments with other harnesses' names for them given ours, or an error that names
 * what the tool takes, for a call without a command.
 */
export function bashArguments(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`${TAKES}, as an object.`);
  }
  const out = { ...args };
  if (typeof out.command !== 'string') {
    const alias = COMMAND_ALIASES.find((k) => typeof out[k] === 'string');
    if (!alias) {
      const given = Object.keys(args);
      throw new Error(`No command to run: ${TAKES}; this call gave ${given.length ? given.map((k) => `\`${k}\``).join(', ') : 'nothing'}.`);
    }
    out.command = out[alias];
    delete out[alias];
  }
  if (out.timeout === undefined) {
    const alias = TIMEOUT_ALIASES.find(([k]) => typeof out[k] === 'number');
    if (alias) {
      out.timeout = out[alias[0]] / alias[1];
      delete out[alias[0]];
    }
  }
  return out;
}

/** pi's text of a timeout (src of createBashTool), for the error that replaces it. */
const TIMED_OUT = /^Command timed out after /;

/**
 * `api` with its output kept here (`pieces`), so that the tool's result is headTail's: no window
 * (pi's would keep the end only), `retainedOutput` for the value a script gets, and the path of
 * the whole output, from the diagnostic pi's bash reports it with.
 */
function keeping(api) {
  const pieces = [];
  const seen = { path: undefined };
  const view = () => headTail(pieces, seen);
  const own = {
    output(chunk, skipped) {
      if (skipped) {
        pieces.push({ skipped });
      }
      pieces.push(typeof chunk === 'string' ? chunk : dec.decode(chunk));
    },
    outputWindow: undefined,
    retainedOutput: view,
    diagnostic(d) {
      if (d && d.code === 'full_output') {
        seen.path = String(d.message).replace(/^Full output: /, '');
      }
      api.diagnostic(d);
    },
  };
  const proxy = new Proxy(api, {
    get(target, prop) {
      if (Object.hasOwn(own, prop)) {
        return own[prop];
      }
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { api: proxy, view };
}

/**
 * The computer's bash tool: pi's, with `options` as createBashTool's (`prepare`), a default
 * timeout, head and tail kept of a long output, and other harnesses' argument names.
 */
export function createComputerBash(options) {
  const bash = createBashTool(options);
  return {
    ...bash,
    description: `Run a bash command in your working directory; returns its stdout and stderr together. A long output shows its first and last lines (about ${PI_BOUND.maxLines} lines or ${PI_BOUND.maxBytes / 1024} KB in all), with the file that has all of it. A command is stopped after \`timeout\` seconds, ${BASH_TIMEOUT} by default.`,
    parameters: Type.Object({
      command: Type.String({ description: 'The bash command to run' }),
      timeout: Type.Optional(Type.Number({ description: `Seconds before it is stopped (default ${BASH_TIMEOUT})` })),
    }),
    prepareArguments: bashArguments,
    async execute(args, api, context) {
      const timeout = args.timeout === undefined ? BASH_TIMEOUT : args.timeout;
      const kept = keeping(api);
      const shown = () => {
        const { text } = kept.view();
        return text ? [{ type: 'text', text }] : [];
      };
      try {
        const result = await bash.execute({ ...args, timeout }, kept.api, context);
        return { ...result, output: shown() };
      } catch (e) {
        if (context && context.abortSignal && context.abortSignal.aborted) {
          throw e;
        }
        const message = String((e && e.message) || e);
        const why = TIMED_OUT.test(message)
          ? `${message}${args.timeout === undefined ? ' (the default)' : ''}: give it a longer \`timeout\` if it needs one, or make it quicker (curl --max-time, a narrower query).`
          : message;
        return {
          isError: true,
          output: shown(),
          diagnostics: [{ severity: 'error', code: 'tool_error', message: why }],
        };
      }
    },
  };
}
