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
 * The experiments' register, in D1 (migration 0139; docs/ARCHITECTURE.md, "Experiments' plans and
 * metrics"), the admin team's to write on the Experiments page:
 *
 * - the metrics (`experiment_metrics`), each a ratio of facts the code counts
 *   (src/experimentmetrics.js), a new version on every save;
 * - the plans (`experiment_plans`): per experiment, what it is to find and how it is judged
 *   (its hypothesis, primary metric, secondary metrics, guardrails with their margins, the
 *   smallest effect worth finding, the decision rule), its window, unit and arms, and after its
 *   end what came of it. Every save is a new version, with the metrics' definitions copied in, so
 *   that a later change of a metric does not change what a plan said. A version saved before the
 *   window opened is the registration; one saved after it is an amendment and says why; the page
 *   shows every amendment and what it changed. An experiment may be registered before its code
 *   exists (`planned`): what the code says (src/experiments.js: the window, unit and arms the
 *   agents follow) is checked against its plan, and a difference is a deviation;
 * - the events (`experiment_events`): what changed for every arm at once (a model, a prompt, a
 *   deploy), drawn on the timeline, so that a figure across one is read as such.
 *
 * Versions are written with their number (`version`, the primary key): two saves of the same
 * version meet there, and the second is told to load the plan again. Model comparisons also
 * reserve their window at the insert (src/modelruns.js).
 */

import { EXPERIMENTS } from './experiments.js';
import { comparison, schedule } from './modelruns.js';
import { checkMetric, isDaily, METRIC_ID } from './experimentmetrics.js';
import { json } from './http.js';

/** An experiment's id, as src/experiments.js names them. */
export const EXPERIMENT_ID = /^[a-z][a-z0-9-]{1,31}$/;
const ARM_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const UNITS = ['thread', 'org', 'channel'];
export const OUTCOMES = ['ship', 'drop', 'tie', 'extend'];
/** The plan's fields whose change after the window opened the page calls out. */
const WATCHED = ['primary', 'secondary', 'guardrails', 'mde', 'decision', 'hypothesis', 'from', 'until', 'unit', 'arms', 'baseline'];

const text = (v, max) => String(v ?? '').trim().slice(0, max);
const iso = (t) => {
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const parse = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

/** The experiment of src/experiments.js with id `id`, or null. */
export const codeOf = (id) => EXPERIMENTS.find((x) => x.id === id) || null;

/**
 * The register: the metrics' latest versions (`{ [id]: def & { version, at, by } }`), every
 * version of every plan, oldest first (`{ [experiment]: [{ version, plan, why, at, by }] }`), and
 * the events, by when.
 */
export async function readRegister(env) {
  const all = (sql) => env.DB.prepare(sql).all().then((r) => r.results || []);
  const [metrics, plans, events] = await Promise.all([
    all(`SELECT m.id, m.version, m.def, m.at, m.by FROM experiment_metrics m
      WHERE m.version = (SELECT MAX(version) FROM experiment_metrics n WHERE n.id = m.id)`),
    all('SELECT experiment, version, plan, why, at, by FROM experiment_plans ORDER BY experiment, version'),
    all('SELECT id, at, title, note, created_at, by FROM experiment_events ORDER BY at, id'),
  ]);
  const byExperiment = {};
  for (const p of plans) {
    const plan = parse(p.plan);
    if (plan) {
      (byExperiment[p.experiment] ||= []).push({
        version: p.version, plan, why: p.why || '', at: p.at, by: p.by || null,
      });
    }
  }
  return {
    metrics: Object.fromEntries(metrics.map((m) => [m.id, {
      ...parse(m.def), id: m.id, version: m.version, at: m.at, by: m.by || null,
    }]).filter(([, m]) => m.num)),
    plans: byExperiment,
    events,
  };
}

/** What an experiment is, the code's where it has some, else its latest plan's. */
export function effective(code, plan) {
  return {
    from: code?.from || plan?.from || null,
    until: code?.until || plan?.until || null,
    unit: code ? code.unit || 'thread' : plan?.unit || 'thread',
    arms: code ? code.arms.map((a) => ({ id: a.id, label: a.label })) : plan?.arms || [],
    baseline: code?.default || plan?.baseline || null,
  };
}

/** How `next` differs from `prev` in WATCHED: the fields' names. */
export function changes(prev, next) {
  if (!prev) {
    return [];
  }
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  return WATCHED.filter((k) => !same(prev[k], next[k]));
}

/**
 * When the window in force at the save of version `i` (of `versions`, oldest first) opened: the
 * code's, else the version before's (the first version's own), so that a later version that moves
 * the start does not change what the earlier ones were.
 */
export function inForceFrom(versions, i, code) {
  if (code) {
    return Date.parse(code.from);
  }
  return Date.parse(versions[Math.max(0, i - 1)]?.plan.from);
}

/**
 * What an experiment's plan versions (`versions`, oldest first) say against its code (`code`, or
 * null) at `now`: the `plan` in force (the latest), `registered` (when it first was), `late`
 * (registered after its window opened), `opened` (its window opened: now, or before a version
 * was saved), `locked` (the version in force when it opened, null before), the `amendments`
 * (versions saved once it had opened, each by the window in force at its save, `inForceFrom`:
 * when, by whom, why, what they changed), and the `deviations`, where the code does otherwise than
 * the plan says (its window, unit, arms, baseline). Null without a plan.
 */
export function planState(versions, code, now = Date.now()) {
  if (!versions?.length) {
    return null;
  }
  const latest = versions.at(-1);
  const opens = Date.parse(effective(code, latest.plan).from);
  // Once a version was saved after the window in force had opened, every later one amends it.
  const first = versions.findIndex((v, i) => !(Date.parse(v.at) < inForceFrom(versions, i, code)));
  const opened = first >= 0 || (Number.isFinite(opens) && now >= opens);
  const before = first >= 0 ? versions.slice(0, first) : versions;
  const after = first >= 0 ? versions.slice(Math.max(1, first)) : [];
  const deviations = [];
  if (code) {
    const p = latest.plan;
    const want = (k, has, says) => {
      if (says !== undefined && says !== null && JSON.stringify(has) !== JSON.stringify(says)) {
        deviations.push({ field: k, code: has, plan: says });
      }
    };
    want('from', iso(code.from), p.from && iso(p.from));
    want('until', iso(code.until), p.until && iso(p.until));
    want('unit', code.unit || 'thread', p.unit);
    want('arms', code.arms.map((a) => a.id), p.arms && p.arms.map((a) => a.id));
    want('baseline', code.default, p.baseline);
  }
  return {
    plan: latest.plan,
    version: latest.version,
    registered: versions[0].at,
    by: versions[0].by,
    late: !before.length,
    opened,
    locked: opened && before.length ? before.at(-1).version : null,
    // The first version is the registration, late or not; the later ones after it opened amend.
    amendments: after.map((v) => {
      const i = versions.indexOf(v);
      return {
        version: v.version,
        at: v.at,
        by: v.by,
        why: v.why,
        changed: changes(versions[i - 1]?.plan, v.plan),
      };
    }),
    deviations,
  };
}

/** The metrics a plan names: its primary, secondary and guardrails', each once. */
export const namedMetrics = (plan) => [...new Set([plan.primary, ...(plan.secondary || []),
  ...(plan.guardrails || []).map((g) => g.metric)].filter(Boolean))];

/**
 * A plan as saved (`body.plan`), checked against the catalog (`metrics`, `readRegister`) and the
 * code: `{ plan }`, with the named metrics' definitions copied in, or `{ error }`.
 */
export function checkPlan(id, input, metrics, code) {
  const p = input || {};
  if (!EXPERIMENT_ID.test(id) || Object.hasOwn(Object.prototype, id)) {
    return { error: 'experiment: lowercase letters, digits and dashes' };
  }
  const known = (m) => Object.hasOwn(metrics, m);
  const primary = text(p.primary, 48);
  if (!known(primary)) {
    return { error: 'primary: a metric of the catalog' };
  }
  const secondary = [...new Set((Array.isArray(p.secondary) ? p.secondary : [])
    .map((m) => text(m, 48)).filter((m) => m && m !== primary))];
  if (secondary.some((m) => !known(m))) {
    return { error: 'secondary: metrics of the catalog' };
  }
  const guardrails = (Array.isArray(p.guardrails) ? p.guardrails : []).map((g) => ({
    metric: text(g?.metric, 48), margin: Number(g?.margin),
  }));
  if (guardrails.some((g) => !known(g.metric) || !(g.margin >= 0) || g.margin > 10)) {
    return { error: 'guardrails: a metric of the catalog each, and how much worse it may get (0.2 for 20%)' };
  }
  const mde = p.mde === undefined || p.mde === null || p.mde === '' ? null : Number(p.mde);
  if (mde !== null && !(mde > 0 && mde < 10)) {
    return { error: 'mde: the smallest change worth finding, as a share (0.1 for 10%)' };
  }
  // The window, unit and arms: the code's where it has them, else the plan's own.
  const from = iso(p.from) || iso(code?.from);
  const until = iso(p.until) || iso(code?.until);
  if (!from || !until || until <= from) {
    return { error: 'from and until: the window, until after from' };
  }
  const unit = UNITS.includes(p.unit) ? p.unit : code?.unit || 'thread';
  const arms = (Array.isArray(p.arms) && p.arms.length ? p.arms : code?.arms || [])
    .map((a) => ({ id: text(a?.id, 32), label: text(a?.label, 80) }));
  if (arms.length < 2 || arms.some((a) => !ARM_ID.test(a.id) || !a.label)
    || new Set(arms.map((a) => a.id)).size !== arms.length) {
    return { error: 'arms: at least two, each with an id and a label' };
  }
  const baseline = text(p.baseline, 32) || code?.default || arms[0].id;
  if (!arms.some((a) => a.id === baseline)) {
    return { error: 'baseline: one of the arms' };
  }
  const outcome = OUTCOMES.includes(p.outcome) ? p.outcome : null;
  const plan = {
    title: text(p.title, 120) || code?.title || id,
    hypothesis: text(p.hypothesis, 2000),
    from,
    until,
    unit,
    arms,
    baseline,
    primary,
    secondary,
    guardrails,
    mde,
    decision: text(p.decision, 1000),
    outcome,
    conclusion: outcome ? text(p.conclusion, 2000) : '',
  };
  const copied = Object.fromEntries(namedMetrics(plan).map((m) => {
    const def = { ...metrics[m] };
    delete def.at;
    delete def.by;
    return [m, def];
  }));
  return { plan: { ...plan, metrics: copied } };
}

const who = (me) => me?.email || (me?.id ? String(me.id) : null);
/** Whether a D1 error is the primary key's: the version was written meanwhile. */
const taken = (e) => /UNIQUE|PRIMARY KEY|constraint/i.test(String(e?.message || e));

/**
 * Saves a version of a plan (`body`: `experiment`, `plan`, `version` the one it was made from, 0
 * for none, `why`): 409 when another was saved meanwhile; a version after the window opened needs
 * `why`, and what came of it (`outcome`) waits for the window's end.
 */
export async function savePlan(env, me, body, now = Date.now()) {
  const id = text(body?.experiment, 32);
  const { metrics, plans } = await readRegister(env);
  const code = codeOf(id);
  const registered = plans[id]?.[0]?.plan;
  const test = registered?.modelTest;
  let input = body?.plan;
  let setup;
  if (test) {
    // Only the judgement changes. Even an old client cannot turn routing off or replace it.
    const {
      from, until, unit, arms, baseline,
    } = registered;
    setup = {
      from, until, unit, arms, baseline, modelTest: test,
    };
  } else if (input?.modelTest) {
    if (registered || code || id !== body.experiment) {
      return json({ error: 'Schedule a model test under a new experiment id.' }, 400);
    }
    setup = comparison(env, input, now);
    if (setup.error) {
      return json(setup, 400);
    }
  }
  if (setup) {
    input = { ...input, ...setup };
  }
  const checked = checkPlan(id, input, metrics, code);
  if (checked.error) {
    return json({ error: checked.error }, 400);
  }
  if (setup) {
    // A catalog-priced model has total cost only, not a separate prompt cost.
    if (!Object.values(checked.plan.metrics).every((m) => isDaily(m)
      && m.num !== 'prompt_usd' && m.den !== 'prompt_usd')) {
      return json({ error: 'Pinned threads have only token, cost, tool, draft and reply metrics.' }, 400);
    }
    Object.assign(checked.plan, { modelTest: setup.modelTest, arms: setup.arms });
  }
  const versions = plans[id] || [];
  const latest = versions.at(-1)?.version || 0;
  if (Number(body?.version || 0) !== latest) {
    return json({ error: 'the plan was saved meanwhile: load it again', version: latest }, 409);
  }
  // The window in force, the code's or the latest version's (the new one's for the first): a
  // version that moves the start later is an amendment all the same.
  const inForce = effective(code, versions.at(-1)?.plan || checked.plan);
  const why = text(body?.why, 1000);
  const opened = planState(versions, code, now)?.opened || now >= Date.parse(inForce.from);
  if (opened && !why) {
    return json({ error: 'the window is open: an amendment says why' }, 400);
  }
  if (checked.plan.outcome && now < Date.parse(inForce.until)) {
    return json({ error: 'what came of it waits for the window to close' }, 400);
  }
  const at = new Date(now).toISOString();
  try {
    const values = [id, latest + 1, JSON.stringify(checked.plan), why || null, at, who(me)];
    if (setup && !latest) {
      if (!await schedule(env, values, checked.plan)) {
        return json({ error: 'Another model comparison occupies this window. Choose different dates.' }, 409);
      }
    } else {
      await env.DB.prepare(`INSERT INTO experiment_plans (experiment, version, plan, why, at, by)
        VALUES (?, ?, ?, ?, ?, ?)`).bind(...values).run();
    }
  } catch (e) {
    if (taken(e)) {
      return json({ error: 'the plan was saved meanwhile: load it again' }, 409);
    }
    throw e;
  }
  return json({ ok: true, experiment: id, version: latest + 1 });
}

/**
 * Saves a version of a metric (`body`: its definition and `version`, the one it was made from, 0
 * for a new one): 409 when another was saved meanwhile. The plans keep the version they copied.
 */
export async function saveMetric(env, me, body, now = Date.now()) {
  const def = checkMetric(body?.metric);
  if (def.error) {
    return json({ error: def.error }, 400);
  }
  const latest = await env.DB.prepare('SELECT MAX(version) AS v FROM experiment_metrics WHERE id = ?')
    .bind(def.id).first('v') || 0;
  if (Number(body?.version || 0) !== latest) {
    return json({ error: latest ? 'the metric was saved meanwhile: load it again' : 'no such metric', version: latest }, 409);
  }
  const { id, ...rest } = def;
  try {
    await env.DB.prepare(`INSERT INTO experiment_metrics (id, version, def, at, by)
      VALUES (?, ?, ?, ?, ?)`)
      .bind(id, latest + 1, JSON.stringify(rest), new Date(now).toISOString(), who(me)).run();
  } catch (e) {
    if (taken(e)) {
      return json({ error: 'the metric was saved meanwhile: load it again' }, 409);
    }
    throw e;
  }
  return json({ ok: true, id, version: latest + 1 });
}

/** Adds an event (`body`: `at`, `title`, `note`): what changed for every arm at once. */
export async function addEvent(env, me, body, now = Date.now()) {
  const at = iso(body?.at);
  const title = text(body?.title, 120);
  if (!at || !title) {
    return json({ error: 'at and title: when it took effect, and what it was' }, 400);
  }
  const row = await env.DB.prepare(`INSERT INTO experiment_events (at, title, note, created_at, by)
    VALUES (?, ?, ?, ?, ?) RETURNING id`)
    .bind(at, title, text(body?.note, 1000) || null, new Date(now).toISOString(), who(me)).first();
  return json({ ok: true, id: row?.id ?? null });
}

/** Removes an event (`body.id`). */
export async function deleteEvent(env, body) {
  const id = Number(body?.id);
  if (!Number.isInteger(id)) {
    return json({ error: 'id' }, 400);
  }
  const r = await env.DB.prepare('DELETE FROM experiment_events WHERE id = ?').bind(id).run();
  return r.meta?.changes ? json({ ok: true }) : json({ error: 'no such event' }, 404);
}

export { METRIC_ID };
