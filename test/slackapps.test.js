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
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  accountKey, firstApp, otherApps, secretNames, slackApp, slackAppNamed, slackApps, slackOn,
  slackToken, tenantOfKey,
} from '../src/slackapps.js';
import { quiet } from './fakes.js';

// Made-up ids and tokens only.
const ENV = {
  SLACK_BOT_TOKEN: 'xoxb-first',
  SLACK_SIGNING_SECRET: 's-first',
  SLACK_CLIENT_ID: 'c-first',
  SLACK_JOIN_TEAMS: 'T1',
  SLACK_APPS: JSON.stringify([
    {
      name: 'corp', tenants: ['E2', 'T9'], clientId: 'c-corp', joinTeams: ['T2'],
    },
    { name: 'labs', tenants: 'E3', clientId: 'c-labs' },
  ]),
  SLACK_CORP_BOT_TOKEN: 'xoxb-corp',
  SLACK_CORP_SIGNING_SECRET: 's-corp',
  SLACK_CORP_ADMIN_TOKEN: 'xoxp-corp',
};

describe('slackApps', () => {
  it('is the first app alone without SLACK_APPS, as before there were others', () => {
    const apps = slackApps({ SLACK_BOT_TOKEN: 'xoxb-first', SLACK_JOIN_TEAMS: 'T1, T2' });
    assert.equal(apps.length, 1);
    assert.equal(apps[0].key, 'slack');
    assert.equal(apps[0].name, '');
    assert.equal(apps[0].botToken, 'xoxb-first');
    assert.deepEqual(apps[0].joinTeams, ['T1', 'T2']);
  });

  it('lists the others oldest first, with their secrets by name', () => {
    const apps = slackApps(ENV);
    assert.deepEqual(apps.map((a) => [a.key, a.index]), [['slack', 0], ['slack:corp', 1], ['slack:labs', 2]]);
    assert.equal(apps[1].botToken, 'xoxb-corp');
    assert.equal(apps[1].signingSecret, 's-corp');
    assert.equal(apps[1].adminToken, 'xoxp-corp');
    assert.deepEqual(apps[1].joinTeams, ['T2']);
    assert.deepEqual(apps[2].tenants, ['E3']);
    assert.equal(apps[2].botToken, '');
  });

  it('leaves the first app alone when SLACK_APPS does not parse', async () => {
    const apps = await quiet(async () => slackApps({ ...ENV, SLACK_APPS: '{"name":"x"}' }));
    assert.deepEqual(apps.map((a) => a.key), ['slack']);
  });
});

describe('otherApps', () => {
  it('refuses a name that cannot be a path and a secret name, twice the same, or no tenants', () => {
    assert.throws(() => otherApps('[{"name":"Corp","tenants":["E2"]}]'), /no app name/);
    assert.throws(() => otherApps('[{"name":"a-b","tenants":["E2"]}]'), /no app name/);
    assert.throws(() => otherApps('[{"name":"a","tenants":["E2"]},{"name":"a","tenants":["E3"]}]'), /second/);
    assert.throws(() => otherApps('[{"name":"a"}]'), /no tenants/);
    assert.throws(() => otherApps('{}'), /JSON array/);
    assert.deepEqual(otherApps(''), []);
  });

  it('names the secrets after the app', () => {
    assert.deepEqual(secretNames('corp'), {
      botToken: 'SLACK_CORP_BOT_TOKEN',
      signingSecret: 'SLACK_CORP_SIGNING_SECRET',
      clientSecret: 'SLACK_CORP_CLIENT_SECRET',
      adminToken: 'SLACK_CORP_ADMIN_TOKEN',
    });
  });
});

describe('slackApp', () => {
  it('is the app that names the tenant, else the first', () => {
    assert.equal(slackApp(ENV, 'E2').key, 'slack:corp');
    assert.equal(slackApp(ENV, 'T9').key, 'slack:corp');
    assert.equal(slackApp(ENV, 'E3').key, 'slack:labs');
    assert.equal(slackApp(ENV, 'E1').key, 'slack');
    assert.equal(slackApp(ENV, undefined).key, 'slack');
    assert.equal(slackToken(ENV, 'E2'), 'xoxb-corp');
    assert.equal(slackToken(ENV, 'E1'), 'xoxb-first');
    assert.equal(slackToken(ENV, 'E3'), '');
    assert.equal(firstApp(ENV, 'E1'), true);
    assert.equal(firstApp(ENV, 'E2'), false);
  });

  it('finds an app by its name, the first by none', () => {
    assert.equal(slackAppNamed(ENV, 'corp').key, 'slack:corp');
    assert.equal(slackAppNamed(ENV, '').key, 'slack');
    assert.equal(slackAppNamed(ENV, 'nope'), null);
  });

  it('says whether any app has a bot', () => {
    assert.equal(slackOn(ENV), true);
    assert.equal(slackOn({ SLACK_APPS: ENV.SLACK_APPS, SLACK_CORP_BOT_TOKEN: 'x' }), true);
    assert.equal(slackOn({}), false);
  });
});

describe('accountKey', () => {
  it('is the app\'s key on Slack, the platform elsewhere', () => {
    assert.equal(accountKey(ENV, 'slack', 'E2'), 'slack:corp');
    assert.equal(accountKey(ENV, 'slack', 'E1'), 'slack');
    assert.equal(accountKey(ENV, 'teams', 'E2'), 'teams');
  });

  it('reads the tenant of a Slack thread key', () => {
    assert.equal(tenantOfKey('slack:E2:C1:1.2'), 'E2');
    assert.equal(tenantOfKey('teams:t:g:c:1'), '');
    assert.equal(tenantOfKey(null), '');
  });
});

describe('the Slack credentials', () => {
  // AEM Ops Automation is the first org's (src/agent/membership.js): its bot is the first app's.
  const ALLOWED = new Set(['slackapps.js', 'agent/membership.js']);
  const SECRET = /env\.SLACK_(BOT_TOKEN|SIGNING_SECRET|CLIENT_ID|CLIENT_SECRET|ADMIN_TOKEN)\b/;
  const read = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
  const files = (at = '') => readdirSync(new URL(`../src/${at}`, import.meta.url), { withFileTypes: true })
    .flatMap((d) => (d.isDirectory() ? files(`${at}${d.name}/`) : [`${at}${d.name}`]))
    .filter((f) => f.endsWith('.js') && !f.endsWith('.bundle.js'));

  it('are read through src/slackapps.js only, so every call goes as its org\'s app', () => {
    const direct = files().filter((f) => !ALLOWED.has(f) && SECRET.test(read(f)));
    assert.deepEqual(direct, []);
  });
});
