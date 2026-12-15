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
  canOf, CONTROL, expandFits, grantedCan, leaseFits, opFits, OPS, sitesOf,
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
 * `linked`, a job `refused`, `approved` (and each change of its grant since), `ended`. A command
 * runs, and a result is returned, only while its request is still open: End now in the inbox
 * ends the request first, then its job here (`stop`). A command runs only of a scope whose grant
 * is on the record (`approved` wrote it, and its audit row), so the agent never uses a grant the
 * audit trail does not have.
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
        // A job whose request ended without this object being told (End now, a denial) ends.
        if (await this.closed(s)) {
          this.retire(s);
        } else if (this.current === s) {
          this.arm();
        }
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
      // The host's own reasons: a scope record widened it past its request, or the agent
      // stopped it itself (native says E_REVOKED for that too).
      let { reason } = job;
      if (a.widened) {
        reason = 'E_WIDENED';
      } else if (a.stopped === id && reason === 'E_REVOKED') {
        reason = 'E_STOPPED';
      }
      const ended = reason === job.reason ? job : { ...job, reason };
      // Nothing of this job is the next one's: its request, grant on the record, asks.
      for (const k of ['held', 'request', 'stopped', 'recorded', 'expanding']) {
        a[k] = undefined;
      }
      a.widened = false;
      // After the grant's write in flight, so that the two land in order.
      if (a.writing) {
        a.writing.then(() => this.tell('ended', id, ended));
      } else {
        this.tell('ended', id, ended);
      }
    }
  }

  /**
   * Write what the job of `s` holds (sites, scopes and deadline) to its request, with its audit
   * row (`events.approved`, with what the agent asked for with `expand`), so the card and the
   * request's end follow native: one write at a time, of the latest. A scope record that
   * arrives meanwhile is written after it; a failed write is written again at the next recheck
   * (`arm`). Once one is written, its scopes are `recorded`: what a command may use.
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
    const { held, expanding } = a;
    const asked = expanding && { sites: [...expanding.sites], can: [...expanding.can] };
    a.writing = this.tell('approved', held, job, asked).then((ok) => {
      a.writing = undefined;
      if (ok) {
        a.wrote = grant;
        if (a.held === held) {
          a.recorded = grantedCan(job);
        }
        this.sync(s);
      }
    });
  }

  /**
   * What the agent asked for on the job of `s` with `slicc lease expand` (`args`, within its
   * request), so that the change that grants it is recorded as such (`expanded`).
   */
  // eslint-disable-next-line class-methods-use-this
  expanding(a, args) {
    const sites = args.allow === undefined ? [] : sitesOf(args.allow).sites || [];
    const can = (canOf(args.can).can || []).filter((c) => c !== 'read');
    // eslint-disable-next-line no-param-reassign
    a.expanding ??= { sites: new Set(), can: new Set() };
    sites.forEach((x) => a.expanding.sites.add(`${x.kind} ${x.url}`));
    can.forEach((c) => a.expanding.can.add(c));
  }

  /**
   * End now in the inbox, recorded already (src/browserrequests.js `revokeBrowserRequest`): the
   * job of request `id`, where this enrollment holds it, ends as a revoke in the terminal does.
   * The enrollment is retired, which closes the requester and so its job (E_REVOKED, whose
   * record is the End's). Whether it held it.
   */
  stop(id) {
    const s = this.current;
    if (!s || !id || this.ask(s).held !== id) {
      return false;
    }
    this.retire(s);
    return true;
  }

  /**
   * Whether the job of `s` holds a request that is no longer open, as D1 answered (ended in the
   * inbox while this object was not told, or denied): never when D1 did not answer.
   */
  async closed(s) {
    const { held } = this.ask(s);
    if (!held) {
      return false;
    }
    const open = await Promise.resolve().then(() => this.request())
      .then((r) => r ?? null, () => undefined);
    return open !== undefined && open?.id !== held && this.current === s
      && this.ask(s).held === held;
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
   * An op runs only with a scope the job's request asked for, the lease holds now (`opFits`;
   * an unknown grant is read alone), as the broker checks too, and the record of its grant has
   * (`recorded`: a widening is used once its audit row is written, a narrowing at once); and only
   * while the job's request is still open, not ended in the inbox (End now). Its result returns
   * only while the lease still holds it. An expansion (`expand`, its asks screened by `open`)
   * needs the job's request open, as a result does. Stopping, pairing and the status are no
   * command: the agent's own stop is told apart from a revoke (E_STOPPED).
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
    if (stage === 'request' && !asking && CONTROL.has(op)) {
      if (op === 'stop' && held) {
        a.stopped = held;
      }
      return true;
    }
    // A lease starts only for a request nobody approved a lease for yet, and a command or a
    // result only while the job's request is still open: not denied, nor ended in the inbox.
    // A read that fails refuses it too; the log tells that apart from an ended request.
    const open = await this.request().catch((e) => {
      console.log(JSON.stringify({
        route: 'agent', lease: 'request', op, stage, error: e?.message,
      }));
      return null;
    });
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
    if (stage === 'request' && op !== 'expand') {
      return this.command(s, op, { jkt: job?.jkt, held, open }, signal);
    }
    const now = s.requester.job();
    return !!job?.jkt && job.phase === 'active' && now?.phase === 'active'
      && now.jkt === job.jkt && !!held && a.held === held && open?.id === held
      && now.expires === job.expires && this.clock() < now.expires
      && (op === 'expand' || opFits(op, a.request, now));
  }

  /**
   * Whether the request stage admits command `op` of the job of `s` (`jkt`, holding request
   * `held`; `open` the thread's open request as read): of the job's request, still open, and of
   * a scope it asked for and the lease holds now. Not yet approved, it goes on for the requester
   * to refuse (E_PENDING): it runs nothing for a job not active, and the approval comes over the
   * wire, another event than this check's, so not in between. Approved, its scope must be on the
   * record too (`recorded`): one the record lacks waits for the write in flight (`sync`), so a
   * command right after an approval or a widening runs once its audit row is written.
   */
  async command(s, op, { jkt, held, open }, signal) {
    const a = this.ask(s);
    const ours = (now) => !!jkt && now?.jkt === jkt && !!held && a.held === held
      && open?.id === held && opFits(op, a.request, now);
    let now = s.requester.job();
    if (now?.phase === 'pending') {
      return ours(now);
    }
    const recorded = () => opFits(op, a.request, { can: a.recorded || [] });
    if (now?.phase !== 'active' || !ours(now)) {
      return false;
    }
    if (!recorded() && a.writing) {
      await a.writing;
      if (signal.aborted || !this.live(s)) {
        return false;
      }
      now = s.requester.job();
    }
    return now?.phase === 'active' && ours(now) && recorded();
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
   * What one within it asks for is kept (`expanding`), for the audit row of the change that
   * grants it.
   */
  open(stamp) {
    const s = this.current;
    if (!stampOK(stamp) || !this.live(s) || !s.pinned) {
      throw new Error('EACCES');
    }
    const why = 'more than the browser request asked for; ask with a new request_browser';
    return screened(s.requester.facades.link.hook(stamp), (o) => {
      const a = this.ask(s);
      if (o.op !== 'expand') {
        return true;
      }
      if (!expandFits(a.request, o.args)) {
        return false;
      }
      this.expanding(a, o.args);
      return true;
    }, why);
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
