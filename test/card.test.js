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
import {
  briefOf, cardDocument, cardFacts, cardImages, cardPng, cardResponse, cardToken, initialsOf,
  inRanges, LEVELS, previewPage, readCardToken, reducedFacts, reducedOf, REQUEST_TITLES,
  teamsPreview, TEAMS_PREVIEW_RANGES, unfurlBlocks, unfurlerPreview,
} from '../src/card.js';
import {
  audienceOf, MAX_LOOKUPS, MAX_MEMBERS, unfurlOnEvent,
} from '../src/unfurl.js';
import { seal } from '../src/post.js';
import { KINDS, requestKey } from '../src/requestkeys.js';
import { threadHref } from '../src/address.js';
import { d1 } from './d1.js';

const ORIGIN = 'https://inbox.example';
const KEY = 'teams:T1:G1:C1:100';
const URL_OF = `${ORIGIN}/inbox/@edge/teams/acme/T1:G1:C1:100`;
const TITLE = 'Page <b>properties</b> & saves';
const AUTHOR = 'Pat Example';
const CHANNEL = 'acme-support';

/** A D1 with thread KEY of customer acme, filed under team edge, and its people. */
function world() {
  const db = d1({
    teams: [{ slug: 'edge', name: 'Edge' }],
    people: [
      {
        id: 1, email: 'dana@adobe.example', name: 'Dana', staff: 1, teams: ['edge'],
      },
      {
        id: 2, email: 'kim@outside.example', name: 'Kim', staff: 0,
      },
    ],
  });
  const at = (min) => new Date(Date.parse('2026-12-10T14:30:00Z') - min * 60000).toISOString();
  db.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
      path, messages, updated_at, root_at, last_at, any_at, last_staff, last_author, channel_name)
    VALUES (?, 'teams', 'T1', 'G1:C1', '100', 'acme', 'edge', 'channel', 'p', 3, ?, ?, ?, ?, 0, ?, 'General')`)
    .run(KEY, at(0), at(60), at(5), at(5), AUTHOR);
  db.sqlite.prepare(`INSERT INTO labels (thread, labeled_through, model, labeled_at, title, kind,
      urgency, next_actor, resolved_p) VALUES (?, ?, 'm', ?, ?, 'incident', 2.2, 'us', 0.01)`)
    .run(KEY, at(5), at(5), TITLE);
  db.sqlite.prepare("INSERT INTO orgs (slug, name, icon, updated_at) VALUES ('acme', 'Acme Corp', 'acme.example', ?)").run(at(0));
  // The authors of its messages: a customer with a picture, Adobe's with none.
  db.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, avatar, staff, fetched_at)
    VALUES ('teams', 'T1', 'a', 'person', ?, 'https://pics.example/a.png', 0, ?)`).run(AUTHOR, at(0));
  db.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, staff, fetched_at)
    VALUES ('teams', 'T1', 'b', 'person', 'Dana Example', 1, ?)`).run(at(0));
  db.sqlite.prepare(`INSERT INTO channels (source, tenant, channel_id, name, group_name, fetched_at)
    VALUES ('teams', 'T1', 'G1:C1', 'General', ?, ?)`).run(CHANNEL, at(0));
  const posts = [
    ['100', 'teams:T1:a', AUTHOR, 0, 50], ['101', 'teams:T1:b', 'Dana Example', 1, 30],
    ['102', 'teams:T1:a', AUTHOR, 0, 5],
  ];
  for (const [id, key, author, staff, min] of posts) {
    db.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key,
        author, staff, counted) VALUES ('teams', 'T1', 'G1:C1', ?, ?, ?, ?, ?, ?, 1)`)
      .run(id, KEY, at(min), key, author, staff);
  }
  // Slack: Dana's account (staff), a guest's, and a channel a customer wrote in.
  const identity = (user, person, staff, guest, email) => db.sqlite.prepare(`INSERT INTO identities
      (source, tenant, user_id, kind, person, staff, guest, email, fetched_at)
    VALUES ('slack', 'E1', ?, 'person', ?, ?, ?, ?, ?)`).run(user, person, staff, guest, email, at(0));
  identity('UDANA', 1, 1, 0, 'dana@adobe.example');
  identity('UGUEST', null, 0, 1, 'g@outside.example');
  identity('UKIM', 2, 0, 0, 'kim@outside.example');
  db.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, staff, counted,
      author_kind) VALUES ('slack', 'E1', 'CCUSTOMER', '1.1', 'slack:E1:CCUSTOMER:1.1', ?, 0, 1, 'person')`)
    .run(at(10));
  return db;
}

const envOf = (db, extra = {}) => ({
  DB: db,
  TOKEN_KEY: 'k'.repeat(43),
  PUBLIC_ORIGIN: ORIGIN,
  STAFF_DOMAINS: 'adobe.example',
  SLACK_BOT_TOKEN: 'xoxb-test',
  BROWSER_RUN_TOKEN: 'br',
  BROWSER_RUN_ACCOUNT: 'a'.repeat(32),
  ...extra,
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

/** A fetch that answers Browser Run with a PNG and Slack as `slack` says, and keeps the calls. */
function fakeFetch(slack = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url: u, body: init.body });
    if (u.pathname.endsWith('/browser-run/screenshot')) {
      return new Response(PNG, { headers: { 'content-type': 'image/png', 'x-browser-ms-used': '120' } });
    }
    const method = u.pathname.replace('/api/', '');
    const auth = new Headers(init.headers || {}).get('authorization') || '';
    const answer = typeof slack[method] === 'function' ? slack[method](u.searchParams, auth) : slack[method];
    return Response.json(answer || { ok: false, error: 'unexpected' });
  };
  return { fetch, calls };
}

describe('card tokens', () => {
  it('say which thread and level, and nothing someone else signed', async () => {
    const env = envOf(null);
    const token = await cardToken(env, KEY, 'brief');
    assert.deepEqual(await readCardToken(env, token), { thread: KEY, level: 'brief' });
    // The brief card's token does not open the full one, nor another key's.
    const [body, mac] = token.split('.');
    const full = Buffer.from(JSON.stringify({ t: KEY, l: 'full' })).toString('base64url');
    assert.equal(await readCardToken(env, `${full}.${mac}`), null);
    assert.equal(await readCardToken({ TOKEN_KEY: 'other' }, token), null);
    assert.equal(await readCardToken(env, `${body}.x`), null);
    assert.equal(await readCardToken(env, ''), null);
    await assert.rejects(cardToken(env, KEY, 'secret'), /no card level/);
  });

  it('show a full card for 30 days, a brief one for as long as the thread is there', async () => {
    const env = envOf(null);
    const then = Date.parse('2026-12-01T00:00:00Z');
    const day = 24 * 60 * 60 * 1000;
    const full = await cardToken(env, KEY, 'full', then);
    assert.deepEqual(await readCardToken(env, full, then + 29 * day), { thread: KEY, level: 'full' });
    assert.equal(await readCardToken(env, full, then + 31 * day), null);
    const brief = await cardToken(env, KEY, 'brief', then);
    assert.deepEqual(await readCardToken(env, brief, then + 365 * day), { thread: KEY, level: 'brief' });
  });
});

describe('cardFacts', () => {
  it('reads what the card says of a thread, and its place for who may see it', async () => {
    const f = await cardFacts({ DB: world() }, KEY);
    assert.equal(f.title, TITLE);
    assert.deepEqual(f.org, { slug: 'acme', name: 'Acme Corp', type: 'customer' });
    assert.equal(f.group, CHANNEL);
    assert.equal(f.kind, 'incident');
    assert.equal(f.urgency, 'high');
    assert.equal(f.waiting, 'us');
    assert.equal(f.resolved, false);
    assert.equal(f.messages, 3);
    assert.equal(f.people, 2);
    assert.equal(f.lastAt, '2026-12-10T14:25:00.000Z');
    assert.equal(f.lastStaff, false);
    assert.equal(f.lastAuthor, AUTHOR);
    assert.equal(f.place.channel_id, 'G1:C1');
    assert.equal(f.icon, 'acme.example');
    assert.deepEqual(f.faces.map((p) => [p.avatar, p.initials, p.adobe]).toSorted(), [
      [null, 'DE', true], ['https://pics.example/a.png', 'PE', false],
    ]);
    assert.equal(await cardFacts({ DB: world() }, 'teams:nope'), null);
  });

  it('show the favicon of a customer\'s usual mail domain where it has no icon, as the inbox does', async () => {
    const db = world();
    db.sqlite.prepare("UPDATE orgs SET icon = NULL WHERE slug = 'acme'").run();
    db.sqlite.prepare(`INSERT INTO identities (source, tenant, user_id, kind, name, email, staff, fetched_at)
      VALUES ('teams', 'T1', 'c', 'person', 'Sam Example', 'sam@acme-mail.example', 0, ?)`).run('2026-12-10T14:00:00Z');
    db.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key,
        author, staff, counted) VALUES ('teams', 'T1', 'G1:C1', '103', ?, ?, 'teams:T1:c', 'Sam Example', 0, 1)`)
      .run(KEY, '2026-12-10T14:28:00Z');
    const env = { DB: db, STAFF_DOMAINS: 'adobe.example' };
    assert.equal((await cardFacts(env, KEY)).icon, 'acme-mail.example');
    assert.equal(briefOf(await cardFacts(env, KEY)).icon, 'acme-mail.example');
    // Without one either, none.
    db.sqlite.prepare("DELETE FROM messages WHERE id = '103'").run();
    assert.equal((await cardFacts(env, KEY)).icon, null);
  });

  it('counts the agent\'s posts, as the inbox shows them, and says an open thread is open', async () => {
    const db = world();
    // The agent answered last, after Adobe's own person: nobody's turn, and the thread is open.
    db.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key,
        author, staff, counted, author_kind) VALUES ('teams', 'T1', 'G1:C1', '103', ?, ?, 'teams:T1:bot',
        'opspile agent', 1, 0, 'bot')`).run(KEY, '2026-12-10T14:29:00Z');
    db.sqlite.prepare("UPDATE threads SET last_staff = 1, last_author = 'Dana Example' WHERE thread = ?").run(KEY);
    db.sqlite.prepare("UPDATE labels SET kind = 'request' WHERE thread = ?").run(KEY);
    const f = await cardFacts({ DB: db }, KEY);
    assert.equal(f.waiting, 'nobody');
    assert.equal(f.people, 3);
    assert.equal(f.lastAuthor, 'opspile agent');
    assert.equal(f.lastAt, '2026-12-10T14:29:00Z');
    const brief = cardDocument(briefOf(f), 'brief', '');
    assert.match(brief, /<h1 class="title state">Open request<\/h1>/);
    assert.doesNotMatch(brief, /Nothing pending/);
    assert.doesNotMatch(brief, /k-request/);
    assert.match(brief, /last from Adobe, Dec 10, 14:29 UTC/);
    assert.match(cardDocument(f, 'full', ''), /<span class="badge state">Open<\/span>/);
    assert.match(previewPage(briefOf(f)), /<meta property="og:title" content="Acme Corp: Open request">/);
  });

  it('leaves platform notices out, and calls a bot that is not Adobe\'s a bot', async () => {
    const db = world();
    const post = (id, at, key, author, kind) => db.sqlite.prepare(`INSERT INTO messages (source, tenant,
        channel_id, id, thread, at, author_key, author, staff, counted, author_kind)
      VALUES ('teams', 'T1', 'G1:C1', ?, ?, ?, ?, ?, 0, 0, ?)`).run(id, KEY, at, key, author, kind);
    post('103', '2026-12-10T14:28:00Z', 'teams:T1:other', 'Build Bot', 'bot');
    // A meeting that ended, after it: no author, no participant, not the last message.
    post('104', '2026-12-10T14:29:00Z', null, 'Microsoft Teams', 'system');
    const f = await cardFacts({ DB: db }, KEY);
    assert.equal(f.lastAuthor, 'Build Bot');
    assert.equal(f.lastAt, '2026-12-10T14:28:00Z');
    assert.equal(f.people, 3);
    assert.ok(!f.faces.some((p) => p.initials === 'MT'));
    assert.match(cardDocument(f, 'full', ''), /last from Build Bot \(bot\)/);
    assert.match(cardDocument(briefOf(f), 'brief', ''), /last from a bot,/);
  });

  it('keeps out of the brief card what anyone wrote or is called', async () => {
    const f = await cardFacts({ DB: world() }, KEY);
    const brief = briefOf(f);
    for (const field of ['title', 'channel', 'group', 'lastAuthor', 'tech', 'place', 'faces']) {
      assert.ok(!(field in brief), field);
    }
    const html = cardDocument(brief, 'brief', '');
    assert.doesNotMatch(html, /properties|Pat Example|acme-support|General/);
    assert.match(html, /Waiting on Adobe/);
    assert.match(html, /Acme Corp/);
  });
});

describe('cardDocument', () => {
  it('writes every word as text, never as markup', async () => {
    const f = await cardFacts({ DB: world() }, KEY);
    const html = cardDocument(f, 'full', 'p { color: var(--x); }');
    assert.match(html, /^<!doctype html>\n<html class="spectrum" lang="en">/);
    assert.match(html, /<style>p \{ color: var\(--x\); \}<\/style>/);
    assert.match(html, /Page &#x3C;b>properties&#x3C;\/b> &#x26; saves/);
    assert.doesNotMatch(html, /<b>/);
    assert.match(html, /last from Pat Example \(customer\)/);
  });
});

describe('the card\'s pictures', () => {
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
  const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const fetchOf = (answers) => async (url) => {
    const a = answers[String(url)];
    return a ? new Response(a, { headers: { 'content-type': 'image/png' } }) : new Response('', { status: 404 });
  };

  it('are the icon and the faces\' pictures as data: addresses, and none for a missing or unsafe one', async () => {
    const f = {
      org: { slug: 'acme', name: 'Acme Corp' },
      icon: 'https://icons.example/acme.png',
      faces: [
        { avatar: 'https://pics.example/a.png', initials: 'PE' },
        { avatar: 'https://pics.example/svg', initials: 'SV' },
        { avatar: 'https://pics.example/gone', initials: 'GO' },
        { avatar: null, initials: 'DE', adobe: true },
      ],
    };
    const fetch = fetchOf({
      'https://icons.example/acme.png': PNG_BYTES, 'https://pics.example/a.png': PNG_BYTES, 'https://pics.example/svg': SVG,
    });
    const images = await cardImages(f, 'full', { fetch, cache: null });
    assert.match(images.icon, /^data:image\/png;base64,/);
    assert.deepEqual(images.faces.map((x) => (x ? 'pic' : null)), ['pic', null, null, null]);
    // The brief card has the icon, never faces.
    assert.deepEqual((await cardImages(f, 'brief', { fetch, cache: null })).faces, []);
    const html = cardDocument({ ...f, people: 6, messages: 1 }, 'full', '', images);
    assert.match(html, /<img class="icon" src="data:image\/png;base64,[^"]+" alt="">/);
    assert.equal((html.match(/<span class="face"><img src="data:/g) || []).length, 1);
    assert.match(html, /<span class="face none">SV<\/span><span class="face none">GO<\/span><span class="face adobe none">DE<\/span><span class="face more">\+2<\/span>/);
    // With the faces drawn, the line does not count the people again.
    assert.doesNotMatch(html, /6 people/);
    assert.doesNotMatch(html, /svg/);
    // Without them, the page names the pictures' addresses: what the picture is kept by.
    assert.match(cardDocument(f, 'full', ''), /src="https:\/\/pics\.example\/a\.png"/);
    assert.doesNotMatch(cardDocument(briefOf({ ...f, people: 2 }), 'brief', ''), /face/);
  });

  it('takes a name\'s initials, in any script', () => {
    assert.equal(initialsOf('Pat Q. Example'), 'PE');
    assert.equal(initialsOf('dana'), 'D');
    assert.equal(initialsOf('山田 太郎'), '山太');
    assert.equal(initialsOf(''), '?');
  });
});

describe('unfurlBlocks', () => {
  it('is the card and a line with the link, in Slack mrkdwn that says no more than it means', async () => {
    const f = await cardFacts({ DB: world() }, KEY);
    const [image, line] = unfurlBlocks(f, { url: `${URL_OF}?a=1&b=<2>`, image: 'https://img' });
    assert.equal(image.type, 'image');
    assert.equal(image.image_url, 'https://img');
    assert.match(image.alt_text, /Page <b>properties/);
    assert.match(line.elements[0].text, /^\*<https:\/\/inbox\.example\/\S+\?a=1&amp;b=&lt;2&gt;\|Open in opspile>\* · Waiting on Adobe · 3 messages · last message <!date\^\d+\^/);
    // Without a picture: the title as the link, in text.
    const [section] = unfurlBlocks(f, { url: URL_OF });
    assert.match(section.text.text, /\|Page &lt;b&gt;properties&lt;\/b&gt; &amp; saves>\*\nAcme Corp · Teams · acme-support › General · @edge/);
  });
});

describe('Teams link previews', () => {
  const teams = { 'cf-connecting-ip': '52.112.95.133' };
  const request = (headers, method = 'GET') => new Request(URL_OF, { method, headers });
  const noAccess = async () => null;

  it('come from Teams\' addresses only', () => {
    assert.deepEqual(TEAMS_PREVIEW_RANGES, ['52.112.0.0/14', '52.122.0.0/15']);
    assert.ok(inRanges('52.112.95.133', TEAMS_PREVIEW_RANGES));
    assert.ok(inRanges('52.123.189.140', TEAMS_PREVIEW_RANGES));
    assert.ok(!inRanges('52.116.0.1', TEAMS_PREVIEW_RANGES));
    assert.ok(!inRanges('3.238.133.253', TEAMS_PREVIEW_RANGES));
    assert.ok(!inRanges('2603:1063::1', TEAMS_PREVIEW_RANGES));
    assert.ok(!inRanges(null, TEAMS_PREVIEW_RANGES));
  });

  it('get the brief card in Open Graph tags, and everyone else the page', async () => {
    const env = envOf(world());
    const res = await teamsPreview(request(teams), env, new URL(URL_OF), { access: noAccess });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const html = await res.text();
    assert.match(html, /<meta property="og:title" content="Acme Corp: Waiting on Adobe">/);
    assert.match(html, /<meta property="og:description" content="Incident · High urgency · 3 messages · Teams · last Dec 10, 14:25 UTC">/);
    assert.doesNotMatch(html, /properties|Pat Example|acme-support/);
    const image = /property="og:image" content="([^"]+)"/.exec(html)[1];
    assert.ok(image.startsWith(`${ORIGIN}/card/`));
    const token = image.slice(`${ORIGIN}/card/`.length, -'.png'.length);
    assert.deepEqual(await readCardToken(env, token), { thread: KEY, level: 'brief' });
    // Another address, a signed-in person, a POST: the page as before.
    assert.equal(await teamsPreview(request({ 'cf-connecting-ip': '3.238.133.253' }), env, new URL(URL_OF), { access: noAccess }), null);
    assert.equal(await teamsPreview(request(teams), env, new URL(URL_OF), { access: async () => ({ email: 'x' }) }), null);
    assert.equal(await teamsPreview(request(teams, 'POST'), env, new URL(URL_OF), { access: noAccess }), null);
    // An address that is no thread: the inbox's name only.
    const other = await teamsPreview(request(teams), env, new URL(`${ORIGIN}/inbox/admin`), { access: noAccess });
    assert.match(await other.text(), /<meta property="og:title" content="opspile">/);
    assert.doesNotMatch(previewPage(null), /og:image/);
  });
});

describe('previews of unfurlers known by their user agent', () => {
  const UA = 'Mozilla/5.0 (DoubbleVision Unfurler +https://github.com/trieloff/bb)';
  const ask = (env, path, { ua = UA, method = 'GET', ip = '192.0.2.1' } = {}) => {
    const url = `${ORIGIN}/preview${path}`;
    const headers = { 'cf-connecting-ip': ip, ...(ua ? { 'user-agent': ua } : {}) };
    return unfurlerPreview(new Request(url, { method, headers }), env, new URL(url));
  };
  const PATH = URL_OF.slice(ORIGIN.length);
  const tokenIn = (html) => /property="og:image" content="[^"]+\/card\/([^"]+)\.png"/.exec(html)[1];
  const answer = async (res) => ({
    status: res.status, headers: [...res.headers], body: await res.text(),
  });
  const addressTag = (path) => `<meta property="og:url" content="${ORIGIN}${path}">`;
  // What opspile makes of the thread, and anyone's words or names; the styles are left out.
  const FORBIDDEN = new RegExp(['@?\\bedge\\b', 'secur', 'incident', 'alert', 'critical', 'urgen', 'waiting',
    'resolved', 'open', 'pending', 'adobe', 'the customer', '\\bbot\\b', 'participant', 'people',
    'properties', 'Pat', 'Dana', 'acme-support', 'General', 'Universal Editor', 'class="[^"]*\\bs-',
    'badge', 'face', 'state', 'team"'].join('|'), 'i');
  const secret = (over = '') => {
    const db = world();
    db.sqlite.prepare(`UPDATE labels SET kind = 'security', urgency = 3, tech = '{"Universal Editor":0.99}' ${over}`).run();
    return db;
  };

  it('say the customer, the platform, how many messages and when, and nothing else', async () => {
    const dbs = {
      waiting: secret(),
      resolved: secret(', resolved_p = 0.99, next_actor = \'nobody\''),
      alert: secret(),
    };
    dbs.alert.sqlite.prepare("UPDATE threads SET kind = 'alert'").run();
    const states = { waiting: /Waiting on Adobe/, resolved: /Resolved/, alert: /Alert/ };
    const docs = new Set();
    for (const [name, db] of Object.entries(dbs)) {
      const env = envOf(db);
      /* eslint-disable no-await-in-loop */
      // The brief card does say it: the thread has what the reduced card must not.
      const full = await cardFacts(env, KEY);
      assert.match(cardDocument(briefOf(full), 'brief', ''), states[name]);
      const page = await (await ask(env, PATH)).text();
      assert.match(page, /<meta property="og:title" content="Acme Corp thread on Teams">/);
      assert.match(page, /<meta property="og:description" content="3 messages · last Dec 10, 14:25 UTC">/);
      const token = tokenIn(page);
      // The address it was asked with names the team, which whoever asks has already.
      assert.doesNotMatch(page.replace(token, '').replace(addressTag(PATH), ''), FORBIDDEN, name);
      assert.deepEqual(await readCardToken(env, token), { thread: KEY, level: 'reduced' });
      const f = await reducedFacts(env, KEY);
      assert.deepEqual(f, {
        platform: 'teams', org: { name: 'Acme Corp' }, icon: 'acme.example', messages: 3, lastAt: '2026-12-10T14:25:00.000Z',
      });
      // The page of the picture too, even if it were given the full card's facts.
      for (const facts of [f, reducedOf(full), full]) {
        const doc = cardDocument(facts, 'reduced', '');
        assert.match(doc, /<h1 class="title">Acme Corp thread on Teams<\/h1>/);
        assert.doesNotMatch(doc, FORBIDDEN, name);
        docs.add(doc);
      }
      assert.doesNotMatch(previewPage(full, { level: 'reduced' }), FORBIDDEN, name);
      /* eslint-enable no-await-in-loop */
    }
    // Whatever its state, the same card.
    assert.equal(docs.size, 1);
  });

  it('name no customer where no rule files the channel under one', async () => {
    const db = world();
    db.sqlite.prepare("UPDATE threads SET org = '_unassigned'").run();
    const page = await (await ask(envOf(db), PATH)).text();
    assert.match(page, /og:title" content="Thread on Teams"/);
    assert.doesNotMatch(page, /unassigned/);
  });

  it('are of the thread asked for, not of the group opspile put it in', async () => {
    const db = world();
    db.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        path, messages, updated_at, root_at, last_at, any_at, logical_thread)
      SELECT 'teams:T1:G1:C1:200', source, tenant, channel_id, '200', org, team, kind, path, 1,
        updated_at, '2026-12-10T14:28:00.000Z', last_at, any_at, thread FROM threads`).run();
    db.sqlite.prepare(`INSERT INTO messages (source, tenant, channel_id, id, thread, at, author_key,
        author, staff, counted) VALUES ('teams', 'T1', 'G1:C1', '200', 'teams:T1:G1:C1:200',
        '2026-12-10T14:28:00.000Z', 'teams:T1:a', ?, 0, 1)`).run(AUTHOR);
    const env = envOf(db);
    assert.equal((await cardFacts(env, KEY)).messages, 4);
    assert.equal((await reducedFacts(env, KEY)).messages, 3);
    const page = await (await ask(env, PATH.replace('C1:100', 'C1:200'))).text();
    assert.match(page, /content="1 message · last Dec 10, 14:28 UTC"/);
    assert.equal((await readCardToken(env, tokenIn(page))).thread, 'teams:T1:G1:C1:200');
  });

  it('answer alike for what is not there, what has no card and any other page', async () => {
    const db = world();
    db.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team, kind,
        path, messages, updated_at) SELECT 'teams:T1:G1:C1:300', source, tenant, channel_id, '300', org,
        team, kind, path, 0, updated_at FROM threads`).run();
    const env = envOf(db);
    // Alike but for the address they were asked with, each its own.
    const alike = async (path) => {
      const { body, ...rest } = await answer(await ask(env, path));
      assert.ok(body.includes(addressTag(path)), path);
      return { ...rest, body: body.replace(addressTag(path), '') };
    };
    const missing = await alike(PATH.replace('C1:100', 'C1:999'));
    assert.equal(missing.status, 200);
    assert.match(missing.body, /<meta property="og:title" content="opspile">/);
    assert.doesNotMatch(missing.body, /og:image/);
    for (const path of [
      PATH.replace('C1:100', 'C1:300'), '/inbox/@admin/request/-/nokind:1', '/inbox',
      '/inbox/@edge', '/inbox/@edge/teams/acme', '/inbox/admin/teams/edge', '/inbox/topics', '/inbox/no/such/page',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await alike(path), missing, path);
    }
    // A thread's page has the same status and headers, and reads the address of before too.
    const there = await answer(await ask(env, `/inbox?team=edge&t=${KEY}`));
    assert.deepEqual([there.status, there.headers], [missing.status, missing.headers]);
    assert.match(there.body, /Acme Corp thread on Teams/);
  });

  it('name the inbox\'s own address of what was asked for, there or not', async () => {
    // On PUBLIC_ORIGIN, whatever host was asked.
    const env = envOf(world(), { PUBLIC_ORIGIN: 'https://public.example/' });
    for (const path of [PATH, PATH.replace('C1:100', 'C1:999'), '/inbox/topics']) {
      for (const query of ['', '?a=1&b=%22%3E']) {
        // eslint-disable-next-line no-await-in-loop
        const page = await (await ask(env, `${path}${query}`)).text();
        const [, address] = /<meta property="og:url" content="([^"]*)">/.exec(page);
        assert.equal(address.replaceAll('&#x26;', '&'), `https://public.example${path}${query}`);
        assert.doesNotMatch(page, /\/preview/);
      }
    }
  });

  it('say of a request which kind it is, as its address does, and look nothing up', async () => {
    const untouched = new Proxy({}, { get: () => assert.fail('D1 was asked') });
    const env = envOf(untouched);
    const page = async (path, e = env) => {
      const { body, ...rest } = await answer(await ask(e, path));
      const tag = addressTag(path.replaceAll('&', '&#x26;'));
      assert.ok(body.includes(tag), path);
      return { ...rest, body: body.replace(tag, '') };
    };
    const link = (kind, id) => threadHref({ team: 'admin', org: `_request-${kind}`, thread: requestKey(kind, id) });
    const neutral = await page('/inbox/topics');
    assert.deepEqual(Object.keys(REQUEST_TITLES).toSorted(), KINDS.toSorted());
    assert.equal(new Set(Object.values(REQUEST_TITLES)).size, KINDS.length);
    /* eslint-disable no-await-in-loop */
    for (const kind of KINDS) {
      const one = await page(link(kind, '1'));
      const title = REQUEST_TITLES[kind].replaceAll('\'', '&#x27;');
      assert.ok(one.body.replaceAll('\'', '&#x27;').includes(`<meta property="og:title" content="${title}">`), kind);
      assert.match(one.body, /og:description" content="A request in opspile, the ops inbox: sign in to read it\."/);
      assert.doesNotMatch(one.body, /og:image/);
      assert.deepEqual([one.status, one.headers], [neutral.status, neutral.headers]);
      for (const path of [
        link(kind, '999999'), link(kind, 'slack:E1:U1'), `${link(kind, '1')}?f.org=acme&not.kind=x`,
      ]) {
        assert.deepEqual(await page(path), one, path);
      }
    }
    for (const kind of ['nokind', 'constructor', '__proto__']) {
      assert.deepEqual(await page(link(kind, '1')), neutral, kind);
    }
    /* eslint-enable no-await-in-loop */
    // One that exists answers as one that does not.
    const db = world();
    db.sqlite.prepare(`INSERT INTO member_requests (id, team, email, requested_by, requested_at)
      VALUES (1, 'edge', 'new@adobe.example', 'dana@adobe.example', '2026-12-10T14:00:00Z')`).run();
    const there = await page(link('member', '1'), envOf(db));
    assert.deepEqual(there, await page(link('member', '2'), envOf(db)));
    assert.deepEqual(there, await page(link('member', '1')));
    // Teams gets the inbox's name, as before.
    const url = new URL(`${ORIGIN}${link('member', '1')}`);
    const teams = await teamsPreview(new Request(url, { headers: { 'cf-connecting-ip': '52.112.95.133' } }), envOf(db), url, { access: async () => null });
    assert.equal(await teams.text(), previewPage(null));
  });

  it('are 404 without the user agent, for a write, and for anything but the inbox', async () => {
    const env = envOf(world());
    const refused = await answer(await ask(env, PATH, { ua: null }));
    assert.equal(refused.status, 404);
    for (const [path, opts] of [
      [PATH, { ua: 'Mozilla/5.0' }], [PATH, { ua: 'DoubbleVision Unfurler' }], [PATH, { method: 'POST' }],
      ['/api/me', {}], ['/inboxes', {}], ['/inbox/../api/me', {}], [PATH.replace('100', '999'), { ua: null }],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await answer(await ask(env, path, opts)), refused, path);
    }
  });

  it('answer HEAD as GET, without a body', async () => {
    const env = envOf(world());
    const get = await answer(await ask(env, PATH));
    const head = await answer(await ask(env, PATH, { method: 'HEAD' }));
    assert.deepEqual(head, { ...get, body: '' });
  });

  it('never give more, from a Teams address either, which still gets the brief card of its own', async () => {
    const env = envOf(world());
    const page = await (await ask(env, PATH, { ip: '52.112.95.133' })).text();
    assert.equal((await readCardToken(env, tokenIn(page))).level, 'reduced');
    const teams = await teamsPreview(new Request(URL_OF, { headers: { 'cf-connecting-ip': '52.112.95.133', 'user-agent': UA } }), env, new URL(URL_OF), { access: async () => null });
    const brief = await teams.text();
    assert.match(brief, /content="Acme Corp: Waiting on Adobe"/);
    // Its page is at its own address, and names none.
    assert.doesNotMatch(brief, /og:url/);
  });

  it('are limited per address where the binding is there, before anything is looked up', async () => {
    const keys = [];
    const limit = (success) => async ({ key }) => {
      keys.push(key);
      return { success };
    };
    const db = world();
    const ok = await ask(envOf(db, { PREVIEW_LIMIT: { limit: limit(true) } }), PATH);
    assert.equal(ok.status, 200);
    const over = await ask(envOf(null, { PREVIEW_LIMIT: { limit: limit(false) } }), PATH);
    assert.equal(over.status, 429);
    assert.equal(over.headers.get('retry-after'), '60');
    assert.deepEqual(keys, ['preview:192.0.2.1', 'preview:192.0.2.1']);
    // No answer of the limit is not a no.
    const broken = { limit: () => Promise.reject(new Error('unavailable')) };
    assert.equal((await ask(envOf(db, { PREVIEW_LIMIT: broken }), PATH)).status, 200);
  });

  it('have a token of their own level, which opens no other card', async () => {
    const env = envOf(world());
    const { fetch, calls } = fakeFetch();
    const says = {};
    for (const level of LEVELS) {
      /* eslint-disable no-await-in-loop */
      const token = await cardToken(env, KEY, level);
      const path = `/card/${token}.png`;
      const res = await cardResponse(new Request(`${ORIGIN}${path}`), env, new URL(`${ORIGIN}${path}`), '', { fetch, cache: null });
      assert.equal(res.status, 200);
      says[level] = JSON.parse(calls.findLast((c) => c.url.pathname.endsWith('/screenshot')).body).html;
      // Its signature is of its level: another level's words with it are no token.
      const [body, mac] = token.split('.');
      const { t, i } = JSON.parse(Buffer.from(body, 'base64url'));
      for (const l of LEVELS.filter((x) => x !== level)) {
        const forged = Buffer.from(JSON.stringify({ t, l, i })).toString('base64url');
        assert.equal(await readCardToken(env, `${forged}.${mac}`), null);
      }
      /* eslint-enable no-await-in-loop */
    }
    assert.match(says.full, /properties/);
    assert.match(says.brief, /Waiting on Adobe/);
    assert.doesNotMatch(says.brief, /properties/);
    assert.doesNotMatch(says.reduced, FORBIDDEN);
  });
});

describe('cardResponse', () => {
  it('draws the card of a signed token once, and answers 404 for any other', async () => {
    const env = envOf(world());
    const kept = new Map();
    const cache = {
      match: async (k) => (kept.has(k) ? new Response(kept.get(k)) : undefined),
      put: async (k, r) => kept.set(k, new Uint8Array(await r.arrayBuffer())),
    };
    const { fetch, calls } = fakeFetch();
    const token = await cardToken(env, KEY, 'full');
    const get = (path) => cardResponse(new Request(`${ORIGIN}${path}`), env, new URL(`${ORIGIN}${path}`), 'css', { fetch, cache });
    const res = await get(`/card/${token}.png`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), PNG);
    const shots = () => calls.filter((c) => c.url.pathname.endsWith('/screenshot'));
    const shot = JSON.parse(shots()[0].body);
    assert.deepEqual(shot.viewport, { width: 600, height: 315, deviceScaleFactor: 2 });
    assert.match(shot.html, /Page &#x3C;b>properties/);
    // Nothing changed: the data center's copy, not another picture.
    assert.equal((await get(`/card/${token}.png`)).status, 200);
    assert.equal(shots().length, 1);
    assert.equal((await get('/card/nope.png')).status, 404);
    assert.equal((await get(`/card/${await cardToken(env, 'teams:gone', 'full')}.png`)).status, 404);
    assert.equal(await get('/inbox'), null);
  });

  it('answers 503 where Browser Run drew nothing, and counts the browser time it used', async () => {
    const added = [];
    const env = envOf(world(), { meter: { add: (...a) => added.push(a) } });
    const fetch = async () => new Response('busy', { status: 429, headers: { 'x-browser-ms-used': '5' } });
    const token = await cardToken(env, KEY, 'brief');
    const path = `/card/${token}.png`;
    const res = await cardResponse(new Request(`${ORIGIN}${path}`), env, new URL(`${ORIGIN}${path}`), '', { fetch, cache: null });
    assert.equal(res.status, 503);
    assert.deepEqual(added, [['browser_run', 'browser_ms', '', 5]]);
    await assert.rejects(cardPng(envOf(world(), { BROWSER_RUN_TOKEN: '' }), {}, 'brief', '', { cache: null }), /not configured/);
  });
});

describe('Slack unfurls', () => {
  const event = (over = {}) => ({
    type: 'event_callback',
    enterprise_id: 'E1',
    team_id: 'T9',
    event_id: 'Ev1',
    event: {
      type: 'link_shared',
      channel: 'CINTERNAL',
      user: 'UDANA',
      message_ts: '1.2',
      source: 'conversations_history',
      links: [{ domain: 'inbox.example', url: URL_OF }, { domain: 'x', url: 'https://elsewhere.example/inbox/@edge' }],
      ...over,
    },
  });
  const internal = { channel: { id: 'CINTERNAL', is_channel: true } };
  // Slack's word on accounts D1 does not know: an app, a colleague, someone else, a guest.
  const users = (q) => {
    const id = q.get('user');
    const user = {
      UOURBOT: { id, is_bot: true },
      UNEW: { id, profile: { email: 'new@adobe.example' } },
      USTRANGER: { id, profile: { email: 'x@else.example' } },
      USILENT: { id, is_restricted: true, profile: { email: 's@else.example' } },
      UGONE: { id, deleted: true, profile: { email: 'g@adobe.example' } },
    }[id] || { id, profile: { email: `${id}@adobe.example` } };
    return { ok: true, user };
  };
  const members = (list, page = list.length) => (q) => {
    const at = Number(q.get('cursor') || 0);
    const next = at + page < list.length ? String(at + page) : '';
    return {
      ok: true, members: list.slice(at, at + page), response_metadata: { next_cursor: next },
    };
  };
  const slack = (over = {}) => ({
    'conversations.info': { ok: true, ...internal },
    'conversations.members': members(['UDANA', 'UOURBOT', 'UNEW', 'UGONE']),
    'users.info': users,
    'chat.unfurl': { ok: true },
    ...over,
  });
  const run = async (payload, answers = slack(), extra = {}, { db = world() } = {}) => {
    const { fetch, calls } = fakeFetch(answers);
    const saved = globalThis.fetch;
    globalThis.fetch = fetch;
    try {
      return { result: await unfurlOnEvent(envOf(db, extra), payload, { fetch, css: 'css', cache: null }), calls };
    } finally {
      globalThis.fetch = saved;
    }
  };

  it('unfurl a link to a thread shared in a channel only Adobe is in, with its full card', async () => {
    const { result, calls } = await run(event());
    assert.deepEqual(result, { unfurled: 1, level: 'full' });
    const posted = calls.find((c) => c.url.pathname === '/api/chat.unfurl');
    const body = JSON.parse(posted.body);
    assert.equal(body.channel, 'CINTERNAL');
    assert.equal(body.ts, '1.2');
    assert.deepEqual(Object.keys(body.unfurls), [URL_OF]);
    const [image] = body.unfurls[URL_OF].blocks;
    assert.ok(image.image_url.startsWith(`${ORIGIN}/card/`));
    const token = image.image_url.slice(`${ORIGIN}/card/`.length, -'.png'.length);
    assert.deepEqual(await readCardToken(envOf(null), token), { thread: KEY, level: 'full' });
    // The card was drawn before Slack was told of it.
    assert.ok(calls.findIndex((c) => c.url.pathname.endsWith('/screenshot')) < calls.indexOf(posted));
  });

  it('unfurl nothing in the composer, nor a link that is no thread of this inbox', async () => {
    assert.deepEqual((await run(event({ source: 'composer', channel: 'COMPOSER' }))).result, { skipped: 'composer' });
    assert.deepEqual((await run(event({ links: [{ url: `${ORIGIN}/inbox/@edge` }] }))).result, { skipped: 'no thread' });
    assert.equal((await run({ ...event(), event: { type: 'message' } })).result, null);
  });

  it('unfurl nothing someone outside Adobe shared, or in a conversation they are in', async () => {
    assert.deepEqual((await run(event({ user: 'UGUEST' }))).result, { skipped: 'sharer' });
    // Someone the inbox does not know, a guest by Slack's word.
    const guest = slack({ 'users.info': { ok: true, user: { id: 'UNEW', is_restricted: true, profile: { email: 'n@adobe.example' } } } });
    assert.deepEqual((await run(event({ user: 'UNEW' }), guest)).result, { skipped: 'sharer' });
    const connect = slack({ 'conversations.info': { ok: true, channel: { id: 'CX', is_ext_shared: true } } });
    assert.deepEqual((await run(event(), connect)).result, { skipped: 'outside' });
    assert.deepEqual((await run(event({ channel: 'CCUSTOMER' }))).result, { skipped: 'outside' });
  });

  it('unfurl the brief card where Slack does not say who is in the conversation', async () => {
    // A direct message between two people, which the app is not in.
    const { result, calls } = await run(event({ channel: 'D2' }), slack({ 'conversations.info': { ok: false, error: 'channel_not_found' } }));
    assert.deepEqual(result, { unfurled: 1, level: 'brief' });
    const { unfurls } = JSON.parse(calls.find((c) => c.url.pathname === '/api/chat.unfurl').body);
    const [image, line] = unfurls[URL_OF].blocks;
    const token = image.image_url.slice(`${ORIGIN}/card/`.length, -'.png'.length);
    assert.deepEqual(await readCardToken(envOf(null), token), { thread: KEY, level: 'brief' });
    assert.doesNotMatch(JSON.stringify(unfurls), /properties|Pat Example|acme-support/);
    assert.match(image.alt_text, /^Acme Corp thread on Teams\. Acme Corp, Teams, @edge\. Waiting on Adobe\.$/);
    assert.match(line.elements[0].text, /Open in opspile>\* · Waiting on Adobe · 3 messages/);
    const shot = JSON.parse(calls.find((c) => c.url.pathname.endsWith('/screenshot')).body);
    assert.doesNotMatch(shot.html, /properties|Pat Example|acme-support/);
    // Slack did not answer: that is no answer about who is there, and nothing unfurls.
    await assert.rejects(run(event(), slack({ 'conversations.info': { ok: false, error: 'ratelimited' } })), /ratelimited/);
  });

  it('unfurl nothing in a channel with a guest who never wrote there', async () => {
    // Not Slack Connect, and nobody outside Adobe ever wrote: still a guest is a member.
    const guests = (list) => slack({ 'conversations.members': members(list, 2) });
    const { result, calls } = await run(event(), guests(['UDANA', 'UOURBOT', 'UNEW', 'USILENT']));
    assert.deepEqual(result, { skipped: 'outside' });
    assert.ok(!calls.some((c) => c.url.pathname === '/api/chat.unfurl'));
    // Every page of members counts.
    assert.deepEqual((await run(event(), guests(['UDANA', 'UNEW', 'UOURBOT', 'UGONE', 'UGUEST']))).result, { skipped: 'outside' });
    assert.deepEqual((await run(event(), guests(['UDANA', 'UNEW', 'UOURBOT', 'UGONE']))).result, { unfurled: 1, level: 'full' });
  });

  it('unfurl the brief card where a conversation is too large to know every member of', async () => {
    const many = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
    const big = slack({ 'conversations.members': members(['UDANA', ...many(MAX_MEMBERS, 'U')], 200) });
    assert.deepEqual((await run(event(), big)).result, { unfurled: 1, level: 'brief' });
    const unknown = slack({ 'conversations.members': members(['UDANA', ...many(MAX_LOOKUPS + 1, 'UX')]) });
    assert.deepEqual((await run(event(), unknown)).result, { unfurled: 1, level: 'brief' });
    // Apps alone, nobody to read it as Adobe's: brief too.
    const apps = slack({ 'conversations.members': members(['UOURBOT']) });
    assert.deepEqual((await run(event(), apps)).result, { unfurled: 1, level: 'brief' });
  });

  it('ask who is in a direct message the app may not read as the person who shared the link', async () => {
    // Slack answers the app nothing about it; Dana, who is in it, connected her account with
    // im:read and mpim:read.
    const dm = (user) => slack({
      'conversations.info': (q, auth) => (auth === 'Bearer xoxp-dana'
        ? { ok: true, channel: { id: 'D2', is_im: true, user } } : { ok: false, error: 'channel_not_found' }),
    });
    const withToken = async (scope) => {
      const db = world();
      db.sqlite.prepare(`INSERT INTO user_tokens (person, platform, user_id, access_token, scope, updated_at)
        VALUES (1, 'slack', 'UDANA', ?, ?, '2026-12-10T00:00:00Z')`).run(await seal(envOf(null), 'xoxp-dana'), scope);
      return db;
    };
    const both = await withToken('chat:write,im:read,mpim:read');
    assert.deepEqual((await run(event({ channel: 'D2' }), dm('UNEW'), {}, { db: both })).result, { unfurled: 1, level: 'full' });
    assert.deepEqual((await run(event({ channel: 'D2' }), dm('UKIM'), {}, { db: await withToken('chat:write,im:read,mpim:read') })).result, { skipped: 'outside' });
    // Their account answers with an error of its own (revoked since): the brief card, as before.
    const revoked = slack({
      'conversations.info': (q, auth) => (auth === 'Bearer xoxp-dana'
        ? { ok: false, error: 'token_revoked' } : { ok: false, error: 'channel_not_found' }),
    });
    assert.deepEqual((await run(event({ channel: 'D2' }), revoked, {}, { db: await withToken('chat:write,im:read,mpim:read') })).result, { unfurled: 1, level: 'brief' });
    const group = slack({
      'conversations.info': (q, auth) => (auth === 'Bearer xoxp-dana'
        ? { ok: true, channel: { id: 'G2', is_mpim: true } } : { ok: false, error: 'channel_not_found' }),
      'conversations.members': (q, auth) => (auth === 'Bearer xoxp-dana' ? { ok: false, error: 'invalid_auth' } : { ok: false, error: 'channel_not_found' }),
    });
    assert.deepEqual((await run(event({ channel: 'G2' }), group, {}, { db: await withToken('chat:write,im:read,mpim:read') })).result, { unfurled: 1, level: 'brief' });
    // A token that may not read it, or none: the brief card, as before.
    assert.deepEqual((await run(event({ channel: 'D2' }), dm('UNEW'), {}, { db: await withToken('chat:write') })).result, { unfurled: 1, level: 'brief' });
    assert.deepEqual((await run(event({ channel: 'D2' }), dm('UNEW'))).result, { unfurled: 1, level: 'brief' });
  });

  it('unfurl in a direct message only between Adobe\'s people', async () => {
    const dm = (user) => slack({ 'conversations.info': { ok: true, channel: { id: 'D1', is_im: true, user } } });
    assert.deepEqual((await run(event({ channel: 'D1' }), dm('UDANA'))).result, { unfurled: 1, level: 'full' });
    assert.deepEqual((await run(event({ channel: 'D1' }), dm('UKIM'))).result, { skipped: 'outside' });
    const group = (list) => slack({
      'conversations.info': { ok: true, channel: { id: 'G1', is_mpim: true } },
      'conversations.members': members(list),
    });
    assert.deepEqual((await run(event({ channel: 'G1' }), group(['UDANA', 'UNEW']))).result, { unfurled: 1, level: 'full' });
    assert.deepEqual((await run(event({ channel: 'G1' }), group(['UDANA', 'USTRANGER']))).result, { skipped: 'outside' });
  });

  it('unfurl nothing the person who shared it may not see', async () => {
    // Kim is in D1 but on no team and not Adobe's: not admitted to the inbox at all.
    const stranger = slack({ 'users.info': { ok: true, user: { id: 'UKIM2', profile: { email: 'kim@outside.example' } } } });
    assert.deepEqual((await run(event({ user: 'UKIM2' }), stranger)).result, { skipped: 'sharer' });
    // The thread is gone: nothing to unfurl.
    const gone = event({ links: [{ url: `${ORIGIN}/inbox/@edge/teams/acme/T1:G1:C1:999` }] });
    assert.deepEqual((await run(gone)).result, { skipped: 'unseen' });
  });

  it('say Slack\'s error when chat.unfurl fails, which unfurls nothing', async () => {
    await assert.rejects(run(event(), slack({ 'chat.unfurl': { ok: false, error: 'cannot_unfurl_url' } })), /chat.unfurl: cannot_unfurl_url/);
  });

  it('read a conversation\'s audience from Slack', async () => {
    const env = envOf(world());
    const slackCall = async (method) => (method === 'conversations.info'
      ? { channel: { id: 'C', is_shared: true, is_org_shared: true } } : { members: ['UDANA'] });
    assert.equal(await audienceOf(env, 'E1', 'CINTERNAL', slackCall), 'adobe');
  });
});
