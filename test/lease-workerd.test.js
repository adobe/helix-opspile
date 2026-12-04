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
import { spawn } from 'node:child_process';
import {
  mkdtemp, readFile, rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fixtureConfig } from '../scripts/lease-fixture/database.mjs';
import { build } from '../scripts/computer-images.mjs';
import { syncImages, waitForReady } from '../scripts/dev-computer/check.mjs';

const origin = 'http://127.0.0.1:18381';
const scope = 'https://acme.example';
const { OPSPILE_FIXTURE_BROKER: binary } = process.env;

/** Start the native test adapter (never native slicc or a browser). Its only document is a
 * string in Go memory; it uses the actual native lease registry and signed TLS protocol.
 */
function broker(t, view, mode) {
  const endpoint = view.command.split(' ')[4];
  assert.equal(new URL(endpoint).origin, origin.replace('http:', 'https:'));
  const child = spawn(binary, ['-test.run=^TestSyntheticDocument$', '-test.v'], {
    env: {
      FIXTURE_ENDPOINT: endpoint.replace('https:', 'http:'),
      FIXTURE_MODE: mode || '',
      FIXTURE_JKT: mode === 'wrong holder' ? 'A'.repeat(43) : view.jkt,
    },
    stdio: ['pipe', 'pipe', 'inherit', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(() => {
    child.stdin.end();
    child.kill();
  });
  return {
    resumeSnapshot: () => child.stdio[3].end('1'),
    send: (value) => child.stdin.write(`${value}\n`),
    async see(event) {
      for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const { done, value } = await lines.next();
        assert.ok(!done, `broker stopped before ${event}`);
        if (value.startsWith('fixture:')) {
          const cut = value.indexOf(' ');
          assert.equal(value.slice(8, cut), event);
          return JSON.parse(value.slice(cut + 1));
        }
      }
    },
  };
}

test('signed native grants through two workerd ThreadAgent Workspaces', {
  skip: !binary && 'The read-only Native browser lease fixture workflow builds the test broker.',
  timeout: 240000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'opspile-document-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = crypto.randomUUID();
  const config = JSON.parse(await readFile('scripts/dev-computer/wrangler.json', 'utf8'));
  delete config.env;
  config.main = resolve('scripts/lease-fixture/worker.mjs');
  config.vars = { REQUIRE_TOKEN: '1', COMPUTER_TOKEN: token, PUBLIC_ORIGIN: origin.replace('http:', 'https:') };
  config.ratelimits = [{ name: 'LEASE_LIMIT', namespace_id: '1', simple: { limit: 12, period: 60 } }];
  const cfg = await fixtureConfig(dir, config);
  const dev = spawn(resolve('node_modules/.bin/wrangler'), ['dev', '-c', cfg, '--ip', '127.0.0.1',
    '--port', '18381', '--inspector-port', '18382', '--persist-to', dir], { stdio: 'ignore' });
  t.after(() => dev.kill());
  await waitForReady(origin, { token, limit: 30000 });
  await syncImages(origin, await build(), { token });
  const post = async (path, data) => {
    const res = await fetch(origin + path, {
      method: 'POST',
      headers: { 'x-opspile-computer-token': token },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(30000),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(!body.error, body.error);
    return body;
  };
  const session = (thread, action, data) => post(`/fixture/session?thread=${thread}`, { action, ...data });
  const run = (thread, command) => post(`/?thread=${thread}`, { image: 'slicc', command });
  const start = async (thread, duration = '10m') => {
    const enrolled = await session(thread, 'enroll');
    assert.equal(enrolled.phase, 'enrolled');
    const out = await run(thread, `slicc lease start --allow ${scope} --for ${duration}`);
    assert.equal(out.exitCode, 0, out.stderr);
    const [, handle] = /^Lease: ([a-f0-9-]+)$/m.exec(out.stdout);
    const view = await session(thread, 'status', enrolled);
    assert.equal(view.phase, 'pending');
    assert.equal(view.scope.url, scope);
    return {
      thread, handle, view, session: enrolled.session,
    };
  };
  const act = (thread, handle, action) => run(
    thread,
    `slicc lease exec playwright-cli --lease ${handle} ${action}`,
  );
  const refused = (out, why) => {
    assert.notEqual(out.exitCode, 0);
    assert.equal(out.stdout, '');
    if (why) {
      assert.match(out.stderr, why);
    }
  };
  const pair = async (job, mode) => {
    const native = broker(t, job.view, mode);
    const fp = await native.see('pin');
    const paired = await session(job.thread, 'pair', {
      session: job.session,
      jkt: job.view.jkt,
      fingerprint: mode === 'wrong broker' ? '0'.repeat(64) : fp,
    });
    assert.ok(paired.paired);
    native.send('connect');
    return native;
  };
  const waitPhase = async (thread, phase) => {
    const end = Date.now() + 5000;
    let last;
    while (Date.now() < end) {
      // Native ready/close and the Worker's notification cross in flight.
      // eslint-disable-next-line no-await-in-loop
      last = (await session(thread, 'status')).phase;
      if (last === phase) {
        return;
      }
    }
    assert.fail(`expected ${phase}, last phase ${last}`);
  };
  for (const thread of ['a', 'b']) {
    // eslint-disable-next-line no-await-in-loop
    const help = await run(thread, 'slicc lease --help && slicc tray --help');
    assert.equal(help.exitCode, 0, help.stderr);
  }
  const a = await start('a');
  refused(await act('a', a.handle, 'snapshot'), /E_PENDING/);
  const native = await pair(a);
  const offer = await native.see('offer');
  assert.deepEqual(offer.allow, [{ kind: 'origin', url: scope }]);
  assert.equal(offer.ttlSeconds, 600);
  refused(await act('a', a.handle, 'snapshot'), /E_PENDING/);
  native.send('issue fixture');
  const grant = await native.see('grant'); // native asserts exactly 600s from issuance
  await waitPhase('a', 'active');
  assert.equal((await session('b', 'status')).phase, 'none');
  refused(await act('b', a.handle, 'snapshot'));
  const b = await start('b');
  assert.notEqual(b.handle, a.handle);
  assert.notEqual(b.view.jkt, a.view.jkt);
  refused(await act('b', a.handle, 'snapshot'));
  refused(await act('b', b.handle, 'snapshot'), /E_PENDING/);
  assert.equal((await run('b', 'slicc lease stop')).exitCode, 0);
  assert.equal((await act('a', a.handle, `goto ${scope}/page`)).exitCode, 0);
  assert.equal((await act('a', a.handle, 'snapshot')).stdout.trim(), 'Synthetic document');
  assert.equal((await act('a', a.handle, 'snapshot')).stdout.trim(), 'Synthetic document');
  refused(await run('a', `slicc lease start --allow ${scope} --for 20m`), /E_BUSY/);
  refused(await act('a', a.handle, 'goto https://offsite.example'), /E_SCOPE/);
  native.send('inspect');
  assert.deepEqual(await native.see('registry'), [grant]);
  native.send('revoke');
  await native.see('ended');
  await waitPhase('a', 'none');
  refused(await act('a', a.handle, 'snapshot'));
  // Independent enrollments, with the same target workerd and real signed requester. No PTY.
  /* eslint-disable no-await-in-loop */
  for (const mode of ['wrong holder', 'wrong broker', 'deny', 'expire']) {
    const job = await start('a', mode === 'expire' ? '4s' : '10m');
    refused(await act('a', job.handle, 'snapshot'), /E_PENDING/);
    const owner = await pair(job, mode);
    if (mode.startsWith('wrong')) {
      await owner.see('refused');
    } else {
      await owner.see('offer');
      owner.send(mode === 'deny' ? 'deny' : 'issue fixture');
      if (mode === 'expire') {
        await owner.see('grant');
      }
      await owner.see('ended');
    }
    refused(await act('a', job.handle, 'snapshot'));
    if ((await session('a', 'status')).session) {
      await session('a', 'end', { session: job.session });
    }
  }
  /* eslint-enable no-await-in-loop */
  const losing = await start('a');
  const owner = await pair(losing, 'withdraw');
  await owner.see('offer');
  owner.send('issue fixture');
  await owner.see('grant');
  await waitPhase('a', 'active');
  assert.equal((await act('a', losing.handle, `goto ${scope}/page`)).exitCode, 0);
  const result = act('a', losing.handle, 'snapshot');
  await owner.see('reading'); // request gate passed; the native document has the text
  assert.ok((await session('a', 'withdraw')).withdrawn);
  owner.resumeSnapshot(); // release the synthetic result, not permission to deliver it
  refused(await result);
  await owner.see('ended');
  refused(await act('a', losing.handle, 'snapshot'));
  await session('a', 'restore');
  assert.equal((await session('a', 'status')).phase, 'none');
});
