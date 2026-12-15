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

import { readFileSync } from 'node:fs';
import { LAYERS } from '../scripts/computer-images.mjs';

/**
 * Why the computers' images cannot be built here (`build()` of scripts/computer-images.mjs), as
 * a test's `skip`, or false when they can: node_modules lacks a package of the images, or has
 * another version than package-lock.json pins (a worktree installed before a package was added
 * or bumped). In CI, which installs with `npm ci`, never: there a missing package is a failure.
 */
export function imagesUnbuilt({ root = new URL('..', import.meta.url), env = process.env } = {}) {
  if (env.CI) {
    return false;
  }
  const lock = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8'));
  const off = [];
  for (const { name } of Object.values(LAYERS).flat()) {
    const pinned = lock.packages?.[`node_modules/${name}`]?.version;
    let installed = null;
    try {
      installed = JSON.parse(readFileSync(new URL(`node_modules/${name}/package.json`, root), 'utf8')).version;
    } catch {
      // Not installed.
    }
    if (installed !== pinned) {
      off.push(installed ? `${name} is ${installed}, the lockfile pins ${pinned}` : `${name} is not installed`);
    }
  }
  return off.length
    ? `node_modules is not what package-lock.json pins (${off.join('; ')}): run npm ci`
    : false;
}
