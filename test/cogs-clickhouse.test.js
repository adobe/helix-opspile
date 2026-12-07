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
import { describe, it } from 'node:test';
import {
  clickhouseCloudConfigured, costRows, hourRows, ofServices, REPORT_DAYS,
} from '../src/cogs/clickhousecloud.js';
import { costOf, priceList } from '../src/cogs/prices.js';
import { rollupCogs } from '../src/cogs/rollup.js';
import { d1 } from './d1.js';

// A made-up organization, key and services.
const ENV = {
  CLICKHOUSE_CLOUD_ORG: 'org-1', CLICKHOUSE_CLOUD_KEY_ID: 'kid', CLICKHOUSE_CLOUD_KEY_SECRET: 'ksecret',
};
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

const record = (date, entityName, metrics, totalCHC, entityType = 'service') => ({
  date, entityName, entityType, metrics, totalCHC, locked: false,
});

/** A billing API that answers `costs`, and keeps what it was asked. */
function api(costs, status = 200) {
  const asked = [];
  const fetchImpl = async (url, init) => {
    asked.push({ url: new URL(url), headers: init.headers });
    return new Response(JSON.stringify(status === 200
      ? { status, result: { grandTotalCHC: 0, costs: typeof costs === 'function' ? costs() : costs } }
      : { status, error: 'Not allowed' }), { status });
  };
  fetchImpl.asked = asked;
  return fetchImpl;
}

describe('COGS: ClickHouse Cloud', () => {
  it('is off without the organization and both halves of the key', () => {
    assert.equal(clickhouseCloudConfigured(ENV), true);
    for (const k of Object.keys(ENV)) {
      assert.equal(clickhouseCloudConfigured({ ...ENV, [k]: '' }), false, k);
    }
  });

  it('prices credits as dollars, and lists the service', () => {
    close(costOf('clickhouse', 'compute', 'memory', 3.5), 3.5);
    close(costOf('clickhouse', 'other', '', 0.25), 0.25);
    const s = priceList().services.find((x) => x.id === 'clickhouse');
    assert.deepEqual(s.metrics.map((m) => [m.id, m.unit, m.usd, m.stock]), [
      ['compute', 'CHC', 1, false], ['storage', 'CHC', 1, false],
      ['backup', 'CHC', 1, false], ['other', 'CHC', 1, false],
    ]);
  });

  it('makes a row per day, service and part, the rest of the total as other', () => {
    const rows = costRows([
      record('2026-12-01', 'memory', { computeCHC: 2, publicDataTransferCHC: 0.1 }, 2.1),
      record('2026-12-01', 'memory', { storageCHC: 0.3, backupCHC: 0.05 }, 0.35, 'datawarehouse'),
      record('2026-12-01', 'memory', { computeCHC: 0.5 }, 0.5),
      record('2026-12-02', 'other-service', { computeCHC: 1 }, 1),
      record('not a day', 'x', { computeCHC: 9 }, 9),
      record('2026-12-02', 'idle', {}, 0),
    ]);
    const of = (day, metric, detail) => rows.find((r) => r.day === day && r.metric === metric
      && r.detail === detail)?.quantity;
    close(of('2026-12-01', 'compute', 'memory'), 2.5);
    close(of('2026-12-01', 'storage', 'memory'), 0.3);
    close(of('2026-12-01', 'backup', 'memory'), 0.05);
    close(of('2026-12-01', 'other', 'memory'), 0.1);
    close(of('2026-12-02', 'compute', 'other-service'), 1);
    assert.equal(rows.length, 5);
    assert.ok(rows.every((r) => r.service === 'clickhouse' && r.org === '' && r.team === ''));
  });

  it('counts only the services named, and their warehouses', () => {
    const records = [
      { ...record('2026-12-01', 'memory', { computeCHC: 2 }, 2), serviceId: 's1', dataWarehouseId: 'w1' },
      { ...record('2026-12-01', 'memory wh', { storageCHC: 0.3 }, 0.3, 'datawarehouse'), serviceId: null, dataWarehouseId: 'w1' },
      { ...record('2026-12-01', 'logs', { computeCHC: 40 }, 40), serviceId: 's2', dataWarehouseId: 'w2' },
      { ...record('2026-12-01', 'logs wh', { storageCHC: 5 }, 5, 'datawarehouse'), serviceId: null, dataWarehouseId: 'w2' },
    ];
    assert.deepEqual(ofServices(records, 's1').map((r) => r.entityName), ['memory', 'memory wh']);
    assert.deepEqual(ofServices(records, ' s1 , s2 ').length, 4);
    assert.equal(ofServices(records, '').length, 4, 'none named: all');
    assert.equal(ofServices(records, 'nope').length, 0);
  });

  it('spreads a day over its hours, today over those it has had', () => {
    const now = Date.parse('2026-12-07T05:30:00Z');
    const hours = hourRows([
      { day: '2026-12-06', metric: 'compute', quantity: 24 },
      { day: '2026-12-07', metric: 'compute', quantity: 3 },
    ], now);
    const of = (day) => hours.filter((h) => h.day === day);
    assert.equal(of('2026-12-06').length, 24);
    close(of('2026-12-06').reduce((n, h) => n + h.quantity, 0), 24);
    assert.deepEqual(of('2026-12-07').map((h) => h.hour), [0, 1, 2, 3, 4, 5]);
    close(of('2026-12-07')[0].quantity, 0.5);
  });

  it('writes the last 31 days of the bill, again only the days that changed', async () => {
    const DB = d1();
    const now = Date.parse('2026-12-07T12:00:00Z');
    let costs = [
      record('2026-11-07', 'memory', { computeCHC: 1 }, 1),
      record('2026-12-06', 'memory', { computeCHC: 2, storageCHC: 0.5 }, 2.5),
      record('2026-12-07', 'memory', { computeCHC: 1.3 }, 1.3),
    ];
    const fetchImpl = api(() => costs);
    const env = { ...ENV, DB };
    const first = await rollupCogs(env, { now, fetchImpl });
    assert.deepEqual(first.clickhouse, { days: 3, hours: 2 });
    const [asked] = fetchImpl.asked;
    assert.equal(asked.url.origin + asked.url.pathname, 'https://api.clickhouse.cloud/v1/organizations/org-1/usageCost');
    assert.equal(asked.url.searchParams.get('from_date'), '2026-11-07');
    assert.equal(asked.url.searchParams.get('to_date'), '2026-12-07');
    assert.equal(REPORT_DAYS, 31);
    assert.equal(asked.headers.authorization, `Basic ${btoa('kid:ksecret')}`);
    const day = (d, metric = 'compute') => DB.sqlite.prepare(`SELECT quantity FROM cogs_usage
      WHERE day = ? AND source = 'd1' AND service = 'clickhouse' AND metric = ?`).get(d, metric)?.quantity;
    close(day('2026-11-07'), 1);
    close(day('2026-12-06', 'storage'), 0.5);
    const hours = (d) => DB.sqlite.prepare(`SELECT COUNT(*) AS n, SUM(quantity) AS q FROM cogs_hours
      WHERE day = ? AND service = 'clickhouse'`).get(d);
    assert.deepEqual(hours('2026-12-06').n, 48, 'compute and storage, 24 hours each');
    close(hours('2026-12-06').q, 2.5);
    assert.deepEqual(hours('2026-12-07').n, 13, 'hours 0 to 12');
    assert.equal(hours('2026-11-07').n, 0, 'older days have no hours');

    // Nothing changed: nothing written. Today grows, yesterday's storage is gone: those days.
    assert.deepEqual((await rollupCogs(env, { now, fetchImpl })).clickhouse, { days: 0, hours: 0 });
    costs = [costs[0], record('2026-12-06', 'memory', { computeCHC: 2 }, 2),
      record('2026-12-07', 'memory', { computeCHC: 2.6 }, 2.6)];
    assert.deepEqual((await rollupCogs(env, { now, fetchImpl })).clickhouse, { days: 2, hours: 2 });
    assert.equal(day('2026-12-06', 'storage'), undefined);
    close(day('2026-12-07'), 2.6);

    // The other D1 rows of the day are not touched.
    DB.sqlite.prepare(`INSERT INTO cogs_usage (day, source, service, metric, detail, org, team, quantity,
      updated_at) VALUES ('2026-12-07', 'd1', 'zero_trust', 'seats', '', '', '', 5, 'x')`).run();
    costs = [costs[0], costs[1], record('2026-12-07', 'memory', { computeCHC: 3 }, 3)];
    await rollupCogs(env, { now, fetchImpl });
    assert.equal(DB.sqlite.prepare('SELECT quantity FROM cogs_usage WHERE service = \'zero_trust\'').get().quantity, 5);
  });

  it('writes nothing when the API refuses, and is not asked without a key', async () => {
    const DB = d1();
    const now = Date.parse('2026-12-07T12:00:00Z');
    const refused = api([], 403);
    const out = await rollupCogs({ ...ENV, DB }, { now, fetchImpl: refused });
    assert.match(out.clickhouse, /^error: clickhouse cloud usage: 403 Not allowed/);
    assert.equal(DB.sqlite.prepare('SELECT COUNT(*) AS n FROM cogs_usage WHERE service = \'clickhouse\'').get().n, 0);
    const unasked = api([]);
    assert.equal((await rollupCogs({ DB }, { now, fetchImpl: unasked })).clickhouse, undefined);
    assert.equal(unasked.asked.length, 0);
  });
});
