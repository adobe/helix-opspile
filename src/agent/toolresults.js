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

import { defineExtension } from '@earendil-works/pi-durable';
import { toolResults } from '@ai-ecoverse/pi-durable-extras/tool-results';

/*
 * What the agent's tools answer, after the harness leaderboard's findings (Hugging Face's Oppi,
 * https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har):
 * @ai-ecoverse/pi-durable-extras' `toolResults`, shared with slicc-agent.
 *
 * - pi's `bash` (the computer): a default timeout (BASH_TIMEOUT), which its description names;
 *   a long output keeps its first lines and its last, with a note between them that says which
 *   lines were left out and the `sed -n` that prints them from the file of the whole; other
 *   harnesses' names for its arguments (`cmd`, `script`, `timeout_ms`, …).
 * - Every tool: a call whose arguments do not fit gets, after pi's message, what the tool takes
 *   and what the call gave, by name.
 *
 * The rest is ours: stopping a command at its timeout and the file of a long output are the
 * computer's (src/agent/computer.js `computerEnv`), and so is the beginning of a stream the
 * Workspace cut to its end, read from the file it saved and given before it with the gap.
 * No `setTimer`: the computer hands a command's output over once it ended, so no partial line
 * waits to be shown while it runs, and nothing shows a running command's output.
 *
 * No Agents SDK imports: tests run it in Node.
 */

/** How long a command runs, in seconds, when the call does not say. */
export const BASH_TIMEOUT = 300;

/**
 * `extension` (an extension of ours, by its `tools`) with what toolResults does to them: its
 * wraps before the extension's own, so that those see the tools as it made them (the bash
 * tool's description, for one), and its hook after the extension's.
 */
export function withToolResults(extension) {
  const results = toolResults(extension.tools || [], {
    name: extension.name,
    timeout: BASH_TIMEOUT,
  });
  return defineExtension({
    ...extension,
    wraps: [...(results.wraps || []), ...(extension.wraps || [])],
    hooks: [...(extension.hooks || []), ...(results.hooks || [])],
  });
}
