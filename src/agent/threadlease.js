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

import { leaseAddress } from './leaseaddress.js';

const SETUP_MS = 5 * 60 * 1000;
// Native slicc closes a listener that has had no offer for an hour; a linked enrollment without
// a job for as long ends here too, so its hold on the object (`hold`) is bounded.
const IDLE_MS = 60 * 60 * 1000;
const RECHECK_MS = 60000;
const stampOK = (s) => s?.users === 'enforce' && s.uid === 0;
const forbidden = () => new Response(null, { status: 403 });
const gone = { status: 404, error: 'No such browser session.' };
const denied = { status: 403, error: 'This thread is not eligible for a browser session.' };

/** One waiting connection in one ThreadAgent. Trust permits notices, never reads. Only the
 * native broker approves a holder, scope and time. Only the thread identity is durable.
 *
 * The enrollment lives in this object's memory, and the terminal's WebSocket is no activity to
 * the runtime: a quiet object is evicted after 70-140 s, which drops both. So each enrollment
 * holds the object (`hold`, the Agents SDK's keepAlive) from enroll until it is retired.
 */
export class ThreadLease {
  constructor({
    origin, id, policy, create, image, clock = Date.now, hold = async () => () => {},
  }) {
    Object.assign(this, {
      origin, id, policy, create, image, clock, hold,
    });
    this.generation = 0;
    // The release of each enrollment's hold, while it is current.
    this.held = new WeakMap();
  }

  /** Invalidate even an enrollment that is still awaiting its policy read. */
  retire(s = this.current) {
    if (s !== this.current) {
      return;
    }
    this.generation += 1;
    this.current = undefined;
    if (s) {
      clearTimeout(s.timer);
      this.held.get(s)?.();
      this.held.delete(s);
      s.requester?.close();
    }
  }

  /** Hold the object for `s`. A hold that arrives after `s` was retired is released at once. */
  keep(s) {
    Promise.resolve().then(() => this.hold()).then((release) => {
      if (this.current === s) {
        this.held.set(s, release);
      } else {
        release();
      }
    }, (e) => {
      console.log(JSON.stringify({ route: 'agent', lease: 'hold failed', error: e?.message }));
    });
  }

  /** The current listener is linked; it stays so until it has had no job for IDLE_MS. */
  touch() {
    this.current.linked = true;
    this.current.idleBy = Math.max(this.current.idleBy || 0, this.clock() + IDLE_MS);
  }

  live(s) {
    if (!s || this.current !== s || this.image() !== 'slicc') {
      return false;
    }
    const conn = s.requester?.connection();
    // waiting is false during a job. Once trusted, the idle deadline replaces the setup one.
    if ((conn?.waiting && !s.linked)
      || (s.linked && ['pending', 'active'].includes(s.requester?.job()?.phase))) {
      this.touch();
    }
    return !conn?.closed && this.clock() < s.policy.expires
      && this.clock() < (s.linked ? s.idleBy : s.setupBy);
  }

  /** A late policy read must neither authorize nor close a replacement connection. */
  async check(s) {
    if (this.live(s)) {
      const now = await this.policy(s.operator).catch(() => null);
      if (this.live(s) && now?.version === s.policy.version) {
        return true;
      }
    }
    if (s) {
      this.retire(s);
    }
    return false;
  }

  /** Notice policy loss while the terminal is idle too. Reads, results and upgrades never
   * depend on this timer: they recheck at the point of use.
   */
  arm() {
    const s = this.current;
    clearTimeout(s.timer);
    const until = Math.min(s.policy.expires, s.linked ? s.idleBy : s.setupBy);
    s.timer = setTimeout(async () => {
      if (await this.check(s) && this.current === s) {
        this.arm();
      }
    }, Math.max(0, Math.min(RECHECK_MS, until - this.clock())));
  }

  /** Check both enrollment and holder across the result-stage await. A new request in the
   * same waiting terminal is not the request whose page was read. Expiry is native's fixed
   * approval deadline, never a timestamp touched by a read.
   */
  async operation(s, stamp, { stage, signal }) {
    const job = s.requester?.job();
    if (!stampOK(stamp) || signal.aborted || !await this.check(s) || signal.aborted
      || !this.live(s)) {
      return false;
    }
    if (stage !== 'result') {
      return stage === 'request';
    }
    const now = s.requester.job();
    return !!job?.jkt && job.phase === 'active' && now?.phase === 'active'
      && now.jkt === job.jkt && now.expires === job.expires && this.clock() < now.expires;
  }

  async enroll(operator, version) {
    if (this.current && !this.live(this.current)) {
      this.retire();
    }
    const before = this.generation;
    const policy = operator && await this.policy(operator).catch(() => null);
    if (!this.origin || !policy?.assignment || policy.version !== version
      || this.image() !== 'slicc' || before !== this.generation) {
      return denied;
    }
    if (this.current) {
      return { status: 409, error: 'A terminal is already enrolled.' };
    }
    const session = crypto.randomUUID();
    const endpoint = `${this.origin}/lease/${this.id}/${session}`;
    const s = {
      operator, policy, session, endpoint, setupBy: this.clock() + SETUP_MS,
    };
    this.generation += 1;
    this.current = s;
    this.arm();
    this.keep(s);
    try {
      const requester = await this.create({
        endpoint,
        authorize: (stamp) => stampOK(stamp) && this.live(s),
        check: (stamp, info) => this.operation(s, stamp, info),
        onJob: (job) => {
          // Only a trusted connection receives a pending notice. Ending *one job* must not
          // close that listener. The requester closes both when its parent socket disconnects.
          // Every job of a linked listener starts its idle hour again.
          if (this.current === s && (job.phase === 'pending' || s.linked)) {
            this.touch();
          }
        },
      }, policy.assignment, () => this.live(s));
      if (!this.live(s) || !requester?.connection || !requester.enrollBroker) {
        requester?.close();
        throw new Error('unavailable');
      }
      s.requester = requester;
      if (!await this.check(s) || !this.live(s)) {
        return denied;
      }
      return this.view(s);
    } catch {
      this.retire(s);
      return { status: 503, error: 'The native browser requester is unavailable.' };
    }
  }

  /** Only the host requester's public view; no model-supplied command or guest holder key. */
  // eslint-disable-next-line class-methods-use-this
  view(s) {
    const { command, fingerprint, waiting } = s.requester.connection();
    const job = s.requester.job();
    const phase = job?.phase;
    const idle = s.pinned ? 'connecting' : 'enrolled';
    const linkPhase = s.linked ? 'finishing' : idle;
    const listener = waiting ? 'waiting' : linkPhase;
    const reviewing = phase === 'pending' || phase === 'active';
    return {
      session: s.session,
      command,
      fingerprint,
      pinned: !!s.pinned,
      // An ended child is not an ended enrollment; finished may still be crossing the wire.
      phase: reviewing ? phase : listener,
      ...(reviewing ? { scope: job.scope, ttlSeconds: job.ttlSeconds, expires: job.expires } : {}),
    };
  }

  async control(operator, { action, session, fingerprint }) {
    if (this.current && !this.live(this.current)) {
      this.retire();
    }
    const s = this.current;
    if (action === 'status' && !session && (!s?.requester || s.operator !== operator)) {
      return { phase: 'none' };
    }
    if (!s?.requester || s.operator !== operator
      || ((action !== 'status' || session) && s.session !== session)) {
      return gone;
    }
    if (action === 'end') {
      this.retire(s);
      return { phase: 'ended' };
    }
    if (!await this.check(s) || !this.live(s)) {
      return action === 'status' && !session ? { phase: 'none' } : gone;
    }
    if (action === 'link') {
      if (s.pinned || s.requester.job() || typeof fingerprint !== 'string'
        || !/^[a-f0-9]{64}$/.test(fingerprint) || !s.requester.enrollBroker(fingerprint)) {
        return { status: 409, error: 'Cannot link this terminal. End enrollment and try again.' };
      }
      s.pinned = true;
      s.setupBy = this.clock() + SETUP_MS;
      this.arm();
    }
    return this.view(s);
  }

  /** Only the requester's scoped link facade reaches the kernel. */
  open(stamp) {
    const s = this.current;
    if (!stampOK(stamp) || !this.live(s) || !s.pinned) {
      throw new Error('EACCES');
    }
    return s.requester.facades.link.hook(stamp);
  }

  /** Both paths go through the same live object and policy gate. Only fetchBroker knows the
   * pinned certificate and exact child id. Never rewrite the child to the parent here.
   */
  async upgrade(request) {
    const s = this.current;
    if (!s?.pinned || leaseAddress(request.url)?.endpoint !== s.endpoint
      || !await this.check(s) || !this.live(s)) {
      return forbidden();
    }
    return s.requester.fetchBroker(request);
  }
}
