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
 * The Experiments page's numbers (src/cogs/experiments.js): every experiment over its own window,
 * judged by its plan's metrics, the pairs that ran at once. Made-up threads, customers and teams.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { experimentsReport } from '../src/cogs/experiments.js';
import { assignedArm, PLAYBOOKS, PROMPT } from '../src/experiments.js';
import { d1 } from './d1.js';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const url = (q = '') => new URL(`https://opspile.example/api/admin/cogs/experiments?${q}`);
// Made-up thread keys, each in one arm of both experiments by its key.
const threads = Array.from({ length: 80 }, (_, i) => `slack:T0000:C${1000 + (i % 8)}:${1700000000 + i * 37}.000100`);

/**
 * A D1 with the agents' model use of the threads tagged with their arms of the playbooks and the
 * prompt experiments, a day each, and a reply per thread: the short prompt's threads cost half.
 */
function seeded() {
  const DB = d1();
  const use = DB.sqlite.prepare(`INSERT INTO cogs_usage (day, source, service, metric, detail, org,
      team, quantity, updated_at) VALUES (?, 'meter', 'bedrock', 'output_tokens', ?, ?, 'edge', ?, ?)
    ON CONFLICT (day, source, service, metric, detail, org, team) DO UPDATE SET quantity = quantity + excluded.quantity`);
  const draft = DB.sqlite.prepare(`INSERT INTO draft_events (thread, draft, version, action, by_agent,
      origin_agent, changed, org, team, at) VALUES (?, ?, ?, ?, 0, 1, 0, ?, 'edge', ?)`);
  threads.forEach((t, i) => {
    const org = `org${i % 4}`;
    const prompt = assignedArm(PROMPT, t).id;
    const playbooks = assignedArm(PLAYBOOKS, t).id;
    const tokens = prompt === 'short' ? 50000 : 100000;
    use.run('2026-12-10', `us.anthropic.claude-opus-5-5#playbooks=${playbooks}#prompt=${prompt}`, org, tokens, '2026-12-11');
    const at = '2026-12-10T10:00:00.000Z';
    draft.run(t, at, at, 'saved', org, at);
    draft.run(t, at, at, 'sent', org, '2026-12-10T11:00:00.000Z');
  });
  return { DB };
}

describe('the Experiments page', () => {
  it('has every experiment over its own window, judged by its plan\'s primary metric', async () => {
    const r = await experimentsReport(seeded(), url(), { now: NOW });
    const prompt = r.experiments.find((x) => x.id === 'prompt');
    assert.equal(prompt.status, 'running');
    assert.equal(r.experiments.find((x) => x.id === 'cache').status, 'ended');
    assert.equal(prompt.plan.late, true);
    const primary = prompt.scorecard.find((m) => m.role === 'primary');
    assert.equal(primary.id, 'cost_per_reply');
    assert.equal(primary.by, 'counts');
    // Half the tokens a reply, as many replies.
    assert.ok(Math.abs(primary.counts.change + 0.5) < 1e-9, `change ${primary.counts.change}`);
    assert.equal(primary.verdict, 'better');
    // The list leaves out each experiment's tables and days.
    assert.equal(prompt.summary, undefined);
    assert.equal(prompt.series, undefined);
    assert.ok(r.metrics.some((m) => m.id === 'cost_per_reply'));
    assert.ok(r.events.length >= 3);
  });

  it('crosses the experiments that ran at once, and has one\'s every table with `id`', async () => {
    const r = await experimentsReport(seeded(), url('id=prompt'), { now: NOW });
    const pair = r.overlaps.find((o) => o.a === 'playbooks' && o.b === 'prompt');
    assert.equal(pair.crossed, true);
    assert.equal(pair.days, 8);
    // The short prompt halves the cost in both of the playbooks' arms: no interaction.
    assert.ok(Math.abs(pair.onB.within.off.change + 0.5) < 1e-9);
    assert.ok(Math.abs(pair.onB.change) < 1e-9);
    assert.equal(pair.onB.flagged, false);
    assert.ok(pair.cells.off.full.replies > 0);
    // A pinned one is not crossed.
    assert.equal(r.overlaps.find((o) => o.a === 'model' && o.b === 'dream').why, 'pinned');
    const prompt = r.experiments.find((x) => x.id === 'prompt');
    assert.ok(prompt.summary.arms.length === 2);
    assert.equal(prompt.series.at(-1).day, '2026-12-12');
    assert.ok(Math.abs(prompt.series.find((p) => p.day === '2026-12-10').change + 0.5) < 1e-9);
    assert.equal(prompt.pre.from, '2026-11-25T00:00:00.000Z');
    assert.ok(prompt.pre.events.some((e) => /Sonnet/.test(e.title)));
    assert.ok(prompt.pre.running.includes('playbooks'));
  });

  it('counts only what the customers and teams picked select', async () => {
    const replies = async (q) => {
      const r = await experimentsReport(seeded(), url(`id=prompt${q}`), { now: NOW });
      // No summary where nothing of the experiment is selected.
      return (r.experiments.find((x) => x.id === 'prompt').summary?.arms || [])
        .reduce((n, a) => n + a.replies, 0);
    };
    assert.equal(await replies(''), threads.length);
    assert.equal(await replies('&org=org1'), threads.length / 4);
    assert.equal(await replies('&team=other'), 0);
  });
});

describe('a scorecard\'s levels', () => {
  it('has each metric\'s level, the catalog\'s for a plan saved without, and when an outcome is final', async () => {
    const { scorecardOf } = await import('../src/cogs/experiments.js');
    const x = {
      id: 'prompt', default: 'full', arms: [{ id: 'full' }, { id: 'short' }], from: PROMPT.from, until: PROMPT.until,
    };
    const defs = {
      resolved_week: {
        num: 'resolved', den: 'resolve_threads', type: 'proportion', better: 'higher', label: 'R', level: 'outcome',
      },
      // Copied by a plan before there were levels.
      cost_per_reply: {
        num: 'bedrock_usd', den: 'replies', type: 'ratio', better: 'lower', label: 'C',
      },
    };
    const card = scorecardOf(x, null, { primary: 'resolved_week', secondary: ['cost_per_reply'] }, defs, null, {
      catalog: { cost_per_reply: { level: 'value' } }, now: Date.parse('2026-12-24T00:00:00Z'),
    });
    const [r, c] = card;
    assert.equal(r.level, 'outcome');
    // Final a week after the window: its last threads' week.
    assert.equal(r.final, '2026-12-30T00:00:00.000Z');
    assert.equal(c.level, 'value');
    assert.equal(c.final, undefined);
    const later = scorecardOf(x, null, { primary: 'resolved_week' }, defs, null, { now: Date.parse('2027-01-01T00:00:00Z') });
    assert.equal(later[0].final, undefined);
  });
});

describe('the Experiments page\'s forms', () => {
  it('know a form by its id attribute, not `form.id`, which a field named id shadows', async () => {
    const { SCRIPTS } = await import('./ui.js');
    const js = SCRIPTS['experiments.js'];
    assert.doesNotMatch(js, /form\.id ===/);
    for (const id of ['planForm', 'metricForm', 'eventForm']) {
      assert.match(js, new RegExp(`form\\.getAttribute\\('id'\\) === '${id}'`));
    }
  });
});

describe('the scorecard\'s power', () => {
  it('says what each metric finds by the window\'s end against the plan\'s effect or its margin', async () => {
    const { scorecardOf } = await import('../src/cogs/experiments.js');
    const x = {
      id: 'prompt', default: 'full', arms: [{ id: 'full' }, { id: 'short' }], from: PROMPT.from, until: PROMPT.until,
    };
    const arm = (id, usd, replies) => ({
      id,
      usd,
      accepted: replies,
      replies,
      drafts: { started: replies, posts: 0 },
      toolCalls: 1000,
      toolErrors: 40,
    });
    const summary = { arms: [arm('full', 100, 40), arm('short', 80, 40)] };
    const defs = {
      cost_per_reply: {
        num: 'bedrock_usd', den: 'replies', type: 'ratio', better: 'lower', label: 'C', level: 'value',
      },
      tool_error_rate: {
        num: 'tool_errors', den: 'tool_calls', type: 'proportion', better: 'lower', label: 'E', level: 'guardrail',
      },
    };
    const [c, g] = scorecardOf(x, summary, {
      primary: 'cost_per_reply', guardrails: [{ metric: 'tool_error_rate', margin: 0.25 }], mde: 0.2,
    }, defs, null, { now: Date.parse('2026-12-12T00:00:00Z') });
    assert.equal(c.power.target, 0.2);
    assert.equal(c.power.enough, false);
    assert.ok(Date.parse(c.power.until) > Date.parse(PROMPT.until));
    assert.equal(g.power.target, 0.25);
    // A guardrail is to find that it got worse: tool errors, lower is better, sought as a rise.
    assert.equal(g.power.seeks, 'higher');
    assert.equal(c.power.seeks, 'lower');
  });
});

describe('the plan form\'s end', () => {
  let js;
  // eslint-disable-next-line no-return-assign
  const load = async () => (js ||= (await import('./ui.js')).SCRIPTS['experiments.js']);
  /** ui/experiments.js's `planOf`, with a form of `fields` (FormData stubbed). */
  async function planOf(fields, x) {
    await load();
    const a = js.indexOf('function planOf(form, x) {');
    const b = js.indexOf('\nfunction metricForm', a);
    class FormData {
      constructor(f) { this.f = f; }

      get(k) { return this.f[k] ?? null; }

      getAll(k) { return [].concat(this.f[k] ?? []); }
    }
    // eslint-disable-next-line no-new-func
    return new Function('FormData', `${js.slice(a, b)}\nreturn planOf;`)(FormData)(fields, x);
  }
  const x = (extension = null) => ({
    id: 'prompt', status: 'running', extension, plan: { version: 2, plan: { until: '2026-12-30T00:00:00Z' } },
  });

  it('sends an end only where the form sets one or an extension is pending, else leaves the code\'s', async () => {
    const until = async (fields, ext) => (await planOf(fields, x(ext))).plan.until;
    assert.equal(await until({ primary: 'cost_per_reply' }), undefined);
    const pending = '2027-01-06T00:00:00.000Z';
    assert.equal(await until({ primary: 'cost_per_reply' }, pending), pending);
    assert.equal(await until({ primary: 'cost_per_reply', until: '2027-01-10' }), '2027-01-10T00:00:00Z');
  });
});
