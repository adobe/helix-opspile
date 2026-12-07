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
 * ClickHouse Cloud's cost, for COGS (src/cogs/rollup.js): what opspile's services in the
 * organization cost each day, as ClickHouse Cloud's billing API says (`usageCost`), in ClickHouse
 * Credits, which are dollars at its list prices. The organization can hold others' services too,
 * so CLICKHOUSE_CLOUD_SERVICES names opspile's (the agents' memory, src/agent/memorydb.js): their
 * compute and the storage and backups of their warehouses (`ofServices`); without it, every
 * service of the organization counts. They serve every customer and team, so the rows are the
 * shared ones: the dashboard spreads them by messages.
 *
 * One row per day, service of the organization (`detail`, its name) and part of its bill:
 * compute, storage, backups, and the rest (data transfer, ClickPipes), which is the day's total
 * less those, so that the rows add up to the bill whatever new kinds it gets. The API bills by
 * the day; the chart of a short period has them by the hour too, a day's cost spread evenly over
 * its hours (today's over the hours it has had).
 *
 * A day's records change until ClickHouse Cloud locks them, a day or two later, so every run
 * reads the last REPORT_DAYS (one request: the API answers up to 31 days) and writes the days
 * whose rows changed (a day of no record of a service still finds its warehouse's). Off unless
 * CLICKHOUSE_CLOUD_ORG, CLICKHOUSE_CLOUD_KEY_ID and
 * CLICKHOUSE_CLOUD_KEY_SECRET are set: an API key with `control-plane:organization:view`.
 */

export const API = 'https://api.clickhouse.cloud/v1';
export const SERVICE = 'clickhouse';
/** The days every run reads, today included: the most one request may ask for. */
export const REPORT_DAYS = 31;
const DAY_MS = 86400000;

/** The parts of a record's bill that have rows of their own; the rest is `other`. */
const PARTS = { computeCHC: 'compute', storageCHC: 'storage', backupCHC: 'backup' };

export const clickhouseCloudConfigured = (env) => Boolean(env && env.CLICKHOUSE_CLOUD_ORG
  && env.CLICKHOUSE_CLOUD_KEY_ID && env.CLICKHOUSE_CLOUD_KEY_SECRET);

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The organization's usage cost records from `from` to `to` (days, both included). */
export async function usageCosts(env, from, to, { fetchImpl = fetch } = {}) {
  const url = new URL(`${API}/organizations/${encodeURIComponent(env.CLICKHOUSE_CLOUD_ORG)}/usageCost`);
  url.searchParams.set('from_date', from);
  url.searchParams.set('to_date', to);
  const key = btoa(`${env.CLICKHOUSE_CLOUD_KEY_ID}:${env.CLICKHOUSE_CLOUD_KEY_SECRET}`);
  const res = await fetchImpl(url, { headers: { authorization: `Basic ${key}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.result) {
    throw new Error(`clickhouse cloud usage: ${res.status} ${String(body.error || '').slice(0, 200)}`);
  }
  return body.result.costs || [];
}

/**
 * The records of the services `ids` (CLICKHOUSE_CLOUD_SERVICES: comma-separated service ids) and
 * of their warehouses, whose storage and backups are billed to the warehouse, not the service;
 * all of them when `ids` is empty. A warehouse that another service shares counts whole.
 */
export function ofServices(records, ids) {
  const wanted = new Set(String(ids || '').split(',').map((x) => x.trim()).filter(Boolean));
  if (!wanted.size) {
    return records || [];
  }
  const warehouses = new Set((records || []).filter((r) => wanted.has(r.serviceId))
    .map((r) => r.dataWarehouseId).filter(Boolean));
  return (records || []).filter((r) => wanted.has(r.serviceId)
    || (!r.serviceId && warehouses.has(r.dataWarehouseId)));
}

/**
 * The records as COGS rows, `{ day, service, metric, detail, quantity }` (credits; shared: no
 * customer, no team), added up by day, service name and part.
 */
export function costRows(records) {
  const m = new Map();
  const add = (day, metric, detail, q) => {
    if (!Number.isFinite(q) || Math.abs(q) < 1e-9) {
      return;
    }
    const k = [day, metric, detail].join('\u0000');
    const had = m.get(k);
    m.set(k, had ? { ...had, quantity: had.quantity + q } : {
      day, service: SERVICE, metric, detail, org: '', team: '', quantity: q,
    });
  };
  for (const r of records || []) {
    if (r && DAY.test(r.date || '')) {
      const detail = String(r.entityName || r.entityType || '').slice(0, 200);
      const metrics = r.metrics || {};
      let parts = 0;
      for (const [field, metric] of Object.entries(PARTS)) {
        const q = Number(metrics[field]) || 0;
        parts += q;
        add(r.date, metric, detail, q);
      }
      // The rest of the day's bill: data transfer, ClickPipes, what the API adds later.
      add(r.date, 'other', detail, (Number(r.totalCHC) || 0) - parts);
    }
  }
  return [...m.values()].filter((r) => r.quantity > 0);
}

/**
 * A day's rows by the hour (`cogs_hours`): each spread evenly over the day's 24 hours, today's
 * over the hours it has had by `now`.
 */
export function hourRows(rows, now = Date.now()) {
  const today = dayOf(now);
  return rows.flatMap((r) => {
    const hours = r.day === today ? new Date(now).getUTCHours() + 1 : 24;
    return Array.from({ length: hours }, (_, hour) => ({
      ...r, hour, quantity: r.quantity / hours,
    }));
  });
}

const key = (r) => [r.day, r.hour ?? '', r.metric, r.detail || ''].join('\u0000');

/** The days whose rows differ between `had` and `rows` (either way). */
function changedDays(had, rows) {
  const before = new Map(had.map((r) => [key(r), r.quantity]));
  const days = new Set();
  for (const r of rows) {
    const q = before.get(key(r));
    before.delete(key(r));
    if (q === undefined || Math.abs(q - r.quantity) > 1e-9 * Math.max(1, Math.abs(r.quantity))) {
      days.add(r.day);
    }
  }
  for (const k of before.keys()) {
    days.add(k.split('\u0000')[0]);
  }
  return [...days].sort();
}

/**
 * Cron: the last REPORT_DAYS of ClickHouse Cloud's bill into `cogs_usage` (and the last
 * `hourDays` into `cogs_hours`), as source `d1`'s rows of service `clickhouse`, the days that
 * changed only. `replace(table, day, rows)` writes a day (rollup.js's replaceDay or
 * replaceHours). Says how many days it wrote.
 */
export async function rollupClickhouse(env, {
  now = Date.now(), fetchImpl = fetch, hourDays, replace,
}) {
  const today = dayOf(now);
  const from = dayOf(now - (REPORT_DAYS - 1) * DAY_MS);
  const records = await usageCosts(env, from, today, { fetchImpl });
  const rows = costRows(ofServices(records, env.CLICKHOUSE_CLOUD_SERVICES));
  const hourFrom = dayOf(now - (hourDays - 1) * DAY_MS);
  const hours = hourRows(rows.filter((r) => r.day >= hourFrom), now);
  const read = async (table, since) => {
    const { results } = await env.DB.prepare(`SELECT day, ${table === 'cogs_hours' ? 'hour' : 'NULL AS hour'},
        metric, detail, quantity FROM ${table}
      WHERE day >= ? AND source = 'd1' AND service = ?`).bind(since, SERVICE).all();
    return (results || []).map((r) => ({ ...r, hour: r.hour ?? undefined }));
  };
  const [hadDays, hadHours] = await Promise.all([read('cogs_usage', from), read('cogs_hours', hourFrom)]);
  const written = { days: 0, hours: 0 };
  for (const day of changedDays(hadDays, rows)) {
    // eslint-disable-next-line no-await-in-loop
    await replace('cogs_usage', day, rows.filter((r) => r.day === day));
    written.days += 1;
  }
  for (const day of changedDays(hadHours, hours)) {
    // eslint-disable-next-line no-await-in-loop
    await replace('cogs_hours', day, hours.filter((r) => r.day === day));
    written.hours += 1;
  }
  return written;
}
