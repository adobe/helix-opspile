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
import { afterEach, describe, it } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { whenBusy } from '../src/agent/delivery.js';
import {
  currentSpeaker, inSidebar, keepAnswer, keepAnswers, talk,
} from '../src/agent/sidebar.js';
import { agentToolsExtension, opspileExtension, sidebarRefusal } from '../src/agent/tools.js';
import {
  grantedBy, grantToolRequest, insertToolRequest, revokeToolRequest,
} from '../src/toolrequests.js';
import { latestTurn, sidebarTurns, turnSidebar } from '../src/agent/turn.js';
import {
  addSidebarFollowup, addSidebarMessage, inputText, keepSidebarAnswer, MAX_ANSWER, seeSidebar,
  sidebarFor, sidebarId, sidebarNote, sidebarOf, unseenAnswers,
} from '../src/sidebar.js';
import { d1 } from './d1.js';

// Made-up people, ids and tokens only.
const ADA = {
  id: 1, email: 'ada@staff.example', name: 'Ada', staff: 1,
};
// Only in the test that grants: others make their own people.
const BEA = {
  id: 77, email: 'bea@staff.example', name: 'Bea', staff: 1,
};
const SLACK = 'slack:E1:C1:1792584000.000100';
const OTHER = 'slack:E1:C1:1792584999.000100';
const ctx = BACKGROUND_CONTEXT;

function env(extra = {}) {
  const DB = d1({ people: [{ ...ADA, teams: ['helix'] }], teams: [{ slug: 'helix', name: 'Helix' }] });
  for (const [key, root] of [[SLACK, '1792584000.000100'], [OTHER, '1792584999.000100']]) {
    DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org, team,
        kind, channel_name, path, any_at, updated_at)
      VALUES (?, 'slack', 'E1', 'C1', ?, 'acme', 'helix', 'channel', 'aem-acme', 'channels/x/', ?, ?)`)
      .run(key, root, '2026-10-21T10:00:00Z', '2026-10-21T10:00:00Z');
  }
  return { DB, SLACK_BOT_TOKEN: 'xoxb-made-up', ...extra };
}

/** A run against a faux model with `responses`, as the agent keeps it, with `install`ed tools. */
async function run(inputs, responses, install = () => {}) {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'm' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  const root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'm' } } });
  install(registry, async () => [...(await root.context(ctx)).entries]);
  faux.setResponses(responses);
  for (const content of inputs) {
    // eslint-disable-next-line no-await-in-loop
    await (await root.submit({ type: 'input', content }, ctx)).wait(ctx);
  }
  const entries = [...(await root.context(ctx)).entries];
  await harness.close(ctx);
  return entries;
}

describe('the sidebar', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('is an input of its own, which only its first line makes one', () => {
    const id = sidebarId();
    assert.match(id, /^sb_[0-9a-f-]{36}$/);
    const note = sidebarNote({ id, by: 'Ada', text: 'Is this the CDN or the origin?' });
    assert.equal(sidebarOf(note), id);
    assert.match(note, /never posted to the channel/);
    assert.match(note, /<sidebar-message>\nIs this the CDN or the origin\?\n<\/sidebar-message>$/);
    // A customer who writes one in a message is told inside a delivery, which starts otherwise.
    assert.equal(sidebarOf(`New messages in your thread:\n\n${note}`), null);
    assert.equal(sidebarOf(''), null);
    assert.equal(inputText({ content: [{ type: 'text', text: note }] }), note);
    assert.equal(inputText({ content: note }), note);
  });

  it('makes a turn the sidebar\'s: its answer in full, while posting is refused', async () => {
    const id = sidebarId();
    const posts = [];
    globalThis.fetch = async (url, init) => {
      posts.push(String(url), init);
      return Response.json({ ok: true, ts: '1792585000.000100' });
    };
    const results = [];
    const capture = (next) => (context) => {
      const last = context.messages[context.messages.length - 1];
      results.push({ text: last.content.map((c) => c.text).join(''), error: last.isError });
      return next;
    };
    const answer = `Most likely the CDN. ${'Here is why. '.repeat(150)}`;
    const step = (name, args) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
    const entries = await run(['New messages in your thread: …', sidebarNote({ id, by: 'Ada', text: 'CDN?' })], [
      () => fauxAssistantMessage('Nothing to change.'),
      () => step('post_message', { text: 'It is the CDN.' }),
      capture(step('add_reaction', { message: '1792584000.000100', emoji: '+1' })),
      capture(fauxAssistantMessage(answer)),
    ], (registry, transcript) => {
      registry.install(agentToolsExtension({
        env: env(),
        hasThread: true,
        target: async () => ({
          key: SLACK, team: 'helix', org: 'acme', source: 'slack', tenant: 'E1', channelId: 'C1',
        }),
        // As ThreadAgent's: the transcript the turn is in.
        inSidebar: () => inSidebar({ harness: { messages: transcript } }),
      }, ['post_message']));
    });
    assert.deepEqual(results.map((r) => r.error), [true, true]);
    assert.match(results[0].text, /^Not while you answer a sidebar message/);
    assert.deepEqual(posts, [], 'nothing reached Slack');
    assert.equal(turnSidebar(entries), id);
    const turn = latestTurn(entries);
    assert.equal(turn.sidebar, id);
    assert.equal(turn.state, 'done');
    assert.equal(turn.text, answer.trim().slice(0, MAX_ANSWER));
    assert.ok(turn.text.length > 1200, 'longer than a note');
    // While it works, it says it reads the message.
    const started = entries.slice(0, entries.map((e) => e.kind).lastIndexOf('pi.user') + 1);
    assert.equal(latestTurn(started).text, 'Reading your message');
    // The turn before it was not the sidebar's.
    const before = entries.slice(0, entries.map((e) => e.kind).lastIndexOf('pi.user'));
    assert.equal(turnSidebar(before), null);
    assert.equal(latestTurn(before).sidebar, undefined);
  });

  it('posts from the sidebar of whoever granted post_message themselves, and only theirs', async () => {
    const e = env();
    e.DB.sqlite.prepare('INSERT INTO people (id, email, name, staff) VALUES (?, ?, ?, ?)')
      .run(BEA.id, BEA.email, BEA.name, BEA.staff);
    const id = sidebarId();
    await addSidebarMessage(e, SLACK, {
      id, person: ADA.id, name: ADA.name, text: 'Post it, I granted it.',
    });
    // Ada granted it to this thread (src/toolrequests.js), as decideTool does.
    const grant = async (by) => {
      const r = await insertToolRequest(e, `tr${by}`, SLACK, {
        sidebar: id, kind: 'tool', name: 'post_message', title: 'Post messages', reason: 'To answer.',
      });
      assert.ok(await grantToolRequest(e, r.id, by));
      return r.id;
    };
    const granted = await grant(ADA.id);
    const posts = [];
    globalThis.fetch = async (url, init) => {
      posts.push(JSON.parse(init.body));
      return Response.json({ ok: true, ts: '1792585000.000100' });
    };
    const results = [];
    const capture = (next) => (context) => {
      const last = context.messages[context.messages.length - 1];
      results.push({ text: last.content.map((c) => c.text).join(''), error: last.isError });
      return next;
    };
    const step = (name, args) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
    await run([sidebarNote({ id, by: 'Ada', text: 'Post it, I granted it.' })], [
      () => step('post_message', { text: 'It is the CDN.' }),
      capture(fauxAssistantMessage('Posted it.')),
    ], (registry, transcript) => {
      registry.install(agentToolsExtension({
        env: e,
        hasThread: true,
        target: async () => ({
          key: SLACK, team: 'helix', org: 'acme', source: 'slack', tenant: 'E1', channelId: 'C1',
        }),
        posted: async () => {},
        // As ThreadAgent's: the transcript the turn is in, and who wrote its sidebar message.
        inSidebar: () => inSidebar({ harness: { messages: transcript } }),
        speaker: () => currentSpeaker({ env: e, name: SLACK, harness: { messages: transcript } }),
      }, ['post_message']));
    });
    assert.deepEqual(results.map((r) => r.error), [false]);
    assert.match(results[0].text, /^posted on Slack/);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].text, 'It is the CDN.');

    // The same check, for each turn it refuses.
    const turn = (inside, speaker) => ({
      env: e, inSidebar: async () => inside, speaker: async () => speaker,
    });
    assert.equal(await sidebarRefusal(turn(true, ADA.id), SLACK), null);
    assert.equal(await sidebarRefusal(turn(false, null), SLACK), null, 'a turn on the thread');
    // Bea's sidebar message does not post on the grant Ada gave.
    assert.match(await sidebarRefusal(turn(true, BEA.id), SLACK), /^Not while you answer a sidebar message/);
    // Nobody: a thread message steered in, or a transcript that cannot be read.
    assert.match(await sidebarRefusal(turn(true, null), SLACK), /^Not while/);
    const unreadable = {
      env: e,
      inSidebar: async () => true,
      speaker: async () => {
        throw new Error('gone');
      },
    };
    assert.match(await sidebarRefusal(unreadable, SLACK), /^Not while/);
    // Another thread, the grant ended, a D1 that fails: no.
    assert.match(await sidebarRefusal(turn(true, ADA.id), OTHER), /^Not while/);
    const later = new Date(Date.now() + 25 * 60 * 60 * 1000);
    assert.match(await sidebarRefusal(turn(true, ADA.id), SLACK, later), /^Not while/);
    const overloaded = () => {
      throw new Error('overloaded');
    };
    const failing = { ...turn(true, ADA.id), env: { DB: { prepare: overloaded } } };
    assert.match(await sidebarRefusal(failing, SLACK), /^Not while/);
    // Revoked: no more.
    assert.ok(await revokeToolRequest(e, granted, BEA.id));
    assert.equal(await grantedBy(e, SLACK, 'post_message', ADA.id), false);
    assert.match(await sidebarRefusal(turn(true, ADA.id), SLACK), /^Not while/);
    // Bea's own grant lets her sidebar post, not Ada's.
    await grant(BEA.id);
    assert.equal(await sidebarRefusal(turn(true, BEA.id), SLACK), null);
    assert.match(await sidebarRefusal(turn(true, ADA.id), SLACK), /^Not while/);
  });

  it('keeps the answer to each of two queued questions, also while the next turn works', async () => {
    const e = env();
    const ask = (text) => addSidebarMessage(e, SLACK, {
      id: sidebarId(), person: ADA.id, name: ADA.name, text,
    });
    const first = await ask('CDN?');
    const second = await ask('And the origin?');
    const entries = await run([
      sidebarNote({ id: first.id, by: 'Ada', text: 'CDN?' }),
      sidebarNote({ id: second.id, by: 'Ada', text: 'And the origin?' }),
      'New messages in your thread: …',
    ], [
      () => fauxAssistantMessage('The CDN.'),
      () => fauxAssistantMessage('The origin is fine.'),
      () => fauxAssistantMessage('Nothing to change.'),
    ]);
    // Cut where the delivery behind them has just started: the latest turn is not the sidebar's.
    const working = entries.slice(0, entries.map((x) => x.kind).lastIndexOf('pi.user') + 1);
    assert.equal(latestTurn(working).sidebar, undefined);
    const storage = new Map();
    const agent = {
      env: e,
      name: SLACK,
      ctx: {
        storage: { get: async (k) => storage.get(k), put: async (k, v) => storage.set(k, v) },
      },
      harness: { messages: async () => working },
    };
    assert.equal(await keepAnswers(agent), 2);
    const puts = [];
    agent.ctx.storage.put = async (k, v) => {
      puts.push(k);
      storage.set(k, v);
    };
    assert.equal(await keepAnswers(agent), 0, 'once');
    assert.deepEqual(puts, [], 'nothing written when nothing changed');
    assert.deepEqual((await sidebarFor(e, [SLACK])).filter((m) => m.role === 'agent')
      .map((m) => [m.reply_to, m.body]), [[first.id, 'The CDN.'], [second.id, 'The origin is fine.']]);
  });

  it('counts a sidebar turn another input took over as failed, and keeps deliveries out of it', async () => {
    const id = sidebarId();
    const entries = await run([sidebarNote({ id, by: 'Ada', text: 'CDN?' }), 'New messages …'], [
      () => fauxAssistantMessage(fauxToolCall('get_draft', {}), { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('Nothing to change.'),
      () => fauxAssistantMessage('Nothing to change.'),
    ]);
    // As a steer would leave it: the sidebar's input, a tool call, then the next input.
    const users = entries.map((x, i) => (x.kind === 'pi.user' ? i : -1)).filter((i) => i >= 0);
    const call = entries.findIndex((x) => x.kind === 'pi.assistant');
    const steered = [...entries.slice(0, call + 1), ...entries.slice(users[1])];
    const [turn] = sidebarTurns(steered);
    assert.deepEqual([turn.sidebar, turn.state, turn.text], [id, 'failed', 'The turn did not finish.']);
    // So new messages follow a pending sidebar message instead of steering into it.
    const pending = (list) => ({ harness: { pending: async () => list } });
    assert.equal(await whenBusy(pending([{ operationId: `sidebar:${id}`, status: 'running' }])), 'followUp');
    assert.equal(await whenBusy(pending([{ operationId: 'messages:1', status: 'running' }])), 'steer');
    assert.equal(await whenBusy(pending([])), 'steer');
    const unreadable = async () => {
      throw new Error('gone');
    };
    assert.equal(await whenBusy({ harness: { pending: unreadable } }), 'followUp');
  });

  it('counts a transcript it cannot read as the sidebar\'s, so nothing is posted', async () => {
    const gone = async () => {
      throw new Error('gone');
    };
    assert.equal(await inSidebar({ harness: { messages: gone } }), true);
    assert.equal(await inSidebar({ harness: { messages: async () => [] } }), false);
  });

  it('goes into the agent\'s conversation after what it is doing, once', async () => {
    const submitted = [];
    const agent = {
      env: {
        AGENT_MODEL: 'claude', AGENT_GATEWAY: 'g', BEDROCK_API_KEY: 'made-up', AI_GATEWAY_ACCOUNT: 'a',
      },
      syncTools: async () => {},
      syncMcp: async () => {},
      harness: {
        async submit(input, options) {
          submitted.push([input, options]);
          return { accepted: true };
        },
      },
    };
    const id = sidebarId();
    assert.deepEqual(await talk(agent, { id, by: 'Ada', text: 'CDN?' }), { ok: true, accepted: true });
    assert.equal(submitted[0][0], sidebarNote({ id, by: 'Ada', text: 'CDN?' }));
    assert.deepEqual(submitted[0][1], { operationId: `sidebar:${id}`, whenBusy: 'followUp' });
    // A deployment without a model says so, and tells the agent nothing.
    assert.match((await talk({ ...agent, env: {} }, { id, by: 'Ada', text: 'CDN?' })).error, /^missing /);
    assert.equal(submitted.length, 1);
  });

  it('keeps one answer per message of the thread, which a failed one does not end', async () => {
    const e = env();
    const notified = [];
    e.ROOMS = {
      idFromName: (name) => name,
      get: (name) => ({
        async fetch(url, init) {
          notified.push([name, JSON.parse(init.body)]);
          return new Response('ok');
        },
      }),
    };
    const asked = await addSidebarMessage(e, SLACK, {
      id: sidebarId(), person: ADA.id, name: ADA.name, text: 'CDN?',
    });
    const turn = (fields) => ({
      state: 'done', sidebar: asked.id, text: 'The CDN.', startedAt: '2026-10-21T10:00:00.000Z', endedAt: '2026-10-21T10:01:00.000Z', ...fields,
    });
    // Not for a message of another thread, nor for one that is not there.
    assert.equal(await keepSidebarAnswer(e, OTHER, turn()), false);
    assert.equal(await keepSidebarAnswer(e, SLACK, turn({ sidebar: sidebarId() })), false);
    assert.equal(await keepSidebarAnswer(e, SLACK, turn({ state: 'working' })), false);
    // A failure first, then the answer of the next attempt; then nothing replaces it.
    assert.equal(await keepAnswer({ env: e, name: SLACK }, turn({ state: 'failed', text: 'The turn did not finish.' })), true);
    const answer = `${asked.id}:answer`;
    // Ada saw the failure (nobody else can mark it); the answer that replaces it is new to her.
    assert.deepEqual(await unseenAnswers(e, [SLACK, OTHER], ADA.id), new Map([[SLACK, [answer]]]));
    assert.equal(await seeSidebar(e, 2, [answer]), 0);
    assert.equal(await seeSidebar(e, ADA.id, [answer, asked.id]), 1);
    assert.equal(await seeSidebar(e, ADA.id, [answer]), 0);
    assert.deepEqual(await unseenAnswers(e, [SLACK], ADA.id), new Map());
    assert.equal(await keepAnswer({ env: e, name: SLACK }, turn()), true);
    assert.deepEqual(await unseenAnswers(e, [SLACK], ADA.id), new Map([[SLACK, [answer]]]));
    assert.equal(await keepAnswer({ env: e, name: SLACK }, turn({ text: 'Something else.' })), false);
    assert.deepEqual(notified, [
      ['helix', { type: 'sidebar', thread: SLACK }], ['helix', { type: 'sidebar', thread: SLACK }],
    ]);
    const list = await sidebarFor(e, [SLACK]);
    assert.deepEqual(list.map((m) => [m.role, m.body, m.state, m.reply_to, m.by && m.by.name]), [
      ['person', 'CDN?', 'done', null, 'Ada'],
      ['agent', 'The CDN.', 'done', asked.id, null],
    ]);
    assert.deepEqual([list[1].to, list[1].unseen], [ADA.id, true]);
    assert.equal('unseen' in list[0], false);
    assert.deepEqual(await sidebarFor(e, [OTHER]), []);
  });

  it('follows up on an answered message: to its person, unseen, three times in a week', async () => {
    const e = env();
    const asked = await addSidebarMessage(e, SLACK, {
      id: sidebarId(), person: ADA.id, name: ADA.name, text: 'Is Bo in the team?',
    });
    const at = new Date(Date.parse(asked.at) + 60 * 1000);
    const follow = (fields, now = at) => addSidebarFollowup(e, SLACK, {
      to: asked.id, text: 'Bo is in now.', ...fields,
    }, now);
    // Not before it is answered, nor for another thread's message or one that is not there.
    assert.match((await follow()).error, /no answer yet/);
    await keepSidebarAnswer(e, SLACK, {
      state: 'done', sidebar: asked.id, text: 'Not yet.', endedAt: asked.at,
    });
    const elsewhere = await addSidebarFollowup(e, OTHER, { to: asked.id, text: 'x' }, at);
    assert.match(elsewhere.error, /no sidebar message/);
    assert.match((await follow({ to: sidebarId() })).error, /no sidebar message/);
    assert.match((await follow({ text: '  ' })).error, /write what/);
    const first = await follow();
    assert.deepEqual(first.message, {
      id: `${asked.id}:followup:1`,
      role: 'agent',
      by: null,
      body: 'Bo is in now.',
      state: 'done',
      reply_to: asked.id,
      at: at.toISOString(),
      to: ADA.id,
      unseen: true,
    });
    assert.equal(first.to, 'Ada');
    assert.deepEqual(await unseenAnswers(e, [SLACK], ADA.id), new Map([
      [SLACK, [`${asked.id}:answer`, `${asked.id}:followup:1`]],
    ]));
    assert.equal((await follow()).message.id, `${asked.id}:followup:2`);
    assert.equal((await follow()).message.id, `${asked.id}:followup:3`);
    assert.match((await follow()).error, /3 times already/);
    // A week on, it is the note's.
    const other = await addSidebarMessage(e, SLACK, {
      id: sidebarId(), person: ADA.id, name: ADA.name, text: 'And Cy?',
    });
    await keepSidebarAnswer(e, SLACK, { state: 'done', sidebar: other.id, text: 'No.' });
    const late = new Date(Date.parse(other.at) + 8 * 24 * 60 * 60 * 1000);
    const stale = await addSidebarFollowup(e, SLACK, { to: other.id, text: 'x' }, late);
    assert.match(stale.error, /more than 7 days old/);
    const ids = (await sidebarFor(e, [SLACK])).map((m) => m.id);
    assert.deepEqual(ids.filter((id) => id.startsWith(asked.id)), [
      asked.id, `${asked.id}:answer`, `${asked.id}:followup:1`, `${asked.id}:followup:2`,
      `${asked.id}:followup:3`,
    ]);
  });

  it('follows up from a turn on the thread, never from one that answers the sidebar', async () => {
    const e = env();
    const asked = await addSidebarMessage(e, SLACK, {
      id: sidebarId(), person: ADA.id, name: ADA.name, text: 'Is Bo in the team?',
    });
    await keepSidebarAnswer(e, SLACK, { state: 'done', sidebar: asked.id, text: 'Not yet.' });
    const results = [];
    const capture = (next) => (context) => {
      const last = context.messages[context.messages.length - 1];
      results.push({ text: last.content.map((c) => c.text).join(''), error: last.isError });
      return next;
    };
    const step = (name, args) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
    const followup = (text) => step('sidebar_followup', { message: asked.id, text });
    await run([sidebarNote({ id: asked.id, by: 'Ada', text: 'Is Bo in the team?' }), 'New messages in your thread: …'], [
      () => followup('From the sidebar turn.'),
      capture(fauxAssistantMessage('Not yet.')),
      () => followup('Bo is in the team now.'),
      capture(fauxAssistantMessage('Bo was added; I told Ada in the sidebar.')),
    ], (registry, transcript) => {
      registry.install(opspileExtension({
        env: e,
        hasThread: true,
        target: async () => ({
          key: SLACK, team: 'helix', org: 'acme', source: 'slack', tenant: 'E1', channelId: 'C1',
        }),
        inSidebar: () => inSidebar({ harness: { messages: transcript } }),
      }));
    });
    assert.deepEqual(results.map((r) => r.error), [true, false]);
    assert.match(results[0].text, /^Not while you answer a sidebar message/);
    assert.match(results[1].text, /^Written to Ada in the sidebar/);
    const list = await sidebarFor(e, [SLACK]);
    assert.deepEqual(list.map((m) => [m.role, m.body]), [
      ['person', 'Is Bo in the team?'], ['agent', 'Not yet.'], ['agent', 'Bo is in the team now.'],
    ]);
    // The one that was written is a follow-up of the agent's (src/agentactions.js).
    assert.deepEqual(e.DB.rows('SELECT agent, action FROM agent_actions'), [{ agent: SLACK, action: 'sidebar_followup' }]);
  });
});

describe('the sidebar\'s names', () => {
  // Colleagues whose rows have no name, as a row made from a mail address alone has none: Bo has
  // a Slack account that names him, Cy has no account at all.
  const BO = {
    id: 2, email: 'bo.lund@staff.example', name: null, staff: 1,
  };
  const CY = {
    id: 3, email: 'cy.park@staff.example', name: null, staff: 1,
  };
  const account = (e, person, userId, name) => e.DB.sqlite.prepare(`INSERT INTO identities
      (source, tenant, user_id, kind, name, person, fetched_at)
    VALUES ('slack', 'E1', ?, 'person', ?, ?, '2026-10-21T10:00:00Z')`).run(userId, name, person);
  const named = (e) => Object.fromEntries(e.DB.rows('SELECT id, name FROM people ORDER BY id')
    .map((p) => [p.id, p.name]));
  function people() {
    const e = env();
    for (const p of [BO, CY]) {
      e.DB.sqlite.prepare('INSERT INTO people (id, email, name, staff) VALUES (?, ?, ?, ?)')
        .run(p.id, p.email, p.name, p.staff);
    }
    account(e, BO.id, 'U2', 'Bo Lund');
    return e;
  }

  it('names who wrote as their card does, where their row has no name: else by their mail address', async () => {
    const e = people();
    // Written before their rows were named: the sidebar's list reads the names when it is asked.
    for (const [i, p] of [ADA, BO, CY].entries()) {
      e.DB.sqlite.prepare(`INSERT INTO sidebar_messages (id, thread, role, person, body, at)
        VALUES (?, ?, 'person', ?, 'CDN?', ?)`).run(`sb_${i}`, SLACK, p.id, `2026-10-21T10:0${i}:00.000Z`);
    }
    await keepSidebarAnswer(e, SLACK, {
      state: 'done', sidebar: 'sb_2', text: 'The CDN.', endedAt: '2026-10-21T10:03:00.000Z',
    });
    const list = await sidebarFor(e, [SLACK]);
    assert.deepEqual(list.map((m) => [m.role, m.by && m.by.name]), [
      ['person', 'Ada'], ['person', 'Bo Lund'], ['person', 'cy.park'], ['agent', null],
    ]);
    // The agent's follow-up is written to them by the same name, not to "them".
    const followup = await addSidebarFollowup(e, SLACK, { to: 'sb_2', text: 'It was the CDN.' }, new Date('2026-10-21T11:00:00Z'));
    assert.equal(followup.to, 'cy.park');
  });

  it('records the name of whoever writes where their row has none, and keeps one it has', async () => {
    const e = people();
    account(e, ADA.id, 'U1', 'Ada Lovelace');
    const write = (person, name) => addSidebarMessage(e, SLACK, {
      id: sidebarId(), person, name, text: 'CDN?',
    });
    // Bo's own account names him; Ada keeps the name she has, whatever her account says (which
    // her card shows before a name without a space).
    assert.equal((await write(BO.id, null)).by.name, 'Bo Lund');
    assert.equal((await write(ADA.id, 'Ada')).by.name, 'Ada Lovelace');
    assert.deepEqual(named(e), { 1: 'Ada', 2: 'Bo Lund', 3: null });
    // Cy has no account: a mail address is never written as a name, though it names him here.
    assert.equal((await write(CY.id, CY.email)).by.name, 'cy.park');
    assert.deepEqual(named(e), { 1: 'Ada', 2: 'Bo Lund', 3: null });
    // The name he is signed in with is recorded, and nobody else's row changes.
    assert.equal((await write(CY.id, ' Cy Park ')).by.name, 'Cy Park');
    assert.equal((await write(CY.id, 'Someone Else')).by.name, 'Cy Park');
    assert.deepEqual(named(e), { 1: 'Ada', 2: 'Bo Lund', 3: 'Cy Park' });
  });
});
