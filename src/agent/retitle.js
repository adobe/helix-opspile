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

import { awake } from '../quiet.js';
import { toolsFor } from './agenttools.js';
import { agentEnabled } from './enabled.js';
import { modelProblem } from './model.js';

/**
 * A thread that wants a title (docs/STATE-MACHINES.md, "Thread title"): Clef rejected what the
 * title model wrote, and no title it accepts was left, so the thread's agent is asked to read the
 * thread and give it one with set_title (src/agent/tools.js). ThreadAgent.retitle's work, kept
 * here so it runs in Node tests; src/agent/stub.js `askForTitle` asks it.
 */

/** What the agent is told. */
export const RETITLE_TEXT = 'The inbox has no title it can show for this thread: the title the'
  + ' title model wrote does not fit what its messages say. Read the thread and give it a title'
  + ' with set_title: at most eight words, naming the specific feature, error, page, task or'
  + ' question its messages are about, in their own terms. If its messages say nothing a title'
  + ' could name, set none. Change nothing else for this, and say nothing of it in the thread.';

/**
 * ThreadAgent.retitle: submits RETITLE_TEXT once per mark (`wanted`, the label's `title_wanted`,
 * in the operation id), unless the agent cannot act on it: turned off, no model, set_title off
 * (the `label` tool), or resting in a quiet channel (src/quiet.js). `{ result: 'told' }` only
 * when submitted: the caller marks the thread asked then.
 */
export async function retitle(agent, { thread, wanted } = {}) {
  const { env } = agent;
  const t = await agent.target();
  if (!t.key || !wanted || t.kind !== 'channel' || modelProblem(env)
    || !await agentEnabled(env, t.channelId, t.team)) {
    return { result: 'skip', reason: 'no agent' };
  }
  if (!(await toolsFor(env, t)).includes('label')) {
    return { result: 'skip', reason: 'set_title is off' };
  }
  if (!await awake(agent, t, 'retitle')) {
    return { result: 'skip', reason: 'quiet channel' };
  }
  await agent.syncTools();
  await agent.syncMcp();
  await agent.harness.submit(RETITLE_TEXT, {
    operationId: `retitle:${thread || t.key}:${wanted}`,
    whenBusy: 'followUp',
  });
  console.log(JSON.stringify({ route: 'agent', retitle: 'told', team: t.team }));
  return { result: 'told' };
}
