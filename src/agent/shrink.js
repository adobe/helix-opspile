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
 * What an agent's change of a file would lose of it (kb_write, src/agent/kbwrite.js). An agent
 * writes a concept whole, from what it read: when that was only a part (a tool result cut for
 * length, a page of git_read, an answer that stopped short), the write deletes the rest, unseen.
 * That is nearly always the end of the file, where footnotes and the latest facts go. So a
 * change that drops the end of its file, or half of it, is refused unless it says it means to
 * (`shorten`: a concept merged, condensed or split). Line by line and in one pass, so it costs
 * nothing beside the clone; no other check of what a change says.
 */

const enc = new TextEncoder();
const bytesOf = (s) => enc.encode(s).length;

/** Below this many bytes gone, any change goes through. */
export const MIN_LOSS = 1024;
/** A change that leaves less than this share of the file is refused. */
const KEEP = 0.5;

const key = (line) => line.trim();
const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
const quote = (line) => {
  const k = key(line);
  return JSON.stringify(k.length > 60 ? `${k.slice(0, 57)}...` : k);
};

/**
 * What writing `after` over `before` drops of its end: the lines of `before` after the last one
 * of its own (it has it once) that `after` still has, those `after` has nowhere: `{ lines, bytes,
 * first, anchor }`, `first` the first of them, `anchor` the line before them (null when `after`
 * keeps none of `before`'s); and `added`, the bytes `after` has after that line, which replace
 * them. Blank lines and indentation do not count.
 */
export function droppedEnd(before, after) {
  const old = String(before).split('\n');
  const now = String(after).split('\n');
  const count = new Map();
  for (const line of old) {
    const k = key(line);
    if (k) {
      count.set(k, (count.get(k) || 0) + 1);
    }
  }
  // Where in `after` each line is last.
  const at = new Map(now.map((line, i) => [key(line), i]));
  let i = old.length;
  while (i > 0 && !(count.get(key(old[i - 1])) === 1 && at.has(key(old[i - 1])))) {
    i -= 1;
  }
  const gone = old.slice(i).filter((line) => key(line) && !at.has(key(line)));
  const since = i > 0 ? at.get(key(old[i - 1])) + 1 : 0;
  return {
    lines: gone.length,
    bytes: gone.reduce((sum, line) => sum + bytesOf(`${line}\n`), 0),
    first: gone[0] ?? null,
    anchor: i > 0 ? old[i - 1] : null,
    added: bytesOf(now.slice(since).filter((line) => key(line)).join('\n')),
  };
}

/**
 * Why kb_write refuses to write `after` over `before` at `path` without `shorten`, or null: it
 * drops at least MIN_LOSS of the file's end and puts back less than half of that in its place,
 * or it leaves less than half of the file and MIN_LOSS gone.
 */
export function shrinkProblem(path, before, after) {
  const how = 'Read all of it (git_read gives a long file in pages: read on with offset and hash to its end), make your change in the whole and write it again; or, if you mean to remove this, give `shorten: true` with this change. Nothing was written.';
  const end = droppedEnd(before, after);
  if (end.bytes >= MIN_LOSS && end.added < end.bytes / 2) {
    const where = end.anchor === null ? 'none of its lines are left' : `after ${quote(end.anchor)}`;
    return `${path}: this would drop the end of the file, ${end.lines} lines (${kb(end.bytes)}) from ${quote(end.first)} on (${where}). ${how}`;
  }
  const was = bytesOf(String(before));
  const is = bytesOf(String(after));
  if (is < was * KEEP && was - is >= MIN_LOSS) {
    return `${path}: this would leave ${kb(is)} of its ${kb(was)}, ${Math.round((1 - is / was) * 100)}% of it gone. ${how}`;
  }
  return null;
}
