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
 * A person of D1 (`people`, alias `p`) as both their cards show them (src/person.js,
 * src/teamprofile.js): the best of what their platform accounts (`identities`) say, whichever
 * account is on screen. Each is SQL for a column, `person` the SQL of their id; and `nameFill`
 * records a name their row lacks.
 */

/** SQL: a person's picture: their own account's, Slack's before Teams', Gravatar's last. */
export const AVATAR = (person) => `(SELECT COALESCE(i.display_avatar, i.avatar) FROM identities i
    WHERE i.person = ${person} AND i.kind = 'person' AND COALESCE(i.display_avatar, i.avatar) != ''
    ORDER BY COALESCE(i.display_avatar, i.avatar) LIKE '%gravatar.com/%',
      CASE i.source WHEN 'slack' THEN 0 WHEN 'teams' THEN 1 ELSE 2 END, i.fetched_at DESC LIMIT 1)`;

/** SQL: a person's job title, as a platform has it, Slack's first. */
export const TITLE = (person) => `(SELECT i.title FROM identities i WHERE i.person = ${person}
    AND i.title IS NOT NULL AND i.title != '' ORDER BY i.source = 'slack' DESC LIMIT 1)`;

/**
 * SQL: a person's name as one of their accounts has it: a full one (with a space) first, else
 * any, Slack's before the others'.
 */
const accountName = (person, full) => `(SELECT COALESCE(i.display_name, i.name) FROM identities i
    WHERE i.person = ${person} AND COALESCE(i.display_name, i.name) ${full ? "LIKE '% %'" : "!= ''"}
    ORDER BY i.source = 'slack' DESC LIMIT 1)`;

/** SQL: the best name of a person's own accounts (`NAME` without their row), or NULL. */
export const ACCOUNT_NAME = (person) => `COALESCE(${accountName(person, true)},
    ${accountName(person, false)})`;

/**
 * SQL: a person's name: a full one (with a space) first, theirs in D1 else an account's, then
 * a handle; else the start of their mail address (someone added who never posted).
 */
export const NAME = (person) => `COALESCE(CASE WHEN p.name LIKE '% %' THEN p.name END,
    ${accountName(person, true)}, NULLIF(p.name, ''), ${accountName(person, false)},
    SUBSTR(p.email, 1, INSTR(p.email, '@') - 1))`;

/**
 * Records person `id`'s name where their row has none (NULL or ''): `name`, the one they are
 * signed in with, unless it is blank or a mail address; else their own accounts'
 * (`ACCOUNT_NAME`), as their first sign-in names a new row (src/api.js `personByEmail`). It
 * never replaces a name, and never writes a mail address. Only for the signed-in person: `id`
 * is theirs, never someone they write about or an admin views as. A statement of `db`, to run
 * or batch.
 */
export function nameFill(db, id, name = null) {
  const given = String(name ?? '').trim();
  const own = given && !given.includes('@') ? given : null;
  const named = `COALESCE(?2, ${ACCOUNT_NAME('people.id')})`;
  // NULL (nothing names them) is NOT LIKE anything: no write. An account whose name is a mail
  // address gives no name either.
  return db.prepare(`UPDATE people SET name = ${named}
    WHERE id = ?1 AND COALESCE(name, '') = '' AND ${named} NOT LIKE '%@%'`).bind(id, own);
}
