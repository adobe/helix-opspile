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
 * What is kept for the Impact view (migration 0172): the days someone used opspile, the posts sent
 * from it, every judgement of a thread with its time, and the tools an agent used. Made-up people,
 * threads and ids only.
 */

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  isSignin, noteSignin, notePost, resetUsage,
} from '../src/usage.js';
import { clefJudgements } from '../src/judgements.js';
import { clearAgentLabel, setAgentLabels } from '../src/agentlabels.js';
import { applyReaction, replaceReactions } from '../src/threads.js';
import { noteToolUse } from '../src/agent/tooluse.js';
import { d1 } from './d1.js';

const SLACK = 'slack:E1:C1:1.1';
const ROOT = 'slack:E1:C1:1.1';

function env() {
  const DB = d1({
    people: [{
      id: 7, email: 'dana@staff.example', name: 'Dana', staff: 1,
    }],
  });
  return { DB };
}

describe('the days someone used opspile', () => {
  beforeEach(resetUsage);

  it('writes a person\'s day once per way in, and a new day again', async () => {
    const e = env();
    const t = Date.parse('2026-12-18T09:00:00Z');
    await noteSignin(e, 7, 'web', t);
    await noteSignin(e, 7, 'web', t + 3600000);
    await noteSignin(e, 7, 'mcp', t + 7200000);
    await noteSignin(e, 7, 'web', t + 86400000);
    assert.deepEqual(e.DB.rows('SELECT person, day, via, at FROM signins ORDER BY day, via'), [
      {
        person: 7, day: '2026-12-18', via: 'mcp', at: '2026-12-18T11:00:00.000Z',
      },
      {
        person: 7, day: '2026-12-18', via: 'web', at: '2026-12-18T09:00:00.000Z',
      },
      {
        person: 7, day: '2026-12-19', via: 'web', at: '2026-12-19T09:00:00.000Z',
      },
    ]);
  });

  it('keeps the first time of the day when another isolate wrote it already', async () => {
    const e = env();
    await noteSignin(e, 7, 'web', Date.parse('2026-12-18T09:00:00Z'));
    resetUsage();
    await noteSignin(e, 7, 'web', Date.parse('2026-12-18T15:00:00Z'));
    assert.equal(e.DB.rows('SELECT at FROM signins')[0].at, '2026-12-18T09:00:00.000Z');
  });

  it('never fails the request, and asks again after a failed write', async () => {
    let calls = 0;
    const failing = {
      DB: {
        prepare: () => ({
          bind: () => ({
            run: async () => {
              calls += 1;
              throw new Error('D1_ERROR: overloaded');
            },
          }),
        }),
      },
    };
    await noteSignin(failing, 7, 'web');
    await noteSignin(failing, 7, 'web');
    assert.equal(calls, 2);
  });

  it('counts a page loaded and something done, not a poll', () => {
    const at = (method, path) => isSignin({ method }, new URL(`https://x${path}`));
    assert.equal(at('GET', '/api/me'), true);
    assert.equal(at('POST', '/api/post'), true);
    assert.equal(at('GET', '/api/waiting'), false);
    assert.equal(at('GET', '/api/inbox'), false);
  });
});

describe('the posts sent from opspile', () => {
  it('keeps the platform\'s id, the way and how, never the text', async () => {
    const e = env();
    const res = new Response(JSON.stringify({ ok: true, id: '1.2', platform: 'slack' }));
    await notePost(e, { id: 7 }, { via: 'inbox', how: 'me', thread: SLACK }, res, Date.parse('2026-12-18T09:00:00Z'));
    await notePost(e, { id: 7 }, { via: 'inbox', how: 'me', thread: SLACK }, new Response('{"error":"no"}', { status: 409 }));
    await notePost(e, { id: 7, readonly: true }, { via: 'mcp', how: 'me' }, res);
    assert.deepEqual(e.DB.rows('SELECT * FROM person_posts'), [{
      person: 7, id: '1.2', thread: SLACK, via: 'inbox', how: 'me', at: '2026-12-18T09:00:00.000Z',
    }]);
  });
});

describe('the judgements of a thread', () => {
  it('keeps every label\'s, and none for a question Clef failed to answer', async () => {
    const e = env();
    await e.DB.batch(clefJudgements(e.DB, SLACK, '2026-12-18T09:00:00Z', { resolved: 0.2, urgency: 2.6 }));
    await e.DB.batch(clefJudgements(e.DB, SLACK, '2026-12-18T10:00:00Z', { resolved: 0.9, urgency: null }));
    // The same label job again: the first judgement stands.
    await e.DB.batch(clefJudgements(e.DB, SLACK, '2026-12-18T10:00:00Z', { resolved: 0.1, urgency: 1 }));
    assert.deepEqual(e.DB.rows('SELECT question, through, value FROM judgements ORDER BY through, question'), [
      { question: 'resolved', through: '2026-12-18T09:00:00Z', value: 0.2 },
      { question: 'urgency', through: '2026-12-18T09:00:00Z', value: 2.6 },
      { question: 'resolved', through: '2026-12-18T10:00:00Z', value: 0.9 },
      { question: 'urgency', through: '2026-12-18T10:00:00Z', value: 1 },
    ]);
  });

  it('keeps a ✅ put on and taken off, and no other reaction', async () => {
    const e = env();
    const r = {
      thread: SLACK, message: ROOT, emoji: 'white_check_mark', userKey: 'slack:E1:U7',
    };
    await applyReaction(e.DB, { ...r, at: '2026-12-18T11:00:00.000Z' });
    await applyReaction(e.DB, { ...r, at: '2026-12-18T11:00:00.000Z' });
    await applyReaction(e.DB, { ...r, emoji: 'eyes', at: '2026-12-18T11:30:00.000Z' });
    await applyReaction(e.DB, { ...r, at: '2026-12-18T12:00:00.000Z', removed: true });
    assert.deepEqual(e.DB.rows('SELECT source, who, through, value, message FROM judgements ORDER BY through'), [
      {
        source: 'check', who: 'slack:E1:U7', through: '2026-12-18T11:00:00.000Z', value: 1, message: ROOT,
      },
      {
        source: 'check', who: 'slack:E1:U7', through: '2026-12-18T12:00:00.000Z', value: 0, message: ROOT,
      },
    ]);
    await replaceReactions(e.DB, { thread: SLACK, message: ROOT }, [
      { emoji: '✅', userKey: 'teams:T1:U8', at: '2026-12-18T13:00:00.000Z' },
      { emoji: '👍', userKey: 'teams:T1:U9', at: '2026-12-18T13:00:00.000Z' },
    ]);
    assert.equal(e.DB.rows('SELECT COUNT(*) AS n FROM judgements')[0].n, 3);
  });

  it('keeps the agent\'s resolution and urgency, and what it took back', async () => {
    const e = env();
    await setAgentLabels(e.DB, SLACK, [SLACK], { resolved: 'yes', urgency: 3, kind: 'access' }, 'done', new Date('2026-12-18T09:00:00Z'));
    const n = await clearAgentLabel(e.DB, [SLACK], 'resolved');
    assert.equal(n, 1);
    const rows = e.DB.rows('SELECT question, value FROM judgements WHERE source = \'agent\' ORDER BY at, question');
    assert.deepEqual(rows.slice(0, 2), [{ question: 'resolved', value: 1 }, { question: 'urgency', value: 3 }]);
    assert.deepEqual(rows[2], { question: 'resolved', value: 0 });
  });
});

describe('the tools a thread\'s agent used', () => {
  it('keeps each tool\'s first call, once, and nothing of a knowledge-base agent', async () => {
    const e = env();
    const seen = new Set();
    await noteToolUse(e, SLACK, { name: 'kb_write' }, seen, Date.parse('2026-12-18T09:00:00Z'));
    await noteToolUse(e, SLACK, { name: 'kb_write' }, seen, Date.parse('2026-12-18T10:00:00Z'));
    // Another isolate, woken: its write is ignored.
    await noteToolUse(e, SLACK, { name: 'kb_write' }, new Set(), Date.parse('2026-12-18T11:00:00Z'));
    await noteToolUse(e, SLACK, { name: 'search_knowledge', parent: { taskId: 't', callId: 'c' } }, seen);
    await noteToolUse(e, 'kb:helix:acme', { name: 'kb_write' }, new Set());
    await noteToolUse(e, SLACK, { name: '' }, seen);
    assert.deepEqual(e.DB.rows('SELECT thread, tool FROM agent_tool_uses ORDER BY tool'), [
      { thread: SLACK, tool: 'kb_write' },
      { thread: SLACK, tool: 'search_knowledge' },
    ]);
    assert.equal(e.DB.rows('SELECT at FROM agent_tool_uses WHERE tool = \'kb_write\'')[0].at, '2026-12-18T09:00:00.000Z');
  });
});
