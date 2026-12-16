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
  ADA, ADMIN, BO, MANAGER, OTHER_ORG, setup, viewer, world,
} from './integration-world.js';

setup();
const base = '/api/admin/portal/integration/';
const key = 'request:integration:1';
const post = (w, op, body, me = w.admin) => quiet(() => w.staff(me, 'POST', base + op, body));
const actions = async (w) => (await w.staff(w.admin, 'GET', `/api/thread?thread=${key}`)).body.request.actions;
const move = (w) => platform.consolidateAccess(w.portal, { ...w.args, by: ADMIN });

async function reserved(status = 'approved') {
  const w = world();
  const into = w.handMade('panel', OTHER_ORG, 'agents-mill', BO);
  w.db.sqlite.prepare("INSERT INTO channel_audiences VALUES (?, 'individual', ?, unixepoch())")
    .run(into, ADMIN.email);
  await w.send();
  await quiet(() => platform.hostAutoApprove(w.portal, { host: 'panel', on: true, by: ADMIN }));
  const res = await platform.reserve(w.portal, {
    id: 1, customer: 'agents-mill-2', name: 'agents-mill-2', auto: true, audience: 'individual', by: ADMIN,
  });
  const channel = res.channel.id;
  if (status === 'approved') {
    const reply = await post(w, 'approve', { id: 1, org: 'mill', team: 'agents' });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  }
  await quiet(() => platform.autoApprove(w.portal, {
    channel: into, on: true, domains: ['mill.example'], by: ADMIN,
  }));
  const args = {
    id: 1, channel, into, status,
  };
  return { ...w, args };
}

describe('redirecting an unused portal reservation', () => {
  for (const status of ['pending', 'approved']) {
    it(`offers an explicit move when ${status}, and keeps other members private`, async () => {
      const w = await reserved(status);
      const { channel, into } = w.args;
      const bo = await w.token({ user: BO, profile: { ownerOrg: OTHER_ORG } });
      assert.equal((await quiet(() => w.send({ bearer: bo }))).status, 201);
      const [old] = w.db.rows('SELECT actor, cursor_key FROM integration_members WHERE channel = ?', channel);
      const offered = await actions(w);
      const action = offered.find((a) => a.id.startsWith('consolidate:'));
      assert.ok(action, JSON.stringify(offered));
      if (status === 'pending') {
        const resume = offered.find((a) => a.id.startsWith('resume:'));
        assert.ok(!resume.fields.some((f) => f.name === 'name'));
        assert.equal((await post(w, 'approve', { id: 1, name: 'agents-mill' })).status, 409);
      }
      const done = await quiet(() => w.staff(w.admin, 'POST', '/api/requests/resolve', {
        key, action: action.id,
      }));
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.deepEqual(w.db.rows('SELECT channel FROM integration_customers'), [{ channel: into }]);
      assert.deepEqual(w.db.rows('SELECT channel FROM channel_audiences'), [{ channel: into }]);
      const [member] = w.db.rows('SELECT * FROM integration_members WHERE subject = ?', ADA);
      assert.equal(member.channel, into);
      assert.equal(member.via, 'domain:mill.example');
      assert.equal(member.bound_email, 'ada@mill.example');
      if (old) {
        assert.equal(member.actor, old.actor);
        assert.notEqual(member.cursor_key, old.cursor_key);
      }
      assert.deepEqual(w.db.rows('SELECT status, channel, actor FROM integration_requests'), [
        { status: 'approved', channel: into, actor: member.actor },
      ]);
      assert.deepEqual(w.inbox.DB.rows('SELECT * FROM channels WHERE channel_id = ?', channel), []);
      assert.deepEqual(w.inbox.DB.rows('SELECT * FROM rules WHERE pattern = ?', `^${channel}$`), []);
      assert.deepEqual(w.inbox.DB.rows('SELECT * FROM channel_audiences WHERE channel_id = ?', channel), []);
      assert.equal(w.inbox.DB.rows('SELECT * FROM rules WHERE pattern = ?', `^${into}$`).length, 2);
      assert.deepEqual((await w.list()).body.items, []);
      const wrong = await w.token({ profile: { email: 'other@mill.example' } });
      assert.equal((await w.list({ bearer: wrong })).status, 403);
      const sent = await quiet(() => w.send());
      assert.equal(sent.body.channelId, into);
      assert.equal((await w.list({ bearer: bo })).body.items.length, 1);
      const retry = await post(w, 'consolidate', w.args);
      assert.equal(retry.body.already, true);
      assert.equal(w.db.rows("SELECT * FROM integration_log WHERE what = 'channel.consolidated'").length, 1);
    });
  }

  it('checks the route and admin role even when the app has a delegated manager', async () => {
    const w = await reserved();
    w.db.sqlite.exec("UPDATE integration_hosts SET team = 'agents'");
    assert.equal((await post(w, 'consolidate', w.args, viewer(MANAGER, 'manager'))).status, 403);
    w.inbox.DB.sqlite.prepare("UPDATE rules SET value = 'elsewhere' WHERE target = 'org' AND pattern = ?")
      .run(`^${w.args.channel}$`);
    assert.equal((await post(w, 'consolidate', w.args)).status, 409);
    assert.ok(!(await actions(w)).some((a) => a.id.startsWith('consolidate:')));
  });

  it('refuses a first message committed after the offer, without touching it', async () => {
    const w = await reserved();
    assert.ok((await actions(w)).length);
    const sent = await quiet(() => w.send());
    assert.equal(sent.body.channelId, w.args.channel);
    assert.equal((await move(w)).status, 409);
    assert.equal((await w.list()).body.items[0].id, sent.body.threadId);
  });

  it('rejects a post authorized before the move rather than recreating the old channel', async () => {
    const w = await reserved();
    const { db } = w;
    const write = db.batch;
    let moved;
    db.batch = async (statements) => {
      db.batch = write;
      moved = await move(w);
      return write(statements);
    };
    const send = () => quiet(() => w.send({ key: 'first-send' }));
    assert.equal((await send()).status, 503);
    assert.ok(moved.ok);
    assert.deepEqual(db.rows('SELECT id FROM channels'), []);
    assert.deepEqual(db.rows('SELECT * FROM integration_receipts'), []);
    const retried = await send();
    assert.equal(retried.status, 201);
    assert.equal(retried.body.channelId, w.args.into);
  });

  it('offers only cleanup after a lost reply, and keeps the original member', async () => {
    const w = await reserved();
    assert.ok((await move(w)).ok); // The portal committed, but the inbox never saw its reply.
    const [cleanup] = await actions(w);
    assert.match(cleanup.id, /^cleanup:/);
    const before = w.db.rows('SELECT * FROM integration_members');
    const res = await quiet(() => w.staff(w.admin, 'POST', '/api/requests/resolve', {
      key, action: cleanup.id,
    }));
    assert.equal(res.status, 200);
    assert.deepEqual(await actions(w), []);
    assert.deepEqual(w.db.rows('SELECT * FROM integration_members'), before);
    assert.deepEqual(w.inbox.DB.rows('SELECT * FROM channels WHERE channel_id = ?', w.args.channel), []);
  });

  it('rolls back the claim and the old membership on a failed destination insert', async () => {
    const w = await reserved();
    w.db.sqlite.exec(`CREATE TRIGGER interrupted BEFORE INSERT ON integration_members
      BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    await assert.rejects(move(w), /interrupted/);
    assert.equal(w.db.rows('SELECT channel FROM integration_requests')[0].channel, w.args.channel);
    assert.deepEqual(w.db.rows("SELECT * FROM integration_log WHERE what = 'channel.consolidated'"), []);
    assert.equal((await w.list()).status, 200);
  });

  it('does not remove a channel that a second member has joined', async () => {
    const w = await reserved();
    const bearer = await w.token({ user: 'A00000000000000000000001@AdobeID' });
    assert.equal((await quiet(() => w.list({ bearer }))).status, 200);
    assert.equal((await move(w)).status, 409);
    assert.equal(w.db.rows('SELECT * FROM integration_members WHERE channel = ?', w.args.channel).length, 2);
  });

  for (const [sql, side] of [
    ['UPDATE integration_members SET active = 0 WHERE channel = ?', 'channel'],
    ['UPDATE integration_customers SET enabled = 0 WHERE channel = ?', 'into'],
    ['UPDATE integration_customers SET auto_approve = 0 WHERE channel = ?', 'into'],
    ["UPDATE channel_audiences SET audience = 'shared' WHERE channel = ?", 'into'],
    ["UPDATE channel_audiences SET audience = 'shared' WHERE channel = ?", 'channel'],
    ['DELETE FROM integration_catches WHERE channel = ?', 'into'],
    ['UPDATE integration_requests SET email = NULL WHERE channel = ?', 'channel'],
  ]) {
    it(`rechecks before moving: ${sql}`, async () => {
      const w = await reserved();
      w.db.sqlite.prepare(sql).run(w.args[side]);
      assert.equal((await move(w)).status, 409);
    });
  }

  it('refuses another app even when the name matches', async () => {
    const w = await reserved();
    const { channel } = w.args;
    const other = w.handMade('desk', OTHER_ORG, 'agents-mill');
    const res = await platform.consolidateAccess(w.portal, { ...w.args, into: other, by: ADMIN });
    assert.equal(res.status, 409);
    assert.equal(w.db.rows('SELECT channel FROM integration_members WHERE subject = ?', ADA)[0].channel, channel);
  });
});
