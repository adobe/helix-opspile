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

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentSystemMessage } from '@earendil-works/pi-ai/utils/transcript';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { BASH_TIMEOUT } from '../src/agent/toolresults.js';
import { COMPUTER_CWD, computerEnv, KERNEL_OUTPUT_DIR } from '../src/agent/computer.js';
import { bytesOf } from '../src/agent/fit.js';
import {
  agentToolsExtension, kbChatExtension, NO_RUNTIMES, opspileExtension,
} from '../src/agent/tools.js';
import { d1 } from './d1.js';
import { quiet } from './fakes.js';

const THREAD = 'slack:E1:C1:1792584000.000100';

/** `n` numbered lines, `<word> 1` to `<word> n`, each ending in a newline. */
const numbered = (n, from = 1, word = 'line') => Array.from({ length: n }, (_, i) => `${word} ${from + i}\n`).join('');

/** Lines `from` to `to` of `text`, counted from 1, as `sed -n 'from,top'` prints them. */
const sed = (text, from, to) => text.split('\n').slice(from - 1, to).map((l) => `${l}\n`).join('');

/** toolResults' note on what it left out of a long output, and where to read it. */
const NOTE = /\[… lines (\d+)–(\d+) of (\d+) omitted \(([\d.]+[KM]?B)\); sed -n '(\d+),(\d+)p' (\S+) prints them …\]\n/;

/** The note of `text`, and what was before and after it. */
function noteOf(text) {
  const m = text.match(NOTE);
  assert.ok(m, text.slice(0, 200));
  return {
    first: Number(m[1]),
    last: Number(m[2]),
    total: Number(m[3]),
    sed: [Number(m[5]), Number(m[6])],
    file: m[7],
    before: text.slice(0, m.index),
    after: text.slice(m.index + m[0].length),
  };
}

/** A Workspace whose runs answer `answer(command, options)`, and keep what they were asked. */
function fakeWorkspace(answer, files = {}) {
  const runs = [];
  return {
    runs,
    fs: {
      async readFile(path, { byteLength } = {}) {
        if (!(path in files)) {
          throw new Error(`no ${path}`);
        }
        const bytes = new TextEncoder().encode(files[path]);
        return new TextDecoder().decode(bytes.subarray(0, byteLength));
      },
      async mkdir() {
        return undefined;
      },
      async writeFile(path, text) {
        Object.assign(files, { [path]: text });
      },
    },
    runtime: {
      async exec(command, options) {
        runs.push({ command, options });
        return { result: async () => answer(command, options) };
      },
    },
  };
}

/**
 * The agent's computer tools (agentToolsExtension, as a thread's agent has them) on `ws`: what
 * the model was told of its tools, and the text of each result of `calls` (`[name, args]`).
 */
async function callTools(ws, calls) {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(agentToolsExtension({
    env: { DB: d1() }, hasThread: true, target: async () => ({ key: THREAD, team: 'helix', org: 'acme' }),
  }, ['computer']));
  const ctx = BACKGROUND_CONTEXT;
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, env: () => computerEnv(async () => ws),
  }, ctx);
  const root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-model' } } });
  const seen = { results: [] };
  const ask = (i) => (context) => {
    if (i === 0) {
      seen.tools = getCurrentSystemMessage(context.messages).toolsAdded;
    } else {
      const last = context.messages[context.messages.length - 1];
      seen.results.push({ text: last.content.map((c) => c.text).join(''), isError: Boolean(last.isError) });
    }
    return i < calls.length
      ? fauxAssistantMessage(fauxToolCall(...calls[i]), { stopReason: 'toolUse' })
      : fauxAssistantMessage('Done.');
  };
  faux.setResponses(Array.from({ length: calls.length + 1 }, (_, i) => ask(i)));
  const sub = await root.submit({ type: 'input', content: 'Go' }, ctx);
  assert.equal((await quiet(() => sub.wait(ctx))).status, 'done');
  await harness.close(ctx);
  return seen;
}

/** The text the model was given for its one bash call, `args`, on `ws`. */
async function callBash(ws, args) {
  return (await callTools(ws, [['bash', args]])).results[0];
}

/** A run that "takes" `seconds` (Date.now moves on), for `fn`. */
async function taking(seconds, ws, fn) {
  const realNow = Date.now;
  let offset = 0;
  const run = ws.runtime.exec;
  // eslint-disable-next-line no-param-reassign
  ws.runtime.exec = async (...args) => {
    offset += seconds * 1000;
    return run(...args);
  };
  Date.now = () => realNow() + offset;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

describe('the computer\'s bash tool', () => {
  it('stops a command after the default timeout, and says so', async () => {
    // The kernel ends a run at its timeout with SIGTERM.
    const ws = fakeWorkspace(() => ({ exitCode: 143, stdout: 'partial\n', stderr: '' }));
    let got = await taking(BASH_TIMEOUT, ws, () => callBash(ws, { command: 'curl https://slow.example' }));
    assert.equal(ws.runs[0].options.timeoutMs, BASH_TIMEOUT * 1000);
    assert.equal(got.isError, true);
    assert.match(got.text, /partial/);
    assert.match(got.text, /Command timed out after 300 seconds \(the default\): give it a longer timeout if it needs one, or make it quicker\./);
    // A long output that timed out says where all of it is, and how to read what it left out.
    const path = `${KERNEL_OUTPUT_DIR}/slow.log`;
    const whole = numbered(5000);
    const long = fakeWorkspace(() => ({
      exitCode: 143,
      stdout: numbered(2000, 3001),
      stderr: '',
      truncated: {
        stdout: {
          status: 'saved', path, totalBytes: bytesOf(whole), totalLines: 5000, firstLine: 3001,
        },
      },
    }), { [path]: whole });
    got = await taking(BASH_TIMEOUT, long, () => callBash(long, { command: 'make' }));
    assert.equal(got.isError, true);
    assert.ok(got.text.startsWith('line 1\n'));
    assert.equal(noteOf(got.text).file, path);
    assert.match(got.text, /Command timed out after 300 seconds \(the default\)/);
    // A timeout the call gave is not the default.
    const given = fakeWorkspace(() => ({ exitCode: 143, stdout: '', stderr: '' }));
    got = await taking(5, given, () => callBash(given, { command: 'sleep 9', timeout: 5 }));
    assert.equal(given.runs[0].options.timeoutMs, 5000);
    assert.match(got.text, /Command timed out after 5 seconds/);
    assert.doesNotMatch(got.text, /the default/);
  });

  it('reads other harnesses\' names for its arguments, milliseconds as seconds', async () => {
    const ws = fakeWorkspace(() => ({ exitCode: 0, stdout: 'hello\n', stderr: '' }));
    const { results } = await callTools(ws, [
      ['bash', { cmd: 'echo hello', timeoutSeconds: 5 }],
      ['bash', { script: 'ls', timeout_ms: 1500 }],
    ]);
    assert.deepEqual(ws.runs.map((r) => [r.command, r.options.timeoutMs]), [['echo hello', 5000], ['ls', 1500]]);
    assert.deepEqual(results, [{ text: 'hello\n', isError: false }, { text: 'hello\n', isError: false }]);
  });

  it('says what a tool takes, and what the call gave, when its arguments do not fit', async () => {
    const ws = fakeWorkspace(() => ({ exitCode: 0, stdout: 'x\n', stderr: '' }));
    const { results } = await callTools(ws, [['bash', { path: 'x' }], ['view_image', { file: 'x.png' }]]);
    assert.equal(results[0].isError, true);
    assert.match(results[0].text, /\nbash takes: command \(string, required\), timeout \(number, optional\); this call gave path\./);
    assert.equal(results[1].isError, true);
    assert.match(results[1].text, /\nview_image takes: path \(string, required\); this call gave file\./);
    assert.equal(ws.runs.length, 0);
  });

  it('shows both ends of a stream the Workspace cut, and the sed that prints what is between', async () => {
    const path = `${KERNEL_OUTPUT_DIR}/stdout.log`;
    const whole = numbered(5000);
    const ws = fakeWorkspace(() => ({
      exitCode: 1,
      stdout: numbered(2000, 3001),
      stderr: 'boom\n',
      truncated: {
        stdout: {
          status: 'saved', path, totalBytes: bytesOf(whole), totalLines: 5000, firstLine: 3001,
        },
      },
    }), { [path]: whole });
    const got = await callBash(ws, { command: 'make' });
    assert.equal(got.isError, true);
    assert.equal(ws.runs[0].options.cwd, COMPUTER_CWD);
    const note = noteOf(got.text);
    assert.deepEqual([note.total, note.file, note.sed], [5001, path, [note.first, note.last]]);
    // Its beginning from the file the Workspace saved, then what sed prints of it, then its end:
    // all of it, in order.
    assert.ok(note.first > 1 && note.last < 5000, `${note.first}–${note.last}`);
    assert.ok(note.before === sed(whole, 1, note.first - 1), note.before.slice(-80));
    const end = `${sed(whole, note.last + 1, 5000)}boom\n`;
    assert.ok(note.after.startsWith(end), note.after.slice(0, 80));
    assert.match(note.after.slice(end.length), /Command exited with code 1/);
  });

  it('puts stderr first when the Workspace cut it alone, so the note\'s lines are its file\'s', async () => {
    const path = `${KERNEL_OUTPUT_DIR}/stderr.log`;
    const whole = numbered(5000, 1, 'warning');
    const ws = fakeWorkspace(() => ({
      exitCode: 0,
      stdout: 'done\n',
      stderr: numbered(2000, 3001, 'warning'),
      truncated: {
        stderr: {
          status: 'saved', path, totalBytes: bytesOf(whole), totalLines: 5000, firstLine: 3001,
        },
      },
    }), { [path]: whole });
    const note = noteOf((await callBash(ws, { command: 'make' })).text);
    assert.equal(note.file, path);
    assert.ok(note.before === sed(whole, 1, note.first - 1), note.before.slice(-80));
    const end = `${sed(whole, note.last + 1, 5000)}done\n`;
    assert.ok(note.after.startsWith(end), note.after.slice(0, 80));
    assert.match(note.after.slice(end.length), new RegExp(`^<harness>\n\\[info\\] Full output: ${path.replace(/\./g, '\\.')}\n`));
  });

  it('names its default timeout, both ends and what the shell lacks in its description', async () => {
    const { tools } = await callTools(fakeWorkspace(() => ({ exitCode: 0, stdout: '', stderr: '' })), []);
    const bash = tools.find((t) => t.name === 'bash');
    assert.match(bash.description, /^Run a bash command in the working directory and return its stdout and stderr\. Output over 2000 lines or 50KB keeps its start and end, and the full output is saved to a file\. timeout is in seconds, 300 by default\./);
    assert.ok(bash.description.endsWith(` ${NO_RUNTIMES}`));
    assert.equal(bash.parameters.properties.timeout.description, 'Timeout in seconds (optional, 300 by default)');
  });
});

describe('the agent\'s own tools', () => {
  it('each get toolResults, by name, in the extension that has them', () => {
    const ctx = { env: {}, hasThread: true, target: async () => ({}) };
    const kb = {
      env: {}, hasThread: false, target: async () => ({}), chatOf: async () => null,
    };
    for (const ext of [opspileExtension(ctx), agentToolsExtension(ctx, ['computer', 'web_search']),
      kbChatExtension(kb)]) {
      const wrapped = ext.wraps.map((w) => w.tool);
      const bare = ext.tools.map((t) => t.name).filter((n) => !wrapped.includes(n));
      assert.deepEqual(bare, [], ext.name);
      assert.equal(ext.hooks.length, 1, ext.name);
    }
  });
});
