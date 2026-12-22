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

import { assignedArm } from '../experiments.js';
import { currentLineup } from '../lineups.js';
import { usable } from './model.js';

/** Where an agent keeps its pin: { arm, at, recorded, run? } (arm null: to no model). */
export const ARM_KEY = 'arm:model';
/** Where an agent keeps the lineup it last read, for when D1 does not answer. */
export const LINEUP_KEY = 'model:lineup';

/**
 * Reads the models' lineup (src/lineups.js) into `agent.lineup`, before the agent is told anything
 * and as Pi opens. An older one read late never replaces a newer one. A failed read leaves the
 * one the agent has, or kept; an agent that never read one does not guess: it fails, and is tried
 * again.
 */
export async function syncLineup(agent) {
  try {
    const next = await currentLineup(agent.env);
    if (!agent.lineup || next.version > agent.lineup.version) {
      // eslint-disable-next-line no-param-reassign
      agent.lineup = next;
      await agent.ctx.storage.put(LINEUP_KEY, next);
    }
  } catch (e) {
    const kept = await agent.ctx.storage.get(LINEUP_KEY);
    if (!agent.lineup && !kept) {
      throw e;
    }
    // eslint-disable-next-line no-param-reassign
    agent.lineup ||= kept;
    console.log(JSON.stringify({ route: 'agent', lineup: 'not read', error: e.message }));
  }
}

/**
 * The thread's pin: `{ experiment, lineup, arm, model }`, or null. Only an agent that first starts
 * now (nothing delivered or metered yet) in a `lineup` of more than one model is pinned, to one of
 * them by a hash of its name, salted by the lineup's version. The pin is kept first, then written
 * to D1 (`agent_arms`, for the dashboard's drafts), then marked recorded: a failed write is tried
 * again the next time, and the pin it guards is never decided twice. A pin of a comparison from
 * before there were lineups (`test`) names its model too.
 */
export async function pinnedArm({
  storage, env, name, lineup, now = Date.now(),
}) {
  let pin = await storage.get(ARM_KEY);
  if (!pin) {
    const started = Boolean(await storage.get('mark')) || Boolean(await storage.get('cogs:usage'));
    const split = !started && name && !name.startsWith('kb:') && lineup.models.length > 1;
    const experiment = `models-${lineup.version}`;
    const m = split
      ? assignedArm({ id: experiment, mixed: true, arms: lineup.models }, name) : null;
    pin = {
      arm: m ? m.arm : null,
      at: new Date(now).toISOString(),
      recorded: !m,
      ...(m ? {
        run: {
          experiment, lineup: lineup.version, arm: m.arm, model: m.model,
        },
      } : {}),
    };
    await storage.put(ARM_KEY, pin);
  }
  if (pin.run && !pin.recorded) {
    try {
      await env.DB.prepare(`INSERT INTO agent_arms (name, experiment, arm, at) VALUES (?, ?, ?, ?)
        ON CONFLICT (experiment, name) DO NOTHING`).bind(name, pin.run.experiment, pin.arm, pin.at).run();
      pin = { ...pin, recorded: true };
      await storage.put(ARM_KEY, pin);
    } catch (e) {
      console.log(JSON.stringify({ route: 'agent', experiment: 'pin not recorded', error: e.message }));
    }
  }
  return pin.run || pin.test || null;
}

/** The lineup's model a request asks: the pin's while the lineup has it, else the base. */
const chosen = (lineup, pin) => {
  const has = (id) => lineup?.models.find((m) => m.model === id);
  return (pin && has(pin.model)) || has(lineup?.base) || null;
};

/**
 * The Bedrock model every request of an agent asks (src/agent/model.js armApi), whatever model its
 * session was started with: its pin's as long as the lineup has it, else the base model;
 * AGENT_MODEL without a lineup, null without either.
 */
export const askedModel = (env, lineup, pin) => chosen(lineup, pin)?.model
  || env.AGENT_MODEL || null;

/** A profile newer than the catalog brings its prices along, never onto the fallback. */
export function requestModel(env, lineup, pin) {
  const m = chosen(lineup, pin);
  return m?.prices ? { id: m.model, cost: m.prices } : askedModel(env, lineup, pin);
}

/**
 * The pin whose phase lasts, for what the agent uses to be counted by (`armTags`): a thread is
 * judged with the others that started in its phase, while the lineup is the one it started in.
 */
export const livePin = (lineup, pin) => (pin?.lineup && pin.lineup === lineup?.version
  ? pin : null);

/**
 * The Bedrock model a thread runs: the one it asks (`askedModel`), else, while that cannot be
 * used (src/agent/model.js `usable`), the model its session was started with (`agent()`, pi's
 * resolved agent of the thread's conversation), which the request falls back to; AGENT_MODEL
 * when the session cannot be read.
 */
export async function threadModel({
  env, lineup, pin, agent, now = Date.now(),
}) {
  const asked = askedModel(env, lineup, pin);
  if (asked && usable(asked, now)) {
    return asked;
  }
  try {
    const { model } = await agent();
    return (model && model.modelId) || env.AGENT_MODEL;
  } catch {
    return env.AGENT_MODEL;
  }
}
