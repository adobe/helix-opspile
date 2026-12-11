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

/**
 * The kernel's connection to the lease facade of wasi-slicc's requester (browser-lease.mjs
 * `facade`), screened. The requester's host check (`check`) gets a command's op, not its
 * arguments, so it cannot tell an expansion within the browser request from one beyond it. This
 * reads the connection's one opening record as the requester reads it (type 1, a u32 length,
 * JSON `{ v: 1, open }`, at most 8192 bytes), and answers one `admit` refuses with EACCES itself:
 * the requester, and so the terminal, never see it. Everything else, malformed bytes included,
 * goes on as it came, for the requester to answer.
 */

const MAX = 8192;
const encoder = new TextEncoder();

/** The facade's control record of `value`, as the requester frames its answers. */
function record(value) {
  const body = encoder.encode(JSON.stringify(value));
  const frame = new Uint8Array(body.length + 5);
  frame[0] = 1;
  new DataView(frame.buffer).setUint32(1, body.length);
  frame.set(body, 5);
  return frame;
}

/** The `open` of a complete opening record `bytes` (exactly one), or undefined. */
function opening(bytes) {
  try {
    const h = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(5)));
    return h?.v === 1 && h.open?.kind === 'lease' ? h.open : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `inner` (a FacadeConnection: `send`, `close`, `onmessage`, `onclose`), with its opening record
 * shown to `admit(open)` first: false answers it `reset` (`EACCES: why`) and closes `inner`
 * before it got anything.
 */
export function screened(inner, admit, why = 'not within the browser request') {
  let held = new Uint8Array(0);
  let through = false;
  let closed = false;
  const conn = {
    onmessage: null,
    onclose: null,
    close(reason) {
      closed = true;
      inner.close(reason);
    },
    send(bytes) {
      if (closed) {
        return;
      }
      if (through) {
        inner.send(bytes);
        return;
      }
      const next = new Uint8Array(held.length + bytes.length);
      next.set(held);
      next.set(bytes, held.length);
      held = next;
      const len = held.length >= 5 ? new DataView(held.buffer).getUint32(1) : 0;
      // Not yet whole, and could still be a record the requester takes.
      if (held.length < 5 || (held[0] === 1 && len <= MAX && held.length < len + 5)) {
        return;
      }
      through = true;
      const all = held;
      held = undefined;
      const open = all[0] === 1 && len <= MAX && all.length === len + 5 ? opening(all) : undefined;
      let ok = true;
      try {
        ok = !open || admit(open) === true;
      } catch {
        ok = false;
      }
      if (!ok) {
        closed = true;
        inner.close();
        conn.onmessage?.(record({ reset: `EACCES: ${why}` }));
        conn.onclose?.();
        return;
      }
      inner.send(all);
    },
  };
  // eslint-disable-next-line no-param-reassign
  inner.onmessage = (bytes) => conn.onmessage?.(bytes);
  // eslint-disable-next-line no-param-reassign
  inner.onclose = (reason) => conn.onclose?.(reason);
  return conn;
}
