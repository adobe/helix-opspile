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
import * as platform from '../src/portal/platform.js';
import { quiet } from './fakes.js';
import {
  ADA, ADMIN, BO, MANAGER, ORG, OTHER_ORG, setup, viewer, world,
} from './integration-world.js';

setup();

// The Portal page (src/portaladmin.js, ui/portaladmin.js): every identifier here is made up.
const put = (w, path, body, me = w.admin) => quiet(() => w.staff(me, 'PUT', `/api/admin/${path}`, body));
const get = (w, path, me = w.admin) => quiet(() => w.staff(me, 'GET', `/api/admin/${path}`));
const log = (w) => w.db.rows('SELECT what, value, was, who, by FROM integration_log ORDER BY seq');
const approve = (w, body) => quiet(() => w.staff(w.admin, 'POST', '/api/admin/portal/integration/approve', body));

describe('the Portal page', () => {
  it('is the admin team\'s: every host, every host\'s channels, the requests and the record', async () => {
    const w = world();
    assert.equal((await get(w, 'portal', viewer(MANAGER, 'manager'))).status, 403);
    const mill = w.handMade('panel', ORG, 'agents-mill', BO);
    w.handMade('console', 'account-1', 'console-one');
    const bearer = await w.token({ user: ADA, profile: { ownerOrg: OTHER_ORG } });
    assert.equal((await quiet(() => w.list({ bearer }))).status, 403);
    const { status, body } = await get(w, 'portal');
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.hosts.map((h) => [h.host, h.mode, h.channels, h.members, h.pending]), [
      ['console', 'assertion', 1, 0, 0], ['desk', 'user-token', 0, 0, 0], ['panel', 'user-token', 1, 1, 1],
    ]);
    // An assertion host's keys are named by their IDs; no key material, no service credential.
    const consoleHost = body.hosts.find((h) => h.host === 'console');
    assert.deepEqual([consoleHost.keys, consoleHost.provider], [['first'], null]);
    assert.doesNotMatch(JSON.stringify(body.hosts), /"n":|service_id|console\.access/);
    assert.deepEqual(body.channels.map((c) => [c.name, c.mode, c.route]), [
      ['console-one', 'assertion', { team: 'agents', org: 'mill' }],
      ['agents-mill', 'user-token', { team: 'agents', org: 'mill' }],
    ]);
    assert.deepEqual(body.requests.map((r) => [r.name, r.status, r.hostAudience]), [['Ada Example', 'pending', 'shared']]);
    assert.ok(body.teams.some((t) => t.slug === 'agents'));
    // The record: who made what, as the database's triggers wrote it.
    assert.deepEqual(body.log.map((e) => e.what).toSorted(), [
      'channel.enabled', 'channel.enabled', 'channel.reserved', 'channel.reserved',
      'host.added', 'host.added', 'host.added', 'member.added', 'request.asked',
    ]);
    const members = await get(w, `portal/members?channel=${mill}`);
    assert.deepEqual(members.body.members.map((m) => [m.name, m.active, m.via, m.approvedBy]), [['Member', true, 'tenant', null]]);
  });

  it('gives a host\'s new organizations its default audience, which an approval may override', async () => {
    const w = world();
    const set = await put(w, 'portal/host', { host: 'panel', audience: 'individual', product: 'mill-agents' });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual([set.body.host.defaultAudience, set.body.host.product, set.body.host.settingsBy], ['individual', 'mill-agents', ADMIN.email]);
    assert.equal((await put(w, 'portal/host', { host: 'panel', product: 'Not A Product!' })).status, 400);
    assert.equal((await put(w, 'portal/host', { host: 'nope', audience: 'shared' })).status, 404);

    await quiet(() => w.list());
    const key = 'request:integration:1';
    const thread = (await w.staff(w.admin, 'GET', `/api/thread?thread=${encodeURIComponent(key)}`)).body;
    const field = thread.request.actions.find((x) => x.id === 'approve').fields.find((f) => f.name === 'audience');
    assert.equal(field.value, 'individual');
    // An approval that says nothing of it gets the host's default.
    const done = await approve(w, {
      id: 1, team: 'agents', name: 'mill-agents-mill', org: 'mill', person: 'Ada',
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const [c] = w.db.rows('SELECT channel FROM integration_customers');
    assert.equal(w.db.rows('SELECT audience FROM channel_audiences WHERE channel = ?', c.channel)[0].audience, 'individual');
    // The record says a new channel was made individual, not that it was switched from shared.
    const made = log(w).find((e) => e.what === 'channel.audience');
    assert.deepEqual(made, {
      what: 'channel.audience', value: 'individual', was: null, who: null, by: ADMIN.email,
    });
    // One update, two changes: in no particular order.
    const hostRows = log(w).filter((e) => e.what.startsWith('host.') && e.what !== 'host.added');
    assert.deepEqual(hostRows.toSorted((a, b) => b.what.localeCompare(a.what)), [
      {
        what: 'host.product', value: 'mill-agents', was: 'agents', who: null, by: ADMIN.email,
      },
      {
        what: 'host.audience', value: 'individual', was: 'shared', who: null, by: ADMIN.email,
      },
    ]);
  });

  it('suspends a host: none of its calls is admitted or recorded, until it is resumed', async () => {
    const w = world();
    w.handMade('panel', ORG, 'agents-mill', ADA);
    assert.equal((await w.list()).status, 200);
    assert.equal((await put(w, 'portal/host', { host: 'panel', suspended: true })).status, 200);
    const bo = await w.token({ user: BO });
    const refused = await quiet(() => w.list({ bearer: bo }));
    assert.deepEqual([refused.status, refused.body.error.code], [403, 'not_enrolled']);
    assert.equal((await quiet(() => w.list())).status, 403);
    assert.equal(w.db.rows('SELECT COUNT(*) AS n FROM integration_requests')[0].n, 0);
    assert.equal((await put(w, 'portal/host', { host: 'panel', suspended: false })).status, 200);
    assert.equal((await w.list()).status, 200);
    assert.deepEqual(log(w).filter((e) => e.what === 'host.suspended').map((e) => [e.value, e.by]), [['on', ADMIN.email], ['off', ADMIN.email]]);
  });

  it('suspends and resumes a channel, and revokes and restores a member', async () => {
    const w = world();
    const channel = w.handMade('panel', ORG, 'agents-mill', ADA);
    assert.equal((await w.list()).status, 200);

    const off = await put(w, 'portal/channel', { channel, enabled: false });
    const { channel: c } = off.body;
    assert.deepEqual([off.status, c.enabled, c.stateBy], [200, false, ADMIN.email]);
    assert.equal((await quiet(() => w.list())).status, 403);
    assert.equal((await put(w, 'portal/channel', { channel, enabled: true })).status, 200);
    assert.equal((await w.list()).status, 200);

    const [{ actor }] = (await get(w, `portal/members?channel=${channel}`)).body.members;
    const revoked = await put(w, 'portal/member', { channel, actor, active: false });
    const { member } = revoked.body;
    assert.deepEqual([revoked.status, member.active, member.activeBy], [200, false, ADMIN.email]);
    assert.equal((await quiet(() => w.list())).status, 403);
    assert.equal((await put(w, 'portal/member', { channel, actor, active: true })).status, 200);
    assert.equal((await w.list()).status, 200);
    assert.equal((await put(w, 'portal/member', { channel, actor: 'pnobody', active: false })).status, 404);
    assert.deepEqual(log(w).filter((e) => ['channel.enabled', 'member.active'].includes(e.what)).map((e) => [e.what, e.value, e.by]), [
      ['channel.enabled', 'on', null],
      ['channel.enabled', 'off', ADMIN.email],
      ['channel.enabled', 'on', ADMIN.email],
      ['member.active', 'off', ADMIN.email],
      ['member.active', 'on', ADMIN.email],
    ]);
  });

  it('enables no channel that was never enabled: approving its request finishes it', async () => {
    const w = world();
    const { channel } = w.db.sqlite.prepare(`INSERT INTO integration_customers (host, tenant, customer,
      name, approved_by, approved_at) VALUES ('panel', ?, 'mill', 'agents-mill', ?, 1) RETURNING channel`)
      .get(ORG, ADMIN.email);
    const res = await put(w, 'portal/channel', { channel, enabled: true });
    assert.equal(res.status, 409);
    assert.equal(w.db.rows('SELECT enabled FROM integration_customers')[0].enabled, 0);
  });

  it('records every change, an operator\'s SQL too, and pages through it', async () => {
    const w = world();
    const channel = w.handMade('panel', ORG, 'agents-mill');
    const auto = await put(w, 'portal/integration/auto', { channel, on: true, domains: 'mill.example' });
    assert.equal(auto.status, 200, JSON.stringify(auto.body));
    assert.equal((await put(w, 'portal/integration/auto', { channel, domains: '' })).status, 200);
    // An operator's change has nobody's name.
    w.db.sqlite.prepare("UPDATE integration_hosts SET scopes = '[]' WHERE id = 'desk'").run();
    const rows = log(w).filter((e) => ['channel.auto', 'channel.catch', 'channel.uncatch', 'host.scopes'].includes(e.what));
    assert.deepEqual(rows.map((e) => [e.what, e.value, e.by]), [
      ['channel.auto', 'on', ADMIN.email],
      ['channel.catch', 'domain:mill.example', ADMIN.email],
      ['channel.uncatch', 'domain:mill.example', ADMIN.email],
      ['host.scopes', '[]', null],
    ]);
    // Who the inbox acts for is cleared with each batch.
    assert.equal(w.db.rows('SELECT by FROM integration_log_by')[0].by, null);

    const first = await w.staff(w.admin, 'GET', '/api/admin/portal/log');
    assert.equal(first.status, 200);
    const all = first.body.entries;
    assert.equal(all[0].what, 'host.scopes');
    const one = await w.staff(w.admin, 'GET', `/api/admin/portal/log?channel=${channel}`);
    assert.ok(one.body.entries.every((e) => e.channel === channel && e.channelName === 'agents-mill'));
    // Pages: `before` the last one's cursor.
    const page = await platform.accessLog(w.portal, { limit: 2 });
    assert.equal(page.entries.length, 2);
    const next = await platform.accessLog(w.portal, { limit: 2, before: page.cursor });
    assert.deepEqual(next.entries.map((e) => e.seq), all.slice(2, 4).map((e) => e.seq));
  });
});
