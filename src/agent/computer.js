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
  err, ExecutionError, FileError, ok,
} from '@earendil-works/pi-durable/env';
import { linesOf, within } from './fit.js';
import { timedOut } from './kernel.js';

/**
 * The agent's computer (its `computer` tool): pi's own `bash` tool, run on Cloudflare
 * Computer's Workspace (@cloudflare/computer), a filesystem in the ThreadAgent object's own
 * SQLite, whose shell is GNU bash with real programs on the SLICC kernel (src/agent/kernel.js),
 * with the network through the gateway's `forward` (no filter, but the team's and the
 * customer's secrets go in where a request names them, src/agent/secrets.js).
 * Each thread keeps its files from one turn to the next, under COMPUTER_CWD.
 *
 * This file is the bridge: an ExecutionEnv for pi-durable whose `exec` runs a command on the
 * workspace. pi's file tools (read, write, edit) are not installed, so the rest of the
 * environment says `not_supported`; the agent works on its files with the shell.
 */

export const COMPUTER_CWD = '/workspace';

/**
 * Where the Workspace saves output that was too long: the kernel's shell sees the Workspace's
 * files under COMPUTER_CWD only, and the agent is told to read the file there.
 */
export const KERNEL_OUTPUT_DIR = `${COMPUTER_CWD}/.computer/output`;

/**
 * The file of output pi's bash cuts that the Workspace saved none of, or undefined. pi keeps the
 * last 50 KB and 2000 lines of stdout and stderr together, and asks for the whole in a file past
 * that (`spill`); the Workspace saves a stream only past its own window, 64 KB and 2000 lines
 * of each. So output between the two, or two streams long together, lost its beginning, with no
 * file of it: saved here, stdout then stderr as pi read them. A file that cannot be written
 * fails nothing.
 */
async function spillOf(ws, output, spill) {
  if (!spill || within(output, { maxBytes: spill.afterBytes, maxLines: spill.afterLines })) {
    return undefined;
  }
  const path = `${KERNEL_OUTPUT_DIR}/bash.${crypto.randomUUID()}.log`;
  try {
    await ws.fs.mkdir(KERNEL_OUTPUT_DIR, { recursive: true });
    await ws.fs.writeFile(path, output);
    return path;
  } catch (e) {
    console.log(JSON.stringify({ route: 'agent', computer: 'spill', error: String(e.message || e).slice(0, 200) }));
    return undefined;
  }
}

/**
 * The beginning of a stream the Workspace cut to its end (`saved`, its TruncatedOutput), from
 * the file it saved it in: whole lines, at most a third of the tool's bound (`spill`), and none
 * of those it kept (`firstLine`). '' when there is none, or the file cannot be read.
 */
async function headOf(ws, saved, spill) {
  const before = Math.max(0, (saved.firstLine || 1) - 1);
  if (!before) {
    return '';
  }
  try {
    const read = await ws.fs.readFile(saved.path, {
      encoding: 'utf8',
      byteLength: Math.floor(((spill && spill.afterBytes) || 48 * 1024) / 3),
    });
    const lines = linesOf(String(read)).slice(0, before);
    const whole = lines.filter((l) => l.endsWith('\n'));
    // A first line longer than all of it: its start, without a character cut in two.
    return (whole.length ? whole.join('') : (lines[0] || '')).replace(/\uFFFD+$/, '');
  } catch (e) {
    console.log(JSON.stringify({ route: 'agent', computer: 'head', error: String(e.message || e).slice(0, 200) }));
    return '';
  }
}

/** Newlines in `text`. */
const newlinesOf = (text) => text.split('\n').length - 1;

/**
 * What lies between `head` and `tail` of a stream the Workspace saved (`saved`), as pi's
 * ShellOutputSkip counts it: its bytes and newlines, whole lines unless the head is a line's
 * start.
 */
function skipOf(saved, head, tail) {
  const enc = new TextEncoder();
  return {
    bytes: Math.max(0, saved.totalBytes - enc.encode(head).length - enc.encode(tail).length),
    newlines: Math.max(0, (saved.firstLine || 1) - 1 - newlinesOf(head)),
    endsWithNewline: true,
  };
}

/**
 * Makes COMPUTER_CWD when it is not there yet. Only then: the uploads mount (src/threadfiles.js)
 * is read-only, and the Workspace refuses any change to a directory a read-only mount is in,
 * even a `mkdir -p` of one that exists (EROFS), which would fail every command.
 */
export async function ensureCwd(fs) {
  try {
    await fs.stat(COMPUTER_CWD);
  } catch (e) {
    if (e.code !== 'ENOENT') {
      throw e;
    }
    await fs.mkdir(COMPUTER_CWD, { recursive: true });
  }
}

const unsupported = async (path) => err(new FileError('not_supported', 'only the shell is available; use bash', path));

/**
 * An ExecutionEnv over `workspace()`, which resolves to a Workspace (or anything with
 * `runtime.exec(source, options)` as @cloudflare/computer's): created on first use.
 */
export function computerEnv(workspace, { id = 'computer' } = {}) {
  return {
    id,
    cwd: COMPUTER_CWD,
    async exec(command, options = {}, context = undefined) {
      if (typeof command !== 'string') {
        return err(new ExecutionError('spawn_error', 'only shell commands run here'));
      }
      if (context && context.abortSignal && context.abortSignal.aborted) {
        return err(new ExecutionError('aborted', 'aborted'));
      }
      let result;
      let ws;
      const started = Date.now();
      try {
        ws = await workspace();
        const run = await ws.runtime.exec(command, {
          cwd: options.cwd || COMPUTER_CWD,
          encoding: 'utf8',
          ...(options.env && Object.keys(options.env).length ? { env: options.env } : {}),
          ...(options.timeout ? { timeoutMs: Math.round(options.timeout * 1000) } : {}),
        });
        try {
          result = await run.result();
        } finally {
          if (run[Symbol.dispose]) {
            run[Symbol.dispose]();
          }
        }
      } catch (e) {
        return err(new ExecutionError('unknown', `the computer failed: ${e.message}`));
      }
      // The whole output at the end of a run, stdout first; the window is the tool's. A stream
      // the Workspace cut to its end comes with its beginning (`headOf`), and what lies between
      // as an omission, so the tool can show both ends (src/agent/toolresults.js): only to a
      // caller that keeps all it is given (no `window`); one that keeps the end would drop it
      // anyway. Where only stderr was cut, it goes first: the note's lines are counted from the
      // start of the output, and the file it names (`spillPath`) is that stream's.
      const cut = (!options.window && result.truncated) || {};
      const order = cut.stderr && !cut.stdout ? ['stderr', 'stdout'] : ['stdout', 'stderr'];
      const streams = order.filter((stream) => result[stream] && options.onOutput);
      const heads = await Promise.all(streams.map((stream) => (cut[stream]
        ? headOf(ws, cut[stream], options.spill) : '')));
      streams.forEach((stream, i) => {
        const tail = result[stream];
        if (heads[i]) {
          options.onOutput(heads[i], context, { stream });
          options.onOutput(tail, context, { stream, skipped: skipOf(cut[stream], heads[i], tail) });
        } else {
          options.onOutput(tail, context, { stream });
        }
      });
      const saved = result.truncated && (result.truncated.stdout || result.truncated.stderr);
      const spillPath = saved ? saved.path
        : await spillOf(ws, `${result.stdout || ''}${result.stderr || ''}`, options.spill);
      // The shell's answer to a run it stopped at `timeoutMs`: with the file of its output, as
      // pi names it then too, so a long output that timed out says where all of it is.
      const seconds = (Date.now() - started) / 1000;
      if (options.timeout && timedOut(result.exitCode, seconds, options.timeout)) {
        const timeout = new ExecutionError('timeout', 'timed out');
        if (spillPath) {
          timeout.spillPath = spillPath;
        }
        return err(timeout);
      }
      return ok({ exitCode: result.exitCode, ...(spillPath ? { spillPath } : {}) });
    },
    // Nothing runs after a command: the shell answers at the end of each.
    cleanup: async () => undefined,
    absolutePath: async (path) => ok(path.startsWith('/') ? path : `${COMPUTER_CWD}/${path}`),
    joinPath: async (parts) => ok(parts.join('/').replace(/\/+/g, '/')),
    readTextFile: unsupported,
    openTextLineReader: unsupported,
    readTextLines: unsupported,
    readBinaryFile: unsupported,
    openBinaryReader: unsupported,
    writeFile: unsupported,
    appendFile: unsupported,
    truncateFile: unsupported,
    flushFile: unsupported,
    flushDir: unsupported,
    renameFile: unsupported,
    fileInfo: unsupported,
    listDir: unsupported,
    openDirReader: unsupported,
    watch: unsupported,
    canonicalPath: unsupported,
    exists: unsupported,
    createDir: unsupported,
    remove: unsupported,
    createTempDir: unsupported,
    createTempFile: unsupported,
  };
}

/**
 * The path of a file of the computer as the agent names it: under COMPUTER_CWD (relative to it,
 * or absolute), without `..` out of it. Null for anything else: the Workspace has nothing else.
 */
export function workspacePath(path) {
  const given = String(path || '').trim();
  if (!given) {
    return null;
  }
  const parts = [];
  for (const part of (given.startsWith('/') ? given : `${COMPUTER_CWD}/${given}`).split('/')) {
    if (part === '..') {
      parts.pop();
    } else if (part && part !== '.') {
      parts.push(part);
    }
  }
  const full = `/${parts.join('/')}`;
  return full.startsWith(`${COMPUTER_CWD}/`) ? full : null;
}

/**
 * Reads a file of the computer's Workspace (`fs`, a Workspace's), for what the agent does with
 * it outside the shell (view_image, a draft's or a post's files): `{ path, name, bytes }`, or
 * `{ error }`. At most `max` bytes.
 */
export async function readComputerFile(fs, path, { max = 10 * 1024 * 1024 } = {}) {
  const full = workspacePath(path);
  if (!full) {
    return { error: `${path} is not a file of your working directory (${COMPUTER_CWD})` };
  }
  const stat = await fs.stat(full).catch(() => null);
  if (!stat || !stat.isFile) {
    return { error: `there is no file ${full}` };
  }
  if (stat.size > max) {
    return { error: `${full} is ${Math.ceil(stat.size / 1024 / 1024)} MB, over ${max / 1024 / 1024} MB` };
  }
  const read = await fs.readFile(full);
  const bytes = read instanceof Uint8Array
    ? read : new Uint8Array(await new Response(read).arrayBuffer());
  return { path: full, name: full.split('/').pop(), bytes };
}
