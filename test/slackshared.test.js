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
  it('keeps a channel\'s purpose as the text Slack shows, not its mrkdwn', async () => {
    flags = {
      C1: { purpose: { value: 'Acme &amp; Adobe &lt;-&gt; <https://acme.example/x?a=1&amp;b=2|the site>, ask <@U1|ada>' } },
      C2: { topic: { value: 'see <#C9|general> &amp;&amp; <https://acme.example/>' } },
    };
    const e = { DB: d1({}), SLACK_BOT_TOKEN: 'xoxb-made-up' };
    await getChannel(e, { source: 'slack', tenant: 'E1', channelId: 'C1' }, NOW);
    await getChannel(e, { source: 'slack', tenant: 'E1', channelId: 'C2' }, NOW);
    const topic = (id) => e.DB.sqlite.prepare('SELECT topic FROM channels WHERE channel_id = ?').get(id).topic;
    assert.equal(topic('C1'), 'Acme & Adobe <-> the site (acme.example), ask @ada');
    assert.equal(topic('C2'), 'see #general && https://acme.example/');
  });

  it('decodes the purposes stored before, and leaves when they were looked up', () => {
    const db = d1({});
    const put = db.sqlite.prepare(`INSERT INTO channels (source, tenant, channel_id, name, shared,
        connected, topic, fetched_at, checked_at)
      VALUES (?, 'E1', ?, 'chan', 0, '[]', ?, '2026-11-19T00:00:00Z', '2026-11-19T00:00:00Z')`);
    put.run('slack', 'C1', 'A &amp;lt; B &lt;-&gt; C &amp; D');
    put.run('slack', 'C2', 'plain');
    put.run('teams', 'C3', 'A &amp; B');
    db.sqlite.exec(readFileSync(new URL('../migrations/0135_slack_topic_text.sql', import.meta.url), 'utf8'));
    const rows = db.sqlite.prepare('SELECT channel_id, topic, fetched_at, checked_at FROM channels ORDER BY channel_id').all()
      .map((r) => ({ ...r }));
    assert.deepEqual(rows, [
      {
        channel_id: 'C1', topic: 'A &lt; B <-> C & D', fetched_at: '2026-11-19T00:00:00Z', checked_at: '2026-11-19T00:00:00Z',
      },
      {
        channel_id: 'C2', topic: 'plain', fetched_at: '2026-11-19T00:00:00Z', checked_at: '2026-11-19T00:00:00Z',
      },
      {
        channel_id: 'C3', topic: 'A &amp; B', fetched_at: '2026-11-19T00:00:00Z', checked_at: '2026-11-19T00:00:00Z',
      },
    ]);
  });
});
