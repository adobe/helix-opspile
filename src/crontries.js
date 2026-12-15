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
 * The cron's tries of a job too heavy to try every run (`cron_tries`): when it last tried, whatever
 * came of it. A try is no outcome: it says nothing of what the job made, only when the cron may
 * try again.
 */

/**
 * Takes the cron's try of `job` at `now`, in one statement: only while it was never tried or its
 * last try is `gap` (ms) old, so two runs at once try it once, and a try that fails waits `gap` as
 * one that came to something does (docs/models/TopicRebuild.tla). True when taken.
 */
export async function claimTry(env, job, now, gap) {
  const res = await env.DB.prepare(`INSERT INTO cron_tries (job, tried_at) VALUES (?1, ?2)
    ON CONFLICT (job) DO UPDATE SET tried_at = excluded.tried_at
    WHERE cron_tries.tried_at <= ?3`)
    .bind(job, now.toISOString(), new Date(now.getTime() - gap).toISOString()).run();
  return Boolean(res?.meta?.changes);
}
