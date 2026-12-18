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

/*
 * The pages' addresses (src/address.js): what a page shows in the path, from the largest to the
 * smallest, what narrows it in the query, what is open on it in the fragment; and the addresses
 * from before, which the Workers redirect. Made-up teams, customers and keys only.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  adminHref, experimentsHref, fragment, hasFilters, inboxHref, legacy, legacyAdmin, legacyInbox,
  legacyPortal, legacyPortalAdmin, legacyTopics, pageOf, portalAdminHref, portalHref, query,
  readAdmin, readExperiments, readInbox, readPortal, readPortalAdmin, readTopics, repoHref,
  RESERVED_TEAMS, route, threadHref, topicsHref,
} from '../src/address.js';

const KEYS = {
  slack: 'slack:E1:C1:1712345678.123456',
  teams: 'teams:T1:G1:19:c0ffee@thread.tacv2:1712345678901',
  discord: 'discord:111:222:333',
  portal: 'portal:acme.example:ch1:m1',
  request: 'request:member:12',
};
/** What a read says, without its query and fragment objects. */
const where = (read) => read && Object.fromEntries(Object.entries(read)
  .filter(([k]) => !['query', 'hash'].includes(k)));

describe('the inbox\'s addresses', () => {
  it('say whose inbox, then the open thread\'s platform, customer and the rest of its key', () => {
    assert.equal(inboxHref(), '/inbox/@me');
    assert.equal(inboxHref({ team: 'edge' }), '/inbox/@edge');
    assert.equal(inboxHref({ team: 'edge', thread: KEYS.slack, org: 'acme' }), '/inbox/@edge/slack/acme/E1:C1:1712345678.123456');
    // Teams' channel ids keep their colons and their @; a customer not known yet is `-`.
    assert.equal(inboxHref({ thread: KEYS.teams }), '/inbox/@me/teams/-/T1:G1:19:c0ffee@thread.tacv2:1712345678901');
    assert.equal(inboxHref({ team: 'admin', thread: KEYS.request }), '/inbox/@admin/request/-/member:12');
    // What a segment cannot hold is encoded.
    assert.equal(inboxHref({ thread: 'request:channel:a/b c' }), '/inbox/@me/request/-/channel:a%2Fb%20c');
  });

  it('are your view at @me, a team\'s at @<team>, and no team is me', () => {
    assert.deepEqual(RESERVED_TEAMS, ['me']);
    assert.equal(readInbox('/inbox/@me').team, null);
    assert.equal(readInbox('/inbox/@edge').team, 'edge');
    // An @ the browser encoded is read as one.
    assert.equal(readInbox('/inbox/%40edge/slack/-/E1:C1:1.1').team, 'edge');
    // /inbox alone is your view; nothing else under /inbox without an @ is an inbox.
    assert.equal(readInbox('/inbox').team, null);
    for (const url of ['/inbox/edge', '/inbox/@', '/inbox/me', '/inbox/admin', '/inbox/cogs']) {
      assert.equal(readInbox(url), null, url);
    }
  });

  it('read back what they say, for a thread of every platform', () => {
    for (const [platform, thread] of Object.entries(KEYS)) {
      for (const team of [null, 'edge']) {
        for (const org of [null, 'acme']) {
          const read = readInbox(inboxHref({ team, thread, org }));
          assert.deepEqual(where(read), {
            team, platform, org, thread,
          }, `${team} ${thread} ${org}`);
        }
      }
    }
    assert.equal(readInbox('/inbox/@me/request/-/channel:a%2Fb%20c').thread, 'request:channel:a/b c');
    // A key of no platform it knows is the key as it is.
    assert.equal(readInbox(inboxHref({ thread: 'x' })).thread, 'x');
    assert.equal(inboxHref({ thread: 'x' }), '/inbox/@me/-/-/x');
  });

  it('put the filters, the search and whom you view as in the query, what is open in the fragment', () => {
    const href = inboxHref({
      team: 'edge',
      query: [['f.type', 'conversation|alert'], ['not.customer', 'globex'], ['q', 'a b+c'], ['in', 'org:acme'], ['as', '7']],
      hash: { m: '1712345678.2', at: '1712345600.1', compose: '' },
    });
    assert.equal(href, '/inbox/@edge?f.type=conversation|alert&not.customer=globex&q=a%20b%2Bc&in=org:acme&as=7#m=1712345678.2&at=1712345600.1&compose');
    const read = readInbox(href);
    assert.deepEqual([...read.query], [['f.type', 'conversation|alert'], ['not.customer', 'globex'], ['q', 'a b+c'], ['in', 'org:acme'], ['as', '7']]);
    assert.deepEqual([read.hash.get('m'), read.hash.get('at'), read.hash.has('compose'), read.hash.has('tour')], ['1712345678.2', '1712345600.1', true, false]);
    assert.equal(query({
      a: null, b: false, c: true, d: '',
    }), '?c=1&d=');
    assert.equal(query([]), '');
    assert.equal(fragment({ tour: true }), '#tour');
  });

  it('link a thread at a message, of any origin', () => {
    assert.equal(threadHref({
      team: 'edge', thread: KEYS.slack, org: 'acme', message: '1712345678.2', origin: 'https://inbox.example',
    }), 'https://inbox.example/inbox/@edge/slack/acme/E1:C1:1712345678.123456#m=1712345678.2');
    assert.equal(threadHref({ thread: KEYS.discord }), '/inbox/@me/discord/-/111:222:333');
  });

  it('read a view cut short of its thread as its platform and customer', () => {
    assert.deepEqual(where(readInbox('/inbox/@me/slack/acme')), {
      team: null, platform: 'slack', org: 'acme', thread: null,
    });
    assert.deepEqual(where(readInbox('/inbox/@edge/teams/')), {
      team: 'edge', platform: 'teams', org: null, thread: null,
    });
    assert.deepEqual(where(readInbox('/inbox/')), {
      team: null, platform: null, org: null, thread: null,
    });
    // No inbox's.
    for (const url of ['/inbox/team', '/inbox/edge', '/inbox/admin/teams/edge', '/inbox/topics', '/inbox/highlight.js', '/api/inbox']) {
      assert.equal(readInbox(url), null, url);
    }
  });

  it('has Personal\'s pick, For you or Needs a hand, in the query, and counts it as a filter', () => {
    const hand = inboxHref({ query: [['f.type', 'conversation'], ['hand', '1']] });
    assert.equal(hand, '/inbox/@me?f.type=conversation&hand=1');
    const q = readInbox(hand).query;
    assert.equal(q.get('hand'), '1');
    assert.equal(hasFilters(q), true);
    assert.equal(hasFilters(readInbox('/inbox/@me?hand=1').query), true);
    assert.equal(hasFilters(readInbox('/inbox/@me?mentions=1').query), true);
    assert.equal(hasFilters(readInbox('/inbox/@me?unread=1').query), false);
  });

  it('send every address from before where it goes now, with its origin', () => {
    const cases = [
      ['/inbox?view=personal', '/inbox/@me'],
      ['/inbox?sort=recent&team=edge', '/inbox/@me'],
      ['/inbox?team=edge&view=personal&t=x', '/inbox/@me/-/-/x'],
      ['/inbox?team=edge', '/inbox/@edge'],
      ['/inbox?team=edge&filters=1', '/inbox/@edge?filters=none'],
      ['/inbox?team=edge&filters=1&f.type=conversation&not.platform=Teams&unread=1',
        '/inbox/@edge?f.type=conversation&not.platform=Teams&unread=1'],
      ['/inbox?view=personal&filters=1&mentions=1', '/inbox/@me?mentions=1'],
      [`/inbox?team=edge&t=${encodeURIComponent(KEYS.slack)}&m=1.2`, '/inbox/@edge/slack/-/E1:C1:1712345678.123456#m=1.2'],
      [`/inbox?t=${encodeURIComponent(KEYS.teams)}`, '/inbox/@me/teams/-/T1:G1:19:c0ffee@thread.tacv2:1712345678901'],
      ['/inbox?thread=slack:E1:C1:1.1', '/inbox/@me/slack/-/E1:C1:1.1'],
      ['/inbox?team=edge&compose=1', '/inbox/@edge#compose'],
      ['/inbox?tour', '/inbox/@me#tour'],
      ['/inbox?notify=help', '/inbox/@me#notify=help'],
      ['/inbox?q=purge&in=org:acme&as=7&connected=slack', '/inbox/@me?q=purge&in=org:acme&as=7&connected=slack'],
    ];
    for (const [before, now] of cases) {
      assert.equal(legacyInbox(before), now, before);
      assert.equal(legacyInbox(`https://inbox.example${before}`), `https://inbox.example${now}`, before);
    }
    // An address of now, the bare one too, is not one from before.
    for (const url of ['/inbox', '/inbox/', '/inbox/@me?t=x', '/inbox/@edge?team=x', '/inbox/admin/teams']) {
      assert.equal(legacyInbox(url), null, url);
    }
    // Read as where they go.
    const read = readInbox(`/inbox?team=edge&t=${encodeURIComponent(KEYS.slack)}&m=1.2&filters=1&f.customer=acme`);
    assert.deepEqual([read.team, read.thread, read.hash.get('m'), read.query.get('f.customer')], ['edge', KEYS.slack, '1.2', 'acme']);
  });
});

describe('the addresses of Teams and Customers', () => {
  it('say what is picked, the section of its page and the file open there', () => {
    const cases = [
      [{ tab: 'teams' }, '/inbox/admin/teams'],
      [{ tab: 'orgs' }, '/inbox/admin/customers'],
      [{ tab: 'teams', sel: 'edge' }, '/inbox/admin/teams/edge'],
      [{ tab: 'teams', sel: 'edge', section: 'manage' }, '/inbox/admin/teams/edge/manage'],
      [{ tab: 'orgs', sel: 'acme', section: 'agents' }, '/inbox/admin/customers/acme/agents'],
      [{ tab: 'teams', sel: 'edge', section: 'kb' }, '/inbox/admin/teams/edge/kb'],
      [{
        tab: 'teams', sel: 'edge', section: 'kb', path: 'contacts/ada lovelace.md',
      }, '/inbox/admin/teams/edge/kb/contacts/ada%20lovelace.md'],
      [{ tab: 'orgs', sel: 'review:' }, '/inbox/admin/customers/_review'],
      [{ tab: 'orgs', sel: 'review:duplicates' }, '/inbox/admin/customers/_review/duplicates'],
      [{ tab: 'orgs', sel: 'pair:acme:globex' }, '/inbox/admin/customers/_review/duplicates/acme/globex'],
      [{ tab: 'orgs', sel: 'partner:acme:agency' }, '/inbox/admin/customers/_review/partners/acme/agency'],
      [{ tab: 'teams', sel: 'group:aem-' }, '/inbox/admin/teams/_review/suggested/aem-'],
    ];
    for (const [asked, href] of cases) {
      assert.equal(adminHref(asked), href, JSON.stringify(asked));
      const read = readAdmin(href);
      assert.deepEqual(where(read), {
        tab: asked.tab,
        sel: asked.sel || null,
        section: asked.section || null,
        path: asked.path || null,
      }, href);
    }
    // The overview has no section of its own; a file only in the knowledge base.
    assert.equal(adminHref({ tab: 'teams', sel: 'edge', section: 'overview' }), '/inbox/admin/teams/edge');
    assert.equal(adminHref({
      tab: 'teams', sel: 'edge', section: 'mcp', path: 'a.md',
    }), '/inbox/admin/teams/edge/mcp');
    // A flash of the page in the query, the channel the agents open at in the fragment.
    assert.equal(adminHref({
      tab: 'teams', sel: 'edge', section: 'agents', query: { mcp_connected: '3' }, hash: { channel: 'C1' },
    }), '/inbox/admin/teams/edge/agents?mcp_connected=3#channel=C1');
    assert.equal(readAdmin('/inbox/admin/teams/edge/agents#channel=C1').hash.get('channel'), 'C1');
    assert.equal(readAdmin('/inbox/@edge'), null);
    // /inbox/admin alone is Teams, as it was.
    assert.deepEqual(where(readAdmin('/inbox/admin')), {
      tab: 'teams', sel: null, section: null, path: null,
    });
    assert.equal(readAdmin('/inbox/admin/elsewhere'), null);
  });

  it('open a knowledge base by its name', () => {
    assert.equal(repoHref('kb-team-edge', { section: 'kb', path: 'a.md' }), '/inbox/admin/teams/edge/kb/a.md');
    assert.equal(repoHref('kb-org-acme', { section: 'mcp', query: { mcp_error: 'no' } }), '/inbox/admin/customers/acme/mcp?mcp_error=no');
    assert.equal(repoHref(null, { section: 'mcp', query: { mcp_global_connected: 'x' } }), '/inbox/admin/teams?mcp_global_connected=x');
  });

  it('send every address from before where it goes now', () => {
    const cases = [
      ['/inbox/admin?tab=teams', '/inbox/admin/teams'],
      ['/inbox/admin?tab=orgs', '/inbox/admin/customers'],
      ['/inbox/admin?tab=teams&team=edge', '/inbox/admin/teams/edge'],
      ['/inbox/admin?tab=teams&team=edge&view=manage', '/inbox/admin/teams/edge/manage'],
      ['/inbox/admin?tab=teams&team=edge&view=vendors', '/inbox/admin/teams/edge/vendors'],
      ['/inbox/admin?tab=orgs&org=acme&view=vendors', '/inbox/admin/customers/acme'],
      ['/inbox/admin?tab=teams&team=edge&view=kb&path=a/b.md', '/inbox/admin/teams/edge/kb/a/b.md'],
      ['/inbox/admin?tab=teams&team=edge&view=file&path=a.md', '/inbox/admin/teams/edge/kb/a.md'],
      ['/inbox/admin?tab=teams&team=edge&view=agents&channel=C1', '/inbox/admin/teams/edge/agents#channel=C1'],
      ['/inbox/admin?tab=orgs&org=pair:acme:globex', '/inbox/admin/customers/_review/duplicates/acme/globex'],
      ['/inbox/admin?tab=orgs&org=partner:acme:agency', '/inbox/admin/customers/_review/partners/acme/agency'],
      ['/inbox/admin?tab=teams&team=group:aem-', '/inbox/admin/teams/_review/suggested/aem-'],
      ['/inbox/admin?tab=teams&view=review', '/inbox/admin/teams/_review'],
      ['/inbox/admin?tab=orgs&view=duplicates', '/inbox/admin/customers/_review/duplicates'],
      ['/inbox/admin?tab=teams&team=_unassigned', '/inbox/admin/teams/_review/unassigned'],
      ['/inbox/admin?tab=orgs&org=domains:', '/inbox/admin/customers/_review/domains'],
      ['/inbox/admin?repo=kb-team-edge&view=mcp&mcp_connected=3', '/inbox/admin/teams/edge/mcp?mcp_connected=3'],
      ['/inbox/admin?view=mcp&mcp_global_connected=x', '/inbox/admin/teams?mcp_global_connected=x'],
      // The knowledge-base editor that was: a knowledge base, or the customer on screen.
      ['/inbox/kb', '/inbox/admin/teams'],
      ['/inbox/kb?repo=kb-org-acme&path=stack.md', '/inbox/admin/customers/acme/kb/stack.md'],
      ['/inbox/kb?org=acme&team=edge', '/inbox/admin/customers/acme'],
      ['/inbox/kb?github=installed', '/inbox/admin/teams?github=installed'],
      // Requests, threads of the admin team's inbox now.
      ['/inbox/admin?tab=requests', '/inbox/@admin'],
      ['/inbox/admin?tab=requests&request=42', '/inbox/@admin/request/-/channel:42'],
      ['/inbox/admin?tab=requests&request=member:7', '/inbox/@admin/request/-/member:7'],
      ['/inbox/admin?tab=requests&request=orgmerge:3', '/inbox/@admin/request/-/merge:3'],
    ];
    for (const [before, now] of cases) {
      assert.equal(legacyAdmin(before), now, before);
    }
    // Addresses of now: /inbox/admin alone, and with a query of its own, too.
    for (const url of ['/inbox/admin', '/inbox/admin?github=installed', '/inbox/admin/teams/edge', '/inbox/admin/teams?tab=orgs']) {
      assert.equal(legacyAdmin(url), null, url);
    }
    assert.deepEqual(where(readAdmin('/inbox/admin?tab=orgs&org=acme&view=manage')), {
      tab: 'orgs', sel: 'acme', section: 'manage', path: null,
    });
  });
});

describe('the addresses of Topics', () => {
  it('say the node picked in the path, the groups opened in the fragment', () => {
    const href = topicsHref({ sel: 'product:tech:fastly/cdn', query: [['team', 'edge'], ['tq', '']], hash: [['open', 'g1'], ['open', 'g2']] });
    assert.equal(href, '/inbox/topics/product:tech:fastly%2Fcdn?team=edge&tq=#open=g1&open=g2');
    const read = readTopics(href);
    assert.equal(read.sel, 'product:tech:fastly/cdn');
    assert.deepEqual([read.query.get('team'), read.query.get('tq'), read.hash.getAll('open')], ['edge', '', ['g1', 'g2']]);
    assert.equal(topicsHref(), '/inbox/topics');
    assert.equal(readTopics('/inbox/topics').sel, null);
  });

  it('send the addresses from before where they go now', () => {
    assert.equal(legacyTopics('/inbox/topics?team=edge&sel=topic:x&open=g1&open=g2'), '/inbox/topics/topic:x?team=edge#open=g1&open=g2');
    assert.equal(legacyTopics('/inbox/topics?team=edge'), null);
    assert.equal(readTopics('/inbox/topics?sel=tag:cdn').sel, 'tag:cdn');
  });
});

describe('the addresses of the Portal page', () => {
  it('say the view in the path, and the app or the organization picked in it', () => {
    assert.equal(portalAdminHref(), '/inbox/portal');
    assert.equal(portalAdminHref({ view: 'overview' }), '/inbox/portal');
    assert.equal(portalAdminHref({ view: 'waiting' }), '/inbox/portal/waiting');
    assert.equal(portalAdminHref({ view: 'host', id: 'panel-prod' }), '/inbox/portal/apps/panel-prod');
    assert.equal(portalAdminHref({ view: 'org', id: 'c0123456789ab' }), '/inbox/portal/orgs/c0123456789ab');
    // An app or an organization without its id is the overview.
    assert.equal(portalAdminHref({ view: 'org' }), '/inbox/portal');
    assert.deepEqual(where(readPortalAdmin('/inbox/portal/orgs/c0123456789ab')), { view: 'org', id: 'c0123456789ab' });
    assert.deepEqual(where(readPortalAdmin('/inbox/portal/apps/panel-prod')), { view: 'host', id: 'panel-prod' });
    assert.deepEqual(where(readPortalAdmin('/inbox/portal/activity')), { view: 'activity', id: null });
    assert.deepEqual(where(readPortalAdmin('/inbox/portal/nope')), { view: 'overview', id: null });
    assert.equal(readPortalAdmin('/inbox/cogs'), null);
  });

  it('send the addresses from before where they go now', () => {
    assert.equal(legacyPortalAdmin('/inbox/portal?view=org&id=c0123456789ab'), '/inbox/portal/orgs/c0123456789ab');
    assert.equal(legacyPortalAdmin('/inbox/portal?view=waiting'), '/inbox/portal/waiting');
    assert.equal(legacyPortalAdmin('/inbox/portal'), null);
    assert.equal(legacyPortalAdmin('/inbox/portal/waiting?view=org'), null);
    assert.deepEqual(where(readPortalAdmin('/inbox/portal?view=host&id=desk')), { view: 'host', id: 'desk' });
  });
});

describe('the addresses of the Experiments page', () => {
  it('say the experiment or the metrics in the path, the customers and teams in the query', () => {
    assert.equal(experimentsHref(), '/inbox/cogs/experiments');
    assert.equal(experimentsHref({ id: 'prompt', query: { org: 'acme', team: null } }), '/inbox/cogs/experiments/prompt?org=acme');
    assert.equal(experimentsHref({ view: '_metrics' }), '/inbox/cogs/experiments/_metrics');
    assert.equal(experimentsHref({ view: '_impact', query: { days: 28 } }), '/inbox/cogs/experiments/_impact?days=28');
    const read = (u) => {
      const r = readExperiments(u);
      return r && { view: r.view, id: r.id, org: r.query.get('org') };
    };
    assert.deepEqual(read('/inbox/cogs/experiments'), { view: 'list', id: null, org: null });
    assert.deepEqual(read('/inbox/cogs/experiments/prompt?org=acme'), { view: 'experiment', id: 'prompt', org: 'acme' });
    assert.deepEqual(read('/inbox/cogs/experiments/_metrics'), { view: '_metrics', id: null, org: null });
    assert.deepEqual(read('/inbox/cogs/experiments/_impact'), { view: '_impact', id: null, org: null });
    assert.equal(readExperiments('/inbox/cogs'), null);
  });
});

describe('the customer portal\'s addresses', () => {
  it('say the channel and the thread in the path, the message in the fragment', () => {
    assert.equal(portalHref(), '/');
    assert.equal(portalHref({ channel: 'ch1' }), '/channel/ch1');
    assert.equal(portalHref({
      channel: 'ch1', thread: 'r1', message: 'm2', origin: 'https://portal.example',
    }), 'https://portal.example/channel/ch1/r1#m2');
    assert.deepEqual(where(readPortal('/channel/ch1/r1#m2')), { channel: 'ch1', thread: 'r1', message: 'm2' });
    assert.deepEqual(where(readPortal('/')), { channel: null, thread: null, message: null });
    assert.equal(readPortal('/api/me'), null);
  });

  it('send the permalinks from before where they go now, the message kept', () => {
    assert.equal(legacyPortal('/?c=ch1&t=r1'), '/channel/ch1/r1');
    assert.equal(legacyPortal('https://portal.example/?c=ch1&t=r1#m2'), 'https://portal.example/channel/ch1/r1#m2');
    assert.equal(legacyPortal('/?c=ch1&rum=on'), '/channel/ch1?rum=on');
    assert.equal(legacyPortal('/?t=r1'), null);
    assert.equal(legacyPortal('/channel/ch1'), null);
  });
});

describe('the Worker\'s pages', () => {
  it('are served at every address of theirs, and nothing else under /inbox', () => {
    const pages = {
      '/inbox': 'inbox',
      '/inbox/@me': 'inbox',
      '/inbox/@me/slack/acme/E1:C1:1.1': 'inbox',
      '/inbox/@edge': 'inbox',
      '/inbox/@edge/teams/-/T1:G1:19:c@thread.tacv2:1': 'inbox',
      '/inbox/admin': 'admin',
      '/inbox/admin/teams': 'admin',
      '/inbox/admin/customers': 'admin',
      '/inbox/admin/teams/edge/kb/a/b.md': 'admin',
      '/inbox/admin/customers/_review/duplicates/a/b': 'admin',
      '/inbox/topics': 'topics',
      '/inbox/topics/topic:x': 'topics',
      '/inbox/cogs': 'cogs',
      '/inbox/cogs/experiments': 'experiments',
      '/inbox/cogs/experiments/prompt': 'experiments',
      '/inbox/cogs/experiments/_metrics': 'experiments',
      '/inbox/cogs/experiments/_impact': 'experiments',
      '/inbox/portal': 'portal',
      '/inbox/portal/orgs/c0123456789ab': 'portal',
    };
    for (const [path, page] of Object.entries(pages)) {
      assert.equal(pageOf(path), page, path);
    }
    for (const path of ['/inbox/highlight.js', '/inbox/fmc.js', '/inbox/three.js', '/inbox/team', '/inbox/edge', '/inbox/@',
      '/inbox/admin/elsewhere', '/inbox/kb', '/inbox/portals', '/api/inbox', '/inbox/cogs/x',
      '/inbox/cogs/experiments/a/b', '/']) {
      assert.equal(pageOf(path), null, path);
    }
  });

  it('redirect an address from before to one they serve, which is none from before', () => {
    for (const before of ['/inbox?team=edge&t=slack:E1:C1:1.1&m=2', '/inbox?view=personal', '/inbox/admin?tab=teams',
      '/inbox/admin?tab=orgs&org=acme&view=kb&path=a.md', '/inbox/kb?repo=kb-team-edge', '/inbox/admin?tab=requests&request=1',
      '/inbox/topics?sel=topic:x', '/inbox/portal?view=host&id=desk']) {
      const now = legacy(before);
      assert.ok(now, before);
      assert.ok(pageOf(new URL(now, 'https://x.example').pathname), `${before} → ${now}`);
      assert.equal(legacy(now), null, `${before} → ${now}`);
    }
    assert.equal(legacy('/inbox'), null);
    assert.equal(legacy('/inbox/admin'), null);
  });
});

describe('what real user monitoring says of an address', () => {
  it('names no team, customer, thread, file or channel', () => {
    const cases = {
      '/inbox': '/inbox',
      '/inbox/@me': '/inbox/@me',
      '/inbox/@me/slack/acme/E1:C1:1.1': '/inbox/@me/slack/:customer/:thread',
      '/inbox/@edge': '/inbox/@:team',
      '/inbox/@edge/teams/acme/T1:G1:19:c@thread.tacv2:1': '/inbox/@:team/teams/:customer/:thread',
      '/inbox/@edge/weird/acme': '/inbox/@:team/:platform/:customer',
      '/inbox/admin/teams': '/inbox/admin/teams',
      '/inbox/admin/teams/edge': '/inbox/admin/teams/:team',
      '/inbox/admin/teams/edge/kb/contacts/ada.md': '/inbox/admin/teams/:team/kb/:file',
      '/inbox/admin/customers/acme/manage': '/inbox/admin/customers/:customer/manage',
      '/inbox/admin/customers/acme/secret-thing': '/inbox/admin/customers/:customer/:section',
      '/inbox/admin/customers/_review/duplicates/acme/globex': '/inbox/admin/customers/_review/duplicates/:entry',
      '/inbox/admin/teams/_review/aem-': '/inbox/admin/teams/_review/:queue',
      '/inbox/topics': '/inbox/topics',
      '/inbox/topics/product:tech:acme': '/inbox/topics/:node',
      '/inbox/cogs': '/inbox/cogs',
      '/inbox/portal/waiting': '/inbox/portal/waiting',
      '/inbox/portal/apps/panel-prod': '/inbox/portal/apps/:app',
      '/inbox/portal/orgs/c0123456789ab': '/inbox/portal/orgs/:channel',
      '/channel/ch1/r1': '/channel/:channel/:thread',
      '/api/org-icon/acme/0123': '/api/org-icon/:org/:hash',
      '/api/tech-icon/helix/0123': '/api/tech-icon/:team/:hash',
      '/api/inbox': '/api/inbox',
    };
    for (const [path, said] of Object.entries(cases)) {
      assert.equal(route(path), said, path);
    }
  });
});
