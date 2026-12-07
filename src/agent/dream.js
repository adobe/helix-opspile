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

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { dreamPrompt as consolidation, dreams } from '@ai-ecoverse/pi-durable-extras/dream';
import { modelProblem } from './model.js';

/*
 * A dream (the dream experiment, src/experiments.js; started by src/dreams.js): the knowledge-base
 * agent of a team and customer (`kb:<team>:<org>`) reviews the customer's knowledge base, kb-org,
 * while its channels are quiet, and makes it a more concise picture: duplicates merged, misfiled
 * concepts moved, contradictions resolved by the newest source. Each dream is a session of its
 * own, pinned to kb-org, so that nothing else is written, and it starts without the context of
 * the dreams before it.
 *
 * The mechanics are @ai-ecoverse/pi-durable-extras' `dreams`, shared with slicc-agent: the session
 * is made through the harness (`sessions.create`) and recorded, in the commit that makes it, in
 * pi's session doc `pi-durable-extras.dream`; the prompt is submitted through the harness, once
 * (operation `dream:<id>`); and its pin refuses, before it runs, any kb_write of the dream's
 * session to another knowledge base than kb-org (`dreamPin`), as kb_write itself does (`pinOf`).
 *
 * `agent` is the ThreadAgent (its `name`, `env`, `ctx.storage`, `syncTools`, `syncMcp` and
 * `harness`); these functions are its `dream`, `dreamState` and `dreamOf`, kept here so they run
 * in Node tests. A dream started before this (`dream-session:<id>`, `dream-of:<session>` and
 * `seed-pin:<session>` in its storage) is recorded in the doc when it is asked about again.
 */

// kb_write's `kb`, as it names a knowledge base (src/agent/tools.js).
const KB_IDS = { team: 'kb-team', org: 'kb-org', person: 'kb-person' };

/** What the agent is told: a dream of kb-org, on `day` (YYYY-MM-DD). */
export function dreamPrompt(day) {
  return consolidation({
    opening: `It is ${day}, and nothing has been posted in this customer's channels for eight`
      + ' hours: time to dream.',
    target: 'kb-org',
    about: 'the customer\'s knowledge base',
    unit: 'concept',
    only: 'kb-org is the only knowledge base you can write here; nobody waits for an answer.',
    orient: 'read index.md, and list every file (git_ls kb-org, recursive).',
    overlap: 'concepts about the same thing (a site, an issue, a person, a decision) under'
      + ' different names or in different directories; facts repeated across concepts; concepts'
      + ' that contradict each other; concepts outside the directory of their type; and people'
      + ' with more than one Contact. git_grep finds a name or a host across files; read the'
      + ' candidates before you change them.',
    consolidate: 'merge each set of duplicates into one concept, at the path its type belongs'
      + ' to, and delete the others in the same kb_write (with `base` for each file). Keep every'
      + ' `sources` entry, footnote and alias of what you merge, and fix the links that pointed at'
      + ' what moved. Where concepts disagree, keep what the newest dated source says and note the'
      + ' older claim as superseded, with its date; where you cannot tell which is right, keep'
      + ' both and say so. Turn relative dates ("last week") into dates where the source shows'
      + ' when it was said. Split a concept that is about unrelated things.',
    rules: 'Do not add anything the knowledge bases do not already say, look nothing up'
      + ' elsewhere, and leave stack.md and systemprompt.md alone. One kb_write per merge or move'
      + ' (up to 20 files each), its message saying what was merged into what. If kb-org is'
      + ' concise already, change nothing.',
    close: 'End with one to three sentences: what you merged, moved and deleted.',
  });
}

/** Whether a dream's session may make tool call `call`: kb_write to kb-org only. */
export function dreamPin(call) {
  if (call.name !== 'kb_write') {
    return true;
  }
  const kb = String((call.arguments && call.arguments.kb) || '');
  const id = KB_IDS[kb] || kb;
  return id === 'kb-org'
    || `This dream goes to kb-org only: ${id || 'that'} cannot be written here. Nothing was written.`;
}

/** The agent's dreams: their sessions made and their prompts submitted through its harness. */
export function dreamsOf(agent) {
  // eslint-disable-next-line no-param-reassign
  agent.dreaming ??= dreams({
    prompt: ({ input }) => dreamPrompt(input.day),
    pin: dreamPin,
    create: async (init) => Number((await agent.harness.sessions.create({ init })).id),
    submit: (conversation, { content, requestId }) => agent.harness.submit(content, {
      operationId: requestId, session: String(conversation.id), whenBusy: 'followUp',
    }),
  });
  return agent.dreaming;
}

const isKb = (agent) => String(agent.name || '').startsWith('kb:');

/**
 * Dream `id` as the doc has it; one started before (its session in `dream-session:<id>`) is
 * recorded there first, as of `day`.
 */
async function known(agent, pi, id, day) {
  const session = await agent.ctx.storage.get(`dream-session:${id}`);
  if (session) {
    await dreamsOf(agent).record(pi, {
      id: String(id), conversationId: Number(session), input: { day },
    }, BACKGROUND_CONTEXT);
  }
}

/** The dream session `session` is, or null (always, for a thread's agent). */
export async function dreamOf(agent, session) {
  if (!session || !isKb(agent)) {
    return null;
  }
  const before = await agent.ctx.storage.get(`dream-of:${session}`);
  if (before) {
    return before;
  }
  const pi = await agent.harness.pi();
  const found = await dreamsOf(agent).of(pi, Number(session), BACKGROUND_CONTEXT);
  return found ? found.id : null;
}

/**
 * The knowledge base session `session` alone may write, or null: a seed's (`seed-pin:<session>`,
 * src/agent/seed.js), or a knowledge-base agent's dream's, kb-org.
 */
export async function pinOf(agent, session, seedPin) {
  const pin = await seedPin(agent, session);
  if (pin) {
    return pin;
  }
  return (await dreamOf(agent, session)) ? 'org' : null;
}

/**
 * ThreadAgent.dream `{ id }`: dream `id` (a `kb_dreams` row) starts, in a session of its own. Asked
 * again, it is the same dream: the same session and operation, accepted once.
 */
export async function dream(agent, { id, now = new Date() } = {}) {
  if (!id) {
    return { error: 'no dream' };
  }
  if (!isKb(agent)) {
    return { error: 'only a knowledge-base agent dreams' };
  }
  const problem = modelProblem(agent.env);
  if (problem) {
    return { error: problem };
  }
  await agent.syncTools();
  await agent.syncMcp();
  const day = now.toISOString().slice(0, 10);
  const pi = await agent.harness.pi();
  await known(agent, pi, id, day);
  const { accepted } = await dreamsOf(agent)
    .start(pi, { id: String(id), input: { day } }, BACKGROUND_CONTEXT);
  return { ok: true, accepted };
}

/**
 * ThreadAgent.dreamState `{ id }`: where dream `id` stands. `{ state: 'unknown' }` (never
 * started here, or never submitted: asked again, it starts), `queued`, `running` or `parked` (its
 * run waits on its tools), or `settled` with its `status` (`done`, `unanswered`, with pi's
 * `reason`) and `note`, its closing sentences.
 */
export async function dreamState(agent, { id, now = new Date() } = {}) {
  if (!id) {
    return { state: 'unknown' };
  }
  const pi = await agent.harness.pi();
  await known(agent, pi, id, now.toISOString().slice(0, 10));
  const s = await dreamsOf(agent).state(pi, String(id), BACKGROUND_CONTEXT);
  if (s.state !== 'settled') {
    return { state: s.state };
  }
  return {
    state: 'settled',
    status: s.status,
    ...(s.reason ? { reason: s.reason } : {}),
    note: s.note,
  };
}
