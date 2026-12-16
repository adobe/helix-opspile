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

/**
 * The TLA+ models of docs/models (docs/models/README.md), checked with everystate's WebAssembly
 * build, and the fingerprints of the functions (and workflow jobs) each was compared with.
 *
 *   npm run models                 checks every model, as `npm test` does (test/models.test.js)
 *   npm run models -- Watch        checks one
 *   npm run models -- --list       lists them, with the first line of each one's header
 *   npm run models -- --stamp Watch
 *                                  writes the fingerprints of the functions Watch names as they
 *                                  are now: only once the model was compared with them again
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import { parse as parseYaml } from 'yaml';

/** The repository; OPSPILE_MODELS_ROOT for another (test/models.test.js stamps a copy). */
export const ROOT = process.env.OPSPILE_MODELS_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
export const DIR = join(ROOT, 'docs/models');
/**
 * How long one configuration may take in `npm test` (the WebAssembly build, on a CI runner, about
 * half as fast as a laptop): a model that needs more is bounded too loosely for every push. Bigger
 * bounds are for `npx everystate -workers auto` by hand. It is the CPU time of the check's
 * thread, not the time on the clock: on a machine busy with the tests' other files (or anything
 * else), a check gets a part of a core, and its time on the clock says more of the machine than
 * of the model.
 */
export const LIMIT_MS = 15_000;
/**
 * Time on the clock after which a check is ended all the same, CPU time or not: only so that a
 * worker that does not finish cannot hold the run. Far over LIMIT_MS, so that it is never what a
 * busy machine runs into first.
 */
export const WALL_MS = 20 * LIMIT_MS;
/** How often the CPU time of a check is read while it runs. */
const POLL_MS = 250;
/** Configurations checked at once, each in a worker thread of its own. */
export const AT_ONCE = Math.max(1, Math.min(8, availableParallelism() - 1));

/**
 * A line of a model's `Code:` block: a file, a function in it, its fingerprint (8 hex). The file
 * may be a workflow of .github/workflows, and the function one of its jobs, by its id.
 */
const CODE_LINE = /^[ \t]*((?:src|ui|scripts|portal)\/\S+\.m?js|\.github\/workflows\/\S+\.ya?ml)[ \t]+([A-Za-z_$][\w$-]*(?:\.[A-Za-z_$][\w$]*)?)[ \t]+([0-9a-f]{8}|-{8})[ \t]*$/gm;

/** Whether `file` is a workflow, whose "functions" are its jobs. */
const isWorkflow = (file) => /\.ya?ml$/.test(file);

/**
 * The job `name` of the workflow `source`, as parsed (its comments and layout are not in it),
 * without the `env` of the job and of its steps: that hands the bindings to the deploy (README,
 * "Bindings"), and a new binding changes neither what the steps do nor their order.
 */
function findJob(source, name) {
  const job = parseYaml(source)?.jobs?.[name];
  if (!job || typeof job !== 'object') {
    return null;
  }
  const withoutEnv = (x) => Object.fromEntries(Object.entries(x).filter(([key]) => key !== 'env'));
  const out = withoutEnv(job);
  if (Array.isArray(out.steps)) {
    out.steps = out.steps.map(withoutEnv);
  }
  return out;
}

/** The top-level function (or `Class.method`) `name` of the module `source`, as its AST node. */
function findFunction(source, name) {
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const [outer, method] = name.split('.');
  for (const top of ast.body) {
    const node = top.type.startsWith('Export') && top.declaration ? top.declaration : top;
    if (node.type === 'FunctionDeclaration' && node.id.name === outer && !method) {
      return node;
    }
    if (node.type === 'VariableDeclaration') {
      const d = node.declarations.find((x) => x.id.name === outer);
      if (d && !method) {
        return d;
      }
    }
    if (node.type === 'ClassDeclaration' && node.id.name === outer && method) {
      return node.body.body.find((m) => m.key && m.key.name === method) || null;
    }
  }
  return null;
}

/** The fingerprint of function (or job) `name` of `source`, the text of `file`. */
export function fingerprintOf(file, source, name) {
  const hash = createHash('sha256');
  if (isWorkflow(file)) {
    const job = findJob(source, name);
    return job ? hash.update(JSON.stringify(job)).digest('hex').slice(0, 8) : null;
  }
  const node = findFunction(source, name);
  if (!node) {
    return null;
  }
  const text = source.slice(node.start, node.end);
  for (const t of acorn.tokenizer(text, { ecmaVersion: 'latest', sourceType: 'module' })) {
    hash.update(text.slice(t.start, t.end)).update('\u0001');
  }
  return hash.digest('hex').slice(0, 8);
}

/**
 * The fingerprint of function `name` in `file` (relative to the repository): its tokens, so that
 * a change of comments or layout leaves it, and any change of code changes it. Of a workflow's
 * job, the job without its `env` (findJob).
 */
export function fingerprint(file, name) {
  return fingerprintOf(file, readFileSync(join(ROOT, file), 'utf8'), name);
}

/** Every model: its module name, source, the functions it names and its configurations. */
export function models() {
  const files = readdirSync(DIR);
  const names = files.filter((f) => f.endsWith('.tla')).map((f) => f.slice(0, -4));
  // A configuration is the model's whose name is the longest that starts it: `WatchBroken.cfg`
  // is Watch's, `WatchGithub.cfg` WatchGithub's where that model is.
  const owner = (stem) => names.filter((n) => stem === n || (stem.startsWith(n)
    && /^[A-Z]/.test(stem.slice(n.length)))).sort((a, b) => b.length - a.length)[0];
  return names.sort().map((name) => {
    const f = `${name}.tla`;
    const source = readFileSync(join(DIR, f), 'utf8');
    const head = source.slice(0, source.indexOf('*)') + 2);
    const code = [...head.matchAll(CODE_LINE)].map(([, file, fn, hash]) => ({ file, fn, hash }));
    const configs = files.filter((c) => c.endsWith('.cfg') && owner(c.slice(0, -4)) === name)
      .sort().map((c) => ({
        file: c,
        broken: c.slice(name.length).startsWith('Broken'),
        text: readFileSync(join(DIR, c), 'utf8'),
      }));
    // The header's first line, without the comment's opening: what the model is of.
    const summary = (head.match(/\(\*\s*([^\n]*)/) || [])[1] || '';
    return {
      name, file: f, source, code, configs, summary: summary.trim(),
    };
  });
}

/** The modules a check reads: every model of docs/models, by its module name. */
function modules() {
  const out = {};
  for (const f of readdirSync(DIR).filter((x) => x.endsWith('.tla'))) {
    out[f.slice(0, -4)] = readFileSync(join(DIR, f), 'utf8');
  }
  return out;
}

const WORKER = `
  import { parentPort, workerData } from 'node:worker_threads';
  const { check, init } = await import(workerData.url);
  await init();
  // process.threadCpuUsage is Node 23.9 on: without it, the result has no cpuMs.
  const before = process.threadCpuUsage?.();
  const { result } = check(workerData.input);
  const used = before && process.threadCpuUsage(before);
  parentPort.postMessage(used ? { ...result, cpuMs: Math.round((used.user + used.system) / 1000) } : result);`;

/**
 * Checks configuration `config` of `model` in a worker thread: everystate's result, with
 * `cpuMs`, the CPU time of the check; or `{ status: 'timeout' }` once the worker's thread used
 * `limit` ms of CPU time, with `cpuMs`, or once the clock's limit passed (`wall` ms, or `limit`
 * on a Node without worker.cpuUsage), with `wall`, that limit in ms. The worker is ended then.
 */
export function run(model, config, { limit = LIMIT_MS, wall = WALL_MS } = {}) {
  const input = { root: model.name, modules: modules(), config: config.text };
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, {
      eval: true,
      type: 'module',
      workerData: { url: import.meta.resolve('everystate'), input },
      // WebAssembly recursion runs on the engine's stack (everystate's checkAsync does the same).
      resourceLimits: { stackSizeMb: 256 },
    });
    // The whole thread's CPU time, its start too: never less than the check's. A Node without
    // worker.cpuUsage (before 24.6) has the clock only, and ends the check at `limit` on it.
    const cpu = typeof w.cpuUsage === 'function';
    const timers = [];
    let done = false;
    const end = (r, e) => {
      if (done) {
        return;
      }
      done = true;
      timers.forEach(clearTimeout);
      w.terminate();
      if (e) {
        reject(e);
      } else {
        resolve(r);
      }
    };
    if (cpu) {
      timers.push(setInterval(() => {
        w.cpuUsage().then(({ user, system }) => {
          const cpuMs = Math.round((user + system) / 1000);
          if (cpuMs > limit) {
            end({ status: 'timeout', distinct: null, cpuMs });
          }
        }, () => {});
      }, POLL_MS));
    }
    const clock = cpu ? wall : limit;
    timers.push(setTimeout(() => end({ status: 'timeout', distinct: null, wall: clock }), clock));
    w.once('message', (r) => end(r.cpuMs > limit ? { status: 'timeout', distinct: r.distinct, cpuMs: r.cpuMs } : r));
    w.once('error', (e) => end(null, e));
  });
}

/** What `npm test` says of configuration `file` whose check `r` (run) ended in a timeout. */
export const tooLong = (file, r) => `${file} took more than ${r.wall ? `${r.wall / 1000} s on the clock`
  : `${LIMIT_MS / 1000} s of CPU`}: bound it tighter for npm test, and check bigger bounds by hand `
  + '(docs/models/README.md)';

/** Runs `jobs` (functions returning promises), `n` at a time, in order of their results. */
export async function pool(jobs, n = AT_ONCE) {
  const out = new Array(jobs.length);
  let next = 0;
  const lane = async () => {
    while (next < jobs.length) {
      const i = next;
      next += 1;
      // eslint-disable-next-line no-await-in-loop
      out[i] = await jobs[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, lane));
  return out;
}

/** Writes the fingerprints of the functions `model` names, as they are now. */
export function stamp(model) {
  let { source } = model;
  const stamped = [];
  for (const c of model.code) {
    const now = fingerprint(c.file, c.fn);
    if (!now) {
      throw new Error(`${c.fn} is no top-level function (or job) of ${c.file}`);
    }
    source = source.replace(new RegExp(`^([ \\t]*${c.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]+${c.fn.replace('.', '\\.')}[ \\t]+)(?:[0-9a-f]{8}|-{8})`, 'm'), `$1${now}`);
    stamped.push({ ...c, hash: now });
  }
  writeFileSync(join(DIR, model.file), source);
  return stamped;
}

async function main(args) {
  if (args.includes('--list')) {
    for (const m of models()) {
      console.log(`${m.name.padEnd(16)} ${m.summary}`);
    }
    return;
  }
  const stamping = args.includes('--stamp');
  const names = args.filter((a) => !a.startsWith('--'));
  const all = models().filter((m) => !names.length || names.includes(m.name));
  if (names.length && all.length !== names.length) {
    throw new Error(`no such model: ${names.filter((n) => !all.some((m) => m.name === n)).join(', ')}`);
  }
  console.log(typeof Worker.prototype.cpuUsage === 'function'
    ? `limit: ${LIMIT_MS / 1000} s of CPU per configuration (Node ${process.versions.node})`
    : `limit: ${LIMIT_MS / 1000} s on the clock per configuration: Node ${process.versions.node} has no worker.cpuUsage`);
  const jobs = [];
  for (const m of all) {
    if (stamping) {
      // The fingerprints as written now: the check below compares against them.
      m.code = stamp(m);
      console.log(`${m.file}: stamped ${m.code.map((c) => c.fn).join(', ')}`);
    }
    for (const c of m.configs) {
      jobs.push(async () => {
        const t = Date.now();
        const r = await run(m, c);
        const ok = c.broken ? !['ok', 'timeout', 'error', 'init-error', 'assumption', 'incomplete'].includes(r.status) : r.status === 'ok';
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${relative(ROOT, join(DIR, c.file))}: ${r.status}${r.name ? ` ${r.name}` : ''}, ${r.distinct} states, ${r.cpuMs ?? '?'} ms CPU, ${Date.now() - t} ms${c.broken ? ' (must fail)' : ''}`);
        return ok;
      });
    }
  }
  let bad = (await pool(jobs)).filter((ok) => !ok).length;
  // What `npm test` checks besides (test/models.test.js): each model's code as it was compared
  // with it, and its configurations. CI's models job runs this alone.
  for (const m of all) {
    for (const c of m.code) {
      const now = fingerprint(c.file, c.fn);
      if (now !== c.hash) {
        console.log(`FAIL ${m.file}: ${c.fn} (${c.file}) changed since it was compared with the model; compare, then npm run models -- --stamp ${m.name}`);
        bad += 1;
      }
    }
  }
  process.exitCode = bad ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
