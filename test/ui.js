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
 * The pages of ui/ and their scripts, read as src/pages.js and src/portal/pages.js import them
 * (test/ui-pages.test.js builds the pages from those modules' own maps).
 */

import { readdirSync, readFileSync } from 'node:fs';

const dir = new URL('../ui/', import.meta.url);
const read = (name) => readFileSync(new URL(name, dir), 'utf8');
const files = readdirSync(dir);

/** ui/<name>.html by file name. */
export const PAGES = Object.fromEntries(files.filter((f) => f.endsWith('.html')).map((f) => [f, read(f)]));

/**
 * ui/<name>.js and ui/<name>.css (the stylesheets the pages share) by file name, as
 * src/page.js takes them.
 */
export const SCRIPTS = Object.fromEntries(files.filter((f) => /\.(js|css)$/.test(f)).map((f) => [f, read(f)]));

/**
 * Your menu (ui/menu.js) run in Node, as the global it makes (`Menu`), with `globals` for what
 * it reads of the page (`document`, `location`, `Address`, …): none of a page by default, so it
 * draws nothing as it loads.
 */
export function menuScript(globals = {}) {
  const window = globals.window || {};
  const all = { location: { href: 'https://inbox.example/inbox/@me', origin: 'https://inbox.example' }, ...globals, window };
  // eslint-disable-next-line no-new-func
  new Function(...Object.keys(all), SCRIPTS['menu.js'])(...Object.values(all));
  return window.Menu;
}
