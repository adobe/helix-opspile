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
import { beforeEach, describe, it } from 'node:test';
import {
  forgetMembers, MEMBER_TTL_MS, olderOwner, slackPlace,
} from '../src/slackowner.js';
import { d1 } from './d1.js';

// Made-up ids and tokens only.
const VARS = {
  SLACK_BOT_TOKEN: 'xoxb-first',
  SLACK_APPS: JSON.stringify([{ name: 'corp', tenants: ['E2'], clientId: 'c' }]),
  SLACK_CORP_BOT_TOKEN: 'xoxb-corp',
};
const NOW = Date.UTC(2026, 9, 21, 12, 0, 0);

/** An event of `tenant` in channel C1, shared with another org or not. */
const event = (tenant, shared) => ({
  type: 'event_callback',
  enterprise_id: tenant,
  team_id: 'T1',
  ...(shared === undefined ? {} : { is_ext_shared_channel: shared }),
  event: { type: 'message', channel: 'C1', ts: '1.000100' },
});

/** Slack as the tests have it: which apps are in C1, and every call made. */
function fakeSlack(members) {
  const calls = [];
  const slack = async (method, params, app) => {
    calls.push({ method, channel: params.channel, app: app.key });
    if (members[app.key] === 'gone') {
      throw Object.assign(new Error('slack conversations.info: channel_not_found'), { code: 'channel_not_found' });
    }
    if (members[app.key] === 'later') {
      throw Object.assign(new Error('slack conversations.info: ratelimited'), { code: 'ratelimited' });
    }
    return { channel: { id: params.channel, is_member: Boolean(members[app.key]) } };
  };
  return { calls, slack };
}

describe('olderOwner', () => {
  let env;
  beforeEach(() => {
    forgetMembers();
    env = { ...VARS, DB: d1() };
  });

  it('files the oldest app\'s events always, asking nothing', async () => {
    const { calls, slack } = fakeSlack({ slack: true });
    assert.equal(await olderOwner(env, event('E1', true), { slack, now: NOW }), null);
    assert.equal(await olderOwner(env, event('E9', true), { slack, now: NOW }), null);
    assert.equal(calls.length, 0);
  });

  it('gives a younger app\'s shared channel to the older org that is in it', async () => {
    const { calls, slack } = fakeSlack({ slack: true });
    assert.equal(await olderOwner(env, event('E2', true), { slack, now: NOW }), 'slack');
    assert.deepEqual(calls, [{ method: 'conversations.info', channel: 'C1', app: 'slack' }]);
    // Kept: asked once a day, also by another isolate.
    forgetMembers();
    assert.equal(await olderOwner(env, event('E2', true), { slack, now: NOW + 1000 }), 'slack');
    assert.equal(calls.length, 1);
    const row = await env.DB.prepare('SELECT * FROM slack_app_members').first();
    assert.equal(row.app, 'slack');
    assert.equal(row.member, 1);
  });

  it('files it under the younger org where the older app is not in it', async () => {
    const { slack } = fakeSlack({ slack: false });
    assert.equal(await olderOwner(env, event('E2', true), { slack, now: NOW }), null);
    const gone = fakeSlack({ slack: 'gone' });
    forgetMembers();
    assert.equal(await olderOwner(env, event('E2', true), {
      slack: gone.slack, now: NOW + MEMBER_TTL_MS + 1,
    }), null);
    assert.equal(gone.calls.length, 1);
  });

  it('asks nothing for a channel Slack says is not shared', async () => {
    const { calls, slack } = fakeSlack({ slack: true });
    assert.equal(await olderOwner(env, event('E2', false), { slack, now: NOW }), null);
    assert.equal(calls.length, 0);
  });

  it('asks again a day later: an app that left gives the channel back', async () => {
    const first = fakeSlack({ slack: true });
    assert.equal(await olderOwner(env, event('E2', true), { slack: first.slack, now: NOW }), 'slack');
    const later = fakeSlack({ slack: false });
    assert.equal(await olderOwner(env, event('E2', true), {
      slack: later.slack, now: NOW + MEMBER_TTL_MS + 1,
    }), null);
    assert.equal(later.calls.length, 1);
  });

  it('throws when Slack says to ask later, and keeps nothing', async () => {
    const { slack } = fakeSlack({ slack: 'later' });
    await assert.rejects(olderOwner(env, event('E2', true), { slack, now: NOW }), /ratelimited/);
    assert.equal(await env.DB.prepare('SELECT * FROM slack_app_members').first(), null);
  });

  it('checks a backfilled message, which says nothing of sharing, too', async () => {
    const { slack } = fakeSlack({ slack: true });
    const backfill = {
      type: 'backfill', tenant: 'E2', channel: 'C1', message: { ts: '1.000100' },
    };
    assert.equal(await olderOwner(env, backfill, { slack, now: NOW }), 'slack');
  });
});

describe('slackPlace', () => {
  it('reads the tenant and channel of an event, a reaction and a backfill', () => {
    assert.deepEqual(slackPlace(event('E2', true)), { tenant: 'E2', channel: 'C1', unshared: false });
    assert.deepEqual(slackPlace({
      team_id: 'T2', is_ext_shared_channel: false, event: { type: 'reaction_added', item: { channel: 'C2' } },
    }), { tenant: 'T2', channel: 'C2', unshared: true });
    assert.deepEqual(slackPlace({ type: 'backfill', tenant: 'E2', channel: 'C3' }), {
      tenant: 'E2', channel: 'C3', unshared: false,
    });
  });
});
