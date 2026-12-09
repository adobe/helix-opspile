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

describe('an app delegated to a team', () => {
  const manager = viewer(MANAGER, 'manager');
  const post = (w, path, body, me = w.admin) => quiet(() => w.staff(me, 'POST', `/api/admin/${path}`, body));

  it('is delegated by the admin team only, to a team the inbox has, and recorded', async () => {
    const w = world();
    assert.equal((await put(w, 'portal/host', { host: 'panel', team: 'agents' }, manager)).status, 403);
    assert.equal((await put(w, 'portal/host', { host: 'panel', team: 'nope' })).status, 400);
    assert.equal((await put(w, 'portal/host', { host: 'panel', team: 'admin' })).status, 400);
    const set = await put(w, 'portal/host', { host: 'panel', team: 'agents' });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.host.team, 'agents');
    assert.equal((await put(w, 'portal/host', { host: 'panel', team: 'edge' })).status, 200);
    assert.equal((await put(w, 'portal/host', { host: 'panel', team: '' })).status, 200);
    assert.deepEqual(log(w).filter((e) => e.what === 'host.team').map((e) => [e.value, e.was, e.by]), [
      ['agents', null, ADMIN.email], ['edge', 'agents', ADMIN.email], [null, 'edge', ADMIN.email],
    ]);
    // Taking it back leaves its managers nothing of the page.
    assert.equal((await get(w, 'portal', manager)).status, 403);
  });

  it('is its team\'s managers\' on the Portal page: that app, its organizations and members', async () => {
    const w = world();
    const mill = w.handMade('panel', ORG, 'agents-mill', BO);
    const other = w.handMade('desk', OTHER_ORG, 'agents-other', ADA);
    // Not delegated: the page is the admin team's, and its members' are not managers'.
    assert.equal((await get(w, 'portal', manager)).status, 403);
    assert.equal((await put(w, 'portal/host', { host: 'panel', team: 'agents' })).status, 200);
    assert.equal((await get(w, 'portal', viewer(MANAGER))).status, 403);
    const me = await quiet(() => w.staff(manager, 'GET', '/api/me'));
    assert.deepEqual(me.body.portalApps, ['panel']);

    const { status, body } = await get(w, 'portal', manager);
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.apps, ['panel']);
    assert.deepEqual(body.hosts.map((h) => h.host), ['panel']);
    assert.deepEqual(body.channels.map((c) => c.name), ['agents-mill']);
    assert.deepEqual(body.lobbies, []);
    assert.ok(body.log.length && body.log.every((e) => e.host === 'panel'));
    assert.equal((await get(w, `portal/members?channel=${mill}`, manager)).status, 200);
    assert.equal((await get(w, `portal/members?channel=${other}`, manager)).status, 403);
    assert.equal((await get(w, `portal/log?channel=${other}`, manager)).status, 403);
    assert.equal((await get(w, 'portal/log?host=desk', manager)).status, 403);
    const all = await get(w, 'portal/log', manager);
    assert.ok(all.body.entries.every((e) => e.host === 'panel'));
    // A host of theirs beside another app's channel or request vouches for neither.
    assert.equal((await get(w, `portal/members?host=panel&channel=${other}`, manager)).status, 403);
    assert.equal((await put(w, 'portal/channel', { host: 'panel', channel: other, enabled: false }, manager)).status, 403);
    assert.equal((await put(w, 'portal/integration/audience', { host: 'panel', channel: other, audience: 'individual' }, manager)).status, 403);
    assert.equal((await quiet(() => w.staff(manager, 'POST', '/api/admin/portal/integration/decline', { host: 'panel', id: 'x' }))).status, 403);
    assert.equal(w.db.rows('SELECT enabled FROM integration_customers WHERE channel = ?', other)[0].enabled, 1);
    // Routes that are no app's stay the admin team's.
    assert.equal((await get(w, 'portal/integration/hosts', manager)).status, 403);

    // Its settings, but not another app's.
    const set = await put(w, 'portal/host', { host: 'panel', audience: 'individual' }, manager);
    assert.deepEqual([set.status, set.body.host.settingsBy], [200, MANAGER.email]);
    assert.equal((await put(w, 'portal/host', { host: 'desk', audience: 'individual' }, manager)).status, 403);
    assert.equal((await put(w, 'portal/integration/host-auto', { host: 'panel', on: true }, manager)).status, 200);
    // Its organizations' settings and members.
    assert.equal((await put(w, 'portal/channel', { channel: mill, enabled: false }, manager)).status, 200);
    assert.equal((await put(w, 'portal/channel', { channel: mill, enabled: true }, manager)).status, 200);
    assert.equal((await put(w, 'portal/channel', { channel: other, enabled: false }, manager)).status, 403);
    assert.equal((await put(w, 'portal/integration/audience-name', { channel: mill, name: 'Mill' }, manager)).status, 200);
    assert.equal((await put(w, 'portal/integration/audience', { channel: other, audience: 'individual' }, manager)).status, 403);
    const [{ actor }] = (await get(w, `portal/members?channel=${mill}`, manager)).body.members;
    assert.equal((await put(w, 'portal/member', { channel: mill, actor, active: false }, manager)).status, 200);
    assert.deepEqual(log(w).filter((e) => e.by === MANAGER.email).map((e) => e.what).toSorted(), [
      'channel.enabled', 'channel.enabled', 'channel.shown', 'host.audience', 'host.auto', 'member.active',
    ]);
  });

  it('files its new organizations under its team, whatever its manager asks', async () => {
    const w = world();
    assert.equal((await put(w, 'portal/host', { host: 'panel', team: 'edge' })).status, 200);
    w.inbox.DB.sqlite.prepare("INSERT INTO team_members (team, person, role) VALUES ('edge', 2, 'manager')").run();
    const edge = { ...MANAGER, teams: [{ slug: 'agents', role: 'manager' }, { slug: 'edge', role: 'manager' }] };
    await quiet(() => w.list());
    const { body } = await get(w, 'portal', edge);
    assert.deepEqual(body.requests.map((r) => [r.hostTeam, r.suggest.team]), [['edge', 'edge']]);
    // Another app's request is not theirs to decide.
    assert.equal((await quiet(() => w.list({ host: 'desk' }))).status, 403);
    const [deskRequest] = w.db.rows("SELECT id FROM integration_requests WHERE host = 'desk'");
    assert.equal((await post(w, 'portal/integration/decline', { id: deskRequest.id }, edge)).status, 403);
    assert.equal((await post(w, 'portal/integration/decline', { host: 'panel', id: deskRequest.id }, edge)).status, 403);
    assert.equal((await post(w, 'portal/integration/approve', {
      host: 'panel', id: deskRequest.id, name: 'agents-desk', org: 'mill', person: 'Ada',
    }, edge)).status, 403);
    assert.equal(w.db.rows('SELECT status FROM integration_requests WHERE id = ?', deskRequest.id)[0].status, 'pending');
    const done = await post(w, 'portal/integration/approve', {
      id: body.requests[0].id, team: 'agents', name: 'agents-mill', org: 'mill', person: 'Ada',
    }, edge);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.channel.team, 'edge');
    assert.equal(done.body.request.decidedBy.email, MANAGER.email);
  });

  it('goes with its team when the team is merged, and back to the admin team when it is deleted', async () => {
    const w = world();
    assert.equal((await put(w, 'portal/host', { host: 'panel', team: 'edge' })).status, 200);
    assert.equal((await put(w, 'portal/host', { host: 'desk', team: 'edge' })).status, 200);
    const merged = await post(w, 'team-merge', { from: 'edge', into: 'agents' });
    assert.equal(merged.status, 200, JSON.stringify(merged.body));
    const teams = async () => (await get(w, 'portal')).body.hosts.map((h) => [h.host, h.team]);
    assert.deepEqual(await teams(), [['console', null], ['desk', 'agents'], ['panel', 'agents']]);
    w.inbox.DB.sqlite.prepare("INSERT INTO teams (slug, name) VALUES ('gone', 'Gone')").run();
    assert.equal((await put(w, 'portal/host', { host: 'desk', team: 'gone' })).status, 200);
    const deleted = await quiet(() => w.staff(w.admin, 'DELETE', '/api/admin/teams', { slug: 'gone' }));
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.deepEqual(await teams(), [['console', null], ['desk', null], ['panel', 'agents']]);
  });
});
