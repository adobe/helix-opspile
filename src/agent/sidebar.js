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

import { entryOf } from '../drafts.js';
import { notifyRoom } from '../notify.js';
import { keepSidebarAnswer, sidebarNote } from '../sidebar.js';
import { modelProblem } from './model.js';
import { sidebarTurns, turnSidebar } from './turn.js';
import { awake } from '../quiet.js';

/**
 * The agent's side of the sidebar (src/sidebar.js). `agent` is the ThreadAgent (its `env`,
 * `name`, `syncTools`, `syncMcp` and `harness`); these functions are its `sidebar`, `inSidebar`,
 * `sidebarMessage` and the sidebar half of `keepTurn`, kept here so they run in Node tests.
 */

/**
 * ThreadAgent.sidebar: a person's sidebar message, `{ id, by, text }`, into the agent's own
 * conversation, after the run it is in (a run on new messages, say): never steered into one,
 * whose posts would then be the sidebar's. Once per message.
 */
export async function talk(agent, { id, by, text }) {
  const problem = modelProblem(agent.env);
  if (problem) {
    return { error: problem };
  }
  // Answered whatever the channel; counted in the quiet experiment (src/quiet.js).
  try {
    await awake(agent, await agent.target(), 'sidebar');
  } catch {
    // Only counted.
  }
  await agent.syncTools();
  await agent.syncMcp();
  const receipt = await agent.harness.submit(sidebarNote({ id, by, text }), {
    operationId: `sidebar:${id}`,
    whenBusy: 'followUp',
  });
  return { ok: true, accepted: receipt.accepted };
}

/**
 * ThreadAgent.inSidebar: whether the turn running now answers a sidebar message, so that
 * nothing it does reaches the channel unless its author granted post_message themselves
 * (src/agent/tools.js `sidebarRefusal`). A transcript that cannot be read counts as one: posting
 * waits for the next turn rather than risk it.
 */
export async function inSidebar(agent) {
  try {
    return Boolean(turnSidebar(await agent.harness.messages()));
  } catch {
    return true;
  }
}

/**
 * ThreadAgent.sidebarMessage: the id of the sidebar message the turn running now answers, or
 * null (a turn on the thread's messages, or a transcript that cannot be read), for the tools
 * that act for the person who wrote it (src/agent/channelrequest.js, src/agent/memberrequest.js).
 * In `session`, a conversation of a knowledge base's page (src/agent/kbchat.js): its message
 * the turn answers, whose words request_partner_link cites.
 */
export async function currentSidebar(agent, session = null) {
  try {
    return turnSidebar(await agent.harness.messages(...(session ? [{ session }] : [])));
  } catch {
    return null;
  }
}

/**
 * Who wrote the sidebar message the turn running now answers (a person's id), or null: a turn on
 * the thread's messages, one whose input is not a sidebar message of this agent's entry (a
 * message steered in last), or a transcript that cannot be read. Asked as a script calls a
 * personal MCP server, which works only for its owner (src/agent/mcp.js `AgentMcp.call`).
 */
export async function currentSpeaker(agent) {
  const id = await currentSidebar(agent);
  if (!id) {
    return null;
  }
  const row = await agent.env.DB.prepare(`SELECT person FROM sidebar_messages
    WHERE id = ? AND thread = ? AND role = 'person'`).bind(id, agent.name).first();
  return row && row.person !== null && row.person !== undefined ? row.person : null;
}

/**
 * The agent's finished answer to a sidebar message (`turn`, with its `sidebar` id), into the
 * thread's sidebar; the inboxes of the thread's teams hear of it. Whether it was written.
 */
export async function keepAnswer(agent, turn) {
  const { env } = agent;
  if (!await keepSidebarAnswer(env, agent.name, turn)) {
    return false;
  }
  const entry = await entryOf(env, agent.name).catch(() => null);
  if (entry) {
    await notifyRoom(env, entry.teams, { type: 'sidebar', thread: entry.key });
  }
  return true;
}

/**
 * The agent's finished answers to sidebar messages in its transcript, each into the thread's
 * sidebar (`keepAnswer`) once it has changed since it was last kept (`sidebar-kept` in storage):
 * every one, not only the latest turn's, since another input may be queued right behind one. If
 * writing one fails, none of them is marked kept, and the next call tries again.
 */
export async function keepAnswers(agent) {
  const { storage } = agent.ctx;
  const turns = sidebarTurns(await agent.harness.messages()).filter((t) => t.state !== 'working');
  if (!turns.length) {
    return 0;
  }
  const before = new Map((await storage.get('sidebar-kept')) || []);
  // Only the transcript's: what a reset or compaction let go of is not asked about again.
  const kept = new Map();
  let written = 0;
  let changed = before.size !== turns.length;
  for (const turn of turns) {
    const sig = `${turn.state}:${turn.endedAt}:${turn.text}`;
    if (before.get(turn.sidebar) !== sig) {
      // eslint-disable-next-line no-await-in-loop
      if (await keepAnswer(agent, turn)) {
        written += 1;
      }
      changed = true;
    }
    kept.set(turn.sidebar, sig);
  }
  if (changed) {
    await storage.put('sidebar-kept', [...kept]);
  }
  return written;
}
