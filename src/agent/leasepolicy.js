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
import { personById } from '../inboxperson.js';
import { mayWork } from '../shares.js';
import { switchedOn } from './enabled.js';
import { DEFAULT_IMAGE } from './image.js';
import { modelProblem } from './model.js';

/** Canonical route on this deployment only. Never construct the review command from Host. */
export function leaseOrigin(env) {
  const raw = String(env.PUBLIC_ORIGIN || '').replace(/\/$/, '');
  try {
    const u = new URL(raw);
    return env.LEASE_LIMIT && u.protocol === 'https:' && u.origin === raw ? raw : null;
  } catch {
    return null;
  }
}

// Same precedence as toolGrantsFor: channel before team, or a current grant in this thread.
// Neither switch nor tool grant is native approval. These names are constants, never input.
const toolFacts = (name) => `COALESCE(
  (SELECT enabled FROM agent_tool_switches WHERE tool = '${name}'
    AND scope = 'channel' AND target = t.channel_id),
  (SELECT enabled FROM agent_tool_switches WHERE tool = '${name}'
    AND scope = 'team' AND target = t.team), 0) AS ${name},
  (SELECT MAX(expires_at) FROM tool_requests WHERE thread = t.thread AND kind = 'tool'
    AND name = '${name}' AND status = 'granted') AS ${name}_until`;

/** The live policy of the *anchor*, from one primary D1 read. Not the DO's cached target,
 * installed tools, or a team's cached image. The version detects changes away and back. A
 * team that chose no image has the default (DEFAULT_IMAGE, `slicc`), as its computers do.
 */
export async function leasePolicy(env, thread, operator) {
  if (!thread || thread.startsWith('kb:') || !env.DB || !env.LOADER || !env.IMAGES
    || !leaseOrigin(env) || modelProblem(env)) {
    return null;
  }
  const r = await env.DB.prepare(`SELECT t.team, t.org, t.source, t.tenant, t.channel_id,
    t.lease_assignment AS assignment,
    (SELECT enabled FROM agent_channels WHERE channel_id = t.channel_id) AS channel,
    (SELECT enabled FROM agent_teams WHERE team = t.team) AS on_team,
    COALESCE((SELECT value FROM agent_tool_options WHERE team = t.team AND tool = 'computer'
      AND name = 'image'), '${DEFAULT_IMAGE}') AS image, ${toolFacts('computer')}, ${toolFacts('local_browser')},
    (SELECT version FROM lease_policy_versions WHERE scope = 'channel' AND target = t.channel_id)
      AS c,
    (SELECT version FROM lease_policy_versions WHERE scope = 'team' AND target = t.team) AS g
    FROM threads t WHERE t.thread = ? AND COALESCE(t.logical_thread, t.thread) = t.thread
      AND t.kind = 'channel'`).bind(thread).first();
  if (!r?.team || r.image !== 'slicc'
    || !switchedOn(env, r.channel_id, { channel: r.channel, team: r.on_team })) {
    return null;
  }
  const until = (tool) => (r[tool] === 1 ? Infinity : Date.parse(r[`${tool}_until`]));
  const expires = Math.min(until('computer'), until('local_browser'));
  if (!(expires > Date.now())) {
    return null;
  }
  if (operator !== undefined) {
    const [me, entry] = await Promise.all([personById(env, operator), entryOf(env, thread)]);
    if (!me?.staff || entry?.key !== thread || entry.team !== r.team
      || !await mayWork(env, me)(entry.teams, entry)) {
      return null;
    }
  }
  return {
    team: r.team, assignment: r.assignment, version: JSON.stringify(r), expires,
  };
}
