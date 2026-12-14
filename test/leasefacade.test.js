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
 * The screened lease facade (src/agent/leasefacade.js): what the kernel sends reaches the
 * requester as it came, unless its opening record is one `admit` refuses.
 */

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { screened } from '../src/agent/leasefacade.js';

const frame = (type, body) => {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const out = new Uint8Array(bytes.length + 5);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, bytes.length);
  out.set(bytes, 5);
  return out;
};
const open = (o) => frame(1, JSON.stringify({ v: 1, open: { kind: 'lease', ...o } }));
const joined = (list) => Buffer.concat(list.map((b) => Buffer.from(b)));

function pair(admit) {
  const inner = {
    sent: [],
    send(b) {
      this.sent.push(b);
    },
    close() {
      this.closed = true;
    },
  };
  const conn = screened(inner, admit, 'not this');
  const got = [];
  let closed = 0;
  conn.onmessage = (b) => got.push(b);
  conn.onclose = () => {
    closed += 1;
  };
  return {
    inner, conn, got, closed: () => closed,
  };
}

it('passes on an admitted opening whole, however it was cut, and everything after it', () => {
  const p = pair((o) => o.op === 'snapshot');
  const record = open({ op: 'snapshot', handle: 'h' });
  for (let at = 0; at < record.length; at += 4) {
    p.conn.send(record.subarray(at, at + 4));
  }
  assert.deepEqual(joined(p.inner.sent), Buffer.from(record));
  p.conn.send(new Uint8Array([3]));
  assert.deepEqual([...p.inner.sent.at(-1)], [3]);
  // What the requester answers reaches the kernel.
  p.inner.onmessage(new Uint8Array([1, 2]));
  p.inner.onclose('done');
  assert.deepEqual(p.got.map((b) => [...b]), [[1, 2]]);
  assert.equal(p.closed(), 1);
});

it('answers a refused opening EACCES itself, and the requester gets nothing', () => {
  const throws = () => {
    throw new Error('no');
  };
  for (const admit of [() => false, () => 'yes', throws]) {
    const p = pair(admit);
    p.conn.send(open({ op: 'expand', handle: 'h', args: { can: ['storage'] } }));
    assert.deepEqual(p.inner.sent, []);
    assert.ok(p.inner.closed);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(p.got[0].subarray(5))), { reset: 'EACCES: not this' });
    assert.equal(p.closed(), 1);
    p.conn.send(new Uint8Array([3]));
    assert.deepEqual(p.inner.sent, []);
  }
});

it('leaves what the requester refuses anyway to it, malformed or not a lease', () => {
  const never = () => assert.fail('admit asked');
  const cases = [
    frame(2, '{}'), // not a control record
    frame(1, 'not json'),
    frame(1, new Uint8Array([0xff, 0xfe])), // not UTF-8
    frame(1, JSON.stringify({ v: 2, open: { kind: 'lease', op: 'expand' } })),
    frame(1, JSON.stringify({ v: 1, open: { kind: 'agent', op: 'expand' } })),
    joined([open({ op: 'goto' }), new Uint8Array([1])]), // more than one record at once
    frame(1, 'x'.repeat(8193)), // longer than the requester takes
  ];
  for (const bytes of cases) {
    const p = pair(never);
    p.conn.send(bytes);
    assert.deepEqual(joined(p.inner.sent), Buffer.from(bytes));
  }
  // Closed by the kernel before it was whole: the requester is closed too.
  const p = pair(never);
  p.conn.send(open({ op: 'goto' }).subarray(0, 9));
  p.conn.close();
  assert.ok(p.inner.closed);
  assert.deepEqual(p.inner.sent, []);
});
