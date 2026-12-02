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

import { DurableObject } from 'cloudflare:workers';
import { objectMeter } from './cogs/meter.js';
import { overloaded } from './d1batch.js';
import { bookmarkOf, sessionDatabase } from './d1session.js';
import { recipients } from './shares.js';
import { advanceWatermark } from './threads.js';

/** Read events are written to D1 at most this long after they happen. */
export const FLUSH_MS = 2000;
/** The retries of a failed alarm the runtime makes (Cloudflare's Alarms API). */
const ALARM_RETRIES = 6;
/** After those, a flush that failed is tried again this long after. */
const RETRY_MS = 5 * 60 * 1000;

/** D1 errors that pass: the write may work when asked again. */
const PASSING = /network connection lost|timed? ?out|internal error|reset|unavailable|too many|exceeded|try again/i;

/**
 * Whether a watermark's write failed for good (its person was deleted: a FOREIGN KEY
 * constraint), not because D1 was overloaded or its request failed on the way.
 */
export function lasting(e) {
  const said = `${e?.message || e || ''} ${e?.cause?.message || ''}`;
  return !overloaded(e) && !PASSING.test(said);
}

/**
 * One room per ops team. Inboxes of the team's members connect over WebSocket (with
 * hibernation); a read event from one member is fanned out to everyone at once and
 * written to D1 in batches, which are announced once they are written (`reads`). The
 * normalizer posts new activity and inferred reads to `/notify`, which is only fanned out
 * (it has already written D1).
 *
 * People who are not on the team connect too (`x-opspile-scoped`), for the channels of the
 * team's that are in their personal view: they hear only about those (src/shares.js,
 * `recipients`).
 */
export class TeamRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    // Counted for COGS as the team's (src/cogs/meter.js), and written when a broadcast or a
    // flush is done: a timer would keep the room from hibernating.
    this.cogs = objectMeter(env, { via: 'room', subject: () => ({ team: ctx.id.name || '' }), delay: 0 });
    this.env = this.cogs.env;
    // The inbox asks whether its socket is still there when it is back on screen (probeSockets
    // in ui/inbox.js): answered by the runtime, without waking the room.
    if (typeof WebSocketRequestResponsePair === 'function') {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
  }

  async broadcast(event) {
    try {
      await this.send(event);
    } finally {
      await this.cogs.meter.flush();
    }
  }

  async send(event) {
    const data = JSON.stringify(event);
    for (const { ws } of await recipients(this.env, event, this.sockets())) {
      try {
        ws.send(data);
      } catch {
        // closed sockets are dropped by the runtime
      }
    }
  }

  sockets() {
    return this.ctx.getWebSockets().map((ws) => {
      const [person, , scope] = this.ctx.getTags(ws);
      return { ws, person: Number(person), scoped: scope === 'scoped' };
    });
  }

  /**
   * Announces reads that are in D1 now, `{ type: 'reads', reads: [{ person, thread, at }],
   * bookmark }`: the inboxes reload on it, since one reloaded on the `read` itself would still
   * have the thread unread. `bookmark` is the D1 session's that wrote them (src/d1session.js):
   * with read replication on, a reload from it reads a copy that has them. A scoped socket hears
   * only of the threads it hears about.
   */
  async flushed(reads, bookmark = null) {
    const all = this.sockets();
    const heard = new Map();
    for (const r of reads) {
      // eslint-disable-next-line no-await-in-loop
      for (const { ws } of await recipients(this.env, { thread: r.thread }, all)) {
        heard.set(ws, [...(heard.get(ws) || []), r]);
      }
    }
    for (const [ws, theirs] of heard) {
      try {
        ws.send(JSON.stringify({ type: 'reads', reads: theirs, ...(bookmark ? { bookmark } : {}) }));
      } catch {
        // closed sockets are dropped by the runtime
      }
    }
  }

  async read(person, thread, at) {
    if (!person || typeof thread !== 'string' || typeof at !== 'string') {
      return;
    }
    const key = `read:${person}:${thread}`;
    const pending = await this.ctx.storage.get(key);
    if (!pending || at > pending.at) {
      await this.ctx.storage.put(key, { person, thread, at });
    }
    // Before the broadcast, which reads D1 for a scoped socket and may fail: a read kept without
    // an alarm would wait for the next read to be written (docs/models/ReadFlush.tla).
    if (!(await this.ctx.storage.getAlarm())) {
      await this.ctx.storage.setAlarm(Date.now() + FLUSH_MS);
    }
    await this.broadcast({
      type: 'read', person, thread, at,
    });
  }

  /**
   * Writes the kept reads to D1, announces them, and only then forgets them: a throw on the way
   * (D1 overloaded, in a write or in `recipients`) leaves them for the retry, which writes them
   * again (a no-op) and announces them (docs/models/ReadFlush.tla).
   */
  async alarm(info) {
    try {
      const pending = await this.ctx.storage.list({ prefix: 'read:' });
      // One D1 session writes them, and its bookmark goes with their announcement.
      const db = sessionDatabase(this.env.DB, 'first-primary') || this.env.DB;
      const written = [];
      for (const r of pending.values()) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await advanceWatermark(db, r.person, r.thread, r.at, 'open');
          written.push({ person: r.person, thread: r.thread, at: r.at });
        } catch (e) {
          // A read that can never be written would hold up every other read of the room on
          // every run: it is dropped (deleted with the others, below), and not announced.
          if (!lasting(e)) {
            throw e;
          }
          console.error(JSON.stringify({ route: 'room', flush: 'dropped', error: e.message }));
        }
      }
      if (written.length) {
        await this.flushed(written, bookmarkOf(db));
      }
      // D1 let other events in: a newer read of the same thread may be waiting by now.
      let newer = false;
      for (const [key, r] of pending) {
        // eslint-disable-next-line no-await-in-loop
        const now = await this.ctx.storage.get(key);
        if (now && now.at !== r.at) {
          newer = true;
        } else {
          // eslint-disable-next-line no-await-in-loop
          await this.ctx.storage.delete(key);
        }
      }
      if (newer && !(await this.ctx.storage.getAlarm())) {
        await this.ctx.storage.setAlarm(Date.now() + FLUSH_MS);
      }
    } catch (e) {
      // The runtime retries a throw six times, up to about a minute apart, then sets no alarm:
      // the reads kept would wait for the next read's. The last one sets its own instead.
      if ((info?.retryCount || 0) < ALARM_RETRIES) {
        throw e;
      }
      console.error(JSON.stringify({ route: 'room', flush: 'retried', error: e.message }));
      if (!(await this.ctx.storage.getAlarm())) {
        await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
      }
    } finally {
      await this.cogs.meter.flush();
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/connect') {
      const person = Number(request.headers.get('x-opspile-person'));
      const readonly = request.headers.get('x-opspile-readonly') === '1';
      const scoped = request.headers.get('x-opspile-scoped') === '1';
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], [
        String(person), readonly ? 'readonly' : 'readwrite', scoped ? 'scoped' : 'team',
      ]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (url.pathname === '/notify' && request.method === 'POST') {
      await this.broadcast(await request.json());
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/read' && request.method === 'POST') {
      const { person, thread, at } = await request.json();
      await this.read(person, thread, at);
      return new Response(null, { status: 204 });
    }
    return new Response('not found', { status: 404 });
  }

  async webSocketMessage(ws, message) {
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    // The person comes from the authenticated connection, never from the message.
    const [tag, mode, scope] = this.ctx.getTags(ws);
    // An admin looking as someone else must not move their read state. Someone not on the team
    // reads only the threads of the channels they hear about.
    const person = Number(tag);
    if (msg.type !== 'read' || mode === 'readonly') {
      return;
    }
    const sockets = [{ person, scoped: scope === 'scoped' }];
    if ((await recipients(this.env, msg, sockets)).length) {
      await this.read(person, msg.thread, msg.at);
    }
  }

  // eslint-disable-next-line class-methods-use-this
  async webSocketClose(ws, code) {
    // 1005 (no status) and 1006 (abnormal) are reported to us but may not be sent back.
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'closing');
    } catch {
      // already closed
    }
  }
}
