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

import { isSignInDomain, isStaffDomain } from './lookup.js';
import { ACCOUNT_NAME, nameFill } from './personsql.js';

/**
 * A person with their teams, by `id` or `email`, in one round trip (every API call asks this
 * first), or null.
 */
export async function personWhere(env, column, value) {
  const { results } = await env.DB.prepare(`SELECT p.id, p.name, p.email, p.staff, t.slug,
      t.name AS team, m.role
    FROM people p LEFT JOIN team_members m ON m.person = p.id LEFT JOIN teams t ON t.slug = m.team
    WHERE p.${column === 'id' ? 'id' : 'email'} = ? ORDER BY t.slug`).bind(value).all();
  if (!results || !results.length) {
    return null;
  }
  const { id, name, email } = results[0];
  const teams = results.filter((r) => r.slug)
    .map((r) => ({ slug: r.slug, name: r.team, role: r.role }));
  return {
    id,
    name,
    email,
    // Adobe's (marked staff in D1, or a mail domain of STAFF_DOMAINS), on a team or not.
    staff: Boolean(results[0].staff) || isStaffDomain(env, email),
    teams,
    admin: teams.some((t) => t.slug === 'admin'),
    // Teams whose members and knowledge base this person manages (see migration 0018).
    manages: teams.filter((t) => t.role === 'manager').map((t) => t.slug),
  };
}

/**
 * Whether a person may use the inbox: a member of an ops team, or (no-team mode) someone
 * whose email is in one of SIGNIN_DOMAINS.
 */
export const admitted = (env, p) => Boolean(p)
  && (p.teams.length > 0 || isSignInDomain(env, p.email));

/** A person by id, with their teams (an MCP client's token names the person), or null. */
export async function personById(env, id) {
  const p = await personWhere(env, 'id', id);
  return admitted(env, p) ? p : null;
}

/**
 * The signed-in person `me`, named where their row has no name and their own accounts give one
 * (src/personsql.js `nameFill`), as their first sign-in names a new row (src/api.js
 * `personByEmail`), so that what reads their row names them too. Read first: a row nothing names
 * costs a read at every page load, never a write. Never while they view as someone else
 * (`readonly`: `me` is that person's row, not theirs to name). A failed write leaves the row as
 * it was, to be named the next time.
 */
export async function withName(env, me) {
  if (!me || me.name || me.readonly || !me.id || !env.DB) {
    return me;
  }
  try {
    const found = await env.DB.prepare(`SELECT ${ACCOUNT_NAME('p.id')} AS name FROM people p
      WHERE p.id = ?`).bind(me.id).first();
    if (!found || !found.name || found.name.includes('@')) {
      return me;
    }
    const [, read] = await env.DB.batch([
      nameFill(env.DB, me.id),
      env.DB.prepare('SELECT name FROM people WHERE id = ?').bind(me.id),
    ]);
    const name = read && read.results && read.results[0] && read.results[0].name;
    return name ? { ...me, name } : me;
  } catch (e) {
    console.log(JSON.stringify({ route: 'me', action: 'name', error: String(e.message || e).slice(0, 200) }));
    return me;
  }
}
