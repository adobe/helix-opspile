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
 * How often the thread agents' tool calls fail, by the experiments' arms: every result a tool
 * call settles with (the model's calls and a script's, and the errors pi writes itself: a tool
 * that is not there, arguments that do not fit, an interruption) is counted for COGS as a `volume`
 * metric, `tool_calls`, and the failed ones (`isError`) as `tool_errors`, with the arms the agent
 * is in as the detail (`#prompt=short#memory=off`, `armTags`), never the tool or its arguments. An
 * agent in no arm counts nothing. The COGS dashboard sets each experiment's arms side by side with
 * their share of failed calls (src/cogs/report.js `experimentsOf`). A call cut off and run again
 * after an eviction may be counted twice.
 */

/** The `volume` metrics of the tool calls: all of them, and those that failed. */
export const TOOL_CALLS = 'tool_calls';
export const TOOL_ERRORS = 'tool_errors';
export const TOOL_METRICS = [TOOL_CALLS, TOOL_ERRORS];

/** Counts one tool call's `result` in the meter `scope`, by the arms `tags`, if any. */
export function countTool(scope, tags, result) {
  if (!scope || !tags) {
    return;
  }
  scope.add('volume', TOOL_CALLS, tags, 1);
  if (result && result.isError) {
    scope.add('volume', TOOL_ERRORS, tags, 1);
  }
}
