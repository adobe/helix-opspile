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
 * An agent's computer by itself, in local workerd: the real ThreadAgent (src/agent/agent.js)
 * with its Workspace, its shell (the SLICC kernel, with an image mounted from its local
 * `IMAGES` bucket) and the gateway's `forward`, but no model, no inbox and no D1, so no
 * secrets. For trying an image, and a new version of the kernel or of its programs, which
 * Node's tests cannot run. scripts/dev-computer/dev.mjs starts it and fills the bucket
 * with the images of scripts/computer-images.mjs.
 *
 *   npm run computer:dev                     # http://localhost:8788
 *   curl localhost:8788 -d '{"command":"uname -a"}'
 *   curl localhost:8788 -d '{"command":"sqlite3 --version","image":"data"}'
 *   curl localhost:8788 -d '{"command":"sleep 9","timeout":2}'
 *   curl localhost:8788 -d '{"command":"seq 1 30000","tool":true}'
 *   curl 'localhost:8788?thread=other' -d '{"command":"ls -la"}'
 *   curl localhost:8788/uploads -d '{"a.log":"line 1\nERROR boom\n"}'
 *   curl localhost:8788/shell -d '{}'        # what the agent is told its shell has
 *
 * `image` changes the computer's image, as a team's choice does at the agent's next message
 * (`changeImage`), and stays until the next change; `cache`
 * (`{ mib, fileMib }`) sizes the isolate's image cache (src/agent/image.js). `tool` runs the
 * command as the agent's bash tool, and answers what the model reads of it as `stdout`
 * (src/agent/toolresults.js). `/uploads`
 * puts files into the read-only uploads of the thread. `/reads` answers what the isolate asked
 * of the images bucket and keeps, and `/drop` ends the agent's kernel.
 * Each `thread` is an agent of its own, with its own files. With the secret `GITHUB_TOKEN`,
 * git sends it to github.com, through the gateway (`devSecrets`, `devEnv`). `PUT /images/<key>`
 * writes an object of the images bucket, and `GET /images/<key>` reads it (404 when there is
 * none). `GET /health` answers `ok`.
 *
 * Deployed (`--env stage`, .github/workflows/computer-stage.yml), it is a shell on the
 * internet: `REQUIRE_TOKEN` is set there, and every request needs the secret `COMPUTER_TOKEN`
 * in `x-opspile-computer-token`. Without the secret, it answers nothing but 403.
 */

import { defineExtension } from '@earendil-works/pi-durable';
import { createBashTool } from '@earendil-works/pi-durable/tools';
import { ThreadAgent } from '../../src/agent/agent.js';
import { forgetImages, imageReads, sizeImageCache } from '../../src/agent/image.js';
import { forward } from '../../src/agent/secrets.js';
import { withToolResults } from '../../src/agent/toolresults.js';
import { mountList } from '../../src/threadfiles.js';
import { devEnv, devSecrets } from './secrets.mjs';

const MiB = 1024 * 1024;

/**
 * pi's bash tool with `vars` in its shell, and what toolResults makes of it, as the harness
 * wraps it where the agent's extensions are selected (src/agent/tools.js).
 */
function bashTool(vars) {
  const ext = withToolResults(defineExtension({
    name: 'dev-computer',
    tools: [createBashTool({ prepare: (execution) => Object.assign(execution.env, vars) })],
  }));
  return ext.wraps.filter((w) => w.tool === 'bash').reduce((tool, w) => w.wrap(tool), ext.tools[0]);
}

/**
 * What the model reads of `command` run by the bash tool on `env` (an ExecutionEnv), as
 * computerEnv's answer is shaped for the check: the text as `stdout`, and the diagnostics.
 */
async function asTool(env, command, { timeout, vars }) {
  const diagnostics = [];
  const api = {
    env,
    output: () => {},
    diagnostic: (d) => diagnostics.push(d),
    retainedOutput: () => ({ text: '', truncated: false }),
  };
  const args = { command, ...(timeout ? { timeout: Number(timeout) } : {}) };
  const context = { abortSignal: new AbortController().signal };
  const result = await bashTool(vars).execute(args, api, context);
  const text = (result.output || []).map((c) => c.text || '').join('');
  const all = [...diagnostics, ...(result.diagnostics || [])];
  // A command that did not end with an exit code (a timeout): its error, as computerEnv's.
  const failed = result.isError && !result.structuredOutput;
  const message = all.map((d) => d.message).join('; ');
  return {
    exitCode: result.structuredOutput ? result.structuredOutput.exitCode : 1,
    ...(failed ? { error: 'tool_error', message } : {}),
    stdout: text,
    stderr: '',
    diagnostics: all.map((d) => `[${d.severity}] ${d.message}`),
  };
}

export class ComputerAgent extends ThreadAgent {
  /**
   * The kernel's programs reach the network with the dev computer's secrets. Its agents
   * (`dev:<thread>`) are no inbox entry's, so its requests name no thread (no Referer).
   */
  kernelFetch(request) {
    return forward(this.env, { agent: this.name }, request, { secrets: devSecrets(this.env) });
  }

  /**
   * Runs `command` as pi's bash tool does: what it answers, what the command printed, and what
   * the isolate read of the images bucket and keeps (`images`, src/agent/image.js).
   * `cache` (`{ mib, fileMib }`, `{}` for the Worker's own) empties what the isolate keeps and
   * sizes it first.
   */
  async exec({
    command, image, timeout, env, cache, tool,
  }) {
    if (cache) {
      // A cache of its own: what the isolate kept for another agent is forgotten first.
      forgetImages();
      sizeImageCache({
        ...(cache.mib ? { bytes: cache.mib * MiB } : {}),
        ...(cache.fileMib ? { fileMax: cache.fileMib * MiB } : {}),
      });
    }
    await this.shell({ image });
    this.tools = ['computer'];
    const output = { stdout: '', stderr: '' };
    const started = Date.now();
    const vars = { ...devEnv(this.env), ...(env || {}) };
    if (tool) {
      const told = await asTool(this.computer(), String(command), { timeout, vars });
      return {
        image: this.image,
        ms: Date.now() - started,
        ...told,
        sqliteBytes: this.ctx.storage.sql.databaseSize,
        images: imageReads(),
      };
    }
    const res = await this.computer().exec(String(command), {
      ...(timeout ? { timeout: Number(timeout) } : {}),
      ...(Object.keys(vars).length ? { env: vars } : {}),
      onOutput: (chunk, context, info) => {
        output[info.stream] += chunk;
      },
    });
    return {
      image: this.image,
      ms: Date.now() - started,
      ...(res.ok ? res.value : { error: res.error.code, message: res.error.message }),
      ...output,
      sqliteBytes: this.ctx.storage.sql.databaseSize,
      images: imageReads(),
    };
  }

  /** What the isolate asked of the images bucket, and keeps (src/agent/image.js). */
  // eslint-disable-next-line class-methods-use-this
  async reads() {
    return { images: imageReads() };
  }

  /** Ends the kernel, as when the agent's object lets it go: the next command boots another. */
  async drop() {
    await this.changeImage();
    return { dropped: true, images: imageReads() };
  }

  /** Changes the image, if asked: what the agent is told of its shell then. */
  async shell({ image } = {}) {
    if (image && image !== await this.currentImage()) {
      await this.changeImage(image);
    }
    return this.shellInfo();
  }

  /** Puts `files` (`{ name: text }`) into the thread's uploads, as copies of attachments. */
  async upload(files) {
    const copies = [];
    for (const [name, text] of Object.entries(files)) {
      const key = `dev/${name}`;
      // eslint-disable-next-line no-await-in-loop
      const stored = await this.env.FILES.put(key, String(text));
      copies.push({
        key, name, size: stored.size, expires: Date.now() + 24 * 60 * 60 * 1000,
      });
    }
    await this.setUploads(mountList(copies));
    return this.ctx.storage.get('uploads');
  }
}

/** Whether `given` is `token`, in a time that does not tell how much of it matched. */
function sameToken(given, token) {
  const a = new TextEncoder().encode(String(given || ''));
  const b = new TextEncoder().encode(String(token || ''));
  // eslint-disable-next-line no-bitwise
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i += 1) {
    // eslint-disable-next-line no-bitwise
    diff |= (a[i] || 0) ^ b[i];
  }
  return b.length > 0 && diff === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (env.REQUIRE_TOKEN
      && !sameToken(request.headers.get('x-opspile-computer-token'), env.COMPUTER_TOKEN)) {
      return new Response('forbidden\n', { status: 403 });
    }
    if (url.pathname === '/health') {
      return new Response('ok\n');
    }
    if (url.pathname.startsWith('/images/')) {
      const key = url.pathname.slice('/images/'.length);
      if (request.method === 'PUT') {
        await env.IMAGES.put(key, request.body);
        return new Response('ok\n');
      }
      if (request.method === 'GET') {
        const object = await env.IMAGES.get(key);
        return object ? new Response(object.body) : new Response('not found\n', { status: 404 });
      }
    }
    if (request.method !== 'POST') {
      return new Response('POST { command, image?, timeout?, env?, cache?, tool? }, /uploads { name: text }, /shell, /reads or /drop\n', { status: 405 });
    }
    const thread = url.searchParams.get('thread') || 'dev';
    const agent = env.AGENTS.get(env.AGENTS.idFromName(`dev:${thread}`));
    try {
      // What the SDK's getAgentByName does (src/agent/stub.js).
      // eslint-disable-next-line no-underscore-dangle
      await agent.__unsafe_ensureInitialized();
      const body = await request.json();
      if (url.pathname === '/uploads') {
        return Response.json(await agent.upload(body));
      }
      if (url.pathname === '/reads') {
        return Response.json(await agent.reads());
      }
      if (url.pathname === '/drop') {
        return Response.json(await agent.drop());
      }
      return Response.json(url.pathname === '/shell'
        ? await agent.shell(body) : await agent.exec(body));
    } catch (e) {
      return Response.json({ error: e.message }, { status: 500 });
    }
  },
};
