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
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/web';
import { describe, it } from 'node:test';
import { memfs } from '../src/agent/memfs.js';
import { gitServer, hasGit } from './git-server.js';

/** Blocks this thread's event loop for `ms`, as a long execFileSync of a test does. */
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

describe('the test git server', { skip: !hasGit() && 'git is not installed' }, () => {
  it('keeps a connection through a block of the event loop longer than Node\'s keep-alive', async () => {
    // Its server shares the loop with the client: with Node's default keep-alive timeout (5 s),
    // the server's timer fired in the same turn as the next request on the connection the
    // client kept, and reset it (ECONNRESET in okf.test.js and topicsapi.test.js under load).
    const srv = await gitServer();
    try {
      srv.create('kb');
      srv.commitElsewhere('kb', 'a.md', 'a\n');
      const clone = async () => {
        const fs = memfs();
        await fs.mkdirp('/w');
        await git.clone({
          fs, http, dir: '/w', url: `${srv.base}/kb.git`, ref: 'main', singleBranch: true, depth: 1,
        });
        return fs.promises.readFile('/w/a.md', 'utf8');
      };
      assert.equal(await clone(), 'a\n');
      block(6000);
      assert.equal(await clone(), 'a\n');
    } finally {
      await srv.close();
    }
  });
});
