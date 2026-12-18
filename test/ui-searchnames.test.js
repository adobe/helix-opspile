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
import { PAGES, SCRIPTS } from './ui.js';

/** ui/searchnames.js in Node: `SearchNames`. */
function load() {
  // eslint-disable-next-line no-new-func
  return new Function('globalThis', `${SCRIPTS['searchnames.js']}\nreturn globalThis.SearchNames;`)({});
}

// Made-up names only.
const DATA = {
  at: '2026-10-22T10:00:00.000Z',
  teams: ['edge', 'helix'],
  names: [
    {
      k: 'org', id: 'acme-corp', name: 'ACME Corporation', type: 'customer', n: 4, teams: [1],
    },
    {
      k: 'org', id: 'acmeville', name: 'Acmeville', type: 'partner', n: 40, teams: [0],
    },
    {
      k: 'channel', id: 'slack:E1:C1', name: 'acme-support', src: 'slack', org: 'acme-corp', n: 2, teams: [1],
    },
    {
      k: 'channel', id: 'slack:E1:C2', name: 'acme-old', src: 'slack', archived: 1, n: 0, teams: [1],
    },
    {
      k: 'channel', id: 'teams:T1:C3', name: 'Main', src: 'teams', group: 'globex-web', n: 1, teams: [1],
    },
    {
      k: 'channel', id: 'teams:T1:C4', name: 'Releases', src: 'teams', group: 'globex-web', n: 1, teams: [1],
    },
    {
      k: 'channel', id: 'slack:E1:C5', name: 'globex-web-group', src: 'slack', n: 1, teams: [1],
    },
    {
      k: 'person', id: '1', name: 'Zoë Ackermann', n: 9, teams: [1],
    },
    {
      k: 'account', id: 'slack:E1:U9', name: 'Cy Customer', src: 'slack', org: 'acme-corp', n: 1, teams: [0],
    },
  ],
};

describe('search names: matching', () => {
  const SearchNames = load();
  const names = SearchNames.prepare(DATA);
  const ids = (q, scope = ['helix']) => SearchNames.match(names, q, { scope }).map((n) => n.id);

  it('finds names by the start of their words, without case or accents', () => {
    assert.deepEqual(ids('zoe'), ['1']);
    assert.deepEqual(ids('ACK'), ['1']);
    assert.deepEqual(ids('acm corp'), ['acme-corp']);
    assert.deepEqual(ids('cust'), ['slack:E1:U9']);
    // And without spaces or punctuation, in the middle of it.
    assert.deepEqual(ids('acmesupp'), ['slack:E1:C1']);
    assert.deepEqual(ids('upport'), ['slack:E1:C1']);
    // A customer by its slug.
    assert.deepEqual(ids('acme corp'), ['acme-corp']);
    // Too short, or nothing.
    assert.deepEqual(ids('a'), []);
    assert.deepEqual(ids('  '), []);
    assert.deepEqual(ids('nothing like it'), []);
  });

  it('ranks its very name first, then the inbox on screen, then the busiest', () => {
    assert.deepEqual(ids('acmeville'), ['acmeville']);
    // On helix: helix's customer and channel before edge's busier partner, an archived channel
    // last.
    assert.deepEqual(ids('acme'), ['acme-corp', 'slack:E1:C1', 'acmeville', 'slack:E1:C2']);
    // On edge, edge's first.
    assert.equal(ids('acme', ['edge'])[0], 'acmeville');
    assert.equal(SearchNames.match(names, 'acme', { limit: 2 }).length, 2);
    assert.equal(SearchNames.ref(names.orgs.get('acme-corp')), 'org:acme-corp');
  });

  it('finds a Teams channel by its team, its default channel by the team alone', () => {
    // Main, which is the team itself, before a Slack channel that only starts with its name,
    // and the team's other channels after them.
    assert.deepEqual(ids('globex-web'), ['teams:T1:C3', 'slack:E1:C5', 'teams:T1:C4']);
    assert.deepEqual(ids('globex web rel'), ['teams:T1:C4']);
    assert.deepEqual(ids('globexweb'), ['teams:T1:C3', 'slack:E1:C5', 'teams:T1:C4']);
    // And by its own name, as before.
    assert.deepEqual(ids('releases'), ['teams:T1:C4']);
    assert.deepEqual(ids('main'), ['teams:T1:C3']);
  });

  it('asks for the names once, and answers the last ones while it asks again', async () => {
    const S = load();
    let asked = 0;
    const get = async (path) => {
      assert.equal(path, '/api/search/names');
      asked += 1;
      return DATA;
    };
    const first = await S.load(get, 0);
    assert.equal(first.names.length, 9);
    assert.equal(await S.load(get, 1000), first);
    assert.equal(asked, 1);
    // Ten minutes on: the last ones at once, and asked again behind them.
    assert.equal(await S.load(get, 11 * 60 * 1000), first);
    assert.equal(asked, 2);
    // None (before the Worker's first build): asked again a minute on, not ten.
    const S3 = load();
    let n = 0;
    const empty = async () => {
      n += 1;
      return n === 1 ? { teams: [], names: [] } : DATA;
    };
    assert.equal((await S3.load(empty, 0)).names.length, 0);
    await S3.load(empty, 30 * 1000);
    assert.equal(n, 1);
    await S3.load(empty, 61 * 1000);
    assert.equal(n, 2);
    // A failure is no names, not an error.
    const S2 = load();
    const offline = async () => {
      throw new Error('offline');
    };
    assert.equal(await S2.load(offline, 0), null);
  });

  it('is on the inbox page, and the search box is its combobox', () => {
    assert.match(PAGES['inbox.html'], /<script src="searchnames.js"><\/script>\n<script type="module" src="inbox.js">/);
    assert.match(SCRIPTS['inbox.js'], /<input id="q" type="search" role="combobox" aria-autocomplete="list" aria-controls="q-names"/);
    assert.match(SCRIPTS['inbox.js'], /<ul class="qnames s2-float" id="q-names" role="listbox"/);
    // Its heading stacks over the customers' sticky headings (z-index 1) and the note (2), so
    // the names that open from it are over them.
    assert.match(SCRIPTS['spectrum-inbox.css'], /#threads \.count \{[^}]*position: sticky; top: 0; z-index: 3; \}/);
  });
});
