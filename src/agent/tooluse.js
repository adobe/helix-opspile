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
 * The tools a thread's agent used, each by its first call (`agent_tool_uses`, migration 0172), for
 * the Impact view (src/impact.js): whether a case its agent used a tool on early moved sooner.
 * Every call settles through a hook on pi's tool task (src/agent/agent.js), the model's and a
 * script's (`call.parent`) alike, by the tool's name, never its arguments. The first call of a
 * tool in a thread writes a row (INSERT OR IGNORE on the thread and tool); the agent remembers
 * which it wrote while it is awake, so the calls after it write nothing. A knowledge-base agent
 * (`kb:…`) has no thread, and writes none. Never fails the call.
 */

const MAX_NAME = 100;

/** The tool's name as kept: what pi calls it, at most MAX_NAME characters, or null. */
export const toolName = (call) => {
  const name = call && typeof call.name === 'string' ? call.name.trim() : '';
  return name ? name.slice(0, MAX_NAME) : null;
};

/**
 * Keeps that the agent of `thread` called `call`'s tool, at `now`, unless `seen` (the agent's Set
 * of the tools it kept since it woke) has it.
 */
export async function noteToolUse(env, thread, call, seen, now = Date.now()) {
  const tool = toolName(call);
  if (!env || !env.DB || !thread || String(thread).startsWith('kb:') || !tool || seen.has(tool)) {
    return;
  }
  seen.add(tool);
  try {
    await env.DB.prepare('INSERT OR IGNORE INTO agent_tool_uses (thread, tool, at) VALUES (?, ?, ?)')
      .bind(String(thread), tool, new Date(now).toISOString()).run();
  } catch (e) {
    // Its next call asks again.
    seen.delete(tool);
    console.log(JSON.stringify({ route: 'agent', tooluse: 'failed', error: e.message }));
  }
}
