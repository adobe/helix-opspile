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
 * build, and the fingerprints of the functions each was compared with.
 *
 *   npm run models                 checks every model, as `npm test` does (test/models.test.js)
 *   npm run models -- Watch        checks one
 *   npm run models -- --stamp Watch
 *                                  writes the fingerprints of the functions Watch names as they
 *                                  are now: only once the model was compared with them again
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import { check, init } from 'everystate';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DIR = join(ROOT, 'docs/models');

/** A line of a model's `Code:` block: a file, a function in it, its fingerprint (8 hex). */
const CODE_LINE = /^[ \t]*((?:src|ui|scripts|portal)\/\S+\.m?js)[ \t]+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)[ \t]+([0-9a-f]{8}|-{8})[ \t]*$/gm;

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

/**
 * The fingerprint of function `name` in `file` (relative to the repository): its tokens, so that
 * a change of comments or layout leaves it, and any change of code changes it.
 */
export function fingerprint(file, name) {
  const source = readFileSync(join(ROOT, file), 'utf8');
  const node = findFunction(source, name);
  if (!node) {
    return null;
  }
  const text = source.slice(node.start, node.end);
  const hash = createHash('sha256');
  for (const t of acorn.tokenizer(text, { ecmaVersion: 'latest', sourceType: 'module' })) {
    hash.update(text.slice(t.start, t.end)).update('\u0001');
  }
  return hash.digest('hex').slice(0, 8);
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
    return {
      name, file: f, source, code, configs,
    };
  });
}

let ready;
/** Checks configuration `config` of `model`: everystate's result. */
export async function run(model, config) {
  ready = ready || init();
  await ready;
  const modules = {};
  for (const f of readdirSync(DIR).filter((x) => x.endsWith('.tla'))) {
    modules[f.slice(0, -4)] = readFileSync(join(DIR, f), 'utf8');
  }
  return check({ root: model.name, modules, config: config.text }).result;
}

/** Writes the fingerprints of the functions `model` names, as they are now. */
export function stamp(model) {
  let { source } = model;
  for (const c of model.code) {
    const now = fingerprint(c.file, c.fn);
    if (!now) {
      throw new Error(`${c.fn} is no top-level function of ${c.file}`);
    }
    source = source.replace(new RegExp(`^([ \\t]*${c.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]+${c.fn.replace('.', '\\.')}[ \\t]+)(?:[0-9a-f]{8}|-{8})`, 'm'), `$1${now}`);
  }
  writeFileSync(join(DIR, model.file), source);
}

async function main(args) {
  const stamping = args.includes('--stamp');
  const names = args.filter((a) => !a.startsWith('--'));
  const all = models().filter((m) => !names.length || names.includes(m.name));
  if (names.length && all.length !== names.length) {
    throw new Error(`no such model: ${names.filter((n) => !all.some((m) => m.name === n)).join(', ')}`);
  }
  let bad = 0;
  for (const m of all) {
    if (stamping) {
      stamp(m);
      console.log(`${m.file}: stamped ${m.code.map((c) => c.fn).join(', ')}`);
    }
    for (const c of m.configs) {
      const t = Date.now();
      // eslint-disable-next-line no-await-in-loop
      const r = await run(m, c);
      const ok = c.broken ? !['ok', 'error', 'init-error', 'assumption', 'incomplete'].includes(r.status) : r.status === 'ok';
      bad += ok ? 0 : 1;
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${relative(ROOT, join(DIR, c.file))}: ${r.status}${r.name ? ` ${r.name}` : ''}, ${r.distinct} states, ${Date.now() - t} ms${c.broken ? ' (must fail)' : ''}`);
    }
  }
  process.exitCode = bad ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
