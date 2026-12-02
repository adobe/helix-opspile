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
 * A schedule callback of the ThreadAgent that failed, armed again a while later. The Agents SDK
 * runs a callback that throws three times within a second or so, and then drops it; D1 turns
 * queries away for minutes at times ("D1 DB is overloaded"), which would end there whatever the
 * callback was to do: a request's deadline, its watchdog, a wake-up, the wrap-up. So a failure is
 * not thrown to the SDK: the callback is armed again, LATE_SECONDS later and twice as long each
 * time after (`late` in its payload counts them), LATE_TRIES times, an hour in all. The last
 * failure is thrown, for the SDK to try and drop. What is armed again runs from its start, so the
 * callback has to be one that may: each of these reads what it acts on again.
 */

/** How long until the first time again; each next waits twice as long. */
export const LATE_SECONDS = 60;
/** How many times running a failed callback is armed again: 1 + 2 + … + 32 minutes. */
export const LATE_TRIES = 6;

/**
 * Runs `run()`, schedule callback `callback` of `agent` (its `schedule`) with `payload`; when it
 * throws, arms the callback again with `late` counted up, and resolves to `{ result: 'later' }`.
 */
export async function orLater(agent, callback, payload, run) {
  try {
    return await run();
  } catch (e) {
    const late = (payload && payload.late) || 0;
    if (late >= LATE_TRIES) {
      throw e;
    }
    const seconds = LATE_SECONDS * 2 ** late;
    await agent.schedule(seconds, callback, { ...payload, late: late + 1 });
    console.log(JSON.stringify({
      route: 'agent', schedule: 'later', callback, late: late + 1, seconds, error: e.message,
    }));
    return { result: 'later', error: e.message };
  }
}
