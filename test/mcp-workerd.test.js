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
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { build } from 'esbuild';
import { threadReferer } from '../src/agent/referer.js';
import { fakeMcpServers } from './mcp-server.js';

// Whether a Worker's fetch really sends the Referer the runtime sets (src/agent/referer.js):
// the agents' own MCP client (src/agent/mcpclient.js), bundled, runs in workerd (the runtime
// wrangler runs, `workerd test`), and calls the test MCP server over a socket. Made-up data only.

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ORIGIN = 'https://opspile.example';
const TOKEN = 'secret-token-for-tests';
const SERVER = 'https://docs.mcp.example/mcp';
const SERVERS = fakeMcpServers([{
  url: SERVER,
  name: 'docs',
  token: TOKEN,
  tools: [{
    name: 'search_docs',
    description: 'Search the product documentation',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    run: ({ query }) => `3 pages about ${query}`,
  }],
}]);

// In workerd: the headers `withThread` gives a thread's agent (a configured Referer among them,
// which must not get through), then `connect`, `listTools` and `callTool`, as an agent has them.
const WORKER = `import { callTool, connect, listTools, withThread } from './src/agent/mcpclient.js';
export default {
  async test(controller, env) {
    const own = { Authorization: env.AUTHORIZATION, referer: 'https://forged.example/' };
    const headers = withThread(env, own, env.THREAD, 'docs');
    const client = await connect({ name: 'docs', url: env.URL, headers });
    const tools = await listTools(client);
    const result = await callTool(client, 'search_docs', { query: 'purge' });
    await client.close();
    console.log('RESULT', JSON.stringify({ tools: tools.map((t) => t.name), text: result.content[0].text }));
  },
};`;

const HOP = new Set(['host', 'connection', 'keep-alive', 'content-length', 'transfer-encoding']);

/** The test MCP server on a socket of 127.0.0.1, until `close()`. */
async function listen() {
  const server = createServer(async (req, res) => {
    const headers = Object.entries(req.headers).filter(([name]) => !HOP.has(name));
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Readable.toWeb(req);
    const answer = await SERVERS.fetch(new URL(req.url, SERVER).href, {
      method: req.method, headers, body, duplex: 'half',
    });
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body) {
      Readable.fromWeb(answer.body).pipe(res);
    } else {
      res.end();
    }
  });
  await new Promise((done) => {
    server.listen(0, '127.0.0.1', done);
  });
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, close: () => server.close() };
}

/** Runs `source` (bundled from the repository) as a workerd test with text bindings `env`. */
async function inWorkerd(source, env) {
  const dir = await mkdtemp(join(tmpdir(), 'opspile-workerd-'));
  try {
    const { outputFiles } = await build({
      stdin: { contents: source, resolveDir: ROOT, loader: 'js' },
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      conditions: ['workerd', 'worker', 'browser'],
      mainFields: ['module', 'main'],
      external: ['cloudflare:*', 'node:*'],
      write: false,
      logLevel: 'error',
    });
    await writeFile(join(dir, 'worker.js'), outputFiles[0].contents);
    const bindings = Object.entries(env)
      .map(([name, value]) => `(name = ${JSON.stringify(name)}, text = ${JSON.stringify(value)})`);
    await writeFile(join(dir, 'config.capnp'), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      modules = [(name = "worker.js", esModule = embed "worker.js")],
      compatibilityDate = "2026-10-01",
      bindings = [${bindings.join(', ')}],
    )),
    (name = "internet", network = (allow = ["public", "private", "local"])),
  ],
);
`);
    const child = spawn(join(ROOT, 'node_modules/.bin/workerd'), ['test', join(dir, 'config.capnp')], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const read = (d) => {
      out += d;
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    const code = await new Promise((done) => {
      child.once('close', done);
    });
    return { code, out };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('the Referer in a Worker', () => {
  it('reaches the MCP server on every request of a thread agent\'s client', { timeout: 60_000 }, async () => {
    const at = await listen();
    try {
      const thread = 'request:tech:name:object storage';
      const from = SERVERS.requests.length;
      const { code, out } = await inWorkerd(WORKER, {
        URL: at.url, THREAD: thread, PUBLIC_ORIGIN: ORIGIN, AUTHORIZATION: `Bearer ${TOKEN}`,
      });
      assert.equal(code, 0, out);
      const line = out.split('\n').find((l) => l.includes('RESULT '));
      assert.deepEqual(JSON.parse(line.slice(line.indexOf('RESULT ') + 7)), {
        tools: ['search_docs'], text: '3 pages about purge',
      });
      const seen = SERVERS.requests.slice(from).map((r) => r.headers);
      const referer = threadReferer({ PUBLIC_ORIGIN: ORIGIN }, thread);
      assert.equal(referer, `${ORIGIN}/inbox/@me/request/-/tech:name:object%20storage`);
      // initialize, initialized, tools/list, tools/call (and the closing DELETE).
      assert.ok(seen.length >= 4, JSON.stringify(seen));
      assert.ok(seen.every((h) => h.referer === referer && h.authorization === `Bearer ${TOKEN}`), JSON.stringify(seen));
    } finally {
      at.close();
    }
  });
});
