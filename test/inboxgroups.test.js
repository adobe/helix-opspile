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

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { d1 } from './d1.js';

// What migration 0124's triggers keep, asked of the threads as teamPage asked them before.
const FROM_THREADS = `SELECT t.team, COALESCE(t.logical_thread, t.thread) AS g, COUNT(*) AS n,
    SUM(t.messages) AS total, MAX(COALESCE(t.last_at, t.any_at)) AS latest
  FROM threads t
  WHERE t.kind != 'ignore' AND NOT (t.kind = 'channel' AND t.last_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM messages m WHERE m.thread = t.thread AND m.author_key IS NOT NULL
      AND m.deleted = 0))
  GROUP BY 1, 2 ORDER BY 1, 2`;
const KEPT = 'SELECT team, g, n, total, latest FROM inbox_groups ORDER BY team, g';

/** A small random number generator, so that a failing sequence can be run again. */
function random(seed) {
  let s = seed % 2147483647;
  return () => {
    s = (s * 48271) % 2147483647;
    return s / 2147483647;
  };
}

describe('inbox_groups (migration 0124)', () => {
  const thread = (D, key, row = {}) => {
    const values = [key, key, row.team || 'helix', row.kind || 'alert', row.last_at ?? null,
      row.any_at ?? null, row.messages ?? 1, row.logical_thread ?? null];
    D.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org,
        team, kind, path, last_at, any_at, messages, updated_at, logical_thread)
      VALUES (?, 'slack', 'E1', 'C1', ?, 'acme', ?, ?, 'p/', ?, ?, ?, '2026-11-30', ?)`)
      .run(...values);
  };
  const message = (D, key, id, row = {}) => D.sqlite.prepare(`INSERT INTO messages
      (source, tenant, channel_id, id, thread, at, author_key, deleted)
    VALUES ('slack', 'E1', 'C1', ?, ?, '2026-11-30T10:00:00Z', ?, ?)`)
    .run(id, key, row.author_key ?? null, row.deleted ?? 0);

  it('adds up what teamPage grouped from the threads', () => {
    const D = d1();
    thread(D, 'a', { any_at: '2026-11-30T10:00:00Z', messages: 2 });
    thread(D, 'b', { any_at: '2026-11-30T11:00:00Z', logical_thread: 'a' });
    thread(D, 'c', { kind: 'ignore', any_at: '2026-11-30T12:00:00Z', logical_thread: 'a' });
    // A channel thread of system notices only does not count, until someone posts in it.
    thread(D, 'd', { kind: 'channel', any_at: '2026-11-30T09:00:00Z' });
    assert.deepEqual(D.rows(KEPT), [
      {
        team: 'helix', g: 'a', n: 2, total: 3, latest: '2026-11-30T11:00:00Z',
      }]);
    message(D, 'd', 'd.1', { author_key: 'slack:E1:U1' });
    assert.deepEqual(D.rows(KEPT).map((r) => [r.g, r.n]), [['a', 2], ['d', 1]]);
    // The newest thread leaves the group for another team: the group's newest is the next one.
    D.sqlite.exec("UPDATE threads SET team = 'aem' WHERE thread = 'b'");
    assert.deepEqual(D.rows(KEPT), D.rows(FROM_THREADS));
    assert.equal(D.rows(KEPT).find((r) => r.team === 'helix' && r.g === 'a').latest, '2026-11-30T10:00:00Z');
  });

  it('stays what the threads add up to, whatever happens to them', () => {
    for (let seed = 1; seed <= 25; seed += 1) {
      const D = d1();
      const r = random(seed);
      const pick = (list) => list[Math.floor(r() * list.length)];
      const keys = [];
      let made = 0;
      const at = () => (r() < 0.15 ? null : `2026-11-${String(10 + Math.floor(r() * 20)).padStart(2, '0')}T10:00:00Z`);
      for (let step = 0; step < 120; step += 1) {
        const op = r();
        if (op < 0.25 || !keys.length) {
          const key = `t${made}`;
          made += 1;
          thread(D, key, {
            team: pick(['helix', 'aem']),
            kind: pick(['alert', 'channel', 'ignore']),
            last_at: at(),
            any_at: at(),
            messages: Math.floor(r() * 5),
            logical_thread: keys.length && r() < 0.5 ? pick(keys) : null,
          });
          keys.push(key);
        } else if (op < 0.7) {
          const key = pick(keys);
          const col = pick(['team', 'logical_thread', 'kind', 'last_at', 'any_at', 'messages']);
          const value = {
            team: () => pick(['helix', 'aem']),
            logical_thread: () => (r() < 0.3 ? null : pick(keys)),
            kind: () => pick(['alert', 'channel', 'ignore']),
            last_at: at,
            any_at: at,
            messages: () => Math.floor(r() * 5),
          }[col]();
          D.sqlite.prepare(`UPDATE threads SET ${col} = ? WHERE thread = ?`).run(value, key);
        } else if (op < 0.85) {
          message(D, pick(keys), `m${step}`, {
            author_key: r() < 0.5 ? 'slack:E1:U1' : null, deleted: r() < 0.2 ? 1 : 0,
          });
        } else if (op < 0.95) {
          const ids = D.rows('SELECT id FROM messages ORDER BY id');
          const row = ids.length ? pick(ids) : null;
          if (row) {
            const change = pick([
              'UPDATE messages SET deleted = 1 - deleted WHERE id = ?',
              "UPDATE messages SET author_key = CASE WHEN author_key IS NULL THEN 'slack:E1:U2' END WHERE id = ?",
              'DELETE FROM messages WHERE id = ?',
            ]);
            D.sqlite.prepare(change).run(row.id);
          }
        } else {
          const key = pick(keys);
          D.sqlite.prepare('DELETE FROM threads WHERE thread = ?').run(key);
          keys.splice(keys.indexOf(key), 1);
        }
        assert.deepEqual(D.rows(KEPT), D.rows(FROM_THREADS), `seed ${seed}, step ${step}`);
      }
    }
  });
});
