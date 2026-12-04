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

/** One enrollment in one ThreadAgent's memory. This is not a grant store. The requester
 * implements the signed protocol and the native broker alone authorizes documents and time.
 * Keep the synchronous identity check separate from the fresh, asynchronous policy check.
 */
const REVIEW_MS = 5 * 60 * 1000;
const RECHECK_MS = 60000;
const stampOK = (s) => s?.users === 'enforce' && s.uid === 0;
const forbidden = () => new Response(null, { status: 403 });
const gone = { status: 404, error: 'No such browser session.' };
const denied = { status: 403, error: 'This thread is not eligible for a browser session.' };

export class ThreadLease {
  constructor({
    origin, id, policy, create, image, clock = Date.now,
  }) {
    Object.assign(this, {
      origin, id, policy, create, image, clock,
    });
    this.generation = 0;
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
      s.requester?.close();
    }
  }

  live(s) {
    return !!s && this.current === s && this.image() === 'slicc'
      && this.clock() < Math.min(s.deadline, s.policy.expires)
      && s.requester?.job()?.phase !== 'ended';
  }

  /** Revalidate on ingress, on every complete guest operation and before releasing page text.
   * A check that started on A can neither authorize nor retire its replacement B.
   */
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

  /** An authenticated operator has requested one job. The generation check is the commit point:
   * simultaneous enrollments, image replacement and eviction cannot transfer its authority.
   */
  async enroll(operator, version) {
    if (this.current && !this.live(this.current)) {
      this.retire();
    }
    const before = this.generation;
    const policy = operator && await this.policy(operator).catch(() => null);
    if (!operator || !this.origin || !policy?.assignment || policy.version !== version
      || this.image() !== 'slicc' || before !== this.generation) {
      return denied;
    }
    if (this.current) {
      return { status: 409, error: 'A session is already enrolled.' };
    }
    const session = crypto.randomUUID();
    const endpoint = `${this.origin}/lease/${this.id}/${session}`;
    const s = {
      operator, policy, session, endpoint, deadline: this.clock() + REVIEW_MS,
    };
    this.generation += 1;
    this.current = s;
    const arm = () => {
      clearTimeout(s.timer);
      const remaining = Math.min(s.deadline, policy.expires) - this.clock();
      s.timer = setTimeout(async () => {
        if (await this.check(s) && this.live(s)) {
          arm();
        }
      }, Math.max(0, Math.min(RECHECK_MS, remaining)));
    };
    arm();
    try {
      const requester = await this.create({
        endpoint,
        guestPair: false,
        once: true,
        authorize: (stamp) => stampOK(stamp) && this.live(s),
        check: async (stamp, { signal }) => stampOK(stamp) && !signal.aborted
          && await this.check(s) && !signal.aborted && this.live(s),
        onJob: (job) => {
          if (this.current !== s) {
            return;
          }
          if (job.phase === 'ended') {
            this.retire(s);
          }
          if (job.phase === 'active') {
            // Native approval is the only transition that supplies the absolute deadline.
            if (s.approved || !this.live(s) || !Number.isSafeInteger(job.expires)) {
              this.retire(s);
            } else {
              s.approved = true;
              s.deadline = job.expires;
              arm();
            }
          }
        },
      });
      if (!this.live(s) || !requester?.job || !requester.pair) {
        requester?.close();
        throw new Error('unavailable');
      }
      s.requester = requester;
      if (!await this.check(s) || !this.live(s)) {
        return denied;
      }
      return { session, phase: 'enrolled' };
    } catch {
      this.retire(s);
      return { status: 503, error: 'The native browser requester is unavailable.' };
    }
  }

  /** Staff RPC. No degree of membership lets another operator take over a pending pairing. */
  async control(operator, {
    action, session, jkt, fingerprint,
  }) {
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
      return gone;
    }
    if (action === 'pair') {
      const job = s.requester.job();
      if (!job || job.phase !== 'pending' || !jkt || jkt !== job.jkt
        || typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)
        || !s.requester.pair(fingerprint, jkt).ok) {
        return { status: 409, error: 'Cannot pair this broker to this pending request.' };
      }
      s.paired = true;
    }
    const view = s.requester.job();
    // Only the requester's host view: never accept a review command from model or shell output.
    return view ? {
      session: s.session,
      phase: view.phase,
      jkt: view.jkt,
      command: view.command,
      scope: view.scope,
      ttlSeconds: view.ttlSeconds,
      expires: view.expires,
      paired: !!s.paired,
    } : { session: s.session, phase: 'enrolled' };
  }

  /** The ordinary kernel's link hook, not a CDP hook. The actual protocol belongs to slicc. */
  open(stamp) {
    const s = this.current;
    if (!stampOK(stamp) || !this.live(s) || !s.requester) {
      throw new Error('EACCES');
    }
    return s.requester.facades.link.hook(stamp);
  }

  /** Only an already paired session reaches the TLS requester; no (re)enrollment on ingress. */
  async upgrade(request) {
    const s = this.current;
    if (!s?.paired || request.url !== s.endpoint || !await this.check(s) || !this.live(s)) {
      return forbidden();
    }
    return s.requester.fetchBroker(request);
  }
}
