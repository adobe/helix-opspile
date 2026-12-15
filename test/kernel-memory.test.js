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
 * The memory the kernel expects a program to start with (`Images.sizeOf().initial`): what it
 * places a process into a Dynamic Worker by (its `isolates.memory`, src/agent/agent.js) until
 * the process says how large it is. Up to 1.196.33 it read the import section out of step and
 * guessed jq's 64 MiB below 1 MiB, so the four jq of one pipeline could share one isolate of
 * 128 MB and all die with "Worker exceeded memory limit".
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { build } from '../scripts/computer-images.mjs';
import { imagesUnbuilt } from './images-installed.js';

/** The images are built from node_modules: skipped where it is not what the lockfile pins. */
const UNBUILT = imagesUnbuilt();

// The kernel's Cloudflare build imports `RpcTarget` from workerd; outside it, a plain class.
registerHooks({
  resolve: (specifier, context, next) => (specifier === 'cloudflare:workers'
    ? { url: 'data:text/javascript,export class RpcTarget {}', shortCircuit: true }
    : next(specifier, context)),
});
const { Images } = await import('@ai-ecoverse/slicc-kernel/cloudflare');

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = 64 * 1024;
const MiB = 2 ** 20;

const leb = (n) => {
  const out = [];
  let v = n;
  do {
    const low = v % 128;
    v = Math.floor(v / 128);
    out.push(v ? low + 128 : low);
  } while (v);
  return out;
};
const name = (text) => [...leb(text.length), ...Buffer.from(text)];
const section = (id, body) => [id, ...leb(body.length), ...body];

/**
 * A module as an Emscripten pthreads build is (jq's): functions of type () -> () imported
 * under `funcs` (`[module, name]`), then its memory, imported and shared, of `pages` at first;
 * or, with `own`, a memory of its own after the imports, as a WASI program has.
 */
function moduleOf(pages, funcs, { own = false } = {}) {
  const imports = funcs.map(([m, n]) => [...name(m), ...name(n), 0x00, 0x00]);
  if (!own) {
    imports.push([...name('env'), ...name('memory'), 0x02, 0x03, ...leb(pages), ...leb(32768)]);
  }
  const bytes = Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [0x01, 0x60, 0x00, 0x00]),
    ...section(2, [...leb(imports.length), ...imports.flat()]),
    ...(own ? section(5, [0x01, 0x00, ...leb(pages)]) : []),
  ]);
  // A module V8 compiles: what is tested is a real one.
  assert.ok(new WebAssembly.Module(bytes));
  return bytes;
}

/** The memory the kernel expects `bytes` to start with, in bytes. */
async function guessed(bytes) {
  const images = new Images();
  const { image } = await images.register(bytes);
  return images.sizeOf(image).initial;
}

/**
 * What V8 reads as the first memory of each module at `paths` (imported or its own), in
 * pages: its type reflection, in a Node of its own that has it on.
 */
function declared(paths) {
  const script = `
    const { readFileSync } = require('node:fs');
    const memory = (m) => [...WebAssembly.Module.imports(m), ...WebAssembly.Module.exports(m)]
      .find((d) => d.kind === 'memory');
    console.log(JSON.stringify(process.argv.slice(1).map((f) => {
      const m = memory(new WebAssembly.Module(readFileSync(f)));
      return m && m.type ? m.type.minimum : null;
    })));
  `;
  const env = { ...process.env };
  // The test runner marks its children so; this one runs no tests.
  delete env.NODE_TEST_CONTEXT;
  const argv = ['--experimental-wasm-type-reflection', '-e', script, ...paths];
  return JSON.parse(execFileSync(process.execPath, argv, {
    encoding: 'utf8', env, maxBuffer: 1024 * 1024,
  }));
}

describe('the memory the kernel expects a program to start with', () => {
  const FUNCS = [
    ['wasi_snapshot_preview1', 'fd_write'],
    ['env', '__syscall_openat'],
    ['env', 'emscripten_check_blocking_allowed'],
  ];

  it('is the imported memory, past the names of the imports before it', async () => {
    assert.equal(await guessed(moduleOf(1024, FUNCS)), 64 * MiB);
    assert.equal(await guessed(moduleOf(276, FUNCS)), 276 * PAGE);
    assert.equal(await guessed(moduleOf(1024, [])), 64 * MiB);
  });

  it('is the memory of its own, past the imports', async () => {
    assert.equal(await guessed(moduleOf(424, FUNCS, { own: true })), 424 * PAGE);
  });

  it('is what every program of the images declares', { skip: UNBUILT }, async () => {
    const built = await build();
    const programs = new Map([...built.layers.values()].flatMap((l) => l.layer.files)
      .filter((f) => f.path.endsWith('.wasm') && f.sha256)
      .map((f) => [f.sha256, f.path]));
    const paths = [...programs.values()];
    assert.ok(paths.some((p) => p.endsWith('/jq.wasm')), 'the images have jq');
    const pages = declared(paths.map((p) => join(root, p)));
    const guesses = await Promise.all([...programs.keys()].map((h) => guessed(built.blobs.get(h))));
    const wrong = paths.flatMap((p, i) => {
      if (pages[i] === null) {
        return [`${p}: V8 reads no memory`];
      }
      return guesses[i] === pages[i] * PAGE ? [] : [
        `${p}: ${(guesses[i] / MiB).toFixed(2)} MiB, declares ${((pages[i] * PAGE) / MiB).toFixed(2)} MiB`,
      ];
    });
    assert.deepEqual(wrong, []);
  });
});
