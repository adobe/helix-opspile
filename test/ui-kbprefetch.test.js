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
 * What the knowledge-base editor reads ahead (ui/agent.js, `prefetchFiles`; docs/STATE-MACHINES.md,
 * "Knowledge-base texts", docs/models/KbPrefetch.tla): the files the tree shows first, at most
 * BLOB_PARALLEL lanes, a queue put in order again while a batch is out, and none of another
 * knowledge base's once the page shows another.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SCRIPTS } from './ui.js';

const between = (js, from, to) => {
  const a = js.indexOf(from);
  const b = js.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `${from} … ${to}`);
  return js.slice(a, b);
};

const ancestors = (path) => {
  const parts = path.split('/').slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
};

/**
 * The prefetch of ui/agent.js, over a `call` whose answers wait until `answer()`: each request
 * is in `asked`, `{ repo, hashes, answer(ok) }`.
 */
function prefetch() {
  const state = { repo: 'kb-team-edge', files: [] };
  const open = new Set();
  const asked = [];
  const call = (path) => {
    const url = new URL(path, 'https://inbox.test');
    const hashes = url.searchParams.get('hashes').split(',');
    return new Promise((resolve) => {
      asked.push({
        repo: url.searchParams.get('repo'),
        hashes,
        answer: (ok = true) => resolve(ok
          ? { ok: true, body: { blobs: Object.fromEntries(hashes.map((h) => [h, `text ${h}`])) } }
          : { ok: false, body: {} }),
      });
    });
  };
  const isShown = (path, folders) => ancestors(path).every((d) => folders.has(d));
  // eslint-disable-next-line no-new-func -- the page script, as the browser runs it
  const api = new Function(
    'state',
    'call',
    'folds',
    'isShown',
    'isIcon',
    `${between(SCRIPTS['agent.js'], 'const BLOB_BATCH', '/** A file\'s listing entry has a new hash')}
    return { prefetchFiles, blobNow, blobText, BLOB_BATCH, BLOB_PARALLEL, PREFETCH_MAX };`,
  )(state, call, () => open, isShown, () => false);
  return {
    ...api, state, open, asked,
  };
}

/** `n` files in `dir`, their hashes `<dir>-<i>`. */
const files = (dir, n) => Array.from({ length: n }, (_, i) => ({ path: `${dir}/${i}.md`, hash: `${dir}-${i}` }));
/** Lets the answers given settle, and the lanes take their next batch. */
const settle = () => new Promise((resolve) => {
  setTimeout(resolve, 0);
});
/** The requests still out. */
const answered = new WeakSet();
const out = (p) => p.asked.filter((a) => !answered.has(a));
const answer = (a, ok) => {
  answered.add(a);
  a.answer(ok);
};

describe('the knowledge-base editor reads ahead', () => {
  it('reads the files the tree shows first, then the folded ones, at most PREFETCH_MAX', () => {
    const p = prefetch();
    p.state.files = [...files('a', 30), ...files('b', p.PREFETCH_MAX)];
    p.open.add('b');
    p.prefetchFiles('kb-team-edge');
    assert.equal(p.asked.length, p.BLOB_PARALLEL);
    assert.deepEqual(p.asked[0].hashes, files('b', p.BLOB_BATCH).map((f) => f.hash));
  });

  it('puts the queue in order again while a batch is out, with no more lanes', async () => {
    const p = prefetch();
    p.state.files = [...files('a', 100), ...files('b', 100)];
    p.prefetchFiles('kb-team-edge');
    assert.equal(out(p).length, p.BLOB_PARALLEL);
    assert.ok(out(p).every((a) => a.hashes.every((h) => h.startsWith('a-'))));
    // Folder b opens while both batches are out: the lanes at work take b's next.
    p.open.add('b');
    p.prefetchFiles('kb-team-edge');
    assert.equal(out(p).length, p.BLOB_PARALLEL, 'no lane started beside the two at work');
    answer(out(p)[0]);
    await settle();
    assert.equal(out(p).length, p.BLOB_PARALLEL);
    assert.ok(out(p).at(-1).hashes.every((h) => h.startsWith('b-')));
    // Every file read once, two at a time, the one out when the queue changed too.
    for (let i = 0; i < 20 && out(p).length; i += 1) {
      assert.ok(out(p).length <= p.BLOB_PARALLEL);
      out(p).forEach((a) => answer(a));
      // eslint-disable-next-line no-await-in-loop -- one round of batches after the other
      await settle();
    }
    const read = p.asked.flatMap((a) => a.hashes);
    assert.equal(read.length, 200);
    assert.equal(new Set(read).size, 200);
    assert.equal(p.blobNow('a-0'), 'text a-0');
  });

  it('reads what a failed batch had again on the next call, and what is read once', async () => {
    const p = prefetch();
    p.state.files = files('a', p.BLOB_BATCH);
    p.prefetchFiles('kb-team-edge');
    assert.equal(p.asked.length, 1, 'one batch, the other lane finds the queue empty');
    answer(p.asked[0], false);
    await settle();
    assert.equal(p.blobNow('a-0'), undefined);
    p.prefetchFiles('kb-team-edge');
    assert.equal(p.asked.length, 2);
    answer(p.asked[1]);
    await settle();
    p.prefetchFiles('kb-team-edge');
    assert.equal(p.asked.length, 2, 'nothing left to read');
  });

  it('reads no file of a knowledge base the page left, nor the one it came back to twice', async () => {
    const p = prefetch();
    p.state.files = files('a', 200);
    p.prefetchFiles('kb-team-edge');
    // To another knowledge base, and back, while the first two batches are out.
    p.state.repo = 'kb-team-other';
    p.state.files = files('o', 10);
    p.prefetchFiles('kb-team-other');
    p.state.repo = 'kb-team-edge';
    p.state.files = files('a', 200);
    p.prefetchFiles('kb-team-edge');
    // The old lanes' batches come back: they stop, and only the new lanes go on.
    p.asked.slice(0, 2).forEach((a) => answer(a));
    await settle();
    const edge = () => out(p).filter((a) => a.repo === 'kb-team-edge');
    assert.ok(edge().length <= p.BLOB_PARALLEL, `${edge().length} lanes read kb-team-edge`);
    for (let i = 0; i < 20 && out(p).length; i += 1) {
      assert.ok(edge().length <= p.BLOB_PARALLEL);
      out(p).forEach((a) => answer(a));
      // eslint-disable-next-line no-await-in-loop -- one round of batches after the other
      await settle();
    }
    const other = p.asked.filter((a) => a.repo === 'kb-team-other');
    assert.equal(other.length, 1, 'the other one read its one batch, and stopped');
    const read = p.asked.filter((a) => a.repo === 'kb-team-edge').flatMap((a) => a.hashes);
    assert.equal(new Set(read).size, 200);
    assert.equal(read.length, 200, 'no file read twice');
  });
});
