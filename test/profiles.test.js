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
import { api as route, inbox } from '../src/api.js';
import { render } from '../src/channels.js';
import { TOOLS } from '../src/mcp-tools.js';
import {
  mentionCandidates, mentionKinds, mentionRuns, mentionedPeople, partnerOf, profiles, relationOf,
} from '../src/profiles.js';
import { indexMessage } from '../src/threads.js';
import { d1 } from './d1.js';
import { fakeBucket } from './fakes.js';

// Made-up people, domains and ids.
const env = { STAFF_DOMAINS: 'staff.example' };
const partners = new Map([['agency.example', 'Agency']]);

describe('relationOf', () => {
  it('tells staff, partners, customers and bots apart', () => {
    assert.equal(relationOf(env, { kind: 'bot' }, partners), 'bot');
    assert.equal(relationOf(env, { kind: 'person', staff: 1 }, partners), 'adobe');
    assert.equal(relationOf(env, { kind: 'person', email: 'a@staff.example' }, partners), 'adobe');
    assert.equal(relationOf(env, { kind: 'person', email: 'p@agency.example' }, partners), 'partner');
    assert.equal(relationOf(env, { kind: 'person', email: 'p@eu.agency.example' }, partners), 'partner');
    assert.equal(relationOf(env, { kind: 'person', email: 'c@acme.example' }, partners), 'customer');
    assert.equal(relationOf(env, { kind: 'person', email: null }, partners), 'customer');
  });

  it('matches partner domains and their subdomains only', () => {
    assert.deepEqual(partnerOf('eu.agency.example', partners), { domain: 'agency.example', name: 'Agency', org: null });
    assert.equal(partnerOf('notagency.example', partners), null);
    assert.equal(partnerOf('example', partners), null);
    assert.equal(partnerOf(null, partners), null);
  });

  it('stops at a domain that is not a partner\'s, and gives a partner org', () => {
    const found = new Map([
      ['agency.example', { name: 'Agency', org: 'agency' }],
      ['eu.agency.example', null],
      ['dev.eu.agency.example', { name: 'Agency Dev', org: null }],
    ]);
    assert.deepEqual(partnerOf('agency.example', found), { domain: 'agency.example', name: 'Agency', org: 'agency' });
    assert.equal(partnerOf('eu.agency.example', found), null);
    assert.equal(partnerOf('mail.eu.agency.example', found), null);
    assert.deepEqual(partnerOf('dev.eu.agency.example', found), { domain: 'dev.eu.agency.example', name: 'Agency Dev', org: null });
    assert.equal(relationOf(env, { kind: 'person', email: 'p@eu.agency.example' }, found), 'customer');
  });
});

describe('profiles', () => {
  const fresh = () => {
    const DB = d1({
      teams: [{ slug: 'helix', name: 'Helix' }],
      people: [{
        id: 1, email: 'a@staff.example', name: 'Ada', staff: 1, teams: ['helix'],
      }],
    });
    DB.sqlite.exec(`INSERT INTO partner_domains (domain, name) VALUES ('agency.example', 'Agency');
      INSERT INTO identities (source, tenant, user_id, kind, name, email, person, fetched_at, avatar,
        title, company) VALUES
      ('slack', 'E1', 'U1', 'person', 'ada', 'a@staff.example', 1, '2026-10-21', 'https://img/1', 'SRE', NULL),
      ('slack', 'E1', 'U2', 'person', 'Pat', 'pat@agency.example', NULL, '2026-10-21', '', NULL, NULL),
      ('teams', 'T1', 'g-3', 'person', 'Cy', 'cy@acme.example', NULL, '2026-10-21', '', 'CTO', 'Acme'),
      ('slack', 'E1', 'B1', 'bot', 'Alerts', NULL, NULL, '2026-10-21', '', NULL, NULL)`);
    return DB;
  };

  it('builds a card per identity without emails', async () => {
    const DB = fresh();
    DB.sqlite.exec(`INSERT INTO teams (slug, name) VALUES ('ops', 'A team');
      INSERT INTO team_members (person, team) VALUES (1, 'ops')`);
    const cards = await profiles({ ...env, DB }, [
      'slack:E1:U1', 'slack:E1:U2', 'teams:T1:g-3', 'slack:E1:B1', 'slack:E1:U9', null, 'slack:E1:U1',
    ]);
    assert.deepEqual(Object.keys(cards).sort(), ['slack:E1:B1', 'slack:E1:U1', 'slack:E1:U2', 'teams:T1:g-3']);
    assert.deepEqual(cards['slack:E1:U1'], {
      name: 'Ada',
      avatar: 'https://img/1',
      platform: 'slack',
      kind: 'person',
      title: 'SRE',
      company: null,
      domain: 'staff.example',
      relation: 'adobe',
      partner: null,
      customer: null,
      teams: ['A team', 'Helix'],
    });
    assert.deepEqual(cards['slack:E1:U2'].teams, []);
    assert.equal(cards['slack:E1:U2'].relation, 'partner');
    assert.equal(cards['slack:E1:U2'].partner, 'Agency');
    assert.equal(cards['teams:T1:g-3'].relation, 'customer');
    assert.equal(cards['teams:T1:g-3'].company, 'Acme');
    assert.equal(cards['slack:E1:B1'].relation, 'bot');
    assert.ok(!JSON.stringify(cards).includes('@'));
    assert.deepEqual(await profiles({ ...env, DB }, []), {});
  });

  it('has a person\'s full mail address only when asked, as /api/thread asks for staff', async () => {
    const DB = fresh();
    const keys = ['slack:E1:U1', 'slack:E1:U2', 'teams:T1:g-3', 'slack:E1:B1'];
    const cards = await profiles({ ...env, DB }, keys, null, { emails: true });
    assert.equal(cards['slack:E1:U1'].email, 'a@staff.example');
    assert.equal(cards['slack:E1:U2'].email, 'pat@agency.example');
    assert.equal(cards['teams:T1:g-3'].email, 'cy@acme.example');
    assert.equal(cards['teams:T1:g-3'].domain, 'acme.example');
    // A bot has none, and without `emails` nobody has one.
    assert.ok(!('email' in cards['slack:E1:B1']));
    assert.ok(!JSON.stringify(await profiles({ ...env, DB }, keys)).includes('@'));
    // The thread asks for them for a staff viewer only; the inbox list never does.
    const api = readFileSync(new URL('../src/api.js', import.meta.url), 'utf8');
    assert.match(api, /\.\.\.Object\.values\(mentionKeys\),\n {4}\], null, \{ emails: Boolean\(me\.staff\) \}\)\),/);
    assert.equal(api.match(/emails: /g).length, 1);
  });

  it('comes with the inbox, keyed from the avatar stack', async () => {
    const DB = fresh();
    const base = {
      source: 'slack', tenant: 'E1', channelId: 'C1', org: 'acme', team: 'helix', kind: 'channel', counted: true, path: 'p/',
    };
    await indexMessage(DB, {
      ...base, rootId: '1', id: '1', thread: 't1', at: '2026-10-21T10:00:00Z', title: 'one', authorKey: 'slack:E1:U2', author: 'Pat',
    });
    await indexMessage(DB, {
      ...base, rootId: '1', id: '2', thread: 't1', at: '2026-10-21T10:05:00Z', authorKey: 'slack:E1:U1', author: 'Ada', person: 1, staff: true,
    });
    const { threads, profiles: cards } = await inbox({ ...env, DB }, { id: 1 }, 'helix');
    assert.deepEqual(threads[0].participants.map((p) => p.key), ['slack:E1:U2', 'slack:E1:U1']);
    assert.deepEqual(Object.keys(cards).sort(), ['slack:E1:U1', 'slack:E1:U2']);
    assert.equal(cards['slack:E1:U2'].relation, 'partner');
  });

  it('tells who the names a thread mentions are', async () => {
    const DB = fresh();
    DB.sqlite.exec(`INSERT INTO identities (source, tenant, user_id, kind, name, email, person,
        fetched_at) VALUES
      ('slack', 'E1', 'U3', 'person', 'Cy Young', 'cy@acme.example', NULL, '2026-10-21'),
      ('slack', 'E1', 'U4', 'person', 'Dee Same', 'dee@acme.example', NULL, '2026-10-21'),
      ('slack', 'E1', 'U5', 'person', 'Dee Same', 'dee@staff.example', NULL, '2026-10-21'),
      ('teams', 'T9', 'g-9', 'person', 'Eve Elsewhere', 'eve@acme.example', NULL, '2026-10-21')`);
    const kinds = await mentionKinds({ ...env, DB }, { source: 'slack', tenant: 'E1', threads: ['t1'] }, [
      '@Ada can you look? cc @Pat, @Cy Young and @Alerts',
      '@Dee Same and @Eve Elsewhere and @Young, Cy `@nobody`',
    ]);
    assert.deepEqual(kinds, {
      Ada: 'adobe', Pat: 'partner', 'Cy Young': 'customer', Alerts: 'bot',
    });
    assert.deepEqual(await mentionKinds({ ...env, DB }, { source: 'slack', tenant: 'E1' }, ['no one']), {});
  });

  it('finds the accounts of the names a thread mentions', async () => {
    const DB = fresh();
    DB.sqlite.exec(`INSERT INTO identities (source, tenant, user_id, kind, name, email, person,
        fetched_at) VALUES
      ('slack', 'E1', 'U3', 'person', 'Cy Young', 'cy@acme.example', NULL, '2026-10-21'),
      ('slack', 'E1', 'U4', 'person', 'Dee Same', 'dee@acme.example', NULL, '2026-10-21'),
      ('slack', 'E1', 'U5', 'person', 'Dee Same', 'dee@staff.example', NULL, '2026-10-21'),
      ('teams', 'T9', 'g-9', 'person', 'Eve Elsewhere', 'eve@acme.example', NULL, '2026-10-21')`);
    const { kinds, keys } = await mentionedPeople({ ...env, DB }, {
      source: 'slack', tenant: 'E1', threads: ['t1'],
    }, ['@Ada and @Alerts: cc @Cy Young, @Dee Same and @Eve Elsewhere']);
    assert.equal(kinds['Cy Young'], 'customer');
    // Ada by her name as a person, at her account here; two people go by Dee Same; Eve has no
    // account in this workspace.
    assert.deepEqual(keys, { Ada: 'slack:E1:U1', Alerts: 'slack:E1:B1', 'Cy Young': 'slack:E1:U3' });
  });

  it('finds the names after each @', () => {
    assert.deepEqual(mentionCandidates(['hi @Ada Lovelace, see', 'a@b.example @Young, Cy.']), [
      'Ada', 'Ada Lovelace', 'Ada Lovelace, see', 'see Ada Lovelace', 'Young', 'Young, Cy', 'Cy Young',
    ]);
  });

  it('keeps the names of each @ together, with how many words they take', () => {
    assert.deepEqual(mentionRuns(['@Ada Lovelace and @Bo.']), [
      [{ name: 'Ada', words: 1 }, { name: 'Ada Lovelace', words: 2 },
        { name: 'Ada Lovelace and', words: 3 }],
      [{ name: 'Bo', words: 1 }],
    ]);
  });

  it('takes names that are not all letters, without what follows them', () => {
    // A company after a dash, pronouns in brackets, a curly apostrophe, accents as combining marks.
    const names = mentionCandidates([
      '@Cy Young - Acme one small fix', 'hi (@Di Duck (she/her)).', '**@Ed O\u2019Hare**',
      '[@Fe\u0301lix Nu\u0301n\u0303ez](https://x.example) @Gil @Hal Ho',
    ]);
    for (const name of ['Cy Young - Acme', 'Di Duck (she/her)', 'Ed O\u2019Hare',
      'Fe\u0301lix Nu\u0301n\u0303ez', 'Gil', 'Hal Ho']) {
      assert.ok(names.includes(name), name);
    }
    // Neither an email nor markdown around a name is part of it.
    assert.ok(!names.some((n) => /[*[\]]|\)\)|@/.test(n)), names.join(' | '));
  });
});

describe('mail addresses on the cards, through the API', () => {
  // Ada is staff on a team; Vi signed in from a sign-in domain that is not Adobe's, on no team,
  // and posted in the channel, so the thread is in her personal view.
  const ADA = {
    id: 1, email: 'a@staff.example', name: 'Ada', staff: 1, teams: [{ slug: 'helix' }],
  };
  const VI = {
    id: 2, email: 'vi@guest.example', name: 'Vi', teams: [],
  };
  const OPEN = { ...env, SIGNIN_DOMAINS: 'staff.example,guest.example' };
  const ADDRESSES = ['a@staff.example', 'pat@agency.example', 'cy@acme.example', 'vi@guest.example',
    'dee@acme.example', 'eli@acme.example', 'eli.old@acme.example', 'gus@acme.example'];

  async function fresh() {
    const DB = d1({
      teams: [{ slug: 'helix', name: 'Helix' }],
      people: [
        {
          id: 1, email: 'a@staff.example', name: 'Ada', staff: 1, teams: ['helix'],
        },
        { id: 2, email: 'vi@guest.example', name: 'Vi' },
        { id: 3, email: 'dee@acme.example', name: 'Dee' },
        { id: 4, email: 'eli@acme.example', name: 'Eli' },
        { id: 5, email: null, name: 'Fay' },
        { id: 6, email: null, name: 'Gus' },
      ],
    });
    DB.sqlite.exec(`INSERT INTO identities (source, tenant, user_id, kind, name, email, person,
        fetched_at, avatar) VALUES
      ('slack', 'E1', 'U1', 'person', 'ada', 'a@staff.example', 1, '2026-10-21', ''),
      ('slack', 'E1', 'U2', 'person', 'Pat', 'pat@agency.example', NULL, '2026-10-21', ''),
      ('slack', 'E1', 'U3', 'person', 'Cy', 'cy@acme.example', NULL, '2026-10-21', ''),
      ('slack', 'E1', 'U4', 'person', 'Vi', 'vi@guest.example', 2, '2026-10-21', ''),
      ('slack', 'E1', 'B1', 'bot', 'Alerts', NULL, NULL, '2026-10-21', ''),
      -- No address of its own; its person has one.
      ('slack', 'E1', 'U5', 'person', 'Dee', NULL, 3, '2026-10-21', ''),
      -- An old address; its person has another.
      ('slack', 'E1', 'U6', 'person', 'Eli', 'eli.old@acme.example', 4, '2026-10-21', ''),
      -- Neither has one.
      ('slack', 'E1', 'U7', 'person', 'Fay', NULL, 5, '2026-10-21', ''),
      -- Only the account has one.
      ('slack', 'E1', 'U8', 'person', 'Gus', 'gus@acme.example', 6, '2026-10-21', '')`);
    const CHANNELS = fakeBucket();
    const posts = [['U2', 'Pat', null], ['U1', 'Ada', 1], ['U3', 'Cy', null], ['U4', 'Vi', 2],
      ['B1', 'Alerts', null], ['U5', 'Dee', 3], ['U6', 'Eli', 4], ['U7', 'Fay', 5],
      ['U8', 'Gus', 6]];
    for (const [i, [user, author, person]] of posts.entries()) {
      const at = `2026-10-21T10:0${i}:00Z`;
      // eslint-disable-next-line no-await-in-loop
      await indexMessage(DB, {
        source: 'slack',
        tenant: 'E1',
        channelId: 'C1',
        org: 'acme',
        team: 'helix',
        kind: 'channel',
        counted: true,
        path: 't1/',
        rootId: '1',
        id: String(i + 1),
        thread: 't1',
        at,
        title: 'one',
        authorKey: `slack:E1:${user}`,
        author,
        person,
        staff: person === 1,
      });
      // eslint-disable-next-line no-await-in-loop
      await CHANNELS.put(`t1/${i + 1}.md`, render({
        source: 'slack', thread: 't1', id: String(i + 1), at, author: { kind: 'person', name: author },
      }, `message ${i + 1}`));
    }
    return { ...OPEN, DB, CHANNELS };
  }
  const call = async (e, me, path) => {
    const url = new URL(`https://opspile.test${path}`);
    const res = await route(new Request(url), e, url, { viewer: me });
    return { status: res.status, body: await res.json() };
  };
  /** Whether `cards` name none of the addresses. */
  const none = (cards) => {
    assert.ok(Object.keys(cards).length > 0);
    for (const card of Object.values(cards)) {
      assert.ok(!('email' in card), JSON.stringify(card));
    }
    const said = JSON.stringify(cards);
    for (const address of ADDRESSES) {
      assert.ok(!said.includes(address), address);
    }
  };

  it('come with a thread to a staff viewer, and never with the list', async () => {
    const e = await fresh();
    const opened = await call(e, ADA, '/api/thread?thread=t1');
    assert.equal(opened.status, 200);
    const cards = opened.body.profiles;
    assert.deepEqual(['U1', 'U2', 'U3', 'U4'].map((u) => cards[`slack:E1:${u}`].email), [
      'a@staff.example', 'pat@agency.example', 'cy@acme.example', 'vi@guest.example',
    ]);
    assert.ok(!('email' in cards['slack:E1:B1']));
    // Staff on no team too, in the thread of their personal view.
    const solo = await call(e, { ...ADA, teams: [] }, '/api/thread?thread=t1');
    assert.equal(solo.body.profiles['slack:E1:U3'].email, 'cy@acme.example');
    // The list's cards, every row's, have the mail domain only, also for staff.
    const listed = await call(e, ADA, '/api/inbox?team=helix');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.profiles['slack:E1:U3'].domain, 'acme.example');
    none(listed.body.profiles);
    none((await call(e, ADA, '/api/search?team=helix&in=org:acme&q=acme')).body.profiles);
  });

  it('are the person\'s address, else the account\'s own', async () => {
    const e = await fresh();
    const { body } = await call(e, ADA, '/api/thread?thread=t1');
    const card = (u) => body.profiles[`slack:E1:${u}`];
    // An account with no address whose person has one: the person's.
    assert.equal(card('U5').email, 'dee@acme.example');
    assert.equal(card('U5').domain, null);
    // An account with an address of its own, and a person with another: the person's. The mail
    // domain, and who they are to us, stay the account's.
    assert.equal(card('U6').email, 'eli@acme.example');
    assert.equal(card('U6').domain, 'acme.example');
    // A person with none: the account's.
    assert.equal(card('U8').email, 'gus@acme.example');
    // Neither has one: no address, the domain as before.
    assert.ok(!('email' in card('U7')), JSON.stringify(card('U7')));
    assert.equal(card('U7').domain, null);
    // The list still carries none of them.
    none((await call(e, ADA, '/api/inbox?team=helix')).body.profiles);
  });

  it('never come to a viewer who is not staff', async () => {
    const e = await fresh();
    const listed = await call(e, VI, '/api/inbox?view=personal');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.threads.map((t) => t.thread), ['t1']);
    none(listed.body.profiles);
    const opened = await call(e, VI, '/api/thread?thread=t1');
    assert.equal(opened.status, 200);
    none(opened.body.profiles);
    none((await call(e, VI, '/api/search?view=personal&in=org:acme&q=acme')).body.profiles);
  });

  it('are in nothing the MCP tools return, also to staff', async () => {
    const e = await fresh();
    const tool = (name) => TOOLS.find((t) => t.name === name);
    const listed = await tool('list_threads').run(e, ADA, {});
    const opened = await tool('get_thread').run(e, ADA, { thread: 't1' });
    assert.ok(opened.data, JSON.stringify(opened));
    const said = JSON.stringify([listed, opened]);
    assert.doesNotMatch(said, /"profiles"|"email"/);
    for (const address of ADDRESSES) {
      assert.ok(!said.includes(address), address);
    }
  });
});
