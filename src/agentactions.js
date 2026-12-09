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
 * What the agents did that a person would count (`agent_actions`, migration 0132): a row per
 * action that took effect, written by its tool (src/agent/tools.js) once it did, by the agent's
 * name (a thread's key, or `kb:<team>:<org>`), for the COGS dashboard, which counts them by
 * experiment arm as it counts the drafts (src/cogs/report.js `experimentActions`). What the action
 * changed stays where it is: the commit, agent_labels, the question, the wake-up. Recording never
 * fails the action it records.
 */

/** The actions, by what the dashboard counts them as. */
export const ACTIONS = {
  knowledge: ['kb_write', 'draw_stack'],
  resolutions: ['resolve'],
  takenBack: ['unresolve'],
  labels: ['label', 'title'],
  followups: ['ask_teammate', 'sidebar_followup', 'wakeup_after', 'wakeup_after_idle', 'request_membership'],
};

const KNOWN = new Set(Object.values(ACTIONS).flat());

/**
 * The tools whose calls that did not fail stand for a group of the actions in the agents'
 * transcripts, which go further back than `agent_actions` (src/experimentpast.js): a call there may
 * have changed nothing (a write of what was there already), and resolve_thread undoes too. Not the
 * labels: label_thread also only reads them.
 */
export const ACTION_TOOLS = {
  knowledge: ['kb_write', 'draw_stack'],
  resolutions: ['resolve_thread'],
  followups: ['ask_teammate', 'sidebar_followup', 'wakeup_after', 'wakeup_after_idle', 'request_membership'],
};

/**
 * Records `action` (one of ACTIONS) of the agent `agent`, for its customer `org` and team `team`;
 * a commit with its knowledge base `repo` (its Artifacts repo), `sha` and the `files` it wrote or
 * deleted.
 */
export async function recordAgentAction(env, {
  agent, action, repo = null, sha = null, files = null, org = '', team = '',
}, now = new Date()) {
  if (!agent || !KNOWN.has(action) || !env.DB) {
    return;
  }
  try {
    await env.DB.prepare(`INSERT INTO agent_actions (agent, action, repo, sha, files, org, team, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(String(agent), action, repo || null, sha || null, files === null ? null : Number(files) || 0, org || '', team || '', now.toISOString())
      .run();
  } catch (e) {
    console.log(JSON.stringify({
      route: 'agent', agentAction: 'not recorded', action, error: e.message,
    }));
  }
}

/**
 * Records `action` of the agent of context `ctx` (its `env`, `name` and `target`), whose target
 * says the customer and team. Never fails.
 */
export async function recordActionOf(ctx, action, extra = {}) {
  const t = await Promise.resolve().then(() => ctx.target()).catch(() => ({}));
  return recordAgentAction(ctx.env, {
    agent: ctx.name || t.key, action, org: t.org, team: t.team, ...extra,
  });
}
