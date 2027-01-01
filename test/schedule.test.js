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

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  CRON, D1_MS, due, HEAVY_WAIT_MS, inTurn, PERIOD_MS, SCHEDULE, SLOTS, slotOf, TICK_MS,
} from '../src/schedule.js';
import { LAST_MS } from '../src/profilerefresh.js';
import { overloadWatch, WINDOW_MS } from '../src/d1pace.js';
import { RUN_MS } from '../src/topicconfirm.js';

const DAY = Date.parse('2026-12-14T00:00:00.000Z');
const DAY_MS = 24 * 3600 * 1000;
// Cloudflare schedules a trigger some seconds past its minute (39 s for the five-minute one).
const LAG_MS = 39000;

/** The ticks of a day, as the trigger's controllers, `lag` past each five minutes. */
const ticksOf = (lag = LAG_MS) => Array.from(
  { length: DAY_MS / TICK_MS },
  (_, i) => ({ cron: CRON, scheduledTime: DAY + i * TICK_MS + lag }),
);

/** The jobs a tick runs, light and heavy. */
const ran = (controller) => {
  const { light, heavy } = due(controller);
  return [...light, ...heavy];
};

/** When each job ran over `ticks`: job → scheduled times. */
function runsOf(ticks) {
  const at = new Map();
  for (const t of ticks) {
    for (const job of ran(t)) {
      at.set(job, [...(at.get(job) || []), t.scheduledTime]);
    }
  }
  return at;
}

// The jobs the brief names as heavy: none may run beside another.
const NAMED_HEAVY = [
  'topicMap', 'kbCatalog', 'kbSearch', 'trends', 'profiles', 'followCounts', 'mentionModel',
  'followModel', 'cogs', 'kbSignalRefs',
];

describe('the cron schedule', () => {
  it('lists every job once, at a period of five, ten or twenty minutes', () => {
    const names = SCHEDULE.map((j) => j.job);
    assert.equal(new Set(names).size, names.length);
    for (const j of SCHEDULE) {
      assert.ok([5, 10, 20].includes(j.every), j.job);
      if (j.every !== 5) {
        const ticks = (j.every * 60000) / TICK_MS;
        assert.ok(Number.isInteger(j.slot) && j.slot >= 0 && j.slot < ticks, j.job);
      }
    }
    assert.equal(SLOTS, 4);
    assert.equal(PERIOD_MS, 20 * 60000);
    assert.deepEqual(Object.keys(D1_MS).filter((k) => !names.includes(k)), []);
  });

  it('has a job for each name and a name for each job of src/index.js', () => {
    const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('function cronJobs('), src.indexOf('/** The Worker'));
    const keys = [...body.matchAll(/^ {4}(\w+): (?:async )?\(\) =>/gm)].map((m) => m[1]);
    assert.deepEqual([...keys].sort(), SCHEDULE.map((j) => j.job).sort());
  });

  it('runs every job at its period, whatever second past the minute the trigger has', () => {
    for (const lag of [0, LAG_MS, TICK_MS - 1]) {
      const at = runsOf(ticksOf(lag));
      for (const j of SCHEDULE) {
        const times = at.get(j.job) || [];
        assert.equal(times.length, DAY_MS / (j.every * 60000), `${j.job} at ${lag}`);
        for (let i = 1; i < times.length; i += 1) {
          assert.equal(times[i] - times[i - 1], j.every * 60000, j.job);
        }
      }
    }
  });

  it('puts the twenty-minute jobs in their slots: :00, :05, :10, :15 and on', () => {
    const at = (iso) => ({ cron: CRON, scheduledTime: Date.parse(iso) + LAG_MS });
    assert.equal(due(at('2026-12-14T10:00:00Z')).slot, 0);
    assert.equal(due(at('2026-12-14T10:25:00Z')).slot, 1);
    assert.equal(due(at('2026-12-14T10:50:00Z')).slot, 2);
    assert.equal(due(at('2026-12-14T10:55:00Z')).slot, 3);
    assert.ok(ran(at('2026-12-14T10:40:00Z')).includes('partners'));
    assert.ok(!ran(at('2026-12-14T10:45:00Z')).includes('partners'));
    assert.ok(ran(at('2026-12-14T10:45:00Z')).includes('watches'));
    assert.ok(due(at('2026-12-14T10:55:00Z')).heavy.includes('kbSignalRefs'));
  });

  it('sweeps signals twice a period without running alongside the weekly topic map', () => {
    const ticks = ticksOf().slice(0, SLOTS);
    assert.deepEqual(ticks.map((t) => due(t).light.includes('signals')), [true, false, true, false]);
    assert.ok(ticks.every((t) => !ran(t).includes('signals') || !ran(t).includes('topicMap')));
  });

  it('spreads the jobs: each slot about a quarter, and none much heavier than the rest', () => {
    const slots = ticksOf().slice(0, SLOTS).map((tick) => {
      const names = ran(tick);
      return SCHEDULE.filter((j) => j.every > 5 && names.includes(j.job));
    });
    const average = slots.flat().length / SLOTS;
    for (const jobs of slots) {
      assert.ok(Math.abs(jobs.length - average) <= 2, `${jobs.length} jobs`);
      assert.ok(jobs.filter((j) => j.heavy).length <= 4);
    }
    // No slot outweighs another by more than its heaviest job alone.
    const weights = slots.map((jobs) => jobs.reduce((n, j) => n + (D1_MS[j.job] || 0), 0));
    const heaviest = Math.max(...Object.values(D1_MS));
    assert.ok(Math.max(...weights) - Math.min(...weights) <= heaviest, String(weights));
  });

  it('runs no two heavy jobs at once: a tick runs its heavy ones in turn', () => {
    for (const name of NAMED_HEAVY) {
      assert.ok(SCHEDULE.find((j) => j.job === name)?.heavy, name);
    }
    for (const t of ticksOf()) {
      const { light, heavy } = due(t);
      assert.deepEqual(light.filter((j) => SCHEDULE.find((x) => x.job === j).heavy), []);
      assert.ok(heavy.length <= 6);
      // The last of them starts within the tick, however long the ones before it take.
      // and D1's window waited for before each.
      assert.ok((heavy.length - 1) * (HEAVY_WAIT_MS + WINDOW_MS) < TICK_MS);
      // The partner pairs run last, their spread scans (test/partnerscans.test.js: 80 s at most)
      // done before the next tick too.
      const at = heavy.indexOf('partners');
      assert.ok(at === -1 || at === heavy.length - 1);
      assert.ok(at === -1 || at * (HEAVY_WAIT_MS + WINDOW_MS) + 80000 <= TICK_MS);
      // The overviews have time left however late they start, and only the topic map, which is
      // last, may start beside them.
      const overviews = heavy.indexOf('profiles');
      assert.ok(overviews === -1 || overviews * (HEAVY_WAIT_MS + WINDOW_MS) < LAST_MS);
      assert.ok(overviews === -1 || heavy.slice(overviews + 1).join() === 'topicMap');
    }
  });

  it('runs the same again for a doubled trigger, and nothing for the twenty-minute one', () => {
    const at = (min) => ({ scheduledTime: Date.parse(`2026-12-14T10:${min}:00Z`) + LAG_MS });
    // A tick's jobs depend on its scheduled time only: delivered late, or twice, the same.
    const { now } = Date;
    try {
      Date.now = () => Date.parse('2026-12-14T11:17:00Z');
      assert.deepEqual(due({ cron: CRON, ...at('20') }), due({ cron: CRON, ...at('20') }));
      assert.equal(due({ cron: CRON, ...at('20') }).slot, 0);
    } finally {
      Date.now = now;
    }
    // The trigger of before, at the same minute as the five-minute one, runs nothing: each job
    // runs once a scheduled time, as it did.
    assert.deepEqual(due({ cron: '*/20 * * * *', ...at('20') }), { slot: null, light: [], heavy: [] });
    for (const t of ticksOf()) {
      const both = [...ran(t), ...ran({ ...t, cron: '*/20 * * * *' })];
      assert.equal(new Set(both).size, both.length);
    }
  });

  it('keeps the runs\' turns: one a run, the one after the last', () => {
    assert.equal(RUN_MS, PERIOD_MS);
    for (const lag of [0, LAG_MS, TICK_MS - 1]) {
      const at = runsOf(ticksOf(lag));
      for (const j of SCHEDULE.filter((x) => x.every === 20)) {
        const turns = at.get(j.job).map((t) => Math.floor(t / RUN_MS));
        turns.forEach((turn, i) => assert.equal(turn, turns[0] + i, j.job));
        assert.equal(turns[0], Math.floor(DAY / RUN_MS));
      }
    }
  });

  it('has the one trigger in cloudflare.config.ts', () => {
    const config = readFileSync(new URL('../cloudflare.config.ts', import.meta.url), 'utf8');
    assert.deepEqual([...config.matchAll(/schedule: '([^']+)'/g)].map((m) => m[1]), [CRON]);
    assert.equal(slotOf(DAY + LAG_MS), 0);
  });
});

describe('jobs in turn', () => {
  it('starts each once the one before it is done', async () => {
    const log = [];
    const job = (name, ms) => () => {
      log.push(`start ${name}`);
      return new Promise((resolve) => {
        setTimeout(() => {
          log.push(`end ${name}`);
          resolve();
        }, ms);
      });
    };
    await inTurn([job('a', 20), job('b', 5), job('c', 1)], { waitMs: 1000 });
    assert.deepEqual(log, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  });

  it('starts the next one after waitMs when one takes longer, and waits for all', async () => {
    const log = [];
    let release;
    const hung = () => {
      log.push('start hung');
      return new Promise((resolve) => {
        release = resolve;
      }).then(() => log.push('end hung'));
    };
    const next = () => {
      log.push('start next');
      setTimeout(release, 5);
    };
    await inTurn([hung, next], { waitMs: 10 });
    assert.deepEqual(log, ['start hung', 'start next', 'end hung']);
  });

  describe('after D1 turned a query away as overloaded', () => {
    const BUSY = 'D1_ERROR: D1 DB is overloaded. Requests queued for too long.';
    /** A D1 on a clock of its own that fails its queries with what `errors` says, in turn. */
    const world = (errors) => {
      let now = 0;
      const log = [];
      const watch = overloadWatch({
        prepare: () => ({
          all: async () => {
            now += 1000;
            const e = errors.shift();
            if (e) {
              throw new Error(e);
            }
            return { results: [] };
          },
        }),
      }, { clock: () => now });
      // As the cron's jobs do: it catches its own error, and answers nothing of it.
      const job = (name, after = 0) => async () => {
        log.push([name, now]);
        await watch.db.prepare('SELECT 1').all().catch(() => {});
        now += after;
      };
      const pause = async (ms) => {
        now += ms;
      };
      return { log, job, options: { left: watch.left, pause } };
    };

    it('starts the next job once the window is over, though the one before caught the error', async () => {
      const { log, job, options } = world([BUSY]);
      await inTurn([job('a'), job('b'), job('c')], options);
      // Turned away at 1 s: b waits until 11 s, and c for nothing.
      assert.deepEqual(log, [['a', 0], ['b', 1000 + WINDOW_MS], ['c', 2000 + WINDOW_MS]]);
    });

    it('waits only for what is left of it, and for no other error', async () => {
      const late = world([BUSY]);
      await inTurn([late.job('a', 7000), late.job('b')], late.options);
      assert.deepEqual(late.log, [['a', 0], ['b', 1000 + WINDOW_MS]]);
      const over = world([BUSY]);
      await inTurn([over.job('a', 20000), over.job('b')], over.options);
      assert.deepEqual(over.log, [['a', 0], ['b', 21000]]);
      const other = world(['D1_ERROR: no such column: nope']);
      await inTurn([other.job('a'), other.job('b')], other.options);
      assert.deepEqual(other.log, [['a', 0], ['b', 1000]]);
    });

    it('waits one window at most before each job, however long D1 stays overloaded', async () => {
      const { log, job, options } = world([BUSY, BUSY, BUSY]);
      await inTurn([job('a'), job('b'), job('c')], options);
      assert.deepEqual(log.map(([, at]) => at), [0, 1000 + WINDOW_MS, 2 * (1000 + WINDOW_MS)]);
      const waits = [];
      await inTurn([() => {}, () => {}], {
        left: () => 5 * WINDOW_MS, pause: async (ms) => waits.push(ms),
      });
      assert.deepEqual(waits, [WINDOW_MS, WINDOW_MS]);
    });
  });

  it('goes on past a job that throws', async () => {
    const log = [];
    await inTurn([
      () => {
        throw new Error('no');
      },
      () => Promise.reject(new Error('no')),
      () => log.push('ran'),
    ], { waitMs: 1000 });
    assert.deepEqual(log, ['ran']);
  });
});
