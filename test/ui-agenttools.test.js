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
import vm from 'node:vm';
import { AGENT_TOOLS } from '../src/agent/agenttools.js';
import { SCRIPTS } from './ui.js';

describe('Tools and MCP servers', () => {
  // The page draws switches from the server's catalog. Exercise the handlers too: a missing
  // confirmation used to leave a working-looking switch that never sent its PUT.
  for (const { tool, title, internal } of AGENT_TOOLS) {
    it(`confirms and saves ${tool} wherever it can be switched`, async () => {
      const team = { dataset: { tteam: tool } };
      const channel = { dataset: { tch: tool, channel: 'C1' }, value: 'on' };
      const controls = { '[data-tteam]': internal ? [] : [team], '[data-tch]': [channel] };
      const editor = { querySelectorAll: (s) => controls[s] || [], querySelector: () => null };
      const window = { addEventListener() {} };
      const document = { ...window, querySelector: () => window, getElementById: (id) => (id === 'editor' ? editor : null) };
      const page = { window, document };
      const state = vm.runInNewContext(`${SCRIPTS['agent.js']}\nstate`, page);
      state.view = 'mcp';
      state.bases = [{ repo: state.repo, slug: 'support', name: 'Support' }];
      state.channels = [{ channelId: 'C1', name: 'help' }];
      state.tools = [{
        tool, title, team: internal ? null : { enabled: false }, channels: {},
      }];
      const writes = [];
      page.call = async (path, { method, body }) => {
        assert.equal(`${method} ${path}`, 'PUT /api/kb/tools');
        const change = JSON.parse(body);
        writes.push(change);
        return { ok: true, body: { switch: { enabled: change.enabled } } };
      };
      page.refreshBases = () => {};
      page.renderMcp = () => {};
      page.channelSwitched = () => {};
      page.ask = () => false;
      page.bindTools();
      await channel.onchange();
      assert.equal(channel.value, '');
      assert.deepEqual(writes, []);

      page.ask = (question, detail) => {
        assert.ok(question.includes(title));
        assert.ok(detail.includes('Support') || detail.includes('#help'));
        return true;
      };
      if (!internal) {
        await team.onclick();
        await team.onclick();
        assert.deepEqual(writes.splice(0), [true, false].map((enabled) => ({ tool, team: 'support', enabled })));
      }
      channel.value = 'on';
      await channel.onchange();
      assert.deepEqual(writes, [{ tool, channel: 'C1', enabled: true }]);
    });
  }
});
