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
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { AGENT_TOOLS } from '../src/agent/agenttools.js';
import { GLOBAL_SERVERS } from '../src/agent/globals.js';
import { DEFAULT_IMAGE } from '../src/agent/image.js';
import { d1 } from './d1.js';

const MIGRATION = readFileSync(new URL('../migrations/0168_tool_defaults.sql', import.meta.url), 'utf8');

describe('the tools\' defaults (migration 0168)', () => {
  it('are those of a new team: membership, local_browser and slack_channels too, on slicc', () => {
    const on = AGENT_TOOLS.filter((t) => t.newTeams).map((t) => t.tool);
    assert.ok(['membership', 'local_browser'].every((t) => on.includes(t)));
    assert.ok(!on.includes('post_message') && !on.includes('any_thread'));
    assert.equal(GLOBAL_SERVERS.find((g) => g.server === 'slack_channels').newTeams, true);
    assert.equal(DEFAULT_IMAGE, 'slicc');
  });

  it('turn them on for every team, keep every switch someone set, move every image to slicc, and drop ask_bots', () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix' }, { slug: 'edge', name: 'Edge' }] });
    DB.sqlite.exec(`INSERT INTO agent_tool_switches (tool, scope, target, enabled, changed_by, changed_at) VALUES
      ('membership', 'team', 'edge', 0, 'Bo', '2026-11-20T00:00:00Z'),
      ('membership', 'channel', 'C1', 0, 'Bo', '2026-11-21T00:00:00Z'),
      ('local_browser', 'team', 'helix', 1, 'Ada', '2026-11-18T00:00:00Z'),
      ('post_message', 'team', 'edge', 0, 'Bo', '2026-11-20T00:00:00Z'),
      ('ask_bots', 'team', 'helix', 1, 'migration 0130', '2026-12-07T00:00:00Z'),
      ('ask_bots', 'channel', 'C1', 1, 'Bo', '2026-12-08T00:00:00Z');
    INSERT INTO mcp_global_switches (server, scope, target, enabled, changed_by, changed_at) VALUES
      ('slack_channels', 'channel', 'C2', 0, 'Ada', '2026-11-20T00:00:00Z');
    INSERT INTO agent_tool_options (tool, team, name, value, changed_by, changed_at) VALUES
      ('computer', 'helix', 'image', 'slicc', 'Ada', '2026-11-18T00:00:00Z'),
      ('computer', 'edge', 'image', 'browser', 'Bo', '2026-11-19T00:00:00Z');`);
    DB.sqlite.exec(MIGRATION);
    const rows = (sql) => DB.sqlite.prepare(sql).all().map((r) => Object.values(r).join(' '));
    assert.deepEqual(rows(`SELECT tool, scope, target, enabled, changed_by FROM agent_tool_switches
      ORDER BY tool, scope, target`), [
      'local_browser team edge 1 migration 0168',
      'local_browser team helix 1 Ada',
      'membership channel C1 0 Bo',
      'membership team edge 0 Bo',
      'membership team helix 1 migration 0168',
      'post_message team edge 0 Bo',
    ]);
    assert.deepEqual(rows(`SELECT server, scope, target, enabled, changed_by FROM mcp_global_switches
      ORDER BY server, scope, target`), [
      'slack_channels channel C2 0 Ada',
      'slack_channels team edge 1 migration 0168',
      'slack_channels team helix 1 migration 0168',
    ]);
    assert.deepEqual(rows('SELECT team, value, changed_by FROM agent_tool_options ORDER BY team'), [
      'edge slicc migration 0168',
      'helix slicc Ada',
    ]);
  });
});
