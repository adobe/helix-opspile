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
import { afterEach, describe, it } from 'node:test';
import { createModels } from '@earendil-works/pi-ai/models';
import { fileContent } from '../src/agent/files.js';
import { agentProvider, PROVIDER, resetUnusable } from '../src/agent/model.js';
import { agentToolsExtension } from '../src/agent/tools.js';
import { quiet } from './fakes.js';

const CLAUDE = 'us.anthropic.claude-opus-5-5';
const ASTRA = 'us.openai.gpt-6.3-astra';
const env = {
  AGENT_MODEL: CLAUDE, AGENT_BASE_URL: 'https://bedrock.test/anthropic', BEDROCK_API_KEY: 'test-key',
};

/** A PNG this size of a header and its end, with no picture in it. */
const png = (width, height) => {
  const b = new Uint8Array(45);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  b.set([0x49, 0x45, 0x4e, 0x44], 37);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return b;
};

/** What view_image and read_file return for `bytes`, on a thread of `model`. */
async function viewed(bytes, model = ASTRA) {
  const { tools } = agentToolsExtension({
    env,
    hasThread: true,
    model: () => model,
    computerFile: async (path) => ({ path, name: path, bytes }),
  }, ['computer']);
  return (await tools.find((t) => t.name === 'view_image').execute({ path: 'x.png' }, {})).output;
}
const attached = async (bytes) => [{ type: 'text', text: 'File x.png:' },
  (await fileContent({}, { bytes, type: 'image/png', name: 'x.png' })).image];

/** A history in which `model` called a tool that returned `content`, and more was said since. */
const history = (model, content) => {
  const gpt = model === ASTRA;
  const said = {
    role: 'assistant', provider: PROVIDER, model, api: gpt ? 'openai-responses' : 'anthropic-messages', usage: {}, timestamp: 2,
  };
  const id = gpt ? 'call_1|fc_1' : 'toolu_1';
  return [
    { role: 'user', content: 'Look at it', timestamp: 1 },
    {
      ...said,
      stopReason: 'toolUse',
      content: [
        gpt ? { type: 'thinking', thinking: '', thinkingSignature: '{"type":"reasoning","id":"rs_1","summary":[]}' }
          : { type: 'thinking', thinking: 'hm', thinkingSignature: 'signed' },
        {
          type: 'toolCall', id, name: 'view_image', arguments: { path: 'x.png' },
        },
      ],
    },
    {
      role: 'toolResult', toolCallId: id, toolName: 'view_image', content, isError: false, timestamp: 3,
    },
    { ...said, stopReason: 'stop', content: [{ type: 'text', text: 'A walrus.' }] },
    { role: 'user', content: 'And its number?', timestamp: 5 },
  ];
};

describe('pictures in the requests of each model', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    resetUnusable();
  });

  /** The requests a thread on `model` sends for `messages`, answered with the `errors` in turn. */
  async function requests(model, messages, errors = []) {
    const sent = [];
    globalThis.fetch = async (address, init) => {
      sent.push({ address: String(address), body: JSON.parse(init.body) });
      const [status, message] = errors[sent.length - 1] || [400, 'enough'];
      return Response.json({ error: { message } }, { status });
    };
    const models = createModels();
    models.setProvider(agentProvider(env, { model: () => model }));
    const before = structuredClone(messages);
    await quiet(() => models.completeSimple(models.getModel(PROVIDER, CLAUDE), { messages }));
    assert.deepEqual(messages, before);
    return sent;
  }
  const output = ({ body }) => body.input.find((i) => i.type === 'function_call_output').output;
  const toolResult = ({ body }) => body.messages.flatMap((m) => m.content)
    .find((c) => c.type === 'tool_result').content;

  it('sends GPT the picture of either tool, with every later turn', async () => {
    const url = `data:image/png;base64,${Buffer.from(png(20, 10)).toString('base64')}`;
    for (const content of [await viewed(png(20, 10)), await attached(png(20, 10))]) {
      // eslint-disable-next-line no-await-in-loop
      const [request] = await requests(ASTRA, history(ASTRA, content));
      assert.equal(request.address, 'https://bedrock.test/openai/v1/responses');
      assert.deepEqual(output(request), [
        { type: 'input_text', text: content[0].text },
        { type: 'input_image', detail: 'auto', image_url: url },
      ]);
    }
  });

  it('leaves out of a GPT\'s history what its API refuses', async () => {
    const image = (bytes) => [{ type: 'image', mimeType: 'image/png', data: Buffer.from(bytes).toString('base64') }];
    const [large] = await requests(ASTRA, history(ASTRA, image(png(20000, 20000))));
    assert.match(output(large), /^\[image left out: 20000×20000 pixels, larger than the 178 megapixels/);
    const [cut] = await requests(ASTRA, history(ASTRA, image(png(20, 20).subarray(0, 40))));
    assert.equal(output(cut), '[image left out: the file is damaged or incomplete]');
    const sent = await requests(ASTRA, history(ASTRA, image(png(20, 20))), [[400, 'Invalid or unsupported image format']]);
    assert.equal(sent.length, 2);
    assert.match(output(sent[1]), /^\[image left out: the model's API refused/);
  });

  it('gives each model what it takes when a thread changes to it', async () => {
    const tall = await viewed(png(1440, 9000));
    const [claude] = await requests(CLAUDE, history(ASTRA, tall));
    assert.match(claude.address, /\/anthropic\/v1\/messages/);
    assert.match(JSON.stringify(toolResult(claude)), /1440×9000 pixels, larger than the 8000 pixels a side/);
    const [small] = await requests(CLAUDE, history(ASTRA, await viewed(png(20, 10))));
    assert.equal(toolResult(small)[1].source.media_type, 'image/png');
    const [gpt] = await requests(ASTRA, history(CLAUDE, tall));
    assert.equal(output(gpt)[1].type, 'input_image');
    assert.equal(gpt.body.input.some((i) => i.type === 'reasoning'), false);
  });

  it('fits the picture to Claude when GPT cannot be used and the request falls back', async () => {
    const sent = await requests(ASTRA, history(ASTRA, await viewed(png(1440, 9000))), [[403, 'Access denied']]);
    assert.equal(sent.length, 2);
    assert.equal(output(sent[0])[1].type, 'input_image');
    assert.match(JSON.stringify(toolResult(sent[1])), /larger than the 8000 pixels a side/);
  });

  it('sends a GPT no catalog knows the text alone', async () => {
    const [request] = await requests('us.openai.gpt-9-next', history(CLAUDE, await viewed(png(20, 10))));
    assert.match(output(request), /model does not support images/);
  });
});
