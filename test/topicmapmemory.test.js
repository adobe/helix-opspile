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
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { measure, syntheticInbox } from '../scripts/topic-map-memory.mjs';

// The collector, to see what each step keeps (scripts/topic-map-memory.mjs).
setFlagsFromString('--expose-gc');
globalThis.gc = globalThis.gc || runInNewContext('gc');

/**
 * A Worker's isolate has 128 MB. The build of production's map (4,459 threads, Dec 2026) went
 * past it in a queue batch (`exceededMemory`): it kept the vectors as arrays of numbers, a copy
 * of them in eight bytes a dimension for the places, and an object per thread's posters as long
 * as the highest person's id. On a made-up 5,000 threads it kept 52 MB of heap at its most then;
 * now about 16, and no more of the vectors than two copies in four bytes a dimension.
 */
describe('the topic map\'s build, in memory', () => {
  it('keeps little of a 5,000-thread map at any step', { timeout: 120000 }, async () => {
    const { env } = await syntheticInbox(5000);
    const { built, steps } = await measure(env);
    assert.equal(built.threads, 5000);
    const byStep = Object.fromEntries(steps.map((s) => [s.step, s]));
    assert.deepEqual(Object.keys(byStep), ['read', 'vectors', 'centred', 'clusters', 'places',
      'stored', 'reconciled']);
    for (const s of steps) {
      assert.ok(s.heap < 30, `${s.step} keeps ${s.heap} MB of heap`);
      assert.ok(s.heap + s.buffers < 70, `${s.step} keeps ${s.heap + s.buffers} MB`);
    }
    // The vectors: four bytes a dimension (5,000 × 768 × 4 = 14.6 MB), and the reconcile's parts
    // hold them alone, once the centred ones are gone.
    assert.ok(byStep.vectors.buffers < 17, `the vectors take ${byStep.vectors.buffers} MB`);
    assert.ok(byStep.reconciled.buffers < 17);
    const [, one] = [...built.parts.threads][0];
    assert.ok(one.vector instanceof Float32Array);
  });
});
