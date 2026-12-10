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
 * What became of the experiments' threads (src/experimentoutcomes.js): answered within a day,
 * resolved within a week, engaged with the agent and then answered, each over the threads old
 * enough. Made-up threads, people and times only.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  countThread, experimentOutcomes, noOutcomes,
} from '../src/experimentoutcomes.js';
import { assignedArm, PROMPT } from '../src/experiments.js';
import { checkMetric, metricValue } from '../src/experimentmetrics.js';
import { d1 } from './d1.js';

const H = 3600000;
const at = (base, hours) => new Date(Date.parse(base) + hours * H).toISOString();
const NOW = Date.parse('2026-12-22T12:00:00Z');
const WINDOW = { since: '2026-12-09T00:00:00.000Z', until: '2026-12-22T12:00:00.000Z' };

/** One thread's events, as `threadEvents` gives them. */
const events = (key, { answers = [], engaged = [], resolutions = [] }) => ({
  answers: new Map([[key, answers]]),
  engaged: new Map([[key, engaged]]),
  resolutions: new Map([[key, resolutions]]),
});

describe('what became of an experiment\'s threads', () => {
  it('counts a thread answered within the day and resolved within the week, once it is old enough', () => {
    const c = noOutcomes();
    const moment = '2026-12-10T09:00:00.000Z';
    countThread(c, { thread: 't', at: moment, ...WINDOW }, events('t', {
      answers: [{ person: 7, at: at(moment, 5) }],
      resolutions: [at(moment, 48)],
    }), NOW);
    assert.deepEqual(c, {
      customer_threads: 1,
      answer_threads: 1,
      answered: 1,
      resolve_threads: 1,
      resolved: 1,
      engage_threads: 1,
      engaged: 0,
      engaged_replied: 0,
    });
  });

  it('leaves out of the matured counts what is too recent, and counts late answers as none', () => {
    const c = noOutcomes();
    // Two days old: a day old enough to tell if it was answered, not a week.
    const recent = at(new Date(NOW).toISOString(), -48);
    countThread(c, { thread: 'r', at: recent, ...WINDOW }, events('r', {
      answers: [{ person: 7, at: at(recent, 30) }], resolutions: [at(recent, 2)],
    }), NOW);
    assert.equal(c.answer_threads, 1);
    assert.equal(c.answered, 0);
    assert.equal(c.resolve_threads, 0);
    assert.equal(c.resolved, 0);
    // A resolution from before the customer wrote again is not this one's.
    const old = noOutcomes();
    const moment = '2026-12-10T09:00:00.000Z';
    countThread(old, { thread: 'o', at: moment, ...WINDOW }, events('o', { resolutions: [at(moment, -5)] }), NOW);
    assert.equal(old.resolved, 0);
  });

  it('counts an engagement with the agent, and whether that person then answered the customer', () => {
    const moment = '2026-12-10T09:00:00.000Z';
    const engaged = [{ person: 7, at: at(moment, 1) }, { person: 8, at: at(moment, 3) }];
    const by = (person) => {
      const c = noOutcomes();
      countThread(c, { thread: 'e', at: moment, ...WINDOW }, events('e', {
        engaged, answers: [{ person, at: at(moment, 4) }],
      }), NOW);
      return c;
    };
    // The first to engage (7) answered: yes; someone else answered: no.
    assert.deepEqual([by(7).engaged, by(7).engaged_replied], [1, 1]);
    assert.deepEqual([by(8).engaged, by(8).engaged_replied], [1, 0]);
  });

  it('counts a draft sent as its sender\'s engagement and answer at once', () => {
    const moment = '2026-12-10T09:00:00.000Z';
    const sent = { person: 7, at: at(moment, 3) };
    const c = noOutcomes();
    // As threadEvents puts a person's `sent` event: in both lists, at the same time.
    countThread(c, { thread: 's', at: moment, ...WINDOW }, events('s', {
      engaged: [sent], answers: [sent],
    }), NOW);
    assert.deepEqual([c.engaged, c.engaged_replied], [1, 1]);
  });

  it('counts engagement over threads two days old, within the day after the customer wrote', () => {
    const recent = at(new Date(NOW).toISOString(), -30);
    const c = noOutcomes();
    countThread(c, { thread: 'n', at: recent, ...WINDOW }, events('n', {
      engaged: [{ person: 7, at: at(recent, 1) }],
    }), NOW);
    // A day old, not two: in the answered counts, not the engagement's.
    assert.deepEqual([c.answer_threads, c.engage_threads, c.engaged], [1, 0, 0]);
    // An engagement from before the customer wrote, or days after, is not this moment's.
    const moment = '2026-12-10T09:00:00.000Z';
    const d = noOutcomes();
    countThread(d, { thread: 'm', at: moment, ...WINDOW }, events('m', {
      engaged: [{ person: 7, at: at(moment, -2) }, { person: 7, at: at(moment, 40) }],
    }), NOW);
    assert.deepEqual([d.engage_threads, d.engaged], [1, 0]);
  });

  it('counts the arms of an experiment from D1: the customers\' messages, our answers, the sidebar, the resolutions', async () => {
    const DB = d1({ teams: [{ slug: 'helix', name: 'Helix' }] });
    DB.sqlite.exec(`INSERT INTO orgs (slug, name, type, updated_at) VALUES
        ('acme', 'ACME', 'customer', '2026-10-20T09:00:00Z');
      INSERT INTO agent_channels (channel_id, enabled, changed_at) VALUES
        ('C0', 1, '2026-11-01T00:00:00Z')`);
    const keys = Array.from({ length: 40 }, (_, i) => `slack:T0:C0:17000000${i}.000100`);
    const moment = '2026-12-10T09:00:00.000Z';
    keys.forEach((key, i) => {
      DB.sqlite.prepare(`INSERT INTO threads (thread, source, tenant, channel_id, root_id, org,
          team, kind, path, root_at, last_at, any_at, last_staff, updated_at)
        VALUES (?, 'slack', 'T0', 'C0', ?, 'acme', 'helix', 'channel', ?, ?, ?, ?, 0, ?)`)
        .run(key, key, `p/${key}`, moment, moment, moment, moment);
      const msg = (id, when, staff, person) => DB.sqlite.prepare(`INSERT INTO messages (source,
          tenant, channel_id, id, thread, at, counted, staff, person) VALUES ('slack', 'T0', 'C0', ?, ?, ?, 1, ?, ?)`)
        .run(`${key}:${id}`, key, when, staff, person);
      msg('c', moment, 0, null);
      // Every other thread answered within hours, by the person who asked its agent first.
      if (i % 2 === 0) {
        DB.sqlite.prepare(`INSERT INTO sidebar_messages (id, thread, role, person, body, at)
          VALUES (?, ?, 'person', 7, 'what next?', ?)`).run(`sb_${i}`, key, at(moment, 1));
        msg('s', at(moment, 2), 1, 7);
      }
      // Every fourth resolved by its agent two days later.
      if (i % 4 === 0) {
        DB.sqlite.prepare(`INSERT INTO agent_labels (thread, question, value, at)
          VALUES (?, 'resolved', 'yes', ?)`).run(key, at(moment, 48));
      }
    });
    const out = await experimentOutcomes({ DB }, { from: '2026-12-09', to: '2026-12-22' }, () => true, NOW);
    const arms = out.prompt;
    const expected = (pred) => keys.filter((k, i) => pred(i)).reduce((m, k) => {
      const arm = assignedArm(PROMPT, k).id;
      return { ...m, [arm]: (m[arm] || 0) + 1 };
    }, {});
    for (const arm of ['full', 'short']) {
      assert.equal(arms[arm].customer_threads, expected(() => true)[arm]);
      assert.equal(arms[arm].answered, expected((i) => i % 2 === 0)[arm] || 0);
      assert.equal(arms[arm].engaged_replied, expected((i) => i % 2 === 0)[arm] || 0);
      assert.equal(arms[arm].resolved, expected((i) => i % 4 === 0)[arm] || 0);
      assert.equal(arms[arm].resolve_threads, arms[arm].customer_threads);
    }
    // As the metrics read them: a share of the threads a week old.
    const resolvedWeek = checkMetric({
      id: 'resolved_week', label: 'R', num: 'resolved', den: 'resolve_threads', type: 'proportion', better: 'higher',
    });
    const all = metricValue(resolvedWeek, {
      resolved: arms.full.resolved + arms.short.resolved,
      resolve_threads: arms.full.resolve_threads + arms.short.resolve_threads,
    });
    assert.equal(all.value, 10 / 40);
  });
});
