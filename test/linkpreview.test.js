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
import { linkPreview, pageMetadata, previewUrl } from '../src/linkpreview.js';

const html = (body) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });

describe('link previews', () => {
  it('extracts Open Graph text and relative images, with ordinary HTML and Twitter fallbacks', () => {
    const url = 'https://docs.example.com/guide/page';
    assert.deepEqual(pageMetadata(`<title>Fallback</title>
      <meta content="A &amp; B" property="og:title">
      <meta property="og:description" content="A useful guide.">
      <meta property="og:site_name" content="Guides">
      <meta property="og:image" content="../cover.png">
      <script>document.title = 'not executed'</script>`, url), {
      url,
      title: 'A & B',
      description: 'A useful guide.',
      site: 'Guides',
      image: 'https://docs.example.com/cover.png',
    });
    const plain = pageMetadata('<title> Page &amp; title </title><meta name="description" content="Details">', url);
    assert.equal(plain.title, 'Page & title');
    assert.equal(plain.description, 'Details');
    assert.equal(plain.image, null);
    const twitter = pageMetadata(`<meta name="twitter:title" content="Shared title">
      <meta name="twitter:image" content="javascript:alert(1)">`, url);
    assert.equal(twitter.title, 'Shared title');
    assert.equal(twitter.image, null);
  });

  it('rejects local hosts, IP literals, credentials, other protocols and ports before fetching', async () => {
    const targets = [
      'http://example.com', 'https://localhost', 'https://127.0.0.1/x', 'https://2130706433',
      'https://0x7f000001', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/',
      'https://a.internal', 'https://a.local.', 'https://a.home.arpa', 'https://a.test',
      'https://user:pass@example.com', 'https://example.com:8443', 'file:///etc/passwd',
      'javascript:alert(1)', null, // eslint-disable-line no-script-url
    ];
    for (const target of targets) {
      assert.equal(previewUrl(target), null, target);
      // eslint-disable-next-line no-await-in-loop
      const res = await linkPreview(target, { fetcher: () => assert.fail('must not fetch') });
      assert.equal(res.status, 400, target);
    }
  });

  it('checks every redirect and sends no credentials, then shares a successful cached preview', async () => {
    const calls = [];
    const fetcher = async (url, opts) => {
      calls.push(url);
      assert.equal(opts.redirect, 'manual');
      assert.deepEqual(opts.headers, { accept: 'text/html,application/xhtml+xml' });
      assert.ok(opts.signal instanceof AbortSignal);
      return calls.length === 1
        ? new Response(null, { status: 302, headers: { location: '/final' } })
        : html('<title>Final page</title>');
    };
    const url = 'https://redirect.example.com/start';
    const answers = await Promise.all([
      linkPreview(url, { fetcher }), linkPreview(url, { fetcher }),
    ]);
    assert.deepEqual(calls, [url, 'https://redirect.example.com/final']);
    assert.equal((await answers[0].json()).title, 'Final page');
    assert.equal((await answers[1].json()).url, 'https://redirect.example.com/final');
    await linkPreview(url, { fetcher });
    assert.equal(calls.length, 2);

    let fetched = 0;
    const denied = await linkPreview('https://blocked.example.com/', {
      fetcher: async () => {
        fetched += 1;
        return new Response(null, {
          status: 302,
          headers: { location: fetched === 1 ? '/next' : 'https://127.0.0.1/' },
        });
      },
    });
    assert.equal(denied.status, 502);
    assert.equal(fetched, 2);
  });

  it('bounds streamed HTML, cancels the rest, and still reads metadata near the start', async () => {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('<title>Near the start</title>'));
        controller.enqueue(new Uint8Array(300 * 1024).fill(32));
      },
      cancel() { cancelled = true; },
    });
    const res = await linkPreview('https://large.example.com/', {
      fetcher: async () => new Response(body, { headers: { 'content-type': 'text/html' } }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).title, 'Near the start');
    assert.equal(cancelled, true);
  });

  it('shows explicit errors for failed or non-HTML pages and allows a later retry', async () => {
    const url = 'https://retry.example.com/';
    for (const response of [
      () => { throw new Error('network unavailable'); },
      () => new Response('private', { status: 403 }),
      () => new Response('image', { headers: { 'content-type': 'image/png' } }),
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await linkPreview(url, { fetcher: response });
      assert.equal(res.status, 502);
      // eslint-disable-next-line no-await-in-loop
      assert.match((await res.json()).error, /Preview unavailable/);
    }
    const res = await linkPreview(url, { fetcher: async () => html('<title>Recovered</title>') });
    assert.equal((await res.json()).title, 'Recovered');
  });
});
