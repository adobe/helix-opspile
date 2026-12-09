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
 * The wall clock moved to OPSPILE_TEST_NOW (an ISO time) in the process this is imported into
 * (`node --import ./test/clock.js`): `Date.now()` and `new Date()` run on from there, and a test
 * may still set `Date.now` or mock the timers. Without it, nothing changes (`node --test` runs
 * this file too).
 */

const at = process.env.OPSPILE_TEST_NOW;
if (at) {
  const Real = Date;
  const realNow = Real.now;
  const offset = Real.parse(at) - realNow();
  Real.now = () => realNow() + offset;
  globalThis.Date = new Proxy(Real, {
    construct: (target, args, newTarget) => Reflect.construct(
      target,
      args.length ? args : [realNow() + offset],
      newTarget,
    ),
    apply: () => new Real(realNow() + offset).toString(),
  });
}
