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
 * The simple personal view (ui/inbox.js, `simple` and GROUPS): the customer column, the list
 * by customer, picking a customer and going back to all of them, excluding one (≠), the red
 * badge as threads are read, For you or All recent (the picker), and the switch to the expert
 * view. The page's own code, in pieces, run in Node with what they need of the rest of the page
 * stubbed.
 */

import assert from 'node:assert/strict';
import {
  afterEach, beforeEach, describe, it,
} from 'node:test';
import { requestEntries } from '../src/requestthreads.js';
import { d1 } from './d1.js';
import { SCRIPTS } from './ui.js';

const html = SCRIPTS['inbox.js'];

/** A piece of the page's script, from the line starting with `from` up to `to`, run in Node. */
function piece(from, to, expose, globals = {}) {
  const a = html.indexOf(from);
  const b = html.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `${from} … ${to} not found`);
  // eslint-disable-next-line no-new-func
  return new Function(...Object.keys(globals), `${html.slice(a, b)}\nreturn { ${expose} };`)(
    ...Object.values(globals),
  );
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const NAMES = { acme: 'ACME', globex: 'Globex', initech: 'Initech' };
const ICONS = { acme: 'acme.example', globex: 'globex.example' };
const FACETS = [
  { id: 'customer', value: (t) => t.org },
  { id: 'platform', value: (t) => t.source },
  {
    id: 'follow', value: (t) => t.follows || [], multi: true, personal: true,
  },
];

/** The viewer's person id. */
const ME = 7;
/**
 * The inbox: three customers, the latest activity first; two unread threads mention the viewer,
 * a read one did, and one mentions someone else.
 */
const inbox = () => [
  ['a1', 'acme', '2026-11-05T10:00Z', { unread: true, unreadMentions: 2, mentionedMe: true }],
  ['g1', 'globex', '2026-11-05T09:30Z', { unread: true }],
  ['a2', 'acme', '2026-11-05T09:00Z', { unread: true }],
  ['g2', 'globex', '2026-11-05T08:00Z', { unread: true, unreadMentions: 1, mentionedMe: true }],
  ['a3', 'acme', '2026-11-04T12:00Z', { mentioned: [{ person: ME, staff: true }] }],
  ['i1', 'initech', '2026-11-03T12:00Z', { source: 'teams', mentioned: [{ person: 8, staff: true }] }],
  ['a4', 'acme', '2026-11-02T12:00Z', {}],
  ['x1', 'acme', '2026-11-05T11:00Z', { kind: 'alert', unread: true }],
].map(([thread, org, at, more]) => ({
  thread,
  org,
  org_name: NAMES[org],
  customerDomain: ICONS[org] || null,
  title: `Thread ${thread}`,
  last_at: at,
  any_at: at,
  messages: 1,
  root_known: true,
  unread: false,
  unreadMentions: 0,
  mentionedMe: false,
  source: 'slack',
  ...more,
}));

let state;
let views;
let page;
let switcher;
let follows;
let cards;
/** What Follow.state() answers (ui/follow.js): what the viewer follows, and its names. */
let followed = {};
const followState = {
  state: () => ({ me: followed }),
  name: (kind, id) => ({ 'tech:da': 'Document Authoring', 'org:globex': 'Globex', 'area:seo': 'SEO' })[`${kind}:${id}`] || id,
  ready: () => true,
};
/** FollowSuggest's unseen (ui/followsuggest.js): the suggestions not seen yet. */
const suggestStub = { unseen: (data) => (data ? data.fresh || [] : []) };
let bar;
let hand;
let reads;
let sent;
let toasts;

/**
 * The pieces, sharing `state`: which view is on screen, then the column and the list, then the
 * Customers button of narrower screens.
 */
function load() {
  views = piece('const PERSONAL_FACETS', "/**\n * A facet row's bar", 'personal, expertOn, simple, viewFacets, passes, toggleFilter, whichShow, mentionsOn, handOn, notButton, namesMe, forYou, facetPasses', {
    FACETS,
    handKeeps: (t) => hand.handKeeps(t),
    state,
    pass: null,
    keptUnread: (t) => t.unread,
    viewerId: () => ME,
    youCount: (t) => page.youCount(t),
  });
  switcher = piece('/** The personal view (the default), then each', '/**\n * What waits for you in a view', 'viewSwitch', {
    state,
    esc,
    personal: views.personal,
    whichShow: views.whichShow,
    viewBadge: () => '',
  });
  const activityOf = (t) => String(t.last_at || t.any_at || '');
  sent = [];
  toasts = [];
  const memberLast = (m) => [m.last_at, m.any_at].filter(Boolean).sort().pop() || null;
  reads = piece('const READ_HOLD_MS', '/**\n * A read a room announced', 'readsSent, seeRead, keepReads', {
    state,
    memberLast,
    lastOf: (t) => t.last_at,
  });
  hand = piece('// ---------------------------------------------------------------- needs a hand', '/**\n * The threads with something for you that Personal has not loaded', 'hand, handKeeps, handSort, handLine, handClass, handEmpty, handNote, dismissHand, undoHand, syncHand, loadHand', {
    state,
    esc,
    handOn: views.handOn,
    overdueOnUs: (t) => !t.fresh,
    baseScore: (t) => t.score || 0,
    signals: (t) => ({ help: Boolean(t.help) }),
    authStart: (a) => `/api/auth/${a}/start`,
    accountFor: (t) => t.source,
    request: async (method, path, body) => {
      sent.push([method, path, body]);
      await state[{ DELETE: 'holdDelete', POST: 'holdPost' }[method]];
      return state.refuse ? { ok: false, status: 500, data: { error: 'nope' } } : { ok: true, status: 200, data: {} };
    },
    toast: (text, action) => toasts.push([text, action]),
    UNDO_MS: 10000,
    render: () => {},
    hidden: () => false,
    get: async (url) => {
      sent.push(['GET', url]);
      await state.hold;
      if (state.answer instanceof Error) {
        throw state.answer;
      }
      return state.answer || { threads: [] };
    },
    scopeOf: (d) => d.scope || '~personal',
    keepReads: reads.keepReads,
    memberLast,
    viewerId: () => ME,
    mergeProfiles: () => {},
    inPass: (f) => f(),
    smartScore: () => 0,
    coParticipants: () => new Set(),
    Follow: { ready: () => true },
  });
  page = piece('const GROUPS = {', '/** Markdown as one line', 'GROUPS, simpleCustomers, forgetColumn, pointerOnColumn, row, grouped, groupPlan, groupHtml, youCount, youBadge, badgePool, viewCount, stackLine, mergeStacks', {
    state,
    esc,
    notButton: views.notButton,
    listed: () => state.data.threads,
    passes: views.passes,
    simple: views.simple,
    searching: () => Boolean(state.search.q),
    activityOf,
    customerName: (v) => NAMES[v] || v,
    orgName: (t) => t.org_name || t.org,
    orgIcon: (t) => t.customerDomain,
    ...piece('/** Whether `org` is a customer of its own', '/** What GET /api/customers/profile', 'cardOrg, orgHref, withOrg', { esc }),
    favImg: piece('const FAV_RETRY_MS', '// A favicon that failed', 'favImg', { esc, favicon: (d) => `https://icons.test/${d}` }).favImg,
    tile: (name) => `<span class="ico av">${esc(name[0])}</span>`,
    preview: () => null,
    ago: () => '1h',
    draftBy: () => 'you',
    hitLine: () => '',
    plainHit: () => false,
    marked: (s) => esc(s),
    EMOJI_CODE: /:([a-z0-9_+-]+):/g,
    emojiHtml: () => '',
    statusOf: (t) => t.status || 'quiet',
    checked: (t) => t.resolution?.verdict === 'resolved',
    resolvedOf: (t) => t.resolution?.verdict || 'open',
    STATUS_HINT: { quiet: 'Quiet', team: 'Team on it' },
    statusHint: (t, status) => ({ quiet: 'Quiet', team: 'Team on it' })[status],
    urgencyOf: () => 'low',
    kindOf: () => 'question',
    KIND_ICON: { question: 'help', other: 'comment' },
    URGENCY_ICON: { critical: 'alert-diamond', high: 'alert-triangle' },
    wf: (name, ringed) => `<span class="wf wf-${name}${ringed ? ' ringed' : ''}" aria-hidden="true"></span>`,
    cap: (v) => v[0].toUpperCase() + v.slice(1),
    avatar: (name) => `<span class="av">${esc(name)}</span>`,
    profileKey: () => '',
    AT: '<svg/>',
    AGENT_NAME: 'opspile',
    isRequestKey: (k) => String(k).startsWith('request:'),
    isQuestionKey: (k) => String(k).startsWith('request:question:'),
    isPersonalRequest: (t) => String(t.thread).startsWith('request:question:')
      || (String(t.thread).startsWith('request:tool:') && t.team !== 'admin'),
    adminRequests: () => false,
    personal: views.personal,
    handOn: views.handOn,
    handClass: hand.handClass,
    handLine: hand.handLine,
  });
  follows = piece('/*\n * Following, the personal view', '// The cards in this order', 'FOLLOW_KINDS, FOLLOW_NOUN, myFollows, followKeys, followLabel, followSplit, followFace', {
    state,
    Follow: followState,
    techOf: (t) => t.tech || [],
    topicsOf: (t) => t.label?.topics || [],
    orgIcon: (t) => t.customerDomain,
    favImg: (d, { fallback }) => (d ? `<img src="${d}">` : fallback),
    tile: (name) => `<span class="ico av">${esc(name[0])}</span>`,
    avatar: (name) => `<span class="av">${esc(name)}</span>`,
    techIcon: (id) => state.data?.vocab?.icons?.[id] || null,
  });
  cards = piece('// ---------------------------------------------------------------- Show and Following', 'function renderFilters()', 'showsCard, simpleFollows, suggestMark, loadSuggested, suggested', {
    state,
    esc,
    ...follows,
    listed: () => state.data.threads,
    passes: views.passes,
    forYou: views.forYou,
    whichShow: views.whichShow,
    simple: views.simple,
    personal: views.personal,
    notButton: views.notButton,
    hand: hand.hand,
    handKeeps: hand.handKeeps,
    badgePool: page.badgePool,
    viewCount: page.viewCount,
    youBadge: page.youBadge,
    byName: new Intl.Collator(undefined, { sensitivity: 'base' }),
    Follow: followState,
    FollowSuggest: suggestStub,
    get: async (url) => {
      sent.push(['GET', url]);
      await state.suggestHold;
      if (state.suggestFail) {
        throw new Error('down');
      }
      return state.suggestions || { tech: [], area: [], org: [] };
    },
    renderFilters: () => sent.push(['render']),
  });
  bar = piece('function filtButton(on) {', '/*\n * The thread list stays put', 'filtButton', {
    state,
    listed: () => state.data.threads,
    passes: views.passes,
    simple: views.simple,
    mentionsOn: views.mentionsOn,
    whichShow: views.whichShow,
    youCount: page.youCount,
    youBadge: page.youBadge,
    badgePool: page.badgePool,
    viewCount: page.viewCount,
    SLIDERS: '<svg/>',
    AT: '<svg/>',
  });
}

/** The list as the page lays it out: what passes, latest activity first, by customer. */
function list() {
  const shown = state.data.threads.filter((t) => views.passes(t))
    .sort((a, b) => String(b.last_at).localeCompare(String(a.last_at)));
  return page.grouped() ? page.groupPlan(shown) : shown.map((t) => ({ t }));
}
/** The list, in words: `# acme` a heading, `a1` a row, `+2 acme` its "N more". */
const outline = () => list().map((x) => {
  if (x.head) {
    return `# ${x.head}`;
  }
  if (x.more) {
    return `+${x.n} ${x.more}`;
  }
  if (x.quiet) {
    return `quiet ${x.quiet.join(' ')}`;
  }
  return x.t.thread;
});
/** The red badge in a piece of HTML, or null. */
const badge = (s) => (/<b class="men"[^>]*>([^<]*)<\/b>/.exec(s) || [])[1] || null;
/** The customer column's row of `v` (`''`: All customers). */
function columnRow(v) {
  const col = page.simpleCustomers();
  const re = v ? new RegExp(`<div class="fr[^"]*" data-f="customer" data-v="${v}"[\\s\\S]*?</div>`)
    : /<div class="fr all[^"]*"[\s\S]*?<\/div>/;
  return (re.exec(col) || [])[0] || '';
}
const rowOf = (key) => page.row(state.data.threads.find((t) => t.thread === key));
/** Reading a thread, as `markRead` leaves it. */
function read(key) {
  Object.assign(state.data.threads.find((t) => t.thread === key), {
    unread: false, unseen: false, mentionedMe: false, unreadMentions: 0, unreadForYou: 0,
  });
}
/** A click on a customer's heading (or its row in the column): it picks it, or lets it go. */
const pick = (v) => views.toggleFilter('customer', v, false);
/** A click on a customer's ≠ in the column, or a Shift-click on its row. */
const exclude = (v) => views.toggleFilter('customer', v, true);

beforeEach(() => {
  followed = {};
  sent = [];
  state = {
    sort: 'personal',
    settings: { expert: false },
    unread: false,
    show: 'recent',
    sel: {},
    not: {},
    open: null,
    prevKeys: null,
    search: { q: '', words: [] },
    list: { grouped: null },
    data: { personal: true, threads: inbox() },
  };
  load();
});

describe('the simple personal view', () => {
  describe('the expert view', () => {
    it('is the personal view unless the expert setting is on; team views are as they were', () => {
      assert.equal(views.simple(), true);
      assert.deepEqual(views.viewFacets().map((f) => f.id), ['customer', 'follow']);
      state.settings.expert = true;
      assert.equal(views.simple(), false);
      assert.deepEqual(views.viewFacets().map((f) => f.id), ['follow', 'customer', 'platform']);
      state.settings.expert = false;
      state.sort = 'team';
      assert.equal(views.simple(), false);
      // What you follow yourself is Personal's filter only.
      assert.deepEqual(views.viewFacets(), FACETS.slice(0, 2));
      // Without settings yet (they come with /api/me), it is the simple one.
      state.sort = 'personal';
      state.settings = null;
      assert.equal(views.simple(), true);
    });

    it('draws simple rows, and the expert view\'s rows with status and people once switched', () => {
      const t = state.data.threads.find((x) => x.thread === 'a1');
      t.participants = [{ name: 'Sam Reyes' }];
      let r = page.row(t);
      assert.match(r, /^<div class="t unread[^"]* mention simple"/);
      assert.doesNotMatch(r, /class="faces"|class="mks"|class="cust"|mentions<\/b>/);
      assert.equal(badge(r), '2');
      state.settings.expert = true;
      r = page.row(t);
      assert.doesNotMatch(r, / simple"/);
      assert.match(r, /class="mks"/);
      assert.match(r, /<span class="faces"><span class="av">Sam Reyes<\/span><\/span>/);
      // The customer shows its card (ui/inbox.js `custChip`), by keyboard too.
      assert.match(r, /<span class="cust" data-org="acme" role="button" tabindex="0" aria-label="ACME">[\s\S]*ACME<\/span>/);
      assert.match(r, /<b class="men" title="Unread mentions of you">2 mentions<\/b>/);
      // The list by customer is the simple view's only.
      assert.equal(page.grouped(), false);
    });

    it('puts the partners at work in a thread on its customer\'s icon, not in a tag', () => {
      state.settings.expert = true;
      const t = (key) => state.data.threads.find((x) => x.thread === key);
      t('a2').linked = {
        about: [],
        with: [{
          slug: 'agency', name: 'Agency Co', icon: 'agency.example', role: 'partner',
        }],
      };
      t('i1').linked = { about: [], with: [{ slug: 'studio', name: 'Studio', role: 'partner' }, { slug: 'globex', name: 'Globex', role: 'customer' }] };
      const a2 = rowOf('a2');
      assert.match(a2, /<span class="cust" data-org="acme" role="button" tabindex="0" aria-label="ACME, with Agency Co"><span class="logo cl"><img src="https:\/\/icons.test\/acme.example" alt="" data-fav data-fb="[^"]*"><span class="pms" role="img" aria-label="With Agency Co: the partner&#39;s people post in this thread" title="[^"]*"><span class="pm"><img src="https:\/\/icons.test\/agency.example"/);
      assert.doesNotMatch(a2, /class="lkd"/);
      // A customer without an icon has its initial under the partners; a customer stays a tag.
      const i1 = rowOf('i1');
      assert.match(i1, /<span class="logo cl"><span class="ico av">I<\/span><span class="pms"[^>]*><span class="pm"><span class="ico av">S<\/span><\/span><\/span><\/span>Initech/);
      assert.match(i1, /<span class="lkd"[^>]*>With Globex<\/span>/);
      // Without a partner, the favicon alone.
      assert.match(rowOf('a1'), /aria-label="ACME"><img src="https:\/\/icons.test\/acme.example" alt="" data-fav>ACME/);
      // With the customer picked the rows name none: the tag says who is in the thread.
      views.toggleFilter('customer', 'acme', false);
      assert.match(rowOf('a2'), /<span class="lkd"[^>]*>With Agency Co<\/span>/);
    });

    it('filters by customer only: a platform picked in the expert view is kept, not applied', () => {
      state.sel.platform = new Set(['teams']);
      assert.deepEqual(outline().filter((x) => !x.startsWith('#')), ['a1', 'a2', 'a3', 'a4', 'g1', 'g2', 'i1']);
      state.settings.expert = true;
      assert.deepEqual(outline(), ['i1']);
      assert.deepEqual([...state.sel.platform], ['teams']);
    });
  });

  describe('a thread with a draft', () => {
    /** Thread a3, resolved with ✅ and with a draft, the team's status, read or not. */
    function drafted(unread) {
      const t = state.data.threads.find((x) => x.thread === 'a3');
      Object.assign(t, {
        unread,
        status: 'team',
        resolution: { verdict: 'resolved' },
        draft: { by: { id: 'me' }, updated_at: '2026-11-05T09:00Z', preview: 'Try the purge' },
      });
      return t;
    }
    /** The status mark's chips: the front's classes, then each behind it, with its tooltip. */
    const chips = (r) => [...r.matchAll(/<span class="mi ([^"]*)" title="([^"]*)">/g)].map((m) => `${m[1]}: ${m[2]}`);

    it('puts the kind in front, in the status\'s color, and the draft and resolved behind it', () => {
      state.settings.expert = true;
      const t = drafted(false);
      let r = page.row(t);
      assert.deepEqual(chips(r), [
        'k s-team: Question: Team on it',
        'draft: Draft by you, 1h: Try the purge',
        'ok: Resolved',
      ]);
      assert.match(r, /<span class="mk" role="img" aria-label="Question: Team on it, Draft, Resolved">/);
      assert.doesNotMatch(r, /class="drafted"|✎ Draft|<svg/);
      // Without the draft, only resolved is behind the kind.
      delete t.draft;
      r = page.row(t);
      assert.deepEqual(chips(r).slice(1), ['ok: Resolved']);
    });

    it('outlines the kind in its own shape while the team has not read the thread', () => {
      state.settings.expert = true;
      const t = drafted(true);
      let r = page.row(t);
      assert.match(chips(r)[0], /^k s-team ring: Question, unread: /);
      assert.match(r, /<span class="wf wf-help ringed" aria-hidden="true">/);
      read('a3');
      r = page.row(t);
      assert.match(chips(r)[0], /^k s-team: Question: /);
      assert.doesNotMatch(r, /ringed/);
    });

    it('shows no draft mark at all in the personal view', () => {
      for (const unread of [true, false]) {
        const r = page.row(drafted(unread));
        assert.match(r, / simple"/);
        assert.doesNotMatch(r, /class="mks"|class="drafted"|Draft|<svg/);
      }
    });
  });

  describe('the list by customer', () => {
    it('puts every thread under its customer, the customers in the order of their latest activity', () => {
      assert.equal(page.GROUPS.fold, 'all');
      assert.deepEqual(outline(), ['# acme', 'a1', 'a2', 'a3', 'a4', '# globex', 'g1', 'g2', '# initech', 'i1']);
    });

    it('leaves alerts out, and the customer out of the rows: the heading names it', () => {
      assert.ok(!outline().includes('x1'));
      assert.doesNotMatch(rowOf('a2'), /class="cust"/);
      const head = page.groupHtml(list()[0]);
      assert.match(head, /^<div class="grp new sticky" data-group="acme"><button type="button" class="gn" data-group="acme" title="Only ACME">/);
      assert.match(head, /<span data-org="acme" title="" class="logo"><span class="ico av">A<\/span><img src="https:\/\/icons.test\/acme.example" alt="" data-fav><\/span>/);
      assert.match(head, /<span class="nm">ACME<\/span>/);
      // A customer without an icon has its initial.
      assert.match(page.groupHtml(list().find((x) => x.head === 'initech')), /<span data-org="initech" title="" class="logo"><span class="ico av">I<\/span><\/span>/);
    });

    it('names the key parts of the customer\'s stack beside it: its drawing\'s first of each layer', () => {
      state.data.vocab = {
        stack: [{ id: 'edge', name: 'Edge' }, { id: 'site', name: 'Site' }, { id: 'content', name: 'Content' }, { id: 'code', name: 'Code' }, { id: 'other', name: 'Other' }],
      };
      // The parts of its stack drawing (src/orgstacks.js), as the drawing has them.
      state.data.stacks = {
        acme: [
          { name: 'Fastly', tech: 'fastly/cdn', layer: 'edge' }, { name: 'Akamai', tech: 'akamai/cdn', layer: 'edge' },
          { name: 'Edge Delivery', tech: 'adobe/aem-sites/edge-delivery', layer: 'site' },
          { name: 'Enterprise Support inbox', tech: null, layer: 'other' },
          { name: 'Document Authoring', tech: 'adobe/aem-sites/document-authoring', layer: 'content' },
        ],
      };
      // Top to bottom, one per layer, the first; Other's is not.
      assert.deepEqual(page.stackLine('acme'), ['Fastly', 'Edge Delivery', 'Document Authoring']);
      const head = page.groupHtml(list()[0]);
      assert.match(head, /<\/button><button type="button" class="stk-line" data-stack="acme" aria-haspopup="dialog" title="ACME&#39;s tech stack: Fastly, Edge Delivery, Document Authoring. Show the drawing"><span>Fastly<\/span><span>Edge Delivery<\/span><span>Document Authoring<\/span><\/button><\/div>$/);
      assert.match(head, /class="grp new sticky stacked"/);
      // A customer without a drawing has none.
      assert.doesNotMatch(page.groupHtml(list().find((x) => x.head === 'initech')), /stk-line/);
      // Pages merge: a customer's drawing is the same on each.
      const merged = page.mergeStacks(state.data.stacks, { initech: [{ name: 'GitHub', tech: 'github/github', layer: 'code' }] });
      assert.deepEqual(Object.keys(merged).sort(), ['acme', 'initech']);
      state.data.stacks = merged;
      assert.deepEqual(page.stackLine('initech'), ['GitHub']);
    });

    it('sets apart the customers with unread threads, and carries no badge on the heading', () => {
      const heads = list().filter((x) => x.head).map(page.groupHtml);
      assert.deepEqual(heads.map((h) => /class="grp( new)?/.exec(h)[1] || ''), [' new', ' new', '']);
      assert.ok(heads.every((h) => !badge(h)));
    });

    it('is a search\'s results as they come, not by customer', () => {
      state.search.q = 'preview';
      assert.equal(page.grouped(), false);
      assert.deepEqual(outline(), ['a1', 'g1', 'a2', 'g2', 'a3', 'i1', 'a4']);
      // A result names its customer: there is no heading over it.
      const hit = { matched: ['title'] };
      assert.match(page.row(state.data.threads.find((t) => t.thread === 'a2'), hit), /<span class="cust" data-org="acme"[^>]*>ACME<\/span>/);
    });

    it('folds, in the other designs: three per customer, or only what is new', () => {
      page.GROUPS.fold = 'three';
      assert.deepEqual(outline(), ['# acme', 'a1', 'a2', 'a3', '+1 acme', '# globex', 'g1', 'g2', '# initech', 'i1']);
      // A thread shown once stays while the list lasts, read or not.
      state.list.grouped = null;
      page.GROUPS.fold = 'new';
      assert.deepEqual(outline(), ['# acme', 'a1', 'a2', '+2 acme', '# globex', 'g1', 'g2', 'quiet initech']);
      read('a2');
      assert.deepEqual(outline().slice(0, 4), ['# acme', 'a1', 'a2', '+2 acme']);
      page.GROUPS.fold = 'all';
    });

    it('puts the partners at work in the threads it shows on the customer\'s logo, not on the rows', () => {
      const agency = {
        slug: 'agency', name: 'Agency Co', icon: 'agency.example', role: 'partner',
      };
      const studio = {
        slug: 'studio', name: 'Studio', icon: null, role: 'partner',
      };
      const t = (key) => state.data.threads.find((x) => x.thread === key);
      t('a2').linked = { about: [], with: [agency] };
      t('a3').linked = { about: [], with: [agency, { slug: 'globex', name: 'Globex', role: 'customer' }] };
      t('a4').linked = { about: [], with: [studio] };
      const head = page.groupHtml(list()[0]);
      assert.match(head, /<span class="pms" role="img" aria-label="With Agency Co, Studio: partners&#39; people post in these threads" title="[^"]*"><span class="pm"><img src="https:\/\/icons.test\/agency.example" alt="" data-fav data-fb="&lt;span class=&quot;ico av&quot;&gt;A&lt;\/span&gt;"><\/span><span class="pm"><span class="ico av">S<\/span><\/span><\/span><\/span><span class="nm">ACME/);
      // The rows name no partner; a customer in a thread stays named.
      assert.doesNotMatch(rowOf('a2'), /class="lkd"/);
      assert.match(rowOf('a3'), /<span class="lkd" title="People of the customer Globex post in this thread">With Globex<\/span>/);
      // Customers without a partner at work have none.
      assert.doesNotMatch(page.groupHtml(list().find((x) => x.head === 'globex')), /class="pms"/);
      // A partner only in a thread the heading folds away is not on it.
      page.GROUPS.fold = 'three';
      state.list.grouped = null;
      assert.match(page.groupHtml(list()[0]), /aria-label="With Agency Co: the partner&#39;s people post in these threads"/);
      page.GROUPS.fold = 'all';
      // Searching, there are no headings: the row names its partner again.
      state.search.q = 'thread';
      assert.match(rowOf('a2'), /<span class="lkd"[^>]*>With Agency Co<\/span>/);
      state.search.q = '';
    });
  });

  describe('picking a customer', () => {
    it('shows only its threads, all of them, under its heading that leads back', () => {
      pick('globex');
      assert.deepEqual([...state.sel.customer], ['globex']);
      assert.deepEqual(outline(), ['# globex', 'g1', 'g2']);
      const head = page.groupHtml(list()[0]);
      assert.match(head, /title="Back to all customers"/);
      assert.match(head, /<button type="button" class="back" data-group="globex" title="Back to all customers">All customers<\/button><\/div>$/);
      assert.match(columnRow('globex'), /^<div class="fr on"/);
      assert.match(columnRow(''), /^<div class="fr all"/);
    });

    it('picks one customer at a time', () => {
      pick('globex');
      pick('acme');
      assert.deepEqual([...state.sel.customer], ['acme']);
      assert.deepEqual(outline(), ['# acme', 'a1', 'a2', 'a3', 'a4']);
    });

    it('goes back to all customers from its heading, or from All customers in the column', () => {
      pick('globex');
      pick('globex');
      assert.equal(state.sel.customer, undefined);
      assert.deepEqual(outline()[0], '# acme');
      assert.match(columnRow(''), /^<div class="fr all on" data-clear="1">/);
      // All customers is the card's clear (data-clear), which drops the pick.
      pick('acme');
      delete state.sel.customer;
      assert.equal(outline().filter((x) => x.startsWith('#')).length, 3);
    });

    it('keeps every customer in the column, a picked one too', () => {
      pick('initech');
      const col = page.simpleCustomers();
      assert.deepEqual([...col.matchAll(/data-v="([^"]+)"/g)].map((m) => m[1]), ['acme', 'globex', 'initech']);
    });
  });

  describe('the customer column', () => {
    const column = () => [...page.simpleCustomers().matchAll(/data-v="([^"]+)"/g)].map((m) => m[1]);

    it('puts the customers with unread threads first, then the rest', () => {
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      // ACME has unread threads still, without a mention: as unread as Globex, so by name.
      read('a1');
      page.forgetColumn();
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      read('a2');
      read('x1');
      page.forgetColumn();
      assert.deepEqual(column(), ['globex', 'acme', 'initech']);
      assert.match(columnRow('acme'), /^<div class="fr cut"/);
      read('g1');
      read('g2');
      page.forgetColumn();
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      assert.doesNotMatch(page.simpleCustomers(), / cut"/);
    });

    it('goes by your involvement, then by name, within the unread ones: not by mentions or activity', () => {
      const i1 = state.data.threads.find((t) => t.thread === 'i1');
      Object.assign(i1, { unread: true, unreadMentions: 5, mentionedMe: true });
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      state.data.standing = { regular: [], active: ['acme', 'globex', 'initech'], score: { initech: 2, globex: 1 } };
      assert.deepEqual(column(), ['initech', 'globex', 'acme']);
      state.data.threads.find((t) => t.thread === 'a1').last_at = '2026-11-06T10:00Z';
      assert.deepEqual(column(), ['initech', 'globex', 'acme']);
    });

    it('keeps a customer where it is while you read it, and moves it down only after a while away', () => {
      page.pointerOnColumn(true);
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      // You read ACME's last unread threads: its badge and bold go, its place does not.
      read('a1');
      read('a2');
      read('x1');
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      assert.equal(badge(columnRow('acme')), null);
      assert.doesNotMatch(columnRow('acme'), /class="lab new"/);
      // Each render asks again: still where it was.
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      // Back after a while away (forgetSoon): ACME goes down, as it is read.
      assert.equal(page.forgetColumn(), true);
      assert.deepEqual(column(), ['globex', 'acme', 'initech']);
      assert.equal(page.forgetColumn(), true);
    });

    it('moves a customer up at once when something comes in', () => {
      state.data.standing = { regular: [], active: ['acme', 'globex', 'initech'], score: { initech: 3 } };
      page.pointerOnColumn(true);
      column();
      ['a1', 'a2', 'x1'].forEach(read);
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      // Initech had nothing unread: a mention of you moves it among the unread ones at once,
      // first by your involvement, past the held places.
      Object.assign(state.data.threads.find((t) => t.thread === 'i1'), { unread: true, unreadMentions: 3, mentionedMe: true });
      assert.deepEqual(column(), ['initech', 'acme', 'globex']);
      // Read, it stays there.
      read('i1');
      assert.deepEqual(column(), ['initech', 'acme', 'globex']);
    });

    it('keeps the open thread\'s customer where it is when it lets go of the others', () => {
      page.pointerOnColumn(true);
      state.open = 'a1';
      column();
      ['a1', 'a2', 'x1', 'g2'].forEach(read);
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      assert.equal(page.forgetColumn(), true);
      // Globex is unread still, so before Initech; ACME stays on top while its thread is open.
      // Only the open thread's customer held: nothing to let go of.
      assert.equal(page.forgetColumn(), false);
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      state.open = 'g1';
      assert.equal(page.forgetColumn(), true);
      assert.deepEqual(column(), ['globex', 'acme', 'initech']);
    });

    it('moves an excluded customer to the end at once, and starts afresh when it is let back in', () => {
      exclude('acme');
      assert.deepEqual(column(), ['globex', 'initech', 'acme']);
      read('a1');
      read('a2');
      read('x1');
      exclude('acme');
      assert.deepEqual(column(), ['globex', 'acme', 'initech']);
    });

    it('starts afresh for someone you view as', () => {
      page.pointerOnColumn(true);
      column();
      ['a1', 'a2', 'x1'].forEach(read);
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      state.data.as = 9;
      assert.deepEqual(column(), ['globex', 'acme', 'initech']);
    });

    it('goes by your involvement within a block, then by name', () => {
      ['a1', 'a2', 'x1', 'g1', 'g2'].forEach(read);
      const active = ['acme', 'globex', 'initech'];
      state.data.standing = { regular: [], active, score: { initech: 5, globex: 2 } };
      assert.deepEqual(column(), ['initech', 'globex', 'acme']);
      // A regular still comes first, an inactive one last, whatever their scores.
      page.forgetColumn();
      state.data.standing = {
        regular: ['acme'], active: ['acme', 'globex'], score: { initech: 5, globex: 2, acme: 1 },
      };
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      // The same score: by name.
      page.forgetColumn();
      state.data.standing = { regular: [], active, score: { initech: 2, globex: 2 } };
      assert.deepEqual(column(), ['globex', 'initech', 'acme']);
    });

    it('holds the scores while you read: up at once, down only after a while away', () => {
      page.pointerOnColumn(true);
      ['a1', 'a2', 'x1', 'g1', 'g2'].forEach(read);
      const scores = (score) => {
        state.data.standing = { regular: [], active: ['acme', 'globex', 'initech'], score };
      };
      scores({ acme: 3, globex: 2, initech: 1 });
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      // The scores fall as the messages age, ACME's most: nobody moves under the pointer.
      scores({ acme: 0.5, globex: 1.9, initech: 0.9 });
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      // You post at Initech: it moves up at once.
      scores({ acme: 0.5, globex: 1.9, initech: 4 });
      assert.deepEqual(column(), ['initech', 'acme', 'globex']);
      // Back after a while away: as they are now.
      assert.equal(page.forgetColumn(), true);
      assert.deepEqual(column(), ['initech', 'globex', 'acme']);
    });

    it('puts your regulars first once you have read the others, when the pointer is not on it', () => {
      // Initech, a regular you posted in all day, has nothing unread; ACME and Globex had, and
      // you read them from the list (adobe/helix-opspile-feedback#10).
      state.data.standing = {
        regular: ['initech'], active: ['acme', 'globex', 'initech'], score: { initech: 9 },
      };
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      ['a1', 'a2', 'x1', 'g1', 'g2'].forEach(read);
      // Not below the customers that had something unread when the column came: they have
      // nothing now, so the regular goes first, then by score and by name.
      assert.deepEqual(column(), ['initech', 'acme', 'globex']);
      assert.match(columnRow('initech'), /^<div class="fr regular"/);
      assert.match(columnRow('acme'), /^<div class="fr cut"/);
      // But the open thread's customer stays where it was.
      Object.assign(state.data.threads.find((t) => t.thread === 'g1'), { unread: true });
      state.open = 'g1';
      column();
      read('g1');
      assert.deepEqual(column(), ['globex', 'initech', 'acme']);
    });

    it('holds its places while the pointer is on it, and lets go of them when it leaves', () => {
      state.data.standing = {
        regular: ['initech'], active: ['acme', 'globex', 'initech'], score: { initech: 9 },
      };
      page.pointerOnColumn(true);
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      ['a1', 'a2', 'x1', 'g1', 'g2'].forEach(read);
      // Under the pointer, nothing moves down.
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      // Gone from it: the column lets go (and renders, as it had places to let go of).
      assert.equal(page.pointerOnColumn(false), true);
      assert.deepEqual(column(), ['initech', 'acme', 'globex']);
      // Back on it: nothing moves, nothing to render.
      assert.equal(page.pointerOnColumn(true), false);
      assert.deepEqual(column(), ['initech', 'acme', 'globex']);
    });
  });

  describe('the column\'s blocks', () => {
    const column = () => [...page.simpleCustomers().matchAll(/data-v="([^"]+)"/g)].map((m) => m[1]);
    /** The column in words: its customers, `|` where a line goes between two blocks. */
    const blocks = () => [...page.simpleCustomers().matchAll(/class="fr([^"]*)" data-f="customer" data-v="([^"]+)"/g)]
      .flatMap(([, cls, v]) => (/ cut\b/.test(cls) ? ['|', v] : [v]));
    /** A thread of customer `org`, read unless `more` says otherwise. */
    const add = (thread, org, more = {}) => state.data.threads.push({
      ...state.data.threads.find((t) => t.thread === 'a4'), thread, org, org_name: org, customerDomain: null, ...more,
    });

    it('goes starred, unread, regulars, the others, then the inactive ones', () => {
      // Initech starred, inactive and read; Globex unread; Umbrella a regular, unread; ACME a
      // regular by your posting hours, read, quiet for two weeks; Wayne read; Soylent inactive.
      state.data.threads.forEach((t) => read(t.thread));
      Object.assign(state.data.threads.find((t) => t.thread === 'g1'), { unread: true });
      add('u1', 'umbrella', { unread: true });
      add('w1', 'wayne');
      add('s1', 'soylent');
      state.data.standing = {
        regular: ['acme', 'umbrella', 'initech'],
        active: ['globex', 'umbrella', 'wayne'],
        starred: ['initech'],
        score: { umbrella: 4, acme: 2 },
      };
      assert.deepEqual(blocks(), ['initech', '|', 'umbrella', 'globex', '|', 'acme', '|', 'wayne', '|', 'soylent']);
      // A regular keeps its star through a lull: filled, wherever it is.
      for (const v of ['initech', 'umbrella', 'acme']) {
        assert.match(columnRow(v), /data-mark="unstar"/);
      }
      for (const v of ['globex', 'wayne', 'soylent']) {
        assert.match(columnRow(v), /data-mark="star"/);
      }
      assert.match(columnRow('soylent'), /^<div class="fr quiet cut"/);
      assert.doesNotMatch(columnRow('acme'), /quiet/);
      // Something unread at the starred customer: it stays first, where it was.
      Object.assign(state.data.threads.find((t) => t.thread === 'i1'), { unread: true });
      assert.deepEqual(column(), ['initech', 'umbrella', 'globex', 'acme', 'wayne', 'soylent']);
      // Read the regular's threads: it goes back among the regulars, before ACME by its score.
      read('u1');
      assert.deepEqual(blocks(), ['initech', '|', 'globex', '|', 'umbrella', 'acme', '|', 'wayne', '|', 'soylent']);
    });

    it('puts a starred customer first after you read the others under the pointer (feedback#10)', () => {
      // The report: the column held the customers you read where they were while they were
      // unread, and a starred one, read, came last, below them, with its filled star.
      read('i1');
      state.data.standing = { regular: ['initech'], active: ['acme'], starred: ['initech'] };
      page.pointerOnColumn(true);
      assert.deepEqual(blocks(), ['initech', '|', 'acme', 'globex']);
      state.data.threads.forEach((t) => read(t.thread));
      // Under the pointer, ACME and Globex stay among the unread ones, below the star.
      assert.deepEqual(blocks(), ['initech', '|', 'acme', 'globex']);
      assert.match(columnRow('initech'), /data-mark="unstar"/);
      // Gone from it: Globex, inactive, goes last.
      assert.equal(page.pointerOnColumn(false), true);
      assert.deepEqual(blocks(), ['initech', '|', 'acme', '|', 'globex']);
    });

    it('moves a customer you star up at once, and one you unstar down once the pointer has left', () => {
      state.data.threads.forEach((t) => read(t.thread));
      state.data.standing = { regular: [], active: ['acme', 'globex', 'initech'], starred: [] };
      page.pointerOnColumn(true);
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      state.data.standing = { regular: ['initech'], active: ['acme', 'globex', 'initech'], starred: ['initech'] };
      assert.deepEqual(blocks(), ['initech', '|', 'acme', 'globex']);
      state.data.standing = { regular: [], active: ['acme', 'globex', 'initech'], starred: [] };
      assert.deepEqual(blocks(), ['initech', '|', 'acme', 'globex']);
      assert.match(columnRow('initech'), /data-mark="star"/);
      assert.equal(page.pointerOnColumn(false), true);
      assert.deepEqual(blocks(), ['acme', 'globex', 'initech']);
    });
  });

  describe('your regulars', () => {
    const column = () => [...page.simpleCustomers().matchAll(/data-v="([^"]+)"/g)].map((m) => m[1]);
    beforeEach(() => {
      state.data.threads.forEach((t) => read(t.thread));
      // ACME by your messages, Initech starred though you have been quiet there.
      state.data.standing = { regular: ['acme', 'initech'], active: ['acme', 'globex'], starred: ['initech'] };
    });

    it('puts what you starred first, active or not, then the others, with a filled star that unstars it', () => {
      assert.deepEqual(column(), ['initech', 'acme', 'globex']);
      for (const v of ['acme', 'initech']) {
        assert.match(columnRow(v), /^<div class="fr regular( cut)?"/);
        assert.match(columnRow(v), /<button class="mk star" type="button" data-mark="unstar" aria-pressed="true" title="Regular. Click to remove from your regulars" aria-label="Regular"><span class="wf wf-star-filled"/);
      }
    });

    it('gives the others a star\'s outline that stars them, beside the mute', () => {
      assert.match(columnRow('globex'), /^<div class="fr( cut)?" /);
      assert.match(columnRow('globex'), /<span class="fmk"><button class="mk star" type="button" data-mark="star" aria-pressed="false" title="Add to your regulars" aria-label="Regular"><span class="wf wf-star"[^>]*><\/span><\/button><button class="mk mute" type="button" data-mark="mute"/);
      // Inactive ones too.
      state.data.standing = { regular: ['acme'], active: ['acme', 'globex'], starred: [] };
      assert.match(columnRow('initech'), /^<div class="fr quiet[^"]*"[\s\S]*data-mark="star"/);
    });

    it('shows a regular\'s star, and nothing to click, for someone you view as', () => {
      state.as = 9;
      assert.doesNotMatch(page.simpleCustomers(), /data-mark/);
      assert.match(columnRow('initech'), /<span class="wf wf-star-filled" aria-hidden="true"><\/span>/);
    });
  });

  describe('excluding a customer', () => {
    const column = () => [...page.simpleCustomers().matchAll(/data-v="([^"]+)"/g)].map((m) => m[1]);
    const heads = () => outline().filter((x) => x.startsWith('#'));

    it('has the ≠ of the expert view\'s cards on every customer, and not on All customers', () => {
      for (const v of ['acme', 'globex', 'initech']) {
        assert.match(columnRow(v), /<button class="not" type="button" data-not aria-pressed="false" title="Exclude \(or Shift-click the row\)" aria-label="Exclude">≠<\/button>/);
      }
      assert.doesNotMatch(columnRow(''), /data-not/);
      // Between the name and the badge, which stays the row's last.
      assert.match(columnRow('acme'), /<\/span><button class="not"[^>]*>≠<\/button><b class="men"/);
    });

    it('leaves the customer out of the list, and strikes it through at the end of the column', () => {
      exclude('acme');
      assert.deepEqual([...state.not.customer], ['acme']);
      assert.equal(state.sel.customer, undefined);
      assert.deepEqual(outline(), ['# globex', 'g1', 'g2', '# initech', 'i1']);
      assert.deepEqual(column(), ['globex', 'initech', 'acme']);
      assert.match(columnRow('acme'), /^<div class="fr off" data-f="customer" data-v="acme" title="ACME \(excluded\)">/);
      assert.match(columnRow('acme'), /<button class="not" type="button" data-not aria-pressed="true" title="Stop excluding" aria-label="Stop excluding">≠<\/button>/);
      assert.doesNotMatch(columnRow('globex'), /class="fr off"/);
    });

    it('still counts what waits for you at an excluded customer, so the column adds up', () => {
      assert.equal(badge(columnRow('')), '3');
      assert.equal(badge(bar.filtButton(0)), '3');
      exclude('acme');
      // Out of the list, struck through, not bold: but its badge stays, and is in All customers,
      // as it is in Personal's number in the switch and Inbox's in the header.
      assert.equal(badge(columnRow('acme')), '2');
      assert.match(columnRow('acme'), /<span class="lab">ACME<\/span>/);
      assert.equal(badge(columnRow('')), '3');
      assert.equal(badge(bar.filtButton(0)), '3');
      exclude('globex');
      assert.equal(badge(columnRow('')), '3');
      assert.deepEqual(column(), ['initech', 'acme', 'globex']);
    });

    it('keeps an excluded customer in the column with no thread, and a click brings it back', () => {
      exclude('initech');
      // Mentions: Initech has no such thread, and neither does a customer the inbox has none of.
      state.show = 'you';
      state.not.customer.add('umbrella');
      assert.deepEqual(column(), ['acme', 'globex', 'initech', 'umbrella']);
      assert.match(columnRow('umbrella'), /^<div class="fr off"/);
      state.show = 'recent';
      pick('umbrella');
      pick('initech');
      // A click on an excluded customer stops excluding it; it does not pick it.
      assert.equal(state.not.customer, undefined);
      assert.equal(state.sel.customer, undefined);
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      assert.deepEqual(heads(), ['# acme', '# globex', '# initech']);
      // And so does its ≠.
      exclude('initech');
      exclude('initech');
      assert.equal(state.not.customer, undefined);
    });

    it('goes with a customer picked, still one at a time', () => {
      exclude('initech');
      pick('globex');
      pick('acme');
      assert.deepEqual([...state.sel.customer], ['acme']);
      assert.deepEqual([...state.not.customer], ['initech']);
      assert.deepEqual(heads(), ['# acme']);
      assert.match(columnRow('acme'), /^<div class="fr on"/);
      assert.match(columnRow('initech'), /^<div class="fr off"/);
      // Back to all customers from the heading: Initech stays out.
      pick('acme');
      assert.deepEqual(heads(), ['# acme', '# globex']);
      // Excluding the customer picked lets it go.
      pick('acme');
      exclude('acme');
      assert.equal(state.sel.customer, undefined);
      assert.deepEqual([...state.not.customer], ['initech', 'acme']);
      assert.deepEqual(heads(), ['# globex']);
    });

    it('leaves All customers picked while no customer is; it drops what is excluded too', () => {
      exclude('acme');
      assert.match(columnRow(''), /^<div class="fr all on" data-clear="1">/);
      pick('globex');
      assert.match(columnRow(''), /^<div class="fr all" data-clear="1">/);
      // All customers is the card's clear (data-clear), which drops the pick and what is excluded.
      delete state.sel.customer;
      delete state.not.customer;
      assert.deepEqual(column(), ['acme', 'globex', 'initech']);
      assert.deepEqual(heads(), ['# acme', '# globex', '# initech']);
      assert.equal(badge(columnRow('')), '3');
    });
  });

  describe('the red badge', () => {
    it('is Personal\'s in its filters, the admin team\'s requests in its, and nothing in a team\'s', () => {
      const t = state.data.threads.find((x) => x.thread === 'a1');
      assert.equal(page.viewCount(t), 2);
      state.sort = 'team';
      state.team = 'edge';
      // What is yours in a team's inbox is counted in Personal: not twice.
      assert.equal(page.viewCount(t), 0);
      state.sort = 'personal';
    });

    it('counts a question an agent asked you as one until it is answered, read or not', () => {
      const q = { thread: 'request:question:q1', team: 'edge', request: { open: true } };
      assert.equal(page.youCount(q), 1);
      assert.equal(page.youCount({ ...q, unread: false, request: { open: false } }), 0);
      // A thread's bot reply for you counts as a person's (unreadForYou), once it is unread.
      assert.equal(page.youCount({ thread: 't', unread: true, unreadForYou: 1 }), 1);
    });

    it('leaves a closed question out: Questions for you is bold and counted for the open one only', async () => {
      // As GET /api/requests?mine=1 gives them (src/requestthreads.js): made-up questions of the
      // viewer's, one expired after they last read it, one answered since, one still waiting.
      const DB = d1({
        people: [{
          id: ME, email: 'ada@staff.example', name: 'Ada', staff: 1, teams: ['edge'],
        }],
        teams: [{ slug: 'edge', name: 'Edge ops' }],
      });
      const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
      const ask = DB.sqlite.prepare(`INSERT INTO questions (id, thread, team, email, purpose, why,
          items, status, asked_at, deadline, answers, decided_at)
        VALUES (?, ?, 'edge', 'ada@staff.example', 'reply', 'Why', '[{"text":"Q?"}]', ?, ?, ?, ?, ?)`);
      ask.run('0000000000e1', 'slack:E1:C1:1', 'open', day(4), day(1), null, null);
      ask.run('0000000000a1', 'slack:E1:C1:2', 'answered', day(3), day(-1), '[{"text":"A"}]', day(1));
      DB.sqlite.prepare(`INSERT INTO watermarks (person, thread, read_at, via, updated_at)
        VALUES (?, ?, ?, 'open', ?)`).run(ME, 'request:question:0000000000e1', day(3), day(3));
      const me = { id: ME, email: 'ada@staff.example', teams: [{ slug: 'edge', role: 'member' }] };
      const entries = async () => (await requestEntries({ DB, STAFF_DOMAINS: 'staff.example' }, me, { mine: true })).threads;
      // Its "customer" (the column names it as the page's customerName does: here, by its slug).
      const questions = '_request-question';
      state.data.threads = [...inbox(), ...await entries()];
      assert.match(columnRow(questions), /<span class="lab">_request-question<\/span>/);
      assert.equal(badge(columnRow(questions)), null);
      assert.equal(badge(columnRow('')), '3');
      ask.run('0000000000b1', 'slack:E1:C1:3', 'open', day(0.1), day(-2.9), null, null);
      state.data.threads = [...inbox(), ...await entries()];
      assert.match(columnRow(questions), /<span class="lab new">_request-question<\/span>/);
      assert.equal(badge(columnRow(questions)), '1');
      assert.equal(badge(columnRow('')), '4');
    });

    it('counts the unread messages that mention you: beside each customer, in all, and on the rows', () => {
      assert.equal(badge(columnRow('acme')), '2');
      assert.equal(badge(columnRow('globex')), '1');
      assert.equal(badge(columnRow('initech')), null);
      assert.equal(badge(columnRow('')), '3');
      assert.equal(badge(rowOf('a1')), '2');
      assert.equal(badge(rowOf('g2')), '1');
      assert.equal(badge(rowOf('a2')), null);
      assert.match(columnRow('acme'), /title="Waits for you: 2 unread messages for you, mentions and replies \(a person&#39;s or a bot&#39;s\) in threads you are in"/);
      assert.match(rowOf('g2'), /title="Waits for you: 1 unread message for you, mentions and replies \(a person&#39;s or a bot&#39;s\) in threads you are in"/);
    });

    it('counts what is new in the threads you are in too, as Slack does, each message once', () => {
      // g1: you posted in it, and three replies came since (src/threads.js unreadInYours).
      const g1 = state.data.threads.find((t) => t.thread === 'g1');
      g1.unreadForYou = 3;
      assert.equal(badge(rowOf('g1')), '3');
      assert.match(rowOf('g1'), /^<div class="t unread[^"]* mention simple"/);
      assert.equal(badge(columnRow('globex')), '4');
      assert.equal(badge(columnRow('')), '6');
      // a1: two mentions and one more reply since you were first mentioned.
      state.data.threads.find((t) => t.thread === 'a1').unreadForYou = 3;
      assert.equal(badge(rowOf('a1')), '3');
      assert.equal(badge(columnRow('')), '7');
      // The expert view's row says how many are new; with mentions only, how many mentions.
      state.settings.expert = true;
      assert.match(rowOf('g1'), /<b class="men" title="Waits for you: 3 unread messages for you[^"]*">3 new<\/b>/);
      assert.match(rowOf('g2'), /<b class="men" title="Unread mentions of you">1 mention<\/b>/);
      state.settings.expert = false;
      read('g1');
      assert.equal(badge(rowOf('g1')), null);
      assert.equal(badge(columnRow('globex')), '1');
      // Not unread: nothing counts, whatever the inbox says.
      Object.assign(g1, { unreadForYou: 2 });
      assert.equal(badge(rowOf('g1')), null);
    });

    it('goes from the row and its customer once the thread is read, and the row stays', () => {
      read('a1');
      assert.equal(badge(rowOf('a1')), null);
      assert.doesNotMatch(rowOf('a1'), /class="t unread| mention/);
      assert.equal(badge(columnRow('acme')), null);
      assert.equal(badge(columnRow('')), '1');
      assert.deepEqual(outline().slice(0, 2), ['# acme', 'a1']);
      read('g2');
      assert.equal(badge(columnRow('')), null);
      assert.equal(badge(columnRow('globex')), null);
    });

    it('is never on a thread you have read, whatever else the thread still says', () => {
      Object.assign(state.data.threads.find((t) => t.thread === 'a1'), { unread: false });
      assert.equal(badge(rowOf('a1')), null);
      assert.equal(badge(columnRow('acme')), null);
      assert.equal(badge(columnRow('')), '1');
    });

    it('counts a mention the inbox has no count for as one, and caps at 99+', () => {
      Object.assign(state.data.threads.find((t) => t.thread === 'g1'), { mentionedMe: true });
      assert.equal(badge(rowOf('g1')), '1');
      assert.equal(badge(columnRow('globex')), '2');
      state.data.threads.find((t) => t.thread === 'a1').unreadMentions = 120;
      assert.equal(badge(columnRow('acme')), '99+');
    });

    it('sets the names of customers with unread threads in bold, until they are read', () => {
      assert.match(columnRow('globex'), /<span class="lab new">Globex<\/span>/);
      assert.match(columnRow('initech'), /<span class="lab">Initech<\/span>/);
      read('g1');
      read('g2');
      assert.match(columnRow('globex'), /<span class="lab">Globex<\/span>/);
      assert.match(page.groupHtml(list().find((x) => x.head === 'globex')), /class="grp sticky"/);
    });
  });

  describe('for you', () => {
    const rows = () => outline().filter((x) => !x.startsWith('#'));

    it('is All recent unless asked for: every thread, every customer', () => {
      assert.equal(views.mentionsOn(), false);
      assert.deepEqual(rows(), ['a1', 'a2', 'a3', 'a4', 'g1', 'g2', 'i1']);
    });

    it('keeps the threads that mention you, read or not, under their customers', () => {
      state.show = 'you';
      assert.equal(views.mentionsOn(), true);
      assert.deepEqual(outline(), ['# acme', 'a1', 'a3', '# globex', 'g2']);
      // The column keeps only the customers with something for you, with their badges.
      const col = page.simpleCustomers();
      assert.deepEqual([...col.matchAll(/data-v="([^"]+)"/g)].map((m) => m[1]), ['acme', 'globex']);
      assert.equal(badge(columnRow('')), '3');
    });

    it('keeps the threads with replies for you that do not mention you', () => {
      state.show = 'you';
      state.data.threads.find((t) => t.thread === 'g1').unreadForYou = 1;
      assert.deepEqual(outline(), ['# acme', 'a1', 'a3', '# globex', 'g1', 'g2']);
      const sum = [...page.simpleCustomers().matchAll(/data-v="[^"]+"[^>]*>[\s\S]*?<b class="men"[^>]*>(\d+)</g)]
        .reduce((n, m) => n + Number(m[1]), 0);
      assert.equal(badge(columnRow('')), '4');
      assert.equal(sum, 4);
      // Every thread a badge counts is in the list: no badge is over threads the @ hides.
      const shown = new Set(rows());
      assert.ok(page.badgePool().every((t) => shown.has(t.thread)));
    });

    it('keeps a thread you posted in, read or not', () => {
      state.show = 'you';
      Object.assign(state.data.threads.find((t) => t.thread === 'a4'), { posters: [ME] });
      Object.assign(state.data.threads.find((t) => t.thread === 'i1'), { posters: [8] });
      assert.deepEqual(rows(), ['a1', 'a3', 'a4', 'g2']);
      state.unread = true;
      assert.deepEqual(rows(), ['a1', 'g2']);
      Object.assign(state.data.threads.find((t) => t.thread === 'a2'), { posters: [ME], unreadForYou: 2 });
      assert.deepEqual(rows(), ['a1', 'a2', 'g2']);
    });

    it('hides nothing the red badge counts', () => {
      state.show = 'you';
      state.unread = true;
      Object.assign(state.data.threads.find((t) => t.thread === 'g1'), { unreadForYou: 1 });
      Object.assign(state.data.threads.find((t) => t.thread === 'a2'), { unreadForYou: 2 });
      const counted = page.badgePool().filter((t) => page.viewCount(t) > 0);
      assert.ok(counted.length);
      assert.ok(counted.every((t) => views.passes(t)));
    });

    it('keeps a question an agent asked you', () => {
      state.show = 'you';
      state.data.threads.push({
        thread: 'request:question:1', org: 'acme', last_at: '2026-11-01T12:00Z', request: { open: true },
      });
      assert.ok(rows().includes('request:question:1'));
    });

    it('keeps a thread once you read it: its mention stays in the thread', () => {
      state.show = 'you';
      Object.assign(state.data.threads.find((t) => t.thread === 'g2'), {
        unread: false,
        mentionedMe: false,
        unreadMentions: 0,
        mentioned: [{ person: ME, staff: true }],
      });
      assert.deepEqual(rows(), ['a1', 'a3', 'g2']);
    });

    it('with unread only, keeps the unread ones', () => {
      state.show = 'you';
      state.unread = true;
      assert.deepEqual(rows(), ['a1', 'g2']);
    });

    it('goes with a customer picked', () => {
      state.show = 'you';
      pick('globex');
      assert.deepEqual(outline(), ['# globex', 'g2']);
    });

    it('is picked in the Show card, and the Personal segment says Personal only', () => {
      const seg = () => switcher.viewSwitch().match(/<button[^>]*data-view=""[^>]*>.*?<\/button>/)[0];
      assert.match(seg(), /<span class="vn">Personal<\/span>/);
      assert.doesNotMatch(seg(), /aria-haspopup|<svg/);
      const rowsOf = () => [...cards.showsCard().matchAll(/<div class="fr( on)?" role="radio" aria-checked="(true|false)" data-show="(\w+)"/g)]
        .map((m) => `${m[3]}${m[1] ? '*' : ''}`);
      assert.deepEqual(rowsOf(), ['you', 'hand', 'recent*']);
      state.show = 'you';
      assert.deepEqual(rowsOf(), ['you*', 'hand', 'recent']);
      // For you carries what waits for you; its rows are bold with unread threads.
      assert.equal(badge(cards.showsCard()), '3');
      assert.match(cards.showsCard(), /data-show="you"[^>]*>.*<span class="lab new">For you/);
    });

    it('counts what each pick keeps in the expert view, Needs a hand once it was loaded', () => {
      state.settings.expert = true;
      const n = (id) => (new RegExp(`data-show="${id}"[\\s\\S]*?<span class="n">(\\d*)</span>`).exec(cards.showsCard()) || [])[1];
      // Alerts are no thread of Personal; the other seven are, three of them for you.
      assert.deepEqual([n('you'), n('hand'), n('recent')], ['3', '', '7']);
      // The counts are of the filters' other picks: a customer picked counts its own.
      pick('acme');
      assert.deepEqual([n('you'), n('recent')], ['2', '4']);
      hand.hand.keys = new Map([['a4', {}]]);
      assert.equal(n('hand'), '1');
      hand.hand.keys = new Map();
    });

    it('filters nothing in a team\'s view', () => {
      state.show = 'you';
      state.sort = 'team';
      assert.equal(views.mentionsOn(), false);
      assert.ok(state.data.threads.filter((t) => t.kind !== 'alert').every((t) => views.passes(t)));
    });
  });
});

describe('Following, the personal view\'s card of what you follow', () => {
  beforeEach(() => {
    followed = { tech: ['da'], org: ['globex'], area: ['seo'] };
    const [a1, g1] = state.data.threads;
    a1.tech = ['da'];
    g1.label = { topics: ['seo'] };
  });

  it('gives a thread the values of what it matches of your follows, and every follow a row', () => {
    const [a1, g1, a2] = state.data.threads;
    assert.deepEqual(follows.followKeys(a1), ['tech:da']);
    assert.deepEqual(follows.followKeys(g1), ['area:seo', 'org:globex']);
    assert.deepEqual(follows.followKeys(a2), []);
    assert.deepEqual(follows.myFollows(), ['tech:da', 'area:seo', 'org:globex']);
    assert.equal(follows.followLabel('tech:da'), 'Document Authoring');
    // A thread you follow, by its title; a person by their id while no name is known.
    followed = { thread: ['a3'], person: [8] };
    state.data.threads[4].posters = [8];
    assert.deepEqual(follows.followKeys(state.data.threads[4]), ['person:8', 'thread:a3']);
    assert.equal(follows.followLabel('thread:a3'), 'Thread a3');
  });

  it('lists each follow, bold with unread threads and with the red badge of what waits there', () => {
    const card = cards.simpleFollows();
    const rowsOf = [...card.matchAll(/data-f="follow" data-v="([^"]+)"/g)].map((m) => m[1]);
    // Products, then topics, then customers.
    assert.deepEqual(rowsOf, ['tech:da', 'area:seo', 'org:globex']);
    const row = (v) => new RegExp(`data-v="${v}"[\\s\\S]*?</div>`).exec(card)[0];
    assert.match(row('tech:da'), /<span class="lab new">Document Authoring<\/span>/);
    assert.equal(badge(row('tech:da')), '2');
    assert.equal(badge(row('org:globex')), '1');
    assert.equal(badge(row('area:seo')), null);
  });

  it('filters by what is picked, several at once', () => {
    state.data.threads = state.data.threads.map((t) => ({ ...t, follows: follows.followKeys(t) }));
    views.toggleFilter('follow', 'tech:da', false);
    views.toggleFilter('follow', 'org:globex', false);
    const shown = state.data.threads.filter((t) => views.passes(t)).map((t) => t.thread);
    assert.deepEqual(shown, ['a1', 'g1', 'g2']);
    assert.match(cards.simpleFollows(), /<span class="clear" data-clear="1">Clear<\/span>/);
  });

  it('offers to find something to follow where you follow nothing', () => {
    followed = {};
    assert.match(cards.simpleFollows(), /data-fsugg><span class="logo"><\/span><span class="lab dim">Follow products, topics and customers/);
  });

  it('marks new suggestions on its title, asks for them once, and never while viewing as someone', async () => {
    assert.match(cards.suggestMark(), /class="fsugg" data-fsugg[^>]*>Find more</);
    state.suggestions = { fresh: ['tech:xw', 'area:dns'] };
    await cards.loadSuggested();
    assert.deepEqual(sent.filter(([, u]) => u === '/api/follows/suggest').length, 1);
    assert.match(cards.suggestMark(), /class="fsugg new"[^>]*title="2 new suggestions[^"]*"[^>]*><span class="dot"[^>]*><\/span>2 new</);
    // Asked again only after a while, or when a follow changed.
    await cards.loadSuggested();
    assert.deepEqual(sent.filter(([, u]) => u === '/api/follows/suggest').length, 1);
    await cards.loadSuggested(true);
    assert.deepEqual(sent.filter(([, u]) => u === '/api/follows/suggest').length, 2);
    state.as = 'someone@staff.example';
    assert.equal(cards.suggestMark(), '');
    await cards.loadSuggested(true);
    assert.deepEqual(sent.filter(([, u]) => u === '/api/follows/suggest').length, 2);
  });
});

describe('the suggestions of what to follow, asked', () => {
  const asks = () => sent.filter(([, u]) => u === '/api/follows/suggest').length;
  const renders = () => sent.filter(([w]) => w === 'render').length;
  beforeEach(() => {
    Object.assign(cards.suggested, {
      data: null, at: 0, busy: false, again: false, fails: 0, retryAt: 0,
    });
  });

  it('waits after a failure, longer with each in a row, and keeps the last answer', async () => {
    state.suggestions = { fresh: ['tech:xw'] };
    await cards.loadSuggested();
    assert.equal(asks(), 1);
    cards.suggested.at = 0;
    state.suggestFail = true;
    await cards.loadSuggested();
    assert.equal(asks(), 2);
    // A failure draws nothing, and the renders that follow do not ask again.
    assert.equal(renders(), 1);
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await cards.loadSuggested();
    }
    assert.equal(asks(), 2);
    assert.deepEqual(cards.suggested.data, { fresh: ['tech:xw'] });
    const first = cards.suggested.retryAt - Date.now();
    cards.suggested.retryAt = 0;
    await cards.loadSuggested();
    assert.equal(asks(), 3);
    assert.ok(cards.suggested.retryAt - Date.now() > first);
    // Back: the waiting ends with it.
    state.suggestFail = false;
    cards.suggested.retryAt = 0;
    await cards.loadSuggested();
    assert.equal(asks(), 4);
    assert.deepEqual([cards.suggested.fails, cards.suggested.retryAt], [0, 0]);
  });

  it('asks again once it is back when a follow changed while it was out', async () => {
    let release;
    state.suggestHold = new Promise((r) => {
      release = r;
    });
    const out = cards.loadSuggested();
    await cards.loadSuggested(true);
    assert.equal(asks(), 1);
    state.suggestHold = null;
    release();
    await out;
    await new Promise((r) => {
      setTimeout(r, 0);
    });
    assert.equal(asks(), 2);
    assert.equal(cards.suggested.again, false);
  });
});

describe('Needs a hand', () => {
  const tick = () => new Promise((r) => {
    setTimeout(r, 0);
  });
  /** What the server says of an entry: why it is listed. */
  const info = (o = {}) => ({
    reasons: [{ kind: 'org', target: 'acme', name: 'ACME' }], staff: 0, send: 'person', ...o,
  });
  // Leaving the pick stops the minute's refresh, which would keep the process alive.
  afterEach(() => {
    state.show = 'recent';
    hand.syncHand();
  });
  const on = (keys) => {
    state.show = 'hand';
    hand.hand.keys = new Map(Object.entries(keys));
    hand.hand.status = 'ok';
  };

  it('keeps only the entries the server listed that are overdue', () => {
    const [a1, g1, a2] = state.data.threads;
    g1.fresh = true;
    on({ a1: info(), g1: info(), a2: info() });
    assert.equal(views.passes(a1), true);
    // Listed, but not overdue (the page's threshold says so).
    assert.equal(views.passes(g1), false);
    // Overdue, but not listed.
    assert.equal(views.passes(state.data.threads.find((t) => t.thread === 'a4')), false);
    assert.equal(views.passes(a2), true);
    // In a team's view the pick filters nothing.
    state.sort = 'team';
    assert.equal(views.passes(state.data.threads.find((t) => t.thread === 'a4')), true);
  });

  it('is a flat list in the simple view, with the customer on each row, best score first', () => {
    on({ a1: info(), g1: info(), a2: info() });
    assert.equal(page.grouped(), false);
    state.data.threads.find((t) => t.thread === 'a2').score = 5;
    state.data.threads.find((t) => t.thread === 'a1').score = 1;
    const shown = state.data.threads.filter((t) => views.passes(t));
    assert.deepEqual(hand.handSort(shown).map((t) => t.thread), ['a2', 'a1', 'g1']);
    assert.match(rowOf('a2'), /class="cust"[^>]*>[^<]*ACME/);
    state.show = 'recent';
    assert.equal(page.grouped(), true);
  });

  it('says why a row is here, who answered, what to connect, and has Not for me', () => {
    on({
      a2: info({
        reasons: [{ kind: 'org', target: 'acme', name: 'ACME' }, { kind: 'tech', target: 'da', name: 'Document Authoring' },
          { kind: 'area', target: 'seo', name: 'SEO' }],
        staff: 1,
        connect: true,
      }),
      g1: info({ staff: 2, help: true, reasons: [{ kind: 'thread', target: 'g1', name: 'Thread g1' }] }),
    });
    let r = rowOf('a2');
    assert.match(r, /^<div class="t [^"]*\bhandy\b/);
    assert.match(r, /Because you follow ACME, Document Authoring and SEO/);
    assert.match(r, /1 Adobe reply/);
    assert.match(r, /<a class="hs hc" href="\/api\/auth\/slack\/start"[^>]*>Connect Slack to reply<\/a>/);
    assert.match(r, /<button type="button" class="hno" data-handno="a2"[^>]*>Not for me<\/button>/);
    r = rowOf('g1');
    assert.match(r, /Because you follow this thread/);
    assert.match(r, /2 Adobe replies/);
    assert.match(r, /🛟 noted/);
    assert.doesNotMatch(r, /Connect/);
    // Only in Needs a hand, and not while viewing as someone.
    state.as = 9;
    assert.doesNotMatch(rowOf('a2'), /Not for me/);
    state.as = null;
    state.show = 'recent';
    assert.doesNotMatch(rowOf('a2'), /handy|Because you follow/);
  });

  it('takes a row off with Not for me, and brings it back with its Undo; a refusal keeps it', async () => {
    on({ a1: info(), a2: info() });
    await hand.dismissHand('a2');
    assert.deepEqual(sent, [['POST', '/api/hand/dismiss', { thread: 'a2' }]]);
    assert.equal(views.passes(state.data.threads.find((t) => t.thread === 'a2')), false);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0][1].label, 'Undo');
    await toasts[0][1].run();
    assert.deepEqual(sent[1], ['DELETE', '/api/hand/dismiss', { thread: 'a2' }]);
    assert.equal(views.passes(state.data.threads.find((t) => t.thread === 'a2')), true);
    // Refused: the row stays, and the error is said.
    state.refuse = true;
    await hand.dismissHand('a1');
    assert.equal(views.passes(state.data.threads.find((t) => t.thread === 'a1')), true);
    assert.match(toasts.at(-1)[0], /Could not take it off the list: nope/);
    // Viewing as someone: nothing is sent.
    state.refuse = false;
    state.as = 9;
    const n = sent.length;
    await hand.dismissHand('a1');
    assert.equal(sent.length, n);
  });

  it('keeps the order and the row when the open thread is read (the list stays put)', () => {
    const [a1, , a2] = state.data.threads;
    on({ a1: info(), a2: info() });
    a1.score = 1;
    a2.score = 5;
    const L = piece(
      '/*\n * The thread list stays put',
      '/**\n * Unread only, after a while away',
      'newList, syncList, onList, viewSort, placeRows',
      {
        state,
        scopeOf: () => '~personal',
        whichShow: views.whichShow,
        handOn: views.handOn,
        personal: views.personal,
        passes: views.passes,
        handSort: hand.handSort,
        hand: hand.hand,
        activityOf: (t) => String(t.last_at || t.any_at || ''),
        statusOf: () => 'open',
        sideCount: () => 0,
      },
    );
    const order = () => L.placeRows(L.viewSort(state.data.threads.filter(L.onList)))
      .map((t) => t.thread);
    L.syncList();
    assert.deepEqual(order(), ['a2', 'a1']);
    state.list.seen.add('a2');
    state.list.seen.add('a1');
    // As markRead leaves the open thread: read marks go, and the closeness with them.
    a2.unread = false;
    a2.unseenByAdobe = false;
    a1.mentionedMe = true;
    a1.score = 9;
    assert.deepEqual(order(), ['a2', 'a1']);
    // Not for me takes a seen row off; its Undo puts it back where it was.
    hand.hand.keys.delete('a2');
    assert.deepEqual(order(), ['a1']);
    hand.hand.keys.set('a2', info());
    assert.deepEqual(order(), ['a2', 'a1']);
    // Re-picking sorts afresh.
    state.list = L.newList(state.list.key);
    assert.deepEqual(order(), ['a1', 'a2']);
  });

  // docs/models/HandList.tla, FixScope: switchView moves `state.sort` at once, and `state.data` is
  // the team's until loadInbox ends; Needs a hand's rows are not drawn over it.
  it('draws no hand rows while state.data is not the personal view\'s (Personal, team, Personal)', () => {
    on({ a1: info(), a2: info() });
    assert.match(rowOf('a2'), /\bhandy\b/);
    // Back to Personal from a team: the pick is on, the data is still the team's.
    state.data.personal = false;
    state.data.team = 'team-x';
    assert.equal(views.handOn(), false);
    assert.doesNotMatch(rowOf('a2'), /handy|Not for me|Because you follow/);
    assert.equal(views.passes(state.data.threads.find((t) => t.thread === 'a4')), true);
    // The personal data lands: the pick is on again.
    state.data.personal = true;
    assert.equal(views.handOn(), true);
    assert.match(rowOf('a2'), /\bhandy\b/);
  });

  // docs/models/HandList.tla, FixBusy: an Undo whose DELETE is out, a refresh that lists the entry
  // again, "Not for me" once more, then the DELETE's answer would bring back a row just taken off.
  it('does not dismiss an entry while its undo is out, nor undo while its dismissal is', async () => {
    on({ a1: info(), a2: info() });
    await hand.dismissHand('a2');
    let release;
    state.holdDelete = new Promise((r) => {
      release = r;
    });
    const undone = toasts[0][1].run();
    // A refresh brought the entry back (the server's row is gone).
    hand.hand.keys.set('a2', info());
    await hand.dismissHand('a2');
    assert.equal(sent.filter((x) => x[0] === 'POST').length, 1);
    release();
    await undone;
    assert.equal(hand.hand.keys.has('a2'), true);
    // And an undo while the dismissal's POST is out does nothing.
    sent.length = 0;
    let done;
    state.holdPost = new Promise((r) => {
      done = r;
    });
    const dismissing = hand.dismissHand('a1');
    await hand.undoHand('a1', info());
    assert.deepEqual(sent.map((x) => x[0]), ['POST']);
    done();
    await dismissing;
  });

  it('loads the list, merging entries the inbox has not loaded; a failure is an error, not an empty list', async () => {
    state.show = 'hand';
    state.scores = new Map();
    state.data.people = {};
    const old = { ...state.data.threads[0], thread: 'old1', org: 'acme' };
    state.answer = {
      threads: [
        { ...state.data.threads[0], hand: info({ staff: 1 }), help: true },
        { ...old, hand: info() },
      ],
    };
    await hand.syncHand();
    await tick();
    assert.deepEqual(sent[0], ['GET', '/api/inbox?view=hand']);
    assert.equal(hand.hand.status, 'ok');
    assert.deepEqual([...hand.hand.keys.keys()], ['a1', 'old1']);
    assert.equal(hand.hand.keys.get('a1').staff, 1);
    assert.equal(hand.hand.keys.get('a1').help, true);
    assert.equal(hand.hand.keys.get('old1').help, false);
    // Added once to the inbox's own list; the entry it already had stays as it was.
    assert.equal(state.data.threads.filter((t) => t.thread === 'old1').length, 1);
    assert.equal(state.data.threads.filter((t) => t.thread === 'a1').length, 1);
    // A failure: the error state, the list is not taken for empty.
    hand.hand.status = 'idle';
    state.answer = Object.assign(new Error('503'), { status: 503 });
    await hand.syncHand();
    await tick();
    assert.equal(hand.hand.status, 'error');
    assert.equal(hand.hand.keys.size, 0);
    assert.match(hand.handEmpty(), /data-handretry/);
    // Not asked while it is another pick.
    state.show = 'you';
    sent.length = 0;
    hand.hand.status = 'idle';
    hand.syncHand();
    assert.deepEqual(sent, []);
  });

  it('refreshes what an entry already in the inbox shows, and keeps the viewer\'s reads', async () => {
    state.show = 'hand';
    state.scores = new Map();
    state.data.people = {};
    const mine = state.data.threads.find((t) => t.thread === 'a1');
    // The page's stub for overdue is `!fresh`: the old timestamp is overdue, the new is not.
    Object.assign(mine, { fresh: false, last_at: '2020-01-01T00:00:00.000Z', unread: true });
    // The customer wrote again, in an entry the inbox's page holds as it was yesterday.
    const stamp = '2026-11-05T09:00Z';
    state.answer = {
      threads: [{
        ...mine,
        last_at: stamp,
        any_at: stamp,
        waiting_on: 'us',
        label: { urgency: 1 },
        signals: [{ signal: 'help', staff: 1, person: 99 }],
        fresh: true,
        unread: false,
        hand: info(),
      }],
    };
    const before = mine.last_at;
    on({ a1: info() });
    assert.equal(hand.handKeeps(mine), true);
    hand.hand.status = 'idle';
    await hand.syncHand();
    await tick();
    const now = state.data.threads.find((t) => t.thread === 'a1');
    assert.notEqual(before, stamp);
    assert.equal(now.last_at, stamp);
    assert.equal(now.waiting_on, 'us');
    assert.deepEqual(now.label, { urgency: 1 });
    assert.equal(now.signals.length, 1);
    // No longer overdue once refreshed; the viewer's read marks stay.
    assert.equal(hand.handKeeps(now), false);
    assert.equal(now.unread, true);
    assert.equal(now.hand, undefined);
    assert.equal(state.data.threads.filter((t) => t.thread === 'a1').length, 1);
    assert.equal(hand.hand.keys.get('a1').help, false);
  });

  // A hand refresh whose answer read an unread reply from 11:00 while the viewer read the thread
  // through it (markRead: `readsSent` and seeRead; the list's own timestamp stays at 10:00).
  describe('a read made while the hand request was out', () => {
    const reply = '2026-11-05T11:00Z';
    const run = async (readThrough) => {
      state.show = 'hand';
      state.scores = new Map();
      state.data.people = {};
      state.me = { id: ME };
      const mine = state.data.threads.find((t) => t.thread === 'a1');
      Object.assign(mine, { mentionedTeam: [], readers: [] });
      state.answer = {
        threads: [{
          ...mine, last_at: reply, any_at: reply, unread: true, unreadMentions: 1, hand: info(),
        }],
      };
      let release;
      state.hold = new Promise((r) => {
        release = r;
      });
      on({ a1: info() });
      hand.hand.status = 'idle';
      hand.syncHand();
      // Read while the request is out.
      reads.readsSent.set('a1', { at: readThrough, until: Date.now() + 30000 });
      reads.seeRead(mine);
      release();
      state.hold = null;
      await tick();
      return state.data.threads.find((t) => t.thread === 'a1');
    };
    it('stays read when the answer\'s activity is at or before the read', async () => {
      const now = await run(reply);
      assert.equal(now.last_at, reply);
      assert.equal(now.unread, false);
      assert.equal(now.unreadMentions, 0);
    });
    it('is unread when activity came in beyond the read', async () => {
      const now = await run('2026-11-05T10:30Z');
      assert.equal(now.last_at, reply);
      assert.equal(now.unread, true);
    });
  });

  // docs/models/HandList.tla, FixWho: a dismissal or undo answers for the identity that sent it.
  describe('a dismissal or undo answered after the viewer changed', () => {
    it('does not remove the entry from the list of the person viewed as', async () => {
      on({ a1: info(), a2: info() });
      let done;
      state.holdPost = new Promise((r) => {
        done = r;
      });
      const dismissing = hand.dismissHand('a2');
      // Viewing as another person: their own list, which has the entry.
      state.as = 9;
      hand.hand.keys = new Map([['a2', info()]]);
      done();
      await dismissing;
      assert.equal(hand.hand.keys.has('a2'), true);
      assert.equal(toasts.length, 0);
      state.holdPost = null;
    });
    it('does not put the entry back into the list of the person viewed as', async () => {
      on({ a1: info(), a2: info() });
      await hand.dismissHand('a2');
      let release;
      state.holdDelete = new Promise((r) => {
        release = r;
      });
      const undone = toasts[0][1].run();
      state.as = 9;
      hand.hand.keys = new Map();
      release();
      await undone;
      assert.equal(hand.hand.keys.has('a2'), false);
      // The server's DELETE was sent all the same.
      assert.equal(sent.at(-1)[0], 'DELETE');
      state.holdDelete = null;
    });
    it('still applies for the same identity', async () => {
      on({ a1: info(), a2: info() });
      await hand.dismissHand('a2');
      assert.equal(hand.hand.keys.has('a2'), false);
      await toasts[0][1].run();
      assert.equal(hand.hand.keys.has('a2'), true);
    });
  });

  it('asks again once the personal data is in, when a reply came for a stale scope', async () => {
    state.show = 'hand';
    state.answer = { threads: [{ ...state.data.threads[0], hand: info() }] };
    const personal = state.data;
    state.data = { ...personal, scope: 'platform' };
    // Mid-switch: the team's data is still on screen, so nothing is asked.
    hand.syncHand();
    assert.deepEqual(sent, []);
    // Asked on personal data, which is replaced by a team's before the reply comes.
    state.data = personal;
    let release;
    state.hold = new Promise((r) => {
      release = r;
    });
    hand.syncHand();
    state.data = { ...personal, scope: 'platform' };
    release();
    await tick();
    assert.equal(hand.hand.status, 'idle');
    // The personal data comes in again; the render asks anew and the list is not left loading.
    state.hold = null;
    state.data = personal;
    sent.length = 0;
    hand.syncHand();
    await tick();
    assert.equal(sent.length, 1);
    assert.equal(hand.hand.status, 'ok');
    assert.deepEqual([...hand.hand.keys.keys()], ['a1']);
  });

  it('restarts a reply dropped for a stale scope from the render that follows', async () => {
    state.show = 'hand';
    state.answer = { threads: [{ ...state.data.threads[0], hand: info() }] };
    const personal = state.data;
    let release;
    state.hold = new Promise((r) => {
      release = r;
    });
    hand.syncHand();
    state.data = { ...personal, scope: 'platform' };
    release();
    await tick();
    state.hold = null;
    state.data = personal;
    await hand.syncHand();
    await tick();
    assert.equal(hand.hand.status, 'ok');
  });

  it('says an error, not the empty list, when a refresh fails after an empty load', async () => {
    state.show = 'hand';
    state.answer = { threads: [] };
    await hand.syncHand();
    await tick();
    assert.match(hand.handEmpty(), /Nothing in what you follow/);
    state.answer = Object.assign(new Error('503'), { status: 503 });
    await hand.loadHand(true);
    assert.equal(hand.hand.failed, true);
    assert.match(hand.handEmpty(), /Could not load what needs a hand \(503\)\. <button[^>]*data-handretry>Try again/);
    assert.doesNotMatch(hand.handEmpty(), /Nothing in what you follow/);
    // A later success clears it.
    state.answer = { threads: [] };
    hand.hand.status = 'idle';
    await hand.syncHand();
    await tick();
    assert.equal(hand.hand.failed, false);
    assert.match(hand.handEmpty(), /Nothing in what you follow/);
  });

  it('keeps the rows, with an error note, when a refresh fails', async () => {
    on({ a1: info() });
    state.answer = Object.assign(new Error('503'), { status: 503 });
    await hand.loadHand(true);
    assert.equal(hand.hand.failed, true);
    assert.deepEqual([...hand.hand.keys.keys()], ['a1']);
    assert.equal(hand.hand.status, 'ok');
    assert.match(hand.handNote(), /Could not load what needs a hand \(503\)\. <button[^>]*data-handretry>Try again/);
  });

  it('says a failure, with a retry, and never that nothing needs a hand', () => {
    on({});
    hand.hand.status = 'error';
    hand.hand.error = '503';
    assert.match(hand.handEmpty(), /Could not load what needs a hand \(503\)\. <button[^>]*data-handretry>Try again/);
    assert.doesNotMatch(hand.handEmpty(), /Nothing in what you follow/);
    hand.hand.status = 'loading';
    assert.doesNotMatch(hand.handEmpty(), /Nothing in what you follow/);
    hand.hand.status = 'ok';
    assert.match(hand.handEmpty(), /Nothing in what you follow needs a hand right now\./);
    assert.match(hand.handEmpty(), /data-handfind>Find something to follow/);
  });
});
