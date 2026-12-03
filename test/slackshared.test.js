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
import {
  afterEach, beforeEach, describe, it,
} from 'node:test';
import { getChannel, resetSlackDomains, slackShared } from '../src/lookup.js';
import { d1 } from './d1.js';

// Made-up channels only.
const NOW = Date.parse('2026-11-20T12:00:00Z');

describe('slackShared', () => {
  it('is Slack Connect, not a channel shared between the org\'s own workspaces', () => {
    assert.equal(slackShared({}), false);
    assert.equal(slackShared({ is_shared: true, is_org_shared: true }), false);
    assert.equal(slackShared({ is_shared: true, is_ext_shared: true }), true);
    assert.equal(slackShared({ is_shared: true, is_org_shared: true, is_ext_shared: true }), true);
    assert.equal(slackShared({ is_pending_ext_shared: true }), true);
    // A workspace on its own says only is_shared of a Slack Connect channel.
    assert.equal(slackShared({ is_shared: true }), true);
  });
});

describe('a Slack lookup', () => {
  const realFetch = globalThis.fetch;
  let flags;
  beforeEach(() => {
    resetSlackDomains();
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      if (u.pathname === '/api/conversations.info') {
        const id = u.searchParams.get('channel');
        return Response.json({
          ok: true,
          channel: {
            id, name: `chan-${id}`, context_team_id: 'T1', ...flags[id],
          },
        });
      }
      if (u.pathname === '/api/team.info') {
        return Response.json({ ok: true, team: { id: 'T1', domain: 'example' } });
      }
      throw new Error(`unexpected ${url}`);
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('keeps an org-shared channel unshared, and a Slack Connect one shared', async () => {
    flags = {
      CORG: { is_shared: true, is_org_shared: true, is_ext_shared: false },
      CEXT: { is_shared: true, is_ext_shared: true },
    };
    const e = { DB: d1({}), SLACK_BOT_TOKEN: 'xoxb-made-up' };
    const org = await getChannel(e, { source: 'slack', tenant: 'E1', channelId: 'CORG' }, NOW);
    const ext = await getChannel(e, { source: 'slack', tenant: 'E1', channelId: 'CEXT' }, NOW);
    assert.equal(org.shared, false);
    assert.equal(ext.shared, true);
    const row = (id) => e.DB.sqlite.prepare('SELECT shared FROM channels WHERE channel_id = ?').get(id);
    assert.equal(row('CORG').shared, 0);
    assert.equal(row('CEXT').shared, 1);
  });
});
