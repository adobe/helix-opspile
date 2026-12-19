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
import { SCRIPTS } from './ui.js';

/** ui/talk.js in Node: its TalkSession, on a page without the panel. */
function load() {
  const Address = { fragmentOf: () => new URLSearchParams() };
  // eslint-disable-next-line no-new-func
  return new Function('Address', 'location', 'globalThis', `${SCRIPTS['talk.js']}\nreturn TalkSession;`)(
    Address,
    { href: 'https://inbox.example/inbox/@me' },
    {},
  );
}
const TalkSession = load();

/** A promise and its resolve and reject, for the browser's answers in the order a test says. */
function later() {
  let resolve;
  let reject;
  const promise = new Promise((y, n) => {
    resolve = y;
    reject = n;
  });
  return { promise, resolve, reject };
}

/**
 * What a session acquires, each step answered when the test says (`steps.mic`, `.ctx`,
 * `.token`), counting what is let go of.
 */
function browser() {
  const steps = { mic: later(), ctx: later(), token: later() };
  const count = {
    tracks: 0, contexts: 0, closed: 0, sockets: 0, socketsClosed: 0, tokens: 0,
  };
  const io = {
    microphone: () => steps.mic.promise,
    audioContext: () => {
      count.contexts += 1;
      const close = async () => {
        count.closed += 1;
      };
      return { resume: () => steps.ctx.promise, close };
    },
    token: () => {
      count.tokens += 1;
      return steps.token.promise;
    },
    socket: () => {
      count.sockets += 1;
      const close = () => {
        count.socketsClosed += 1;
      };
      return { close };
    },
  };
  const stop = () => {
    count.tracks += 1;
  };
  const mic = { getTracks: () => [{ stop }] };
  return {
    steps, count, io, mic,
  };
}

const tick = () => new Promise((r) => {
  setImmediate(r);
});

describe('Talk (ui/talk.js)', () => {
  it('lets go of the microphone it is given after Stop, and goes no further (#1060)', async () => {
    const b = browser();
    const failed = [];
    const s = new TalkSession(b.io, { failed: (e) => failed.push(e) });
    const started = s.start();
    assert.equal(s.stop(), true);
    b.steps.mic.resolve(b.mic);
    assert.equal(await started, false);
    assert.equal(b.count.tracks, 1);
    assert.equal(b.count.contexts, 0);
    assert.equal(b.count.tokens, 0);
    assert.deepEqual(failed, []);
  });

  it('lets go of the microphone and the audio context after a Stop while it resumes', async () => {
    const b = browser();
    const s = new TalkSession(b.io);
    const started = s.start();
    b.steps.mic.resolve(b.mic);
    await tick();
    s.stop();
    b.steps.ctx.resolve();
    assert.equal(await started, false);
    assert.deepEqual([b.count.tracks, b.count.closed, b.count.tokens], [1, 1, 0]);
  });

  it('opens no socket after a Stop while the client secret is asked', async () => {
    const b = browser();
    const s = new TalkSession(b.io);
    const started = s.start();
    b.steps.mic.resolve(b.mic);
    b.steps.ctx.resolve();
    await tick();
    s.stop();
    b.steps.token.resolve({ url: 'wss://voice.example', token: 't' });
    assert.equal(await started, false);
    assert.deepEqual([b.count.tracks, b.count.closed, b.count.sockets], [1, 1, 0]);
  });

  it('lets go of each thing once, however often it is stopped', async () => {
    const b = browser();
    const s = new TalkSession(b.io);
    b.steps.mic.resolve(b.mic);
    b.steps.ctx.resolve();
    b.steps.token.resolve({ url: 'wss://voice.example', token: 't' });
    assert.equal(await s.start(), true);
    assert.equal(s.stop(), true);
    assert.equal(s.stop(), false);
    s.release();
    assert.deepEqual([b.count.tracks, b.count.closed, b.count.socketsClosed], [1, 1, 1]);
  });

  it('a step that fails stops it and says so, but not of a session stopped already', async () => {
    const b = browser();
    const failed = [];
    const s = new TalkSession(b.io, { failed: (e) => failed.push(e.message) });
    const started = s.start();
    b.steps.mic.resolve(b.mic);
    await tick();
    b.steps.ctx.reject(new Error('no audio'));
    assert.equal(await started, false);
    assert.deepEqual(failed, ['no audio']);
    assert.equal(s.closed, true);
    assert.equal(b.count.tracks, 1);

    // Stopped while the browser asked; its refusal is no one's news (the next session's least).
    const c = browser();
    const quiet = [];
    const t = new TalkSession(c.io, { failed: (e) => quiet.push(e) });
    const asked = t.start();
    t.stop();
    c.steps.mic.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    assert.equal(await asked, false);
    assert.deepEqual(quiet, []);
  });
});
