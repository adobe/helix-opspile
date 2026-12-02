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
 * The overviews of teams and customers as they were last counted (`profile_snapshots`,
 * docs/ARCHITECTURE.md, "Stored overviews"; docs/STATE-MACHINES.md): what was said in their
 * threads, and by whom, costs up to a second of D1 to count, so the cron counts it
 * (src/profilerefresh.js) and a page reads the row. A row is used while its window ends in the
 * week of now, it is younger than MAX_AGE_MS, and what people change on the team or the customer
 * (its `inputs`: its name, members, follows, decisions; read live on every view) is as it was
 * counted with: else the page counts it again, and keeps it. The knowledge base is never in it:
 * it is read live and drawn over the numbers.
 *
 * Also the admin team's partner pairs (`kind` 'partners'), as the cron last found them
 * (src/orgpartners.js).
 */

/** How old a stored overview may be: the cron counts every one at least once a day. */
export const MAX_AGE_MS = 26 * 3600000;

/** A short digest of `value` (JSON), to tell whether what people change changed. */
export async function digestOf(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value ?? null));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...hash.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The stored row of `kind` and `slug`: `{ at, week, inputs, numbers }`, or null. */
export async function readStored(env, kind, slug) {
  const row = await env.DB.prepare(`SELECT at, week, inputs, numbers FROM profile_snapshots
    WHERE kind = ? AND slug = ?`).bind(kind, String(slug)).first();
  if (!row) {
    return null;
  }
  try {
    return { ...row, numbers: JSON.parse(row.numbers) };
  } catch {
    return null;
  }
}

/** Keeps `numbers` of `kind` and `slug`, counted at `at` (ms) for the window ending in `week`. */
export async function writeStored(env, kind, slug, {
  at, week, inputs, numbers,
}) {
  await env.DB.prepare(`INSERT INTO profile_snapshots (kind, slug, at, week, inputs, numbers)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (kind, slug) DO UPDATE SET at = excluded.at,
      week = excluded.week, inputs = excluded.inputs, numbers = excluded.numbers`)
    .bind(kind, String(slug), at, week, inputs, JSON.stringify(numbers)).run();
}

/** Forgets the stored row of `kind` and `slug` (a team deleted, an org merged). */
export async function dropStored(env, kind, slug) {
  await env.DB.prepare('DELETE FROM profile_snapshots WHERE kind = ? AND slug = ?')
    .bind(kind, String(slug)).run();
}

/** Whether `stored` may be shown at `now`, for the window ending in `week`, with `inputs`. */
export function usable(stored, { now, week, inputs }) {
  return Boolean(stored) && stored.week === week && stored.inputs === inputs
    && now.getTime() - stored.at < MAX_AGE_MS && stored.at <= now.getTime() + 60000;
}

/**
 * The numbers of `kind` and `slug`: the stored ones (`stored`, read beside the live `inputs`) if
 * usable, else `count()`'s, kept for the next view (a failure to keep them is only logged). A
 * count of null (none, or merged: `keep(numbers)` false) is not kept.
 */
export async function storedOr(env, kind, slug, {
  now, week, stored, inputs, count, keep = (n) => Boolean(n),
}) {
  const digest = await digestOf(inputs);
  if (usable(stored, { now, week, inputs: digest })) {
    return stored.numbers;
  }
  const numbers = await count();
  if (keep(numbers)) {
    await writeStored(env, kind, slug, {
      at: now.getTime(), week, inputs: digest, numbers,
    }).catch((e) => console.error(JSON.stringify({
      route: 'profiles', kind, kept: 'failed', error: e.message,
    })));
  }
  return numbers;
}
