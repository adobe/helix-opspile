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
import {
  createRegistry, defineExtension, Harness, MemoryStorage,
} from '@earendil-works/pi-durable';
import {
  BASH_TIMEOUT, bashArguments, createComputerBash, HEAD, headTail, lastLines, SHOWN,
} from '../src/agent/bashtool.js';
import { COMPUTER_CWD, computerEnv, KERNEL_OUTPUT_DIR } from '../src/agent/computer.js';
import { bytesOf, PI_BOUND, within } from '../src/agent/fit.js';
import { quiet } from './fakes.js';

/** `n` numbered lines, `line 1` to `line n`, each ending in a newline. */
const numbered = (n, from = 1) => Array.from({ length: n }, (_, i) => `line ${from + i}\n`).join('');

describe('what the model reads of a command\'s output', () => {
  it('is all of it within pi\'s bound', () => {
    const out = numbered(10);
    assert.deepEqual(headTail([out]), { text: out, truncated: false });
    assert.deepEqual(headTail([]), { text: '', truncated: false });
  });

  it('keeps the first and the last lines of a long one, and says what is between and where', () => {
    const out = numbered(5000);
    const { text, truncated } = headTail([out], { path: `${KERNEL_OUTPUT_DIR}/x.log` });
    assert.equal(truncated, true);
    assert.ok(within(text, PI_BOUND));
    assert.ok(text.startsWith('line 1\nline 2\n'));
    assert.ok(text.endsWith('line 4999\nline 5000\n'));
    const lines = text.split('\n');
    const note = lines.findIndex((l) => l.startsWith('[…'));
    // A third from the beginning, the rest from the end.
    assert.equal(note, HEAD.maxLines);
    assert.equal(lines.length - 2 - note, SHOWN.maxLines - HEAD.maxLines);
    const left = 5000 - (SHOWN.maxLines);
    assert.match(lines[note], new RegExp(`^\\[… ${left} lines, [\\d.]+ KB, left out here; the whole output is in ${KERNEL_OUTPUT_DIR}/x\\.log: read it with grep, sed -n or tail …\\]$`));
  });

  it('cuts by bytes too, and one long line keeps its start and its end', () => {
    const wide = `${'a'.repeat(80)}\n`.repeat(2000);
    const cut = headTail([wide]);
    assert.ok(bytesOf(cut.text) <= PI_BOUND.maxBytes);
    assert.match(cut.text, /the whole output was not saved/);
    const one = `${'é'.repeat(40000)}END`;
    const long = headTail([one]);
    assert.ok(long.text.startsWith('éé'));
    assert.ok(long.text.endsWith('éEND'));
    assert.ok(!long.text.includes('\uFFFD'));
    assert.ok(bytesOf(long.text) <= PI_BOUND.maxBytes);
  });

  it('shows the beginning up to an omission and the end after it, counting what was skipped', () => {
    const head = numbered(100);
    const tail = numbered(100, 9901);
    const skipped = { bytes: 123456, newlines: 9800, endsWithNewline: true };
    const { text } = headTail([head, { skipped }, tail], { path: '/workspace/.computer/output/y' });
    assert.ok(text.startsWith(head));
    assert.ok(text.endsWith(tail));
    assert.match(text, /\[… 9800 lines, 120\.6 KB, left out here; the whole output is in \/workspace\/\.computer\/output\/y/);
  });

  it('keeps the last whole lines that fit, or the end of one', () => {
    assert.deepEqual(lastLines('a\nb\nc\n', { maxBytes: 4, maxLines: 9 }), { text: 'b\nc\n', bytes: 4 });
    assert.deepEqual(lastLines('a\nb\nc\n', { maxBytes: 99, maxLines: 1 }), { text: 'c\n', bytes: 2 });
    assert.deepEqual(lastLines('abcdef', { maxBytes: 3 }), { text: 'def', bytes: 3 });
  });
});

describe('the bash tool\'s arguments', () => {
  it('takes other harnesses\' names for them', () => {
    assert.deepEqual(bashArguments({ command: 'ls' }), { command: 'ls' });
    assert.deepEqual(bashArguments({ cmd: 'ls', timeoutSeconds: 5 }), {
      command: 'ls', timeout: 5,
    });
    assert.deepEqual(bashArguments({ script: 'ls', timeout_ms: 1500 }), { command: 'ls', timeout: 1.5 });
    // Ours win where both are given.
    assert.deepEqual(bashArguments({
      command: 'ls', cmd: 'pwd', timeout: 2, timeoutMs: 9,
    }), {
      command: 'ls', cmd: 'pwd', timeout: 2, timeoutMs: 9,
    });
  });

  it('says what the tool takes when there is no command', () => {
    assert.throws(() => bashArguments({ path: 'x' }), /No command to run: bash takes `command` \(a string: the bash command to run\) and `timeout` \(optional: seconds, 300 by default\); this call gave `path`\./);
    assert.throws(() => bashArguments({}), /this call gave nothing/);
    assert.throws(() => bashArguments(null), /bash takes `command`/);
  });
});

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

/** The text the model was given for its one bash call, `args`, on `ws`. */
async function callBash(ws, args) {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'test-bash', tools: [createComputerBash()] }));
  const ctx = BACKGROUND_CONTEXT;
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, env: () => computerEnv(async () => ws),
  }, ctx);
  const root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-model' } } });
  let result;
  faux.setResponses([
    () => fauxAssistantMessage(fauxToolCall('bash', args), { stopReason: 'toolUse' }),
    (context) => {
      result = context.messages[context.messages.length - 1];
      return fauxAssistantMessage('Done.');
    },
  ]);
  const sub = await root.submit({ type: 'input', content: 'Go' }, ctx);
  assert.equal((await quiet(() => sub.wait(ctx))).status, 'done');
  await harness.close(ctx);
  return { text: result.content.map((c) => c.text).join(''), isError: result.isError };
}

describe('the computer\'s bash tool', () => {
  it('stops a command after the default timeout, and says so', async () => {
    const realNow = Date.now;
    let offset = 0;
    // The run "takes" its whole time, and the kernel ends it with SIGTERM.
    const ws = fakeWorkspace(() => {
      offset += BASH_TIMEOUT * 1000;
      return { exitCode: 143, stdout: 'partial\n', stderr: '' };
    });
    Date.now = () => realNow() + offset;
    let got;
    try {
      got = await callBash(ws, { command: 'curl https://slow.example' });
    } finally {
      Date.now = realNow;
    }
    assert.equal(ws.runs[0].options.timeoutMs, BASH_TIMEOUT * 1000);
    assert.equal(got.isError, true);
    assert.match(got.text, /partial/);
    assert.match(got.text, /Command timed out after 300 seconds \(the default\): give it a longer `timeout` if it needs one/);
    // A long output that timed out says where all of it is.
    const path = `${KERNEL_OUTPUT_DIR}/slow.log`;
    const whole = numbered(5000);
    const long = fakeWorkspace(() => {
      offset += BASH_TIMEOUT * 1000;
      return {
        exitCode: 143,
        stdout: numbered(2000, 3001),
        stderr: '',
        truncated: {
          stdout: {
            status: 'saved', path, totalBytes: bytesOf(whole), totalLines: 5000, firstLine: 3001,
          },
        },
      };
    }, { [path]: whole });
    Date.now = () => realNow() + offset;
    try {
      got = await callBash(long, { command: 'make' });
    } finally {
      Date.now = realNow;
    }
    assert.equal(got.isError, true);
    assert.ok(got.text.startsWith('line 1\n'));
    assert.match(got.text, new RegExp(`the whole output is in ${path.replace(/\./g, '\\.')}`));
    assert.match(got.text, /Command timed out after 300 seconds \(the default\)/);
  });

  it('runs `cmd` as the command, and says what it takes when none is given', async () => {
    const ws = fakeWorkspace(() => ({ exitCode: 0, stdout: 'hello\n', stderr: '' }));
    const ok = await callBash(ws, { cmd: 'echo hello', timeoutSeconds: 5 });
    assert.equal(ws.runs[0].command, 'echo hello');
    assert.equal(ws.runs[0].options.timeoutMs, 5000);
    assert.equal(ok.text, 'hello\n');
    const none = await callBash(ws, { path: 'x' });
    assert.equal(none.isError, true);
    assert.match(none.text, /No command to run: bash takes `command`/);
    assert.equal(ws.runs.length, 1);
  });

  it('shows both ends of a stream the Workspace cut, from the file it saved', async () => {
    const path = `${KERNEL_OUTPUT_DIR}/stdout.log`;
    const whole = numbered(5000);
    const kept = numbered(2000, 3001);
    const ws = fakeWorkspace(() => ({
      exitCode: 1,
      stdout: kept,
      stderr: 'boom\n',
      truncated: {
        stdout: {
          status: 'saved', path, totalBytes: bytesOf(whole), totalLines: 5000, firstLine: 3001,
        },
      },
    }), { [path]: whole });
    const got = await callBash(ws, { command: 'make' });
    assert.equal(got.isError, true);
    assert.ok(got.text.startsWith('line 1\nline 2\n'));
    assert.match(got.text, new RegExp(`left out here; the whole output is in ${path.replace(/\./g, '\\.')}`));
    assert.match(got.text, /line 5000\nboom\n/);
    assert.match(got.text, /Command exited with code 1/);
    assert.ok(ws.runs[0].options.cwd === COMPUTER_CWD);
  });

  it('names its default timeout in its description', () => {
    const tool = createComputerBash();
    assert.match(tool.description, /300 by default/);
    assert.match(tool.description, /first and last lines/);
  });
});
