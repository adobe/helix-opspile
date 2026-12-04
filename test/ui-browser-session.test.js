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
import { it } from 'node:test';
import { SCRIPTS } from './ui.js';

it('the operator dialog enrolls, pairs the displayed holder, ends, and refuses incomplete review', async () => {
  const code = SCRIPTS['inbox.js'];
  const start = code.indexOf('async function browserSession(thread)');
  const end = code.indexOf('const nearBottom', start);
  const box = { querySelectorAll: () => [], querySelector: () => ({ value: 'public pin' }) };
  const label = {};
  const nodes = { '[data-review]': box, '[role="status"]': label, '[data-close]': {} };
  const dlg = {
    open: true, querySelector: (q) => nodes[q], addEventListener() {}, showModal() {},
  };
  const document = { body: { append() {} } };
  const sent = [];
  let data = { phase: 'none' };
  const request = async (method, path, body) => {
    assert.equal(method, 'POST');
    assert.equal(path, '/api/agent/lease');
    sent.push(body);
    return { ok: true, data };
  };
  // eslint-disable-next-line no-new-func
  const open = new Function('toNode', 'request', 'document', 'esc', `${code.slice(start, end)
  };return browserSession;`)(() => dlg, request, document, String);
  await open('thread A');
  assert.match(box.innerHTML, /Enroll this thread/);
  const click = (act) => box.onclick({ target: { dataset: { act } } });
  data = { session: 'one', phase: 'enrolled' };
  await click('enroll');
  assert.match(box.innerHTML, /End session/);
  data = {
    session: 'one',
    phase: 'pending',
    jkt: 'holder',
    command: 'fixture review',
    scope: { url: 'https://acme.example' },
    ttlSeconds: 600,
  };
  await click('status');
  assert.match(box.innerHTML, /fixture review/);
  await click('pair');
  assert.deepEqual(sent.at(-1), {
    thread: 'thread A',
    action: 'pair',
    session: 'one',
    fingerprint: 'public pin',
    jkt: 'holder',
  });
  delete data.scope;
  await click('status');
  assert.match(label.textContent, /Incomplete/);
  assert.doesNotMatch(box.innerHTML, /data-act="pair"/);
  data = { phase: 'ended' };
  await click('end');
  assert.equal(sent.at(-1).session, 'one');
  assert.match(box.innerHTML, /Enroll this thread/);
});
