#!/usr/bin/env node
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
 * Writes src/ui-address.bundle.js: src/ui-address.js (the pages' addresses, src/address.js),
 * bundled for the browser, as a string that src/page.js puts into every page;
 * src/ui-markdown.bundle.js: src/ui-markdown.js and micromark, the same way, for the inbox;
 * src/ui-editor.bundle.js, src/ui-editor.js and CodeMirror, the knowledge-base editor's text
 * field, the same way;
 * src/ui-highlight.bundle.js, src/ui-highlight.js and @pierre/highlights as an ES module, which
 * the Worker serves at /inbox/highlight.js (with its hash, `etag`), for the inbox to import
 * with the first code block it shows; src/ui-fmc.bundle.js, src/ui-fmc.js and Graphviz
 * (@viz-js/viz) the same way, served at /inbox/fmc.js, which draws a customer's stack;
 * src/ui-three.bundle.js, src/ui-three.js and three.js, served at /inbox/three.js, which draws
 * the Topics page's map; src/ui-rum.bundle.js, src/ui-rum.js and @adobe/helix-rum-js, the pages'
 * real user monitoring, with the RUM enhancer it loads pinned to the version and hash of
 * @adobe/helix-rum-enhancer (`rumEnhancer`); and
 * src/ui-spectrum.bundle.js, Spectrum 2's design
 * tokens (@spectrum-css/tokens) by name, of which src/page.js puts those ui/spectrum*.css use
 * into the pages under /spectrum.
 *
 *   node scripts/ui-markdown.mjs
 *
 * The files are not committed: cloudflare.config.ts runs this on every cf deploy and cf dev,
 * and npm runs it before lint, test and ui:dev (`npm run build` by hand).
 */

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The RUM enhancer the pages load (src/ui-rum.js): the version of the
 * @adobe/helix-rum-enhancer devDependency, and the subresource integrity of its
 * `src/index.js`, which rum.hlx.page serves as npm has it. A new enhancer comes with a bump of
 * the devDependency.
 */
export async function rumEnhancer() {
  const dir = join(root, 'node_modules', '@adobe', 'helix-rum-enhancer');
  const { version } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const code = await readFile(join(dir, 'src', 'index.js'));
  return { version, integrity: `sha384-${createHash('sha384').update(code).digest('base64')}` };
}

/**
 * What is bundled: the source in src/, its global in the page (none for a module the Worker
 * serves on its own), and what it includes.
 */
export const BUNDLES = [{
  name: 'ui-address',
  global: 'Address',
  credits: 'The pages\' addresses, src/address.js; nothing else.',
}, {
  name: 'ui-markdown',
  global: 'Markdown',
  credits: `Includes micromark and its GFM extensions, (c) Titus Wormer, MIT License:
 * https://github.com/micromark/micromark`,
}, {
  name: 'ui-editor',
  global: 'Editor',
  credits: `Includes CodeMirror and Lezer, (c) Marijn Haverbeke and others, MIT License:
 * https://codemirror.net`,
}, {
  name: 'ui-highlight',
  credits: `Includes @pierre/highlights, (c) The Pierre Computer Company, Apache License 2.0:
 * https://diffs.com/highlights`,
}, {
  name: 'ui-fmc',
  credits: `Includes Graphviz, (c) AT&T and the Graphviz authors, Eclipse Public License 2.0:
 * https://graphviz.org, compiled to WebAssembly by @viz-js/viz, (c) Michael Daines, MIT
 * License: https://github.com/mdaines/viz-js`,
}, {
  name: 'ui-three',
  credits: `Includes three.js, (c) the three.js authors, MIT License:
 * https://threejs.org`,
}, {
  name: 'ui-rum',
  global: 'RUM',
  credits: `Includes @adobe/helix-rum-js, (c) Adobe, Apache License 2.0:
 * https://github.com/adobe/helix-rum-js`,
  define: async () => ({ RUM_ENHANCER: JSON.stringify(await rumEnhancer()) }),
}];

/** A bundle, as the module that src/page.js imports (the markdown renderer by default). */
export async function bundle({
  name, global, credits, define,
} = BUNDLES.find((b) => b.name === 'ui-markdown')) {
  const result = await build({
    entryPoints: [join(root, 'src', `${name}.js`)],
    bundle: true,
    format: global ? 'iife' : 'esm',
    globalName: global,
    minify: true,
    target: 'es2022',
    legalComments: 'none',
    define: define ? await define() : undefined,
    write: false,
    logLevel: 'silent',
  });
  // In an inline <script>, `</script` would end it.
  const code = result.outputFiles[0].text.trim().replace(/<\/(script)/gi, '<\\/$1');
  const etag = global ? ''
    : `export const etag = '"${createHash('sha256').update(code).digest('hex').slice(0, 16)}"';\n`;
  return `/*
 * Generated by scripts/ui-markdown.mjs from src/${name}.js; do not edit.
 *
 * ${credits}
 */
/* eslint-disable */
export default ${JSON.stringify(code)};
${etag}`;
}

/**
 * Spectrum 2's tokens, as @spectrum-css/tokens declares them on its classes: `global` (the
 * `.spectrum` class) and the color schemes (`light`, `dark`) and scales (`medium`, `large`)
 * on theirs, each `{ name: value }` without the leading `--`.
 */
export async function spectrumTokens() {
  const dir = join(root, 'node_modules', '@spectrum-css', 'tokens');
  const { version } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const sets = {};
  for (const set of ['global', 'light', 'dark', 'medium', 'large']) {
    // eslint-disable-next-line no-await-in-loop -- five small files
    const css = await readFile(join(dir, 'dist', 'css', `${set}-vars.css`), 'utf8');
    sets[set] = Object.fromEntries([...css.matchAll(/--(spectrum-[a-z0-9-]+):\s*([^;]+);/g)]
      .map(([, name, value]) => [name, value.trim()]));
  }
  return `/*
 * Generated by scripts/ui-markdown.mjs from @spectrum-css/tokens ${version}; do not edit.
 *
 * Spectrum 2's design tokens, (c) Adobe, Apache License 2.0:
 * https://github.com/adobe/spectrum-css/tree/main/tokens
 */
/* eslint-disable */
export default ${JSON.stringify(sets)};
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const b of BUNDLES) {
    const out = join(root, 'src', `${b.name}.bundle.js`);
    // eslint-disable-next-line no-await-in-loop -- a few small builds, one after the other
    const source = await bundle(b);
    // eslint-disable-next-line no-await-in-loop
    await writeFile(out, source);
    console.log(`wrote ${out} (${Math.round(source.length / 1024)} KB)`);
  }
  const out = join(root, 'src', 'ui-spectrum.bundle.js');
  const tokens = await spectrumTokens();
  await writeFile(out, tokens);
  console.log(`wrote ${out} (${Math.round(tokens.length / 1024)} KB)`);
}
