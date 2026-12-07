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

import { alertBots, alertRoot, kindOf } from './alertbots.js';
import { exportEnabled, SWEEP_JOB } from './clickhouse.js';
import { overloaded } from './d1batch.js';
import { snapshotKey } from './filecache.js';
import { ensureChannelKnowledgeBases } from './kb.js';
import { loadRules, toChannel } from './lookup.js';
import { segment } from './raw.js';
import { classify } from './rules.js';
import { notifyRoom } from './notify.js';
import { teamsOf } from './shares.js';
import { folders, withFolder, withoutFolders } from './threads.js';

/**
 * Re-filing channels after a rule change, or a change of what the rules read of a channel (a
 * rename: `followChange`). A channel's org and team are part of its pile-2
 * paths and of its thread rows, so when the rules classify a channel differently, its
 * thread folders move from `channels/<old org>/<old team>/…` to the new ones and its thread
 * rows follow. Without this, a rule change needs a full replay (scripts/replay.mjs --clear).
 *
 * `plan` compares every known channel's classification under some rules with what its
 * threads say now; `enqueueMoves` hands the differences to the NORMALIZE queue as `refile`
 * jobs, which `refile` carries out a few hundred files at a time.
 */

const MAX_OBJECTS = 300;
const MAX_THREADS_PER_JOB = 400;
/** How long the jobs of a renamed channel wait: its row is written after they are queued. */
const CHANGE_DELAY_SECONDS = 30;
/** How long a job holds a channel's lease at most: as long as a queue consumer can run. */
const LEASE_MS = 15 * 60 * 1000;
/** How long a job waits for another one's lease before it tries again. */
const LEASE_WAIT_SECONDS = 30;

const channelKey = (c) => `${c.source}:${c.tenant}:${c.channel_id}`;
/** Whether two classifications file a channel alike: org, team and kind. */
const sameFiling = (a, b) => a.org === b.org && a.team === b.team && a.kind === b.kind;

/** The folder of a thread under another org and team: the first two segments change. */
export function movedFolder(folder, org, team) {
  const parts = String(folder).split('/');
  if (parts[0] !== 'channels' || parts.length < 5) {
    return null;
  }
  parts[1] = segment(org);
  parts[2] = segment(team);
  return parts.join('/');
}

/** Where a channel's threads are filed (`{ org, team, kind, threads }`), alert bots' or not. */
function filedAs(rows) {
  const by = new Map();
  for (const f of rows) {
    const k = `${f.org}\u0000${f.team}\u0000${f.kind}`;
    const was = by.get(k);
    by.set(k, {
      org: f.org, team: f.team, kind: f.kind, threads: (was ? was.threads : 0) + f.threads,
    });
  }
  return [...by.values()];
}

/**
 * What changes for each channel under `rules`: `{ channel, from: [{ org, team, kind,
 * threads }], to: { org, team, kind } }` for every channel whose threads are filed
 * differently. Channels without threads are left out; nothing of theirs is filed yet.
 * `only` (`{ source, tenant, channelId, channel? }`) plans that one channel, classified as
 * `channel` (as `toChannel` gives it) when given, not as its row says.
 *
 * With `since` (the rules before a change to `rules`), only the channels the change files
 * elsewhere than those did, and the one it `named` (a channel id: a manual assignment saved
 * again files it anew). A channel whose threads still wait for an earlier change's job is that
 * job's: a change of other channels queued it again with each, and a burst of changes, all of
 * them (src/admin.js `applyRules`).
 */
export async function plan(env, rules, only = null, { since = null, named = null } = {}) {
  const where = only ? ' WHERE source = ?1 AND tenant = ?2 AND channel_id = ?3' : '';
  const args = only ? [only.source, only.tenant, String(only.channelId)] : [];
  const { results: channels } = await env.DB.prepare(`SELECT * FROM channels${where}`)
    .bind(...args).all();
  // A thread an alert bot started is an alert where the channel is a conversation
  // (src/alertbots.js): it is filed as the rules say when its kind is that.
  const bots = [...await alertBots(env)];
  const alert = bots.length ? alertRoot('t', `?${args.length + 1}`) : '0';
  const { results: filed } = await env.DB.prepare(`SELECT source, tenant, channel_id, org, team,
      kind, ${alert} AS alert, COUNT(*) AS threads, MAX(channel_name) AS channel_name
    FROM threads t${where}
    GROUP BY source, tenant, channel_id, org, team, kind, alert`)
    .bind(...args, ...(bots.length ? [JSON.stringify(bots)] : [])).all();
  const byChannel = new Map();
  for (const f of filed || []) {
    const list = byChannel.get(channelKey(f)) || [];
    list.push(f);
    byChannel.set(channelKey(f), list);
  }
  const moves = [];
  for (const c of channels || []) {
    const now = byChannel.get(channelKey(c));
    const channel = (only && only.channel) || toChannel(c, c.source, c.channel_id);
    const to = now && classify(rules, channel);
    const changed = to && (!since || c.channel_id === named
      || !sameFiling(classify(since, channel), to));
    if (changed) {
      const differs = now.some((f) => f.org !== to.org || f.team !== to.team
        || f.kind !== kindOf(to.kind, f.alert));
      if (differs) {
        moves.push({
          channel: {
            source: c.source,
            tenant: c.tenant,
            channelId: c.channel_id,
            name: c.name || now[0].channel_name,
            groupName: c.group_name || null,
          },
          from: filedAs(now),
          to: { org: to.org, team: to.team, kind: to.kind },
        });
      }
    }
  }
  return moves.sort((a, b) => String(a.channel.name).localeCompare(String(b.channel.name)));
}

/**
 * Queues one `refile` job per channel (and per few hundred threads). `options` go with each
 * (`delaySeconds`), and so does `was` (see `refile`).
 */
export async function enqueueMoves(env, moves, options = undefined, was = undefined) {
  if (!env.NORMALIZE) {
    return 0;
  }
  let jobs = 0;
  for (const m of moves) {
    const { channel } = m;
    // eslint-disable-next-line no-await-in-loop
    const { results } = await env.DB.prepare(`SELECT thread, path FROM threads
      WHERE source = ? AND tenant = ? AND channel_id = ?`)
      .bind(channel.source, channel.tenant, channel.channelId).all();
    const all = (results || []).map((r) => [r.thread, r.path]);
    for (let i = 0; i < all.length; i += MAX_THREADS_PER_JOB) {
      // eslint-disable-next-line no-await-in-loop
      await env.NORMALIZE.send({
        refile: {
          source: channel.source,
          tenant: channel.tenant,
          channelId: channel.channelId,
          threads: all.slice(i, i + MAX_THREADS_PER_JOB),
          ...(was ? { was } : {}),
        },
      }, options);
      jobs += 1;
    }
  }
  return jobs;
}

/**
 * After a channel's metadata changed (src/lookup.js: a rename, by event or found by a lookup,
 * another Teams team name, other Slack Connect teams), files its threads where the rules say
 * now, as a rule change does: the same `refile` jobs. `before` and `after` are the channel as
 * `toChannel` gives it. Nothing is queued unless the rules classify it differently than before
 * (org, team or kind), nor for threads filed there already (`plan`). A manual assignment is a
 * rule, so it still wins; the teams the channel is shared with (`channel_teams`) go with the
 * channel, not with where it is filed, and stay. Call it before the channel's row is written
 * (the row is the guard: a retry after a failure here finds the change again) and before the
 * message that came with the change is filed (the jobs carry where each thread was, which that
 * message may move). Returns the number of jobs queued.
 */
export async function followChange(env, { tenant }, { before, after }, rules) {
  if (!before || !after) {
    return 0;
  }
  const was = classify(rules, before);
  const now = classify(rules, after);
  if (was.org === now.org && was.team === now.team && was.kind === now.kind) {
    return 0;
  }
  const moves = await plan(env, rules, {
    source: after.source, tenant, channelId: after.channelId, channel: after,
  });
  // The job classifies the channel by its row, written right after this: a little later.
  const jobs = await enqueueMoves(env, moves, { delaySeconds: CHANGE_DELAY_SECONDS }, {
    org: was.org, team: was.team, kind: was.kind,
  });
  console.log(JSON.stringify({
    route: 'normalize', refile: 'channel changed', source: after.source, moves: moves.length, jobs,
  }));
  return jobs;
}

/**
 * After a message was filed (`processKey`, src/normalizer.js) under `cls` in `folder`, its thread's
 * row said `before`, and its `refile_from` named `strays` (read in the batch that wrote it,
 * src/threads.js): the thread is queued to move, from all those folders, as a `refile` job moves
 * it, when
 *  - the row said another folder: the thread's earlier files are still there, and a message filed
 *    with rules from before a change that a job has carried out since points the row back where
 *    they were (a change undone since leaves nothing else to find them), or
 *  - the rules, or the channel's row, file the channel elsewhere now: the message was classified
 *    with rules its batch read before a change, and filed after the change's plan or job read the
 *    thread's row (or before it had one), or
 *  - `refile_from` names a folder: a message (this one, delivered again) or a job went away before
 *    it queued or finished that move. The job takes away from `refile_from` what it moved.
 * When that check fails (D1 overloaded during its reads, or anything else), the thread is queued
 * all the same, from both folders: a retry of the message would find its own row and no longer
 * know where the thread was. The job reads the rules itself and moves only what differs. Only when
 * that send fails too is the check's error thrown, and the message delivered again.
 * Returns the rules as they are now, for the rest of the batch, or null when the check failed.
 * docs/models/Refile.tla.
 */
export async function followMessage(env, {
  source, tenant, channelId, thread,
}, {
  cls, folder, before, strays = [],
}) {
  const threads = [...new Set([before, folder, ...strays])].filter(Boolean).map((f) => [thread, f]);
  const queue = async () => {
    if (env.NORMALIZE) {
      await env.NORMALIZE.send({
        refile: {
          source, tenant, channelId, threads,
        },
      });
    }
  };
  let rules;
  let now;
  try {
    rules = await loadRules(env);
    const row = await env.DB.prepare('SELECT * FROM channels WHERE source = ? AND tenant = ? AND channel_id = ?')
      .bind(source, tenant, channelId).first();
    now = row ? classify(rules, toChannel(row, source, channelId)) : cls;
  } catch (e) {
    await queue().catch(() => {
      throw e;
    });
    console.warn(JSON.stringify({
      route: 'normalize', refile: 'check failed, thread queued', thread, error: e.message,
    }));
    return null;
  }
  if ((Boolean(before) && before !== folder) || !sameFiling(now, cls) || strays.length) {
    await queue();
  }
  return rules;
}

/**
 * Moves every object below `from` to the same name below `to`; at most `budget`. Each page
 * is listed from the start again: the objects of the previous page are gone by then.
 */
async function moveFolder(bucket, from, to, budget) {
  let moved = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const page = await bucket.list({ prefix: from, limit: Math.min(100, budget - moved) });
    for (const o of page.objects) {
      const target = `${to}${o.key.slice(from.length)}`;
      // A message that arrived after the rule change is already at the new place, and it is
      // the newer version: keep it.
      // eslint-disable-next-line no-await-in-loop
      if (!(await bucket.head(target))) {
        // eslint-disable-next-line no-await-in-loop
        const obj = await bucket.get(o.key);
        if (obj) {
          // eslint-disable-next-line no-await-in-loop
          await bucket.put(target, await obj.text(), {
            httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata,
          });
        }
      }
      // eslint-disable-next-line no-await-in-loop
      await bucket.delete(o.key);
      moved += 1;
    }
    if (!page.truncated || !page.objects.length) {
      // The folder's snapshot (src/filecache.js) names files that are gone: the new place
      // gets its own on its first read.
      // eslint-disable-next-line no-await-in-loop
      await bucket.delete(snapshotKey(from));
      return { moved, done: true };
    }
    if (moved >= budget) {
      return { moved, done: false };
    }
  }
}

/**
 * What a re-filed thread has to do again, written before its row moves: a retry goes by the row,
 * so whatever follows it must already be on record. The message and thread vectors (CONTENT) and
 * the full-text items (SEARCH) carry the team a thread was filed under, and search asks for a
 * team's: those of a re-filed thread are made again, under the new one (an item's hash has the
 * team in it, so it is uploaded again). A thread that is no longer a channel thread (`kind`, now
 * an alert or ignored) loses them: its hashes and item ids stay, so the job knows which to take
 * away. Its row in klickhaus carries the team, org and kind too (src/clickhouse.js), and a thread
 * re-filed as `ignore` is exported as tombstones. The cron's sweeps go by these columns, so the
 * jobs below only make it sooner.
 */
async function clearDerived(env, thread, kind) {
  if (kind === 'channel' && (env.CONTENT || env.SEARCH)) {
    await env.DB.prepare('UPDATE messages SET embedded = NULL WHERE thread = ?').bind(thread).run();
    await env.DB.prepare(`UPDATE threads SET embedded = NULL, vectorized_through = NULL,
      indexed_through = NULL WHERE thread = ?`).bind(thread).run();
  }
  if (exportEnabled(env)) {
    await env.DB.prepare('UPDATE threads SET exported_through = NULL WHERE thread = ?')
      .bind(thread).run();
  }
}

async function revectorize(env, threads) {
  if (!threads.length || !(env.CONTENT || env.SEARCH) || !env.NORMALIZE.sendBatch) {
    return;
  }
  for (let i = 0; i < threads.length; i += 100) {
    // eslint-disable-next-line no-await-in-loop
    await env.NORMALIZE.sendBatch(threads.slice(i, i + 100)
      .map((t) => ({ body: { vectorize: t } })));
  }
}

async function reexport(env, threads) {
  if (!threads.length || !exportEnabled(env) || !env.NORMALIZE.sendBatch) {
    return;
  }
  const jobs = [];
  for (let i = 0; i < threads.length; i += SWEEP_JOB) {
    jobs.push({ body: { export: threads.slice(i, i + SWEEP_JOB) } });
  }
  for (let i = 0; i < jobs.length; i += 100) {
    // eslint-disable-next-line no-await-in-loop
    await env.NORMALIZE.sendBatch(jobs.slice(i, i + 100));
  }
}

/**
 * A job of a channel D1 does not know moves nothing, and nor will the next: its threads'
 * `refile_from` loses the folders it names, or every message of theirs queues it again.
 */
async function forget(env, job) {
  const listed = [...new Set((job.threads || []).map(([, f]) => f).filter(Boolean))];
  if (listed.length) {
    await env.DB.prepare(`UPDATE threads SET refile_from = ${withoutFolders('refile_from', '?4')}
      WHERE source = ?1 AND tenant = ?2 AND channel_id = ?3 AND refile_from IS NOT NULL`)
      .bind(job.source, job.tenant, job.channelId, JSON.stringify(listed)).run();
  }
}

/** How the rules file the channel of `job` now, by its row. Null for one D1 does not know. */
async function classified(env, job) {
  const row = await env.DB.prepare('SELECT * FROM channels WHERE source = ? AND tenant = ? AND channel_id = ?')
    .bind(job.source, job.tenant, job.channelId).first();
  return row && classify(await loadRules(env), toChannel(row, job.source, job.channelId));
}

/**
 * `refile`, holding the channel's lease; `left` are the threads it did not get to, and those to
 * move again. A retry is the job as it was queued, which knows where the threads were, not where
 * this one put them: rules changed by then file them elsewhere, from the folders the job names.
 * So before it moves a thread's files, the folder it moves them to goes into the thread's
 * `refile_from`, which every job moves from too, and which loses what it moved once the row names
 * where they are (src/threads.js: a message whose isolate went away leaves its earlier folder
 * there). What it moved and has not written in a row yet also goes into `left`, or, when it
 * throws, into a job of its own. docs/models/Refile.tla.
 */
async function refileLeased(env, job) {
  const cls = await classified(env, job);
  if (!cls) {
    await forget(env, job);
    return { result: 'skip', reason: 'unknown channel' };
  }
  await ensureChannelKnowledgeBases(env, cls);
  // Each thread's kind: the channel's, or an alert where an alert bot started it.
  const bots = [...await alertBots(env)];
  const { results: current } = await env.DB.prepare(`SELECT thread, path, refile_from, org, team,
      kind, imported,
      (embedded IS NOT NULL OR vectorized_through IS NOT NULL OR indexed_through IS NOT NULL)
        AS derived,
      ${bots.length ? alertRoot('t', '?4') : '0'} AS alert FROM threads t
    WHERE source = ?1 AND tenant = ?2 AND channel_id = ?3`)
    .bind(job.source, job.tenant, job.channelId, ...(bots.length ? [JSON.stringify(bots)] : []))
    .all();
  const rowOf = new Map((current || []).map((r) => [r.thread, r]));
  const pathOf = new Map((current || []).map((r) => [r.thread, r.path]));
  // Where else its files may be: a job or a message gone half way left them there (src/threads.js).
  const straysOf = new Map((current || []).map((r) => [r.thread, folders(r.refile_from)]));
  const refiled = [];
  const fromTeams = new Set();
  let budget = MAX_OBJECTS;
  let threads = 0;
  let objects = 0;
  const left = [];
  // The threads whose rows it wrote, and where.
  const done = [];
  // The thread it is moving, and where to, until its row says so.
  let moving = null;
  try {
    for (const [thread, queued] of job.threads || []) {
      const folder = pathOf.get(thread) || queued;
      if (budget <= 0) {
        left.push([thread, queued || folder]);
        // eslint-disable-next-line no-continue
        continue;
      }
      const to = movedFolder(folder, cls.org, cls.team);
      // A message filed after the job was queued, already where the rules say now, points the
      // row there (src/threads.js), but the thread's earlier files are still where the job found
      // them: both folders are moved.
      const from = [...new Set([queued, folder, ...(straysOf.get(thread) || [])])]
        .filter((f) => f && to && f !== to);
      moving = to ? [thread, to] : null;
      if (from.length && rowOf.has(thread)) {
        // On record before a file moves: a retry of this job goes by what it was queued with and
        // the row, which name where the files were, not where this one puts them.
        // eslint-disable-next-line no-await-in-loop
        await env.DB.prepare(`UPDATE threads SET refile_from = ${withFolder('refile_from', '?1')}
          WHERE thread = ?2`).bind(to, thread).run();
      }
      let stuck = null;
      let filedElsewhere = false;
      for (const f of from) {
        if (budget <= 0) {
          stuck = f;
          break;
        }
        // eslint-disable-next-line no-await-in-loop
        const r = await moveFolder(env.CHANNELS, f, to, budget);
        budget -= r.moved;
        objects += r.moved;
        if (r.moved) {
          filedElsewhere = true;
          fromTeams.add(String(f).split('/')[2]);
        }
        if (!r.done) {
          stuck = f;
          break;
        }
      }
      if (!stuck) {
        const was = rowOf.get(thread);
        const kind = kindOf(cls.kind, was && was.alert);
        const differs = (w, k = w.kind) => w.team !== cls.team || w.org !== cls.org || k !== kind;
        const moved = was && (filedElsewhere || differs(was)
          || (job.was && differs(job.was, kindOf(job.was.kind, was.alert))));
        if (moved) {
          // eslint-disable-next-line no-await-in-loop
          await clearDerived(env, thread, kind);
        }
        // Its row names where the files are now: `refile_from` loses every folder it read, moved
        // from or with nothing to move (a folder no channel's, where `to` is null), and `to`.
        const moves = JSON.stringify([...new Set([queued, folder, ...(straysOf.get(thread) || []),
          to])].filter(Boolean));
        // eslint-disable-next-line no-await-in-loop
        await env.DB.prepare(`UPDATE threads SET org = ?1, team = ?2, kind = ?3, path = ?4,
          refile_from = ${withoutFolders('threads.refile_from', '?5')} WHERE thread = ?6`)
          .bind(cls.org, cls.team, kind, to || folder, moves, thread).run();
        done.push([thread, to || folder]);
        threads += 1;
        if (moved) {
          refiled.push(thread);
          fromTeams.add(was.team);
          if (job.was) {
            fromTeams.add(job.was.team);
          }
        }
      } else {
        // Some of its files may be at `to` already, with its row still saying where they were.
        left.push([thread, stuck], ...(to ? [[thread, to]] : []));
      }
      moving = null;
    }
    // Not the history import's threads (src/history.js), which get vectors once someone asks,
    // unless they had some (asked for, by replay.mjs): those are moved, or taken away, as any
    // thread's. The row was read before `clearDerived`, and the cron's sweep leaves imported
    // threads out.
    await revectorize(env, refiled.filter((t) => {
      const was = rowOf.get(t);
      return !was || !Number(was.imported) || Number(was.derived);
    }));
    await reexport(env, refiled);
    // Open inboxes of the teams it left and the teams it is in now show it where it is now: an
    // inbox loaded before the move keeps the old org (or team) otherwise, until something else
    // reloads it.
    if (refiled.length && env.ROOMS) {
      const rooms = await teamsOf(env, {
        source: job.source, channel_id: job.channelId, team: cls.team,
      });
      await notifyRoom(env, [...fromTeams, ...rooms], {
        type: 'thread', thread: refiled[0], moved: refiled,
      });
    }
    // The rules (or the row) changed while it moved the channel: a change saved after it read
    // them, and planned before it wrote the rows, found nothing to move (a change undone at
    // once). Every thread it filed goes again, from where it is now.
    const now = await classified(env, job);
    if (now && !sameFiling(now, cls)) {
      left.push(...done);
    }
  } catch (e) {
    const unwritten = [...left, ...(moving ? [moving] : [])];
    if (unwritten.length && env.NORMALIZE) {
      await env.NORMALIZE.send({ refile: { ...job, threads: unwritten } }).catch(() => {});
    }
    throw e;
  }
  return {
    result: 'refiled', org: cls.org, team: cls.team, kind: cls.kind, threads, objects, left,
  };
}

/**
 * Queue job `{ refile: { source, tenant, channelId, threads: [[thread, folder]], was?, lease? } }`:
 * files the channel's threads where the rules say now. `was` (`{ org, team, kind }`, from
 * `followChange`) is how the channel was classified before it changed: a thread whose row a
 * newer message already filed anew (src/threads.js) is still re-filed from there, with its
 * vectors, search items and export, which carry the old team, org or kind. Runs again for the
 * threads it did not get to, so a large channel moves in several jobs.
 *
 * Each thread's folder is read from D1: several rule changes in a row queue several jobs for a
 * channel, and an earlier one may have moved the folder since this job was queued. The folder
 * in the job is moved too: a message filed since then, at the new place, moved the row but not
 * the files before it. For a thread D1 no longer has, it is the only one.
 *
 * One job at a time moves a channel (`channels.refile_by`, `refile_until`): two at once, each
 * with the rules as they were when it started, wrote their own team into the rows while the other
 * moved the files, and left rows pointing at folders whose files were elsewhere. A job that finds
 * the lease taken goes back to the queue and runs later, with the rules as they are then, so the
 * last rule change is the one that files the channel.
 *
 * A lease D1 does not take back (overloaded, as whatever made the job throw) is handed to the job
 * that comes next (`lease`: its token, in a queue send, which needs no D1): it takes it over at
 * once, and the channel's other jobs do not wait the 15 minutes out. Only when the queue refuses
 * that send too, or the isolate goes away, does the lease run out.
 */
export async function refile(env, job) {
  const { lease: handed = null, ...queued } = job;
  const where = 'source = ? AND tenant = ? AND channel_id = ?';
  const at = [queued.source, queued.tenant, queued.channelId];
  const token = crypto.randomUUID();
  const now = Date.now();
  const took = await env.DB.prepare(`UPDATE channels SET refile_by = ?, refile_until = ?
    WHERE ${where} AND (refile_until IS NULL OR refile_until < ? OR refile_by = ?)`)
    .bind(token, new Date(now + LEASE_MS).toISOString(), ...at, new Date(now).toISOString(), handed)
    .run();
  if (!took.meta || !took.meta.changes) {
    const known = await env.DB.prepare(`SELECT 1 FROM channels WHERE ${where}`).bind(...at).first();
    if (!known) {
      await forget(env, queued);
      return { result: 'skip', reason: 'unknown channel' };
    }
    // A lease handed to it is gone (it ran out, and another job holds the channel now): the job
    // waits as any other.
    await env.NORMALIZE.send({ refile: queued }, { delaySeconds: LEASE_WAIT_SECONDS });
    return { result: 'waiting', reason: 'another job is moving the channel' };
  }
  const release = () => env.DB.prepare(`UPDATE channels SET refile_by = NULL, refile_until = NULL
    WHERE ${where} AND refile_by = ?`).bind(...at, token).run();
  // The job of `threads` holds the lease after this one (it may hold none). Throws when the queue
  // refuses it: the job is delivered again, and the lease runs out.
  const handOver = (threads) => env.NORMALIZE.send({
    refile: { ...queued, threads, lease: token },
  }, { delaySeconds: LEASE_WAIT_SECONDS });
  let r;
  try {
    r = (queued.threads || []).length ? await refileLeased(env, queued)
      : { result: 'refiled', threads: 0, objects: 0 };
  } catch (e) {
    try {
      await release();
    } catch (stuck) {
      // The job again, as the queue would deliver it, with the lease.
      await handOver(queued.threads).catch(() => {
        throw e;
      });
      console.error(JSON.stringify({
        route: 'normalize', refile: 'lease handed over', error: e.message, release: stuck.message,
      }));
      return { result: 'handed over', error: e.message, overloaded: overloaded(e) };
    }
    throw e;
  }
  const { left = [], ...result } = r;
  try {
    await release();
  } catch (stuck) {
    // What it left goes with the lease, as a job of its own would (none: it only gives it back).
    await handOver(left);
    return {
      ...result, left: left.length, handed: true, overloaded: overloaded(stuck),
    };
  }
  // The rest after the lease is given back: it may start at once.
  if (left.length) {
    await env.NORMALIZE.send({ refile: { ...queued, threads: left } });
  }
  return { ...result, left: left.length };
}
