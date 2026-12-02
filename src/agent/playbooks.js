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

import { armOf, PLAYBOOKS } from '../experiments.js';
import { MAX_BODY } from '../kbindex.js';
import { askClef, stateOf } from '../label.js';
import { untrusted } from './deliver.js';
import { accessibleRepos } from './repos.js';

/**
 * The playbooks experiment's `clef` arm (src/experiments.js PLAYBOOKS): when new messages reach
 * a thread agent, Clef is asked which playbooks (`type: Playbook`, src/agent/okf.js) of the
 * knowledge bases it writes its thread calls for, and those it is sure of come with the messages
 * (src/agent/delivery.js). The playbooks are read from `kb_concepts` (src/kbindex.js), each
 * asked about by its title and description. Each is told once per version: the agent's storage
 * keeps the hash it was told (`TOLD_KEY`), written after the messages were submitted, so a
 * delivery that failed tells it again, and one that changed since is asked about again. Told
 * into the conversation, not the system prompt: what the agent has read stays the prompt
 * cache's prefix.
 */

/** At or above this, a playbook is told. */
export const PLAYBOOK_MIN = 0.7;
/** Playbooks told with one delivery at most, likeliest first. */
export const MAX_TOLD = 3;
/**
 * Playbooks asked about with one delivery at most (two Clef calls), the team's first, of those
 * not told yet: a cap on the questions of a delivery, not on the playbooks a thread can get.
 */
export const MAX_ASKED = 48;
/** Where the agent keeps the playbooks it was told: `{ "<repo>:<path>": hash }`. */
export const TOLD_KEY = 'playbooks:told';

export const PLAYBOOKS_LEAD = 'Playbooks for this thread: Clef, a decision model, found these'
  + ' playbooks of your knowledge bases relevant to it. Follow their steps where they fit what the'
  + ' thread needs; they are no reason to post or change the draft on their own, and Clef can be'
  + ' wrong: skip one that does not fit. Each is told once; git_read it when you need it again.';

/** Whether the agent `name` is told its thread's playbooks now. */
export const tellsPlaybooks = (name, env, now = Date.now()) => armOf(PLAYBOOKS, name, now, env)?.id === 'clef';

/**
 * The playbooks the agent of `t` may be told: those of the knowledge bases it writes, as the
 * agent names them (`kb`: kb-team, kb-org…), its team's first.
 */
export async function playbookCandidates(env, t) {
  const kbs = (await accessibleRepos(env, t)).filter((r) => r.kind === 'kb' && r.writable && r.artifact);
  if (!kbs.length) {
    return [];
  }
  const { results } = await env.DB.prepare(`SELECT repo, path, hash, title, description, body
    FROM kb_concepts WHERE type = 'Playbook' AND repo IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(kbs.map((r) => r.artifact))).all();
  const rank = new Map(kbs.map((r, i) => [r.artifact, i]));
  return (results || [])
    .map((r) => ({ ...r, kb: kbs[rank.get(r.repo)].id }))
    .sort((a, b) => rank.get(a.repo) - rank.get(b.repo) || a.path.localeCompare(b.path));
}

/** The Clef questions about `playbooks`, one each, by index. */
export const playbookQuestions = (playbooks) => Object.fromEntries(playbooks.map((p, i) => [`playbook.${i}`, {
  type: 'noul',
  instructions: 'Does handling this thread call for this playbook (the steps of a recurring'
    + ` task): "${p.title || p.path}"${p.description ? `: ${p.description}` : ''}?`,
}]));

/** One playbook as the agent reads it. */
export function playbookText(p) {
  const body = String(p.body || '').trim();
  const cut = body.length >= MAX_BODY ? `\n[cut: git_read ${p.kb} ${p.path} for the rest]` : '';
  return `<playbook kb="${p.kb}" path="${p.path}" title="${String(p.title || '').replace(/"/g, "'")}">\n${body}${cut}\n</playbook>`;
}

/**
 * The playbooks to tell with a delivery of the messages of `entry` (src/agent/deliver.js
 * entryMessages): `{ text, keep }`, `text` '' when there are none, and `keep()` to remember them
 * as told once the delivery was submitted. Clef reads the whole thread without the messages
 * withheld as possible prompt injections: `verdicts` are the fresh messages', and the earlier
 * ones' are the agent's (`agent.verdicts`, kept from their delivery, src/agent/delivery.js); a
 * message from outside Adobe without one is left out too. Never fails the delivery: a failure
 * tells none.
 */
export async function playbookPick(agent, t, entry, verdicts, now = Date.now()) {
  const none = { text: '', keep: async () => {} };
  const { env } = agent;
  if (!entry || !tellsPlaybooks(agent.name || t.key, env, now)) {
    return none;
  }
  try {
    const told = (await agent.ctx.storage.get(TOLD_KEY)) || {};
    const open = (await playbookCandidates(env, t))
      .filter((p) => told[`${p.repo}:${p.path}`] !== p.hash)
      .slice(0, MAX_ASKED);
    if (!open.length) {
      return none;
    }
    // The earlier messages' verdicts, kept when they were delivered (or asked for again).
    const earlier = entry.messages.filter((m) => !verdicts.has(m.id));
    const kept = agent.verdicts && earlier.length ? await agent.verdicts(earlier) : new Map();
    const withheld = (m) => {
      const v = verdicts.get(m.id) || kept.get(m.id);
      return v ? v.flagged : untrusted(m);
    };
    const messages = entry.messages.filter((m) => !withheld(m));
    const state = stateOf({
      channel_name: entry.channelName,
      channel_id: entry.channelId,
      source: entry.source,
      org: entry.org,
      org_type: t.orgType,
      root_at: 1,
    }, messages);
    const { answers } = await askClef(env, state, playbookQuestions(open));
    const scored = open.map((p, i) => ({ ...p, p: Number(answers?.[`playbook.${i}`]?.noul) }))
      .filter((p) => Number.isFinite(p.p));
    const picked = scored.filter((p) => p.p >= PLAYBOOK_MIN)
      .sort((a, b) => b.p - a.p).slice(0, MAX_TOLD);
    console.log(JSON.stringify({
      route: 'agent',
      playbooks: 'asked',
      team: t.team,
      asked: open.length,
      answered: scored.length,
      told: picked.map((p) => ({ kb: p.kb, path: p.path, p: Math.round(p.p * 1000) / 1000 })),
    }));
    if (!picked.length) {
      return none;
    }
    return {
      text: `${PLAYBOOKS_LEAD}\n\n${picked.map(playbookText).join('\n\n')}`,
      keep: async () => {
        try {
          const toldNow = (await agent.ctx.storage.get(TOLD_KEY)) || {};
          for (const p of picked) {
            toldNow[`${p.repo}:${p.path}`] = p.hash;
          }
          await agent.ctx.storage.put(TOLD_KEY, toldNow);
        } catch (e) {
          console.log(JSON.stringify({ route: 'agent', playbooks: 'not kept', error: e.message }));
        }
      },
    };
  } catch (e) {
    console.log(JSON.stringify({ route: 'agent', playbooks: 'failed', error: e.message }));
    return none;
  }
}
