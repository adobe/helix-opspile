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
import { autoApproveIntegration } from '../src/admin.js';
import { HOST_AUTO_HOURLY } from '../src/portal/integration-auto.js';
import { SEND_WAIT_MS } from '../src/portal/integration-auth.js';
import * as platform from '../src/portal/platform.js';
import { quiet } from './fakes.js';
import {
  ADA, ADMIN, BO, MANAGER, now, ORG, OTHER_ORG, setup, viewer, world,
} from './integration-world.js';

setup();

// Made up, as everything here.
const CY = 'C1C2C3D4E5F6A7B8C9D0E1F2@AdobeID';
const pending = { error: { code: 'not_enrolled', request: 'pending' } };
const none = { error: { code: 'not_enrolled' } };
const THREAD = 'm000000000000001';

const hostAuto = (w, body, me = w.admin) => quiet(() => w.staff(me, 'PUT', '/api/admin/portal/integration/host-auto', body));
const channels = (w) => w.db.rows(`SELECT channel, host, tenant, name, enabled, approved_by,
  auto_approve, auto_by, auto_reserved FROM integration_customers ORDER BY rowid`);
const members = (w, channel) => w.db.rows(`SELECT subject, auto, approved_by FROM integration_members
  WHERE channel = ? ORDER BY rowid`, channel);
const requests = (w) => w.db.rows('SELECT status, seen_at, attempts FROM integration_requests');
const routes = (w, channel) => w.inbox.DB.rows(`SELECT target, value FROM rules WHERE source = 'portal'
  AND pattern = ? ORDER BY target`, `^${channel}$`);

describe('auto-approval of every organization of a host', () => {
  it('approves a new organization on its first send, which lands in its channel, and lets its next members in', async () => {
    const w = world();
    const on = await hostAuto(w, { host: 'panel', on: true });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.deepEqual([on.body.host.autoApprove, on.body.host.autoBy], [true, ADMIN.email]);

    // Reading asks for nothing. The first send asks; the inbox approves it as soon as it hears of
    // it, and the send goes on as the new member's.
    assert.deepEqual((await quiet(() => w.list())).body, none);
    assert.equal(channels(w).length, 0);
    const sent = await quiet(() => w.send());
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const [c] = channels(w);
    assert.deepEqual(c, {
      channel: c.channel,
      host: 'panel',
      tenant: ORG,
      name: 'agents-mill',
      enabled: 1,
      approved_by: ADMIN.email,
      auto_approve: 1,
      auto_by: ADMIN.email,
      auto_reserved: 1,
    });
    assert.deepEqual(routes(w, c.channel), [{ target: 'org', value: 'mill' }, { target: 'team', value: 'agents' }]);
    assert.deepEqual(members(w, c.channel), [{ subject: ADA, auto: 1, approved_by: ADMIN.email }]);
    const [request] = w.db.rows('SELECT status, decided_by, decided_name FROM integration_requests');
    assert.deepEqual(request, { status: 'approved', decided_by: ADMIN.email, decided_name: 'auto-approved' });

    // The thread is in it, and a colleague is in on their first call, a read, by the channel.
    assert.equal(sent.body.channelId, c.channel);
    const read = await w.list();
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.items.map((i) => i.id), [sent.body.threadId]);
    assert.equal((await w.list({ bearer: await w.token({ user: BO }) })).status, 200);
    assert.deepEqual(members(w, c.channel).map((m) => m.subject), [ADA, BO]);
    assert.equal(w.db.rows('SELECT COUNT(*) AS n FROM integration_requests')[0].n, 1);

    // The admin team sees the host's state.
    const { hosts } = (await w.staff(w.admin, 'GET', '/api/admin/portal/integration/hosts')).body;
    // Every host, an assertion host too (the Portal page), each with how it signs people in.
    const shown = hosts.map((h) => [h.host, h.mode, h.autoApprove, h.autoChannels, h.autoLastHour]);
    assert.deepEqual(shown, [
      ['console', 'assertion', false, 0, 0], ['desk', 'user-token', false, 0, 0], ['panel', 'user-token', true, 1, 1],
    ]);
  });

  it('is off by default, and a host\'s setting is its own', async () => {
    const w = world();
    assert.deepEqual((await quiet(() => w.send())).body, pending);
    assert.equal(channels(w).length, 0);
    assert.equal((await hostAuto(w, { host: 'desk', on: true })).status, 200);
    const bo = await w.token({ user: BO });
    assert.deepEqual((await quiet(() => w.send({ bearer: bo }))).body, pending);
    assert.equal(channels(w).length, 0);
    assert.deepEqual(w.db.rows('SELECT status FROM integration_requests').map((r) => r.status), ['pending', 'pending']);
  });

  it('gives a second organization of the same name a customer and a channel of its own', async () => {
    const w = world();
    assert.equal((await hostAuto(w, { host: 'panel', on: true })).status, 200);
    await quiet(() => w.send());
    // Another company whose short name is the first one's: a name proves nothing.
    const bo = await w.token({ user: BO, profile: { ownerOrg: OTHER_ORG, email: 'bo@mill.test' } });
    assert.equal((await quiet(() => w.send({ bearer: bo }))).status, 201);
    const [first, second] = channels(w);
    assert.deepEqual([first.name, second.name, second.tenant, second.enabled], ['agents-mill', 'agents-mill-2', OTHER_ORG, 1]);
    assert.deepEqual(routes(w, first.channel), [{ target: 'org', value: 'mill' }, { target: 'team', value: 'agents' }]);
    assert.deepEqual(routes(w, second.channel), [{ target: 'org', value: 'mill-2' }, { target: 'team', value: 'agents' }]);
    assert.equal((await w.list({ bearer: bo })).status, 200);
  });

  it('numbers a new organization\'s channel and customer past five names the host has', async () => {
    const w = world();
    // Other organizations' channels, each its own customer.
    ['agents-mill', ...[2, 3, 4, 5, 6].map((n) => `agents-mill-${n}`)].forEach((name, i) => w.db.sqlite
      .prepare(`INSERT INTO integration_customers (host, tenant, customer, name, enabled, approved_by,
        approved_at) VALUES ('panel', ?, ?, ?, 1, 'x@staff.example', ?)`)
      .run(`T${i}@AdobeOrg`, name, name, Math.floor(now / 1000) - 7200));
    assert.equal((await hostAuto(w, { host: 'panel', on: true })).status, 200);
    assert.equal((await quiet(() => w.send())).status, 201);
    const c = channels(w).find((x) => x.tenant === ORG);
    assert.deepEqual([c.name, c.enabled], ['agents-mill-7', 1]);
    assert.deepEqual(routes(w, c.channel), [{ target: 'org', value: 'mill-7' }, { target: 'team', value: 'agents' }]);
  });

  it('files under a customer the inbox knows only by the verified mail domain', async () => {
    const w = world();
    assert.equal((await hostAuto(w, { host: 'panel', on: true })).status, 200);
    await quiet(() => w.send());
    // Another IMS organization of the same company, by its verified address: the same customer.
    const bo = await w.token({ user: BO, profile: { ownerOrg: OTHER_ORG } });
    await quiet(() => w.send({ bearer: bo }));
    const [, second] = channels(w);
    assert.equal(second.name, 'agents-mill-2');
    assert.deepEqual(routes(w, second.channel), [{ target: 'org', value: 'mill' }, { target: 'team', value: 'agents' }]);
  });

  it('never files under a customer that only shares the organization\'s name', async () => {
    const w = world();
    const name = 'Mill Paper Products International Inc. - Marketing (Prod)';
    w.inbox.DB.sqlite.prepare(`INSERT INTO orgs (slug, name, type, icon, updated_at)
      VALUES ('paper', ?, 'customer', 'paper.example', '2026-01-01')`).run(name);
    assert.equal((await hostAuto(w, { host: 'panel', on: true })).status, 200);
    const ada = await w.token({ profile: { emailVerified: 'false' } });
    assert.equal((await quiet(() => w.send({ bearer: ada }))).status, 201);
    const [c] = channels(w);
    assert.equal(c.enabled, 1);
    assert.deepEqual(routes(w, c.channel), [{ target: 'org', value: 'mill-paper-products' }, { target: 'team', value: 'agents' }]);
  });

  it('leaves an organization with a channel to that channel\'s own auto-approval', async () => {
    const w = world();
    const channel = w.handMade('panel', ORG, 'agents-mill', BO);
    assert.equal((await hostAuto(w, { host: 'panel', on: true })).status, 200);
    assert.deepEqual((await quiet(() => w.send())).body, pending);
    assert.deepEqual(members(w, channel).map((m) => m.subject), [BO]);
    assert.equal(w.db.rows('SELECT status FROM integration_requests')[0].status, 'pending');
  });

  it('waits for the admin team without a team of the host\'s product', async () => {
    const w = world();
    w.db.sqlite.prepare("UPDATE integration_hosts SET product = 'nobody' WHERE id = 'panel'").run();
    assert.equal((await hostAuto(w, { host: 'panel', on: true })).status, 200);
    assert.deepEqual((await quiet(() => w.send())).body, pending);
    assert.equal(channels(w).length, 0);
  });

  it('reserves at most its hour\'s share of new organizations', async () => {
    const w = world();
    assert.equal((await hostAuto(w, { host: 'panel', on: true })).status, 200);
    const sec = Math.floor(now / 1000);
    for (let i = 0; i < HOST_AUTO_HOURLY; i += 1) {
      w.db.sqlite.prepare(`INSERT INTO integration_customers (host, tenant, customer, name, enabled,
        approved_by, approved_at, auto_reserved) VALUES ('panel', ?, ?, ?, 1, 'x@staff.example', ?, 1)`)
        .run(`T${i}@AdobeOrg`, `c-${i}`, `c-${i}`, sec - 60);
    }
    assert.deepEqual((await quiet(() => w.send())).body, pending);
    assert.equal(w.db.rows('SELECT COUNT(*) AS n FROM integration_customers WHERE tenant = ?', ORG)[0].n, 0);
    assert.equal(w.db.rows('SELECT status FROM integration_requests')[0].status, 'pending');
    // An hour on, the next send asks again, and gets in.
    w.db.sqlite.prepare('UPDATE integration_customers SET approved_at = approved_at - 3600').run();
    w.db.sqlite.prepare('UPDATE integration_requests SET seen_at = seen_at - 3600').run();
    assert.equal((await quiet(() => w.send())).status, 201);
    assert.equal(w.db.rows('SELECT enabled FROM integration_customers WHERE tenant = ?', ORG)[0].enabled, 1);
    assert.equal((await w.list()).status, 200);
  });

  it('enrolls nobody once turned off, even half way', async () => {
    const w = world();
    assert.equal((await hostAuto(w, { host: 'panel', on: true })).status, 200);
    // The request arrives while the inbox is away: nothing approves it yet, and the send waits
    // for the inbox's answer only, not the whole while.
    const away = w.portal.OPSPILE.accessRequested;
    w.portal.OPSPILE.accessRequested = async () => ({ ok: true });
    const started = Date.now();
    assert.deepEqual((await quiet(() => w.send())).body, pending);
    assert.ok(Date.now() - started < SEND_WAIT_MS);
    w.portal.OPSPILE.accessRequested = away;
    const by = { email: ADMIN.email, name: 'auto-approved' };
    const reserved = await platform.reserve(w.portal, {
      id: 1, customer: 'agents-mill', name: 'agents-mill', by, auto: true,
    });
    assert.equal(reserved.ok, true, JSON.stringify(reserved));
    assert.equal((await hostAuto(w, { host: 'panel', on: false })).status, 200);
    const enrolled = await platform.enroll(w.portal, {
      id: 1, name: 'Ada', by, enable: true, auto: true,
    });
    assert.equal(enrolled.status, 409);
    assert.match(enrolled.error, /does not auto-approve/);
    assert.deepEqual(channels(w).map((c) => c.enabled), [0]);
    assert.equal(w.db.rows('SELECT COUNT(*) AS n FROM integration_members')[0].n, 0);
    // Nor reserves another.
    const cy = await w.token({ user: CY, profile: { ownerOrg: OTHER_ORG } });
    await quiet(() => w.send({ bearer: cy }));
    assert.equal(channels(w).length, 1);
    // The admin team can still approve what waits, by hand: the reservation is finished.
    const res = await quiet(() => w.staff(w.admin, 'POST', '/api/admin/portal/integration/approve', {
      id: 1, team: 'agents', org: 'mill',
    }));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(channels(w).map((c) => c.enabled), [1]);
  });

  it('finishes a reservation a run left half way, under the customer that goes with its name', async () => {
    const w = world();
    assert.equal((await hostAuto(w, { host: 'panel', on: true })).status, 200);
    const away = w.portal.OPSPILE.accessRequested;
    w.portal.OPSPILE.accessRequested = async () => ({ ok: true });
    await quiet(() => w.send());
    w.portal.OPSPILE.accessRequested = away;
    const by = { email: ADMIN.email, name: 'auto-approved' };
    await platform.reserve(w.portal, {
      id: 1, customer: 'agents-mill-12', name: 'agents-mill-12', by, auto: true,
    });
    const res = await quiet(() => autoApproveIntegration(w.inbox, 1));
    assert.equal(res.status, 200);
    const [c] = channels(w);
    assert.deepEqual([c.name, c.enabled], ['agents-mill-12', 1]);
    assert.deepEqual(routes(w, c.channel), [{ target: 'org', value: 'mill-12' }, { target: 'team', value: 'agents' }]);
  });

  it('asks for nothing on reading: an organization whose people only read gets no channel', async () => {
    const w = world();
    assert.equal((await hostAuto(w, { host: 'panel', on: true })).status, 200);
    const reads = [
      ['GET', '/threads'], ['GET', '/changes'], ['GET', `/threads/${THREAD}`],
      ['PUT', `/threads/${THREAD}/read`, { through: THREAD }],
      ['POST', `/threads/${THREAD}/replies`, { body: 'Me too.' }],
    ];
    for (const [method, path, body] of reads) {
      // eslint-disable-next-line no-await-in-loop
      const res = await quiet(() => w.call(method, path, { body }));
      assert.deepEqual([res.status, res.body], [403, none], `${method} ${path}`);
    }
    assert.deepEqual([requests(w), channels(w), w.announced], [[], [], []]);
  });

  it('does not ask or provision on a malformed first send', async () => {
    const w = world();
    await hostAuto(w, { host: 'panel', on: true });
    assert.equal((await w.send({ key: '' })).status, 400);
    assert.equal((await w.send({ body: { title: 'Missing body' } })).status, 400);
    assert.equal((await w.send({ body: { title: 'Help', body: 'Help', topic: 'unknown' } })).status, 400);
    assert.deepEqual([requests(w), channels(w), w.announced], [[], [], []]);
  });

  it('tells a reader how the request they sent stands, and changes nothing', async () => {
    const w = world();
    w.db.sqlite.prepare("UPDATE integration_hosts SET product = 'nobody' WHERE id = 'panel'").run();
    assert.equal((await hostAuto(w, { host: 'panel', on: true })).status, 200);
    assert.deepEqual((await quiet(() => w.send())).body, pending);
    const before = requests(w);
    const later = now + 30 * 60 * 1000;
    assert.deepEqual((await quiet(() => w.list({ clock: later }))).body, pending);
    assert.deepEqual((await quiet(() => w.call('GET', '/changes', { clock: later }))).body, pending);
    assert.deepEqual([requests(w), w.announced.length], [before, 1]);
  });

  it('tells the inbox again on a later send, at most every minute', async () => {
    const w = world();
    w.db.sqlite.prepare("UPDATE integration_hosts SET product = 'nobody' WHERE id = 'panel'").run();
    assert.equal((await hostAuto(w, { host: 'panel', on: true })).status, 200);
    await quiet(() => w.send());
    await quiet(() => w.send({ clock: now + 30 * 1000 }));
    assert.equal(w.announced.length, 1);
    await quiet(() => w.send({ clock: now + 61 * 1000 }));
    assert.deepEqual([w.announced.length, requests(w)[0].attempts], [2, 2]);
  });

  it('is for the admin team, and for user-token hosts only', async () => {
    const w = world();
    assert.equal((await hostAuto(w, { host: 'panel', on: true }, viewer(MANAGER, 'manager'))).status, 403);
    assert.equal((await hostAuto(w, { host: 'console', on: true })).status, 409);
    assert.equal((await hostAuto(w, { host: 'nowhere', on: true })).status, 404);
    assert.equal((await hostAuto(w, { host: 'panel' })).status, 400);
    assert.throws(() => w.db.sqlite.prepare("UPDATE integration_hosts SET auto_approve = 1, auto_by = 'x' WHERE id = 'console'").run(), /identity provider/);
  });
});
