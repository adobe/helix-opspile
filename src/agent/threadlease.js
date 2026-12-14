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

import {
  CONTROL, expandFits, grantedCan, leaseFits, opFits, OPS,
} from './browserscope.js';
import { leaseAddress } from './leaseaddress.js';
import { screened } from './leasefacade.js';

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
 *
 * A lease is for a browser request (src/browserrequests.js): `start` needs the thread's open
 * request (`request`), and the job must fit it (`leaseFits`), else it is retired before the
 * terminal can fetch it (below). What the person saw on the request's card is the ceiling:
 * native may grant less, a scope record (the operator's console) that widens the lease past it
 * ends the lease, an op runs only with a scope both have (`opFits`), and an expansion asks only
 * within it (`expandFits`). `events` hears what the request's record follows: the listener
 * `linked`, a job `refused`, `approved` (and each change of its grant since), `ended`. A result
 * is returned only while its request is still open.
 */
export class ThreadLease {
  constructor({
    origin, id, policy, create, image, clock = Date.now, hold = async () => () => {},
    request = async () => null, events = {},
  }) {
    Object.assign(this, {
      origin, id, policy, create, image, clock, hold, request, events,
    });
    this.generation = 0;
    // The release of each enrollment's hold, while it is current.
    this.held = new WeakMap();
    // Each enrollment's request: `asked` by the start being checked, `held` by its job.
    this.asks = new WeakMap();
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
    const first = conn?.waiting && !s.linked;
    if (first || (s.linked && ['pending', 'active'].includes(s.requester?.job()?.phase))) {
      this.touch();
    }
    // Once trusted, the request is told of it; until that lands, at every check again.
    const a = this.ask(s);
    if (s.linked && !a.told && !conn?.closed) {
      a.told = true;
      this.tell('linked', s).then((ok) => {
        a.told = ok;
      });
    }
    return !conn?.closed && this.clock() < s.policy.expires
      && this.clock() < (s.linked ? s.idleBy : s.setupBy);
  }

  /** The operator of the current enrollment while its terminal is linked and idle, or null. */
  linkedOperator() {
    const s = this.current;
    return this.live(s) && s.linked && s.requester?.connection().waiting ? s.operator : null;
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
        this.sync(s);
        this.arm();
      }
    }, Math.max(0, Math.min(RECHECK_MS, until - this.clock())));
  }

  /** Tell `events` without letting a failure there reach the requester: whether it landed. */
  tell(name, ...args) {
    const failed = (e) => {
      console.log(JSON.stringify({ route: 'agent', lease: name, error: e?.message }));
      return false;
    };
    try {
      return Promise.resolve(this.events[name]?.(...args)).then((ok) => ok !== false, failed);
    } catch (e) {
      return Promise.resolve(failed(e));
    }
  }

  /** A job of `s`'s requester changed (`onJob`). Pending: it must fit the request `start` was
   * checked for, else it throws. The waiting requester (wasi-slicc's createWaitingWorkerRequester)
   * has sent the terminal its notice (job id and holder, no scope) before it calls this; the
   * throw stops the job (E_UNAVAILABLE), which retires it, and the terminal's fetch of its
   * `/job/<id>` gets 410: the scope, which only that connection carries, never reaches review.
   * Should the notice ever carry the scope, this check has to move before it.
   *
   * Active: approved, or changed since by a scope record (the operator extended, narrowed or
   * widened it in the console), which the requester has taken already. A lease wider than its
   * request is ended the same way, by throwing: the host cannot keep the requester to fewer
   * sites, as it never sees where a `goto` goes, and the person approved only the request.
   */
  job(s, job) {
    const a = this.ask(s);
    if (job.phase === 'pending') {
      const { asked } = a;
      a.asked = undefined;
      if (!leaseFits(asked, job)) {
        this.tell('refused', asked, job);
        throw new Error('the lease does not fit its request');
      }
      a.held = asked.id;
      a.request = asked;
    } else if (job.phase === 'active' && a.held) {
      if (!leaseFits(a.request, job)) {
        a.widened = true;
        throw new Error('the lease is wider than its request');
      }
      this.sync(s);
    } else if (job.phase === 'ended' && a.held) {
      const id = a.held;
      const ended = a.widened ? { ...job, reason: 'E_WIDENED' } : job;
      Object.assign(a, { held: undefined, request: undefined, widened: false });
      // After the grant's write in flight, so that the two land in order.
      if (a.writing) {
        a.writing.then(() => this.tell('ended', id, ended));
      } else {
        this.tell('ended', id, ended);
      }
    }
  }

  /**
   * Write what the job of `s` holds (sites, scopes and deadline) to its request
   * (`events.approved`), so the card and the request's end follow native: one write at a time,
   * of the latest. A scope record that arrives meanwhile is written after it; a failed write is
   * written again at the next recheck (`arm`).
   */
  sync(s) {
    const a = this.ask(s);
    const job = s.requester?.job();
    if (a.writing || !a.held || job?.phase !== 'active') {
      return;
    }
    const grant = JSON.stringify([job.jkt, job.expires, job.scopes, job.can]);
    if (grant === a.wrote) {
      return;
    }
    a.writing = this.tell('approved', a.held, job).then((ok) => {
      a.writing = undefined;
      if (ok) {
        a.wrote = grant;
        this.sync(s);
      }
    });
  }

  /** The request state of enrollment `s`. */
  ask(s) {
    if (!this.asks.has(s)) {
      this.asks.set(s, {});
    }
    return this.asks.get(s);
  }

  /** Check both enrollment and holder across the result-stage await. A new request in the
   * same waiting terminal is not the request whose page was read. Expiry is native's deadline,
   * which only the operator extends (a result whose deadline changed meanwhile is withheld),
   * never a timestamp touched by a read.
   *
   * An op runs only with a scope both the job's request asked for and the lease holds now
   * (`opFits`; an unknown grant is read alone), as the broker checks too; its result returns
   * only while the lease still holds it. An expansion (`expand`, its asks screened by `open`)
   * needs the job's request open, as a result does.
   */
  async operation(s, stamp, { op, stage, signal }) {
    const job = s.requester?.job();
    const asking = stage === 'request' && op === 'start';
    const a = this.ask(s);
    const { held } = a;
    // Only the requester's own ops (browser-lease.mjs's gate), none added later.
    const known = CONTROL.has(op) || OPS.has(op) || op === 'expand';
    if (!stampOK(stamp) || !known || !['request', 'result'].includes(stage) || signal.aborted
      || !await this.check(s) || signal.aborted || !this.live(s)) {
      return false;
    }
    if (stage === 'request' && !asking && op !== 'expand') {
      return CONTROL.has(op) || opFits(op, a.request, s.requester.job());
    }
    // A lease starts only for a request nobody approved a lease for yet, and a result returns
    // only while the job's request is still open: not denied in the card meanwhile.
    const open = await this.request().catch(() => null);
    if (signal.aborted || !this.live(s)) {
      return false;
    }
    if (asking) {
      if (open?.status !== 'pending') {
        return false;
      }
      a.asked = open;
      return true;
    }
    const now = s.requester.job();
    return !!job?.jkt && job.phase === 'active' && now?.phase === 'active'
      && now.jkt === job.jkt && now.expires === job.expires && this.clock() < now.expires
      && !!held && a.held === held && open?.id === held
      && (op === 'expand' || opFits(op, a.request, now));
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
          if (job) {
            this.job(s, job);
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
      // What the terminal shows for approval, then what native granted of it: every site and
      // scope, and the deadline, which a scope record moves.
      ...(reviewing ? {
        scope: job.scope,
        scopes: Array.isArray(job.scopes) ? job.scopes : [job.scope],
        can: grantedCan(job),
        ttlSeconds: job.ttlSeconds,
        expires: job.expires,
      } : {}),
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

  /** Only the requester's scoped link facade reaches the kernel. An expansion beyond the job's
   * request never reaches it (`screened`): the requester's check sees the op, not what it asks.
   */
  open(stamp) {
    const s = this.current;
    if (!stampOK(stamp) || !this.live(s) || !s.pinned) {
      throw new Error('EACCES');
    }
    const why = 'more than the browser request asked for; ask with a new request_browser';
    return screened(s.requester.facades.link.hook(stamp), (o) => o.op !== 'expand'
      || expandFits(this.ask(s).request, o.args), why);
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
