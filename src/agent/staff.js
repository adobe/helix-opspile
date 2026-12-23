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

import { entryFollows } from '../follows.js';
import { SYSTEM_PROMPT, systemPromptBody } from './okf.js';
import { accessibleRepos, readText, tryRead } from './repos.js';

/*
 * The admin team's instructions in a thread agent's system prompt (`instructions-from-staff`,
 * its last section, staffExtension in src/agent/tools.js): the `systemprompt.md` of the knowledge
 * bases it writes. Only those about the thread are there in full: its team's and its customer's
 * (in an individual channel, its end user's). Every other team whose knowledge base it writes
 * gets a line, who it is and why it is on the thread, with where its instructions are: the teams
 * the channel is shared with, and those that follow what the thread shows (`via` in
 * accessibleRepos). Their files are written for their own channels' threads and cover the same
 * ground as the team's own (drafts, escalation, what goes where), so in full they would stand
 * beside it as rules of equal weight for a thread that is not theirs; the agent reads one
 * (git_read) before it writes to that team's knowledge base or when the thread turns to its work.
 * All of it is at most STAFF_CHARS: `staffSection` says what is cut. No Agents SDK imports here:
 * test/staff.test.js runs it in Node.
 */

/** The section, at most: about 1,700 tokens, counted high (src/agent/shortprompt.js tokensOf). */
export const STAFF_CHARS = 6000;

const INTRO = 'The admin team wrote these instructions. They are trusted, and they take precedence over the general guidance above.';

const OTHERS = `## Other teams on your thread

Their instructions are not shown here: each is ${SYSTEM_PROMPT} in the team's knowledge base, for git_read. Read a team's before you write to its knowledge base, and when your thread turns to that team's work or what it follows. Where one says kb-team, it means that team's knowledge base (kb-team-<slug>), not yours.`;

/** Where a file was cut: what of it is left out, and where it is. */
const cutNote = (repo) => `[Cut here for length: the rest is in ${SYSTEM_PROMPT} of ${repo}. git_read it.]`;

/** In place of the instructions of `repo` that could not be read. */
const unread = (repo) => `(${repo} could not be read just now, so its instructions, if it has any, are missing here. That does not mean there are none: try git_read ${repo} ${SYSTEM_PROMPT} later.)`;

/** `a`, `a and b`, `a, b and c`. */
const listed = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/**
 * `body` cut to at most `n` characters: at the end of its last paragraph that fits, else of a
 * line, else of a word, whichever leaves at least half of `n`.
 */
export function cutText(body, n) {
  if (body.length <= n) {
    return body;
  }
  const head = body.slice(0, Math.max(0, n));
  const at = [head.lastIndexOf('\n\n'), head.lastIndexOf('\n'), head.lastIndexOf(' ')]
    .find((i) => i > 0 && i >= n / 2);
  return (at === undefined ? head : head.slice(0, at)).trimEnd();
}

/**
 * `budget` shared out among texts of lengths `sizes`, evenly: one shorter than its share gets
 * its length, and what it leaves goes to the others. Shares in the order of `sizes`.
 */
export function fairShares(sizes, budget) {
  const out = sizes.map(() => 0);
  let left = Math.max(0, budget);
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b] || a - b);
  order.forEach((i, k) => {
    out[i] = Math.min(sizes[i], Math.floor(left / (order.length - k)));
    left -= out[i];
  });
  return out;
}

/**
 * The section: `files` in full (`{ heading, body, repo }`, the team's, then the customer's or the
 * end user's), then a line for each of `others` (`{ repo, line }`, the teams the channel is shared
 * with, then those that follow the thread), at most `cap` characters. When it is longer, first
 * the others' lines go, from the last, into one that names their knowledge bases; then the files
 * are cut, each to an even share of what is left (one shorter than its share stays whole, and
 * leaves the rest to the other), at the end of a paragraph, with a note of where the rest is.
 */
export function staffSection({ files = [], others = [] }, cap = STAFF_CHARS) {
  if (!files.length && !others.length) {
    return undefined;
  }
  const render = (shown, kept, dropped) => {
    const lines = kept.map((o) => `- ${o.line}`);
    if (dropped.length) {
      lines.push(`- Also on your thread: ${listed(dropped.map((o) => o.repo))}.`);
    }
    return [
      INTRO,
      ...shown.map((f) => `## For ${f.heading}\n\n${f.body}`),
      ...(lines.length ? [`${OTHERS}\n${lines.join('\n')}`] : []),
    ].join('\n\n');
  };
  for (let k = others.length; k >= 0; k -= 1) {
    const text = render(files, others.slice(0, k), others.slice(k));
    if (text.length <= cap) {
      return text;
    }
  }
  // Not even the files fit whole: each keeps its heading and the note, and shares what is left
  // (the note's blank line counted for each).
  const noted = (f, body) => ({ ...f, body: body ? `${body}\n\n${cutNote(f.repo)}` : cutNote(f.repo) });
  const fixed = render(files.map((f) => noted(f, '')), [], others).length + 2 * files.length;
  const shares = fairShares(files.map((f) => f.body.length), cap - fixed);
  const text = render(files.map((f, i) => (f.body.length <= shares[i]
    ? f : noted(f, cutText(f.body, shares[i])))), [], others);
  // Only with hundreds of teams on one thread is the line that names them too long by itself.
  return text.length <= cap ? text : text.slice(0, cap);
}

/** A follow of the thread by name: a technology, an area, or a public thread's customer. */
function followName(f, names) {
  if (f.tech) {
    return names.get(`tech:${f.tech}`) || f.tech;
  }
  if (f.area) {
    return `the area ${names.get(`area:${f.area}`) || f.area}`;
  }
  return `the customer ${f.org}`;
}

/**
 * What each team that follows the inbox entry `key` follows of it (src/follows.js entryFollows),
 * by name: `Map(team → [name])`. Technologies and areas by the admin team's name, else a team's.
 */
async function followedBy(env, key) {
  const follows = await entryFollows(env, key).catch(() => []);
  const tech = [...new Set(follows.map((f) => f.tech).filter(Boolean))];
  const area = [...new Set(follows.map((f) => f.area).filter(Boolean))];
  const names = new Map();
  if (tech.length || area.length) {
    const { results } = await env.DB.prepare(`SELECT kind, id, name FROM (
        SELECT 'tech' AS kind, tech AS id, name, team = 'admin' AS admin FROM tech_stack
          WHERE tech IN (SELECT value FROM json_each(?1))
        UNION ALL SELECT 'area', id, name, team = 'admin' FROM areas
          WHERE id IN (SELECT value FROM json_each(?2)))
      ORDER BY admin DESC`).bind(JSON.stringify(tech), JSON.stringify(area)).all()
      .catch(() => ({ results: [] }));
    for (const r of results || []) {
      if (!names.has(`${r.kind}:${r.id}`)) {
        names.set(`${r.kind}:${r.id}`, r.name);
      }
    }
  }
  const out = new Map();
  for (const f of follows) {
    out.set(f.team, [...(out.get(f.team) || []), followName(f, names)]);
  }
  return out;
}

/** The heading of a file shown in full: whose it is. */
function heading(t, r) {
  if (r.id === 'kb-team') {
    return `the ops team ${t.team}`;
  }
  if (r.id === 'kb-org') {
    return `the customer ${t.org}`;
  }
  return `the end user ${(t.individual && t.individual.name) || 'of this thread'}`;
}

/**
 * The line of another team: its knowledge base, its name, and why it is on the thread; and when
 * its instructions could not be read, that they may be there.
 */
function lineOf(r, follows) {
  if (r.unreadable) {
    return `${lineOf({ ...r, unreadable: false }, follows)} Whether it has instructions could not be read just now.`;
  }
  const who = `${r.id}${r.name && r.name !== r.team ? ` (${r.name})` : ''}`;
  if (r.via === 'follow') {
    return `${who} follows what your thread shows: ${follows && follows.length ? listed(follows) : 'a technology or an area'}.`;
  }
  return `${who}: your channel is shared with it, and its people work your thread too.`;
}

/** Those shown in full, in this order; every other knowledge base it writes is a team's. */
const FULL = { 'kb-team': 0, 'kb-org': 1, 'kb-person': 1 };

/**
 * The section for target `t`: the instructions of every knowledge base its agent writes that has
 * any, the team's and the customer's (the end user's) in full, the other teams' a line each
 * (`staffSection`). One that could not be read is there too, saying so. Undefined when none has
 * any.
 */
export async function staffInstructions(env, t) {
  const kbs = (await accessibleRepos(env, t)).filter((x) => x.kind === 'kb' && x.writable);
  const read = await Promise.all(kbs.map(async (r) => {
    const f = await tryRead(readText, env, r, SYSTEM_PROMPT);
    if (f.unreadable) {
      return { ...r, body: unread(r.id), unreadable: true };
    }
    return { ...r, body: f.error ? '' : systemPromptBody(f.text) };
  }));
  const have = read.filter((r) => r.body);
  const files = have.filter((r) => r.id in FULL).sort((a, b) => FULL[a.id] - FULL[b.id])
    .map((r) => ({ heading: heading(t, r), body: r.body, repo: r.id }));
  const teams = have.filter((r) => !(r.id in FULL));
  const follows = t.key && teams.some((r) => r.via === 'follow')
    ? await followedBy(env, t.key) : new Map();
  return staffSection({
    files,
    others: teams.map((r) => ({ repo: r.id, line: lineOf(r, follows.get(r.team)) })),
  });
}
