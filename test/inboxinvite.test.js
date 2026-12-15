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
import { invitable, slackDm } from '../src/inboxinvite.js';
import { personCard } from '../src/person.js';
import { teamProfile } from '../src/teamprofile.js';
import { d1 } from './d1.js';
import { SCRIPTS } from './ui.js';

// Made-up people, teams and accounts only.
const AT = '2026-11-20T00:00:00.000Z';
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada Ops', staff: 1, teams: ['edge'],
};
const BO = {
  id: 2, email: 'bo@staff.example', name: 'Bo Builder', staff: 1, teams: ['edge'],
};
const CY = {
  id: 3, email: 'cy@staff.example', name: 'Cy Reader', staff: 1, teams: ['edge'],
};
const DEE = {
  id: 4, email: 'dee@staff.example', name: 'Dee Teams', staff: 1, teams: ['edge'],
};
const SAM = {
  id: 5, email: 'sam@acme.example', name: 'Sam Customer', staff: 0,
};

function seed() {
  const DB = d1({ teams: [{ slug: 'edge', name: 'Edge ops' }], people: [ADA, BO, CY, DEE, SAM] });
  const identity = DB.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name,
    person, home, guest, fetched_at) VALUES (?, ?, ?, 'person', ?, ?, ?, ?, ?)`);
  // Ada, who looks, is in the org E1 from workspace T1; Bo in E1 from T2, and as a guest in E2.
  identity.run('slack', 'E1', 'U1', 'Ada Ops', 1, 'T1', null, AT);
  identity.run('slack', 'E1', 'U2', 'Bo Builder', 2, 'T2', null, AT);
  identity.run('slack', 'E2', 'U9', 'Bo Builder', 2, 'T9', 1, '2026-11-21T00:00:00.000Z');
  // Cy opened a thread in the inbox; Dee is on Teams only; Sam is a customer.
  identity.run('slack', 'E1', 'U3', 'Cy Reader', 3, 'T1', null, AT);
  identity.run('teams', 'TEN', 'aad-4', 'Dee Teams', 4, null, null, AT);
  identity.run('slack', 'E1', 'U5', 'Sam Customer', 5, 'T1', null, AT);
  DB.sqlite.exec(`INSERT INTO watermarks (person, thread, read_at, via, updated_at)
    VALUES (3, 't:1', '${AT}', 'open', '${AT}'), (2, 't:1', '${AT}', 'post', '${AT}')`);
  return { DB, STAFF_DOMAINS: 'staff.example' };
}

const ada = { ...ADA, teams: [{ slug: 'edge', role: 'member' }] };

describe('invitations to the inbox', () => {
  it('opens a DM with a Slack user, in a workspace where it has one', () => {
    assert.equal(slackDm('U2', 'T1'), 'https://slack.com/app_redirect?channel=U2&team=T1');
    // An Enterprise Grid org's id is no workspace: Slack picks one.
    assert.equal(slackDm('W2', 'E1'), 'https://slack.com/app_redirect?channel=W2');
    assert.equal(slackDm('B2', 'T1'), null);
    assert.equal(slackDm('U2"><x', 'T1'), null);
  });

  it('is for Adobe\'s people who do not use the inbox, not for the viewer, nor while viewing as someone', async () => {
    const env = seed();
    const all = await invitable(env, ada, [1, 2, 3, 4, 5]);
    // Bo, in the org Ada is in too, in her workspace; a post is no use of the inbox. Ada is the
    // viewer, Cy opened a thread, Dee has no Slack account and Sam is a customer.
    assert.deepEqual([...all], [[2, { slack: 'https://slack.com/app_redirect?channel=U2&team=T1' }]]);
    assert.equal((await invitable(env, { ...ada, readonly: true }, [2])).size, 0);
    // Anything the inbox keeps of someone is their use of it.
    const uses = [
      `INSERT INTO person_settings (person, settings, updated_at) VALUES (2, '{}', '${AT}')`,
      `INSERT INTO app_posts (source, tenant, channel_id, id, thread, person, at) VALUES ('slack', 'E1', 'C1', '1', 't:1', 2, '${AT}')`,
      `INSERT INTO user_tokens (person, platform, user_id, access_token, updated_at) VALUES (2, 'slack', 'U2', 'x', '${AT}')`,
    ];
    const sizes = await Promise.all(uses.map((sql) => {
      const e = seed();
      e.DB.sqlite.exec(sql);
      return invitable(e, ada, [2]).then((m) => m.size);
    }));
    assert.deepEqual(sizes, [0, 0, 0]);
  });

  it('opens in an org of the viewer\'s, else the newest member account\'s workspace', async () => {
    const env = seed();
    // Someone in neither org: Bo's member account before his newer guest one, in his workspace.
    const out = await invitable(env, { id: 99, email: 'zed@staff.example' }, [2]);
    assert.equal(out.get(2).slack, 'https://slack.com/app_redirect?channel=U2&team=T2');
  });

  it('opens in the org\'s main workspace where nobody\'s is known, never in Slack\'s pick', async () => {
    const env = seed();
    // A Grid org's app sees no workspace of anyone's: the one most of the org's channels are in.
    env.DB.sqlite.exec(`UPDATE identities SET home = NULL WHERE tenant = 'E1';
      INSERT INTO channels (source, tenant, channel_id, name, group_id, fetched_at) VALUES
        ('slack', 'E1', 'C1', 'one', 'T7', '${AT}'), ('slack', 'E1', 'C2', 'two', 'T7', '${AT}'),
        ('slack', 'E1', 'C3', 'three', 'T8', '${AT}'), ('slack', 'E1', 'C4', 'org', 'E1', '${AT}'),
        ('slack', 'E2', 'C5', 'other', 'T6', '${AT}')`);
    const out = await invitable(env, ada, [2]);
    assert.equal(out.get(2).slack, 'https://slack.com/app_redirect?channel=U2&team=T7');
  });

  it('is on both of their cards, and leaves no mail address', async () => {
    const env = seed();
    const card = await personCard(env, ada, 2);
    assert.deepEqual(card.invite, { slack: 'https://slack.com/app_redirect?channel=U2&team=T1' });
    assert.equal((await personCard(env, ada, 3)).invite, undefined);
    assert.equal((await personCard(env, ada, 1)).invite, undefined);
    const team = await teamProfile(env, ada, 'edge', { now: new Date(AT) });
    assert.deepEqual(team.members.filter((m) => m.invite).map((m) => m.id), [2]);
    assert.doesNotMatch(JSON.stringify([card, team]), /@staff\.example/);
  });
});

describe('the invitation, drawn', () => {
  // eslint-disable-next-line no-new-func
  const Person = new Function('globalThis', `${SCRIPTS['person.js']}\nreturn globalThis.Person;`)({});

  it('is written for them, from what their card has', () => {
    const text = Person.inviteText({
      name: 'Bo Builder (he/him)',
      team: { slug: 'edge', name: 'Edge ops' },
      threads: 31,
      weeks: 26,
      customers: ['ACME', 'Globex', 'Initech'],
      origin: 'https://inbox.example',
    });
    assert.equal(text, 'Hi Bo! You have been in 31 Edge ops threads over the last 6 months, the most with ACME and Globex. They are all in Enterprise Support too, the inbox of our customer channels: what is waiting on us, each customer\'s history, and an agent that drafts the answers. Have a look: https://inbox.example/inbox?team=edge&tour');
    // Of no team's threads: the inbox, and its tour.
    assert.match(Person.inviteText({ name: 'Bo', origin: 'https://inbox.example' }), /^Hi Bo! Have a look at Enterprise Support, .* https:\/\/inbox\.example\/inbox\?tour$/);
  });

  it('is a link to the DM that carries the message, escaped', () => {
    const html = Person.invite({ slack: 'https://slack.com/app_redirect?channel=U2&team=T1', name: 'Bo <B>', text: 'Hi "Bo" <3' });
    assert.match(html, /^<a class="ps-invite" href="https:\/\/slack\.com\/app_redirect\?channel=U2&amp;team=T1" target="_blank" rel="noopener" data-invite="Hi &quot;Bo&quot; &lt;3"/);
    assert.match(html, /<span>Invite Bo to Enterprise Support<\/span><\/a>$/);
    const icon = Person.invite({ slack: 'https://slack.com/app_redirect?channel=U2', name: 'Bo', text: 'Hi' }, { compact: true });
    assert.match(icon, /class="ps-invite compact".*aria-label="Invite Bo to Enterprise Support"/);
    assert.doesNotMatch(icon, /<span>/);
  });
});
