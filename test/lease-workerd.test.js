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
import { imagesUnbuilt } from './images-installed.js';
import { syncImages, waitForReady } from '../scripts/dev-computer/check.mjs';

const origin = 'http://127.0.0.1:18381';
const scope = 'https://acme.example';
const { OPSPILE_FIXTURE_BROKER: binary } = process.env;

/** Start the native test adapter (never native slicc or a browser). Its only document is a
 * string in Go memory; it uses the actual native lease registry and signed TLS protocol.
 */
function broker(t, view, mode, dir) {
  const endpoint = view.command.split(' ')[4];
  assert.equal(new URL(endpoint).origin, origin.replace('http:', 'https:'));
  const child = spawn(binary, ['-test.run=^TestSyntheticDocument$', '-test.v'], {
    env: {
      FIXTURE_ENDPOINT: endpoint,
      FIXTURE_THREAD: view.command.split(' ')[6],
      FIXTURE_FINGERPRINT: view.fingerprint,
      FIXTURE_MODE: mode,
      XDG_CONFIG_HOME: dir,
    },
    stdio: ['pipe', 'pipe', 'inherit', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(() => {
    child.stdin.end();
    child.kill();
  });
  return {
    exited: new Promise((done) => { child.once('close', done); }),
    resumeSnapshot: () => child.stdio[3].end('1'),
    disconnect: () => child.kill(),
    send: (value) => child.stdin.write(`${value}\n`),
    async see(event) {
      for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const { done, value } = await lines.next();
        assert.ok(!done, `broker stopped before ${event}`);
        if (/^\s+\w+_test.go:\d+:/.test(value)) {
          assert.fail(value);
        }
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
  skip: (!binary && 'The read-only Native browser lease fixture workflow builds the test broker.')
    || imagesUnbuilt(),
  timeout: 240000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'opspile-document-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = crypto.randomUUID();
  const config = JSON.parse(await readFile('scripts/dev-computer/wrangler.json', 'utf8'));
  delete config.env;
  config.main = resolve('scripts/lease-fixture/worker.mjs');
  config.vars = { REQUIRE_TOKEN: '1', COMPUTER_TOKEN: token, PUBLIC_ORIGIN: origin.replace('http:', 'https:') };
  config.ratelimits = [{ name: 'LEASE_LIMIT', namespace_id: '1', simple: { limit: 60, period: 60 } }];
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
  // The agent's browser request, as request_browser stores it: every lease needs an open one.
  const ask = async (thread) => (await session(thread, 'ask', { allow: scope, for: '10m' })).request;
  const start = async (thread, duration = '10m') => {
    await ask(thread);
    const out = await run(thread, `slicc lease start --allow ${scope} --for ${duration}`);
    assert.equal(out.exitCode, 0, out.stderr);
    return /^Lease: ([a-f0-9-]+)$/m.exec(out.stdout)[1];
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
  const phase = async (thread, wanted) => {
    const end = Date.now() + 8000;
    let last;
    while (Date.now() < end) {
      // Native ready/finished and the Worker notification cross in flight in this fixture.
      // eslint-disable-next-line no-await-in-loop
      last = (await session(thread, 'status')).phase;
      if (last === wanted) {
        return;
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => {
        setTimeout(r, 50);
      });
    }
    assert.fail(`expected ${wanted}, last phase ${last}`);
  };
  const link = async (thread, mode = 'once') => {
    const view = await session(thread, 'enroll', { request: await ask(thread) });
    assert.equal(view.phase, 'enrolled');
    const native = broker(t, view, mode, dir);
    const fingerprint = await native.see('pin');
    const linked = await session(thread, 'link', {
      session: view.session,
      fingerprint: mode === 'wrong broker' ? '0'.repeat(64) : fingerprint,
    });
    assert.ok(linked.pinned);
    native.send('connect');
    if (mode === 'wrong broker') {
      await native.see('refused');
      await session(thread, 'end', { session: view.session });
    } else {
      assert.equal(await native.see('identity'), view.fingerprint);
      if (mode === 'changed') {
        await native.see('forgotten');
      } else {
        await phase(thread, 'waiting');
      }
    }
    return { ...native, view };
  };
  for (const thread of ['a', 'b']) {
    // eslint-disable-next-line no-await-in-loop
    const help = await run(thread, 'slicc lease --help && slicc tray --help');
    assert.equal(help.exitCode, 0, help.stderr);
  }
  const a = await link('a', 'seed');
  const h = await start('a');
  const offer = await a.see('offer');
  assert.deepEqual(offer.allow, [{ kind: 'origin', url: scope }]);
  // Without --can a lease is read-only (wasi-slicc 1.89.0 scopes).
  assert.deepEqual(offer.can, ['read']);
  assert.equal(offer.ttlSeconds, 600);
  refused(await act('a', h, 'snapshot'), /E_PENDING/);
  a.send('issue fixture');
  const grant = await a.see('grant'); // native verifies exactly 600s from issuance
  await phase('a', 'active');
  assert.equal((await session('b', 'status')).phase, 'none');
  refused(await act('b', h, 'snapshot'));
  const b = await link('b');
  assert.notEqual(b.view.fingerprint, a.view.fingerprint);
  const bh = await start('b');
  assert.notEqual(bh, h);
  assert.notEqual((await b.see('offer')).jkt, offer.jkt);
  refused(await act('b', h, 'snapshot'));
  refused(await act('b', bh, 'snapshot'), /E_PENDING/);
  b.send('stop in guest');
  assert.equal((await run('b', 'slicc lease stop')).exitCode, 0);
  await b.see('ended');
  await phase('b', 'waiting');
  const evicted = await start('b');
  await b.see('offer');
  b.send('issue fixture');
  await b.see('grant');
  await phase('b', 'active');
  assert.ok((await session('b', 'evict')).interrupted);
  await phase('b', 'none');
  refused(await act('b', evicted, 'snapshot'));
  const restored = await session('b', 'enroll', { request: await ask('b') });
  assert.equal(restored.fingerprint, b.view.fingerprint); // just identity survived
  assert.notEqual(restored.session, b.view.session);
  assert.equal(restored.pinned, false);
  await session('b', 'end', { session: restored.session });
  assert.equal((await act('a', h, `goto ${scope}/page`)).exitCode, 0);
  assert.equal((await act('a', h, 'snapshot')).stdout.trim(), 'Synthetic document');
  assert.equal((await act('a', h, 'snapshot')).stdout.trim(), 'Synthetic document');
  // Busy, and its request is approved already: one lease per request.
  refused(await run('a', `slicc lease start --allow ${scope} --for 20m`));
  refused(await act('a', h, 'goto https://offsite.example'), /E_SCOPE/);
  // A read-only request's lease: the host admits no op of another scope, nor an expansion past
  // the request (src/agent/leasefacade.js answers it EACCES before the requester sees it).
  refused(await act('a', h, 'eval document.title'));
  refused(await run('a', `slicc lease expand ${h} --can eval`));
  a.send('inspect');
  // A lease whose offer carried `can` is live (its scope can change) once its data connection is.
  assert.deepEqual(await a.see('registry'), [{ ...grant, live: true }]);
  a.send('revoke');
  await a.see('ended');
  await phase('a', 'waiting');
  refused(await act('a', h, 'snapshot'));
  // A scope beyond reading is wider than the read-only request: the job is retired before the
  // terminal can fetch it for review, and the request is refused.
  await ask('a');
  refused(await run('a', `slicc lease start --allow ${scope} --for 10m --can eval`), /E_UNAVAILABLE/);
  await a.see('gone');
  await phase('a', 'waiting');
  // A request that asks for eval: a lease with it fits, and its offer carries it to review.
  await session('a', 'ask', { allow: scope, for: '10m', can: ['eval'] });
  const scoped = await run('a', `slicc lease start --allow ${scope} --for 10m --can eval`);
  assert.equal(scoped.exitCode, 0, scoped.stderr);
  assert.deepEqual((await a.see('offer')).can, ['read', 'eval']);
  a.send('deny');
  await a.see('ended');
  await phase('a', 'waiting');
  const second = await start('a'); // no second enrollment, command, or pin
  assert.notEqual(second, h);
  assert.notEqual((await a.see('offer')).jkt, offer.jkt);
  refused(await act('a', second, 'snapshot'), /E_PENDING/);
  a.send('deny');
  await a.see('ended');
  await phase('a', 'waiting');
  refused(await act('a', second, 'snapshot'));
  const interrupted = await start('a');
  await a.see('offer');
  a.send('issue fixture');
  await a.see('grant');
  await phase('a', 'active');
  a.disconnect();
  await phase('a', 'none');
  refused(await act('a', interrupted, 'snapshot'));
  const next = await link('a', 'known');
  assert.equal(next.view.fingerprint, a.view.fingerprint);
  assert.notEqual(next.view.session, a.view.session);
  refused(await act('a', interrupted, 'snapshot'));
  const short = await start('a', '4s');
  await next.see('offer');
  refused(await act('a', short, 'snapshot'), /E_PENDING/);
  next.send('issue fixture');
  await next.see('grant');
  await next.see('ended');
  refused(await act('a', short, 'snapshot'));
  await session('a', 'refile');
  await phase('a', 'none');
  assert.equal(await next.exited, 0); // the old native process released its local trust lock
  const changed = await link('a', 'changed'); // native refuses the changed key and forgets it
  assert.notEqual(changed.view.fingerprint, a.view.fingerprint);
  await phase('a', 'none');
  const losing = await link('a', 'withdraw');
  const losingHandle = await start('a');
  await losing.see('offer');
  losing.send('issue fixture');
  await losing.see('grant');
  await phase('a', 'active');
  assert.equal((await act('a', losingHandle, `goto ${scope}/page`)).exitCode, 0);
  const result = act('a', losingHandle, 'snapshot');
  await losing.see('reading'); // native holds the synthetic text between request and result gates
  assert.ok((await session('a', 'withdraw')).withdrawn);
  losing.resumeSnapshot();
  refused(await result);
  // The waiting requester's close tears down both channels, including the native process.
  await losing.exited;
  refused(await act('a', losingHandle, 'snapshot'));
  await session('a', 'restore');
  assert.equal((await session('a', 'status')).phase, 'none');
  await link('a', 'wrong broker');
  const wrong = await link('a', 'wrong holder');
  const wrongHandle = await start('a');
  await wrong.see('refused');
  refused(await act('a', wrongHandle, 'snapshot'));
});
