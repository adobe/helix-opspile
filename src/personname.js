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
 * A person's name as their accounts may write it, so that two ways of writing one name are
 * the same key. Tenants write names their own way: Teams often `Last, First`, `LAST,FIRST`
 * or `Last First`, with the company or a role after it (`(Acme)`, `(Contractor)`,
 * `[EXT]`), Slack `First Last`. So the key is the name's words without what is in
 * parentheses, brackets or angle brackets, without accents, case or punctuation, in any order:
 * `Moreau, Kai (Acme)`, `Moreau Kai` and `Kai Moreau` are all `kai moreau`. Two
 * people may have one key (`Kim Lee` and `Lee Kim`), so it tells only that two names may be
 * one person's, never that they are. No I/O.
 */
export function personNameKey(name) {
  return String(name || '').replace(/\([^)]*\)|\[[^\]]*\]|<[^>]*>/g, ' ')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .sort()
    .join(' ');
}
