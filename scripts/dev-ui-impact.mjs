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
 * The Impact view (`/inbox/cogs/experiments/_impact`, src/impact.js) for `npm run ui:dev`: 13
 * weeks of made-up cases in the customers' channels, with what is kept for it (migration 0172):
 * the days Adobe's people used opspile, the posts they sent from it, every judgement of each
 * case (Clef's resolution and urgency), and the tools the agents used. The cases
 * worked with opspile are answered and resolved somewhat sooner, so the view has something to
 * say; the tools and the experiments' arms are mostly noise. Made up, and the same on every
 * start.
 */

const DAY = 86400000;
const HOUR = 3600000;
const WEEKS = 13;
/** How Adobe's people of the fixtures who answer use opspile, the first six: how often a day. */
const HABITS = [
  { uses: 0.85, daily: 3 },
  { uses: 0.55, daily: 2 },
  { uses: 0.3, daily: 2 },
  { uses: 0.1, daily: 1 },
  { uses: 0.7, daily: 1 },
  { uses: 0.45, daily: 1 },
];
const TOOLS = ['search_knowledge', 'read_thread', 'kb_write', 'update_draft', 'web_search', 'codemode', 'set_title'];

function random(seed) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % (2 ** 32);
    return s / 2 ** 32;
  };
}

/** The made-up cases, into the admin pages' in-memory D1 (`DB.sqlite`). */
export function seedImpact(DB, now = Date.now()) {
  const db = DB.sqlite;
  const rnd = random(23);
  const exp = (mean) => -Math.log(1 - rnd()) * mean;
  const at = (ms) => new Date(ms).toISOString();
  const channels = db.prepare(`SELECT DISTINCT t.source, t.tenant, t.channel_id, t.org, t.team
    FROM threads t LEFT JOIN orgs o ON o.slug = t.org
    WHERE t.kind = 'channel' AND t.org != '' AND COALESCE(o.type, 'customer') = 'customer'
    ORDER BY t.channel_id`).all();
  if (!channels.length) {
    return;
  }
  const customer = db.prepare('SELECT p.id FROM people p WHERE p.staff = 0 ORDER BY p.id LIMIT 1').get();
  const thread = db.prepare(`INSERT OR IGNORE INTO threads (thread, source, tenant, channel_id, root_id,
      org, team, kind, path, root_at, last_at, any_at, updated_at, messages)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'channel', 'impact/', ?, ?, ?, ?, ?)`);
  const message = db.prepare(`INSERT OR IGNORE INTO messages (source, tenant, channel_id, id, thread,
      at, person, staff, counted, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0)`);
  const judged = db.prepare(`INSERT OR IGNORE INTO judgements (thread, question, source, who, through,
      value, message, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const signin = db.prepare('INSERT OR IGNORE INTO signins (person, day, via, at) VALUES (?, ?, ?, ?)');
  const post = db.prepare(`INSERT OR IGNORE INTO person_posts (person, id, thread, via, how, at)
    VALUES (?, ?, ?, 'inbox', 'me', ?)`);
  const tool = db.prepare('INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at) VALUES (?, ?, ?)');
  // Who used opspile on which day: each person by their habit, every day of the 13 weeks.
  // Two more of Adobe's people who answer here only, so each question has people enough.
  db.prepare(`INSERT OR IGNORE INTO people (id, email, name, staff) VALUES
    (61, 'avery.impact@example.com', 'Avery Example', 1),
    (62, 'jordan.impact@example.com', 'Jordan Sample', 1)`).run();
  const staff = db.prepare(`SELECT id FROM people WHERE staff = 1 AND (id <= 4 OR id >= 61) ORDER BY id LIMIT ${HABITS.length}`)
    .all().map((r, i) => ({ id: r.id, ...HABITS[i] }));
  const used = new Set();
  const first = now - WEEKS * 7 * DAY;
  for (const p of staff) {
    for (let d = first; d < now; d += DAY) {
      if (rnd() < p.uses) {
        const when = d + (7 + rnd() * 3) * HOUR;
        signin.run(p.id, at(when).slice(0, 10), rnd() < 0.15 ? 'mcp' : 'web', at(when));
        used.add(`${p.id}|${at(when).slice(0, 10)}`);
      }
    }
  }
  let n = 0;
  for (let d = first; d < now - DAY; d += DAY) {
    for (const p of staff) {
      const count = Math.round(p.daily * (0.4 + rnd()));
      for (let k = 0; k < count; k += 1) {
        n += 1;
        const ch = channels[Math.floor(rnd() * channels.length)];
        const root = `${9000 + n}.1`;
        const key = `${ch.source}:${ch.tenant}:${ch.channel_id}:${root}`;
        const start = d + (8 + rnd() * 9) * HOUR;
        const reply = start + exp(2.5) * HOUR;
        const on = used.has(`${p.id}|${at(reply).slice(0, 10)}`);
        // Worked with opspile, a case is resolved sooner, and more of them at all.
        const resolves = rnd() < (on ? 0.8 : 0.6);
        const resolved = reply + exp(on ? 30 : 55) * HOUR;
        const last = Math.min(now - HOUR, resolves ? resolved : reply + exp(20) * HOUR);
        const place = [ch.source, ch.tenant, ch.channel_id];
        const times = [at(start), at(last), at(last), at(last)];
        thread.run(key, ...place, root, ch.org, ch.team, ...times, 3);
        message.run(...place, root, key, at(start), customer?.id ?? null, 0);
        message.run(ch.source, ch.tenant, ch.channel_id, `${root}1`, key, at(reply), p.id, 1);
        // A customer who writes again, waits, and is answered: by the same person.
        const again = reply + exp(6) * HOUR;
        if (again < now - HOUR && rnd() < 0.6) {
          message.run(ch.source, ch.tenant, ch.channel_id, `${root}2`, key, at(again), customer?.id ?? null, 0);
          const answer = again + exp(on ? 1.5 : 2.5) * HOUR;
          if (answer < now) {
            message.run(ch.source, ch.tenant, ch.channel_id, `${root}3`, key, at(answer), p.id, 1);
          }
        }
        if (on && rnd() < 0.4) {
          post.run(p.id, `${root}1`, key, at(reply));
        }
        // What Clef said, message by message: its urgency, and in the end whether it is resolved.
        const urgent = rnd() < 0.2 ? 2 + Math.round(rnd()) : rnd() * 1.4;
        judged.run(key, 'urgency', 'clef', '', at(start), urgent, null, at(start + 60000));
        judged.run(key, 'resolved', 'clef', '', at(start), 0.05, null, at(start + 60000));
        if (urgent >= 2) {
          const calm = reply + exp(on ? 12 : 30) * HOUR;
          if (calm < now) {
            judged.run(key, 'urgency', 'clef', '', at(calm), 1, null, at(calm + 60000));
          }
        }
        if (resolves && resolved < now) {
          judged.run(key, 'resolved', 'clef', '', at(resolved), 0.85, null, at(resolved + 60000));
        }
        // The agent, on most cases: a few tools, whenever its turns come (not tied to the reply).
        if (rnd() < 0.85) {
          for (const t of TOOLS) {
            if (rnd() < (t === 'search_knowledge' ? 0.9 : 0.35)) {
              tool.run(key, t, at(start + exp(4) * HOUR));
            }
          }
        }
      }
    }
  }
}
