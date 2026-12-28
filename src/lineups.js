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
 * The agents' models, as the admin team sets them on the Models page (docs/ARCHITECTURE.md, "The
 * models' lineup"): the base model, which every agent runs unless it is pinned to another, and the
 * models new threads are split between, equally, the base among them. A change is a new version
 * (`model_lineups`), in effect at once and without a deploy; the time between two changes is a
 * phase. AGENT_MODEL is the base until there is a version, and the model a request falls back to.
 *
 * A thread that starts in a phase with more than one model is pinned to one of them
 * (src/agent/arms.js), and stays on it as long as a lineup has it, through later phases too; a
 * model taken out sends its threads to the base. A phase is judged by the threads that started
 * in it, while it lasts, so a change of the base or of the split half way does not mix two
 * comparisons: each phase is a run of its own (`lineupRuns`), and src/modelhistory.js puts the
 * phases together.
 */

import {
  candidateModels, compatibleModel, modelKey, modelName, modelProblem, testModel,
} from './agent/model.js';
import { json } from './http.js';

/** How many models new threads are split between at most: more take months to tell apart. */
export const MAX_MODELS = 6;

/** When a phase that still lasts ends. */
export const OPEN = '9999-12-31T00:00:00.000Z';

/** A model's arm in its phase, as the metrics' details may name it: `opus-5-6`, `gpt-6-3-astra`. */
export const armOfModel = (id) => modelKey(id).replace(/^claude-/, '').replace(/[^a-z0-9]+/g, '-');

const COLUMNS = 'version, at, base, models, why, by';
const parsed = (r) => ({ ...r, models: JSON.parse(r.models) });

/**
 * The lineup in effect: the latest version, else AGENT_MODEL alone (`version` 0). Nothing is read
 * where agents have no model (the computer's stage, which has no D1 either).
 */
export async function currentLineup(env) {
  const row = env.AGENT_MODEL
    ? await env.DB.prepare(`SELECT ${COLUMNS} FROM model_lineups ORDER BY version DESC LIMIT 1`).first()
    : null;
  return row ? parsed(row) : {
    version: 0, at: null, base: env.AGENT_MODEL || null, models: [], why: null, by: null,
  };
}

/** Every version, the first one first. */
export async function readLineups(env) {
  const { results } = await env.DB.prepare(`SELECT ${COLUMNS} FROM model_lineups ORDER BY version`).all();
  return (results || []).map(parsed);
}

/**
 * The phases that split threads, as src/experiments.js describes a pinned experiment
 * (`models-<version>`): each from its version to the next one's.
 */
export function lineupRuns(lineups) {
  return lineups.map((l, i) => {
    const until = lineups[i + 1]?.at || OPEN;
    return {
      id: `models-${l.version}`,
      title: `Models: ${l.models.map((m) => modelName(m.model)).join(', ')}`,
      from: l.at,
      until,
      released: until,
      pinned: true,
      mixed: true,
      measure: 'replies',
      default: armOfModel(l.base),
      arms: l.models.map((m) => ({ id: m.arm, label: modelName(m.model), model: m.model })),
      lineup: l.version,
    };
  }).filter((x) => x.arms.length > 1);
}

/** What changed for every agent at once, for the experiments' timeline: the base model. */
export const lineupEvents = (lineups) => lineups
  .filter((l, i) => i && l.base !== lineups[i - 1].base)
  .map((l) => ({
    id: null, at: l.at, title: `Base model: ${modelName(l.base)}`, note: l.why || '', by: l.by,
  }));

/** The prices given for a profile the catalog does not list, all four, or null. */
function pricesOf(given) {
  const cost = {};
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
    const value = given?.[key];
    const rate = Number(value);
    if (!['string', 'number'].includes(typeof value) || !String(value).trim()
      || !(rate >= 0 && rate <= 10000) || (!rate && !key.startsWith('cache'))) {
      return null;
    }
    cost[key] = rate;
  }
  return cost;
}

/** The models of a save (`body`), checked: `{ base, models }`, the base first, or `{ error }`. */
function checkLineup(env, body, current) {
  const wanted = (Array.isArray(body?.models) ? body.models : [])
    .map((m) => (typeof m === 'string' ? { model: m } : { model: m?.model, prices: m?.prices }));
  const { base } = body || {};
  if (!wanted.length || wanted.length > MAX_MODELS) {
    return { error: `Choose 1 to ${MAX_MODELS} models.` };
  }
  if (!wanted.every((m) => m.model === env.AGENT_MODEL
    || compatibleModel(env.AGENT_MODEL, m.model))) {
    return { error: 'Choose Claude or GPT profiles in the deployed model’s geography.' };
  }
  if (new Set(wanted.map((m) => armOfModel(m.model))).size < wanted.length) {
    return { error: 'Choose each model once.' };
  }
  // src/topicmap.js askNamer asks the base over the Messages API, which GPT does not speak.
  if (!wanted.some((m) => m.model === base) || !base.includes('.anthropic.')) {
    return { error: 'The base is one of the models, and a Claude: the topics’ namer cannot ask a GPT.' };
  }
  const listed = new Set([env.AGENT_MODEL, ...candidateModels(env.AGENT_MODEL)]);
  const models = wanted.map(({ model, prices }) => {
    const known = current.models.find((m) => m.model === model)?.prices;
    return {
      arm: armOfModel(model),
      model,
      ...(listed.has(model) ? {} : { prices: pricesOf(prices) || known || null }),
    };
  });
  if (models.some((m) => m.prices === null)) {
    return { error: 'For an unlisted profile enter all four prices in USD per million tokens.' };
  }
  return { base, models: models.sort((a, b) => (b.model === base) - (a.model === base)) };
}

const who = (me) => me?.email || (me?.id ? String(me.id) : null);

/**
 * Saves a lineup, in effect at once (`body`: `base`, `models`, `version` the one it was made from,
 * `why`): every model the one before did not have is asked once first (`testModel`), and none is
 * put to work that this account cannot use. 409 when another was saved meanwhile: the insert says.
 */
export async function saveLineup(env, me, body, { test = testModel, clock = Date.now } = {}) {
  const problem = modelProblem(env);
  if (problem) {
    return json({ error: `Agents are off: ${problem}.` }, 503);
  }
  const current = await currentLineup(env);
  const next = checkLineup(env, body, current);
  if (next.error) {
    return json(next, 400);
  }
  const stale = () => json({ error: 'The models were changed meanwhile: load the page again.' }, 409);
  if (Number(body.version) !== current.version) {
    return stale();
  }
  const same = (a, b) => a.length === b.length
    && a.every((m) => b.some((n) => n.model === m.model));
  if (next.base === current.base && same(next.models, current.models)) {
    return json({ error: 'Nothing changes.' }, 400);
  }
  const fresh = next.models.filter((m) => !current.models.some((n) => n.model === m.model));
  const tests = await Promise.all(fresh.map((m) => test(env, m.model, { cost: m.prices })
    .catch((e) => ({ ok: false, error: e.message }))));
  const refused = fresh.map((m, i) => ({ ...m, ...tests[i] })).filter((m) => !m.ok);
  if (refused.length) {
    return json({
      error: refused.map((m) => `${modelName(m.model)} did not answer: ${m.error}`).join(' '),
    }, 400);
  }
  const lineup = {
    version: current.version + 1,
    // Never before the version it follows, whatever this isolate's clock says.
    at: new Date(Math.max(clock(), (Date.parse(current.at) || 0) + 1)).toISOString(),
    ...next,
    why: String(body.why ?? '').trim().slice(0, 1000) || null,
    by: who(me),
  };
  const r = await env.DB.prepare(`INSERT INTO model_lineups (${COLUMNS})
    SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COALESCE(MAX(version), 0) FROM model_lineups) = ?
    ON CONFLICT (version) DO NOTHING`)
    .bind(
      lineup.version,
      lineup.at,
      lineup.base,
      JSON.stringify(lineup.models),
      lineup.why,
      lineup.by,
      current.version,
    ).run();
  if (!(r.meta.changes > 0)) {
    return stale();
  }
  console.log(JSON.stringify({
    route: 'admin', lineup: lineup.version, base: lineup.base, models: lineup.models.length, by: me?.id,
  }));
  return json({ ok: true, lineup });
}

/**
 * Whether this account may use the profile `body.model`, asked once from here, where the Bedrock
 * key is (`testModel`): a save asks the same of what it adds.
 */
export async function tryModel(env, body) {
  const id = body?.model;
  const problem = modelProblem(env);
  if (problem) {
    return json({ error: `Agents are off: ${problem}.` }, 503);
  }
  if (id !== env.AGENT_MODEL && !compatibleModel(env.AGENT_MODEL, id)) {
    return json({ error: 'Choose a Claude or GPT profile in the deployed model’s geography.' }, 400);
  }
  return json(await testModel(env, id));
}
