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
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { beforeEach, describe, it } from 'node:test';
import { computerEnv } from '../src/agent/computer.js';
import {
  commandsOf, DEFAULT_IMAGE, forgetImages, IMAGE_COMMANDS, IMAGE_ROOT, imageDriver, imageTree,
  imageReads, isImageName, keptOfImages, listImages, readImage, sizeImageCache,
} from '../src/agent/image.js';
import {
  CURL_HOME, CURLRC, gatewayFetch, imageFor, imageSpec, KERNEL_ENV, setTeamImage, teamImage,
  timedOut,
} from '../src/agent/kernel.js';
import {
  bucketOf, build, buildLayer, IMAGES, imagePackage, indexOf, layerNames, LAYERS, missingFrom,
  objectsOf, PIECE_BYTES, toolNames,
} from '../scripts/computer-images.mjs';
import { d1 } from './d1.js';
import { fakeBucket } from './fakes.js';
import { imagesUnbuilt } from './images-installed.js';

/** The images are built from node_modules: skipped where it is not what the lockfile pins. */
const UNBUILT = imagesUnbuilt();

// Made-up teams, packages and hosts only.

const sha = (text) => createHash('sha256').update(text).digest('hex');
const put = (bucket, key, body) => bucket.objects.set(key, { body, options: {}, version: 'v' });

/** The hashes of `text` in pieces of `size`: what a layer says of a blob's pieces. */
const piecesOf = (text, size) => ({
  size,
  sha256: Array.from({ length: Math.ceil(text.length / size) }, (_, i) => (
    sha(text.slice(i * size, (i + 1) * size)))),
});

/**
 * Puts a layer of `files` (`{ path: text }`; a text of 40 characters or more is a blob, a
 * shorter one is in the layer itself) into `bucket`: what an image's manifest says of it.
 * With `piece`, a blob longer than that has the hashes of its pieces of that size too.
 */
function layer(bucket, name, files, { piece } = {}) {
  const list = Object.entries(files).map(([path, text]) => {
    const blob = text.length >= 40;
    if (blob) {
      put(bucket, `blobs/${sha(text)}`, text);
    }
    return {
      path,
      mode: path.endsWith('.json') ? 0o444 : 0o555,
      size: text.length,
      ...(blob ? { sha256: sha(text) } : { data: Buffer.from(text).toString('base64') }),
      ...(blob && piece && text.length > piece ? { pieces: piecesOf(text, piece) } : {}),
    };
  });
  const body = `${JSON.stringify({ v: 1, name, files: list })}\n`;
  put(bucket, `layers/${sha(body)}.json`, body);
  return { name, digest: sha(body), bytes: list.reduce((n, f) => n + f.size, 0) };
}

/** Puts an image of `layers` (from `layer`), bottom first, into `bucket`: its manifest. */
function image(bucket, name, layers, commands = []) {
  const manifest = {
    v: 2,
    name,
    title: name,
    description: `the ${name} image`,
    tools: commands.join(', '),
    commands,
    digest: sha(layers.map((l) => l.digest).join('\n')),
    bytes: layers.reduce((n, l) => n + l.bytes, 0),
    layers,
  };
  put(bucket, `images/${name}.json`, JSON.stringify(manifest));
  return manifest;
}

const PROGRAM = 'a program of forty characters or more, a blob';
const utf8 = (bytes) => new TextDecoder().decode(bytes);

describe('the computer\'s shell', () => {
  it('has an image, the base one unless the team has another', async () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'edge', name: 'Edge' }] });
    const env = { DB };
    assert.equal(DEFAULT_IMAGE, 'base');
    assert.deepEqual(await teamImage(env, 'helix'), { image: 'base' });
    assert.equal(await imageFor(env, { team: 'helix' }), 'base');
    assert.equal(await imageFor(env, { team: null }), 'base');
    assert.equal(await imageFor({}, { team: 'helix' }), 'base');
    const chosen = await setTeamImage(env, { team: 'helix', image: 'data', by: 'Ada' });
    assert.deepEqual([chosen.image, chosen.by], ['data', 'Ada']);
    assert.deepEqual(await teamImage(env, 'helix'), chosen);
    assert.equal(await imageFor(env, { team: 'helix' }), 'data');
    // Another team's is its own.
    assert.equal(await imageFor(env, { team: 'edge' }), 'base');
    await setTeamImage(env, { team: 'helix', image: 'github', by: 'Bo' });
    assert.equal((await teamImage(env, 'helix')).by, 'Bo');
    assert.deepEqual(DB.rows('SELECT name, value FROM agent_tool_options'), [
      { name: 'image', value: 'github' },
    ]);
    // A name no image can have is the default.
    DB.sqlite.exec("UPDATE agent_tool_options SET value = '../etc' WHERE name = 'image'");
    assert.deepEqual(await teamImage(env, 'helix'), { image: 'base' });
    assert.equal(isImageName('data-2'), true);
    assert.equal(isImageName('Data'), false);
    assert.equal(isImageName(''), false);
  });

  it('gives curl a configuration without the proxy\'s headers, and tar its options', () => {
    assert.equal(KERNEL_ENV.CURL_HOME, CURL_HOME);
    assert.match(CURLRC, /^suppress-connect-headers$/m);
    assert.equal(KERNEL_ENV.TAR_OPTIONS, '--no-same-owner');
  });

  it('says when it stopped a run whose time was up', () => {
    // The kernel ends bash with SIGTERM, then SIGKILL; a command can end that way by itself.
    assert.equal(timedOut(143, 5.1, 5), true);
    assert.equal(timedOut(137, 10.2, 5), true);
    assert.equal(timedOut(143, 0.4, 5), false);
    assert.equal(timedOut(124, 9, 5), false);
    assert.equal(timedOut(0, 9, 5), false);
  });

  it('report a run the kernel stopped as a timeout, by its time', async () => {
    const ws = (exitCode, ms) => async () => ({
      runtime: {
        exec: async () => ({
          result: async () => {
            await new Promise((resolve) => {
              setTimeout(resolve, ms);
            });
            return { exitCode, stdout: '', stderr: '' };
          },
        }),
      },
    });
    const stopped = await computerEnv(ws(143, 30)).exec('sleep 9', { timeout: 0.02 });
    assert.equal(stopped.ok, false);
    assert.equal(stopped.error.code, 'timeout');
    // `kill $$` in a command that had time left is the command's own end.
    const own = await computerEnv(ws(143, 0)).exec('kill $$', { timeout: 30 });
    assert.deepEqual(own, { ok: true, value: { exitCode: 143 } });
    const none = await computerEnv(ws(143, 0)).exec('kill $$', {});
    assert.deepEqual(none, { ok: true, value: { exitCode: 143 } });
  });
});

describe('a kernel\'s image, from the bucket', () => {
  beforeEach(() => forgetImages());

  /** A bucket with a shell layer, a text layer over it, and the images `base` and `data`. */
  function stack() {
    const bucket = fakeBucket();
    const shell = layer(bucket, 'shell', {
      'node_modules/@acme/sh/package.json': '{"name":"@acme/sh"}',
      'node_modules/@acme/sh/bin/sh': '',
      'node_modules/@acme/sh/bin/sh.wasm': PROGRAM,
      'etc/motd': 'from the shell layer',
    });
    const text = layer(bucket, 'text', {
      'node_modules/@acme/sed/package.json': '{"name":"@acme/sed"}',
      'node_modules/@acme/sed/bin/sed.wasm': `${PROGRAM}: sed`,
      'etc/motd': 'from the text layer',
    });
    return {
      bucket,
      shell,
      text,
      base: image(bucket, 'base', [shell], ['sh']),
      data: image(bucket, 'data', [shell, text], ['sed', 'sh']),
    };
  }

  it('is its layers merged from the bottom up: the upper layer\'s file is the image\'s', async () => {
    const { bucket, base, data } = stack();
    const lower = await imageTree(bucket, base);
    assert.deepEqual([...lower.files.keys()].sort(), [
      '/etc/motd',
      '/node_modules/@acme/sh/bin/sh',
      '/node_modules/@acme/sh/bin/sh.wasm',
      '/node_modules/@acme/sh/package.json',
    ]);
    assert.equal(utf8(lower.files.get('/etc/motd').bytes), 'from the shell layer');
    const tree = await imageTree(bucket, data);
    assert.equal(utf8(tree.files.get('/etc/motd').bytes), 'from the text layer');
    assert.deepEqual([...tree.dirs.get('/')].sort(), ['etc', 'node_modules']);
    assert.deepEqual([...tree.dirs.get('/node_modules/@acme')].sort(), ['sed', 'sh']);
    // A small file is in its layer, a large one a blob by its hash, a glue an empty file.
    assert.deepEqual(tree.files.get('/node_modules/@acme/sh/bin/sh.wasm'), {
      size: PROGRAM.length, mode: 0o555, sha256: sha(PROGRAM),
    });
    assert.equal(tree.files.get('/node_modules/@acme/sh/bin/sh').bytes.length, 0);
    assert.equal(tree.files.get('/node_modules/@acme/sh/package.json').mode, 0o444);
    // The same image again is the tree this isolate kept, and asks the bucket for nothing.
    const silent = { get: async () => assert.fail('asked the bucket') };
    assert.equal(await imageTree(silent, data), tree);
    assert.equal(await imageTree(silent, base), lower);
  });

  it('fails on a layer that is missing, or is not what its name says', async () => {
    const { bucket, data, text } = stack();
    const key = `layers/${text.digest}.json`;
    const { body } = bucket.objects.get(key);
    bucket.objects.delete(key);
    await assert.rejects(imageTree(bucket, data), /has no layers\/[0-9a-f]{64}\.json \(text\)/);
    put(bucket, key, body.replace('"mode":365', '"mode":511'));
    await assert.rejects(imageTree(bucket, data), /is not the layer it names \(text\)/);
    put(bucket, key, body);
    assert.equal((await imageTree(bucket, data)).files.size, 6);
  });

  it('is a read-only file system: listings, attributes, and files read from the bucket', async () => {
    const { bucket, data } = stack();
    const gets = [];
    const counting = {
      get: (key) => {
        gets.push(key);
        return bucket.get(key);
      },
    };
    const { handlers, capabilities } = imageDriver(counting, await imageTree(bucket, data));
    assert.equal(capabilities.readonly, true);
    assert.equal(capabilities.ranges, true);
    assert.deepEqual(await handlers.getattr('/'), {
      kind: 'directory', size: 0, mtime: 0, mode: 0o555,
    });
    assert.deepEqual(await handlers.getattr('/node_modules/@acme/sh/bin/sh.wasm'), {
      kind: 'file', size: PROGRAM.length, mtime: 0, mode: 0o555,
    });
    await assert.rejects(handlers.getattr('/nope'), { code: 'ENOENT' });
    assert.deepEqual(await handlers.readdir('/'), [
      { name: 'etc', kind: 'directory' }, { name: 'node_modules', kind: 'directory' },
    ]);
    assert.deepEqual(await handlers.readdir('/node_modules/@acme/sh/bin'), [
      { name: 'sh', kind: 'file' }, { name: 'sh.wasm', kind: 'file' },
    ]);
    await assert.rejects(handlers.readdir('/etc/motd'), { code: 'ENOTDIR' });
    await assert.rejects(handlers.readdir('/nope'), { code: 'ENOENT' });

    // Nothing was asked of the bucket yet: a file is read when a program reads it.
    assert.deepEqual(gets, []);
    const fh = await handlers.open('/node_modules/@acme/sh/bin/sh.wasm', {});
    assert.equal(utf8(await handlers.read(fh, 0, 9)), 'a program');
    assert.equal(utf8(await handlers.read(fh, 10, 1000)), PROGRAM.slice(10));
    assert.equal((await handlers.read(fh, 5000, 10)).length, 0);
    assert.deepEqual(gets, [`blobs/${sha(PROGRAM)}`]);
    // What is read is a copy: the kernel may take its buffer.
    const first = await handlers.read(fh, 0, 1000);
    first.fill(0);
    assert.equal(utf8(await handlers.read(fh, 0, 1000)), PROGRAM);
    await handlers.release(fh);
    await assert.rejects(handlers.read(fh, 0, 1), { code: 'EBADF' });
    // A small file and a glue come from the layer itself.
    const motd = await handlers.open('/etc/motd', {});
    assert.equal(utf8(await handlers.read(motd, 0, 100)), 'from the text layer');
    const glue = await handlers.open('/node_modules/@acme/sh/bin/sh', {});
    assert.equal((await handlers.read(glue, 0, 100)).length, 0);
    await assert.rejects(handlers.open('/etc', {}), { code: 'EISDIR' });
    await assert.rejects(handlers.open('/nope', {}), { code: 'ENOENT' });
    // Another agent's kernel in this isolate reads the blob from memory.
    const other = imageDriver(counting, await imageTree(bucket, data)).handlers;
    const again = await other.open('/node_modules/@acme/sh/bin/sh.wasm', {});
    assert.equal(utf8(await other.read(again, 0, 1000)), PROGRAM);
    assert.equal(gets.length, 1);
    assert.deepEqual(await handlers.statfs(), { bsize: 4096, blocks: 5, bfree: 0 });
  });

  it('refuses every change', async () => {
    const { bucket, data } = stack();
    const { handlers } = imageDriver(bucket, await imageTree(bucket, data));
    const refused = { code: 'EROFS' };
    for (const flags of [{ write: true }, { create: true }, { truncate: true }]) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(handlers.open('/etc/motd', flags), refused);
    }
    await assert.rejects(handlers.open('/etc/new', { create: true, write: true }), refused);
    await assert.rejects(handlers.write(1, 0, new Uint8Array(1)), refused);
    await assert.rejects(handlers.mkdir('/etc/d'), refused);
    await assert.rejects(handlers.rmdir('/etc'), refused);
    await assert.rejects(handlers.unlink('/etc/motd'), refused);
    await assert.rejects(handlers.rename('/etc/motd', '/etc/motd2'), refused);
    await assert.rejects(handlers.setattr('/etc/motd', { mode: 0o777 }), refused);
  });

  it('fails a read of a blob that is missing, or is not what its name says', async () => {
    const { bucket, data } = stack();
    const { handlers } = imageDriver(bucket, await imageTree(bucket, data));
    const key = `blobs/${sha(PROGRAM)}`;
    const fh = await handlers.open('/node_modules/@acme/sh/bin/sh.wasm', {});
    bucket.objects.delete(key);
    await assert.rejects(handlers.read(fh, 0, 10), { code: 'EIO', message: /has no blobs\// });
    put(bucket, key, `${PROGRAM} and more`);
    await assert.rejects(handlers.read(fh, 0, 10), { code: 'EIO', message: /is not the file it names/ });
    // Neither was kept: the read works once the bucket has the file.
    put(bucket, key, PROGRAM);
    assert.equal(utf8(await handlers.read(fh, 0, 9)), 'a program');
  });

  it('keeps the blobs it read up to a limit, the least recently used going first', async () => {
    // Smaller than the Worker's, so that the files can be.
    sizeImageCache({ bytes: 32 * 1024 * 1024, fileMax: 16 * 1024 * 1024 });
    const bucket = fakeBucket();
    const big = (c) => c.repeat(12 * 1024 * 1024);
    const files = Object.fromEntries(['a', 'b', 'c'].map((c) => [`bin/${c}`, big(c)]));
    const manifest = image(bucket, 'big', [layer(bucket, 'big', files)]);
    const gets = [];
    const counting = {
      get: (key) => {
        gets.push(key);
        return bucket.get(key);
      },
    };
    const { handlers } = imageDriver(counting, await imageTree(bucket, manifest));
    const first = async (name) => {
      const fh = await handlers.open(`/bin/${name}`, {});
      const [byte] = await handlers.read(fh, 0, 1);
      await handlers.release(fh);
      return String.fromCharCode(byte);
    };
    assert.equal(await first('a'), 'a');
    assert.equal(await first('b'), 'b');
    // a is used again, so the third file pushes b out, not a.
    assert.equal(await first('a'), 'a');
    assert.equal(await first('c'), 'c');
    assert.equal(gets.length, 3);
    assert.equal(await first('a'), 'a');
    assert.equal(gets.length, 3);
    assert.equal(await first('b'), 'b');
    assert.equal(gets.length, 4);
  });

  it('keeps a file over what one may be kept by its open file only, read once however it is read', async () => {
    // Smaller than the Worker's, so that the files can be.
    sizeImageCache({ bytes: 32 * 1024 * 1024, fileMax: 16 * 1024 * 1024 });
    const bucket = fakeBucket();
    const files = { 'bin/gh': 'g'.repeat(17 * 1024 * 1024) };
    const manifest = image(bucket, 'huge', [layer(bucket, 'huge', files)]);
    const gets = [];
    const counting = {
      get: (key) => {
        gets.push(key);
        return bucket.get(key);
      },
    };
    const { handlers } = imageDriver(counting, await imageTree(bucket, manifest));
    const fh = await handlers.open('/bin/gh', {});
    const reads = await Promise.all([0, 1, 2].map((i) => handlers.read(fh, i * 1024 * 1024, 4)));
    assert.deepEqual(reads.map((r) => r.length), [4, 4, 4]);
    await handlers.read(fh, 16 * 1024 * 1024, 4);
    assert.equal(gets.length, 1);
    await handlers.release(fh);
    // Opened again, it is read from the bucket again: the isolate kept no copy.
    const again = await handlers.open('/bin/gh', {});
    await handlers.read(again, 0, 4);
    assert.equal(gets.length, 2);
    await assert.rejects(handlers.read(fh, 0, 4), { code: 'EBADF' });
  });

  /** A bucket that records what is asked of it: `[key, range]`, `range` null for a whole one. */
  function recording(bucket) {
    const gets = [];
    return {
      gets,
      get: (key, options) => {
        gets.push([key, options?.range ? [options.range.offset, options.range.length] : null]);
        return bucket.get(key, options);
      },
    };
  }

  it('reads of a file with pieces the pieces a read covers, one GET for each run of them', async () => {
    const bucket = fakeBucket();
    const data = 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(3);
    const manifest = image(bucket, 'paged', [layer(bucket, 'paged', { 'share/data': data }, { piece: 16 })]);
    const tree = await imageTree(bucket, manifest);
    assert.equal(tree.files.get('/share/data').pieces.sha256.length, 7);
    const counting = recording(bucket);
    const { handlers } = imageDriver(counting, tree);
    const key = `blobs/${sha(data)}`;
    const fh = await handlers.open('/share/data', {});
    // Within one piece: that piece.
    assert.equal(utf8(await handlers.read(fh, 20, 10)), data.slice(20, 30));
    assert.deepEqual(counting.gets, [[key, [16, 16]]]);
    // Across pieces, the one read before kept: one GET for each run of the others.
    assert.equal(utf8(await handlers.read(fh, 10, 90)), data.slice(10, 100));
    assert.deepEqual(counting.gets.slice(1), [[key, [0, 16]], [key, [32, 76]]]);
    // To the end, and past it, from memory; nothing at all past the end.
    assert.equal(utf8(await handlers.read(fh, 100, 50)), data.slice(100));
    assert.equal((await handlers.read(fh, 108, 1)).length, 0);
    assert.equal((await handlers.read(fh, 0, 0)).length, 0);
    assert.equal(counting.gets.length, 3);
    // What is read is a copy: the kernel may take its buffer.
    (await handlers.read(fh, 0, 108)).fill(0);
    assert.equal(utf8(await handlers.read(fh, 0, 108)), data);
    assert.deepEqual(keptOfImages(), { entries: 7, bytes: 108 });

    // A read of all of it, in an isolate that kept nothing, is one GET of the whole blob.
    forgetImages();
    counting.gets.length = 0;
    const again = await handlers.open('/share/data', {});
    assert.equal(utf8(await handlers.read(again, 0, 1000)), data);
    assert.deepEqual(counting.gets, [[key, null]]);
    // Two reads of the same piece at once ask the bucket once.
    forgetImages();
    counting.gets.length = 0;
    const both = await Promise.all([handlers.read(again, 0, 4), handlers.read(again, 8, 4)]);
    assert.deepEqual(both.map(utf8), ['abcd', 'ijkl']);
    assert.equal(counting.gets.length, 1);
  });

  it('checks each piece by its own hash, and keeps none of a read that failed', async () => {
    const bucket = fakeBucket();
    const data = 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(3);
    const manifest = image(bucket, 'paged', [layer(bucket, 'paged', { 'share/data': data }, { piece: 16 })]);
    const { handlers } = imageDriver(bucket, await imageTree(bucket, manifest));
    const key = `blobs/${sha(data)}`;
    const fh = await handlers.open('/share/data', {});
    put(bucket, key, `${data.slice(0, 40)}X${data.slice(41)}`);
    // The first piece is right, the third is not.
    assert.equal(utf8(await handlers.read(fh, 0, 4)), 'abcd');
    await assert.rejects(handlers.read(fh, 36, 4), { code: 'EIO', message: /at piece 2/ });
    // Shorter than its name says.
    put(bucket, key, data.slice(0, 100));
    await assert.rejects(handlers.read(fh, 90, 18), { code: 'EIO', message: /is not the file it names/ });
    bucket.objects.delete(key);
    await assert.rejects(handlers.read(fh, 50, 4), { code: 'EIO', message: /has no blobs\// });
    assert.deepEqual(keptOfImages(), { entries: 1, bytes: 16 });
    put(bucket, key, data);
    assert.equal(utf8(await handlers.read(fh, 0, 108)), data);
  });

  it('reads a file whose pieces it cannot use as a whole blob, as one without them', async () => {
    const bucket = fakeBucket();
    const data = 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(3);
    const ref = layer(bucket, 'odd', { 'share/data': data }, { piece: 16 });
    // Pieces that do not cover the file, or of no size: as from a build this one does not know.
    const key = `layers/${ref.digest}.json`;
    const { body } = bucket.objects.get(key);
    const whole = async (size) => {
      const changed = body.replace('"pieces":{"size":16', `"pieces":{"size":${size}`);
      const other = { ...ref, digest: sha(changed) };
      put(bucket, `layers/${other.digest}.json`, changed);
      const tree = await imageTree(bucket, image(bucket, `odd-${size}`, [other]));
      assert.equal(tree.files.get('/share/data').pieces, undefined);
      const counting = recording(bucket);
      const { handlers } = imageDriver(counting, tree);
      const fh = await handlers.open('/share/data', {});
      assert.equal(utf8(await handlers.read(fh, 20, 10)), data.slice(20, 30));
      assert.deepEqual(counting.gets, [[`blobs/${sha(data)}`, null]]);
      forgetImages();
    };
    await whole(32);
    await whole(0);
  });

  it('keeps none of a file with pieces over what one may be, but the last pieces its mount read', async () => {
    // Smaller than the Worker's, so that the files can be.
    sizeImageCache({ bytes: 32 * 1024 * 1024, fileMax: 16 * 1024 * 1024 });
    const bucket = fakeBucket();
    const MiB = 1024 * 1024;
    const data = Array.from({ length: 17 }, (_, i) => String.fromCharCode(97 + i).repeat(MiB)).join('');
    const manifest = image(bucket, 'huge', [layer(bucket, 'huge', { 'bin/gh': data }, { piece: MiB })]);
    const counting = recording(bucket);
    const { handlers } = imageDriver(counting, await imageTree(bucket, manifest));
    const key = `blobs/${sha(data)}`;
    // As the kernel reads a program: whole, in runs of 8 MiB, each one GET.
    const fh = await handlers.open('/bin/gh', {});
    const runs = await Promise.all([0, 8, 16].map((at) => handlers.read(fh, at * MiB, 8 * MiB)));
    assert.deepEqual(runs.map((r) => r.length), [8 * MiB, 8 * MiB, MiB]);
    assert.equal(utf8(runs[2].subarray(0, 1)), 'q');
    assert.deepEqual(counting.gets, [
      [key, [0, 8 * MiB]], [key, [8 * MiB, 8 * MiB]], [key, [16 * MiB, MiB]],
    ]);
    assert.deepEqual(keptOfImages(), { entries: 0, bytes: 0 });
    await handlers.release(fh);
    // As it reads a data file, a page and 1 MiB on, each read through a file of its own: the
    // piece the one before read last is read once.
    counting.gets.length = 0;
    const page = 64 * 1024;
    for (const at of [page, page + MiB, page + 2 * MiB]) {
      // eslint-disable-next-line no-await-in-loop
      const one = await handlers.open('/bin/gh', {});
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await handlers.read(one, at, MiB)).length, MiB);
      // eslint-disable-next-line no-await-in-loop
      await handlers.release(one);
    }
    assert.deepEqual(counting.gets, [
      [key, [0, 2 * MiB]], [key, [2 * MiB, MiB]], [key, [3 * MiB, MiB]],
    ]);
    // Another mount, another agent's, holds none of them.
    const other = imageDriver(counting, await imageTree(bucket, manifest)).handlers;
    await other.read(await other.open('/bin/gh', {}), 3 * MiB, 4);
    assert.equal(counting.gets.length, 4);
    assert.deepEqual(keptOfImages(), { entries: 0, bytes: 0 });
  });

  it('counts what it asked of the bucket, and keeps what its budget lets it', async () => {
    const bucket = fakeBucket();
    const MiB = 1024 * 1024;
    const data = ['x', 'y', 'z'].map((c) => c.repeat(MiB)).join('');
    const manifest = image(bucket, 'sized', [layer(bucket, 'sized', { 'bin/x': data }, { piece: MiB })]);
    const { handlers } = imageDriver(bucket, await imageTree(bucket, manifest));
    const read = async () => handlers.read(await handlers.open('/bin/x', {}), 0, 3 * MiB);
    await read();
    await read();
    assert.deepEqual(imageReads(), {
      gets: 1,
      fetched: 3 * MiB,
      hits: 3,
      entries: 3,
      bytes: 3 * MiB,
      budget: 48 * MiB,
      fileMax: 24 * MiB,
    });
    // A smaller budget lets the oldest go; a file over what one may keep is not kept.
    assert.deepEqual(sizeImageCache({ bytes: 2 * MiB, fileMax: 4 * MiB }), {
      bytes: 2 * MiB, fileMax: 2 * MiB,
    });
    assert.equal(imageReads().bytes, 2 * MiB);
    await read();
    assert.equal(imageReads().gets, 2);
    assert.equal(imageReads().bytes, 2 * MiB);
    sizeImageCache({ bytes: 8 * MiB, fileMax: 8 * MiB });
    await read();
    assert.equal(imageReads().bytes, 3 * MiB);
    // forgetImages puts the budget back.
    forgetImages();
    assert.equal(imageReads().budget, 48 * MiB);
  });

  it('is mounted read-only, at the place the kernel looks for its commands', () => {
    const { data } = stack();
    assert.deepEqual(imageSpec(data, IMAGE_ROOT), {
      type: 'image',
      source: `data@${data.digest.slice(0, 12)}`,
      target: '/opt/image',
      options: { ro: '' },
    });
    assert.equal(IMAGE_COMMANDS, '/opt/image/node_modules');
  });

  it('is read from the bucket by name, and listed by its index', async () => {
    const { bucket, base } = stack();
    assert.deepEqual(await readImage(bucket, 'base'), base);
    assert.deepEqual(commandsOf(base), ['sh']);
    assert.equal(await readImage(bucket, 'gpu'), null);
    assert.equal(await readImage(bucket, '../base'), null);
    assert.equal(await readImage(undefined, 'base'), null);
    // A manifest of another format is not one this Worker mounts.
    put(bucket, 'images/old.json', JSON.stringify({ ...base, v: 1 }));
    assert.equal(await readImage(bucket, 'old'), null);

    assert.deepEqual(await listImages(bucket), []);
    assert.deepEqual(await listImages(undefined), []);
    put(bucket, 'images/index.json', JSON.stringify(indexOf([base, { ...base, name: 'Bad Name' }])));
    assert.deepEqual(await listImages(bucket), [{
      name: 'base',
      title: 'base',
      description: 'the base image',
      digest: base.digest,
      bytes: base.bytes,
      layers: ['shell'],
    }]);
    put(bucket, 'images/index.json', 'not json');
    assert.deepEqual(await listImages(bucket), []);
    put(bucket, 'images/index.json', JSON.stringify({ v: 1, images: [{ name: 'base' }] }));
    assert.deepEqual(await listImages(bucket), []);
  });
});

describe('the images this repository builds', () => {
  beforeEach(() => forgetImages());

  it('keeps of a package the commands asked for, the files they need, and which are glue', () => {
    const manifest = {
      name: '@acme/utils',
      version: '1.2.3',
      license: 'MIT',
      description: 'left out',
      scripts: { postinstall: 'left out' },
      slicc: {
        abi: 'emscripten',
        env: { TERMINFO: 'share/terminfo' },
        commands: {
          rev: { glue: 'bin/rev', wasm: 'bin/rev.wasm' },
          look: { glue: 'bin/look', wasm: 'bin/look.wasm' },
          zipinfo: { glue: 'bin/unzip', wasm: 'bin/unzip.wasm', argv0: 'zipinfo' },
          unzip: { glue: 'bin/unzip', wasm: 'bin/unzip.wasm' },
        },
      },
    };
    const all = imagePackage(manifest);
    assert.deepEqual(all.paths, [
      'bin/look', 'bin/look.wasm', 'bin/rev', 'bin/rev.wasm', 'bin/unzip', 'bin/unzip.wasm',
    ]);
    assert.deepEqual(all.glue, ['bin/look', 'bin/rev', 'bin/unzip']);
    assert.deepEqual(Object.keys(all.manifest), ['name', 'version', 'license', 'slicc']);
    const some = imagePackage(manifest, { commands: ['rev', 'zipinfo'] });
    assert.deepEqual(some.paths, ['bin/rev', 'bin/rev.wasm', 'bin/unzip', 'bin/unzip.wasm']);
    assert.deepEqual(Object.keys(some.manifest.slicc.commands), ['rev', 'zipinfo']);
    assert.deepEqual(some.manifest.slicc.env, manifest.slicc.env);
    assert.throws(() => imagePackage(manifest, { commands: ['rev', 'jq'] }), /no command jq/);
    // A WASI program has no glue.
    const wasi = imagePackage({
      name: '@acme/rg', version: '1', slicc: { abi: 'wasi', commands: { rg: { wasm: 'bin/rg.wasm' } } },
    });
    assert.deepEqual([wasi.paths, wasi.glue], [['bin/rg.wasm'], []]);
    // Other files of the package a program needs, a directory with all it holds: the
    // Emscripten programs among them, with a .wasm beside them, are glue too.
    const git = {
      name: '@acme/git',
      version: '1',
      slicc: { abi: 'emscripten', commands: { git: { glue: 'bin/git', wasm: 'bin/git.wasm' } } },
    };
    const present = ['README.md', 'bin/git', 'bin/git.wasm', 'libexec/core/git-remote-https',
      'libexec/core/git-remote-https.wasm', 'libexec/core/git-sh-setup', 'share/magic.mgc'];
    const more = imagePackage(git, { files: ['libexec/core', 'share/magic.mgc'] }, present);
    assert.deepEqual(more.paths, ['bin/git', 'bin/git.wasm', 'libexec/core/git-remote-https',
      'libexec/core/git-remote-https.wasm', 'libexec/core/git-sh-setup', 'share/magic.mgc']);
    assert.deepEqual(more.glue, ['bin/git', 'libexec/core/git-remote-https']);
    assert.deepEqual(imagePackage(git, {}, present).paths, ['bin/git', 'bin/git.wasm']);
    assert.throws(() => imagePackage(git, { files: ['libexec/gone'] }, present), /no file libexec\/gone/);
  });

  it('stack their layers on those of the image they are from', () => {
    const images = [
      { name: 'base', layers: ['shell', 'text'] },
      { name: 'data', from: 'base', layers: ['data'] },
      { name: 'more', from: 'data', layers: ['js', 'docs'] },
      { name: 'lost', from: 'gone', layers: [] },
      { name: 'loop', from: 'pool', layers: [] },
      { name: 'pool', from: 'loop', layers: [] },
    ];
    assert.deepEqual(layerNames(images[0], images), ['shell', 'text']);
    assert.deepEqual(layerNames(images[2], images), ['shell', 'text', 'data', 'js', 'docs']);
    assert.throws(() => layerNames(images[3], images), /is from gone, which there is none of/);
    assert.throws(() => layerNames(images[4], images), /is from itself/);
    // The real ones: data is base and one layer more, and every package is in one layer.
    const [base, data] = IMAGES;
    assert.deepEqual(layerNames(data), [...layerNames(base), 'data']);
    const packages = Object.values(LAYERS).flat().map((p) => p.name);
    assert.equal(new Set(packages).size, packages.length);
  });

  it('are built from the packages it pins, by content, with what the agent is told checked', { skip: UNBUILT }, async () => {
    const { devDependencies } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
    for (const { name } of Object.values(LAYERS).flat()) {
      const { version, resolved, integrity } = lock.packages[`node_modules/${name}`];
      // The New Relic fork ships its npm tarball on GitHub releases, not the registry.
      if (name === '@ai-ecoverse/wasi-ai-aligned-newrelic') {
        assert.equal(resolved, `https://github.com/ai-ecoverse/ai-aligned-newrelic/releases/download/wasi-${version}/ai-ecoverse-wasi-ai-aligned-newrelic-${version}.tgz`);
        assert.equal(devDependencies[name], resolved);
        assert.match(integrity, /^sha512-/);
      } else {
        assert.equal(devDependencies[name], version, `${name} is pinned to one version`);
      }
    }
    const built = await build();
    assert.deepEqual(built.images.map((i) => i.name), ['base', 'data', 'github', 'browser', 'data-browser', 'github-browser', 'slicc', 'graphviz']);
    assert.ok(IMAGES.every((i) => isImageName(i.name) && i.title && i.description));
    const [base, data] = built.images;
    assert.equal(base.v, 2);
    assert.deepEqual(base.layers.map((l) => l.name), ['shell', 'text', 'archive', 'net', 'tls', 'js', 'git', 'formats', 'diagrams']);
    // The second image is the first one's layers, the same ones, and one more.
    assert.deepEqual(data.layers.slice(0, 9), base.layers);
    assert.deepEqual(data.layers.map((l) => l.name).slice(9), ['data']);
    assert.notEqual(base.digest, data.digest);
    assert.equal(data.bytes, base.bytes + data.layers[9].bytes);
    // A layer and a blob are named by what they are.
    for (const l of built.layers.values()) {
      assert.equal(sha(l.body), l.digest);
      assert.deepEqual(JSON.parse(l.body), l.layer);
    }
    for (const [hash, body] of built.blobs) {
      assert.equal(sha(body), hash);
    }
    // A blob over a piece has the hash of each piece too, a smaller one none.
    const blobbed = [...built.layers.values()].flatMap((l) => l.layer.files)
      .filter((f) => f.sha256);
    assert.ok(blobbed.some((f) => f.size <= PIECE_BYTES));
    assert.ok(blobbed.some((f) => f.size > 16 * PIECE_BYTES));
    for (const f of blobbed) {
      const body = built.blobs.get(f.sha256);
      const pieces = f.size > PIECE_BYTES ? piecesOf(body, PIECE_BYTES) : undefined;
      assert.deepEqual(f.pieces, pieces, f.path);
    }
    // An Emscripten program comes with its glue as an empty file, its wasm as a blob, and
    // its manifest in the layer.
    const shell = built.layers.get('shell').layer.files
      .filter((f) => f.path.startsWith('node_modules/@ai-ecoverse/wasm-bash/'));
    assert.deepEqual(shell.map((f) => [f.path.split('/').pop(), f.mode, Boolean(f.sha256), f.size > 0]), [
      ['bash', 0o555, false, false], ['bash.wasm', 0o555, true, true], ['package.json', 0o444, false, true],
    ]);
    const manifest = JSON.parse(Buffer.from(shell[2].data, 'base64').toString());
    assert.equal(manifest.slicc.commands.bash.wasm, 'bin/bash.wasm');
    // What the agent is told names commands the image has, and the second image more of them.
    for (const i of built.images) {
      assert.deepEqual(toolNames(i.tools).filter((w) => !commandsOf(i).includes(w)), []);
    }
    assert.ok(toolNames(base.tools).length > 20);
    assert.ok(commandsOf(base).includes('jq'));
    // A WASI program has no glue: the JavaScript interpreter is its wasm and its manifest.
    const js = built.layers.get('js').layer.files.map((f) => [f.path, Boolean(f.sha256)]);
    assert.deepEqual(js, [
      ['node_modules/@ai-ecoverse/wasi-quickjs/bin/qjs.wasm', true],
      ['node_modules/@ai-ecoverse/wasi-quickjs/package.json', false],
    ]);
    assert.ok(commandsOf(base).includes('qjs'));
    // git, with the transports it runs by their paths, and file, with its magic.
    const git = built.layers.get('git').layer.files;
    const at = 'node_modules/@ai-ecoverse/wasm-git/';
    const remote = (path) => git.find((f) => f.path === `${at}${path}`);
    assert.equal(remote('libexec/git-core/git-remote-https').size, 0);
    assert.ok(remote('libexec/git-core/git-remote-https.wasm').sha256);
    assert.ok(git.some((f) => f.path.startsWith(`${at}share/git-core/templates/`)));
    assert.ok(built.layers.get('formats').layer.files
      .some((f) => f.path === 'node_modules/@ai-ecoverse/wasm-file/share/misc/magic.mgc'));
    assert.ok(built.layers.get('tls').layer.files
      .some((f) => f.path === 'node_modules/@ai-ecoverse/wasix-openssl-cli/etc/ssl/openssl.cnf'));
    // gh, with the imports module the kernel runs beside it, in an image of its own.
    const github = built.images[2];
    assert.deepEqual(github.layers.slice(0, base.layers.length), base.layers);
    assert.ok(commandsOf(github).includes('gh') && !commandsOf(base).includes('gh'));
    assert.deepEqual(
      built.layers.get('github').layer.files.map((f) => f.path.split('/').slice(-2).join('/')),
      ['bin/gh.wasm', 'host/gh-host.mjs', 'wasi-gh/package.json'],
    );
    assert.ok(['dig', 'git', 'yq', 'html2markdown', 'file', 'xxd', 'xz', 'patch', 'openssl', 'rg']
      .every((c) => commandsOf(base).includes(c)));
    assert.ok(['sqlite3', 'strings'].every((c) => commandsOf(data).includes(c)
      && !commandsOf(base).includes(c)));
    // The shared browser layer provides playwright-cli without its package's curlwright.
    const browser = built.images.find((i) => i.name === 'browser');
    assert.deepEqual(browser.layers.slice(0, base.layers.length), base.layers);
    assert.ok(commandsOf(browser).includes('playwright-cli') && !commandsOf(base).includes('playwright-cli'));
    assert.ok(!commandsOf(browser).includes('curlwright'));
    // Data and GitHub with it too: their own layers, then the browser's.
    for (const [name, from] of [['data-browser', data], ['github-browser', github]]) {
      const plus = built.images.find((i) => i.name === name);
      assert.deepEqual(plus.layers.slice(0, -1), from.layers);
      assert.equal(plus.layers.at(-1).name, 'browser');
      assert.deepEqual(commandsOf(plus), [...commandsOf(from), 'playwright-cli'].sort());
    }
    assert.deepEqual(
      built.layers.get('browser').layer.files.map((f) => f.path.split('/').slice(-2).join('/')),
      ['bin/playwright-cli.wasm', 'slicc-cdp/package.json'],
    );
    const slicc = built.images.find((i) => i.name === 'slicc');
    const dataBrowser = built.images.find((i) => i.name === 'data-browser');
    assert.deepEqual(slicc.layers.slice(0, -2), dataBrowser.layers);
    assert.deepEqual(slicc.layers.slice(-2).map((l) => l.name), ['slicc', 'newrelic']);
    assert.deepEqual(commandsOf(slicc), [...commandsOf(dataBrowser), 'slicc', 'newrelic-ro'].sort());
    assert.deepEqual(built.images.filter((i) => commandsOf(i).includes('newrelic-ro')), [slicc]);
    assert.ok(!built.images.some((i) => commandsOf(i).includes('newrelic')));
    assert.deepEqual(
      built.layers.get('newrelic').layer.files.map((f) => f.path.split('/').slice(-2).join('/')),
      ['bin/newrelic-ro.wasm', 'host/newrelic-host.mjs', 'wasi-ai-aligned-newrelic/package.json'],
    );
    assert.deepEqual(built.images.filter((i) => commandsOf(i).includes('slicc')), [slicc]);
    assert.deepEqual(
      built.layers.get('slicc').layer.files.map((f) => f.path.split('/').slice(-2).join('/')),
      ['bin/slicc.wasm', 'host/slicc-host.mjs', 'wasi-slicc/package.json'],
    );
    await assert.rejects(build({ images: [{ ...IMAGES[0], tools: 'cat, sqlite3' }] }), /tells the agent of sqlite3/);
    await assert.rejects(build({ images: [{ ...IMAGES[0], layers: ['gpu'] }] }), /has a layer gpu, which there is none of/);

    // A kernel's file system serves what was built, from a bucket with its objects.
    const objects = objectsOf(built);
    const bucket = fakeBucket(Object.fromEntries(objects.map((o) => [o.key, o.body])));
    const digests = (list) => list.map((i) => [i.name, i.digest]);
    // The index lists the images teams choose from: not the renderer Worker's.
    const listed = built.images.filter((i) => !i.internal);
    assert.deepEqual(digests(await listImages(bucket)), digests(listed));
    assert.equal((await readImage(bucket, 'graphviz')).commands.join(), 'dot');
    assert.deepEqual((await listImages(bucket))[1].layers, ['shell', 'text', 'archive', 'net', 'tls', 'js', 'git', 'formats', 'diagrams', 'data']);
    const tree = await imageTree(bucket, await readImage(bucket, 'data'));
    const { handlers } = imageDriver(bucket, tree);
    const packages = await handlers.readdir('/node_modules/@ai-ecoverse');
    assert.equal(packages.length, data.layers.flatMap((l) => LAYERS[l.name]).length);
    const fh = await handlers.open('/node_modules/@ai-ecoverse/wasm-bash/bin/bash.wasm', {});
    assert.deepEqual([...await handlers.read(fh, 0, 4)], [0, 0x61, 0x73, 0x6d]);
    const { size } = await handlers.getattr('/node_modules/@ai-ecoverse/wasm-bash/bin/bash.wasm');
    assert.ok(size > 1e6);
    // Its pieces, read across two of them, are the file's bytes.
    const bash = built.blobs.get(tree.files.get('/node_modules/@ai-ecoverse/wasm-bash/bin/bash.wasm').sha256);
    const across = await handlers.read(fh, PIECE_BYTES - 10, 20);
    assert.deepEqual(Buffer.from(across), bash.subarray(PIECE_BYTES - 10, PIECE_BYTES + 10));
  });

  it('have imports modules with the createAsyncImports the kernel\'s async host calls', { skip: UNBUILT }, async () => {
    // The kernel loads a WASI command's imports module (`slicc.commands.<name>.imports`) and
    // runs the command in its async process host, which calls `createAsyncImports` and refuses
    // a module without it: every run exits 126 (wasi-slicc 1.78.2 had `createImports` only).
    const built = await build();
    const bytes = (f) => (f.data ? Buffer.from(f.data, 'base64') : built.blobs.get(f.sha256));
    const modules = [];
    for (const { layer: { files } } of built.layers.values()) {
      for (const manifest of files.filter((f) => f.path.endsWith('/package.json'))) {
        const dir = manifest.path.slice(0, -'package.json'.length);
        const { slicc } = JSON.parse(bytes(manifest));
        for (const { imports } of Object.values(slicc.commands).filter((c) => c.imports)) {
          const file = files.find((f) => f.path === `${dir}${imports}`);
          modules.push([file.path, bytes(file)]);
        }
      }
    }
    assert.deepEqual(modules.map(([path]) => path), [
      'node_modules/@ai-ecoverse/wasi-gh/host/gh-host.mjs',
      'node_modules/@ai-ecoverse/wasi-slicc/host/slicc-host.mjs',
      'node_modules/@ai-ecoverse/wasi-ai-aligned-newrelic/host/newrelic-host.mjs',
    ]);
    for (const [path, body] of modules) {
      // eslint-disable-next-line no-await-in-loop
      const module = await import(`data:text/javascript;base64,${body.toString('base64')}`);
      assert.equal(typeof module.createAsyncImports, 'function', path);
      assert.equal(typeof module.createImports, 'function', path);
    }
  });

  it('are in one layer what they are in another: a layer\'s digest follows its files alone', { skip: UNBUILT }, async () => {
    const modules = new URL('../node_modules', import.meta.url).pathname;
    const one = await buildLayer('net', LAYERS.net, modules);
    const same = await buildLayer('net', LAYERS.net, modules);
    assert.equal(one.digest, same.digest);
    assert.deepEqual(one.commands, ['curl', 'dig', 'host', 'nslookup']);
    const other = await buildLayer('net', [...LAYERS.net, ...LAYERS.archive], modules);
    assert.notEqual(one.digest, other.digest);
    const paths = other.layer.files.map((f) => f.path);
    assert.deepEqual(paths, [...paths].sort());
  });

  it('are uploaded as the objects the bucket lacks: blobs, layers, manifests, then the index', { skip: UNBUILT }, async () => {
    const built = await build();
    const objects = objectsOf(built);
    const keys = objects.map((o) => o.key);
    const kinds = keys.map((k) => k.split('/')[0]);
    assert.deepEqual([...new Set(kinds)], ['blobs', 'layers', 'images']);
    assert.equal(keys.at(-1), 'images/index.json');
    assert.deepEqual(keys.slice(-9, -1), ['images/base.json', 'images/data.json', 'images/github.json', 'images/browser.json', 'images/data-browser.json', 'images/github-browser.json', 'images/slicc.json', 'images/graphviz.json']);
    assert.equal(kinds.filter((k) => k === 'layers').length, 14);
    assert.deepEqual(JSON.parse(objects.at(-1).body), indexOf(built.images));
    // An empty bucket lacks them all, and one that fails to answer too.
    assert.equal((await missingFrom(objects, async () => null)).length, objects.length);
    const failing = async () => {
      throw new Error('404');
    };
    assert.equal((await missingFrom(objects, failing)).length, objects.length);
    // One that has them all lacks none, and is asked for no blob.
    const have = new Map(objects.map((o) => [o.key, String(o.body)]));
    const asked = [];
    const read = async (key) => {
      asked.push(key);
      return have.get(key) ?? null;
    };
    assert.deepEqual(await missingFrom(objects, read), []);
    assert.equal(asked.some((k) => k.startsWith('blobs/')), false);
    // A bucket without one layer lacks it and its blobs, and no other layer's.
    const data = objects.find((o) => o.key === `layers/${built.layers.get('data').digest}.json`);
    have.delete(data.key);
    have.set('images/data.json', 'an older manifest');
    const missing = (await missingFrom(objects, read)).map((o) => o.key);
    assert.deepEqual(missing, [...[...data.blobs].sort(), data.key, 'images/data.json']);
    assert.equal(data.blobs.length, 2);
    assert.equal(bucketOf('prod'), 'helix-opspile-images');
    assert.equal(bucketOf('stage'), 'helix-opspile-images-stage');
  });
});

describe('the kernel\'s way to the network', () => {
  it('hands the gateway a Request, without what only a page\'s fetch takes', async () => {
    const seen = [];
    const send = async (request) => {
      seen.push(request);
      return new Response('ok');
    };
    const fetch = gatewayFetch(send);
    const res = await fetch('http://api.example.com/v1?x=1', {
      method: 'POST',
      headers: new Headers({ authorization: 'Bearer opspile-secret-ACME_KEY' }),
      body: 'a=1',
      redirect: 'manual',
      credentials: 'omit',
      mode: 'cors',
    });
    assert.equal(await res.text(), 'ok');
    const [request] = seen;
    assert.ok(request instanceof Request);
    assert.equal(request.url, 'http://api.example.com/v1?x=1');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'manual');
    assert.equal(request.headers.get('authorization'), 'Bearer opspile-secret-ACME_KEY');
    assert.equal(await request.text(), 'a=1');
    await fetch('http://example.com/');
    assert.equal(seen[1].method, 'GET');
  });
});
